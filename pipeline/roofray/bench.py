"""Benchmark the shade stage on a synthetic dense city at full z15-tile grid size.

    uv run python -m roofray.bench [--patches N]
"""

from __future__ import annotations

import argparse
import time

import numpy as np
from numba import get_num_threads

from roofray.config import load_area
from roofray.shade.engine import compute_shade
from roofray.solar.sun import build_sun_table
from roofray.tiles import lonlat_to_tile, tile_grid


def synthetic_city(rows: int, cols: int, seed: int = 0, coverage: float = 0.45):
    """Dhaka-like blocks: 8–30 m plots, 3–15 floors, a few towers."""
    rng = np.random.default_rng(seed)
    H = np.zeros((rows, cols), np.float32)
    bid = np.zeros((rows, cols), np.uint32)
    k = 0
    target = coverage * rows * cols
    while (bid > 0).sum() < target:
        w, d = rng.integers(8, 30, 2)
        r, c = rng.integers(0, rows - d), rng.integers(0, cols - w)
        floors = rng.integers(3, 16) if rng.random() > 0.03 else rng.integers(20, 35)
        k += 1
        H[r : r + d, c : c + w] = floors * 3.0
        bid[r : r + d, c : c + w] = k
    return H, bid


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--area", default="dhanmondi")
    ap.add_argument("--patches", type=int, default=0, help="limit patches (0 = all)")
    args = ap.parse_args()

    area = load_area(args.area)
    lat, lon = area.centroid
    z, x, y = area.tile_zoom, *lonlat_to_tile(lon, lat, area.tile_zoom)
    g = tile_grid(z, x, y, area.buffer_m)
    print(f"tile {z}/{x}/{y} grid {g.rows}x{g.cols} = {g.rows * g.cols / 1e6:.2f} M cells, threads={get_num_threads()}")

    t0 = time.perf_counter()
    H, bid = synthetic_city(g.rows, g.cols)
    sun = build_sun_table(lat, lon)
    print(f"setup {time.perf_counter() - t0:.1f}s, patches={sun.n_patches}")
    if args.patches:
        sun.patch_vec = sun.patch_vec[: args.patches]
        sun.patch_alt = sun.patch_alt[: args.patches]
        sun.patch_az = sun.patch_az[: args.patches]
        sun.patch = np.where(sun.patch < args.patches, sun.patch, -1).astype(np.int16)

    # warm-up JIT on a tiny grid
    compute_shade(H[:64, :64].copy(), bid[:64, :64].copy(), sun, (0, 0, 64, 64))
    res = compute_shade(H, bid, sun, g.core_px)
    t = res.timings
    steps = g.rows * g.cols * res.n_patches
    print(f"sweep {t['sweep_s']:.1f}s ({steps / t['sweep_s'] / 1e9:.2f} G cell-steps/s), "
          f"svf {t['svf_s']:.1f}s, roof cells {t['n_cells']:,}, vis {res.vis.nbytes / 1e6:.0f} MB")


if __name__ == "__main__":
    main()
