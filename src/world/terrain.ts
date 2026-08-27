import { CONFIG } from '../config';
import { fbm } from '../core/noise';
import { clamp } from '../core/vec';
import type { Vec2 } from '../core/vec';
import { obbCorners, pointInOBB, type OBB } from '../core/geom';

/**
 * Bilinearly sampled heightfield. Levelling writes back into the field so that
 * roads and building pads stay consistent with what is drawn — the same values
 * a future 3D view would extrude from.
 */
export class Terrain {
  readonly step: number;
  readonly cols: number;
  readonly rows: number;
  readonly size: number;
  readonly h: Float32Array;
  /** Bumped whenever heights change so the renderer can rebuild its shading. */
  version = 0;

  constructor(size: number, step: number, seed: number) {
    this.size = size;
    this.step = step;
    this.cols = Math.floor(size / step) + 1;
    this.rows = this.cols;
    this.h = new Float32Array(this.cols * this.rows);
    this.generate(seed);
  }

  private generate(seed: number): void {
    const { baseScale, detailScale, amplitude, detailAmplitude } = CONFIG.terrain;
    const half = this.size / 2;
    for (let j = 0; j < this.rows; j++) {
      const y = j * this.step;
      for (let i = 0; i < this.cols; i++) {
        const x = i * this.step;
        const base = fbm(x, y, baseScale, seed, { octaves: 4, gain: 0.52 });
        const detail = fbm(x, y, detailScale, seed ^ 0x5bf03635, { octaves: 4, gain: 0.45 });
        // Ridged large-scale relief keeps valleys broad and buildable.
        const shaped = Math.pow(base, 1.35);
        // Lift the map edges so the town grows inward rather than off the map.
        const r = Math.hypot(x - half, y - half) / half;
        const rim = Math.pow(clamp((r - 0.62) / 0.38, 0, 1), 2) * 26;
        this.h[j * this.cols + i] = shaped * amplitude + detail * detailAmplitude + rim;
      }
    }
    this.version++;
  }

  private idx(i: number, j: number): number {
    const ci = i < 0 ? 0 : i >= this.cols ? this.cols - 1 : i;
    const cj = j < 0 ? 0 : j >= this.rows ? this.rows - 1 : j;
    return cj * this.cols + ci;
  }

  /** Height at a world position (bilinear). */
  sample(x: number, y: number): number {
    const gx = x / this.step;
    const gy = y / this.step;
    const i = Math.floor(gx);
    const j = Math.floor(gy);
    const fx = gx - i;
    const fy = gy - j;
    const h00 = this.h[this.idx(i, j)];
    const h10 = this.h[this.idx(i + 1, j)];
    const h01 = this.h[this.idx(i, j + 1)];
    const h11 = this.h[this.idx(i + 1, j + 1)];
    const a = h00 + (h10 - h00) * fx;
    const b = h01 + (h11 - h01) * fx;
    return a + (b - a) * fy;
  }

  sampleAt(p: Vec2): number {
    return this.sample(p.x, p.y);
  }

  /** Gradient magnitude (rise over run) at a world position. */
  slope(x: number, y: number): number {
    const d = this.step;
    const dx = (this.sample(x + d, y) - this.sample(x - d, y)) / (2 * d);
    const dy = (this.sample(x, y + d) - this.sample(x, y - d)) / (2 * d);
    return Math.hypot(dx, dy);
  }

  normal(x: number, y: number): { nx: number; ny: number; nz: number } {
    const d = this.step;
    const dx = (this.sample(x + d, y) - this.sample(x - d, y)) / (2 * d);
    const dy = (this.sample(x, y + d) - this.sample(x, y - d)) / (2 * d);
    const l = Math.hypot(dx, dy, 1);
    return { nx: -dx / l, ny: -dy / l, nz: 1 / l };
  }

  /** Height samples covering an OBB, at roughly one sample per heightfield cell. */
  private footprintSamples(o: OBB, out: number[] = []): number[] {
    out.length = 0;
    const nu = Math.max(2, Math.ceil((o.hw * 2) / this.step) + 1);
    const nv = Math.max(2, Math.ceil((o.hh * 2) / this.step) + 1);
    const c = Math.cos(o.rot);
    const s = Math.sin(o.rot);
    for (let vi = 0; vi < nv; vi++) {
      const lv = -o.hh + (2 * o.hh * vi) / (nv - 1);
      for (let ui = 0; ui < nu; ui++) {
        const lu = -o.hw + (2 * o.hw * ui) / (nu - 1);
        out.push(this.sample(o.cx + c * lu - s * lv, o.cy + s * lu + c * lv));
      }
    }
    return out;
  }

