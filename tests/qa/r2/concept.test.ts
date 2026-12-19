import { describe, it, expect } from 'vitest';
import { THERMAL, hexToRgb } from '../../../src/render/palette';
import {
  RETICLE_DIAMETER_FACTOR,
  computeReticleLayout,
  selectPriorityTarget,
  advanceReticleInto,
  computeTargetLock,
  fillTargetLock,
  desiredReticleCenter,
  ENEMY_TAGS,
  type TargetLockInfo,
} from '../../../src/render/reticle';
import {
  ACTOR_SCALE,
  SHOWCASE_COUNT,
  createShowcaseHorde,
  resetShowcaseHorde,
  syncShowcaseHorde,
  wrapShowcaseCoord,
} from '../../../src/render/showcase';
import { buildWave, getWavePreview, getWaveName, isBossWave } from '../../../src/game/waves';
import { BASE_CENTER } from '../../../src/game/config';
import { createProjection } from '../../../src/render/projection';
import type { Enemy, EnemyType } from '../../../src/game/types';

function mkEnemy(id: number, type: EnemyType, x: number, y: number, over: Partial<Enemy> = {}): Enemy {
  return {
    id,
    type,
    variant: 'normal',
    x,
    y,
    hp: 100,
    maxHp: 100,
    speed: 1,
    radius: 0.24,
    moveState: 'moving',
    attackBarricadeId: null,
    attackTimer: 0,
    stunTimer: 0,
    slowTimer: 0,
    slowFactor: 0,
    hasteTimer: 0,
    hasteFactor: 0,
    enraged: false,
    bossPhase: 1,
    limbs: { leftArm: true, rightArm: true, leftLeg: true, rightLeg: true },
    limbIntegrity: { leftArm: 1, rightArm: 1, leftLeg: 1, rightLeg: 1 },
    hitFlash: 0,
    burning: false,
    ...over,
  };
}

describe('R2 concept round: pod-feed reticle (CONCEPT-REDESIGN §1.6, §5.2)', () => {
  it('builds a large ~64%-height circle centered on the feed, clamped on narrow viewports', () => {
    const a = computeReticleLayout(1280, 720);
    expect(a.diameter).toBeCloseTo(720 * RETICLE_DIAMETER_FACTOR, 8);
    expect(a.diameter).toBeGreaterThanOrEqual(720 * 0.6);
    expect(a.diameter).toBeLessThanOrEqual(720 * 0.7);
    expect(a.radius).toBeCloseTo(a.diameter / 2, 8);
    expect([a.cx, a.cy]).toEqual([640, 360]);
    expect(a.bracketHalf).toBeGreaterThan(a.radius);
    expect(a.bracketLen).toBeGreaterThanOrEqual(14);
    const b = computeReticleLayout(1920, 1080);
    expect(b.diameter).toBeCloseTo(1080 * 0.64, 6);
    expect(b.diameter / 1080).toBeCloseTo(0.64, 6);
    // Narrow 1024x768: width limit 0.56*W still leaves a large circle ~56% width.
    const c = computeReticleLayout(1024, 768);
    expect(c.diameter).toBeCloseTo(Math.min(768 * 0.64, 1024 * 0.56), 6);
    expect(c.diameter).toBeGreaterThan(400);
    // Degenerate inputs fall back safely.
    const d = computeReticleLayout(NaN, -5);
    expect(d.diameter).toBeGreaterThan(0);
    expect(Number.isFinite(d.radius)).toBe(true);
  });

  it('selects priority targets: highest-phase living boss first, else closest to shelter', () => {
    const nearWalker = mkEnemy(1, 'walker', BASE_CENTER.x - 1, BASE_CENTER.y);
    const farWalker = mkEnemy(2, 'walker', BASE_CENTER.x - 4, BASE_CENTER.y);
    const boss2 = mkEnemy(3, 'colossus', BASE_CENTER.x - 6, BASE_CENTER.y, { bossPhase: 2, hp: 600, maxHp: 1300 });
    const boss3 = mkEnemy(4, 'colossus', BASE_CENTER.x - 9, BASE_CENTER.y, { bossPhase: 3, hp: 200, maxHp: 1300 });
    expect(selectPriorityTarget([nearWalker, farWalker])?.id).toBe(1);
    expect(selectPriorityTarget([nearWalker, boss2])?.id).toBe(3);
    expect(selectPriorityTarget([boss2, boss3, nearWalker])?.id).toBe(4);
    // Dead boss / dead enemies are ignored.
    expect(selectPriorityTarget([mkEnemy(5, 'colossus', 12, 8, { hp: 0, bossPhase: 3 }), farWalker])?.id).toBe(2);
    expect(selectPriorityTarget([])).toBeNull();
    expect(selectPriorityTarget(null)).toBeNull();
  });

  it('target lock geometry scales with actorScale and exposes type/HP label', () => {
    const proj = createProjection(1280, 720);
    const e = mkEnemy(7, 'brute', 9.5, 5.5, { hp: 120, maxHp: 240, radius: 0.36 });
    const lock = computeTargetLock(e, proj, ACTOR_SCALE);
    expect(lock.label).toBe('BRUTE');
    expect(ENEMY_TAGS.brute).toBe('BRUTE');
    expect(lock.hpRatio).toBeCloseTo(0.5, 8);
    const origin = proj.project(e.x, e.y, 0);
    expect(lock.x).toBeCloseTo(origin.x, 8);
    expect(lock.y).toBeCloseTo(origin.y, 8);
    expect(lock.radiusPx).toBeCloseTo(Math.max(18, e.radius * proj.tilePx * 3.1 * ACTOR_SCALE), 8);
    const bigger = computeTargetLock(e, proj, 1.3 * 1.5);
    expect(bigger.radiusPx).toBeGreaterThan(lock.radiusPx);
    const out: TargetLockInfo = lock;
    fillTargetLock(out, { ...e, hp: 0 }, proj, 1.3);
    expect(out.hpRatio).toBe(0);
  });

  it('reticle tracking is smooth, bounded, and snaps only on demand', () => {
    const out = { x: 0, y: 0 };
    advanceReticleInto(out, 100, 50, 1 / 60, 4, true);
    expect(out).toEqual({ x: 100, y: 50 });
    advanceReticleInto(out, 200, 50, 1 / 60, 4, false);
    expect(out.x).toBeGreaterThan(106);
    expect(out.x).toBeLessThan(107); // 100 + (200-100)*(1-exp(-4/60)) ~ 106.45
    advanceReticleInto(out, 200, 50, NaN, 4, false);
    expect(Number.isFinite(out.x)).toBe(true);
    // Desired center only offsets gently from viewport center.
    const d = desiredReticleCenter(1280, 720, 1200, 80, 179, 50);
    expect(d.x).toBeGreaterThan(640);
    expect(d.x).toBeLessThanOrEqual(640 + 179 + 1e-6);
    expect(d.y).toBeGreaterThanOrEqual(360 - 50 - 1e-6);
    expect(desiredReticleCenter(1280, 720, null, null, 100, 100)).toEqual({ x: 640, y: 360 });
  });
});

