# RoofRay

Rooftop solar potential + physically-computed shade platform for Bangladesh (Dhaka pilot: Dhanmondi, Mirpur, Gulshan, Uttara). Hackathon project, 7-day build. Primary user: building owners.

Read before working (start with `docs/PROGRESS.md` — current checkpoint and next steps):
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
- CRS: **EPSG:32646 (UTM 46N), 1 m grid** for all computation. **EPSG:4326** for web I/O. Web map in Web Mercator.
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
just build / just deploy   # Cloudflare Pages (app) + R2 (data)
```

Pipeline stages are cached by input hash in `data/cache/`; re-runs skip unchanged stages.

## Hardware (checked 2026-12-07)

Current dev/build machine:
- **CPU:** AMD Ryzen 7 5700X, 8 cores / 16 threads, up to 4.67 GHz → numba `prange` uses 16 threads.
- **RAM:** 15 GiB + 4 GiB swap → stream tiles; never load a whole area's rasters at once.
- **GPU:** **AMD Radeon RX 6600 (Navi 23, RDNA2, 8 GB)**. Vulkan 1.4 via Mesa RADV works. **No CUDA, no ROCm installed.** The numba-cuda path in the docs does not run here (GPU backend: see open question below).
- **Disk:** `/` is 55 GB ext4 with **only ~9.3 GB free**. Keep `data/` lean and clean intermediates; heavy data can go on the unmounted 631 GB NTFS partition (`sda3`) if it gets mounted.
- **OS:** Ubuntu 26.04.1 LTS, kernel 7.0.0-44.
- **Toolchain present:** Python 3.14.4, Node 22.22.1, npm 9.2.0, git 2.53.
- **Missing (install on Day 1):** uv (it installs Python 3.12), pnpm, just, tippecanoe, GDAL CLI, earthengine-api.

Rules:
- The CPU fallback path must always work.
- Select the backend automatically; `ROOFRAY_BACKEND=gpu|cpu` overrides.
- Python 3.14 is the system Python, but the project pins **3.12** via uv (geospatial/numba wheels).

**Open:** the previously planned build machine had an **RTX 3060 Ti (CUDA)**. If this AMD machine is now the build machine, the GPU kernel backend needs a vendor-neutral choice (e.g. wgpu-py / WGSL compute on Vulkan) instead of numba-cuda.

## Testing expectations

- Solar position: TS implementation within 0.05° of pvlib SPA.
- Shadow length: engine vs `h / tan(alt)` within 1 cell.
- **Energy parity**: TS energy model vs Python (pvlib) for the same cell/tilt within 0.5 % annual.
- Patch binning: binned vs unbinned annual beam within 1 % on the reference tile.
