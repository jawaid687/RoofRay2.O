"""System AC energy for a panel layout (SHADE_ENGINE.md §7). Reference model for the TS port (`web/src/energy/`).

Inputs are exactly what the browser has: the `sun.bin` blocks (float32 as shipped) and each panel's covered
roof cells (packed visibility bits + uint8 SVF_h from its chunk).

Per panel p (all panels of a roof share tilt β and azimuth A_p):
    v̄_p[patch] = mean over covered cells of the patch bit;  s̄_p = mean of SVF_h (uint8/255)
Per hour h, sub-sample k (dt = 1/n_sub h), with S, D, G from `poa.poa_components`:
    POA      = S[h,k] · v̄_p[patch[h,k]] + D[h,k] · s̄_p + G[h]          (v̄ term = 0 when patch = −1)
    T_c      = T_air[h] + POA / (U0 + U1 · wind[h])                        Faiman
    P_dc,p   = P_stc · POA/1000 · (1 + γ_P (T_c − 25)), ≥ 0                PVWatts DC
System:
    P_dc     = Σ_p P_dc,p · L · (1 + g_bif)       L = Π (1 − loss_i) over every `losses.*`, LID only for `lid` panels;
                                                 g_bif = rear-side gain (bifacial only; G above is the front side)
    P_ac     = min(η_inv · P_dc, P_ac,rated)
    E_h      = mean_k P_ac · 1 h;  months are Asia/Dhaka local months of the hour start.
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np
import pandas as pd
import pvlib

from roofray.config import A, assumptions
from roofray.irradiance.poa import poa_components
from roofray.shade.sweep import unpack_bits

LOCAL_TZ = "Asia/Dhaka"
LOSS_PREFIX = "losses."  # every `losses.*` assumption is a multiplicative DC loss (SHADE_ENGINE §7) …
LID_KEY = "losses.lid_poly"  # … except LID, which applies only to panels with `lid`


@dataclass
class SunInputs:
    zenith: np.ndarray  # float64[n_h, n_sub] deg
    azimuth: np.ndarray
    patch: np.ndarray  # int[n_h, n_sub], −1 = sun down
    ghi: np.ndarray  # float64[n_h] W/m²
    dni: np.ndarray
    dhi: np.ndarray
    dni_extra: np.ndarray
    temp: np.ndarray  # °C
    wind: np.ndarray  # m/s
    month: np.ndarray  # int[n_h] 0-based Asia/Dhaka month of the hour start

    @classmethod
    def from_blocks(cls, blocks: dict[str, np.ndarray], time_start_utc: str) -> SunInputs:
        """From `sun.bin` blocks; hours are consecutive from `time_start_utc` (asserted by the export test)."""
        n_h = blocks["ghi"].shape[0]
        hours = pd.Timestamp(time_start_utc).tz_convert("UTC") + pd.to_timedelta(np.arange(n_h), unit="h")
        as_f64 = lambda k: np.asarray(blocks[k], np.float64)  # noqa: E731
        return cls(as_f64("zenith"), as_f64("azimuth"), np.asarray(blocks["patch"]), as_f64("ghi"), as_f64("dni"),
                   as_f64("dhi"), as_f64("dni_extra"), as_f64("temp"), as_f64("wind"),
                   (hours.tz_convert(LOCAL_TZ).month - 1).to_numpy())


@dataclass
class PanelSpec:
    p_stc_w: float
    gamma_p_pct_per_c: float
    bifacial: bool
    lid: bool

    @classmethod
    def from_catalogue(cls, entry: dict) -> PanelSpec:
        return cls(float(entry["p_stc_w"]), float(entry["gamma_p_pct_per_c"]), bool(entry["bifacial"]),
                   bool(entry["lid"]))


def loss_keys(lid: bool) -> list[str]:
    return sorted(k for k in assumptions() if k.startswith(LOSS_PREFIX) and (lid or k != LID_KEY))


def loss_factor(spec: PanelSpec) -> float:
    """Π(1 − loss) × (1 + bifacial rear gain): the rear side is modelled by the gain factor (SHADE_ENGINE §6)."""
    factor = 1.0
    for k in loss_keys(spec.lid):
        factor *= 1.0 - float(A(k))
    return factor * (1.0 + (float(A("bifacial.gain")) if spec.bifacial else 0.0))


def panel_cells(vis: np.ndarray, svf_u8: np.ndarray, n_patches: int) -> tuple[np.ndarray, float]:
    """Covered cells → (v̄[n_patches] float64, s̄)."""
    bits = unpack_bits(np.atleast_2d(vis), n_patches).astype(np.float64)
    return bits.mean(axis=0), float(np.mean(np.asarray(svf_u8, np.float64) / 255.0))


@dataclass
class SystemEnergy:
    monthly_ac_kwh: np.ndarray  # [12]
    annual_ac_kwh: float
    annual_dc_kwh: float  # after losses, before the inverter
    panel_dc_kwh: np.ndarray  # [n_panels] raw DC (before losses), for per-panel ranking
    panel_poa_kwh_m2: np.ndarray  # [n_panels] annual POA


def system_energy(sun: SunInputs, tilt: float, panel_az: float, panels: list[tuple[np.ndarray, float]],
                  spec: PanelSpec, ac_rated_w: float) -> SystemEnergy:
    up = sun.patch >= 0
    S, D, G = poa_components(sun.zenith, sun.azimuth, up, sun.ghi, sun.dni, sun.dhi, sun.dni_extra, tilt,
                             panel_az, float(A("albedo.roof")), float(A("iam.ashrae_b0")))
    n_h, n_sub = S.shape
    pidx = np.where(up, sun.patch, 0).astype(np.int64)
    p_dc = np.zeros((n_h, n_sub))
    panel_dc = np.zeros(len(panels))
    panel_poa = np.zeros(len(panels))
    for i, (vbar, svf) in enumerate(panels):
        poa = np.where(up, S * vbar[pidx], 0.0) + D * svf + G[:, None]
        tc = pvlib.temperature.faiman(poa, sun.temp[:, None], sun.wind[:, None],
                                      float(A("temp.faiman_u0")), float(A("temp.faiman_u1")))
        dc = pvlib.pvsystem.pvwatts_dc(poa, tc, spec.p_stc_w, spec.gamma_p_pct_per_c / 100.0)
        p_dc += dc
        panel_dc[i] = dc.sum() / n_sub / 1000.0
        panel_poa[i] = poa.sum() / n_sub / 1000.0
    p_dc_net = p_dc * loss_factor(spec)
    p_ac = np.minimum(float(A("inverter.efficiency")) * p_dc_net, ac_rated_w)
    e_h = p_ac.mean(axis=1) / 1000.0  # kWh per hour
    monthly = np.bincount(sun.month, weights=e_h, minlength=12)
    return SystemEnergy(monthly, float(monthly.sum()), float(p_dc_net.mean(axis=1).sum() / 1000.0), panel_dc,
                        panel_poa)


def inverter_ac_w(dc_kwp: float) -> float:
    """Smallest standard inverter ≥ kWp / DC-AC ratio (FINANCE_MODEL.md §2.7); above the largest size, as many
    of the largest as needed."""
    need = dc_kwp / float(A("inverter.dc_ac_ratio"))
    sizes = sorted(float(s) for s in A("inverter.standard_sizes_kw"))
    fit = next((s for s in sizes if s >= need - 1e-9), None)
    return 1000.0 * (fit if fit is not None else sizes[-1] * np.ceil(need / sizes[-1] - 1e-9))
