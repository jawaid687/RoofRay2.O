import { describe, expect, it } from "vitest";
import {
  convexHull,
  isConvex,
  LocalFrame,
  makePrism,
  MAX_SHADOW_M,
  nearHorizon,
  polygonArea,
  prismShadow,
  ShadowScene,
  convexPieces,
  sweptHits,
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
    const mp = prismShadow(b, h, sun, shadowStep(sun)!);
    const L = h / Math.tan((30 * Math.PI) / 180);
    const e = extent(mp);
    // shadow goes north-west: tip at (−L sin135°, −L cos135°) = (−L/√2, +L/√2), ± half the footprint
    // boolean ops run on a 1 mm grid (GRID_PER_M): vertices are within 0.5 mm
    expect(e.x0).toBeCloseTo(-L / Math.SQRT2 - 0.5, 3);
    expect(e.y1).toBeCloseTo(L / Math.SQRT2 + 0.5, 3);
    // swept unit square: area = 1 + L·(projected width of the square across the sweep) = 1 + L·√2
    // (grid rounding: ≤ 0.5 mm × ~72 m perimeter ≈ 0.04 m²)
    expect(polygonArea(mp)).toBeCloseTo(1 + L * Math.SQRT2, 1);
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
    const sun = { altitude: 45, azimuth: 180 };
    const mp = prismShadow(b, 10, sun, shadowStep(sun)!);
    // Minkowski sum of L with the segment [0, (0,10)] (the prism blocks along the whole sweep):
    // column x∈[0,4] spans y 0..20 (80); the arm x∈[4,10], y 0..4 sweeps to y 0..14 (84)
    expect(polygonArea(mp)).toBeCloseTo(80 + 84, 6); // all vertices on whole metres: exact on the mm grid
  });

  it("caps the length only near the horizon (α < 2°) and is empty at night", () => {
    const b = makePrism("t", 100, sq(0, 0, 1));
    const low = { altitude: 0.5, azimuth: 90 };
    expect(nearHorizon(low)).toBe(true);
    expect(-extent(prismShadow(b, 100, low, shadowStep(low)!)).x0).toBeCloseTo(
      MAX_SHADOW_M,
      3 // 1 mm grid
    );
    // α = 7°: an 814 m shadow must NOT be truncated
    const sun7 = { altitude: 7, azimuth: 90 };
    expect(nearHorizon(sun7)).toBe(false);
    const L7 = 100 / Math.tan((7 * Math.PI) / 180);
    expect(L7).toBeGreaterThan(MAX_SHADOW_M);
    expect(
      -extent(prismShadow(b, 100, sun7, shadowStep(sun7)!)).x0
    ).toBeCloseTo(L7, 3); // 1 mm grid
    expect(shadowStep({ altitude: -1, azimuth: 90 })).toBeNull();
  });
});

// Tolerances of 1e-6 below are exact on purpose: every vertex (inputs and intersections) of these
// axis-aligned cases lies on whole metres, i.e. on the 1 mm boolean grid, so no rounding occurs.
// Cases with off-grid vertices use the grid precision instead (SHADE_ENGINE §8: ±0.5 mm per vertex).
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

  it("long shadows above 2° reach a far clip box (search reach not capped)", () => {
    const tall = new ShadowScene([makePrism("t", 100, sq(0, 0, 10))]);
    // α = 7°, sun due south → shadow to y ≈ 10 + 814; clip box 700..710 m north
    const g = tall.ground({ altitude: 7, azimuth: 180 }, [0, 700, 10, 710]);
    expect(polygonArea(g)).toBeCloseTo(100, 6);
  });

  it("clipped ground layer only uses occluders that can reach the clip box", () => {
    const g = scene.ground(sun, [0, 60, 10, 80]);
    expect(polygonArea(g)).toBeCloseTo(100, 6); // house shadow beyond the house: y 60..70
  });
});

describe("courtyard footprints (polygon holes)", () => {
  // 30 × 30 block with a 10 × 10 courtyard in the middle (x, y 10..20), 10 m tall; sun due south at 45°
  const block = makePrism("c", 10, sq(0, 0, 30), [sq(10, 10, 10)]);
  const sun = { altitude: 45, azimuth: 180 };

  it("the hole is kept and disables the hull fast path", () => {
    expect(block.holes).toHaveLength(1);
    expect(block.convex).toBe(false);
  });

  it("swept shadow covers the courtyard (shaded by its south wall)", () => {
    // sweep 10 m north: the outer square sweeps to 30 × 40; the courtyard is covered by the solid south part
    expect(
      polygonArea(prismShadow(block, 10, sun, shadowStep(sun)!))
    ).toBeCloseTo(1200, 6);
  });

  it("ground layer: courtyard ground is shadow, the solid footprint is not", () => {
    const g = new ShadowScene([block]).ground(sun);
    // 1200 swept − 800 solid footprint = courtyard 100 + north strip 30 × 10
    expect(polygonArea(g)).toBeCloseTo(400, 6);
  });

  it("roof layer: a tower's shadow on the block skips the courtyard", () => {
    // 40 m tower south of the block, x 0..30, y −10..0: at the roof plane (dh 30) it shades y 0..30 → the
    // whole block roof except the courtyard
    const tower = makePrism("t", 40, sq(0, -10, 30, 10));
    expect(
      polygonArea(new ShadowScene([block, tower]).roof(0, sun))
    ).toBeCloseTo(800, 6);
  });
});

