# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## RoofRay

Rooftop solar potential + physically-computed shade platform for Bangladesh (Dhaka pilot: Dhanmondi, Mirpur, Gulshan, Uttara). Hackathon project, 7-day build. Primary user: building owners.

Read before working (start with `docs/PROGRESS.md` — current checkpoint and next steps — then `docs/LESSONS.md` — past mistakes and the rules that prevent them):

- `docs/PLAN.md` — scope, 7-day checklist, backlog (what is in / out)
- `docs/ARCHITECTURE.md` — system shape, data flow, static → dynamic path
- `docs/SHADE_ENGINE.md` — the math. Source of truth for all solar/shade/irradiance formulas
- `docs/DATA_PIPELINE.md` — sources, fusion, artifact formats
- `docs/FINANCE_MODEL.md` — economics, CO₂, `assumptions.json`
- `docs/ML_ROADMAP.md` — next phase (drone → 2.5D). Not part of the 7-day build

## Non-negotiable rules

1. **Shade is computed, never rendered.** Every shadow/irradiance number comes from geometry + solar position math (SPA/NOAA). The 2D/3D views only display computed results. Never use renderer shadow maps (Three.js/deck.gl lighting shadows) as a data source.
2. **The height tile is the only geometry input to the engine** (`shared/schemas/height_tile.md`). LOD1 prisms today; drone DSM / ML output later. Never let the engine read building polygons directly for shading.
3. **`shared/` schemas are the contract** between pipeline and web. Change the schema first, then both sides.
4. **Every economic/physical assumption lives in `shared/assumptions.json`** with `value`, `unit`, `source`, `retrieved`. No magic numbers in code.
5. **Efficiency first.** Vectorize (numpy), JIT hot loops (numba), GPU where it pays (numba-cuda), Web Workers + typed arrays in the browser. Measure before/after for engine changes.

## Conventions

- Units: SI. Heights m, irradiance W/m², energy kWh, money BDT.
- CRS: **EPSG:32646 (UTM 46N), 1 m grid** for all pipeline computation. **EPSG:4326** for web I/O. Web map in Web Mercator. Exception: the browser's live shadows and sun-hours grid use a local true-north ENU frame at the area centroid (`LocalFrame`, SHADE_ENGINE §8), so they map 1:1 onto lon/lat; they are display only.
- Angles: degrees in APIs/files, radians inside math. **Azimuth: clockwise from true north (180° = south)**. Altitude = 90° − zenith.
- Time: store UTC. Display in `Asia/Dhaka` (UTC+6, no DST).
- Tile key: Web Mercator **z15 x/y**. A building belongs to the tile containing its centroid. Compute grid = tile bounds in UTM + 300 m buffer.

## Layout

```
pipeline/   Python 3.12 (uv). Package `roofray`: sources, height, solar, shade, irradiance, layout_ref, export
web/        React + TypeScript + Vite + MapLibre GL + deck.gl (pnpm)
shared/     schemas/ (artifact formats), assumptions.json, panels.json
docs/       design docs
data/       gitignored: raw downloads, intermediates, cache
```

## Commands (justfile)

```
just setup                 # uv sync (pipeline) + pnpm install (web)
just pipeline <area>       # full pipeline for one area (dhanmondi|mirpur|gulshan|uttara)
just pipeline-all
just stage <stage> <area>  # run one stage (ingest|fuse|height|solar|shade|irradiance|export)
just dev                   # web dev server against local data
just test                  # pytest + vitest (includes Python↔TS parity tests)
just build / just deploy   # Cloudflare Pages (app) + R2 (data; deploy not implemented yet)
just bench                 # shade engine benchmark (python -m roofray.bench)
```

Pre-commit hook (Husky, root `package.json`): Prettier on staged files (`.prettierignore` keeps `shared/assumptions.json`/`panels.json` hand-aligned), then the full pytest suite (~30 s). When `web/` exists, add its typecheck/test to `.husky/pre-commit`.

`just` loads `.env` from the repo root (e.g. `EE_PROJECT`) and puts `~/.local/bin` (uv, just, pnpm) on PATH.

Direct / narrower invocations (run from `pipeline/`):

```
uv run roofray run <area> --stage <stage> --force    # bypass the stage cache
uv run roofray -v run <area>                         # debug logging
uv run pytest tests/test_shade.py                    # one file
uv run pytest tests/test_shade.py -k shadow_length   # one test by name
uv sync --extra ee                                   # Earth Engine deps are an optional extra
```

`web/` is scaffolded (Vite 8 + React 19 + TS 7 + MapLibre + deck.gl, vitest). Dev server serves `data/export` at `/data` and `shared/` at `/shared` (`web/vite.config.ts`). Parity fixtures: `cd pipeline && uv run python -m roofray.web_fixtures` → `web/src/__fixtures__/` (committed). Without Earth Engine auth, use the synthetic area: `just pipeline demo`.

## Pipeline architecture (what spans files)

