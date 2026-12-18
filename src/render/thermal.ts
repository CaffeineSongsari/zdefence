/**
 * 잔열: AFTERHEAT — thermal camera post-processing & in-canvas camera HUD.
 * Owned by: World/Thermal render team.
 *
 * Pipeline (driven by GameRenderer):
 *   1. beginGlow()  → low-res (~1/4) additive buffer, pre-transformed to CSS px.
 *   2. (world draws halos / hot cores into the glow buffer)
 *   3. compositeGlow(ctx) → two 'screen' bilinear passes (tight + spread bloom).
 *      Screen blending is non-saturating: it lifts dark ground into a soft
 *      halo but barely moves already-bright cores, so dense clusters keep
 *      their silhouettes instead of blowing out to a white blob.
 *   4. applyPost(ctx, …)  → cached scanlines + vignette (drawn once), film
 *      grain (only when effects.grain), camera HUD.
 *
 * Rules:
 *   - Monochrome only (cold grays → hot white); palette.ts is the single source.
 *   - No ctx.filter / shadowBlur (slow / inconsistent across browsers).
 *   - Main ctx arrives already scaled to CSS px (`setTransform(dpr,0,0,dpr,0,0)`).
 *   - In-canvas HUD stays inside the safe playfield (no clash with DOM HUD bars).
 *   - Safe in non-DOM environments: without `document`, buffers stay null and
 *     every method degrades to a harmless no-op (never throws).
 */

import type { GameState, RenderEffects } from '../game/types';
import { THERMAL, clamp, clamp01, makeRng, mixHex, rgba } from './palette';
import { HUD_BOTTOM_PX, HUD_TOP_PX, type Rect } from './projection';

/* ------------------------------------------------------------------ */
/* Pure helpers (unit-tested in Node)                                  */
/* ------------------------------------------------------------------ */

export interface CameraMarker {
  id: string;
  x: number;
  y: number;
  align: 'left' | 'right';
}

export interface CameraLayout {
  safe: Rect;
  markers: CameraMarker[];
}

/** Extra breathing room inside the HUD margins (CSS px). */
export const CAMERA_SAFE_PADDING = 8;

/**
 * Format elapsed seconds as 'HH:MM:SS'. Negative / non-finite → '00:00:00'.
 * Fractions are floored; hours widen past two digits after 99h.
 */
export function formatCameraClock(timeSec: number): string {
  if (!Number.isFinite(timeSec) || timeSec <= 0) return '00:00:00';
  const total = Math.floor(timeSec);
  const h = Math.floor(total / 3600);
  const m = Math.floor(total / 60) % 60;
  const s = total % 60;
  const pad = (n: number): string => (n < 10 ? `0${n}` : `${n}`);
  return `${pad(h)}:${pad(m)}:${pad(s)}`;
}

export const THERMAL_TEMP_MIN = 18;
export const THERMAL_TEMP_MAX = 42;

/**
 * Map a 0..1 scene heat value to a plausible camera temperature readout in
 * °C (18..42, rounded to 0.1). Deterministic and monotonic non-decreasing.
 */
export function thermalTemperature(heat: number): number {
  const h = Number.isFinite(heat) ? clamp01(heat) : 0;
  const c = THERMAL_TEMP_MIN + (THERMAL_TEMP_MAX - THERMAL_TEMP_MIN) * h;
  return Math.round(c * 10) / 10;
}

/**
 * Rough scene "heat" (0..1) derived from combat state for the temperature
 * readout: more infected / residual heat / projectiles / low core → hotter.
 */
export function sceneHeat(state?: Readonly<GameState>): number {
  if (!state) return 0.28;
  const enemies = Array.isArray(state.enemies) ? state.enemies.length : 0;
  const zones = Array.isArray(state.heatZones) ? state.heatZones.length : 0;
  const projectiles = Array.isArray(state.projectiles) ? state.projectiles.length : 0;
  let h = 0.2;
  h += Math.min(0.35, enemies * 0.02);
  h += Math.min(0.15, zones * 0.04);
  h += Math.min(0.08, projectiles * 0.03);
  if (state.phase === 'combat') h += 0.08;
  const base = state.base;
  if (base && Number.isFinite(base.hp) && Number.isFinite(base.maxHp) && base.maxHp > 0) {
    h += clamp01(1 - base.hp / base.maxHp) * 0.15;
  }
  return clamp01(h);
}

