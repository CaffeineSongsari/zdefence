/**
 * 잔열: AFTERHEAT — world renderer.
 * Owned by: World/Thermal render team (manager).
 *
 * Render order (CONTRACTS 짠4):
 *   terrain cache ??decals ??ground overlays / heat zones ??depth-sorted
 *   structures + base + enemies + defenders ??air FX ??bloom composite ?? *   thermal post (scanlines, grain, vignette, camera HUD markers) ??shake.
 */

import {
  ABILITY_DEFS,
  BARRICADE_TIERS,
  BASE_CENTER,
  DEFENDER_ANCHORS,
  DEFENDER_RANGE,
  GRID_H,
  GRID_W,
  TOWERS,
  getDefenderCount,
} from '../game/config';
import { TOWER_PADS } from '../game/map';
import type {
  Barricade,
  CellCoord,
  Enemy,
  GameEvent,
  GameState,
  RenderEffects,
  RenderOverlay,
  Tower,
  TowerType,
  Vec2,
} from '../game/types';
import { CharacterRenderer, type CharacterDrawContext } from './characters';
import type { StructureDrawOpts, StructureEnv } from './contracts';
import { FxSystem } from './fx';
import { THERMAL, clamp, clamp01, rgba } from './palette';
import {
  createProjection,
  pickCellAt,
  pickWorldAt,
  traceGroundCircle,
  type Projection,
} from './projection';
import {
  advanceReticleInto,
  computeReticleLayout,
  drawReticle,
  drawTargetLock,
  fillTargetLock,
  selectPriorityTarget,
  type ReticleDrawParams,
  type TargetLockInfo,
} from './reticle';
import {
  ACTOR_SCALE,
  createShowcaseHorde,
  resetShowcaseHorde,
  syncShowcaseHorde,
  type ShowcaseHorde,
} from './showcase';
import { StructureRenderer } from './structures';
import { TerrainRenderer } from './terrain';
import { ThermalPost } from './thermal';

const DEFAULT_EFFECTS: RenderEffects = { grain: true, shake: true, reducedMotion: false };
const MAX_SLOTS = Math.max(1, DEFENDER_ANCHORS.length);
const BARRICADE_GHOST_MAX_HP = BARRICADE_TIERS[1].maxHp;
const TOWER_GHOST_RANGE_FALLBACK = 4;
const BLOOM_STRENGTH = 1.3;
/** Pod-feed exposure curves (FB-31/FB-33): self-'screen' shoulder + trim. */
const GRADE_SCREEN_SPARSE = 0.9;
const GRADE_SCREEN_DENSE = 0.77;
const GRADE_TRIM_TITLE = 0.14;
const GRADE_TRIM_SPARSE = 0.08;
/** Alive infected count over which the feed stops down (W1 ~13 -> 0, W12 ~47 -> 1). */
const EXPO_SPARSE_ENEMIES = 14;
const EXPO_DENSE_ENEMIES = 32;
/** Normal-play character scale multipliers on projection.tilePx (횞 actorScale 1.3 in CharacterRenderer). */
const ENEMY_TILE_MULT = 1.46;
const DEFENDER_TILE_MULT = 0.96;
const SHOWCASE_TILE_MULT = 2.36;

/* Hoisted line-dash arrays (no per-frame array allocation). */
const DASH_HOVER_INVALID: number[] = [4, 4];
const DASH_RANGE_HOVER: number[] = [7, 6];
const DASH_RANGE_SELECTED: number[] = [8, 5];
const DASH_BREACH: number[] = [7, 5];
const DASH_FLARE: number[] = [12, 7];
const DASH_OVERDRIVE: number[] = [3, 7];
const DASH_SENSOR: number[] = [3, 5];

/** Layer order (CONTRACTS 짠4 + concept pod feed: ambient smoke, reticle top pass). */
export const RENDERER_LAYER_ORDER = [
  'terrain',
  'ambient',
  'decals',
  'groundFx',
  'groundOverlays',
  'world',
  'airFx',
  'bloom',
  'thermalPost',
  'topOverlays',
  'reticle',
] as const;

interface DrawEntry {
  kind: 'base' | 'barricade' | 'tower' | 'enemy' | 'defender' | 'ghost';
  sortY: number;
  barricade: Barricade | null;
  tower: Tower | null;
  enemy: Enemy | null;
  slot: number;
}

function makeEntry(): DrawEntry {
  return { kind: 'base', sortY: 0, barricade: null, tower: null, enemy: null, slot: 0 };
}

const SORT_BY_Y = (a: DrawEntry, b: DrawEntry): number => a.sortY - b.sortY;

/** Ground-plane screen X/Y without allocating a point object. */
function projX(proj: Projection, x: number, y: number): number {
  return proj.originX + proj.tilePx * (x * proj.ex.x + y * proj.ey.x);
}
function projY(proj: Projection, x: number, y: number, zPx = 0): number {
  return proj.originY + proj.tilePx * (x * proj.ex.y + y * proj.ey.y) - zPx;
}

function bracketCorner(
  ctx: CanvasRenderingContext2D,
  px: number,
  py: number,
  n1x: number,
  n1y: number,
  n2x: number,
  n2y: number,
  frac: number,
): void {
  ctx.moveTo(px + (n1x - px) * frac, py + (n1y - py) * frac);
  ctx.lineTo(px, py);
  ctx.lineTo(px + (n2x - px) * frac, py + (n2y - py) * frac);
}

/** Trace a ground cell diamond directly from projection math (no temp allocations). */
function traceCell(
  ctx: CanvasRenderingContext2D,
  proj: Projection,
  cx: number,
  cy: number,
  inset = 0,
): void {
  const x0 = cx + inset;
  const x1 = cx + 1 - inset;
  const y0 = cy + inset;
  const y1 = cy + 1 - inset;
  const ox = proj.originX;
  const oy = proj.originY;
  const tp = proj.tilePx;
  const ex = proj.ex;
  const ey = proj.ey;
  ctx.moveTo(ox + tp * (x0 * ex.x + y0 * ey.x), oy + tp * (x0 * ex.y + y0 * ey.y));
  ctx.lineTo(ox + tp * (x1 * ex.x + y0 * ey.x), oy + tp * (x1 * ex.y + y0 * ey.y));
  ctx.lineTo(ox + tp * (x1 * ex.x + y1 * ey.x), oy + tp * (x1 * ex.y + y1 * ey.y));
  ctx.lineTo(ox + tp * (x0 * ex.x + y1 * ey.x), oy + tp * (x0 * ex.y + y1 * ey.y));
  ctx.closePath();
}

/** Four L-shaped corner brackets around a grid cell. */
function strokeCellBrackets(
  ctx: CanvasRenderingContext2D,
  proj: Projection,
  cx: number,
  cy: number,
  inset = 0,
  frac = 0.24,
): void {
  const a = inset;
  const b = 1 - inset;
  const ax = projX(proj, cx + a, cy + a);
  const ay = projY(proj, cx + a, cy + a);
  const bx = projX(proj, cx + b, cy + a);
  const by = projY(proj, cx + b, cy + a);
  const cx2 = projX(proj, cx + b, cy + b);
  const cy2 = projY(proj, cx + b, cy + b);
  const dx = projX(proj, cx + a, cy + b);
  const dy = projY(proj, cx + a, cy + b);
  ctx.beginPath();
  bracketCorner(ctx, ax, ay, bx, by, dx, dy, frac);
  bracketCorner(ctx, bx, by, cx2, cy2, ax, ay, frac);
  bracketCorner(ctx, cx2, cy2, dx, dy, bx, by, frac);
  bracketCorner(ctx, dx, dy, ax, ay, cx2, cy2, frac);
  ctx.stroke();
}

