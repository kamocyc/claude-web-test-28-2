import { MODULE, ZONE_GAP, type Zone } from '../config';
import type { Rng } from '../core/rng';
import { bestByWidth, type BuildingType } from './catalog';

export interface PackedSlot {
  type: BuildingType;
  /** Offset of the building's near edge from the start of the interval. */
  at: number;
}

interface Cell {
  covered: number;
  value: number;
  typeId: number;
  prev: number;
}

/**
 * Fill a run of frontage with catalog buildings, leaving as little gap as
 * possible.
 *
 * Because every frontage is a whole number of MODULE metres this is an exact
 * bounded coin-change problem, not a heuristic: the DP maximises *covered
 * modules* first and only uses economic value to break ties. Making coverage
 * the objective rather than a hoped-for side effect is what makes the street
 * wall come out solid instead of merely dense.
 */
export function packFrontage(
  usable: number,
  maxDepth: number,
  zone: Zone,
  townLevel: number,
  rng: Rng,
): PackedSlot[] {
  const gap = ZONE_GAP[zone];
  const items = bestByWidth(zone, townLevel, maxDepth);
  if (items.length === 0 || usable <= 0) return [];

  // The last building needs no trailing gap, so lend one to the budget.
  const capacity = Math.floor((usable + gap) / MODULE + 1e-9);
  if (capacity <= 0) return [];

  const best: (Cell | null)[] = new Array(capacity + 1).fill(null);
  best[0] = { covered: 0, value: 0, typeId: -1, prev: -1 };

  for (let k = 1; k <= capacity; k++) {
    for (const it of items) {
      const w = it.slotModules;
      if (w > k) continue;
      const from = best[k - w];
      if (from === null) continue;
      const covered = from.covered + it.modules;
      const value = from.value + it.value + it.depth * 1.5;
      const cur = best[k];
      if (cur === null || covered > cur.covered || (covered === cur.covered && value > cur.value)) {
        best[k] = { covered, value, typeId: it.id, prev: k - w };
      }
    }
  }

  let bestK = 0;
  for (let k = capacity; k >= 1; k--) {
    const c = best[k];
    if (c === null) continue;
    const cur = best[bestK];
    if (bestK === 0 || cur === null || c.covered > cur.covered) bestK = k;
  }
  const chosen = best[bestK];
  if (bestK === 0 || chosen === null) return [];

  const seq: BuildingType[] = [];
  for (let k = bestK; k > 0; ) {
    const c = best[k];
    if (c === null || c.typeId < 0) break;
    seq.push(items.find((t) => t.id === c.typeId) as BuildingType);
    k = c.prev;
  }
  if (seq.length === 0) return [];

  // Mixing the order keeps rows of identical footprints from reading as a
  // barracks; total frontage is unchanged so the packing stays exact.
  rng.shuffle(seq);

  // Butt the buildings up against each other and leave the remainder in one
  // piece at the end. The caller places greedily and re-plans what is left, so a
  // single run of spare frontage can still be filled by a smaller type — whereas
  // the same slack spread over every joint becomes gaps nothing can ever use.
  const out: PackedSlot[] = [];
  let cursor = 0;
  for (const t of seq) {
    out.push({ type: t, at: cursor });
    cursor += t.frontage + gap;
  }
  return out;
}

/** Total frontage consumed by a packing, gaps included. */
export function packedSpan(slots: readonly PackedSlot[], zone: Zone): number {
  if (slots.length === 0) return 0;
  const gap = ZONE_GAP[zone];
  let total = 0;
  for (const s of slots) total += s.type.frontage;
  return total + gap * (slots.length - 1);
}
