/**
 * One building's roof from its chunk (shared/schemas/binary_container.md, kind = chunk), moved from UTM into the
 * area's local true-north ENU frame (the frame of the live shadows), where the layout engine works so that a
 * south-facing row really runs east–west (UTM grid north is ~1° off true north at Dhaka; SHADE_ENGINE §2).
 */
import type { Container } from "../data/bin";
import { unshadedPoa, type AnnualTerms } from "../energy/model";
import type { Utm } from "../geo/utm";
import {
  polygonArea,
  type LocalFrame,
  type MultiPolygon,
  type Pair,
  type Ring,
} from "../shade/geometry";

/** GeoJSON-style MultiPolygon coordinates [polygon][ring][vertex] = [x, y], rings closed (schema). */
export type UtmMultiPolygon = number[][][][];

export interface ChunkMeta {
  id: string;
  height_m: number;
  height_conf: number;
  footprint_utm: UtmMultiPolygon;
  usable_utm: UtmMultiPolygon;
  origin_utm: [number, number];
  cell_m: number;
  n_cells: number;
  n_patches: number;
  words_per_cell: number;
  engine_version: string;
}

export interface Roof {
  id: string;
  heightM: number;
  heightConf: number;
  nCells: number;
  nPatches: number;
  words: number;
  vis: Uint32Array; // [n_cells·words]
  svf: Uint8Array; // SVF_h × 255
  kwh: Float32Array; // annual POA at the default tilt, kWh/m² (pipeline; `cellPoa` gives any orientation)
  loss: Float32Array; // shading loss at the default tilt, 0–1
  monthly: Float32Array; // [n_cells·12]
  cx: Float64Array; // cell centres, local metres (E)
  cy: Float64Array; //                            (N)
  footprint: MultiPolygon; // local metres, rings not closed, holes kept
  usable: MultiPolygon; // footprint − setback − slivers (pipeline); [] when nothing is usable
  cellM: number;
}

/** Corner (or centre, with ½) of cell k, offset (fx, fy) ∈ [0, 1]² from its north-west corner, in lon/lat. */
function cellLonLat(
  m: ChunkMeta,
  ij: Uint16Array,
  k: number,
  fx: number,
  fy: number,
  utm: Utm
): Pair {
  const [x0, y0] = m.origin_utm;
  // cell centre = x0 + i + ½, y0 − j − ½ (binary_container.md)
  return utm.inverse(
    x0 + (ij[2 * k] + fx) * m.cell_m,
    y0 - (ij[2 * k + 1] + fy) * m.cell_m
  );
}

/** UTM ring → local ring (drops the closing vertex). */
function ringToLocal(r: number[][], utm: Utm, frame: LocalFrame): Ring {
  const out: Ring = r.map(([x, y]) => frame.toLocal(...utm.inverse(x, y)));
  if (out.length > 1) {
    const [a, b] = [out[0], out[out.length - 1]];
    if (Math.hypot(a[0] - b[0], a[1] - b[1]) < 1e-9) out.pop();
  }
  return out;
}

const toLocal = (
  mp: UtmMultiPolygon,
  utm: Utm,
  frame: LocalFrame
): MultiPolygon =>
  mp.map((poly) => poly.map((r) => ringToLocal(r, utm, frame)));

