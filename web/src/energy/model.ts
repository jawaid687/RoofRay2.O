/**
 * System AC energy for a panel layout: TS port of `roofray/irradiance/energy.py` (SHADE_ENGINE.md §6–7).
 * Parity fixture: `__fixtures__/energy.json` (annual < 0.5 %, CLAUDE.md testing expectations).
 *
 *   per orientation:   S[h,k] (shadeable, × patch bit), D[h,k] (sky diffuse, × SVF_h), G[h] (ground)
 *   per panel:         POA = S·v̄[patch] + D·s̄ + G;  Faiman T_c;  PVWatts DC
 *   per system:        Σ DC · losses · (1 + bifacial) → min(η · DC, AC rating);  mean of sub-samples × 1 h
 */
import { A, keysWithPrefix } from "../data/assumptions";
import type { Container } from "../data/bin";
import { aoiProjection, airmassKY, iamAshrae, perez } from "./perez";
import { RAD } from "../shade/angles";

const DHAKA_OFFSET_MS = 6 * 3600e3; // Asia/Dhaka = UTC+6, no DST (CLAUDE.md conventions)

export interface SunInputs {
  nHours: number;
  nSub: number;
  nPatches: number;
  zenith: Float32Array; // [n_h·n_sub] deg, apparent
  azimuth: Float32Array;
  patch: Int16Array; // −1 = sun down
  ghi: Float32Array; // [n_h] W/m²
  dni: Float32Array;
  dhi: Float32Array;
  dniExtra: Float32Array;
  temp: Float32Array; // °C
  wind: Float32Array; // m/s
  month: Uint8Array; // [n_h] 0-based Asia/Dhaka month of the hour start
}

/** `sun.bin` → model inputs. Hours are consecutive from `time_start_utc`. */
export function sunInputs(c: Container): SunInputs {
  const m = c.meta as {
    n_hours: number;
    n_sub: number;
    n_patches: number;
    time_start_utc: string;
  };
  const block = (k: string) => c.blocks[k].data;
  const t0 = Date.parse(m.time_start_utc);
  if (!Number.isFinite(t0))
    throw new Error(`sun.bin: bad time_start_utc ${m.time_start_utc}`);
  const month = new Uint8Array(m.n_hours);
  for (let h = 0; h < m.n_hours; h++)
    month[h] = new Date(t0 + h * 3600e3 + DHAKA_OFFSET_MS).getUTCMonth();
  return {
    nHours: m.n_hours,
    nSub: m.n_sub,
    nPatches: m.n_patches,
    zenith: block("zenith") as Float32Array,
    azimuth: block("azimuth") as Float32Array,
    patch: block("patch") as Int16Array,
    ghi: block("ghi") as Float32Array,
    dni: block("dni") as Float32Array,
    dhi: block("dhi") as Float32Array,
    dniExtra: block("dni_extra") as Float32Array,
    temp: block("temp") as Float32Array,
    wind: block("wind") as Float32Array,
    month,
  };
}

/** Per-sub-sample irradiance terms for one orientation (`poa.poa_components`). */
export interface Orientation {
  tilt: number;
  azimuth: number;
  S: Float64Array; // [n_h·n_sub] W/m²
  D: Float64Array;
  G: Float64Array; // [n_h]
}

