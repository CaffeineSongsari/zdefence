import { describe, expect, it } from 'vitest';
import { ABILITY_DEFS, BARRICADE_TIERS, TOWERS } from '../../src/game/config';
import { Game } from '../../src/game/game';
import { TOWER_PADS } from '../../src/game/map';
import type { GameState } from '../../src/game/types';
import {
  INVALID_SELECTION_MESSAGE,
  planAbilitySelect,
  selectionAfterResult,
  toolLockReason,
  toolLockToast,
  tryPlaceTool,
  tryRepairAll,
  trySellSelected,
  tryStartWave,
  tryUpgradeBase,
  tryUpgradeSelected,
  tryUseAbility,
} from '../../src/integration/actions';

function firstBarricadeCell(game: Game) {
  const cells = game.getValidCells('barricade');
  expect(cells.length).toBeGreaterThan(0);
  return cells[0];
}

function abilityState(
  phase: GameState['phase'],
  cooldown: Partial<Record<'flare' | 'overdrive', number>> = {},
): Pick<GameState, 'phase' | 'abilities'> {
  return {
    phase,
    abilities: {
      cooldown: { flare: cooldown.flare ?? 0, overdrive: cooldown.overdrive ?? 0 },
      overdriveTimer: 0,
    },
  };
}

function baseState(armory: number): Pick<GameState, 'base'> {
  return { base: { hp: 100, maxHp: 100, levels: { fortify: 0, armory, survivors: 0 } } };
}

describe('INVALID_SELECTION_MESSAGE', () => {
  it('matches the contract text', () => {
    expect(INVALID_SELECTION_MESSAGE).toBe('선택한 방어물을 찾을 수 없습니다.');
  });
});

describe('tryPlaceTool', () => {
  it('places a barricade on a valid cell and deducts its cost', () => {
    const game = Game.newGame(11);
    const cell = firstBarricadeCell(game);
    const scrapBefore = game.state.scrap;
    const result = tryPlaceTool(game, 'barricade', cell);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.cost).toBe(BARRICADE_TIERS[1].cost);
    expect(game.state.scrap).toBe(scrapBefore - BARRICADE_TIERS[1].cost);
    expect(game.state.barricades).toHaveLength(1);
    expect(game.state.barricades[0].cell).toEqual(cell);
    expect(game.state.barricades[0].tier).toBe(1);
  });

  it('fails barricade placement on occupied cells and invalid cells', () => {
    const game = Game.newGame(12);
    const cell = firstBarricadeCell(game);
    expect(tryPlaceTool(game, 'barricade', cell).ok).toBe(true);
    const scrapAfterFirst = game.state.scrap;

    const occupied = tryPlaceTool(game, 'barricade', cell);
    expect(occupied.ok).toBe(false);
    if (!occupied.ok) expect(occupied.reason).toBe('occupied');

    const invalid = tryPlaceTool(game, 'barricade', { x: 0, y: 0 });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.reason).toBe('invalid_cell');
    expect(game.state.scrap).toBe(scrapAfterFirst);
    expect(game.state.barricades).toHaveLength(1);
  });

  it('builds a pistol tower on a pad cell and deducts its cost', () => {
    const game = Game.newGame(13);
    const pad = TOWER_PADS[0].cell;
    const scrapBefore = game.state.scrap;
    const result = tryPlaceTool(game, 'pistol', pad);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.cost).toBe(TOWERS.pistol.levels[0].cost);
    expect(game.state.scrap).toBe(scrapBefore - TOWERS.pistol.levels[0].cost);
    expect(game.state.towers).toHaveLength(1);
    expect(game.state.towers[0].type).toBe('pistol');
    expect(game.state.towers[0].cell).toEqual(pad);
  });

  it('rejects tower placement on non-pad cells', () => {
    const game = Game.newGame(14);
    const roadCell = firstBarricadeCell(game);
    const result = tryPlaceTool(game, 'pistol', roadCell);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('invalid_cell');
    expect(game.state.scrap).toBe(220);
    expect(game.state.towers).toHaveLength(0);
  });

  it('fails locked mg and grenade towers without deducting scrap', () => {
    const game = Game.newGame(15);
    const pad = TOWER_PADS[1].cell;
    const scrapBefore = game.state.scrap;
    const mg = tryPlaceTool(game, 'mg', pad);
    expect(mg.ok).toBe(false);
    if (!mg.ok) expect(mg.reason).toBe('locked');
    const grenade = tryPlaceTool(game, 'grenade', pad);
    expect(grenade.ok).toBe(false);
    if (!grenade.ok) expect(grenade.reason).toBe('locked');
    expect(game.state.scrap).toBe(scrapBefore);
    expect(game.state.towers).toHaveLength(0);
  });

  it('allows mg once armory Lv1 is reached (and still rejects grenade until Lv2)', () => {
    const game = Game.newGame(16);
    expect(tryUpgradeBase(game, 'armory').ok).toBe(true);
    expect(game.state.scrap).toBe(130); // mg costs 140, so top up to test the unlock itself
    game.state.scrap = 500;
    const mg = tryPlaceTool(game, 'mg', TOWER_PADS[0].cell);
    expect(mg.ok).toBe(true);
    expect(game.state.towers[0].type).toBe('mg');
    const scrapAfterMg = game.state.scrap;
    const grenade = tryPlaceTool(game, 'grenade', TOWER_PADS[1].cell);
    expect(grenade.ok).toBe(false);
    if (!grenade.ok) expect(grenade.reason).toBe('locked');
    expect(game.state.scrap).toBe(scrapAfterMg);
  });
});

