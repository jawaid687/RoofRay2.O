/**
 * Analytic shadow polygons for LOD1 prisms (SHADE_ENGINE.md §8). Pure functions, used by `shadowEngine.ts`
 * (inside `shadow.worker.ts`) and node tests.
 *
 * All geometry is in a local true-north ENU frame (metres east/north of the area centroid), so the sun
 * azimuth needs no grid-convergence correction here (unlike the UTM sweep in the pipeline).
 *
 *   offset v = −u · (h_A − z) / tan α                    u = (sin A, cos A) toward the sun
 *   shadow_A(z) = F_A ∪ (F_A + v) ∪ ⋃_edges quad(e, e + v)   (convex F: = hull(F ∪ F + v))
 * Concave footprints (and courtyards) are split once into convex pieces P_k (earcut + Hertel–Mehlhorn);
 * the sweep distributes over the union, so shadow_A(z) = ⋃_k hull(P_k ∪ P_k + v): few hulls instead of
 * 2 + n overlapping parts per prism (15× faster on an L-shaped city).
 *   ground  = ⋃_A shadow_A(0) − ⋃ footprints
 *   roof(B) = ⋃_{A: h_A > h_B} shadow_A(h_B) ∩ F_B
 *
 * Boolean ops use Clipper2 (clipper2-ts) on an integer millimetre grid: robust by construction (the
 * float sweep in polygon-clipping threw "Unable to find segment" on the demo city). Every swept part is
 * given positive orientation (footprint holes negative), so one NonZero pass unions any number of parts.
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
import earcut from "earcut";
import Flatbush from "flatbush";
import { A } from "../data/assumptions";
import { RAD } from "./angles";

export type Pair = [number, number];
/** Not closed (last vertex ≠ first). */
export type Ring = Pair[];
/** Outer ring first, then holes. */
export type Polygon = Ring[];
export type MultiPolygon = Polygon[];
/** [x0, y0, x1, y1] in local metres (the lon/lat one is `BBox` in data/source.ts). */
export type LocalBBox = [number, number, number, number];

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
    // WGS84 length of a degree of latitude / longitude, standard series in cos(2φ), cos(4φ) / cos φ, cos(3φ)
    // (e.g. https://en.wikipedia.org/wiki/Geographic_coordinate_system#Length_of_a_degree). Fixed geodesy,
    // not a project assumption, so it stays here rather than in assumptions.json.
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
  holes: Ring[]; // courtyards, not closed
  paths: Paths64; // footprint on the mm grid: outer positive, holes negative (NonZero = the footprint)
  convex: boolean; // outer ring convex and no holes
  pieces: Ring[]; // convex pieces whose union is the footprint ([ring] when convex; [] if degenerate)
  bbox: LocalBBox;
}

export function makePrism(
  id: string,
  h: number,
  ring: Ring,
  holes: Ring[] = []
): Prism {
  const r = openRing(ring);
  const hs = holes.map(openRing).filter((q) => q.length >= 3);
  const convex = hs.length === 0 && isConvex(r);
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
    holes: hs,
    paths: [toPath(r, 0, 0), ...hs.map((q) => toPath(q, 0, 0, -1))],
    convex,
    pieces: convex ? [r] : convexPieces(r, hs),
    bbox: [x0, y0, x1, y1],
  };
}

/**
 * Convex pieces covering a polygon with holes: earcut triangles, then Hertel–Mehlhorn (merge two pieces
 * across a shared diagonal while the result stays convex; at most 4× the optimal piece count).
 */
export function convexPieces(ring: Ring, holes: Ring[] = []): Ring[] {
  const pts: Pair[] = [ring, ...holes].flat();
  const flat = pts.flat();
  const holeIdx: number[] = [];
  let k = ring.length;
  for (const h of holes) {
    holeIdx.push(k);
    k += h.length;
  }
  const tri = earcut(flat, holeIdx);
  // pieces as CCW vertex-index loops
  let polys: number[][] = [];
  for (let t = 0; t < tri.length; t += 3) {
    const loop = [tri[t], tri[t + 1], tri[t + 2]];
    if (cross(pts[loop[0]], pts[loop[1]], pts[loop[2]]) < 0) loop.reverse();
    polys.push(loop);
  }
  let merged = true;
  while (merged) {
    merged = false;
    const owner = new Map<string, number>(); // directed edge "a,b" → piece
    polys.forEach((loop, i) =>
      loop.forEach((a, j) =>
        owner.set(`${a},${loop[(j + 1) % loop.length]}`, i)
      )
    );
    for (let i = 0; i < polys.length && !merged; i++) {
      const P = polys[i];
      for (let j = 0; j < P.length; j++) {
        const u = P[j];
        const v = P[(j + 1) % P.length];
        const q = owner.get(`${v},${u}`);
        if (q === undefined || q === i) continue;
        const Q = polys[q];
        // P: … u → v …, Q: … v → u … ; merged loop = P from v round to u, then Q strictly between u and v
        const loop: number[] = [];
        for (let s = 0; s < P.length; s++) loop.push(P[(j + 1 + s) % P.length]);
        const qu = Q.indexOf(u);
        for (let s = 1; s < Q.length - 1; s++)
          loop.push(Q[(qu + s) % Q.length]);
        if (!isConvex(loop.map((x) => pts[x]))) continue;
        polys = polys.filter((_, x) => x !== i && x !== q);
        polys.push(loop);
        merged = true;
        break;
      }
    }
  }
  return polys.map((loop) => loop.map((x) => pts[x]));
}

