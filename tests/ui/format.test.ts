import { describe, expect, it } from 'vitest';
import {
  ABILITY_DEFS,
  ABILITY_ORDER,
  BARRICADE_TIERS,
  BASE_TRACKS,
  BASE_UPGRADES,
  ENEMIES,
  ENEMY_TYPES,
  FORTIFY_BARRICADE_MULT,
  FORTIFY_CORE_BONUS,
  TOWERS,
  getBarricadeMaxHp,
  getCoreMaxHp,
  getDefenderCount,
  getTowerLevelDef,
} from '../../src/game/config';
import type {
  AbilityId,
  Barricade,
  BaseState,
  BaseTrack,
  EnemyType,
  GamePhase,
  GameState,
  SpawnEntry,
  Tower,
  WaveCompositionItem,
  WavePreview,
  WaveRuntime,
} from '../../src/game/types';
import {
  BASE_HOTKEY,
  CRITICAL_HP_RATIO,
  MAX_BASE_LEVEL,
  MAX_UPGRADE_LEVEL,
  TOOL_HOTKEYS,
  TOOL_ORDER,
  clamp,
  formatBestWave,
  formatCooldown,
  formatDuration,
  formatInt,
  formatMaimed,
  formatStat,
  formatWaveNumber,
  getAbilityViews,
  getBarricadeUpgradeView,
  getBaseTrackView,
  getBaseTrackViews,
  getShelterSummary,
  getToolInfos,
  getTowerUpgradeView,
  isCriticalHp,
  phaseLabel,
  ratio,
  repairAllCost,
  sellRefund,
  summarizeWavePreview,
  summarizeWaveRuntime,
  toolCost,
  toolLabel,
  toolLockReason,
  towerStatLine,
  type AbilityView,
} from '../../src/ui/format';
import type { UiState } from '../../src/ui/types';

/* ------------------------------------------------------------------ */
/* Fixtures                                                            */
/* ------------------------------------------------------------------ */

function makeBarricade(overrides: Partial<Barricade> = {}): Barricade {
  return {
    id: 1,
    tier: 1,
    cell: { x: 2, y: 3 },
    x: 2.5,
    y: 3.5,
    hp: 110,
    maxHp: 110,
    totalInvested: 20,
    ...overrides,
  };
}

function makeTower(overrides: Partial<Tower> = {}): Tower {
  return {
    id: 1,
    type: 'pistol',
    level: 1,
    padIndex: 0,
    cell: { x: 4, y: 4 },
    x: 4.5,
    y: 4.5,
    cooldown: 0,
    targetId: null,
    angle: 0,
    ramp: 0,
    totalInvested: 60,
    ...overrides,
  };
}

function makeBase(
  levels: Partial<Record<BaseTrack, number>> = {},
  hp = 100,
  maxHp = 100,
): BaseState {
  return {
    hp,
    maxHp,
    levels: { fortify: 0, armory: 0, survivors: 0, ...levels },
  };
}

function makeBaseWithLevel(track: BaseTrack, level: number): BaseState {
  const levels: Record<BaseTrack, number> = { fortify: 0, armory: 0, survivors: 0 };
  levels[track] = level;
  return { hp: 100, maxHp: 100, levels };
}

function toolState(scrap: number, armory: number): Pick<GameState, 'scrap' | 'base'> {
  return { scrap, base: makeBase({ armory }) };
}

function abilityState(
  phase: GamePhase,
  cooldown: Partial<Record<AbilityId, number>> = {},
  overdriveTimer = 0,
): Pick<GameState, 'phase' | 'abilities'> {
  return {
    phase,
    abilities: {
      cooldown: { flare: cooldown.flare ?? 0, overdrive: cooldown.overdrive ?? 0 },
      overdriveTimer,
    },
  };
}

function abilityUi(activeAbility: AbilityId | null): Pick<UiState, 'activeAbility'> {
  return { activeAbility };
}

function viewFor(views: AbilityView[], id: AbilityId): AbilityView {
  const view = views.find((item) => item.id === id);
  if (!view) throw new Error(`Missing ability view: ${id}`);
  return view;
}

type PreviewInput = Pick<WavePreview, 'wave' | 'name' | 'isBoss' | 'total' | 'items'>;

function makePreview(overrides: Partial<PreviewInput> = {}): PreviewInput {
  return {
    wave: 1,
    name: '첫 접촉',
    isBoss: false,
    total: 0,
    items: [],
    ...overrides,
  };
}

function makeSpawnEntry(
  type: EnemyType,
  variant: SpawnEntry['variant'] = 'normal',
): SpawnEntry {
  return {
    at: 0,
    type,
    variant,
    hpMultiplier: 1,
    speedMultiplier: 1,
    rewardMultiplier: 1,
  };
}

function makeRuntime(overrides: Partial<WaveRuntime> = {}): WaveRuntime {
  return {
    wave: 1,
    name: '첫 접촉',
    isBoss: false,
    entries: [],
    nextIndex: 0,
    elapsed: 0,
    total: 0,
    killed: 0,
    breached: 0,
    ...overrides,
  };
}

/* ------------------------------------------------------------------ */
/* Constants                                                           */
/* ------------------------------------------------------------------ */

describe('format constants', () => {
  it('exposes the documented thresholds and levels', () => {
    expect(CRITICAL_HP_RATIO).toBe(0.3);
    expect(MAX_UPGRADE_LEVEL).toBe(4);
    expect(MAX_BASE_LEVEL).toBe(3);
  });

  it('defines tool order, hotkeys and base hotkey', () => {
    expect(TOOL_ORDER).toEqual(['barricade', 'pistol', 'mg', 'grenade']);
    expect(TOOL_HOTKEYS).toEqual({ barricade: '1', pistol: '2', mg: '3', grenade: '4' });
    expect(BASE_HOTKEY).toBe('5');
  });
});

/* ------------------------------------------------------------------ */
/* clamp / ratio / isCriticalHp                                        */
/* ------------------------------------------------------------------ */

describe('clamp', () => {
  it('returns the value when inside the range', () => {
    expect(clamp(5, 0, 10)).toBe(5);
    expect(clamp(0, 0, 1)).toBe(0);
    expect(clamp(1, 0, 1)).toBe(1);
    expect(clamp(0.7, 0, 1)).toBe(0.7);
  });

  it('clamps below min and above max', () => {
    expect(clamp(-1, 0, 10)).toBe(0);
    expect(clamp(11, 0, 10)).toBe(10);
    expect(clamp(-0.01, 0, 1)).toBe(0);
    expect(clamp(1.01, 0, 1)).toBe(1);
  });

  it('falls back to min for non-finite input', () => {
    expect(clamp(Number.NaN, 2, 5)).toBe(2);
    expect(clamp(Number.POSITIVE_INFINITY, 2, 5)).toBe(2);
    expect(clamp(Number.NEGATIVE_INFINITY, 2, 5)).toBe(2);
    expect(clamp(Number.NaN, 0, 1)).toBe(0);
  });
});

describe('ratio', () => {
  it('computes a 0..1 ratio', () => {
    expect(ratio(50, 100)).toBe(0.5);
    expect(ratio(1, 4)).toBe(0.25);
    expect(ratio(0, 100)).toBe(0);
    expect(ratio(100, 100)).toBe(1);
  });

  it('clamps above 1 and below 0', () => {
    expect(ratio(150, 100)).toBe(1);
    expect(ratio(-10, 100)).toBe(0);
  });

  it('returns 0 for zero or negative max', () => {
    expect(ratio(10, 0)).toBe(0);
    expect(ratio(0, 0)).toBe(0);
    expect(ratio(10, -5)).toBe(0);
  });

  it('returns 0 for non-finite inputs', () => {
    expect(ratio(Number.NaN, 100)).toBe(0);
    expect(ratio(10, Number.NaN)).toBe(0);
    expect(ratio(Number.POSITIVE_INFINITY, 100)).toBe(0);
    expect(ratio(10, Number.POSITIVE_INFINITY)).toBe(0);
    expect(ratio(Number.NEGATIVE_INFINITY, 100)).toBe(0);
  });
});

