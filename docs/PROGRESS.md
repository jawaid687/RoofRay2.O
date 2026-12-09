# RoofRay — Progress log

The checkpoint to resume from. **Next session: read this file first, then continue from "Next steps".**

## Checkpoint 1 — 2026-12-07 (Day 1–2 work, partial)

### Toolchain installed (user-local, `~/.local/bin`)

- uv 0.13.13 (installs Python 3.12.16 for the project), just 1.59 (`uv tool install rust-just`), pnpm 10.34.9 (corepack; pnpm 12 broke under corepack, so pinned to 10).
- Still missing: tippecanoe, GDAL CLI (needed on Day 3 export), Earth Engine auth.
- `pipeline/.venv` is about 1.1 GB.

### Done

- **Scaffold:** `justfile`, `pipeline/pyproject.toml` (py3.12, numba, pvlib, geopandas, rasterio, typer; `ee` extra), package `roofray` with `sources/ height/ solar/ shade/ irradiance/ layout_ref/ export/` (the last three are empty).
- **`shared/`:** `schemas/height_tile.md`, `schemas/binary_container.md` (sun.bin + chunk format), `assumptions.json` (engine/loss values sourced; tariff/cost/finance/EF are `null` + `TO_VERIFY`), `panels.json` (4 types, prices `TO_VERIFY`).
- **Area configs** `pipeline/configs/areas/*.yaml`: approximate ~1.5 × 1.7 km bboxes. **TODO: refine from the map.**
- **`roofray/config.py`:** paths and `A(key)` assumption accessor (raises on missing/null). **`tiles.py`:** z15 tile math, `tile_grid()` (UTM 1 m grid + 300 m buffer, `core_px`).
- **Solar** (`solar/sun.py`): 15-min SPA sun table (interval-start convention), sky-patch binning. Dhaka at 2°: **1,964 patches** (docs estimated 1,000–1,500).
- **Shade engine** (`shade/sweep.py`, `shade/engine.py`): numba `prange` line sweep, bit packing, ground sun-hours, horizon/SVF with early exit. Backend selection is CPU only; `ROOFRAY_BACKEND` is honoured, and gpu falls back to cpu with a warning.
- **Sources:** `sources/pvgis.py` (tested live), `sources/earthengine.py` (written, **untested**: no EE auth).
- **Height:** `height/fuse.py` (filter, 1 m erosion, median, IQR-based `height_conf`, fallback, overrides, stable ids), `height/tile.py` (`HeightSource` protocol, `LOD1Prisms`, COG write/read + meta.json).
- **Pipeline:** `stages.py` (ingest/fuse/height/solar/shade with sha256 input-hash caching in `data/cache/`), `cli.py` (`roofray run <area> [--stage] [--force]`), `bench.py`.

### Measured / verified

| Check                                                                        | Result                                                                                                                                                      |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Shadow length vs `(h−ε)/tan α`, 45 alt/az combos + real-sun box              | within 1 cell ✅                                                                                                                                            |
| Lateral error of nearest-cell lines                                          | ≤ 1 cell (0.5 at occluder + 0.5 at receiver; the docs said 0.5)                                                                                             |
| Binned vs exact annual beam (synthetic city)                                 | total **0.0005 %**, per-cell p95 0.57 % ✅ (< 1 %)                                                                                                          |
| Full z15 tile benchmark (1736×1742 = 3.0 M cells, 1,964 patches, 16 threads) | **sweep 14.5 s** (0.41 G cell-steps/s) + **SVF 1.4 s**; 592 k roof cells; vis 147 MB raw                                                                    |
| PVGIS TMY Dhanmondi                                                          | DB **PVGIS-ERA5** (2005–2023); GHI 1,658 kWh/m²/yr; DNI 1,785 (**looks high: ERA5 bias, review**); interval-start stamps confirmed by clear-sky correlation |
| pytest                                                                       | 52 pass, 1 fail (see below)                                                                                                                                 |

### Decisions taken (update other docs if kept)

- (Recorded after the full code review.) **No `compute_tile()` yet:** the stages loop over tiles inside area-level stages, and caching is per (area, stage), not per tile hash as ARCHITECTURE.md describes. That's fine for 4 static areas. Extract `compute_tile(z, x, y)` when the dynamic/on-demand path starts.
- **Presence is band 2 of `raw/height_2023.tif`**, not a separate `presence_2023.tif` (one EE download, same grid).
- **Fuse QA MAE is not in the manifest yet:** it needs a human to fill `observed_floors` in `qa_floor_check.csv` first.

- Solar intermediate is `data/solar/<area>/sun.npz`, not `sun_table.parquet` / `patches.parquet` as `DATA_PIPELINE.md` says.
- Shade outputs are computed only for roof cells of buildings with `in_area` and `tile_key == tile` (not the whole core window).
- Height raster ingest is at a 1 m UTM grid via `computePixels` in 1024² blocks over the union of tile grids.
- GPU backend is deferred: CPU takes about 15 s per tile, so the AMD/CUDA question doesn't block the 7-day build.

### Open / blocked

1. **Earth Engine auth (user action):** `cd pipeline && uv run earthengine authenticate`, then set `EE_PROJECT=<cloud project>` (in `.env` at the repo root, which `just` loads). After that, run `just stage ingest dhanmondi` and verify the dataset IDs and bands.
2. **Failing test** `tests/test_stages.py::test_pipeline_stages_end_to_end`: the test bbox (90.374–90.376, 23.744–23.746) straddles two z15 tiles (`15_24610_14157` / `14158`). The pipeline is correct; the test needs either a bbox inside one tile or to select the tile containing the buildings. Fix this first.
3. The area bboxes need refining from the map.
4. Install tippecanoe and GDAL CLI before Day 3 export (needs sudo/apt).

### Next steps (at checkpoint 1 — superseded by checkpoint 2)