export function roofFromChunk(c: Container, utm: Utm, frame: LocalFrame): Roof {
  if (c.kind !== "chunk")
    throw new Error(`expected a chunk container, got ${c.kind}`);
  const m = c.meta as unknown as ChunkMeta;
  const ij = c.blocks.cell_ij.data as Uint16Array;
  const n = m.n_cells;
  const cx = new Float64Array(n);
  const cy = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    const p = frame.toLocal(...cellLonLat(m, ij, k, 0.5, 0.5, utm));
    cx[k] = p[0];
    cy[k] = p[1];
  }
  return {
    id: m.id,
    heightM: m.height_m,
    heightConf: m.height_conf,
    nCells: n,
    nPatches: m.n_patches,
    words: m.words_per_cell,
    vis: c.blocks.vis.data as Uint32Array,
    svf: c.blocks.svf_h.data as Uint8Array,
    kwh: c.blocks.kwh_m2_yr.data as Float32Array,
    loss: c.blocks.shading_loss.data as Float32Array,
    monthly: c.blocks.monthly_kwh_m2.data as Float32Array,
    cx,
    cy,
    footprint: toLocal(m.footprint_utm, utm, frame),
    usable: toLocal(m.usable_utm, utm, frame),
    cellM: m.cell_m,
  };
}

const CORNERS: Pair[] = [
  [0, 0],
  [1, 0],
  [1, 1],
  [0, 1],
];

/** Cell squares (UTM-aligned, so slightly rotated on the map) as lon/lat corners: [n·4] pairs, for display. */
export function cellCornersLonLat(c: Container, utm: Utm): Float64Array {
  const m = c.meta as unknown as ChunkMeta;
  const ij = c.blocks.cell_ij.data as Uint16Array;
  const out = new Float64Array(m.n_cells * 8);
  for (let k = 0; k < m.n_cells; k++)
    CORNERS.forEach(([fx, fy], q) => {
      const [lon, lat] = cellLonLat(m, ij, k, fx, fy, utm);
      out[k * 8 + q * 2] = lon;
      out[k * 8 + q * 2 + 1] = lat;
    });
  return out;
}

/** Per-cell annual POA and shading loss, for one orientation. */
export interface CellPoa {
  kwh: Float32Array; // kWh/m²
  loss: Float32Array; // 1 − POA / unshaded POA, 0–1
}

/**
 * Every cell's annual POA and shading loss at the orientation of `t`: the panel model (`panelDc`) applied to a
 * single cell, so the heatmap and roof stats follow the tilt/azimuth the panels use. At the default orientation it
 * reproduces the chunk's `kwh_m2_yr` and `shading_loss` (tested).
 */
export function cellPoa(r: Roof, t: AnnualTerms): CellPoa {
  const kwh = new Float32Array(r.nCells);
  const loss = new Float32Array(r.nCells);
  const unshaded = unshadedPoa(t);
  for (let k = 0; k < r.nCells; k++) {
    let poa = (r.svf[k] / 255) * t.D + t.G;
    const base = k * r.words;
    for (let w = 0; w < r.words; w++) {
      let word = r.vis[base + w];
      while (word !== 0) {
        const p = (w << 5) + 31 - Math.clz32(word & -word); // lowest set bit
        if (p < r.nPatches) poa += t.S[p];
        word &= word - 1;
      }
    }
    kwh[k] = poa;
    loss[k] = unshaded > 0 ? Math.max(0, 1 - poa / unshaded) : 0;
  }
  return { kwh, loss };
}

export interface RoofStats {
  roofAreaM2: number; // n_cells × cell area
  usableAreaM2: number; // all parts, courtyards excluded
  meanKwhM2: number; // at the given orientation, unweighted cell mean
  shadingLossMean: number;
  shadingLossP90: number;
}

export function roofStats(r: Roof, c: CellPoa): RoofStats {
  let kwh = 0;
  let loss = 0;
  for (let k = 0; k < r.nCells; k++) {
    kwh += c.kwh[k];
    loss += c.loss[k];
  }
  const sorted = Float32Array.from(c.loss).sort();
  return {
    roofAreaM2: r.nCells * r.cellM * r.cellM,
    usableAreaM2: polygonArea(r.usable),
    meanKwhM2: r.nCells ? kwh / r.nCells : 0,
    shadingLossMean: r.nCells ? loss / r.nCells : 0,
    shadingLossP90: r.nCells
      ? sorted[Math.min(r.nCells - 1, Math.floor(0.9 * r.nCells))]
      : 0,
  };
}
