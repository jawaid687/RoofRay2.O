"""Paths, area configs and the shared assumptions file.

Every physical/economic constant used by the pipeline is read through `A()` from
`shared/assumptions.json` (CLAUDE.md rule 4) — no magic numbers in code.
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from functools import lru_cache
from pathlib import Path
from typing import Any, Literal

import yaml

REPO = Path(__file__).resolve().parents[2]
PIPELINE = REPO / "pipeline"
SHARED = REPO / "shared"
DATA = REPO / "data"
AREAS_DIR = PIPELINE / "configs" / "areas"

ENGINE_VERSION = "0.3.4"  # 0.3.4: chunk footprint/usable as MultiPolygon with holes; 0.3.3: manifest utm_epsg; 0.3.2: export geojson = whole extent + in_area, Mercator PNGs, float64 rounding; 0.3.1: sun.npz hours stored in explicit seconds (were read back as 1970); 0.3.0: sweep uses grid azimuth (UTM meridian convergence); 0.2.0: ground sun-hours excludes roofs, sliver rule
AREAS = ("dhanmondi", "mirpur", "gulshan", "uttara", "demo")  # demo: synthetic city (sources/synthetic.py)


@lru_cache(maxsize=1)
def assumptions() -> dict[str, Any]:
    with open(SHARED / "assumptions.json") as f:
        return json.load(f)


def A(key: str) -> Any:
    """Value of an assumption. Raises if missing or still unsourced (value is null)."""
    entry = assumptions().get(key)
    if entry is None:
        raise KeyError(f"assumption '{key}' not in shared/assumptions.json")
    if entry["value"] is None:
        raise ValueError(f"assumption '{key}' is not set yet ({entry.get('source')})")
    return entry["value"]


@lru_cache(maxsize=1)
def panels() -> list[dict[str, Any]]:
    with open(SHARED / "panels.json") as f:
        return json.load(f)["panels"]


@dataclass(frozen=True)
class Area:
    name: str
    bbox_wgs84: tuple[float, float, float, float]
    utm_epsg: int = 32646
    tile_zoom: int = 15
    buffer_m: float = 300.0
    height_overrides: dict[str, float] = field(default_factory=dict)
    source: Literal["earthengine", "synthetic"] = "earthengine"  # synthetic: dev/demo only (sources/synthetic.py)

    @property
    def is_synthetic(self) -> bool:
        return self.source == "synthetic"

    @property
    def centroid(self) -> tuple[float, float]:
        """(lat, lon) of the bbox centre."""
        x0, y0, x1, y1 = self.bbox_wgs84
        return (y0 + y1) / 2, (x0 + x1) / 2


def load_area(name: str) -> Area:
    path = AREAS_DIR / f"{name}.yaml"
    if not path.exists():
        raise FileNotFoundError(f"no area config {path}")
    with open(path) as f:
        raw = yaml.safe_load(f)
    raw["bbox_wgs84"] = tuple(float(v) for v in raw["bbox_wgs84"])
    raw["height_overrides"] = raw.get("height_overrides") or {}
    return Area(**raw)


def stage_dir(stage: str, area: str, *parts: str) -> Path:
    p = DATA / stage / area
    for part in parts:
        p = p / part
    p.mkdir(parents=True, exist_ok=True)
    return p
