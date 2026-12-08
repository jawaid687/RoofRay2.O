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
    assert len(meta["usable_utm"]) == 1 and len(meta["usable_utm"][0]) == 1  # one polygon, no holes
    usable = np.array(meta["usable_utm"][0][0])
    assert usable[:, 0].min() == pytest.approx(1001.3) and usable[:, 1].max() == pytest.approx(2007.0)
    _, out = decode(encode("chunk", meta, blocks))
    assert out["monthly_kwh_m2"].shape == (n, 12)


def test_polygons_export_keeps_parts_and_holes():
    """usable_utm / footprint_utm carry every part and every courtyard (schema binary_container.md)."""
    from roofray.export.artifacts import _polygons

    court = box(0, 0, 20, 20).difference(box(8, 8, 12, 12))
    u = usable_polygon(court, 1.0, 2.0)
    out = _polygons(u)
    assert len(out) == 1 and len(out[0]) == 2  # exterior + courtyard (grown by the setback)
    hole = np.array(out[0][1])
    assert hole[:, 0].min() == pytest.approx(7.0) and hole[:, 0].max() == pytest.approx(13.0)
    two = usable_polygon(unary_union([box(0, 0, 10, 10), box(20, 0, 30, 10)]), 1.0, 2.0)
    assert len(_polygons(two)) == 2
    assert out[0][0][0] == out[0][0][-1]  # closed rings
    assert _polygons(box(0, 0, 1, 1).buffer(-2)) == []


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


def test_colorize_endpoints_and_nan():
    from roofray.export.artifacts import colorize, load_colormap

    cm = load_colormap("solar")
    rgba = colorize(np.array([np.nan, 0.0, 100.0, 1e9]), cm, 0.0, 100.0)
    assert rgba[0, 3] == 0 and (rgba[1:, 3] == 255).all()
    assert tuple(rgba[1, :3]) == tuple(cm[0, 1:].astype(int))  # lo → first stop
    assert tuple(rgba[2, :3]) == tuple(cm[-1, 1:].astype(int))  # hi → last stop
    assert tuple(rgba[3, :3]) == tuple(rgba[2, :3])  # clamped


def test_tile_png_georeferencing(tmp_path):
    """A 6×6 m block of value at a known lon/lat must land at the matching pixel of the Web Mercator tile PNG."""
    import math

    import rasterio
    from pyproj import Transformer
    from rasterio.transform import Affine

    from roofray.export.artifacts import PNG_PX, load_colormap, tile_png
    from roofray.tiles import lonlat_to_tile, mercator_xy, tile_bounds_lonlat

    lon, lat = 90.3790, 23.7500
    z, (x, y) = 15, lonlat_to_tile(lon, lat, 15)
    ux, uy = Transformer.from_crs(4326, 32646, always_xy=True).transform(lon, lat)
    x0, y_top = math.floor(ux) - 600, math.floor(uy) + 600
    a = np.full((1200, 1200), np.nan, np.float32)
    a[597:603, 597:603] = 50.0  # centred on (ux, uy) ± 3 m
    tif = tmp_path / "t.tif"
    with rasterio.open(tif, "w", driver="GTiff", width=1200, height=1200, count=1, dtype="float32", crs="EPSG:32646",
                       transform=Affine(1, 0, x0, 0, -1, y_top), nodata=np.nan) as d:
        d.write(a, 1)
    tile_png(tif, (z, x, y), tmp_path / "t.png", load_colormap("solar"), 0.0, 100.0)
    with rasterio.open(tmp_path / "t.png") as d:
        alpha = d.read(4)
    rr, cc = np.nonzero(alpha)
    lon0, lat0, lon1, lat1 = tile_bounds_lonlat(z, x, y)
    merc = lambda la: mercator_xy(0.0, la)[1]  # noqa: E731
    col = (lon - lon0) / (lon1 - lon0) * PNG_PX
    row = (merc(lat1) - merc(lat)) / (merc(lat1) - merc(lat0)) * PNG_PX
    px_m = (lon1 - lon0) / PNG_PX * 111320 * math.cos(math.radians(lat))
    assert abs(cc.mean() + 0.5 - col) * px_m < 1.0 and abs(rr.mean() + 0.5 - row) * px_m < 1.0, (cc.mean(), col, rr.mean(), row)
    assert 25 < rr.size < 60  # ≈ 36 m² at ~1 m/px
