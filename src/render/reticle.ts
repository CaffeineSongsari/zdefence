/**
 * 잔열: AFTERHEAT — concept pod-feed reticle & target lock (CONCEPT-REDESIGN §1·§5.2).
 * Owned by: World/Thermal render team (manager).
 *
 * Large circular aiming reticle (diameter ≈ 64% of the feed height) with tick
 * marks, crosshair, center marker, outer corner brackets and a small `TGT` tag.
 * Pure geometry/tracking/target-selection helpers are exported for unit tests;
 * draw functions are DOM/canvas-only and never touch game state.
 */

import { BASE_CENTER } from '../game/config';
import type { Enemy, EnemyType, Vec2 } from '../game/types';
import { THERMAL, clamp, clamp01, rgba } from './palette';
import type { Projection } from './projection';

export type ReticleMode = 'prep' | 'combat' | 'attract';

export interface ReticleLayout {
  /** Full-viewport center. */
  cx: number;
  cy: number;
  /** Ring radius in CSS px. */
  radius: number;
  /** Ring diameter (≈ 0.64 × viewH, clamped to width). */
  diameter: number;
  /** Half-size of the square bounding the outer corner brackets. */
  bracketHalf: number;
  /** Arm length of each corner bracket. */
  bracketLen: number;
}

export const RETICLE_DIAMETER_FACTOR = 0.64;
export const RETICLE_WIDTH_LIMIT = 0.56;

export function computeReticleLayout(viewW: number, viewH: number): ReticleLayout {
  const w = Number.isFinite(viewW) && viewW > 0 ? viewW : 1280;
  const h = Number.isFinite(viewH) && viewH > 0 ? viewH : 720;
  let diameter = h * RETICLE_DIAMETER_FACTOR;
  diameter = Math.min(diameter, w * RETICLE_WIDTH_LIMIT);
  diameter = Math.max(96, diameter);
  const radius = diameter / 2;
  return {
    cx: w / 2,
    cy: h / 2,
    radius,
    diameter,
    bracketHalf: radius * 1.07,
    bracketLen: Math.max(14, radius * 0.1),
  };
}

/**
 * Priority target for the combat reticle: the most dangerous living boss
 * (higher phase first, then closer to the base); if no boss is alive, the
 * living infected closest to the base. Returns null when none are alive.
 */
export function selectPriorityTarget(enemies: readonly Enemy[] | null | undefined): Enemy | null {
  if (!enemies || enemies.length === 0) return null;
  let bestBoss: Enemy | null = null;
  let bestBossScore = Infinity;
  let best: Enemy | null = null;
  let bestDist = Infinity;
  for (let i = 0; i < enemies.length; i += 1) {
    const e = enemies[i];
    if (!e || !(e.hp > 0)) continue;
    const dx = e.x - BASE_CENTER.x;
    const dy = e.y - BASE_CENTER.y;
    const d2 = dx * dx + dy * dy;
    if (e.type === 'colossus') {
      const score = (3 - (e.bossPhase || 1)) * 1000 + d2;
      if (score < bestBossScore) {
        bestBossScore = score;
        bestBoss = e;
      }
    }
    if (d2 < bestDist) {
      bestDist = d2;
      best = e;
    }
  }
  return bestBoss ?? best;
}

/** Exponential smoothing step (frame-rate independent). Mutates `out`. */
export function advanceReticleInto(
  out: Vec2,
  targetX: number,
  targetY: number,
  dtSec: number,
  rate: number,
  snap: boolean,
): Vec2 {
  if (snap) {
    out.x = targetX;
    out.y = targetY;
    return out;
  }
  const dt = clamp(Number.isFinite(dtSec) ? dtSec : 0, 0, 0.1);
  const r = Math.max(0.01, Number.isFinite(rate) ? rate : 4);
  const k = 1 - Math.exp(-dt * r);
  out.x += (targetX - out.x) * k;
  out.y += (targetY - out.y) * k;
  return out;
}

/**
 * Desired reticle center: follow offset from the viewport center, limited to a
 * gentle travel box so the 64%-height circle stays readable without jitter.
 */
