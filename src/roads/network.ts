import { ROAD_CLASSES, corridorHalfWidth, type RoadClassId } from '../config';
import { SpatialHash } from '../core/spatial';
import {
  obbFromSegment,
  obbAABB,
  segmentIntersection,
  closestPointOnSegment,
  type OBB,
} from '../core/geom';
import { angleOf, sub, type Vec2 } from '../core/vec';

export interface RoadNode {
  id: number;
  x: number;
  y: number;
  z: number;
  /** Incident edge ids, always sorted by their outgoing angle from this node. */
  edges: number[];
  isBridgeEnd: boolean;
}

export interface RoadEdge {
  id: number;
  a: number;
  b: number;
  cls: RoadClassId;
  isBridge: boolean;
  /** Deck height at each end, for bridges only (kept for a future 3D view). */
  deckZ: [number, number] | null;
  length: number;
  /** Heading from a to b. */
  angle: number;
  /** Frontage strip ids, [left of a->b, right of a->b]. */
  strips: [number | null, number | null];
  generation: number;
  createdTick: number;
}

export interface EdgeHit {
  id: number;
  point: Vec2;
  t: number;
  dist: number;
}

/**
 * The town's street graph, kept planar: every crossing is resolved into a node
 * at construction time. Planarity is what makes block-face extraction possible,
 * so it is an invariant rather than an optimisation.
 */
export class RoadNetwork {
  readonly nodes = new Map<number, RoadNode>();
  readonly edges = new Map<number, RoadEdge>();
  private nextNodeId = 1;
  private nextEdgeId = 1;
  private readonly edgeIndex: SpatialHash;
  private readonly nodeIndex: SpatialHash;
  private readonly scratch: number[] = [];
  /** Bumped whenever the topology changes, so block faces can be rebuilt lazily. */
  topologyVersion = 0;

  onEdgeAdded: ((e: RoadEdge) => void) | null = null;
  onEdgeRemoved: ((e: RoadEdge) => void) | null = null;

  constructor(worldSize: number, cell: number) {
    this.edgeIndex = new SpatialHash(worldSize, worldSize, cell);
    this.nodeIndex = new SpatialHash(worldSize, worldSize, cell);
  }

  addNode(x: number, y: number, z: number): RoadNode {
    const n: RoadNode = { id: this.nextNodeId++, x, y, z, edges: [], isBridgeEnd: false };
    this.nodes.set(n.id, n);
    this.nodeIndex.insert(n.id, { minX: x, minY: y, maxX: x, maxY: y });
    this.topologyVersion++;
    return n;
  }

  node(id: number): RoadNode {
    const n = this.nodes.get(id);
    if (n === undefined) throw new Error(`missing node ${id}`);
    return n;
  }

  edge(id: number): RoadEdge {
    const e = this.edges.get(id);
    if (e === undefined) throw new Error(`missing edge ${id}`);
    return e;
  }

  pos(id: number): Vec2 {
    const n = this.node(id);
    return { x: n.x, y: n.y };
  }

  addEdge(
    a: number,
    b: number,
    cls: RoadClassId,
    opts: { isBridge?: boolean; deckZ?: [number, number] | null; generation?: number; tick?: number } = {},
  ): RoadEdge {
    const na = this.node(a);
    const nb = this.node(b);
    const e: RoadEdge = {
      id: this.nextEdgeId++,
      a,
      b,
      cls,
      isBridge: opts.isBridge ?? false,
      deckZ: opts.deckZ ?? null,
      length: Math.hypot(nb.x - na.x, nb.y - na.y),
      angle: Math.atan2(nb.y - na.y, nb.x - na.x),
      strips: [null, null],
      generation: opts.generation ?? 0,
      createdTick: opts.tick ?? 0,
    };
    this.edges.set(e.id, e);
    this.edgeIndex.insert(e.id, obbAABB(this.corridor(e, 0)));
    this.linkEdge(na, e.id);
    this.linkEdge(nb, e.id);
    this.topologyVersion++;
    this.onEdgeAdded?.(e);
    return e;
  }

