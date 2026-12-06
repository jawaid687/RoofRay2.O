"""Fuse Open Buildings polygons + 2.5D height raster → LOD1 prisms (DATA_PIPELINE.md §2).

height_conf (0–1) = min(1, n_px / 25) · clip(1 − IQR / median, 0, 1): enough valid
pixels inside the eroded footprint, and those pixels agree with each other.
"""

from __future__ import annotations

import hashlib
import logging

import geopandas as gpd
import numpy as np
from rasterio import features
from rasterio.transform import Affine

from roofray.config import A, Area
from roofray.tiles import lonlat_to_tile, tile_key

log = logging.getLogger(__name__)

HEIGHT_SRC = "ob25d_2023"
CONF_FULL_PX = 25


def stable_id(lon: float, lat: float) -> str:
    return hashlib.sha1(f"{lon:.6f},{lat:.6f}".encode()).hexdigest()[:16]


def _group_stats(labels: np.ndarray, values: np.ndarray, n: int):
    """Per-label median, IQR and count for labels 1..n (vectorized via sort)."""
    order = np.lexsort((values, labels))
    lab, val = labels[order], values[order]
    starts = np.searchsorted(lab, np.arange(1, n + 1), side="left")
    ends = np.searchsorted(lab, np.arange(1, n + 1), side="right")
    cnt = ends - starts
    med = np.full(n, np.nan)
    iqr = np.full(n, np.nan)
    has = cnt > 0
    s, c = starts[has], cnt[has]
    q = lambda f: val[s + np.minimum((f * (c - 1)).round().astype(int), c - 1)]  # noqa: E731
    med[has] = q(0.5)
    iqr[has] = q(0.75) - q(0.25)
    return med, iqr, cnt


def fuse(
    polygons: gpd.GeoDataFrame,
    height: np.ndarray,
    presence: np.ndarray,
    transform: Affine,
    area: Area,
) -> gpd.GeoDataFrame:
    """polygons: EPSG:4326 with `confidence`, `area_in_meters`. Rasters on a UTM grid (`transform`)."""
    n0 = len(polygons)
    g = polygons[(polygons["confidence"] >= A("fuse.min_confidence")) & (polygons["area_in_meters"] >= A("fuse.min_area"))]
    g = g.to_crs(area.utm_epsg).reset_index(drop=True)
    log.info("fuse: %d → %d polygons after confidence/area filter", n0, len(g))

    eroded = g.geometry.buffer(-float(A("fuse.erode")))
    eroded = eroded.where(~eroded.is_empty & (eroded.area > 0), g.geometry)
    n = len(g)
    labels = features.rasterize(
        ((geom, i + 1) for i, geom in enumerate(eroded)), out_shape=height.shape, transform=transform, fill=0, dtype="int32"
    )
    valid = (labels > 0) & (presence >= A("fuse.presence_min")) & np.isfinite(height)
    med, iqr, cnt = _group_stats(labels[valid], height[valid].astype(np.float64), n)

    lo, hi = A("fuse.height_clamp")
    fallback = float(A("fuse.floor_height")) * float(A("fuse.default_floors"))
    no_px = cnt == 0
    h = np.where(no_px, fallback, np.clip(np.nan_to_num(med), lo, hi))
    conf = np.where(
        no_px, 0.0, np.minimum(1.0, cnt / CONF_FULL_PX) * np.clip(1 - np.nan_to_num(iqr) / np.maximum(h, 1e-6), 0, 1)
    )

    c4326 = g.geometry.centroid.to_crs(4326)
    lon, lat = c4326.x.to_numpy(), c4326.y.to_numpy()
    out = gpd.GeoDataFrame(
        {
            "id": [stable_id(a, b) for a, b in zip(lon, lat)],
            "height_m": h.astype(np.float32),
            "height_conf": conf.astype(np.float32),
            "height_src": HEIGHT_SRC,
            "height_flag": np.where(no_px, "no_pixels", ""),
            "height_px": cnt.astype(np.int32),
            "ob_confidence": g["confidence"].to_numpy(np.float32),
            "area_m2": g.geometry.area.to_numpy(np.float32),
            "tile_key": [tile_key(area.tile_zoom, *lonlat_to_tile(a, b, area.tile_zoom)) for a, b in zip(lon, lat)],
            "in_area": (lon >= area.bbox_wgs84[0]) & (lon <= area.bbox_wgs84[2]) & (lat >= area.bbox_wgs84[1]) & (lat <= area.bbox_wgs84[3]),
        },
        geometry=g.geometry,
        crs=area.utm_epsg,
    )
    for bid, hm in area.height_overrides.items():
        sel = out["id"] == bid
        out.loc[sel, ["height_m", "height_src", "height_conf"]] = [float(hm), "override", 1.0]
    dup = out["id"].duplicated()
    if dup.any():
        log.warning("fuse: %d duplicate ids dropped", int(dup.sum()))
        out = out[~dup]
    log.info("fuse: %d buildings, %d without height pixels", len(out), int(no_px.sum()))
    return out