export function desiredReticleCenter(
  viewW: number,
  viewH: number,
  focusX: number | null,
  focusY: number | null,
  maxOffsetX: number,
  maxOffsetY: number,
): Vec2 {
  const cx = viewW / 2;
  const cy = viewH / 2;
  if (focusX === null || focusY === null || !Number.isFinite(focusX) || !Number.isFinite(focusY)) {
    return { x: cx, y: cy };
  }
  const ox = clamp((focusX - cx) * 0.5, -maxOffsetX, maxOffsetX);
  const oy = clamp((focusY - cy) * 0.5, -maxOffsetY, maxOffsetY);
  return { x: cx + ox, y: cy + oy };
}

export const ENEMY_TAGS: Record<EnemyType, string> = {
  walker: 'WALKER',
  runner: 'RUNNER',
  brute: 'BRUTE',
  screamer: 'SCREAMER',
  colossus: 'COLOSSUS',
};

export interface TargetLockInfo {
  /** Ground contact screen point. */
  x: number;
  y: number;
  /** Visual radius of the lock ring in CSS px. */
  radiusPx: number;
  type: EnemyType;
  hpRatio: number;
  label: string;
}

export function computeTargetLock(enemy: Enemy, proj: Projection, actorScale = 1.3): TargetLockInfo {
  const lock: TargetLockInfo = { x: 0, y: 0, radiusPx: 20, type: enemy.type, hpRatio: 1, label: 'TGT' };
  return fillTargetLock(lock, enemy, proj, actorScale);
}

/** Allocation-free variant: mutates `out` with the lock geometry for `enemy`. */
export function fillTargetLock(
  out: TargetLockInfo,
  enemy: Enemy,
  proj: Projection,
  actorScale = 1.3,
): TargetLockInfo {
  const scale = Number.isFinite(actorScale) && actorScale > 0 ? actorScale : 1.3;
  const tp = proj.tilePx;
  out.x = proj.originX + tp * (enemy.x * proj.ex.x + enemy.y * proj.ey.x);
  out.y = proj.originY + tp * (enemy.x * proj.ex.y + enemy.y * proj.ey.y);
  out.radiusPx = Math.max(18, enemy.radius * tp * 3.1 * scale);
  out.type = enemy.type;
  out.hpRatio = clamp01(enemy.hp / Math.max(1, enemy.maxHp));
  out.label = ENEMY_TAGS[enemy.type] ?? 'TGT';
  return out;
}

/* ------------------------------------------------------------------ */
/* Drawing (canvas only)                                               */
/* ------------------------------------------------------------------ */

const FONT_TAG = '600 9px "Consolas", "SFMono-Regular", "Menlo", "Liberation Mono", monospace';
const FONT_MICRO = '600 8px "Consolas", "SFMono-Regular", "Menlo", "Liberation Mono", monospace';

/* Quantized alpha lookup tables: zero rgba() string allocations per frame. */
const ALPHA_STEPS = 40;
function alphaTable(hex: string): string[] {
  const table: string[] = new Array<string>(ALPHA_STEPS + 1);
  for (let i = 0; i <= ALPHA_STEPS; i += 1) table[i] = rgba(hex, i / ALPHA_STEPS);
  return table;
}
const HOT_SOFT_A = alphaTable(THERMAL.hotSoft);
const HOT_WHITE_A = alphaTable(THERMAL.hot);
const INK_A = alphaTable(THERMAL.ink);
const CRIMSON_A = alphaTable(THERMAL.crimson);
const CRIMSON_BRIGHT_A = alphaTable(THERMAL.crimsonBright);
function tone(table: string[], alpha: number): string {
  return table[Math.round(clamp01(alpha) * ALPHA_STEPS)];
}

export interface ReticleDrawParams {
  layout: ReticleLayout;
  cx: number;
  cy: number;
  time: number;
  reduced: boolean;
  mode: ReticleMode;
  /** Optional target label shown in a tiny box under the TGT tag. */
  targetLabel?: string | null;
}

