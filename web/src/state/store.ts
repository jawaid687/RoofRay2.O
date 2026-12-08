/**
 * App state (zustand). Data (area, manifest, buildings), view toggles, simulator controls and the latest
 * shadow frame / sun-hours image. Side effects (fetching, the worker) live in hooks that write here.
 */
import { create } from "zustand";
import { A } from "../data/assumptions";
import type { AreaEntry, Buildings, Manifest } from "../data/source";
import type { RoofParams, RoofResult } from "../roof/analysis";
import type { HoursImage, ShadowFrame } from "../shade/shadowEngine";
import { DAY_STEP_MIN, type SimMode } from "../shade/simulator";
import { dhakaParts } from "../shade/solarPosition";

export type ViewMode = "2d" | "3d";

export interface Layers {
  heatmap: boolean; // precomputed roof kWh/m²/yr (pipeline)
  ground: boolean; // precomputed ground annual sun-hours (pipeline)
  shadows: boolean; // live analytic shadows (worker)
  hours: boolean; // live sun-hours accumulation (worker)
}

/** Frames per second of playback; 0 = as fast as the worker goes. */
export const SPEEDS = [4, 10, 24, 0] as const;
export type Speed = (typeof SPEEDS)[number];

export interface State {
  areas: AreaEntry[];
  area: string | null;
  manifest: Manifest | null;
  buildings: Buildings | null;
  loading: string | null; // what is loading, for the status line
  error: string | null;

  view: ViewMode;
  layers: Layers;

  mode: SimMode;
  year: number;
  doy: number; // day of year, 1-based (Asia/Dhaka date)
  minute: number; // Asia/Dhaka minute of day
  playing: boolean;
  speed: Speed;

  workerReady: boolean;
  frame: ShadowFrame | null;
  hours: HoursImage | null;
  /** What `hours` accumulates (set when a schedule is built): the legend labels this, not the current controls. */
  hoursFor: { mode: SimMode; minute: number } | null;
  progress: [number, number] | null; // [frames played, frames in schedule]

  selected: string | null; // building id (in-area only: it has a chunk)
  roofParams: RoofParams;
  roof: RoofResult | null; // the latest analysis of `selected` (may lag `roofParams` while busy)
  roofBusy: boolean;

  set: (p: Partial<State>) => void;
  toggleLayer: (k: keyof Layers) => void;
}

/** Today's date and time in Dhaka, rounded down to 5 min. */
function dhakaNow(): { year: number; doy: number; minute: number } {
  const t = dhakaParts(Date.now());
  return { ...t, minute: Math.floor(t.minute / DAY_STEP_MIN) * DAY_STEP_MIN };
}

const now = dhakaNow();

export const useStore = create<State>((set) => ({
  areas: [],
  area: null,
  manifest: null,
  buildings: null,
  loading: null,
  error: null,

  view: "3d",
  layers: { heatmap: true, ground: false, shadows: true, hours: false },

  mode: "day",
  year: now.year,
  doy: now.doy,
  minute: now.minute,
  playing: false,
  speed: 10,

  workerReady: false,
  frame: null,
  hours: null,
  hoursFor: null,
  progress: null,

  selected: null,
  roofParams: {
    tilt: A("panel.default_tilt"),
    azimuth: A("panel.default_azimuth"),
    preset: "roi",
    targetKwh: null,
    panelId: "auto",
  },
  roof: null,
  roofBusy: false,

  set: (p) => set(p),
  toggleLayer: (k) =>
    set((s) => ({ layers: { ...s.layers, [k]: !s.layers[k] } })),
}));

// dev only: drive the app from devtools / headless checks
if (import.meta.env.DEV)
  (globalThis as unknown as { __roofray: typeof useStore }).__roofray =
    useStore;
