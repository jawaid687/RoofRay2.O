/**
 * Perez 1990 transposition, `allsitescomposite1990` coefficients: a line-by-line port of
 * `pvlib.irradiance.perez(..., return_components=True)` (pvlib 0.16) and `aoi_projection`, plus ASHRAE IAM and
 * Kasten-Young airmass. SHADE_ENGINE.md §6. Fixed published model constants, not project assumptions.
 */
import { RAD } from "../shade/angles";

// [f11, f12, f13] / [f21, f22, f23] per clearness bin (Perez et al. 1990, allsitescomposite1990)
const F1C = [
  [-0.008, 0.588, -0.062],
  [0.13, 0.683, -0.151],
  [0.33, 0.487, -0.221],
  [0.568, 0.187, -0.295],
  [0.873, -0.392, -0.362],
  [1.132, -1.237, -0.412],
  [1.06, -1.6, -0.359],
  [0.678, -0.327, -0.25],
];
const F2C = [
  [-0.06, 0.072, -0.022],
  [-0.019, 0.066, -0.029],
  [0.055, -0.064, -0.026],
  [0.109, -0.152, -0.014],
  [0.226, -0.462, 0.001],
  [0.288, -0.823, 0.056],
  [0.264, -1.127, 0.131],
  [0.156, -1.377, 0.251],
];
const EPS_BINS = [0, 1.065, 1.23, 1.5, 1.95, 2.8, 4.5, 6.2];
const KAPPA = 1.041; // zenith in radians
const COS85 = Math.cos(85 * RAD);

/** cos(AOI), clipped to [−1, 1] (pvlib `aoi_projection`). */
export function aoiProjection(
  tilt: number,
  panelAz: number,
  zenith: number,
  azimuth: number
): number {
  const p =
    Math.cos(tilt * RAD) * Math.cos(zenith * RAD) +
    Math.sin(tilt * RAD) *
      Math.sin(zenith * RAD) *
      Math.cos((azimuth - panelAz) * RAD);
  return Math.min(1, Math.max(-1, p));
}

/** Relative airmass, Kasten & Young 1989 (pvlib `kastenyoung1989`); NaN when zenith > 90°. */
export function airmassKY(zenith: number): number {
  if (!(zenith <= 90)) return NaN;
  return (
    1 /
    (Math.cos(zenith * RAD) +
      0.50572 * Math.pow(6.07995 + (90 - zenith), -1.6364))
  );
}

/** ASHRAE IAM `1 − b0(1/cosθ − 1)`, clipped to [0, 1], 0 when cosθ ≤ 0 (`poa.iam_ashrae`). */
export function iamAshrae(cosT: number, b0: number): number {
  if (!(cosT > 0)) return 0;
  return Math.min(1, Math.max(0, 1 - b0 * (1 / cosT - 1)));
}

export interface PerezComponents {
  iso: number;
  cs: number;
  hz: number;
}

const ZERO: PerezComponents = { iso: 0, cs: 0, hz: 0 };

/** Sky-diffuse components on the tilted plane (W/m²); all 0 where pvlib's total is 0 or NaN. */
export function perez(
  tilt: number,
  panelAz: number,
  dhi: number,
  dni: number,
  dniExtra: number,
  zenith: number,
  azimuth: number,
  airmass: number
): PerezComponents {
  if (Number.isNaN(airmass)) return ZERO;
  const z = zenith * RAD;
  const delta = (dhi * airmass) / dniExtra;
  const z3 = KAPPA * z * z * z;
  const eps = ((dhi + dni) / dhi + z3) / (1 + z3); // dhi = 0 → ±Inf / NaN, handled below
  if (Number.isNaN(eps)) return ZERO;
  // np.digitize(eps, EPS_BINS) − 1: index of the last bin edge ≤ eps (−1 → NaN coefficients → total NaN)
  let bin = -1;
  for (let i = 0; i < EPS_BINS.length; i++) if (eps >= EPS_BINS[i]) bin = i;
  if (bin < 0) return ZERO;
  const f1 = Math.max(F1C[bin][0] + F1C[bin][1] * delta + F1C[bin][2] * z, 0);
  const f2 = F2C[bin][0] + F2C[bin][1] * delta + F2C[bin][2] * z;
  const a = Math.max(aoiProjection(tilt, panelAz, zenith, azimuth), 0);
  const b = Math.max(Math.cos(zenith * RAD), COS85);
  const t1 = 0.5 * (1 - f1) * (1 + Math.cos(tilt * RAD));
  const t2 = (f1 * a) / b;
  const t3 = f2 * Math.sin(tilt * RAD);
  const total = dhi * (t1 + t2 + t3);
  if (!(total > 0)) return ZERO; // pvlib: max(total, 0), and components zeroed where the total is 0 (or NaN)
  return { iso: dhi * t1, cs: dhi * t2, hz: dhi * t3 };
}
