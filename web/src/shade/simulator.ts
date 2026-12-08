/**
 * Shadow simulator (SHADE_ENGINE.md §8): frame schedules for day mode and year mode, and a playback
 * controller that feeds them to the shadow worker one frame at a time (back-pressure: each frame is awaited).
 *
 * Day mode: one date, 5-min steps over the daylight hours, weight = Δt in hours → sun-hours of that day.
 * Year mode: one Asia/Dhaka clock time, every day of the year, weight = 1 day → days in sun at HH:MM.
 * Year frames with the sun down are kept: they count toward the total and light nothing.
 */
import type { ColormapName } from "../ui/colormap";
import type { Sun } from "./geometry";
import type { HoursImage, ShadowFrame } from "./shadowEngine";
import { dhakaToUtcMs, monthDay, sunPosition } from "./solarPosition";

export type SimMode = "day" | "year";

export interface SimStep {
  utcMs: number;
  sun: Sun;
  weight: number; // hours (day mode) or days (year mode)
}

export const DAY_STEP_MIN = 5;

export function daysInYear(year: number): number {
  return (Date.UTC(year + 1, 0, 1) - Date.UTC(year, 0, 1)) / 86400000;
}

/** Daylight frames of one Dhaka date, every `stepMin` minutes (frames with the sun down are dropped). */
export function daySchedule(
  year: number,
  doy: number,
  lat: number,
  lon: number,
  stepMin = DAY_STEP_MIN
): SimStep[] {
  const [m, d] = monthDay(year, doy);
  const out: SimStep[] = [];
  for (let min = 0; min < 1440; min += stepMin) {
    const utcMs = dhakaToUtcMs(year, m, d, min);
    const p = sunPosition(utcMs, lat, lon);
    if (p.altitude > 0)
      out.push({
        utcMs,
        sun: { altitude: p.altitude, azimuth: p.azimuth },
        weight: stepMin / 60,
      });
  }
  return out;
}

/** Every day of `year` at Dhaka clock time `minuteOfDay`, night frames included (weight 1 day each). */
export function yearSchedule(
  year: number,
  minuteOfDay: number,
  lat: number,
  lon: number
): SimStep[] {
  const out: SimStep[] = [];
  for (let doy = 1; doy <= daysInYear(year); doy++) {
    const [m, d] = monthDay(year, doy);
    const utcMs = dhakaToUtcMs(year, m, d, minuteOfDay);
    const p = sunPosition(utcMs, lat, lon);
    out.push({
      utcMs,
      sun: { altitude: p.altitude, azimuth: p.azimuth },
      weight: 1,
    });
  }
  return out;
}

/** The part of `ShadowClient` the player uses (a fake in tests). */
export interface FrameSource {
  frame(sun: Sun, weight?: number): Promise<ShadowFrame>;
  resetHours(): Promise<unknown>;
  hoursImage(ramp: ColormapName): Promise<HoursImage>;
}

export interface PlayerEvents {
  onStep(index: number, step: SimStep, frame: ShadowFrame): void;
  onHours(image: HoursImage): void;
  onEnd(): void;
  onError(e: Error): void;
}

export interface PlayerOptions {
  ramp: ColormapName;
  /** Minimum wall time per frame, ms (the speed control). Read every frame. */
  frameMs: () => number;
  /** Refresh the sun-hours image at most this often during playback, ms. */
  hoursEveryMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Plays a schedule into the worker, accumulating sun-hours. `pause()` lets the frame in flight finish and
 * count, so pause/play never adds a frame twice or skips one; `play()` after the end starts over (reset).
 */
export class Player {
  private schedule: SimStep[] = [];
  private next = 0;
  private fresh = true; // hours must be reset before the first frame
  private run = 0; // incremented by play/pause/load: a loop exits when it no longer owns the current run
  private loop: Promise<void> = Promise.resolve();
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly src: FrameSource,
    private readonly ev: PlayerEvents,
    private readonly opts: PlayerOptions
  ) {
    this.now = opts.now ?? (() => performance.now());
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  private active = false;

  get playing(): boolean {
    return this.active;
  }
  get position(): number {
    return this.next;
  }
  get length(): number {
    return this.schedule.length;
  }

  /** New schedule: stops playback; the next play() starts from frame 0 with fresh sun-hours. */
  load(schedule: SimStep[]): void {
    this.pause();
    this.schedule = schedule;
    this.next = 0;
    this.fresh = true;
  }

  pause(): void {
    this.run++;
    this.active = false;
  }

  /** Resolves when this run stops (paused, ended, failed or replaced). */
  async play(): Promise<void> {
    if (this.active) return this.loop;
    const run = ++this.run;
    this.active = true;
    const prev = this.loop;
    this.loop = (async () => {
      await prev; // the previous loop finishes (and counts) its frame in flight first
      if (run !== this.run) return;
      await this.body(run);
    })();
    return this.loop;
  }

  private async body(run: number): Promise<void> {
    const { src, ev, opts } = this;
    const hoursEvery = opts.hoursEveryMs ?? 250;
    const schedule = this.schedule;
    try {
      if (this.next >= this.schedule.length) {
        this.next = 0;
        this.fresh = true;
      }
      if (this.fresh) {
        await src.resetHours();
        this.fresh = false;
      }
      let lastHours = this.now();
      while (run === this.run && this.next < this.schedule.length) {
        const t0 = this.now();
        const i = this.next;
        const step = this.schedule[i];
        const frame = await src.frame(step.sun, step.weight);
        if (schedule !== this.schedule) break; // load() replaced it mid-frame: its position stays at 0
        this.next = i + 1; // counted in the worker: advance even if paused meanwhile
        if (run !== this.run) break;
        ev.onStep(i, step, frame);
        const atEnd = this.next >= this.schedule.length;
        if (atEnd || this.now() - lastHours >= hoursEvery) {
          ev.onHours(await src.hoursImage(opts.ramp));
          lastHours = this.now();
        }
        if (atEnd) break;
        const wait = opts.frameMs() - (this.now() - t0);
        if (wait > 0) await this.sleep(wait);
      }
      if (run === this.run) {
        this.active = false;
        if (this.next >= this.schedule.length) ev.onEnd();
      } else if (schedule === this.schedule && this.next > 0) {
        ev.onHours(await src.hoursImage(opts.ramp)); // paused: show what was accumulated
      }
    } catch (e) {
      if (run === this.run) this.active = false;
      ev.onError(e instanceof Error ? e : new Error(String(e)));
    }
  }
}
