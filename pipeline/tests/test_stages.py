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
    a = Area(name="testarea", bbox_wgs84=(90.3740, 23.7440, 90.3760, 23.7460))
    (areas / "testarea.yaml").write_text("name: testarea\n")
    return a, data


def _write_raw(a: Area, data):
    ext = stages.ingest_extent(a)
    raw = data / "raw" / a.name
    raw.mkdir(parents=True)
    # a 60 m tower directly south of a 12 m house, plus a lone 9 m house
    from pyproj import Transformer

    lat, lon = a.centroid
    cx, cy = (round(v) for v in Transformer.from_crs(4326, 32646, always_xy=True).transform(lon, lat))
    rects = {"house": (cx - 10, cy + 5, cx + 10, cy + 25, 12.0),
             "tower": (cx - 10, cy - 25, cx + 10, cy - 5, 60.0),
             "lone": (cx + 60, cy - 10, cx + 80, cy + 10, 9.0)}
    H = np.zeros((ext.rows, ext.cols), np.float32)
    for x0, y0, x1, y1, h in rects.values():
        H[int(ext.y_top - y1):int(ext.y_top - y0), int(x0 - ext.x0):int(x1 - ext.x0)] = h
    with rasterio.open(raw / "height_2023.tif", "w", driver="GTiff", width=ext.cols, height=ext.rows, count=2,
                       dtype="float32", crs="EPSG:32646", transform=ext.transform) as d:
        d.write(np.stack([H, (H > 0).astype(np.float32)]))
    gdf = gpd.GeoDataFrame({"confidence": [0.9] * 3, "area_in_meters": [400.0] * 3},
                           geometry=[box(*r[:4]) for r in rects.values()], crs=32646).to_crs(4326)
    gdf.to_parquet(raw / "polygons.parquet")
    pd.DataFrame({"ghi": [0.0]}).to_parquet(raw / "tmy.parquet")
    return rects


def test_pipeline_stages_end_to_end(env):
    a, data = env
    _write_raw(a, data)
    for s in ["fuse", "height", "solar", "shade"]:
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
    assert 4000 < np.percentile(gs, 50) < 4500  # open ground: ~all daylight hours

    # caching: second run skips
    mtime = (tiles[0] / "cells.npz").stat().st_mtime
    stages.run_stage("shade", a)
    assert (tiles[0] / "cells.npz").stat().st_mtime == mtime
