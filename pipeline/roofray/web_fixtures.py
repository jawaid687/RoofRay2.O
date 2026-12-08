"""Write the fixtures for the web parity tests into `web/src/__fixtures__/` (committed, so vitest needs no Python).

    uv run python -m roofray.web_fixtures

- `solar_position.json`: pvlib SPA (nrel_numpy) apparent zenith/azimuth for Dhaka over a year → TS NOAA < 0.05°.
- `colormap.json`: Python `colorize` RGBA for each `shared/colormaps.json` ramp → TS colormap identical.
- `tiles.json`: `tiles.tile_bounds_lonlat` for z15 keys across the Dhaka pilot areas → TS `map/tiles.ts` identical.
- `container.bin` + `container.json`: a roofray-bin container written by `export/binary.py` and the values the TS
  reader must decode (all allowed dtypes, multi-dim shapes, a misaligned float64).
"""

from __future__ import annotations

import json

import numpy as np
import pandas as pd
import pvlib

from roofray.config import REPO, load_area
from roofray.export import binary

OUT = REPO / "web" / "src" / "__fixtures__"


def solar_position() -> dict:
    lat, lon = load_area("demo").centroid
    # every 53 min through a full year (odd step → all minutes of the hour get covered), apparent elevation > −1°
    t = pd.date_range("2026-01-01", "2027-01-01", freq="53min", tz="UTC", inclusive="left")
    sp = pvlib.solarposition.get_solarposition(t, lat, lon, method="nrel_numpy")
    keep = (sp["apparent_elevation"] > -1.0).to_numpy()
    return {"lat": lat, "lon": lon, "method": "pvlib nrel_numpy (SPA), pressure 101325 Pa, temp 12 °C",
            "t_ms": t[keep].as_unit("ms").asi8.tolist(),
            "zenith": sp["apparent_zenith"].to_numpy()[keep].round(5).tolist(),
            "azimuth": sp["azimuth"].to_numpy()[keep].round(5).tolist()}


def container() -> tuple[bytes, dict]:
    rng = np.random.default_rng(3)
    blocks = {
        "u8": np.array([0, 1, 255], np.uint8),  # 3 bytes → padding follows
        "f64": np.array([np.pi, -1e300, 0.5]),  # offset 4: not 8-aligned
        "i16": np.array([[-32768, 0, 32767], [1, -1, 2]], np.int16),
        "u16": np.array([[0, 65535], [7, 9]], np.uint16),
        "i32": np.array([-(2**31), 2**31 - 1], np.int32),
        "u32": rng.integers(0, 2**32, (3, 2), dtype=np.uint64).astype(np.uint32),
        "f32": np.array([1.5, -0.25, 3.4028235e38], np.float32),
    }
    meta = {"id": "fixture", "footprint_utm": [[0, 0], [1, 0], [1, 1]], "unicode": "ঢাকা"}
    data = binary.encode("chunk", meta, blocks)
    expect = {"kind": "chunk", "meta": meta,
              "blocks": {k: {"dtype": v.dtype.name, "shape": list(v.shape), "values": v.ravel().tolist()}
                         for k, v in blocks.items()}}
    return data, expect


def colormap_samples() -> dict:
    """Python `colorize` output for every shared colormap at fixed values → TS colormap parity."""
    from roofray.export.artifacts import colorize, load_colormap

    from roofray.config import SHARED

    values = [float("nan"), -5.0, 0.0, 7.3, 25.0, 50.0, 61.2, 75.0, 88.8, 100.0, 140.0]
    out = {}
    for name in json.loads((SHARED / "colormaps.json").read_text()):
        rgba = colorize(np.array(values), load_colormap(name), 0.0, 100.0)
        out[name] = rgba.tolist()
    return {"lo": 0.0, "hi": 100.0, "values": [None if v != v else v for v in values], "rgba": out}


def tile_samples() -> dict:
    """Pipeline z15 tile bounds for every area config's tiles (+ the world tile) → TS tile math parity."""
    from roofray.config import AREAS
    from roofray.tiles import parse_tile_key, tile_bounds_lonlat, tile_key, tiles_for_bbox

    keys = {"0_0_0"}
    for name in AREAS:
        a = load_area(name)
        keys.update(tile_key(*t) for t in tiles_for_bbox(a.bbox_wgs84, a.tile_zoom))
    return {k: list(tile_bounds_lonlat(*parse_tile_key(k))) for k in sorted(keys)}


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / "solar_position.json").write_text(json.dumps(solar_position(), separators=(",", ":")))
    (OUT / "colormap.json").write_text(json.dumps(colormap_samples(), separators=(",", ":")))
    (OUT / "tiles.json").write_text(json.dumps(tile_samples(), indent=1))
    data, expect = container()
    (OUT / "container.bin").write_bytes(data)
    (OUT / "container.json").write_text(json.dumps(expect, ensure_ascii=False))
    print("wrote", sorted(p.name for p in OUT.iterdir()))


if __name__ == "__main__":
    main()
