import { existsSync, readFileSync } from "node:fs";
import { test } from "vitest";
import { LocalFrame, makePrism, polygonArea, ShadowScene } from "./geometry";

/** Opt-in timing of the live shadow layers on the demo city: `just pipeline demo`, then `BENCH=1 pnpm test`. */
const DEMO = "../data/export/demo/buildings.geojson";
test.skipIf(!process.env.BENCH || !existsSync(DEMO))(
  "bench ShadowScene on demo",
  () => {
    const g = JSON.parse(readFileSync(DEMO, "utf8"));
    const m = JSON.parse(
      readFileSync("../data/export/demo/manifest.json", "utf8")
    );
    const [lat0, lon0] = m.centroid_latlon;
    const fr = new LocalFrame(lat0, lon0);
    const prisms = g.features.map((f: any) =>
      makePrism(
        f.properties.id,
        f.properties.height_m,
        f.geometry.coordinates[0].map(([x, y]: number[]) => fr.toLocal(x, y))
      )
    );
    const inArea = g.features
      .map((f: any, i: number) => (f.properties.in_area ? i : -1))
      .filter((i: number) => i >= 0);
    const [w, s, e, n] = m.bbox_wgs84;
    const [x0, y0] = fr.toLocal(w, s),
      [x1, y1] = fr.toLocal(e, n);
    const t0 = performance.now();
    const scene = new ShadowScene(prisms);
    console.log(
      `build ${(performance.now() - t0).toFixed(1)} ms, ${prisms.length} prisms, convex ${prisms.filter((p: any) => p.convex).length}, hMax ${scene.hMax.toFixed(1)}`
    );
    for (const alt of [60, 25, 8])
      for (const az of [135, 250]) {
        const sun = { altitude: alt, azimuth: az };
        scene.ground(sun, [x0, y0, x1, y1]); // warm
        let t = performance.now();
        const gr = scene.ground(sun, [x0, y0, x1, y1]);
        const tg = performance.now() - t;
        t = performance.now();
        let ra = 0,
          nShaded = 0;
        for (const i of inArea) {
          const r = scene.roof(i, sun);
          if (r.length) {
            nShaded++;
            ra += polygonArea(r);
          }
        }
        const tr = performance.now() - t;
        console.log(
          `alt ${alt} az ${az}: ground ${tg.toFixed(1)} ms (${(polygonArea(gr) / 1e3).toFixed(0)}k m², ${gr.length} polys) | roof ${tr.toFixed(1)} ms (${nShaded}/${inArea.length} roofs, ${(ra / 1e3).toFixed(1)}k m²)`
        );
      }
  },
  120000
);
