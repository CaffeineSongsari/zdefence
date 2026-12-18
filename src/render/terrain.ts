/**
 * 잔열: AFTERHEAT — static terrain cache renderer.
 * Owned by: World/Thermal render team.
 *
 * Visual law (SPEC §2): the whole feed is a cold, dark monochrome thermal
 * camera. Terrain, ruins, wrecks and slabs are cold dark neutral grays
 * (THERMAL). Saturation is never used here.
 *
 * Everything board-related is derived dynamically from `src/game/map.ts`
 * exports (TILE_MAP / getTileKind / TOWER_PADS / MAP_ENTRANCES) and `config.ts`
 * (GRID_W, GRID_H, BASE_CENTER). No map strings are hardcoded.
 *
 * FB-18: the cache holds terrain detail only — no baked film grain and no baked
 * vignette. Film grain and the single vignette are applied by thermal.ts so
 * `effects.grain=false` yields a speckle-free feed without double vignette.
 */

import { BASE_CENTER, GRID_H, GRID_W } from '../game/config';
import { TOWER_PADS, cellKey, getTileKind } from '../game/map';
import * as MapData from '../game/map';
import type { CellCoord, TileKind, Vec2 } from '../game/types';
import { THERMAL, clamp, clamp01, hash01, lerp, makeRng, mixHex, rgba } from './palette';
import { cellQuad, projectCircle, type Projection, type ScreenPoint } from './projection';

type Paint = string | CanvasGradient;

const TERRAIN_SEED = 0x5eed14;
const MAX_DPR = 2;

/* ------------------------------------------------------------------ */
/* Pure helpers (exported for renderer + tests)                         */
/* ------------------------------------------------------------------ */

export type TileKindCounts = Record<TileKind, number>;

/** Count every walkable / blocked cell currently defined by `getTileKind`. */
export function countTileKinds(): TileKindCounts {
  const counts: TileKindCounts = { road: 0, protected: 0, pad: 0, base: 0, blocked: 0 };
  for (let y = 0; y < GRID_H; y += 1) {
    for (let x = 0; x < GRID_W; x += 1) {
      const kind = getTileKind(x, y);
      if (kind in counts) counts[kind] += 1;
      else counts.blocked += 1;
    }
  }
  return counts;
}

/** Ground-plane rectangle [x0..x1] × [y0..y1] in tile space → screen polygon. */
export function rectPolygon(proj: Projection, x0: number, y0: number, x1: number, y1: number): ScreenPoint[] {
  return [proj.project(x0, y0), proj.project(x1, y0), proj.project(x1, y1), proj.project(x0, y1)];
}

/** Projected polygon of grid cell (cx, cy) with an optional tile-space inset. */
export function tilePolygon(proj: Projection, cx: number, cy: number, inset = 0): ScreenPoint[] {
  const a = inset;
  const b = 1 - inset;
  return rectPolygon(proj, cx + a, cy + a, cx + b, cy + b);
}

/** Full 14×10 board outline in screen space. */
export function boardPolygon(proj: Projection): ScreenPoint[] {
  return rectPolygon(proj, 0, 0, GRID_W, GRID_H);
}

export interface EntryMarker {
  /** First walkable cell inside the grid (MAP_ENTRANCES entry, or border fallback). */
  entry: CellCoord;
  /** Continuous spawn position just outside the grid. */
  spawn: Vec2;
  /**
   * Marker anchor in continuous tile coords, clamped just inside the board edge
   * (entry cell centre − 0.42 × dir) so it is always visible inside the safe area
   * even though spawns sit outside BOARD_FIT.
   */
  center: Vec2;
  /** Unit tile-space direction from spawn toward the entry cell (points into the board). */
  dir: Vec2;
}

interface RawMapEntrance {
  entry?: CellCoord;
  spawn?: Vec2;
  entryCenter?: Vec2;
}

function isWalkableKind(kind: TileKind): boolean {
  return kind === 'road' || kind === 'protected';
}

/** Fallback border scan: walkable cells around all 4 edges (top → left → right → bottom). */
function borderWalkableCells(): CellCoord[] {
  const out: CellCoord[] = [];
  const seen = new Set<string>();
  const add = (x: number, y: number): void => {
    if (x < 0 || y < 0 || x >= GRID_W || y >= GRID_H) return;
    if (!isWalkableKind(getTileKind(x, y))) return;
    const key = cellKey(x, y);
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ x, y });
  };
  for (let x = 0; x < GRID_W; x += 1) add(x, 0);
  for (let y = 0; y < GRID_H; y += 1) add(0, y);
  for (let y = 0; y < GRID_H; y += 1) add(GRID_W - 1, y);
  for (let x = 0; x < GRID_W; x += 1) add(x, GRID_H - 1);
  return out;
}

function fallbackDirection(entry: CellCoord): Vec2 {
  if (entry.y === 0) return { x: 0, y: 1 };
  if (entry.x === 0) return { x: 1, y: 0 };
  if (entry.y === GRID_H - 1) return { x: 0, y: -1 };
  if (entry.x === GRID_W - 1) return { x: -1, y: 0 };
  return { x: 0, y: 1 };
}

/**
 * Entrance markers derived from `MAP_ENTRANCES` (FB-15): top edge (5,0), left-upper
 * (0,1), left-lower (0,4) in that order. If the map export is missing/empty, falls
 * back to a walkable scan around all 4 board edges.
 */
export function entryMarkers(): EntryMarker[] {
  const markers: EntryMarker[] = [];
  const rawList = (MapData as unknown as { MAP_ENTRANCES?: unknown }).MAP_ENTRANCES;
  if (Array.isArray(rawList)) {
    for (const item of rawList) {
      const raw = item as RawMapEntrance | null | undefined;
      const entry = raw && raw.entry;
      if (!entry || !Number.isFinite(entry.x) || !Number.isFinite(entry.y)) continue;
      if (entry.x < 0 || entry.y < 0 || entry.x >= GRID_W || entry.y >= GRID_H) continue;
      if (!isWalkableKind(getTileKind(entry.x, entry.y))) continue;
      const ec: Vec2 = { x: entry.x + 0.5, y: entry.y + 0.5 };
      let spawn: Vec2 | null = null;
      if (raw && raw.spawn && Number.isFinite(raw.spawn.x) && Number.isFinite(raw.spawn.y)) {
        spawn = { x: raw.spawn.x, y: raw.spawn.y };
      }
      const fd = fallbackDirection(entry);
      if (!spawn) spawn = { x: ec.x - fd.x * 1.2, y: ec.y - fd.y * 1.2 };
      let dx = ec.x - spawn.x;
      let dy = ec.y - spawn.y;
      let len = Math.hypot(dx, dy);
      if (!(len > 1e-6)) {
        dx = fd.x;
        dy = fd.y;
        len = 1;
      }
      const dir: Vec2 = { x: dx / len, y: dy / len };
      markers.push({
        entry: { x: entry.x, y: entry.y },
        spawn,
        center: { x: ec.x - dir.x * 0.42, y: ec.y - dir.y * 0.42 },
        dir,
      });
    }
  }
  if (markers.length > 0) return markers;
  for (const entry of borderWalkableCells()) {
    const ec: Vec2 = { x: entry.x + 0.5, y: entry.y + 0.5 };
    const dir = fallbackDirection(entry);
    markers.push({
      entry,
      spawn: { x: ec.x - dir.x * 1.2, y: ec.y - dir.y * 1.2 },
      center: { x: ec.x - dir.x * 0.42, y: ec.y - dir.y * 0.42 },
      dir,
    });
  }
  return markers;
}

