import { describe, expect, it } from 'vitest';
import { CONFIG } from '../src/config';
import { World } from '../src/world/world';
import { Terrain } from '../src/world/terrain';
import { River } from '../src/world/river';
import { obb } from '../src/core/geom';

describe('terrain', () => {
  it('is reproducible from its seed', () => {
    const a = new Terrain(400, 4, 99);
    const b = new Terrain(400, 4, 99);
    const c = new Terrain(400, 4, 100);
    expect(Array.from(a.h)).toEqual(Array.from(b.h));
    expect(Array.from(a.h)).not.toEqual(Array.from(c.h));
  });

  it('interpolates between samples', () => {
    const t = new Terrain(400, 4, 5);
    const left = t.sample(40, 40);
    const right = t.sample(44, 40);
    const mid = t.sample(42, 40);
    expect(mid).toBeGreaterThanOrEqual(Math.min(left, right) - 1e-6);
    expect(mid).toBeLessThanOrEqual(Math.max(left, right) + 1e-6);
  });

  it('levels a footprint to its pad height', () => {
    const t = new Terrain(400, 4, 5);
    const box = obb(200, 200, 12, 10, 0.3);
    t.level(box, 50, 4);
    expect(t.sample(200, 200)).toBeCloseTo(50, 4);
  });

  it('reports the cut a road ramp would need', () => {
    const t = new Terrain(400, 4, 5);
    const a = { x: 100, y: 100 };
    const b = { x: 200, y: 100 };
    const prof = t.rampProfile(a, b, t.sampleAt(a), t.sampleAt(b));
    expect(prof.maxCut).toBeGreaterThanOrEqual(prof.meanCut - 1e-9);
    expect(prof.grade).toBeCloseTo(Math.abs(t.sampleAt(b) - t.sampleAt(a)) / 100, 6);
  });
});

describe('river', () => {
  const terrain = new Terrain(800, 4, 2024);
  const river = new River(terrain, 2024);

  it('never flows uphill', () => {
    for (let i = 1; i < river.points.length; i++) {
      expect(river.points[i].bed).toBeLessThanOrEqual(river.points[i - 1].bed + 1e-6);
    }
  });

  it('carves the channel below the surrounding ground', () => {
    for (const p of river.points) {
      const x = Math.max(0, Math.min(800, p.p.x));
      const y = Math.max(0, Math.min(800, p.p.y));
      expect(terrain.sample(x, y)).toBeLessThanOrEqual(p.bed + 0.5);
    }
  });

  it('has a distance field that is zero in the water and grows outward', () => {
    const wet = river.points[Math.floor(river.points.length / 2)].p;
    if (wet.x > 20 && wet.x < 780 && wet.y > 20 && wet.y < 780) {
      expect(river.isWater(wet.x, wet.y)).toBe(true);
      expect(river.distanceToWater(wet.x, wet.y)).toBe(0);
    }
    let sawDry = false;
    for (let x = 0; x < 800; x += 8) {
      for (let y = 0; y < 800; y += 8) {
        if (!river.isWater(x, y)) {
          expect(river.distanceToWater(x, y)).toBeGreaterThan(0);
          sawDry = true;
        }
      }
    }
    expect(sawDry).toBe(true);
  });
});

describe('world', () => {
  it('sites the town on dry, buildable ground', () => {
    for (const seed of [1, 2, 3, 4]) {
      const w = new World(seed);
      const c = w.town.center;
      expect(w.river.distanceToWater(c.x, c.y)).toBeGreaterThanOrEqual(45);
      expect(w.inBounds(c.x, c.y, 100)).toBe(true);
      expect(w.terrain.slope(c.x, c.y)).toBeLessThan(CONFIG.terrain.maxBuildSlope * 2);
    }
  });
});
