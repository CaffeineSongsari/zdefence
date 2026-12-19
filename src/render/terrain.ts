/**
 * 잔열: AFTERHEAT — static terrain cache renderer (concept redesign).
 * Owned by: World/Thermal render team.
 *
 * Concept art direction (docs/CONCEPT-REDESIGN.md §1·§3): the old clean blue-gray
 * isometric diorama is replaced by a dark, scorched, organic ruin wasteland seen
 * through a rough IR pod feed. Palette is neutral warm grayscale (THERMAL.*);
 * saturation is reserved for the crimson family, used here only sparingly for
 * dim emergency breach lamps, smoldering embers and a few dark heat/blood stains.
 *
 * Everything board-related is derived dynamically from `src/game/map.ts`
 * (getTileKind / TOWER_PADS / MAP_ENTRANCES) and `config.ts` (GRID_W, GRID_H,
 * BASE_CENTER). No map rows are hardcoded.
 *
 * Cache rules:
 *  - Static terrain is painted once into an offscreen canvas (dpr ≤ 2) and blitted
 *    with a single `drawImage`.
 *  - No baked film grain and no baked vignette (thermal.ts owns both — FB-18).
 *  - No ctx.filter / shadowBlur; softness comes from radial gradients and layered
 *    translucent ellipses.
 *  - Deterministic: all detail uses seeded makeRng/hash01; Math.random is never used.
 *  - `drawAmbient(ctx, proj, timeSec, reducedMotion)` draws a handful (≤ 10) of cheap
 *    animated smoke wisps / embers anchored to tile positions; static when reduced.
 */

import { BASE_CENTER, GRID_H, GRID_W } from '../game/config';
import { TOWER_PADS, cellKey, getTileKind } from '../game/map';
import * as MapData from '../game/map';
import type { CellCoord, TileKind, Vec2 } from '../game/types';
import { THERMAL, clamp, clamp01, hash01, lerp, makeRng, mixHex, rgba } from './palette';
import { projectCircle, type Projection, type ScreenPoint } from './projection';

type Paint = string | CanvasGradient;
type Rng = () => number;

const TERRAIN_SEED = 0x5eed14;
const MAX_DPR = 2;
const TAU = Math.PI * 2;

/* ------------------------------------------------------------------ */
/* Pure helpers (exported for renderer + tests; names kept stable)      */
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
 * Entrance markers derived from `MAP_ENTRANCES`: top edge (5,0), left-upper (0,1),
 * left-lower (0,4) in that order. If the map export is missing/empty, falls back to
 * a walkable scan around all 4 board edges. (Contract kept from FB-15.)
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

/** Base anchor helper for external callers that cache the slab center. */
export function terrainBaseAnchor(proj: Projection): ScreenPoint {
  return proj.project(BASE_CENTER.x, BASE_CENTER.y, 0);
}

/* ------------------------------------------------------------------ */
/* Small deterministic helpers                                          */
/* ------------------------------------------------------------------ */

function cellSeed(x: number, y: number, salt: number): number {
  return (Math.imul(x + 17, 73856093) ^ Math.imul(y + 31, 19349663) ^ Math.imul(salt + 7, 83492791)) >>> 0;
}

function tone(hex: string, dim: number, extra = 0): string {
  return mixHex(hex, THERMAL.ink, clamp01(dim + extra));
}

function lerpPoint(a: ScreenPoint, b: ScreenPoint, t: number): ScreenPoint {
  return { x: lerp(a.x, b.x, t), y: lerp(a.y, b.y, t) };
}

/** Screen-space alpha test for cheap per-frame culling (no allocation). */
function onScreen(p: ScreenPoint, proj: Projection, marginPx: number): boolean {
  return (
    Number.isFinite(p.x) &&
    Number.isFinite(p.y) &&
    p.x > -marginPx &&
    p.x < proj.viewW + marginPx &&
    p.y > -marginPx &&
    p.y < proj.viewH + marginPx
  );
}

/* ------------------------------------------------------------------ */
/* Canvas primitives                                                    */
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

function fillCircle(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, fill: Paint): void {
  if (!(r > 0) || !Number.isFinite(x) || !Number.isFinite(y)) return;
  ctx.beginPath();
  ctx.arc(x, y, r, 0, TAU);
  ctx.fillStyle = fill;
  ctx.fill();
}

function fillEllipse(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  rx: number,
  ry: number,
  rot: number,
  fill: Paint,
): void {
  if (!(rx > 0) || !(ry > 0) || !Number.isFinite(x) || !Number.isFinite(y)) return;
  ctx.beginPath();
  ctx.ellipse(x, y, rx, ry, rot, 0, TAU);
  ctx.fillStyle = fill;
  ctx.fill();
}

/** Soft radial gradient blob (elliptical via scale), no blur filter. */
function softBlob(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  rx: number,
  ry: number,
  rot: number,
  stops: ReadonlyArray<readonly [number, string]>,
): void {
  if (!(rx > 0.05) || !(ry > 0.05) || !Number.isFinite(x) || !Number.isFinite(y)) return;
  ctx.save();
  try {
    ctx.translate(x, y);
    if (rot) ctx.rotate(rot);
    const sy = ry / rx;
    if (Math.abs(sy - 1) > 1e-3) ctx.scale(1, sy);
    const g = ctx.createRadialGradient(0, 0, 0, 0, 0, rx);
    for (let i = 0; i < stops.length; i += 1) g.addColorStop(clamp01(stops[i][0]), stops[i][1]);
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(0, 0, rx, 0, TAU);
    ctx.fill();
  } finally {
    ctx.restore();
  }
}

/** Organic ground-plane blob polygon around (cx, cy) with radii (rx, ry) in tiles. */
function organicPoly(
  proj: Projection,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  verts: number,
  rng: Rng,
  jitter = 0.36,
): ScreenPoint[] {
  const pts: ScreenPoint[] = [];
  const n = Math.max(5, Math.round(verts));
  for (let i = 0; i < n; i += 1) {
    const a = (i / n) * TAU + (rng() - 0.5) * (TAU / n) * 0.5;
    const k = 1 - jitter * 0.5 + rng() * jitter;
    pts.push(proj.project(cx + Math.cos(a) * rx * k, cy + Math.sin(a) * ry * k));
  }
  return pts;
}

/** Irregular 8-vertex cell fill that slightly overgrows its cell to dissolve grid seams. */
function organicCellPoly(
  proj: Projection,
  x: number,
  y: number,
  rng: Rng,
  grow = 0.055,
  jitter = 0.05,
): ScreenPoint[] {
  const x0 = x - grow;
  const x1 = x + 1 + grow;
  const y0 = y - grow;
  const y1 = y + 1 + grow;
  const j = (): number => (rng() * 2 - 1) * jitter;
  const c = jitter * 0.3;
  return [
    proj.project(x0 + j() * c, y0 + j() * c),
    proj.project(x + 0.5 + j() * 0.7, y0 + j()),
    proj.project(x1 + j() * c, y0 + j() * c),
    proj.project(x1 + j(), y + 0.5 + j() * 0.7),
    proj.project(x1 + j() * c, y1 + j() * c),
    proj.project(x + 0.5 + j() * 0.7, y1 + j()),
    proj.project(x0 + j() * c, y1 + j() * c),
    proj.project(x0 + j(), y + 0.5 + j() * 0.7),
  ];
}

/** Wobbly organic outline of the board (± grow tiles) used for ground masses and shadows. */
function organicBoardPoly(proj: Projection, grow: number, jitter: number, rng: Rng): ScreenPoint[] {
  const x0 = -grow;
  const x1 = GRID_W + grow;
  const y0 = -grow;
  const y1 = GRID_H + grow;
  const pts: ScreenPoint[] = [];
  const step = 0.55;
  const j = (): number => (rng() * 2 - 1) * jitter;
  for (let x = x0; x < x1 - 1e-6; x += step) pts.push(proj.project(x, y0 + j()));
  for (let y = y0; y < y1 - 1e-6; y += step) pts.push(proj.project(x1 + j(), y));
  for (let x = x1; x > x0 + 1e-6; x -= step) pts.push(proj.project(x, y1 + j()));
  for (let y = y1; y > y0 + 1e-6; y -= step) pts.push(proj.project(x0 + j(), y));
  return pts;
}

interface BoxPts {
  b0: ScreenPoint;
  b1: ScreenPoint;
  b2: ScreenPoint;
  b3: ScreenPoint;
  t0: ScreenPoint;
  t1: ScreenPoint;
  t2: ScreenPoint;
  t3: ScreenPoint;
}

/** Tile-space box extruded upward on screen; b1 is the front-most corner (visible faces b0-b1, b1-b2). */
function boxPts(
  proj: Projection,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  heightPx: number,
  baseZ = 0,
): BoxPts {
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

/* ------------------------------------------------------------------ */
/* Backdrop + distant ruined cityscape                                  */
/* ------------------------------------------------------------------ */

function drawBackdrop(ctx: CanvasRenderingContext2D, proj: Projection, viewW: number, viewH: number, tp: number): void {
  // 1) Deep warm near-black night gradient (full-screen pass).
  const g = ctx.createLinearGradient(0, 0, 0, viewH);
  g.addColorStop(0, THERMAL.void);
  g.addColorStop(0.45, THERMAL.bgFar);
  g.addColorStop(1, THERMAL.bgMid);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, viewW, viewH);

  // 2) Smoky ground haze centered on the battlefield (soft lift, not a vignette).
  const bc = proj.project(GRID_W * 0.5, GRID_H * 0.5, 0);
  const h1 = ctx.createRadialGradient(bc.x, bc.y + tp * 0.9, tp * 1.0, bc.x, bc.y + tp * 0.9, Math.max(viewW, viewH) * 0.68);
  h1.addColorStop(0, rgba(THERMAL.bgNear, 1));
  h1.addColorStop(0.5, rgba(THERMAL.bgMid, 0.5));
  h1.addColorStop(1, rgba(THERMAL.bgMid, 0));
  ctx.fillStyle = h1;
  ctx.fillRect(0, 0, viewW, viewH);

  // 2b) Broad mid-field warm-gray smoke glow (lifts the wasteland off pure black).
  softBlob(ctx, bc.x, bc.y - tp * 0.5, Math.max(viewW, viewH) * 0.56, tp * 5.2, 0, [
    [0, rgba(mixHex(THERMAL.bgMid, THERMAL.midGray, 0.55), 0.3)],
    [0.55, rgba(mixHex(THERMAL.bgMid, THERMAL.midGray, 0.5), 0.14)],
    [1, rgba(THERMAL.bgMid, 0)],
  ]);

  // 3) Soft soot/smoke bank along the far (top) horizon (kept translucent so it never reads as a black bar).
  const top = ctx.createLinearGradient(0, 0, 0, viewH * 0.6);
  top.addColorStop(0, rgba(THERMAL.void, 0.72));
  top.addColorStop(0.55, rgba(THERMAL.bgFar, 0.3));
  top.addColorStop(1, rgba(THERMAL.bgFar, 0));
  ctx.fillStyle = top;
  ctx.fillRect(0, 0, viewW, viewH);
}

/** Jagged ruined skyline silhouette across x ∈ [x0, x1]. */
function drawJaggedSkyline(
  ctx: CanvasRenderingContext2D,
  x0: number,
  x1: number,
  baseY: number,
  viewH: number,
  tp: number,
  minH: number,
  maxH: number,
  rng: Rng,
  colA: string,
  colB: string,
  rimAlpha: number,
): void {
  let x = x0;
  while (x < x1) {
    const w = tp * (0.5 + rng() * 2.0);
    const h = tp * (minH + rng() * (maxH - minH));
    const col = mixHex(colA, colB, rng());
    // Ruined block silhouette: stepped broken roofline with collapsed notches (no tidy domes).
    const pts: ScreenPoint[] = [
      { x, y: viewH + tp },
      { x: x + w * (0.03 + rng() * 0.07), y: baseY - h * (0.28 + rng() * 0.34) },
    ];
    const teeth = 3 + Math.floor(rng() * 3);
    let level = 0.34 + rng() * 0.5;
    for (let s = 0; s < teeth; s += 1) {
      const fx = 0.08 + ((s + 0.5) / teeth) * 0.84 + (rng() - 0.5) * 0.06;
      if (rng() < 0.3) level = 0.12 + rng() * 0.24; // collapsed notch
      else level = clamp(level + (rng() - 0.48) * 0.55, 0.16, 1);
      pts.push({ x: x + w * fx, y: baseY - h * level });
    }
    pts.push({ x: x + w * (0.9 + rng() * 0.06), y: baseY - h * (0.14 + rng() * 0.34) });
    pts.push({ x: x + w, y: viewH + tp });
    fillPolygon(ctx, pts, col);
    strokePolyline(ctx, pts.slice(1, pts.length - 1), rgba(THERMAL.concreteEdge, rimAlpha), Math.max(1, tp * 0.02));
    // Antenna / leaning rebar on some blocks.
    if (rng() < 0.42) {
      const ax = x + w * (0.2 + rng() * 0.6);
      const ay = baseY - h * (0.4 + rng() * 0.45);
      const ah = tp * (0.25 + rng() * 0.6);
      strokeSegment(ctx, ax, ay, ax + (rng() - 0.5) * tp * 0.22, ay - ah, rgba(THERMAL.midGray, 0.18), Math.max(1, tp * 0.02));
    }
    // Sparse dead windows / dim embers.
    const specks = Math.floor(rng() * 4);
    for (let i = 0; i < specks; i += 1) {
      const sx = x + w * (0.15 + rng() * 0.7);
      const sy = baseY - h * (0.15 + rng() * 0.5);
      const ember = rng() < 0.16;
      const sw = Math.max(1, tp * 0.06);
      const sh = Math.max(1, tp * 0.1);
      // Tiny quad (not fillRect): keeps the cache free of postcard grain-rect passes.
      fillPolygon(
        ctx,
        [
          { x: sx, y: sy },
          { x: sx + sw, y: sy + sw * 0.3 },
          { x: sx + sw * 0.9, y: sy + sh },
          { x: sx - sw * 0.15, y: sy + sh * 0.8 },
        ],
        ember ? rgba(THERMAL.crimson, 0.24) : rgba(THERMAL.midGray, 0.07 + rng() * 0.07),
      );
    }
    x += w + tp * (0.02 + rng() * 0.28);
  }
}

/** Tall broken smoke stack with a baked, drifting soot plume. */
function drawDistantSmokeStack(
  ctx: CanvasRenderingContext2D,
  x: number,
  baseY: number,
  tp: number,
  heightTiles: number,
  widthTiles: number,
  lean: number,
  rng: Rng,
  plumeAlpha: number,
): void {
  const h = tp * heightTiles;
  const w = tp * widthTiles;
  const topX = x + lean * tp;
  const topY = baseY - h;
  // Stack silhouette (tapered, broken jagged mouth).
  const stack: ScreenPoint[] = [
    { x: x - w * 0.5, y: baseY + tp * 0.2 },
    { x: topX - w * 0.34, y: topY + tp * 0.04 },
    { x: topX - w * 0.12, y: topY + tp * (0.02 + rng() * 0.07) },
    { x: topX + w * 0.16, y: topY - tp * (rng() * 0.05) },
    { x: topX + w * 0.36, y: topY + tp * (0.06 + rng() * 0.05) },
    { x: x + w * 0.5, y: baseY + tp * 0.2 },
  ];
  fillPolygon(ctx, stack, mixHex(THERMAL.void, THERMAL.bgFar, 0.55));
  strokePolyline(ctx, stack.slice(1, 5), rgba(THERMAL.coolGray, 0.24), Math.max(1, tp * 0.022));
  // Faint banding.
  for (const t of [0.35, 0.68]) {
    const yy = lerp(baseY, topY, t);
    const xx = lerp(x, topX, t);
    strokeSegment(ctx, xx - w * 0.4, yy, xx + w * 0.4, yy, rgba(THERMAL.ink, 0.45), Math.max(1, tp * 0.025));
  }
  // Tall curling soot/smoke plume drifting up-right (layered warm-gray puffs + wisps).
  drawWispyPlume(ctx, topX, topY, tp, 1.0, 1.62, 1.85, 2.6 + rng() * 1.7, plumeAlpha, 9, 0.8, 0.2);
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
  for (const c of board) if (c.y < topY) topY = c.y;
  const horizon = clamp(topY + tp * 0.4, viewH * 0.14, viewH * 0.44);

  // Far jagged skyline layer (tall, faint).
  const rngA = makeRng(TERRAIN_SEED ^ 0x51c7a1);
  drawJaggedSkyline(
    ctx,
    -tp * 0.8,
    viewW + tp * 0.8,
    horizon - tp * 0.15,
    viewH,
    tp,
    1.0,
    3.0,
    rngA,
    mixHex(THERMAL.bgFar, THERMAL.bgMid, 0.25),
    mixHex(THERMAL.bgFar, THERMAL.bgMid, 0.95),
    0.09,
  );
  // Near ruined walls layer (lower, darker, broken rims).
  const rngB = makeRng(TERRAIN_SEED ^ 0x77e3b5);
  drawJaggedSkyline(
    ctx,
    -tp * 0.8,
    viewW + tp * 1.2,
    horizon + tp * 0.75,
    viewH,
    tp,
    0.45,
    1.6,
    rngB,
    mixHex(THERMAL.void, THERMAL.bgFar, 0.7),
    mixHex(THERMAL.bgFar, THERMAL.bgMid, 0.45),
    0.13,
  );

  // Leaning chimney stacks with tall curling smoke plumes (readable dark silhouettes).
  const rngS = makeRng(TERRAIN_SEED ^ 0x3a71c5);
  const stacks: ReadonlyArray<readonly [number, number, number, number, number, number]> = [
    [viewW * 0.16, horizon + tp * 0.4, 1.88, 0.4, 0.24, 0.3],
    [viewW * 0.58, horizon + tp * 0.15, 2.32, 0.48, -0.16, 0.34],
    [viewW * 0.86, horizon + tp * 0.55, 1.58, 0.34, 0.12, 0.27],
  ];
  for (const s of stacks) {
    drawDistantSmokeStack(ctx, s[0], s[1], tp, s[2], s[3], s[4], rngS, s[5]);
  }

  // Wide drifting smoke banks across the horizon (warm mid-gray, layered soft blobs).
  for (let i = 0; i < 7; i += 1) {
    const fx = (i + 0.25 + rngS() * 0.35) / 7;
    const cx = viewW * fx;
    const cy = horizon - tp * (0.15 + rngS() * 1.0);
    const rx = tp * (1.9 + rngS() * 1.5);
    softBlob(ctx, cx, cy, rx, rx * (0.3 + rngS() * 0.16), 0, [
      [0, rgba(mixHex(THERMAL.bgMid, THERMAL.coolGray, 0.62), 0.24)],
      [0.55, rgba(mixHex(THERMAL.bgMid, THERMAL.midGray, 0.6), 0.12)],
      [1, rgba(THERMAL.bgMid, 0)],
    ]);
  }

  // Horizon smoke haze melting silhouettes into the smoky sky.
  const haze = ctx.createLinearGradient(0, horizon - tp * 0.8, 0, horizon + tp * 2.8);
  haze.addColorStop(0, rgba(THERMAL.bgNear, 0));
  haze.addColorStop(0.4, rgba(mixHex(THERMAL.bgNear, THERMAL.midGray, 0.35), 0.5));
  haze.addColorStop(1, rgba(THERMAL.bgMid, 0));
  ctx.fillStyle = haze;
  ctx.fillRect(0, 0, viewW, viewH);
}

/* ------------------------------------------------------------------ */
/* Outside wasteland: debris, wrecks, ruin walls, corpse heaps          */
/* ------------------------------------------------------------------ */

/** Small faceted rubble stone (screen-space shading). */
function drawStone(
  ctx: CanvasRenderingContext2D,
  proj: Projection,
  tp: number,
  gx: number,
  gy: number,
  sizeTiles: number,
  heightTiles: number,
  dim: number,
  rng: Rng,
  alpha = 1,
): void {
  const half = sizeTiles * 0.5;
  const n = 5;
  const base: ScreenPoint[] = [];
  const top: ScreenPoint[] = [];
  const h = tp * heightTiles;
  for (let i = 0; i < n; i += 1) {
    const a = (i / n) * TAU + rng() * 0.5;
    const k = 0.62 + rng() * 0.5;
    const p = proj.project(gx + Math.cos(a) * half * k, gy + Math.sin(a) * half * 0.82 * k, 0);
    base.push(p);
    top.push({ x: p.x, y: p.y - h });
  }
  const side = tone(mixHex(THERMAL.ruinDark, THERMAL.ruin, 0.5), dim);
  const topCol = tone(mixHex(THERMAL.ruinLight, THERMAL.rubble, 0.4), dim);
  ctx.save();
  try {
    if (alpha < 0.999) ctx.globalAlpha = alpha;
    for (let i = 0; i < n; i += 1) {
      const j = (i + 1) % n;
      if (base[j].y >= base[i].y - 0.01) fillPolygon(ctx, [base[i], base[j], top[j], top[i]], side);
    }
    fillPolygon(ctx, top, topCol);
    if (h > 1.5) {
      strokePolyline(ctx, [top[0], top[1], top[2]], rgba(THERMAL.concreteEdge, (0.26 - dim * 0.2) * alpha), 1);
    }
  } finally {
    ctx.restore();
  }
}

