"""Write the fixtures for the web parity tests into `web/src/__fixtures__/` (committed, so vitest needs no Python).

    uv run python -m roofray.web_fixtures

- `solar_position.json`: pvlib SPA (nrel_numpy) apparent zenith/azimuth for Dhaka over a year → TS NOAA < 0.05°.
- `colormap.json`: Python `colorize` RGBA for each `shared/colormaps.json` ramp → TS colormap identical.
- `tiles.json`: `tiles.tile_bounds_lonlat` for z15 keys across the Dhaka pilot areas → TS `map/tiles.ts` identical.
- `energy_sun.bin` + `energy.json`: the demo area's `sun.bin` (needs `just pipeline demo` first) and Python
  `irradiance/energy.system_energy` results for panels built from real demo chunk cells → TS energy < 0.5 %.
- `chunk_sample.bin` + `chunk_sample.json`: one demo chunk (the energy fixture's median-shaded building) and
  pyproj lon/lat of its first cell centre and footprint vertices → TS `roof/roof.ts` (cell_ij convention + UTM).
- `utm.json`: pyproj EPSG:4326 ↔ EPSG:32646 for points over Dhaka (and the zone edges) → TS `geo/utm.ts`.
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
DATA_EXPORT_DEMO = REPO / "data" / "export" / "demo"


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


def energy_samples() -> tuple[bytes, dict]:
    """Reference system energy (SHADE_ENGINE.md §7) for real demo cells, several orientations / panel types."""
    from roofray.config import SHARED
    from roofray.irradiance.energy import PanelSpec, SunInputs, inverter_ac_w, panel_cells, system_energy

    exp = DATA_EXPORT_DEMO
    if not (exp / "sun.bin").exists():
        raise SystemExit("energy fixture needs data/export/demo: run `just pipeline demo` first")
    sun_bytes = (exp / "sun.bin").read_bytes()
    head, blocks = binary.decode(sun_bytes)
    sun = SunInputs.from_blocks(blocks, head["meta"]["time_start_utc"])
    catalogue = {p["id"]: p for p in json.loads((SHARED / "panels.json").read_text())["panels"]}

    chunks = []
    for f in sorted((exp / "chunks").glob("*.bin")):
        h, b = binary.decode(f.read_bytes())
        if b["vis"].shape[0] >= 48:
            chunks.append((float(b["shading_loss"].mean()), f.stem, b))
    chunks.sort(key=lambda c: c[0])
    picks = [chunks[0], chunks[len(chunks) // 2], chunks[-1]]  # least, median, most shaded

    # (pick, tilt, azimuth, panel, forced AC rating or None = auto): LID, bifacial, flat, north-facing, clipping
    setups = [(0, 22, 180, "perc_545", None), (0, 10, 135, "poly_335", None), (0, 60, 90, "perc_545", 1000.0),
              (1, 35, 250, "topcon_bi_580", None), (1, 0, 180, "topcon_580", None), (1, 5, 0, "poly_335", None),
              (2, 22, 180, "perc_545", None), (2, 60, 90, "perc_545", 1000.0)]
    n_patches = int(head["meta"]["n_patches"])
    groups = [np.arange(g * 8, g * 8 + 8) for g in range(6)]  # 6 panels of 8 cells each
    cases = []
    for pick, tilt, az, pid, ac in setups:
        loss, bid, b = picks[pick]
        panels = [panel_cells(b["vis"][g], b["svf_h"][g], n_patches) for g in groups]
        spec = PanelSpec.from_catalogue(catalogue[pid])
        ac_w = inverter_ac_w(len(panels) * spec.p_stc_w / 1000.0) if ac is None else ac
        r = system_energy(sun, tilt, az, panels, spec, ac_w)
        cases.append({"chunk": bid, "chunk_shading_loss": loss, "tilt": tilt, "azimuth": az, "panel": pid,
                      "ac_rated_w": ac_w,
                      "cells": [{"vis": b["vis"][g].tolist(), "svf_u8": b["svf_h"][g].tolist()} for g in groups],
                      "monthly_ac_kwh": r.monthly_ac_kwh.tolist(), "annual_ac_kwh": r.annual_ac_kwh,
                      "annual_dc_kwh": r.annual_dc_kwh, "panel_dc_kwh": r.panel_dc_kwh.tolist(),
                      "panel_poa_kwh_m2": r.panel_poa_kwh_m2.tolist()})
    _, mid_id, _ = picks[1]
    return sun_bytes, {"sample_chunk": mid_id, "sun": "energy_sun.bin", "time_start_utc": head["meta"]["time_start_utc"], "cases": cases}


def chunk_sample(data: bytes) -> dict:
    from pyproj import Transformer

    head, b = binary.decode(data)
    m = head["meta"]
    tr = Transformer.from_crs(32646, 4326, always_xy=True)
    i, j = (int(v) for v in b["cell_ij"][0])
    x0, y0 = m["origin_utm"]
    cell0 = tr.transform(x0 + i + 0.5, y0 - j - 0.5)
    fp = [list(tr.transform(x, y)) for x, y in m["footprint_utm"][0][0]]
    return {"id": m["id"], "n_cells": m["n_cells"], "cell0_lonlat": list(cell0), "footprint_lonlat": fp,
            "kwh_m2_yr_mean": float(b["kwh_m2_yr"].mean()), "shading_loss_mean": float(b["shading_loss"].mean())}


def utm_samples() -> dict:
    from pyproj import Transformer

    rng = np.random.default_rng(5)
    lon = np.concatenate([rng.uniform(90.2, 90.6, 200), [90.0, 96.0, 93.0, 90.379]])
    lat = np.concatenate([rng.uniform(23.6, 23.95, 200), [23.75, 23.75, 0.5, 23.7501]])
    x, y = Transformer.from_crs(4326, 32646, always_xy=True).transform(lon, lat)
    return {"epsg": 32646, "lon": lon.tolist(), "lat": lat.tolist(), "x": np.asarray(x).tolist(),
            "y": np.asarray(y).tolist()}


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / "solar_position.json").write_text(json.dumps(solar_position(), separators=(",", ":")))
    (OUT / "colormap.json").write_text(json.dumps(colormap_samples(), separators=(",", ":")))
    (OUT / "tiles.json").write_text(json.dumps(tile_samples(), indent=1))
    (OUT / "utm.json").write_text(json.dumps(utm_samples()))
    sun_bytes, energy = energy_samples()
    (OUT / "energy_sun.bin").write_bytes(sun_bytes)
    (OUT / "energy.json").write_text(json.dumps(energy, separators=(",", ":")))
    chunk_bytes = (DATA_EXPORT_DEMO / "chunks" / f"{energy['sample_chunk']}.bin").read_bytes()
    (OUT / "chunk_sample.bin").write_bytes(chunk_bytes)
    (OUT / "chunk_sample.json").write_text(json.dumps(chunk_sample(chunk_bytes)))
    data, expect = container()
    (OUT / "container.bin").write_bytes(data)
    (OUT / "container.json").write_text(json.dumps(expect, ensure_ascii=False))
    print("wrote", sorted(p.name for p in OUT.iterdir()))


if __name__ == "__main__":
    main()