/**
 * Entrance cells, in `MAP_ENTRANCES` order (top edge, left-upper, left-lower):
 * current map → [{5,0}, {0,1}, {0,4}]. Falls back to a walkable border scan.
 */
export function entryEdgeCells(): CellCoord[] {
  return entryMarkers().map((m) => ({ x: m.entry.x, y: m.entry.y }));
}

/** Deterministic seed for a cell-local detail RNG. */
function cellSeed(x: number, y: number, salt: number): number {
  return (Math.imul(x + 17, 73856093) ^ Math.imul(y + 31, 19349663) ^ Math.imul(salt + 7, 83492791)) >>> 0;
}

/* ------------------------------------------------------------------ */
/* Canvas helpers                                                       */
/* ------------------------------------------------------------------ */

function tracePolygon(ctx: CanvasRenderingContext2D, pts: readonly ScreenPoint[]): void {
  if (!pts.length) return;
  ctx.beginPath();
  ctx.moveTo(pts[0].x, pts[0].y);
  for (let i = 1; i < pts.length; i += 1) ctx.lineTo(pts[i].x, pts[i].y);
  ctx.closePath();
}

function fillPolygon(ctx: CanvasRenderingContext2D, pts: readonly ScreenPoint[], fill: Paint): void {
  if (!pts.length) return;
  tracePolygon(ctx, pts);
  ctx.fillStyle = fill;
  ctx.fill();
}

function strokePolygon(ctx: CanvasRenderingContext2D, pts: readonly ScreenPoint[], stroke: Paint, width: number): void {
  if (!pts.length) return;
  tracePolygon(ctx, pts);
  ctx.strokeStyle = stroke;
  ctx.lineWidth = width;
  ctx.stroke();
}

function strokePolyline(ctx: CanvasRenderingContext2D, pts: readonly ScreenPoint[], stroke: Paint, width: number): void {
  if (pts.length < 2) return;
  ctx.beginPath();
  ctx.moveTo(pts[0].x, pts[0].y);
  for (let i = 1; i < pts.length; i += 1) ctx.lineTo(pts[i].x, pts[i].y);
  ctx.strokeStyle = stroke;
  ctx.lineWidth = width;
  ctx.stroke();
}

function strokeSegment(
  ctx: CanvasRenderingContext2D,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  stroke: Paint,
  width: number,
): void {
  ctx.beginPath();
  ctx.moveTo(x0, y0);
  ctx.lineTo(x1, y1);
  ctx.strokeStyle = stroke;
  ctx.lineWidth = width;
  ctx.stroke();
}

interface PrismPoints {
  b0: ScreenPoint;
  b1: ScreenPoint;
  b2: ScreenPoint;
  b3: ScreenPoint;
  t0: ScreenPoint;
  t1: ScreenPoint;
  t2: ScreenPoint;
  t3: ScreenPoint;
}

/**
 * Corners of an axis-aligned tile-space box extruded upward on screen.
 * b0=(x0,y0) b1=(x1,y0) b2=(x1,y1) b3=(x0,y1); b1 is the front-most corner,
 * so the visible vertical faces are (b0,b1) [-y side] and (b1,b2) [+x side].
 */
function prismPoints(
  proj: Projection,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  heightPx: number,
  baseZ = 0,
): PrismPoints {
  const b0 = proj.project(x0, y0, baseZ);
  const b1 = proj.project(x1, y0, baseZ);
  const b2 = proj.project(x1, y1, baseZ);
  const b3 = proj.project(x0, y1, baseZ);
  return {
    b0,
    b1,
    b2,
    b3,
    t0: { x: b0.x, y: b0.y - heightPx },
    t1: { x: b1.x, y: b1.y - heightPx },
    t2: { x: b2.x, y: b2.y - heightPx },
    t3: { x: b3.x, y: b3.y - heightPx },
  };
}

function fillPrism(
  ctx: CanvasRenderingContext2D,
  p: PrismPoints,
  sideY: Paint,
  sideX: Paint,
  top: Paint,
): void {
  fillPolygon(ctx, [p.b0, p.b1, p.t1, p.t0], sideY);
  fillPolygon(ctx, [p.b1, p.b2, p.t2, p.t1], sideX);
  fillPolygon(ctx, [p.t0, p.t1, p.t2, p.t3], top);
}

/* ------------------------------------------------------------------ */
/* Night backdrop, skyline & surrounding ground                         */
/* ------------------------------------------------------------------ */

function drawNightBackdrop(ctx: CanvasRenderingContext2D, viewW: number, viewH: number, tp: number): void {
  const g = ctx.createLinearGradient(0, 0, 0, viewH);
  g.addColorStop(0, THERMAL.void);
  g.addColorStop(0.5, THERMAL.bgFar);
  g.addColorStop(1, THERMAL.bgMid);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, viewW, viewH);

  const hazeX = viewW * 0.6;
  const hazeY = viewH * 0.52;
  const haze = ctx.createRadialGradient(hazeX, hazeY, tp * 0.4, hazeX, hazeY, Math.max(viewW, viewH) * 0.68);
  haze.addColorStop(0, rgba(THERMAL.bgNear, 0.8));
  haze.addColorStop(0.5, rgba(THERMAL.bgMid, 0.35));
  haze.addColorStop(1, rgba(THERMAL.bgMid, 0));
  ctx.fillStyle = haze;
  ctx.fillRect(0, 0, viewW, viewH);
}

function drawSkylineRow(
  ctx: CanvasRenderingContext2D,
  viewW: number,
  viewH: number,
  tp: number,
  baseY: number,
  minH: number,
  maxH: number,
  rng: () => number,
  colors: readonly [string, string],
  rimAlpha: number,
): void {
  let x = -tp * (0.5 + rng() * 1.4);
  while (x < viewW + tp) {
    const w = tp * (0.85 + rng() * 2.3);
    const h = tp * (minH + rng() * (maxH - minH));
    const top = baseY - h;
    const col = rng() < 0.5 ? colors[0] : colors[1];
    ctx.fillStyle = col;
    ctx.fillRect(x, top, w, viewH - top + tp * 2);

    // Rooftop masses / antennae for a broken skyline silhouette.
    if (rng() < 0.4) {
      const bw = w * (0.2 + rng() * 0.25);
      const bh = tp * (0.14 + rng() * 0.3);
      ctx.fillStyle = col;
      ctx.fillRect(x + w * (rng() < 0.5 ? 0.08 : 0.62), top - bh + 1, bw, bh);
    }
    if (rng() < 0.35) {
      const ax = x + w * (0.25 + rng() * 0.5);
      const ah = tp * (0.3 + rng() * 0.5);
      ctx.fillStyle = col;
      ctx.fillRect(ax, top - ah, Math.max(1, tp * 0.035), ah + 1);
    }

    // Cold rim on the roof line.
    ctx.fillStyle = rgba(THERMAL.concreteEdge, rimAlpha);
    ctx.fillRect(x, top, w, Math.max(1, tp * 0.03));

    // Sparse cold window specks.
    const cols = Math.max(1, Math.floor(w / (tp * 0.34)));
    const specks = Math.min(7, Math.floor(rng() * 5));
    for (let i = 0; i < specks; i += 1) {
      const cx = x + (Math.floor(rng() * cols) + 0.5) * (w / cols) - tp * 0.045;
      const cy = top + tp * (0.22 + rng() * Math.max(0.2, h / tp - 0.5));
      ctx.fillStyle = rgba(THERMAL.padMark, 0.04 + rng() * 0.07);
      ctx.fillRect(cx, cy, Math.max(1, tp * 0.09), Math.max(1, tp * 0.13));
    }
    x += w + tp * (0.04 + rng() * 0.3);
  }
}

