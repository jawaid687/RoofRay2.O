"""Earth Engine ingest: Open Buildings v3 polygons + Open Buildings 2.5D Temporal (2023).

Requires `earthengine authenticate` and a registered Cloud project
(env EE_PROJECT or `earthengine set_project`). Dataset IDs/bands are checked at
run time and recorded in the ingest manifest (DATA_PIPELINE.md §Sources).
"""

from __future__ import annotations

import logging
import math
import os

import numpy as np

log = logging.getLogger(__name__)

POLYGONS_ID = "GOOGLE/Research/open-buildings/v3/polygons"
TEMPORAL_ID = "GOOGLE/Research/open-buildings-temporal/v1"
HEIGHT_YEAR = 2023
BANDS = ["building_height", "building_presence"]
BLOCK_PX = 1024  # computePixels request block (1 m cells)


def init():
    import ee

    project = os.environ.get("EE_PROJECT")
    ee.Initialize(project=project) if project else ee.Initialize()
    return ee


def fetch_polygons(ee, bbox_lonlat):
    """GeoDataFrame (EPSG:4326) of v3 polygons intersecting bbox."""
    rect = ee.Geometry.Rectangle(list(bbox_lonlat), proj="EPSG:4326", geodesic=False)
    fc = ee.FeatureCollection(POLYGONS_ID).filterBounds(rect)
    gdf = ee.data.computeFeatures({"expression": fc, "fileFormat": "GEOPANDAS_GEODATAFRAME"})
    gdf = gdf.set_crs(4326, allow_override=True)
    log.info("polygons: %d", len(gdf))
    return gdf


def height_image(ee):
    col = ee.ImageCollection(TEMPORAL_ID).filterDate(f"{HEIGHT_YEAR}-01-01", f"{HEIGHT_YEAR + 1}-01-01")
    n = col.size().getInfo()
    if n == 0:
        raise RuntimeError(f"{TEMPORAL_ID}: no images for {HEIGHT_YEAR}")
    bands = col.first().bandNames().getInfo()
    missing = [b for b in BANDS if b not in bands]
    if missing:
        raise RuntimeError(f"{TEMPORAL_ID}: bands {missing} not found (have {bands})")
    return col.select(BANDS).mosaic().toFloat(), {"images": n, "bands": bands}


def fetch_height_raster(ee, x0: float, y_top: float, cols: int, rows: int, epsg: int):
    """float32[2, rows, cols] (height, presence) on the 1 m UTM grid, fetched in blocks."""
    img, info = height_image(ee)
    out = np.full((2, rows, cols), np.nan, np.float32)
    nb_r, nb_c = math.ceil(rows / BLOCK_PX), math.ceil(cols / BLOCK_PX)
    for br in range(nb_r):
        for bc in range(nb_c):
            r0, c0 = br * BLOCK_PX, bc * BLOCK_PX
            h, w = min(BLOCK_PX, rows - r0), min(BLOCK_PX, cols - c0)
            arr = ee.data.computePixels(
                {
                    "expression": img,
                    "fileFormat": "NUMPY_NDARRAY",
                    "grid": {
                        "dimensions": {"width": w, "height": h},
                        "affineTransform": {
                            "scaleX": 1.0, "shearX": 0, "translateX": x0 + c0,
                            "shearY": 0, "scaleY": -1.0, "translateY": y_top - r0,
                        },
                        "crsCode": f"EPSG:{epsg}",
                    },
                }
            )
            for i, b in enumerate(BANDS):
                out[i, r0 : r0 + h, c0 : c0 + w] = arr[b]
            log.info("height block %d/%d", br * nb_c + bc + 1, nb_r * nb_c)
    return out, info