1. Fix test #2 above, then run `just test` and confirm everything is green.
2. After EE auth: `just pipeline dhanmondi` through `shade`, then hand-check `data/fuse/dhanmondi/qa_floor_check.csv` (MAE → manifest).
3. **Day 3:** `irradiance/` (Perez components via pvlib, IAM, SVF scaling, per-cell annual/monthly POA at 22°/180° + horizontal, shading loss), then `export/` (binary container writer per `shared/schemas/binary_container.md`, sun.bin, chunks, manifest, PMTiles).
4. **Day 4:** `web/` scaffold (Vite + React + TS + MapLibre + deck.gl), then the TS NOAA solar position plus a pvlib fixture parity test.

## Checkpoint 2 — 2026-12-07 (Day 3: irradiance + export, PMTiles pending)

### Done

- **Fixed** `test_pipeline_stages_end_to_end`: the bbox now sits inside one z15 tile, and the lone reference house was moved out of the tower's shadow. Both mistakes are logged in `docs/LESSONS.md`.
- **`docs/LESSONS.md`** (new): mistakes log plus the "test every file right after writing it" rule. Read it after this file.
- **`irradiance/poa.py`** + stage `irradiance`: per-sub-sample Perez (pvlib), ASHRAE IAM, SVF_h scaling, twilight isotropic diffuse, Dhaka-local months. The shadeable energy is folded into `W[n_patches, 12]`, and per-cell energy = `bits @ W` (chunked unpack + BLAS). The exact model is written in `SHADE_ENGINE.md §6` for the TS port.
- **`export/binary.py`**: `roofray-bin` container writer/reader (4-byte alignment, LE, dtype whitelist).
- **`export/artifacts.py`** + stage `export`: `sun.bin` (incl. `dni_extra`, `airmass` at the hour-mean sun vector), `chunks/{id}.bin` (`cell_ij` relative to the bbox top-left, footprint + 1 m setback usable ring), `buildings.geojson` (4326 + summary attributes), heatmap/ground COGs per tile, `manifest.json` (legend p2–p98, assumptions sha256, attribution, sizes).
- `STAGES` is now the full chain: ingest → fuse → height → solar → shade → irradiance → export.

### Measured / verified

| Check                                                                                                                 | Result                                                        |
| --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Horizontal, b0 = 0, unshaded vs Σ GHI (clear-sky TMY)                                                                 | 2202.1 vs 2206.7 kWh/m² (**−0.2 %**) ✅                       |
| Unshaded 22°/180° vs pvlib hourly Perez at the hour midpoint                                                          | within 1 % ✅ (clear-sky 2372 kWh/m²; +7.5 % over horizontal) |
| Cell kernel vs brute-force bit loop                                                                                   | exact (1e-5) ✅                                               |
| Irradiance cost, 592 k cells × 1,964 patches                                                                          | **1.7 s** per tile (sweep is 14.5 s)                          |
| e2e (synthetic): shaded house < 0.97 × lone house, chunk cell centres inside footprints, chunk cells sum = roof cells | ✅                                                            |
| pytest                                                                                                                | **63 pass**                                                   |

### Post-review fixes (same day)

- `_inputs("export")` now declares the height `meta.json` files and `tmy_meta.json` (regression test added).
- Chunk `usable_utm` applies the FINANCE §2 sliver rule (`usable_polygon`: 1 m setback + opening at `layout.min_sliver_width`).
- Spec updated: `sun.bin` `airmass` is informational; Perez airmass is per sub-sample (Kasten-Young formula in §6); isotropic sky × SVF_h; circumsolar shaded per sub-sample.
- Review smells deferred (not bugs): duplicated tile/meta loading between irradiance and export, heatmap/GeoJSON/manifest code living in `stage_export` rather than `export/`, the 11-parameter `chunk()`, short variable names.

### Open / blocked

1. **Earth Engine auth (user action)** — still not done: `cd pipeline && uv run earthengine authenticate`, then put `EE_PROJECT=<cloud project>` in `.env` at the repo root. No real area has been run yet.
2. **tippecanoe** (needs sudo: `sudo apt install tippecanoe` or build from source). Without it, `buildings.pmtiles` is skipped and the manifest says so.
3. **Heatmap raster PMTiles** not implemented: the COGs are in UTM. Options: add `rio-pmtiles` + Pillow (reproject to 3857, colour-map, WebP), or render the heatmap client-side from chunks. Decide on Day 4.
4. Area bboxes still need refining from the map. `fuse.default_floors` = 4 is a placeholder still marked `TO_VERIFY` (`A()` only raises on null, so `fuse` uses it silently for buildings with no height pixels; source it before the demo).
5. PVGIS DNI looked high (ERA5 bias). Review it when the real run happens (manifest records `pvgis_db`).

### Next steps (resume here)

1. EE auth → `just pipeline dhanmondi` (all 7 stages), then check `data/export/dhanmondi/manifest.json` sizes/legend and `qa_floor_check.csv`. Then `just pipeline-all` with timings (PLAN Day 3, last box).
2. Install tippecanoe; decide on heatmap PMTiles (item 3 above).
3. **Day 4:** `web/` scaffold (Vite + React + TS + MapLibre + deck.gl), TS `roofray-bin` reader (test against a Python-written fixture), TS NOAA solar position + pvlib fixture parity test (< 0.05°).

## Checkpoint 3 — 2026-12-07 (Day 4, partial: pipeline fixes + web foundations; no UI yet)

### Done

