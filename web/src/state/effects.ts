/**
 * Side effects that feed the store: area data from the DataSource, and the shadow worker + simulator player.
 */
import { useEffect, useRef } from "react";
import { dataSource } from "../data/instance";
import type { Manifest } from "../data/source";
import type { Sun } from "../shade/geometry";
import { createShadowClient, type ShadowClient } from "../shade/protocol";
import { createRoofClient, type RoofClient } from "../roof/protocol";
import {
  daySchedule,
  Player,
  yearSchedule,
  type SimStep,
} from "../shade/simulator";
import {
  dhakaParts,
  dhakaToUtcMs,
  monthDay,
  sunPosition,
} from "../shade/solarPosition";
import { useStore, type State } from "./store";

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Area list once; then manifest + buildings whenever the selected area changes. */
export function useAreaData(): void {
  const area = useStore((s) => s.area);
  const set = useStore((s) => s.set);

  useEffect(() => {
    set({ loading: "areas" });
    dataSource
      .index()
      .then((areas) => {
        const want = new URLSearchParams(location.search).get("area");
        const pick = areas.find((a) => a.area === want) ?? areas[0];
        set({ areas, area: pick?.area ?? null, loading: null });
        if (!areas.length) set({ error: "no areas in data/export/index.json" });
      })
      .catch((e) => set({ error: `area list: ${errText(e)}`, loading: null }));
  }, [set]);

  useEffect(() => {
    if (!area) return;
    let stale = false;
    set({
      manifest: null,
      buildings: null,
      selected: null,
      roof: null,
      frame: null,
      hours: null,
      progress: null,
      loading: area,
    });
    Promise.all([dataSource.manifest(area), dataSource.buildings(area)])
      .then(([manifest, buildings]) => {
        if (!stale) set({ manifest, buildings, loading: null });
      })
      .catch((e) => {
        if (!stale)
          set({ error: `area ${area}: ${errText(e)}`, loading: null });
      });
    return () => {
      stale = true;
    };
  }, [area, set]);
}

export function sunAt(
  s: Pick<State, "year" | "doy" | "minute">,
  lat: number,
  lon: number
): Sun {
  const [m, d] = monthDay(s.year, s.doy);
  const p = sunPosition(dhakaToUtcMs(s.year, m, d, s.minute), lat, lon);
  return { altitude: p.altitude, azimuth: p.azimuth };
}

export interface ShadowController {
  play(): void;
  pause(): void;
}

/**
 * Owns the shadow worker and the Player. Not playing: the frame for the selected date/time (weight 0,
 * coalesced so a dragged slider sends only the latest). Playing: the day or year schedule, accumulating hours.
 */
