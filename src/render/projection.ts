/**
 * Quarter-view ground projection (tile space → CSS px).
 *
 * Axes (SPEC §2, CONTRACTS §4):
 *   x (towards the shelter) → right & down
 *   y (lateral)             → right & up
 *   z (height, in CSS px)   → straight up on screen
 *
 * Tile (x, y) is the continuous tile grid; cell centres are (cx + 0.5, cy + 0.5).
 * Projection is a pure affine map on the z=0 ground plane, so the inverse is
 * exact and picking matches what is drawn.
 */

import { GRID_H, GRID_W } from '../game/config';
import type { CellCoord, Vec2 } from '../game/types';

export interface ScreenPoint {
  x: number;
  y: number;
}

/** Screen-space direction of +1 tile along x and y at tilePx = 1. */
export const VIEW_EX: Readonly<Vec2> = { x: 0.94, y: 0.46 };
export const VIEW_EY: Readonly<Vec2> = { x: 0.84, y: -0.42 };

/** Default DOM HUD reservation (CSS px): top bar ≈64px, bottom dock ≈106px. */
export const HUD_TOP_PX = 64;
export const HUD_BOTTOM_PX = 106;

/** World-space fit bounds (tile units). Includes spawn margin and tall silhouettes. */
export const BOARD_FIT = {
  minX: -1.05,
  maxX: GRID_W + 0.25,
  minY: -0.6,
  maxY: GRID_H + 0.5,
  /** Extra head-room above ground for towers, base, bosses, spawn markers (tile units). */
  topZ: 1.75,
} as const;

export interface SafeInsets {
  top?: number;
  bottom?: number;
  left?: number;
  right?: number;
  padding?: number;
}

export interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface Projection {
  readonly viewW: number;
  readonly viewH: number;
  /** CSS px per tile unit (before axis skew). */
  readonly tilePx: number;
  /** Screen px of tile (0, 0, z=0). */
  readonly originX: number;
  readonly originY: number;
  /** Safe playfield rectangle inside the DOM HUD bars (CSS px). */
  readonly safe: Rect;
  readonly ex: Readonly<Vec2>;
  readonly ey: Readonly<Vec2>;
  /** Project tile coords; zPx is height above ground in CSS px. */
  project(x: number, y: number, zPx?: number): ScreenPoint;
  /** Allocation-free project into `out`. */
  projectInto(out: Vec2, x: number, y: number, zPx?: number): Vec2;
  /** Inverse ground-plane projection: CSS px → continuous tile coords. */
  unproject(sx: number, sy: number): Vec2;
}

const EPS = 1e-9;

function finiteOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** Snap coordinates within floating-point noise of an integer boundary. */
function snapInteger(value: number): number {
  const rounded = Math.round(value);
  // `+ 0` normalises -0 to +0 so cell indices compare cleanly in tests.
  return Math.abs(value - rounded) <= EPS ? rounded + 0 : value;
}

const DET = VIEW_EX.x * VIEW_EY.y - VIEW_EY.x * VIEW_EX.y;

