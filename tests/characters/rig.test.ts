import { describe, expect, it } from 'vitest';
import { ENEMIES, ENEMY_TYPES } from '../../src/game/config';
import type { EnemyType, EnemyVariant, LimbSet, Vec2 } from '../../src/game/types';
import {
  RigAnimator,
  Spring,
  blendPose,
  copyPose,
  createNeutralPose,
  decideRigPlan,
  getEnemySeed,
  getFigureHeightPx,
  getFigureHeightTiles,
  getRigProportions,
  hashSeed,
  solveRig,
} from '../../src/render/rig';
import {
  RIG_JOINT_COUNT,
  RIG_JOINT_NAMES,
  RIG_POSE_KEYS,
  type RigAnimInput,
  type RigEnemyInput,
  type RigPlan,
  type RigPose,
  type RigProportions,
  type SolvedRig,
} from '../../src/render/rigTypes';

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

const FULL: LimbSet = { leftArm: true, rightArm: true, leftLeg: true, rightLeg: true };
const NONE: LimbSet = { leftArm: false, rightArm: false, leftLeg: false, rightLeg: false };

function limbs(patch: Partial<LimbSet>): LimbSet {
  return { ...FULL, ...patch };
}

/** mask bits: 0 leftArm, 1 rightArm, 2 leftLeg, 3 rightLeg. */
function limbsFromMask(mask: number): LimbSet {
  return {
    leftArm: (mask & 1) !== 0,
    rightArm: (mask & 2) !== 0,
    leftLeg: (mask & 4) !== 0,
    rightLeg: (mask & 8) !== 0,
  };
}

function makeEnemy(type: EnemyType, patch: Partial<RigEnemyInput> = {}): RigEnemyInput {
  return {
    id: 11,
    type,
    variant: 'normal',
    limbs: { ...FULL },
    limbIntegrity: { leftArm: 1, rightArm: 1, leftLeg: 1, rightLeg: 1 },
    moveState: 'moving',
    attackBarricadeId: null,
    stunTimer: 0,
    enraged: false,
    bossPhase: 1,
    hitFlash: 0,
    burning: false,
    hp: 30,
    maxHp: 30,
    x: 2,
    y: 3,
    ...patch,
  };
}

function planFor(type: EnemyType, patch: Partial<RigEnemyInput> = {}, scream = false): RigPlan {
  return decideRigPlan(makeEnemy(type, patch), scream);
}

function frameInput(plan: RigPlan, time: number, dt: number, patch: Partial<RigAnimInput> = {}): RigAnimInput {
  return {
    time,
    dt,
    plan,
    reducedMotion: false,
    moving: true,
    speedScale: 1,
    facing: 1,
    hitFlash: 0,
    ...patch,
  };
}

interface RunOpts {
  moving?: boolean;
  speedScale?: number;
  reducedMotion?: boolean;
  facing?: number;
  hitFlash?: number;
  dt?: number;
  startTime?: number;
  collect?: (anim: RigAnimator) => void;
}

function runFrames(anim: RigAnimator, plan: RigPlan, seconds: number, opts: RunOpts = {}): number {
  const dt = opts.dt ?? 1 / 60;
  const steps = Math.max(1, Math.round(seconds / dt));
  let t = opts.startTime ?? 0;
  for (let i = 0; i < steps; i++) {
    t += dt;
    anim.update(
      frameInput(plan, t, dt, {
        moving: opts.moving ?? true,
        speedScale: opts.speedScale ?? 1,
        reducedMotion: opts.reducedMotion ?? false,
        facing: opts.facing ?? 1,
        hitFlash: opts.hitFlash ?? 0,
      }),
    );
    opts.collect?.(anim);
  }
  return t;
}

/** Returns human-readable problems (empty = valid: finite pose, 12 finite joints, sane bounds). */
function validateAnimator(anim: RigAnimator): string[] {
  const errs: string[] = [];
  const P = anim.proportions;
  const tag = `${anim.type}`;
  for (const k of RIG_POSE_KEYS) {
    const v = anim.pose[k];
    if (!Number.isFinite(v)) errs.push(`${tag}: pose.${k} not finite (${v})`);
  }
  if (anim.pose.jaw < 0 || anim.pose.jaw > 1) errs.push(`${tag}: jaw out of range ${anim.pose.jaw}`);
  if (anim.pose.rootY < 0.08 || anim.pose.rootY > P.pelvisY + 0.4) errs.push(`${tag}: rootY out of range ${anim.pose.rootY}`);
  if (Math.abs(anim.pose.rootX) > 0.45) errs.push(`${tag}: rootX out of range ${anim.pose.rootX}`);
  const sk = anim.skeleton;
  if (!Array.isArray(sk.joints) || sk.joints.length !== RIG_JOINT_COUNT) {
    errs.push(`${tag}: joints length ${sk.joints?.length}`);
    return errs;
  }
  for (let i = 0; i < RIG_JOINT_COUNT; i++) {
    const j = sk.joints[i];
    if (!Number.isFinite(j.x) || !Number.isFinite(j.y)) errs.push(`${tag}: joint ${i} not finite`);
    if (Math.abs(j.x) > 3.5 || Math.abs(j.y) > 3.5) errs.push(`${tag}: joint ${i} out of envelope (${j.x}, ${j.y})`);
  }
  for (const key of ['handL', 'handR', 'footL', 'footR', 'core', 'headCenter'] as const) {
    const pt = sk[key];
    if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) errs.push(`${tag}: ${key} not finite`);
  }
  if (!Number.isFinite(sk.torsoAngle) || !Number.isFinite(sk.headAngle)) errs.push(`${tag}: angles not finite`);
  if (!Number.isFinite(anim.attackCycle) || anim.attackCycle < 0 || anim.attackCycle >= 1) {
    errs.push(`${tag}: attackCycle out of range ${anim.attackCycle}`);
  }
  if (!Number.isFinite(anim.hitJolt) || anim.hitJolt < 0 || anim.hitJolt > 1) errs.push(`${tag}: hitJolt out of range ${anim.hitJolt}`);
  if (!Number.isFinite(anim.scream) || anim.scream < 0 || anim.scream > 1) errs.push(`${tag}: scream out of range ${anim.scream}`);
  if (anim.facing !== 1 && anim.facing !== -1) errs.push(`${tag}: facing ${anim.facing}`);
  return errs;
}

function maxPoseDiff(a: RigAnimator, b: RigAnimator): number {
  let d = 0;
  for (const k of RIG_POSE_KEYS) d = Math.max(d, Math.abs(a.pose[k] - b.pose[k]));
  return d;
}

/* ------------------------------------------------------------------ */
/* 1. decideRigPlan                                                    */
/* ------------------------------------------------------------------ */

