import { CONFIG, ROAD_CLASSES, type RoadClassId, type Zone } from '../config';
import { MinHeap } from '../core/heap';
import { Rng, rngFor } from '../core/rng';
import type { OBB } from '../core/geom';
import type { Vec2 } from '../core/vec';
import { RoadNetwork, type RoadEdge } from '../roads/network';
import { Occupancy, OccKind } from './occupancy';
import { River } from './river';
import { Terrain } from './terrain';

export interface Building {
  id: number;
  typeId: number;
  zone: Zone;
  level: number;
  /** Residents or jobs; cached from the type so totals stay incremental. */
  capacity: number;
  box: OBB;
  /** Angle of the outward normal: which way the building faces away from its road. */
  facing: number;
  /** Lowest ground height under the footprint (3D-ready). */
  baseZ: number;
  /** Finished floor level after levelling. */
  padZ: number;
  /** Owning frontage strip, or -1 while detached (e.g. just after a road split). */
  stripId: number;
  /** Distance of the building's near edge along its strip baseline. */
  along: number;
  createdTick: number;
}

export interface LotSlot {
  at: number;
  frontage: number;
  buildingId: number | null;
}

export interface LotStrip {
  id: number;
  edgeId: number;
  /** -1 = left of a->b, +1 = right. */
  side: -1 | 1;
  zone: Zone;
  /** Frontage baseline: the line the building fronts sit on. */
  a: Vec2;
  b: Vec2;
  angle: number;
  /** Unit normal pointing away from the carriageway. */
  normal: Vec2;
  length: number;
  clearStart: number;
  clearEnd: number;
  usable: number;
  maxDepth: number;
  slots: LotSlot[];
  buildings: number[];
  packedAtLevel: number;
  /** Consecutive packing passes that produced nothing; caps futile retries. */
  packAttempts: number;
  /** Set by the last packing pass: was there still developable frontage left? */
  hasRoom: boolean;
  /** Earliest tick this frontage may be built on. */
  readyAt: number;
  /** True when the strip cannot hold buildings at all (bridge deck, too short). */
  suppressed: boolean;
}

export interface RoadProposal {
  /** Virtual clock; lower runs sooner. */
  t: number;
  from: number;
  dir: number;
  length: number;
  cls: RoadClassId;
  generation: number;
  kind: 'seed' | 'continue' | 'branch' | 'spine' | 'cul';
  /** Infill: cutting into land the town already occupies, so a small, budgeted
   *  number of mature buildings may be taken for it. Outward growth never may. */
  infill?: boolean;
  attempts: number;
}

export interface Town {
  center: Vec2;
  /** Base orientation of the street lattice. */
  dominantAngle: number;
  level: number;
  radius: number;
  population: number;
  jobs: number;
  demand: Record<Zone, number>;
}

export interface WorldStats {
  buildings: number;
  demolished: number;
  built: number;
  roadLength: number;
  byZone: Record<Zone, number>;
  coverage: number;
  buildingShare: number;
  roadShare: number;
  blocks: number;
}

/** Everything the simulation mutates, and the plumbing that keeps it consistent. */
export class World {
  readonly seed: number;
  readonly size: number;
  tick = 0;

  readonly terrain: Terrain;
  readonly river: River;
  readonly occ: Occupancy;
  readonly roads: RoadNetwork;
  readonly rng: Rng;

  readonly buildings = new Map<number, Building>();
  readonly strips = new Map<number, LotStrip>();
  private nextBuildingId = 1;
  private nextStripId = 1;

  readonly proposals = new MinHeap<RoadProposal>((p) => p.t);
  /** Edges whose frontage strips still need to be built. */
  readonly pendingEdges: number[] = [];
  /** Strips queued for packing. */
  readonly pendingStrips: number[] = [];

  town: Town;
  stats: WorldStats = {
    buildings: 0,
    demolished: 0,
    built: 0,
    roadLength: 0,
    byZone: { res: 0, com: 0, ind: 0 },
    coverage: 0,
    buildingShare: 0,
    roadShare: 0,
    blocks: 0,
  };

  constructor(seed: number) {
    this.seed = seed >>> 0;
    this.size = CONFIG.world.size;
    this.rng = new Rng(this.seed);
    this.terrain = new Terrain(this.size, CONFIG.world.terrainStep, this.seed);
    this.river = new River(this.terrain, this.seed);
    this.occ = new Occupancy(this.size, CONFIG.world.hashCell);
    this.roads = new RoadNetwork(this.size, CONFIG.world.hashCell);

    this.roads.onEdgeAdded = (e) => this.onEdgeAdded(e);
    this.roads.onEdgeRemoved = (e) => this.onEdgeRemoved(e);

    this.town = this.siteTown();
  }

  // ------------------------------------------------------------ town siting

