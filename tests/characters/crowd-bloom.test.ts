/**
 * FB-13 / R2-03 regression budgets: dense-crowd bloom saturation.
 * Verifies the character-side contract:
 *  - ground halo radius/alpha caps (main + glow) and crowd attenuation
 *  - glow layer = thin hot cores/centerlines only (no opaque body fills)
 *  - main layer dark contact outline, white cores kept
 *  - CharacterRenderer.sync crowd-density field
 */
import { describe, expect, it } from 'vitest';
import { ENEMIES, ENEMY_TYPES } from '../../src/game/config';
import { ALL_LIMBS } from '../../src/game/types';
import type { Enemy, EnemyType, LimbSet } from '../../src/game/types';
import { CharacterRenderer } from '../../src/render/characters';
import type { CharacterDrawContext, EnemyVisualState } from '../../src/render/characterTypes';
import { drawEnemyFigure } from '../../src/render/characterEnemies';
import { RigAnimator, decideRigPlan } from '../../src/render/rig';
import type { RigPlan } from '../../src/render/rigTypes';
import { FakeCanvasContext, testProject } from './fakeCanvas';

/* ------------------------------------------------------------------ */
/* Tracked canvas (records paint calls with style/alpha/geometry)       */
/* ------------------------------------------------------------------ */

interface Rec {
  name: string;
  args: readonly unknown[];
  fill: string;
  stroke: string;
  alpha: number;
  lineWidth: number;
}

interface Tracked {
  raw: FakeCanvasContext;
  ctx: CanvasRenderingContext2D;
  recs: Rec[];
}

function makeTracked(): Tracked {
  const raw = new FakeCanvasContext();
  const recs: Rec[] = [];
  const proxy = new Proxy(raw, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value === 'function') {
        return (...args: unknown[]) => {
          if (recs.length < 20000) {
            recs.push({
              name: String(prop),
              args,
              fill: String(target.fillStyle),
              stroke: String(target.strokeStyle),
              alpha: Number(target.globalAlpha),
              lineWidth: Number(target.lineWidth),
            });
          }
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return value;
    },
    set(target, prop, value) {
      Reflect.set(target, prop, value, target);
      return true;
    },
  });
  return { raw, ctx: proxy as unknown as CanvasRenderingContext2D, recs };
}

interface EllipseOp {
  mode: 'fill' | 'stroke';
  rx: number;
  ry: number;
  /** Effective opacity: globalAlpha x rgba-alpha of the paint style. */
  alpha: number;
  fill: string;
  stroke: string;
  lineWidth: number;
}

function rgbaAlpha(color: string): number {
  const m = /^rgba\([^)]*,\s*([0-9.]+)\)$/.exec(color);
  return m ? Number(m[1]) : 1;
}

function ellipseOps(recs: Rec[]): EllipseOp[] {
  const ops: EllipseOp[] = [];
  for (let i = 0; i < recs.length; i++) {
    const r = recs[i];
    if (r.name !== 'ellipse') continue;
    const next = recs[i + 1];
    if (!next || (next.name !== 'fill' && next.name !== 'stroke')) continue;
    const style = next.name === 'fill' ? next.fill : next.stroke;
    ops.push({
      mode: next.name,
      rx: Number(r.args[2]),
      ry: Number(r.args[3]),
      alpha: next.alpha * rgbaAlpha(style),
      fill: next.fill,
      stroke: next.stroke,
      lineWidth: next.lineWidth,
    });
  }
  return ops;
}

/* ------------------------------------------------------------------ */
/* Fixtures                                                            */
/* ------------------------------------------------------------------ */

const OCR: Record<EnemyType, number> = {
  walker: 46,
  runner: 28,
  brute: 240,
  screamer: 75,
  colossus: 1300,
};
/** Main-layer ground-halo fill colours (alpha is applied via globalAlpha). */
const MAIN_HALO_FILLS = new Set([
  'rgba(255,255,255,0.03)',
  'rgba(255,255,255,0.055)',
  'rgba(255,255,255,0.045)',
  'rgba(255,255,255,0.08)',
]);

function makeLimbs(patch: Partial<LimbSet> = {}): LimbSet {
  return { ...ALL_LIMBS, ...patch };
}

