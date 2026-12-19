/**
 * 잔열: AFTERHEAT — procedural infected (enemy) figure renderer ("thermal pod feed").
 *
 * Draws one infected at its ground position in the main canvas and (optionally)
 * in the low-res glow layer. Skeleton joints come from the rig solver
 * (`SolvedRig`, local body units, y-up); facing is applied here via
 * `translate(bx, by); scale(scale * facing, -scale)` so every local drawing call
 * is in body units and y-up. Contact shadow and ground halo are drawn in screen
 * px before that transform.
 *
 * Art direction (concept redesign):
 *  - Main layer: organic pale warm-gray meat masses (`#d6d6d2` / `#efede6` /
 *    `#f7f4ec` highlights, `#a9a7a1` mid, `#5c5b57` dark) layered dark base ->
 *    mid -> pale core -> ridge highlights, soft heat bleed, deep warm crevices,
 *    stipple/mottle texture, bulbous joints, clawed hands/toes, and a soft dark
 *    under-silhouette so dense packs still read. No neon-white body strokes.
 *  - Crimson / rose red family (`#e23a52`, `#ff4d66`, `#8e1f31`) is reserved for
 *    deterministic target-marked creatures (~47% by id+type): irregular wobbly
 *    rings + layered heat spots. Stumps use a dark crimson-maroon cap + bone.
 *  - Glow layer stays thin (FB-13): small ground halo, dim centerlines, small
 *    white-only hot cores/accents. No body fills, no red, alpha <= 0.9.
 *  - No gradients, no filters, no shadowBlur, no Path2D, no per-frame arrays.
 */
import type { Enemy, EnemyType } from '../game/types';
import type { CharacterDrawContext, EnemyVisualState } from './characterTypes';
import {
  decideRigPlan,
  getFigureHeightPx,
  getRigProportions,
  solveRig,
} from './rig';
import type { AttackStyle, RigPlan, RigPose, RigProportions, SolvedRig } from './rigTypes';

const TAU = Math.PI * 2;
const WHITE = '#ffffff';

/* ---- Ground layer (FB-13 caps/attenuation reverted; constants unchanged) ---- */
const C_SHADOW = 'rgba(0,0,0,0.46)';
const C_SHADOW_LOW = 'rgba(0,0,0,0.38)';
const C_HALO_1 = 'rgba(255,255,255,0.03)';
const C_HALO_2 = 'rgba(255,255,255,0.055)';
const C_HALO_LOW1 = 'rgba(255,255,255,0.045)';
const C_HALO_LOW2 = 'rgba(255,255,255,0.08)';

/* ---- Main-layer flesh palette: warm light-gray body, dark crevices ---- */
const C_BODY = '#c9c7c0';
const C_BODY_HI = '#cfcdc6';
const C_BODY_TOP = '#eae7df';
const C_BODY_DOT = '#efede6';
const C_BACK = '#55534f';
const C_SHADE = '#8b8983';
const C_SHADE2 = '#6f6d68';
/** Soft warm heat bleed / crawl aura / haste streaks. */
const C_HEAT_BLEED = '#f0e7d8';
/** Soft dark warm under-silhouette (expanded ~0.04 units, alpha ~0.72). */
const C_UNDER = 'rgba(10,10,9,0.72)';
const OUTLINE_W = 0.04;
/** Deepest crevices, maw gap, chest cavity, colossus torn cavity. */
const C_GAP = 'rgba(8,8,7,0.9)';
/** Irregular belly / rib / back mottle shadows (also blends to ~#6a6863 over body). */
const C_SHADOW_SOFT = 'rgba(12,12,11,0.5)';
/** Joint creases, skin folds, rib slits, scratches. */
const C_CREASE = 'rgba(10,10,9,0.75)';
const C_CREVICE_SOFT = 'rgba(14,13,12,0.68)';
const C_STIPPLE_DARK = 'rgba(30,28,25,0.58)';
const C_STIPPLE_LIGHT = 'rgba(242,239,231,0.46)';
/** Tiny hotspots only (ember / throat / hit glints). */
const C_HOT = '#fffdf5';
const C_HOT2 = '#f2f0e9';

/* ---- Crimson / rose red family: target-marked creatures only (main layer) ---- */
const C_RED_DEEP = '#8e1f31';
const C_RED_POOL = '#7a1a29';
const C_RED_MID = '#b52b42';
const C_RED_BRIGHT = '#e23a52';
const C_RED_HOT = '#ff4d66';
const RED_MARK_RATE = 0.53;

/* ---- Severed stumps: crimson-maroon cap + warm bone (allowed on anyone) ---- */
const C_STUMP = '#6e2630';
const C_STUMP_DARK = '#42151b';
const C_BONE = '#cdbfb6';

/* ------------------------------------------------------------------ */
/* Small scalar / drawing helpers                                      */
/* ------------------------------------------------------------------ */

