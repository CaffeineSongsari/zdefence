/**
 * 잔열: AFTERHEAT — rough thermal-pod camera feed post-process & telemetry.
 * Owned by: World/Thermal render team.
 *
 * Concept redesign (docs/CONCEPT-REDESIGN.md §1·§5.2):
 *   The whole frame is a rough neutral-warm monochrome IR pod feed.
 *   - Dual-scale film/IR grain baked into 4 seeded 192px tiles: fine 1px specks
 *     + coarse 2–4px clumps / short streaks (two pattern fills per frame).
 *   - Low-res dirty-film smudge/smoke blotch layer with very slow drift.
 *   - Strong scanlines + rolling scan-noise band + intermittent horizontal
 *     tearing glitch (deterministic, never under reducedMotion).
 *   - Soft non-saturating 'screen' bloom (tight + spread) with true wide
 *     halation blurred through a tiny halo buffer (never blows out clusters).
 *   - Darker warm-black vignette + edge darkening + localized fog/soot
 *     mottling in a single baked overlay.
 *   - Thin black letterbox bars + 1px warm-white hairline frame + brackets.
 *   - Dense monospace telemetry driven by live GameState (telemetrySnapshot),
 *     formatted at a low refresh rate into cached HUD strings.
 *   Saturation exists ONLY in the crimson family (elsewhere, not here): every
 *   color in this file is neutral warm gray/white/black.
 *
 * Pipeline (driven by GameRenderer):
 *   1. beginGlow()  → low-res (~1/4) additive buffer, pre-transformed to CSS px.
 *   2. (world draws halos / hot cores into the glow buffer)
 *   3. compositeGlow(ctx) → glow downsampled into a tiny halo buffer, then
 *      three 'screen' bilinear passes (tight, spread, wide halation).
 *   4. applyPost(ctx, …)  → smudge → grain → glitch tearing → cached
 *      scanline/vignette/soot overlay (once) → scan noise → letterbox/frame →
 *      cached telemetry HUD.
 *
 * Rules:
 *   - Neutral warm grayscale only (no blue/teal/purple/green casts).
 *   - No ctx.filter / shadowBlur.
 *   - Main ctx arrives already scaled to CSS px (`setTransform(dpr,0,0,dpr,0,0)`);
 *     device-pixel transforms are always scoped with save/restore.
 *   - Telemetry stays inside the HUD-safe playfield (top 64 / bottom 106 + 8).
 *   - Safe in non-DOM environments: without `document`, buffers stay null and
 *     every method degrades to a harmless no-op (never throws).
 */

import { BASE_CENTER } from '../game/config';
import type { GameState, RenderEffects } from '../game/types';
import { THERMAL, clamp, clamp01, hash01, hexToRgb, makeRng, mixHex, rgba } from './palette';
import { HUD_BOTTOM_PX, HUD_TOP_PX, type Rect } from './projection';

/* ------------------------------------------------------------------ */
/* Camera layout & clock                                               */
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
 * 8px from the left/right edges. Brackets sit on the safe corners.
 *   rec   → top-left header ('REC')
 *   cam   → top-right header ('CAM-02')
 *   clock → top-right second line ('TIME hh:mm:ss')
 *   scale → right-mid vertical temperature ruler top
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
  const midY = top + (bottom - top) * 0.5;

  const markers: CameraMarker[] = [
    { id: 'bracketTL', x: left, y: top, align: 'left' },
    { id: 'bracketTR', x: right, y: top, align: 'right' },
    { id: 'bracketBL', x: left, y: bottom, align: 'left' },
    { id: 'bracketBR', x: right, y: bottom, align: 'right' },
    { id: 'rec', x: cx(left + 16), y: cy(top + 14), align: 'left' },
    { id: 'cam', x: cx(right - 16), y: cy(top + 14), align: 'right' },
    { id: 'clock', x: cx(right - 16), y: cy(top + 30), align: 'right' },
    { id: 'scale', x: cx(right - 16), y: cy(midY - 70), align: 'right' },
  ];
  return { safe, markers };
}

/* ------------------------------------------------------------------ */
/* Thick animated grain plan                                           */
/* ------------------------------------------------------------------ */

export const GRAIN_TILE_SIZE = 192;
export const GRAIN_TILE_COUNT = 4;
/** Low-contrast fine specks per tile (1px; a few 2–3px). */
export const GRAIN_SPECKS_PER_TILE = 2300;
export const GRAIN_STREAKS_PER_TILE = 40;
/** Coarse 2–4px clumps + occasional short streaks baked into the same tiles. */
export const GRAIN_COARSE_CLUMPS_PER_TILE = 640;
export const GRAIN_COARSE_STREAKS_PER_TILE = 30;
export const GRAIN_COARSE_MIN_PX = 2;
export const GRAIN_COARSE_MAX_PX = 4;
/** Share of coarse clumps that are warm-light (lifts shadows/midtones). */
export const GRAIN_COARSE_LIGHT_RATIO = 0.58;
export const GRAIN_FPS = 24;
export const GRAIN_REDUCED_FPS = 5;
/** Grain layer fill alphas (tuned against concept reference: visible but readable). */
export const GRAIN_FINE_ALPHA = 1.0;
export const GRAIN_FINE_REDUCED_ALPHA = 0.42;
export const GRAIN_SHIMMER_ALPHA = 0.24;
export const GRAIN_SHIMMER_REDUCED_ALPHA = 0.06;
/** Fine speck alpha bounds (warm-white specks / warm-black specks). */
export const GRAIN_LIGHT_MIN_ALPHA = 0.035;
export const GRAIN_LIGHT_MAX_ALPHA = 0.1;
export const GRAIN_DARK_MIN_ALPHA = 0.04;
export const GRAIN_DARK_MAX_ALPHA = 0.11;
/** Coarse clump alpha bounds (lower than fine specks: clumps cover more area). */
export const GRAIN_COARSE_LIGHT_MIN_ALPHA = 0.03;
export const GRAIN_COARSE_LIGHT_MAX_ALPHA = 0.075;
export const GRAIN_COARSE_DARK_MIN_ALPHA = 0.045;
export const GRAIN_COARSE_DARK_MAX_ALPHA = 0.095;

export interface GrainLayer {
  /** Noise tile index (0..GRAIN_TILE_COUNT-1). */
  tile: number;
  offsetX: number;
  offsetY: number;
  alpha: number;
  composite: 'source-over' | 'screen';
}

