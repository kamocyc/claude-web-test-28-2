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
 * The `/ sin(angle)` term is what actually prevents corner buildings poking into
 * the crossing street: at 90 degrees you need exactly the other road's half
 * width, at 45 degrees you need 1.41x that. Without it, every non-square
 * junction either overlaps or is papered over with a constant that leaves
 * visible holes at the square ones.
 */
export function cornerClearance(world: World, edgeId: number, nodeId: number, side: -1 | 1): number {
  const roads = world.roads;
  const e = roads.edge(edgeId);
  const n = roads.node(nodeId);
  let best = ROAD_CLASSES[e.cls].cornerRadius;
  const myAngle = roads.angleAt(nodeId, edgeId);
  // Which rotational direction from this edge points to the side we build on.
  const wantPositive = nodeId === e.a ? side === -1 : side === 1;

  for (const other of n.edges) {
    if (other === edgeId) continue;
    const oa = roads.angleAt(nodeId, other);
    let rel = (oa - myAngle) % (Math.PI * 2);
    if (rel > Math.PI) rel -= Math.PI * 2;
    if (rel < -Math.PI) rel += Math.PI * 2;
    if (rel > 0 !== wantPositive) continue;
    const ang = Math.abs(rel);
    const oc = ROAD_CLASSES[roads.edge(other).cls];
    const need = (oc.roadWidth / 2 + oc.sidewalk) / Math.max(Math.sin(ang), 0.25) + oc.cornerRadius;
    if (need > best) best = need;
  }
  // Reserve room for a branch that does not exist yet. Without this the first
  // buildings on a street wall the junction shut, and the network can never
  // close a loop there — which is exactly what turns a grid into a dead tree.
  if (n.edges.length < 4) best = Math.max(best, corridorHalfWidth('street'));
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
  // Clear of the corridor by the road clearance, or every placement would be
  // rejected for touching the carriageway it is supposed to front.
  const off = corridorHalfWidth(e.cls) + CONFIG.road.buildingClearance + 0.2;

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
    readyAt: world.tick + CONFIG.sim.stripHold,
    suppressed: false,
  };
}

/**
 * How deep a lot at this station may be, limited by whatever already stands
 * behind it, the water, the map edge and the ground itself.
 */
export function probeDepth(world: World, front: Vec2, normal: Vec2): number {
  const { depthProbe } = CONFIG.lot;
  const step = 2;
  let limit = world.occ.raycastFree(front, normal, depthProbe, step, OccMask.All);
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
