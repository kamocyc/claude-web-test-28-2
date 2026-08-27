import { type Vec2, sub, dot, cross, len, norm, fromAngle, clamp } from './vec';

/**
 * Oriented bounding box. `hw` is the half-extent along the local +x axis
 * (for a building this is the road-facing frontage), `hh` the half-extent along
 * local +y (the depth away from the road). `rot` is the local +x axis angle.
 */
export interface OBB {
  cx: number;
  cy: number;
  hw: number;
  hh: number;
  rot: number;
}

export interface AABB {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** Touching is legal, overlapping is not, so all overlap tests use this slack. */
export const TOUCH_EPS = 1e-6;

export function obb(cx: number, cy: number, hw: number, hh: number, rot: number): OBB {
  return { cx, cy, hw, hh, rot };
}

/** OBB covering a segment widened by `halfWidth` on both sides (a road corridor). */
export function obbFromSegment(a: Vec2, b: Vec2, halfWidth: number): OBB {
  const d = sub(b, a);
  const l = len(d);
  return {
    cx: (a.x + b.x) / 2,
    cy: (a.y + b.y) / 2,
    hw: l / 2,
    hh: halfWidth,
    rot: Math.atan2(d.y, d.x),
  };
}

export function obbCorners(o: OBB): [Vec2, Vec2, Vec2, Vec2] {
  const c = Math.cos(o.rot);
  const s = Math.sin(o.rot);
  const ax = c * o.hw;
  const ay = s * o.hw;
  const bx = -s * o.hh;
  const by = c * o.hh;
  return [
    { x: o.cx - ax - bx, y: o.cy - ay - by },
    { x: o.cx + ax - bx, y: o.cy + ay - by },
    { x: o.cx + ax + bx, y: o.cy + ay + by },
    { x: o.cx - ax + bx, y: o.cy - ay + by },
  ];
}

export function obbAABB(o: OBB): AABB {
  const ex = Math.abs(Math.cos(o.rot)) * o.hw + Math.abs(Math.sin(o.rot)) * o.hh;
  const ey = Math.abs(Math.sin(o.rot)) * o.hw + Math.abs(Math.cos(o.rot)) * o.hh;
  return { minX: o.cx - ex, minY: o.cy - ey, maxX: o.cx + ex, maxY: o.cy + ey };
}

export function aabbOverlap(a: AABB, b: AABB, eps = TOUCH_EPS): boolean {
  return a.minX < b.maxX - eps && b.minX < a.maxX - eps && a.minY < b.maxY - eps && b.minY < a.maxY - eps;
}

/** Grow an OBB by `m` on every side. */
export function obbExpand(o: OBB, m: number): OBB {
  return { cx: o.cx, cy: o.cy, hw: o.hw + m, hh: o.hh + m, rot: o.rot };
}

function projectOnAxis(corners: readonly Vec2[], ax: Vec2): [number, number] {
  let lo = Infinity;
  let hi = -Infinity;
  for (const c of corners) {
    const p = c.x * ax.x + c.y * ax.y;
    if (p < lo) lo = p;
    if (p > hi) hi = p;
  }
  return [lo, hi];
}

/**
 * Exact separating-axis test between two oriented boxes.
 * Boxes that merely share an edge are NOT considered overlapping — that is what
 * lets buildings stand shoulder to shoulder with no gap between them.
 */
export function obbOverlap(a: OBB, b: OBB, eps = TOUCH_EPS): boolean {
  const ca = obbCorners(a);
  const cb = obbCorners(b);
  const axes: Vec2[] = [
    fromAngle(a.rot),
    fromAngle(a.rot + Math.PI / 2),
    fromAngle(b.rot),
    fromAngle(b.rot + Math.PI / 2),
  ];
  for (const ax of axes) {
    const [la, ha] = projectOnAxis(ca, ax);
    const [lb, hb] = projectOnAxis(cb, ax);
    if (Math.min(ha, hb) - Math.max(la, lb) <= eps) return false;
  }
  return true;
}

export function pointInOBB(p: Vec2, o: OBB, eps = 0): boolean {
  const c = Math.cos(o.rot);
  const s = Math.sin(o.rot);
  const dx = p.x - o.cx;
  const dy = p.y - o.cy;
  const lx = dx * c + dy * s;
  const ly = -dx * s + dy * c;
  return Math.abs(lx) <= o.hw + eps && Math.abs(ly) <= o.hh + eps;
}

/** Signed distance from a point to an OBB (negative inside). */
export function obbSignedDistance(p: Vec2, o: OBB): number {
  const c = Math.cos(o.rot);
  const s = Math.sin(o.rot);
  const dx = p.x - o.cx;
  const dy = p.y - o.cy;
  const lx = Math.abs(dx * c + dy * s) - o.hw;
  const ly = Math.abs(-dx * s + dy * c) - o.hh;
  if (lx <= 0 && ly <= 0) return Math.max(lx, ly);
  return Math.hypot(Math.max(lx, 0), Math.max(ly, 0));
}

// ---------------------------------------------------------------- segments

export function closestPointOnSegment(p: Vec2, a: Vec2, b: Vec2): { point: Vec2; t: number } {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  if (l2 < 1e-12) return { point: { x: a.x, y: a.y }, t: 0 };
  const t = clamp(((p.x - a.x) * dx + (p.y - a.y) * dy) / l2, 0, 1);
  return { point: { x: a.x + dx * t, y: a.y + dy * t }, t };
}

export function pointSegmentDistance(p: Vec2, a: Vec2, b: Vec2): number {
  const { point } = closestPointOnSegment(p, a, b);
  return Math.hypot(p.x - point.x, p.y - point.y);
}

/**
 * Proper segment intersection. Returns the parameters along each segment, or
 * null when the segments do not cross strictly inside the given margins.
 */
export function segmentIntersection(
  a1: Vec2,
  a2: Vec2,
  b1: Vec2,
  b2: Vec2,
  eps = 1e-9,
): { t: number; u: number; point: Vec2 } | null {
  const r = sub(a2, a1);
  const s = sub(b2, b1);
  const denom = cross(r, s);
  if (Math.abs(denom) < eps) return null;
  const qp = sub(b1, a1);
  const t = cross(qp, s) / denom;
  const u = cross(qp, r) / denom;
  if (t < -eps || t > 1 + eps || u < -eps || u > 1 + eps) return null;
  return { t, u, point: { x: a1.x + r.x * t, y: a1.y + r.y * t } };
}

/** Shortest distance between two segments (0 when they intersect). */
export function segmentSegmentDistance(a1: Vec2, a2: Vec2, b1: Vec2, b2: Vec2): number {
  if (segmentIntersection(a1, a2, b1, b2)) return 0;
  return Math.min(
    pointSegmentDistance(a1, b1, b2),
    pointSegmentDistance(a2, b1, b2),
    pointSegmentDistance(b1, a1, a2),
    pointSegmentDistance(b2, a1, a2),
  );
}

// ---------------------------------------------------------------- polygons

export function polygonArea(poly: readonly Vec2[]): number {
  let a = 0;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    a += poly[j].x * poly[i].y - poly[i].x * poly[j].y;
  }
  return a / 2;
}

