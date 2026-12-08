/** Side panel: area, view, layers + legends, and the shadow simulator. */
import type { ShadowController } from "../state/effects";
import { sunAt } from "../state/effects";
import { SPEEDS, useStore, type Layers } from "../state/store";
import { DAY_STEP_MIN, daysInYear } from "../shade/simulator";
import { dayOfYear, monthDay } from "../shade/solarPosition";
import { cssGradient, type ColormapName } from "./colormap";
import { RoofPanel } from "./RoofPanel";
import { SunDial } from "./SunDial";

const PANEL_WIDTH_PX = 330;
const PANEL_MARGIN_PX = 12;
/** Map pixels covered by the panel from the left edge (MapView pads fitBounds by this). */
export const PANEL_OFFSET_PX = PANEL_WIDTH_PX + PANEL_MARGIN_PX;

const QUICK: [string, number, number][] = [
  ["21 Mar", 3, 21],
  ["21 Jun", 6, 21],
  ["23 Sep", 9, 23],
  ["21 Dec", 12, 21],
];

const hhmm = (m: number) =>
  `${String(Math.floor(m / 60) % 24).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

function isoDate(year: number, doy: number): string {
  const [m, d] = monthDay(year, doy);
  return `${year}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function Legend(props: {
  ramp: ColormapName;
  lo: string;
  hi: string;
  title: string;
}) {
  return (
    <div className="legend">
      <div className="legend-title">{props.title}</div>
      <div
        className="legend-bar"
        style={{ background: cssGradient(props.ramp) }}
      />
      <div className="legend-ticks">
        <span>{props.lo}</span>
        <span>{props.hi}</span>
      </div>
    </div>
  );
}

const LAYER_LABELS: [keyof Layers, string][] = [
  ["heatmap", "Roof yield (annual)"],
  ["ground", "Ground sun-hours (annual)"],
  ["shadows", "Live shadows"],
  ["hours", "Accumulated sun-hours"],
];

