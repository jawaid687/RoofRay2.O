import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Utm } from "./utm";

const fx = JSON.parse(
  readFileSync(new URL("../__fixtures__/utm.json", import.meta.url), "utf8")
) as { epsg: number; lon: number[]; lat: number[]; x: number[]; y: number[] };

describe("UTM vs pyproj (EPSG:32646)", () => {
  const utm = new Utm(fx.epsg);
  it("forward within 0.1 mm", () => {
    let worst = 0;
    fx.lon.forEach((lon, i) => {
      const [x, y] = utm.forward(lon, fx.lat[i]);
      worst = Math.max(worst, Math.hypot(x - fx.x[i], y - fx.y[i]));
    });
    console.log(`utm forward worst ${(worst * 1000).toExponential(2)} mm`);
    expect(worst).toBeLessThan(1e-4);
  });
  it("inverse within 1e-9° (≈ 0.1 mm)", () => {
    let worst = 0;
    fx.x.forEach((x, i) => {
      const [lon, lat] = utm.inverse(x, fx.y[i]);
      worst = Math.max(
        worst,
        Math.abs(lon - fx.lon[i]),
        Math.abs(lat - fx.lat[i])
      );
    });
    expect(worst).toBeLessThan(1e-9);
  });
  it("rejects non-UTM-north codes", () => {
    expect(() => new Utm(4326)).toThrow();
    expect(() => new Utm(32746)).toThrow();
  });
});
