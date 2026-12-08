/**
 * Sun-hours accumulation layer (SHADE_ENGINE.md §8): each frame's shadow polygons are rasterised at 1 m and
 * every lit cell gains the frame's weight (hours in day mode, days in year mode).
 *
 * The grid lives in the local true-north ENU frame (`LocalFrame`). That frame is linear in lon and in lat,
 * so a lon/lat bbox is an axis-aligned rectangle here and the image maps 1:1 onto a BitmapLayer.
 * Row 0 is the north edge; cell (i, j) centre = (x0 + i + 0.5, y1 − j − 0.5).
 */
import { colorAt, type ColormapName } from "../ui/colormap";
import type { Ring } from "./geometry";

const EDGE_EPS = 1e-6; // cells

export class Grid {
  readonly width: number;
  readonly height: number;
  constructor(
    readonly x0: number, // west edge, local m
    readonly y1: number, // north edge, local m
    x1: number,
    y0: number,
    readonly cell = 1
  ) {
    // − EDGE_EPS: a lon/lat round trip puts an edge at 100.0000000001 m; don't add a sliver column for it
    this.width = Math.max(1, Math.ceil((x1 - x0) / cell - EDGE_EPS));
    this.height = Math.max(1, Math.ceil((y1 - y0) / cell - EDGE_EPS));
  }
  get size(): number {
    return this.width * this.height;
  }
  /** [west, south, east, north] edges of the full grid, local m. */
  get extent(): [number, number, number, number] {
    return [
      this.x0,
      this.y1 - this.height * this.cell,
      this.x0 + this.width * this.cell,
      this.y1,
    ];
  }
}

/**
 * Mark cells whose centre lies inside `rings` (even-odd over all rings together; callers pass disjoint
 * polygons, holes included). Centre on an edge: in if the edge is its left/bottom side (half-open).
 */
export function fillRings(grid: Grid, rings: Ring[], mask: Uint8Array): void {
  const { x0, y1, cell, width: W, height: H } = grid;
  const rows: number[][] = [];
  for (const r of rings) {
    const n = r.length;
    for (let k = 0; k < n; k++) {
      const [ax, ay] = r[k];
      const [bx, by] = r[(k + 1) % n];
      if (ay === by) continue;
      const lo = Math.min(ay, by);
      const hi = Math.max(ay, by);
      // rows whose centre yc = y1 − (j + 0.5)·cell satisfies lo ≤ yc < hi
      const jA = Math.max(0, Math.floor((y1 - hi) / cell - 0.5) + 1);
      const jB = Math.min(H - 1, Math.floor((y1 - lo) / cell - 0.5));
      for (let j = jA; j <= jB; j++) {
        const yc = y1 - (j + 0.5) * cell;
        if (yc < lo || yc >= hi) continue;
        (rows[j] ??= []).push(ax + ((yc - ay) * (bx - ax)) / (by - ay));
      }
    }
  }
  for (let j = 0; j < H; j++) {
    const xs = rows[j];
    if (!xs) continue;
    xs.sort((a, b) => a - b);
    const base = j * W;
    for (let k = 0; k + 1 < xs.length; k += 2) {
      // columns whose centre xc = x0 + (i + 0.5)·cell satisfies xa ≤ xc < xb
      const iA = Math.max(0, Math.ceil((xs[k] - x0) / cell - 0.5));
      const iB = Math.min(W, Math.ceil((xs[k + 1] - x0) / cell - 0.5));
      for (let i = iA; i < iB; i++) mask[base + i] = 1;
    }
  }
}

export class SunHours {
  readonly lit: Float32Array; // Σ weight of frames in which the cell was lit
  private readonly mask: Uint8Array;
  total = 0; // Σ weight of all frames with the sun up
  frames = 0;

  constructor(readonly grid: Grid) {
    this.lit = new Float32Array(grid.size);
    this.mask = new Uint8Array(grid.size);
  }

  /** One frame: everything outside the shadow rings is lit for `weight`. */
  add(shadowRings: Ring[], weight: number): void {
    this.mask.fill(0);
    fillRings(this.grid, shadowRings, this.mask);
    const { lit, mask } = this;
    for (let k = 0; k < lit.length; k++) if (!mask[k]) lit[k] += weight;
    this.total += weight;
    this.frames++;
  }

  reset(): void {
    this.lit.fill(0);
    this.total = 0;
    this.frames = 0;
  }

  /** RGBA image (row 0 = north) through `ramp` over [0, total]; transparent until a frame is added. */
  image(ramp: ColormapName): Uint8ClampedArray {
    const out = new Uint8ClampedArray(this.lit.length * 4);
    if (this.total <= 0) return out;
    const N = 1024; // LUT steps: < 0.1 % of the domain, finer than 8-bit colour
    const lut = new Uint8ClampedArray(N * 4);
    for (let q = 0; q < N; q++) lut.set(colorAt(ramp, q, 0, N - 1), q * 4);
    const s = (N - 1) / this.total;
    for (let k = 0; k < this.lit.length; k++) {
      const q = Math.min(N - 1, Math.max(0, Math.round(this.lit[k] * s)));
      out.set(lut.subarray(q * 4, q * 4 + 4), k * 4);
    }
    return out;
  }
}