/**
 * Camera HUD anchor layout. Every marker sits inside the safe playfield:
 * `HUD_TOP_PX + 8` from the top and `HUD_BOTTOM_PX + 8` from the bottom,
 * 8px from the left/right edges. Brackets sit exactly on the safe corners.
 */
export function createCameraLayout(viewW: number, viewH: number): CameraLayout {
  const w = Number.isFinite(viewW) && viewW > 0 ? viewW : 1280;
  const h = Number.isFinite(viewH) && viewH > 0 ? viewH : 720;
  const padX = Math.min(CAMERA_SAFE_PADDING, w * 0.25);
  const left = padX;
  const right = Math.max(left, w - padX);
  const top = Math.min(HUD_TOP_PX + CAMERA_SAFE_PADDING, h * 0.5);
  const bottom = Math.max(top, h - HUD_BOTTOM_PX - CAMERA_SAFE_PADDING);
  const safe: Rect = { left, top, right, bottom, width: right - left, height: bottom - top };
  const cx = (v: number): number => clamp(v, left, right);
  const cy = (v: number): number => clamp(v, top, bottom);

  const markers: CameraMarker[] = [
    { id: 'bracketTL', x: left, y: top, align: 'left' },
    { id: 'bracketTR', x: right, y: top, align: 'right' },
    { id: 'bracketBL', x: left, y: bottom, align: 'left' },
    { id: 'bracketBR', x: right, y: bottom, align: 'right' },
    { id: 'rec', x: cx(left + 16), y: cy(top + 14), align: 'left' },
    { id: 'clock', x: cx(left + 16), y: cy(top + 30), align: 'left' },
    { id: 'cam', x: cx(right - 16), y: cy(top + 14), align: 'right' },
    { id: 'scale', x: cx(right - 16), y: cy(bottom - 84), align: 'right' },
  ];
  return { safe, markers };
}

/**
 * Deterministic pseudo-random grain tile offset for a frame index.
 * Returns integers in [0, 256) so `offset % tileSize` wraps cleanly.
 */
export function grainFrameOffset(frame: number): { x: number; y: number } {
  const f = Number.isFinite(frame) ? Math.floor(frame) | 0 : 0;
  let a = Math.imul(f ^ 0x9e3779b9, 0x85ebca6b);
  a ^= a >>> 13;
  a = Math.imul(a, 0xc2b2ae35);
  a ^= a >>> 16;
  let b = Math.imul((f + 0x27d4eb2f) | 0, 0x165667b1);
  b ^= b >>> 15;
  b = Math.imul(b, 0x27d4eb2f);
  b ^= b >>> 13;
  return { x: (a >>> 0) % 256, y: (b >>> 0) % 256 };
}

/** Low-resolution bloom buffer dimensions for a CSS-px viewport. */
export function bloomDownsample(
  viewW: number,
  viewH: number,
  factor = 4,
): { width: number; height: number } {
  const f = Number.isFinite(factor) && factor > 0 ? factor : 4;
  const w = Number.isFinite(viewW) && viewW > 0 ? viewW : 1;
  const h = Number.isFinite(viewH) && viewH > 0 ? viewH : 1;
  return {
    width: Math.max(1, Math.ceil(w / f)),
    height: Math.max(1, Math.ceil(h / f)),
  };
}

/**
 * Scale that maps CSS-px (0,0)..(viewW,viewH) onto the entire low-res buffer
 * (0,0)..(glowW,glowH). Used by beginGlow() and verified in tests.
 */
