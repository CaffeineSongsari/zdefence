import { describe, expect, it } from 'vitest';
import { Game } from '../../src/game/game';
import {
  BARRICADE_TIERS,
  DEFENDER_BASE_INTERVAL,
  DEFENDER_BASE_DAMAGE,
  GRID_H,
  GRID_W,
  START_CORE_HP,
  START_SCRAP,
  getBarricadeMaxHp,
  getDefenderCount,
  getTowerLevelDef,
  getWaveClearReward,
} from '../../src/game/config';
import * as config from '../../src/game/config';
import {
  TILE_MAP,
  TOWER_PADS,
  getTileKind,
  isBarricadeBuildableCell,
  isInsideGrid,
} from '../../src/game/map';
import { getBarricadeRepairCost } from '../../src/game/economy';
import { isValidRunSave } from '../../src/game/save';
import type { CellCoord, GameEvent, GameState } from '../../src/game/types';

function findCell(pred: (x: number, y: number) => boolean): CellCoord {
  for (let y = 0; y < GRID_H; y += 1) {
    for (let x = 0; x < GRID_W; x += 1) {
      if (pred(x, y)) return { x, y };
    }
  }
  throw new Error('cell not found');
}

function simCollect(game: Game, maxSeconds: number, dt: number, stop?: (g: Game) => boolean): GameEvent[] {
  const all: GameEvent[] = [];
  const steps = Math.ceil(maxSeconds / dt);
  for (let i = 0; i < steps; i += 1) {
    game.update(dt);
    all.push(...game.drainEvents());
    if (stop && stop(game)) break;
  }
  return all;
}

describe('Game — initial state and save', () => {
  it('creates a fresh prep game with spec starting values', () => {
    const game = Game.newGame(123);
    const s = game.state;
    expect(s.phase).toBe('prep');
    expect(s.wave).toBe(1);
    expect(s.endless).toBe(false);
    expect(s.scrap).toBe(START_SCRAP);
    expect(s.base.hp).toBe(START_CORE_HP);
    expect(s.base.maxHp).toBe(START_CORE_HP);
    expect(s.base.levels).toEqual({ fortify: 0, armory: 0, survivors: 0 });
    expect(s.barricades).toEqual([]);
    expect(s.towers).toEqual([]);
    expect(s.seed).toBe(123);
    expect(getDefenderCount(s.base.levels)).toBe(2);
    expect(game.drainEvents()).toEqual([]);
  });

  it('toSave returns valid v1 save only in prep and is a deep copy', () => {
    const game = Game.newGame(7);
    const valid = game.getValidCells('barricade')[0];
    expect(game.placeBarricade(valid).ok).toBe(true);
    const save = game.toSave();
    expect(save).not.toBeNull();
    expect(isValidRunSave(save)).toBe(true);
    expect(save!.version).toBe(1);
    expect(save!.barricades).toHaveLength(1);
    save!.barricades[0].hp = 1;
    expect(game.state.barricades[0].hp).toBeGreaterThan(1);

    game.startWave();
    expect(game.toSave()).toBeNull();
  });

  it('drainEvents returns a copy and clears the queue', () => {
    const game = Game.newGame(1);
    const cell = game.getValidCells('barricade')[0];
    game.placeBarricade(cell);
    const first = game.drainEvents();
    expect(first.length).toBe(1);
    expect(first[0].type).toBe('barricadeBuilt');
    expect(game.drainEvents()).toEqual([]);
    first.push({ type: 'waveStart', wave: 99, total: 0, isBoss: false, name: 'x' });
    expect(game.drainEvents()).toEqual([]);
  });

  it('round-trips prep state through RunSaveV1 and restores it', () => {
    const game = Game.newGame(42);
    const cells = game.getValidCells('barricade');
    game.placeBarricade(cells[0]);
    game.placeBarricade(cells[1]);
    game.upgradeBarricade(game.state.barricades[0].id);
    const pad = TOWER_PADS[0].cell;
    game.buildTower(pad, 'pistol');
    game.upgradeBase('fortify');
    game.upgradeBase('armory');
    const save = game.toSave()!;
    expect(isValidRunSave(save)).toBe(true);

    const restored = Game.fromSave(save);
    expect(restored.state.phase).toBe('prep');
    expect(restored.state.scrap).toBe(game.state.scrap);
    expect(restored.state.wave).toBe(game.state.wave);
    expect(restored.state.base).toEqual(game.state.base);
    expect(restored.state.barricades).toEqual(game.state.barricades);
    expect(restored.state.towers).toEqual(game.state.towers);
    expect(restored.state.stats).toEqual(game.state.stats);
    expect(restored.state.nextId).toBe(game.state.nextId);
    // detached copies
    restored.state.barricades[0].hp -= 5;
    expect(game.state.barricades[0].hp).not.toBe(restored.state.barricades[0].hp);
  });

  it('falls back to a fresh game for an invalid save', () => {
    const bad = { version: 1, wave: 'nope' } as unknown as Parameters<typeof Game.fromSave>[0];
    const game = Game.fromSave(bad);
    expect(game.state.phase).toBe('prep');
    expect(game.state.wave).toBe(1);
    expect(game.state.scrap).toBe(START_SCRAP);
  });
});

