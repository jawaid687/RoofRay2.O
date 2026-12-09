# RoofRay — Shade & Irradiance Engine

**Principle:** every shadow and irradiance value is derived from (a) a height field and (b) the sun's position from astronomical equations. Rendering never computes shade.

## 1. Inputs

- **Height tile** `H[i,j]` — height above ground (m) on a 1 m grid, EPSG:32646. Plus `B[i,j]` building id (0 = ground). Tile = z15 Web Mercator tile bounds projected to UTM + **300 m buffer** (so shadows from buildings outside the tile are captured; a 100 m tower at 18° altitude casts ~300 m).
- **Sun table** — for each TMY hour, 4 sub-samples (15 min): zenith, azimuth (SPA, `pvlib.solarposition.get_solarposition(method="nrel_numpy")`), plus GHI, DNI, DHI, air temp, wind from PVGIS.
- **Evaluation height** — roof cells are evaluated at `H + z_eval` with `z_eval = 0.5 m` (approximate panel mid-height on a rack). Ground cells at `z_eval = 0`.

## 2. Solar geometry

Sun direction unit vector (ENU, azimuth A clockwise from north, altitude α):

```
s = ( sin A · cos α,  cos A · cos α,  sin α )
```

Horizontal direction toward sun `u = (sin A, cos A)`. Shadow on flat ground from height h has length `L = h / tan α`, pointing along `−u`.

**Grid vs true north.** Sun azimuths (SPA, `sun.bin`) are relative to **true** north. The height tile is a north-up **UTM grid**, whose grid north differs from true north by the meridian convergence (Dhaka, zone 46N: true north lies at grid azimuth **≈ +1.06°**). The sweep therefore uses `A_grid = A + grid_north_deg`, with `grid_north_deg = grid_north_azimuth(tile centre)` (`shade/engine.py`; varies < 0.02° across a tile). Ignoring it rotates every shadow by ~1°: ~3 m sideways at the tip of a 165 m winter shadow. Panel azimuths and POA math stay in true north. The browser computes shadows in a local true-north ENU frame, so it needs no correction.

TMY timestamp convention: verify PVGIS `time(UTC)` stamps; treat each hourly value as the mean over its hour and sample the sun at `hh:07:30, :22:30, :37:30, :52:30` of that interval.

## 3. Sky-patch binning

Storing visibility for all ~17,500 daylight 15-min samples per cell is too large. The sun only occupies a band of the sky, so:

1. Compute all daylight sub-samples (α > 0) for the TMY year.
2. Bin into equal-area-ish patches: altitude bins of `Δα` (default 2°); azimuth bins of `Δα / cos(α_center)` (capped). Keep only patches the sun actually visits (≈ 1,000–1,500 for Dhaka at 2°).
3. Each sub-sample stores its `patch_id`; visibility is evaluated at the patch's **mean sun vector**.

`Δα` is a config value. **Acceptance** (binned vs unbinned exact per-sample sweep, annual beam, reference tile): **tile total < 1 %** and **per-cell p95 < 1 %**; per-cell max is reported, with a guard of < 10 %. A strict per-cell max < 1 % is not achievable at any practical Δα: cells exactly on a shadow edge flip lit/unlit when the patch's mean sun vector differs from the sample's by a fraction of a degree. Measured at 2°: total 0.0005 %, p95 0.57 %, max 6.3 % (edge cells only). The browser recomputes layouts from the same bitmasks, so this error is shared by Python and TS and doesn't affect parity.

## 4. Shadow sweep (beam visibility)

For one sun direction, a cell p at height `z_p = H(p) + z_eval` is shaded iff

```
∃ d > 0 :  H(p + d·u) > z_p + d · tan α
```

O(N) line sweep per direction:

```
for each line ℓ parallel to u (enumerated by DDA across the grid, sun-side first):
    S = -inf                      # running "shadow surface" height at current position
    for k along ℓ moving away from the sun, step Δ (≈ 1 m, along-line):
        S = max(S, H[prev]) - Δ · tan α
        shaded[k] = S > H[k] + z_eval[k] + ε     # ε = 0.05 m
```

