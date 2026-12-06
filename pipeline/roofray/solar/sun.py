"""Sun table (SHADE_ENGINE.md §2) and sky-patch binning (§3).

Each TMY hour is treated as the mean over [hh:00, hh+1:00) UTC and the sun is
sampled at hh:07:30, :22:30, :37:30, :52:30 (n_sub = 4). Positions from SPA
(pvlib `nrel_numpy`), apparent (refraction-corrected) altitude.
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np
import pandas as pd
import pvlib

from roofray.config import A

CANONICAL_YEAR = 2023  # non-leap; TMY months from mixed years are mapped onto it


def hour_starts(year: int = CANONICAL_YEAR) -> pd.DatetimeIndex:
    return pd.date_range(f"{year}-01-01", periods=8760, freq="1h", tz="UTC")


def subsample_times(hours: pd.DatetimeIndex, n_sub: int) -> pd.DatetimeIndex:
    step = pd.Timedelta(hours=1) / n_sub
    offs = [step * (k + 0.5) for k in range(n_sub)]
    cols = [(hours + o).tz_convert(None).to_numpy()[:, None] for o in offs]
    return pd.DatetimeIndex(np.concatenate(cols, axis=1).ravel()).tz_localize("UTC")


def sun_vectors(zenith_deg: np.ndarray, azimuth_deg: np.ndarray) -> np.ndarray:
    """Unit vector toward the sun in (E, N, Up)."""
    alt = np.radians(90.0 - zenith_deg)
    az = np.radians(azimuth_deg)
    return np.stack([np.sin(az) * np.cos(alt), np.cos(az) * np.cos(alt), np.sin(alt)], axis=-1)


@dataclass
class SunTable:
    hours: pd.DatetimeIndex  # [n_hours] interval starts, UTC
    zenith: np.ndarray  # [n_hours, n_sub] apparent zenith, deg
    azimuth: np.ndarray  # [n_hours, n_sub] deg clockwise from N
    patch: np.ndarray  # [n_hours, n_sub] int16, -1 below horizon
    patch_vec: np.ndarray  # [n_patches, 3] float, unit (E, N, Up)
    patch_alt: np.ndarray  # [n_patches] deg (of mean vector)
    patch_az: np.ndarray  # [n_patches] deg (of mean vector)
    dalt: float

    @property
    def n_sub(self) -> int:
        return self.zenith.shape[1]

    @property
    def n_patches(self) -> int:
        return self.patch_vec.shape[0]


def compute_positions(lat: float, lon: float, n_sub: int | None = None, year: int = CANONICAL_YEAR):
    n_sub = n_sub or int(A("engine.n_sub"))
    hours = hour_starts(year)
    times = subsample_times(hours, n_sub)
    sp = pvlib.solarposition.get_solarposition(times, lat, lon, method="nrel_numpy")
    zen = sp["apparent_zenith"].to_numpy().reshape(len(hours), n_sub)
    az = sp["azimuth"].to_numpy().reshape(len(hours), n_sub)
    return hours, zen, az


def bin_patches(zenith: np.ndarray, azimuth: np.ndarray, dalt: float, daz_max: float, min_alt: float = 0.0):
    """Assign every daylight sub-sample to an equal-area-ish sky patch.

    Altitude rings of `dalt`; ring azimuth width `dalt / cos(alt_centre)`, capped at
    `daz_max`, rounded so the ring divides evenly. Returns (patch[int16], vec, alt, az).
    """
    alt = 90.0 - zenith
    day = alt > min_alt
    ring = np.floor(np.clip(alt, 0, 89.999) / dalt).astype(np.int64)
    alt_c = (ring + 0.5) * dalt
    width = np.minimum(dalt / np.cos(np.radians(alt_c)), daz_max)
    n_az = np.ceil(360.0 / width).astype(np.int64)
    az_bin = np.floor((azimuth % 360.0) / (360.0 / n_az)).astype(np.int64)
    key = ring * 10_000 + az_bin
    key = np.where(day, key, -1)

    uniq = np.unique(key[day])
    patch = np.full(key.shape, -1, dtype=np.int16)
    if uniq.size >= np.iinfo(np.int16).max:
        raise ValueError("too many patches for int16")
    idx = np.searchsorted(uniq, key[day])
    patch[day] = idx.astype(np.int16)

    vec = sun_vectors(zenith[day], azimuth[day])
    acc = np.zeros((uniq.size, 3))
    np.add.at(acc, idx, vec)
    acc /= np.linalg.norm(acc, axis=1, keepdims=True)
    p_alt = np.degrees(np.arcsin(acc[:, 2]))
    p_az = np.degrees(np.arctan2(acc[:, 0], acc[:, 1])) % 360.0
    return patch, acc, p_alt, p_az


def build_sun_table(lat: float, lon: float, dalt: float | None = None, n_sub: int | None = None) -> SunTable:
    dalt = float(dalt if dalt is not None else A("engine.patch_dalt"))
    hours, zen, az = compute_positions(lat, lon, n_sub)
    patch, vec, p_alt, p_az = bin_patches(zen, az, dalt, float(A("engine.patch_daz_max")), float(A("engine.min_sun_alt")))
    return SunTable(hours, zen, az, patch, vec, p_alt, p_az, dalt)