function drawDistantRuins(
  ctx: CanvasRenderingContext2D,
  proj: Projection,
  viewW: number,
  viewH: number,
  tp: number,
): void {
  const board = boardPolygon(proj);
  let topY = Infinity;
  for (const p of board) if (p.y < topY) topY = p.y;
  const horizon = clamp(topY + tp * 0.55, viewH * 0.16, viewH * 0.42);

  const rngFar = makeRng(TERRAIN_SEED ^ 0x51c7a1);
  drawSkylineRow(
    ctx,
    viewW,
    viewH,
    tp,
    horizon,
    0.9,
    2.9,
    rngFar,
    [mixHex(THERMAL.bgFar, THERMAL.bgMid, 0.3), mixHex(THERMAL.bgFar, THERMAL.bgMid, 0.6)],
    0.07,
  );
  const rngNear = makeRng(TERRAIN_SEED ^ 0x77e3b5);
  drawSkylineRow(
    ctx,
    viewW,
    viewH,
    tp,
    horizon + tp * 0.55,
    0.45,
    1.5,
    rngNear,
    [mixHex(THERMAL.void, THERMAL.bgFar, 0.7), THERMAL.bgFar],
    0.12,
  );
}

function drawSurroundingGround(
  ctx: CanvasRenderingContext2D,
  proj: Projection,
  viewW: number,
  viewH: number,
  tp: number,
): void {
  const outer = rectPolygon(proj, -2.9, -2.3, GRID_W + 2.9, GRID_H + 2.3);
  const g = ctx.createLinearGradient(0, viewH * 0.18, 0, viewH);
  g.addColorStop(0, rgba(THERMAL.bgMid, 0.86));
  g.addColorStop(1, rgba(THERMAL.bgNear, 0.94));
  fillPolygon(ctx, outer, g);

  const inner = rectPolygon(proj, -1.55, -1.15, GRID_W + 1.55, GRID_H + 1.15);
  fillPolygon(ctx, inner, rgba(THERMAL.bgNear, 0.62));

  // Worn service road hugging the board perimeter.
  const ring = rectPolygon(proj, -0.72, -0.55, GRID_W + 0.72, GRID_H + 0.55);
  strokePolygon(ctx, ring, rgba(THERMAL.steelDark, 0.85), Math.max(2, tp * 0.1));
  strokePolygon(ctx, ring, rgba(THERMAL.asphaltSpec, 0.16), 1);
}

/* ------------------------------------------------------------------ */
/* Outside-board clutter: wrecks, rubble, steam stacks                  */
/* ------------------------------------------------------------------ */

function drawWreck(
  ctx: CanvasRenderingContext2D,
  proj: Projection,
  tp: number,
  gx: number,
  gy: number,
  alongX: boolean,
  len: number,
  wid: number,
  dim: number,
  seed: number,
): void {
  const halfL = len / 2;
  const halfW = wid / 2;
  const x0 = alongX ? gx - halfL : gx - halfW;
  const x1 = alongX ? gx + halfL : gx + halfW;
  const y0 = alongX ? gy - halfW : gy - halfL;
  const y1 = alongX ? gy + halfW : gy + halfL;
  const tone = (hex: string, extra = 0): string => mixHex(hex, THERMAL.ink, clamp01(dim + extra));
  const rim = 1 - clamp01(dim);

  // Contact shadow.
  fillPolygon(ctx, rectPolygon(proj, x0 - 0.06, y0 - 0.05, x1 + 0.07, y1 + 0.06), rgba(THERMAL.ink, 0.55));

  // Wheels on the visible (y0) flank.
  const wheelT = [0.24, 0.76];
  for (const t of wheelT) {
    const wx = x0 + (x1 - x0) * t;
    const wy = y0 + (y1 - y0) * 0.02;
    const wp = proj.project(wx, wy, tp * 0.055);
    ctx.beginPath();
    ctx.ellipse(wp.x, wp.y, tp * 0.085, tp * 0.062, 0, 0, Math.PI * 2);
    ctx.fillStyle = rgba(THERMAL.ink, 0.92);
    ctx.fill();
    ctx.strokeStyle = rgba(THERMAL.steelMid, 0.4 * rim);
    ctx.lineWidth = 1.2;
    ctx.stroke();
  }

  const bodyH = tp * (0.16 + (seed % 3) * 0.022);
  const body = prismPoints(proj, x0, y0, x1, y1, bodyH);
  fillPrism(ctx, body, tone(THERMAL.steelDark, 0.1), tone(THERMAL.steel, 0.02), tone(THERMAL.steelMid, 0));
  strokePolyline(ctx, [body.t0, body.t1, body.t2], rgba(THERMAL.steelHi, 0.36 * rim), 1.2);

  // Cabin / greenhouse.
  let cx0: number;
  let cx1: number;
  let cy0: number;
  let cy1: number;
  if (alongX) {
    cx0 = x0 + (x1 - x0) * 0.26;
    cx1 = x0 + (x1 - x0) * 0.68;
    cy0 = y0 + (y1 - y0) * 0.1;
    cy1 = y1 - (y1 - y0) * 0.1;
  } else {
    cx0 = x0 + (x1 - x0) * 0.1;
    cx1 = x1 - (x1 - x0) * 0.1;
    cy0 = y0 + (y1 - y0) * 0.26;
    cy1 = y0 + (y1 - y0) * 0.68;
  }
  const cabH = bodyH * 0.62;
  const cab = prismPoints(proj, cx0, cy0, cx1, cy1, cabH, bodyH);
  fillPolygon(ctx, [cab.b0, cab.b1, cab.t1, cab.t0], tone(THERMAL.steelDark, 0.22));
  fillPolygon(ctx, [cab.b1, cab.b2, cab.t2, cab.t1], tone(THERMAL.steelDark, 0.05));
  fillPolygon(ctx, [cab.t0, cab.t1, cab.t2, cab.t3], tone(THERMAL.steel, 0.06));

  // Windshield band on the cabin's +x face.
  const wsA = { x: lerp(cab.b1.x, cab.b2.x, 0.16), y: lerp(cab.b1.y, cab.b2.y, 0.16) };
  const wsB = { x: lerp(cab.b1.x, cab.b2.x, 0.84), y: lerp(cab.b1.y, cab.b2.y, 0.84) };
  fillPolygon(
    ctx,
    [
      { x: wsA.x, y: wsA.y - cabH * 0.12 },
      { x: wsB.x, y: wsB.y - cabH * 0.12 },
      { x: wsB.x, y: wsB.y - cabH * 0.78 },
      { x: wsA.x, y: wsA.y - cabH * 0.78 },
    ],
    rgba(THERMAL.ink, 0.55),
  );
  strokePolyline(ctx, [cab.t0, cab.t1, cab.t2], rgba(THERMAL.steelHi, 0.3 * rim), 1);
}

