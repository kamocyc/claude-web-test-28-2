import { CONFIG } from '../config';
import type { Vec2 } from '../core/vec';
import { OccMask } from '../world/occupancy';
import type { World } from '../world/world';

/**
 * The direct measure of the "as gap-free as possible" goal.
 *
 * A convex hull over the whole town is the wrong denominator: it swallows the
 * river, the unbuildable slopes and the sparse fringe, so a perfectly packed
 * town still scores badly. What matters is the land the town has actually laid
 * out and how much of that is put to use.
 *
 * "Laid out" means within `reach` of a street. The default is one lot depth
 * (`lot.maxDepth`) — the land a street can actually serve, since nothing deeper
 * than that will ever front onto it. Buildings and roads beyond `reach` are not
 * counted in either the numerator or the denominator, so a deeper catalog
 * cannot inflate the score.
 */
export interface Coverage {
  used: number;
  developable: number;
  ratio: number;
  buildingShare: number;
  roadShare: number;
}

export function coverage(world: World, cellSize = 10, reachOverride?: number): Coverage {
  const reach = reachOverride ?? CONFIG.lot.maxDepth;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const e of world.roads.edges.values()) {
    for (const id of [e.a, e.b]) {
      const n = world.roads.node(id);
      if (n.x < minX) minX = n.x;
      if (n.y < minY) minY = n.y;
      if (n.x > maxX) maxX = n.x;
      if (n.y > maxY) maxY = n.y;
    }
  }
  if (minX === Infinity) return { used: 0, developable: 0, ratio: 0, buildingShare: 0, roadShare: 0 };
  minX -= reach;
  minY -= reach;
  maxX += reach;
  maxY += reach;

  const cellArea = cellSize * cellSize;
  let used = 0;
  let developable = 0;
  let builtOn = 0;
  let paved = 0;

  for (let y = minY + cellSize / 2; y < maxY; y += cellSize) {
    for (let x = minX + cellSize / 2; x < maxX; x += cellSize) {
      const p = { x, y };
      if (world.river.distanceToWater(x, y) < CONFIG.river.bankClearance) continue;
      if (world.occ.clearanceAt(p, reach, OccMask.Road | OccMask.Bridge) >= reach) continue;
      developable += cellArea;
      if (world.occ.clearanceAt(p, 1, OccMask.Building) <= 0) {
        builtOn += cellArea;
        used += cellArea;
      } else if (world.occ.clearanceAt(p, 1, OccMask.Road | OccMask.Bridge) <= 0) {
        paved += cellArea;
        used += cellArea;
      }
    }
  }
  const d = developable === 0 ? 1 : developable;
  return {
    used,
    developable,
    ratio: used / d,
    buildingShare: builtOn / d,
    roadShare: paved / d,
  };
}

export interface VoidPockets {
  /** Total area of enclosed, developable, unused land. */
  area: number;
  largest: number;
  count: number;
  /** area / coverage().developable — the share that is comparable across towns. */
  share: number;
}

/**
 * Land the town has grown *around* and then left alone.
 *
 * This is not the same thing as coverage. Coverage asks how much of the land a
 * street already serves is in use; this asks whether there are holes the street
 * network never reached at all — the pockets that read, on screen, as "you
 * could obviously put a road through there".
 *
 * Three decisions make the number mean something:
 *
 * - A cell counts only if a lane *and a lot either side of it* would fit
 *   (`halfWidth('lane') + lot.goodDepth`). Land that could never be developed
 *   even with a road through it is not a hole, it is just land.
 * - Clusters below `densify.minBlockArea` are dropped. A gap smaller than the
 *   smallest city block does not want a street.
 * - A cluster counts only when roads are found in *all eight* directions within
 *   `voidEnclosureReach`. Seven out of eight lets unreached frontier land in,
 *   and frontier land dominates the total in a town that is still growing —
 *   which makes the measurement useless for comparing two towns.
 *
 * Reported as a share of the same denominator `coverage()` uses, because the
 * absolute area grows with the town and swamps any real difference.
 */
