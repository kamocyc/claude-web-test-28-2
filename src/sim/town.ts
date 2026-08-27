import { CONFIG } from '../config';
import { rngFor } from '../core/rng';
import { zoneAt } from '../buildings/zoning';
import { packStrip, refreshStrip } from '../buildings/place';
import { densifyBlock, extractBlocks, scoreBlock, type Block } from '../roads/blocks';
import { growStep, seedConnections, seedFrontier, seedSprouts, seedTown } from '../roads/growth';
import { runDeepening, runRedevelopment } from './redevelop';
import { refreshCoverage, updateStats } from './metrics';
import type { World } from '../world/world';

/** Blocks are rebuilt lazily; the simulation owns their lifetime. */
export class Simulation {
  readonly world: World;
  blocks: Block[] = [];
  private blocksBuiltAt = -1;
  private nextBlockId = 1;
  private lastFrontier = 0;
  private scoreCursor = 0;

  constructor(world: World) {
    this.world = world;
    seedTown(world);
  }

  /**
   * One simulation step. The phase order matters: roads before lots (lots need
   * edges), lots before densification (densification measures how much interior
   * is *still* empty, so it must see this step's buildings), densification
   * before redevelopment (do not rebuild a block you are about to split), and
   * levelling up last so its effects land cleanly next step.
   */
  step(): void {
    const w = this.world;
    w.tick++;

    this.growRoads();
    this.buildStrips();
    this.raiseBuildings();

    if (w.tick % CONFIG.sim.rezoneEvery === 0) this.rezone();
    if (w.tick % CONFIG.sim.densifyEvery === 0) this.densify();
    if (w.tick % CONFIG.sim.deepenEvery === 0) runDeepening(w);
    if (w.tick % CONFIG.sim.redevelopEvery === 0) runRedevelopment(w);

    this.updatePopulation();
    this.updateRadius();
    this.maybeLevelUp();
    updateStats(w, this.blocks.length);
    if (w.tick % CONFIG.sim.coverageEvery === 0) refreshCoverage(w);
  }

  // ------------------------------------------------------------ phases

  private growRoads(): void {
    const w = this.world;
    // The street skeleton has to stay ahead of the buildings: land that has been
    // built on is land a later road can only take by demolition.
    for (let i = 0; i < CONFIG.sim.roadBudget; i++) {
      if (!growStep(w)) break;
    }
    // A proposal that is rejected is a dead branch, so the queue drains on its
    // own. Re-seed from the built-up fringe rather than letting the town freeze.
    if (
      w.proposals.size < 4 &&
      w.roads.edges.size < CONFIG.road.maxEdges &&
      w.tick - this.lastFrontier >= CONFIG.sim.frontierEvery
    ) {
      this.lastFrontier = w.tick;
      seedFrontier(w);
    }
    // Seeding is only worth doing while the queue is short: proposals that are
    // rejected stay rejected, so an unbounded backlog is pure waste.
    if (w.proposals.size < CONFIG.sim.maxProposals) {
      if (w.tick % CONFIG.sim.connectEvery === 0) seedConnections(w);
      if (w.tick % CONFIG.sim.sproutEvery === 0) seedSprouts(w);
    }
  }

  private buildStrips(): void {
    const w = this.world;
    let processed = 0;
    while (w.pendingEdges.length > 0 && processed < 6) {
      const edgeId = w.pendingEdges.shift() as number;
      if (!w.roads.edges.has(edgeId)) continue;
      for (const side of [-1, 1] as const) {
        const strip = refreshStrip(w, edgeId, side);
        if (strip !== null) w.pendingStrips.push(strip.id);
      }
      processed++;
    }
  }

  /**
   * Raise buildings from the queue of strips awaiting development.
   *
   * A strip stays at the head of the queue until it is genuinely full. Dropping
   * it after one budgeted pass is what left the town as scattered dots instead
   * of continuous street walls: most strips hold far more than one tick's worth
   * of construction.
   */
  private raiseBuildings(): void {
    const w = this.world;
    if (w.buildings.size >= CONFIG.sim.maxBuildings) return;
    let budget = CONFIG.sim.buildBudget;
    let guard = 0;
    while (budget > 0 && w.pendingStrips.length > 0 && guard++ < CONFIG.sim.maxStripsPerTick) {
      const id = w.pendingStrips[0];
      const strip = w.strips.get(id);
      if (strip === undefined) {
        w.pendingStrips.shift();
        continue;
      }
      if (w.tick < strip.readyAt) {
        // Not yet: the street network gets first claim on this land.
        w.pendingStrips.shift();
        w.pendingStrips.push(id);
        if (guard > w.pendingStrips.length) break;
        continue;
      }
      const built = packStrip(w, id, budget);
      budget -= built;
      if (built > 0) {
        strip.packAttempts = 0;
        if (!strip.hasRoom) w.pendingStrips.shift();
        continue;
      }
      // Nothing went up. Give the strip a few more chances later — the land
      // behind it may free up — then stop retrying it.
      strip.packAttempts++;
      w.pendingStrips.shift();
      if (strip.packAttempts < CONFIG.sim.maxPackAttempts && strip.hasRoom) {
        w.pendingStrips.push(id);
      }
    }
  }

