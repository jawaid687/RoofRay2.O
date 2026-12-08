/**
 * Live shadow layers for one area (SHADE_ENGINE.md §8): LOD1 prisms from buildings.geojson in a LocalFrame at
 * the manifest centroid, per-frame ground + roof shadow polygons (cached per sun position), and the
 * sun-hours accumulation grid over the area bbox. Pure: runs in the worker and in node tests.
 *
 * Display only. Energy numbers come from the pipeline (chunks), never from these polygons.
 */
import type { BBox, Buildings } from "../data/source";
import type { ColormapName } from "../ui/colormap";
import {
  LocalFrame,
  makePrism,
  nearHorizon,
  ShadowScene,
  type LocalBBox,
  type MultiPolygon,
  type Polygon,
  type Sun,
} from "./geometry";
import { Grid, SunHours, type HoursRaster } from "./sunHours";

/** Polygon in lon/lat (+ z metres for roof shadows), rings not closed. */
export type LonLatPolygon = number[][][];

export interface ShadowFrame {
  sun: Sun;
  nearHorizon: boolean;
  ground: LonLatPolygon[];
  /** Shadows on lower roofs, drawn at the roof height `z`. */
  roofs: { id: string; z: number; polygons: LonLatPolygon[] }[];
  ms: number; // compute time (0 when served from the cache)
}

interface LocalFrameResult {
  ground: MultiPolygon;
  roofs: { index: number; polys: MultiPolygon }[];
}

/** Sun-hours image + its lon/lat edges (BitmapLayer `bounds`). */
export interface HoursImage extends HoursRaster {
  bounds: BBox;
}

/** Sun positions are rounded to this (deg) for the cache key and the geometry: ≤ 0.1 m at an 800 m tip. */
const SUN_KEY_DEG = 1e-3;
/** Frames kept: a 5-min day (~160 frames) replays from the cache; a year at fixed time mostly misses. */
const FRAME_CACHE_SIZE = 512;

export class ShadowEngine {
  readonly frame: LocalFrame;
  readonly scene: ShadowScene;
  readonly clip: LocalBBox;
  readonly hours: SunHours;
  readonly bounds: BBox; // lon/lat of the sun-hours image edges
  private readonly ids: string[];
  private readonly roofTargets: number[];
  private readonly cache = new Map<string, LocalFrameResult>();

  constructor(
    buildings: Buildings,
    centroidLatLon: [number, number],
    areaBbox: BBox
  ) {
    this.frame = new LocalFrame(centroidLatLon[0], centroidLatLon[1]);
    const f = this.frame;
    const local = (ring: number[][]) =>
      ring.map(([lon, lat]) => f.toLocal(lon, lat));
    const prisms = buildings.features.map((b) => {
      const [outer, ...holes] = b.geometry.coordinates;
      return makePrism(
        b.properties.id,
        b.properties.height_m,
        local(outer),
        holes.map(local)
      );
    });
    this.ids = prisms.map((p) => p.id);
    this.scene = new ShadowScene(prisms);
    const [x0, y0] = f.toLocal(areaBbox[0], areaBbox[1]);
    const [x1, y1] = f.toLocal(areaBbox[2], areaBbox[3]);
    this.clip = [x0, y0, x1, y1];
    this.roofTargets = prisms
      .map((p, i) => (overlaps(p.bbox, this.clip) ? i : -1))
      .filter((i) => i >= 0);
    const grid = new Grid(x0, y1, x1, y0);
    this.hours = new SunHours(grid);
    const [w, s, e, n] = grid.extent;
    this.bounds = [...f.toLonLat(w, s), ...f.toLonLat(e, n)] as BBox;
  }

  private compute(sun: Sun): LocalFrameResult {
    const key = sunKey(sun);
    const hit = this.cache.get(key);
    if (hit) {
      this.cache.delete(key); // LRU: move to the back
      this.cache.set(key, hit);
      return hit;
    }
    const res: LocalFrameResult = {
      ground: this.scene.ground(sun, this.clip),
      roofs: [],
    };
    for (const i of this.roofTargets) {
      const polys = this.scene.roof(i, sun);
      if (polys.length) res.roofs.push({ index: i, polys });
    }
    this.cache.set(key, res);
    if (this.cache.size > FRAME_CACHE_SIZE)
      this.cache.delete(this.cache.keys().next().value!);
    return res;
  }

  /**
   * Shadow polygons for `sun`. With `weight` > 0 the frame is also added to the sun-hours grid
   * (the caller decides the weight: hours per step in day mode, 1 day in year mode). A frame with the sun
   * down still adds its weight to the total, with nothing lit (SHADE_ENGINE §8).
   */
  shadows(sunIn: Sun, weight = 0): ShadowFrame {
    const sun = roundSun(sunIn);
    if (sun.altitude <= 0) {
      if (weight > 0) this.hours.addNight(weight);
      return { sun, nearHorizon: false, ground: [], roofs: [], ms: 0 };
    }
    const t0 = performance.now();
    const cached = this.cache.has(sunKey(sun));
    const r = this.compute(sun);
    if (weight > 0) {
      const polys: Polygon[] = [...r.ground];
      for (const roof of r.roofs) polys.push(...roof.polys);
      this.hours.add(polys, weight);
    }
    const toLonLatPolys = (mp: MultiPolygon, z?: number): LonLatPolygon[] =>
      mp.map((poly) =>
        poly.map((ring) =>
          ring.map(([x, y]) => {
            const [lon, lat] = this.frame.toLonLat(x, y);
            return z === undefined ? [lon, lat] : [lon, lat, z];
          })
        )
      );
    return {
      sun,
      nearHorizon: nearHorizon(sun),
      ground: toLonLatPolys(r.ground),
      roofs: r.roofs.map(({ index, polys }) => ({
        id: this.ids[index],
        z: this.scene.prisms[index].h,
        polygons: toLonLatPolys(polys, this.scene.prisms[index].h),
      })),
      ms: cached ? 0 : performance.now() - t0,
    };
  }

  hoursImage(ramp: ColormapName): HoursImage {
    return { ...this.hours.image(ramp), bounds: this.bounds };
  }
}

const sunKey = (s: Sun) => `${s.altitude}|${s.azimuth}`;

function roundSun(s: Sun): Sun {
  const r = (v: number) => Math.round(v / SUN_KEY_DEG) * SUN_KEY_DEG;
  const az = r(((s.azimuth % 360) + 360) % 360);
  return { altitude: r(s.altitude), azimuth: az >= 360 ? az - 360 : az }; // 359.9996 → 0, one cache key
}

function overlaps(a: LocalBBox, b: LocalBBox): boolean {
  return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
}