describe('R2 concept round: attract showcase horde (CONCEPT-REDESIGN §3.2, §5.2, completion #2)', () => {
  it('contains 38 varied synthetic infected (all 5 types, crawlers, limbless, boss phases 2/3)', () => {
    expect(SHOWCASE_COUNT).toBe(38);
    expect(SHOWCASE_COUNT).toBeGreaterThanOrEqual(30);
    expect(ACTOR_SCALE).toBe(1.3);
    const horde = createShowcaseHorde(0x5eed);
    expect(horde.actors.length).toBe(38);
    expect(horde.enemies.length).toBe(38);
    expect(horde.state.enemies.length).toBe(38);
    const counts: Record<string, number> = {};
    let crawlers = 0;
    let limbless = 0;
    let boss2 = 0;
    let boss3 = 0;
    for (const a of horde.actors) {
      const e = a.enemy;
      counts[e.type] = (counts[e.type] ?? 0) + 1;
      expect(Number.isFinite(a.u) && Number.isFinite(a.v)).toBe(true);
      expect(a.u).toBeGreaterThanOrEqual(-0.12);
      expect(a.u).toBeLessThanOrEqual(1.12);
      expect(a.v).toBeGreaterThanOrEqual(-0.12);
      expect(a.v).toBeLessThanOrEqual(1.12);
      const legless = !e.limbs.leftLeg && !e.limbs.rightLeg;
      if (legless) crawlers++;
      if (!e.limbs.leftArm && !e.limbs.rightArm && legless) limbless++;
      if (e.type === 'colossus' && e.bossPhase === 2) boss2++;
      if (e.type === 'colossus' && e.bossPhase === 3) boss3++;
    }
    expect(Object.keys(counts).sort()).toEqual(['brute', 'colossus', 'runner', 'screamer', 'walker']);
    expect(counts.walker).toBe(16);
    expect(counts.runner).toBe(9);
    expect(counts.brute).toBe(6);
    expect(counts.screamer).toBe(5);
    expect(counts.colossus).toBe(2);
    expect(crawlers).toBeGreaterThanOrEqual(4);
    expect(limbless).toBeGreaterThanOrEqual(1);
    expect(boss2).toBe(1);
    expect(boss3).toBe(1);
  });

  it('syncs actors into live tile coords across viewports and wraps off-screen deterministically', () => {
    const horde = createShowcaseHorde(0x5eed);
    const before = horde.actors.map((a) => [a.u, a.v]);
    for (const [w, h] of [[1280, 720], [1920, 1080], [1024, 768]]) {
      const proj = createProjection(w, h);
      for (let f = 0; f < 30; f++) syncShowcaseHorde(horde, w, h, proj, f / 60, 1 / 60);
      for (const e of horde.enemies) {
        expect(Number.isFinite(e.x) && Number.isFinite(e.y)).toBe(true);
        expect(e.x).toBeGreaterThan(-10);
        expect(e.x).toBeLessThan(26);
        expect(e.y).toBeGreaterThan(-10);
        expect(e.y).toBeLessThan(28);
      }
      expect(horde.actors.every((a) => a.u >= -0.141 && a.u <= 1.141 && a.v >= -0.161 && a.v <= 1.161)).toBe(true);
    }
    // reset restores deterministic starting layout
    const horde2 = createShowcaseHorde(0x5eed);
    resetShowcaseHorde(horde2, 0x5eed);
    expect(horde2.actors.map((a) => [a.u, a.v])).toEqual(before);
    expect(wrapShowcaseCoord(1.2)).toBeLessThanOrEqual(1.14);
    expect(wrapShowcaseCoord(-0.2)).toBeGreaterThanOrEqual(-0.15);
  });
});

