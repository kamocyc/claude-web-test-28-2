import { CONFIG, ROAD_CLASSES, type RoadClassId } from '../config';
import type { Vec2 } from '../core/vec';
import type { World } from '../world/world';

export interface BridgePlan {
  /** Where the road lands on dry ground past the far bank. */
  landing: Vec2;
  span: number;
  deckZ: [number, number];
}

export type CrossingResult =
  | { kind: 'dry' }
  | { kind: 'reject'; reason: string }
  | { kind: 'bridge'; plan: BridgePlan };

/**
 * Decide whether a proposed segment may cross the river.
 *
 * A crossing is always *extended* to a proper landing, never shortened into the
 * water: shortening is how a road ends up with its far end in the channel. A
 * segment that clips the river twice (weaving through a meander) is rejected
 * outright rather than becoming one "bridge" with riverbed in the middle.
 */
export function evaluateCrossing(
  world: World,
  a: Vec2,
  aZ: number,
  target: Vec2,
  cls: RoadClassId,
): CrossingResult {
  const { bankClearance } = CONFIG.river;
  const { minCrossAngle, clearance, landing } = CONFIG.bridge;
  const cfg = ROAD_CLASSES[cls];

  const dx = target.x - a.x;
  const dy = target.y - a.y;
  const l = Math.hypot(dx, dy);
  if (l < 1e-6) return { kind: 'reject', reason: 'degenerate' };
  const ux = dx / l;
  const uy = dy / l;

  // Walk the segment, and a little past it, looking for wet stretches.
  const probe = l + landing + cfg.maxBridgeSpan;
  const steps = Math.ceil(probe);
  const runs: { start: number; end: number }[] = [];
  let inWater = false;
  let runStart = 0;
  for (let i = 0; i <= steps; i++) {
    const d = (i / steps) * probe;
    const wet = world.river.isWater(a.x + ux * d, a.y + uy * d);
    if (wet && !inWater) {
      inWater = true;
      runStart = d;
    } else if (!wet && inWater) {
      inWater = false;
      runs.push({ start: runStart, end: d });
    }
  }
  if (inWater) runs.push({ start: runStart, end: probe });

  // Only wet stretches the original segment actually reaches matter.
  const relevant = runs.filter((r) => r.start <= l);
  if (relevant.length === 0) {
    // Dry, but it must also keep its distance from the bank.
    const n = Math.max(2, Math.ceil(l / 4));
    for (let i = 0; i <= n; i++) {
      const d = (i / n) * l;
      if (world.river.distanceToWater(a.x + ux * d, a.y + uy * d) < bankClearance) {
        return { kind: 'reject', reason: 'grazes-water' };
      }
    }
    return { kind: 'dry' };
  }
  if (relevant.length > 1) return { kind: 'reject', reason: 'weaves-river' };
  if (cfg.maxBridgeSpan === 0) return { kind: 'reject', reason: 'class-cannot-bridge' };

  const run = relevant[0];
  const span = run.end - run.start;
  if (span > cfg.maxBridgeSpan) return { kind: 'reject', reason: 'span-too-long' };
  if (run.end >= probe - 1) return { kind: 'reject', reason: 'no-far-bank' };

  // The crossing must be close to square-on to the flow.
  const mid = { x: a.x + ux * (run.start + span / 2), y: a.y + uy * (run.start + span / 2) };
  const near = world.river.nearest(mid, 300);
  if (near === null) return { kind: 'reject', reason: 'no-channel' };
  const segAngle = Math.atan2(uy, ux);
  const flowAngle = Math.atan2(near.dir.y, near.dir.x);
  let diff = Math.abs(((segAngle - flowAngle) % Math.PI) + Math.PI) % Math.PI;
  if (diff > Math.PI / 2) diff = Math.PI - diff;
  if (diff < minCrossAngle) return { kind: 'reject', reason: 'bad-crossing-angle' };

  // Land clear of the far bank.
  const landDist = run.end + landing;
  const landPoint = { x: a.x + ux * landDist, y: a.y + uy * landDist };
  if (!world.inBounds(landPoint.x, landPoint.y, 12)) return { kind: 'reject', reason: 'no-landing' };
  if (world.river.distanceToWater(landPoint.x, landPoint.y) < bankClearance) {
    return { kind: 'reject', reason: 'lands-in-bank' };
  }
  // The approach on the near side must be dry too.
  if (run.start < bankClearance) return { kind: 'reject', reason: 'starts-in-water' };

  const landZ = world.terrain.sampleAt(landPoint);
  const waterZ = near.bed;
  const deck: [number, number] = [
    Math.max(aZ, waterZ + clearance),
    Math.max(landZ, waterZ + clearance),
  ];
  return { kind: 'bridge', plan: { landing: landPoint, span, deckZ: deck } };
}