function makeEnemy(type: EnemyType, patch: Partial<Enemy> = {}): Enemy {
  const def = ENEMIES[type];
  const limbs = makeLimbs(patch.limbs ?? {});
  const enemy: Enemy = {
    id: 1,
    type,
    variant: 'normal',
    x: 3.5,
    y: 4.5,
    hp: OCR[type],
    maxHp: OCR[type],
    speed: def.speed,
    radius: def.radius,
    moveState: 'moving',
    attackBarricadeId: null,
    attackTimer: 0.2,
    stunTimer: 0,
    slowTimer: 0,
    slowFactor: 0,
    hasteTimer: 0,
    hasteFactor: 0,
    enraged: false,
    bossPhase: 1,
    limbs,
    limbIntegrity: {
      leftArm: limbs.leftArm ? 1 : 0,
      rightArm: limbs.rightArm ? 1 : 0,
      leftLeg: limbs.leftLeg ? 1 : 0,
      rightLeg: limbs.rightLeg ? 1 : 0,
    },
    hitFlash: 0,
    burning: false,
    ...patch,
  };
  // Overrides may carry a partial limb set; normalise after spreading.
  enemy.limbs = makeLimbs(patch.limbs ?? {});
  if (!patch.limbIntegrity) {
    enemy.limbIntegrity = {
      leftArm: enemy.limbs.leftArm ? 1 : 0,
      rightArm: enemy.limbs.rightArm ? 1 : 0,
      leftLeg: enemy.limbs.leftLeg ? 1 : 0,
      rightLeg: enemy.limbs.rightLeg ? 1 : 0,
    };
  }
  return enemy;
}

function makeVis(enemy: Enemy, opts: { crowd?: number; scream?: boolean; t?: number } = {}): EnemyVisualState {
  const animator = new RigAnimator(enemy.id, enemy.type, enemy.variant);
  const plan: RigPlan = decideRigPlan(enemy, !!opts.scream);
  const time = opts.t ?? 2;
  animator.update({
    time,
    dt: 1 / 60,
    plan,
    reducedMotion: false,
    moving: enemy.moveState === 'moving',
    speedScale: 1,
    facing: 1,
    hitFlash: enemy.hitFlash,
  });
  return {
    id: enemy.id,
    type: enemy.type,
    variant: enemy.variant,
    animator,
    facing: 1,
    age: 1,
    moveBlend: 1,
    screamTimer: opts.scream ? 1 : 0,
    roarTimer: 0,
    bossFlash: 0,
    stagger: 0,
    speedNorm: 0.8,
    hitKick: 0,
    attackTarget: null,
    lastX: enemy.x,
    lastY: enemy.y,
    seenGen: 1,
    animTime: time,
    animInited: true,
    plan,
    crowd: opts.crowd ?? 0,
  };
}

function draw(enemy: Enemy, vis: EnemyVisualState, tilePx = 64) {
  const main = makeTracked();
  const glow = makeTracked();
  const cmd: CharacterDrawContext = {
    ctx: main.ctx,
    glowCtx: glow.ctx,
    time: 2,
    dt: 1 / 60,
    project: testProject,
    tilePx,
    reducedMotion: false,
  };
  drawEnemyFigure(cmd, enemy, vis);
  return { main, glow, cmd };
}

function paintCalls(recs: Rec[]): Rec[] {
  return recs.filter((r) => r.name === 'fill' || r.name === 'stroke');
}

/* ------------------------------------------------------------------ */
/* Tests                                                               */
/* ------------------------------------------------------------------ */