export function polygonCentroid(poly: readonly Vec2[]): Vec2 {
  let a = 0;
  let cx = 0;
  let cy = 0;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const f = poly[j].x * poly[i].y - poly[i].x * poly[j].y;
    a += f;
    cx += (poly[j].x + poly[i].x) * f;
    cy += (poly[j].y + poly[i].y) * f;
  }
  if (Math.abs(a) < 1e-9) {
    let sx = 0;
    let sy = 0;
    for (const p of poly) {
      sx += p.x;
      sy += p.y;
    }
    return { x: sx / poly.length, y: sy / poly.length };
  }
  return { x: cx / (3 * a), y: cy / (3 * a) };
}

export function pointInPolygon(p: Vec2, poly: readonly Vec2[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const yi = poly[i].y;
    const yj = poly[j].y;
    if (yi > p.y !== yj > p.y) {
      const x = ((poly[j].x - poly[i].x) * (p.y - yi)) / (yj - yi) + poly[i].x;
      if (p.x < x) inside = !inside;
    }
  }
  return inside;
}

export function polygonBoundaryDistance(p: Vec2, poly: readonly Vec2[]): number {
  let best = Infinity;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const d = pointSegmentDistance(p, poly[j], poly[i]);
    if (d < best) best = d;
  }
  return best;
}

/** Andrew's monotone chain convex hull (counter-clockwise). */
export function convexHull(points: readonly Vec2[]): Vec2[] {
  if (points.length < 3) return points.slice();
  const pts = points.slice().sort((a, b) => a.x - b.x || a.y - b.y);
  const build = (src: Vec2[]): Vec2[] => {
    const out: Vec2[] = [];
    for (const p of src) {
      while (out.length >= 2 && cross(sub(out[out.length - 1], out[out.length - 2]), sub(p, out[out.length - 2])) <= 0) {
        out.pop();
      }
      out.push(p);
    }
    out.pop();
    return out;
  };
  return build(pts).concat(build(pts.slice().reverse()));
}

/** Minimum-area enclosing rectangle via rotating calipers over the hull. */
export function minAreaRect(points: readonly Vec2[]): OBB | null {
  const hull = convexHull(points);
  if (hull.length < 3) return null;
  let best: OBB | null = null;
  let bestArea = Infinity;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i];
    const b = hull[(i + 1) % hull.length];
    const dir = norm(sub(b, a));
    if (dir.x === 0 && dir.y === 0) continue;
    const nrm = { x: -dir.y, y: dir.x };
    let minU = Infinity;
    let maxU = -Infinity;
    let minV = Infinity;
    let maxV = -Infinity;
    for (const p of hull) {
      const u = dot(p, dir);
      const w = dot(p, nrm);
      if (u < minU) minU = u;
      if (u > maxU) maxU = u;
      if (w < minV) minV = w;
      if (w > maxV) maxV = w;
    }
    const area = (maxU - minU) * (maxV - minV);
    if (area < bestArea) {
      bestArea = area;
      const cu = (minU + maxU) / 2;
      const cv = (minV + maxV) / 2;
      best = {
        cx: dir.x * cu + nrm.x * cv,
        cy: dir.y * cu + nrm.y * cv,
        hw: (maxU - minU) / 2,
        hh: (maxV - minV) / 2,
        rot: Math.atan2(dir.y, dir.x),
      };
    }
  }
  return best;
}