export interface GrainPlan {
  frame: number;
  fps: number;
  /** Two pattern fills max per frame: fine source-over + coarse screen shimmer. */
  layers: GrainLayer[];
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

/**
 * Pure grain animation plan: 24fps normally, 5fps and roughly half alpha
 * under reducedMotion. Two layers per frame (combined fine+coarse tile in
 * source-over + bright screen shimmer), both switching tiles and offsets
 * every frame so the grain boils visibly.
 */
export function grainPlan(timeSec: number, reducedMotion = false): GrainPlan {
  const t = Number.isFinite(timeSec) && timeSec > 0 ? timeSec : 0;
  const fps = reducedMotion ? GRAIN_REDUCED_FPS : GRAIN_FPS;
  const frame = Math.floor(t * fps);
  const n = GRAIN_TILE_COUNT;
  const tileA = ((frame % n) + n) % n;
  const tileB = (tileA + 1 + (frame % (n - 1))) % n;
  const offA = grainFrameOffset(frame);
  const offB = grainFrameOffset(frame + 0x9e37);
  const T = GRAIN_TILE_SIZE;
  const layers: GrainLayer[] = [
    {
      tile: tileA,
      offsetX: offA.x % T,
      offsetY: offA.y % T,
      alpha: reducedMotion ? GRAIN_FINE_REDUCED_ALPHA : GRAIN_FINE_ALPHA,
      composite: 'source-over',
    },
    {
      tile: tileB,
      offsetX: offB.x % T,
      offsetY: offB.y % T,
      alpha: reducedMotion ? GRAIN_SHIMMER_REDUCED_ALPHA : GRAIN_SHIMMER_ALPHA,
      composite: 'screen',
    },
  ];
  return { frame, fps, layers };
}

/* ------------------------------------------------------------------ */
/* Bloom / glow buffers                                                */
/* ------------------------------------------------------------------ */

/** Tight bloom pass alpha at strength = 1. */
export const BLOOM_TIGHT_ALPHA = 0.72;
/** Spread halo pass alpha at strength = 1 (slightly trimmed for halation). */
export const BLOOM_SPREAD_ALPHA = 0.34;
/** Wide low-alpha halation pass alpha at strength = 1 (true downsampled bleed). */
export const BLOOM_HALATION_ALPHA = 0.22;
/** Upper clamp for compositeGlow strength (renderer may tune ≤ 1). */
export const BLOOM_MAX_STRENGTH = 1;
export const BLOOM_FACTOR = 4;
/** Halo buffer factor relative to the glow buffer (→ ~1/16 of the view). */
export const HALO_FACTOR = 4;

export interface BloomPassAlphas {
  /** Non-saturating blend for all passes ('screen', never 'lighter'). */
  composite: 'screen';
  /** Native-mapping tight pass alpha, in [0, 1]. */
  tight: number;
  /** Slightly expanded halo pass alpha, in [0, 1]. */
  spread: number;
  /** Wide low-alpha haze/halation pass alpha, in [0, 1]. */
  halation: number;
  /** tight + spread + halation; monotonic non-decreasing and capped. */
  total: number;
}

/**
 * Pure bloom plan for a requested strength. Strength 0 disables bloom;
 * out-of-range values clamp to [0, BLOOM_MAX_STRENGTH] (NaN → default 1).
 * Every alpha stays within [0, 1].
 */
export function bloomPassAlphas(strength: number): BloomPassAlphas {
  const s = typeof strength === 'number' && !Number.isNaN(strength)
    ? clamp(strength, 0, BLOOM_MAX_STRENGTH)
    : 1;
  const tight = Math.min(1, BLOOM_TIGHT_ALPHA * s);
  const spread = Math.min(1, BLOOM_SPREAD_ALPHA * s);
  const halation = Math.min(1, BLOOM_HALATION_ALPHA * s);
  return { composite: 'screen', tight, spread, halation, total: tight + spread + halation };
}

/** Halo expansion in CSS px for the spread pass (bounded 4..16). */
export function bloomSpreadPx(viewW: number): number {
  const w = Number.isFinite(viewW) && viewW > 0 ? viewW : 0;
  return clamp(w * 0.0075, 4, 16);
}

/** Wide halation expansion in CSS px (bounded 12..44). */
export function bloomHalationPx(viewW: number): number {
  const w = Number.isFinite(viewW) && viewW > 0 ? viewW : 0;
  return clamp(w * 0.024, 12, 44);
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
 * Tiny halation buffer dimensions derived from the glow buffer
 * (~1/4 of glow → ~1/12–1/16 of the viewport).
 */
export function haloDownsample(
  glowW: number,
  glowH: number,
  factor = HALO_FACTOR,
): { width: number; height: number } {
  return bloomDownsample(glowW, glowH, factor);
}

/** Scale that maps CSS-px (0,0)..(viewW,viewH) onto the entire low-res buffer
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

/* ------------------------------------------------------------------ */
/* Sensor glitch / tearing bursts                                      */
/* ------------------------------------------------------------------ */

export const GLITCH_PERIOD_SEC = 5;
export const GLITCH_MIN_DURATION = 0.12;
export const GLITCH_MAX_DURATION = 0.25;

export interface GlitchStreak {
  x: number;
  y: number;
  width: number;
  height: number;
  alpha: number;
}

export interface GlitchBand {
  index: number;
  /** CSS px top of the torn strip. */
  y: number;
  /** CSS px height of the torn strip. */
  height: number;
  /** Horizontal displacement in CSS px (signed, non-zero mid-burst). */
  offsetX: number;
  streaks: GlitchStreak[];
}

export interface GlitchBurst {
  active: boolean;
  /** 5-second window index. */
  cycle: number;
  /** 0..1 progress inside the burst (0 when inactive). */
  progress: number;
  /** 0..1 envelope; 0 when inactive. */
  intensity: number;
  /** Burst duration for this cycle (seconds). */
  duration: number;
  /** 2..4 horizontal strips while active; empty otherwise. */
  bands: GlitchBand[];
}

/**
 * Deterministic intermittent sensor glitch. Every 5s window holds one burst
 * (0.35..1.45s into the window) lasting 0.12..0.25s with 2..4 horizontal
 * strips shifted left/right and brief warm-white noise streaks.
 * Under reducedMotion the burst is fully suppressed (no tearing/displacement).
 */
export function glitchBurst(
  timeSec: number,
  reducedMotion = false,
  viewW = 1280,
  viewH = 720,
): GlitchBurst {
  const w = Number.isFinite(viewW) && viewW > 0 ? viewW : 1280;
  const h = Number.isFinite(viewH) && viewH > 0 ? viewH : 720;
  const t = Number.isFinite(timeSec) && timeSec > 0 ? timeSec : 0;
  const cycle = Math.floor(t / GLITCH_PERIOD_SEC);
  if (reducedMotion) {
    return { active: false, cycle, progress: 0, intensity: 0, duration: 0, bands: [] };
  }
  const local = t - cycle * GLITCH_PERIOD_SEC;
  const start = 0.35 + hash01(cycle, 101, 17) * 1.1;
  const duration =
    GLITCH_MIN_DURATION +
    hash01(cycle, 102, 29) * (GLITCH_MAX_DURATION - GLITCH_MIN_DURATION);
  if (local < start || local >= start + duration) {
    return { active: false, cycle, progress: 0, intensity: 0, duration, bands: [] };
  }
  const progress = clamp01((local - start) / duration);
  const intensity = Math.pow(Math.sin(Math.PI * progress), 0.35);
  const count = 2 + Math.floor(hash01(cycle, 103, 41) * 3); // 2..4
  const bands: GlitchBand[] = [];
  for (let i = 0; i < count; i += 1) {
    const seed = cycle * 13 + i * 7 + 1;
    const height = 6 + Math.round(hash01(seed, 104, 53) * 22); // 6..28
    const y = Math.round(hash01(seed, 105, 61) * Math.max(1, h - height));
    const mag = 8 + hash01(seed, 106, 71) * 26; // 8..34
    const sign = hash01(seed, 107, 79) < 0.5 ? -1 : 1;
    const offsetX = sign * Math.max(1, mag * intensity);
    const sx = Math.round(hash01(seed, 110, 97) * w * 0.85);
    const swFull = 24 + Math.round(hash01(seed, 111, 101) * 140);
    const sw = Math.max(1, Math.min(swFull, w - sx));
    const sy = y + Math.round(hash01(seed, 112, 103) * Math.max(1, height - 2));
    const streaks: GlitchStreak[] = [
      {
        x: 0,
        y,
        width: w,
        height: 1,
        alpha: (0.08 + hash01(seed, 109, 89) * 0.08) * intensity,
      },
      {
        x: sx,
        y: sy,
        width: sw,
        height: hash01(seed, 108, 83) < 0.4 ? 2 : 1,
        alpha: (0.22 + hash01(seed, 113, 107) * 0.35) * intensity,
      },
    ];
    bands.push({ index: i, y, height, offsetX, streaks });
  }
  return { active: true, cycle, progress, intensity, duration, bands };
}

/* ------------------------------------------------------------------ */
/* Rolling scan noise                                                  */
/* ------------------------------------------------------------------ */

export interface ScanNoiseBand {
  x: number;
  y: number;
  width: number;
  height: number;
  alpha: number;
  tone: 'dark' | 'light';
}

export interface ScanNoisePlan {
  bands: ScanNoiseBand[];
  /** Y of the moving 1px horizontal noise line (CSS px). */
  lineY: number;
  lineAlpha: number;
}

/**
 * Pure rolling scan-noise plan: a soft dark band drifting down the feed, a
 * slow light haze drifting up, plus a pseudo-random horizontal noise line.
 * reducedMotion slows the drift and roughly halves the alphas.
 */
export function scanNoisePlan(
  timeSec: number,
  reducedMotion = false,
  viewW = 1280,
  viewH = 720,
): ScanNoisePlan {
  const w = Number.isFinite(viewW) && viewW > 0 ? viewW : 1280;
  const h = Number.isFinite(viewH) && viewH > 0 ? viewH : 720;
  const t = Number.isFinite(timeSec) && timeSec > 0 ? timeSec : 0;
  const speed = reducedMotion ? 0.25 : 1;
  const dim = reducedMotion ? 0.45 : 1;
  const frac = (v: number): number => ((v % 1) + 1) % 1;

  const yDark = frac(t * 0.052 * speed + 0.17) * (h + 140) - 90;
  const yLight = (1 - frac(t * 0.027 * speed + 0.61)) * (h + 100) - 60;
  const bands: ScanNoiseBand[] = [
    { x: 0, y: yDark - 34, width: w, height: 12, alpha: 0.045 * dim, tone: 'dark' },
    { x: 0, y: yDark - 22, width: w, height: 44, alpha: 0.085 * dim, tone: 'dark' },
    { x: 0, y: yDark + 22, width: w, height: 12, alpha: 0.045 * dim, tone: 'dark' },
    { x: 0, y: yLight, width: w, height: 54, alpha: 0.035 * dim, tone: 'light' },
    { x: 0, y: yLight + 54, width: w, height: 16, alpha: 0.02 * dim, tone: 'light' },
  ];

  const fps = reducedMotion ? 2 : 10;
  const frame = Math.floor(t * fps);
  const lineY = Math.min(h - 1, Math.max(0, Math.floor(hash01(frame, 11, 7) * h)));
  const lineAlpha = (0.04 + hash01(frame, 12, 13) * 0.07) * dim;
  return { bands, lineY, lineAlpha };
}

/* ------------------------------------------------------------------ */
/* Letterbox & frame geometry                                          */
/* ------------------------------------------------------------------ */

export interface FrameBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FrameGeometry {
  /** Top & bottom black letterbox bar height (CSS px, ~13 @720p, 16 @1080p). */
  barHeight: number;
  topBar: FrameBox;
  bottomBar: FrameBox;
  /** Inset of the hairline frame from the viewport edges (CSS px). */
  frameInset: number;
  /** Hairline warm-white frame just inside the bars. */
  frame: Rect;
  lineWidth: number;
  frameAlpha: number;
  /** Corner bracket arm length for the safe-area camera markers. */
  bracketLen: number;
}

/**
 * Pure letterbox/frame geometry (CSS px). Bars and frame live near the
 * viewport edges (13/19px @720p, 16/22px @1080p) so they never touch the
 * board, which projection.ts keeps inside top 64 / bottom 106 + padding.
 */
export function frameGeometry(viewW: number, viewH: number): FrameGeometry {
  const w = Number.isFinite(viewW) && viewW > 0 ? viewW : 1280;
  const h = Number.isFinite(viewH) && viewH > 0 ? viewH : 720;
  const rawBar = Math.round(clamp(h * 0.018, 10, 16));
  const barHeight = Math.max(0, Math.min(rawBar, Math.floor(h * 0.25)));
  const inset = Math.max(
    0,
    Math.min(barHeight + 6, Math.floor(w * 0.25), Math.floor(h * 0.25)),
  );
  const topBar: FrameBox = { x: 0, y: 0, width: w, height: barHeight };
  const bottomBar: FrameBox = { x: 0, y: Math.max(0, h - barHeight), width: w, height: barHeight };
  const frame: Rect = {
    left: inset,
    top: inset,
    right: Math.max(inset, w - inset),
    bottom: Math.max(inset, h - inset),
    width: Math.max(0, w - inset * 2),
    height: Math.max(0, h - inset * 2),
  };
  return { barHeight, topBar, bottomBar, frameInset: inset, frame, lineWidth: 1, frameAlpha: 0.5, bracketLen: 14 };
}

/* ------------------------------------------------------------------ */
/* Smoky film base tone (baked into the single overlay)                */
/* ------------------------------------------------------------------ */

export interface FilmFogPatch {
  /** Centre as a fraction of viewport width / height. */
  cx: number;
  cy: number;
  /** Radius as a fraction of min(viewW, viewH). */
  radius: number;
  /** Relative strength multiplier (× fogAlpha). */
  alpha: number;
}

export interface FilmTone {
  /** Warm neutral smoke grey (r > g > b, never blue). */
  haze: { r: number; g: number; b: number };
  /** Flat warm-gray lift across the whole feed (lowered for darker shadows). */
  hazeAlpha: number;
  /** Peak alpha of soft radial fog patches. */
  fogAlpha: number;
  /** Peak alpha of dark soot mottling patches. */
  sootAlpha: number;
  /** Peak alpha of horizontal smoke bands. */
  smokeAlpha: number;
  /** Dark scanline alpha (softened so shadows still show scanlines). */
  scanlineAlpha: number;
  /** Faint bright companion scanline alpha. */
  scanlineLightAlpha: number;
  /** Vignette alpha at the far corner (strengthened dark corners). */
  vignetteMaxAlpha: number;
  /** Top/bottom edge darkening alpha. */
  edgeVAlpha: number;
  /** Left/right edge darkening alpha. */
  edgeHAlpha: number;
  /** Baked soft fog blobs (localized; no per-frame gradients are created). */
  fogPatches: readonly FilmFogPatch[];
  /** Baked dark soot blotches (low-frequency mottling). */
  sootPatches: readonly FilmFogPatch[];
}

/**
 * Pure smoky film-base tone. The feed keeps deep shadows with only a modest
 * warm-gray flat lift + localized fog/soot mottling, so grain reads gritty
 * without washing the whole frame into flat mid-gray.
 */
export function filmTone(): FilmTone {
  return {
    haze: { r: 152, g: 146, b: 136 },
    hazeAlpha: 0.085,
    fogAlpha: 0.1,
    sootAlpha: 0.06,
    smokeAlpha: 0.06,
    scanlineAlpha: 0.16,
    scanlineLightAlpha: 0.03,
    vignetteMaxAlpha: 0.38,
    edgeVAlpha: 0.2,
    edgeHAlpha: 0.1,
    fogPatches: [
      { cx: 0.22, cy: 0.36, radius: 0.3, alpha: 0.95 },
      { cx: 0.74, cy: 0.58, radius: 0.28, alpha: 0.85 },
      { cx: 0.5, cy: 0.18, radius: 0.22, alpha: 0.7 },
      { cx: 0.12, cy: 0.78, radius: 0.24, alpha: 0.65 },
      { cx: 0.88, cy: 0.28, radius: 0.2, alpha: 0.6 },
      { cx: 0.4, cy: 0.74, radius: 0.22, alpha: 0.58 },
      { cx: 0.62, cy: 0.84, radius: 0.18, alpha: 0.52 },
    ],
    sootPatches: [
      { cx: 0.34, cy: 0.52, radius: 0.26, alpha: 0.9 },
      { cx: 0.66, cy: 0.34, radius: 0.24, alpha: 0.8 },
      { cx: 0.16, cy: 0.18, radius: 0.2, alpha: 0.65 },
      { cx: 0.82, cy: 0.76, radius: 0.24, alpha: 0.75 },
    ],
  };
}

/* ------------------------------------------------------------------ */
/* Low-frequency film smudge / dirty-lens blotches (cached low-res)    */
/* ------------------------------------------------------------------ */

/** Width in CSS px of the pre-rendered low-res smudge canvas (~160–240). */
export const SMUDGE_WIDTH = 200;
/** Normal per-frame source-over alpha of the upscaled smudge layer. */
export const SMUDGE_ALPHA = 0.3;
/** Lower alpha under reducedMotion (with zero drift). */
export const SMUDGE_REDUCED_ALPHA = 0.24;
/** Overscan margins as a fraction of view W/H so slow drift never shows edges. */
export const SMUDGE_OVERSCAN_X = 0.024;
export const SMUDGE_OVERSCAN_Y = 0.024;

export interface SmudgeDims {
  width: number;
  height: number;
}

/** Low-res smudge buffer dimensions for a CSS-px viewport. */
export function smudgeDownsample(viewW: number, viewH: number): SmudgeDims {
  const w = Number.isFinite(viewW) && viewW > 0 ? viewW : 1280;
  const h = Number.isFinite(viewH) && viewH > 0 ? viewH : 720;
  const width = SMUDGE_WIDTH;
  const height = Math.max(1, Math.round((width * h) / w));
  return { width, height };
}

export interface SmudgeDrift {
  /** Horizontal drift in CSS px. */
  dx: number;
  /** Vertical drift in CSS px. */
  dy: number;
}

/**
 * Very slow deterministic drift for the smudge/blotch layer (periods ~170s
 * and ~370s, bounded well inside the overscan). reducedMotion → static zero.
 */
export function smudgeDrift(
  timeSec: number,
  reducedMotion = false,
  viewW = 1280,
  viewH = 720,
): SmudgeDrift {
  if (reducedMotion) return { dx: 0, dy: 0 };
  const w = Number.isFinite(viewW) && viewW > 0 ? viewW : 1280;
  const h = Number.isFinite(viewH) && viewH > 0 ? viewH : 720;
  const t = Number.isFinite(timeSec) && timeSec > 0 ? timeSec : 0;
  const dx = (Math.sin(t * 0.037) * 0.62 + Math.sin(t * 0.017 + 1.7) * 0.38) * (w * 0.016);
  const dy = (Math.cos(t * 0.029) * 0.64 + Math.sin(t * 0.013 + 0.6) * 0.36) * (h * 0.014);
  return { dx, dy };
}

/* ------------------------------------------------------------------ */
/* Telemetry snapshot (live values from GameState + time)              */
/* ------------------------------------------------------------------ */

export const CAMERA_ID = 'CAM-02';
export const CAMERA_DATE = '27/09/2042';
export const CAMERA_LAT = `37°33'42"N`;
export const CAMERA_LON = `126°58'12"E`;
export const CAMERA_FOV_DEG = 68;

/** HUD telemetry formatting refresh rates (strings + snapshot are cached). */
export const HUD_TELEMETRY_HZ = 6;
export const HUD_TELEMETRY_REDUCED_HZ = 2;

export interface TelemetrySnapshot {
  /* camera header / clock */
  clock: string;
  date: string;
  cam: string;
  /* NAV / PT / FOV block */
  navHeading: number;
  panDeg: number;
  tiltDeg: number;
  fovDeg: number;
  /* readouts */
  navValue: number;
  range: number;
  tempC: number;
  heat: number;
  /* METRICS block */
  speed: number;
  altitude: number;
  destKilled: number;
  destTotal: number;
  destText: string;
  ctrlMode: string;
  stab: number;
  /* DRONE POD block */
  lat: string;
  lon: string;
  dp: number;
}

const round1 = (v: number): number => Math.round(v * 10) / 10;
const round2 = (v: number): number => Math.round(v * 100) / 100;

function ctrlModeLabel(phase: unknown): string {
  switch (phase) {
    case 'prep':
      return 'PREP';
    case 'combat':
      return 'COMBAT';
    case 'victory':
      return 'VICTORY';
    case 'defeat':
      return 'DEFEAT';
    default:
      return 'STANDBY';
  }
}

/**
 * Pure telemetry snapshot for the camera HUD. Deterministic in `(state, time)`:
 * clock / pan / tilt / nav drift / noise move with time; speed, altitude,
 * destination progress, ctrl mode, stability, heat/temperature, range and DP
 * are derived from live GameState. Static pod identity (CAM-02, date, lat/lon)
 * stays fixed.
 */
export function telemetrySnapshot(
  state: Readonly<GameState> | undefined,
  timeSec: number,
): TelemetrySnapshot {
  const t = Number.isFinite(timeSec) && timeSec > 0 ? timeSec : 0;
  const phase = state && typeof state.phase === 'string' ? state.phase : null;
  const enemies = state && Array.isArray(state.enemies) ? state.enemies : [];
  const enemyCount = enemies.length;
  const waveRaw = state && Number.isFinite(state.wave) ? Math.floor(state.wave) : 0;
  const wave = Math.max(0, waveRaw);

  const heat = sceneHeat(state);
  const tempC = thermalTemperature(heat);

  const panDeg = round1(Math.sin(t * 0.37) * 2.4 + Math.sin(t * 0.11 + 0.7) * 0.6);
  const tiltDeg = round1(Math.sin(t * 0.23 + 0.8) * 1.8 - 1.2);
  const navValue = round1(Math.sin(t * 0.5) * 2.0);
  const navHeading = ((Math.round(t * 0.8) % 360) + 360) % 360;

  // Range: nearest infected to the shelter in metres (1 tile ≈ 10.8 m);
  // quiet states fall back to a synthetic sweep around ~154.0.
  let nearest = Number.POSITIVE_INFINITY;
  for (let i = 0; i < enemies.length; i += 1) {
    const e = enemies[i];
    if (e && Number.isFinite(e.x) && Number.isFinite(e.y)) {
      const d = Math.hypot(e.x - BASE_CENTER.x, e.y - BASE_CENTER.y);
      if (d < nearest) nearest = d;
    }
  }
  const drift = Math.sin(t * 0.31) * 0.4;
  const range =
    nearest !== Number.POSITIVE_INFINITY
      ? clamp(round1(nearest * 10.8 + drift), 0, 999.9)
      : clamp(round1(154.0 + Math.max(0, wave - 1) * 2.0 + drift), 0, 999.9);

  let speedSum = 0;
  for (let i = 0; i < enemies.length; i += 1) {
    const e = enemies[i];
    if (e && Number.isFinite(e.speed) && e.speed > 0) speedSum += e.speed;
  }
  const speed = round1(enemyCount > 0 ? speedSum * 1.4 : 0);
  const altitude = 120 + wave * 4;

  const wr = state && state.waveRuntime ? state.waveRuntime : null;
  const statsKills =
    state && state.stats && Number.isFinite(state.stats.kills) ? state.stats.kills : 0;
  const destKilled =
    wr && Number.isFinite(wr.killed) ? Math.max(0, Math.floor(wr.killed)) : Math.max(0, Math.floor(statsKills));
  const destTotal = wr && Number.isFinite(wr.total) ? Math.max(0, Math.floor(wr.total)) : 0;
  const destText = destTotal > 0 ? `${destKilled}/${destTotal}` : `${destKilled}`;
  const ctrlMode = ctrlModeLabel(phase);

  const base = state && state.base ? state.base : null;
  const hpRatio =
    base && Number.isFinite(base.hp) && Number.isFinite(base.maxHp) && base.maxHp > 0
      ? clamp01(base.hp / base.maxHp)
      : 1;
  const zones = state && Array.isArray(state.heatZones) ? state.heatZones.length : 0;
  const stab = round2(clamp(0.98 - enemyCount * 0.005 - (1 - hpRatio) * 0.2 - zones * 0.015, 0.05, 0.99));
  const dp = round1(64.0 + wave * 1.5 + enemyCount * 0.3 + Math.sin(t * 0.5) * 0.4);

  return {
    clock: formatCameraClock(t),
    date: CAMERA_DATE,
    cam: CAMERA_ID,
    navHeading,
    panDeg,
    tiltDeg,
    fovDeg: CAMERA_FOV_DEG,
    navValue,
    range,
    tempC,
    heat,
    speed,
    altitude,
    destKilled,
    destTotal,
    destText,
    ctrlMode,
    stab,
    lat: CAMERA_LAT,
    lon: CAMERA_LON,
    dp,
  };
}

/* ------------------------------------------------------------------ */
/* Cached visual constants (no per-frame gradient/color allocation)    */
/* ------------------------------------------------------------------ */

const SCALE_HEIGHT = 64;
const SCALE_WIDTH = 4;
const SCALE_STEPS = 16;
const BRACKET_LEN = 14;

const FONT_SMALL =
  '700 10px "Consolas", "SFMono-Regular", "Menlo", "Liberation Mono", monospace';
const FONT_MICRO =
  '600 9px "Consolas", "SFMono-Regular", "Menlo", "Liberation Mono", monospace';

/**
 * Solid warm-neutral palette colors; effective alpha is controlled per draw
 * via ctx.globalAlpha: primary readings 0.75–0.9, secondary 0.5–0.65.
 */
const COL = {
  primary: THERMAL.hotSoft,
  bright: THERMAL.white,
  secondary: THERMAL.coolGray,
  box: THERMAL.coolWhite,
  tick: THERMAL.coolGray,
  bracket: THERMAL.coolGray,
  frameLine: THERMAL.hotSoft,
  barTick: THERMAL.dimGray,
} as const;

const ALPHA = {
  primary: 0.9,
  primarySoft: 0.88,
  secondary: 0.62,
  caption: 0.6,
  decorative: 0.58,
  bracket: 0.6,
  frame: 0.55,
  box: 0.6,
} as const;

/** Cold → hot legend steps (precomputed '#rrggbb' strings, neutral warm). */
const SCALE_COLORS: readonly string[] = Array.from({ length: SCALE_STEPS }, (_, i) =>
  mixHex(THERMAL.dimGray, THERMAL.white, Math.pow(i / (SCALE_STEPS - 1), 0.85)),
);

const LETTERBOX_COLOR = '#030303';
const TONE_DARK = '#050504';
const TONE_LIGHT = '#f6f4ef';
const DARK_WARM = 'rgba(5,5,4,';

const NOISE_LIGHT = hexToRgb(THERMAL.white);
const NOISE_DARK = hexToRgb(THERMAL.ink);

const BRACKET_IDS = ['bracketTL', 'bracketTR', 'bracketBL', 'bracketBR'] as const;

/* ------------------------------------------------------------------ */
/* Small pure formatting helpers                                       */
/* ------------------------------------------------------------------ */

function pad3(n: number): string {
  const v = Math.abs(Math.round(n)) % 1000;
  return v < 10 ? `00${v}` : v < 100 ? `0${v}` : `${v}`;
}

function fmtSigned(v: number): string {
  const a = Math.abs(v).toFixed(1);
  return `${v < 0 ? '-' : '+'}${a}`;
}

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

/**
 * Paint one cached dual-scale grain tile:
 *  - fine: ~2300 mostly-1px warm-white / warm-black specks at subtle alpha
 *    (a few 2–3px) + 40 faint short horizontal streaks;
 *  - coarse: 520 2–4px warm-light/warm-black clumps (58% light so dark
 *    shadows/midtones get gritty) + 28 short faint streaks.
 * Both scales are baked into the same tile so the frame stays at two pattern
 * fills (combined source-over tile + low-alpha screen shimmer).
 */
function paintNoiseTile(c: CanvasRenderingContext2D, size: number, seed: number): void {
  const rng = makeRng(seed);
  const lr = NOISE_LIGHT.r;
  const lg = NOISE_LIGHT.g;
  const lb = NOISE_LIGHT.b;
  const dr = NOISE_DARK.r;
  const dg = NOISE_DARK.g;
  const db = NOISE_DARK.b;
  const lightSpan = GRAIN_LIGHT_MAX_ALPHA - GRAIN_LIGHT_MIN_ALPHA;
  const darkSpan = GRAIN_DARK_MAX_ALPHA - GRAIN_DARK_MIN_ALPHA;
  for (let n = 0; n < GRAIN_SPECKS_PER_TILE; n += 1) {
    const x = Math.floor(rng() * size);
    const y = Math.floor(rng() * size);
    const roll = rng();
    let w = 1;
    let h = 1;
    if (roll >= 0.985) {
      w = 3;
      h = 3;
    } else if (roll >= 0.9) {
      w = 2;
      h = 2;
    }
    if (rng() < 0.55) {
      const a = (GRAIN_LIGHT_MIN_ALPHA + rng() * lightSpan).toFixed(3);
      c.fillStyle = `rgba(${lr},${lg},${lb},${a})`;
    } else {
      const a = (GRAIN_DARK_MIN_ALPHA + rng() * darkSpan).toFixed(3);
      c.fillStyle = `rgba(${dr},${dg},${db},${a})`;
    }
    c.fillRect(x, y, w, h);
  }
  // A few short, faint horizontal noise streaks for an analog/IR raster feel.
  for (let n = 0; n < GRAIN_STREAKS_PER_TILE; n += 1) {
    const x = Math.floor(rng() * size);
    const y = Math.floor(rng() * size);
    const len = 2 + Math.floor(rng() * 6);
    if (rng() < 0.55) {
      const a = (0.02 + rng() * 0.025).toFixed(3);
      c.fillStyle = `rgba(${lr},${lg},${lb},${a})`;
    } else {
      const a = (0.02 + rng() * 0.03).toFixed(3);
      c.fillStyle = `rgba(${dr},${dg},${db},${a})`;
    }
    c.fillRect(x, y, len, 1);
  }
  // Coarse grain: 2–4px organic clumps, baked alongside the fine specks.
  const cLightSpan = GRAIN_COARSE_LIGHT_MAX_ALPHA - GRAIN_COARSE_LIGHT_MIN_ALPHA;
  const cDarkSpan = GRAIN_COARSE_DARK_MAX_ALPHA - GRAIN_COARSE_DARK_MIN_ALPHA;
  const clog = GRAIN_COARSE_MAX_PX;
  for (let n = 0; n < GRAIN_COARSE_CLUMPS_PER_TILE; n += 1) {
    const x = Math.floor(rng() * (size - clog));
    const y = Math.floor(rng() * (size - clog));
    const roll = rng();
    const w = roll < 0.5 ? 2 : roll < 0.82 ? 3 : 4;
    const hRoll = rng();
    const h = hRoll < 0.55 ? w : hRoll < 0.85 ? Math.max(2, w - 1) : Math.min(4, w + 1);
    if (rng() < GRAIN_COARSE_LIGHT_RATIO) {
      const a = (GRAIN_COARSE_LIGHT_MIN_ALPHA + rng() * cLightSpan).toFixed(3);
      c.fillStyle = `rgba(${lr},${lg},${lb},${a})`;
    } else {
      const a = (GRAIN_COARSE_DARK_MIN_ALPHA + rng() * cDarkSpan).toFixed(3);
      c.fillStyle = `rgba(${dr},${dg},${db},${a})`;
    }
    c.fillRect(x, y, w, h);
  }
  // Occasional short coarse streaks (4–12px long, 1–2px thick, low alpha).
  for (let n = 0; n < GRAIN_COARSE_STREAKS_PER_TILE; n += 1) {
    const x = Math.floor(rng() * (size - 12));
    const y = Math.floor(rng() * size);
    const len = 4 + Math.floor(rng() * 9);
    const thick = rng() < 0.72 ? 1 : 2;
    if (rng() < GRAIN_COARSE_LIGHT_RATIO) {
      const a = (0.02 + rng() * 0.025).toFixed(3);
      c.fillStyle = `rgba(${lr},${lg},${lb},${a})`;
    } else {
      const a = (0.025 + rng() * 0.03).toFixed(3);
      c.fillStyle = `rgba(${dr},${dg},${db},${a})`;
    }
    c.fillRect(x, y, len, thick);
  }
}

/**
 * Paint the low-res dirty-film smudge canvas with large translucent warm-gray
 * wisps, dark soot smudges and faint warm-white scratches. Created on resize
 * only; drawn upscaled once per frame. Neutral warm grayscale (r ≥ g ≥ b).
 */
function paintSmudgeCanvas(c: CanvasRenderingContext2D, w: number, h: number, seed: number): void {
  const rng = makeRng(seed);
  const minDim = Math.min(w, h);
  // Large translucent warm-gray smoke wisps.
  const wispCount = 7;
  for (let i = 0; i < wispCount; i += 1) {
    const cx = (0.05 + rng() * 0.9) * w;
    const cy = (0.05 + rng() * 0.9) * h;
    const r = (0.34 + rng() * 0.5) * Math.max(minDim, w * 0.62);
    const peak = (0.09 + rng() * 0.075).toFixed(3);
    const g = c.createRadialGradient(cx, cy, 0, cx, cy, r);
    g.addColorStop(0, `rgba(168,162,150,${peak})`);
    g.addColorStop(0.55, `rgba(152,146,136,${(Number(peak) * 0.55).toFixed(3)})`);
    g.addColorStop(1, 'rgba(152,146,136,0)');
    c.fillStyle = g;
    c.fillRect(0, 0, w, h);
  }
  // Dark soot smudges / dirty-lens blotches.
  const sootCount = 5;
  for (let i = 0; i < sootCount; i += 1) {
    const cx = (0.05 + rng() * 0.9) * w;
    const cy = (0.05 + rng() * 0.9) * h;
    const r = (0.22 + rng() * 0.34) * Math.max(minDim, w * 0.55);
    const peak = (0.14 + rng() * 0.1).toFixed(3);
    const g = c.createRadialGradient(cx, cy, 0, cx, cy, r);
    g.addColorStop(0, `rgba(14,13,12,${peak})`);
    g.addColorStop(0.6, `rgba(14,13,12,${(Number(peak) * 0.5).toFixed(3)})`);
    g.addColorStop(1, 'rgba(14,13,12,0)');
    c.fillStyle = g;
    c.fillRect(0, 0, w, h);
  }
  // Faint scratches (thin, slightly angled near-vertical hairlines).
  const scratchCount = 26;
  c.lineCap = 'round';
  for (let i = 0; i < scratchCount; i += 1) {
    const x = Math.floor(rng() * w) + 0.5;
    const y = Math.floor(rng() * h) + 0.5;
    const len = 6 + rng() * 24;
    const angle = -Math.PI / 2 + (rng() - 0.5) * 0.7;
    const a = (0.08 + rng() * 0.1).toFixed(3);
    c.strokeStyle = `rgba(230,224,212,${a})`;
    c.lineWidth = rng() < 0.75 ? 0.6 : 1;
    c.beginPath();
    c.moveTo(x, y);
    c.lineTo(x + Math.cos(angle) * len, y + Math.sin(angle) * len);
    c.stroke();
  }
  // A few tiny dust specks.
  for (let i = 0; i < 36; i += 1) {
    const x = Math.floor(rng() * w);
    const y = Math.floor(rng() * h);
    const size = rng() < 0.8 ? 1 : 2;
    const a = (0.06 + rng() * 0.1).toFixed(3);
    c.fillStyle = rng() < 0.5 ? `rgba(214,208,196,${a})` : `rgba(16,15,14,${a})`;
    c.fillRect(x, y, size, size);
  }
}

interface HudStrings {
  time: string;
  nav: string;
  pt: string;
  fov: string;
  range: string;
  navValue: string;
  temp: string;
  speed: string;
  altitude: string;
  dest: string;
  ctrl: string;
  stab: string;
  lat: string;
  lon: string;
  dp: string;
}

function formatHudStrings(snap: TelemetrySnapshot): HudStrings {
  return {
    time: `TIME ${snap.clock}`,
    nav: `NAV   ${pad3(snap.navHeading)}°`,
    pt: `PT    ${fmtSigned(snap.panDeg)} ${fmtSigned(snap.tiltDeg)}`,
    fov: `FOV   ${snap.fovDeg}°`,
    range: `[${snap.range.toFixed(1)}]`,
    navValue: `NAV [${snap.navValue.toFixed(1)}]`,
    temp: `[${snap.tempC.toFixed(1)}°C]`,
    speed: `SPD    ${snap.speed.toFixed(1)} m/s`,
    altitude: `ALT    ${snap.altitude} m`,
    dest: `DEST   ${snap.destText}`,
    ctrl: `CTRL MODE  ${snap.ctrlMode}`,
    stab: snap.stab.toFixed(2),
    lat: `LAT   ${snap.lat}`,
    lon: `LON   ${snap.lon}`,
    dp: `DP    ${snap.dp.toFixed(1)}`,
  };
}

interface HudMarkerCache {
  brackets: Array<CameraMarker | null>;
  rec: CameraMarker | null;
  cam: CameraMarker | null;
  clock: CameraMarker | null;
  scale: CameraMarker | null;
}

function cacheHudMarkers(layout: CameraLayout): HudMarkerCache {
  const brackets: Array<CameraMarker | null> = [];
  for (let i = 0; i < BRACKET_IDS.length; i += 1) {
    brackets.push(findMarker(layout.markers, BRACKET_IDS[i]));
  }
  return {
    brackets,
    rec: findMarker(layout.markers, 'rec'),
    cam: findMarker(layout.markers, 'cam'),
    clock: findMarker(layout.markers, 'clock'),
    scale: findMarker(layout.markers, 'scale'),
  };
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

  private haloCanvas: HTMLCanvasElement | null = null;
  private haloCtx: CanvasRenderingContext2D | null = null;
  private haloW = 0;
  private haloH = 0;

  private overlayCanvas: HTMLCanvasElement | null = null;
  private overlayW = 0;
  private overlayH = 0;

  private smudgeCanvas: HTMLCanvasElement | null = null;
  private smudgeW = 0;
  private smudgeH = 0;

  private noiseTiles: HTMLCanvasElement[] | null = null;
  private noiseAttempted = false;
  private patternCtx: CanvasRenderingContext2D | null = null;
  private patterns: CanvasPattern[] | null = null;

  private layoutW = -1;
  private layoutH = -1;
  private layout: CameraLayout | null = null;
  private hudMarkers: HudMarkerCache | null = null;

  private frameW = -1;
  private frameH = -1;
  private frame: FrameGeometry | null = null;

  /** Cached formatted HUD strings + snapshot time (refreshed at 4–8Hz). */
  private hudStrings: HudStrings | null = null;
  private hudTime = Number.NaN;
  private hudRefreshCount = 0;
  /** True while the canvas telemetry HUD is shown (title/attract only). */
  private hudVisible = true;

  /** Number of telemetry snapshot/string refreshes performed (debug/tests). */
  get telemetryRefreshCount(): number {
    return this.hudRefreshCount;
  }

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
   * low-res glow buffer (~1/4 resolution), the tiny halo buffer (~1/4 of glow,
   * ~1/16 of the view), the single cached overlay (scanlines + vignette +
   * localized fog/soot mottling) and the low-res smudge layer. Invalidates the
   * telemetry string cache. Safe without DOM.
   */
  resize(viewW: number, viewH: number, dpr: number): void {
    const w = Number.isFinite(viewW) && viewW > 0 ? viewW : 1;
    const h = Number.isFinite(viewH) && viewH > 0 ? viewH : 1;
    const d = Number.isFinite(dpr) ? clamp(dpr, 1, 2) : 1;
    if (
      w === this.viewW &&
      h === this.viewH &&
      d === this.dpr &&
      this.glowCtx &&
      this.haloCanvas &&
      this.overlayCanvas &&
      this.smudgeCanvas
    ) {
      return;
    }
    this.viewW = w;
    this.viewH = h;
    this.dpr = d;
    // Force telemetry strings/snapshot to refresh on the next frame.
    this.hudStrings = null;
    this.hudTime = Number.NaN;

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

    // Tiny halation buffer: downsample target for the wide soft bloom pass.
    if (this.glowW > 0 && this.glowH > 0) {
      const hd = haloDownsample(this.glowW, this.glowH, HALO_FACTOR);
      if (!this.haloCanvas || !this.haloCtx || hd.width !== this.haloW || hd.height !== this.haloH) {
        releaseCanvas(this.haloCanvas);
        this.haloCanvas = null;
        this.haloCtx = null;
        this.haloW = 0;
        this.haloH = 0;
        const hs = createSurface(hd.width, hd.height);
        if (hs) {
          this.haloCanvas = hs.canvas;
          this.haloCtx = hs.ctx;
          this.haloW = hs.canvas.width;
          this.haloH = hs.canvas.height;
        }
      }
    } else if (this.haloCanvas) {
      releaseCanvas(this.haloCanvas);
      this.haloCanvas = null;
      this.haloCtx = null;
      this.haloW = 0;
      this.haloH = 0;
    }

    this.buildOverlay(Math.max(1, Math.round(w * d)), Math.max(1, Math.round(h * d)));
    this.ensureSmudge(w, h);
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
   * Downsample the current glowCanvas into the tiny halo buffer (bilinear).
   * Returns the halo canvas, or null if unavailable/not created.
   */
  private downsampleHalo(sw: number, sh: number): HTMLCanvasElement | null {
    const hc = this.haloCanvas;
    const h = this.haloCtx;
    const glow = this.glowCanvas;
    const hw = this.haloW;
    const hh = this.haloH;
    if (!hc || !h || !glow || hw <= 0 || hh <= 0) return null;
    if (
      typeof h.save !== 'function' ||
      typeof h.restore !== 'function' ||
      typeof h.setTransform !== 'function' ||
      typeof h.clearRect !== 'function' ||
      typeof h.drawImage !== 'function'
    ) {
      return null;
    }
    try {
      h.save();
      try {
        h.setTransform(1, 0, 0, 1, 0, 0);
        h.globalAlpha = 1;
        h.globalCompositeOperation = 'source-over';
        h.imageSmoothingEnabled = true;
        try {
          h.imageSmoothingQuality = 'high';
        } catch {
          /* optional */
        }
        h.clearRect(0, 0, hw, hh);
        h.drawImage(glow, 0, 0, sw, sh, 0, 0, hw, hh);
      } finally {
        try {
          h.restore();
        } catch {
          /* ignore */
        }
      }
      return hc;
    } catch {
      return null;
    }
  }

  /**
   * Composite the low-res glow onto the main ctx (already in CSS px) with
   * three bilinear-upscaled 'screen' passes: tight bloom, spread halo and a
   * wide low-alpha halation pass drawn from the tiny halo buffer (downsampled
   * from glowCanvas each frame, then upscaled full-view). Screen blending is
   * non-saturating — strong halo on dark ground, minimal lift on already-bright
   * cores, so dense clusters keep their silhouettes and cores stay unblown.
   * No-op when strength ≤ 0 / buffer missing.
   */
  compositeGlow(ctx: CanvasRenderingContext2D, strength = 1): void {
    const plan = bloomPassAlphas(strength);
    if (plan.total <= 0) return;
    if (!ctx || !this.glowCanvas || this.viewW <= 0 || this.viewH <= 0) return;
    if (typeof ctx.save !== 'function' || typeof ctx.drawImage !== 'function') return;
    const sw = this.glowCanvas.width;
    const sh = this.glowCanvas.height;
    if (sw <= 0 || sh <= 0) return;
    const haloCanvas = this.downsampleHalo(sw, sh);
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
      // Pass 2 — slightly expanded halo.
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
      // Pass 3 — wide low-alpha halation: tiny blurred halo buffer upscaled
      // full-view (falls back to stretched glow only if the halo is missing).
      ctx.globalAlpha = plan.halation;
      if (haloCanvas && this.haloW > 0 && this.haloH > 0) {
        ctx.drawImage(
          haloCanvas,
          0,
          0,
          this.haloW,
          this.haloH,
          0,
          0,
          this.viewW,
          this.viewH,
        );
      } else {
        const halo = bloomHalationPx(this.viewW);
        ctx.drawImage(
          this.glowCanvas,
          0,
          0,
          sw,
          sh,
          -halo,
          -halo,
          this.viewW + halo * 2,
          this.viewH + halo * 2,
        );
      }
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
   * Final pod-feed look: thick grain (only when effects.grain), intermittent
   * glitch tearing, cached scanline+vignette overlay (exactly once), rolling
   * scan noise, letterbox bars + frame hairline, and live telemetry HUD.
   */
  applyPost(
    ctx: CanvasRenderingContext2D,
    viewW: number,
    viewH: number,
    timeSec: number,
    effects: RenderEffects,
    state?: Readonly<GameState>,
    showTelemetry = true,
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

    // 0. Low-frequency dirty-film smudge/smoke blotches (once, drifted).
    this.drawSmudge(ctx, w, h, t, reduced);

    // 1. Dual-scale film/IR grain (two pattern fills, strictly gated by settings).
    if (grain) this.drawGrain(ctx, w, h, t, reduced);

    // 2. Intermittent horizontal tearing + noise streaks (suppressed when
    //    reducedMotion; tears the already-drawn world+grain pixels).
    this.applyGlitch(ctx, w, h, t, reduced);

    // 3. Single cached overlay: scanlines + vignette + localized fog/soot mottle.
    this.drawOverlay(ctx, w, h, t, reduced);

    // 4. Rolling scan-noise band + moving horizontal noise line.
    this.drawScanNoise(ctx, w, h, t, reduced);

    // 5. Letterbox bars + hairline frame (near viewport edges only).
    this.drawFrame(ctx, w, h);

    // 6. Canvas telemetry HUD (camera markers, REC/CAM/TIME/IR/NAV/METRICS...)
    //    ONLY in the title/attract feed. During gameplay DOM `.telemetry` owns
    //    those corner blocks, so the canvas layer draws no text/markers there.
    if (showTelemetry) {
      if (!this.hudVisible) {
        this.hudVisible = true;
        this.hudStrings = null;
        this.hudTime = Number.NaN;
      }
      this.drawHud(ctx, w, h, t, reduced, state);
    } else if (this.hudVisible) {
      this.hudVisible = false;
    }
  }

  /** Release every offscreen buffer (safe to call repeatedly). */
  dispose(): void {
    releaseCanvas(this.glowCanvas);
    releaseCanvas(this.haloCanvas);
    releaseCanvas(this.overlayCanvas);
    releaseCanvas(this.smudgeCanvas);
    if (this.noiseTiles) {
      for (const tile of this.noiseTiles) releaseCanvas(tile);
    }
    this.glowCanvas = null;
    this.glowCtx = null;
    this.glowW = 0;
    this.glowH = 0;
    this.haloCanvas = null;
    this.haloCtx = null;
    this.haloW = 0;
    this.haloH = 0;
    this.overlayCanvas = null;
    this.overlayW = 0;
    this.overlayH = 0;
    this.smudgeCanvas = null;
    this.smudgeW = 0;
    this.smudgeH = 0;
    this.noiseTiles = null;
    this.noiseAttempted = false;
    this.patternCtx = null;
    this.patterns = null;
    this.layout = null;
    this.hudMarkers = null;
    this.layoutW = -1;
    this.layoutH = -1;
    this.frame = null;
    this.frameW = -1;
    this.frameH = -1;
    this.hudStrings = null;
    this.hudTime = Number.NaN;
    this.hudVisible = true;
    this.hudRefreshCount = 0;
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

  /** Build/paint the low-res smudge buffer on resize only (DOM-guarded). */
  private ensureSmudge(w: number, h: number): void {
    const dims = smudgeDownsample(w, h);
    if (this.smudgeCanvas && this.smudgeW === dims.width && this.smudgeH === dims.height) return;
    releaseCanvas(this.smudgeCanvas);
    this.smudgeCanvas = null;
    this.smudgeW = dims.width;
    this.smudgeH = dims.height;
    const surf = createSurface(dims.width, dims.height);
    if (!surf) return;
    this.smudgeCanvas = surf.canvas;
    paintSmudgeCanvas(surf.ctx, surf.canvas.width, surf.canvas.height, 0x51d6e1);
  }

  /**
   * Draw the upscaled dirty-film smudge layer once per frame (source-over,
   * alpha 0.35–0.6) with very slow deterministic drift; static under
   * reducedMotion. No-op when no smudge buffer exists (non-DOM).
   */
  private drawSmudge(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    t: number,
    reduced: boolean,
  ): void {
    const sm = this.smudgeCanvas;
    if (!sm || sm.width <= 0 || sm.height <= 0) return;
    if (typeof ctx.drawImage !== 'function' || typeof ctx.save !== 'function') return;
    const drift = smudgeDrift(t, reduced, w, h);
    const overX = Math.max(8, w * SMUDGE_OVERSCAN_X);
    const overY = Math.max(8, h * SMUDGE_OVERSCAN_Y);
    ctx.save();
    try {
      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = clamp(reduced ? SMUDGE_REDUCED_ALPHA : SMUDGE_ALPHA, 0, 1);
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(
        sm,
        0,
        0,
        sm.width,
        sm.height,
        -overX + drift.dx,
        -overY + drift.dy,
        w + overX * 2,
        h + overY * 2,
      );
    } catch {
      /* skip smudge layer on failure */
    } finally {
      try {
        ctx.restore();
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * Single baked overlay: softened scanlines, dark warm-black vignette + edge
   * darkening, localized radial fog patches, dark soot mottle patches,
   * horizontal smoke bands and a modest warm-gray flat lift (filmTone).
   * Every gradient is created here once per resize.
   */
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
    const tone = filmTone();
    const dark = (a: number): string => `${DARK_WARM}${clamp01(a).toFixed(3)})`;
    const haze = (a: number): string =>
      `rgba(${tone.haze.r},${tone.haze.g},${tone.haze.b},${clamp01(a).toFixed(3)})`;

    // 1) Softened horizontal scanlines (device-pixel crisp) + faint raster.
    const step = Math.max(2, Math.round(3.5 * d));
    const lineH = Math.max(1, Math.round(d));
    c.fillStyle = dark(tone.scanlineAlpha);
    for (let y = 0; y < oh; y += step) c.fillRect(0, y, ow, lineH);
    c.fillStyle = haze(tone.scanlineLightAlpha);
    const subY = lineH + Math.floor(lineH / 2);
    for (let y = 0; y < oh; y += step) c.fillRect(0, y + subY, ow, 1);

    // 2) Softened radial vignette, neutral warm black (corners stay dark gray
    //    once the haze/fog lift below is composited on top).
    const cx = ow / 2;
    const cy = oh / 2;
    const minDim = Math.min(ow, oh);
    const r0 = minDim * 0.34;
    const r1 = Math.hypot(ow, oh) * 0.58;
    const vg = c.createRadialGradient(cx, cy, r0, cx, cy, r1);
    vg.addColorStop(0, dark(0));
    vg.addColorStop(0.58, dark(0.05));
    vg.addColorStop(0.84, dark(tone.vignetteMaxAlpha * 0.52));
    vg.addColorStop(1, dark(tone.vignetteMaxAlpha));
    c.fillStyle = vg;
    c.fillRect(0, 0, ow, oh);

    // 3) Softened top/bottom + left/right edge darkening.
    const eg = c.createLinearGradient(0, 0, 0, oh);
    eg.addColorStop(0, dark(tone.edgeVAlpha));
    eg.addColorStop(0.1, dark(0));
    eg.addColorStop(0.9, dark(0));
    eg.addColorStop(1, dark(tone.edgeVAlpha));
    c.fillStyle = eg;
    c.fillRect(0, 0, ow, oh);

    const eh = c.createLinearGradient(0, 0, ow, 0);
    eh.addColorStop(0, dark(tone.edgeHAlpha));
    eh.addColorStop(0.08, dark(0));
    eh.addColorStop(0.92, dark(0));
    eh.addColorStop(1, dark(tone.edgeHAlpha));
    c.fillStyle = eh;
    c.fillRect(0, 0, ow, oh);

    // 4) Baked soft radial fog patches (localized warm-gray smoke, not a wash).
    for (let i = 0; i < tone.fogPatches.length; i += 1) {
      const p = tone.fogPatches[i];
      const fx = p.cx * ow;
      const fy = p.cy * oh;
      const fr = Math.max(1, p.radius * minDim);
      const peak = tone.fogAlpha * p.alpha;
      const fg = c.createRadialGradient(fx, fy, 0, fx, fy, fr);
      fg.addColorStop(0, haze(peak));
      fg.addColorStop(0.5, haze(peak * 0.58));
      fg.addColorStop(1, haze(0));
      c.fillStyle = fg;
      c.fillRect(0, 0, ow, oh);
    }

    // 4b) Baked dark soot mottling patches (low-frequency film blotches).
    for (let i = 0; i < tone.sootPatches.length; i += 1) {
      const p = tone.sootPatches[i];
      const sx = p.cx * ow;
      const sy = p.cy * oh;
      const sr = Math.max(1, p.radius * minDim);
      const peak = tone.sootAlpha * p.alpha;
      const sg = c.createRadialGradient(sx, sy, 0, sx, sy, sr);
      sg.addColorStop(0, dark(peak));
      sg.addColorStop(0.55, dark(peak * 0.52));
      sg.addColorStop(1, dark(0));
      c.fillStyle = sg;
      c.fillRect(0, 0, ow, oh);
    }

    // 5) Two soft horizontal smoke bands.
    const sb1 = c.createLinearGradient(0, oh * 0.12, 0, oh * 0.54);
    sb1.addColorStop(0, haze(0));
    sb1.addColorStop(0.38, haze(tone.smokeAlpha));
    sb1.addColorStop(0.66, haze(tone.smokeAlpha * 0.78));
    sb1.addColorStop(1, haze(0));
    c.fillStyle = sb1;
    c.fillRect(0, 0, ow, oh);

    const sb2 = c.createLinearGradient(0, oh * 0.52, 0, oh * 0.96);
    sb2.addColorStop(0, haze(0));
    sb2.addColorStop(0.45, haze(tone.smokeAlpha * 0.85));
    sb2.addColorStop(0.72, haze(tone.smokeAlpha * 0.55));
    sb2.addColorStop(1, haze(0));
    c.fillStyle = sb2;
    c.fillRect(0, 0, ow, oh);

    // 6) Modest flat warm-gray base lift: darker shadows, never pitch black.
    c.fillStyle = haze(tone.hazeAlpha);
    c.fillRect(0, 0, ow, oh);
  }

  private drawOverlay(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    t: number,
    reduced: boolean,
  ): void {
    this.ensureOverlay(w, h);
    const ov = this.overlayCanvas;
    if (!ov) return;
    if (typeof ctx.drawImage !== 'function' || typeof ctx.setTransform !== 'function') return;
    try {
      const cw = ctx.canvas && ctx.canvas.width > 0 ? ctx.canvas.width : this.overlayW;
      const ch = ctx.canvas && ctx.canvas.height > 0 ? ctx.canvas.height : this.overlayH;
      const flick = reduced
        ? 1
        : 0.94 + 0.06 * (0.5 + 0.5 * Math.sin(t * 11.3) * Math.sin(t * 2.7));
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = clamp(flick, 0.9, 1);
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(ov, 0, 0, this.overlayW, this.overlayH, 0, 0, cw, ch);
      ctx.restore();
    } catch {
      try {
        ctx.restore();
      } catch {
        /* ignore */
      }
    }
  }

  private drawScanNoise(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    t: number,
    reduced: boolean,
  ): void {
    const plan = scanNoisePlan(t, reduced, w, h);
    ctx.save();
    try {
      ctx.globalCompositeOperation = 'source-over';
      for (let i = 0; i < plan.bands.length; i += 1) {
        const b = plan.bands[i];
        if (b.alpha <= 0.001) continue;
        ctx.fillStyle = b.tone === 'dark' ? TONE_DARK : TONE_LIGHT;
        ctx.globalAlpha = clamp(b.alpha, 0, 1);
        ctx.fillRect(b.x, b.y, b.width, b.height);
      }
      if (plan.lineAlpha > 0.001) {
        ctx.fillStyle = TONE_LIGHT;
        ctx.globalAlpha = clamp(plan.lineAlpha, 0, 1);
        ctx.fillRect(0, plan.lineY, w, 1);
      }
    } catch {
      /* ignore */
    } finally {
      try {
        ctx.restore();
      } catch {
        /* ignore */
      }
    }
  }

  private ensureNoiseTiles(): void {
    if (this.noiseTiles || this.noiseAttempted) return;
    this.noiseAttempted = true;
    const tiles: HTMLCanvasElement[] = [];
    for (let i = 0; i < GRAIN_TILE_COUNT; i += 1) {
      const surf = createSurface(GRAIN_TILE_SIZE, GRAIN_TILE_SIZE);
      if (!surf) return;
      paintNoiseTile(surf.ctx, GRAIN_TILE_SIZE, 0x51a7e3 + i * 7919);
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
    const plan = grainPlan(t, reduced);
    const T = GRAIN_TILE_SIZE;
    for (let i = 0; i < plan.layers.length; i += 1) {
      const layer = plan.layers[i];
      const pattern = patterns[layer.tile] ?? patterns[0];
      if (!pattern) continue;
      const ox = layer.offsetX;
      const oy = layer.offsetY;
      ctx.save();
      try {
        ctx.globalCompositeOperation = layer.composite;
        ctx.globalAlpha = clamp(layer.alpha, 0, 1);
        ctx.fillStyle = pattern;
        ctx.translate(ox, oy);
        ctx.fillRect(-ox, -oy, w + T, h + T);
      } catch {
        /* skip layer */
      } finally {
        try {
          ctx.restore();
        } catch {
          /* ignore */
        }
      }
    }
  }

  private applyGlitch(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    t: number,
    reduced: boolean,
  ): void {
    const burst = glitchBurst(t, reduced, w, h);
    if (!burst.active || burst.bands.length === 0 || burst.intensity <= 0.001) return;
    ctx.save();
    try {
      const canvas = ctx.canvas ? ctx.canvas : null;
      const cw = canvas && canvas.width > 0 ? canvas.width : 0;
      const ch = canvas && canvas.height > 0 ? canvas.height : 0;
      if (
        canvas &&
        cw > 0 &&
        ch > 0 &&
        typeof ctx.setTransform === 'function' &&
        typeof ctx.drawImage === 'function'
      ) {
        // Tear already-drawn world+grain pixels in device space, then draw
        // bright noise streaks on top.
        const sx = cw / w;
        const sy = ch / h;
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.globalCompositeOperation = 'source-over';
        ctx.globalAlpha = 1;
        for (let i = 0; i < burst.bands.length; i += 1) {
          const band = burst.bands[i];
          const devY = clamp(Math.round(band.y * sy), 0, Math.max(0, ch - 1));
          const devH = clamp(Math.round(band.height * sy), 1, Math.max(1, ch - devY));
          const dx = Math.round(band.offsetX * sx);
          if (dx > 0 && dx < cw - 1) {
            ctx.drawImage(canvas, 0, devY, cw - dx, devH, dx, devY, cw - dx, devH);
          } else if (dx < 0 && -dx < cw - 1) {
            const d = -dx;
            ctx.drawImage(canvas, d, devY, cw - d, devH, 0, devY, cw - d, devH);
          }
        }
        ctx.globalCompositeOperation = 'screen';
        ctx.fillStyle = TONE_LIGHT;
        for (let i = 0; i < burst.bands.length; i += 1) {
          const band = burst.bands[i];
          for (let j = 0; j < band.streaks.length; j += 1) {
            const s = band.streaks[j];
            ctx.globalAlpha = clamp(s.alpha, 0, 1);
            ctx.fillRect(
              Math.round(s.x * sx),
              Math.round(s.y * sy),
              Math.max(1, Math.round(s.width * sx)),
              Math.max(1, Math.round(s.height * sy)),
            );
          }
        }
        return;
      }
      // No readable canvas pixels (stub ctx): still flash the noise streaks.
      ctx.globalCompositeOperation = 'screen';
      ctx.fillStyle = TONE_LIGHT;
      for (let i = 0; i < burst.bands.length; i += 1) {
        const band = burst.bands[i];
        for (let j = 0; j < band.streaks.length; j += 1) {
          const s = band.streaks[j];
          ctx.globalAlpha = clamp(s.alpha, 0, 1);
          ctx.fillRect(s.x, s.y, s.width, s.height);
        }
      }
    } catch {
      /* tearing is best-effort; never break the frame */
    } finally {
      try {
        ctx.restore();
      } catch {
        /* ignore */
      }
    }
  }

  private drawFrame(ctx: CanvasRenderingContext2D, w: number, h: number): void {
    if (this.frameW !== w || this.frameH !== h || !this.frame) {
      this.frame = frameGeometry(w, h);
      this.frameW = w;
      this.frameH = h;
    }
    const fg = this.frame;
    ctx.save();
    try {
      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = 1;
      ctx.fillStyle = LETTERBOX_COLOR;
      ctx.fillRect(fg.topBar.x, fg.topBar.y, fg.topBar.width, fg.topBar.height);
      ctx.fillRect(fg.bottomBar.x, fg.bottomBar.y, fg.bottomBar.width, fg.bottomBar.height);

      // Thin warm-white hairline frame just inside the bars.
      ctx.globalAlpha = ALPHA.frame;
      ctx.strokeStyle = COL.frameLine;
      ctx.lineWidth = fg.lineWidth;
      ctx.beginPath();
      ctx.moveTo(fg.frame.left, fg.frame.top);
      ctx.lineTo(fg.frame.right, fg.frame.top);
      ctx.lineTo(fg.frame.right, fg.frame.bottom);
      ctx.lineTo(fg.frame.left, fg.frame.bottom);
      ctx.closePath();
      ctx.stroke();
    } catch {
      /* ignore */
    } finally {
      try {
        ctx.restore();
      } catch {
        /* ignore */
      }
    }
  }

  /** Outlined rectangle path (no fill/stroke change). */
  private boxPath(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
  ): void {
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + w, y);
    ctx.lineTo(x + w, y + h);
    ctx.lineTo(x, y + h);
    ctx.closePath();
    ctx.stroke();
  }

  /**
   * Return cached formatted HUD strings, refreshing the snapshot + strings at
   * HUD_TELEMETRY_HZ (slower under reducedMotion) or whenever the cache is
   * invalid (first frame, resize, time rollback). Keeps state reads to a few
   * per second instead of every frame.
   */
  private hudText(
    t: number,
    reduced: boolean,
    state?: Readonly<GameState>,
  ): HudStrings {
    const hz = reduced ? HUD_TELEMETRY_REDUCED_HZ : HUD_TELEMETRY_HZ;
    const interval = (1 / hz) * 0.98;
    const last = this.hudTime;
    const due =
      this.hudStrings === null ||
      !Number.isFinite(last) ||
      t < last ||
      t - last >= interval;
    if (due || !this.hudStrings) {
      this.hudStrings = formatHudStrings(telemetrySnapshot(state, t));
      this.hudTime = t;
      this.hudRefreshCount += 1;
    }
    return this.hudStrings;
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
    if (this.layoutW !== w || this.layoutH !== h || !this.layout || !this.hudMarkers) {
      this.layout = createCameraLayout(w, h);
      this.layoutW = w;
      this.layoutH = h;
      this.hudMarkers = cacheHudMarkers(this.layout);
    }
    const { safe } = this.layout;
    const markers = this.hudMarkers;
    if (safe.width < 64 || safe.height < 40) return;
    const hud = this.hudText(t, reduced, state);
    const full = safe.width >= 420 && safe.height >= 200;
    const leftX = safe.left + 16;
    const rightX = safe.right - 16;
    const midY = safe.top + safe.height * 0.5;

    ctx.save();
    try {
      ctx.lineJoin = 'miter';
      ctx.textBaseline = 'middle';

      /* -------- corner brackets on the safe playfield corners -------- */
      ctx.strokeStyle = COL.bracket;
      ctx.lineWidth = 1.5;
      ctx.globalAlpha = ALPHA.bracket;
      ctx.beginPath();
      for (let i = 0; i < BRACKET_IDS.length; i += 1) {
        const id = BRACKET_IDS[i];
        const k = markers.brackets[i];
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

      /* -------- REC dot + label (blinks unless reducedMotion) -------- */
      const rec = markers.rec;
      if (rec) {
        let pulse = 1;
        if (!reduced) {
          const phase = Math.sin((t * Math.PI * 2) / 1.25);
          pulse = phase > -0.25 ? 1 : 0.22;
        }
        ctx.globalAlpha = ALPHA.primary * pulse;
        ctx.fillStyle = THERMAL.hot;
        ctx.beginPath();
        ctx.arc(rec.x + 4, rec.y, 3, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalAlpha = ALPHA.primary;
        ctx.fillStyle = COL.primary;
        ctx.font = FONT_SMALL;
        ctx.textAlign = 'left';
        ctx.fillText('REC', rec.x + 12, rec.y + 0.5);
      }

      /* -------- top-right: CAM-02 -------- */
      const cam = markers.cam;
      if (cam) {
        ctx.globalAlpha = ALPHA.primarySoft;
        ctx.fillStyle = COL.primary;
        ctx.font = FONT_SMALL;
        ctx.textAlign = 'right';
        ctx.fillText(CAMERA_ID, cam.x, cam.y + 0.5);
      }

      if (!full) {
        const clock = markers.clock;
        if (clock && safe.width >= 160) {
          ctx.globalAlpha = ALPHA.primarySoft;
          ctx.fillStyle = COL.primary;
          ctx.font = FONT_SMALL;
          ctx.textAlign = 'right';
          ctx.fillText(hud.time, clock.x, clock.y + 0.5);
        }
        return;
      }

      /* -------- right-upper: TIME / IR / date -------- */
      const clock = markers.clock;
      if (clock) {
        ctx.globalAlpha = ALPHA.primarySoft;
        ctx.fillStyle = COL.primary;
        ctx.font = FONT_SMALL;
        ctx.textAlign = 'right';
        ctx.fillText(hud.time, clock.x, clock.y + 0.5);
      }
      ctx.font = FONT_MICRO;
      ctx.textAlign = 'right';
      ctx.fillStyle = COL.secondary;
      ctx.globalAlpha = ALPHA.secondary;
      ctx.fillText('IR    LWIR', rightX, safe.top + 44);
      ctx.fillText(CAMERA_DATE, rightX, safe.top + 56);

      /* -------- left-upper: NAV / PT / FOV with tick ruler -------- */
      ctx.strokeStyle = COL.tick;
      ctx.lineWidth = 1;
      ctx.globalAlpha = ALPHA.decorative;
      ctx.beginPath();
      ctx.moveTo(leftX - 8, safe.top + 27);
      ctx.lineTo(leftX - 8, safe.top + 60);
      for (let i = 0; i < 5; i += 1) {
        const ty = safe.top + 27 + i * 8;
        ctx.moveTo(leftX - 8, ty);
        ctx.lineTo(leftX - 8 + (i % 2 === 0 ? 5 : 3), ty);
      }
      ctx.stroke();

      ctx.textAlign = 'left';
      ctx.font = FONT_SMALL;
      ctx.fillStyle = COL.primary;
      ctx.globalAlpha = ALPHA.primary;
      ctx.fillText(hud.nav, leftX, safe.top + 32);
      ctx.font = FONT_MICRO;
      ctx.fillStyle = COL.secondary;
      ctx.globalAlpha = ALPHA.secondary;
      ctx.fillText(hud.pt, leftX, safe.top + 44);
      ctx.fillText(hud.fov, leftX, safe.top + 56);

      /* -------- left-mid: ruled boxed range readout [154.0] -------- */
      const rulerX = leftX - 8;
      ctx.strokeStyle = COL.tick;
      ctx.lineWidth = 1;
      ctx.globalAlpha = ALPHA.decorative;
      ctx.beginPath();
      ctx.moveTo(rulerX, midY - 28);
      ctx.lineTo(rulerX, midY + 28);
      for (let i = 0; i <= 8; i += 1) {
        const ty = midY - 28 + i * 7;
        ctx.moveTo(rulerX, ty);
        ctx.lineTo(rulerX + (i % 2 === 0 ? 5 : 3), ty);
      }
      ctx.stroke();

      ctx.textAlign = 'left';
      ctx.font = FONT_MICRO;
      ctx.fillStyle = COL.secondary;
      ctx.globalAlpha = ALPHA.caption;
      ctx.fillText('RNG', leftX, midY - 18);
      ctx.strokeStyle = COL.box;
      ctx.lineWidth = 1;
      ctx.globalAlpha = ALPHA.box;
      this.boxPath(ctx, leftX - 5, midY - 8, 60, 16);
      ctx.font = FONT_SMALL;
      ctx.fillStyle = COL.bright;
      ctx.globalAlpha = ALPHA.primary;
      ctx.fillText(hud.range, leftX, midY + 0.5);

      /* -------- right-mid: NAV [0.0] + vertical temperature ruler -------- */
      const scaleMarker = markers.scale;
      if (scaleMarker && safe.height >= 230) {
        ctx.font = FONT_SMALL;
        ctx.textAlign = 'right';
        ctx.fillStyle = COL.primary;
        ctx.globalAlpha = ALPHA.primarySoft;
        ctx.fillText(hud.navValue, rightX, scaleMarker.y - 24);

        const barX = scaleMarker.x + 2;
        const barTop = scaleMarker.y;
        const barBottom = barTop + SCALE_HEIGHT;
        const stepH = SCALE_HEIGHT / SCALE_STEPS;
        ctx.globalAlpha = 1;
        for (let i = 0; i < SCALE_STEPS; i += 1) {
          ctx.fillStyle = SCALE_COLORS[SCALE_STEPS - 1 - i] ?? THERMAL.coolWhite;
          ctx.fillRect(barX, barTop + i * stepH, SCALE_WIDTH, stepH + 0.5);
        }
        ctx.strokeStyle = COL.tick;
        ctx.lineWidth = 1;
        ctx.globalAlpha = ALPHA.decorative;
        ctx.beginPath();
        for (let i = 0; i <= 8; i += 1) {
          const ty = barTop + (i / 8) * SCALE_HEIGHT;
          ctx.moveTo(barX - (i % 2 === 0 ? 5 : 3), ty);
          ctx.lineTo(barX, ty);
        }
        ctx.stroke();

        ctx.font = FONT_MICRO;
        ctx.textAlign = 'right';
        ctx.fillStyle = COL.secondary;
        ctx.globalAlpha = ALPHA.secondary;
        ctx.fillText('42°C', barX - 7, barTop);
        ctx.fillText('18°C', barX - 7, barBottom);
        ctx.globalAlpha = ALPHA.caption;
        ctx.fillText('TEMP', scaleMarker.x, barTop - 10);
        ctx.font = FONT_SMALL;
        ctx.fillStyle = COL.primary;
        ctx.globalAlpha = ALPHA.primary;
        ctx.fillText(hud.temp, scaleMarker.x, barBottom + 14);
      }

      /* -------- left-lower: METRICS / SPD / ALT / DEST / CTRL MODE / STAB -------- */
      const baseY = safe.bottom - 8;
      ctx.textAlign = 'left';
      ctx.font = FONT_SMALL;
      ctx.fillStyle = COL.bright;
      ctx.globalAlpha = ALPHA.primary;
      ctx.fillText('METRICS', leftX, baseY - 60);

      ctx.font = FONT_MICRO;
      ctx.fillStyle = COL.secondary;
      ctx.globalAlpha = ALPHA.secondary;
      ctx.fillText(hud.speed, leftX, baseY - 48);
      ctx.fillText(hud.altitude, leftX, baseY - 36);
      ctx.fillText(hud.dest, leftX, baseY - 24);
      ctx.fillText(hud.ctrl, leftX, baseY - 12);

      ctx.fillStyle = COL.bright;
      ctx.globalAlpha = ALPHA.primarySoft;
      ctx.fillText('STAB', leftX, baseY);
      const stabBoxX = leftX + 44;
      const stabBoxY = baseY - 8;
      ctx.strokeStyle = COL.box;
      ctx.lineWidth = 1;
      ctx.globalAlpha = ALPHA.box;
      this.boxPath(ctx, stabBoxX, stabBoxY, 40, 15);
      ctx.font = FONT_MICRO;
      ctx.fillStyle = COL.primary;
      ctx.globalAlpha = ALPHA.primary;
      ctx.fillText(hud.stab, stabBoxX + 5, baseY + 0.5);

      /* -------- right-lower: DRONE POD / LAT / LON / DP -------- */
      ctx.textAlign = 'right';
      ctx.font = FONT_SMALL;
      ctx.fillStyle = COL.bright;
      ctx.globalAlpha = ALPHA.primary;
      ctx.fillText('DRONE POD', rightX, baseY - 36);
      ctx.font = FONT_MICRO;
      ctx.fillStyle = COL.secondary;
      ctx.globalAlpha = ALPHA.secondary;
      ctx.fillText(hud.lat, rightX, baseY - 24);
      ctx.fillText(hud.lon, rightX, baseY - 12);
      ctx.fillText(hud.dp, rightX, baseY);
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