/** Low corpse-like heap: dark lumpy mass, bent remain strokes, faint dried stain. */
function drawCorpseHeap(
  ctx: CanvasRenderingContext2D,
  proj: Projection,
  tp: number,
  gx: number,
  gy: number,
  scale: number,
  dim: number,
  rng: Rng,
): void {
  const c = proj.project(gx, gy, 0);
  // dried stain under the heap (very dark crimson-brown, subtle)
  softBlob(ctx, c.x, c.y + tp * 0.02 * scale, tp * 0.5 * scale, tp * 0.26 * scale, rng() * 0.8 - 0.4, [
    [0, rgba(THERMAL.bloodInk, 0.5)],
    [0.6, rgba(THERMAL.bloodDark, 0.22)],
    [1, rgba(THERMAL.bloodInk, 0)],
  ]);
  // lumpy dark body mass (overlapping organic blobs)
  for (let i = 0; i < 4; i += 1) {
    const ox = (rng() - 0.5) * 0.42 * scale;
    const oy = (rng() - 0.35) * 0.2 * scale;
    const rx = tp * (0.12 + rng() * 0.1) * scale;
    const ry = tp * (0.07 + rng() * 0.05) * scale;
    const p = proj.project(gx + ox, gy + oy, tp * (0.02 + rng() * 0.05) * scale);
    fillEllipse(ctx, p.x, p.y, rx, ry, (rng() - 0.5) * 0.7, tone(mixHex(THERMAL.ruinDark, THERMAL.ruin, 0.55), dim));
  }
  // bent limb / rib-like strokes with muted top light
  for (let i = 0; i < 3; i += 1) {
    const a0 = proj.project(gx + (rng() - 0.5) * 0.3 * scale, gy + (rng() - 0.5) * 0.18 * scale, tp * 0.06 * scale);
    const a1 = { x: a0.x + tp * (0.1 + rng() * 0.12) * scale, y: a0.y - tp * (0.07 + rng() * 0.08) * scale };
    const a2 = { x: a1.x + tp * (0.08 + rng() * 0.1) * scale, y: a1.y + tp * (rng() * 0.09 - 0.01) * scale };
    strokePolyline(ctx, [a0, a1, a2], tone(mixHex(THERMAL.dimGray, THERMAL.ink, 0.35), dim), Math.max(1.2, tp * 0.032 * scale));
    strokePolyline(ctx, [a1, a2], rgba(THERMAL.coolGray, 0.16), 1);
  }
  // ash dust veil
  softBlob(ctx, c.x, c.y - tp * 0.02 * scale, tp * 0.45 * scale, tp * 0.2 * scale, 0, [
    [0, rgba(THERMAL.midGray, 0.1)],
    [1, rgba(THERMAL.midGray, 0)],
  ]);
}

/** Wrecked car silhouette with body, cabin, broken glass, wheels & muted rim light. */
function drawWreckShape(
  ctx: CanvasRenderingContext2D,
  proj: Projection,
  tp: number,
  gx: number,
  gy: number,
  alongX: boolean,
  len: number,
  wid: number,
  dim: number,
  rng: Rng,
): void {
  const c = proj.project(gx, gy, 0);
  softBlob(ctx, c.x, c.y + tp * 0.05, tp * len * 0.62, tp * wid * 0.86, 0, [
    [0, rgba(THERMAL.ink, 0.55)],
    [0.62, rgba(THERMAL.ink, 0.26)],
    [1, rgba(THERMAL.ink, 0)],
  ]);
  const halfL = len * 0.5;
  const halfW = wid * 0.5;
  const x0 = alongX ? gx - halfL : gx - halfW;
  const x1 = alongX ? gx + halfL : gx + halfW;
  const y0 = alongX ? gy - halfW : gy - halfL;
  const y1 = alongX ? gy + halfW : gy + halfL;
  const h = tp * (0.15 + rng() * 0.035);
  const rim = 1 - clamp01(dim);

  // Wheels under the visible flank (y0 for alongX, x1 for alongY).
  for (const t of [0.23, 0.77]) {
    const wp = alongX
      ? proj.project(lerp(x0, x1, t), y0, h * 0.42)
      : proj.project(x1, lerp(y0, y1, t), h * 0.42);
    fillEllipse(ctx, wp.x, wp.y, tp * 0.075, tp * 0.058, 0, rgba(THERMAL.ink, 0.94));
    ctx.beginPath();
    ctx.ellipse(wp.x, wp.y, tp * 0.075, tp * 0.058, 0, 0, TAU);
    ctx.strokeStyle = rgba(THERMAL.steelMid, 0.34 * rim);
    ctx.lineWidth = 1;
    ctx.stroke();
  }

  // Main body: dark prism with a dented top ridge.
  const body = boxPts(proj, x0, y0, x1, y1, h);
  fillPolygon(ctx, [body.b0, body.b1, body.t1, body.t0], tone(mixHex(THERMAL.steelDark, THERMAL.ruin, 0.5), dim, 0.06));
  fillPolygon(ctx, [body.b1, body.b2, body.t2, body.t1], tone(mixHex(THERMAL.steelDark, THERMAL.steel, 0.65), dim));
  fillPolygon(ctx, [body.t0, body.t1, body.t2, body.t3], tone(mixHex(THERMAL.steel, THERMAL.concrete, 0.45), dim));
  strokePolyline(ctx, [body.t0, body.t1, body.t2], rgba(THERMAL.steelLight, 0.34 * rim), Math.max(1, tp * 0.026));

  // Cabin / collapsed greenhouse.
  const cx0 = alongX ? x0 + (x1 - x0) * 0.26 : x0 + (x1 - x0) * 0.1;
  const cx1 = alongX ? x0 + (x1 - x0) * 0.68 : x1 - (x1 - x0) * 0.1;
  const cy0 = alongX ? y0 + (y1 - y0) * 0.1 : y0 + (y1 - y0) * 0.26;
  const cy1 = alongX ? y1 - (y1 - y0) * 0.1 : y0 + (y1 - y0) * 0.68;
  const cabH = h * 0.6;
  const cab = boxPts(proj, cx0, cy0, cx1, cy1, cabH, h);
  // Jagged cabin: dip the roof toward one end for a crushed look.
  const sag = tp * (0.03 + rng() * 0.05);
  const ridge = lerpPoint(cab.t0, cab.t1, 0.55 + rng() * 0.25);
  const cabTop = [cab.t0, ridge, { x: ridge.x, y: ridge.y + sag }, cab.t1, cab.t2, cab.t3];
  fillPolygon(ctx, [cab.b0, cab.b1, cab.t1, cab.t0], tone(THERMAL.steelDark, dim, 0.16));
  fillPolygon(ctx, [cab.b1, cab.b2, cab.t2, cab.t1], tone(THERMAL.steelDark, dim, 0.04));
  fillPolygon(ctx, cabTop, tone(mixHex(THERMAL.steel, THERMAL.steelMid, 0.45), dim));
  // Broken windshield / dark opening on the +x cabin face.
  const wsA = { x: lerp(cab.b1.x, cab.b2.x, 0.16), y: lerp(cab.b1.y, cab.b2.y, 0.16) };
  const wsB = { x: lerp(cab.b1.x, cab.b2.x, 0.82), y: lerp(cab.b1.y, cab.b2.y, 0.82) };
  fillPolygon(
    ctx,
    [
      { x: wsA.x, y: wsA.y - cabH * 0.12 },
      { x: wsB.x, y: wsB.y - cabH * 0.12 },
      { x: lerp(wsA.x, wsB.x, 0.62), y: lerp(wsA.y, wsB.y, 0.62) - cabH * 0.62 },
      { x: wsA.x, y: wsA.y - cabH * 0.6 },
    ],
    rgba(THERMAL.ink, 0.72),
  );
  strokeSegment(
    ctx,
    lerpPoint(cab.t1, cab.t2, 0.12).x,
    lerpPoint(cab.t1, cab.t2, 0.12).y,
    lerpPoint(cab.t1, cab.t2, 0.6).x,
    lerpPoint(cab.t1, cab.t2, 0.6).y,
    rgba(THERMAL.steelHi, 0.26 * rim),
    1,
  );
  // Bent hood / panel shard + exposed pipe.
  const hx = lerp(body.t1.x, body.t0.x, 0.14 + rng() * 0.1);
  fillPolygon(
    ctx,
    [
      { x: body.t1.x, y: body.t1.y },
      { x: hx, y: body.t1.y - tp * (0.05 + rng() * 0.05) },
      { x: body.t1.x - tp * 0.1, y: body.t1.y + tp * 0.03 },
    ],
    tone(mixHex(THERMAL.steel, THERMAL.concreteLight, 0.35), dim),
  );
  strokeSegment(
    ctx,
    body.t2.x - tp * 0.05,
    body.t2.y - tp * 0.02,
    body.t2.x - tp * 0.12,
    body.t2.y - tp * (0.16 + rng() * 0.08),
    rgba(THERMAL.steelMid, 0.7 * rim),
    Math.max(1.2, tp * 0.026),
  );
}

/** Broken leaning wall slab / collapsed structure with exposed rebar. */
function drawBrokenWall(
  ctx: CanvasRenderingContext2D,
  proj: Projection,
  tp: number,
  gx: number,
  gy: number,
  span: number,
  heightTiles: number,
  dim: number,
  rng: Rng,
): void {
  const a = rng() * Math.PI;
  const dx = Math.cos(a) * span * 0.5;
  const dy = Math.sin(a) * span * 0.5;
  const g0 = proj.project(gx - dx, gy - dy, 0);
  const g1 = proj.project(gx + dx, gy + dy, 0);
  const h = tp * heightTiles;
  const lean = (rng() - 0.5) * tp * 0.16;
  const n = 5;
  const topPts: ScreenPoint[] = [];
  for (let i = 0; i <= n; i += 1) {
    const t = i / n;
    const gx0 = lerp(g0.x, g1.x, t);
    const gy0 = lerp(g0.y, g1.y, t);
    // jagged broken top: taller in the middle, broken teeth
    const prof = 0.45 + 0.55 * Math.sin(t * Math.PI) + (i % 2 === 0 ? 0.12 : -0.16) * rng();
    topPts.push({ x: gx0 + lean * t, y: gy0 - h * Math.max(0.2, prof) });
  }
  // Clean silhouette: base-left → base-right → top points right→left.
  const base = g0.y > g1.y ? [g1, g0] : [g0, g1];
  const topOrder = g0.y > g1.y ? [...topPts].reverse() : topPts;
  const pts: ScreenPoint[] = [base[0], base[1], ...topOrder.slice().reverse()];
  // thickness: dark side offset copy
  const thick = tp * 0.07;
  fillPolygon(
    ctx,
    pts.map((p) => ({ x: p.x + thick, y: p.y + thick * 0.35 })),
    tone(THERMAL.ruinDark, dim, 0.1),
  );
  fillPolygon(ctx, pts, tone(mixHex(THERMAL.ruin, THERMAL.ruinLight, 0.55), dim));
  strokePolyline(ctx, [pts[1], ...pts.slice(2)], rgba(THERMAL.concreteEdge, 0.24 * (1 - dim) + 0.03), Math.max(1, tp * 0.024));
  // exposed rebar
  const bars = 1 + Math.floor(rng() * 2);
  for (let i = 0; i < bars; i += 1) {
    const bp = topPts[1 + Math.floor(rng() * (n - 1))];
    const bh = tp * (0.16 + rng() * 0.2);
    strokePolyline(
      ctx,
      [bp, { x: bp.x + tp * 0.04, y: bp.y - bh * 0.6 }, { x: bp.x - tp * 0.02, y: bp.y - bh }],
      rgba(THERMAL.steelMid, 0.62 * (1 - dim * 0.6)),
      Math.max(1.1, tp * 0.024),
    );
  }
  // base rubble
  for (let i = 0; i < 3; i += 1) {
    const t = rng();
    const rx = lerp(g0.x, g1.x, t) + (rng() - 0.5) * tp * 0.3;
    const ry = lerp(g0.y, g1.y, t) + (rng() - 0.5) * tp * 0.2 + tp * 0.04;
    fillEllipse(ctx, rx, ry, tp * (0.06 + rng() * 0.08), tp * (0.04 + rng() * 0.05), 0, tone(THERMAL.ruinDark, dim, 0.15));
  }
}

/** Rubble mound: clustered faceted stones + rebar tangle + ash dust. */
function drawRubbleMound(
  ctx: CanvasRenderingContext2D,
  proj: Projection,
  tp: number,
  cx: number,
  cy: number,
  spread: number,
  peakTiles: number,
  dim: number,
  rng: Rng,
  withShadow = true,
): void {
  const c = proj.project(cx, cy, 0);
  if (withShadow) {
    softBlob(ctx, c.x, c.y + tp * 0.04, tp * spread * 1.05, tp * spread * 0.6, 0, [
      [0, rgba(THERMAL.ink, 0.55)],
      [0.62, rgba(THERMAL.ink, 0.26)],
      [1, rgba(THERMAL.ink, 0)],
    ]);
  }
  interface StoneDef {
    x: number;
    y: number;
    size: number;
    h: number;
    sy: number;
  }
  const stones: StoneDef[] = [];
  const count = 5 + Math.floor(rng() * 3);
  for (let i = 0; i < count; i += 1) {
    const ang = rng() * TAU;
    const rad = Math.sqrt(rng()) * spread * 0.72;
    const sx = cx + Math.cos(ang) * rad;
    const sy = cy + Math.sin(ang) * rad * 0.82;
    const size = (0.17 + rng() * 0.22) * Math.min(1.2, spread * 1.45);
    const peak = 1 - rad / (spread + 0.01);
    const sp = proj.project(sx, sy, 0);
    stones.push({ x: sx, y: sy, size, h: tp * peakTiles * (0.35 + peak * 0.75) * (0.75 + rng() * 0.4), sy: sp.y });
  }
  stones.sort((a, b) => a.sy - b.sy);
  for (const s of stones) {
    drawStone(ctx, proj, tp, s.x, s.y, s.size, s.h / tp, dim, rng);
  }
  // rebar tangle
  const bars = 2;
  for (let i = 0; i < bars; i += 1) {
    const b = stones[Math.floor(rng() * stones.length)];
    if (!b) continue;
    const bp = proj.project(b.x, b.y, b.h);
    const len = tp * (0.18 + rng() * 0.22);
    strokePolyline(
      ctx,
      [
        bp,
        { x: bp.x + len * (0.4 + rng() * 0.3), y: bp.y - len * (0.5 + rng() * 0.3) },
        { x: bp.x + len * (0.8 + rng() * 0.4), y: bp.y - len * (0.3 + rng() * 0.35) },
      ],
      rgba(mixHex(THERMAL.steelMid, THERMAL.ink, 0.35), 0.72 * (1 - dim * 0.5)),
      Math.max(1.1, tp * 0.024),
    );
  }
  // ash / dust veil
  softBlob(ctx, c.x, c.y - tp * 0.06, tp * spread * 0.85, tp * spread * 0.42, 0, [
    [0, rgba(THERMAL.midGray, 0.09 - dim * 0.04)],
    [1, rgba(THERMAL.midGray, 0)],
  ]);
}

/* ------------------------------------------------------------------ */
/* Hero landmarks: scorch scars, collapsed slab, wall tangle, wreck,    */
/* corpse piles (recognizable silhouettes at 1280×720, no labels)        */
/* ------------------------------------------------------------------ */

interface HeroSpot {
  x: number;
  y: number;
}

/** Collapsed slab + rebar monolith on the upper backdrop (feeds the tallest column). */
const HERO_SLAB: HeroSpot = { x: 5.45, y: 11.55 };
/** Far-left collapsed wall + rebar tangle in the foreground. */
const HERO_WALL: HeroSpot = { x: -0.9, y: -0.88 };
/** Large wrecked van hulk in the lower-right foreground. */
const HERO_WRECK: HeroSpot = { x: 15.55, y: 3.65 };
/** Three hero corpse piles: lower-left foreground, backdrop beside the slab, right foreground. */
const HERO_PILE_A: HeroSpot = { x: 5.4, y: -2.2 };
const HERO_PILE_B: HeroSpot = { x: 7.55, y: 11.35 };
const HERO_PILE_C: HeroSpot = { x: 16.05, y: 6.25 };

/** Jagged ember-cracked ground fissure: charred lip, pale ash edge + glowing embers. */
function drawEmberCrack(
  ctx: CanvasRenderingContext2D,
  proj: Projection,
  tp: number,
  gx: number,
  gy: number,
  angle: number,
  lenTiles: number,
  rng: Rng,
  intensity: number,
): void {
  const pts: ScreenPoint[] = [];
  const steps = 5;
  let x = gx;
  let y = gy;
  let a = angle;
  for (let i = 0; i <= steps; i += 1) {
    pts.push(proj.project(x, y, 0));
    a += (rng() - 0.5) * 1.15;
    const stepLen = (lenTiles / steps) * (0.7 + rng() * 0.6);
    x += Math.cos(a) * stepLen;
    y += Math.sin(a) * stepLen;
  }
  strokePolyline(ctx, pts, rgba(THERMAL.ink, 0.8), Math.max(2.2, tp * (0.065 + 0.02 * intensity)));
  const lip = pts.map((p) => ({ x: p.x + tp * 0.026, y: p.y - tp * 0.036 }));
  strokePolyline(ctx, lip, rgba(mixHex(THERMAL.ink, THERMAL.concreteEdge, 0.55), 0.38), Math.max(1, tp * 0.026));
  for (let i = 1; i < steps; i += 1) {
    if (rng() < 0.2) continue;
    const p = pts[i];
    const r = Math.max(1.2, tp * (0.015 + rng() * 0.017) * (0.8 + intensity * 0.4));
    fillEllipse(ctx, p.x, p.y, r * 4.6, r * 2.5, 0.5, rgba(THERMAL.crimsonDim, 0.56));
    fillCircle(
      ctx,
      p.x,
      p.y,
      r * 1.15,
      rgba(rng() < 0.45 ? THERMAL.crimsonBright : THERMAL.crimson, 0.78),
    );
  }
}

/** Fan of charred ground rays + ash streaks spreading from a landmark base. */
function drawScorchFan(
  ctx: CanvasRenderingContext2D,
  proj: Projection,
  tp: number,
  gx: number,
  gy: number,
  angle: number,
  radiusTiles: number,
  spread: number,
  rng: Rng,
  intensity: number,
): void {
  const C = proj.project(gx, gy, 0);
  if (!onScreen(C, proj, tp * 4)) return;
  const R = radiusTiles * tp;
  softBlob(ctx, C.x, C.y + tp * 0.04, R * 0.72, R * 0.4, 0, [
    [0, rgba(THERMAL.ink, 0.5 * intensity)],
    [0.55, rgba(THERMAL.ink, 0.25 * intensity)],
    [1, rgba(THERMAL.ink, 0)],
  ]);
  const rays = 5;
  for (let k = 0; k < rays; k += 1) {
    const a = angle + (k / (rays - 1) - 0.5) * spread + (rng() - 0.5) * 0.16;
    const d = 0.5 + rng() * 0.2;
    const cgx = gx + Math.cos(a) * radiusTiles * d;
    const cgy = gy + Math.sin(a) * radiusTiles * d;
    const P = proj.project(cgx, cgy, 0);
    const e = proj.project(gx + Math.cos(a) * (radiusTiles * d + 0.4), gy + Math.sin(a) * (radiusTiles * d + 0.4), 0);
    const rot = Math.atan2(e.y - P.y, e.x - P.x);
    const rx = R * (0.5 + 0.16 * Math.sin(k * 1.7 + angle));
    softBlob(ctx, P.x, P.y, rx, Math.max(tp * 0.09, rx * 0.24), rot, [
      [0, rgba(THERMAL.ink, 0.42 * intensity)],
      [0.55, rgba(THERMAL.ink, 0.19 * intensity)],
      [1, rgba(THERMAL.ink, 0)],
    ]);
  }
  // pale ash streaks between the charred rays
  for (let k = 0; k < 2; k += 1) {
    const a = angle + (rng() - 0.5) * spread * 1.1;
    const P = proj.project(gx + Math.cos(a) * radiusTiles * 0.55, gy + Math.sin(a) * radiusTiles * 0.55, 0);
    const Q = proj.project(gx + Math.cos(a) * radiusTiles * 0.1, gy + Math.sin(a) * radiusTiles * 0.1, 0);
    const rot = Math.atan2(P.y - Q.y, P.x - Q.x);
    fillEllipse(ctx, P.x, P.y, R * 0.44, Math.max(1.5, tp * 0.055), rot, rgba(THERMAL.midGray, 0.16));
  }
}