describe('isCriticalHp', () => {
  it('flags hp at or below 30% of max', () => {
    expect(isCriticalHp(30, 100)).toBe(true);
    expect(isCriticalHp(29.9, 100)).toBe(true);
    expect(isCriticalHp(300, 1000)).toBe(true);
    expect(isCriticalHp(301, 1000)).toBe(false);
    expect(isCriticalHp(31, 100)).toBe(false);
    expect(isCriticalHp(100, 100)).toBe(false);
  });

  it('treats zero hp as critical', () => {
    expect(isCriticalHp(0, 100)).toBe(true);
    expect(isCriticalHp(-5, 100)).toBe(true);
  });

  it('returns false for zero or negative max', () => {
    expect(isCriticalHp(100, 0)).toBe(false);
    expect(isCriticalHp(0, 0)).toBe(false);
    expect(isCriticalHp(10, -10)).toBe(false);
  });

  it('returns false for non-finite inputs', () => {
    expect(isCriticalHp(Number.NaN, 100)).toBe(false);
    expect(isCriticalHp(10, Number.NaN)).toBe(false);
    expect(isCriticalHp(50, Number.POSITIVE_INFINITY)).toBe(false);
    expect(isCriticalHp(Number.NEGATIVE_INFINITY, 100)).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* Number formatting                                                   */
/* ------------------------------------------------------------------ */

describe('formatInt', () => {
  it('formats integers with thousands separators', () => {
    expect(formatInt(0)).toBe('0');
    expect(formatInt(7)).toBe('7');
    expect(formatInt(999)).toBe('999');
    expect(formatInt(1000)).toBe('1,000');
    expect(formatInt(12345)).toBe('12,345');
    expect(formatInt(1234567)).toBe('1,234,567');
  });

  it('formats negative numbers with a leading minus', () => {
    expect(formatInt(-1000)).toBe('-1,000');
    expect(formatInt(-1234567)).toBe('-1,234,567');
  });

  it('rounds to the nearest integer', () => {
    expect(formatInt(999.6)).toBe('1,000');
    expect(formatInt(2.4)).toBe('2');
    expect(formatInt(-0.6)).toBe('-1');
    expect(formatInt(-0.4)).toBe('0');
  });

  it('returns "0" for non-finite values', () => {
    expect(formatInt(Number.NaN)).toBe('0');
    expect(formatInt(Number.POSITIVE_INFINITY)).toBe('0');
    expect(formatInt(Number.NEGATIVE_INFINITY)).toBe('0');
  });
});

describe('formatStat', () => {
  it('drops trailing zeros', () => {
    expect(formatStat(6)).toBe('6');
    expect(formatStat(100)).toBe('100');
    expect(formatStat(0)).toBe('0');
    expect(formatStat(5.5)).toBe('5.5');
    expect(formatStat(2.5)).toBe('2.5');
  });

  it('keeps up to two decimal places', () => {
    expect(formatStat(5.25)).toBe('5.25');
    expect(formatStat(0.85)).toBe('0.85');
    expect(formatStat(3.8)).toBe('3.8');
    expect(formatStat(0.1)).toBe('0.1');
  });

  it('rounds to two decimals', () => {
    expect(formatStat(5.256)).toBe('5.26');
    expect(formatStat(2.346)).toBe('2.35');
    expect(formatStat(1.004)).toBe('1');
    expect(formatStat(0.105)).toBe('0.1');
  });

  it('returns "0" for non-finite values', () => {
    expect(formatStat(Number.NaN)).toBe('0');
    expect(formatStat(Number.POSITIVE_INFINITY)).toBe('0');
    expect(formatStat(Number.NEGATIVE_INFINITY)).toBe('0');
  });
});

describe('formatDuration', () => {
  it('formats mm:ss below one hour', () => {
    expect(formatDuration(0)).toBe('00:00');
    expect(formatDuration(5)).toBe('00:05');
    expect(formatDuration(59)).toBe('00:59');
    expect(formatDuration(60)).toBe('01:00');
    expect(formatDuration(61)).toBe('01:01');
    expect(formatDuration(3599)).toBe('59:59');
  });

  it('formats h:mm:ss from one hour upward', () => {
    expect(formatDuration(3600)).toBe('1:00:00');
    expect(formatDuration(3661)).toBe('1:01:01');
    expect(formatDuration(7325)).toBe('2:02:05');
    expect(formatDuration(36000)).toBe('10:00:00');
  });

  it('floors fractional seconds', () => {
    expect(formatDuration(59.9)).toBe('00:59');
    expect(formatDuration(60.1)).toBe('01:00');
    expect(formatDuration(0.5)).toBe('00:00');
  });

  it('clamps negative and non-finite values to zero', () => {
    expect(formatDuration(-1)).toBe('00:00');
    expect(formatDuration(-3600)).toBe('00:00');
    expect(formatDuration(Number.NaN)).toBe('00:00');
    expect(formatDuration(Number.POSITIVE_INFINITY)).toBe('00:00');
    expect(formatDuration(Number.NEGATIVE_INFINITY)).toBe('00:00');
  });
});

describe('formatCooldown', () => {
  it('formats one decimal place', () => {
    expect(formatCooldown(0)).toBe('0.0');
    expect(formatCooldown(34.24)).toBe('34.2');
    expect(formatCooldown(34.26)).toBe('34.3');
    expect(formatCooldown(12.34)).toBe('12.3');
    expect(formatCooldown(35)).toBe('35.0');
    expect(formatCooldown(3.5)).toBe('3.5');
  });

  it('rounds up across integer boundaries', () => {
    expect(formatCooldown(9.99)).toBe('10.0');
    expect(formatCooldown(2.96)).toBe('3.0');
    expect(formatCooldown(0.06)).toBe('0.1');
    expect(formatCooldown(0.04)).toBe('0.0');
  });

  it('clamps negative and non-finite values to zero', () => {
    expect(formatCooldown(-5)).toBe('0.0');
    expect(formatCooldown(Number.NaN)).toBe('0.0');
    expect(formatCooldown(Number.POSITIVE_INFINITY)).toBe('0.0');
    expect(formatCooldown(Number.NEGATIVE_INFINITY)).toBe('0.0');
  });
});

/* ------------------------------------------------------------------ */
/* Tools                                                               */
/* ------------------------------------------------------------------ */

describe('toolLabel', () => {
  it('returns Korean labels for every tool', () => {
    expect(toolLabel('barricade')).toBe('바리게이트');
    expect(toolLabel('pistol')).toBe(TOWERS.pistol.label);
    expect(toolLabel('pistol')).toBe('권총감시탑');
    expect(toolLabel('mg')).toBe('기관총포탑');
    expect(toolLabel('grenade')).toBe('유탄발사기');
  });
});

describe('toolCost', () => {
  it('matches the config build costs (20 / 60 / 140 / 260)', () => {
    expect(toolCost('barricade')).toBe(20);
    expect(toolCost('pistol')).toBe(60);
    expect(toolCost('mg')).toBe(140);
    expect(toolCost('grenade')).toBe(260);
    expect(toolCost('barricade')).toBe(BARRICADE_TIERS[1].cost);
    for (const type of ['pistol', 'mg', 'grenade'] as const) {
      expect(toolCost(type)).toBe(TOWERS[type].levels[0].cost);
    }
  });
});

describe('toolLockReason', () => {
  it('never locks the barricade', () => {
    for (const armory of [0, 1, 2, 3]) {
      expect(toolLockReason('barricade', { base: makeBase({ armory }) })).toBeNull();
    }
  });

  it('never locks the pistol (armory Lv0)', () => {
    for (const armory of [0, 1, 2, 3]) {
      expect(toolLockReason('pistol', { base: makeBase({ armory }) })).toBeNull();
    }
  });

  it('gates the mg behind armory Lv1', () => {
    expect(toolLockReason('mg', { base: makeBase({ armory: 0 }) })).toBe('무기고 Lv1 필요');
    expect(toolLockReason('mg', { base: makeBase({ armory: 1 }) })).toBeNull();
    expect(toolLockReason('mg', { base: makeBase({ armory: 2 }) })).toBeNull();
  });

  it('gates the grenade launcher behind armory Lv2', () => {
    expect(toolLockReason('grenade', { base: makeBase({ armory: 0 }) })).toBe('무기고 Lv2 필요');
    expect(toolLockReason('grenade', { base: makeBase({ armory: 1 }) })).toBe('무기고 Lv2 필요');
    expect(toolLockReason('grenade', { base: makeBase({ armory: 2 }) })).toBeNull();
    expect(toolLockReason('grenade', { base: makeBase({ armory: 3 }) })).toBeNull();
  });

  it('falls back to armory level 0 when base is missing at runtime', () => {
    const state = { base: undefined } as unknown as Pick<GameState, 'base'>;
    expect(toolLockReason('barricade', state)).toBeNull();
    expect(toolLockReason('pistol', state)).toBeNull();
    expect(toolLockReason('mg', state)).toBe('무기고 Lv1 필요');
    expect(toolLockReason('grenade', state)).toBe('무기고 Lv2 필요');
  });
});

describe('getToolInfos', () => {
  it('returns tools in order with labels, costs and hotkeys', () => {
    const infos = getToolInfos(toolState(0, 0));
    expect(infos.map((info) => info.tool)).toEqual(['barricade', 'pistol', 'mg', 'grenade']);
    expect(infos.map((info) => info.label)).toEqual([
      '바리게이트',
      '권총감시탑',
      '기관총포탑',
      '유탄발사기',
    ]);
    expect(infos.map((info) => info.cost)).toEqual([20, 60, 140, 260]);
    expect(infos.map((info) => info.hotkey)).toEqual(['1', '2', '3', '4']);
  });

  it('marks mg and grenade locked at armory Lv0 while barricade/pistol stay open', () => {
    const infos = getToolInfos(toolState(1000, 0));
    const byTool = Object.fromEntries(infos.map((info) => [info.tool, info]));
    expect(byTool.barricade.locked).toBe(false);
    expect(byTool.barricade.lockReason).toBeNull();
    expect(byTool.pistol.locked).toBe(false);
    expect(byTool.pistol.lockReason).toBeNull();
    expect(byTool.mg.locked).toBe(true);
    expect(byTool.mg.lockReason).toBe('무기고 Lv1 필요');
    expect(byTool.grenade.locked).toBe(true);
    expect(byTool.grenade.lockReason).toBe('무기고 Lv2 필요');
  });

  it('unlocks mg at armory Lv1 and everything at armory Lv2', () => {
    const armory1 = Object.fromEntries(
      getToolInfos(toolState(1000, 1)).map((info) => [info.tool, info]),
    );
    expect(armory1.mg.locked).toBe(false);
    expect(armory1.grenade.locked).toBe(true);

    const armory2 = Object.fromEntries(
      getToolInfos(toolState(1000, 2)).map((info) => [info.tool, info]),
    );
    expect(armory2.mg.locked).toBe(false);
    expect(armory2.grenade.locked).toBe(false);
    expect(armory2.barricade.locked).toBe(false);
    expect(armory2.pistol.locked).toBe(false);
  });

  it('checks affordability against each cost threshold', () => {
    const at = (scrap: number): Record<string, boolean> =>
      Object.fromEntries(getToolInfos(toolState(scrap, 0)).map((info) => [info.tool, info.affordable]));

    expect(at(0)).toEqual({ barricade: false, pistol: false, mg: false, grenade: false });
    expect(at(19)).toEqual({ barricade: false, pistol: false, mg: false, grenade: false });
    expect(at(20)).toEqual({ barricade: true, pistol: false, mg: false, grenade: false });
    expect(at(59)).toEqual({ barricade: true, pistol: false, mg: false, grenade: false });
    expect(at(60)).toEqual({ barricade: true, pistol: true, mg: false, grenade: false });
    expect(at(139)).toEqual({ barricade: true, pistol: true, mg: false, grenade: false });
    expect(at(140)).toEqual({ barricade: true, pistol: true, mg: true, grenade: false });
    expect(at(259)).toEqual({ barricade: true, pistol: true, mg: true, grenade: false });
    expect(at(260)).toEqual({ barricade: true, pistol: true, mg: true, grenade: true });
  });

  it('reports affordability independently of lock state', () => {
    const infos = getToolInfos(toolState(1000, 0));
    const grenade = infos.find((info) => info.tool === 'grenade');
    expect(grenade?.locked).toBe(true);
    expect(grenade?.affordable).toBe(true);
  });

  it('treats missing scrap as 0 and missing base as armory Lv0', () => {
    const state = { scrap: undefined, base: undefined } as unknown as Pick<GameState, 'scrap' | 'base'>;
    const infos = getToolInfos(state);
    expect(infos.every((info) => info.affordable === false)).toBe(true);
    expect(infos.find((info) => info.tool === 'barricade')?.locked).toBe(false);
    expect(infos.find((info) => info.tool === 'mg')?.locked).toBe(true);
    expect(infos.find((info) => info.tool === 'grenade')?.locked).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* Economy                                                             */
/* ------------------------------------------------------------------ */

describe('sellRefund', () => {
  it('returns floor(totalInvested * 0.5)', () => {
    expect(sellRefund(20)).toBe(10);
    expect(sellRefund(60)).toBe(30);
    expect(sellRefund(140)).toBe(70);
    expect(sellRefund(260)).toBe(130);
  });

  it('floors odd and fractional values', () => {
    expect(sellRefund(35)).toBe(17);
    expect(sellRefund(1)).toBe(0);
    expect(sellRefund(3)).toBe(1);
    expect(sellRefund(21)).toBe(10);
    expect(sellRefund(55)).toBe(27);
    expect(sellRefund(255)).toBe(127);
    expect(sellRefund(0.5)).toBe(0);
  });

  it('returns 0 for zero, negative and non-finite values', () => {
    expect(sellRefund(0)).toBe(0);
    expect(sellRefund(-20)).toBe(0);
    expect(sellRefund(Number.NaN)).toBe(0);
    expect(sellRefund(Number.POSITIVE_INFINITY)).toBe(0);
    expect(sellRefund(Number.NEGATIVE_INFINITY)).toBe(0);
  });
});

describe('repairAllCost', () => {
  it('returns 0 when there is nothing to repair', () => {
    expect(repairAllCost([])).toBe(0);
    expect(repairAllCost([makeBarricade({ hp: 110, maxHp: 110 })])).toBe(0);
  });

  it('ignores over-healed barricades', () => {
    expect(repairAllCost([makeBarricade({ hp: 150, maxHp: 110 })])).toBe(0);
  });

  it('charges 1 scrap for a single 20 hp deficit (floating-point safe)', () => {
    expect(repairAllCost([makeBarricade({ hp: 90, maxHp: 110 })])).toBe(1);
    expect(repairAllCost([makeBarricade({ hp: 70, maxHp: 110 })])).toBe(2); // 40 hp -> 2.0
    expect(repairAllCost([makeBarricade({ hp: 50, maxHp: 110 })])).toBe(3); // 60 hp -> 3.0
    expect(repairAllCost([makeBarricade({ hp: 10, maxHp: 110 })])).toBe(5); // 100 hp -> 5.0
  });

  it('rounds up any fractional scrap cost', () => {
    expect(repairAllCost([makeBarricade({ hp: 89, maxHp: 110 })])).toBe(2); // 21 hp -> 1.05
    expect(repairAllCost([makeBarricade({ hp: 91, maxHp: 110 })])).toBe(1); // 19 hp -> 0.95
    expect(repairAllCost([makeBarricade({ hp: 109, maxHp: 110 })])).toBe(1); // 1 hp -> 0.05
    expect(repairAllCost([makeBarricade({ hp: 69, maxHp: 110 })])).toBe(3); // 41 hp -> 2.05
    expect(repairAllCost([makeBarricade({ hp: 0, maxHp: 110 })])).toBe(6); // 110 hp -> 5.5
  });

  it('sums deficits across barricades before rounding up once', () => {
    const twoHalves = repairAllCost([
      makeBarricade({ hp: 100, maxHp: 110 }), // 10 hp
      makeBarricade({ hp: 100, maxHp: 110 }), // 10 hp -> total 20 -> 1
    ]);
    expect(twoHalves).toBe(1);

    const mixed = repairAllCost([
      makeBarricade({ hp: 150, maxHp: 110 }), // over-healed, ignored
      makeBarricade({ hp: 110, maxHp: 110 }), // full, ignored
      makeBarricade({ hp: 98, maxHp: 110 }), // 12 hp
      makeBarricade({ hp: 97, maxHp: 110 }), // 13 hp -> total 25 -> 1.25 -> 2
    ]);
    expect(mixed).toBe(2);

    const three = repairAllCost([
      makeBarricade({ hp: 104, maxHp: 110 }), // 6
      makeBarricade({ hp: 105, maxHp: 110 }), // 5
      makeBarricade({ hp: 100, maxHp: 110 }), // 10 -> total 21 -> 1.05 -> 2
    ]);
    expect(three).toBe(2);
  });

  it('handles fractional deficits', () => {
    // 10.5 hp missing -> 0.525 scrap -> 1
    expect(repairAllCost([makeBarricade({ hp: 100, maxHp: 110.5 })])).toBe(1);
    // 20.5 hp missing -> 1.025 scrap -> 2
    expect(repairAllCost([makeBarricade({ hp: 100, maxHp: 120.5 })])).toBe(2);
  });

  it('ignores non-finite deficits defensively', () => {
    expect(repairAllCost([makeBarricade({ hp: Number.NaN, maxHp: 110 })])).toBe(0);
    expect(repairAllCost([makeBarricade({ hp: 0, maxHp: Number.POSITIVE_INFINITY })])).toBe(0);
    expect(repairAllCost([makeBarricade({ hp: Number.NEGATIVE_INFINITY, maxHp: 110 })])).toBe(0);
    expect(
      repairAllCost([
        makeBarricade({ hp: Number.NaN, maxHp: 110 }),
        makeBarricade({ hp: 90, maxHp: 110 }), // 20 hp -> 1
      ]),
    ).toBe(1);
  });
});

/* ------------------------------------------------------------------ */
/* Barricade upgrades                                                  */
/* ------------------------------------------------------------------ */

describe('getBarricadeUpgradeView', () => {
  it('describes the next tier for a tier 1 barricade', () => {
    const view = getBarricadeUpgradeView({ tier: 1, totalInvested: 20 }, 0);
    expect(view.tier).toBe(1);
    expect(view.currentName).toBe('허름한 바리게이트');
    expect(view.maxTier).toBe(4);
    expect(view.refund).toBe(10);
    expect(view.next).toEqual({
      tier: 2,
      name: '보수된 바리게이트',
      cost: 35,
      maxHp: 240,
      description: BARRICADE_TIERS[2].description,
    });
  });

  it('walks tiers 1 -> 2 -> 3 -> 4 using config names and costs', () => {
    const t1 = getBarricadeUpgradeView({ tier: 1, totalInvested: 20 }, 0);
    expect(t1.next?.tier).toBe(2);
    expect(t1.next?.name).toBe('보수된 바리게이트');
    expect(t1.next?.cost).toBe(35);

    const t2 = getBarricadeUpgradeView({ tier: 2, totalInvested: 55 }, 0);
    expect(t2.currentName).toBe('보수된 바리게이트');
    expect(t2.refund).toBe(27);
    expect(t2.next?.tier).toBe(3);
    expect(t2.next?.name).toBe('견고한 바리게이트');
    expect(t2.next?.cost).toBe(70);
    expect(t2.next?.maxHp).toBe(480);

    const t3 = getBarricadeUpgradeView({ tier: 3, totalInvested: 125 }, 0);
    expect(t3.currentName).toBe('견고한 바리게이트');
    expect(t3.refund).toBe(62);
    expect(t3.next?.tier).toBe(4);
    expect(t3.next?.name).toBe('완성된 바리게이트');
    expect(t3.next?.cost).toBe(130);
    expect(t3.next?.maxHp).toBe(900);
    expect(t3.next?.description).toBe(BARRICADE_TIERS[4].description);
  });

  it('returns next: null at max tier 4 with the full-investment refund', () => {
    const view = getBarricadeUpgradeView({ tier: 4, totalInvested: 255 }, 0);
    expect(view.tier).toBe(4);
    expect(view.currentName).toBe('완성된 바리게이트');
    expect(view.maxTier).toBe(4);
    expect(view.refund).toBe(127);
    expect(view.next).toBeNull();
  });

  it('applies the fortify multiplier to the next tier maxHp', () => {
    // Tier 1 -> next tier 2: base 240, fortify Lv1 x1.15 -> 276.
    expect(getBarricadeUpgradeView({ tier: 1, totalInvested: 20 }, 1).next?.maxHp).toBe(276);
    expect(getBarricadeUpgradeView({ tier: 1, totalInvested: 20 }, 0).next?.maxHp).toBe(240);
    expect(getBarricadeUpgradeView({ tier: 1, totalInvested: 20 }, 2).next?.maxHp).toBe(312);
    expect(getBarricadeUpgradeView({ tier: 1, totalInvested: 20 }, 3).next?.maxHp).toBe(360);

    // Tier 2 -> next tier 3: base 480.
    expect(getBarricadeUpgradeView({ tier: 2, totalInvested: 55 }, 1).next?.maxHp).toBe(552);
    expect(getBarricadeUpgradeView({ tier: 2, totalInvested: 55 }, 2).next?.maxHp).toBe(624);
    expect(getBarricadeUpgradeView({ tier: 2, totalInvested: 55 }, 3).next?.maxHp).toBe(720);

    // Tier 3 -> next tier 4: base 900.
    expect(getBarricadeUpgradeView({ tier: 3, totalInvested: 125 }, 1).next?.maxHp).toBe(1035);
    expect(getBarricadeUpgradeView({ tier: 3, totalInvested: 125 }, 2).next?.maxHp).toBe(1170);
    expect(getBarricadeUpgradeView({ tier: 3, totalInvested: 125 }, 3).next?.maxHp).toBe(1350);
  });

  it('matches getBarricadeMaxHp for every tier/fortify pair and clamps fortify', () => {
    for (const tier of [1, 2, 3] as const) {
      for (const fortify of [0, 1, 2, 3]) {
        const view = getBarricadeUpgradeView({ tier, totalInvested: 20 }, fortify);
        expect(view.next?.maxHp).toBe(getBarricadeMaxHp((tier + 1) as 2 | 3 | 4, fortify));
      }
    }
    expect(FORTIFY_BARRICADE_MULT).toEqual([1, 1.15, 1.3, 1.5]);
    // Out-of-range fortify levels are clamped by getBarricadeMaxHp.
    expect(getBarricadeUpgradeView({ tier: 1, totalInvested: 20 }, 9).next?.maxHp).toBe(360);
    expect(getBarricadeUpgradeView({ tier: 1, totalInvested: 20 }, -2).next?.maxHp).toBe(240);
  });

  it('computes refunds with floor(totalInvested * 0.5)', () => {
    expect(getBarricadeUpgradeView({ tier: 1, totalInvested: 20 }, 0).refund).toBe(10);
    expect(getBarricadeUpgradeView({ tier: 2, totalInvested: 35 }, 0).refund).toBe(17);
    expect(getBarricadeUpgradeView({ tier: 2, totalInvested: 55 }, 0).refund).toBe(27);
    expect(getBarricadeUpgradeView({ tier: 1, totalInvested: 0 }, 0).refund).toBe(0);
  });
});

/* ------------------------------------------------------------------ */
/* Tower upgrades                                                      */
/* ------------------------------------------------------------------ */

describe('towerStatLine', () => {
  it('shows arrows and units for pistol Lv1 -> Lv2', () => {
    const line = towerStatLine(getTowerLevelDef('pistol', 1), getTowerLevelDef('pistol', 2));
    expect(line).toBe('피해 16→22 · 사거리 5.3→5.8 · 간격 0.85→0.82초');
    expect(line).toContain('→');
    expect(line).toContain('초');
  });

  it('formats mg and grenade stat lines', () => {
    expect(towerStatLine(getTowerLevelDef('mg', 1), getTowerLevelDef('mg', 2))).toBe(
      '피해 5.5→7 · 사거리 3.8→4.1 · 간격 0.11→0.1초',
    );
    expect(towerStatLine(getTowerLevelDef('grenade', 1), getTowerLevelDef('grenade', 2))).toBe(
      '피해 42→62 · 사거리 6→6.3 · 간격 2.6→2.3초',
    );
    expect(towerStatLine(getTowerLevelDef('grenade', 3), getTowerLevelDef('grenade', 4))).toBe(
      '피해 78→105 · 사거리 6.6→7 · 간격 2.15→2초',
    );
  });
});

describe('getTowerUpgradeView', () => {
  it('describes pistol Lv1 with next cost 50 and name 개량 권총감시탑', () => {
    const view = getTowerUpgradeView(makeTower({ type: 'pistol', level: 1, totalInvested: 60 }));
    expect(view.type).toBe('pistol');
    expect(view.level).toBe(1);
    expect(view.currentName).toBe('권총감시탑');
    expect(view.maxLevel).toBe(4);
    expect(view.refund).toBe(30);
    expect(view.currentSpecial).toBe(getTowerLevelDef('pistol', 1).special);
    expect(view.next).toEqual({
      level: 2,
      name: '개량 권총감시탑',
      cost: 50,
      special: getTowerLevelDef('pistol', 2).special,
      statLine: '피해 16→22 · 사거리 5.3→5.8 · 간격 0.85→0.82초',
    });
  });

  it('walks pistol levels 2 -> 3 -> 4', () => {
    const lv2 = getTowerUpgradeView(makeTower({ type: 'pistol', level: 2, totalInvested: 110 }));
    expect(lv2.currentName).toBe('개량 권총감시탑');
    expect(lv2.refund).toBe(55);
    expect(lv2.next?.level).toBe(3);
    expect(lv2.next?.name).toBe('정밀 권총감시탑');
    expect(lv2.next?.cost).toBe(100);
    expect(lv2.next?.statLine).toBe('피해 22→33 · 사거리 5.8→6.2 · 간격 0.82→0.72초');

    const lv3 = getTowerUpgradeView(makeTower({ type: 'pistol', level: 3, totalInvested: 210 }));
    expect(lv3.refund).toBe(105);
    expect(lv3.next?.level).toBe(4);
    expect(lv3.next?.name).toBe('처형자 감시탑');
    expect(lv3.next?.cost).toBe(180);
    expect(lv3.next?.statLine).toBe('피해 33→48 · 사거리 6.2→6.6 · 간격 0.72→0.62초');
  });

  it('returns next: null at Lv4 and keeps the Lv4 special', () => {
    const view = getTowerUpgradeView(makeTower({ type: 'pistol', level: 4, totalInvested: 390 }));
    expect(view.level).toBe(4);
    expect(view.currentName).toBe('처형자 감시탑');
    expect(view.currentSpecial).toBe(getTowerLevelDef('pistol', 4).special);
    expect(view.refund).toBe(195);
    expect(view.next).toBeNull();
  });

  it('describes mg upgrades', () => {
    const lv1 = getTowerUpgradeView(makeTower({ type: 'mg', level: 1, totalInvested: 140 }));
    expect(lv1.currentName).toBe('기관총포탑');
    expect(lv1.refund).toBe(70);
    expect(lv1.next).toEqual({
      level: 2,
      name: '중기관총포탑',
      cost: 110,
      special: getTowerLevelDef('mg', 2).special,
      statLine: '피해 5.5→7 · 사거리 3.8→4.1 · 간격 0.11→0.1초',
    });

    const lv4 = getTowerUpgradeView(makeTower({ type: 'mg', level: 4, totalInvested: 790 }));
    expect(lv4.currentName).toBe('폭풍 기관총포탑');
    expect(lv4.currentSpecial).toBe(getTowerLevelDef('mg', 4).special);
    expect(lv4.refund).toBe(395);
    expect(lv4.next).toBeNull();
  });

  it('describes grenade launcher upgrades', () => {
    const lv1 = getTowerUpgradeView(makeTower({ type: 'grenade', level: 1, totalInvested: 260 }));
    expect(lv1.currentName).toBe('유탄발사기');
    expect(lv1.refund).toBe(130);
    expect(lv1.next).toEqual({
      level: 2,
      name: '개량 유탄발사기',
      cost: 190,
      special: getTowerLevelDef('grenade', 2).special,
      statLine: '피해 42→62 · 사거리 6→6.3 · 간격 2.6→2.3초',
    });

    const lv3 = getTowerUpgradeView(makeTower({ type: 'grenade', level: 3, totalInvested: 790 }));
    expect(lv3.refund).toBe(395);
    expect(lv3.next?.level).toBe(4);
    expect(lv3.next?.name).toBe('연쇄 유탄발사기');
    expect(lv3.next?.cost).toBe(560);
    expect(lv3.next?.statLine).toBe('피해 78→105 · 사거리 6.6→7 · 간격 2.15→2초');

    const lv4 = getTowerUpgradeView(makeTower({ type: 'grenade', level: 4, totalInvested: 1350 }));
    expect(lv4.currentName).toBe('연쇄 유탄발사기');
    expect(lv4.currentSpecial).toBe(getTowerLevelDef('grenade', 4).special);
    expect(lv4.refund).toBe(675);
    expect(lv4.next).toBeNull();
  });

  it('uses floor(totalInvested * 0.5) for odd investments', () => {
    expect(getTowerUpgradeView(makeTower({ totalInvested: 35 })).refund).toBe(17);
    expect(getTowerUpgradeView(makeTower({ totalInvested: 21 })).refund).toBe(10);
    expect(getTowerUpgradeView(makeTower({ totalInvested: 0 })).refund).toBe(0);
  });
});

/* ------------------------------------------------------------------ */
/* Base tracks                                                         */
/* ------------------------------------------------------------------ */

const EXPECTED_TRACK_COSTS: Record<BaseTrack, [number, number, number]> = {
  fortify: [80, 160, 260],
  armory: [90, 180, 300],
  survivors: [70, 140, 240],
};

describe('getBaseTrackView', () => {
  it('uses the documented costs: fortify 80/160/260, armory 90/180/300, survivors 70/140/240', () => {
    expect(BASE_UPGRADES.fortify.costs).toEqual([80, 160, 260]);
    expect(BASE_UPGRADES.armory.costs).toEqual([90, 180, 300]);
    expect(BASE_UPGRADES.survivors.costs).toEqual([70, 140, 240]);
    for (const track of BASE_TRACKS) {
      expect(BASE_UPGRADES[track].costs).toEqual(EXPECTED_TRACK_COSTS[track]);
    }
  });

  for (const track of BASE_TRACKS) {
    describe(track, () => {
      const def = BASE_UPGRADES[track];
      const costs = EXPECTED_TRACK_COSTS[track];

      it('level 0: currentEffect null, next effect/cost from config', () => {
        const view = getBaseTrackView(track, { scrap: 1000, base: makeBaseWithLevel(track, 0) });
        expect(view.track).toBe(track);
        expect(view.label).toBe(def.label);
        expect(view.summary).toBe(def.summary);
        expect(view.level).toBe(0);
        expect(view.maxLevel).toBe(3);
        expect(view.currentEffect).toBeNull();
        expect(view.nextEffect).toBe(def.effects[0]);
        expect(view.nextCost).toBe(costs[0]);
        expect(view.affordable).toBe(true);
        expect(view.maxed).toBe(false);
        expect(view.canUpgrade).toBe(true);
      });

      it('level 1: current is Lv1 effect, next is Lv2 from config', () => {
        const view = getBaseTrackView(track, { scrap: 1000, base: makeBaseWithLevel(track, 1) });
        expect(view.level).toBe(1);
        expect(view.currentEffect).toBe(def.effects[0]);
        expect(view.nextEffect).toBe(def.effects[1]);
        expect(view.nextCost).toBe(costs[1]);
        expect(view.maxed).toBe(false);
        expect(view.affordable).toBe(true);
        expect(view.canUpgrade).toBe(true);
      });

      it('level 2: current is Lv2 effect, next is Lv3 from config', () => {
        const view = getBaseTrackView(track, { scrap: 1000, base: makeBaseWithLevel(track, 2) });
        expect(view.level).toBe(2);
        expect(view.currentEffect).toBe(def.effects[1]);
        expect(view.nextEffect).toBe(def.effects[2]);
        expect(view.nextCost).toBe(costs[2]);
        expect(view.maxed).toBe(false);
        expect(view.canUpgrade).toBe(true);
      });

      it('level 3: maxed with no next upgrade even with plenty of scrap', () => {
        const view = getBaseTrackView(track, { scrap: 99999, base: makeBaseWithLevel(track, 3) });
        expect(view.level).toBe(3);
        expect(view.maxLevel).toBe(3);
        expect(view.currentEffect).toBe(def.effects[2]);
        expect(view.nextEffect).toBeNull();
        expect(view.nextCost).toBeNull();
        expect(view.affordable).toBe(false);
        expect(view.maxed).toBe(true);
        expect(view.canUpgrade).toBe(false);
      });

      it('canUpgrade respects the exact scrap boundary for every level', () => {
        for (const level of [0, 1, 2]) {
          const cost = costs[level];
          const rich = getBaseTrackView(track, { scrap: cost, base: makeBaseWithLevel(track, level) });
          expect(rich.affordable).toBe(true);
          expect(rich.canUpgrade).toBe(true);

          const poor = getBaseTrackView(track, { scrap: cost - 1, base: makeBaseWithLevel(track, level) });
          expect(poor.affordable).toBe(false);
          expect(poor.canUpgrade).toBe(false);
          expect(poor.nextCost).toBe(cost);
        }
      });
    });
  }

  it('truncates and clamps out-of-range levels', () => {
    expect(getBaseTrackView('fortify', { scrap: 0, base: makeBaseWithLevel('fortify', 99) }).level).toBe(3);
    expect(getBaseTrackView('fortify', { scrap: 0, base: makeBaseWithLevel('fortify', 99) }).maxed).toBe(true);
    expect(getBaseTrackView('fortify', { scrap: 0, base: makeBaseWithLevel('fortify', -3) }).level).toBe(0);
    const fractional = getBaseTrackView('armory', { scrap: 1000, base: makeBaseWithLevel('armory', 1.9) });
    expect(fractional.level).toBe(1);
    expect(fractional.nextCost).toBe(180);
  });

  it('falls back to level 0 when base is missing at runtime', () => {
    const state = { scrap: 500 } as unknown as Pick<GameState, 'scrap' | 'base'>;
    const view = getBaseTrackView('survivors', state);
    expect(view.level).toBe(0);
    expect(view.currentEffect).toBeNull();
    expect(view.nextCost).toBe(70);
    expect(view.nextEffect).toBe(BASE_UPGRADES.survivors.effects[0]);
    expect(view.canUpgrade).toBe(true);
  });

  it('keeps a zero-scrap track locked even though it is not maxed', () => {
    const view = getBaseTrackView('fortify', { scrap: 0, base: makeBase() });
    expect(view.maxed).toBe(false);
    expect(view.affordable).toBe(false);
    expect(view.canUpgrade).toBe(false);
  });
});

describe('getBaseTrackViews', () => {
  it('returns one view per track in BASE_TRACKS order', () => {
    const state = { scrap: 100, base: makeBase({ fortify: 0, armory: 2, survivors: 0 }) };
    const views = getBaseTrackViews(state);
    expect(views.map((view) => view.track)).toEqual(['fortify', 'armory', 'survivors']);
    expect(views.map((view) => view.level)).toEqual([0, 2, 0]);
    expect(views.map((view) => view.canUpgrade)).toEqual([true, false, true]);
    expect(views.map((view) => view.nextCost)).toEqual([80, 300, 70]);
  });

  it('mirrors single-track views and tolerates a missing base', () => {
    // scrap 200: fortify Lv1->2 (160) ok, armory Lv1->2 (180) ok, survivors Lv2->3 (240) short.
    const state = { scrap: 200, base: makeBase({ fortify: 1, armory: 1, survivors: 2 }) };
    const views = getBaseTrackViews(state);
    expect(views).toEqual([
      getBaseTrackView('fortify', state),
      getBaseTrackView('armory', state),
      getBaseTrackView('survivors', state),
    ]);
    expect(views.map((view) => view.nextCost)).toEqual([160, 180, 240]);
    expect(views.map((view) => view.canUpgrade)).toEqual([true, true, false]);

    const empty = getBaseTrackViews({ scrap: 0 } as unknown as Pick<GameState, 'scrap' | 'base'>);
    expect(empty.map((view) => view.level)).toEqual([0, 0, 0]);
    expect(empty.every((view) => view.canUpgrade === false)).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* Shelter summary                                                     */
/* ------------------------------------------------------------------ */

describe('getShelterSummary', () => {
  it('reports core max hp and defenders for a fresh base', () => {
    const summary = getShelterSummary({ base: makeBase({}, 100, 100) });
    expect(summary).toEqual({
      coreMaxHp: 100,
      defenderCount: 2,
      fortifyLevel: 0,
      armoryLevel: 0,
      survivorsLevel: 0,
    });
  });

  it('derives defender count and levels from base levels', () => {
    const summary = getShelterSummary({ base: makeBase({ fortify: 2, armory: 1, survivors: 3 }, 140, 140) });
    expect(summary.coreMaxHp).toBe(140);
    expect(summary.defenderCount).toBe(5);
    expect(summary.fortifyLevel).toBe(2);
    expect(summary.armoryLevel).toBe(1);
    expect(summary.survivorsLevel).toBe(3);
  });

  it('maps survivors levels 0..3 to 2..5 defenders', () => {
    const expected = [2, 3, 4, 5];
    for (const level of [0, 1, 2, 3]) {
      const base = makeBaseWithLevel('survivors', level);
      const summary = getShelterSummary({ base });
      expect(summary.defenderCount).toBe(expected[level]);
      expect(summary.defenderCount).toBe(getDefenderCount(base.levels));
    }
  });

  it('falls back to getCoreMaxHp when base.maxHp is 0/NaN/missing', () => {
    for (const fortify of [0, 1, 2, 3]) {
      const base = makeBaseWithLevel('fortify', fortify);
      const expectedMax = getCoreMaxHp(base.levels);
      expect(getShelterSummary({ base: { ...base, maxHp: 0 } }).coreMaxHp).toBe(expectedMax);
      expect(getShelterSummary({ base: { ...base, maxHp: Number.NaN } }).coreMaxHp).toBe(expectedMax);
      expect(
        getShelterSummary({ base: { ...base, maxHp: undefined } as unknown as BaseState }).coreMaxHp,
      ).toBe(expectedMax);
    }
    expect(FORTIFY_CORE_BONUS).toEqual([0, 20, 40, 60]);
    expect(
      getShelterSummary({ base: { ...makeBaseWithLevel('fortify', 3), maxHp: 0 } }).coreMaxHp,
    ).toBe(160);
  });

  it('uses an explicit positive base.maxHp as-is', () => {
    const summary = getShelterSummary({ base: makeBase({ fortify: 1 }, 95, 125) });
    expect(summary.coreMaxHp).toBe(125);
    expect(summary.fortifyLevel).toBe(1);
  });
});

/* ------------------------------------------------------------------ */
/* Abilities                                                           */
/* ------------------------------------------------------------------ */

describe('getAbilityViews', () => {
  it('returns flare then overdrive with config labels, hotkeys and descriptions', () => {
    const views = getAbilityViews(abilityState('combat'), abilityUi(null));
    expect(views.map((view) => view.id)).toEqual(['flare', 'overdrive']);
    expect(views.map((view) => view.id)).toEqual([...ABILITY_ORDER]);
    expect(viewFor(views, 'flare').label).toBe('섬광탄');
    expect(viewFor(views, 'flare').label).toBe(ABILITY_DEFS.flare.label);
    expect(viewFor(views, 'flare').hotkey).toBe('Q');
    expect(viewFor(views, 'flare').description).toBe(ABILITY_DEFS.flare.description);
    expect(viewFor(views, 'overdrive').label).toBe('집중 포화');
    expect(viewFor(views, 'overdrive').label).toBe(ABILITY_DEFS.overdrive.label);
    expect(viewFor(views, 'overdrive').hotkey).toBe('E');
    expect(viewFor(views, 'overdrive').description).toBe(ABILITY_DEFS.overdrive.description);
  });

  it('marks both abilities unavailable outside combat', () => {
    for (const phase of ['prep', 'victory', 'defeat'] as const) {
      const views = getAbilityViews(abilityState(phase), abilityUi('flare'));
      for (const view of views) {
        expect(view.kind).toBe('unavailable');
        expect(view.canUse).toBe(false);
        expect(view.pressed).toBe(false);
        expect(view.statusText).toBe('전투 전용');
        expect(view.timerText).toBe('');
      }
    }
  });

  it('treats both abilities as ready in combat with zero cooldowns', () => {
    const views = getAbilityViews(abilityState('combat'), abilityUi(null));
    const flare = viewFor(views, 'flare');
    expect(flare.kind).toBe('ready');
    expect(flare.canUse).toBe(true);
    expect(flare.pressed).toBe(false);
    expect(flare.statusText).toBe('준비됨');
    expect(flare.timerText).toBe('');
    expect(flare.cooldown).toBe(0);
    expect(flare.activeRemaining).toBe(0);

    const overdrive = viewFor(views, 'overdrive');
    expect(overdrive.kind).toBe('ready');
    expect(overdrive.canUse).toBe(true);
    expect(overdrive.pressed).toBe(false);
    expect(overdrive.statusText).toBe('준비됨');
    expect(overdrive.timerText).toBe('');
    expect(overdrive.cooldown).toBe(0);
    expect(overdrive.activeRemaining).toBe(0);
  });

  it('puts flare into targeting mode when activeAbility is flare', () => {
    const views = getAbilityViews(abilityState('combat'), abilityUi('flare'));
    const flare = viewFor(views, 'flare');
    expect(flare.kind).toBe('targeting');
    expect(flare.canUse).toBe(true);
    expect(flare.pressed).toBe(true);
    expect(flare.statusText).toBe('대상 지정 중 · 클릭');
    expect(flare.timerText).toBe('');

    // Overdrive is unaffected by the active ability selection.
    const overdrive = viewFor(views, 'overdrive');
    expect(overdrive.kind).toBe('ready');
    expect(overdrive.canUse).toBe(true);
    expect(overdrive.pressed).toBe(false);
  });

  it('only targets flare when activeAbility is flare, not overdrive', () => {
    const views = getAbilityViews(abilityState('combat'), abilityUi('overdrive'));
    const flare = viewFor(views, 'flare');
    expect(flare.kind).toBe('ready');
    expect(flare.pressed).toBe(false);

    const overdrive = viewFor(views, 'overdrive');
    expect(overdrive.kind).toBe('ready');
    expect(overdrive.canUse).toBe(true);
    expect(overdrive.pressed).toBe(false);
  });

  it('shows flare cooldown text and timer', () => {
    const views = getAbilityViews(abilityState('combat', { flare: 34.24 }), abilityUi(null));
    const flare = viewFor(views, 'flare');
    expect(flare.kind).toBe('cooldown');
    expect(flare.canUse).toBe(false);
    expect(flare.pressed).toBe(false);
    expect(flare.cooldown).toBe(34.24);
    expect(flare.statusText).toBe('쿨다운 34.2초');
    expect(flare.timerText).toBe('34.2s');
  });

  it('keeps flare on cooldown (canUse false) even while targeting mode is active', () => {
    const views = getAbilityViews(abilityState('combat', { flare: 12.34 }), abilityUi('flare'));
    const flare = viewFor(views, 'flare');
    expect(flare.kind).toBe('cooldown');
    expect(flare.canUse).toBe(false);
    expect(flare.pressed).toBe(false);
    expect(flare.statusText).toBe('쿨다운 12.3초');
    expect(flare.timerText).toBe('12.3s');
  });

  it('treats negative cooldowns as zero', () => {
    const views = getAbilityViews(
      abilityState('combat', { flare: -5, overdrive: -10 }, -1),
      abilityUi(null),
    );
    for (const view of views) {
      expect(view.kind).toBe('ready');
      expect(view.canUse).toBe(true);
      expect(view.cooldown).toBe(0);
      expect(view.activeRemaining).toBe(0);
    }
  });

  it('shows overdrive as active while overdriveTimer > 0', () => {
    const views = getAbilityViews(abilityState('combat', {}, 3.5), abilityUi(null));
    const overdrive = viewFor(views, 'overdrive');
    expect(overdrive.kind).toBe('active');
    expect(overdrive.canUse).toBe(false);
    expect(overdrive.pressed).toBe(false);
    expect(overdrive.activeRemaining).toBe(3.5);
    expect(overdrive.statusText).toBe('지속 중 3.5초');
    expect(overdrive.timerText).toBe('3.5s');
  });

  it('prioritizes overdrive active state over cooldown', () => {
    const views = getAbilityViews(abilityState('combat', { overdrive: 20 }, 3.5), abilityUi(null));
    const overdrive = viewFor(views, 'overdrive');
    expect(overdrive.kind).toBe('active');
    expect(overdrive.canUse).toBe(false);
    expect(overdrive.cooldown).toBe(20);
    expect(overdrive.activeRemaining).toBe(3.5);
    expect(overdrive.statusText).toBe('지속 중 3.5초');
    expect(overdrive.timerText).toBe('3.5s');
  });

  it('shows overdrive cooldown when not active', () => {
    const views = getAbilityViews(abilityState('combat', { overdrive: 44.96 }, 0), abilityUi(null));
    const overdrive = viewFor(views, 'overdrive');
    expect(overdrive.kind).toBe('cooldown');
    expect(overdrive.canUse).toBe(false);
    expect(overdrive.pressed).toBe(false);
    expect(overdrive.cooldown).toBe(44.96);
    expect(overdrive.activeRemaining).toBe(0);
    expect(overdrive.statusText).toBe('쿨다운 45.0초');
    expect(overdrive.timerText).toBe('45.0s');
  });

  it('evaluates flare and overdrive independently in the same state', () => {
    const views = getAbilityViews(
      abilityState('combat', { flare: 5, overdrive: 10 }, 2),
      abilityUi('flare'),
    );
    const flare = viewFor(views, 'flare');
    expect(flare.kind).toBe('cooldown');
    expect(flare.canUse).toBe(false);
    expect(flare.pressed).toBe(false);

    const overdrive = viewFor(views, 'overdrive');
    expect(overdrive.kind).toBe('active');
    expect(overdrive.canUse).toBe(false);
    expect(overdrive.activeRemaining).toBe(2);
    expect(overdrive.cooldown).toBe(10);
  });

  it('defaults missing abilities at runtime to ready with zero timers', () => {
    const state = { phase: 'combat' } as unknown as Pick<GameState, 'phase' | 'abilities'>;
    const views = getAbilityViews(state, abilityUi(null));
    for (const view of views) {
      expect(view.kind).toBe('ready');
      expect(view.canUse).toBe(true);
      expect(view.cooldown).toBe(0);
      expect(view.activeRemaining).toBe(0);
    }
  });
});

/* ------------------------------------------------------------------ */
/* Wave summaries                                                      */
/* ------------------------------------------------------------------ */

describe('summarizeWavePreview', () => {
  it('orders chips per ENEMY_TYPES and uses enemy labels', () => {
    const items: WaveCompositionItem[] = [
      { type: 'colossus', count: 1, maimed: 0 },
      { type: 'runner', count: 4, maimed: 1 },
      { type: 'walker', count: 8, maimed: 2 },
    ];
    const summary = summarizeWavePreview(
      makePreview({ wave: 4, name: '첫 거대체', isBoss: true, total: 13, items }),
    );
    expect(summary.wave).toBe(4);
    expect(summary.name).toBe('첫 거대체');
    expect(summary.isBoss).toBe(true);
    expect(summary.total).toBe(13);
    expect(summary.maimed).toBe(3);
    expect(summary.chips).toEqual([
      { type: 'walker', label: '배회자', count: 8 },
      { type: 'runner', label: '질주자', count: 4 },
      { type: 'colossus', label: '거대체', count: 1 },
    ]);
    expect(summary.chips.map((chip) => chip.type)).toEqual(['walker', 'runner', 'colossus']);
    expect(summary.chips.map((chip) => chip.label)).toEqual([
      ENEMIES.walker.label,
      ENEMIES.runner.label,
      ENEMIES.colossus.label,
    ]);
  });

  it('orders all five enemy types canonically', () => {
    const items: WaveCompositionItem[] = [
      { type: 'colossus', count: 1, maimed: 0 },
      { type: 'screamer', count: 2, maimed: 0 },
      { type: 'brute', count: 3, maimed: 0 },
      { type: 'runner', count: 4, maimed: 0 },
      { type: 'walker', count: 5, maimed: 0 },
    ];
    const summary = summarizeWavePreview(makePreview({ items }));
    expect(summary.chips.map((chip) => chip.type)).toEqual([...ENEMY_TYPES]);
    expect(summary.chips.map((chip) => chip.label)).toEqual(ENEMY_TYPES.map((type) => ENEMIES[type].label));
    expect(summary.chips.map((chip) => chip.count)).toEqual([5, 4, 3, 2, 1]);
  });

  it('filters zero counts and sums duplicate entries', () => {
    const items: WaveCompositionItem[] = [
      { type: 'walker', count: 3, maimed: 1 },
      { type: 'brute', count: 0, maimed: 0 },
      { type: 'walker', count: 5, maimed: 2 },
      { type: 'runner', count: 0, maimed: 0 },
    ];
    const summary = summarizeWavePreview(makePreview({ items, total: 8 }));
    expect(summary.chips).toEqual([{ type: 'walker', label: '배회자', count: 8 }]);
    expect(summary.maimed).toBe(3);
    expect(summary.total).toBe(8);
  });

  it('returns no chips when every count is zero or negative', () => {
    const items: WaveCompositionItem[] = [
      { type: 'walker', count: 0, maimed: 0 },
      { type: 'runner', count: -4, maimed: -1 },
    ];
    const summary = summarizeWavePreview(makePreview({ items, total: 0 }));
    expect(summary.chips).toEqual([]);
    expect(summary.maimed).toBe(0);
    expect(summary.total).toBe(0);
  });

  it('falls back to the chip sum when total is 0, negative or NaN', () => {
    const items: WaveCompositionItem[] = [
      { type: 'walker', count: 6, maimed: 0 },
      { type: 'runner', count: 2, maimed: 0 },
    ];
    expect(summarizeWavePreview(makePreview({ items, total: 0 })).total).toBe(8);
    expect(summarizeWavePreview(makePreview({ items, total: -5 })).total).toBe(8);
    expect(summarizeWavePreview(makePreview({ items, total: Number.NaN })).total).toBe(8);
    expect(summarizeWavePreview(makePreview({ items, total: 10.6 })).total).toBe(11);
    expect(summarizeWavePreview(makePreview({ items, total: 10.4 })).total).toBe(10);
  });

  it('rounds item counts and clamps maimed counts', () => {
    const items: WaveCompositionItem[] = [
      { type: 'walker', count: 2.4, maimed: 1.6 },
      { type: 'runner', count: 2.5, maimed: -2 },
    ];
    const summary = summarizeWavePreview(makePreview({ items, total: 0 }));
    expect(summary.chips.map((chip) => [chip.type, chip.count])).toEqual([
      ['walker', 2],
      ['runner', 3],
    ]);
    expect(summary.total).toBe(5);
    expect(summary.maimed).toBe(2);
  });

  it('defaults missing maimed counts to 0', () => {
    const items = [
      { type: 'walker', count: 4 },
      { type: 'runner', count: 2, maimed: 1 },
    ] as unknown as WaveCompositionItem[];
    const summary = summarizeWavePreview(makePreview({ items, total: 6 }));
    expect(summary.maimed).toBe(1);
    expect(summary.total).toBe(6);
  });

  it('falls back to a default name when the wave name is empty or whitespace', () => {
    expect(summarizeWavePreview(makePreview({ wave: 3, name: '' })).name).toBe('웨이브 3');
    expect(summarizeWavePreview(makePreview({ wave: 3, name: '   ' })).name).toBe('웨이브 3');
    expect(summarizeWavePreview(makePreview({ wave: 7, name: '  마지막 열기  ' })).name).toBe('마지막 열기');
    const missingName = { ...makePreview({ wave: 5 }), name: undefined } as unknown as PreviewInput;
    expect(summarizeWavePreview(missingName).name).toBe('웨이브 5');
  });

  it('coerces isBoss to a boolean and handles an empty wave', () => {
    const empty = summarizeWavePreview(makePreview({ wave: 1, name: '', isBoss: false, total: 0, items: [] }));
    expect(empty.isBoss).toBe(false);
    expect(empty.chips).toEqual([]);
    expect(empty.total).toBe(0);
    expect(empty.maimed).toBe(0);
    expect(empty.name).toBe('웨이브 1');

    const boss = summarizeWavePreview(makePreview({ wave: 12, isBoss: true }));
    expect(boss.isBoss).toBe(true);
  });

  it('keeps unknown enemy types defensively after known types', () => {
    const items = [
      { type: 'ghost', count: 2, maimed: 0 },
      { type: 'runner', count: 1, maimed: 0 },
    ] as unknown as WaveCompositionItem[];
    const summary = summarizeWavePreview(makePreview({ items, total: 3 }));
    expect(summary.chips).toEqual([
      { type: 'runner', label: '질주자', count: 1 },
      { type: 'ghost', label: 'ghost', count: 2 },
    ]);
    expect(summary.total).toBe(3);
  });
});

describe('summarizeWaveRuntime', () => {
  it('counts entries including maimed variants in ENEMY_TYPES order', () => {
    const runtime = makeRuntime({
      wave: 6,
      name: '균열',
      total: 4,
      entries: [
        makeSpawnEntry('walker', 'normal'),
        makeSpawnEntry('walker', 'maimed'),
        makeSpawnEntry('colossus', 'normal'),
        makeSpawnEntry('runner', 'maimed'),
      ],
    });
    const summary = summarizeWaveRuntime(runtime);
    expect(summary.wave).toBe(6);
    expect(summary.name).toBe('균열');
    expect(summary.isBoss).toBe(false);
    expect(summary.total).toBe(4);
    expect(summary.maimed).toBe(2);
    expect(summary.chips).toEqual([
      { type: 'walker', label: '배회자', count: 2 },
      { type: 'runner', label: '질주자', count: 1 },
      { type: 'colossus', label: '거대체', count: 1 },
    ]);
  });

  it('counts every entry of all five types and only "maimed" as maimed', () => {
    const runtime = makeRuntime({
      total: 7,
      entries: [
        makeSpawnEntry('screamer', 'normal'),
        makeSpawnEntry('brute', 'maimed'),
        makeSpawnEntry('brute', 'normal'),
        makeSpawnEntry('runner', 'normal'),
        makeSpawnEntry('walker', 'maimed'),
        makeSpawnEntry('walker', 'normal'),
        makeSpawnEntry('colossus', 'normal'),
      ],
    });
    const summary = summarizeWaveRuntime(runtime);
    expect(summary.chips.map((chip) => chip.type)).toEqual([...ENEMY_TYPES]);
    expect(summary.chips.map((chip) => chip.count)).toEqual([2, 1, 2, 1, 1]);
    expect(summary.maimed).toBe(2);
    expect(summary.total).toBe(7);
  });

  it('falls back to entries.length when total is 0 or invalid', () => {
    const entries = [makeSpawnEntry('walker'), makeSpawnEntry('runner'), makeSpawnEntry('brute')];
    expect(summarizeWaveRuntime(makeRuntime({ entries, total: 0 })).total).toBe(3);
    expect(summarizeWaveRuntime(makeRuntime({ entries, total: -2 })).total).toBe(3);
    expect(summarizeWaveRuntime(makeRuntime({ entries, total: Number.NaN })).total).toBe(3);
    const missingTotal = { ...makeRuntime({ entries }), total: undefined } as unknown as WaveRuntime;
    expect(summarizeWaveRuntime(missingTotal).total).toBe(3);
  });

  it('prefers a positive runtime total and rounds it', () => {
    const entries = [makeSpawnEntry('walker')];
    expect(summarizeWaveRuntime(makeRuntime({ entries, total: 14 })).total).toBe(14);
    expect(summarizeWaveRuntime(makeRuntime({ entries, total: 14.6 })).total).toBe(15);
    expect(summarizeWaveRuntime(makeRuntime({ entries, total: 14.2 })).total).toBe(14);
  });

  it('returns an empty summary for a runtime with no entries', () => {
    const summary = summarizeWaveRuntime(makeRuntime({ wave: 2, name: '', entries: [], total: 0 }));
    expect(summary.chips).toEqual([]);
    expect(summary.maimed).toBe(0);
    expect(summary.total).toBe(0);
    expect(summary.name).toBe('웨이브 2');
    expect(summary.isBoss).toBe(false);
  });

  it('falls back to a default name when the runtime name is blank', () => {
    expect(summarizeWaveRuntime(makeRuntime({ wave: 9, name: '' })).name).toBe('웨이브 9');
    expect(summarizeWaveRuntime(makeRuntime({ wave: 9, name: '   ' })).name).toBe('웨이브 9');
    expect(summarizeWaveRuntime(makeRuntime({ wave: 9, name: '  최후의 열기  ' })).name).toBe('최후의 열기');
    const missingName = { ...makeRuntime({ wave: 11 }), name: undefined } as unknown as WaveRuntime;
    expect(summarizeWaveRuntime(missingName).name).toBe('웨이브 11');
  });

  it('propagates the isBoss flag', () => {
    expect(summarizeWaveRuntime(makeRuntime({ isBoss: true })).isBoss).toBe(true);
    expect(summarizeWaveRuntime(makeRuntime({ isBoss: false })).isBoss).toBe(false);
  });

  it('keeps unknown enemy types defensively after known types', () => {
    const entries = [
      makeSpawnEntry('ghost' as EnemyType),
      makeSpawnEntry('walker'),
      makeSpawnEntry('ghost' as EnemyType, 'maimed'),
    ];
    const summary = summarizeWaveRuntime(makeRuntime({ entries, total: 3 }));
    expect(summary.chips).toEqual([
      { type: 'walker', label: '배회자', count: 1 },
      { type: 'ghost', label: 'ghost', count: 2 },
    ]);
    expect(summary.maimed).toBe(1);
    expect(summary.total).toBe(3);
  });
});

/* ------------------------------------------------------------------ */
/* Misc formatters                                                     */
/* ------------------------------------------------------------------ */

describe('formatWaveNumber', () => {
  it('pads single digits to two characters', () => {
    expect(formatWaveNumber(0)).toBe('00');
    expect(formatWaveNumber(1)).toBe('01');
    expect(formatWaveNumber(3)).toBe('03');
    expect(formatWaveNumber(9)).toBe('09');
    expect(formatWaveNumber(10)).toBe('10');
    expect(formatWaveNumber(12)).toBe('12');
  });

  it('does not truncate three-digit waves', () => {
    expect(formatWaveNumber(100)).toBe('100');
    expect(formatWaveNumber(123)).toBe('123');
  });

  it('truncates fractions, clamps negatives and handles non-finite values', () => {
    expect(formatWaveNumber(9.9)).toBe('09');
    expect(formatWaveNumber(-3)).toBe('00');
    expect(formatWaveNumber(Number.NaN)).toBe('00');
    expect(formatWaveNumber(Number.POSITIVE_INFINITY)).toBe('00');
    expect(formatWaveNumber(Number.NEGATIVE_INFINITY)).toBe('00');
  });
});

describe('phaseLabel', () => {
  it('returns Korean labels for all four phases', () => {
    expect(phaseLabel('prep')).toBe('정비');
    expect(phaseLabel('combat')).toBe('전투');
    expect(phaseLabel('victory')).toBe('승리');
    expect(phaseLabel('defeat')).toBe('패배');
  });

  it('returns an empty string for unknown phases', () => {
    expect(phaseLabel('unknown' as GameState['phase'])).toBe('');
    expect(phaseLabel(undefined as unknown as GameState['phase'])).toBe('');
  });
});

describe('formatBestWave', () => {
  it('formats positive records as W<number>', () => {
    expect(formatBestWave(1)).toBe('W1');
    expect(formatBestWave(12)).toBe('W12');
    expect(formatBestWave(15)).toBe('W15');
    expect(formatBestWave(12.4)).toBe('W12');
    expect(formatBestWave(12.6)).toBe('W13');
  });

  it('shows an em dash when there is no record', () => {
    expect(formatBestWave(0)).toBe('—');
    expect(formatBestWave(-1)).toBe('—');
    expect(formatBestWave(-99)).toBe('—');
  });

  it('shows an em dash for non-finite values', () => {
    expect(formatBestWave(Number.NaN)).toBe('—');
    expect(formatBestWave(Number.POSITIVE_INFINITY)).toBe('—');
    expect(formatBestWave(Number.NEGATIVE_INFINITY)).toBe('—');
  });
});

describe('formatMaimed', () => {
  it('formats the maimed count with the 기형 prefix', () => {
    expect(formatMaimed(0)).toBe('기형 0');
    expect(formatMaimed(4)).toBe('기형 4');
    expect(formatMaimed(12)).toBe('기형 12');
  });

  it('uses thousands separators via formatInt', () => {
    expect(formatMaimed(1234)).toBe('기형 1,234');
  });

  it('clamps negative values and tolerates NaN', () => {
    expect(formatMaimed(-3)).toBe('기형 0');
    expect(formatMaimed(Number.NaN)).toBe('기형 0');
  });
});
