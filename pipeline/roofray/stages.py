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

STAGES = ["ingest", "fuse", "height", "solar", "shade", "irradiance", "export"]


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
    if stage == "export":
        base.append(SHARED / "colormaps.json")
    raw = DATA / "raw" / area.name
    deps = {
        "ingest": [],
        "fuse": [raw / "polygons.parquet", raw / "height_2023.tif"],
        "height": [DATA / "fuse" / area.name / "buildings.parquet"],
        "solar": [raw / "tmy.parquet"],
        "shade": sorted((DATA / "height" / area.name).glob("*/*"))
        + [DATA / "solar" / area.name / "sun.npz", DATA / "fuse" / area.name / "buildings.parquet"],
        "irradiance": sorted((DATA / "shade" / area.name).glob("*/cells.npz"))
        + sorted((DATA / "height" / area.name).glob("*/meta.json"))
        + [DATA / "solar" / area.name / "sun.npz", raw / "tmy.parquet"],
        "export": sorted((DATA / "irradiance" / area.name).glob("*/cells_irr.npz"))
        + sorted((DATA / "shade" / area.name).glob("*/*"))
        + sorted((DATA / "height" / area.name).glob("*/meta.json"))
        + sorted(raw.glob("tmy_meta.json"))  # optional: written by ingest, absent for synthetic TMYs
        + [DATA / "irradiance" / area.name / "buildings_irr.parquet", DATA / "fuse" / area.name / "buildings.parquet",
           DATA / "solar" / area.name / "sun.npz", raw / "tmy.parquet"],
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


def refresh_index() -> dict:
    """Rebuild `data/export/index.json` from all areas' manifests. Not a cached stage: it reads every area's
    export, so it runs after any `roofray run` (cli) instead of inside `stage_export`."""
    from roofray.export.artifacts import write_index

    root = DATA / "export"
    root.mkdir(parents=True, exist_ok=True)
    return write_index(root)


# ---------- stages ----------

def stage_ingest(area: Area) -> dict:
    from pyproj import Transformer

    from roofray.sources import earthengine as eeh
    from roofray.sources import pvgis

    out = stage_dir("raw", area.name)
    if area.is_synthetic:
        from roofray.sources import synthetic

        info = synthetic.write_raw(area, ingest_extent(area), out, area.utm_epsg)
        (out / "ingest.json").write_text(json.dumps(info, indent=2, default=str))
        return info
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
    from roofray.config import A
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
                  "est_floors": (sample["height_m"] / A("fuse.floor_height")).round(1), "observed_floors": ""}).to_csv(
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
    np.savez(out / "sun.npz", hours_s=sun.hours.as_unit("s").asi8,  # explicit unit: pandas 3 asi8 is µs, not ns
             zenith=sun.zenith.astype(np.float32), azimuth=sun.azimuth.astype(np.float32),
             patch=sun.patch, patch_vec=sun.patch_vec, patch_alt=sun.patch_alt, patch_az=sun.patch_az, dalt=sun.dalt,
             lat=lat, lon=lon)
    return {"n_patches": sun.n_patches, "dalt": sun.dalt}


def load_sun(area: Area):
    from roofray.solar.sun import SunTable

    z = np.load(DATA / "solar" / area.name / "sun.npz")
    return SunTable(pd.to_datetime(z["hours_s"], unit="s", utc=True), z["zenith"], z["azimuth"], z["patch"], z["patch_vec"],
                    z["patch_alt"], z["patch_az"], float(z["dalt"]))


def stage_shade(area: Area) -> dict:
    from roofray.height.tile import read
    from roofray.shade.engine import compute_shade, grid_north_azimuth

    b = pd.read_parquet(DATA / "fuse" / area.name / "buildings.parquet", columns=["id", "tile_key", "in_area"])
    sun = load_sun(area)
    timings = {}
    for tdir in sorted(p for p in (DATA / "height" / area.name).iterdir() if p.is_dir()):
        ht = read(tdir)
        k = tdir.name
        own = set(b.loc[(b["tile_key"] == k) & b["in_area"], "id"])
        own_idx = np.array([i for i, bid in ht.bid_map.items() if bid in own], dtype=np.uint32)
        r, c = np.nonzero(np.isin(ht.bid, own_idx))
        g = ht.grid
        grid_north_deg = grid_north_azimuth(g.x0 + g.cols / 2, g.y_top - g.rows / 2, g.epsg)
        res = compute_shade(ht.H, ht.bid, sun, g.core_px, (r.astype(np.int32), c.astype(np.int32)),
                            grid_north_deg=grid_north_deg)
        out = stage_dir("shade", area.name, k)
        np.savez(out / "cells.npz", cell_r=res.cell_r, cell_c=res.cell_c, bidx=ht.bid[res.cell_r, res.cell_c],
                 vis=res.vis, svf_h=res.svf_h, n_patches=res.n_patches)
        r0, c0, r1, c1 = g.core_px
        with rasterio.open(out / "ground_sunhours.tif", "w", driver="COG", width=c1 - c0, height=r1 - r0, count=1,
                           dtype="float32", crs=f"EPSG:{g.epsg}", compress="DEFLATE", predictor=3, nodata=np.nan,
                           transform=rasterio.transform.Affine(1, 0, g.x0 + c0, 0, -1, g.y_top - r0)) as d:
            d.write(res.ground_sun_hours, 1)
        timings[k] = {**res.timings, "grid_north_deg": round(grid_north_deg, 4)}
    return {"tiles": timings}


def stage_irradiance(area: Area) -> dict:
    from roofray.config import A
    from roofray.irradiance.poa import cell_irradiance, quantize_svf, sky_weights

    sun = load_sun(area)
    tmy = pd.read_parquet(DATA / "raw" / area.name / "tmy.parquet")
    tilt, az = float(A("panel.default_tilt")), float(A("panel.default_azimuth"))
    w_def = sky_weights(sun, tmy, tilt, az)
    w_hor = sky_weights(sun, tmy, 0.0, 180.0)
    out = stage_dir("irradiance", area.name)
    np.savez(out / "weights.npz", tilt=tilt, azimuth=az, beam_def=w_def.beam_patch, sky_def=w_def.sky,
             ground_def=w_def.ground, beam_hor=w_hor.beam_patch, sky_hor=w_hor.sky, ground_hor=w_hor.ground)

    rows = []
    for tdir in sorted(p for p in (DATA / "shade" / area.name).iterdir() if p.is_dir()):
        z = np.load(tdir / "cells.npz")
        meta = json.loads((DATA / "height" / area.name / tdir.name / "meta.json").read_text())
        id_of = {int(k): v for k, v in meta["bid_map"].items()}
        svf_u8 = quantize_svf(z["svf_h"])
        ci = cell_irradiance(z["vis"], svf_u8, int(z["n_patches"]), w_def, w_hor)
        np.savez(stage_dir("irradiance", area.name, tdir.name) / "cells_irr.npz", kwh_m2_yr=ci.annual,
                 kwh_m2_yr_horiz=ci.annual_horiz, shading_loss=ci.shading_loss, monthly_kwh_m2=ci.monthly,
                 svf_h_u8=svf_u8)
        df = pd.DataFrame({"bidx": z["bidx"], "kwh": ci.annual, "kwh_h": ci.annual_horiz, "loss": ci.shading_loss})
        g = df.groupby("bidx")
        agg = pd.DataFrame({
            "roof_cells": g.size(),
            "kwh_m2_yr_mean": g["kwh"].mean(),
            "kwh_m2_yr_p90": g["kwh"].quantile(0.9),
            "kwh_m2_yr_horiz_mean": g["kwh_h"].mean(),
            "shading_loss_mean": g["loss"].mean(),
            "poa_mwh_yr": g["kwh"].sum() / 1000.0,
        }).reset_index()
        agg.insert(0, "id", [id_of[int(i)] for i in agg["bidx"]])
        agg["tile_key"] = tdir.name
        rows.append(agg.drop(columns="bidx"))
    summary = pd.concat(rows, ignore_index=True) if rows else pd.DataFrame()
    summary.to_parquet(out / "buildings_irr.parquet")
    unshaded = float(w_def.unshaded_monthly().sum())
    return {"buildings": len(summary), "unshaded_kwh_m2_yr_default": round(unshaded, 1),
            "unshaded_kwh_m2_yr_horiz": round(float(w_hor.unshaded_monthly().sum()), 1),
            "ghi_kwh_m2_yr": round(float(tmy["ghi"].sum()) / 1000.0, 1),
            "median_kwh_m2_yr": round(float(summary["kwh_m2_yr_mean"].median()), 1) if len(summary) else None,
            "median_shading_loss": round(float(summary["shading_loss_mean"].median()), 4) if len(summary) else None}


def stage_export(area: Area) -> dict:
    import shutil
    import subprocess

    from roofray.config import A
    from roofray.export import binary
    from roofray.export.artifacts import chunk, render_tile_pngs, sun_blocks, usable_polygon

    out = DATA / "export" / area.name
    if out.exists():
        shutil.rmtree(out)  # export is fully derived; never leave stale chunks
    for d in ("chunks", "heatmap", "ground"):
        (out / d).mkdir(parents=True)

    sun = load_sun(area)
    raw = DATA / "raw" / area.name
    tmy = pd.read_parquet(raw / "tmy.parquet")
    tmy_meta = json.loads((raw / "tmy_meta.json").read_text()) if (raw / "tmy_meta.json").exists() else {}
    lat, lon = area.centroid
    sun_meta = {"area": area.name, "lat": lat, "lon": lon, "year_source": tmy_meta.get("source_years"),
                "pvgis_db": (tmy_meta.get("inputs", {}).get("meteo_data", {}) or {}).get("radiation_db"),
                "n_hours": len(sun.hours), "n_sub": sun.n_sub, "n_patches": sun.n_patches, "patch_dalt_deg": sun.dalt,
                "engine_version": ENGINE_VERSION, "time_start_utc": sun.hours[0].isoformat()}
    sun_bytes = binary.write(out / "sun.bin", "sun", sun_meta, sun_blocks(sun, tmy))

    b = gpd.read_parquet(DATA / "fuse" / area.name / "buildings.parquet").set_index("id")
    summary = pd.read_parquet(DATA / "irradiance" / area.name / "buildings_irr.parquet").set_index("id")
    setback, min_width = float(A("layout.setback")), float(A("layout.min_sliver_width"))
    n_chunks, chunk_bytes, kwh_all, gsh_all = 0, 0, [], []
    for tdir in sorted(p for p in (DATA / "shade" / area.name).iterdir() if p.is_dir()):
        k = tdir.name
        z = np.load(tdir / "cells.npz")
        irr = dict(np.load(DATA / "irradiance" / area.name / k / "cells_irr.npz"))
        meta = json.loads((DATA / "height" / area.name / k / "meta.json").read_text())
        gx0, gy_top = meta["origin_utm"]
        id_of = {int(kk): v for kk, v in meta["bid_map"].items()}
        cell_x = gx0 + z["cell_c"].astype(np.float64)
        cell_y = gy_top - z["cell_r"].astype(np.float64)
        order = np.argsort(z["bidx"], kind="stable")
        uniq, starts = np.unique(z["bidx"][order], return_index=True)
        for u, s0, s1 in zip(uniq, starts, list(starts[1:]) + [order.size]):
            sel = order[s0:s1]
            bid = id_of[int(u)]
            fp = b.loc[bid, "geometry"]
            cm, cb = chunk(bid, b.loc[bid], fp, usable_polygon(fp, setback, min_width), cell_x[sel], cell_y[sel], z["vis"][sel],
                           irr["svf_h_u8"][sel], {kk: irr[kk][sel] for kk in ("kwh_m2_yr", "shading_loss", "monthly_kwh_m2")},
                           int(z["n_patches"]), ENGINE_VERSION)
            chunk_bytes += binary.write(out / "chunks" / f"{bid}.bin", "chunk", cm, cb)
            n_chunks += 1

        r0, c0, r1, c1 = meta["core_px"]
        hm = np.full((r1 - r0, c1 - c0), np.nan, np.float32)
        hm[z["cell_r"] - r0, z["cell_c"] - c0] = irr["kwh_m2_yr"]
        kwh_all.append(irr["kwh_m2_yr"])
        tr = rasterio.transform.Affine(1, 0, gx0 + c0, 0, -1, gy_top - r0)
        with rasterio.open(out / "heatmap" / f"{k}.tif", "w", driver="COG", width=c1 - c0, height=r1 - r0, count=1,
                           dtype="float32", crs=meta["crs"], transform=tr, nodata=np.nan, compress="DEFLATE",
                           predictor=3) as d:
            d.write(hm, 1)
        shutil.copy(tdir / "ground_sunhours.tif", out / "ground" / f"{k}.tif")
        with rasterio.open(tdir / "ground_sunhours.tif") as d:
            gsh_all.append(d.read(1).ravel()[::97])

    # all buildings in the compute extent: the browser casts shadows from out-of-area neighbours too
    gj = b[["height_m", "height_conf", "geometry"]].join(summary.drop(columns="tile_key"))
    gj["in_area"] = gj.index.isin(summary.index)
    gj = gpd.GeoDataFrame(gj, geometry="geometry", crs=b.crs).to_crs(4326).reset_index()
    for c in gj.columns:
        if gj[c].dtype.kind == "f":
            gj[c] = gj[c].astype(np.float64).round(3)  # float32 would print its noise (43.320999)
    gj.to_file(out / "buildings.geojson", driver="GeoJSON")

    kwh = np.concatenate(kwh_all) if kwh_all else np.zeros(1)
    gsh = np.concatenate(gsh_all) if gsh_all else np.zeros(1)
    legend = {"kwh_m2_yr": [round(float(np.percentile(kwh, 2)), 1), round(float(np.percentile(kwh, 98)), 1)],
              "ground_sun_hours": [round(float(np.nanpercentile(gsh, 2)), 1), round(float(np.nanpercentile(gsh, 98)), 1)]}
    colormaps = {"heatmap": "solar", "ground": "sunhours"}
    render_tile_pngs(out, legend, colormaps)

    pmtiles = {"buildings": "skipped: tippecanoe not installed", "heatmap": "skipped: raster PMTiles not implemented"}
    if shutil.which("tippecanoe"):
        subprocess.run(["tippecanoe", "-o", str(out / "buildings.pmtiles"), "-Z13", "-z17", "-l", "buildings",
                        "--force", "--no-tile-size-limit", str(out / "buildings.geojson")], check=True)
        pmtiles["buildings"] = "buildings.pmtiles"

    manifest = {
        "area": area.name, "engine_version": ENGINE_VERSION, "bbox_wgs84": list(area.bbox_wgs84),
        "synthetic": area.is_synthetic, "centroid_latlon": list(area.centroid),
        "tiles": sorted(p.stem for p in (out / "heatmap").glob("*.tif")), "n_buildings": len(gj),
        "n_in_area": int(gj["in_area"].sum()), "n_chunks": n_chunks,
        "files": {"sun": "sun.bin", "chunks": "chunks/{id}.bin", "buildings": "buildings.geojson",
                  "heatmap": "heatmap/{tile}.png", "ground": "ground/{tile}.png", "heatmap_cog": "heatmap/{tile}.tif",
                  "ground_cog": "ground/{tile}.tif", "pmtiles": pmtiles},
        "legend": legend, "colormaps": colormaps,
        "utm_epsg": area.utm_epsg,
        "panel_default": {"tilt": A("panel.default_tilt"), "azimuth": A("panel.default_azimuth")},
        "assumptions_sha256": hashlib.sha256((SHARED / "assumptions.json").read_bytes()).hexdigest(),
        "sources": {"tmy": tmy_meta.get("source"), "pvgis_db": sun_meta["pvgis_db"],
                    "attribution": (["Synthetic buildings (RoofRay demo generator)"] if area.is_synthetic else
                                    ["Google Open Buildings v3 (CC BY 4.0)", "Open Buildings 2.5D Temporal (CC BY 4.0)"])
                                   + ["PVGIS © European Union"]},
        "sizes_bytes": {"sun": sun_bytes, "chunks": chunk_bytes},
    }
    (out / "manifest.json").write_text(json.dumps(manifest, indent=2, default=str))
    return {"n_chunks": n_chunks, "sun_bytes": sun_bytes, "chunk_bytes": chunk_bytes, "pmtiles": pmtiles,
            "legend": manifest["legend"]}
