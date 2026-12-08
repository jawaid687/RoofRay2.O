# RoofRay — Data Pipeline

`roofray run <area>` executes the stages below. Each stage writes to `data/<stage>/<area>/` and records an input hash in `data/cache/`; unchanged stages are skipped.

## Areas

`pipeline/configs/areas/<area>.yaml`:

```yaml
name: dhanmondi
bbox_wgs84: [lon_min, lat_min, lon_max, lat_max] # set on day 1 from the map
utm_epsg: 32646
tile_zoom: 15
buffer_m: 300
height_overrides: {} # building_id: height_m (dev/demo only)
```

Areas: `dhanmondi`, `mirpur`, `gulshan`, `uttara`. Keep each ≲ 3 km² for the hackathon.

## Sources

| Data             | Source                                                                                                                                        | Access                                                  | Licence                      |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- | ---------------------------- |
| Footprints       | Google Open Buildings v3 polygons (`GOOGLE/Research/open-buildings/v3/polygons`)                                                              | Earth Engine, filter by bbox, export GeoJSON/GeoParquet | CC BY 4.0 / ODbL (attribute) |
| Heights          | Google Open Buildings 2.5D Temporal (`GOOGLE/Research/open-buildings-temporal/v1`), year 2023, band `building_height` (+ `building_presence`) | Earth Engine export to GeoTIFF in EPSG:32646            | CC BY 4.0 (attribute)        |
| Weather          | PVGIS TMY (`pvlib.iotools.get_pvgis_tmy`) at area centroid                                                                                    | REST API, no key                                        | Free, cite JRC PVGIS         |
| Basemap          | Esri World Imagery / MapTiler Satellite                                                                                                       | XYZ tiles                                               | Attribution required         |
| Canopy (stretch) | Meta/WRI global 1 m canopy height                                                                                                             | AWS Open Data                                           | CC BY 4.0                    |

Earth Engine requires a registered Cloud project (`earthengine authenticate`). **Do this first on day 1.** Verify dataset IDs/bands in the EE catalog at implementation time and record them in the area manifest.

## Stages

### 1. `ingest`

- Export polygons (with `confidence`, `area_in_meters`) and the 2023 height/presence rasters for `bbox + buffer`.
- Fetch PVGIS TMY; record the radiation database PVGIS used.
- Output: `data/raw/<area>/{polygons.parquet, height_2023.tif, presence_2023.tif, tmy.parquet}`.

### 2. `fuse` → LOD1 prisms

For each polygon (reprojected to UTM 46N):

1. Drop `confidence < 0.70` and `area < 20 m²`.
2. Erode polygon by 1 m (avoid edge mixing), sample height pixels where `presence ≥ 0.5`.
3. `height_m = median`; `height_conf` from pixel count + IQR.
4. Clamp to `[3, 200] m`; if no valid pixels, `height_m = 3.0 × default_floors` with `height_conf = 0` and flag.
5. Apply `height_overrides`.

Output `data/fuse/<area>/buildings.parquet` (GeoParquet): `id` (stable: hash of rounded centroid), `geometry`, `height_m`, `height_conf`, `height_src = "ob25d_2023"`, `ob_confidence`, `area_m2`, `tile_key`.

QA: script prints height histogram and writes a CSV of 20 sampled buildings for manual floor-count check → MAE logged to manifest.

### 3. `height` → height tiles (the geometry contract)

Rasterize prisms per tile (bounds + buffer) at 1 m:

- `height.tif` float32, metres above ground (0 = ground)
- `bid.tif` uint32 building id (0 = ground)
- `conf.tif` uint8 (optional), tag `source=lod1_ob25d_2023`

Cloud-Optimized GeoTIFF, EPSG:32646. Schema: `shared/schemas/height_tile.md`. **Any future height source (drone DSM, ML) must emit exactly this.**

### 4. `solar`

- 15-min sun positions for the TMY year at area centroid (SPA).
- Sky-patch binning (`SHADE_ENGINE.md §3`), patch table with mean sun vectors.
- Output (as built): `data/solar/<area>/sun.npz` (sun table + patch table).

### 5. `shade`

Per tile: sweeps for every patch → roof-cell bitmasks; horizon angles → SVF; ground annual sun-hours raster. Backend CUDA or CPU.
Output `data/shade/<area>/<tile>/{cells.npz, ground_sunhours.tif}`.

### 6. `irradiance`