export function glowTransform(
  viewW: number,
  viewH: number,
  glowW: number,
  glowH: number,
): { scaleX: number; scaleY: number } {
  const vw = Number.isFinite(viewW) && viewW > 0 ? viewW : 1;
  const vh = Number.isFinite(viewH) && viewH > 0 ? viewH : 1;
  const gw = Number.isFinite(glowW) && glowW > 0 ? glowW : 1;
  const gh = Number.isFinite(glowH) && glowH > 0 ? glowH : 1;
  return { scaleX: gw / vw, scaleY: gh / vh };
}

/* ---------------------------- bloom plan ---------------------------- */

/** Tight bloom pass alpha at strength = 1. */
export const BLOOM_TIGHT_ALPHA = 0.72;
/** Spread halo pass alpha at strength = 1. */
export const BLOOM_SPREAD_ALPHA = 0.36;
/** Upper clamp for compositeGlow strength (renderer may tune ≤ 1). */
export const BLOOM_MAX_STRENGTH = 1;

export interface BloomPassAlphas {
  /** Non-saturating blend for both passes ('screen', never 'lighter'). */
  composite: 'screen';
  /** Native-mapping tight pass alpha, in [0, 1]. */
  tight: number;
  /** Slightly expanded halo pass alpha, in [0, 1]. */
  spread: number;
  /** tight + spread; monotonic non-decreasing in strength and capped. */
  total: number;
}

/**
 * Pure bloom plan for a requested strength. Strength 0 disables bloom;
 * negative / NaN-free out-of-range values clamp to [0, BLOOM_MAX_STRENGTH]
 * (NaN falls back to the default 1). Every alpha stays within [0, 1].
 */
export function bloomPassAlphas(strength: number): BloomPassAlphas {
  const s = typeof strength === 'number' && !Number.isNaN(strength)
    ? clamp(strength, 0, BLOOM_MAX_STRENGTH)
    : 1;
  const tight = Math.min(1, BLOOM_TIGHT_ALPHA * s);
  const spread = Math.min(1, BLOOM_SPREAD_ALPHA * s);
  return { composite: 'screen', tight, spread, total: tight + spread };
}

/** Halo expansion in CSS px for the spread pass (bounded 4..16). */
export function bloomSpreadPx(viewW: number): number {
  const w = Number.isFinite(viewW) && viewW > 0 ? viewW : 0;
  return clamp(w * 0.0075, 4, 16);
}

/* ------------------------------------------------------------------ */
/* Cached visual constants (no per-frame gradient/color allocation)    */
/* ------------------------------------------------------------------ */

const BLOOM_FACTOR = 4;
const NOISE_TILE_SIZE = 128;
const NOISE_TILE_COUNT = 3;
const SCALE_HEIGHT = 64;
const SCALE_WIDTH = 5;
const SCALE_STEPS = 16;
const BRACKET_LEN = 14;

const FONT_MONO =
  '600 11px "Consolas", "SFMono-Regular", "Menlo", "Liberation Mono", monospace';
const FONT_TINY =
  '600 9px "Consolas", "SFMono-Regular", "Menlo", "Liberation Mono", monospace';

const COL = {
  bracket: rgba(THERMAL.coolGray, 0.6),
  recText: rgba(THERMAL.hotSoft, 0.94),
  clock: rgba(THERMAL.coolWhite, 0.8),
  cam: rgba(THERMAL.coolGray, 0.84),
  label: rgba(THERMAL.coolGray, 0.78),
  caption: rgba(THERMAL.midGray, 0.95),
  readout: rgba(THERMAL.hotSoft, 0.9),
  barTick: rgba(THERMAL.dimGray, 0.9),
} as const;

/** Cold → hot legend steps (precomputed '#rrggbb' strings). */
const SCALE_COLORS: readonly string[] = Array.from({ length: SCALE_STEPS }, (_, i) =>
  mixHex(THERMAL.dimGray, THERMAL.white, Math.pow(i / (SCALE_STEPS - 1), 0.85)),
);

