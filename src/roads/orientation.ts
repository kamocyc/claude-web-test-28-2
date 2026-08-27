import { CONFIG } from '../config';
import { fbmSigned } from '../core/noise';
import type { Vec2 } from '../core/vec';
import type { World } from '../world/world';

/**
 * The street lattice orientation at a point: the town's base angle plus a
 * low-frequency warp. Because the warp varies slowly, neighbouring blocks stay
 * almost square while the grid as a whole bends — the "warped grid" look of a
 * Transport Fever town rather than either a chessboard or a tangle.
 */
export function latticeAngle(world: World, p: Vec2): number {
  const { warpAmplitude, warpScale } = CONFIG.road;
  const w = fbmSigned(p.x, p.y, warpScale, world.seed ^ 0x1f83d9ab, { octaves: 3, gain: 0.45 });
  return world.town.dominantAngle + w * warpAmplitude;
}

/** Snap a heading to the nearest lattice axis (base + k * 90 degrees). */
export function snapToLattice(dir: number, base: number): number {
  const q = Math.PI / 2;
  const rel = dir - base;
  return base + Math.round(rel / q) * q;
}

/** Normalised population density, 0 at the edge of the town's reach. */
export function popDensity(world: World, p: Vec2): number {
  const t = world.town;
  const r = Math.hypot(p.x - t.center.x, p.y - t.center.y) / Math.max(t.radius, 1);
  const falloff = Math.exp(-(r * r));
  const n = fbmSigned(p.x, p.y, 260, world.seed ^ 0x63a1, { octaves: 3 });
  return Math.max(0, falloff * (0.72 + 0.28 * n));
}