/** Hero corpse pile: overlapping dark-warm mounds, faint rim-lit tops, bent limbs, dried stains. */
function drawHeroCorpsePile(
  ctx: CanvasRenderingContext2D,
  proj: Projection,
  tp: number,
  spot: HeroSpot,
  scale: number,
  seed: number,
): void {
  const rng = makeRng(seed);
  const C = proj.project(spot.x, spot.y, 0);
  if (!onScreen(C, proj, tp * 3)) return;
  const s = scale;
  // Dried maroon stain + faint drag smear (dark, not a bright pool).
  softBlob(ctx, C.x, C.y + tp * 0.04 * s, tp * 0.82 * s, tp * 0.38 * s, 0.12, [
    [0, rgba(THERMAL.bloodInk, 0.62)],
    [0.55, rgba(THERMAL.bloodDark, 0.24)],
    [1, rgba(THERMAL.bloodInk, 0)],
  ]);
  softBlob(ctx, C.x + tp * 0.3 * s, C.y + tp * 0.1 * s, tp * 0.46 * s, tp * 0.2 * s, -0.35, [
    [0, rgba(THERMAL.bloodInk, 0.34)],
    [1, rgba(THERMAL.bloodInk, 0)],
  ]);
  for (let k = 0; k < 3; k += 1) {
    const t = (k - 1) * 0.2;
    fillEllipse(
      ctx,
      C.x + tp * (0.4 + k * 0.13) * s,
      C.y + tp * (0.1 + t * 0.22) * s,
      tp * 0.26 * s,
      tp * 0.03 * s,
      -0.18 + t * 0.3,
      rgba(THERMAL.bloodDark, 0.16),
    );
  }
  // Overlapping organic mounds sorted back-to-front (dark warm bodies, faint rim light).
  interface HeapMound {
    x: number;
    y: number;
    rx: number;
    ry: number;
    rot: number;
    col: string;
    rim: boolean;
  }
  const mounds: HeapMound[] = [];
  for (let i = 0; i < 8; i += 1) {
    const ox = (rng() - 0.5) * 0.9 * s;
    const oy = (rng() - 0.42) * 0.42 * s;
    const rx = tp * (0.16 + rng() * 0.13) * s;
    const ry = tp * (0.09 + rng() * 0.06) * s;
    const rot = (rng() - 0.5) * 0.8;
    const col = mixHex(
      mixHex(THERMAL.ruinDark, THERMAL.ruin, 0.3 + rng() * 0.32),
      THERMAL.bloodInk,
      0.16 + rng() * 0.12,
    );
    const z = tp * (0.02 + rng() * 0.07) * s;
    const p = proj.project(spot.x + ox, spot.y + oy, z);
    mounds.push({ x: p.x, y: p.y, rx, ry, rot, col, rim: i < 4 });
  }
  mounds.sort((a, b) => a.y - b.y);
  for (const m of mounds) {
    fillEllipse(ctx, m.x, m.y + m.ry * 0.24, m.rx * 1.04, m.ry * 0.92, m.rot, rgba(THERMAL.ink, 0.46));
    fillEllipse(ctx, m.x, m.y, m.rx, m.ry, m.rot, m.col);
    if (m.rim) {
      // Faint warm rim crescent along the top-left of the mound.
      fillEllipse(
        ctx,
        m.x - m.rx * 0.1,
        m.y - m.ry * 0.22,
        m.rx * 0.78,
        m.ry * 0.66,
        m.rot,
        rgba(mixHex(m.col, THERMAL.coolGray, 0.52), 0.4),
      );
      fillEllipse(ctx, m.x + m.rx * 0.05, m.y + m.ry * 0.13, m.rx * 0.86, m.ry * 0.74, m.rot, m.col);
    }
  }
  // Short bent limb/rib strokes tucked around the heap: dark under-stroke + faint top light.
  const limbs: ReadonlyArray<readonly [number, number, number, number, number, number]> = [
    [-0.3, 0.02, 0.12, -0.1, 0.1, 0.06],
    [0.06, -0.14, 0.12, -0.1, 0.08, 0.07],
    [-0.04, 0.08, 0.12, 0.02, 0.06, -0.07],
    [0.26, 0.05, 0.1, -0.08, 0.05, 0.08],
  ];
  for (const l of limbs) {
    const a0 = proj.project(spot.x + l[0] * s, spot.y + l[1] * s, tp * 0.09 * s);
    const a1 = { x: a0.x + tp * l[2] * s, y: a0.y + tp * l[3] * s };
    const a2 = { x: a1.x + tp * l[4] * s, y: a1.y + tp * l[5] * s };
    strokePolyline(ctx, [a0, a1, a2], tone(mixHex(THERMAL.dimGray, THERMAL.ink, 0.35), 0.05), Math.max(1.8, tp * 0.05 * s));
    strokePolyline(
      ctx,
      [{ x: a0.x - 0.5, y: a0.y - 1 }, { x: a1.x - 0.5, y: a1.y - 1 }, { x: a2.x - 0.5, y: a2.y - 1 }],
      rgba(THERMAL.coolGray, 0.2),
      Math.max(1, tp * 0.018 * s),
    );
  }
  // Ash / dust drift over the heap.
  softBlob(ctx, C.x + tp * 0.08 * s, C.y - tp * 0.06 * s, tp * 0.62 * s, tp * 0.26 * s, 0, [
    [0, rgba(THERMAL.coolGray, 0.1)],
    [0.55, rgba(THERMAL.midGray, 0.06)],
    [1, rgba(THERMAL.midGray, 0)],
  ]);
}

/** Hero collapsed concrete slab monolith with jagged crest, rebar cluster + snapped column. */
function drawHeroSlabRuin(ctx: CanvasRenderingContext2D, proj: Projection, tp: number): void {
  const rng = makeRng(TERRAIN_SEED ^ 0x51ab1e);
  const C = proj.project(HERO_SLAB.x, HERO_SLAB.y, 0);
  if (!onScreen(C, proj, tp * 3)) return;

  softBlob(ctx, C.x + tp * 0.08, C.y + tp * 0.1, tp * 1.35, tp * 0.66, 0, [
    [0, rgba(THERMAL.ink, 0.74)],
    [0.55, rgba(THERMAL.ink, 0.34)],
    [1, rgba(THERMAL.ink, 0)],
  ]);
  fillEllipse(ctx, C.x + tp * 0.04, C.y + tp * 0.08, tp * 0.98, tp * 0.44, 0, rgba(THERMAL.ink, 0.36));

  // Slab footprint along +x (angled in quarter view), jagged broken crest.
  const gA = proj.project(HERO_SLAB.x - 0.82, HERO_SLAB.y + 0.12, 0);
  const gB = proj.project(HERO_SLAB.x + 0.74, HERO_SLAB.y - 0.04, 0);
  const H = tp * 1.52;
  const leanX = tp * 0.24;
  const teeth = 7;
  const prof = [0.8, 0.9, 0.86, 0.94, 0.56, 0.72, 0.46];
  const topPts: ScreenPoint[] = [];
  for (let i = 0; i < teeth; i += 1) {
    const t = i / (teeth - 1);
    const k = prof[i] * (0.9 + rng() * 0.16);
    topPts.push({ x: lerp(gA.x, gB.x, t) + leanX * t, y: lerp(gA.y, gB.y, t) - H * k });
  }
  const thick = tp * 0.12;
  const backPts = topPts.map((p) => ({ x: p.x + thick, y: p.y + thick * 0.3 }));
  fillPolygon(
    ctx,
    [
      { x: gA.x + thick, y: gA.y + thick * 0.35 },
      { x: gB.x + thick, y: gB.y + thick * 0.35 },
      ...backPts.slice().reverse(),
    ],
    tone(THERMAL.ruinDark, 0.08, 0.06),
  );
  fillPolygon(
    ctx,
    [
      { x: gA.x, y: gA.y + tp * 0.02 },
      { x: gB.x, y: gB.y + tp * 0.02 },
      ...topPts.slice().reverse(),
    ],
    mixHex(THERMAL.padMark, THERMAL.coolWhite, 0.26),
  );
  // Lighter broken top facets for volume.
  for (let i = 0; i < teeth - 1; i += 1) {
    if (i % 2 === 0) {
      fillPolygon(ctx, [topPts[i], topPts[i + 1], backPts[i + 1], backPts[i]], mixHex(THERMAL.padMark, THERMAL.coolWhite, 0.5));
    }
  }
  // Interior collapsed cavity + exposed floor girders.
  fillPolygon(
    ctx,
    [
      { x: gA.x + tp * 0.42, y: gA.y - tp * 0.02 },
      { x: gA.x + tp * 0.86, y: gA.y + tp * 0.06 },
      { x: gA.x + tp * 0.8, y: gA.y - tp * 0.5 },
      { x: gA.x + tp * 0.52, y: gA.y - tp * 0.66 },
      { x: gA.x + tp * 0.4, y: gA.y - tp * 0.32 },
    ],
    rgba(THERMAL.ink, 0.68),
  );
  strokeSegment(ctx, gA.x + tp * 0.44, gA.y - tp * 0.2, gA.x + tp * 0.78, gA.y - tp * 0.38, rgba(THERMAL.steelMid, 0.72), Math.max(1.2, tp * 0.035));
  strokeSegment(ctx, gA.x + tp * 0.5, gA.y - tp * 0.42, gA.x + tp * 0.76, gA.y - tp * 0.2, rgba(THERMAL.rubble, 0.55), Math.max(1, tp * 0.03));
  // Formwork seams + a crack running down from the notch.
  for (let k = 0; k < 2; k += 1) {
    const t = 0.3 + k * 0.34;
    const y0 = lerp(gA.y, gB.y, t) - H * 0.18;
    const x0 = lerp(gA.x, gB.x, t) - tp * 0.05;
    strokeSegment(ctx, x0, y0, x0 + tp * 0.34, y0 - tp * 0.08, rgba(THERMAL.ink, 0.36), 1.2);
  }
  strokePolyline(
    ctx,
    [topPts[4], { x: topPts[4].x - tp * 0.03, y: topPts[4].y + tp * 0.18 }, { x: topPts[4].x + tp * 0.05, y: topPts[4].y + tp * 0.36 }],
    rgba(THERMAL.ink, 0.6),
    Math.max(1.2, tp * 0.028),
  );
  // Muted broken rim light along the jagged crest.
  const rimCol = rgba(THERMAL.coolGray, 0.66);
  const rimW = Math.max(1.5, tp * 0.052);
  for (let i = 0; i < teeth - 1; i += 1) {
    if (i === 1 || i === 4) continue;
    strokeSegment(ctx, topPts[i].x, topPts[i].y, topPts[i + 1].x, topPts[i + 1].y, rimCol, rimW);
  }
  strokeSegment(ctx, topPts[0].x + tp * 0.05, topPts[0].y + tp * 0.12, topPts[0].x + tp * 0.05, topPts[0].y + tp * 0.55, rgba(THERMAL.concreteEdge, 0.34), Math.max(1.2, tp * 0.035));
  // Protruding rebar cluster on the crest: bent rods/hooks with warm glints.
  const bars: ReadonlyArray<readonly [number, number, number, number, number]> = [
    [1, 0.34, 0.38, 0.12, 0.56],
    [2, 0.44, 0.6, 0.1, 0.86],
    [3, 0.3, 0.34, 0.02, 0.62],
    [3, 0.5, 0.54, -0.12, 0.74],
    [4, 0.26, 0.3, 0.16, 0.52],
  ];
  for (const b of bars) {
    const base = topPts[Math.min(teeth - 1, b[0])];
    const mid = { x: base.x + tp * b[1], y: base.y - tp * b[2] };
    const tip = { x: base.x + tp * b[3], y: base.y - tp * b[4] };
    strokePolyline(ctx, [base, mid, tip], rgba(THERMAL.steelDark, 0.96), Math.max(2.2, tp * 0.058));
    strokePolyline(ctx, [base, mid, tip], rgba(THERMAL.steelLight, 0.84), Math.max(1.1, tp * 0.028));
    fillCircle(ctx, tip.x, tip.y, Math.max(1, tp * 0.02), rgba(THERMAL.coolWhite, 0.58));
  }
  // Snapped column stub in front-left.
  const col = boxPts(proj, HERO_SLAB.x - 1.02, HERO_SLAB.y + 0.22, HERO_SLAB.x - 0.68, HERO_SLAB.y + 0.5, tp * 0.52);
  fillPolygon(ctx, [col.b0, col.b1, col.t1, col.t0], tone(mixHex(THERMAL.ruin, THERMAL.ruinLight, 0.35), 0.06));
  fillPolygon(ctx, [col.b1, col.b2, col.t2, col.t1], mixHex(THERMAL.concreteDark, THERMAL.concrete, 0.45));
  fillPolygon(
    ctx,
    [col.t0, col.t1, { x: col.t1.x - tp * 0.08, y: col.t1.y - tp * 0.07 }, { x: col.t0.x + tp * 0.06, y: col.t0.y - tp * 0.04 }],
    mixHex(THERMAL.padMark, THERMAL.coolWhite, 0.24),
  );
  strokeSegment(ctx, col.t0.x, col.t0.y, col.t1.x, col.t1.y, rgba(THERMAL.coolGray, 0.58), Math.max(1.3, tp * 0.04));
  strokePolyline(
    ctx,
    [col.t0, { x: col.t0.x - tp * 0.1, y: col.t0.y - tp * 0.28 }, { x: col.t0.x + tp * 0.04, y: col.t0.y - tp * 0.42 }],
    rgba(THERMAL.steelLight, 0.78),
    Math.max(1.2, tp * 0.03),
  );
  // Fallen slab chunk at the base right.
  const fs0 = proj.project(HERO_SLAB.x + 0.36, HERO_SLAB.y + 0.44, 0);
  const fs1 = proj.project(HERO_SLAB.x + 1.02, HERO_SLAB.y + 0.36, 0);
  fillPolygon(
    ctx,
    [
      { x: fs0.x, y: fs0.y + tp * 0.02 },
      { x: fs1.x, y: fs1.y + tp * 0.03 },
      { x: fs1.x + tp * 0.06, y: fs1.y - tp * 0.15 },
      { x: fs0.x + tp * 0.04, y: fs0.y - tp * 0.12 },
    ],
    mixHex(THERMAL.ruin, THERMAL.concrete, 0.55),
  );
  fillPolygon(
    ctx,
    [
      { x: fs0.x, y: fs0.y + tp * 0.02 },
      { x: fs1.x, y: fs1.y + tp * 0.03 },
      { x: fs1.x, y: fs1.y + tp * 0.11 },
      { x: fs0.x, y: fs0.y + tp * 0.1 },
    ],
    tone(THERMAL.ruinDark, 0.05, 0.1),
  );
  strokeSegment(ctx, fs0.x + tp * 0.04, fs0.y - tp * 0.12, fs1.x + tp * 0.06, fs1.y - tp * 0.15, rgba(THERMAL.coolGray, 0.6), Math.max(1.3, tp * 0.04));
  // Rubble skirt.
  const stones: ReadonlyArray<readonly [number, number, number]> = [
    [-0.7, 0.72, 0.2],
    [0.05, 0.86, 0.17],
    [0.72, 0.78, 0.2],
    [-0.25, 0.98, 0.13],
    [1.18, 0.42, 0.16],
  ];
  for (const st of stones) {
    drawStone(ctx, proj, tp, HERO_SLAB.x + st[0], HERO_SLAB.y + st[1] - 0.12, st[2] * 1.5, 0.08 + rng() * 0.06, 0.04, rng, 1);
  }
  // Smoldering ember pit at the base right (source of the tallest hero plume).
  const em = proj.project(HERO_SLAB.x + 0.68, HERO_SLAB.y + 0.06, 0);
  softBlob(ctx, em.x, em.y, tp * 1.0, tp * 0.56, 0, [
    [0, rgba(THERMAL.crimson, 0.58)],
    [0.3, rgba(THERMAL.crimsonDim, 0.58)],
    [0.36, rgba(mixHex(THERMAL.asphaltSpec, THERMAL.concreteEdge, 0.35), 0.38)],
    [0.72, rgba(THERMAL.asphaltSpec, 0.12)],
    [1, rgba(THERMAL.asphaltSpec, 0)],
  ]);
  for (let k = 0; k < 7; k += 1) {
    const ex = em.x + (rng() - 0.5) * tp * 0.6;
    const ey = em.y + (rng() - 0.5) * tp * 0.26;
    fillCircle(ctx, ex, ey, Math.max(1.8, tp * 0.032), rgba(rng() < 0.5 ? THERMAL.crimsonBright : THERMAL.crimson, 0.86));
    fillEllipse(ctx, ex, ey, Math.max(5.2, tp * 0.145), Math.max(2.8, tp * 0.07), 0, rgba(THERMAL.crimsonDim, 0.48));
  }
}

/** Hero collapsed wall + rebar tangle + jutting floor slab on the far-left foreground. */
function drawHeroWallTangle(ctx: CanvasRenderingContext2D, proj: Projection, tp: number): void {
  const rng = makeRng(TERRAIN_SEED ^ 0x7a11e5);
  const C = proj.project(HERO_WALL.x, HERO_WALL.y, 0);
  if (!onScreen(C, proj, tp * 3)) return;

  softBlob(ctx, C.x + tp * 0.04, C.y + tp * 0.12, tp * 1.3, tp * 0.66, 0, [
    [0, rgba(THERMAL.ink, 0.72)],
    [0.55, rgba(THERMAL.ink, 0.32)],
    [1, rgba(THERMAL.ink, 0)],
  ]);
  fillEllipse(ctx, C.x, C.y + tp * 0.1, tp * 0.92, tp * 0.42, 0, rgba(THERMAL.ink, 0.35));

  // Leaning broken wall: base runs mostly along -y so it angles up-right in quarter view.
  const wA = proj.project(HERO_WALL.x - 0.15, HERO_WALL.y + 1.05, 0);
  const wB = proj.project(HERO_WALL.x + 0.22, HERO_WALL.y - 0.95, 0);
  const teeth = 7;
  const prof = [0.96, 0.88, 0.98, 0.58, 0.7, 0.4, 0.3];
  const H = tp * 1.36;
  const lean = tp * 0.2;
  const top: ScreenPoint[] = [];
  for (let i = 0; i < teeth; i += 1) {
    const t = i / (teeth - 1);
    const k = prof[i] * (0.88 + rng() * 0.16);
    top.push({
      x: lerp(wA.x, wB.x, t) + lean * (1 - t) * 0.8,
      y: lerp(wA.y, wB.y, t) - H * k,
    });
  }
  const thick = tp * 0.13;
  const backPts = top.map((p) => ({ x: p.x + thick, y: p.y + thick * 0.28 }));
  fillPolygon(
    ctx,
    [
      { x: wA.x + thick, y: wA.y + thick * 0.35 },
      { x: wB.x + thick, y: wB.y + thick * 0.35 },
      ...backPts.slice().reverse(),
    ],
    tone(THERMAL.ruinDark, 0.05, 0.08),
  );
  fillPolygon(
    ctx,
    [
      { x: wA.x, y: wA.y + tp * 0.02 },
      { x: wB.x, y: wB.y + tp * 0.02 },
      ...top.slice().reverse(),
    ],
    mixHex(THERMAL.padMark, THERMAL.coolWhite, 0.22),
  );
  // Lighter top facets on the taller teeth.
  for (let i = 0; i < teeth - 1; i += 1) {
    if (prof[i] > 0.6 && prof[i + 1] > 0.6) {
      fillPolygon(ctx, [top[i], top[i + 1], backPts[i + 1], backPts[i]], mixHex(THERMAL.padMark, THERMAL.coolWhite, 0.46));
    }
  }
  // Dark interior/window void.
  fillPolygon(
    ctx,
    [
      { x: lerp(wA.x, wB.x, 0.32) + tp * 0.05, y: lerp(wA.y, wB.y, 0.32) - H * 0.24 },
      { x: lerp(wA.x, wB.x, 0.55) + tp * 0.05, y: lerp(wA.y, wB.y, 0.55) - H * 0.2 },
      { x: lerp(wA.x, wB.x, 0.52) + tp * 0.05, y: lerp(wA.y, wB.y, 0.52) - H * 0.58 },
      { x: lerp(wA.x, wB.x, 0.36) + tp * 0.05, y: lerp(wA.y, wB.y, 0.36) - H * 0.62 },
    ],
    rgba(THERMAL.ink, 0.68),
  );
  // Rebar tangle on the collapsed shoulder: clustered bent rods + hooks with muted glints.
  const rods: ReadonlyArray<readonly [number, number, number, number, number]> = [
    [2, 0.34, 0.26, 0.12, 0.5],
    [2, 0.58, 0.44, 0.28, 0.66],
    [3, 0.3, 0.46, 0.06, 0.72],
    [3, 0.52, 0.22, 0.26, 0.36],
    [4, 0.36, 0.34, 0.1, 0.58],
    [4, 0.62, 0.48, 0.3, 0.6],
  ];
  for (const b of rods) {
    const rb = top[b[0]];
    const mid = { x: rb.x + tp * b[1], y: rb.y - tp * b[2] };
    const tip = { x: rb.x + tp * b[3], y: rb.y - tp * b[4] };
    strokePolyline(ctx, [rb, mid, tip], rgba(THERMAL.steelDark, 0.96), Math.max(2.2, tp * 0.056));
    strokePolyline(ctx, [rb, mid, tip], rgba(THERMAL.steelLight, 0.86), Math.max(1.1, tp * 0.026));
    fillCircle(ctx, tip.x, tip.y, Math.max(1, tp * 0.02), rgba(THERMAL.coolWhite, 0.56));
  }
  // Muted broken rim light along the top teeth.
  const rimCol = rgba(THERMAL.coolGray, 0.64);
  const rimW = Math.max(1.5, tp * 0.05);
  for (let i = 1; i < teeth - 1; i += 1) {
    if (i === 3 || i === 5) continue;
    strokeSegment(ctx, top[i].x, top[i].y, top[i + 1].x, top[i + 1].y, rimCol, rimW);
  }
  // Jutting floor slab shard from the base toward the viewer.
  const sh0 = proj.project(HERO_WALL.x + 0.16, HERO_WALL.y + 0.2, 0);
  const sh1 = proj.project(HERO_WALL.x + 0.92, HERO_WALL.y + 0.62, 0);
  fillPolygon(
    ctx,
    [
      { x: sh0.x, y: sh0.y + tp * 0.08 },
      { x: sh1.x, y: sh1.y + tp * 0.08 },
      { x: sh1.x + tp * 0.05, y: sh1.y - tp * 0.1 },
      { x: sh0.x + tp * 0.02, y: sh0.y - tp * 0.08 },
    ],
    mixHex(THERMAL.ruin, THERMAL.concrete, 0.55),
  );
  strokePolyline(
    ctx,
    [
      { x: sh1.x + tp * 0.05, y: sh1.y - tp * 0.1 },
      { x: sh1.x + tp * 0.18, y: sh1.y - tp * 0.22 },
      { x: sh1.x + tp * 0.3, y: sh1.y - tp * 0.16 },
    ],
    rgba(THERMAL.steelLight, 0.82),
    Math.max(1.2, tp * 0.03),
  );
  strokeSegment(ctx, sh0.x + tp * 0.02, sh0.y - tp * 0.08, sh1.x + tp * 0.05, sh1.y - tp * 0.1, rgba(THERMAL.coolGray, 0.58), Math.max(1.3, tp * 0.04));
  // Rubble around the base.
  const stones: ReadonlyArray<readonly [number, number, number]> = [
    [-0.55, 0.7, 0.18],
    [0.4, 0.86, 0.16],
    [1.05, 0.46, 0.15],
    [-0.55, 0.34, 0.13],
  ];
  for (const st of stones) {
    drawStone(ctx, proj, tp, HERO_WALL.x + st[0], HERO_WALL.y + st[1], st[2] * 1.45, 0.07 + rng() * 0.06, 0.05, rng, 1);
  }
  // Burning embers at the wall foot (feeds the far-left smoke column).
  const em = proj.project(HERO_WALL.x + 0.5, HERO_WALL.y + 0.26, 0);
  softBlob(ctx, em.x, em.y, tp * 0.96, tp * 0.54, 0.3, [
    [0, rgba(THERMAL.crimson, 0.58)],
    [0.3, rgba(THERMAL.crimsonDim, 0.58)],
    [0.4, rgba(mixHex(THERMAL.asphaltSpec, THERMAL.concreteEdge, 0.35), 0.38)],
    [0.75, rgba(THERMAL.asphaltSpec, 0.12)],
    [1, rgba(THERMAL.asphaltSpec, 0)],
  ]);
  for (let k = 0; k < 7; k += 1) {
    const ex = em.x + (rng() - 0.5) * tp * 0.58;
    const ey = em.y + (rng() - 0.5) * tp * 0.24;
    fillCircle(ctx, ex, ey, Math.max(1.8, tp * 0.032), rgba(rng() < 0.5 ? THERMAL.crimsonBright : THERMAL.crimson, 0.86));
    fillEllipse(ctx, ex, ey, Math.max(5.2, tp * 0.14), Math.max(2.8, tp * 0.068), 0, rgba(THERMAL.crimsonDim, 0.48));
  }
}