const ARC_UNDER = tone(INK_A, 0.34);
const CROSS_UNDER = tone(INK_A, 0.32);
const TGT_FILL = tone(INK_A, 0.58);
const LOCK_SEGS: ReadonlyArray<readonly [number, number]> = [
  [0.16, 1.3],
  [1.73, 2.87],
  [3.3, 4.44],
  [4.87, 6.01],
];

function strokeArcWithUnder(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  r: number,
  a0: number,
  a1: number,
  width: number,
  color: string,
): void {
  ctx.beginPath();
  ctx.arc(cx, cy, r, a0, a1);
  ctx.strokeStyle = ARC_UNDER;
  ctx.lineWidth = width + 2.2;
  ctx.stroke();
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.stroke();
}

function cornerBracket(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  sx: number,
  sy: number,
  half: number,
  arm: number,
  under: string,
  core: string,
  underW: number,
  coreW: number,
): void {
  const px = cx + sx * half;
  const py = cy + sy * half;
  ctx.beginPath();
  ctx.moveTo(px - sx * arm, py);
  ctx.lineTo(px, py);
  ctx.lineTo(px, py - sy * arm);
  ctx.strokeStyle = under;
  ctx.lineWidth = underW;
  ctx.stroke();
  ctx.strokeStyle = core;
  ctx.lineWidth = coreW;
  ctx.stroke();
}