- **Engine fix: UTM meridian convergence** (`shade/engine.py` `grid_north_azimuth`, ENGINE_VERSION 0.3.0). The sweep used true-north sun azimuth on the UTM grid; at Dhaka grid north is rotated ~1.06° (≈ 3 m at the tip of a 165 m shadow). Test: `test_grid_convergence_rotates_shadow`. Spec: SHADE_ENGINE §2.
- **Pipeline fix: sun table hours were 1970** (ENGINE_VERSION 0.3.1). pandas 3 `asi8` is µs; `sun.npz` now stores `hours_s`. Before the fix **all monthly energy landed in January** and `dni_extra` was constant (annual totals were nearly unaffected). The e2e test now checks the year round trip, per-month energy and the `dni_extra` range. Demo monthly kWh/m² now: Mar 186 peak, Jun–Aug ~103–108 (monsoon).
- **Synthetic `demo` area** (`sources/synthetic.py`, `configs/areas/demo.yaml`, `Area.source`): a procedural Dhaka-like city in the raw ingest format with a real PVGIS TMY (clear-sky fallback offline). This is the dev substitute until EE auth. `just pipeline demo` → 2,177 buildings (612 in area), **35 s end to end** (shade 7–12 s), median 1,721 kWh/m²/yr at 22°/S, median shading loss 6.7 %.
- **Web export contract** `shared/schemas/web_export.md` + `shared/colormaps.json`:
  - `buildings.geojson` now holds **all buildings in the compute extent** with an `in_area` flag (the browser casts shadows from out-of-area neighbours).
  - **Heatmap decision (open item 3):** colour-mapped RGBA **PNGs warped to the exact z15 Web Mercator tile** (`heatmap/{tile}.png`, `ground/{tile}.png`, 1024², about 1 m/px), placed with a deck.gl `BitmapLayer`. Georeferencing tested to < 1 m. Raster PMTiles later.
  - `data/export/index.json` lists the built areas; the manifest gains `synthetic`, `centroid_latlon`, `colormaps`, `n_in_area`.
- **`web/` scaffolded:** package.json, tsconfig, `vite.config.ts` (dev middleware serving `data/export` → `/data`, `shared/` → `/shared`), `index.html`. Deps are installed. Pre-commit runs the web typecheck + vitest.
- **`web/src/data/bin.ts`**: roofray-bin reader. It decodes a Python-written fixture exactly (all dtypes, unicode meta, a misaligned float64 → copy).
- **`web/src/shade/solarPosition.ts`**: NOAA + SPA refraction, plus Dhaka time helpers. **vs pvlib SPA over a year (5,032 samples): max angular separation 0.015°, |Δzenith| 0.014°, |Δaz| (z ≥ 10°) 0.038°** ✅ (< 0.05°). The criterion is clarified in SHADE_ENGINE §9.
- **`web/src/shade/geometry.ts`**: analytic shadows (SHADE_ENGINE §8): local ENU frame, swept-prism shadow (convex hull fast path; Minkowski union for concave footprints), 500 m cap, `ShadowScene.ground()` (union − footprints, optional clip) and `.roof()` (taller neighbours at the roof height ∩ footprint, Flatbush candidates). Tested analytically: length, areas, roof overlap, clip.
- `roofray/web_fixtures.py` writes the TS parity fixtures (committed under `web/src/__fixtures__/`, Prettier-ignored).
- LESSONS.md: 3 new entries (grid convergence, pandas µs timestamps, azimuth tolerance).

### Measured / verified

| Check                                  | Result                            |
| -------------------------------------- | --------------------------------- |
| pytest                                 | **71 pass**                       |
| vitest                                 | **17 pass**; `tsc --noEmit` clean |
| Heatmap PNG placement vs known lon/lat | 0.4 px / 0.8 px (< 1 m) ✅        |
| TS solar position vs pvlib SPA         | 0.015° max separation ✅          |

### Post-review fixes (code review of 8e1a9f6..checkpoint 3, same day)

