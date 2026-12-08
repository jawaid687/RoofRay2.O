import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { decode } from "../data/bin";
import { orientation, sunInputs } from "../energy/model";
import { Utm } from "../geo/utm";
import { LocalFrame, type Ring } from "../shade/geometry";
import panelsJson from "../../../shared/panels.json";
import {
  applyPreset,
  candidateGrid,
  candidates,
  cellsUnderSlots,
  rectInPolygon,
  rowPitch,
  type PanelType,
} from "./layout";
import { roofFromChunk, roofStats, type Roof } from "./roof";

const fx = (f: string) =>
  readFileSync(new URL(`../__fixtures__/${f}`, import.meta.url));
const bin = (f: string) => {
  const b = fx(f);
  return decode(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
};
const sun = sunInputs(bin("energy_sun.bin"));
const PERC = panelsJson.panels.find((p) => p.id === "perc_545") as PanelType;
const box = (w: number, h: number): Ring => [
  [0, 0],
  [w, 0],
  [w, h],
  [0, h],
];

describe("row pitch", () => {
  it("matches depth + rise·cos/tan by hand; sun behind the row needs no gap", () => {
    const rise = 2 * Math.sin((22 * Math.PI) / 180);
    const depth = 2 * Math.cos((22 * Math.PI) / 180);
    const p = rowPitch(2, 22, 180, [{ altitude: 30, azimuth: 180 }]);
    expect(p).toBeCloseTo(depth + rise / Math.tan(Math.PI / 6), 12);
    expect(rowPitch(2, 22, 180, [{ altitude: 30, azimuth: 0 }])).toBeCloseTo(
      depth,
      12
    );
    expect(rowPitch(2, 22, 180, [{ altitude: -5, azimuth: 180 }])).toBeCloseTo(
      depth,
      12
    );
  });
});

describe("rectInPolygon", () => {
  const sq = box(10, 10);
  it("inside, touching edges, crossing", () => {
    expect(rectInPolygon(1, 2, 1, 2, sq)).toBe(true);
    expect(rectInPolygon(0, 10, 0, 10, sq)).toBe(true); // exactly the polygon
    expect(rectInPolygon(9, 11, 1, 2, sq)).toBe(false);
    expect(rectInPolygon(20, 21, 1, 2, sq)).toBe(false);
  });
  it("a notch through the rect with corners and centre inside is rejected", () => {
    // square with a thin slot cut from the top down to y = 3, at x ∈ [4.9, 5.1]
    const notched: Ring = [
      [0, 0],
      [10, 0],
      [10, 10],
      [5.1, 10],
      [5.1, 3],
      [4.9, 3],
      [4.9, 10],
      [0, 10],
    ];
    expect(rectInPolygon(3, 7, 2, 2.9, notched)).toBe(true);
    expect(rectInPolygon(3, 7, 2, 4, notched)).toBe(false); // centre (5, 3) on the slot tip, corners inside
    expect(rectInPolygon(3, 4.5, 2, 9, notched)).toBe(true);
  });
});

describe("candidate grid", () => {
  it("fills a 20 × 10 m rectangle exactly (flat panels, no gap)", () => {
    const g = candidateGrid(
      box(20, 10),
      { length_m: 2, width_m: 1 },
      0,
      180,
      []
    );
    // per row: k·1.02 − 0.02 ≤ 20 → 19; rows: 10 / 2 → 5
    expect(g.pitch).toBeCloseTo(2, 12);
    expect(g.slots.length).toBe(95);
  });
  it("slots never overlap and stay inside a rotated L-shape", () => {
    const rot = (r: Ring, d: number): Ring =>
      r.map(([x, y]) => {
        const c = Math.cos((d * Math.PI) / 180),
          s = Math.sin((d * Math.PI) / 180);
        return [x * c - y * s, x * s + y * c];
      });
    const L = rot(
      [
        [0, 0],
        [18, 0],
        [18, 7],
        [8, 7],
        [8, 15],
        [0, 15],
      ],
      17
    );
    const g = candidateGrid(L, PERC, 22, 180, [{ altitude: 35, azimuth: 140 }]);
    expect(g.slots.length).toBeGreaterThan(10);
    const sorted = [...g.slots].sort((p, q) => p.b0 - q.b0 || p.a0 - q.a0);
    for (let i = 0; i < sorted.length; i++)
      for (let j = i + 1; j < sorted.length; j++) {
        const [p, q] = [sorted[i], sorted[j]];
        const overlapA =
          Math.min(p.a0, q.a0) + g.width > Math.max(p.a0, q.a0) + 1e-9;
        const overlapB =
          Math.min(p.b0, q.b0) + g.depth > Math.max(p.b0, q.b0) + 1e-9;
        expect(overlapA && overlapB).toBe(false);
      }
  });
});

/** Synthetic 24 × 12 m roof on a 1 m grid: west half lit for every patch, east half dark; SVF 1. */
function syntheticRoof(): Roof {
  const W = 24,
    H = 12,
    n = W * H;
  const words = Math.ceil(sun.nPatches / 32);
  const vis = new Uint32Array(n * words);
  const cx = new Float64Array(n),
    cy = new Float64Array(n);
  for (let j = 0, k = 0; j < H; j++)
    for (let i = 0; i < W; i++, k++) {
      cx[k] = i + 0.5;
      cy[k] = j + 0.5;
      if (i < W / 2) vis.fill(0xffffffff, k * words, (k + 1) * words);
    }
  return {
    id: "syn",
    heightM: 10,
    heightConf: 1,
    nCells: n,
    nPatches: sun.nPatches,
    words,
    vis,
    svf: new Uint8Array(n).fill(255),
    kwh: new Float32Array(n),
    loss: new Float32Array(n),
    monthly: new Float32Array(n * 12),
    cx,
    cy,
    footprint: box(W, H),
    usable: box(W, H),
    cellM: 1,
  };
}

describe("cells under slots", () => {
  it("equals a brute-force centre-in-rect scan", () => {
    const roof = syntheticRoof();
    const g = candidateGrid(roof.usable, PERC, 22, 180, []);
    const fast = cellsUnderSlots(roof, g, 180);
    g.slots.forEach((s, i) => {
      const brute: number[] = [];
      for (let k = 0; k < roof.nCells; k++) {
        const a = -roof.cx[k],
          b = -roof.cy[k]; // azimuth 180: (a, b) = (−x, −y)
        if (a >= s.a0 && a < s.a0 + g.width && b >= s.b0 && b < s.b0 + g.depth)
          brute.push(k);
      }
      expect(Array.from(fast[i]).sort((x, y) => x - y)).toEqual(brute);
      expect(brute.length).toBeGreaterThanOrEqual(2);
    });
  });
});

describe("presets on a half-shaded roof", () => {
  const roof = syntheticRoof();
  const o = orientation(sun, 22, 180);
  const set = candidates(roof, sun, o, PERC, []);
  it("max, roi, match", () => {
    const max = applyPreset(set, sun, o, "max");
    const roi = applyPreset(set, sun, o, "roi");
    expect(max.nPanels).toBe(set.candidates.length);
    expect(roi.nPanels).toBeGreaterThan(0);
    expect(roi.nPanels).toBeLessThan(max.nPanels);
    for (const i of roi.chosen)
      expect(set.candidates[i].shadingLoss).toBeLessThanOrEqual(0.15);
    // lit-half panels: unshaded POA → loss ≈ 0
    expect(Math.min(...set.candidates.map((c) => c.shadingLoss))).toBeLessThan(
      1e-9
    );
    const target = 0.5 * roi.energy!.annualAcKwh;
    const m = applyPreset(set, sun, o, "match", target);
    expect(m.targetMet).toBe(true);
    expect(m.energy!.annualAcKwh).toBeGreaterThanOrEqual(target);
    expect(m.nPanels).toBeLessThan(roi.nPanels);
    const tooMuch = applyPreset(
      set,
      sun,
      o,
      "match",
      10 * max.energy!.annualAcKwh
    );
    expect(tooMuch.targetMet).toBe(false);
    expect(tooMuch.nPanels).toBe(max.nPanels);
    console.log(
      `syn roof: ${set.candidates.length} candidates, max ${max.kwp.toFixed(2)} kWp ${max.energy!.annualAcKwh.toFixed(0)} kWh, roi ${roi.nPanels}, sy ${roi.specificYield.toFixed(0)} kWh/kWp`
    );
  });
});

describe("real demo chunk → roof", () => {
  const meta = JSON.parse(fx("chunk_sample.json").toString()) as {
    n_cells: number;
    cell0_lonlat: [number, number];
    footprint_lonlat: [number, number][];
    kwh_m2_yr_mean: number;
    shading_loss_mean: number;
  };
  const frame = new LocalFrame(23.7501, 90.379);
  const roof = roofFromChunk(bin("chunk_sample.bin"), new Utm(32646), frame);
  it("cell centres and footprint match pyproj; usable inside footprint", () => {
    expect(roof.nCells).toBe(meta.n_cells);
    const c0 = frame.toLocal(...meta.cell0_lonlat);
    expect(Math.hypot(roof.cx[0] - c0[0], roof.cy[0] - c0[1])).toBeLessThan(
      1e-3
    );
    meta.footprint_lonlat.slice(0, -1).forEach((p, i) => {
      const q = frame.toLocal(...p);
      expect(
        Math.hypot(roof.footprint[i][0] - q[0], roof.footprint[i][1] - q[1])
      ).toBeLessThan(1e-3);
    });
    const st = roofStats(roof);
    expect(st.usableAreaM2).toBeGreaterThan(0);
    expect(st.usableAreaM2).toBeLessThan(st.roofAreaM2);
    expect(st.meanKwhM2).toBeCloseTo(meta.kwh_m2_yr_mean, 2);
  });
  it("layout on the real roof: every candidate on roof cells, POA near the cell heatmap", () => {
    const o = orientation(sun, 22, 180);
    const set = candidates(roof, sun, o, PERC, [
      { altitude: 30, azimuth: 140 },
      { altitude: 30, azimuth: 220 },
    ]);
    expect(set.candidates.length).toBeGreaterThan(0);
    for (const c of set.candidates) {
      let mean = 0;
      for (const k of c.cells) mean += roof.kwh[k];
      mean /= c.cells.length;
      // same orientation as the pipeline heatmap (22°/180°): panel POA = mean of its cells' POA
      expect(Math.abs(c.poaKwhM2 - mean) / mean).toBeLessThan(1e-4);
    }
    console.log(
      `demo roof ${roof.id}: ${set.candidates.length} panels (${set.rejectedOffRoof} off-roof), pitch ${set.grid.pitch.toFixed(2)} m`
    );
  });
});