function fin(v: unknown, fb: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fb;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function pos(v: unknown, fb: number, min: number): number {
  const n = typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fb;
  return n < min ? min : n;
}

function hash01(n: number): number {
  const s = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return s - Math.floor(s);
}

function okV(v: { x: number; y: number } | null | undefined): boolean {
  return !!v && Number.isFinite(v.x) && Number.isFinite(v.y);
}

function skeletonOk(sk: SolvedRig | null | undefined): sk is SolvedRig {
  if (!sk || typeof sk !== 'object') return false;
  return (
    okV(sk.pelvis) &&
    okV(sk.spine) &&
    okV(sk.head) &&
    okV(sk.jaw) &&
    okV(sk.shoulderL) &&
    okV(sk.elbowL) &&
    okV(sk.handL) &&
    okV(sk.shoulderR) &&
    okV(sk.elbowR) &&
    okV(sk.handR) &&
    okV(sk.hipL) &&
    okV(sk.kneeL) &&
    okV(sk.footL) &&
    okV(sk.hipR) &&
    okV(sk.kneeR) &&
    okV(sk.footR) &&
    okV(sk.core) &&
    okV(sk.headCenter) &&
    Number.isFinite(sk.torsoAngle) &&
    Number.isFinite(sk.headAngle)
  );
}

function makeFallbackPose(props: RigProportions): RigPose {
  return {
    rootX: 0,
    rootY: pos(props ? props.pelvisY : undefined, 0.5, 0.05),
    torso: 0.14,
    neck: 0,
    headTilt: 0,
    jaw: 0.3,
    upperArmL: -0.5,
    foreArmL: -0.3,
    upperArmR: 0.4,
    foreArmR: 0.2,
    thighL: -0.2,
    shinL: -0.1,
    thighR: 0.2,
    shinR: 0.1,
    shrugL: 0,
    shrugR: 0,
  };
}

/** multi-subpath arc without a radial connector line. */
function arcSub(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  r: number,
  a0: number,
  a1: number,
): void {
  ctx.moveTo(x + Math.cos(a0) * r, y + Math.sin(a0) * r);
  ctx.arc(x, y, r, a0, a1);
}

function fillEll(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  rx: number,
  ry: number,
  rot: number,
  color: string,
): void {
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.ellipse(x, y, rx, ry, rot, 0, TAU);
  ctx.fill();
}

function fillDot(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  r: number,
  color: string,
): void {
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(x, y, r, 0, TAU);
  ctx.fill();
}

/** capsule (round-capped segment). Caller sets lineCap='round' once. */
function seg(
  ctx: CanvasRenderingContext2D,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  w: number,
  color: string,
): void {
  if (!(w > 0)) return;
  ctx.strokeStyle = color;
  ctx.lineWidth = w;
  ctx.beginPath();
  ctx.moveTo(ax, ay);
  ctx.lineTo(bx, by);
  ctx.stroke();
}

/** two joined segments in a single path/stroke. */
function stroke2(
  ctx: CanvasRenderingContext2D,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  w: number,
  color: string,
): void {
  if (!(w > 0)) return;
  ctx.strokeStyle = color;
  ctx.lineWidth = w;
  ctx.beginPath();
  ctx.moveTo(ax, ay);
  ctx.lineTo(bx, by);
  ctx.moveTo(bx, by);
  ctx.lineTo(cx, cy);
  ctx.stroke();
}

/**
 * thigh + shin + foot tick in one path/stroke. The foot direction follows the
 * shin when it is trailing/horizontal (crawl, quad hind legs) and turns into a
 * forward-pointing foot when the shin is vertical (biped stance).
 */
function strokeLeg(
  ctx: CanvasRenderingContext2D,
  hx: number,
  hy: number,
  kx: number,
  ky: number,
  fx: number,
  fy: number,
  w: number,
  color: string,
): void {
  if (!(w > 0)) return;
  ctx.strokeStyle = color;
  ctx.lineWidth = w;
  ctx.beginPath();
  ctx.moveTo(hx, hy);
  ctx.lineTo(kx, ky);
  ctx.lineTo(fx, fy);
  let sdx = fx - kx;
  let sdy = fy - ky;
  const sl = Math.hypot(sdx, sdy);
  if (sl > 1e-5) {
    sdx /= sl;
    sdy /= sl;
  } else {
    sdx = 0;
    sdy = -1;
  }
  const vertical = sdy < 0 ? -sdy : 0;
  // CCW perpendicular: straight-down shin (0,-1) => forward (1,0).
  let fdx = -sdy * vertical + sdx * (1 - vertical);
  let fdy = sdx * vertical + sdy * (1 - vertical);
  const fl0 = Math.hypot(fdx, fdy);
  if (fl0 > 1e-4) {
    fdx /= fl0;
    fdy /= fl0;
  } else {
    fdx = 1;
    fdy = 0;
  }
  const fl = Math.max(w * 1.9, 0.045);
  ctx.lineTo(fx + fdx * fl, fy + fdy * fl);
  ctx.stroke();
}

function dots2(
  ctx: CanvasRenderingContext2D,
  x1: number,
  y1: number,
  r1: number,
  x2: number,
  y2: number,
  r2: number,
  color: string,
): void {
  ctx.fillStyle = color;
  ctx.beginPath();
  arcSub(ctx, x1, y1, r1, 0, TAU);
  arcSub(ctx, x2, y2, r2, 0, TAU);
  ctx.fill();
}

/** Runner long claws: three splayed spikes extending past the hand. */
function claws(
  ctx: CanvasRenderingContext2D,
  ex: number,
  ey: number,
  hx: number,
  hy: number,
  w: number,
  color: string,
): void {
  let dx = hx - ex;
  let dy = hy - ey;
  const l = Math.hypot(dx, dy);
  if (l > 1e-5) {
    dx /= l;
    dy /= l;
  } else {
    dx = 1;
    dy = 0;
  }
  const px = -dy;
  const py = dx;
  const len = Math.max(w * 3.0, 0.07);
  ctx.strokeStyle = color;
  ctx.lineWidth = Math.max(0.012, w * 0.5);
  ctx.beginPath();
  for (let k = -1; k <= 1; k++) {
    const sp = k * 0.48;
    const ux = dx + px * sp;
    const uy = dy + py * sp;
    const cl = len * (k === 0 ? 1.15 : 0.88);
    ctx.moveTo(hx + px * k * w * 0.45, hy + py * k * w * 0.45);
    ctx.lineTo(hx + ux * cl, hy + uy * cl);
  }
  ctx.stroke();
}

/** Ragged dark crack ticks + hanging strip on a damaged limb segment. */
function damageTicks(
  ctx: CanvasRenderingContext2D,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  w: number,
): void {
  let dx = bx - ax;
  let dy = by - ay;
  const l = Math.hypot(dx, dy);
  if (l < 1e-4) {
    dx = 0;
    dy = -1;
  } else {
    dx /= l;
    dy /= l;
  }
  const px = -dy;
  const py = dx;
  const hw = Math.max(0.02, w * 0.85);
  ctx.strokeStyle = C_CREVICE_SOFT;
  ctx.lineWidth = Math.max(0.01, w * 0.28);
  ctx.beginPath();
  ctx.moveTo(ax + dx * l * 0.32 + px * hw, ay + dy * l * 0.32 + py * hw);
  ctx.lineTo(ax + dx * l * 0.32 - px * hw, ay + dy * l * 0.32 - py * hw);
  ctx.moveTo(ax + dx * l * 0.68 + px * hw * 0.9, ay + dy * l * 0.68 + py * hw * 0.9);
  ctx.lineTo(ax + dx * l * 0.68 - px * hw * 0.9, ay + dy * l * 0.68 - py * hw * 0.9);
  // hanging strip
  const mx = ax + dx * l * 0.5;
  const my = ay + dy * l * 0.5;
  ctx.moveTo(mx, my);
  ctx.lineTo(mx - 0.012, my - Math.max(w * 1.9, 0.05));
  ctx.stroke();
}

/** Severed limb stump: dark crimson-maroon short cap + ragged edge + warm bone dot. */
function drawStump(
  ctx: CanvasRenderingContext2D,
  jx: number,
  jy: number,
  tx: number,
  ty: number,
  w: number,
  glow: boolean,
): void {
  let dx = tx - jx;
  let dy = ty - jy;
  const dl = Math.hypot(dx, dy);
  if (dl > 1e-5) {
    dx /= dl;
    dy /= dl;
  } else {
    dx = 0;
    dy = -1;
  }
  const len = Math.max(w * 1.0, 0.05);
  const ex = jx + dx * len;
  const ey = jy + dy * len;
  const px = -dy;
  const py = dx;
  if (glow) {
    ctx.strokeStyle = WHITE;
    ctx.fillStyle = WHITE;
    ctx.globalAlpha = 0.3;
    ctx.lineWidth = w * 1.08;
    ctx.beginPath();
    ctx.moveTo(jx, jy);
    ctx.lineTo(ex, ey);
    ctx.stroke();
    ctx.globalAlpha = 0.45;
    ctx.beginPath();
    ctx.arc(ex, ey, Math.max(0.018, w * 0.32), 0, TAU);
    ctx.fill();
    ctx.globalAlpha = 1;
    return;
  }
  // dark crimson-maroon cap
  seg(ctx, jx, jy, ex, ey, w * 1.08, C_STUMP);
  // ragged torn edge
  ctx.strokeStyle = C_STUMP_DARK;
  ctx.lineWidth = Math.max(0.012, w * 0.24);
  ctx.beginPath();
  ctx.moveTo(ex, ey);
  ctx.lineTo(ex + dx * len * 0.42 + px * w * 0.42, ey + dy * len * 0.42 + py * w * 0.42);
  ctx.moveTo(ex, ey);
  ctx.lineTo(ex + dx * len * 0.38 - px * w * 0.46, ey + dy * len * 0.38 - py * w * 0.46);
  ctx.stroke();
  // pale warm bone / bright tissue dot (small so it reads as a cut, not a ball)
  ctx.fillStyle = C_BONE;
  ctx.beginPath();
  ctx.arc(ex, ey, Math.max(0.015, w * 0.28), 0, TAU);
  ctx.fill();
}

/* ------------------------------------------------------------------ */
/* Derived per-frame state (module scratch, zero per-enemy allocation) */
/* ------------------------------------------------------------------ */

interface Fig {
  bx: number;
  by: number;
  jitX: number;
  jitY: number;
  scale: number;
  tilePx: number;
  actorScale: number;
  crowd: number;
  speedNorm: number;
  redMarked: boolean;
  facing: number;
  time: number; // animation clock (0 under reduced motion)
  rm: boolean;
  seed: number;
  phase: number;
  type: EnemyType;

  px: number;
  py: number;
  sx: number;
  sy: number;
  cx: number;
  cy: number;
  hx: number;
  hy: number;
  hcx: number;
  hcy: number;
  jawX: number;
  jawY: number;
  torsoAngle: number;
  headAngle: number;

  tdx: number;
  tdy: number;
  tfx: number;
  tfy: number;
  tbx: number;
  tby: number;
  tlen: number;
  smx: number;
  smy: number;
  topX: number;
  topY: number;

  hux: number;
  huy: number;
  hfx: number;
  hfy: number;

  torsoW: number;
  headW: number;
  headH: number;
  hipW: number;
  armWL: number;
  armWR: number;
  legWL: number;
  legWR: number;

  slx: number;
  sly: number;
  elx: number;
  ely: number;
  hlx: number;
  hly: number;
  srx: number;
  sry: number;
  erx: number;
  ery: number;
  hrx: number;
  hry: number;
  hplx: number;
  hply: number;
  klx: number;
  kly: number;
  flx: number;
  fly: number;
  hprx: number;
  hpry: number;
  krx: number;
  kry: number;
  frx: number;
  fry: number;

  hasLA: boolean;
  hasRA: boolean;
  hasLL: boolean;
  hasRL: boolean;
  intLA: number;
  intRA: number;
  intLL: number;
  intRL: number;

  crawling: boolean;
  writhe: boolean;
  quad: boolean;
  attacking: boolean;
  stunned: boolean;
  burning: boolean;
  slow: boolean;
  haste: boolean;
  enraged: boolean;
  exposed: boolean;
  bossPhase: number;
  screaming: boolean;
  screamAmt: number;
  attackStyle: AttackStyle;

  hit: number;
  attackCycle: number;
  jawGape: number;
  bossPulse: number;
}

const G: Fig = {
  bx: 0,
  by: 0,
  jitX: 0,
  jitY: 0,
  scale: 30,
  tilePx: 64,
  actorScale: 1,
  crowd: 0,
  speedNorm: 0.8,
  redMarked: false,
  facing: 1,
  time: 0,
  rm: false,
  seed: 1,
  phase: 0,
  type: 'walker',
  px: 0,
  py: 0.5,
  sx: 0,
  sy: 0.75,
  cx: 0,
  cy: 0.62,
  hx: 0,
  hy: 0.9,
  hcx: 0,
  hcy: 0.95,
  jawX: 0.05,
  jawY: 0.88,
  torsoAngle: Math.PI / 2,
  headAngle: Math.PI / 2,
  tdx: 0,
  tdy: 1,
  tfx: 1,
  tfy: 0,
  tbx: -1,
  tby: 0,
  tlen: 0.25,
  smx: 0,
  smy: 0.78,
  topX: 0,
  topY: 0.8,
  hux: 0,
  huy: 1,
  hfx: 1,
  hfy: 0,
  torsoW: 0.28,
  headW: 0.18,
  headH: 0.2,
  hipW: 0.2,
  armWL: 0.07,
  armWR: 0.07,
  legWL: 0.08,
  legWR: 0.08,
  slx: 0,
  sly: 0,
  elx: 0,
  ely: 0,
  hlx: 0,
  hly: 0,
  srx: 0,
  sry: 0,
  erx: 0,
  ery: 0,
  hrx: 0,
  hry: 0,
  hplx: 0,
  hply: 0,
  klx: 0,
  kly: 0,
  flx: 0,
  fly: 0,
  hprx: 0,
  hpry: 0,
  krx: 0,
  kry: 0,
  frx: 0,
  fry: 0,
  hasLA: true,
  hasRA: true,
  hasLL: true,
  hasRL: true,
  intLA: 1,
  intRA: 1,
  intLL: 1,
  intRL: 1,
  crawling: false,
  writhe: false,
  quad: false,
  attacking: false,
  stunned: false,
  burning: false,
  slow: false,
  haste: false,
  enraged: false,
  exposed: false,
  bossPhase: 1,
  screaming: false,
  screamAmt: 0,
  attackStyle: 'slam',
  hit: 0,
  attackCycle: 0,
  jawGape: 0.3,
  bossPulse: 0.5,
};

/* ------------------------------------------------------------------ */
/* Ground layer (screen px)                                            */
/* ------------------------------------------------------------------ */

function drawGroundMain(ctx: CanvasRenderingContext2D, g: Fig): void {
  const low = g.crawling;
  const srx = Math.min(
    (g.torsoW * (low ? 0.95 : 1.05) + (low ? 0.13 : 0.16)) * g.scale,
    g.tilePx * (low ? 0.58 : 0.46),
  );
  const sry = srx * (low || g.quad ? 0.3 : 0.36);
  // contact shadow (crawlers: tighter/flatter to the ground)
  ctx.fillStyle = low ? C_SHADOW_LOW : C_SHADOW;
  ctx.beginPath();
  ctx.ellipse(g.bx, g.by + sry * 0.12, srx, sry, 0, 0, TAU);
  ctx.fill();

  // Restrained ground halo: radius capped below neighbour spacing (~0.5 tile)
  // and attenuated further in dense packs so halos never stack into a white pool.
  const hp = g.time === 0 ? 1 : 1 + 0.04 * Math.sin(g.time * 3 + g.seed);
  const hrx =
    Math.min((g.torsoW * (low ? 0.9 : 0.78) + 0.11) * g.scale, g.tilePx * (low ? 0.6 : 0.46)) *
    hp *
    (1 - 0.15 * g.crowd);
  const hry = hrx * (low ? 0.34 : 0.33);
  const att = 1 - 0.6 * g.crowd;
  ctx.globalAlpha = att;
  ctx.fillStyle = low ? C_HALO_LOW1 : C_HALO_1;
  ctx.beginPath();
  ctx.ellipse(g.bx, g.by, hrx, hry, 0, 0, TAU);
  ctx.fill();
  ctx.fillStyle = low ? C_HALO_LOW2 : C_HALO_2;
  ctx.beginPath();
  ctx.ellipse(g.bx, g.by, hrx * 0.58, hry * 0.58, 0, 0, TAU);
  ctx.fill();
  ctx.globalAlpha = 1;
}

function drawGroundGlow(ctx: CanvasRenderingContext2D, g: Fig): void {
  const low = g.crawling;
  const hp = g.time === 0 ? 1 : 1 + 0.03 * Math.sin(g.time * 3 + g.seed);
  // Glow layer halo is smaller and faint; dense packs fade it out almost fully.
  const hrx =
    Math.min((g.torsoW * (low ? 0.95 : 0.82) + 0.1) * g.scale, g.tilePx * (low ? 0.66 : 0.52)) *
    hp *
    (1 - 0.2 * g.crowd);
  const hry = hrx * (low ? 0.34 : 0.33);
  const att = 1 - 0.7 * g.crowd;
  ctx.fillStyle = WHITE;
  ctx.globalAlpha = (low ? 0.075 : 0.055) * att;
  ctx.beginPath();
  ctx.ellipse(g.bx, g.by, hrx, hry, 0, 0, TAU);
  ctx.fill();
  ctx.globalAlpha = (low ? 0.105 : 0.08) * att;
  ctx.beginPath();
  ctx.ellipse(g.bx, g.by, hrx * 0.58, hry * 0.58, 0, 0, TAU);
  ctx.fill();
  ctx.globalAlpha = 1;
}

/* ------------------------------------------------------------------ */
/* Main layer: fused fleshy hunched infected (structural redesign)      */
/* ------------------------------------------------------------------ */

/* Module-level scratch point buffer (zero per-frame allocation). */
const SX = new Float64Array(28);
const SY = new Float64Array(28);

/** Closed smooth quadratic spline through SX[0..n-1]/SY[0..n-1]. */
function smoothClosed(ctx: CanvasRenderingContext2D, n: number): void {
  let mx = (SX[n - 1] + SX[0]) * 0.5;
  let my = (SY[n - 1] + SY[0]) * 0.5;
  ctx.moveTo(mx, my);
  for (let i = 0; i < n; i++) {
    const j = i + 1 === n ? 0 : i + 1;
    const x1 = SX[i];
    const y1 = SY[i];
    mx = (x1 + SX[j]) * 0.5;
    my = (y1 + SY[j]) * 0.5;
    ctx.quadraticCurveTo(x1, y1, mx, my);
  }
}

/** Open smooth quadratic spline through SX[0..n-1]/SY[0..n-1]. */
function smoothOpen(ctx: CanvasRenderingContext2D, n: number): void {
  if (n < 2) return;
  ctx.moveTo(SX[0], SY[0]);
  if (n === 2) {
    ctx.lineTo(SX[1], SY[1]);
    return;
  }
  if (n === 3) {
    ctx.quadraticCurveTo(SX[1], SY[1], SX[2], SY[2]);
    return;
  }
  ctx.quadraticCurveTo(SX[1], SY[1], (SX[1] + SX[2]) * 0.5, (SY[1] + SY[2]) * 0.5);
  for (let i = 2; i < n - 1; i++) {
    const mx = (SX[i] + SX[i + 1]) * 0.5;
    const my = (SY[i] + SY[i + 1]) * 0.5;
    ctx.quadraticCurveTo(SX[i], SY[i], mx, my);
  }
  ctx.quadraticCurveTo(SX[n - 1], SY[n - 1], SX[n - 1], SY[n - 1]);
}

/** Build the ONE fused torso silhouette (pelvis/belly/chest/shoulders/hump/neck/back)
 *  into SX/SY with optional radial expansion, offset and scaling. Returns count. */
function buildTorso(
  g: Fig,
  expand: number,
  offF: number,
  offU: number,
  k: number,
): number {
  const type = g.type;
  const W = g.torsoW;
  const L = g.tlen;
  const px = g.px;
  const py = g.py;
  const tfx = g.tfx;
  const tfy = g.tfy;
  const tbx = g.tbx;
  const tby = g.tby;
  const tdx = g.tdx;
  const tdy = g.tdy;
  const topX = g.topX;
  const topY = g.topY;
  const bellyK =
    type === 'runner' ? 0.74 : type === 'screamer' ? 0.7 : type === 'brute' ? 1.12 : type === 'colossus' ? 1.16 : 1;
  const humpK =
    type === 'runner' ? 0.78 : type === 'screamer' ? 0.72 : type === 'brute' ? 1.08 : type === 'colossus' ? 1.16 : 1;
  const backK =
    type === 'runner' ? 0.42 : type === 'screamer' ? 0.4 : type === 'brute' ? 0.56 : type === 'colossus' ? 0.58 : 0.52;
  const sRK = type === 'brute' ? 1.5 : type === 'colossus' ? 1.22 : 1;
  // When the torso nears horizontal (quad sprint / crawl) trim the perpendicular
  // belly/hump/back bulge by up to 12% so raised hips and limbs read more human-quadruped.
  const horiz = clamp01((Math.abs(tdx) - 0.4) / 0.4);
  const pb = 1 - 0.12 * horiz;
  const bellyEff = bellyK * pb;
  const backEff = backK * pb;
  const humpOff = (0.16 + 0.3 * humpK) * pb;
  let n = 0;
  // 0: front pelvis / groin (narrower hips for top-heavy hunched silhouette)
  SX[n] = px + tfx * W * 0.21 * pb - tdx * W * 0.04;
  SY[n] = py + tfy * W * 0.21 * pb - tdy * W * 0.04;
  n++;
  // 1: sagging belly bulge (front-lower)
  SX[n] = px + tfx * W * 0.41 * bellyEff + tdx * L * 0.24;
  SY[n] = py + tfy * W * 0.41 * bellyEff + tdy * L * 0.24;
  n++;
  // 2: lower ribs / chest front
  SX[n] = px + tfx * W * 0.44 * pb + tdx * L * 0.56;
  SY[n] = py + tfy * W * 0.44 * pb + tdy * L * 0.56;
  n++;
  // 3: front shoulder (near shoulderR; brute/colossus bulge far forward/up)
  SX[n] = g.srx + tfx * W * 0.17 * sRK * pb + tdx * W * 0.1;
  SY[n] = g.sry + tfy * W * 0.17 * sRK * pb + tdy * W * 0.1;
  n++;
  if (type === 'brute' || type === 'colossus') {
    // extra massive shoulder crest (brute's swollen right shoulder/hump)
    const b = (type === 'brute' ? 0.34 : 0.22) * pb;
    const u = type === 'brute' ? 0.24 : 0.16;
    SX[n] = g.srx + tfx * W * b + tdx * W * u;
    SY[n] = g.sry + tfy * W * b + tdy * W * u;
    n++;
  }
  // rounded shoulder / neck-base top (front of spine top — no tall hood peak)
  SX[n] = topX + tfx * W * 0.11 * pb + tdx * W * 0.06;
  SY[n] = topY + tfy * W * 0.11 * pb + tdy * W * 0.06;
  n++;
  // back-shoulder hump peak (follows drooped / raised shoulderL for asymmetric hunch)
  SX[n] = g.slx + tbx * W * humpOff + tdx * W * 0.08 + tfx * W * 0.03 * pb;
  SY[n] = g.sly + tby * W * humpOff + tdy * W * 0.08 + tfy * W * 0.03 * pb;
  n++;
  if (type === 'colossus') {
    // fused upper-back lump
    SX[n] = px + (topX - px) * 0.84 + tbx * W * (backEff * 0.94) + tdx * W * 0.04;
    SY[n] = py + (topY - py) * 0.84 + tby * W * (backEff * 0.94) + tdy * W * 0.04;
    n++;
  }
  // broad upper / mid back
  SX[n] = px + (topX - px) * 0.62 + tbx * W * backEff;
  SY[n] = py + (topY - py) * 0.62 + tby * W * backEff;
  n++;
  if (type === 'colossus') {
    // second fused back mass bulging out mid-back
    SX[n] = px + (topX - px) * 0.36 + tbx * W * (backEff * 1.2);
    SY[n] = py + (topY - py) * 0.36 + tby * W * (backEff * 1.2);
    n++;
  }
  // back pelvis (narrower)
  SX[n] = px - tdx * W * 0.06 + tbx * W * 0.23 * pb;
  SY[n] = py - tdy * W * 0.06 + tby * W * 0.23 * pb;
  n++;
  const cX = px + (topX - px) * 0.48;
  const cY = py + (topY - py) * 0.48;
  for (let i = 0; i < n; i++) {
    const dx = SX[i] - cX;
    const dy = SY[i] - cY;
    const d = Math.hypot(dx, dy) || 1;
    const f = 1 + expand / d;
    SX[i] = cX + dx * f * k + tfx * offF + tdx * offU;
    SY[i] = cY + dy * f * k + tfy * offF + tdy * offU;
  }
  return n;
}

/** Compact 5-anchor hull of the torso for the dark back offset mass and
 *  under-silhouette (fewer curve ops than the full fused silhouette). */
function buildTorsoLite(
  g: Fig,
  expand: number,
  offF: number,
  offU: number,
  k: number,
): number {
  const type = g.type;
  const W = g.torsoW;
  const px = g.px;
  const py = g.py;
  const tfx = g.tfx;
  const tfy = g.tfy;
  const tbx = g.tbx;
  const tby = g.tby;
  const tdx = g.tdx;
  const tdy = g.tdy;
  const topX = g.topX;
  const topY = g.topY;
  const bellyK =
    type === 'runner' ? 0.74 : type === 'screamer' ? 0.7 : type === 'brute' ? 1.12 : type === 'colossus' ? 1.16 : 1;
  const humpK =
    type === 'runner' ? 0.78 : type === 'screamer' ? 0.72 : type === 'brute' ? 1.08 : type === 'colossus' ? 1.16 : 1;
  const horiz = clamp01((Math.abs(tdx) - 0.4) / 0.4);
  const pb = 1 - 0.12 * horiz;
  let n = 0;
  // 0: front pelvis
  SX[n] = px + tfx * W * 0.2 * pb - tdx * W * 0.04;
  SY[n] = py + tfy * W * 0.2 * pb - tdy * W * 0.04;
  n++;
  // 1: front belly / chest mass
  SX[n] = px + (topX - px) * 0.4 + tfx * W * 0.46 * bellyK * pb + tdx * W * 0.04;
  SY[n] = py + (topY - py) * 0.4 + tfy * W * 0.46 * bellyK * pb + tdy * W * 0.04;
  n++;
  // 2: shoulder / top front
  SX[n] = topX + tfx * W * (type === 'brute' ? 0.3 : type === 'colossus' ? 0.22 : 0.16) * pb + tdx * W * 0.05;
  SY[n] = topY + tfy * W * (type === 'brute' ? 0.3 : type === 'colossus' ? 0.22 : 0.16) * pb + tdy * W * 0.05;
  n++;
  // 3: back hump
  SX[n] = g.slx + tbx * W * (0.2 + 0.3 * humpK) * pb + tdx * W * 0.06;
  SY[n] = g.sly + tby * W * (0.2 + 0.3 * humpK) * pb + tdy * W * 0.06;
  n++;
  // 4: back pelvis
  SX[n] = px - tdx * W * 0.05 + tbx * W * 0.3 * pb;
  SY[n] = py - tdy * W * 0.05 + tby * W * 0.3 * pb;
  n++;
  const cX = px + (topX - px) * 0.48;
  const cY = py + (topY - py) * 0.48;
  for (let i = 0; i < n; i++) {
    const dx = SX[i] - cX;
    const dy = SY[i] - cY;
    const d = Math.hypot(dx, dy) || 1;
    const f = 1 + expand / d;
    SX[i] = cX + dx * f * k + tfx * offF + tdx * offU;
    SY[i] = cY + dy * f * k + tfy * offF + tdy * offU;
  }
  return n;
}

/** ONE closed tapered flesh limb from root through joint to wrist/ankle and hand/foot tip. */
function traceLimb(
  ctx: CanvasRenderingContext2D,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  tipX: number,
  tipY: number,
  wRoot: number,
  wMid: number,
  wWrist: number,
  handK: number,
): void {
  let ux = bx - ax;
  let uy = by - ay;
  const ul = Math.hypot(ux, uy) || 1;
  ux /= ul;
  uy /= ul;
  const p1x = -uy;
  const p1y = ux;
  let vx = cx - bx;
  let vy = cy - by;
  const vl = Math.hypot(vx, vy) || 1;
  vx /= vl;
  vy /= vl;
  const p2x = -vy;
  const p2y = vx;
  let mx = p1x + p2x;
  let my = p1y + p2y;
  const ml = Math.hypot(mx, my);
  if (ml > 0.25) {
    mx /= ml;
    my /= ml;
  } else {
    mx = p1x;
    my = p1y;
  }
  const h0 = wRoot * 0.5;
  const hU = wRoot * 0.56;
  const hE = wMid * 0.58;
  const hW = wWrist * 0.5 * handK;
  const tdx = tipX - cx;
  const tdy = tipY - cy;
  const hx0 = cx + tdx * 0.62;
  const hy0 = cy + tdy * 0.62;
  // 6-anchor tapered flesh limb (root buried in torso, elbow/hand bulge, blunt tip)
  SX[0] = ax + ux * ul * 0.04;
  SY[0] = ay + uy * ul * 0.04;
  SX[1] = bx + mx * hE + p1x * (hU - h0) * 0.35;
  SY[1] = by + my * hE + p1y * (hU - h0) * 0.35;
  SX[2] = hx0 + p2x * hW;
  SY[2] = hy0 + p2y * hW;
  SX[3] = tipX + p2x * hW * 0.28;
  SY[3] = tipY + p2y * hW * 0.28;
  SX[4] = hx0 - p2x * hW * 0.88;
  SY[4] = hy0 - p2y * hW * 0.88;
  SX[5] = bx - mx * hE * 0.9;
  SY[5] = by - my * hE * 0.9;
  smoothClosed(ctx, 6);
}

/** Short dark crease at the inner elbow / knee bend. */
function addJointCrease(
  ctx: CanvasRenderingContext2D,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  halfW: number,
): void {
  let ux = bx - ax;
  let uy = by - ay;
  const ul = Math.hypot(ux, uy) || 1;
  ux /= ul;
  uy /= ul;
  let vx = cx - bx;
  let vy = cy - by;
  const vl = Math.hypot(vx, vy) || 1;
  vx /= vl;
  vy /= vl;
  let mx = -(uy + vy);
  let my = ux + vx;
  const ml = Math.hypot(mx, my);
  if (ml > 0.25) {
    mx /= ml;
    my /= ml;
  } else {
    mx = -uy;
    my = ux;
  }
  let tx = ux + vx;
  let ty = uy + vy;
  const tl = Math.hypot(tx, ty) || 1;
  tx = (tx / tl) * 0.052;
  ty = (ty / tl) * 0.052;
  const inx = bx - mx * halfW * 0.52;
  const iny = by - my * halfW * 0.52;
  ctx.moveTo(inx - tx, iny - ty);
  ctx.quadraticCurveTo(inx - mx * halfW * 0.5, iny - my * halfW * 0.5, inx + tx, iny + ty);
}

/** foot direction angle: follows trailing/horizontal shin or points forward for upright. */
function footDirX(kx: number, ky: number, fx: number, fy: number): number {
  let sdx = fx - kx;
  let sdy = fy - ky;
  const sl = Math.hypot(sdx, sdy);
  if (sl > 1e-5) {
    sdx /= sl;
    sdy /= sl;
  } else {
    sdx = 0;
    sdy = -1;
  }
  const vertical = sdy < 0 ? -sdy : 0;
  let fdx = -sdy * vertical + sdx * (1 - vertical);
  let fdy = sdx * vertical + sdy * (1 - vertical);
  const fl = Math.hypot(fdx, fdy);
  if (fl > 1e-4) {
    fdx /= fl;
    fdy /= fl;
  } else {
    fdx = 1;
    fdy = 0;
  }
  return Math.atan2(fdy, fdx);
}

function dmgW(integ: number): number {
  return integ < 0.45 ? 0.62 + 0.38 * (Math.max(0, integ) / 0.45) : 1;
}

/* ---- deterministic red-mark selection (ids x type, ~40%) ---- */

function mix32(h: number): number {
  h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
  h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
  h ^= h >>> 16;
  return h >>> 0;
}

function redMarkValue(id: number, type: EnemyType): number {
  const idn = (Number.isFinite(id) ? Math.floor(id) : 0) | 0;
  const salt =
    type === 'runner' ? 2 : type === 'brute' ? 3 : type === 'screamer' ? 4 : type === 'colossus' ? 5 : 1;
  const h1 = mix32(Math.imul(idn, 374761393) + Math.imul(salt, 668265263) + 0x9e3779b9);
  const h2 = mix32(h1 ^ Math.imul(idn + 17, 1274126177) ^ Math.imul(salt, 2246822519));
  return ((h1 & 0xffff) * 0.7 + (h2 & 0xffff) * 0.3) / 65535;
}

function isRedMarked(id: number, type: EnemyType): boolean {
  return redMarkValue(id, type) < RED_MARK_RATE;
}

/* ---- smooth organic curves for red arcs / splatter blobs ---- */

function wobblyArc(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  rot: number,
  a0: number,
  a1: number,
  steps: number,
  wobA: number,
  wobB: number,
  ph: number,
): void {
  const cr = Math.cos(rot);
  const sr = Math.sin(rot);
  const step = (a1 - a0) / steps;
  let a = a0;
  let m =
    1 +
    wobA * Math.sin(a * 3 + ph) +
    wobB * Math.sin(a * 5 + ph * 2.3) +
    wobA * 0.32 * Math.sin(a * 8 + ph * 1.7);
  let lx = Math.cos(a) * rx * m;
  let ly = Math.sin(a) * ry * m;
  ctx.moveTo(cx + lx * cr - ly * sr, cy + lx * sr + ly * cr);
  let ctlX = 0;
  let ctlY = 0;
  for (let i = 1; i <= steps; i++) {
    a = a0 + step * i;
    m =
      1 +
      wobA * Math.sin(a * 3 + ph) +
      wobB * Math.sin(a * 5 + ph * 2.3) +
      wobA * 0.32 * Math.sin(a * 8 + ph * 1.7);
    lx = Math.cos(a) * rx * m;
    ly = Math.sin(a) * ry * m;
    const x = cx + lx * cr - ly * sr;
    const y = cy + lx * sr + ly * cr;
    if (i === 1) {
      ctlX = x;
      ctlY = y;
    } else {
      ctx.quadraticCurveTo(ctlX, ctlY, (ctlX + x) * 0.5, (ctlY + y) * 0.5);
      ctlX = x;
      ctlY = y;
    }
  }
  ctx.quadraticCurveTo(ctlX, ctlY, ctlX, ctlY);
}

/** Closed smooth splatter blob with multi-lobe bleeding modulation. */
function blobSub(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  rx: number,
  ry: number,
  rot: number,
  ph: number,
  n: number,
): void {
  const cr = Math.cos(rot);
  const sr = Math.sin(rot);
  let a = ((n - 1) / n) * TAU;
  let m =
    1 +
    0.32 * Math.sin(a * 2 + ph) +
    0.24 * Math.sin(a * 3 + ph * 1.7 + 0.6) +
    0.16 * Math.sin(a * 5 + ph * 2.3 + 1.1);
  let lx = Math.cos(a) * rx * m;
  let ly = Math.sin(a) * ry * m;
  let prevX = x + lx * cr - ly * sr;
  let prevY = y + lx * sr + ly * cr;
  a = 0;
  m =
    1 +
    0.32 * Math.sin(ph) +
    0.24 * Math.sin(ph * 1.7 + 0.6) +
    0.16 * Math.sin(ph * 2.3 + 1.1);
  lx = Math.cos(a) * rx * m;
  ly = Math.sin(a) * ry * m;
  let curX = x + lx * cr - ly * sr;
  let curY = y + lx * sr + ly * cr;
  ctx.moveTo((prevX + curX) * 0.5, (prevY + curY) * 0.5);
  for (let k = 0; k < n; k++) {
    const kn = k + 1 === n ? 0 : k + 1;
    const an = (kn / n) * TAU;
    const mn =
      1 +
      0.32 * Math.sin(an * 2 + ph) +
      0.24 * Math.sin(an * 3 + ph * 1.7 + 0.6) +
      0.16 * Math.sin(an * 5 + ph * 2.3 + 1.1);
    const lxn = Math.cos(an) * rx * mn;
    const lyn = Math.sin(an) * ry * mn;
    const nx = x + lxn * cr - lyn * sr;
    const ny = y + lxn * sr + lyn * cr;
    ctx.quadraticCurveTo(curX, curY, (curX + nx) * 0.5, (curY + ny) * 0.5);
    curX = nx;
    curY = ny;
  }
}

/** Small irregular 2-quad dapple / mottle blob (3 ops, filled as subpath). */
function dappleSub(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  rx: number,
  ry: number,
  rot: number,
  ph: number,
): void {
  const cr = Math.cos(rot);
  const sr = Math.sin(rot);
  const m1 = 1 + 0.18 * Math.sin(ph);
  const m2 = 1 + 0.22 * Math.sin(ph * 1.9 + 0.8);
  const sx = rx * m1;
  const sy = -ry * 0.16 * Math.sin(ph * 2.3);
  const ex = -rx * (0.86 + 0.12 * Math.sin(ph * 2.3 + 0.4));
  const ey = ry * 0.2 * Math.sin(ph * 3.1);
  const c1x = rx * 0.12 * Math.sin(ph * 1.3);
  const c1y = ry * 1.42 * m2;
  const c2x = -rx * 0.16 * Math.sin(ph * 2.1);
  const c2y = -ry * 1.28 / m2;
  const x0 = x + sx * cr - sy * sr;
  const y0 = y + sx * sr + sy * cr;
  const x1 = x + ex * cr - ey * sr;
  const y1 = y + ex * sr + ey * cr;
  const c1X = x + c1x * cr - c1y * sr;
  const c1Y = y + c1x * sr + c1y * cr;
  const c2X = x + c2x * cr - c2y * sr;
  const c2Y = y + c2x * sr + c2y * cr;
  ctx.moveTo(x0, y0);
  ctx.quadraticCurveTo(c1X, c1Y, x1, y1);
  ctx.quadraticCurveTo(c2X, c2Y, x0, y0);
}

/** Curved dark bite/notch cut from the silhouette edge (2 ops, closed by fill). */
function notchSub(
  ctx: CanvasRenderingContext2D,
  ax: number,
  ay: number,
  ix: number,
  iy: number,
  bx: number,
  by: number,
): void {
  ctx.moveTo(ax, ay);
  ctx.quadraticCurveTo(ix, iy, bx, by);
}

/** One-quad curved blood-bleed crescent hugging a pool (moveTo + quadratic = 2 ops).
 *  Endpoints sit inside the pool ellipse; the curve bulges outward to ~1.2-1.35x radius. */
function bleedSub(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  rx: number,
  ry: number,
  rot: number,
  dir: number,
  ph: number,
): void {
  const cr = Math.cos(rot);
  const sr = Math.sin(rot);
  const span = 1.02 + 0.32 * Math.sin(ph * 1.3);
  const a0 = dir - span;
  const a1 = dir + span * 0.86;
  const m0 = 0.82 + 0.14 * Math.sin(ph * 2.1);
  const m1 = 0.82 + 0.14 * Math.sin(ph * 1.7 + 0.7);
  const x0 = Math.cos(a0) * rx * m0;
  const y0 = Math.sin(a0) * ry * m0;
  const x1 = Math.cos(a1) * rx * m1;
  const y1 = Math.sin(a1) * ry * m1;
  const push = 2.1 + 0.3 * Math.sin(ph * 3.3);
  const skew = 0.35 * Math.sin(ph * 2.7);
  const cd = dir + skew;
  const cxp = Math.cos(cd) * rx * push;
  const cyp = Math.sin(cd) * ry * push;
  const sx = x + x0 * cr - y0 * sr;
  const sy = y + x0 * sr + y0 * cr;
  const ex = x + x1 * cr - y1 * sr;
  const ey = y + x1 * sr + y1 * cr;
  const cx = x + cxp * cr - cyp * sr;
  const cy = y + cxp * sr + cyp * cr;
  ctx.moveTo(sx, sy);
  ctx.quadraticCurveTo(cx, cy, ex, ey);
}

/** Short broken partial ring fragment (1 move + 1 quadratic = 2 ops). */
function arcFrag(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  rot: number,
  a0: number,
  span: number,
  bend: number,
): void {
  const cr = Math.cos(rot);
  const sr = Math.sin(rot);
  const a1 = a0 + span;
  const am = a0 + span * 0.5;
  const x0 = Math.cos(a0) * rx;
  const y0 = Math.sin(a0) * ry;
  const x1 = Math.cos(a1) * rx;
  const y1 = Math.sin(a1) * ry;
  const bm = 1 + bend;
  const xm = Math.cos(am) * rx * bm;
  const ym = Math.sin(am) * ry * bm;
  const sx = cx + x0 * cr - y0 * sr;
  const sy = cy + x0 * sr + y0 * cr;
  const ex = cx + x1 * cr - y1 * sr;
  const ey = cy + x1 * sr + y1 * cr;
  const mx = cx + xm * cr - ym * sr;
  const my = cy + xm * sr + ym * cr;
  ctx.moveTo(sx, sy);
  ctx.quadraticCurveTo(2 * mx - 0.5 * (sx + ex), 2 * my - 0.5 * (sy + ey), ex, ey);
}

function redRingPulse(g: Fig): number {
  return g.rm ? 1 : 0.84 + 0.16 * Math.sin(g.time * 4.2 + g.seed * 5.3 + 1.0);
}

function redRingRadiusPulse(g: Fig): number {
  return g.rm ? 1 : 1 + 0.02 * Math.sin(g.time * 3.8 + g.seed * 4.1);
}

function redSpotPulse(g: Fig): number {
  return g.rm ? 1 : 1 + 0.07 * Math.sin(g.time * 5.2 + g.seed * 6.1);
}

function redSpotAlpha(g: Fig): number {
  return g.rm ? 1 : 0.82 + 0.18 * Math.sin(g.time * 4.6 + g.seed * 3.3);
}

/* ------------------------------------------------------------------ */
/* Under-silhouette: soft dark contact shape under fused flesh         */
/* ------------------------------------------------------------------ */

function drawOutlinePass(
  ctx: CanvasRenderingContext2D,
  g: Fig,
  armLw: number,
  armRw: number,
  legLw: number,
  legRw: number,
): void {
  const O = OUTLINE_W;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.fillStyle = C_UNDER;
  ctx.strokeStyle = C_UNDER;

  // arms underlay (always emitted; empty path is a harmless no-op for limbless bodies)
  const maxArm = Math.max(armLw, armRw);
  ctx.lineWidth = maxArm * 1.06 + O * 1.7;
  ctx.beginPath();
  if (g.hasLA) {
    ctx.moveTo(g.slx, g.sly);
    ctx.lineTo(g.elx, g.ely);
    ctx.lineTo(g.hlx, g.hly);
  }
  if (g.hasRA) {
    ctx.moveTo(g.srx, g.sry);
    ctx.lineTo(g.erx, g.ery);
    ctx.lineTo(g.hrx, g.hry);
  }
  ctx.stroke();

  // legs underlay
  const maxLeg = Math.max(legLw, legRw);
  ctx.lineWidth = maxLeg * 1.06 + O * 1.7;
  ctx.beginPath();
  if (g.hasLL) {
    ctx.moveTo(g.hplx, g.hply);
    ctx.lineTo(g.klx, g.kly);
    ctx.lineTo(g.flx, g.fly);
  }
  if (g.hasRL) {
    ctx.moveTo(g.hprx, g.hpry);
    ctx.lineTo(g.krx, g.kry);
    ctx.lineTo(g.frx, g.fry);
  }
  ctx.stroke();

  // fused torso under-silhouette (compact hull, slightly expanded)
  const n = buildTorsoLite(g, 0.05, 0, 0, 1.035);
  ctx.beginPath();
  smoothClosed(ctx, n);
  ctx.fill();
}

/* ------------------------------------------------------------------ */
/* Texture dabs: 16 irregular oval dabs (9 dark + 7 light) in 2 fills  */
/* (each ellipse subpath = 1 op; visible at 720p/1080p feed scale)     */
/* ------------------------------------------------------------------ */

const STIP_N = 16;
const STIP_DARK_N = 9;
/** anchors: 0 torso/back, 1 head, 2 near arm, 3 near thigh, 4 belly lobe. */
const STIP_ANCHOR = new Uint8Array([
  0, 0, 0, 4, 0, 0, 1, 2, 3, // 9 dark dabs
  0, 0, 4, 0, 1, 2, 3, // 7 light dabs
]);
const STIP_U = new Float32Array(STIP_N);
const STIP_V = new Float32Array(STIP_N);
const STIP_R = new Float32Array(STIP_N);
const STIP_ASPECT = new Float32Array(STIP_N);
const STIP_ROT = new Float32Array(STIP_N);
(function initStippleTable(): void {
  for (let i = 0; i < STIP_N; i++) {
    STIP_U[i] = hash01(i * 3.71 + 1.13);
    STIP_V[i] = hash01(i * 5.37 + 2.41) * 2 - 1;
    STIP_R[i] = 0.01 + hash01(i * 7.19 + 4.07) * 0.016;
    STIP_ASPECT[i] = 0.72 + hash01(i * 2.63 + 3.17) * 0.56;
    STIP_ROT[i] = (hash01(i * 4.39 + 6.23) - 0.5) * 2.4;
  }
})();

function drawStipples(ctx: CanvasRenderingContext2D, g: Fig, light: boolean): void {
  const W = g.torsoW;
  const chest = Math.max(W * 1.06, 0.09);
  const rScale = Math.min(1.1, Math.max(0.8, W / 0.25));
  ctx.fillStyle = light ? C_STIPPLE_LIGHT : C_STIPPLE_DARK;
  ctx.beginPath();
  let started = false;
  for (let i = 0; i < STIP_N; i++) {
    if ((i >= STIP_DARK_N) !== light) continue;
    const anchor = STIP_ANCHOR[i];
    const j1 = hash01(g.seed * 7.13 + i * 3.71 + 0.5) - 0.5;
    const j2 = hash01(g.seed * 3.17 + i * 5.33 + 2.5) - 0.5;
    const wob = g.rm ? 0 : 0.006 * Math.sin(g.time * 1.9 + i * 1.37 + g.seed * 9.1);
    const u = STIP_U[i];
    const v = STIP_V[i];
    let x = g.px;
    let y = g.py;
    if (anchor === 0) {
      // torso / back
      const uu = 0.14 + u * 0.72;
      const vv = v * 0.64;
      x = g.px + (g.topX - g.px) * uu + g.tfx * vv * chest * 0.34 + g.tdx * wob + g.tfx * j1 * W * 0.14;
      y = g.py + (g.topY - g.py) * uu + g.tfy * vv * chest * 0.34 + g.tdy * wob + g.tfy * j1 * W * 0.14;
    } else if (anchor === 4) {
      // belly lobe
      const uu = 0.18 + u * 0.3;
      x = g.px + (g.topX - g.px) * uu + g.tfx * (0.26 + v * 0.12) * W + wob + g.tdx * j2 * W * 0.1;
      y = g.py + (g.topY - g.py) * uu + g.tfy * (0.26 + v * 0.12) * W + wob + g.tdy * j2 * W * 0.1;
    } else if (anchor === 1) {
      // small head lump
      const rx = g.headW * 0.31;
      x = g.hcx + g.tfx * W * 0.05 + g.hfx * (0.2 + u * 0.5) * rx + g.hux * v * rx * 1.1 + wob;
      y = g.hcy + g.tfy * W * 0.05 + g.hfy * (0.2 + u * 0.5) * rx + g.huy * v * rx * 1.1 + wob;
    } else {
      // limb anchors: 2 near arm, 3 near thigh
      const has = anchor === 2 ? g.hasRA : g.hasRL;
      if (!has) continue;
      let sx = g.srx;
      let sy = g.sry;
      let ex = g.erx;
      let ey = g.ery;
      if (anchor === 3) {
        sx = g.hprx;
        sy = g.hpry;
        ex = g.krx;
        ey = g.kry;
      }
      const t = 0.18 + u * 0.5;
      const dx = ex - sx;
      const dy = ey - sy;
      const dl = Math.hypot(dx, dy) || 1;
      x = sx + dx * t + (-dy / dl) * v * W * 0.16 + wob;
      y = sy + dy * t + (dx / dl) * v * W * 0.16 + wob;
    }
    const r = STIP_R[i] * rScale;
    const ra = STIP_ASPECT[i];
    const rot = STIP_ROT[i];
    // Each ellipse subpath must start with an explicit moveTo (except the very first
    // subpath after beginPath) or fill connects dabs with a straight wedge.
    if (started) {
      ctx.moveTo(x + Math.cos(rot) * r, y + Math.sin(rot) * r);
    } else {
      started = true;
    }
    ctx.ellipse(x, y, r, r * ra, rot, 0, TAU);
  }
  ctx.fill();
}

/* ------------------------------------------------------------------ */
/* Red marks: 1-2 broken open arcs + 3 multi-lobe bleeding patches      */
/* ------------------------------------------------------------------ */

function drawRedArcBehind(ctx: CanvasRenderingContext2D, g: Fig): void {
  const W = g.torsoW;
  const rrp = redRingRadiusPulse(g);
  const ap = redRingPulse(g);
  const bb = g.burning ? 1.14 : 1;
  const h1 = hash01(g.seed * 4.7 + 2.1);
  const h2 = hash01(g.seed * 6.3 + 1.3);
  const h3 = hash01(g.seed * 8.9 + 5.3);
  // Ring hugs the torso (R ~ torsoW*0.98 + 0.08) with small eccentric offset.
  const R = W * 0.98 + 0.08;
  const rx = R * (0.95 + 0.08 * h1) * rrp;
  const ry = R * (0.9 + 0.08 * h2) * rrp;
  const cx = (g.px + g.topX) * 0.5 + g.tfx * W * (0.05 + 0.05 * (h1 - 0.5)) + g.tdx * W * (h2 - 0.5) * 0.08;
  const cy = (g.py + g.topY) * 0.5 + g.tfy * W * (0.05 + 0.05 * (h1 - 0.5)) + g.tdy * W * (h2 - 0.5) * 0.08;
  const rot = (h2 - 0.5) * 0.5;
  const a0 = g.seed * 2.9 + g.phase;
  const span = 0.77 + 0.44 * h1; // 0.77..1.21 rad deep fuzz fragment (+10%)
  ctx.strokeStyle = C_RED_DEEP;
  ctx.lineWidth = Math.max(0.026, W * 0.17);
  ctx.globalAlpha = clamp01(0.44 * ap * bb);
  ctx.beginPath();
  arcFrag(ctx, cx, cy, rx * 1.04, ry * 1.04, rot - 0.1, a0, span, 0.09);
  // second thin deep-crimson echo fragment hugging closer to the body
  const echoA = a0 + span * 0.6 + 1.9 + 0.9 * h2;
  const echoSpan = 0.46 + 0.33 * h3; // 0.46..0.79 rad partial echo, never a full ring
  arcFrag(ctx, cx, cy, rx * 0.9, ry * 0.9, rot + 0.12 + (h3 - 0.5) * 0.25, echoA, echoSpan, -0.07);
  ctx.stroke();
  ctx.globalAlpha = 1;
}

function drawRedMarksOver(ctx: CanvasRenderingContext2D, g: Fig): void {
  const type = g.type;
  const W = g.torsoW;
  const rrp = redRingRadiusPulse(g);
  const ap = redRingPulse(g);
  const bb = g.burning ? 1.14 : 1;
  const h1 = hash01(g.seed * 4.7 + 2.1);
  const h2 = hash01(g.seed * 6.3 + 1.3);
  const h3 = hash01(g.seed * 8.9 + 5.3);
  // Same tight hugging ring geometry as the behind arc.
  const R = W * 0.98 + 0.08;
  const rx = R * (0.95 + 0.08 * h1) * rrp;
  const ry = R * (0.9 + 0.08 * h2) * rrp;
  const cx = (g.px + g.topX) * 0.5 + g.tfx * W * (0.05 + 0.05 * (h1 - 0.5)) + g.tdx * W * (h2 - 0.5) * 0.08;
  const cy = (g.py + g.topY) * 0.5 + g.tfy * W * (0.05 + 0.05 * (h1 - 0.5)) + g.tdy * W * (h2 - 0.5) * 0.08;
  const rot = (h2 - 0.5) * 0.5;
  const a0 = g.seed * 2.9 + g.phase;

  // ---- 3 thicker/longer thin broken bright fragments (#e23a52), varied spans/radii/rotation ----
  ctx.strokeStyle = C_RED_BRIGHT;
  ctx.lineWidth = Math.max(0.013, W * 0.095);
  ctx.globalAlpha = clamp01((0.8 + 0.16 * ap) * bb);
  ctx.beginPath();
  for (let k = 0; k < 3; k++) {
    const f1 = hash01(g.seed * 4.3 + k * 3.7 + 1.1);
    const f2 = hash01(g.seed * 6.7 + k * 5.1 + 2.3);
    const f3 = hash01(g.seed * 9.1 + k * 2.9 + 4.1);
    const aS = a0 + k * 1.95 + (f1 - 0.5) * 0.8 + 0.4;
    const span = 0.66 + 0.44 * f2; // 0.66..1.1 rad each (+10%, never a full circle)
    const rr = 0.93 + 0.09 * f3;
    arcFrag(
      ctx,
      cx,
      cy,
      rx * rr,
      ry * rr,
      rot + (f3 - 0.5) * 0.45,
      aS,
      span,
      (f2 > 0.5 ? 1 : -1) * (0.06 + 0.06 * f1),
    );
  }
  ctx.stroke();

  // ---- 1 short hot segment (#ff4d66, 0.4-0.65 rad) nested on a bright fragment ----
  ctx.strokeStyle = C_RED_HOT;
  ctx.lineWidth = Math.max(0.008, W * 0.052);
  ctx.globalAlpha = clamp01(0.86 * ap * bb);
  ctx.beginPath();
  const kk = Math.min(2, Math.floor(h3 * 3));
  const f1h = hash01(g.seed * 4.3 + kk * 3.7 + 1.1);
  const f2h = hash01(g.seed * 6.7 + kk * 5.1 + 2.3);
  const f3h = hash01(g.seed * 9.1 + kk * 2.9 + 4.1);
  const aSh = a0 + kk * 1.95 + (f1h - 0.5) * 0.8 + 0.4;
  const spanH = 0.66 + 0.44 * f2h;
  const startFrac = 0.06 + 0.14 * h1; // 0.06..0.2 into parent fragment
  const aHot = aSh + spanH * startFrac;
  let hotSpan = 0.44 + 0.275 * h3; // 0.44..0.715 rad (+10%)
  const maxHot = spanH * (1 - startFrac - 0.05); // stays inside parent fragment
  if (hotSpan > maxHot) hotSpan = maxHot;
  const rrh = 0.96 + 0.06 * f3h;
  arcFrag(
    ctx,
    cx,
    cy,
    rx * rrh,
    ry * rrh,
    rot + (f3h - 0.5) * 0.45,
    aHot,
    hotSpan,
    (f2h > 0.5 ? 1 : -1) * 0.08,
  );
  ctx.stroke();
  ctx.globalAlpha = 1;

  // ---- 3 bleeding/splatter pools: chest/ribs, face/maw, one joint ----
  const sp = redSpotPulse(g);
  const sap = redSpotAlpha(g);
  const s1 = hash01(g.seed * 2.3 + 0.7);
  const s2 = hash01(g.seed * 4.1 + 1.9);
  const s3 = hash01(g.seed * 6.7 + 3.1);
  const sway = g.rm ? 0 : 0.01 * Math.sin(g.time * 3.1 + g.seed * 7.3);
  // chest / ribs: largest pool (~+17% linear on top of prior boost), elongated along torso axis
  const c1x = g.cx + g.tfx * W * (0.03 + 0.07 * s1) + g.tdx * (s2 - 0.5) * W * 0.26 + sway;
  const c1y = g.cy + g.tfy * W * (0.03 + 0.07 * s1) + g.tdy * (s2 - 0.5) * W * 0.26;
  const c1rx = W * (0.56 + 0.16 * s3);
  const c1ry = c1rx * (0.46 + 0.14 * s2);
  const c1rot = g.torsoAngle + (h3 - 0.5) * 0.8;
  // face / maw (~+17% linear on top of prior boost)
  const hrx = g.headW * 0.5 * (type === 'runner' ? 0.78 : type === 'brute' ? 0.8 : type === 'colossus' ? 0.9 : type === 'screamer' ? 0.94 : 1) * 0.62;
  const hry = g.headH * 0.5 * (type === 'runner' ? 0.78 : type === 'brute' ? 0.8 : type === 'colossus' ? 0.9 : type === 'screamer' ? 0.94 : 1) * 0.6;
  const nhx = g.hcx + g.hfx * hrx * 0.55 - g.hux * hry * 0.42 + g.tfx * W * 0.11;
  const nhy = g.hcy + g.hfy * hrx * 0.55 - g.huy * hry * 0.42 + g.tfy * W * 0.11;
  const c2x = nhx + g.hfx * hrx * 0.45 - g.hux * hry * (type === 'screamer' ? 1.4 + 1.4 * g.jawGape : 0.95) + sway;
  const c2y = nhy + g.hfy * hrx * 0.45 - g.huy * hry * (type === 'screamer' ? 1.4 + 1.4 * g.jawGape : 0.95);
  const c2rx = hrx * (type === 'screamer' ? 1.54 + 0.61 * g.jawGape : 1.4 + 0.4 * s1);
  const c2ry = hry * (type === 'screamer' ? 1.15 + 0.61 * g.jawGape : 0.91 + 0.27 * s2);
  const c2rot = g.headAngle - Math.PI * 0.5 + (s2 - 0.5) * 0.7;
  // one joint (first present limb joint; writhe falls back to core), ~+17% linear
  let c3x = g.cx;
  let c3y = g.cy;
  let c3rx = W * 0.36;
  let c3ry = W * 0.26;
  let jw = 0.06;
  if (g.hasRA) {
    c3x = g.erx; c3y = g.ery; jw = Math.max(0.07, g.armWR * 1.5 * (type === 'brute' ? 1.24 : type === 'colossus' ? 1.12 : 1));
  } else if (g.hasLA) {
    c3x = g.elx; c3y = g.ely; jw = Math.max(0.07, g.armWL * 1.5);
  } else if (g.hasRL) {
    c3x = g.krx; c3y = g.kry; jw = Math.max(0.085, g.legWR * 1.5);
  } else if (g.hasLL) {
    c3x = g.klx; c3y = g.kly; jw = Math.max(0.085, g.legWL * 1.5);
  }
  c3rx = jw * 1.21;
  c3ry = c3rx * (0.68 + 0.2 * s1);
  c3x += sway * 0.7;
  const c3rot = s1 * 2.4;
  // 4th smaller flank/back splatter pool on ALL marked creatures (~+17% linear)
  const c4x = g.cx - g.tfx * W * 0.12 + g.tbx * W * 0.22 + g.tdx * W * (s1 - 0.5) * 0.3 + sway * 0.5;
  const c4y = g.cy - g.tfy * W * 0.12 + g.tby * W * 0.22 + g.tdy * W * (s1 - 0.5) * 0.3;
  const c4rx = W * (0.32 + 0.095 * s2);
  const c4ry = c4rx * (0.5 + 0.12 * s1);
  const c4rot = g.torsoAngle + 0.9 + (s3 - 0.5) * 0.9;
  // 2 elongated blood smear/drip lobes bleeding down (local -y) from chest & flank
  const d1x = c1x + c1rx * 0.18 + sway * 0.4;
  const d1y = c1y - c1ry * 1.22 - W * 0.07;
  const d1rx = W * (0.085 + 0.03 * s1);
  const d1ry = W * (0.2 + 0.08 * s2);
  const d1rot = (s1 - 0.5) * 0.42;
  const d2x = c4x - g.tfx * W * 0.02 + (s2 - 0.5) * W * 0.05;
  const d2y = c4y - c4ry * 1.2 - W * 0.055;
  const d2rx = W * (0.072 + 0.028 * s2);
  const d2ry = W * (0.17 + 0.075 * s1);
  const d2rot = (s2 - 0.5) * 0.5;
  // streak 3: drips down from the joint / lower flank
  const d3x = c3x + (c3x - g.cx) * 0.18 - g.tfx * W * 0.02 + (s3 - 0.5) * W * 0.06;
  const d3y = c3y - c3ry * 1.25 - W * 0.055;
  const d3rx = W * (0.062 + 0.026 * s3);
  const d3ry = W * (0.16 + 0.07 * s2);
  const d3rot = (s3 - 0.5) * 0.5;
  // streak 4: diagonal smear along the back / shoulder
  const d4u = 0.68 + 0.1 * s1;
  const d4x = g.px + (g.topX - g.px) * d4u + g.tbx * W * (0.2 + 0.07 * s1) + g.tdx * W * 0.02;
  const d4y = g.py + (g.topY - g.py) * d4u + g.tby * W * (0.2 + 0.07 * s1) + g.tdy * W * 0.02;
  const d4rx = W * (0.07 + 0.025 * s2);
  const d4ry = W * (0.2 + 0.075 * s3);
  const d4rot = -0.55 + (s3 - 0.5) * 0.5;

  // layer 0: soft deep-crimson bleed halo around the 4 pools (#8e1f31, alpha ~0.32)
  // 4 irregular one-quad crescents (~1.2-1.35x pool radius), batched in ONE fill path.
  ctx.fillStyle = C_RED_DEEP;
  ctx.globalAlpha = clamp01(0.32 * sap * bb);
  ctx.beginPath();
  bleedSub(ctx, c1x, c1y, c1rx * sp, c1ry * sp, c1rot, 0.35 + 1.9 * s1, s1 * 4.3 + 0.7);
  bleedSub(ctx, c2x, c2y, c2rx * sp, c2ry * sp, c2rot, 2.1 + 1.7 * s2, s2 * 5.1 + 1.3);
  bleedSub(ctx, c3x, c3y, c3rx * sp, c3ry * sp, c3rot, 0.9 + 1.8 * s3, s3 * 6.1 + 2.1);
  bleedSub(ctx, c4x, c4y, c4rx * sp, c4ry * sp, c4rot, 0.2 + 1.7 * s1, s1 * 4.7 + 3.1);
  ctx.fill();

  // layer 1: deep blood pool (#7a1a29): 4 pools + 4 elongated drip/smear lobes, alpha ~0.7
  ctx.fillStyle = C_RED_POOL;
  ctx.globalAlpha = clamp01(0.7 * sap * bb);
  ctx.beginPath();
  blobSub(ctx, c1x, c1y, c1rx * sp, c1ry * sp, c1rot, s1 * 6.1 + 0.4, 4);
  blobSub(ctx, c2x, c2y, c2rx * sp, c2ry * sp, c2rot, s2 * 5.3 + 1.2, 2);
  blobSub(ctx, c3x, c3y, c3rx * sp, c3ry * sp, c3rot, s3 * 4.7 + 2.1, 2);
  blobSub(ctx, c4x, c4y, c4rx * sp, c4ry * sp, c4rot, s2 * 7.1 + 0.9, 3);
  blobSub(ctx, d1x, d1y, d1rx * sp, d1ry * sp, d1rot, s1 * 5.7 + 0.9, 3);
  blobSub(ctx, d2x, d2y, d2rx * sp, d2ry * sp, d2rot, s2 * 6.3 + 1.7, 3);
  blobSub(ctx, d3x, d3y, d3rx * sp, d3ry * sp, d3rot, s3 * 5.1 + 1.3, 2);
  blobSub(ctx, d4x, d4y, d4rx * sp, d4ry * sp, d4rot, s1 * 6.7 + 2.5, 2);
  ctx.fill();
  // layer 2: mid crimson lobes (#b52b42, ~0.58x pools) + 4 mid drip cores + 12 rim droplets
  ctx.fillStyle = C_RED_MID;
  ctx.globalAlpha = clamp01(0.78 * sap * bb);
  ctx.beginPath();
  blobSub(ctx, c1x - c1rx * 0.05, c1y + c1ry * 0.04, c1rx * 0.58 * sp, c1ry * 0.62 * sp, c1rot + 0.2, s1 * 6.1 + 1.4, 3);
  blobSub(ctx, c2x, c2y, c2rx * 0.58 * sp, c2ry * 0.62 * sp, c2rot + 0.18, s2 * 5.3 + 1.9, 2);
  blobSub(ctx, c3x, c3y, c3rx * 0.58 * sp, c3ry * 0.62 * sp, c3rot + 0.2, s3 * 4.7 + 2.8, 2);
  blobSub(ctx, c4x, c4y, c4rx * 0.58 * sp, c4ry * 0.62 * sp, c4rot + 0.2, s2 * 7.1 + 2.3, 2);
  blobSub(ctx, d1x - d1rx * 0.08, d1y - d1ry * 0.05, d1rx * 0.58 * sp, d1ry * 0.72 * sp, d1rot, s1 * 5.7 + 2.1, 2);
  blobSub(ctx, d2x, d2y - d2ry * 0.05, d2rx * 0.58 * sp, d2ry * 0.72 * sp, d2rot, s2 * 6.3 + 2.9, 2);
  blobSub(ctx, d3x, d3y - d3ry * 0.05, d3rx * 0.58 * sp, d3ry * 0.72 * sp, d3rot, s3 * 5.1 + 2.6, 2);
  blobSub(ctx, d4x, d4y, d4rx * 0.58 * sp, d4ry * 0.72 * sp, d4rot, s1 * 6.7 + 3.4, 2);
  for (let k = 0; k < 4; k++) {
    const bx = k === 0 ? c1x : k === 1 ? c2x : k === 2 ? c3x : c4x;
    const by = k === 0 ? c1y : k === 1 ? c2y : k === 2 ? c3y : c4y;
    const brx = (k === 0 ? c1rx : k === 1 ? c2rx : k === 2 ? c3rx : c4rx) * sp;
    const bry = (k === 0 ? c1ry : k === 1 ? c2ry : k === 2 ? c3ry : c4ry) * sp;
    const brot = k === 0 ? c1rot : k === 1 ? c2rot : k === 2 ? c3rot : c4rot;
    const bcr = Math.cos(brot);
    const bsr = Math.sin(brot);
    for (let j = 0; j < 3; j++) {
      const hj = hash01(g.seed * 5.3 + k * 7.7 + j * 3.1 + 0.6);
      const hj2 = hash01(g.seed * 8.1 + k * 4.3 + j * 5.9 + 2.2);
      const ang = j * 2.094 + (hj - 0.5) * 0.9 + k * 0.9;
      // droplets orbit near the pool rim (never floating far off the body)
      const dist = 1.25 + 0.45 * hj2;
      const lx = Math.cos(ang) * brx * dist;
      const ly = Math.sin(ang) * bry * dist;
      const px = bx + lx * bcr - ly * bsr;
      const py = by + lx * bsr + ly * bcr;
      const srx = Math.max(0.005, Math.min(W * 0.038, brx * (0.11 + 0.1 * hj)));
      const sry = srx * (0.72 + 0.55 * hj2);
      const srot = hj2 * 2.8;
      // explicit subpath start at the ellipse's angle-0 point (prevents connector wedges)
      ctx.moveTo(px + Math.cos(srot) * srx, py + Math.sin(srot) * srx);
      ctx.ellipse(px, py, srx, sry, srot, 0, TAU);
    }
  }
  ctx.fill();
  // layer 3: tiny hot specks (#ff4d66) only on chest & maw
  ctx.fillStyle = C_RED_HOT;
  ctx.globalAlpha = clamp01(0.82 * sap * bb);
  ctx.beginPath();
  const spk1x = c1x + c1rx * 0.08;
  const spk1y = c1y + c1ry * 0.1;
  const spk1r = c1rx * 0.14 * sp;
  ctx.ellipse(spk1x, spk1y, spk1r, spk1r * 1.25, c1rot + 0.3, 0, TAU);
  const spk2x = c2x + c2rx * 0.06;
  const spk2y = c2y - c2ry * 0.05;
  const spk2r = Math.max(0.008, c2rx * 0.14 * sp);
  const spk2rot = c2rot + 0.3;
  ctx.moveTo(spk2x + Math.cos(spk2rot) * spk2r, spk2y + Math.sin(spk2rot) * spk2r);
  ctx.ellipse(spk2x, spk2y, spk2r, spk2r * 1.1, spk2rot, 0, TAU);
  ctx.fill();
  ctx.globalAlpha = 1;
}

/* ------------------------------------------------------------------ */
/* Main body: one fused flesh silhouette, tapered limbs, no ball joints */
/* ------------------------------------------------------------------ */

function drawMainBody(ctx: CanvasRenderingContext2D, g: Fig): void {
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  const type = g.type;
  const px = g.px;
  const py = g.py;
  const W = g.torsoW;
  const L = g.tlen;
  const tfx = g.tfx;
  const tfy = g.tfy;
  const tbx = g.tbx;
  const tby = g.tby;
  const tdx = g.tdx;
  const tdy = g.tdy;
  const hfx = g.hfx;
  const hfy = g.hfy;
  const hux = g.hux;
  const huy = g.huy;
  const hitHot = g.hit > 0.75;
  const hitWarm = g.hit > 0.35;

  /* ---- palette (warm light-gray body; darker back/far limbs; tiny hotspots) ---- */
  const colBody = hitHot ? '#dbd9d2' : hitWarm ? '#d2d0c9' : C_BODY;
  const colHi = hitHot ? '#e2e0d9' : hitWarm ? '#d8d6cf' : C_BODY_HI;
  const colTop = hitHot ? '#f4f2eb' : hitWarm ? '#efede6' : C_BODY_TOP;
  const colRidge = hitHot ? '#fffdf5' : hitWarm ? '#f5f3ec' : C_BODY_DOT;
  const colBack = hitHot ? '#76736f' : hitWarm ? '#63615d' : C_BACK;
  const colFar = hitHot ? '#a5a39d' : hitWarm ? '#94928c' : C_SHADE;
  // near-side limbs share the light warm head/limb tone, defined by crease/silhouette
  const colLimb = hitHot ? '#e2e0d9' : hitWarm ? '#d8d6cf' : C_BODY_HI;

  /* ---- small hunched head (≈0.6x old rendered size, forward/down) ---- */
  let hs = 1;
  if (type === 'runner') hs = 0.78;
  else if (type === 'brute') hs = 0.8;
  else if (type === 'colossus') hs = 0.9;
  else if (type === 'screamer') hs = 0.94;
  const rx = g.headW * 0.5 * hs * 0.62;
  const ry = g.headH * 0.5 * hs * 0.6;
  const nhx = g.hcx + hfx * rx * 0.55 - hux * ry * 0.42 + tfx * W * 0.11;
  const nhy = g.hcy + hfy * rx * 0.55 - huy * ry * 0.42 + tfy * W * 0.11;
  const gape = g.jawGape;
  const mawX = nhx + hfx * rx * 0.45 - hux * ry * 0.95;
  const mawY = nhy + hfy * rx * 0.45 - huy * ry * 0.95;

  /* ---- limb thickness (human muscle masses, brute/colossus scaled up) ---- */
  const armLw =
    Math.max(0.062, g.armWL * 1.5) *
    (type === 'brute' ? 0.74 : type === 'colossus' ? 0.96 : type === 'runner' ? 1.06 : 1) *
    dmgW(g.intLA);
  const armRw =
    Math.max(0.062, g.armWR * 1.5) *
    (type === 'brute' ? 1.24 : type === 'colossus' ? 1.12 : type === 'runner' ? 1.08 : type === 'screamer' ? 0.94 : 1) *
    dmgW(g.intRA);
  const legLw =
    Math.max(0.082, g.legWL * 1.5) *
    (type === 'colossus' ? 0.98 : type === 'runner' ? 1.04 : 1) *
    dmgW(g.intLL);
  const legRw =
    Math.max(0.082, g.legWR * 1.5) *
    (type === 'brute' ? 1.05 : type === 'colossus' ? 1.08 : type === 'runner' ? 1.06 : 1) *
    dmgW(g.intRL);

  // arm tips (hand lobe)
  let hdirLx = 1;
  let hdirLy = 0;
  {
    const dx = g.hlx - g.elx;
    const dy = g.hly - g.ely;
    const dl = Math.hypot(dx, dy);
    if (dl > 1e-4) {
      hdirLx = dx / dl;
      hdirLy = dy / dl;
    }
  }
  let hdirRx = 1;
  let hdirRy = 0;
  {
    const dx = g.hrx - g.erx;
    const dy = g.hry - g.ery;
    const dl = Math.hypot(dx, dy);
    if (dl > 1e-4) {
      hdirRx = dx / dl;
      hdirRy = dy / dl;
    }
  }
  const tipLenL = Math.min(0.085, Math.max(0.04, armLw * 0.56));
  const tipLenR = Math.min(0.088, Math.max(0.04, armRw * 0.56));
  const handTipLx = g.hlx + hdirLx * tipLenL;
  const handTipLy = g.hly + hdirLy * tipLenL;
  const handTipRx = g.hrx + hdirRx * tipLenR;
  const handTipRy = g.hry + hdirRy * tipLenR;
  const handKL = type === 'brute' || type === 'colossus' ? 1.3 : 1;
  const handKR = type === 'brute' || type === 'colossus' ? 1.34 : 1;

  // foot tips (toes direction follows trailing/upright shin)
  const footAngL = footDirX(g.klx, g.kly, g.flx, g.fly);
  const footAngR = footDirX(g.krx, g.kry, g.frx, g.fry);
  const footLenL = Math.min(0.075, Math.max(0.045, legLw * 0.5));
  const footLenR = Math.min(0.078, Math.max(0.045, legRw * 0.5));
  const footTipLx = g.flx + Math.cos(footAngL) * footLenL;
  const footTipLy = g.fly + Math.sin(footAngL) * footLenL;
  const footTipRx = g.frx + Math.cos(footAngR) * footLenR;
  const footTipRy = g.fry + Math.sin(footAngR) * footLenR;

  /* ---- 1. crawl aura ring + haste streaks (behind body) ---- */
  if (g.crawling) {
    const rc = (W * 0.66 + 0.26) * (1 + 0.05 * Math.sin(g.time * 6.2 + g.seed * 1.7));
    const pulse = 0.5 + 0.5 * Math.sin(g.time * 6.2 + g.seed * 1.7);
    ctx.strokeStyle = C_HEAT_BLEED;
    ctx.globalAlpha = 0.2 + 0.08 * pulse;
    ctx.lineWidth = Math.max(0.014, W * 0.048);
    ctx.beginPath();
    ctx.ellipse((px + g.sx) * 0.5, (py + g.sy) * 0.5, rc * 1.05, rc * 0.62, 0, 0, TAU);
    ctx.stroke();
    ctx.globalAlpha = 1;
  }
  if (g.haste) {
    const mx = (px + g.sx) * 0.5;
    const my = (py + g.sy) * 0.5;
    ctx.strokeStyle = C_HEAT_BLEED;
    ctx.globalAlpha = 0.42;
    ctx.lineWidth = 0.022;
    ctx.beginPath();
    for (let k = -1; k <= 1; k++) {
      const off = k * W * 0.52;
      const ox = mx + tdx * off;
      const oy = my + tdy * off;
      let len = 0.26 + 0.08 * (k + 1);
      if (g.rm) len *= 0.72;
      else len *= 0.82 + 0.22 * Math.sin(g.time * 14 + k * 2.1 + g.seed);
      ctx.moveTo(ox - tfx * 0.06, oy - tfy * 0.06);
      ctx.lineTo(ox - tfx * (0.06 + len), oy - tfy * (0.06 + len));
    }
    ctx.stroke();
    ctx.globalAlpha = 1;
  }

  /* ---- 3. soft dark under-silhouette (fused torso hull fill + limb strokes) ---- */
  drawOutlinePass(ctx, g, armLw, armRw, legLw, legRw);

  /* ---- 4. red broken arc behind body (marked creatures only) ---- */
  if (g.redMarked) drawRedArcBehind(ctx, g);

  /* ---- 5. subtle ghost smear behind fast movers (1 fill, skipped in rm) ---- */
  if (!g.rm && (g.quad || g.enraged || g.speedNorm > 1.05)) {
    const spd = clamp01(Math.max(g.speedNorm, g.quad || g.enraged ? 1.15 : 0) - 0.7);
    const off = -(0.1 + 0.09 * spd);
    const gx = px + tfx * off + (g.topX - px) * 0.55;
    const gy = py + tfy * off + (g.topY - py) * 0.55;
    ctx.fillStyle = colBody;
    ctx.globalAlpha = 0.09;
    ctx.beginPath();
    ctx.ellipse(gx, gy, L * 0.56 + W * 0.3, W * 0.6, g.torsoAngle - Math.PI * 0.5, 0, TAU);
    ctx.fill();
    ctx.globalAlpha = 1;
  }

  /* ---- 6. far-side limbs (batched 1 fill, darker gray, wrapped root under torso) ---- */
  if (g.hasLA || g.hasLL) {
    ctx.fillStyle = colFar;
    ctx.beginPath();
    if (g.hasLA) {
      traceLimb(
        ctx,
        g.slx,
        g.sly,
        g.elx,
        g.ely,
        g.hlx,
        g.hly,
        handTipLx,
        handTipLy,
        armLw * 1.05,
        armLw * 0.86,
        armLw * 0.68,
        handKL,
      );
    }
    if (g.hasLL) {
      traceLimb(
        ctx,
        g.hplx,
        g.hply,
        g.klx,
        g.kly,
        g.flx,
        g.fly,
        footTipLx,
        footTipLy,
        legLw * 1.06,
        legLw * 0.88,
        legLw * 0.7,
        1,
      );
    }
    ctx.fill();
  }
  /* ---- 7. (near-side limbs are drawn after the torso mass below so they flow over it) ---- */

  /* ---- 8. ONE fused torso silhouette: dark back offset mass, then main mass ---- */
  {
    const n = buildTorsoLite(g, 0.014, -W * 0.04, -W * 0.022, 1.03);
    ctx.fillStyle = colBack;
    ctx.beginPath();
    smoothClosed(ctx, n);
    ctx.fill();
  }
  {
    const n = buildTorso(g, 0, 0, 0, 1);
    ctx.fillStyle = colBody;
    ctx.beginPath();
    smoothClosed(ctx, n);
    ctx.fill();
  }

  /* ---- 8b. short thick hunched neck bridging shoulders to the small head ---- */
  {
    const neckW =
      type === 'screamer'
        ? Math.max(0.05, W * 0.42)
        : type === 'brute'
          ? Math.max(0.09, W * 0.46)
          : type === 'colossus'
            ? Math.max(0.11, W * 0.44)
            : Math.max(0.058, W * 0.42);
    const sx0 = g.topX - tfx * W * 0.02 + tdx * W * 0.02;
    const sy0 = g.topY - tfy * W * 0.02 + tdy * W * 0.02;
    const nx0 = nhx - hfx * rx * 0.15 - hux * ry * 0.35;
    const ny0 = nhy - hfy * rx * 0.15 - huy * ry * 0.35;
    const bend = type === 'screamer' ? -0.2 : 0.08;
    const cx0 = (sx0 + nx0) * 0.5 + tfx * W * bend - tdx * W * 0.04;
    const cy0 = (sy0 + ny0) * 0.5 + tfy * W * bend - tdy * W * 0.04;
    ctx.strokeStyle = colHi;
    ctx.lineWidth = neckW;
    ctx.beginPath();
    ctx.moveTo(sx0, sy0);
    ctx.quadraticCurveTo(cx0, cy0, nx0, ny0);
    ctx.stroke();
  }

  /* ---- 9. top/back/shoulder highlight band + 1 pale dapple (1 fill, alpha ~0.58) ---- */
  {
    const humpK =
      type === 'runner' ? 0.78 : type === 'screamer' ? 0.72 : type === 'brute' ? 1.08 : type === 'colossus' ? 1.16 : 1;
    const backK =
      type === 'runner' ? 0.42 : type === 'screamer' ? 0.4 : type === 'brute' ? 0.56 : type === 'colossus' ? 0.58 : 0.52;
    SX[0] = g.srx + tfx * W * 0.08 + tdx * W * 0.16;
    SY[0] = g.sry + tfy * W * 0.08 + tdy * W * 0.16;
    SX[1] = g.topX + tfx * W * 0.02 + tdx * W * 0.1;
    SY[1] = g.topY + tfy * W * 0.02 + tdy * W * 0.1;
    SX[2] = g.slx + tbx * W * (0.12 + 0.2 * humpK) + tdx * W * 0.13;
    SY[2] = g.sly + tby * W * (0.12 + 0.2 * humpK) + tdy * W * 0.13;
    SX[3] = px + (g.topX - px) * 0.66 + tbx * W * backK * 0.74;
    SY[3] = py + (g.topY - py) * 0.66 + tby * W * backK * 0.74;
    ctx.fillStyle = colTop;
    ctx.globalAlpha = 0.58;
    ctx.beginPath();
    smoothClosed(ctx, 4);
    // one pale irregular dapple on the upper back, batched same fill
    const pd = hash01(g.seed * 6.3 + 2.2);
    const pu = 0.6 + 0.1 * pd;
    const pdx = px + (g.topX - px) * pu + tbx * W * (0.24 + 0.12 * pd) + tdx * W * 0.05;
    const pdy = py + (g.topY - py) * pu + tby * W * (0.24 + 0.12 * pd) + tdy * W * 0.05;
    dappleSub(
      ctx,
      pdx,
      pdy,
      W * (0.22 + 0.07 * pd),
      W * (0.12 + 0.05 * pd),
      g.torsoAngle + (pd - 0.5) * 0.9,
      g.seed * 3.7 + pd * 4.1,
    );
    ctx.fill();
    ctx.globalAlpha = 1;
  }

  /* ---- 9b. near-side limbs (batched 1 fill, light limb tone overlapping torso) ---- */
  if (g.hasRL || g.hasRA) {
    ctx.fillStyle = colLimb;
    ctx.beginPath();
    if (g.hasRL) {
      traceLimb(
        ctx,
        g.hprx,
        g.hpry,
        g.krx,
        g.kry,
        g.frx,
        g.fry,
        footTipRx,
        footTipRy,
        legRw * 1.06,
        legRw * 0.88,
        legRw * 0.7,
        1,
      );
    }
    if (g.hasRA) {
      traceLimb(
        ctx,
        g.srx,
        g.sry,
        g.erx,
        g.ery,
        g.hrx,
        g.hry,
        handTipRx,
        handTipRy,
        armRw * 1.05,
        armRw * 0.86,
        armRw * 0.68,
        handKR,
      );
    }
    ctx.fill();
  }

  /* ---- 10. colossus: 2 small fused face/head lumps sprouting from mass ---- */
  if (type === 'colossus') {
    const l1x = g.slx + tbx * W * 0.22 + tdx * W * 0.22 + tfx * W * 0.02;
    const l1y = g.sly + tby * W * 0.22 + tdy * W * 0.22 + tfy * W * 0.02;
    const l2x = px + (g.topX - px) * 0.42 + tbx * W * 0.4 + tfx * W * 0.04;
    const l2y = py + (g.topY - py) * 0.42 + tby * W * 0.4 + tfy * W * 0.04;
    const r1 = W * 0.2;
    const r2 = W * 0.17;
    ctx.fillStyle = colHi;
    ctx.beginPath();
    SX[0] = l1x - r1 * 0.9; SY[0] = l1y + r1 * 0.1;
    SX[1] = l1x - r1 * 0.2; SY[1] = l1y + r1 * 0.95;
    SX[2] = l1x + r1 * 0.8; SY[2] = l1y + r1 * 0.5;
    SX[3] = l1x + r1 * 1.05; SY[3] = l1y - r1 * 0.25;
    SX[4] = l1x + r1 * 0.2; SY[4] = l1y - r1 * 0.85;
    smoothClosed(ctx, 5);
    SX[0] = l2x - r2 * 0.95; SY[0] = l2y + r2 * 0.05;
    SX[1] = l2x - r2 * 0.15; SY[1] = l2y + r2 * 0.9;
    SX[2] = l2x + r2 * 0.85; SY[2] = l2y + r2 * 0.35;
    SX[3] = l2x + r2 * 0.8; SY[3] = l2y - r2 * 0.6;
    SX[4] = l2x - r2 * 0.25; SY[4] = l2y - r2 * 0.8;
    smoothClosed(ctx, 5);
    ctx.fill();
  }

  /* ---- 11. belly shadow + 2 dark mottle/dapple patches on back/flank (1 fill) ---- */
  {
    const bellyK = type === 'runner' ? 0.74 : type === 'screamer' ? 0.7 : type === 'brute' ? 1.12 : type === 'colossus' ? 1.16 : 1;
    const mx = (u: number, f: number): number => px + (g.topX - px) * u + tfx * W * f;
    const my = (u: number, f: number): number => py + (g.topY - py) * u + tfy * W * f;
    SX[0] = mx(0.6, 0.34); SY[0] = my(0.6, 0.34);
    SX[1] = mx(0.46, 0.4); SY[1] = my(0.46, 0.4);
    SX[2] = mx(0.28, 0.36 * bellyK); SY[2] = my(0.28, 0.36 * bellyK);
    SX[3] = mx(0.17, 0.12); SY[3] = my(0.17, 0.12);
    ctx.fillStyle = C_SHADOW_SOFT;
    ctx.beginPath();
    smoothClosed(ctx, 4);
    // dark mottle patches (back/shoulder blade + flank), batched same fill
    const m1 = hash01(g.seed * 5.7 + 1.9);
    const m2 = hash01(g.seed * 8.3 + 4.1);
    const mu1 = 0.66 + 0.1 * m1;
    const d1x = px + (g.topX - px) * mu1 + tbx * W * (0.24 + 0.1 * m1) + tdx * W * 0.04;
    const d1y = py + (g.topY - py) * mu1 + tby * W * (0.24 + 0.1 * m1) + tdy * W * 0.04;
    dappleSub(
      ctx,
      d1x,
      d1y,
      W * (0.22 + 0.07 * m1),
      W * (0.12 + 0.05 * m2),
      g.torsoAngle + (m1 - 0.5) * 0.9,
      g.seed * 4.9 + 0.8,
    );
    const mu2 = 0.3 + 0.12 * m2;
    const d2x = px + (g.topX - px) * mu2 + tbx * W * (0.22 + 0.08 * m2) + tfx * W * 0.05;
    const d2y = py + (g.topY - py) * mu2 + tby * W * (0.22 + 0.08 * m2) + tfy * W * 0.05;
    dappleSub(
      ctx,
      d2x,
      d2y,
      W * (0.18 + 0.06 * m2),
      W * (0.1 + 0.04 * m1),
      g.torsoAngle - 0.4 + (m2 - 0.5) * 0.8,
      g.seed * 2.7 + 2.3,
    );
    ctx.fill();
  }

  /* ---- 12. deep ragged gaps (C_GAP): chest cavity, maw, colossus torn cavity ---- */
  {
    const exposedCol = type === 'colossus' && g.exposed;
    const cavUp = Math.min(0.13, Math.max(0.055, W * 0.3));
    const cavF = Math.min(0.075, Math.max(0.032, W * 0.17));
    const ccx = g.cx + tfx * W * 0.02;
    const ccy = g.cy + tfy * W * 0.02;
    ctx.fillStyle = C_GAP;
    ctx.beginPath();
    if (!exposedCol) {
      // irregular slanted chest gash around the small ember (ragged, 4 anchors)
      SX[0] = ccx + tdx * cavUp * 1.05 + tfx * cavF * 0.25;
      SY[0] = ccy + tdy * cavUp * 1.05 + tfy * cavF * 0.25;
      SX[1] = ccx + tfx * cavF * 0.95 + tdx * cavUp * 0.08;
      SY[1] = ccy + tfy * cavF * 0.95 + tdy * cavUp * 0.08;
      SX[2] = ccx - tdx * cavUp * 0.82 + tfx * cavF * 0.4;
      SY[2] = ccy - tdy * cavUp * 0.82 + tfy * cavF * 0.4;
      SX[3] = ccx - tdx * cavUp * 1.12 - tfx * cavF * 0.28;
      SY[3] = ccy - tdy * cavUp * 1.12 - tfy * cavF * 0.28;
      smoothClosed(ctx, 4);
    } else {
      // colossus exposed: jagged torn shell cavity around the core
      const ph3 = g.bossPhase >= 3;
      const pulse = g.bossPulse;
      const Lc = Math.min(L * (ph3 ? 0.5 : 0.4), W * (ph3 ? 0.8 : 0.65));
      const Wd = Math.min(W * (ph3 ? 0.43 : 0.33), L * (ph3 ? 0.42 : 0.32)) * (0.88 + 0.24 * pulse);
      const ax = tdx;
      const ay = tdy;
      ctx.moveTo(ccx + ax * Lc, ccy + ay * Lc);
      ctx.lineTo(ccx + ax * Lc * 0.55 + tfx * Wd * 0.9, ccy + ay * Lc * 0.55 + tfy * Wd * 0.9);
      ctx.lineTo(ccx + ax * Lc * 0.12 + tfx * Wd * 1.2, ccy + ay * Lc * 0.12 + tfy * Wd * 1.2);
      ctx.lineTo(ccx - ax * Lc * 0.4 + tfx * Wd * 0.75, ccy - ay * Lc * 0.4 + tfy * Wd * 0.75);
      ctx.lineTo(ccx - ax * Lc, ccy - ay * Lc);
      ctx.lineTo(ccx - ax * Lc * 0.42 - tfx * Wd * 0.8, ccy - ay * Lc * 0.42 - tfy * Wd * 0.8);
      ctx.lineTo(ccx + ax * Lc * 0.08 - tfx * Wd * 1.15, ccy + ay * Lc * 0.08 - tfy * Wd * 1.15);
      ctx.lineTo(ccx + ax * Lc * 0.6 - tfx * Wd * 0.85, ccy + ay * Lc * 0.6 - tfy * Wd * 0.85);
      // (fill auto-closes the cavity subpath — no closePath call)
      // dark jagged fissures radiating from the torn cavity (tapered slivers)
      const nf = ph3 ? 3 : 2;
      for (let k = 0; k < nf; k++) {
        const a = k === 0 ? 0.9 : k === 1 ? 0.1 : 0.5;
        const fx0 = ccx + ax * Lc * 0.9 * (k === 1 ? -1 : 1) + tfx * Wd * (a - 0.5) * 0.9;
        const fy0 = ccy + ay * Lc * 0.9 * (k === 1 ? -1 : 1) + tfy * Wd * (a - 0.5) * 0.9;
        const tipx = fx0 + (k === 0 ? tfx * Wd * 0.9 + ax * Lc * 0.35 : k === 1 ? -tfx * Wd * 0.8 - ax * Lc * 0.3 : -tfx * Wd * 0.4 + ax * Lc * 0.4);
        const tipy = fy0 + (k === 0 ? tfy * Wd * 0.9 + ay * Lc * 0.35 : k === 1 ? -tfy * Wd * 0.8 - ay * Lc * 0.3 : -tfy * Wd * 0.4 + ay * Lc * 0.4);
        const nx = tfx * 0.03 + ax * 0.02;
        const ny = tfy * 0.03 + ay * 0.02;
        ctx.moveTo(fx0 + nx, fy0 + ny);
        ctx.lineTo(tipx, tipy);
        ctx.lineTo(fx0 - nx, fy0 - ny);
      }
    }
    if (type === 'screamer') {
      // huge dislocated maw gap under the small head
      const dep = 1.35 + 1.7 * gape;
      SX[0] = nhx + hfx * rx * 0.3 - hux * ry * 0.5;
      SY[0] = nhy + hfy * rx * 0.3 - huy * ry * 0.5;
      SX[1] = nhx + hfx * rx * 2.1 - hux * ry * 0.25;
      SY[1] = nhy + hfy * rx * 2.1 - huy * ry * 0.25;
      SX[2] = nhx + hfx * rx * (1.75 + 0.35 * gape) - hux * ry * dep;
      SY[2] = nhy + hfy * rx * (1.75 + 0.35 * gape) - huy * ry * dep;
      SX[3] = nhx + hfx * rx * 0.35 - hux * ry * (dep * 0.86);
      SY[3] = nhy + hfy * rx * 0.35 - huy * ry * (dep * 0.86);
      SX[4] = nhx + hfx * rx * 0.12 - hux * ry * 0.7;
      SY[4] = nhy + hfy * rx * 0.12 - huy * ry * 0.7;
      smoothClosed(ctx, 5);
    } else {
      // face: dark ragged maw slit/gash under the small head (no teeth, no eyes)
      SX[0] = mawX + hfx * rx * 0.9;
      SY[0] = mawY + hfy * rx * 0.9;
      SX[1] = mawX + hfx * rx * 0.2 + hux * ry * 0.2;
      SY[1] = mawY + hfy * rx * 0.2 + huy * ry * 0.2;
      SX[2] = mawX - hfx * rx * 0.75 + hux * ry * 0.24;
      SY[2] = mawY - hfy * rx * 0.75 + huy * ry * 0.24;
      SX[3] = mawX - hfx * rx * 0.1 - hux * ry * 0.26;
      SY[3] = mawY - hfy * rx * 0.1 - huy * ry * 0.26;
      smoothClosed(ctx, 4);
    }
    // 2 seed-varied dark notches bitten from the back-hump / flank edge
    {
      const backK =
        type === 'runner' ? 0.42 : type === 'screamer' ? 0.4 : type === 'brute' ? 0.56 : type === 'colossus' ? 0.58 : 0.52;
      const bellyK =
        type === 'runner' ? 0.74 : type === 'screamer' ? 0.7 : type === 'brute' ? 1.12 : type === 'colossus' ? 1.16 : 1;
      const hA = hash01(g.seed * 6.1 + 1.4);
      const hB = hash01(g.seed * 8.7 + 3.2);
      const naU = 0.68 + 0.12 * hA;
      const naX = px + (g.topX - px) * naU + tbx * W * (backK * 0.96) + tdx * W * 0.03;
      const naY = py + (g.topY - py) * naU + tby * W * (backK * 0.96) + tdy * W * 0.03;
      const nwA = W * (0.09 + 0.05 * hA);
      notchSub(
        ctx,
        naX + tdx * nwA,
        naY + tdy * nwA,
        naX - tbx * W * (0.17 + 0.06 * hB),
        naY - tby * W * (0.17 + 0.06 * hB),
        naX - tdx * nwA,
        naY - tdy * nwA,
      );
      const nbU = 0.26 + 0.12 * hB;
      const nbX = px + (g.topX - px) * nbU + tfx * W * (bellyK * 0.42) + tdx * W * 0.02;
      const nbY = py + (g.topY - py) * nbU + tfy * W * (bellyK * 0.42) + tdy * W * 0.02;
      const nwB = W * (0.07 + 0.05 * hB);
      notchSub(
        ctx,
        nbX + tdx * nwB,
        nbY + tdy * nwB,
        nbX - tfx * W * (0.15 + 0.06 * hA),
        nbY - tfy * W * (0.15 + 0.06 * hA),
        nbX - tdx * nwB,
        nbY - tdy * nwB,
      );
    }
    ctx.fill();
  }

  /* ---- 13. small hunched head lump (no oval cranium, no eye sockets) ---- */
  {
    ctx.fillStyle = colHi;
    ctx.beginPath();
    SX[0] = nhx - hfx * rx * 0.9 - hux * ry * 0.1;
    SY[0] = nhy - hfy * rx * 0.9 - huy * ry * 0.1;
    SX[1] = nhx - hfx * rx * 0.55 + hux * ry * 0.85;
    SY[1] = nhy - hfy * rx * 0.55 + huy * ry * 0.85;
    SX[2] = nhx + hfx * rx * 0.3 + hux * ry * 0.98;
    SY[2] = nhy + hfy * rx * 0.3 + huy * ry * 0.98;
    SX[3] = nhx + hfx * rx * 1.15 + hux * ry * 0.2;
    SY[3] = nhy + hfy * rx * 1.15 + huy * ry * 0.2;
    SX[4] = nhx + hfx * rx * 0.55 - hux * ry * 0.85;
    SY[4] = nhy + hfy * rx * 0.55 - huy * ry * 0.85;
    smoothClosed(ctx, 5);
    ctx.fill();
  }

  /* ---- 14. screamer: fleshy lower mandible lobe under the dislocated maw ---- */
  if (type === 'screamer') {
    const dep = 1.35 + 1.7 * gape;
    const bx0 = nhx + hfx * rx * 0.25 - hux * ry * (dep * 0.82);
    const by0 = nhy + hfy * rx * 0.25 - huy * ry * (dep * 0.82);
    const bx1 = nhx + hfx * rx * (1.85 + 0.4 * gape) - hux * ry * (dep * 0.9);
    const by1 = nhy + hfy * rx * (1.85 + 0.4 * gape) - huy * ry * (dep * 0.9);
    const nx = hux * rx * 0.34;
    const ny = huy * rx * 0.34;
    SX[0] = bx0 - nx;
    SY[0] = by0 - ny;
    SX[1] = (bx0 + bx1) * 0.5 - nx * 1.15;
    SY[1] = (by0 + by1) * 0.5 - ny * 1.15;
    SX[2] = bx1 - nx * 0.5;
    SY[2] = by1 - ny * 0.5;
    SX[3] = bx1 + nx * 0.45;
    SY[3] = by1 + ny * 0.45;
    SX[4] = bx0 + nx * 0.8;
    SY[4] = by0 + ny * 0.8;
    ctx.fillStyle = colBody;
    ctx.beginPath();
    smoothClosed(ctx, 5);
    ctx.fill();
  }

  /* ---- 14b. screaming: white-hot throat glow inside the dislocated maw + short rays ---- */
  if (type === 'screamer' && g.screamAmt > 0.05) {
    const sm = g.screamAmt;
    const dep = 1.35 + 1.7 * gape;
    const mxp = nhx + hfx * rx * (0.85 + 0.15 * gape) - hux * ry * (dep * 0.48);
    const myp = nhy + hfy * rx * (0.85 + 0.15 * gape) - huy * ry * (dep * 0.48);
    const rr = Math.max(0.02, rx * (0.7 + 0.28 * gape + 0.2 * sm));
    ctx.fillStyle = C_HOT2;
    ctx.globalAlpha = 0.34 + 0.44 * sm;
    ctx.beginPath();
    ctx.ellipse(mxp, myp, rr * 1.25, rr, g.headAngle - Math.PI * 0.5, 0, TAU);
    ctx.fill();
    ctx.fillStyle = WHITE;
    ctx.globalAlpha = 0.82 * sm;
    ctx.beginPath();
    ctx.ellipse(mxp, myp, rr * 0.56, rr * 0.48, g.headAngle - Math.PI * 0.5, 0, TAU);
    ctx.fill();
    ctx.globalAlpha = 1;
    const baseAng = Math.atan2(hfy, hfx);
    ctx.strokeStyle = C_HOT;
    ctx.lineWidth = 0.014 + rr * 0.1 * sm;
    ctx.globalAlpha = 0.38 + 0.5 * sm;
    ctx.beginPath();
    for (let k = 0; k < 4; k++) {
      const off = (k - 1.5) * 0.42;
      const a0 = baseAng + off;
      const r0 = rr * 1.25;
      const r1 = r0 + rr * (0.9 + 0.9 * sm);
      ctx.moveTo(mxp + Math.cos(a0) * r0, myp + Math.sin(a0) * r0);
      ctx.lineTo(mxp + Math.cos(a0) * r1, myp + Math.sin(a0) * r1);
    }
    ctx.stroke();
    ctx.globalAlpha = 1;
  }

  /* ---- 15. stubby finger nubs + stubby toes (batched, 1 stroke path) ---- */
  if (g.hasLA || g.hasRA || g.hasLL || g.hasRL) {
    const nubW = Math.min(0.034, Math.max(0.024, ((armLw + armRw) * 0.26)));
    ctx.strokeStyle = colHi;
    ctx.lineWidth = nubW;
    ctx.beginPath();
    if (g.hasRA) {
      const bx = g.hrx + hdirRx * tipLenR * 0.72;
      const by = g.hry + hdirRy * tipLenR * 0.72;
      const ba = Math.atan2(hdirRy, hdirRx);
      const heavy = type === 'brute' || type === 'colossus';
      for (let k = 0; k < 2; k++) {
        const t = k === 0 ? -1 : 1;
        const a = ba + t * 0.42;
        const len = 0.04 + (heavy ? 0.014 : 0.008);
        ctx.moveTo(bx - hdirRx * 0.008, by - hdirRy * 0.008);
        ctx.lineTo(bx + Math.cos(a) * len, by + Math.sin(a) * len);
      }
    }
    if (g.hasLA) {
      const bx = g.hlx + hdirLx * tipLenL * 0.7;
      const by = g.hly + hdirLy * tipLenL * 0.7;
      const ba = Math.atan2(hdirLy, hdirLx);
      for (let k = 0; k < 2; k++) {
        const t = k === 0 ? -1 : 1;
        const a = ba + t * 0.36;
        ctx.moveTo(bx, by);
        ctx.lineTo(bx + Math.cos(a) * 0.038, by + Math.sin(a) * 0.038);
      }
    }
    if (g.hasRL) {
      const bx = footTipRx - Math.cos(footAngR) * 0.01;
      const by = footTipRy - Math.sin(footAngR) * 0.01;
      for (let k = 0; k < 2; k++) {
        const a = footAngR + (k === 0 ? -0.27 : 0.27);
        ctx.moveTo(bx, by);
        ctx.lineTo(bx + Math.cos(a) * 0.038, by + Math.sin(a) * 0.038);
      }
    }
    if (g.hasLL) {
      const bx = footTipLx - Math.cos(footAngL) * 0.01;
      const by = footTipLy - Math.sin(footAngL) * 0.01;
      for (let k = 0; k < 2; k++) {
        const a = footAngL + (k === 0 ? -0.27 : 0.27);
        ctx.moveTo(bx, by);
        ctx.lineTo(bx + Math.cos(a) * 0.038, by + Math.sin(a) * 0.038);
      }
    }
    ctx.stroke();
  }

  /* ---- 16. tiny white-hot chest ember sliver (or exposed colossus core) ---- */
  const exposedCol = type === 'colossus' && g.exposed;
  if (exposedCol) {
    const ph3 = g.bossPhase >= 3;
    const pulse = g.bossPulse;
    // tiny ragged ember core (white sliver span < 0.12u; dark torn cavity dominates)
    const rO = Math.min(0.056, Math.max(0.032, W * (ph3 ? 0.085 : 0.068))) * (0.92 + 0.14 * pulse);
    const ccx = g.cx + tfx * W * 0.02;
    const ccy = g.cy + tfy * W * 0.02;
    // low warm bloom inside the dark cavity (kept faint so white stays a small hotspot)
    ctx.fillStyle = C_HOT2;
    ctx.globalAlpha = 0.2 + 0.1 * pulse;
    ctx.beginPath();
    ctx.ellipse(ccx, ccy, rO * 1.75, rO * 1.25, g.torsoAngle - Math.PI * 0.5, 0, TAU);
    ctx.fill();
    ctx.globalAlpha = 1;
    // ragged jagged white-hot ember sliver (small, narrow, elongated along the split)
    ctx.fillStyle = WHITE;
    ctx.globalAlpha = 0.94;
    ctx.beginPath();
    ctx.moveTo(ccx + tdx * rO * 0.95 + tfx * rO * 0.1, ccy + tdy * rO * 0.95 + tfy * rO * 0.1);
    ctx.lineTo(ccx + tdx * rO * 0.1 + tfx * rO * 0.32, ccy + tdy * rO * 0.1 + tfy * rO * 0.32);
    ctx.lineTo(ccx - tdx * rO * 0.55 + tfx * rO * 0.24, ccy - tdy * rO * 0.55 + tfy * rO * 0.24);
    ctx.lineTo(ccx - tdx * rO * 1.0 - tfx * rO * 0.08, ccy - tdy * rO * 1.0 - tfy * rO * 0.08);
    ctx.lineTo(ccx - tdx * rO * 0.38 - tfx * rO * 0.26, ccy - tdy * rO * 0.38 - tfy * rO * 0.26);
    ctx.lineTo(ccx + tdx * rO * 0.42 - tfx * rO * 0.26, ccy + tdy * rO * 0.42 - tfy * rO * 0.26);
    // fill auto-closes the sliver subpath (no closePath call)
    ctx.fill();
    ctx.globalAlpha = 1;
    // torn pale shell fangs curling into the split (1 fill)
    const Lc = Math.min(L * (ph3 ? 0.5 : 0.4), W * (ph3 ? 0.8 : 0.65));
    const Wd = Math.min(W * (ph3 ? 0.43 : 0.33), L * (ph3 ? 0.42 : 0.32)) * (0.88 + 0.24 * pulse);
    ctx.fillStyle = colTop;
    ctx.globalAlpha = 0.72;
    ctx.beginPath();
    const f1x = ccx + tdx * Lc * 0.55 + tfx * Wd * 0.9;
    const f1y = ccy + tdy * Lc * 0.55 + tfy * Wd * 0.9;
    ctx.moveTo(f1x, f1y);
    ctx.lineTo(f1x + tfx * Wd * 0.4 - tdx * W * 0.06, f1y + tfy * Wd * 0.4 - tdy * W * 0.06);
    ctx.lineTo(ccx + tdx * Lc * 0.12 + tfx * Wd * 1.2, ccy + tdy * Lc * 0.12 + tfy * Wd * 1.2);
    const f2x = ccx - tdx * Lc * 0.4 + tfx * Wd * 0.75;
    const f2y = ccy - tdy * Lc * 0.4 + tfy * Wd * 0.75;
    ctx.moveTo(f2x, f2y);
    ctx.lineTo(f2x - tfx * Wd * 0.36 - tdx * W * 0.05, f2y - tfy * Wd * 0.36 - tdy * W * 0.05);
    ctx.lineTo(ccx - tdx * Lc, ccy - tdy * Lc);
    if (ph3) {
      const f3x = ccx + tdx * Lc * 0.6 - tfx * Wd * 0.85;
      const f3y = ccy + tdy * Lc * 0.6 - tfy * Wd * 0.85;
      ctx.moveTo(f3x, f3y);
      ctx.lineTo(f3x - tfx * Wd * 0.34 + tdx * W * 0.04, f3y - tfy * Wd * 0.34 + tdy * W * 0.04);
      ctx.lineTo(ccx + tdx * Lc, ccy + tdy * Lc);
    }
    ctx.fill();
    ctx.globalAlpha = 1;
    // marked colossus: rose veins crawling out of the cavity (1 stroke)
    if (g.redMarked) {
      const bb = g.burning ? 1.14 : 1;
      ctx.strokeStyle = C_RED_HOT;
      ctx.lineWidth = W * (ph3 ? 0.032 : 0.026);
      ctx.globalAlpha = clamp01((0.55 + 0.35 * pulse) * bb);
      ctx.beginPath();
      SX[0] = ccx + tdx * rO * 0.5 + tfx * rO * 0.2;
      SY[0] = ccy + tdy * rO * 0.5 + tfy * rO * 0.2;
      SX[1] = ccx + tdx * Lc * 0.55 + tfx * Wd * 0.5;
      SY[1] = ccy + tdy * Lc * 0.55 + tfy * Wd * 0.5;
      SX[2] = ccx + tdx * Lc * 0.82 + tfx * Wd * 0.28;
      SY[2] = ccy + tdy * Lc * 0.82 + tfy * Wd * 0.28;
      smoothOpen(ctx, 3);
      SX[0] = ccx - tdx * rO * 0.5 - tfx * rO * 0.15;
      SY[0] = ccy - tdy * rO * 0.5 - tfy * rO * 0.15;
      SX[1] = ccx - tdx * Lc * 0.55 - tfx * Wd * 0.45;
      SY[1] = ccy - tdy * Lc * 0.55 - tfy * Wd * 0.45;
      SX[2] = ccx - tdx * Lc * 0.78 - tfx * Wd * 0.2;
      SY[2] = ccy - tdy * Lc * 0.78 - tfy * Wd * 0.2;
      smoothOpen(ctx, 3);
      if (ph3) {
        // phase 3: extra torn rose vein branching toward the front fissure
        SX[0] = ccx + tdx * rO * 0.4 + tfx * rO * 0.2;
        SY[0] = ccy + tdy * rO * 0.4 + tfy * rO * 0.2;
        SX[1] = ccx + tdx * Lc * 0.32 + tfx * Wd * 0.6;
        SY[1] = ccy + tdy * Lc * 0.32 + tfy * Wd * 0.6;
        SX[2] = ccx + tdx * Lc * 0.5 + tfx * Wd * 0.86;
        SY[2] = ccy + tdy * Lc * 0.5 + tfy * Wd * 0.86;
        smoothOpen(ctx, 3);
      }
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
  } else {
    // tiny irregular white-hot ember sliver (2-quad lens, span < 0.12u) inside the dark chest gash
    const emBase = Math.min(0.05, Math.max(0.018, W * 0.12));
    const em = Math.min(
      0.052,
      emBase * (g.crawling ? 1.3 : 1) * (g.enraged ? 1.12 : 1) * (g.burning ? 1.06 : 1),
    );
    const ccx = g.cx + tfx * W * 0.02;
    const ccy = g.cy + tfy * W * 0.02;
    ctx.fillStyle = WHITE;
    ctx.globalAlpha = 0.94;
    ctx.beginPath();
    ctx.moveTo(ccx + tdx * em + tfx * em * 0.28, ccy + tdy * em + tfy * em * 0.28);
    ctx.quadraticCurveTo(
      ccx + tfx * em * 0.34 - tdx * em * 0.1,
      ccy + tfy * em * 0.34 - tdy * em * 0.1,
      ccx - tdx * em * 0.92 - tfx * em * 0.2,
      ccy - tdy * em * 0.92 - tfy * em * 0.2,
    );
    ctx.quadraticCurveTo(
      ccx - tfx * em * 0.3 + tdx * em * 0.12,
      ccy - tfy * em * 0.3 + tdy * em * 0.12,
      ccx + tdx * em + tfx * em * 0.28,
      ccy + tdy * em + tfy * em * 0.28,
    );
    ctx.fill();
    ctx.globalAlpha = 1;
  }

  /* ---- 17. dark creases / skin folds / damage tears / colossus seams (1 stroke) ---- */
  {
    ctx.strokeStyle = C_CREASE;
    ctx.lineWidth = Math.max(0.022, W * 0.1);
    ctx.beginPath();
    const eRh = armRw * 0.86 * 0.56;
    const kRh = legRw * 0.88 * 0.56;
    if (g.hasRA) addJointCrease(ctx, g.srx, g.sry, g.erx, g.ery, g.hrx, g.hry, eRh);
    if (g.hasRL) addJointCrease(ctx, g.hprx, g.hpry, g.krx, g.kry, g.frx, g.fry, kRh);
    // near-arm / near-thigh inner separation creases (limb flesh overlapping torso)
    if (g.hasRA) {
      let ux = g.erx - g.srx;
      let uy = g.ery - g.sry;
      const ul = Math.hypot(ux, uy) || 1;
      ux /= ul;
      uy /= ul;
      const px0 = uy; // inner/back side (negated p1)
      const py0 = -ux;
      SX[0] = g.srx + ux * 0.03 - px0 * armRw * 0.34;
      SY[0] = g.sry + uy * 0.03 - py0 * armRw * 0.34;
      SX[1] = g.srx + ux * ul * 0.52 - px0 * armRw * 0.46;
      SY[1] = g.sry + uy * ul * 0.52 - py0 * armRw * 0.46;
      SX[2] = g.erx - ux * 0.04 - px0 * armRw * 0.38;
      SY[2] = g.ery - uy * 0.04 - py0 * armRw * 0.38;
      smoothOpen(ctx, 3);
    }
    if (g.hasRL) {
      let ux = g.krx - g.hprx;
      let uy = g.kry - g.hpry;
      const ul = Math.hypot(ux, uy) || 1;
      ux /= ul;
      uy /= ul;
      const px0 = uy;
      const py0 = -ux;
      SX[0] = g.hprx + ux * 0.04 - px0 * legRw * 0.32;
      SY[0] = g.hpry + uy * 0.04 - py0 * legRw * 0.32;
      SX[1] = g.hprx + ux * ul * 0.5 - px0 * legRw * 0.44;
      SY[1] = g.hpry + uy * ul * 0.5 - py0 * legRw * 0.44;
      SX[2] = g.krx - ux * 0.05 - px0 * legRw * 0.36;
      SY[2] = g.kry - uy * 0.05 - py0 * legRw * 0.36;
      smoothOpen(ctx, 3);
    }
    // flank skin fold (belly fold is covered by the shadow crescent below)
    SX[0] = px + (g.topX - px) * 0.36 + tbx * W * 0.3;
    SY[0] = py + (g.topY - py) * 0.36 + tby * W * 0.3;
    SX[1] = px + (g.topX - px) * 0.44 + tbx * W * 0.2 + tfx * W * 0.02;
    SY[1] = py + (g.topY - py) * 0.44 + tby * W * 0.2 + tfy * W * 0.02;
    SX[2] = px + (g.topX - px) * 0.52 + tbx * W * 0.08;
    SY[2] = py + (g.topY - py) * 0.52 + tby * W * 0.08;
    smoothOpen(ctx, 3);
    // three extra subtle shoulder / back / rib skin-fold wrinkles (same fold stroke path)
    if (g.hasRA) {
      SX[0] = g.srx + tfx * W * 0.06 + tdx * W * 0.24;
      SY[0] = g.sry + tfy * W * 0.06 + tdy * W * 0.24;
      SX[1] = g.srx + tfx * W * 0.24 + tdx * W * 0.2;
      SY[1] = g.sry + tfy * W * 0.24 + tdy * W * 0.2;
      SX[2] = g.srx + tfx * W * 0.34 + tdx * W * 0.02;
      SY[2] = g.sry + tfy * W * 0.34 + tdy * W * 0.02;
      smoothOpen(ctx, 3);
    }
    // back / lat fold below the hump
    SX[0] = px + (g.topX - px) * 0.74 + tbx * W * 0.34;
    SY[0] = py + (g.topY - py) * 0.74 + tby * W * 0.34;
    SX[1] = px + (g.topX - px) * 0.62 + tbx * W * 0.26;
    SY[1] = py + (g.topY - py) * 0.62 + tby * W * 0.26;
    SX[2] = px + (g.topX - px) * 0.52 + tbx * W * 0.14;
    SY[2] = py + (g.topY - py) * 0.52 + tby * W * 0.14;
    smoothOpen(ctx, 3);
    // oblique rib fold under the chest
    SX[0] = px + (g.topX - px) * 0.56 + tfx * W * 0.3;
    SY[0] = py + (g.topY - py) * 0.56 + tfy * W * 0.3;
    SX[1] = px + (g.topX - px) * 0.48 + tfx * W * 0.22;
    SY[1] = py + (g.topY - py) * 0.48 + tfy * W * 0.22;
    SX[2] = px + (g.topX - px) * 0.4 + tfx * W * 0.04;
    SY[2] = py + (g.topY - py) * 0.4 + tfy * W * 0.04;
    smoothOpen(ctx, 3);
    // 2 stronger chest/flank rib slits
    SX[0] = px + (g.topX - px) * 0.64 + tfx * W * 0.34 + tbx * W * 0.03;
    SY[0] = py + (g.topY - py) * 0.64 + tfy * W * 0.34 + tby * W * 0.03;
    SX[1] = px + (g.topX - px) * 0.56 + tfx * W * 0.24 + tbx * W * 0.04;
    SY[1] = py + (g.topY - py) * 0.56 + tfy * W * 0.24 + tby * W * 0.04;
    SX[2] = px + (g.topX - px) * 0.48 + tfx * W * 0.1;
    SY[2] = py + (g.topY - py) * 0.48 + tfy * W * 0.1;
    smoothOpen(ctx, 3);
    SX[0] = px + (g.topX - px) * 0.46 + tfx * W * 0.38 + tbx * W * 0.02;
    SY[0] = py + (g.topY - py) * 0.46 + tfy * W * 0.38 + tby * W * 0.02;
    SX[1] = px + (g.topX - px) * 0.4 + tfx * W * 0.28;
    SY[1] = py + (g.topY - py) * 0.4 + tfy * W * 0.28;
    SX[2] = px + (g.topX - px) * 0.32 + tfx * W * 0.14;
    SY[2] = py + (g.topY - py) * 0.32 + tfy * W * 0.14;
    smoothOpen(ctx, 3);
    // 2 short dark skin scratch/slash strokes (seed-varied)
    {
      const sh1 = hash01(g.seed * 9.3 + 2.7);
      const sh2 = hash01(g.seed * 7.1 + 5.4);
      let ax0 = px + (g.topX - px) * (0.48 + 0.08 * sh1) + tfx * W * 0.28 + tbx * W * 0.04;
      let ay0 = py + (g.topY - py) * (0.48 + 0.08 * sh1) + tfy * W * 0.28 + tby * W * 0.04;
      ctx.moveTo(ax0, ay0);
      ctx.lineTo(
        ax0 + tdx * W * (0.34 + 0.12 * sh1) - tfx * W * (0.16 + 0.08 * sh2),
        ay0 + tdy * W * (0.34 + 0.12 * sh1) - tfy * W * (0.16 + 0.08 * sh2),
      );
      ax0 = px + (g.topX - px) * (0.68 + 0.07 * sh2) - tbx * W * (0.18 + 0.08 * sh1);
      ay0 = py + (g.topY - py) * (0.68 + 0.07 * sh2) - tby * W * (0.18 + 0.08 * sh1);
      ctx.moveTo(ax0, ay0);
      ctx.lineTo(
        ax0 + tdx * W * (0.22 + 0.1 * sh2) + tbx * W * 0.12,
        ay0 + tdy * W * (0.22 + 0.1 * sh2) + tby * W * 0.12,
      );
    }
    // colossus: fused-lump slits and phase-1 closed seams
    if (type === 'colossus') {
      SX[0] = g.slx + tbx * W * 0.18 + tdx * W * 0.18;
      SY[0] = g.sly + tby * W * 0.18 + tdy * W * 0.18;
      SX[1] = g.slx + tbx * W * 0.23 + tdx * W * 0.26;
      SY[1] = g.sly + tby * W * 0.23 + tdy * W * 0.26;
      ctx.moveTo(SX[0], SY[0]);
      ctx.lineTo(SX[1], SY[1]);
      SX[0] = px + (g.topX - px) * 0.36 + tbx * W * 0.36;
      SY[0] = py + (g.topY - py) * 0.36 + tby * W * 0.36;
      SX[1] = px + (g.topX - px) * 0.42 + tbx * W * 0.41;
      SY[1] = py + (g.topY - py) * 0.42 + tby * W * 0.41;
      ctx.moveTo(SX[0], SY[0]);
      ctx.lineTo(SX[1], SY[1]);
      if (!g.exposed) {
        for (let k = 0; k < 3; k++) {
          const u = 0.28 + k * 0.22;
          const mxk = px + (g.topX - px) * u;
          const myk = py + (g.topY - py) * u;
          SX[0] = mxk + tbx * W * 0.4;
          SY[0] = myk + tby * W * 0.4;
          SX[1] = mxk + tdx * W * 0.04;
          SY[1] = myk + tdy * W * 0.04;
          SX[2] = mxk + tfx * W * 0.38;
          SY[2] = myk + tfy * W * 0.38;
          smoothOpen(ctx, 3);
        }
      }
    }
    // damaged limbs: ragged tear notches at mid-limb (adds crease ops, no extra path)
    if (g.hasLA && g.intLA < 0.45) {
      const mx = g.elx + (g.hlx - g.elx) * 0.45;
      const my = g.ely + (g.hly - g.ely) * 0.45;
      ctx.moveTo(mx - 0.03, my - armLw * 0.2);
      ctx.lineTo(mx + 0.012, my + armLw * 0.16);
      ctx.lineTo(mx + 0.035, my - armLw * 0.08);
    }
    if (g.hasRA && g.intRA < 0.45) {
      const mx = g.erx + (g.hrx - g.erx) * 0.45;
      const my = g.ery + (g.hry - g.ery) * 0.45;
      ctx.moveTo(mx - 0.03, my - armRw * 0.2);
      ctx.lineTo(mx + 0.012, my + armRw * 0.16);
      ctx.lineTo(mx + 0.035, my - armRw * 0.08);
    }
    if (g.hasLL && g.intLL < 0.45) {
      const mx = g.klx + (g.flx - g.klx) * 0.45;
      const my = g.kly + (g.fly - g.kly) * 0.45;
      ctx.moveTo(mx - 0.03, my - legLw * 0.2);
      ctx.lineTo(mx + 0.012, my + legLw * 0.16);
      ctx.lineTo(mx + 0.035, my - legLw * 0.08);
    }
    if (g.hasRL && g.intRL < 0.45) {
      const mx = g.krx + (g.frx - g.krx) * 0.45;
      const my = g.kry + (g.fry - g.kry) * 0.45;
      ctx.moveTo(mx - 0.03, my - legRw * 0.2);
      ctx.lineTo(mx + 0.012, my + legRw * 0.16);
      ctx.lineTo(mx + 0.035, my - legRw * 0.08);
    }
    ctx.stroke();
  }

  /* ---- 18. severed stumps (dark crimson-maroon cap + warm bone) ---- */
  if (!g.hasLA) drawStump(ctx, g.slx, g.sly, g.elx, g.ely, Math.max(0.055, armLw * 0.9), false);
  if (!g.hasRA) drawStump(ctx, g.srx, g.sry, g.erx, g.ery, Math.max(0.055, armRw * 0.9), false);
  if (!g.hasLL) drawStump(ctx, g.hplx, g.hply, g.klx, g.kly, Math.max(0.065, legLw * 0.9), false);
  if (!g.hasRL) drawStump(ctx, g.hprx, g.hpry, g.krx, g.kry, Math.max(0.065, legRw * 0.9), false);

  /* ---- 19. top-light ridge accents (1 stroke path, up to #efede6) ---- */
  {
    ctx.strokeStyle = colRidge;
    ctx.globalAlpha = 0.74;
    ctx.lineWidth = Math.max(0.014, W * 0.064);
    ctx.beginPath();
    // near upper-arm top light
    if (g.hasRA) {
      let ux = g.erx - g.srx;
      let uy = g.ery - g.sry;
      const ul = Math.hypot(ux, uy) || 1;
      ux /= ul;
      uy /= ul;
      const px0 = -uy;
      const py0 = ux;
      const off = armRw * 0.36;
      SX[0] = g.srx + ux * 0.045 + px0 * off * 0.7;
      SY[0] = g.sry + uy * 0.045 + py0 * off * 0.7;
      SX[1] = g.srx + ux * ul * 0.44 + px0 * off * 1.05;
      SY[1] = g.sry + uy * ul * 0.44 + py0 * off * 1.05;
      SX[2] = g.erx - ux * 0.05 + px0 * off * 0.62;
      SY[2] = g.ery - uy * 0.05 + py0 * off * 0.62;
      smoothOpen(ctx, 3);
    }
    // near thigh top light
    if (g.hasRL) {
      let ux = g.krx - g.hprx;
      let uy = g.kry - g.hpry;
      const ul = Math.hypot(ux, uy) || 1;
      ux /= ul;
      uy /= ul;
      const px0 = -uy;
      const py0 = ux;
      const off = legRw * 0.34;
      SX[0] = g.hprx + ux * 0.05 + px0 * off * 0.65;
      SY[0] = g.hpry + uy * 0.05 + py0 * off * 0.65;
      SX[1] = g.hprx + ux * ul * 0.42 + px0 * off * 1.05;
      SY[1] = g.hpry + uy * ul * 0.42 + py0 * off * 1.05;
      SX[2] = g.krx - ux * 0.06 + px0 * off * 0.6;
      SY[2] = g.kry - uy * 0.06 + py0 * off * 0.6;
      smoothOpen(ctx, 3);
    }
    // back / shoulder ridge light
    SX[0] = g.slx + tbx * W * 0.12 + tdx * W * 0.2;
    SY[0] = g.sly + tby * W * 0.12 + tdy * W * 0.2;
    SX[1] = px + (g.topX - px) * 0.74 + tbx * W * 0.36;
    SY[1] = py + (g.topY - py) * 0.74 + tby * W * 0.36;
    SX[2] = px + (g.topX - px) * 0.54 + tbx * W * 0.24;
    SY[2] = py + (g.topY - py) * 0.54 + tby * W * 0.24;
    smoothOpen(ctx, 3);
    // type-specific ridge
    if (type === 'runner') {
      SX[0] = px + (g.topX - px) * 0.34 + tbx * W * 0.34 + tdx * W * 0.05;
      SY[0] = py + (g.topY - py) * 0.34 + tby * W * 0.34 + tdy * W * 0.05;
      SX[1] = px + (g.topX - px) * 0.6 + tbx * W * 0.38 + tdx * W * 0.16;
      SY[1] = py + (g.topY - py) * 0.6 + tby * W * 0.38 + tdy * W * 0.16;
      SX[2] = px + (g.topX - px) * 0.82 + tbx * W * 0.3 - tdx * W * 0.08;
      SY[2] = py + (g.topY - py) * 0.82 + tby * W * 0.3 - tdy * W * 0.08;
      smoothOpen(ctx, 3);
    } else if (type === 'screamer') {
      // sinewy neck light along the stretched neck
      const nhr = g.headW * 0.3;
      SX[0] = g.srx + tfx * W * 0.1 + tdx * W * 0.14;
      SY[0] = g.sry + tfy * W * 0.1 + tdy * W * 0.14;
      SX[1] = (g.srx + g.hx) * 0.5 + tfx * nhr * 0.5;
      SY[1] = (g.sry + g.hy) * 0.5 + tfy * nhr * 0.5;
      SX[2] = g.hx + hfx * nhr * 0.8;
      SY[2] = g.hy + hfy * nhr * 0.8;
      smoothOpen(ctx, 3);
    } else if (type === 'brute') {
      // swollen shoulder top arc
      SX[0] = g.srx + tfx * W * 0.1 + tdx * W * 0.34;
      SY[0] = g.sry + tfy * W * 0.1 + tdy * W * 0.34;
      SX[1] = g.srx + tfx * W * 0.34 + tdx * W * 0.38;
      SY[1] = g.sry + tfy * W * 0.34 + tdy * W * 0.38;
      SX[2] = g.srx + tfx * W * 0.48 + tdx * W * 0.14;
      SY[2] = g.sry + tfy * W * 0.48 + tdy * W * 0.14;
      smoothOpen(ctx, 3);
    }
    ctx.stroke();
    ctx.globalAlpha = 1;
  }

  /* ---- 20. fine low-contrast stipple (2 batched fills, 10 tiny dots) ---- */
  drawStipples(ctx, g, false);
  drawStipples(ctx, g, true);

  /* ---- 21. red marks over body (marked creatures only; main layer only) ---- */
  if (g.redMarked) drawRedMarksOver(ctx, g);

  /* ---- 22. state accents (pale/hot, adapted to new anatomy) ---- */
  // attack impact ticks + spit flecks near impact phase 0.72..1.0
  if (g.attacking) {
    const ac = g.attackCycle;
    let ai = 0;
    if (ac >= 0.72 && ac <= 1.0001) ai = clamp01((ac - 0.72) / 0.28);
    if (ai > 0.01) {
      const st = g.attackStyle;
      let axx = nhx + hfx * rx * 1.9;
      let ayy = nhy + hfy * rx * 1.9;
      let dx = 1;
      let dy = 0;
      if (st === 'elbow') {
        const useR = g.hasRA || !g.hasLA;
        axx = useR ? g.erx : g.elx;
        ayy = useR ? g.ery : g.ely;
        dx = axx - (useR ? g.srx : g.slx);
        dy = ayy - (useR ? g.sry : g.sly);
      } else if (st === 'slam') {
        const useR = g.hasRA || !g.hasLA;
        axx = useR ? handTipRx : handTipLx;
        ayy = useR ? handTipRy : handTipLy;
        dx = useR ? hdirRx : hdirLx;
        dy = useR ? hdirRy : hdirLy;
      }
      const dl = Math.hypot(dx, dy);
      if (dl > 1e-4) {
        dx /= dl;
        dy /= dl;
      } else {
        dx = 1;
        dy = 0;
      }
      const len = 0.06 + 0.11 * ai;
      ctx.strokeStyle = C_HOT;
      ctx.lineWidth = 0.02;
      ctx.globalAlpha = 0.5 + 0.45 * ai;
      ctx.beginPath();
      for (let k = -1; k <= 1; k++) {
        const ang = k * 0.5;
        const ca = Math.cos(ang);
        const sa = Math.sin(ang);
        const ux = dx * ca - dy * sa;
        const uy = dx * sa + dy * ca;
        ctx.moveTo(axx + ux * 0.04, ayy + uy * 0.04);
        ctx.lineTo(axx + ux * len, ayy + uy * len);
      }
      ctx.stroke();
      ctx.fillStyle = C_HOT;
      ctx.globalAlpha = 0.55 + 0.35 * ai;
      ctx.beginPath();
      const fx1 = axx + dx * (len + 0.05) - dy * 0.035;
      const fy1 = ayy + dy * (len + 0.05) + dx * 0.035;
      const fx2 = axx + dx * (len + 0.09) + dy * 0.04;
      const fy2 = ayy + dy * (len + 0.09) - dx * 0.04;
      const r1 = 0.013 + 0.012 * ai;
      const r2 = 0.01 + 0.01 * ai;
      ctx.moveTo(fx1 + r1, fy1);
      ctx.arc(fx1, fy1, r1, 0, TAU);
      ctx.moveTo(fx2 + r2, fy2);
      ctx.arc(fx2, fy2, r2, 0, TAU);
      ctx.fill();
      ctx.globalAlpha = 1;
    }
  }

  // stunned: pale static arcs + rigid jitter ticks around the small head
  if (g.stunned) {
    const rr = Math.max(ry * 4.4, W * 0.62);
    const spin = g.time * 4.6 + g.seed * 2.3 + g.phase;
    ctx.strokeStyle = C_HOT2;
    ctx.globalAlpha = 0.42;
    ctx.lineWidth = 0.017;
    ctx.beginPath();
    const a1 = spin;
    ctx.moveTo(nhx + Math.cos(a1) * rr, nhy + Math.sin(a1) * rr);
    ctx.arc(nhx, nhy, rr, a1, a1 + 1.05);
    const a2 = spin + 2.1;
    const rr2 = rr * 0.68;
    ctx.moveTo(nhx + Math.cos(a2) * rr2, nhy + Math.sin(a2) * rr2);
    ctx.arc(nhx, nhy, rr2, a2, a2 + 0.8);
    for (let k = 0; k < 3; k++) {
      const wob = g.time === 0 ? 0 : 0.22 * Math.sin(g.time * 41 + g.seed * 5 + k * 2.3);
      const a0 = k * 2.094 + 0.5 + wob;
      ctx.moveTo(nhx + Math.cos(a0) * rr * 1.12, nhy + Math.sin(a0) * rr * 1.12);
      ctx.lineTo(nhx + Math.cos(a0) * rr * 1.34, nhy + Math.sin(a0) * rr * 1.34);
    }
    ctx.stroke();
    ctx.globalAlpha = 1;
  }

  // burning: flickering embers + rising heat wisps above torso/head
  if (g.burning) {
    const baseX = g.cx;
    const baseY = Math.max(nhy, g.topY, g.cy) + ry * 1.2 + 0.06;
    const n = g.rm ? 2 : 4;
    ctx.fillStyle = C_HOT;
    ctx.globalAlpha = 0.68;
    ctx.beginPath();
    for (let k = 0; k < n; k++) {
      const h1 = hash01(g.seed * 3.7 + k * 7.13 + 1.3);
      const h2 = hash01(g.seed * 5.1 + k * 3.71 + 4.7);
      let rise: number;
      if (g.rm) rise = 0.25 + h2 * 0.4;
      else {
        const raw = g.time * (0.55 + 0.35 * h1) + h2;
        rise = raw - Math.floor(raw);
      }
      const ex = baseX + (h1 - 0.5) * W * 1.9 + (g.rm ? 0 : Math.sin(g.time * 3.1 + k * 2.1 + g.seed) * 0.025);
      const ey = baseY + rise * 0.42;
      const er = 0.015 + 0.011 * h1;
      ctx.moveTo(ex + er, ey);
      ctx.arc(ex, ey, er, 0, TAU);
    }
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.strokeStyle = C_HOT2;
    ctx.lineWidth = 0.013;
    ctx.globalAlpha = 0.34;
    ctx.beginPath();
    for (let k = 0; k < 2; k++) {
      const wx =
        baseX +
        (k === 0 ? -1 : 1) * W * 0.38 +
        (g.rm ? 0 : Math.sin(g.time * 2.7 + k * 1.9 + g.seed) * 0.025);
      const wy = baseY + 0.02 + k * 0.03;
      const wh = g.rm ? 0.16 : 0.24 + 0.05 * Math.sin(g.time * 5 + k);
      ctx.moveTo(wx, wy);
      ctx.quadraticCurveTo(
        wx + 0.04 + (g.rm ? 0 : Math.sin(g.time * 4 + k) * 0.02),
        wy + wh * 0.5,
        wx - 0.015,
        wy + wh,
      );
    }
    ctx.stroke();
    ctx.globalAlpha = 1;
  }

  // slow: dashed suppression arcs + scan ticks, dash restored
  if (g.slow) {
    const rr = Math.max(W * 1.35 + 0.12, 0.32);
    const rc0 = (g.cx + px) * 0.5;
    const rc1 = (g.cy + py) * 0.5;
    const rot = g.seed * 1.7 + g.time * 0.7;
    ctx.strokeStyle = C_HOT2;
    ctx.globalAlpha = 0.36;
    ctx.lineWidth = 0.016;
    ctx.setLineDash([W * 0.2, W * 0.16]);
    ctx.beginPath();
    const arc1 = rot;
    ctx.moveTo(rc0 + Math.cos(arc1) * rr, rc1 + Math.sin(arc1) * rr);
    ctx.arc(rc0, rc1, rr, arc1, arc1 + 0.8);
    const arc2 = rot + 2.09;
    ctx.moveTo(rc0 + Math.cos(arc2) * rr, rc1 + Math.sin(arc2) * rr);
    ctx.arc(rc0, rc1, rr, arc2, arc2 + 0.8);
    const arc3 = rot + 4.19;
    ctx.moveTo(rc0 + Math.cos(arc3) * rr, rc1 + Math.sin(arc3) * rr);
    ctx.arc(rc0, rc1, rr, arc3, arc3 + 0.86);
    if (g.hasRL) {
      const mxk = (g.hprx + g.krx) * 0.5;
      const myk = (g.hpry + g.kry) * 0.5;
      const tdx0 = g.krx - g.hprx;
      const tdy0 = g.kry - g.hpry;
      const tl = Math.hypot(tdx0, tdy0) || 1;
      const pxk = -tdy0 / tl;
      const pyk = tdx0 / tl;
      const hl = legRw * 0.8;
      ctx.moveTo(mxk + pxk * hl, myk + pyk * hl);
      ctx.lineTo(mxk - pxk * hl, myk - pyk * hl);
    }
    if (g.hasRA) {
      const mxk = (g.srx + g.erx) * 0.5;
      const myk = (g.sry + g.ery) * 0.5;
      const tdx0 = g.erx - g.srx;
      const tdy0 = g.ery - g.sry;
      const tl = Math.hypot(tdx0, tdy0) || 1;
      const pxk = -tdy0 / tl;
      const pyk = tdx0 / tl;
      const hl = armRw * 0.8;
      ctx.moveTo(mxk + pxk * hl, myk + pyk * hl);
      ctx.lineTo(mxk - pxk * hl, myk - pyk * hl);
    }
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;
  }

  // hit: radial streak ticks around the torso (jitter/brightening handled outside)
  if (g.hit > 0.12) {
    const r0 = W * (0.95 + 0.15 * g.hit);
    ctx.strokeStyle = C_HOT2;
    ctx.lineWidth = 0.022;
    ctx.globalAlpha = 0.42 + 0.5 * g.hit;
    ctx.beginPath();
    for (let k = 0; k < 5; k++) {
      const a0 = g.seed * 2.7 + k * 1.2566 + g.hit * 0.3;
      const ca0 = Math.cos(a0);
      const sa0 = Math.sin(a0);
      const ri = r0 + (k % 2) * W * 0.25;
      const ro = ri + 0.07 + 0.14 * g.hit;
      ctx.moveTo(g.cx + ca0 * ri, g.cy + sa0 * ri);
      ctx.lineTo(g.cx + ca0 * ro, g.cy + sa0 * ro);
    }
    ctx.stroke();
    ctx.globalAlpha = 1;
  }

  ctx.globalAlpha = 1;
}

/**
 * Thin thermal glow pass for the low-res bloom buffer: small ground halo,
 * dim limb/spine centerlines, a small hot core and type/state accents.
 * Intentionally NO filled body silhouette — in dense packs an opaque white
 * body on the glow layer saturates the additive bloom and erases silhouettes.
 * All styles are pure white (alpha-only), balanced save/restore, zero allocs.
 */
function drawGlow(ctx: CanvasRenderingContext2D, g: Fig): void {
  const crowd = clamp01(g.crowd);
  // In dense packs the accumulated 3-pass screen bloom + halation lifts bodies
  // toward white; fade centerlines/halos much harder than in open ground while
  // keeping each individual hot core readable.
  const crowdDim = 1 - 0.68 * crowd;
  const haloAtt = 1 - 0.62 * crowd;
  const coreAtt = 1 - 0.22 * crowd;
  const type = g.type;
  ctx.save();
  try {
    drawGroundGlow(ctx, g);
    ctx.translate(g.bx + g.jitX, g.by + g.jitY);
    ctx.scale(g.scale * g.facing, -g.scale);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.fillStyle = WHITE;
    ctx.strokeStyle = WHITE;

    // Crawling: one thin, dim ring (cue, not a bullseye).
    if (g.crawling) {
      const rc =
        (g.torsoW * 0.62 + 0.22) *
        (1 + 0.05 * Math.sin(g.time * 6.2 + g.seed * 1.7)) *
        (1 - 0.12 * crowd);
      const rcx = (g.px + g.sx) * 0.5;
      const rcy = (g.py + g.sy) * 0.5;
      ctx.globalAlpha = 0.22 * (1 - 0.45 * crowd);
      ctx.lineWidth = 0.02;
      ctx.beginPath();
      ctx.ellipse(rcx, rcy, rc * 1.05, rc * 0.6, 0, 0, TAU);
      ctx.stroke();
    }

    // Haste: three short trailing streaks.
    if (g.haste) {
      const mx = (g.px + g.sx) * 0.5;
      const my = (g.py + g.sy) * 0.5;
      ctx.globalAlpha = 0.2 * crowdDim;
      ctx.lineWidth = 0.035;
      ctx.beginPath();
      for (let k = -1; k <= 1; k++) {
        const off = k * g.torsoW * 0.5;
        const ox = mx + g.tdx * off;
        const oy = my + g.tdy * off;
        let len = 0.2 + 0.06 * (k + 1);
        len *= g.rm ? 0.72 : 0.82 + 0.22 * Math.sin(g.time * 14 + k * 2.1 + g.seed);
        ctx.moveTo(ox - g.tfx * 0.04, oy - g.tfy * 0.04);
        ctx.lineTo(ox - g.tfx * (0.04 + len), oy - g.tfy * (0.04 + len));
      }
      ctx.stroke();
    }

    // Batched dim centerlines: spine + neck + near/far limbs in ONE stroke path.
    ctx.globalAlpha = (g.enraged || g.crawling ? 0.2 : 0.15) * crowdDim;
    ctx.lineWidth = Math.min(0.09, Math.max(0.018, g.torsoW * 0.17));
    ctx.beginPath();
    ctx.moveTo(g.px, g.py);
    ctx.lineTo(g.sx, g.sy);
    ctx.moveTo(g.sx, g.sy);
    ctx.lineTo(g.hx, g.hy);
    if (g.hasLL) {
      ctx.moveTo(g.hplx, g.hply);
      ctx.lineTo(g.klx, g.kly);
      ctx.lineTo(g.flx, g.fly);
    }
    if (g.hasRL) {
      ctx.moveTo(g.hprx, g.hpry);
      ctx.lineTo(g.krx, g.kry);
      ctx.lineTo(g.frx, g.fry);
    }
    if (g.hasLA) {
      ctx.moveTo(g.slx, g.sly);
      ctx.lineTo(g.elx, g.ely);
      ctx.lineTo(g.hlx, g.hly);
    }
    if (g.hasRA) {
      ctx.moveTo(g.srx, g.sry);
      ctx.lineTo(g.erx, g.ery);
      ctx.lineTo(g.hrx, g.hry);
    }
    ctx.stroke();

    // Screaming screamer: extra throat hotspot.
    if (g.screaming && type === 'screamer' && g.screamAmt > 0.08) {
      const mxp = (g.hcx + g.jawX) * 0.5 + g.hfx * g.headW * 0.18;
      const myp = (g.hcy + g.jawY) * 0.5 + g.hfy * g.headW * 0.18;
      ctx.globalAlpha = 0.3 * g.screamAmt * crowdDim;
      ctx.beginPath();
      ctx.arc(mxp, myp, Math.max(0.03, g.headW * 0.28), 0, TAU);
      ctx.fill();
    }

    // Exposed boss core: thin radial cracks radiating from the split.
    const exposedBoss = type === 'colossus' && g.exposed;
    if (exposedBoss) {
      const ph3 = g.bossPhase >= 3;
      const L = g.tlen * (ph3 ? 0.42 : 0.3);
      const Wd = g.torsoW * (ph3 ? 0.34 : 0.24);
      ctx.globalAlpha = 0.28 * crowdDim;
      ctx.lineWidth = g.torsoW * (ph3 ? 0.055 : 0.04);
      ctx.beginPath();
      ctx.moveTo(g.cx + g.tdx * L * 0.5, g.cy + g.tdy * L * 0.5);
      ctx.lineTo(g.cx + g.tdx * L, g.cy + g.tdy * L);
      ctx.moveTo(g.cx - g.tdx * L * 0.5, g.cy - g.tdy * L * 0.5);
      ctx.lineTo(g.cx - g.tdx * L, g.cy - g.tdy * L);
      ctx.moveTo(g.cx + g.tfx * Wd * 0.45, g.cy + g.tfy * Wd * 0.45);
      ctx.lineTo(g.cx + g.tfx * Wd, g.cy + g.tfy * Wd);
      ctx.moveTo(g.cx - g.tfx * Wd * 0.45, g.cy - g.tfy * Wd * 0.45);
      ctx.lineTo(g.cx - g.tfx * Wd, g.cy - g.tfy * Wd);
      if (ph3) {
        ctx.moveTo(
          g.cx + g.tdx * L * 0.25 + g.tfx * Wd * 0.5,
          g.cy + g.tdy * L * 0.25 + g.tfy * Wd * 0.5,
        );
        ctx.lineTo(
          g.cx + g.tdx * L * 0.32 + g.tfx * Wd * 1.05,
          g.cy + g.tdy * L * 0.32 + g.tfy * Wd * 1.05,
        );
        ctx.moveTo(
          g.cx - g.tdx * L * 0.2 - g.tfx * Wd * 0.5,
          g.cy - g.tdy * L * 0.2 - g.tfy * Wd * 0.5,
        );
        ctx.lineTo(
          g.cx - g.tdx * L * 0.28 - g.tfx * Wd * 1.05,
          g.cy - g.tdy * L * 0.28 - g.tfy * Wd * 1.05,
        );
      }
      ctx.stroke();
    }

    // White-hot core: the only strongly glowing element (mid halo fill also carries the
    // small head hotspot — one fewer fill path for the glow budget).
    let coreR = Math.min(0.075, Math.max(0.028, g.torsoW * 0.2));
    if (g.crawling) coreR *= 1.35;
    if (g.enraged) coreR *= 1.12;
    if (g.burning) coreR *= 1.08;
    if (exposedBoss) coreR = g.torsoW * (g.bossPhase >= 3 ? 0.17 : 0.12);
    // Exposed boss core: smaller hotspot with weaker mid halo so the torn cavity
    // stays dark and the bloom does not blow out into a white disc.
    ctx.globalAlpha = (exposedBoss ? 0.2 : 0.34) * haloAtt;
    ctx.beginPath();
    ctx.arc(g.cx, g.cy, coreR * 1.5, 0, TAU);
    const hSpotR = Math.max(0.022, g.headW * 0.2);
    ctx.moveTo(g.hcx + hSpotR, g.hcy);
    ctx.arc(g.hcx, g.hcy, hSpotR, 0, TAU);
    ctx.fill();
    ctx.globalAlpha = 0.86 * coreAtt;
    ctx.beginPath();
    ctx.arc(g.cx, g.cy, coreR, 0, TAU);
    ctx.fill();

    // Burning: a few faint rising embers (kept tiny).
    if (g.burning) {
      const baseY = Math.max(g.hcy, g.topY, g.cy) + g.headH * 0.35 + 0.06;
      const n = g.rm ? 2 : 3;
      ctx.globalAlpha = 0.28 * crowdDim;
      ctx.beginPath();
      for (let k = 0; k < n; k++) {
        const h1 = hash01(g.seed * 3.7 + k * 7.13 + 1.3);
        const h2 = hash01(g.seed * 5.1 + k * 3.71 + 4.7);
        let rise: number;
        if (g.rm) {
          rise = 0.25 + h2 * 0.4;
        } else {
          const raw = g.time * (0.55 + 0.35 * h1) + h2;
          rise = raw - Math.floor(raw);
        }
        const ex = g.cx + (h1 - 0.5) * g.torsoW * 1.7;
        const ey = baseY + rise * 0.4;
        const er = 0.018 + 0.012 * h1;
        ctx.moveTo(ex + er, ey);
        ctx.arc(ex, ey, er, 0, TAU);
      }
      ctx.fill();
    }

    // Hit flash: tiny radial ticks (short, dim).
    if (g.hit > 0.12) {
      const r0 = g.torsoW * (0.92 + 0.1 * g.hit);
      ctx.globalAlpha = 0.26 + 0.24 * g.hit;
      ctx.lineWidth = 0.028;
      ctx.beginPath();
      for (let k = 0; k < 4; k++) {
        const a0 = g.seed * 2.7 + k * 1.5708 + g.hit * 0.3;
        const ca0 = Math.cos(a0);
        const sa0 = Math.sin(a0);
        const ri = r0 + (k % 2) * g.torsoW * 0.18;
        const ro = ri + 0.05 + 0.08 * g.hit;
        ctx.moveTo(g.cx + ca0 * ri, g.cy + sa0 * ri);
        ctx.lineTo(g.cx + ca0 * ro, g.cy + sa0 * ro);
      }
      ctx.stroke();
    }
  } finally {
    ctx.restore();
  }
}

/* ------------------------------------------------------------------ */
/* Public entry point                                                  */
/* ------------------------------------------------------------------ */

/**
 * Draw one infected figure at `enemy.x, enemy.y` using the rig animation
 * snapshot in `vis`. Balanced save/restore on each context; never throws.
 */
export function drawEnemyFigure(
  cmd: CharacterDrawContext,
  enemy: Enemy,
  vis: EnemyVisualState,
): void {
  try {
    drawEnemyFigureInner(cmd, enemy, vis);
  } catch {
    // Never break the frame loop because of one malformed figure.
  }
}

function drawEnemyFigureInner(
  cmd: CharacterDrawContext,
  enemy: Enemy,
  vis: EnemyVisualState,
): void {
  if (!cmd || !enemy || !vis) return;
  const ctx = cmd.ctx;
  if (!ctx || typeof ctx.save !== 'function') return;
  const anim = vis.animator;
  if (!anim) return;
  if (typeof cmd.project !== 'function') return;

  // ---- base screen position ----
  let bx = NaN;
  let by = NaN;
  const base = cmd.project(fin(enemy.x, 0), fin(enemy.y, 0), 0);
  if (base) {
    bx = fin(base.x, NaN);
    by = fin(base.y, NaN);
  }
  if (!Number.isFinite(bx) || !Number.isFinite(by)) return;

  // ---- plan (fallback compute only when the animator hasn't produced one) ----
  let plan: RigPlan | undefined = anim.plan ?? vis.plan;
  if (!plan || typeof plan !== 'object') {
    try {
      plan = decideRigPlan(enemy, false);
    } catch {
      return;
    }
  }
  if (!plan) return;

  // ---- proportions ----
  let props: RigProportions | undefined = anim.proportions;
  if (!props || typeof props !== 'object') {
    try {
      props = getRigProportions(enemy.type);
    } catch {
      return;
    }
  }
  if (!props) return;

  // ---- skeleton (fallback re-solve if missing / non-finite) ----
  let sk = anim.skeleton;
  if (!skeletonOk(sk)) {
    try {
      const pose = anim.pose ?? makeFallbackPose(props);
      sk = solveRig(props, pose, sk);
    } catch {
      return;
    }
  }
  if (!skeletonOk(sk)) return;

  // ---- actorScale + scale (pixels per body unit); actorScale multiplies tilePx ----
  const actorRaw = fin(cmd.actorScale, 1);
  const actorScale = actorRaw > 0 ? (actorRaw < 0.25 ? 0.25 : actorRaw > 4 ? 4 : actorRaw) : 1;
  const tilePx = pos(cmd.tilePx, 64, 0.01) * actorScale;
  const nominal = pos(props.nominalHeight, 1, 1e-4);
  let heightPx = 0;
  try {
    heightPx = getFigureHeightPx(enemy.type, pos(enemy.radius, 0.24, 0.02), tilePx);
  } catch {
    heightPx = 0;
  }
  let scale = fin(heightPx, 0) / nominal;
  if (!(scale > 0) || !Number.isFinite(scale)) {
    scale = (pos(enemy.radius, 0.24, 0.02) * tilePx * 3.4) / nominal;
  }
  if (!(scale > 0) || !Number.isFinite(scale)) scale = 30;
  if (scale > 1e6) scale = 1e6;

  // ---- facing / timing / status ----
  const facing: number = vis.facing === -1 ? -1 : vis.facing === 1 ? 1 : anim.facing === -1 ? -1 : 1;
  const rm = !!cmd.reducedMotion;
  const rawTime = fin(cmd.time, 0);
  const time = rm ? 0 : rawTime;
  const seed = fin(anim.seed, fin(enemy.id, 1) * 0.137 + 1.1);
  const phase = fin(anim.phase, 0);

  const hitFlash = clamp01(fin(enemy.hitFlash, 0));
  const hitKick = clamp01(fin(vis.hitKick, 0));
  const rawJolt: unknown = anim.hitJolt;
  const hitJolt = clamp01(Math.abs(fin(rawJolt, 0)));
  const hit = clamp01(Math.max(hitFlash, hitKick * 0.85, hitJolt));
  let jitX = 0;
  let jitY = 0;
  if (hit > 0.02 && !rm) {
    const amp = Math.min(4.5, 1.0 + 3.5 * hit) * actorScale;
    jitX = (Math.sin(rawTime * 97 + seed * 17.3) + 0.5 * Math.sin(rawTime * 61 + seed * 5.7)) * amp;
    jitY = Math.cos(rawTime * 83 + seed * 11.1) * amp * 0.6;
  }

  const crawling = !!plan.crawling || !!plan.writhe;
  const writhe = !!plan.writhe || (plan.crawling && !plan.armCount && !plan.legCount);
  const quad = !!plan.quad && !crawling;
  const attacking = plan.action === 'attack';
  const stunned =
    plan.action === 'stunned' || enemy.moveState === 'stunned' || fin(enemy.stunTimer, 0) > 0;
  const burning = !!enemy.burning;
  const slow = fin(enemy.slowTimer, 0) > 0;
  const haste = fin(enemy.hasteTimer, 0) > 0;
  const enraged = !!plan.enraged || !!enemy.enraged;
  const bossPhase =
    enemy.bossPhase === 3 || plan.bossPhase === 3
      ? 3
      : enemy.bossPhase === 2 || plan.bossPhase === 2
        ? 2
        : 1;
  const exposed = enemy.type === 'colossus' && (bossPhase >= 2 || !!plan.exposedCore);

  const screamRaw = clamp01(fin(anim.scream, 0));
  const screaming = !!plan.screaming || screamRaw > 0.05 || fin(vis.screamTimer, 0) > 0;
  let screamAmt = 0;
  if (screaming) {
    const osc = 0.5 + 0.5 * Math.sin(time * 9 + seed * 2.7);
    screamAmt = clamp01(Math.max(screamRaw, 0.6 + 0.4 * osc));
  }

  const bossPulseRaw = 0.5 + 0.5 * Math.sin(time * (bossPhase >= 3 ? 6.1 : 4.4) + seed * 2.1);
  const bossBoost = clamp01(
    clamp01(fin(vis.bossFlash, 0)) * 0.7 +
      clamp01(fin(vis.roarTimer, 0)) * 0.45 +
      screamAmt * 0.35,
  );
  const bossPulse = clamp01(0.38 + 0.34 * bossPulseRaw + 0.5 * bossBoost);

  const attackCycle = fin(anim.attackCycle, 0);
  const poseJaw = anim.pose ? fin(anim.pose.jaw, 0.35) : plan.screaming ? 0.75 : 0.35;
  const jawGape = clamp01(poseJaw);
  const attackStyle: AttackStyle =
    plan.attackStyle === 'forehead' ||
    plan.attackStyle === 'bite' ||
    plan.attackStyle === 'elbow' ||
    plan.attackStyle === 'slam' ||
    plan.attackStyle === 'jaw'
      ? plan.attackStyle
      : 'slam';

  // ---- limbs / integrity ----
  const limbs = enemy.limbs;
  const integ = enemy.limbIntegrity;
  const hasLA = plan.hasLeftArm !== false && (limbs ? limbs.leftArm !== false : true);
  const hasRA = plan.hasRightArm !== false && (limbs ? limbs.rightArm !== false : true);
  const hasLL = plan.hasLeftLeg !== false && (limbs ? limbs.leftLeg !== false : true);
  const hasRL = plan.hasRightLeg !== false && (limbs ? limbs.rightLeg !== false : true);
  const intLA = integ ? clamp01(fin(integ.leftArm, 1)) : 1;
  const intRA = integ ? clamp01(fin(integ.rightArm, 1)) : 1;
  const intLL = integ ? clamp01(fin(integ.leftLeg, 1)) : 1;
  const intRL = integ ? clamp01(fin(integ.rightLeg, 1)) : 1;

  // ---- torso frame ----
  const px = sk.pelvis.x;
  const py = sk.pelvis.y;
  const sx = sk.spine.x;
  const sy = sk.spine.y;
  let tdx = sx - px;
  let tdy = sy - py;
  let tlen = Math.hypot(tdx, tdy);
  const torsoW0 = pos(props.torsoWidth, 0.28, 0.06);
  if (tlen > 1e-4) {
    tdx /= tlen;
    tdy /= tlen;
  } else {
    tdx = 0;
    tdy = 1;
    tlen = Math.max(0.18, torsoW0);
  }
  // forward normal (perpendicular toward local +x when upright) and back normal
  const tfx = tdy;
  const tfy = -tdx;
  const tbx = -tfx;
  const tby = -tfy;
  const smx = (sk.shoulderL.x + sk.shoulderR.x) * 0.5;
  const smy = (sk.shoulderL.y + sk.shoulderR.y) * 0.5;
  const topX = smx + tdx * torsoW0 * 0.12;
  const topY = smy + tdy * torsoW0 * 0.12;

  const headAngle = sk.headAngle;
  const hux = Math.cos(headAngle);
  const huy = Math.sin(headAngle);
  const hfx = Math.sin(headAngle);
  const hfy = -Math.cos(headAngle);

  // ---- fill scratch state ----
  G.bx = bx;
  G.by = by;
  G.jitX = jitX;
  G.jitY = jitY;
  G.scale = scale;
  G.tilePx = tilePx;
  G.actorScale = actorScale;
  G.crowd = clamp01(fin(vis.crowd, 0));
  G.speedNorm = Math.min(2, Math.max(0, fin(vis.speedNorm, 0)));
  G.redMarked = isRedMarked(fin(enemy.id, 0), enemy.type);
  G.facing = facing;
  G.time = time;
  G.rm = rm;
  G.seed = seed;
  G.phase = phase;
  G.type = enemy.type;

  G.px = px;
  G.py = py;
  G.sx = sx;
  G.sy = sy;
  G.cx = sk.core.x;
  G.cy = sk.core.y;
  G.hx = sk.head.x;
  G.hy = sk.head.y;
  G.hcx = sk.headCenter.x;
  G.hcy = sk.headCenter.y;
  G.jawX = sk.jaw.x;
  G.jawY = sk.jaw.y;
  G.torsoAngle = sk.torsoAngle;
  G.headAngle = headAngle;

  G.tdx = tdx;
  G.tdy = tdy;
  G.tfx = tfx;
  G.tfy = tfy;
  G.tbx = tbx;
  G.tby = tby;
  G.tlen = tlen;
  G.smx = smx;
  G.smy = smy;
  G.topX = topX;
  G.topY = topY;

  G.hux = hux;
  G.huy = huy;
  G.hfx = hfx;
  G.hfy = hfy;

  G.torsoW = torsoW0;
  G.headW = pos(props.headWidth, 0.18, 0.05);
  G.headH = pos(props.headSize, 0.2, 0.05);
  G.hipW = pos(props.hipWidth, 0.2, 0.05);
  G.armWL = Math.min(1.5, pos(props.armWidthL, 0.07, 0.022));
  G.armWR = Math.min(1.5, pos(props.armWidthR, 0.07, 0.022));
  G.legWL = Math.min(1.8, pos(props.legWidthL, 0.085, 0.024));
  G.legWR = Math.min(1.8, pos(props.legWidthR, 0.085, 0.024));

  G.slx = sk.shoulderL.x;
  G.sly = sk.shoulderL.y;
  G.elx = sk.elbowL.x;
  G.ely = sk.elbowL.y;
  G.hlx = sk.handL.x;
  G.hly = sk.handL.y;
  G.srx = sk.shoulderR.x;
  G.sry = sk.shoulderR.y;
  G.erx = sk.elbowR.x;
  G.ery = sk.elbowR.y;
  G.hrx = sk.handR.x;
  G.hry = sk.handR.y;
  G.hplx = sk.hipL.x;
  G.hply = sk.hipL.y;
  G.klx = sk.kneeL.x;
  G.kly = sk.kneeL.y;
  G.flx = sk.footL.x;
  G.fly = sk.footL.y;
  G.hprx = sk.hipR.x;
  G.hpry = sk.hipR.y;
  G.krx = sk.kneeR.x;
  G.kry = sk.kneeR.y;
  G.frx = sk.footR.x;
  G.fry = sk.footR.y;

  G.hasLA = hasLA;
  G.hasRA = hasRA;
  G.hasLL = hasLL;
  G.hasRL = hasRL;
  G.intLA = intLA;
  G.intRA = intRA;
  G.intLL = intLL;
  G.intRL = intRL;

  G.crawling = crawling || writhe;
  G.writhe = writhe;
  G.quad = quad;
  G.attacking = attacking;
  G.stunned = stunned;
  G.burning = burning;
  G.slow = slow;
  G.haste = haste;
  G.enraged = enraged;
  G.exposed = exposed;
  G.bossPhase = bossPhase;
  G.screaming = screaming;
  G.screamAmt = screamAmt;
  G.attackStyle = attackStyle;
  G.hit = hit;
  G.attackCycle = attackCycle;
  G.jawGape = jawGape;
  G.bossPulse = bossPulse;

  // ---- main layer ----
  ctx.save();
  try {
    drawGroundMain(ctx, G);
    ctx.translate(bx + jitX, by + jitY);
    ctx.scale(scale * facing, -scale);
    drawMainBody(ctx, G);
  } finally {
    ctx.restore();
  }

  // ---- glow layer (low-res bloom buffer, same CSS px coords) ----
  const glow = cmd.glowCtx;
  if (glow && typeof glow.save === 'function') {
    drawGlow(glow, G);
  }
}
