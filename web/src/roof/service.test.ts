import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { decode, type Container } from "../data/bin";
import type { Manifest } from "../data/source";
import panelsJson from "../../../shared/panels.json";
import { FakeWorker } from "../worker/fakeWorker";
import type { RoofParams } from "./analysis";
import type { PanelType } from "./layout";
import { isCurrent, RoofClient, type RoofQuery } from "./protocol";
import { RoofService, type RoofData } from "./service";

const bin = (f: string) => {
  const b = readFileSync(new URL(`../__fixtures__/${f}`, import.meta.url));
  return decode(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
};
const sun = bin("energy_sun.bin");
const chunk = bin("chunk_sample.bin");
const BUILDING = (chunk.meta as { id: string }).id;
const params: RoofParams = {
  tilt: 22,
  azimuth: 180,
  preset: "max",
  targetKwh: null,
  panelId: "perc_545",
};
const catalogue = panelsJson.panels as PanelType[];

/** Counts loads; `failNext` makes the next sun load fail once. */
function source(manifest: Partial<Manifest> = { utm_epsg: 32646 }) {
  const calls = { manifest: 0, sun: 0, chunk: [] as string[] };
  let failNext = false;
  const src: RoofData = {
    manifest: async () => {
      calls.manifest++;
      return { centroid_latlon: [23.7501, 90.379], ...manifest } as Manifest;
    },
    sun: async () => {
      calls.sun++;
      if (failNext) {
        failNext = false;
        throw new Error("network down");
      }
      return sun;
    },
    chunk: async (_area: string, id: string): Promise<Container> => {
      calls.chunk.push(id);
      if (id !== BUILDING) throw new Error(`no chunk ${id}`);
      return chunk;
    },
  };
  return { src, calls, failSunOnce: () => (failNext = true) };
}

describe("RoofService", () => {
  it("loads an area once, caches chunks, and reloads on an area switch", async () => {
    const { src, calls } = source();
    const s = new RoofService(src, catalogue);
    const q: RoofQuery = { area: "demo", building: BUILDING, params };
    const r = await s.analyze(q);
    expect(r.id).toBe(BUILDING);
    await s.analyze({ ...q, params: { ...params, preset: "roi" } });
    expect(calls).toMatchObject({ manifest: 1, sun: 1, chunk: [BUILDING] });
    await s.analyze({ ...q, area: "other" });
    expect(calls).toMatchObject({ manifest: 2, sun: 2 });
    expect(calls.chunk).toEqual([BUILDING, BUILDING]); // chunks dropped with the area
  });

  it("forgets a failed load (sun table or chunk) so the next request retries it", async () => {
    const { src, calls, failSunOnce } = source();
    const s = new RoofService(src, catalogue);
    failSunOnce();
    await expect(s.analyzer("demo")).rejects.toThrow("network down");
    await expect(s.analyzer("demo")).resolves.toBeDefined();
    expect(calls.sun).toBe(2);
    const q = { area: "demo", building: "missing", params };
    await expect(s.analyze(q)).rejects.toThrow("no chunk missing");
    await expect(s.analyze(q)).rejects.toThrow("no chunk missing");
    expect(calls.chunk).toEqual(["missing", "missing"]);
  });

  it("keeps at most `chunkCache` chunks, oldest out first", async () => {
    const { src, calls } = source();
    const s = new RoofService(src, catalogue, 1);
    const q = (building: string) => ({ area: "demo", building, params });
    await s.analyze(q(BUILDING));
    await expect(s.analyze(q("x"))).rejects.toThrow(); // evicts BUILDING (then x is dropped as failed)
    await s.analyze(q(BUILDING));
    expect(calls.chunk).toEqual([BUILDING, "x", BUILDING]);
  });

  it("refuses a manifest without utm_epsg (built before ENGINE_VERSION 0.3.4)", async () => {
    const { src } = source({});
    await expect(
      new RoofService(src, catalogue).analyzer("demo")
    ).rejects.toThrow("no utm_epsg");
  });
});

describe("RoofClient", () => {
  it("sends the query as one analyze message and unwraps the result", async () => {
    const w = new FakeWorker();
    const c = new RoofClient(w);
    const q = { area: "demo", building: "b1", params };
    const p = c.analyze(q);
    expect(w.sent[0]).toEqual({ type: "analyze", id: 1, ...q });
    w.reply({ type: "result", id: 1, result: { id: "b1" } });
    await expect(p).resolves.toEqual({ id: "b1" });
  });

  it("isCurrent: a result counts only for the same area and building", () => {
    const q = { area: "demo", building: "b1", params };
    expect(isCurrent(q, "demo", "b1")).toBe(true);
    expect(isCurrent(q, "demo", "b2")).toBe(false);
    expect(isCurrent(q, "other", "b1")).toBe(false);
    expect(isCurrent(q, undefined, null)).toBe(false);
  });
});