describe('Game — barricades economy', () => {
  it('builds, upgrades (full repair, max hp refresh), sells with floor(totals*0.5) refund', () => {
    const game = Game.newGame(3);
    const cell = game.getValidCells('barricade')[0];
    const built = game.placeBarricade(cell);
    expect(built).toEqual({ ok: true, cost: 20 });
    expect(game.state.scrap).toBe(200);
    expect(game.getBarricadeAt(cell)).toBeDefined();
    const b = game.state.barricades[0];
    expect(b.tier).toBe(1);
    expect(b.maxHp).toBe(110);
    expect(b.hp).toBe(110);
    expect(b.totalInvested).toBe(20);

    // occupied
    const dup = game.placeBarricade(cell);
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.reason).toBe('occupied');

    // damage, then upgrade -> full repair & new max hp
    game.state.scrap = 1000;
    b.hp = 10;
    const up2 = game.upgradeBarricade(b.id);
    expect(up2).toEqual({ ok: true, cost: 35 });
    expect(b.tier).toBe(2);
    expect(b.maxHp).toBe(240);
    expect(b.hp).toBe(240);
    expect(b.totalInvested).toBe(55);

    expect(game.upgradeBarricade(b.id)).toEqual({ ok: true, cost: 70 });
    expect(b.maxHp).toBe(480);
    expect(b.totalInvested).toBe(125);
    expect(game.upgradeBarricade(b.id)).toEqual({ ok: true, cost: 130 });
    expect(b.tier).toBe(4);
    expect(b.maxHp).toBe(900);
    expect(b.totalInvested).toBe(255);

    const maxed = game.upgradeBarricade(b.id);
    expect(maxed.ok).toBe(false);
    if (!maxed.ok) expect(maxed.reason).toBe('max_level');
  });

  it('rejects upgrades when scrap is insufficient and refunds half of total invested on sell', () => {
    const game = Game.newGame(4);
    const cell = game.getValidCells('barricade')[0];
    game.placeBarricade(cell);
    const b = game.state.barricades[0];
    b.hp = 50;
    game.upgradeBarricade(b.id); // 200 - 35 = 165
    expect(game.state.scrap).toBe(165);
    // tier 3 costs 70 -> 95 left; tier 4 costs 130 -> insufficient
    expect(game.upgradeBarricade(b.id)).toEqual({ ok: true, cost: 70 });
    expect(game.state.scrap).toBe(95);
    const poor = game.upgradeBarricade(b.id);
    expect(poor.ok).toBe(false);
    if (!poor.ok) expect(poor.reason).toBe('insufficient_scrap');

    const sold = game.sellBarricade(b.id);
    expect(sold).toEqual({ ok: true, refund: Math.floor(125 * 0.5) });
    expect(game.state.scrap).toBe(95 + 62);
    expect(game.state.barricades).toEqual([]);
    const missing = game.sellBarricade(999);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.reason).toBe('not_found');
  });

  it('repairs all barricades for ceil(0.05 * total deficit), fails if nothing to repair', () => {
    const game = Game.newGame(5);
    const cells = game.getValidCells('barricade');
    game.placeBarricade(cells[0]);
    game.placeBarricade(cells[1]);
    expect(game.repairAllBarricades().ok).toBe(false);
    expect(game.getRepairCost()).toBe(0);

    const [a, b] = game.state.barricades;
    a.hp = a.maxHp - 50; // deficit 50
    b.hp = b.maxHp - 1; // deficit 1
    // total deficit 51 * 0.05 = 2.55 -> ceil 3
    expect(game.getRepairCost()).toBe(3);
    expect(getBarricadeRepairCost(game.state.barricades)).toBe(3);
    const before = game.state.scrap;
    const res = game.repairAllBarricades();
    expect(res).toEqual({ ok: true, cost: 3 });
    expect(game.state.scrap).toBe(before - 3);
    expect(a.hp).toBe(a.maxHp);
    expect(b.hp).toBe(b.maxHp);
    const ev = game.drainEvents().filter((e) => e.type === 'repairAll');
    expect(ev).toEqual([{ type: 'repairAll', cost: 3, repaired: 2 }]);
  });

  it('rejects invalid placement cells and non-prep actions', () => {
    const game = Game.newGame(6);
    const blocked = findCell((x, y) => getTileKind(x, y) !== 'road');
    const bad = game.placeBarricade(blocked);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.reason).toBe('invalid_cell');
    const outside = game.placeBarricade({ x: -1, y: 0 });
    expect(outside.ok).toBe(false);

    game.startWave();
    const inCombat = game.placeBarricade(game.getValidCells('barricade')[0]);
    expect(inCombat.ok).toBe(false);
    if (!inCombat.ok) expect(inCombat.reason).toBe('not_prep');
    expect(game.startWave().ok).toBe(false);
  });
});