describe('decideRigPlan', () => {
  it('all 16 limb combinations obey count/locomotion rules for every type', () => {
    for (const type of ENEMY_TYPES) {
      for (let mask = 0; mask < 16; mask++) {
        const l = limbsFromMask(mask);
        const plan = decideRigPlan(makeEnemy(type, { limbs: l }));
        const armCount = (l.leftArm ? 1 : 0) + (l.rightArm ? 1 : 0);
        const legCount = (l.leftLeg ? 1 : 0) + (l.rightLeg ? 1 : 0);

        expect(plan.armCount).toBe(armCount);
        expect(plan.legCount).toBe(legCount);
        expect(plan.hasLeftArm).toBe(l.leftArm);
        expect(plan.hasRightArm).toBe(l.rightArm);
        expect(plan.hasLeftLeg).toBe(l.leftLeg);
        expect(plan.hasRightLeg).toBe(l.rightLeg);
        expect(plan.armMode).toBe(armCount === 2 ? 'both' : armCount === 1 ? (l.leftArm ? 'left' : 'right') : 'none');
        expect(plan.legMode).toBe(legCount === 2 ? 'both' : legCount === 1 ? (l.leftLeg ? 'left' : 'right') : 'none');
        expect(plan.armless).toBe(armCount === 0);

        if (legCount === 0) {
          expect(plan.locomotion).toBe('crawl');
          expect(plan.crawling).toBe(true);
          expect(plan.writhe).toBe(armCount === 0);
          expect(plan.quad).toBe(false);
          expect(plan.oneLegged).toBe(false);
        } else if (legCount === 1) {
          expect(plan.locomotion).toBe('drag');
          expect(plan.oneLegged).toBe(true);
          expect(plan.crawling).toBe(false);
          expect(plan.writhe).toBe(false);
          expect(plan.quad).toBe(false);
        } else {
          const expectQuad = armCount >= 1 && (type === 'runner' || (type === 'colossus' && false));
          expect(plan.locomotion).toBe(expectQuad ? 'quad' : 'biped');
          expect(plan.quad).toBe(expectQuad);
          expect(plan.crawling).toBe(false);
          expect(plan.writhe).toBe(false);
          expect(plan.oneLegged).toBe(false);
        }

        const expectedStyle =
          type === 'walker'
            ? armCount >= 1
              ? 'forehead'
              : 'bite'
            : type === 'brute'
              ? armCount >= 1
                ? 'elbow'
                : 'bite'
              : type === 'screamer'
                ? 'jaw'
                : type === 'colossus'
                  ? 'slam'
                  : 'bite';
        expect(plan.attackStyle).toBe(expectedStyle);
        expect(plan.action).toBe('move');
        expect(plan.screaming).toBe(false);
        expect(plan.exposedCore).toBe(false);
        expect(plan.bossPhase).toBe(1);
        expect(plan.enraged).toBe(false);
        expect(plan.intensity).toBeGreaterThanOrEqual(0.75);
        expect(plan.intensity).toBeLessThanOrEqual(1.35);
      }
    }
  });

  it('is robust to missing, malformed and half-specified data', () => {
    const missing = decideRigPlan({} as RigEnemyInput);
    expect(missing.locomotion).toBe('biped');
    expect(missing.armCount).toBe(2);
    expect(missing.legCount).toBe(2);
    expect(missing.armMode).toBe('both');
    expect(missing.attackStyle).toBe('forehead');
    expect(missing.action).toBe('move');
    expect(missing.bossPhase).toBe(1);
    expect(missing.intensity).toBeGreaterThanOrEqual(0.75);

    const emptyLimbs = decideRigPlan({ ...makeEnemy('walker'), limbs: {} as LimbSet });
    expect(emptyLimbs.armCount).toBe(0);
    expect(emptyLimbs.legCount).toBe(0);
    expect(emptyLimbs.locomotion).toBe('crawl');
    expect(emptyLimbs.crawling).toBe(true);
    expect(emptyLimbs.writhe).toBe(true);
    expect(emptyLimbs.attackStyle).toBe('bite');

    const nullLimbs = decideRigPlan({ ...makeEnemy('brute'), limbs: undefined as unknown as LimbSet });
    expect(nullLimbs.armCount).toBe(2);
    expect(nullLimbs.legCount).toBe(2);
    expect(nullLimbs.locomotion).toBe('biped');
    expect(nullLimbs.attackStyle).toBe('elbow');

    const partial = decideRigPlan({ ...makeEnemy('walker'), limbs: { leftArm: true } as LimbSet });
    expect(partial.armMode).toBe('left');
    expect(partial.legMode).toBe('none');
    expect(partial.legCount).toBe(0);
    expect(partial.crawling).toBe(true);
    expect(partial.writhe).toBe(false);
    expect(partial.attackStyle).toBe('forehead');

    const weird = decideRigPlan({
      ...makeEnemy('colossus'),
      stunTimer: NaN,
      moveState: 'bogus' as RigEnemyInput['moveState'],
      bossPhase: 99 as 1 | 2 | 3,
      enraged: 1 as unknown as boolean,
      attackBarricadeId: undefined as unknown as null,
    });
    expect(weird.bossPhase).toBe(3);
    expect(weird.exposedCore).toBe(true);
    expect(weird.locomotion).toBe('quad');
    expect(weird.action).toBe('move');
    expect(weird.enraged).toBe(false);
    expect(weird.intensity).toBeLessThanOrEqual(1.35);
    expect(decideRigPlan({ ...makeEnemy('colossus'), bossPhase: -2 as 1 | 2 | 3 }).bossPhase).toBe(1);
    expect(decideRigPlan({ ...makeEnemy('walker'), bossPhase: 2 }).bossPhase).toBe(2);
  });

  it('applies action precedence stunned > scream > attack > move', () => {
    const attacking: Partial<RigEnemyInput> = { moveState: 'attacking', attackBarricadeId: 4 };
    const moving: Partial<RigEnemyInput> = { moveState: 'moving', attackBarricadeId: null };

    expect(decideRigPlan(makeEnemy('walker', moving)).action).toBe('move');
    const scream = decideRigPlan(makeEnemy('walker', moving), true);
    expect(scream.action).toBe('scream');
    expect(scream.screaming).toBe(true);
    expect(scream.intensity).toBeGreaterThan(decideRigPlan(makeEnemy('walker', moving)).intensity);

    expect(decideRigPlan(makeEnemy('walker', attacking)).action).toBe('attack');
    expect(decideRigPlan(makeEnemy('walker', { attackBarricadeId: 0 })).action).toBe('attack');
    expect(decideRigPlan(makeEnemy('walker', { moveState: 'attacking' })).action).toBe('attack');
    expect(decideRigPlan(makeEnemy('walker', { attackBarricadeId: 4 }), true).action).toBe('scream');

    const stunByTimer = decideRigPlan(makeEnemy('walker', { ...moving, stunTimer: 0.05 }), true);
    expect(stunByTimer.action).toBe('stunned');
    expect(stunByTimer.screaming).toBe(false);
    expect(decideRigPlan(makeEnemy('walker', { ...attacking, moveState: 'stunned' }), true).action).toBe('stunned');
    expect(decideRigPlan(makeEnemy('walker', { ...attacking, stunTimer: 2 }), true).action).toBe('stunned');

    expect(decideRigPlan(makeEnemy('walker', { stunTimer: 0, moveState: 'moving' })).action).toBe('move');
    expect(decideRigPlan(makeEnemy('walker', { stunTimer: -3, moveState: 'moving' })).action).toBe('move');
  });

  it('picks the attack style from type and remaining arms', () => {
    expect(planFor('walker').attackStyle).toBe('forehead');
    expect(planFor('walker', { limbs: limbs({ rightArm: false }) }).attackStyle).toBe('forehead');
    expect(planFor('walker', { limbs: limbs({ leftArm: false }) }).attackStyle).toBe('forehead');
    expect(planFor('walker', { limbs: NONE }).attackStyle).toBe('bite');

    expect(planFor('runner').attackStyle).toBe('bite');
    expect(planFor('runner', { limbs: NONE }).attackStyle).toBe('bite');
    expect(planFor('runner', { limbs: limbs({ leftArm: false, rightArm: false, leftLeg: false, rightLeg: false }) }).attackStyle).toBe('bite');

    expect(planFor('brute').attackStyle).toBe('elbow');
    expect(planFor('brute', { limbs: limbs({ leftArm: false }) }).attackStyle).toBe('elbow');
    expect(planFor('brute', { limbs: limbs({ rightArm: false }) }).attackStyle).toBe('elbow');
    expect(planFor('brute', { limbs: limbs({ leftArm: false, rightArm: false }) }).attackStyle).toBe('bite');

    expect(planFor('screamer').attackStyle).toBe('jaw');
    expect(planFor('screamer', { limbs: NONE }).attackStyle).toBe('jaw');

    expect(planFor('colossus').attackStyle).toBe('slam');
    expect(planFor('colossus', { limbs: NONE }).attackStyle).toBe('slam');
  });

  it('enraged non-bosses go quad with arms; boss phase 2+ goes quad and exposes the core', () => {
    for (const type of ['walker', 'runner', 'brute', 'screamer'] as const) {
      const calm = planFor(type);
      const enraged = planFor(type, { enraged: true });
      expect(calm.quad).toBe(type === 'runner');
      expect(enraged.locomotion).toBe('quad');
      expect(enraged.quad).toBe(true);
      expect(enraged.enraged).toBe(true);

      const armlessEnraged = planFor(type, { enraged: true, limbs: limbs({ leftArm: false, rightArm: false }) });
      expect(armlessEnraged.locomotion).toBe(type === 'runner' ? 'biped' : type === 'screamer' || type === 'walker' || type === 'brute' ? 'biped' : 'quad');
      expect(armlessEnraged.quad).toBe(false);

      expect(planFor(type, { enraged: true, limbs: limbs({ rightLeg: false }) }).locomotion).toBe('drag');
      expect(planFor(type, { enraged: true, limbs: limbs({ leftLeg: false }) }).locomotion).toBe('drag');
      const crawling = planFor(type, { enraged: true, limbs: limbs({ leftLeg: false, rightLeg: false }) });
      expect(crawling.locomotion).toBe('crawl');
      expect(crawling.crawling).toBe(true);
      expect(crawling.quad).toBe(false);
      expect(crawling.enraged).toBe(true);
      // crawling + armless still writhes, even when enraged
      expect(planFor(type, { enraged: true, limbs: limbs({ leftLeg: false, rightLeg: false, leftArm: false, rightArm: false }) }).writhe).toBe(true);
    }

    const p1 = planFor('colossus', { bossPhase: 1 });
    const p2 = planFor('colossus', { bossPhase: 2, enraged: true });
    const p3 = planFor('colossus', { bossPhase: 3, enraged: true });
    expect(p1.locomotion).toBe('biped');
    expect(p1.quad).toBe(false);
    expect(p1.exposedCore).toBe(false);
    expect(p2.locomotion).toBe('quad');
    expect(p2.exposedCore).toBe(true);
    expect(p2.bossPhase).toBe(2);
    expect(p3.locomotion).toBe('quad');
    expect(p3.exposedCore).toBe(true);
    expect(p3.bossPhase).toBe(3);

    // enraged is not enough to turn a phase-1 colossus into a quadruped
    expect(planFor('colossus', { bossPhase: 1, enraged: true }).locomotion).toBe('biped');
    // missing arms stop phase 2+ from going quad (immune limbs guard)
    expect(planFor('colossus', { bossPhase: 2, limbs: limbs({ leftArm: false, rightArm: false }) }).locomotion).toBe('biped');
    // limbs lost still override boss phase
    expect(planFor('colossus', { bossPhase: 3, limbs: limbs({ leftLeg: false }) }).locomotion).toBe('drag');
    expect(planFor('colossus', { bossPhase: 3, limbs: limbs({ leftLeg: false, rightLeg: false }) }).locomotion).toBe('crawl');
    // exposed core purely from boss phase >= 2
    expect(planFor('walker', { bossPhase: 2 }).exposedCore).toBe(true);
    expect(planFor('walker', { bossPhase: 1 }).exposedCore).toBe(false);
  });

  it('keeps intensity within 0.75..1.35 and responsive to threat state', () => {
    const calm = planFor('screamer');
    const enraged = planFor('screamer', { enraged: true });
    expect(enraged.intensity).toBeGreaterThan(calm.intensity);

    const b1 = planFor('colossus', { bossPhase: 1 });
    const b2 = planFor('colossus', { bossPhase: 2, enraged: true });
    const b3 = planFor('colossus', { bossPhase: 3, enraged: true });
    expect(b2.intensity).toBeGreaterThan(b1.intensity);
    expect(b3.intensity).toBeGreaterThan(b2.intensity);

    const crawl = planFor('walker', { limbs: limbs({ leftLeg: false, rightLeg: false }) });
    const writhe = planFor('walker', { limbs: { ...NONE } });
    expect(writhe.intensity).toBeLessThan(crawl.intensity);
    expect(planFor('walker', { stunTimer: 5 }).intensity).toBeLessThan(planFor('walker').intensity);

    for (const type of ENEMY_TYPES) {
      for (const l of [FULL, { ...NONE }]) {
        for (const scream of [false, true]) {
          for (const stunned of [false, true]) {
            const plan = decideRigPlan(
              makeEnemy(type, { limbs: l, enraged: true, bossPhase: 3, stunTimer: stunned ? 1 : 0 }),
              scream,
            );
            expect(Number.isFinite(plan.intensity)).toBe(true);
            expect(plan.intensity).toBeGreaterThanOrEqual(0.75);
            expect(plan.intensity).toBeLessThanOrEqual(1.35);
          }
        }
      }
    }
  });
});

/* ------------------------------------------------------------------ */
/* 2. Proportions & figure height                                      */
/* ------------------------------------------------------------------ */

