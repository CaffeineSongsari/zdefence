/**
 * 잔열: AFTERHEAT — procedural infected (enemy) figure renderer.
 *
 * Draws one infected at its ground position in the main canvas and (optionally)
 * in the low-res glow layer. Skeleton joints come from the rig solver
 * (`SolvedRig`, local body units, y-up); facing is applied here via
 * `translate(bx, by); scale(scale * facing, -scale)` so every local drawing call
 * is in body units and y-up. Contact shadow and ground halo are drawn in screen
 * px before that transform.
 *
 * Thermal feed art direction:
 *  - Infected are white-to-white-hot; terrain is dark. Only severed stumps get
 *    a low-saturation dark maroon tint (#5a2a26) + pale bone/tissue dot.
 *  - Glow layer gets THIN hot cores / centerlines / a small ground halo only
 *    (no opaque body blobs), so dense packs do not saturate the bloom buffer.
 *  - Main layer gets a dark contact outline under each silhouette so
 *    overlapping bodies stay separated; hot cores remain white.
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

/* Monochrome palette + the single maroon stump exception. */
const C_SHADOW = 'rgba(0,0,0,0.46)';
const C_SHADOW_LOW = 'rgba(0,0,0,0.38)';
const C_HALO_1 = 'rgba(255,255,255,0.03)';
const C_HALO_2 = 'rgba(255,255,255,0.055)';
const C_HALO_LOW1 = 'rgba(255,255,255,0.045)';
const C_HALO_LOW2 = 'rgba(255,255,255,0.08)';
const C_BODY_HOT = '#ffffff';
const C_BODY = '#dfdfdf';
const C_BODY_DIM = '#b2b2b2';
const C_FAR = '#9a9a9a';
const C_FAR_HOT = '#e8e8e8';
/** Dark contact outline under main-layer silhouettes (separates overlapping bodies). */
const C_OUTLINE = 'rgba(4,6,8,0.82)';
const OUTLINE_W = 0.036;
/** Subtle inner torso shading so bodies are not flat white slabs. */
const C_INNER = 'rgba(18,20,22,0.22)';
const C_STUMP = '#5a2a26';
const C_STUMP_DARK = '#3a1b19';
const C_BONE = '#d8c8c0';
const C_TEETH = '#f2ece6';
const C_DARK = 'rgba(16,16,16,0.82)';
const C_TORN = 'rgba(8,8,8,0.96)';
const C_DARK_SOFT = 'rgba(24,24,24,0.5)';
const C_RIB = 'rgba(60,60,60,0.42)';
const C_SEAM = 'rgba(40,40,40,0.36)';
const C_HI = 'rgba(255,255,255,0.3)';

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
  ctx.strokeStyle = C_DARK_SOFT;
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

/** Severed limb stump: dark maroon short cap + ragged edge + pale bone dot. */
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
  // dark maroon cap
  seg(ctx, jx, jy, ex, ey, w * 1.04, C_STUMP);
  // ragged torn edge
  ctx.strokeStyle = C_STUMP_DARK;
  ctx.lineWidth = Math.max(0.012, w * 0.24);
  ctx.beginPath();
  ctx.moveTo(ex, ey);
  ctx.lineTo(ex + dx * len * 0.42 + px * w * 0.42, ey + dy * len * 0.42 + py * w * 0.42);
  ctx.moveTo(ex, ey);
  ctx.lineTo(ex + dx * len * 0.38 - px * w * 0.46, ey + dy * len * 0.38 - py * w * 0.46);
  ctx.stroke();
  // pale bone / bright tissue dot (kept small so it reads as a cut, not a ball)
  ctx.fillStyle = C_BONE;
  ctx.beginPath();
  ctx.arc(ex, ey, Math.max(0.013, w * 0.25), 0, TAU);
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
  crowd: number;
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
  crowd: 0,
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
/* Body (local body units, y-up, facing applied by transform)          */
/* ------------------------------------------------------------------ */

/**
 * Dark contact silhouette painted UNDER the main-layer body. It expands every
 * body mass / limb by OUTLINE_W so overlapping white bodies (and limbs against
 * their own torso) retain a crisp dark contour instead of merging into one
 * white mass. Never drawn on the glow layer.
 */
function drawOutlinePass(ctx: CanvasRenderingContext2D, g: Fig): void {
  const O = OUTLINE_W;
  const torsoW = g.torsoW;
  const type = g.type;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // Far-side limbs.
  if (g.hasLA) {
    let w = g.armWL * (type === 'brute' ? 0.82 : type === 'runner' ? 0.9 : 1);
    stroke2(
      ctx,
      g.slx,
      g.sly,
      g.elx,
      g.ely,
      g.hlx,
      g.hly,
      Math.max(0.03, w) + O * 2,
      C_OUTLINE,
    );
  }
  if (g.hasLL) {
    const w = g.legWL * (type === 'brute' ? 1.12 : 1);
    strokeLeg(
      ctx,
      g.hplx,
      g.hply,
      g.klx,
      g.kly,
      g.flx,
      g.fly,
      Math.max(0.035, w) + O * 2,
      C_OUTLINE,
    );
  }

  // Core torso mass (expanded capsule + pelvis).
  const waist = Math.max(torsoW * 0.72, g.hipW * 0.88, 0.07);
  const chest = Math.max(torsoW * 1.06, 0.09);
  seg(ctx, g.px, g.py, g.topX, g.topY, Math.max(waist, chest) + O * 2, C_OUTLINE);
  fillEll(ctx, g.px, g.py, torsoW * 0.46 + O, Math.max(0.05, torsoW * 0.34) + O, 0, C_OUTLINE);

  // Type-specific masses that stick out beyond the torso capsule.
  if (type === 'walker') {
    const hx0 = g.topX + g.tbx * torsoW * 0.34 - g.tdx * torsoW * 0.22;
    const hy0 = g.topY + g.tby * torsoW * 0.34 - g.tdy * torsoW * 0.22;
    fillEll(ctx, hx0, hy0, torsoW * 0.42 + O, torsoW * 0.3 + O, g.torsoAngle, C_OUTLINE);
  } else if (type === 'brute') {
    const m1x = g.srx + g.tbx * torsoW * 0.08 + g.tdx * torsoW * 0.14;
    const m1y = g.sry + g.tby * torsoW * 0.08 + g.tdy * torsoW * 0.14;
    fillEll(ctx, m1x, m1y, torsoW * 0.62 + O, torsoW * 0.5 + O, g.torsoAngle, C_OUTLINE);
    const m2x = m1x + g.tbx * torsoW * 0.32 + g.tdx * torsoW * 0.22;
    const m2y = m1y + g.tby * torsoW * 0.32 + g.tdy * torsoW * 0.22;
    fillEll(ctx, m2x, m2y, torsoW * 0.36 + O, torsoW * 0.3 + O, g.torsoAngle, C_OUTLINE);
  } else if (type === 'colossus') {
    const splay = g.exposed ? (g.bossPhase >= 3 ? 1 : 0.55) : 0.15;
    const l1x = g.slx + g.tdx * torsoW * 0.1 + g.tbx * torsoW * 0.1;
    const l1y = g.sly + g.tdy * torsoW * 0.1 + g.tby * torsoW * 0.1;
    const l2x = g.px + (g.topX - g.px) * 0.42 - g.tfx * torsoW * 0.16;
    const l2y = g.py + (g.topY - g.py) * 0.42 - g.tfy * torsoW * 0.16;
    const l3x = g.px + (g.topX - g.px) * 0.22 + g.tbx * torsoW * 0.3;
    const l3y = g.py + (g.topY - g.py) * 0.22 + g.tby * torsoW * 0.3;
    fillEll(ctx, l1x, l1y, torsoW * 0.52 + O, torsoW * 0.42 + O, g.torsoAngle, C_OUTLINE);
    fillEll(ctx, l2x, l2y, torsoW * 0.56 + O, torsoW * 0.42 + O, g.torsoAngle + 0.2, C_OUTLINE);
    fillEll(ctx, l3x, l3y, torsoW * 0.46 + O, torsoW * 0.4 + O, g.torsoAngle - 0.25, C_OUTLINE);
    // Back-fused limb stubs.
    const tA = 0.58;
    const tB = 0.26;
    const wStub = torsoW * (0.15 + 0.035 * splay) + O * 2;
    const bend = torsoW * (0.28 + 0.16 * splay);
    const drop = torsoW * (0.1 - 0.2 * splay);
    const r1x = g.px + (g.topX - g.px) * tA + g.tbx * torsoW * 0.32;
    const r1y = g.py + (g.topY - g.py) * tA + g.tby * torsoW * 0.32;
    const e1x = r1x + g.tbx * bend + g.tdx * drop;
    const e1y = r1y + g.tby * bend + g.tdy * drop;
    const f1x = e1x + g.tbx * (torsoW * (0.2 + 0.24 * splay)) - g.tdx * torsoW * (0.16 + 0.14 * splay);
    const f1y = e1y + g.tby * (torsoW * (0.2 + 0.24 * splay)) - g.tdy * torsoW * (0.16 + 0.14 * splay);
    const r2x = g.px + (g.topX - g.px) * tB + g.tbx * torsoW * 0.26;
    const r2y = g.py + (g.topY - g.py) * tB + g.tby * torsoW * 0.26;
    const e2x = r2x + g.tbx * bend * 0.8 - g.tdx * torsoW * 0.06 * splay;
    const e2y = r2y + g.tby * bend * 0.8 - g.tdy * torsoW * 0.06 * splay;
    const f2x = e2x + g.tbx * (torsoW * (0.16 + 0.2 * splay)) - g.tdx * (torsoW * (0.18 + 0.1 * splay));
    const f2y = e2y + g.tby * (torsoW * (0.16 + 0.2 * splay)) - g.tdy * (torsoW * (0.18 + 0.1 * splay));
    ctx.strokeStyle = C_OUTLINE;
    ctx.lineWidth = wStub;
    ctx.beginPath();
    ctx.moveTo(r1x, r1y);
    ctx.lineTo(e1x, e1y);
    ctx.lineTo(f1x, f1y);
    ctx.moveTo(r2x, r2y);
    ctx.lineTo(e2x, e2y);
    ctx.lineTo(f2x, f2y);
    ctx.stroke();
  }

  // Neck + skull + jaw (same cell size factors as the white head pass).
  let hs = 1;
  if (type === 'runner') hs = 0.78;
  else if (type === 'brute') hs = 0.8;
  else if (type === 'colossus') hs = 0.9;
  else if (type === 'screamer') hs = 0.94;
  const rx = g.headW * 0.5 * hs;
  const ry = g.headH * 0.5 * hs;
  const hrot = g.headAngle - Math.PI * 0.5;
  seg(
    ctx,
    g.topX,
    g.topY,
    g.hx,
    g.hy,
    Math.max(0.04, g.headW * 0.44) + O * 2,
    C_OUTLINE,
  );
  fillEll(ctx, g.hcx, g.hcy, rx + O, ry + O, hrot, C_OUTLINE);
  {
    const hingeX = g.hcx + g.hfx * rx * 0.15 - g.hux * ry * 0.45;
    const hingeY = g.hcy + g.hfy * rx * 0.15 - g.huy * ry * 0.45;
    seg(
      ctx,
      hingeX,
      hingeY,
      g.jawX,
      g.jawY,
      Math.max(0.045, rx * 0.48) + O * 2,
      C_OUTLINE,
    );
  }
  // Colossus secondary fused heads.
  if (type === 'colossus') {
    const b1x = g.slx + g.tdx * g.headH * 0.6 + g.tbx * torsoW * 0.06;
    const b1y = g.sly + g.tdy * g.headH * 0.6 + g.tby * torsoW * 0.06;
    const b2x = g.sx + g.tbx * torsoW * 0.4 + g.tdx * g.headH * 0.12;
    const b2y = g.sy + g.tby * torsoW * 0.4 + g.tdy * g.headH * 0.12;
    const brx = Math.max(0.04, g.headW * 0.4);
    const bry = Math.max(0.045, g.headH * 0.4);
    fillEll(ctx, b1x, b1y, brx + O, bry + O, hrot + 0.25, C_OUTLINE);
    fillEll(ctx, b2x, b2y, brx * 0.85 + O, bry * 0.85 + O, hrot - 0.35, C_OUTLINE);
  }

  // Near-side leg + arm.
  if (g.hasRL) {
    let w = g.legWR * (type === 'brute' ? 1.15 : 1);
    if (type === 'colossus') w *= 1.05;
    strokeLeg(
      ctx,
      g.hprx,
      g.hpry,
      g.krx,
      g.kry,
      g.frx,
      g.fry,
      Math.max(0.032, w) + O * 2,
      C_OUTLINE,
    );
  }
  if (g.hasRA) {
    let w = g.armWR;
    if (type === 'brute') w *= 1.32;
    else if (type === 'runner') w *= 1.02;
    else if (type === 'screamer') w *= 0.86;
    else if (type === 'colossus') w *= 1.1;
    stroke2(
      ctx,
      g.srx,
      g.sry,
      g.erx,
      g.ery,
      g.hrx,
      g.hry,
      Math.max(0.03, w) + O * 2,
      C_OUTLINE,
    );
    if (type === 'brute') {
      fillDot(ctx, g.hrx, g.hry, Math.max(0.048, w * 1.22) + O, C_OUTLINE);
    } else if (type === 'colossus') {
      fillDot(ctx, g.hrx, g.hry, Math.max(0.045, w * 1.08) + O, C_OUTLINE);
    }
  }

  // Severed stumps (expanded dark cap under the maroon cap).
  if (!g.hasLA) seg(ctx, g.slx, g.sly, (g.slx + g.elx) * 0.5, (g.sly + g.ely) * 0.5, Math.max(0.045, g.armWL * 1.15) + O * 1.6, C_OUTLINE);
  if (!g.hasRA) seg(ctx, g.srx, g.sry, (g.srx + g.erx) * 0.5, (g.sry + g.ery) * 0.5, Math.max(0.045, g.armWR * 1.15) + O * 1.6, C_OUTLINE);
  if (!g.hasLL) seg(ctx, g.hplx, g.hply, (g.hplx + g.klx) * 0.5, (g.hply + g.kly) * 0.5, Math.max(0.055, g.legWL * 1.1) + O * 1.6, C_OUTLINE);
  if (!g.hasRL) seg(ctx, g.hprx, g.hpry, (g.hprx + g.krx) * 0.5, (g.hpry + g.kry) * 0.5, Math.max(0.055, g.legWR * 1.1) + O * 1.6, C_OUTLINE);
}