describe('tryUpgradeSelected / trySellSelected', () => {
  it('returns not_found with the contract message for a null selection', () => {
    const game = Game.newGame(21);
    const up = tryUpgradeSelected(game, null);
    expect(up).toEqual({ ok: false, reason: 'not_found', message: INVALID_SELECTION_MESSAGE });
    const sell = trySellSelected(game, null);
    expect(sell).toEqual({ ok: false, reason: 'not_found', message: INVALID_SELECTION_MESSAGE });
  });

  it('upgrades and sells a tower with selectionAfterResult clearing on sell', () => {
    const game = Game.newGame(22);
    const pad = TOWER_PADS[2].cell;
    expect(tryPlaceTool(game, 'pistol', pad).ok).toBe(true);
    const tower = game.state.towers[0];
    const selected = { kind: 'tower' as const, id: tower.id };
    expect(game.state.scrap).toBe(220 - 60);

    const upgrade = tryUpgradeSelected(game, selected);
    expect(upgrade.ok).toBe(true);
    if (upgrade.ok) expect(upgrade.cost).toBe(TOWERS.pistol.levels[1].cost);
    expect(tower.level).toBe(2);
    expect(game.state.scrap).toBe(220 - 60 - 50);
    expect(selectionAfterResult(selected, 'upgrade', upgrade)).toBe(selected);

    const scrapBeforeSell = game.state.scrap;
    const sell = trySellSelected(game, selected);
    expect(sell.ok).toBe(true);
    if (sell.ok) expect(sell.refund).toBe(Math.floor((60 + 50) * 0.5));
    expect(game.state.towers).toHaveLength(0);
    expect(game.state.scrap).toBe(scrapBeforeSell + 55);
    expect(selectionAfterResult(selected, 'sell', sell)).toBeNull();
  });

  it('upgrades and sells a barricade, clearing selection after sell', () => {
    const game = Game.newGame(23);
    const cell = firstBarricadeCell(game);
    expect(tryPlaceTool(game, 'barricade', cell).ok).toBe(true);
    const barricade = game.state.barricades[0];
    const selected = { kind: 'barricade' as const, id: barricade.id };

    const upgrade = tryUpgradeSelected(game, selected);
    expect(upgrade.ok).toBe(true);
    expect(barricade.tier).toBe(2);
    expect(barricade.maxHp).toBe(BARRICADE_TIERS[2].maxHp);
    expect(selectionAfterResult(selected, 'upgrade', upgrade)).toBe(selected);

    const sell = trySellSelected(game, selected);
    expect(sell.ok).toBe(true);
    expect(game.state.barricades).toHaveLength(0);
    expect(selectionAfterResult(selected, 'sell', sell)).toBeNull();
  });

  it('dispatches stale ids to the game and reports not_found', () => {
    const game = Game.newGame(24);
    for (const selected of [
      { kind: 'tower' as const, id: 999 },
      { kind: 'barricade' as const, id: 999 },
    ]) {
      const up = tryUpgradeSelected(game, selected);
      expect(up.ok).toBe(false);
      if (!up.ok) expect(up.reason).toBe('not_found');
      expect(selectionAfterResult(selected, 'upgrade', up)).toBeNull();

      const sell = trySellSelected(game, selected);
      expect(sell.ok).toBe(false);
      if (!sell.ok) expect(sell.reason).toBe('not_found');
      expect(selectionAfterResult(selected, 'sell', sell)).toBeNull();
    }
  });

  it('keeps non-not_found failures unchanged in selectionAfterResult', () => {
    const selected = { kind: 'tower' as const, id: 1 };
    const insufficient = { ok: false as const, reason: 'insufficient_scrap' as const, message: '잔해가 부족합니다.' };
    const maxLevel = { ok: false as const, reason: 'max_level' as const, message: '이미 최대 레벨입니다.' };
    expect(selectionAfterResult(selected, 'upgrade', insufficient)).toBe(selected);
    expect(selectionAfterResult(selected, 'upgrade', maxLevel)).toBe(selected);
    expect(selectionAfterResult(selected, 'sell', insufficient)).toBe(selected);
    expect(selectionAfterResult(selected, 'sell', maxLevel)).toBe(selected);
    expect(selectionAfterResult(null, 'upgrade', insufficient)).toBeNull();
    expect(selectionAfterResult(null, 'sell', insufficient)).toBeNull();
    expect(selectionAfterResult(null, 'sell', { ok: true, refund: 10 })).toBeNull();
  });

  it('selectionAfterResult sell clears on ok and upgrade keeps on ok', () => {
    const selected = { kind: 'barricade' as const, id: 3 };
    const ok = { ok: true as const, cost: 10 };
    expect(selectionAfterResult(selected, 'upgrade', ok)).toBe(selected);
    expect(selectionAfterResult(selected, 'sell', ok)).toBeNull();
  });
});

