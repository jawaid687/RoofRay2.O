# RoofRay — Architecture

## Overview

```mermaid
flowchart LR
  subgraph Sources
    OB3[Open Buildings v3<br/>polygons]
    OB25[Open Buildings 2.5D<br/>2023 heights]
    PV[PVGIS TMY]
    FUT[(Later: drone DSM /<br/>ML height tiles)]
  end

  subgraph Pipeline["pipeline/ (Python, offline)"]
    ING[ingest] --> FUSE[fuse → LOD1 prisms]
    FUSE --> HT[height tiles<br/>1 m COG, UTM46N]
    FUT -.-> HT
    SOL[solar: sun table<br/>+ sky patches]
    HT --> SH[shade: sweeps →<br/>bitmask + SVF]
    SOL --> SH
    SH --> IRR[irradiance per roof cell]
    IRR --> EXP[export]
  end

  OB3 --> ING
  OB25 --> ING
  PV --> SOL

  subgraph Storage["R2 (static artifacts)"]
    BPM[buildings.pmtiles]
    HPM[heatmap.pmtiles]
    CH[chunks/{id}.bin]
    ST[sun.bin]
  end
  EXP --> BPM & HPM & CH & ST

  subgraph Web["web/ (browser)"]
    DS[DataSource] --> MAP[Map 2D/3D]
    DS --> ROOF[Roof analysis]
    SP[solar position TS] --> SHV[analytic shadows<br/>worker]
    SHV --> MAP
    ROOF --> LAY[layout] --> EN[energy TS] --> FIN[finance]
  end
  Storage --> DS
```

## Principles

1. **One engine, three representations** (see `SHADE_ENGINE.md`):
   - _Bitmask visibility_ (precomputed) → annual energy, exact for any tilt in the browser.
   - _Analytic shadow polygons_ (live) → slider and simulator.
   - _Raster outputs_ (precomputed) → area heatmaps.
2. **Height tile is the geometry boundary.** Everything upstream of it is replaceable (LOD1 today, drone/ML tomorrow); everything downstream is unchanged.
3. **Pure tile function.** `compute_tile(z, x, y, sources) -> artifacts` has no global state. Static build = run it over the 4 areas' tiles. Dynamic = run it on demand.
4. **Heavy offline, light online.** All O(area × year) work is precomputed. The browser does O(panels × 8760) arithmetic and polygon math only.

## Pipeline (`pipeline/roofray/`)

| Module        | Responsibility                                                                           |
| ------------- | ---------------------------------------------------------------------------------------- |
| `sources/`    | Earth Engine exports (polygons, 2.5D raster), PVGIS client, (later) canopy, DSM readers  |
| `height/`     | `HeightSource` interface: `LOD1Prisms` (now), `DSMRaster` (later). Produces height tiles |
| `solar/`      | SPA sun positions (pvlib `nrel_numpy`), sky-patch binning, sun table                     |
| `shade/`      | Shadow-sweep kernels (CPU numba / CUDA), horizon & SVF, bitmask packing                  |
| `irradiance/` | Perez, IAM, temperature, losses; per-cell annual/monthly POA                             |
| `layout_ref/` | Reference (Python) layout + energy for parity tests only                                 |
| `export/`     | PMTiles (vector + raster), chunk writer, sun table writer                                |
| `cli.py`      | `roofray run <area> [--stage ...]`, content-hash caching                                 |

Backend selection: `shade.backend.get()` → CUDA if `numba.cuda.is_available()` and not overridden, else CPU parallel.

## Web (`web/src/`)

