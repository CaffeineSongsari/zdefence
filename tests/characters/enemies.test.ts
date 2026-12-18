/**
 * Tests for src/render/characterEnemies.ts — procedural infected figure renderer.
 * Uses FakeCanvasContext (tests/characters/fakeCanvas.ts) plus a local tracking
 * Proxy to assert finite arguments, balanced save/restore, monochrome glow layer
 * and absence of banned canvas APIs.
 */
import { describe, it, expect } from 'vitest';
import {
  FakeCanvasContext,
  createFakeCanvasPair,
  testProject,
  type FakeCanvasPair,
} from './fakeCanvas';
import { RigAnimator, decideRigPlan } from '../../src/render/rig';
import { drawEnemyFigure } from '../../src/render/characterEnemies';
import type { Enemy, EnemyType, EnemyVariant, LimbSet } from '../../src/game/types';
import type { CharacterDrawContext, EnemyVisualState } from '../../src/render/characterTypes';
import type { RigPlan } from '../../src/render/rigTypes';

/* ------------------------------------------------------------------ */
/* Test helpers                                                        */
/* ------------------------------------------------------------------ */

interface TrackedCanvas {
  ctx: CanvasRenderingContext2D;
  raw: FakeCanvasContext;
  bad: string[];
  styles: string[];
  methodNames: string[];
  props: Array<[string, unknown]>;
  sig: { value: number };
}

const BANNED_METHODS = new Set([
  'createLinearGradient',
  'createRadialGradient',
  'createPattern',
  'drawImage',
  'fillText',
  'strokeText',
]);

function mixString(sig: { value: number }, s: string): void {
  for (let i = 0; i < s.length; i++) {
    sig.value = (Math.imul(sig.value, 16777619) ^ s.charCodeAt(i)) >>> 0;
  }
  sig.value = (Math.imul(sig.value, 16777619) ^ 0x1f) >>> 0;
}

