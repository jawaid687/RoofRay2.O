"""PVGIS TMY client (hourly GHI/DNI/DHI/T/wind), cached per area.

PVGIS horizon is disabled (`usehorizon=False`): all shading is computed by our engine.
TMY rows come from different source years; they are mapped onto CANONICAL_YEAR by
(month, day, hour). Each row is treated as the mean over [hh:00, hh+1:00) UTC — see
`check_time_convention` which verifies this against clear-sky geometry.
"""

from __future__ import annotations

import json
import logging

import numpy as np
import pandas as pd
import pvlib

from roofray.solar.sun import CANONICAL_YEAR, hour_starts

log = logging.getLogger(__name__)

COLUMNS = {"ghi": "ghi", "dni": "dni", "dhi": "dhi", "temp_air": "temp", "wind_speed": "wind"}


def fetch_tmy(lat: float, lon: float) -> tuple[pd.DataFrame, dict]:
    out = pvlib.iotools.get_pvgis_tmy(lat, lon, outputformat="json", usehorizon=False, map_variables=True, timeout=60)
    data, meta = out[0], out[-1]
    inputs = out[2] if len(out) == 4 else meta.get("inputs", {})
    df = data[list(COLUMNS)].rename(columns=COLUMNS).astype("float32")
    idx = df.index.tz_convert("UTC")
    canon = pd.DatetimeIndex(
        [pd.Timestamp(year=CANONICAL_YEAR, month=t.month, day=t.day, hour=t.hour, tz="UTC") for t in idx]
    )
    df.index = canon
    df = df.sort_index()
    df = df[~df.index.duplicated()].reindex(hour_starts(), method="nearest")
    info = {
        "source": "PVGIS TMY (JRC)",
        "lat": lat,
        "lon": lon,
        "inputs": inputs if isinstance(inputs, dict) else {},
        "meta": meta if isinstance(meta, dict) else {},
        "source_years": sorted({int(t.year) for t in idx}),
        "first_stamp_utc": str(idx[0]),
    }
    return df, info


def check_time_convention(df: pd.DataFrame, lat: float, lon: float) -> dict:
    """Correlate GHI with clear-sky GHI for candidate stamp conventions; report the best."""
    loc = pvlib.location.Location(lat, lon)
    res = {}
    for name, offset in {"interval_start": 30, "instant": 0, "interval_end": -30}.items():
        t = df.index + pd.Timedelta(minutes=offset)
        cs = loc.get_clearsky(t, model="ineichen")["ghi"].to_numpy()
        res[name] = float(np.corrcoef(df["ghi"].to_numpy(), cs)[0, 1])
    res["best"] = max((k for k in res if k != "best"), key=res.get)
    return res


def save(df: pd.DataFrame, info: dict, out_dir) -> None:
    df.to_parquet(out_dir / "tmy.parquet")
    with open(out_dir / "tmy_meta.json", "w") as f:
        json.dump(info, f, indent=2, default=str)
