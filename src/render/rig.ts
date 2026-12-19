/**
 * 잔열: AFTERHEAT — procedural infected rig, pose solver, spring & animator.
 *
 * Pure math module (no DOM). World/character renderers consume:
 *  - decideRigPlan()      : limb/state -> locomotion family + action + attack style
 *  - getRigProportions()  : per-type grotesque silhouette proportions
 *  - getFigureHeight*()   : per-type visual height in tiles / pixels
 *  - pose helpers         : createNeutralPose / copyPose / blendPose
 *  - solveRig()           : pose + proportions -> 12-joint local skeleton (y-up)
 *  - Spring               : stable semi-implicit spring
 *  - hashSeed/getEnemySeed: deterministic per-individual variation
 *  - RigAnimator          : target pose synthesis + spring smoothing + skeleton
 *
 * No Math.random anywhere: motion is deterministic from (seed, plan, time).
 */

import { ENEMIES, ENEMY_TYPES } from '../game/config';
import type { EnemyType, EnemyVariant, LimbSet, Vec2 } from '../game/types';
import {
  RIG_JOINT_COUNT,
  RIG_POSE_KEYS,
  type AttackStyle,
  type Locomotion,
  type PoseAction,
  type RigAnimInput,
  type RigEnemyInput,
  type RigPlan,
  type RigPose,
  type RigPoseKey,
  type RigProportions,
  type SideMode,
  type SolvedRig,
} from './rigTypes';

const PI = Math.PI;
const HALF_PI = Math.PI / 2;
const TAU = Math.PI * 2;
const DOWN = -HALF_PI;

