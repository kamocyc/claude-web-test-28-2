import type { Zone } from '../config';

/** Base hue per land use; level drives lightness so growth reads at a glance. */
export const ZONE_COLOR: Record<Zone, { h: number; s: number }> = {
  res: { h: 96, s: 26 },
  com: { h: 209, s: 42 },
  ind: { h: 32, s: 34 },
};

export function buildingFill(zone: Zone, level: number): string {
  const { h, s } = ZONE_COLOR[zone];
  const l = 74 - Math.min(level, 5) * 7;
  return `hsl(${h} ${s}% ${l}%)`;
}

export function buildingStroke(zone: Zone, level: number): string {
  const { h, s } = ZONE_COLOR[zone];
  return `hsl(${h} ${s}% ${Math.max(18, 48 - level * 6)}%)`;
}

export const ROAD_SURFACE = { lane: '#9a978f', street: '#8e8b84', avenue: '#83807a' };
export const ROAD_CASING = '#5c5a55';
export const BRIDGE_DECK = '#b9b4aa';
export const WATER = '#4a7fa8';
export const WATER_DEEP = '#3a6b91';
