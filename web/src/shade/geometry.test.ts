import { describe, expect, it } from "vitest";
import {
  convexHull,
  isConvex,
  LocalFrame,
  makePrism,
  MAX_SHADOW_M,
  polygonArea,
  prismShadow,
  ShadowScene,
  shadowStep,
  type Ring,
} from "./geometry";

const sq = (x: number, y: number, w: number, d = w): Ring => [
  [x, y],
  [x + w, y],
  [x + w, y + d],
  [x, y + d],
];

function extent(mp: number[][][][]) {
  let x0 = Infinity,
    y0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity;
  for (const p of mp)
    for (const [x, y] of p[0])
      [x0, y0, x1, y1] = [
        Math.min(x0, x),
        Math.min(y0, y),
        Math.max(x1, x),
        Math.max(y1, y),
      ];
  return { x0, y0, x1, y1 };
}

describe("local frame", () => {
  it("round-trips and has the right scale at Dhaka", () => {
    const f = new LocalFrame(23.75, 90.379);
    const [x, y] = f.toLocal(90.389, 23.76);
    expect(x).toBeCloseTo(1020.0, -1); // 0.01° lon ≈ 1.02 km at 23.75°N
    expect(y).toBeCloseTo(1107.6, -1);
    const [lon, lat] = f.toLonLat(x, y);
    expect(lon).toBeCloseTo(90.389, 10);
    expect(lat).toBeCloseTo(23.76, 10);
  });
});

describe("hull / convexity", () => {
  it("detects convex and concave rings", () => {
    expect(isConvex(sq(0, 0, 10))).toBe(true);
    const L: Ring = [
      [0, 0],
      [10, 0],
      [10, 4],
      [4, 4],
      [4, 10],
      [0, 10],
    ];
    expect(isConvex(L)).toBe(false);
    expect(polygonArea([[convexHull(L)]])).toBeCloseTo(100 - 18, 6);
  });
});

describe("shadow of one prism", () => {
  it("length is h / tan(alt) along −u (sun from the south-east)", () => {
    const sun = { altitude: 30, azimuth: 135 };
    const h = 20;
    const b = makePrism("a", h, sq(-0.5, -0.5, 1));
    const mp = prismShadow(b, h, shadowStep(sun)!);
    const L = h / Math.tan((30 * Math.PI) / 180);
    const e = extent(mp);
    // shadow goes north-west: tip at (−L sin135°, −L cos135°) = (−L/√2, +L/√2), ± half the footprint
    expect(e.x0).toBeCloseTo(-L / Math.SQRT2 - 0.5, 6);
    expect(e.y1).toBeCloseTo(L / Math.SQRT2 + 0.5, 6);
    // swept unit square: area = 1 + L·(projected width of the square across the sweep) = 1 + L·√2
    expect(polygonArea(mp)).toBeCloseTo(1 + L * Math.SQRT2, 6);
  });

  it("non-convex footprint: swept area matches the analytic value", () => {
    // L-shape swept due north by 10 m (sun due south, alt 45°, dh 10)
    const L: Ring = [
      [0, 0],
      [10, 0],
      [10, 4],
      [4, 4],
      [4, 10],
      [0, 10],
    ];
    const b = makePrism("l", 10, L);
    expect(b.convex).toBe(false);
    const mp = prismShadow(b, 10, shadowStep({ altitude: 45, azimuth: 180 })!);
    // Minkowski sum of L with the segment [0, (0,10)] (the prism blocks along the whole sweep):
    // column x∈[0,4] spans y 0..20 (80); the arm x∈[4,10], y 0..4 sweeps to y 0..14 (84)
    expect(polygonArea(mp)).toBeCloseTo(80 + 84, 6);
  });

  it("caps the length near the horizon and is empty at night", () => {
    const b = makePrism("t", 100, sq(0, 0, 1));
    const e = extent(
      prismShadow(b, 100, shadowStep({ altitude: 0.5, azimuth: 90 })!)
    );
    expect(-e.x0).toBeCloseTo(MAX_SHADOW_M, 6);
    expect(shadowStep({ altitude: -1, azimuth: 90 })).toBeNull();
  });
});

describe("scene layers", () => {
  // tower 40 m south of a 10 m house; sun due south at 45° → tower shadow reaches 30 m onto the house plane
  const tower = makePrism("tower", 40, sq(0, 0, 10));
  const house = makePrism("house", 10, sq(0, 20, 10, 40));
  const scene = new ShadowScene([tower, house]);
  const sun = { altitude: 45, azimuth: 180 };

  it("ground layer excludes footprints", () => {
    const g = scene.ground(sun);
    // tower shadow y 0..50 (x 0..10) ∪ house shadow y 20..70 → y 0..70 strip = 700, minus footprints 100 + 400
    expect(polygonArea(g)).toBeCloseTo(700 - 100 - 400, 6);
  });

  it("roof layer: lower roof shaded by the taller neighbour only", () => {
    // tower at the house roof plane (dh = 30): shadow y 0..40 → overlaps house y 20..40 = 200 m²
    expect(polygonArea(scene.roof(1, sun))).toBeCloseTo(200, 6);
    expect(scene.roof(0, sun)).toEqual([]); // tallest building is never shaded
  });

  it("clipped ground layer only uses occluders that can reach the clip box", () => {
    const g = scene.ground(sun, [0, 60, 10, 80]);
    expect(polygonArea(g)).toBeCloseTo(100, 6); // house shadow beyond the house: y 60..70
  });
});