  /** Pick the town centre: flat, near the river but well clear of the water. */
  private siteTown(): Town {
    const rng = rngFor(this.seed, 'town');
    const step = 32;
    const margin = 220;
    let best: { p: Vec2; score: number } | null = null;
    for (let y = margin; y <= this.size - margin; y += step) {
      for (let x = margin; x <= this.size - margin; x += step) {
        const wd = this.river.distanceToWater(x, y);
        if (wd < 45) continue;
        const slope = this.terrain.slope(x, y);
        const flat = 1 - Math.min(1, slope / 0.16);
        // A bell around ~120 m from the water: near it, never in it.
        const nearRiver = Math.exp(-(((wd - 120) / 90) ** 2));
        const central = 1 - Math.hypot(x - this.size / 2, y - this.size / 2) / (this.size / 2);
        const score = flat * 2.0 + nearRiver * 1.1 + central * 0.9 + rng.next() * 0.35;
        if (best === null || score > best.score) best = { p: { x, y }, score };
      }
    }
    const center = best?.p ?? { x: this.size / 2, y: this.size / 2 };
    return {
      center,
      dominantAngle: rng.range(0, Math.PI / 2),
      level: 1,
      radius: CONFIG.town.startRadius,
      population: 0,
      jobs: 0,
      demand: { res: 1, com: 1, ind: 0.6 },
    };
  }

  // ------------------------------------------------------------ road hooks

  private onEdgeAdded(e: RoadEdge): void {
    this.occ.insert(
      e.isBridge ? OccKind.Bridge : OccKind.Road,
      e.id,
      this.roads.corridor(e, 0),
      CONFIG.road.occPad,
    );
    this.pendingEdges.push(e.id);
  }

  private onEdgeRemoved(e: RoadEdge): void {
    this.occ.remove(e.isBridge ? OccKind.Bridge : OccKind.Road, e.id);
    // Detach the strips but keep their buildings: a split replaces one edge with
    // two, and the buildings alongside are perfectly valid. They get re-claimed
    // when the replacement strips are built.
    for (const sid of e.strips) {
      if (sid === null) continue;
      this.detachStrip(sid);
    }
    const i = this.pendingEdges.indexOf(e.id);
    if (i >= 0) this.pendingEdges.splice(i, 1);
  }

  // ------------------------------------------------------------ strips

  createStrip(s: Omit<LotStrip, 'id'>): LotStrip {
    const strip: LotStrip = { ...s, id: this.nextStripId++ };
    this.strips.set(strip.id, strip);
    const e = this.roads.edge(strip.edgeId);
    e.strips[strip.side === -1 ? 0 : 1] = strip.id;
    return strip;
  }

  detachStrip(id: number): void {
    const s = this.strips.get(id);
    if (s === undefined) return;
    for (const bid of s.buildings) {
      const b = this.buildings.get(bid);
      if (b !== undefined) b.stripId = -1;
    }
    this.strips.delete(id);
    const qi = this.pendingStrips.indexOf(id);
    if (qi >= 0) this.pendingStrips.splice(qi, 1);
  }

  // ------------------------------------------------------------ buildings

  /** Running totals, kept incrementally: a full scan every tick is O(town). */
  population = 0;
  jobs = 0;

  addBuilding(b: Omit<Building, 'id'>): Building {
    const built: Building = { ...b, id: this.nextBuildingId++ };
    this.buildings.set(built.id, built);
    this.occ.insert(OccKind.Building, built.id, built.box, 0);
    this.stats.built++;
    this.account(built, 1);
    return built;
  }

  private account(b: Building, sign: number): void {
    const cap = b.capacity * sign;
    if (b.zone === 'res') this.population += cap;
    else this.jobs += cap;
    this.stats.byZone[b.zone] += sign;
  }

  removeBuilding(id: number): void {
    const b = this.buildings.get(id);
    if (b === undefined) return;
    this.account(b, -1);
    this.occ.remove(OccKind.Building, id);
    const s = this.strips.get(b.stripId);
    if (s !== undefined) {
      const i = s.buildings.indexOf(id);
      if (i >= 0) s.buildings.splice(i, 1);
      for (const slot of s.slots) if (slot.buildingId === id) slot.buildingId = null;
    }
    this.buildings.delete(id);
    this.stats.demolished++;
  }

  // ------------------------------------------------------------ queries

  /** Half the reserved corridor for a road class. */
  halfWidth(cls: RoadClassId): number {
    const c = ROAD_CLASSES[cls];
    return c.roadWidth / 2 + c.sidewalk;
  }

  heightAt(p: Vec2): number {
    return this.terrain.sampleAt(p);
  }

  inBounds(x: number, y: number, margin = 4): boolean {
    return x >= margin && y >= margin && x <= this.size - margin && y <= this.size - margin;
  }
}