const FIT = (() => {
  const corners: Array<[number, number]> = [
    [BOARD_FIT.minX, BOARD_FIT.minY],
    [BOARD_FIT.maxX, BOARD_FIT.minY],
    [BOARD_FIT.minX, BOARD_FIT.maxY],
    [BOARD_FIT.maxX, BOARD_FIT.maxY],
  ];
  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;
  for (const [x, y] of corners) {
    const u = x * VIEW_EX.x + y * VIEW_EY.x;
    const v = x * VIEW_EX.y + y * VIEW_EY.y;
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  return {
    minU,
    maxU,
    minV,
    maxV,
    centerU: (minU + maxU) / 2,
    centerV: (minV - BOARD_FIT.topZ + maxV) / 2,
    width: maxU - minU,
    height: maxV - minV + BOARD_FIT.topZ,
  };
})();

/** Unscaled fit dimensions at tilePx = 1 (useful for tests / layout). */
export const FIT_EXTENT = { width: FIT.width, height: FIT.height } as const;

/** Create a projection that fits the whole board (+ margins) inside the safe area. */
export function createProjection(viewW: number, viewH: number, insets: SafeInsets = {}): Projection {
  const w = Number.isFinite(viewW) ? Math.max(1, viewW) : 1;
  const h = Number.isFinite(viewH) ? Math.max(1, viewH) : 1;
  const pad = Math.max(0, finiteOr(insets.padding, 8));
  let left = Math.max(0, finiteOr(insets.left, 0));
  let right = Math.min(w, w - Math.max(0, finiteOr(insets.right, 0)));
  let top = Math.max(0, finiteOr(insets.top, HUD_TOP_PX));
  let bottom = Math.min(h, h - Math.max(0, finiteOr(insets.bottom, HUD_BOTTOM_PX)));
  if (top > bottom) {
    top = 0;
    bottom = h;
  }
  if (right < left) {
    left = 0;
    right = w;
  }
  const safeW = right - left;
  const safeH = bottom - top;
  const availW = Math.max(40, safeW - pad * 2);
  const availH = Math.max(40, safeH - pad * 2);
  const tilePx = Math.max(4, Math.min(availW / FIT.width, availH / FIT.height));
  const safeCx = (left + right) / 2;
  const safeCy = (top + bottom) / 2;
  const originX = safeCx - tilePx * FIT.centerU;
  const originY = safeCy - tilePx * FIT.centerV;

  const safe: Rect = { left, top, right, bottom, width: safeW, height: safeH };

  return {
    viewW: w,
    viewH: h,
    tilePx,
    originX,
    originY,
    safe,
    ex: VIEW_EX,
    ey: VIEW_EY,
    project(x: number, y: number, zPx = 0): ScreenPoint {
      return {
        x: originX + tilePx * (x * VIEW_EX.x + y * VIEW_EY.x),
        y: originY + tilePx * (x * VIEW_EX.y + y * VIEW_EY.y) - zPx,
      };
    },
    projectInto(out: Vec2, x: number, y: number, zPx = 0): Vec2 {
      out.x = originX + tilePx * (x * VIEW_EX.x + y * VIEW_EY.x);
      out.y = originY + tilePx * (x * VIEW_EX.y + y * VIEW_EY.y) - zPx;
      return out;
    },
    unproject(sx: number, sy: number): Vec2 {
      const u = (sx - originX) / tilePx;
      const v = (sy - originY) / tilePx;
      return {
        x: (u * VIEW_EY.y - VIEW_EY.x * v) / DET,
        y: (VIEW_EX.x * v - u * VIEW_EX.y) / DET,
      };
    },
  };
}

/** Ground radius helper: length in CSS px of 1 tile along x (≈ tilePx). */
export function tileGroundPx(proj: Projection): number {
  return proj.tilePx * Math.hypot(VIEW_EX.x, VIEW_EX.y);
}

/** World-space tile length (x/y are affine scaled equally enough for radii). */
export function approxTilePx(proj: Projection): number {
  return proj.tilePx * 0.96;
}

/** Project the four ground corners of grid cell (cx, cy): TL → TR → BR → BL in tile space. */
export function cellQuad(proj: Projection, cx: number, cy: number, inset = 0): ScreenPoint[] {
  const a = 0 + inset;
  const b = 1 - inset;
  return [
    proj.project(cx + a, cy + a),
    proj.project(cx + b, cy + a),
    proj.project(cx + b, cy + b),
    proj.project(cx + a, cy + b),
  ];
}

/** Project a tile-space circle onto the ground plane as a polygon. */
export function projectCircle(
  proj: Projection,
  cx: number,
  cy: number,
  radiusTiles: number,
  segments = 40,
  out?: ScreenPoint[],
): ScreenPoint[] {
  const pts: ScreenPoint[] = out ?? [];
  pts.length = segments;
  for (let i = 0; i < segments; i += 1) {
    const a = (i / segments) * Math.PI * 2;
    const sx = proj.originX + proj.tilePx * ((cx + Math.cos(a) * radiusTiles) * VIEW_EX.x + (cy + Math.sin(a) * radiusTiles) * VIEW_EY.x);
    const sy = proj.originY + proj.tilePx * ((cx + Math.cos(a) * radiusTiles) * VIEW_EX.y + (cy + Math.sin(a) * radiusTiles) * VIEW_EY.y);
    const p = pts[i];
    if (p) {
      p.x = sx;
      p.y = sy;
    } else {
      pts[i] = { x: sx, y: sy };
    }
  }
  return pts;
}

/** Trace a projected ground circle as a closed path on ctx (no fill/stroke change). */
export function traceGroundCircle(
  ctx: CanvasRenderingContext2D,
  proj: Projection,
  cx: number,
  cy: number,
  radiusTiles: number,
  segments = 48,
): void {
  for (let i = 0; i < segments; i += 1) {
    const a = (i / segments) * Math.PI * 2;
    const x = cx + Math.cos(a) * radiusTiles;
    const y = cy + Math.sin(a) * radiusTiles;
    const sx = proj.originX + proj.tilePx * (x * VIEW_EX.x + y * VIEW_EY.x);
    const sy = proj.originY + proj.tilePx * (x * VIEW_EX.y + y * VIEW_EY.y);
    if (i === 0) ctx.moveTo(sx, sy);
    else ctx.lineTo(sx, sy);
  }
  ctx.closePath();
}

/** Continuous tile coords under a CSS-px point, or null if outside the board. */
export function pickWorldAt(proj: Projection, sx: number, sy: number): Vec2 | null {
  const p = proj.unproject(sx, sy);
  if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return null;
  const eps = 1e-6;
  if (p.x < -eps || p.y < -eps || p.x > GRID_W + eps || p.y > GRID_H + eps) return null;
  p.x = Math.min(GRID_W, Math.max(0, p.x));
  p.y = Math.min(GRID_H, Math.max(0, p.y));
  return p;
}

/** Integer cell under a CSS-px point, or null if outside the 14×10 board. */
export function pickCellAt(proj: Projection, sx: number, sy: number): CellCoord | null {
  const p = proj.unproject(sx, sy);
  // Exact projected grid corners can land at 2.9999999999999996 after the
  // inverse; snap numerical noise so half-open cell edges stay deterministic.
  const x = snapInteger(p.x);
  const y = snapInteger(p.y);
  if (!(x >= 0) || !(y >= 0) || x >= GRID_W || y >= GRID_H) return null;
  return { x: Math.floor(x), y: Math.floor(y) };
}

/** Convert a tile-space direction (radians, atan2(dy, dx)) to a screen-space unit vector. */
export function tileAngleToScreen(angle: number, proj: Projection): Vec2 {
  const dx = Math.cos(angle);
  const dy = Math.sin(angle);
  const sx = proj.tilePx * (dx * VIEW_EX.x + dy * VIEW_EY.x);
  const sy = proj.tilePx * (dx * VIEW_EX.y + dy * VIEW_EY.y);
  const len = Math.hypot(sx, sy) || 1;
  return { x: sx / len, y: sy / len };
}
