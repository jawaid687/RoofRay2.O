/**
 * Request/response over a Web Worker. Every request carries an `id` echoed in its reply; a reply of type
 * `error` rejects. If the worker fails (load error, uncaught exception, undecodable message) or is terminated,
 * every pending call and every later call rejects, so nothing awaiting a reply can hang (LESSONS 2026-12-09).
 */

/** The part of `Worker` the client uses (a fake in tests). */
export type WorkerLike = Pick<
  Worker,
  "postMessage" | "terminate" | "onmessage" | "onerror" | "onmessageerror"
>;

/** A message without its id (distributes over the union, unlike a plain Omit). */
export type NoId<R> = R extends unknown ? Omit<R, "id"> : never;

interface Reply {
  type: string;
  id: number;
}

export class RpcClient<
  Req extends { type: string; id: number },
  Res extends Reply,
> {
  private next = 1;
  private pending = new Map<
    number,
    { done: (r: Res) => void; fail: (e: Error) => void }
  >();
  private failure: Error | null = null;

  constructor(
    private readonly worker: WorkerLike,
    private readonly name: string
  ) {
    worker.onmessage = (ev: MessageEvent<Res>) => {
      const p = this.pending.get(ev.data.id);
      this.pending.delete(ev.data.id);
      p?.done(ev.data);
    };
    worker.onerror = (ev: ErrorEvent) => {
      ev.preventDefault?.();
      this.fail(
        `${name} worker failed: ${ev.message || "load or runtime error"}`
      );
    };
    worker.onmessageerror = () =>
      this.fail(`${name} worker sent a message that could not be decoded`);
  }

  private fail(message: string): void {
    this.failure ??= new Error(message);
    for (const p of this.pending.values()) p.fail(this.failure);
    this.pending.clear();
  }

  call<T extends Res["type"]>(
    req: NoId<Req>,
    transfer: Transferable[] = []
  ): Promise<Extract<Res, { type: T }>> {
    if (this.failure) return Promise.reject(this.failure);
    const id = this.next++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, {
        done: (r) =>
          r.type === "error"
            ? reject(new Error((r as unknown as { message: string }).message))
            : resolve(r as Extract<Res, { type: T }>),
        fail: reject,
      });
      this.worker.postMessage({ ...req, id }, transfer);
    });
  }

  terminate(): void {
    this.worker.terminate();
    this.fail(`${this.name} worker terminated`);
  }
}

/** Worker side: run `handle` per request; a thrown error becomes an `error` reply with the same id. */
export function serve<Req extends { id: number }, Res>(
  handle: (
    req: Req,
    reply: (m: Res, transfer?: Transferable[]) => void
  ) => void | Promise<void>
): void {
  const scope = self as unknown as DedicatedWorkerGlobalScope;
  const reply = (m: Res, transfer: Transferable[] = []) =>
    scope.postMessage(m, transfer);
  scope.onmessage = async (ev: MessageEvent<Req>) => {
    try {
      await handle(ev.data, reply);
    } catch (e) {
      scope.postMessage({
        type: "error",
        id: ev.data.id,
        message: e instanceof Error ? e.message : String(e),
      });
    }
  };
}