// ---------- mm grid conversion ----------

/** Ring + (dx, dy) on the mm grid, oriented positive (`sign` = 1) or negative (−1, holes). */
function toPath(r: Ring, dx: number, dy: number, sign: 1 | -1 = 1): Path64 {
  const p: Path64 = r.map(([x, y]) => ({
    x: Math.round((x + dx) * GRID_PER_M),
    y: Math.round((y + dy) * GRID_PER_M),
  }));
  return signedArea2(p) * sign < 0 ? p.reverse() : p;
}

/** Twice the signed area on the mm grid (hot path; `polygonArea` is the float, metre version). */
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

/** One Clipper2 boolean op (NonZero) → polygons with holes, in metres. */
function booleanToMulti(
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

/**
 * Parts of the swept shadow of `b` on the plane `dh` below its roof, on the mm grid; NonZero-union them.
 * Footprint copies carry their holes (negative), each edge quad is positive, so the winding is never < 0.
 */
function shadowParts(
  b: Prism,
  dh: number,
  sun: Sun,
  step: Pair,
  out: Paths64
): void {
  if (dh <= 0) return;
  const [vx, vy] = shadowOffset(dh, sun, step);
  if (b.pieces.length) {
    for (const piece of b.pieces)
      out.push(
        toPath(
          convexHull(piece.concat(piece.map(([x, y]) => [x + vx, y + vy]))),
          0,
          0
        )
      );
    return;
  }
  // degenerate footprint (earcut found no triangles): general swept-edge construction
  out.push(...b.paths, toPath(b.ring, vx, vy));
  for (const hole of b.holes) out.push(toPath(hole, vx, vy, -1));
  for (const ring of [b.ring, ...b.holes]) {
    const n = ring.length;
    for (let i = 0; i < n; i++) {
      const p = ring[i];
      const q = ring[(i + 1) % n];
      const quad = toPath(
        [p, q, [q[0] + vx, q[1] + vy], [p[0] + vx, p[1] + vy]],
        0,
        0
      );
      if (signedArea2(quad) !== 0) out.push(quad); // edges parallel to the sweep add nothing
    }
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
  return parts.length ? booleanToMulti(ClipType.Union, parts, null) : [];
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
  ground(sun: Sun, clip?: LocalBBox): MultiPolygon {
    const step = shadowStep(sun);
    if (!step) return [];
    const reach = shadowLength(this.hMax, sun, step);
    const ids = clip
      ? this.index.search(...expandToward(clip, step, reach))
      : this.prisms.map((_, i) => i);
    const parts: Paths64 = [];
    for (const i of ids) {
      const A = this.prisms[i];
      if (clip && !sweptHits(A.bbox, shadowOffset(A.h, sun, step), clip))
        continue;
      shadowParts(A, A.h, sun, step, parts);
    }
    if (parts.length === 0) return [];
    const fps = (clip ? this.index.search(...clip) : ids).flatMap(
      (i) => this.prisms[i].paths
    );
    if (!clip) return booleanToMulti(ClipType.Difference, parts, fps);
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
    return shadow.length
      ? booleanToMulti(ClipType.Difference, shadow, fps)
      : [];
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
      const v = shadowOffset(occluder.h - B.h, sun, step);
      if (!sweptHits(occluder.bbox, v, B.bbox)) continue; // the index box is grown by h_max: too coarse
      shadowParts(occluder, occluder.h - B.h, sun, step, parts);
    }
    if (parts.length === 0) return [];
    return booleanToMulti(ClipType.Intersection, B.paths, parts);
  }
}

/** Shadow offset vector of `dh` metres of height, with the §8 near-horizon cap. */
function shadowOffset(dh: number, sun: Sun, step: Pair): Pair {
  const s = shadowLength(dh, sun, step) / (dh * Math.hypot(step[0], step[1]));
  return [step[0] * dh * s, step[1] * dh * s];
}

/**
 * Can box `a`, swept by t·v (t ∈ [0, 1]), touch box `b`? Exact for the boxes (slab test of the segment
 * [0, v] against the Minkowski difference b ⊖ a), so it only drops occluders that cannot reach `b`.
 */
export function sweptHits(a: LocalBBox, v: Pair, b: LocalBBox): boolean {
  const lo = [b[0] - a[2], b[1] - a[3]];
  const hi = [b[2] - a[0], b[3] - a[1]];
  let t0 = 0;
  let t1 = 1;
  for (let k = 0; k < 2; k++) {
    if (Math.abs(v[k]) < 1e-12) {
      if (lo[k] > 0 || hi[k] < 0) return false;
      continue;
    }
    let ta = lo[k] / v[k];
    let tb = hi[k] / v[k];
    if (ta > tb) [ta, tb] = [tb, ta];
    t0 = Math.max(t0, ta);
    t1 = Math.min(t1, tb);
    if (t0 > t1) return false;
  }
  return true;
}

/** Grow `bb` toward the sun (−step direction) by `reach` metres: where occluders of `bb` can stand. */
function expandToward(bb: LocalBBox, step: Pair, reach: number): LocalBBox {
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
