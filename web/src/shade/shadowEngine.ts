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
  type MultiPolygon,
  type Ring,
  type Sun,
} from "./geometry";
import { Grid, SunHours } from "./sunHours";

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

/** Sun positions are rounded to this (deg) for the cache key and the geometry: ≤ 0.1 m at an 800 m tip. */
const SUN_KEY_DEG = 1e-3;

export class ShadowEngine {
  readonly frame: LocalFrame;
  readonly scene: ShadowScene;
  readonly clip: [number, number, number, number];
  readonly hours: SunHours;
  readonly bounds: BBox; // lon/lat of the sun-hours image edges
  private readonly ids: string[];
  private readonly roofTargets: number[];
  private readonly cache = new Map<string, LocalFrameResult>();

  constructor(
    buildings: Buildings,
    centroidLatLon: [number, number],
    areaBbox: BBox,
    readonly cacheSize = 512
  ) {
    this.frame = new LocalFrame(centroidLatLon[0], centroidLatLon[1]);
    const f = this.frame;
    const prisms = buildings.features.map((b) =>
      makePrism(
        b.properties.id,
        b.properties.height_m,
        b.geometry.coordinates[0].map(([lon, lat]) => f.toLocal(lon, lat))
      )
    );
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
    const key = `${sun.altitude}|${sun.azimuth}`;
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
    if (this.cache.size > this.cacheSize)
      this.cache.delete(this.cache.keys().next().value!);
    return res;
  }

  /**
   * Shadow polygons for `sun`. With `weight` > 0 the frame is also added to the sun-hours grid
   * (the caller decides the weight: hours per step in day mode, 1 day in year mode).
   */
  shadows(sunIn: Sun, weight = 0): ShadowFrame {
    const sun = roundSun(sunIn);
    if (sun.altitude <= 0)
      return { sun, nearHorizon: false, ground: [], roofs: [], ms: 0 };
    const t0 = performance.now();
    const cached = this.cache.has(`${sun.altitude}|${sun.azimuth}`);
    const r = this.compute(sun);
    if (weight > 0) {
      const rings: Ring[] = [];
      for (const p of r.ground) rings.push(...p);
      for (const roof of r.roofs) for (const p of roof.polys) rings.push(...p);
      this.hours.add(rings, weight);
    }
    const ll = (mp: MultiPolygon, z?: number): LonLatPolygon[] =>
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
      ground: ll(r.ground),
      roofs: r.roofs.map(({ index, polys }) => ({
        id: this.ids[index],
        z: this.scene.prisms[index].h,
        polygons: ll(polys, this.scene.prisms[index].h),
      })),
      ms: cached ? 0 : performance.now() - t0,
    };
  }

  hoursImage(ramp: ColormapName): {
    width: number;
    height: number;
    data: Uint8ClampedArray;
    bounds: BBox;
    total: number;
    frames: number;
  } {
    const g = this.hours.grid;
    return {
      width: g.width,
      height: g.height,
      data: this.hours.image(ramp),
      bounds: this.bounds,
      total: this.hours.total,
      frames: this.hours.frames,
    };
  }
}

function roundSun(s: Sun): Sun {
  const r = (v: number) => Math.round(v / SUN_KEY_DEG) * SUN_KEY_DEG;
  return {
    altitude: r(s.altitude),
    azimuth: r(((s.azimuth % 360) + 360) % 360),
  };
}

function overlaps(
  a: [number, number, number, number],
  b: [number, number, number, number]
): boolean {
  return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
}