/** Fake canvas wrapped in a Proxy that records arguments/styles/violations. */
function makeTrackedCanvas(): TrackedCanvas {
  const raw = new FakeCanvasContext();
  const bad: string[] = [];
  const styles: string[] = [];
  const methodNames: string[] = [];
  const props: Array<[string, unknown]> = [];
  const sig = { value: 2166136261 };
  const proxy = new Proxy(raw, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value === 'function') {
        return (...args: unknown[]) => {
          const name = String(prop);
          methodNames.push(name);
          if (BANNED_METHODS.has(name)) bad.push(`banned method ${name}`);
          mixString(sig, name);
          for (let i = 0; i < args.length; i++) {
            const a = args[i];
            if (typeof a === 'number') {
              if (!Number.isFinite(a)) bad.push(`${name} arg${i}=${String(a)}`);
              sig.value = (Math.imul(sig.value, 16777619) ^ Math.round(a * 1000)) >>> 0;
            } else if (typeof a === 'string') {
              if (a.includes('NaN') || a.includes('undefined') || a.includes('Infinity')) {
                bad.push(`${name} arg${i}=${a}`);
              }
              mixString(sig, a);
            }
          }
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return value;
    },
    set(target, prop, value) {
      const name = String(prop);
      props.push([name, value]);
      if (name === 'fillStyle' || name === 'strokeStyle') {
        if (typeof value === 'string') {
          styles.push(value);
          if (value.includes('NaN') || value.includes('undefined')) bad.push(`set ${name}=${value}`);
          mixString(sig, value);
        } else if (value && typeof value === 'object') {
          bad.push(`non-string ${name}`);
        }
      }
      if (typeof value === 'number') {
        if (!Number.isFinite(value)) bad.push(`set ${name}=${String(value)}`);
        sig.value = (Math.imul(sig.value, 16777619) ^ Math.round(value * 1000)) >>> 0;
      }
      if (name === 'filter' && value !== 'none') bad.push(`filter=${String(value)}`);
      if (name === 'shadowBlur' && Number(value) > 0) bad.push(`shadowBlur=${String(value)}`);
      if (name === 'shadowColor' && value !== 'rgba(0,0,0,0)') bad.push(`shadowColor=${String(value)}`);
      Reflect.set(target, prop, value, target);
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
  return { ctx: proxy, raw, bad, styles, methodNames, props, sig };
}

interface TrackedPair {
  main: TrackedCanvas;
  glow: TrackedCanvas;
  ctx: CanvasRenderingContext2D;
  glowCtx: CanvasRenderingContext2D;
}

function makeTrackedPair(): TrackedPair {
  const main = makeTrackedCanvas();
  const glow = makeTrackedCanvas();
  return { main, glow, ctx: main.ctx, glowCtx: glow.ctx };
}

interface CmdOpts {
  time?: number;
  dt?: number;
  tilePx?: number;
  reducedMotion?: boolean;
  project?: (x: number, y: number, z?: number) => { x: number; y: number };
}

function makeCmd(
  ctx: CanvasRenderingContext2D,
  glowCtx: CanvasRenderingContext2D | null,
  opts: CmdOpts = {},
): CharacterDrawContext {
  return {
    ctx,
    glowCtx,
    time: opts.time ?? 1.25,
    dt: opts.dt ?? 1 / 60,
    project: opts.project ?? testProject,
    tilePx: opts.tilePx ?? 64,
    reducedMotion: !!opts.reducedMotion,
  };
}

function limbsOf(leftArm: boolean, rightArm: boolean, leftLeg: boolean, rightLeg: boolean): LimbSet {
  return { leftArm, rightArm, leftLeg, rightLeg };
}

function integrityOf(
  leftArm: number,
  rightArm: number,
  leftLeg: number,
  rightLeg: number,
): Enemy['limbIntegrity'] {
  return { leftArm, rightArm, leftLeg, rightLeg };
}

interface EnemyOpts {
  id?: number;
  type?: EnemyType;
  variant?: EnemyVariant;
  x?: number;
  y?: number;
  hp?: number;
  maxHp?: number;
  radius?: number;
  moveState?: Enemy['moveState'];
  attackBarricadeId?: number | null;
  stunTimer?: number;
  slowTimer?: number;
  hasteTimer?: number;
  enraged?: boolean;
  bossPhase?: 1 | 2 | 3;
  limbs?: LimbSet;
  limbIntegrity?: Enemy['limbIntegrity'];
  hitFlash?: number;
  burning?: boolean;
}

const TYPE_HP: Record<EnemyType, number> = {
  walker: 46,
  runner: 28,
  brute: 240,
  screamer: 75,
  colossus: 1300,
};

const TYPE_SPEED: Record<EnemyType, number> = {
  walker: 1.05,
  runner: 2.05,
  brute: 0.58,
  screamer: 0.95,
  colossus: 0.42,
};

const TYPE_RADIUS: Record<EnemyType, number> = {
  walker: 0.24,
  runner: 0.2,
  brute: 0.36,
  screamer: 0.24,
  colossus: 0.62,
};

function makeEnemy(opts: EnemyOpts = {}): Enemy {
  const type = opts.type ?? 'walker';
  return {
    id: opts.id ?? 1,
    type,
    variant: opts.variant ?? 'normal',
    x: opts.x ?? 3.5,
    y: opts.y ?? 4.5,
    hp: opts.hp ?? TYPE_HP[type],
    maxHp: opts.maxHp ?? TYPE_HP[type],
    speed: TYPE_SPEED[type],
    radius: opts.radius ?? TYPE_RADIUS[type],
    moveState: opts.moveState ?? 'moving',
    attackBarricadeId: opts.attackBarricadeId ?? null,
    attackTimer: 0.2,
    stunTimer: opts.stunTimer ?? 0,
    slowTimer: opts.slowTimer ?? 0,
    slowFactor: opts.slowTimer ? 0.3 : 0,
    hasteTimer: opts.hasteTimer ?? 0,
    hasteFactor: opts.hasteTimer ? 0.3 : 0,
    enraged: opts.enraged ?? false,
    bossPhase: opts.bossPhase ?? 1,
    limbs: opts.limbs ?? limbsOf(true, true, true, true),
    limbIntegrity: opts.limbIntegrity ?? integrityOf(1, 1, 1, 1),
    hitFlash: opts.hitFlash ?? 0,
    burning: opts.burning ?? false,
  };
}

interface VisOpts {
  time?: number;
  dt?: number;
  reducedMotion?: boolean;
  moving?: boolean;
  speedScale?: number;
  facing?: 1 | -1;
  screamTimer?: number;
  screamActive?: boolean;
  triggerScream?: number;
  triggerHit?: number;
  hitKick?: number;
  bossFlash?: number;
  roarTimer?: number;
  age?: number;
}

function makeVis(enemy: Enemy, opts: VisOpts = {}): EnemyVisualState {
  const animator = new RigAnimator(enemy.id, enemy.type, enemy.variant);
  const time = opts.time ?? 1.25;
  const dt = opts.dt ?? 1 / 60;
  const screamActive = !!opts.screamActive || (opts.screamTimer ?? 0) > 0;
  const plan: RigPlan = decideRigPlan(enemy, screamActive);
  if (opts.triggerScream !== undefined) animator.triggerScream(opts.triggerScream);
  if (opts.triggerHit !== undefined) animator.triggerHit(opts.triggerHit);
  animator.update({
    time,
    dt,
    plan,
    reducedMotion: !!opts.reducedMotion,
    moving: opts.moving ?? true,
    speedScale: opts.speedScale ?? 1,
    facing: opts.facing ?? 1,
    hitFlash: enemy.hitFlash,
  });
  return {
    id: enemy.id,
    type: enemy.type,
    variant: enemy.variant,
    animator,
    facing: opts.facing ?? 1,
    age: opts.age ?? 1.5,
    moveBlend: 1,
    screamTimer: opts.screamTimer ?? 0,
    roarTimer: opts.roarTimer ?? 0,
    bossFlash: opts.bossFlash ?? 0,
    stagger: 0,
    speedNorm: 0.8,
    hitKick: opts.hitKick ?? 0,
    attackTarget: null,
    lastX: enemy.x,
    lastY: enemy.y,
    seenGen: 1,
    animTime: time,
    animInited: true,
    plan,
  };
}

interface DrawOpts extends CmdOpts {
  glow?: boolean;
  pair?: TrackedPair;
}

function drawTracked(enemy: Enemy, vis: EnemyVisualState, opts: DrawOpts = {}): TrackedPair {
  const pair = opts.pair ?? makeTrackedPair();
  const cmd = makeCmd(pair.ctx, opts.glow === false ? null : pair.glowCtx, opts);
  drawEnemyFigure(cmd, enemy, vis);
  return pair;
}

function expectClean(pair: TrackedPair): void {
  expect(pair.main.raw.balanced).toBe(true);
  expect(pair.glow.raw.balanced).toBe(true);
  expect(pair.main.raw.stats.save).toBe(pair.main.raw.stats.restore);
  expect(pair.glow.raw.stats.save).toBe(pair.glow.raw.stats.restore);
  expect([...pair.main.bad, ...pair.glow.bad]).toEqual([]);
}

function expectGlowMonochrome(glow: TrackedCanvas): void {
  expect(glow.styles.length).toBeGreaterThan(0);
  for (const s of glow.styles) expect(s).toBe('#ffffff');
}

/* ------------------------------------------------------------------ */
/* Tests                                                               */
/* ------------------------------------------------------------------ */

describe('drawEnemyFigure', () => {
  it('draws all five infected types in both layers with finite args and balanced state', () => {
    const types: EnemyType[] = ['walker', 'runner', 'brute', 'screamer', 'colossus'];
    for (let i = 0; i < types.length; i++) {
      const enemy = makeEnemy({ id: 10 + i, type: types[i], x: 2 + i, y: 3 + i });
      const vis = makeVis(enemy);
      const pair = drawTracked(enemy, vis);
      expectClean(pair);
      expectGlowMonochrome(pair.glow);
      expect(pair.main.raw.stats.paths).toBeGreaterThan(8);
      expect(pair.glow.raw.stats.paths).toBeGreaterThan(4);
      expect(pair.main.raw.stats.strokes).toBeGreaterThan(3);
      expect(pair.glow.raw.stats.strokes + pair.glow.raw.stats.fills).toBeGreaterThan(5);
      // never draws shadow/dark into glow layer
      expect(
        pair.glow.props.some(
          ([k, v]) => (k === 'fillStyle' || k === 'strokeStyle') && String(v).startsWith('rgba(0,0,0'),
        ),
      ).toBe(false);
    }
  });

  it('gives each type a distinct silhouette (geometry signature differs)', () => {
    const types: EnemyType[] = ['walker', 'runner', 'brute', 'screamer', 'colossus'];
    const sigs = new Set<number>();
    for (let i = 0; i < types.length; i++) {
      const enemy = makeEnemy({ id: 50 + i, type: types[i] });
      const vis = makeVis(enemy, { time: 2.0 });
      const pair = drawTracked(enemy, vis);
      expectClean(pair);
      sigs.add(pair.main.sig.value);
    }
    expect(sigs.size).toBe(types.length);
  });

  it('handles all 16 limb combinations for walkers (missing limbs => stumps only)', () => {
    for (let mask = 0; mask < 16; mask++) {
      const la = (mask & 1) !== 0;
      const ra = (mask & 2) !== 0;
      const ll = (mask & 4) !== 0;
      const rl = (mask & 8) !== 0;
      const limbs = limbsOf(la, ra, ll, rl);
      const enemy = makeEnemy({
        id: 100 + mask,
        type: 'walker',
        variant: mask === 15 ? 'normal' : 'maimed',
        limbs,
        limbIntegrity: integrityOf(la ? 1 : 0, ra ? 1 : 0, ll ? 1 : 0, rl ? 1 : 0),
      });
      const vis = makeVis(enemy);
      const pair = drawTracked(enemy, vis);
      expectClean(pair);
      expect(pair.main.raw.stats.paths).toBeGreaterThan(5);
      expect(pair.glow.raw.stats.paths).toBeGreaterThan(3);
      const hasStump = mask !== 15;
      const hasMaroon = pair.main.styles.includes('#5a2a26');
      expect(hasMaroon).toBe(hasStump);
      expect(pair.glow.styles.includes('#5a2a26')).toBe(false);
      if (mask === 0) {
        expect(vis.animator.plan.crawling || vis.animator.plan.writhe).toBe(true);
      }
      if ((mask & 4) === 0 && (mask & 8) === 0) {
        expect(vis.animator.plan.legCount).toBe(0);
      }
    }
  });

  it('keeps crawling / writhe readable: no-limb torsos still draw halo, core and glow', () => {
    const writheEnemy = makeEnemy({
      id: 200,
      type: 'walker',
      variant: 'maimed',
      limbs: limbsOf(false, false, false, false),
      limbIntegrity: integrityOf(0, 0, 0, 0),
    });
    const writheVis = makeVis(writheEnemy);
    expect(writheVis.animator.plan.crawling).toBe(true);
    expect(writheVis.animator.plan.writhe).toBe(true);
    const wp = drawTracked(writheEnemy, writheVis);
    expectClean(wp);
    expectGlowMonochrome(wp.glow);
    expect(wp.main.raw.stats.fills).toBeGreaterThan(6);
    expect(wp.glow.raw.stats.fills).toBeGreaterThan(4);
    expect(wp.main.raw.stats.strokes).toBeGreaterThan(4);

    // runner with both legs gone crawls on arms; brute without arms still readable
    const crawlingRunner = makeEnemy({
      id: 201,
      type: 'runner',
      variant: 'maimed',
      limbs: limbsOf(true, true, false, false),
      limbIntegrity: integrityOf(1, 1, 0, 0),
    });
    const crVis = makeVis(crawlingRunner);
    expect(crVis.animator.plan.crawling).toBe(true);
    const cr = drawTracked(crawlingRunner, crVis);
    expectClean(cr);
    expectGlowMonochrome(cr.glow);

    const armlessBrute = makeEnemy({
      id: 202,
      type: 'brute',
      variant: 'maimed',
      limbs: limbsOf(false, false, true, true),
      limbIntegrity: integrityOf(0, 0, 1, 1),
    });
    const ab = drawTracked(armlessBrute, makeVis(armlessBrute));
    expectClean(ab);
    expect(ab.main.styles.filter((s) => s === '#5a2a26').length).toBeGreaterThan(0);
  });

  it('handles partial limb loss, damaged limb integrity and maimed variants across types', () => {
    const cases: Array<{ type: EnemyType; limbs: LimbSet; integ: Enemy['limbIntegrity'] }> = [
      {
        type: 'walker',
        limbs: limbsOf(false, true, false, true),
        integ: integrityOf(0, 0.25, 0, 1),
      },
      {
        type: 'runner',
        limbs: limbsOf(true, false, true, false),
        integ: integrityOf(0.3, 0, 1, 0),
      },
      {
        type: 'brute',
        limbs: limbsOf(true, true, false, true),
        integ: integrityOf(0.2, 0.9, 0, 0.35),
      },
      {
        type: 'screamer',
        limbs: limbsOf(true, true, false, false),
        integ: integrityOf(1, 0.15, 0, 0),
      },
      {
        type: 'colossus',
        limbs: limbsOf(true, true, true, true),
        integ: integrityOf(1, 1, 1, 1),
      },
    ];
    for (let i = 0; i < cases.length; i++) {
      const c = cases[i];
      const enemy = makeEnemy({
        id: 300 + i,
        type: c.type,
        variant: c.type === 'colossus' ? 'normal' : 'maimed',
        limbs: c.limbs,
        limbIntegrity: c.integ,
      });
      const pair = drawTracked(enemy, makeVis(enemy));
      expectClean(pair);
      expect(pair.main.raw.stats.paths).toBeGreaterThan(6);
    }

    // damaged limbs add ragged crack/hanging-strip strokes on top of intact drawing
    const intact = makeEnemy({ id: 350, type: 'walker' });
    const damaged = makeEnemy({
      id: 351,
      type: 'walker',
      limbIntegrity: integrityOf(0.2, 0.3, 0.25, 0.4),
    });
    const pi = drawTracked(intact, makeVis(intact));
    const pd = drawTracked(damaged, makeVis(damaged));
    expectClean(pd);
    expect(pd.main.raw.stats.strokes).toBeGreaterThan(pi.main.raw.stats.strokes + 3);
  });

  it('renders colossus boss phases 1, 2 and 3 with escalating exposed-core detail', () => {
    const p1Enemy = makeEnemy({ id: 400, type: 'colossus', bossPhase: 1 });
    const p2Enemy = makeEnemy({ id: 401, type: 'colossus', bossPhase: 2, hp: 650, enraged: true });
    const p3Enemy = makeEnemy({ id: 402, type: 'colossus', bossPhase: 3, hp: 260, enraged: true });
    const plan1 = decideRigPlan(p1Enemy, false);
    const plan2 = decideRigPlan(p2Enemy, false);
    const plan3 = decideRigPlan(p3Enemy, false);
    expect(plan1.exposedCore).toBe(false);
    expect(plan2.exposedCore).toBe(true);
    expect(plan3.exposedCore).toBe(true);
    expect(plan2.bossPhase).toBe(2);
    expect(plan3.bossPhase).toBe(3);

    const d1 = drawTracked(p1Enemy, makeVis(p1Enemy));
    const d2 = drawTracked(p2Enemy, makeVis(p2Enemy, { bossFlash: 0.8, roarTimer: 0.6 }));
    const d3 = drawTracked(p3Enemy, makeVis(p3Enemy, { bossFlash: 1, roarTimer: 1 }));
    expectClean(d1);
    expectClean(d2);
    expectClean(d3);
    expectGlowMonochrome(d2.glow);
    expectGlowMonochrome(d3.glow);
    expect(d2.main.raw.stats.paths).toBeGreaterThan(d1.main.raw.stats.paths);
    expect(d3.main.raw.stats.paths).toBeGreaterThanOrEqual(d2.main.raw.stats.paths);
    expect(d3.glow.raw.stats.paths).toBeGreaterThan(d1.glow.raw.stats.paths);
    // phase 3 adds extra fissure branches and torn fangs over phase 2
    const segments = (methods: string[]): number =>
      methods.filter((m) => m === 'lineTo' || m === 'moveTo').length;
    expect(segments(d3.main.methodNames)).toBeGreaterThan(segments(d2.main.methodNames));
    // phase 1 closed mass uses seam strokes; phase 2/3 expose the dark torn interior + core
    expect(
      d1.main.props.some(([k, v]) => k === 'strokeStyle' && v === 'rgba(40,40,40,0.36)'),
    ).toBe(true);
    expect(
      d2.main.props.some(([k, v]) => k === 'fillStyle' && v === 'rgba(8,8,8,0.96)'),
    ).toBe(true);
  });

  it('supports enraged and maimed variants', () => {
    const normal = makeEnemy({ id: 500, type: 'walker', hp: 46 });
    const enraged = makeEnemy({ id: 501, type: 'walker', hp: 10, enraged: true });
    const maimed = makeEnemy({
      id: 502,
      type: 'walker',
      variant: 'maimed',
      limbs: limbsOf(true, false, true, false),
      limbIntegrity: integrityOf(1, 0, 1, 0),
    });
    expect(decideRigPlan(normal, false).enraged).toBe(false);
    expect(decideRigPlan(enraged, false).enraged).toBe(true);
    const pn = drawTracked(normal, makeVis(normal));
    const pe = drawTracked(enraged, makeVis(enraged));
    const pm = drawTracked(maimed, makeVis(maimed));
    expectClean(pn);
    expectClean(pe);
    expectClean(pm);
    expect(pe.main.raw.stats.paths).toBeGreaterThanOrEqual(pn.main.raw.stats.paths);
    expect(pm.main.styles.includes('#5a2a26')).toBe(true);
  });

  it('draws stunned figures with static arcs and rigid jitter accents', () => {
    const stunned = makeEnemy({ id: 600, moveState: 'stunned', stunTimer: 1.4 });
    const vis = makeVis(stunned, { moving: false });
    expect(vis.animator.plan.action).toBe('stunned');
    const pair = drawTracked(stunned, vis, { time: 1.5 });
    expectClean(pair);
    expectGlowMonochrome(pair.glow);

    const moving = makeEnemy({ id: 601, moveState: 'moving' });
    const base = drawTracked(moving, makeVis(moving), { time: 1.5 });
    expect(pair.main.raw.stats.strokes).toBeGreaterThan(base.main.raw.stats.strokes);
    expect(pair.main.raw.stats.paths).toBeGreaterThan(base.main.raw.stats.paths);
  });

  it('shows attack impact accents for every attack style near the impact phase', () => {
    const styles: Array<RigPlan['attackStyle']> = ['forehead', 'bite', 'elbow', 'slam', 'jaw'];
    for (let i = 0; i < styles.length; i++) {
      const enemy = makeEnemy({
        id: 700 + i,
        type: 'walker',
        moveState: 'attacking',
        attackBarricadeId: 9,
      });
      const vis = makeVis(enemy, { moving: false });
      expect(vis.animator.plan.action).toBe('attack');
      const animAny = vis.animator as unknown as { plan: RigPlan; attackCycle: number };
      const attackedPlan: RigPlan = { ...vis.animator.plan, attackStyle: styles[i] };
      animAny.plan = attackedPlan;
      vis.plan = attackedPlan;

      animAny.attackCycle = 0.95;
      const impact = drawTracked(enemy, vis, { time: 2.1 });
      expectClean(impact);
      expectGlowMonochrome(impact.glow);

      animAny.attackCycle = 0.2;
      const windup = drawTracked(enemy, vis, { time: 2.1 });
      expectClean(windup);
      expect(impact.main.raw.stats.strokes).toBeGreaterThan(windup.main.raw.stats.strokes);
      expect(impact.main.raw.stats.paths).toBeGreaterThan(windup.main.raw.stats.paths);
    }
  });

  it('brightens the screamer jaw/throat during scream events', () => {
    const calm = makeEnemy({ id: 800, type: 'screamer' });
    const screaming = makeEnemy({ id: 801, type: 'screamer' });
    const pCalm = drawTracked(calm, makeVis(calm));
    const visScream = makeVis(screaming, {
      screamActive: true,
      screamTimer: 1.5,
      triggerScream: 1.5,
    });
    expect(visScream.animator.plan.screaming).toBe(true);
    expect(visScream.animator.scream).toBeGreaterThan(0);
    const pScream = drawTracked(screaming, visScream);
    expectClean(pCalm);
    expectClean(pScream);
    expectGlowMonochrome(pScream.glow);
    expect(pScream.main.raw.stats.fills).toBeGreaterThan(pCalm.main.raw.stats.fills + 1);
    expect(pScream.glow.raw.stats.fills).toBeGreaterThan(pCalm.glow.raw.stats.fills);
  });

  it('adds embers, wisps and hot outline when burning', () => {
    const cold = makeEnemy({ id: 900, type: 'walker', burning: false });
    const burning = makeEnemy({ id: 901, type: 'walker', burning: true });
    const pc = drawTracked(cold, makeVis(cold), { time: 2.4 });
    const pb = drawTracked(burning, makeVis(burning), { time: 2.4 });
    const pbRm = drawTracked(burning, makeVis(burning, { reducedMotion: true }), {
      time: 2.4,
      reducedMotion: true,
    });
    expectClean(pc);
    expectClean(pb);
    expectClean(pbRm);
    expectGlowMonochrome(pb.glow);
    expect(pb.main.raw.stats.paths).toBeGreaterThan(pc.main.raw.stats.paths);
    expect(pb.glow.raw.stats.paths).toBeGreaterThan(pc.glow.raw.stats.paths);
    // reduced motion: static, shorter wisps (no extra path, no time flicker) but still draws
    expect(pbRm.main.raw.stats.paths).toBeLessThanOrEqual(pb.main.raw.stats.paths);
    expect(pbRm.main.raw.stats.paths).toBeGreaterThan(pc.main.raw.stats.paths);
  });

  it('draws slow suppression arcs and haste streaks and restores line dash', () => {
    const plain = makeEnemy({ id: 1000 });
    const slowed = makeEnemy({ id: 1001, slowTimer: 0.8 });
    const hasted = makeEnemy({ id: 1002, hasteTimer: 0.8 });
    const pp = drawTracked(plain, makeVis(plain), { time: 2 });
    const ps = drawTracked(slowed, makeVis(slowed), { time: 2 });
    const ph = drawTracked(hasted, makeVis(hasted), { time: 2 });
    expectClean(pp);
    expectClean(ps);
    expectClean(ph);
    expect(ps.main.raw.stats.paths).toBeGreaterThan(pp.main.raw.stats.paths);
    expect(ps.main.raw.getLineDash()).toEqual([]);
    expect(ph.main.raw.stats.strokes).toBeGreaterThan(pp.main.raw.stats.strokes);
    expect(ph.main.raw.stats.paths).toBeGreaterThan(pp.main.raw.stats.paths);
    expect(ph.glow.raw.stats.strokes).toBeGreaterThan(pp.glow.raw.stats.strokes);
  });

  it('jitters and brightens on hit reactions, respecting reducedMotion', () => {
    const enemy = makeEnemy({ id: 1100, hitFlash: 1 });
    const vis = makeVis(enemy, { hitKick: 0.9, triggerHit: 1 });
    const a = drawTracked(enemy, vis, { time: 3.0 });
    const b = drawTracked(enemy, vis, { time: 3.03 });
    expectClean(a);
    expectClean(b);
    expectGlowMonochrome(a.glow);
    // same skeleton, different time => procedural hit streak differs
    expect(a.main.sig.value).not.toBe(b.main.sig.value);
    // hit drawing adds streak strokes over a quiet figure
    const quietEnemy = makeEnemy({ id: 1101 });
    const quiet = drawTracked(quietEnemy, makeVis(quietEnemy), { time: 3.0 });
    expect(a.main.raw.stats.paths).toBeGreaterThan(quiet.main.raw.stats.paths);

    // reduced motion suppresses jitter: same vis + different times => identical geometry
    const rmEnemy = makeEnemy({ id: 1102, hitFlash: 1 });
    const rmVis = makeVis(rmEnemy, { hitKick: 0.9, triggerHit: 1, reducedMotion: true });
    const r1 = drawTracked(rmEnemy, rmVis, { time: 3.0, reducedMotion: true });
    const r2 = drawTracked(rmEnemy, rmVis, { time: 3.37, reducedMotion: true });
    expectClean(r1);
    expect(r1.main.sig.value).toBe(r2.main.sig.value);
  });

  it('works with glowCtx = null and keeps main-layer output identical', () => {
    const enemy = makeEnemy({ id: 1200, type: 'brute' });
    const vis = makeVis(enemy);
    const withGlow = drawTracked(enemy, vis);
    const noGlow = drawTracked(enemy, vis, { glow: false });
    expectClean(withGlow);
    expectClean(noGlow);
    expect(noGlow.glow.raw.stats.calls).toBe(0);
    expect(noGlow.main.raw.stats.calls).toBe(withGlow.main.raw.stats.calls);
    expect(noGlow.main.raw.stats.paths).toBe(withGlow.main.raw.stats.paths);
    expect(noGlow.main.sig.value).toBe(withGlow.main.sig.value);
  });

  it('restores dirty canvas state completely on both contexts', () => {
    const pair = makeTrackedPair();
    const enemy = makeEnemy({
      id: 1300,
      type: 'screamer',
      burning: true,
      hitFlash: 0.8,
      slowTimer: 0.5,
      hasteTimer: 0.5,
      variant: 'maimed',
      limbs: limbsOf(false, true, false, true),
      limbIntegrity: integrityOf(0, 0.3, 0, 1),
      moveState: 'stunned',
      stunTimer: 1,
    });
    const vis = makeVis(enemy);
    for (const c of [pair.ctx, pair.glowCtx]) {
      c.fillStyle = '#123456';
      c.strokeStyle = '#654321';
      c.globalAlpha = 0.37;
      c.lineWidth = 3.5;
      c.lineCap = 'butt';
      c.lineJoin = 'miter';
      c.setLineDash([7, 3]);
    }
    const cmd = makeCmd(pair.ctx, pair.glowCtx, { time: 2.2 });
    drawEnemyFigure(cmd, enemy, vis);
    expectClean(pair);
    for (const c of [pair.ctx, pair.glowCtx]) {
      expect(c.fillStyle).toBe('#123456');
      expect(c.strokeStyle).toBe('#654321');
      expect(c.globalAlpha).toBe(0.37);
      expect(c.lineWidth).toBe(3.5);
      expect(c.lineCap).toBe('butt');
      expect(c.lineJoin).toBe('miter');
      expect(c.getLineDash()).toEqual([7, 3]);
    }
  });

  it('never uses gradients, filters, shadowBlur, image draws or text', () => {
    const types: EnemyType[] = ['walker', 'runner', 'brute', 'screamer', 'colossus'];
    for (let i = 0; i < types.length; i++) {
      const enemy = makeEnemy({
        id: 1400 + i,
        type: types[i],
        bossPhase: types[i] === 'colossus' ? 3 : 1,
        burning: true,
        hitFlash: 0.6,
        slowTimer: 0.4,
        hasteTimer: 0.4,
        moveState: 'attacking',
        attackBarricadeId: 2,
        variant: 'maimed',
        limbs: limbsOf(i % 2 === 0, false, false, true),
        limbIntegrity: integrityOf(1, 0, 0, 0.3),
      });
      const vis = makeVis(enemy, { screamActive: true, triggerScream: 1, triggerHit: 0.6 });
      const pair = drawTracked(enemy, vis);
      expectClean(pair);
      expectGlowMonochrome(pair.glow);
      const allMethodNames = [...pair.main.methodNames, ...pair.glow.methodNames];
      for (const banned of BANNED_METHODS) expect(allMethodNames.includes(banned)).toBe(false);
      for (const [name, value] of [...pair.main.props, ...pair.glow.props]) {
        if (name === 'filter') expect(value).toBe('none');
        if (name === 'shadowBlur') expect(Number(value)).toBe(0);
      }
      // line dashes: only allowed transiently for slow state and must be reset
      for (const c of [pair.main.raw, pair.glow.raw]) {
        expect(c.getLineDash()).toEqual([]);
      }
    }
  });

  it('is robust against NaN, undefined, corrupted animator data and fresh animators', () => {
    // 1) hostile enemy/cmd values still draw something sane without NaN args
    const weird = makeEnemy({ id: 1500 });
    (weird as unknown as { hitFlash: number }).hitFlash = NaN;
    (weird as unknown as { stunTimer: number }).stunTimer = NaN;
    (weird as unknown as { slowTimer: number }).slowTimer = NaN;
    (weird as unknown as { hasteTimer: number }).hasteTimer = NaN;
    (weird as unknown as { radius: number }).radius = NaN;
    const vis = makeVis(weird);
    (vis as unknown as { hitKick: number }).hitKick = NaN;
    (vis as unknown as { facing: number }).facing = 0;
    const anim = vis.animator as unknown as Record<string, unknown>;
    anim.hitJolt = NaN;
    anim.scream = NaN;
    anim.attackCycle = NaN;
    anim.seed = NaN;
    anim.phase = NaN;
    const pair = drawTracked(weird, vis, { tilePx: NaN, time: NaN });
    expectClean(pair);
    expect(pair.main.raw.stats.paths).toBeGreaterThan(5);
    expectGlowMonochrome(pair.glow);

    // 2) undefined limbs / limbIntegrity fall back safely
    const noLimbs = makeEnemy({ id: 1501 });
    (noLimbs as unknown as { limbs: undefined }).limbs = undefined;
    (noLimbs as unknown as { limbIntegrity: undefined }).limbIntegrity = undefined;
    const p2 = drawTracked(noLimbs, makeVis(noLimbs));
    expectClean(p2);
    expect(p2.main.raw.stats.paths).toBeGreaterThan(5);

    // 2b) NaN / undefined tile coordinates fall back to finite projected base
    const nanPos = makeEnemy({ id: 1507 });
    const nanPosVis = makeVis(nanPos);
    (nanPos as unknown as Record<string, unknown>).x = NaN;
    (nanPos as unknown as Record<string, unknown>).y = undefined;
    const p2b = drawTracked(nanPos, nanPosVis);
    expectClean(p2b);
    expect(p2b.main.raw.stats.paths).toBeGreaterThan(5);

    // 3) corrupted skeleton triggers safe re-solve from pose
    const corrupt = makeEnemy({ id: 1502, type: 'brute' });
    const corruptVis = makeVis(corrupt);
    corruptVis.animator.skeleton.pelvis.x = NaN;
    corruptVis.animator.skeleton.core.y = Infinity;
    const p3 = drawTracked(corrupt, corruptVis);
    expectClean(p3);
    expect(p3.main.raw.stats.paths).toBeGreaterThan(5);

    // 4) NaN projection / throwing project function: graceful no-op, balanced
    const nanEnemy = makeEnemy({ id: 1503 });
    const p4 = drawTracked(nanEnemy, makeVis(nanEnemy), {
      project: () => ({ x: NaN, y: NaN }),
    });
    expectClean(p4);
    expect(p4.main.raw.stats.calls).toBe(0);

    const throwEnemy = makeEnemy({ id: 1504 });
    const p5 = drawTracked(throwEnemy, makeVis(throwEnemy), {
      project: () => {
        throw new Error('project failed');
      },
    });
    expectClean(p5);
    expect(p5.main.raw.stats.calls).toBe(0);

    // 5) fresh animator that was never updated still renders via fallback
    const freshEnemy = makeEnemy({ id: 1505, type: 'screamer' });
    const freshAnim = new RigAnimator(freshEnemy.id, freshEnemy.type, freshEnemy.variant);
    const freshVis: EnemyVisualState = {
      ...makeVis(freshEnemy),
      animator: freshAnim,
      plan: decideRigPlan(freshEnemy, false),
    };
    const p6 = drawTracked(freshEnemy, freshVis);
    expectClean(p6);
    expect(p6.main.raw.stats.calls + p6.glow.raw.stats.calls).toBeGreaterThan(0);
  });

  it('scales cleanly for tiny and huge tilePx, extreme radius and offscreen coordinates', () => {
    const sizes: Array<{ tilePx: number; radius?: number; x?: number; y?: number }> = [
      { tilePx: 2 },
      { tilePx: 512 },
      { tilePx: 4096, radius: 0.01 },
      { tilePx: 0.5, radius: 5 },
      { tilePx: 64, x: -40, y: 80 },
      { tilePx: 64, x: 1e5, y: -1e5 },
    ];
    for (let i = 0; i < sizes.length; i++) {
      const s = sizes[i];
      const enemy = makeEnemy({
        id: 1600 + i,
        type: i % 2 === 0 ? 'colossus' : 'runner',
        radius: s.radius,
        x: s.x,
        y: s.y,
      });
      const pair = drawTracked(enemy, makeVis(enemy), { tilePx: s.tilePx });
      expectClean(pair);
      expect(pair.main.raw.stats.paths).toBeGreaterThan(5);
      expect(pair.glow.raw.stats.paths).toBeGreaterThan(3);
    }
  });

  it('freezes procedural pulses and flicker under reducedMotion', () => {
    const enemy = makeEnemy({ id: 1700, burning: true, slowTimer: 0.5, hasteTimer: 0.5 });
    const vis = makeVis(enemy);
    const rm1 = drawTracked(enemy, vis, { time: 1.0, reducedMotion: true });
    const rm2 = drawTracked(enemy, vis, { time: 2.6, reducedMotion: true });
    expectClean(rm1);
    expect(rm1.main.sig.value).toBe(rm2.main.sig.value);
    expect(rm1.glow.sig.value).toBe(rm2.glow.sig.value);

    const mv1 = drawTracked(enemy, vis, { time: 1.0 });
    const mv2 = drawTracked(enemy, vis, { time: 2.6 });
    expect(mv1.main.sig.value).not.toBe(mv2.main.sig.value);
    expect(mv1.glow.sig.value).not.toBe(mv2.glow.sig.value);
  });

  it('is deterministic for identical inputs', () => {
    const enemy = makeEnemy({
      id: 1800,
      type: 'colossus',
      bossPhase: 3,
      burning: true,
      hitFlash: 0.5,
      hasteTimer: 0.6,
    });
    const vis = makeVis(enemy, { bossFlash: 0.7, roarTimer: 0.8, triggerHit: 0.5 });
    const a = drawTracked(enemy, vis, { time: 4.2 });
    const b = drawTracked(enemy, vis, { time: 4.2 });
    expectClean(a);
    expectClean(b);
    expect(a.main.sig.value).toBe(b.main.sig.value);
    expect(a.glow.sig.value).toBe(b.glow.sig.value);
    expect(a.main.raw.stats.calls).toBe(b.main.raw.stats.calls);
    expect(a.glow.raw.stats.calls).toBe(b.glow.raw.stats.calls);
  });

  it('stress: 80 enemies across types/states for 5 frames stays fast with bounded draw calls', () => {
    const count = 80;
    const types: EnemyType[] = ['walker', 'runner', 'brute', 'screamer', 'colossus'];
    const enemies: Enemy[] = [];
    const visList: EnemyVisualState[] = [];
    for (let i = 0; i < count; i++) {
      const type = types[i % types.length];
      const maimed = i % 3 === 0;
      const enemy = makeEnemy({
        id: 2000 + i,
        type,
        variant: maimed ? 'maimed' : 'normal',
        x: 1 + (i % 10) * 1.1,
        y: 1 + Math.floor(i / 10) * 1.1,
        radius: TYPE_RADIUS[type] * (0.9 + (i % 5) * 0.04),
        bossPhase: type === 'colossus' ? (((i % 3) + 1) as 1 | 2 | 3) : 1,
        limbs: maimed
          ? limbsOf(i % 2 === 0, i % 4 !== 0, i % 5 !== 0, i % 6 !== 0)
          : limbsOf(true, true, true, true),
        limbIntegrity: integrityOf(
          i % 4 === 0 ? 0.3 : 1,
          i % 5 === 0 ? 0.2 : 1,
          i % 6 === 0 ? 0.35 : 1,
          1,
        ),
        hitFlash: i % 7 === 0 ? 0.8 : 0,
        burning: i % 5 === 0,
        slowTimer: i % 6 === 0 ? 0.4 : 0,
        hasteTimer: i % 8 === 0 ? 0.4 : 0,
        moveState: i % 11 === 0 ? 'stunned' : i % 9 === 0 ? 'attacking' : 'moving',
        attackBarricadeId: i % 9 === 0 ? 5 : null,
        stunTimer: i % 11 === 0 ? 0.6 : 0,
      });
      enemies.push(enemy);
      visList.push(
        makeVis(enemy, { triggerScream: type === 'screamer' && i % 2 === 0 ? 1 : undefined }),
      );
    }

    const pair: FakeCanvasPair = createFakeCanvasPair();
    const t0 = performance.now();
    let frames = 0;
    for (let f = 0; f < 5; f++) {
      const time = 1 + f / 60;
      const dt = 1 / 60;
      for (let i = 0; i < count; i++) {
        const enemy = enemies[i];
        const vis = visList[i];
        const screamActive = enemy.type === 'screamer' && i % 2 === 0;
        vis.screamTimer = screamActive ? 0.8 : 0;
        const plan = decideRigPlan(enemy, screamActive);
        vis.plan = plan;
        vis.animator.update({
          time,
          dt,
          plan,
          reducedMotion: false,
          moving: enemy.moveState === 'moving',
          speedScale: 1,
          facing: i % 2 === 0 ? 1 : -1,
          hitFlash: enemy.hitFlash,
        });
        vis.animTime = time;
        vis.facing = i % 2 === 0 ? 1 : -1;
        const cmd = makeCmd(pair.ctx, pair.glowCtx, { time, dt, tilePx: 64 });
        drawEnemyFigure(cmd, enemy, vis);
      }
      frames++;
    }
    const elapsed = performance.now() - t0;
    const draws = count * frames;
    expect(pair.raw.balanced).toBe(true);
    expect(pair.rawGlow.balanced).toBe(true);
    expect(pair.raw.stats.save).toBe(pair.raw.stats.restore);
    expect(pair.rawGlow.stats.save).toBe(pair.rawGlow.stats.restore);
    expect(frames).toBe(5);
    expect(elapsed).toBeLessThan(1000);
    // bounded per-enemy draw complexity
    expect(pair.raw.stats.paths / draws).toBeLessThan(60);
    expect(pair.rawGlow.stats.paths / draws).toBeLessThan(40);
    expect(pair.raw.stats.calls / draws).toBeLessThan(400);
    expect(pair.rawGlow.stats.calls / draws).toBeLessThan(250);
    expect(pair.rawGlow.stats.paths).toBeLessThan(pair.raw.stats.paths);
  });
});
