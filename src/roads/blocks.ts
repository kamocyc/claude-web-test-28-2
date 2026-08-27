import { CONFIG } from '../config';
import { rngFor } from '../core/rng';
import {
  minAreaRect,
  polygonArea,
  pointInPolygon,
  polygonBoundaryDistance,
  type OBB,
} from '../core/geom';
import { fromAngle, type Vec2 } from '../core/vec';
import { OccMask } from '../world/occupancy';
import type { World } from '../world/world';

export interface Block {
  id: number;
  /** Half-edge cycle, as edge ids. */
  loop: number[];
  poly: Vec2[];
  area: number;
  obb: OBB | null;
  longAxis: number;
  shortAxis: number;
  /** Square metres of interior that is far from any road or building. */
  interiorScore: number;
  /** Centre of the deepest untouched patch. */
  deepPoint: Vec2 | null;
  /** False until interiorScore has been computed at least once. */
  scored: boolean;
  failures: number;
  cooldownUntil: number;
  saturatedAtLevel: number;
}

const halfKey = (edgeId: number, forward: boolean): number => edgeId * 2 + (forward ? 1 : 0);

/**
 * Extract the faces of the street graph. Every face that is not the outer one is
 * a city block. This only works because the network is kept strictly planar: any
 * crossing was resolved into a node when the road was built.
 */
export function extractBlocks(world: World, nextId: () => number): Block[] {
  const roads = world.roads;
  const visited = new Set<number>();
  const out: Block[] = [];

  for (const e of roads.edges.values()) {
    for (const forward of [true, false]) {
      const startKey = halfKey(e.id, forward);
      if (visited.has(startKey)) continue;

      const loop: number[] = [];
      const poly: Vec2[] = [];
      let curEdge = e.id;
      let curForward = forward;
      let guard = 0;
      let broken = false;

      for (;;) {
        const key = halfKey(curEdge, curForward);
        if (visited.has(key) && loop.length > 0) break;
        visited.add(key);
        loop.push(curEdge);

        const ce = roads.edge(curEdge);
        const fromId = curForward ? ce.a : ce.b;
        const toId = curForward ? ce.b : ce.a;
        poly.push(roads.pos(fromId));

        // Next half-edge: the one clockwise-adjacent to ours around the far node.
        const v = roads.node(toId);
        const n = v.edges.length;
        if (n === 0) {
          broken = true;
          break;
        }
        const i = v.edges.indexOf(curEdge);
        if (i < 0) {
          broken = true;
          break;
        }
        const nextEdgeId = v.edges[(i - 1 + n) % n];
        const ne = roads.edge(nextEdgeId);
        curForward = ne.a === toId;
        curEdge = nextEdgeId;

        if (curEdge === e.id && curForward === forward) break;
        if (++guard > 4096) {
          broken = true;
          break;
        }
      }

      if (broken || poly.length < 3) continue;
      const area = polygonArea(poly);
      // The outer face is the one traversed the other way round.
      if (area <= CONFIG.densify.minBlockArea) continue;
      const rect = minAreaRect(poly);
      out.push({
        id: nextId(),
        loop,
        poly,
        area,
        obb: rect,
        longAxis: rect === null ? 0 : Math.max(rect.hw, rect.hh) * 2,
        shortAxis: rect === null ? 0 : Math.min(rect.hw, rect.hh) * 2,
        interiorScore: 0,
        deepPoint: null,
        scored: false,
        failures: 0,
        cooldownUntil: 0,
        saturatedAtLevel: -1,
      });
    }
  }
  return out;
}

/**
 * How much of a block's interior is still genuinely empty.
 *
 * Sampling occupancy clearance rather than insetting the polygon is deliberate:
 * it handles concave and pinched blocks with no special cases, and — unlike a
 * purely geometric inset — it already accounts for the buildings that are
 * standing there.
 */
export function scoreBlock(world: World, b: Block): void {
  const { deepThreshold } = CONFIG.densify;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of b.poly) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  const step = 6;
  let deep = 0;
  let best: { p: Vec2; c: number } | null = null;
  for (let y = minY + step / 2; y < maxY; y += step) {
    for (let x = minX + step / 2; x < maxX; x += step) {
      const p = { x, y };
      if (!pointInPolygon(p, b.poly)) continue;
      // Distance to the block edge caps it: a road just outside still counts.
      const edgeDist = polygonBoundaryDistance(p, b.poly);
      const clear = Math.min(edgeDist, world.occ.clearanceAt(p, deepThreshold * 2, OccMask.All));
      if (clear > deepThreshold) {
        deep += step * step;
        if (best === null || clear > best.c) best = { p, c: clear };
      }
    }
  }
  b.interiorScore = deep;
  b.deepPoint = best?.p ?? null;
  b.scored = true;
}

