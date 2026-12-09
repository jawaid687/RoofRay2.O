import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { A } from "../data/assumptions";
import { decode } from "../data/bin";
import { annualTerms, orientation, sunInputs } from "../energy/model";
import { Utm } from "../geo/utm";
import { LocalFrame, type Ring } from "../shade/geometry";
import panelsJson from "../../../shared/panels.json";
import {
  applyPreset,
  candidateGrid,
  candidates,
  cellsUnderSlots,
  pitchSuns,
  rectInRings,
  rowPitch,
  toRow,
  type Grid,
  type PanelType,
} from "./layout";
import { cellPoa, roofFromChunk, roofStats, type Roof } from "./roof";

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

const R = (a0: number, a1: number, b0: number, b1: number) => ({
  a0,
  a1,
  b0,
  b1,
});

describe("rectInRings", () => {
  const sq = box(10, 10);
  it("inside, touching edges, crossing", () => {
    expect(rectInRings(R(1, 2, 1, 2), [sq])).toBe(true);
    expect(rectInRings(R(0, 10, 0, 10), [sq])).toBe(true); // exactly the polygon
    expect(rectInRings(R(9, 11, 1, 2), [sq])).toBe(false);
    expect(rectInRings(R(20, 21, 1, 2), [sq])).toBe(false);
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
    expect(rectInRings(R(3, 7, 2, 2.9), [notched])).toBe(true);
    expect(rectInRings(R(3, 7, 2, 4), [notched])).toBe(false); // centre (5, 3) on the slot tip
    expect(rectInRings(R(3, 4.5, 2, 9), [notched])).toBe(true);
  });
  it("courtyard holes and separate parts", () => {
    const hole: Ring = [
      [4, 4],
      [6, 4],
      [6, 6],
      [4, 6],
    ];
    expect(rectInRings(R(4.5, 5.5, 4.5, 5.5), [sq, hole])).toBe(false); // inside the courtyard
    expect(rectInRings(R(3, 7, 1, 5), [sq, hole])).toBe(false); // overlaps it
    expect(rectInRings(R(1, 3, 1, 3), [sq, hole])).toBe(true);
    expect(rectInRings(R(4, 6, 6, 8), [sq, hole])).toBe(true); // touches the hole's edge only
    const right: Ring = [
      [20, 0],
      [30, 0],
      [30, 10],
      [20, 10],
    ];
    expect(rectInRings(R(21, 22, 1, 2), [sq, right])).toBe(true);
    expect(rectInRings(R(9, 21, 1, 2), [sq, right])).toBe(false); // spans the gap
  });
  it("self-intersecting ring: the even-odd region, no crash", () => {
    const bowtie: Ring = [
      [0, 0],
      [10, 10],
      [10, 0],
      [0, 10],
    ]; // two triangles meeting at (5, 5)
    expect(rectInRings(R(0.5, 2, 4, 6), [bowtie])).toBe(true); // left lobe
    expect(rectInRings(R(4, 6, 1, 2), [bowtie])).toBe(false); // bottom notch: outside
    expect(rectInRings(R(4, 6, 4, 6), [bowtie])).toBe(false); // across the crossing
  });
});

describe("pitch suns", () => {
  it("21 Dec 09:00 and 15:00 Dhaka: low winter sun, east and west of south", () => {
    const [am, pm] = pitchSuns(23.75, 90.38, 2023);
    expect(A<number[]>("layout.pitch_hours")).toEqual([9, 15]);
    expect(am.altitude).toBeGreaterThan(20);
    expect(am.altitude).toBeLessThan(32);
    expect(am.azimuth).toBeGreaterThan(125);
    expect(am.azimuth).toBeLessThan(150);
    expect(pm.azimuth).toBeGreaterThan(210);
    expect(pm.azimuth).toBeLessThan(235);
    const p = rowPitch(PERC.length_m, 22, 180, [am, pm]);
    console.log(
      `pitch suns ${am.altitude.toFixed(1)}°/${am.azimuth.toFixed(1)}°, ${pm.altitude.toFixed(1)}°/${pm.azimuth.toFixed(1)}° → PERC 22° pitch ${p.toFixed(2)} m`
    );
    expect(p).toBeGreaterThan(
      PERC.length_m * Math.cos((22 * Math.PI) / 180) + 1
    );
  });
});

