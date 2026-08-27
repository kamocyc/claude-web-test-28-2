import { describe, expect, it } from 'vitest';
import { CONFIG, ROAD_CLASSES } from '../src/config';
import { RoadNetwork } from '../src/roads/network';
import { extractBlocks } from '../src/roads/blocks';
import { World } from '../src/world/world';
import { Simulation } from '../src/sim/town';
import { polygonArea } from '../src/core/geom';
import { angleDiff } from '../src/core/vec';

function gridNetwork(): RoadNetwork {
  // A 3x3 lattice of nodes => a 2x2 grid of blocks.
  const net = new RoadNetwork(400, 32);
  const ids: number[][] = [];
  for (let j = 0; j < 3; j++) {
    const row: number[] = [];
    for (let i = 0; i < 3; i++) row.push(net.addNode(100 + i * 80, 100 + j * 80, 0).id);
    ids.push(row);
  }
  for (let j = 0; j < 3; j++) {
    for (let i = 0; i < 3; i++) {
      if (i < 2) net.addEdge(ids[j][i], ids[j][i + 1], 'street');
      if (j < 2) net.addEdge(ids[j][i], ids[j + 1][i], 'street');
    }
  }
  return net;
}

describe('RoadNetwork', () => {
  it('keeps incident edges sorted by outgoing angle', () => {
    const net = gridNetwork();
    for (const n of net.nodes.values()) {
      const angles = n.edges.map((e) => net.angleAt(n.id, e));
      for (let i = 1; i < angles.length; i++) expect(angles[i]).toBeGreaterThanOrEqual(angles[i - 1]);
    }
  });

  it('interpolates node height when splitting, preserving the grade', () => {
    const net = new RoadNetwork(400, 32);
    const a = net.addNode(0, 0, 10);
    const b = net.addNode(100, 0, 30);
    const e = net.addEdge(a.id, b.id, 'street');
    const mid = net.splitEdge(e.id, { x: 25, y: 0 });
    expect(mid.z).toBeCloseTo(15);
    for (const edge of net.edges.values()) {
      const na = net.node(edge.a);
      const nb = net.node(edge.b);
      expect(Math.abs(nb.z - na.z) / edge.length).toBeCloseTo(0.2, 6);
    }
  });

  it('finds crossings strictly inside both segments', () => {
    const net = gridNetwork();
    const through = net.crossings({ x: 110, y: 140 }, { x: 250, y: 140 });
    expect(through.length).toBe(1);
    expect(through[0].point.x).toBeCloseTo(180);
    // A line running along an existing edge shares endpoints, not crossings.
    expect(net.crossings({ x: 100, y: 100 }, { x: 180, y: 100 }).length).toBe(0);
  });
});

describe('block extraction', () => {
  it('finds exactly the interior faces of a grid', () => {
    // The winding convention is easy to get backwards; pin it down here.
    const net = gridNetwork();
    const world = { roads: net } as unknown as World;
    let next = 1;
    const blocks = extractBlocks(world, () => next++);
    expect(blocks.length).toBe(4);
    for (const b of blocks) {
      expect(polygonArea(b.poly)).toBeGreaterThan(0);
      expect(b.area).toBeCloseTo(6400, 3);
    }
  });

  it('ignores the outer face and dangling ends', () => {
    const net = gridNetwork();
    // A cul-de-sac contributes a zero-area excursion, not a block.
    const tip = net.addNode(340, 100, 0);
    net.addEdge(net.nodes.get(3)?.id ?? 3, tip.id, 'lane');
    const world = { roads: net } as unknown as World;
    let next = 1;
    expect(extractBlocks(world, () => next++).length).toBe(4);
  });
});

describe('grown network', () => {
  const world = new World(4242);
  const sim = new Simulation(world);
  for (let i = 0; i < 900; i++) sim.step();

  it('produces a connected, non-trivial network with closed blocks', () => {
    expect(world.roads.edges.size).toBeGreaterThan(60);
    sim.rebuildBlocks();
    expect(sim.blocks.length).toBeGreaterThan(4);
  });

  it('respects per-class grade, length and junction limits', () => {
    for (const e of world.roads.edges.values()) {
      const cls = ROAD_CLASSES[e.cls];
      expect(e.length).toBeGreaterThan(CONFIG.road.minNodeSpacing - 1e-6);
      if (e.isBridge) continue;
      const a = world.roads.node(e.a);
      const b = world.roads.node(e.b);
      const grade = Math.abs(b.z - a.z) / e.length;
      expect(grade).toBeLessThanOrEqual(cls.maxGrade * CONFIG.terrain.gradeSlack + 1e-6);
    }
    for (const n of world.roads.nodes.values()) {
      if (n.edges.length < 2) continue;
      const angles = n.edges.map((e) => world.roads.angleAt(n.id, e));
      for (let i = 0; i < angles.length; i++) {
        for (let j = i + 1; j < angles.length; j++) {
          // Opposite directions (a straight split) are fine; a near-zero wedge
          // between two edges leaving the same junction is not.
          expect(angleDiff(angles[i], angles[j])).toBeGreaterThan(CONFIG.road.minJunctionAngle * 0.5);
        }
      }
    }
  });

  it('only crosses water on a bridge, and squarely', () => {
    for (const e of world.roads.edges.values()) {
      const a = world.roads.pos(e.a);
      const b = world.roads.pos(e.b);
      if (e.isBridge) {
        expect(ROAD_CLASSES[e.cls].maxBridgeSpan).toBeGreaterThan(0);
        const cross = world.river.crossing(a, b);
        if (cross !== null) {
          expect(cross.angle).toBeGreaterThanOrEqual(CONFIG.bridge.minCrossAngle - 1e-6);
          expect(cross.span).toBeLessThanOrEqual(ROAD_CLASSES[e.cls].maxBridgeSpan + 2);
        }
        expect(e.strips[0]).toBeNull();
        expect(e.strips[1]).toBeNull();
        continue;
      }
      const n = Math.max(2, Math.ceil(e.length / 4));
      for (let i = 0; i <= n; i++) {
        const t = i / n;
        expect(world.river.isWater(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t)).toBe(false);
      }
    }
  });
});