/** Hero wrecked van hulk: boxy body, crushed cabin, roof ribs, broken glass, wheels, rim light. */
function drawHeroWreck(ctx: CanvasRenderingContext2D, proj: Projection, tp: number): void {
  const rng = makeRng(TERRAIN_SEED ^ 0x77ec4b);
  const C = proj.project(HERO_WRECK.x, HERO_WRECK.y, 0);
  if (!onScreen(C, proj, tp * 3)) return;
  const len = 2.0;
  const wid = 0.95;
  const x0 = HERO_WRECK.x - len * 0.5;
  const x1 = HERO_WRECK.x + len * 0.5;
  const y0 = HERO_WRECK.y - wid * 0.5;
  const y1 = HERO_WRECK.y + wid * 0.5;

  // Contact shadow + scorched oil stain.
  softBlob(ctx, C.x, C.y + tp * 0.12, tp * 1.35, tp * 0.66, 0, [
    [0, rgba(THERMAL.ink, 0.74)],
    [0.55, rgba(THERMAL.ink, 0.34)],
    [1, rgba(THERMAL.ink, 0)],
  ]);
  fillEllipse(ctx, C.x, C.y + tp * 0.08, tp * 1.02, tp * 0.4, -0.14, rgba(THERMAL.ink, 0.42));

  const hBody = tp * 0.46;
  const hCab = tp * 0.3;

  // Main body prism: dark hull faces, readable warm-gray top deck, broken rim highlights.
  const body = boxPts(proj, x0, y0, x1, y1, hBody);
  fillPolygon(ctx, [body.b0, body.b1, body.t1, body.t0], mixHex(THERMAL.steelDark, THERMAL.ruin, 0.48));
  fillPolygon(ctx, [body.b1, body.b2, body.t2, body.t1], mixHex(THERMAL.steelDark, THERMAL.steel, 0.55));
  fillPolygon(ctx, [body.t0, body.t1, body.t2, body.t3], mixHex(THERMAL.steel, THERMAL.concrete, 0.42));
  strokeSegment(ctx, body.t3.x + tp * 0.03, body.t3.y + tp * 0.01, body.t0.x + tp * 0.3, body.t0.y + tp * 0.01, rgba(THERMAL.steelHi, 0.64), Math.max(1.6, tp * 0.05));
  strokeSegment(ctx, body.t1.x - tp * 0.04, body.t1.y - tp * 0.01, body.t1.x - tp * 0.34, body.t1.y - tp * 0.01, rgba(THERMAL.steelHi, 0.52), Math.max(1.4, tp * 0.045));
  strokeSegment(ctx, body.t0.x + tp * 0.05, body.t0.y + tp * 0.14, body.t1.x - tp * 0.05, body.t1.y + tp * 0.14, rgba(THERMAL.ink, 0.46), Math.max(1.4, tp * 0.04));
  fillEllipse(ctx, lerp(body.t0.x, body.t1.x, 0.3), lerp(body.t0.y, body.t1.y, 0.3) + tp * 0.29, tp * 0.17, tp * 0.09, -0.3, rgba(THERMAL.ink, 0.4));

  // Cabin greenhouse: crushed roof sagging toward the front-right.
  const cx0 = x0 + len * 0.14;
  const cx1 = x0 + len * 0.66;
  const cy0 = y0 + wid * 0.12;
  const cy1 = y1 - wid * 0.12;
  const cab = boxPts(proj, cx0, cy0, cx1, cy1, hCab, hBody);
  const sag = tp * 0.14;
  const cabT1 = { x: cab.t1.x, y: cab.t1.y + sag };
  const roof: ScreenPoint[] = [cab.t0, cabT1, { x: cab.t2.x, y: cab.t2.y - tp * 0.02 }, cab.t3];
  fillPolygon(ctx, [cab.b0, cab.b1, cabT1, cab.t0], mixHex(THERMAL.steelDark, THERMAL.ruin, 0.42));
  fillPolygon(ctx, [cab.b1, cab.b2, cab.t2, cabT1], mixHex(THERMAL.steelDark, THERMAL.steel, 0.48));
  fillPolygon(ctx, roof, mixHex(THERMAL.padMark, THERMAL.coolWhite, 0.28));
  strokePolyline(
    ctx,
    [cab.t3, cab.t0, { x: lerp(cab.t0.x, cabT1.x, 0.62), y: lerp(cab.t0.y, cabT1.y, 0.62) }],
    rgba(THERMAL.steelHi, 0.62),
    Math.max(1.6, tp * 0.05),
  );
  // Roof hole (open cabin).
  fillPolygon(
    ctx,
    [
      { x: lerp(cab.t0.x, cabT1.x, 0.24), y: lerp(cab.t0.y, cabT1.y, 0.24) - tp * 0.01 },
      { x: lerp(cab.t0.x, cabT1.x, 0.78), y: lerp(cab.t0.y, cabT1.y, 0.78) - tp * 0.01 },
      { x: lerp(cab.t3.x, cab.t2.x, 0.72), y: lerp(cab.t3.y, roof[2].y, 0.72) + tp * 0.03 },
      { x: lerp(cab.t3.x, cab.t2.x, 0.3), y: lerp(cab.t3.y, roof[2].y, 0.3) + tp * 0.03 },
    ],
    rgba(THERMAL.ink, 0.84),
  );
  // Exposed bent roof ribs sticking up from the crushed cabin.
  const ribAnchor = { x: lerp(cab.t0.x, cabT1.x, 0.62), y: lerp(cab.t0.y, cabT1.y, 0.62) };
  const ribs: ReadonlyArray<readonly [number, number, number, number]> = [
    [0.26, 0.2, 0.44, 0.38],
    [0.52, 0.12, 0.66, 0.52],
    [0.76, 0.26, 0.56, 0.32],
  ];
  for (const r of ribs) {
    const rb = { x: lerp(ribAnchor.x, cab.t2.x, r[0]), y: lerp(ribAnchor.y, cab.t2.y, r[0]) };
    const mid = { x: rb.x + tp * r[1] * 0.45 + tp * 0.04, y: rb.y - tp * r[3] * 0.55 };
    const tip = { x: rb.x + tp * r[2], y: rb.y - tp * r[3] * 1.15 };
    strokePolyline(ctx, [rb, mid, tip], rgba(THERMAL.steelDark, 0.96), Math.max(2.2, tp * 0.062));
    strokePolyline(ctx, [rb, mid, tip], rgba(THERMAL.steelLight, 0.86), Math.max(1.1, tp * 0.03));
  }

  // Wheels overlapping the visible lower-left flank (dark wheel wells + tyre + rim + hub; rear flattened).
  const wheelT = [0.2, 0.78];
  for (let wi = 0; wi < 2; wi += 1) {
    const flat = wi === 1;
    const wp = proj.project(lerp(x0, x1, wheelT[wi]), y0 - 0.03, tp * (flat ? 0.11 : 0.135));
    fillEllipse(ctx, wp.x, wp.y - tp * 0.02, tp * 0.215, tp * 0.165, 0, rgba(THERMAL.ink, 0.78));
    fillEllipse(ctx, wp.x, wp.y, tp * 0.17, tp * 0.135, 0, rgba(THERMAL.ink, 0.98));
    fillEllipse(ctx, wp.x, wp.y - tp * 0.004, tp * 0.1, tp * 0.078, 0, tone(THERMAL.steelDark, 0.03, 0.06));
    ctx.beginPath();
    ctx.ellipse(wp.x, wp.y, tp * 0.142, tp * 0.108, 0, 0, TAU);
    ctx.strokeStyle = rgba(THERMAL.steelMid, 0.7);
    ctx.lineWidth = Math.max(1.3, tp * 0.036);
    ctx.stroke();
    fillCircle(ctx, wp.x, wp.y, Math.max(1.3, tp * 0.034), rgba(THERMAL.steelLight, 0.62));
    if (!flat) {
      strokeSegment(ctx, wp.x - tp * 0.11, wp.y - tp * 0.11, wp.x + tp * 0.08, wp.y - tp * 0.12, rgba(THERMAL.coolGray, 0.42), Math.max(1, tp * 0.025));
    }
  }

  // Broken side window on the lower-left flank (dark jagged opening + pale shard).
  const winA = { x: lerp(cab.b0.x, cab.b1.x, 0.2), y: lerp(cab.b0.y, cab.b1.y, 0.2) - hCab * 0.08 };
  const winB = { x: lerp(cab.b0.x, cab.b1.x, 0.82), y: lerp(cab.b0.y, cab.b1.y, 0.82) - hCab * 0.08 };
  fillPolygon(
    ctx,
    [
      winA,
      winB,
      { x: winB.x - tp * 0.02, y: winB.y - hCab * 0.72 },
      { x: lerp(winA.x, winB.x, 0.56), y: lerp(winA.y, winB.y, 0.56) - hCab * 0.84 },
      { x: winA.x + tp * 0.02, y: winA.y - hCab * 0.62 },
    ],
    rgba(THERMAL.ink, 0.9),
  );
  strokePolyline(
    ctx,
    [winA, { x: lerp(winA.x, winB.x, 0.4), y: lerp(winA.y, winB.y, 0.4) - hCab * 0.7 }],
    rgba(THERMAL.coolGray, 0.46),
    Math.max(1, tp * 0.026),
  );
  // Front windshield cavity on the +x cab face + glass glint tooth.
  const wsA = { x: lerp(cab.b1.x, cab.b2.x, 0.14), y: lerp(cab.b1.y, cab.b2.y, 0.14) };
  const wsB = { x: lerp(cab.b1.x, cab.b2.x, 0.86), y: lerp(cab.b1.y, cab.b2.y, 0.86) };
  fillPolygon(
    ctx,
    [
      { x: wsA.x, y: wsA.y - hCab * 0.12 },
      { x: wsB.x, y: wsB.y - hCab * 0.12 },
      { x: lerp(wsA.x, wsB.x, 0.68), y: lerp(wsA.y, wsB.y, 0.68) - hCab * 0.72 },
      { x: lerp(wsA.x, wsB.x, 0.22), y: lerp(wsA.y, wsB.y, 0.22) - hCab * 0.66 },
    ],
    rgba(THERMAL.ink, 0.88),
  );
  fillPolygon(
    ctx,
    [
      { x: lerp(wsA.x, wsB.x, 0.22), y: lerp(wsA.y, wsB.y, 0.22) - hCab * 0.66 },
      { x: lerp(wsA.x, wsB.x, 0.34), y: lerp(wsA.y, wsB.y, 0.34) - hCab * 0.36 },
      { x: lerp(wsA.x, wsB.x, 0.28), y: lerp(wsA.y, wsB.y, 0.28) - hCab * 0.64 },
    ],
    rgba(THERMAL.coolGray, 0.42),
  );

  // Bent hood shard + exposed front pipe & bumper.
  const hoodA = { x: body.t1.x, y: body.t1.y };
  fillPolygon(
    ctx,
    [hoodA, { x: hoodA.x + tp * 0.22, y: hoodA.y - tp * 0.15 }, { x: hoodA.x + tp * 0.02, y: hoodA.y - tp * 0.05 }],
    mixHex(THERMAL.steel, THERMAL.concreteLight, 0.42),
  );
  strokeSegment(ctx, hoodA.x, hoodA.y, hoodA.x + tp * 0.22, hoodA.y - tp * 0.15, rgba(THERMAL.steelHi, 0.6), Math.max(1.4, tp * 0.04));
  strokeSegment(ctx, body.b1.x - tp * 0.16, body.b1.y + tp * 0.04, body.b1.x + tp * 0.2, body.b1.y + tp * 0.16, rgba(THERMAL.steelMid, 0.8), Math.max(2, tp * 0.05));
  strokeSegment(ctx, body.b1.x - tp * 0.08, body.b1.y + tp * 0.08, body.b1.x - tp * 0.02, body.b1.y - tp * 0.22, rgba(THERMAL.steelDark, 0.92), Math.max(2, tp * 0.055));
  strokeSegment(ctx, body.b1.x - tp * 0.09, body.b1.y + tp * 0.06, body.b1.x - tp * 0.03, body.b1.y - tp * 0.22, rgba(THERMAL.steelLight, 0.62), Math.max(1, tp * 0.024));

  // Ground debris: detached panel + stones.
  const pan = proj.project(HERO_WRECK.x - 0.85, HERO_WRECK.y + 0.62, 0);
  fillPolygon(
    ctx,
    [
      { x: pan.x - tp * 0.26, y: pan.y + tp * 0.02 },
      { x: pan.x + tp * 0.2, y: pan.y + tp * 0.1 },
      { x: pan.x + tp * 0.27, y: pan.y - tp * 0.08 },
      { x: pan.x - tp * 0.18, y: pan.y - tp * 0.12 },
    ],
    tone(mixHex(THERMAL.steel, THERMAL.concrete, 0.4), 0.1),
  );
  strokeSegment(ctx, pan.x - tp * 0.18, pan.y - tp * 0.12, pan.x + tp * 0.27, pan.y - tp * 0.08, rgba(THERMAL.steelHi, 0.5), Math.max(1.2, tp * 0.034));
  drawStone(ctx, proj, tp, HERO_WRECK.x - 0.55, HERO_WRECK.y + 0.72, 0.16, 0.07, 0.08, rng);
  drawStone(ctx, proj, tp, HERO_WRECK.x + 0.95, HERO_WRECK.y + 0.42, 0.14, 0.06, 0.08, rng);

  // Smoldering engine bay with embers + a short curling wisp.
  const eng = proj.project(x1 - 0.28, HERO_WRECK.y + 0.12, 0);
  softBlob(ctx, eng.x, eng.y, tp * 0.98, tp * 0.55, 0, [
    [0, rgba(THERMAL.crimson, 0.6)],
    [0.3, rgba(THERMAL.crimsonDim, 0.6)],
    [0.38, rgba(mixHex(THERMAL.asphaltSpec, THERMAL.concreteEdge, 0.35), 0.38)],
    [0.74, rgba(THERMAL.asphaltSpec, 0.12)],
    [1, rgba(THERMAL.asphaltSpec, 0)],
  ]);
  for (let k = 0; k < 8; k += 1) {
    const ex = eng.x + (rng() - 0.5) * tp * 0.62;
    const ey = eng.y + (rng() - 0.5) * tp * 0.28;
    fillCircle(ctx, ex, ey, Math.max(1.8, tp * 0.032), rgba(rng() < 0.5 ? THERMAL.crimsonBright : THERMAL.crimson, 0.88));
    fillEllipse(ctx, ex, ey, Math.max(5.2, tp * 0.145), Math.max(2.8, tp * 0.07), 0, rgba(THERMAL.crimsonDim, 0.5));
  }
  drawWispyPlume(ctx, eng.x, eng.y - tp * 0.26, tp, 0.78, 1.28, 1.5, 2.4, 0.31, 7, 0.78, 0.28);
}

/** Draw all hero landmark silhouettes in sensible back-to-front order. */
function drawHeroLandmarks(ctx: CanvasRenderingContext2D, proj: Projection, tp: number): void {
  drawHeroSlabRuin(ctx, proj, tp);
  drawHeroCorpsePile(ctx, proj, tp, HERO_PILE_B, 1.55, TERRAIN_SEED ^ 0x9e3b11);
  drawHeroWallTangle(ctx, proj, tp);
  drawHeroCorpsePile(ctx, proj, tp, HERO_PILE_A, 1.75, TERRAIN_SEED ^ 0x9e3b22);
  drawHeroCorpsePile(ctx, proj, tp, HERO_PILE_C, 1.6, TERRAIN_SEED ^ 0x9e3b33);
  drawHeroWreck(ctx, proj, tp);
}

/** Prominent scorch fans + ember-cracked ground scars around the hero landmarks. */
function drawLandmarkScorch(ctx: CanvasRenderingContext2D, proj: Projection, tp: number): void {
  const rng = makeRng(TERRAIN_SEED ^ 0x5c02c4);
  // Slab ruin (upper backdrop): wide charred fan + glowing cracks.
  drawScorchFan(ctx, proj, tp, HERO_SLAB.x + 0.2, HERO_SLAB.y - 0.32, Math.PI * 0.5 + 0.5, 1.45, 2.0, rng, 1.0);
  drawEmberCrack(ctx, proj, tp, HERO_SLAB.x + 0.4, HERO_SLAB.y - 0.28, 1.9, 1.1, rng, 1.0);
  drawEmberCrack(ctx, proj, tp, HERO_SLAB.x - 0.32, HERO_SLAB.y - 0.1, 0.4, 0.9, rng, 0.9);
  // Far-left collapsed wall: scorch fan + fissures.
  drawScorchFan(ctx, proj, tp, HERO_WALL.x + 0.3, HERO_WALL.y - 0.05, 0.15, 1.5, 2.2, rng, 1.0);
  drawEmberCrack(ctx, proj, tp, HERO_WALL.x + 0.34, HERO_WALL.y + 0.04, -0.35, 0.95, rng, 0.95);
  drawEmberCrack(ctx, proj, tp, HERO_WALL.x - 0.18, HERO_WALL.y - 0.52, 0.9, 0.82, rng, 0.85);
  // Wreck hulk: oil scorch + ember cracks around the engine end.
  drawScorchFan(ctx, proj, tp, HERO_WRECK.x - 0.2, HERO_WRECK.y + 0.56, 0.35, 1.35, 1.7, rng, 0.95);
  drawEmberCrack(ctx, proj, tp, HERO_WRECK.x + 0.6, HERO_WRECK.y + 0.34, 0.75, 0.9, rng, 0.9);
  drawEmberCrack(ctx, proj, tp, HERO_WRECK.x - 0.62, HERO_WRECK.y + 0.54, 2.5, 0.78, rng, 0.82);
  // Lower-left corpse pile A: charred drag scar.
  drawScorchFan(ctx, proj, tp, HERO_PILE_A.x + 0.52, HERO_PILE_A.y + 0.1, 0.1, 1.15, 1.5, rng, 0.8);
  // Right-side vent (source of the third major column).
  drawScorchFan(ctx, proj, tp, GRID_W + 1.05, GRID_H + 0.84, 0.4, 1.35, 2.0, rng, 0.95);
  drawEmberCrack(ctx, proj, tp, GRID_W + 1.0, GRID_H + 0.8, 1.3, 0.9, rng, 0.9);
}

