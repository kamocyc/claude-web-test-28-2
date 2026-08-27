import { ZONE_COLOR } from '../render/colors';
import type { Layers } from '../render/renderer';
import type { World } from '../world/world';

export interface HudCallbacks {
  onPlayPause(): void;
  onStep(): void;
  onSpeed(mult: number): void;
  onRegenerate(seed: string): void;
  onLayer(key: keyof Layers, on: boolean): void;
  onCheck(): void;
  onRunTo(tick: number): void;
}

const LAYER_LABELS: [keyof Layers, string][] = [
  ['terrain', '地形'],
  ['roads', '道路'],
  ['buildings', '建物'],
  ['blocks', '街区'],
  ['strips', '区画帯'],
  ['zoning', '用途地域'],
  ['occupancy', '占有'],
];

export class Hud {
  private readonly statsBody: HTMLElement;
  private readonly playBtn: HTMLButtonElement;
  private readonly speedBtns = new Map<number, HTMLButtonElement>();
  private readonly checkOut: HTMLElement;

  constructor(root: HTMLElement, layers: Layers, seed: string, cb: HudCallbacks) {
    root.innerHTML = '';

    root.appendChild(el('h1', {}, 'Auto City Development'));

    // --- transport -----------------------------------------------------
    const transport = el('section');
    const row1 = el('div', { class: 'row' });
    this.playBtn = el('button', {}, '▶ 再生') as HTMLButtonElement;
    this.playBtn.onclick = () => cb.onPlayPause();
    row1.appendChild(this.playBtn);
    const stepBtn = el('button', {}, '⏭ 1歩');
    stepBtn.onclick = () => cb.onStep();
    row1.appendChild(stepBtn);
    transport.appendChild(row1);

    const row2 = el('div', { class: 'row' });
    for (const m of [1, 4, 16, 64]) {
      const b = el('button', {}, `${m}×`) as HTMLButtonElement;
      b.onclick = () => cb.onSpeed(m);
      this.speedBtns.set(m, b);
      row2.appendChild(b);
    }
    transport.appendChild(row2);

    const row3 = el('div', { class: 'row' });
    const runInput = el('input', { type: 'number', value: '2000', min: '1' }) as HTMLInputElement;
    const runBtn = el('button', {}, 'まで進める');
    runBtn.onclick = () => cb.onRunTo(Number(runInput.value));
    row3.append(runInput, runBtn);
    transport.appendChild(row3);
    root.appendChild(transport);

    // --- seed ----------------------------------------------------------
    const seedSec = el('section');
    const seedRow = el('div', { class: 'row' });
    const seedInput = el('input', { type: 'text', value: seed }) as HTMLInputElement;
    const regen = el('button', {}, '再生成');
    regen.onclick = () => cb.onRegenerate(seedInput.value);
    seedRow.append(seedInput, regen);
    seedSec.appendChild(seedRow);
    root.appendChild(seedSec);

    // --- stats ---------------------------------------------------------
    const statsSec = el('section');
    const table = el('table', { class: 'stats' });
    this.statsBody = el('tbody');
    table.appendChild(this.statsBody);
    statsSec.appendChild(table);
    root.appendChild(statsSec);

    // --- layers --------------------------------------------------------
    const layerSec = el('section');
    const checks = el('div', { class: 'checks' });
    for (const [key, label] of LAYER_LABELS) {
      const wrap = el('label', { class: 'check' });
      const box = el('input', { type: 'checkbox' }) as HTMLInputElement;
      box.checked = layers[key];
      box.onchange = () => cb.onLayer(key, box.checked);
      wrap.append(box, document.createTextNode(label));
      checks.appendChild(wrap);
    }
    layerSec.appendChild(checks);
    root.appendChild(layerSec);

    // --- validation ----------------------------------------------------
    const checkSec = el('section');
    const checkBtn = el('button', {}, '不変条件をチェック');
    checkBtn.onclick = () => cb.onCheck();
    checkSec.appendChild(checkBtn);
    this.checkOut = el('p', { class: 'note' }, '');
    checkSec.appendChild(this.checkOut);
    checkSec.appendChild(
      el('p', { class: 'note' }, '充填率 = 道路から1区画分(26m)以内の土地のうち、建物か道路が占める割合'),
    );
    checkSec.appendChild(
      el('p', { class: 'note' }, 'ドラッグでパン / ホイールでズーム'),
    );
    root.appendChild(checkSec);
  }

  setPlaying(playing: boolean): void {
    this.playBtn.textContent = playing ? '⏸ 一時停止' : '▶ 再生';
  }

  setSpeed(mult: number): void {
    for (const [m, b] of this.speedBtns) b.classList.toggle('on', m === mult);
  }

  setCheckResult(count: number): void {
    this.checkOut.className = count === 0 ? 'note good' : 'note bad';
    this.checkOut.textContent = count === 0 ? '違反なし ✓' : `${count} 件の違反`;
  }

  update(world: World, fps: number): void {
    const t = world.town;
    const s = world.stats;
    const rows: [string, string][] = [
      ['tick', String(world.tick)],
      ['レベル', String(t.level)],
      ['人口', t.population.toLocaleString()],
      ['雇用', t.jobs.toLocaleString()],
      ['建物', s.buildings.toLocaleString()],
      ['解体', s.demolished.toLocaleString()],
      ['道路', `${(s.roadLength / 1000).toFixed(2)} km`],
      ['街区', String(s.blocks)],
      ['充填率', `${(s.coverage * 100).toFixed(1)} %`],
      ['　建物 / 道路', `${(s.buildingShare * 100).toFixed(0)} % / ${(s.roadShare * 100).toFixed(0)} %`],
      ['町の半径', `${Math.round(t.radius)} m`],
      ['fps', fps.toFixed(0)],
    ];
    this.statsBody.innerHTML = '';
    for (const [k, v] of rows) {
      const tr = el('tr');
      tr.append(el('td', {}, k), el('td', {}, v));
      this.statsBody.appendChild(tr);
    }
    const zoneRow = el('tr');
    const cell = el('td', { colspan: '2' });
    for (const [z, label] of [
      ['res', '住'],
      ['com', '商'],
      ['ind', '工'],
    ] as const) {
      const c = ZONE_COLOR[z];
      const span = el('span', {}, `${label} ${s.byZone[z]}  `);
      const sw = el('span', { class: 'swatch' });
      sw.style.background = `hsl(${c.h} ${c.s}% 55%)`;
      span.prepend(sw);
      cell.appendChild(span);
    }
    zoneRow.appendChild(cell);
    this.statsBody.appendChild(zoneRow);
  }
}

function el(tag: string, attrs: Record<string, string> = {}, text?: string): HTMLElement {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (text !== undefined) node.textContent = text;
  return node;
}