describe('Game — base upgrades', () => {
  it('fortify raises core max + current hp by the delta and refreshes barricade max/current hp', () => {
    const game = Game.newGame(11);
    const cell = game.getValidCells('barricade')[0];
    game.placeBarricade(cell);
    const b = game.state.barricades[0];
    b.hp = 60;
    game.state.base.hp = 80;
    const scrapBefore = game.state.scrap;
    const res = game.upgradeBase('fortify');
    expect(res).toEqual({ ok: true, cost: 80 });
    expect(game.state.scrap).toBe(scrapBefore - 80);
    expect(game.state.base.maxHp).toBe(120);
    expect(game.state.base.hp).toBe(100);
    expect(b.maxHp).toBe(getBarricadeMaxHp(1, 1));
    expect(b.maxHp).toBe(127);
    expect(b.hp).toBe(Math.min(b.maxHp, 60 + (b.maxHp - 110)));

    game.state.scrap = 1000;
    expect(game.upgradeBase('fortify')).toEqual({ ok: true, cost: 160 });
    expect(game.state.base.maxHp).toBe(140);
    expect(game.upgradeBase('fortify')).toEqual({ ok: true, cost: 260 });
    expect(game.state.base.maxHp).toBe(160);
    const maxed = game.upgradeBase('fortify');
    expect(maxed.ok).toBe(false);
    if (!maxed.ok) expect(maxed.reason).toBe('max_level');
  });

  it('armory unlocks towers at build time and keeps existing towers', () => {
    const game = Game.newGame(12);
    const pad0 = TOWER_PADS[0].cell;
    const pad1 = TOWER_PADS[1].cell;
    const locked = game.buildTower(pad0, 'mg');
    expect(locked.ok).toBe(false);
    if (!locked.ok) expect(locked.reason).toBe('locked');
    expect(game.getValidCells('mg')).toEqual([]);
    expect(game.getValidCells('pistol').length).toBe(TOWER_PADS.length);

    game.state.scrap = 2000;
    expect(game.upgradeBase('armory')).toEqual({ ok: true, cost: 90 });
    expect(game.getValidCells('mg').length).toBe(TOWER_PADS.length);
    expect(game.getValidCells('grenade')).toEqual([]);
    const mgBuilt = game.buildTower(pad0, 'mg');
    expect(mgBuilt).toEqual({ ok: true, cost: 140 });
    expect(game.getTowerAt(pad0)?.type).toBe('mg');

    expect(game.buildTower(pad1, 'grenade').ok).toBe(false);
    expect(game.upgradeBase('armory')).toEqual({ ok: true, cost: 180 });
    expect(game.buildTower(pad1, 'grenade')).toEqual({ ok: true, cost: 260 });
    expect(game.upgradeBase('armory')).toEqual({ ok: true, cost: 300 });
    expect(game.state.base.levels.armory).toBe(3);
    // existing towers remain
    expect(game.state.towers).toHaveLength(2);
    // same tower type pads exclude occupied
    expect(game.getValidCells('mg').some((c) => c.x === pad0.x && c.y === pad0.y)).toBe(false);
  });

  it('survivors increases defender count up to 5', () => {
    const game = Game.newGame(13);
    game.state.scrap = 2000;
    expect(getDefenderCount(game.state.base.levels)).toBe(2);
    expect(game.upgradeBase('survivors')).toEqual({ ok: true, cost: 70 });
    expect(getDefenderCount(game.state.base.levels)).toBe(3);
    expect(game.upgradeBase('survivors')).toEqual({ ok: true, cost: 140 });
    expect(getDefenderCount(game.state.base.levels)).toBe(4);
    expect(game.upgradeBase('survivors')).toEqual({ ok: true, cost: 240 });
    expect(getDefenderCount(game.state.base.levels)).toBe(5);
    expect(game.upgradeBase('survivors').ok).toBe(false);
  });
});