Implementation notes:

- Lines are sampled with bilinear (or nearest) lookups at sub-cell positions so arbitrary azimuths stay exact to within half a cell. Use a rotated-line DDA; each line is independent → **one CUDA thread per line**, `prange` over lines on CPU.
- Only roof cells' results are packed into bitmasks; ground results feed the ground sun-hours raster.
- Bitmask layout: `uint32[n_cells, ceil(n_patches/32)]`, bit = 1 → sunlit.
- Cost: `n_patches × N_cells` ≈ 1,200 × 3.2 M ≈ 4 × 10⁹ cell-steps per tile — seconds on the 3060 Ti, minutes on 8 CPU cores.
- Self-shading by the same LOD1 flat roof is impossible (flat top); ε prevents numerical self-hits.

## 5. Horizon and sky-view factor (diffuse)

For each roof cell, horizon angle in `N_dir = 32` azimuths up to `R = 300 m`:

```
γ_i = max_d  atan( (H(p + d·u_i) − z_p) / d ),  clamped ≥ 0
```

Sky-view factor of a horizontal surface:

```
SVF_h = 1 − (1/N_dir) Σ sin²(γ_i)
```

Tilted panel (tilt β) approximation used in both Python and TS:

```
SVF_β = SVF_h · (1 + cos β) / 2
```

Store `SVF_h` as uint8 (×255) per cell.

## 6. Plane-of-array irradiance (per cell, per sub-sample)

For a panel with tilt β, azimuth A_p, AOI from `cos θ = cos z·cos β + sin z·sin β·cos(A − A_p)`:

