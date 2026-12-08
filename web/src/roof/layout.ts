/**
 * Flat-roof panel layout (FINANCE_MODEL.md §2): row pitch from the winter-solstice sun, a 4 × 4 search over grid
 * origin offsets, per-candidate yield from the energy model on the cells under each panel, and the presets.
 *
 * Frame: the roof's local true-north ENU metres. Row coordinates (a, b): b along the panel's facing direction
 * f = (sin A_p, cos A_p), a along the row r = (cos A_p, −sin A_p). A panel (portrait, long side L up the slope)
 * covers a ∈ [a0, a0 + W], b ∈ [b0, b0 + L·cos β] on the roof plane.
 */
import { A } from "../data/assumptions";
import {
  lossFactor,
  inverterAcW,
  panelCells,
  panelDc,
  systemEnergy,
  type Orientation,
  type PanelCells,
  type PanelElectrical,
  type SunInputs,
  type SystemEnergy,
} from "../energy/model";
import { RAD } from "../shade/angles";
import type { MultiPolygon, Pair, Ring, Sun } from "../shade/geometry";
import { dhakaToUtcMs, sunPosition } from "../shade/solarPosition";
import type { Roof } from "./roof";

export interface PanelType extends PanelElectrical {
  id: string;
  name: string;
  length_m: number;
  width_m: number;
  efficiency: number;
  degradation_pct_per_yr: number;
}

/** Axis-aligned rectangle in row coordinates (a along the row, b along the facing direction). */
export interface Rect {
  a0: number;
  a1: number;
  b0: number;
  b1: number;
}

/** Suns that set the row gap: `layout.pitch_date` at each of `layout.pitch_hours` (Asia/Dhaka), in `year`. */
export function pitchSuns(lat: number, lon: number, year: number): Sun[] {
  const [mm, dd] = A<string>("layout.pitch_date").split("-").map(Number);
  return A<number[]>("layout.pitch_hours").map((h) => {
    const p = sunPosition(dhakaToUtcMs(year, mm, dd, h * 60), lat, lon);
    return { altitude: p.altitude, azimuth: p.azimuth };
  });
}

/**
 * Row pitch (m) on flat ground: depth + gap, gap = rise·cos(A_s − A_p)/tan α_s at the worst of the pitch suns
 * (FINANCE_MODEL §2.3). A sun behind the row plane (cos ≤ 0) or below the horizon needs no gap.
 */
export function rowPitch(
  lengthM: number,
  tilt: number,
  panelAz: number,
  suns: Sun[]
): number {
  const rise = lengthM * Math.sin(tilt * RAD);
  const depth = lengthM * Math.cos(tilt * RAD);
  let gap = 0;
  for (const s of suns) {
    if (s.altitude <= 0) continue;
    const c = Math.cos((s.azimuth - panelAz) * RAD);
    if (c > 0) gap = Math.max(gap, (rise * c) / Math.tan(s.altitude * RAD));
  }
  return depth + gap;
}

/** Local (E, N) → row coordinates (a, b) for panel azimuth `az`. */
export const toRow = (p: Pair, az: number): Pair => {
  const s = Math.sin(az * RAD);
  const c = Math.cos(az * RAD);
  return [p[0] * c - p[1] * s, p[0] * s + p[1] * c]; // (a, b) = (p·r, p·f)
};
const fromRow = (a: number, b: number, az: number): Pair => {
  const s = Math.sin(az * RAD);
  const c = Math.cos(az * RAD);
  return [a * c + b * s, -a * s + b * c];
};

/** Even-odd point-in-polygon over any set of rings (parts and holes alike). */
function pointInRings(x: number, y: number, rings: Ring[]): boolean {
  let inside = false;
  for (const r of rings)
    for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
      const [xi, yi] = r[i];
      const [xj, yj] = r[j];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi)
        inside = !inside;
    }
  return inside;
}

