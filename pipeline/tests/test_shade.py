import math

import numpy as np
import pandas as pd
import pvlib
import pytest

from roofray.shade.engine import compute_shade, patch_sun_hours, receiver_heights
from roofray.shade.sweep import horizon_svf, sweep_lit, unpack_bits
from roofray.solar.sun import build_sun_table, sun_vectors

DHAKA = (23.746, 90.376)
EPS = 0.05


def tower_shadow_length(h, alt_deg, az_deg, n=601):
    """Shade a 1-cell tower in an empty grid; return farthest shaded ground distance along −u."""
    H = np.zeros((n, n), np.float32)
    rc = n // 2
    H[rc, rc] = h
    Z = H.copy()  # ground receivers at z=0; the tower's own cell irrelevant
    lit = np.empty(H.shape, np.uint8)
    a, z = math.radians(az_deg), math.radians(alt_deg)
    sweep_lit(H, Z, math.tan(z), math.sin(a), math.cos(a), EPS, lit)
    rr, cc = np.nonzero(lit == 0)
    keep = ~((rr == rc) & (cc == rc))
    rr, cc = rr[keep], cc[keep]
    east = cc - rc
    north = rc - rr
    along = -(east * math.sin(a) + north * math.cos(a))  # distance away from the sun
    across = east * math.cos(a) - north * math.sin(a)
    return along.max(), np.abs(across).max(), along.min()


@pytest.mark.parametrize("alt", [15.0, 30.0, 45.0, 60.0, 75.0])
@pytest.mark.parametrize("az", [0.0, 23.0, 45.0, 90.0, 135.0, 180.0, 200.0, 270.0, 333.0])
def test_shadow_length_single_tower(alt, az):
    h = 30.0
    L = (h - EPS) / math.tan(math.radians(alt))
    far, across, near = tower_shadow_length(h, alt, az)
    assert abs(far - L) <= 1.0 + 1e-9, (far, L)
    assert across <= 1.0 + 1e-9  # nearest-cell rounding at occluder and receiver: ≤ 0.5 + 0.5 cell
    assert near > 0  # nothing shaded on the sun side


def test_shadow_length_box_real_sun():
    """20 m box, Dhaka 21 Dec 12:00 local (06:00 UTC) — shadow tip vs h / tan(alt)."""
    t = pd.DatetimeIndex(["2023-12-21 06:00"], tz="UTC")
    sp = pvlib.solarposition.get_solarposition(t, *DHAKA, method="nrel_numpy")
    alt = float(sp["apparent_elevation"].iloc[0])
    az = float(sp["azimuth"].iloc[0])
    h = 20.0
    n = 301
    H = np.zeros((n, n), np.float32)
    H[140:160, 140:160] = h
    bid = (H > 0).astype(np.uint32)
    Z = receiver_heights(H, bid)
    lit = np.empty(H.shape, np.uint8)
    a, z = math.radians(az), math.radians(alt)
    sweep_lit(H, Z, math.tan(z), math.sin(a), math.cos(a), EPS, lit)
    assert lit[140:160, 140:160].all(), "flat roof must not self-shade"
    # shadow along the column through the box centre (sun is ~due south → shadow north)
    col = lit[:140, 150]
    shaded_rows = np.nonzero(col == 0)[0]
    tip = 140 - shaded_rows.min()  # metres from the north-row occluder cell centres to the farthest shaded cell centre
    L = (h - EPS) / math.tan(z) * abs(math.cos(a))  # northward component
    assert abs(tip - L) <= 1.0, (tip, L)


def test_svf_open_and_canyon():
    n = 201
    H = np.zeros((n, n), np.float32)
    H[100, 100] = 10.0
    Z = H + 0.5
    r = np.array([100], np.int32)
    c = np.array([100], np.int32)
    svf = np.empty(1, np.float32)
    horizon_svf(H, Z, r, c, 32, 100, float(H.max()), svf)
    assert svf[0] == pytest.approx(1.0)
    # surrounded by a 30 m wall ring at 10 m radius: horizon = atan(19.5/10) in every direction
    yy, xx = np.mgrid[:n, :n]
    ring = np.abs(np.hypot(yy - 100, xx - 100) - 10) < 0.8
    H2 = H.copy()
    H2[ring] = 30.0
    horizon_svf(H2, H2 * 0 + Z, r, c, 32, 100, float(H2.max()), svf)
    g = math.atan(19.5 / 10)
    assert svf[0] == pytest.approx(1 - math.sin(g) ** 2, abs=0.06)


def random_city(n=240, seed=1):
    rng = np.random.default_rng(seed)
    H = np.zeros((n, n), np.float32)
    bid = np.zeros((n, n), np.uint32)
    k = 0
    for _ in range(60):
        w, d = rng.integers(8, 25, 2)
        r, c = rng.integers(0, n - 25, 2)
        k += 1
        H[r : r + d, c : c + w] = rng.uniform(6, 45)
        bid[r : r + d, c : c + w] = k
    return H, bid


