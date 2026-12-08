/**
 * One building's roof from its chunk (shared/schemas/binary_container.md, kind = chunk), moved from UTM into the
 * area's local true-north ENU frame (the frame of the live shadows), where the layout engine works so that a
 * south-facing row really runs east–west (UTM grid north is ~1° off true north at Dhaka; SHADE_ENGINE §2).
 */
import type { Container } from "../data/bin";
import type { Utm } from "../geo/utm";
import type { LocalFrame, Pair, Ring } from "../shade/geometry";

export interface ChunkMeta {
  id: string;
  height_m: number;
  height_conf: number;
  footprint_utm: number[][];
  usable_utm: number[][];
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
  kwh: Float32Array; // annual POA at the default tilt, kWh/m²
  loss: Float32Array; // shading loss at the default tilt, 0–1
  monthly: Float32Array; // [n_cells·12]
  cx: Float64Array; // cell centres, local metres (E)
  cy: Float64Array; //                            (N)
  footprint: Ring; // local metres, not closed
  usable: Ring; // footprint − setback − slivers (pipeline); [] when nothing is usable
  cellM: number;
}

/** UTM ring → local ring (drops the closing vertex). */
function ringToLocal(r: number[][], utm: Utm, frame: LocalFrame): Ring {
  const out: Ring = r.map(([x, y]) => {
    const [lon, lat] = utm.inverse(x, y);
    return frame.toLocal(lon, lat);
  });
  if (out.length > 1) {
    const [a, b] = [out[0], out[out.length - 1]];
    if (Math.hypot(a[0] - b[0], a[1] - b[1]) < 1e-9) out.pop();
  }
  return out;
}

export function roofFromChunk(c: Container, utm: Utm, frame: LocalFrame): Roof {
  if (c.kind !== "chunk")
    throw new Error(`expected a chunk container, got ${c.kind}`);
  const m = c.meta as unknown as ChunkMeta;
  const ij = c.blocks.cell_ij.data as Uint16Array;
  const n = m.n_cells;
  const cx = new Float64Array(n);
  const cy = new Float64Array(n);
  const [x0, y0] = m.origin_utm;
  const s = m.cell_m;
  for (let k = 0; k < n; k++) {
    // cell centre = x0 + i + ½, y0 − j − ½ (binary_container.md)
    const [lon, lat] = utm.inverse(
      x0 + (ij[2 * k] + 0.5) * s,
      y0 - (ij[2 * k + 1] + 0.5) * s
    );
    const p = frame.toLocal(lon, lat);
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
    footprint: ringToLocal(m.footprint_utm, utm, frame),
    usable: ringToLocal(m.usable_utm, utm, frame),
    cellM: s,
  };
}

/** Cell squares (UTM-aligned, so slightly rotated on the map) as lon/lat corners: [n·4] pairs, for display. */
export function cellCornersLonLat(c: Container, utm: Utm): Float64Array {
  const m = c.meta as unknown as ChunkMeta;
  const ij = c.blocks.cell_ij.data as Uint16Array;
  const out = new Float64Array(m.n_cells * 8);
  const [x0, y0] = m.origin_utm;
  const s = m.cell_m;
  const corner: Pair[] = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ];
  for (let k = 0; k < m.n_cells; k++) {
    for (let q = 0; q < 4; q++) {
      const [lon, lat] = utm.inverse(
        x0 + (ij[2 * k] + corner[q][0]) * s,
        y0 - (ij[2 * k + 1] + corner[q][1]) * s
      );
      out[k * 8 + q * 2] = lon;
      out[k * 8 + q * 2 + 1] = lat;
    }
  }
  return out;
}

export interface RoofStats {
  roofAreaM2: number; // n_cells × cell area
  usableAreaM2: number;
  meanKwhM2: number; // default tilt, unweighted cell mean
  shadingLossMean: number;
  shadingLossP90: number;
}

export function ringArea(r: Ring): number {
  let a = 0;
  for (let i = 0, j = r.length - 1; i < r.length; j = i++)
    a += r[j][0] * r[i][1] - r[i][0] * r[j][1];
  return Math.abs(a) / 2;
}

export function roofStats(r: Roof): RoofStats {
  let kwh = 0;
  let loss = 0;
  for (let k = 0; k < r.nCells; k++) {
    kwh += r.kwh[k];
    loss += r.loss[k];
  }
  const sorted = Float32Array.from(r.loss).sort();
  return {
    roofAreaM2: r.nCells * r.cellM * r.cellM,
    usableAreaM2: ringArea(r.usable),
    meanKwhM2: r.nCells ? kwh / r.nCells : 0,
    shadingLossMean: r.nCells ? loss / r.nCells : 0,
    shadingLossP90: r.nCells
      ? sorted[Math.min(r.nCells - 1, Math.floor(0.9 * r.nCells))]
      : 0,
  };
}