export function Panel({ sim }: { sim: ShadowController }) {
  const s = useStore();
  const m = s.manifest;
  const sun = m ? sunAt(s, m.centroid_latlon[0], m.centroid_latlon[1]) : null;
  const scrub = (p: Partial<typeof s>) => {
    if (s.playing) sim.pause();
    s.set(p);
  };
  const acc = s.hoursFor; // what the sun-hours image holds (not the current controls)
  const unit = acc?.mode === "day" ? "h" : "days";

  return (
    <aside
      className="panel"
      style={{ width: PANEL_WIDTH_PX, left: PANEL_MARGIN_PX }}
    >
      <header className="brand">
        <h1>RoofRay</h1>
        <span className="tagline">
          computed rooftop sun &amp; shade · Dhaka
        </span>
      </header>

      <section>
        <div className="row">
          <select
            aria-label="Area"
            value={s.area ?? ""}
            onChange={(e) => {
              sim.pause();
              s.set({ area: e.target.value, error: null });
            }}
          >
            {s.areas.map((a) => (
              <option key={a.area} value={a.area}>
                {a.area}
              </option>
            ))}
          </select>
          {m?.synthetic && (
            <span
              className="badge"
              title="Synthetic buildings from the demo generator, not real Dhaka data"
            >
              SYNTHETIC
            </span>
          )}
          <div className="seg" role="group" aria-label="View">
            {(["2d", "3d"] as const).map((v) => (
              <button
                key={v}
                className={s.view === v ? "on" : ""}
                onClick={() => s.set({ view: v })}
              >
                {v.toUpperCase()}
              </button>
            ))}
          </div>
        </div>
        {m && (
          <div className="meta">
            {m.n_in_area.toLocaleString()} buildings analysed ·{" "}
            {m.n_buildings.toLocaleString()} casting shade · panels{" "}
            {m.panel_default.tilt}° / az {m.panel_default.azimuth}°
          </div>
        )}
      </section>

      <RoofPanel />

      <section>
        <h2>Layers</h2>
        {LAYER_LABELS.map(([k, label]) => (
          <label key={k} className="check">
            <input
              type="checkbox"
              checked={s.layers[k]}
              onChange={() => s.toggleLayer(k)}
            />
            {label}
          </label>
        ))}
        {m && s.layers.heatmap && (
          <Legend
            ramp={m.colormaps.heatmap as ColormapName}
            title="Roof yield, kWh/m²/yr"
            lo={m.legend.kwh_m2_yr[0].toFixed(0)}
            hi={m.legend.kwh_m2_yr[1].toFixed(0)}
          />
        )}
        {m && s.layers.ground && (
          <Legend
            ramp={m.colormaps.ground as ColormapName}
            title="Ground sun-hours / yr"
            lo={m.legend.ground_sun_hours[0].toFixed(0)}
            hi={m.legend.ground_sun_hours[1].toFixed(0)}
          />
        )}
        {s.layers.hours && acc && s.hours && s.hours.frames > 0 && (
          <Legend
            ramp="sunhours"
            title={
              acc.mode === "day"
                ? "Sun-hours so far (this day)"
                : `Days in sun at ${hhmm(acc.minute)}`
            }
            lo={`0 ${unit}`}
            hi={`${s.hours.total.toFixed(acc.mode === "day" ? 1 : 0)} ${unit}`}
          />
        )}
      </section>

      <section>
        <h2>Shadow simulator</h2>
        <div className="seg wide" role="group" aria-label="Simulator mode">
          <button
            className={s.mode === "day" ? "on" : ""}
            onClick={() => s.set({ mode: "day" })}
          >
            Day: sunrise → sunset
          </button>
          <button
            className={s.mode === "year" ? "on" : ""}
            onClick={() => s.set({ mode: "year" })}
          >
            Year: same time daily
          </button>
        </div>

        <div className="row">
          <input
            type="date"
            aria-label="Date"
            value={isoDate(s.year, s.doy)}
            onChange={(e) => {
              const [y, mo, d] = e.target.value.split("-").map(Number);
              if (y && mo && d) scrub({ year: y, doy: dayOfYear(y, mo, d) });
            }}
          />
          <span className="clock">{hhmm(s.minute)}</span>
          <span className="tz">Asia/Dhaka</span>
        </div>
        <div className="quick">
          {QUICK.map(([label, mo, d]) => (
            <button
              key={label}
              onClick={() => scrub({ doy: dayOfYear(s.year, mo, d) })}
            >
              {label}
            </button>
          ))}
        </div>

        <label className="slider">
          <span>Time</span>
          <input
            type="range"
            min={0}
            max={1440 - DAY_STEP_MIN}
            step={DAY_STEP_MIN}
            value={s.minute}
            onChange={(e) => scrub({ minute: Number(e.target.value) })}
          />
        </label>
        <label className="slider">
          <span>Day</span>
          <input
            type="range"
            min={1}
            max={daysInYear(s.year)}
            value={s.doy}
            onChange={(e) => scrub({ doy: Number(e.target.value) })}
          />
        </label>

        <div className="row">
          <button
            className="play"
            disabled={!s.workerReady}
            onClick={() => (s.playing ? sim.pause() : sim.play())}
          >
            {s.playing ? "❚❚ Pause" : "▶ Play"}
          </button>
          <div className="seg" role="group" aria-label="Speed">
            {SPEEDS.map((v) => (
              <button
                key={v}
                className={s.speed === v ? "on" : ""}
                onClick={() => s.set({ speed: v })}
              >
                {v === 0 ? "max" : `${v}/s`}
              </button>
            ))}
          </div>
        </div>
        {s.progress && (
          <progress
            className="progress"
            value={s.progress[0]}
            max={s.progress[1]}
          />
        )}

        <div className="sunrow">
          {m && (
            <SunDial
              year={s.year}
              doy={s.doy}
              lat={m.centroid_latlon[0]}
              lon={m.centroid_latlon[1]}
              sun={sun}
            />
          )}
          <div className="sunstats">
            {sun && sun.altitude > 0 ? (
              <>
                <div>
                  Altitude <b>{sun.altitude.toFixed(1)}°</b>
                </div>
                <div>
                  Azimuth <b>{sun.azimuth.toFixed(1)}°</b>
                </div>
              </>
            ) : (
              <div className="muted">Sun below the horizon</div>
            )}
            {s.frame?.nearHorizon && (
              <div className="warn">Sun near horizon: shadows capped</div>
            )}
            {s.frame && s.frame.ms > 0 && (
              <div className="muted">frame {s.frame.ms.toFixed(0)} ms</div>
            )}
          </div>
        </div>
      </section>

      {(s.loading || s.error || (m && !s.workerReady)) && (
        <footer className={s.error ? "status error" : "status"}>
          {s.error ??
            (s.loading
              ? `Loading ${s.loading}…`
              : "Preparing shadow geometry…")}
        </footer>
      )}
    </aside>
  );
}
