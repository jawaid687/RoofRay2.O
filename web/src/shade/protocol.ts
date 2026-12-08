/** Messages between the main thread and `shadow.worker.ts`. Every request carries an `id` echoed in its reply. */
import type { BBox, Buildings } from "../data/source";
import type { ColormapName } from "../ui/colormap";
import type { Sun } from "./geometry";
import type { HoursImage, ShadowFrame } from "./shadowEngine";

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

/** A request without its id (distributes over the union, unlike a plain Omit). */
type NoId<R> = R extends unknown ? Omit<R, "id"> : never;
type Req<T extends ShadowRequest["type"]> = NoId<
  Extract<ShadowRequest, { type: T }>
>;

/** The part of `Worker` the client uses (a fake in tests). */
export type WorkerLike = Pick<
  Worker,
  "postMessage" | "terminate" | "onmessage" | "onerror" | "onmessageerror"
>;

/**
 * Promise wrapper around the worker. If the worker fails (load error, uncaught exception, undecodable
 * message) every pending call and every later call rejects, so a playback loop awaiting frames can't hang.
 */
export class ShadowClient {
  private next = 1;
  private pending = new Map<
    number,
    { done: (r: ShadowResponse) => void; fail: (e: Error) => void }
  >();
  private failure: Error | null = null;

  constructor(private readonly worker: WorkerLike) {
    worker.onmessage = (ev: MessageEvent<ShadowResponse>) => {
      const p = this.pending.get(ev.data.id);
      this.pending.delete(ev.data.id);
      p?.done(ev.data);
    };
    worker.onerror = (ev: ErrorEvent) => {
      ev.preventDefault?.();
      this.fail(
        `shadow worker failed: ${ev.message || "load or runtime error"}`
      );
    };
    worker.onmessageerror = () =>
      this.fail("shadow worker sent a message that could not be decoded");
  }

  private fail(message: string): void {
    this.failure ??= new Error(message);
    for (const p of this.pending.values()) p.fail(this.failure);
    this.pending.clear();
  }

  private call<T extends ShadowResponse["type"]>(
    req: NoId<ShadowRequest>
  ): Promise<Extract<ShadowResponse, { type: T }>> {
    if (this.failure) return Promise.reject(this.failure);
    const id = this.next++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, {
        done: (r) =>
          r.type === "error"
            ? reject(new Error(r.message))
            : resolve(r as Extract<ShadowResponse, { type: T }>),
        fail: reject,
      });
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
    this.fail("shadow worker terminated");
  }
}

export function createShadowClient(): ShadowClient {
  return new ShadowClient(
    new Worker(new URL("./shadow.worker.ts", import.meta.url), {
      type: "module",
    })
  );
}