/** Draw the large circular reticle (ring, ticks, crosshair, center, brackets, TGT box). */
export function drawReticle(ctx: CanvasRenderingContext2D, p: ReticleDrawParams): void {
  if (!ctx || !p || !p.layout) return;
  const L = p.layout;
  const cx = p.cx;
  const cy = p.cy;
  const R = L.radius;
  const reduced = !!p.reduced;
  const baseA = (reduced ? 0.62 : 0.84) * (p.mode === 'attract' ? 1.0 : 0.95);
  const hot = tone(HOT_SOFT_A, baseA);
  const dim = tone(HOT_SOFT_A, baseA * 0.4);
  const under = CROSS_UNDER;

  ctx.save();
  try {
    ctx.lineCap = 'butt';
    ctx.lineJoin = 'miter';

    /* Main thin ring with subtle dark separation. */
    strokeArcWithUnder(ctx, cx, cy, R, 0, Math.PI * 2, 1.25, hot);

    /* Faint inner guide ring. */
    ctx.beginPath();
    ctx.arc(cx, cy, R * 0.88, 0, Math.PI * 2);
    ctx.strokeStyle = tone(HOT_SOFT_A, baseA * 0.16);
    ctx.lineWidth = 0.8;
    ctx.stroke();

    /* Circumference ticks: 60 minor (6°), longer every 30°, longest at cardinals. */
    ctx.beginPath();
    for (let i = 0; i < 60; i += 1) {
      const a = (i / 60) * Math.PI * 2;
      const major = i % 5 === 0;
      const len = i % 15 === 0 ? 9 : major ? 5.5 : 3;
      const c = Math.cos(a);
      const s = Math.sin(a);
      ctx.moveTo(cx + c * (R + 2), cy + s * (R + 2));
      ctx.lineTo(cx + c * (R + 2 + len), cy + s * (R + 2 + len));
    }
    ctx.strokeStyle = tone(HOT_SOFT_A, baseA * 0.58);
    ctx.lineWidth = 1;
    ctx.stroke();

    /* Crosshair lines (gap around the center marker). */
    const gap = 15;
    ctx.beginPath();
    ctx.moveTo(cx - R * 0.985, cy);
    ctx.lineTo(cx - gap, cy);
    ctx.moveTo(cx + gap, cy);
    ctx.lineTo(cx + R * 0.985, cy);
    ctx.moveTo(cx, cy - R * 0.985);
    ctx.lineTo(cx, cy - gap * 0.8);
    ctx.moveTo(cx, cy + gap * 0.8);
    ctx.lineTo(cx, cy + R * 0.985);
    ctx.strokeStyle = under;
    ctx.lineWidth = 2.8;
    ctx.stroke();
    ctx.strokeStyle = dim;
    ctx.lineWidth = 0.95;
    ctx.stroke();

    /* Cardinal outer ticks just past the ring. */
    ctx.beginPath();
    ctx.moveTo(cx - R - 10, cy);
    ctx.lineTo(cx - R - 22, cy);
    ctx.moveTo(cx + R + 10, cy);
    ctx.lineTo(cx + R + 22, cy);
    ctx.moveTo(cx, cy - R - 10);
    ctx.lineTo(cx, cy - R - 22);
    ctx.moveTo(cx, cy + R + 10);
    ctx.lineTo(cx, cy + R + 22);
    ctx.strokeStyle = hot;
    ctx.lineWidth = 1.3;
    ctx.stroke();

    /* Center marker: small ring + center tick marks + dot. */
    strokeArcWithUnder(ctx, cx, cy, 8, 0, Math.PI * 2, 1.15, hot);
    ctx.beginPath();
    ctx.moveTo(cx - 24, cy);
    ctx.lineTo(cx - 12, cy);
    ctx.moveTo(cx + 12, cy);
    ctx.lineTo(cx + 24, cy);
    ctx.moveTo(cx, cy - 22);
    ctx.lineTo(cx, cy - 12);
    ctx.moveTo(cx, cy + 12);
    ctx.lineTo(cx, cy + 22);
    ctx.strokeStyle = hot;
    ctx.lineWidth = 1.1;
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(cx, cy, 1.7, 0, Math.PI * 2);
    ctx.fillStyle = hot;
    ctx.fill();

    /* Outer corner brackets around the circle's bounding square. */
    const B = L.bracketHalf;
    const bl = L.bracketLen;
    const bracketCore = tone(HOT_SOFT_A, baseA * 0.8);
    cornerBracket(ctx, cx, cy, -1, -1, B, bl, under, bracketCore, 3.2, 1.35);
    cornerBracket(ctx, cx, cy, 1, -1, B, bl, under, bracketCore, 3.2, 1.35);
    cornerBracket(ctx, cx, cy, -1, 1, B, bl, under, bracketCore, 3.2, 1.35);
    cornerBracket(ctx, cx, cy, 1, 1, B, bl, under, bracketCore, 3.2, 1.35);

    /* Small boxed TGT tag at top of the ring with a short leader tick. */
    const tagY = Math.max(20, cy - B - 16);
    const boxW = 42;
    const boxH = 14;
    ctx.beginPath();
    ctx.moveTo(cx, cy - B - 2);
    ctx.lineTo(cx, tagY + boxH / 2);
    ctx.strokeStyle = tone(HOT_SOFT_A, baseA * 0.6);
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = TGT_FILL;
    ctx.fillRect(cx - boxW / 2, tagY - boxH / 2, boxW, boxH);
    ctx.strokeStyle = tone(HOT_SOFT_A, baseA * 0.78);
    ctx.lineWidth = 1;
    ctx.strokeRect(cx - boxW / 2 + 0.5, tagY - boxH / 2 + 0.5, boxW - 1, boxH - 1);
    ctx.fillStyle = tone(HOT_WHITE_A, baseA * 0.95);
    ctx.font = FONT_TAG;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('TGT', cx, tagY + 0.5);

    /* Optional tiny mode micro-label under the ring. */
    if (p.mode === 'combat' && p.targetLabel) {
      ctx.font = FONT_MICRO;
      ctx.textAlign = 'center';
      ctx.fillStyle = tone(CRIMSON_BRIGHT_A, reduced ? 0.72 : 0.86);
      ctx.fillText(p.targetLabel, cx, cy + B + 14);
    }
  } finally {
    try {
      ctx.restore();
    } catch {
      /* ignore */
    }
  }
}

/**
 * Draw the crimson target lock around the priority enemy: segmented ring,
 * corner brackets, top tick and a small numeric tag (type + HP%). Pass
 * `tagText` (pre-formatted, cached) to avoid per-frame string allocation.
 */
