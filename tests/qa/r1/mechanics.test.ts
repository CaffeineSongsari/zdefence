import { describe, expect, it } from 'vitest';
import { Game } from '../../../src/game/game';
import {
  ABILITY_DEFS,
  ABILITY_ORDER,
  BASE_CENTER,
  BASE_TRACKS,
  BASE_UPGRADES,
  BARRICADE_REPAIR_COST_PER_HP,
  BARRICADE_TIERS,
  BARRICADE_TIER_ORDER,
  CAMPAIGN_WAVES,
  DEFENDER_ANCHORS,
  DEFENDER_BASE_DAMAGE,
  DEFENDER_BASE_INTERVAL,
  DEFENDER_RANGE,
  ENEMIES,
  ENEMY_TYPES,
  ENRAGED_HP_RATIO,
  ENRAGED_SPEED_BONUS,
  FORTIFY_BARRICADE_MULT,
  FORTIFY_CORE_BONUS,
  SELL_REFUND_RATE,
  START_CORE_HP,
  START_SCRAP,
  STARTING_DEFENDERS,
  TOWERS,
  TOWER_TYPES,
  getBarricadeMaxHp,
  getCoreMaxHp,
  getDefenderCount,
  getDefenderDamageMult,
  getTowerDamageMult,
  getTowerLevelDef,
  getWaveClearReward,
} from '../../../src/game/config';
import {
  BOSS_PHASE_SPEED_FACTORS,
  CHAIN_RADIUS,
  GRENADE_FLIGHT_TIME,
  HEAT_ZONE_TICK_INTERVAL,
  MG_RAMP_PER_SHOT,
  STUN_ARM_MULT,
  damageEnemy,
  explodeAt,
  getLimbAttackFactor,
  getLimbSpeedFactor,
} from '../../../src/game/combat';
import {
  getBarricadeBuildCost,
  getBarricadeRepairCost,
  getBarricadeSellRefund,
  getBarricadeUpgradeCost,
  getBaseUpgradeCost,
  getCoreMaxHpAt,
  getTowerBuildCost,
  getTowerSellRefund,
  getTowerUpgradeCost,
  isTowerUnlocked,
  isValidTrack,
} from '../../../src/game/economy';
import {
  BASE_CELLS,
  BREACH_CELLS,
  MAP_ENTRANCES,
  TILE_MAP,
  TOWER_PADS,
  getTileKind,
  isBarricadeBuildableCell,
  isBreachCell,
  isInsideGrid,
} from '../../../src/game/map';
import {
  computeFlowField,
  getEnemyFlowProfile,
  nextCell,
} from '../../../src/game/pathfinding';
import { isValidRunSave } from '../../../src/game/save';
import {
  CAMPAIGN_BOSS_WAVES,
  ENDLESS_BOSS_PERIOD,
  ENDLESS_BOSS_START,
  ENDLESS_START_WAVE,
  buildWave,
  getWavePreview,
  isBossWave,
} from '../../../src/game/waves';
import { ALL_LIMBS } from '../../../src/game/types';
import type { LimbSet, TowerLevel } from '../../../src/game/types';
import {
  FAR_PATH_CELL,
  SMASH_APPROACH_CELL,
  SMASH_BARRICADE_CELL,
  beginSandbox,
  buildTowerTo,
  cellCenter,
  eventsOfType,
  makeBarricade,
  makeCombatCtx,
  makeEnemy,
  makeWaveRuntime,
  placeAdjacent,
  prepGame,
  runSteps,
  upgradeBaseTo,
} from './helpers';

const DT = 1 / 60;