export function useShadowController(): ShadowController {
  const ref = useRef<{
    client: ShadowClient;
    player: Player;
    key: string;
  } | null>(null);
  const set = useStore((s) => s.set);
  const manifest = useStore((s) => s.manifest);
  const buildings = useStore((s) => s.buildings);
  const workerReady = useStore((s) => s.workerReady);
  const year = useStore((s) => s.year);
  const doy = useStore((s) => s.doy);
  const minute = useStore((s) => s.minute);
  const playing = useStore((s) => s.playing);
  const mode = useStore((s) => s.mode);

  useEffect(() => {
    const client = createShadowClient();
    const fail = (e: Error) =>
      set({ error: `shadows: ${e.message}`, playing: false });
    const player = new Player(
      client,
      {
        onStep: (i, step: SimStep, frame) => {
          const st = useStore.getState();
          const t = dhakaParts(step.utcMs);
          set({
            frame,
            progress: [i + 1, ref.current?.player.length ?? 0],
            ...(st.mode === "day" ? { minute: t.minute } : { doy: t.doy }),
          });
        },
        onHours: (hours) => set({ hours }),
        onEnd: () => set({ playing: false }),
        onError: fail,
      },
      {
        ramp: "sunhours",
        frameMs: () => {
          const fps = useStore.getState().speed;
          return fps > 0 ? 1000 / fps : 0;
        },
      }
    );
    ref.current = { client, player, key: "" };
    return () => {
      player.pause();
      client.terminate();
      ref.current = null;
    };
  }, [set]);

  // new area → re-init the worker's scene
  useEffect(() => {
    const r = ref.current;
    if (!r || !manifest || !buildings) return;
    let stale = false;
    r.player.load([]);
    r.key = "";
    set({
      workerReady: false,
      playing: false,
      frame: null,
      hours: null,
      hoursFor: null,
      progress: null,
    });
    r.client
      .init({
        buildings,
        centroid: manifest.centroid_latlon,
        bbox: manifest.bbox_wgs84,
      })
      .then(() => !stale && set({ workerReady: true }))
      .catch((e) => !stale && set({ error: `shadows: ${errText(e)}` }));
    return () => {
      stale = true;
    };
  }, [manifest, buildings, set]);

  // scrubbing: one weight-0 frame for the selected moment, latest wins
  const pending = useRef<{ sun: Sun; manifest: Manifest } | null>(null);
  const inflight = useRef(false);
  useEffect(() => {
    const r = ref.current;
    if (!r || !workerReady || playing || !manifest) return;
    const [lat, lon] = manifest.centroid_latlon;
    pending.current = { sun: sunAt({ year, doy, minute }, lat, lon), manifest };
    if (inflight.current) return;
    inflight.current = true;
    (async () => {
      try {
        while (pending.current) {
          const req = pending.current;
          pending.current = null;
          const frame = await r.client.frame(req.sun, 0);
          const now = useStore.getState();
          // drop it if playback started or the area changed while it was computed
          if (!now.playing && now.manifest === req.manifest) set({ frame });
        }
      } catch (e) {
        set({ error: `shadows: ${errText(e)}` });
      } finally {
        inflight.current = false;
      }
    })();
  }, [workerReady, playing, manifest, year, doy, minute, set]);

  // a mode change stops playback; the next play builds the new schedule
  useEffect(() => {
    ref.current?.player.pause();
    set({ playing: false });
  }, [mode, set]);

  return {
    play() {
      const r = ref.current;
      const s = useStore.getState();
      if (!r || !s.manifest || !s.workerReady) return;
      const [lat, lon] = s.manifest.centroid_latlon;
      const key =
        s.mode === "day"
          ? `day|${s.year}|${s.doy}`
          : `year|${s.year}|${s.minute}`;
      if (key !== r.key) {
        r.player.load(
          s.mode === "day"
            ? daySchedule(s.year, s.doy, lat, lon)
            : yearSchedule(s.year, s.minute, lat, lon)
        );
        r.key = key;
        set({ hoursFor: { mode: s.mode, minute: s.minute } });
      }
      // playback accumulates sun-hours (SHADE_ENGINE §8), so show that layer
      set({ playing: true, error: null, layers: { ...s.layers, hours: true } });
      void r.player.play();
    },
    pause() {
      ref.current?.player.pause();
      set({ playing: false });
    },
  };
}

/**
 * Owns the roof worker. Whenever the area, the selected building or the roof parameters change, analyses the
 * latest request (coalesced: while one is computed only the newest pending one is kept), and drops a result
 * whose area or building is no longer selected (LESSONS: re-validate after await).
 */
export function useRoofController(): void {
  const ref = useRef<RoofClient | null>(null);
  const set = useStore((s) => s.set);
  const manifest = useStore((s) => s.manifest);
  const selected = useStore((s) => s.selected);
  const params = useStore((s) => s.roofParams);

  useEffect(() => {
    ref.current = createRoofClient();
    return () => {
      ref.current?.terminate();
      ref.current = null;
    };
  }, []);

  // warm the area's sun table so the first click is fast
  useEffect(() => {
    if (manifest)
      ref.current
        ?.init(manifest.area)
        .catch((e) => set({ error: `roof: ${errText(e)}` }));
  }, [manifest, set]);

  const pending = useRef<{
    area: string;
    building: string;
    params: typeof params;
  } | null>(null);
  const inflight = useRef(false);
  useEffect(() => {
    const client = ref.current;
    if (!client || !manifest || !selected) {
      set({ roof: null, roofBusy: false });
      return;
    }
    pending.current = { area: manifest.area, building: selected, params };
    if (inflight.current) return;
    inflight.current = true;
    set({ roofBusy: true });
    (async () => {
      try {
        while (pending.current) {
          const req = pending.current;
          pending.current = null;
          try {
            const roof = await client.analyze(
              req.area,
              req.building,
              req.params
            );
            const now = useStore.getState();
            if (
              now.manifest?.area === req.area &&
              now.selected === req.building
            )
              set({ roof, error: null });
          } catch (e) {
            const now = useStore.getState();
            if (now.selected === req.building)
              set({ error: `roof ${req.building}: ${errText(e)}` });
          }
        }
      } finally {
        inflight.current = false;
        set({ roofBusy: false });
      }
    })();
  }, [manifest, selected, params, set]);
}
