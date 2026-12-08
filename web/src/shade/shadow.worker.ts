/**
 * Shadow worker: thin message shim over `ShadowEngine` (all logic is there, tested in node).
 * One request at a time; the main thread waits for each reply before sending the next frame (back-pressure).
 */
/// <reference lib="webworker" />
import type { ShadowRequest, ShadowResponse } from "./protocol";
import { ShadowEngine } from "./shadowEngine";

let engine: ShadowEngine | null = null;
const need = (): ShadowEngine => {
  if (!engine) throw new Error("worker not initialised");
  return engine;
};
const post = (m: ShadowResponse, transfer: Transferable[] = []) =>
  (self as DedicatedWorkerGlobalScope).postMessage(m, transfer);

self.onmessage = (ev: MessageEvent<ShadowRequest>) => {
  const req = ev.data;
  try {
    switch (req.type) {
      case "init":
        engine = new ShadowEngine(req.buildings, req.centroid, req.bbox);
        post({ type: "ready", id: req.id, bounds: engine.bounds });
        return;
      case "frame": {
        post({
          type: "frame",
          id: req.id,
          frame: need().shadows(req.sun, req.weight ?? 0),
        });
        return;
      }
      case "resetHours":
        engine?.hours.reset();
        post({ type: "ok", id: req.id });
        return;
      case "hoursImage": {
        const img = need().hoursImage(req.ramp);
        post({ type: "hoursImage", id: req.id, image: img }, [img.data.buffer]);
        return;
      }
    }
  } catch (e) {
    post({
      type: "error",
      id: req.id,
      message: e instanceof Error ? e.message : String(e),
    });
  }
};
