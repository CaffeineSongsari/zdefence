/**
 * Survivor defenders (잔열: AFTERHEAT — 「열영상 포드 피드」 redesign).
 *
 * Survivors are the bright, warm-neutral human counterpoint to the infected
 * horde: warm gray / off-white thermal silhouettes with soft body heat bloom,
 * feathered organic edges, pale inner cores, mottled grain dabs and crisp
 * human proportions. They carry NO crimson / rose / red — that language is
 * reserved for infected heat spots and targeting/threat markers.
 *
 * Public API (consumed by CharacterRenderer.drawDefender):
 *   getDefenderStance(slot)       — per-slot posture / build / phase
 *   computeDefenderAim(...)       — pure aim solve (facing, elevation, target)
 *   drawDefenderFigure(...)       — draws ONE survivor on cmd.ctx + cmd.glowCtx
 *
 * Coordinate notes:
 * - `anchor` and `aimPoint` are continuous tile coordinates; `cmd.project`
 *   converts them to CSS px. The body is solved in local y-up body units with
 *   +x = forward (toward the rifle muzzle) and mirrored via scale(facing, -1).
 * - Nominal figure height is 1.0 body unit; on screen it is scaled to about
 *   `cmd.tilePx * cmd.actorScale * 0.95` CSS px tall. `actorScale` (default 1,
 *   clamped 0.25..4) multiplies every pixel-scaled effect — figure, shadow,
 *   halos, muzzle flash, shoulder height used for aim elevation.
 * - No filter / shadowBlur / gradients / Path2D / external assets / per-frame
 *   arrays. Every layer is wrapped in its own save()/restore(), so ctx and
 *   glowCtx state is preserved.
 */

import type { Vec2 } from '../game/types';
import type { CharacterDrawContext } from './characterTypes';
import {
  clamp,
  clamp01,
  drawGroundHalo,
  drawGroundShadow,
  drawMottle,
  drawMuzzleFlash,
  fillDisc,
  strokeCapsule,
  warmWhite,
} from './characterDraw';

/* ------------------------------------------------------------------ */
/* Stances                                                             */
/* ------------------------------------------------------------------ */

export interface DefenderStance {
  /** 0 = upright braced .. 0.42 = low wide kneel-ish. Lowers the pelvis. */
  crouch: number;
  /** Extra forward torso lean in radians (natural range ≈ 0.03..0.16). */
  lean: number;
  /** Half-stance width driver: spreads the rear/front foot placement. */
  legSpread: number;
  /** Rifle length multiplier (0.78..0.94 of the base rifle). */
  rifleLength: number;
  /** Body mass multiplier (0.94..1.06). */
  build: number;
  /** Deterministic idle phase offset in radians. */
  phase: number;
  /** 0 = helmet, 1 = cap, 2 = hood. */
  headgear: 0 | 1 | 2;
  /** Extra vertical anchor offset in body units (negative = sits slightly lower). */
  stanceY: number;
}

/**
 * Five hand-tuned natural postures for the five defender slots:
 * 0 upright braced, 1 slight crouch + lean, 2 upright aiming, 3 wide low
 * kneel-ish, 4 tall lean. Slot is wrapped with `((slot % 5) + 5) % 5`.
 */
const STANCES: readonly DefenderStance[] = [
  { crouch: 0.06, lean: 0.03, legSpread: 0.115, rifleLength: 0.84, build: 1.0, phase: 0.0, headgear: 0, stanceY: 0.0 },
  { crouch: 0.24, lean: 0.1, legSpread: 0.14, rifleLength: 0.78, build: 0.94, phase: 1.7, headgear: 1, stanceY: -0.03 },
  { crouch: 0.05, lean: 0.05, legSpread: 0.12, rifleLength: 0.9, build: 1.03, phase: 3.1, headgear: 2, stanceY: 0.0 },
  { crouch: 0.42, lean: 0.14, legSpread: 0.2, rifleLength: 0.82, build: 0.98, phase: 4.4, headgear: 0, stanceY: -0.08 },
  { crouch: 0.04, lean: 0.16, legSpread: 0.1, rifleLength: 0.94, build: 1.06, phase: 5.6, headgear: 1, stanceY: 0.015 },
];

/** Return a fresh stance for defender `slot` (wraps 0..4, non-finite → slot 0). */
export function getDefenderStance(slot: number): DefenderStance {
  const n = Number.isFinite(slot) ? Math.trunc(slot) : 0;
  const idx = ((n % 5) + 5) % 5;
  const s = STANCES[idx];
  return {
    crouch: s.crouch,
    lean: s.lean,
    legSpread: s.legSpread,
    rifleLength: s.rifleLength,
    build: s.build,
    phase: s.phase,
    headgear: s.headgear,
    stanceY: s.stanceY,
  };
}

/* ------------------------------------------------------------------ */
/* Aim solve                                                           */
/* ------------------------------------------------------------------ */

export interface DefenderAim {
  /** +1 = aiming toward +screen-x / +tile-x, -1 = toward the left. */
  facing: 1 | -1;
  /** Barrel elevation in radians, positive = aiming up. Clamped [-0.85, 0.55]. */
  angle: number;
  /** Target position in CSS px (base screen point when there is no target). */
  targetX: number;
  targetY: number;
  hasTarget: boolean;
  /** Distance anchor → aimPoint in tiles (0 when no target). */
  distance: number;
}

export type DefenderProject = (x: number, y: number, z?: number) => { x: number; y: number };

/**
 * Pure aim solver for one defender. Enemies approach from the left, so the
 * default facing is -1. Returns a level, no-target aim when `aimPoint` is null,
 * non-finite, closer than 0.05 tiles to the anchor, or projects to non-finite
 * screen coordinates. Never throws.
 */
export function computeDefenderAim(
  anchor: Vec2,
  aimPoint: Vec2 | null,
  project: DefenderProject,
  baseScreen: { x: number; y: number },
  shoulderHeightPx: number,
  defaultFacing: 1 | -1 = -1,
): DefenderAim {
  const fallback: 1 | -1 = defaultFacing === 1 ? 1 : -1;
  const shoulderH = Number.isFinite(shoulderHeightPx) ? shoulderHeightPx : 0;
  const baseX = baseScreen && Number.isFinite(baseScreen.x) ? baseScreen.x : 0;
  const baseY = baseScreen && Number.isFinite(baseScreen.y) ? baseScreen.y : 0;

  const noTarget = (): DefenderAim => ({
    facing: fallback,
    angle: 0,
    targetX: baseX,
    targetY: baseY - shoulderH,
    hasTarget: false,
    distance: 0,
  });

  if (!aimPoint || !anchor) return noTarget();
  const ax = aimPoint.x;
  const ay = aimPoint.y;
  const anX = anchor.x;
  const anY = anchor.y;
  if (!Number.isFinite(ax) || !Number.isFinite(ay) || !Number.isFinite(anX) || !Number.isFinite(anY)) {
    return noTarget();
  }

  const distance = Math.hypot(ax - anX, ay - anY);
  if (!Number.isFinite(distance) || distance < 0.05) return noTarget();

  let tsX = NaN;
  let tsY = NaN;
  try {
    if (typeof project !== 'function') return noTarget();
    const ts = project(ax, ay, 0);
    if (ts) {
      tsX = ts.x;
      tsY = ts.y;
    }
  } catch {
    return noTarget();
  }
  if (!Number.isFinite(tsX) || !Number.isFinite(tsY)) return noTarget();

  const dxScreen = tsX - baseX;
  if (!Number.isFinite(dxScreen)) return noTarget();
  // Within 1 px horizontally the target is directly above/below: keep the
  // default facing instead of flickering.
  const facing: 1 | -1 = Math.abs(dxScreen) > 1 ? (dxScreen > 0 ? 1 : -1) : fallback;
  const forward = facing * dxScreen;
  const shoulderScreenY = baseY - shoulderH;
  // Positive when the target is higher on screen than the shoulder → aim up.
  const dy = shoulderScreenY - tsY;
  let angle = Math.atan2(dy, forward);
  if (!Number.isFinite(angle)) angle = 0;
  angle = clamp(angle, -0.85, 0.55);

  return { facing, angle, targetX: tsX, targetY: tsY, hasTarget: true, distance };
}

