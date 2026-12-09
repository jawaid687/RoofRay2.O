import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeWorker } from "./fakeWorker";
import { RpcClient, serve } from "./rpc";

type Req = { type: "echo"; id: number; v: number };
type Res =
  | { type: "echoed"; id: number; v: number }
  | { type: "error"; id: number; message: string };

describe("RpcClient", () => {
  it("numbers requests, passes transferables, resolves out-of-order replies by id", async () => {
    const w = new FakeWorker();
    const rpc = new RpcClient<Req, Res>(w, "test");
    const buf = new ArrayBuffer(8);
    const a = rpc.call<"echoed">({ type: "echo", v: 1 }, [buf]);
    const b = rpc.call<"echoed">({ type: "echo", v: 2 });
    expect(w.sent.map((m) => m.id)).toEqual([1, 2]);
    expect(w.transfers[0]).toEqual([buf]);
    w.reply({ type: "echoed", id: 2, v: 20 });
    w.reply({ type: "echoed", id: 1, v: 10 });
    await expect(a).resolves.toMatchObject({ v: 10 });
    await expect(b).resolves.toMatchObject({ v: 20 });
  });

  it("ignores a reply with an unknown id; terminate() stops the worker and rejects what is pending", async () => {
    const w = new FakeWorker();
    const rpc = new RpcClient<Req, Res>(w, "test");
    const a = rpc.call({ type: "echo", v: 1 });
    w.reply({ type: "echoed", id: 99, v: 0 });
    rpc.terminate();
    expect(w.terminated).toBe(true);
    await expect(a).rejects.toThrow("test worker terminated");
    await expect(rpc.call({ type: "echo", v: 2 })).rejects.toThrow(
      "terminated"
    );
  });
});

describe("serve (worker side)", () => {
  const scope = globalThis as unknown as {
    self?: unknown;
  };
  afterEach(() => {
    delete scope.self;
  });

  function fakeScope() {
    const posted: { m: unknown; t: Transferable[] }[] = [];
    const s = {
      onmessage: null as null | ((ev: MessageEvent) => Promise<void>),
      postMessage: (m: unknown, t: Transferable[] = []) =>
        posted.push({ m, t }),
    };
    scope.self = s;
    return { s, posted };
  }

  it("replies through the handler and turns a throw into an error reply with the same id", async () => {
    const { s, posted } = fakeScope();
    const handle = vi.fn(async (req: Req, reply: (m: Res) => void) => {
      if (req.v < 0) throw new Error("negative");
      reply({ type: "echoed", id: req.id, v: req.v * 2 });
    });
    serve<Req, Res>(handle);
    await s.onmessage!({ data: { type: "echo", id: 7, v: 3 } } as MessageEvent);
    await s.onmessage!({
      data: { type: "echo", id: 8, v: -1 },
    } as MessageEvent);
    expect(posted.map((p) => p.m)).toEqual([
      { type: "echoed", id: 7, v: 6 },
      { type: "error", id: 8, message: "negative" },
    ]);
  });
});
