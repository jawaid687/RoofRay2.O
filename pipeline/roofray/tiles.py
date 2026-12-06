"""Web Mercator tile keys and the 1 m UTM compute grid for a tile.

Tile key: z15 x/y (XYZ, y down). A building belongs to the tile containing its
centroid. Compute grid = tile bounds projected to UTM, snapped outward to whole
metres, plus a buffer on every side (shared/schemas/height_tile.md).
"""

from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np
from pyproj import Transformer


def lonlat_to_tile(lon: float, lat: float, z: int) -> tuple[int, int]:
    n = 2**z
    x = int((lon + 180.0) / 360.0 * n)
    lat_r = math.radians(lat)
    y = int((1.0 - math.asinh(math.tan(lat_r)) / math.pi) / 2.0 * n)
    return x, y


def tile_bounds_lonlat(z: int, x: int, y: int) -> tuple[float, float, float, float]:
    """(lon_min, lat_min, lon_max, lat_max)."""
    n = 2**z

    def lat_of(yy: int) -> float:
        return math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * yy / n))))

    return x / n * 360.0 - 180.0, lat_of(y + 1), (x + 1) / n * 360.0 - 180.0, lat_of(y)


def tiles_for_bbox(bbox: tuple[float, float, float, float], z: int) -> list[tuple[int, int, int]]:
    x0, y1 = lonlat_to_tile(bbox[0], bbox[1], z)
    x1, y0 = lonlat_to_tile(bbox[2], bbox[3], z)
    return [(z, x, y) for x in range(x0, x1 + 1) for y in range(y0, y1 + 1)]


def tile_key(z: int, x: int, y: int) -> str:
    return f"{z}_{x}_{y}"


def parse_tile_key(key: str) -> tuple[int, int, int]:
    z, x, y = (int(v) for v in key.split("_"))
    return z, x, y


WEB_MERCATOR_R = 6378137.0  # EPSG:3857 sphere radius (m)


def mercator_xy(lon: float, lat: float) -> tuple[float, float]:
    """EPSG:4326 → EPSG:3857 metres."""
    return math.radians(lon) * WEB_MERCATOR_R, math.log(math.tan(math.pi / 4 + math.radians(lat) / 2)) * WEB_MERCATOR_R


@dataclass(frozen=True)
class Grid:
    """North-up 1 m grid. Row 0 is the north edge."""

    x0: float  # west edge (UTM easting)
    y_top: float  # north edge (UTM northing)
    rows: int
    cols: int
    cell_m: float
    core_px: tuple[int, int, int, int]  # row0, col0, row1, col1 (exclusive)
    epsg: int

    @property
    def transform(self):
        from rasterio.transform import Affine

        return Affine(self.cell_m, 0, self.x0, 0, -self.cell_m, self.y_top)

    @property
    def shape(self) -> tuple[int, int]:
        return self.rows, self.cols

    def cell_centers(self) -> tuple[np.ndarray, np.ndarray]:
        xs = self.x0 + (np.arange(self.cols) + 0.5) * self.cell_m
        ys = self.y_top - (np.arange(self.rows) + 0.5) * self.cell_m
        return xs, ys


def tile_grid(z: int, x: int, y: int, buffer_m: float, epsg: int = 32646, cell_m: float = 1.0) -> Grid:
    lon0, lat0, lon1, lat1 = tile_bounds_lonlat(z, x, y)
    tr = Transformer.from_crs(4326, epsg, always_xy=True)
    # tile edges are not straight in UTM; densify and take the envelope
    t = np.linspace(0, 1, 33)
    lons = np.concatenate([lon0 + (lon1 - lon0) * t, np.full_like(t, lon1), lon1 - (lon1 - lon0) * t, np.full_like(t, lon0)])
    lats = np.concatenate([np.full_like(t, lat0), lat0 + (lat1 - lat0) * t, np.full_like(t, lat1), lat1 - (lat1 - lat0) * t])
    ex, ny = tr.transform(lons, lats)
    cx0, cx1 = math.floor(min(ex)), math.ceil(max(ex))
    cy0, cy1 = math.floor(min(ny)), math.ceil(max(ny))
    b = int(math.ceil(buffer_m))
    gx0, gy_top = cx0 - b, cy1 + b
    cols = int(round((cx1 - cx0 + 2 * b) / cell_m))
    rows = int(round((cy1 - cy0 + 2 * b) / cell_m))
    core = (b, b, b + int(cy1 - cy0), b + int(cx1 - cx0))
    return Grid(float(gx0), float(gy_top), rows, cols, cell_m, core, epsg)