- **Stages** live in `roofray/stages.py` as `stage_<name>(area) -> dict`; `STAGES` is the ordered list (ingest → fuse → height → solar → shade → irradiance → export). `run_stage` dispatches by name, so a new stage needs a `stage_<name>` function, an entry in `STAGES`, and its input files in `_inputs()`.
- **Caching:** the cache key is sha256 over `ENGINE_VERSION` (`roofray/config.py`) + `shared/assumptions.json` + the area YAML + the stage's declared input files. Stored at `data/cache/<area>/<stage>.json` with the returned info dict. Bump `ENGINE_VERSION` when engine logic changes but inputs don't, or use `--force`.
- **Data layout:** each stage writes to `data/<stage>/<area>/…` (via `config.stage_dir`); raw downloads are in `data/raw/<area>/` (`polygons.parquet`, `height_2023.tif`, `tmy.parquet`). Height tiles are per z15 tile under `data/height/<area>/<tile_key>/`; solar output is `data/solar/<area>/sun.npz`; web artifacts land in `data/export/<area>/` (`sun.bin`, `chunks/{id}.bin`, `buildings.geojson`, `heatmap/`, `ground/`, `manifest.json`). Container format: `roofray/export/binary.py` ↔ `shared/schemas/binary_container.md`.
- **Areas:** `pipeline/configs/areas/<area>.yaml` → `config.Area` (bbox, UTM EPSG, tile zoom, buffer, `height_overrides`). `config.AREAS` lists the valid names.
- **Assumptions:** read every constant through `config.A("key")`; it raises if the key is missing or its value is still `null` (unsourced `TO_VERIFY` entries), so code that needs an unset value fails loudly instead of using a guess.
- **Shade engine:** `shade/sweep.py` holds the numba kernels (line sweep, bit packing, horizon/SVF); `shade/engine.py` orchestrates them and owns backend selection (`get_backend()`, CPU only today). Sun positions are binned into sky patches (`solar/sun.py`) and the engine sweeps per patch, not per timestep.
- **Irradiance:** `irradiance/poa.py` folds the TMY + Perez into per-(patch, month) weights once per area; per-cell energy is `bits @ W` (BLAS) + SVF·sky + ground. Exact model: `SHADE_ENGINE.md §6` (the TS port must match it).
- **Energy (reference for the browser):** `irradiance/energy.py` `system_energy` (POA per sub-sample → Faiman → PVWatts DC → `losses.*` → inverter) is what `web/src/energy/model.ts` must match (parity fixture `energy.json`, from `roofray.web_fixtures`, which needs `just pipeline demo` first).
- **Height input:** `height/tile.py` defines the `HeightSource` protocol (`LOD1Prisms` today) and the COG + meta.json tile format. Future DSM/ML sources plug in here, and the engine never sees polygons.

## Hardware (checked 2026-12-09; the machine changed since 2026-12-07)

Current dev/build machine:

- **CPU:** AMD Ryzen 7 7700, 8 cores / 16 threads → numba `prange` uses 16 threads.
- **RAM:** 14 GiB → stream tiles; never load a whole area's rasters at once.
- **GPU:** **NVIDIA GeForce RTX 4070 SUPER (12 GB)**, driver 620.73, **no CUDA toolkit installed** (numba-cuda can likely use pip CUDA wheels in the venv; not set up yet). Also an AMD Raphael iGPU.
- **Disk:** `/` is 196 GB with ~170 GB free. `data/` is gitignored and does not travel between machines: rebuild with `just pipeline demo` (~30 s).
- **OS:** Ubuntu 26.04.1 LTS, kernel 7.0.0-48.
- **Toolchain present:** Python 3 (system), Node 22.22.1, corepack, git.
- **Installed in `~/.local/bin`:** uv 0.13.13, just 1.59, pnpm 10.34.9 (corepack; pnpm 12 breaks under corepack).
- **Still missing:** tippecanoe, GDAL CLI (sudo/apt; not blocking), Earth Engine auth, CUDA.

Rules:

- The CPU fallback path must always work.
- Select the backend automatically; `ROOFRAY_BACKEND=gpu|cpu` overrides.
- The project pins **Python 3.12** via uv (geospatial/numba wheels), whatever the system Python is.

**GPU backend:** with an NVIDIA card, the planned numba-cuda path is viable again (the vendor-neutral wgpu question from the AMD machine is moot). Still deferred: CPU takes ~5 s for the demo tile.

## Testing expectations

- **Test every file right after writing it** (unit test or synthetic run) and sanity-check the printed numbers. Log any mistake that forced a rewrite in `docs/LESSONS.md`.

- Solar position: TS implementation within 0.05° of pvlib SPA.
- Shadow length: engine vs `h / tan(alt)` within 1 cell.
- **Energy parity**: TS energy model vs Python (pvlib) for the same cell/tilt within 0.5 % annual.
- Patch binning: binned vs unbinned annual beam on the reference tile: total < 1 %, per-cell p95 < 1 % (max < 10 %; shadow-edge cells, see `SHADE_ENGINE.md §3`).