def test_patch_binning_vs_exact_annual_beam():
    """SHADE_ENGINE.md §3 acceptance: binned vs exact annual beam < 1 %."""
    sun = build_sun_table(*DHAKA)
    H, bid = random_city()
    n = H.shape[0]
    core = (0, 0, n, n)
    res = compute_shade(H, bid, sun, core)
    bits = unpack_bits(res.vis, sun.n_patches)  # [cells, patches]

    # clear-sky DNI per sub-sample, horizontal beam weight = DNI · cos z / n_sub (Wh/m²)
    loc = pvlib.location.Location(*DHAKA)
    zen = sun.zenith.ravel()
    az = sun.azimuth.ravel()
    day = sun.patch.ravel() >= 0
    times = pd.date_range("2023-01-01", periods=zen.size, freq="15min", tz="UTC") + pd.Timedelta("7.5min")
    cs = loc.get_clearsky(times, model="ineichen")
    w = cs["dni"].to_numpy() * np.cos(np.radians(zen)) / sun.n_sub
    w = np.where(day, w, 0.0)

    # binned: each sample uses its patch's visibility
    pw = np.bincount(np.where(day, sun.patch.ravel(), 0), weights=w, minlength=sun.n_patches)
    binned = bits.astype(np.float64) @ pw

    # exact: one sweep per daylight sample at its own sun vector
    Z = receiver_heights(H, bid)
    lit = np.empty(H.shape, np.uint8)
    exact = np.zeros(res.cell_r.size)
    for i in np.nonzero(day & (w > 0))[0]:
        a = math.radians(az[i])
        e = math.radians(90.0 - zen[i])
        sweep_lit(H, Z, math.tan(e), math.sin(a), math.cos(a), EPS, lit)
        exact += lit[res.cell_r, res.cell_c] * w[i]

    total_err = abs(binned.sum() - exact.sum()) / exact.sum()
    cell_err = np.abs(binned - exact) / np.maximum(exact, 1e-9)
    print(f"patches={sun.n_patches} total_err={total_err:.4%} cell p50={np.median(cell_err):.4%} "
          f"p95={np.percentile(cell_err, 95):.4%} max={cell_err.max():.4%}")
    assert total_err < 0.01
    assert np.percentile(cell_err, 95) < 0.01
    assert cell_err.max() < 0.10  # shadow-edge cells only (SHADE_ENGINE.md §3 acceptance)


def test_sun_table_sanity():
    sun = build_sun_table(*DHAKA)
    hours = patch_sun_hours(sun)
    assert 4300 < hours.sum() < 4500  # ~12 h/day of daylight at 23.8°N
    assert 500 < sun.n_patches < 3000
    np.testing.assert_allclose(np.linalg.norm(sun.patch_vec, axis=1), 1.0, atol=1e-6)
    # every daylight sample is within ~one patch width of its patch's mean vector
    day = sun.patch >= 0
    v = sun_vectors(sun.zenith[day], sun.azimuth[day])
    cosang = (v * sun.patch_vec[sun.patch[day]]).sum(1)
    assert np.degrees(np.arccos(np.clip(cosang, -1, 1))).max() < 2 * sun.dalt


def test_grid_convergence_rotates_shadow():
    """Sun azimuths are true; the UTM grid is rotated by the meridian convergence (~1.06° in Dhaka, zone 46).
    A 60 m pole lit from true east must shade a receiver 150 m west and ~2.8 m north of it on the grid."""
    from roofray.shade.engine import grid_north_azimuth
    from roofray.solar.sun import SunTable

    from pyproj import Transformer

    x, y = Transformer.from_crs(4326, 32646, always_xy=True).transform(90.376, 23.746)
    conv = grid_north_azimuth(x, y, 32646)
    assert 1.0 < conv < 1.1, conv
    n = 401
    rc = n // 2
    H = np.zeros((n, n), np.float32)
    H[rc, rc] = 60.0
    rows = np.arange(rc - 8, rc + 9, dtype=np.int32)
    H[rows, rc - 150] = 1.0
    bid = (H > 0).astype(np.uint32)
    sun = SunTable(pd.DatetimeIndex(["2023-03-21"], tz="UTC"), np.zeros((1, 1)), np.zeros((1, 1)),
                   np.zeros((1, 1), np.int16), sun_vectors(np.array([80.0]), np.array([90.0])), np.array([10.0]),
                   np.array([90.0]), 2.0)
    cells = (rows, np.full(rows.size, rc - 150, np.int32))

    def shaded_rows(g):
        res = compute_shade(H, bid, sun, (0, 0, n, n), cells, grid_north_deg=g)
        return rows[unpack_bits(res.vis, 1)[:, 0] == 0]

    expect = rc - 150 * math.tan(math.radians(conv))  # north = smaller row
    assert abs(shaded_rows(0.0).mean() - rc) <= 1.0
    assert abs(shaded_rows(conv).mean() - expect) <= 1.0, (shaded_rows(conv), expect)
