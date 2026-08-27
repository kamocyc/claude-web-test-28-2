import { describe, expect, it } from 'vitest';
import { World } from '../src/world/world';
import { Simulation } from '../src/sim/town';
import { checkInvariants } from '../src/sim/invariants';

/** Broad sweep: no seed may throw, stall, produce NaN, or break a guarantee. */
describe('seed sweep', () => {
  const seeds = Array.from({ length: 10 }, (_, i) => 1000 + i * 37);

  it.each(seeds)('seed %i grows cleanly', (seed) => {
    const w = new World(seed);
    const sim = new Simulation(w);
    for (let i = 0; i < 900; i++) sim.step();

    expect(Number.isFinite(w.town.population)).toBe(true);
    expect(w.buildings.size).toBeGreaterThan(80);
    for (const b of w.buildings.values()) {
      expect(Number.isFinite(b.box.cx) && Number.isFinite(b.box.cy)).toBe(true);
      expect(Number.isFinite(b.padZ)).toBe(true);
      expect(b.box.hw).toBeGreaterThan(0);
    }
    for (const e of w.roads.edges.values()) {
      expect(Number.isFinite(e.length)).toBe(true);
      expect(e.length).toBeGreaterThan(0);
    }
    expect(checkInvariants(w, 5)).toEqual([]);
  });
});
