/** Test helper: an in-memory stand-in for a Worker. Records requests; the test replies or fails it by hand. */
import type { WorkerLike } from "./rpc";

export class FakeWorker implements WorkerLike {
  onmessage: WorkerLike["onmessage"] = null;
  onerror: WorkerLike["onerror"] = null;
  onmessageerror: WorkerLike["onmessageerror"] = null;
  sent: { id: number; type: string; [k: string]: unknown }[] = [];
  transfers: Transferable[][] = [];
  terminated = false;
  postMessage(
    m: unknown,
    transfer?: Transferable[] | StructuredSerializeOptions
  ) {
    this.sent.push(m as FakeWorker["sent"][number]);
    this.transfers.push(Array.isArray(transfer) ? transfer : []);
  }
  terminate() {
    this.terminated = true;
  }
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
