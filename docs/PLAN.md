# RoofRay — Plan

## Goal

Show a building owner in Dhaka the solar potential of their roof, a sensible panel layout, what it costs, what it generates, when it pays back, and how much CO₂ it avoids — with shadows that are **computed from geometry and solar position**, not rendered.

Hackathon project. Build window: **7 days**, implemented with Claude Code.

## Decisions (from design review)

| Topic          | Decision                                                                                                                |
| -------------- | ----------------------------------------------------------------------------------------------------------------------- |
| User           | Building owners (homeowners)                                                                                            |
| Areas          | Dhanmondi, Mirpur, Gulshan, Uttara (each ~1–3 km²)                                                                      |
| Footprints     | Google Open Buildings v3 polygons                                                                                       |
| Heights        | Google Open Buildings 2.5D Temporal, year 2023, median inside polygon                                                   |
| Geometry model | LOD1 flat-roof prisms, flat terrain (z = 0)                                                                             |
| Weather        | PVGIS TMY (hourly GHI/DNI/DHI/T/wind)                                                                                   |
| Shade engine   | Sky-patch shadow sweeps on 1 m height grid → per-cell visibility bitmask + SVF; analytic shadow polygons for live views |
| Energy         | Perez transposition, Faiman cell temp, PVWatts-style losses                                                             |
| Panels         | 4 generic types; south-facing, ~20–23° tilt, 1 m setback, winter-solstice row spacing                                   |
| Presets        | Max capacity, Best ROI, Match kWh                                                                                       |
| Input          | Annual / monthly kWh only (appliance & bill calculator later)                                                           |
| Finance        | 25-yr: payback, NPV, IRR, LCOE; net metering; CO₂ via grid emission factor                                              |
| Stack          | Python 3.12 (uv, numba/numba-cuda, pvlib) + React/TS/Vite/MapLibre/deck.gl                                              |
| Delivery       | Static first: Cloudflare Pages + R2; dynamic later via same `compute_tile`                                              |
| Language       | English now, Bangla later                                                                                               |

## 7-day build

Each day ends with something demoable. Acceptance criteria in brackets.

### Day 1 — Scaffold + data