export function orientation(
  sun: SunInputs,
  tilt: number,
  panelAz: number
): Orientation {
  const albedo = A("albedo.roof");
  const b0 = A("iam.ashrae_b0");
  const n = sun.nHours * sun.nSub;
  const S = new Float64Array(n);
  const D = new Float64Array(n);
  const G = new Float64Array(sun.nHours);
  const viewSky = (1 + Math.cos(tilt * RAD)) / 2;
  const viewGround = (1 - Math.cos(tilt * RAD)) / 2;
  for (let h = 0; h < sun.nHours; h++) {
    const dni = sun.dni[h];
    const dhi = sun.dhi[h];
    G[h] = sun.ghi[h] * albedo * viewGround;
    for (let k = 0; k < sun.nSub; k++) {
      const i = h * sun.nSub + k;
      if (sun.patch[i] < 0) {
        D[i] = dhi * viewSky;
        continue;
      }
      const zen = sun.zenith[i];
      const az = sun.azimuth[i];
      const cosT = aoiProjection(tilt, panelAz, zen, az);
      const p = perez(
        tilt,
        panelAz,
        dhi,
        dni,
        sun.dniExtra[h],
        zen,
        az,
        airmassKY(zen)
      );
      S[i] = (dni * Math.max(cosT, 0) + p.cs) * iamAshrae(cosT, b0);
      D[i] = p.iso + p.hz;
    }
  }
  return { tilt, azimuth: panelAz, S, D, G };
}

/**
 * Annual totals (kWh/m²) of one orientation's terms: `S[p]` the shadeable term summed over the sub-samples in
 * sky patch p, `D` the sky-diffuse term, `G` the ground term. A point with patch bits v and sky-view s then gets
 * POA = Σ_p v[p]·S[p] + s·D + G, the annual sum of the per-sub-sample POA in `panelDc` (linear in v and s).
 */
export interface AnnualTerms {
  S: Float64Array; // [n_patches]
  D: number;
  G: number;
}

export function annualTerms(sun: SunInputs, o: Orientation): AnnualTerms {
  const S = new Float64Array(sun.nPatches);
  let D = 0;
  let G = 0;
  for (let h = 0; h < sun.nHours; h++) {
    G += o.G[h] * sun.nSub;
    for (let k = 0; k < sun.nSub; k++) {
      const i = h * sun.nSub + k;
      if (sun.patch[i] >= 0) S[sun.patch[i]] += o.S[i];
      D += o.D[i];
    }
  }
  const scale = 1 / sun.nSub / 1000;
  for (let p = 0; p < S.length; p++) S[p] *= scale;
  return { S, D: D * scale, G: G * scale };
}

/** Unshaded annual POA (v = 1, SVF = 1), kWh/m². */
export function unshadedPoa(t: AnnualTerms): number {
  let s = t.D + t.G;
  for (let p = 0; p < t.S.length; p++) s += t.S[p];
  return s;
}

/** A panel's covered cells, reduced: v̄[patch] = mean bit, svf = mean SVF_h (uint8/255). */
export interface PanelCells {
  vbar: Float64Array; // [n_patches]
  svf: number;
}

/** `vis` is the chunk's packed block (`words` uint32 per cell, bit p of word p>>5, LSB first). */
export function panelCells(
  vis: Uint32Array,
  svfU8: Uint8Array,
  cells: ArrayLike<number>,
  words: number,
  nPatches: number
): PanelCells {
  const vbar = new Float64Array(nPatches);
  let svf = 0;
  const n = cells.length;
  if (n === 0)
    throw new Error("panelCells: a panel must cover at least one cell");
  for (let c = 0; c < n; c++) {
    const cell = cells[c];
    svf += svfU8[cell];
    const base = cell * words;
    for (let w = 0; w < words; w++) {
      let word = vis[base + w];
      while (word !== 0) {
        const bit = 31 - Math.clz32(word & -word); // lowest set bit
        const p = (w << 5) + bit;
        if (p < nPatches) vbar[p] += 1;
        word &= word - 1;
      }
    }
  }
  for (let p = 0; p < nPatches; p++) vbar[p] /= n;
  return { vbar, svf: svf / 255 / n };
}

export interface PanelElectrical {
  p_stc_w: number;
  gamma_p_pct_per_c: number;
  bifacial: boolean;
  lid: boolean;
}

// every `losses.*` assumption is a multiplicative DC loss, LID only for `lid` panels (SHADE_ENGINE §7)
const LID_KEY = "losses.lid_poly";