/* ------------------------------------------------------------------ */
/* Pose solve (internal)                                               */
/* ------------------------------------------------------------------ */

const NOMINAL_HEIGHT = 1.0;
const HEIGHT_FACTOR = 0.95;
const PELVIS_STAND = 0.51;
const CROUCH_DROP = 0.32;
const THIGH = 0.25;
const SHIN = 0.25;
const FOOT_BASE = 0.105;
const FOOT_Y = 0.035;
const TORSO_BASE = 0.3;
const HEAD_OFFSET = 0.115;
const HEAD_R = 0.072;
const NEAR_UPPER = 0.165;
const NEAR_FORE = 0.155;
const FAR_UPPER = 0.175;
const FAR_FORE = 0.17;

const ikOut = { jx: 0, jy: 0, ex: 0, ey: 0 };

/**
 * Analytic two-bone IK. Writes the bend joint to ikOut.jx/jy and the clamped
 * end point to ikOut.ex/ey. `mode` 0 bends the joint toward +x (knees forward),
 * `mode` 1 bends it toward -y (elbows down).
 */
function solveTwoBone(
  hx: number,
  hy: number,
  tx: number,
  ty: number,
  l1: number,
  l2: number,
  mode: 0 | 1,
): void {
  let dx = tx - hx;
  let dy = ty - hy;
  let d = Math.hypot(dx, dy);
  if (!Number.isFinite(d) || d < 1e-6) {
    dx = 0;
    dy = -1;
    d = 1;
  }
  const ux = dx / d;
  const uy = dy / d;
  const cd = clamp(d, Math.abs(l1 - l2) + 1e-4, l1 + l2 - 1e-4);
  const a = (l1 * l1 - l2 * l2 + cd * cd) / (2 * cd);
  const h = Math.sqrt(Math.max(0, l1 * l1 - a * a));
  const mx = hx + ux * a;
  const my = hy + uy * a;
  const p1x = mx - uy * h;
  const p1y = my + ux * h;
  const p2x = mx + uy * h;
  const p2y = my - ux * h;
  let jx: number;
  let jy: number;
  if (mode === 0) {
    // Knee: pick the solution further forward (+x).
    if (p1x >= p2x) {
      jx = p1x;
      jy = p1y;
    } else {
      jx = p2x;
      jy = p2y;
    }
  } else {
    // Elbow: pick the lower solution (-y).
    if (p1y <= p2y) {
      jx = p1x;
      jy = p1y;
    } else {
      jx = p2x;
      jy = p2y;
    }
  }
  ikOut.jx = jx;
  ikOut.jy = jy;
  ikOut.ex = hx + ux * cd;
  ikOut.ey = hy + uy * cd;
}

interface DefenderPose {
  facing: 1 | -1;
  stanceY: number;
  build: number;
  headgear: 0 | 1 | 2;
  headR: number;
  torsoX: number;
  torsoY: number;
  torsoLen: number;
  pelvisX: number;
  pelvisY: number;
  hipNearX: number;
  hipNearY: number;
  kneeNearX: number;
  kneeNearY: number;
  footNearX: number;
  footNearY: number;
  hipFarX: number;
  hipFarY: number;
  kneeFarX: number;
  kneeFarY: number;
  footFarX: number;
  footFarY: number;
  neckBaseX: number;
  neckBaseY: number;
  headX: number;
  headY: number;
  shoulderNearX: number;
  shoulderNearY: number;
  shoulderFarX: number;
  shoulderFarY: number;
  elbowNearX: number;
  elbowNearY: number;
  handNearX: number;
  handNearY: number;
  elbowFarX: number;
  elbowFarY: number;
  handFarX: number;
  handFarY: number;
  stockX: number;
  stockY: number;
  rifleAngle: number;
  rifleLen: number;
  muzzleX: number;
  muzzleY: number;
  flash: number;
  /** Per-slot deterministic grain seed for mottled dabs. */
  seed: number;
  /** Subtle body-heat halo pulse (1 ± 0.035; damped by reducedMotion). */
  halo: number;
}