function median(values: number[]): number {
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

/* ------------------------------------------------------------------ */
/* Map, flow and preview                                               */
/* ------------------------------------------------------------------ */

describe('R1 map contract', () => {
  it('14x10 grid, 10 pads, 3 entrances, protected approach cells, 2x2 base', () => {
    expect(TILE_MAP).toHaveLength(10);
    for (const row of TILE_MAP) expect(row).toHaveLength(14);
    let roadCount = 0;
    for (let y = 0; y < 10; y += 1) {
      for (let x = 0; x < 14; x += 1) {
        const kind = getTileKind(x, y);
        expect(['road', 'protected', 'pad', 'base', 'blocked']).toContain(kind);
        if (kind === 'road') {
          roadCount += 1;
          expect(isBarricadeBuildableCell(x, y)).toBe(true);
        } else {
          expect(isBarricadeBuildableCell(x, y)).toBe(false);
        }
      }
    }
    expect(roadCount).toBeGreaterThanOrEqual(40);
    expect(TOWER_PADS).toHaveLength(10);
    TOWER_PADS.forEach((pad, index) => {
      expect(pad.index).toBe(index);
      expect(getTileKind(pad.cell.x, pad.cell.y)).toBe('pad');
      expect(pad.x).toBe(pad.cell.x + 0.5);
      expect(pad.y).toBe(pad.cell.y + 0.5);
    });
    expect(BASE_CELLS).toHaveLength(4);
    for (const b of BASE_CELLS) {
      expect(b.x).toBeGreaterThanOrEqual(12);
      expect(b.y).toBeGreaterThanOrEqual(8);
    }
    expect(MAP_ENTRANCES.length).toBeGreaterThanOrEqual(2);
    expect(MAP_ENTRANCES.length).toBeLessThanOrEqual(3);
    for (const entrance of MAP_ENTRANCES) {
      expect(isInsideGrid(entrance.spawn.x, entrance.spawn.y)).toBe(false);
      expect(getTileKind(entrance.entry.x, entrance.entry.y)).toBe('protected');
      const inward =
        entrance.entry.x === 0
          ? { x: entrance.entry.x + 1, y: entrance.entry.y }
          : { x: entrance.entry.x, y: entrance.entry.y + 1 };
      expect(getTileKind(inward.x, inward.y)).toBe('protected');
    }
    expect(BREACH_CELLS).toHaveLength(4);
    for (const c of BREACH_CELLS) {
      expect(getTileKind(c.x, c.y)).toBe('protected');
      expect(isBreachCell(c.x, c.y)).toBe(true);
      expect(isBarricadeBuildableCell(c.x, c.y)).toBe(false);
    }
    expect(getValidCellsCount(Game.newGame(1), 'barricade')).toBe(roadCount);
  });

  it('virtual barricade preview equals a real placement and fortify changes the preview', () => {
    const game = Game.newGame(21);
    const base = game.getPathPreview();
    expect(base.routes).toHaveLength(MAP_ENTRANCES.length);
    expect(base.breachCells).toEqual([]);
    expect(base.routeLength).toBe(base.routes[0].length);
    for (const route of base.routes) {
      expect(route.length).toBeGreaterThan(1);
      const last = route[route.length - 1];
      expect(isBreachCell(Math.floor(last.x), Math.floor(last.y))).toBe(true);
    }
    const cell = base.routes[0]
      .map((p) => ({ x: Math.floor(p.x), y: Math.floor(p.y) }))
      .find((c) => isBarricadeBuildableCell(c.x, c.y));
    expect(cell).toBeDefined();
    const virtual = game.getPathPreview(cell);
    expect(game.placeBarricade(cell!).ok).toBe(true);
    const real = game.getPathPreview();
    expect(real.routes).toEqual(virtual.routes);
    expect(real.breachCells).toEqual(virtual.breachCells);
    expect(real.routeLength).toBe(virtual.routeLength);

    // fortify Lv1 flips a tier-1 virtual barricade at (6,1) from smash to detour
    const g2 = prepGame(22, 500);
    const before = g2.getPathPreview({ x: 6, y: 1 });
    expect(before.breachCells).toContainEqual({ x: 6, y: 1 });
    expect(g2.upgradeBase('fortify').ok).toBe(true);
    const after = g2.getPathPreview({ x: 6, y: 1 });
    expect(after.breachCells).not.toContainEqual({ x: 6, y: 1 });
    expect(after.routes[0]).not.toEqual(before.routes[0]);
  });
});

function getValidCellsCount(game: Game, tool: 'barricade'): number {
  return game.getValidCells(tool).length;
}

describe('R1 flow field cost model', () => {
  it('weights break cost by enemy type (brute/boss cheap, runner expensive)', () => {
    expect(ENEMIES.colossus.barricadeBreakFactor).toBeLessThan(ENEMIES.walker.barricadeBreakFactor);
    expect(ENEMIES.brute.barricadeBreakFactor).toBeLessThan(ENEMIES.walker.barricadeBreakFactor);
    expect(ENEMIES.runner.barricadeBreakFactor).toBeGreaterThan(ENEMIES.walker.barricadeBreakFactor);
    for (const type of ENEMY_TYPES) {
      expect(getEnemyFlowProfile(type).breakFactor).toBe(ENEMIES[type].barricadeBreakFactor);
    }
  });

  it('adds expected break cost only when the route chooses to smash the barricade', () => {
    const entry = MAP_ENTRANCES.find((e) => e.entry.x === 0 && e.entry.y === 4)!.entry;
    const idx = entry.y * 14 + entry.x;
    const barricade = makeBarricade(1, { x: 2, y: 6 });
    const baseline = computeFlowField([], 0, getEnemyFlowProfile('walker'));
    const walker = computeFlowField([barricade], 0, getEnemyFlowProfile('walker'));
    const brute = computeFlowField([barricade], 0, getEnemyFlowProfile('brute'));
    const runner = computeFlowField([barricade], 0, getEnemyFlowProfile('runner'));

    const breakCost = (type: 'walker' | 'brute' | 'runner'): number => {
      const def = ENEMIES[type];
      return (barricade.hp / def.attackDamage) * def.attackInterval * def.speed * def.barricadeBreakFactor;
    };

    // Runner/screamer detour is +6 from the lower-left entrance; walkers also prefer +6.
    expect(baseline.dist[idx]).toBe(15);
    expect(runner.dist[idx]).toBeCloseTo(baseline.dist[idx] + 6, 9);
    expect(walker.dist[idx]).toBeCloseTo(baseline.dist[idx] + 6, 9);
    // Brute smash cost is much cheaper than +6, so it takes the barricade cell.
    expect(breakCost('brute')).toBeLessThan(6);
    expect(brute.dist[idx]).toBeCloseTo(baseline.dist[idx] + breakCost('brute'), 9);
    expect(nextCell(brute, 2, 5)).toEqual({ x: 2, y: 6 });

    // A threat/cost that exceeds the detour makes the walker avoid (6,1) on the top lane.
    const topEntry = MAP_ENTRANCES.find((e) => e.entry.y === 0)!.entry;
    const topIdx = topEntry.y * 14 + topEntry.x;
    const t1 = makeBarricade(2, { x: 6, y: 1 }, 110);
    const smash = computeFlowField([t1], 0, getEnemyFlowProfile('walker'));
    expect(smash.dist[topIdx]).toBeCloseTo(14 + breakCost('walker'), 9);
    expect(nextCell(smash, 5, 1)).toEqual({ x: 6, y: 1 });
    const tough = makeBarricade(2, { x: 6, y: 1 }, 130);
    const detour = computeFlowField([tough], 0, getEnemyFlowProfile('walker'));
    expect(nextCell(detour, 5, 1)).toEqual({ x: 4, y: 1 });
    expect(detour.dist[topIdx]).toBeCloseTo(22, 9);
  });
});

/* ------------------------------------------------------------------ */
/* Economy: barricades, repairs, base upgrades                         */
/* ------------------------------------------------------------------ */

describe('R1 barricades and base economy', () => {
  it('tier names, costs, max HP and sell refunds match the spec tables', () => {
    expect(BARRICADE_TIER_ORDER).toEqual([1, 2, 3, 4]);
    const expected = {
      1: { name: '허름한 바리게이트', cost: 20, maxHp: 110 },
      2: { name: '보수된 바리게이트', cost: 35, maxHp: 240 },
      3: { name: '견고한 바리게이트', cost: 70, maxHp: 480 },
      4: { name: '완성된 바리게이트', cost: 130, maxHp: 900 },
    } as const;
    for (const tier of [1, 2, 3, 4] as const) {
      expect(BARRICADE_TIERS[tier].name).toBe(expected[tier].name);
      expect(BARRICADE_TIERS[tier].cost).toBe(expected[tier].cost);
      expect(BARRICADE_TIERS[tier].maxHp).toBe(expected[tier].maxHp);
      expect(getBarricadeMaxHp(tier, 0)).toBe(expected[tier].maxHp);
    }
    expect(getBarricadeBuildCost()).toBe(20);
    expect(getBarricadeUpgradeCost(1)).toBe(35);
    expect(getBarricadeUpgradeCost(2)).toBe(70);
    expect(getBarricadeUpgradeCost(3)).toBe(130);
    expect(getBarricadeUpgradeCost(4)).toBeNull();
    expect(BARRICADE_REPAIR_COST_PER_HP).toBeCloseTo(0.05, 12);
    expect(SELL_REFUND_RATE).toBe(0.5);
    expect(getBarricadeSellRefund(255)).toBe(127);
    expect(FORTIFY_BARRICADE_MULT).toEqual([1, 1.15, 1.3, 1.5]);
    expect(FORTIFY_CORE_BONUS).toEqual([0, 20, 40, 60]);
    expect(getCoreMaxHp({ fortify: 0, armory: 0, survivors: 0 })).toBe(100);
    expect(getCoreMaxHp({ fortify: 1, armory: 0, survivors: 0 })).toBe(120);
    expect(getCoreMaxHp({ fortify: 2, armory: 0, survivors: 0 })).toBe(140);
    expect(getCoreMaxHp({ fortify: 3, armory: 0, survivors: 0 })).toBe(160);
    expect(getCoreMaxHpAt({ fortify: 2, armory: 0, survivors: 0 })).toBe(140);
  });

  it('builds/upgrades with full repair, accumulates investment and refunds floor(50%)', () => {
    const game = prepGame(31, 500);
    const cell = { x: 10, y: 8 };
    expect(getTileKind(cell.x, cell.y)).toBe('road');
    expect(game.placeBarricade(cell)).toEqual({ ok: true, cost: 20 });
    expect(game.state.scrap).toBe(480);
    const b = game.getBarricadeAt(cell)!;
    expect(b).toMatchObject({ tier: 1, hp: 110, maxHp: 110, totalInvested: 20 });
    expect(game.placeBarricade(cell)).toMatchObject({ ok: false, reason: 'occupied' });

    b.hp = 37;
    expect(game.upgradeBarricade(b.id)).toEqual({ ok: true, cost: 35 });
    expect(b).toMatchObject({ tier: 2, hp: 240, maxHp: 240, totalInvested: 55 });
    expect(game.upgradeBarricade(b.id)).toEqual({ ok: true, cost: 70 });
    expect(b).toMatchObject({ tier: 3, hp: 480, maxHp: 480, totalInvested: 125 });
    expect(game.upgradeBarricade(b.id)).toEqual({ ok: true, cost: 130 });
    expect(b).toMatchObject({ tier: 4, hp: 900, maxHp: 900, totalInvested: 255 });
    expect(game.upgradeBarricade(b.id)).toMatchObject({ ok: false, reason: 'max_level' });

    expect(game.sellBarricade(b.id)).toEqual({ ok: true, refund: 127 });
    expect(game.getBarricadeAt(cell)).toBeUndefined();
    expect(game.state.scrap).toBe(500 - 20 - 35 - 70 - 130 + 127);
    expect(game.sellBarricade(b.id)).toMatchObject({ ok: false, reason: 'not_found' });
  });

  it('repair-all cost is ceil(sum missing * 0.05) and nothing_to_repair when intact', () => {
    const game = prepGame(32, 500);
    expect(game.getRepairCost()).toBe(0);
    expect(game.repairAllBarricades()).toMatchObject({ ok: false, reason: 'nothing_to_repair' });

    const cellA = { x: 10, y: 8 };
    const cellB = { x: 12, y: 6 };
    expect(game.placeBarricade(cellA).ok).toBe(true);
    expect(game.placeBarricade(cellB).ok).toBe(true);
    const [a, b] = game.state.barricades;
    a.hp = a.maxHp - 50;
    b.hp = b.maxHp - 1;
    expect(getBarricadeRepairCost([a, b])).toBe(3);
    expect(game.getRepairCost()).toBe(3);
    const scrapBefore = game.state.scrap;
    const res = game.repairAllBarricades();
    expect(res).toEqual({ ok: true, cost: 3 });
    expect(game.state.scrap).toBe(scrapBefore - 3);
    expect(a.hp).toBe(a.maxHp);
    expect(b.hp).toBe(b.maxHp);
    expect(eventsOfType(game.drainEvents(), 'repairAll')).toEqual([
      { type: 'repairAll', cost: 3, repaired: 2 },
    ]);
    expect(game.repairAllBarricades()).toMatchObject({ ok: false, reason: 'nothing_to_repair' });

    a.hp = a.maxHp - 20;
    expect(game.getRepairCost()).toBe(1);
    a.hp = a.maxHp - 25;
    expect(game.getRepairCost()).toBe(2);
  });

  it('fortify raises core and barricade max/current HP while preserving accumulated damage', () => {
    const game = prepGame(33, 2000);
    expect(game.placeBarricade({ x: 10, y: 8 }).ok).toBe(true);
    const b = game.state.barricades[0];
    expect(game.upgradeBarricade(b.id).ok).toBe(true); // tier 2, max 240
    b.hp = 120; // deficit 120
    game.state.base.hp = 80; // deficit 20

    expect(game.upgradeBase('fortify')).toEqual({ ok: true, cost: 80 });
    expect(game.state.base).toMatchObject({ hp: 100, maxHp: 120, levels: { fortify: 1 } });
    expect(b.maxHp).toBe(getBarricadeMaxHp(2, 1));
    expect(b.maxHp).toBe(276);
    expect(b.hp).toBe(156);
    expect(b.maxHp - b.hp).toBe(120);

    expect(game.upgradeBase('fortify')).toEqual({ ok: true, cost: 160 });
    expect(game.state.base).toMatchObject({ hp: 120, maxHp: 140 });
    expect(b.maxHp).toBe(312);
    expect(b.hp).toBe(192);
    expect(b.maxHp - b.hp).toBe(120);

    expect(game.upgradeBase('fortify')).toEqual({ ok: true, cost: 260 });
    expect(game.state.base).toMatchObject({ hp: 140, maxHp: 160 });
    expect(b.maxHp).toBe(360);
    expect(b.hp).toBe(240);
    expect(game.upgradeBase('fortify')).toMatchObject({ ok: false, reason: 'max_level' });

    // A full-health barricade also gets the delta (stays capped at full).
    b.hp = b.maxHp;
    const game2 = prepGame(34, 2000);
    game2.placeBarricade({ x: 10, y: 8 });
    const b2 = game2.state.barricades[0];
    b2.hp = b2.maxHp;
    game2.upgradeBase('fortify');
    expect(b2.maxHp).toBe(getBarricadeMaxHp(1, 1));
    expect(b2.hp).toBe(b2.maxHp);
  });

  it('wave clear auto-heals 20% of max HP capped at max and pays 40 + 10*wave', () => {
    const game = prepGame(35, 500);
    game.placeBarricade({ x: 10, y: 8 });
    const b = game.state.barricades[0];
    b.hp = 10;
    game.drainEvents();
    expect(game.startWave().ok).toBe(true);
    game.drainEvents();
    const rt = game.state.waveRuntime!;
    rt.entries = [];
    rt.nextIndex = 0;
    rt.total = 0;
    const scrapBefore = game.state.scrap;
    game.update(DT);
    expect(game.state.phase).toBe('prep');
    expect(game.state.wave).toBe(2);
    expect(game.state.scrap).toBe(scrapBefore + 50);
    expect(b.hp).toBe(Math.min(b.maxHp, 10 + Math.ceil(b.maxHp * 0.2)));
    expect(eventsOfType(game.drainEvents(), 'waveClear')).toEqual([
      { type: 'waveClear', wave: 1, reward: 50, nextWave: 2 },
    ]);
    expect(getWaveClearReward(12)).toBe(160);
  });

  it('base tracks have spec costs/effects, unlock rules and max level 3', () => {
    expect(BASE_TRACKS).toEqual(['fortify', 'armory', 'survivors']);
    expect(BASE_UPGRADES.fortify.costs).toEqual([80, 160, 260]);
    expect(BASE_UPGRADES.armory.costs).toEqual([90, 180, 300]);
    expect(BASE_UPGRADES.survivors.costs).toEqual([70, 140, 240]);
    expect(getBaseUpgradeCost('fortify', 0)).toBe(80);
    expect(getBaseUpgradeCost('fortify', 3)).toBeNull();
    expect(isValidTrack('armory')).toBe(true);
    expect(isValidTrack('bogus')).toBe(false);
    expect(isTowerUnlocked('pistol', 0)).toBe(true);
    expect(isTowerUnlocked('mg', 0)).toBe(false);
    expect(isTowerUnlocked('mg', 1)).toBe(true);
    expect(isTowerUnlocked('grenade', 1)).toBe(false);
    expect(isTowerUnlocked('grenade', 2)).toBe(true);
    expect(getDefenderCount({ fortify: 0, armory: 0, survivors: 0 })).toBe(2);
    expect(getDefenderCount({ fortify: 0, armory: 0, survivors: 1 })).toBe(3);
    expect(getDefenderCount({ fortify: 0, armory: 0, survivors: 2 })).toBe(4);
    expect(getDefenderCount({ fortify: 0, armory: 0, survivors: 3 })).toBe(5);
    expect(getDefenderDamageMult(0)).toBe(1);
    expect(getDefenderDamageMult(1)).toBe(1);
    expect(getDefenderDamageMult(2)).toBeCloseTo(1.15, 10);
    expect(getDefenderDamageMult(3)).toBeCloseTo(1.3, 10);
    expect(getTowerDamageMult(0)).toBe(1);
    expect(getTowerDamageMult(2)).toBe(1);
    expect(getTowerDamageMult(3)).toBeCloseTo(1.15, 10);

    const game = prepGame(36, 5000);
    expect(game.state.scrap).toBe(5000);
    expect(game.getValidCells('mg')).toEqual([]);
    expect(game.getValidCells('grenade')).toEqual([]);
    expect(game.buildTower(TOWER_PADS[0].cell, 'mg')).toMatchObject({ ok: false, reason: 'locked' });
    expect(game.buildTower(TOWER_PADS[0].cell, 'pistol')).toEqual({ ok: true, cost: 60 });
    expect(game.upgradeBase('armory')).toEqual({ ok: true, cost: 90 });
    expect(game.getValidCells('mg')).toHaveLength(TOWER_PADS.length - 1);
    expect(game.state.towers).toHaveLength(1);
    expect(game.buildTower(TOWER_PADS[1].cell, 'grenade')).toMatchObject({ ok: false, reason: 'locked' });
    expect(game.upgradeBase('armory')).toEqual({ ok: true, cost: 180 });
    expect(game.buildTower(TOWER_PADS[1].cell, 'grenade')).toEqual({ ok: true, cost: 260 });
    expect(game.upgradeBase('armory')).toEqual({ ok: true, cost: 300 });
    expect(game.upgradeBase('armory')).toMatchObject({ ok: false, reason: 'max_level' });
    expect(game.upgradeBase('survivors')).toEqual({ ok: true, cost: 70 });
    expect(game.upgradeBase('survivors')).toEqual({ ok: true, cost: 140 });
    expect(game.upgradeBase('survivors')).toEqual({ ok: true, cost: 240 });
    expect(game.upgradeBase('survivors')).toMatchObject({ ok: false, reason: 'max_level' });
    expect(game.state.base.levels).toEqual({ fortify: 0, armory: 3, survivors: 3 });
    expect(game.upgradeBase('bogus' as never)).toMatchObject({ ok: false, reason: 'unknown' });

    const poor = Game.newGame(37);
    expect(poor.state.scrap).toBe(START_SCRAP);
    expect(poor.state.base.hp).toBe(START_CORE_HP);
    poor.state.scrap = 10;
    expect(poor.upgradeBase('survivors')).toMatchObject({ ok: false, reason: 'insufficient_scrap' });
    expect(getDefenderCount(poor.state.base.levels)).toBe(STARTING_DEFENDERS);
  });
});

/* ------------------------------------------------------------------ */
/* Towers                                                              */
/* ------------------------------------------------------------------ */

describe('R1 tower tables and specials', () => {
  it('tower stats, names, costs, ranges and special parameters match SPEC 6', () => {
    expect(TOWER_TYPES).toEqual(['pistol', 'mg', 'grenade']);
    const expected = {
      pistol: {
        unlock: 0,
        levels: [
          { name: '권총감시탑', cost: 60, damage: 16, range: 5.3, interval: 0.85 },
          { name: '개량 권총감시탑', cost: 50, damage: 22, range: 5.8, interval: 0.82 },
          { name: '정밀 권총감시탑', cost: 100, damage: 33, range: 6.2, interval: 0.72 },
          {
            name: '처형자 감시탑', cost: 180, damage: 48, range: 6.6, interval: 0.62,
            executeThreshold: 0.35, executeBonus: 0.5,
          },
        ],
      },
      mg: {
        unlock: 1,
        levels: [
          { name: '기관총포탑', cost: 140, damage: 5.5, range: 3.8, interval: 0.11 },
          { name: '중기관총포탑', cost: 110, damage: 7, range: 4.1, interval: 0.105 },
          {
            name: '제압 기관총포탑', cost: 200, damage: 8.6, range: 4.3, interval: 0.1,
            slowFactor: 0.2, slowDuration: 1,
          },
          {
            name: '폭풍 기관총포탑', cost: 340, damage: 10.5, range: 4.6, interval: 0.095,
            slowFactor: 0.3, slowDuration: 1, rampMax: 0.4,
          },
        ],
      },
      grenade: {
        unlock: 2,
        levels: [
          { name: '유탄발사기', cost: 260, damage: 42, range: 6, interval: 2.6, splashRadius: 1.35 },
          { name: '개량 유탄발사기', cost: 190, damage: 62, range: 6.3, interval: 2.3, splashRadius: 1.5 },
          {
            name: '잔열 유탄발사기', cost: 340, damage: 78, range: 6.6, interval: 2.15, splashRadius: 1.6,
            residualDps: 14, residualDuration: 2.5, residualRadius: 1.2,
          },
          {
            name: '연쇄 유탄발사기', cost: 560, damage: 105, range: 7, interval: 2, splashRadius: 1.8,
            residualDps: 18, residualDuration: 3, residualRadius: 1.4, chainFraction: 0.5,
          },
        ],
      },
    } as const;
    for (const type of TOWER_TYPES) {
      const def = TOWERS[type];
      expect(def.unlockArmoryLevel).toBe(expected[type].unlock);
      def.levels.forEach((lvl, i) => {
        const exp = expected[type].levels[i];
        expect(lvl.name).toBe(exp.name);
        expect(lvl.cost).toBe(exp.cost);
        expect(lvl.damage).toBe(exp.damage);
        expect(lvl.range).toBe(exp.range);
        expect(lvl.interval).toBe(exp.interval);
        for (const key of ['splashRadius', 'residualDps', 'residualDuration', 'residualRadius', 'chainFraction', 'slowFactor', 'slowDuration', 'rampMax', 'executeThreshold', 'executeBonus'] as const) {
          if (key in exp) {
            expect(lvl[key], `${type} Lv${i + 1} ${key}`).toBeCloseTo((exp as unknown as Record<string, number>)[key], 10);
          } else {
            expect(lvl[key], `${type} Lv${i + 1} ${key} unset`).toBeUndefined();
          }
        }
      });
    }
    expect(getTowerBuildCost('pistol')).toBe(60);
    expect(getTowerBuildCost('mg')).toBe(140);
    expect(getTowerBuildCost('grenade')).toBe(260);
    expect(getTowerUpgradeCost('pistol', 1)).toBe(50);
    expect(getTowerUpgradeCost('pistol', 3)).toBe(180);
    expect(getTowerUpgradeCost('pistol', 4)).toBeNull();
    expect(getTowerUpgradeCost('mg', 3)).toBe(340);
    expect(getTowerUpgradeCost('grenade', 3)).toBe(560);
    expect(getTowerSellRefund(390)).toBe(195);
    expect(getTowerSellRefund(1105)).toBe(552);
    expect(getTowerLevelDef('pistol', 4).executeThreshold).toBe(0.35);
    expect(ABILITY_ORDER).toEqual(['flare', 'overdrive']);
    expect(ABILITY_DEFS.flare).toMatchObject({ cooldown: 35, radius: 2.3, stunDuration: 2.5, bossStunDuration: 1 });
    expect(ABILITY_DEFS.overdrive).toMatchObject({ cooldown: 45, duration: 6, fireRateBonus: 0.4 });
  });

  function pistolShot(level: TowerLevel, armory: number, hp: number, maxHp = 240) {
    const game = prepGame(201);
    if (armory > 0) upgradeBaseTo(game, 'armory', armory);
    buildTowerTo(game, 8, 'pistol', level);
    beginSandbox(game);
    const enemy = makeEnemy('brute', { id: 9101, x: 10.5, y: 7.5, speed: 0, hp, maxHp });
    game.state.enemies.push(enemy);
    const events = runSteps(game, 1);
    const dmg = eventsOfType(events, 'damage').find((e) => e.kind === 'pistol');
    return { game, enemy, damage: dmg?.damage ?? NaN, events };
  }

  it('pistol Lv4 executes at <= 35% max HP for x1.5 and armory Lv3 scales tower damage x1.15', () => {
    expect(pistolShot(4, 0, 84, 240).damage).toBeCloseTo(48 * 1.5, 10);
    expect(pistolShot(4, 0, 85, 240).damage).toBeCloseTo(48, 10);
    expect(pistolShot(4, 0, 50, 240).damage).toBeCloseTo(72, 10);
    expect(pistolShot(4, 3, 84, 240).damage).toBeCloseTo(48 * 1.15 * 1.5, 10);
    expect(pistolShot(1, 0, 5, 240).damage).toBeCloseTo(16, 10);
    expect(pistolShot(3, 0, 5, 240).damage).toBeCloseTo(33, 10);
    expect(pistolShot(1, 3, 240, 240).damage).toBeCloseTo(16 * 1.15, 10);
  });

  function mgHit(level: TowerLevel) {
    const game = prepGame(202);
    buildTowerTo(game, 8, 'mg', level);
    beginSandbox(game);
    const enemy = makeEnemy('brute', { id: 9102, x: 10.5, y: 7.5, speed: 0, hp: 1e9, maxHp: 1e9 });
    game.state.enemies.push(enemy);
    const events = runSteps(game, 1);
    const dmg = eventsOfType(events, 'damage').find((e) => e.kind === 'mg');
    return { game, enemy, damage: dmg?.damage ?? NaN };
  }

  it('MG Lv3/Lv4 suppress movement (-20%/-30% for 1s) and Lv1/Lv2 do not', () => {
    const l1 = mgHit(1);
    expect(l1.damage).toBeCloseTo(5.5, 10);
    expect(l1.enemy.slowTimer).toBe(0);
    expect(l1.enemy.slowFactor).toBe(0);
    const l2 = mgHit(2);
    expect(l2.damage).toBeCloseTo(7, 10);
    expect(l2.enemy.slowTimer).toBe(0);
    const l3 = mgHit(3);
    expect(l3.damage).toBeCloseTo(8.6, 10);
    expect(l3.enemy.slowFactor).toBeCloseTo(0.2, 10);
    expect(l3.enemy.slowTimer).toBeGreaterThan(0.9);
    expect(l3.enemy.slowTimer).toBeLessThanOrEqual(1);
    const l4 = mgHit(4);
    expect(l4.damage).toBeCloseTo(10.5, 10);
    expect(l4.enemy.slowFactor).toBeCloseTo(0.3, 10);
    expect(l4.enemy.slowTimer).toBeGreaterThan(0.9);
  });

  it('MG Lv4 ramp grows to 1 (+40% fire rate), applies to cooldown, resets when target changes', () => {
    const game = prepGame(203);
    buildTowerTo(game, 8, 'mg', 4);
    const tower = game.getTowerAt(TOWER_PADS[8].cell)!;
    beginSandbox(game);
    const A = makeEnemy('brute', { id: 9111, x: 10.5, y: 7.5, speed: 0, hp: 1e9, maxHp: 1e9 });
    const B = makeEnemy('brute', { id: 9112, x: 10.5, y: 6.5, speed: 0, hp: 1e9, maxHp: 1e9 });
    game.state.enemies.push(A, B);

    let now = 0;
    const shotTimes: number[] = [];
    const rampsAtShot: number[] = [];
    for (let i = 0; i < 240; i += 1) {
      game.update(DT);
      now += DT;
      const evs = game.drainEvents();
      if (evs.some((e) => e.type === 'shot')) {
        shotTimes.push(now);
        rampsAtShot.push(tower.ramp);
      }
    }
    expect(tower.targetId).toBe(A.id);
    expect(rampsAtShot[0]).toBeCloseTo(MG_RAMP_PER_SHOT, 6);
    expect(rampsAtShot[9]).toBeCloseTo(1, 6);
    expect(tower.ramp).toBe(1);
    const gaps = shotTimes.slice(1).map((t, i) => t - shotTimes[i]);
    const early = gaps.slice(0, 2);
    const late = gaps.slice(-5);
    expect(Math.min(...late)).toBeLessThan(Math.max(...early));
    expect(Math.min(...late)).toBeLessThanOrEqual(5 / 60 + 1e-6);

    // exact cooldown comparison via 0.05s step: ramped Lv4 fires, un-ramped does not
    const g1 = prepGame(204);
    buildTowerTo(g1, 8, 'mg', 4);
    const t1 = g1.getTowerAt(TOWER_PADS[8].cell)!;
    beginSandbox(g1);
    g1.state.enemies.push(makeEnemy('brute', { id: 9113, x: 10.5, y: 7.5, speed: 0, hp: 1e9, maxHp: 1e9 }));
    t1.cooldown = 0.06;
    t1.targetId = 9113;
    t1.ramp = 1;
    g1.update(0.05);
    expect(eventsOfType(g1.drainEvents(), 'shot').length).toBe(1);

    const g0 = prepGame(205);
    buildTowerTo(g0, 8, 'mg', 4);
    const t0 = g0.getTowerAt(TOWER_PADS[8].cell)!;
    beginSandbox(g0);
    g0.state.enemies.push(makeEnemy('brute', { id: 9114, x: 10.5, y: 7.5, speed: 0, hp: 1e9, maxHp: 1e9 }));
    t0.cooldown = 0.06;
    t0.targetId = 9114;
    t0.ramp = 0;
    g0.update(0.05);
    expect(eventsOfType(g0.drainEvents(), 'shot').length).toBe(0);

    // target change resets ramp, removing all targets resets to null/0
    const before = tower.ramp;
    expect(before).toBe(1);
    game.state.enemies.splice(game.state.enemies.indexOf(A), 1);
    game.update(DT);
    game.drainEvents();
    expect(tower.targetId).toBe(B.id);
    expect(tower.ramp).toBeLessThanOrEqual(0.1);
    game.state.enemies.length = 0;
    game.update(DT);
    game.drainEvents();
    expect(tower.targetId).toBeNull();
    expect(tower.ramp).toBe(0);
  });

  it('grenade Lv1 launches a fixed-target projectile; impact still happens if the target dies mid-flight', () => {
    const game = prepGame(206);
    buildTowerTo(game, 8, 'grenade', 1);
    beginSandbox(game);
    const target = makeEnemy('brute', { id: 9121, x: 10.5, y: 7.5, speed: 0, hp: 100, maxHp: 100 });
    game.state.enemies.push(target);
    const launchEvents = runSteps(game, 1);
    const launched = eventsOfType(launchEvents, 'grenadeLaunched');
    expect(launched).toHaveLength(1);
    expect(launched[0]).toMatchObject({
      fromX: 9.5, fromY: 7.5, toX: target.x, toY: target.y,
      duration: GRENADE_FLIGHT_TIME, level: 1,
    });
    expect(game.state.projectiles).toHaveLength(1);
    const p = game.state.projectiles[0];
    expect(p.towerLevel).toBe(1);
    expect(p.toX).toBeCloseTo(10.5, 10);
    expect(p.toY).toBeCloseTo(7.5, 10);

    // target dies before impact
    target.hp = 0;
    game.state.enemies.splice(game.state.enemies.indexOf(target), 1);
    const rest = runSteps(game, 60);
    expect(eventsOfType(rest, 'explosion')).toHaveLength(1);
    expect(eventsOfType(rest, 'explosion')[0]).toMatchObject({
      x: target.x, y: target.y, radius: 1.35, kind: 'grenade', level: 1,
    });
    expect(eventsOfType(rest, 'damage')).toHaveLength(0);
    expect(game.state.projectiles).toHaveLength(0);
    expect(game.state.heatZones).toHaveLength(0);
  });

  it('grenade Lv3/4 drops residual heat zone even with no enemies; chain is one hop and severs limbs', () => {
    // Lv3 impact with no enemies leaves a zone at the fixed impact point
    const g3 = prepGame(207);
    buildTowerTo(g3, 8, 'grenade', 3);
    beginSandbox(g3);
    const t3 = makeEnemy('brute', { id: 9131, x: 10.5, y: 7.5, speed: 0, hp: 1000, maxHp: 1000 });
    g3.state.enemies.push(t3);
    runSteps(g3, 1);
    g3.state.enemies.length = 0;
    const ev3 = runSteps(g3, 60);
    expect(eventsOfType(ev3, 'explosion')[0]).toMatchObject({ x: 10.5, y: 7.5, radius: 1.6, level: 3 });
    expect(g3.state.heatZones).toHaveLength(1);
    expect(g3.state.heatZones[0]).toMatchObject({
      x: 10.5, y: 7.5, radius: 1.2, totalDuration: 2.5, dps: 14, sourceLevel: 3,
    });
    expect(g3.state.heatZones[0].remaining).toBeGreaterThan(2.2);
    expect(g3.state.heatZones[0].remaining).toBeLessThanOrEqual(2.5);
  });

  it('explosion falloff is linear 100%..50% from center to radius edge', () => {
    const ctx = makeCombatCtx();
    const cx = 5.5;
    const cy = 5.5;
    const r = 1.35;
    const mk = (id: number, x: number) =>
      makeEnemy('brute', { id, x, y: cy, speed: 0, hp: 100000, maxHp: 100000 });
    const center = mk(1, cx);
    const half = mk(2, cx + r * 0.5);
    const edge = mk(3, cx + r);
    const outside = mk(4, cx + r + 0.01);
    ctx.state.enemies.push(center, half, edge, outside);
    explodeAt(ctx.state, cx, cy, 1, ctx.emit, ctx.runtime);
    const dmg = new Map(eventsOfType(ctx.events, 'damage').map((e) => [e.enemyId, e.damage]));
    expect(dmg.get(1)).toBeCloseTo(42, 10);
    expect(dmg.get(2)).toBeCloseTo(42 * 0.75, 10);
    expect(dmg.get(3)).toBeCloseTo(42 * 0.5, 10);
    expect(dmg.has(4)).toBe(false);
    expect(eventsOfType(ctx.events, 'explosion')).toHaveLength(1);
    expect(eventsOfType(ctx.events, 'explosion')[0]).toMatchObject({ x: cx, y: cy, radius: r, kind: 'grenade', level: 1 });
  });

  it('limb severing uses D * limbVulnerability / maxHp for blasts only; bosses are immune', () => {
    const ctx = makeCombatCtx();
    const walker = makeEnemy('walker', { id: 1, hp: 200, maxHp: 200, speed: 0 });
    const boss = makeEnemy('colossus', { id: 2, hp: 1300, maxHp: 1300, speed: 0 });
    ctx.state.enemies.push(walker, boss);

    damageEnemy(ctx.state, walker, 30, 'pistol', ctx.emit, { runtime: ctx.runtime });
    damageEnemy(ctx.state, walker, 30, 'residual', ctx.emit, { runtime: ctx.runtime });
    damageEnemy(ctx.state, walker, 30, 'mg', ctx.emit, { runtime: ctx.runtime });
    damageEnemy(ctx.state, walker, 30, 'defender', ctx.emit, { runtime: ctx.runtime });
    expect(walker.limbs).toEqual(ALL_LIMBS);
    expect(walker.limbIntegrity.leftArm).toBe(1);

    // loss = 30 * 1.5 / 200 = 0.225
    damageEnemy(ctx.state, walker, 30, 'grenade', ctx.emit, { runtime: ctx.runtime });
    expect(walker.limbIntegrity.leftArm).toBeCloseTo(0.775, 10);
    expect(walker.hp).toBe(50);
    expect(eventsOfType(ctx.events, 'limbSevered')).toHaveLength(0);

    // loss = 120 * 1.5 / 200 = 0.9 -> all four limbs severed with kind chain
    ctx.events.length = 0;
    damageEnemy(ctx.state, walker, 120, 'chain', ctx.emit, { runtime: ctx.runtime });
    expect(walker.limbs).toEqual({ leftArm: false, rightArm: false, leftLeg: false, rightLeg: false });
    expect(walker.hp).toBe(0);
    expect(ctx.state.enemies).not.toContain(walker);
    const severed = eventsOfType(ctx.events, 'limbSevered');
    expect(severed).toHaveLength(4);
    expect(severed.every((e) => e.kind === 'chain' && e.enemyId === 1)).toBe(true);

    ctx.events.length = 0;
    damageEnemy(ctx.state, boss, 300, 'grenade', ctx.emit, { runtime: ctx.runtime });
    expect(boss.limbs).toEqual(ALL_LIMBS);
    expect(eventsOfType(ctx.events, 'limbSevered')).toHaveLength(0);
  });

  it('Lv3 heat zone ticks 10 x 3.5 over 2.5s, sets burning, never severs limbs', () => {
    const enemy = makeEnemy('brute', {
      id: 1, x: 10.5, y: 7.5, speed: 0, hp: 100000, maxHp: 100000,
    });
    const ctx = makeCombatCtx({}, [enemy]);
    explodeAt(ctx.state, enemy.x, enemy.y, 3, ctx.emit, ctx.runtime);
    const zone = ctx.state.heatZones[0];
    expect(zone).toMatchObject({ radius: 1.2, remaining: 2.5, totalDuration: 2.5, dps: 14, sourceLevel: 3 });
    const integrityAfterBlast = enemy.limbIntegrity.leftArm;
    ctx.events.length = 0;

    ctx.run(14); // 0.233s: before first 0.25s tick
    expect(eventsOfType(ctx.events, 'damage').filter((e) => e.kind === 'residual')).toHaveLength(0);
    expect(enemy.burning).toBe(true);
    ctx.run(1); // 0.25s tick
    const first = eventsOfType(ctx.events, 'damage').filter((e) => e.kind === 'residual');
    expect(first).toHaveLength(1);
    expect(first[0].damage).toBeCloseTo(14 * HEAT_ZONE_TICK_INTERVAL, 10);
    ctx.run(150);
    const residual = eventsOfType(ctx.events, 'damage').filter((e) => e.kind === 'residual');
    expect(residual).toHaveLength(10);
    for (const e of residual) expect(e.damage).toBeCloseTo(3.5, 10);
    expect(ctx.state.heatZones).toHaveLength(0);
    expect(enemy.burning).toBe(false);
    expect(enemy.limbIntegrity.leftArm).toBe(integrityAfterBlast);
    expect(enemy.limbs).toEqual(ALL_LIMBS);
  });

  it('Lv4 chain explosion: 50% base damage, radius 1.2, one hop only, chain severs limbs, boss kills do not chain', () => {
    const ctx = makeCombatCtx({ scrap: 0 });
    const cx = 5.5;
    const cy = 5.5;
    // A is killed by the primary blast at distance 1.7 (inside 1.8)
    const A = makeEnemy('walker', { id: 1, x: cx + 1.7, y: cy, speed: 0, hp: 50, maxHp: 50 });
    // B is outside primary radius (2.3) but within chain radius of A (0.6); killed by chain
    const B = makeEnemy('runner', { id: 2, x: cx + 2.3, y: cy, speed: 0, hp: 20, maxHp: 20 });
    // C is within 1.2 of B but outside 1.2 of A; must NOT be hit (no recursion from chain kills)
    const C = makeEnemy('brute', { id: 3, x: cx + 3.3, y: cy, speed: 0, hp: 100000, maxHp: 100000 });
    ctx.state.enemies.push(A, B, C);
    explodeAt(ctx.state, cx, cy, 4, ctx.emit, ctx.runtime);

    const explosions = eventsOfType(ctx.events, 'explosion');
    expect(explosions).toHaveLength(2);
    expect(explosions[0]).toMatchObject({ x: cx, y: cy, radius: 1.8, kind: 'grenade', level: 4 });
    expect(explosions[1]).toMatchObject({ x: A.x, y: A.y, radius: CHAIN_RADIUS, kind: 'chain', level: 4 });
    expect(CHAIN_RADIUS).toBe(1.2);
    expect(ctx.state.enemies).not.toContain(A);
    expect(ctx.state.enemies).not.toContain(B);
    expect(ctx.state.enemies).toContain(C);
    expect(C.hp).toBe(100000);
    const chainDmg = eventsOfType(ctx.events, 'damage').filter((e) => e.kind === 'chain');
    expect(chainDmg.map((e) => e.enemyId)).toEqual([2]);
    expect(chainDmg[0].damage).toBeCloseTo(105 * 0.5 * (1 - 0.5 * (0.6 / 1.2)), 10);
    const chainSevered = eventsOfType(ctx.events, 'limbSevered').filter((e) => e.kind === 'chain');
    expect(chainSevered).toHaveLength(4);
    expect(chainSevered.every((e) => e.enemyId === 2)).toBe(true);
    expect(ctx.events.filter((e) => e.type === 'enemyKilled').map((e) => e.enemyId)).toEqual([1, 2]);
    expect(ctx.state.heatZones).toHaveLength(1);
    expect(ctx.state.heatZones[0]).toMatchObject({ x: cx, y: cy, radius: 1.4, remaining: 3, dps: 18, sourceLevel: 4 });

    // Boss primary kill produces no chain blast
    const ctx2 = makeCombatCtx();
    const boss = makeEnemy('colossus', { id: 1, x: cx, y: cy, speed: 0, hp: 80, maxHp: 1300 });
    const near = makeEnemy('brute', { id: 2, x: cx + 0.6, y: cy, speed: 0, hp: 100000, maxHp: 100000 });
    ctx2.state.enemies.push(boss, near);
    explodeAt(ctx2.state, cx, cy, 4, ctx2.emit, ctx2.runtime);
    const ex2 = eventsOfType(ctx2.events, 'explosion');
    expect(ex2).toHaveLength(1);
    expect(ex2[0].kind).toBe('grenade');
    expect(eventsOfType(ctx2.events, 'enemyKilled')[0]).toMatchObject({ enemyId: 1, enemyType: 'colossus', reward: 120 });
    expect(eventsOfType(ctx2.events, 'damage').filter((e) => e.enemyId === 2)).toHaveLength(1);
  });

  it('armory Lv3 multiplies blast, chain, residual and bullet damage by 1.15', () => {
    const ctx = makeCombatCtx({
      base: { hp: 100, maxHp: 100, levels: { fortify: 0, armory: 3, survivors: 0 } },
    });
    const target = makeEnemy('brute', { id: 1, x: 5.5, y: 5.5, speed: 0, hp: 100000, maxHp: 100000 });
    ctx.state.enemies.push(target);
    explodeAt(ctx.state, 5.5, 5.5, 4, ctx.emit, ctx.runtime);
    const primary = eventsOfType(ctx.events, 'damage').find((e) => e.kind === 'grenade');
    expect(primary?.damage).toBeCloseTo(105 * 1.15, 10);
    expect(ctx.state.heatZones[0].dps).toBeCloseTo(18 * 1.15, 10);
    const chainSetup = makeCombatCtx({
      base: { hp: 100, maxHp: 100, levels: { fortify: 0, armory: 3, survivors: 0 } },
    });
    const A = makeEnemy('walker', { id: 1, x: 7.2, y: 5.5, speed: 0, hp: 30, maxHp: 30 });
    const D = makeEnemy('brute', { id: 2, x: 7.8, y: 5.5, speed: 0, hp: 100000, maxHp: 100000 });
    chainSetup.state.enemies.push(A, D);
    explodeAt(chainSetup.state, 5.5, 5.5, 4, chainSetup.emit, chainSetup.runtime);
    const chainDmg = eventsOfType(chainSetup.events, 'damage').find((e) => e.kind === 'chain');
    const falloff = 1 - 0.5 * (0.6 / CHAIN_RADIUS);
    expect(chainDmg?.damage).toBeCloseTo(105 * 1.15 * 0.5 * falloff, 10);
  });
});

/* ------------------------------------------------------------------ */
/* Defenders                                                           */
/* ------------------------------------------------------------------ */

describe('R1 defenders and abilities', () => {
  function defenderRun(survivors: number, overdrive: boolean, steps: number) {
    const game = prepGame(301);
    if (survivors > 0) upgradeBaseTo(game, 'survivors', survivors);
    beginSandbox(game);
    const enemy = makeEnemy('brute', { id: 9201, x: 10.5, y: 8.5, speed: 0, hp: 1e9, maxHp: 1e9 });
    game.state.enemies.push(enemy);
    if (overdrive) {
      const res = game.useAbility('overdrive');
      expect(res.ok).toBe(true);
      game.drainEvents();
    }
    const events = runSteps(game, steps);
    return { game, enemy, events };
  }

  it('defender count, anchor origins, damage scaling and 0.6s fire interval match SPEC 6', () => {
    expect(DEFENDER_ANCHORS).toHaveLength(5);
    expect(DEFENDER_BASE_INTERVAL).toBeCloseTo(0.6, 10);
    expect(DEFENDER_BASE_DAMAGE).toBe(9);
    expect(DEFENDER_RANGE).toBeCloseTo(3.2, 10);
    const mults = [1, 1, 1.15, 1.3];
    for (let lvl = 0; lvl <= 3; lvl += 1) {
      const { game, events } = defenderRun(lvl, false, 1);
      const count = 2 + lvl;
      const shots = eventsOfType(events, 'defenderShot');
      expect(shots).toHaveLength(count);
      expect(shots.map((s) => s.slot).sort()).toEqual(Array.from({ length: count }, (_, i) => i));
      for (const shot of shots) {
        const anchor = DEFENDER_ANCHORS[shot.slot];
        expect(shot.fromX).toBeCloseTo(anchor.x, 10);
        expect(shot.fromY).toBeCloseTo(anchor.y, 10);
      }
      const dmg = eventsOfType(events, 'damage').filter((e) => e.kind === 'defender');
      expect(dmg).toHaveLength(count);
      for (const d of dmg) expect(d.damage).toBeCloseTo(9 * mults[lvl], 10);
      expect(game.state.base.levels.survivors).toBe(lvl);
    }
  });

  it('defenders fire every 0.6s, overdrive accelerates fire rate x1.4 without changing damage, and cooldowns reset per wave', () => {
    const normal = defenderRun(0, false, 60);
    const od = defenderRun(0, true, 60);
    expect(eventsOfType(normal.events, 'defenderShot')).toHaveLength(4);
    expect(eventsOfType(od.events, 'defenderShot')).toHaveLength(6);
    for (const d of eventsOfType(od.events, 'damage').filter((e) => e.kind === 'defender')) {
      expect(d.damage).toBeCloseTo(9, 10);
    }
    expect(od.game.state.abilities.overdriveTimer).toBeCloseTo(5, 5);
    expect(od.game.state.abilities.cooldown.overdrive).toBeCloseTo(44, 5);

    // out-of-range enemy takes no defender fire
    const far = prepGame(302);
    beginSandbox(far);
    far.state.enemies.push(makeEnemy('brute', { id: 9202, x: 5.5, y: 5.5, speed: 0, hp: 1e9, maxHp: 1e9 }));
    expect(eventsOfType(runSteps(far, 5), 'defenderShot')).toHaveLength(0);

    // cooldown reset at a new wave start
    const g = prepGame(303);
    g.startWave();
    g.drainEvents();
    const rt = g.state.waveRuntime!;
    rt.entries = [{ at: 9999, type: 'walker', variant: 'normal', hpMultiplier: 1, speedMultiplier: 1, rewardMultiplier: 1 }];
    rt.nextIndex = 0;
    rt.elapsed = 0;
    rt.total = 1;
    g.state.enemies.push(makeEnemy('brute', { id: 9203, x: 10.5, y: 8.5, speed: 0, hp: 1e9, maxHp: 1e9 }));
    g.update(DT);
    g.drainEvents();
    g.state.enemies.length = 0;
    rt.entries = [];
    rt.nextIndex = 0;
    rt.total = 0;
    g.update(DT); // wave clear -> prep wave 2
    expect(g.state.phase).toBe('prep');
    g.drainEvents();
    g.startWave(); // wave 2 resets runtime/cooldowns
    g.drainEvents();
    const rt2 = g.state.waveRuntime!;
    rt2.entries = [{ at: 9999, type: 'walker', variant: 'normal', hpMultiplier: 1, speedMultiplier: 1, rewardMultiplier: 1 }];
    rt2.nextIndex = 0;
    rt2.elapsed = 0;
    rt2.total = 1;
    g.state.enemies.push(makeEnemy('brute', { id: 9204, x: 10.5, y: 8.5, speed: 0, hp: 1e9, maxHp: 1e9 }));
    const ev = runSteps(g, 1);
    expect(eventsOfType(ev, 'defenderShot')).toHaveLength(2);
  });

  it('flare stuns normals 2.5s and bosses 1s, does no damage, refreshes only longer stuns, cooldown 35s only in combat', () => {
    const game = prepGame(311);
    beginSandbox(game);
    const a = makeEnemy('walker', { id: 9301, x: 10.5, y: 7.5, hp: 1000, maxHp: 1000 });
    const b = makeEnemy('walker', { id: 9302, x: 10.55, y: 7.5, hp: 1000, maxHp: 1000, stunTimer: 3 });
    const boss = makeEnemy('colossus', { id: 9303, x: 10.6, y: 7.55, hp: 1300, maxHp: 1300 });
    const far = makeEnemy('walker', { id: 9304, x: 2.5, y: 2.5, hp: 1000, maxHp: 1000 });
    game.state.enemies.push(a, b, boss, far);
    game.drainEvents();
    expect(game.useAbility('flare')).toMatchObject({ ok: false, reason: 'invalid_target' });
    expect(game.useAbility('flare', { x: Number.NaN, y: 1 })).toMatchObject({ ok: false, reason: 'invalid_target' });
    expect(game.useAbility('flare', { x: -1, y: 1 })).toMatchObject({ ok: false, reason: 'invalid_target' });

    expect(game.useAbility('flare', { x: 10.5, y: 7.5 })).toEqual({ ok: true });
    const ev = game.drainEvents();
    expect(eventsOfType(ev, 'abilityFlare')).toEqual([
      { type: 'abilityFlare', x: 10.5, y: 7.5, radius: 2.3, stunDuration: 2.5 },
    ]);
    expect(eventsOfType(ev, 'damage')).toHaveLength(0);
    expect(a.hp).toBe(1000);
    expect(a.stunTimer).toBeCloseTo(2.5, 10);
    expect(a.moveState).toBe('stunned');
    expect(b.stunTimer).toBeCloseTo(3, 10);
    expect(boss.stunTimer).toBeCloseTo(1, 10);
    expect(boss.moveState).toBe('stunned');
    expect(far.stunTimer).toBe(0);
    expect(game.state.abilities.cooldown.flare).toBe(35);
    expect(game.useAbility('flare', { x: 10.5, y: 7.5 })).toMatchObject({ ok: false, reason: 'cooldown' });
    expect(game.drainEvents()).toHaveLength(0);

    // frozen for 0.5s; boss unfreezes after 1s while normal stays stunned
    const aPos = { x: a.x, y: a.y };
    const bossPos = { x: boss.x, y: boss.y };
    runSteps(game, 30);
    expect(a.x).toBeCloseTo(aPos.x, 10);
    expect(a.y).toBeCloseTo(aPos.y, 10);
    expect(boss.x).toBeCloseTo(bossPos.x, 10);
    expect(a.stunTimer).toBeGreaterThan(1.9);
    expect(boss.stunTimer).toBeLessThanOrEqual(0.5 + 1e-6);
    runSteps(game, 40); // ~1.17s total
    expect(boss.stunTimer).toBe(0);
    expect(boss.x !== bossPos.x || boss.y !== bossPos.y).toBe(true);
    expect(a.stunTimer).toBeGreaterThan(1.2);
    expect(a.moveState).toBe('stunned');
  });

  it('overdrive lasts 6s with +40% tower fire rate, cooldown 45s ticks only in combat and resets at wave start', () => {
    const measureGap = (overdrive: boolean): number => {
      const game = prepGame(312);
      buildTowerTo(game, 8, 'pistol', 1);
      beginSandbox(game);
      game.state.enemies.push(makeEnemy('brute', { id: 9401, x: 10.5, y: 7.5, speed: 0, hp: 1e9, maxHp: 1e9 }));
      if (overdrive) {
        expect(game.useAbility('overdrive')).toEqual({ ok: true });
        const ev = game.drainEvents();
        expect(eventsOfType(ev, 'abilityOverdrive')).toEqual([{ type: 'abilityOverdrive', duration: 6 }]);
      }
      const shotTimes: number[] = [];
      for (let i = 1; i <= 360; i += 1) {
        game.update(DT);
        const evs = game.drainEvents();
        if (eventsOfType(evs, 'shot').length > 0) shotTimes.push(i * DT);
      }
      const gaps = shotTimes.slice(1).map((t, i) => t - shotTimes[i]);
      return median(gaps);
    };
    const normalGap = measureGap(false);
    const odGap = measureGap(true);
    expect(normalGap).toBeGreaterThan(0.8);
    expect(normalGap).toBeLessThan(0.9);
    expect(odGap).toBeCloseTo(0.85 / 1.4, 1);
    expect(normalGap / odGap).toBeGreaterThan(1.3);
    expect(normalGap / odGap).toBeLessThan(1.45);

    const prep = prepGame(313);
    expect(prep.useAbility('overdrive')).toMatchObject({ ok: false, reason: 'not_combat' });
    expect(prep.useAbility('flare', { x: 5, y: 5 })).toMatchObject({ ok: false, reason: 'not_combat' });
    expect(prep.startWave().ok).toBe(true);
    prep.drainEvents();
    expect(prep.useAbility('overdrive')).toEqual({ ok: true });
    expect(prep.state.abilities.overdriveTimer).toBe(6);
    expect(prep.state.abilities.cooldown.overdrive).toBe(45);
    expect(prep.useAbility('bogus' as never)).toMatchObject({ ok: false, reason: 'unknown' });
    const rt = prep.state.waveRuntime!;
    rt.entries = [];
    rt.nextIndex = 0;
    rt.total = 0;
    prep.update(DT); // clear wave 1
    expect(prep.state.phase).toBe('prep');
    expect(prep.state.wave).toBe(2);
    const cdAfter = prep.state.abilities.cooldown.overdrive;
    expect(cdAfter).toBeCloseTo(45 - DT, 5);
    expect(prep.state.abilities.overdriveTimer).toBe(0);
    prep.update(5); // prep: cooldown frozen
    expect(prep.state.abilities.cooldown.overdrive).toBe(cdAfter);
    expect(prep.startWave().ok).toBe(true);
    expect(prep.state.abilities.cooldown).toEqual({ flare: 0, overdrive: 0 });
    expect(prep.state.abilities.overdriveTimer).toBe(0);
  });
});

/* ------------------------------------------------------------------ */
/* Limbs, status, boss phases, breach                                  */
/* ------------------------------------------------------------------ */

describe('R1 limb, status and boss rules', () => {
  const snap = (
    legs: Partial<LimbSet> = {},
    extra: Partial<Pick<ReturnType<typeof makeEnemy>, 'type' | 'enraged' | 'bossPhase' | 'hasteTimer' | 'hasteFactor' | 'slowTimer' | 'slowFactor'>> = {},
  ) => ({
    type: extra.type ?? 'walker',
    limbs: { ...ALL_LIMBS, ...legs },
    enraged: extra.enraged ?? false,
    bossPhase: extra.bossPhase ?? 1,
    hasteTimer: extra.hasteTimer ?? 0,
    hasteFactor: extra.hasteFactor ?? 0,
    slowTimer: extra.slowTimer ?? 0,
    slowFactor: extra.slowFactor ?? 0,
  });

  it('speed factors: legs 1/.65/.35, arms 0 x0.8, enraged x1.25, boss phases 1/1.15/1.3, haste/slow stacked', () => {
    expect(getLimbSpeedFactor(snap())).toBeCloseTo(1, 10);
    expect(getLimbSpeedFactor(snap({ leftLeg: false }))).toBeCloseTo(0.65, 10);
    expect(getLimbSpeedFactor(snap({ leftLeg: false, rightLeg: false }))).toBeCloseTo(0.35, 10);
    expect(getLimbSpeedFactor(snap({ leftArm: false, rightArm: false }))).toBeCloseTo(STUN_ARM_MULT, 10);
    expect(getLimbSpeedFactor(snap({ leftArm: false }))).toBeCloseTo(1, 10);
    expect(getLimbSpeedFactor(snap({ leftArm: false, rightArm: false, leftLeg: false }))).toBeCloseTo(0.65 * 0.8, 10);
    expect(getLimbSpeedFactor(snap({}, { enraged: true }))).toBeCloseTo(1 + ENRAGED_SPEED_BONUS, 10);
    expect(getLimbSpeedFactor(snap({ leftLeg: false }, { enraged: true }))).toBeCloseTo(0.65 * 1.25, 10);
    expect(ENRAGED_HP_RATIO).toBeCloseTo(0.3, 10);

    expect(getLimbSpeedFactor(snap({}, { type: 'colossus', bossPhase: 1 }))).toBeCloseTo(1, 10);
    expect(getLimbSpeedFactor(snap({}, { type: 'colossus', bossPhase: 2 }))).toBeCloseTo(1.15, 10);
    expect(getLimbSpeedFactor(snap({}, { type: 'colossus', bossPhase: 3 }))).toBeCloseTo(1.3, 10);
    expect(BOSS_PHASE_SPEED_FACTORS).toEqual({ 1: 1, 2: 1.15, 3: 1.3 });
    expect(getLimbSpeedFactor(snap({}, { type: 'colossus', bossPhase: 2, enraged: true }))).toBeCloseTo(1.15, 10);

    expect(getLimbSpeedFactor(snap({}, { hasteTimer: 2, hasteFactor: 0.3 }))).toBeCloseTo(1.3, 10);
    expect(getLimbSpeedFactor(snap({}, { slowTimer: 1, slowFactor: 0.2 }))).toBeCloseTo(0.8, 10);
    expect(getLimbSpeedFactor(snap({}, { slowTimer: 1, slowFactor: 0.3 }))).toBeCloseTo(0.7, 10);
    expect(
      getLimbSpeedFactor(
        snap({ leftLeg: false, leftArm: false, rightArm: false }, { enraged: true, hasteTimer: 1, hasteFactor: 0.3, slowTimer: 1, slowFactor: 0.3 }),
      ),
    ).toBeCloseTo(0.65 * 0.8 * 1.25 * 1.3 * 0.7, 10);
    expect(getLimbSpeedFactor(snap({}, { slowTimer: 1, slowFactor: 1.5 }))).toBe(0);
  });

  it('attack factor: arms 2 / 1 / 0 -> 1 / 0.6 / 0.25 independent of legs', () => {
    expect(getLimbAttackFactor({ limbs: { ...ALL_LIMBS } })).toBe(1);
    expect(getLimbAttackFactor({ limbs: { ...ALL_LIMBS, leftArm: false } })).toBeCloseTo(0.6, 10);
    expect(getLimbAttackFactor({ limbs: { ...ALL_LIMBS, rightArm: false } })).toBeCloseTo(0.6, 10);
    expect(getLimbAttackFactor({ limbs: { ...ALL_LIMBS, leftArm: false, rightArm: false } })).toBeCloseTo(0.25, 10);
    expect(getLimbAttackFactor({ limbs: { leftArm: true, rightArm: true, leftLeg: false, rightLeg: false } })).toBe(1);
    expect(getLimbAttackFactor({ limbs: { leftArm: false, rightArm: false, leftLeg: false, rightLeg: false } })).toBeCloseTo(0.25, 10);
  });

  it('enraged derives from hp <= 30% with at least one leg and turns off when both legs are gone', () => {
    const ctx = makeCombatCtx();
    const e = makeEnemy('walker', { id: 1, hp: 31, maxHp: 100, speed: 0 });
    ctx.state.enemies.push(e);
    damageEnemy(ctx.state, e, 1, 'pistol', ctx.emit, { runtime: ctx.runtime });
    expect(e.enraged).toBe(true);
    e.limbs.leftLeg = false;
    e.limbs.rightLeg = false;
    e.limbIntegrity.leftLeg = 0;
    e.limbIntegrity.rightLeg = 0;
    damageEnemy(ctx.state, e, 1, 'pistol', ctx.emit, { runtime: ctx.runtime });
    expect(e.enraged).toBe(false);
    const leggy = makeEnemy('walker', { id: 2, hp: 20, maxHp: 100, speed: 0, limbs: { ...ALL_LIMBS, leftLeg: false } });
    ctx.state.enemies.push(leggy);
    ctx.run(1, DT);
    expect(leggy.enraged).toBe(true);
    const legless = makeEnemy('walker', { id: 3, hp: 20, maxHp: 100, speed: 0, limbs: { ...ALL_LIMBS, leftLeg: false, rightLeg: false } });
    ctx.state.enemies.push(legless);
    ctx.run(1, DT);
    expect(legless.enraged).toBe(false);
  });

  it('boss phases trigger at exactly 50% and 25% hp, emit bossPhase, and kill blows emit no phase', () => {
    const ctx = makeCombatCtx();
    const boss = makeEnemy('colossus', { id: 1, hp: 1300, maxHp: 1300, speed: 0 });
    ctx.state.enemies.push(boss);
    damageEnemy(ctx.state, boss, 650, 'pistol', ctx.emit, { runtime: ctx.runtime });
    expect(boss.bossPhase).toBe(2);
    expect(boss.enraged).toBe(true);
    expect(eventsOfType(ctx.events, 'bossPhase').map((e) => e.phase)).toEqual([2]);
    expect(getLimbSpeedFactor(boss)).toBeCloseTo(1.15, 10);
    ctx.events.length = 0;
    damageEnemy(ctx.state, boss, 324, 'pistol', ctx.emit, { runtime: ctx.runtime });
    expect(boss.hp).toBe(326);
    expect(boss.bossPhase).toBe(2);
    expect(eventsOfType(ctx.events, 'bossPhase')).toHaveLength(0);
    damageEnemy(ctx.state, boss, 1, 'pistol', ctx.emit, { runtime: ctx.runtime });
    expect(boss.hp).toBe(325);
    expect(boss.bossPhase).toBe(3);
    expect(eventsOfType(ctx.events, 'bossPhase').map((e) => e.phase)).toEqual([3]);
    expect(getLimbSpeedFactor(boss)).toBeCloseTo(1.3, 10);

    // huge hit crossing both thresholds while alive
    const ctx2 = makeCombatCtx();
    const boss2 = makeEnemy('colossus', { id: 2, hp: 1300, maxHp: 1300, speed: 0 });
    ctx2.state.enemies.push(boss2);
    damageEnemy(ctx2.state, boss2, 1000, 'pistol', ctx2.emit, { runtime: ctx2.runtime });
    expect(boss2.bossPhase).toBe(3);
    expect(eventsOfType(ctx2.events, 'bossPhase').map((e) => e.phase)).toEqual([2, 3]);

    // killing blow emits only damage + enemyKilled
    const ctx3 = makeCombatCtx();
    const boss3 = makeEnemy('colossus', { id: 3, hp: 1300, maxHp: 1300, speed: 0 });
    ctx3.state.enemies.push(boss3);
    damageEnemy(ctx3.state, boss3, 1300, 'grenade', ctx3.emit, { runtime: ctx3.runtime });
    expect(ctx3.events.map((e) => e.type)).toEqual(['damage', 'enemyKilled']);
  });

  it('boss phase speed multipliers apply to actual movement', () => {
    for (const [damage, expected] of [[0, 1], [650, 1.15], [980, 1.3]] as const) {
      const boss = makeEnemy('colossus', { id: 1, x: 5.5, y: 1.5, hp: 1300, maxHp: 1300 });
      const ctx = makeCombatCtx({}, [boss]);
      if (damage > 0) damageEnemy(ctx.state, boss, damage, 'pistol', ctx.emit, { runtime: ctx.runtime });
      ctx.run(1, DT);
      const moved = Math.hypot(boss.x - 5.5, boss.y - 1.5);
      expect(moved).toBeCloseTo(ENEMIES.colossus.speed * expected * DT, 6);
    }
  });

  it('0-limb enemies still move at 0.35 x 0.8, attack for x0.25 damage, and breach for full breachDamage', () => {
    const noLimbs: LimbSet = { leftArm: false, rightArm: false, leftLeg: false, rightLeg: false };

    // movement
    const mover = makeEnemy('walker', {
      id: 1, x: FAR_PATH_CELL.x + 0.5, y: FAR_PATH_CELL.y + 0.5,
      limbs: noLimbs, hp: 30, maxHp: 46,
    });
    const ctxMove = makeCombatCtx({}, [mover]);
    ctxMove.run(10, DT);
    const dist = Math.hypot(mover.x - (FAR_PATH_CELL.x + 0.5), mover.y - (FAR_PATH_CELL.y + 0.5));
    expect(dist).toBeCloseTo(ENEMIES.walker.speed * 0.35 * 0.8 * 10 * DT, 8);
    expect(mover.enraged).toBe(false);

    // attack damage factor 0.25
    const barricade = makeBarricade(40, SMASH_BARRICADE_CELL, 110);
    const attacker = makeEnemy('walker', { id: 2, limbs: noLimbs });
    placeAdjacent(attacker, SMASH_BARRICADE_CELL, SMASH_APPROACH_CELL);
    const ctxAtk = makeCombatCtx({ barricades: [barricade] }, [attacker]);
    ctxAtk.run(1, DT);
    expect(eventsOfType(ctxAtk.events, 'barricadeHit')).toHaveLength(1);
    expect(barricade.hp).toBeCloseTo(110 - ENEMIES.walker.attackDamage * 0.25, 8);
    expect(attacker.moveState).toBe('attacking');

    // breach damage unchanged for 0 limbs
    const breachCell = BREACH_CELLS[0];
    const breacher = makeEnemy('walker', {
      id: 3, x: breachCell.x + 0.5, y: breachCell.y + 0.5, limbs: noLimbs,
      hp: 30, maxHp: 46,
    });
    const ctxBreach = makeCombatCtx({ waveRuntime: makeWaveRuntime([]) }, [breacher]);
    ctxBreach.run(1, DT);
    expect(ctxBreach.state.enemies).not.toContain(breacher);
    expect(ctxBreach.state.base.hp).toBe(100 - ENEMIES.walker.breachDamage);
    expect(eventsOfType(ctxBreach.events, 'enemyBreached')[0]).toMatchObject({
      enemyId: 3, damage: ENEMIES.walker.breachDamage, coreHp: 100 - ENEMIES.walker.breachDamage,
    });
    expect(ctxBreach.state.scrap).toBe(0);
  });

  it('limb attack multipliers and stunned attackers work through real barricade combat', () => {
    const cases: Array<{ limbs: LimbSet; factor: number }> = [
      { limbs: { ...ALL_LIMBS }, factor: 1 },
      { limbs: { ...ALL_LIMBS, leftArm: false }, factor: 0.6 },
      { limbs: { leftArm: true, rightArm: true, leftLeg: false, rightLeg: false }, factor: 1 },
      { limbs: { leftArm: false, rightArm: false, leftLeg: false, rightLeg: false }, factor: 0.25 },
    ];
    for (const c of cases) {
      const barricade = makeBarricade(41, SMASH_BARRICADE_CELL, 110);
      const enemy = makeEnemy('walker', { id: 4, limbs: c.limbs });
      placeAdjacent(enemy, SMASH_BARRICADE_CELL, SMASH_APPROACH_CELL);
      const ctx = makeCombatCtx({ barricades: [barricade] }, [enemy]);
      ctx.run(1, DT);
      expect(barricade.hp).toBeCloseTo(110 - ENEMIES.walker.attackDamage * c.factor, 8);
    }

    // stunned enemy does not attack and attackTimer does not tick
    const barricade = makeBarricade(42, SMASH_BARRICADE_CELL, 110);
    const stunned = makeEnemy('walker', { id: 5, stunTimer: 1, attackTimer: 0.25, moveState: 'attacking' });
    placeAdjacent(stunned, SMASH_BARRICADE_CELL, SMASH_APPROACH_CELL);
    const ctx = makeCombatCtx({ barricades: [barricade] }, [stunned]);
    ctx.run(10, DT);
    expect(eventsOfType(ctx.events, 'barricadeHit')).toHaveLength(0);
    expect(barricade.hp).toBe(110);
    expect(stunned.moveState).toBe('stunned');
    expect(stunned.attackTimer).toBeCloseTo(0.25, 10);
  });

  it('destroying a barricade removes it, increments barricadesLost, clears attackers and rebuilds flow', () => {
    const barricade = makeBarricade(43, SMASH_BARRICADE_CELL, 10);
    const attacker = makeEnemy('walker', { id: 6 });
    placeAdjacent(attacker, SMASH_BARRICADE_CELL, SMASH_APPROACH_CELL);
    const ctx = makeCombatCtx({ barricades: [barricade] }, [attacker]);
    expect(nextCell(ctx.runtime.flowFields.walker, SMASH_APPROACH_CELL.x, SMASH_APPROACH_CELL.y)).toEqual(SMASH_BARRICADE_CELL);
    const oldFlow = ctx.runtime.flowFields.walker;
    ctx.run(1, DT);
    expect(eventsOfType(ctx.events, 'barricadeBroken')).toHaveLength(1);
    expect(ctx.state.barricades).toHaveLength(0);
    expect(ctx.state.stats.barricadesLost).toBe(1);
    expect(attacker.attackBarricadeId).toBeNull();
    expect(attacker.moveState).toBe('moving');
    expect(ctx.runtime.flowFields.walker).not.toBe(oldFlow);
    const fresh = computeFlowField([], 0, getEnemyFlowProfile('walker'));
    expect(Array.from(ctx.runtime.flowFields.walker.next)).toEqual(Array.from(fresh.next));
  });

  it('screamer pulses every 6s to enemies within 2.6 (+30% for 2.5s); stun pauses it', () => {
    const screamer = makeEnemy('screamer', {
      id: 10, x: 3.5, y: 3.5, speed: 0,
    });
    const near = makeEnemy('walker', { id: 11, x: 5.5, y: 3.5, speed: 0 });
    const edge = makeEnemy('walker', { id: 12, x: 3.5, y: 6.05, speed: 0 });
    const far = makeEnemy('walker', { id: 13, x: 6.2, y: 3.5, speed: 0 });
    const ctx = makeCombatCtx({}, [screamer, near, edge, far]);
    ctx.runtime.screamerTimers.set(10, 0.02);
    ctx.run(1, DT);
    expect(eventsOfType(ctx.events, 'scream')).toHaveLength(0);
    ctx.run(1, DT);
    const screams = eventsOfType(ctx.events, 'scream');
    expect(screams).toHaveLength(1);
    expect(screams[0]).toMatchObject({ enemyId: 10, x: 3.5, y: 3.5, radius: 2.6 });
    expect(ctx.runtime.screamerTimers.get(10)).toBeCloseTo(6, 10);
    for (const buffed of [screamer, near, edge]) {
      expect(buffed.hasteFactor).toBeCloseTo(0.3, 10);
      expect(buffed.hasteTimer).toBeGreaterThan(2.4);
      expect(buffed.hasteTimer).toBeLessThanOrEqual(2.5);
      expect(getLimbSpeedFactor(buffed)).toBeCloseTo(1.3, 10);
    }
    expect(far.hasteTimer).toBe(0);
    // 5.9s later still 1 scream; crossing 6s from reset triggers another
    ctx.run(354, DT);
    expect(eventsOfType(ctx.events, 'scream')).toHaveLength(1);
    ctx.run(12, DT);
    expect(eventsOfType(ctx.events, 'scream')).toHaveLength(2);

    // stunned screamer: no scream while stunned, timer paused; fires after stun ends
    const s2 = makeEnemy('screamer', { id: 20, x: 3.5, y: 3.5, speed: 0, stunTimer: 1 });
    const ctx2 = makeCombatCtx({}, [s2]);
    ctx2.runtime.screamerTimers.set(20, 0.01);
    ctx2.run(30, DT);
    expect(eventsOfType(ctx2.events, 'scream')).toHaveLength(0);
    expect(s2.moveState).toBe('stunned');
    expect(ctx2.runtime.screamerTimers.get(20)).toBeCloseTo(0.01, 10);
    ctx2.run(45, DT);
    expect(eventsOfType(ctx2.events, 'scream')).toHaveLength(1);
    expect(s2.hasteFactor).toBeCloseTo(0.3, 10);
  });

  it('heat zones tick while stunned, set burning, and expire cleanly', () => {
    const cell = FAR_PATH_CELL;
    const enemy = makeEnemy('walker', {
      id: 30, x: cell.x + 0.5, y: cell.y + 0.5, speed: 0, hp: 1000, maxHp: 1000, stunTimer: 10,
    });
    const ctx = makeCombatCtx({}, [enemy]);
    ctx.state.heatZones.push({
      id: 55, x: enemy.x, y: enemy.y, radius: 1.2, remaining: 1, totalDuration: 1, dps: 14, sourceLevel: 3,
    });
    ctx.runtime.zoneTickTimers.set(55, HEAT_ZONE_TICK_INTERVAL);
    ctx.run(16, DT);
    expect(enemy.burning).toBe(true);
    expect(enemy.moveState).toBe('stunned');
    expect(enemy.x).toBe(cell.x + 0.5);
    const firstTick = eventsOfType(ctx.events, 'damage').filter((e) => e.kind === 'residual');
    expect(firstTick).toHaveLength(1);
    expect(firstTick[0].damage).toBeCloseTo(3.5, 10);
    ctx.run(60, DT);
    expect(ctx.state.heatZones).toHaveLength(0);
    expect(enemy.burning).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* Wave transitions, events, saves                                     */
/* ------------------------------------------------------------------ */

describe('R1 waves, events and determinism', () => {
  it('campaign previews match buildWave and the 12-wave structure', () => {
    expect(CAMPAIGN_WAVES).toBe(12);
    expect(CAMPAIGN_BOSS_WAVES).toEqual([4, 8, 12]);
    for (let w = 1; w <= 12; w += 1) {
      const def = buildWave(w, false);
      const preview = getWavePreview(w, false);
      expect(preview.wave).toBe(w);
      expect(preview.name).toBe(def.name);
      expect(preview.total).toBe(def.entries.length);
      expect(preview.isBoss).toBe(isBossWave(w, false));
      expect(preview.isBoss).toBe([4, 8, 12].includes(w));
      expect(preview.items.reduce((s, i) => s + i.count, 0)).toBe(preview.total);
      expect(def.entries.some((e) => e.variant === 'maimed')).toBe(w >= 5);
      expect(def.entries.some((e) => e.type === 'screamer')).toBe(w >= 5);
      if (preview.isBoss) {
        expect(def.entries.filter((e) => e.type === 'colossus')).toHaveLength(1);
      }
    }
    expect(buildWave(1, false).entries.every((e) => e.type === 'walker')).toBe(true);
    expect(buildWave(2, false).entries.some((e) => e.type === 'runner')).toBe(true);
    expect(buildWave(3, false).entries.filter((e) => e.type === 'brute')).toHaveLength(2);
    expect(getWavePreview(1, false).name).toBe('첫 접촉');
    expect(getWavePreview(4, false).name).toBe('첫 거대체');
    expect(getWavePreview(12, false).name).toBe('마지막 열기');
  });

  it('wave 12 clear enters victory and emits waveClear + victory', () => {
    const game = prepGame(401, 500);
    game.state.wave = 12;
    expect(game.startWave().ok).toBe(true);
    game.drainEvents();
    expect(game.state.wave).toBe(12);
    expect(game.state.phase).toBe('combat');
    expect(game.getUpcomingWave().isBoss).toBe(true);
    const rt = game.state.waveRuntime!;
    rt.entries = [];
    rt.nextIndex = 0;
    rt.total = 0;
    const scrapBefore = game.state.scrap;
    game.update(DT);
    expect(game.state.phase).toBe('victory');
    expect(game.state.wave).toBe(12);
    expect(game.state.scrap).toBe(scrapBefore + 160);
    expect(game.toSave()).toBeNull();
    const ev = game.drainEvents();
    expect(ev.map((e) => e.type)).toEqual(['waveClear', 'victory']);
    expect(ev[0]).toEqual({ type: 'waveClear', wave: 12, reward: 160, nextWave: null });
    expect(ev[1]).toEqual({ type: 'victory', wave: 12 });
  });

  it('victory -> continueEndless -> save -> wave 13 clear -> wave 14 endless prep', () => {
    const game = prepGame(402, 500);
    game.state.wave = 12;
    game.startWave();
    game.drainEvents();
    const rt = game.state.waveRuntime!;
    rt.entries = [];
    rt.nextIndex = 0;
    rt.total = 0;
    game.update(DT);
    expect(game.state.phase).toBe('victory');
    expect(game.toSave()).toBeNull();
    expect(game.startWave()).toMatchObject({ ok: false, reason: 'wrong_phase' });
    expect(game.useAbility('flare', { x: 5, y: 5 })).toMatchObject({ ok: false, reason: 'not_combat' });

    const cont = game.continueEndless();
    expect(cont).toEqual({ ok: true });
    expect(game.state.phase).toBe('prep');
    expect(game.state.endless).toBe(true);
    expect(game.state.wave).toBe(13);
    expect(game.state.wave).toBe(ENDLESS_START_WAVE);
    expect(game.continueEndless()).toMatchObject({ ok: false, reason: 'wrong_phase' });
    const save = game.toSave();
    expect(save).not.toBeNull();
    expect(isValidRunSave(save)).toBe(true);
    expect(save).toMatchObject({ version: 1, wave: 13, endless: true });

    expect(game.startWave().ok).toBe(true);
    game.drainEvents();
    const rt13 = game.state.waveRuntime!;
    rt13.entries = [];
    rt13.nextIndex = 0;
    rt13.total = 0;
    game.update(DT);
    expect(game.state.phase).toBe('prep');
    expect(game.state.wave).toBe(14);
    expect(game.state.endless).toBe(true);
    expect(eventsOfType(game.drainEvents(), 'waveClear')).toEqual([
      { type: 'waveClear', wave: 13, reward: 170, nextWave: 14 },
    ]);
  });

  it('base HP reaching exactly 0 through breaches triggers defeat once and clears the field', () => {
    const game = prepGame(403, 500);
    game.placeBarricade({ x: 10, y: 8 });
    beginSandbox(game);
    game.state.base.hp = 5;
    const c = BREACH_CELLS[0];
    game.state.enemies.push(
      makeEnemy('walker', { id: 9501, x: c.x + 0.5, y: c.y + 0.5, speed: 0 }),
    );
    game.drainEvents();
    game.update(DT);
    expect(game.state.phase).toBe('combat');
    expect(game.state.base.hp).toBe(1);
    expect(eventsOfType(game.drainEvents(), 'enemyBreached')).toHaveLength(1);
    game.state.enemies.push(
      makeEnemy('walker', { id: 9502, x: c.x + 0.5, y: c.y + 0.5, speed: 0 }),
    );
    game.drainEvents();
    game.update(DT);
    expect(game.state.phase).toBe('defeat');
    expect(game.state.base.hp).toBe(0);
    expect(game.state.enemies).toEqual([]);
    expect(game.state.waveRuntime).toBeNull();
    expect(game.toSave()).toBeNull();
    const ev = game.drainEvents();
    expect(ev.map((e) => e.type)).toEqual(['enemyBreached', 'defeat']);
    expect(ev[0]).toMatchObject({ enemyId: 9502, damage: 4, coreHp: 0 });
    expect(ev[1]).toMatchObject({ type: 'defeat', wave: 1 });
    // terminal: updates do nothing
    const t = game.state.totalTime;
    game.update(10);
    expect(game.state.totalTime).toBe(t);
    expect(game.drainEvents()).toEqual([]);
  });

  it('drainEvents returns a defensive copy and clears the queue', () => {
    const game = prepGame(404, 500);
    game.placeBarricade({ x: 10, y: 8 });
    const b = game.state.barricades[0];
    game.upgradeBarricade(b.id);
    const first = game.drainEvents();
    expect(first.map((e) => e.type)).toEqual(['barricadeBuilt', 'barricadeUpgraded']);
    expect(game.drainEvents()).toEqual([]);
    first.push({ type: 'victory', wave: 99 });
    first.length = 0;
    expect(game.drainEvents()).toEqual([]);
    expect(game.drainEvents()).not.toBe(game.drainEvents());
  });

  it('determinism: same seed and inputs produce identical state/events, and save/resume stays deterministic', () => {
    const play = () => {
      const game = prepGame(414, 2000);
      buildTowerTo(game, 6, 'pistol', 2);
      buildTowerTo(game, 8, 'mg', 2);
      game.placeBarricade({ x: 10, y: 8 });
      const events = game.drainEvents();
      const runWave = (): void => {
        game.startWave();
        events.push(...game.drainEvents());
        let t = 0;
        while (game.state.phase === 'combat' && t < 90) {
          if (game.state.abilities.cooldown.overdrive <= 0) {
            game.useAbility('overdrive');
            events.push(...game.drainEvents());
          }
          if (game.state.abilities.cooldown.flare <= 0 && game.state.enemies.length > 0) {
            const e = game.state.enemies[0];
            game.useAbility('flare', { x: e.x, y: e.y });
            events.push(...game.drainEvents());
          }
          game.update(1 / 30);
          t += 1 / 30;
          events.push(...game.drainEvents());
        }
      };
      runWave();
      runWave();
      return { game, events };
    };
    const a = play();
    const b = play();
    expect(a.game.state).toEqual(b.game.state);
    expect(a.events).toEqual(b.events);

    // save after wave 1 and resume to match uninterrupted run
    const interrupted = prepGame(414, 2000);
    buildTowerTo(interrupted, 6, 'pistol', 2);
    buildTowerTo(interrupted, 8, 'mg', 2);
    interrupted.placeBarricade({ x: 10, y: 8 });
    interrupted.drainEvents();
    const firstWave = (g: Game): void => {
      g.startWave();
      g.drainEvents();
      let t = 0;
      while (g.state.phase === 'combat' && t < 90) {
        if (g.state.abilities.cooldown.overdrive <= 0) {
          g.useAbility('overdrive');
          g.drainEvents();
        }
        if (g.state.abilities.cooldown.flare <= 0 && g.state.enemies.length > 0) {
          const e = g.state.enemies[0];
          g.useAbility('flare', { x: e.x, y: e.y });
          g.drainEvents();
        }
        g.update(1 / 30);
        t += 1 / 30;
        g.drainEvents();
      }
    };
    firstWave(interrupted);
    expect(interrupted.state.phase).toBe('prep');
    const save = interrupted.toSave()!;
    const resumed = Game.fromSave(JSON.parse(JSON.stringify(save)));
    resumed.drainEvents();
    firstWave(resumed);
    expect(resumed.state).toEqual(a.game.state);
  });
});

/* ------------------------------------------------------------------ */
/* Findings regression (round 2)                                       */
/* ------------------------------------------------------------------ */

describe('R1 findings regression', () => {
  it('R1-03: fortify Lv1 rounds 110 * 1.15 = 126.5 up to 127 per SPEC 5/7', () => {
    expect(getBarricadeMaxHp(1, 1)).toBe(127);
    const game = prepGame(431, 500);
    game.placeBarricade({ x: 10, y: 8 });
    const b = game.state.barricades[0];
    expect(b.maxHp).toBe(110);
    expect(game.upgradeBase('fortify').ok).toBe(true);
    expect(b.maxHp).toBe(127);
  });

  it('R1-03 boundary: all 16 tier x fortify combinations use exact half-up rounding', () => {
    const nums = [100, 115, 130, 150];
    for (const tier of [1, 2, 3, 4] as const) {
      const base = BARRICADE_TIERS[tier].maxHp;
      nums.forEach((num, fortify) => {
        const expected = Math.floor((base * num + 50) / 100);
        expect(getBarricadeMaxHp(tier, fortify), `tier ${tier} fortify ${fortify}`).toBe(expected);
      });
    }
    expect(BARRICADE_TIERS[1].maxHp * 115 / 100).toBeCloseTo(126.5, 10);
    expect(getBarricadeMaxHp(1, 1)).toBe(127);
    expect(getBarricadeMaxHp(2, 1)).toBe(276);
    expect(getBarricadeMaxHp(3, 1)).toBe(552);
    expect(getBarricadeMaxHp(4, 1)).toBe(1035);
  });

  it('R1-04: a spawned screamer screams 6s after spawn (timer must run before entering the grid)', () => {
    const game = Game.newGame(432);
    game.startWave();
    game.drainEvents();
    const rt = game.state.waveRuntime!;
    rt.entries = [
      {
        at: 0, type: 'screamer', variant: 'normal',
        hpMultiplier: 1000, speedMultiplier: 1, rewardMultiplier: 1,
      },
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
    expect(firstScreamTime).toBeGreaterThan(0);
    expect(firstScreamTime).toBeLessThanOrEqual(6 + 0.05);
  });

  it('R1-04 boundary: spawned screamers keep a 6s cadence (6s, 12s) and stun pauses the countdown outside the grid', () => {
    const game = Game.newGame(433);
    game.startWave();
    game.drainEvents();
    const rt = game.state.waveRuntime!;
    rt.entries = [{
      at: 0, type: 'screamer', variant: 'normal',
      hpMultiplier: 1000, speedMultiplier: 1, rewardMultiplier: 1,
    }];
    rt.nextIndex = 0;
    rt.elapsed = 0;
    rt.total = 1;
    const screamTimes: number[] = [];
    for (let i = 0; i < 60 * 14; i += 1) {
      game.update(1 / 60);
      const evs = game.drainEvents();
      for (const e of evs) {
        if (e.type === 'scream') screamTimes.push(game.state.totalTime);
      }
    }
    expect(screamTimes.length).toBeGreaterThanOrEqual(2);
    expect(screamTimes[0]).toBeGreaterThanOrEqual(5.95);
    expect(screamTimes[0]).toBeLessThanOrEqual(6.05);
    expect(screamTimes[1] - screamTimes[0]).toBeGreaterThanOrEqual(5.95);
    expect(screamTimes[1] - screamTimes[0]).toBeLessThanOrEqual(6.05);

    // stunned while still outside the grid: no scream and timer stays frozen
    const outside = makeEnemy('screamer', { id: 51, x: 5.5, y: -0.7, stunTimer: 1 });
    const ctx = makeCombatCtx({}, [outside]);
    ctx.runtime.screamerTimers.set(51, 0.01);
    ctx.run(30, DT); // 0.5s of stun
    expect(eventsOfType(ctx.events, 'scream')).toHaveLength(0);
    expect(outside.moveState).toBe('stunned');
    expect(ctx.runtime.screamerTimers.get(51)).toBeCloseTo(0.01, 10);
    ctx.run(40, DT); // stun elapsed -> pending scream fires
    expect(eventsOfType(ctx.events, 'scream')).toHaveLength(1);
  });
});
