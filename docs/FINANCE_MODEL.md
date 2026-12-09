# RoofRay — Layout, Energy & Finance Model

## 1. Panel catalogue (`shared/panels.json`)

Generic types (no brands). Values are typical datasheet figures; **prices are filled from current Bangladesh market sources on day 6**.

| id              | Type                     | P_stc (W) | Size (m)      | η      | γ_P (%/°C) | Degradation (%/yr) | Bifacial gain |
| --------------- | ------------------------ | --------- | ------------- | ------ | ---------- | ------------------ | ------------- |
| `poly_335`      | Polycrystalline (budget) | 335       | 1.956 × 0.992 | 17.3 % | −0.40      | 0.70               | —             |
| `perc_545`      | Mono PERC                | 545       | 2.279 × 1.134 | 21.1 % | −0.35      | 0.55               | —             |
| `topcon_580`    | N-type TOPCon            | 580       | 2.278 × 1.134 | 22.4 % | −0.30      | 0.40               | —             |
| `topcon_bi_580` | Bifacial TOPCon          | 580       | 2.278 × 1.134 | 22.4 % | −0.30      | 0.40               | +5 % (config) |

Each entry also has `price_bdt_per_w`, `source`, `retrieved`.

**"Next best"**: rank types by the user's chosen metric (IRR default; or annual kWh, or upfront cost) for the current roof and preset; the switcher steps through that ranking.

Until IRR exists (Day 6) the ranking is by annual AC kWh, with two rules (`roof/analysis.ts` `rankOptions`): types that fit no panel go last, and for **Match kWh** the types that meet the target come first, smallest kWp first (every matched system lands near the target, so more kWh only means a bigger, costlier system), then annual kWh. The type selector's default, "Best for this roof" (`auto`), is the top of this ranking.

## 2. Layout engine (flat roofs)

1. **Usable polygon** = footprint inset by setback (default 1.0 m). Discard slivers < 2 m wide.
2. **Orientation**: azimuth 180° (south), tilt β default 22° (pipeline can report the TMY-optimal tilt per area). Panels portrait, long side up the slope.
3. **Row pitch** (no inter-row shading on the winter solstice 09:00–15:00 local):
   ```
   rise  = L · sin β
   depth = L · cos β
   gap   = rise · cos(A_s − A_p) / tan α_s      # at the worst of 09:00 / 15:00 on 21 Dec; 0 when cos ≤ 0
   pitch = depth + gap
   ```
4. **Candidate grid**: rows E–W at `pitch`, panels at width + 0.02 m. Try a 4 × 4 sub-grid of origin offsets; keep the offset that fits the most panels fully inside the usable polygon.
5. **Per-candidate yield**: annual kWh from the energy model using the bitmask/SVF of the cells under the panel (mean of covered cells).
6. **Presets**:
   - **Max capacity** — all candidates.
   - **Best ROI** — exclude candidates with shading loss > 15 % (configurable), then all remaining.
   - **Match kWh** — sort by yield desc, add until annual AC energy ≥ target.
7. **Inverter**: sized at DC kWp / 1.15, rounded up to standard sizes in assumptions.

**Implementation (`web/src/roof/layout.ts`):** layout runs in the area's local true-north frame (chunk UTM → lon/lat → `LocalFrame`, `geo/utm.ts`), so rows face true south. Pitch suns: `layout.pitch_date` at `layout.pitch_hours`; only suns in front of the row plane (cos(A_s − A_p) > 0) need a gap. The offset search keeps the offset with the most slots (first wins a tie). A slot must be fully inside the usable area: `usable_utm` keeps every part and every courtyard (binary_container.md), and the test (`rectInRings`: centre inside under even-odd, no ring edge through the slot's interior) holds for any set of rings. Per-candidate shading loss is `1 − POA / unshaded POA` at the layout's orientation, the same baseline as the pipeline's `shading_loss` (SHADE_ENGINE §10: the ground term is in both). Degradation (§1 table) is applied by the finance model (Day 6), not here. Match kWh adds candidates by estimated AC (DC × losses × η, no clipping), then one at a time until the exact system energy, inverter included, meets the target; if the roof can't reach it, all candidates are used and `targetMet = false`.

**Edit mode** keeps the candidate grid as snap positions; tilt/azimuth are global per roof (changing them regenerates pitch and the snap grid; existing panels re-snap). Constraint violations (outside usable polygon, overlap) are refused, not allowed with a warning.

