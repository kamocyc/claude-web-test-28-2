import { CONFIG, ROAD_CLASSES } from '../config';
import { obbCorners } from '../core/geom';
import { clamp } from '../core/vec';
import { typeById } from '../buildings/catalog';
import type { Block } from '../roads/blocks';
import type { World } from '../world/world';
import { Camera } from './camera';
import { BRIDGE_DECK, ROAD_CASING, ROAD_SURFACE, buildingFill, buildingStroke } from './colors';

export interface Layers {
  terrain: boolean;
  contours: boolean;
  roads: boolean;
  buildings: boolean;
  blocks: boolean;
  strips: boolean;
  zoning: boolean;
  occupancy: boolean;
}

export const DEFAULT_LAYERS: Layers = {
  terrain: true,
  contours: false,
  roads: true,
  buildings: true,
  blocks: false,
  strips: false,
  zoning: false,
  occupancy: false,
};

/** Hypsometric tint from low ground to high. */
function tint(t: number): [number, number, number] {
  const stops: [number, [number, number, number]][] = [
    [0.0, [104, 128, 88]],
    [0.35, [128, 146, 96]],
    [0.6, [158, 156, 112]],
    [0.8, [168, 150, 126]],
    [1.0, [206, 202, 196]],
  ];
  for (let i = 1; i < stops.length; i++) {
    if (t <= stops[i][0]) {
      const [t0, c0] = stops[i - 1];
      const [t1, c1] = stops[i];
      const k = (t - t0) / (t1 - t0 || 1);
      return [c0[0] + (c1[0] - c0[0]) * k, c0[1] + (c1[1] - c0[1]) * k, c0[2] + (c1[2] - c0[2]) * k];
    }
  }
  return stops[stops.length - 1][1];
}

export class Renderer {
  readonly camera: Camera;
  layers: Layers = { ...DEFAULT_LAYERS };
  private ground: HTMLCanvasElement | OffscreenCanvas | null = null;
  private groundVersion = -1;
  private groundPending = 0;

  constructor(private readonly world: World) {
    this.camera = new Camera(world.town.center.x, world.town.center.y, 0.6);
  }

