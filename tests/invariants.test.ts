import { describe, expect, it } from 'vitest';
import { CONFIG } from '../src/config';
import { World } from '../src/world/world';
import { Simulation } from '../src/sim/town';
import { checkInvariants } from '../src/sim/invariants';
import { coverage } from '../src/sim/metrics';
import { freeIntervals } from '../src/buildings/place';

const SEEDS = [1, 12345, 777];
const TICKS = 3000;

function grow(seed: number): { world: World; sim: Simulation } {
  const world = new World(seed);
  const sim = new Simulation(world);
  for (let i = 0; i < TICKS; i++) sim.step();
  sim.rebuildBlocks();
  return { world, sim };
}

describe.each(SEEDS)('a town grown from seed %i', (seed) => {
  const { world, sim } = grow(seed);

  it('violates none of the hard guarantees', () => {
    const v = checkInvariants(world);
    expect(v.map((x) => `${x.kind}: ${x.detail}`)).toEqual([]);
  });

  it('grows to a real town', () => {
    expect(world.buildings.size).toBeGreaterThan(600);
    expect(world.roads.edges.size).toBeGreaterThan(200);
    expect(sim.blocks.length).toBeGreaterThan(20);
    expect(world.town.level).toBeGreaterThan(2);
  });

  it('fills the land it has laid out', () => {
    // The direct reading of "as gap-free as possible": of the land within one
    // lot depth of a street, how much is building or road.
    const c = coverage(world);
    expect(c.ratio).toBeGreaterThan(0.75);
    expect(c.buildingShare).toBeGreaterThan(0.52);
    // ...and the town must stay walkable rather than paving its way to a score.
    expect(c.roadShare).toBeLessThan(0.3);
  });

  it('leaves no strip with a large unclaimed run it could have filled', () => {
    // A strip that has given up should have run out of room, not out of tries.
    let stubborn = 0;
    for (const strip of world.strips.values()) {
      if (strip.packAttempts < CONFIG.sim.maxPackAttempts) continue;
      for (const run of freeIntervals(world, strip)) {
        if (run.end - run.start > 40 && run.depth > 20) stubborn++;
      }
    }
    expect(stubborn).toBeLessThan(world.strips.size * 0.05);
  });

  it('demolishes and rebuilds as it grows', () => {
    expect(world.stats.demolished).toBeGreaterThan(0);
    expect(world.stats.built).toBeGreaterThan(world.buildings.size);
  });
});

describe('determinism', () => {
  it('reproduces a run exactly from the same seed', () => {
    const fingerprint = (w: World): string => {
      const b = [...w.buildings.values()]
        .map((x) => `${x.typeId}:${x.box.cx.toFixed(3)}:${x.box.cy.toFixed(3)}:${x.box.rot.toFixed(4)}`)
        .sort()
        .join('|');
      const e = [...w.roads.edges.values()]
        .map((x) => `${x.cls}:${x.length.toFixed(3)}:${x.isBridge}`)
        .sort()
        .join('|');
      return `${b}#${e}`;
    };
    const a = new World(2468);
    const simA = new Simulation(a);
    for (let i = 0; i < 500; i++) simA.step();
    const b = new World(2468);
    const simB = new Simulation(b);
    for (let i = 0; i < 500; i++) simB.step();
    expect(fingerprint(a)).toBe(fingerprint(b));
  });

  it('is unaffected by how many steps are run per frame', () => {
    // The speed multiplier must run more steps, never bigger budgets.
    const one = new World(999);
    const simOne = new Simulation(one);
    for (let i = 0; i < 240; i++) simOne.step();
    const many = new World(999);
    const simMany = new Simulation(many);
    for (let f = 0; f < 30; f++) for (let i = 0; i < 8; i++) simMany.step();
    expect(one.buildings.size).toBe(many.buildings.size);
    expect(one.roads.edges.size).toBe(many.roads.edges.size);
  });
});
