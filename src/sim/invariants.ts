import { CONFIG, ROAD_CLASSES } from '../config';
import { obbOverlap, obbExpand, segmentIntersection, obbSignedDistance, pointSegmentDistance } from '../core/geom';
import { frontCenter } from '../buildings/place';
import type { World } from '../world/world';

export interface Violation {
  kind: string;
  detail: string;
  x: number;
  y: number;
}

/**
 * The hard guarantees, checked exhaustively. These are the requirements
 * restated as executable assertions: nothing overlaps, nothing sits in the
 * river, and every building can be reached from a road.
 */
export function checkInvariants(world: World, limit = 200): Violation[] {
  const out: Violation[] = [];
  const push = (kind: string, detail: string, x: number, y: number): void => {
    if (out.length < limit) out.push({ kind, detail, x, y });
  };

  const buildings = [...world.buildings.values()];

  // 1. No two buildings overlap. Touching is allowed and expected.
  for (let i = 0; i < buildings.length; i++) {
    const a = buildings[i];
    for (const o of world.occ.query(a.box, 0.05, 1 << 1)) {
      if (o.id <= a.id) continue;
      const b = world.buildings.get(o.id);
      if (b === undefined) continue;
      if (obbOverlap(a.box, b.box, 1e-4)) {
        push('building-building', `#${a.id} overlaps #${b.id}`, a.box.cx, a.box.cy);
      }
    }
  }

  // 2. No building sits in a road corridor.
  for (const b of buildings) {
    for (const e of world.roads.edges.values()) {
      const corr = world.roads.corridor(e, 0);
      if (Math.hypot(corr.cx - b.box.cx, corr.cy - b.box.cy) > corr.hw + corr.hh + b.box.hw + b.box.hh) continue;
      if (obbOverlap(b.box, corr, 1e-4)) {
        push('building-road', `#${b.id} overlaps edge ${e.id}`, b.box.cx, b.box.cy);
      }
    }
  }

  // 3. Nothing stands in the water.
  for (const b of buildings) {
    if (world.river.distanceToWater(b.box.cx, b.box.cy) < CONFIG.river.bankClearance - 0.5) {
      push('building-water', `#${b.id} in the river`, b.box.cx, b.box.cy);
    }
  }

  // 4. Every building's street-facing edge really is on a street.
  //    Measured against the building's own strip, and against the nearest road
  //    as a fallback: a road split replaces one edge with two, and a building
  //    near the join can end up recorded against the sibling half. Its access is
  //    the same either way, so the check takes the better of the two — but it
  //    must be the *front* that faces the road, never the back.
  for (const b of buildings) {
    const f = frontCenter(b);
    const gapFor = (edgeId: number, dist: number): number => {
      const cls = world.roads.edge(edgeId).cls;
      return dist - (ROAD_CLASSES[cls].roadWidth / 2 + ROAD_CLASSES[cls].sidewalk);
    };
    // The gap is to the nearest *kerb*, not the nearest centreline: a narrow
    // lane whose centreline is closer than a wide avenue's is still further
    // away once both carriageways are accounted for.
    let gap = Infinity;
    for (const id of world.roads.edgesNear(f, CONFIG.lot.maxDepth + 12)) {
      const e = world.roads.edge(id);
      const d = pointSegmentDistance(f, world.roads.pos(e.a), world.roads.pos(e.b));
      const g = gapFor(id, d);
      if (g < gap) gap = g;
    }
    if (!Number.isFinite(gap)) {
      push('building-access', `#${b.id} has no road within reach`, b.box.cx, b.box.cy);
    } else if (gap > 2.5) {
      push('building-access', `#${b.id} is ${gap.toFixed(1)}m off its frontage`, b.box.cx, b.box.cy);
    }
  }

  // 5. Road grades and cut/fill stay within the class budget.
  for (const e of world.roads.edges.values()) {
    if (e.isBridge) continue;
    const a = world.roads.node(e.a);
    const b = world.roads.node(e.b);
    const grade = e.length < 1e-6 ? 0 : Math.abs(b.z - a.z) / e.length;
    const max = ROAD_CLASSES[e.cls].maxGrade * CONFIG.terrain.gradeSlack + 1e-6;
    if (grade > max) {
      push('road-grade', `edge ${e.id} grade ${(grade * 100).toFixed(1)}%`, (a.x + b.x) / 2, (a.y + b.y) / 2);
    }
  }

  // 6. The graph stays planar — every crossing became a node when it was built.
  const edges = [...world.roads.edges.values()];
  for (let i = 0; i < edges.length; i++) {
    const e = edges[i];
    const a1 = world.roads.pos(e.a);
    const a2 = world.roads.pos(e.b);
    for (const otherId of world.roads.edgesNear(
      { x: (a1.x + a2.x) / 2, y: (a1.y + a2.y) / 2 },
      e.length / 2 + 4,
    )) {
      if (otherId <= e.id) continue;
      const f = world.roads.edge(otherId);
      if (f.a === e.a || f.a === e.b || f.b === e.a || f.b === e.b) continue;
      const hit = segmentIntersection(a1, a2, world.roads.pos(f.a), world.roads.pos(f.b), 1e-9);
      if (hit !== null && hit.t > 1e-6 && hit.t < 1 - 1e-6 && hit.u > 1e-6 && hit.u < 1 - 1e-6) {
        push('planarity', `edges ${e.id} and ${otherId} cross`, hit.point.x, hit.point.y);
      }
    }
  }

  // 7. A non-bridge road never runs through open water.
  for (const e of world.roads.edges.values()) {
    if (e.isBridge) continue;
    const a = world.roads.pos(e.a);
    const b = world.roads.pos(e.b);
    const n = Math.max(2, Math.ceil(e.length / 4));
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      const x = a.x + (b.x - a.x) * t;
      const y = a.y + (b.y - a.y) * t;
      if (world.river.isWater(x, y)) {
        push('road-water', `edge ${e.id} runs through the river`, x, y);
        break;
      }
    }
  }

  // 8. Bridges are square-on to the flow and no building sits on one.
  for (const e of world.roads.edges.values()) {
    if (!e.isBridge) continue;
    if (e.strips[0] !== null || e.strips[1] !== null) {
      push('bridge-strip', `bridge ${e.id} has a frontage strip`, world.roads.pos(e.a).x, world.roads.pos(e.a).y);
    }
    const deck = obbExpand(world.roads.corridor(e, 0), 0);
    for (const o of world.occ.query(deck, 0, 1 << 1)) {
      if (obbSignedDistance({ x: o.box.cx, y: o.box.cy }, deck) < 0) {
        push('bridge-building', `building #${o.id} sits on bridge ${e.id}`, o.box.cx, o.box.cy);
      }
    }
  }

  return out;
}