  removeEdge(id: number): void {
    const e = this.edges.get(id);
    if (e === undefined) return;
    this.onEdgeRemoved?.(e);
    this.unlinkEdge(this.node(e.a), id);
    this.unlinkEdge(this.node(e.b), id);
    this.edges.delete(id);
    this.edgeIndex.remove(id);
    this.topologyVersion++;
  }

  /** Outgoing heading from `nodeId` along `edgeId`. */
  angleAt(nodeId: number, edgeId: number): number {
    const e = this.edge(edgeId);
    const other = e.a === nodeId ? e.b : e.a;
    const n = this.node(nodeId);
    const o = this.node(other);
    return Math.atan2(o.y - n.y, o.x - n.x);
  }

  private linkEdge(n: RoadNode, edgeId: number): void {
    n.edges.push(edgeId);
    this.sortNodeEdges(n);
  }

  private unlinkEdge(n: RoadNode, edgeId: number): void {
    const i = n.edges.indexOf(edgeId);
    if (i >= 0) n.edges.splice(i, 1);
  }

  /** Keeping incident edges angle-sorted is a prerequisite for face extraction. */
  private sortNodeEdges(n: RoadNode): void {
    n.edges.sort((p, q) => this.angleAt(n.id, p) - this.angleAt(n.id, q));
  }

  resortNode(id: number): void {
    this.sortNodeEdges(this.node(id));
  }

  /** The reserved corridor: carriageway plus both pavements, plus `pad`. */
  corridor(e: RoadEdge, pad = 0): OBB {
    return obbFromSegment(this.pos(e.a), this.pos(e.b), corridorHalfWidth(e.cls) + pad);
  }

  corridorOf(id: number, pad = 0): OBB {
    return this.corridor(this.edge(id), pad);
  }

  /** Carriageway only — what a vehicle would drive on. */
  carriageway(e: RoadEdge): OBB {
    return obbFromSegment(this.pos(e.a), this.pos(e.b), ROAD_CLASSES[e.cls].roadWidth / 2);
  }

  /** Re-index an edge after its geometry or class changed. */
  refreshEdge(id: number): void {
    const e = this.edge(id);
    const na = this.node(e.a);
    const nb = this.node(e.b);
    e.length = Math.hypot(nb.x - na.x, nb.y - na.y);
    e.angle = Math.atan2(nb.y - na.y, nb.x - na.x);
    this.edgeIndex.remove(id);
    this.edgeIndex.insert(id, obbAABB(this.corridor(e, 0)));
  }

  /**
   * Split an edge at a point, preserving class and bridge status. Returns the
   * new node. The original edge is destroyed and two fresh ids take its place,
   * so callers must re-derive anything keyed by the old id.
   */
  splitEdge(id: number, at: Vec2, _z?: number): RoadNode {
    const e = this.edge(id);
    const a = e.a;
    const b = e.b;
    // Interpolate the height along the existing ramp. Resampling the terrain here
    // would let one half of the split exceed the grade the whole edge passed.
    const na0 = this.node(a);
    const nb0 = this.node(b);
    const t = e.length < 1e-6 ? 0 : Math.hypot(at.x - na0.x, at.y - na0.y) / e.length;
    const z = na0.z + (nb0.z - na0.z) * Math.max(0, Math.min(1, t));
    const cls = e.cls;
    const isBridge = e.isBridge;
    const deckZ = e.deckZ;
    const generation = e.generation;
    const tick = e.createdTick;
    this.removeEdge(id);
    const mid = this.addNode(at.x, at.y, z);
    this.addEdge(a, mid.id, cls, { isBridge, deckZ, generation, tick });
    this.addEdge(mid.id, b, cls, { isBridge, deckZ, generation, tick });
    return mid;
  }

  /**
   * Height of a point that lies on an edge, interpolated along that edge's ramp.
   * Splitting uses the same value, so a junction validated at this height is the
   * height it actually ends up at — sampling the terrain here instead lets a
   * split produce a steeper half than the grade check ever saw.
   */
  heightOnEdge(edgeId: number, at: Vec2): number {
    const e = this.edge(edgeId);
    const a = this.node(e.a);
    const b = this.node(e.b);
    const t = e.length < 1e-6 ? 0 : Math.hypot(at.x - a.x, at.y - a.y) / e.length;
    return a.z + (b.z - a.z) * Math.max(0, Math.min(1, t));
  }

