/**
 * Roof analysis for one area (pure; `roof.worker.ts` wraps it): building chunk → roof cells + stats, then for
 * every panel type the layout candidates and the chosen preset, so the UI can switch types and offer the
 * "next best" (FINANCE_MODEL §1). The roof heatmap and stats are recomputed at the requested tilt/azimuth, so they
 * agree with the panel numbers. Caches the orientation terms per (tilt, azimuth) and the candidate sets per
 * (building, tilt, azimuth, panel type): only `applyPreset` reruns when the preset or target changes.
 */
import type { Container } from "../data/bin";
import {
  annualTerms,
  orientation,
  sunInputs,
  unshadedPoa,
  type AnnualTerms,
  type Orientation,
  type SunInputs,
} from "../energy/model";
import { Utm } from "../geo/utm";
import { LocalFrame, type Ring } from "../shade/geometry";
import {
  applyPreset,
  candidates,
  pitchSuns,
  type CandidateSet,
  type Layout,
  type PanelType,
  type Preset,
} from "./layout";
import {
  cellCornersLonLat,
  cellPoa,
  roofFromChunk,
  roofStats,
  type Roof,
  type RoofStats,
} from "./roof";

export interface RoofParams {
  tilt: number;
  azimuth: number;
  preset: Preset;
  targetKwh: number | null; // match preset only
  panelId: string; // a catalogue id, or "auto" = the top of `rankOptions` for this roof and preset
}

/** One panel type's result for the current preset. */
export interface PanelOption {
  panelId: string;
  name: string;
  nCandidates: number;
  nPanels: number;
  kwp: number;
  acRatedW: number;
  annualAcKwh: number;
  monthlyAcKwh: number[];
  specificYield: number;
  shadingLossMean: number;
  targetMet: boolean | null;
}

export interface PanelShape {
  ring: [number, number][]; // lon/lat
  shadingLoss: number;
  chosen: boolean;
}

export interface RoofResult {
  id: string;
  heightM: number;
  stats: RoofStats;
  cells: { corners: Float64Array; kwh: Float32Array; loss: Float32Array };
  usable: [number, number][][]; // every ring (parts and courtyards), lon/lat
  params: RoofParams; // as requested ("auto" kept)
  panelId: string; // the type shown (resolved)
  pitch: number;
  options: PanelOption[];
  panels: PanelShape[]; // candidates of `params.panelId`
  ms: number;
}

export interface AreaInfo {
  centroid: [number, number]; // [lat, lon]
  utmEpsg: number;
}

export class RoofAnalyzer {
  readonly sun: SunInputs;
  private readonly frame: LocalFrame;
  private readonly utm: Utm;
  private readonly year: number;
  private readonly orientations = new Map<
    string,
    { o: Orientation; terms: AnnualTerms; unshaded: number }
  >();
  private readonly sets = new Map<string, CandidateSet>();
  private roof: { id: string; roof: Roof; corners: Float64Array } | null = null;

  constructor(
    sunBin: Container,
    private readonly area: AreaInfo,
    private readonly catalogue: PanelType[]
  ) {
    this.sun = sunInputs(sunBin);
    this.frame = new LocalFrame(area.centroid[0], area.centroid[1]);
    this.utm = new Utm(area.utmEpsg);
    this.year = new Date(
      (sunBin.meta as { time_start_utc: string }).time_start_utc
    ).getUTCFullYear();
  }

  private orient(tilt: number, az: number) {
    const key = `${tilt}|${az}`;
    let v = this.orientations.get(key);
    if (!v) {
      const o = orientation(this.sun, tilt, az);
      const terms = annualTerms(this.sun, o);
      v = { o, terms, unshaded: unshadedPoa(terms) };
      this.orientations.set(key, v);
    }
    return v;
  }

  /** Make `chunk` the current roof (candidate sets of a previous building are dropped). */
  private load(chunk: Container): Roof {
    const id = (chunk.meta as { id: string }).id;
    if (this.roof?.id !== id) {
      this.roof = {
        id,
        roof: roofFromChunk(chunk, this.utm, this.frame),
        corners: cellCornersLonLat(chunk, this.utm),
      };
      this.sets.clear();
    }
    return this.roof.roof;
  }

  analyze(chunk: Container, p: RoofParams): RoofResult {
    const t0 = performance.now();
    const roof = this.load(chunk);
    const { o, terms, unshaded } = this.orient(p.tilt, p.azimuth);
    const cells = cellPoa(roof, terms); // heatmap + stats at the panels' orientation
    const [lat, lon] = this.area.centroid;
    const suns = pitchSuns(lat, lon, this.year);
    const layouts = new Map<string, { set: CandidateSet; layout: Layout }>();
    for (const panel of this.catalogue) {
      const key = `${roof.id}|${p.tilt}|${p.azimuth}|${panel.id}`;
      let set = this.sets.get(key);
      if (!set) {
        set = candidates(roof, this.sun, o, panel, suns, unshaded);
        this.sets.set(key, set);
      }
      layouts.set(panel.id, {
        set,
        layout: applyPreset(set, this.sun, o, p.preset, p.targetKwh),
      });
    }
    const options = this.catalogue.map((panel) =>
      option(panel, layouts.get(panel.id)!)
    );
    const panelId =
      p.panelId === "auto"
        ? rankOptions(options, p.preset)[0].panelId
        : p.panelId;
    const sel = layouts.get(panelId);
    if (!sel) throw new Error(`unknown panel type ${p.panelId}`);
    const chosen = new Set(sel.layout.chosen);
    const lonLat = (r: Ring) => r.map(([x, y]) => this.frame.toLonLat(x, y));
    return {
      id: roof.id,
      heightM: roof.heightM,
      stats: roofStats(roof, cells),
      cells: { corners: this.roof!.corners.slice(), ...cells },
      usable: roof.usable.flat().map(lonLat),
      params: p,
      panelId,
      pitch: sel.set.grid.pitch,
      options,
      panels: sel.set.candidates.map((c, i) => ({
        ring: lonLat(c.ring),
        shadingLoss: c.shadingLoss,
        chosen: chosen.has(i),
      })),
      ms: performance.now() - t0,
    };
  }
}

function option(
  panel: PanelType,
  v: { set: CandidateSet; layout: Layout }
): PanelOption {
  const l = v.layout;
  return {
    panelId: panel.id,
    name: panel.name,
    nCandidates: v.set.candidates.length,
    nPanels: l.nPanels,
    kwp: l.kwp,
    acRatedW: l.acRatedW,
    annualAcKwh: l.energy?.annualAcKwh ?? 0,
    monthlyAcKwh: l.energy
      ? Array.from(l.energy.monthlyAcKwh)
      : new Array(12).fill(0),
    specificYield: l.specificYield,
    shadingLossMean: l.shadingLossMean,
    targetMet: l.targetMet,
  };
}

/**
 * "Next best" ranking (FINANCE_MODEL §1) until the finance model gives IRR (Day 6): annual AC kWh, highest
 * first; for Match kWh (all near the target) the smallest system that meets it, then kWh. Types that fit no
 * panel go last.
 */
export function rankOptions(
  options: PanelOption[],
  preset: Preset
): PanelOption[] {
  return [...options].sort((a, b) => {
    if (!a.nPanels !== !b.nPanels) return a.nPanels ? -1 : 1;
    if (preset === "match") {
      if (a.targetMet !== b.targetMet) return a.targetMet ? -1 : 1;
      if (a.kwp !== b.kwp) return a.kwp - b.kwp;
    }
    return b.annualAcKwh - a.annualAcKwh;
  });
}