Per roof cell: annual/monthly POA at default tilt and horizontal, shading loss. Per building: aggregates for vector tiles.
Output (as built): `data/irradiance/<area>/weights.npz` (per-patch/month weights), `<tile>/cells_irr.npz` (`kwh_m2_yr, kwh_m2_yr_horiz, shading_loss, monthly_kwh_m2, svf_h_u8`), `buildings_irr.parquet` (`id, roof_cells, kwh_m2_yr_mean, kwh_m2_yr_p90, kwh_m2_yr_horiz_mean, shading_loss_mean, poa_mwh_yr, tile_key`).

### 7. `export`

- `buildings.pmtiles` — tippecanoe (zoom 13–17) from GeoJSON with summary attributes.
- `heatmap.pmtiles` — colour-mapped WebP raster tiles (roof kWh/m²/yr; ground sun-hours as a second layer/file) via `rio-pmtiles`. Legend ranges in manifest.
- `sun.bin` — area sun table.
- `chunks/{id}.bin` — per building.
- `manifest.json`.

As built (checkpoint 3, Day 4): see `shared/schemas/web_export.md`. `data/export/<area>/{sun.bin, chunks/{id}.bin, buildings.geojson (all buildings in the compute extent, `in_area` flag), heatmap/<tile>.{png,tif}, ground/<tile>.{png,tif}, manifest.json}` plus `data/export/index.json`. The PNGs are colour-mapped (`shared/colormaps.json`) and warped to the exact z15 Web Mercator tile bounds; they replace raster PMTiles for now. `buildings.pmtiles` is built only when `tippecanoe` is on PATH; the web reads `buildings.geojson` directly. The export dir is wiped and rebuilt on every run.

**Synthetic `demo` area** (`configs/areas/demo.yaml`, `source: synthetic`, `roofray/sources/synthetic.py`): ingest writes a procedural Dhaka-like city (rotated street grid, 2–22 storeys) in the same raw format, with a real PVGIS TMY (clear-sky if offline). Every later stage is the real engine. Dev/demo only, used until Earth Engine auth exists; the manifest says `synthetic: true` and the UI shows a badge.

## Binary formats

All little-endian. Layout: `[u32 header_len][header JSON (utf-8, padded to 4 bytes)][typed-array blocks, 4-byte aligned]`. Header lists each block's `name, dtype, shape, offset`. Served brotli-compressed.

### `chunks/{id}.bin`

Header fields: `id, height_m, height_conf, footprint_utm, usable_utm (MultiPolygon coordinates incl. holes; usable = after setback + sliver rule), origin_utm [x0,y0], cell_m, n_cells, n_patches, words_per_cell, engine_version`.

| Block            | dtype   | shape                             |
| ---------------- | ------- | --------------------------------- |
| `cell_ij`        | uint16  | [n_cells, 2] (offset from origin) |
| `vis`            | uint32  | [n_cells, words_per_cell]         |
| `svf_h`          | uint8   | [n_cells]                         |
| `kwh_m2_yr`      | float32 | [n_cells]                         |
| `shading_loss`   | float32 | [n_cells]                         |
| `monthly_kwh_m2` | float32 | [n_cells, 12]                     |

### `sun.bin`

Header: `area, lat, lon, year_source, pvgis_db, n_hours (8760), n_sub (4), n_patches, engine_version`.

| Block                       | dtype   | shape                                                                                                       |
| --------------------------- | ------- | ----------------------------------------------------------------------------------------------------------- |
| `ghi, dni, dhi, temp, wind` | float32 | [8760] each                                                                                                 |
| `zenith, azimuth`           | float32 | [8760, 4]                                                                                                   |
| `patch`                     | int16   | [8760, 4] (−1 = sun below horizon)                                                                          |
| `dni_extra, airmass`        | float32 | [8760] (`dni_extra` is a Perez input; `airmass` is informational, see `shared/schemas/binary_container.md`) |
| `patch_vec`                 | float32 | [n_patches, 3]                                                                                              |

JSON Schemas / format notes for all artifacts live in `shared/schemas/`; Python writers and TS readers are tested against shared fixtures.

## Tooling

uv (Python 3.12): `numpy, numba, numba-cuda, pvlib, geopandas, shapely, pyproj, rasterio, rio-cogeo, rio-pmtiles, pyarrow, earthengine-api, typer, pytest`.
System: `tippecanoe` (apt or build), GDAL via rasterio wheels.
