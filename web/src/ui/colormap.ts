/**
 * Colour ramps from `shared/colormaps.json` (shared/schemas/web_export.md). Same interpolation as the
 * pipeline's `export/artifacts.colorize`: t = clamp((v − lo)/(hi − lo)), linear sRGB between stops,
 * rounded to the nearest integer; non-finite → transparent. Legends and the baked PNGs therefore match.
 */
import ramps from "../../../shared/colormaps.json";
import { A } from "../data/assumptions";

export type ColormapName = keyof typeof ramps;
type Stop = { t: number; rgb: [number, number, number] };

const parsed: Record<string, Stop[]> = {};
for (const [name, def] of Object.entries(ramps)) {
  parsed[name] = (def.stops as [number, string][]).map(([t, hex]) => ({
    t,
    rgb: [
      parseInt(hex.slice(1, 3), 16),
      parseInt(hex.slice(3, 5), 16),
      parseInt(hex.slice(5, 7), 16),
    ],
  }));
}

/** np.round semantics (ties to even). Midpoints are common: value 50 of [0, 100] lands exactly between stops. */
function roundHalfEven(x: number): number {
  const r = Math.round(x);
  return Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r;
}

/** RGBA 0–255 for `value` over [lo, hi]. */
export function colorAt(
  name: ColormapName,
  value: number,
  lo: number,
  hi: number
): [number, number, number, number] {
  if (!Number.isFinite(value)) return [0, 0, 0, 0];
  const stops = parsed[name];
  const t = Math.min(1, Math.max(0, (value - lo) / Math.max(hi - lo, 1e-9)));
  let k = 0;
  while (k < stops.length - 2 && t > stops[k + 1].t) k++;
  const a = stops[k];
  const b = stops[k + 1];
  const f = b.t > a.t ? Math.min(1, Math.max(0, (t - a.t) / (b.t - a.t))) : 0;
  const c = (i: number) => roundHalfEven(a.rgb[i] + (b.rgb[i] - a.rgb[i]) * f);
  return [c(0), c(1), c(2), 255];
}

/** CSS linear-gradient of a ramp (for legends). */
export function cssGradient(
  name: ColormapName,
  direction = "to right"
): string {
  const stops = parsed[name].map(
    (s) => `rgb(${s.rgb.join(",")}) ${(s.t * 100).toFixed(0)}%`
  );
  return `linear-gradient(${direction}, ${stops.join(", ")})`;
}

/** Best ROI shading-loss limit; the `shading_loss` ramp spans [0, 2 × limit] so the limit sits at mid-ramp. */
export const ROI_LOSS_LIMIT = A("layout.max_shading_loss_best_roi");
export const SHADING_LOSS_DOMAIN: [number, number] = [0, 2 * ROI_LOSS_LIMIT];
