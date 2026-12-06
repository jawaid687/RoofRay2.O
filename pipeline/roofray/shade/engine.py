"""Shade stage driver: height tile + sun table → per-roof-cell bitmasks, SVF, ground sun-hours.

The only geometry input is the height tile (H, bid) — CLAUDE.md rule 2.
"""

from __future__ import annotations

import logging
import math
import os
import time
from dataclasses import dataclass

import numpy as np

from roofray.config import A
from roofray.shade.sweep import accumulate_lit, horizon_svf, pack_bits, sweep_lit, words_per_cell
from roofray.solar.sun import SunTable

log = logging.getLogger(__name__)


def get_backend() -> str:
    """'cpu' or 'gpu'. ROOFRAY_BACKEND overrides. The CPU path must always work."""
    want = os.environ.get("ROOFRAY_BACKEND", "auto").lower()
    if want == "cpu":
        return "cpu"
    # GPU backend is not implemented yet (dev machine is AMD/Vulkan; see CLAUDE.md open question)
    if want == "gpu":
        log.warning("ROOFRAY_BACKEND=gpu requested but no GPU backend is available; using cpu")
    return "cpu"


@dataclass
class ShadeResult:
    cell_r: np.ndarray  # int32[n_cells] row in the height tile
    cell_c: np.ndarray  # int32[n_cells]
    vis: np.ndarray  # uint32[n_cells, words]
    svf_h: np.ndarray  # float32[n_cells]
    ground_sun_hours: np.ndarray  # float32[core_rows, core_cols], annual hours of direct sun at ground (z=0); NaN on building cells
    n_patches: int
    timings: dict


def roof_cells(bid: np.ndarray, core_px: tuple[int, int, int, int] | None = None) -> tuple[np.ndarray, np.ndarray]:
    mask = bid > 0
    if core_px is not None:
        r0, c0, r1, c1 = core_px
        win = np.zeros_like(mask)
        win[r0:r1, c0:c1] = True
        mask &= win
    r, c = np.nonzero(mask)
    return r.astype(np.int32), c.astype(np.int32)


def receiver_heights(H: np.ndarray, bid: np.ndarray) -> np.ndarray:
    z_roof = float(A("engine.z_eval_roof"))
    z_ground = float(A("engine.z_eval_ground"))
    return (H + np.where(bid > 0, z_roof, z_ground)).astype(np.float32)


def patch_sun_hours(sun: SunTable) -> np.ndarray:
    """Hours of sun (above horizon) represented by each patch over the year."""
    p = sun.patch.ravel()
    p = p[p >= 0]
    return np.bincount(p, minlength=sun.n_patches).astype(np.float64) / sun.n_sub


def compute_shade(
    H: np.ndarray,
    bid: np.ndarray,
    sun: SunTable,
    core_px: tuple[int, int, int, int],
    cells: tuple[np.ndarray, np.ndarray] | None = None,
) -> ShadeResult:
    get_backend()
    H = np.ascontiguousarray(H, dtype=np.float32)
    Z = receiver_heights(H, bid)
    eps = float(A("engine.shade_epsilon"))
    cell_r, cell_c = cells if cells is not None else roof_cells(bid, core_px)
    n_cells = cell_r.size
    n_p = sun.n_patches
    vis = np.zeros((n_cells, words_per_cell(n_p)), dtype=np.uint32)
    r0, c0, r1, c1 = core_px
    ground = np.zeros((r1 - r0, c1 - c0), dtype=np.float32)
    lit = np.empty(H.shape, dtype=np.uint8)
    hours = patch_sun_hours(sun)

    t0 = time.perf_counter()
    for p in range(n_p):
        alt = math.radians(sun.patch_alt[p])
        az = math.radians(sun.patch_az[p])
        sweep_lit(H, Z, math.tan(alt), math.sin(az), math.cos(az), eps, lit)
        pack_bits(lit, cell_r, cell_c, vis, p)
        accumulate_lit(lit, ground, np.float32(hours[p]), r0, c0)
    ground[bid[r0:r1, c0:c1] > 0] = np.nan  # ground layer only (SHADE_ENGINE.md §4): roofs are nodata
    t_sweep = time.perf_counter() - t0

    t0 = time.perf_counter()
    svf = np.empty(n_cells, dtype=np.float32)
    horizon_svf(H, Z, cell_r, cell_c, int(A("engine.horizon_dirs")), int(A("engine.horizon_radius")), float(H.max()), svf)
    t_svf = time.perf_counter() - t0

    timings = {"sweep_s": t_sweep, "svf_s": t_svf, "n_patches": n_p, "n_cells": int(n_cells), "grid": list(H.shape)}
    log.info("shade: %s", timings)
    return ShadeResult(cell_r, cell_c, vis, svf, ground, n_p, timings)