function buildPose(
  stance: DefenderStance,
  aim: DefenderAim,
  time: number,
  reducedMotion: boolean,
  fireFlash: number,
): DefenderPose {
  const t = Number.isFinite(time) ? time : 0;
  // Idle breathing/sway shrinks to a faint drift when reduced motion is on.
  const motion = reducedMotion ? 0.2 : 1;
  const ph = Number.isFinite(stance.phase) ? stance.phase : 0;
  const breath = Math.sin(t * 1.85 + ph) * motion;
  const sway = Math.sin(t * 0.9 + ph * 1.31 + 0.7) * motion;
  const halo = 1 + 0.035 * Math.sin(t * 2.1 + ph + 0.4) * motion;

  const flash = clamp01(fireFlash);
  const build = clamp(stance.build, 0.85, 1.15);
  const crouch = clamp01(stance.crouch);
  const leanExtra = Number.isFinite(stance.lean) ? stance.lean : 0;
  const legSpread = Number.isFinite(stance.legSpread) ? Math.max(0, stance.legSpread) : 0.12;
  const rifleLen = 0.82 * clamp(Number.isFinite(stance.rifleLength) ? stance.rifleLength : 0.85, 0.6, 1.1);
  const stanceY = Number.isFinite(stance.stanceY) ? clamp(stance.stanceY, -0.2, 0.2) : 0;
  const aimAngle = Number.isFinite(aim.angle) ? clamp(aim.angle, -0.85, 0.55) : 0;

  // Torso leans into the rifle, rocks back on recoil, eases upright aiming high.
  const lean = clamp(0.09 + leanExtra * 0.85 - aimAngle * 0.18 - flash * 0.08 + breath * 0.012, -0.08, 0.46);
  const tx = Math.sin(lean);
  const ty = Math.cos(lean);
  const torsoLen = TORSO_BASE * (0.96 + 0.04 * build);

  // Recoil: pelvis slides back a touch, shoulders/head slide back more and the
  // rifle is pushed back into the shoulder pocket (≈0.05 * flash at the
  // shoulders, ≈0.065 * flash at the rifle/hands, 0.012 at the pelvis).
  const upperKick = -flash * 0.015;
  const rifleKick = -flash * 0.015;
  const pelvisX = -0.025 - flash * 0.012;
  const pelvisY = PELVIS_STAND - crouch * CROUCH_DROP + breath * 0.005 - flash * 0.004;

  // Legs: planted feet, knees solved forward. Rear leg is nearest/brightest.
  const hipNearX = pelvisX - 0.04 * build;
  const hipNearY = pelvisY - 0.01;
  const hipFarX = pelvisX + 0.03 * build;
  const hipFarY = pelvisY + 0.006;
  const backFootX = -(FOOT_BASE + legSpread * 0.95);
  const frontFootX = FOOT_BASE + legSpread * 1.05;

  solveTwoBone(hipNearX, hipNearY, backFootX, FOOT_Y, THIGH, SHIN, 0);
  const kneeNearX = ikOut.jx;
  const kneeNearY = ikOut.jy;
  const footNearX = ikOut.ex;
  const footNearY = ikOut.ey;
  solveTwoBone(hipFarX, hipFarY, frontFootX, FOOT_Y, THIGH, SHIN, 0);
  const kneeFarX = ikOut.jx;
  const kneeFarY = ikOut.jy;
  const footFarX = ikOut.ex;
  const footFarY = ikOut.ey;

  // Torso / shoulders.
  const neckBaseX = pelvisX + tx * torsoLen + upperKick;
  const neckBaseY = pelvisY + ty * torsoLen;
  const shoulderNearX = pelvisX + tx * torsoLen * 0.84 + upperKick - 0.018;
  const shoulderNearY = pelvisY + ty * torsoLen * 0.84 - 0.006;
  const shoulderFarX = pelvisX + tx * torsoLen * 0.84 + upperKick + 0.042;
  const shoulderFarY = pelvisY + ty * torsoLen * 0.84 + 0.012;

  // Head looks along the aim: tips back with high elevation, forward aiming down.
  const headAng = lean * 0.6 - aimAngle * 0.28 - flash * 0.05;
  const headX = neckBaseX + Math.sin(headAng) * HEAD_OFFSET;
  const headY = neckBaseY + Math.cos(headAng) * HEAD_OFFSET;

  // Rifle: shoulder pocket → muzzle. Sway + recoil climb on the elevation.
  const rifleAngle = clamp(aimAngle + sway * 0.022 + flash * 0.06, -0.92, 0.7);
  const ca = Math.cos(rifleAngle);
  const sa = Math.sin(rifleAngle);
  const ux = -sa;
  const uy = ca;
  const stockX = shoulderNearX - ca * 0.035 + rifleKick;
  const stockY = shoulderNearY - sa * 0.035 - 0.008;
  const muzzleX = stockX + ca * rifleLen;
  const muzzleY = stockY + sa * rifleLen;

  // Trigger hand on the grip, support hand on the handguard (slides closer to
  // the receiver at steep downward elevation so the arm always reaches it).
  const gripX = stockX + ca * (rifleLen * 0.34) - ux * 0.036;
  const gripY = stockY + sa * (rifleLen * 0.34) - uy * 0.036;
  const supportFrac = 0.62 - Math.max(0, -rifleAngle) * 0.25;
  const supportX = stockX + ca * (rifleLen * supportFrac) - ux * 0.014;
  const supportY = stockY + sa * (rifleLen * supportFrac) - uy * 0.014;

  solveTwoBone(shoulderNearX, shoulderNearY, gripX, gripY, NEAR_UPPER, NEAR_FORE, 1);
  const elbowNearX = ikOut.jx;
  const elbowNearY = ikOut.jy;
  const handNearX = ikOut.ex;
  const handNearY = ikOut.ey;
  solveTwoBone(shoulderFarX, shoulderFarY, supportX, supportY, FAR_UPPER, FAR_FORE, 1);
  const elbowFarX = ikOut.jx;
  const elbowFarY = ikOut.jy;
  const handFarX = ikOut.ex;
  const handFarY = ikOut.ey;

  return {
    facing: aim.facing,
    stanceY,
    build,
    headgear: stance.headgear,
    headR: HEAD_R * (0.94 + 0.06 * build),
    torsoX: tx,
    torsoY: ty,
    torsoLen,
    pelvisX,
    pelvisY,
    hipNearX,
    hipNearY,
    kneeNearX,
    kneeNearY,
    footNearX,
    footNearY,
    hipFarX,
    hipFarY,
    kneeFarX,
    kneeFarY,
    footFarX,
    footFarY,
    neckBaseX,
    neckBaseY,
    headX,
    headY,
    shoulderNearX,
    shoulderNearY,
    shoulderFarX,
    shoulderFarY,
    elbowNearX,
    elbowNearY,
    handNearX,
    handNearY,
    elbowFarX,
    elbowFarY,
    handFarX,
    handFarY,
    stockX,
    stockY,
    rifleAngle,
    rifleLen,
    muzzleX,
    muzzleY,
    flash,
    seed: 5.3 + ph * 7.9,
    halo,
  };
}

/* ------------------------------------------------------------------ */
/* Warm-neutral defender palette (NO crimson / rose / pink)            */
/* ------------------------------------------------------------------ */

const C_BODY = '#e0dcd5'; // main warm-gray body mass — brighter than raised infected, below rim/white
const C_BODY_LIGHT = '#ece9e2'; // lit body planes / pale cores (stays below rim tone)
const C_RIM = '#f6f3ec'; // limited rim strokes: shoulder/head/helmet top + rifle top edges
const C_GLINT = '#fffdf6'; // tiny warm-white glints only (chest lamp, headgear top, muzzle flash)
const C_SECONDARY = '#c2beb7'; // secondary warm light gray (headgear, gear, far-limb core, stock)
const C_MID = '#a5a29c'; // dim warm-gray gear / support-hand glove
const C_FAR = '#9f9c96'; // far-side limb base
const C_VEST = '#6f6d68'; // vest / plate carrier (kept dark for human detail contrast)
const C_DARK = '#55534f'; // belt, grip, deep shadow parts
const C_DETAIL = '#8a8781'; // straps, rails, pouches, scuffs

const C_FEATHER = 'rgba(196,190,178,0.30)'; // soft warm organic edge under-stroke
const C_FEATHER_DIM = 'rgba(168,164,156,0.24)';
const C_SHADE = 'rgba(74,70,63,0.26)'; // soft inner torso shading
const C_SHADE_SOFT = 'rgba(124,119,109,0.24)';
const C_DAB_DARK = 'rgba(63,59,53,0.22)'; // mottled grain dabs
const C_DAB_WARM = 'rgba(236,233,226,0.28)'; // warm-gray scuffs on dark gear (no pure white dabs)
const C_DAB_LIGHT = 'rgba(246,243,236,0.28)'; // rim-tone dabs (not pure white)
const C_VEST_SHADE = 'rgba(48,46,42,0.42)';
const C_EYE = 'rgba(64,61,56,0.78)';
const C_SUBTLE_EDGE = 'rgba(206,202,192,0.22)';

const TAU = Math.PI * 2;

/* ------------------------------------------------------------------ */
/* Layered drawing primitives (local, zero allocations)                */
/* ------------------------------------------------------------------ */

/** Organic limb: warm feather under-stroke → body mass → pale lit core. */
function layeredLimb(
  ctx: CanvasRenderingContext2D,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  width: number,
  bodyColor: string,
  coreColor: string,
  dim = false,
): void {
  strokeCapsule(ctx, ax, ay, bx, by, width + 0.026, dim ? C_FEATHER_DIM : C_FEATHER);
  strokeCapsule(ctx, ax, ay, bx, by, width, bodyColor);
  const off = width * 0.11;
  strokeCapsule(ctx, ax, ay + off, bx, by + off, width * 0.56, coreColor);
}

/** Joint / head disc: soft feather halo, body disc, offset pale core toward light (+y). */
function layeredDisc(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  r: number,
  bodyColor: string,
  coreColor: string,
  dim = false,
): void {
  fillDisc(ctx, x, y, r + 0.013, dim ? C_FEATHER_DIM : C_FEATHER);
  fillDisc(ctx, x, y, r, bodyColor);
  fillDisc(ctx, x + r * 0.08, y + r * 0.2, r * 0.58, coreColor);
}