function drawWastelandSurround(
  ctx: CanvasRenderingContext2D,
  proj: Projection,
  viewW: number,
  viewH: number,
  tp: number,
): void {
  const rng = makeRng(TERRAIN_SEED ^ 0x0c1a77);

  // Organic ground clearing under/around the board, fading into smoky haze (no neat rectangle).
  const outer = organicBoardPoly(proj, 3.2, 1.2, rng);
  fillPolygon(ctx, outer, rgba(mixHex(THERMAL.bgMid, THERMAL.asphaltDeep, 0.55), 0.9));
  const mid = organicBoardPoly(proj, 1.5, 0.58, rng);
  fillPolygon(ctx, mid, mixHex(THERMAL.asphaltDeep, THERMAL.bgNear, 0.25));
  const clearing = organicBoardPoly(proj, 0.42, 0.2, rng);
  fillPolygon(ctx, clearing, mixHex(THERMAL.asphaltDeep, THERMAL.bgFar, 0.12));

  // Soft soot blooms and ash drifts across the surrounding earth.
  const bc = proj.project(GRID_W * 0.5, GRID_H * 0.5, 0);
  const smogCol = mixHex(THERMAL.bgMid, THERMAL.coolGray, 0.5);
  for (let i = 0; i < 24; i += 1) {
    const ang = rng() * TAU;
    const rad = (0.7 + rng() * 1.55) * Math.max(GRID_W, GRID_H) * 0.46;
    const px = bc.x + Math.cos(ang) * rad * tp;
    const py = bc.y + Math.sin(ang) * rad * tp * 0.55;
    if (px < -tp * 2 || px > viewW + tp * 2 || py < -tp * 2 || py > viewH + tp * 2) continue;
    const r = tp * (0.75 + rng() * 1.6);
    if (i % 2 === 0) {
      // warm-gray smoke/ash drift lifts the dark ground
      softBlob(ctx, px, py, r, r * 0.56, 0, [
        [0, rgba(smogCol, 0.2)],
        [0.55, rgba(smogCol, 0.09)],
        [1, rgba(smogCol, 0)],
      ]);
    } else {
      softBlob(ctx, px, py, r * 1.2, r * 0.62, 0, [
        [0, rgba(THERMAL.ink, 0.42)],
        [0.6, rgba(THERMAL.ink, 0.18)],
        [1, rgba(THERMAL.ink, 0)],
      ]);
    }
  }

  // Broad low fog banks drifting around the clearing perimeter (concept warm mid-gray smoke).
  for (let i = 0; i < 9; i += 1) {
    const ang = i * 0.7 + rng() * 0.4;
    const rad = (1.0 + rng() * 0.55) * Math.max(GRID_W, GRID_H) * 0.42;
    const px = bc.x + Math.cos(ang) * rad * tp * 1.05;
    const py = bc.y + Math.sin(ang) * rad * tp * 0.6;
    if (px < -tp * 3 || px > viewW + tp * 3 || py < -tp * 3 || py > viewH + tp * 3) continue;
    const rx = tp * (1.8 + rng() * 1.5);
    const peak = 0.15 + rng() * 0.07;
    softBlob(ctx, px, py, rx, rx * (0.32 + rng() * 0.14), (rng() - 0.5) * 0.3, [
      [0, rgba(smogCol, peak)],
      [0.55, rgba(smogCol, peak * 0.52)],
      [1, rgba(smogCol, 0)],
    ]);
  }

  // Scattered wasteland clutter outside the board (kept clear of hero landmarks).
  const inBoard = (gx: number, gy: number, margin: number): boolean =>
    gx > -margin && gx < GRID_W + margin && gy > -margin && gy < GRID_H + margin;
  const heroZones: ReadonlyArray<readonly [number, number, number]> = [
    [HERO_SLAB.x, HERO_SLAB.y, 2.0],
    [HERO_WALL.x, HERO_WALL.y, 2.0],
    [HERO_WRECK.x, HERO_WRECK.y, 2.2],
    [HERO_PILE_A.x, HERO_PILE_A.y, 1.7],
    [HERO_PILE_B.x, HERO_PILE_B.y, 1.6],
    [HERO_PILE_C.x, HERO_PILE_C.y, 1.7],
    [3.2, -1.9, 1.3],
    [2.1, 11.4, 1.3],
    [-1.0, 6.3, 1.3],
    [-0.9, 9.6, 1.2],
    [GRID_W + 1.05, GRID_H + 0.8, 1.4],
  ];
  const nearHero = (gx: number, gy: number): boolean => {
    for (const z of heroZones) {
      if (Math.hypot(gx - z[0], gy - z[1]) < z[2]) return true;
    }
    return false;
  };
  let placed = 0;
  let tries = 0;
  while (placed < 26 && tries < 260) {
    tries += 1;
    const gx = -3.0 + rng() * (GRID_W + 6.0);
    const gy = -2.2 + rng() * (GRID_H + 4.4);
    if (inBoard(gx, gy, 0.95) || nearHero(gx, gy)) continue;
    const p = proj.project(gx, gy, 0);
    if (!onScreen(p, proj, tp * 2)) continue;
    placed += 1;
    const roll = rng();
    if (roll < 0.26) {
      drawBrokenWall(ctx, proj, tp, gx, gy, 0.5 + rng() * 0.55, 0.32 + rng() * 0.35, 0.42, rng);
    } else if (roll < 0.48) {
      drawWreckShape(ctx, proj, tp, gx, gy, rng() < 0.5, 0.72 + rng() * 0.2, 0.38, 0.38, rng);
    } else if (roll < 0.72) {
      drawRubbleMound(ctx, proj, tp, gx, gy, 0.3 + rng() * 0.24, 0.16 + rng() * 0.12, 0.42, rng);
    } else if (roll < 0.86) {
      drawCorpseHeap(ctx, proj, tp, gx, gy, 0.8 + rng() * 0.35, 0.4, rng);
    } else {
      // leaning broken slab / half-buried girder cluster
      for (let k = 0; k < 4; k += 1) {
        const ox = gx + (rng() - 0.5) * 0.5;
        const oy = gy + (rng() - 0.5) * 0.4;
        drawStone(ctx, proj, tp, ox, oy, 0.2 + rng() * 0.25, 0.08 + rng() * 0.12, 0.36, rng);
      }
      drawBrokenWall(ctx, proj, tp, gx, gy, 0.42, 0.22 + rng() * 0.16, 0.5, rng);
    }
  }

  // Loose gravel / rebar flecks on the surrounding ground (tiny diamonds, no fillRect).
  for (let i = 0; i < 110; i += 1) {
    const gx = -3.0 + rng() * (GRID_W + 6.0);
    const gy = -2.2 + rng() * (GRID_H + 4.4);
    if (inBoard(gx, gy, 0.75) || nearHero(gx, gy)) continue;
    const p = proj.project(gx, gy, 0);
    if (!onScreen(p, proj, 0)) continue;
    const r = Math.max(0.9, tp * (0.015 + rng() * 0.026));
    fillPolygon(
      ctx,
      [
        { x: p.x - r, y: p.y },
        { x: p.x + r * 0.2, y: p.y - r * 0.62 },
        { x: p.x + r, y: p.y + r * 0.1 },
        { x: p.x - r * 0.1, y: p.y + r * 0.68 },
      ],
      rgba(THERMAL.rubble, 0.42),
    );
  }
}

/* ------------------------------------------------------------------ */
/* Board ground: organic cell masses, scorch blooms, tar, cracks        */
/* ------------------------------------------------------------------ */

function drawBoardGround(ctx: CanvasRenderingContext2D, proj: Projection, tp: number): void {
  const rngEdge = makeRng(TERRAIN_SEED ^ 9401);
  // Dark feathered soot collar + opaque organic board earth (no crisp rectangle).
  fillPolygon(ctx, organicBoardPoly(proj, 0.55, 0.22, rngEdge), rgba(THERMAL.ink, 0.62));
  fillPolygon(ctx, organicBoardPoly(proj, 0.16, 0.12, rngEdge), THERMAL.asphaltDeep);

  // Per-cell organic base fills (slightly overgrown octagonal shapes dissolve grid seams).
  for (let y = 0; y < GRID_H; y += 1) {
    for (let x = 0; x < GRID_W; x += 1) {
      const kind = getTileKind(x, y);
      const r = makeRng(cellSeed(x, y, 3));
      const t = hash01(x, y, 1);
      let fill: string;
      let grow = 0.055;
      let jitter = 0.05;
      if (kind === 'road') {
        // Scorched, cracked pathway: slightly lighter worn asphalt than the surroundings.
        fill = mixHex(THERMAL.asphaltDeep, THERMAL.asphaltLight, 0.42 + t * 0.46);
      } else if (kind === 'protected') {
        // Blast apron: dark soot-covered concrete.
        fill = mixHex(THERMAL.protectedDark, THERMAL.asphaltDeep, 0.55 + t * 0.2);
        grow = 0.05;
      } else if (kind === 'pad') {
        fill = mixHex(THERMAL.asphaltDeep, THERMAL.concreteDark, 0.75);
        grow = 0.045;
        jitter = 0.04;
      } else if (kind === 'base') {
        fill = mixHex(THERMAL.concreteDark, THERMAL.concrete, 0.34 + t * 0.12);
        grow = 0.03;
        jitter = 0.03;
      } else {
        // blocked: dark scorched earth bed under the ruin mass.
        fill = mixHex(THERMAL.ruinDark, THERMAL.asphaltDeep, 0.35);
        grow = 0.04;
      }
      fillPolygon(ctx, organicCellPoly(proj, x, y, r, grow, jitter), fill);
    }
  }
}

function drawGroundAtmosphere(ctx: CanvasRenderingContext2D, proj: Projection, tp: number): void {
  const rng = makeRng(TERRAIN_SEED ^ 0x77aa31);

  // 1) Scorched soot blooms crossing cell boundaries (break any residual rectilinear read).
  for (let i = 0; i < 18; i += 1) {
    const gx = rng() * GRID_W;
    const gy = rng() * GRID_H;
    const p = proj.project(gx, gy, 0);
    const rx = tp * (0.55 + rng() * 0.95);
    softBlob(ctx, p.x, p.y, rx, rx * (0.5 + rng() * 0.16), rng() * 1.2 - 0.6, [
      [0, rgba(THERMAL.ink, 0.24 + rng() * 0.16)],
      [0.55, rgba(THERMAL.ink, 0.11 + rng() * 0.07)],
      [1, rgba(THERMAL.ink, 0)],
    ]);
  }

  // 2) Pale ash drifts + warm-gray smoke wisps low over the ground.
  for (let i = 0; i < 12; i += 1) {
    const p = proj.project(rng() * GRID_W, rng() * GRID_H, 0);
    const rx = tp * (0.55 + rng() * 0.95);
    const ash = i % 3 !== 2;
    softBlob(ctx, p.x, p.y, rx, rx * 0.46, rng() * 1.4 - 0.7, ash
      ? [
          [0, rgba(mixHex(THERMAL.asphaltSpec, THERMAL.concreteEdge, 0.35), 0.24)],
          [0.58, rgba(THERMAL.asphaltSpec, 0.1)],
          [1, rgba(THERMAL.asphaltSpec, 0)],
        ]
      : [
          [0, rgba(mixHex(THERMAL.bgNear, THERMAL.midGray, 0.55), 0.2)],
          [0.55, rgba(THERMAL.bgNear, 0.08)],
          [1, rgba(THERMAL.bgNear, 0)],
        ]);
  }

  // 3) Smoldering heat stains (soft warm-gray + faint crimson core) + sparse ember flecks.
  const smolderSpots: ReadonlyArray<readonly [number, number, number]> = [
    [GRID_W * 0.22, GRID_H * 0.34, 1.0],
    [GRID_W * 0.62, GRID_H * 0.58, 1.15],
    [GRID_W * 0.84, GRID_H * 0.82, 0.9],
    [GRID_W * 0.4, GRID_H * 0.76, 0.92],
  ];
  for (const s of smolderSpots) {
    const p = proj.project(s[0], s[1], 0);
    const rx = tp * 1.18 * s[2];
    softBlob(ctx, p.x, p.y, rx, rx * 0.58, 0, [
      [0, rgba(THERMAL.crimsonDim, 0.26)],
      [0.3, rgba(mixHex(THERMAL.asphaltSpec, THERMAL.concreteEdge, 0.35), 0.26)],
      [0.68, rgba(THERMAL.asphaltSpec, 0.1)],
      [1, rgba(THERMAL.asphaltSpec, 0)],
    ]);
    // tiny ember flecks (crimson used sparingly)
    const flecks = 4 + Math.floor(rng() * 2);
    for (let k = 0; k < flecks; k += 1) {
      const a = rng() * TAU;
      const d = rng() * rx * 0.42;
      const ex = p.x + Math.cos(a) * d;
      const ey = p.y + Math.sin(a) * d * 0.52;
      const er = Math.max(1, tp * (0.014 + rng() * 0.015));
      fillCircle(ctx, ex, ey, er, rgba(rng() < 0.35 ? THERMAL.crimsonBright : THERMAL.crimson, 0.52 + rng() * 0.28));
      softBlob(ctx, ex, ey, er * 6.2, er * 4.0, 0, [
        [0, rgba(THERMAL.crimsonDim, 0.28)],
        [1, rgba(THERMAL.crimsonDeep, 0)],
      ]);
    }
  }

  // 4) Tar puddles (glossy dark pools with a thin warm-gray sheen).
  for (let i = 0; i < 7; i += 1) {
    let gx = 0;
    let gy = 0;
    for (let tries = 0; tries < 12; tries += 1) {
      gx = 0.8 + rng() * (GRID_W - 1.6);
      gy = 0.8 + rng() * (GRID_H - 1.6);
      const k = getTileKind(Math.floor(gx), Math.floor(gy));
      if (k === 'road' || k === 'protected') break;
    }
    const blob = organicPoly(proj, gx, gy, 0.2 + rng() * 0.16, 0.11 + rng() * 0.08, 7, rng, 0.32);
    fillPolygon(ctx, blob, rgba(THERMAL.ink, 0.6));
    const c = proj.project(gx - 0.04, gy - 0.03, 0);
    strokeSegment(ctx, c.x - tp * 0.1, c.y, c.x + tp * 0.12, c.y - tp * 0.03, rgba(THERMAL.padMark, 0.15), Math.max(1, tp * 0.024));
  }

  // 5) Long jagged cracks meandering across cells (with faint lit lip).
  for (let i = 0; i < 9; i += 1) {
    let gx = 0.6 + rng() * (GRID_W - 1.2);
    let gy = 0.6 + rng() * (GRID_H - 1.2);
    let heading = rng() * TAU;
    const pts: ScreenPoint[] = [proj.project(gx, gy, 0)];
    const lip: ScreenPoint[] = [{ x: pts[0].x + 1.2, y: pts[0].y + 0.8 }];
    const segs = 4 + Math.floor(rng() * 4);
    for (let s = 0; s < segs; s += 1) {
      heading += (rng() - 0.5) * 1.5;
      const len = 0.16 + rng() * 0.22;
      gx = clamp(gx + Math.cos(heading) * len, 0.15, GRID_W - 0.15);
      gy = clamp(gy + Math.sin(heading) * len, 0.15, GRID_H - 0.15);
      const p = proj.project(gx, gy, 0);
      pts.push(p);
      lip.push({ x: p.x + 1.2, y: p.y + 0.8 });
      if (s === 1 || s === 3) {
        // small branch
        const ba = heading + (rng() < 0.5 ? 0.8 : -0.8);
        const bx = clamp(gx + Math.cos(ba) * 0.2, 0.1, GRID_W - 0.1);
        const by = clamp(gy + Math.sin(ba) * 0.2, 0.1, GRID_H - 0.1);
        const bp = proj.project(bx, by, 0);
        strokeSegment(ctx, p.x, p.y, bp.x, bp.y, rgba(THERMAL.ink, 0.62), Math.max(1.2, tp * 0.032));
      }
    }
    strokePolyline(ctx, pts, rgba(THERMAL.ink, 0.68), Math.max(1.3, tp * 0.042));
    strokePolyline(ctx, lip, rgba(THERMAL.concreteEdge, 0.14), Math.max(1, tp * 0.02));
  }

  // 6) Ground debris scatter across the board (stones + bent rebar bits).
  for (let i = 0; i < 38; i += 1) {
    const gx = 0.3 + rng() * (GRID_W - 0.6);
    const gy = 0.3 + rng() * (GRID_H - 0.6);
    const p = proj.project(gx, gy, 0);
    const roll = rng();
    if (roll < 0.68) {
      drawStone(ctx, proj, tp, gx, gy, 0.07 + rng() * 0.09, 0.02 + rng() * 0.035, 0.1, rng, 0.92);
    } else if (roll < 0.88) {
      const len = tp * (0.08 + rng() * 0.12);
      const ang = rng() * TAU;
      strokePolyline(
        ctx,
        [
          { x: p.x, y: p.y },
          { x: p.x + Math.cos(ang) * len, y: p.y + Math.sin(ang) * len - tp * 0.025 },
          { x: p.x + Math.cos(ang + 0.6) * len * 1.5, y: p.y + Math.sin(ang + 0.6) * len * 1.5 },
        ],
        rgba(THERMAL.steelMid, 0.52),
        Math.max(1, tp * 0.022),
      );
    } else {
      fillEllipse(ctx, p.x, p.y, tp * (0.04 + rng() * 0.05), tp * (0.025 + rng() * 0.03), rng() * 2, rgba(THERMAL.ink, 0.45));
    }
  }
}

/* ------------------------------------------------------------------ */
/* Cell surface details: road scuffs, blast aprons, pads, base slab     */
/* ------------------------------------------------------------------ */

function drawRoadDetail(ctx: CanvasRenderingContext2D, proj: Projection, x: number, y: number, tp: number, rng: Rng): void {
  const c = proj.project(x + 0.5, y + 0.5, 0);
  // Worn lighter track scuff (suggests a used pathway, not a clean lane).
  if (rng() < 0.7) {
    const alongY = rng() < 0.5;
    const off = (rng() - 0.5) * 0.24;
    const a = alongY ? proj.project(x + 0.5 + off, y + 0.1, 0) : proj.project(x + 0.1, y + 0.5 + off, 0);
    const b = alongY ? proj.project(x + 0.5 + off, y + 0.9, 0) : proj.project(x + 0.9, y + 0.5 + off, 0);
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.strokeStyle = rgba(THERMAL.asphaltSpec, 0.16);
    ctx.lineWidth = Math.max(2.5, tp * 0.1);
    ctx.lineCap = 'round';
    ctx.stroke();
    ctx.lineCap = 'butt';
  }
  // Soft wear blotch at the cell centre keeps the route readable.
  softBlob(ctx, c.x, c.y, tp * 0.42, tp * 0.24, 0, [
    [0, rgba(THERMAL.asphaltSpec, 0.16)],
    [1, rgba(THERMAL.asphaltSpec, 0)],
  ]);
  // Drag scuffs (pairs of short parallel strokes).
  const scuffs = 1 + Math.floor(rng() * 2);
  for (let i = 0; i < scuffs; i += 1) {
    const sx = x + 0.2 + rng() * 0.55;
    const sy = y + 0.2 + rng() * 0.55;
    const a = (rng() - 0.5) * 1.2;
    const len = 0.16 + rng() * 0.16;
    const p0 = proj.project(sx - Math.cos(a) * len * 0.5, sy - Math.sin(a) * len * 0.5, 0);
    const p1 = proj.project(sx + Math.cos(a) * len * 0.5, sy + Math.sin(a) * len * 0.5, 0);
    strokeSegment(ctx, p0.x, p0.y, p1.x, p1.y, rgba(THERMAL.ink, 0.32), Math.max(1.2, tp * 0.03));
    strokeSegment(ctx, p0.x + 1, p0.y - 1, p1.x + 1, p1.y - 1, rgba(THERMAL.asphaltSpec, 0.2), 1);
  }
  // Small oil / soot stain.
  if (rng() < 0.5) {
    const p = proj.project(x + 0.2 + rng() * 0.6, y + 0.2 + rng() * 0.6, 0);
    fillEllipse(ctx, p.x, p.y, tp * (0.09 + rng() * 0.1), tp * (0.05 + rng() * 0.05), rng() * 2, rgba(THERMAL.ink, 0.3));
  }
}