describe('R2 concept round 2: showcase composition, poses & reducedMotion (FB-32/33/35)', () => {
  it('keeps the left title UI block clear, fills 4 corners, 33 in-view + 5 edge-clipped actors', () => {
    const horde = createShowcaseHorde();
    const actors = horde.actors;
    expect(actors.length).toBe(38);
    const inView = actors.filter((a) => a.u >= 0 && a.u <= 1 && a.v >= 0 && a.v <= 1);
    const edge = actors.filter((a) => !(a.u >= 0 && a.u <= 1 && a.v >= 0 && a.v <= 1));
    expect(inView.length).toBe(33);
    expect(edge.length).toBe(5);
    // Title UI inner panel occupies the left block (normalized u 0.06..0.44, v 0.13..0.87).
    const inUi = inView.filter((a) => a.u > 0.06 && a.u < 0.44 && a.v > 0.13 && a.v < 0.87);
    expect(inUi.length).toBe(0);
    // Both bosses sit right of the UI block, inside the frame, one phase 2 one phase 3.
    const bosses = actors.filter((a) => a.enemy.type === 'colossus');
    expect(bosses.map((b) => b.enemy.bossPhase).sort()).toEqual([2, 3]);
    for (const b of bosses) {
      expect(b.u).toBeGreaterThanOrEqual(0.5);
      expect(b.v).toBeGreaterThan(0.2);
      expect(b.v).toBeLessThan(0.8);
    }
    // Quarter coverage and each 1/3 corner + bottom band populated (no empty quadrant/corner).
    for (const [u0, u1, v0, v1, min] of [
      [0, 0.5, 0, 0.5, 1],
      [0.5, 1, 0, 0.5, 1],
      [0, 0.5, 0.5, 1, 1],
      [0.5, 1, 0.5, 1, 1],
      [0, 1 / 3, 0, 1 / 3, 2],
      [2 / 3, 1, 0, 1 / 3, 2],
      [0, 1 / 3, 2 / 3, 1, 2],
      [2 / 3, 1, 2 / 3, 1, 2],
    ] as const) {
      const n = inView.filter((a) => a.u >= u0 && a.u <= u1 && a.v >= v0 && a.v <= v1).length;
      expect(n).toBeGreaterThanOrEqual(min);
    }
    expect(inView.filter((a) => a.v > 0.78).length).toBeGreaterThanOrEqual(4);
  });

  it('has varied poses: upright walkers <= 10 and crawler/quadruped/lunge >= 40%', () => {
    const actors = createShowcaseHorde().actors;
    const walkers = actors.filter((a) => a.enemy.type === 'walker');
    const twoLegWalkers = walkers.filter((a) => a.enemy.limbs.leftLeg && a.enemy.limbs.rightLeg);
    expect(twoLegWalkers.length).toBeLessThanOrEqual(10);
    const crawlers = actors.filter((a) => !a.enemy.limbs.leftLeg && !a.enemy.limbs.rightLeg);
    expect(crawlers.length).toBeGreaterThanOrEqual(4);
    const runners = actors.filter((a) => a.enemy.type === 'runner');
    expect(runners.length).toBeGreaterThanOrEqual(8);
    const lunging = actors.filter((a) => a.enemy.moveState === 'attacking');
    expect(lunging.length).toBeGreaterThanOrEqual(8);
    const dynamicPose = actors.filter(
      (a) => a.enemy.type === 'runner' || (!a.enemy.limbs.leftLeg && !a.enemy.limbs.rightLeg) || a.enemy.moveState === 'attacking',
    );
    expect(dynamicPose.length / actors.length).toBeGreaterThanOrEqual(0.4);
    // Multiple types use the reach/lunge pose (walker + screamer + brute + runner).
    expect(new Set(lunging.map((a) => a.enemy.type)).size).toBeGreaterThanOrEqual(3);
  });

  it('freezes showcase drift/wobble completely with reducedMotion=true while normal mode drifts', () => {
    const proj = createProjection(1280, 720);
    const still = createShowcaseHorde();
    syncShowcaseHorde(still, 1280, 720, proj, 0, 0, true);
    const snapshot = still.actors.map((a) => [a.u, a.v, a.enemy.x, a.enemy.y]);
    for (let i = 1; i <= 180; i++) syncShowcaseHorde(still, 1280, 720, proj, i / 60, 1 / 60, true);
    still.actors.forEach((a, i) => {
      expect(a.u).toBe(snapshot[i][0]);
      expect(a.v).toBe(snapshot[i][1]);
      expect(a.enemy.x).toBe(snapshot[i][2]);
      expect(a.enemy.y).toBe(snapshot[i][3]);
    });
    const moving = createShowcaseHorde();
    syncShowcaseHorde(moving, 1280, 720, proj, 0, 0, false);
    const u0 = moving.actors.map((a) => a.u);
    for (let i = 1; i <= 180; i++) syncShowcaseHorde(moving, 1280, 720, proj, i / 60, 1 / 60, false);
    expect(moving.actors.filter((a, i) => Math.abs(a.u - u0[i]) > 1e-4).length).toBeGreaterThan(30);
  });
});