  nearestNode(p: Vec2, radius: number, exclude?: (id: number) => boolean): RoadNode | null {
    const box = { minX: p.x - radius, minY: p.y - radius, maxX: p.x + radius, maxY: p.y + radius };
    let best: RoadNode | null = null;
    let bestD = radius;
    for (const id of this.nodeIndex.query(box, this.scratch)) {
      if (exclude !== undefined && exclude(id)) continue;
      const n = this.nodes.get(id);
      if (n === undefined) continue;
      const d = Math.hypot(n.x - p.x, n.y - p.y);
      if (d <= bestD) {
        bestD = d;
        best = n;
      }
    }
    return best;
  }

  nearestEdge(p: Vec2, radius: number, exclude?: (id: number) => boolean): EdgeHit | null {
    const box = { minX: p.x - radius, minY: p.y - radius, maxX: p.x + radius, maxY: p.y + radius };
    let best: EdgeHit | null = null;
    for (const id of this.edgeIndex.query(box, this.scratch)) {
      if (exclude !== undefined && exclude(id)) continue;
      const e = this.edges.get(id);
      if (e === undefined) continue;
      const { point, t } = closestPointOnSegment(p, this.pos(e.a), this.pos(e.b));
      const d = Math.hypot(point.x - p.x, point.y - p.y);
      if (d <= radius && (best === null || d < best.dist)) best = { id, point, t, dist: d };
    }
    return best;
  }

  /** Every existing edge properly crossed by the segment a-b. */
  crossings(a: Vec2, b: Vec2, ignore?: (id: number) => boolean): { id: number; t: number; point: Vec2 }[] {
    const box = {
      minX: Math.min(a.x, b.x) - 1,
      minY: Math.min(a.y, b.y) - 1,
      maxX: Math.max(a.x, b.x) + 1,
      maxY: Math.max(a.y, b.y) + 1,
    };
    const out: { id: number; t: number; point: Vec2 }[] = [];
    for (const id of this.edgeIndex.query(box, this.scratch)) {
      if (ignore !== undefined && ignore(id)) continue;
      const e = this.edges.get(id);
      if (e === undefined) continue;
      const hit = segmentIntersection(a, b, this.pos(e.a), this.pos(e.b), 1e-7);
      if (hit === null) continue;
      // Ignore contacts right at the shared endpoints of adjoining edges.
      if (hit.t < 1e-4 || hit.u < 1e-4 || hit.u > 1 - 1e-4) continue;
      out.push({ id, t: hit.t, point: hit.point });
    }
    out.sort((p, q) => p.t - q.t);
    return out;
  }

  /** Smallest angle a new edge leaving `nodeId` toward `dir` would make. */
  minAngleIfAdded(nodeId: number, dir: number): number {
    const n = this.node(nodeId);
    let best = Math.PI;
    for (const eid of n.edges) {
      const a = this.angleAt(nodeId, eid);
      let d = Math.abs(((dir - a + Math.PI * 3) % (Math.PI * 2)) - Math.PI);
      d = Math.abs(d);
      if (d < best) best = d;
    }
    return best;
  }

  edgesNear(p: Vec2, radius: number, out: number[] = []): number[] {
    out.length = 0;
    const box = { minX: p.x - radius, minY: p.y - radius, maxX: p.x + radius, maxY: p.y + radius };
    for (const id of this.edgeIndex.query(box, this.scratch)) out.push(id);
    return out;
  }

  /** Unit direction of an edge as seen from `fromNode`. */
  directionFrom(fromNode: number, edgeId: number): Vec2 {
    const e = this.edge(edgeId);
    const other = e.a === fromNode ? e.b : e.a;
    const d = sub(this.pos(other), this.pos(fromNode));
    const l = Math.hypot(d.x, d.y) || 1;
    return { x: d.x / l, y: d.y / l };
  }

  get totalLength(): number {
    let sum = 0;
    for (const e of this.edges.values()) sum += e.length;
    return sum;
  }

  angleOfEdge(e: RoadEdge): number {
    return angleOf(sub(this.pos(e.b), this.pos(e.a)));
  }
}