function drawProtectedDetail(ctx: CanvasRenderingContext2D, proj: Projection, x: number, y: number, tp: number, rng: Rng): void {
  // Faint scorched hazard bands (soot-covered diagonal stripes) clipped to the organic cell shape.
  const poly = organicCellPoly(proj, x, y, rng, 0.02, 0.02);
  ctx.save();
  try {
    tracePolygon(ctx, poly);
    ctx.clip();
    ctx.strokeStyle = rgba(THERMAL.protectedLine, 0.1);
    ctx.lineWidth = Math.max(3, tp * 0.075);
    ctx.beginPath();
    for (let k = -5; k <= 5; k += 1) {
      const t = k * 0.24;
      const a = proj.project(x + 0.5 + t, y - 0.05, 0);
      const b = proj.project(x + 0.5 + t - 1.05, y + 1.05, 0);
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
    }
    ctx.stroke();
  } finally {
    ctx.restore();
  }
  // Soot blotch + worn broken hazard dashes along edges facing road cells.
  const c = proj.project(x + 0.5, y + 0.5, 0);
  softBlob(ctx, c.x, c.y, tp * 0.45, tp * 0.28, 0, [
    [0, rgba(THERMAL.ink, 0.42)],
    [1, rgba(THERMAL.ink, 0)],
  ]);
  const neighbors: ReadonlyArray<{ nx: number; ny: number; ax: number; ay: number; bx: number; by: number }> = [
    { nx: x - 1, ny: y, ax: x, ay: y, bx: x, by: y + 1 },
    { nx: x + 1, ny: y, ax: x + 1, ay: y, bx: x + 1, by: y + 1 },
    { nx: x, ny: y - 1, ax: x, ay: y, bx: x + 1, by: y },
    { nx: x, ny: y + 1, ax: x, ay: y + 1, bx: x + 1, by: y + 1 },
  ];
  ctx.save();
  try {
    ctx.setLineDash([Math.max(3, tp * 0.11), Math.max(3, tp * 0.13)]);
    ctx.lineCap = 'butt';
    for (const n of neighbors) {
      if (getTileKind(n.nx, n.ny) !== 'road') continue;
      const a = proj.project(lerp(n.ax, n.bx, 0.08), lerp(n.ay, n.by, 0.08), 0);
      const b = proj.project(lerp(n.ax, n.bx, 0.92), lerp(n.ay, n.by, 0.92), 0);
      strokeSegment(ctx, a.x, a.y, b.x, b.y, rgba(THERMAL.protectedLine, 0.24), Math.max(1.4, tp * 0.034));
    }
  } finally {
    ctx.restore();
  }
}

/** Dark weathered circular/octagonal reinforced blast pad embedded in the ground (subtle presence). */
function drawPadDetail(
  ctx: CanvasRenderingContext2D,
  proj: Projection,
  x: number,
  y: number,
  tp: number,
  index: number,
  rng: Rng,
): void {
  const cx = x + 0.5;
  const cy = y + 0.5;
  const c = proj.project(cx, cy, 0);
  // Soot halo + scorch arcs around the pad.
  softBlob(ctx, c.x, c.y, tp * 0.55, tp * 0.34, 0, [
    [0, rgba(THERMAL.ink, 0.5)],
    [0.62, rgba(THERMAL.ink, 0.22)],
    [1, rgba(THERMAL.ink, 0)],
  ]);
  // Octagonal blast plate (slightly irregular per pad).
  const r = 0.335;
  const verts = 8;
  const plate: ScreenPoint[] = [];
  for (let i = 0; i < verts; i += 1) {
    const a = (i / verts) * TAU + Math.PI / 8 + (rng() - 0.5) * 0.06;
    const k = r * (0.96 + rng() * 0.07);
    plate.push(proj.project(cx + Math.cos(a) * k, cy + Math.sin(a) * k, 0));
  }
  fillPolygon(ctx, plate, mixHex(THERMAL.pad, THERMAL.concreteDark, 0.38));
  strokePolygon(ctx, plate, rgba(THERMAL.padLight, 0.3), Math.max(1, tp * 0.026));

  // Recessed inner ring.
  const inner = projectCircle(proj, cx, cy, 0.255, 20).map((p) => ({ x: p.x, y: p.y }));
  fillPolygon(ctx, inner, rgba(THERMAL.ink, 0.34));
  strokePolygon(ctx, inner, rgba(THERMAL.padLight, 0.22), Math.max(1, tp * 0.022));

  // Scorched rim arcs + chipped notch.
  ctx.save();
  try {
    ctx.lineCap = 'butt';
    const arcA = projectCircle(proj, cx, cy, 0.3, 18);
    const a0 = Math.floor(rng() * 6);
    ctx.beginPath();
    for (let i = a0; i < a0 + 6; i += 1) {
      const p = arcA[i % 18];
      if (i === a0) ctx.moveTo(p.x, p.y);
      else ctx.lineTo(p.x, p.y);
    }
    ctx.strokeStyle = rgba(THERMAL.ink, 0.62);
    ctx.lineWidth = Math.max(1.6, tp * 0.045);
    ctx.stroke();
  } finally {
    ctx.restore();
  }
  const chip = organicPoly(proj, cx + r * 0.72, cy - r * 0.5, 0.07 + rng() * 0.04, 0.05 + rng() * 0.03, 5, rng, 0.5);
  fillPolygon(ctx, chip, rgba(THERMAL.ink, 0.6));

  // Anchor bolts (8 around the plate).
  ctx.fillStyle = rgba(THERMAL.steelMid, 0.6);
  for (let i = 0; i < 8; i += 1) {
    const a = (i / 8) * TAU + Math.PI / 8;
    const bp = proj.project(cx + Math.cos(a) * 0.3, cy + Math.sin(a) * 0.3, 0);
    ctx.beginPath();
    ctx.arc(bp.x, bp.y, Math.max(0.9, tp * 0.017), 0, TAU);
    ctx.fill();
  }
  // Cross-key centre mark (subtle).
  const ka = proj.project(cx - 0.05, cy, 0);
  const kb = proj.project(cx + 0.05, cy, 0);
  strokeSegment(ctx, ka.x, ka.y, kb.x, kb.y, rgba(THERMAL.padLight, 0.24), Math.max(1, tp * 0.022));

  // Barely-visible micro-stencil 'P0'..'P9' (alpha 0.13) — no big numbered pads.
  const label = `P${Math.max(0, Math.min(9, index))}`;
  ctx.font = `600 ${Math.max(8, Math.round(tp * 0.15))}px ui-monospace, "Cascadia Mono", Consolas, monospace`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = rgba(THERMAL.padMark, 0.13);
  ctx.fillText(label, c.x - 0.5, c.y + tp * 0.02);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
}

/** Dark reinforced concrete foundation slab under the base tiles (bunker drawn by structures.ts). */
function drawBaseSlabDetail(ctx: CanvasRenderingContext2D, proj: Projection, x: number, y: number, tp: number, rng: Rng): void {
  // Inner concrete plate (chipped, dark, heavily scorched — no bright plaza look).
  const inset = rectPolygon(proj, x + 0.06, y + 0.06, x + 0.94, y + 0.94);
  fillPolygon(ctx, inset, mixHex(THERMAL.concreteDark, THERMAL.concrete, 0.16 + rng() * 0.1));
  strokePolygon(ctx, inset, rgba(THERMAL.ink, 0.55), Math.max(1, tp * 0.03));

  // Expansion joints (subtle dark scoring).
  const jh0 = proj.project(x + 0.06, y + 0.5, 0);
  const jh1 = proj.project(x + 0.94, y + 0.5, 0);
  const jv0 = proj.project(x + 0.5, y + 0.06, 0);
  const jv1 = proj.project(x + 0.5, y + 0.94, 0);
  strokeSegment(ctx, jh0.x, jh0.y, jh1.x, jh1.y, rgba(THERMAL.ink, 0.38), 1);
  strokeSegment(ctx, jv0.x, jv0.y, jv1.x, jv1.y, rgba(THERMAL.ink, 0.38), 1);

  // Soot / scorch wear + cracks.
  const c = proj.project(x + 0.5, y + 0.5, 0);
  softBlob(ctx, c.x, c.y, tp * 0.62, tp * 0.42, 0, [
    [0, rgba(THERMAL.ink, 0.52)],
    [0.6, rgba(THERMAL.ink, 0.24)],
    [1, rgba(THERMAL.ink, 0)],
  ]);
  for (let k = 0; k < 2; k += 1) {
    let gx = x + 0.12 + rng() * 0.76;
    let gy = y + 0.12 + rng() * 0.76;
    let ang = rng() * TAU;
    const pts: ScreenPoint[] = [proj.project(gx, gy, 0)];
    for (let s = 0; s < 3; s += 1) {
      ang += (rng() - 0.5) * 1.6;
      gx = clamp(gx + Math.cos(ang) * 0.1, x + 0.08, x + 0.92);
      gy = clamp(gy + Math.sin(ang) * 0.1, y + 0.08, y + 0.92);
      pts.push(proj.project(gx, gy, 0));
    }
    strokePolyline(ctx, pts, rgba(THERMAL.ink, 0.62), Math.max(1, tp * 0.026));
  }

  // Thin muted rim where the slab meets non-base tiles (broken, no bright outlines).
  ctx.save();
  try {
    ctx.lineCap = 'butt';
    ctx.setLineDash([Math.max(5, tp * 0.22), Math.max(3, tp * 0.12)]);
    const edges: ReadonlyArray<{ nx: number; ny: number; ax: number; ay: number; bx: number; by: number }> = [
      { nx: x - 1, ny: y, ax: x, ay: y, bx: x, by: y + 1 },
      { nx: x + 1, ny: y, ax: x + 1, ay: y, bx: x + 1, by: y + 1 },
      { nx: x, ny: y - 1, ax: x, ay: y, bx: x + 1, by: y },
      { nx: x, ny: y + 1, ax: x, ay: y + 1, bx: x + 1, by: y + 1 },
    ];
    for (const e of edges) {
      if (getTileKind(e.nx, e.ny) === 'base') continue;
      const a = proj.project(e.ax, e.ay, 0);
      const b = proj.project(e.bx, e.by, 0);
      strokeSegment(ctx, a.x, a.y, b.x, b.y, rgba(THERMAL.concreteEdge, 0.26), Math.max(1.2, tp * 0.03));
    }
  } finally {
    ctx.restore();
  }
}

/* ------------------------------------------------------------------ */
/* Blocked cells: collapsed ruins, rubble, wrecks, corpse-like heaps    */
/* ------------------------------------------------------------------ */

/** Jagged collapsed concrete shell with broken ridge, dark gaps, rebar + rubble skirt. */
function drawRuinedShell(
  ctx: CanvasRenderingContext2D,
  proj: Projection,
  tp: number,
  x: number,
  y: number,
  dim: number,
  rng: Rng,
): void {
  const insetX = 0.09 + rng() * 0.06;
  const insetY = 0.09 + rng() * 0.06;
  const x0 = x + insetX;
  const x1 = x + 1 - insetX;
  const y0 = y + insetY;
  const y1 = y + 1 - insetY;
  const h = tp * (0.5 + rng() * 0.34);
  const p = boxPts(proj, x0, y0, x1, y1, h);

  // Soft soot collar + contact shadow around the mass.
  softBlob(ctx, p.b1.x - (p.b1.x - p.b3.x) * 0.32, (p.b1.y + p.b2.y) * 0.5 + tp * 0.04, tp * 0.62, tp * 0.36, 0, [
    [0, rgba(THERMAL.ink, 0.6)],
    [0.62, rgba(THERMAL.ink, 0.28)],
    [1, rgba(THERMAL.ink, 0)],
  ]);

  // Broken top ridges (jagged teeth: raised shards + collapsed dips).
  const ridge = (a: ScreenPoint, b: ScreenPoint, u: number, dy: number): ScreenPoint => {
    const q = lerpPoint(a, b, clamp01(u));
    return { x: q.x, y: q.y + dy };
  };
  const r1 = ridge(p.t0, p.t1, 0.24 + rng() * 0.1, -tp * (0.05 + rng() * 0.1));
  const r2 = ridge(p.t0, p.t1, 0.52 + rng() * 0.08, tp * (0.07 + rng() * 0.12));
  const r3 = ridge(p.t0, p.t1, 0.8 + rng() * 0.06, -tp * (rng() * 0.07));
  const s1 = ridge(p.t1, p.t2, 0.2 + rng() * 0.1, -tp * (0.03 + rng() * 0.08));
  const s2 = ridge(p.t1, p.t2, 0.5 + rng() * 0.08, tp * (0.06 + rng() * 0.1));
  const s3 = ridge(p.t1, p.t2, 0.78 + rng() * 0.08, -tp * (rng() * 0.06));

  const sideYCol = tone(mixHex(THERMAL.ruinDark, THERMAL.ruin, 0.55), dim);
  const sideXCol = tone(mixHex(THERMAL.ruin, THERMAL.ruinLight, 0.46), dim);
  const topCol = tone(mixHex(THERMAL.ruin, THERMAL.ruinLight, 0.64), dim, 0.01);

  // -y face (shadow side) and +x face (muted lit side).
  fillPolygon(ctx, [p.b0, p.b1, p.t1, r3, r2, r1, p.t0], sideYCol);
  fillPolygon(ctx, [p.b1, p.b2, p.t2, s3, s2, s1, p.t1], sideXCol);
  // Partial broken roof with a darker collapsed gouge inside.
  fillPolygon(ctx, [p.t0, r1, r2, r3, p.t1, s1, s2, s3, p.t2, p.t3], topCol);
  fillPolygon(
    ctx,
    [lerpPoint(p.t3, p.t2, 0.2), p.t2, s3, s2, lerpPoint(p.t3, p.t2, 0.62)],
    tone(mixHex(THERMAL.ruinDark, THERMAL.ruin, 0.7), dim, 0.08),
  );

  // Muted, broken rim light on upward-facing shard tips only (no full white outline).
  const rimCol = rgba(THERMAL.concreteEdge, 0.3 - dim * 0.12);
  const rimW = Math.max(1, tp * 0.032);
  strokeSegment(ctx, r1.x, r1.y, lerp(r1.x, r2.x, 0.45), lerp(r1.y, r2.y, 0.45), rimCol, rimW);
  strokePolyline(ctx, [r3, p.t1, s1], rimCol, rimW);
  strokeSegment(ctx, s3.x, s3.y, lerp(s3.x, p.t2.x, 0.5), lerp(s3.y, p.t2.y, 0.5), rimCol, rimW);
  // Dark depth line under the ridge to separate roof from faces.
  strokePolyline(ctx, [p.b1, p.t1], rgba(THERMAL.ink, 0.55), Math.max(1, tp * 0.03));

  // Dark collapsed gaps / window holes on the lit face.
  const hole = (u: number, v: number): void => {
    const a = { x: lerp(p.b1.x, p.b2.x, u), y: lerp(p.b1.y, p.b2.y, u) - h * v };
    const w = tp * 0.1;
    const hh = tp * 0.11;
    fillPolygon(
      ctx,
      [
        { x: a.x - w, y: a.y + hh * 0.4 },
        { x: a.x + w * 0.9, y: a.y + hh * 0.15 },
        { x: a.x + w * 0.5, y: a.y - hh },
        { x: a.x - w * 0.7, y: a.y - hh * 0.6 },
      ],
      rgba(THERMAL.ink, 0.7),
    );
  };
  hole(0.3 + rng() * 0.12, 0.46);
  if (rng() < 0.7) hole(0.64 + rng() * 0.1, 0.4);

  // Poking rebar / bent girders.
  const bars = 2 + Math.floor(rng() * 2);
  for (let i = 0; i < bars; i += 1) {
    const base = i % 2 === 0 ? r1 : s2;
    const len = tp * (0.14 + rng() * 0.2);
    strokePolyline(
      ctx,
      [
        base,
        { x: base.x + len * (0.3 + rng() * 0.3), y: base.y - len * (0.55 + rng() * 0.3) },
        { x: base.x + len * (0.72 + rng() * 0.4), y: base.y - len * (0.4 + rng() * 0.4) },
      ],
      rgba(mixHex(THERMAL.steelMid, THERMAL.ink, 0.25), 0.74),
      Math.max(1.1, tp * 0.026),
    );
  }

  // Rubble skirt chunks around the base (breaks the box edges).
  for (let i = 0; i < 4; i += 1) {
    const alongX = rng() < 0.5;
    const t = 0.12 + rng() * 0.76;
    const sx = alongX ? lerp(x0, x1, t) : x1 + (rng() - 0.3) * 0.1;
    const sy = alongX ? y0 - (rng() - 0.3) * 0.1 : lerp(y0, y1, t);
    drawStone(ctx, proj, tp, clamp(sx, x + 0.06, x + 0.94), clamp(sy, y + 0.06, y + 0.94), 0.12 + rng() * 0.14, 0.05 + rng() * 0.08, dim, rng);
  }
}

function drawBlockedVolume(
  ctx: CanvasRenderingContext2D,
  proj: Projection,
  tp: number,
  x: number,
  y: number,
): void {
  const rng = makeRng(cellSeed(x, y, 41));
  const roll = hash01(x, y, 11);
  const cx = x + 0.5;
  const cy = y + 0.5;

  if (roll < 0.44) {
    drawRuinedShell(ctx, proj, tp, x, y, 0.0, rng);
  } else if (roll < 0.68) {
    drawRubbleMound(ctx, proj, tp, cx, cy, 0.42, 0.34, 0.02, rng);
  } else if (roll < 0.84) {
    const alongX = hash01(x, y, 23) < 0.5;
    drawWreckShape(ctx, proj, tp, cx, cy, alongX, 0.82, 0.52, 0.04, rng);
    // rubble tucked around the wreck corners
    drawStone(ctx, proj, tp, cx - 0.3 * (alongX ? 1 : -1), cy + 0.34, 0.18, 0.07, 0.06, rng);
    drawStone(ctx, proj, tp, cx + 0.28, cy + 0.32, 0.15, 0.06, 0.06, rng);
  } else {
    // Low corpse-like heap + scattered rubble (dark, flat obstacle).
    const c = proj.project(cx, cy, 0);
    softBlob(ctx, c.x, c.y, tp * 0.56, tp * 0.34, 0, [
      [0, rgba(THERMAL.ink, 0.58)],
      [0.62, rgba(THERMAL.ink, 0.26)],
      [1, rgba(THERMAL.ink, 0)],
    ]);
    drawCorpseHeap(ctx, proj, tp, cx, cy, 1.0, 0.05, rng);
    drawRubbleMound(ctx, proj, tp, cx + 0.26, cy - 0.24, 0.24, 0.2, 0.08, rng, false);
  }
}

/* ------------------------------------------------------------------ */
/* Board rim debris (dissolve the rectangular border)                   */
/* ------------------------------------------------------------------ */

function drawBoardRimDebris(ctx: CanvasRenderingContext2D, proj: Projection, tp: number): void {
  const rng = makeRng(TERRAIN_SEED ^ 0x41d3);

  // Soft soot brushing along the board edge, irregular density.
  for (let i = 0; i < 26; i += 1) {
    const side = Math.floor(rng() * 4);
    const t = rng();
    let gx = 0;
    let gy = 0;
    if (side === 0) {
      gx = t * GRID_W;
      gy = -0.06;
    } else if (side === 1) {
      gx = GRID_W + 0.06;
      gy = t * GRID_H;
    } else if (side === 2) {
      gx = t * GRID_W;
      gy = GRID_H + 0.06;
    } else {
      gx = -0.06;
      gy = t * GRID_H;
    }
    const p = proj.project(gx, gy, 0);
    if (!onScreen(p, proj, tp)) continue;
    const rx = tp * (0.35 + rng() * 0.55);
    softBlob(ctx, p.x, p.y, rx, rx * 0.42, 0, [
      [0, rgba(THERMAL.ink, 0.42 + rng() * 0.16)],
      [0.65, rgba(THERMAL.ink, 0.18)],
      [1, rgba(THERMAL.ink, 0)],
    ]);
  }

  // Rubble / stones along the boundary margins, spilling a little outside.
  for (let i = 0; i < 58; i += 1) {
    const side = Math.floor(rng() * 4);
    const t = 0.03 + rng() * 0.94;
    const off = (rng() - 0.42) * 0.36;
    let gx = 0;
    let gy = 0;
    if (side === 0) {
      gx = t * GRID_W;
      gy = off;
    } else if (side === 1) {
      gx = GRID_W + off;
      gy = t * GRID_H;
    } else if (side === 2) {
      gx = t * GRID_W;
      gy = GRID_H + off;
    } else {
      gx = off;
      gy = t * GRID_H;
    }
    // Skip the entrance lanes so breach rubble reads clearly.
    let nearEntry = false;
    for (const m of entryMarkers()) {
      if (Math.abs(gx - (m.entry.x + 0.5)) < 0.55 && Math.abs(gy - (m.entry.y + 0.5)) < 0.75) nearEntry = true;
    }
    if (nearEntry) continue;
    const p = proj.project(gx, gy, 0);
    if (!onScreen(p, proj, tp)) continue;
    const roll = rng();
    if (roll < 0.74) {
      drawStone(ctx, proj, tp, gx, gy, 0.1 + rng() * 0.16, 0.04 + rng() * 0.08, 0.12, rng, 0.95);
    } else if (roll < 0.9) {
      // twisted rebar bit
      const len = tp * (0.1 + rng() * 0.14);
      const a = rng() * TAU;
      strokePolyline(
        ctx,
        [
          { x: p.x, y: p.y },
          { x: p.x + Math.cos(a) * len, y: p.y + Math.sin(a) * len - tp * 0.03 },
          { x: p.x + Math.cos(a + 0.7) * len * 1.6, y: p.y + Math.sin(a + 0.7) * len * 1.6 - tp * 0.01 },
        ],
        rgba(THERMAL.steelMid, 0.5),
        Math.max(1, tp * 0.022),
      );
    } else {
      fillEllipse(ctx, p.x, p.y, tp * (0.05 + rng() * 0.06), tp * (0.03 + rng() * 0.03), rng() * 2, rgba(THERMAL.ink, 0.4));
    }
  }

  // Very sparse broken tar edge segments (no continuous outline).
  for (let i = 0; i < 16; i += 1) {
    const side = Math.floor(rng() * 4);
    const t = rng() * 0.86;
    const len = 0.08 + rng() * 0.16;
    let a: Vec2;
    let b: Vec2;
    if (side === 0) {
      a = { x: t * GRID_W, y: 0 };
      b = { x: (t + len) * GRID_W, y: 0 };
    } else if (side === 1) {
      a = { x: GRID_W, y: t * GRID_H };
      b = { x: GRID_W, y: (t + len) * GRID_H };
    } else if (side === 2) {
      a = { x: t * GRID_W, y: GRID_H };
      b = { x: (t + len) * GRID_W, y: GRID_H };
    } else {
      a = { x: 0, y: t * GRID_H };
      b = { x: 0, y: (t + len) * GRID_H };
    }
    const pa = proj.project(a.x, a.y, 0);
    const pb = proj.project(b.x, b.y, 0);
    strokeSegment(ctx, pa.x, pa.y, pb.x, pb.y, rgba(THERMAL.concreteEdge, 0.16), Math.max(1.2, tp * 0.03));
  }
}

