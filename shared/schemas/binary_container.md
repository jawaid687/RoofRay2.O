# Binary container (`*.bin`) — shared by `sun.bin` and `chunks/{id}.bin`

Little-endian throughout.

```
[u32 header_len]                 bytes of header JSON incl. padding
[header JSON, utf-8, space-padded to a multiple of 4 bytes]
[block 0][pad to 4][block 1][pad to 4] ...
```

Header JSON:

```json
{
  "format": "roofray-bin",
  "version": 1,
  "kind": "sun" | "chunk",
  "meta": { ... kind-specific scalar fields ... },
  "blocks": [
    {"name": "ghi", "dtype": "float32", "shape": [8760], "offset": 0, "nbytes": 35040}
  ]
}
```

- `offset` is relative to the **start of the block section** (i.e. after `4 + header_len`), always a multiple of 4.
- Allowed dtypes: `uint8, int16, uint16, int32, uint32, float32, float64`. Arrays are C-order.
- Files are served brotli-compressed (`Content-Encoding: br`); the reader sees the raw container.

## `sun.bin` (kind = `sun`)

`meta`: `area, lat, lon, year_source, pvgis_db, n_hours, n_sub, n_patches, patch_dalt_deg, engine_version, time_start_utc`

| Block               | dtype   | shape            | Notes                                                                                                                                                                                                                       |
| ------------------- | ------- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ghi`, `dni`, `dhi` | float32 | [n_hours]        | W/m², hour mean                                                                                                                                                                                                             |
| `temp`              | float32 | [n_hours]        | °C                                                                                                                                                                                                                          |
| `wind`              | float32 | [n_hours]        | m/s at 10 m                                                                                                                                                                                                                 |
| `dni_extra`         | float32 | [n_hours]        | W/m²                                                                                                                                                                                                                        |
| `airmass`           | float32 | [n_hours]        | **informational** (display/QA): relative (Kasten-Young) at the hour-mean sun position; 0 when sun below horizon. **Not a Perez input**: the energy model computes airmass per sub-sample from `zenith` (SHADE_ENGINE.md §6) |
| `zenith`, `azimuth` | float32 | [n_hours, n_sub] | degrees, apparent; azimuth clockwise from N                                                                                                                                                                                 |
| `patch`             | int16   | [n_hours, n_sub] | sky patch id, −1 = sun below horizon                                                                                                                                                                                        |
| `patch_vec`         | float32 | [n_patches, 3]   | mean unit sun vector (E, N, Up)                                                                                                                                                                                             |

## `chunks/{id}.bin` (kind = `chunk`)

`meta`: `id, height_m, height_conf, footprint_utm, usable_utm, origin_utm, cell_m, n_cells, n_patches, words_per_cell, engine_version`

- `footprint_utm`, `usable_utm`: GeoJSON-style **MultiPolygon coordinates** in the area's UTM CRS (manifest `utm_epsg`), `[polygon][ring][vertex] = [x, y]`, metres rounded to cm. Ring 0 of each polygon is the exterior, further rings are holes (courtyards); rings are closed. `usable_utm` is the footprint inset by `layout.setback` with parts narrower than `layout.min_sliver_width` removed (FINANCE_MODEL §2.1), so it can have several parts; `[]` when nothing is usable.

| Block            | dtype   | shape                     | Notes                                                                                              |
| ---------------- | ------- | ------------------------- | -------------------------------------------------------------------------------------------------- |
| `cell_ij`        | uint16  | [n_cells, 2]              | (col, row) offset from `origin_utm` (top-left of bbox), cell centre = `x0 + i + 0.5, y0 − j − 0.5` |
| `vis`            | uint32  | [n_cells, words_per_cell] | bit p of word p>>5 (LSB first) = 1 → patch p sunlit                                                |
| `svf_h`          | uint8   | [n_cells]                 | horizontal sky-view factor × 255                                                                   |
| `kwh_m2_yr`      | float32 | [n_cells]                 | annual POA at default tilt                                                                         |
| `shading_loss`   | float32 | [n_cells]                 | 0–1 at default tilt                                                                                |
| `monthly_kwh_m2` | float32 | [n_cells, 12]             | default tilt                                                                                       |