describe("candidate grid", () => {
  it("fills a 20 × 10 m rectangle exactly (flat panels, no gap)", () => {
    const g = candidateGrid(
      [[box(20, 10)]],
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
    const g = candidateGrid([[L]], PERC, 22, 180, [
      { altitude: 35, azimuth: 140 },
    ]);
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
    footprint: [[box(W, H)]],
    usable: [[box(W, H)]],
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

describe("cells under slots, integer-aligned cells and slot edges", () => {
  it("the bucket index finds exactly what a brute-force scan finds (no epsilon needed)", () => {
    const roof = syntheticRoof();
    for (let k = 0; k < roof.nCells; k++) {
      roof.cx[k] -= 0.5; // centres on integers: every slot edge below sits on a row/column of centres
      roof.cy[k] -= 0.5;
    }
    for (const az of [180, 90, 197]) {
      const slots = [];
      for (let a0 = -30; a0 < 30; a0 += 1)
        for (let b0 = -30; b0 < 30; b0 += 1.5) slots.push({ a0, b0 });
      const g: Grid = {
        pitch: 2,
        depth: 2,
        width: 2,
        stepA: 2,
        offset: [0, 0],
        slots,
      };
      const fast = cellsUnderSlots(roof, g, az);
      let total = 0;
      slots.forEach((s, i) => {
        const brute: number[] = [];
        for (let k = 0; k < roof.nCells; k++) {
          const [a, b] = toRow([roof.cx[k], roof.cy[k]], az);
          if (a >= s.a0 && a < s.a0 + 2 && b >= s.b0 && b < s.b0 + 2)
            brute.push(k);
        }
        expect(Array.from(fast[i]).sort((x, y) => x - y)).toEqual(brute);
        total += brute.length;
      });
      expect(total).toBeGreaterThan(0);
    }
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
    const lim = A("layout.max_shading_loss_best_roi");
    for (const i of roi.chosen)
      expect(set.candidates[i].shadingLoss).toBeLessThanOrEqual(lim);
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

describe("Best ROI cutoff", () => {
  it("keeps a panel exactly at the limit and drops one just above it", () => {
    const roof = syntheticRoof();
    const o = orientation(sun, 22, 180);
    const set = candidates(roof, sun, o, PERC, []);
    const lim = A("layout.max_shading_loss_best_roi");
    const losses = [0, lim, lim + 1e-9, 1];
    const pinned = {
      ...set,
      candidates: losses.map((shadingLoss, i) => ({
        ...set.candidates[i],
        shadingLoss,
      })),
    };
    expect(applyPreset(pinned, sun, o, "roi").chosen).toEqual([0, 1]);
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
        Math.hypot(
          roof.footprint[0][0][i][0] - q[0],
          roof.footprint[0][0][i][1] - q[1]
        )
      ).toBeLessThan(1e-3);
    });
    const st = roofStats(roof, { kwh: roof.kwh, loss: roof.loss });
    expect(st.usableAreaM2).toBeGreaterThan(0);
    expect(st.usableAreaM2).toBeLessThan(st.roofAreaM2);
    expect(st.meanKwhM2).toBeCloseTo(meta.kwh_m2_yr_mean, 2);
  });
  it("layout on the real roof: every candidate on roof cells, POA near the cell heatmap", () => {
    const o = orientation(sun, 22, 180);
    const set = candidates(
      roof,
      sun,
      o,
      PERC,
      pitchSuns(23.7501, 90.379, 2023)
    );
    // every slot of the grid covers roof cells (none skipped)
    expect(set.candidates.length).toBe(
      candidateGrid(
        roof.usable,
        PERC,
        22,
        180,
        pitchSuns(23.7501, 90.379, 2023)
      ).slots.length
    );
    expect(set.candidates.length).toBeGreaterThan(0);
    for (const c of set.candidates) {
      let mean = 0;
      for (const k of c.cells) mean += roof.kwh[k];
      mean /= c.cells.length;
      // same orientation as the pipeline heatmap (22°/180°): panel POA = mean of its cells' POA
      expect(Math.abs(c.poaKwhM2 - mean) / mean).toBeLessThan(1e-4);
    }
    console.log(
      `demo roof ${roof.id}: ${set.candidates.length} panels, pitch ${set.grid.pitch.toFixed(2)} m`
    );
  });
  it("cellPoa at the default orientation reproduces the pipeline's per-cell kWh/m² and shading loss", () => {
    const t = annualTerms(
      sun,
      orientation(sun, A("panel.default_tilt"), A("panel.default_azimuth"))
    );
    const c = cellPoa(roof, t);
    let worstKwh = 0;
    let worstLoss = 0;
    for (let k = 0; k < roof.nCells; k++) {
      worstKwh = Math.max(
        worstKwh,
        Math.abs(c.kwh[k] - roof.kwh[k]) / roof.kwh[k]
      );
      worstLoss = Math.max(worstLoss, Math.abs(c.loss[k] - roof.loss[k]));
    }
    console.log(
      `cellPoa vs pipeline: kWh rel ${worstKwh.toExponential(2)}, loss abs ${worstLoss.toExponential(2)}`
    );
    expect(worstKwh).toBeLessThan(1e-4);
    expect(worstLoss).toBeLessThan(1e-4);
    // a steeper tilt changes the numbers (the heatmap follows the slider)
    const steep = cellPoa(roof, annualTerms(sun, orientation(sun, 40, 180)));
    expect(steep.kwh[0]).not.toBeCloseTo(c.kwh[0], 0);
  });
});
