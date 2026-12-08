import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { decode } from "../data/bin";
import panelsJson from "../../../shared/panels.json";
import { RoofAnalyzer, rankOptions, type PanelOption } from "./analysis";
import type { PanelType } from "./layout";

const bin = (f: string) => {
  const b = readFileSync(new URL(`../__fixtures__/${f}`, import.meta.url));
  return decode(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
};
const catalogue = panelsJson.panels as PanelType[];

describe("RoofAnalyzer on the sample demo chunk", () => {
  const an = new RoofAnalyzer(
    bin("energy_sun.bin"),
    { centroid: [23.7501, 90.379], utmEpsg: 32646 },
    catalogue
  );
  const chunk = bin("chunk_sample.bin");
  const base = {
    tilt: 22,
    azimuth: 180,
    preset: "max" as const,
    targetKwh: null,
    panelId: "perc_545",
  };

  it("returns cells, usable rings, one option per panel type and the selected type's panels", () => {
    const r = an.analyze(chunk, base);
    expect(r.cells.corners.length).toBe(r.stats.roofAreaM2 * 8);
    expect(r.usable.length).toBeGreaterThan(0);
    expect(r.options.map((o) => o.panelId)).toEqual(catalogue.map((p) => p.id));
    const perc = r.options.find((o) => o.panelId === "perc_545")!;
    expect(r.panels.length).toBe(perc.nCandidates);
    expect(r.panels.every((p) => p.chosen)).toBe(true); // max: all chosen
    // lon/lat panels near the building
    const [lon, lat] = r.panels[0].ring[0];
    expect(Math.abs(lon - 90.3834)).toBeLessThan(0.001);
    expect(Math.abs(lat - 23.7492)).toBeLessThan(0.001);
    for (const o of r.options) {
      expect(o.monthlyAcKwh.reduce((a, b) => a + b, 0)).toBeCloseTo(
        o.annualAcKwh,
        6
      );
      expect(o.specificYield).toBeGreaterThan(1000);
      expect(o.specificYield).toBeLessThan(1700);
    }
    console.log(
      `analyze ${r.ms.toFixed(0)} ms; ` +
        r.options
          .map(
            (o) =>
              `${o.panelId}: ${o.nPanels} × → ${o.kwp.toFixed(1)} kWp ${o.annualAcKwh.toFixed(0)} kWh`
          )
          .join("; ")
    );
  });

  it("preset changes reuse the candidate sets; roi ⊂ max; match meets the target", () => {
    const t = performance.now();
    const roi = an.analyze(chunk, { ...base, preset: "roi" });
    const ms = performance.now() - t;
    const max = an.analyze(chunk, base);
    const m = (r: typeof roi) =>
      r.options.find((o) => o.panelId === "perc_545")!;
    expect(m(roi).nPanels).toBeLessThanOrEqual(m(max).nPanels);
    const match = an.analyze(chunk, {
      ...base,
      preset: "match",
      targetKwh: 5000,
    });
    expect(m(match).targetMet).toBe(true);
    expect(m(match).annualAcKwh).toBeGreaterThanOrEqual(5000);
    expect(match.panels.filter((p) => p.chosen).length).toBe(m(match).nPanels);
    console.log(`cached preset change ${ms.toFixed(0)} ms`);
  });

  it('"auto" shows the top-ranked type', () => {
    const r = an.analyze(chunk, { ...base, panelId: "auto" });
    expect(r.panelId).toBe(rankOptions(r.options, "max")[0].panelId);
    expect(r.params.panelId).toBe("auto");
  });

  it("an unknown panel type is an error", () => {
    expect(() => an.analyze(chunk, { ...base, panelId: "nope" })).toThrow(
      "unknown panel type"
    );
  });
});

describe("rankOptions", () => {
  const opt = (
    panelId: string,
    nPanels: number,
    kwp: number,
    kwh: number,
    met: boolean | null = null
  ): PanelOption => ({
    panelId,
    name: panelId,
    nCandidates: nPanels,
    nPanels,
    kwp,
    acRatedW: 0,
    annualAcKwh: kwh,
    monthlyAcKwh: [],
    specificYield: 0,
    shadingLossMean: 0,
    targetMet: met,
  });
  it("by annual kWh; empty last; match: target met, then smallest kWp", () => {
    const os = [
      opt("a", 10, 5, 7000),
      opt("b", 0, 0, 0),
      opt("c", 12, 6, 8000),
    ];
    expect(rankOptions(os, "max").map((o) => o.panelId)).toEqual([
      "c",
      "a",
      "b",
    ]);
    const ms = [
      opt("a", 10, 5.5, 6100, true),
      opt("b", 9, 4.9, 6050, true),
      opt("c", 20, 9, 5900, false),
    ];
    expect(rankOptions(ms, "match").map((o) => o.panelId)).toEqual([
      "b",
      "a",
      "c",
    ]);
  });
});