describe('Game — towers build/upgrade/sell', () => {
  it('builds only on pads, upgrades up to Lv4, refunds floor(0.5*invested)', () => {
    const game = Game.newGame(21);
    game.state.scrap = 5000;
    const road = game.getValidCells('barricade')[0];
    const notPad = game.buildTower(road, 'pistol');
    expect(notPad.ok).toBe(false);
    if (!notPad.ok) expect(notPad.reason).toBe('invalid_cell');

    const pad = TOWER_PADS[0].cell;
    expect(game.buildTower(pad, 'pistol')).toEqual({ ok: true, cost: 60 });
    const t = game.getTowerAt(pad)!;
    expect(t.level).toBe(1);
    expect(game.getTowerAt(pad)).toBeDefined();
    expect(game.buildTower(pad, 'pistol').ok).toBe(false);

    expect(game.upgradeTower(t.id)).toEqual({ ok: true, cost: 50 });
    expect(t.level).toBe(2);
    expect(game.upgradeTower(t.id)).toEqual({ ok: true, cost: 100 });
    expect(game.upgradeTower(t.id)).toEqual({ ok: true, cost: 180 });
    expect(t.level).toBe(4);
    expect(t.totalInvested).toBe(390);
    const maxed = game.upgradeTower(t.id);
    expect(maxed.ok).toBe(false);
    if (!maxed.ok) expect(maxed.reason).toBe('max_level');

    const before = game.state.scrap;
    const sold = game.sellTower(t.id);
    expect(sold).toEqual({ ok: true, refund: Math.floor(390 * 0.5) });
    expect(game.state.scrap).toBe(before + 195);
    expect(game.getTowerAt(pad)).toBeUndefined();
  });
});

