"""Web artifacts (DATA_PIPELINE.md §7, shared/schemas/binary_container.md).

- `sun.bin`          area sun table + TMY hour values (kind = sun)
- `chunks/{id}.bin`  per-building roof cells: bitmasks, SVF, precomputed POA (kind = chunk)
- `buildings.geojson` footprints (EPSG:4326) + summary attributes → PMTiles (tippecanoe, when installed)
- `heatmap/<tile>.tif` roof kWh/m²/yr at 1 m (EPSG:32646) and `ground/<tile>.tif` sun-hours (analysis)
- `heatmap/<tile>.png`, `ground/<tile>.png` colour-mapped, warped to the z15 Web Mercator tile (display;
  shared/schemas/web_export.md) → raster PMTiles later
- `index.json` list of built areas
"""

from __future__ import annotations

import json
import math
from pathlib import Path

import numpy as np
import pandas as pd
import pvlib
from shapely.geometry import MultiPolygon, Polygon

from roofray.solar.sun import SunTable, sun_vectors


def sun_blocks(sun: SunTable, tmy: pd.DataFrame) -> dict[str, np.ndarray]:
    n_h = len(sun.hours)
    if len(tmy) != n_h:
        raise ValueError(f"TMY has {len(tmy)} rows, sun table {n_h}")
    mid = sun.hours + pd.Timedelta(minutes=30)
    # hour-mean sun position = normalised mean of the sub-sample vectors
    v = sun_vectors(sun.zenith.astype(np.float64), sun.azimuth.astype(np.float64)).mean(axis=1)
    alt = np.degrees(np.arcsin(np.clip(v[:, 2] / np.linalg.norm(v, axis=1), -1, 1)))
    up = alt > 0
    am = np.zeros(n_h)
    am[up] = pvlib.atmosphere.get_relative_airmass(90.0 - alt[up], model="kastenyoung1989")
    f32 = lambda k: tmy[k].to_numpy(np.float32)  # noqa: E731
    return {
        "ghi": f32("ghi"), "dni": f32("dni"), "dhi": f32("dhi"), "temp": f32("temp"), "wind": f32("wind"),
        "dni_extra": np.asarray(pvlib.irradiance.get_extra_radiation(mid), np.float32),
        "airmass": am.astype(np.float32),
        "zenith": sun.zenith.astype(np.float32), "azimuth": sun.azimuth.astype(np.float32),
        "patch": sun.patch.astype(np.int16),
        "patch_vec": sun.patch_vec.astype(np.float32),
    }


def _polygons(geom) -> list[list[list[list[float]]]]:
    """(Multi)Polygon → GeoJSON-style MultiPolygon coordinates [polygon][ring][vertex] = [x, y], rounded to cm.

    Ring 0 of each polygon is the exterior, the rest are holes (courtyards); rings are closed. [] if empty.
    """
    if geom is None or geom.is_empty:
        return []
    parts = [g for g in getattr(geom, "geoms", [geom]) if isinstance(g, Polygon) and not g.is_empty]
    ring = lambda r: [[round(x, 2), round(y, 2)] for x, y in r.coords]  # noqa: E731
    return [[ring(p.exterior)] + [ring(h) for h in p.interiors] for p in parts]


def usable_polygon(footprint, setback: float, min_width: float):
    """Footprint inset by `setback`, with parts narrower than `min_width` removed (FINANCE_MODEL.md §2).

    Morphological opening: shrink by min_width/2 then grow back, clipped to the inset polygon, so any
    strip thinner than min_width vanishes and wider parts keep their shape (mitre joins keep corners square).
    """
    inset = footprint.buffer(-setback, join_style="mitre")
    if inset.is_empty:
        return inset
    r = min_width / 2 - 1e-3  # 1 mm slack: a strip of exactly min_width erodes to a line and must survive ("< 2 m" drops)
    opened = inset.buffer(-r, join_style="mitre").buffer(r, join_style="mitre")
    return opened.intersection(inset)


def chunk(bid: str, row: pd.Series, footprint, usable, cell_x: np.ndarray, cell_y_top: np.ndarray,
          vis: np.ndarray, svf_u8: np.ndarray, irr: dict[str, np.ndarray], n_patches: int,
          engine_version: str) -> tuple[dict, dict[str, np.ndarray]]:
    """One building's chunk. `cell_x` / `cell_y_top` are the UTM west / north edges of each roof cell (whole metres)."""
    minx, _, _, maxy = footprint.bounds
    x0 = float(min(math.floor(minx), cell_x.min()))
    y0 = float(max(math.ceil(maxy), cell_y_top.max()))
    i = np.rint(cell_x - x0).astype(np.int64)
    j = np.rint(y0 - cell_y_top).astype(np.int64)
    if i.max() > 65535 or j.max() > 65535:
        raise ValueError(f"building {bid} too large for uint16 cell offsets")
    meta = {
        "id": bid, "height_m": round(float(row["height_m"]), 2), "height_conf": round(float(row["height_conf"]), 3),
        "footprint_utm": _polygons(footprint), "usable_utm": _polygons(usable),
        "origin_utm": [x0, y0], "cell_m": 1.0, "n_cells": int(vis.shape[0]), "n_patches": int(n_patches),
        "words_per_cell": int(vis.shape[1]), "engine_version": engine_version,
    }
    blocks = {
        "cell_ij": np.stack([i, j], axis=1).astype(np.uint16),
        "vis": vis.astype(np.uint32),
        "svf_h": svf_u8.astype(np.uint8),
        "kwh_m2_yr": irr["kwh_m2_yr"].astype(np.float32),
        "shading_loss": irr["shading_loss"].astype(np.float32),
        "monthly_kwh_m2": irr["monthly_kwh_m2"].astype(np.float32),
    }
    return meta, blocks