/* ------------------------------------------------------------------ */
/* Entrances: collapsed tunnels / blast breaches with smoke + lamps     */
/* ------------------------------------------------------------------ */

/**
 * Layered wispy warm-gray smoke plume with a curling silhouette.
 * Soft radial puffs (1 gradient per puff) build the body; cheap solid low-alpha
 * ellipses add curl lobes, soot under-shadow and thin drifting strands so the
 * plume reads as curling smoke rather than a uniform fuzzy stack.
 */
function drawWispyPlume(
  ctx: CanvasRenderingContext2D,
  baseX: number,
  baseY: number,
  tp: number,
  scale: number,
  heightTiles: number,
  windTiles: number,
  seed: number,
  alpha: number,
  puffs = 6,
  curl = 0.65,
  hot = 0,
): void {
  const s = tp * scale;
  if (!(s > 0) || !(alpha > 0)) return;
  const hi = mixHex(mixHex(THERMAL.bgMid, THERMAL.coolGray, 0.9), THERMAL.coolWhite, 0.78 + hot * 0.2);
  const mid = mixHex(THERMAL.bgNear, THERMAL.coolGray, 0.74 + hot * 0.12);
  const lo = mixHex(THERMAL.bgMid, THERMAL.midGray, 0.62);
  const driftX = s * windTiles;
  const driftY = -s * heightTiles;
  const driftLen = Math.hypot(driftX, driftY) || 1;
  const dirX = driftX / driftLen;
  const dirY = driftY / driftLen;
  const perpX = -dirY;
  const perpY = dirX;
  const tangent = Math.atan2(driftY, driftX);
  const n = Math.max(3, Math.round(puffs));
  const spineX = (t: number): number =>
    baseX + driftX * t + s * Math.sin(seed * 1.7 + t * 4.9) * curl * (0.1 + 0.22 * t);
  const spineY = (t: number): number =>
    baseY + driftY * t - s * Math.sin(seed * 2.3 + t * 5.7) * curl * 0.11 * t;

  // 1) Soot under-shadow near the source (layered solid ellipses give volume for free).
  for (let k = 1; k >= 0; k -= 1) {
    const t = 0.08 + k * 0.13;
    fillEllipse(
      ctx,
      spineX(t) - dirX * s * 0.18,
      spineY(t) + s * 0.16,
      s * (0.46 - k * 0.14),
      s * (0.26 - k * 0.07),
      tangent * 0.2,
      rgba(THERMAL.ink, alpha * (0.42 - k * 0.16)),
    );
  }

  // 2) Overlapping puffs packed tighter toward the source so the column reads continuous:
  //    soft warm-gray body (one gradient per puff) + curling side lobes (cheap solid ellipses).
  for (let k = n; k >= 1; k -= 1) {
    const t = Math.pow(k / n, 1.32);
    const px = spineX(t);
    const py = spineY(t);
    const r = s * (0.19 + t * 0.42) * (0.88 + 0.22 * Math.sin(seed * 3.3 + k * 1.9 + t * 5.2));
    const fade = 1 - t * 0.34;
    softBlob(ctx, px, py, r, r * 0.86, 0, [
      [0, rgba(hi, alpha * 1.78 * fade)],
      [0.42, rgba(mid, alpha * 1.32 * fade)],
      [0.78, rgba(lo, alpha * 0.56 * fade)],
      [1, rgba(lo, 0)],
    ]);
    if (t > 0.06) {
      // Curling side lobe on the windward flank + dark curl opposite (gradual S-bend, not alternating beads).
      const side = Math.sin(seed * 4.1 + t * 5.2) >= 0 ? 1 : -1;
      const lobe = r * (0.62 + 0.26 * curl);
      const lx = px + perpX * side * lobe + dirX * r * 0.26;
      const ly = py + perpY * side * lobe + dirY * r * 0.26;
      fillEllipse(ctx, lx, ly, r * 0.8, r * 0.44, tangent + side * 0.34, rgba(hi, alpha * 0.52 * fade));
      fillEllipse(
        ctx,
        lx + perpX * side * r * 0.2 - dirX * r * 0.16,
        ly + perpY * side * r * 0.2 - dirY * r * 0.16,
        r * 0.52,
        r * 0.3,
        tangent + side * 0.48,
        rgba(mid, alpha * 0.44 * fade),
      );
      fillEllipse(
        ctx,
        px - perpX * side * lobe * 0.9,
        py - perpY * side * lobe * 0.9,
        r * 0.62,
        r * 0.36,
        tangent - side * 0.3,
        rgba(lo, alpha * 0.36 * fade),
      );
    }
  }

  // 3) Thin wispy strands curling along the spine + a bright crest highlight on hero plumes.
  const strands = hot > 0.05 ? 4 : 3;
  for (let k = 0; k < strands; k += 1) {
    const t = 0.26 + (k / strands) * 0.64;
    const sr = s * (0.19 + t * 0.42);
    const rot = tangent + Math.cos(seed * 2.3 + t * 6.1 + k) * curl * 0.45;
    fillEllipse(
      ctx,
      spineX(t) + perpX * sr * 0.2 * Math.sin(seed + k * 1.9),
      spineY(t) + perpY * sr * 0.2 * Math.sin(seed + k * 1.9) - s * 0.03,
      sr * (1.25 + 0.28 * k),
      Math.max(1, sr * 0.095),
      rot,
      rgba(hi, alpha * 0.31 * (1 - t * 0.25)),
    );
  }
  if (hot > 0.25) {
    const t = 0.53;
    const off = Math.sin(seed * 2.9) * s * 0.16;
    fillEllipse(
      ctx,
      spineX(t) + perpX * off,
      spineY(t) + perpY * off - s * 0.05,
      s * 0.34,
      s * 0.1,
      tangent - 0.35,
      rgba(THERMAL.coolWhite, alpha * 0.42),
    );
  }
}

/** Baked soft smoke plume (curling warm-gray wisps, no blur filter). */
function drawBakedPlume(
  ctx: CanvasRenderingContext2D,
  baseX: number,
  baseY: number,
  tp: number,
  scale: number,
  heightTiles: number,
  windTiles: number,
  seed: number,
  alpha: number,
  puffs = 6,
): void {
  drawWispyPlume(ctx, baseX, baseY, tp, scale, heightTiles, windTiles, seed, alpha, puffs, 0.68, 0.08);
}

function drawEntranceBreach(
  ctx: CanvasRenderingContext2D,
  proj: Projection,
  tp: number,
  marker: EntryMarker,
  index: number,
): void {
  const rng = makeRng((TERRAIN_SEED ^ 0xbeef) + index * 977);
  const dir = marker.dir;
  const px = -dir.y;
  const py = dir.x;
  // Collapsed tunnel mouth just outside the board edge (inside BOARD_FIT / safe area).
  const mx = marker.center.x - dir.x * 0.36;
  const my = marker.center.y - dir.y * 0.36;
  const mouth = proj.project(mx, my, 0);
  if (!onScreen(mouth, proj, tp * 1.6)) return;

  // 0) Blast scorch fan + ember cracks raking inward from the collapsed throat.
  const inAngle = Math.atan2(dir.y, dir.x);
  drawScorchFan(ctx, proj, tp, mx + dir.x * 0.32, my + dir.y * 0.32, inAngle, 1.35, 2.3, rng, 1.0);
  drawEmberCrack(ctx, proj, tp, mx + px * 0.16 + dir.x * 0.16, my + py * 0.16 + dir.y * 0.16, inAngle + 0.35, 0.85, rng, 0.95);
  drawEmberCrack(ctx, proj, tp, mx - px * 0.14 + dir.x * 0.2, my - py * 0.14 + dir.y * 0.2, inAngle - 0.3, 0.8, rng, 0.9);

  // 1) Soot halo on the ground around the breach + warm smoke glow.
  softBlob(ctx, mouth.x, mouth.y + tp * 0.04, tp * 0.92, tp * 0.54, 0, [
    [0, rgba(THERMAL.ink, 0.72)],
    [0.55, rgba(THERMAL.ink, 0.34)],
    [1, rgba(THERMAL.ink, 0)],
  ]);
  softBlob(ctx, mouth.x + px * 0.06, mouth.y - tp * 0.06, tp * 1.05, tp * 0.6, 0, [
    [0, rgba(mixHex(THERMAL.bgNear, THERMAL.midGray, 0.55), 0.24)],
    [0.55, rgba(mixHex(THERMAL.bgNear, THERMAL.midGray, 0.5), 0.11)],
    [1, rgba(THERMAL.bgNear, 0)],
  ]);

  // 2) Black jagged breach throat lying on the ground (elongated along dir).
  const throat: ScreenPoint[] = [];
  const n = 10;
  for (let i = 0; i < n; i += 1) {
    const a = (i / n) * TAU;
    const along = Math.cos(a) * (0.42 + rng() * 0.12);
    const across = Math.sin(a) * (0.5 + rng() * 0.12);
    throat.push(proj.project(mx + dir.x * along + px * across, my + dir.y * along + py * across, 0));
  }
  fillPolygon(ctx, throat, rgba(THERMAL.ink, 0.95));
  // faint depth gradient inside the throat
  softBlob(ctx, mouth.x, mouth.y, tp * 0.32, tp * 0.22, 0, [
    [0, rgba(THERMAL.concreteDark, 0.58)],
    [0.6, rgba(THERMAL.ink, 0.4)],
    [1, rgba(THERMAL.ink, 0)],
  ]);
  // broken inner rim highlight (far lip of the hole)
  const farLip: ScreenPoint[] = [];
  for (let i = 0; i <= 5; i += 1) {
    const a = Math.PI + (i / 5) * Math.PI;
    const along = Math.cos(a) * 0.33;
    const across = Math.sin(a) * 0.4;
    farLip.push(proj.project(mx + dir.x * along + px * across, my + dir.y * along + py * across, 0));
  }
  strokePolyline(ctx, farLip, rgba(THERMAL.concreteEdge, 0.4), Math.max(1.3, tp * 0.036));

  // 3) Collapsed tunnel portal chunks flanking the mouth (2.5D dark masses, muted rim light).
  for (const s of [-1, 1]) {
    const bx = mx + px * s * 0.52 - dir.x * 0.08;
    const by = my + py * s * 0.52 - dir.y * 0.08;
    const w = 0.26 + rng() * 0.06;
    const hTiles = 0.3 + rng() * 0.14;
    const a0 = proj.project(bx - dir.x * w - px * s * 0.1, by - dir.y * w - py * s * 0.1, 0);
    const a1 = proj.project(bx + dir.x * w + px * s * 0.12, by + dir.y * w + py * s * 0.12, 0);
    const h = tp * hTiles;
    const pts: ScreenPoint[] = [
      { x: a0.x, y: a0.y + tp * 0.03 },
      { x: a1.x, y: a1.y + tp * 0.03 },
      { x: a1.x + dir.x * tp * 0.04, y: a1.y - h * (0.75 + rng() * 0.2) },
      { x: lerp(a1.x, a0.x, 0.55), y: lerp(a1.y, a0.y, 0.55) - h * (0.62 + rng() * 0.16) },
      { x: a0.x - dir.x * tp * 0.02, y: a0.y - h * (0.52 + rng() * 0.2) },
    ];
    // thickness back-offset dark hull + dark concrete face + small muted top facet
    fillPolygon(ctx, pts.map((q) => ({ x: q.x - dir.x * tp * 0.08, y: q.y + tp * 0.02 })), tone(THERMAL.ruinDark, 0.05, 0.1));
    fillPolygon(ctx, pts, tone(mixHex(THERMAL.ruinDark, THERMAL.ruin, 0.62), 0.04));
    fillPolygon(
      ctx,
      [pts[2], pts[3], lerpPoint(pts[3], pts[4], 0.55), lerpPoint(pts[2], pts[1], 0.22)],
      tone(mixHex(THERMAL.ruin, THERMAL.ruinLight, 0.55), 0.03),
    );
    strokePolyline(ctx, [pts[2], pts[3], pts[4]], rgba(THERMAL.concreteEdge, 0.2), Math.max(1, tp * 0.026));
    // rebar poking out
    strokePolyline(
      ctx,
      [pts[2], { x: pts[2].x + tp * 0.05, y: pts[2].y - tp * 0.12 }, { x: pts[2].x + tp * 0.13, y: pts[2].y - tp * 0.15 }],
      rgba(THERMAL.steelMid, 0.68),
      Math.max(1.1, tp * 0.024),
    );
  }
  // Fallen lintel slab leaning across the outer flank (broken tunnel portal roof).
  {
    const fa = proj.project(mx - px * 0.28 - dir.x * 0.02, my - py * 0.28 - dir.y * 0.02, 0);
    const fb = proj.project(mx - px * 0.62 + dir.x * 0.06, my - py * 0.62 + dir.y * 0.06, 0);
    const slab = [
      { x: fa.x, y: fa.y + tp * 0.02 },
      { x: fb.x, y: fb.y + tp * 0.02 },
      { x: fb.x - px * tp * 0.05, y: fb.y - tp * 0.26 },
      { x: fa.x - px * tp * 0.04, y: fa.y - tp * 0.14 },
    ];
    fillPolygon(ctx, slab, tone(mixHex(THERMAL.ruin, THERMAL.concreteDark, 0.6), 0.02));
    strokePolyline(ctx, [slab[3], slab[2]], rgba(THERMAL.concreteEdge, 0.18), Math.max(1, tp * 0.026));
    // dark shard shadow at the broken end
    fillPolygon(
      ctx,
      [
        { x: fb.x, y: fb.y + tp * 0.02 },
        { x: fb.x - px * tp * 0.08, y: fb.y + tp * 0.06 },
        { x: fb.x - px * tp * 0.1, y: fb.y - tp * 0.05 },
      ],
      rgba(THERMAL.ink, 0.6),
    );
  }

  // 4) Rubble spill streaming inward along dir into the entry cell.
  for (let i = 0; i < 8; i += 1) {
    const along = 0.2 + rng() * 0.72;
    const across = (rng() - 0.5) * (0.5 - along * 0.2);
    const sx = clamp(mx + dir.x * along + px * across, 0.06, GRID_W - 0.06);
    const sy = clamp(my + dir.y * along + py * across, 0.06, GRID_H - 0.06);
    drawStone(ctx, proj, tp, sx, sy, 0.08 + rng() * 0.12, 0.03 + rng() * 0.05, 0.08, rng, 0.96);
  }
  // soft dust veil over the spill
  const spill = proj.project(mx + dir.x * 0.42, my + dir.y * 0.42, 0);
  softBlob(ctx, spill.x, spill.y, tp * 0.58, tp * 0.34, 0, [
    [0, rgba(mixHex(THERMAL.bgNear, THERMAL.coolGray, 0.5), 0.2)],
    [1, rgba(THERMAL.bgNear, 0)],
  ]);

  // 5) Minimal worn entry tick/threshold at the marker center (kept identifiable, muted).
  for (let k = 0; k < 2; k += 1) {
    const t = 0.01 + k * 0.07;
    const cx = marker.center.x + dir.x * t;
    const cy = marker.center.y + dir.y * t;
    const a = proj.project(cx - px * 0.3, cy - py * 0.3, 0);
    const b = proj.project(cx + px * 0.3, cy + py * 0.3, 0);
    strokeSegment(ctx, a.x, a.y, b.x, b.y, rgba(THERMAL.padMark, k === 0 ? 0.34 : 0.2), Math.max(1.4, tp * 0.036));
  }
  {
    const tip = proj.project(marker.center.x + dir.x * 0.3, marker.center.y + dir.y * 0.3, 0);
    const wa = proj.project(marker.center.x + dir.x * 0.14 - px * 0.16, marker.center.y + dir.y * 0.14 - py * 0.16, 0);
    const wb = proj.project(marker.center.x + dir.x * 0.14 + px * 0.16, marker.center.y + dir.y * 0.14 + py * 0.16, 0);
    strokePolyline(ctx, [wa, tip, wb], rgba(THERMAL.padMark, 0.42), Math.max(1.6, tp * 0.044));
  }

  // 6) Dim crimson emergency warning lamp on the flanking chunk.
  {
    // deterministic lamp tile: flank the mouth across perp, slightly outward
    const lampX = mx + px * 0.42 - dir.x * 0.02;
    const lampY = my + py * 0.42 - dir.y * 0.02;
    const gBase = proj.project(lampX, lampY, 0);
    const gTop = proj.project(lampX, lampY, tp * 0.3);
    // thin post
    strokeSegment(ctx, gBase.x, gBase.y, gTop.x, gTop.y, THERMAL.steelDark, Math.max(2, tp * 0.046));
    strokeSegment(ctx, gBase.x, gBase.y, gTop.x, gTop.y, rgba(THERMAL.steelMid, 0.75), Math.max(1, tp * 0.02));
    // housing + lens (readable at 720p without going neon)
    const lensY = gTop.y - tp * 0.02;
    fillCircle(ctx, gTop.x, lensY, Math.max(3, tp * 0.072), THERMAL.steelDark);
    fillCircle(ctx, gTop.x, lensY, Math.max(2.8, tp * 0.06), rgba(THERMAL.crimsonBright, 0.97));
    fillCircle(ctx, gTop.x, lensY - tp * 0.004, Math.max(1.2, tp * 0.022), rgba(THERMAL.coolWhite, 0.76));
    // tiny 4-point glint so the lamp reads at 720p through grain
    const gl = Math.max(4, tp * 0.14);
    strokeSegment(ctx, gTop.x - gl, lensY, gTop.x + gl, lensY, rgba(THERMAL.coolWhite, 0.5), 1);
    strokeSegment(ctx, gTop.x, lensY - gl, gTop.x, lensY + gl, rgba(THERMAL.crimsonBright, 0.62), 1);
    // restricted crimson glow halo (the only strong saturation in the terrain)
    softBlob(ctx, gTop.x, lensY, tp * 1.65, tp * 1.32, 0, [
      [0, rgba(THERMAL.crimsonBright, 0.8)],
      [0.24, rgba(THERMAL.crimson, 0.54)],
      [0.52, rgba(THERMAL.crimsonDim, 0.26)],
      [0.8, rgba(THERMAL.crimsonDeep, 0.08)],
      [1, rgba(THERMAL.crimsonDeep, 0)],
    ]);
    // red reflection smeared on the ground under the lamp
    softBlob(ctx, gBase.x, gBase.y + tp * 0.03, tp * 0.58, tp * 0.26, 0, [
      [0, rgba(THERMAL.crimson, 0.42)],
      [0.55, rgba(THERMAL.crimsonDim, 0.16)],
      [1, rgba(THERMAL.crimson, 0)],
    ]);
  }

  // 7) Large curling warm-gray smoke plume rising from the breach (bigger on the left breaches).
  if (index === 0) {
    drawWispyPlume(ctx, mouth.x, mouth.y - tp * 0.08, tp, 1.05, 2.15, 0.85, 0.4, 0.36, 10, 0.72, 0.2);
  } else {
    drawWispyPlume(ctx, mouth.x, mouth.y - tp * 0.08, tp, 1.16, 2.65, 1.0, index * 1.7 + 0.4, 0.46, 12, 0.9, 0.3);
  }
  // low creeping haze around the mouth
  softBlob(ctx, mouth.x + px * 0.1, mouth.y - tp * 0.1, tp * 0.85, tp * 0.4, 0, [
    [0, rgba(mixHex(THERMAL.bgMid, THERMAL.midGray, 0.55), 0.28)],
    [0.55, rgba(mixHex(THERMAL.bgNear, THERMAL.midGray, 0.5), 0.12)],
    [1, rgba(THERMAL.bgNear, 0)],
  ]);
}

/* ------------------------------------------------------------------ */
/* Smoke columns + smoldering vents (baked)                             */
/* ------------------------------------------------------------------ */

interface SmokeSpot {
  x: number;
  y: number;
  z: number;
  scale: number;
  kind: 'outside' | 'vent';
  major?: boolean;
}

