/**
 * Analytic shadow polygons for LOD1 prisms (SHADE_ENGINE.md §8). Pure functions, for the shadow worker
 * (not built yet) and node tests.
 *
 * All geometry is in a local true-north ENU frame (metres east/north of the area centroid), so the sun
 * azimuth needs no grid-convergence correction here (unlike the UTM sweep in the pipeline).
 *
 *   offset v = −u · (h_A − z) / tan α                    u = (sin A, cos A) toward the sun
 *   shadow_A(z) = F_A ∪ (F_A + v) ∪ ⋃_edges quad(e, e + v)   (convex F: = hull(F ∪ F + v))
 *   ground  = ⋃_A shadow_A(0) − ⋃ footprints
 *   roof(B) = ⋃_{A: h_A > h_B} shadow_A(h_B) ∩ F_B
 *
 * Boolean ops use Clipper2 (clipper2-ts) on an integer millimetre grid: robust by construction (the
 * float sweep in polygon-clipping threw "Unable to find segment" on the demo city). Every swept part is
 * given positive orientation, so one NonZero pass unions any number of parts, convex or not.
 */

import {
  booleanOp,
  ClipType,
  booleanOpWithPolyTree,
  FillRule,
  PolyTree64,
  type Path64,
  type Paths64,
  type PolyPath64,
} from "clipper2-ts";
import Flatbush from "flatbush";
import { A } from "../data/assumptions";
import { RAD } from "./angles";

export type Pair = [number, number];
/** Not closed (last vertex ≠ first). */
export type Ring = Pair[];
/** Outer ring first, then holes. */
export type Polygon = Ring[];
export type MultiPolygon = Polygon[];

/** Integer grid of the boolean ops: 1 mm. Local coords stay < 1e4 m, so products stay far below 2^53. */
export const GRID_PER_M = 1000;

/** SHADE_ENGINE §8: only below CAP_BELOW_ALT_DEG is the shadow length capped at MAX_SHADOW_M ("sun near horizon"). */
export const MAX_SHADOW_M = A("shadow.max_length");
export const CAP_BELOW_ALT_DEG = A("shadow.cap_below_alt");

// ---------- local frame ----------

/** Equirectangular ENU frame around (lat0, lon0). Scale error < 1e-4 within ±2 km (sub-decimetre). */
export class LocalFrame {
  readonly kx: number; // m per degree lon
  readonly ky: number; // m per degree lat
  constructor(
    readonly lat0: number,
    readonly lon0: number
  ) {
    const p = lat0 * RAD;
    this.ky = 111132.954 - 559.822 * Math.cos(2 * p) + 1.175 * Math.cos(4 * p);
    this.kx = 111412.84 * Math.cos(p) - 93.5 * Math.cos(3 * p);
  }
  toLocal(lon: number, lat: number): Pair {
    return [(lon - this.lon0) * this.kx, (lat - this.lat0) * this.ky];
  }
  toLonLat(x: number, y: number): Pair {
    return [this.lon0 + x / this.kx, this.lat0 + y / this.ky];
  }
}

// ---------- buildings ----------

export interface Prism {
  id: string;
  h: number; // m above ground
  ring: Ring; // footprint outer ring, local metres, not closed
  path: Path64; // the same ring on the mm grid, positive orientation
  convex: boolean;
  bbox: [number, number, number, number];
}

export function makePrism(id: string, h: number, ring: Ring): Prism {
  const r = openRing(ring);
  let x0 = Infinity,
    y0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity;
  for (const [x, y] of r) {
    x0 = Math.min(x0, x);
    y0 = Math.min(y0, y);
    x1 = Math.max(x1, x);
    y1 = Math.max(y1, y);
  }
  return {
    id,
    h,
    ring: r,
    path: toPath(r, 0, 0),
    convex: isConvex(r),
    bbox: [x0, y0, x1, y1],
  };
}

// ---------- mm grid conversion ----------

/** Ring + (dx, dy) on the mm grid, positive orientation. */
function toPath(r: Ring, dx: number, dy: number): Path64 {
  const p: Path64 = r.map(([x, y]) => ({
    x: Math.round((x + dx) * GRID_PER_M),
    y: Math.round((y + dy) * GRID_PER_M),
  }));
  return signedArea2(p) < 0 ? p.reverse() : p;
}

function signedArea2(p: Path64): number {
  let s = 0;
  for (let i = 0, n = p.length; i < n; i++) {
    const a = p[i];
    const b = p[(i + 1) % n];
    s += a.x * b.y - b.x * a.y;
  }
  return s;
}

