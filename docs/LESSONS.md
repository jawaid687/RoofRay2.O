# RoofRay — Mistakes log (read before writing code or tests)

Every mistake that cost a re-run goes here: what went wrong, why, and the rule that prevents it.
Newest last. Keep entries short.

## Working rule

- **Write a file → test it immediately** (a unit test, or at least a run on synthetic data) before moving on. Don't stack untested files.
- Check the actual numbers, not only pass/fail: print the magnitudes once and compare them with physics (closure, ratios).

## Log

### 2026-12-07 — Test bbox straddled two z15 tiles

- **What:** `test_stages.py` used bbox 90.374–90.376 / 23.744–23.746, which crosses the z15 boundary at lat 23.74513 (tiles `15_24610_14157` / `14158`). The test expected one tile, so it failed.
- **Rule:** before choosing a synthetic bbox, print `tiles.tile_bounds_lonlat(15, x, y)` and keep the bbox _and all synthetic buildings_ inside one tile.

### 2026-12-07 — "Reference" building was inside the occluder's shadow

- **What:** the lone 9 m house (the unshaded reference) sat 50 m east of a 60 m tower, so the tower shaded it in the afternoon below about 50° altitude. It was lit for only 0.91 of the patches, worse than the "shaded" house.
- **Rule:** an unshaded reference must sit farther than `h_occluder / tan(10°)` (about 5.7·h) from any taller building, or in a direction where the sun never stands.

### 2026-12-07 — Mixing pandas Series of different length/index in pvlib calls

- **What:** passing `pd.Series` (8760, hour index) and `pd.DatetimeIndex`-derived Series into `pvlib.irradiance.perez` broadcast against a 17,520-long series → `ValueError: operands could not be broadcast`.
- **Rule:** convert everything to `np.ndarray` (`.to_numpy()`, `np.asarray`) before calling pvlib in engine/test code. Handle `nan` airmass with `np.nan_to_num` on the components.

### 2026-12-07 — Stage read files it didn't declare in `_inputs()` (found by code review)

- **What:** `stage_export` read `height/<tile>/meta.json` and `raw/tmy_meta.json`, but neither was in `_inputs("export")`, so a change to them alone left export cached and stale.
- **Rule:** when writing a stage, grep its body for every `DATA /` path it opens and make sure each one is in `_inputs()`. Regression test: `test_export_reruns_when_only_height_meta_changes`.

### 2026-12-07 — Morphological opening deleted a strip of exactly the minimum width

- **What:** the sliver filter `buffer(-w/2).buffer(+w/2)` erodes a strip exactly `w` wide to zero width, so a strip the spec keeps ("discard < 2 m") was dropped.
- **Rule:** at threshold boundaries, test the exact-threshold case. Erode by `w/2 − 1 mm`.

### 2026-12-07 — Spec and implementation disagreed on documented inputs (airmass, SVF_β)

- **What:** `sun.bin` documented `airmass` as a Perez input at the hour-mean sun, but the Python model used per-sub-sample airmass. The spec also said `E_iso × SVF_β`, while the code (correctly) used `× SVF_h` because pvlib's `E_iso` already contains `(1+cos β)/2`. A TS port that followed the spec would have broken the 0.5 % parity test.
- **Rule:** when the implementation refines a formula, update the spec text itself (schema first, CLAUDE.md rule 3), not just an appended note.

### 2026-12-07 — Undeclared stage input, again (shade read buildings.parquet)

- **What:** the same mistake as the export entry: `stage_shade` read `fuse/buildings.parquet` (for `in_area`/`tile_key`) but `_inputs("shade")` didn't list it. A per-stage habit wasn't enough.
- **Rule:** after adding or editing any stage, run `grep -n 'DATA /' pipeline/roofray/stages.py` and check every path in that stage's body against `_inputs()`. Each stage that reads another stage's output gets a "re-runs when only X changes" test.

### 2026-12-07 — Logic changed without an ENGINE_VERSION bump

