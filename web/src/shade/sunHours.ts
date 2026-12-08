/**
 * Sun-hours accumulation layer (SHADE_ENGINE.md §8): each frame's shadow polygons are rasterised at 1 m and
 * every lit cell gains the frame's weight (hours in day mode, days in year mode). Night frames only add to
 * the total.
 *
 * The grid lives in the local true-north ENU frame (`LocalFrame`). That frame is linear in lon and in lat,
 * so a lon/lat bbox is an axis-aligned rectangle here and the image maps 1:1 onto a BitmapLayer.
 * Row 0 is the north edge; cell (i, j) centre = (x0 + i + 0.5, y1 − j − 0.5).
 */
import { colorAt, type ColormapName } from "../ui/colormap";
import type { Polygon, Ring } from "./geometry";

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
 * Mark cells whose centre lies inside the union of `polys` (each = outer ring + holes, any orientation).
 * Nonzero winding with each outer ring counted +1 and each hole −1, so overlapping polygons (two footprints'
 * roof shadows, say) are a plain union and holes stay open. Centre on an edge: in on the left/bottom side.
 */
export function fillPolygons(
  grid: Grid,
  polys: Polygon[],
  mask: Uint8Array
): void {
  const { x0, y1, cell, width: W, height: H } = grid;
  const rows: number[][] = []; // per row: x, winding delta, x, delta, ...
  for (const poly of polys)
    poly.forEach((r, k) => {
      const n = r.length;
      // orient: outer counter-clockwise (+1 inside), holes clockwise (−1 inside)
      const flip = ringArea2(r) > 0 !== (k === 0) ? -1 : 1;
      for (let e = 0; e < n; e++) {
        const [ax, ay] = r[e];
        const [bx, by] = r[(e + 1) % n];
        if (ay === by) continue;
        const lo = Math.min(ay, by);
        const hi = Math.max(ay, by);
        // CCW ring: upward edges (by > ay) are on the right side of the interior → leaving it to the east
        const d = (by > ay ? -1 : 1) * flip;
        // rows whose centre yc = y1 − (j + 0.5)·cell satisfies lo ≤ yc < hi
        const jA = Math.max(0, Math.floor((y1 - hi) / cell - 0.5) + 1);
        const jB = Math.min(H - 1, Math.floor((y1 - lo) / cell - 0.5));
        for (let j = jA; j <= jB; j++) {
          const yc = y1 - (j + 0.5) * cell;
          if (yc < lo || yc >= hi) continue;
          (rows[j] ??= []).push(ax + ((yc - ay) * (bx - ax)) / (by - ay), d);
        }
      }
    });
  const order: number[] = [];
  for (let j = 0; j < H; j++) {
    const xs = rows[j];
    if (!xs) continue;
    const m = xs.length / 2;
    order.length = m;
    for (let k = 0; k < m; k++) order[k] = k;
    order.sort((a, b) => xs[2 * a] - xs[2 * b]);
    const base = j * W;
    let wind = 0;
    for (let k = 0; k < m; k++) {
      const x = xs[2 * order[k]];
      const before = wind;
      wind += xs[2 * order[k] + 1];
      if (before === 0 && wind !== 0) {
        // span starts at x; find where the winding returns to 0
        let k2 = k + 1;
        let w2 = wind;
        for (; k2 < m; k2++) {
          w2 += xs[2 * order[k2] + 1];
          if (w2 === 0) break;
        }
        const xe = k2 < m ? xs[2 * order[k2]] : x;
        // columns whose centre xc = x0 + (i + 0.5)·cell satisfies x ≤ xc < xe
        const iA = Math.max(0, Math.ceil((x - x0) / cell - 0.5));
        const iB = Math.min(W, Math.ceil((xe - x0) / cell - 0.5));
        for (let i = iA; i < iB; i++) mask[base + i] = 1;
        wind = 0;
        k = k2;
      }
    }
  }
}

/** Twice the signed area (positive = counter-clockwise). */
function ringArea2(r: Ring): number {
  let s = 0;
  for (let i = 0, n = r.length; i < n; i++) {
    const p = r[i];
    const q = r[(i + 1) % n];
    s += p[0] * q[1] - q[0] * p[1];
  }
  return s;
}

/** Sun-hours colour image (row 0 = north). */
export interface HoursRaster {
  width: number;
  height: number;
  data: Uint8ClampedArray; // RGBA
  total: number; // Σ weight of all frames (the colour domain is [0, total])
  frames: number;
}

export class SunHours {
  readonly lit: Float32Array; // Σ weight of frames in which the cell was lit
  private readonly mask: Uint8Array;
  total = 0; // Σ weight of all frames, night ones included (nothing lit)
  frames = 0;

  constructor(readonly grid: Grid) {
    this.lit = new Float32Array(grid.size);
    this.mask = new Uint8Array(grid.size);
  }

  /** One daytime frame: everything outside the shadow polygons is lit for `weight`. */
  add(shadows: Polygon[], weight: number): void {
    this.mask.fill(0);
    fillPolygons(this.grid, shadows, this.mask);
    const { lit, mask } = this;
    for (let k = 0; k < lit.length; k++) if (!mask[k]) lit[k] += weight;
    this.total += weight;
    this.frames++;
  }

  /**
   * A frame with the sun down: counts toward `total` (year mode: a day whose HH:MM is after sunset is a day
   * not in sun), lights nothing.
   */
  addNight(weight: number): void {
    this.total += weight;
    this.frames++;
  }

  reset(): void {
    this.lit.fill(0);
    this.total = 0;
    this.frames = 0;
  }

  /** Colour image through `ramp` over [0, total]; transparent until a frame is added. */
  image(ramp: ColormapName): HoursRaster {
    const out = new Uint8ClampedArray(this.lit.length * 4);
    const res: HoursRaster = {
      width: this.grid.width,
      height: this.grid.height,
      data: out,
      total: this.total,
      frames: this.frames,
    };
    if (this.total <= 0) return res;
    const N = 1024; // LUT steps: < 0.1 % of the domain, finer than 8-bit colour
    const lut = new Uint8ClampedArray(N * 4);
    for (let q = 0; q < N; q++) lut.set(colorAt(ramp, q, 0, N - 1), q * 4);
    const s = (N - 1) / this.total;
    for (let k = 0; k < this.lit.length; k++) {
      const q = Math.min(N - 1, Math.max(0, Math.round(this.lit[k] * s)));
      out.set(lut.subarray(q * 4, q * 4 + 4), k * 4);
    }
    return res;
  }
}
