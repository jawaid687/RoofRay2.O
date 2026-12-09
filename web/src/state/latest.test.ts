import { describe, expect, it } from "vitest";
import { LatestWins } from "./latest";

/** A job the test finishes by hand. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

function setup() {
  const jobs = new Map<number, ReturnType<typeof deferred<string>>>();
  const ran: number[] = [];
  const log: string[] = [];
  const runner = new LatestWins<number, string>(
    (q) => {
      ran.push(q);
      const d = deferred<string>();
      jobs.set(q, d);
      return d.promise;
    },
    {
      onResult: (q, r) => log.push(`result ${q} ${r}`),
      onError: (q, e) => log.push(`error ${q} ${(e as Error).message}`),
      onBusy: (b) => log.push(`busy ${b}`),
    }
  );
  return { runner, jobs, ran, log };
}

describe("LatestWins", () => {
  it("runs one job at a time and coalesces the queries submitted meanwhile to the newest", async () => {
    const { runner, jobs, ran, log } = setup();
    runner.submit(1);
    runner.submit(2);
    runner.submit(3);
    expect(ran).toEqual([1]);
    jobs.get(1)!.resolve("a");
    await tick();
    expect(ran).toEqual([1, 3]); // 2 was dropped
    jobs.get(3)!.resolve("c");
    await tick();
    expect(log).toEqual([
      "busy true",
      "result 1 a",
      "result 3 c",
      "busy false",
    ]);
  });

  it("an error reports and the runner goes on with the next query; a later submit starts a new run", async () => {
    const { runner, jobs, ran, log } = setup();
    runner.submit(1);
    runner.submit(2);
    jobs.get(1)!.reject(new Error("boom"));
    await tick();
    jobs.get(2)!.resolve("b");
    await tick();
    runner.submit(4);
    jobs.get(4)!.resolve("d");
    await tick();
    expect(ran).toEqual([1, 2, 4]);
    expect(log).toEqual([
      "busy true",
      "error 1 boom",
      "result 2 b",
      "busy false",
      "busy true",
      "result 4 d",
      "busy false",
    ]);
  });

  it("clear() drops the waiting query but lets the running one report", async () => {
    const { runner, jobs, ran, log } = setup();
    runner.submit(1);
    runner.submit(2);
    runner.clear();
    jobs.get(1)!.resolve("a");
    await tick();
    expect(ran).toEqual([1]);
    expect(log).toEqual(["busy true", "result 1 a", "busy false"]);
  });
});
