import { CONFIG, ZONE_GAP, type Zone } from '../config';
import { rngFor, type Rng } from '../core/rng';
import { obbCorners, type OBB } from '../core/geom';
import { lineAngleDiff, type Vec2 } from '../core/vec';
import { OccKind, OccMask, type Occupant } from '../world/occupancy';
import type { Building, LotStrip, World } from '../world/world';
import { MIN_DEPTH, minDepthFor, sameFrontageShallower, type BuildingType } from './catalog';
import { buildStrip, frontagePoint, probeDepth } from './frontage';
import { ZONES } from './zoning';
import { packFrontage } from './packing';

const BUILDING_CLEARANCE = 0;

/**
 * The single authority on whether a footprint may exist.
 *
 * Terrain and water are continuous fields and reject directly; everything else
 * is nominated by the broad phase and then decided by an exact box test. A
 * building may share an edge with its neighbour (clearance 0) but must keep a
 * small margin from any carriageway.
 */
export function validatePlacement(world: World, box: OBB, ignore?: (o: Occupant) => boolean): boolean {
  const corners = obbCorners(box);
  for (const c of corners) {
    if (!world.inBounds(c.x, c.y, 6)) return false;
    if (world.river.distanceToWater(c.x, c.y) < CONFIG.river.bankClearance) return false;
  }
  if (world.river.distanceToWater(box.cx, box.cy) < CONFIG.river.bankClearance) return false;
  if (world.terrain.slope(box.cx, box.cy) > CONFIG.terrain.maxBuildSlope) return false;
  if (!world.terrain.canLevel(box, CONFIG.terrain.maxPadCut)) return false;

  const hit = world.occ.collides(
    box,
    OccMask.All,
    (o) => (o.kind === OccKind.Building ? BUILDING_CLEARANCE : CONFIG.road.buildingClearance),
    ignore,
  );
  return hit === null;
}

/** The footprint a building of `type` would occupy at `along` on this strip. */
export function slotBox(strip: LotStrip, along: number, type: BuildingType): OBB {
  const front = frontagePoint(strip, along + type.frontage / 2);
  return {
    cx: front.x + strip.normal.x * (type.depth / 2),
    cy: front.y + strip.normal.y * (type.depth / 2),
    hw: type.frontage / 2,
    hh: type.depth / 2,
    rot: strip.angle,
  };
}

export function placeBuilding(world: World, strip: LotStrip, along: number, type: BuildingType): Building {
  const box = slotBox(strip, along, type);
  const corners = obbCorners(box);
  let baseZ = Infinity;
  for (const c of corners) baseZ = Math.min(baseZ, world.terrain.sampleAt(c));
  const padZ = world.terrain.padHeight(box);
  world.terrain.level(box, padZ, 4);

  const b = world.addBuilding({
    typeId: type.id,
    capacity: type.capacity,
    facing: Math.atan2(strip.normal.y, strip.normal.x),
    zone: type.zone,
    level: type.level,
    box,
    baseZ,
    padZ,
    stripId: strip.id,
    along,
    createdTick: world.tick,
  });
  strip.buildings.push(b.id);
  return b;
}

/**
 * Try to raise `type` at `along`. If the lot turns out to be too shallow, retry
 * with a shallower type of the *same* frontage so the street wall stays
 * unbroken rather than acquiring a hole.
 */
export function tryPlaceAt(world: World, strip: LotStrip, along: number, type: BuildingType): Building | null {
  if (validatePlacement(world, slotBox(strip, along, type))) {
    return placeBuilding(world, strip, along, type);
  }
  for (const alt of sameFrontageShallower(type, world.town.level)) {
    if (validatePlacement(world, slotBox(strip, along, alt))) {
      return placeBuilding(world, strip, along, alt);
    }
  }
  return null;
}

// ---------------------------------------------------------------- strips

/**
 * Create or recreate the strip for one side of an edge, re-claiming any
 * buildings that already stand along it. Re-claiming is what keeps a road split
 * or a road widening from orphaning a whole street's worth of buildings.
 */
export function refreshStrip(world: World, edgeId: number, side: -1 | 1): LotStrip | null {
  const data = buildStrip(world, edgeId, side);
  if (data === null) return null;
  const strip = world.createStrip(data);
  claimExisting(world, strip);
  return strip;
}