function drawBody(ctx: CanvasRenderingContext2D, g: Fig, glow: boolean): void {
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  if (glow) {
    ctx.fillStyle = WHITE;
    ctx.strokeStyle = WHITE;
  }
  const gw = glow ? 1.85 : 1;
  const bodyCol = glow ? WHITE : g.hit > 0.35 ? C_BODY_HOT : C_BODY;
  const dimCol = glow ? WHITE : g.hit > 0.35 ? C_FAR_HOT : C_BODY_DIM;
  const farCol = glow ? WHITE : g.hit > 0.35 ? C_FAR_HOT : C_FAR;

  const px = g.px;
  const py = g.py;
  const topX = g.topX;
  const topY = g.topY;
  const torsoW = g.torsoW;
  const armWL = g.armWL;
  const armWR = g.armWR;
  const legWL = g.legWL;
  const legWR = g.legWR;

  /* ---- 1. Aura behind body: crawling ring + haste streaks ---- */
  if (g.crawling) {
    // Subtle single aura ring: enough to lift crawlers off the dark ground
    // without turning into a bullseye that out-shouts the body.
    const rc = (torsoW * 0.66 + 0.26) * (1 + 0.06 * Math.sin(g.time * 6.2 + g.seed * 1.7));
    const rcx = (px + g.sx) * 0.5;
    const rcy = (py + g.sy) * 0.5;
    if (glow) {
      ctx.globalAlpha = 0.4;
      ctx.lineWidth = Math.max(0.03, torsoW * 0.075) * gw;
      ctx.beginPath();
      ctx.ellipse(rcx, rcy, rc * 1.1, rc * 0.66, 0, 0, TAU);
      ctx.stroke();
      ctx.globalAlpha = 0.16;
      ctx.lineWidth = torsoW * 0.1 * gw;
      ctx.beginPath();
      ctx.ellipse(rcx, rcy, rc * 0.72, rc * 0.44, 0, 0, TAU);
      ctx.stroke();
      ctx.globalAlpha = 1;
    } else {
      const pulse = 0.5 + 0.5 * Math.sin(g.time * 6.2 + g.seed * 1.7);
      ctx.strokeStyle = WHITE;
      ctx.globalAlpha = 0.14 + 0.07 * pulse;
      ctx.lineWidth = Math.max(0.012, torsoW * 0.042);
      ctx.beginPath();
      ctx.ellipse(rcx, rcy, rc * 1.05, rc * 0.62, 0, 0, TAU);
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
  }

  if (g.haste) {
    const mx = (px + g.sx) * 0.5;
    const my = (py + g.sy) * 0.5;
    ctx.strokeStyle = WHITE;
    ctx.globalAlpha = glow ? 0.34 : 0.4;
    ctx.lineWidth = (glow ? 0.075 : 0.022) * (glow ? 1 : 1);
    ctx.beginPath();
    for (let k = -1; k <= 1; k++) {
      const off = k * torsoW * 0.52;
      const ox = mx + g.tdx * off;
      const oy = my + g.tdy * off;
      let len = 0.26 + 0.08 * (k + 1);
      if (g.rm) len *= 0.72;
      else len *= 0.82 + 0.22 * Math.sin(g.time * 14 + k * 2.1 + g.seed);
      const sx0 = ox - g.tfx * 0.06;
      const sy0 = oy - g.tfy * 0.06;
      ctx.moveTo(sx0, sy0);
      ctx.lineTo(sx0 - g.tfx * len, sy0 - g.tfy * len);
    }
    ctx.stroke();
    ctx.globalAlpha = 1;
  }

  // Dark contact silhouette under the whole body (main layer only).
  if (!glow) drawOutlinePass(ctx, g);

  /* ---- 2. Far-side limbs (left) ---- */
  if (g.hasLA) {
    let w = armWL * (g.type === 'brute' ? 0.82 : 1);
    if (g.type === 'runner') w *= 0.9;
    if (g.intLA < 0.45) w *= 0.62 + 0.38 * (Math.max(0, g.intLA) / 0.45);
    if (glow) ctx.globalAlpha = 0.42;
    stroke2(ctx, g.slx, g.sly, g.elx, g.ely, g.hlx, g.hly, Math.max(0.022, w) * gw, farCol);
    if (glow) ctx.globalAlpha = 1;
    if (!glow && g.type === 'walker') {
      // long dangling left hand (dislocated shoulder side)
      const drop = Math.max(armWL * 2.6, 0.085);
      seg(ctx, g.hlx, g.hly, g.hlx - 0.012, g.hly - drop, armWL * 0.78, farCol);
    }
    if (g.type === 'runner') {
      if (glow) {
        ctx.fillStyle = WHITE;
        ctx.globalAlpha = 0.35;
        ctx.beginPath();
        ctx.arc(g.hlx, g.hly, Math.max(0.03, armWL * 1.5), 0, TAU);
        ctx.fill();
        ctx.globalAlpha = 1;
      } else {
        claws(ctx, g.elx, g.ely, g.hlx, g.hly, armWL, farCol);
      }
    }
  }
  if (g.hasLL) {
    let w = legWL * (g.type === 'brute' ? 1.12 : 1);
    if (g.intLL < 0.45) w *= 0.62 + 0.38 * (Math.max(0, g.intLL) / 0.45);
    if (glow) ctx.globalAlpha = 0.42;
    strokeLeg(ctx, g.hplx, g.hply, g.klx, g.kly, g.flx, g.fly, Math.max(0.024, w) * gw, farCol);
    if (glow) ctx.globalAlpha = 1;
  }

  /* ---- 3. Torso ---- */
  // burning: hot outline capsule under torso
  if (g.burning) {
    const flick = g.time === 0 ? 0.85 : 0.8 + 0.2 * Math.sin(g.time * 11 + g.seed * 5);
    ctx.strokeStyle = WHITE;
    ctx.lineWidth = torsoW * (glow ? 1.85 : 1.42);
    ctx.globalAlpha = glow ? 0.34 * flick : 0.16 * flick;
    ctx.beginPath();
    ctx.moveTo(px, py);
    ctx.lineTo(topX, topY);
    ctx.stroke();
    ctx.globalAlpha = 1;
  }

  // pelvis mass
  {
    const hdx = g.hprx - g.hplx;
    const hdy = g.hpry - g.hply;
    const hipSpan = Math.max(g.hipW * 0.6, Math.hypot(hdx, hdy) * 0.55);
    const hipAng = Math.atan2(hdy, hdx);
    if (glow) ctx.globalAlpha = 0.5;
    fillEll(
      ctx,
      px,
      py,
      Math.max(hipSpan, torsoW * 0.42),
      Math.max(0.04, torsoW * 0.3),
      hipAng,
      dimCol,
    );
    if (glow) ctx.globalAlpha = 1;
  }

  // tapered torso capsule from pelvis to chest/shoulder top
  const waist = Math.max(torsoW * 0.72, g.hipW * 0.88, 0.07);
  const chest = Math.max(torsoW * 1.06, 0.09);
  {
    const wa2 = waist * 0.5;
    const ch2 = chest * 0.5;
    const a0x = px + g.tbx * wa2;
    const a0y = py + g.tby * wa2;
    const b0x = px - g.tbx * wa2;
    const b0y = py - g.tby * wa2;
    const a1x = topX + g.tbx * ch2;
    const a1y = topY + g.tby * ch2;
    const b1x = topX - g.tbx * ch2;
    const b1y = topY - g.tby * ch2;
    ctx.fillStyle = glow ? WHITE : bodyCol;
    if (glow) ctx.globalAlpha = 0.55;
    ctx.beginPath();
    ctx.moveTo(a0x, a0y);
    ctx.lineTo(a1x, a1y);
    ctx.quadraticCurveTo(topX + g.tdx * chest * 0.45, topY + g.tdy * chest * 0.45, b1x, b1y);
    ctx.lineTo(b0x, b0y);
    ctx.quadraticCurveTo(px - g.tdx * waist * 0.38, py - g.tdy * waist * 0.38, a0x, a0y);
    ctx.closePath();
    ctx.fill();
    if (glow) ctx.globalAlpha = 1;
  }
  if (!glow) {
    // Subtle inner torso shading: adds volume instead of a flat white slab.
    seg(ctx, px, py + 0.012, topX, topY, Math.min(waist, chest) * 0.44, C_INNER);
  }

  /* ---- 3b. Type-specific grotesque silhouettes ---- */
  if (g.type === 'walker') {
    // hunched upper-back hump
    const hx0 = topX + g.tbx * torsoW * 0.34 - g.tdx * torsoW * 0.22;
    const hy0 = topY + g.tby * torsoW * 0.34 - g.tdy * torsoW * 0.22;
    if (glow) {
      ctx.globalAlpha = 0.45;
      fillEll(ctx, hx0, hy0, torsoW * 0.42, torsoW * 0.3, g.torsoAngle, WHITE);
      ctx.globalAlpha = 1;
    } else {
      fillEll(ctx, hx0, hy0, torsoW * 0.42, torsoW * 0.3, g.torsoAngle, dimCol);
      // rib hints across front chest
      ctx.strokeStyle = C_RIB;
      ctx.lineWidth = Math.max(0.012, torsoW * 0.05);
      ctx.beginPath();
      for (let k = 0; k < 3; k++) {
        const u = 0.44 + k * 0.16;
        const mxk = px + (topX - px) * u;
        const myk = py + (topY - py) * u;
        ctx.moveTo(mxk + g.tfx * chest * 0.4, myk + g.tfy * chest * 0.4);
        ctx.lineTo(
          mxk + g.tfx * chest * 0.06 - g.tdx * chest * 0.08,
          myk + g.tfy * chest * 0.06 - g.tdy * chest * 0.08,
        );
      }
      ctx.stroke();
      // crooked spine ridge knobs along back edge
      ctx.fillStyle = dimCol;
      ctx.beginPath();
      for (let k = 0; k < 3; k++) {
        const u = 0.34 + k * 0.2;
        const bxk = px + (topX - px) * u + g.tbx * chest * 0.5;
        const byk = py + (topY - py) * u + g.tby * chest * 0.5;
        arcSub(ctx, bxk, byk, Math.max(0.016, torsoW * 0.075), 0, TAU);
      }
      ctx.fill();
    }
  } else if (g.type === 'runner') {
    // spine ridge spikes (longer / brighter in quad sprint)
    const quad = g.quad;
    const spikeLen = torsoW * (quad ? 0.62 : 0.46);
    if (glow) ctx.globalAlpha = 0.52;
    ctx.fillStyle = glow ? WHITE : bodyCol;
    ctx.beginPath();
    for (let k = 0; k < 4; k++) {
      const u = 0.2 + k * 0.2;
      const cx0 = px + (topX - px) * u;
      const cy0 = py + (topY - py) * u;
      const rx0 = cx0 + g.tbx * chest * 0.44;
      const ry0 = cy0 + g.tby * chest * 0.44;
      const hb = torsoW * 0.16;
      const tipx = rx0 + g.tbx * spikeLen * (k === 1 || k === 2 ? 1.15 : 0.9) + g.tdx * torsoW * 0.08;
      const tipy = ry0 + g.tby * spikeLen * (k === 1 || k === 2 ? 1.15 : 0.9) + g.tdy * torsoW * 0.08;
      ctx.moveTo(rx0 + g.tdx * hb, ry0 + g.tdy * hb);
      ctx.lineTo(tipx, tipy);
      ctx.lineTo(rx0 - g.tdx * hb, ry0 - g.tdy * hb);
      ctx.closePath();
    }
    ctx.fill();
    if (glow) ctx.globalAlpha = 1;
    if (!glow) {
      // narrow ribs / vertebrae ticks
      ctx.strokeStyle = C_RIB;
      ctx.lineWidth = Math.max(0.01, torsoW * 0.045);
      ctx.beginPath();
      for (let k = 0; k < 2; k++) {
        const u = 0.5 + k * 0.2;
        const mxk = px + (topX - px) * u;
        const myk = py + (topY - py) * u;
        ctx.moveTo(mxk + g.tfx * chest * 0.34, myk + g.tfy * chest * 0.34);
        ctx.lineTo(mxk + g.tfx * chest * 0.05, myk + g.tfy * chest * 0.05);
      }
      ctx.stroke();
    }
  } else if (g.type === 'brute') {
    // massive swollen right shoulder/hump
    const m1x = g.srx + g.tbx * torsoW * 0.08 + g.tdx * torsoW * 0.14;
    const m1y = g.sry + g.tby * torsoW * 0.08 + g.tdy * torsoW * 0.14;
    if (glow) {
      ctx.globalAlpha = 0.55;
      fillEll(ctx, m1x, m1y, torsoW * 0.62, torsoW * 0.5, g.torsoAngle, WHITE);
      ctx.globalAlpha = 0.4;
    } else {
      fillEll(ctx, m1x, m1y, torsoW * 0.62, torsoW * 0.5, g.torsoAngle, bodyCol);
    }
    const m2x = m1x + g.tbx * torsoW * 0.32 + g.tdx * torsoW * 0.22;
    const m2y = m1y + g.tby * torsoW * 0.32 + g.tdy * torsoW * 0.22;
    fillEll(ctx, m2x, m2y, torsoW * 0.36, torsoW * 0.3, g.torsoAngle, dimCol);
    if (glow) {
      ctx.globalAlpha = 1;
    } else {
      // bulbous highlight lobe
      ctx.fillStyle = C_HI;
      ctx.globalAlpha = 0.3;
      ctx.beginPath();
      ctx.ellipse(
        m1x + g.tdx * torsoW * 0.16,
        m1y + g.tdy * torsoW * 0.16,
        torsoW * 0.3,
        torsoW * 0.15,
        g.torsoAngle,
        0,
        TAU,
      );
      ctx.fill();
      ctx.globalAlpha = 1;
      // dark cracks on the swollen mass
      ctx.strokeStyle = C_SEAM;
      ctx.lineWidth = Math.max(0.012, torsoW * 0.04);
      ctx.beginPath();
      ctx.moveTo(m1x + g.tdx * torsoW * 0.42, m1y + g.tdy * torsoW * 0.42);
      ctx.lineTo(m1x + g.tbx * torsoW * 0.05, m1y + g.tby * torsoW * 0.05);
      ctx.lineTo(
        m1x - g.tdx * torsoW * 0.25 + g.tbx * torsoW * 0.25,
        m1y - g.tdy * torsoW * 0.25 + g.tby * torsoW * 0.25,
      );
      ctx.moveTo(m1x - g.tdx * torsoW * 0.05, m1y - g.tdy * torsoW * 0.05);
      ctx.lineTo(
        m1x + g.tdx * torsoW * 0.2 - g.tbx * torsoW * 0.32,
        m1y + g.tdy * torsoW * 0.2 - g.tby * torsoW * 0.32,
      );
      ctx.stroke();
      // pale engorged vein
      ctx.strokeStyle = C_HI;
      ctx.lineWidth = Math.max(0.01, torsoW * 0.028);
      ctx.beginPath();
      ctx.moveTo(m1x + g.tdx * torsoW * 0.05 + g.tbx * torsoW * 0.12, m1y + g.tdy * torsoW * 0.05 + g.tby * torsoW * 0.12);
      ctx.lineTo(m1x + g.tdx * torsoW * 0.22 + g.tbx * torsoW * 0.24, m1y + g.tdy * torsoW * 0.22 + g.tby * torsoW * 0.24);
      ctx.lineTo(m1x + g.tdx * torsoW * 0.12 + g.tbx * torsoW * 0.38, m1y + g.tdy * torsoW * 0.12 + g.tby * torsoW * 0.38);
      ctx.stroke();
    }
  } else if (g.type === 'screamer') {
    // elongated thin neck
    if (glow) ctx.globalAlpha = 0.5;
    seg(ctx, topX, topY, g.hx, g.hy, Math.max(0.035, torsoW * 0.42) * gw, dimCol);
    // stretched tendons from raised shoulders to head
    ctx.strokeStyle = glow ? WHITE : g.hit > 0.35 ? C_FAR_HOT : C_BODY_DIM;
    ctx.lineWidth = Math.max(0.012, torsoW * 0.1) * (glow ? gw : 1);
    if (glow) ctx.globalAlpha = 0.35;
    const c1x = (g.slx + g.hx) * 0.5 + g.tbx * torsoW * 0.32;
    const c1y = (g.sly + g.hy) * 0.5 + g.tby * torsoW * 0.32;
    const c2x = (g.srx + g.hx) * 0.5 - g.tbx * torsoW * 0.32;
    const c2y = (g.sry + g.hy) * 0.5 - g.tby * torsoW * 0.32;
    ctx.beginPath();
    ctx.moveTo(g.slx, g.sly);
    ctx.quadraticCurveTo(c1x, c1y, g.hx, g.hy);
    ctx.moveTo(g.srx, g.sry);
    ctx.quadraticCurveTo(c2x, c2y, g.hx, g.hy);
    ctx.stroke();
    if (glow) {
      ctx.globalAlpha = 0.5;
      dots2(ctx, g.slx, g.sly, torsoW * 0.24 * gw, g.srx, g.sry, torsoW * 0.24 * gw, WHITE);
      ctx.globalAlpha = 1;
    } else {
      ctx.globalAlpha = 1;
      dots2(ctx, g.slx, g.sly, torsoW * 0.24, g.srx, g.sry, torsoW * 0.24, dimCol);
      // collarbone
      ctx.strokeStyle = C_HI;
      ctx.lineWidth = Math.max(0.01, torsoW * 0.045);
      ctx.beginPath();
      ctx.moveTo(g.slx, g.sly + torsoW * 0.05);
      ctx.lineTo(g.srx, g.sry + torsoW * 0.05);
      ctx.stroke();
    }
  } else if (g.type === 'colossus') {
    const ph = g.bossPhase;
    const ph3 = ph >= 3;
    const splay = g.exposed ? (ph3 ? 1 : 0.55) : 0.15;

    // fused mass lumps for an irregular multi-body silhouette
    const l1x = g.slx + g.tdx * torsoW * 0.1 + g.tbx * torsoW * 0.1;
    const l1y = g.sly + g.tdy * torsoW * 0.1 + g.tby * torsoW * 0.1;
    const l2x = px + (topX - px) * 0.42 - g.tfx * torsoW * 0.16;
    const l2y = py + (topY - py) * 0.42 - g.tfy * torsoW * 0.16;
    const l3x = px + (topX - px) * 0.22 + g.tbx * torsoW * 0.3;
    const l3y = py + (topY - py) * 0.22 + g.tby * torsoW * 0.3;
    if (glow) ctx.globalAlpha = 0.45;
    fillEll(ctx, l1x, l1y, torsoW * 0.52, torsoW * 0.42, g.torsoAngle, dimCol);
    fillEll(ctx, l2x, l2y, torsoW * 0.56, torsoW * 0.42, g.torsoAngle + 0.2, bodyCol);
    fillEll(ctx, l3x, l3y, torsoW * 0.46, torsoW * 0.4, g.torsoAngle - 0.25, dimCol);
    if (glow) ctx.globalAlpha = 1;

    // extra fused limb stubs on the back (splayed wider when torn open)
    {
      const tA = 0.58;
      const tB = 0.26;
      const wStub = torsoW * (0.15 + 0.035 * splay) * (glow ? gw*0.85 : 1);
      const bend = torsoW * (0.28 + 0.16 * splay);
      const drop = torsoW * (0.1 - 0.2 * splay);
      const r1x = px + (topX - px) * tA + g.tbx * torsoW * 0.32;
      const r1y = py + (topY - py) * tA + g.tby * torsoW * 0.32;
      const e1x = r1x + g.tbx * bend + g.tdx * drop;
      const e1y = r1y + g.tby * bend + g.tdy * drop;
      const f1x = e1x + g.tbx * (torsoW * (0.2 + 0.24 * splay)) - g.tdx * torsoW * (0.16 + 0.14 * splay);
      const f1y = e1y + g.tby * (torsoW * (0.2 + 0.24 * splay)) - g.tdy * torsoW * (0.16 + 0.14 * splay);
      const r2x = px + (topX - px) * tB + g.tbx * torsoW * 0.26;
      const r2y = py + (topY - py) * tB + g.tby * torsoW * 0.26;
      const e2x = r2x + g.tbx * bend * 0.8 - g.tdx * torsoW * 0.06 * splay;
      const e2y = r2y + g.tby * bend * 0.8 - g.tdy * torsoW * 0.06 * splay;
      const f2x = e2x + g.tbx * (torsoW * (0.16 + 0.2 * splay)) - g.tdx * (torsoW * (0.18 + 0.1 * splay));
      const f2y = e2y + g.tby * (torsoW * (0.16 + 0.2 * splay)) - g.tdy * (torsoW * (0.18 + 0.1 * splay));
      if (glow) ctx.globalAlpha = 0.42;
      ctx.strokeStyle = glow ? WHITE : ph3 ? bodyCol : dimCol;
      ctx.lineWidth = wStub;
      ctx.beginPath();
      ctx.moveTo(r1x, r1y);
      ctx.lineTo(e1x, e1y);
      ctx.lineTo(f1x, f1y);
      ctx.moveTo(r2x, r2y);
      ctx.lineTo(e2x, e2y);
      ctx.lineTo(f2x, f2y);
      ctx.stroke();
      if (glow) ctx.globalAlpha = 1;
    }

    if (g.exposed) {
      // Shell splits open along the torso, exposing a dark torn cavity with a
      // white-hot core. Dark cavity + dark fissures are essential: white-on-white
      // cores vanish in the composited thermal bloom.
      const pulse = g.bossPulse;
      const L = Math.min(g.tlen * (ph3 ? 0.5 : 0.4), torsoW * (ph3 ? 0.8 : 0.65));
      const Wd = Math.min(torsoW * (ph3 ? 0.43 : 0.33), g.tlen * (ph3 ? 0.42 : 0.32)) * (0.88 + 0.24 * pulse);
      const ax = g.tdx;
      const ay = g.tdy;
      const fx = g.tfx;
      const fy = g.tfy;
      const ccx = g.cx;
      const ccy = g.cy;
      const p0x = ccx + ax * L;
      const p0y = ccy + ay * L;
      const p1x = ccx + ax * L * 0.55 + fx * Wd * 0.9;
      const p1y = ccy + ay * L * 0.55 + fy * Wd * 0.9;
      const p2x = ccx + ax * L * 0.12 + fx * Wd * 1.2;
      const p2y = ccy + ay * L * 0.12 + fy * Wd * 1.2;
      const p3x = ccx - ax * L * 0.4 + fx * Wd * 0.75;
      const p3y = ccy - ay * L * 0.4 + fy * Wd * 0.75;
      const p4x = ccx - ax * L;
      const p4y = ccy - ay * L;
      const p5x = ccx - ax * L * 0.42 - fx * Wd * 0.8;
      const p5y = ccy - ay * L * 0.42 - fy * Wd * 0.8;
      const p6x = ccx + ax * L * 0.08 - fx * Wd * 1.15;
      const p6y = ccy + ay * L * 0.08 - fy * Wd * 1.15;
      const p7x = ccx + ax * L * 0.6 - fx * Wd * 0.85;
      const p7y = ccy + ay * L * 0.6 - fy * Wd * 0.85;

      if (!glow) {
        // dark torn interior (nearly black so the core pops)
        ctx.fillStyle = C_TORN;
        ctx.beginPath();
        ctx.moveTo(p0x, p0y);
        ctx.lineTo(p1x, p1y);
        ctx.lineTo(p2x, p2y);
        ctx.lineTo(p3x, p3y);
        ctx.lineTo(p4x, p4y);
        ctx.lineTo(p5x, p5y);
        ctx.lineTo(p6x, p6y);
        ctx.lineTo(p7x, p7y);
        ctx.closePath();
        ctx.fill();
      }

      // White-hot exposed core (pulsing), sized to sit inside the dark split.
      const rOuter = torsoW * (ph3 ? 0.29 : 0.215) * (0.88 + 0.24 * pulse);
      ctx.fillStyle = WHITE;
      if (!glow) {
        // Soft glow disc inside the cavity.
        ctx.globalAlpha = 0.42 + 0.2 * pulse;
        ctx.beginPath();
        ctx.arc(ccx, ccy, rOuter * 1.55, 0, TAU);
        ctx.fill();
        ctx.globalAlpha = 1;
        ctx.beginPath();
        ctx.arc(ccx, ccy, rOuter, 0, TAU);
        ctx.fill();
        // dark ring separating core edge from halo (keeps silhouette crisp)
        ctx.strokeStyle = C_TORN;
        ctx.lineWidth = Math.max(0.012, torsoW * 0.028);
        ctx.beginPath();
        ctx.arc(ccx, ccy, rOuter * 1.08, 0, TAU);
        ctx.stroke();
        // white-hot centre
        ctx.fillStyle = WHITE;
        ctx.beginPath();
        ctx.arc(ccx, ccy, rOuter * 0.55, 0, TAU);
        ctx.fill();
      } else {
        ctx.globalAlpha = 0.34;
        ctx.beginPath();
        ctx.arc(ccx, ccy, torsoW * 0.95, 0, TAU);
        ctx.fill();
        ctx.globalAlpha = 0.92;
        ctx.beginPath();
        ctx.arc(ccx, ccy, rOuter * 1.25, 0, TAU);
        ctx.fill();
        ctx.beginPath();
        ctx.arc(ccx, ccy, rOuter, 0, TAU);
        ctx.fill();
        ctx.globalAlpha = 1;
      }

      if (!glow) {
        // Dark jagged fissures radiating from the cavity into the white body.
        ctx.strokeStyle = C_TORN;
        ctx.lineWidth = torsoW * (ph3 ? 0.078 : 0.056);
        ctx.globalAlpha = 0.92;
        ctx.beginPath();
        // top tip (stays below the skull)
        ctx.moveTo(p0x, p0y);
        ctx.lineTo(
          ccx + ax * (L + torsoW * 0.05) + fx * Wd * 0.45,
          ccy + ay * (L + torsoW * 0.05) + fy * Wd * 0.45,
        );
        ctx.lineTo(
          ccx + ax * (L + torsoW * 0.11) - fx * Wd * 0.25,
          ccy + ay * (L + torsoW * 0.11) - fy * Wd * 0.25,
        );
        // bottom tip (stops at the pelvis)
        ctx.moveTo(p4x, p4y);
        ctx.lineTo(
          ccx - ax * (L + torsoW * 0.1) - fx * Wd * 0.45,
          ccy - ay * (L + torsoW * 0.1) - fy * Wd * 0.45,
        );
        ctx.lineTo(
          ccx - ax * (L + torsoW * 0.2) + fx * Wd * 0.3,
          ccy - ay * (L + torsoW * 0.2) + fy * Wd * 0.3,
        );
        // front side
        ctx.moveTo(p2x, p2y);
        ctx.lineTo(ccx + ax * L * 0.22 + fx * Wd * 1.12, ccy + ay * L * 0.22 + fy * Wd * 1.12);
        ctx.lineTo(ccx + ax * L * 0.46 + fx * Wd * 1.34, ccy + ay * L * 0.46 + fy * Wd * 1.34);
        // back side
        ctx.moveTo(p6x, p6y);
        ctx.lineTo(ccx + ax * L * 0.02 - fx * Wd * 1.12, ccy + ay * L * 0.02 - fy * Wd * 1.12);
        ctx.lineTo(ccx + ax * L * 0.24 - fx * Wd * 1.3, ccy + ay * L * 0.24 - fy * Wd * 1.3);
        if (ph3) {
          // extra side branch + lower splinter
          ctx.moveTo(p5x, p5y);
          ctx.lineTo(ccx - ax * L * 0.55 - fx * Wd * 1.15, ccy - ay * L * 0.55 - fy * Wd * 1.15);
          ctx.lineTo(ccx - ax * L * 0.72 - fx * Wd * 1.45, ccy - ay * L * 0.72 - fy * Wd * 1.45);
          ctx.moveTo(p7x, p7y);
          ctx.lineTo(ccx + ax * L * 0.78 + fx * Wd * 1.2, ccy + ay * L * 0.78 + fy * Wd * 1.2);
          ctx.lineTo(ccx + ax * L * 0.96 + fx * Wd * 1.45, ccy + ay * L * 0.96 + fy * Wd * 1.45);
        }
        ctx.stroke();
        ctx.globalAlpha = 1;

        // White-hot cracks inside the cavity radiating from the core.
        ctx.strokeStyle = WHITE;
        ctx.lineWidth = torsoW * (ph3 ? 0.05 : 0.038);
        ctx.globalAlpha = 0.95;
        ctx.beginPath();
        ctx.moveTo(ccx + ax * rOuter * 0.7, ccy + ay * rOuter * 0.7);
        ctx.lineTo(ccx + ax * L * 0.78 + fx * Wd * 0.22, ccy + ay * L * 0.78 + fy * Wd * 0.22);
        ctx.moveTo(ccx - ax * rOuter * 0.7, ccy - ay * rOuter * 0.7);
        ctx.lineTo(ccx - ax * L * 0.8 - fx * Wd * 0.18, ccy - ay * L * 0.8 - fy * Wd * 0.18);
        ctx.moveTo(ccx + fx * rOuter * 0.65, ccy + fy * rOuter * 0.65);
        ctx.lineTo(ccx + fx * Wd * 0.68 + ax * L * 0.1, ccy + fy * Wd * 0.68 + ay * L * 0.1);
        ctx.moveTo(ccx - fx * rOuter * 0.65, ccy - fy * rOuter * 0.65);
        ctx.lineTo(ccx - fx * Wd * 0.68 - ax * L * 0.08, ccy - fy * Wd * 0.68 - ay * L * 0.08);
        ctx.stroke();
        ctx.globalAlpha = 1;
      } else {
        // Glow layer: broad white cracks inside the bloom.
        ctx.strokeStyle = WHITE;
        ctx.lineWidth = torsoW * (ph3 ? 0.075 : 0.052) * 1.5;
        ctx.globalAlpha = 0.66;
        ctx.beginPath();
        ctx.moveTo(p0x, p0y);
        ctx.lineTo(ccx + ax * L * 1.2 + fx * Wd * 0.5, ccy + ay * L * 1.2 + fy * Wd * 0.5);
        ctx.moveTo(p4x, p4y);
        ctx.lineTo(ccx - ax * L * 1.2 - fx * Wd * 0.5, ccy - ay * L * 1.2 - fy * Wd * 0.5);
        ctx.moveTo(p2x, p2y);
        ctx.lineTo(ccx + ax * L * 0.25 + fx * Wd * 1.4, ccy + ay * L * 0.25 + fy * Wd * 1.4);
        if (ph3) {
          ctx.moveTo(p6x, p6y);
          ctx.lineTo(ccx - fx * Wd * 1.5 + ax * L * 0.1, ccy - fy * Wd * 1.5 + ay * L * 0.1);
        }
        ctx.stroke();
        ctx.globalAlpha = 1;
      }

      if (!glow) {
        // Torn shell fangs curling into the split (more pronounced in phase 3).
        ctx.fillStyle = C_BODY_DIM;
        ctx.beginPath();
        ctx.moveTo(p1x, p1y);
        ctx.lineTo(p1x + fx * Wd * 0.42 - ax * torsoW * 0.06, p1y + fy * Wd * 0.42 - ay * torsoW * 0.06);
        ctx.lineTo(p2x, p2y);
        ctx.closePath();
        ctx.moveTo(p3x, p3y);
        ctx.lineTo(p3x - fx * Wd * 0.38 - ax * torsoW * 0.05, p3y - fy * Wd * 0.38 - ay * torsoW * 0.05);
        ctx.lineTo(p4x, p4y);
        ctx.closePath();
        if (ph3) {
          ctx.moveTo(p7x, p7y);
          ctx.lineTo(p7x - fx * Wd * 0.36 + ax * torsoW * 0.04, p7y - fy * Wd * 0.36 + ay * torsoW * 0.04);
          ctx.lineTo(p0x, p0y);
          ctx.closePath();
          ctx.moveTo(p5x, p5y);
          ctx.lineTo(p5x + fx * Wd * 0.34 - ax * torsoW * 0.04, p5y + fy * Wd * 0.34 - ay * torsoW * 0.04);
          ctx.lineTo(p6x, p6y);
          ctx.closePath();
        }
        ctx.fill();
      }
    } else if (!glow) {
      // phase 1: closed fused mass with faint seams
      ctx.strokeStyle = C_SEAM;
      ctx.lineWidth = Math.max(0.012, torsoW * 0.032);
      ctx.beginPath();
      for (let k = 0; k < 3; k++) {
        const u = 0.3 + k * 0.22;
        const mxk = px + (topX - px) * u;
        const myk = py + (topY - py) * u;
        const halfW = torsoW * (0.32 + 0.06 * k);
        ctx.moveTo(mxk - g.tfx * halfW, myk - g.tfy * halfW);
        ctx.lineTo(mxk + g.tdx * torsoW * 0.05, myk + g.tdy * torsoW * 0.05);
        ctx.lineTo(mxk + g.tfx * halfW * 0.92, myk + g.tfy * halfW * 0.92);
      }
      ctx.stroke();
    }
  }

  /* ---- 4. Head & jaw ---- */
  const rx0 = g.headW * 0.5;
  const ry0 = g.headH * 0.5;
  let hs = 1;
  if (g.type === 'runner') hs = 0.78;
  else if (g.type === 'brute') hs = 0.8;
  else if (g.type === 'colossus') hs = 0.9;
  else if (g.type === 'screamer') hs = 0.94;
  const rx = rx0 * hs;
  const ry = ry0 * hs;
  const hrot = g.headAngle - Math.PI * 0.5;

  // colossus fused secondary heads / face bumps
  if (g.type === 'colossus') {
    const b1x = g.slx + g.tdx * g.headH * 0.6 + g.tbx * torsoW * 0.06;
    const b1y = g.sly + g.tdy * g.headH * 0.6 + g.tby * torsoW * 0.06;
    const b2x = g.sx + g.tbx * torsoW * 0.4 + g.tdx * g.headH * 0.12;
    const b2y = g.sy + g.tby * torsoW * 0.4 + g.tdy * g.headH * 0.12;
    const brx = Math.max(0.04, g.headW * 0.4);
    const bry = Math.max(0.045, g.headH * 0.4);
    if (glow) ctx.globalAlpha = 0.45;
    fillEll(ctx, b1x, b1y, brx, bry, hrot + 0.25, dimCol);
    fillEll(ctx, b2x, b2y, brx * 0.85, bry * 0.85, hrot - 0.35, farCol);
    if (glow) ctx.globalAlpha = 1;
    if (!glow) {
      ctx.fillStyle = C_DARK_SOFT;
      ctx.beginPath();
      arcSub(ctx, b1x + g.tfx * brx * 0.42, b1y + g.tfy * brx * 0.42, brx * 0.22, 0, TAU);
      arcSub(ctx, b2x + g.tfx * brx * 0.34, b2y + g.tfy * brx * 0.34, brx * 0.2, 0, TAU);
      ctx.fill();
    }
  }

  // neck: always connect chest to the skull base. Without this the long-necked
  // and crawling/writhe poses read as a detached head blob at game scale.
  if (g.type !== 'screamer') {
    if (glow) ctx.globalAlpha = 0.48;
    seg(
      ctx,
      topX,
      topY,
      g.hx,
      g.hy,
      Math.max(0.036, g.headW * 0.44) * (glow ? gw : 1),
      dimCol,
    );
    if (glow) ctx.globalAlpha = 1;
  }

  // skull
  if (glow) {
    ctx.globalAlpha = 0.66;
    fillEll(ctx, g.hcx, g.hcy, rx * 1.12, ry * 1.12, hrot, WHITE);
    ctx.globalAlpha = 1;
  } else {
    fillEll(ctx, g.hcx, g.hcy, rx, ry, hrot, bodyCol);
    // eye socket hollow
    ctx.fillStyle = C_DARK_SOFT;
    ctx.beginPath();
    ctx.ellipse(
      g.hcx + g.hfx * rx * 0.36 + g.hux * ry * 0.08,
      g.hcy + g.hfy * rx * 0.36 + g.huy * ry * 0.08,
      rx * 0.28,
      ry * 0.19,
      hrot,
      0,
      TAU,
    );
    ctx.fill();
  }

  if (g.type === 'screamer') {
    // oversized hinged / dropped jaw
    const hingeX = g.hcx + g.hfx * rx * 0.05 - g.hux * ry * 0.42;
    const hingeY = g.hcy + g.hfy * rx * 0.05 - g.huy * ry * 0.42;
    let jdx = g.jawX - hingeX;
    let jdy = g.jawY - hingeY;
    let jl = Math.hypot(jdx, jdy);
    const gape = g.jawGape;
    const minReach = rx * (1.2 + 0.45 * gape);
    if (jl < minReach) {
      if (jl < 1e-4) {
        jdx = g.hfx * 0.6 - g.hux * 0.8;
        jdy = g.hfy * 0.6 - g.huy * 0.8;
        jl = 1;
      }
      const sc = minReach / jl;
      jdx *= sc;
      jdy *= sc;
    }
    const ltx = hingeX + jdx;
    const lty = hingeY + jdy;
    const upX = hingeX + g.hfx * rx * 1.08 + g.hux * ry * 0.18;
    const upY = hingeY + g.hfy * rx * 1.08 + g.huy * ry * 0.18;
    const corX = g.hcx + g.hfx * rx * 0.2 - g.hux * ry * 0.12;
    const corY = g.hcy + g.hfy * rx * 0.2 - g.huy * ry * 0.12;

    if (glow) {
      ctx.globalAlpha = 0.52;
      seg(ctx, hingeX, hingeY, ltx, lty, rx * 0.5 * gw, WHITE);
      ctx.globalAlpha = 1;
    } else {
      // dark mouth maw
      ctx.fillStyle = C_DARK;
      ctx.beginPath();
      ctx.moveTo(hingeX, hingeY);
      ctx.lineTo(corX, corY);
      ctx.lineTo(upX, upY);
      ctx.lineTo(ltx, lty);
      ctx.closePath();
      ctx.fill();
      // mandible bone
      seg(ctx, hingeX, hingeY, ltx, lty, Math.max(0.032, rx * 0.38), dimCol);
      // teeth: upper row pointing into the gap, lower row pointing up
      ctx.strokeStyle = C_TEETH;
      ctx.lineWidth = Math.max(0.01, rx * 0.12);
      ctx.beginPath();
      for (let k = 1; k <= 4; k++) {
        const u = k / 5;
        const ux = hingeX + (upX - hingeX) * u;
        const uy = hingeY + (upY - hingeY) * u;
        let vx = upX - (upX + corX) * 0.5;
        let vy = upY - (upY + corY) * 0.5;
        const vl = Math.hypot(vx, vy) || 1;
        vx /= vl;
        vy /= vl;
        ctx.moveTo(ux, uy);
        ctx.lineTo(ux + vx * rx * 0.26, uy + vy * rx * 0.26);
      }
      for (let k = 1; k <= 3; k++) {
        const u = k / 4;
        const lx0 = ltx + (upX - ltx) * u;
        const ly0 = lty + (upY - lty) * u;
        ctx.moveTo(lx0, ly0);
        ctx.lineTo(lx0 - g.hux * rx * 0.24, ly0 - g.huy * rx * 0.24);
      }
      ctx.stroke();
    }
    // bone chin dot
    if (!glow) {
      fillDot(ctx, ltx, lty, Math.max(0.016, rx * 0.16), C_BONE);
    }

    // screaming: white-hot throat/jaw glow + radial scream rays
    if (g.screamAmt > 0.05) {
      const sm = g.screamAmt;
      const mxp = (hingeX + corX + upX + ltx) * 0.25;
      const myp = (hingeY + corY + upY + lty) * 0.25;
      ctx.fillStyle = WHITE;
      if (glow) {
        ctx.globalAlpha = 0.95;
        ctx.beginPath();
        ctx.arc(mxp, myp, rx * (1.7 + 0.7 * gape + 0.5 * sm), 0, TAU);
        ctx.fill();
        ctx.globalAlpha = 1;
      } else {
        ctx.globalAlpha = 0.35 + 0.45 * sm;
        ctx.beginPath();
        ctx.arc(mxp, myp, rx * (0.82 + 0.4 * gape + 0.25 * sm), 0, TAU);
        ctx.fill();
        ctx.globalAlpha = 0.85 * sm;
        ctx.beginPath();
        ctx.arc(mxp, myp, rx * 0.42, 0, TAU);
        ctx.fill();
        ctx.globalAlpha = 1;
      }
      // rays fanning forward from the mouth
      const baseAng = Math.atan2(g.hfy, g.hfx);
      ctx.strokeStyle = WHITE;
      ctx.lineWidth = (glow ? 0.06 : 0.016) + rx * 0.07 * sm;
      ctx.globalAlpha = glow ? 0.7 : 0.4 + 0.5 * sm;
      ctx.beginPath();
      const nRays = glow ? 3 : 4;
      for (let k = 0; k < nRays; k++) {
        const off = (k - (nRays - 1) * 0.5) * 0.42;
        const a0 = baseAng + off;
        const r0 = rx * (0.7 + 0.2 * gape);
        const r1 = r0 + rx * (1.2 + 1.1 * sm);
        ctx.moveTo(mxp + Math.cos(a0) * r0, myp + Math.sin(a0) * r0);
        ctx.lineTo(mxp + Math.cos(a0) * r1, myp + Math.sin(a0) * r1);
      }
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
  } else {
    // smaller hinged jaw + dark mouth slit
    const hingeX = g.hcx + g.hfx * rx * 0.15 - g.hux * ry * 0.45;
    const hingeY = g.hcy + g.hfy * rx * 0.15 - g.huy * ry * 0.45;
    if (glow) {
      ctx.globalAlpha = 0.4;
      seg(ctx, hingeX, hingeY, g.jawX, g.jawY, rx * 0.42 * gw, WHITE);
      ctx.globalAlpha = 1;
    } else {
      seg(ctx, hingeX, hingeY, g.jawX, g.jawY, Math.max(0.03, rx * 0.42), dimCol);
      const m1x = g.hcx + g.hfx * rx * 0.42 - g.hux * ry * 0.24;
      const m1y = g.hcy + g.hfy * rx * 0.42 - g.huy * ry * 0.24;
      const ml = rx * (0.42 + 0.28 * g.jawGape);
      ctx.strokeStyle = C_DARK_SOFT;
      ctx.lineWidth = Math.max(0.012, rx * 0.16);
      ctx.beginPath();
      ctx.moveTo(m1x, m1y);
      ctx.lineTo(m1x + g.hfx * ml, m1y + g.hfy * ml - g.huy * ry * 0.08);
      ctx.stroke();
      if (g.type === 'brute' || g.type === 'walker') {
        ctx.strokeStyle = C_TEETH;
        ctx.lineWidth = Math.max(0.01, rx * 0.1);
        ctx.beginPath();
        for (let k = 0; k < 2; k++) {
          const u = 0.42 + k * 0.38;
          const tx0 = m1x + g.hfx * ml * u;
          const ty0 = m1y + g.hfy * ml * u - g.huy * ry * 0.08;
          ctx.moveTo(tx0, ty0);
          ctx.lineTo(tx0 - g.hux * ry * 0.22, ty0 - g.huy * ry * 0.22);
        }
        ctx.stroke();
      }
    }
  }

  /* ---- 5. Near-side limbs (right) ---- */
  if (g.hasRL) {
    let w = legWR * (g.type === 'brute' ? 1.15 : 1);
    if (g.type === 'colossus') w *= 1.05;
    if (g.intRL < 0.45) w *= 0.62 + 0.38 * (Math.max(0, g.intRL) / 0.45);
    if (glow) ctx.globalAlpha = 0.62;
    strokeLeg(ctx, g.hprx, g.hpry, g.krx, g.kry, g.frx, g.fry, Math.max(0.024, w) * gw, bodyCol);
    if (glow) ctx.globalAlpha = 1;
  }
  let rightArmW = armWR;
  if (g.type === 'brute') rightArmW *= 1.32;
  else if (g.type === 'runner') rightArmW *= 1.02;
  else if (g.type === 'screamer') rightArmW *= 0.86;
  else if (g.type === 'colossus') rightArmW *= 1.1;
  if (g.intRA < 0.45) rightArmW *= 0.62 + 0.38 * (Math.max(0, g.intRA) / 0.45);
  if (g.hasRA) {
    if (glow) ctx.globalAlpha = 0.62;
    stroke2(ctx, g.srx, g.sry, g.erx, g.ery, g.hrx, g.hry, Math.max(0.024, rightArmW) * gw, bodyCol);
    if (glow) ctx.globalAlpha = 1;
    if (g.type === 'brute') {
      const bmx = (g.srx + g.erx) * 0.5;
      const bmy = (g.sry + g.ery) * 0.5;
      const bang = Math.atan2(g.ery - g.sry, g.erx - g.srx);
      if (glow) {
        ctx.globalAlpha = 0.5;
        fillEll(ctx, bmx, bmy, rightArmW * 1.0, rightArmW * 0.78, bang, WHITE);
        ctx.globalAlpha = 0.68;
        fillDot(ctx, g.hrx, g.hry, Math.max(0.05, rightArmW * 1.22), WHITE);
        ctx.globalAlpha = 1;
      } else {
        fillEll(ctx, bmx, bmy, rightArmW * 0.98, rightArmW * 0.78, bang, bodyCol);
        const fistR = Math.max(0.048, rightArmW * 1.22);
        fillDot(ctx, g.hrx, g.hry, fistR, bodyCol);
        ctx.strokeStyle = C_DARK_SOFT;
        ctx.lineWidth = Math.max(0.012, rightArmW * 0.22);
        ctx.beginPath();
        ctx.moveTo(g.hrx + fistR * 0.12, g.hry + fistR * 0.46);
        ctx.lineTo(g.hrx + fistR * 0.34, g.hry - fistR * 0.28);
        ctx.moveTo(g.hrx + fistR * 0.54, g.hry + fistR * 0.26);
        ctx.lineTo(g.hrx + fistR * 0.58, g.hry - fistR * 0.34);
        ctx.stroke();
      }
    } else if (g.type === 'runner') {
      if (glow) {
        ctx.globalAlpha = 0.55;
        fillDot(ctx, g.hrx, g.hry, Math.max(0.03, rightArmW * 1.5), WHITE);
        ctx.globalAlpha = 1;
      } else {
        claws(ctx, g.erx, g.ery, g.hrx, g.hry, rightArmW, bodyCol);
      }
    } else if (g.type === 'colossus') {
      const fistR = Math.max(0.045, rightArmW * 1.08);
      if (glow) {
        ctx.globalAlpha = 0.6;
        fillDot(ctx, g.hrx, g.hry, fistR, WHITE);
        ctx.globalAlpha = 1;
      } else {
        fillDot(ctx, g.hrx, g.hry, fistR, bodyCol);
      }
    }
  }

  // far-side joint knobs (dim, single fill path)
  if (g.hasLA || g.hasLL) {
    if (glow) ctx.globalAlpha = 0.45;
    ctx.fillStyle = farCol;
    ctx.beginPath();
    if (g.hasLA) {
      arcSub(ctx, g.elx, g.ely, Math.max(0.022, armWL * 0.58), 0, TAU);
      if (g.type !== 'brute' && g.type !== 'colossus') {
        arcSub(ctx, g.hlx, g.hly, Math.max(0.024, armWL * 0.66), 0, TAU);
      }
      arcSub(ctx, g.slx, g.sly, Math.max(0.024, torsoW * 0.19), 0, TAU);
    }
    if (g.hasLL) {
      arcSub(ctx, g.klx, g.kly, Math.max(0.024, legWL * 0.6), 0, TAU);
    }
    ctx.fill();
    if (glow) ctx.globalAlpha = 1;
  }
  // near-side joint knobs / shoulder / fist
  if (g.hasRA || g.hasRL) {
    if (glow) ctx.globalAlpha = 0.62;
    ctx.fillStyle = bodyCol;
    ctx.beginPath();
    if (g.hasRA) {
      arcSub(ctx, g.erx, g.ery, Math.max(0.024, rightArmW * 0.58), 0, TAU);
      if (g.type !== 'brute' && g.type !== 'colossus') {
        arcSub(ctx, g.hrx, g.hry, Math.max(0.026, rightArmW * 0.68), 0, TAU);
      }
      if (g.type !== 'brute' && g.type !== 'colossus') {
        arcSub(ctx, g.srx, g.sry, Math.max(0.026, torsoW * 0.2), 0, TAU);
      }
    }
    if (g.hasRL) {
      arcSub(ctx, g.krx, g.kry, Math.max(0.026, legWR * 0.62), 0, TAU);
    }
    ctx.fill();
    if (glow) ctx.globalAlpha = 1;
  }

  // damaged-limb crack marks (main layer only)
  if (!glow) {
    if (g.hasLA && g.intLA < 0.45) damageTicks(ctx, g.elx, g.ely, g.hlx, g.hly, armWL);
    if (g.hasRA && g.intRA < 0.45) damageTicks(ctx, g.erx, g.ery, g.hrx, g.hry, armWR);
    if (g.hasLL && g.intLL < 0.45) damageTicks(ctx, g.klx, g.kly, g.flx, g.fly, legWL);
    if (g.hasRL && g.intRL < 0.45) damageTicks(ctx, g.krx, g.kry, g.frx, g.fry, legWR);
  }

  /* ---- 6. Severed stumps (maroon exception; white/dim in glow) ---- */
  if (!g.hasLA) drawStump(ctx, g.slx, g.sly, g.elx, g.ely, Math.max(0.045, armWL * 1.15), glow);
  if (!g.hasRA) drawStump(ctx, g.srx, g.sry, g.erx, g.ery, Math.max(0.045, armWR * 1.15), glow);
  if (!g.hasLL) drawStump(ctx, g.hplx, g.hply, g.klx, g.kly, Math.max(0.055, legWL * 1.1), glow);
  if (!g.hasRL) drawStump(ctx, g.hprx, g.hpry, g.krx, g.kry, Math.max(0.055, legWR * 1.1), glow);

  /* ---- 7. Thermal core (white-hot; larger when crawling/writhe/enraged) ---- */
  const showCore = !(g.type === 'colossus' && g.exposed);
  if (showCore) {
    let cr = Math.min(0.11, Math.max(0.03, torsoW * 0.17));
    if (g.crawling) cr *= 1.6;
    if (g.enraged) cr *= 1.25;
    if (g.burning) cr *= 1.1;
    const cp = g.rm ? 0.72 : 0.75 + 0.25 * Math.sin(g.time * 5.2 + g.seed * 3.1);
    const crp = cr * (0.88 + 0.24 * cp);
    if (glow) {
      ctx.fillStyle = WHITE;
      ctx.globalAlpha = 0.55;
      ctx.beginPath();
      ctx.arc(g.cx, g.cy, crp * 2.5, 0, TAU);
      ctx.fill();
      ctx.globalAlpha = 0.95;
      ctx.beginPath();
      ctx.arc(g.cx, g.cy, crp * 1.25, 0, TAU);
      ctx.fill();
      ctx.globalAlpha = 1;
    } else {
      ctx.fillStyle = WHITE;
      ctx.globalAlpha = 0.18 + 0.12 * cp;
      ctx.beginPath();
      ctx.arc(g.cx, g.cy, crp * 2.3, 0, TAU);
      ctx.fill();
      ctx.globalAlpha = 1;
      // dark rim for contrast against pale torso
      ctx.fillStyle = C_DARK_SOFT;
      ctx.beginPath();
      ctx.arc(g.cx, g.cy, crp * 1.28, 0, TAU);
      ctx.fill();
      ctx.fillStyle = WHITE;
      ctx.beginPath();
      ctx.arc(g.cx, g.cy, crp, 0, TAU);
      ctx.fill();
    }
  }

  /* ---- 8. State visuals ---- */

  // Attack accents (motion only; impact ticks + spit flecks near phase 0.75-1.0)
  if (g.attacking) {
    const ac = g.attackCycle;
    let ai = 0;
    if (ac >= 0.72 && ac <= 1.0001) ai = clamp01((ac - 0.72) / 0.28);
    if (ai > 0.01) {
      const st = g.attackStyle;
      let axx = g.hcx + g.hfx * rx * 1.5;
      let ayy = g.hcy + g.hfy * rx * 1.5;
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
        axx = useR ? g.hrx : g.hlx;
        ayy = useR ? g.hry : g.hly;
        dx = axx - (useR ? g.erx : g.elx);
        dy = ayy - (useR ? g.ery : g.ely);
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
      ctx.strokeStyle = WHITE;
      ctx.lineWidth = glow ? 0.045 : 0.018;
      ctx.globalAlpha = glow ? 0.75 : 0.45 + 0.45 * ai;
      ctx.beginPath();
      for (let k = -1; k <= 1; k++) {
        const ang = k * 0.5;
        const ca = Math.cos(ang);
        const sa = Math.sin(ang);
        const ux = dx * ca - dy * sa;
        const uy = dx * sa + dy * ca;
        ctx.moveTo(axx + ux * 0.035, ayy + uy * 0.035);
        ctx.lineTo(axx + ux * len, ayy + uy * len);
      }
      ctx.stroke();
      ctx.fillStyle = WHITE;
      ctx.globalAlpha = glow ? 0.6 : 0.55 + 0.35 * ai;
      ctx.beginPath();
      const fx1 = axx + dx * (len + 0.05) - dy * 0.035;
      const fy1 = ayy + dy * (len + 0.05) + dx * 0.035;
      const fx2 = axx + dx * (len + 0.09) + dy * 0.04;
      const fy2 = ayy + dy * (len + 0.09) - dx * 0.04;
      arcSub(ctx, fx1, fy1, 0.013 + 0.012 * ai, 0, TAU);
      arcSub(ctx, fx2, fy2, 0.01 + 0.01 * ai, 0, TAU);
      ctx.fill();
      ctx.globalAlpha = 1;
    }
  }

  // Stunned: faint white static ring arcs + rigid jitter lines around head
  if (g.stunned) {
    const rr = Math.max(rx * 2.0, torsoW * 0.85);
    const spin = g.time * 4.6 + g.seed * 2.3 + g.phase;
    ctx.strokeStyle = WHITE;
    ctx.globalAlpha = glow ? 0.6 : 0.42;
    ctx.lineWidth = glow ? 0.05 : 0.016;
    ctx.beginPath();
    arcSub(ctx, g.hcx, g.hcy, rr, spin, spin + 1.05);
    arcSub(ctx, g.hcx, g.hcy, rr * 0.68, spin + 2.1, spin + 2.9);
    for (let k = 0; k < 3; k++) {
      const wob = g.time === 0 ? 0 : 0.22 * Math.sin(g.time * 41 + g.seed * 5 + k * 2.3);
      const a0 = k * 2.094 + 0.5 + wob;
      const r0 = rr * 1.12;
      const r1 = rr * 1.34;
      ctx.moveTo(g.hcx + Math.cos(a0) * r0, g.hcy + Math.sin(a0) * r0);
      ctx.lineTo(g.hcx + Math.cos(a0) * r1, g.hcy + Math.sin(a0) * r1);
    }
    ctx.stroke();
    ctx.globalAlpha = 1;
  }

  // Burning: flickering embers and rising heat wisps above torso/head
  if (g.burning) {
    const baseX = g.cx;
    const baseY = Math.max(g.hcy, topY, g.cy) + ry * 0.6 + 0.06;
    const n = g.rm ? 2 : 4;
    ctx.fillStyle = WHITE;
    ctx.globalAlpha = glow ? 0.55 : 0.62;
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
      const ex = baseX + (h1 - 0.5) * torsoW * 1.9 + (g.rm ? 0 : Math.sin(g.time * 3.1 + k * 2.1 + g.seed) * 0.025);
      const ey = baseY + rise * 0.45;
      const er = (glow ? 0.034 : 0.016) + 0.012 * h1;
      arcSub(ctx, ex, ey, er, 0, TAU);
    }
    ctx.fill();
    ctx.globalAlpha = 1;
    if (!glow) {
      ctx.strokeStyle = WHITE;
      ctx.lineWidth = 0.013;
      ctx.globalAlpha = 0.34;
      ctx.beginPath();
      for (let k = 0; k < 2; k++) {
        const wx =
          baseX +
          (k === 0 ? -1 : 1) * torsoW * 0.38 +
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
  }

  // Slowed (MG Lv3+): faint dashed suppression arcs / scan ticks around limbs
  if (g.slow && !glow) {
    const rr = Math.max(torsoW * 1.45 + 0.14, 0.34);
    const rc0 = (g.cx + px) * 0.5;
    const rc1 = (g.cy + py) * 0.5;
    const rot = g.seed * 1.7 + g.time * 0.7;
    ctx.strokeStyle = WHITE;
    ctx.globalAlpha = 0.34;
    ctx.lineWidth = 0.016;
    ctx.setLineDash([torsoW * 0.2, torsoW * 0.16]);
    ctx.beginPath();
    arcSub(ctx, rc0, rc1, rr, rot, rot + 0.8);
    arcSub(ctx, rc0, rc1, rr, rot + 2.09, rot + 2.89);
    arcSub(ctx, rc0, rc1, rr, rot + 4.19, rot + 5.05);
    // scan ticks across a leg / arm
    if (g.hasRL) {
      const mxk = (g.hprx + g.krx) * 0.5;
      const myk = (g.hpry + g.kry) * 0.5;
      const tdx0 = g.krx - g.hprx;
      const tdy0 = g.kry - g.hpry;
      const tl = Math.hypot(tdx0, tdy0) || 1;
      const pxk = -tdy0 / tl;
      const pyk = tdx0 / tl;
      const hl = legWR * 1.5;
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
      const hl = armWR * 1.5;
      ctx.moveTo(mxk + pxk * hl, myk + pyk * hl);
      ctx.lineTo(mxk - pxk * hl, myk - pyk * hl);
    }
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;
  }

  // Hit reaction: radial streak ticks around torso (jitter/brightening handled outside)
  if (g.hit > 0.12) {
    const r0 = torsoW * (1.0 + 0.15 * g.hit);
    ctx.strokeStyle = WHITE;
    ctx.lineWidth = glow ? 0.05 : 0.02;
    ctx.globalAlpha = glow ? 0.6 + 0.3 * g.hit : 0.38 + 0.5 * g.hit;
    ctx.beginPath();
    for (let k = 0; k < 5; k++) {
      const a0 = g.seed * 2.7 + k * 1.2566 + g.hit * 0.3;
      const ca0 = Math.cos(a0);
      const sa0 = Math.sin(a0);
      const ri = r0 + (k % 2) * torsoW * 0.25;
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
  const crowdDim = 1 - 0.35 * crowd;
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

    // Dim centerlines of limbs (far side dimmer).
    if (g.hasLA) {
      ctx.globalAlpha = 0.13 * crowdDim;
      ctx.lineWidth = Math.max(0.016, g.armWL * 0.34);
      ctx.beginPath();
      ctx.moveTo(g.slx, g.sly);
      ctx.lineTo(g.elx, g.ely);
      ctx.lineTo(g.hlx, g.hly);
      ctx.stroke();
    }
    if (g.hasLL) {
      ctx.globalAlpha = 0.12 * crowdDim;
      ctx.lineWidth = Math.max(0.016, g.legWL * 0.34);
      ctx.beginPath();
      ctx.moveTo(g.hplx, g.hply);
      ctx.lineTo(g.klx, g.kly);
      ctx.lineTo(g.flx, g.fly);
      ctx.stroke();
    }
    // Spine centerline.
    ctx.globalAlpha = (g.enraged || g.crawling ? 0.24 : 0.18) * crowdDim;
    ctx.lineWidth = Math.max(0.02, g.torsoW * 0.22);
    ctx.beginPath();
    ctx.moveTo(g.px, g.py);
    ctx.lineTo(g.sx, g.sy);
    ctx.stroke();
    // Neck centerline.
    ctx.globalAlpha = 0.15 * crowdDim;
    ctx.lineWidth = Math.max(0.016, g.headW * 0.22);
    ctx.beginPath();
    ctx.moveTo(g.sx, g.sy);
    ctx.lineTo(g.hx, g.hy);
    ctx.stroke();
    // Near leg / near arm centerlines.
    if (g.hasRL) {
      ctx.globalAlpha = 0.16 * crowdDim;
      ctx.lineWidth = Math.max(0.016, g.legWR * 0.36);
      ctx.beginPath();
      ctx.moveTo(g.hprx, g.hpry);
      ctx.lineTo(g.krx, g.kry);
      ctx.lineTo(g.frx, g.fry);
      ctx.stroke();
    }
    if (g.hasRA) {
      ctx.globalAlpha = 0.16 * crowdDim;
      ctx.lineWidth = Math.max(0.016, g.armWR * (type === 'brute' ? 0.45 : 0.36));
      ctx.beginPath();
      ctx.moveTo(g.srx, g.sry);
      ctx.lineTo(g.erx, g.ery);
      ctx.lineTo(g.hrx, g.hry);
      ctx.stroke();
    }

    // Small hot head spot (not a filled head).
    ctx.globalAlpha = 0.26 * crowdDim;
    ctx.beginPath();
    ctx.arc(g.hcx, g.hcy, Math.max(0.022, g.headW * 0.2), 0, TAU);
    ctx.fill();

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

    // White-hot core: the only strongly glowing element.
    let coreR = Math.min(0.075, Math.max(0.028, g.torsoW * 0.2));
    if (g.crawling) coreR *= 1.35;
    if (g.enraged) coreR *= 1.12;
    if (g.burning) coreR *= 1.08;
    if (exposedBoss) coreR = g.torsoW * (g.bossPhase >= 3 ? 0.25 : 0.18);
    const pulse = g.rm ? 0.8 : 0.82 + 0.18 * Math.sin(g.time * 5.2 + g.seed * 3.1);
    const coreAtt = 1;
    ctx.globalAlpha = 0.16 * pulse * coreAtt;
    ctx.beginPath();
    ctx.arc(g.cx, g.cy, coreR * 2.6, 0, TAU);
    ctx.fill();
    ctx.globalAlpha = 0.34 * coreAtt;
    ctx.beginPath();
    ctx.arc(g.cx, g.cy, coreR * 1.5, 0, TAU);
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

  // ---- scale (pixels per body unit) ----
  const tilePx = pos(cmd.tilePx, 64, 0.01);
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
    const amp = Math.min(4.5, 1.0 + 3.5 * hit);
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
  G.crowd = clamp01(fin(vis.crowd, 0));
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
    drawBody(ctx, G, false);
  } finally {
    ctx.restore();
  }

  // ---- glow layer (low-res bloom buffer, same CSS px coords) ----
  const glow = cmd.glowCtx;
  if (glow && typeof glow.save === 'function') {
    drawGlow(glow, G);
  }
}