/** Π(1 − loss) × (1 + bifacial rear gain); the rear side is the gain factor, the front gets the full POA (§6). */
export function lossFactor(p: PanelElectrical): number {
  let factor = 1;
  for (const k of keysWithPrefix("losses."))
    if (p.lid || k !== LID_KEY) factor *= 1 - A(k);
  return factor * (1 + (p.bifacial ? A("bifacial.gain") : 0));
}

/** Smallest standard inverter ≥ kWp / DC-AC ratio; above the largest, as many of the largest as needed (W). */
export function inverterAcW(dcKwp: number): number {
  const need = dcKwp / A("inverter.dc_ac_ratio");
  const sizes = [...A<number[]>("inverter.standard_sizes_kw")].sort(
    (a, b) => a - b
  );
  const fit = sizes.find((s) => s >= need - 1e-9);
  const max = sizes[sizes.length - 1];
  return 1000 * (fit ?? max * Math.ceil(need / max - 1e-9));
}

/** One panel's raw DC (W, before system losses) per sub-sample, added into `acc`; returns its annual POA and DC. */
export function panelDc(
  sun: SunInputs,
  o: Orientation,
  cells: PanelCells,
  p: PanelElectrical,
  acc?: Float64Array
): { poaKwhM2: number; dcKwh: number } {
  const u0 = A("temp.faiman_u0");
  const u1 = A("temp.faiman_u1");
  const gamma = p.gamma_p_pct_per_c / 100;
  const { vbar, svf } = cells;
  let poaSum = 0;
  let dcSum = 0;
  for (let h = 0; h < sun.nHours; h++) {
    const ta = sun.temp[h];
    const u = u0 + u1 * sun.wind[h];
    const g = o.G[h];
    for (let k = 0; k < sun.nSub; k++) {
      const i = h * sun.nSub + k;
      const pt = sun.patch[i];
      const poa = (pt >= 0 ? o.S[i] * vbar[pt] : 0) + o.D[i] * svf + g;
      const tc = ta + poa / u;
      const dc = Math.max(
        ((p.p_stc_w * poa) / 1000) * (1 + gamma * (tc - 25)),
        0
      );
      poaSum += poa;
      dcSum += dc;
      if (acc) acc[i] += dc;
    }
  }
  const scale = 1 / sun.nSub / 1000;
  return { poaKwhM2: poaSum * scale, dcKwh: dcSum * scale };
}

export interface SystemEnergy {
  monthlyAcKwh: Float64Array; // [12]
  annualAcKwh: number;
  annualDcKwh: number; // after losses, before the inverter
  panelDcKwh: Float64Array; // raw DC per panel (before losses)
  panelPoaKwhM2: Float64Array;
}

export function systemEnergy(
  sun: SunInputs,
  o: Orientation,
  panels: PanelCells[],
  p: PanelElectrical,
  acRatedW: number
): SystemEnergy {
  const acc = new Float64Array(sun.nHours * sun.nSub);
  const panelDcKwh = new Float64Array(panels.length);
  const panelPoaKwhM2 = new Float64Array(panels.length);
  panels.forEach((c, j) => {
    const r = panelDc(sun, o, c, p, acc);
    panelDcKwh[j] = r.dcKwh;
    panelPoaKwhM2[j] = r.poaKwhM2;
  });
  // losses + inverter on the accumulated per-sub-sample raw DC (W)
  const loss = lossFactor(p);
  const eta = A("inverter.efficiency");
  const monthly = new Float64Array(12);
  let dcNet = 0;
  for (let h = 0; h < sun.nHours; h++) {
    let ac = 0;
    for (let k = 0; k < sun.nSub; k++) {
      const dc = acc[h * sun.nSub + k] * loss;
      dcNet += dc;
      ac += Math.min(eta * dc, acRatedW);
    }
    monthly[sun.month[h]] += ac / sun.nSub / 1000;
  }
  return {
    monthlyAcKwh: monthly,
    annualAcKwh: monthly.reduce((a, b) => a + b, 0),
    annualDcKwh: dcNet / sun.nSub / 1000,
    panelDcKwh,
    panelPoaKwhM2,
  };
}
