import { MODULE, ZONE_GAP, type Zone } from '../config';

/**
 * The fixed set of building footprints.
 *
 * Every frontage is a whole number of MODULE metres, which is what makes the
 * frontage packer an exact integer program rather than a float-tolerance
 * heuristic. Each frontage comes with a ladder of depths, because the depth a
 * lot can support is discovered gradually — a block is usually still open when
 * its first frontage is packed — and a catalog that ties depth to frontage caps
 * how much of a block can ever be used. `modelId` is the handle a future 3D
 * pass would use to look up an off-the-shelf mesh.
 */
export interface BuildingType {
  id: number;
  key: string;
  modelId: string;
  zone: Zone;
  /** Town level required before this type may be built. */
  level: number;
  /** Extent along the street. */
  frontage: number;
  /** Extent away from the street. */
  depth: number;
  /** frontage / MODULE */
  modules: number;
  /** (frontage + zone gap) / MODULE — what the packer actually spends. */
  slotModules: number;
  /** Residents or jobs. */
  capacity: number;
  /** Drives redevelopment scoring. */
  value: number;
  /** Relative likelihood when several types fit equally well. */
  weight: number;
}

interface Family {
  /** Base name; the depth is appended for the model id. */
  key: string;
  zone: Zone;
  level: number;
  frontage: number;
  /** Shallowest variant. */
  minDepth: number;
  weight: number;
}

/**
 * Depth ladder step. Fine steps matter: whatever a lot's real depth is, the
 * nearest catalog depth below it is what gets built, so the step size is a
 * direct tax on every lot in the town.
 */
const DEPTH_STEP = 2;
const MAX_MODEL_DEPTH = 26;

function ladder(minDepth: number): number[] {
  const out: number[] = [];
  for (let d = minDepth; d < MAX_MODEL_DEPTH; d += DEPTH_STEP) out.push(d);
  out.push(MAX_MODEL_DEPTH);
  return out;
}

/** Residents or jobs per square metre, by zone and level. */
const DENSITY: Record<Zone, Record<number, number>> = {
  res: { 1: 0.05, 2: 0.09, 3: 0.13, 4: 0.17, 5: 0.23 },
  com: { 1: 0.07, 2: 0.11, 3: 0.15, 4: 0.2, 5: 0.27 },
  ind: { 1: 0.05, 2: 0.06, 3: 0.07, 4: 0.09, 5: 0.1 },
};

const FAMILIES: Family[] = [
  // --- residential: terraces and houses, then apartment blocks ---
  // The 4 m annexes exist to fill the awkward leftovers a street grid always
  // produces — the sliver beside a corner, the stub at the end of a run. Without
  // something small enough to fit them they stay bare ground forever.
  { key: 'res_annex', zone: 'res', level: 1, frontage: 4, minDepth: 6, weight: 0.5 },
  { key: 'res_row', zone: 'res', level: 1, frontage: 6, minDepth: 7, weight: 0.9 },
  { key: 'res_house', zone: 'res', level: 1, frontage: 8, minDepth: 10, weight: 1.4 },
  { key: 'res_villa', zone: 'res', level: 1, frontage: 10, minDepth: 11, weight: 1.2 },
  { key: 'res_terrace', zone: 'res', level: 2, frontage: 12, minDepth: 12, weight: 1.1 },
  { key: 'res_apt', zone: 'res', level: 2, frontage: 16, minDepth: 14, weight: 1.0 },
  { key: 'res_block', zone: 'res', level: 3, frontage: 20, minDepth: 16, weight: 0.9 },
  { key: 'res_court', zone: 'res', level: 4, frontage: 24, minDepth: 18, weight: 0.7 },
  { key: 'res_tower', zone: 'res', level: 5, frontage: 28, minDepth: 20, weight: 0.5 },

  // --- commercial: terraced (zero gap), so the core reads as a solid wall ---
  { key: 'com_stall', zone: 'com', level: 1, frontage: 4, minDepth: 6, weight: 0.5 },
  { key: 'com_kiosk', zone: 'com', level: 1, frontage: 6, minDepth: 8, weight: 0.9 },
  { key: 'com_shop', zone: 'com', level: 1, frontage: 8, minDepth: 11, weight: 1.3 },
  { key: 'com_store', zone: 'com', level: 1, frontage: 10, minDepth: 12, weight: 1.1 },
  { key: 'com_hall', zone: 'com', level: 2, frontage: 12, minDepth: 13, weight: 1.1 },
  { key: 'com_block', zone: 'com', level: 2, frontage: 16, minDepth: 15, weight: 1.0 },
  { key: 'com_office', zone: 'com', level: 3, frontage: 20, minDepth: 17, weight: 0.9 },
  { key: 'com_mall', zone: 'com', level: 4, frontage: 26, minDepth: 19, weight: 0.7 },
  { key: 'com_tower', zone: 'com', level: 5, frontage: 32, minDepth: 22, weight: 0.5 },

  // --- industrial: sparse, deep, generous spacing ---
  { key: 'ind_workshop', zone: 'ind', level: 1, frontage: 10, minDepth: 14, weight: 1.2 },
  { key: 'ind_shed', zone: 'ind', level: 1, frontage: 16, minDepth: 16, weight: 1.0 },
  { key: 'ind_factory', zone: 'ind', level: 3, frontage: 24, minDepth: 18, weight: 0.8 },
  { key: 'ind_plant', zone: 'ind', level: 4, frontage: 32, minDepth: 20, weight: 0.6 },
];