describe('tryRepairAll / tryUpgradeBase / tryStartWave', () => {
  it('repairs damaged barricades through repairAllBarricades', () => {
    const game = Game.newGame(31);
    const cell = firstBarricadeCell(game);
    expect(tryPlaceTool(game, 'barricade', cell).ok).toBe(true);
    const barricade = game.state.barricades[0];
    barricade.hp -= 50;
    const expectedCost = game.getRepairCost();
    expect(expectedCost).toBeGreaterThan(0);
    const scrapBefore = game.state.scrap;

    const result = tryRepairAll(game);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.cost).toBe(expectedCost);
    expect(barricade.hp).toBe(barricade.maxHp);
    expect(game.state.scrap).toBe(scrapBefore - expectedCost);
  });

  it('reports nothing_to_repair when there are no barricades', () => {
    const game = Game.newGame(32);
    const result = tryRepairAll(game);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('nothing_to_repair');
  });

  it('upgrades base tracks and respects cost / max level', () => {
    const game = Game.newGame(33);
    const hpBefore = game.state.base.hp;
    const maxBefore = game.state.base.maxHp;

    const fortify = tryUpgradeBase(game, 'fortify');
    expect(fortify.ok).toBe(true);
    expect(game.state.base.levels.fortify).toBe(1);
    expect(game.state.base.maxHp).toBe(maxBefore + 20);
    expect(game.state.base.hp).toBe(hpBefore + 20);
    expect(game.state.scrap).toBe(220 - 80);

    const armory = tryUpgradeBase(game, 'armory');
    expect(armory.ok).toBe(true);
    expect(game.state.base.levels.armory).toBe(1);
    expect(game.state.scrap).toBe(220 - 80 - 90);

    // Not enough scrap for the next armory level (180).
    const broke = tryUpgradeBase(game, 'armory');
    expect(broke.ok).toBe(false);
    if (!broke.ok) expect(broke.reason).toBe('insufficient_scrap');
    expect(game.state.base.levels.armory).toBe(1);
  });

  it('rejects base upgrades past max level', () => {
    const game = Game.newGame(34);
    game.state.scrap = 10000;
    expect(tryUpgradeBase(game, 'armory').ok).toBe(true);
    expect(tryUpgradeBase(game, 'armory').ok).toBe(true);
    expect(tryUpgradeBase(game, 'armory').ok).toBe(true);
    expect(game.state.base.levels.armory).toBe(3);
    const maxed = tryUpgradeBase(game, 'armory');
    expect(maxed.ok).toBe(false);
    if (!maxed.ok) expect(maxed.reason).toBe('max_level');
  });

  it('starts a wave from prep and rejects the second start', () => {
    const game = Game.newGame(35);
    expect(game.state.phase).toBe('prep');
    const first = tryStartWave(game);
    expect(first.ok).toBe(true);
    expect(game.state.phase).toBe('combat');
    expect(game.state.waveRuntime).not.toBeNull();
    const second = tryStartWave(game);
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.reason).toBe('wrong_phase');
  });

  it('fails prep actions with not_prep during combat', () => {
    const game = Game.newGame(36);
    const cell = firstBarricadeCell(game);
    const pad = TOWER_PADS[0].cell;
    expect(tryStartWave(game).ok).toBe(true);

    const barricade = tryPlaceTool(game, 'barricade', cell);
    expect(barricade.ok).toBe(false);
    if (!barricade.ok) expect(barricade.reason).toBe('not_prep');

    const tower = tryPlaceTool(game, 'pistol', pad);
    expect(tower.ok).toBe(false);
    if (!tower.ok) expect(tower.reason).toBe('not_prep');

    const base = tryUpgradeBase(game, 'fortify');
    expect(base.ok).toBe(false);
    if (!base.ok) expect(base.reason).toBe('not_prep');

    const repair = tryRepairAll(game);
    expect(repair.ok).toBe(false);
    if (!repair.ok) expect(repair.reason).toBe('not_prep');

    const upgrade = tryUpgradeSelected(game, { kind: 'tower', id: 1 });
    expect(upgrade.ok).toBe(false);
    if (!upgrade.ok) expect(upgrade.reason).toBe('not_prep');

    const sell = trySellSelected(game, { kind: 'tower', id: 1 });
    expect(sell.ok).toBe(false);
    if (!sell.ok) expect(sell.reason).toBe('not_prep');
  });
});

