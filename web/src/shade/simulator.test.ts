import { describe, expect, it } from "vitest";
import type { Sun } from "./geometry";
import type { HoursImage, ShadowFrame } from "./shadowEngine";
import {
  daySchedule,
  daysInYear,
  Player,
  yearSchedule,
  type FrameSource,
  type SimStep,
} from "./simulator";
import { dayOfYear } from "./solarPosition";

const LAT = 23.7501;
const LON = 90.379;

describe("schedules", () => {
  it("day mode on the March equinox: ~12 h of daylight frames, weight 5 min", () => {
    const s = daySchedule(2026, dayOfYear(2026, 3, 21), LAT, LON);
    const hours = s.reduce((a, f) => a + f.weight, 0);
    expect(hours).toBeGreaterThan(11.9);
    expect(hours).toBeLessThan(12.3);
    expect(s.every((f) => f.sun.altitude > 0)).toBe(true);
    expect(s.every((f) => f.weight === 5 / 60)).toBe(true);
    // noon in Dhaka (≈ 11:50 local solar noon): sun high in the south
    const noon = s.reduce((a, b) => (b.sun.altitude > a.sun.altitude ? b : a));
    expect(noon.sun.altitude).toBeGreaterThan(65);
    expect(noon.sun.azimuth).toBeGreaterThan(150);
    expect(noon.sun.azimuth).toBeLessThan(210);
  });

  it("day length: June > December", () => {
    const len = (m: number, d: number) =>
      daySchedule(2026, dayOfYear(2026, m, d), LAT, LON).length;
    expect(len(6, 21)).toBeGreaterThan(len(12, 21) + 20); // > 1h40 longer
  });

  it("year mode keeps night frames; leap years have 366", () => {
    expect(daysInYear(2026)).toBe(365);
    expect(daysInYear(2028)).toBe(366);
    const y = yearSchedule(2026, 6 * 60, LAT, LON); // 06:00 Dhaka
    expect(y).toHaveLength(365);
    const up = y.filter((f) => f.sun.altitude > 0).length;
    expect(up).toBeGreaterThan(30); // summer mornings
    expect(up).toBeLessThan(335); // winter: before sunrise
    expect(y.every((f) => f.weight === 1)).toBe(true);
  });
});

/** Fake worker: counts weights like the engine; each frame resolves on a manual tick or immediately. */
class FakeSource implements FrameSource {
  total = 0;
  frames: number[] = [];
  resets = 0;
  manual = false;
  private gates: (() => void)[] = [];
  fail = -1;
  async frame(sun: Sun, weight = 0): Promise<ShadowFrame> {
    if (this.manual) await new Promise<void>((r) => this.gates.push(r));
    if (this.frames.length === this.fail) throw new Error("worker died");
    this.total += weight;
    this.frames.push(sun.azimuth);
    return { sun, nearHorizon: false, ground: [], roofs: [], ms: 0 };
  }
  async resetHours() {
    this.resets++;
    this.total = 0;
    this.frames = [];
  }
  async hoursImage(): Promise<HoursImage> {
    return {
      width: 1,
      height: 1,
      data: new Uint8ClampedArray(4),
      total: this.total,
      frames: this.frames.length,
      bounds: [0, 0, 1, 1],
    };
  }
  release() {
    const g = this.gates.shift();
    g?.();
    return !!g;
  }
}

const steps = (n: number): SimStep[] =>
  Array.from({ length: n }, (_, i) => ({
    utcMs: i,
    sun: { altitude: 30, azimuth: i },
    weight: 0.5,
  }));

function makePlayer(src: FrameSource) {
  const log = {
    steps: [] as number[],
    hours: [] as number[],
    ends: 0,
    errors: [] as string[],
  };
  const p = new Player(
    src,
    {
      onStep: (i) => log.steps.push(i),
      onHours: (img) => log.hours.push(img.total),
      onEnd: () => log.ends++,
      onError: (e) => log.errors.push(e.message),
    },
    { ramp: "sunhours", frameMs: () => 0, hoursEveryMs: 1e9 }
  );
  return { p, log };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("Player", () => {
  it("plays every frame once, then reports the final hours and the end", async () => {
    const src = new FakeSource();
    const { p, log } = makePlayer(src);
    p.load(steps(10));
    await p.play();
    expect(src.frames).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(log.hours.at(-1)).toBe(5);
    expect(log.ends).toBe(1);
    expect(p.playing).toBe(false);
    // play again after the end: starts over with fresh hours
    await p.play();
    expect(src.resets).toBe(2);
    expect(src.total).toBe(5);
  });

  it("pause/play mid-frame never double-counts or skips", async () => {
    const src = new FakeSource();
    src.manual = true;
    const { p, log } = makePlayer(src);
    p.load(steps(6));
    const first = p.play();
    await flush();
    src.release(); // frame 0
    await flush();
    p.pause(); // frame 1 in flight
    const second = p.play(); // waits for the first loop
    p.pause();
    const third = p.play();
    await flush();
    while (src.release()) await flush();
    for (let k = 0; k < 10 && src.frames.length < 6; k++) {
      await flush();
      src.release();
    }
    await Promise.all([first, second, third]);
    expect(src.frames).toEqual([0, 1, 2, 3, 4, 5]);
    expect(src.total).toBe(3);
    expect(src.resets).toBe(1);
    expect(log.ends).toBe(1);
  });

  it("load() replaces the schedule and resets on the next play", async () => {
    const src = new FakeSource();
    const { p } = makePlayer(src);
    p.load(steps(4));
    await p.play();
    p.load(steps(2));
    await p.play();
    expect(src.resets).toBe(2);
    expect(src.frames).toEqual([0, 1]);
  });

  it("load() while a frame is in flight: the new schedule starts at frame 0", async () => {
    const src = new FakeSource();
    src.manual = true;
    const { p } = makePlayer(src);
    p.load(steps(5));
    const first = p.play();
    await flush();
    src.release(); // frame 0
    await flush(); // frame 1 now in flight
    p.load(
      steps(3).map((s) => ({ ...s, sun: { ...s.sun, azimuth: 100 + s.utcMs } }))
    );
    expect(p.position).toBe(0);
    src.release(); // old frame 1 resolves after the load
    await first;
    expect(p.position).toBe(0);
    const second = p.play();
    for (let k = 0; k < 10; k++) {
      await flush();
      src.release();
    }
    await second;
    expect(src.frames).toEqual([100, 101, 102]); // fresh hours, all three new frames
    expect(src.resets).toBe(2);
  });

  it("a worker failure stops playback and reports the error", async () => {
    const src = new FakeSource();
    src.fail = 3;
    const { p, log } = makePlayer(src);
    p.load(steps(10));
    await p.play();
    expect(log.errors).toEqual(["worker died"]);
    expect(p.playing).toBe(false);
    expect(log.ends).toBe(0);
  });
});
