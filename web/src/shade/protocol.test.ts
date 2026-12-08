import { describe, expect, it } from "vitest";
import { ShadowClient, type WorkerLike } from "./protocol";

/** In-memory stand-in for the worker: records requests; the test replies or fails it by hand. */
class FakeWorker implements WorkerLike {
  onmessage: WorkerLike["onmessage"] = null;
  onerror: WorkerLike["onerror"] = null;
  onmessageerror: WorkerLike["onmessageerror"] = null;
  sent: { id: number; type: string }[] = [];
  postMessage(m: unknown) {
    this.sent.push(m as { id: number; type: string });
  }
  terminate() {}
  reply(data: unknown) {
    this.onmessage?.call(this as never, { data } as MessageEvent);
  }
  crash(message: string) {
    this.onerror?.call(
      this as never,
      { message, preventDefault() {} } as ErrorEvent
    );
  }
}

describe("ShadowClient", () => {
  it("matches replies to requests by id and surfaces worker-side errors", async () => {
    const w = new FakeWorker();
    const c = new ShadowClient(w);
    const a = c.resetHours();
    const b = c.hoursImage("sunhours");
    w.reply({ type: "error", id: w.sent[1].id, message: "not initialised" });
    w.reply({ type: "ok", id: w.sent[0].id });
    await expect(a).resolves.toEqual({ type: "ok", id: w.sent[0].id });
    await expect(b).rejects.toThrow("not initialised");
  });

  it("a crashed worker rejects every pending and later call instead of hanging", async () => {
    const w = new FakeWorker();
    const c = new ShadowClient(w);
    const p1 = c.frame({ altitude: 30, azimuth: 180 });
    const p2 = c.frame({ altitude: 31, azimuth: 180 });
    w.crash("boom");
    await expect(p1).rejects.toThrow("boom");
    await expect(p2).rejects.toThrow("boom");
    await expect(c.resetHours()).rejects.toThrow("boom");
    expect(w.sent).toHaveLength(2); // nothing posted after the failure
  });

  it("undecodable messages and terminate() also fail pending calls", async () => {
    const w = new FakeWorker();
    const c = new ShadowClient(w);
    const p = c.resetHours();
    w.onmessageerror?.call(w as never, {} as MessageEvent);
    await expect(p).rejects.toThrow("could not be decoded");
    const w2 = new FakeWorker();
    const c2 = new ShadowClient(w2);
    const q = c2.resetHours();
    c2.terminate();
    await expect(q).rejects.toThrow("terminated");
  });
});