const OVERLAY_SCANLINE = 'rgba(0,0,0,0.17)';
const OVERLAY_CAST = 'rgba(22,36,48,0.06)';
const BRACKET_IDS = ['bracketTL', 'bracketTR', 'bracketBL', 'bracketBR'] as const;

/* ------------------------------------------------------------------ */
/* Surface helpers (DOM-guarded)                                       */
/* ------------------------------------------------------------------ */

interface Surface {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
}

function createSurface(w: number, h: number): Surface | null {
  if (typeof document === 'undefined' || !document || typeof document.createElement !== 'function') {
    return null;
  }
  try {
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w));
    canvas.height = Math.max(1, Math.round(h));
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    return { canvas, ctx };
  } catch {
    return null;
  }
}

function releaseCanvas(canvas: HTMLCanvasElement | null): void {
  if (!canvas) return;
  try {
    canvas.width = 0;
    canvas.height = 0;
  } catch {
    /* ignore */
  }
}

function findMarker(markers: readonly CameraMarker[], id: string): CameraMarker | null {
  for (let i = 0; i < markers.length; i += 1) {
    if (markers[i].id === id) return markers[i];
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* ThermalPost                                                         */
/* ------------------------------------------------------------------ */

export class ThermalPost {
  private viewW = 0;
  private viewH = 0;
  private dpr = 1;

  private glowCanvas: HTMLCanvasElement | null = null;
  private glowCtx: CanvasRenderingContext2D | null = null;
  private glowW = 0;
  private glowH = 0;

  private overlayCanvas: HTMLCanvasElement | null = null;
  private overlayW = 0;
  private overlayH = 0;

  private noiseTiles: HTMLCanvasElement[] | null = null;
  private noiseAttempted = false;
  private patternCtx: CanvasRenderingContext2D | null = null;
  private patterns: CanvasPattern[] | null = null;

  private layoutW = -1;
  private layoutH = -1;
  private layout: CameraLayout | null = null;

  /** Clear the accumulated glow (call on new run / hard reset). */
  reset(): void {
    const g = this.glowCtx;
    if (!g || this.glowW <= 0 || this.glowH <= 0) return;
    if (typeof g.save !== 'function' || typeof g.clearRect !== 'function') return;
    try {
      g.save();
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.globalAlpha = 1;
      g.globalCompositeOperation = 'source-over';
      g.clearRect(0, 0, this.glowW, this.glowH);
      g.restore();
    } catch {
      /* ignore */
    }
  }

  /**
   * Called on viewport change. dpr is clamped to 1..2. Creates/recreates the
   * low-res glow buffer (~1/4 resolution) and the cached scanline+vignette
   * overlay. Safe without DOM (buffers stay null).
   */
  resize(viewW: number, viewH: number, dpr: number): void {
    const w = Number.isFinite(viewW) && viewW > 0 ? viewW : 1;
    const h = Number.isFinite(viewH) && viewH > 0 ? viewH : 1;
    const d = Number.isFinite(dpr) ? clamp(dpr, 1, 2) : 1;
    if (w === this.viewW && h === this.viewH && d === this.dpr && this.glowCtx && this.overlayCanvas) {
      return;
    }
    this.viewW = w;
    this.viewH = h;
    this.dpr = d;

    const dims = bloomDownsample(w, h, BLOOM_FACTOR);
    if (!this.glowCtx || dims.width !== this.glowW || dims.height !== this.glowH) {
      releaseCanvas(this.glowCanvas);
      this.glowCanvas = null;
      this.glowCtx = null;
      this.glowW = 0;
      this.glowH = 0;
      const surf = createSurface(dims.width, dims.height);
      if (surf) {
        this.glowCanvas = surf.canvas;
        this.glowCtx = surf.ctx;
        this.glowW = surf.canvas.width;
        this.glowH = surf.canvas.height;
      }
    }
    this.buildOverlay(Math.max(1, Math.round(w * d)), Math.max(1, Math.round(h * d)));
  }

  /**
   * Clear the low-res glow buffer and return its 2D context transformed so
   * drawing uses CSS px (0,0)..(viewW,viewH) → whole buffer. Null if
   * unavailable (no DOM / resize never ran).
   */
  beginGlow(): CanvasRenderingContext2D | null {
    const g = this.glowCtx;
    const c = this.glowCanvas;
    if (!g || !c || this.glowW <= 0 || this.glowH <= 0 || this.viewW <= 0 || this.viewH <= 0) {
      return null;
    }
    if (typeof g.setTransform !== 'function' || typeof g.clearRect !== 'function') return null;
    try {
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.globalAlpha = 1;
      g.globalCompositeOperation = 'source-over';
      g.clearRect(0, 0, this.glowW, this.glowH);
      const tr = glowTransform(this.viewW, this.viewH, this.glowW, this.glowH);
      g.setTransform(tr.scaleX, 0, 0, tr.scaleY, 0, 0);
      g.imageSmoothingEnabled = true;
      return g;
    } catch {
      return null;
    }
  }

  /**
   * Composite the low-res glow onto the main ctx (already in CSS px) with two
   * bilinear-upscaled 'screen' passes: a tight bloom + a slightly expanded
   * soft halo. Screen blending is non-saturating — it adds a visible halo on
   * dark ground while leaving already-bright cores / silhouettes readable in
   * dense clusters (FB-13). No-op when strength ≤ 0 or the buffer is missing.
   */
  compositeGlow(ctx: CanvasRenderingContext2D, strength = 1): void {
    const plan = bloomPassAlphas(strength);
    if (plan.total <= 0) return;
    if (!ctx || !this.glowCanvas || this.viewW <= 0 || this.viewH <= 0) return;
    if (typeof ctx.save !== 'function' || typeof ctx.drawImage !== 'function') return;
    const sw = this.glowCanvas.width;
    const sh = this.glowCanvas.height;
    if (sw <= 0 || sh <= 0) return;
    try {
      ctx.save();
      ctx.globalCompositeOperation = plan.composite;
      ctx.imageSmoothingEnabled = true;
      try {
        ctx.imageSmoothingQuality = 'high';
      } catch {
        /* optional */
      }
      // Pass 1 — tight bloom at native viewport mapping.
      ctx.globalAlpha = plan.tight;
      ctx.drawImage(this.glowCanvas, 0, 0, sw, sh, 0, 0, this.viewW, this.viewH);
      // Pass 2 — slightly expanded halo, softer, still screen-blended.
      const spread = bloomSpreadPx(this.viewW);
      ctx.globalAlpha = plan.spread;
      ctx.drawImage(
        this.glowCanvas,
        0,
        0,
        sw,
        sh,
        -spread,
        -spread,
        this.viewW + spread * 2,
        this.viewH + spread * 2,
      );
      ctx.restore();
    } catch {
      try {
        ctx.restore();
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * Final thermal look: cached scanlines + vignette, film grain (if enabled),
   * and the monochrome in-canvas camera HUD inside the safe playfield.
   */
  applyPost(
    ctx: CanvasRenderingContext2D,
    viewW: number,
    viewH: number,
    timeSec: number,
    effects: RenderEffects,
    state?: Readonly<GameState>,
  ): void {
    if (!ctx || typeof ctx.save !== 'function') return;
    if (
      typeof ctx.fillRect !== 'function' ||
      typeof ctx.beginPath !== 'function' ||
      typeof ctx.fillText !== 'function'
    ) {
      return;
    }
    const w = Number.isFinite(viewW) && viewW > 0 ? viewW : this.viewW;
    const h = Number.isFinite(viewH) && viewH > 0 ? viewH : this.viewH;
    if (w <= 0 || h <= 0) return;

    const t = Number.isFinite(timeSec) && timeSec > 0 ? timeSec : 0;
    const grain = effects ? !!effects.grain : true;
    const reduced = effects ? !!effects.reducedMotion : false;

    // 1. Cached vignette + scanline overlay, drawn in device pixels so
    //    scanlines stay crisp at any DPR.
    this.ensureOverlay(w, h);
    const ov = this.overlayCanvas;
    if (ov) {
      try {
        const cw = ctx.canvas && ctx.canvas.width > 0 ? ctx.canvas.width : this.overlayW;
        const ch = ctx.canvas && ctx.canvas.height > 0 ? ctx.canvas.height : this.overlayH;
        const flick = reduced
          ? 1
          : 0.94 + 0.06 * (0.5 + 0.5 * Math.sin(t * 11.3) * Math.sin(t * 2.7));
        ctx.save();
        if (typeof ctx.setTransform === 'function') ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.globalCompositeOperation = 'source-over';
        ctx.globalAlpha = clamp(flick, 0.9, 1);
        ctx.imageSmoothingEnabled = true;
        if (typeof ctx.drawImage === 'function') {
          ctx.drawImage(ov, 0, 0, this.overlayW, this.overlayH, 0, 0, cw, ch);
        }
        ctx.restore();
      } catch {
        /* overlay is optional */
      }
    }

    // 2. Film grain from cached noise tiles + cached patterns.
    if (grain) this.drawGrain(ctx, w, h, t, reduced);

    // 3. In-canvas camera HUD (vector, CSS px, inside safe area).
    this.drawHud(ctx, w, h, t, reduced, state);
  }

  /** Release every offscreen buffer (safe to call repeatedly). */
  dispose(): void {
    releaseCanvas(this.glowCanvas);
    releaseCanvas(this.overlayCanvas);
    if (this.noiseTiles) {
      for (const tile of this.noiseTiles) releaseCanvas(tile);
    }
    this.glowCanvas = null;
    this.glowCtx = null;
    this.glowW = 0;
    this.glowH = 0;
    this.overlayCanvas = null;
    this.overlayW = 0;
    this.overlayH = 0;
    this.noiseTiles = null;
    this.noiseAttempted = false;
    this.patternCtx = null;
    this.patterns = null;
    this.layout = null;
    this.layoutW = -1;
    this.layoutH = -1;
    this.viewW = 0;
    this.viewH = 0;
    this.dpr = 1;
  }

  /* -------------------------- internals --------------------------- */

  private ensureOverlay(w: number, h: number): void {
    const ow = Math.max(1, Math.round(w * this.dpr));
    const oh = Math.max(1, Math.round(h * this.dpr));
    if (this.overlayCanvas && this.overlayW === ow && this.overlayH === oh) return;
    this.buildOverlay(ow, oh);
  }

  private buildOverlay(ow: number, oh: number): void {
    releaseCanvas(this.overlayCanvas);
    this.overlayCanvas = null;
    this.overlayW = ow;
    this.overlayH = oh;
    const surf = createSurface(ow, oh);
    if (!surf) return;
    this.overlayCanvas = surf.canvas;
    const c = surf.ctx;
    const d = this.dpr;

    // Scanlines (device-pixel crisp).
    const step = Math.max(2, Math.round(2.5 * d));
    const lineH = Math.max(1, Math.round(d * 0.5));
    c.fillStyle = OVERLAY_SCANLINE;
    for (let y = 0; y < oh; y += step) c.fillRect(0, y, ow, lineH);

    // Vignette.
    const cx = ow / 2;
    const cy = oh / 2;
    const r0 = Math.min(ow, oh) * 0.34;
    const r1 = Math.hypot(ow, oh) * 0.6;
    const g = c.createRadialGradient(cx, cy, r0, cx, cy, r1);
    g.addColorStop(0, 'rgba(2,4,6,0)');
    g.addColorStop(0.62, 'rgba(2,4,6,0.14)');
    g.addColorStop(0.86, 'rgba(2,4,6,0.42)');
    g.addColorStop(1, 'rgba(2,4,6,0.72)');
    c.fillStyle = g;
    c.fillRect(0, 0, ow, oh);

    // Subtle cold sensor cast.
    c.fillStyle = OVERLAY_CAST;
    c.fillRect(0, 0, ow, oh);
  }

  private ensureNoiseTiles(): void {
    if (this.noiseTiles || this.noiseAttempted) return;
    this.noiseAttempted = true;
    const tiles: HTMLCanvasElement[] = [];
    const T = NOISE_TILE_SIZE;
    for (let i = 0; i < NOISE_TILE_COUNT; i += 1) {
      const surf = createSurface(T, T);
      if (!surf) return;
      const c = surf.ctx;
      const rng = makeRng(0xa17e42 + i * 977);
      for (let n = 0; n < 2400; n += 1) {
        const x = Math.floor(rng() * T);
        const y = Math.floor(rng() * T);
        const s = rng() < 0.12 ? 2 : 1;
        if (rng() < 0.56) {
          const a = 0.035 + rng() * 0.075;
          c.fillStyle = `rgba(235,244,250,${a.toFixed(3)})`;
        } else {
          const a = 0.03 + rng() * 0.07;
          c.fillStyle = `rgba(0,0,0,${a.toFixed(3)})`;
        }
        c.fillRect(x, y, s, s);
      }
      tiles.push(surf.canvas);
    }
    this.noiseTiles = tiles;
  }

  private ensurePatterns(ctx: CanvasRenderingContext2D): CanvasPattern[] | null {
    if (this.patternCtx === ctx && this.patterns) return this.patterns;
    if (!this.noiseTiles || this.noiseTiles.length === 0) return null;
    if (typeof ctx.createPattern !== 'function') return null;
    try {
      const pats: CanvasPattern[] = [];
      for (const tile of this.noiseTiles) {
        const p = ctx.createPattern(tile, 'repeat');
        if (!p) return null;
        pats.push(p);
      }
      this.patternCtx = ctx;
      this.patterns = pats;
      return pats;
    } catch {
      return null;
    }
  }

  private drawGrain(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    t: number,
    reduced: boolean,
  ): void {
    this.ensureNoiseTiles();
    const tiles = this.noiseTiles;
    if (!tiles || tiles.length === 0) return;
    const patterns = this.ensurePatterns(ctx);
    if (!patterns || patterns.length === 0) return;
    const fps = reduced ? 6 : 24;
    const frame = Math.floor(t * fps);
    const off = grainFrameOffset(frame);
    const idx = frame % tiles.length;
    const pattern = patterns[idx] ? patterns[idx] : patterns[0];
    if (!pattern) return;
    const T = NOISE_TILE_SIZE;
    const ox = off.x % T;
    const oy = off.y % T;
    ctx.save();
    try {
      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = reduced ? 0.5 : 0.85;
      ctx.fillStyle = pattern;
      ctx.translate(ox, oy);
      ctx.fillRect(-ox, -oy, w + T, h + T);
      ctx.restore();
    } catch {
      try {
        ctx.restore();
      } catch {
        /* ignore */
      }
    }
  }

  private drawHud(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    t: number,
    reduced: boolean,
    state?: Readonly<GameState>,
  ): void {
    if (typeof ctx.arc !== 'function' || typeof ctx.stroke !== 'function') return;
    if (this.layoutW !== w || this.layoutH !== h || !this.layout) {
      this.layout = createCameraLayout(w, h);
      this.layoutW = w;
      this.layoutH = h;
    }
    const { safe, markers } = this.layout;
    if (safe.width < 64 || safe.height < 40) return;

    ctx.save();
    try {
      ctx.lineJoin = 'miter';
      ctx.textBaseline = 'middle';

      // Corner brackets.
      ctx.strokeStyle = COL.bracket;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      for (const id of BRACKET_IDS) {
        const k = findMarker(markers, id);
        if (!k) continue;
        if (id === 'bracketTL') {
          ctx.moveTo(k.x, k.y + BRACKET_LEN);
          ctx.lineTo(k.x, k.y);
          ctx.lineTo(k.x + BRACKET_LEN, k.y);
        } else if (id === 'bracketTR') {
          ctx.moveTo(k.x - BRACKET_LEN, k.y);
          ctx.lineTo(k.x, k.y);
          ctx.lineTo(k.x, k.y + BRACKET_LEN);
        } else if (id === 'bracketBL') {
          ctx.moveTo(k.x, k.y - BRACKET_LEN);
          ctx.lineTo(k.x, k.y);
          ctx.lineTo(k.x + BRACKET_LEN, k.y);
        } else {
          ctx.moveTo(k.x - BRACKET_LEN, k.y);
          ctx.lineTo(k.x, k.y);
          ctx.lineTo(k.x, k.y - BRACKET_LEN);
        }
      }
      ctx.stroke();

      // REC dot + label (blinks unless reducedMotion).
      const rec = findMarker(markers, 'rec');
      if (rec) {
        let pulse = 1;
        if (!reduced) {
          const phase = Math.sin((t * Math.PI * 2) / 1.25);
          pulse = phase > -0.25 ? 1 : 0.22;
        }
        ctx.globalAlpha = 0.92 * pulse;
        ctx.fillStyle = THERMAL.hot;
        ctx.beginPath();
        ctx.arc(rec.x + 4, rec.y, 3.2, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalAlpha = reduced ? 0.86 : 0.95;
        ctx.fillStyle = COL.recText;
        ctx.font = FONT_MONO;
        ctx.textAlign = 'left';
        ctx.fillText('REC', rec.x + 13, rec.y + 0.5);
        ctx.globalAlpha = 1;
      }

      // Elapsed camera clock.
      const clock = findMarker(markers, 'clock');
      if (clock) {
        ctx.globalAlpha = 1;
        ctx.fillStyle = COL.clock;
        ctx.font = FONT_MONO;
        ctx.textAlign = 'left';
        ctx.fillText(formatCameraClock(t), clock.x, clock.y + 0.5);
      }

      // Camera label.
      const cam = findMarker(markers, 'cam');
      if (cam) {
        ctx.globalAlpha = 1;
        ctx.fillStyle = COL.cam;
        ctx.font = FONT_MONO;
        ctx.textAlign = 'right';
        ctx.fillText('CAM-02', cam.x, cam.y + 0.5);
      }

      // Temperature scale / legend (needs some vertical room).
      const scale = findMarker(markers, 'scale');
      if (scale && safe.height >= 120 && safe.width >= 150) {
        const barX = scale.x - 3;
        const barTop = scale.y;
        const barBottom = barTop + SCALE_HEIGHT;
        const stepH = SCALE_HEIGHT / SCALE_STEPS;
        ctx.globalAlpha = 1;
        for (let i = 0; i < SCALE_STEPS; i += 1) {
          ctx.fillStyle = SCALE_COLORS[SCALE_STEPS - 1 - i] ?? THERMAL.coolWhite;
          ctx.fillRect(barX, barTop + i * stepH, SCALE_WIDTH, stepH + 0.5);
        }
        ctx.strokeStyle = COL.barTick;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(barX - 3, barTop);
        ctx.lineTo(barX, barTop);
        ctx.moveTo(barX - 3, barBottom);
        ctx.lineTo(barX, barBottom);
        ctx.stroke();

        ctx.font = FONT_TINY;
        ctx.fillStyle = COL.label;
        ctx.textAlign = 'right';
        ctx.fillText('42°C', barX - 6, barTop);
        ctx.fillText('18°C', barX - 6, barBottom);
        if (barTop - 11 >= safe.top + 2) {
          ctx.fillStyle = COL.caption;
          ctx.fillText('TEMP', scale.x, barTop - 11);
        }
        const readoutY = barBottom + 10;
        if (readoutY <= safe.bottom - 2) {
          ctx.fillStyle = COL.readout;
          ctx.fillText(`${thermalTemperature(sceneHeat(state)).toFixed(1)}°C`, scale.x, readoutY);
        }
      }
    } catch {
      /* HUD must never break the frame */
    } finally {
      try {
        ctx.restore();
      } catch {
        /* ignore */
      }
    }
  }
}
