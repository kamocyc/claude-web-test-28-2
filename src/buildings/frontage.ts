import { CONFIG, ROAD_CLASSES, corridorHalfWidth } from '../config';
import { clamp, type Vec2 } from '../core/vec';
import { OccMask } from '../world/occupancy';
import type { LotStrip, World } from '../world/world';
import { ZONES, zoneWeights } from './zoning';
import { minDepthFor } from './catalog';

/** Unit normal pointing away from the carriageway on the given side. */
export function sideNormal(dir: Vec2, side: -1 | 1): Vec2 {
  return side === -1 ? { x: -dir.y, y: dir.x } : { x: dir.y, y: -dir.x };
}

/**
 * How far back from a junction buildings on this side must start.
 *
 * Take our frontage line, offset `hSelf` from our own centreline, and ask where
 * it first clears the crossing road's corridor of half width `hOther`. With the
 * crossing road at angle `a` to ours that is
 *
 *     t >= (hOther + hSelf * cos a) / sin a
 *
 * The `hSelf * cos a` term is not a refinement, it is what makes the formula
 * behave at the extremes. At a right angle it vanishes and the answer is just
 * the crossing road's half width. At `a -> pi` — an edge continuing dead
 * straight through a split node, which is most nodes in this network — it goes
 * negative and cancels the blow-up from `sin a -> 0`, giving the correct answer
 * of zero. Dropping it charges every straight-through split a ~25 m dead zone on
 * both sides, which is land right at the kerb that can never be built on.
 *
 * This is only a cheap geometric estimate: the packer probes the collision index
 * for what is genuinely free, and every placement is checked exactly. So it is
 * far better to under-estimate here than to over-reserve.
 */
export function cornerClearance(world: World, edgeId: number, nodeId: number, side: -1 | 1): number {
  const roads = world.roads;
  const e = roads.edge(edgeId);
  const n = roads.node(nodeId);
  const hSelf = corridorHalfWidth(e.cls);
  let best = ROAD_CLASSES[e.cls].cornerRadius;
  const myAngle = roads.angleAt(nodeId, edgeId);
  // Which rotational direction from this edge points to the side we build on.
  const wantPositive = nodeId === e.a ? side === -1 : side === 1;
  const cap = hSelf * 2 + CONFIG.lot.maxCornerClearance;

  for (const other of n.edges) {
    if (other === edgeId) continue;
    let rel = (roads.angleAt(nodeId, other) - myAngle) % (Math.PI * 2);
    if (rel > Math.PI) rel -= Math.PI * 2;
    if (rel < -Math.PI) rel += Math.PI * 2;
    if (rel > 0 !== wantPositive) continue;
    const ang = Math.abs(rel);
    const hOther = corridorHalfWidth(roads.edge(other).cls);
    const num = hOther + hSelf * Math.cos(ang);
    if (num <= 0) continue;
    // Deliberately under-reserve: the packer probes what is genuinely free and
    // every placement is checked exactly, so a corner estimate that is a little
    // too small costs nothing, while one that is too large is dead ground.
    const need = Math.min(cap, num / Math.max(Math.sin(ang), 0.2)) * 0.5 + ROAD_CLASSES[e.cls].cornerRadius;
    if (need > best) best = need;
  }
  if (n.isBridgeEnd) best = Math.max(best, CONFIG.bridge.apron);
  return best + CONFIG.lot.cornerMargin;
}

/**
 * Build (or rebuild) the developable strip alongside one side of one edge.
 *
 * Returns null when the side cannot hold anything: a bridge deck, a frontage
 * shorter than the smallest building, or a band with no usable depth behind it.
 */