export function drawTargetLock(
  ctx: CanvasRenderingContext2D,
  lock: TargetLockInfo,
  time: number,
  reduced: boolean,
  viewW: number,
  viewH: number,
  tagText?: string,
): void {
  if (!ctx || !lock) return;
  const t = Number.isFinite(time) ? time : 0;
  const pulse = reduced ? 0.72 : 0.6 + 0.28 * (0.5 + 0.5 * Math.sin(t * 3.4));
  const r = lock.radiusPx;
  const cx = lock.x;
  const cy = lock.y - r * 0.62;
  const half = r * 1.34;
  const a = clamp01(pulse);
  const bright = tone(CRIMSON_BRIGHT_A, 0.42 + 0.5 * a);
  const mid = tone(CRIMSON_A, 0.36 + 0.4 * a);
  const under = tone(INK_A, 0.52);
  const brightUnder = tone(INK_A, 0.74);

  ctx.save();
  try {
    ctx.lineCap = 'butt';
    ctx.lineJoin = 'miter';

    /* Segmented crimson lock ring (4 arcs with cardinal gaps). */
    for (let i = 0; i < LOCK_SEGS.length; i += 1) {
      const seg = LOCK_SEGS[i];
      ctx.beginPath();
      ctx.arc(cx, cy, r, seg[0], seg[1]);
      ctx.strokeStyle = under;
      ctx.lineWidth = 4.6;
      ctx.stroke();
      ctx.strokeStyle = bright;
      ctx.lineWidth = 2.2;
      ctx.stroke();
    }
    /* Thin inner ring. */
    ctx.beginPath();
    ctx.arc(cx, cy, r * 0.8, 0, Math.PI * 2);
    ctx.strokeStyle = mid;
    ctx.lineWidth = 1.1;
    ctx.stroke();

    /* Four corner brackets. */
    const bl = Math.max(7, r * 0.42);
    cornerBracket(ctx, cx, cy, -1, -1, half, bl, under, bright, 4.2, 1.9);
    cornerBracket(ctx, cx, cy, 1, -1, half, bl, under, bright, 4.2, 1.9);
    cornerBracket(ctx, cx, cy, -1, 1, half, bl, under, bright, 4.2, 1.9);
    cornerBracket(ctx, cx, cy, 1, 1, half, bl, under, bright, 4.2, 1.9);

    /* Top pointer tick. */
    ctx.beginPath();
    ctx.moveTo(cx, cy - half - 2);
    ctx.lineTo(cx, cy - half - 11);
    ctx.strokeStyle = under;
    ctx.lineWidth = 3.6;
    ctx.stroke();
    ctx.strokeStyle = bright;
    ctx.lineWidth = 1.8;
    ctx.stroke();

    /* Numeric tag box (type + HP%). */
    const text = tagText ?? `${lock.label} ${Math.round(lock.hpRatio * 100)}%`;
    ctx.font = FONT_TAG;
    const tw = text.length * 5.4;
    const bw = Math.ceil(tw + 17);
    const bh = 15;
    const vw = Number.isFinite(viewW) && viewW > 0 ? viewW : 1280;
    const vh = Number.isFinite(viewH) && viewH > 0 ? viewH : 720;
    let bx = cx + half * 0.5;
    let by = cy - half - 26;
    if (bx + bw > vw - 8) bx = cx - half - bw - 4;
    if (bx < 6) bx = 6;
    if (by < 68) by = cy + half + 8;
    if (by + bh > vh - 110) by = Math.max(66, cy - half - 26);
    bx = Math.round(bx);
    by = Math.round(by);
    ctx.fillStyle = brightUnder;
    ctx.fillRect(bx, by, bw, bh);
    ctx.strokeStyle = tone(CRIMSON_BRIGHT_A, 0.78);
    ctx.lineWidth = 1;
    ctx.strokeRect(bx + 0.5, by + 0.5, bw - 1, bh - 1);
    /* Small crimson tick square at left. */
    ctx.fillStyle = tone(CRIMSON_BRIGHT_A, 0.95);
    ctx.fillRect(bx + 4, by + 5, 5, 5);
    ctx.fillStyle = tone(HOT_WHITE_A, 0.96);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, bx + 12, by + bh / 2 + 0.5);
  } finally {
    try {
      ctx.restore();
    } catch {
      /* ignore */
    }
  }
}
