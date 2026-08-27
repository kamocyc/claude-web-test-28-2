import type { AABB } from './geom';

/**
 * Uniform-grid broad phase. Cells hold object ids only; every reported pair is
 * re-tested exactly by the caller, so the grid resolution never affects
 * correctness — only how many exact tests get run.
 */
export class SpatialHash {
  readonly cell: number;
  private readonly cols: number;
  private readonly rows: number;
  private readonly buckets: number[][];
  private readonly bounds = new Map<number, AABB>();
  private stamp = 0;
  private readonly seen = new Map<number, number>();

  constructor(width: number, height: number, cell: number) {
    this.cell = cell;
    this.cols = Math.ceil(width / cell) + 1;
    this.rows = Math.ceil(height / cell) + 1;
    this.buckets = new Array(this.cols * this.rows);
  }

  private cx(x: number): number {
    const c = Math.floor(x / this.cell);
    return c < 0 ? 0 : c >= this.cols ? this.cols - 1 : c;
  }

  private cy(y: number): number {
    const c = Math.floor(y / this.cell);
    return c < 0 ? 0 : c >= this.rows ? this.rows - 1 : c;
  }

  insert(id: number, box: AABB): void {
    this.bounds.set(id, box);
    const x0 = this.cx(box.minX);
    const x1 = this.cx(box.maxX);
    const y0 = this.cy(box.minY);
    const y1 = this.cy(box.maxY);
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const k = y * this.cols + x;
        const b = this.buckets[k];
        if (b === undefined) this.buckets[k] = [id];
        else b.push(id);
      }
    }
  }

  remove(id: number): void {
    const box = this.bounds.get(id);
    if (box === undefined) return;
    this.bounds.delete(id);
    const x0 = this.cx(box.minX);
    const x1 = this.cx(box.maxX);
    const y0 = this.cy(box.minY);
    const y1 = this.cy(box.maxY);
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const b = this.buckets[y * this.cols + x];
        if (b === undefined) continue;
        const i = b.indexOf(id);
        if (i >= 0) b.splice(i, 1);
      }
    }
  }

  has(id: number): boolean {
    return this.bounds.has(id);
  }

  /** Candidate ids whose stored AABB may touch `box`. May contain false positives. */
  query(box: AABB, out: number[] = []): number[] {
    out.length = 0;
    const s = ++this.stamp;
    const x0 = this.cx(box.minX);
    const x1 = this.cx(box.maxX);
    const y0 = this.cy(box.minY);
    const y1 = this.cy(box.maxY);
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const b = this.buckets[y * this.cols + x];
        if (b === undefined) continue;
        for (let i = 0; i < b.length; i++) {
          const id = b[i];
          if (this.seen.get(id) === s) continue;
          this.seen.set(id, s);
          out.push(id);
        }
      }
    }
    return out;
  }

  get size(): number {
    return this.bounds.size;
  }
}
