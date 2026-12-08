# Web export — what `data/export/` serves to the browser

Written by the pipeline `export` stage; read by `web/src/data/`. Binary files follow `binary_container.md`.

```
data/export/
  index.json                      list of built areas
  <area>/manifest.json
  <area>/sun.bin                  binary_container.md (kind=sun)
  <area>/chunks/{id}.bin          binary_container.md (kind=chunk), in-area buildings only
  <area>/buildings.geojson
  <area>/heatmap/{tile}.png       roof kWh/m²/yr, colour-mapped (+ {tile}.tif UTM float COG, analysis only)
  <area>/ground/{tile}.png        ground annual sun-hours, colour-mapped (+ {tile}.tif)
```

## `index.json`

```json
{ "areas": [{ "area": "demo", "synthetic": true, "bbox_wgs84": [lon0, lat0, lon1, lat1], "n_buildings": 612 }] }
```

Rebuilt from every `*/manifest.json` by `stages.refresh_index()`, which `roofray run` calls after the stages (not part of the cached `export` stage, because it reads every area). It lists synthetic areas too (`synthetic: true`); **`just deploy` must drop them** from the published index.

## `manifest.json` (fields the web uses)

| Field                           | Meaning                                                                                                  |
| ------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `area`, `engine_version`        |                                                                                                          |
| `synthetic`                     | `true` → buildings are generated (demo), the UI must say so                                              |
| `bbox_wgs84`, `centroid_latlon` | area bbox `[lon0, lat0, lon1, lat1]`; centroid `[lat, lon]` (also the local ENU origin for shadow math)  |
| `tiles`                         | z15 tile keys `15_x_y`                                                                                   |
| `utm_epsg`                      | EPSG code of the UTM grid of chunk coordinates (`footprint_utm`, `usable_utm`, `origin_utm`), e.g. 32646 |
| `legend.kwh_m2_yr`              | `[lo, hi]`: colour-ramp domain of `heatmap/*.png` (p2–p98 of roof cells)                                 |
| `legend.ground_sun_hours`       | `[lo, hi]` for `ground/*.png`                                                                            |
| `colormaps`                     | `{ "heatmap": "<name>", "ground": "<name>" }`, keys into `shared/colormaps.json`                         |
| `files`                         | relative paths / templates                                                                               |
| `panel_default`                 | `{tilt, azimuth}` the heatmap was computed for                                                           |
| `sources.attribution`           | strings to show in the map attribution                                                                   |

## `buildings.geojson`

EPSG:4326 polygons. **All buildings in the area's compute extent** (tile grids + buffer), not only in-area ones,
because the browser casts analytic shadows from neighbours outside the area too.

| Property                                                                                                   | Type          | Meaning                                                                |
| ---------------------------------------------------------------------------------------------------------- | ------------- | ---------------------------------------------------------------------- |
| `id`                                                                                                       | string        | stable id (= chunk file name)                                          |
| `height_m`, `height_conf`                                                                                  | number        | LOD1 prism height above ground; confidence 0–1                         |
| `in_area`                                                                                                  | bool          | `true` → has a chunk and the summary fields below                      |
| `roof_cells`, `kwh_m2_yr_mean`, `kwh_m2_yr_p90`, `kwh_m2_yr_horiz_mean`, `shading_loss_mean`, `poa_mwh_yr` | number / null | per-building summary at the default tilt; null when `in_area` is false |

## Heatmap PNGs (`heatmap/{tile}.png`, `ground/{tile}.png`)

- RGBA 8-bit, **exactly the z15 Web Mercator tile bounds** (`{tile}` = `15_x_y`), 1024 × 1024 px (≈ 1.0 m/px in Dhaka), north-up in EPSG:3857.
  Display with the tile's lon/lat bounds (e.g. deck.gl `BitmapLayer`).
- Pixel = colour of the value through `shared/colormaps.json[name]` over the manifest legend domain (values clamped).
  `(0, 0, 0, 0)` where there is no value (ground cells in the roof heatmap; roofs in the ground layer).
- Resampled from the UTM 1 m COG with nearest neighbour. The PNG is for display only: numbers come from chunks / COGs.
- Replaced by raster PMTiles when tippecanoe / rio-pmtiles are available (DATA_PIPELINE.md §7).

## `shared/colormaps.json`

`{ "<name>": { "stops": [[t, "#rrggbb"], ...] } }` with `t` ascending from 0 to 1. Linear interpolation in sRGB between stops.
Python (`export/artifacts.py` `colorize`) and TS (`web/src/ui/colormap.ts` `colorAt`) both read it and round **half to even** (numpy semantics), so legend and pixels are identical (parity fixture `web/src/__fixtures__/colormap.json`).
