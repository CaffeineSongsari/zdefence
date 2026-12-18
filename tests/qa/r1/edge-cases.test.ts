import { describe, expect, it } from 'vitest';
import { Game } from '../../../src/game/game';
import { BREACH_CELLS, TOWER_PADS, getTileKind } from '../../../src/game/map';
import { ABILITY_DEFS } from '../../../src/game/config';
import type { CellCoord } from '../../../src/game/types';
import {
  SMASH_APPROACH_CELL,
  SMASH_BARRICADE_CELL,
  beginSandbox,
  buildTowerTo,
  eventsOfType,
  makeBarricade,
  makeCombatCtx,
  makeEnemy,
  placeAdjacent,
  prepGame,
  runSteps,
  upgradeBaseTo,
} from './helpers';

const DT = 1 / 60;

function hasKorean(message: string): boolean {
  return /[가-힣]/.test(message);
}

describe('R1 edge cases', () => {
  it('scrap 0 and exact-cost boundaries fail/succeed with Korean messages', () => {
    const validCell = { x: 10, y: 8 };
    const otherCell = { x: 12, y: 6 };

    const g = prepGame(501, 20);
    expect(g.placeBarricade(validCell)).toEqual({ ok: true, cost: 20 });
    expect(g.state.scrap).toBe(0);
    const b = g.state.barricades[0];
    b.hp = 10;

    for (const res of [
      g.placeBarricade(otherCell),
      g.upgradeBarricade(b.id),
      g.repairAllBarricades(),
      g.buildTower(TOWER_PADS[0].cell, 'pistol'),
      g.upgradeBase('fortify'),
    ]) {
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.reason).toBe('insufficient_scrap');
        expect(res.message.length).toBeGreaterThan(0);
        expect(hasKorean(res.message)).toBe(true);
      }
    }
    // selling still works with 0 scrap
    const sold = g.sellBarricade(b.id);
    expect(sold).toEqual({ ok: true, refund: 10 });
    expect(g.state.scrap).toBe(10);
    expect(g.repairAllBarricades()).toMatchObject({ ok: false, reason: 'nothing_to_repair' });

    // exact barricade upgrade costs
    const g2 = prepGame(502, 20);
    g2.placeBarricade(validCell);
    const b2 = g2.state.barricades[0];
    for (const cost of [35, 70, 130]) {
      g2.state.scrap = cost;
      expect(g2.upgradeBarricade(b2.id)).toEqual({ ok: true, cost });
      expect(g2.state.scrap).toBe(0);
    }
    expect(g2.upgradeBarricade(b2.id)).toMatchObject({ ok: false, reason: 'max_level' });

    // exact tower build/upgrade costs
    const g3 = prepGame(503, 60);
    expect(g3.buildTower(TOWER_PADS[0].cell, 'pistol')).toEqual({ ok: true, cost: 60 });
    const t3 = g3.state.towers[0];
    for (const cost of [50, 100, 180]) {
      g3.state.scrap = cost;
      expect(g3.upgradeTower(t3.id)).toEqual({ ok: true, cost });
      expect(g3.state.scrap).toBe(0);
    }
    expect(g3.upgradeTower(t3.id)).toMatchObject({ ok: false, reason: 'max_level' });

    // exact base upgrade cost
    const g4 = prepGame(504, 80);
    expect(g4.upgradeBase('fortify')).toEqual({ ok: true, cost: 80 });
    expect(g4.state.scrap).toBe(0);

    // exact repair cost
    const g5 = prepGame(505, 20);
    g5.placeBarricade(validCell);
    const b5 = g5.state.barricades[0];
    b5.hp = 50; // deficit 60 -> cost 3
    g5.state.scrap = 3;
    expect(g5.repairAllBarricades()).toEqual({ ok: true, cost: 3 });
    expect(g5.state.scrap).toBe(0);
    expect(b5.hp).toBe(b5.maxHp);
  });

  it('rejects bad cells/ids/tracks/abilities without throwing', () => {
    const game = prepGame(511, 1000);
    const badCells: unknown[] = [
      null,
      undefined,
      {},
      { x: 1.5, y: 2 },
      { x: -1, y: 0 },
      { x: 14, y: 0 },
      { x: 0, y: 10 },
      { x: 0, y: 0 }, // blocked
      { x: 5, y: 0 }, // protected entrance
      { x: 2, y: 2 }, // pad
      { x: 12, y: 8 }, // base
    ];
    for (const cell of badCells) {
      const res = game.placeBarricade(cell as CellCoord);
      expect(res.ok, `place ${JSON.stringify(cell)}`).toBe(false);
      if (!res.ok) {
        expect(res.reason).toBe('invalid_cell');
        expect(hasKorean(res.message)).toBe(true);
      }
    }
    expect(game.buildTower({ x: 10, y: 8 }, 'pistol')).toMatchObject({ ok: false, reason: 'invalid_cell' });
    expect(game.buildTower(TOWER_PADS[0].cell, 'laser' as never)).toMatchObject({ ok: false });
    expect(game.buildTower(null as never, 'pistol')).toMatchObject({ ok: false, reason: 'invalid_cell' });

    for (const res of [
      game.upgradeBarricade(99999),
      game.upgradeBarricade(Number.NaN),
      game.sellBarricade(99999),
      game.sellBarricade(Number.NaN),
      game.upgradeTower(99999),
      game.upgradeTower(Number.NaN),
      game.sellTower(99999),
      game.sellTower(Number.NaN),
    ]) {
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.reason).toBe('not_found');
        expect(hasKorean(res.message)).toBe(true);
      }
    }
    for (const track of ['bogus', '__proto__', 'toString', '', 'Fortify']) {
      const res = game.upgradeBase(track as never);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reason).toBe('unknown');
    }
    expect(game.getValidCells('bogus' as never)).toEqual([]);
    expect(game.getPathPreview({ x: Number.NaN, y: 2 })).toEqual(game.getPathPreview(null));
    expect(game.getPathPreview({ x: 12, y: 8 })).toEqual(game.getPathPreview(null));
    expect(game.getBarricadeAt(null as never)).toBeUndefined();
    expect(game.getTowerAt(undefined as never)).toBeUndefined();

    beginSandbox(game);
    expect(game.useAbility('bogus' as never)).toMatchObject({ ok: false, reason: 'unknown' });
    expect(game.useAbility('__proto__' as never)).toMatchObject({ ok: false, reason: 'unknown' });
    expect(game.useAbility('flare', { x: 15, y: 5 })).toMatchObject({ ok: false, reason: 'invalid_target' });
    expect(game.useAbility('flare', { x: 5, y: Number.POSITIVE_INFINITY })).toMatchObject({
      ok: false, reason: 'invalid_target',
    });
    expect(game.useAbility('flare', { x: 5, y: 5 })).toEqual({ ok: true });
    expect(game.useAbility('not-an-ability' as never)).toMatchObject({ ok: false, reason: 'unknown' });
  });

  it('blocks every prep action during combat and keeps state unchanged', () => {
    const game = prepGame(521, 1000);
    const cell = { x: 10, y: 8 };
    expect(game.placeBarricade(cell).ok).toBe(true);
    const b = game.state.barricades[0];
    expect(game.buildTower(TOWER_PADS[0].cell, 'pistol').ok).toBe(true);
    const t = game.state.towers[0];
    b.hp = 50;
    game.drainEvents();
    expect(game.startWave().ok).toBe(true);
    game.drainEvents();
    const snapshot = JSON.stringify({
      scrap: game.state.scrap,
      barricades: game.state.barricades,
      towers: game.state.towers,
      base: game.state.base,
    });
    const attempts = [
      game.placeBarricade({ x: 12, y: 6 }),
      game.upgradeBarricade(b.id),
      game.sellBarricade(b.id),
      game.buildTower(TOWER_PADS[1].cell, 'pistol'),
      game.upgradeTower(t.id),
      game.sellTower(t.id),
      game.repairAllBarricades(),
      game.upgradeBase('fortify'),
    ];
    for (const res of attempts) {
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.reason).toBe('not_prep');
        expect(hasKorean(res.message)).toBe(true);
      }
    }
    expect(game.startWave()).toMatchObject({ ok: false, reason: 'wrong_phase' });
    expect(game.continueEndless()).toMatchObject({ ok: false, reason: 'wrong_phase' });
    expect(game.toSave()).toBeNull();
    expect(
      JSON.stringify({
        scrap: game.state.scrap,
        barricades: game.state.barricades,
        towers: game.state.towers,
        base: game.state.base,
      }),
    ).toBe(snapshot);
  });

  it('all barricades destroyed with multiple attackers leaves clean state and open flow', () => {
    const barricade = makeBarricade(51, SMASH_BARRICADE_CELL, 10);
    const a1 = makeEnemy('walker', { id: 1 });
    const a2 = makeEnemy('walker', { id: 2 });
    placeAdjacent(a1, SMASH_BARRICADE_CELL, SMASH_APPROACH_CELL);
    placeAdjacent(a2, SMASH_BARRICADE_CELL, SMASH_APPROACH_CELL);
    const ctx = makeCombatCtx({ barricades: [barricade] }, [a1, a2]);
    const pos2 = { x: a2.x, y: a2.y };
    ctx.run(1, DT);
    expect(ctx.state.barricades).toHaveLength(0);
    expect(ctx.state.stats.barricadesLost).toBe(1);
    expect(eventsOfType(ctx.events, 'barricadeHit')).toHaveLength(1);
    expect(eventsOfType(ctx.events, 'barricadeBroken')).toHaveLength(1);
    expect(a1.attackBarricadeId).toBeNull();
    expect(a2.attackBarricadeId).toBeNull();
    expect(Math.hypot(a2.x - pos2.x, a2.y - pos2.y)).toBeGreaterThan(0);
  });

  it('multiple simultaneous breaches at base HP 4 clamp to 0 and defeat exactly once', () => {
    const game = prepGame(531, 100);
    beginSandbox(game);
    game.state.base.hp = 4;
    const cells = BREACH_CELLS.slice(0, 3);
    cells.forEach((c, i) => {
      game.state.enemies.push(
        makeEnemy('walker', { id: 9600 + i, x: c.x + 0.5, y: c.y + 0.5, speed: 0, hp: 1000, maxHp: 1000 }),
      );
    });
    game.drainEvents();
    game.update(DT);
    const ev = game.drainEvents();
    const breaches = eventsOfType(ev, 'enemyBreached');
    expect(breaches).toHaveLength(3);
    expect(breaches.every((e) => e.damage === 4 && e.coreHp === 0)).toBe(true);
    expect(eventsOfType(ev, 'defeat')).toHaveLength(1);
    expect(game.state.base.hp).toBe(0);
    expect(game.state.phase).toBe('defeat');
    expect(game.state.enemies).toEqual([]);
    expect(game.state.stats.enemiesBreached).toBe(3);
    expect(game.state.waveRuntime).toBeNull();
  });

  it('ability cooldown 0 boundary works and invalid dt values are safe', () => {
    const game = prepGame(541, 500);
    beginSandbox(game);
    // cooldown exactly 0 boundary and tick-to-zero boundary
    expect(game.useAbility('flare', { x: 5, y: 5 })).toEqual({ ok: true });
    expect(game.state.abilities.cooldown.flare).toBe(ABILITY_DEFS.flare.cooldown);
    game.state.abilities.cooldown.flare = 0;
    expect(game.useAbility('flare', { x: 5, y: 5 })).toEqual({ ok: true });
    game.state.abilities.cooldown.flare = 1 / 120;
    expect(game.useAbility('flare', { x: 5, y: 5 })).toMatchObject({ ok: false, reason: 'cooldown' });
    game.drainEvents();
    game.update(DT);
    expect(game.state.abilities.cooldown.flare).toBe(0);
    expect(game.useAbility('flare', { x: 5, y: 5 })).toEqual({ ok: true });
    expect(game.state.abilities.overdriveTimer).toBe(0);

    // invalid dt values are no-ops
    const time = game.state.totalTime;
    const wrTime = game.state.waveRuntime!.elapsed;
    game.update(0);
    game.update(-1);
    game.update(Number.NaN);
    game.update(Number.POSITIVE_INFINITY);
    game.update(Number.NEGATIVE_INFINITY);
    expect(game.state.totalTime).toBe(time);
    expect(game.state.waveRuntime!.elapsed).toBe(wrTime);
  });

  it('0-limb / duplicate-path sanity: placing on occupied pad or non-road cell never overlaps', () => {
    const game = prepGame(551, 5000);
    const pad = TOWER_PADS[0].cell;
    expect(game.buildTower(pad, 'pistol')).toEqual({ ok: true, cost: 60 });
    expect(game.buildTower(pad, 'pistol')).toMatchObject({ ok: false, reason: 'occupied' });
    expect(game.placeBarricade(pad)).toMatchObject({ ok: false, reason: 'invalid_cell' });
    const road = game.getValidCells('barricade')[0];
    expect(game.placeBarricade(road)).toEqual({ ok: true, cost: 20 });
    expect(game.placeBarricade(road)).toMatchObject({ ok: false, reason: 'occupied' });
    expect(game.buildTower(road, 'pistol')).toMatchObject({ ok: false, reason: 'invalid_cell' });
    expect(getTileKind(road.x, road.y)).toBe('road');
    expect(game.state.barricades).toHaveLength(1);
    expect(game.state.towers).toHaveLength(1);
  });
});