## 3. Energy

Per `SHADE_ENGINE.md §6–7`, hourly over the TMY year → annual and monthly AC kWh for year 1. Year y: `E_y = E_1 · (1 − d)^(y−1)`.

## 4. Consumption input (v1)

User enters annual kWh **or** 12 monthly kWh. If only annual: distribute by a Dhaka residential seasonal profile in `assumptions.json` (higher Apr–Sep for cooling). (Appliance/bill calculator is a later feature.)

## 5. Savings under net metering

Monthly netting:

```
bill(k)       = slab tariff of k kWh in month m (+ demand charge, VAT per assumptions)
offset_m      = min(gen_m, load_m)
savings_m     = bill(load_m) − bill(load_m − offset_m)       # marginal slab value
export_m      = max(0, gen_m − load_m)
export_value  = export_m · export_rate   (per net-metering rules in assumptions; may be carried forward then settled)
annual_savings_y = Σ_m (savings_m + export_value_m) with tariff escalation (1 + e)^(y−1)
```

Valuing at the marginal slab is important: high-consumption Dhaka households pay the top slabs, so solar offsets the most expensive kWh first.

## 6. Costs

```
capex = P_dc_kW · 1000 · price_bdt_per_w(panel)
      + inverter_cost(kW_ac)
      + structure_bdt_per_kwp · kWp
      + bos_bdt_per_kwp · kWp          # cabling, protection, ACDB/DCDB, earthing
      + installation_bdt_per_kwp · kWp
      + net_metering_fees
opex_y = om_pct · capex · (1 + inflation)^(y−1)
inverter replacement at year `inverter_life` (default 12)
```

## 7. Metrics (25 years, discount rate r)

- Simple payback: first year cumulative undiscounted net cash ≥ 0 (interpolated).
- `NPV = −capex + Σ_y (savings_y − opex_y − repl_y) / (1+r)^y`
- `IRR`: root of NPV(r) = 0 (bisection on [−0.5, 1]).
- `LCOE = (capex + Σ costs_y/(1+r)^y) / Σ E_y/(1+r)^y` (BDT/kWh)
- Compare LCOE to user's marginal tariff on the dashboard.

## 8. CO₂

```
CO2_t = Σ_y E_y · EF / 1000        # EF in tCO₂/MWh, E in kWh → t
```

Bangladesh grid EF ≈ 0.6–0.7 tCO₂/MWh (gas-dominated); exact value and source chosen on day 6 (e.g. IGES grid EF dataset / UNFCCC). Equivalents (trees·yr, car-km) with their own sourced factors.

## 9. `shared/assumptions.json`

Every entry:

```json
"tariff.residential.slabs": {
  "value": [{"upto_kwh": 75, "bdt_per_kwh": 0}, "..."],
  "unit": "BDT/kWh",
  "source": "BERC tariff order …",
  "retrieved": "YYYY-MM-DD",
  "note": "verify; values placeholder until sourced"
}
```

Keys to fill (all **TO VERIFY** on day 6 — do not hard-code from memory):

| Key                                                                                                                   | Notes                                           |
| --------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| `tariff.residential.slabs`, `tariff.demand_charge`, `tariff.vat`                                                      | BERC current residential tariff (DESCO/DPDC)    |
| `tariff.escalation`                                                                                                   | historical average                              |
| `netmetering.export_rate`, `netmetering.settlement`, `netmetering.max_ratio`                                          | SREDA Net Metering Guidelines (latest revision) |
| `cost.panel.*`, `cost.inverter`, `cost.structure`, `cost.bos`, `cost.installation`, `cost.netmetering_fee`            | BD installer quotes / market listings, BDT      |
| `finance.discount_rate`, `finance.inflation`, `finance.om_pct`, `finance.inverter_life`, `finance.horizon_years` (25) |                                                 |
| `grid.emission_factor`                                                                                                | tCO₂/MWh                                        |
| `losses.*`, `albedo.roof`, `bifacial.gain`                                                                            | engine losses                                   |
| `load.monthly_profile`                                                                                                | 12 weights summing to 1                         |
| `fx.bdt_per_usd`                                                                                                      | if any source is in USD                         |

The UI **Assumptions** panel renders this file (value, unit, source link, date) and lets the user tweak values for the session (not persisted in v1; included in shareable URL if changed).
