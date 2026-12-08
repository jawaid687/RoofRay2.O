"""Per-roof-cell plane-of-array irradiance (SHADE_ENGINE.md §6, §10).

Model, exactly as the TS port must reproduce it, per hour h and sub-sample k
(sun position from the sun table, irradiance = the TMY hour value, dt = 1/n_sub h):

- sun up (patch ≥ 0, i.e. altitude > engine.min_sun_alt):
    cosθ = AOI projection for the panel, θ = AOI
    IAM  = ASHRAE 1 − b0(1/cosθ − 1), clipped to [0, 1], 0 when cosθ ≤ 0
    E_iso, E_cs, E_hz = pvlib Perez (allsitescomposite1990) components with the hour's
           DHI/DNI, dni_extra (hour mid), relative airmass (Kasten-Young) at the sub-sample zenith
    shadeable   S = (DNI·max(cosθ, 0) + E_cs) · IAM      → × v (bit of the sub-sample's patch)
    sky-diffuse D = E_iso + E_hz                         → × SVF_h
- sun down: S = 0, D = DHI·(1 + cos β)/2 (isotropic only; keeps twilight diffuse)
- ground reflected G = GHI · ρ · (1 − cos β)/2                → unshaded

SVF_β = SVF_h·(1 + cos β)/2 (§5): pvlib's E_iso already carries the (1 + cos β)/2 view
factor, so the sky term is scaled by SVF_h alone. SVF_h is quantised to uint8/255 (the
value shipped in chunks) so Python and TS see the same input.

Because v is constant within a patch, S is summed per (patch, month) into W once per
area; a cell's beam energy is then `bits @ W` (BLAS), and its diffuse energy is
`SVF_h · Σ D + Σ G`. Months are Asia/Dhaka local months.
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np
import pandas as pd
import pvlib

from roofray.config import A
from roofray.shade.sweep import unpack_bits
from roofray.solar.sun import SunTable

LOCAL_TZ = "Asia/Dhaka"


@dataclass
class SkyWeights:
    """Energy (kWh/m²) per month for one panel orientation, before per-cell shading."""

    tilt: float
    azimuth: float
    beam_patch: np.ndarray  # float64[n_patches, 12]  Σ S·dt, shaded by the patch bit
    sky: np.ndarray  # float64[12]  Σ D·dt, scaled by SVF_h
    ground: np.ndarray  # float64[12]  Σ G·dt, unshaded

    def unshaded_monthly(self) -> np.ndarray:
        return self.beam_patch.sum(axis=0) + self.sky + self.ground


def local_month(hours: pd.DatetimeIndex) -> np.ndarray:
    """0-based local (Asia/Dhaka) month of each hour interval start."""
    return (hours.tz_convert(LOCAL_TZ).month - 1).to_numpy()


def sky_weights(sun: SunTable, tmy: pd.DataFrame, tilt: float, azimuth: float,
                albedo: float | None = None, b0: float | None = None) -> SkyWeights:
    albedo = float(A("albedo.roof") if albedo is None else albedo)
    b0 = float(A("iam.ashrae_b0") if b0 is None else b0)
    n_h, n_sub = sun.zenith.shape
    if len(tmy) != n_h:
        raise ValueError(f"TMY has {len(tmy)} rows, sun table {n_h}")
    dt = 1.0 / n_sub / 1000.0  # W·h → kWh per sub-sample

    ghi = tmy["ghi"].to_numpy(np.float64)
    dni = tmy["dni"].to_numpy(np.float64)
    dhi = tmy["dhi"].to_numpy(np.float64)
    mid = sun.hours + pd.Timedelta(minutes=30)
    dni_extra = np.asarray(pvlib.irradiance.get_extra_radiation(mid), dtype=np.float64)
    up = sun.patch >= 0
    S, D, G = poa_components(sun.zenith, sun.azimuth, up, ghi, dni, dhi, dni_extra, tilt, azimuth, albedo, b0)
    rep = lambda x: np.repeat(x[:, None], n_sub, axis=1)  # noqa: E731  hour → sub-samples

    month = local_month(sun.hours)
    beam = np.zeros((sun.n_patches, 12))
    p = sun.patch[up].astype(np.int64)
    np.add.at(beam, (p, rep(month)[up]), S[up] * dt)
    sky = np.bincount(month, weights=D.sum(axis=1) * dt, minlength=12)
    ground = np.bincount(month, weights=G * n_sub * dt, minlength=12)
    return SkyWeights(float(tilt), float(azimuth), beam, sky, ground)


def poa_components(zenith: np.ndarray, azimuth: np.ndarray, up: np.ndarray, ghi: np.ndarray, dni: np.ndarray,
                   dhi: np.ndarray, dni_extra: np.ndarray, tilt: float, panel_az: float, albedo: float,
                   b0: float) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Per-sub-sample irradiance terms (W/m²) for one orientation (module docstring).

    zenith/azimuth/up: [n_hours, n_sub]; ghi/dni/dhi/dni_extra: [n_hours].
    Returns S (shadeable, × bit), D (sky diffuse, × SVF_h), both [n_hours, n_sub], and G (ground, [n_hours]).
    """
    n_sub = zenith.shape[1]
    rep = lambda x: np.repeat(np.asarray(x, np.float64)[:, None], n_sub, axis=1)  # noqa: E731
    zen = np.asarray(zenith, np.float64)
    az = np.asarray(azimuth, np.float64)
    cos_t = np.asarray(pvlib.irradiance.aoi_projection(tilt, panel_az, zen, az))
    am = np.where(up, pvlib.atmosphere.get_relative_airmass(np.where(up, zen, 0.0), model="kastenyoung1989"), np.nan)
    comp = pvlib.irradiance.perez(tilt, panel_az, rep(dhi), rep(dni), rep(dni_extra), zen, az, am,
                                  model="allsitescomposite1990", return_components=True)
    e_iso = np.nan_to_num(np.asarray(comp["poa_isotropic"]))
    e_cs = np.nan_to_num(np.asarray(comp["poa_circumsolar"]))
    e_hz = np.nan_to_num(np.asarray(comp["poa_horizon"]))
    iam = iam_ashrae(cos_t, b0)
    S = np.where(up, (rep(dni) * np.maximum(cos_t, 0.0) + e_cs) * iam, 0.0)
    view_sky = (1.0 + np.cos(np.radians(tilt))) / 2.0
    D = np.where(up, e_iso + e_hz, rep(dhi) * view_sky)
    G = np.asarray(ghi, np.float64) * albedo * (1.0 - np.cos(np.radians(tilt))) / 2.0
    return S, D, G


