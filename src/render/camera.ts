import { CONFIG } from '../config';
import { clamp, type Vec2 } from '../core/vec';

/** Pan/zoom camera. All drawing happens in world units via `applyTo`. */
export class Camera {
  x: number;
  y: number;
  /** Screen pixels per world metre. */
  zoom: number;

  constructor(x: number, y: number, zoom: number) {
    this.x = x;
    this.y = y;
    this.zoom = zoom;
  }

  worldToScreen(p: Vec2, w: number, h: number): Vec2 {
    return { x: (p.x - this.x) * this.zoom + w / 2, y: (p.y - this.y) * this.zoom + h / 2 };
  }

  screenToWorld(p: Vec2, w: number, h: number): Vec2 {
    return { x: (p.x - w / 2) / this.zoom + this.x, y: (p.y - h / 2) / this.zoom + this.y };
  }

  visibleBounds(w: number, h: number): { minX: number; minY: number; maxX: number; maxY: number } {
    const hw = w / 2 / this.zoom;
    const hh = h / 2 / this.zoom;
    return { minX: this.x - hw, minY: this.y - hh, maxX: this.x + hw, maxY: this.y + hh };
  }

  applyTo(ctx: CanvasRenderingContext2D, w: number, h: number): void {
    ctx.setTransform(this.zoom, 0, 0, this.zoom, w / 2 - this.x * this.zoom, h / 2 - this.y * this.zoom);
  }

  /** Zoom about a fixed screen point, so the world under the cursor stays put. */
  zoomAt(screen: Vec2, factor: number, w: number, h: number): void {
    const before = this.screenToWorld(screen, w, h);
    this.zoom = clamp(this.zoom * factor, CONFIG.render.minZoom, CONFIG.render.maxZoom);
    const after = this.screenToWorld(screen, w, h);
    this.x += before.x - after.x;
    this.y += before.y - after.y;
  }
}
