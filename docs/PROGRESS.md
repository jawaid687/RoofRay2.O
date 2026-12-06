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
| Check | Result |
|---|---|
| Shadow length vs `(h−ε)/tan α`, 45 alt/az combos + real-sun box | within 1 cell ✅ |
| Lateral error of nearest-cell lines | ≤ 1 cell (0.5 at occluder + 0.5 at receiver; the docs said 0.5) |
| Binned vs exact annual beam (synthetic city) | total **0.0005 %**, per-cell p95 0.57 % ✅ (< 1 %) |
| Full z15 tile benchmark (1736×1742 = 3.0 M cells, 1,964 patches, 16 threads) | **sweep 14.5 s** (0.41 G cell-steps/s) + **SVF 1.4 s**; 592 k roof cells; vis 147 MB raw |
| PVGIS TMY Dhanmondi | DB **PVGIS-ERA5** (2005–2023); GHI 1,658 kWh/m²/yr; DNI 1,785 (**looks high: ERA5 bias, review**); interval-start stamps confirmed by clear-sky correlation |
| pytest | 52 pass, 1 fail (see below) |

### Decisions taken (update other docs if kept)
- Solar intermediate is `data/solar/<area>/sun.npz`, not `sun_table.parquet` / `patches.parquet` as `DATA_PIPELINE.md` says.
- Shade outputs are computed only for roof cells of buildings with `in_area` and `tile_key == tile` (not the whole core window).
- Height raster ingest is at a 1 m UTM grid via `computePixels` in 1024² blocks over the union of tile grids.
- GPU backend is deferred: CPU takes about 15 s per tile, so the AMD/CUDA question doesn't block the 7-day build.

### Open / blocked
1. **Earth Engine auth (user action):** `cd pipeline && uv run earthengine authenticate`, then set `EE_PROJECT=<cloud project>` (in `.env` at the repo root, which `just` loads). After that, run `just stage ingest dhanmondi` and verify the dataset IDs and bands.
2. **Failing test** `tests/test_stages.py::test_pipeline_stages_end_to_end`: the test bbox (90.374–90.376, 23.744–23.746) straddles two z15 tiles (`15_24610_14157` / `14158`). The pipeline is correct; the test needs either a bbox inside one tile or to select the tile containing the buildings. Fix this first.
3. The area bboxes need refining from the map.
4. Install tippecanoe and GDAL CLI before Day 3 export (needs sudo/apt).

### Next steps (resume here)
1. Fix test #2 above, then run `just test` and confirm everything is green.
2. After EE auth: `just pipeline dhanmondi` through `shade`, then hand-check `data/fuse/dhanmondi/qa_floor_check.csv` (MAE → manifest).
3. **Day 3:** `irradiance/` (Perez components via pvlib, IAM, SVF scaling, per-cell annual/monthly POA at 22°/180° + horizontal, shading loss), then `export/` (binary container writer per `shared/schemas/binary_container.md`, sun.bin, chunks, manifest, PMTiles).
4. **Day 4:** `web/` scaffold (Vite + React + TS + MapLibre + deck.gl), then the TS NOAA solar position plus a pvlib fixture parity test.
