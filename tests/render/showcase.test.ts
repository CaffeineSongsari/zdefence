import { describe, expect, it } from 'vitest';
import { ENEMIES } from '../../src/game/config';
import { createProjection } from '../../src/render/projection';
import {
  ACTOR_SCALE,
  SHOWCASE_COUNT,
  createShowcaseHorde,
  resetShowcaseHorde,
  syncShowcaseHorde,
  wrapShowcaseCoord,
} from '../../src/render/showcase';

describe('title showcase horde (CONCEPT-REDESIGN §5.2)', () => {
  it('builds 30–40 varied synthetic infected with 2 bosses, crawlers, limbless and all types', () => {
    const horde = createShowcaseHorde();
    expect(SHOWCASE_COUNT).toBeGreaterThanOrEqual(30);
    expect(SHOWCASE_COUNT).toBeLessThanOrEqual(40);
    expect(ACTOR_SCALE).toBeGreaterThan(1);
    expect(horde.actors.length).toBe(SHOWCASE_COUNT);
    expect(horde.enemies.length).toBe(SHOWCASE_COUNT);
    expect(horde.state.enemies).toBe(horde.enemies);

    const types = new Set(horde.enemies.map((e) => e.type));
    for (const t of ['walker', 'runner', 'brute', 'screamer', 'colossus'] as const) {
      expect(types.has(t)).toBe(true);
    }
    const bosses = horde.enemies.filter((e) => e.type === 'colossus');
    expect(bosses.length).toBe(2);
    expect(bosses.map((b) => b.bossPhase).sort()).toEqual([2, 3]);
    expect(bosses.every((b) => b.enraged)).toBe(true);

    const crawlers = horde.enemies.filter((e) => !e.limbs.leftLeg && !e.limbs.rightLeg);
    expect(crawlers.length).toBeGreaterThanOrEqual(5);
    const limbless = horde.enemies.filter(
      (e) => !e.limbs.leftArm && !e.limbs.rightArm && !e.limbs.leftLeg && !e.limbs.rightLeg,
    );
    expect(limbless.length).toBeGreaterThanOrEqual(1);
    const oneLeg = horde.enemies.filter((e) => e.limbs.leftLeg !== e.limbs.rightLeg);
    expect(oneLeg.length).toBeGreaterThanOrEqual(1);
    const maimed = horde.enemies.filter((e) => e.variant === 'maimed');
    expect(maimed.length).toBeGreaterThanOrEqual(6);
    expect(new Set(horde.enemies.map((e) => e.id)).size).toBe(SHOWCASE_COUNT);
    expect(horde.enemies.every((e) => e.hp > 0 && e.maxHp > 0 && e.speed > 0 && e.radius > 0)).toBe(true);

    /* limbs and limbIntegrity agree */
    for (const e of horde.enemies) {
      expect(e.limbIntegrity.leftLeg).toBe(e.limbs.leftLeg ? 1 : 0);
      expect(e.limbIntegrity.rightArm).toBe(e.limbs.rightArm ? 1 : 0);
    }
  });

  it('is deterministic and independent of game state', () => {
    const a = createShowcaseHorde();
    const b = createShowcaseHorde();
    for (let i = 0; i < a.actors.length; i += 1) {
      expect(a.actors[i].u).toBe(b.actors[i].u);
      expect(a.actors[i].v).toBe(b.actors[i].v);
      expect(a.actors[i].vx).toBe(b.actors[i].vx);
      expect(a.actors[i].vy).toBe(b.actors[i].vy);
      expect(a.actors[i].enemy.type).toBe(b.actors[i].enemy.type);
      expect(a.actors[i].enemy.bossPhase).toBe(b.actors[i].enemy.bossPhase);
    }
    /* synthetic state is a complete, valid GameState shell */
    expect(a.state.phase).toBe('combat');
    expect(Array.isArray(a.state.barricades)).toBe(true);
    expect(Array.isArray(a.state.towers)).toBe(true);
    expect(Array.isArray(a.state.heatZones)).toBe(true);
    expect(Array.isArray(a.state.projectiles)).toBe(true);
    expect(a.state.base.levels.survivors).toBe(0);
  });

  it('maps normalized viewport positions onto the projection and drifts slowly within bounds', () => {
    const horde = createShowcaseHorde();
    const proj = createProjection(1280, 720);
    syncShowcaseHorde(horde, 1280, 720, proj, 0, 1 / 60);
    for (const a of horde.actors) {
      const p = proj.project(a.enemy.x, a.enemy.y, 0);
      expect(p.x).toBeCloseTo(a.u * 1280, 5);
      expect(p.y).toBeCloseTo(a.v * 720, 5);
    }
    const before = horde.actors.map((a) => ({ u: a.u, v: a.v }));
    for (let i = 0; i < 120; i += 1) syncShowcaseHorde(horde, 1280, 720, proj, i / 60, 1 / 60);
    let moved = 0;
    for (let i = 0; i < horde.actors.length; i += 1) {
      const a = horde.actors[i];
      const d = Math.hypot(a.u - before[i].u, a.v - before[i].v);
      expect(Number.isFinite(a.u) && Number.isFinite(a.v)).toBe(true);
      expect(a.u).toBeGreaterThanOrEqual(-0.14 - 1e-6);
      expect(a.u).toBeLessThanOrEqual(1.14 + 1e-6);
      expect(a.v).toBeGreaterThanOrEqual(-0.16 - 1e-6);
      expect(a.v).toBeLessThanOrEqual(1.16 + 1e-6);
      if (d > 1e-4) moved += 1;
    }
    expect(moved).toBeGreaterThan(horde.actors.length * 0.8);
    /* deterministic across two hordes given the same timeline */
    const h2 = createShowcaseHorde();
    const proj2 = createProjection(1280, 720);
    syncShowcaseHorde(h2, 1280, 720, proj2, 0, 1 / 60);
    for (let i = 0; i < 120; i += 1) syncShowcaseHorde(h2, 1280, 720, proj2, i / 60, 1 / 60);
    for (let i = 0; i < horde.actors.length; i += 1) {
      expect(h2.actors[i].u).toBeCloseTo(horde.actors[i].u, 9);
      expect(h2.actors[i].v).toBeCloseTo(horde.actors[i].v, 9);
    }
  });

  it('composes organically: clusters, overlaps, edge-clipped intruders and depth-scaled sizes', () => {
    const horde = createShowcaseHorde();
    const actors = horde.actors;
    const nonBoss = actors.filter((a) => !a.boss);
    /* 1) Frame-clipped individuals at the edges like the concept shot */
    const clipped = actors.filter((a) => a.u < 0.015 || a.u > 0.985 || a.v < 0.08 || a.v > 1.0);
    expect(clipped.length).toBeGreaterThanOrEqual(6);
    /* 2) Dense overlapping clusters (not a uniform grid): several very close pairs */
    let closePairs = 0;
    for (let i = 0; i < nonBoss.length; i += 1) {
      for (let j = i + 1; j < nonBoss.length; j += 1) {
        const dx = nonBoss[i].u - nonBoss[j].u;
        const dy = (nonBoss[i].v - nonBoss[j].v) * 0.72;
        if (Math.hypot(dx, dy) < 0.055) closePairs += 1;
      }
    }
    expect(closePairs).toBeGreaterThanOrEqual(4);
    /* 3) Full-frame coverage in a coarse 3×2 partition */
    const buckets = new Array(6).fill(0);
    for (const a of nonBoss) {
      if (a.u < 0 || a.u > 1 || a.v < 0 || a.v > 1) continue;
      const col = Math.min(2, Math.floor(a.u * 3));
      const row = Math.min(1, Math.floor(a.v * 2));
      buckets[row * 3 + col] += 1;
    }
    for (const n of buckets) expect(n).toBeGreaterThanOrEqual(2);
    /* 4) Foreground figures (lower on the feed) are larger than distant ones */
    const walkers = actors.filter((a) => a.enemy.type === 'walker' && !a.crawler);
    const near = walkers.filter((a) => a.v > 0.62);
    const far = walkers.filter((a) => a.v < 0.45);
    expect(near.length).toBeGreaterThan(0);
    expect(far.length).toBeGreaterThan(0);
    const avgRadius = (list: typeof walkers): number =>
      list.reduce((s, a) => s + a.enemy.radius, 0) / Math.max(1, list.length);
    expect(avgRadius(near)).toBeGreaterThan(avgRadius(far) * 1.08);
    const radii = actors.map((a) => a.enemy.radius / ENEMIES[a.enemy.type].radius);
    expect(Math.max(...radii) / Math.min(...radii)).toBeGreaterThan(1.25);
    /* 5) All positions distinct, deterministic reset restores radius too */
    const keys = new Set(actors.map((a) => `${a.u.toFixed(4)},${a.v.toFixed(4)}`));
    expect(keys.size).toBe(actors.length);
    const beforeR = actors.map((a) => a.enemy.radius);
    for (let i = 0; i < 60; i += 1) syncShowcaseHorde(horde, 1280, 720, createProjection(1280, 720), i / 60, 1 / 60);
    resetShowcaseHorde(horde);
    expect(horde.actors.map((a) => a.enemy.radius)).toEqual(beforeR);
  });

  it('keeps the left title-UI block clear while filling corners/edges with 38 actors and varied poses (FB-32/33)', () => {
    const horde = createShowcaseHorde();
    const actors = horde.actors;
    expect(actors.length).toBe(38);
    /* 5 centres just outside the frame (edge-clipped 4–8 target). */
    const edgeClipped = actors.filter((a) => !(a.u >= 0 && a.u <= 1 && a.v >= 0 && a.v <= 1));
    expect(edgeClipped.length).toBeGreaterThanOrEqual(4);
    expect(edgeClipped.length).toBeLessThanOrEqual(8);
    /* Title UI block (left ~0.06..0.44 wide, 0.13..0.87 high at 1280/1920). */
    const inView = actors.filter((a) => a.u >= 0 && a.u <= 1 && a.v >= 0 && a.v <= 1);
    const inUiBlock = inView.filter((a) => a.u > 0.06 && a.u < 0.44 && a.v > 0.13 && a.v < 0.87);
    expect(inUiBlock.length).toBe(0);
    expect(inView.length).toBeGreaterThanOrEqual(30);
    /* Both bosses (phase 2 & 3) sit clearly right of the title UI. */
    const bosses = actors.filter((a) => a.enemy.type === 'colossus');
    expect(bosses.length).toBe(2);
    for (const b of bosses) {
      expect(b.u).toBeGreaterThanOrEqual(0.5);
      expect(b.v).toBeGreaterThan(0.2);
      expect(b.v).toBeLessThan(0.8);
    }
    /* Every corner + bottom edge is populated (no empty quadrant). */
    for (const [u0, u1, v0, v1] of [
      [0, 0.33, 0, 0.33],
      [0.67, 1, 0, 0.33],
      [0, 0.33, 0.67, 1],
      [0.67, 1, 0.67, 1],
    ] as const) {
      const n = inView.filter((a) => a.u >= u0 && a.u <= u1 && a.v >= v0 && a.v <= v1).length;
      expect(n).toBeGreaterThanOrEqual(2);
    }
    /* Pose distribution: upright walkers ≤ 10; crawler/quadruped/lunge ≥ 40%. */
    const walkers = actors.filter((a) => a.enemy.type === 'walker');
    const uprightWalkers = walkers.filter((a) => a.enemy.limbs.leftLeg && a.enemy.limbs.rightLeg).length;
    expect(uprightWalkers).toBeLessThanOrEqual(10);
    const dynamicPose = actors.filter(
      (a) =>
        a.enemy.type === 'runner' ||
        (!a.enemy.limbs.leftLeg && !a.enemy.limbs.rightLeg) ||
        a.enemy.moveState === 'attacking',
    ).length;
    expect(dynamicPose / actors.length).toBeGreaterThanOrEqual(0.4);
    expect(actors.some((a) => a.enemy.moveState === 'attacking' && a.enemy.type === 'walker')).toBe(true);
  });

  it('freezes showcase drift/wobble and positions completely under reducedMotion (FB-35)', () => {
    const proj = createProjection(1280, 720);
    const still = createShowcaseHorde();
    syncShowcaseHorde(still, 1280, 720, proj, 0, 0, true);
    const before = still.actors.map((a) => ({
      u: a.u,
      v: a.v,
      x: a.enemy.x,
      y: a.enemy.y,
    }));
    for (let i = 1; i <= 120; i += 1) {
      syncShowcaseHorde(still, 1280, 720, proj, i / 60, 1 / 60, true);
    }
    for (let i = 0; i < still.actors.length; i += 1) {
      const a = still.actors[i];
      expect(a.u).toBe(before[i].u);
      expect(a.v).toBe(before[i].v);
      expect(a.enemy.x).toBe(before[i].x);
      expect(a.enemy.y).toBe(before[i].y);
    }
    /* Normal mode still drifts. */
    const moving = createShowcaseHorde();
    syncShowcaseHorde(moving, 1280, 720, proj, 0, 0, false);
    const start = moving.actors.map((a) => a.u);
    for (let i = 1; i <= 120; i += 1) {
      syncShowcaseHorde(moving, 1280, 720, proj, i / 60, 1 / 60, false);
    }
    const drifted = moving.actors.filter((a, i) => Math.abs(a.u - start[i]) > 1e-4).length;
    expect(drifted).toBeGreaterThan(moving.actors.length * 0.8);
  });

  it('resetShowcaseHorde restores the initial layout and wrapShowcaseCoord wraps cleanly', () => {
    const horde = createShowcaseHorde();
    const initial = horde.actors.map((a) => ({ u: a.u, v: a.v }));
    for (let i = 0; i < 100; i += 1) syncShowcaseHorde(horde, 1280, 720, createProjection(1280, 720), i / 60, 1 / 60);
    resetShowcaseHorde(horde);
    for (let i = 0; i < horde.actors.length; i += 1) {
      expect(horde.actors[i].u).toBe(initial[i].u);
      expect(horde.actors[i].v).toBe(initial[i].v);
    }
    expect(wrapShowcaseCoord(1.2)).toBeCloseTo(-0.08, 6);
    expect(wrapShowcaseCoord(-0.2)).toBeCloseTo(1.08, 6);
    expect(wrapShowcaseCoord(0.5)).toBe(0.5);
  });
});
