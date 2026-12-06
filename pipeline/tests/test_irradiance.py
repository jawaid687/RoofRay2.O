"""Irradiance model (SHADE_ENGINE.md §6): closure, pvlib parity, shading, bit-matmul."""

import numpy as np
import pandas as pd
import pvlib
import pytest

from roofray.irradiance.poa import cell_irradiance, iam_ashrae, quantize_svf, sky_weights
from roofray.shade.sweep import words_per_cell
from roofray.solar.sun import build_sun_table

DHAKA = (23.746, 90.376)


@pytest.fixture(scope="module")
def sun():
    return build_sun_table(*DHAKA)


@pytest.fixture(scope="module")
def tmy(sun):
    """Clear-sky TMY (Ineichen) on the canonical hours, stamped at interval start."""
    loc = pvlib.location.Location(*DHAKA)
    cs = loc.get_clearsky(sun.hours + pd.Timedelta(minutes=30), model="ineichen")
    df = pd.DataFrame({"ghi": cs["ghi"].to_numpy(), "dni": cs["dni"].to_numpy(), "dhi": cs["dhi"].to_numpy(),
                       "temp": 25.0, "wind": 1.0}, index=sun.hours)
    return df


def test_horizontal_closure_matches_ghi(sun, tmy):
    """β=0, no IAM, unshaded: beam + sky diffuse ≈ Σ GHI (the sub-sampled sun shifts it slightly)."""
    w = sky_weights(sun, tmy, 0.0, 180.0, albedo=0.25, b0=0.0)
    assert w.ground.sum() == pytest.approx(0.0, abs=1e-9)
    ghi = tmy["ghi"].sum() / 1000.0
    assert w.unshaded_monthly().sum() == pytest.approx(ghi, rel=0.01)


def test_default_tilt_matches_pvlib_hourly(sun, tmy):
    """Unshaded tilted POA vs pvlib get_total_irradiance(perez) at hour-mid sun, IAM on beam + circumsolar."""
    tilt, az = 22.0, 180.0
    w = sky_weights(sun, tmy, tilt, az, albedo=0.25, b0=0.05)
    mid = sun.hours + pd.Timedelta(minutes=30)
    sp = pvlib.solarposition.get_solarposition(mid, *DHAKA, method="nrel_numpy")
    zen, saz = sp["apparent_zenith"].to_numpy(), sp["azimuth"].to_numpy()
    up = zen < 90
    am = np.where(up, pvlib.atmosphere.get_relative_airmass(np.where(up, zen, 0)), np.nan)
    dni_extra = np.asarray(pvlib.irradiance.get_extra_radiation(mid))
    dhi, dni, ghi = (tmy[k].to_numpy() for k in ("dhi", "dni", "ghi"))
    comp = pvlib.irradiance.perez(tilt, az, dhi, dni, dni_extra, zen, saz, am, return_components=True)
    comp = {k: np.nan_to_num(np.asarray(v)) for k, v in comp.items()}
    cos_t = np.asarray(pvlib.irradiance.aoi_projection(tilt, az, zen, saz))
    iam = iam_ashrae(cos_t, 0.05)
    beam = np.where(up, (dni * np.maximum(cos_t, 0) + comp["poa_circumsolar"]) * iam, 0)
    diff = comp["poa_isotropic"] + comp["poa_horizon"]
    ground = ghi * 0.25 * (1 - np.cos(np.radians(tilt))) / 2
    ref = (beam.sum() + diff.sum() + ground.sum()) / 1000.0
    assert w.unshaded_monthly().sum() == pytest.approx(ref, rel=0.01)
    # tilt toward the equator beats horizontal on an annual basis at 23.7°N
    assert w.unshaded_monthly().sum() > sky_weights(sun, tmy, 0.0, 180.0).unshaded_monthly().sum()


def test_monthly_sum_and_local_months(sun, tmy):
    w = sky_weights(sun, tmy, 22.0, 180.0)
    m = w.unshaded_monthly()
    assert m.shape == (12,) and (m > 0).all()
    assert 1500 < m.sum() < 3000  # clear-sky annual POA, kWh/m²


def test_cell_irradiance_shading(sun, tmy):
    w_d = sky_weights(sun, tmy, 22.0, 180.0)
    w_h = sky_weights(sun, tmy, 0.0, 180.0)
    n_p = sun.n_patches
    words = words_per_cell(n_p)
    vis = np.zeros((3, words), np.uint32)
    full = np.full(words, 0xFFFFFFFF, np.uint32)
    vis[0] = full  # all lit
    vis[2] = full
    vis[2, : words // 2] = 0  # half the patches dark (padding bits beyond n_p must be ignored)
    svf = quantize_svf(np.array([1.0, 0.0, 0.6]))
    ci = cell_irradiance(vis, svf, n_p, w_d, w_h, chunk=2)
    unsh = w_d.unshaded_monthly().sum()
    assert ci.annual[0] == pytest.approx(unsh, rel=1e-5)
    assert ci.shading_loss[0] == pytest.approx(0.0, abs=1e-5)
    assert ci.annual[1] == pytest.approx(w_d.ground.sum(), rel=1e-5)  # no sun, no sky: ground only
    assert ci.annual[1] < ci.annual[2] < ci.annual[0]
    assert ci.monthly.sum(axis=1) == pytest.approx(ci.annual, rel=1e-5)
    # brute force for cell 2
    bits = np.array([(vis[2, p >> 5] >> (p & 31)) & 1 for p in range(n_p)], float)
    ref = bits @ w_d.beam_patch.sum(axis=1) + svf[2] / 255 * w_d.sky.sum() + w_d.ground.sum()
    assert ci.annual[2] == pytest.approx(ref, rel=1e-5)


def test_iam():
    c = np.array([1.0, 0.5, 0.05, 0.0, -0.3])
    i = iam_ashrae(c, 0.05)
    assert i == pytest.approx([1.0, 0.95, 0.05, 0.0, 0.0])