describe('FB-13 dense-crowd bloom budget (enemy layer)', () => {
  it('caps ground halo radius/alpha below neighbour spacing for every type and limb state', () => {
    const tilePx = 64;
    const limbSets: LimbSet[] = [
      makeLimbs(),
      makeLimbs({ leftLeg: false, rightLeg: false }), // crawl
      { leftArm: false, rightArm: false, leftLeg: false, rightLeg: false }, // writhe
      makeLimbs({ rightLeg: false }), // drag
    ];
    for (const type of ENEMY_TYPES) {
      for (const limbs of limbSets) {
        const enemy = makeEnemy(type, { limbs, variant: 'maimed' });
        const vis = makeVis(enemy, { crowd: 0, t: 1.7 });
        const { main, glow } = draw(enemy, vis, tilePx);
        expect(main.raw.balanced, `${type} main`).toBe(true);
        expect(glow.raw.balanced, `${type} glow`).toBe(true);

        // Glow ellipse fills are only the small ground halo (no body ellipses).
        const glowFills = ellipseOps(glow.recs).filter((o) => o.mode === 'fill');
        expect(glowFills.length, `${type} glow halo fills`).toBeGreaterThanOrEqual(2);
        for (const o of glowFills) {
          expect(o.fill).toBe('#ffffff');
          // pulse <= 1.03; hard cap 0.70 tile for crawl/writhe, 0.54 otherwise.
          expect(o.rx, `${type} glow halo radius`).toBeLessThanOrEqual(tilePx * 0.7);
          expect(o.alpha, `${type} glow halo alpha`).toBeLessThanOrEqual(0.11);
        }

        // Main ground-halo fills (low-alpha white, specific constants).
        const mainFills = ellipseOps(main.recs).filter(
          (o) => o.mode === 'fill' && MAIN_HALO_FILLS.has(o.fill),
        );
        expect(mainFills.length, `${type} main halo fills`).toBeGreaterThanOrEqual(2);
        for (const o of mainFills) {
          expect(o.rx, `${type} main halo radius`).toBeLessThanOrEqual(tilePx * 0.63);
          expect(o.alpha, `${type} main halo alpha`).toBeLessThanOrEqual(0.09);
        }
      }
    }
  });

  it('attenuates halos by crowd density while keeping a readable crawler halo', () => {
    const tilePx = 64;
    const enemy = makeEnemy('walker', { limbs: makeLimbs({ leftLeg: false, rightLeg: false }), variant: 'maimed' });
    const open = draw(enemy, makeVis(enemy, { crowd: 0, t: 1.7 }), tilePx);
    const dense = draw(enemy, makeVis(enemy, { crowd: 1, t: 1.7 }), tilePx);

    const glowFill = (r: ReturnType<typeof draw>) =>
      ellipseOps(r.glow.recs).filter((o) => o.mode === 'fill');
    const mainFill = (r: ReturnType<typeof draw>) =>
      ellipseOps(r.main.recs).filter(
        (o) => o.mode === 'fill' && MAIN_HALO_FILLS.has(o.fill),
      );

    const gOpen = glowFill(open);
    const gDense = glowFill(dense);
    const mOpen = mainFill(open);
    const mDense = mainFill(dense);
    expect(gOpen.length).toBe(gDense.length);
    expect(mOpen.length).toBe(mDense.length);

    // Glow halo alpha x0.3, radius x0.8 at full crowd.
    const gAlphaOpen = Math.max(...gOpen.map((o) => o.alpha));
    const gAlphaDense = Math.max(...gDense.map((o) => o.alpha));
    expect(gAlphaDense).toBeLessThanOrEqual(gAlphaOpen * 0.36);
    expect(gAlphaDense).toBeGreaterThan(0.015); // crawler halo still faintly present
    expect(Math.max(...gDense.map((o) => o.rx))).toBeLessThanOrEqual(
      Math.max(...gOpen.map((o) => o.rx)) * 0.86,
    );
    // Main halo alpha x0.4, radius x0.85 at full crowd.
    const mAlphaOpen = Math.max(...mOpen.map((o) => o.alpha));
    const mAlphaDense = Math.max(...mDense.map((o) => o.alpha));
    expect(mAlphaDense).toBeLessThanOrEqual(mAlphaOpen * 0.45);
    expect(mAlphaDense).toBeGreaterThan(0.01);
    expect(Math.max(...mDense.map((o) => o.rx))).toBeLessThanOrEqual(
      Math.max(...mOpen.map((o) => o.rx)) * 0.9,
    );
  });

  it('keeps the glow layer thin: low-alpha cores/centerlines only, no opaque body fills', () => {
    const tilePx = 64;
    const states: Array<{ type: EnemyType; enemy: Partial<Enemy>; opts?: { scream?: boolean } }> = [
      { type: 'walker', enemy: {} },
      { type: 'runner', enemy: {} },
      { type: 'brute', enemy: { burning: true, hitFlash: 0.8 } },
      { type: 'screamer', enemy: {}, opts: { scream: true } },
      { type: 'colossus', enemy: { bossPhase: 3, enraged: true } },
      {
        type: 'walker',
        enemy: {
          limbs: makeLimbs({ leftLeg: false, rightLeg: false }),
          variant: 'maimed',
          burning: true,
          hasteTimer: 0.5,
        },
      },
      {
        type: 'runner',
        enemy: {
          limbs: { leftArm: false, rightArm: false, leftLeg: false, rightLeg: false },
          variant: 'maimed',
        },
      },
    ];
    for (const s of states) {
      for (const crowd of [0, 1]) {
        const enemy = makeEnemy(s.type, s.enemy);
        const { glow } = draw(enemy, makeVis(enemy, { crowd, scream: s.opts?.scream }), tilePx);
        expect(glow.raw.balanced).toBe(true);
        const paints = paintCalls(glow.recs);
        // Batched glow pass can be as sparse as ~5 paint ops (ground halo x2,
        // limb/spine centerline stroke, head/mid halo, hot core).
        expect(paints.length).toBeGreaterThanOrEqual(4);
        // No opaque (alpha=1) white blob anywhere on the glow layer.
        const maxAlpha = Math.max(...paints.map((p) => p.alpha));
        expect(maxAlpha, `${s.type} glow max alpha`).toBeLessThanOrEqual(0.9);
        // Every glow stroke/fill is white-only.
        for (const p of paints) {
          const style = p.name === 'fill' ? p.fill : p.stroke;
          expect(style).toBe('#ffffff');
        }
        // Glow keeps few paint ops; body mass is NOT filled on this layer.
        expect(paints.filter((p) => p.name === 'fill').length).toBeLessThanOrEqual(10);
        expect(glow.raw.stats.paths).toBeLessThanOrEqual(22);
        // Ground glow ellipse caps.
        for (const o of ellipseOps(glow.recs)) {
          if (o.mode === 'fill') {
            expect(o.rx).toBeLessThanOrEqual(tilePx * 0.7);
            expect(o.alpha).toBeLessThanOrEqual(0.11);
          }
        }
        // Glow line widths are thin in body units (old body glow was >= 0.15-0.3+).
        const strokeWidths = glow.recs
          .filter((r) => r.name === 'stroke')
          .map((r) => r.lineWidth);
        expect(Math.max(...strokeWidths)).toBeLessThanOrEqual(0.25);
        // Hot core is still bright white (alpha >= 0.8 in open, attenuated to
        // >= 0.65 in dense packs where 3-pass screen bloom already lifts it).
        const hotCore = glow.recs.filter(
          (r) => r.name === 'fill' && r.alpha >= (crowd === 0 ? 0.8 : 0.65),
        );
        expect(hotCore.length, `${s.type} hot core fill`).toBeGreaterThanOrEqual(1);
      }
    }
  });

  it('paints a dark contact under-silhouette under main-layer bodies for every type and limb layout (never in glow)', () => {
    const outline = 'rgba(10,10,9,0.72)';
    const bodyMassColors = new Set([
      '#c9c7c0',
      '#cfcdc6',
      '#eae7df',
      '#efede6',
      '#55534f',
      '#8b8983',
      '#6f6d68',
      '#dbd9d2',
      '#d2d0c9',
      '#e2e0d9',
      '#d8d6cf',
      '#f4f2eb',
      '#63615d',
      '#76736f',
      '#94928c',
      '#a5a39d',
      '#c4c2bb',
      '#e7e4dc',
      '#cfcdc6',
    ]);
    const cases: LimbSet[] = [
      makeLimbs(),
      makeLimbs({ leftLeg: false, rightLeg: false }),
      { leftArm: false, rightArm: false, leftLeg: false, rightLeg: false },
      makeLimbs({ rightArm: false }),
      makeLimbs({ leftLeg: false }),
    ];
    for (const type of ENEMY_TYPES) {
      for (const limbs of cases) {
        const enemy = makeEnemy(type, { limbs, variant: 'maimed' });
        const { main, glow } = draw(enemy, makeVis(enemy, { crowd: 1 }), 64);
        const mainPaints = paintCalls(main.recs);
        const outlinePaints = mainPaints.filter(
          (p) => (p.name === 'fill' ? p.fill : p.stroke) === outline,
        );
        expect(outlinePaints.length, `${type} outline calls`).toBeGreaterThanOrEqual(3);

        // Soft dark under-silhouette happens before the first body-mass paint
        // (heat bleed / crawl aura behind it may come earlier).
        const firstOutline = mainPaints.findIndex(
          (p) => (p.name === 'fill' ? p.fill : p.stroke) === outline,
        );
        const firstBody = mainPaints.findIndex((p) => {
          const style = p.name === 'fill' ? p.fill : p.stroke;
          return (
            p.name !== 'fill' && p.name !== 'stroke'
              ? false
              : bodyMassColors.has(style)
          );
        });
        expect(firstOutline).toBeGreaterThanOrEqual(0);
        expect(firstBody).toBeGreaterThanOrEqual(0);
        expect(firstOutline).toBeLessThan(firstBody);

        // White-hot cores stay pure white on both layers; glow never gets outline ink.
        const mainWhite = mainPaints.filter(
          (p) => p.name === 'fill' && p.fill === '#ffffff' && p.alpha >= 0.4,
        );
        expect(mainWhite.length, `${type} main white core`).toBeGreaterThanOrEqual(1);
        const glowOutline = glow.recs.filter((p) => {
          if (p.name !== 'fill' && p.name !== 'stroke') return false;
          return (p.name === 'fill' ? p.fill : p.stroke) === outline;
        });
        expect(glowOutline.length).toBe(0);
      }
    }
  });

  it('CharacterRenderer.sync computes and decays per-enemy crowd density', () => {
    const renderer = new CharacterRenderer();
    const internal = renderer as unknown as {
      enemies: Map<number, { crowd?: number }>;
    };
    const cluster = [
      makeEnemy('walker', { id: 1, x: 6.0, y: 4.0 }),
      makeEnemy('walker', { id: 2, x: 6.4, y: 4.05 }),
      makeEnemy('walker', { id: 3, x: 6.35, y: 4.45 }),
      makeEnemy('walker', { id: 4, x: 5.7, y: 4.4 }),
      makeEnemy('walker', { id: 5, x: 6.1, y: 3.7 }),
    ];
    const isolated = makeEnemy('walker', { id: 99, x: 1.0, y: 8.0 });
    const state = {
      phase: 'combat',
      endless: false,
      wave: 12,
      scrap: 0,
      base: { hp: 100, maxHp: 100, levels: { fortify: 0, armory: 0, survivors: 0 } },
      barricades: [],
      towers: [],
      enemies: [...cluster, isolated],
      projectiles: [],
      heatZones: [],
      abilities: { cooldown: { flare: 0, overdrive: 0 }, overdriveTimer: 0 },
      waveRuntime: null,
      stats: { kills: 0, scrapEarned: 0, barricadesLost: 0, enemiesBreached: 0, timePlayed: 0 },
      seed: 1,
      rngState: 1,
      nextId: 1000,
      totalTime: 0,
    } as unknown as Parameters<CharacterRenderer['sync']>[0];
    for (let f = 0; f < 30; f++) renderer.sync(state, f / 60, 1 / 60);
    const c1 = internal.enemies.get(1)?.crowd ?? 0;
    const c99 = internal.enemies.get(99)?.crowd ?? 1;
    expect(c1).toBeGreaterThan(0.9);
    expect(c99).toBeLessThan(0.05);

    // Disperse the cluster: crowd density decays back toward zero.
    state.enemies[1].x = 3.0;
    state.enemies[1].y = 2.0;
    state.enemies[2].x = 9.0;
    state.enemies[2].y = 7.0;
    state.enemies[3].x = 2.0;
    state.enemies[3].y = 7.5;
    state.enemies[4].x = 9.5;
    state.enemies[4].y = 2.5;
    for (let f = 0; f < 90; f++) renderer.sync(state, 0.5 + f / 60, 1 / 60);
    const c1After = internal.enemies.get(1)?.crowd ?? 1;
    expect(c1After).toBeLessThan(0.08);
  });
});
