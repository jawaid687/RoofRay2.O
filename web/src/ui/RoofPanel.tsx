/**
 * Roof card for the selected building: roof stats, orientation, layout preset, panel catalogue ("next best"),
 * and the layout's energy. Every number comes from the roof worker (`roof/analysis.ts`).
 */
import { A } from "../data/assumptions";
import panelsJson from "../../../shared/panels.json";
import {
  rankOptions,
  type PanelOption,
  type RoofParams,
} from "../roof/analysis";
import type { Preset } from "../roof/layout";
import { useStore } from "../state/store";
import { cssGradient, ROI_LOSS_LIMIT, SHADING_LOSS_DOMAIN } from "./colormap";

const PRESETS: [Preset, string][] = [
  ["max", "Max capacity"],
  ["roi", "Best ROI"],
  ["match", "Match kWh"],
];
const MONTHS = "JFMAMJJASOND";
const [TILT_MIN, TILT_MAX] = A<[number, number]>("panel.tilt_range");
const [AZ_MIN, AZ_MAX] = A<[number, number]>("panel.azimuth_range");

const pct = (v: number) => `${(v * 100).toFixed(1)} %`;
const kwh = (v: number) => `${Math.round(v).toLocaleString()} kWh`;

function MonthlyBars({ values }: { values: number[] }) {
  const max = Math.max(...values, 1e-9);
  return (
    <div className="bars" aria-label="Monthly AC energy">
      {values.map((v, i) => (
        <div key={i} className="bar" title={`${MONTHS[i]}: ${kwh(v)}`}>
          <div className="bar-fill" style={{ height: `${(100 * v) / max}%` }} />
          <span>{MONTHS[i]}</span>
        </div>
      ))}
    </div>
  );
}

