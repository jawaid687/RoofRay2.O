import geopandas as gpd
import numpy as np
from rasterio.transform import Affine
from shapely.geometry import box

from roofray.config import load_area
from roofray.height.fuse import fuse
from roofray.height.tile import LOD1Prisms, read, write
from roofray.tiles import Grid, lonlat_to_tile, tile_bounds_lonlat, tile_grid


def test_tile_grid_covers_tile_with_buffer():
    a = load_area("dhanmondi")
    lat, lon = a.centroid
    z, x, y = 15, *lonlat_to_tile(lon, lat, 15)
    b = tile_bounds_lonlat(z, x, y)
    assert b[0] <= lon <= b[2] and b[1] <= lat <= b[3]
    g = tile_grid(z, x, y, 300)
    r0, c0, r1, c1 = g.core_px
    assert r0 == c0 == 300 and g.rows - r1 == 300 and g.cols - c1 == 300
    assert 1000 < (c1 - c0) < 1250 and 1000 < (r1 - r0) < 1250  # z15 at 23.8°N ≈ 1.12 km


def _synthetic():
    a = load_area("dhanmondi")
    x0, y_top = 230000.0, 2628000.0
    tr = Affine(1, 0, x0, 0, -1, y_top)
    H = np.zeros((100, 100), np.float32)
    P = np.zeros_like(H)
    H[10:30, 10:40] = 18.0  # building A: 18 m
    H[12, 12] = 60.0  # one outlier pixel near the edge (removed by erosion)
    H[50:80, 50:70] = 31.0
    H[60:65, 55:60] = 33.0  # building B: mostly 31 m
    P[H > 0] = 1.0
    polys = [box(x0 + 10, y_top - 30, x0 + 40, y_top - 10), box(x0 + 50, y_top - 80, x0 + 70, y_top - 50),
             box(x0 + 80, y_top - 90, x0 + 90, y_top - 80),  # C: no pixels → fallback
             box(x0 + 1, y_top - 3, x0 + 4, y_top - 1)]  # D: < 20 m² → dropped
    gdf = gpd.GeoDataFrame({"confidence": [0.9, 0.8, 0.75, 0.9], "area_in_meters": [600, 600, 100, 6]},
                           geometry=polys, crs=a.utm_epsg).to_crs(4326)
    return a, gdf, H, P, tr


def test_fuse_median_and_fallback():
    a, gdf, H, P, tr = _synthetic()
    b = fuse(gdf, H, P, tr, a).sort_values("area_m2", ascending=False).reset_index(drop=True)
    assert len(b) == 3
    assert b.loc[0, "height_m"] == 18.0 or b.loc[1, "height_m"] == 18.0
    hs = sorted(b["height_m"].tolist())
    assert hs == [12.0, 18.0, 31.0]  # fallback 3 m × 4 floors
    fb = b[b["height_flag"] == "no_pixels"]
    assert len(fb) == 1 and fb["height_conf"].iloc[0] == 0
    assert b["id"].is_unique


def test_lod1_rasterize_roundtrip(tmp_path):
    a, gdf, H, P, tr = _synthetic()
    b = fuse(gdf, H, P, tr, a)
    g = Grid(230000.0, 2628000.0, 100, 100, 1.0, (0, 0, 100, 100), 32646)
    ht = LOD1Prisms(b).rasterize(g, (15, 0, 0))
    assert (ht.H[10:30, 10:40] == 18.0).all() and ht.H[0, 0] == 0
    assert set(np.unique(ht.bid)) == {0, 1, 2, 3}
    write(ht, tmp_path)
    back = read(tmp_path)
    np.testing.assert_array_equal(back.H, ht.H)
    np.testing.assert_array_equal(back.bid, ht.bid)
    assert back.bid_map == ht.bid_map