describe('proportions and figure height', () => {
  it('getRigProportions returns fresh, valid and distinct type silhouettes', () => {
    const seen = new Set<string>();
    for (const type of ENEMY_TYPES) {
      const p = getRigProportions(type);
      for (const k of Object.keys(p) as (keyof RigProportions)[]) {
        expect(Number.isFinite(p[k]), `${type}.${k}`).toBe(true);
        if (k === 'shoulderLiftL' || k === 'shoulderLiftR') continue;
        expect(p[k], `${type}.${k}`).toBeGreaterThan(0);
      }
      expect(p.nominalHeight).toBeCloseTo(p.pelvisY + p.torsoLength + p.neckLength + p.headSize, 10);
      expect(p.nominalHeight).toBeGreaterThan(0.8);
      expect(p.nominalHeight).toBeLessThan(1.7);
      seen.add(JSON.stringify(p));

      const copy = getRigProportions(type);
      expect(copy).not.toBe(p);
      expect(copy).toEqual(p);
      copy.torsoLength = 99;
      expect(getRigProportions(type).torsoLength).toBe(p.torsoLength);
    }
    expect(seen.size).toBe(5);
  });

  it('encodes grotesque per-type silhouettes', () => {
    const w = getRigProportions('walker');
    const r = getRigProportions('runner');
    const b = getRigProportions('brute');
    const s = getRigProportions('screamer');
    const c = getRigProportions('colossus');

    // walker: dislocated, drooping left shoulder
    expect(w.shoulderLiftL).toBeLessThan(-0.04);
    expect(w.shoulderLiftL).toBeLessThan(w.shoulderLiftR - 0.05);

    // runner: long forearms hanging below the knees, smaller torso/head
    expect(r.foreArmL).toBeGreaterThan(r.shinL);
    expect(r.foreArmR).toBeGreaterThan(r.shinR);
    expect(r.pelvisY + r.torsoLength - (r.upperArmL + r.foreArmL)).toBeLessThan(r.pelvisY - r.thighL);
    expect(r.torsoLength).toBeLessThan(w.torsoLength);
    expect(r.headSize).toBeLessThan(w.headSize);
    expect(r.torsoWidth).toBeLessThan(w.torsoWidth);

    // brute: asymmetric swollen right arm/shoulder, huge chest, heavy legs
    expect(b.upperArmR).toBeGreaterThan(b.upperArmL * 1.4);
    expect(b.foreArmR).toBeGreaterThan(b.foreArmL * 1.4);
    expect(b.armWidthR).toBeGreaterThan(b.armWidthL * 1.4);
    expect(b.armWidthR).toBeGreaterThan(w.armWidthR * 1.6);
    expect(b.shoulderLiftR).toBeGreaterThan(b.shoulderLiftL + 0.05);
    expect(b.torsoWidth).toBeGreaterThan(w.torsoWidth * 1.5);
    expect(b.torsoLength).toBeGreaterThan(w.torsoLength * 1.4);
    expect(b.thighL + b.shinL).toBeGreaterThan(w.thighL + w.shinL + 0.08);

    // screamer: long thin neck, thin torso, oversized jaw-heavy head
    expect(s.neckLength).toBeGreaterThan(w.neckLength * 2);
    expect(s.torsoWidth).toBeLessThan(w.torsoWidth);
    expect(s.headSize).toBeGreaterThan(w.headSize);
    expect(s.headWidth).toBeGreaterThan(w.headWidth);

    // colossus: massive torso/arms/legs/head/neck
    const massive: (keyof RigProportions)[] = [
      'torsoLength',
      'torsoWidth',
      'upperArmL',
      'upperArmR',
      'foreArmL',
      'foreArmR',
      'thighL',
      'thighR',
      'shinL',
      'shinR',
      'armWidthL',
      'armWidthR',
      'legWidthL',
      'legWidthR',
      'shoulderWidth',
      'hipWidth',
      'headSize',
      'neckLength',
    ];
    for (const k of massive) {
      expect(c[k], `colossus.${k} > walker`).toBeGreaterThan(w[k]);
      expect(c[k], `colossus.${k} > brute`).toBeGreaterThan(b[k]);
    }
    expect(c.headSize).toBeGreaterThan(b.headSize * 1.15);
  });

  it('scales visual height by type and radius with safe clamping', () => {
    const ranges: Record<EnemyType, [number, number]> = {
      walker: [1.2, 1.3],
      runner: [1.05, 1.15],
      brute: [1.55, 1.7],
      screamer: [1.2, 1.3],
      colossus: [2.2, 2.4],
    };
    for (const type of ENEMY_TYPES) {
      const defRadius = ENEMIES[type].radius;
      const h = getFigureHeightTiles(type, defRadius);
      expect(h, type).toBeGreaterThanOrEqual(ranges[type][0]);
      expect(h, type).toBeLessThanOrEqual(ranges[type][1]);
      expect(getFigureHeightPx(type, defRadius, 80)).toBeCloseTo(h * 80, 10);
      expect(getFigureHeightTiles(type, defRadius * 2)).toBeCloseTo(h * 2, 10);

      for (const odd of [0, -1, NaN, Infinity, -Infinity, undefined as unknown as number, '0.3' as unknown as number]) {
        const v = getFigureHeightTiles(type, odd);
        expect(Number.isFinite(v), `${type} odd=${String(odd)}`).toBe(true);
        expect(v).toBeGreaterThan(0);
        expect(v).toBe(h);
      }
      const tiny = getFigureHeightTiles(type, 1e-6);
      expect(tiny).toBeGreaterThanOrEqual(0.3);
      expect(tiny).toBeLessThan(0.8);
      const huge = getFigureHeightTiles(type, 1e6);
      expect(huge).toBeLessThanOrEqual(10);
      expect(Number.isFinite(huge)).toBe(true);
    }
    expect(getFigureHeightPx('walker', 0.24, NaN)).toBe(0);
    expect(getFigureHeightPx('walker', 0.24, -10)).toBe(0);
    expect(getFigureHeightTiles('bogus' as EnemyType, 0.24)).toBe(getFigureHeightTiles('walker', 0.24));
  });
});

/* ------------------------------------------------------------------ */
/* 3. Pose helpers & solveRig                                          */
/* ------------------------------------------------------------------ */