export function voidPockets(world: World, cellSize = 6, developable?: number): VoidPockets {
  const reach = CONFIG.lot.maxDepth;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const e of world.roads.edges.values()) {
    for (const id of [e.a, e.b]) {
      const n = world.roads.node(id);
      if (n.x < minX) minX = n.x;
      if (n.y < minY) minY = n.y;
      if (n.x > maxX) maxX = n.x;
      if (n.y > maxY) maxY = n.y;
    }
  }
  const denom = developable ?? coverage(world).developable;
  if (minX === Infinity || denom <= 0) return { area: 0, largest: 0, count: 0, share: 0 };
  minX -= reach;
  minY -= reach;
  maxX += reach;
  maxY += reach;

  const need = world.halfWidth('lane') + CONFIG.lot.goodDepth;
  const nx = Math.max(1, Math.ceil((maxX - minX) / cellSize));
  const ny = Math.max(1, Math.ceil((maxY - minY) / cellSize));
  const at = (i: number, j: number): Vec2 => ({
    x: minX + (i + 0.5) * cellSize,
    y: minY + (j + 0.5) * cellSize,
  });

  const open = new Uint8Array(nx * ny);
  for (let i = 0; i < nx; i++) {
    for (let j = 0; j < ny; j++) {
      const p = at(i, j);
      if (!world.inBounds(p.x, p.y, 8)) continue;
      if (world.river.distanceToWater(p.x, p.y) < CONFIG.river.bankClearance) continue;
      if (world.terrain.slope(p.x, p.y) > CONFIG.terrain.maxBuildSlope) continue;
      if (world.occ.clearanceAt(p, need, OccMask.All) < need) continue;
      open[i * ny + j] = 1;
    }
  }

  const cellArea = cellSize * cellSize;
  const seen = new Uint8Array(nx * ny);
  const stack: number[] = [];
  let area = 0;
  let largest = 0;
  let count = 0;

  for (let s = 0; s < open.length; s++) {
    if (seen[s] === 1 || open[s] === 0) continue;
    stack.length = 0;
    stack.push(s);
    seen[s] = 1;
    let cells = 0;
    let sx = 0;
    let sy = 0;
    while (stack.length > 0) {
      const k = stack.pop() as number;
      const i = Math.floor(k / ny);
      const j = k % ny;
      const p = at(i, j);
      cells++;
      sx += p.x;
      sy += p.y;
      if (i > 0) push(open, seen, stack, (i - 1) * ny + j);
      if (i + 1 < nx) push(open, seen, stack, (i + 1) * ny + j);
      if (j > 0) push(open, seen, stack, i * ny + j - 1);
      if (j + 1 < ny) push(open, seen, stack, i * ny + j + 1);
    }
    const a = cells * cellArea;
    if (a < CONFIG.densify.minBlockArea) continue;
    if (!enclosedByRoads(world, { x: sx / cells, y: sy / cells })) continue;
    area += a;
    count++;
    if (a > largest) largest = a;
  }

  return { area, largest, count, share: area / denom };
}

function push(open: Uint8Array, seen: Uint8Array, stack: number[], k: number): void {
  if (seen[k] === 1 || open[k] === 0) return;
  seen[k] = 1;
  stack.push(k);
}

function enclosedByRoads(world: World, p: Vec2): boolean {
  const reach = CONFIG.metrics.voidEnclosureReach;
  for (let k = 0; k < 8; k++) {
    const a = (k * Math.PI) / 4;
    const dir = { x: Math.cos(a), y: Math.sin(a) };
    if (world.occ.raycastFree(p, dir, reach, 8, OccMask.Road | OccMask.Bridge) >= reach) return false;
  }
  return true;
}

export function updateStats(world: World, blockCount: number): void {
  world.stats.buildings = world.buildings.size;
  world.stats.roadLength = world.roads.totalLength;
  world.stats.blocks = blockCount;
}

/** Coverage is O(area) so it is sampled on demand, not every tick. */
export function refreshCoverage(world: World): void {
  const c = coverage(world);
  world.stats.coverage = c.ratio;
  world.stats.buildingShare = c.buildingShare;
  world.stats.roadShare = c.roadShare;
}
