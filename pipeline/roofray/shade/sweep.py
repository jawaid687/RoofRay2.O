"""Shadow-sweep beam visibility (SHADE_ENGINE.md §4), CPU backend (numba).

For one sun direction (azimuth A, altitude α) a receiver at height Z[p] is shaded iff
    ∃ d > 0 :  H(p + d·u) > Z[p] + d·tan α          (u = horizontal direction to the sun)

O(N) per direction: march lines parallel to the shadow direction (away from the sun)
carrying a running "shadow surface" S that drops by tan α per metre and is raised by
every height it passes. Lines step one cell along the dominant axis and use the
nearest cell on the minor axis, so every grid cell is visited by exactly one line
(no write races; one thread per line) and lateral error is ≤ 0.5 cell.

Grid convention: row 0 = north, col 0 = west (shared/schemas/height_tile.md).
"""

from __future__ import annotations

import math

import numpy as np
from numba import njit, prange, uint32


@njit(parallel=True, fastmath=True, cache=True, boundscheck=False)
def sweep_lit(H, Z, tan_alt, sin_az, cos_az, eps, lit):
    """Write lit[r, c] = 1 if cell is sunlit for this sun direction, else 0.

    H: float32[rows, cols] occluder heights (m above ground).
    Z: float32[rows, cols] receiver heights (H + z_eval).
    """
    rows, cols = H.shape
    # shadow direction in grid coords (col → east, row → south), away from the sun
    dc = -sin_az
    dr = cos_az
    if abs(dc) >= abs(dr):
        col_major = True
        n_major, n_minor = cols, rows
        fwd = dc > 0
        slope = dr / abs(dc)
    else:
        col_major = False
        n_major, n_minor = rows, cols
        fwd = dr > 0
        slope = dc / abs(dr)
    drop = math.sqrt(1.0 + slope * slope) * tan_alt
    span = int(math.ceil(abs(slope) * (n_major - 1)))
    if slope >= 0:
        k0 = -span
        k1 = n_minor
    else:
        k0 = 0
        k1 = n_minor + span

    for kk in prange(k1 - k0):
        k = k0 + kk
        S = -1e30
        for t in range(n_major):
            mi = k + int(math.floor(slope * t + 0.5))
            if mi < 0 or mi >= n_minor:
                S -= drop
                continue
            m = t if fwd else n_major - 1 - t
            if col_major:
                r = mi
                c = m
            else:
                r = m
                c = mi
            lit[r, c] = 0 if S > Z[r, c] + eps else 1
            h = H[r, c]
            if h > S:
                S = h
            S -= drop


@njit(parallel=True, cache=True, boundscheck=False)
def pack_bits(lit, cell_r, cell_c, vis, p):
    """Set bit p of vis[i] where cell i is lit."""
    word = p >> 5
    bit = uint32(1) << uint32(p & 31)
    for i in prange(cell_r.size):
        if lit[cell_r[i], cell_c[i]]:
            vis[i, word] |= bit


@njit(parallel=True, cache=True, boundscheck=False)
def accumulate_lit(lit, out, weight, r0, c0):
    """out += weight · lit over the window starting at (r0, c0)."""
    rows, cols = out.shape
    for r in prange(rows):
        for c in range(cols):
            if lit[r0 + r, c0 + c]:
                out[r, c] += weight


@njit(parallel=True, fastmath=True, cache=True, boundscheck=False)
def horizon_svf(H, Z, cell_r, cell_c, n_dir, radius, h_max, svf):
    """Horizontal sky-view factor per cell (SHADE_ENGINE.md §5).

    γ_i = max_d atan((H(p + d·u_i) − z_p) / d), clamped ≥ 0; SVF_h = 1 − mean(sin² γ_i).
    Rays march 1 m; stop early once no remaining height in the grid can raise γ.
    """
    rows, cols = H.shape
    for i in prange(cell_r.size):
        r = cell_r[i]
        c = cell_c[i]
        z = Z[r, c]
        acc = 0.0
        for d in range(n_dir):
            a = 2.0 * math.pi * d / n_dir
            dx = math.sin(a)
            dy = math.cos(a)
            best = 0.0  # tan γ
            for s in range(1, radius + 1):
                if (h_max - z) <= best * s:
                    break
                cc = int(math.floor(c + 0.5 + dx * s))
                rr = int(math.floor(r + 0.5 - dy * s))
                if cc < 0 or cc >= cols or rr < 0 or rr >= rows:
                    break
                tg = (H[rr, cc] - z) / s
                if tg > best:
                    best = tg
            acc += best * best / (1.0 + best * best)  # sin²(atan t)
        svf[i] = 1.0 - acc / n_dir


def words_per_cell(n_patches: int) -> int:
    return (n_patches + 31) // 32


def unpack_bits(vis: np.ndarray, n_patches: int) -> np.ndarray:
    """uint32[n_cells, words] → bool[n_cells, n_patches] (tests / debugging)."""
    bits = np.unpackbits(vis.view(np.uint8), axis=1, bitorder="little")
    return bits[:, :n_patches].astype(bool)
