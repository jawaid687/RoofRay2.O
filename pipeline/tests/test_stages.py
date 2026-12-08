"""End-to-end: synthetic raw inputs → fuse → height → solar → shade, in a temp data dir."""

import json

import geopandas as gpd
import numpy as np
import pandas as pd
import pytest
import rasterio
from shapely.geometry import box

import roofray.config as config
import roofray.stages as stages
from roofray.config import Area
from roofray.shade.sweep import unpack_bits


@pytest.fixture
def env(tmp_path, monkeypatch):
    data = tmp_path / "data"
    areas = tmp_path / "areas"
    areas.mkdir()
    for mod in (config, stages):
        monkeypatch.setattr(mod, "DATA", data)
    monkeypatch.setattr(stages, "AREAS_DIR", areas)
    # tiny bbox inside one z15 tile in Dhanmondi
    a = Area(name="testarea", bbox_wgs84=(90.3760, 23.7465, 90.3820, 23.7505))
    (areas / "testarea.yaml").write_text("name: testarea\n")
    return a, data


def _write_raw(a: Area, data):
    ext = stages.ingest_extent(a)
    raw = data / "raw" / a.name
    raw.mkdir(parents=True)
    # a 60 m tower directly south of a 12 m house, plus a lone 9 m house ~290 m NE (only very low western sun is blocked)
    from pyproj import Transformer

    lat, lon = a.centroid
    cx, cy = (round(v) for v in Transformer.from_crs(4326, 32646, always_xy=True).transform(lon, lat))
    rects = {"house": (cx - 10, cy + 5, cx + 10, cy + 25, 12.0),
             "tower": (cx - 10, cy - 25, cx + 10, cy - 5, 60.0),
             "lone": (cx + 240, cy + 140, cx + 260, cy + 160, 9.0)}
    H = np.zeros((ext.rows, ext.cols), np.float32)
    for x0, y0, x1, y1, h in rects.values():
        H[int(ext.y_top - y1):int(ext.y_top - y0), int(x0 - ext.x0):int(x1 - ext.x0)] = h
    with rasterio.open(raw / "height_2023.tif", "w", driver="GTiff", width=ext.cols, height=ext.rows, count=2,
                       dtype="float32", crs="EPSG:32646", transform=ext.transform) as d:
        d.write(np.stack([H, (H > 0).astype(np.float32)]))
    gdf = gpd.GeoDataFrame({"confidence": [0.9] * 3, "area_in_meters": [400.0] * 3},
                           geometry=[box(*r[:4]) for r in rects.values()], crs=32646).to_crs(4326)
    gdf.to_parquet(raw / "polygons.parquet")
    import pvlib

    from roofray.solar.sun import hour_starts

    hours = hour_starts()
    cs = pvlib.location.Location(*a.centroid).get_clearsky(hours + pd.Timedelta(minutes=30), model="ineichen")
    pd.DataFrame({"ghi": cs["ghi"].to_numpy(), "dni": cs["dni"].to_numpy(), "dhi": cs["dhi"].to_numpy(),
                  "temp": 25.0, "wind": 1.0}, index=hours).astype("float32").to_parquet(raw / "tmy.parquet")
    return rects