describe('tryUseAbility', () => {
  it('fails overdrive and flare with not_combat during prep', () => {
    const game = Game.newGame(41);
    const overdrive = tryUseAbility(game, 'overdrive');
    expect(overdrive.ok).toBe(false);
    if (!overdrive.ok) expect(overdrive.reason).toBe('not_combat');
    const flare = tryUseAbility(game, 'flare', { x: 5.5, y: 5.5 });
    expect(flare.ok).toBe(false);
    if (!flare.ok) expect(flare.reason).toBe('not_combat');
  });

  it('activates overdrive in combat and then enforces its cooldown', () => {
    const game = Game.newGame(42);
    expect(tryStartWave(game).ok).toBe(true);
    const result = tryUseAbility(game, 'overdrive');
    expect(result.ok).toBe(true);
    expect(game.state.abilities.overdriveTimer).toBe(ABILITY_DEFS.overdrive.duration);
    expect(game.state.abilities.cooldown.overdrive).toBe(ABILITY_DEFS.overdrive.cooldown);

    const again = tryUseAbility(game, 'overdrive');
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.reason).toBe('cooldown');
  });

  it('uses flare with a target, sets cooldown, and rejects missing/invalid targets', () => {
    const game = Game.newGame(43);
    expect(tryStartWave(game).ok).toBe(true);

    const missing = tryUseAbility(game, 'flare');
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.reason).toBe('invalid_target');
    expect(game.state.abilities.cooldown.flare).toBe(0);

    const outOfGrid = tryUseAbility(game, 'flare', { x: -1, y: 0 });
    expect(outOfGrid.ok).toBe(false);
    if (!outOfGrid.ok) expect(outOfGrid.reason).toBe('invalid_target');

    const nanTarget = tryUseAbility(game, 'flare', { x: Number.NaN, y: 2 });
    expect(nanTarget.ok).toBe(false);
    if (!nanTarget.ok) expect(nanTarget.reason).toBe('invalid_target');

    const ok = tryUseAbility(game, 'flare', { x: 5.5, y: 5.5 });
    expect(ok.ok).toBe(true);
    expect(game.state.abilities.cooldown.flare).toBe(ABILITY_DEFS.flare.cooldown);

    const onCooldown = tryUseAbility(game, 'flare', { x: 5.5, y: 5.5 });
    expect(onCooldown.ok).toBe(false);
    if (!onCooldown.ok) expect(onCooldown.reason).toBe('cooldown');
  });
});

