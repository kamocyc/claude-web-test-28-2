import { CONFIG, MODULE, ROAD_CLASSES, corridorHalfWidth } from '../config';
import { rngFor } from '../core/rng';
import { obbExpand, obbFromSegment, obbOverlap, type OBB } from '../core/geom';
import { typesFor, typeById, sameFrontageDeeper, type BuildingType } from '../buildings/catalog';
import { demolish, placeBuilding, slotBox, validatePlacement } from '../buildings/place';
import { OccKind, OccMask, type Occupant } from '../world/occupancy';
import type { LotStrip, World } from '../world/world';

interface RunCandidate {
  stripId: number;
  /** Indices into strip.slots. */
  from: number;
  to: number;
  at: number;
  span: number;
  type: BuildingType;
  score: number;
}

/**
 * Replace a run of adjacent buildings with one larger, higher-level building.
 *
 * The run must be consumed almost exactly (`span - frontage < MODULE`). Without
 * that guard every redevelopment shaves a few metres off the street wall and the
 * town slowly goes moth-eaten — the opposite of what redevelopment is for.
 */
function findRuns(world: World, budget: number): RunCandidate[] {
  const out: RunCandidate[] = [];
  const t = world.town;
  const coreR = t.radius * CONFIG.redevelop.coreFraction;
  // Scanning every strip is O(town) per pass, and only a handful of candidates
  // are used; sample instead.
  for (const strip of sampleStrips(world, 'runs', CONFIG.redevelop.scanStrips)) {
    if (strip.buildings.length === 0) continue;
    const mid = { x: (strip.a.x + strip.b.x) / 2, y: (strip.a.y + strip.b.y) / 2 };
    const distToCore = Math.hypot(mid.x - t.center.x, mid.y - t.center.y);
    // Redevelopment pressure is highest in the middle of town.
    const pressure = Math.max(0, 1 - distToCore / Math.max(coreR * 2.4, 1));
    if (pressure <= 0.02) continue;

    const filled = strip.slots.filter((s) => s.buildingId !== null);
    if (filled.length === 0) continue;
    const candidates = typesFor(strip.zone, t.level).filter((x) => x.depth <= strip.maxDepth);
    if (candidates.length === 0) continue;

    for (let i = 0; i < filled.length; i++) {
      let maxLevel = 0;
      let oldValue = 0;
      let youngest = 0;
      for (let j = i; j < Math.min(i + CONFIG.redevelop.maxRunLength, filled.length); j++) {
        const b = world.buildings.get(filled[j].buildingId as number);
        if (b === undefined) break;
        // Contiguity: a run may not jump over a gap wider than a building.
        if (j > i) {
          const prev = filled[j - 1];
          if (filled[j].at - (prev.at + prev.frontage) > MODULE * 2) break;
        }
        maxLevel = Math.max(maxLevel, b.level);
        oldValue += typeById(b.typeId).value;
        youngest = Math.max(youngest, b.createdTick);
        if (world.tick - youngest < CONFIG.sim.minBuildingAge) continue;

        const at = filled[i].at;
        const span = filled[j].at + filled[j].frontage - at;
        for (const type of candidates) {
          if (type.level <= maxLevel) continue;
          if (type.frontage > span) continue;
          if (span - type.frontage >= MODULE) continue;
          const gain = type.value - oldValue;
          if (gain <= 0) continue;
          const cost = 1 + (j - i) * 1.4;
          const score = (gain / cost) * t.demand[strip.zone] * pressure;
          if (score < CONFIG.redevelop.minScore) continue;
          out.push({ stripId: strip.id, from: i, to: j, at, span, type, score });
        }
      }
    }
  }

  out.sort((a, b) => b.score - a.score);
  // Keep only non-overlapping runs.
  const taken = new Map<number, { from: number; to: number }[]>();
  const picked: RunCandidate[] = [];
  for (const c of out) {
    if (picked.length >= budget) break;
    const list = taken.get(c.stripId) ?? [];
    if (list.some((r) => c.from <= r.to && c.to >= r.from)) continue;
    list.push({ from: c.from, to: c.to });
    taken.set(c.stripId, list);
    picked.push(c);
  }
  return picked;
}

function applyRun(world: World, c: RunCandidate): boolean {
  const strip = world.strips.get(c.stripId);
  if (strip === undefined) return false;
  const filled = strip.slots.filter((s) => s.buildingId !== null);
  if (c.to >= filled.length) return false;
  const victims: number[] = [];
  for (let j = c.from; j <= c.to; j++) {
    const id = filled[j].buildingId;
    if (id === null) return false;
    if (!world.buildings.has(id)) return false;
    victims.push(id);
  }

  // Centre the replacement on the run so the street wall does not shift.
  const at = c.at + (c.span - c.type.frontage) / 2;
  const box = slotBox(strip, at, c.type);
  const victimSet = new Set(victims);
  // Validate before destroying anything: a failed redevelopment that has already
  // demolished its victims leaves a permanent hole.
  if (!validatePlacement(world, box, (o) => o.kind === OccKind.Building && victimSet.has(o.id))) {
    return false;
  }

  for (const id of victims) demolish(world, id);
  const b = placeBuilding(world, strip, at, c.type);
  strip.slots = strip.slots.filter((s) => s.buildingId !== null || s.at < c.at || s.at > c.at + c.span);
  strip.slots.push({ at, frontage: c.type.frontage, buildingId: b.id });
  strip.slots.sort((p, q) => p.at - q.at);
  return true;
}