function drawRubbleCluster(
  ctx: CanvasRenderingContext2D,
  proj: Projection,
  tp: number,
  cx: number,
  cy: number,
  spread: number,
  count: number,
  dim: number,
  seed: number,
  heightScale: number,
): void {
  const center = proj.project(cx, cy);
  ctx.fillStyle = rgba(THERMAL.ink, 0.42);
  ctx.beginPath();
  ctx.ellipse(center.x, center.y, tp * spread * 0.95, tp * spread * 0.52, 0, 0, Math.PI * 2);
  ctx.fill();

  const rocks: Array<{ x: number; y: number; size: number; h: number; sy: number; k: number }> = [];
  for (let i = 0; i < count; i += 1) {
    const ang = hash01(seed, i, 11) * Math.PI * 2;
    const rad = Math.sqrt(hash01(seed, i, 12)) * spread * 0.72;
    const rx = cx + Math.cos(ang) * rad;
    const ry = cy + Math.sin(ang) * rad * 0.8;
    const size = (0.16 + hash01(seed, i, 13) * 0.2) * Math.min(1.15, spread * 1.55);
    const sy = proj.project(rx, ry).y;
    rocks.push({ x: rx, y: ry, size, h: tp * heightScale * (0.5 + hash01(seed, i, 14) * 0.9), sy, k: hash01(seed, i, 15) });
  }
  rocks.sort((a, b) => a.sy - b.sy);
  for (const rock of rocks) {
    const half = rock.size / 2;
    const p = prismPoints(proj, rock.x - half, rock.y - half, rock.x + half, rock.y + half, rock.h);
    const topBase = rock.k < 0.5 ? THERMAL.ruinLight : THERMAL.rubble;
    fillPolygon(ctx, [p.b0, p.b1, p.t1, p.t0], mixHex(THERMAL.ruinDark, THERMAL.ink, clamp01(dim + 0.15)));
    fillPolygon(ctx, [p.b1, p.b2, p.t2, p.t1], mixHex(THERMAL.ruin, THERMAL.ink, dim));
    fillPolygon(ctx, [p.t0, p.t1, p.t2, p.t3], mixHex(topBase, THERMAL.ink, dim + 0.08));
    strokePolyline(ctx, [p.t0, p.t1, p.t2], rgba(THERMAL.concreteEdge, 0.26 * (1 - dim)), 1);
  }
}

function drawRuinBlock(
  ctx: CanvasRenderingContext2D,
  proj: Projection,
  tp: number,
  cx: number,
  cy: number,
  seedX: number,
  seedY: number,
  dim: number,
): void {
  const hx = hash01(seedX, seedY, 41);
  const hy = hash01(seedX, seedY, 43);
  const hz = hash01(seedX, seedY, 47);

  const iy = 0.05 + hy * 0.07;
  const ix = 0.06 + hx * 0.07;
  const x0 = cx + ix;
  const x1 = cx + 1 - ix;
  const y0 = cy + iy;
  const y1 = cy + 1 - iy;
  const h = tp * (0.62 + hz * 0.34);
  const tone = (hex: string, extra = 0): string => mixHex(hex, THERMAL.ink, clamp01(dim + extra));
  const rim = 1 - clamp01(dim);

  fillPolygon(ctx, rectPolygon(proj, x0 - 0.06, y0 - 0.06, x1 + 0.08, y1 + 0.07), rgba(THERMAL.ink, 0.5));

  const p = prismPoints(proj, x0, y0, x1, y1, h);
  fillPolygon(ctx, [p.b0, p.b1, p.t1, p.t0], tone(THERMAL.ruinDark, 0.12));
  fillPolygon(ctx, [p.b1, p.b2, p.t2, p.t1], tone(THERMAL.ruin, 0.06));
  fillPolygon(ctx, [p.t0, p.t1, p.t2, p.t3], tone(THERMAL.ruinLight, 0));
  strokePolyline(ctx, [p.t0, p.t1, p.t2], rgba(THERMAL.concreteEdge, 0.42 * rim), 1.4);

  // Dark window slits on both visible faces.
  const slit = (a: ScreenPoint, b: ScreenPoint, u: number, v: number): void => {
    const w = 0.12;
    const hh = 0.2;
    const q: ScreenPoint[] = [
      { x: lerp(a.x, b.x, u), y: lerp(a.y, b.y, u) - h * v },
      { x: lerp(a.x, b.x, u + w), y: lerp(a.y, b.y, u + w) - h * v },
      { x: lerp(a.x, b.x, u + w), y: lerp(a.y, b.y, u + w) - h * (v + hh) },
      { x: lerp(a.x, b.x, u), y: lerp(a.y, b.y, u) - h * (v + hh) },
    ];
    fillPolygon(ctx, q, rgba(THERMAL.ink, 0.68));
  };
  slit(p.b1, p.b2, 0.2, 0.42);
  if (hz > 0.35) slit(p.b1, p.b2, 0.62, 0.42);
  slit(p.b0, p.b1, 0.24, 0.46);
  if (hx > 0.4) slit(p.b0, p.b1, 0.64, 0.46);

  // Rebar / broken crown poking above the roof line.
  const rebar = rgba(THERMAL.steelMid, 0.6 * rim);
  strokeSegment(ctx, p.t1.x - 3, p.t1.y, p.t1.x - 7, p.t1.y - tp * 0.14, rebar, 1.4);
  strokeSegment(ctx, p.t1.x + 2, p.t1.y, p.t1.x + 8, p.t1.y - tp * 0.1, rebar, 1.2);
  strokeSegment(ctx, lerp(p.t1.x, p.t2.x, 0.45), lerp(p.t1.y, p.t2.y, 0.45), lerp(p.t1.x, p.t2.x, 0.48), lerp(p.t1.y, p.t2.y, 0.48) - tp * 0.16, rebar, 1.2);
}

function drawSteamStack(
  ctx: CanvasRenderingContext2D,
  proj: Projection,
  tp: number,
  sx: number,
  sy: number,
  hTiles: number,
  seed: number,
): void {
  const half = 0.17;
  const h = tp * hTiles;
  const base = proj.project(sx, sy);
  if (base.x < -tp * 2 || base.x > proj.viewW + tp * 2) return;

  // Faint rising steam plume (static, deterministic).
  for (let i = 4; i >= 0; i -= 1) {
    const t = i / 4;
    const py = base.y - h - tp * (0.06 + t * 0.85);
    const px = base.x + Math.sin(seed * 1.7 + i * 1.9) * tp * (0.07 + t * 0.16);
    const r = tp * (0.12 + t * 0.3);
    ctx.beginPath();
    ctx.ellipse(px, py, r, r * 0.72, 0, 0, Math.PI * 2);
    ctx.fillStyle = rgba(THERMAL.coolGray, 0.075 - t * 0.05);
    ctx.fill();
  }

  const p = prismPoints(proj, sx - half, sy - half, sx + half, sy + half, h);
  fillPrism(
    ctx,
    p,
    mixHex(THERMAL.ruinDark, THERMAL.bgMid, 0.4),
    mixHex(THERMAL.ruin, THERMAL.bgMid, 0.25),
    mixHex(THERMAL.ruin, THERMAL.ruinLight, 0.5),
  );
  // Heat bands near the mouth.
  strokePolyline(ctx, [p.t0, p.t1, p.t2], rgba(THERMAL.concreteEdge, 0.34), 1.2);
  strokeSegment(
    ctx,
    lerp(p.b0.x, p.t0.x, 1) + 0.5,
    p.t0.y + tp * 0.08,
    lerp(p.b1.x, p.t1.x, 1) - 0.5,
    p.t1.y + tp * 0.08,
    rgba(THERMAL.steelMid, 0.5),
    1.4,
  );
}

