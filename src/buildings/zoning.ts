import { CONFIG, type Zone } from '../config';
import { fbm } from '../core/noise';
import { clamp, type Vec2 } from '../core/vec';

export const ZONES: readonly Zone[] = ['res', 'com', 'ind'];

/**
 * Land use as a smooth field: a commercial core, a residential ring, industry
 * on the fringe and along the water. Noise blurs the boundaries so the rings
 * never read as concentric circles.
 */
export function zoneWeights(
  p: Vec2,
  center: Vec2,
  radius: number,
  seed: number,
  waterDist: number,
): Record<Zone, number> {
  const r = clamp(Math.hypot(p.x - center.x, p.y - center.y) / Math.max(radius, 1), 0, 2);
  const { coreFraction, industryFraction, noiseScale } = CONFIG.zoning;
  const n = fbm(p.x, p.y, noiseScale, seed ^ 0x2c9e, { octaves: 3 }) - 0.5;

  // Commercial peaks hard at the centre and gives way quickly.
  const com = Math.exp(-((r / coreFraction) ** 2)) * 2.4 + n * 0.45;
  // Residential owns the broad middle ring and the default elsewhere.
  const res = Math.exp(-(((r - coreFraction * 2.05) / 0.42) ** 2)) * 1.25 + n * 0.35 + 0.12;
  // Industry appears on the fringe, and likes the water for freight.
  const fringe = clamp((r - industryFraction) / 0.45, 0, 1);
  const riverside = waterDist < 110 ? 0.3 * (1 - waterDist / 110) : 0;
  const ind = fringe * 1.3 + riverside + n * 0.5 - 0.2;

  return { res, com, ind };
}

export function zoneAt(p: Vec2, center: Vec2, radius: number, seed: number, waterDist: number): Zone {
  const w = zoneWeights(p, center, radius, seed, waterDist);
  let best: Zone = 'res';
  let bestV = -Infinity;
  for (const z of ZONES) {
    if (w[z] > bestV) {
      bestV = w[z];
      best = z;
    }
  }
  return best;
}
