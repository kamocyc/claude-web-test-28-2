import { MODULE, ZONE_GAP, type Zone } from '../config';

/**
 * The fixed set of building footprints. Every frontage is a whole number of
 * MODULE metres, which is what makes the frontage packer an exact integer
 * program rather than a float-tolerance heuristic. `modelId` is the handle a
 * future 3D pass would use to look up an off-the-shelf mesh.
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

interface Spec {
  key: string;
  zone: Zone;
  level: number;
  frontage: number;
  depth: number;
  capacity: number;
  weight: number;
}

const SPECS: Spec[] = [
  // --- residential: detached, then terraces, then apartment blocks ---
  { key: 'res_row_s', zone: 'res', level: 1, frontage: 6, depth: 11, capacity: 5, weight: 0.9 },
  { key: 'res_house_s', zone: 'res', level: 1, frontage: 8, depth: 12, capacity: 6, weight: 1.4 },
  { key: 'res_house_m', zone: 'res', level: 1, frontage: 10, depth: 14, capacity: 9, weight: 1.2 },
  { key: 'res_terrace', zone: 'res', level: 2, frontage: 12, depth: 16, capacity: 16, weight: 1.1 },
  { key: 'res_apt_s', zone: 'res', level: 2, frontage: 16, depth: 18, capacity: 30, weight: 1.0 },
  { key: 'res_apt_m', zone: 'res', level: 3, frontage: 20, depth: 20, capacity: 52, weight: 0.9 },
  { key: 'res_apt_l', zone: 'res', level: 4, frontage: 24, depth: 22, capacity: 84, weight: 0.7 },
  { key: 'res_tower', zone: 'res', level: 5, frontage: 28, depth: 24, capacity: 150, weight: 0.5 },

  // --- commercial: terraced (zero gap), so the core reads as a solid wall ---
  { key: 'com_kiosk', zone: 'com', level: 1, frontage: 6, depth: 12, capacity: 5, weight: 0.9 },
  { key: 'com_shop_s', zone: 'com', level: 1, frontage: 8, depth: 14, capacity: 8, weight: 1.3 },
  { key: 'com_shop_m', zone: 'com', level: 1, frontage: 10, depth: 16, capacity: 12, weight: 1.1 },
  { key: 'com_store', zone: 'com', level: 2, frontage: 12, depth: 18, capacity: 22, weight: 1.1 },
  { key: 'com_block_s', zone: 'com', level: 2, frontage: 16, depth: 20, capacity: 36, weight: 1.0 },
  { key: 'com_block_m', zone: 'com', level: 3, frontage: 20, depth: 22, capacity: 60, weight: 0.9 },
  { key: 'com_block_l', zone: 'com', level: 4, frontage: 26, depth: 24, capacity: 100, weight: 0.7 },
  { key: 'com_tower', zone: 'com', level: 5, frontage: 32, depth: 28, capacity: 185, weight: 0.5 },

  // --- industrial: sparse, deep, generous spacing ---
  { key: 'ind_workshop', zone: 'ind', level: 1, frontage: 10, depth: 16, capacity: 9, weight: 1.2 },
  { key: 'ind_shed', zone: 'ind', level: 1, frontage: 16, depth: 20, capacity: 20, weight: 1.0 },
  { key: 'ind_factory', zone: 'ind', level: 3, frontage: 24, depth: 24, capacity: 45, weight: 0.8 },
  { key: 'ind_plant', zone: 'ind', level: 4, frontage: 32, depth: 30, capacity: 82, weight: 0.6 },
];

function build(): BuildingType[] {
  return SPECS.map((s, i) => {
    if (s.frontage % MODULE !== 0) throw new Error(`${s.key}: frontage must be a multiple of ${MODULE}`);
    const gap = ZONE_GAP[s.zone];
    return {
      id: i,
      key: s.key,
      modelId: s.key,
      zone: s.zone,
      level: s.level,
      frontage: s.frontage,
      depth: s.depth,
      modules: s.frontage / MODULE,
      slotModules: (s.frontage + gap) / MODULE,
      capacity: s.capacity,
      // Value grows faster than footprint so densification is always attractive.
      value: s.capacity * (1 + s.level * 0.35),
      weight: s.weight,
    };
  });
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

/**
 * Same zone and frontage, sorted by decreasing depth. When a placement fails
 * because the lot is too shallow, retrying down this list keeps the street wall
 * unbroken instead of leaving a hole.
 */
export function sameFrontageShallower(t: BuildingType, maxLevel: number): BuildingType[] {
  return CATALOG.filter(
    (o) => o.zone === t.zone && o.modules === t.modules && o.level <= maxLevel && o.depth < t.depth,
  ).sort((a, b) => b.depth - a.depth);
}

/** Shallowest footprint in a zone — a strip thinner than this can never build. */
export function minDepthFor(zone: Zone, maxLevel: number): number {
  const list = typesFor(zone, maxLevel);
  return list.length === 0 ? Infinity : Math.min(...list.map((t) => t.depth));
}

export const MIN_DEPTH = Math.min(...CATALOG.map((t) => t.depth));