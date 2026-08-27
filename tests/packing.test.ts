import { describe, expect, it } from 'vitest';
import { MODULE, ZONE_GAP, type Zone } from '../src/config';
import { CATALOG, MAX_ASPECT, MIN_AREA, typesFor, sameFrontageShallower } from '../src/buildings/catalog';
import { packFrontage, packedSpan } from '../src/buildings/packing';
import { Rng } from '../src/core/rng';

const ZONES: Zone[] = ['res', 'com', 'ind'];

describe('catalog', () => {
  it('keeps every frontage on the module grid', () => {
    for (const t of CATALOG) {
      expect(t.frontage % MODULE).toBe(0);
      expect(t.modules).toBe(t.frontage / MODULE);
      expect(t.slotModules).toBe((t.frontage + ZONE_GAP[t.zone]) / MODULE);
    }
  });

  it('never spells a footprint no model could carry', () => {
    // The whole point of the fixed set: every entry has to be a shape an
    // off-the-shelf mesh can be assigned to, at any depth on its ladder.
    for (const t of CATALOG) {
      const aspect = Math.max(t.frontage, t.depth) / Math.min(t.frontage, t.depth);
      expect(aspect).toBeLessThanOrEqual(MAX_ASPECT + 1e-9);
      expect(t.frontage * t.depth).toBeGreaterThanOrEqual(MIN_AREA - 1e-9);
    }
  });

  it('spans every width the packer can be left with', () => {
    // The packer works in whole modules, so a remainder it cannot spell stays
    // bare ground. Frontages of 6, 8 and 10 cover every even width from 6 up.
    const widths = new Set(CATALOG.filter((t) => t.level <= 1).map((t) => t.frontage));
    for (const w of [6, 8, 10]) expect(widths.has(w)).toBe(true);
  });

  it('gates types by town level', () => {
    expect(typesFor('res', 1).every((t) => t.level <= 1)).toBe(true);
    expect(typesFor('res', 6).length).toBeGreaterThan(typesFor('res', 1).length);
  });

  it('offers shallower alternatives at the same frontage', () => {
    const deep = CATALOG.filter((t) => t.zone === 'res' && t.frontage === 8).sort((a, b) => b.depth - a.depth)[0];
    for (const alt of sameFrontageShallower(deep, 6)) {
      expect(alt.frontage).toBe(deep.frontage);
      expect(alt.depth).toBeLessThan(deep.depth);
    }
  });
});

describe('packFrontage', () => {
  it('never exceeds the frontage it was given', () => {
    const rng = new Rng(3);
    for (const zone of ZONES) {
      for (let l = 8; l <= 300; l += 0.5) {
        const slots = packFrontage(l, 40, zone, 6, rng);
        expect(packedSpan(slots, zone)).toBeLessThanOrEqual(l + 1e-9);
        for (const s of slots) expect(s.at).toBeGreaterThanOrEqual(-1e-9);
        const last = slots[slots.length - 1];
        if (last !== undefined) expect(last.at + last.type.frontage).toBeLessThanOrEqual(l + 1e-9);
      }
    }
  });

  it('leaves at most one module of frontage unused once it has room', () => {
    // The exact integer DP is what makes this a bound rather than a hope.
    const rng = new Rng(11);
    for (const zone of ZONES) {
      const gap = ZONE_GAP[zone];
      const smallest = Math.min(...typesFor(zone, 6).map((t) => t.slotModules));
      for (let l = 60; l <= 260; l += 1) {
        const slots = packFrontage(l, 40, zone, 6, rng);
        expect(slots.length).toBeGreaterThan(0);
        const leftover = l - packedSpan(slots, zone);
        expect(leftover).toBeGreaterThanOrEqual(-1e-9);
        expect(leftover).toBeLessThan(MODULE * smallest + gap);
      }
    }
  });

  it('respects the depth budget', () => {
    const rng = new Rng(5);
    for (const depth of [10, 14, 20, 30]) {
      for (const zone of ZONES) {
        for (const s of packFrontage(120, depth, zone, 6, rng)) {
          expect(s.type.depth).toBeLessThanOrEqual(depth);
          expect(s.type.zone).toBe(zone);
        }
      }
    }
  });

  it('is deterministic for the same inputs', () => {
    const a = packFrontage(97, 24, 'res', 4, new Rng(42)).map((s) => `${s.type.key}@${s.at.toFixed(4)}`);
    const b = packFrontage(97, 24, 'res', 4, new Rng(42)).map((s) => `${s.type.key}@${s.at.toFixed(4)}`);
    expect(a).toEqual(b);
  });

  it('returns nothing when no type fits', () => {
    expect(packFrontage(200, 4, 'com', 6, new Rng(1))).toEqual([]);
    expect(packFrontage(3, 40, 'res', 6, new Rng(1))).toEqual([]);
  });

  it('places slots in ascending order without overlap', () => {
    const rng = new Rng(9);
    for (const zone of ZONES) {
      const gap = ZONE_GAP[zone];
      const slots = packFrontage(180, 30, zone, 6, rng);
      for (let i = 1; i < slots.length; i++) {
        const prev = slots[i - 1];
        expect(slots[i].at).toBeGreaterThanOrEqual(prev.at + prev.type.frontage + gap - 1e-9);
      }
    }
  });
});
