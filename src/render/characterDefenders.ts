/**
 * Survivor defenders (잔열: AFTERHEAT) — procedural thermal-silhouette figures
 * that hold the base firing line.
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
 *   `cmd.tilePx * 0.95` CSS px tall.
 * - No filter / shadowBlur / gradients / Path2D / external assets. Every layer
 *   is wrapped in its own save()/restore(), so ctx/glowCtx state is preserved.
 */

import type { Vec2 } from '../game/types';
import type { CharacterDrawContext } from './characterTypes';
import {
  clamp,
  clamp01,
  drawGroundHalo,
  drawGroundShadow,
  drawMuzzleFlash,
  fillDisc,
  strokeCapsule,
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
  };
}

/* ------------------------------------------------------------------ */
/* Drawing                                                             */
/* ------------------------------------------------------------------ */

// Greyscale thermal palette: bright white silhouette + darker grey gear hints.
const C_BODY = '#f2f2f2';
const C_BRIGHT = '#ffffff';
const C_SECONDARY = '#d4d4d4';
const C_FAR = '#b6b6b6';
const C_FAR_DIM = '#9e9e9e';
const C_VEST = '#7f7f7f';
const C_DETAIL = '#8f8f8f';
const C_DARK = '#666666';

const TAU = Math.PI * 2;

function whiteA(a: number): string {
  const v = Math.round(clamp01(a) * 1000) / 1000;
  return `rgba(255,255,255,${v})`;
}