describe('R2 concept round: wave density redesign (CONCEPT-REDESIGN §5.4)', () => {
  it('enlarges crowd counts while keeping campaign structure (12 waves, bosses 4/8/12)', () => {
    const w1 = buildWave(1, false);
    const w4 = buildWave(4, false);
    const w8 = buildWave(8, false);
    const w12 = buildWave(12, false);
    expect(w1.name).toBe(getWaveName(1, false));
    expect(w1.entries.length).toBeGreaterThanOrEqual(12);
    expect(w1.entries.length).toBeLessThanOrEqual(14);
    expect(w12.entries.length).toBeGreaterThanOrEqual(55);
    expect(w12.entries.length).toBeLessThanOrEqual(65);
    expect(w8.entries.length).toBeGreaterThan(w4.entries.length);
    expect(w12.entries.length).toBeGreaterThan(w8.entries.length);
    for (const [wave, def] of [[4, w4], [8, w8], [12, w12]] as const) {
      expect(isBossWave(wave, false)).toBe(true);
      expect(def.entries.some((e) => e.type === 'colossus')).toBe(true);
    }
    const maimed12 = w12.entries.filter((e) => e.variant === 'maimed' || e.limbs !== undefined).length;
    expect(maimed12).toBeGreaterThanOrEqual(15);
    // preview mirrors built wave totals
    const p12 = getWavePreview(12, false);
    expect(p12.total).toBe(w12.entries.length);
    expect(p12.isBoss).toBe(true);
    // spawn cadence tightened: max 'at' within W12 is compact enough for dense on-screen crowds
    const maxAt = Math.max(...w12.entries.map((e) => e.at));
    expect(maxAt).toBeLessThan(20);
  });
});

describe('R2 concept round: colour discipline (monochrome warm neutral + crimson only)', () => {
  function hue(R: number, G: number, B: number): number {
    const mx = Math.max(R, G, B);
    const mn = Math.min(R, G, B);
    const d = mx - mn;
    if (d === 0) return 0;
    let h: number;
    if (mx === R) h = ((G - B) / d) % 6;
    else if (mx === G) h = (B - R) / d + 2;
    else h = (R - G) / d + 4;
    h *= 60;
    return (h + 360) % 360;
  }
  const allowed = (R: number, G: number, B: number): boolean => {
    const chroma = Math.max(R, G, B) - Math.min(R, G, B);
    if (chroma <= 26) return true; // neutral warm/cool grey
    const h = hue(R, G, B);
    // warm reds/roses/crimson (340..15) and warm cream (15..65) only
    return h <= 65 || h >= 340;
  };

  it('THERMAL palette contains only warm neutrals and crimson/rose reds', () => {
    const entries = Object.entries(THERMAL);
    expect(entries.length).toBeGreaterThan(30);
    for (const [k, v] of entries) {
      const c = hexToRgb(v);
      expect(allowed(c.r, c.g, c.b), `${k}=${v}`).toBe(true);
    }
  });

});
