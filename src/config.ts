/** Every tunable number in one place. Distances are metres, angles radians. */

const deg = (d: number): number => (d * Math.PI) / 180;

export type RoadClassId = 'lane' | 'street' | 'avenue';
export type Zone = 'res' | 'com' | 'ind';

/**
 * Building frontages are always a whole number of these. That turns
 * "pack a street frontage with no gaps" from a heuristic into an exact integer
 * dynamic program with a provable bound on the leftover.
 */
export const MODULE = 2;

export interface RoadClass {
  id: RoadClassId;
  /** Carriageway width. */
  roadWidth: number;
  /** Pavement per side. */
  sidewalk: number;
  maxGrade: number;
  minSegLength: number;
  nominalSegLength: number;
  /** 0 means this class never bridges. */
  maxBridgeSpan: number;
  cornerRadius: number;
  promotesTo: RoadClassId | null;
  demotesTo: RoadClassId | null;
}

export const ROAD_CLASSES: Record<RoadClassId, RoadClass> = {
  avenue: {
    id: 'avenue',
    roadWidth: 14,
    sidewalk: 3,
    maxGrade: 0.085,
    minSegLength: 34,
    nominalSegLength: 112,
    maxBridgeSpan: 140,
    cornerRadius: 3,
    promotesTo: null,
    demotesTo: 'street',
  },
  street: {
    id: 'street',
    roadWidth: 8,
    sidewalk: 2,
    maxGrade: 0.12,
    minSegLength: 28,
    nominalSegLength: 90,
    maxBridgeSpan: 90,
    cornerRadius: 1.5,
    promotesTo: 'avenue',
    demotesTo: 'lane',
  },
  lane: {
    id: 'lane',
    roadWidth: 5,
    sidewalk: 1.25,
    maxGrade: 0.16,
    minSegLength: 20,
    nominalSegLength: 58,
    maxBridgeSpan: 0,
    cornerRadius: 1,
    promotesTo: 'street',
    demotesTo: null,
  },
};

/** Half the total reserved corridor (carriageway + both pavements). */
export function corridorHalfWidth(cls: RoadClassId): number {
  const c = ROAD_CLASSES[cls];
  return c.roadWidth / 2 + c.sidewalk;
}

/** Gap left between neighbouring buildings, by zone. Commercial is terraced. */
export const ZONE_GAP: Record<Zone, number> = { com: 0, res: 2, ind: 4 };

