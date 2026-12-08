/**
 * Roof worker: fetches the area's sun.bin and building chunks through the DataSource and runs `RoofAnalyzer`
 * (all logic there, tested in node). Requests are handled one after another by the client (latest wins).
 */
/// <reference lib="webworker" />
import { dataSource } from "../data/instance";
import type { Container } from "../data/bin";
import panelsJson from "../../../shared/panels.json";
import { serve } from "../worker/rpc";
import { RoofAnalyzer } from "./analysis";
import type { PanelType } from "./layout";
import type { RoofRequest, RoofResponse } from "./protocol";

const CHUNK_CACHE = 16; // buildings kept decoded (a chunk is ~100 KB)

let current: { area: string; analyzer: Promise<RoofAnalyzer> } | null = null;
const chunks = new Map<string, Promise<Container>>();

function analyzerFor(area: string): Promise<RoofAnalyzer> {
  if (current?.area !== area) {
    chunks.clear();
    const analyzer = Promise.all([
      dataSource.manifest(area),
      dataSource.sun(area),
    ]).then(([m, sun]) => {
      if (typeof m.utm_epsg !== "number")
        throw new Error(
          `manifest of ${area} has no utm_epsg: rebuild with ENGINE_VERSION ≥ 0.3.4`
        );
      return new RoofAnalyzer(
        sun,
        { centroid: m.centroid_latlon, utmEpsg: m.utm_epsg },
        panelsJson.panels as PanelType[]
      );
    });
    analyzer.catch(() => current?.analyzer === analyzer && (current = null)); // retry on the next call
    current = { area, analyzer };
  }
  return current.analyzer;
}

function chunk(area: string, id: string): Promise<Container> {
  let c = chunks.get(id);
  if (!c) {
    c = dataSource.chunk(area, id);
    c.catch(() => chunks.delete(id));
    chunks.set(id, c);
    if (chunks.size > CHUNK_CACHE) chunks.delete(chunks.keys().next().value!);
  }
  return c;
}

serve<RoofRequest, RoofResponse>(async (req, post) => {
  switch (req.type) {
    case "init":
      await analyzerFor(req.area);
      post({ type: "ready", id: req.id });
      return;
    case "analyze": {
      const [an, c] = await Promise.all([
        analyzerFor(req.area),
        chunk(req.area, req.building),
      ]);
      const result = an.analyze(c, req.params);
      post({ type: "result", id: req.id, result }, [
        result.cells.corners.buffer,
        result.cells.kwh.buffer,
        result.cells.loss.buffer,
      ]);
      return;
    }
  }
});