describe('Game — path preview & valid cells', () => {
  it('path preview reflects a virtual barricade identically to actually building it', () => {
    const game = Game.newGame(31);
    const basePreview = game.getPathPreview();
    expect(basePreview.routes.length).toBeGreaterThanOrEqual(1);
    expect(basePreview.routes.length).toBeLessThanOrEqual(3);
    expect(basePreview.routeLength).toBeGreaterThan(0);
    for (const route of basePreview.routes) {
      expect(route.length).toBeGreaterThan(0);
    }

    // pick a buildable cell on the primary route
    const candidate = basePreview.routes[0]
      .map((p) => ({ x: Math.floor(p.x), y: Math.floor(p.y) }))
      .find((c) => isInsideGrid(c.x, c.y) && isBarricadeBuildableCell(c.x, c.y) && !game.getBarricadeAt(c));
    expect(candidate).toBeDefined();
    const virtualPreview = game.getPathPreview(candidate);
    expect(game.placeBarricade(candidate!).ok).toBe(true);
    const realPreview = game.getPathPreview();
    expect(realPreview.routes).toEqual(virtualPreview.routes);
    expect(realPreview.breachCells).toEqual(virtualPreview.breachCells);
    expect(realPreview.routeLength).toBe(virtualPreview.routeLength);
  });

  it('getValidCells lists empty buildable road cells and excludes occupied ones', () => {
    const game = Game.newGame(32);
    const valid = game.getValidCells('barricade');
    expect(valid.length).toBeGreaterThanOrEqual(20);
    for (const c of valid) {
      expect(isBarricadeBuildableCell(c.x, c.y)).toBe(true);
      expect(getTileKind(c.x, c.y)).toBe('road');
    }
    const first = valid[0];
    game.placeBarricade(first);
    const after = game.getValidCells('barricade');
    expect(after.some((c) => c.x === first.x && c.y === first.y)).toBe(false);
    expect(after.length).toBe(valid.length - 1);
  });
});