# ---------- display rasters (shared/schemas/web_export.md) ----------

PNG_PX = 1024  # z15 tile edge in px (~1.0 m/px at Dhaka)


def load_colormap(name: str) -> np.ndarray:
    """Stops of `shared/colormaps.json[name]` as float [k, 4]: (t, r, g, b) with rgb in 0–255."""
    from roofray.config import SHARED

    stops = json.loads((SHARED / "colormaps.json").read_text())[name]["stops"]
    return np.array([[t, int(c[1:3], 16), int(c[3:5], 16), int(c[5:7], 16)] for t, c in stops], dtype=np.float64)


def colorize(values: np.ndarray, cmap: np.ndarray, lo: float, hi: float) -> np.ndarray:
    """float array → RGBA uint8 (…, 4). NaN → transparent. Linear sRGB interpolation between stops."""
    t = np.clip((values - lo) / max(hi - lo, 1e-9), 0.0, 1.0)
    out = np.zeros(values.shape + (4,), np.uint8)
    for k in range(3):
        out[..., k] = np.round(np.interp(np.nan_to_num(t), cmap[:, 0], cmap[:, k + 1])).astype(np.uint8)
    out[~np.isfinite(values)] = 0  # fully transparent black, as the TS colormap returns
    out[..., 3] = np.where(np.isfinite(values), 255, 0)
    return out


def tile_png(src_tif: Path, tile: tuple[int, int, int], out_png: Path, cmap: np.ndarray, lo: float, hi: float) -> None:
    """Warp a UTM COG onto the exact Web Mercator bounds of `tile` and write a colour-mapped RGBA PNG."""
    import rasterio
    from rasterio.transform import from_bounds
    from rasterio.warp import Resampling, reproject

    from roofray.tiles import mercator_xy, tile_bounds_lonlat

    lon0, lat0, lon1, lat1 = tile_bounds_lonlat(*tile)
    dst_tr = from_bounds(*mercator_xy(lon0, lat0), *mercator_xy(lon1, lat1), PNG_PX, PNG_PX)
    dst = np.full((PNG_PX, PNG_PX), np.nan, np.float32)
    with rasterio.open(src_tif) as d:
        reproject(d.read(1), dst, src_transform=d.transform, src_crs=d.crs, src_nodata=np.nan, dst_transform=dst_tr,
                  dst_crs="EPSG:3857", dst_nodata=np.nan, resampling=Resampling.nearest)
    rgba = colorize(dst, cmap, lo, hi)
    import warnings

    with warnings.catch_warnings():  # the PNG is placed by its tile key, not a geotransform
        warnings.simplefilter("ignore", rasterio.errors.NotGeoreferencedWarning)
        with rasterio.open(out_png, "w", driver="PNG", width=PNG_PX, height=PNG_PX, count=4, dtype="uint8") as d:
            d.write(np.moveaxis(rgba, -1, 0))


def render_tile_pngs(area_dir: Path, legend: dict, colormaps: dict) -> None:
    """`{layer}/{tile}.tif` → `{layer}/{tile}.png` for layer in colormaps ("heatmap" → legend kwh_m2_yr, "ground" → ground_sun_hours)."""
    from roofray.tiles import parse_tile_key

    legend_key = {"heatmap": "kwh_m2_yr", "ground": "ground_sun_hours"}
    for layer, cmap_name in colormaps.items():
        cmap = load_colormap(cmap_name)
        for tif in sorted((area_dir / layer).glob("*.tif")):
            tile_png(tif, parse_tile_key(tif.stem), area_dir / layer / f"{tif.stem}.png", cmap, *legend[legend_key[layer]])


def write_index(export_root: Path) -> dict:
    """Rebuild `index.json` from every `<area>/manifest.json`."""
    areas = []
    for m in sorted(export_root.glob("*/manifest.json")):
        man = json.loads(m.read_text())
        areas.append({"area": man["area"], "synthetic": bool(man.get("synthetic", False)), "bbox_wgs84": man["bbox_wgs84"],
                      "n_buildings": man.get("n_in_area", man.get("n_buildings"))})
    idx = {"areas": areas}
    (export_root / "index.json").write_text(json.dumps(idx, indent=2))
    return idx
