import { CONFIG, ROAD_CLASSES, corridorHalfWidth, type RoadClassId } from '../config';
import { rngFor, gaussian } from '../core/rng';
import { obbExpand, obbFromSegment, obbOverlap, segmentSegmentDistance } from '../core/geom';
import { demolish } from '../buildings/place';
import { probeDepth, sideNormal } from '../buildings/frontage';
import { fromAngle, lineAngleDiff, clamp, type Vec2 } from '../core/vec';
import { OccMask } from '../world/occupancy';
import type { RoadProposal, World } from '../world/world';
import { evaluateCrossing, type BridgePlan } from './bridge';
import { latticeAngle, popDensity, snapToLattice } from './orientation';

interface Accepted {
  point: Vec2;
  z: number;
  cls: RoadClassId;
  snapNode: number | null;
  splitEdge: number | null;
  bridge: BridgePlan | null;
  heading: number;
  /** Buildings this road will replace. Only ever non-empty for a road that
   *  closes a loop or cuts into a block — never for ordinary outward growth. */
  victims: number[];
}

type Outcome = { ok: true; result: Accepted } | { ok: false; reason: string };

const reject = (reason: string): Outcome => ({ ok: false, reason });

/** Diagnostics: why proposals are being turned down. Surfaced in the debug HUD. */
export const growthStats = {
  accepted: 0,
  rejected: 0,
  reasons: new Map<string, number>(),
  reset(): void {
    this.accepted = 0;
    this.rejected = 0;
    this.reasons.clear();
  },
};

/** Density below which a road of this class is not worth building. */
const MIN_DENSITY: Record<RoadClassId, number> = { avenue: 0.05, street: 0.1, lane: 0.2 };
const BRANCH_PROB: Record<RoadClassId, number> = { avenue: 0.92, street: 0.72, lane: 0.14 };

export function seedTown(world: World): void {
  const t = world.town;
  const z = world.terrain.sampleAt(t.center);
  const n0 = world.roads.addNode(t.center.x, t.center.y, z);
  for (let k = 0; k < 4; k++) {
    world.proposals.push({
      t: k * 0.01,
      from: n0.id,
      dir: t.dominantAngle + (k * Math.PI) / 2,
      length: ROAD_CLASSES.avenue.nominalSegLength,
      cls: 'avenue',
      generation: 0,
      kind: 'seed',
      attempts: 0,
    });
  }
}

/** Consume one proposal. Returns true when an edge was actually created. */
export function growStep(world: World): boolean {
  const p = world.proposals.pop();
  if (p === undefined) return false;
  if (world.roads.edges.size >= CONFIG.road.maxEdges) return false;
  if (p.generation > CONFIG.road.maxGeneration) return false;
  if (!world.roads.nodes.has(p.from)) return false;

  const outcome = localConstraints(world, p);
  if (!outcome.ok) {
    growthStats.rejected++;
    growthStats.reasons.set(outcome.reason, (growthStats.reasons.get(outcome.reason) ?? 0) + 1);
    // A rejected proposal is a dead branch unless it is retried: the jitter and
    // the length fan are seeded from `attempts`, so a retry really does explore
    // somewhere new rather than recomputing the same answer.
    if (p.attempts < 3 && RETRYABLE.has(outcome.reason)) {
      world.proposals.push({ ...p, attempts: p.attempts + 1, t: p.t + 1.5 });
    }
    return false;
  }
  growthStats.accepted++;
  commit(world, p, outcome.result);
  return true;
}

/** Reasons that a different heading or length might get past. */
const RETRYABLE = new Set([
  'grade',
  'too-short',
  'node-too-close',
  'parallel-too-close',
  'sliver-angle',
  'junction-angle',
  'blocked-by-building',
  'grazes-water',
  'span-too-long',
  'bad-crossing-angle',
  'weaves-river',
  'lands-in-bank',
  'no-landing',
  'bridge-approach-grade',
  'truncated-illegal',
  'serves-no-lots',
  'corner-snap-illegal',
]);

// ---------------------------------------------------------------- constraints

