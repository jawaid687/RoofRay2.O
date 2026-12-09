/**
 * The roof worker's state, without the worker: one `RoofAnalyzer` per area (sun table + manifest, loaded once)
 * and a small FIFO of decoded building chunks. A failed load is forgotten, so the next request retries it.
 */
import type { Container } from "../data/bin";
import type { DataSource } from "../data/source";
import { RoofAnalyzer, type RoofResult } from "./analysis";
import type { PanelType } from "./layout";
import type { RoofQuery } from "./protocol";

export type RoofData = Pick<DataSource, "manifest" | "sun" | "chunk">;

export class RoofService {
  private current: { area: string; analyzer: Promise<RoofAnalyzer> } | null =
    null;
  private readonly chunks = new Map<string, Promise<Container>>();

  constructor(
    private readonly source: RoofData,
    private readonly catalogue: PanelType[],
    private readonly chunkCache = 16 // buildings kept decoded (a chunk is ~100 KB)
  ) {}

  /** The area's analyzer; switching area drops the previous one and its chunks. */
  analyzer(area: string): Promise<RoofAnalyzer> {
    if (this.current?.area !== area) {
      this.chunks.clear();
      const analyzer = Promise.all([
        this.source.manifest(area),
        this.source.sun(area),
      ]).then(([m, sun]) => {
        if (typeof m.utm_epsg !== "number")
          throw new Error(
            `manifest of ${area} has no utm_epsg: rebuild with ENGINE_VERSION ≥ 0.3.4`
          );
        return new RoofAnalyzer(
          sun,
          { centroid: m.centroid_latlon, utmEpsg: m.utm_epsg },
          this.catalogue
        );
      });
      analyzer.catch(() => {
        if (this.current?.analyzer === analyzer) this.current = null;
      });
      this.current = { area, analyzer };
    }
    return this.current.analyzer;
  }

  private chunk(area: string, id: string): Promise<Container> {
    let c = this.chunks.get(id);
    if (!c) {
      c = this.source.chunk(area, id);
      c.catch(() => this.chunks.delete(id));
      this.chunks.set(id, c);
      if (this.chunks.size > this.chunkCache)
        this.chunks.delete(this.chunks.keys().next().value!);
    }
    return c;
  }

  async analyze(q: RoofQuery): Promise<RoofResult> {
    const [an, c] = await Promise.all([
      this.analyzer(q.area),
      this.chunk(q.area, q.building),
    ]);
    return an.analyze(c, q.params);
  }
}
