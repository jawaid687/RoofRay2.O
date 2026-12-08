import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { BBox, BuildingFeature, Buildings } from "../data/source";
import { LocalFrame, polygonArea, type Ring } from "./geometry";
import { ShadowEngine } from "./shadowEngine";
import { dhakaToUtcMs, sunPosition } from "./solarPosition";

const LAT0 = 23.75;
const LON0 = 90.379;
const fr = new LocalFrame(LAT0, LON0);

function building(
  id: string,
  h: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  inArea = true
): BuildingFeature {
  const ring = [
    [x0, y0],
    [x1, y0],
    [x1, y1],
    [x0, y1],
    [x0, y0],
  ].map(([x, y]) => fr.toLonLat(x, y));
  return {
    type: "Feature",
    geometry: { type: "Polygon", coordinates: [ring] },
    properties: {
      id,
      height_m: h,
      height_conf: 1,
      in_area: inArea,
      roof_cells: null,
      kwh_m2_yr_mean: null,
      kwh_m2_yr_p90: null,
      kwh_m2_yr_horiz_mean: null,
      shading_loss_mean: null,
      poa_mwh_yr: null,
    },
  };
}
const toLocal = (poly: number[][][]): Ring[] =>
  poly.map((r) => r.map(([lon, lat]) => fr.toLocal(lon, lat)));

describe("ShadowEngine (tower + house, lon/lat round trip)", () => {
  // tower 10×10×40 m at the origin, house 10×40×10 m 20 m north; area bbox ±100 m (integer-aligned grid)
  const fc: Buildings = {
    type: "FeatureCollection",
    features: [
      building("tower", 40, 0, 0, 10, 10),
      building("house", 10, 0, 20, 10, 60),
    ],
  };
  const bbox = [...fr.toLonLat(-100, -100), ...fr.toLonLat(100, 100)] as BBox;
  const eng = new ShadowEngine(fc, [LAT0, LON0], bbox);
  const noon = { altitude: 45, azimuth: 180 };

  it("ground and roof layers match the analytic areas after lon/lat conversion", () => {
    const f = eng.shadows(noon);
    // ground: tower shadow y 10..50 ∪ house shadow y 60..70, minus footprints → (20 − 10) + (70 − 60) strips × 10 m
    expect(polygonArea(f.ground.map(toLocal))).toBeCloseTo(200, 1);
    expect(f.roofs).toHaveLength(1);
    expect(f.roofs[0].id).toBe("house");
    expect(f.roofs[0].z).toBe(10);
    expect(f.roofs[0].polygons[0][0][0][2]).toBe(10); // roof shadow vertices carry z = roof height
    expect(polygonArea(f.roofs[0].polygons.map((p) => toLocal(p)))).toBeCloseTo(
      200,
      1
    ); // tower at dh 30 → y 10..40 ∩ house y 20..60
    expect(f.nearHorizon).toBe(false);
    expect(f.ms).toBeGreaterThan(0);
    expect(eng.shadows({ altitude: 45.0001, azimuth: 180 }).ms).toBe(0); // same rounded key → cache
  });

  it("sun-hours: lit cells gain the weight; image is the grid size and has the lon/lat bounds", () => {
    eng.hours.reset();
    eng.shadows(noon, 0.5);
    eng.shadows({ altitude: -3, azimuth: 270 }, 0.5); // night: counts toward the total, lights nothing
    const { lit, grid, total } = eng.hours;
    expect(total).toBe(1);
    expect(grid.width).toBe(200);
    expect(grid.height).toBe(200);
    const shaded = lit.reduce((n, v) => n + (v === 0 ? 1 : 0), 0);
    expect(shaded).toBe(200 + 200); // ground 200 m² + house roof 200 m² (tower roof stays lit)
    const img = eng.hoursImage("sunhours");
    expect(img.data.length).toBe(200 * 200 * 4);
    expect(img.bounds[0]).toBeCloseTo(bbox[0], 9);
    expect(img.bounds[3]).toBeCloseTo(bbox[3], 9);
  });
});

