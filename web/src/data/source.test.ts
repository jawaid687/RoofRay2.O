import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { StaticDataSource } from "./source";

/** fetch() that serves files from a directory, and records the URLs it was asked for. */
function dirFetch(root: string, base: string, seen: string[] = []) {
  return async (url: string) => {
    seen.push(url);
    const file = join(root, decodeURIComponent(url.slice(base.length + 1)));
    if (!existsSync(file)) return new Response(null, { status: 404 });
    return new Response(readFileSync(file));
  };
}

describe("StaticDataSource (fixture container)", () => {
  it("resolves manifest templates, caches the manifest, decodes bins", async () => {
    const seen: string[] = [];
    const files: Record<string, Uint8Array | string> = {
      "index.json": JSON.stringify({
        areas: [
          {
            area: "x y",
            synthetic: true,
            bbox_wgs84: [0, 0, 1, 1],
            n_buildings: 1,
          },
        ],
      }),
      "x y/manifest.json": JSON.stringify({
        area: "x y",
        files: {
          sun: "sun.bin",
          chunks: "chunks/{id}.bin",
          buildings: "b.geojson",
          heatmap: "heatmap/{tile}.png",
          ground: "ground/{tile}.png",
        },
      }),
      "x y/sun.bin": readFileSync("src/__fixtures__/container.bin"),
      "x y/chunks/a#1.bin": readFileSync("src/__fixtures__/container.bin"),
    };
    const src = new StaticDataSource("/base/", async (url) => {
      seen.push(url);
      const f = files[decodeURIComponent(url.slice("/base/".length))];
      return f === undefined
        ? new Response(null, { status: 404 })
        : new Response(f as BodyInit);
    });
    expect((await src.index())[0].area).toBe("x y");
    const sun = await src.sun("x y");
    expect(Object.keys(sun.blocks).length).toBeGreaterThan(0);
    const ch = await src.chunk("x y", "a#1");
    expect(ch.kind).toBe(sun.kind);
    expect(seen).toContain("/base/x%20y/chunks/a%231.bin");
    expect(seen.filter((u) => u.endsWith("manifest.json"))).toHaveLength(1);
    expect(await src.tileImageUrl("x y", "ground", "15_1_2")).toBe(
      "/base/x%20y/ground/15_1_2.png"
    );
    await expect(src.buildings("x y")).rejects.toThrow("404");
    await expect(src.manifest("nope")).rejects.toThrow("404");
  });
});

const DEMO = "../data/export";
describe.skipIf(!existsSync(`${DEMO}/demo/manifest.json`))(
  "StaticDataSource (real demo export)",
  () => {
    it("reads every artifact kind of the demo area", async () => {
      const src = new StaticDataSource("/data", dirFetch(DEMO, "/data"));
      const areas = await src.index();
      expect(areas.map((a) => a.area)).toContain("demo");
      const m = await src.manifest("demo");
      expect(m.synthetic).toBe(true);
      const b = await src.buildings("demo");
      expect(b.features).toHaveLength(m.n_buildings);
      expect(b.features.filter((f) => f.properties.in_area)).toHaveLength(
        m.n_in_area
      );
      const sun = await src.sun("demo");
      expect(sun.kind).toBe("sun");
      expect(sun.blocks.ghi.shape).toEqual([sun.meta.n_hours]);
      const id = b.features.find((f) => f.properties.in_area)!.properties.id;
      const ch = await src.chunk("demo", id);
      expect(ch.kind).toBe("chunk");
      expect(ch.meta.id).toBe(id);
      expect(ch.blocks.kwh_m2_yr.data.length).toBe(ch.meta.n_cells);
    });
  }
);