function hasCell(list: readonly CellCoord[] | undefined | null, x: number, y: number): boolean {
  if (!list) return false;
  for (let i = 0; i < list.length; i += 1) {
    const c = list[i];
    if (c && c.x === x && c.y === y) return true;
  }
  return false;
}

function isInsideCell(x: number, y: number): boolean {
  return x >= 0 && y >= 0 && x < GRID_W && y < GRID_H;
}

function padIndexAt(cx: number, cy: number): number {
  for (let i = 0; i < TOWER_PADS.length; i += 1) {
    const p = TOWER_PADS[i];
    if (p.cell.x === cx && p.cell.y === cy) return p.index;
  }
  return -1;
}

export class GameRenderer {
  private readonly canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D | null;
  private readonly terrain = new TerrainRenderer();
  private readonly structures = new StructureRenderer();
  private readonly fx = new FxSystem();
  private readonly thermal = new ThermalPost();
  private readonly characters = new CharacterRenderer();

  private viewW = 0;
  private viewH = 0;
  private dpr = 1;
  private proj: Projection | null = null;
  private dirty = true;
  private disposed = false;

  private resizeObserver: ResizeObserver | null = null;
  private readonly onWindowResize = (): void => {
    this.dirty = true;
  };

  /* Depth-sort pool (reused every frame). */
  private readonly entryPool: DrawEntry[] = [];
  private readonly activeEntries: DrawEntry[] = [];

  /* Defender muzzle flash timers, indexed by slot (0..4). */
  private readonly fireFlash = new Float32Array(MAX_SLOTS);
  /* Cached aim targets per defender slot. */
  private readonly aimScratch: Array<Vec2 | null> = new Array<Vec2 | null>(MAX_SLOTS).fill(null);
  private readonly aimPoints: Vec2[] = Array.from({ length: MAX_SLOTS }, () => ({ x: 0, y: 0 }));
  private readonly aimHas = new Uint8Array(MAX_SLOTS);

  /* Reusable ghost structures for placement preview. */
  private readonly ghostBarricade: Barricade = {
    id: -1,
    tier: 1,
    cell: { x: 0, y: 0 },
    x: 0,
    y: 0,
    hp: BARRICADE_GHOST_MAX_HP,
    maxHp: BARRICADE_GHOST_MAX_HP,
    totalInvested: 0,
  };
  private readonly ghostTower: Tower = {
    id: -1,
    type: 'pistol',
    level: 1,
    padIndex: -1,
    cell: { x: 0, y: 0 },
    x: 0,
    y: 0,
    cooldown: 0,
    targetId: null,
    angle: Math.PI,
    ramp: 0,
    totalInvested: 0,
  };

  private shakeOffX = 0;
  private shakeOffY = 0;

  /* Reusable per-frame objects (avoid per-frame allocations / GC churn). */
  private frameProj: Projection | null = null;
  private readonly projectFn = (x: number, y: number, zPx = 0): { x: number; y: number } => {
    const p = this.frameProj;
    if (!p) return { x: 0, y: 0 };
    return p.project(x, y, zPx);
  };
  private readonly structEnv: StructureEnv = {
    ctx: null as unknown as CanvasRenderingContext2D,
    glowCtx: null,
    proj: null as unknown as Projection,
    time: 0,
  };
  private readonly charCmd: CharacterDrawContext & { actorScale: number } = {
    ctx: null as unknown as CanvasRenderingContext2D,
    glowCtx: null,
    time: 0,
    dt: 0,
    project: this.projectFn,
    tilePx: 40,
    reducedMotion: false,
    actorScale: ACTOR_SCALE,
  };
  private readonly optsNormal: StructureDrawOpts = { selected: false };
  private readonly optsHovered: StructureDrawOpts = { selected: false, hovered: true };
  private readonly optsSelected: StructureDrawOpts = { selected: true };
  private readonly optsGhost: StructureDrawOpts = { ghost: true };

  /* Concept title showcase horde (synthetic, independent of game state). */
  private readonly showcase: ShowcaseHorde = createShowcaseHorde();
  private wasAttract: boolean | null = null;

