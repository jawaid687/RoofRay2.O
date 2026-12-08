/**
 * Solar position in the browser (SHADE_ENGINE.md §9): NOAA / Meeus low-precision algorithm
 * (equation of time, declination, hour angle) + atmospheric refraction in the SPA form pvlib uses
 * (pressure/temperature from assumptions `solar.refraction_*` = pvlib defaults), so the apparent position matches pvlib `nrel_numpy` to < 0.05°.
 * Angles in degrees; azimuth clockwise from true north (180° = south). Input time: UTC epoch ms.
 */

import { A } from "../data/assumptions";
import { DEG, RAD } from "./angles";

const REFRACTION_P_HPA = A("solar.refraction_pressure");
const REFRACTION_T_C = A("solar.refraction_temp");

export interface SunPos {
  zenith: number; // apparent, deg
  altitude: number; // 90 − zenith
  azimuth: number; // deg clockwise from N, [0, 360)
  declination: number; // deg
  eqTimeMin: number; // equation of time, minutes
}

export function sunPosition(
  utcMs: number,
  lat: number,
  lon: number,
  pressureHpa = REFRACTION_P_HPA,
  tempC = REFRACTION_T_C
): SunPos {
  const jd = utcMs / 86400000 + 2440587.5;
  const T = (jd - 2451545) / 36525;
  const L0 =
    (((280.46646 + T * (36000.76983 + 0.0003032 * T)) % 360) + 360) % 360;
  const M = 357.52911 + T * (35999.05029 - 0.0001537 * T);
  const e = 0.016708634 - T * (0.000042037 + 0.0000001267 * T);
  const Mr = M * RAD;
  const C =
    Math.sin(Mr) * (1.914602 - T * (0.004817 + 0.000014 * T)) +
    Math.sin(2 * Mr) * (0.019993 - 0.000101 * T) +
    Math.sin(3 * Mr) * 0.000289;
  const omega = (125.04 - 1934.136 * T) * RAD;
  const lambda = (L0 + C - 0.00569 - 0.00478 * Math.sin(omega)) * RAD; // apparent longitude
  const eps0 =
    23 +
    (26 + (21.448 - T * (46.815 + T * (0.00059 - T * 0.001813))) / 60) / 60;
  const eps = (eps0 + 0.00256 * Math.cos(omega)) * RAD;
  const decl = Math.asin(Math.sin(eps) * Math.sin(lambda));

  const y = Math.tan(eps / 2) ** 2;
  const L0r = L0 * RAD;
  const eqTime =
    4 *
    DEG *
    (y * Math.sin(2 * L0r) -
      2 * e * Math.sin(Mr) +
      4 * e * y * Math.sin(Mr) * Math.cos(2 * L0r) -
      0.5 * y * y * Math.sin(4 * L0r) -
      1.25 * e * e * Math.sin(2 * Mr));

  const minutesUtc = (((utcMs / 60000) % 1440) + 1440) % 1440;
  const tst = minutesUtc + eqTime + 4 * lon; // true solar time, minutes
  let ha = tst / 4 - 180;
  if (ha < -180) ha += 360;
  const har = ha * RAD;
  const phi = lat * RAD;

  const cosZ =
    Math.sin(phi) * Math.sin(decl) +
    Math.cos(phi) * Math.cos(decl) * Math.cos(har);
  const z0 = Math.acos(Math.min(1, Math.max(-1, cosZ))) * DEG;
  const az =
    (Math.atan2(
      Math.sin(har),
      Math.cos(har) * Math.sin(phi) - Math.tan(decl) * Math.cos(phi)
    ) *
      DEG +
      180 +
      360) %
    360;

  // refraction (SPA eq. 42–43): applied while the sun's upper limb is above the horizon
  const e0 = 90 - z0;
  let de = 0;
  if (e0 >= -(0.26667 + 0.5667)) {
    de =
      (pressureHpa / 1010) *
      (283 / (273 + tempC)) *
      (1.02 / (60 * Math.tan((e0 + 10.3 / (e0 + 5.11)) * RAD)));
  }
  const zenith = z0 - de;
  return {
    zenith,
    altitude: 90 - zenith,
    azimuth: az,
    declination: decl * DEG,
    eqTimeMin: eqTime,
  };
}

/** Unit vector toward the sun in local ENU (east, north, up). */
export function sunVector(p: SunPos): [number, number, number] {
  const a = p.azimuth * RAD;
  const h = p.altitude * RAD;
  return [Math.sin(a) * Math.cos(h), Math.cos(a) * Math.cos(h), Math.sin(h)];
}

/** Dhaka local time (UTC+6, no DST) → UTC ms. `minuteOfDay` in [0, 1440). */
export const DHAKA_UTC_OFFSET_MIN = 360;

export function dhakaToUtcMs(
  year: number,
  month: number,
  day: number,
  minuteOfDay: number
): number {
  return (
    Date.UTC(year, month - 1, day) +
    (minuteOfDay - DHAKA_UTC_OFFSET_MIN) * 60000
  );
}

/** Day-of-year (1-based) → [month, day] for `year`. */
export function monthDay(year: number, doy: number): [number, number] {
  const d = new Date(Date.UTC(year, 0, doy));
  return [d.getUTCMonth() + 1, d.getUTCDate()];
}

export function dayOfYear(year: number, month: number, day: number): number {
  return (
    Math.round(
      (Date.UTC(year, month - 1, day) - Date.UTC(year, 0, 1)) / 86400000
    ) + 1
  );
}

/** UTC ms → Asia/Dhaka { year, doy, minute } (inverse of `dhakaToUtcMs`). */
export function dhakaParts(utcMs: number): {
  year: number;
  doy: number;
  minute: number;
} {
  const d = new Date(utcMs + DHAKA_UTC_OFFSET_MIN * 60000);
  const year = d.getUTCFullYear();
  return {
    year,
    doy: dayOfYear(year, d.getUTCMonth() + 1, d.getUTCDate()),
    minute: d.getUTCHours() * 60 + d.getUTCMinutes(),
  };
}