  /**
   * Terrain and water are baked once into an offscreen bitmap at heightfield
   * resolution and blitted with the camera transform. Rebuilding it every frame
   * would dominate the frame budget; levelling only nudges heights, so a lazy,
   * throttled rebuild is indistinguishable from a live one.
   */
  private bakeGround(): void {
    const w = this.world;
    const t = w.terrain;
    const cols = t.cols;
    const rows = t.rows;
    const canvas =
      typeof OffscreenCanvas !== 'undefined'
        ? new OffscreenCanvas(cols, rows)
        : Object.assign(document.createElement('canvas'), { width: cols, height: rows });
    const ctx = canvas.getContext('2d') as CanvasRenderingContext2D | null;
    if (ctx === null) return;
    const img = ctx.createImageData(cols, rows);
    const data = img.data;

    let lo = Infinity;
    let hi = -Infinity;
    for (let i = 0; i < t.h.length; i++) {
      if (t.h[i] < lo) lo = t.h[i];
      if (t.h[i] > hi) hi = t.h[i];
    }
    const span = Math.max(1, hi - lo);
    // Light from the north-west, the cartographic convention.
    const lx = -0.55;
    const ly = -0.55;
    const lz = 0.63;

    for (let j = 0; j < rows; j++) {
      for (let i = 0; i < cols; i++) {
        const k = j * cols + i;
        const x = i * t.step;
        const y = j * t.step;
        const wd = w.river.distanceToWater(x, y);
        let r: number;
        let g: number;
        let b: number;
        if (wd <= 0) {
          // Depth shading from the channel bed.
          const near = w.river.nearest({ x, y }, 80);
          const depth = near === null ? 2 : clamp((t.h[k] - near.bed + 3) / 6, 0, 1);
          r = 58 + depth * 18;
          g = 108 + depth * 20;
          b = 150 + depth * 16;
        } else {
          const nrm = t.normal(x, y);
          const lambert = clamp(nrm.nx * lx + nrm.ny * ly + nrm.nz * lz, 0, 1);
          const shade = 0.55 + lambert * 0.72;
          const c = tint((t.h[k] - lo) / span);
          r = c[0] * shade;
          g = c[1] * shade;
          b = c[2] * shade;
          // Darken the shoreline so banks read clearly.
          if (wd < 10) {
            const s = 1 - (wd / 10) * 0.35 - 0.1;
            r *= s;
            g *= s;
            b *= s;
          }
        }
        const o = k * 4;
        data[o] = r;
        data[o + 1] = g;
        data[o + 2] = b;
        data[o + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    this.ground = canvas;
    this.groundVersion = t.version;
  }

  draw(ctx: CanvasRenderingContext2D, width: number, height: number, blocks: readonly Block[]): void {
    const w = this.world;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#20242a';
    ctx.fillRect(0, 0, width, height);

    if (this.ground === null || (this.groundVersion !== w.terrain.version && --this.groundPending <= 0)) {
      this.bakeGround();
      this.groundPending = 30;
    }

    this.camera.applyTo(ctx, width, height);
    const view = this.camera.visibleBounds(width, height);

    if (this.layers.terrain && this.ground !== null) {
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(this.ground as CanvasImageSource, 0, 0, w.size, w.size);
    }

    if (this.layers.zoning) this.drawZoning(ctx);
    if (this.layers.blocks) this.drawBlocks(ctx, blocks);
    if (this.layers.roads) this.drawRoads(ctx, view);
    if (this.layers.buildings) this.drawBuildings(ctx, view, width, height);
    if (this.layers.strips) this.drawStrips(ctx);
    if (this.layers.occupancy) this.drawOccupancy(ctx, view);

    ctx.setTransform(1, 0, 0, 1, 0, 0);
  }

  private drawRoads(ctx: CanvasRenderingContext2D, view: { minX: number; minY: number; maxX: number; maxY: number }): void {
    const w = this.world;
    const roads = w.roads;
    const visible = [...roads.edges.values()].filter((e) => {
      const a = roads.pos(e.a);
      const b = roads.pos(e.b);
      return (
        Math.max(a.x, b.x) >= view.minX - 30 &&
        Math.min(a.x, b.x) <= view.maxX + 30 &&
        Math.max(a.y, b.y) >= view.minY - 30 &&
        Math.min(a.y, b.y) <= view.maxY + 30
      );
    });

    // Casing first, then surface, so junctions merge instead of stacking.
    ctx.lineCap = 'butt';
    ctx.strokeStyle = ROAD_CASING;
    for (const e of visible) {
      const c = ROAD_CLASSES[e.cls];
      ctx.lineWidth = c.roadWidth + c.sidewalk * 2;
      const a = roads.pos(e.a);
      const b = roads.pos(e.b);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }
    for (const e of visible) {
      const c = ROAD_CLASSES[e.cls];
      ctx.strokeStyle = e.isBridge ? BRIDGE_DECK : ROAD_SURFACE[e.cls];
      ctx.lineWidth = c.roadWidth;
      const a = roads.pos(e.a);
      const b = roads.pos(e.b);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }

    // A butt cap leaves a notch at every junction and a round cap overshoots
    // dead ends into the buildings; an explicit disc is correct for both.
    for (const n of roads.nodes.values()) {
      if (n.x < view.minX - 20 || n.x > view.maxX + 20 || n.y < view.minY - 20 || n.y > view.maxY + 20) continue;
      let widest = 0;
      let cls: keyof typeof ROAD_SURFACE = 'lane';
      for (const id of n.edges) {
        const e = roads.edge(id);
        if (ROAD_CLASSES[e.cls].roadWidth > widest) {
          widest = ROAD_CLASSES[e.cls].roadWidth;
          cls = e.cls;
        }
      }
      if (widest === 0) continue;
      ctx.fillStyle = ROAD_SURFACE[cls];
      ctx.beginPath();
      ctx.arc(n.x, n.y, widest / 2, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  private drawBuildings(
    ctx: CanvasRenderingContext2D,
    view: { minX: number; minY: number; maxX: number; maxY: number },
    width: number,
    height: number,
  ): void {
    const w = this.world;
    const zoom = this.camera.zoom;
    const showDetail = zoom > 0.75;
    // Compose the camera and the building transform by hand: one setTransform per
    // building instead of save/translate/rotate/restore matters at a few thousand.
    const tx = width / 2 - this.camera.x * zoom;
    const ty = height / 2 - this.camera.y * zoom;

    for (const b of w.buildings.values()) {
      const { box } = b;
      if (box.cx < view.minX - 40 || box.cx > view.maxX + 40 || box.cy < view.minY - 40 || box.cy > view.maxY + 40) continue;
      const t = typeById(b.typeId);
      const cos = Math.cos(box.rot) * zoom;
      const sin = Math.sin(box.rot) * zoom;
      ctx.setTransform(cos, sin, -sin, cos, box.cx * zoom + tx, box.cy * zoom + ty);
      const wdt = box.hw * 2;
      const dep = box.hh * 2;

      if (showDetail) {
        // A cheap fake extrusion toward the light previews the 3D intent.
        const lift = Math.min(t.level, 5) * 0.9;
        ctx.fillStyle = 'rgba(0,0,0,0.28)';
        ctx.fillRect(-box.hw + lift, -box.hh + lift, wdt, dep);
      }
      ctx.fillStyle = buildingFill(b.zone, t.level);
      ctx.fillRect(-box.hw, -box.hh, wdt, dep);
      if (showDetail) {
        ctx.strokeStyle = buildingStroke(b.zone, t.level);
        ctx.lineWidth = 0.35;
        ctx.strokeRect(-box.hw, -box.hh, wdt, dep);
      }

      if (showDetail && zoom > 1.1) {
        ctx.setTransform(zoom, 0, 0, zoom, tx, ty);
        // Mark the street-facing edge — invaluable for checking orientation.
        const fx = Math.cos(b.facing);
        const fy = Math.sin(b.facing);
        const px = -fy;
        const py = fx;
        ctx.strokeStyle = 'rgba(30,30,30,0.55)';
        ctx.lineWidth = 0.7;
        ctx.beginPath();
        ctx.moveTo(box.cx - fx * box.hh - px * box.hw, box.cy - fy * box.hh - py * box.hw);
        ctx.lineTo(box.cx - fx * box.hh + px * box.hw, box.cy - fy * box.hh + py * box.hw);
        ctx.stroke();
      }
    }
    this.camera.applyTo(ctx, width, height);
  }

  private drawBlocks(ctx: CanvasRenderingContext2D, blocks: readonly Block[]): void {
    for (const b of blocks) {
      if (b.poly.length < 3) continue;
      const heat = clamp(b.interiorScore / 4000, 0, 1);
      ctx.fillStyle = `rgba(255,${Math.round(200 - heat * 190)},60,${0.1 + heat * 0.3})`;
      ctx.strokeStyle = 'rgba(255,255,255,0.5)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(b.poly[0].x, b.poly[0].y);
      for (let i = 1; i < b.poly.length; i++) ctx.lineTo(b.poly[i].x, b.poly[i].y);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      if (b.deepPoint !== null) {
        ctx.fillStyle = 'rgba(255,80,80,0.9)';
        ctx.beginPath();
        ctx.arc(b.deepPoint.x, b.deepPoint.y, 2.5, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  private drawStrips(ctx: CanvasRenderingContext2D): void {
    const w = this.world;
    for (const s of w.strips.values()) {
      const sx = s.a.x + Math.cos(s.angle) * s.clearStart;
      const sy = s.a.y + Math.sin(s.angle) * s.clearStart;
      const ex = s.a.x + Math.cos(s.angle) * (s.length - s.clearEnd);
      const ey = s.a.y + Math.sin(s.angle) * (s.length - s.clearEnd);
      ctx.strokeStyle = 'rgba(255,230,80,0.85)';
      ctx.lineWidth = 0.8;
      ctx.beginPath();
      ctx.moveTo(sx, sy);
      ctx.lineTo(ex, ey);
      ctx.stroke();
      ctx.strokeStyle = 'rgba(255,230,80,0.3)';
      ctx.beginPath();
      ctx.moveTo(ex, ey);
      ctx.lineTo(ex + s.normal.x * s.maxDepth, ey + s.normal.y * s.maxDepth);
      ctx.stroke();
    }
  }

  private drawZoning(ctx: CanvasRenderingContext2D): void {
    const w = this.world;
    const t = w.town;
    ctx.save();
    ctx.globalAlpha = 0.22;
    for (const [frac, color] of [
      [CONFIG.zoning.coreFraction, '#4a90d9'],
      [CONFIG.zoning.industryFraction, '#d99a4a'],
      [1, '#7ab55c'],
    ] as [number, string][]) {
      ctx.strokeStyle = color;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(t.center.x, t.center.y, t.radius * frac, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();
  }

  private drawOccupancy(ctx: CanvasRenderingContext2D, view: { minX: number; minY: number; maxX: number; maxY: number }): void {
    const w = this.world;
    ctx.save();
    ctx.globalAlpha = 0.4;
    for (const o of w.occ.all()) {
      if (o.box.cx < view.minX - 60 || o.box.cx > view.maxX + 60) continue;
      if (o.box.cy < view.minY - 60 || o.box.cy > view.maxY + 60) continue;
      ctx.fillStyle = o.kind === 1 ? '#ff5566' : o.kind === 2 ? '#ffd24a' : '#55aaff';
      const c = obbCorners(o.box);
      ctx.beginPath();
      ctx.moveTo(c[0].x, c[0].y);
      for (let i = 1; i < 4; i++) ctx.lineTo(c[i].x, c[i].y);
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
  }

  /** Marks a set of invariant violations so they can be found on screen. */
  drawViolations(
    ctx: CanvasRenderingContext2D,
    width: number,
    height: number,
    violations: readonly { x: number; y: number }[],
  ): void {
    if (violations.length === 0) return;
    this.camera.applyTo(ctx, width, height);
    ctx.strokeStyle = '#ff2d55';
    ctx.lineWidth = 2 / this.camera.zoom;
    for (const v of violations) {
      ctx.beginPath();
      ctx.arc(v.x, v.y, 14, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  }
}


