/**
 * Latest-wins job runner: one job at a time; queries submitted while one runs are coalesced, so only the newest
 * runs next and the ones in between are dropped. The caller re-validates each result against current state in
 * `onResult` (a result can arrive after its query stopped mattering; LESSONS: re-validate after await).
 */
export interface LatestHandlers<Q, R> {
  onResult(q: Q, r: R): void;
  onError(q: Q, e: unknown): void;
  onBusy(busy: boolean): void;
}

export class LatestWins<Q, R> {
  private pending: { q: Q } | null = null;
  private running = false;

  constructor(
    private readonly run: (q: Q) => Promise<R>,
    private readonly on: LatestHandlers<Q, R>
  ) {}

  submit(q: Q): void {
    this.pending = { q };
    if (this.running) return;
    this.running = true;
    this.on.onBusy(true);
    void this.drain();
  }

  /** Forget the waiting query (the running one still finishes and reports). */
  clear(): void {
    this.pending = null;
  }

  private async drain(): Promise<void> {
    try {
      while (this.pending) {
        const { q } = this.pending;
        this.pending = null;
        try {
          this.on.onResult(q, await this.run(q));
        } catch (e) {
          this.on.onError(q, e);
        }
      }
    } finally {
      this.running = false;
      this.on.onBusy(false);
    }
  }
}