function toRing(p: Path64): Ring {
  return p.map((q) => [q.x / GRID_PER_M, q.y / GRID_PER_M]);
}

/** PolyTree → polygons with holes (islands inside holes become their own polygons). */
function treeToMulti(tree: PolyPath64): MultiPolygon {
  const out: MultiPolygon = [];
  const walkOuter = (node: PolyPath64) => {
    const poly: Polygon = [toRing(node.polygon!)];
    for (let i = 0; i < node.count; i++) {
      const hole = node.child(i);
      poly.push(toRing(hole.polygon!));
      for (let j = 0; j < hole.count; j++) walkOuter(hole.child(j));
    }
    out.push(poly);
  };
  for (let i = 0; i < tree.count; i++) walkOuter(tree.child(i));
  return out;
}

function op(
  clip: ClipType,
  subject: Paths64,
  clipPaths: Paths64 | null
): MultiPolygon {
  const tree = new PolyTree64();
  booleanOpWithPolyTree(clip, subject, clipPaths, tree, FillRule.NonZero);
  return treeToMulti(tree);
}

function openRing(r: Ring): Ring {
  const n = r.length;
  return n > 1 && r[0][0] === r[n - 1][0] && r[0][1] === r[n - 1][1]
    ? r.slice(0, n - 1)
    : r.slice();
}

function cross(o: Pair, a: Pair, b: Pair): number {
  return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
}

export function isConvex(r: Ring): boolean {
  const n = r.length;
  if (n < 3) return false;
  let sign = 0;
  for (let i = 0; i < n; i++) {
    const c = cross(r[i], r[(i + 1) % n], r[(i + 2) % n]);
    if (Math.abs(c) < 1e-9) continue;
    const s = Math.sign(c);
    if (sign === 0) sign = s;
    else if (s !== sign) return false;
  }
  return sign !== 0;
}

/** Andrew's monotone chain; CCW, not closed. */
export function convexHull(pts: Pair[]): Ring {
  const p = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (p.length < 3) return p;
  const lower: Pair[] = [];
  for (const q of p) {
    while (
      lower.length >= 2 &&
      cross(lower[lower.length - 2], lower[lower.length - 1], q) <= 0
    )
      lower.pop();
    lower.push(q);
  }
  const upper: Pair[] = [];
  for (let i = p.length - 1; i >= 0; i--) {
    const q = p[i];
    while (
      upper.length >= 2 &&
      cross(upper[upper.length - 2], upper[upper.length - 1], q) <= 0
    )
      upper.pop();
    upper.push(q);
  }
  return lower.slice(0, -1).concat(upper.slice(0, -1));
}

// ---------- sun ----------

export interface Sun {
  altitude: number; // deg
  azimuth: number; // deg clockwise from true N
}

/** True when shadow lengths are capped; the UI shows "sun near horizon". */
export function nearHorizon(sun: Sun): boolean {
  return sun.altitude > 0 && sun.altitude < CAP_BELOW_ALT_DEG;
}

/** Shadow length of `dh` metres of height (`step` = shadowStep(sun)), with the §8 near-horizon cap. */
export function shadowLength(dh: number, sun: Sun, step: Pair): number {
  const L = dh * Math.hypot(step[0], step[1]);
  return nearHorizon(sun) ? Math.min(L, MAX_SHADOW_M) : L;
}

/** Ground-plane shadow offset per metre of height above the receiver, or null when the sun is down. */
export function shadowStep(sun: Sun): Pair | null {
  if (sun.altitude <= 0) return null;
  const k = 1 / Math.tan(sun.altitude * RAD);
  const a = sun.azimuth * RAD;
  return [-Math.sin(a) * k, -Math.cos(a) * k];
}

/** Parts of the swept shadow of `b` on the plane `dh` below its roof (mm grid, positive; NonZero-union them). */
function shadowParts(
  b: Prism,
  dh: number,
  sun: Sun,
  step: Pair,
  out: Paths64
): void {
  if (dh <= 0) return;
  const s = shadowLength(dh, sun, step) / (dh * Math.hypot(step[0], step[1]));
  const vx = step[0] * dh * s;
  const vy = step[1] * dh * s;
  const moved: Ring = b.ring.map(([x, y]) => [x + vx, y + vy]);
  if (b.convex) {
    out.push(toPath(convexHull(b.ring.concat(moved)), 0, 0));
    return;
  }
  out.push(b.path, toPath(b.ring, vx, vy));
  const n = b.ring.length;
  for (let i = 0; i < n; i++) {
    const p = b.ring[i];
    const q = b.ring[(i + 1) % n];
    const quad = toPath(
      [p, q, [q[0] + vx, q[1] + vy], [p[0] + vx, p[1] + vy]],
      0,
      0
    );
    if (signedArea2(quad) !== 0) out.push(quad); // edges parallel to the sweep add nothing
  }
}

