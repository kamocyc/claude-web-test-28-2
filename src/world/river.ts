import { CONFIG } from '../config';
import { fbmSigned } from '../core/noise';
import { Rng } from '../core/rng';
import { clamp, type Vec2 } from '../core/vec';
import { closestPointOnSegment } from '../core/geom';
import type { Terrain } from './terrain';

export interface RiverPoint {
  p: Vec2;
  /** Half-width of open water at this station. */
  halfWidth: number;
  /** Channel bed height, monotonically decreasing downstream. */
  bed: number;
}

/**
 * A single meandering river carved into the terrain, plus the masks the rest of
 * the simulation queries: a water mask and a distance field used for bank
 * keep-out and for judging bridge spans.
 */
export class River {
  readonly points: RiverPoint[] = [];
  readonly step: number;
  readonly cols: number;
  readonly rows: number;
  readonly size: number;
  /** 1 where there is open water. */
  readonly water: Uint8Array;
  /** Metres to the nearest water cell (0 inside the channel). */
  readonly distance: Float32Array;

  constructor(terrain: Terrain, seed: number) {
    this.size = terrain.size;
    this.step = CONFIG.world.maskStep;
    this.cols = Math.floor(this.size / this.step) + 1;
    this.rows = this.cols;
    this.water = new Uint8Array(this.cols * this.rows);
    this.distance = new Float32Array(this.cols * this.rows);
    this.trace(terrain, seed);
    this.carve(terrain);
    this.rasterise();
    this.buildDistanceField();
  }

  /** Lay out the channel centreline from one map edge to the opposite one. */
  private trace(terrain: Terrain, seed: number): void {
    const rng = new Rng(seed ^ 0x51ed270b);
    const s = this.size;
    const { steps, meander, widthStart, widthEnd } = CONFIG.river;

    // Enter on one edge, leave on the opposite one, both offset from the corners.
    const vertical = rng.bool(0.5);
    const a: Vec2 = vertical ? { x: rng.range(0.25, 0.75) * s, y: -20 } : { x: -20, y: rng.range(0.25, 0.75) * s };
    const b: Vec2 = vertical ? { x: rng.range(0.25, 0.75) * s, y: s + 20 } : { x: s + 20, y: rng.range(0.25, 0.75) * s };

    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const l = Math.hypot(dx, dy);
    const nx = -dy / l;
    const ny = dx / l;

    const raw: Vec2[] = [];
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      // Two meander scales, damped at the ends so the river enters straight.
      const damp = Math.sin(Math.PI * clamp(t, 0, 1)) ** 0.6;
      const w =
        fbmSigned(t * 6.1, 0.5, 1, seed ^ 0x2f9c, { octaves: 3 }) * meander +
        fbmSigned(t * 17.3, 3.5, 1, seed ^ 0x7ab1, { octaves: 2 }) * (meander * 0.3);
      raw.push({ x: a.x + dx * t + nx * w * damp, y: a.y + dy * t + ny * w * damp });
    }

