import { describe, expect, it } from "vitest";
import type { Polygon, Ring } from "./geometry";
import { fillPolygons, Grid, SunHours } from "./sunHours";

/** Counter-clockwise box (any orientation is accepted: fillPolygons orients rings itself). */
const box = (x0: number, y0: number, x1: number, y1: number): Ring => [
  [x0, y0],
  [x1, y0],
  [x1, y1],
  [x0, y1],
];
const cw = (r: Ring): Ring => r.slice().reverse();
const count = (m: Uint8Array) => m.reduce((a, b) => a + b, 0);

describe("scanline fill (nonzero union)", () => {
  const grid = new Grid(-50, 50, 50, -50); // 100 × 100 cells of 1 m
  const fill = (polys: Polygon[]) => {
    const m = new Uint8Array(grid.size);
    fillPolygons(grid, polys, m);
    return m;
  };

  it("integer-aligned box covers exactly its cells, in the right place", () => {
    const m = fill([[box(0, 0, 10, 5)]]);
    expect(count(m)).toBe(50);
    // cell (i, j) centre (x0 + i + 0.5, y1 − j − 0.5): x 0..10 → i 50..59; y 0..5 → j 45..49
    expect(m[45 * 100 + 50]).toBe(1);
    expect(m[49 * 100 + 59]).toBe(1);
    expect(m[44 * 100 + 50]).toBe(0);
    expect(m[45 * 100 + 60]).toBe(0);
  });

  it("adjacent boxes don't double-count or leave gaps (half-open edges)", () => {
    expect(count(fill([[box(0, 0, 10, 10)], [box(10, 0, 20, 10)]]))).toBe(200);
  });

  it("overlapping polygons are a union (even-odd would leave the overlap empty)", () => {
    // two roof shadows on overlapping footprints: 10×10 and 10×10 sharing 5×10 → 150
    expect(count(fill([[box(0, 0, 10, 10)], [box(5, 0, 15, 10)]]))).toBe(150);
    // same, one ring clockwise: orientation of the input doesn't matter
    expect(count(fill([[box(0, 0, 10, 10)], [cw(box(5, 0, 15, 10))]]))).toBe(
      150
    );
  });

  it("holes stay open in either orientation; another polygon over a hole fills it", () => {
    const outer = box(-20, -20, 20, 20);
    const hole = box(-5, -5, 5, 5);
    expect(count(fill([[outer, hole]]))).toBe(1600 - 100);
    expect(count(fill([[cw(outer), cw(hole)]]))).toBe(1600 - 100);
    expect(count(fill([[outer, hole], [box(-5, -5, 0, 5)]]))).toBe(1600 - 50);
  });

  it("rotated polygon ≈ its area; clips to the grid", () => {
    const r = 30;
    const diamond: Ring = [
      [r, 0],
      [0, r],
      [-r, 0],
      [0, -r],
    ];
    const d = count(fill([[diamond]]));
    expect(Math.abs(d - 2 * r * r) / (2 * r * r)).toBeLessThan(0.02);
    expect(count(fill([[box(-500, -500, 500, 500)]]))).toBe(grid.size);
  });
});

describe("SunHours", () => {
  it("accumulates lit weight; night frames add to the total only; colours over [0, total]", () => {
    const g = new Grid(0, 10, 10, 0);
    const sh = new SunHours(g);
    expect(sh.image("sunhours").data[3]).toBe(0); // transparent before any frame
    sh.add([[box(0, 0, 5, 10)]], 0.25); // west half in shadow
    sh.add([], 0.25);
    expect(sh.total).toBe(0.5);
    expect(sh.lit[0]).toBeCloseTo(0.25); // west cell: lit in 1 of 2 frames
    expect(sh.lit[9]).toBeCloseTo(0.5);
    const img = sh.image("sunhours");
    expect([img.width, img.height, img.frames]).toEqual([10, 10, 2]);
    expect(Array.from(img.data.subarray(36, 40))).toEqual([
      0xfe, 0xe8, 0x38, 255,
    ]); // top ramp stop = always lit
    sh.addNight(0.5);
    expect(sh.total).toBe(1);
    expect(sh.lit[9]).toBeCloseTo(0.5); // nothing lit at night
    sh.reset();
    expect(sh.total).toBe(0);
  });
});