export const CONFIG = {
  world: {
    size: 1600,
    /** Terrain heightfield sample spacing. */
    terrainStep: 4,
    /** Water mask / distance field spacing. */
    maskStep: 2,
    /** Broad-phase bucket size. */
    hashCell: 24,
  },

  terrain: {
    baseScale: 820,
    detailScale: 190,
    amplitude: 62,
    detailAmplitude: 11,
    /** Ground steeper than this cannot hold a building even after levelling. */
    maxBuildSlope: 0.26,
    /** Height spread across a footprint that levelling may absorb. */
    maxPadCut: 2.4,
    /** Deviation of the ground from a road's straight ramp that cut/fill may absorb. */
    maxRoadCutFill: 2.6,
    /** Roads may exceed their class grade by this factor before being rejected. */
    gradeSlack: 1.2,
  },

  river: {
    widthStart: 8,
    widthEnd: 15,
    bankWidth: 32,
    bankDepth: 6,
    channelDepth: 2.5,
    meander: 155,
    steps: 110,
    /** Nothing may be built within this distance of open water. */
    bankClearance: 5,
  },

  bridge: {
    /** Crossing angle to the flow must sit inside this band. */
    minCrossAngle: deg(55),
    clearance: 3,
    /** Dry land a bridge must reach past the far bank. */
    landing: 16,
    /** Frontage kept clear either side of a bridge landing. */
    apron: 14,
  },

  road: {
    /** Deviation allowed from the lattice heading. */
    headingJitter: deg(4),
    maxHeadingDev: deg(13),
    /** Warp of the orientation field: the town grid bends by up to this much. */
    warpAmplitude: deg(20),
    warpScale: 420,
    snapMin: 12,
    snapMax: 34,
    minJunctionAngle: deg(48),
    minNodeSpacing: 11,
    /** Two roads may not run alongside each other closer than this without meeting. */
    minParallelSpacing: 16,
    /** Roads closer to parallel than this count as "alongside". */
    parallelAngle: deg(24),
    /** An edge may not be split this close to either end. */
    splitMargin: 0.14,
    /** Clearance kept between a carriageway corridor and any building. */
    buildingClearance: 0.3,
    /** Extra dilation used when writing roads into the broad phase. */
    occPad: 0.5,
    /** Buildings a single road may displace when closing a loop or cutting an alley. */
    maxVictims: 3,
    maxGeneration: 26,
    maxEdges: 2200,
  },

  lot: {
    /** Extra clearance at every junction beyond the geometric requirement. */
    cornerMargin: 0.5,
    minUsable: 10,
    minFrontage: 6,
    minDepth: 9,
    maxDepth: 26,
    /** How far behind the frontage line the depth probe reaches. */
    depthProbe: 36,
    depthSamples: 7,
  },

  zoning: {
    /** Fraction of the town radius that is commercial core. */
    coreFraction: 0.34,
    /** Beyond this fraction industry appears. */
    industryFraction: 0.76,
    noiseScale: 190,
  },

  town: {
    startRadius: 175,
    /** The reach grows with sqrt(buildings): steady expansion, never runaway. */
    radiusPerBuilding: 14,
    maxRadius: 700,
    /** Buildings needed to reach level 2, 3, ... */
    levelThresholds: [0, 60, 190, 430, 850, 1500],
    maxLevel: 6,
  },

  sim: {
    /** Road proposals consumed per tick. */
    roadBudget: 3,
    /** Frontage strips packed per tick. */
    lotBudget: 2,
    /** Buildings raised per tick (the visible growth rate). */
    buildBudget: 4,
    /** How often growth is re-seeded from the built-up fringe once it stalls. */
    frontierEvery: 20,
    /** Ticks a new frontage waits before it may be built on, so the street
     *  network gets first claim on the land it will need for junctions. */
    stripHold: 70,
    /** How often dead ends are offered a link to close a block. */
    connectEvery: 30,
    /** How often, and how widely, new streets are cut into untouched pockets. */
    sproutEvery: 12,
    sproutBudget: 3,
    maxProposals: 120,
    /** Futile packing passes before a strip is left alone until the next level. */
    maxPackAttempts: 4,
    rezoneEvery: 150,
    densifyEvery: 9,
    densifyBudget: 2,
    /** Blocks re-scored per rebuild; the rest keep their previous value. */
    blockScoreBudget: 48,
    /** Coverage is an O(area) sweep, so it is sampled rarely. */
    coverageEvery: 240,
    redevelopEvery: 14,
    redevelopBudget: 3,
    /** A building may not be demolished before it has stood this long. */
    minBuildingAge: 90,
    maxBuildings: 7000,
  },

  densify: {
    /** Free interior area below which cutting an alley is not worth it. */
    minInteriorArea: 900,
    /** How far from any road or building counts as "deep" interior. */
    deepThreshold: 12,
    minBlockArea: 2500,
    cooldown: 45,
    maxFailures: 5,
    /** A block longer than this ratio gets a through spine, else a cul-de-sac. */
    spineRatio: 2.1,
    turningHead: 12,
  },

  redevelop: {
    coreFraction: 0.5,
    maxRunLength: 4,
    /** Widening a road may not displace more buildings than this. */
    maxUpgradeVictims: 6,
    upgradeThreshold: { lane: 14, street: 34, avenue: Infinity } as Record<RoadClassId, number>,
    roadUpgradeChance: 0.25,
    minScore: 0.05,
  },

  render: {
    minZoom: 0.12,
    maxZoom: 6,
  },
} as const;