/** Does segment p→q pass through the open rectangle (Liang–Barsky)? */
function segmentHitsRect(p: Pair, q: Pair, r: Rect): boolean {
  let t0 = 0;
  let t1 = 1;
  const dx = q[0] - p[0];
  const dy = q[1] - p[1];
  // boundary k inside iff P·t ≤ Q; P < 0 enters, P > 0 leaves
  const clip = (P: number, Q: number): boolean => {
    if (P === 0) return Q > 0; // parallel: must lie strictly on the inner side
    const t = Q / P;
    if (P < 0) {
      if (t > t1) return false;
      if (t > t0) t0 = t;
    } else {
      if (t < t0) return false;
      if (t < t1) t1 = t;
    }
    return true;
  };
  return (
    clip(-dx, p[0] - r.a0) &&
    clip(dx, r.a1 - p[0]) &&
    clip(-dy, p[1] - r.b0) &&
    clip(dy, r.b1 - p[1]) &&
    t1 - t0 > 1e-12
  );
}

/**
 * Is the rect inside the even-odd region of `rings` (any number of parts and holes, in row coordinates)?
 * No ring edge may enter the rect's (slightly shrunk) interior, so the whole interior lies in one region,
 * and the centre decides which. This holds for any rings, so it relies on no property of the input:
 * holes, several parts, even self-intersecting rings (their even-odd region) are handled.
 */
export function rectInRings(r: Rect, rings: Ring[]): boolean {
  if (!pointInRings((r.a0 + r.a1) / 2, (r.b0 + r.b1) / 2, rings)) return false;
  const e = 1e-7; // edges lying exactly on the rect boundary are allowed
  const inner: Rect = {
    a0: r.a0 + e,
    a1: r.a1 - e,
    b0: r.b0 + e,
    b1: r.b1 - e,
  };
  for (const ring of rings)
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++)
      if (segmentHitsRect(ring[j], ring[i], inner)) return false;
  return true;
}

export interface Slot {
  a0: number;
  b0: number;
}

export interface Grid {
  pitch: number;
  depth: number; // L·cos β
  width: number; // W
  stepA: number; // W + gap
  offset: [number, number]; // chosen origin offset (m) in (a, b)
  slots: Slot[];
}

const slotRect = (g: Pick<Grid, "width" | "depth">, s: Slot): Rect => ({
  a0: s.a0,
  a1: s.a0 + g.width,
  b0: s.b0,
  b1: s.b0 + g.depth,
});

/** All panel slots fully inside the usable area, at the offset that fits the most (first wins ties). */
export function candidateGrid(
  usable: MultiPolygon,
  panel: Pick<PanelType, "length_m" | "width_m">,
  tilt: number,
  panelAz: number,
  pitchSunList: Sun[]
): Grid {
  const pitch = rowPitch(panel.length_m, tilt, panelAz, pitchSunList);
  const depth = panel.length_m * Math.cos(tilt * RAD);
  const width = panel.width_m;
  const stepA = width + A("layout.panel_gap");
  const steps = A("layout.offset_steps");
  const empty: Grid = { pitch, depth, width, stepA, offset: [0, 0], slots: [] };
  const rings = usable
    .flat()
    .filter((r) => r.length >= 3)
    .map((r) => r.map((p) => toRow(p, panelAz)));
  if (!rings.length) return empty;
  let [amin, bmin, amax, bmax] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const ring of rings)
    for (const [a, b] of ring) {
      amin = Math.min(amin, a);
      amax = Math.max(amax, a);
      bmin = Math.min(bmin, b);
      bmax = Math.max(bmax, b);
    }
  let best = empty;
  for (let oj = 0; oj < steps; oj++)
    for (let oi = 0; oi < steps; oi++) {
      const oa = (oi / steps) * stepA;
      const ob = (oj / steps) * pitch;
      const slots: Slot[] = [];
      for (let b0 = bmin + ob; b0 + depth <= bmax + 1e-9; b0 += pitch)
        for (let a0 = amin + oa; a0 + width <= amax + 1e-9; a0 += stepA)
          if (rectInRings(slotRect({ width, depth }, { a0, b0 }), rings))
            slots.push({ a0, b0 });
      if (slots.length > best.slots.length)
        best = { ...empty, offset: [oa, ob], slots };
    }
  return best;
}

/** The slot's footprint on the roof (local metres, counter-clockwise in (a, b)). */
export function slotRing(g: Grid, s: Slot, panelAz: number): Ring {
  const r = slotRect(g, s);
  return [
    fromRow(r.a0, r.b0, panelAz),
    fromRow(r.a1, r.b0, panelAz),
    fromRow(r.a1, r.b1, panelAz),
    fromRow(r.a0, r.b1, panelAz),
  ];
}

