"""System energy model (SHADE_ENGINE.md §7): hand-computed single hour, losses, clipping, shading, sun.bin months."""

import numpy as np
import pandas as pd
import pytest

from roofray.config import A
from roofray.irradiance.energy import (LID_KEY, PanelSpec, SunInputs, inverter_ac_w, loss_factor, loss_keys,
                                      panel_cells, system_energy)
from roofray.irradiance.poa import local_month, poa_components
from roofray.shade.sweep import words_per_cell

PERC = PanelSpec(545.0, -0.35, False, False)


def _sun(n_h=24, n_sub=4, n_patches=40, seed=0):
    rng = np.random.default_rng(seed)
    zen = rng.uniform(10, 120, (n_h, n_sub))
    patch = np.where(zen < 90, rng.integers(0, n_patches, (n_h, n_sub)), -1)
    ghi = rng.uniform(0, 900, n_h)
    return SunInputs(zen, rng.uniform(60, 300, (n_h, n_sub)), patch, ghi, rng.uniform(0, 800, n_h),
                     rng.uniform(20, 300, n_h), np.full(n_h, 1360.0), rng.uniform(20, 38, n_h),
                     rng.uniform(0, 5, n_h), np.zeros(n_h, np.int64)), n_patches


def test_single_subsample_by_hand():
    sun, n_p = _sun()
    up = sun.patch >= 0
    S, D, G = poa_components(sun.zenith, sun.azimuth, up, sun.ghi, sun.dni, sun.dhi, sun.dni_extra, 22.0, 180.0,
                             float(A("albedo.roof")), float(A("iam.ashrae_b0")))
    vbar = np.linspace(0, 1, n_p)
    res = system_energy(sun, 22.0, 180.0, [(vbar, 0.8)], PERC, 1e9)
    poa = np.where(up, S * vbar[np.maximum(sun.patch, 0)], 0) + D * 0.8 + G[:, None]
    tc = sun.temp[:, None] + poa / (A("temp.faiman_u0") + A("temp.faiman_u1") * sun.wind[:, None])
    dc = np.maximum(545.0 * poa / 1000 * (1 - 0.0035 * (tc - 25)), 0)
    ac = A("inverter.efficiency") * dc * loss_factor(PERC)
    assert res.annual_ac_kwh == pytest.approx(ac.mean(axis=1).sum() / 1000, rel=1e-12)
    assert res.panel_dc_kwh[0] == pytest.approx(dc.mean(axis=1).sum() / 1000, rel=1e-12)


def test_losses_and_bifacial():
    # every `losses.*` assumption counts (none listed by hand, SHADE_ENGINE §7); LID only for `lid` panels
    keys = loss_keys(lid=False)
    assert keys and all(k.startswith("losses.") for k in keys) and keys == sorted(keys)
    assert loss_keys(lid=True) == sorted(keys + [LID_KEY])
    base = np.prod([1 - A(k) for k in keys])
    assert loss_factor(PERC) == pytest.approx(base)
    assert loss_factor(PanelSpec(335, -0.4, False, True)) == pytest.approx(base * (1 - A("losses.lid_poly")))
    assert loss_factor(PanelSpec(580, -0.3, True, False)) == pytest.approx(base * (1 + A("bifacial.gain")))
    print("loss factor", base)


def test_clipping_and_shading():
    sun, n_p = _sun(seed=1)
    lit, dark = (np.ones(n_p), 1.0), (np.zeros(n_p), 1.0)
    free = system_energy(sun, 22.0, 180.0, [lit] * 4, PERC, 1e9)
    shaded = system_energy(sun, 22.0, 180.0, [lit, lit, dark, dark], PERC, 1e9)
    assert shaded.annual_ac_kwh < free.annual_ac_kwh
    assert free.panel_dc_kwh[0] == pytest.approx(free.panel_dc_kwh[3])
    assert shaded.panel_dc_kwh[2] < 0.5 * shaded.panel_dc_kwh[0]
    clipped = system_energy(sun, 22.0, 180.0, [lit] * 4, PERC, 500.0)
    assert clipped.annual_ac_kwh <= 500.0 * 24 / 1000 + 1e-9
    assert clipped.annual_ac_kwh < free.annual_ac_kwh


def test_panel_cells_mean_of_bits():
    n_p = 70
    vis = np.zeros((2, words_per_cell(n_p)), np.uint32)
    vis[0, 0] = 0b101  # patches 0 and 2
    vis[1, 2] = 1 << 5  # patch 69
    vbar, svf = panel_cells(vis, np.array([255, 0], np.uint8), n_p)
    assert vbar[[0, 1, 2, 69]].tolist() == [0.5, 0.0, 0.5, 0.5] and vbar.sum() == 1.5
    assert svf == 0.5


def test_inverter_sizes():
    sizes = A("inverter.standard_sizes_kw")
    assert inverter_ac_w(3.0) == 3000.0  # 3.0/1.15 = 2.61 → 3
    assert inverter_ac_w(0.1) == 1000.0 * sizes[0]
    assert inverter_ac_w(sizes[-1] * 1.15) == 1000.0 * sizes[-1]
    assert inverter_ac_w(sizes[-1] * 1.15 * 2.5) == 1000.0 * sizes[-1] * 3


def test_from_blocks_months_match_sun_table():
    hours = pd.date_range("2023-01-01", periods=8760, freq="h", tz="UTC")
    z = np.zeros((8760, 4), np.float32)
    blocks = {k: np.zeros(8760, np.float32) for k in ("ghi", "dni", "dhi", "dni_extra", "temp", "wind")}
    blocks.update(zenith=z, azimuth=z, patch=np.full((8760, 4), -1, np.int16))
    s = SunInputs.from_blocks(blocks, hours[0].isoformat())
    assert (s.month == local_month(hours)).all()
    # UTC+6: 31 Jan 17:00 UTC is 23:00 Dhaka (Jan), 18:00 UTC is 1 Feb 00:00 Dhaka (Feb)
    assert s.month[30 * 24 + 17] == 0 and s.month[30 * 24 + 18] == 1