describe('Game — waves, abilities, victory/defeat', () => {
  it('startWave initializes runtime, resets cooldowns, and emits waveStart', () => {
    const game = Game.newGame(41);
    expect(game.drainEvents()).toEqual([]);
    const res = game.startWave();
    expect(res.ok).toBe(true);
    expect(game.state.phase).toBe('combat');
    expect(game.state.wave).toBe(1);
    expect(game.state.waveRuntime).not.toBeNull();
    expect(game.state.waveRuntime!.wave).toBe(1);
    expect(game.state.abilities.cooldown).toEqual({ flare: 0, overdrive: 0 });
    const events = game.drainEvents();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'waveStart', wave: 1 });
    expect(game.getUpcomingWave().wave).toBe(1);
  });

  it('ability cooldowns: only in combat, tick during combat, reset at wave start', () => {
    const game = Game.newGame(42);
    const pre = game.useAbility('overdrive');
    expect(pre.ok).toBe(false);
    if (!pre.ok) expect(pre.reason).toBe('not_combat');
    game.startWave();
    game.drainEvents();

    const noTarget = game.useAbility('flare');
    expect(noTarget.ok).toBe(false);
    if (!noTarget.ok) expect(noTarget.reason).toBe('invalid_target');

    const od = game.useAbility('overdrive');
    expect(od.ok).toBe(true);
    expect(game.state.abilities.overdriveTimer).toBe(6);
    expect(game.state.abilities.cooldown.overdrive).toBe(45);
    const odEvents = game.drainEvents();
    expect(odEvents).toEqual([{ type: 'abilityOverdrive', duration: 6 }]);
    const cd = game.useAbility('overdrive');
    expect(cd.ok).toBe(false);
    if (!cd.ok) expect(cd.reason).toBe('cooldown');

    const target = { x: 7, y: 5 };
    const flare = game.useAbility('flare', target);
    expect(flare.ok).toBe(true);
    expect(game.state.abilities.cooldown.flare).toBe(35);
    const flareEvents = game.drainEvents();
    expect(flareEvents).toHaveLength(1);
    expect(flareEvents[0]).toMatchObject({ type: 'abilityFlare', x: 7, y: 5, radius: 2.3, stunDuration: 2.5 });

    game.update(1);
    expect(game.state.abilities.cooldown.flare).toBeCloseTo(34, 5);
    expect(game.state.abilities.cooldown.overdrive).toBeCloseTo(44, 5);
    expect(game.state.abilities.overdriveTimer).toBeCloseTo(5, 5);
    expect(game.state.totalTime).toBeCloseTo(1, 5);
  });

  it('flares stun non-bosses for 2.5s and bosses for 1s only when the new timer is longer', () => {
    const game = Game.newGame(43);
    game.startWave();
    // set up deterministic enemy dummies inside the state (combat owns them normally)
    const mk = (id: number, type: 'walker' | 'colossus', x: number, y: number, stunTimer = 0) => ({
      id,
      type,
      variant: 'normal' as const,
      x,
      y,
      hp: 100,
      maxHp: 100,
      speed: 1,
      radius: 0.25,
      moveState: 'moving' as const,
      attackBarricadeId: null,
      attackTimer: 0,
      stunTimer,
      slowTimer: 0,
      slowFactor: 0,
      hasteTimer: 0,
      hasteFactor: 0,
      enraged: false,
      bossPhase: 1 as const,
      limbs: { leftArm: true, rightArm: true, leftLeg: true, rightLeg: true },
      limbIntegrity: { leftArm: 1, rightArm: 1, leftLeg: 1, rightLeg: 1 },
      hitFlash: 0,
      burning: false,
    });
    game.state.enemies.push(mk(1, 'walker', 5, 5, 2.4));
    game.state.enemies.push(mk(2, 'walker', 5.2, 5.1), mk(3, 'colossus', 5.1, 5.2), mk(4, 'walker', 12, 2));
    game.drainEvents();
    expect(game.useAbility('flare', { x: 5, y: 5 }).ok).toBe(true);
    expect(game.state.enemies[0].stunTimer).toBe(2.5); // longer → refreshed
    expect(game.state.enemies[0].moveState).toBe('stunned');
    expect(game.state.enemies[1].stunTimer).toBe(2.5);
    expect(game.state.enemies[2].stunTimer).toBe(1); // boss
    expect(game.state.enemies[3].stunTimer).toBe(0); // out of radius
    // cooldown blocks reuse
    expect(game.useAbility('flare', { x: 5, y: 5 }).ok).toBe(false);
  });

  it('clears a wave: reward, 20% barricade auto-heal, next wave prep', () => {
    const game = Game.newGame(44);
    const cell = game.getValidCells('barricade')[0];
    game.placeBarricade(cell);
    const b = game.state.barricades[0];
    b.hp = 50;
    game.drainEvents();
    game.startWave();
    game.drainEvents();
    // empty the wave so the clear condition triggers immediately
    game.state.waveRuntime!.entries = [];
    game.state.waveRuntime!.total = 0;
    const scrapBefore = game.state.scrap;
    game.update(1 / 60);
    expect(game.state.phase).toBe('prep');
    expect(game.state.wave).toBe(2);
    expect(game.state.waveRuntime).toBeNull();
    expect(game.state.scrap).toBe(scrapBefore + getWaveClearReward(1));
    expect(b.hp).toBe(Math.min(b.maxHp, 50 + Math.ceil(b.maxHp * 0.2)));
    const events = game.drainEvents();
    expect(events.map((e) => e.type)).toEqual(['waveClear']);
    expect(events[0]).toEqual({ type: 'waveClear', wave: 1, reward: 50, nextWave: 2 });
  });

  it('defeats when the base reaches 0 hp via real enemy breach', () => {
    const game = Game.newGame(45);
    game.startWave();
    game.state.base.hp = 5;
    game.drainEvents();
    const events = simCollect(game, 90, 0.25, (g) => g.state.phase === 'defeat');
    expect(game.state.phase).toBe('defeat');
    expect(game.state.base.hp).toBe(0);
    expect(game.state.wave).toBe(1);
    expect(game.state.waveRuntime).toBeNull();
    expect(game.toSave()).toBeNull();
    expect(events.some((e) => e.type === 'enemyBreached')).toBe(true);
    expect(events.some((e) => e.type === 'defeat')).toBe(true);
    const defeat = events.find((e) => e.type === 'defeat');
    expect(defeat).toMatchObject({ type: 'defeat', wave: 1 });
  });

  it('wave 12 clear enters victory; continueEndless moves to wave 13 prep and saves', () => {
    const game = Game.newGame(46);
    game.state.wave = 12;
    expect(game.continueEndless().ok).toBe(false);
    game.startWave();
    game.drainEvents();
    const preview = game.getUpcomingWave();
    expect(preview.wave).toBe(12);
    expect(preview.isBoss).toBe(true);
    game.state.waveRuntime!.entries = [];
    game.state.waveRuntime!.total = 0;
    game.update(1 / 60);
    expect(game.state.phase).toBe('victory');
    expect(game.state.wave).toBe(12);
    expect(game.toSave()).toBeNull();
    const events = game.drainEvents();
    expect(events.map((e) => e.type)).toEqual(['waveClear', 'victory']);
    expect(events[0]).toEqual({ type: 'waveClear', wave: 12, reward: 160, nextWave: null });
    expect(events[1]).toEqual({ type: 'victory', wave: 12 });

    const cont = game.continueEndless();
    expect(cont.ok).toBe(true);
    expect(game.state.phase).toBe('prep');
    expect(game.state.endless).toBe(true);
    expect(game.state.wave).toBe(13);
    expect(game.getUpcomingWave().wave).toBe(13);
    expect(game.toSave()).not.toBeNull();
    expect(game.startWave().ok).toBe(true);
    expect(game.state.endless).toBe(true);

    game.state.waveRuntime!.entries = [];
    game.state.waveRuntime!.total = 0;
    game.update(1 / 60);
    expect(game.state.phase).toBe('prep');
    expect(game.state.wave).toBe(14);
    expect(game.state.endless).toBe(true);
  });

  it('wave clear reward formula matches config for all waves', () => {
    expect(getWaveClearReward(1)).toBe(50);
    expect(getWaveClearReward(12)).toBe(160);
  });

  it('config exports and map constants stay coherent', () => {
    expect(TILE_MAP).toHaveLength(GRID_H);
    for (const row of TILE_MAP) expect(row).toHaveLength(GRID_W);
    expect(TOWER_PADS).toHaveLength(10);
    expect(BARRICADE_TIERS[4].maxHp).toBe(900);
    expect(config.TOWERS.pistol.levels.map((l) => l.name)).toEqual([
      '권총감시탑',
      '개량 권총감시탑',
      '정밀 권총감시탑',
      '처형자 감시탑',
    ]);
    expect(getTowerLevelDef('grenade', 4).chainFraction).toBe(0.5);
    expect(DEFENDER_BASE_DAMAGE).toBe(9);
    expect(DEFENDER_BASE_INTERVAL).toBe(0.6);
  });
});