/** Shadow of prism `b` on the horizontal plane `dh` metres below its roof. */
export function prismShadow(
  b: Prism,
  dh: number,
  sun: Sun,
  step: Pair
): MultiPolygon {
  const parts: Paths64 = [];
  shadowParts(b, dh, sun, step, parts);
  return parts.length ? op(ClipType.Union, parts, null) : [];
}

// ---------- layers ----------

export class ShadowScene {
  readonly index: Flatbush;
  readonly hMax: number;
  constructor(readonly prisms: Prism[]) {
    this.index = new Flatbush(Math.max(prisms.length, 1));
    for (const b of prisms) this.index.add(...b.bbox);
    if (prisms.length === 0) this.index.add(0, 0, 0, 0);
    this.index.finish();
    this.hMax = prisms.reduce((m, b) => Math.max(m, b.h), 0);
  }

  /** ⋃ shadow_A(0) − ⋃ footprints, for prisms whose shadow can reach `clip` (local bbox). */
  ground(sun: Sun, clip?: [number, number, number, number]): MultiPolygon {
    const step = shadowStep(sun);
    if (!step) return [];
    const reach = shadowLength(this.hMax, sun, step);
    const ids = clip
      ? this.index.search(...expandToward(clip, step, reach))
      : this.prisms.map((_, i) => i);
    const parts: Paths64 = [];
    for (const i of ids)
      shadowParts(this.prisms[i], this.prisms[i].h, sun, step, parts);
    if (parts.length === 0) return [];
    const fps = (clip ? this.index.search(...clip) : ids).map(
      (i) => this.prisms[i].path
    );
    if (!clip) return op(ClipType.Difference, parts, fps);
    // Intersect with the clip box first so the difference only sees the visible pieces. Not rectClip:
    // it clips each path on its own and mishandled big shadow unions with holes (quadrant test, alt 25°).
    const [x0, y0, x1, y1] = clip;
    const box = toPath(
      [
        [x0, y0],
        [x1, y0],
        [x1, y1],
        [x0, y1],
      ],
      0,
      0
    );
    const shadow = booleanOp(
      ClipType.Intersection,
      [box],
      parts,
      FillRule.NonZero
    );
    return shadow.length ? op(ClipType.Difference, shadow, fps) : [];
  }

  /** Shadow cast onto roof `target` by taller neighbours: ⋃ shadow_A(h_B) ∩ F_B. */
  roof(target: number, sun: Sun): MultiPolygon {
    const step = shadowStep(sun);
    const B = this.prisms[target];
    if (!step || B.h >= this.hMax) return [];
    const reach = shadowLength(this.hMax - B.h, sun, step);
    const parts: Paths64 = [];
    for (const i of this.index.search(...expandToward(B.bbox, step, reach))) {
      const occluder = this.prisms[i];
      if (i === target || occluder.h <= B.h) continue;
      shadowParts(occluder, occluder.h - B.h, sun, step, parts);
    }
    if (parts.length === 0) return [];
    return op(ClipType.Intersection, [B.path], parts);
  }
}

/** Grow `bb` toward the sun (−step direction) by `reach` metres: where occluders of `bb` can stand. */
function expandToward(
  bb: [number, number, number, number],
  step: Pair,
  reach: number
): [number, number, number, number] {
  const n = Math.hypot(step[0], step[1]) || 1;
  const dx = (-step[0] / n) * reach;
  const dy = (-step[1] / n) * reach;
  return [
    bb[0] + Math.min(dx, 0),
    bb[1] + Math.min(dy, 0),
    bb[2] + Math.max(dx, 0),
    bb[3] + Math.max(dy, 0),
  ];
}

export function polygonArea(mp: MultiPolygon): number {
  let a = 0;
  for (const poly of mp)
    poly.forEach((ring, k) => {
      let s = 0;
      for (let i = 0; i < ring.length; i++) {
        const p = ring[i];
        const q = ring[(i + 1) % ring.length];
        s += p[0] * q[1] - q[0] * p[1];
      }
      a += (k === 0 ? 1 : -1) * Math.abs(s / 2);
    });
  return a;
}