describe('pose helpers and solveRig', () => {
  it('createNeutralPose / copyPose / blendPose are independent and exact', () => {
    const neutral = createNeutralPose();
    for (const k of RIG_POSE_KEYS) expect(Number.isFinite(neutral[k])).toBe(true);
    expect(neutral.torso).toBe(0);
    expect(neutral.neck).toBe(0);
    expect(neutral.headTilt).toBe(0);
    expect(neutral.jaw).toBeGreaterThanOrEqual(0);
    expect(neutral.jaw).toBeLessThan(0.2);
    expect(neutral.upperArmL).toBeCloseTo(-Math.PI / 2, 12);
    expect(neutral.foreArmL).toBeCloseTo(-Math.PI / 2, 12);
    expect(neutral.upperArmR).toBeCloseTo(-Math.PI / 2, 12);
    expect(neutral.foreArmR).toBeCloseTo(-Math.PI / 2, 12);
    expect(neutral.thighL).toBeCloseTo(-Math.PI / 2, 12);
    expect(neutral.shinL).toBeCloseTo(-Math.PI / 2, 12);
    expect(neutral.thighR).toBeCloseTo(-Math.PI / 2, 12);
    expect(neutral.shinR).toBeCloseTo(-Math.PI / 2, 12);
    expect(neutral.shrugL).toBe(0);
    expect(neutral.shrugR).toBe(0);

    const out = createNeutralPose();
    expect(createNeutralPose(out)).toBe(out);

    const a = createNeutralPose();
    a.rootX = 1;
    a.rootY = 0.3;
    a.torso = 0.25;
    a.neck = -0.1;
    a.jaw = 0.2;
    a.upperArmR = -0.5;
    a.foreArmL = 0.75;
    a.shrugL = -0.1;
    const b = createNeutralPose();
    b.rootX = 3;
    b.rootY = 0.7;
    b.torso = 0.75;
    b.neck = 0.3;
    b.jaw = 1;
    b.upperArmR = 0.5;
    b.foreArmL = -0.25;
    b.shrugL = 0.1;

    const copied = createNeutralPose();
    expect(copyPose(copied, a)).toBe(copied);
    for (const k of RIG_POSE_KEYS) expect(copied[k]).toBe(a[k]);
    expect(copied).not.toBe(a);
    copied.torso = 9;
    expect(a.torso).toBe(0.25);

    const mid = blendPose(createNeutralPose(), a, b, 0.5);
    expect(mid.rootX).toBeCloseTo(2, 12);
    expect(mid.rootY).toBeCloseTo(0.5, 12);
    expect(mid.torso).toBeCloseTo(0.5, 12);
    expect(mid.neck).toBeCloseTo(0.1, 12);
    expect(mid.jaw).toBeCloseTo(0.6, 12);
    expect(mid.upperArmR).toBeCloseTo(0, 12);
    expect(mid.foreArmL).toBeCloseTo(0.25, 12);
    expect(mid.shrugL).toBeCloseTo(0, 12);

    const atA = blendPose(createNeutralPose(), a, b, 0);
    const atB = blendPose(createNeutralPose(), a, b, 1);
    for (const k of RIG_POSE_KEYS) {
      expect(atA[k]).toBeCloseTo(a[k], 12);
      expect(atB[k]).toBeCloseTo(b[k], 12);
    }
    const clampedLow = blendPose(createNeutralPose(), a, b, -3);
    const clampedHigh = blendPose(createNeutralPose(), a, b, 7);
    for (const k of RIG_POSE_KEYS) {
      expect(clampedLow[k]).toBeCloseTo(a[k], 12);
      expect(clampedHigh[k]).toBeCloseTo(b[k], 12);
    }

    // Aliasing out === a / out === b.
    const aliasA = copyPose(createNeutralPose(), a);
    expect(blendPose(aliasA, aliasA, b, 0.25)).toBe(aliasA);
    expect(aliasA.rootX).toBeCloseTo(1.5, 12);
    expect(aliasA.torso).toBeCloseTo(0.375, 12);
    const aliasB = copyPose(createNeutralPose(), b);
    expect(blendPose(aliasB, a, aliasB, 0.25)).toBe(aliasB);
    expect(aliasB.rootX).toBeCloseTo(1.5, 12);

    const safe = blendPose(createNeutralPose(), a, b, NaN);
    expect(safe.rootX).toBeCloseTo(a.rootX, 12);
    expect(Number.isFinite(safe.torso)).toBe(true);
  });

  it('solveRig matches the contract formulas and joint order', () => {
    const P = getRigProportions('brute');
    const pose = createNeutralPose();
    pose.rootX = 0.12;
    pose.rootY = 0.5;
    pose.torso = 0.3;
    pose.neck = 0.2;
    pose.headTilt = 0.15;
    pose.jaw = 0.8;
    pose.upperArmL = -1.1;
    pose.foreArmL = 0.4;
    pose.upperArmR = -0.6;
    pose.foreArmR = -1.9;
    pose.thighL = -1.3;
    pose.shinL = -2.0;
    pose.thighR = -1.75;
    pose.shinR = -1.5;
    pose.shrugL = 0.03;
    pose.shrugR = -0.04;

    const rig = solveRig(P, pose);
    expect(rig.joints).toHaveLength(RIG_JOINT_COUNT);

    const pt = (x: number, y: number): Vec2 => ({ x, y });
    const torsoAngle = Math.PI / 2 - pose.torso;
    const neckAngle = torsoAngle - pose.neck;
    const headAngle = neckAngle - pose.headTilt;
    const pelvis = pt(pose.rootX, pose.rootY);
    const spine = pt(pelvis.x + P.torsoLength * Math.cos(torsoAngle), pelvis.y + P.torsoLength * Math.sin(torsoAngle));
    const head = pt(spine.x + P.neckLength * Math.cos(neckAngle), spine.y + P.neckLength * Math.sin(neckAngle));
    const headCenter = pt(head.x + 0.5 * P.headSize * Math.cos(headAngle), head.y + 0.5 * P.headSize * Math.sin(headAngle));
    const jawDrop = 0.18 + 0.55 * pose.jaw;
    const jaw = pt(
      headCenter.x + P.headSize * (0.42 * Math.cos(headAngle - Math.PI / 2) - jawDrop * Math.cos(headAngle)),
      headCenter.y + P.headSize * (0.42 * Math.sin(headAngle - Math.PI / 2) - jawDrop * Math.sin(headAngle)),
    );
    const perp = pt(Math.sin(torsoAngle), -Math.cos(torsoAngle));
    const shoulderL = pt(
      spine.x - P.shoulderWidth * perp.x + (P.shoulderLiftL + pose.shrugL) * Math.cos(torsoAngle),
      spine.y - P.shoulderWidth * perp.y + (P.shoulderLiftL + pose.shrugL) * Math.sin(torsoAngle),
    );
    const shoulderR = pt(
      spine.x + P.shoulderWidth * perp.x + (P.shoulderLiftR + pose.shrugR) * Math.cos(torsoAngle),
      spine.y + P.shoulderWidth * perp.y + (P.shoulderLiftR + pose.shrugR) * Math.sin(torsoAngle),
    );
    const elbowL = pt(shoulderL.x + P.upperArmL * Math.cos(pose.upperArmL), shoulderL.y + P.upperArmL * Math.sin(pose.upperArmL));
    const handL = pt(elbowL.x + P.foreArmL * Math.cos(pose.foreArmL), elbowL.y + P.foreArmL * Math.sin(pose.foreArmL));
    const elbowR = pt(shoulderR.x + P.upperArmR * Math.cos(pose.upperArmR), shoulderR.y + P.upperArmR * Math.sin(pose.upperArmR));
    const handR = pt(elbowR.x + P.foreArmR * Math.cos(pose.foreArmR), elbowR.y + P.foreArmR * Math.sin(pose.foreArmR));
    const hipL = pt(pelvis.x - P.hipWidth * 0.5, pelvis.y);
    const kneeL = pt(hipL.x + P.thighL * Math.cos(pose.thighL), hipL.y + P.thighL * Math.sin(pose.thighL));
    const footL = pt(kneeL.x + P.shinL * Math.cos(pose.shinL), kneeL.y + P.shinL * Math.sin(pose.shinL));
    const hipR = pt(pelvis.x + P.hipWidth * 0.5, pelvis.y);
    const kneeR = pt(hipR.x + P.thighR * Math.cos(pose.thighR), hipR.y + P.thighR * Math.sin(pose.thighR));
    const footR = pt(kneeR.x + P.shinR * Math.cos(pose.shinR), kneeR.y + P.shinR * Math.sin(pose.shinR));
    const core = pt(pelvis.x + 0.62 * (spine.x - pelvis.x), pelvis.y + 0.62 * (spine.y - pelvis.y));

    const expectedJoints: Vec2[] = [pelvis, spine, head, jaw, shoulderL, elbowL, shoulderR, elbowR, hipL, kneeL, hipR, kneeR];
    expectedJoints.forEach((e, i) => {
      expect(rig.joints[i].x, `joint ${i} x`).toBeCloseTo(e.x, 11);
      expect(rig.joints[i].y, `joint ${i} y`).toBeCloseTo(e.y, 11);
    });

    // Joint names map to joints array in RIG_JOINT_NAMES order, and named fields alias the same objects.
    const named: Record<string, Vec2> = {
      pelvis: rig.pelvis,
      spine: rig.spine,
      head: rig.head,
      jaw: rig.jaw,
      shoulderL: rig.shoulderL,
      elbowL: rig.elbowL,
      shoulderR: rig.shoulderR,
      elbowR: rig.elbowR,
      hipL: rig.hipL,
      kneeL: rig.kneeL,
      hipR: rig.hipR,
      kneeR: rig.kneeR,
    };
    expect(RIG_JOINT_NAMES).toHaveLength(RIG_JOINT_COUNT);
    RIG_JOINT_NAMES.forEach((name, i) => {
      expect(named[name], name).toBe(rig.joints[i]);
    });

    const derived: [Vec2, Vec2][] = [
      [rig.handL, handL],
      [rig.handR, handR],
      [rig.footL, footL],
      [rig.footR, footR],
      [rig.core, core],
      [rig.headCenter, headCenter],
    ];
    for (const [got, want] of derived) {
      expect(got.x).toBeCloseTo(want.x, 11);
      expect(got.y).toBeCloseTo(want.y, 11);
    }
    expect(rig.torsoAngle).toBeCloseTo(torsoAngle, 12);
    expect(rig.headAngle).toBeCloseTo(headAngle, 12);
    expect(rig.jaw.x).toBeCloseTo(jaw.x, 11);
    expect(rig.jaw.y).toBeCloseTo(jaw.y, 11);
  });

  it('solveRig reuses out without reallocating and stays finite on extreme poses', () => {
    const P = getRigProportions('colossus');
    const pose = createNeutralPose();
    const out = solveRig(P, pose);
    const jointsRef = out.joints;
    const pelvisRef = out.pelvis;
    const handRef = out.handL;
    const coreRef = out.core;
    const joint0 = out.joints[0];
    const joint10 = out.joints[10];
    const joint11 = out.joints[11];

    pose.torso = 1.2;
    pose.rootX = -0.2;
    pose.rootY = 0.5;
    pose.jaw = 1;
    const again = solveRig(P, pose, out);
    expect(again).toBe(out);
    expect(out.joints).toBe(jointsRef);
    expect(out.pelvis).toBe(pelvisRef);
    expect(out.joints[0]).toBe(joint0);
    expect(out.joints[10]).toBe(joint10);
    expect(out.joints[11]).toBe(joint11);
    expect(out.handL).toBe(handRef);
    expect(out.core).toBe(coreRef);
    expect(out.joints[0].x).toBe(-0.2);
    expect(out.joints[0].y).toBe(0.5);
    expect(out.joints[1].y).toBeCloseTo(0.5 + P.torsoLength * Math.sin(Math.PI / 2 - 1.2), 11);
    expect(out.core.x).toBeCloseTo(out.pelvis.x + 0.62 * (out.spine.x - out.pelvis.x), 12);
    expect(out.core.y).toBeCloseTo(out.pelvis.y + 0.62 * (out.spine.y - out.pelvis.y), 12);

    const wild = createNeutralPose();
    wild.rootX = 0.4;
    wild.rootY = 2;
    wild.torso = 50;
    wild.neck = -80;
    wild.headTilt = 1e4;
    wild.jaw = 1e3;
    wild.shrugL = 99;
    wild.shrugR = -99;
    wild.upperArmL = 90;
    wild.foreArmL = -400;
    wild.upperArmR = 123;
    wild.foreArmR = -7;
    wild.thighL = 1e5;
    wild.shinL = -1e5;
    wild.thighR = 3;
    wild.shinR = -9;
    const wildRig: SolvedRig = solveRig(P, wild);
    for (const j of wildRig.joints) {
      expect(Number.isFinite(j.x)).toBe(true);
      expect(Number.isFinite(j.y)).toBe(true);
    }
    for (const k of ['handL', 'handR', 'footL', 'footR', 'core', 'headCenter'] as const) {
      expect(Number.isFinite(wildRig[k].x)).toBe(true);
      expect(Number.isFinite(wildRig[k].y)).toBe(true);
    }
    expect(Number.isFinite(wildRig.torsoAngle)).toBe(true);
    expect(Number.isFinite(wildRig.headAngle)).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* 4. Spring & seeds                                                   */
/* ------------------------------------------------------------------ */

describe('Spring and deterministic seeds', () => {
  it('Spring converges to its target and is stable against bad inputs', () => {
    const s = new Spring();
    expect(s.value).toBe(0);
    expect(s.velocity).toBe(0);
    for (let i = 0; i < 180; i++) {
      const v = s.update(5, 1 / 60);
      expect(Number.isFinite(v)).toBe(true);
    }
    expect(s.value).toBeCloseTo(5, 2);
    expect(Math.abs(s.velocity)).toBeLessThan(0.05);
    for (let i = 0; i < 240; i++) s.update(-2, 1 / 60);
    expect(s.value).toBeCloseTo(-2, 2);

    // dt <= 0 / NaN are no-ops.
    const val = s.value;
    const vel = s.velocity;
    expect(s.update(10, 0)).toBe(val);
    expect(s.update(10, -1)).toBe(val);
    expect(s.update(10, NaN)).toBe(val);
    expect(s.value).toBe(val);
    expect(s.velocity).toBe(vel);

    // Huge dt stays finite and still gets close to the target.
    const big = new Spring(0);
    const afterBig = big.update(3, 10);
    expect(Number.isFinite(afterBig)).toBe(true);
    expect(Math.abs(afterBig - 3)).toBeLessThan(0.5);

    // NaN target keeps value; NaN constructor value -> 0; junk stiffness/damping safe.
    const t = new Spring(1);
    expect(t.update(NaN, 1 / 60)).toBe(1);
    const w = new Spring(NaN);
    expect(w.value).toBe(0);
    for (let i = 0; i < 60; i++) w.update(2, 1 / 60, NaN, Infinity);
    expect(Number.isFinite(w.value)).toBe(true);
    expect(Number.isFinite(w.velocity)).toBe(true);

    const stiff = new Spring(0);
    for (let i = 0; i < 200; i++) stiff.update(1, 1 / 30, 1e9, -50);
    expect(Number.isFinite(stiff.value)).toBe(true);
    expect(Number.isFinite(stiff.velocity)).toBe(true);

    // Underdamped oscillation still settles on target.
    const osc = new Spring(10);
    for (let i = 0; i < 300; i++) osc.update(0, 1 / 60, 200, 10);
    expect(Math.abs(osc.value)).toBeLessThan(0.05);
    expect(Math.abs(osc.velocity)).toBeLessThan(0.5);

    // Large dt is clamped rather than exploding.
    const clamped = new Spring(0);
    clamped.update(1, 1000);
    expect(Number.isFinite(clamped.value)).toBe(true);
    expect(clamped.value).toBeLessThanOrEqual(3);
    expect(clamped.value).toBeGreaterThanOrEqual(-1);
  });

  it('hashSeed/getEnemySeed are deterministic, ranged and type-salted', () => {
    for (let id = -20; id < 300; id++) {
      const h = hashSeed(id);
      expect(h).toBe(hashSeed(id));
      expect(h).toBeGreaterThanOrEqual(0);
      expect(h).toBeLessThan(1);

      const seeded = getEnemySeed(id, 'walker');
      expect(seeded).toBe(getEnemySeed(id, 'walker'));
      expect(seeded).toBeGreaterThanOrEqual(0);
      expect(seeded).toBeLessThan(1);
      const perType = new Set(ENEMY_TYPES.map((t) => getEnemySeed(id, t)));
      expect(perType.size).toBe(5);
    }
    expect(hashSeed(1)).not.toBe(hashSeed(2));
    expect(hashSeed(0)).not.toBe(hashSeed(1));
    expect(getEnemySeed(3)).toBe(hashSeed(3));
    expect(hashSeed(NaN)).toBe(hashSeed(0));
    expect(getEnemySeed(NaN, 'brute')).toBe(getEnemySeed(0, 'brute'));
    expect(Number.isFinite(getEnemySeed(5, 'unknown' as EnemyType))).toBe(true);
    expect(getEnemySeed(5, 'unknown' as EnemyType)).toBe(getEnemySeed(5, 'unknown' as EnemyType));
  });
});

/* ------------------------------------------------------------------ */
/* 5. RigAnimator                                                      */
/* ------------------------------------------------------------------ */

describe('RigAnimator', () => {
  it('every type and plan mode yields finite poses and 12 finite joints', () => {
    for (const type of ENEMY_TYPES) {
      const plans: RigPlan[] = [
        planFor(type), // default: runner quad, others biped
        planFor(type, { limbs: limbs({ leftArm: false, rightArm: false }) }), // armless biped
        planFor(type, { limbs: limbs({ leftLeg: false, rightLeg: false }) }), // crawl, two arms
        planFor(type, { limbs: limbs({ leftLeg: false, rightLeg: false, leftArm: false }) }), // crawl, one arm
        planFor(type, { limbs: { ...NONE } }), // writhe
        planFor(type, { limbs: limbs({ leftLeg: false }) }), // drag, left missing
        planFor(type, { limbs: limbs({ rightLeg: false, leftArm: false }) }), // drag, right missing + one arm
        planFor(type, { enraged: true }), // quad for non-bosses
        planFor(type, { bossPhase: 2, enraged: true }),
        planFor(type, { bossPhase: 3, enraged: true }),
        planFor(type, { enraged: true, moveState: 'attacking', attackBarricadeId: 5 }),
        planFor(type, { moveState: 'attacking', attackBarricadeId: 5, limbs: limbs({ leftLeg: false, rightLeg: false }) }),
        planFor(type, { moveState: 'attacking', attackBarricadeId: 5, limbs: { ...NONE } }),
        decideRigPlan(makeEnemy(type, { stunTimer: 2 }), true),
        decideRigPlan(makeEnemy(type), true),
        planFor(type, { limbs: limbs({ leftArm: false, rightLeg: false }) }),
      ];
      for (const variant of ['normal', 'maimed'] as EnemyVariant[]) {
        const anim = new RigAnimator(17, type, variant);
        for (let pi = 0; pi < plans.length; pi++) {
          let t = pi * 3.3;
          const dt = 1 / 60;
          const steps = 54;
          for (let i = 0; i < steps; i++) {
            t += dt;
            anim.update(
              frameInput(plans[pi], t, dt, {
                moving: i < 27 && pi % 2 === 0,
                reducedMotion: pi === 13,
                speedScale: 0.6 + (pi % 4) * 0.3,
                facing: pi % 3 === 0 ? -1 : 1,
                hitFlash: pi % 5 === 0 ? 0.6 : 0,
              }),
            );
            if (i % 9 === 0 || i === steps - 1) {
              const errs = validateAnimator(anim);
              expect(errs, `${type}/${variant}/plan${pi}/${plans[pi].locomotion}/${plans[pi].action}`).toEqual([]);
            }
          }
        }
      }
    }
  });

  it('exposes identity fields and mutates pose/skeleton in place', () => {
    const anim = new RigAnimator(42, 'brute', 'maimed');
    expect(anim.type).toBe('brute');
    expect(anim.variant).toBe('maimed');
    expect(anim.seed).toBe(getEnemySeed(42, 'brute'));
    expect(anim.phase).toBeCloseTo(anim.seed * Math.PI * 2, 12);
    expect(anim.proportions).toEqual(getRigProportions('brute'));
    expect(anim.proportions).not.toBe(getRigProportions('brute'));
    expect(anim.facing).toBe(1);
    expect(anim.attackCycle).toBe(0);
    expect(anim.hitJolt).toBe(0);
    expect(anim.scream).toBe(0);
    expect(anim.plan.locomotion).toBe('biped');

    const poseRef = anim.pose;
    const skRef = anim.skeleton;
    const jointsRef = anim.skeleton.joints;
    const j0 = jointsRef[0];
    const j10 = jointsRef[10];
    const j11 = jointsRef[11];
    const handRef = anim.skeleton.handL;
    const coreRef = anim.skeleton.core;
    expect(anim.joints).toBe(jointsRef);

    const plan = planFor('brute');
    let t = 0;
    for (let i = 0; i < 90; i++) {
      t += 1 / 60;
      anim.update(frameInput(plan, t, 1 / 60));
    }
    expect(anim.pose).toBe(poseRef);
    expect(anim.skeleton).toBe(skRef);
    expect(anim.skeleton.joints).toBe(jointsRef);
    expect(anim.skeleton.joints[0]).toBe(j0);
    expect(anim.skeleton.joints[10]).toBe(j10);
    expect(anim.skeleton.joints[11]).toBe(j11);
    expect(anim.skeleton.handL).toBe(handRef);
    expect(anim.skeleton.core).toBe(coreRef);
    expect(anim.plan).toBe(plan);
    expect(anim.skeleton.joints).toHaveLength(12);
    expect(anim.skeleton.joints[0].y).toBeCloseTo(anim.pose.rootY, 12);
    expect(anim.skeleton.joints[0].x).toBeCloseTo(anim.pose.rootX, 12);
    expect(anim.skeleton.core.x).toBeCloseTo(anim.skeleton.pelvis.x + 0.62 * (anim.skeleton.spine.x - anim.skeleton.pelvis.x), 12);

    anim.update(frameInput(plan, t + 1 / 60, 1 / 60, { facing: -1 }));
    expect(anim.facing).toBe(-1);
    anim.update(frameInput(plan, t + 2 / 60, 1 / 60, { facing: 0 }));
    expect(anim.facing).toBe(-1);
    anim.update(frameInput(plan, t + 3 / 60, 1 / 60, { facing: 1 }));
    expect(anim.facing).toBe(1);
  });

  it('is deterministic for the same id and diverges across ids and types', () => {
    const wPlan = planFor('walker', { enraged: true });
    const rPlan = planFor('runner');
    const a1 = new RigAnimator(7, 'walker', 'normal');
    const a2 = new RigAnimator(7, 'walker', 'normal');
    const b1 = new RigAnimator(8, 'walker', 'normal');
    runFrames(a1, wPlan, 2.0);
    runFrames(a2, wPlan, 2.0);
    runFrames(b1, wPlan, 2.0);

    for (const k of RIG_POSE_KEYS) expect(a2.pose[k]).toBe(a1.pose[k]);
    for (let i = 0; i < RIG_JOINT_COUNT; i++) {
      expect(a2.skeleton.joints[i].x).toBe(a1.skeleton.joints[i].x);
      expect(a2.skeleton.joints[i].y).toBe(a1.skeleton.joints[i].y);
    }
    expect(a2.seed).toBe(a1.seed);
    expect(a2.attackCycle).toBe(a1.attackCycle);
    expect(a2.hitJolt).toBe(a1.hitJolt);
    expect(a2.scream).toBe(a1.scream);

    expect(b1.seed).not.toBe(a1.seed);
    let diff = 0;
    for (const k of RIG_POSE_KEYS) diff = Math.max(diff, Math.abs(b1.pose[k] - a1.pose[k]));
    expect(diff).toBeGreaterThan(0.03);

    const r1 = new RigAnimator(7, 'runner', 'normal');
    runFrames(r1, rPlan, 2.0);
    expect(r1.seed).not.toBe(a1.seed);
    expect(r1.plan.locomotion).toBe('quad');
    expect(a1.plan.locomotion).toBe('quad');
    expect(r1.pose.rootY).not.toBeCloseTo(a1.pose.rootY, 2);
    expect(maxPoseDiff(r1, a1)).toBeGreaterThan(0.05);

    // Variant does not change the individual's seed / proportions.
    expect(new RigAnimator(9, 'brute', 'normal').seed).toBe(new RigAnimator(9, 'brute', 'maimed').seed);
  });

  it('crawling stays far lower than biped and limb loss eases in over ~0.2-0.4s', () => {
    for (const type of ENEMY_TYPES) {
      const bipedPlan = planFor(type, {
        limbs: type === 'runner' || type === 'colossus' ? limbs({ leftArm: false, rightArm: false }) : FULL,
      });
      expect(bipedPlan.locomotion, type).toBe('biped');
      const biped = new RigAnimator(21, type, 'normal');
      let biMin = Infinity;
      let biMax = -Infinity;
      runFrames(biped, bipedPlan, 2.0, {
        collect: (a) => {
          biMin = Math.min(biMin, a.pose.rootY);
          biMax = Math.max(biMax, a.pose.rootY);
        },
      });

      const crawlPlan = planFor(type, { limbs: limbs({ leftLeg: false, rightLeg: false }) });
      expect(crawlPlan.locomotion, type).toBe('crawl');
      const crawl = new RigAnimator(21, type, 'normal');
      let crMin = Infinity;
      let crMax = -Infinity;
      runFrames(crawl, crawlPlan, 2.0, {
        collect: (a) => {
          crMin = Math.min(crMin, a.pose.rootY);
          crMax = Math.max(crMax, a.pose.rootY);
        },
      });
      expect(crMax, type).toBeLessThan(0.24);
      expect(crMin, type).toBeGreaterThanOrEqual(0.1);
      expect(crMax, type).toBeLessThan(biMin - 0.12);
      expect(biMax, type).toBeGreaterThan(biMin);
    }

    // Limb loss transition: intact walker -> legs gone. Must ease (not snap), then settle low.
    const walker = new RigAnimator(23, 'walker', 'normal');
    const intact = planFor('walker');
    runFrames(walker, intact, 2.0);
    const yBefore = walker.pose.rootY;
    expect(yBefore).toBeGreaterThan(0.33);
    const torsoBefore = walker.pose.torso;
    expect(torsoBefore).toBeLessThan(0.6);

    const legless = planFor('walker', { limbs: limbs({ leftLeg: false, rightLeg: false }) });
    const dt = 1 / 60;
    let t = 2.0 + dt;
    walker.update(frameInput(legless, t, dt));
    const yAfter1 = walker.pose.rootY;
    expect(yAfter1).toBeLessThan(yBefore); // already sinking toward the crawl target...
    expect(yAfter1).toBeGreaterThan(0.25); // ...but spring-smoothed, not snapped
    expect(walker.pose.torso).toBeLessThan(torsoBefore + 0.35);
    for (let i = 0; i < 48; i++) {
      t += dt;
      walker.update(frameInput(legless, t, dt));
    }
    expect(walker.pose.rootY).toBeLessThan(0.24);
    expect(walker.pose.torso).toBeGreaterThan(0.95);
    expect(validateAnimator(walker)).toEqual([]);

    // Single leg loss: lopsided drag, lower carriage than standing, still upright-ish.
    const oneLeg = new RigAnimator(23, 'walker', 'normal');
    runFrames(oneLeg, intact, 1.5);
    const dragPlan = planFor('walker', { limbs: limbs({ rightLeg: false }) });
    let dragMinY = Infinity;
    let dragMaxY = -Infinity;
    runFrames(oneLeg, dragPlan, 1.5, {
      collect: (a) => {
        dragMinY = Math.min(dragMinY, a.pose.rootY);
        dragMaxY = Math.max(dragMaxY, a.pose.rootY);
      },
    });
    expect(oneLeg.plan.locomotion).toBe('drag');
    expect(dragMinY).toBeLessThan(oneLeg.proportions.pelvisY - 0.05);
    expect(dragMaxY).toBeLessThanOrEqual(oneLeg.proportions.pelvisY + 0.03);
    expect(oneLeg.pose.torso).toBeGreaterThan(0.05);
    expect(oneLeg.pose.torso).toBeLessThan(0.75);
    expect(validateAnimator(oneLeg)).toEqual([]);
  });

  it('per-type gaits are distinct and missing limbs produce asymmetric poses', () => {
    const settled = (type: EnemyType, plan: RigPlan, id = 31, seconds = 2.5, moving = true): RigAnimator => {
      const a = new RigAnimator(id, type, 'normal');
      runFrames(a, plan, seconds, { moving });
      return a;
    };

    // Walker: dislocated left shoulder hangs lower than the right.
    const walker = settled('walker', planFor('walker'));
    expect(walker.plan.locomotion).toBe('biped');
    expect(walker.skeleton.shoulderL.y).toBeLessThan(walker.skeleton.shoulderR.y - 0.02);

    // Brute: hunched far forward, massive right arm dangling notably lower.
    const brute = settled('brute', planFor('brute'));
    expect(brute.pose.torso).toBeGreaterThan(walker.pose.torso + 0.15);
    expect(brute.skeleton.shoulderR.y - brute.skeleton.handR.y).toBeGreaterThan(brute.skeleton.shoulderL.y - brute.skeleton.handL.y + 0.08);

    // Runner: default quad is low with near-horizontal bucking spine; armless fallback is upright biped.
    const runnerQuad = settled('runner', planFor('runner'));
    const runnerBiped = settled('runner', planFor('runner', { limbs: limbs({ leftArm: false, rightArm: false }) }));
    expect(runnerQuad.plan.locomotion).toBe('quad');
    expect(runnerBiped.plan.locomotion).toBe('biped');
    expect(runnerQuad.pose.rootY).toBeLessThan(runnerBiped.pose.rootY - 0.05);
    expect(runnerQuad.pose.torso).toBeGreaterThan(0.9);
    expect(runnerBiped.pose.torso).toBeGreaterThan(0.25);
    expect(runnerBiped.pose.torso).toBeLessThan(0.7);
    expect(runnerQuad.skeleton.head.y).toBeLessThan(runnerBiped.skeleton.head.y - 0.1);

    // Screamer: long neck lifts head far above the spine compared with walker.
    const screamer = settled('screamer', planFor('screamer'));
    expect(screamer.skeleton.head.y - screamer.skeleton.spine.y).toBeGreaterThan(
      walker.skeleton.head.y - walker.skeleton.spine.y + 0.05,
    );

    // Colossus phase 1: upright heavy biped, pelvis much higher than a walker.
    const colossus = settled('colossus', planFor('colossus'));
    expect(colossus.pose.rootY).toBeGreaterThan(walker.pose.rootY + 0.15);

    // Everything above stays within the contract envelope.
    for (const a of [walker, brute, runnerQuad, runnerBiped, screamer, colossus]) {
      expect(validateAnimator(a)).toEqual([]);
    }

    // Drag: which leg remains changes the pose (missing-side bias).
    const dragLeftRemains = settled('walker', planFor('walker', { limbs: limbs({ rightLeg: false }) }), 31, 1.2);
    const dragRightRemains = settled('walker', planFor('walker', { limbs: limbs({ leftLeg: false }) }), 31, 1.2);
    expect(maxPoseDiff(dragLeftRemains, dragRightRemains)).toBeGreaterThan(0.05);
    expect(Math.abs(dragLeftRemains.pose.torso - dragRightRemains.pose.torso)).toBeGreaterThan(0.05);

    // Crawl: two arms alternate; one arm is a lopsided single-arm pull.
    const crawlBoth = settled('walker', planFor('walker', { limbs: limbs({ leftLeg: false, rightLeg: false }) }), 31, 1.2);
    const crawlLeft = settled('walker', planFor('walker', { limbs: limbs({ leftLeg: false, rightLeg: false, rightArm: false }) }), 31, 1.2);
    const crawlRight = settled('walker', planFor('walker', { limbs: limbs({ leftLeg: false, rightLeg: false, leftArm: false }) }), 31, 1.2);
    expect(crawlLeft.plan.armMode).toBe('left');
    expect(crawlRight.plan.armMode).toBe('right');
    expect(maxPoseDiff(crawlLeft, crawlRight)).toBeGreaterThan(0.05);
    expect(maxPoseDiff(crawlBoth, crawlLeft)).toBeGreaterThan(0.05);
    expect(crawlLeft.skeleton.handL.y).toBeLessThan(crawlLeft.skeleton.shoulderL.y);

    // Writhe: flat torso, flailing jaw, stays low.
    const writhe = settled('walker', { ...planFor('walker', { limbs: { ...NONE } }) }, 31, 1.2);
    expect(writhe.plan.writhe).toBe(true);
    expect(writhe.pose.torso).toBeGreaterThan(1.1);
    expect(writhe.pose.rootY).toBeLessThan(0.22);
  });

  it('attack cycle follows attackInterval and resets when not attacking', () => {
    for (const type of ENEMY_TYPES) {
      const period = ENEMIES[type].attackInterval;
      expect(Number.isFinite(period)).toBe(true);
      const plan = planFor(type, { moveState: 'attacking', attackBarricadeId: 3 });
      const movePlan = planFor(type);
      const a = new RigAnimator(51, type, 'normal');
      const dt = period / 40;
      let t = 0;
      for (let i = 0; i < 10; i++) {
        t += dt;
        a.update(frameInput(plan, t, dt, { moving: false }));
      }
      expect(a.attackCycle, type).toBeCloseTo(0.25, 6);
      for (let i = 0; i < 10; i++) {
        t += dt;
        a.update(frameInput(plan, t, dt, { moving: false }));
      }
      expect(a.attackCycle, type).toBeCloseTo(0.5, 6);
      for (let i = 0; i < 18; i++) {
        t += dt;
        a.update(frameInput(plan, t, dt, { moving: false }));
      }
      expect(a.attackCycle, type).toBeCloseTo(0.95, 6);
      for (let i = 0; i < 4; i++) {
        t += dt;
        a.update(frameInput(plan, t, dt, { moving: false }));
      }
      expect(a.attackCycle, type).toBeCloseTo(0.05, 6);
      a.update(frameInput(movePlan, t + dt, dt, { moving: true }));
      expect(a.attackCycle, type).toBe(0);
      a.update(frameInput(movePlan, t + 2 * dt, dt, { moving: true }));
      expect(a.attackCycle, type).toBe(0);
      expect(validateAnimator(a)).toEqual([]);
    }
  });

  it('attack styles each have a distinct wind-up and strike motion', () => {
    const extremes = (type: EnemyType, overrides: Partial<RigEnemyInput> = {}) => {
      const plan = planFor(type, { moveState: 'attacking', attackBarricadeId: 9, ...overrides });
      const period = ENEMIES[type].attackInterval;
      const a = new RigAnimator(33, type, 'normal');
      const keys = ['torso', 'neck', 'jaw', 'rootX', 'rootY', 'headTilt', 'upperArmL', 'upperArmR', 'foreArmL', 'foreArmR'] as const;
      const lo = {} as Record<(typeof keys)[number], number>;
      const hi = {} as Record<(typeof keys)[number], number>;
      for (const k of keys) {
        lo[k] = Infinity;
        hi[k] = -Infinity;
      }
      const dt = 1 / 120;
      let t = 0;
      const total = Math.round((period * 3) / dt);
      for (let i = 0; i < total; i++) {
        t += dt;
        a.update(frameInput(plan, t, dt, { moving: false }));
        if (t < period + 0.06) continue; // skip ease-in cycle
        for (const k of keys) {
          lo[k] = Math.min(lo[k], a.pose[k]);
          hi[k] = Math.max(hi[k], a.pose[k]);
        }
      }
      return { lo, hi, plan, anim: a };
    };

    // forehead (walker): rears back, then slams head/teeth forward-down with a lunge.
    const fore = extremes('walker');
    expect(fore.plan.attackStyle).toBe('forehead');
    expect(fore.lo.torso).toBeLessThan(-0.05);
    expect(fore.hi.torso).toBeGreaterThan(0.6);
    expect(fore.hi.neck).toBeGreaterThan(0.75);
    expect(fore.hi.rootX - fore.lo.rootX).toBeGreaterThan(0.17);
    expect(fore.hi.rootX).toBeGreaterThan(0.1);

    // bite (runner): wide gape during wind-up, jaw snaps shut on the lunge.
    const bite = extremes('runner');
    expect(bite.plan.attackStyle).toBe('bite');
    expect(bite.hi.jaw).toBeGreaterThan(0.9);
    expect(bite.lo.jaw).toBeLessThan(0.12);
    expect(bite.hi.neck - bite.lo.neck).toBeGreaterThan(0.65);
    expect(bite.hi.rootX).toBeGreaterThan(0.1);
    expect(bite.hi.torso).toBeGreaterThan(1.35);

    // elbow (brute): huge right arm hoisted overhead, then elbow driven down-forward.
    const elbow = extremes('brute');
    expect(elbow.plan.attackStyle).toBe('elbow');
    expect(elbow.hi.upperArmR).toBeGreaterThan(1.85);
    expect(elbow.lo.upperArmR).toBeLessThan(-1.2);
    expect(elbow.hi.foreArmR).toBeGreaterThan(2.4);
    expect(elbow.lo.foreArmR).toBeLessThan(-1.7);
    expect(elbow.hi.rootX).toBeGreaterThan(0.11);
    expect(elbow.hi.torso).toBeGreaterThan(0.75);

    // jaw (screamer): unhinged jaw then long neck whips forward and clamps shut.
    const jaw = extremes('screamer');
    expect(jaw.plan.attackStyle).toBe('jaw');
    expect(jaw.hi.jaw).toBeGreaterThan(0.95);
    expect(jaw.lo.jaw).toBeLessThan(0.12);
    expect(jaw.hi.neck).toBeGreaterThan(1.2);
    expect(jaw.hi.neck - jaw.lo.neck).toBeGreaterThan(1.4);
    expect(jaw.hi.rootX).toBeGreaterThan(0.1);

    // slam (colossus): both arms raised, then crushed down together.
    const slam = extremes('colossus');
    expect(slam.plan.attackStyle).toBe('slam');
    expect(slam.hi.upperArmL).toBeGreaterThan(1.9);
    expect(slam.hi.upperArmR).toBeGreaterThan(1.7);
    expect(slam.lo.upperArmL).toBeLessThan(-1.2);
    expect(slam.lo.upperArmR).toBeLessThan(-1.2);
    expect(slam.hi.rootX).toBeGreaterThan(0.12);
    expect(slam.hi.torso).toBeGreaterThan(0.8);
    expect(validateAnimator(slam.anim)).toEqual([]);

    // Missing right arm: the brute's 'elbow' attack is driven by the remaining left arm, not thin air.
    const leftElbow = extremes('brute', { limbs: limbs({ rightArm: false }) });
    expect(leftElbow.plan.attackStyle).toBe('elbow');
    expect(leftElbow.hi.upperArmL).toBeGreaterThan(1.85);
    expect(leftElbow.lo.upperArmL).toBeLessThan(-1.2);
    expect(leftElbow.hi.foreArmL).toBeGreaterThan(2.4);
    expect(leftElbow.lo.foreArmL).toBeLessThan(-1.7);
    expect(leftElbow.hi.rootX).toBeGreaterThan(0.11);
    expect(leftElbow.hi.torso).toBeGreaterThan(0.75);
    expect(validateAnimator(leftElbow.anim)).toEqual([]);

    // Armless: slam/elbow fall back to bite (jaw snap).
    const armlessSlam = planFor('colossus', { moveState: 'attacking', attackBarricadeId: 9, limbs: NONE });
    expect(armlessSlam.attackStyle).toBe('slam');
    const asBite: RigPlan = { ...armlessSlam, attackStyle: 'bite' };
    const b1 = new RigAnimator(33, 'colossus', 'normal');
    const b2 = new RigAnimator(33, 'colossus', 'normal');
    runFrames(b1, armlessSlam, 2.0, { moving: false });
    runFrames(b2, asBite, 2.0, { moving: false });
    expect(maxPoseDiff(b1, b2)).toBe(0);
    expect(validateAnimator(b1)).toEqual([]);
  });

  it('stunned freezes into a twisted pose; reducedMotion is completely still', () => {
    const stunPlan = decideRigPlan(makeEnemy('walker', { stunTimer: 3, moveState: 'stunned' }), false);
    expect(stunPlan.action).toBe('stunned');
    const a = new RigAnimator(61, 'walker', 'normal');
    runFrames(a, stunPlan, 1.5, { moving: false });
    expect(a.pose.jaw).toBeGreaterThan(0.6);
    const raised = a.skeleton.handR.y > a.skeleton.shoulderR.y + 0.1 || a.skeleton.handL.y > a.skeleton.shoulderL.y + 0.1;
    const behind = a.skeleton.handR.x < a.skeleton.shoulderR.x - 0.08 || a.skeleton.handL.x < a.skeleton.shoulderL.x - 0.08;
    expect(raised).toBe(true);
    expect(behind).toBe(true);

    // Only a tiny tremble (non-reduced): measure variation over 0.5s after settling.
    let maxDelta = 0;
    let prevCopy = copyPose(createNeutralPose(), a.pose);
    let t = 1.5;
    for (let i = 0; i < 30; i++) {
      t += 1 / 60;
      a.update(frameInput(stunPlan, t, 1 / 60, { moving: false }));
      for (const k of RIG_POSE_KEYS) maxDelta = Math.max(maxDelta, Math.abs(a.pose[k] - prevCopy[k]));
      prevCopy = copyPose(prevCopy, a.pose);
    }
    expect(maxDelta).toBeLessThan(0.06);
    expect(validateAnimator(a)).toEqual([]);

    // Reduced motion: frozen target (pose is time-independent after settling).
    const r1 = new RigAnimator(62, 'walker', 'normal');
    const r2 = new RigAnimator(62, 'walker', 'normal');
    const stun2 = decideRigPlan(makeEnemy('walker', { stunTimer: 30, moveState: 'stunned' }), false);
    const ctl = new RigAnimator(62, 'walker', 'normal');
    const t0 = runFrames(r1, stun2, 2.0, { moving: false, reducedMotion: true });
    const t1 = runFrames(r2, stun2, 2.0, { moving: false, reducedMotion: true });
    runFrames(ctl, stun2, 2.0, { moving: false, reducedMotion: true });
    expect(t0).toBe(t1);
    const snap = copyPose(createNeutralPose(), r1.pose);
    const ctlSnap = copyPose(createNeutralPose(), ctl.pose);
    // triggerScream / triggerHit while stunned must not disturb the frozen body.
    r2.triggerScream(2.0);
    r2.triggerHit(1.0);
    runFrames(r2, stun2, 0.6, { moving: false, reducedMotion: true, startTime: 2.0 });
    runFrames(ctl, stun2, 0.6, { moving: false, reducedMotion: true, startTime: 2.0 });
    for (const k of RIG_POSE_KEYS) expect(r2.pose[k]).toBe(snap[k]);
    expect(maxPoseDiff(r2, ctl)).toBe(0);
    for (const k of RIG_POSE_KEYS) expect(ctl.pose[k]).toBe(ctlSnap[k]);

    // Non-reduced trembles slightly over the same window.
    const live = new RigAnimator(62, 'walker', 'normal');
    runFrames(live, stun2, 2.0, { moving: false });
    const liveSnap = copyPose(createNeutralPose(), live.pose);
    runFrames(live, stun2, 0.6, { moving: false, startTime: 2.0 });
    let liveDelta = 0;
    for (const k of RIG_POSE_KEYS) liveDelta = Math.max(liveDelta, Math.abs(live.pose[k] - liveSnap[k]));
    expect(liveDelta).toBeGreaterThan(0.001);
    expect(liveDelta).toBeLessThan(0.06);

    // Stunned crawler still stays low and frozen.
    const crawlStun = decideRigPlan(makeEnemy('screamer', { stunTimer: 30, limbs: limbs({ leftLeg: false, rightLeg: false }) }), true);
    const cs = new RigAnimator(63, 'screamer', 'normal');
    runFrames(cs, crawlStun, 1.5, { moving: false });
    expect(crawlStun.action).toBe('stunned');
    expect(cs.pose.rootY).toBeLessThan(0.24);
    expect(validateAnimator(cs)).toEqual([]);
  });

  it('scream envelope rises quickly, holds an arched-back pose, then decays', () => {
    const dt = 1 / 60;
    const screamPlan = decideRigPlan(makeEnemy('screamer'), true);
    expect(screamPlan.action).toBe('scream');
    const a = new RigAnimator(71, 'screamer', 'normal');
    let t = 0;
    for (let i = 0; i < 18; i++) {
      t += dt;
      a.update(frameInput(screamPlan, t, dt, { moving: false }));
    }
    expect(a.scream).toBeGreaterThan(0.9);
    for (let i = 0; i < 90; i++) {
      t += dt;
      a.update(frameInput(screamPlan, t, dt, { moving: false }));
    }
    expect(a.scream).toBeGreaterThan(0.97);
    expect(a.pose.jaw).toBeGreaterThan(0.93);
    expect(a.pose.torso).toBeLessThan(-0.2);
    expect(a.pose.neck).toBeLessThan(-0.35);
    expect(a.pose.shrugL).toBeGreaterThan(0.03);
    expect(a.pose.shrugR).toBeGreaterThan(0.03);
    expect(a.pose.upperArmR).toBeGreaterThan(1.8);
    expect(a.skeleton.headCenter.y).toBeGreaterThan(a.skeleton.spine.y + 0.08);

    // Release: envelope decays back and normal posture returns.
    const movePlan = planFor('screamer');
    for (let i = 0; i < 150; i++) {
      t += dt;
      a.update(frameInput(movePlan, t, dt, { moving: true }));
    }
    expect(a.scream).toBeLessThan(0.02);
    expect(a.pose.jaw).toBeLessThan(0.65);
    expect(validateAnimator(a)).toEqual([]);

    // triggerScream(duration) holds the pose even during normal walking, then releases.
    const b = new RigAnimator(72, 'walker', 'normal');
    const wp = planFor('walker');
    t = runFrames(b, wp, 1.0);
    b.triggerScream(0.6); // hold until t = 1.6
    for (let i = 0; i < 24; i++) {
      t += dt;
      b.update(frameInput(wp, t, dt));
    }
    expect(b.scream).toBeGreaterThan(0.9);
    expect(b.pose.jaw).toBeGreaterThan(0.85);
    expect(b.pose.torso).toBeLessThan(-0.05);
    for (let i = 0; i < 8; i++) {
      t += dt;
      b.update(frameInput(wp, t, dt));
    }
    expect(t).toBeLessThan(1.6);
    expect(b.scream).toBeGreaterThan(0.9); // still holding
    expect(b.pose.jaw).toBeGreaterThan(0.85);
    for (let i = 0; i < 150; i++) {
      t += dt;
      b.update(frameInput(wp, t, dt));
    }
    expect(b.scream).toBeLessThan(0.03);
    expect(validateAnimator(b)).toEqual([]);

    // Crawling scream keeps the torso low while arching the neck back.
    const crawlScream = decideRigPlan(makeEnemy('walker', { limbs: limbs({ leftLeg: false, rightLeg: false }) }), true);
    const c = new RigAnimator(73, 'walker', 'normal');
    runFrames(c, crawlScream, 1.0, { moving: false });
    expect(c.scream).toBeGreaterThan(0.95);
    expect(c.pose.rootY).toBeLessThan(0.24);
    expect(c.pose.jaw).toBeGreaterThan(0.9);
    expect(c.pose.neck).toBeLessThan(-0.3);

    // invalid duration falls back to a sane hold
    const d = new RigAnimator(74, 'screamer', 'normal');
    const sp = planFor('screamer');
    runFrames(d, sp, 1.2);
    d.triggerScream(NaN as unknown as number);
    runFrames(d, sp, 0.5, { startTime: 1.2, moving: false });
    expect(d.scream).toBeGreaterThan(0.8);
  });

  it('triggerHit kicks a quick twitch that decays; clamped and softened by reducedMotion', () => {
    const dt = 1 / 60;
    const plan = planFor('walker');
    const a = new RigAnimator(81, 'walker', 'normal');
    const ctrl = new RigAnimator(81, 'walker', 'normal');
    runFrames(a, plan, 2.0, { moving: false });
    runFrames(ctrl, plan, 2.0, { moving: false });
    expect(a.hitJolt).toBe(0);
    expect(maxPoseDiff(a, ctrl)).toBe(0);

    a.triggerHit(0.8);
    expect(a.hitJolt).toBeCloseTo(0.8, 12);
    let t = 2.0;
    let maxDelta = 0;
    let prevJolt = a.hitJolt;
    for (let i = 0; i < 12; i++) {
      t += dt;
      a.update(frameInput(plan, t, dt, { moving: false }));
      ctrl.update(frameInput(plan, t, dt, { moving: false }));
      expect(a.hitJolt).toBeLessThan(prevJolt);
      prevJolt = a.hitJolt;
      maxDelta = Math.max(maxDelta, maxPoseDiff(a, ctrl));
      expect(validateAnimator(a)).toEqual([]);
    }
    expect(maxDelta).toBeGreaterThan(0.03); // visible twitch within 0.2s
    expect(a.hitJolt).toBeLessThan(0.2);
    for (let i = 0; i < 66; i++) {
      t += dt;
      a.update(frameInput(plan, t, dt, { moving: false }));
      ctrl.update(frameInput(plan, t, dt, { moving: false }));
    }
    expect(a.hitJolt).toBe(0);
    expect(maxPoseDiff(a, ctrl)).toBeLessThan(0.01);

    // Clamped accumulation and bad inputs.
    a.triggerHit(5);
    expect(a.hitJolt).toBe(1);
    a.triggerHit(1);
    expect(a.hitJolt).toBe(1);
    a.triggerHit(-3);
    expect(a.hitJolt).toBe(1);
    a.triggerHit(NaN as unknown as number);
    expect(a.hitJolt).toBe(1);

    // Reduced motion receives a visibly smaller twitch.
    const n = new RigAnimator(82, 'walker', 'normal');
    const r = new RigAnimator(82, 'walker', 'normal');
    const nc = new RigAnimator(82, 'walker', 'normal');
    const rc = new RigAnimator(82, 'walker', 'normal');
    runFrames(n, plan, 2.0, { moving: false });
    runFrames(r, plan, 2.0, { moving: false, reducedMotion: true });
    runFrames(nc, plan, 2.0, { moving: false });
    runFrames(rc, plan, 2.0, { moving: false, reducedMotion: true });
    n.triggerHit(0.9);
    r.triggerHit(0.9);
    let nMax = 0;
    let rMax = 0;
    let tn = 2.0;
    for (let i = 0; i < 12; i++) {
      tn += dt;
      n.update(frameInput(plan, tn, dt, { moving: false }));
      r.update(frameInput(plan, tn, dt, { moving: false, reducedMotion: true }));
      nc.update(frameInput(plan, tn, dt, { moving: false }));
      rc.update(frameInput(plan, tn, dt, { moving: false, reducedMotion: true }));
      nMax = Math.max(nMax, maxPoseDiff(n, nc));
      rMax = Math.max(rMax, maxPoseDiff(r, rc));
    }
    expect(nMax).toBeGreaterThan(0.04);
    expect(rMax).toBeGreaterThan(0.01);
    expect(nMax).toBeGreaterThan(rMax * 1.4);
  });

  it('stays safe for dt<=0/NaN, junk inputs and reducedMotion', () => {
    const plan = planFor('walker');
    const a = new RigAnimator(91, 'walker', 'normal');
    runFrames(a, plan, 1.5);
    const snap = copyPose(createNeutralPose(), a.pose);
    for (const badDt of [0, -1, NaN, Infinity, -Infinity]) {
      a.update(frameInput(plan, 1.5, badDt));
      for (const k of RIG_POSE_KEYS) expect(a.pose[k], `dt=${String(badDt)} ${k}`).toBe(snap[k]);
      expect(validateAnimator(a)).toEqual([]);
    }
    // NaN time falls back to the internal clock; huge dt is clamped.
    a.update(frameInput(plan, NaN, 1 / 60));
    expect(validateAnimator(a)).toEqual([]);
    a.update(frameInput(plan, 100, 50));
    expect(validateAnimator(a)).toEqual([]);
    // Missing plan falls back to the previous plan.
    a.update({ ...frameInput(plan, 100.1, 1 / 60), plan: undefined as unknown as RigPlan });
    expect(validateAnimator(a)).toEqual([]);
    // Missing/NaN numeric fields are tolerated.
    a.update({
      ...frameInput(plan, 100.2, 1 / 60),
      speedScale: NaN,
      facing: NaN,
      hitFlash: NaN,
    });
    expect(validateAnimator(a)).toEqual([]);
    // A hand-made partial plan is sanitized from limb flags/modes.
    const partial = { ...plan, locomotion: 'quad', hasLeftLeg: false, hasRightLeg: false, hasLeftArm: true, hasRightArm: false, armMode: 'left' as const, legMode: 'none' as const, intensity: NaN } as RigPlan;
    a.update(frameInput(partial, 100.3, 1 / 60));
    expect(validateAnimator(a)).toEqual([]);

    // Reduced motion lowers high-frequency jitter on a writhe without changing its locomotion.
    const wp = planFor('walker', { limbs: { ...NONE } });
    const wn = new RigAnimator(93, 'walker', 'normal');
    const wr = new RigAnimator(93, 'walker', 'normal');
    let jawCurvN = 0;
    let jawCurvR = 0;
    let pN = 0;
    let pR = 0;
    let qN = 0;
    let qR = 0;
    for (let i = 0; i < 240; i++) {
      const tt = i / 60;
      wn.update(frameInput(wp, tt, 1 / 60));
      wr.update(frameInput(wp, tt, 1 / 60, { reducedMotion: true }));
      if (i > 60) {
        jawCurvN += Math.abs(wn.pose.jaw - 2 * pN + qN);
        jawCurvR += Math.abs(wr.pose.jaw - 2 * pR + qR);
      }
      qN = pN;
      pN = wn.pose.jaw;
      qR = pR;
      pR = wr.pose.jaw;
    }
    expect(jawCurvN).toBeGreaterThan(jawCurvR * 1.1);
    expect(wn.pose.rootX).toBeLessThan(0.12);
    expect(wr.pose.rootX).toBeLessThan(0.12);
    expect(validateAnimator(wn)).toEqual([]);
    expect(validateAnimator(wr)).toEqual([]);
    // Reduced motion keeps the readable pose close to the normal one.
    expect(maxPoseDiff(wn, wr)).toBeLessThan(0.25);
  });

  it('writhe stays flat and low with flailing jaw and creeps less than an armed crawl', () => {
    for (const type of ['walker', 'runner', 'screamer', 'brute', 'colossus'] as const) {
      const writhePlan = planFor(type, { limbs: { ...NONE } });
      expect(writhePlan.locomotion, type).toBe('crawl');
      expect(writhePlan.writhe, type).toBe(true);
      const w = new RigAnimator(101, type, 'normal');
      let minY = Infinity;
      let maxY = -Infinity;
      let minX = Infinity;
      let maxX = -Infinity;
      let minJaw = Infinity;
      let maxJaw = -Infinity;
      let minTorso = Infinity;
      let maxTorso = -Infinity;
      runFrames(w, writhePlan, 3.0, {
        collect: (an) => {
          minY = Math.min(minY, an.pose.rootY);
          maxY = Math.max(maxY, an.pose.rootY);
          minX = Math.min(minX, an.pose.rootX);
          maxX = Math.max(maxX, an.pose.rootX);
          minJaw = Math.min(minJaw, an.pose.jaw);
          maxJaw = Math.max(maxJaw, an.pose.jaw);
          minTorso = Math.min(minTorso, an.pose.torso);
          maxTorso = Math.max(maxTorso, an.pose.torso);
        },
      });
      expect(maxY, type).toBeLessThan(0.25);
      expect(minY, type).toBeGreaterThan(0.1);
      expect(maxJaw - minJaw, type).toBeGreaterThan(0.4);
      expect(minTorso, type).toBeGreaterThan(0.95);
      expect(maxTorso - minTorso, type).toBeGreaterThan(0.1);

      const crawlPlan = planFor(type, { limbs: limbs({ leftLeg: false, rightLeg: false }) });
      expect(crawlPlan.crawling).toBe(true);
      expect(crawlPlan.writhe).toBe(false);
      const c = new RigAnimator(101, type, 'normal');
      let cMinX = Infinity;
      let cMaxX = -Infinity;
      runFrames(c, crawlPlan, 3.0, {
        collect: (an) => {
          cMinX = Math.min(cMinX, an.pose.rootX);
          cMaxX = Math.max(cMaxX, an.pose.rootX);
        },
      });
      expect(cMaxX - cMinX, type).toBeGreaterThan(maxX - minX);
      expect(validateAnimator(w)).toEqual([]);
      expect(validateAnimator(c)).toEqual([]);
    }
  });

  it('boss phase 2 exposes core/quad charge and phase 3 is visibly more violent', () => {
    const sample = (phase: 1 | 2 | 3) => {
      const plan = planFor('colossus', { bossPhase: phase, enraged: phase >= 2 });
      const a = new RigAnimator(111, 'colossus', 'normal');
      let minTorso = Infinity;
      let maxTorso = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      let torsoPath = 0;
      let prevTorso = 0;
      let frame = 0;
      runFrames(a, plan, 3.0, {
        collect: (an) => {
          minTorso = Math.min(minTorso, an.pose.torso);
          maxTorso = Math.max(maxTorso, an.pose.torso);
          minY = Math.min(minY, an.pose.rootY);
          maxY = Math.max(maxY, an.pose.rootY);
          if (frame > 0) torsoPath += Math.abs(an.pose.torso - prevTorso);
          prevTorso = an.pose.torso;
          frame++;
        },
      });
      expect(validateAnimator(a)).toEqual([]);
      return { plan, minTorso, maxTorso, minY, maxY, torsoPath };
    };
    const p1 = sample(1);
    const p2 = sample(2);
    const p3 = sample(3);

    expect(p1.plan.locomotion).toBe('biped');
    expect(p1.plan.exposedCore).toBe(false);
    expect(p2.plan.locomotion).toBe('quad');
    expect(p2.plan.exposedCore).toBe(true);
    expect(p3.plan.locomotion).toBe('quad');
    expect(p3.plan.exposedCore).toBe(true);

    expect(p1.maxTorso).toBeLessThan(0.6);
    expect(p1.minY).toBeGreaterThan(0.55);
    expect(p2.minTorso).toBeGreaterThan(0.9); // near-horizontal charge
    expect(p2.maxY).toBeLessThan(p1.minY - 0.05); // visibly lower than phase 1
    expect(p3.maxY).toBeLessThan(p1.minY - 0.05);
    expect(p2.torsoPath).toBeGreaterThan(p1.torsoPath * 1.3);
    expect(p3.torsoPath).toBeGreaterThan(p2.torsoPath * 1.12); // phase 3 wilder / faster
  });

  it('keeps feet on the ground for bipeds and hands reaching the ground for quadrupeds/crawlers', () => {
    const samplers = [
      { name: 'biped', patch: (type: EnemyType) => (type === 'runner' ? limbs({ leftArm: false, rightArm: false }) : limbs({})), kind: 'feet' as const },
      { name: 'quad', patch: (_type: EnemyType) => limbs({}), kind: 'hands' as const },
      { name: 'crawl', patch: (_type: EnemyType) => limbs({ leftLeg: false, rightLeg: false }), kind: 'crawlHands' as const },
    ];
    for (const type of ENEMY_TYPES) {
      for (const s of samplers) {
        const extra: Partial<RigEnemyInput> = s.name === 'quad' && type === 'colossus' ? { bossPhase: 2, enraged: true } : s.name === 'quad' ? { enraged: true } : {};
        const plan = planFor(type, { ...extra, limbs: s.patch(type) });
        if (s.name === 'biped' && type === 'runner') expect(plan.locomotion).toBe('biped');
        if (s.name === 'quad') expect(plan.locomotion).toBe('quad');
        if (s.name === 'crawl') expect(plan.locomotion).toBe('crawl');
        const a = new RigAnimator(121, type, 'normal');
        let minFoot = Infinity;
        let maxFoot = -Infinity;
        let minHand = Infinity;
        let maxHand = -Infinity;
        let minRoot = Infinity;
        runFrames(a, plan, 2.5, {
          collect: (an) => {
            const sk = an.skeleton;
            minRoot = Math.min(minRoot, an.pose.rootY);
            if (plan.hasLeftLeg) {
              minFoot = Math.min(minFoot, sk.footL.y);
              maxFoot = Math.max(maxFoot, sk.footL.y);
            }
            if (plan.hasRightLeg && plan.hasLeftLeg) {
              minFoot = Math.min(minFoot, sk.footR.y);
              maxFoot = Math.max(maxFoot, sk.footR.y);
            }
            if (plan.hasLeftArm) {
              minHand = Math.min(minHand, sk.handL.y);
              maxHand = Math.max(maxHand, sk.handL.y);
            }
            if (plan.hasRightArm) {
              minHand = Math.min(minHand, sk.handR.y);
              maxHand = Math.max(maxHand, sk.handR.y);
            }
          },
        });
        if (s.kind === 'feet') {
          expect(minFoot, `${type}/${s.name} foot low`).toBeGreaterThan(-0.14);
          expect(maxFoot, `${type}/${s.name} foot high`).toBeGreaterThan(0.0);
          expect(maxFoot, `${type}/${s.name} foot reach`).toBeLessThan(0.3);
        } else {
          if (plan.hasLeftLeg || plan.hasRightLeg) {
            expect(minFoot, `${type}/${s.name} foot low`).toBeGreaterThan(-0.15);
            expect(maxFoot, `${type}/${s.name} foot high`).toBeLessThan(0.4);
          }
          expect(minHand, `${type}/${s.name} hand touches ground`).toBeLessThan(0.13);
          expect(minHand, `${type}/${s.name} hand not buried`).toBeGreaterThan(-0.25);
          expect(maxHand, `${type}/${s.name} hand reach`).toBeLessThan(1.0);
          expect(minRoot, `${type}/${s.name} pelvis height`).toBeGreaterThan(0.1);
        }
        expect(validateAnimator(a)).toEqual([]);
      }
    }
  });
});