- **Shadow cap only below 2°** (SHADE_ENGINE §8): `geometry.ts` `nearHorizon`/`shadowLength`; cap and threshold now in assumptions (`shadow.max_length`, `shadow.cap_below_alt`); tests cover both sides (0.5° capped, 7° → 814 m uncapped; far clip box reached).
- **ENGINE_VERSION 0.3.2** for the export output changes (all-extent GeoJSON + `in_area`, PNGs, float64 rounding: GeoJSON no longer prints float32 noise).
- **`index.json` moved out of the cached export stage** → `stages.refresh_index()`, called by `roofray run` (it reads every area's manifest).
- New assumptions: `solar.refraction_pressure`/`_temp` (TS reads them via `web/src/data/assumptions.ts` `A()`, same throw-on-null rule as Python), `synthetic.fallback_temp_air`/`_wind`.
- **`web/src/ui/colormap.ts`** (promised by the schema) with a Python parity fixture: identical RGBA incl. half-to-even ties; NaN → (0,0,0,0) on both sides.
- Smells: shared `tiles.mercator_xy`/`parse_tile_key`, `artifacts.render_tile_pngs` (out of `stage_export`), `Area.source` is a `Literal` + `is_synthetic`, `shade/angles.ts`, clearer names; fixtures read the demo centroid from its config; dev server traversal guard uses `root + sep` and `server.fs.allow` for `shared/`.
- Counts: pytest **71 passed**, vitest **23 passed**, `tsc` clean. Demo rebuilt at 0.3.2.

### Not done yet (Day 4 remaining — resume here)

1. **Benchmark `ShadowScene` on the demo buildings** (2,177 prisms) before building the worker: time `ground(sun, areaBbox)` and `roof()` for the 612 in-area roofs at alt 60/25/8°. A scratch vitest was being written (it reads `../data/export/demo/buildings.geojson`); its output didn't show yet. If ground > ~150 ms/frame, union per spatial bucket or drop the footprint difference (draw buildings on top).
2. `web/src/data/source.ts`: `DataSource` + `StaticDataSource(VITE_DATA_BASE ?? "/data")` (index, manifest, buildings, sun, chunk).
3. `web/src/shade/shadow.worker.ts`: init(buildings → prisms in a LocalFrame at `centroid_latlon`), frame(sun) → ground + roof polygons in lon/lat, cached per (alt, az) rounded; **sun-hours accumulation** on a 1 m ENU grid over the area bbox (pure scanline rasteriser so it's testable in node; colourise with `sunhours`).
4. `web/src/ui/colormap.ts` (reads `shared/colormaps.json`; legend), `state/store.ts` (zustand), `map/MapView.tsx` (MapLibre + Esri World Imagery + deck.gl `MapboxOverlay` interleaved: heatmap/ground `BitmapLayer`s, extruded `GeoJsonLayer`, shadow `SolidPolygonLayer`s with roof shadows at z = h_B), 2D/3D toggle, area switcher, **SYNTHETIC badge** when `manifest.synthetic`.
5. Simulator: date + time slider (Asia/Dhaka), **day mode** (sunrise→sunset, 5-min steps) and **year mode** (fixed time, day 1→365, quick jumps 21 Mar/21 Jun/23 Sep/21 Dec), speed, play/pause with worker back-pressure; sun arc/compass SVG; sun-hours layer (day mode = hours, year mode = days in sun at HH:MM).
6. Run `just dev` and check it in a browser (the `run` skill / screenshots), then tick PLAN Day 4.

### Open / blocked (unchanged unless noted)

1. **Earth Engine auth (user action)**: `cd pipeline && uv run earthengine authenticate`, then `EE_PROJECT=<project>` in `.env`. Real areas are still unrun; use `demo` meanwhile. **Re-run any real area after auth**: ENGINE_VERSION is 0.3.1, so caches invalidate automatically.
2. tippecanoe / GDAL CLI still missing (sudo). Not blocking: the web reads GeoJSON + PNGs.
3. Area bboxes still to refine; `fuse.default_floors` still `TO_VERIFY`; PVGIS DNI (ERA5) review.

## Checkpoint 4 — 2026-12-09 (Day 4, continued: new machine, Clipper2 shadows, data source, shadow worker + sun-hours)

### New machine

- Hardware changed (CLAUDE.md "Hardware" updated): Ryzen 7 7700, **RTX 4070 SUPER** (no CUDA toolkit yet), 170 GB free.
- Reinstalled user-local: uv 0.13.13, just 1.59, pnpm 10.34.9 → `just setup`. `data/` did not travel: `just pipeline demo` rebuilt it in **28 s** (shade 5.0 s here vs 7–12 s before). It reported **1,965 patches** (1,964 on the old machine); not investigated yet.
- Baseline before any change: pytest 71, vitest 23, `tsc` clean.

### Done

- **Shadow booleans moved from `polygon-clipping` to Clipper2 (`clipper2-ts` 3.0.0)** on an integer 1 mm grid (`geometry.ts` `GRID_PER_M`). `polygon-clipping` **threw** on the demo city at alt 25°/az 135°; dependency removed. Swept parts get positive orientation, so one NonZero pass is the union (convex and concave alike). Ground = `(box ∩ ⋃ parts) − footprints`; `rectClip` is **not** used (it lost area on unions with holes). Spec: SHADE_ENGINE §8 (precision + budget); ARCHITECTURE libs line.
- **Benchmark (Day 4 item 1)**, demo city 2,177 prisms / 612 roofs, node: ground over the area bbox **12–48 ms**, all roofs **4–89 ms**; worst at α = 8°. Under the 150 ms budget: no spatial bucketing needed. At alt 60° the areas equal the old `polygon-clipping` ones (port parity). Opt-in: `BENCH=1 pnpm test` (`src/shade/scene.bench.test.ts`).
- **`web/src/data/source.ts`** (item 2): typed `Manifest` / `Buildings` / `AreaEntry`, `DataSource` interface, `StaticDataSource(VITE_DATA_BASE ?? "/data", fetch?)` (manifest cached, failures not cached, URL-encoded ids, `tileImageUrl`). Tested with a stub fetch and against the real demo export.
- **Shadow worker (item 3):**
  - `shade/sunHours.ts`: `Grid` (true-north ENU, 1 m, row 0 = north) + even-odd scanline `fillRings` (cell centres, half-open edges) + `SunHours` accumulator and 1024-step LUT colouriser.
  - `shade/shadowEngine.ts` (pure): prisms in a `LocalFrame` at the centroid, ground + roof shadows per frame, LRU cache keyed on the sun rounded to 0.001°, lon/lat output (roof shadows carry z = roof height), `shadows(sun, weight)` adds to sun-hours, `hoursImage(ramp)` with exact lon/lat bounds.
  - `shade/shadow.worker.ts` (thin shim) + `shade/protocol.ts` (`ShadowClient` promise wrapper, `createShadowClient()`; one request at a time = back-pressure).
  - Demo 21 Mar at 5-min steps: **145 frames in 3.3 s** (23 ms avg, worst 86 ms); sun up **12.08 h** (equinox ✓); sun-hours p10/p50/p90 = 2.9 / 8.7 / 10.8 h.
- LESSONS.md: 4 new entries (toy-test library choice, rectClip + partition invariant, precision before tolerances, round-trip epsilon).

### Measured / verified

| Check                                               | Result                                            |
| --------------------------------------------------- | ------------------------------------------------- |
| Random dense city (600 rotated prisms), 3 suns      | no throw; quadrants sum to whole within 1e-6      |
| Tower/house analytic areas after lon/lat round trip | 200 m² ground, 200 m² roof ✅                     |
| Sun-hours shaded cell count (analytic case)         | exactly 400 ✅                                    |
| pytest / vitest / tsc                               | **71** / **36 passed, 1 skipped (bench)** / clean |

### Not done yet (at checkpoint 4 — superseded by checkpoint 5)

1. **UI (old item 4):** `state/store.ts` (zustand), `map/MapView.tsx` (MapLibre + Esri World Imagery + deck.gl `MapboxOverlay`: heatmap/ground `BitmapLayer`s from `tileImageUrl` + z15 tile bounds, extruded `GeoJsonLayer`, ground shadow `SolidPolygonLayer` + roof shadows at z, sun-hours `BitmapLayer` from `hoursImage` with its `bounds`), 2D/3D toggle, area switcher, legend (`cssGradient`), **SYNTHETIC badge** when `manifest.synthetic`, `main.tsx`/`App.tsx`.
2. **Simulator (old item 5):** date + time slider (Asia/Dhaka), day mode (sunrise → sunset, 5-min steps, weight = Δt h) and year mode (fixed time, day 1 → 365, weight 1 day; quick jumps 21 Mar / 21 Jun / 23 Sep / 21 Dec), speed, play/pause awaiting each `ShadowClient.frame`, sun arc/compass SVG, "sun near horizon" when `frame.nearHorizon`.
3. `just dev` + browser check (`run` skill, screenshots), then tick PLAN Day 4.
4. Look at the 1,964 → 1,965 patch count change on the new machine (library versions or the TMY download).

### Open / blocked

Unchanged from checkpoint 3: Earth Engine auth (user action), tippecanoe/GDAL (sudo, not blocking), area bboxes, `fuse.default_floors` TO_VERIFY, PVGIS DNI review. CUDA toolkit not installed (GPU backend still deferred).

## Checkpoint 5 — 2026-12-09 (code-review fixes on checkpoint 4)

Two-axis review (standards + spec) of `0fe6af2..0ff8758`. No hard violations. Fixed:

### Correctness

- **Overlapping footprints:** the sun-hours rasteriser is now a **nonzero-winding union** (`fillPolygons`, outer +1 / holes −1, orientation normalised), not even-odd over all rings. Overlaps of shaded roofs used to count as lit. Test: overlapping houses → 800 shaded cells; rasteriser overlap/orientation tests.
- **Courtyards:** `makePrism(id, h, ring, holes)`; `ShadowEngine` passes GeoJSON rings after the first. Holes stay open in the footprint subtraction and roof intersection, and their walls shade the courtyard. Tests: swept area 1200, ground 400, roof 800 (analytic).
- **Worker hang:** `ShadowClient` rejects every pending and later call on `onerror` / `onmessageerror` / `terminate()` (`WorkerLike` + fake-worker tests).
- **Night frames** add their weight to the total and light nothing (year mode: "days in sun at HH:MM" over all days). Spec §8 states it.
- Azimuth 359.9996° → 0°: one cache key.

### Performance (the review's bench mismatch exposed a real budget problem)

- The bench now runs through `ShadowEngine` (641 roof targets, as in production), median of 5 uncached frames, on the demo **and** an L-shaped (concave) copy of it.
- Honest numbers **before** the fix: α = 8° took 136 ms (convex) and **1.9 s** (concave) per frame.
- **Convex pieces:** footprints are split once into convex pieces (earcut + Hertel–Mehlhorn). The swept prism = ⋃ hull(P_k ∪ P_k + v), which is exact. The edge-quad construction stays as the reference and fallback (equivalence test on 40 random star polygons).
- **Exact occluder test** `sweptHits` (slab test of each occluder's own sweep vs the target box) after the h_max Flatbush search. Tested against dense sampling (never drops an occluder).
- **After:** α = 8°: convex **30–36 ms**, concave **72–96 ms**; 25°: 14–17 / 26–30 ms. Identical polygon counts before and after. Start-up 12 / 28 ms. Demo 21 Mar day: 145 frames in 2.7 s (was 3.3 s), same sun-hours percentiles.

### Standards / smells

- `LocalBBox` type; `sunKey()`; `FRAME_CACHE_SIZE` constant (the unused `cacheSize` parameter is gone); `op` → `booleanToMulti`, `ll` → `toLonLatPolys`; `need()` in the worker; `HoursRaster` comes from `SunHours.image()` and the engine only adds `bounds`.
- `LocalFrame` geodesy coefficients: source cited in a comment. They are fixed WGS84 series, not project assumptions, so they stay out of assumptions.json.
- Stale "worker not built yet" comment fixed; exact (1e-6) test tolerances explained (all vertices on whole metres = on the mm grid).
- CLAUDE.md CRS convention: the live-view ENU frame is a stated exception. ARCHITECTURE libs: + `earcut`.
- **Kept on purpose:** two shoelace functions (`signedArea2` on the integer hot path vs float `polygonArea`); `tileImageUrl` and the `resetHours`/`hoursImage` messages (needed by the UI next).
- LESSONS.md: 3 new entries (bench vs production path, unstated geometric preconditions, promise wrapper without a failure path).

### Measured / verified

| Check                 | Result                                            |
| --------------------- | ------------------------------------------------- |
| pytest / vitest / tsc | **71** / **50 passed, 1 skipped (bench)** / clean |

### Not done yet (resume here)

1. **UI:** `state/store.ts` (zustand), `map/MapView.tsx` (MapLibre + Esri World Imagery + deck.gl `MapboxOverlay`: heatmap/ground `BitmapLayer`s from `tileImageUrl` + z15 tile bounds, extruded `GeoJsonLayer`, ground shadow `SolidPolygonLayer` + roof shadows at z, sun-hours `BitmapLayer` from `hoursImage` with its `bounds`), 2D/3D toggle, area switcher, legend (`cssGradient`), **SYNTHETIC badge** when `manifest.synthetic`, `main.tsx`/`App.tsx`.
2. **Simulator:** date + time slider (Asia/Dhaka), day mode (sunrise → sunset, 5-min steps, weight = Δt h), year mode (fixed time, day 1 → 365, weight 1 day, night days count), quick jumps 21 Mar / 21 Jun / 23 Sep / 21 Dec, speed, play/pause awaiting each `ShadowClient.frame` (rejects if the worker dies: show an error), sun arc/compass SVG, "sun near horizon" when `frame.nearHorizon`.
3. `just dev` + browser check (`run` skill, screenshots), then tick PLAN Day 4.
4. 1,964 → 1,965 patch count on the new machine: still not investigated.

### Open / blocked

Unchanged: Earth Engine auth (user action), tippecanoe/GDAL (sudo, not blocking), area bboxes, `fuse.default_floors` TO_VERIFY, PVGIS DNI review, CUDA toolkit (GPU backend deferred).

## Checkpoint 6 — 2026-12-09 (Day 4 done: map UI + shadow simulator, checked in a real browser)

### Done

- **`map/tiles.ts`:** z15 key → lon/lat bounds (same math as `roofray/tiles.py`), for the heatmap/ground `BitmapLayer`s.
- **`shade/simulator.ts`:** `daySchedule` (daylight frames every 5 min, weight 5/60 h), `yearSchedule` (every day at one Dhaka clock time, night frames kept, weight 1 day), and `Player`: feeds a schedule to the worker one awaited frame at a time. Pause lets the frame in flight finish and count; a later play waits for the old loop, so nothing is counted twice or skipped. Play after the end starts over with reset hours. A worker failure stops playback and reports the error.
- **`state/store.ts`** (zustand) + **`state/effects.ts`**: area list → `?area=` or the first one; manifest + buildings per area; `useShadowController` owns the worker + Player. When not playing, scrubbing sends weight-0 frames, coalesced so only the latest is sent. Play builds the schedule for (mode, date | time) and turns the sun-hours layer on.
- **`map/MapView.tsx`:** MapLibre + Esri World Imagery, deck.gl `MapboxOverlay` **overlaid** (see LESSONS), heatmap + ground PNG `BitmapLayer`s per tile, sun-hours `BitmapLayer` (`ImageData` from the worker image), ground shadows, buildings `GeoJsonLayer` (3D: extruded, coloured by `kwh_m2_yr_mean` on the manifest ramp, grey outside the area; 2D: outlines plus a near-transparent pickable fill over the heatmap), roof shadows at z = roof height (+5 cm, with an extra polygon offset), hover tooltip, area fit leaving room for the panel, a single attribution control (Esri + `manifest.sources.attribution`).
- **`ui/Panel.tsx`, `ui/SunDial.tsx`:** area switcher, **SYNTHETIC** badge, 2D/3D, layer toggles + legends (`cssGradient`; live legend 0 → total h or days), simulator (day/year, date, time and day sliders, quick jumps 21 Mar / 21 Jun / 23 Sep / 21 Dec, play/pause, speed 4/10/24/max fps, progress), sky compass with the day's sun path, alt/az, "sun near horizon", frame ms, status/error footer.
- **`web/scripts/browser-check.mjs`:** headless Chrome over CDP (no new deps). In dev, `__roofray` (store) and `__roofrayMap` are on `globalThis` for these checks; `web/scripts/steps-day.json` is an example scenario.

### Measured / verified in the browser (headless Chrome, SwiftShader, demo area)

| Check                                    | Result                                                             |
| ---------------------------------------- | ------------------------------------------------------------------ |
| Day mode 21 Mar, max speed               | 145 frames, total **12.08 h** (= node checkpoint 4), no errors     |
| Year mode 07:00, pause at 31 then resume | **365 frames, total 365 days** (no double count)                   |
| 21 Mar 09:00 frame                       | alt 39.2°, az 110.7°, 55 ground + 250 roof shadow pieces, 41 ms    |
| 21 Dec 15:00                             | shadows point NE (sun az 227°) in 2D; roof shadows visible in 3D   |
| pytest / vitest / tsc / `vite build`     | **71** / **61 passed, 1 skipped (bench)** / clean / OK (2.3 MB JS) |

### Code review fixes (standards + spec, same checkpoint)

- `Player.load()` during an in-flight frame let the old loop overwrite `next = 0`, so the new schedule skipped its first frames. The loop now checks that its schedule is still current before advancing (test fails without the fix).
- Scrub frames carry the manifest they were computed for; a late frame from the previous area is dropped.
- `useTileImages` reports tile-URL failures to the status footer.
- Live legend labels come from `hoursFor` (the mode/time the accumulation was built with), not the current controls: switching mode after a run no longer mislabels hours as days.
- 2D roof shadows are flat (z dropped): under perspective, z = h_B shifted them off the outlines.
- `dhakaParts` (UTC → Dhaka) moved to `solarPosition.ts`, tested across the UTC date line; `DAY_STEP_MIN` used by the slider and the default time; panel width has one source (`Panel.tsx` `PANEL_OFFSET_PX`); `dataSource` lives in `data/instance.ts`; one `shadowLayer()` builder; wall `material` commented as tint only (rule 1).
- Tile bounds parity fixture `web/src/__fixtures__/tiles.json` (23 tiles over the pilot areas, from `roofray.web_fixtures` `tile_samples`), 1e-12°.
- `browser-check.mjs`: every CDP call rejects on socket close/error, Chrome exit or a 60 s timeout, and the run exits 1.
- Not changed: `Panel` subscribes to the whole store (it shows per-frame values anyway); store/effects/React components still have no unit tests (covered by the browser scenario); year-mode play always runs day 1 → 365 (spec).
- After the fixes: vitest **65 passed**, 1 skipped; browser re-check day 145 frames / 12.08 h, year 365 / 365, legend correct after a mode switch.

### Not done yet (resume here — Day 5)

1. **Roof analysis:** building click → `dataSource.chunk(area, id)` → roof cell heatmap layer, usable area, shading loss, max panels (`roof/`).
2. **TS energy model** (Perez, IAM, Faiman, losses) with the < 0.5 % parity fixture (`energy/`, in a worker).
3. Layout engine + presets, panel catalogue (PLAN Day 5).
4. Small UI follow-ups: the panel scrolls at ≤ 820 px window height; the JS bundle is 2.3 MB (code-split deck/maplibre later); progress shows one frame fewer than counted right after a pause (the in-flight frame counts but isn't drawn, on purpose, so a late frame can't undo a scrub).
5. 1,964 → 1,965 patch count on the new machine: still not investigated.

### Open / blocked

Unchanged: Earth Engine auth (user action), tippecanoe/GDAL (sudo, not blocking), area bboxes, `fuse.default_floors` TO_VERIFY, PVGIS DNI review, CUDA toolkit (GPU backend deferred).

## Checkpoint 7 — 2026-12-09 (Day 5, partial: energy model + parity, UTM, roof + layout engine; no UI yet)

### Done

- **Python reference energy model** `roofray/irradiance/energy.py`: `SunInputs.from_blocks` (exactly the `sun.bin` the browser reads), `panel_cells` (v̄ per patch, s̄), `system_energy` (per-sub-sample POA → Faiman → PVWatts DC → losses/bifacial → inverter clip, Dhaka-local months), `loss_factor`, `inverter_ac_w`. `poa.py` refactored: `poa_components()` (S, D, G per sub-sample) shared by `sky_weights` and the energy model. Spec: SHADE_ENGINE §7 "Exact definition". Tests: `tests/test_energy.py` (hand-computed sub-samples, losses, clipping, shading, month boundary at UTC+6).
- **TS energy model** `web/src/energy/`: `perez.ts` (line-by-line pvlib 0.16 Perez incl. its zeroing rules, AOI, Kasten-Young, ASHRAE IAM), `model.ts` (`sunInputs`, `orientation`, `panelCells` from packed bits, `panelDc`, `systemEnergy`, `lossFactor`, `inverterAcW`). **Parity: worst annual error 2e-16** on 8 real-cell cases (spec < 0.5 %). Bench (`BENCH=1`, `model.bench.test.ts`): orientation 4 ms + 100 panels 13 ms, so a worker is optional for single layouts.
- **UTM in TS** `web/src/geo/utm.ts` (Krüger n⁶, Karney 2011): vs pyproj, forward 2.5e-6 mm, inverse < 1e-9°.
- **Manifest `utm_epsg`** (schema `web_export.md` first), ENGINE_VERSION **0.3.3**, demo rebuilt.
- **Roof** `web/src/roof/roof.ts`: `roofFromChunk` (cells, footprint, usable → local true-north frame), `cellCornersLonLat` (display squares), `roofStats` (roof/usable area, mean kWh/m², shading loss mean/p90).
- **Layout** `web/src/roof/layout.ts`: `rowPitch`, `rectInPolygon` (centre + Liang–Barsky edge test), `candidateGrid` (4×4 offsets), `cellsUnderSlots` (bucket index), `candidates` (per-slot POA, shading loss, DC, est. AC), `applyPreset` max / roi / match. FINANCE_MODEL §2 "Implementation" paragraph. Tests `layout.test.ts`: pitch by hand, notch case, exact 95-slot rectangle, rotated L no-overlap, brute-force cell lookup, presets on a half-shaded roof, real demo chunk vs pyproj and panel POA = mean cell heatmap (< 1e-4).
- **New assumptions:** `layout.panel_gap`, `layout.pitch_date`, `layout.pitch_hours`, `layout.offset_steps`.

**Code-review fixes (same checkpoint, second commit):**

- Bifacial: the spec now says explicitly that the front side keeps the ground term and the rear side is the gain factor (§6/§7 agreed; the code was already doing this).
- Chunk `footprint_utm` / `usable_utm` are MultiPolygon coordinates with holes (schema `binary_container.md` first, ENGINE_VERSION **0.3.4**); `rectInRings` works on any set of rings under even-odd (holes, parts, even self-intersecting rings), so `layout.min_cells_per_m2` was removed.
- `pitchSuns(lat, lon, year)` reads `layout.pitch_date`/`pitch_hours` (21 Dec 2023, Dhaka: 26.3°/134.6° and 25.1°/226.7° → PERC at 22° pitch 3.36 m).
- Tests added: the ROI cutoff at exactly the limit, holes/parts/bow-tie, bucket index vs brute force on integer-aligned cells at 3 azimuths, pitch suns. ROI test reads the assumption instead of 0.15.
- Losses: every `losses.*` key (LID only for `lid`), in sorted order, in both implementations (no hand-kept list). `systemFromDc` inlined, a library `assert` removed, `Rect` type, a shared cell-corner helper, `polygonArea` reused, clearer names.
- Not changed: `cellCornersLonLat` / `roofStats` (used by the UI next); degradation stays in the finance model (Day 6).
- After the fixes: pytest **78 passed**, vitest **95 passed**, 2 skipped, tsc clean.
- **Fixtures** (`uv run python -m roofray.web_fixtures`, now needs `just pipeline demo` first): `energy.json` + `energy_sun.bin` (620 KB), `chunk_sample.bin/json`, `utm.json`.

| Check                | Result                                                         |
| -------------------- | -------------------------------------------------------------- |
| pytest               | **77 passed**                                                  |
| vitest / tsc         | **91 passed**, 2 skipped (benches) / clean                     |
| Demo unshaded system | 1,478 kWh/kWp/yr (22°/180°, PERC, PVGIS-ERA5 TMY, 11 % losses) |
| Demo roof 98cd…      | 389 cells, 68 PERC slots, pitch 3.25 m (test suns, not 21 Dec) |

### Not done yet (resume here — Day 5 continued)

1. **Roof worker + protocol** (`roof/roof.worker.ts`, client with the ShadowClient failure path): load sun.bin once per area, chunk per building, `pitchSuns` at the area centroid (year of `sun.bin`), candidates for all 4 panel types, presets.
2. **Store/UI:** building click → select (`selectedBuilding`), roof cell heatmap layer (`cellCornersLonLat`, z = roof height in 3D), usable outline, panel rectangles coloured by shading loss, roof panel in `Panel.tsx` (area, usable, shading loss, max panels, kWp, kWh/yr, specific yield, monthly), preset buttons + target kWh input, tilt slider.
3. **Catalogue switcher + "next best":** rank by annual kWh (Match preset: by fewest kWp) until IRR exists (Day 6); say so in the UI.
4. Python `layout_ref` is still empty (the energy model is the parity-tested part; the layout is TS-only, tested in vitest).
5. Carried over: panel scroll at ≤ 820 px, 2.3 MB bundle, 1,964 → 1,965 patches.

### Open / blocked

Unchanged from checkpoint 6.

## Checkpoint 8 — 2026-12-09 (Day 5 done: roof analysis + layout + catalogue in the app, browser-checked)

### Done

- **Review fixes for checkpoint 7** (commit `e02bb71`): see Checkpoint 7 "Code-review fixes" above.
- **`worker/rpc.ts`:** generic `RpcClient` (request ids, `error` replies reject, worker failure/terminate rejects every pending and later call) + `serve()` for the worker side. `ShadowClient` and `shadow.worker.ts` now use it (protocol tests unchanged and green).
- **`roof/analysis.ts` `RoofAnalyzer`:** per area (sun.bin, centroid, `utm_epsg`, catalogue). `analyze(chunk, params)` → cells (lon/lat corners + kWh + loss), usable rings, stats, pitch, one `PanelOption` per panel type for the preset, and the shown type's candidate panels (chosen flag, shading loss). Caches orientations per (tilt, az) and candidate sets per (building, tilt, az, type). `panelId: "auto"` = top of `rankOptions` (annual kWh; Match: target met, then smallest kWp; types with no panel last).
- **`roof/roof.worker.ts` + `roof/protocol.ts` (`RoofClient`):** fetches manifest + sun.bin once per area and chunks (FIFO cache of 16), transfers the cell arrays.
- **State:** `selected`, `roofParams` (tilt/azimuth from assumptions, preset `roi`, `panelId` `auto`, target null), `roof`, `roofBusy`; `useRoofController` coalesces requests (latest wins) and drops results whose area/building is no longer selected. An area switch clears the selection.
- **Map:** click an in-area building to select it (blue outline); roof cell heatmap at roof height (3D) on the manifest ramp; usable outline; panels coloured by shading loss (`shading_loss` ramp in `shared/colormaps.json`, domain [0, 2 × Best ROI limit]); unchosen candidates faint; panel tooltip.
- **UI `ui/RoofPanel.tsx`:** roof stats (height, roof/usable area, yield, shading loss, max panels, pitch), tilt 0–40° and azimuth 90–270° sliders, preset buttons + target kWh (typing a target switches to Match), panel type select (with each type's kWh) + "Next best →", result (kWh/yr, panels, kWp, inverter, specific yield, panel shading loss, unmet target warning), monthly bars, loss legend.
- **Browser scenario** `web/scripts/steps-roof.json` (`node web/scripts/browser-check.mjs "http://localhost:5199/?area=demo" <out> web/scripts/steps-roof.json` with the dev server on 5199).

### Code-review fixes on checkpoint 8

- **Roof heatmap and stats follow the tilt/azimuth sliders** (before, they stayed at the pipeline's 22°/180° while the panels moved, so the two shading-loss numbers disagreed). `annualTerms` + `cellPoa` (SHADE_ENGINE §10) reproduce the pipeline's per-cell kWh/m² to 7.5e-8 and loss to 3e-8 at the default orientation.
- **Tests that were missing:** Best ROI cutoff (a panel exactly at the limit kept, 1e-9 above dropped); `RpcClient` + `serve`; `LatestWins` (coalescing, errors, clear); `RoofService` (per-area load once, chunk FIFO, failed loads retried, missing `utm_epsg`); `RoofClient` message shape and `isCurrent`. The commit message of `e02bb71` had claimed the cutoff test (LESSONS).
- **Refactors:** the worker's state moved into `roof/service.ts` (the worker is now a thin `serve`); the controller's coalescing into `state/latest.ts`; `RoofQuery` bundles area + building + params; one shading-loss colour domain (`ui/colormap.ts`); `roofLayers()` and one polygon-offset helper in `MapView`; one ring-edge walk in `layout.ts`; `gapSuns` instead of `pitchSunList`; the never-hit `rejectedNoCells` counter removed; slider ranges from `panel.tilt_range` / `panel.azimuth_range`; the Python loss test derives its keys; `web/dist/` ignored.
- **Docs:** Match ranking rule (FINANCE_MODEL §1), Day 6 items pulled into Day 5 (PLAN).
- **Checked:** vitest 115 passed (2 skipped), pytest 78, tsc and `vite build` clean. Headless Chrome on roof 98cd…: every number as in the table below (113 → 114 ms); tilt 22° → 10° now moves the roof yield 1,721 → 1,640 kWh/m² and the heatmap with it; layer order unchanged (cells, roof shadows, panels).
- `"losses.lid_poly"` stays named in both `energy.py` and `model.ts` on purpose: it is the one exception to the prefix rule, mirrored for parity, and the parity fixture has LID cases.

### Measured / verified (headless Chrome, demo area)

| Check                                | Result                                                                                     |
| ------------------------------------ | ------------------------------------------------------------------------------------------ |
| Roof 98cd… (389 m², 6.8 % loss), ROI | auto → Bifacial TOPCon, 66 panels, 38.3 kWp, 56,034 kWh/yr, 1,464 kWh/kWp; analysis 113 ms |
| All types (max)                      | poly 90 / PERC 65 / TOPCon 66 / bifacial 66 panels; 40.5 / 48.9 / 53.4 / 56.0 MWh          |
| Match 6,000 kWh                      | bifacial 7 panels 4.06 kWp 6,095 kWh (met); Next best → PERC 8 panels 6,163 kWh            |
| Tilt 10°                             | pitch 3.36 → 2.82 m, max panels 107 / 77 / 77 / 77                                         |
| Roof 5f1f… (50 % loss), Best ROI     | 0 panels for every type → "no panel fits below the shading-loss limit"                     |
| Cached preset change (node)          | 38 ms (all 4 types)                                                                        |
| pytest / vitest / tsc / `vite build` | 78 / **101 passed**, 2 skipped / clean / OK (both workers bundled; main JS 2.3 MB)         |
| Console                              | no errors (only the known luma.gl uniform-block debug lines and a favicon 404)             |

### Not done yet (resume here — Day 6)

1. **Finance engine + dashboard** (FINANCE_MODEL §3–8): first source the `TO_VERIFY` values (tariff slabs, net metering, costs, panel prices, discount rate, emission factor, load profile, FX). Then "next best" ranks by IRR (`rankOptions`).
2. kWh input (annual or 12 monthly) — today only the annual Match target exists; the monthly chart exists (CSS bars).
3. **Edit mode** (snap to candidate slots, add/delete/drag, per-panel loss colour, live recompute, undo/redo, reset). The analyzer's candidate sets are the snap grid; it needs an "evaluate these slot indices" request.
4. Degradation per panel type (finance model).
5. Carried over: panel scroll at ≤ 820 px (the roof card makes the panel longer; consider collapsing the simulator while a roof is open), 2.3 MB bundle, 1,964 → 1,965 patches, Python `layout_ref` still empty (layout is TS-only, tested in vitest).

### Open / blocked

Unchanged: Earth Engine auth, tippecanoe/GDAL, area bboxes, `fuse.default_floors`, PVGIS DNI review, CUDA. New for Day 6: every finance input in `assumptions.json` is still `null` (TO_VERIFY), so the finance code will fail loudly until they are sourced.