function drawDefenderMain(
  ctx: CanvasRenderingContext2D,
  pose: DefenderPose,
  base: { x: number; y: number },
  tilePx: number,
): void {
  const build = pose.build;
  const scale = (tilePx * HEIGHT_FACTOR) / NOMINAL_HEIGHT;
  ctx.save();
  try {
    // Ground contact: dark shadow + soft thermal halo in screen space.
    drawGroundShadow(ctx, base.x, base.y + tilePx * 0.02, tilePx * 0.23 * build, tilePx * 0.085, 0.9);
    drawGroundHalo(ctx, base.x, base.y - tilePx * 0.005, tilePx * 0.34, tilePx * 0.14, 0.75);

    ctx.translate(base.x, base.y);
    ctx.scale(scale * pose.facing, -scale);
    ctx.translate(0, pose.stanceY);

    // --- Far leg (front foot, dimmer for depth) ---
    strokeCapsule(ctx, pose.hipFarX, pose.hipFarY, pose.kneeFarX, pose.kneeFarY, 0.082 * build, C_FAR);
    strokeCapsule(ctx, pose.kneeFarX, pose.kneeFarY, pose.footFarX, pose.footFarY, 0.066 * build, C_FAR);
    fillDisc(ctx, pose.kneeFarX, pose.kneeFarY, 0.043 * build, C_FAR);
    strokeCapsule(
      ctx,
      pose.footFarX - 0.02,
      pose.footFarY,
      pose.footFarX + 0.075,
      pose.footFarY + 0.012,
      0.06,
      C_FAR_DIM,
    );

    // --- Near leg (rear foot, bright) ---
    strokeCapsule(ctx, pose.hipNearX, pose.hipNearY, pose.kneeNearX, pose.kneeNearY, 0.09 * build, C_BODY);
    strokeCapsule(ctx, pose.kneeNearX, pose.kneeNearY, pose.footNearX, pose.footNearY, 0.072 * build, C_BODY);
    fillDisc(ctx, pose.kneeNearX, pose.kneeNearY, 0.047 * build, C_BODY);
    strokeCapsule(
      ctx,
      pose.footNearX - 0.022,
      pose.footNearY,
      pose.footNearX + 0.082,
      pose.footNearY + 0.012,
      0.068,
      C_BRIGHT,
    );

    // --- Far arm (support arm, dimmer, behind the torso) ---
    strokeCapsule(ctx, pose.shoulderFarX, pose.shoulderFarY, pose.elbowFarX, pose.elbowFarY, 0.072 * build, C_FAR);
    strokeCapsule(ctx, pose.elbowFarX, pose.elbowFarY, pose.handFarX, pose.handFarY, 0.058 * build, C_FAR);
    fillDisc(ctx, pose.elbowFarX, pose.elbowFarY, 0.037 * build, C_FAR);

    // --- Torso ---
    fillDisc(ctx, pose.pelvisX, pose.pelvisY, 0.088 * build, C_BODY);
    // Main torso column (pelvis → neck base).
    strokeCapsule(
      ctx,
      pose.pelvisX,
      pose.pelvisY + 0.015,
      pose.neckBaseX,
      pose.neckBaseY - 0.012,
      0.175 * build,
      C_BODY,
    );
    // Shoulder mass for a broad, human upper-body silhouette.
    strokeCapsule(
      ctx,
      pose.shoulderNearX - 0.012,
      pose.shoulderNearY - 0.002,
      pose.shoulderFarX + 0.004,
      pose.shoulderFarY + 0.004,
      0.125 * build,
      C_BODY,
    );

    // Vest / plate carrier panel (grey, follows torso axis) + belt + pouches.
    const tx = pose.torsoX;
    const ty = pose.torsoY;
    const bx = ty;
    const by = -tx;
    const vest0X = pose.pelvisX + tx * (pose.torsoLen * 0.2);
    const vest0Y = pose.pelvisY + ty * (pose.torsoLen * 0.2);
    const vest1X = pose.pelvisX + tx * (pose.torsoLen * 0.82);
    const vest1Y = pose.pelvisY + ty * (pose.torsoLen * 0.82);
    strokeCapsule(ctx, vest0X, vest0Y, vest1X, vest1Y, 0.108 * build, C_VEST);
    // Plate highlight / chest lamp.
    fillDisc(
      ctx,
      pose.pelvisX + tx * (pose.torsoLen * 0.66) + bx * 0.012,
      pose.pelvisY + ty * (pose.torsoLen * 0.66) + by * 0.012,
      0.021 * build,
      C_BRIGHT,
    );
    // Belt across the waist.
    const beltX = pose.pelvisX + tx * (pose.torsoLen * 0.12);
    const beltY = pose.pelvisY + ty * (pose.torsoLen * 0.12);
    strokeCapsule(
      ctx,
      beltX - bx * 0.07 * build,
      beltY - by * 0.07 * build,
      beltX + bx * 0.07 * build,
      beltY + by * 0.07 * build,
      0.034,
      C_DARK,
    );
    // Belt pouches.
    fillDisc(ctx, beltX + bx * 0.045 * build, beltY + by * 0.045 * build, 0.025 * build, C_DETAIL);
    fillDisc(ctx, beltX - bx * 0.04 * build, beltY - by * 0.04 * build, 0.022 * build, C_DETAIL);

    // --- Neck + head ---
    strokeCapsule(
      ctx,
      pose.neckBaseX - 0.004,
      pose.neckBaseY - 0.012,
      pose.headX - 0.008,
      pose.headY - 0.022,
      0.06,
      C_SECONDARY,
    );
    fillDisc(ctx, pose.headX, pose.headY, pose.headR, C_BODY);
    // Forward jaw/face mass so the profile reads as a human head.
    fillDisc(ctx, pose.headX + 0.026, pose.headY - 0.02, pose.headR * 0.6, C_BODY);

    if (pose.headgear === 0) {
      // Helmet: dome + forward brim + chin strap + dark visor seam.
      fillDisc(ctx, pose.headX - 0.004, pose.headY + 0.016, 0.08, C_BRIGHT);
      strokeCapsule(ctx, pose.headX + 0.032, pose.headY + 0.014, pose.headX + 0.108, pose.headY + 0.004, 0.03, C_SECONDARY);
      strokeCapsule(ctx, pose.headX + 0.016, pose.headY + 0.002, pose.headX + 0.06, pose.headY - 0.004, 0.02, C_DETAIL);
      strokeCapsule(ctx, pose.headX - 0.036, pose.headY - 0.04, pose.headX - 0.01, pose.headY - 0.068, 0.022, C_DETAIL);
    } else if (pose.headgear === 1) {
      // Cap: flatter crown + bill.
      fillDisc(ctx, pose.headX - 0.006, pose.headY + 0.028, 0.068, C_BRIGHT);
      strokeCapsule(ctx, pose.headX + 0.03, pose.headY + 0.028, pose.headX + 0.122, pose.headY + 0.012, 0.028, C_BODY);
      fillDisc(ctx, pose.headX + 0.026, pose.headY + 0.028, 0.026, C_BRIGHT);
    } else {
      // Hood: thick cowl, dark opening ring, bright face inside.
      strokeCapsule(ctx, pose.neckBaseX - 0.03, pose.neckBaseY - 0.004, pose.headX - 0.038, pose.headY + 0.008, 0.09, C_SECONDARY);
      fillDisc(ctx, pose.headX - 0.012, pose.headY + 0.014, 0.098, C_BODY);
      fillDisc(ctx, pose.headX + 0.02, pose.headY - 0.002, 0.07, '#737373');
      fillDisc(ctx, pose.headX + 0.032, pose.headY - 0.008, 0.047, C_BRIGHT);
    }

    // --- Rifle (stock → receiver → handguard → barrel) ---
    const L = pose.rifleLen;
    const ca = Math.cos(pose.rifleAngle);
    const sa = Math.sin(pose.rifleAngle);
    const ux = -sa;
    const uy = ca;
    const sx = pose.stockX;
    const sy = pose.stockY;

    // Stock with a darker inlay so it reads as a stock, not a bar.
    const stX = sx + ca * (L * 0.26);
    const stY = sy + sa * (L * 0.26);
    strokeCapsule(ctx, sx, sy, stX, stY, 0.058, C_SECONDARY);
    strokeCapsule(
      ctx,
      sx + ca * (L * 0.07) - ux * 0.005,
      sy + sa * (L * 0.07) - uy * 0.005,
      sx + ca * (L * 0.18) - ux * 0.005,
      sy + sa * (L * 0.18) - uy * 0.005,
      0.022,
      C_DETAIL,
    );
    // Receiver (bright, slightly thicker).
    const rcX = sx + ca * (L * 0.52);
    const rcY = sy + sa * (L * 0.52);
    strokeCapsule(ctx, stX, stY, rcX, rcY, 0.07, C_BRIGHT);
    // Handguard.
    const hgX = sx + ca * (L * 0.76);
    const hgY = sy + sa * (L * 0.76);
    strokeCapsule(ctx, rcX, rcY, hgX, hgY, 0.052, C_BODY);
    // Barrel + muzzle nub.
    strokeCapsule(ctx, hgX, hgY, pose.muzzleX, pose.muzzleY, 0.028, C_BRIGHT);
    fillDisc(ctx, pose.muzzleX, pose.muzzleY, 0.022, C_BRIGHT);
    // Magazine (protrudes down from the receiver, slight forward cant).
    const mgX = sx + ca * (L * 0.4);
    const mgY = sy + sa * (L * 0.4);
    strokeCapsule(ctx, mgX, mgY, mgX + ca * 0.02 - ux * 0.095, mgY + sa * 0.02 - uy * 0.095, 0.044, C_DETAIL);
    // Pistol grip (down/back from receiver).
    const pgX = sx + ca * (L * 0.3);
    const pgY = sy + sa * (L * 0.3);
    strokeCapsule(ctx, pgX, pgY, pgX - ca * 0.012 - ux * 0.06, pgY - sa * 0.012 - uy * 0.06, 0.036, C_DARK);
    // Optic / sight rail above the receiver.
    strokeCapsule(
      ctx,
      sx + ca * (L * 0.33) + ux * 0.052,
      sy + sa * (L * 0.33) + uy * 0.052,
      sx + ca * (L * 0.45) + ux * 0.052,
      sy + sa * (L * 0.45) + uy * 0.052,
      0.028,
      C_DARK,
    );
    // Front sight post.
    fillDisc(ctx, sx + ca * (L * 0.72) + ux * 0.042, sy + sa * (L * 0.72) + uy * 0.042, 0.017, C_BRIGHT);

    // Support hand wraps the handguard (on top of the rifle).
    fillDisc(ctx, pose.handFarX, pose.handFarY, 0.034 * build, C_FAR);

    // --- Near arm (trigger arm) ---
    fillDisc(ctx, pose.shoulderNearX, pose.shoulderNearY, 0.048 * build, C_BODY);
    strokeCapsule(ctx, pose.shoulderNearX, pose.shoulderNearY, pose.elbowNearX, pose.elbowNearY, 0.078 * build, C_BODY);
    fillDisc(ctx, pose.elbowNearX, pose.elbowNearY, 0.04 * build, C_BODY);
    strokeCapsule(ctx, pose.elbowNearX, pose.elbowNearY, pose.handNearX, pose.handNearY, 0.062 * build, C_BODY);
    fillDisc(ctx, pose.handNearX, pose.handNearY, 0.037 * build, C_BRIGHT);

    // --- Muzzle flash (only while fireFlash > 0) ---
    const flash = pose.flash;
    if (flash > 0.002) {
      const fx = pose.muzzleX + ca * 0.02 * flash;
      const fy = pose.muzzleY + sa * 0.02 * flash;
      // Small soft halo around the muzzle (two faint stacked discs, no gradient).
      fillDisc(ctx, fx, fy, 0.078 + 0.125 * flash, whiteA(0.05 * flash));
      fillDisc(ctx, fx, fy, 0.046 + 0.075 * flash, whiteA(0.075 * flash));
      drawMuzzleFlash(ctx, fx, fy, pose.rifleAngle, 0.085 + 0.105 * flash, flash);
    }
  } catch {
    // A single malformed draw call must never break the frame.
  } finally {
    ctx.restore();
  }
}

