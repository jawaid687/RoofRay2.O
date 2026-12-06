import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { colorAt, cssGradient, type ColormapName } from "./colormap";

const fx = JSON.parse(
  readFileSync(
    new URL("../__fixtures__/colormap.json", import.meta.url),
    "utf8"
  )
) as {
  lo: number;
  hi: number;
  values: (number | null)[];
  rgba: Record<string, number[][]>;
};

describe("colormap parity with the pipeline's colorize", () => {
  for (const [name, expected] of Object.entries(fx.rgba)) {
    it(`${name}: identical RGBA`, () => {
      const got = fx.values.map((v) =>
        colorAt(name as ColormapName, v ?? NaN, fx.lo, fx.hi)
      );
      expect(got).toEqual(expected);
    });
  }
  it("builds a legend gradient", () => {
    expect(cssGradient("solar")).toMatch(
      /^linear-gradient\(to right, rgb\(27,12,65\) 0%/
    );
  });
});