describe('R1 findings regression', () => {
  it('R1-02: update(dt) beyond the split threshold matches fixed 1/60 steps until the wave ends', () => {
    const makeWave1 = () => {
      const g = Game.newGame(601);
      g.state.scrap = 1000;
      buildTowerTo(g, 8, 'pistol', 1);
      g.drainEvents();
      g.startWave();
      g.drainEvents();
      return g;
    };
    const small = makeWave1();
    let steps = 0;
    while (small.state.phase === 'combat' && steps < 60 * 120) {
      small.update(1 / 60);
      small.drainEvents();
      steps += 1;
    }
    expect(small.state.phase).toBe('prep');

    for (const dt of [3333.34, 1_000_000, 1e7, 1e12, Number.MAX_VALUE]) {
      const huge = makeWave1();
      huge.update(dt);
      huge.drainEvents();
      expect(huge.state.phase, `dt=${dt} phase`).toBe(small.state.phase);
      expect(huge.state, `dt=${dt} full state parity`).toEqual(small.state);
    }

    // ordinary dt still splits evenly into <=1/60 substeps and matches fixed stepping
    const one = makeWave1();
    one.update(1);
    one.drainEvents();
    const fixed = makeWave1();
    for (let i = 0; i < 60; i += 1) {
      fixed.update(1 / 60);
      fixed.drainEvents();
    }
    expect(one.state).toEqual(fixed.state);
  });
});