function drawOutsideClutter(
  ctx: CanvasRenderingContext2D,
  proj: Projection,
  viewW: number,
  viewH: number,
  tp: number,
): void {
  // Steam stacks / heat vents placed outside the board (world coords).
  const stacks: ReadonlyArray<{ x: number; y: number; h: number }> = [
    { x: 1.8, y: -3.0, h: 1.9 },
    { x: GRID_W + 5.6, y: 4.4, h: 2.4 },
    { x: 8.5, y: GRID_H + 3.0, h: 2.2 },
    { x: 1.0, y: GRID_H + 2.6, h: 1.5 },
  ];
  for (let i = 0; i < stacks.length; i += 1) {
    drawSteamStack(ctx, proj, tp, stacks[i].x, stacks[i].y, stacks[i].h, i + 1);
  }

  // Wrecks, rubble and ruined shells on the surrounding ground.
  const rng = makeRng(TERRAIN_SEED ^ 0x0c1a77);
  let placed = 0;
  let tries = 0;
  while (placed < 22 && tries < 220) {
    tries += 1;
    const gx = -3.0 + rng() * (GRID_W + 6.0);
    const gy = -2.3 + rng() * (GRID_H + 4.6);
    const roll = rng();
    const variant = rng();
    const align = rng();
    if (gx > -0.95 && gx < GRID_W + 0.95 && gy > -0.6 && gy < GRID_H + 0.6) continue;
    const p = proj.project(gx, gy);
    if (p.x < -tp * 1.5 || p.x > viewW + tp * 1.5 || p.y < -tp * 2.5 || p.y > viewH + tp * 1.5) continue;
    placed += 1;

    if (roll < 0.34) {
      const alongX = align < 0.5;
      drawWreck(ctx, proj, tp, gx, gy, alongX, 0.78 + variant * 0.16, 0.36, 0.42, placed);
    } else if (roll < 0.72) {
      drawRubbleCluster(ctx, proj, tp, gx, gy, 0.34 + variant * 0.22, 4 + Math.floor(variant * 3), 0.4, placed + 100, 0.2);
    } else {
      drawRuinBlock(ctx, proj, tp, gx - 0.5, gy - 0.5, placed + 7, placed + 19, 0.45);
    }
  }

  // Loose gravel / debris speckles outside the board.
  const rngDebris = makeRng(TERRAIN_SEED ^ 0xdeb215);
  ctx.fillStyle = rgba(THERMAL.rubble, 0.42);
  for (let i = 0; i < 90; i += 1) {
    const gx = -2.8 + rngDebris() * (GRID_W + 5.6);
    const gy = -2.1 + rngDebris() * (GRID_H + 4.2);
    if (gx > -0.7 && gx < GRID_W + 0.7 && gy > -0.45 && gy < GRID_H + 0.45) continue;
    const p = proj.project(gx, gy);
    if (p.x < 0 || p.x > viewW || p.y < 0 || p.y > viewH) continue;
    const r = Math.max(0.8, tp * (0.018 + rngDebris() * 0.03));
    ctx.fillRect(p.x - r, p.y - r * 0.6, r * 2, r * 1.2);
  }
}

/* ------------------------------------------------------------------ */
/* Board cells                                                          */
/* ------------------------------------------------------------------ */

function drawRoadCell(
  ctx: CanvasRenderingContext2D,
  proj: Projection,
  x: number,
  y: number,
  tp: number,
  quad: readonly ScreenPoint[],
): void {
  const r = makeRng(cellSeed(x, y, 3));
  const tone = hash01(x, y, 1);
  fillPolygon(ctx, quad, mixHex(THERMAL.asphaltDeep, THERMAL.asphaltLight, 0.26 + tone * 0.42));

  // Tonal patch (repair scar / wear).
  const px = 0.16 + r() * 0.36;
  const py = 0.16 + r() * 0.36;
  const pw = Math.min(0.94 - px, 0.28 + r() * 0.34);
  const ph = Math.min(0.94 - py, 0.24 + r() * 0.34);
  const patch = rectPolygon(proj, x + px, y + py, x + px + pw, y + py + ph);
  fillPolygon(ctx, patch, r() < 0.5 ? rgba(THERMAL.ink, 0.2) : rgba(THERMAL.asphaltSpec, 0.13));

  // Faint tire wear streak.
  if (r() < 0.55) {
    const alongY = r() < 0.5;
    const off = 0.25 + r() * 0.5;
    const a = alongY ? proj.project(x + off, y + 0.1) : proj.project(x + 0.1, y + off);
    const b = alongY ? proj.project(x + off, y + 0.9) : proj.project(x + 0.9, y + off);
    strokeSegment(ctx, a.x, a.y, b.x, b.y, rgba(THERMAL.asphaltSpec, 0.2), Math.max(1.2, tp * 0.045));
  }

  // Seeded cracks.
  const cracks = hash01(x, y, 9) < 0.55 ? 2 : 1;
  for (let c = 0; c < cracks; c += 1) {
    let cx = x + 0.12 + r() * 0.76;
    let cy = y + 0.12 + r() * 0.76;
    let ang = r() * Math.PI * 2;
    const pts: ScreenPoint[] = [proj.project(cx, cy)];
    const segs = 2 + Math.floor(r() * 3);
    for (let s = 0; s < segs; s += 1) {
      ang += (r() - 0.5) * 1.7;
      const len = 0.07 + r() * 0.1;
      cx = clamp(cx + Math.cos(ang) * len, x + 0.06, x + 0.94);
      cy = clamp(cy + Math.sin(ang) * len, y + 0.06, y + 0.94);
      pts.push(proj.project(cx, cy));
    }
    strokePolyline(ctx, pts, rgba(THERMAL.ink, 0.6), Math.max(1, tp * 0.022));
    // Faint lit lip on the crack so it reads embossed, not as a smudge.
    strokePolyline(
      ctx,
      pts.map((p) => ({ x: p.x + 0.8, y: p.y + 0.8 })),
      rgba(THERMAL.asphaltSpec, 0.24),
      Math.max(0.8, tp * 0.014),
    );
  }

  // Puddle sheen on some road cells.
  if (hash01(x, y, 77) < 0.17) {
    const pcp = hash01(x, y, 79);
    const pux = x + 0.3 + pcp * 0.26;
    const puy = y + 0.3 + hash01(x, y, 81) * 0.26;
    const puddle: ScreenPoint[] = [];
    const segs = 7;
    for (let i = 0; i < segs; i += 1) {
      const a = (i / segs) * Math.PI * 2;
      const rr = 0.72 + hash01(x, y, 90 + i) * 0.32;
      puddle.push(proj.project(pux + Math.cos(a) * 0.2 * rr, puy + Math.sin(a) * 0.11 * rr));
    }
    fillPolygon(ctx, puddle, rgba(THERMAL.asphaltSpec, 0.3));
    // Cold sheen streak.
    const s0 = proj.project(pux - 0.12, puy - 0.03);
    const s1 = proj.project(pux + 0.11, puy + 0.035);
    strokeSegment(ctx, s0.x, s0.y, s1.x, s1.y, rgba(THERMAL.coolWhite, 0.11), Math.max(1, tp * 0.03));
  }
}