- **Beam:** `E_b = DNI · max(cos θ, 0) · v` where `v ∈ {0,1}` is the bitmask bit for the sub-sample's patch, evaluated **per sub-sample** (θ, v and IAM of that sub-sample). The hourly value is the mean of the 4 sub-samples, which is the same as using the hourly `v̄` because the TMY irradiance is constant within the hour.
- **Diffuse (Perez 1990, `allsitescomposite1990` coefficients),** components split:
  - isotropic `E_iso` → × `SVF_h` (pvlib's `E_iso = DHI(1−F1)(1+cos β)/2` already carries the tilt view factor, so this equals `DHI(1−F1)·SVF_β` with `SVF_β` from §5; do **not** multiply by `SVF_β` again)
  - circumsolar `E_cs` → × `v` per sub-sample (shaded together with beam)
  - horizon band `E_hz` → × `SVF_h`
- **Ground reflected (front side):** `E_g = GHI · ρ · (1 − cos β)/2`, roof albedo ρ from assumptions (default 0.25). This applies to **every** panel, bifacial included: it is light reaching the front face. A bifacial panel's **rear** side is not modelled with albedo and view factors; it is the rear gain factor `bifacial.gain` on DC instead (§7).
- **IAM:** ASHRAE `1 − b0 (1/cos θ − 1)`, b0 = 0.05, applied to beam + circumsolar.

`POA = E_b·IAM + E_cs·IAM + E_iso + E_hz + E_g`

Python uses `pvlib.irradiance.perez(..., return_components=True)`; TS ports the same equations and coefficient table. Parity test required.

**Exact definition (implemented in `roofray/irradiance/poa.py`; the TS port must match):**

- Perez is evaluated per **sub-sample** (that sub-sample's apparent zenith/azimuth) with the hour's DNI/DHI and `dni_extra` at the hour midpoint (`sun.bin` `dni_extra`). Relative airmass is computed per sub-sample from its apparent zenith z (deg) with Kasten-Young 1989: `AM = 1 / (cos z + 0.50572 · (96.07995 − z)^−1.6364)`. The hourly `airmass` block in `sun.bin` is informational only and is **not** used by the energy model.
- pvlib's `poa_isotropic` already includes `(1 + cos β)/2`, so the sky term is `(E_iso + E_hz) × SVF_h` (equivalent to `DHI(1−F1)·SVF_β`).
- Sub-samples with the sun below the horizon (patch −1): beam = circumsolar = horizon = 0, `E_iso = DHI·(1 + cos β)/2` (twilight diffuse kept).
- IAM is evaluated per sub-sample, clipped to [0, 1], and set to 0 when cos θ ≤ 0.
- SVF_h is quantised to `uint8/255` before use (the shipped value).
- Months for monthly totals are **Asia/Dhaka local** months.
- Implementation: the shadeable energy `(DNI·cosθ + E_cs)·IAM·dt` is summed per (patch, month) into `W[n_patches, 12]`; cell energy = `bits @ W + SVF_h·Σ sky + Σ ground`.
- Checked: horizontal, b0 = 0, unshaded → Σ GHI within 0.2 % (clear-sky); unshaded 22° tilt vs pvlib hourly Perez at the hour midpoint → within 1 %.

## 7. Temperature and DC/AC power

- Cell temp, Faiman: `T_c = T_a + POA / (U0 + U1 · ws)`, U0 = 25.0, U1 = 6.84.
- DC: `P_dc = P_stc · (POA_eff/1000) · (1 + γ_P (T_c − 25))`.
- Losses (assumptions.json, PVWatts-style, multiplicative): **every `losses.*` entry**, i.e. soiling (Dhaka dust, default 5 %), wiring 2 %, mismatch 2 %, connections 0.5 %, nameplate 1 %, availability 1 %, plus LID 1.5 % (`losses.lid_poly`, only panels with `lid`). Applied in sorted key order in both implementations.
- Inverter: η = 96.5 %, AC clip at inverter rating (DC/AC ratio default 1.15).
- Bifacial: `P_dc × (1 + bifacial_gain)`, gain from assumptions (default 0.05 on bright concrete). This is the rear side only; the front side gets the same POA as a monofacial panel, ground term included (§6).
- Degradation per panel type (year-on-year, in finance model).

Hourly energy = mean over the 4 sub-samples × 1 h.

**Exact definition (implemented in `roofray/irradiance/energy.py`; TS port `web/src/energy/model.ts` must match):**

- A panel covers roof cells (cell centres inside its footprint on the roof). It is reduced to `v̄[patch]` = mean of the covered cells' bits and `s̄` = mean of their uint8 SVF_h / 255.
- Per sub-sample: `POA = S·v̄[patch] + D·s̄ + G` with S, D, G from §6 (`poa.poa_components`; the v̄ term is 0 when the patch is −1).
- Temperature and DC are evaluated **per sub-sample** (not on the hourly mean POA): Faiman with the hour's air temperature and wind; `P_dc = P_stc · POA/1000 · (1 + γ_P (T_c − 25))`, clipped at 0 (pvlib `pvwatts_dc`).
- System: `P_dc,sys = Σ_panels P_dc · Π(1 − loss_i) · (1 + g_bif)` (every `losses.*`, LID only for panels with `lid`; the rear gain only for bifacial, on top of the front-side POA, which includes the ground term like any panel); `P_ac = min(η_inv · P_dc,sys, P_ac,rated)` per sub-sample; hourly kWh = mean of the sub-samples × 1 h; months are Asia/Dhaka local months.
- Inverter rating: smallest `inverter.standard_sizes_kw` ≥ kWp / `inverter.dc_ac_ratio`; above the largest size, as many of the largest as needed.
- Parity (`web/src/energy/model.test.ts`, fixture `energy.json` from real demo cells: 8 cases, LID, bifacial, flat, north-facing, clipped, up to 50 % shaded): the worst annual relative error is **2e-16** (same float64 arithmetic). Check: an unshaded panel's POA equals the pipeline's `kwh_m2_yr` for its cells, and the demo TMY gives 1,478 kWh/kWp/yr at 22°/180°. Speed (node, Ryzen 7 7700): orientation terms 4 ms, 100 panels 13 ms.

## 8. Analytic shadow polygons (live views)

LOD1 prisms make exact vector shadows cheap. For building A (footprint F_A, height h_A), sun (A, α), and a receiving plane at height z < h_A:

```
offset v = −u · (h_A − z) / tan α
shadow_A(z) = F_A ∪ (F_A + v) ∪ ⋃_edges quad(e, e + v)        # swept prism
            = ⋃_k hull(P_k ∪ (P_k + v))                       # P_k: convex pieces of F_A
```

- **Footprints are polygons with holes** (courtyards, GeoJSON rings after the first). Edges of holes cast shadows into the courtyard; footprint subtraction and roof intersection keep the hole open.
- **Convex pieces:** a footprint is split once (at load) into convex pieces P_k (earcut triangles merged by Hertel–Mehlhorn; a convex footprint is its own single piece). The sweep distributes over the union, so the swept prism is the union of one hull per piece. This is exact, and on an L-shaped city it is ~15–20× faster than unioning `2 + n` overlapping edge quads per prism (`geometry.ts` keeps the edge-quad construction as the reference and the fallback for degenerate footprints; a test checks both agree).

- **Ground layer:** `⋃_A shadow_A(0)` minus all footprints.
- **Roof layer** (building B): `⋃_{A: h_A > h_B} shadow_A(h_B) ∩ F_B`, candidate A from a spatial index (Flatbush) within `(h_max − h_B)/tan α`, then kept only if A's bbox swept by its **own** offset `v(h_A − h_B)` touches B's bbox (exact slab test, `sweptHits`; the h_max box alone admits hundreds of occluders at low sun). The ground layer applies the same test against the clip box. Roof targets: every building whose bbox overlaps the area bbox (641 on the demo, of which 612 are `in_area`).
- Computed in a Web Worker with **Clipper2** (`clipper2-ts`) on an integer **1 mm grid** (`geometry.ts` `GRID_PER_M`): output vertices are within 0.5 mm of the exact geometry, areas within ~0.5 mm × perimeter. Each swept part gets positive orientation, so one NonZero pass is the union; ground = `(box ∩ ⋃ parts) − ⋃ footprints`, roof = `F_B ∩ ⋃ parts`. (`polygon-clipping`, the first choice, throws "Unable to find segment" on dense cities; Clipper2 `rectClip` lost area on unions with holes, so the clip box is a general intersection.) Cache per (sun position) frame; downsample to every 5 min during playback.
- Budget: < 150 ms per frame (ground + all roofs). Measured through `ShadowEngine` (`scene.bench.test.ts`, `BENCH=1`; median of 5 uncached frames; node/V8, Ryzen 7 7700), demo city 2,177 prisms / 641 roof targets:

  | α   | demo (all convex) | demo cut into L-shapes (concave) |
  | --- | ----------------- | -------------------------------- |
  | 60° | 10–24 ms          | 17–55 ms                         |
  | 25° | 14–17 ms          | 26–30 ms                         |
  | 8°  | 30–36 ms          | 72–96 ms                         |

  Before the convex pieces and the exact occluder test: 8° convex 92–136 ms, 8° concave 1.2–1.9 s. Engine start-up (pieces + index): 12 ms convex, 28 ms concave.

- For α < 2°, cap shadow length at 500 m and show "sun near horizon". Only then: above 2° shadows keep their full length (a 100 m tower at 7° casts 814 m). Values: assumptions `shadow.cap_below_alt`, `shadow.max_length`; code `geometry.ts` `nearHorizon` / `shadowLength`.

**Sun-hours accumulation layer:** during day/year playback, rasterize each frame's lit area (inverse of shadow) at 1 m and add the frame weight Δt (hours in day mode, 1 day in year mode); display as a colour ramp. This is exact geometry, just integrated per frame. Implementation (`web/src/shade/sunHours.ts`): the grid is in the **local true-north ENU frame** (not UTM: `LocalFrame` is linear in lon and lat, so the area's lon/lat bbox is an axis-aligned rectangle and the image maps 1:1 onto a `BitmapLayer`; a UTM grid would be rotated ~1°). Cells are sampled at their centres with half-open edges. The shadow mask is the **nonzero-winding** fill of all frame polygons (outer rings +1, holes −1, orientation normalised by the rasteriser), i.e. their union: no disjointness is assumed (overlapping footprints, hence overlapping roof shadows, occur in OSM/Overture data; even-odd would count their overlap as lit). **Weights:** a frame with the sun down still adds its weight to the total and lights nothing, so in year mode a day whose HH:MM falls after sunset counts as a day not in sun; the colour domain is [0, total]. Demo city, 21 Mar at 5-min steps: 145 frames in 2.7 s (worst 74 ms).

**Year mode:** fixed local time, step day-of-year 1→365; quick jumps to 21 Mar, 21 Jun, 23 Sep, 21 Dec.

## 9. Solar position in the browser

NOAA/Meeus algorithm (equation of time, declination, hour angle) with the **SPA refraction formula** pvlib uses (1013.25 hPa, 12 °C), in `web/src/shade/solarPosition.ts`. Accuracy target: **angular separation** from pvlib SPA (`nrel_numpy`, apparent) < 0.05° over the year for Dhaka, apparent elevation > −1°. Raw azimuth is compared only for zenith ≥ 10°: near the zenith Δaz ≈ separation / sin z, so a 0.007° separation shows up as 0.28° of azimuth at z = 1.4°. Fixture: `uv run python -m roofray.web_fixtures` → `web/src/__fixtures__/solar_position.json` (5,032 samples).

Measured (checkpoint 3): max separation **0.015°**, max |Δzenith| 0.014°, max |Δazimuth| (z ≥ 10°) 0.038°.

## 10. Per-cell precomputed outputs

- `kwh_m2_yr_default`: annual POA at default tilt (22°, south) — heatmap value.
- `kwh_m2_yr_horiz`: annual POA horizontal.
- `shading_loss`: `1 − POA_shaded / POA_unshaded` at default tilt.
- Monthly POA (12 values) at default tilt.

These are for display. Energy for an actual layout is recomputed exactly in the browser from bitmasks + SVF + sun table for the chosen tilt/azimuth.

The selected roof's heatmap and stats in the app follow the chosen tilt/azimuth too, so they agree with the panel numbers: with the orientation's annual terms `S[p]` (shadeable term summed over the sub-samples in patch p), `D` (sky diffuse) and `G` (ground), a cell gets `POA = Σ_p v[p]·S[p] + SVF_h·D + G` and `loss = 1 − POA / (Σ_p S[p] + D + G)`: the §7 panel POA for a single cell (`energy/model.ts` `annualTerms`, `roof/roof.ts` `cellPoa`). At the default orientation it reproduces `kwh_m2_yr` and `shading_loss` to 1e-7 (`layout.test.ts`).

## 11. Validation (tests)

| Test                                       | Criterion                                         |
| ------------------------------------------ | ------------------------------------------------- |
| Shadow length, single box, known date/time | within 1 cell of `h / tan α`                      |
| Sweep CPU vs CUDA                          | identical bitmasks                                |
| Patch binning vs exact                     | annual beam: total < 1 %, per-cell p95 < 1 % (§3) |
| TS solar position vs pvlib                 | < 0.05°                                           |
| TS energy vs Python energy                 | annual < 0.5 %                                    |
| (Later) unshaded roof vs PVGIS PVcalc      | < 3 %                                             |

## 12. Extension points

- **Trees:** canopy height raster merged into the height field as a separate "semi-opaque" layer; sweep tracks opaque and canopy separately, beam transmittance τ (default 0.3) applied when only canopy blocks.
- **DSM / ML heights:** replace `LOD1Prisms` with `DSMRaster`; roof cells defined from a roof mask (building segmentation) instead of footprint id. Engine unchanged.
- **Terrain:** add DEM to `H` and use nDSM for "roof" classification.
