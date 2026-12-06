# Height tile — the geometry contract

The shade engine's **only** geometry input. Every height source (LOD1 prisms now; drone DSM / ML later) must emit exactly this.

## Grid

| Property  | Value                                                                                                                                  |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| CRS       | EPSG:32646 (UTM 46N)                                                                                                                   |
| Cell      | 1 m × 1 m, north-up (no rotation)                                                                                                      |
| Extent    | z15 Web Mercator tile bounds, projected to UTM, outer envelope snapped outward to whole metres, **+ `buffer_m` (300 m)** on every side |
| Row order | row 0 = north edge (standard GeoTIFF; `transform = (1, 0, x0, 0, -1, y_top)`)                                                          |
| Format    | Cloud-Optimized GeoTIFF, deflate, 512 px internal tiles                                                                                |

The **core** region (tile bounds without buffer) is recorded so outputs are only kept for buildings whose centroid lies in the tile; the buffer exists only to cast shadows into it.

## Files (`data/height/<area>/<z>_<x>_<y>/`)

| File                  | dtype   | nodata | Meaning                                                                                                                                                                                                                                                              |
| --------------------- | ------- | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `height.tif`          | float32 | —      | metres above local ground. 0 = ground. Flat terrain today (z = 0)                                                                                                                                                                                                    |
| `bid.tif`             | uint32  | 0      | building id index for this tile, 1-based; map to the stable building `id` via `meta.json` `bid_map`. Indices are assigned in ascending `height_m` order (taller buildings rasterised last, so they win shared cells) — not `buildings.parquet` row order. 0 = ground |
| `conf.tif` (optional) | uint8   | —      | height confidence 0–255                                                                                                                                                                                                                                              |
| `meta.json`           | —       | —      | see below                                                                                                                                                                                                                                                            |

## `meta.json`

```json
{
  "tile": [15, x, y],
  "crs": "EPSG:32646",
  "cell_m": 1.0,
  "origin_utm": [x0, y_top],
  "shape": [rows, cols],
  "core_px": [row0, col0, row1, col1],
  "buffer_m": 300,
  "source": "lod1_ob25d_2023",
  "bid_map": {"1": "<building id>", "...": "..."},
  "engine_contract": 1
}
```

## Rules

- Heights are **above ground**, never ellipsoidal/orthometric.
- A roof cell = cell with `bid > 0` (LOD1). With DSM/ML sources, a `roof_mask.tif` (uint8) replaces `bid > 0` as the roof definition (see `docs/ML_ROADMAP.md`).
- Cell `(r, c)` centre in UTM: `x = x0 + c + 0.5`, `y = y_top − r − 0.5`.
- Buildings are rasterized by cell-centre-inside-polygon (`all_touched = false`).
