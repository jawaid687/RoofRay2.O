/** Messages between the main thread and `shadow.worker.ts`. Every request carries an `id` echoed in its reply. */
import type { BBox, Buildings } from "../data/source";
import type { ColormapName } from "../ui/colormap";
import type { Sun } from "./geometry";
import type { HoursImage, ShadowFrame } from "./shadowEngine";
import { RpcClient, type NoId, type WorkerLike } from "../worker/rpc";

export type ShadowRequest =
  | {
      type: "init";
      id: number;
      buildings: Buildings;
      centroid: [number, number];
      bbox: BBox;
    }
  | { type: "frame"; id: number; sun: Sun; weight?: number }
  | { type: "resetHours"; id: number }
  | { type: "hoursImage"; id: number; ramp: ColormapName };

export type ShadowResponse =
  | { type: "ready"; id: number; bounds: BBox }
  | { type: "frame"; id: number; frame: ShadowFrame }
  | { type: "ok"; id: number }
  | { type: "hoursImage"; id: number; image: HoursImage }
  | { type: "error"; id: number; message: string };

type Req<T extends ShadowRequest["type"]> = NoId<
  Extract<ShadowRequest, { type: T }>
>;

export type { WorkerLike };

/** Typed calls to `shadow.worker.ts` (failure handling: `RpcClient`). */
export class ShadowClient {
  private readonly rpc: RpcClient<ShadowRequest, ShadowResponse>;
  constructor(worker: WorkerLike) {
    this.rpc = new RpcClient(worker, "shadow");
  }
  init(r: Omit<Req<"init">, "type">) {
    return this.rpc.call<"ready">({ ...r, type: "init" });
  }
  frame(sun: Sun, weight = 0) {
    return this.rpc
      .call<"frame">({ type: "frame", sun, weight })
      .then((r) => r.frame);
  }
  resetHours() {
    return this.rpc.call<"ok">({ type: "resetHours" });
  }
  hoursImage(ramp: ColormapName) {
    return this.rpc
      .call<"hoursImage">({ type: "hoursImage", ramp })
      .then((r) => r.image);
  }
  terminate() {
    this.rpc.terminate();
  }
}

export function createShadowClient(): ShadowClient {
  return new ShadowClient(
    new Worker(new URL("./shadow.worker.ts", import.meta.url), {
      type: "module",
    })
  );
}
