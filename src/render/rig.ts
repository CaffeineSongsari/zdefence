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

const RIG_PROPORTIONS_TABLE: Record<EnemyType, RigProportions> = {
  // Hunched baseline: left shoulder dislocated & drooping, crooked frame.
  walker: {
    torsoLength: 0.3,
    neckLength: 0.095,
    headSize: 0.175,
    shoulderWidth: 0.055,
    hipWidth: 0.12,
    upperArmL: 0.195,
    foreArmL: 0.18,
    upperArmR: 0.205,
    foreArmR: 0.19,
    thighL: 0.21,
    shinL: 0.205,
    thighR: 0.21,
    shinR: 0.205,
    armWidthL: 0.058,
    armWidthR: 0.062,
    legWidthL: 0.075,
    legWidthR: 0.075,
    torsoWidth: 0.21,
    headWidth: 0.155,
    pelvisY: 0.42,
    shoulderLiftL: -0.08,
    shoulderLiftR: 0.012,
    nominalHeight: 0.42 + 0.3 + 0.095 + 0.175,
  },
  // Small torso/head, long spidery forearms (hands hang below the knees), springy legs.
  runner: {
    torsoLength: 0.25,
    neckLength: 0.08,
    headSize: 0.145,
    shoulderWidth: 0.05,
    hipWidth: 0.095,
    upperArmL: 0.2,
    foreArmL: 0.325,
    upperArmR: 0.2,
    foreArmR: 0.325,
    thighL: 0.225,
    shinL: 0.225,
    thighR: 0.225,
    shinR: 0.225,
    armWidthL: 0.05,
    armWidthR: 0.05,
    legWidthL: 0.062,
    legWidthR: 0.062,
    torsoWidth: 0.155,
    headWidth: 0.12,
    pelvisY: 0.4,
    shoulderLiftL: 0.008,
    shoulderLiftR: -0.006,
    nominalHeight: 0.4 + 0.25 + 0.08 + 0.145,
  },
  // Asymmetric hulk: swollen right arm & shoulder, huge chest, heavy legs.
  brute: {
    torsoLength: 0.46,
    neckLength: 0.075,
    headSize: 0.175,
    shoulderWidth: 0.085,
    hipWidth: 0.15,
    upperArmL: 0.215,
    foreArmL: 0.2,
    upperArmR: 0.36,
    foreArmR: 0.34,
    thighL: 0.27,
    shinL: 0.25,
    thighR: 0.28,
    shinR: 0.26,
    armWidthL: 0.07,
    armWidthR: 0.125,
    legWidthL: 0.11,
    legWidthR: 0.125,
    torsoWidth: 0.36,
    headWidth: 0.15,
    pelvisY: 0.54,
    shoulderLiftL: -0.025,
    shoulderLiftR: 0.065,
    nominalHeight: 0.54 + 0.46 + 0.075 + 0.175,
  },
  // Long neck, thin torso, oversized jaw-heavy head, raised tense shoulders.
  screamer: {
    torsoLength: 0.27,
    neckLength: 0.22,
    headSize: 0.21,
    shoulderWidth: 0.05,
    hipWidth: 0.105,
    upperArmL: 0.19,
    foreArmL: 0.185,
    upperArmR: 0.19,
    foreArmR: 0.185,
    thighL: 0.21,
    shinL: 0.21,
    thighR: 0.21,
    shinR: 0.21,
    armWidthL: 0.048,
    armWidthR: 0.048,
    legWidthL: 0.06,
    legWidthR: 0.06,
    torsoWidth: 0.145,
    headWidth: 0.19,
    pelvisY: 0.42,
    shoulderLiftL: 0.022,
    shoulderLiftR: 0.028,
    nominalHeight: 0.42 + 0.27 + 0.22 + 0.21,
  },
  // Fused colossus: massive torso/arms/legs, slightly larger head & neck.
  colossus: {
    torsoLength: 0.58,
    neckLength: 0.13,
    headSize: 0.23,
    shoulderWidth: 0.1,
    hipWidth: 0.2,
    upperArmL: 0.35,
    foreArmL: 0.35,
    upperArmR: 0.37,
    foreArmR: 0.36,
    thighL: 0.34,
    shinL: 0.31,
    thighR: 0.34,
    shinR: 0.31,
    armWidthL: 0.145,
    armWidthR: 0.16,
    legWidthL: 0.17,
    legWidthR: 0.18,
    torsoWidth: 0.52,
    headWidth: 0.2,
    pelvisY: 0.64,
    shoulderLiftL: 0.03,
    shoulderLiftR: 0.04,
    nominalHeight: 0.64 + 0.58 + 0.13 + 0.23,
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
  p.torso = clampFinite(p.torso, -0.8, 1.62, 0);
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
  walker: 4.9,
  runner: 9.5,
  brute: 3.1,
  screamer: 4.4,
  colossus: 2.35,
};
const QUAD_CADENCE: Record<EnemyType, number> = {
  walker: 9.8,
  runner: 12.5,
  brute: 6.2,
  screamer: 9.0,
  colossus: 4.1,
};
const DRAG_CADENCE: Record<EnemyType, number> = {
  walker: 5.2,
  runner: 7.5,
  brute: 3.8,
  screamer: 5.0,
  colossus: 2.8,
};
const CRAWL_CADENCE: Record<EnemyType, number> = {
  walker: 3.4,
  runner: 5.4,
  brute: 2.6,
  screamer: 3.2,
  colossus: 2.0,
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
    this.gaitClock = this.phase;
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
    switch (this.modeLoco) {
      case 'quad': {
        let c = QUAD_CADENCE[t];
        if (t === 'colossus' && this.bossPhase >= 3) c *= 1.3;
        else if (t === 'runner' && this.enraged) c *= 1.12;
        return c;
      }
      case 'crawl':
        return this.modeWrithe ? 1 : CRAWL_CADENCE[t];
      case 'drag':
        return DRAG_CADENCE[t];
      default:
        return BIPED_CADENCE[t];
    }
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

  /* --------------------------- biped ------------------------------- */

  private poseBiped(type: EnemyType, mv: boolean, g: number, t: number, o: RigPose, jit: number): void {
    const P = this.proportions;
    const ph1 = this.ph1;
    const ph2 = this.ph2;
    const ph3 = this.ph3;
    const bias = this.bias;

    if (type === 'walker') {
      if (mv) {
        const s = Math.sin(g);
        const c = Math.cos(g);
        const s2 = Math.sin(2 * g + 0.4);
        // Uneven stride: right leg strides with clear knee lift, left leg drags with a stiff knee.
        const swing = Math.max(0, Math.cos(g - 0.25));
        o.thighR = DOWN + 0.36 * s;
        o.shinR = o.thighR - (0.1 + 0.95 * swing);
        o.thighL = DOWN - 0.22 * s - 0.05;
        o.shinL = o.thighL - (0.14 + 0.28 * Math.max(0, -Math.cos(g - 0.25)));
        // Limp: dips hard when weight lands on the bad left leg.
        o.rootY =
          P.pelvisY - 0.035 + 0.022 * Math.cos(2 * g + 0.5) - 0.032 * Math.max(0, c) + 0.006 * Math.sin(t * 9 + ph1) * jit;
        o.rootX = -0.012 + 0.032 * Math.cos(g) + 0.014 * s2;
        o.torso = 0.17 + bias * 0.04 + 0.11 * Math.sin(g - 0.6) + 0.04 * s2;
        o.neck = 0.22 + bias * 0.09 + 0.09 * Math.sin(g - 1.2) + 0.07 * Math.sin(2 * g + 0.9) + 0.03 * Math.sin(t * 11 + ph2) * jit;
        o.headTilt = 0.17 + bias * 0.08 + 0.09 * Math.sin(g + 1.4);
        o.jaw = 0.18 + 0.08 * Math.sin(2 * g + 0.5 + ph1) + 0.03 * Math.sin(t * 13 + ph3) * jit;
        // Right arm swings; left (dislocated) arm dangles and lags.
        o.upperArmR = DOWN - 0.06 - 0.28 * s;
        o.foreArmR = o.upperArmR + 0.34 + 0.16 * Math.sin(g + 0.5);
        o.upperArmL = DOWN - 0.12 + 0.07 * Math.sin(g - 0.8) + 0.03 * Math.sin(t * 7 + ph2) * jit;
        o.foreArmL = DOWN + 0.16 + 0.08 * Math.sin(2 * g + 1.9 + ph1);
        o.shrugL = -0.016 + 0.018 * Math.sin(2 * g + 0.2) + 0.01 * Math.sin(t * 8 + ph3) * jit;
        o.shrugR = 0.014 + 0.024 * Math.sin(g + 0.4);
      } else {
        const sway = Math.sin(t * 1.7 + ph1);
        o.rootX = -0.008 + 0.008 * sway;
        o.rootY = P.pelvisY - 0.012 + 0.006 * Math.sin(t * 2.1 + ph2);
        o.torso = 0.11 + bias * 0.05 + 0.03 * sway;
        o.neck = 0.22 + bias * 0.08 + 0.05 * Math.sin(t * 1.3 + ph2);
        o.headTilt = 0.12 + bias * 0.06 + 0.05 * Math.sin(t * 1.1 + ph3);
        o.jaw = 0.16 + 0.07 * Math.sin(t * 2.6 + ph1);
        o.upperArmL = DOWN - 0.1 + 0.04 * Math.sin(t * 1.9 + ph2);
        o.foreArmL = DOWN + 0.16 + 0.06 * Math.sin(t * 1.6 + ph3);
        o.upperArmR = DOWN + 0.05 + 0.05 * Math.sin(t * 1.8 + ph1);
        o.foreArmR = DOWN + 0.28 + 0.08 * Math.sin(t * 1.5 + ph2);
        o.thighR = DOWN + 0.03;
        o.shinR = o.thighR - 0.08;
        o.thighL = DOWN - 0.02;
        o.shinL = o.thighL - 0.14;
        o.shrugL = -0.012 + 0.008 * Math.sin(t * 2.2 + ph1);
        o.shrugR = 0.012 + 0.008 * Math.sin(t * 2.0 + ph2);
      }
      return;
    }

    if (type === 'runner') {
      // Armless fallback only: frantic, jittery sprinting biped.
      if (mv) {
        const s = Math.sin(g);
        const c = Math.cos(g);
        const bounce = Math.abs(s);
        o.thighR = DOWN + 0.58 * s;
        o.shinR = o.thighR - (0.3 + 0.9 * Math.max(0, c));
        o.thighL = DOWN - 0.58 * s;
        o.shinL = o.thighL - (0.3 + 0.9 * Math.max(0, -c));
        o.rootY = P.pelvisY + 0.015 + 0.045 * bounce + 0.005 * Math.sin(t * 15 + ph1) * jit;
        o.rootX = 0.018 * Math.sin(2 * g + ph2);
        o.torso = 0.42 + bias * 0.05 + 0.08 * Math.sin(2 * g + 0.5) + 0.04 * Math.sin(g);
        o.neck = 0.24 + bias * 0.07 + 0.1 * Math.sin(2 * g + 1.1);
        o.headTilt = 0.1 + 0.09 * Math.sin(2 * g + 2.0 + ph2);
        o.jaw = 0.28 + 0.12 * Math.sin(2 * g + 0.4 + ph1);
        o.upperArmR = DOWN - 0.82 + 0.14 * Math.sin(2 * g + 0.3);
        o.foreArmR = o.upperArmR - 0.22;
        o.upperArmL = DOWN - 0.7 - 0.14 * Math.sin(2 * g + 0.3);
        o.foreArmL = o.upperArmL - 0.2;
        o.shrugL = 0.016 + 0.02 * Math.sin(2 * g + 0.8);
        o.shrugR = 0.024 + 0.02 * Math.sin(2 * g + 1.6);
      } else {
        o.rootY = P.pelvisY - 0.03 + 0.008 * Math.sin(t * 3.1 + ph1);
        o.rootX = 0.01 * Math.sin(t * 2.4 + ph2);
        o.torso = 0.3 + bias * 0.06 + 0.05 * Math.sin(t * 2.7 + ph1);
        o.neck = 0.05 + bias * 0.06 + 0.08 * Math.sin(t * 3.4 + ph2);
        o.headTilt = 0.08 + 0.07 * Math.sin(t * 3.0 + ph3);
        o.jaw = 0.25 + 0.1 * Math.sin(t * 4.2 + ph1);
        o.upperArmR = DOWN - 0.85 + 0.08 * Math.sin(t * 3.2 + ph1);
        o.foreArmR = o.upperArmR - 0.2;
        o.upperArmL = DOWN - 0.75 + 0.08 * Math.sin(t * 3.0 + ph2);
        o.foreArmL = o.upperArmL - 0.25;
        o.thighR = DOWN + 0.22 + 0.04 * Math.sin(t * 3.3 + ph1);
        o.shinR = o.thighR - 0.52;
        o.thighL = DOWN + 0.05 - 0.04 * Math.sin(t * 3.3 + ph1);
        o.shinL = o.thighL - 0.4;
        o.shrugL = 0.02 + 0.015 * Math.sin(t * 3.6 + ph2);
        o.shrugR = 0.025 + 0.015 * Math.sin(t * 3.3 + ph1);
      }
      return;
    }

    if (type === 'brute') {
      if (mv) {
        const s = Math.sin(g);
        const c = Math.cos(g);
        const cs = Math.cos(g - 0.2);
        o.thighR = DOWN + 0.05 + 0.32 * s;
        o.shinR = o.thighR - (0.2 + 0.8 * Math.max(0, cs));
        o.thighL = DOWN + 0.05 - 0.32 * s;
        o.shinL = o.thighL - (0.2 + 0.8 * Math.max(0, -cs));
        o.rootY =
          P.pelvisY - 0.03 + 0.03 * Math.abs(s) - 0.025 * Math.max(0, c) + 0.008 * Math.sin(t * 8 + ph1) * jit;
        o.rootX = 0.028 * Math.sin(g) + 0.018 * Math.sin(2 * g + ph2);
        // Heavy forward-leaning stomp; torso lurches with each plant.
        o.torso = 0.52 + bias * 0.04 + 0.1 * Math.sin(2 * g + 0.4) + 0.05 * Math.sin(g - 0.3);
        o.neck = -0.24 + bias * 0.06 + 0.1 * Math.sin(2 * g - 0.5 + ph2);
        o.headTilt = 0.1 + 0.08 * Math.sin(2 * g + 1.0);
        o.jaw = 0.26 + 0.09 * Math.sin(2 * g + 0.6 + ph1);
        // Oversized right arm drags with a heavy lag; left arm counterbalances.
        o.upperArmR = DOWN - 0.28 - 0.22 * Math.sin(g - 0.9);
        o.foreArmR = DOWN - 0.02 - 0.12 * Math.sin(g - 1.3);
        o.upperArmL = DOWN - 0.05 + 0.34 * Math.sin(g);
        o.foreArmL = o.upperArmL + 0.48 + 0.16 * Math.sin(g + 0.4);
        o.shrugR = 0.035 + 0.03 * Math.sin(g - 0.5);
        o.shrugL = -0.005 + 0.025 * Math.sin(g + 0.7);
      } else {
        o.rootY = P.pelvisY - 0.03 + 0.012 * Math.sin(t * 1.5 + ph1);
        o.rootX = 0.015 * Math.sin(t * 1.2 + ph2);
        o.torso = 0.46 + bias * 0.06 + 0.05 * Math.sin(t * 1.4 + ph1);
        o.neck = -0.22 + 0.06 * Math.sin(t * 1.6 + ph2);
        o.headTilt = 0.1 + 0.05 * Math.sin(t * 1.3 + ph3);
        o.jaw = 0.28 + 0.1 * Math.sin(t * 2.2 + ph1);
        o.upperArmR = DOWN - 0.22 + 0.06 * Math.sin(t * 1.5 + ph2);
        o.foreArmR = DOWN - 0.02 + 0.05 * Math.sin(t * 1.7 + ph3);
        o.upperArmL = DOWN + 0.06 + 0.06 * Math.sin(t * 1.6 + ph1);
        o.foreArmL = DOWN + 0.38 + 0.08 * Math.sin(t * 1.4 + ph2);
        o.thighR = DOWN + 0.12;
        o.shinR = o.thighR - 0.3;
        o.thighL = DOWN + 0.02;
        o.shinL = o.thighL - 0.24;
        o.shrugL = -0.02 + 0.012 * Math.sin(t * 1.6 + ph2);
        o.shrugR = 0.05 + 0.018 * Math.sin(t * 1.5 + ph1);
      }
      return;
    }

    if (type === 'screamer') {
      const sR = mv ? Math.sin(g) : 0;
      const cR = mv ? Math.cos(g) : 0;
      const armSwing = mv ? Math.sin(g) : 0;
      const sway = Math.sin(t * 1.15 + ph1);
      const sway2 = Math.sin(t * 1.45 + ph1 + 1.2);
      o.thighR = DOWN + 0.06 + 0.26 * sR;
      o.shinR = o.thighR - (0.2 + 0.55 * Math.max(0, cR));
      o.thighL = DOWN + 0.02 - 0.26 * sR;
      o.shinL = o.thighL - (0.2 + 0.55 * Math.max(0, -cR));
      o.rootX = 0.045 * sway + (mv ? 0.025 * Math.sin(g) : 0);
      o.rootY = P.pelvisY - 0.02 + 0.012 * Math.sin(t * 2.2 + ph2) + (mv ? 0.022 * Math.cos(2 * g) : 0);
      o.torso = 0.06 + 0.2 * sway + bias * 0.05 + (mv ? 0.05 * Math.sin(g) : 0);
      // Long neck lags behind the swaying torso.
      o.neck = 0.14 + 0.32 * Math.sin(t * 1.3 + ph1 + 1.1) + bias * 0.1 + (mv ? 0.06 * Math.sin(g - 0.6) : 0);
      o.headTilt = 0.1 + 0.22 * sway2 + bias * 0.08;
      o.jaw = 0.42 + 0.26 * Math.sin(t * 2.05 + ph1 + 0.7);
      // Periodic hands-to-head twitch (seed-shifted).
      const tw = Math.pow(Math.max(0, Math.sin(t * 1.35 + ph2 + 1.7)), 12);
      const hangUR = DOWN + 0.04 + 0.06 * armSwing + 0.05 * sway2;
      const hangFR = hangUR + 0.34 + 0.1 * Math.sin(t * 1.7 + ph3);
      o.upperArmR = lerp(hangUR, 1.25 + 0.06 * Math.sin(t * 9 + ph1) * jit, tw);
      o.foreArmR = lerp(hangFR, 2.15 + 0.06 * Math.sin(t * 10 + ph2) * jit, tw);
      const hangUL = DOWN + 0.02 - 0.06 * armSwing + 0.05 * sway;
      const hangFL = hangUL + 0.3 + 0.1 * Math.sin(t * 1.6 + ph2);
      o.upperArmL = lerp(hangUL, 1.62 + 0.05 * Math.sin(t * 9 + ph2) * jit, tw);
      o.foreArmL = lerp(hangFL, 2.46 + 0.05 * Math.sin(t * 10 + ph3) * jit, tw);
      o.shrugL = 0.015 + 0.02 * Math.sin(t * 1.5 + ph2) + 0.05 * tw;
      o.shrugR = 0.02 + 0.02 * Math.sin(t * 1.7 + ph3) + 0.05 * tw;
      return;
    }

    // colossus (biped: phase 1, or phase 2+ without usable arms)
    const heavy = this.bossPhase >= 2 ? 1 : 0;
    if (mv) {
      const s = Math.sin(g);
      const c = Math.cos(g);
      o.thighR = DOWN + 0.04 + 0.24 * s;
      o.shinR = o.thighR - (0.28 + 0.28 * Math.max(0, c));
      o.thighL = DOWN + 0.04 - 0.24 * s;
      o.shinL = o.thighL - (0.28 + 0.28 * Math.max(0, -c));
      o.rootY =
        P.pelvisY - 0.015 + 0.03 * Math.cos(2 * g) + 0.006 * Math.sin(t * 6 + ph1) * jit;
      o.rootX = 0.03 * Math.sin(g - 0.3) + 0.01 * Math.sin(2 * g);
      o.torso = 0.3 + bias * 0.04 + 0.1 * Math.sin(2 * g + ph2) + 0.04 * Math.sin(g - 0.2);
      o.neck = 0.05 + 0.08 * Math.sin(2 * g + 0.8);
      o.headTilt = 0.1 + 0.06 * Math.sin(2 * g + 1.6);
      o.jaw = 0.22 + 0.1 * Math.sin(2 * g + 0.3 + ph1);
      o.upperArmR = DOWN - 0.16 - 0.2 * Math.sin(g - 0.7);
      o.foreArmR = o.upperArmR + 0.26 + 0.1 * Math.sin(g - 1.0);
      o.upperArmL = DOWN - 0.08 + 0.24 * Math.sin(g - 0.3);
      o.foreArmL = o.upperArmL + 0.36 + 0.12 * Math.sin(g - 0.6);
      o.shrugR = 0.03 + 0.025 * Math.sin(g + 0.2);
      o.shrugL = 0.025 + 0.02 * Math.sin(g - 0.4);
      if (heavy) {
        const sh = 0.03 * jit;
        o.torso += sh * Math.sin(t * 27 + ph2);
        o.neck += sh * 0.8 * Math.sin(t * 31 + ph3);
        o.upperArmR += sh * 1.6 * Math.sin(t * 29 + ph1);
        o.upperArmL -= sh * 1.5 * Math.sin(t * 25 + ph2);
      }
    } else {
      o.rootY = P.pelvisY - 0.04 + 0.012 * Math.sin(t * 1.1 + ph1);
      o.rootX = 0.012 * Math.sin(t * 0.8 + ph2);
      o.torso = 0.28 + bias * 0.05 + 0.04 * Math.sin(t * 1.0 + ph1);
      o.neck = 0.06 + 0.05 * Math.sin(t * 1.2 + ph2);
      o.headTilt = 0.1 + 0.04 * Math.sin(t * 1.1 + ph3);
      o.jaw = 0.24 + 0.08 * Math.sin(t * 1.6 + ph1);
      o.upperArmL = DOWN - 0.05 + 0.05 * Math.sin(t * 1.1 + ph2);
      o.foreArmL = o.upperArmL + 0.3 + 0.06 * Math.sin(t * 1.3 + ph3);
      o.upperArmR = DOWN - 0.12 + 0.05 * Math.sin(t * 1.0 + ph1);
      o.foreArmR = o.upperArmR + 0.24 + 0.06 * Math.sin(t * 1.2 + ph2);
      o.thighR = DOWN + 0.1;
      o.shinR = o.thighR - 0.26;
      o.thighL = DOWN + 0.04;
      o.shinL = o.thighL - 0.2;
      o.shrugL = 0.02 + 0.012 * Math.sin(t * 1.2 + ph2);
      o.shrugR = 0.03 + 0.012 * Math.sin(t * 1.1 + ph1);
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
    if (type === 'runner') {
      if (mv) {
        const q = g;
        const pFR = q;
        const pFL = q + 0.85 + this.bias * 0.2;
        const pHR = q + 2.05;
        const pHL = q + 2.05 + 0.7;
        const hR = Math.sin(pHR);
        const hL = Math.sin(pHL);
        const fre = this.enraged ? 1 : 0;
        o.rootY = P.pelvisY * 0.78 + 0.035 * Math.sin(q + 0.8) + 0.005 * Math.sin(t * 14 + this.ph1) * jit;
        o.rootX = 0.055 * Math.sin(q - 0.3) + 0.015 * Math.sin(2 * q + this.ph2);
        // Spine bucks between diving flat and rearing up while galloping.
        o.torso = 1.22 + (0.17 + 0.04 * fre) * Math.sin(q - 0.55) + (0.04 + 0.02 * fre) * Math.sin(2 * q + this.ph1);
        o.neck = 0.38 + (0.15 + 0.04 * fre) * Math.sin(q + 1.15);
        o.headTilt = 0.16 + 0.12 * Math.sin(q + 2.1);
        o.jaw = 0.46 + (0.28 + 0.06 * fre) * Math.sin(2 * q + 0.6 + this.ph2);
        const rR = 0.5 + 0.5 * Math.sin(pFR);
        const rL = 0.5 + 0.5 * Math.sin(pFL);
        // Long forearms reach far forward, plant, then fold high to the elbow and reach again.
        o.upperArmR = lerp(0.95, -0.3, rR) + 0.04 * Math.sin(2 * q + this.ph1);
        o.foreArmR = lerp(-2.3, -1.0, rR);
        o.upperArmL = lerp(1.05, -0.62, rL) + 0.04 * Math.sin(2 * q + this.ph2);
        o.foreArmL = lerp(-2.45, -0.95, rL);
        // Hind legs kick up behind, tuck hard, then reach forward again.
        o.thighR = DOWN + 0.12 + 0.5 * hR;
        o.shinR = o.thighR - (0.92 + 1.05 * Math.max(0, Math.sin(pHR + 0.25)) + 0.22 * Math.max(0, -hR));
        o.thighL = DOWN + 0.16 + 0.5 * hL;
        o.shinL = o.thighL - (0.92 + 1.05 * Math.max(0, Math.sin(pHL + 0.25)) + 0.22 * Math.max(0, -hL));
        o.shrugR = 0.02 - 0.03 * Math.sin(q + 0.3);
        o.shrugL = 0.025 + 0.03 * Math.sin(q + 0.3);
        o.rootY += 0.006 * fre * Math.sin(t * 23 + this.ph2) * jit;
      } else {
        // Coiled four-point ready crouch.
        o.rootY = P.pelvisY * 0.86 + 0.008 * Math.sin(t * 4.1 + this.ph1);
        o.rootX = 0.012 * Math.sin(t * 3.3 + this.ph2);
        o.torso = 1.16 + 0.03 * Math.sin(t * 3.8 + this.ph1);
        o.neck = 0.36 + 0.05 * Math.sin(t * 4.4 + this.ph2);
        o.headTilt = 0.12 + 0.06 * Math.sin(t * 4.0 + this.ph3);
        o.jaw = 0.45 + 0.14 * Math.sin(t * 5.0 + this.ph1);
        o.upperArmR = -0.34 + 0.03 * Math.sin(t * 4.2 + this.ph1);
        o.foreArmR = -1.02 + 0.03 * Math.sin(t * 4.6 + this.ph2);
        o.upperArmL = -0.64 + 0.03 * Math.sin(t * 4.0 + this.ph2);
        o.foreArmL = -0.97 + 0.03 * Math.sin(t * 4.4 + this.ph3);
        o.thighR = DOWN + 0.32 + 0.03 * Math.sin(t * 4.0);
        o.shinR = o.thighR - 1.2;
        o.thighL = DOWN + 0.18 - 0.03 * Math.sin(t * 4.0);
        o.shinL = o.thighL - 1.05;
        o.shrugR = 0.02 + 0.02 * Math.sin(t * 4.3 + this.ph1);
        o.shrugL = 0.02 + 0.02 * Math.sin(t * 4.5 + this.ph2);
      }
      return;
    }

    // Frantic knuckle-drag gallop: enraged walker / brute / screamer.
    const brute = type === 'brute';
    const screamer = type === 'screamer';
    const reachRU = brute ? -0.5 : -0.85;
    const reachRF = brute ? -1.35 : -1.05;
    const liftRU = brute ? 0.55 : 0.95;
    const liftRF = brute ? -2.2 : -2.3;
    const reachLU = brute ? -0.45 : -1.0;
    const reachLF = brute ? -1.3 : -1.0;
    const liftLU = 1.05;
    const liftLF = brute ? -2.3 : -2.4;

    if (mv) {
      const q = g;
      const pFR = q;
      const pFL = q + PI + this.bias * 0.25;
      const pHR = q + 1.9;
      const pHL = q + 1.9 + 0.55;
      o.rootY =
        P.pelvisY * 0.66 + 0.045 * Math.sin(q + 0.9) + 0.012 * Math.sin(2 * q + this.ph2) + 0.006 * Math.sin(t * 17 + this.ph1) * jit;
      o.rootX = 0.07 * Math.sin(q - 0.3) + 0.02 * Math.sin(2 * q + this.ph1);
      o.torso =
        (screamer ? 1.04 : 1.15) + 0.2 * Math.sin(q - 0.5) + 0.06 * Math.sin(2 * q + this.ph2);
      // Screamer keeps its long neck reared up and jaw hanging, reading like a
      // screaming hound instead of a generic low quadruped.
      o.neck = (screamer ? -0.24 : 0.3) + 0.16 * Math.sin(q + 1.2) + this.bias * 0.05;
      o.headTilt = (screamer ? 0.6 : 0.2) + 0.14 * Math.sin(q + 2.2) + this.bias * 0.08;
      o.jaw = (screamer ? 0.72 : 0.6) + 0.3 * Math.sin(2 * q + 0.4 + this.ph2);
      const rR = 0.5 + 0.5 * Math.sin(pFR);
      const rL = 0.5 + 0.5 * Math.sin(pFL);
      o.upperArmR = lerp(liftRU, reachRU, rR) + 0.12 * Math.max(0, Math.cos(pFR));
      o.foreArmR = lerp(liftRF, reachRF, rR);
      o.upperArmL = lerp(liftLU, reachLU, rL) + 0.12 * Math.max(0, Math.cos(pFL));
      o.foreArmL = lerp(liftLF, reachLF, rL);
      const hR = Math.sin(pHR);
      const hL = Math.sin(pHL);
      o.thighR = DOWN + 0.14 + 0.55 * hR;
      o.shinR = o.thighR - (0.95 + 0.75 * Math.max(0, Math.sin(pHR + 0.25)) + 0.15 * Math.max(0, -hR));
      o.thighL = DOWN + 0.14 + 0.55 * hL;
      o.shinL = o.thighL - (0.95 + 0.75 * Math.max(0, Math.sin(pHL + 0.25)) + 0.15 * Math.max(0, -hL));
      o.shrugR = 0.02 + 0.04 * Math.sin(pFR - 0.4);
      o.shrugL = 0.02 + 0.04 * Math.sin(pFL - 0.4);
    } else {
      o.rootY = P.pelvisY * 0.76 + 0.01 * Math.sin(t * 5.2 + this.ph1);
      o.rootX = 0.015 * Math.sin(t * 4.1 + this.ph2);
      o.torso = (screamer ? 1.0 : 1.06) + 0.05 * Math.sin(t * 4.6 + this.ph1) + this.bias * 0.03;
      o.neck = (screamer ? -0.2 : 0.26) + 0.08 * Math.sin(t * 5.4 + this.ph2);
      o.headTilt = (screamer ? 0.56 : 0.16) + 0.08 * Math.sin(t * 5.0 + this.ph3);
      o.jaw = (screamer ? 0.72 : 0.58) + 0.22 * Math.sin(t * 6.2 + this.ph1);
      o.upperArmR = reachRU + 0.06 * Math.sin(t * 5.5 + this.ph1);
      o.foreArmR = reachRF + 0.08 * Math.sin(t * 5.8 + this.ph2);
      o.upperArmL = reachLU + 0.06 * Math.sin(t * 5.2 + this.ph2);
      o.foreArmL = reachLF + 0.08 * Math.sin(t * 5.6 + this.ph3);
      o.thighR = DOWN + 0.22 + 0.03 * Math.sin(t * 5.0);
      o.shinR = o.thighR - 1.15;
      o.thighL = DOWN + 0.1 - 0.03 * Math.sin(t * 5.0);
      o.shinL = o.thighL - 1.0;
      o.shrugR = 0.025 + 0.025 * Math.sin(t * 5.3 + this.ph1);
      o.shrugL = 0.02 + 0.025 * Math.sin(t * 5.1 + this.ph2);
    }
  }

  private poseQuadColossus(mv: boolean, g: number, t: number, o: RigPose, jit: number): void {
    const P = this.proportions;
    const frenzy = this.bossPhase >= 3;
    if (mv) {
      const q = g;
      const pFR = q;
      const pFL = q + 0.55 + this.bias * 0.15;
      const pHR = q + 1.95;
      const pHL = q + 2.5;
      o.rootY =
        P.pelvisY * 0.72 +
        0.04 * Math.sin(q + 0.7) +
        (frenzy ? 0.018 * Math.sin(t * 29 + this.ph2) * jit : 0.008 * Math.sin(t * 19 + this.ph2) * jit);
      o.rootX =
        0.07 * Math.sin(q - 0.3) + 0.02 * Math.sin(2 * q + this.ph2) + (frenzy ? 0.025 * Math.sin(t * 23 + this.ph1) * jit : 0);
      o.torso =
        1.16 +
        0.15 * Math.sin(q - 0.5) +
        (frenzy ? 0.07 * Math.sin(2 * q + this.ph1) + 0.04 * Math.sin(t * 31 + this.ph2) * jit : 0.03 * Math.sin(2 * q + this.ph1));
      o.neck = 0.24 + 0.12 * Math.sin(q + 1.1) + (frenzy ? 0.06 * Math.sin(t * 37 + this.ph3) * jit : 0);
      o.headTilt = 0.16 + 0.1 * Math.sin(q + 2.0) + (frenzy ? 0.06 * Math.sin(t * 41 + this.ph1) * jit : 0);
      o.jaw =
        (frenzy ? 0.62 : 0.5) + 0.3 * Math.sin(2 * q + 0.4 + this.ph1) + (frenzy ? 0.1 * Math.sin(t * 47 + this.ph2) * jit : 0);
      const rR = 0.5 + 0.5 * Math.sin(pFR);
      const rL = 0.5 + 0.5 * Math.sin(pFL);
      // Massive knuckles pound the ground with each charge stride.
      o.upperArmR = lerp(0.72, -0.86, rR) + 0.05 * Math.sin(2 * q + this.ph1);
      o.foreArmR = lerp(-2.15, -1.25, rR);
      o.upperArmL = lerp(0.85, -1.05, rL) + 0.05 * Math.sin(2 * q + this.ph2);
      o.foreArmL = lerp(-2.25, -1.2, rL);
      const hR = Math.sin(pHR);
      const hL = Math.sin(pHL);
      o.thighR = DOWN + 0.1 + 0.42 * hR;
      o.shinR = o.thighR - (0.95 + 0.7 * Math.max(0, Math.sin(pHR + 0.25)) + 0.2 * Math.max(0, -hR));
      o.thighL = DOWN + 0.1 + 0.42 * hL;
      o.shinL = o.thighL - (0.95 + 0.7 * Math.max(0, Math.sin(pHL + 0.25)) + 0.2 * Math.max(0, -hL));
      o.shrugR = 0.035 + 0.04 * Math.sin(pFR - 0.4);
      o.shrugL = 0.035 + 0.04 * Math.sin(pFL - 0.4);
    } else {
      o.rootY = P.pelvisY * 0.8 + 0.008 * Math.sin(t * 3.0 + this.ph1);
      o.rootX = 0.014 * Math.sin(t * 2.6 + this.ph2);
      o.torso = 1.1 + 0.03 * Math.sin(t * 3.4 + this.ph1);
      o.neck = 0.24 + 0.05 * Math.sin(t * 3.8 + this.ph2);
      o.headTilt = 0.14 + 0.05 * Math.sin(t * 3.6 + this.ph3);
      o.jaw = 0.52 + 0.14 * Math.sin(t * 4.6 + this.ph1);
      o.upperArmR = -0.76 + 0.03 * Math.sin(t * 3.7 + this.ph1);
      o.foreArmR = -1.24 + 0.03 * Math.sin(t * 4.0 + this.ph2);
      o.upperArmL = -1.0 + 0.03 * Math.sin(t * 3.5 + this.ph2);
      o.foreArmL = -1.22 + 0.03 * Math.sin(t * 3.9 + this.ph3);
      o.thighR = DOWN + 0.26 + 0.03 * Math.sin(t * 3.4);
      o.shinR = o.thighR - 1.05;
      o.thighL = DOWN + 0.14 - 0.03 * Math.sin(t * 3.4);
      o.shinL = o.thighL - 0.95;
      o.shrugR = 0.04 + 0.02 * Math.sin(t * 3.8 + this.ph1);
      o.shrugL = 0.04 + 0.02 * Math.sin(t * 3.6 + this.ph2);
    }
  }

  /* --------------------------- crawl ------------------------------- */

  private poseCrawl(mv: boolean, g: number, t: number, o: RigPose, jit: number): void {
    const P = this.proportions;
    const low = clamp(P.pelvisY * 0.36, 0.12, 0.22);
    const hasL = this.armL;
    const hasR = this.armR;
    const single = hasL !== hasR;
    const pR = g;
    const pL = single ? g : g + PI;

    if (mv) {
      const rR = 0.5 + 0.5 * Math.cos(pR);
      const rL = 0.5 + 0.5 * Math.cos(pL);
      const liftR = Math.max(0, -Math.sin(pR));
      const liftL = Math.max(0, -Math.sin(pL));
      o.rootY = low + 0.012 * Math.sin(2 * g + 0.5) + 0.004 * Math.sin(t * 12 + this.ph1) * jit;
      o.rootX = 0.05 * Math.sin(g - 1.0) + 0.008 * Math.sin(2 * g + this.ph1) + (single ? (hasR ? -0.014 : 0.014) : 0);
      const twist = single ? (hasR ? -1 : 1) * 0.07 * Math.sin(g + 0.4) : 0;
      o.torso = 1.27 + 0.09 * Math.sin(g + 0.3) + twist;
      o.neck = 0.32 + 0.12 * Math.sin(2 * g + 0.9 + this.ph1) + (single ? (hasR ? -0.1 : 0.1) : 0);
      o.headTilt = 0.22 + 0.12 * Math.sin(2 * g + 2.0) + this.bias * 0.08;
      o.jaw = 0.42 + 0.24 * Math.sin(2 * g + 0.6 + this.ph2);
      if (hasR) {
        o.upperArmR = lerp(0.72, 0.02, rR) + 0.1 * liftR;
        o.foreArmR = lerp(-1.95, -0.98, rR);
        o.shrugR = 0.012 + (single ? 0.055 : 0.03) * Math.sin(pR - 0.4);
      } else {
        o.upperArmR = 0.95 + 0.06 * Math.sin(g);
        o.foreArmR = -1.7;
        o.shrugR = -0.04 + 0.01 * Math.sin(2 * g);
      }
      if (hasL) {
        o.upperArmL = lerp(0.55, -0.42, rL) + 0.1 * liftL;
        o.foreArmL = lerp(-2.0, -0.98, rL);
        o.shrugL = 0.01 + (single ? 0.055 : 0.03) * Math.sin(pL - 0.4);
      } else {
        o.upperArmL = 0.9 + 0.06 * Math.sin(g + 0.5);
        o.foreArmL = -1.6;
        o.shrugL = -0.05 + 0.01 * Math.sin(2 * g + 1);
      }
      // Trailing leg stumps drag behind the pelvis.
      o.thighR = PI - 0.18 + 0.09 * Math.sin(2 * g + 0.4);
      o.shinR = PI - 0.02 + 0.07 * Math.sin(2 * g - 0.3);
      o.thighL = PI - 0.08 - 0.09 * Math.sin(2 * g + 0.4);
      o.shinL = PI + 0.08 + 0.06 * Math.sin(2 * g + 1.2);
    } else {
      o.rootY = low + 0.006 * Math.sin(t * 3.1 + this.ph2);
      o.rootX = (single ? (hasR ? -0.016 : 0.016) : 0) + 0.008 * Math.sin(t * 2.1 + this.ph1);
      const twist = single ? (hasR ? -1 : 1) * 0.06 : 0;
      o.torso = 1.24 + twist + 0.03 * Math.sin(t * 2.6 + this.ph1);
      o.neck = 0.3 + (single ? (hasR ? -0.09 : 0.09) : 0) + 0.05 * Math.sin(t * 2.8 + this.ph2);
      o.headTilt = 0.2 + this.bias * 0.08 + 0.06 * Math.sin(t * 3.4 + this.ph3);
      o.jaw = 0.45 + 0.15 * Math.sin(t * 4.0 + this.ph1);
      if (hasR) {
        o.upperArmR = 0.02 + 0.05 * Math.sin(t * 3.2 + this.ph1);
        o.foreArmR = -0.98 + 0.06 * Math.sin(t * 3.6 + this.ph2);
        o.shrugR = 0.015 + 0.015 * Math.sin(t * 3.0 + this.ph1);
      } else {
        o.upperArmR = 0.95;
        o.foreArmR = -1.7;
        o.shrugR = -0.04;
      }
      if (hasL) {
        o.upperArmL = -0.42 + 0.05 * Math.sin(t * 3.4 + this.ph2);
        o.foreArmL = -0.98 + 0.06 * Math.sin(t * 3.8 + this.ph3);
        o.shrugL = 0.012 + 0.015 * Math.sin(t * 3.2 + this.ph2);
      } else {
        o.upperArmL = 0.9;
        o.foreArmL = -1.6;
        o.shrugL = -0.05;
      }
      o.thighR = PI - 0.2 + 0.03 * Math.sin(t * 2.4);
      o.shinR = PI - 0.04 + 0.02 * Math.sin(t * 2.4 + 0.5);
      o.thighL = PI - 0.1 - 0.03 * Math.sin(t * 2.4);
      o.shinL = PI + 0.06 + 0.02 * Math.sin(t * 2.4 + 0.9);
    }
  }

  /** No arms & no legs: flat torso squirming, head/jaw flailing, minimal creep. */
  private poseWrithe(mv: boolean, t: number, o: RigPose, jit: number): void {
    const P = this.proportions;
    const low = clamp(P.pelvisY * 0.34, 0.12, 0.2);
    const ph1 = this.ph1;
    const ph2 = this.ph2;
    const ph3 = this.ph3;
    o.rootX = (mv ? 0.028 : 0.012) * Math.sin(t * 1.9 + ph1) + 0.012 * Math.sin(t * 4.6 + ph2) * jit;
    o.rootY = low + 0.012 * Math.sin(t * 3.3 + ph2) + 0.006 * Math.sin(t * 7.1 + ph1) * jit;
    o.torso = 1.4 + 0.13 * Math.sin(t * 2.7 + ph1) + 0.05 * Math.sin(t * 5.3 + ph3) * jit;
    o.neck = 0.26 + 0.3 * Math.sin(t * 3.1 + ph2 + 1.0) + 0.08 * Math.sin(t * 7.7 + ph1) * jit;
    o.headTilt = 0.18 + 0.28 * Math.sin(t * 2.45 + ph3) + 0.1 * Math.sin(t * 6.9 + ph2) * jit;
    o.jaw = 0.55 + 0.36 * Math.sin(t * 4.3 + ph1 + 0.5) + 0.08 * Math.sin(t * 9.1 + ph3) * jit;
    // Folded arm stumps grind along the ground.
    o.upperArmR = 0.45 + 0.35 * Math.sin(t * 2.9 + ph3);
    o.foreArmR = o.upperArmR - 1.1 - 0.2 * Math.sin(t * 3.7 + ph1);
    o.upperArmL = 0.25 + 0.35 * Math.sin(t * 3.2 + ph2);
    o.foreArmL = o.upperArmL - 1.0 - 0.2 * Math.sin(t * 3.9 + ph2);
    o.thighR = PI - 0.2 + 0.15 * Math.sin(t * 3.5 + ph1);
    o.shinR = PI + 0.05 + 0.1 * Math.sin(t * 4.1 + ph2);
    o.thighL = PI - 0.1 - 0.15 * Math.sin(t * 3.5 + ph1);
    o.shinL = PI + 0.1 + 0.1 * Math.sin(t * 4.4 + ph3);
    o.shrugL = -0.02 + 0.025 * Math.sin(t * 3.3 + ph1) + 0.02 * Math.sin(t * 5.0 + ph2) * jit;
    o.shrugR = -0.02 + 0.025 * Math.sin(t * 3.3 + ph1 + 1.3) + 0.02 * Math.sin(t * 5.0 + ph3) * jit;
  }

  /* --------------------------- drag -------------------------------- */

  private poseDrag(mv: boolean, g: number, t: number, o: RigPose, jit: number): void {
    const P = this.proportions;
    const pushR = this.legR;
    const pushL = !pushR && this.legL;
    const hasAL = this.armL;
    const hasAR = this.armR;
    const armCount = (hasAL ? 1 : 0) + (hasAR ? 1 : 0);
    const single = armCount === 1;
    const missSign = pushR ? 1 : -1; // +1 = left leg missing, -1 = right leg missing

    if (mv) {
      const hop = Math.sin(g);
      const up = Math.max(0, hop);
      const down = Math.max(0, -hop);
      o.rootY =
        P.pelvisY -
        0.045 +
        0.05 * up -
        0.03 * down +
        0.005 * Math.sin(2 * g + this.ph1) +
        0.004 * Math.sin(t * 11 + this.ph2) * jit;
      o.rootX = 0.052 * Math.sin(g - 0.35) + 0.014 * Math.sin(2 * g + this.ph2) + missSign * 0.012;
      o.torso = 0.32 + 0.15 * Math.sin(g + 0.5) + missSign * 0.06 + this.bias * 0.04;
      o.neck = 0.2 + 0.14 * Math.sin(g - 0.8) + missSign * 0.1;
      o.headTilt = 0.12 + 0.12 * Math.sin(g + 0.6) + missSign * 0.08;
      o.jaw = 0.32 + 0.18 * Math.sin(2 * g + 0.5 + this.ph1);

      // Remaining leg pushes on the hop, then tucks forward as the body drags.
      if (pushR) {
        o.thighR = DOWN + 0.05 - 0.3 * hop;
        o.shinR = o.thighR - (0.24 + 0.68 * down + 0.14 * up);
        o.thighL = PI - 0.26 + 0.12 * Math.sin(g + 0.4);
        o.shinL = PI - 0.04 + 0.1 * Math.sin(g + 0.9);
      } else {
        o.thighL = DOWN + 0.05 - 0.3 * hop;
        o.shinL = o.thighL - (0.24 + 0.68 * down + 0.14 * up);
        o.thighR = PI - 0.26 + 0.12 * Math.sin(g + 0.4);
        o.shinR = PI - 0.04 + 0.1 * Math.sin(g + 0.9);
      }

      // Arms claw forward and rake back, alternating with the hop.
      const pR = g + 0.25;
      const pL = g + PI + 0.25;
      if (hasAR) {
        const claw = 0.5 + 0.5 * Math.cos(pR);
        o.upperArmR = lerp(-1.25, -0.35, claw);
        o.foreArmR = lerp(-1.95, -0.1, claw);
        o.shrugR = 0.01 + (single ? 0.06 : 0.03) * Math.sin(pR + 0.6);
      } else {
        o.upperArmR = 0.85;
        o.foreArmR = -1.75;
        o.shrugR = -0.05 + 0.012 * Math.sin(g);
      }
      if (hasAL) {
        const claw = 0.5 + 0.5 * Math.cos(pL);
        o.upperArmL = lerp(-1.35, -0.45, claw);
        o.foreArmL = lerp(-2.0, -0.15, claw);
        o.shrugL = 0.01 + (single ? 0.06 : 0.03) * Math.sin(pL + 0.6);
      } else {
        o.upperArmL = 0.8;
        o.foreArmL = -1.65;
        o.shrugL = -0.05 + 0.012 * Math.sin(g + 0.8);
      }
      if (single) {
        const sgn = hasAR ? 1 : -1;
        o.torso += sgn * 0.08 * Math.sin(g + 0.3);
        o.neck += sgn * 0.05 * Math.sin(g + 0.9);
        if (hasAR) o.shrugR += sgn * 0.022 * Math.sin(g + 0.3);
      }
    } else {
      o.rootY = P.pelvisY - 0.05 + 0.007 * Math.sin(t * 2.4 + this.ph1);
      o.rootX = missSign * 0.012 + 0.012 * Math.sin(t * 1.9 + this.ph2);
      o.torso = 0.26 + missSign * 0.08 + this.bias * 0.05 + 0.04 * Math.sin(t * 2.0 + this.ph1);
      o.neck = 0.2 + missSign * 0.08 + 0.05 * Math.sin(t * 1.7 + this.ph2);
      o.headTilt = 0.12 + missSign * 0.05 + 0.05 * Math.sin(t * 2.1 + this.ph3);
      o.jaw = 0.35 + 0.1 * Math.sin(t * 3.3 + this.ph1);
      if (pushR) {
        o.thighR = DOWN + 0.12;
        o.shinR = o.thighR - 0.4;
        o.thighL = PI - 0.28 + 0.04 * Math.sin(t * 2.2);
        o.shinL = PI - 0.06 + 0.04 * Math.sin(t * 2.2 + 0.5);
      } else {
        o.thighL = DOWN + 0.12;
        o.shinL = o.thighL - 0.4;
        o.thighR = PI - 0.28 + 0.04 * Math.sin(t * 2.2);
        o.shinR = PI - 0.06 + 0.04 * Math.sin(t * 2.2 + 0.5);
      }
      if (hasAR) {
        o.upperArmR = -0.35 + 0.09 * Math.sin(t * 3.0 + this.ph2);
        o.foreArmR = -0.1 + 0.11 * Math.sin(t * 3.4 + this.ph3);
        o.shrugR = 0.015 + 0.02 * Math.sin(t * 2.8 + this.ph1);
      } else {
        o.upperArmR = 0.85;
        o.foreArmR = -1.75;
        o.shrugR = -0.05;
      }
      if (hasAL) {
        o.upperArmL = -0.45 + 0.09 * Math.sin(t * 3.2 + this.ph3);
        o.foreArmL = -0.15 + 0.11 * Math.sin(t * 3.6 + this.ph1);
        o.shrugL = 0.012 + 0.02 * Math.sin(t * 2.9 + this.ph2);
      } else {
        o.upperArmL = 0.8;
        o.foreArmL = -1.65;
        o.shrugL = -0.05;
      }
      if (single) {
        const sgn = hasAR ? 1 : -1;
        o.rootX += sgn * 0.01;
        o.torso += sgn * 0.05;
        o.neck += sgn * 0.04;
      }
    }
  }

  /* -------------------------- actions ------------------------------ */

  /** Stunned: frozen twisted pose. Only a tiny tremble unless reducedMotion. */
  private poseStunned(loco: Locomotion, t: number, o: RigPose): void {
    const P = this.proportions;
    const giant = this.kind === 'colossus';
    const twist = (this.bias * 0.5 + 0.5 * Math.sin(this.ph2)) * 0.14;
    const flip = Math.sin(this.ph1 * 1.7 + 0.6) >= 0;

    if (loco === 'crawl') {
      o.rootY = clamp(P.pelvisY * 0.36, 0.12, 0.22) + 0.012;
      o.rootX = 0.018 * Math.sin(this.ph3);
      o.torso = 1.3 + twist;
      o.neck = -0.34 + 0.22 * Math.sin(this.ph1 + 0.4);
    } else if (loco === 'quad') {
      o.rootY = P.pelvisY * (giant ? 0.74 : 0.8) + 0.015;
      o.rootX = 0.02 * Math.sin(this.ph3);
      o.torso = 1.12 + twist * 0.8;
      o.neck = -0.26 + 0.24 * Math.sin(this.ph1 + 0.4);
    } else {
      const drag = loco === 'drag';
      o.rootY = P.pelvisY * (drag ? 0.86 : 0.92) - 0.01;
      o.rootX = 0.02 * Math.sin(this.ph3) + (drag ? (this.legR ? 0.02 : -0.02) : 0);
      o.torso = -0.16 + twist + (drag ? (this.legR ? 0.08 : -0.08) : 0);
      o.neck = 0.1 + 0.32 * Math.sin(this.ph1 + 0.4);
    }
    o.headTilt = 0.22 + 0.24 * Math.sin(this.ph2 + 1.0);
    o.jaw = clamp(0.84 + 0.12 * Math.sin(this.ph3), 0, 1);

    // One arm wrenched up over the head, the other folded backward behind the back.
    const upU = 1.1 + 0.18 * Math.sin(this.ph2);
    const upF = 2.22 + 0.2 * Math.sin(this.ph3);
    const bkU = 2.62 + 0.22 * Math.sin(this.ph1);
    const bkF = -2.42 + 0.26 * Math.sin(this.ph2 + 0.8);
    if (flip) {
      o.upperArmR = bkU;
      o.foreArmR = bkF;
      o.upperArmL = upU + 0.08;
      o.foreArmL = upF - 0.06;
      o.shrugR = 0.02 + 0.02 * Math.sin(this.ph1);
      o.shrugL = 0.075 + 0.02 * Math.sin(this.ph2);
    } else {
      o.upperArmR = upU;
      o.foreArmR = upF;
      o.upperArmL = bkU;
      o.foreArmL = bkF;
      o.shrugR = 0.075 + 0.02 * Math.sin(this.ph1);
      o.shrugL = 0.02 + 0.02 * Math.sin(this.ph2);
    }

    if (loco === 'crawl') {
      o.thighR = PI - 0.16 + 0.1 * Math.sin(this.ph1);
      o.shinR = PI + 0.06 + 0.08 * Math.sin(this.ph2);
      o.thighL = PI - 0.06 - 0.1 * Math.sin(this.ph1);
      o.shinL = PI + 0.12 + 0.08 * Math.sin(this.ph3);
    } else if (loco === 'quad') {
      o.thighR = DOWN + 0.18 + 0.05 * Math.sin(this.ph1);
      o.shinR = o.thighR - 1.1;
      o.thighL = DOWN - 0.05 + 0.05 * Math.sin(this.ph2);
      o.shinL = o.thighL - 0.85;
    } else if (loco === 'drag') {
      if (this.legR && this.legL) {
        o.thighR = DOWN + 0.12;
        o.shinR = o.thighR - 0.44;
        o.thighL = DOWN + 0.4;
        o.shinL = DOWN - 0.36;
      } else if (this.legR) {
        o.thighR = DOWN + 0.12;
        o.shinR = o.thighR - 0.44;
        o.thighL = PI - 0.24;
        o.shinL = PI - 0.04;
      } else {
        o.thighL = DOWN + 0.12;
        o.shinL = o.thighL - 0.44;
        o.thighR = PI - 0.24;
        o.shinR = PI - 0.04;
      }
    } else if (this.legR && this.legL) {
      // One leg hooked/crossed over the other.
      const crossR = Math.sin(this.ph1 * 1.3 + 0.2) >= 0;
      if (crossR) {
        o.thighR = DOWN + 0.02;
        o.shinR = o.thighR - 0.26;
        o.thighL = DOWN + 0.44;
        o.shinL = DOWN - 0.4;
      } else {
        o.thighL = DOWN + 0.02;
        o.shinL = o.thighL - 0.26;
        o.thighR = DOWN + 0.44;
        o.shinR = DOWN - 0.4;
      }
    } else if (this.legR) {
      o.thighR = DOWN + 0.1;
      o.shinR = o.thighR - 0.34;
      o.thighL = PI - 0.24;
      o.shinL = PI - 0.04;
    } else if (this.legL) {
      o.thighL = DOWN + 0.1;
      o.shinL = o.thighL - 0.34;
      o.thighR = PI - 0.24;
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
    const shake = (this.reducedMotion ? 0.004 : 0.014) * this.inten;
    const sh1 = Math.sin(t * 39 + this.ph1);
    const sh2 = Math.sin(t * 45 + this.ph2);
    const sh3 = Math.sin(t * 51 + this.ph3);
    const amp = this.reducedMotion ? 1 : 2.5;

    if (loco === 'crawl') {
      const low = clamp(P.pelvisY * 0.36, 0.12, 0.22);
      o.rootX = -0.02 + 0.01 * Math.sin(t * 2.2 + this.ph1);
      o.rootY = low + 0.012 + 0.004 * sh2 * amp;
      o.torso = 0.94 + 0.035 * Math.sin(t * 2.5 + this.ph1) + shake * 0.6 * sh1;
      o.neck = -0.62 + 0.05 * Math.sin(t * 2.9 + this.ph2) + shake * sh2;
      o.headTilt = -0.26 + 0.05 * Math.sin(t * 3.3 + this.ph3);
      o.jaw = 1;
      o.upperArmR = 2.86 + 0.06 * Math.sin(t * 3.1 + this.ph2) + shake * sh1;
      o.foreArmR = 2.92 + 0.06 * Math.sin(t * 3.5 + this.ph3);
      o.upperArmL = -2.92 + 0.06 * Math.sin(t * 3.0 + this.ph1);
      o.foreArmL = -2.84 + 0.06 * Math.sin(t * 3.4 + this.ph2);
      o.shrugR = 0.07 + 0.015 * sh2;
      o.shrugL = 0.06 + 0.015 * sh3;
      o.thighR = PI - 0.2;
      o.shinR = PI;
      o.thighL = PI - 0.05;
      o.shinL = PI + 0.08;
    } else if (loco === 'quad') {
      // Front half rears up while the hind legs stay braced.
      o.rootX = -0.045 + 0.015 * Math.sin(t * 2.7 + this.ph2);
      o.rootY = P.pelvisY * 0.8 + 0.018 + 0.005 * sh1 * amp;
      o.torso = 0.6 + 0.05 * Math.sin(t * 2.6 + this.ph1) + shake * sh2;
      o.neck = -0.56 + 0.07 * Math.sin(t * 3.2 + this.ph2) + shake * sh3;
      o.headTilt = -0.28 + 0.06 * Math.sin(t * 3.6 + this.ph1);
      o.jaw = 1;
      o.upperArmR = 2.32 + 0.1 * Math.sin(t * 2.9 + this.ph2) + shake * sh1;
      o.foreArmR = 2.82 + 0.09 * Math.sin(t * 3.2 + this.ph3);
      o.upperArmL = 2.78 + 0.1 * Math.sin(t * 3.0 + this.ph1);
      o.foreArmL = 2.18 + 0.1 * Math.sin(t * 3.4 + this.ph2);
      o.shrugR = 0.085 + 0.015 * sh2;
      o.shrugL = 0.075 + 0.015 * sh3;
      o.thighR = DOWN - 0.18 + 0.03 * Math.sin(t * 4 + this.ph1);
      o.shinR = o.thighR - 0.36;
      o.thighL = DOWN + 0.22 - 0.03 * Math.sin(t * 4 + this.ph2);
      o.shinL = o.thighL - 0.66;
    } else {
      const drag = loco === 'drag';
      o.rootX = -0.04 + 0.012 * Math.sin(t * 2.9 + this.ph2);
      o.rootY = P.pelvisY + 0.02 + 0.006 * sh1 * amp + (drag ? -0.07 : 0);
      o.torso = -0.42 - 0.07 * this.bias + 0.045 * Math.sin(t * 3.0 + this.ph1) + shake * sh1;
      o.neck = -0.6 + 0.06 * Math.sin(t * 3.5 + this.ph2) + shake * 1.2 * sh2;
      o.headTilt = -0.28 + 0.05 * Math.sin(t * 3.8 + this.ph3);
      o.jaw = 1;
      o.upperArmR = 2.52 + 0.09 * Math.sin(t * 3.0 + this.ph2) + shake * sh1;
      o.foreArmR = 2.92 + 0.08 * Math.sin(t * 3.3 + this.ph3);
      o.upperArmL = -2.92 + 0.09 * Math.sin(t * 2.8 + this.ph1);
      o.foreArmL = -2.62 + 0.08 * Math.sin(t * 3.1 + this.ph2);
      o.shrugR = 0.09 + 0.015 * sh2;
      o.shrugL = 0.065 + 0.015 * sh3;
      if (drag) {
        if (this.legR) {
          o.thighR = DOWN + 0.14;
          o.shinR = o.thighR - 0.42;
          o.thighL = PI - 0.26;
          o.shinL = PI - 0.04;
        } else {
          o.thighL = DOWN + 0.14;
          o.shinL = o.thighL - 0.42;
          o.thighR = PI - 0.26;
          o.shinR = PI - 0.04;
        }
      } else {
        o.thighR = DOWN + 0.12;
        o.shinR = DOWN - 0.14;
        o.thighL = DOWN - 0.14;
        o.shinL = DOWN - 0.34;
      }
    }
  }

  /** Barricade assault overlay applied to the current (idle) locomotion base. */
  private applyAttack(plan: RigPlan, t: number, o: RigPose): void {
    const c = clamp(this.attackCycle, 0, 1);
    const cWind = 0.36;
    const cHit = 0.54;
    const cHold = 0.78;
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

    if (style === 'forehead') {
      // Rear back on the haunches, then slam forehead/teeth down-forward.
      o.torso += -0.34 * wind + 0.58 * strike;
      o.neck += -0.4 * wind + 0.6 * strike;
      o.headTilt += -0.3 * wind + 0.5 * strike;
      o.jaw = lerp(lerp(o.jaw, 0.85, wind), 0.22, strike);
      o.rootX += -0.055 * wind + 0.155 * strike;
      o.rootY += 0.035 * wind - 0.055 * strike;
      o.upperArmR += -0.35 * wind - 0.3 * strike;
      o.foreArmR += -0.2 * wind - 0.15 * strike;
      o.upperArmL += -0.3 * wind - 0.35 * strike;
      o.foreArmL += -0.15 * wind - 0.2 * strike;
      o.shrugR += 0.04 * wind + 0.05 * strike;
      o.shrugL += 0.03 * wind + 0.04 * strike;
    } else if (style === 'bite') {
      // Gape, lunge the head forward, snap shut.
      o.torso += -0.16 * wind + 0.3 * strike;
      o.neck += -0.26 * wind + 0.5 * strike;
      o.headTilt += -0.18 * wind + 0.22 * strike;
      o.jaw = lerp(lerp(o.jaw, 0.97, wind), 0.06, strike);
      o.rootX += -0.035 * wind + 0.135 * strike;
      o.rootY += 0.02 * wind - 0.03 * strike;
      o.upperArmR += -0.22 * wind - 0.25 * strike;
      o.upperArmL += -0.2 * wind - 0.3 * strike;
      o.foreArmR += -0.1 * wind - 0.12 * strike;
      o.foreArmL += -0.1 * wind - 0.12 * strike;
      o.shrugR += 0.03 * wind + 0.03 * strike;
      o.shrugL += 0.025 * wind + 0.03 * strike;
    } else if (style === 'elbow') {
      // Hoist the swollen arm overhead, then drive the elbow spike downward.
      // If the brute lost its huge right arm, the remaining left arm takes over.
      const useLeftArm = !this.armR && this.armL;
      o.torso += -0.26 * wind + 0.44 * strike;
      o.neck += -0.12 * wind + 0.28 * strike;
      o.headTilt += -0.05 * wind + 0.18 * strike;
      o.jaw = lerp(lerp(o.jaw, 0.7, wind), 0.35, strike);
      o.rootX += -0.04 * wind + 0.15 * strike;
      o.rootY += 0.04 * wind - 0.06 * strike;
      if (useLeftArm) {
        o.upperArmL = lerp(lerp(o.upperArmL, 2.02, wind), -0.72, strike);
        o.foreArmL = lerp(lerp(o.foreArmL, 2.72, wind), -1.82, strike);
        o.shrugL += 0.09 * wind - 0.02 * strike;
        o.upperArmR += -0.3 * wind + 0.35 * strike;
        o.foreArmR += -0.1 * wind + 0.25 * strike;
        o.shrugR += -0.03 * wind + 0.02 * strike;
      } else {
        o.upperArmR = lerp(lerp(o.upperArmR, 2.02, wind), -0.72, strike);
        o.foreArmR = lerp(lerp(o.foreArmR, 2.72, wind), -1.82, strike);
        o.upperArmL += -0.3 * wind + 0.35 * strike;
        o.foreArmL += -0.1 * wind + 0.25 * strike;
        o.shrugR += 0.09 * wind - 0.02 * strike;
        o.shrugL += -0.03 * wind + 0.02 * strike;
      }
    } else if (style === 'jaw') {
      // Unhinge the jaw, whip the long neck forward, clamp down.
      o.torso += -0.24 * wind + 0.34 * strike;
      o.neck += -0.5 * wind + 0.95 * strike;
      o.headTilt += -0.24 * wind + 0.32 * strike;
      o.jaw = lerp(lerp(o.jaw, 1, wind), 0.1, strike);
      o.rootX += -0.05 * wind + 0.12 * strike;
      o.rootY += 0.025 * wind - 0.035 * strike;
      o.upperArmR += 0.3 * wind - 0.55 * strike;
      o.foreArmR += 0.2 * wind - 0.25 * strike;
      o.upperArmL += 0.28 * wind - 0.5 * strike;
      o.foreArmL += 0.18 * wind - 0.2 * strike;
      o.shrugR += 0.05 * wind - 0.02 * strike;
      o.shrugL += 0.045 * wind - 0.02 * strike;
    } else {
      // slam: both arms overhead, then crushed straight down.
      o.torso += -0.3 * wind + 0.56 * strike;
      o.neck += -0.22 * wind + 0.36 * strike;
      o.headTilt += -0.1 * wind + 0.22 * strike;
      o.jaw = lerp(lerp(o.jaw, 0.8, wind), 0.4, strike);
      o.rootX += -0.055 * wind + 0.165 * strike;
      o.rootY += 0.06 * wind - 0.075 * strike;
      o.upperArmL = lerp(lerp(o.upperArmL, 2.08, wind), -0.95, strike);
      o.foreArmL = lerp(lerp(o.foreArmL, 2.46, wind), -1.25, strike);
      o.upperArmR = lerp(lerp(o.upperArmR, 1.92, wind), -0.82, strike);
      o.foreArmR = lerp(lerp(o.foreArmR, 2.3, wind), -1.18, strike);
      o.shrugL += 0.09 * wind - 0.04 * strike;
      o.shrugR += 0.09 * wind - 0.04 * strike;
    }

    if (grind > 0) {
      const gs = 0.028 * grind * (this.reducedMotion ? 0.35 : 1);
      o.torso += gs * Math.sin(t * 67 + this.ph1);
      o.neck += gs * Math.sin(t * 73 + this.ph2);
      o.upperArmR += gs * 1.5 * Math.sin(t * 59 + this.ph3);
      o.upperArmL -= gs * 1.2 * Math.sin(t * 57 + this.ph1);
      o.jaw += 0.08 * grind * Math.sin(t * 81 + this.ph2);
      o.rootX += 0.012 * grind * Math.sin(t * 63 + this.ph2);
    }
  }
}