function localConstraints(world: World, p: RoadProposal): Outcome {
  const roads = world.roads;
  const A = roads.node(p.from);
  const aPos: Vec2 = { x: A.x, y: A.y };
  const cfg = ROAD_CLASSES[p.cls];
  const rng = rngFor(world.seed, 'prop', p.from, p.generation, p.attempts, Math.round(p.dir * 1000));

  // 1. Pull the heading onto the local lattice. Densification proposals already
  //    know exactly where they want to go, so they skip this.
  let wanted = p.dir;
  if (p.kind !== 'spine' && p.kind !== 'cul') {
    const base = snapToLattice(p.dir, latticeAngle(world, aPos));
    const jitter = clamp(gaussian(rng, 0, CONFIG.road.headingJitter), -CONFIG.road.maxHeadingDev, CONFIG.road.maxHeadingDev);
    wanted = base + jitter;
  }

  // 2. Terrain adaptation: try a small fan of headings and lengths, keep the
  //    flattest that passes. `maxCut` is what binds — it stops a road being
  //    driven through a ridge whose two ends happen to sit at the same height.
  const angles = p.kind === 'spine' || p.kind === 'cul' ? [0] : [0, -0.13, 0.13, -0.26, 0.26];
  const scales = [1, 0.9, 0.78];
  let best: { point: Vec2; z: number; heading: number; score: number } | null = null;
  for (const da of angles) {
    for (const ls of scales) {
      const heading = wanted + da;
      const len = p.length * ls;
      if (len < cfg.minSegLength) continue;
      const dir = fromAngle(heading);
      const point = { x: aPos.x + dir.x * len, y: aPos.y + dir.y * len };
      if (!world.inBounds(point.x, point.y, 16)) continue;
      const z = world.terrain.sampleAt(point);
      const prof = world.terrain.rampProfile(aPos, point, A.z, z);
      if (prof.grade > cfg.maxGrade * CONFIG.terrain.gradeSlack) continue;
      if (prof.maxCut > CONFIG.terrain.maxRoadCutFill) continue;
      const score = prof.meanCut * 3 + prof.maxCut * 6 + Math.abs(da) * 9 + (1 - ls) * 14;
      if (best === null || score < best.score) best = { point, z, heading, score };
    }
  }
  if (best === null) return reject('grade');

  let P = best.point;
  let pz = best.z;
  const heading = best.heading;

  // 3. Water. A crossing extends the segment to a dry landing and, because the
  //    endpoint is then fixed by the far bank, forbids snapping.
  const crossing = evaluateCrossing(world, aPos, A.z, P, p.cls);
  if (crossing.kind === 'reject') return reject(crossing.reason);
  let bridge: BridgePlan | null = null;
  if (crossing.kind === 'bridge') {
    bridge = crossing.plan;
    P = bridge.landing;
    // The landing sits on dry ground past the far bank, so the node takes the
    // ground height. The deck height is carried on the edge instead — putting
    // the deck height on the node leaves a landing floating metres above the
    // terrain, and every road built from it afterwards is impossibly steep.
    pz = world.terrain.sampleAt(P);
    const span = Math.hypot(P.x - aPos.x, P.y - aPos.y);
    if (span > 1e-6 && Math.abs(pz - A.z) / span > cfg.maxGrade * CONFIG.terrain.gradeSlack) {
      return reject('bridge-approach-grade');
    }
  }

  let snapNode: number | null = null;
  let splitEdge: number | null = null;

  const incidentToA = (id: number): boolean => A.edges.includes(id);

  if (bridge === null) {
    // 4. Snapping. First match wins; each candidate is re-validated because
    //    moving the endpoint invalidates the checks made against the old one.
    const snapR = clamp(0.25 * Math.hypot(P.x - aPos.x, P.y - aPos.y), CONFIG.road.snapMin, CONFIG.road.snapMax);

    const near = roads.nearestNode(P, snapR, (id) => id === p.from);
    if (near !== null) {
      const cand = { x: near.x, y: near.y };
      if (segmentLegal(world, aPos, A.z, cand, near.z, p.cls)) {
        const backAngle = Math.atan2(aPos.y - cand.y, aPos.x - cand.x);
        const fwdAngle = Math.atan2(cand.y - aPos.y, cand.x - aPos.x);
        const okAngles =
          roads.minAngleIfAdded(near.id, backAngle) >= CONFIG.road.minJunctionAngle &&
          roads.minAngleIfAdded(p.from, fwdAngle) >= CONFIG.road.minJunctionAngle;
        const clear =
          roads.crossings(aPos, cand, (id) => incidentToA(id) || near.edges.includes(id)).length === 0;
        if (okAngles && clear) {
          snapNode = near.id;
          P = cand;
          pz = near.z;
        }
      }
    }

    if (snapNode === null) {
      const hit = roads.nearestEdge(P, snapR, incidentToA);
      if (hit !== null && hit.t >= CONFIG.road.splitMargin && hit.t <= 1 - CONFIG.road.splitMargin) {
        const target = roads.edge(hit.id);
        if (!target.isBridge) {
          const z = roads.heightOnEdge(hit.id, hit.point);
          if (segmentLegal(world, aPos, A.z, hit.point, z, p.cls)) {
            const fwd = Math.atan2(hit.point.y - aPos.y, hit.point.x - aPos.x);
            const okAngle =
              lineAngleDiff(fwd, target.angle) >= CONFIG.road.minJunctionAngle &&
              roads.minAngleIfAdded(p.from, fwd) >= CONFIG.road.minJunctionAngle;
            const clear =
              roads.crossings(aPos, hit.point, (id) => id === hit.id || incidentToA(id)).length === 0;
            if (okAngle && clear) {
              splitEdge = hit.id;
              P = hit.point;
              pz = z;
            }
          }
        }
      }
    }

    // 4c. Otherwise stop at the first road we run into. Edges incident to A must
    //     be ignored or every segment "crosses" its own parent at t = 0.
    if (snapNode === null && splitEdge === null) {
      const xs = roads.crossings(aPos, P, incidentToA);
      if (xs.length > 0) {
        const x = xs[0];
        const target = roads.edge(x.id);
        if (target.isBridge) return reject('crosses-bridge');
        const fwd = Math.atan2(x.point.y - aPos.y, x.point.x - aPos.x);
        if (lineAngleDiff(fwd, target.angle) < CONFIG.road.minJunctionAngle) return reject('sliver-angle');
        const z = roads.heightOnEdge(x.id, x.point);
        if (!segmentLegal(world, aPos, A.z, x.point, z, p.cls)) return reject('truncated-illegal');
        // Do not split right on top of an existing junction.
        const endpointDist = Math.min(
          Math.hypot(x.point.x - roads.node(target.a).x, x.point.y - roads.node(target.a).y),
          Math.hypot(x.point.x - roads.node(target.b).x, x.point.y - roads.node(target.b).y),
        );
        if (endpointDist < CONFIG.road.minNodeSpacing) {
          const corner = endpointDist === Math.hypot(x.point.x - roads.node(target.a).x, x.point.y - roads.node(target.a).y)
            ? target.a
            : target.b;
          const cn = roads.node(corner);
          const backAngle = Math.atan2(aPos.y - cn.y, aPos.x - cn.x);
          if (roads.minAngleIfAdded(corner, backAngle) < CONFIG.road.minJunctionAngle) return reject('junction-angle');
          // Snapping to the junction moves the endpoint again, so the grade and
          // water checks made against the crossing point no longer apply.
          if (!segmentLegal(world, aPos, A.z, { x: cn.x, y: cn.y }, cn.z, p.cls)) {
            return reject('corner-snap-illegal');
          }
          snapNode = corner;
          P = { x: cn.x, y: cn.y };
          pz = cn.z;
        } else {
          splitEdge = x.id;
          P = x.point;
          pz = z;
        }
      }
    }
  } else if (roads.crossings(aPos, P, incidentToA).length > 0) {
    return reject('bridge-crosses-road');
  }

  // 5. Degeneracy guards.
  const L = Math.hypot(P.x - aPos.x, P.y - aPos.y);
  if (L < cfg.minSegLength) return reject('too-short');
  // The junction angle at the *starting* node has to hold whether or not the far
  // end snapped to anything. The snapping branches each checked it and the plain
  // "new node" case did not, which was harmless while every proposal left at a
  // right angle, and stopped being harmless the moment infill proposals started
  // aiming at arbitrary headings.
  if (roads.minAngleIfAdded(p.from, Math.atan2(P.y - aPos.y, P.x - aPos.x)) < CONFIG.road.minJunctionAngle) {
    return reject('junction-angle');
  }
  if (
    roads.nearestNode(P, CONFIG.road.minNodeSpacing, (id) => id === p.from || id === snapNode) !== null
  ) {
    return reject('node-too-close');
  }

  // 6. Never run alongside an existing road without meeting it: that is what
  //    produces unusable sliver blocks.
  if (runsAlongside(world, aPos, P, p.cls, incidentToA, snapNode)) return reject('parallel-too-close');

  // 6b. A road nobody can build along is pure waste: it adds paved area, adds
  //     frontage that will never develop, and squeezes the block it cut into.
  //     Require somewhere to put lots before committing to the tarmac — except
  //     for a bridge, whose whole purpose is to reach the far bank, and which
  //     never carries frontage in the first place.
  if (bridge === null && !servesLots(world, aPos, P, p.cls)) return reject('serves-no-lots');

  // 7. Buildings in the way.
  //
  // Ordinary outward growth never demolishes: it must find empty land. But a
  // road that closes a loop, or an alley cut into a block that has grown solid,
  // is exactly the "town redevelops itself" case, so a small, budgeted number of
  // mature buildings may come down for it.
  const corridor = obbFromSegment(aPos, P, world.halfWidth(p.cls));
  const swept = obbExpand(corridor, CONFIG.road.buildingClearance);
  const victims: number[] = [];
  for (const o of world.occ.query(corridor, CONFIG.road.buildingClearance, OccMask.Building)) {
    if (obbOverlap(swept, o.box)) victims.push(o.id);
  }
  if (victims.length > 0) {
    const closesLoop = snapNode !== null || splitEdge !== null;
    const rebuilds = closesLoop || p.infill === true;
    if (!rebuilds || world.town.level < 2) return reject('blocked-by-building');
    if (victims.length > CONFIG.road.maxVictims) return reject('blocked-by-building');
    for (const id of victims) {
      const b = world.buildings.get(id);
      if (b === undefined) return reject('blocked-by-building');
      if (world.tick - b.createdTick < CONFIG.sim.minBuildingAge) return reject('blocked-by-young-building');
    }
  }

  return { ok: true, result: { point: P, z: pz, cls: p.cls, snapNode, splitEdge, bridge, heading, victims } };
}

