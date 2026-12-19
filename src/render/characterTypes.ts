import type { EnemyType, EnemyVariant, Vec2 } from '../game/types';
import type { RigAnimator } from './rig';
import type { RigPlan } from './rigTypes';

/** Contracted draw context for CharacterRenderer. */
export interface CharacterDrawContext {
  ctx: CanvasRenderingContext2D;
  glowCtx: CanvasRenderingContext2D | null;
  time: number;
  dt: number;
  project: (x: number, y: number, z?: number) => { x: number; y: number };
  tilePx: number;
  reducedMotion: boolean;
  /** Optional global character scale multiplier (default 1; world passes ~1.3). */
  actorScale?: number;
}

/**
 * Per-enemy visual runtime owned by CharacterRenderer and consumed by the
 * enemy figure renderer. Mutated in place each frame (no per-frame allocations).
 */
export interface EnemyVisualState {
  id: number;
  type: EnemyType;
  variant: EnemyVariant;
  animator: RigAnimator;
  /** Screen-space horizontal facing: +1 = toward +x, -1 = toward -x. */
  facing: 1 | -1;
  /** Seconds since first seen. */
  age: number;
  /** 0..1 smoothed moving amount. */
  moveBlend: number;
  /** Remaining scream-pose seconds from `scream` events. */
  screamTimer: number;
  /** Remaining boss phase transition roar seconds. */
  roarTimer: number;
  /** 0..1 decaying boss transition pulse. */
  bossFlash: number;
  /** 0..1 decaying limb-sever / boss transition stagger. */
  stagger: number;
  /** 0..1.6 locomotion cadence estimate. */
  speedNorm: number;
  /** 0..1 decaying damage-event kick (supplements enemy.hitFlash). */
  hitKick: number;
  /** Tile coords of the barricade being attacked, reused object, or null. */
  attackTarget: Vec2 | null;
  /** Previous tile position for velocity estimation. */
  lastX: number;
  lastY: number;
  /** Generation marker used by sync() for cleanup. */
  seenGen: number;
  /** cmd.time of the last animator update. */
  animTime: number;
  /** True once animator has been updated at least once. */
  animInited: boolean;
  /** Cached plan from the last animator update. */
  plan: RigPlan;
  /** sync() time when `plan` was refreshed; lets drawEnemy skip a duplicate decision. */
  planTime?: number;
  /** 0..1 local crowd density computed by sync(); attenuates ground halos / bloom. */
  crowd?: number;
}