def test_pipeline_stages_end_to_end(env):
    a, data = env
    _write_raw(a, data)
    for s in ["fuse", "height", "solar", "shade", "irradiance", "export"]:
        stages.run_stage(s, a)
    b = gpd.read_parquet(data / "fuse" / a.name / "buildings.parquet")
    assert sorted(b["height_m"].round().tolist()) == [9.0, 12.0, 60.0]

    tiles = list((data / "shade" / a.name).iterdir())
    assert len(tiles) == 1
    z = np.load(tiles[0] / "cells.npz")
    meta = json.loads((data / "height" / a.name / tiles[0].name / "meta.json").read_text())
    id_of = {int(k): v for k, v in meta["bid_map"].items()}
    hmap = dict(zip(b["id"], b["height_m"]))
    cell_h = np.array([hmap[id_of[int(i)]] for i in z["bidx"]])
    frac_lit = unpack_bits(z["vis"], int(z["n_patches"])).mean(axis=1)
    # house (12 m) sits in the tower's winter shadow → fewer lit patches than the lone house
    assert frac_lit[cell_h == 12].mean() < frac_lit[cell_h == 9].mean() - 0.05
    assert z["svf_h"][cell_h == 12].mean() < z["svf_h"][cell_h == 9].mean()
    with rasterio.open(tiles[0] / "ground_sunhours.tif") as d:
        gs = d.read(1)
    assert 4000 < np.nanpercentile(gs, 50) < 4500  # open ground: ~all daylight hours
    r0, c0 = meta["core_px"][:2]
    assert np.isnan(gs[z["cell_r"] - r0, z["cell_c"] - c0]).all()  # roofs are nodata in the ground layer

    # irradiance: shaded house loses energy vs the lone house; per-building summary written
    irr = np.load(data / "irradiance" / a.name / tiles[0].name / "cells_irr.npz")
    assert irr["kwh_m2_yr"].shape == (z["vis"].shape[0],)
    assert irr["kwh_m2_yr"][cell_h == 12].mean() < irr["kwh_m2_yr"][cell_h == 9].mean() * 0.97
    assert irr["shading_loss"][cell_h == 12].mean() > irr["shading_loss"][cell_h == 9].mean() + 0.02
    assert (irr["kwh_m2_yr_horiz"] < irr["kwh_m2_yr"]).mean() > 0.9  # south tilt beats flat almost everywhere
    s = pd.read_parquet(data / "irradiance" / a.name / "buildings_irr.parquet")
    assert set(s["id"]) == set(b["id"]) and (s["roof_cells"] > 300).all()

    # export: one chunk per building, decodable, consistent with the irradiance outputs
    from roofray.export.binary import read as read_bin

    ex = data / "export" / a.name
    man = json.loads((ex / "manifest.json").read_text())
    assert man["n_chunks"] == 3 and man["tiles"] == [tiles[0].name]
    hdr, sb = read_bin(ex / "sun.bin")
    assert hdr["meta"]["n_patches"] == int(z["n_patches"]) and sb["ghi"].shape == (8760,)
    from roofray.solar.sun import CANONICAL_YEAR

    assert hdr["meta"]["time_start_utc"].startswith(f"{CANONICAL_YEAR}-01-01")  # round-trip through sun.npz
    assert stages.load_sun(a).hours[-1] == pd.Timestamp(f"{CANONICAL_YEAR}-12-31 23:00", tz="UTC")
    mon = irr["monthly_kwh_m2"].mean(axis=0)
    assert (mon > 60).all(), mon  # every month gets energy (bug: all of it landed in January)
    assert abs(mon.sum() - irr["kwh_m2_yr"].mean()) < 1e-3 * mon.sum()
    assert sb["dni_extra"].max() - sb["dni_extra"].min() > 80  # Earth–Sun distance varies ~±3.3 %
    tot = 0
    for bid in b["id"]:
        h, blk = read_bin(ex / "chunks" / f"{bid}.bin")
        assert h["meta"]["n_cells"] == blk["vis"].shape[0] and h["meta"]["usable_utm"][0][0]
        x0, y0 = h["meta"]["origin_utm"]
        ij = blk["cell_ij"].astype(float)
        fp = b.set_index("id").loc[bid, "geometry"].buffer(0.75)
        import shapely

        assert shapely.contains_xy(fp, x0 + ij[:, 0] + 0.5, y0 - ij[:, 1] - 0.5).all()
        assert abs(h["meta"]["n_cells"] - b.set_index("id").loc[bid, "geometry"].area) < 0.1 * h["meta"]["n_cells"] + 5
        tot += h["meta"]["n_cells"]
    assert tot == z["vis"].shape[0]
    gj = gpd.read_file(ex / "buildings.geojson")
    assert len(gj) == 3 and "kwh_m2_yr_mean" in gj.columns and gj.crs.to_epsg() == 4326
    assert gj["in_area"].all()
    raw_gj = json.loads((ex / "buildings.geojson").read_text())
    assert all(len(repr(f["properties"]["height_m"]).split(".")[-1]) <= 3 for f in raw_gj["features"])  # no float32 noise
    for layer in ("heatmap", "ground"):
        png = ex / layer / f"{tiles[0].name}.png"
        with rasterio.open(png) as d:
            assert d.count == 4 and d.width == 1024 and d.read(4).any()
    assert man["colormaps"] == {"heatmap": "solar", "ground": "sunhours"} and man["synthetic"] is False
    stages.refresh_index()
    idx = json.loads((data / "export" / "index.json").read_text())
    assert [x["area"] for x in idx["areas"]] == [a.name]

    # caching: second run skips
    mtime = (tiles[0] / "cells.npz").stat().st_mtime
    stages.run_stage("shade", a)
    assert (tiles[0] / "cells.npz").stat().st_mtime == mtime


def test_export_reruns_when_only_height_meta_changes(env):
    """Every file a stage reads must be in _inputs(), or the cache serves stale output."""
    a, data = env
    _write_raw(a, data)
    for s in ["fuse", "height", "solar", "shade", "irradiance", "export"]:
        stages.run_stage(s, a)
    man = data / "export" / a.name / "manifest.json"
    t0 = man.stat().st_mtime_ns
    stages.run_stage("export", a)
    assert man.stat().st_mtime_ns == t0  # cached
    meta = next((data / "height" / a.name).glob("*/meta.json"))
    meta.write_text(meta.read_text() + "\n")
    stages.run_stage("export", a)
    assert man.stat().st_mtime_ns != t0  # re-ran


def test_shade_reruns_when_only_buildings_change(env):
    """stage_shade reads buildings.parquet (in_area / tile_key) — it must be a declared input."""
    a, data = env
    _write_raw(a, data)
    for s in ["fuse", "height", "solar", "shade"]:
        stages.run_stage(s, a)
    cells = next((data / "shade" / a.name).glob("*/cells.npz"))
    t0 = cells.stat().st_mtime_ns
    n0 = np.load(cells)["vis"].shape[0]
    p = data / "fuse" / a.name / "buildings.parquet"
    b = gpd.read_parquet(p)
    b.loc[b["height_m"].round() == 9, "in_area"] = False  # drop the lone house from the area only
    b.to_parquet(p)
    stages.run_stage("shade", a)
    assert cells.stat().st_mtime_ns != t0
    assert np.load(cells)["vis"].shape[0] < n0  # lone house's roof cells no longer computed
