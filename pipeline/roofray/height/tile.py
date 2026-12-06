"""Height tiles — the geometry contract (shared/schemas/height_tile.md).

`HeightSource` produces (H, bid, bid_map) for a grid. `LOD1Prisms` rasterizes flat-roof
prisms today; `DSMRaster` / ML sources implement the same interface later.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol

import geopandas as gpd
import numpy as np
import rasterio
from rasterio import features

from roofray.tiles import Grid

CONTRACT_VERSION = 1


@dataclass
class HeightTile:
    grid: Grid
    H: np.ndarray  # float32 [rows, cols], m above ground
    bid: np.ndarray  # uint32 [rows, cols], 0 = ground
    bid_map: dict[int, str]  # raster index → building id
    source: str
    tile: tuple[int, int, int]


class HeightSource(Protocol):
    name: str

    def rasterize(self, grid: Grid, tile: tuple[int, int, int]) -> HeightTile: ...


class LOD1Prisms:
    name = "lod1_ob25d_2023"

    def __init__(self, buildings: gpd.GeoDataFrame):
        self.b = buildings

    def rasterize(self, grid: Grid, tile: tuple[int, int, int]) -> HeightTile:
        x1 = grid.x0 + grid.cols * grid.cell_m
        y0 = grid.y_top - grid.rows * grid.cell_m
        sub = self.b.cx[grid.x0 : x1, y0 : grid.y_top].sort_values("height_m")  # tallest drawn last wins
        bid_map = {i + 1: bid for i, bid in enumerate(sub["id"])}
        shape = grid.shape
        if len(sub) == 0:
            return HeightTile(grid, np.zeros(shape, np.float32), np.zeros(shape, np.uint32), {}, self.name, tile)
        idx = features.rasterize(
            ((g, i + 1) for i, g in enumerate(sub.geometry)), out_shape=shape, transform=grid.transform, fill=0, dtype="uint32"
        )
        heights = np.concatenate([[0.0], sub["height_m"].to_numpy(np.float32)]).astype(np.float32)
        return HeightTile(grid, heights[idx], idx, bid_map, self.name, tile)


def write(ht: HeightTile, out_dir: Path) -> None:
    out_dir.mkdir(parents=True, exist_ok=True)
    g = ht.grid
    common = dict(driver="COG", width=g.cols, height=g.rows, count=1, crs=f"EPSG:{g.epsg}", transform=g.transform,
                  compress="DEFLATE", blocksize=512)
    with rasterio.open(out_dir / "height.tif", "w", dtype="float32", predictor=3, **common) as d:
        d.write(ht.H, 1)
        d.update_tags(source=ht.source)
    with rasterio.open(out_dir / "bid.tif", "w", dtype="uint32", nodata=0, predictor=2, **common) as d:
        d.write(ht.bid, 1)
    meta = {
        "tile": list(ht.tile),
        "crs": f"EPSG:{g.epsg}",
        "cell_m": g.cell_m,
        "origin_utm": [g.x0, g.y_top],
        "shape": [g.rows, g.cols],
        "core_px": list(g.core_px),
        "buffer_m": g.core_px[0] * g.cell_m,
        "source": ht.source,
        "bid_map": {str(k): v for k, v in ht.bid_map.items()},
        "engine_contract": CONTRACT_VERSION,
    }
    (out_dir / "meta.json").write_text(json.dumps(meta))


def read(tile_dir: Path) -> HeightTile:
    meta = json.loads((tile_dir / "meta.json").read_text())
    if meta["engine_contract"] != CONTRACT_VERSION:
        raise ValueError(f"height tile contract {meta['engine_contract']} != {CONTRACT_VERSION}")
    with rasterio.open(tile_dir / "height.tif") as d:
        H = d.read(1)
    with rasterio.open(tile_dir / "bid.tif") as d:
        bid = d.read(1)
    rows, cols = meta["shape"]
    grid = Grid(meta["origin_utm"][0], meta["origin_utm"][1], rows, cols, meta["cell_m"], tuple(meta["core_px"]),
                int(meta["crs"].split(":")[1]))
    return HeightTile(grid, H, bid, {int(k): v for k, v in meta["bid_map"].items()}, meta["source"], tuple(meta["tile"]))
