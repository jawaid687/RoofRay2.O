/** Messages between the main thread and `roof.worker.ts`. */
import { RpcClient, type WorkerLike } from "../worker/rpc";
import type { RoofParams, RoofResult } from "./analysis";

export type RoofRequest =
  | { type: "init"; id: number; area: string }
  | {
      type: "analyze";
      id: number;
      area: string;
      building: string;
      params: RoofParams;
    };

export type RoofResponse =
  | { type: "ready"; id: number }
  | { type: "result"; id: number; result: RoofResult }
  | { type: "error"; id: number; message: string };

/** Typed calls to the roof worker (failure handling: `RpcClient`). */
export class RoofClient {
  private readonly rpc: RpcClient<RoofRequest, RoofResponse>;
  constructor(worker: WorkerLike) {
    this.rpc = new RpcClient(worker, "roof");
  }
  /** Load the area's sun table (once per area; analyze also waits for it). */
  init(area: string) {
    return this.rpc.call<"ready">({ type: "init", area });
  }
  analyze(area: string, building: string, params: RoofParams) {
    return this.rpc
      .call<"result">({ type: "analyze", area, building, params })
      .then((r) => r.result);
  }
  terminate() {
    this.rpc.terminate();
  }
}

export function createRoofClient(): RoofClient {
  return new RoofClient(
    new Worker(new URL("./roof.worker.ts", import.meta.url), { type: "module" })
  );
}
