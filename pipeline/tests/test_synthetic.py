"""Synthetic demo source: plausible city, and ingest works offline (clear-sky fallback)."""

import geopandas as gpd
import numpy as np
import rasterio

import roofray.config as config
import roofray.stages as stages
from roofray.config import Area
from roofray.sources import pvgis, synthetic


def test_city_polygons_plausible():
    c = synthetic.city_polygons(0, 0, 600, 600, seed=1)
    assert 150 < len(c) < 600
    # no two footprints overlap
    sidx = c.sindex
    pairs = sidx.query(c.geometry, predicate="overlaps")
    assert pairs.shape[1] == 0
    assert c["height_m"].between(6, 70).all()
    assert 0.05 < (c["height_m"] > 40).mean() < 0.2  # a few towers
    assert c.area.min() > 36


def test_synthetic_ingest_offline(tmp_path, monkeypatch):
    for mod in (config, stages):
        monkeypatch.setattr(mod, "DATA", tmp_path)

    def offline(*a, **k):
        raise ConnectionError("offline")

    monkeypatch.setattr(pvgis, "fetch_tmy", offline)
    a = Area(name="demo_t", bbox_wgs84=(90.3760, 23.7465, 90.3820, 23.7505), source="synthetic")
    info = stages.stage_ingest(a)
    raw = tmp_path / "raw" / "demo_t"
    assert info["synthetic"] and "clear-sky" in info["tmy"]
    p = gpd.read_parquet(raw / "polygons.parquet")
    assert len(p) == info["buildings"] and p.crs.to_epsg() == 4326
    with rasterio.open(raw / "height_2023.tif") as d:
        H, P = d.read(1), d.read(2)
    assert np.isfinite(H).all() and ((H > 0) == (P > 0)).mean() > 0.999
    assert 0.2 < P.mean() < 0.6  # built-up fraction