/** Re-run the water and grade checks for an endpoint that snapping moved. */
function segmentLegal(world: World, a: Vec2, aZ: number, b: Vec2, bZ: number, cls: RoadClassId): boolean {
  const cfg = ROAD_CLASSES[cls];
  const prof = world.terrain.rampProfile(a, b, aZ, bZ);
  if (prof.grade > cfg.maxGrade * CONFIG.terrain.gradeSlack) return false;
  if (prof.maxCut > CONFIG.terrain.maxRoadCutFill) return false;
  const res = evaluateCrossing(world, a, aZ, b, cls);
  return res.kind === 'dry';
}

/**
 * Would a road here actually have somewhere to put buildings?
 *
 * Sampling the depth behind both kerbs is a far more direct test than any
 * spacing rule: it accounts for the buildings already standing, the water, the
 * slope and the block geometry all at once.
 */
function servesLots(world: World, a: Vec2, b: Vec2, cls: RoadClassId): boolean {
  const len = Math.hypot(b.x - a.x, b.y - a.y);
  if (len < 1e-6) return false;
  const dir = { x: (b.x - a.x) / len, y: (b.y - a.y) / len };
  const off = corridorHalfWidth(cls) + CONFIG.road.buildingClearance;
  for (const side of [-1, 1] as const) {
    const n = sideNormal(dir, side);
    let good = 0;
    for (const f of [0.3, 0.5, 0.7]) {
      const at = { x: a.x + dir.x * len * f, y: a.y + dir.y * len * f };
      const front = { x: at.x + n.x * off, y: at.y + n.y * off };
      if (probeDepth(world, front, n) >= CONFIG.lot.goodDepth) good++;
    }
    if (good >= 2) return true;
  }
  return false;
}