function drawProtectedCell(
  ctx: CanvasRenderingContext2D,
  proj: Projection,
  x: number,
  y: number,
  tp: number,
  quad: readonly ScreenPoint[],
): void {
  fillPolygon(ctx, quad, mixHex(THERMAL.protectedDark, THERMAL.asphaltDeep, 0.35));

  // Diagonal hazard hatching clipped to the cell.
  ctx.save();
  try {
    tracePolygon(ctx, quad);
    ctx.clip();
    ctx.strokeStyle = rgba(THERMAL.protectedLine, 0.3);
    ctx.lineWidth = Math.max(1, tp * 0.028);
    ctx.beginPath();
    for (let k = -6; k <= 6; k += 1) {
      const t = k * 0.2;
      const a = proj.project(x + 0.5 + t, y);
      const b = proj.project(x + 0.5 + t - 1, y + 1);
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
    }
    ctx.stroke();
  } finally {
    ctx.restore();
  }

  // Hazard edge stripes facing adjacent road cells.
  const neighbors: ReadonlyArray<{ nx: number; ny: number; ax: number; ay: number; bx: number; by: number }> = [
    { nx: x - 1, ny: y, ax: x, ay: y, bx: x, by: y + 1 },
    { nx: x + 1, ny: y, ax: x + 1, ay: y, bx: x + 1, by: y + 1 },
    { nx: x, ny: y - 1, ax: x, ay: y, bx: x + 1, by: y },
    { nx: x, ny: y + 1, ax: x, ay: y + 1, bx: x + 1, by: y + 1 },
  ];
  ctx.save();
  try {
    ctx.setLineDash([Math.max(3, tp * 0.14), Math.max(2, tp * 0.1)]);
    ctx.lineCap = 'butt';
    for (const n of neighbors) {
      if (getTileKind(n.nx, n.ny) !== 'road') continue;
      const a = proj.project(n.ax, n.ay);
      const b = proj.project(n.bx, n.by);
      strokeSegment(ctx, a.x, a.y, b.x, b.y, rgba(THERMAL.protectedLine, 0.62), Math.max(1.5, tp * 0.048));
    }
  } finally {
    ctx.restore();
  }

  // Inner corner brackets.
  const bracket = Math.min(0.16, 0.14);
  const inset = 0.085;
  const corners: ReadonlyArray<[number, number, number, number]> = [
    [x + inset, y + inset, 1, 1],
    [x + 1 - inset, y + inset, -1, 1],
    [x + 1 - inset, y + 1 - inset, -1, -1],
    [x + inset, y + 1 - inset, 1, -1],
  ];
  ctx.strokeStyle = rgba(THERMAL.protectedLine, 0.5);
  ctx.lineWidth = Math.max(1.2, tp * 0.03);
  ctx.beginPath();
  for (const [cx, cy, sx, sy] of corners) {
    const o = proj.project(cx, cy);
    const px = proj.project(cx + sx * bracket, cy);
    const py = proj.project(cx, cy + sy * bracket);
    ctx.moveTo(px.x, px.y);
    ctx.lineTo(o.x, o.y);
    ctx.lineTo(py.x, py.y);
  }
  ctx.stroke();
}

function drawPadCell(
  ctx: CanvasRenderingContext2D,
  proj: Projection,
  x: number,
  y: number,
  tp: number,
  quad: readonly ScreenPoint[],
  index: number,
): void {
  fillPolygon(ctx, quad, THERMAL.pad);

  const plate = rectPolygon(proj, x + 0.055, y + 0.055, x + 0.945, y + 0.945);
  fillPolygon(ctx, plate, mixHex(THERMAL.pad, THERMAL.padLight, 0.15));
  strokePolygon(ctx, plate, rgba(THERMAL.padLight, 0.6), Math.max(1, tp * 0.024));

  const inner = rectPolygon(proj, x + 0.12, y + 0.12, x + 0.88, y + 0.88);
  strokePolygon(ctx, inner, rgba(THERMAL.padLight, 0.3), 1);

  // Turret ring guide.
  const ring = projectCircle(proj, x + 0.5, y + 0.5, 0.24, 18);
  strokePolygon(ctx, ring, rgba(THERMAL.padMark, 0.3), Math.max(1, tp * 0.022));

  // Corner brackets (stencil marks).
  const bLen = 0.13;
  const inset = 0.075;
  const corners: ReadonlyArray<[number, number, number, number]> = [
    [x + inset, y + inset, 1, 1],
    [x + 1 - inset, y + inset, -1, 1],
    [x + 1 - inset, y + 1 - inset, -1, -1],
    [x + inset, y + 1 - inset, 1, -1],
  ];
  ctx.strokeStyle = rgba(THERMAL.padMark, 0.62);
  ctx.lineWidth = Math.max(1.6, tp * 0.036);
  ctx.beginPath();
  for (const [cx, cy, sx, sy] of corners) {
    const o = proj.project(cx, cy);
    const px = proj.project(cx + sx * bLen, cy);
    const py = proj.project(cx, cy + sy * bLen);
    ctx.moveTo(px.x, px.y);
    ctx.lineTo(o.x, o.y);
    ctx.lineTo(py.x, py.y);
  }
  ctx.stroke();

  // Bolts.
  const boltInset = 0.15;
  const boltPts: ReadonlyArray<[number, number]> = [
    [x + boltInset, y + boltInset],
    [x + 1 - boltInset, y + boltInset],
    [x + 1 - boltInset, y + 1 - boltInset],
    [x + boltInset, y + 1 - boltInset],
  ];
  ctx.fillStyle = rgba(THERMAL.steelHi, 0.5);
  for (const [bx, by] of boltPts) {
    const bp = proj.project(bx, by);
    ctx.beginPath();
    ctx.arc(bp.x, bp.y, Math.max(1.2, tp * 0.028), 0, Math.PI * 2);
    ctx.fill();
  }

  // Stencil index marker (two digit, 00..09 → TOWER_PADS index).
  const label = String(Math.max(0, index)).padStart(2, '0');
  const c = proj.project(x + 0.5, y + 0.56);
  ctx.font = `700 ${Math.max(9, Math.round(tp * 0.25))}px ui-monospace, "Cascadia Mono", Consolas, monospace`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = rgba(THERMAL.padMark, 0.62);
  ctx.fillText(label, c.x, c.y);
  const u0 = proj.project(x + 0.36, y + 0.74);
  const u1 = proj.project(x + 0.64, y + 0.74);
  strokeSegment(ctx, u0.x, u0.y, u1.x, u1.y, rgba(THERMAL.padMark, 0.42), Math.max(1.2, tp * 0.026));
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
}

