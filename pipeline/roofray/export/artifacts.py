"""Web artifacts (DATA_PIPELINE.md §7, shared/schemas/binary_container.md).

- `sun.bin`          area sun table + TMY hour values (kind = sun)
- `chunks/{id}.bin`  per-building roof cells: bitmasks, SVF, precomputed POA (kind = chunk)
- `buildings.geojson` footprints (EPSG:4326) + summary attributes → PMTiles (tippecanoe, when installed)
- `heatmap/<tile>.tif` roof kWh/m²/yr at 1 m (EPSG:32646) and `ground/<tile>.tif` sun-hours → raster PMTiles later
"""

from __future__ import annotations

import math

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


def _ring(geom) -> list[list[float]]:
    """Exterior ring (largest part) as [[x, y], ...] rounded to cm; [] if empty."""
    if geom is None or geom.is_empty:
        return []
    if isinstance(geom, MultiPolygon):
        geom = max(geom.geoms, key=lambda g: g.area)
    if not isinstance(geom, Polygon):
        return []
    return [[round(x, 2), round(y, 2)] for x, y in geom.exterior.coords]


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
        "footprint_utm": _ring(footprint), "usable_utm": _ring(usable),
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