function runsAlongside(
  world: World,
  a: Vec2,
  b: Vec2,
  cls: RoadClassId,
  incidentToA: (id: number) => boolean,
  snapNode: number | null,
): boolean {
  const roads = world.roads;
  const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  const reach = Math.hypot(b.x - a.x, b.y - a.y) / 2 + CONFIG.road.minParallelSpacing + 8;
  const myAngle = Math.atan2(b.y - a.y, b.x - a.x);
  const limit = CONFIG.road.minParallelSpacing + world.halfWidth(cls);
  for (const id of roads.edgesNear(mid, reach)) {
    if (incidentToA(id)) continue;
    const e = roads.edge(id);
    if (snapNode !== null && (e.a === snapNode || e.b === snapNode)) continue;
    if (lineAngleDiff(myAngle, e.angle) > CONFIG.road.parallelAngle) continue;
    const d = segmentSegmentDistance(a, b, roads.pos(e.a), roads.pos(e.b));
    if (d < limit) return true;
  }
  return false;
}

// ---------------------------------------------------------------- commit

function commit(world: World, p: RoadProposal, r: Accepted): void {
  const roads = world.roads;
  for (const id of r.victims) {
    const b = world.buildings.get(id);
    const stripId = b?.stripId ?? -1;
    demolish(world, id);
    // The frontage this building left behind is free again.
    if (world.strips.has(stripId) && !world.pendingStrips.includes(stripId)) {
      world.pendingStrips.push(stripId);
    }
  }
  let bId: number;
  if (r.snapNode !== null) {
    bId = r.snapNode;
  } else if (r.splitEdge !== null) {
    bId = roads.splitEdge(r.splitEdge, r.point, r.z).id;
  } else {
    bId = roads.addNode(r.point.x, r.point.y, r.z).id;
  }

  const e = roads.addEdge(p.from, bId, r.cls, {
    isBridge: r.bridge !== null,
    deckZ: r.bridge?.deckZ ?? null,
    generation: p.generation,
    tick: world.tick,
  });

  if (r.bridge !== null) {
    roads.node(p.from).isBridgeEnd = true;
    roads.node(bId).isBridgeEnd = true;
  } else {
    // Cut and fill the corridor onto its ramp so the road sits on the ground.
    const a = roads.node(p.from);
    const b = roads.node(bId);
    world.terrain.levelCorridor({ x: a.x, y: a.y }, { x: b.x, y: b.y }, a.z, b.z, world.halfWidth(r.cls));
  }

  // Only a fresh endpoint spawns successors; snapping means we joined something
  // that already has its own growth history.
  if (r.snapNode === null && r.splitEdge === null) {
    globalGoals(world, p, bId, r.heading, r.cls);
  }
  void e;
}