- **What:** the sliver rule and the ground-raster masking changed outputs with identical inputs, so cached stages would have served old results.
- **Rule:** any commit that changes what a stage computes for the same inputs bumps `ENGINE_VERSION` in the same commit.

### 2026-12-07 — Spec acceptance silently weakened in a test

- **What:** SHADE_ENGINE §3 said "per cell < 1 %". The test asserted only total and p95 (max was 6.3 %), and PROGRESS reported only p95.
- **Rule:** if a test can't meet the spec's criterion as written, change the spec text with the measured reason in the same commit. Never weaken it only in the test.

### 2026-12-07 — Sun azimuth (true north) used directly on the UTM grid

- **What:** the sweep used SPA azimuth as a grid direction. In UTM 46N at Dhaka (2.6° west of the central meridian), grid north is rotated ~1.06° from true north, so every shadow was rotated ~1° (≈ 3 m at the tip of a 165 m shadow). The unit tests passed because they used synthetic grids with no CRS.
- **Rule:** whenever an angle crosses from a geographic frame (true north) to a projected grid, apply the meridian convergence. Tests: `test_grid_convergence_rotates_shadow`. ENGINE_VERSION 0.3.0.

### 2026-12-07 — pandas 3 `asi8` is microseconds: sun table hours read back as 1970

- **What:** `stage_solar` saved `sun.hours.asi8` and `load_sun` rebuilt it with `pd.DatetimeIndex(int, tz=UTC)`, which assumes ns. pandas 3 indexes are `datetime64[us]`, so every hour became 20 Jan 1970: monthly totals all landed in January, `dni_extra` was constant and `sun.bin` said 1970. Annual totals looked fine, and the unit tests built `SunTable` in memory, so nothing failed. Found while writing the web fixture (same `asi8 // 1e6` mistake).
- **Rule:** never serialise datetimes via `asi8`/`int64` without an explicit unit: use `.as_unit("s").asi8` + `pd.to_datetime(x, unit="s", utc=True)`. Tests must cover the **disk round trip** of every intermediate (`test_pipeline_stages_end_to_end` now checks the year, per-month energy and `dni_extra` range).

### 2026-12-07 — Azimuth tolerance tested where azimuth is ill-conditioned

- **What:** the first TS solar test compared raw azimuth to 0.05° for "altitude > 5°"; near the zenith a 0.007° position error is 0.28° of azimuth. The spec criterion (position within 0.05°) was met everywhere.
- **Rule:** compare directions by angular separation; compare azimuth alone only where sin z is not small.

### 2026-12-07 — Unanchored `data/` in .gitignore hid `web/src/data/`

- **What:** `.gitignore` had `data/`, which matches any directory named `data`, so the TS container reader was silently left out of the checkpoint commit.
- **Rule:** anchor root-only ignores (`/data/`), and check `git status` for every new source dir before committing.

### 2026-12-07 — Code review: spec condition dropped, output change without version bump, unsourced constants

- **What:** (1) the browser shadow cap (`MAX_SHADOW_M`) applied at every altitude, but §8 says "for α < 2°"; the test only checked 0.5°, so 500+ m shadows at 3–8° were silently truncated. (2) The export output changed (all-extent GeoJSON, PNGs) without an ENGINE_VERSION bump. (3) `stage_export` wrote `index.json` from other areas' manifests (undeclared inputs). (4) Weather fallback values and refraction constants were hard-coded instead of being in `assumptions.json`. (5) TS rounding used `Math.round` where numpy rounds half to even, and value 50 of [0, 100] hits exactly .5.
- **Rule:** when a spec rule has a condition ("for α < 2°"), test both sides of it. Aggregates over several areas run outside cached stages. TS ports of numeric code need a parity fixture including tie and boundary values.

### 2026-12-09 — Geometry library chosen on toy tests, crashed on a real city

