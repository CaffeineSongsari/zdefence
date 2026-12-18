import type { Enemy, EnemyType, Vec2 } from '../game/types';

/** Number of primary articulated joints in an infected rig. */
export const RIG_JOINT_COUNT = 12;

export type RigJointName =
  | 'pelvis'
  | 'spine'
  | 'head'
  | 'jaw'
  | 'shoulderL'
  | 'elbowL'
  | 'shoulderR'
  | 'elbowR'
  | 'hipL'
  | 'kneeL'
  | 'hipR'
  | 'kneeR';

export const RIG_JOINT_NAMES: readonly RigJointName[] = [
  'pelvis',
  'spine',
  'head',
  'jaw',
  'shoulderL',
  'elbowL',
  'shoulderR',
  'elbowR',
  'hipL',
  'kneeL',
  'hipR',
  'kneeR',
];

/**
 * Base locomotion family derived from limbs, type and state.
 * - biped: upright walk (possibly asymmetric / enraged)
 * - quad: four-point sprint (runner, enraged non-boss, boss phase >= 2)
 * - crawl: both legs gone, dragging with arms or writhing
 * - drag: one leg gone, lopsided hop/drag
 */
export type Locomotion = 'biped' | 'quad' | 'crawl' | 'drag';

export type PoseAction = 'move' | 'attack' | 'stunned' | 'scream';

/** How an infected slams into a barricade. Never a human punch. */
export type AttackStyle = 'forehead' | 'bite' | 'elbow' | 'slam' | 'jaw';

export type SideMode = 'both' | 'left' | 'right' | 'none';

/** Pure, serialisable pose decision for one infected. */
export interface RigPlan {
  locomotion: Locomotion;
  action: PoseAction;
  /** True for four-point sprinting. */
  quad: boolean;
  /** Both legs are gone: torso must be dragged along the ground. */
  crawling: boolean;
  /** No arms and no legs: only the torso can squirm forward. */
  writhe: boolean;
  oneLegged: boolean;
  armless: boolean;
  legMode: SideMode;
  armMode: SideMode;
  hasLeftArm: boolean;
  hasRightArm: boolean;
  hasLeftLeg: boolean;
  hasRightLeg: boolean;
  armCount: number;
  legCount: number;
  attackStyle: AttackStyle;
  /** Boss phase >= 2: fused shell splits and exposes the white-hot core. */
  exposedCore: boolean;
  enraged: boolean;
  bossPhase: 1 | 2 | 3;
  /** Scream event pose is active. */
  screaming: boolean;
  /** 0..1+ urgency used by the animator for cadence and amplitude. */
  intensity: number;
}

/** Mutable pose channels. Angles are absolute radians in local y-up space (0 = +x, PI/2 = up). */
export interface RigPose {
  /** Horizontal pelvis shift in body units (+ = toward facing). */
  rootX: number;
  /** Pelvis height above ground in body units. */
  rootY: number;
  /** Forward torso lean in radians (positive = lean toward facing). */
  torso: number;
  /** Forward neck bend relative to the torso (negative = thrown back). */
  neck: number;
  /** Extra head tilt relative to the neck (positive = chin down). */
  headTilt: number;
  /** Jaw gape, 0 closed .. 1 fully dislocated. */
  jaw: number;
  upperArmL: number;
  foreArmL: number;
  upperArmR: number;
  foreArmR: number;
  thighL: number;
  shinL: number;
  thighR: number;
  shinR: number;
  /** Shoulder lift (+) or droop (-) along the torso axis, in body units. */
  shrugL: number;
  shrugR: number;
}

export type RigPoseKey = keyof RigPose;

export const RIG_POSE_KEYS: readonly RigPoseKey[] = [
  'rootX',
  'rootY',
  'torso',
  'neck',
  'headTilt',
  'jaw',
  'upperArmL',
  'foreArmL',
  'upperArmR',
  'foreArmR',
  'thighL',
  'shinL',
  'thighR',
  'shinR',
  'shrugL',
  'shrugR',
];

/** Per-type body proportions in normalised body units (nominal height ~ 1). */
export interface RigProportions {
  torsoLength: number;
  neckLength: number;
  headSize: number;
  shoulderWidth: number;
  hipWidth: number;
  upperArmL: number;
  foreArmL: number;
  upperArmR: number;
  foreArmR: number;
  thighL: number;
  shinL: number;
  thighR: number;
  shinR: number;
  armWidthL: number;
  armWidthR: number;
  legWidthL: number;
  legWidthR: number;
  torsoWidth: number;
  headWidth: number;
  /** Standing pelvis height for this type. */
  pelvisY: number;
  /** Static shoulder offsets along the torso axis (negative = dislocated/drooping). */
  shoulderLiftL: number;
  shoulderLiftR: number;
  /** Normalising height used to convert body units to pixels. */
  nominalHeight: number;
}

/**
 * Solved skeleton in local body units, y-up. Facing is applied by the renderer
 * (screenX = baseX + facing * x * scale, screenY = baseY - y * scale).
 */
export interface SolvedRig {
  /** 12 primary joints, in RIG_JOINT_NAMES order. */
  joints: Vec2[];
  pelvis: Vec2;
  spine: Vec2;
  head: Vec2;
  jaw: Vec2;
  shoulderL: Vec2;
  elbowL: Vec2;
  handL: Vec2;
  shoulderR: Vec2;
  elbowR: Vec2;
  handR: Vec2;
  hipL: Vec2;
  kneeL: Vec2;
  footL: Vec2;
  hipR: Vec2;
  kneeR: Vec2;
  footR: Vec2;
  /** Bright thermal core (between pelvis and spine). */
  core: Vec2;
  /** Centre of the skull. */
  headCenter: Vec2;
  torsoAngle: number;
  headAngle: number;
}

export interface RigAnimInput {
  time: number;
  dt: number;
  plan: RigPlan;
  reducedMotion: boolean;
  moving: boolean;
  /** Locomotion cadence multiplier, e.g. 0.4 slow .. 1.4 sprinting. */
  speedScale: number;
  facing: number;
  hitFlash: number;
}

/** Minimal enemy fields needed by the pure rig planner. */
export type RigEnemyInput = Pick<
  Enemy,
  | 'id'
  | 'type'
  | 'variant'
  | 'limbs'
  | 'limbIntegrity'
  | 'moveState'
  | 'attackBarricadeId'
  | 'stunTimer'
  | 'enraged'
  | 'bossPhase'
  | 'hitFlash'
  | 'burning'
  | 'hp'
  | 'maxHp'
  | 'x'
  | 'y'
>;

export type EnemyTypeKey = EnemyType;