function build(): BuildingType[] {
  const out: BuildingType[] = [];
  for (const f of FAMILIES) {
    if (f.frontage % MODULE !== 0) throw new Error(`${f.key}: frontage must be a multiple of ${MODULE}`);
    const gap = ZONE_GAP[f.zone];
    if (gap % MODULE !== 0) throw new Error(`${f.zone}: gap must be a multiple of ${MODULE}`);
    for (const depth of ladder(f.minDepth)) {
      const capacity = Math.max(1, Math.round(f.frontage * depth * DENSITY[f.zone][f.level]));
      out.push({
        id: out.length,
        key: `${f.key}_d${depth}`,
        modelId: `${f.key}_d${depth}`,
        zone: f.zone,
        level: f.level,
        frontage: f.frontage,
        depth,
        modules: f.frontage / MODULE,
        slotModules: (f.frontage + gap) / MODULE,
        capacity,
        // Value grows faster than footprint so densification is always attractive.
        value: capacity * (1 + f.level * 0.35),
        weight: f.weight,
      });
    }
  }
  return out;
}

export const CATALOG: readonly BuildingType[] = build();

const byId = new Map(CATALOG.map((t) => [t.id, t]));
export function typeById(id: number): BuildingType {
  const t = byId.get(id);
  if (t === undefined) throw new Error(`unknown building type ${id}`);
  return t;
}

const zoneLevelCache = new Map<string, BuildingType[]>();

/** Types of a zone unlocked at or below `maxLevel`. */
export function typesFor(zone: Zone, maxLevel: number): BuildingType[] {
  const k = `${zone}:${maxLevel}`;
  let list = zoneLevelCache.get(k);
  if (list === undefined) {
    list = CATALOG.filter((t) => t.zone === zone && t.level <= maxLevel);
    zoneLevelCache.set(k, list);
  }
  return list;
}

const bestCache = new Map<string, BuildingType[]>();

/**
 * The best type at each distinct slot width, given a zone, a town level and a
 * depth budget. The packer only ever wants one candidate per width, so
 * collapsing the catalog first keeps its dynamic program small no matter how
 * many depth variants exist.
 */
export function bestByWidth(zone: Zone, maxLevel: number, maxDepth: number): BuildingType[] {
  const k = `${zone}:${maxLevel}:${Math.floor(maxDepth)}`;
  let list = bestCache.get(k);
  if (list === undefined) {
    const best = new Map<number, BuildingType>();
    for (const t of typesFor(zone, maxLevel)) {
      if (t.depth > maxDepth) continue;
      const cur = best.get(t.slotModules);
      // Deeper wins outright: depth is where a town's unused land sits.
      if (cur === undefined || t.depth > cur.depth || (t.depth === cur.depth && t.value > cur.value)) {
        best.set(t.slotModules, t);
      }
    }
    list = [...best.values()].sort((a, b) => a.slotModules - b.slotModules);
    bestCache.set(k, list);
  }
  return list;
}

/**
 * Same zone and frontage, shallower, sorted by decreasing depth. When a
 * placement fails because the lot is too shallow, retrying down this list keeps
 * the street wall unbroken instead of leaving a hole.
 */
export function sameFrontageShallower(t: BuildingType, maxLevel: number): BuildingType[] {
  return CATALOG.filter(
    (o) => o.zone === t.zone && o.modules === t.modules && o.level <= maxLevel && o.depth < t.depth,
  ).sort((a, b) => b.depth - a.depth);
}

/**
 * Same zone and frontage, deeper, sorted by decreasing depth. A block is
 * usually only half developed when its first frontage is packed, so the depth a
 * lot could have grows after the building on it goes up.
 */
export function sameFrontageDeeper(t: BuildingType, maxLevel: number): BuildingType[] {
  return CATALOG.filter(
    (o) => o.zone === t.zone && o.modules === t.modules && o.level <= maxLevel && o.depth > t.depth,
  ).sort((a, b) => b.depth - a.depth);
}

/** Shallowest footprint in a zone — a strip thinner than this can never build. */
export function minDepthFor(zone: Zone, maxLevel: number): number {
  const list = typesFor(zone, maxLevel);
  return list.length === 0 ? Infinity : Math.min(...list.map((t) => t.depth));
}

export const MIN_DEPTH = Math.min(...CATALOG.map((t) => t.depth));