export function buildStrip(world: World, edgeId: number, side: -1 | 1): Omit<LotStrip, 'id'> | null {
  const roads = world.roads;
  const e = roads.edge(edgeId);
  if (e.isBridge) return null;

  const pa = roads.pos(e.a);
  const pb = roads.pos(e.b);
  const len = Math.hypot(pb.x - pa.x, pb.y - pa.y);
  if (len < 1e-6) return null;
  const dir = { x: (pb.x - pa.x) / len, y: (pb.y - pa.y) / len };
  const normal = sideNormal(dir, side);
  // Buildings front directly onto the pavement.
  const off = corridorHalfWidth(e.cls) + CONFIG.road.buildingClearance;

  const a: Vec2 = { x: pa.x + normal.x * off, y: pa.y + normal.y * off };
  const b: Vec2 = { x: pb.x + normal.x * off, y: pb.y + normal.y * off };

  const clearStart = cornerClearance(world, edgeId, e.a, side);
  const clearEnd = cornerClearance(world, edgeId, e.b, side);
  const usable = len - clearStart - clearEnd;
  if (usable < CONFIG.lot.minUsable) return null;

  // `maxDepth` is only an upper bound. What is actually developable is probed
  // again at packing time, because the land behind a frontage keeps changing as
  // the neighbouring streets fill in.
  const step = 4;
  let maxDepth = 0;
  let anyDry = false;
  for (let s = clearStart; s <= len - clearEnd; s += step) {
    const p = { x: a.x + dir.x * s, y: a.y + dir.y * s };
    const d = probeDepth(world, p, normal);
    if (d > maxDepth) maxDepth = d;
    if (d > 0) anyDry = true;
  }
  if (!anyDry) return null;
  maxDepth = clamp(maxDepth, 0, CONFIG.lot.maxDepth);

  const mid = { x: a.x + dir.x * (clearStart + usable / 2), y: a.y + dir.y * (clearStart + usable / 2) };
  // Prefer the land use the zoning field asks for, but fall back to one whose
  // catalog actually fits: a deep-only zone on a shallow strip builds nothing.
  const weights = zoneWeights(
    mid,
    world.town.center,
    world.town.radius,
    world.seed,
    world.river.distanceToWater(mid.x, mid.y),
  );
  const fitting = ZONES.filter((z) => minDepthFor(z, world.town.level) <= maxDepth);
  if (fitting.length === 0) return null;
  let zone = fitting[0];
  for (const z of fitting) if (weights[z] > weights[zone]) zone = z;

  return {
    edgeId,
    side,
    zone,
    a,
    b,
    angle: Math.atan2(dir.y, dir.x),
    normal,
    length: len,
    clearStart,
    clearEnd,
    usable,
    maxDepth,
    slots: [],
    buildings: [],
    packedAtLevel: -1,
    packAttempts: 0,
    hasRoom: true,
    readyAt: world.tick + CONFIG.sim.stripHold,
    suppressed: false,
  };
}

/**
 * How deep a lot at this station may be, limited by whatever already stands
 * behind it, the water, the map edge and the ground itself.
 *
 * When the first thing behind a frontage is another *road* rather than a
 * building, the land in between is not ours alone — the frontage on the far
 * side of the block needs it too. Taking all of it means whichever side
 * develops first swallows the block and the other side is left with nothing to
 * build on, which is how half the strips in a town end up empty.
 */
export function probeDepth(world: World, front: Vec2, normal: Vec2): number {
  const { depthProbe } = CONFIG.lot;
  const step = 2;
  const toBuilding = world.occ.raycastFree(front, normal, depthProbe, step, OccMask.Building);
  const toRoad = world.occ.raycastFree(front, normal, depthProbe, step, OccMask.Road | OccMask.Bridge);
  // Share the block with the far frontage only while it is still open ground —
  // and only when there is enough of it to share. In a block too thin for two
  // rows, splitting it leaves neither side able to build, so the first frontage
  // to develop takes it.
  let limit = toBuilding;
  if (toRoad < toBuilding) {
    const span = Math.max(0, toRoad - 1);
    limit = span >= CONFIG.lot.minDepth * 2 ? span / 2 : span;
  }
  for (let d = step; d <= limit; d += step) {
    const p = { x: front.x + normal.x * d, y: front.y + normal.y * d };
    if (!world.inBounds(p.x, p.y, 8)) return d - step;
    if (world.river.distanceToWater(p.x, p.y) < CONFIG.river.bankClearance) return d - step;
    if (world.terrain.slope(p.x, p.y) > CONFIG.terrain.maxBuildSlope) return d - step;
  }
  // The front itself must be clear too.
  if (world.river.distanceToWater(front.x, front.y) < CONFIG.river.bankClearance) limit = 0;
  if (!world.inBounds(front.x, front.y, 8)) limit = 0;
  return limit;
}

/** World position of a point on the strip's frontage baseline. */
export function frontagePoint(strip: Omit<LotStrip, 'id'>, along: number): Vec2 {
  return {
    x: strip.a.x + Math.cos(strip.angle) * along,
    y: strip.a.y + Math.sin(strip.angle) * along,
  };
}
