"""Pipeline stages. Each reads the previous stage's files and writes `data/<stage>/<area>/`.

Every stage declares its input files; `run_stage` skips it when the sha256 of those
inputs (+ assumptions, area config, engine version) matches `data/cache/<area>/<stage>.json`.
"""

from __future__ import annotations

import hashlib
import json
import logging
import time
from collections.abc import Callable
from pathlib import Path

import geopandas as gpd
import numpy as np
import pandas as pd
import rasterio

from roofray.config import AREAS_DIR, DATA, ENGINE_VERSION, SHARED, Area, stage_dir
from roofray.tiles import Grid, tile_grid, tile_key, tiles_for_bbox

log = logging.getLogger(__name__)

STAGES = ["ingest", "fuse", "height", "solar", "shade"]  # irradiance, export: day 3


# ---------- caching ----------

def _hash_files(paths: list[Path]) -> str:
    h = hashlib.sha256(ENGINE_VERSION.encode())
    for p in sorted(paths):
        h.update(f"{p.parent.name}/{p.name}".encode())
        with open(p, "rb") as f:
            for chunk in iter(lambda: f.read(1 << 20), b""):
                h.update(chunk)
    return h.hexdigest()


def _inputs(stage: str, area: Area) -> list[Path]:
    base = [SHARED / "assumptions.json", AREAS_DIR / f"{area.name}.yaml"]
    raw = DATA / "raw" / area.name
    deps = {
        "ingest": [],
        "fuse": [raw / "polygons.parquet", raw / "height_2023.tif"],
        "height": [DATA / "fuse" / area.name / "buildings.parquet"],
        "solar": [raw / "tmy.parquet"],
        "shade": sorted((DATA / "height" / area.name).glob("*/*")) + [DATA / "solar" / area.name / "sun.npz"],
    }[stage]
    return base + deps


def run_stage(stage: str, area: Area, force: bool = False) -> None:
    fn: Callable[[Area], dict] = globals()[f"stage_{stage}"]
    cache = DATA / "cache" / area.name / f"{stage}.json"
    inputs = _inputs(stage, area)
    missing = [p for p in inputs if not p.exists()]
    if missing:
        raise FileNotFoundError(f"{stage}: missing inputs {missing} — run earlier stages first")
    key = _hash_files(inputs)
    if not force and cache.exists() and json.loads(cache.read_text()).get("key") == key:
        log.info("[%s/%s] cached, skipping", area.name, stage)
        return
    t0 = time.perf_counter()
    info = fn(area) or {}
    info["elapsed_s"] = round(time.perf_counter() - t0, 2)
    cache.parent.mkdir(parents=True, exist_ok=True)
    cache.write_text(json.dumps({"key": key, "info": info}, indent=2, default=str))
    log.info("[%s/%s] done in %.1fs", area.name, stage, info["elapsed_s"])


# ---------- helpers ----------

def area_tiles(area: Area) -> list[tuple[int, int, int]]:
    return tiles_for_bbox(area.bbox_wgs84, area.tile_zoom)


def ingest_extent(area: Area) -> Grid:
    """Union of all tile grids (with buffer) touched by the area bbox."""
    grids = [tile_grid(*t, area.buffer_m, area.utm_epsg) for t in area_tiles(area)]
    x0 = min(g.x0 for g in grids)
    y_top = max(g.y_top for g in grids)
    x1 = max(g.x0 + g.cols for g in grids)
    y0 = min(g.y_top - g.rows for g in grids)
    return Grid(x0, y_top, int(y_top - y0), int(x1 - x0), 1.0, (0, 0, int(y_top - y0), int(x1 - x0)), area.utm_epsg)


# ---------- stages ----------

def stage_ingest(area: Area) -> dict:
    from pyproj import Transformer

    from roofray.sources import earthengine as eeh
    from roofray.sources import pvgis

    out = stage_dir("raw", area.name)
    lat, lon = area.centroid
    tmy, tmy_info = pvgis.fetch_tmy(lat, lon)
    tmy_info["time_convention_check"] = pvgis.check_time_convention(tmy, lat, lon)
    pvgis.save(tmy, tmy_info, out)

    ext = ingest_extent(area)
    tr = Transformer.from_crs(area.utm_epsg, 4326, always_xy=True)
    xs = [ext.x0, ext.x0 + ext.cols]
    ys = [ext.y_top - ext.rows, ext.y_top]
    lons, lats = tr.transform([xs[0], xs[1], xs[0], xs[1]], [ys[0], ys[0], ys[1], ys[1]])
    bbox = (min(lons), min(lats), max(lons), max(lats))

    ee = eeh.init()
    polys = eeh.fetch_polygons(ee, bbox)
    polys.to_parquet(out / "polygons.parquet")
    arr, hinfo = eeh.fetch_height_raster(ee, ext.x0, ext.y_top, ext.cols, ext.rows, area.utm_epsg)
    with rasterio.open(out / "height_2023.tif", "w", driver="COG", width=ext.cols, height=ext.rows, count=2,
                       dtype="float32", crs=f"EPSG:{area.utm_epsg}", transform=ext.transform, compress="DEFLATE",
                       predictor=3, nodata=np.nan) as d:
        d.write(arr)
        d.set_band_description(1, "building_height")
        d.set_band_description(2, "building_presence")
    info = {"tmy": tmy_info, "polygons": len(polys), "polygons_id": eeh.POLYGONS_ID, "temporal_id": eeh.TEMPORAL_ID,
            "height_year": eeh.HEIGHT_YEAR, "height": hinfo, "extent_utm": [ext.x0, ext.y_top, ext.cols, ext.rows],
            "bbox_lonlat": bbox}
    (out / "ingest.json").write_text(json.dumps(info, indent=2, default=str))
    return info