describe('Game — semantic save validation & defensive invariants (R1 feedback)', () => {
  function richPrep(seed: number): Game {
    const g = Game.newGame(seed);
    g.state.scrap = 1000;
    const cell = g.getValidCells('barricade')[0];
    expect(g.placeBarricade(cell).ok).toBe(true);
    expect(g.upgradeBarricade(g.state.barricades[0].id).ok).toBe(true);
    expect(g.buildTower(TOWER_PADS[0].cell, 'pistol').ok).toBe(true);
    expect(g.upgradeBase('fortify').ok).toBe(true);
    return g;
  }

  it('isValidRunSave rejects maxHp/placement/HP violations and Game.fromSave falls back to a fresh run', () => {
    const game = richPrep(77);
    const save = game.toSave()!;
    expect(isValidRunSave(save)).toBe(true);
    expect(save.base.maxHp).toBe(120);
    expect(save.barricades[0].maxHp).toBe(276);

    const mutations: Array<[string, (s: any) => void]> = [
      ['base maxHp contradicts fortify level', (s) => { s.base.maxHp = 200; }],
      ['base hp 0', (s) => { s.base.hp = 0; }],
      ['barricade maxHp contradicts tier×fortify', (s) => { s.barricades[0].maxHp = 240; }],
      ['barricade hp 0', (s) => { s.barricades[0].hp = 0; }],
      ['barricade on protected cell', (s) => { s.barricades[0].cell = { x: 11, y: 8 }; s.barricades[0].x = 11.5; s.barricades[0].y = 8.5; }],
      ['barricade coords off cell center', (s) => { s.barricades[0].x = 0.5; }],
      ['tower padIndex contradicts cell', (s) => { s.towers[0].padIndex = 1; }],
      ['tower cell on base tile', (s) => { s.towers[0].cell = { x: 12, y: 8 }; s.towers[0].x = 12.5; s.towers[0].y = 8.5; }],
      ['tower coords off pad center', (s) => { s.towers[0].x = 99; }],
    ];

    for (const [label, mutate] of mutations) {
      const tampered = JSON.parse(JSON.stringify(save)) as typeof save;
      mutate(tampered);
      expect(isValidRunSave(tampered), label).toBe(false);
      const fallback = Game.fromSave(tampered);
      expect(fallback.state.phase, `${label}: fresh fallback phase`).toBe('prep');
      expect(fallback.state.wave, `${label}: fresh fallback wave`).toBe(1);
      expect(fallback.state.scrap, `${label}: fresh fallback scrap`).toBe(START_SCRAP);
      expect(fallback.state.base.hp, `${label}: fresh fallback core`).toBe(START_CORE_HP);
      expect(fallback.state.base.maxHp, `${label}: fresh fallback core max`).toBe(START_CORE_HP);
      expect(fallback.state.barricades, label).toEqual([]);
      expect(fallback.state.towers, label).toEqual([]);
    }
  });

  it('restores a valid fortified save and fortify upgrades never reduce current HP', () => {
    const game = richPrep(78);
    const b = game.state.barricades[0];
    expect(b.maxHp).toBe(276);
    game.state.base.hp = 50;
    b.hp = 20;
    const save = game.toSave()!;
    const restored = Game.fromSave(save);
    const rb = restored.state.barricades[0];
    expect(restored.state.base.hp).toBe(50);
    expect(rb.hp).toBe(20);
    restored.state.scrap = 1000;
    expect(restored.upgradeBase('fortify')).toEqual({ ok: true, cost: 160 });
    expect(restored.state.base.maxHp).toBe(140);
    expect(restored.state.base.hp).toBe(70);
    expect(rb.maxHp).toBe(312);
    expect(rb.hp).toBe(Math.min(312, 20 + (312 - 276)));
    expect(rb.hp).toBeGreaterThanOrEqual(20);
  });

  it('screamer first scream lands ~6s after spawn even while approaching from outside the grid', () => {
    const game = Game.newGame(432);
    game.startWave();
    game.drainEvents();
    const rt = game.state.waveRuntime!;
    rt.entries = [
      { at: 0, type: 'screamer', variant: 'normal', hpMultiplier: 1000, speedMultiplier: 1, rewardMultiplier: 1 },
    ];
    rt.nextIndex = 0;
    rt.elapsed = 0;
    rt.total = 1;
    let firstScreamTime = -1;
    for (let i = 0; i < 60 * 9; i += 1) {
      game.update(1 / 60);
      const evs = game.drainEvents();
      if (firstScreamTime < 0 && evs.some((e) => e.type === 'scream')) {
        firstScreamTime = game.state.totalTime;
        break;
      }
    }
    expect(firstScreamTime).toBeGreaterThan(5.9);
    expect(firstScreamTime).toBeLessThanOrEqual(6 + 0.05);
  });
});
