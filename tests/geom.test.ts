import { describe, expect, it } from 'vitest';
import {
  obb,
  obbOverlap,
  obbCorners,
  obbAABB,
  obbSignedDistance,
  pointInOBB,
  segmentIntersection,
  segmentSegmentDistance,
  polygonArea,
  pointInPolygon,
  minAreaRect,
  convexHull,
} from '../src/core/geom';
import { Rng } from '../src/core/rng';

describe('OBB', () => {
  it('reports corners in order and an enclosing AABB', () => {
    const b = obb(10, 20, 4, 2, 0);
    const c = obbCorners(b);
    expect(c[0]).toEqual({ x: 6, y: 18 });
    expect(c[2]).toEqual({ x: 14, y: 22 });
    const box = obbAABB(b);
    expect(box.minX).toBeCloseTo(6);
    expect(box.maxY).toBeCloseTo(22);
  });

  it('treats touching boxes as NOT overlapping', () => {
    // This is the property the whole gap-free street wall rests on.
    const a = obb(0, 0, 5, 5, 0);
    const b = obb(10, 0, 5, 5, 0);
    expect(obbOverlap(a, b)).toBe(false);
  });

  it('detects real overlap, including rotated boxes', () => {
    expect(obbOverlap(obb(0, 0, 5, 5, 0), obb(9.9, 0, 5, 5, 0))).toBe(true);
    expect(obbOverlap(obb(0, 0, 5, 1, 0), obb(0, 0, 5, 1, Math.PI / 2))).toBe(true);
    expect(obbOverlap(obb(0, 0, 5, 1, 0), obb(0, 8, 5, 1, Math.PI / 2))).toBe(false);
  });

  it('agrees with a brute-force sample test on random pairs', () => {
    const rng = new Rng(7);
    for (let i = 0; i < 400; i++) {
      const a = obb(rng.range(-20, 20), rng.range(-20, 20), rng.range(1, 8), rng.range(1, 8), rng.range(0, Math.PI));
      const b = obb(rng.range(-20, 20), rng.range(-20, 20), rng.range(1, 8), rng.range(1, 8), rng.range(0, Math.PI));
      // Sampling can only prove overlap, never separation, so only assert one way.
      let sampled = false;
      for (let k = 0; k < 900 && !sampled; k++) {
        const p = { x: b.cx + rng.range(-b.hw, b.hw), y: b.cy + rng.range(-b.hh, b.hh) };
        const c = Math.cos(b.rot);
        const s = Math.sin(b.rot);
        const lx = rng.range(-b.hw, b.hw);
        const ly = rng.range(-b.hh, b.hh);
        p.x = b.cx + c * lx - s * ly;
        p.y = b.cy + s * lx + c * ly;
        if (pointInOBB(p, a, -1e-9)) sampled = true;
      }
      if (sampled) expect(obbOverlap(a, b)).toBe(true);
    }
  });

  it('signs distance correctly inside and outside', () => {
    const b = obb(0, 0, 4, 2, 0);
    expect(obbSignedDistance({ x: 0, y: 0 }, b)).toBeLessThan(0);
    expect(obbSignedDistance({ x: 7, y: 0 }, b)).toBeCloseTo(3);
  });
});

describe('segments', () => {
  it('finds a proper crossing', () => {
    const hit = segmentIntersection({ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 5, y: -5 }, { x: 5, y: 5 });
    expect(hit).not.toBeNull();
    expect(hit?.point.x).toBeCloseTo(5);
    expect(hit?.t).toBeCloseTo(0.5);
  });

  it('returns null for parallel segments', () => {
    expect(segmentIntersection({ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 0, y: 3 }, { x: 10, y: 3 })).toBeNull();
  });

  it('measures distance between disjoint segments', () => {
    expect(segmentSegmentDistance({ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 0, y: 4 }, { x: 10, y: 4 })).toBeCloseTo(4);
    expect(segmentSegmentDistance({ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 5, y: -1 }, { x: 5, y: 1 })).toBe(0);
  });
});

describe('polygons', () => {
  const square = [
    { x: 0, y: 0 },
    { x: 10, y: 0 },
    { x: 10, y: 10 },
    { x: 0, y: 10 },
  ];

  it('signs area by winding', () => {
    expect(polygonArea(square)).toBeCloseTo(100);
    expect(polygonArea(square.slice().reverse())).toBeCloseTo(-100);
  });

  it('tests containment', () => {
    expect(pointInPolygon({ x: 5, y: 5 }, square)).toBe(true);
    expect(pointInPolygon({ x: 15, y: 5 }, square)).toBe(false);
  });

  it('finds the minimum-area rectangle of a rotated box', () => {
    const rot = 0.4;
    const pts = obbCorners(obb(3, 4, 8, 3, rot));
    const rect = minAreaRect(pts);
    expect(rect).not.toBeNull();
    const r = rect as NonNullable<typeof rect>;
    expect(Math.max(r.hw, r.hh)).toBeCloseTo(8, 4);
    expect(Math.min(r.hw, r.hh)).toBeCloseTo(3, 4);
  });

  it('hulls a point cloud', () => {
    const hull = convexHull([...square, { x: 5, y: 5 }]);
    expect(hull.length).toBe(4);
  });
});