function drawBaseSlabCell(
  ctx: CanvasRenderingContext2D,
  proj: Projection,
  x: number,
  y: number,
  tp: number,
  quad: readonly ScreenPoint[],
): void {
  fillPolygon(ctx, quad, THERMAL.concreteDark);
  const plate = rectPolygon(proj, x + 0.04, y + 0.04, x + 0.96, y + 0.96);
  fillPolygon(ctx, plate, mixHex(THERMAL.concreteDark, THERMAL.concrete, 0.55));

  // Expansion joints.
  const jh0 = proj.project(x + 0.04, y + 0.5);
  const jh1 = proj.project(x + 0.96, y + 0.5);
  const jv0 = proj.project(x + 0.5, y + 0.04);
  const jv1 = proj.project(x + 0.5, y + 0.96);
  strokeSegment(ctx, jh0.x, jh0.y, jh1.x, jh1.y, rgba(THERMAL.ink, 0.45), 1);
  strokeSegment(ctx, jv0.x, jv0.y, jv1.x, jv1.y, rgba(THERMAL.ink, 0.45), 1);

  // Heavy perimeter curb where the slab meets other tiles.
  ctx.strokeStyle = rgba(THERMAL.concreteEdge, 0.62);
  ctx.lineWidth = Math.max(1.6, tp * 0.042);
  ctx.beginPath();
  if (getTileKind(x - 1, y) !== 'base') {
    const a = proj.project(x, y);
    const b = proj.project(x, y + 1);
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
  }
  if (getTileKind(x + 1, y) !== 'base') {
    const a = proj.project(x + 1, y);
    const b = proj.project(x + 1, y + 1);
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
  }
  if (getTileKind(x, y - 1) !== 'base') {
    const a = proj.project(x, y);
    const b = proj.project(x + 1, y);
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
  }
  if (getTileKind(x, y + 1) !== 'base') {
    const a = proj.project(x, y + 1);
    const b = proj.project(x + 1, y + 1);
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
  }
  ctx.stroke();

  // Anchor studs.
  ctx.fillStyle = rgba(THERMAL.steelMid, 0.7);
  for (const [sx, sy] of [
    [0.16, 0.16],
    [0.84, 0.16],
    [0.84, 0.84],
    [0.16, 0.84],
  ] as const) {
    const p = proj.project(x + sx, y + sy);
    ctx.beginPath();
    ctx.arc(p.x, p.y, Math.max(1, tp * 0.022), 0, Math.PI * 2);
    ctx.fill();
  }
}

function drawBlockedVolume(
  ctx: CanvasRenderingContext2D,
  proj: Projection,
  x: number,
  y: number,
  tp: number,
): void {
  const cx = x + 0.5;
  const cy = y + 0.5;
  const h = hash01(x, y, 11);
  const variant = hash01(x, y, 23);

  // Ground contact plate under every obstacle so it never reads as a flat tile.
  fillPolygon(ctx, rectPolygon(proj, x + 0.02, y + 0.02, x + 0.98, y + 0.98), mixHex(THERMAL.ruinDark, THERMAL.ink, 0.2));

  if (h < 0.42) {
    drawRuinBlock(ctx, proj, tp, x, y, x, y, 0.02);
  } else if (h < 0.72) {
    drawRubbleCluster(ctx, proj, tp, cx, cy, 0.4, 5 + Math.floor(variant * 2), 0.04, cellSeed(x, y, 51), 0.3);
  } else {
    const alongX = variant < 0.5;
    drawWreck(ctx, proj, tp, cx, cy, alongX, 0.8, 0.5, 0.04, cellSeed(x, y, 53));
    // Extra rubble around the wreck.
    const side = proj.project(cx + (variant < 0.25 ? -0.42 : 0.0), cy + (alongX ? 0.42 : 0.46));
    ctx.fillStyle = rgba(THERMAL.rubble, 0.5);
    ctx.beginPath();
    ctx.ellipse(side.x, side.y, tp * 0.075, tp * 0.05, 0.3, 0, Math.PI * 2);
    ctx.fill();
  }
}

/**
 * Static entry markers for every entrance (FB-15): gate ticks across the lane edge,
 * a double threshold bar and two chevrons oriented from spawn toward the entry cell
 * (top entrance reads downward/inward; left entrances read rightward/inward in the
 * quarter-view ground plane). Everything stays inside the entry cell near the board edge.
 */
function drawEntryArrows(ctx: CanvasRenderingContext2D, proj: Projection, tp: number): void {
  const markers = entryMarkers();
  const lw = Math.max(2, tp * 0.058);
  ctx.lineCap = 'butt';
  ctx.lineJoin = 'miter';
  for (const m of markers) {
    const center = m.center;
    const dir = m.dir;
    const px = -dir.y;
    const py = dir.x;

    // Gate ticks at the lane corners on the board edge.
    const edgeC = { x: center.x - dir.x * 0.06, y: center.y - dir.y * 0.06 };
    ctx.globalAlpha = 0.52;
    for (const s of [-1, 1]) {
      const g0 = proj.project(edgeC.x + px * s * 0.41, edgeC.y + py * s * 0.41);
      const g1 = proj.project(edgeC.x + px * s * 0.41 + dir.x * 0.12, edgeC.y + py * s * 0.41 + dir.y * 0.12);
      strokeSegment(ctx, g0.x, g0.y, g1.x, g1.y, THERMAL.padMark, Math.max(1.6, tp * 0.04));
    }

    // Double threshold bar across the lane just inside the board edge.
    for (let k = 0; k < 2; k += 1) {
      const t = 0.03 + k * 0.075;
      const c = { x: center.x + dir.x * t, y: center.y + dir.y * t };
      const a = proj.project(c.x - px * 0.34, c.y - py * 0.34);
      const b = proj.project(c.x + px * 0.34, c.y + py * 0.34);
      ctx.globalAlpha = k === 0 ? 0.52 : 0.3;
      strokeSegment(ctx, a.x, a.y, b.x, b.y, THERMAL.padMark, Math.max(1.6, tp * 0.042));
    }

    // Two chevrons pointing from the spawn into the board.
    for (let k = 0; k < 2; k += 1) {
      const along = 0.08 + k * 0.28;
      const bx = center.x + dir.x * along;
      const by = center.y + dir.y * along;
      const tip = proj.project(bx + dir.x * 0.17, by + dir.y * 0.17);
      const wingA = proj.project(bx - dir.x * 0.07 - px * 0.25, by - dir.y * 0.07 - py * 0.25);
      const wingB = proj.project(bx - dir.x * 0.07 + px * 0.25, by - dir.y * 0.07 + py * 0.25);
      ctx.globalAlpha = k === 0 ? 0.66 : 0.4;
      ctx.beginPath();
      ctx.moveTo(wingA.x, wingA.y);
      ctx.lineTo(tip.x, tip.y);
      ctx.lineTo(wingB.x, wingB.y);
      ctx.strokeStyle = THERMAL.padMark;
      ctx.lineWidth = lw;
      ctx.stroke();
    }
  }
  ctx.globalAlpha = 1;
  ctx.lineCap = 'butt';
}

