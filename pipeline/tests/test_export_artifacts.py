import numpy as np
import pandas as pd
import pytest
from shapely.geometry import box
from shapely.ops import unary_union

from roofray.export.artifacts import chunk, sun_blocks, usable_polygon
from roofray.export.binary import decode, encode
from roofray.solar.sun import build_sun_table, hour_starts


def test_sun_blocks_shapes_and_airmass():
    sun = build_sun_table(23.746, 90.376)
    tmy = pd.DataFrame({k: np.ones(8760) for k in ("ghi", "dni", "dhi", "temp", "wind")}, index=hour_starts())
    b = sun_blocks(sun, tmy)
    assert b["zenith"].shape == (8760, 4) and b["patch"].dtype == np.int16
    assert b["patch_vec"].shape == (sun.n_patches, 3)
    night = (b["patch"] < 0).all(axis=1)
    assert (b["airmass"][night] == 0).all()
    day = (b["patch"] >= 0).all(axis=1)
    assert (b["airmass"][day] >= 1.0).all() and b["airmass"][day].max() < 40
    assert 1300 < b["dni_extra"].min() < b["dni_extra"].max() < 1420
    decode(encode("sun", {}, b))  # all dtypes allowed


def test_chunk_cell_offsets_and_usable():
    fp = box(1000.3, 2000.2, 1010.0, 2008.0)  # 9.7 × 7.8 m
    xs, ys = np.meshgrid(np.arange(1000, 1010), np.arange(2008, 2000, -1))  # west / north cell edges
    cx, cy = xs.ravel().astype(float), ys.ravel().astype(float)
    n = cx.size
    irr = {"kwh_m2_yr": np.ones(n), "shading_loss": np.zeros(n), "monthly_kwh_m2": np.ones((n, 12))}
    row = pd.Series({"height_m": 12.0, "height_conf": 0.8})
    meta, blocks = chunk("b1", row, fp, usable_polygon(fp, 1.0, 2.0), cx, cy, np.zeros((n, 2), np.uint32), np.full(n, 200, np.uint8), irr, 40, "t")
    assert meta["origin_utm"] == [1000.0, 2008.0]
    ij = blocks["cell_ij"]
    assert ij[:, 0].min() == 0 and ij[:, 0].max() == 9 and ij[:, 1].min() == 0 and ij[:, 1].max() == 7
    # cell centre from (i, j) reproduces the input centres
    np.testing.assert_allclose(meta["origin_utm"][0] + ij[:, 0] + 0.5, cx + 0.5)
    np.testing.assert_allclose(meta["origin_utm"][1] - ij[:, 1] - 0.5, cy - 0.5)
    usable = np.array(meta["usable_utm"])
    assert usable[:, 0].min() == pytest.approx(1001.3) and usable[:, 1].max() == pytest.approx(2007.0)
    _, out = decode(encode("chunk", meta, blocks))
    assert out["monthly_kwh_m2"].shape == (n, 12)


def test_usable_polygon_drops_slivers():
    main = box(0, 0, 10, 10)
    tail = box(10, 4, 30, 6.5)  # 2.5 m wide → 0.5 m after a 1 m setback → sliver
    u = usable_polygon(unary_union([main, tail]), 1.0, 2.0)
    assert u.bounds == pytest.approx((1, 1, 9, 9))  # tail gone, main roof keeps square corners
    assert u.area == pytest.approx(64.0)
    wide = box(10, 3, 30, 7)  # 4 m wide → exactly 2 m after setback → kept (only < 2 m is dropped)
    u2 = usable_polygon(unary_union([main, wide]), 1.0, 2.0)
    assert u2.bounds[2] == pytest.approx(29.0)
    assert usable_polygon(box(0, 0, 1.5, 10), 1.0, 2.0).is_empty  # too narrow for any setback
