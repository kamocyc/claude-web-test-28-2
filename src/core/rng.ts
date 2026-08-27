/** Deterministic, seedable PRNG (mulberry32). Every stochastic decision in the
 *  simulation flows through one of these so a seed fully reproduces a run. */
export class Rng {
  private s: number;

  constructor(seed: number) {
    this.s = seed >>> 0;
  }

  /** [0, 1) */
  next(): number {
    this.s = (this.s + 0x6d2b79f5) >>> 0;
    let t = this.s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** [min, max) */
  range(min: number, max: number): number {
    return min + this.next() * (max - min);
  }

  /** integer in [min, max] */
  int(min: number, max: number): number {
    return Math.floor(this.range(min, max + 1));
  }

  bool(pTrue: number): boolean {
    return this.next() < pTrue;
  }

  pick<T>(items: readonly T[]): T {
    return items[Math.min(items.length - 1, Math.floor(this.next() * items.length))];
  }

  /** In-place Fisher-Yates. */
  shuffle<T>(items: T[]): T[] {
    for (let i = items.length - 1; i > 0; i--) {
      const j = Math.floor(this.next() * (i + 1));
      const tmp = items[i];
      items[i] = items[j];
      items[j] = tmp;
    }
    return items;
  }

  fork(salt: number): Rng {
    return new Rng((Math.imul(this.s ^ salt, 0x9e3779b1) ^ (salt << 7)) >>> 0);
  }
}

/** Hash a string into a 32-bit seed so the UI can accept text seeds. */
export function hashSeed(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Derive an independent stream for one entity. Using a stream per (kind, ids)
 * rather than one global stream means retuning a budget or reordering a phase
 * cannot reshuffle unrelated parts of the world — which is what makes the
 * determinism test useful rather than maximally brittle.
 */
export function rngFor(worldSeed: number, kind: string, ...ids: number[]): Rng {
  let h = (worldSeed ^ 0x9e3779b9) >>> 0;
  for (let i = 0; i < kind.length; i++) {
    h ^= kind.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  for (const id of ids) {
    h ^= id | 0;
    h = Math.imul(h, 0x85ebca6b);
    h ^= h >>> 13;
  }
  return new Rng(h >>> 0);
}

/** Approximately normal via the sum of three uniforms. */
export function gaussian(rng: Rng, mean: number, sd: number): number {
  const u = rng.next() + rng.next() + rng.next() - 1.5;
  return mean + u * sd * 1.4142;
}