| Module     | Responsibility                                                                                                                                                                                                                                                                                              |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `data/`    | `DataSource` interface; `StaticDataSource(baseUrl)` now, `ApiDataSource` later. Chunk decode to typed arrays                                                                                                                                                                                                |
| `geo/`     | WGS84 ↔ UTM (Krüger n⁶), for chunk coordinates                                                                                                                                                                                                                                                              |
| `map/`     | MapLibre + deck.gl `MapboxOverlay` (overlaid: deck 9.4 interleaved needs MapLibre's removed `map.transform`); satellite basemap; extruded buildings; 2D (pitch 0) ↔ 3D                                                                                                                                      |
| `shade/`   | NOAA solar position; shadow polygon generator (Web Worker); simulator controller (day/year modes, speeds); sun-hours accumulation canvas                                                                                                                                                                    |
| `roof/`    | Chunk → roof in the local true-north frame (`roof.ts`), layout engine: usable MultiPolygon, row pitch, candidate grid, presets (`layout.ts`), per-area analyzer + "next best" ranking (`analysis.ts`), per-area loading and chunk cache (`service.ts`) in `roof.worker.ts`. Edit mode (Day 6) goes here too |
| `energy/`  | TS port of the POA + system energy model over the area sun table (`perez.ts`, `model.ts`; parity with `roofray/irradiance/energy.py`), run inside the roof worker                                                                                                                                           |
| `finance/` | Cash-flow model, metrics, CO₂                                                                                                                                                                                                                                                                               |
| `worker/`  | `RpcClient` / `serve`: request/response over a Worker, every pending call rejects when the worker fails                                                                                                                                                                                                     |
| `state/`   | zustand store; effects (`effects.ts`), latest-wins job runner (`latest.ts`); URL ⇄ state sync                                                                                                                                                                                                               |
| `ui/`      | Panels, dashboard, charts, assumptions panel                                                                                                                                                                                                                                                                |

Libraries: `maplibre-gl`, `@deck.gl/*`, `pmtiles`, `clipper2-ts` + `earcut` (shadow booleans and convex pieces, see SHADE_ENGINE §8), `zustand`; workers use the small `worker/rpc.ts` (no comlink); charts are plain CSS bars so far.

Basemap: Esri World Imagery or MapTiler Satellite with required attribution.

## Data artifacts (served from R2)

```
/{area}/buildings.pmtiles      vector: id, height_m, height_conf, roof_area, kwh_m2_yr, shading_loss
/{area}/heatmap.pmtiles        raster: roof annual kWh/m² (default tilt), ground annual sun-hours
/{area}/sun.bin                hourly weather + 15-min sun positions + patch indices (shared by all buildings)
/{area}/chunks/{id}.bin        per-building: cells, bitmasks, SVF, precomputed per-cell values
/{area}/manifest.json          versions, bbox, tile list, patch table, stats
/shared/assumptions.json, panels.json
```

Formats are defined in `shared/schemas/` (see `DATA_PIPELINE.md`).

## Static → dynamic path

| Phase   | Change                                                                                                                                                                           | UI change                                           |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| 0 (now) | CLI runs `compute_tile` for 4 areas → upload to R2                                                                                                                               | —                                                   |
| 1       | FastAPI `GET /tile/{z}/{x}/{y}` → if artifact in R2 return URL, else enqueue job (Arq/Celery + Redis) on a GPU worker running the _same_ `compute_tile`; client polls job status | `ApiDataSource` swapped in; "computing area…" state |
| 2       | PostGIS for buildings, user accounts, saved designs, user height corrections (which invalidate tile cache keys)                                                                  | Save/load designs                                   |
| 3       | WebGPU port of the sweep kernel for in-browser compute of small areas                                                                                                            | Optional                                            |
| 4       | `DSMRaster` / ML height source per tile, chosen by best available `source` + confidence                                                                                          | None — same contract                                |

Cache key: `sha256(height_tile_hash, weather_hash, engine_version, patch_config)`.

## Deployment

- `web/` → Cloudflare Pages.
- Data → R2 bucket behind a custom domain, CORS for the Pages origin, HTTP range requests (needed by PMTiles), `Content-Encoding: br` for chunks.
- `just deploy` uploads only changed artifacts (hash manifest).