def stage_fuse(area: Area) -> dict:
    from roofray.height.fuse import fuse

    raw = DATA / "raw" / area.name
    polys = gpd.read_parquet(raw / "polygons.parquet")
    with rasterio.open(raw / "height_2023.tif") as d:
        H, P = d.read(1), d.read(2)
        transform = d.transform
    b = fuse(polys, H, P, transform, area)
    out = stage_dir("fuse", area.name)
    b.to_parquet(out / "buildings.parquet")

    # QA: 20 sampled in-area buildings for a manual floor-count check (MAE → manifest)
    sample = b[b["in_area"]].sample(min(20, int(b["in_area"].sum())), random_state=0)
    c = sample.geometry.centroid.to_crs(4326)
    pd.DataFrame({"id": sample["id"], "lon": c.x.round(6), "lat": c.y.round(6), "height_m": sample["height_m"].round(1),
                  "est_floors": (sample["height_m"] / 3.0).round(1), "observed_floors": ""}).to_csv(
        out / "qa_floor_check.csv", index=False)
    hist, edges = np.histogram(b["height_m"], bins=[0, 6, 9, 12, 15, 21, 30, 45, 60, 100, 200])
    return {"buildings": len(b), "in_area": int(b["in_area"].sum()), "no_pixels": int((b["height_flag"] == "no_pixels").sum()),
            "height_hist": dict(zip([f"{a:g}-{z:g}" for a, z in zip(edges[:-1], edges[1:])], hist.tolist()))}


def stage_height(area: Area) -> dict:
    from roofray.height.tile import LOD1Prisms, write

    b = gpd.read_parquet(DATA / "fuse" / area.name / "buildings.parquet")
    src = LOD1Prisms(b)
    keys = set(b.loc[b["in_area"], "tile_key"])
    done = []
    for t in area_tiles(area):
        k = tile_key(*t)
        if k not in keys:
            continue
        ht = src.rasterize(tile_grid(*t, area.buffer_m, area.utm_epsg), t)
        write(ht, stage_dir("height", area.name, k))
        done.append(k)
    return {"tiles": done}


def stage_solar(area: Area) -> dict:
    from roofray.solar.sun import build_sun_table

    lat, lon = area.centroid
    sun = build_sun_table(lat, lon)
    out = stage_dir("solar", area.name)
    np.savez(out / "sun.npz", hours=sun.hours.asi8, zenith=sun.zenith.astype(np.float32), azimuth=sun.azimuth.astype(np.float32),
             patch=sun.patch, patch_vec=sun.patch_vec, patch_alt=sun.patch_alt, patch_az=sun.patch_az, dalt=sun.dalt,
             lat=lat, lon=lon)
    return {"n_patches": sun.n_patches, "dalt": sun.dalt}


def load_sun(area: Area):
    from roofray.solar.sun import SunTable

    z = np.load(DATA / "solar" / area.name / "sun.npz")
    return SunTable(pd.DatetimeIndex(z["hours"], tz="UTC"), z["zenith"], z["azimuth"], z["patch"], z["patch_vec"],
                    z["patch_alt"], z["patch_az"], float(z["dalt"]))


def stage_shade(area: Area) -> dict:
    from roofray.height.tile import read
    from roofray.shade.engine import compute_shade

    b = pd.read_parquet(DATA / "fuse" / area.name / "buildings.parquet", columns=["id", "tile_key", "in_area"])
    sun = load_sun(area)
    timings = {}
    for tdir in sorted(p for p in (DATA / "height" / area.name).iterdir() if p.is_dir()):
        ht = read(tdir)
        k = tdir.name
        own = set(b.loc[(b["tile_key"] == k) & b["in_area"], "id"])
        own_idx = np.array([i for i, bid in ht.bid_map.items() if bid in own], dtype=np.uint32)
        r, c = np.nonzero(np.isin(ht.bid, own_idx))
        res = compute_shade(ht.H, ht.bid, sun, ht.grid.core_px, (r.astype(np.int32), c.astype(np.int32)))
        out = stage_dir("shade", area.name, k)
        np.savez(out / "cells.npz", cell_r=res.cell_r, cell_c=res.cell_c, bidx=ht.bid[res.cell_r, res.cell_c],
                 vis=res.vis, svf_h=res.svf_h, n_patches=res.n_patches)
        g = ht.grid
        r0, c0, r1, c1 = g.core_px
        with rasterio.open(out / "ground_sunhours.tif", "w", driver="COG", width=c1 - c0, height=r1 - r0, count=1,
                           dtype="float32", crs=f"EPSG:{g.epsg}", compress="DEFLATE", predictor=3,
                           transform=rasterio.transform.Affine(1, 0, g.x0 + c0, 0, -1, g.y_top - r0)) as d:
            d.write(res.ground_sun_hours, 1)
        timings[k] = res.timings
    return {"tiles": timings}
