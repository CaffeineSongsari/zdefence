/**
 * Shared low-level canvas helpers for the character team (infected rigs,
 * survivor defenders, thermal cores / muzzle flashes).
 *
 * Palette: warm-neutral thermal feed (concept redesign 「열영상 포드 피드」).
 * Everything here is warm gray / off-white — no cool blue-grays, no crimson.
 * Crimson heat spots / rings belong to the infected renderer only; survivors
 * read as bright hot human silhouettes.
 *
 * Rules honoured by every helper in this file:
 * - No save()/restore() inside: callers own canvas state and wrap each layer in
 *   save()/restore(). Helpers set fillStyle / strokeStyle / lineWidth / lineCap
 *   directly on `ctx` and leave them mutated.
 * - No ctx.filter, no shadowBlur/shadowColor, no gradients, no Path2D, no
 *   external assets, no per-frame arrays.
 * - Non-finite inputs are tolerated: a helper skips drawing instead of passing
 *   NaN to the canvas.
 */

export const THERMAL = {
  /** Ground contact shadow: pure black, 0.50 opacity. */
  shadow: 'rgba(0,0,0,0.5)',
  /** Default ground halo: warm white, 0.14 opacity. */
  halo: 'rgba(244,240,230,0.14)',
  /** Dim warm gray (far limbs, secondary detail). */
  dim: '#a8a5a0',
  /** Main warm off-white body tone. */
  body: '#e2dfd8',
  /** Hot highlight / bright core, warm white. */
  hot: '#fffdf6',
  /** Deep muted warm umber-gray (no crimson here; infected accents live in characterEnemies). */
  blood: '#6a5f57',
  /** Pale warm bone gray. */
  bone: '#d8cfc4',
} as const;

const TAU = Math.PI * 2;
const BLACK_PREFIX = 'rgba(0,0,0,';
/** Warm-white halo / glow colour (244, 240, 230). */
const WARM_PREFIX = 'rgba(244,240,230,';
/** Hottest warm-white core colour (255, 253, 246). */
const HOT_PREFIX = 'rgba(255,253,246,';
const SHADOW_ALPHA = 0.5;

/** Round an alpha (0..1) to 3 decimals for compact rgba strings. */
function roundAlpha(a: number): number {
  return Math.round(clamp01(a) * 1000) / 1000;
}

function black(alpha: number): string {
  return `${BLACK_PREFIX}${roundAlpha(alpha)})`;
}

/**
 * Warm-white rgba string (244, 240, 230, alpha). Alpha is clamped to 0..1 and
 * rounded to 3 decimals; non-finite alpha → 0 (fully transparent).
 */
export function warmWhite(alpha: number): string {
  return `${WARM_PREFIX}${roundAlpha(alpha)})`;
}

function hotWhite(alpha: number): string {
  return `${HOT_PREFIX}${roundAlpha(alpha)})`;
}

/**
 * Apply an alpha to an arbitrary CSS colour string (hex, rgb(), rgba()).
 * Unknown formats fall back to translucent warm white.
 */
function colorWithAlpha(color: string, alpha: number): string {
  const c = color.trim();
  const a = roundAlpha(alpha);
  if (c.charCodeAt(0) === 35 /* # */) {
    if (c.length === 7 || c.length === 9) {
      const r = parseInt(c.slice(1, 3), 16);
      const g = parseInt(c.slice(3, 5), 16);
      const b = parseInt(c.slice(5, 7), 16);
      if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
        return `rgba(${r},${g},${b},${a})`;
      }
    } else if (c.length === 4) {
      const r = parseInt(c.charAt(1) + c.charAt(1), 16);
      const g = parseInt(c.charAt(2) + c.charAt(2), 16);
      const b = parseInt(c.charAt(3) + c.charAt(3), 16);
      if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
        return `rgba(${r},${g},${b},${a})`;
      }
    }
    return warmWhite(alpha);
  }
  const m = /^rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)/i.exec(c);
  if (m) {
    return `rgba(${Number(m[1])},${Number(m[2])},${Number(m[3])},${a})`;
  }
  return warmWhite(alpha);
}

/** Clamp `v` into [lo, hi]; non-finite `v` falls back to `lo` (or 0). */
export function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return Number.isFinite(lo) ? lo : 0;
  return v < lo ? lo : v > hi ? hi : v;
}

/** Clamp `v` into [0, 1]; non-finite values return 0. */
export function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/** Linear interpolation `a + (b - a) * t`; non-finite `t` is treated as 0. */
export function lerp(a: number, b: number, t: number): number {
  const tt = Number.isFinite(t) ? t : 0;
  return a + (b - a) * tt;
}

/**
 * Filled dark ground-contact ellipse centered on (x, y).
 * `alpha` (default 1) scales THERMAL.shadow's 0.50 opacity.
 */