function demote(cls: RoadClassId): RoadClassId {
  return ROAD_CLASSES[cls].demotesTo ?? cls;
}

function globalGoals(world: World, p: RoadProposal, nodeId: number, heading: number, cls: RoadClassId): void {
  const roads = world.roads;
  const B = roads.node(nodeId);
  const pos: Vec2 = { x: B.x, y: B.y };
  const rng = rngFor(world.seed, 'goals', nodeId, p.generation);
  const density = popDensity(world, pos);
  if (p.generation + 1 > CONFIG.road.maxGeneration) return;

  // Continue straight.
  if (density >= MIN_DENSITY[cls]) {
    const contCls = rng.bool(0.12) ? demote(cls) : cls;
    world.proposals.push({
      t: p.t + 1 + rng.range(0, 0.3),
      from: nodeId,
      dir: heading,
      length: ROAD_CLASSES[contCls].nominalSegLength * rng.range(0.86, 1.14),
      cls: contCls,
      generation: p.generation + 1,
      kind: 'continue',
      attempts: 0,
    });
  }

  // Branch onto the cross axis. Regular branch spacing is what turns a tree of
  // segments into rectangular blocks.
  const degreePenalty = B.edges.length >= 3 ? 0.2 : 1;
  for (const sign of [-1, 1] as const) {
    const childCls = rng.bool(0.3) ? cls : demote(cls);
    if (density < MIN_DENSITY[childCls]) continue;
    const prob = BRANCH_PROB[cls] * (0.35 + 0.65 * density) * degreePenalty;
    if (!rng.bool(prob)) continue;
    world.proposals.push({
      t: p.t + 1 + rng.range(0, 0.6),
      from: nodeId,
      dir: snapToLattice(heading + (sign * Math.PI) / 2, latticeAngle(world, pos)),
      length: ROAD_CLASSES[childCls].nominalSegLength * rng.range(0.85, 1.15),
      cls: childCls,
      generation: p.generation + 1,
      kind: 'branch',
      attempts: 0,
    });
  }
}