- [ ] Monorepo scaffold, `justfile`, uv (py3.12), pnpm, pytest/vitest, `shared/` schemas stubbed
- [ ] Area configs (`pipeline/configs/areas/*.yaml`) with bboxes
- [ ] Ingest Open Buildings v3 polygons + 2.5D 2023 height raster for 4 areas (Earth Engine export) **[risk: EE access — check first hour]**
- [ ] Fuse → `buildings.parquet` (id, geom, height_m, height_conf, area) **[hand-check ~20 buildings' floor counts; record MAE]**
- [ ] PVGIS TMY fetched + cached per area

### Day 2 — Shade engine

- [ ] Height tile rasterization (1 m COG, UTM 46N, + building-id raster)
- [ ] Solar position table (15-min, full year) + sky-patch binning
- [ ] Shadow-sweep kernel (numba CPU + numba-cuda), visibility bitmasks for roof cells
- [ ] Horizon angles (32 dirs) → SVF
- [ ] **[shadow length test passes; binned vs unbinned < 1 %]**

### Day 3 — Irradiance + export

- [x] Per-roof-cell annual/monthly POA (horizontal + default tilt), shading-loss %
- [~] Export: per-building chunks ✅, area sun-table ✅, buildings GeoJSON ✅ → PMTiles needs tippecanoe; heatmap raster PMTiles pending
- [ ] `just pipeline-all` completes for all 4 areas **[timings logged]**

### Day 4 — Map + shade views

- [x] MapLibre + satellite basemap + deck.gl extruded buildings, 2D/3D toggle, area switcher
- [x] Area heatmap layer + legend
- [x] TS solar position (NOAA) **[within 0.05° of pvlib]**
- [x] Analytic shadow polygons (ground + onto lower roofs) in a Web Worker
- [x] Shadow slider (date + time), auto-simulator **day mode** and **year mode**, sun arc/compass, sun-hours accumulation layer

### Day 5 — Roof + layout

- [x] Building select → load chunk → roof cell heatmap, usable area, shading loss, max panels
- [x] TS energy model (Perez, IAM, Faiman, losses) **[parity with Python < 0.5 %]** (measured 2e-16)
- [x] Layout engine: setback polygon, row pitch, grid offset search, presets (Max / Best ROI / Match kWh)
- [x] Panel catalogue switcher + "next best" (ranked by annual kWh until IRR exists, Day 6)
- Pulled forward from Day 6 (needed to use the Day 5 presets): global tilt/azimuth sliders, the annual target for Match kWh, per-panel shading-loss colours, monthly CSS bars, and a "Best for this roof" panel default. Day 6 still owns the 12-monthly kWh input, the chart polish and edit mode.

### Day 6 — Finance + edit mode

- [ ] Finance engine + dashboard (kWp, kWh/yr, cost, payback, NPV, IRR, LCOE, CO₂) + Assumptions panel
- [ ] kWh input (annual or 12 monthly values) — annual Match target done on Day 5; 12 monthly values left
- [ ] Monthly generation chart — plain CSS bars done on Day 5
- [ ] Edit mode: snap, add/delete/drag, multi-select, global tilt/azimuth, per-panel shading color, live recompute, undo/redo, reset — global tilt/azimuth sliders and per-panel colours done on Day 5
- [ ] Verify Bangladesh tariff / net-metering / emission factor / prices; fill `assumptions.json` sources

### Day 7 — Polish + pitch

- [ ] Shareable URL state
- [ ] Address / place search
- [ ] Tree canopy layer (Meta/WRI 1 m) **if time** — else disclaimer
- [ ] Deploy (Pages + R2), demo script rehearsal, pitch deck incl. roadmap (dynamic, ML 2.5D, drone)

## Demo script (target 3 min)

1. Dhaka overview → area heatmap of rooftop yield across 4 areas.
2. Gulshan 3D → year-mode simulator: winter shadows of high-rises sweeping neighbours; sun-hours accumulation.
3. Click a Dhanmondi building shaded by a neighbour → roof cell heatmap → "Best ROI" avoids the shaded strip.
4. Enter 6,000 kWh/yr → "Match kWh" → dashboard: cost, payback, IRR, CO₂ in trees/car-km.
5. Edit mode: drag a panel into shade → watch its loss turn red and IRR drop.
6. Roadmap: same engine eats a drone DSM / ML height tile.

## Later backlog (not in the 7 days)

- ML model: drone imagery → 2.5D height tiles (`ML_ROADMAP.md`)
- Dynamic compute (FastAPI + workers + R2 cache, PostGIS, WebGPU)
- Appliance/bill calculator, battery sizing for load-shedding
- Engine validation vs PVGIS PVcalc (unshaded roof, < 3 %)
- PDF report export
- Bangla UI
- Terrain (Copernicus DEM) for Chattogram / Sylhet
- Rooftop obstructions (tanks, stair rooms) — comes free with drone DSM

## Risks

| Risk                                 | Mitigation                                                                   |
| ------------------------------------ | ---------------------------------------------------------------------------- |
| Earth Engine export access/latency   | Register EE project day 1 hour 1; export bboxes small; cache in `data/raw`   |
| 2.5D height error, esp. high-rises   | Report measured MAE honestly; dev-config height overrides for demo buildings |
| Trees unmodelled                     | Disclaimer in UI; canopy layer as stretch                                    |
| Python vs TS energy drift            | Parity test in CI from day 5                                                 |
| Tariff / net-metering facts outdated | Every value sourced + dated in `assumptions.json`; visible in UI             |
| Chunk size / bitmask volume          | Patch size configurable; lazy per-building loading                           |