export function drawGroundShadow(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  rx: number,
  ry: number,
  alpha = 1,
): void {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  const a = SHADOW_ALPHA * clamp01(alpha);
  if (!(rx > 0) || !(ry > 0) || !Number.isFinite(rx) || !Number.isFinite(ry) || a <= 0.0005) return;
  ctx.fillStyle = black(a);
  ctx.beginPath();
  ctx.ellipse(x, y, rx, ry, 0, 0, TAU);
  ctx.fill();
}

/**
 * Soft warm-white contact halo: three concentric translucent ellipses
 * (wide faint outer, mid bloom, brighter inner). Outer/mid layers are kept
 * low-contrast and slightly tightened so the stack reads as a soft heat pool
 * rather than discrete discs. With `color` the same alpha ramp is applied to
 * that colour instead of warm white.
 */
export function drawGroundHalo(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  rx: number,
  ry: number,
  intensity: number,
  color?: string,
): void {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  const k = clamp01(intensity);
  if (!(rx > 0) || !(ry > 0) || !Number.isFinite(rx) || !Number.isFinite(ry) || k <= 0.0005) return;
  const custom = typeof color === 'string' && color.length > 0;
  // Outer faint pool (very low alpha, slightly smaller footprint).
  ctx.fillStyle = custom ? colorWithAlpha(color as string, 0.036 * k) : warmWhite(0.036 * k);
  ctx.beginPath();
  ctx.ellipse(x, y, rx * 0.92, ry * 0.92, 0, 0, TAU);
  ctx.fill();
  // Mid bloom.
  ctx.fillStyle = custom ? colorWithAlpha(color as string, 0.068 * k) : warmWhite(0.068 * k);
  ctx.beginPath();
  ctx.ellipse(x, y, rx * 0.68, ry * 0.68, 0, 0, TAU);
  ctx.fill();
  // Inner warmer core.
  ctx.fillStyle = custom ? colorWithAlpha(color as string, 0.105 * k) : warmWhite(0.105 * k);
  ctx.beginPath();
  ctx.ellipse(x, y, rx * 0.44, ry * 0.44, 0, 0, TAU);
  ctx.fill();
}

/**
 * Single round-capped stroke between two points (limbs, rifle parts, rays).
 * Uses the current transform. Degenerate (zero-length) capsules become a disc.
 */
export function strokeCapsule(
  ctx: CanvasRenderingContext2D,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  width: number,
  color?: string,
): void {
  if (
    !Number.isFinite(ax) ||
    !Number.isFinite(ay) ||
    !Number.isFinite(bx) ||
    !Number.isFinite(by) ||
    !(width > 0) ||
    !Number.isFinite(width)
  ) {
    return;
  }
  const stroke = typeof color === 'string' && color.length > 0 ? color : THERMAL.body;
  if (Math.abs(ax - bx) < 1e-6 && Math.abs(ay - by) < 1e-6) {
    fillDisc(ctx, ax, ay, width * 0.5, stroke);
    return;
  }
  ctx.strokeStyle = stroke;
  ctx.lineWidth = width;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(ax, ay);
  ctx.lineTo(bx, by);
  ctx.stroke();
}

/** Filled circle with an optional fill colour (defaults to THERMAL.body). */
export function fillDisc(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  r: number,
  color?: string,
): void {
  if (!Number.isFinite(x) || !Number.isFinite(y) || !(r > 0) || !Number.isFinite(r)) return;
  ctx.fillStyle = typeof color === 'string' && color.length > 0 ? color : THERMAL.body;
  ctx.beginPath();
  ctx.arc(x, y, r, 0, TAU);
  ctx.fill();
}

/* ------------------------------------------------------------------ */
/* Deterministic mottle / stipple dabs (batched, zero allocations)      */
/* ------------------------------------------------------------------ */

