/** Messages between the main thread and `shadow.worker.ts`. Every request carries an `id` echoed in its reply. */
import type { BBox, Buildings } from "../data/source";
import type { ColormapName } from "../ui/colormap";
import type { Sun } from "./geometry";
import type { ShadowEngine, ShadowFrame } from "./shadowEngine";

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

export type HoursImage = ReturnType<ShadowEngine["hoursImage"]>;

export type ShadowResponse =
  | { type: "ready"; id: number; bounds: BBox }
  | { type: "frame"; id: number; frame: ShadowFrame }
  | { type: "ok"; id: number }
  | { type: "hoursImage"; id: number; image: HoursImage }
  | { type: "error"; id: number; message: string };

/** A request without its id (distributes over the union, unlike a plain Omit). */
type NoId<R> = R extends unknown ? Omit<R, "id"> : never;
type Req<T extends ShadowRequest["type"]> = NoId<
  Extract<ShadowRequest, { type: T }>
>;

/** Promise wrapper around the worker. */
export class ShadowClient {
  private next = 1;
  private pending = new Map<number, (r: ShadowResponse) => void>();
  constructor(private readonly worker: Worker) {
    worker.onmessage = (ev: MessageEvent<ShadowResponse>) => {
      const cb = this.pending.get(ev.data.id);
      this.pending.delete(ev.data.id);
      cb?.(ev.data);
    };
  }

  private call<T extends ShadowResponse["type"]>(
    req: NoId<ShadowRequest>
  ): Promise<Extract<ShadowResponse, { type: T }>> {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, (r) =>
        r.type === "error"
          ? reject(new Error(r.message))
          : resolve(r as Extract<ShadowResponse, { type: T }>)
      );
      this.worker.postMessage({ ...req, id });
    });
  }

  init(r: Omit<Req<"init">, "type">) {
    return this.call<"ready">({ ...r, type: "init" });
  }
  frame(sun: Sun, weight = 0) {
    return this.call<"frame">({ type: "frame", sun, weight }).then(
      (r) => r.frame
    );
  }
  resetHours() {
    return this.call<"ok">({ type: "resetHours" });
  }
  hoursImage(ramp: ColormapName) {
    return this.call<"hoursImage">({ type: "hoursImage", ramp }).then(
      (r) => r.image
    );
  }
  terminate() {
    this.worker.terminate();
  }
}

export function createShadowClient(): ShadowClient {
  return new ShadowClient(
    new Worker(new URL("./shadow.worker.ts", import.meta.url), {
      type: "module",
    })
  );
}
