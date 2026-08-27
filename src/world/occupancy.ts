import { SpatialHash } from '../core/spatial';
import {
  obbAABB,
  obbOverlap,
  obbSignedDistance,
  obbExpand,
  type AABB,
  type OBB,
} from '../core/geom';
import type { Vec2 } from '../core/vec';

export const OccKind = {
  Road: 0,
  Building: 1,
  Bridge: 2,
} as const;
export type OccKind = (typeof OccKind)[keyof typeof OccKind];

export const OccMask = {
  Road: 1 << OccKind.Road,
  Building: 1 << OccKind.Building,
  Bridge: 1 << OccKind.Bridge,
  All: 0b111,
} as const;

export interface Occupant {
  key: number;
  kind: OccKind;
  id: number;
  box: OBB;
}

const keyOf = (kind: OccKind, id: number): number => id * 4 + kind;

/**
 * The world's collision index.
 *
 * The uniform grid inside is a *broad phase only*: it nominates candidates and
 * has no authority to reject anything. Every accept/reject decision is made by
 * an exact separating-axis test on the oriented boxes. That split is what lets
 * buildings stand shoulder to shoulder with a shared edge — a raster used as
 * the authority would either round outward (and open a one-cell gap between
 * every pair of neighbours) or round inward (and let real overlaps through).
 */
export class Occupancy {
  private readonly hash: SpatialHash;
  private readonly items = new Map<number, Occupant>();
  private readonly scratch: number[] = [];

  constructor(worldSize: number, cell: number) {
    this.hash = new SpatialHash(worldSize, worldSize, cell);
  }

  insert(kind: OccKind, id: number, box: OBB, pad = 0): void {
    const key = keyOf(kind, id);
    if (this.items.has(key)) this.hash.remove(key);
    this.items.set(key, { key, kind, id, box });
    this.hash.insert(key, obbAABB(pad > 0 ? obbExpand(box, pad) : box));
  }

  remove(kind: OccKind, id: number): void {
    const key = keyOf(kind, id);
    if (!this.items.has(key)) return;
    this.items.delete(key);
    this.hash.remove(key);
  }

  get(kind: OccKind, id: number): Occupant | undefined {
    return this.items.get(keyOf(kind, id));
  }

  get count(): number {
    return this.items.size;
  }

  /** Broad-phase candidates whose boxes may lie within `pad` of `box`. */
  query(box: OBB, pad: number, mask: number, out: Occupant[] = []): Occupant[] {
    out.length = 0;
    const aabb = obbAABB(obbExpand(box, pad));
    for (const key of this.hash.query(aabb, this.scratch)) {
      const it = this.items.get(key);
      if (it === undefined) continue;
      if ((mask & (1 << it.kind)) === 0) continue;
      out.push(it);
    }
    return out;
  }

  queryAABB(aabb: AABB, mask: number, out: Occupant[] = []): Occupant[] {
    out.length = 0;
    for (const key of this.hash.query(aabb, this.scratch)) {
      const it = this.items.get(key);
      if (it === undefined) continue;
      if ((mask & (1 << it.kind)) === 0) continue;
      out.push(it);
    }
    return out;
  }

  /**
   * Exact overlap test. `clearance` is per kind: buildings may touch each other
   * (0) but must keep a small margin from a carriageway.
   */
  collides(
    box: OBB,
    mask: number,
    clearanceFor: (o: Occupant) => number,
    ignore?: (o: Occupant) => boolean,
  ): Occupant | null {
    const maxClear = 4;
    const cands = this.query(box, maxClear, mask);
    for (const c of cands) {
      if (ignore !== undefined && ignore(c)) continue;
      const clear = clearanceFor(c);
      if (clear <= 0) {
        if (obbOverlap(box, c.box)) return c;
      } else if (obbOverlap(obbExpand(box, clear), c.box)) {
        return c;
      }
    }
    return null;
  }

  /** Distance from a point to the nearest occupant, capped at `maxDist`. */
  clearanceAt(p: Vec2, maxDist: number, mask: number): number {
    const probe: OBB = { cx: p.x, cy: p.y, hw: maxDist, hh: maxDist, rot: 0 };
    const cands = this.query(probe, 0, mask);
    let best = maxDist;
    for (const c of cands) {
      const d = obbSignedDistance(p, c.box);
      if (d < best) best = d;
      if (best <= 0) return 0;
    }
    return best;
  }

  /**
   * March from `origin` along `dir` and report how far it gets before entering
   * an occupant. Used to measure how deep a roadside lot may be.
   */
  raycastFree(origin: Vec2, dir: Vec2, maxDist: number, step: number, mask: number): number {
    const probe: OBB = {
      cx: origin.x + dir.x * (maxDist / 2),
      cy: origin.y + dir.y * (maxDist / 2),
      hw: maxDist / 2 + step,
      hh: step,
      rot: Math.atan2(dir.y, dir.x),
    };
    const cands = this.query(probe, 0, mask);
    if (cands.length === 0) return maxDist;
    for (let d = step; d <= maxDist; d += step) {
      const p = { x: origin.x + dir.x * d, y: origin.y + dir.y * d };
      for (const c of cands) {
        if (obbSignedDistance(p, c.box) <= 0) return Math.max(0, d - step);
      }
    }
    return maxDist;
  }

  *all(): IterableIterator<Occupant> {
    yield* this.items.values();
  }
}