def iam_ashrae(cos_t: np.ndarray, b0: float) -> np.ndarray:
    with np.errstate(divide="ignore"):
        iam = 1.0 - b0 * (1.0 / np.where(cos_t > 0, cos_t, 1.0) - 1.0)
    return np.where(cos_t > 0, np.clip(iam, 0.0, 1.0), 0.0)


def quantize_svf(svf_h: np.ndarray) -> np.ndarray:
    """float SVF → the uint8 (×255) value shipped in chunks."""
    return np.clip(np.rint(np.asarray(svf_h, np.float64) * 255.0), 0, 255).astype(np.uint8)


@dataclass
class CellIrradiance:
    monthly: np.ndarray  # float32[n_cells, 12] kWh/m², default orientation
    annual: np.ndarray  # float32[n_cells] kWh/m²/yr, default orientation
    annual_horiz: np.ndarray  # float32[n_cells] kWh/m²/yr, horizontal
    shading_loss: np.ndarray  # float32[n_cells] 1 − annual / unshaded annual (default orientation)


def cell_irradiance(vis: np.ndarray, svf_u8: np.ndarray, n_patches: int, w_def: SkyWeights, w_hor: SkyWeights,
                    chunk: int = 16384) -> CellIrradiance:
    """Per-cell energies. Bits are unpacked in chunks and multiplied with the patch weights."""
    n = vis.shape[0]
    W = np.concatenate([w_def.beam_patch, w_hor.beam_patch], axis=1).astype(np.float32)  # [n_p, 24]
    beam = np.empty((n, 24), np.float64)
    for s in range(0, n, chunk):
        bits = unpack_bits(vis[s:s + chunk], n_patches).astype(np.float32)
        beam[s:s + chunk] = bits @ W
    svf = svf_u8.astype(np.float64)[:, None] / 255.0
    monthly = beam[:, :12] + svf * w_def.sky + w_def.ground
    annual_h = beam[:, 12:].sum(axis=1) + svf[:, 0] * w_hor.sky.sum() + w_hor.ground.sum()
    annual = monthly.sum(axis=1)
    loss = 1.0 - annual / w_def.unshaded_monthly().sum()
    return CellIrradiance(monthly.astype(np.float32), annual.astype(np.float32), annual_h.astype(np.float32),
                          np.clip(loss, 0.0, 1.0).astype(np.float32))