/** Deterministic smoke / vent spots: outside ruins + smoldering blocked cells. */
function collectSmokeSpots(proj: Projection): SmokeSpot[] {
  const spots: SmokeSpot[] = [];
  // Outside heat vents / smoldering holes placed in the open backdrop & foreground
  // (clear of hero landmarks, entrances, roads and pads).
  const outside: ReadonlyArray<readonly [number, number, number, boolean]> = [
    [-1.0, 6.3, 0.95, false], // top-left backdrop
    [-0.9, 9.6, 0.78, false], // top-left horizon
    [3.2, -1.9, 0.9, false], // lower-left foreground ember pit
    [2.1, 11.4, 0.85, false], // top-center backdrop
    [GRID_W + 1.05, GRID_H + 0.8, 1.06, true], // right-side major smoke column
  ];
  for (const o of outside) spots.push({ x: o[0], y: o[1], z: 0, scale: o[2], kind: 'outside', major: o[3] });

  // Up to 3 smoldering blocked cells (row-major, hash-selected) for in-board wisps.
  let vents = 0;
  for (let y = 0; y < GRID_H && vents < 3; y += 1) {
    for (let x = 0; x < GRID_W && vents < 3; x += 1) {
      if (getTileKind(x, y) !== 'blocked') continue;
      if (hash01(x, y, 131) < 0.6) continue;
      const p = proj.project(x + 0.5, y + 0.5, 0);
      if (!onScreen(p, proj, proj.tilePx * 2)) continue;
      spots.push({ x: x + 0.5, y: y + 0.5, z: 0.42, scale: 0.62 + hash01(x, y, 137) * 0.22, kind: 'vent' });
      vents += 1;
    }
  }
  return spots;
}

function drawSmokeColumns(ctx: CanvasRenderingContext2D, proj: Projection, tp: number): void {
  const spots = collectSmokeSpots(proj);
  // Per-vent plume tuning (height, wind, puffs, alpha, curl, hot) for the 5 outside vents.
  const outsidePlume: ReadonlyArray<readonly [number, number, number, number, number, number]> = [
    [2.45, 0.95, 11, 0.42, 0.86, 0.22],
    [1.5, 0.75, 8, 0.38, 0.72, 0.12],
    [0.9, 0.85, 7, 0.36, 0.68, 0.12],
    [2.05, 0.85, 10, 0.42, 0.82, 0.18],
    [3.3, 0.74, 13, 0.5, 0.98, 0.4],
  ];
  for (let i = 0; i < spots.length; i += 1) {
    const s = spots[i];
    const base = proj.project(s.x, s.y, 0);
    const top = proj.project(s.x, s.y, tp * s.z);
    if (!onScreen(base, proj, tp * 2.4)) continue;

    if (s.kind === 'outside') {
      // Smoldering vent hole: charred pit + warm-gray / crimson glow + embers.
      const r = 77 + i * 31;
      const rng = makeRng(TERRAIN_SEED ^ (r * 2654435761));
      const pit = organicPoly(proj, s.x, s.y, 0.28 * s.scale, 0.17 * s.scale, 7, rng, 0.4);
      fillPolygon(ctx, pit, rgba(THERMAL.ink, 0.82));
      strokePolygon(ctx, pit, rgba(THERMAL.concreteEdge, 0.34), Math.max(1, tp * 0.03));
      softBlob(ctx, base.x, base.y, tp * (0.86 + 0.12 * Math.sin(i * 1.9)) * s.scale, tp * 0.48 * s.scale, 0, [
        [0, rgba(THERMAL.crimsonDim, 0.36)],
        [0.3, rgba(mixHex(THERMAL.asphaltSpec, THERMAL.concreteEdge, 0.35), 0.36)],
        [0.68, rgba(THERMAL.asphaltSpec, 0.13)],
        [1, rgba(THERMAL.asphaltSpec, 0)],
      ]);
      // ember flecks
      for (let k = 0; k < 5; k += 1) {
        const e = proj.project(s.x + (rng() - 0.5) * 0.3, s.y + (rng() - 0.5) * 0.18, 0);
        fillCircle(ctx, e.x, e.y, Math.max(1.7, tp * (0.024 + rng() * 0.018)), rgba(rng() < 0.5 ? THERMAL.crimsonBright : THERMAL.crimson, 0.74 + rng() * 0.24));
        fillEllipse(ctx, e.x, e.y, Math.max(5.0, tp * 0.125), Math.max(2.6, tp * 0.056), 0, rgba(THERMAL.crimsonDim, 0.42));
      }
      // rubble around the vent
      for (let k = 0; k < 3; k += 1) {
        drawStone(ctx, proj, tp, s.x + (rng() - 0.5) * 0.5 * s.scale, s.y + (rng() - 0.5) * 0.36 * s.scale, 0.1 + rng() * 0.1, 0.04 + rng() * 0.05, 0.24, rng, 0.9);
      }
      const cfg = outsidePlume[Math.min(outsidePlume.length - 1, i)];
      drawWispyPlume(
        ctx,
        base.x,
        base.y - tp * 0.04,
        tp,
        s.scale * (s.major ? 1.04 : 1.05),
        cfg[0],
        cfg[1],
        i * 1.3 + 0.6,
        cfg[3],
        cfg[2],
        cfg[4],
        cfg[5],
      );
    } else {
      // Smoldering blocked cell: warm glow above the heap + curling wisp.
      const rng = makeRng(TERRAIN_SEED ^ (i * 977 + 13));
      softBlob(ctx, top.x, top.y + tp * 0.14, tp * 0.44 * s.scale, tp * 0.26 * s.scale, 0, [
        [0, rgba(THERMAL.crimsonDim, 0.3)],
        [0.45, rgba(mixHex(THERMAL.asphaltSpec, THERMAL.concreteEdge, 0.3), 0.22)],
        [1, rgba(THERMAL.asphaltSpec, 0)],
      ]);
      for (let k = 0; k < 2; k += 1) {
        fillCircle(ctx, top.x + (rng() - 0.5) * tp * 0.22, top.y + (rng() - 0.5) * tp * 0.08, Math.max(1, tp * 0.016), rgba(THERMAL.crimson, 0.56));
      }
      drawWispyPlume(ctx, top.x, top.y - tp * 0.04, tp, s.scale * 1.15, 1.85, 0.55, i * 1.1 + 2.2, 0.26, 8, 0.72, 0.15);
    }
  }
}

/** Tall curling warm-gray hero smoke columns rising from the landmark ruins. */
function drawHeroSmokeColumns(ctx: CanvasRenderingContext2D, proj: Projection, tp: number): void {
  // 1) Collapsed slab ruin (upper backdrop): tallest column curling right across the sky.
  const slabBase = proj.project(HERO_SLAB.x + 0.68, HERO_SLAB.y + 0.06, 0);
  if (onScreen(slabBase, proj, tp * 3.2)) {
    drawWispyPlume(ctx, slabBase.x, slabBase.y - tp * 0.12, tp, 1.18, 3.0, 2.45, 1.35, 0.5, 14, 1.0, 0.42);
  }
  // 2) Far-left collapsed wall: tall column arcing up into the upper-left sky.
  const wallBase = proj.project(HERO_WALL.x + 0.42, HERO_WALL.y + 0.18, 0);
  if (onScreen(wallBase, proj, tp * 3.2)) {
    drawWispyPlume(ctx, wallBase.x, wallBase.y - tp * 0.3, tp, 1.12, 3.8, 2.05, 4.1, 0.46, 13, 1.0, 0.36);
  }
}

/* ------------------------------------------------------------------ */
/* Baked ground fog / smoke-drift bands (concept warm-gray atmosphere)  */
/* ------------------------------------------------------------------ */

/**
 * Broad, low-alpha warm-gray fog bands drifting across the board and lapping around
 * the clearing. Baked as soft radial blobs (no blur filter, not a vignette, not
 * grain) so the wasteland reads smoky mid-gray instead of black under the pod feed.
 */
function drawAtmosphereFog(ctx: CanvasRenderingContext2D, proj: Projection, tp: number): void {
  const rng = makeRng(TERRAIN_SEED ^ 0x0f0601);
  const fogCol = mixHex(THERMAL.bgMid, THERMAL.midGray, 0.62);
  const fog = (gx: number, gy: number, rxTiles: number, ryTiles: number, peak: number): void => {
    const p = proj.project(gx, gy, 0);
    const rx = tp * rxTiles;
    softBlob(ctx, p.x, p.y, rx, tp * ryTiles, (rng() - 0.5) * 0.24, [
      [0, rgba(fogCol, peak)],
      [0.55, rgba(fogCol, peak * 0.52)],
      [1, rgba(fogCol, 0)],
    ]);
  };
  // Interior smoke-drift bands (softly lift dark ground; road scuffs/cracks stay readable).
  fog(GRID_W * 0.2, GRID_H * 0.3, 2.7, 1.0, 0.16);
  fog(GRID_W * 0.52, GRID_H * 0.2, 2.9, 0.95, 0.14);
  fog(GRID_W * 0.83, GRID_H * 0.32, 2.5, 0.9, 0.15);
  fog(GRID_W * 0.3, GRID_H * 0.68, 2.9, 1.05, 0.16);
  fog(GRID_W * 0.64, GRID_H * 0.76, 2.9, 1.0, 0.15);
  fog(GRID_W * 0.92, GRID_H * 0.62, 2.2, 0.9, 0.15);
  fog(GRID_W * 0.52, GRID_H * 0.52, 3.6, 1.25, 0.11);
  // Fog banks around the clearing (lift the outside from black void).
  fog(GRID_W * 0.12, GRID_H * 0.06, 2.4, 0.8, 0.19);
  fog(GRID_W * 0.78, GRID_H * 0.04, 2.6, 0.85, 0.19);
  fog(GRID_W * 0.06, GRID_H * 0.94, 2.4, 0.85, 0.18);
  fog(GRID_W * 0.6, GRID_H * 1.04, 2.8, 0.9, 0.19);
  fog(GRID_W * 1.02, GRID_H * 0.5, 1.8, 0.78, 0.17);
  fog(-0.08, GRID_H * 0.48, 1.7, 0.78, 0.17);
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
    // 1) Night backdrop, distant ruined cityscape & smoke stacks.
    drawBackdrop(ctx, proj, viewW, viewH, tp);
    drawDistantRuins(ctx, proj, viewW, viewH, tp);
    // 2) Scorched surrounding wasteland, wrecks, rubble, corpse heaps.
    drawWastelandSurround(ctx, proj, viewW, viewH, tp);
    // 3) Board ground: organic cell masses + crossing soot/tar/cracks.
    drawBoardGround(ctx, proj, tp);
    drawGroundAtmosphere(ctx, proj, tp);
    // 4) Per-cell surface details (roads, blast aprons, subtle pads, base slab).
    const padIndex = new Map<string, number>();
    for (const pad of TOWER_PADS) padIndex.set(cellKey(pad.cell.x, pad.cell.y), pad.index);
    let fallbackPad = padIndex.size;
    for (let y = 0; y < GRID_H; y += 1) {
      for (let x = 0; x < GRID_W; x += 1) {
        const kind = getTileKind(x, y);
        const rng = makeRng(cellSeed(x, y, 3));
        if (kind === 'road') drawRoadDetail(ctx, proj, x, y, tp, rng);
        else if (kind === 'protected') drawProtectedDetail(ctx, proj, x, y, tp, rng);
        else if (kind === 'pad') {
          const key = cellKey(x, y);
          let idx = padIndex.get(key);
          if (idx === undefined) {
            idx = fallbackPad;
            fallbackPad += 1;
          }
          drawPadDetail(ctx, proj, x, y, tp, idx, rng);
        } else if (kind === 'base') drawBaseSlabDetail(ctx, proj, x, y, tp, rng);
      }
    }
    // 5) Blocked cells: collapsed ruins, rubble mounds, wrecks, corpse-like heaps.
    for (let y = 0; y < GRID_H; y += 1) {
      for (let x = 0; x < GRID_W; x += 1) {
        if (getTileKind(x, y) === 'blocked') drawBlockedVolume(ctx, proj, tp, x, y);
      }
    }
    // 6) Rim debris dissolving the rectangular border.
    drawBoardRimDebris(ctx, proj, tp);
    // 6b) Broad warm-gray fog bands lifting the scene into a smoky wasteland.
    drawAtmosphereFog(ctx, proj, tp);
    // 6c) Prominent scorch / ember-cracked ground scars around the landmark areas.
    drawLandmarkScorch(ctx, proj, tp);
    // 6d) Recognizable hero landmarks (collapsed slab + rebar, far-left wall tangle, wreck van, corpse piles).
    drawHeroLandmarks(ctx, proj, tp);
    // 7) Collapsed-tunnel entrances (all MAP_ENTRANCES) with scorch fans, smoke + crimson lamps.
    const markers = entryMarkers();
    for (let i = 0; i < markers.length; i += 1) drawEntranceBreach(ctx, proj, tp, markers[i], i);
    // 8) Baked smoke columns & smoldering vents (after the board so plumes rise over it).
    drawSmokeColumns(ctx, proj, tp);
    // 9) Tall hero smoke columns from the landmark ruins (readable against the lifted sky).
    drawHeroSmokeColumns(ctx, proj, tp);
    // No film grain / vignette is baked here: thermal.ts owns grain + the single vignette.
  } finally {
    ctx.restore();
  }
}

/* ------------------------------------------------------------------ */
/* Animated ambient layer (cheap drifting smoke wisps + embers)         */
/* ------------------------------------------------------------------ */

export const AMBIENT_MAX = 10;

export interface AmbientAnchor {
  /** Tile position of the wisp / ember source. */
  x: number;
  y: number;
  /** Source height above ground in tile units. */
  z: number;
  /** 'breach' = collapsed tunnel mouths, 'vent' = smoldering ruins / smoke vents. */
  kind: 'breach' | 'vent';
  /** Size multiplier. */
  scale: number;
  /** Phase offset 0..1. */
  phase: number;
  /** Cycles per second (slow drift). */
  speed: number;
}

let ambientCache: readonly AmbientAnchor[] | null = null;

/**
 * Deterministic anchors for `drawAmbient` (≤ AMBIENT_MAX): the 3 entrance breaches,
 * up to 3 smoldering blocked cells and 2 outside vents. Cached after first build.
 */
export function ambientAnchors(): readonly AmbientAnchor[] {
  if (ambientCache) return ambientCache;
  const list: AmbientAnchor[] = [];
  const markers = entryMarkers();
  for (let i = 0; i < markers.length && list.length < AMBIENT_MAX; i += 1) {
    const m = markers[i];
    list.push({
      x: m.center.x - m.dir.x * 0.3,
      y: m.center.y - m.dir.y * 0.3,
      z: 0.05,
      kind: 'breach',
      scale: 1.0 + (i % 2) * 0.08,
      phase: (hash01(i + 3, 11, 5) * 0.9 + 0.05) % 1,
      speed: 1 / 15 + i * 0.004,
    });
  }
  // Smoldering blocked cells (row-major, hash-selected).
  let vents = 0;
  for (let y = 0; y < GRID_H && vents < 3 && list.length < AMBIENT_MAX; y += 1) {
    for (let x = 0; x < GRID_W && vents < 3 && list.length < AMBIENT_MAX; x += 1) {
      if (getTileKind(x, y) !== 'blocked') continue;
      if (hash01(x, y, 131) < 0.6) continue;
      list.push({
        x: x + 0.5,
        y: y + 0.5,
        z: 0.4,
        kind: 'vent',
        scale: 0.72 + hash01(x, y, 137) * 0.24,
        phase: hash01(x, y, 139),
        speed: 1 / 17 + hash01(x, y, 141) * 0.012,
      });
      vents += 1;
    }
  }
  // Two outside hero sources (wreck hulk + collapsed wall).
  const outside: ReadonlyArray<readonly [number, number, number, number]> = [
    [HERO_WRECK.x, HERO_WRECK.y, 0.95, 0.27],
    [HERO_WALL.x + 0.35, HERO_WALL.y + 0.15, 0.95, 0.66],
  ];
  for (const o of outside) {
    if (list.length >= AMBIENT_MAX) break;
    list.push({ x: o[0], y: o[1], z: 0.02, kind: 'vent', scale: o[2], phase: o[3], speed: 1 / 16 });
  }
  ambientCache = list;
  return ambientCache;
}

/** Scratch point for allocation-free ambient projection. */
const ambientPt: Vec2 = { x: 0, y: 0 };
const AMB_SMOKE_HEX = mixHex(THERMAL.bgMid, THERMAL.coolGray, 0.64);
const AMB_SOOT_HEX = THERMAL.ink;
const AMB_EMBER_HEX = THERMAL.crimson;
const AMB_EMBER_DIM_HEX = THERMAL.crimsonDim;

/* ------------------------------------------------------------------ */
/* TerrainRenderer                                                      */
/* ------------------------------------------------------------------ */

export type CanvasFactory = () => HTMLCanvasElement | null;

/**
 * Owns the offscreen terrain cache. The cache is painted once per
 * projection/viewport (dpr clamped to ≤ 2) and blitted with a single
 * `drawImage` per frame. `drawAmbient` adds cheap animated smoke/ember wisps
 * (called after `draw`, before decals); it is static when `reducedMotion`.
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

  /**
   * Cheap animated ambient layer: drifting smoke wisps + sparse embers anchored to
   * tile positions (≤ AMBIENT_MAX anchors, simple ellipses only, deterministic and
   * allocation-free per frame). Static when `reducedMotion` is true. Subtle enough
   * to sit between the terrain blit and ground decals.
   */
  drawAmbient(ctx: CanvasRenderingContext2D, proj: Projection, timeSec: number, reducedMotion = false): void {
    if (!ctx || typeof ctx.ellipse !== 'function' || !proj) return;
    if (typeof proj.projectInto !== 'function' || typeof proj.project !== 'function') return;
    const tp = proj.tilePx;
    if (!(tp > 0) || !Number.isFinite(tp)) return;
    const vw = proj.viewW;
    const vh = proj.viewH;
    const t = Number.isFinite(timeSec) ? timeSec : 0;
    const anchors = ambientAnchors();

    ctx.save();
    try {
      ctx.lineCap = 'butt';
      for (let i = 0; i < anchors.length; i += 1) {
        const a = anchors[i];
        proj.projectInto(ambientPt, a.x, a.y, 0);
        const bx = ambientPt.x;
        const by = ambientPt.y;
        if (!Number.isFinite(bx) || !Number.isFinite(by)) continue;
        const margin = tp * 2.4 * a.scale;
        if (bx < -margin || bx > vw + margin || by < -margin * 2.6 || by > vh + margin) continue;

        const sc = a.scale;
        const baseY = by - tp * 0.08 * sc;

        // 1) Dark soot core puffs (2 low ellipses) for volume against dark ground.
        ctx.fillStyle = AMB_SOOT_HEX;
        for (let k = 0; k < 2; k += 1) {
          let p = reducedMotion ? 0.26 + k * 0.3 : (t * a.speed + a.phase + k * 0.41) % 1;
          p = ((p % 1) + 1) % 1;
          const wob = Math.sin((reducedMotion ? 1.1 : t * 0.55) + k * 1.9 + a.phase * TAU);
          const rx = tp * sc * (0.11 + p * 0.19);
          ctx.globalAlpha = 0.05 + 0.05 * (1 - p);
          ctx.beginPath();
          ctx.ellipse(bx + tp * sc * (p * 0.3 + wob * 0.05 - 0.03), baseY - tp * sc * (0.05 + p * 0.95), rx, rx * 0.74, 0, 0, TAU);
          ctx.fill();
        }

        // 2) Drifting smoke wisps (3 puffs ascending & widening, fading out).
        ctx.fillStyle = AMB_SMOKE_HEX;
        for (let k = 0; k < 3; k += 1) {
          let p = reducedMotion ? 0.22 + k * 0.27 : (t * a.speed + a.phase + k / 3) % 1;
          p = ((p % 1) + 1) % 1;
          const wob = Math.sin((reducedMotion ? 0.9 : t * 0.6) + k * 2.1 + a.phase * TAU);
          const rx = tp * sc * (0.11 + p * 0.33);
          const ry = rx * 0.74;
          const px = bx + tp * sc * (p * 0.5 + wob * 0.14 * (0.35 + p));
          const py = baseY - tp * sc * (0.1 + p * 1.28);
          const alpha = (1 - p) * (0.068 + 0.06 * Math.min(1, p * 4));
          ctx.globalAlpha = alpha;
          ctx.beginPath();
          ctx.ellipse(px, py, rx, ry, 0, 0, TAU);
          ctx.fill();
        }

        // 3) Sparse embers rising from vents & breaches (crimson, subtle).
        if (a.kind === 'vent' || i % 2 === 0) {
          for (let k = 0; k < 2; k += 1) {
            let p = reducedMotion ? 0.35 + k * 0.3 : (t * a.speed * 2.1 + a.phase * 1.7 + k * 0.47) % 1;
            p = ((p % 1) + 1) % 1;
            const wob = Math.sin((reducedMotion ? 0.7 : t * 0.9) + k * 2.6 + a.phase * 9);
            const ex = bx + tp * sc * (p * 0.24 + wob * 0.13 - 0.04);
            const ey = baseY - tp * sc * (0.2 + p * 1.05);
            const er = Math.max(1, tp * 0.016 * sc * (1 - p * 0.35));
            ctx.fillStyle = k === 0 ? AMB_EMBER_HEX : AMB_EMBER_DIM_HEX;
            ctx.globalAlpha = (1 - p) * 0.56 * (0.6 + 0.4 * Math.sin(p * 19 + a.phase * 11) * 0.5 + 0.2);
            ctx.beginPath();
            ctx.ellipse(ex, ey, er, er, 0, 0, TAU);
            ctx.fill();
          }
        }
      }
      ctx.globalAlpha = 1;
    } finally {
      ctx.restore();
    }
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