  /* Reticle tracking + target lock (combat / prep / attract). */
  private retX = 0;
  private retY = 0;
  private retInit = false;
  private readonly retScratch: Vec2 = { x: 0, y: 0 };
  private retLayout = computeReticleLayout(1280, 720);
  private readonly lockScratch: TargetLockInfo = {
    x: 0,
    y: 0,
    radiusPx: 20,
    type: 'walker',
    hpRatio: 1,
    label: 'WALKER',
  };
  private lockEnemyId: number | null = null;
  private lockInfo: TargetLockInfo | null = null;
  private lockPct = -1;
  private lockLabel = '';
  private lockTagText = '';
  private readonly reticleParams: ReticleDrawParams = {
    layout: this.retLayout,
    cx: 0,
    cy: 0,
    time: 0,
    reduced: false,
    mode: 'prep',
    targetLabel: null,
  };

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false }) ?? canvas.getContext('2d');
    if (typeof ResizeObserver !== 'undefined' && typeof ResizeObserver === 'function') {
      this.resizeObserver = new ResizeObserver(this.onWindowResize);
      try {
        this.resizeObserver.observe(canvas);
      } catch {
        this.resizeObserver = null;
      }
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('resize', this.onWindowResize);
    }
    this.ensureSize(true);
  }

  reset(_state: Readonly<GameState>): void {
    if (this.disposed) return;
    this.characters.reset();
    this.structures.reset();
    this.fx.reset();
    this.terrain.reset();
    this.thermal.reset();
    this.fireFlash.fill(0);
    this.aimHas.fill(0);
    for (let i = 0; i < MAX_SLOTS; i += 1) this.aimScratch[i] = null;
    this.shakeOffX = 0;
    this.shakeOffY = 0;
    resetShowcaseHorde(this.showcase);
    this.wasAttract = null;
    this.retInit = false;
    this.lockEnemyId = null;
    this.lockInfo = null;
    if (this.proj && this.viewW > 0 && this.viewH > 0) {
      this.rebuildCaches();
    }
  }

  handleEvents(events: readonly GameEvent[]): void {
    if (this.disposed || !events || events.length === 0) return;
    this.characters.handleEvents(events);
    this.structures.handleEvents(events);
    this.fx.handleEvents(events);
    for (let i = 0; i < events.length; i += 1) {
      const ev = events[i];
      if (ev && ev.type === 'defenderShot') {
        const slot = ev.slot | 0;
        if (slot >= 0 && slot < MAX_SLOTS) this.fireFlash[slot] = 1;
      }
    }
  }

  render(
    state: Readonly<GameState>,
    overlay: RenderOverlay,
    timeSec: number,
    dtSec: number,
  ): void {
    if (this.disposed) return;
    this.ensureSize(false);
    const ctx = this.ctx;
    const proj = this.proj;
    if (!ctx || !proj) return;

    const viewW = this.viewW;
    const viewH = this.viewH;
    const dpr = this.dpr;
    const time = Number.isFinite(timeSec) ? timeSec : 0;
    const dt = clamp01(Number.isFinite(dtSec) ? dtSec : 0);
    const effects: RenderEffects = overlay?.effects ?? DEFAULT_EFFECTS;
    const reduced = !!effects.reducedMotion;
    const attract = overlay?.attractMode === true;

    /* Entering/leaving the title showcase starts from a clean synthetic stage. */
    if (this.wasAttract === null) this.wasAttract = attract;
    if (this.wasAttract !== attract) {
      this.characters.reset();
      this.fx.reset();
      this.lockEnemyId = null;
      this.lockInfo = null;
      this.retInit = false;
      if (attract) resetShowcaseHorde(this.showcase);
      this.wasAttract = attract;
    }

    if (attract) {
      syncShowcaseHorde(this.showcase, viewW, viewH, proj, time, dt, reduced);
    }
    const activeState: Readonly<GameState> = attract ? this.showcase.state : state;

    /* Reticle focus / target lock before FX so target pulses can spawn. */
    this.updateReticleFocus(activeState, overlay, state, proj, time, dt, effects, attract);

    /* Defender flash decay (~0.1s). */
    const decay = dt > 0 ? dt / 0.1 : 0;
    for (let i = 0; i < MAX_SLOTS; i += 1) {
      const v = this.fireFlash[i];
      if (v > 0) this.fireFlash[i] = v > decay ? v - decay : 0;
    }

    /* Character sync once per frame (synthetic showcase state in attract mode).
     * In title + reducedMotion, freeze the character animation clock so the
     * showcase is a still image (FB-35). */
    const freezeChars = attract && reduced;
    this.characters.sync(activeState, freezeChars ? 0 : time, freezeChars ? 0 : dt);

    /* FX logic update (timers, crawling blood trails, particle physics). */
    this.fx.update(dt, activeState, proj, time, effects);

    /* Clear & return low-res glow buffer (CSS px transform). */
    const glowCtx = this.thermal.beginGlow();

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = THERMAL.void;
    ctx.fillRect(0, 0, viewW, viewH);

    /* Camera shake (only with effects.shake && !reducedMotion, never in attract mode). */
    let sx = 0;
    let sy = 0;
    if (!attract && effects.shake && !reduced && this.fx.shakeIntensity() > 0.001) {
      const off = this.fx.getShakeOffset(time);
      sx = off.x;
      sy = off.y;
    }
    this.shakeOffX = sx;
    this.shakeOffY = sy;

    ctx.save();
    try {
      if (sx !== 0 || sy !== 0) ctx.translate(sx, sy);

      /* 1. Static scorched terrain cache. */
      this.terrain.draw(ctx);

      /* 1b. Optional animated ambient smoke / embers (terrain module). */
      const ambientTerrain = this.terrain as TerrainRenderer & {
        drawAmbient?: (
          c: CanvasRenderingContext2D,
          p: Projection,
          t: number,
          rm: boolean,
        ) => void;
      };
      if (typeof ambientTerrain.drawAmbient === 'function') {
        ambientTerrain.drawAmbient(ctx, proj, time, reduced);
      }

      /* 2. Persistent decals (crimson blood / scorch / crawling drag marks). */
      this.fx.drawDecals(ctx);

      /* 3. Ground FX + placement/path/range sensor markers (gameplay only). */
      if (!attract) {
        this.fx.drawGround(ctx, proj, state, time);
        this.drawGroundOverlays(ctx, state, overlay, proj, time, effects);

        /* 4. Depth-sorted world: base, barricades, towers, ghost, enemies, defenders. */
        this.drawWorld(ctx, glowCtx, state, overlay, proj, time, dt, effects);
      } else {
        /* 4a. Title showcase horde (real CharacterRenderer, synthetic enemies). */
        this.drawShowcaseWorld(ctx, glowCtx, proj, time, dt, effects);
      }

      /* 5. Air FX: projectiles, tracers, explosions, gibs, afterimages, particles. */
      this.fx.drawAir(ctx, glowCtx, proj, activeState, time);

      /* 6. Bloom composite (inside shake transform so glow shakes with world). */
      this.thermal.compositeGlow(ctx, attract ? 1.3 : BLOOM_STRENGTH);
    } finally {
      ctx.restore();
    }

    /* 6b. Pod-feed exposure / highlight shoulder (FB-31 + FB-33).
     *     A self-'screen' pass is a soft-clamp tone curve (no hard additive
     *     clip): shadows open gently, midtones lift, and highlights roll off
     *     toward white so body mottle, dark crevices and limb separation
     *     survive. Exposure is load-aware like a pod-camera auto-iris — dense
     *     infected clusters stop down to a gentler shoulder (0.80) so crowds
     *     never boil into white blobs, sparse waves open up (1.0 + a small
     *     trim) and the title feed uses the brightest trim. Drawn before
     *     grain/HUD/reticle; 1–2 full-view blits keep DPR2 cost down (FB-37). */
    const enemiesAlive = Array.isArray(activeState.enemies) ? activeState.enemies.length : 0;
    const load = attract
      ? 0
      : clamp01((enemiesAlive - EXPO_SPARSE_ENEMIES) / (EXPO_DENSE_ENEMIES - EXPO_SPARSE_ENEMIES));
    const screenK = attract
      ? 1
      : GRADE_SCREEN_SPARSE + (GRADE_SCREEN_DENSE - GRADE_SCREEN_SPARSE) * load;
    const trimK = attract ? GRADE_TRIM_TITLE : GRADE_TRIM_SPARSE * (1 - load);
    const canvas = ctx.canvas;
    if (canvas && canvas.width > 0 && canvas.height > 0 && typeof ctx.drawImage === 'function') {
      ctx.save();
      try {
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.globalCompositeOperation = 'screen';
        ctx.globalAlpha = screenK;
        ctx.drawImage(canvas, 0, 0, canvas.width, canvas.height, 0, 0, viewW, viewH);
        if (trimK > 0.005) {
          ctx.globalCompositeOperation = 'lighter';
          ctx.globalAlpha = trimK;
          ctx.drawImage(canvas, 0, 0, canvas.width, canvas.height, 0, 0, viewW, viewH);
        }
      } catch {
        /* exposure grade is optional */
      } finally {
        try {
          ctx.restore();
        } catch {
          /* ignore */
        }
      }
    }

    /* 7. Thermal pod-feed post (grain, scanlines, glitches, vignette, telemetry, letterbox).
     *    Canvas telemetry blocks are title-only; gameplay relies on DOM `.telemetry`. */
    this.thermal.applyPost(ctx, viewW, viewH, time, effects, activeState, attract);

    /* 8. Top overlays: gameplay markers above the feed, then the large reticle. */
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (!attract) this.drawTopOverlays(ctx, state, overlay, proj, time, effects);
    this.drawReticleStage(ctx, state, time, effects, attract);

    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
  }

  pickCell(clientX: number, clientY: number): CellCoord | null {
    if (this.disposed) return null;
    this.ensureSize(false);
    const proj = this.proj;
    if (!proj) return null;
    const css = this.clientToCss(clientX, clientY);
    if (!css) return null;
    return pickCellAt(proj, css.x, css.y);
  }

  pickWorld(clientX: number, clientY: number): Vec2 | null {
    if (this.disposed) return null;
    this.ensureSize(false);
    const proj = this.proj;
    if (!proj) return null;
    const css = this.clientToCss(clientX, clientY);
    if (!css) return null;
    return pickWorldAt(proj, css.x, css.y);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.resizeObserver) {
      try {
        this.resizeObserver.disconnect();
      } catch {
        /* ignore */
      }
      this.resizeObserver = null;
    }
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('resize', this.onWindowResize);
    }
    this.terrain.dispose();
    this.structures.dispose();
    this.fx.dispose();
    this.thermal.dispose();
    this.characters.reset();
    this.activeEntries.length = 0;
    this.ctx = null;
    this.proj = null;
  }

  /* ------------------------------------------------------------------ */
  /* Sizing / projection                                                 */
  /* ------------------------------------------------------------------ */

  private rebuildCaches(): void {
    const proj = this.proj;
    if (!proj) return;
    this.retLayout = computeReticleLayout(this.viewW, this.viewH);
    this.reticleParams.layout = this.retLayout;
    this.terrain.rebuild(proj, this.viewW, this.viewH, this.dpr);
    this.fx.resize(this.viewW, this.viewH, this.dpr, proj);
    this.thermal.resize(this.viewW, this.viewH, this.dpr);
  }

  private ensureSize(force: boolean): void {
    if (this.disposed) return;
    let cssW = 0;
    let cssH = 0;
    if (typeof this.canvas.getBoundingClientRect === 'function') {
      const rect = this.canvas.getBoundingClientRect();
      cssW = rect.width;
      cssH = rect.height;
    }
    if (!(cssW > 0)) cssW = this.canvas.clientWidth || 1280;
    if (!(cssH > 0)) cssH = this.canvas.clientHeight || 720;
    const rawDpr = typeof window !== 'undefined' && window.devicePixelRatio ? window.devicePixelRatio : 1;
    const dpr = Math.min(2, Math.max(1, rawDpr));

    if (
      !force &&
      !this.dirty &&
      this.proj &&
      Math.abs(cssW - this.viewW) < 0.5 &&
      Math.abs(cssH - this.viewH) < 0.5 &&
      dpr === this.dpr
    ) {
      return;
    }
    this.dirty = false;
    this.viewW = cssW;
    this.viewH = cssH;
    this.dpr = dpr;
    const pw = Math.max(1, Math.round(cssW * dpr));
    const ph = Math.max(1, Math.round(cssH * dpr));
    if (this.canvas.width !== pw || this.canvas.height !== ph) {
      this.canvas.width = pw;
      this.canvas.height = ph;
    }
    if (!this.ctx) {
      this.ctx = this.canvas.getContext('2d', { alpha: false }) ?? this.canvas.getContext('2d');
    }
    this.proj = createProjection(cssW, cssH);
    this.rebuildCaches();
  }

  private clientToCss(clientX: number, clientY: number): Vec2 | null {
    if (!this.canvas || typeof this.canvas.getBoundingClientRect !== 'function') return null;
    const rect = this.canvas.getBoundingClientRect();
    if (!(rect.width > 0) || !(rect.height > 0)) return null;
    const x = ((clientX - rect.left) / rect.width) * this.viewW;
    const y = ((clientY - rect.top) / rect.height) * this.viewH;
    if (x < -1 || y < -1 || x > this.viewW + 1 || y > this.viewH + 1) return null;
    return { x, y };
  }

  /* ------------------------------------------------------------------ */
  /* Concept reticle tracking + title showcase world                      */
  /* ------------------------------------------------------------------ */

  private updateReticleFocus(
    activeState: Readonly<GameState>,
    overlay: RenderOverlay,
    realState: Readonly<GameState>,
    proj: Projection,
    _time: number,
    dt: number,
    effects: RenderEffects,
    attract: boolean,
  ): void {
    void effects;
    const viewW = this.viewW;
    const viewH = this.viewH;
    const layout = this.retLayout;
    let focusX: number | null = null;
    let focusY: number | null = null;
    let rate = 4.5;

    if (attract) {
      /* Fixed center in the title showcase. */
      focusX = layout.cx;
      focusY = layout.cy;
      rate = 12;
      this.clearLock();
    } else if (realState.phase === 'prep') {
      this.clearLock();
      const pw = overlay?.pointerWorld;
      const hc = overlay?.hoverCell;
      if (pw && Number.isFinite(pw.x) && Number.isFinite(pw.y)) {
        focusX = projX(proj, pw.x, pw.y);
        focusY = projY(proj, pw.x, pw.y);
      } else if (hc && isInsideCell(hc.x, hc.y)) {
        focusX = projX(proj, hc.x + 0.5, hc.y + 0.5);
        focusY = projY(proj, hc.x + 0.5, hc.y + 0.5);
      }
      rate = 5.0;
    } else if (realState.phase === 'combat') {
      const target = selectPriorityTarget(activeState.enemies);
      if (target) {
        const lock = fillTargetLock(this.lockScratch, target, proj, ACTOR_SCALE * ENEMY_TILE_MULT);
        this.lockInfo = lock;
        focusX = lock.x;
        focusY = lock.y - lock.radiusPx * 0.45;
        const pct = Math.round(lock.hpRatio * 100);
        const newTarget = this.lockEnemyId !== target.id;
        if (newTarget || pct !== this.lockPct || lock.label !== this.lockLabel || this.lockTagText === '') {
          this.lockPct = pct;
          this.lockLabel = lock.label;
          this.lockTagText = `${lock.label} ${pct}%`;
        }
        if (newTarget) {
          this.lockEnemyId = target.id;
          const fxSys = this.fx as FxSystem & {
            pulseTarget?: (x: number, y: number, radiusTiles?: number) => void;
          };
          if (typeof fxSys.pulseTarget === 'function') {
            fxSys.pulseTarget(target.x, target.y, target.radius * 1.7 + 0.25);
          }
        }
        rate = 2.6;
      } else {
        this.clearLock();
        rate = 2.2;
      }
    } else {
      this.clearLock();
      rate = 2.2;
    }

    /* Gentle focus-offset tracking (allocation-free). */
    const centerX = viewW / 2;
    const centerY = viewH / 2;
    let desX = centerX;
    let desY = centerY;
    if (focusX !== null && focusY !== null && Number.isFinite(focusX) && Number.isFinite(focusY)) {
      desX = centerX + clamp((focusX - centerX) * 0.5, -viewW * 0.14, viewW * 0.14);
      desY = centerY + clamp((focusY - centerY) * 0.5, -viewH * 0.07, viewH * 0.07);
    }
    /* Keep the large circle mostly on-screen even when the lock is near an edge. */
    const marginX = layout.radius * 0.55;
    const marginY = layout.radius * 0.55;
    const dx = clamp(desX, marginX, viewW - marginX);
    const dy = clamp(desY, Math.max(marginY, 24), viewH - Math.max(marginY, 24));
    if (!this.retInit) {
      this.retX = dx;
      this.retY = dy;
      this.retInit = true;
      return;
    }
    this.retScratch.x = this.retX;
    this.retScratch.y = this.retY;
    advanceReticleInto(this.retScratch, dx, dy, dt, rate, dt <= 0);
    this.retX = this.retScratch.x;
    this.retY = this.retScratch.y;
  }

  private clearLock(): void {
    this.lockEnemyId = null;
    this.lockInfo = null;
    this.lockPct = -1;
    this.lockLabel = '';
    this.lockTagText = '';
  }

  private drawShowcaseWorld(
    ctx: CanvasRenderingContext2D,
    glowCtx: CanvasRenderingContext2D | null,
    proj: Projection,
    time: number,
    dt: number,
    effects: RenderEffects,
  ): void {
    const entries = this.activeEntries;
    entries.length = 0;
    const actors = this.showcase.actors;
    for (let i = 0; i < actors.length; i += 1) {
      const e = actors[i].enemy;
      this.pushEntry('enemy', projY(proj, e.x, e.y), null, null, e, -1);
    }
    entries.sort(SORT_BY_Y);
    this.frameProj = proj;
    const charCmd = this.charCmd;
    charCmd.ctx = ctx;
    charCmd.glowCtx = glowCtx;
    /* reducedMotion title showcase: freeze the animation clock (still heap). */
    charCmd.time = effects.reducedMotion ? 0 : time;
    charCmd.dt = effects.reducedMotion ? 0 : dt;
    charCmd.tilePx = proj.tilePx * SHOWCASE_TILE_MULT;
    charCmd.reducedMotion = !!effects.reducedMotion;
    charCmd.actorScale = ACTOR_SCALE;
    for (let i = 0; i < entries.length; i += 1) {
      const e = entries[i].enemy;
      if (e) this.characters.drawEnemy(charCmd, e, this.showcase.state);
    }
  }

  private drawReticleStage(
    ctx: CanvasRenderingContext2D,
    state: Readonly<GameState>,
    time: number,
    effects: RenderEffects,
    attract: boolean,
  ): void {
    const reduced = !!effects.reducedMotion;
    const mode = attract ? 'attract' : state.phase === 'combat' ? 'combat' : 'prep';
    const lock = !attract ? this.lockInfo : null;
    const rp = this.reticleParams;
    rp.layout = this.retLayout;
    rp.cx = this.retX;
    rp.cy = this.retY;
    rp.time = time;
    rp.reduced = reduced;
    rp.mode = mode;
    rp.targetLabel = null;
    drawReticle(ctx, rp);
    if (lock) {
      drawTargetLock(ctx, lock, time, reduced, this.viewW, this.viewH, this.lockTagText);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Ground overlays (valid cells, hover, path preview, selection, flare) */
  /* ------------------------------------------------------------------ */

  private drawGroundOverlays(
    ctx: CanvasRenderingContext2D,
    state: Readonly<GameState>,
    overlay: RenderOverlay,
    proj: Projection,
    time: number,
    effects: RenderEffects,
  ): void {
    /* Keep rings / path / flare previews inside the safe playfield (never under DOM HUD bars). */
    const safe = proj.safe;
    ctx.save();
    try {
      ctx.beginPath();
      ctx.rect(safe.left, safe.top, safe.width, safe.height);
      ctx.clip();
      this.paintGroundOverlays(ctx, state, overlay, proj, time, effects);
    } finally {
      ctx.restore();
    }
  }

  private paintGroundOverlays(
    ctx: CanvasRenderingContext2D,
    state: Readonly<GameState>,
    overlay: RenderOverlay,
    proj: Projection,
    time: number,
    effects: RenderEffects,
  ): void {
    const reduced = !!effects.reducedMotion;
    const isPrep = state.phase === 'prep';
    const activeTool = overlay?.activeTool ?? null;
    const hover = overlay?.hoverCell ?? null;
    const validCells = overlay?.validCells ?? [];
    const pulse = reduced ? 0.5 : 0.5 + 0.5 * Math.sin(time * 3.4);
    const slowPulse = reduced ? 0.5 : 0.5 + 0.5 * Math.sin(time * 2.1);

    /* Overdrive subtle perimeter pulse around the base. */
    if (state.phase === 'combat' && state.abilities && state.abilities.overdriveTimer > 0) {
      ctx.save();
      ctx.beginPath();
      traceGroundCircle(ctx, proj, BASE_CENTER.x, BASE_CENTER.y, DEFENDER_RANGE, 56);
      ctx.fillStyle = rgba(THERMAL.hot, 0.025 + 0.018 * slowPulse);
      ctx.fill();
      ctx.strokeStyle = rgba(THERMAL.hotSoft, 0.1 + 0.09 * slowPulse);
      ctx.lineWidth = 1.2;
      ctx.setLineDash(DASH_OVERDRIVE);
      ctx.lineDashOffset = reduced ? 0 : -time * 14;
      ctx.stroke();
      ctx.restore();
    }

    /* Valid build cells during prep: quiet sensor markers only (concept 짠5.2).
     * Pads ??thin ground ring + cardinal ticks; barricade road cells ??corner brackets. */
    if (isPrep && activeTool && validCells.length > 0) {
      const a = 0.3 + 0.16 * pulse;
      ctx.save();
      ctx.lineCap = 'butt';
      for (let i = 0; i < validCells.length; i += 1) {
        const c = validCells[i];
        if (!c || !isInsideCell(c.x, c.y)) continue;
        if (padIndexAt(c.x, c.y) >= 0) {
          ctx.beginPath();
          traceGroundCircle(ctx, proj, c.x + 0.5, c.y + 0.5, 0.3, 22);
          ctx.fillStyle = rgba(THERMAL.hotSoft, 0.028 + 0.018 * pulse);
          ctx.fill();
          ctx.strokeStyle = rgba(THERMAL.hotSoft, a);
          ctx.lineWidth = 1.1;
          ctx.stroke();
          /* Cardinal ticks around the pad ring. */
          ctx.beginPath();
          for (let k = 0; k < 4; k += 1) {
            const ang = (k * Math.PI) / 2;
            const dx = Math.cos(ang);
            const dy = Math.sin(ang);
            const x0 = c.x + 0.5 + dx * 0.3;
            const y0 = c.y + 0.5 + dy * 0.3;
            const x1 = c.x + 0.5 + dx * 0.4;
            const y1 = c.y + 0.5 + dy * 0.4;
            ctx.moveTo(projX(proj, x0, y0), projY(proj, x0, y0));
            ctx.lineTo(projX(proj, x1, y1), projY(proj, x1, y1));
          }
          ctx.strokeStyle = rgba(THERMAL.hotSoft, a * 0.9);
          ctx.lineWidth = 1.1;
          ctx.stroke();
        } else {
          ctx.strokeStyle = rgba(THERMAL.hotSoft, a);
          ctx.lineWidth = 1.25;
          strokeCellBrackets(ctx, proj, c.x, c.y, 0.2, 0.22);
          ctx.fillStyle = rgba(THERMAL.hotSoft, 0.18 + 0.1 * pulse);
          const mx = projX(proj, c.x + 0.5, c.y + 0.5);
          const my = projY(proj, c.x + 0.5, c.y + 0.5);
          ctx.beginPath();
          ctx.arc(mx, my, 1.2, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      ctx.restore();
    }

    /* Hover highlight for VALID cells (invalid-hover X is in the top overlay pass). */
    const hoverValid =
      isPrep && !!activeTool && !!hover && isInsideCell(hover.x, hover.y) && hasCell(validCells, hover.x, hover.y);
    if (hoverValid && hover) {
      ctx.save();
      if (padIndexAt(hover.x, hover.y) >= 0) {
        ctx.beginPath();
        traceGroundCircle(ctx, proj, hover.x + 0.5, hover.y + 0.5, 0.3, 24);
        ctx.fillStyle = rgba(THERMAL.hot, 0.05 + 0.025 * pulse);
        ctx.fill();
        ctx.strokeStyle = rgba(THERMAL.white, 0.82);
        ctx.lineWidth = 1.6;
        ctx.stroke();
      } else {
        ctx.beginPath();
        traceCell(ctx, proj, hover.x, hover.y, 0.08);
        ctx.fillStyle = rgba(THERMAL.hot, 0.045 + 0.02 * pulse);
        ctx.fill();
        ctx.strokeStyle = rgba(THERMAL.white, 0.78);
        ctx.lineWidth = 1.5;
        strokeCellBrackets(ctx, proj, hover.x, hover.y, 0.09, 0.26);
      }
      ctx.restore();
    }

    /* Tower range preview on hovered valid pad. */
    if (
      isPrep &&
      activeTool &&
      activeTool !== 'barricade' &&
      hover &&
      hasCell(validCells, hover.x, hover.y)
    ) {
      const def = TOWERS[activeTool as TowerType];
      const range = def?.levels?.[0]?.range ?? TOWER_GHOST_RANGE_FALLBACK;
      this.strokeRangeRing(
        ctx,
        proj,
        hover.x + 0.5,
        hover.y + 0.5,
        range,
        rgba(THERMAL.hotSoft, 0.025),
        rgba(THERMAL.hotSoft, 0.36),
        DASH_RANGE_HOVER,
        reduced ? 0 : time,
      );
    }

    /* Ground part of the path preview (prep): dotted routes + chevrons.
     * Breach-cell markers are drawn in the top overlay pass. */
    if (
      isPrep &&
      overlay?.showPathPreview &&
      overlay.pathPreview &&
      Array.isArray(overlay.pathPreview.routes)
    ) {
      this.drawPathPreviewRoutes(ctx, proj, overlay, time, reduced);
    }

    /* Selection range circle + brackets (ground layer). */
    if (overlay?.selected) {
      const sel = overlay.selected;
      if (sel.kind === 'tower') {
        let tw: Tower | undefined;
        for (let i = 0; i < state.towers.length; i += 1) {
          if (state.towers[i]?.id === sel.id) {
            tw = state.towers[i];
            break;
          }
        }
        if (tw) {
          const ldef = TOWERS[tw.type]?.levels?.[tw.level - 1];
          const range = ldef?.range ?? TOWER_GHOST_RANGE_FALLBACK;
          this.strokeRangeRing(
            ctx,
            proj,
            tw.x,
            tw.y,
            range,
            rgba(THERMAL.hot, 0.03),
            rgba(THERMAL.hotSoft, 0.42),
            DASH_RANGE_SELECTED,
            reduced ? 0 : time,
          );
          ctx.save();
          ctx.strokeStyle = rgba(THERMAL.hotSoft, 0.75);
          ctx.lineWidth = 1.4;
          strokeCellBrackets(ctx, proj, tw.cell.x, tw.cell.y, 0.01, 0.26);
          ctx.restore();
        }
      } else if (sel.kind === 'barricade') {
        let b: Barricade | undefined;
        for (let i = 0; i < state.barricades.length; i += 1) {
          if (state.barricades[i]?.id === sel.id) {
            b = state.barricades[i];
            break;
          }
        }
        if (b) {
          ctx.save();
          ctx.beginPath();
          traceCell(ctx, proj, b.cell.x, b.cell.y, 0.02);
          ctx.fillStyle = rgba(THERMAL.hot, 0.035);
          ctx.fill();
          ctx.strokeStyle = rgba(THERMAL.hotSoft, 0.72);
          ctx.lineWidth = 1.4;
          strokeCellBrackets(ctx, proj, b.cell.x, b.cell.y, 0.01, 0.26);
          ctx.restore();
        }
      }
    }
  }

  private strokeRangeRing(
    ctx: CanvasRenderingContext2D,
    proj: Projection,
    cx: number,
    cy: number,
    rangeTiles: number,
    fill: string,
    stroke: string,
    dash: number[],
    time: number,
  ): void {
    ctx.save();
    ctx.beginPath();
    traceGroundCircle(ctx, proj, cx, cy, rangeTiles, 56);
    if (fill) {
      ctx.fillStyle = fill;
      ctx.fill();
    }
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 1.3;
    ctx.setLineDash(dash);
    ctx.lineDashOffset = -time * 12;
    ctx.stroke();
    ctx.setLineDash([]);
    /* Cardinal ticks on the ring (allocation-free). */
    ctx.beginPath();
    for (let i = 0; i < 4; i += 1) {
      const a = (i * Math.PI) / 2 + Math.PI / 4;
      const c = Math.cos(a);
      const s = Math.sin(a);
      const x0 = cx + c * rangeTiles * 0.985;
      const y0 = cy + s * rangeTiles * 0.985;
      const x1 = cx + c * rangeTiles * 1.035;
      const y1 = cy + s * rangeTiles * 1.035;
      ctx.moveTo(projX(proj, x0, y0), projY(proj, x0, y0));
      ctx.lineTo(projX(proj, x1, y1), projY(proj, x1, y1));
    }
    ctx.lineWidth = 1.6;
    ctx.strokeStyle = stroke;
    ctx.stroke();
    ctx.restore();
  }

  private drawPathPreviewRoutes(
    ctx: CanvasRenderingContext2D,
    proj: Projection,
    overlay: RenderOverlay,
    time: number,
    reduced: boolean,
  ): void {
    const preview = overlay.pathPreview;
    if (!preview) return;
    const routes = preview.routes;
    const arrowSize = Math.max(3.5, Math.min(6, proj.tilePx * 0.11));
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (let r = 0; r < routes.length; r += 1) {
      const route = routes[r];
      if (!route || route.length < 2) continue;
      const weight = r === 0 ? 1 : 0.62;
      ctx.beginPath();
      let started = false;
      for (let i = 0; i < route.length; i += 1) {
        const pt = route[i];
        if (!pt) continue;
        const sx = projX(proj, pt.x, pt.y);
        const sy = projY(proj, pt.x, pt.y);
        if (!started) {
          ctx.moveTo(sx, sy);
          started = true;
        } else {
          ctx.lineTo(sx, sy);
        }
      }
      /* Soft halo under the route. */
      ctx.setLineDash([]);
      ctx.strokeStyle = rgba(THERMAL.coolWhite, 0.09 * weight);
      ctx.lineWidth = 6;
      ctx.stroke();
      /* Dotted route line. */
      ctx.setLineDash([3, 7]);
      ctx.lineDashOffset = reduced ? 0 : -time * 24;
      ctx.strokeStyle = rgba(THERMAL.hotSoft, 0.56 * weight);
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.setLineDash([]);

      /* Directional chevrons at each visible segment midpoint. */
      ctx.beginPath();
      for (let i = 0; i < route.length - 1; i += 1) {
        const a = route[i];
        const b = route[i + 1];
        if (!a || !b) continue;
        const pax = projX(proj, a.x, a.y);
        const pay = projY(proj, a.x, a.y);
        const pbx = projX(proj, b.x, b.y);
        const pby = projY(proj, b.x, b.y);
        const dx = pbx - pax;
        const dy = pby - pay;
        const len = Math.hypot(dx, dy);
        if (len < proj.tilePx * 0.55) continue;
        const ux = dx / len;
        const uy = dy / len;
        const mx = (pax + pbx) / 2;
        const my = (pay + pby) / 2;
        const nx = -uy;
        const ny = ux;
        ctx.moveTo(mx - ux * arrowSize + nx * arrowSize * 0.72, my - uy * arrowSize + ny * arrowSize * 0.72);
        ctx.lineTo(mx + ux * arrowSize * 0.45, my + uy * arrowSize * 0.45);
        ctx.lineTo(mx - ux * arrowSize - nx * arrowSize * 0.72, my - uy * arrowSize - ny * arrowSize * 0.72);
      }
      ctx.strokeStyle = rgba(THERMAL.hot, 0.72 * weight);
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }
    ctx.restore();
  }

  /* ------------------------------------------------------------------ */
  /* Top overlay pass (R2-02): above world, bloom & thermal post         */
  /* ------------------------------------------------------------------ */

  private drawTopOverlays(
    ctx: CanvasRenderingContext2D,
    state: Readonly<GameState>,
    overlay: RenderOverlay,
    proj: Projection,
    time: number,
    effects: RenderEffects,
  ): void {
    const safe = proj.safe;
    ctx.save();
    try {
      ctx.beginPath();
      ctx.rect(safe.left, safe.top, safe.width, safe.height);
      ctx.clip();
      this.paintTopOverlays(ctx, state, overlay, proj, time, effects);
    } finally {
      ctx.restore();
    }
  }

  private paintTopOverlays(
    ctx: CanvasRenderingContext2D,
    state: Readonly<GameState>,
    overlay: RenderOverlay,
    proj: Projection,
    time: number,
    effects: RenderEffects,
  ): void {
    const reduced = !!effects.reducedMotion;
    const isPrep = state.phase === 'prep';
    const activeTool = overlay?.activeTool ?? null;
    const hover = overlay?.hoverCell ?? null;
    const validCells = overlay?.validCells ?? [];
    const pulse = reduced ? 0.5 : 0.5 + 0.5 * Math.sin(time * 3.4);

    /* 1. Breach-cell markers ("부숨 예상"): diamond + X above barricades & bloom. */
    if (isPrep && overlay?.showPathPreview && overlay.pathPreview) {
      const breach = overlay.pathPreview.breachCells;
      if (breach && breach.length > 0) {
        const bp = reduced ? 0.5 : 0.5 + 0.5 * Math.sin(time * 4.2);
        ctx.save();
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        for (let i = 0; i < breach.length; i += 1) {
          const c = breach[i];
          if (!c || !isInsideCell(c.x, c.y)) continue;
          const inset = 0.055 + 0.02 * bp;
          /* dark translucent cell under-fill so the marker reads on bright or dark structures */
          ctx.beginPath();
          traceCell(ctx, proj, c.x, c.y, inset);
          ctx.fillStyle = rgba(THERMAL.ink, 0.3);
          ctx.fill();
          /* diamond: dark understroke + crimson threat core */
          ctx.strokeStyle = rgba(THERMAL.ink, 0.9);
          ctx.lineWidth = 5.6;
          ctx.setLineDash(DASH_BREACH);
          ctx.lineDashOffset = reduced ? 0 : time * 16;
          ctx.stroke();
          ctx.strokeStyle = rgba(THERMAL.crimsonBright, 0.82 + 0.14 * bp);
          ctx.lineWidth = 2.5;
          ctx.stroke();
          ctx.setLineDash([]);
          /* X: dark understroke + bright core */
          const x0 = c.x + 0.2;
          const y0 = c.y + 0.2;
          const x1 = c.x + 0.8;
          const y1 = c.y + 0.8;
          const ax = projX(proj, x0, y0);
          const ay = projY(proj, x0, y0);
          const bx = projX(proj, x1, y1);
          const by = projY(proj, x1, y1);
          const cx2 = projX(proj, x1, y0);
          const cy2 = projY(proj, x1, y0);
          const dx2 = projX(proj, x0, y1);
          const dy2 = projY(proj, x0, y1);
          ctx.beginPath();
          ctx.moveTo(ax, ay);
          ctx.lineTo(bx, by);
          ctx.moveTo(cx2, cy2);
          ctx.lineTo(dx2, dy2);
          ctx.strokeStyle = rgba(THERMAL.ink, 0.92);
          ctx.lineWidth = 7;
          ctx.stroke();
          ctx.strokeStyle = rgba(THERMAL.crimsonBright, 0.88 + 0.1 * bp);
          ctx.lineWidth = 3;
          ctx.stroke();
        }
        ctx.restore();
      }
    }

    /* 2. Invalid-hover X above structures/base. */
    if (
      isPrep &&
      activeTool &&
      hover &&
      isInsideCell(hover.x, hover.y) &&
      !hasCell(validCells, hover.x, hover.y)
    ) {
      ctx.save();
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      traceCell(ctx, proj, hover.x, hover.y, 0.04);
      ctx.fillStyle = rgba(THERMAL.ink, 0.3);
      ctx.fill();
      ctx.strokeStyle = rgba(THERMAL.ink, 0.85);
      ctx.lineWidth = 4.6;
      ctx.setLineDash(DASH_HOVER_INVALID);
      ctx.stroke();
      ctx.strokeStyle = rgba(THERMAL.crimsonBright, 0.62 + 0.2 * pulse);
      ctx.lineWidth = 1.8;
      ctx.stroke();
      ctx.setLineDash([]);
      const x0 = hover.x + 0.28;
      const y0 = hover.y + 0.28;
      const x1 = hover.x + 0.72;
      const y1 = hover.y + 0.72;
      ctx.beginPath();
      ctx.moveTo(projX(proj, x0, y0), projY(proj, x0, y0));
      ctx.lineTo(projX(proj, x1, y1), projY(proj, x1, y1));
      ctx.moveTo(projX(proj, x1, y0), projY(proj, x1, y0));
      ctx.lineTo(projX(proj, x0, y1), projY(proj, x0, y1));
      ctx.strokeStyle = rgba(THERMAL.ink, 0.9);
      ctx.lineWidth = 6.2;
      ctx.stroke();
      ctx.strokeStyle = rgba(THERMAL.hot, 0.92);
      ctx.lineWidth = 2.4;
      ctx.stroke();
      ctx.restore();
    }

    /* 3. Flare targeting circle (radius 2.3 tiles) + center crosshair above crowd/bloom. */
    if (state.phase === 'combat' && overlay?.activeAbility === 'flare' && overlay.pointerWorld) {
      const pw = overlay.pointerWorld;
      if (Number.isFinite(pw.x) && Number.isFinite(pw.y)) {
        const radius = ABILITY_DEFS.flare.radius ?? 2.3;
        const fp = reduced ? 0.5 : 0.5 + 0.5 * Math.sin(time * 5.2);
        ctx.save();
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        /* subtle darkening inside the zone helps the white ring read over a white-hot crowd */
        ctx.beginPath();
        traceGroundCircle(ctx, proj, pw.x, pw.y, radius, 56);
        ctx.fillStyle = rgba(THERMAL.ink, 0.14);
        ctx.fill();
        /* dashed ring: dark understroke + bright core */
        ctx.strokeStyle = rgba(THERMAL.ink, 0.9);
        ctx.lineWidth = 7;
        ctx.setLineDash(DASH_FLARE);
        ctx.lineDashOffset = reduced ? 0 : -time * 30;
        ctx.stroke();
        ctx.strokeStyle = rgba(THERMAL.white, 0.86 + 0.12 * fp);
        ctx.lineWidth = 2.6;
        ctx.stroke();
        ctx.setLineDash([]);
        /* secondary thin outer ring for extra separation */
        ctx.beginPath();
        traceGroundCircle(ctx, proj, pw.x, pw.y, radius * 1.035, 56);
        ctx.strokeStyle = rgba(THERMAL.ink, 0.7);
        ctx.lineWidth = 3.6;
        ctx.stroke();
        ctx.strokeStyle = rgba(THERMAL.crimsonBright, 0.6);
        ctx.lineWidth = 1.3;
        ctx.stroke();
        /* center ring + tile-axis crosshair */
        ctx.beginPath();
        traceGroundCircle(ctx, proj, pw.x, pw.y, 0.2, 20);
        ctx.strokeStyle = rgba(THERMAL.ink, 0.9);
        ctx.lineWidth = 5.6;
        ctx.stroke();
        ctx.strokeStyle = rgba(THERMAL.crimsonBright, 0.92);
        ctx.lineWidth = 2.1;
        ctx.stroke();
        const arm = 0.46;
        ctx.beginPath();
        ctx.moveTo(projX(proj, pw.x - arm, pw.y), projY(proj, pw.x - arm, pw.y));
        ctx.lineTo(projX(proj, pw.x + arm, pw.y), projY(proj, pw.x + arm, pw.y));
        ctx.moveTo(projX(proj, pw.x, pw.y - arm), projY(proj, pw.x, pw.y - arm));
        ctx.lineTo(projX(proj, pw.x, pw.y + arm), projY(proj, pw.x, pw.y + arm));
        ctx.strokeStyle = rgba(THERMAL.ink, 0.92);
        ctx.lineWidth = 6.4;
        ctx.stroke();
        ctx.strokeStyle = rgba(THERMAL.white, 0.96);
        ctx.lineWidth = 2.4;
        ctx.stroke();
        /* center dot with dark halo */
        const ccx = projX(proj, pw.x, pw.y);
        const ccy = projY(proj, pw.x, pw.y);
        ctx.beginPath();
        ctx.arc(ccx, ccy, Math.max(2.6, proj.tilePx * 0.075), 0, Math.PI * 2);
        ctx.fillStyle = rgba(THERMAL.ink, 0.9);
        ctx.fill();
        ctx.beginPath();
        ctx.arc(ccx, ccy, Math.max(1.4, proj.tilePx * 0.04), 0, Math.PI * 2);
        ctx.fillStyle = rgba(THERMAL.crimsonBright, 0.98);
        ctx.fill();
        ctx.restore();
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* Depth-sorted world pass                                             */
  /* ------------------------------------------------------------------ */

  private isPrepGhostActive(state: Readonly<GameState>, overlay: RenderOverlay): boolean {
    if (state.phase !== 'prep') return false;
    const tool = overlay?.activeTool;
    const h = overlay?.hoverCell;
    if (!tool || !h || !isInsideCell(h.x, h.y)) return false;
    return hasCell(overlay?.validCells, h.x, h.y);
  }

  private computeDefenderAims(state: Readonly<GameState>): void {
    this.aimHas.fill(0);
    const enemies = state.enemies;
    if (!enemies || enemies.length === 0) return;
    for (let slot = 0; slot < MAX_SLOTS; slot += 1) this.aimScratch[slot] = null;
    for (let i = 0; i < enemies.length; i += 1) {
      const e = enemies[i];
      if (!e || e.hp <= 0) continue;
      const bx = e.x - BASE_CENTER.x;
      const by = e.y - BASE_CENTER.y;
      if (bx * bx + by * by > DEFENDER_RANGE * DEFENDER_RANGE + 1e-6) continue;
      for (let slot = 0; slot < MAX_SLOTS; slot += 1) {
        const a = DEFENDER_ANCHORS[slot];
        if (!a) continue;
        const cur = this.aimScratch[slot];
        if (!cur) {
          this.aimScratch[slot] = e;
        } else {
          const dNew = (e.x - a.x) * (e.x - a.x) + (e.y - a.y) * (e.y - a.y);
          const dOld = (cur.x - a.x) * (cur.x - a.x) + (cur.y - a.y) * (cur.y - a.y);
          if (dNew < dOld) this.aimScratch[slot] = e;
        }
      }
    }
    for (let slot = 0; slot < MAX_SLOTS; slot += 1) {
      const e = this.aimScratch[slot];
      if (e) {
        this.aimPoints[slot].x = e.x;
        this.aimPoints[slot].y = e.y;
        this.aimHas[slot] = 1;
      }
    }
  }

  private pushEntry(
    kind: DrawEntry['kind'],
    sortY: number,
    barricade: Barricade | null,
    tower: Tower | null,
    enemy: Enemy | null,
    slot: number,
  ): void {
    let entry = this.entryPool[this.activeEntries.length];
    if (!entry) {
      entry = makeEntry();
      this.entryPool.push(entry);
    }
    entry.kind = kind;
    entry.sortY = sortY;
    entry.barricade = barricade;
    entry.tower = tower;
    entry.enemy = enemy;
    entry.slot = slot;
    this.activeEntries.push(entry);
  }

  private drawWorld(
    ctx: CanvasRenderingContext2D,
    glowCtx: CanvasRenderingContext2D | null,
    state: Readonly<GameState>,
    overlay: RenderOverlay,
    proj: Projection,
    time: number,
    dt: number,
    effects: RenderEffects,
  ): void {
    const entries = this.activeEntries;
    entries.length = 0;
    const selected = overlay?.selected ?? null;
    const hover = overlay?.hoverCell ?? null;
    const hoverPrep = state.phase === 'prep' && !!hover && isInsideCell(hover.x, hover.y);

    /* Base. */
    const baseSort = this.structures.getBaseSortY(proj);
    this.pushEntry('base', baseSort, null, null, null, -1);

    /* Barricades. */
    const barricades = state.barricades;
    if (barricades) {
      for (let i = 0; i < barricades.length; i += 1) {
        const b = barricades[i];
        if (!b) continue;
        this.pushEntry('barricade', projY(proj, b.x, b.y), b, null, null, -1);
      }
    }

    /* Towers. */
    const towers = state.towers;
    if (towers) {
      for (let i = 0; i < towers.length; i += 1) {
        const tw = towers[i];
        if (!tw) continue;
        this.pushEntry('tower', projY(proj, tw.x, tw.y), null, tw, null, -1);
      }
    }

    /* Placement ghost. */
    const ghostActive = this.isPrepGhostActive(state, overlay);
    if (ghostActive && overlay.hoverCell && overlay.activeTool) {
      const h = overlay.hoverCell;
      this.pushEntry('ghost', projY(proj, h.x + 0.5, h.y + 0.5), null, null, null, 0);
    }

    /* Enemies. */
    const enemies = state.enemies;
    if (enemies) {
      for (let i = 0; i < enemies.length; i += 1) {
        const e = enemies[i];
        if (!e) continue;
        this.pushEntry('enemy', projY(proj, e.x, e.y), null, null, e, -1);
      }
    }

    /* Defenders. */
    const defenderCount = Math.min(MAX_SLOTS, Math.max(0, getDefenderCount(state.base.levels)));
    if (defenderCount > 0) {
      this.computeDefenderAims(state);
      for (let slot = 0; slot < defenderCount; slot += 1) {
        const a = DEFENDER_ANCHORS[slot];
        if (!a) continue;
        this.pushEntry('defender', projY(proj, a.x, a.y) + 1.5, null, null, null, slot);
      }
    }

    entries.sort(SORT_BY_Y);

    /* Reuse per-instance env/command objects (no per-frame allocations). */
    this.frameProj = proj;
    const env = this.structEnv;
    env.ctx = ctx;
    env.glowCtx = glowCtx;
    env.proj = proj;
    env.time = time;
    const charCmd = this.charCmd;
    charCmd.ctx = ctx;
    charCmd.glowCtx = glowCtx;
    charCmd.time = time;
    charCmd.dt = dt;
    charCmd.tilePx = proj.tilePx * DEFENDER_TILE_MULT;
    charCmd.reducedMotion = !!effects.reducedMotion;
    charCmd.actorScale = ACTOR_SCALE;

    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      switch (entry.kind) {
        case 'base': {
          this.structures.drawBase(env, state);
          break;
        }
        case 'barricade': {
          const b = entry.barricade;
          if (!b) break;
          const isSel = !!selected && selected.kind === 'barricade' && selected.id === b.id;
          const isHover = hoverPrep && hover !== null && b.cell.x === hover.x && b.cell.y === hover.y;
          this.structures.drawBarricade(
            env,
            b,
            state,
            isSel ? this.optsSelected : isHover ? this.optsHovered : this.optsNormal,
          );
          break;
        }
        case 'tower': {
          const tw = entry.tower;
          if (!tw) break;
          const isSel = !!selected && selected.kind === 'tower' && selected.id === tw.id;
          const isHover = hoverPrep && hover !== null && tw.cell.x === hover.x && tw.cell.y === hover.y;
          this.structures.drawTower(
            env,
            tw,
            state,
            isSel ? this.optsSelected : isHover ? this.optsHovered : this.optsNormal,
          );
          break;
        }
        case 'enemy': {
          const e = entry.enemy;
          if (!e) break;
          /* Concept feed: gameplay infected read larger (FB-31 cluster area). */
          charCmd.tilePx = proj.tilePx * ENEMY_TILE_MULT;
          this.characters.drawEnemy(charCmd, e, state);
          break;
        }
        case 'defender': {
          const slot = entry.slot;
          const anchor = DEFENDER_ANCHORS[slot];
          if (!anchor) break;
          charCmd.tilePx = proj.tilePx * DEFENDER_TILE_MULT;
          const aim = this.aimHas[slot] ? this.aimPoints[slot] : null;
          this.characters.drawDefender(charCmd, slot, anchor, aim, this.fireFlash[slot]);
          break;
        }
        case 'ghost': {
          const h = overlay.hoverCell;
          const tool = overlay.activeTool;
          if (!h || !tool) break;
          if (tool === 'barricade') {
            const g = this.ghostBarricade;
            g.cell.x = h.x;
            g.cell.y = h.y;
            g.x = h.x + 0.5;
            g.y = h.y + 0.5;
            g.tier = 1;
            g.hp = BARRICADE_GHOST_MAX_HP;
            g.maxHp = BARRICADE_GHOST_MAX_HP;
            this.structures.drawBarricade(env, g, state, this.optsGhost);
          } else {
            const g = this.ghostTower;
            g.cell.x = h.x;
            g.cell.y = h.y;
            g.x = h.x + 0.5;
            g.y = h.y + 0.5;
            g.type = tool as TowerType;
            g.level = 1;
            g.padIndex = padIndexAt(h.x, h.y);
            g.angle = Math.PI + Math.sin(time * 0.9) * 0.55;
            g.ramp = 0;
            this.structures.drawTower(env, g, state, this.optsGhost);
          }
          break;
        }
        default:
          break;
      }
    }
  }
}
