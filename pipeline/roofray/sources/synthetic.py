"""Synthetic raw inputs for the `demo` area: a procedural Dhaka-like neighbourhood.

Dev/demo only — used while Earth Engine auth is missing so the web app has real pipeline
artifacts to load. It writes exactly what `stage_ingest` writes (polygons.parquet,
height_2023.tif with height + presence bands, tmy.parquet), so every later stage is the
real engine. The manifest marks the area `synthetic: true` and the UI must say so.

City model: street grid rotated by `rot_deg` (Dhaka streets aren't north-aligned), blocks
split into plots, one rectangular building per plot with setbacks, floor counts from a
Dhanmondi-like mix (old 2–3 storey houses, 6–10 storey apartments, a few 14–22 storey towers).
"""

from __future__ import annotations

import logging
import math

import geopandas as gpd
import numpy as np
import pandas as pd
from rasterio import features
from shapely import affinity
from shapely.geometry import box

from roofray.config import A

log = logging.getLogger(__name__)

# Procedural layout parameters (geometry of a fake city, not physical/economic assumptions)
BLOCK_M = (90.0, 130.0)  # block size range
ROAD_M = 12.0
PLOT_W = (14.0, 24.0)  # frontage
PLOT_D = (18.0, 30.0)  # depth (two rows of plots per block)
SETBACK = (1.0, 3.0)
FLOOR_MIX = ((2, 3, 0.18), (4, 6, 0.27), (6, 10, 0.45), (14, 22, 0.10))  # (min, max, probability)
HEIGHT_NOISE_M = 0.6  # per-pixel σ, like a real DSM-derived height raster
PARAPET_M = (0.3, 1.5)  # added to floors × floor height


def city_polygons(x0: float, y0: float, x1: float, y1: float, seed: int = 7, rot_deg: float = 12.0) -> gpd.GeoDataFrame:
    """Building footprints (UTM, EPSG of the caller) covering [x0, x1] × [y0, y1], with `height_m` truth."""
    rng = np.random.default_rng(seed)
    cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
    half = math.hypot(x1 - x0, y1 - y0) / 2  # cover the rotated extent
    polys, heights = [], []
    by = -half
    while by < half:
        bh = rng.uniform(*BLOCK_M)
        bx = -half
        while bx < half:
            bw = rng.uniform(*BLOCK_M)
            # two rows of plots back to back, each facing a street
            for row in range(2):
                ry0 = by + row * bh / 2
                px = bx
                while px < bx + bw - PLOT_W[0]:
                    pw = min(rng.uniform(*PLOT_W), bx + bw - px)
                    depth = min(rng.uniform(*PLOT_D), bh / 2)
                    s = rng.uniform(*SETBACK, size=4)
                    py0 = ry0 if row == 0 else ry0 + bh / 2 - depth
                    if pw - s[0] - s[1] > 6 and depth - s[2] - s[3] > 6 and rng.random() > 0.06:  # a few empty plots
                        polys.append(box(px + s[0], py0 + s[2], px + pw - s[1], py0 + depth - s[3]))
                        k = rng.choice(len(FLOOR_MIX), p=[m[2] for m in FLOOR_MIX])
                        floors = rng.integers(FLOOR_MIX[k][0], FLOOR_MIX[k][1] + 1)
                        heights.append(floors * float(A("fuse.floor_height")) + rng.uniform(*PARAPET_M))
                    px += pw
            bx += bw + ROAD_M
        by += bh + ROAD_M
    g = gpd.GeoSeries(polys).apply(lambda p: affinity.rotate(affinity.translate(p, cx, cy), rot_deg, origin=(cx, cy)))
    out = gpd.GeoDataFrame({"height_m": heights}, geometry=g.values)
    c = out.geometry.centroid
    return out[(c.x > x0) & (c.x < x1) & (c.y > y0) & (c.y < y1)].reset_index(drop=True)


def write_raw(area, ext, out_dir, epsg: int, seed: int = 7) -> dict:
    """Write synthetic `polygons.parquet` + `height_2023.tif` (+ PVGIS or clear-sky TMY) for `ext` (a tiles.Grid)."""
    import rasterio

    from roofray.solar.sun import hour_starts
    from roofray.sources import pvgis

    rng = np.random.default_rng(seed + 1)
    city = city_polygons(ext.x0, ext.y_top - ext.rows, ext.x0 + ext.cols, ext.y_top, seed)
    H = features.rasterize(((g, h) for g, h in zip(city.geometry, city["height_m"])), out_shape=(ext.rows, ext.cols),
                           transform=ext.transform, fill=0.0, dtype="float32")
    P = (H > 0).astype(np.float32)
    H = np.where(P > 0, H + rng.normal(0, HEIGHT_NOISE_M, H.shape).astype(np.float32), 0.0).astype(np.float32)
    with rasterio.open(out_dir / "height_2023.tif", "w", driver="COG", width=ext.cols, height=ext.rows, count=2,
                       dtype="float32", crs=f"EPSG:{epsg}", transform=ext.transform, compress="DEFLATE", predictor=3) as d:
        d.write(np.stack([H, P]))
    polys = gpd.GeoDataFrame({"confidence": rng.uniform(0.72, 0.97, len(city)), "area_in_meters": city.area.round(1)},
                             geometry=city.geometry.values, crs=epsg).to_crs(4326)
    polys.to_parquet(out_dir / "polygons.parquet")

    lat, lon = area.centroid
    try:
        tmy, info = pvgis.fetch_tmy(lat, lon)
        info["time_convention_check"] = pvgis.check_time_convention(tmy, lat, lon)
        pvgis.save(tmy, info, out_dir)
        tmy_src = info.get("source", "pvgis")
    except Exception as e:  # offline: clear-sky TMY so the demo still builds
        import pvlib

        log.warning("PVGIS unavailable (%s); using a clear-sky TMY", e)
        hours = hour_starts()
        cs = pvlib.location.Location(lat, lon).get_clearsky(hours + pd.Timedelta(minutes=30), model="ineichen")
        pd.DataFrame({"ghi": cs["ghi"].to_numpy(), "dni": cs["dni"].to_numpy(), "dhi": cs["dhi"].to_numpy(),
                      "temp": float(A("synthetic.fallback_temp_air")), "wind": float(A("synthetic.fallback_wind"))},
                     index=hours).astype("float32").to_parquet(out_dir / "tmy.parquet")
        tmy_src = "clear-sky (ineichen), PVGIS unreachable"
    hist = np.histogram(city["height_m"], bins=[0, 12, 21, 33, 45, 80])[0].tolist()
    return {"synthetic": True, "seed": seed, "buildings": len(city), "height_hist_0_12_21_33_45_80": hist, "tmy": tmy_src}