/**
 * Cut an access road into a block that still has empty middle, so the land
 * behind the existing street wall can be developed too.
 *
 * The new road is pushed as an ordinary proposal and goes through exactly the
 * same constraint stack as organic growth. Having one and only one code path
 * that can create an edge is what keeps every road invariant enforceable in one
 * place — the temptation to "just insert a segment, it is inside a block, it is
 * fine" is how a road ends up in the river.
 */
export function densifyBlock(world: World, b: Block): boolean {
  const cfg = CONFIG.densify;
  if (b.saturatedAtLevel === world.town.level) return false;
  if (world.tick < b.cooldownUntil) return false;
  if (b.interiorScore < cfg.minInteriorArea || b.deepPoint === null) return false;
  if (b.obb === null) return false;

  const rng = rngFor(world.seed, 'densify', b.id, world.tick);
  const target = b.deepPoint;
  const longAngle = b.obb.hw >= b.obb.hh ? b.obb.rot : b.obb.rot + Math.PI / 2;

  let start: Vec2;
  let dir: number;
  let length: number;

  if (b.longAxis > cfg.spineRatio * b.shortAxis) {
    // Long block: run a spine down its length, through the empty middle.
    const back = rayToBoundary(b.poly, target, longAngle + Math.PI);
    const fwd = rayToBoundary(b.poly, target, longAngle);
    if (back === null || fwd === null) return false;
    start = back;
    dir = longAngle;
    length = Math.hypot(fwd.x - back.x, fwd.y - back.y);
  } else {
    // Fat block: a cul-de-sac in from the nearest street.
    const entry = nearestBoundaryPoint(b.poly, target);
    if (entry === null) return false;
    start = entry;
    dir = Math.atan2(target.y - entry.y, target.x - entry.x);
    length = Math.hypot(target.x - entry.x, target.y - entry.y) + cfg.turningHead;
  }

  const fromNode = attachNode(world, start);
  if (fromNode === null) {
    b.failures++;
    if (b.failures >= cfg.maxFailures) b.saturatedAtLevel = world.town.level;
    return false;
  }

  const nf = world.roads.node(fromNode);
  const inward = { x: Math.cos(dir), y: Math.sin(dir) };
  const fromStart = { x: nf.x, y: nf.y };
  const adjusted = Math.atan2(
    target.y - fromStart.y + inward.y * 1e-6,
    target.x - fromStart.x + inward.x * 1e-6,
  );

  world.proposals.push({
    t: -1 + rng.range(0, 0.1),
    from: fromNode,
    dir: b.longAxis > cfg.spineRatio * b.shortAxis ? dir : adjusted,
    length,
    cls: 'lane',
    generation: 0,
    kind: b.longAxis > cfg.spineRatio * b.shortAxis ? 'spine' : 'cul',
    infill: true,
    attempts: 0,
  });

  b.cooldownUntil = world.tick + cfg.cooldown;
  b.failures++;
  if (b.failures >= cfg.maxFailures) b.saturatedAtLevel = world.town.level;
  return true;
}

/** Reuse a nearby junction, or split a boundary road to make one. */
function attachNode(world: World, p: Vec2): number | null {
  const roads = world.roads;
  const near = roads.nearestNode(p, CONFIG.road.minNodeSpacing * 1.6);
  if (near !== null) return near.id;
  const hit = roads.nearestEdge(p, 14);
  if (hit === null) return null;
  const e = roads.edge(hit.id);
  if (e.isBridge) return null;
  if (hit.t < CONFIG.road.splitMargin || hit.t > 1 - CONFIG.road.splitMargin) return null;
  return roads.splitEdge(hit.id, hit.point).id;
}

function rayToBoundary(poly: readonly Vec2[], from: Vec2, angle: number): Vec2 | null {
  const d = fromAngle(angle);
  let lo = 0;
  let hi = 4;
  // Expand until we leave the polygon.
  while (hi < 2000 && pointInPolygon({ x: from.x + d.x * hi, y: from.y + d.y * hi }, poly)) hi *= 2;
  if (hi >= 2000) return null;
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) / 2;
    if (pointInPolygon({ x: from.x + d.x * mid, y: from.y + d.y * mid }, poly)) lo = mid;
    else hi = mid;
  }
  return { x: from.x + d.x * lo, y: from.y + d.y * lo };
}

function nearestBoundaryPoint(poly: readonly Vec2[], p: Vec2): Vec2 | null {
  let best: Vec2 | null = null;
  let bestD = Infinity;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[j];
    const b = poly[i];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const l2 = dx * dx + dy * dy;
    if (l2 < 1e-9) continue;
    let t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const q = { x: a.x + dx * t, y: a.y + dy * t };
    const d = Math.hypot(q.x - p.x, q.y - p.y);
    if (d < bestD) {
      bestD = d;
      best = q;
    }
  }
  return best;
}