describe("ShadowEngine edge cases", () => {
  const bbox = [...fr.toLonLat(-100, -100), ...fr.toLonLat(100, 100)] as BBox;
  const noon = { altitude: 45, azimuth: 180 };
  const shadedCells = (e: ShadowEngine) =>
    e.hours.lit.reduce((n, v) => n + (v === 0 ? 1 : 0), 0);

  it("overlapping footprints, both shaded: overlap counts as shade (nonzero union)", () => {
    // two 10 m houses overlapping by 5 m (x 0..10 and 5..15, y 20..30) behind a 40 m tower (y 0..10, x 0..20):
    // at dh 30 the tower shades y 10..40 → both roofs fully; union of roofs = 15 × 10 = 150
    const fc: Buildings = {
      type: "FeatureCollection",
      features: [
        building("tower", 40, 0, 0, 20, 10),
        building("a", 10, 0, 20, 10, 30),
        building("b", 10, 5, 20, 15, 30),
      ],
    };
    const e = new ShadowEngine(fc, [LAT0, LON0], bbox);
    const f = e.shadows(noon, 1);
    expect(f.roofs.map((r) => r.id).sort()).toEqual(["a", "b"]);
    // ground: tower shadow y 10..50 × x 0..20 (800) − footprints (150) + houses' own shadow y 30..40 × 15
    // (inside the tower shadow already) → 650; plus roofs 150 → 800 shaded cells
    expect(shadedCells(e)).toBe(800);
  });

  it("courtyard holes from GeoJSON reach the prism (courtyard ground is shaded, not roof)", () => {
    const outer = [
      [0, 0],
      [30, 0],
      [30, 30],
      [0, 30],
      [0, 0],
    ].map(([x, y]) => fr.toLonLat(x, y));
    const hole = [
      [10, 10],
      [10, 20],
      [20, 20],
      [20, 10],
      [10, 10],
    ].map(([x, y]) => fr.toLonLat(x, y));
    const fc: Buildings = {
      type: "FeatureCollection",
      features: [
        {
          ...building("c", 10, 0, 0, 30, 30),
          geometry: { type: "Polygon", coordinates: [outer, hole] },
        },
      ],
    };
    const e = new ShadowEngine(fc, [LAT0, LON0], bbox);
    expect(polygonArea(e.shadows(noon).ground.map(toLocal))).toBeCloseTo(
      400,
      1
    ); // courtyard 100 + north strip 300
  });

  it("night frames add to the total only; azimuth 359.9996° shares the 0° cache key", () => {
    const fc: Buildings = {
      type: "FeatureCollection",
      features: [building("t", 20, 0, 0, 10, 10)],
    };
    const e = new ShadowEngine(fc, [LAT0, LON0], bbox);
    e.shadows(noon, 1);
    e.shadows({ altitude: -5, azimuth: 300 }, 1);
    expect(e.hours.total).toBe(2);
    expect(e.hours.frames).toBe(2);
    expect(Math.max(...e.hours.lit)).toBe(1);
    expect(e.shadows({ altitude: 30, azimuth: 0 }).ms).toBeGreaterThan(0);
    const wrapped = e.shadows({ altitude: 30, azimuth: 359.9996 });
    expect(wrapped.sun.azimuth).toBe(0);
    expect(wrapped.ms).toBe(0); // cache hit
  });
});

const DEMO = "../data/export/demo";
describe.skipIf(!existsSync(`${DEMO}/manifest.json`))(
  "ShadowEngine on the demo city",
  () => {
    it("a 21 March day at 5-min steps: open ground ≈ day length, shaded cells less", () => {
      const m = JSON.parse(readFileSync(`${DEMO}/manifest.json`, "utf8"));
      const b = JSON.parse(readFileSync(`${DEMO}/buildings.geojson`, "utf8"));
      const eng = new ShadowEngine(b, m.centroid_latlon, m.bbox_wgs84);
      const [lat, lon] = m.centroid_latlon;
      const dt = 5 / 60;
      let up = 0;
      let worst = 0;
      const t0 = performance.now();
      for (let min = 0; min < 1440; min += 5) {
        const p = sunPosition(dhakaToUtcMs(2026, 3, 21, min + 2.5), lat, lon);
        if (p.altitude <= 0) continue;
        up += dt;
        worst = Math.max(worst, eng.shadows(p, dt).ms);
      }
      const ms = performance.now() - t0;
      const lit = Array.from(eng.hours.lit).sort((a, b) => a - b);
      const q = (f: number) => lit[Math.floor(f * (lit.length - 1))];
      console.log(
        `demo 21 Mar: ${eng.hours.frames} frames in ${ms.toFixed(0)} ms (worst ${worst.toFixed(0)} ms); sun up ${up.toFixed(2)} h; sun-hours p10 ${q(0.1).toFixed(2)} p50 ${q(0.5).toFixed(2)} p90 ${q(0.9).toFixed(2)}`
      );
      expect(up).toBeGreaterThan(11.8); // equinox at 23.75°N: ~12.1 h incl. refraction
      expect(up).toBeLessThan(12.4);
      expect(q(1)).toBeCloseTo(up, 3); // somewhere is never shaded (float32 sums: ~1e-5 h)
      expect(q(0.1)).toBeLessThan(q(0.9));
    }, 120000);
  }
);