function claimExisting(world: World, strip: LotStrip): void {
  const depth = Math.max(strip.maxDepth, CONFIG.lot.maxDepth);
  const probe: OBB = {
    cx: (strip.a.x + strip.b.x) / 2 + strip.normal.x * (depth / 2),
    cy: (strip.a.y + strip.b.y) / 2 + strip.normal.y * (depth / 2),
    hw: strip.length / 2 + 2,
    hh: depth / 2,
    rot: strip.angle,
  };
  const cands = world.occ.query(probe, 0, OccMask.Building);
  const claimed: Building[] = [];
  for (const c of cands) {
    const b = world.buildings.get(c.id);
    if (b === undefined) continue;
    if (b.stripId !== -1 && world.strips.has(b.stripId)) continue;
    // Must face this strip: parallel to it, pointing the same way out of the
    // street, and with its front edge on the baseline. Without the facing test a
    // collinear edge across the block can claim a building that fronts the other
    // way, and everything derived from its frontage is then back to front.
    if (lineAngleDiff(b.box.rot, strip.angle) > 0.06) continue;
    if (Math.cos(b.facing) * strip.normal.x + Math.sin(b.facing) * strip.normal.y < 0.995) continue;
    const dx = b.box.cx - strip.a.x;
    const dy = b.box.cy - strip.a.y;
    const along = dx * Math.cos(strip.angle) + dy * Math.sin(strip.angle);
    const off = dx * strip.normal.x + dy * strip.normal.y;
    if (Math.abs(off - b.box.hh) > 1.0) continue;
    const start = along - b.box.hw;
    if (start < -2 || start + b.box.hw * 2 > strip.length + 2) continue;
    b.stripId = strip.id;
    b.along = start;
    claimed.push(b);
  }
  claimed.sort((p, q) => p.along - q.along);
  strip.buildings = claimed.map((b) => b.id);
  strip.slots = claimed.map((b) => ({ at: b.along, frontage: b.box.hw * 2, buildingId: b.id }));
}

/**
 * The runs of frontage that are genuinely available right now, together with the
 * depth each run can support.
 *
 * This probes the world rather than reading the strip's own slot list. At a
 * junction, the buildings on the crossing street reach around the corner into
 * this strip's nominal frontage — a clearance derived only from carriageway
 * widths cannot see that, and packing against it produces slots that fail
 * validation and leave permanent holes. Asking the collision index directly
 * makes the two streets share the corner: whichever packs first takes it.
 */
export interface FreeRun {
  start: number;
  end: number;
  /** Best depth anywhere on the run. */
  depth: number;
  /** Depth sampled every `sampleStep` metres from `start`. */
  depths: number[];
  sampleStep: number;
}

export function freeIntervals(world: World, strip: LotStrip): FreeRun[] {
  const gap = ZONE_GAP[strip.zone];
  const from = strip.clearStart;
  const to = strip.length - strip.clearEnd;
  // One metre: the scan's step size is the width of the sliver left beside every
  // corner building, and there is one of those at every junction in the town.
  const step = 1;
  const trial = Math.max(CONFIG.lot.minDepth, MIN_DEPTH);

  const out: FreeRun[] = [];
  let runStart = -1;
  let runDepth = 0;
  let samples: number[] = [];
  const close = (end: number): void => {
    if (runStart < 0) return;
    if (end - runStart >= CONFIG.lot.minUsable) {
      out.push({
        start: runStart,
        end,
        depth: Math.min(runDepth, CONFIG.lot.maxDepth),
        depths: samples,
        sampleStep: step,
      });
    }
    runStart = -1;
    runDepth = 0;
    samples = [];
  };

  const blockedAt = (t: number, halfWidth: number): boolean => {
    const front = frontagePoint(strip, t);
    const probe: OBB = {
      cx: front.x + strip.normal.x * (trial / 2),
      cy: front.y + strip.normal.y * (trial / 2),
      hw: halfWidth,
      hh: trial / 2,
      rot: strip.angle,
    };
    return (
      world.occ.collides(
        probe,
        OccMask.All,
        (o) => (o.kind === OccKind.Building ? gap / 2 : CONFIG.road.buildingClearance),
      ) !== null
    );
  };

  /**
   * Walk back from a free station to where the obstruction actually ends.
   *
   * The scan grid decides how close a building may sit to its neighbour around a
   * corner, and there is a corner at every junction in the town — so rounding to
   * the grid leaves a dead ribbon the length of every corner building. Bisecting
   * to a decimetre costs a handful of probes and recovers all of it.
   */
  const refine = (free: number, blocked: number): number => {
    let lo = blocked;
    let hi = free;
    for (let i = 0; i < 5 && Math.abs(hi - lo) > 0.1; i++) {
      const mid = (lo + hi) / 2;
      if (blockedAt(mid, 0.05)) lo = mid;
      else hi = mid;
    }
    return hi;
  };

  for (let t = from; t <= to; t += step) {
    const front = frontagePoint(strip, t);
    const blocked = blockedAt(t, step);
    if (blocked) {
      close(runStart < 0 ? t : refine(t - step, t));
    } else {
      if (runStart < 0) runStart = t === from ? from : refine(t, t - step);
      // The run's headline depth is its best, not its worst: a single shallow
      // metre used to cap an entire street of lots at the depth of its thinnest
      // point. Each building measures the ground under itself instead, reading
      // the profile recorded here rather than probing all over again.
      const d = Math.min(probeDepth(world, front, strip.normal), CONFIG.lot.maxDepth);
      samples.push(d);
      if (d > runDepth) runDepth = d;
    }
  }
  close(to);
  return out.filter((r) => r.depth >= trial);
}

