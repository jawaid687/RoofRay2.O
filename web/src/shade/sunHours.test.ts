import { describe, expect, it } from "vitest";
import type { Ring } from "./geometry";
import { fillRings, Grid, SunHours } from "./sunHours";

const box = (x0: number, y0: number, x1: number, y1: number): Ring => [
  [x0, y0],
  [x1, y0],
  [x1, y1],
  [x0, y1],
];
const count = (m: Uint8Array) => m.reduce((a, b) => a + b, 0);

describe("scanline fill", () => {
  const grid = new Grid(-50, 50, 50, -50); // 100 × 100 cells of 1 m

  it("integer-aligned box covers exactly its cells, in the right place", () => {
    const m = new Uint8Array(grid.size);
    fillRings(grid, [box(0, 0, 10, 5)], m);
    expect(count(m)).toBe(50);
    // cell (i, j) centre (x0 + i + 0.5, y1 − j − 0.5): x 0..10 → i 50..59; y 0..5 → j 45..49
    expect(m[45 * 100 + 50]).toBe(1);
    expect(m[49 * 100 + 59]).toBe(1);
    expect(m[44 * 100 + 50]).toBe(0);
    expect(m[45 * 100 + 60]).toBe(0);
  });

  it("adjacent boxes don't double-count or leave gaps (half-open edges)", () => {
    const m = new Uint8Array(grid.size);
    fillRings(grid, [box(0, 0, 10, 10)], m);
    fillRings(grid, [box(10, 0, 20, 10)], m);
    expect(count(m)).toBe(200);
  });

  it("hole ring is excluded (even-odd); rotated polygon ≈ its area", () => {
    const m = new Uint8Array(grid.size);
    fillRings(grid, [box(-20, -20, 20, 20), box(-5, -5, 5, 5)], m);
    expect(count(m)).toBe(1600 - 100);
    const r = 30;
    const diamond: Ring = [
      [r, 0],
      [0, r],
      [-r, 0],
      [0, -r],
    ];
    const d = new Uint8Array(grid.size);
    fillRings(grid, [diamond], d);
    expect(Math.abs(count(d) - 2 * r * r) / (2 * r * r)).toBeLessThan(0.02);
  });

  it("clips to the grid", () => {
    const m = new Uint8Array(grid.size);
    fillRings(grid, [box(-500, -500, 500, 500)], m);
    expect(count(m)).toBe(grid.size);
  });
});

describe("SunHours", () => {
  it("accumulates lit weight and colours over [0, total]", () => {
    const g = new Grid(0, 10, 10, 0);
    const sh = new SunHours(g);
    expect(sh.image("sunhours")[3]).toBe(0); // transparent before any frame
    sh.add([box(0, 0, 5, 10)], 0.25); // west half in shadow
    sh.add([], 0.25);
    expect(sh.total).toBe(0.5);
    expect(sh.lit[0]).toBeCloseTo(0.25); // west cell: lit in 1 of 2 frames
    expect(sh.lit[9]).toBeCloseTo(0.5);
    const img = sh.image("sunhours");
    expect(Array.from(img.subarray(36, 40))).toEqual([0xfe, 0xe8, 0x38, 255]); // top ramp stop = always lit
    sh.reset();
    expect(sh.total).toBe(0);
  });
});