/**
 * Roof cells whose centres lie under each slot (half-open: a0 ≤ a < a1, b0 ≤ b < b1).
 * A uniform 1 m bucket index narrows the search; it needs no epsilon: a cell sits in bucket ⌊a − a_min⌋ and a
 * slot scans buckets ⌊a0 − a_min⌋ … ⌊a1 − a_min⌋, and ⌊·⌋ is monotone, so every cell with a0 ≤ a < a1 is
 * scanned whatever rounding the coordinates carry; the exact test is the comparison on the cell itself.
 */
export function cellsUnderSlots(
  roof: Roof,
  g: Grid,
  panelAz: number
): Int32Array[] {
  const n = roof.nCells;
  if (n === 0) return g.slots.map(() => new Int32Array(0));
  const ca = new Float64Array(n);
  const cb = new Float64Array(n);
  let amin = Infinity;
  let bmin = Infinity;
  let amax = -Infinity;
  let bmax = -Infinity;
  for (let k = 0; k < n; k++) {
    const [a, b] = toRow([roof.cx[k], roof.cy[k]], panelAz);
    ca[k] = a;
    cb[k] = b;
    amin = Math.min(amin, a);
    bmin = Math.min(bmin, b);
    amax = Math.max(amax, a);
    bmax = Math.max(bmax, b);
  }
  const nx = Math.floor(amax - amin) + 1; // bucket of amax is the last one
  const ny = Math.floor(bmax - bmin) + 1;
  const head = new Int32Array(Math.max(0, nx * ny)).fill(-1);
  const next = new Int32Array(n);
  for (let k = 0; k < n; k++) {
    const bi = Math.floor(ca[k] - amin) + nx * Math.floor(cb[k] - bmin);
    next[k] = head[bi];
    head[bi] = k;
  }
  return g.slots.map((s) => {
    const r = slotRect(g, s);
    const out: number[] = [];
    const i0 = Math.max(0, Math.floor(r.a0 - amin));
    const i1 = Math.min(nx - 1, Math.floor(r.a1 - amin));
    const j0 = Math.max(0, Math.floor(r.b0 - bmin));
    const j1 = Math.min(ny - 1, Math.floor(r.b1 - bmin));
    for (let j = j0; j <= j1; j++)
      for (let i = i0; i <= i1; i++)
        for (let k = head[i + nx * j]; k >= 0; k = next[k])
          if (ca[k] >= r.a0 && ca[k] < r.a1 && cb[k] >= r.b0 && cb[k] < r.b1)
            out.push(k);
    return Int32Array.from(out);
  });
}

export interface Candidate {
  ring: Ring; // local metres
  cells: Int32Array;
  poaKwhM2: number; // annual POA on the panel
  shadingLoss: number; // 1 − POA / unshaded POA (same orientation; the baseline includes the ground term, §10)
  dcKwh: number; // raw DC, before system losses
  acKwhEst: number; // dcKwh · losses · η_inv (no clipping): for ranking only
  pc: PanelCells;
}

export interface CandidateSet {
  panel: PanelType;
  tilt: number;
  azimuth: number;
  grid: Grid;
  candidates: Candidate[];
  rejectedNoCells: number; // slots with no roof cell centre under them (should not happen: usable ⊂ footprint)
}

/** Unshaded annual POA (v̄ = 1, SVF = 1) for an orientation. */
export function unshadedPoa(sun: SunInputs, o: Orientation): number {
  let s = 0;
  for (let h = 0; h < sun.nHours; h++) {
    for (let k = 0; k < sun.nSub; k++) {
      const i = h * sun.nSub + k;
      s += (sun.patch[i] >= 0 ? o.S[i] : 0) + o.D[i] + o.G[h];
    }
  }
  return s / sun.nSub / 1000;
}

