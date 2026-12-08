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
import type { Pair, Ring, Sun } from "../shade/geometry";
import type { Roof } from "./roof";

export interface PanelType extends PanelElectrical {
  id: string;
  name: string;
  length_m: number;
  width_m: number;
  efficiency: number;
  degradation_pct_per_yr: number;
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

const toRow = (p: Pair, az: number): Pair => {
  const s = Math.sin(az * RAD);
  const c = Math.cos(az * RAD);
  return [p[0] * c - p[1] * s, p[0] * s + p[1] * c]; // (a, b) = (p·r, p·f)
};
const fromRow = (a: number, b: number, az: number): Pair => {
  const s = Math.sin(az * RAD);
  const c = Math.cos(az * RAD);
  return [a * c + b * s, -a * s + b * c];
};

function pointInRing(x: number, y: number, r: Pair[]): boolean {
  let inside = false;
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
    const [xi, yi] = r[i];
    const [xj, yj] = r[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi)
      inside = !inside;
  }
  return inside;
}

/** Does segment p→q pass through the open rectangle (Liang–Barsky)? */
function segmentHitsRect(
  p: Pair,
  q: Pair,
  a0: number,
  a1: number,
  b0: number,
  b1: number
): boolean {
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
    clip(-dx, p[0] - a0) &&
    clip(dx, a1 - p[0]) &&
    clip(-dy, p[1] - b0) &&
    clip(dy, b1 - p[1]) &&
    t1 - t0 > 1e-12
  );
}

/** Axis-aligned rect fully inside a simple polygon: its centre inside and no edge entering its (shrunk) interior. */
export function rectInPolygon(
  a0: number,
  a1: number,
  b0: number,
  b1: number,
  poly: Pair[]
): boolean {
  if (!pointInRing((a0 + a1) / 2, (b0 + b1) / 2, poly)) return false;
  const e = 1e-7; // edges exactly on the rect boundary are allowed
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++)
    if (segmentHitsRect(poly[j], poly[i], a0 + e, a1 - e, b0 + e, b1 - e))
      return false;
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

/** All panel slots fully inside the usable polygon, at the offset that fits the most (first wins ties). */
export function candidateGrid(
  usable: Ring,
  panel: Pick<PanelType, "length_m" | "width_m">,
  tilt: number,
  panelAz: number,
  pitchSuns: Sun[]
): Grid {
  const pitch = rowPitch(panel.length_m, tilt, panelAz, pitchSuns);
  const depth = panel.length_m * Math.cos(tilt * RAD);
  const width = panel.width_m;
  const stepA = width + A("layout.panel_gap");
  const steps = A("layout.offset_steps");
  const empty: Grid = { pitch, depth, width, stepA, offset: [0, 0], slots: [] };
  if (usable.length < 3) return empty;
  const poly = usable.map((p) => toRow(p, panelAz));
  let [amin, bmin, amax, bmax] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [a, b] of poly) {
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
          if (rectInPolygon(a0, a0 + width, b0, b0 + depth, poly))
            slots.push({ a0, b0 });
      if (slots.length > best.slots.length)
        best = { ...empty, offset: [oa, ob], slots };
    }
  return best;
}

/** The slot's footprint on the roof (local metres, counter-clockwise in (a, b)). */
export function slotRing(g: Grid, s: Slot, panelAz: number): Ring {
  return [
    fromRow(s.a0, s.b0, panelAz),
    fromRow(s.a0 + g.width, s.b0, panelAz),
    fromRow(s.a0 + g.width, s.b0 + g.depth, panelAz),
    fromRow(s.a0, s.b0 + g.depth, panelAz),
  ];
}

/** Roof cells whose centres lie under each slot (uniform 1 m bucket index over the cell centres). */
export function cellsUnderSlots(
  roof: Roof,
  g: Grid,
  panelAz: number
): Int32Array[] {
  const n = roof.nCells;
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
  const nx = Math.max(1, Math.ceil(amax - amin) + 1);
  const ny = Math.max(1, Math.ceil(bmax - bmin) + 1);
  const head = new Int32Array(nx * ny).fill(-1);
  const next = new Int32Array(n);
  for (let k = 0; k < n; k++) {
    const bi = Math.floor(ca[k] - amin) + nx * Math.floor(cb[k] - bmin);
    next[k] = head[bi];
    head[bi] = k;
  }
  return g.slots.map((s) => {
    const out: number[] = [];
    const a1 = s.a0 + g.width;
    const b1 = s.b0 + g.depth;
    const i0 = Math.max(0, Math.floor(s.a0 - amin));
    const i1 = Math.min(nx - 1, Math.floor(a1 - amin));
    const j0 = Math.max(0, Math.floor(s.b0 - bmin));
    const j1 = Math.min(ny - 1, Math.floor(b1 - bmin));
    for (let j = j0; j <= j1; j++)
      for (let i = i0; i <= i1; i++)
        for (let k = head[i + nx * j]; k >= 0; k = next[k])
          if (ca[k] >= s.a0 && ca[k] < a1 && cb[k] >= s.b0 && cb[k] < b1)
            out.push(k);
    return Int32Array.from(out);
  });
}

export interface Candidate {
  ring: Ring; // local metres
  cells: Int32Array;
  poaKwhM2: number; // annual POA on the panel
  shadingLoss: number; // 1 − POA / unshaded POA (same orientation)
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
  rejectedOffRoof: number; // slots inside the usable polygon but not on roof cells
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
  pitchSuns: Sun[],
  unshaded = unshadedPoa(sun, o)
): CandidateSet {
  const grid = candidateGrid(roof.usable, panel, o.tilt, o.azimuth, pitchSuns);
  const under = cellsUnderSlots(roof, grid, o.azimuth);
  const minCells = A("layout.min_cells_per_m2") * grid.width * grid.depth;
  const k = lossFactor(panel) * A("inverter.efficiency");
  const out: Candidate[] = [];
  const slots: Slot[] = [];
  let rejected = 0;
  grid.slots.forEach((s, i) => {
    if (under[i].length === 0 || under[i].length < minCells) {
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
      acKwhEst: r.dcKwh * k,
      pc,
    });
  });
  return {
    panel,
    tilt: o.tilt,
    azimuth: o.azimuth,
    grid: { ...grid, slots },
    candidates: out,
    rejectedOffRoof: rejected,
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
