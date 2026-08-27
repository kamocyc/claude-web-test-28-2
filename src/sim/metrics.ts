import { CONFIG } from '../config';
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