    // Bed heights: follow the ground but never rise going downstream.
    const ground = raw.map((p) => terrain.sample(clamp(p.x, 0, s), clamp(p.y, 0, s)));
    // Orient so the river flows downhill overall.
    if (ground[0] < ground[ground.length - 1]) {
      raw.reverse();
      ground.reverse();
    }
    let running = ground[0];
    for (let i = 0; i < raw.length; i++) {
      running = Math.min(running, ground[i]);
      const t = i / (raw.length - 1);
      this.points.push({
        p: raw[i],
        halfWidth: widthStart + (widthEnd - widthStart) * t,
        // A gentle downstream gradient keeps the channel from pooling flat.
        bed: running - 2.5 - t * 3,
      });
    }
  }

  /** Pull the terrain down into a valley around the channel. */
  private carve(terrain: Terrain): void {
    const { bankWidth, bankDepth } = CONFIG.river;
    const reach = bankWidth;
    for (let j = 0; j < terrain.rows; j++) {
      const y = j * terrain.step;
      for (let i = 0; i < terrain.cols; i++) {
        const x = i * terrain.step;
        const near = this.nearest({ x, y }, reach);
        if (near === null) continue;
        const k = j * terrain.cols + i;
        const h = terrain.h[k];
        const inChannel = near.dist <= near.halfWidth;
        if (inChannel) {
          terrain.h[k] = Math.min(h, near.bed);
          continue;
        }
        // Bank profile: rise from the bed back to the natural ground.
        const t = clamp((near.dist - near.halfWidth) / (bankWidth - near.halfWidth || 1), 0, 1);
        const smooth = t * t * (3 - 2 * t);
        const want = near.bed + bankDepth * smooth + (h - near.bed - bankDepth) * smooth;
        terrain.h[k] = Math.min(h, Math.max(near.bed, want));
      }
    }
    terrain.version++;
  }

  /** Nearest channel station to a point, or null beyond `maxDist`. */
  nearest(p: Vec2, maxDist = Infinity): { dist: number; halfWidth: number; bed: number; dir: Vec2; t: number } | null {
    let best: { dist: number; halfWidth: number; bed: number; dir: Vec2; t: number } | null = null;
    for (let i = 0; i + 1 < this.points.length; i++) {
      const a = this.points[i];
      const b = this.points[i + 1];
      const dxA = p.x - a.p.x;
      const dyA = p.y - a.p.y;
      // Cheap reject before the exact segment distance.
      if (Math.abs(dxA) > maxDist + 200 && Math.abs(dyA) > maxDist + 200) continue;
      const { point, t } = closestPointOnSegment(p, a.p, b.p);
      const d = Math.hypot(p.x - point.x, p.y - point.y);
      if (best !== null && d >= best.dist) continue;
      const dirX = b.p.x - a.p.x;
      const dirY = b.p.y - a.p.y;
      const dl = Math.hypot(dirX, dirY) || 1;
      best = {
        dist: d,
        halfWidth: a.halfWidth + (b.halfWidth - a.halfWidth) * t,
        bed: a.bed + (b.bed - a.bed) * t,
        dir: { x: dirX / dl, y: dirY / dl },
        t: (i + t) / (this.points.length - 1),
      };
    }
    if (best === null || best.dist > maxDist) return null;
    return best;
  }

  private rasterise(): void {
    for (let j = 0; j < this.rows; j++) {
      const y = j * this.step;
      for (let i = 0; i < this.cols; i++) {
        const x = i * this.step;
        const near = this.nearest({ x, y }, 60);
        this.water[j * this.cols + i] = near !== null && near.dist <= near.halfWidth ? 1 : 0;
      }
    }
  }

  /** Two-pass chamfer distance transform over the water mask. */
  private buildDistanceField(): void {
    const d = this.distance;
    const big = this.size * 2;
    for (let k = 0; k < d.length; k++) d[k] = this.water[k] === 1 ? 0 : big;
    const o = this.step;
    const dg = o * Math.SQRT2;
    const at = (i: number, j: number): number => (i < 0 || j < 0 || i >= this.cols || j >= this.rows ? big : d[j * this.cols + i]);
    for (let j = 0; j < this.rows; j++) {
      for (let i = 0; i < this.cols; i++) {
        const k = j * this.cols + i;
        let m = d[k];
        m = Math.min(m, at(i - 1, j) + o, at(i, j - 1) + o, at(i - 1, j - 1) + dg, at(i + 1, j - 1) + dg);
        d[k] = m;
      }
    }
    for (let j = this.rows - 1; j >= 0; j--) {
      for (let i = this.cols - 1; i >= 0; i--) {
        const k = j * this.cols + i;
        let m = d[k];
        m = Math.min(m, at(i + 1, j) + o, at(i, j + 1) + o, at(i + 1, j + 1) + dg, at(i - 1, j + 1) + dg);
        d[k] = m;
      }
    }
  }

  private cellIndex(x: number, y: number): number {
    const i = clamp(Math.round(x / this.step), 0, this.cols - 1);
    const j = clamp(Math.round(y / this.step), 0, this.rows - 1);
    return j * this.cols + i;
  }

  isWater(x: number, y: number): boolean {
    return this.water[this.cellIndex(x, y)] === 1;
  }

  /** Distance to open water (0 inside the channel). */
  distanceToWater(x: number, y: number): number {
    return this.distance[this.cellIndex(x, y)];
  }

  /**
   * Longest contiguous stretch of water along a segment, plus the crossing
   * angle relative to the channel. Used to decide whether a bridge is sane.
   */
  crossing(a: Vec2, b: Vec2): { span: number; angle: number } | null {
    const l = Math.hypot(b.x - a.x, b.y - a.y);
    if (l < 1e-6) return null;
    const n = Math.max(2, Math.ceil(l));
    let run = 0;
    let best = 0;
    let mid: Vec2 | null = null;
    let bestMid: Vec2 | null = null;
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      const p = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
      if (this.isWater(p.x, p.y)) {
        run += l / n;
        mid = p;
        if (run > best) {
          best = run;
          bestMid = mid;
        }
      } else {
        run = 0;
      }
    }
    if (best === 0 || bestMid === null) return null;
    const near = this.nearest(bestMid, 200);
    const segAngle = Math.atan2(b.y - a.y, b.x - a.x);
    const chanAngle = near === null ? segAngle + Math.PI / 2 : Math.atan2(near.dir.y, near.dir.x);
    let diff = Math.abs(((segAngle - chanAngle) % Math.PI) + Math.PI) % Math.PI;
    if (diff > Math.PI / 2) diff = Math.PI - diff;
    return { span: best, angle: diff };
  }
}