  /** Median height under a footprint — the pad height a building would sit at. */
  padHeight(o: OBB): number {
    const s = this.footprintSamples(o).slice().sort((a, b) => a - b);
    return s.length === 0 ? 0 : s[Math.floor(s.length / 2)];
  }

  /** True when a footprint can be levelled within the cut/fill budget. */
  canLevel(o: OBB, maxCutFill = CONFIG.terrain.maxPadCut): boolean {
    const samples = this.footprintSamples(o);
    if (samples.length === 0) return false;
    const sorted = samples.slice().sort((a, b) => a - b);
    const target = sorted[Math.floor(sorted.length / 2)];
    for (const h of samples) {
      if (Math.abs(h - target) > maxCutFill) return false;
    }
    return true;
  }

  /**
   * Profile of the ground against the straight ramp a road would be built on.
   * `maxCut` is what binds: it is a road tunnelling through a ridge whose two
   * ends happen to be level that a plain endpoint-delta grade check misses.
   */
  rampProfile(a: Vec2, b: Vec2, za: number, zb: number, sampleStep = 4): { grade: number; maxCut: number; meanCut: number } {
    const l = Math.hypot(b.x - a.x, b.y - a.y);
    const n = Math.max(2, Math.ceil(l / sampleStep));
    let worst = 0;
    let sum = 0;
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      const h = this.sample(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t);
      const d = Math.abs(h - (za + (zb - za) * t));
      sum += d;
      if (d > worst) worst = d;
    }
    return { grade: l < 1e-6 ? 0 : Math.abs(zb - za) / l, maxCut: worst, meanCut: sum / (n + 1) };
  }

  /**
   * Flatten the ground under `o` to `target`, feathering out over `feather`
   * metres so neighbouring terrain stays continuous.
   */
  level(o: OBB, target: number, feather = 6): void {
    const corners = obbCorners(o);
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const c of corners) {
      if (c.x < minX) minX = c.x;
      if (c.y < minY) minY = c.y;
      if (c.x > maxX) maxX = c.x;
      if (c.y > maxY) maxY = c.y;
    }
    const i0 = Math.max(0, Math.floor((minX - feather) / this.step));
    const i1 = Math.min(this.cols - 1, Math.ceil((maxX + feather) / this.step));
    const j0 = Math.max(0, Math.floor((minY - feather) / this.step));
    const j1 = Math.min(this.rows - 1, Math.ceil((maxY + feather) / this.step));
    const wide = { ...o, hw: o.hw + feather, hh: o.hh + feather };
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        const p = { x: i * this.step, y: j * this.step };
        if (pointInOBB(p, o)) {
          this.h[j * this.cols + i] = target;
        } else if (pointInOBB(p, wide)) {
          // Blend proportional to how far outside the pad the sample sits.
          const c = Math.cos(o.rot);
          const s = Math.sin(o.rot);
          const dx = p.x - o.cx;
          const dy = p.y - o.cy;
          const lx = Math.max(0, Math.abs(dx * c + dy * s) - o.hw);
          const ly = Math.max(0, Math.abs(-dx * s + dy * c) - o.hh);
          const t = clamp(Math.hypot(lx, ly) / feather, 0, 1);
          const k = this.idx(i, j);
          this.h[k] = target + (this.h[k] - target) * (t * t * (3 - 2 * t));
        }
      }
    }
    this.version++;
  }

  /** Level a road corridor onto the straight ramp between its two node heights. */
  levelCorridor(a: Vec2, b: Vec2, za: number, zb: number, halfWidth: number, feather = 5): void {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const l = Math.hypot(dx, dy);
    if (l < 1e-6) return;
    const steps = Math.max(2, Math.ceil(l / (this.step * 0.75)));
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const px = a.x + dx * t;
      const py = a.y + dy * t;
      const target = za + (zb - za) * t;
      const seg = {
        cx: px,
        cy: py,
        hw: (l / steps) * 0.6 + 0.5,
        hh: halfWidth,
        rot: Math.atan2(dy, dx),
      };
      this.level(seg, target, feather);
    }
  }
}
