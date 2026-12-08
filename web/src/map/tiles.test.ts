import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseTileKey, tileBounds, tileKeyBounds } from "./tiles";

describe("tile bounds", () => {
  it("z0 covers the Mercator world", () => {
    const [w, s, e, n] = tileBounds(0, 0, 0);
    expect([w, e]).toEqual([-180, 180]);
    expect(n).toBeCloseTo(85.0511287798, 9);
    expect(s).toBeCloseTo(-85.0511287798, 9);
  });

  it("demo tile contains the demo centroid and is ~1.1 km wide", () => {
    const [w, s, e, n] = tileKeyBounds("15_24610_14157");
    // demo manifest centroid (lat, lon) = 23.7501, 90.379
    expect(w).toBeLessThan(90.379);
    expect(e).toBeGreaterThan(90.379);
    expect(s).toBeLessThan(23.7501);
    expect(n).toBeGreaterThan(23.7501);
    expect(e - w).toBeCloseTo(360 / 2 ** 15, 12);
  });

  it("neighbouring tiles share edges", () => {
    const a = tileBounds(15, 24610, 14157);
    const b = tileBounds(15, 24611, 14158);
    expect(b[0]).toBe(a[2]);
    expect(b[3]).toBe(a[1]);
  });

  it("rejects bad keys", () => {
    expect(() => parseTileKey("15_1")).toThrow();
    expect(() => parseTileKey("a_b_c")).toThrow();
  });
});

describe("tile bounds parity with the pipeline's tile_bounds_lonlat", () => {
  const fx: Record<string, number[]> = JSON.parse(
    readFileSync(new URL("../__fixtures__/tiles.json", import.meta.url), "utf8")
  );
  it("covers the pilot areas", () => {
    expect(Object.keys(fx).length).toBeGreaterThan(10);
  });
  it("matches every fixture tile to 1e-12°", () => {
    for (const [key, want] of Object.entries(fx)) {
      const got = tileKeyBounds(key);
      want.forEach((v, i) => expect(Math.abs(got[i] - v)).toBeLessThan(1e-12));
    }
  });
});