export function candidates(
  roof: Roof,
  sun: SunInputs,
  o: Orientation,
  panel: PanelType,
  pitchSunList: Sun[],
  unshaded = unshadedPoa(sun, o)
): CandidateSet {
  const grid = candidateGrid(
    roof.usable,
    panel,
    o.tilt,
    o.azimuth,
    pitchSunList
  );
  const under = cellsUnderSlots(roof, grid, o.azimuth);
  const acPerDc = lossFactor(panel) * A("inverter.efficiency");
  const out: Candidate[] = [];
  const slots: Slot[] = [];
  let rejected = 0;
  grid.slots.forEach((s, i) => {
    if (under[i].length === 0) {
      rejected++;
      return;
    }
    const pc = panelCells(
      roof.vis,
      roof.svf,
      under[i],
      roof.words,
      roof.nPatches
    );
    const r = panelDc(sun, o, pc, panel);
    slots.push(s);
    out.push({
      ring: slotRing(grid, s, o.azimuth),
      cells: under[i],
      poaKwhM2: r.poaKwhM2,
      shadingLoss: unshaded > 0 ? Math.max(0, 1 - r.poaKwhM2 / unshaded) : 0,
      dcKwh: r.dcKwh,
      acKwhEst: r.dcKwh * acPerDc,
      pc,
    });
  });
  return {
    panel,
    tilt: o.tilt,
    azimuth: o.azimuth,
    grid: { ...grid, slots },
    candidates: out,
    rejectedNoCells: rejected,
  };
}

export type Preset = "max" | "roi" | "match";

export interface Layout {
  preset: Preset;
  panel: PanelType;
  tilt: number;
  azimuth: number;
  chosen: number[]; // indices into the candidate set
  nPanels: number;
  kwp: number;
  acRatedW: number;
  energy: SystemEnergy | null; // null when no panel fits
  specificYield: number; // kWh/kWp/yr
  shadingLossMean: number; // panel mean
  targetMet: boolean | null; // match preset only
}

function evaluate(
  set: CandidateSet,
  chosen: number[],
  sun: SunInputs,
  o: Orientation,
  preset: Preset,
  target: number | null
): Layout {
  const kwp = (chosen.length * set.panel.p_stc_w) / 1000;
  const acRatedW = chosen.length ? inverterAcW(kwp) : 0;
  const energy = chosen.length
    ? systemEnergy(
        sun,
        o,
        chosen.map((i) => set.candidates[i].pc),
        set.panel,
        acRatedW
      )
    : null;
  const loss = chosen.reduce((s, i) => s + set.candidates[i].shadingLoss, 0);
  return {
    preset,
    panel: set.panel,
    tilt: set.tilt,
    azimuth: set.azimuth,
    chosen,
    nPanels: chosen.length,
    kwp,
    acRatedW,
    energy,
    specificYield: energy && kwp > 0 ? energy.annualAcKwh / kwp : 0,
    shadingLossMean: chosen.length ? loss / chosen.length : 0,
    targetMet:
      preset === "match" ? (energy?.annualAcKwh ?? 0) >= (target ?? 0) : null,
  };
}

/**
 * Presets (FINANCE_MODEL §2.6): max = every candidate; roi = candidates with shading loss ≤
 * `layout.max_shading_loss_best_roi`; match = best-yield candidates until annual AC ≥ `targetKwh` (exact system
 * energy, inverter included; all candidates if the roof can't reach it).
 */
export function applyPreset(
  set: CandidateSet,
  sun: SunInputs,
  o: Orientation,
  preset: Preset,
  targetKwh: number | null = null
): Layout {
  const all = set.candidates.map((_, i) => i);
  if (preset === "max") return evaluate(set, all, sun, o, preset, null);
  if (preset === "roi") {
    const lim = A("layout.max_shading_loss_best_roi");
    return evaluate(
      set,
      all.filter((i) => set.candidates[i].shadingLoss <= lim),
      sun,
      o,
      preset,
      null
    );
  }
  if (targetKwh === null || !(targetKwh > 0))
    throw new Error("match preset needs a positive target kWh");
  const order = all.sort(
    (i, j) => set.candidates[j].acKwhEst - set.candidates[i].acKwhEst
  );
  // estimate first (no clipping), then add one at a time until the exact system energy meets the target
  let n = 0;
  for (let est = 0; n < order.length && est < targetKwh; n++)
    est += set.candidates[order[n]].acKwhEst;
  let lay = evaluate(set, order.slice(0, n), sun, o, preset, targetKwh);
  while (!lay.targetMet && n < order.length)
    lay = evaluate(set, order.slice(0, ++n), sun, o, preset, targetKwh);
  return lay;
}