/**
 * Grow a new street sideways off an existing one, into land that nothing has
 * reached yet.
 *
 * Proposal-driven growth can only ever sprout from a node it just created, so
 * once the queue drains, a void that is not next to a dead end can never be
 * developed — the town freezes with large empty pockets inside its own edge.
 * This looks for exactly those pockets and cuts a street into them, which is
 * also how a real town fills the land behind its first row of houses.
 */
export function seedSprouts(world: World): void {
  const roads = world.roads;
  const t = world.town;
  const rng = rngFor(world.seed, 'sprout', world.tick);
  const ids = [...roads.edges.keys()];
  if (ids.length === 0) return;
  rng.shuffle(ids);

  const probeDist = CONFIG.lot.maxDepth + ROAD_CLASSES.street.nominalSegLength * 0.45;
  let issued = 0;

  for (const id of ids) {
    if (issued >= CONFIG.sim.sproutBudget) break;
    const e = roads.edges.get(id);
    if (e === undefined || e.isBridge) continue;
    if (e.length < ROAD_CLASSES.street.minSegLength * 1.6) continue;
    const a = roads.pos(e.a);
    const b = roads.pos(e.b);
    const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    if (Math.hypot(mid.x - t.center.x, mid.y - t.center.y) > t.radius) continue;

    const dir = { x: (b.x - a.x) / e.length, y: (b.y - a.y) / e.length };
    for (const side of [-1, 1] as const) {
      if (issued >= CONFIG.sim.sproutBudget) break;
      const nrm = side === -1 ? { x: -dir.y, y: dir.x } : { x: dir.y, y: -dir.x };
      // Look for the point along this edge with the most open land behind it.
      let bestT = 0;
      let bestClear = 0;
      for (const frac of [0.35, 0.5, 0.65]) {
        const at = { x: a.x + dir.x * e.length * frac, y: a.y + dir.y * e.length * frac };
        const probe = { x: at.x + nrm.x * probeDist, y: at.y + nrm.y * probeDist };
        if (!world.inBounds(probe.x, probe.y, 24)) continue;
        if (world.river.distanceToWater(probe.x, probe.y) < CONFIG.river.bankClearance * 2) continue;
        const clear = world.occ.clearanceAt(probe, 60, OccMask.All);
        if (clear > bestClear) {
          bestClear = clear;
          bestT = frac;
        }
      }
      // Only worth a street if the pocket can hold the road and lots either
      // side of it. Anything tighter is better served by deepening the lots on
      // the roads that already border it.
      if (bestClear < CONFIG.sim.sproutMinClearance) continue;

      const at = { x: a.x + dir.x * e.length * bestT, y: a.y + dir.y * e.length * bestT };
      const near = roads.nearestNode(at, CONFIG.road.minNodeSpacing * 1.4);
      let from: number;
      if (near !== null) {
        from = near.id;
      } else {
        if (bestT < CONFIG.road.splitMargin || bestT > 1 - CONFIG.road.splitMargin) continue;
        from = roads.splitEdge(id, at, 0).id;
      }
      const heading = Math.atan2(nrm.y, nrm.x);
      if (roads.minAngleIfAdded(from, heading) < CONFIG.road.minJunctionAngle) continue;
      world.proposals.push({
        t: -0.25 + rng.range(0, 0.2),
        from,
        dir: heading,
        length: ROAD_CLASSES.street.nominalSegLength * rng.range(0.8, 1.1),
        cls: rng.bool(0.7) ? 'street' : 'lane',
        generation: 0,
        kind: 'branch',
        attempts: 0,
      });
      issued++;
      break;
    }
  }
}