  /** Land use follows the town's reach: yesterday's fringe becomes today's core. */
  private rezone(): void {
    const w = this.world;
    const t = w.town;
    for (const s of w.strips.values()) {
      const mid = { x: (s.a.x + s.b.x) / 2, y: (s.a.y + s.b.y) / 2 };
      s.zone = zoneAt(mid, t.center, t.radius, w.seed, w.river.distanceToWater(mid.x, mid.y));
      // The land behind a frontage keeps changing — a neighbour is demolished, a
      // block finally closes — so "gave up" is only ever provisional. Any strip
      // that still has room gets a fresh set of tries.
      if (s.packAttempts >= CONFIG.sim.maxPackAttempts && s.hasRoom) {
        s.packAttempts = 0;
        w.pendingStrips.push(s.id);
      }
    }
  }

  private densify(): void {
    const w = this.world;
    this.rebuildBlocks();
    const ranked = this.blocks
      .filter((b) => b.saturatedAtLevel !== w.town.level && w.tick >= b.cooldownUntil)
      .sort((a, b) => b.interiorScore - a.interiorScore)
      .slice(0, CONFIG.sim.densifyBudget);
    for (const b of ranked) densifyBlock(w, b);
  }

  rebuildBlocks(): void {
    const w = this.world;
    if (this.blocksBuiltAt === w.roads.topologyVersion) return;
    const previous = new Map(this.blocks.map((b) => [blockKey(b), b]));
    this.blocks = extractBlocks(w, () => this.nextBlockId++);
    for (const b of this.blocks) {
      // Carry cooldown and saturation across rebuilds so a stubborn block is not
      // retried forever just because the graph changed elsewhere.
      const old = previous.get(blockKey(b));
      if (old !== undefined) {
        b.failures = old.failures;
        b.cooldownUntil = old.cooldownUntil;
        b.saturatedAtLevel = old.saturatedAtLevel;
        b.interiorScore = old.interiorScore;
        b.deepPoint = old.deepPoint;
        b.scored = old.scored;
      }
    }
    this.blocksBuiltAt = w.roads.topologyVersion;
    this.scoreSlice();
  }

  /** Score a rotating slice of blocks so the cost per tick stays bounded. */
  private scoreSlice(): void {
    if (this.blocks.length === 0) return;
    const budget = Math.min(this.blocks.length, CONFIG.sim.blockScoreBudget);
    for (let i = 0; i < budget; i++) {
      const b = this.blocks[this.scoreCursor % this.blocks.length];
      this.scoreCursor++;
      scoreBlock(this.world, b);
    }
    // Anything never scored is unknown, not empty; score those first.
    for (const b of this.blocks) {
      if (!b.scored) {
        scoreBlock(this.world, b);
        break;
      }
    }
  }

  /**
   * The town's reach grows with what has actually been built, not with the level
   * alone. Tying expansion to the level made growth self-blocking: the town could
   * not level up until it had built more, and could not build more until it had
   * levelled up.
   */
  private updateRadius(): void {
    const t = this.world.town;
    t.radius = Math.min(
      CONFIG.town.maxRadius,
      CONFIG.town.startRadius + Math.sqrt(this.world.buildings.size) * CONFIG.town.radiusPerBuilding,
    );
  }

  private updatePopulation(): void {
    const w = this.world;
    const pop = w.population;
    const jobs = w.jobs;
    w.town.population = pop;
    w.town.jobs = jobs;

    // Demand chases the housing/jobs balance, which keeps zones from running away.
    const ratio = jobs === 0 ? 2 : pop / Math.max(jobs * 2.2, 1);
    w.town.demand = {
      res: clamp01(0.35 + (1 - ratio) * 0.9),
      com: clamp01(0.3 + ratio * 0.75),
      ind: clamp01(0.2 + ratio * 0.5),
    };
  }

  private maybeLevelUp(): void {
    const w = this.world;
    const t = w.town;
    if (t.level >= CONFIG.town.maxLevel) return;
    const need = CONFIG.town.levelThresholds[t.level];
    if (need === undefined || w.buildings.size < need) return;

    t.level++;

    // A level-up unlocks bigger catalog entries and a wider reach, so blocks that
    // gave up get another chance and part-empty strips get repacked.
    for (const b of this.blocks) b.saturatedAtLevel = -1;
    for (const s of w.strips.values()) {
      const mid = { x: (s.a.x + s.b.x) / 2, y: (s.a.y + s.b.y) / 2 };
      s.zone = zoneAt(mid, t.center, t.radius, w.seed, w.river.distanceToWater(mid.x, mid.y));
    }
    const rng = rngFor(w.seed, 'levelup', t.level);
    const stale = [...w.strips.values()].filter((s) => s.packedAtLevel < t.level);
    rng.shuffle(stale);
    for (const s of stale) {
      s.packAttempts = 0;
      w.pendingStrips.push(s.id);
    }
    seedFrontier(w);
  }
}

const clamp01 = (x: number): number => (x < 0 ? 0 : x > 1 ? 1 : x);

/** Stable identity for a face: its sorted edge set. */
function blockKey(b: Block): string {
  return b.loop.slice().sort((p, q) => p - q).join(',');
}