/** Scatter grain dabs along a limb capsule using one batched mottle pass. */
function limbMottle(
  ctx: CanvasRenderingContext2D,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  width: number,
  seed: number,
  count: number,
  color: string,
): void {
  const mx = (ax + bx) * 0.5;
  const my = (ay + by) * 0.5;
  const dx = bx - ax;
  const dy = by - ay;
  const len = Math.hypot(dx, dy);
  if (!(len > 1e-4) || !Number.isFinite(len)) return;
  drawMottle(
    ctx,
    mx,
    my,
    width * 0.36,
    len * 0.4,
    seed,
    count,
    Math.max(0.008, width * 0.16),
    color,
    Math.atan2(-dx, dy),
  );
}

/* ------------------------------------------------------------------ */
/* Main layer                                                          */
/* ------------------------------------------------------------------ */

function drawDefenderMain(
  ctx: CanvasRenderingContext2D,
  pose: DefenderPose,
  base: { x: number; y: number },
  scalePx: number,
): void {
  const build = pose.build;
  const tile = scalePx;
  const scale = (tile * HEIGHT_FACTOR) / NOMINAL_HEIGHT;
  const figureH = tile * HEIGHT_FACTOR;
  const seed = pose.seed;

  ctx.save();
  try {
    // ---- Ground contact: dark shadow + layered warm contact halo ----
    drawGroundShadow(ctx, base.x, base.y + tile * 0.02, tile * 0.24 * build, tile * 0.088, 0.95);
    drawGroundHalo(ctx, base.x, base.y - tile * 0.005, tile * 0.38, tile * 0.155, 0.85);

    // ---- Soft warm body heat halo behind the silhouette (low alpha, gentle steps) ----
    const haloX = base.x - pose.facing * figureH * 0.025;
    const haloY = base.y - figureH * 0.46 - pose.stanceY * figureH;
    const halo = pose.halo;
    ctx.fillStyle = warmWhite(0.03 * halo);
    ctx.beginPath();
    ctx.ellipse(haloX, haloY, figureH * 0.38 * halo, figureH * 0.5 * halo, 0, 0, TAU);
    ctx.fill();
    ctx.fillStyle = warmWhite(0.042 * halo);
    ctx.beginPath();
    ctx.ellipse(haloX, haloY, figureH * 0.23 * halo, figureH * 0.34 * halo, 0, 0, TAU);
    ctx.fill();

    ctx.translate(base.x, base.y);
    ctx.scale(scale * pose.facing, -scale);
    ctx.translate(0, pose.stanceY);

    // ================= Far leg (front foot; dimmer for depth) =================
    layeredLimb(ctx, pose.hipFarX, pose.hipFarY, pose.kneeFarX, pose.kneeFarY, 0.082 * build, C_FAR, C_SECONDARY, true);
    limbMottle(ctx, pose.hipFarX, pose.hipFarY, pose.kneeFarX, pose.kneeFarY, 0.082 * build, seed + 1.1, 2, C_DAB_DARK);
    layeredLimb(ctx, pose.kneeFarX, pose.kneeFarY, pose.footFarX, pose.footFarY, 0.064 * build, C_FAR, C_SECONDARY, true);
    limbMottle(ctx, pose.kneeFarX, pose.kneeFarY, pose.footFarX, pose.footFarY, 0.064 * build, seed + 2.3, 1, C_DAB_DARK);
    layeredDisc(ctx, pose.kneeFarX, pose.kneeFarY, 0.041 * build, C_FAR, C_SECONDARY, true);
    // Far boot: layered warm plates.
    strokeCapsule(ctx, pose.footFarX - 0.022, pose.footFarY, pose.footFarX + 0.078, pose.footFarY + 0.012, 0.076, C_FEATHER_DIM);
    strokeCapsule(ctx, pose.footFarX - 0.02, pose.footFarY, pose.footFarX + 0.075, pose.footFarY + 0.012, 0.06, C_FAR);
    strokeCapsule(ctx, pose.footFarX - 0.012, pose.footFarY + 0.014, pose.footFarX + 0.07, pose.footFarY + 0.024, 0.026, C_SECONDARY);

    // ================= Near leg (rear foot; bright, layered) =================
    layeredLimb(ctx, pose.hipNearX, pose.hipNearY, pose.kneeNearX, pose.kneeNearY, 0.09 * build, C_BODY, C_BODY_LIGHT);
    limbMottle(ctx, pose.hipNearX, pose.hipNearY, pose.kneeNearX, pose.kneeNearY, 0.09 * build, seed + 3.7, 3, C_DAB_DARK);
    limbMottle(ctx, pose.hipNearX, pose.hipNearY, pose.kneeNearX, pose.kneeNearY, 0.07 * build, seed + 4.9, 2, C_DAB_LIGHT);
    layeredLimb(ctx, pose.kneeNearX, pose.kneeNearY, pose.footNearX, pose.footNearY, 0.072 * build, C_BODY, C_BODY_LIGHT);
    limbMottle(ctx, pose.kneeNearX, pose.kneeNearY, pose.footNearX, pose.footNearY, 0.072 * build, seed + 6.1, 2, C_DAB_DARK);
    layeredDisc(ctx, pose.kneeNearX, pose.kneeNearY, 0.046 * build, C_BODY, C_BODY_LIGHT);
    // Near boot with feather, body and warm rim light.
    strokeCapsule(ctx, pose.footNearX - 0.024, pose.footNearY, pose.footNearX + 0.084, pose.footNearY + 0.012, 0.084, C_FEATHER);
    strokeCapsule(ctx, pose.footNearX - 0.022, pose.footNearY, pose.footNearX + 0.082, pose.footNearY + 0.012, 0.068, C_BODY);
    strokeCapsule(ctx, pose.footNearX - 0.012, pose.footNearY + 0.014, pose.footNearX + 0.076, pose.footNearY + 0.026, 0.024, C_RIM);
    fillDisc(ctx, pose.footNearX + 0.07, pose.footNearY + 0.018, 0.022, C_BODY_LIGHT);

    // ================= Far arm (support arm; dimmer, behind torso) =================
    layeredLimb(ctx, pose.shoulderFarX, pose.shoulderFarY, pose.elbowFarX, pose.elbowFarY, 0.072 * build, C_FAR, C_SECONDARY, true);
    limbMottle(ctx, pose.shoulderFarX, pose.shoulderFarY, pose.elbowFarX, pose.elbowFarY, 0.072 * build, seed + 7.3, 2, C_DAB_DARK);
    layeredDisc(ctx, pose.elbowFarX, pose.elbowFarY, 0.036 * build, C_FAR, C_SECONDARY, true);
    layeredLimb(ctx, pose.elbowFarX, pose.elbowFarY, pose.handFarX, pose.handFarY, 0.058 * build, C_FAR, C_SECONDARY, true);

    // ================= Torso =================
    layeredDisc(ctx, pose.pelvisX, pose.pelvisY, 0.086 * build, C_BODY, C_BODY_LIGHT);
    // Soft feathered torso column + main warm body mass.
    strokeCapsule(ctx, pose.pelvisX, pose.pelvisY + 0.015, pose.neckBaseX, pose.neckBaseY - 0.012, 0.202 * build, C_FEATHER);
    strokeCapsule(ctx, pose.pelvisX, pose.pelvisY + 0.015, pose.neckBaseX, pose.neckBaseY - 0.012, 0.175 * build, C_BODY);
    const tx = pose.torsoX;
    const ty = pose.torsoY;
    const bx = ty;
    const by = -tx;
    // Pale core along the lit (front) side of the torso.
    strokeCapsule(
      ctx,
      pose.pelvisX + 0.02 * build,
      pose.pelvisY + ty * (pose.torsoLen * 0.16) + 0.012,
      pose.neckBaseX + 0.016 * build,
      pose.neckBaseY - 0.03,
      0.1 * build,
      C_BODY_LIGHT,
    );
    // Soft inner torso shading along the back and under-rib (gives volume).
    strokeCapsule(
      ctx,
      pose.pelvisX - 0.045 * build,
      pose.pelvisY + 0.03,
      pose.pelvisX + tx * (pose.torsoLen * 0.7) - 0.05 * build,
      pose.pelvisY + ty * (pose.torsoLen * 0.7) - 0.005,
      0.07 * build,
      C_SHADE_SOFT,
    );
    strokeCapsule(
      ctx,
      pose.pelvisX - 0.055 * build,
      pose.pelvisY + 0.02,
      pose.pelvisX - 0.02 * build,
      pose.pelvisY + 0.11,
      0.045 * build,
      C_SHADE,
    );
    // Shoulder mass: feather + body + pale top light.
    strokeCapsule(
      ctx,
      pose.shoulderNearX - 0.012,
      pose.shoulderNearY - 0.002,
      pose.shoulderFarX + 0.004,
      pose.shoulderFarY + 0.004,
      0.154 * build,
      C_FEATHER,
    );
    strokeCapsule(
      ctx,
      pose.shoulderNearX - 0.012,
      pose.shoulderNearY - 0.002,
      pose.shoulderFarX + 0.004,
      pose.shoulderFarY + 0.004,
      0.125 * build,
      C_BODY,
    );
    strokeCapsule(
      ctx,
      pose.shoulderNearX - 0.004,
      pose.shoulderNearY + 0.022,
      pose.shoulderFarX + 0.012,
      pose.shoulderFarY + 0.032,
      0.05 * build,
      C_RIM,
    );

    // Torso mottled thermal grain (batched dabs, zero allocations).
    const midTorsoX = pose.pelvisX + tx * (pose.torsoLen * 0.5);
    const midTorsoY = pose.pelvisY + ty * (pose.torsoLen * 0.5);
    const tRot = -Math.atan2(tx, ty);
    drawMottle(ctx, midTorsoX - 0.012, midTorsoY - 0.008, 0.06 * build, pose.torsoLen * 0.36, seed + 11.3, 8, 0.012, C_DAB_DARK, tRot);
    drawMottle(ctx, midTorsoX + 0.014, midTorsoY + 0.012, 0.046 * build, pose.torsoLen * 0.32, seed + 13.7, 6, 0.011, C_DAB_LIGHT, tRot);
    drawMottle(ctx, pose.pelvisX - 0.036 * build, pose.pelvisY + 0.08, 0.035 * build, pose.torsoLen * 0.24, seed + 15.1, 4, 0.012, C_DAB_DARK, tRot);

    // Vest / plate carrier: layered warm-grey panel with its own grain.
    const vest0X = pose.pelvisX + tx * (pose.torsoLen * 0.2);
    const vest0Y = pose.pelvisY + ty * (pose.torsoLen * 0.2);
    const vest1X = pose.pelvisX + tx * (pose.torsoLen * 0.82);
    const vest1Y = pose.pelvisY + ty * (pose.torsoLen * 0.82);
    strokeCapsule(ctx, vest0X, vest0Y, vest1X, vest1Y, 0.128 * build, C_SUBTLE_EDGE);
    strokeCapsule(ctx, vest0X, vest0Y, vest1X, vest1Y, 0.108 * build, C_VEST);
    // Back/inner shade strip and lit front edge.
    strokeCapsule(ctx, vest0X - bx * 0.024 * build, vest0Y - by * 0.024 * build, vest1X - bx * 0.024 * build, vest1Y - by * 0.024 * build, 0.046 * build, C_VEST_SHADE);
    strokeCapsule(ctx, vest0X + bx * 0.036 * build, vest0Y + by * 0.036 * build + 0.008, vest1X + bx * 0.036 * build, vest1Y + by * 0.036 * build + 0.008, 0.026 * build, C_DETAIL);
    // Vest grain: light scuffs + dark pits.
    const midVestX = pose.pelvisX + tx * (pose.torsoLen * 0.5);
    const midVestY = pose.pelvisY + ty * (pose.torsoLen * 0.5);
    drawMottle(ctx, midVestX, midVestY, 0.048 * build, pose.torsoLen * 0.28, seed + 17.9, 5, 0.012, C_DAB_LIGHT, tRot);
    drawMottle(ctx, midVestX, midVestY, 0.05 * build, pose.torsoLen * 0.3, seed + 19.3, 5, 0.013, C_DAB_WARM, tRot);
    // Chest lamp / plate glint with warm halo.
    const lampX = pose.pelvisX + tx * (pose.torsoLen * 0.66) + bx * 0.012;
    const lampY = pose.pelvisY + ty * (pose.torsoLen * 0.66) + by * 0.012;
    fillDisc(ctx, lampX, lampY, 0.034 * build, warmWhite(0.22));
    fillDisc(ctx, lampX, lampY, 0.018 * build, C_GLINT);

    // Belt across the waist + layered pouches.
    const beltX = pose.pelvisX + tx * (pose.torsoLen * 0.12);
    const beltY = pose.pelvisY + ty * (pose.torsoLen * 0.12);
    strokeCapsule(
      ctx,
      beltX - bx * 0.072 * build,
      beltY - by * 0.072 * build,
      beltX + bx * 0.072 * build,
      beltY + by * 0.072 * build,
      0.04,
      C_FEATHER_DIM,
    );
    strokeCapsule(
      ctx,
      beltX - bx * 0.07 * build,
      beltY - by * 0.07 * build,
      beltX + bx * 0.07 * build,
      beltY + by * 0.07 * build,
      0.034,
      C_DARK,
    );
    strokeCapsule(
      ctx,
      beltX - bx * 0.062 * build,
      beltY - by * 0.062 * build + 0.01,
      beltX + bx * 0.062 * build,
      beltY + by * 0.062 * build + 0.01,
      0.012,
      C_DETAIL,
    );
    layeredDisc(ctx, beltX + bx * 0.046 * build, beltY + by * 0.046 * build, 0.024 * build, C_DARK, C_DETAIL);
    layeredDisc(ctx, beltX - bx * 0.04 * build, beltY - by * 0.04 * build, 0.022 * build, C_DARK, C_DETAIL);

    // ================= Neck + head =================
    layeredLimb(ctx, pose.neckBaseX - 0.004, pose.neckBaseY - 0.012, pose.headX - 0.008, pose.headY - 0.022, 0.058, C_SECONDARY, C_BODY);
    // Under-jaw shade.
    strokeCapsule(ctx, pose.neckBaseX + 0.008, pose.neckBaseY + 0.012, pose.headX + 0.01, pose.headY - 0.036, 0.03, C_SHADE);
    // Feathered skull: feather → body → lit crown → cheek shade → jaw → brow rim.
    fillDisc(ctx, pose.headX, pose.headY, pose.headR + 0.016, C_FEATHER);
    fillDisc(ctx, pose.headX, pose.headY, pose.headR, C_BODY);
    fillDisc(ctx, pose.headX + 0.008, pose.headY + 0.014, pose.headR * 0.78, C_BODY_LIGHT);
    fillDisc(ctx, pose.headX - 0.02, pose.headY - 0.018, pose.headR * 0.45, C_SHADE_SOFT);
    fillDisc(ctx, pose.headX + 0.026, pose.headY - 0.02, pose.headR * 0.6, C_BODY_LIGHT);
    fillDisc(ctx, pose.headX + 0.016, pose.headY + 0.032, pose.headR * 0.28, C_RIM);

    if (pose.headgear === 0) {
      // Helmet: layered dome, brim, dark visor seam, chin strap, grain.
      fillDisc(ctx, pose.headX - 0.004, pose.headY + 0.016, 0.097, C_FEATHER);
      fillDisc(ctx, pose.headX - 0.004, pose.headY + 0.014, 0.083, C_SECONDARY);
      fillDisc(ctx, pose.headX - 0.002, pose.headY + 0.022, 0.074, C_BODY);
      fillDisc(ctx, pose.headX + 0.002, pose.headY + 0.034, 0.056, C_BODY_LIGHT);
      fillDisc(ctx, pose.headX + 0.004, pose.headY + 0.05, 0.034, C_RIM);
      fillDisc(ctx, pose.headX + 0.008, pose.headY + 0.058, 0.015, C_GLINT);
      // Layered brim.
      strokeCapsule(ctx, pose.headX + 0.03, pose.headY + 0.016, pose.headX + 0.11, pose.headY + 0.006, 0.042, C_FEATHER);
      strokeCapsule(ctx, pose.headX + 0.03, pose.headY + 0.014, pose.headX + 0.108, pose.headY + 0.004, 0.03, C_SECONDARY);
      strokeCapsule(ctx, pose.headX + 0.036, pose.headY + 0.024, pose.headX + 0.104, pose.headY + 0.014, 0.013, C_RIM);
      // Dark visor seam + chin strap.
      strokeCapsule(ctx, pose.headX + 0.016, pose.headY + 0.002, pose.headX + 0.06, pose.headY - 0.004, 0.02, C_VEST);
      strokeCapsule(ctx, pose.headX - 0.036, pose.headY - 0.04, pose.headX - 0.01, pose.headY - 0.068, 0.024, C_DETAIL);
      drawMottle(ctx, pose.headX - 0.002, pose.headY + 0.028, 0.06, 0.04, seed + 23.1, 4, 0.008, C_DAB_DARK, 0);
      drawMottle(ctx, pose.headX - 0.002, pose.headY + 0.028, 0.05, 0.03, seed + 24.7, 3, 0.007, C_DAB_LIGHT, 0);
    } else if (pose.headgear === 1) {
      // Cap: layered crown, bill, seam shade, button glint, grain.
      fillDisc(ctx, pose.headX - 0.006, pose.headY + 0.03, 0.086, C_FEATHER);
      fillDisc(ctx, pose.headX - 0.006, pose.headY + 0.028, 0.072, C_SECONDARY);
      fillDisc(ctx, pose.headX - 0.004, pose.headY + 0.034, 0.063, C_BODY);
      fillDisc(ctx, pose.headX + 0.004, pose.headY + 0.046, 0.034, C_RIM);
      fillDisc(ctx, pose.headX + 0.006, pose.headY + 0.058, 0.013, C_GLINT);
      strokeCapsule(ctx, pose.headX + 0.03, pose.headY + 0.03, pose.headX + 0.128, pose.headY + 0.014, 0.04, C_FEATHER);
      strokeCapsule(ctx, pose.headX + 0.03, pose.headY + 0.028, pose.headX + 0.122, pose.headY + 0.012, 0.028, C_SECONDARY);
      strokeCapsule(ctx, pose.headX + 0.04, pose.headY + 0.038, pose.headX + 0.116, pose.headY + 0.023, 0.012, C_BODY_LIGHT);
      strokeCapsule(ctx, pose.headX - 0.018, pose.headY + 0.006, pose.headX + 0.04, pose.headY + 0.004, 0.018, C_VEST);
      drawMottle(ctx, pose.headX - 0.004, pose.headY + 0.04, 0.05, 0.028, seed + 26.3, 3, 0.008, C_DAB_DARK, 0);
    } else {
      // Hood: layered cowl, dark opening ring, warm bright face inside.
      strokeCapsule(ctx, pose.neckBaseX - 0.03, pose.neckBaseY - 0.004, pose.headX - 0.038, pose.headY + 0.008, 0.12, C_FEATHER);
      strokeCapsule(ctx, pose.neckBaseX - 0.03, pose.neckBaseY - 0.004, pose.headX - 0.038, pose.headY + 0.008, 0.092, C_SECONDARY);
      strokeCapsule(ctx, pose.neckBaseX - 0.026, pose.neckBaseY + 0.006, pose.headX - 0.042, pose.headY + 0.018, 0.05, C_BODY);
      fillDisc(ctx, pose.headX - 0.012, pose.headY + 0.014, 0.113, C_FEATHER);
      fillDisc(ctx, pose.headX - 0.012, pose.headY + 0.014, 0.098, C_SECONDARY);
      fillDisc(ctx, pose.headX - 0.018, pose.headY + 0.02, 0.09, C_BODY);
      fillDisc(ctx, pose.headX - 0.032, pose.headY + 0.036, 0.058, C_BODY_LIGHT);
      fillDisc(ctx, pose.headX + 0.02, pose.headY - 0.002, 0.07, C_VEST);
      fillDisc(ctx, pose.headX + 0.023, pose.headY - 0.003, 0.06, C_DARK);
      fillDisc(ctx, pose.headX + 0.032, pose.headY - 0.008, 0.049, C_BODY_LIGHT);
      fillDisc(ctx, pose.headX + 0.042, pose.headY + 0.006, 0.03, C_RIM);
      fillDisc(ctx, pose.headX + 0.048, pose.headY + 0.012, 0.013, C_GLINT);
      // Small eye-shadow slit inside the hood opening.
      strokeCapsule(ctx, pose.headX + 0.04, pose.headY - 0.014, pose.headX + 0.076, pose.headY - 0.012, 0.013, C_EYE);
      drawMottle(ctx, pose.headX - 0.02, pose.headY + 0.03, 0.06, 0.06, seed + 27.7, 5, 0.009, C_DAB_DARK, 0);
      drawMottle(ctx, pose.headX - 0.02, pose.headY + 0.03, 0.05, 0.05, seed + 29.1, 4, 0.008, C_DAB_LIGHT, 0);
    }

    // ================= Rifle (warm layered metal / polymer) =================
    const L = pose.rifleLen;
    const ca = Math.cos(pose.rifleAngle);
    const sa = Math.sin(pose.rifleAngle);
    const ux = -sa;
    const uy = ca;
    const sx = pose.stockX;
    const sy = pose.stockY;
    // Soft warm bloom under the whole rifle.
    strokeCapsule(ctx, sx, sy, pose.muzzleX, pose.muzzleY, 0.082, warmWhite(0.1));

    // Stock: feather, body, lit top edge, darker inlay.
    const stX = sx + ca * (L * 0.26);
    const stY = sy + sa * (L * 0.26);
    strokeCapsule(ctx, sx, sy, stX, stY, 0.072, C_FEATHER);
    strokeCapsule(ctx, sx, sy, stX, stY, 0.058, C_SECONDARY);
    strokeCapsule(
      ctx,
      sx + ca * (L * 0.03) + ux * 0.014,
      sy + sa * (L * 0.03) + uy * 0.014,
      stX + ux * 0.014,
      stY + uy * 0.014,
      0.022,
      C_RIM,
    );
    strokeCapsule(
      ctx,
      sx + ca * (L * 0.07) - ux * 0.005,
      sy + sa * (L * 0.07) - uy * 0.005,
      sx + ca * (L * 0.18) - ux * 0.005,
      sy + sa * (L * 0.18) - uy * 0.005,
      0.022,
      C_DETAIL,
    );

    // Receiver: under-glow, body, top highlight, underside shade.
    const rcX = sx + ca * (L * 0.52);
    const rcY = sy + sa * (L * 0.52);
    strokeCapsule(ctx, stX, stY, rcX, rcY, 0.062, C_FEATHER);
    strokeCapsule(ctx, stX, stY, rcX, rcY, 0.052, C_BODY);
    strokeCapsule(
      ctx,
      stX + ca * 0.02 + ux * 0.017,
      stY + sa * 0.02 + uy * 0.017,
      rcX + ux * 0.017,
      rcY + uy * 0.017,
      0.018,
      C_RIM,
    );
    strokeCapsule(ctx, stX - ux * 0.018, stY - uy * 0.018, rcX - ux * 0.018, rcY - uy * 0.018, 0.016, C_SHADE);

    // Handguard: feather, body, lit top edge.
    const hgX = sx + ca * (L * 0.76);
    const hgY = sy + sa * (L * 0.76);
    strokeCapsule(ctx, rcX, rcY, hgX, hgY, 0.062, C_FEATHER);
    strokeCapsule(ctx, rcX, rcY, hgX, hgY, 0.05, C_SECONDARY);
    strokeCapsule(
      ctx,
      rcX + ux * 0.015,
      rcY + uy * 0.015,
      hgX + ux * 0.015,
      hgY + uy * 0.015,
      0.017,
      C_BODY_LIGHT,
    );

    // Barrel + muzzle brake with warm glint.
    strokeCapsule(ctx, hgX, hgY, pose.muzzleX, pose.muzzleY, 0.028, C_BODY_LIGHT);
    strokeCapsule(
      ctx,
      hgX + ux * 0.006,
      hgY + uy * 0.006,
      pose.muzzleX + ux * 0.006,
      pose.muzzleY + uy * 0.006,
      0.011,
      C_RIM,
    );
    fillDisc(ctx, pose.muzzleX, pose.muzzleY, 0.032, C_FEATHER);
    fillDisc(ctx, pose.muzzleX, pose.muzzleY, 0.022, C_BODY);
    fillDisc(ctx, pose.muzzleX + ux * 0.005, pose.muzzleY + uy * 0.005, 0.01, C_RIM);

    // Magazine (protrudes down, slight forward cant): feather + body + edge wear.
    const mgX = sx + ca * (L * 0.4);
    const mgY = sy + sa * (L * 0.4);
    const mg2X = mgX + ca * 0.02 - ux * 0.095;
    const mg2Y = mgY + sa * 0.02 - uy * 0.095;
    strokeCapsule(ctx, mgX, mgY, mg2X, mg2Y, 0.054, C_FEATHER_DIM);
    strokeCapsule(ctx, mgX, mgY, mg2X, mg2Y, 0.044, C_VEST);
    strokeCapsule(
      ctx,
      mgX + ca * 0.01 - ux * 0.012,
      mgY + sa * 0.01 - uy * 0.012,
      mg2X - ux * 0.012,
      mg2Y - uy * 0.012,
      0.014,
      C_DETAIL,
    );

    // Pistol grip + rubber texture dot.
    const pgX = sx + ca * (L * 0.3);
    const pgY = sy + sa * (L * 0.3);
    strokeCapsule(ctx, pgX, pgY, pgX - ca * 0.012 - ux * 0.06, pgY - sa * 0.012 - uy * 0.06, 0.036, C_DARK);
    fillDisc(ctx, pgX - ca * 0.008 - ux * 0.045, pgY - sa * 0.008 - uy * 0.045, 0.011, C_DETAIL);

    // Optic / sight rail + glint + front sight post.
    strokeCapsule(
      ctx,
      sx + ca * (L * 0.33) + ux * 0.052,
      sy + sa * (L * 0.33) + uy * 0.052,
      sx + ca * (L * 0.45) + ux * 0.052,
      sy + sa * (L * 0.45) + uy * 0.052,
      0.03,
      C_DARK,
    );
    strokeCapsule(
      ctx,
      sx + ca * (L * 0.34) + ux * 0.062,
      sy + sa * (L * 0.34) + uy * 0.062,
      sx + ca * (L * 0.43) + ux * 0.062,
      sy + sa * (L * 0.43) + uy * 0.062,
      0.012,
      C_DETAIL,
    );
    fillDisc(ctx, sx + ca * (L * 0.41) + ux * 0.056, sy + sa * (L * 0.41) + uy * 0.056, 0.011, C_RIM);
    fillDisc(ctx, sx + ca * (L * 0.72) + ux * 0.042, sy + sa * (L * 0.72) + uy * 0.042, 0.016, C_RIM);

    // Support hand wraps the handguard (layered, dimmed far-hand tone).
    fillDisc(ctx, pose.handFarX, pose.handFarY, 0.045 * build, C_FEATHER_DIM);
    fillDisc(ctx, pose.handFarX, pose.handFarY, 0.033 * build, C_MID);
    fillDisc(ctx, pose.handFarX + 0.008, pose.handFarY + 0.01, 0.019 * build, C_SECONDARY);

    // ================= Near arm (trigger arm; layered, rim-lit) =================
    layeredDisc(ctx, pose.shoulderNearX, pose.shoulderNearY, 0.046 * build, C_BODY, C_BODY_LIGHT);
    fillDisc(ctx, pose.shoulderNearX + 0.012, pose.shoulderNearY + 0.02, 0.02 * build, C_RIM);
    // Upper arm.
    layeredLimb(ctx, pose.shoulderNearX, pose.shoulderNearY, pose.elbowNearX, pose.elbowNearY, 0.078 * build, C_BODY, C_BODY_LIGHT);
    limbMottle(ctx, pose.shoulderNearX, pose.shoulderNearY, pose.elbowNearX, pose.elbowNearY, 0.078 * build, seed + 31.3, 2, C_DAB_DARK);
    layeredDisc(ctx, pose.elbowNearX, pose.elbowNearY, 0.039 * build, C_BODY, C_BODY_LIGHT);
    layeredLimb(ctx, pose.elbowNearX, pose.elbowNearY, pose.handNearX, pose.handNearY, 0.062 * build, C_BODY, C_BODY_LIGHT);
    limbMottle(ctx, pose.elbowNearX, pose.elbowNearY, pose.handNearX, pose.handNearY, 0.062 * build, seed + 33.7, 2, C_DAB_DARK);
    // Trigger hand gripping the pistol grip.
    fillDisc(ctx, pose.handNearX, pose.handNearY, 0.048 * build, C_FEATHER);
    fillDisc(ctx, pose.handNearX, pose.handNearY, 0.036 * build, C_BODY_LIGHT);
    fillDisc(ctx, pose.handNearX + 0.009, pose.handNearY + 0.012, 0.018 * build, C_RIM);

    // ================= Muzzle flash (only while fireFlash > 0) =================
    const flash = pose.flash;
    if (flash > 0.002) {
      const fx = pose.muzzleX + ca * 0.02 * flash;
      const fy = pose.muzzleY + sa * 0.02 * flash;
      // Stacked soft warm halo discs around the muzzle (no gradient).
      fillDisc(ctx, fx, fy, 0.16 + 0.24 * flash, warmWhite(0.035 * flash));
      fillDisc(ctx, fx, fy, 0.105 + 0.18 * flash, warmWhite(0.06 * flash));
      fillDisc(ctx, fx, fy, 0.06 + 0.1 * flash, warmWhite(0.1 * flash));
      drawMuzzleFlash(ctx, fx, fy, pose.rifleAngle, 0.085 + 0.105 * flash, flash);
    }
  } catch {
    // A single malformed draw call must never break the frame.
  } finally {
    ctx.restore();
  }
}

