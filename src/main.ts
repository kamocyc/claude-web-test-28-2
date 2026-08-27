import './ui/style.css';
import { hashSeed } from './core/rng';
import { checkInvariants, type Violation } from './sim/invariants';
import { refreshCoverage } from './sim/metrics';
import { Simulation } from './sim/town';
import { DEFAULT_LAYERS, Renderer, type Layers } from './render/renderer';
import { Hud } from './ui/hud';
import { World } from './world/world';

const canvas = document.getElementById('view') as HTMLCanvasElement;
const ctx = canvas.getContext('2d') as CanvasRenderingContext2D;
const hudRoot = document.getElementById('hud') as HTMLElement;

let seedText = new URLSearchParams(location.search).get('seed') ?? 'transport-fever';
let world = new World(hashSeed(seedText));
let sim = new Simulation(world);
let renderer = new Renderer(world);
let layers: Layers = { ...DEFAULT_LAYERS };
let playing = true;
let speed = 4;
let violations: Violation[] = [];

const hud = new Hud(hudRoot, layers, seedText, {
  onPlayPause: () => {
    playing = !playing;
    hud.setPlaying(playing);
  },
  onStep: () => {
    playing = false;
    hud.setPlaying(false);
    sim.step();
  },
  onSpeed: (m) => {
    speed = m;
    hud.setSpeed(m);
  },
  onRegenerate: (text) => {
    seedText = text;
    regenerate();
  },
  onLayer: (key, on) => {
    layers[key] = on;
    renderer.layers = layers;
  },
  onCheck: () => {
    sim.rebuildBlocks();
    refreshCoverage(world);
    violations = checkInvariants(world);
    hud.setCheckResult(violations.length);
  },
  onRunTo: (tick) => {
    const target = Math.max(world.tick, Math.min(tick, world.tick + 200_000));
    while (world.tick < target) sim.step();
  },
});
hud.setPlaying(playing);
hud.setSpeed(speed);

function regenerate(): void {
  const keepCamera = renderer.camera;
  world = new World(hashSeed(seedText));
  sim = new Simulation(world);
  renderer = new Renderer(world);
  renderer.layers = layers;
  renderer.camera.zoom = keepCamera.zoom;
  violations = [];
}

function resize(): void {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = Math.floor(window.innerWidth * dpr);
  canvas.height = Math.floor(window.innerHeight * dpr);
  canvas.style.width = `${window.innerWidth}px`;
  canvas.style.height = `${window.innerHeight}px`;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.scale(dpr, dpr);
}
window.addEventListener('resize', resize);
resize();

// ------------------------------------------------------------------ input

let dragging = false;
let lastX = 0;
let lastY = 0;
canvas.addEventListener('pointerdown', (e) => {
  dragging = true;
  lastX = e.clientX;
  lastY = e.clientY;
  canvas.classList.add('dragging');
  canvas.setPointerCapture(e.pointerId);
});
canvas.addEventListener('pointermove', (e) => {
  if (!dragging) return;
  renderer.camera.x -= (e.clientX - lastX) / renderer.camera.zoom;
  renderer.camera.y -= (e.clientY - lastY) / renderer.camera.zoom;
  lastX = e.clientX;
  lastY = e.clientY;
});
const endDrag = (): void => {
  dragging = false;
  canvas.classList.remove('dragging');
};
canvas.addEventListener('pointerup', endDrag);
canvas.addEventListener('pointercancel', endDrag);
canvas.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault();
    renderer.camera.zoomAt(
      { x: e.clientX, y: e.clientY },
      Math.exp(-e.deltaY * 0.0015),
      window.innerWidth,
      window.innerHeight,
    );
  },
  { passive: false },
);
window.addEventListener('keydown', (e) => {
  if (e.code === 'Space') {
    e.preventDefault();
    playing = !playing;
    hud.setPlaying(playing);
  }
});

// ------------------------------------------------------------------ loop

let lastFrame = performance.now();
let fps = 60;

function frame(now: number): void {
  const dt = now - lastFrame;
  lastFrame = now;
  fps = fps * 0.9 + (1000 / Math.max(dt, 1)) * 0.1;

  if (playing) {
    // The speed multiplier runs more steps; it never enlarges the per-step
    // budgets. That keeps 16x and 1x producing the identical world.
    for (let i = 0; i < speed; i++) sim.step();
  }

  // Block extraction is only needed for the debug overlay; the simulation
  // rebuilds them on its own schedule.
  if (layers.blocks) sim.rebuildBlocks();
  const w = window.innerWidth;
  const h = window.innerHeight;
  renderer.draw(ctx, w, h, sim.blocks);
  if (violations.length > 0) renderer.drawViolations(ctx, w, h, violations);
  hud.update(world, fps);
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

// Handy when debugging from the console.
Object.assign(window as unknown as Record<string, unknown>, {
  city: () => ({ world, sim, renderer }),
});
