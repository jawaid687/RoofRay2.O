import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { decode } from "../data/bin";
import panelsJson from "../../../shared/panels.json";
import {
  inverterAcW,
  orientation,
  panelCells,
  sunInputs,
  systemEnergy,
  type PanelElectrical,
} from "./model";
import { airmassKY, perez } from "./perez";

interface Case {
  chunk: string;
  tilt: number;
  azimuth: number;
  panel: string;
  ac_rated_w: number;
  cells: { vis: number[][]; svf_u8: number[] }[]; // vis: [cell][word]
  monthly_ac_kwh: number[];
  annual_ac_kwh: number;
  annual_dc_kwh: number;
  panel_dc_kwh: number[];
  panel_poa_kwh_m2: number[];
}

const fxUrl = (f: string) => new URL(`../__fixtures__/${f}`, import.meta.url);
const fx = JSON.parse(readFileSync(fxUrl("energy.json"), "utf8")) as {
  cases: Case[];
};
const buf = readFileSync(fxUrl("energy_sun.bin"));
const sun = sunInputs(
  decode(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength))
);
const catalogue = new Map(
  panelsJson.panels.map((p) => [p.id, p as PanelElectrical])
);

const rel = (a: number, b: number) => Math.abs(a - b) / Math.abs(b);

describe("TS energy model vs Python (pvlib) reference", () => {
  it("covers shaded, clipped, bifacial and LID cases", () => {
    const kinds = new Set(fx.cases.map((c) => c.panel));
    expect(kinds).toEqual(
      new Set(["perc_545", "poly_335", "topcon_bi_580", "topcon_580"])
    );
    expect(fx.cases.some((c) => c.ac_rated_w === 1000)).toBe(true);
  });

  let worst = 0;
  for (const c of fx.cases) {
    it(`${c.panel} tilt ${c.tilt} az ${c.azimuth} on ${c.chunk}: annual < 0.5 %`, () => {
      const words = c.cells[0].vis[0].length;
      const o = orientation(sun, c.tilt, c.azimuth);
      const panels = c.cells.map((g) =>
        panelCells(
          Uint32Array.from(g.vis.flat()),
          Uint8Array.from(g.svf_u8),
          g.svf_u8.map((_, i) => i),
          words,
          sun.nPatches
        )
      );
      const spec = catalogue.get(c.panel)!;
      const r = systemEnergy(sun, o, panels, spec, c.ac_rated_w);
      const e = rel(r.annualAcKwh, c.annual_ac_kwh);
      worst = Math.max(worst, e);
      expect(e).toBeLessThan(0.005);
      // the port is the same arithmetic in float64: in practice it agrees far tighter than the spec
      expect(e).toBeLessThan(1e-6);
      expect(rel(r.annualDcKwh, c.annual_dc_kwh)).toBeLessThan(1e-6);
      r.monthlyAcKwh.forEach((v, m) =>
        expect(rel(v, c.monthly_ac_kwh[m])).toBeLessThan(1e-6)
      );
      r.panelDcKwh.forEach((v, j) =>
        expect(rel(v, c.panel_dc_kwh[j])).toBeLessThan(1e-6)
      );
      r.panelPoaKwhM2.forEach((v, j) =>
        expect(rel(v, c.panel_poa_kwh_m2[j])).toBeLessThan(1e-6)
      );
      if (c.ac_rated_w === inverterAcW((6 * spec.p_stc_w) / 1000)) return;
      expect(c.ac_rated_w).toBe(1000); // forced clipping case
    });
  }
  it("reports the worst relative error", () => {
    console.log(
      `energy parity: worst annual rel. error ${worst.toExponential(2)}`
    );
  });
});

describe("Perez edge cases (pvlib behaviour)", () => {
  it("DHI = 0 gives no diffuse components", () => {
    expect(perez(22, 180, 0, 800, 1360, 30, 180, airmassKY(30))).toEqual({
      iso: 0,
      cs: 0,
      hz: 0,
    });
  });
  it("sun below the horizon → NaN airmass → zero", () => {
    expect(Number.isNaN(airmassKY(91))).toBe(true);
    expect(perez(22, 180, 100, 0, 1360, 91, 180, airmassKY(91)).iso).toBe(0);
  });
  it("sub-sample totals are never negative", () => {
    for (let z = 0; z < 90; z += 7)
      for (let dhi = 10; dhi < 500; dhi += 97) {
        const p = perez(80, 0, dhi, 900, 1360, z, 180, airmassKY(z));
        expect(p.iso + p.cs + p.hz).toBeGreaterThanOrEqual(0);
      }
  });
});

describe("inverter sizing", () => {
  it("rounds kWp / 1.15 up to a standard size", () => {
    expect(inverterAcW(3.0)).toBe(3000);
    expect(inverterAcW(3.27)).toBe(3000); // 2.84 kW
    expect(inverterAcW(3.5)).toBe(3600); // 3.04 kW
    expect(inverterAcW(50 * 1.15 * 2.5)).toBe(150_000);
  });
});