/* ------------------------------------------------------------------ */
/* Glow layer (warm-white simplified silhouette)                       */
/* ------------------------------------------------------------------ */

function drawDefenderGlow(
  glow: CanvasRenderingContext2D,
  pose: DefenderPose,
  base: { x: number; y: number },
  scalePx: number,
): void {
  const build = pose.build;
  const tile = scalePx;
  const scale = (tile * HEIGHT_FACTOR) / NOMINAL_HEIGHT;
  const figureH = tile * HEIGHT_FACTOR;
  // Slightly raised body/torso glow (+6%) keeps the warm halo readable now that
  // the main body is brighter; ground pool, body bloom, flash and halo discs unchanged.
  const far = warmWhite(0.46);
  const near = warmWhite(0.59);
  const torsoCol = warmWhite(0.62);
  const hot = warmWhite(0.75);
  glow.save();
  try {
    // Warm contact pool on the ground (broad, low-alpha skirt).
    glow.fillStyle = warmWhite(0.16);
    glow.beginPath();
    glow.ellipse(base.x, base.y, tile * 0.4, tile * 0.16, 0, 0, TAU);
    glow.fill();
    // Soft body-heat bloom behind the torso.
    const haloY = base.y - figureH * 0.46 - pose.stanceY * figureH;
    glow.fillStyle = warmWhite(0.055 * pose.halo);
    glow.beginPath();
    glow.ellipse(
      base.x - pose.facing * figureH * 0.02,
      haloY,
      figureH * 0.29 * pose.halo,
      figureH * 0.41 * pose.halo,
      0,
      0,
      TAU,
    );
    glow.fill();

    glow.translate(base.x, base.y);
    glow.scale(scale * pose.facing, -scale);
    glow.translate(0, pose.stanceY);

    // Far leg / far arm dimmer.
    strokeCapsule(glow, pose.hipFarX, pose.hipFarY, pose.kneeFarX, pose.kneeFarY, 0.1 * build, far);
    strokeCapsule(glow, pose.kneeFarX, pose.kneeFarY, pose.footFarX, pose.footFarY, 0.085 * build, far);
    strokeCapsule(glow, pose.shoulderFarX, pose.shoulderFarY, pose.elbowFarX, pose.elbowFarY, 0.085 * build, far);
    strokeCapsule(glow, pose.elbowFarX, pose.elbowFarY, pose.handFarX, pose.handFarY, 0.075 * build, far);

    // Near leg.
    strokeCapsule(glow, pose.hipNearX, pose.hipNearY, pose.kneeNearX, pose.kneeNearY, 0.11 * build, near);
    strokeCapsule(glow, pose.kneeNearX, pose.kneeNearY, pose.footNearX, pose.footNearY, 0.09 * build, near);

    // Torso column + brighter inner core + shoulder bar.
    strokeCapsule(glow, pose.pelvisX, pose.pelvisY, pose.neckBaseX, pose.neckBaseY, 0.21 * build, torsoCol);
    strokeCapsule(
      glow,
      pose.pelvisX + 0.012,
      pose.pelvisY + 0.05,
      pose.neckBaseX + 0.006,
      pose.neckBaseY - 0.05,
      0.095 * build,
      warmWhite(0.3),
    );
    strokeCapsule(glow, pose.shoulderNearX, pose.shoulderNearY, pose.shoulderFarX, pose.shoulderFarY, 0.14 * build, torsoCol);

    // Neck + head with a brighter centre.
    strokeCapsule(glow, pose.neckBaseX, pose.neckBaseY, pose.headX, pose.headY, 0.085, torsoCol);
    fillDisc(glow, pose.headX, pose.headY, 0.09, hot);
    fillDisc(glow, pose.headX + 0.01, pose.headY + 0.012, 0.05, warmWhite(0.34));

    // Rifle: soft bloom stroke + brighter core stroke, stock → muzzle.
    strokeCapsule(glow, pose.stockX, pose.stockY, pose.muzzleX, pose.muzzleY, 0.1, warmWhite(0.28));
    strokeCapsule(glow, pose.stockX, pose.stockY, pose.muzzleX, pose.muzzleY, 0.07, near);

    // Near arm.
    strokeCapsule(glow, pose.shoulderNearX, pose.shoulderNearY, pose.elbowNearX, pose.elbowNearY, 0.09 * build, torsoCol);
    strokeCapsule(glow, pose.elbowNearX, pose.elbowNearY, pose.handNearX, pose.handNearY, 0.075 * build, torsoCol);

    // Muzzle flash discs (warm white; grow with fireFlash).
    const flash = pose.flash;
    if (flash > 0.002) {
      const ca = Math.cos(pose.rifleAngle);
      const sa = Math.sin(pose.rifleAngle);
      const fx = pose.muzzleX + ca * 0.03 * flash;
      const fy = pose.muzzleY + sa * 0.03 * flash;
      fillDisc(glow, fx, fy, 0.17 + 0.25 * flash, warmWhite(0.18 * flash));
      fillDisc(glow, fx, fy, 0.09 + 0.15 * flash, warmWhite(0.5 + 0.32 * flash));
    }
  } catch {
    // Never let the glow pass break the frame.
  } finally {
    glow.restore();
  }
}