describe('planAbilitySelect', () => {
  it('cancels when ability is null regardless of active ability/phase', () => {
    expect(planAbilitySelect(abilityState('combat'), null, null)).toEqual({ kind: 'cancel' });
    expect(planAbilitySelect(abilityState('combat'), 'flare', null)).toEqual({ kind: 'cancel' });
    expect(planAbilitySelect(abilityState('prep'), 'overdrive', null)).toEqual({ kind: 'cancel' });
    expect(planAbilitySelect(abilityState('victory'), 'flare', null)).toEqual({ kind: 'cancel' });
  });

  it('toggles flare off when it is already the active ability (even on cooldown/non-combat)', () => {
    expect(planAbilitySelect(abilityState('combat'), 'flare', 'flare')).toEqual({ kind: 'cancel' });
    expect(planAbilitySelect(abilityState('combat', { flare: 10 }), 'flare', 'flare')).toEqual({ kind: 'cancel' });
    expect(planAbilitySelect(abilityState('prep'), 'flare', 'flare')).toEqual({ kind: 'cancel' });
  });

  it('rejects flare outside combat', () => {
    for (const phase of ['prep', 'victory', 'defeat'] as const) {
      expect(planAbilitySelect(abilityState(phase), null, 'flare')).toEqual({
        kind: 'error',
        message: '전투 중에만 능력을 사용할 수 있습니다.',
      });
      // Active overdrive does not toggle flare off.
      expect(planAbilitySelect(abilityState(phase), 'overdrive', 'flare')).toEqual({
        kind: 'error',
        message: '전투 중에만 능력을 사용할 수 있습니다.',
      });
    }
  });

  it('rejects flare while on cooldown using the ability label and ceil seconds', () => {
    expect(planAbilitySelect(abilityState('combat', { flare: 12.3 }), null, 'flare')).toEqual({
      kind: 'error',
      message: '섬광탄 쿨다운 중입니다 (13초).',
    });
    expect(planAbilitySelect(abilityState('combat', { flare: 0.2 }), null, 'flare')).toEqual({
      kind: 'error',
      message: `${ABILITY_DEFS.flare.label} 쿨다운 중입니다 (1초).`,
    });
    expect(planAbilitySelect(abilityState('combat', { flare: 35 }), 'overdrive', 'flare')).toEqual({
      kind: 'error',
      message: '섬광탄 쿨다운 중입니다 (35초).',
    });
    expect(ABILITY_DEFS.flare.label).toBe('섬광탄');
  });

  it('enters flare targeting in combat when ready', () => {
    expect(planAbilitySelect(abilityState('combat'), null, 'flare')).toEqual({
      kind: 'target',
      ability: 'flare',
    });
    expect(planAbilitySelect(abilityState('combat'), 'overdrive', 'flare')).toEqual({
      kind: 'target',
      ability: 'flare',
    });
    expect(planAbilitySelect(abilityState('combat', { overdrive: 20 }), null, 'flare')).toEqual({
      kind: 'target',
      ability: 'flare',
    });
  });

  it('lets the Game validate overdrive (always use)', () => {
    expect(planAbilitySelect(abilityState('prep'), null, 'overdrive')).toEqual({
      kind: 'use',
      ability: 'overdrive',
    });
    expect(planAbilitySelect(abilityState('combat'), null, 'overdrive')).toEqual({
      kind: 'use',
      ability: 'overdrive',
    });
    expect(planAbilitySelect(abilityState('combat', { overdrive: 30 }), 'flare', 'overdrive')).toEqual({
      kind: 'use',
      ability: 'overdrive',
    });
    expect(planAbilitySelect(abilityState('defeat'), 'overdrive', 'overdrive')).toEqual({
      kind: 'use',
      ability: 'overdrive',
    });
  });
});

describe('toolLockReason / toolLockToast', () => {
  it('never locks barricades or pistols', () => {
    expect(toolLockReason('barricade', baseState(0))).toBeNull();
    expect(toolLockReason('pistol', baseState(0))).toBeNull();
    expect(toolLockReason('pistol', baseState(3))).toBeNull();
  });

  it('locks mg until armory Lv1', () => {
    expect(TOWERS.mg.unlockArmoryLevel).toBe(1);
    expect(toolLockReason('mg', baseState(0))).toBe('무기고 Lv1 필요');
    expect(toolLockReason('mg', baseState(1))).toBeNull();
    expect(toolLockReason('mg', baseState(3))).toBeNull();
  });

  it('locks grenade until armory Lv2', () => {
    expect(TOWERS.grenade.unlockArmoryLevel).toBe(2);
    expect(toolLockReason('grenade', baseState(0))).toBe('무기고 Lv2 필요');
    expect(toolLockReason('grenade', baseState(1))).toBe('무기고 Lv2 필요');
    expect(toolLockReason('grenade', baseState(2))).toBeNull();
    expect(toolLockReason('grenade', baseState(3))).toBeNull();
  });

  it('reads armory level from a live Game state', () => {
    const game = Game.newGame(51);
    expect(toolLockReason('mg', game.state)).toBe('무기고 Lv1 필요');
    expect(tryUpgradeBase(game, 'armory').ok).toBe(true);
    expect(toolLockReason('mg', game.state)).toBeNull();
    expect(toolLockReason('grenade', game.state)).toBe('무기고 Lv2 필요');
  });

  it('formats the lock toast', () => {
    expect(toolLockToast('무기고 Lv1 필요')).toBe('무기고 Lv1 필요 — 무기고를 강화하세요');
    expect(toolLockToast('무기고 Lv2 필요')).toBe('무기고 Lv2 필요 — 무기고를 강화하세요');
    expect(toolLockToast(toolLockReason('mg', baseState(0)) as string)).toBe(
      '무기고 Lv1 필요 — 무기고를 강화하세요',
    );
  });
});