export function RoofPanel() {
  const selected = useStore((s) => s.selected);
  const roof = useStore((s) => s.roof);
  const busy = useStore((s) => s.roofBusy);
  const params = useStore((s) => s.roofParams);
  const set = useStore((s) => s.set);
  const setParams = (p: Partial<RoofParams>) =>
    set({ roofParams: { ...params, ...p } });

  if (!selected)
    return (
      <section>
        <h2>Roof</h2>
        <div className="muted">
          Click a coloured building to analyse its roof.
        </div>
      </section>
    );

  const r = roof && roof.id === selected ? roof : null;
  const ranking = r ? rankOptions(r.options, r.params.preset) : [];
  const cur: PanelOption | undefined = r?.options.find(
    (o) => o.panelId === r.panelId
  );
  const next = () => {
    if (!r) return;
    const usable = ranking.filter((o) => o.nPanels > 0);
    if (!usable.length) return;
    const i = usable.findIndex((o) => o.panelId === r.panelId);
    setParams({ panelId: usable[(i + 1) % usable.length].panelId });
  };

  return (
    <section className="roof">
      <div className="row">
        <h2 className="grow">Roof {selected}</h2>
        {busy && <span className="muted">computing…</span>}
        <button
          className="close"
          aria-label="Close roof"
          onClick={() => set({ selected: null })}
        >
          ×
        </button>
      </div>
      {r && (
        <div className="stats">
          <div>
            Height <b>{r.heightM.toFixed(1)} m</b>
          </div>
          <div>
            Roof <b>{r.stats.roofAreaM2.toFixed(0)} m²</b> · usable{" "}
            <b>{r.stats.usableAreaM2.toFixed(0)} m²</b>
          </div>
          <div>
            Yield <b>{r.stats.meanKwhM2.toFixed(0)} kWh/m²/yr</b> · shading loss{" "}
            <b>{pct(r.stats.shadingLossMean)}</b>
          </div>
          <div>
            Max panels <b>{cur?.nCandidates ?? 0}</b> · row pitch{" "}
            <b>{r.pitch.toFixed(2)} m</b>
          </div>
        </div>
      )}

      <label className="slider">
        <span>Tilt {params.tilt}°</span>
        <input
          type="range"
          min={TILT_MIN}
          max={TILT_MAX}
          step={1}
          value={params.tilt}
          onChange={(e) => setParams({ tilt: Number(e.target.value) })}
        />
      </label>
      <label className="slider">
        <span>Azimuth {params.azimuth}°</span>
        <input
          type="range"
          min={AZ_MIN}
          max={AZ_MAX}
          step={5}
          value={params.azimuth}
          onChange={(e) => setParams({ azimuth: Number(e.target.value) })}
        />
      </label>

      <div className="seg wide" role="group" aria-label="Layout preset">
        {PRESETS.map(([p, label]) => (
          <button
            key={p}
            className={params.preset === p ? "on" : ""}
            disabled={
              p === "match" && !(params.targetKwh && params.targetKwh > 0)
            }
            title={
              p === "roi"
                ? `panels with shading loss ≤ ${pct(ROI_LOSS_LIMIT)}`
                : p === "match"
                  ? "enter a target below"
                  : ""
            }
            onClick={() => setParams({ preset: p })}
          >
            {label}
          </button>
        ))}
      </div>
      <label className="row target">
        <span>Target</span>
        <input
          type="number"
          min={0}
          step={100}
          placeholder="kWh / year"
          value={params.targetKwh ?? ""}
          onChange={(e) => {
            const v = Number(e.target.value);
            const targetKwh = e.target.value && v > 0 ? v : null;
            setParams(
              targetKwh
                ? { targetKwh, preset: "match" }
                : {
                    targetKwh,
                    preset: params.preset === "match" ? "roi" : params.preset,
                  }
            );
          }}
        />
        <span className="muted">kWh/yr</span>
      </label>

      <div className="row">
        <select
          aria-label="Panel type"
          className="grow"
          value={params.panelId}
          onChange={(e) => setParams({ panelId: e.target.value })}
        >
          <option value="auto">
            Best for this roof
            {r && params.panelId === "auto" ? ` (${r.panelId})` : ""}
          </option>
          {panelsJson.panels.map((p) => {
            const o = r?.options.find((x) => x.panelId === p.id);
            return (
              <option key={p.id} value={p.id}>
                {p.name}
                {o ? ` · ${kwh(o.annualAcKwh)}` : ""}
              </option>
            );
          })}
        </select>
        <button
          onClick={next}
          disabled={!r}
          title="Step through the panel types, best first"
        >
          Next best →
        </button>
      </div>
      {r && (
        <div className="muted small">
          Ranked by annual kWh
          {r.params.preset === "match"
            ? " (Match: smallest system that meets the target)"
            : ""}
          ; by IRR once prices are sourced (Day 6). Rank of shown type:{" "}
          {ranking.findIndex((o) => o.panelId === r.panelId) + 1} /{" "}
          {ranking.length}.
        </div>
      )}

      {r &&
        cur &&
        (cur.nPanels > 0 ? (
          <div className="result">
            <div className="big">
              {kwh(cur.annualAcKwh)}{" "}
              <span className="muted">/ yr (AC, year 1)</span>
            </div>
            <div>
              <b>{cur.nPanels}</b> × {cur.name} ·{" "}
              <b>{cur.kwp.toFixed(2)} kWp</b> · inverter{" "}
              <b>{(cur.acRatedW / 1000).toFixed(1)} kW</b>
            </div>
            <div>
              Specific yield <b>{cur.specificYield.toFixed(0)} kWh/kWp</b> ·
              panel shading loss <b>{pct(cur.shadingLossMean)}</b>
            </div>
            {cur.targetMet === false && (
              <div className="warn">
                This roof can’t reach the target: all {cur.nPanels} panels used.
              </div>
            )}
            <MonthlyBars values={cur.monthlyAcKwh} />
            <div className="legend">
              <div className="legend-title">
                Panel shading loss (Best ROI limit {pct(ROI_LOSS_LIMIT)} at
                mid-bar)
              </div>
              <div
                className="legend-bar"
                style={{ background: cssGradient("shading_loss") }}
              />
              <div className="legend-ticks">
                <span>0 %</span>
                <span>{pct(SHADING_LOSS_DOMAIN[1])}+</span>
              </div>
            </div>
          </div>
        ) : (
          <div className="warn">
            No panel of this type fits the usable roof
            {params.preset === "roi" ? " below the shading-loss limit" : ""}.
          </div>
        ))}
    </section>
  );
}
