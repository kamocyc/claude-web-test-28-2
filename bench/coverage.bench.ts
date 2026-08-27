import { describe, it } from 'vitest';
import { World } from '../src/world/world';
import { Simulation } from '../src/sim/town';
import { coverage, voidPockets } from '../src/sim/metrics';
import { CONFIG } from '../src/config';

const SEEDS = [12345, 777, 2024, 55, 909];
const med = (a: number[]): number => a.slice().sort((x, y) => x - y)[a.length >> 1];

/**
 * Not part of `npm test` — it runs five full towns and takes several minutes.
 * Run it with `npm run bench` when changing anything that affects how densely
 * the town packs.
 */
describe('bench', () => {
  it('coverage across seeds', () => {
    const rows: Record<string, number[]> = { tight: [], tightB: [], tightR: [], std: [], bld: [], edges: [], hole: [] };
    for (const seed of SEEDS) {
      const w = new World(seed);
      const sim = new Simulation(w);
      for (let i = 0; i < 4000; i++) sim.step();
      const t = coverage(w, 10, CONFIG.lot.maxDepth);
      const s = coverage(w, 10, CONFIG.lot.maxDepth + 6);
      const v = voidPockets(w, 6, t.developable);
      rows.tight.push(t.ratio); rows.tightB.push(t.buildingShare); rows.tightR.push(t.roadShare);
      rows.std.push(s.ratio); rows.bld.push(w.buildings.size); rows.edges.push(w.roads.edges.size);
      rows.hole.push(v.share);
      console.log(`seed ${seed}  tight ${t.ratio.toFixed(3)}  b ${t.buildingShare.toFixed(3)}  r ${t.roadShare.toFixed(3)}  std ${s.ratio.toFixed(3)}  bld ${w.buildings.size}  edges ${w.roads.edges.size}  void ${(v.share * 100).toFixed(2)}% (${v.count} pockets, ${(v.area / 1000).toFixed(1)}k m2, largest ${(v.largest / 1000).toFixed(1)}k)`);
    }
    console.log(`MEDIAN tight ${med(rows.tight).toFixed(3)}  b ${med(rows.tightB).toFixed(3)}  r ${med(rows.tightR).toFixed(3)}  std ${med(rows.std).toFixed(3)}  bld ${med(rows.bld)}  edges ${med(rows.edges)}  void ${(med(rows.hole) * 100).toFixed(2)}%`);
  });
});