/**
 * Depth available to a building of `width` starting at `at`, read from the depth
 * profile the free-run scan already measured.
 */
function depthAt(run: FreeRun, at: number, width: number): number {
  const i0 = Math.max(0, Math.floor((at - run.start) / run.sampleStep));
  const i1 = Math.min(run.depths.length - 1, Math.ceil((at + width - run.start) / run.sampleStep));
  let worst = Infinity;
  for (let i = i0; i <= i1; i++) {
    const d = run.depths[i];
    if (d !== undefined && d < worst) worst = d;
  }
  return worst === Infinity ? 0 : worst;
}

/** The strip's own land use first, then any other whose catalog fits the depth. */
function zonesForRun(strip: LotStrip, depth: number, level: number): Zone[] {
  const out: Zone[] = [];
  if (minDepthFor(strip.zone, level) <= depth) out.push(strip.zone);
  for (const z of ZONES) {
    if (z !== strip.zone && minDepthFor(z, level) <= depth) out.push(z);
  }
  return out;
}

/**
 * Fill every free run on a strip. Returns how many buildings went up; `budget`
 * caps the work so the town grows at a visible pace rather than snapping into
 * existence.
 *
 * The packer plans with the exact DP but places greedily and *re-plans the
 * remainder whenever a placement fails*. A single up-front plan cannot know
 * about the neighbouring street's corner building or the shallow patch behind
 * one particular lot, and skipping the failed slot would leave a permanent hole
 * where the packer had already committed the space.
 */
export function packStrip(world: World, stripId: number, budget = Infinity): number {
  const strip = world.strips.get(stripId);
  if (strip === undefined || strip.suppressed) return 0;
  const rng: Rng = rngFor(world.seed, 'strip', strip.edgeId, strip.side, world.town.level, world.tick);
  const gap = ZONE_GAP[strip.zone];
  let built = 0;

  const runs = freeIntervals(world, strip);
  strip.hasRoom = runs.length > 0;
  for (const run of runs) {
    if (built >= budget) break;
    const zones = zonesForRun(strip, run.depth, world.town.level);
    if (zones.length === 0) continue;
    let cursor = run.start;
    let guard = 0;
    while (cursor < run.end - CONFIG.lot.minFrontage && built < budget && guard++ < 160) {
      const remaining = run.end - cursor;
      // Measure the ground right here, over a window the size of a typical lot.
      const localDepth = depthAt(run, cursor, Math.min(remaining, 10));
      if (localDepth < CONFIG.lot.minDepth) {
        cursor += 1;
        continue;
      }
      let placed = false;
      for (const zone of zones) {
        const slots = packFrontage(remaining, localDepth, zone, world.town.level, rng);
        if (slots.length === 0) continue;
        const s = slots[0];
        const along = cursor + s.at;
        const b = tryPlaceAt(world, strip, along, s.type);
        if (b !== null) {
          strip.slots.push({ at: along, frontage: s.type.frontage, buildingId: b.id });
          built++;
          cursor = along + s.type.frontage + gap;
          placed = true;
          break;
        }
      }
      // Nothing fitted here: shuffle along rather than abandoning the rest of
      // the run. Frontages sit on the module grid but positions need not, so
      // step by a metre and give the next offset a chance.
      if (!placed) cursor += 1;
    }
  }
  strip.slots.sort((p, q) => p.at - q.at);
  strip.packedAtLevel = world.town.level;
  // Only re-scan when something was actually built; otherwise the runs we just
  // measured are still current, and scanning a frontage is not cheap.
  if (built > 0) strip.hasRoom = freeIntervals(world, strip).length > 0;
  return built;
}

export function demolish(world: World, id: number): void {
  const b = world.buildings.get(id);
  if (b === undefined) return;
  const stripId = b.stripId;
  world.removeBuilding(id);
  const s = world.strips.get(stripId);
  if (s !== undefined) {
    s.packedAtLevel = -1;
    s.packAttempts = 0;
  }
}

/** Centre of a building's street-facing edge — used for the road-access check. */
export function frontCenter(b: Building): Vec2 {
  return {
    x: b.box.cx - Math.cos(b.facing) * b.box.hh,
    y: b.box.cy - Math.sin(b.facing) * b.box.hh,
  };
}