/**
 * Draw one survivor defender at `anchor` (tile coords) aiming at `aimPoint`
 * (tile coords or null). `fireFlash` (0..1) drives recoil + muzzle flash.
 *
 * `cmd.actorScale` (optional, default 1) multiplies the effective tile pixel
 * size for the figure, shadow/halo, muzzle flash, and shoulder height used in
 * the aim elevation; the aim direction itself still comes from
 * project(anchor) / project(aimPoint). Non-finite or non-positive values fall
 * back to 1; positive values are clamped to 0.25..4.
 *
 * Safe against null glowCtx, NaN inputs, out-of-range slots and odd project
 * results; never throws. Preserves ctx / glowCtx state (balanced save/restore
 * per layer).
 */
export function drawDefenderFigure(
  cmd: CharacterDrawContext,
  slot: number,
  anchor: Vec2,
  aimPoint: Vec2 | null,
  fireFlash: number,
): void {
  if (!cmd || !cmd.ctx) return;
  try {
    if (!anchor || !Number.isFinite(anchor.x) || !Number.isFinite(anchor.y)) return;
    const project = cmd.project;
    if (typeof project !== 'function') return;

    const base = project(anchor.x, anchor.y, 0);
    if (!base || !Number.isFinite(base.x) || !Number.isFinite(base.y)) return;

    const rawTile: unknown = cmd.tilePx;
    const tilePx = typeof rawTile === 'number' && Number.isFinite(rawTile) && rawTile > 0 ? clamp(rawTile, 8, 512) : 64;
    // Optional actor scale: NaN / 0 / negative / missing → 1; positive → clamp 0.25..4.
    const rawActor: unknown = (cmd as { actorScale?: unknown }).actorScale;
    const actorScale =
      typeof rawActor === 'number' && Number.isFinite(rawActor) && rawActor > 0 ? clamp(rawActor, 0.25, 4) : 1;
    const effTilePx = tilePx * actorScale;

    const stance = getDefenderStance(slot);
    // Standing shoulder height above the anchor, in CSS px (scales with actorScale).
    const shoulderHeightPx = effTilePx * HEIGHT_FACTOR * 0.72;
    const aim = computeDefenderAim(anchor, aimPoint, project, base, shoulderHeightPx, -1);
    const time = Number.isFinite(cmd.time) ? cmd.time : 0;
    const reducedMotion = cmd.reducedMotion === true;
    const pose = buildPose(stance, aim, time, reducedMotion, fireFlash);

    try {
      drawDefenderMain(cmd.ctx, pose, base, effTilePx);
    } catch {
      // Ignore main-layer failure so the glow layer can still draw.
    }
    const glow = cmd.glowCtx;
    if (glow) {
      try {
        drawDefenderGlow(glow, pose, base, effTilePx);
      } catch {
        // Ignore glow-layer failure.
      }
    }
  } catch {
    // Never let one defender break the render loop.
  }
}