function drawBoard(ctx: CanvasRenderingContext2D, proj: Projection, tp: number): void {
  const board = boardPolygon(proj);

  // Curb / plinth ring under the board.
  const curb = rectPolygon(proj, -0.07, -0.07, GRID_W + 0.07, GRID_H + 0.07);
  fillPolygon(ctx, curb, mixHex(THERMAL.steelDark, THERMAL.concreteDark, 0.6));
  fillPolygon(ctx, board, THERMAL.asphaltDeep);

  // Dynamic pad index lookup (TOWER_PADS index 0..9).
  const padIndex = new Map<string, number>();
  for (const pad of TOWER_PADS) padIndex.set(cellKey(pad.cell.x, pad.cell.y), pad.index);
  let fallbackPad = padIndex.size;

  // Pass A: ground fills & surface detail per cell.
  for (let y = 0; y < GRID_H; y += 1) {
    for (let x = 0; x < GRID_W; x += 1) {
      const quad = cellQuad(proj, x, y);
      const kind = getTileKind(x, y);
      switch (kind) {
        case 'road':
          drawRoadCell(ctx, proj, x, y, tp, quad);
          break;
        case 'protected':
          drawProtectedCell(ctx, proj, x, y, tp, quad);
          break;
        case 'pad': {
          const key = cellKey(x, y);
          let idx = padIndex.get(key);
          if (idx === undefined) {
            idx = fallbackPad;
            fallbackPad += 1;
          }
          drawPadCell(ctx, proj, x, y, tp, quad, idx);
          break;
        }
        case 'base':
          drawBaseSlabCell(ctx, proj, x, y, tp, quad);
          break;
        case 'blocked':
        default:
          fillPolygon(ctx, quad, mixHex(THERMAL.ruinDark, THERMAL.asphaltDeep, 0.3));
          break;
      }
    }
  }

  // Pass B: blocked volumes (ruins, rubble, wrecks).
  for (let y = 0; y < GRID_H; y += 1) {
    for (let x = 0; x < GRID_W; x += 1) {
      if (getTileKind(x, y) === 'blocked') drawBlockedVolume(ctx, proj, x, y, tp);
    }
  }

  // Pass C: subtle grid seams.
  ctx.strokeStyle = rgba(THERMAL.ink, 0.5);
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let y = 0; y < GRID_H; y += 1) {
    for (let x = 0; x < GRID_W; x += 1) {
      const q = cellQuad(proj, x, y);
      ctx.moveTo(q[0].x, q[0].y);
      ctx.lineTo(q[1].x, q[1].y);
      ctx.lineTo(q[2].x, q[2].y);
      ctx.lineTo(q[3].x, q[3].y);
      ctx.closePath();
    }
  }
  ctx.stroke();

  // Pass D: board boundary + curb highlights.
  strokePolygon(ctx, curb, rgba(THERMAL.concreteEdge, 0.34), Math.max(1.5, tp * 0.05));
  strokePolygon(ctx, board, rgba(THERMAL.ink, 0.85), Math.max(2, tp * 0.06));
  strokePolygon(ctx, board, rgba(THERMAL.concreteEdge, 0.6), Math.max(1.2, tp * 0.03));

  // Corner brackets at board corners.
  const corners = board;
  ctx.strokeStyle = rgba(THERMAL.coolGray, 0.42);
  ctx.lineWidth = Math.max(1.6, tp * 0.04);
  ctx.beginPath();
  for (let i = 0; i < 4; i += 1) {
    const c = corners[i];
    const prev = corners[(i + 3) % 4];
    const next = corners[(i + 1) % 4];
    const d1x = c.x + (prev.x - c.x) * 0.045;
    const d1y = c.y + (prev.y - c.y) * 0.045;
    const d2x = c.x + (next.x - c.x) * 0.045;
    const d2y = c.y + (next.y - c.y) * 0.045;
    ctx.moveTo(d1x, d1y);
    ctx.lineTo(c.x, c.y);
    ctx.lineTo(d2x, d2y);
  }
  ctx.stroke();

  // Pass E: static entry markers for every entrance (MAP_ENTRANCES, fallback border scan).
  drawEntryArrows(ctx, proj, tp);
}

/* ------------------------------------------------------------------ */
/* Full static paint (terrain only — no baked grain / vignette: FB-18)  */
/* ------------------------------------------------------------------ */

function paintTerrain(
  ctx: CanvasRenderingContext2D,
  proj: Projection,
  viewW: number,
  viewH: number,
): void {
  const tp = Math.max(4, Number.isFinite(proj.tilePx) ? proj.tilePx : 24);
  ctx.save();
  try {
    ctx.lineCap = 'butt';
    ctx.lineJoin = 'miter';
    drawNightBackdrop(ctx, viewW, viewH, tp);
    drawDistantRuins(ctx, proj, viewW, viewH, tp);
    drawSurroundingGround(ctx, proj, viewW, viewH, tp);
    drawOutsideClutter(ctx, proj, viewW, viewH, tp);
    drawBoard(ctx, proj, tp);
    // FB-18: film grain + the single vignette are applied by thermal.ts (not baked here),
    // so effects.grain=false is speckle-free and the vignette is never doubled.
  } finally {
    ctx.restore();
  }
}

/* ------------------------------------------------------------------ */
/* TerrainRenderer                                                      */
/* ------------------------------------------------------------------ */

export type CanvasFactory = () => HTMLCanvasElement | null;

/**
 * Owns the offscreen terrain cache. The cache is painted once per
 * projection/viewport (dpr clamped to ≤ 2) and blitted with a single
 * `drawImage` per frame.
 */
export class TerrainRenderer {
  private canvas: HTMLCanvasElement | null = null;
  private ready = false;
  private cssW = 0;
  private cssH = 0;
  private pixelW = 0;
  private pixelH = 0;
  private readonly factory: CanvasFactory | null;

  constructor(canvasFactory?: CanvasFactory) {
    this.factory = typeof canvasFactory === 'function' ? canvasFactory : null;
  }

  reset(): void {
    this.dispose();
  }

  /** Build the static terrain cache for the current projection/viewport. */
  rebuild(proj: Projection, viewW: number, viewH: number, dpr: number): void {
    if (
      !proj ||
      typeof proj.project !== 'function' ||
      !Number.isFinite(viewW) ||
      !Number.isFinite(viewH) ||
      viewW <= 0 ||
      viewH <= 0
    ) {
      this.ready = false;
      return;
    }
    const scale = clamp(Number.isFinite(dpr) && dpr > 0 ? dpr : 1, 0.5, MAX_DPR);
    const pw = Math.max(1, Math.round(viewW * scale));
    const ph = Math.max(1, Math.round(viewH * scale));

    let canvas = this.canvas;
    if (!canvas) canvas = this.createCanvas();
    if (!canvas) {
      this.ready = false;
      return;
    }
    this.canvas = canvas;
    canvas.width = pw;
    canvas.height = ph;

    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = canvas.getContext('2d');
    } catch {
      ctx = null;
    }
    if (!ctx) {
      this.ready = false;
      return;
    }

    try {
      ctx.setTransform(scale, 0, 0, scale, 0, 0);
      if (typeof ctx.clearRect === 'function') ctx.clearRect(0, 0, viewW, viewH);
      paintTerrain(ctx, proj, viewW, viewH);
    } catch {
      this.ready = false;
      return;
    }

    this.cssW = viewW;
    this.cssH = viewH;
    this.pixelW = pw;
    this.pixelH = ph;
    this.ready = true;
  }

  /** Blit the cached terrain. `ctx` is already scaled to CSS px. No-op if not built. */
  draw(ctx: CanvasRenderingContext2D): void {
    if (!this.ready || !this.canvas || !ctx || typeof ctx.drawImage !== 'function') return;
    ctx.drawImage(this.canvas, 0, 0, this.cssW, this.cssH);
  }

  dispose(): void {
    this.ready = false;
    this.cssW = 0;
    this.cssH = 0;
    this.pixelW = 0;
    this.pixelH = 0;
    if (this.canvas) {
      try {
        this.canvas.width = 0;
        this.canvas.height = 0;
      } catch {
        /* ignore */
      }
      this.canvas = null;
    }
  }

  /** Read-only diagnostics for the renderer/tests. */
  get cacheSize(): { width: number; height: number; cssW: number; cssH: number; ready: boolean } {
    return { width: this.pixelW, height: this.pixelH, cssW: this.cssW, cssH: this.cssH, ready: this.ready };
  }

  private createCanvas(): HTMLCanvasElement | null {
    if (this.factory) {
      try {
        return this.factory();
      } catch {
        return null;
      }
    }
    try {
      if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
        return document.createElement('canvas');
      }
    } catch {
      /* non-DOM environment */
    }
    return null;
  }
}

/** Base anchor helper for external callers that cache the slab center. */
export function terrainBaseAnchor(proj: Projection): ScreenPoint {
  return proj.project(BASE_CENTER.x, BASE_CENTER.y, 0);
}