- **What:** `polygon-clipping` passed every unit test (2–3 axis-aligned boxes) but threw "Unable to find segment … in SweepLine tree" on the demo city at alt 25°/az 135°: a float-robustness bug that would have crashed the shadow worker in the browser. Found only by the Day 4 benchmark. Replaced by Clipper2 (`clipper2-ts`, integer 1 mm grid).
- **Rule:** before building on a numeric/geometry library, run it on realistic dense input (the demo city, or a seeded random city in a committed test), not only hand-made shapes. `geometry.test.ts` "robustness on a dense random city" stays as the guard.

### 2026-12-09 — Clipper2 `rectClip` lost area on unions with holes

- **What:** clipping the ground shadow to the area box with `rectClip` returned 2 m² less (of 100k m²) than the sum of four quadrant clips at alt 25°, where shadows merge into large polygons with holes. Swapped for a general `Intersection` with the box; the mismatch dropped to mm².
- **Rule:** test clipping code with an **additive invariant** (a partition of the clip box must sum to the whole), not only single-shape areas. A library's fast path is not trusted until that invariant passes.

### 2026-12-09 — Switching to an integer grid without restating the precision

- **What:** the 1 mm grid made 3 tests fail at their 1e-6 m tolerance. Right fix: state the precision (vertices ±0.5 mm, area ±0.5 mm × perimeter) in SHADE_ENGINE §8 and set test tolerances to it with a comment, in the same change.
- **Rule:** when a numeric representation changes, write its precision into the spec first, then derive test tolerances from that text, never just loosen numbers until green.

### 2026-12-09 — lon/lat round trip added a sliver raster column

- **What:** the sun-hours grid used `ceil((x1 − x0)/cell)`; after `toLonLat → toLocal` an edge sat at 100.0000000001 m, giving 201 columns instead of 200.
- **Rule:** any `ceil`/`floor` on a coordinate that went through a float conversion gets an explicit epsilon (`EDGE_EPS`), and a test with an integer-aligned extent that went through the round trip.

### 2026-12-09 — Benchmark measured a different workload than production (found by code review)

- **What:** the Day 4 bench called `ShadowScene` directly for the 612 `in_area` roofs, while `ShadowEngine` shades 641 bbox-overlapping roofs, and the demo city is 100 % convex, so the concave path was never timed. Benchmarked through the engine, low sun took 136 ms (convex) and **1.9 s** (L-shaped city) per frame, against a 150 ms budget. Fixed with convex pieces + an exact occluder test (36 ms / 96 ms).
- **Rule:** benchmark through the same entry point production uses, report medians of several uncached runs, and include a variant of the input that exercises every code path (here: concave footprints). Claim budgets only from that run.

### 2026-12-09 — Unstated geometric preconditions (even-odd fill, footprint holes)

- **What:** the sun-hours rasteriser used even-odd over all rings and the spec text said "ground and roof shadows are disjoint", which silently assumed footprints never overlap; overlapping footprints (common in OSM) would have shown shaded overlaps as lit. The engine also read only `coordinates[0]`, dropping courtyards. The demo had neither case, so every test passed.
- **Rule:** when an algorithm relies on a property of the input (disjoint, convex, hole-free, sorted), either remove the reliance (nonzero union, holes supported) or assert it, and add a test input that violates it. Synthetic data must include overlaps, holes and concave shapes.

### 2026-12-09 — Promise wrapper with no failure path

- **What:** `ShadowClient` resolved calls only on `onmessage`; a worker that failed to load or crashed left every awaited frame pending forever, which would freeze the planned playback loop.
- **Rule:** every request/response wrapper (worker, fetch, socket) rejects all pending calls on the channel's error/close events and refuses later calls; test it with a fake channel.

### 2026-12-09 — Library major versions not checked against each other (MapLibre 6 × deck.gl 9.4)

