/**
 * WGS84 ↔ UTM (north zones, EPSG:326zz): transverse Mercator with Krüger's series to n⁶ (Karney 2011,
 * "Transverse Mercator with an accuracy of a few nanometers"; the series pyproj/PROJ `etmerc` uses), so
 * chunk coordinates (`footprint_utm`, `cell_ij` origins) map onto the map. Fixed geodesy, not assumptions.
 * Accuracy within a zone: far below 1 mm (parity fixture `__fixtures__/utm.json`, pyproj).
 */
import { DEG, RAD } from "../shade/angles";

const A_WGS84 = 6378137;
const F = 1 / 298.257223563;
const K0 = 0.9996;
const E0 = 500000;

const N = F / (2 - F);
const E = Math.sqrt(F * (2 - F)); // first eccentricity
const n2 = N * N,
  n3 = n2 * N,
  n4 = n3 * N,
  n5 = n4 * N,
  n6 = n5 * N;
const RECT = (A_WGS84 / (1 + N)) * (1 + n2 / 4 + n4 / 64 + n6 / 256); // rectifying radius A
const ALPHA = [
  N / 2 -
    (2 * n2) / 3 +
    (5 * n3) / 16 +
    (41 * n4) / 180 -
    (127 * n5) / 288 +
    (7891 * n6) / 37800,
  (13 * n2) / 48 -
    (3 * n3) / 5 +
    (557 * n4) / 1440 +
    (281 * n5) / 630 -
    (1983433 * n6) / 1935360,
  (61 * n3) / 240 -
    (103 * n4) / 140 +
    (15061 * n5) / 26880 +
    (167603 * n6) / 181440,
  (49561 * n4) / 161280 - (179 * n5) / 168 + (6601661 * n6) / 7257600,
  (34729 * n5) / 80640 - (3418889 * n6) / 1995840,
  (212378941 * n6) / 319334400,
];
const BETA = [
  N / 2 -
    (2 * n2) / 3 +
    (37 * n3) / 96 -
    n4 / 360 -
    (81 * n5) / 512 +
    (96199 * n6) / 604800,
  n2 / 48 +
    n3 / 15 -
    (437 * n4) / 1440 +
    (46 * n5) / 105 -
    (1118711 * n6) / 3870720,
  (17 * n3) / 480 - (37 * n4) / 840 - (209 * n5) / 4480 + (5569 * n6) / 90720,
  (4397 * n4) / 161280 - (11 * n5) / 504 - (830251 * n6) / 7257600,
  (4583 * n5) / 161280 - (108847 * n6) / 3991680,
  (20648693 * n6) / 638668800,
];

export type XY = [number, number];

export class Utm {
  readonly lon0: number; // central meridian, deg
  constructor(readonly epsg: number) {
    const zone = epsg - 32600;
    if (!(zone >= 1 && zone <= 60))
      throw new Error(
        `EPSG:${epsg} is not a WGS84 UTM north zone (32601–32660)`
      );
    this.lon0 = (zone - 1) * 6 - 180 + 3;
  }

  /** lon/lat (deg) → easting/northing (m). */
  forward(lon: number, lat: number): XY {
    const phi = lat * RAD;
    const lam = (lon - this.lon0) * RAD;
    const s = Math.sin(phi);
    const t = Math.sinh(Math.atanh(s) - E * Math.atanh(E * s)); // tan of the conformal latitude
    const xiP = Math.atan2(t, Math.cos(lam));
    const etaP = Math.atanh(Math.sin(lam) / Math.sqrt(1 + t * t));
    let xi = xiP;
    let eta = etaP;
    for (let j = 1; j <= 6; j++) {
      xi += ALPHA[j - 1] * Math.sin(2 * j * xiP) * Math.cosh(2 * j * etaP);
      eta += ALPHA[j - 1] * Math.cos(2 * j * xiP) * Math.sinh(2 * j * etaP);
    }
    return [E0 + K0 * RECT * eta, K0 * RECT * xi];
  }

  /** easting/northing (m) → lon/lat (deg). */
  inverse(x: number, y: number): XY {
    const xi = y / (K0 * RECT);
    const eta = (x - E0) / (K0 * RECT);
    let xiP = xi;
    let etaP = eta;
    for (let j = 1; j <= 6; j++) {
      xiP -= BETA[j - 1] * Math.sin(2 * j * xi) * Math.cosh(2 * j * eta);
      etaP -= BETA[j - 1] * Math.cos(2 * j * xi) * Math.sinh(2 * j * eta);
    }
    const sh = Math.sinh(etaP);
    const c = Math.cos(xiP);
    const tauP = Math.sin(xiP) / Math.hypot(sh, c); // tan of the conformal latitude
    const lam = Math.atan2(sh, c);
    // geodetic tan φ from conformal tan φ' by Newton (Karney 2011 eqs. 7–9, 19–21)
    const e2m = 1 - E * E;
    let tau = tauP;
    for (let i = 0; i < 6; i++) {
      const s1 = Math.sqrt(1 + tau * tau);
      const sig = Math.sinh(E * Math.atanh((E * tau) / s1));
      const tp = tau * Math.sqrt(1 + sig * sig) - sig * s1;
      const d =
        ((tauP - tp) / Math.sqrt(1 + tp * tp)) *
        ((1 + e2m * tau * tau) / (e2m * s1));
      tau += d;
      if (Math.abs(d) < 1e-14) break;
    }
    return [this.lon0 + lam * DEG, Math.atan(tau) * DEG];
  }
}