/**
 * Offer dead ends a link to something nearby.
 *
 * Left to itself, proposal-driven growth produces a tree: every branch either
 * reaches empty land or dies, and only a chance crossing ever closes a loop. A
 * town of dead ends has no blocks, and without blocks there is no interior to
 * develop and no gap-free fabric. These proposals deliberately aim at an
 * existing road so the network knits shut.
 */
export function seedConnections(world: World): void {
  const roads = world.roads;
  const t = world.town;
  const rng = rngFor(world.seed, 'connect', world.tick);
  const leaves: number[] = [];
  for (const n of roads.nodes.values()) {
    if (n.edges.length > 2) continue;
    if (Math.hypot(n.x - t.center.x, n.y - t.center.y) > t.radius * 1.25) continue;
    leaves.push(n.id);
  }
  rng.shuffle(leaves);

  for (const id of leaves.slice(0, 10)) {
    const n = roads.node(id);
    const pos = { x: n.x, y: n.y };
    const incident = new Set(n.edges);
    // Look for a road worth reaching, in each of the four lattice directions.
    const base = latticeAngle(world, pos);
    let bestDir: number | null = null;
    let bestDist = Infinity;
    for (let k = 0; k < 4; k++) {
      const dir = base + (k * Math.PI) / 2;
      const reach = ROAD_CLASSES.street.nominalSegLength * 1.6;
      const probe = { x: n.x + Math.cos(dir) * reach, y: n.y + Math.sin(dir) * reach };
      const hit = roads.nearestEdge(probe, reach * 0.5, (e) => incident.has(e));
      if (hit === null) continue;
      const d = Math.hypot(hit.point.x - n.x, hit.point.y - n.y);
      if (d < ROAD_CLASSES.street.minSegLength || d > reach) continue;
      // Do not double back along a road we are already on.
      if (roads.minAngleIfAdded(id, dir) < CONFIG.road.minJunctionAngle) continue;
      if (d < bestDist) {
        bestDist = d;
        bestDir = Math.atan2(hit.point.y - n.y, hit.point.x - n.x);
      }
    }
    if (bestDir === null) continue;
    world.proposals.push({
      t: -0.5 + rng.range(0, 0.2),
      from: id,
      dir: bestDir,
      length: bestDist + 6,
      cls: 'street',
      generation: 0,
      // The exact heading matters: this is aimed at a specific road.
      kind: 'spine',
      infill: true,
      attempts: 0,
    });
  }
}

/** Re-seed outward growth after a level-up widens the town's reach. */
export function seedFrontier(world: World): void {
  const roads = world.roads;
  const t = world.town;
  const candidates: { id: number; d: number }[] = [];
  for (const n of roads.nodes.values()) {
    if (n.edges.length > 3) continue;
    const d = Math.hypot(n.x - t.center.x, n.y - t.center.y);
    if (d > t.radius * 1.15) continue;
    candidates.push({ id: n.id, d });
  }
  candidates.sort((a, b) => b.d - a.d);
  const rng = rngFor(world.seed, 'frontier', world.tick);
  for (const c of candidates.slice(0, 14)) {
    const n = roads.node(c.id);
    const pos = { x: n.x, y: n.y };
    const outward = Math.atan2(n.y - t.center.y, n.x - t.center.x);
    const dir = snapToLattice(outward, latticeAngle(world, pos));
    // Skip a node that is already boxed in: re-proposing into an occupied
    // junction just burns the queue on rejections.
    const ahead = { x: n.x + Math.cos(dir) * 30, y: n.y + Math.sin(dir) * 30 };
    if (roads.nearestNode(ahead, CONFIG.road.minNodeSpacing * 1.5, (id) => id === c.id) !== null) continue;
    const cls: RoadClassId = n.edges.length === 0 ? 'street' : roads.edge(n.edges[0]).cls;
    world.proposals.push({
      t: world.proposals.size + rng.range(0, 1),
      from: c.id,
      dir,
      length: ROAD_CLASSES[cls].nominalSegLength * rng.range(0.85, 1.15),
      cls,
      generation: 0,
      kind: 'continue',
      attempts: 0,
    });
  }
}