/**
 * Widen a busy street. This is the most visible form of redevelopment: the
 * carriageway grows, whatever stood in the way comes down, and the frontage is
 * rebuilt and repacked around the new road.
 */
function maybeUpgradeRoad(world: World, edgeId: number): boolean {
  const roads = world.roads;
  const e = roads.edges.get(edgeId);
  if (e === undefined || e.isBridge) return false;
  const next = ROAD_CLASSES[e.cls].promotesTo;
  if (next === null) return false;
  // A lane may legitimately be steeper than a street is ever allowed to be, so
  // promotion has to re-check the grade against the class it is promoting to.
  const na = roads.node(e.a);
  const nb = roads.node(e.b);
  const grade = e.length < 1e-6 ? 0 : Math.abs(nb.z - na.z) / e.length;
  if (grade > ROAD_CLASSES[next].maxGrade * CONFIG.terrain.gradeSlack) return false;

  let load = roads.node(e.a).edges.length + roads.node(e.b).edges.length;
  for (const sid of e.strips) {
    const s = sid === null ? undefined : world.strips.get(sid);
    if (s === undefined) continue;
    for (const bid of s.buildings) {
      const b = world.buildings.get(bid);
      if (b !== undefined) load += b.level * 2;
    }
  }
  if (load < CONFIG.redevelop.upgradeThreshold[e.cls]) return false;

  const wider: OBB = obbFromSegment(roads.pos(e.a), roads.pos(e.b), corridorHalfWidth(next));
  const swept = obbExpand(wider, CONFIG.road.buildingClearance);
  const victims: number[] = [];
  for (const o of world.occ.query(wider, CONFIG.road.buildingClearance, OccMask.Building)) {
    if (obbOverlap(swept, o.box)) victims.push(o.id);
  }
  if (victims.length > CONFIG.redevelop.maxUpgradeVictims) return false;

  world.occ.remove(OccKind.Road, e.id);
  e.cls = next;
  roads.refreshEdge(e.id);
  world.occ.insert(OccKind.Road, e.id, roads.corridor(e, 0), CONFIG.road.occPad);
  for (const id of victims) demolish(world, id);

  // The frontage baseline moved outward, so the strips must be rebuilt.
  for (const sid of e.strips) {
    if (sid !== null) world.detachStrip(sid);
  }
  e.strips = [null, null];
  world.pendingEdges.push(e.id);
  return true;
}

/**
 * Rebuild shallow buildings deeper.
 *
 * When a frontage is first packed, the block behind it is usually still open,
 * so the lot has to leave room for the frontage on the far side and the
 * building only takes half the depth. Once the block has settled, the land
 * actually available is known — and it is the single largest pool of unused
 * land in the town. Frontage is unchanged, so the street wall is undisturbed.
 */
function deepenBuildings(world: World, budget: number): number {
  let done = 0;
  for (const strip of sampleStrips(world, 'deepen', CONFIG.redevelop.scanStrips)) {
    if (done >= budget) break;
    for (const id of strip.buildings.slice()) {
      if (done >= budget) break;
      const b = world.buildings.get(id);
      if (b === undefined) continue;
      if (world.tick - b.createdTick < CONFIG.sim.minBuildingAge) continue;
      const type = typeById(b.typeId);
      const deeper = sameFrontageDeeper(type, world.town.level);
      if (deeper.length === 0) continue;
      const ignore = (o: Occupant): boolean => o.kind === OccKind.Building && o.id === id;
      for (const alt of deeper.slice(0, 4)) {
        const box = slotBox(strip, b.along, alt);
        if (!validatePlacement(world, box, ignore)) continue;
        const along = b.along;
        demolish(world, id);
        const made = placeBuilding(world, strip, along, alt);
        strip.slots.push({ at: along, frontage: alt.frontage, buildingId: made.id });
        strip.slots.sort((p, q) => p.at - q.at);
        done++;
        break;
      }
    }
  }
  return done;
}

/** A bounded random sample of strips, drawn deterministically. */
function sampleStrips(world: World, kind: string, count: number): LotStrip[] {
  const ids = [...world.strips.keys()];
  if (ids.length <= count) {
    return ids.map((id) => world.strips.get(id) as LotStrip);
  }
  const rng = rngFor(world.seed, kind, world.tick);
  const out: LotStrip[] = [];
  const seen = new Set<number>();
  for (let i = 0; i < count * 2 && out.length < count; i++) {
    const k = rng.int(0, ids.length - 1);
    if (seen.has(k)) continue;
    seen.add(k);
    const s = world.strips.get(ids[k]);
    if (s !== undefined) out.push(s);
  }
  return out;
}

/** One redevelopment pass: some buildings grow, occasionally a street widens. */
export function runRedevelopment(world: World): void {
  if (world.town.level < 2) return;
  const rng = rngFor(world.seed, 'redevelop', world.tick);

  if (rng.bool(CONFIG.redevelop.roadUpgradeChance)) {
    const ids = [...world.roads.edges.keys()];
    if (ids.length > 0) {
      for (let k = 0; k < 8; k++) {
        if (maybeUpgradeRoad(world, ids[rng.int(0, ids.length - 1)])) break;
      }
    }
  }

  for (const c of findRuns(world, CONFIG.sim.redevelopBudget)) {
    applyRun(world, c);
  }
}

/** Deepening runs on its own, faster cadence: it is pure gain, never churn. */
export function runDeepening(world: World): void {
  deepenBuildings(world, CONFIG.sim.deepenBudget);
}