/* ------------------------------------------------------------------ */
/* Small numeric helpers                                               */
/* ------------------------------------------------------------------ */

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function clampFinite(v: number, lo: number, hi: number, fallback: number): number {
  if (!Number.isFinite(v)) return fallback;
  return v < lo ? lo : v > hi ? hi : v;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/** Smoothstep on [0,1]. */
function smooth01(x: number): number {
  const t = clamp(x, 0, 1);
  return t * t * (3 - 2 * t);
}

function isEnemyType(v: unknown): v is EnemyType {
  return v === 'walker' || v === 'runner' || v === 'brute' || v === 'screamer' || v === 'colossus';
}

/* ------------------------------------------------------------------ */
/* 1. Rig plan decision (pure)                                         */
/* ------------------------------------------------------------------ */

export function decideRigPlan(enemy: RigEnemyInput, screamActive = false): RigPlan {
  const src: Partial<RigEnemyInput> = (enemy as Partial<RigEnemyInput> | null | undefined) ?? {};
  const type: EnemyType = isEnemyType(src.type) ? src.type : 'walker';

  // Missing/null limbs default to "all present"; a partial object counts only explicit booleans.
  const limbs = src.limbs as Partial<LimbSet> | null | undefined;
  const hasLeftArm = limbs == null ? true : limbs.leftArm === true;
  const hasRightArm = limbs == null ? true : limbs.rightArm === true;
  const hasLeftLeg = limbs == null ? true : limbs.leftLeg === true;
  const hasRightLeg = limbs == null ? true : limbs.rightLeg === true;

  const armCount = (hasLeftArm ? 1 : 0) + (hasRightArm ? 1 : 0);
  const legCount = (hasLeftLeg ? 1 : 0) + (hasRightLeg ? 1 : 0);
  const armMode: SideMode = hasLeftArm ? (hasRightArm ? 'both' : 'left') : hasRightArm ? 'right' : 'none';
  const legMode: SideMode = hasLeftLeg ? (hasRightLeg ? 'both' : 'left') : hasRightLeg ? 'right' : 'none';

  const rawPhase = Number(src.bossPhase);
  const bossPhase: 1 | 2 | 3 = rawPhase >= 3 ? 3 : rawPhase >= 2 ? 2 : 1;
  const enraged = src.enraged === true;

  // Locomotion family: limb count first, then type/enrage/boss phase.
  let locomotion: Locomotion;
  if (legCount === 0) {
    locomotion = 'crawl';
  } else if (legCount === 1) {
    locomotion = 'drag';
  } else if (
    armCount >= 1 &&
    (type === 'runner' || (type === 'colossus' && bossPhase >= 2) || (enraged && type !== 'colossus'))
  ) {
    locomotion = 'quad';
  } else {
    locomotion = 'biped';
  }

  const quad = locomotion === 'quad';
  const crawling = locomotion === 'crawl';
  const writhe = crawling && armCount === 0;
  const oneLegged = locomotion === 'drag';
  const armless = armCount === 0;

  // Action precedence: stunned > scream > attack > move.
  const stunTimer = Number(src.stunTimer);
  const stunned = (Number.isFinite(stunTimer) && stunTimer > 0) || src.moveState === 'stunned';
  const attacking =
    (src.attackBarricadeId !== null && src.attackBarricadeId !== undefined) || src.moveState === 'attacking';
  let action: PoseAction;
  if (stunned) action = 'stunned';
  else if (screamActive === true) action = 'scream';
  else if (attacking) action = 'attack';
  else action = 'move';

  let attackStyle: AttackStyle;
  switch (type) {
    case 'runner':
      attackStyle = 'bite';
      break;
    case 'brute':
      attackStyle = armCount >= 1 ? 'elbow' : 'bite';
      break;
    case 'screamer':
      attackStyle = 'jaw';
      break;
    case 'colossus':
      attackStyle = 'slam';
      break;
    case 'walker':
    default:
      attackStyle = armCount >= 1 ? 'forehead' : 'bite';
      break;
  }

  let intensity = 0.86;
  if (writhe) intensity -= 0.08;
  else if (crawling) intensity -= 0.03;
  else if (oneLegged) intensity -= 0.04;
  if (enraged) intensity += 0.2;
  if (type === 'colossus') intensity += 0.07 * (bossPhase - 1);
  if (type === 'runner') intensity += 0.04;
  if (type === 'brute') intensity += 0.03;
  if (action === 'attack') intensity += 0.05;
  else if (action === 'scream') intensity += 0.1;
  else if (action === 'stunned') intensity -= 0.14;
  intensity = Math.round(clamp(intensity, 0.75, 1.35) * 1000) / 1000;

  return {
    locomotion,
    action,
    quad,
    crawling,
    writhe,
    oneLegged,
    armless,
    legMode,
    armMode,
    hasLeftArm,
    hasRightArm,
    hasLeftLeg,
    hasRightLeg,
    armCount,
    legCount,
    attackStyle,
    exposedCore: bossPhase >= 2,
    enraged,
    bossPhase,
    screaming: action === 'scream',
    intensity,
  };
}

/* ------------------------------------------------------------------ */
/* 2. Proportions & figure height                                      */
/* ------------------------------------------------------------------ */

// Human-proportioned infected: thicker torsos/limbs, small heads, limbs near
// human ratios (forearm <= 1.25x upper arm) so quadruped poses read as people
// on all fours, not insects.
const RIG_PROPORTIONS_TABLE: Record<EnemyType, RigProportions> = {
  // Gaunt hunched human: dislocated drooping left shoulder, small sunken head.
  walker: {
    torsoLength: 0.3,
    neckLength: 0.09,
    headSize: 0.125,
    shoulderWidth: 0.068,
    hipWidth: 0.13,
    upperArmL: 0.2,
    foreArmL: 0.185,
    upperArmR: 0.21,
    foreArmR: 0.195,
    thighL: 0.215,
    shinL: 0.21,
    thighR: 0.215,
    shinR: 0.21,
    armWidthL: 0.072,
    armWidthR: 0.076,
    legWidthL: 0.092,
    legWidthR: 0.092,
    torsoWidth: 0.25,
    headWidth: 0.1,
    pelvisY: 0.42,
    shoulderLiftL: -0.08,
    shoulderLiftR: 0.012,
    nominalHeight: 0.42 + 0.3 + 0.09 + 0.125,
  },
  // Small wiry human: short torso, long human-ish arms (hands hang just below the
  // knees), thick forearms, narrow head.
  runner: {
    torsoLength: 0.26,
    neckLength: 0.08,
    headSize: 0.1,
    shoulderWidth: 0.058,
    hipWidth: 0.115,
    upperArmL: 0.225,
    foreArmL: 0.26,
    upperArmR: 0.225,
    foreArmR: 0.26,
    thighL: 0.215,
    shinL: 0.22,
    thighR: 0.215,
    shinR: 0.22,
    armWidthL: 0.075,
    armWidthR: 0.075,
    legWidthL: 0.085,
    legWidthR: 0.085,
    torsoWidth: 0.21,
    headWidth: 0.085,
    pelvisY: 0.41,
    shoulderLiftL: 0.008,
    shoulderLiftR: -0.006,
    nominalHeight: 0.41 + 0.26 + 0.08 + 0.1,
  },
  // Asymmetric hulk: swollen right arm & shoulder, huge chest, heavy thick legs, tiny head.
  brute: {
    torsoLength: 0.46,
    neckLength: 0.07,
    headSize: 0.125,
    shoulderWidth: 0.095,
    hipWidth: 0.165,
    upperArmL: 0.215,
    foreArmL: 0.2,
    upperArmR: 0.36,
    foreArmR: 0.34,
    thighL: 0.27,
    shinL: 0.25,
    thighR: 0.28,
    shinR: 0.26,
    armWidthL: 0.08,
    armWidthR: 0.14,
    legWidthL: 0.12,
    legWidthR: 0.135,
    torsoWidth: 0.42,
    headWidth: 0.105,
    pelvisY: 0.54,
    shoulderLiftL: -0.025,
    shoulderLiftR: 0.065,
    nominalHeight: 0.54 + 0.46 + 0.07 + 0.125,
  },
  // Long thin neck, narrow torso, jaw-heavy head (largest non-boss head), fleshy arms.
  screamer: {
    torsoLength: 0.27,
    neckLength: 0.23,
    headSize: 0.15,
    shoulderWidth: 0.064,
    hipWidth: 0.115,
    upperArmL: 0.195,
    foreArmL: 0.19,
    upperArmR: 0.195,
    foreArmR: 0.19,
    thighL: 0.21,
    shinL: 0.21,
    thighR: 0.21,
    shinR: 0.21,
    armWidthL: 0.062,
    armWidthR: 0.062,
    legWidthL: 0.075,
    legWidthR: 0.075,
    torsoWidth: 0.18,
    headWidth: 0.135,
    pelvisY: 0.42,
    shoulderLiftL: 0.022,
    shoulderLiftR: 0.028,
    nominalHeight: 0.42 + 0.27 + 0.23 + 0.15,
  },
  // Fused colossus: massive layered torso/arms/legs, still a comparatively small head.
  colossus: {
    torsoLength: 0.58,
    neckLength: 0.135,
    headSize: 0.16,
    shoulderWidth: 0.105,
    hipWidth: 0.21,
    upperArmL: 0.35,
    foreArmL: 0.35,
    upperArmR: 0.37,
    foreArmR: 0.36,
    thighL: 0.34,
    shinL: 0.31,
    thighR: 0.34,
    shinR: 0.31,
    armWidthL: 0.16,
    armWidthR: 0.175,
    legWidthL: 0.185,
    legWidthR: 0.195,
    torsoWidth: 0.62,
    headWidth: 0.14,
    pelvisY: 0.64,
    shoulderLiftL: 0.03,
    shoulderLiftR: 0.04,
    nominalHeight: 0.64 + 0.58 + 0.135 + 0.16,
  },
};

export function getRigProportions(type: EnemyType): RigProportions {
  const key: EnemyType = isEnemyType(type) ? type : 'walker';
  return { ...RIG_PROPORTIONS_TABLE[key] };
}

/** Visual figure height in tiles per unit of body radius. */
const FIGURE_HEIGHT_FACTOR: Record<EnemyType, number> = {
  walker: 5.25, // 0.24 radius -> ~1.26 tiles
  runner: 5.5, // 0.20 radius -> ~1.10 tiles
  brute: 4.55, // 0.36 radius -> ~1.64 tiles
  screamer: 5.25, // 0.24 radius -> ~1.26 tiles
  colossus: 3.72, // 0.62 radius -> ~2.31 tiles
};

/** Type-scaled standing visual height in tiles. Robust to odd/missing radius. */
export function getFigureHeightTiles(type: EnemyType, radius: number): number {
  const key: EnemyType = isEnemyType(type) ? type : 'walker';
  const def = ENEMIES[key];
  const fallbackRadius = def && Number.isFinite(def.radius) && def.radius > 0 ? def.radius : 0.24;
  const r = typeof radius === 'number' && Number.isFinite(radius) && radius > 0 ? radius : fallbackRadius;
  const clamped = clamp(r, 0.06, 3);
  return clamp(clamped * FIGURE_HEIGHT_FACTOR[key], 0.3, 10);
}

/** Type-scaled standing visual height in CSS pixels. */
export function getFigureHeightPx(type: EnemyType, radius: number, tilePx: number): number {
  const tile = Number.isFinite(tilePx) && tilePx > 0 ? tilePx : 0;
  return getFigureHeightTiles(type, radius) * tile;
}

/* ------------------------------------------------------------------ */
/* 3. Pose helpers                                                     */
/* ------------------------------------------------------------------ */

export function createNeutralPose(out?: RigPose): RigPose {
  const p: RigPose = out ?? ({} as RigPose);
  p.rootX = 0;
  p.rootY = 0.45;
  p.torso = 0;
  p.neck = 0;
  p.headTilt = 0;
  p.jaw = 0.08;
  p.upperArmL = DOWN;
  p.foreArmL = DOWN;
  p.upperArmR = DOWN;
  p.foreArmR = DOWN;
  p.thighL = DOWN;
  p.shinL = DOWN;
  p.thighR = DOWN;
  p.shinR = DOWN;
  p.shrugL = 0;
  p.shrugR = 0;
  return p;
}

export function copyPose(out: RigPose, src: RigPose): RigPose {
  for (let i = 0; i < RIG_POSE_KEYS.length; i++) {
    const k = RIG_POSE_KEYS[i];
    out[k] = src[k];
  }
  return out;
}

export function blendPose(out: RigPose, a: RigPose, b: RigPose, t: number): RigPose {
  const k = clampFinite(t, 0, 1, 0);
  for (let i = 0; i < RIG_POSE_KEYS.length; i++) {
    const key = RIG_POSE_KEYS[i];
    out[key] = a[key] + (b[key] - a[key]) * k;
  }
  return out;
}

function clampPoseInPlace(p: RigPose, proportions: RigProportions): void {
  p.rootX = clampFinite(p.rootX, -0.45, 0.45, 0);
  p.rootY = clampFinite(p.rootY, 0.08, proportions.pelvisY + 0.4, proportions.pelvisY);
  // Torso may pitch steeply forward/down (torsoAngle negative) for human all-fours poses.
  p.torso = clampFinite(p.torso, -0.85, 2.3, 0);
  p.neck = clampFinite(p.neck, -1.5, 1.65, 0);
  p.headTilt = clampFinite(p.headTilt, -0.9, 1.1, 0);
  p.jaw = clampFinite(p.jaw, 0, 1, 0);
  p.upperArmL = clampFinite(p.upperArmL, -4.6, 4.6, DOWN);
  p.foreArmL = clampFinite(p.foreArmL, -4.6, 4.6, DOWN);
  p.upperArmR = clampFinite(p.upperArmR, -4.6, 4.6, DOWN);
  p.foreArmR = clampFinite(p.foreArmR, -4.6, 4.6, DOWN);
  p.thighL = clampFinite(p.thighL, -4.6, 4.6, DOWN);
  p.shinL = clampFinite(p.shinL, -4.6, 4.6, DOWN);
  p.thighR = clampFinite(p.thighR, -4.6, 4.6, DOWN);
  p.shinR = clampFinite(p.shinR, -4.6, 4.6, DOWN);
  p.shrugL = clampFinite(p.shrugL, -0.2, 0.2, 0);
  p.shrugR = clampFinite(p.shrugR, -0.2, 0.2, 0);
}

/* ------------------------------------------------------------------ */
/* 4. Rig solver                                                       */
/* ------------------------------------------------------------------ */

function makeEmptyVec(): Vec2 {
  return { x: 0, y: 0 };
}

function createSolvedRig(): SolvedRig {
  const joints: Vec2[] = new Array(RIG_JOINT_COUNT);
  for (let i = 0; i < RIG_JOINT_COUNT; i++) joints[i] = makeEmptyVec();
  return {
    joints,
    pelvis: joints[0],
    spine: joints[1],
    head: joints[2],
    jaw: joints[3],
    shoulderL: joints[4],
    elbowL: joints[5],
    shoulderR: joints[6],
    elbowR: joints[7],
    hipL: joints[8],
    kneeL: joints[9],
    hipR: joints[10],
    kneeR: joints[11],
    handL: makeEmptyVec(),
    handR: makeEmptyVec(),
    footL: makeEmptyVec(),
    footR: makeEmptyVec(),
    core: makeEmptyVec(),
    headCenter: makeEmptyVec(),
    torsoAngle: 0,
    headAngle: 0,
  };
}

function ensureSolvedRig(out: SolvedRig): void {
  if (!Array.isArray(out.joints) || out.joints.length < RIG_JOINT_COUNT) {
    const joints: Vec2[] = new Array(RIG_JOINT_COUNT);
    for (let i = 0; i < RIG_JOINT_COUNT; i++) {
      const existing = Array.isArray(out.joints) ? out.joints[i] : undefined;
      joints[i] = existing && typeof existing.x === 'number' && typeof existing.y === 'number' ? existing : makeEmptyVec();
    }
    out.joints = joints;
  }
  for (let i = 0; i < RIG_JOINT_COUNT; i++) {
    const j = out.joints[i];
    if (!j || typeof j.x !== 'number' || typeof j.y !== 'number') out.joints[i] = makeEmptyVec();
  }
  const j = out.joints;
  out.pelvis = j[0];
  out.spine = j[1];
  out.head = j[2];
  out.jaw = j[3];
  out.shoulderL = j[4];
  out.elbowL = j[5];
  out.shoulderR = j[6];
  out.elbowR = j[7];
  out.hipL = j[8];
  out.kneeL = j[9];
  out.hipR = j[10];
  out.kneeR = j[11];
  if (!out.handL) out.handL = makeEmptyVec();
  if (!out.handR) out.handR = makeEmptyVec();
  if (!out.footL) out.footL = makeEmptyVec();
  if (!out.footR) out.footR = makeEmptyVec();
  if (!out.core) out.core = makeEmptyVec();
  if (!out.headCenter) out.headCenter = makeEmptyVec();
}

/**
 * Solve local body-unit skeleton (y-up, facing +x; renderer applies facing/scale).
 * Joint order in `out.joints`: pelvis, spine, head, jaw, shoulderL, elbowL,
 * shoulderR, elbowR, hipL, kneeL, hipR, kneeR.
 */
export function solveRig(proportions: RigProportions, pose: RigPose, out?: SolvedRig): SolvedRig {
  const rig: SolvedRig = out ?? createSolvedRig();
  if (out) ensureSolvedRig(out);
  const j = rig.joints;
  const P = proportions;

  // Pelvis & torso axis.
  const pelvis = j[0];
  pelvis.x = pose.rootX;
  pelvis.y = pose.rootY;
  const torsoAngle = HALF_PI - pose.torso;
  rig.torsoAngle = torsoAngle;
  const tcos = Math.cos(torsoAngle);
  const tsin = Math.sin(torsoAngle);
  // Perpendicular "forward" of the torso axis (points toward +x when upright).
  const perpX = tsin;
  const perpY = -tcos;

  // Spine.
  const spine = j[1];
  spine.x = pelvis.x + P.torsoLength * tcos;
  spine.y = pelvis.y + P.torsoLength * tsin;

  // Neck & head base.
  const neckAngle = torsoAngle - pose.neck;
  const ncos = Math.cos(neckAngle);
  const nsin = Math.sin(neckAngle);
  const head = j[2];
  head.x = spine.x + P.neckLength * ncos;
  head.y = spine.y + P.neckLength * nsin;

  // Skull centre & jaw.
  const headAngle = neckAngle - pose.headTilt;
  rig.headAngle = headAngle;
  const hcos = Math.cos(headAngle);
  const hsin = Math.sin(headAngle);
  const headCenter = rig.headCenter;
  headCenter.x = head.x + 0.5 * P.headSize * hcos;
  headCenter.y = head.y + 0.5 * P.headSize * hsin;
  // forward(a) = dir(a - PI/2); up(a) = dir(a).
  const fwdX = Math.cos(headAngle - HALF_PI);
  const fwdY = Math.sin(headAngle - HALF_PI);
  const jawAmt = Math.max(0, pose.jaw);
  const jawDrop = 0.18 + 0.55 * jawAmt;
  const jaw = j[3];
  jaw.x = headCenter.x + P.headSize * (0.42 * fwdX - jawDrop * hcos);
  jaw.y = headCenter.y + P.headSize * (0.42 * fwdY - jawDrop * hsin);

  // Shoulders: offset perpendicular to torso, lifted along torso axis.
  const shoulderL = j[4];
  const liftL = P.shoulderLiftL + pose.shrugL;
  shoulderL.x = spine.x - P.shoulderWidth * perpX + liftL * tcos;
  shoulderL.y = spine.y - P.shoulderWidth * perpY + liftL * tsin;
  const shoulderR = j[6];
  const liftR = P.shoulderLiftR + pose.shrugR;
  shoulderR.x = spine.x + P.shoulderWidth * perpX + liftR * tcos;
  shoulderR.y = spine.y + P.shoulderWidth * perpY + liftR * tsin;

  // Arms (absolute angles).
  const elbowL = j[5];
  const ual = Math.cos(pose.upperArmL);
  const sal = Math.sin(pose.upperArmL);
  elbowL.x = shoulderL.x + P.upperArmL * ual;
  elbowL.y = shoulderL.y + P.upperArmL * sal;
  const handL = rig.handL;
  handL.x = elbowL.x + P.foreArmL * Math.cos(pose.foreArmL);
  handL.y = elbowL.y + P.foreArmL * Math.sin(pose.foreArmL);

  const elbowR = j[7];
  elbowR.x = shoulderR.x + P.upperArmR * Math.cos(pose.upperArmR);
  elbowR.y = shoulderR.y + P.upperArmR * Math.sin(pose.upperArmR);
  const handR = rig.handR;
  handR.x = elbowR.x + P.foreArmR * Math.cos(pose.foreArmR);
  handR.y = elbowR.y + P.foreArmR * Math.sin(pose.foreArmR);

  // Hips offset horizontally from pelvis.
  const hipL = j[8];
  hipL.x = pelvis.x - P.hipWidth * 0.5;
  hipL.y = pelvis.y;
  const hipR = j[10];
  hipR.x = pelvis.x + P.hipWidth * 0.5;
  hipR.y = pelvis.y;

  // Legs (absolute angles).
  const kneeL = j[9];
  kneeL.x = hipL.x + P.thighL * Math.cos(pose.thighL);
  kneeL.y = hipL.y + P.thighL * Math.sin(pose.thighL);
  const footL = rig.footL;
  footL.x = kneeL.x + P.shinL * Math.cos(pose.shinL);
  footL.y = kneeL.y + P.shinL * Math.sin(pose.shinL);

  const kneeR = j[11];
  kneeR.x = hipR.x + P.thighR * Math.cos(pose.thighR);
  kneeR.y = hipR.y + P.thighR * Math.sin(pose.thighR);
  const footR = rig.footR;
  footR.x = kneeR.x + P.shinR * Math.cos(pose.shinR);
  footR.y = kneeR.y + P.shinR * Math.sin(pose.shinR);

  // Thermal core between pelvis and spine (~0.62).
  const core = rig.core;
  core.x = pelvis.x + 0.62 * (spine.x - pelvis.x);
  core.y = pelvis.y + 0.62 * (spine.y - pelvis.y);

  return rig;
}

/* ------------------------------------------------------------------ */
/* 5. Spring                                                           */
/* ------------------------------------------------------------------ */

/** Stable semi-implicit spring with clamped/substepped dt. Never returns NaN. */
export class Spring {
  value: number;
  velocity: number;

  constructor(value = 0) {
    this.value = Number.isFinite(value) ? value : 0;
    this.velocity = 0;
  }

  update(target: number, dt: number, stiffness = 120, damping = 16): number {
    const tgt = Number.isFinite(target) ? target : this.value;
    if (!Number.isFinite(this.value)) {
      this.value = tgt;
      this.velocity = 0;
    }
    if (!Number.isFinite(this.velocity)) this.velocity = 0;
    if (!Number.isFinite(dt) || dt <= 0) return this.value;

    const k = clampFinite(stiffness, 0, 5000, 120);
    const c = clampFinite(damping, 0, 500, 16);
    const span = Math.min(dt, 0.25);
    const steps = Math.min(60, Math.max(1, Math.ceil(span * 240)));
    const h = span / steps;
    for (let i = 0; i < steps; i++) {
      const accel = -k * (this.value - tgt) - c * this.velocity;
      this.velocity += accel * h;
      this.value += this.velocity * h;
    }
    if (!Number.isFinite(this.value) || !Number.isFinite(this.velocity)) {
      this.value = tgt;
      this.velocity = 0;
    }
    return this.value;
  }
}

/* ------------------------------------------------------------------ */
/* 6. Deterministic seeds                                              */
/* ------------------------------------------------------------------ */

/** Deterministic hash of an id -> [0, 1). */
export function hashSeed(id: number): number {
  let h = (Math.floor(Number.isFinite(id) ? id : 0) | 0) ^ 0x9e3779b9;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/** Deterministic per-individual seed in [0, 1), salted by enemy type when provided. */
export function getEnemySeed(id: number, type?: EnemyType): number {
  const base = Math.floor(Number.isFinite(id) ? id : 0) | 0;
  if (type === undefined) return hashSeed(base);
  const idx = ENEMY_TYPES.indexOf(type);
  const salt = (idx >= 0 ? idx + 1 : 7) * 0x27d4eb2d;
  return hashSeed((base ^ salt) + 0x165667b1);
}

/* ------------------------------------------------------------------ */
/* 7. Rig animator                                                     */
/* ------------------------------------------------------------------ */

const KEY_INDEX = {} as Record<RigPoseKey, number>;
for (let i = 0; i < RIG_POSE_KEYS.length; i++) KEY_INDEX[RIG_POSE_KEYS[i]] = i;

/** Spring stiffness / damping per pose channel (indexed by RIG_POSE_KEYS). */
const SPRING_K: readonly number[] = RIG_POSE_KEYS.map((k) => {
  switch (k) {
    case 'rootX':
      return 210;
    case 'rootY':
      return 190;
    case 'torso':
      return 165;
    case 'neck':
      return 150;
    case 'headTilt':
      return 160;
    case 'jaw':
      return 240;
    case 'upperArmL':
    case 'upperArmR':
      return 155;
    case 'foreArmL':
    case 'foreArmR':
      return 150;
    case 'thighL':
    case 'thighR':
      return 160;
    case 'shinL':
    case 'shinR':
      return 150;
    default:
      return 180;
  }
});
const SPRING_C: readonly number[] = RIG_POSE_KEYS.map((k) => {
  switch (k) {
    case 'rootX':
      return 24;
    case 'rootY':
      return 23;
    case 'torso':
      return 19;
    case 'neck':
      return 17;
    case 'headTilt':
      return 17;
    case 'jaw':
      return 22;
    case 'shrugL':
    case 'shrugR':
      return 18;
    default:
      return 18;
  }
});

const BIPED_CADENCE: Record<EnemyType, number> = {
  walker: 5.1,
  runner: 10.2,
  brute: 3.3,
  screamer: 4.5,
  colossus: 2.3,
};
const QUAD_CADENCE: Record<EnemyType, number> = {
  walker: 10.2,
  runner: 13.0,
  brute: 6.6,
  screamer: 10.0,
  colossus: 4.3,
};
const DRAG_CADENCE: Record<EnemyType, number> = {
  walker: 5.6,
  runner: 7.8,
  brute: 4.0,
  screamer: 5.2,
  colossus: 2.9,
};
const CRAWL_CADENCE: Record<EnemyType, number> = {
  walker: 3.6,
  runner: 5.6,
  brute: 2.7,
  screamer: 3.3,
  colossus: 2.1,
};

function makeDefaultPlan(type: EnemyType): RigPlan {
  const limbs: LimbSet = { leftArm: true, rightArm: true, leftLeg: true, rightLeg: true };
  return decideRigPlan({
    id: 0,
    type,
    variant: 'normal',
    limbs,
    limbIntegrity: { leftArm: 1, rightArm: 1, leftLeg: 1, rightLeg: 1 },
    moveState: 'moving',
    attackBarricadeId: null,
    stunTimer: 0,
    enraged: false,
    bossPhase: 1,
    hitFlash: 0,
    burning: false,
    hp: 1,
    maxHp: 1,
    x: 0,
    y: 0,
  });
}

export class RigAnimator {
  readonly seed: number;
  readonly phase: number;
  readonly type: EnemyType;
  readonly variant: EnemyVariant;
  readonly proportions: RigProportions;
  readonly pose: RigPose;
  readonly skeleton: SolvedRig;

  plan: RigPlan;
  facing = 1;
  attackCycle = 0;
  hitJolt = 0;
  scream = 0;

  /** 0..1 remaining scream-pose hold seconds triggered by triggerScream(). */
  private screamTimer = 0;
  private clock = 0;
  private gaitClock: number;
  private initialized = false;

  private readonly kind: EnemyType;
  private readonly attackPeriod: number;
  private readonly ph1: number;
  private readonly ph2: number;
  private readonly ph3: number;
  private readonly bias: number;

  // Seeded per-individual style traits (deterministic from `seed`; no runtime randomness).
  private readonly tStride: number; // stride extent ×[0.86, 1.14]
  private readonly tCadence: number; // gait cadence ×[0.92, 1.08]
  private readonly tHunch: number; // torso hunch ×[0.8, 1.25]
  private readonly tNeck: number; // neck/head swing ×[0.75, 1.25]
  private readonly tNeckBias: number; // static crooked neck/head offset
  private readonly tLimp: number; // limp / body-bob severity ×[0.75, 1.25]
  private readonly tArmSwing: number; // biped arm swing ×[0.8, 1.2]
  private readonly tShrug: number; // shoulder shrug amplitude ×[0.75, 1.25]
  private readonly tFootPhase: number; // phase lag of foot targets vs body bob
  private readonly tSway: number; // body sway ×[0.8, 1.2]
  private readonly tQuadPhase: number; // quad/crawl gait phase offset
  private readonly tQuadAmp: number; // quad/crawl stride & reach ×[0.85, 1.15]
  private readonly tHipY: number; // individual hip height offset ±0.018
  private readonly tReachPref: number; // 0..1 forward arm-reach preference (quad/crawl)
  private readonly tHeadLift: number; // -1..1 head lift/drop bias
  private readonly tRoll: number; // -1..1 body roll/sway bias
  private readonly tWrithe: number; // 0..1 writhe squirm variation
  /** Seeded "reaching for prey" trait: 0 = none, +1 = right arm reach, -1 = left arm reach. */
  private readonly reachSide: number;
  private reachOK = false;

  private readonly targetPose: RigPose = createNeutralPose();
  private readonly auxPose: RigPose = createNeutralPose();
  private readonly springs: Spring[] = [];

  // Sanitized per-update plan state.
  private modeLoco: Locomotion = 'biped';
  private modeWrithe = false;
  private action: PoseAction = 'move';
  private armL = true;
  private armR = true;
  private legL = true;
  private legR = true;
  private armN = 2;
  private legN = 2;
  private inten = 1;
  private bossPhase: 1 | 2 | 3 = 1;
  private enraged = false;
  private reducedMotion = false;

  constructor(id: number, type: EnemyType, variant: EnemyVariant) {
    this.kind = isEnemyType(type) ? type : 'walker';
    this.type = type;
    this.variant = variant;
    this.seed = getEnemySeed(id, this.kind);
    this.phase = this.seed * TAU;
    this.ph1 = this.phase;
    this.ph2 = this.phase * 1.93 + 1.1;
    this.ph3 = this.phase * 2.71 + 2.4;
    this.bias = this.seed * 2 - 1;
    // Derive style traits from independent slices of the seed's hash bits.
    const bits = Math.floor(this.seed * 0x100000000) >>> 0;
    const rnd = (salt: number): number => hashSeed((bits ^ Math.imul(salt, 0x9e3779b1)) | 0);
    this.gaitClock = this.phase + (rnd(20) - 0.5) * 0.5;
    this.tStride = 0.86 + 0.28 * rnd(1);
    this.tCadence = 0.92 + 0.16 * rnd(2);
    this.tHunch = 0.8 + 0.45 * rnd(3);
    this.tNeck = 0.75 + 0.5 * rnd(4);
    this.tNeckBias = (rnd(19) - 0.5) * 0.22;
    this.tLimp = 0.75 + 0.5 * rnd(5);
    this.tArmSwing = 0.8 + 0.4 * rnd(6);
    this.tShrug = 0.75 + 0.5 * rnd(7);
    this.tFootPhase = (rnd(8) - 0.5) * 0.7;
    this.tSway = 0.8 + 0.4 * rnd(9);
    this.tQuadPhase = (rnd(10) - 0.5) * 0.7;
    this.tQuadAmp = 0.85 + 0.3 * rnd(11);
    this.tHipY = (rnd(12) - 0.5) * 0.036;
    this.tReachPref = rnd(13);
    this.tHeadLift = (rnd(14) - 0.5) * 2;
    this.tRoll = (rnd(15) - 0.5) * 2;
    this.tWrithe = rnd(16);
    // ~35-45% of humanoid bodies reach for prey with one seeded arm.
    const reachChance = this.kind === 'walker' ? 0.42 : this.kind === 'screamer' ? 0.4 : this.kind === 'brute' ? 0.36 : 0;
    this.reachSide = rnd(17) < reachChance ? (rnd(18) < 0.5 ? -1 : 1) : 0;
    this.proportions = getRigProportions(this.kind);
    this.pose = createNeutralPose();
    this.skeleton = solveRig(this.proportions, this.pose);
    this.plan = makeDefaultPlan(this.kind);
    const def = ENEMIES[this.kind];
    const interval = def && Number.isFinite(def.attackInterval) && def.attackInterval > 0.05 ? def.attackInterval : 0.9;
    this.attackPeriod = interval;
    for (let i = 0; i < RIG_POSE_KEYS.length; i++) this.springs.push(new Spring(0));
  }

  /** Convenience accessor for the solved 12 primary joints. */
  get joints(): Vec2[] {
    return this.skeleton.joints;
  }

  triggerHit(strength = 0.6): void {
    const s = Number.isFinite(strength) ? Math.max(0, strength) : 0.6;
    const before = this.hitJolt;
    this.hitJolt = clamp(this.hitJolt + s, 0, 1);
    const eff = this.hitJolt - before;
    // A stunned body is frozen; hits only tick the stored jolt without kicking springs.
    if (eff <= 0 || this.action === 'stunned') return;
    // Reduced motion receives a softer kick (target twitch is also halved).
    const kick = eff * (this.reducedMotion ? 0.45 : 1);
    const sgn = Math.sin(this.ph2 * 1.3 + 0.7) >= 0 ? 1 : -1;
    this.springs[KEY_INDEX.torso].velocity += 2.4 * kick * sgn;
    this.springs[KEY_INDEX.neck].velocity += 3.2 * kick * sgn;
    this.springs[KEY_INDEX.headTilt].velocity += 2.6 * kick * sgn;
    this.springs[KEY_INDEX.upperArmR].velocity += 3.4 * kick * sgn;
    this.springs[KEY_INDEX.upperArmL].velocity -= 3.0 * kick * sgn;
    this.springs[KEY_INDEX.foreArmR].velocity += 2.2 * kick * sgn;
    this.springs[KEY_INDEX.shrugR].velocity += 0.8 * kick;
    this.springs[KEY_INDEX.shrugL].velocity -= 0.6 * kick;
  }

  triggerScream(duration = 1.3): void {
    const d = Number.isFinite(duration) && duration > 0 ? Math.min(duration, 8) : 1.3;
    this.screamTimer = Math.max(this.screamTimer, d);
  }

  update(input: RigAnimInput): void {
    if (!input) return;
    const rawDt = Number.isFinite(input.dt) ? input.dt : 0;
    const dt = rawDt > 0 ? Math.min(rawDt, 0.25) : 0;
    this.clock += dt;
    if (this.clock > 1e7) this.clock = 1e7;
    const t = Number.isFinite(input.time) ? input.time : this.clock;
    const reduced = !!input.reducedMotion;
    this.reducedMotion = reduced;
    const jit = reduced ? 0.22 : 1;
    const speed = Number.isFinite(input.speedScale) ? clamp(input.speedScale, 0.2, 2.6) : 1;

    // Current plan (stored by reference; sanitized into local fields for synthesis).
    const plan: RigPlan = input.plan || this.plan;
    this.plan = plan;
    this.sanitizePlan(plan);

    const f = input.facing;
    if (Number.isFinite(f) && f !== 0) this.facing = f > 0 ? 1 : -1;

    const action = this.action;
    const moving = !!input.moving && action === 'move';

    if (dt > 0) {
      // Attack cycle.
      if (action === 'attack') {
        this.attackCycle += dt / this.attackPeriod;
        if (this.attackCycle >= 1) this.attackCycle -= Math.floor(this.attackCycle);
      } else {
        this.attackCycle = 0;
      }

      // Scream envelope: fast rise to 1, hold while active, slow release.
      if (this.screamTimer > 0) this.screamTimer = Math.max(0, this.screamTimer - dt);
      const screamActive = action === 'scream' || plan.screaming === true || this.screamTimer > 0;
      if (screamActive) {
        this.scream += (1 - this.scream) * Math.min(1, dt * 17);
      } else {
        this.scream += (0 - this.scream) * Math.min(1, dt * 4.4);
      }
      this.scream = clamp(this.scream, 0, 1);
      if (this.scream < 0.0015) this.scream = 0;

      // Hit jolt decay (quick, exponential).
      if (this.hitJolt > 0) {
        this.hitJolt *= Math.exp(-dt * 10);
        if (this.hitJolt < 0.004) this.hitJolt = 0;
      }

      // Gait clock advances only while moving (cadence scales with speedScale and plan urgency).
      if (moving) {
        this.gaitClock += dt * speed * this.cadence() * (0.85 + 0.17 * this.inten);
        if (this.gaitClock > 6283.18) this.gaitClock -= 6283.18;
      }
    }

    this.computeTargetPose(plan, input, t, jit, moving, action);

    // Spring smoothing (first update snaps to target).
    if (!this.initialized) {
      copyPose(this.pose, this.targetPose);
      for (let i = 0; i < RIG_POSE_KEYS.length; i++) {
        const k = RIG_POSE_KEYS[i];
        this.springs[i].value = this.pose[k];
        this.springs[i].velocity = 0;
      }
      this.initialized = true;
    } else if (dt > 0) {
      for (let i = 0; i < RIG_POSE_KEYS.length; i++) {
        const k = RIG_POSE_KEYS[i];
        this.pose[k] = this.springs[i].update(this.targetPose[k], dt, SPRING_K[i], SPRING_C[i]);
      }
    }
    clampPoseInPlace(this.pose, this.proportions);
    solveRig(this.proportions, this.pose, this.skeleton);
  }

  /* -------------------------- sanitizing --------------------------- */

  private sanitizePlan(plan: RigPlan): void {
    const am = plan.armMode;
    const lm = plan.legMode;
    this.armL = typeof plan.hasLeftArm === 'boolean' ? plan.hasLeftArm : am === 'left' || am === 'both' || am === undefined;
    this.armR = typeof plan.hasRightArm === 'boolean' ? plan.hasRightArm : am === 'right' || am === 'both' || am === undefined;
    this.legL = typeof plan.hasLeftLeg === 'boolean' ? plan.hasLeftLeg : lm === 'left' || lm === 'both' || lm === undefined;
    this.legR = typeof plan.hasRightLeg === 'boolean' ? plan.hasRightLeg : lm === 'right' || lm === 'both' || lm === undefined;
    this.armN = (this.armL ? 1 : 0) + (this.armR ? 1 : 0);
    this.legN = (this.legL ? 1 : 0) + (this.legR ? 1 : 0);

    let loco: Locomotion = plan.locomotion;
    if (loco !== 'biped' && loco !== 'quad' && loco !== 'drag' && loco !== 'crawl') {
      loco = this.legN === 0 ? 'crawl' : this.legN === 1 ? 'drag' : plan.quad ? 'quad' : 'biped';
    }
    if (loco === 'biped' && this.legN < 2) loco = this.legN === 0 ? 'crawl' : 'drag';
    if (loco === 'drag' && this.legN === 0) loco = 'crawl';
    if (loco === 'quad' && (this.legN < 2 || this.armN === 0)) loco = 'biped';
    this.modeLoco = loco;
    this.modeWrithe = loco === 'crawl' && this.armN === 0;

    let act: PoseAction = plan.action;
    if (act !== 'move' && act !== 'attack' && act !== 'stunned' && act !== 'scream') act = 'move';
    this.action = act;
    this.inten = Number.isFinite(plan.intensity) ? clamp(plan.intensity, 0.6, 1.6) : 1;
    const bp = plan.bossPhase;
    this.bossPhase = bp === 2 ? 2 : bp === 3 ? 3 : 1;
    this.enraged = plan.enraged === true;
  }

  private cadence(): number {
    const t = this.kind;
    let c: number;
    switch (this.modeLoco) {
      case 'quad':
        c = QUAD_CADENCE[t];
        if (t === 'colossus' && this.bossPhase >= 3) c *= 1.3;
        else if (t === 'runner' && this.enraged) c *= 1.12;
        break;
      case 'crawl':
        c = this.modeWrithe ? 1 : CRAWL_CADENCE[t];
        break;
      case 'drag':
        c = DRAG_CADENCE[t];
        break;
      default:
        c = BIPED_CADENCE[t];
        break;
    }
    return c * this.tCadence;
  }

  /* ------------------------ target synthesis ----------------------- */

  private computeTargetPose(
    plan: RigPlan,
    input: RigAnimInput,
    t: number,
    jit: number,
    moving: boolean,
    action: PoseAction,
  ): void {
    const o = this.targetPose;
    const g = this.gaitClock;
    const loco = this.modeLoco;
    // Seeded arm-reach trait is active while moving/idle, never during attacks or stun.
    this.reachOK = this.reachSide !== 0 && action !== 'attack' && action !== 'stunned';

    // 1. Locomotion base (idle variant when not translating / during actions).
    switch (loco) {
      case 'quad':
        this.poseQuad(moving, g, t, o, jit);
        break;
      case 'crawl':
        if (this.modeWrithe) this.poseWrithe(moving, t, o, jit);
        else this.poseCrawl(moving, g, t, o, jit);
        break;
      case 'drag':
        this.poseDrag(moving, g, t, o, jit);
        break;
      default:
        this.poseBiped(this.kind, moving, g, t, o, jit);
        break;
    }

    // 2. Action layers.
    if (action === 'stunned') {
      this.poseStunned(loco, t, o);
      clampPoseInPlace(o, this.proportions);
      return; // Frozen twisted pose: no scream/attack/jolt layers.
    }

    if (action === 'move' || action === 'scream') {
      const sw = clamp(this.scream, 0, 1);
      if (sw > 0.001) {
        this.poseScream(loco, t, jit, this.auxPose);
        blendPose(o, o, this.auxPose, sw);
      }
    }

    if (action === 'attack') {
      this.applyAttack(plan, t, o);
    }

    // Boss phase >= 2: exposed core shudders through the whole body.
    if (plan.exposedCore) {
      const sh = 0.02 * this.inten * jit;
      o.torso += sh * Math.sin(t * 33 + this.ph2);
      o.neck += sh * 0.8 * Math.sin(t * 37 + this.ph3);
      o.rootY += sh * 0.25 * Math.sin(t * 41 + this.ph1);
      o.shrugL += sh * 0.35 * Math.sin(t * 45 + this.ph2);
      o.shrugR += sh * 0.35 * Math.sin(t * 45 + this.ph3 + 1.1);
    }

    // 3. Hit jolt twitch (sharp, seeded, decays with hitJolt).
    const hf = Number.isFinite(input.hitFlash) ? clamp(input.hitFlash, 0, 1) : 0;
    const jolt = clamp(this.hitJolt + 0.3 * hf, 0, 1.25);
    if (jolt > 0.0005) {
      const j = jolt * (this.reducedMotion ? 0.5 : 1);
      o.torso += 0.16 * j * Math.sin(t * 52 + this.ph1 * 3);
      o.neck += 0.2 * j * Math.sin(t * 61 + this.ph2 * 3 + 0.8);
      o.headTilt += 0.16 * j * Math.sin(t * 67 + this.ph3 * 3 + 1.6);
      o.jaw += 0.12 * j * Math.sin(t * 49 + this.ph1 * 2);
      o.upperArmR += 0.34 * j * Math.sin(t * 57 + this.ph2 * 2);
      o.foreArmR += 0.22 * j * Math.sin(t * 63 + this.ph3 * 2);
      o.upperArmL += 0.3 * j * Math.sin(t * 54 + this.ph1 * 2 + 1.1);
      o.foreArmL += 0.2 * j * Math.sin(t * 59 + this.ph2 * 2 + 2.0);
      o.shrugR += 0.035 * j * Math.sin(t * 71 + this.ph3);
      o.shrugL -= 0.03 * j * Math.sin(t * 68 + this.ph1);
      o.rootX += 0.018 * j * Math.sin(t * 55 + this.ph2);
      o.rootY += 0.01 * j * Math.sin(t * 58 + this.ph3);
    }

    clampPoseInPlace(o, this.proportions);
  }

  /* ----------------------- limb IK helpers ------------------------- */

  private ikUpper = 0;
  private ikFore = 0;
  private ikSx = 0;
  private ikSy = 0;
  // Last planted hand/foot targets (reused to keep quadrupeds braced during attacks).
  private handRx = 0;
  private handRy = 0;
  private handLx = 0;
  private handLy = 0;
  private footRx = 0;
  private footRy = 0;
  private footLx = 0;
  private footLy = 0;

  /** Shoulder joint of the current pose (mirrors solveRig); writes ikSx / ikSy. */
  private shoulderAt(o: RigPose, isRight: boolean): void {
    const P = this.proportions;
    const ta = HALF_PI - o.torso;
    const tc = Math.cos(ta);
    const ts = Math.sin(ta);
    const spX = o.rootX + P.torsoLength * tc;
    const spY = o.rootY + P.torsoLength * ts;
    if (isRight) {
      const lift = P.shoulderLiftR + o.shrugR;
      this.ikSx = spX + P.shoulderWidth * ts + lift * tc;
      this.ikSy = spY - P.shoulderWidth * tc + lift * ts;
    } else {
      const lift = P.shoulderLiftL + o.shrugL;
      this.ikSx = spX - P.shoulderWidth * ts + lift * tc;
      this.ikSy = spY + P.shoulderWidth * tc + lift * ts;
    }
  }

  /** Two-bone IK in local body units; writes joint angles to ikUpper / ikFore. */
  private solveLimb(sx: number, sy: number, tx: number, ty: number, a: number, b: number, bend: number): void {
    let dx = tx - sx;
    let dy = ty - sy;
    let d = Math.hypot(dx, dy);
    const minD = Math.abs(a - b) + 0.0005;
    const maxD = a + b - 0.0005;
    if (d < 1e-6) {
      dx = 0;
      dy = -minD;
      d = minD;
    } else if (d < minD) {
      const k = minD / d;
      dx *= k;
      dy *= k;
      d = minD;
    } else if (d > maxD) {
      const k = maxD / d;
      dx *= k;
      dy *= k;
      d = maxD;
    }
    const base = Math.atan2(dy, dx);
    const cosA = clamp((a * a + d * d - b * b) / (2 * a * d), -1, 1);
    const upper = base + bend * Math.acos(cosA);
    const ex = sx + a * Math.cos(upper);
    const ey = sy + a * Math.sin(upper);
    this.ikUpper = upper;
    this.ikFore = Math.atan2(sy + dy - ey, sx + dx - ex);
  }

  /** Brace an arm so the hand lands on (handX, handY); elbow tucks back/down like a crawling human. */
  private armTo(o: RigPose, isRight: boolean, handX: number, handY: number): void {
    const P = this.proportions;
    if (isRight) {
      this.handRx = handX;
      this.handRy = handY;
    } else {
      this.handLx = handX;
      this.handLy = handY;
    }
    this.shoulderAt(o, isRight);
    const a = isRight ? P.upperArmR : P.upperArmL;
    const b = isRight ? P.foreArmR : P.foreArmL;
    // Human elbow tucked back/down first. If the body is so low that this would drive the
    // elbow through the floor (e.g. chest slammed down during an attack), slide the planted
    // hand back under the shoulder until the elbow clears the ground; only if even that is
    // impossible, flare the elbow up/out instead.
    this.solveLimb(this.ikSx, this.ikSy, handX, handY, a, b, -1);
    if (this.ikSy + a * Math.sin(this.ikUpper) < 0) {
      for (let k = 0.8; k >= -0.35; k -= 0.2) {
        this.solveLimb(this.ikSx, this.ikSy, this.ikSx + (handX - this.ikSx) * k, handY, a, b, -1);
        if (this.ikSy + a * Math.sin(this.ikUpper) >= 0) break;
      }
      if (this.ikSy + a * Math.sin(this.ikUpper) < 0) {
        this.solveLimb(this.ikSx, this.ikSy, handX, handY, a, b, 1);
      }
    }
    if (isRight) {
      o.upperArmR = this.ikUpper;
      o.foreArmR = this.ikFore;
    } else {
      o.upperArmL = this.ikUpper;
      o.foreArmL = this.ikFore;
    }
  }

  /** Plant a foot on (footX, footY); knee bends forward under the hip. */
  private legTo(o: RigPose, isRight: boolean, footX: number, footY: number): void {
    const P = this.proportions;
    if (isRight) {
      this.footRx = footX;
      this.footRy = footY;
    } else {
      this.footLx = footX;
      this.footLy = footY;
    }
    const hipX = o.rootX + (isRight ? 0.5 : -0.5) * P.hipWidth;
    if (isRight) {
      this.solveLimb(hipX, o.rootY, footX, footY, P.thighR, P.shinR, 1);
      o.thighR = this.ikUpper;
      o.shinR = this.ikFore;
    } else {
      this.solveLimb(hipX, o.rootY, footX, footY, P.thighL, P.shinL, 1);
      o.thighL = this.ikUpper;
      o.shinL = this.ikFore;
    }
  }

  /* --------------------------- biped ------------------------------- */

  /**
   * Seeded "reaching for prey" arm: one arm extends forward at chest/shoulder height with a
   * slightly bent elbow, torso leans toward it and the head lifts/tilts toward the hand.
   * Only called while moving/idle; attacks and stun never apply it.
   */
  private applyReach(type: EnemyType, mv: boolean, g: number, t: number, o: RigPose): void {
    const side = this.reachSide;
    if (side === 0) return;
    const pref = this.tReachPref;
    const isRight = side > 0;
    const longArm = type === 'brute' && isRight; // the brute's swollen right arm is massive
    const wave = mv ? Math.sin(g * 0.5 + this.ph2) : Math.sin(t * 1.15 + this.ph2);
    const creep = Math.sin(t * 1.45 + this.ph3);
    // Almost-extended human arm, elbow slightly bent: hand lands ~0.38u ahead (brute right ~0.65u).
    const upper = 0.04 + 0.14 * pref + 0.05 * wave - (longArm ? 0.05 : 0);
    const bend = (longArm ? 0.42 : 0.2) + 0.16 * pref + 0.05 * creep;
    const fore = upper - bend;
    if (isRight) {
      o.upperArmR = upper;
      o.foreArmR = fore;
    } else {
      o.upperArmL = upper;
      o.foreArmL = fore;
    }
    // Torso leans toward the reaching arm; that shoulder leads while the other sags.
    // The walker's dislocated left shoulder stays drooped even when that arm stretches out.
    const lowLeft = type === 'walker' && !isRight;
    o.torso += lowLeft ? 0.05 + 0.04 * pref + 0.03 * wave : 0.1 + 0.07 * pref + 0.04 * wave;
    o.rootX += (isRight ? 1 : -1) * (0.006 + 0.01 * pref);
    if (lowLeft) {
      o.shrugL -= 0.012;
      o.shrugR += 0.012;
    } else {
      const lead = 0.045 + 0.03 * pref;
      if (isRight) {
        o.shrugR += lead;
        o.shrugL -= 0.02;
      } else {
        o.shrugL += lead;
        o.shrugR -= 0.02;
      }
    }
    // Neck stretches and the head lifts/tilts toward the hand (less droop, slight lead).
    o.neck -= 0.06 + 0.05 * pref - 0.03 * wave;
    o.headTilt -= 0.11 + 0.07 * pref + 0.04 * creep;
  }

  private poseBiped(type: EnemyType, mv: boolean, g: number, t: number, o: RigPose, jit: number): void {
    const P = this.proportions;
    const ph1 = this.ph1;
    const ph2 = this.ph2;
    const ph3 = this.ph3;
    const bias = this.bias;
    const tSt = this.tStride;
    const tH = this.tHunch;
    const tN = this.tNeck;
    const tAS = this.tArmSwing;
    const tSh = this.tShrug;
    const tSw = this.tSway;
    const tLp = this.tLimp;
    // Foot targets use a seeded phase lag relative to the body bob (no lockstep ranks).
    const gF = g + this.tFootPhase;
    const sF = Math.sin(gF);
    const cF = Math.cos(gF);

    if (type === 'walker') {
      if (mv) {
        const s = Math.sin(g);
        const c = Math.cos(g);
        const s2 = Math.sin(2 * g + 0.4);
        // Lopsided human limp: right leg takes the weight with a bent-knee lift,
        // the bad left leg drags stiffly under the hip with almost no lift.
        o.rootY =
          P.pelvisY - 0.03 + 0.028 * tH * Math.cos(2 * g + 0.5) - 0.04 * tLp * Math.max(0, c) + 0.006 * Math.sin(t * 9 + ph1) * jit;
        o.rootX = -0.015 + 0.042 * tSw * Math.cos(g) + 0.014 * tSw * s2;
        o.torso = 0.3 + (tH - 1) * 0.14 + bias * 0.05 + 0.11 * tH * Math.sin(g - 0.6) + 0.04 * s2;
        // Crooked, moderately bent neck; head sunk forward and chin tucked.
        o.neck =
          0.24 + this.tNeckBias + bias * 0.1 + 0.08 * tN * Math.sin(g - 1.2) + 0.05 * tN * Math.sin(2 * g + 0.9) + 0.03 * Math.sin(t * 11 + ph2) * jit;
        o.headTilt = 0.32 + this.tNeckBias * 0.8 + bias * 0.08 + 0.08 * tN * Math.sin(g + 1.4);
        o.jaw = 0.2 + 0.09 * tN * Math.sin(2 * g + 0.5 + ph1) + 0.03 * Math.sin(t * 13 + ph3) * jit;
        // Right arm swings; dislocated left arm dangles and lags behind the gait.
        o.upperArmR = DOWN - 0.04 - 0.36 * tAS * s;
        o.foreArmR = o.upperArmR + 0.3 + 0.2 * tAS * Math.sin(g + 0.5);
        o.upperArmL = DOWN - 0.2 + 0.08 * tAS * Math.sin(g - 1.1) + 0.03 * Math.sin(t * 7 + ph2) * jit;
        o.foreArmL = DOWN + 0.08 + 0.13 * tAS * Math.sin(g - 1.7);
        o.shrugL = -0.03 * tSh + 0.022 * tSh * Math.sin(2 * g + 0.2) + 0.01 * Math.sin(t * 8 + ph3) * jit;
        o.shrugR = (0.016 + 0.028 * Math.sin(g + 0.4)) * tSh;
        if (this.reachOK) this.applyReach(type, true, g, t, o);
        // Feet land under their own hips (no splayed stance); the dragging left foot barely lifts.
        this.legTo(o, true, o.rootX + P.hipWidth * 0.5 + 0.11 * tSt * sF, 0.012 + 0.075 * tSt * Math.max(0, cF));
        this.legTo(o, false, o.rootX - P.hipWidth * 0.5 - 0.065 * tSt * sF - 0.012, 0.012 + 0.022 * tSt * Math.max(0, -Math.cos(gF - 0.3)));
      } else {
        const sway = Math.sin(t * 1.7 + ph1);
        o.rootX = -0.01 + 0.012 * tSw * sway;
        o.rootY = P.pelvisY - 0.03 + 0.008 * tH * Math.sin(t * 2.1 + ph2);
        o.torso = 0.26 + (tH - 1) * 0.14 + bias * 0.06 + 0.04 * tH * sway;
        o.neck = 0.24 + this.tNeckBias + bias * 0.1 + 0.05 * tN * Math.sin(t * 1.3 + ph2);
        o.headTilt = 0.32 + this.tNeckBias * 0.8 + bias * 0.08 + 0.05 * tN * Math.sin(t * 1.1 + ph3);
        o.jaw = 0.2 + 0.08 * tN * Math.sin(t * 2.6 + ph1);
        o.upperArmL = DOWN - 0.2 + 0.05 * tAS * Math.sin(t * 1.9 + ph2);
        o.foreArmL = DOWN + 0.08 + 0.07 * tAS * Math.sin(t * 1.6 + ph3);
        o.upperArmR = DOWN + 0.02 + 0.06 * tAS * Math.sin(t * 1.8 + ph1);
        o.foreArmR = DOWN + 0.3 + 0.1 * tAS * Math.sin(t * 1.5 + ph2);
        o.shrugL = -0.028 * tSh + 0.01 * Math.sin(t * 2.2 + ph1);
        o.shrugR = 0.016 * tSh + 0.01 * Math.sin(t * 2.0 + ph2);
        if (this.reachOK) this.applyReach(type, false, g, t, o);
        this.legTo(o, true, o.rootX + P.hipWidth * 0.5 + 0.012, 0.012);
        this.legTo(o, false, o.rootX - P.hipWidth * 0.5 - 0.012, 0.012);
      }
      return;
    }

    if (type === 'runner') {
      // Armless fallback only: frantic hunched sprint, stumps swept back.
      if (mv) {
        const bounce = Math.abs(Math.sin(g));
        o.rootY = P.pelvisY - 0.005 + 0.035 * tH * bounce + 0.006 * Math.sin(t * 15 + ph1) * jit;
        o.rootX = 0.028 * tSw * Math.sin(2 * g + ph2);
        o.torso = 0.48 + (tH - 1) * 0.16 + bias * 0.06 + 0.1 * tH * Math.sin(2 * g + 0.5) + 0.05 * Math.sin(g);
        o.neck = 0.2 + this.tNeckBias + bias * 0.08 + 0.12 * tN * Math.sin(2 * g + 1.1);
        o.headTilt = 0.28 + this.tNeckBias * 0.7 + 0.1 * tN * Math.sin(2 * g + 2.0 + ph2);
        o.jaw = 0.3 + 0.14 * tN * Math.sin(2 * g + 0.4 + ph1);
        o.upperArmR = DOWN - 0.95 + 0.16 * tAS * Math.sin(2 * g + 0.3);
        o.foreArmR = o.upperArmR - 0.26;
        o.upperArmL = DOWN - 0.84 - 0.16 * tAS * Math.sin(2 * g + 0.3);
        o.foreArmL = o.upperArmL - 0.24;
        o.shrugL = (0.02 + 0.028 * Math.sin(2 * g + 0.8)) * tSh;
        o.shrugR = (0.028 + 0.028 * Math.sin(2 * g + 1.6)) * tSh;
        this.legTo(o, true, o.rootX + P.hipWidth * 0.5 + 0.1 * tSt * sF, 0.012 + 0.1 * tSt * Math.max(0, cF));
        this.legTo(o, false, o.rootX - P.hipWidth * 0.5 - 0.1 * tSt * sF, 0.012 + 0.1 * tSt * Math.max(0, -cF));
      } else {
        o.rootY = P.pelvisY - 0.035 + 0.01 * tH * Math.sin(t * 3.1 + ph1);
        o.rootX = 0.012 * tSw * Math.sin(t * 2.4 + ph2);
        o.torso = 0.4 + (tH - 1) * 0.16 + bias * 0.07 + 0.06 * tH * Math.sin(t * 2.7 + ph1);
        o.neck = 0.1 + this.tNeckBias + bias * 0.07 + 0.09 * tN * Math.sin(t * 3.4 + ph2);
        o.headTilt = 0.26 + this.tNeckBias * 0.7 + 0.08 * tN * Math.sin(t * 3.0 + ph3);
        o.jaw = 0.28 + 0.12 * tN * Math.sin(t * 4.2 + ph1);
        o.upperArmR = DOWN - 0.95 + 0.1 * tAS * Math.sin(t * 3.2 + ph1);
        o.foreArmR = o.upperArmR - 0.26;
        o.upperArmL = DOWN - 0.84 + 0.1 * tAS * Math.sin(t * 3.0 + ph2);
        o.foreArmL = o.upperArmL - 0.28;
        o.shrugL = (0.022 + 0.018 * Math.sin(t * 3.6 + ph2)) * tSh;
        o.shrugR = (0.028 + 0.018 * Math.sin(t * 3.3 + ph1)) * tSh;
        this.legTo(o, true, o.rootX + P.hipWidth * 0.5 + 0.02, 0.012);
        this.legTo(o, false, o.rootX - P.hipWidth * 0.5 - 0.02, 0.012);
      }
      return;
    }

    if (type === 'brute') {
      if (mv) {
        const s = Math.sin(g);
        const c = Math.cos(g);
        const gB = gF - 0.15;
        const csF = Math.sin(gB);
        o.rootY =
          P.pelvisY - 0.03 + 0.03 * tLp * Math.abs(s) - 0.025 * tLp * Math.max(0, c) + 0.008 * Math.sin(t * 8 + ph1) * jit;
        o.rootX = 0.04 * tSw * Math.sin(g) + 0.02 * tSw * Math.sin(2 * g + ph2);
        // Shoulder-led heavy lunge: chest driven steeply forward, head sunk low between the shoulders.
        o.torso = 0.68 + (tH - 1) * 0.18 + bias * 0.05 + 0.12 * tH * Math.sin(2 * g + 0.4) + 0.06 * Math.sin(g - 0.3);
        o.neck = -0.32 + this.tNeckBias + bias * 0.07 + 0.1 * tN * Math.sin(2 * g - 0.5 + ph2);
        o.headTilt = 0.28 + this.tNeckBias * 0.7 + 0.08 * tN * Math.sin(2 * g + 1.0);
        o.jaw = 0.28 + 0.12 * tN * Math.sin(2 * g + 0.6 + ph1);
        // Oversized right arm trails low and heavy with a lag; left arm windmills for balance.
        o.upperArmR = DOWN - 0.36 - 0.28 * tAS * Math.sin(g - 1.0);
        o.foreArmR = DOWN - 0.14 - 0.14 * tAS * Math.sin(g - 1.45);
        o.upperArmL = DOWN - 0.02 + 0.42 * tAS * Math.sin(g);
        o.foreArmL = o.upperArmL + 0.48 + 0.2 * tAS * Math.sin(g + 0.4);
        o.shrugR = (0.045 + 0.04 * Math.sin(g - 0.7)) * tSh;
        o.shrugL = (-0.01 + 0.035 * Math.sin(g + 0.7)) * tSh;
        if (this.reachOK) this.applyReach(type, true, g, t, o);
        this.legTo(o, true, o.rootX + P.hipWidth * 0.5 + 0.09 * tSt * csF, 0.012 + 0.085 * tSt * Math.max(0, Math.cos(gB)));
        this.legTo(o, false, o.rootX - P.hipWidth * 0.5 - 0.09 * tSt * csF, 0.012 + 0.085 * tSt * Math.max(0, -Math.cos(gB)));
      } else {
        const sway = Math.sin(t * 1.5 + ph1);
        o.rootY = P.pelvisY - 0.035 + 0.014 * tH * sway;
        o.rootX = 0.018 * tSw * Math.sin(t * 1.2 + ph2);
        o.torso = 0.58 + (tH - 1) * 0.18 + bias * 0.07 + 0.05 * tH * sway;
        o.neck = -0.3 + this.tNeckBias + 0.07 * tN * Math.sin(t * 1.6 + ph2);
        o.headTilt = 0.28 + this.tNeckBias * 0.7 + 0.06 * tN * Math.sin(t * 1.3 + ph3);
        o.jaw = 0.3 + 0.12 * tN * Math.sin(t * 2.2 + ph1);
        o.upperArmR = DOWN - 0.3 + 0.08 * tAS * Math.sin(t * 1.5 + ph2);
        o.foreArmR = DOWN - 0.08 + 0.07 * tAS * Math.sin(t * 1.7 + ph3);
        o.upperArmL = DOWN + 0.05 + 0.07 * tAS * Math.sin(t * 1.6 + ph1);
        o.foreArmL = DOWN + 0.42 + 0.1 * tAS * Math.sin(t * 1.4 + ph2);
        o.shrugL = -0.025 * tSh + 0.015 * Math.sin(t * 1.6 + ph2);
        o.shrugR = 0.06 * tSh + 0.02 * Math.sin(t * 1.5 + ph1);
        if (this.reachOK) this.applyReach(type, false, g, t, o);
        this.legTo(o, true, o.rootX + P.hipWidth * 0.5 + 0.025, 0.012);
        this.legTo(o, false, o.rootX - P.hipWidth * 0.5 - 0.02, 0.012);
      }
      return;
    }

    if (type === 'screamer') {
      const sway = Math.sin(t * 1.15 + ph1);
      const sway2 = Math.sin(t * 1.45 + ph1 + 1.2);
      const stride = mv ? sF : 0;
      o.rootX = 0.055 * tSw * sway + (mv ? 0.025 * tSw * Math.sin(g) : 0);
      o.rootY = P.pelvisY - 0.035 + 0.01 * tH * Math.sin(t * 2.2 + ph2) + (mv ? 0.018 * tH * Math.cos(2 * g) : 0);
      o.torso = 0.06 + (tH - 1) * 0.08 + 0.22 * tH * sway + bias * 0.06 + (mv ? 0.05 * Math.sin(g) : 0);
      // Long neck whips far behind the swaying torso; still reads as a human neck bent by the infection.
      o.neck = 0.2 + this.tNeckBias + 0.34 * tN * Math.sin(t * 1.3 + ph1 + 1.1) + bias * 0.12 + (mv ? 0.06 * Math.sin(g - 0.6) : 0);
      o.headTilt = 0.16 + this.tNeckBias * 0.7 + 0.26 * tN * sway2 + bias * 0.08;
      o.jaw = 0.46 + 0.3 * tN * Math.sin(t * 2.05 + ph1 + 0.7);
      // Periodic hands-to-head twitch (seed-shifted), claws clawing at its own skull.
      const tw = Math.pow(Math.max(0, Math.sin(t * 1.35 + ph2 + 1.7)), 10);
      const armSwing = mv ? Math.sin(g) : 0;
      const hangUR = DOWN + 0.02 + 0.06 * armSwing + 0.06 * sway2;
      const hangFR = hangUR + 0.3 + 0.12 * Math.sin(t * 1.7 + ph3);
      o.upperArmR = lerp(hangUR, 1.32 + 0.07 * Math.sin(t * 9 + ph1) * jit, tw);
      o.foreArmR = lerp(hangFR, 2.34 + 0.07 * Math.sin(t * 10 + ph2) * jit, tw);
      const hangUL = DOWN + 0.0 - 0.06 * armSwing + 0.06 * sway;
      const hangFL = hangUL + 0.26 + 0.12 * Math.sin(t * 1.6 + ph2);
      o.upperArmL = lerp(hangUL, 1.72 + 0.06 * Math.sin(t * 9 + ph2) * jit, tw);
      o.foreArmL = lerp(hangFL, 2.64 + 0.06 * Math.sin(t * 10 + ph3) * jit, tw);
      o.shrugL = (0.015 + 0.022 * Math.sin(t * 1.5 + ph2)) * tSh + 0.07 * tw;
      o.shrugR = (0.02 + 0.022 * Math.sin(t * 1.7 + ph3)) * tSh + 0.07 * tw;
      if (this.reachOK) this.applyReach(type, mv, g, t, o);
      this.legTo(o, true, o.rootX + P.hipWidth * 0.5 + 0.05 * tSt * stride, 0.012 + (mv ? 0.045 * tSt * Math.max(0, cF) : 0));
      this.legTo(o, false, o.rootX - P.hipWidth * 0.5 - 0.05 * tSt * stride, 0.012 + (mv ? 0.045 * tSt * Math.max(0, -cF) : 0));
      return;
    }

    // colossus (biped: phase 1, or phase 2+ without usable arms)
    const heavy = this.bossPhase >= 2 ? 1 : 0;
    if (mv) {
      const s = Math.sin(g);
      o.rootY = P.pelvisY - 0.005 + 0.028 * tH * Math.cos(2 * g) + 0.007 * Math.sin(t * 6 + ph1) * jit;
      o.rootX = 0.04 * tSw * Math.sin(g - 0.3) + 0.012 * tSw * Math.sin(2 * g);
      // Shambling giant: heavy lurching shoulders, chest swinging low, arms dragging like anchors.
      o.torso = 0.38 + (tH - 1) * 0.16 + bias * 0.05 + 0.11 * tH * Math.sin(2 * g + ph2) + 0.05 * Math.sin(g - 0.2);
      o.neck = 0.08 + this.tNeckBias + 0.08 * tN * Math.sin(2 * g + 0.8);
      o.headTilt = 0.2 + this.tNeckBias * 0.7 + 0.07 * tN * Math.sin(2 * g + 1.6);
      o.jaw = 0.26 + 0.12 * tN * Math.sin(2 * g + 0.3 + ph1);
      o.upperArmR = DOWN - 0.2 - 0.28 * tAS * Math.sin(g - 0.8);
      o.foreArmR = o.upperArmR + 0.22 + 0.14 * tAS * Math.sin(g - 1.1);
      o.upperArmL = DOWN - 0.1 + 0.32 * tAS * Math.sin(g - 0.4);
      o.foreArmL = o.upperArmL + 0.34 + 0.16 * tAS * Math.sin(g - 0.7);
      o.shrugR = (0.04 + 0.035 * Math.sin(g + 0.2)) * tSh;
      o.shrugL = (0.03 + 0.03 * Math.sin(g - 0.4)) * tSh;
      if (heavy) {
        const sh = 0.036 * jit;
        o.torso += sh * Math.sin(t * 27 + ph2);
        o.neck += sh * 0.8 * Math.sin(t * 31 + ph3);
        o.upperArmR += sh * 1.6 * Math.sin(t * 29 + ph1);
        o.upperArmL -= sh * 1.5 * Math.sin(t * 25 + ph2);
      }
      this.legTo(o, true, o.rootX + P.hipWidth * 0.5 + 0.075 * tSt * sF, 0.012 + 0.07 * tSt * Math.max(0, cF));
      this.legTo(o, false, o.rootX - P.hipWidth * 0.5 - 0.075 * tSt * sF, 0.012 + 0.07 * tSt * Math.max(0, -cF));
    } else {
      o.rootY = P.pelvisY - 0.04 + 0.014 * tH * Math.sin(t * 1.1 + ph1);
      o.rootX = 0.016 * tSw * Math.sin(t * 0.8 + ph2);
      o.torso = 0.34 + (tH - 1) * 0.16 + bias * 0.06 + 0.05 * tH * Math.sin(t * 1.0 + ph1);
      o.neck = 0.08 + this.tNeckBias + 0.06 * tN * Math.sin(t * 1.2 + ph2);
      o.headTilt = 0.2 + this.tNeckBias * 0.7 + 0.05 * tN * Math.sin(t * 1.1 + ph3);
      o.jaw = 0.28 + 0.1 * tN * Math.sin(t * 1.6 + ph1);
      o.upperArmL = DOWN - 0.14 + 0.06 * tAS * Math.sin(t * 1.1 + ph2);
      o.foreArmL = o.upperArmL + 0.26 + 0.08 * tAS * Math.sin(t * 1.3 + ph3);
      o.upperArmR = DOWN - 0.22 + 0.06 * tAS * Math.sin(t * 1.0 + ph1);
      o.foreArmR = o.upperArmR + 0.2 + 0.08 * tAS * Math.sin(t * 1.2 + ph2);
      o.shrugL = 0.03 * tSh + 0.015 * Math.sin(t * 1.2 + ph2);
      o.shrugR = 0.04 * tSh + 0.015 * Math.sin(t * 1.1 + ph1);
      this.legTo(o, true, o.rootX + P.hipWidth * 0.5 + 0.03, 0.012);
      this.legTo(o, false, o.rootX - P.hipWidth * 0.5 - 0.025, 0.012);
    }
  }

  /* ---------------------------- quad ------------------------------- */

  private poseQuad(mv: boolean, g: number, t: number, o: RigPose, jit: number): void {
    const type = this.kind;
    if (type === 'colossus') {
      this.poseQuadColossus(mv, g, t, o, jit);
      return;
    }
    const P = this.proportions;
    const runner = type === 'runner';
    const brute = type === 'brute';
    const screamer = type === 'screamer';
    const enr = this.enraged ? 1 : 0;
    const tQa = this.tQuadAmp;
    const pref = this.tReachPref;
    const tN = this.tNeck;
    const q = g + this.tQuadPhase;

    if (mv) {
      // Human crawl-gallop phases: hands plant and pull while hind legs push.
      const pFR = q;
      const pFL = q + 0.55 + this.bias * 0.15;
      const pHR = q + 0.25 + this.tFootPhase * 0.5;
      const pHL = pHR + 0.55;
      // Hips high, chest pitched down-forward below the pelvis (facing +x, y-up).
      const taBase = runner ? -0.36 : brute ? -0.18 : screamer ? -0.28 : -0.3;
      const taAmp = (runner ? 0.11 + 0.02 * enr : brute ? 0.075 : screamer ? 0.09 : 0.1) * tQa;
      const ta =
        taBase +
        taAmp * Math.sin(q - 0.55) +
        (runner ? 0.02 * tQa * Math.sin(2 * q + this.ph1) : 0.015 * tQa * Math.sin(2 * q + this.ph2)) +
        this.tRoll * 0.01;
      const hipFactor = runner ? 0.76 : brute ? 0.76 : 0.74;
      o.rootY =
        P.pelvisY * hipFactor + this.tHipY + (runner ? 0.028 : 0.03) * tQa * Math.sin(q + 0.8) + 0.006 * Math.sin(t * 15 + this.ph1) * jit;
      o.rootX = 0.045 * this.tSway * Math.sin(q - 0.3) + 0.012 * Math.sin(2 * q + this.ph1) + this.tRoll * 0.006;
      o.torso = HALF_PI - ta;
      const headDrop = this.tHeadLift * 0.06;
      if (screamer) {
        // Long neck sweeps forward-low, swaying, jaw gaping (no tall spider rear-up).
        o.neck = 0.08 + 0.2 * tN * Math.sin(q + 1.0) + 0.05 * Math.sin(t * 1.3 + this.ph1) + this.bias * 0.05 - headDrop;
        o.headTilt = 0.16 + 0.12 * tN * Math.sin(q + 2.0) + 0.05 * Math.sin(t * 1.7 + this.ph3) - headDrop * 0.7;
        o.jaw = 0.77 + 0.22 * tN * Math.sin(2 * q + 0.4 + this.ph2 + this.tWrithe * 1.2);
      } else if (brute) {
        o.neck = 0.24 + 0.08 * tN * Math.sin(q + 1.2) - headDrop;
        o.headTilt = 0.24 + 0.08 * tN * Math.sin(q + 2.2) - headDrop * 0.7;
        o.jaw = 0.55 + 0.24 * tN * Math.sin(2 * q + 0.4 + this.ph2 + this.tWrithe * 1.2);
      } else {
        o.neck = 0.3 + 0.1 * tN * Math.sin(q + 1.2) + this.bias * 0.05 - headDrop;
        o.headTilt = 0.28 + 0.1 * tN * Math.sin(q + 2.2) + this.bias * 0.06 - headDrop * 0.7;
        o.jaw = 0.44 + 0.24 * tN * Math.sin(2 * q + 0.6 + this.ph2 + this.tWrithe * 1.2);
      }

      // Front legs (arms): hands rake the floor under / just ahead of the shoulders.
      const rR = 0.5 + 0.5 * Math.sin(pFR);
      const rL = 0.5 + 0.5 * Math.sin(pFL);
      const liftR = Math.max(0, Math.cos(pFR));
      const liftL = Math.max(0, Math.cos(pFL));
      o.shrugR = 0.01 - 0.04 * rR + 0.02 * Math.sin(q + 0.4);
      o.shrugL = -0.01 - 0.04 * rL + 0.02 * Math.sin(q + 0.9);
      const spanR = (brute ? 0.1 : runner ? 0.13 : 0.12) * tQa * (0.85 + 0.3 * pref);
      const spanL = (brute ? 0.12 : runner ? 0.17 : 0.16) * tQa * (0.85 + 0.25 * pref);
      // Some individuals periodically stretch one planted arm further forward.
      const stretch = pref > 0.5 ? (pref - 0.5) * 2 : 0;
      const pulseR = stretch * 0.04 * Math.pow(Math.max(0, Math.cos(pFR - 0.45)), 6);
      const pulseL = stretch * 0.05 * Math.pow(Math.max(0, Math.cos(pFL - 0.45)), 6);
      this.shoulderAt(o, true);
      this.armTo(o, true, this.ikSx + 0.015 + spanR * (rR - 0.5) + pulseR, 0.024 + 0.06 * tQa * liftR);
      this.shoulderAt(o, false);
      this.armTo(o, false, this.ikSx + 0.02 + spanL * (rL - 0.5) + pulseL, 0.024 + 0.06 * tQa * liftL);

      // Hind legs: knees fold under/behind the raised hips; feet push or swing low.
      const hR = 0.5 + 0.5 * Math.sin(pHR);
      const hL = 0.5 + 0.5 * Math.sin(pHL);
      const liftHR = Math.max(0, -Math.cos(pHR));
      const liftHL = Math.max(0, -Math.cos(pHL));
      const legBase = brute ? 0.16 : 0.15;
      const spanLegR = legBase * tQa * (0.9 + 0.2 * pref);
      const spanLegL = legBase * tQa * (1.1 - 0.2 * pref);
      this.legTo(o, true, o.rootX + P.hipWidth * 0.5 + 0.02 - spanLegR * hR, 0.016 + 0.07 * tQa * liftHR);
      this.legTo(o, false, o.rootX - P.hipWidth * 0.5 + 0.02 - spanLegL * hL, 0.016 + 0.07 * tQa * liftHL);

      if (enr) {
        o.rootY += 0.006 * Math.sin(t * 23 + this.ph2) * jit;
        o.neck += 0.015 * Math.sin(t * 29 + this.ph3) * jit;
      }
    } else {
      // Planted four-point crouch (idle / attack base): hands braced on the floor, knees tucked.
      const taBase = runner ? -0.33 : brute ? -0.16 : screamer ? -0.26 : -0.28;
      const hipFactor = runner ? 0.78 : brute ? 0.78 : 0.76;
      const ta = taBase + 0.03 * Math.sin(t * 3.8 + this.ph1) + this.tRoll * 0.012;
      o.rootY = P.pelvisY * hipFactor + this.tHipY + 0.008 * Math.sin(t * 4.1 + this.ph1);
      o.rootX = 0.012 * Math.sin(t * 3.3 + this.ph2) + this.tRoll * 0.006;
      o.torso = HALF_PI - ta;
      const headDrop = this.tHeadLift * 0.05;
      if (screamer) {
        o.neck = 0.1 + 0.12 * tN * Math.sin(t * 1.6 + this.ph1) - headDrop;
        o.headTilt = 0.16 + 0.1 * tN * Math.sin(t * 2.0 + this.ph3) - headDrop * 0.7;
        o.jaw = 0.77 + 0.2 * tN * Math.sin(t * 4.2 + this.ph1 + this.tWrithe);
      } else if (brute) {
        o.neck = 0.24 + 0.06 * tN * Math.sin(t * 4.4 + this.ph2) - headDrop;
        o.headTilt = 0.24 + 0.06 * tN * Math.sin(t * 4.0 + this.ph3) - headDrop * 0.7;
        o.jaw = 0.55 + 0.18 * tN * Math.sin(t * 5.0 + this.ph1 + this.tWrithe);
      } else {
        o.neck = 0.3 + 0.06 * tN * Math.sin(t * 4.4 + this.ph2) - headDrop;
        o.headTilt = 0.28 + 0.06 * tN * Math.sin(t * 4.0 + this.ph3) - headDrop * 0.7;
        o.jaw = 0.44 + 0.16 * tN * Math.sin(t * 5.0 + this.ph1 + this.tWrithe);
      }
      o.shrugR = -0.025 + 0.015 * Math.sin(t * 4.3 + this.ph1);
      o.shrugL = -0.045 + 0.015 * Math.sin(t * 4.5 + this.ph2);
      const prefR = (brute ? 0.06 : 0.075) + (pref - 0.5) * 0.05;
      const prefL = (brute ? 0.06 : 0.085) + (pref - 0.5) * 0.05;
      this.shoulderAt(o, true);
      this.armTo(o, true, this.ikSx + prefR, 0.024);
      this.shoulderAt(o, false);
      this.armTo(o, false, this.ikSx + prefL, 0.024);
      this.legTo(o, true, o.rootX + P.hipWidth * 0.5 + 0.015 + 0.012 * Math.sin(t * 4.0 + this.ph2), 0.016);
      this.legTo(o, false, o.rootX - P.hipWidth * 0.5 - 0.01 - 0.012 * Math.sin(t * 4.0 + this.ph3), 0.016);
    }
  }

  private poseQuadColossus(mv: boolean, g: number, t: number, o: RigPose, jit: number): void {
    const P = this.proportions;
    const frenzy = this.bossPhase >= 3;
    const tQa = this.tQuadAmp;
    const qm = 0.9 + (2 / 3) * (tQa - 0.85); // colossus bucking stays within hip-over-shoulder limits
    const pref = this.tReachPref;
    const tN = this.tNeck;
    const q = g + this.tQuadPhase;
    if (mv) {
      const pFR = q;
      const pFL = q + (frenzy ? 0.42 : 0.52) + this.bias * 0.15;
      const pHR = q + 0.2 + this.tFootPhase * 0.5;
      const pHL = q + 0.2 + (frenzy ? 0.45 : 0.55) + this.tFootPhase * 0.5;
      const rR = 0.5 + 0.5 * Math.sin(pFR);
      const rL = 0.5 + 0.5 * Math.sin(pFL);
      const liftR = Math.max(0, Math.cos(pFR));
      const liftL = Math.max(0, Math.cos(pFL));
      const taBase = frenzy ? -0.19 : -0.25;
      const ta =
        taBase +
        (frenzy ? 0.095 : 0.16) * qm * Math.sin(q - 0.5) +
        0.015 * Math.sin(2 * q + this.ph1) +
        this.tRoll * 0.01 +
        (frenzy ? 0.014 * Math.sin(t * 21 + this.ph2) * jit : 0);
      // Heavy knuckle hunch: raised hips, chest pitched down over pounding fists.
      o.rootY =
        P.pelvisY * (frenzy ? 0.7 : 0.72) +
        this.tHipY +
        (frenzy ? 0.036 : 0.03) * Math.sin(q + 0.7) -
        (frenzy ? 0.028 : 0.016) * rR +
        (frenzy ? 0.016 * Math.sin(t * 17 + this.ph2) * jit : 0.008 * Math.sin(t * 19 + this.ph2) * jit);
      o.rootX =
        0.05 * this.tSway * Math.sin(q - 0.3) +
        0.015 * Math.sin(2 * q + this.ph2) +
        this.tRoll * 0.006 +
        (frenzy ? 0.022 * Math.sin(t * 15 + this.ph1) * jit : 0);
      o.torso = HALF_PI - ta;
      const headDrop = this.tHeadLift * 0.06;
      o.neck = 0.26 + 0.1 * tN * Math.sin(q + 1.1) - headDrop + (frenzy ? 0.05 * Math.sin(t * 37 + this.ph3) * jit : 0);
      o.headTilt = 0.26 + 0.09 * tN * Math.sin(q + 2.0) - headDrop * 0.7 + (frenzy ? 0.05 * Math.sin(t * 41 + this.ph1) * jit : 0);
      o.jaw =
        (frenzy ? 0.64 : 0.5) +
        0.26 * tN * Math.sin(2 * q + 0.4 + this.ph1 + this.tWrithe) +
        (frenzy ? 0.08 * Math.sin(t * 47 + this.ph2) * jit : 0);
      o.shrugR = 0.02 - 0.035 * rR + 0.02 * Math.sin(pFR - 0.4);
      o.shrugL = -0.005 - 0.03 * rL + 0.02 * Math.sin(pFL - 0.4);
      const spanR = 0.1 * tQa * (0.85 + 0.3 * pref);
      const spanL = 0.16 * tQa * (0.85 + 0.25 * pref);
      const stretch = pref > 0.5 ? (pref - 0.5) * 2 : 0;
      const pulseR = stretch * 0.035 * Math.pow(Math.max(0, Math.cos(pFR - 0.45)), 6);
      const pulseL = stretch * 0.045 * Math.pow(Math.max(0, Math.cos(pFL - 0.45)), 6);
      this.shoulderAt(o, true);
      this.armTo(o, true, this.ikSx + 0.015 + spanR * (rR - 0.5) + pulseR, 0.026 + 0.065 * tQa * liftR);
      this.shoulderAt(o, false);
      this.armTo(o, false, this.ikSx + 0.015 + spanL * (rL - 0.5) + pulseL, 0.028 + 0.06 * tQa * liftL);
      const hR = 0.5 + 0.5 * Math.sin(pHR);
      const hL = 0.5 + 0.5 * Math.sin(pHL);
      const liftHR = Math.max(0, -Math.cos(pHR));
      const liftHL = Math.max(0, -Math.cos(pHL));
      const spanLegR = (frenzy ? 0.16 : 0.14) * tQa * (0.9 + 0.2 * pref);
      const spanLegL = (frenzy ? 0.16 : 0.14) * tQa * (1.1 - 0.2 * pref);
      this.legTo(o, true, o.rootX + P.hipWidth * 0.5 + 0.02 - spanLegR * hR, 0.018 + 0.075 * tQa * liftHR);
      this.legTo(o, false, o.rootX - P.hipWidth * 0.5 + 0.02 - spanLegL * hL, 0.018 + 0.075 * tQa * liftHL);
      if (frenzy) {
        o.rootY += 0.01 * Math.sin(t * 43 + this.ph3) * jit;
      }
    } else {
      const ta = (frenzy ? -0.24 : -0.19) + 0.025 * Math.sin(t * 3.4 + this.ph1) + this.tRoll * 0.01;
      o.rootY = P.pelvisY * 0.74 + this.tHipY + 0.01 * Math.sin(t * 3.0 + this.ph1);
      o.rootX = 0.014 * Math.sin(t * 2.6 + this.ph2) + this.tRoll * 0.006;
      o.torso = HALF_PI - ta;
      const headDrop = this.tHeadLift * 0.05;
      o.neck = 0.26 + 0.05 * tN * Math.sin(t * 3.8 + this.ph2) - headDrop;
      o.headTilt = 0.26 + 0.05 * tN * Math.sin(t * 3.6 + this.ph3) - headDrop * 0.7;
      o.jaw = 0.52 + 0.15 * tN * Math.sin(t * 4.6 + this.ph1 + this.tWrithe);
      o.shrugR = 0.0 + 0.015 * Math.sin(t * 3.7 + this.ph1);
      o.shrugL = -0.02 + 0.015 * Math.sin(t * 3.5 + this.ph2);
      const prefR = 0.06 + (pref - 0.5) * 0.05;
      const prefL = 0.07 + (pref - 0.5) * 0.05;
      this.shoulderAt(o, true);
      this.armTo(o, true, this.ikSx + prefR, 0.026);
      this.shoulderAt(o, false);
      this.armTo(o, false, this.ikSx + prefL, 0.028);
      this.legTo(o, true, o.rootX + P.hipWidth * 0.5 + 0.02 + 0.012 * Math.sin(t * 3.4), 0.018);
      this.legTo(o, false, o.rootX - P.hipWidth * 0.5 - 0.01 - 0.012 * Math.sin(t * 3.4), 0.018);
    }
  }

  /* --------------------------- crawl ------------------------------- */

  private poseCrawl(mv: boolean, g: number, t: number, o: RigPose, jit: number): void {
    const P = this.proportions;
    const low = clamp(P.pelvisY * 0.4, 0.14, 0.2) + this.tHipY * 0.5;
    const big = this.kind === 'brute' || this.kind === 'colossus';
    // Nearly horizontal torso, chest tilted just enough to let the arms brace on the floor.
    const tilt = (big ? 0.2 : this.kind === 'runner' ? 0.13 : 0.15) * (0.85 + 0.3 * this.tHunch);
    const tQa = this.tQuadAmp;
    const pref = this.tReachPref;
    const tN = this.tNeck;
    const hasL = this.armL;
    const hasR = this.armR;
    const single = hasL !== hasR;
    const pR = g;
    const pL = single ? g : g + PI;
    // Hands stay under / just ahead of the shoulders (no long spider reach).
    // The near arm (right) plants tighter so its elbow never digs through the floor.
    const baseR = -0.01 + (pref - 0.5) * 0.02;
    const spanR = (big ? 0.09 : this.kind === 'runner' ? 0.12 : 0.07) * tQa * (0.85 + 0.3 * pref);
    const baseL = 0.015 + (pref - 0.5) * 0.02;
    const spanL = (big ? 0.13 : this.kind === 'runner' ? 0.17 : 0.15) * tQa * (0.85 + 0.25 * pref);
    const stretch = pref > 0.5 ? (pref - 0.5) * 2 : 0;

    if (mv) {
      const rR = 0.5 + 0.5 * Math.cos(pR);
      const rL = 0.5 + 0.5 * Math.cos(pL);
      const liftR = Math.max(0, -Math.sin(pR));
      const liftL = Math.max(0, -Math.sin(pL));
      // Belly to the floor, surging forward on every pull stroke.
      o.rootY = low + 0.01 * this.tHunch * Math.sin(2 * g + 0.5) + 0.004 * Math.sin(t * 12 + this.ph1) * jit;
      o.rootX =
        0.065 * this.tSway * Math.sin(g - 1.0) +
        0.01 * this.tSway * Math.sin(2 * g + this.ph1) +
        (single ? (hasR ? -0.024 : 0.024) : 0) +
        this.tRoll * 0.004;
      // Single-arm crawl wrenches the whole torso sideways with every pull.
      const twist = single ? (hasR ? -1 : 1) * 0.08 * (0.85 + 0.3 * this.tWrithe) * Math.sin(g + 0.4) : 0;
      const ta = tilt + 0.07 * tQa * Math.sin(g + 0.3) + twist + this.tRoll * 0.02;
      o.torso = HALF_PI - ta;
      const headDrop = this.tHeadLift * 0.06;
      o.neck = 0.42 + 0.12 * tN * Math.sin(2 * g + 0.9 + this.ph1) + (single ? (hasR ? -0.16 : 0.16) : 0) - headDrop;
      o.headTilt = 0.3 + 0.12 * tN * Math.sin(2 * g + 2.0) + this.bias * 0.08 - headDrop * 0.7;
      o.jaw = 0.42 + 0.24 * tN * Math.sin(2 * g + 0.6 + this.ph2 + this.tWrithe * 1.2);
      if (hasR) {
        // Reach the hand forward under the shoulder, plant it, then claw it back as the elbow folds.
        const pulseR = stretch * 0.045 * Math.pow(Math.max(0, Math.cos(pR - 0.45)), 6);
        o.shrugR = (0.02 + (single ? 0.045 : 0.025) * Math.sin(pR - 0.4)) * this.tShrug;
        this.shoulderAt(o, true);
        this.armTo(o, true, this.ikSx + baseR + spanR * (rR - 0.5) + pulseR, 0.024 + 0.055 * tQa * liftR);
      } else {
        o.upperArmR = 0.95 + 0.06 * Math.sin(g);
        o.foreArmR = -1.7;
        o.shrugR = -0.06 + 0.01 * Math.sin(2 * g);
      }
      if (hasL) {
        const pulseL = stretch * 0.05 * Math.pow(Math.max(0, Math.cos(pL - 0.45)), 6);
        o.shrugL = (0.01 + (single ? 0.045 : 0.025) * Math.sin(pL - 0.4)) * this.tShrug;
        this.shoulderAt(o, false);
        this.armTo(o, false, this.ikSx + baseL + spanL * (rL - 0.5) + pulseL, 0.024 + 0.055 * tQa * liftL);
      } else {
        o.upperArmL = 0.9 + 0.06 * Math.sin(g + 0.5);
        o.foreArmL = -1.6;
        o.shrugL = -0.07 + 0.01 * Math.sin(2 * g + 1);
      }
      // Trailing leg stumps drag behind the pelvis.
      o.thighR = PI - 0.2 + 0.11 * Math.sin(2 * g + 0.4);
      o.shinR = PI - 0.02 + 0.08 * Math.sin(2 * g - 0.3);
      o.thighL = PI - 0.08 - 0.11 * Math.sin(2 * g + 0.4);
      o.shinL = PI + 0.08 + 0.07 * Math.sin(2 * g + 1.2);
    } else {
      // Planted crawl: chest low, hands braced under the shoulders, head grinding forward.
      o.rootY = low + 0.006 * this.tHunch * Math.sin(t * 3.1 + this.ph2);
      o.rootX = (single ? (hasR ? -0.024 : 0.024) : 0) + 0.01 * this.tSway * Math.sin(t * 2.1 + this.ph1) + this.tRoll * 0.004;
      const twist = single ? (hasR ? -1 : 1) * 0.07 : 0;
      const ta = tilt + twist + 0.025 * Math.sin(t * 2.6 + this.ph1) + this.tRoll * 0.02;
      o.torso = HALF_PI - ta;
      const headDrop = this.tHeadLift * 0.05;
      o.neck = 0.4 + (single ? (hasR ? -0.14 : 0.14) : 0) + 0.05 * tN * Math.sin(t * 2.8 + this.ph2) - headDrop;
      o.headTilt = 0.3 + this.bias * 0.08 + 0.06 * tN * Math.sin(t * 3.4 + this.ph3) - headDrop * 0.7;
      o.jaw = 0.44 + 0.16 * tN * Math.sin(t * 4.0 + this.ph1 + this.tWrithe);
      if (hasR) {
        o.shrugR = 0.01 - (single ? 0.015 : 0) + 0.015 * Math.sin(t * 3.0 + this.ph1);
        this.shoulderAt(o, true);
        this.armTo(
          o,
          true,
          this.ikSx + baseR + spanR * 0.08 + 0.008 * Math.sin(t * 3.2 + this.ph1),
          0.024 + 0.012 * Math.abs(Math.sin(t * 3.6 + this.ph2)),
        );
      } else {
        o.upperArmR = 0.95;
        o.foreArmR = -1.7;
        o.shrugR = -0.06;
      }
      if (hasL) {
        o.shrugL = 0 - (single ? 0.015 : 0) + 0.015 * Math.sin(t * 3.2 + this.ph2);
        this.shoulderAt(o, false);
        this.armTo(
          o,
          false,
          this.ikSx + baseL + spanL * 0.08 + 0.008 * Math.sin(t * 3.4 + this.ph2),
          0.024 + 0.012 * Math.abs(Math.sin(t * 3.8 + this.ph3)),
        );
      } else {
        o.upperArmL = 0.9;
        o.foreArmL = -1.6;
        o.shrugL = -0.07;
      }
      o.thighR = PI - 0.22 + 0.035 * Math.sin(t * 2.4);
      o.shinR = PI - 0.04 + 0.025 * Math.sin(t * 2.4 + 0.5);
      o.thighL = PI - 0.1 - 0.035 * Math.sin(t * 2.4);
      o.shinL = PI + 0.06 + 0.025 * Math.sin(t * 2.4 + 0.9);
    }
  }

  /** No arms & no legs: flat torso squirming with side-to-side roll, flailing jaw, minimal creep. */
  private poseWrithe(mv: boolean, t: number, o: RigPose, jit: number): void {
    const P = this.proportions;
    const low = clamp(P.pelvisY * 0.32, 0.12, 0.19);
    const ph1 = this.ph1;
    const ph2 = this.ph2;
    const ph3 = this.ph3;
    const tw = this.tWrithe;
    const wr = 0.8 + 0.5 * tw; // individual squirm amplitude 0.8..1.3
    // Slow lateral roll: torso tilts one way while neck/head/jaw whip the other.
    const roll = Math.sin(t * 1.35 + ph1 + tw * 3.1);
    // Flattened against the ground: small sideways writhe, almost no forward creep.
    o.rootX = (mv ? 0.024 : 0.01) * Math.sin(t * 1.9 + ph1) + 0.016 * roll + 0.012 * Math.sin(t * 4.6 + ph2) * jit + this.tRoll * 0.006;
    o.rootY = low + 0.012 * Math.sin(t * 3.3 + ph2) + 0.006 * Math.sin(t * 7.1 + ph1) * jit + this.tHipY * 0.25;
    o.torso = 1.46 + 0.16 * wr * Math.sin(t * 2.7 + ph1) + 0.1 * roll + 0.085 * Math.sin(t * 5.3 + ph3) * jit;
    // Head and jaw thrash wildly from side to side, snapping at the air/ground.
    o.neck = 0.24 + 0.42 * wr * Math.sin(t * 3.1 + ph2 + 1.0) - 0.16 * roll + 0.13 * Math.sin(t * 7.7 + ph1) * jit;
    o.headTilt = 0.18 + 0.38 * wr * Math.sin(t * 2.45 + ph3) + 0.14 * roll + 0.15 * Math.sin(t * 6.9 + ph2) * jit;
    o.jaw =
      0.55 + 0.42 * wr * Math.sin(t * 4.3 + ph1 + 0.5 + tw * 1.4) - 0.18 * roll + 0.14 * Math.sin(t * 9.1 + ph3 + 0.7) * jit;
    // Folded arm stumps and leg stumps grind along the ground.
    o.upperArmR = 0.45 + 0.4 * Math.sin(t * 2.9 + ph3);
    o.foreArmR = o.upperArmR - 1.1 - 0.25 * Math.sin(t * 3.7 + ph1);
    o.upperArmL = 0.25 + 0.4 * Math.sin(t * 3.2 + ph2);
    o.foreArmL = o.upperArmL - 1.0 - 0.25 * Math.sin(t * 3.9 + ph2);
    o.thighR = PI - 0.2 + 0.2 * Math.sin(t * 3.5 + ph1);
    o.shinR = PI + 0.05 + 0.14 * Math.sin(t * 4.1 + ph2);
    o.thighL = PI - 0.1 - 0.2 * Math.sin(t * 3.5 + ph1);
    o.shinL = PI + 0.1 + 0.14 * Math.sin(t * 4.4 + ph3);
    o.shrugL = -0.02 + 0.03 * Math.sin(t * 3.3 + ph1) + 0.02 * Math.sin(t * 5.0 + ph2) * jit;
    o.shrugR = -0.02 + 0.03 * Math.sin(t * 3.3 + ph1 + 1.3) + 0.02 * Math.sin(t * 5.0 + ph3) * jit;
  }

  /* --------------------------- drag -------------------------------- */

  private poseDrag(mv: boolean, g: number, t: number, o: RigPose, jit: number): void {
    const P = this.proportions;
    const pushR = this.legR;
    const hasAL = this.armL;
    const hasAR = this.armR;
    const armCount = (hasAL ? 1 : 0) + (hasAR ? 1 : 0);
    const single = armCount === 1;
    const missSign = pushR ? 1 : -1; // +1 = left leg missing, -1 = right leg missing
    const tSt = this.tStride;
    const tH = this.tHunch;
    const tN = this.tNeck;
    const tLp = this.tLimp;
    const tAS = this.tArmSwing;
    const gF = g + this.tFootPhase;

    if (mv) {
      const hop = Math.sin(gF);
      const up = Math.max(0, hop);
      const down = Math.max(0, -hop);
      // Lopsided one-legged hop: the remaining thick leg pushes off, then tucks as the body drags.
      o.rootY =
        P.pelvisY -
        0.05 +
        0.055 * tLp * up -
        0.035 * down +
        0.005 * Math.sin(2 * g + this.ph1) +
        0.004 * Math.sin(t * 11 + this.ph2) * jit;
      o.rootX = 0.06 * this.tSway * Math.sin(g - 0.35) + 0.016 * this.tSway * Math.sin(2 * g + this.ph2) + missSign * 0.015;
      o.torso = 0.36 + (tH - 1) * 0.12 + 0.17 * tH * Math.sin(g + 0.5) + missSign * 0.07 + this.bias * 0.05;
      o.neck = 0.2 + this.tNeckBias + 0.14 * tN * Math.sin(g - 0.8) + missSign * 0.11;
      o.headTilt = 0.28 + this.tNeckBias * 0.7 + 0.12 * tN * Math.sin(g + 0.6) + missSign * 0.08;
      o.jaw = 0.34 + 0.18 * tN * Math.sin(2 * g + 0.5 + this.ph1);

      // Remaining leg (IK): planted behind on the push, lifted and tucked forward while dragging.
      const hipX = o.rootX + (pushR ? P.hipWidth * 0.5 : -P.hipWidth * 0.5);
      const footX = hipX - 0.025 - 0.11 * tSt * up + 0.04 * tSt * down;
      const footY = 0.014 + 0.07 * tSt * down;
      if (pushR) {
        this.legTo(o, true, footX, footY);
        o.thighL = PI - 0.3 + 0.14 * Math.sin(g + 0.4);
        o.shinL = PI - 0.04 + 0.12 * Math.sin(g + 0.9);
      } else {
        this.legTo(o, false, footX, footY);
        o.thighR = PI - 0.3 + 0.14 * Math.sin(g + 0.4);
        o.shinR = PI - 0.04 + 0.12 * Math.sin(g + 0.9);
      }

      // Arms claw forward then rake back, alternating with the hop (bracing forward at chest height).
      const pR = g + 0.25;
      const pL = g + PI + 0.25;
      if (hasAR) {
        const claw = 0.5 + 0.5 * Math.cos(pR);
        o.upperArmR = lerp(-1.4, -0.55, claw);
        o.foreArmR = lerp(-2.1, 0.02, claw);
        o.shrugR = 0.01 + (single ? 0.07 : 0.035) * Math.sin(pR + 0.6) + 0.03 * claw;
      } else {
        o.upperArmR = 0.85;
        o.foreArmR = -1.75;
        o.shrugR = -0.06 + 0.012 * Math.sin(g);
      }
      if (hasAL) {
        const claw = 0.5 + 0.5 * Math.cos(pL);
        o.upperArmL = lerp(-1.5, -0.65, claw);
        o.foreArmL = lerp(-2.15, -0.02, claw);
        o.shrugL = 0.01 + (single ? 0.07 : 0.035) * Math.sin(pL + 0.6) + 0.03 * claw;
      } else {
        o.upperArmL = 0.8;
        o.foreArmL = -1.65;
        o.shrugL = -0.06 + 0.012 * Math.sin(g + 0.8);
      }
      if (single) {
        const sgn = hasAR ? 1 : -1;
        o.rootX += sgn * 0.016;
        o.torso += sgn * 0.1 * tAS * Math.sin(g + 0.3);
        o.neck += sgn * 0.07 * Math.sin(g + 0.9);
        if (hasAR) o.shrugR += sgn * 0.03 * Math.sin(g + 0.3);
        else o.shrugL += sgn * 0.03 * Math.sin(g + 0.3);
      }
    } else {
      o.rootY = P.pelvisY - 0.055 + 0.008 * tH * Math.sin(t * 2.4 + this.ph1);
      o.rootX = missSign * 0.018 + 0.012 * this.tSway * Math.sin(t * 1.9 + this.ph2);
      o.torso = 0.3 + (tH - 1) * 0.12 + missSign * 0.09 + this.bias * 0.05 + 0.045 * tH * Math.sin(t * 2.0 + this.ph1);
      o.neck = 0.22 + this.tNeckBias + missSign * 0.1 + 0.06 * tN * Math.sin(t * 1.7 + this.ph2);
      o.headTilt = 0.28 + this.tNeckBias * 0.7 + missSign * 0.06 + 0.06 * tN * Math.sin(t * 2.1 + this.ph3);
      o.jaw = 0.38 + 0.12 * tN * Math.sin(t * 3.3 + this.ph1);
      const hipX = o.rootX + (pushR ? P.hipWidth * 0.5 : -P.hipWidth * 0.5);
      if (pushR) {
        this.legTo(o, true, hipX + 0.01, 0.012);
        o.thighL = PI - 0.3 + 0.04 * Math.sin(t * 2.2);
        o.shinL = PI - 0.06 + 0.04 * Math.sin(t * 2.2 + 0.5);
      } else {
        this.legTo(o, false, hipX - 0.01, 0.012);
        o.thighR = PI - 0.3 + 0.04 * Math.sin(t * 2.2);
        o.shinR = PI - 0.06 + 0.04 * Math.sin(t * 2.2 + 0.5);
      }
      if (hasAR) {
        o.upperArmR = -0.55 + 0.09 * tAS * Math.sin(t * 3.0 + this.ph2);
        o.foreArmR = 0.02 + 0.11 * tAS * Math.sin(t * 3.4 + this.ph3);
        o.shrugR = 0.02 + 0.02 * Math.sin(t * 2.8 + this.ph1);
      } else {
        o.upperArmR = 0.85;
        o.foreArmR = -1.75;
        o.shrugR = -0.06;
      }
      if (hasAL) {
        o.upperArmL = -0.65 + 0.09 * tAS * Math.sin(t * 3.2 + this.ph3);
        o.foreArmL = -0.02 + 0.11 * tAS * Math.sin(t * 3.6 + this.ph1);
        o.shrugL = 0.018 + 0.02 * Math.sin(t * 2.9 + this.ph2);
      } else {
        o.upperArmL = 0.8;
        o.foreArmL = -1.65;
        o.shrugL = -0.06;
      }
      if (single) {
        const sgn = hasAR ? 1 : -1;
        o.rootX += sgn * 0.014;
        o.torso += sgn * 0.06;
        o.neck += sgn * 0.05;
      }
    }
  }

  /* -------------------------- actions ------------------------------ */

  /** Stunned: frozen twisted pose. Only a tiny tremble unless reducedMotion. */
  private poseStunned(loco: Locomotion, t: number, o: RigPose): void {
    const P = this.proportions;
    const giant = this.kind === 'colossus';
    const twist = (this.bias * 0.5 + 0.5 * Math.sin(this.ph2)) * 0.18;
    const flip = Math.sin(this.ph1 * 1.7 + 0.6) >= 0;

    if (loco === 'crawl') {
      o.rootY = clamp(P.pelvisY * 0.4, 0.14, 0.2) + 0.012;
      o.rootX = 0.02 * Math.sin(this.ph3);
      o.torso = 1.42 + twist;
      o.neck = -0.4 + 0.26 * Math.sin(this.ph1 + 0.4);
    } else if (loco === 'quad') {
      o.rootY = P.pelvisY * (giant ? 0.72 : 0.78) + 0.015;
      o.rootX = 0.022 * Math.sin(this.ph3);
      o.torso = 1.48 + twist * 0.8;
      o.neck = -0.34 + 0.26 * Math.sin(this.ph1 + 0.4);
    } else {
      const drag = loco === 'drag';
      o.rootY = P.pelvisY * (drag ? 0.86 : 0.93) - 0.012;
      o.rootX = 0.022 * Math.sin(this.ph3) + (drag ? (this.legR ? 0.024 : -0.024) : 0);
      o.torso = -0.24 + twist + (drag ? (this.legR ? 0.1 : -0.1) : 0);
      o.neck = 0.12 + 0.38 * Math.sin(this.ph1 + 0.4);
    }
    o.headTilt = 0.26 + 0.28 * Math.sin(this.ph2 + 1.0);
    o.jaw = clamp(0.88 + 0.1 * Math.sin(this.ph3), 0, 1);

    // One arm wrenched up over the head, the other folded backward behind the back.
    const upU = 1.22 + 0.2 * Math.sin(this.ph2);
    const upF = 2.38 + 0.22 * Math.sin(this.ph3);
    const bkU = 2.74 + 0.22 * Math.sin(this.ph1);
    const bkF = -2.55 + 0.28 * Math.sin(this.ph2 + 0.8);
    if (flip) {
      o.upperArmR = bkU;
      o.foreArmR = bkF;
      o.upperArmL = upU + 0.08;
      o.foreArmL = upF - 0.06;
      o.shrugR = 0.02 + 0.02 * Math.sin(this.ph1);
      o.shrugL = 0.085 + 0.02 * Math.sin(this.ph2);
    } else {
      o.upperArmR = upU;
      o.foreArmR = upF;
      o.upperArmL = bkU;
      o.foreArmL = bkF;
      o.shrugR = 0.085 + 0.02 * Math.sin(this.ph1);
      o.shrugL = 0.02 + 0.02 * Math.sin(this.ph2);
    }

    if (loco === 'crawl') {
      o.thighR = PI - 0.18 + 0.11 * Math.sin(this.ph1);
      o.shinR = PI + 0.06 + 0.09 * Math.sin(this.ph2);
      o.thighL = PI - 0.08 - 0.11 * Math.sin(this.ph1);
      o.shinL = PI + 0.12 + 0.09 * Math.sin(this.ph3);
    } else if (loco === 'quad') {
      o.thighR = DOWN + 0.26 + 0.05 * Math.sin(this.ph1);
      o.shinR = o.thighR - 1.25;
      o.thighL = DOWN + 0.05 + 0.05 * Math.sin(this.ph2);
      o.shinL = o.thighL - 1.0;
    } else if (loco === 'drag') {
      if (this.legR && this.legL) {
        o.thighR = DOWN + 0.12;
        o.shinR = o.thighR - 0.46;
        o.thighL = DOWN + 0.46;
        o.shinL = DOWN - 0.4;
      } else if (this.legR) {
        o.thighR = DOWN + 0.12;
        o.shinR = o.thighR - 0.46;
        o.thighL = PI - 0.28;
        o.shinL = PI - 0.04;
      } else {
        o.thighL = DOWN + 0.12;
        o.shinL = o.thighL - 0.46;
        o.thighR = PI - 0.28;
        o.shinR = PI - 0.04;
      }
    } else if (this.legR && this.legL) {
      // One leg hooked high across the other, knee locked over the shin.
      const crossR = Math.sin(this.ph1 * 1.3 + 0.2) >= 0;
      if (crossR) {
        o.thighR = DOWN + 0.02;
        o.shinR = o.thighR - 0.3;
        o.thighL = DOWN + 0.5;
        o.shinL = DOWN - 0.44;
      } else {
        o.thighL = DOWN + 0.02;
        o.shinL = o.thighL - 0.3;
        o.thighR = DOWN + 0.5;
        o.shinR = DOWN - 0.44;
      }
    } else if (this.legR) {
      o.thighR = DOWN + 0.1;
      o.shinR = o.thighR - 0.36;
      o.thighL = PI - 0.28;
      o.shinL = PI - 0.04;
    } else if (this.legL) {
      o.thighL = DOWN + 0.1;
      o.shinL = o.thighL - 0.36;
      o.thighR = PI - 0.28;
      o.shinR = PI - 0.04;
    } else {
      o.thighR = PI - 0.2;
      o.shinR = PI;
      o.thighL = PI - 0.1;
      o.shinL = PI + 0.1;
    }

    // Minimal tremble; completely frozen under reducedMotion.
    if (!this.reducedMotion) {
      const tr = 0.007 * Math.sin(t * 46 + this.ph1 * 5);
      const tr2 = 0.007 * Math.sin(t * 53 + this.ph2 * 5);
      o.torso += tr;
      o.neck += tr2;
      o.headTilt += 0.006 * Math.sin(t * 61 + this.ph3 * 4);
      o.jaw += 0.012 * Math.sin(t * 57 + this.ph1 * 3);
      o.upperArmR += tr2 * 1.4;
      o.upperArmL += 0.006 * Math.sin(t * 49 + this.ph2 * 4);
      o.shrugR += tr * 0.5;
      o.shrugL += tr2 * 0.5;
    }
  }

  /** Scream pose: back arched, neck thrown back, jaw fully dislocated, arms flung back. */
  private poseScream(loco: Locomotion, t: number, _jit: number, o: RigPose): void {
    const P = this.proportions;
    const shake = (this.reducedMotion ? 0.004 : 0.018) * this.inten;
    const sh1 = Math.sin(t * 39 + this.ph1);
    const sh2 = Math.sin(t * 45 + this.ph2);
    const sh3 = Math.sin(t * 51 + this.ph3);
    const amp = this.reducedMotion ? 1 : 2.5;

    if (loco === 'crawl') {
      const low = clamp(P.pelvisY * 0.4, 0.14, 0.2);
      o.rootX = -0.025 + 0.012 * Math.sin(t * 2.2 + this.ph1);
      o.rootY = low + 0.012 + 0.004 * sh2 * amp;
      // Chest reared up off the floor, head wrenched back, arms flung wide behind.
      o.torso = 0.84 + 0.04 * Math.sin(t * 2.5 + this.ph1) + shake * 0.6 * sh1;
      o.neck = -0.72 + 0.06 * Math.sin(t * 2.9 + this.ph2) + shake * sh2;
      o.headTilt = -0.34 + 0.06 * Math.sin(t * 3.3 + this.ph3);
      o.jaw = 1;
      o.upperArmR = 2.95 + 0.07 * Math.sin(t * 3.1 + this.ph2) + shake * sh1;
      o.foreArmR = 3.02 + 0.07 * Math.sin(t * 3.5 + this.ph3);
      o.upperArmL = -3.05 + 0.07 * Math.sin(t * 3.0 + this.ph1);
      o.foreArmL = -2.86 + 0.07 * Math.sin(t * 3.4 + this.ph2);
      o.shrugR = 0.09 + 0.018 * sh2;
      o.shrugL = 0.08 + 0.018 * sh3;
      o.thighR = PI - 0.24;
      o.shinR = PI - 0.02;
      o.thighL = PI - 0.05;
      o.shinL = PI + 0.08;
    } else if (loco === 'quad') {
      // Front half rears high while the hind legs stay braced and arms are flung back like wings.
      o.rootX = -0.055 + 0.018 * Math.sin(t * 2.7 + this.ph2);
      o.rootY = P.pelvisY * 0.86 + 0.02 + 0.006 * sh1 * amp;
      o.torso = 0.46 + 0.06 * Math.sin(t * 2.6 + this.ph1) + shake * sh2;
      o.neck = -0.68 + 0.08 * Math.sin(t * 3.2 + this.ph2) + shake * sh3;
      o.headTilt = -0.34 + 0.07 * Math.sin(t * 3.6 + this.ph1);
      o.jaw = 1;
      o.upperArmR = 2.2 + 0.12 * Math.sin(t * 2.9 + this.ph2) + shake * sh1;
      o.foreArmR = 2.98 + 0.1 * Math.sin(t * 3.2 + this.ph3);
      o.upperArmL = 2.96 + 0.12 * Math.sin(t * 3.0 + this.ph1);
      o.foreArmL = 1.96 + 0.12 * Math.sin(t * 3.4 + this.ph2);
      o.shrugR = 0.1 + 0.018 * sh2;
      o.shrugL = 0.09 + 0.018 * sh3;
      o.thighR = DOWN - 0.22 + 0.03 * Math.sin(t * 4 + this.ph1);
      o.shinR = o.thighR - 0.38;
      o.thighL = DOWN + 0.26 - 0.03 * Math.sin(t * 4 + this.ph2);
      o.shinL = o.thighL - 0.7;
    } else {
      const drag = loco === 'drag';
      o.rootX = -0.055 + 0.014 * Math.sin(t * 2.9 + this.ph2);
      o.rootY = P.pelvisY + 0.028 + 0.007 * sh1 * amp + (drag ? -0.085 : 0);
      // Back broken backward, long neck thrown back, arms flung wide behind the body.
      o.torso = -0.54 - 0.09 * this.bias + 0.05 * Math.sin(t * 3.0 + this.ph1) + shake * sh1;
      o.neck = -0.74 + 0.07 * Math.sin(t * 3.5 + this.ph2) + shake * 1.2 * sh2;
      o.headTilt = -0.36 + 0.06 * Math.sin(t * 3.8 + this.ph3);
      o.jaw = 1;
      o.upperArmR = 2.68 + 0.11 * Math.sin(t * 3.0 + this.ph2) + shake * sh1;
      o.foreArmR = 3.0 + 0.09 * Math.sin(t * 3.3 + this.ph3);
      o.upperArmL = -3.08 + 0.11 * Math.sin(t * 2.8 + this.ph1);
      o.foreArmL = -2.76 + 0.09 * Math.sin(t * 3.1 + this.ph2);
      o.shrugR = 0.12 + 0.018 * sh2;
      o.shrugL = 0.09 + 0.018 * sh3;
      if (drag) {
        if (this.legR) {
          o.thighR = DOWN + 0.14;
          o.shinR = o.thighR - 0.42;
          o.thighL = PI - 0.3;
          o.shinL = PI - 0.04;
        } else {
          o.thighL = DOWN + 0.14;
          o.shinL = o.thighL - 0.42;
          o.thighR = PI - 0.3;
          o.shinR = PI - 0.04;
        }
      } else {
        o.thighR = DOWN + 0.14;
        o.shinR = DOWN - 0.18;
        o.thighL = DOWN - 0.18;
        o.shinL = DOWN - 0.36;
      }
    }
  }

  /** Barricade assault overlay applied to the current (idle) locomotion base. */
  private applyAttack(plan: RigPlan, t: number, o: RigPose): void {
    const c = clamp(this.attackCycle, 0, 1);
    // Wind-up 0..0.36, snap strike 0.36..0.58, held impact/grind 0.58..0.92, recover 0.92..1.
    const cWind = 0.36;
    const cHit = 0.58;
    const cHold = 0.92;
    const wind = c < cWind ? 1 - Math.pow(1 - c / cWind, 3) : c < cHit ? 1 - smooth01((c - cWind) / (cHit - cWind)) : 0;
    const strike =
      c < cWind ? 0 : c < cHit ? smooth01((c - cWind) / (cHit - cWind)) : c < cHold ? 1 : 1 - smooth01((c - cHold) / (1 - cHold));
    const grind = c >= cHit && c < cHold ? 1 - (c - cHit) / (cHold - cHit) : 0;

    let style: AttackStyle = plan.attackStyle;
    if (style !== 'forehead' && style !== 'bite' && style !== 'elbow' && style !== 'jaw' && style !== 'slam') style = 'bite';
    // Guard: never favour a missing arm; fall back to head-based attacks.
    if (style === 'elbow' && this.armN === 0) style = 'bite';
    else if (style === 'slam' && this.armN < 2) style = this.armN >= 1 ? 'forehead' : 'bite';

    if (wind <= 0 && strike <= 0 && grind <= 0) return;

    // A low quadruped / crawler is already pitched down with hands braced on the floor:
    // keep the same dramatic head/neck/arm swing but scale torso/hip travel so the body
    // rocks over its planted limbs instead of diving through the ground.
    const lowBase = this.modeLoco === 'quad' || this.modeLoco === 'crawl';
    const tScale = lowBase ? 0.2 : 1;
    const yScale = lowBase ? 0.3 : 1;
    const baseRootX = o.rootX;

    if (style === 'forehead') {
      // Rear far back on the haunches, then slam forehead/teeth down-forward.
      o.torso += (-0.5 * wind + 0.85 * strike) * tScale;
      o.neck += -0.55 * wind + 0.9 * strike;
      o.headTilt += -0.42 * wind + 0.72 * strike;
      o.jaw = lerp(lerp(o.jaw, 0.9, wind), 0.18, strike);
      o.rootX += -0.08 * wind + 0.24 * strike;
      o.rootY += (0.05 * wind - 0.07 * strike) * yScale;
      o.upperArmR += -0.45 * wind - 0.45 * strike;
      o.foreArmR += -0.3 * wind - 0.25 * strike;
      o.upperArmL += -0.4 * wind - 0.5 * strike;
      o.foreArmL += -0.25 * wind - 0.3 * strike;
      o.shrugR += 0.05 * wind + 0.07 * strike;
      o.shrugL += 0.04 * wind + 0.06 * strike;
    } else if (style === 'bite') {
      // Gape wide, lunge the whole head forward, snap shut on the barricade.
      o.torso += (-0.24 * wind + 0.44 * strike) * tScale;
      o.neck += -0.38 * wind + 0.72 * strike;
      o.headTilt += -0.24 * wind + 0.32 * strike;
      o.jaw = lerp(lerp(o.jaw, 0.99, wind), 0.04, strike);
      o.rootX += -0.055 * wind + 0.19 * strike;
      o.rootY += (0.03 * wind - 0.045 * strike) * yScale;
      o.upperArmR += -0.32 * wind - 0.38 * strike;
      o.upperArmL += -0.3 * wind - 0.45 * strike;
      o.foreArmR += -0.14 * wind - 0.18 * strike;
      o.foreArmL += -0.14 * wind - 0.18 * strike;
      o.shrugR += 0.04 * wind + 0.045 * strike;
      o.shrugL += 0.035 * wind + 0.045 * strike;
    } else if (style === 'elbow') {
      // Hoist the swollen arm high overhead, then drive the elbow spike down-forward.
      // If the brute lost its huge right arm, the remaining left arm takes over.
      const useLeftArm = !this.armR && this.armL;
      o.torso += (-0.38 * wind + 0.64 * strike) * tScale;
      o.neck += -0.2 * wind + 0.42 * strike;
      o.headTilt += -0.08 * wind + 0.26 * strike;
      o.jaw = lerp(lerp(o.jaw, 0.75, wind), 0.3, strike);
      o.rootX += -0.065 * wind + 0.215 * strike;
      o.rootY += (0.055 * wind - 0.075 * strike) * yScale;
      if (useLeftArm) {
        o.upperArmL = lerp(lerp(o.upperArmL, 2.28, wind), -1.0, strike);
        o.foreArmL = lerp(lerp(o.foreArmL, 2.96, wind), -2.0, strike);
        o.shrugL += 0.11 * wind - 0.03 * strike;
        o.upperArmR += -0.36 * wind + 0.42 * strike;
        o.foreArmR += -0.12 * wind + 0.3 * strike;
        o.shrugR += -0.035 * wind + 0.025 * strike;
      } else {
        o.upperArmR = lerp(lerp(o.upperArmR, 2.28, wind), -1.0, strike);
        o.foreArmR = lerp(lerp(o.foreArmR, 2.96, wind), -2.0, strike);
        o.upperArmL += -0.36 * wind + 0.42 * strike;
        o.foreArmL += -0.12 * wind + 0.3 * strike;
        o.shrugR += 0.11 * wind - 0.03 * strike;
        o.shrugL += -0.035 * wind + 0.025 * strike;
      }
    } else if (style === 'jaw') {
      // Unhinge the jaw, whip the long neck forward, clamp down hard.
      o.torso += (-0.34 * wind + 0.48 * strike) * tScale;
      o.neck += -0.72 * wind + 1.28 * strike;
      o.headTilt += -0.32 * wind + 0.42 * strike;
      o.jaw = lerp(lerp(o.jaw, 1, wind), 0.06, strike);
      o.rootX += -0.075 * wind + 0.175 * strike;
      o.rootY += (0.035 * wind - 0.05 * strike) * yScale;
      o.upperArmR += 0.38 * wind - 0.68 * strike;
      o.foreArmR += 0.26 * wind - 0.32 * strike;
      o.upperArmL += 0.36 * wind - 0.62 * strike;
      o.foreArmL += 0.24 * wind - 0.26 * strike;
      o.shrugR += 0.065 * wind - 0.03 * strike;
      o.shrugL += 0.06 * wind - 0.03 * strike;
    } else {
      // slam: both arms hoisted overhead, then crushed straight down with the whole body.
      o.torso += (-0.42 * wind + 0.8 * strike) * tScale;
      o.neck += -0.3 * wind + 0.5 * strike;
      o.headTilt += -0.14 * wind + 0.3 * strike;
      o.jaw = lerp(lerp(o.jaw, 0.85, wind), 0.35, strike);
      o.rootX += -0.075 * wind + 0.24 * strike;
      o.rootY += (0.085 * wind - 0.1 * strike) * yScale;
      o.shrugL += 0.11 * wind - 0.05 * strike;
      o.shrugR += 0.11 * wind - 0.05 * strike;
      if (lowBase) {
        // Biped-style overhead arms would punch through the floor from a low crouch, so the
        // quadruped colossus raises both fists high and slams them down on the floor ahead.
        const bl = clamp(strike, 0, 1);
        this.shoulderAt(o, true);
        this.armTo(o, true, this.ikSx + lerp(0.06, 0.32, bl), lerp(this.ikSy + 0.6, 0.03, bl));
        this.shoulderAt(o, false);
        this.armTo(o, false, this.ikSx + lerp(0.08, 0.26, bl), lerp(this.ikSy + 0.58, 0.03, bl));
      } else {
        o.upperArmL = lerp(lerp(o.upperArmL, 2.34, wind), -1.05, strike);
        o.foreArmL = lerp(lerp(o.foreArmL, 2.72, wind), -1.32, strike);
        o.upperArmR = lerp(lerp(o.upperArmR, 2.16, wind), -0.95, strike);
        o.foreArmR = lerp(lerp(o.foreArmR, 2.56, wind), -1.28, strike);
      }
    }

    if (grind > 0) {
      const gs = 0.045 * grind * (this.reducedMotion ? 0.35 : 1);
      o.torso += gs * Math.sin(t * 67 + this.ph1);
      o.neck += gs * Math.sin(t * 73 + this.ph2);
      o.upperArmR += gs * 1.8 * Math.sin(t * 59 + this.ph3);
      o.upperArmL -= gs * 1.6 * Math.sin(t * 57 + this.ph1);
      o.foreArmR += gs * Math.sin(t * 61 + this.ph2);
      o.foreArmL -= gs * Math.sin(t * 65 + this.ph3);
      o.jaw += 0.1 * grind * Math.sin(t * 81 + this.ph2);
      o.rootX += 0.018 * grind * Math.sin(t * 63 + this.ph2);
      o.rootY += 0.012 * grind * Math.sin(t * 71 + this.ph1);
    }

    // Keep braced quadruped/crawler limbs planted on the floor while the body rocks and
    // lunges over them. Contact points slide along the floor with the forward lunge
    // (carryX), keeping joint angles continuous so the spring-smoothed hands never dive.
    if (lowBase) {
      const carryX = o.rootX - baseRootX;
      // Braced hands stay on the floor and slide with the lunge; arms re-brace through IK
      // (which slides hands under the shoulders when the chest drops very low).
      if (style !== 'elbow' && style !== 'slam') {
        if (this.armR) this.armTo(o, true, this.handRx + carryX, this.handRy);
        if (this.armL) this.armTo(o, false, this.handLx + carryX, this.handLy);
      }
      if (this.legR) this.legTo(o, true, this.footRx + carryX, this.footRy);
      if (this.legL) this.legTo(o, false, this.footLx + carryX, this.footLy);
    }
  }
}