function drawDefenderGlow(
  glow: CanvasRenderingContext2D,
  pose: DefenderPose,
  base: { x: number; y: number },
  tilePx: number,
): void {
  const build = pose.build;
  const scale = (tilePx * HEIGHT_FACTOR) / NOMINAL_HEIGHT;
  const far = 'rgba(255,255,255,0.52)';
  const mid = 'rgba(255,255,255,0.66)';
  const hot = 'rgba(255,255,255,0.82)';
  glow.save();
  try {
    // Soft bloom pad on the ground so the firing line lifts off dark terrain.
    glow.fillStyle = 'rgba(255,255,255,0.2)';
    glow.beginPath();
    glow.ellipse(base.x, base.y, tilePx * 0.36, tilePx * 0.15, 0, 0, TAU);
    glow.fill();

    glow.translate(base.x, base.y);
    glow.scale(scale * pose.facing, -scale);
    glow.translate(0, pose.stanceY);

    // Far leg / far arm are slightly dimmer.
    strokeCapsule(glow, pose.hipFarX, pose.hipFarY, pose.kneeFarX, pose.kneeFarY, 0.1 * build, far);
    strokeCapsule(glow, pose.kneeFarX, pose.kneeFarY, pose.footFarX, pose.footFarY, 0.085 * build, far);
    strokeCapsule(glow, pose.shoulderFarX, pose.shoulderFarY, pose.elbowFarX, pose.elbowFarY, 0.085 * build, far);
    strokeCapsule(glow, pose.elbowFarX, pose.elbowFarY, pose.handFarX, pose.handFarY, 0.075 * build, far);

    // Near leg.
    strokeCapsule(glow, pose.hipNearX, pose.hipNearY, pose.kneeNearX, pose.kneeNearY, 0.11 * build, mid);
    strokeCapsule(glow, pose.kneeNearX, pose.kneeNearY, pose.footNearX, pose.footNearY, 0.09 * build, mid);

    // Torso column + shoulder bar.
    strokeCapsule(glow, pose.pelvisX, pose.pelvisY, pose.neckBaseX, pose.neckBaseY, 0.21 * build, mid);
    strokeCapsule(glow, pose.shoulderNearX, pose.shoulderNearY, pose.shoulderFarX, pose.shoulderFarY, 0.14 * build, mid);
    // Neck + head.
    strokeCapsule(glow, pose.neckBaseX, pose.neckBaseY, pose.headX, pose.headY, 0.085, mid);
    fillDisc(glow, pose.headX, pose.headY, 0.088, hot);
    // Rifle as one stroke stock → muzzle.
    strokeCapsule(glow, pose.stockX, pose.stockY, pose.muzzleX, pose.muzzleY, 0.075, mid);
    // Near arm.
    strokeCapsule(glow, pose.shoulderNearX, pose.shoulderNearY, pose.elbowNearX, pose.elbowNearY, 0.09 * build, mid);
    strokeCapsule(glow, pose.elbowNearX, pose.elbowNearY, pose.handNearX, pose.handNearY, 0.075 * build, mid);

    // Muzzle flash disc (no dark details on the glow layer).
    const flash = pose.flash;
    if (flash > 0.002) {
      const ca = Math.cos(pose.rifleAngle);
      const sa = Math.sin(pose.rifleAngle);
      const fx = pose.muzzleX + ca * 0.03 * flash;
      const fy = pose.muzzleY + sa * 0.03 * flash;
      fillDisc(glow, fx, fy, 0.09 + 0.15 * flash, whiteA(0.55 + 0.35 * flash));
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

    const tilePx = Number.isFinite(cmd.tilePx) && cmd.tilePx > 0 ? clamp(cmd.tilePx, 8, 512) : 64;
    const stance = getDefenderStance(slot);
    // Standing shoulder height above the anchor, in CSS px.
    const shoulderHeightPx = tilePx * HEIGHT_FACTOR * 0.72;
    const aim = computeDefenderAim(anchor, aimPoint, project, base, shoulderHeightPx, -1);
    const time = Number.isFinite(cmd.time) ? cmd.time : 0;
    const reducedMotion = cmd.reducedMotion === true;
    const pose = buildPose(stance, aim, time, reducedMotion, fireFlash);

    try {
      drawDefenderMain(cmd.ctx, pose, base, tilePx);
    } catch {
      // Ignore main-layer failure so the glow layer can still draw.
    }
    const glow = cmd.glowCtx;
    if (glow) {
      try {
        drawDefenderGlow(glow, pose, base, tilePx);
      } catch {
        // Ignore glow-layer failure.
      }
    }
  } catch {
    // Never let one defender break the render loop.
  }
}