describe("robustness on a dense random city", () => {
  // polygon-clipping (float sweep) threw "Unable to find segment … in SweepLine tree" on the demo city at
  // alt 25°/az 135°. Seeded random rotated boxes reproduce that kind of input without data/.
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const prisms = Array.from({ length: 600 }, (_, i) => {
    const cx = rnd() * 600,
      cy = rnd() * 600,
      w = 6 + rnd() * 20,
      d = 6 + rnd() * 20,
      t = rnd() * Math.PI;
    const ring: Ring = [
      [-w, -d],
      [w, -d],
      [w, d],
      [-w, d],
    ].map(([x, y]) => [
      cx + (x / 2) * Math.cos(t) - (y / 2) * Math.sin(t),
      cy + (x / 2) * Math.sin(t) + (y / 2) * Math.cos(t),
    ]);
    return makePrism(`b${i}`, 6 + rnd() * 60, ring);
  });
  const scene = new ShadowScene(prisms);

  it.each([
    [60, 135],
    [25, 135],
    [8, 250],
  ])(
    "alt %i° az %i°: no throw; clipped quadrants add up to the whole",
    (alt, az) => {
      const sun = { altitude: alt, azimuth: az };
      const whole = polygonArea(scene.ground(sun, [100, 100, 500, 500]));
      let parts = 0;
      for (const [x, y] of [
        [100, 100],
        [300, 100],
        [100, 300],
        [300, 300],
      ])
        parts += polygonArea(scene.ground(sun, [x, y, x + 200, y + 200]));
      expect(whole).toBeGreaterThan(0);
      expect(Math.abs(parts - whole) / whole).toBeLessThan(1e-6);
      let roofs = 0;
      for (let i = 0; i < prisms.length; i++) {
        const a = polygonArea(scene.roof(i, sun));
        expect(a).toBeLessThanOrEqual(polygonArea([[prisms[i].ring]]) + 0.05);
        roofs += a;
      }
      expect(roofs).toBeGreaterThan(0);
    }
  );
});

describe("convex pieces (concave fast path)", () => {
  const L: Ring = [
    [0, 0],
    [10, 0],
    [10, 4],
    [4, 4],
    [4, 10],
    [0, 10],
  ];
  const area = (rs: Ring[]) => rs.reduce((a, r) => a + polygonArea([[r]]), 0);

  it("L-shape → 2 convex pieces of total area 64; courtyard block → pieces of area 800", () => {
    const p = convexPieces(L);
    expect(p).toHaveLength(2);
    expect(p.every(isConvex)).toBe(true);
    expect(area(p)).toBeCloseTo(64, 9);
    const c = convexPieces(sq(0, 0, 30), [sq(10, 10, 10)]);
    expect(c.every(isConvex)).toBe(true);
    expect(area(c)).toBeCloseTo(800, 9);
  });

  it("pieces-based sweep = general swept-edge sweep on random concave footprints", () => {
    let seed = 11;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    for (let n = 0; n < 40; n++) {
      // star-shaped polygon: 5–12 vertices at random radii → concave
      const k = 5 + Math.floor(rnd() * 8);
      const ring: Ring = Array.from({ length: k }, (_, i) => {
        const a = (2 * Math.PI * i) / k;
        const r = 4 + rnd() * 12;
        return [r * Math.cos(a), r * Math.sin(a)];
      });
      const b = makePrism("s", 20, ring);
      const sun = { altitude: 10 + rnd() * 70, azimuth: rnd() * 360 };
      const step = shadowStep(sun)!;
      const fast = polygonArea(prismShadow(b, 20, sun, step));
      const ref = polygonArea(prismShadow({ ...b, pieces: [] }, 20, sun, step));
      expect(Math.abs(fast - ref)).toBeLessThan(0.05); // mm-grid rounding on ~200 m perimeters
    }
  });
});

describe("sweptHits (exact occluder filter)", () => {
  it("agrees with dense sampling of the sweep", () => {
    let seed = 3;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    const boxAt = (): [number, number, number, number] => {
      const x = rnd() * 100 - 50,
        y = rnd() * 100 - 50;
      return [x, y, x + 1 + rnd() * 10, y + 1 + rnd() * 10];
    };
    let hits = 0;
    for (let n = 0; n < 2000; n++) {
      const a = boxAt();
      const b = boxAt();
      const v: [number, number] = [rnd() * 120 - 60, rnd() * 120 - 60];
      let sampled = false;
      for (let s = 0; s <= 2000 && !sampled; s++) {
        const t = s / 2000;
        sampled =
          a[0] + t * v[0] <= b[2] &&
          a[2] + t * v[0] >= b[0] &&
          a[1] + t * v[1] <= b[3] &&
          a[3] + t * v[1] >= b[1];
      }
      const exact = sweptHits(a, v, b);
      if (sampled) expect(exact).toBe(true); // never drops a real occluder
      hits += +exact;
    }
    expect(hits).toBeGreaterThan(50);
  });
});