- **What:** the scaffold pinned MapLibre GL 6 and deck.gl 9.4. deck's **interleaved** `MapboxOverlay` reads MapLibre's private `map.transform`, which v6 removed: every frame threw in `getViewport` and no deck layer drew. MapLibre 6 also locates its worker next to its own module URL, which Vite's dep pre-bundling moves ("Worker failed to load"). Typecheck and unit tests were green; only the browser showed it.
- **Rule:** when two libraries integrate through private internals (map ↔ overlay), check the pairing in a real browser the day the dependency is added. Fixes in place: overlaid mode (public getters only) and `setWorkerUrl(…maplibre-gl-worker.mjs?url)`. Headless check: Chrome + the CDP script (PROGRESS checkpoint 6).

### 2026-12-09 — 5 cm lift was not enough to draw roof shadows over the roof

- **What:** roof shadow polygons at `h + 0.05 m` lost the depth test against the extruded roof top at city zoom and were invisible in 3D (2D looked fine). Fixed with deck's `getPolygonOffset` pulled further toward the camera, keeping the 5 cm lift.
- **Rule:** coplanar overlays in 3D need a depth offset, not a small world-space lift; verify them with a 3D screenshot at the zoom people use.

### 2026-12-09 — Reset raced with an in-flight async continuation (found by code review)

- **What:** `Player.load()` reset the position to 0, but the loop awaiting the previous frame then wrote `next = i + 1` over it, so the next schedule started part-way and skipped frames. The same shape existed in the scrub loop (a late frame from the old area after an area switch). The tests never reset mid-frame.
- **Rule:** any state an `await` continuation writes must be re-validated after the await (same schedule / same area / same generation) before writing. Test resets and switches while a call is in flight, using a fake with a manual gate.

### 2026-12-09 — Parity test read a nested fixture array as flat

- **What:** the energy fixture stored each panel's bits as `[cell][word]` (`ndarray.tolist()` of a 2-D array); the test did `Uint32Array.from(vis)`, which turned every row into 0 (NaN → 0), so all 8 parity cases failed by 40–80 %. The model was right; the test input was wrong.
- **Rule:** when a fixture carries an n-D array, write its shape in the TS interface type (`number[][]`, with a comment naming the axes) and flatten it explicitly. A parity test failing by tens of percent in every case points to the input decoding before the model.

### 2026-12-09 — Spec sections contradicted each other; parity hid it (found by code review)

- **What:** SHADE_ENGINE §6 said bifacial panels use the rear gain "instead" of the ground term, while the new §7 definition, the Python reference and the TS port all added the ground term **and** the gain. Python ↔ TS parity was 2e-16 because both sides shared the reading. Resolved by making the spec explicit (front side: ground term for every panel; rear side: gain factor only).
- **Rule:** parity proves the two implementations agree, not that they match the spec. When writing an "exact definition", re-read every earlier section that mentions the same quantity and make them agree in the same commit.

### 2026-12-09 — Export kept only the largest part of a polygon (found by code review)

- **What:** `_ring` exported the exterior of the largest part, so multi-part usable areas (split by the sliver rule) lost parts, and courtyards vanished. A workaround rule (`min_cells_per_m2`) was added in the browser instead of fixing the export.
- **Rule:** export geometry losslessly (MultiPolygon with holes); fix data loss at the source rather than adding compensating heuristics downstream.

### 2026-12-09 — Assumption added and documented but never read (found by code review)

- **What:** `layout.pitch_date` / `layout.pitch_hours` were added and FINANCE_MODEL said the pitch suns came from them, but the code took suns from callers and tests passed hand-made ones, so the reported pitch (3.25 m) wasn't the spec's (3.36 m).
- **Rule:** every new assumption key gets a reader and a test that goes through that reader in the same commit (`grep` the key in code before committing).

### 2026-12-09 — Commit message claimed a test that was never written (found by code review)

- **What:** the review-fix commit `e02bb71` and its summary listed "Best ROI exact-threshold tests", but the only Best ROI test checked `≤ 0.15` with a typed-in number; nothing placed a panel at or just above the limit. The claim was written from the plan of the fix, not from the diff.
- **Rule:** before writing a commit message or a report, list each claimed test by name from the diff (`git diff --cached -- '*test*'`), and drop any claim that has no matching test.