function hashMottle(i: number, seed: number): number {
  let h = Math.imul(i + 1, 374761393) ^ Math.imul(seed | 0, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/**
 * Scatter `count` (clamped 0..64) small organic dabs inside an ellipse
 * (cx, cy, rx, ry, rotated by `rot` radians in the current transform space).
 * Deterministic from `seed`; all dabs are batched into a single path + one
 * fill() (no arrays, no save/restore, no gradients). Skip on non-finite data.
 */
export function drawMottle(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  seed: number,
  count: number,
  size: number,
  color: string,
  rot = 0,
): void {
  if (
    !Number.isFinite(cx) ||
    !Number.isFinite(cy) ||
    !(rx > 0) ||
    !(ry > 0) ||
    !Number.isFinite(rx) ||
    !Number.isFinite(ry) ||
    !(size > 0) ||
    !Number.isFinite(size) ||
    typeof color !== 'string' ||
    color.length === 0
  ) {
    return;
  }
  const n = Number.isFinite(count) ? Math.min(64, Math.max(0, Math.floor(count))) : 0;
  if (n === 0) return;
  const s = Number.isFinite(seed) ? Math.floor(seed * 1000) | 0 : 0;
  const r = Number.isFinite(rot) ? rot : 0;
  const cr = Math.cos(r);
  const sr = Math.sin(r);
  ctx.fillStyle = color;
  ctx.beginPath();
  for (let i = 0; i < n; i++) {
    const a = hashMottle(i * 4 + 1, s) * TAU;
    const rad = Math.sqrt(hashMottle(i * 4 + 2, s));
    const dx = Math.cos(a) * rad * rx;
    const dy = Math.sin(a) * rad * ry;
    const px = cx + dx * cr - dy * sr;
    const py = cy + dx * sr + dy * cr;
    const dab = size * (0.55 + 0.7 * hashMottle(i * 4 + 3, s));
    ctx.moveTo(px + dab, py);
    ctx.arc(px, py, dab, 0, TAU);
  }
  ctx.fill();
}

/**
 * Warm white-hot thermal core: four concentric discs (faint warm halo, mid
 * bloom, bright ring, hot warm-white centre) with a subtle time/seed pulse.
 * No gradients; colour stays warm-neutral even at peak intensity.
 */
export function drawThermalCore(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  radius: number,
  intensity: number,
  time: number,
  seed = 0,
): void {
  if (!Number.isFinite(x) || !Number.isFinite(y) || !(radius > 0) || !Number.isFinite(radius)) return;
  const k = clamp01(intensity);
  if (k <= 0.0005) return;
  const t = Number.isFinite(time) ? time : 0;
  const s = Number.isFinite(seed) ? seed : 0;
  const pulse = 1 + 0.07 * Math.sin(t * 3.4 + s * 1.7);
  // Outer faint warm halo.
  ctx.fillStyle = warmWhite(0.09 * k);
  ctx.beginPath();
  ctx.arc(x, y, radius * 2.15 * pulse, 0, TAU);
  ctx.fill();
  // Mid bloom.
  ctx.fillStyle = warmWhite(0.3 * k);
  ctx.beginPath();
  ctx.arc(x, y, radius * 1.42 * pulse, 0, TAU);
  ctx.fill();
  // Bright ring.
  ctx.fillStyle = hotWhite(0.5 + 0.28 * k);
  ctx.beginPath();
  ctx.arc(x, y, radius * 0.94 * pulse, 0, TAU);
  ctx.fill();
  // White-hot centre (warm white, never cool).
  ctx.fillStyle = hotWhite(0.68 + 0.32 * k);
  ctx.beginPath();
  ctx.arc(x, y, radius * 0.56, 0, TAU);
  ctx.fill();
}

/**
 * Muzzle flash: outer and inner star/cross strokes plus a bright warm-white
 * centre disc. `angle` is the barrel direction in the caller's current
 * transform space; `size` is the flash radius scale; `alpha` (0..1) scales
 * every layer. No cool whites, no gradients.
 */
export function drawMuzzleFlash(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  angle: number,
  size: number,
  alpha: number,
): void {
  if (!Number.isFinite(x) || !Number.isFinite(y) || !(size > 0) || !Number.isFinite(size)) return;
  const a = clamp01(alpha);
  if (a <= 0.0005) return;
  const ang = Number.isFinite(angle) ? angle : 0;
  const ca = Math.cos(ang);
  const sa = Math.sin(ang);
  const px = -sa;
  const py = ca;

  // Outer cross: long forward spike + perpendicular side spikes (warm, dimmer).
  ctx.lineCap = 'round';
  ctx.strokeStyle = warmWhite(0.55 * a);
  ctx.lineWidth = size * 0.22;
  ctx.beginPath();
  ctx.moveTo(x + ca * size * 0.1, y + sa * size * 0.1);
  ctx.lineTo(x + ca * size * 1.75, y + sa * size * 1.75);
  ctx.moveTo(x + px * size * 0.75, y + py * size * 0.75);
  ctx.lineTo(x - px * size * 0.75, y - py * size * 0.75);
  ctx.stroke();

  // Inner star: side spikes + two diagonal spikes (hotter, shorter).
  const k = 0.7071;
  const d1x = (ca + px) * k;
  const d1y = (sa + py) * k;
  const d2x = (ca - px) * k;
  const d2y = (sa - py) * k;
  ctx.strokeStyle = hotWhite(0.95 * a);
  ctx.lineWidth = size * 0.2;
  ctx.beginPath();
  ctx.moveTo(x + px * size * 0.95, y + py * size * 0.95);
  ctx.lineTo(x - px * size * 0.95, y - py * size * 0.95);
  ctx.moveTo(x - d1x * size * 0.55, y - d1y * size * 0.55);
  ctx.lineTo(x + d1x * size * 0.55, y + d1y * size * 0.55);
  ctx.moveTo(x - d2x * size * 0.55, y - d2y * size * 0.55);
  ctx.lineTo(x + d2x * size * 0.55, y + d2y * size * 0.55);
  ctx.stroke();

  // Warm-white-hot centre.
  ctx.fillStyle = hotWhite(a);
  ctx.beginPath();
  ctx.arc(x, y, size * 0.42, 0, TAU);
  ctx.fill();
}
