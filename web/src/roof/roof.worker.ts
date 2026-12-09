/**
 * Roof worker: `RoofService` (tested in node) over the app's DataSource. Requests are sent one at a time by the
 * main thread (latest wins, `state/latest.ts`); the result's cell arrays are transferred, not copied.
 */
/// <reference lib="webworker" />
import { dataSource } from "../data/instance";
import panelsJson from "../../../shared/panels.json";
import { serve } from "../worker/rpc";
import type { PanelType } from "./layout";
import type { RoofRequest, RoofResponse } from "./protocol";
import { RoofService } from "./service";

const service = new RoofService(dataSource, panelsJson.panels as PanelType[]);

serve<RoofRequest, RoofResponse>(async (req, post) => {
  switch (req.type) {
    case "init":
      await service.analyzer(req.area);
      post({ type: "ready", id: req.id });
      return;
    case "analyze": {
      const result = await service.analyze(req);
      post({ type: "result", id: req.id, result }, [
        result.cells.corners.buffer,
        result.cells.kwh.buffer,
        result.cells.loss.buffer,
      ]);
      return;
    }
  }
});
