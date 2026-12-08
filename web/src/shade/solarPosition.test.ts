import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  dayOfYear,
  dhakaParts,
  dhakaToUtcMs,
  monthDay,
  sunPosition,
} from "./solarPosition";

const fx = JSON.parse(
  readFileSync(
    new URL("../__fixtures__/solar_position.json", import.meta.url),
    "utf8"
  )
) as {
  lat: number;
  lon: number;
  t_ms: number[];
  zenith: number[];
  azimuth: number[];
};

/** Angular separation (deg) between two (zenith, azimuth) directions. */
function sep(z1: number, a1: number, z2: number, a2: number): number {
  const r = Math.PI / 180;
  const v = (z: number, a: number) => [
    Math.sin(z * r) * Math.sin(a * r),
    Math.sin(z * r) * Math.cos(a * r),
    Math.cos(z * r),
  ];
  const p = v(z1, a1);
  const q = v(z2, a2);
  return Math.acos(Math.min(1, p[0] * q[0] + p[1] * q[1] + p[2] * q[2])) / r;
}

describe("NOAA solar position vs pvlib SPA (Dhaka, one year)", () => {
  const n = fx.t_ms.length;
  const dz: number[] = [];
  const ds: number[] = [];
  for (let i = 0; i < n; i++) {
    const p = sunPosition(fx.t_ms[i], fx.lat, fx.lon);
    dz.push(Math.abs(p.zenith - fx.zenith[i]));
    ds.push(sep(p.zenith, p.azimuth, fx.zenith[i], fx.azimuth[i]));
  }
  const max = (a: number[]) => a.reduce((m, v) => Math.max(m, v), 0);

  it(`covers the year (${n} samples, apparent elevation > −1°)`, () => {
    expect(n).toBeGreaterThan(4000);
  });
  it("zenith within 0.05°", () => {
    expect(max(dz)).toBeLessThan(0.05);
  });
  it("angular separation within 0.05° (azimuth error weighted by sin z)", () => {
    console.log(
      `max |Δzenith| ${max(dz).toFixed(4)}°, max separation ${max(ds).toFixed(4)}°`
    );
    expect(max(ds)).toBeLessThan(0.05);
  });
  // raw azimuth is ill-conditioned near the zenith (Δaz ≈ separation / sin z; Dhaka's June sun reaches z ≈ 0.4°)
  it("raw azimuth within 0.05° when zenith ≥ 10°", () => {
    let m = 0;
    for (let i = 0; i < n; i++) {
      if (fx.zenith[i] < 10) continue;
      const p = sunPosition(fx.t_ms[i], fx.lat, fx.lon);
      m = Math.max(
        m,
        Math.abs(((p.azimuth - fx.azimuth[i] + 540) % 360) - 180)
      );
    }
    console.log(`max |Δazimuth| (z ≥ 10°) ${m.toFixed(4)}°`);
    expect(m).toBeLessThan(0.05);
  });
});

describe("Dhaka time helpers", () => {
  it("UTC+6, no DST", () => {
    expect(new Date(dhakaToUtcMs(2026, 6, 21, 12 * 60)).toISOString()).toBe(
      "2026-06-21T06:00:00.000Z"
    );
  });
  it("day of year round trip", () => {
    expect(dayOfYear(2026, 12, 31)).toBe(365);
    expect(monthDay(2026, dayOfYear(2026, 3, 21))).toEqual([3, 21]);
  });
});

describe("dhakaParts", () => {
  it("inverts dhakaToUtcMs, including across the UTC date line", () => {
    for (const [y, m, d, min] of [
      [2026, 3, 21, 9 * 60],
      [2026, 12, 31, 23 * 60 + 55], // 17:55 UTC same day
      [2027, 1, 1, 2 * 60], // 20:00 UTC on 31 Dec 2026
      [2028, 2, 29, 0],
    ]) {
      const p = dhakaParts(dhakaToUtcMs(y, m, d, min));
      expect(p).toEqual({ year: y, doy: dayOfYear(y, m, d), minute: min });
    }
  });
});
