import { existsSync, readFileSync } from "node:fs";
import { test } from "vitest";
import type { BuildingFeature, Buildings } from "../data/source";
import { ShadowEngine } from "./shadowEngine";

/**
 * Opt-in timing of the live shadow layers on the demo city, through `ShadowEngine` (the same roof targets
 * as production): `just pipeline demo`, then `BENCH=1 pnpm test`. Per sun: median of 5 uncached frames
 * (azimuth nudged 0.01° each, like consecutive playback frames), after one warm-up.
 * Runs twice: the demo footprints (all convex rectangles → hull fast path) and the same footprints cut
 * into L-shapes (concave → swept-edge path).
 */
const DIR = "../data/export/demo";

/** Rectangle a,b,c,d → L-shape: drop the quarter at corner c (concave, same scale). */
function toL(f: BuildingFeature): BuildingFeature {
  const r = f.geometry.coordinates[0].slice(0, 4);
  if (r.length < 4) return f;
  const [a, b, c, d] = r;
  const mid = (p: number[], q: number[]) => [
    (p[0] + q[0]) / 2,
    (p[1] + q[1]) / 2,
  ];
  const ctr = mid(a, c);
  const ring = [a, b, mid(b, c), ctr, mid(c, d), d, a];
  return { ...f, geometry: { type: "Polygon", coordinates: [ring] } };
}

function bench(
  label: string,
  b: Buildings,
  m: {
    centroid_latlon: [number, number];
    bbox_wgs84: [number, number, number, number];
  }
) {
  const eng = new ShadowEngine(b, m.centroid_latlon, m.bbox_wgs84);
  const targets = b.features.length;
  console.log(
    `${label}: ${targets} prisms, ${eng.scene.prisms.filter((p) => p.convex).length} convex`
  );
  for (const alt of [60, 25, 8])
    for (const az of [135, 250]) {
      eng.shadows({ altitude: alt, azimuth: az - 1 }); // warm-up
      const ms: number[] = [];
      let ground = 0;
      let roofs = 0;
      for (let k = 0; k < 5; k++) {
        const f = eng.shadows({ altitude: alt, azimuth: az + k * 0.01 });
        ms.push(f.ms);
        ground = f.ground.length;
        roofs = f.roofs.length;
      }
      ms.sort((x, y) => x - y);
      console.log(
        `  alt ${alt} az ${az}: frame median ${ms[2].toFixed(1)} ms (min ${ms[0].toFixed(1)}, max ${ms[4].toFixed(1)}); ${ground} ground polys, ${roofs} shaded roofs`
      );
    }
}

test.skipIf(!process.env.BENCH || !existsSync(`${DIR}/buildings.geojson`))(
  "bench ShadowEngine frames on demo",
  () => {
    const b: Buildings = JSON.parse(
      readFileSync(`${DIR}/buildings.geojson`, "utf8")
    );
    const m = JSON.parse(readFileSync(`${DIR}/manifest.json`, "utf8"));
    bench("demo (convex)", b, m);
    bench(
      "demo as L-shapes (concave)",
      { ...b, features: b.features.map(toL) },
      m
    );
  },
  300000
);
