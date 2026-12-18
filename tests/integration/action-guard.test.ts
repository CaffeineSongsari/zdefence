import { describe, expect, it } from 'vitest';
import { Game } from '../../src/game/game';
import { GRID_H, GRID_W } from '../../src/game/config';
import { TOWER_PADS } from '../../src/game/map';
import {
  FLARE_INVALID_TARGET_MESSAGE,
  isFlareTargetInBounds,
  tryPlaceTool,
  tryRepairAll,
  trySellSelected,
  tryStartWave,
  tryUpgradeBase,
  tryUpgradeSelected,
  tryUseAbility,
} from '../../src/integration/actions';
import {
  isActionAllowedInEndPhase,
  isActionAllowedWithModal,
  isEndPhase,
  shouldBlockAction,
  type ActionGuardContext,
} from '../../src/integration/actionGuard';
import type { UIAction } from '../../src/ui/types';

const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const ctx = (overrides: Partial<ActionGuardContext> = {}): ActionGuardContext => ({
  screen: 'playing',
  phase: 'combat',
  modal: null,
  returnModal: null,
  paused: false,
  ...overrides,
});

const ALL_ACTION_TYPES: readonly UIAction['type'][] = [
  'continue',
  'newGame',
  'confirmNewGame',
  'toTitle',
  'startWave',
  'setSpeed',
  'selectTool',
  'selectBase',
  'selectAbility',
  'upgradeSelected',
  'sellSelected',
  'repairAll',
  'upgradeBase',
  'openModal',
  'closeModal',
  'updateSetting',
  'restartRun',
  'continueEndless',
  'dismissTutorial',
];

const GAMEPLAY_ACTIONS: readonly UIAction[] = [
  { type: 'startWave' },
  { type: 'setSpeed', speed: 2 },
  { type: 'selectTool', tool: 'barricade' },
  { type: 'selectBase' },
  { type: 'selectAbility', ability: 'overdrive' },
  { type: 'selectAbility', ability: 'flare' },
  { type: 'upgradeSelected' },
  { type: 'sellSelected' },
  { type: 'repairAll' },
  { type: 'upgradeBase', track: 'fortify' },
];

describe('FB-21: modal-owned actions only (isActionAllowedWithModal / shouldBlockAction)', () => {
  it('pause modal allows only its own buttons/navigation', () => {
    const allowed: UIAction[] = [
      { type: 'closeModal' },
      { type: 'openModal', modal: 'settings' },
      { type: 'openModal', modal: 'confirmNew' },
      { type: 'openModal', modal: 'confirmQuit' },
    ];
    const blocked: UIAction[] = [
      { type: 'newGame' },
      { type: 'continue' },
      { type: 'confirmNewGame' },
      { type: 'toTitle' },
      { type: 'updateSetting', patch: { volume: 0.1 } },
      { type: 'dismissTutorial' },
      { type: 'restartRun' },
      { type: 'continueEndless' },
      { type: 'openModal', modal: 'help' },
      { type: 'openModal', modal: 'pause' },
      ...GAMEPLAY_ACTIONS,
    ];
    for (const a of allowed) expect(isActionAllowedWithModal(a, 'pause', null)).toBe(true);
    for (const a of blocked) expect(isActionAllowedWithModal(a, 'pause', null)).toBe(false);
  });

  it('settings modal allows closeModal/updateSetting, and openModal(pause) only when it came from pause', () => {
    expect(isActionAllowedWithModal({ type: 'closeModal' }, 'settings', null)).toBe(true);
    expect(isActionAllowedWithModal({ type: 'updateSetting', patch: { muted: true } }, 'settings', null)).toBe(true);
    expect(isActionAllowedWithModal({ type: 'openModal', modal: 'pause' }, 'settings', null)).toBe(false);
    expect(isActionAllowedWithModal({ type: 'newGame' }, 'settings', null)).toBe(false);
    expect(isActionAllowedWithModal({ type: 'confirmNewGame' }, 'settings', null)).toBe(false);
    expect(isActionAllowedWithModal({ type: 'toTitle' }, 'settings', null)).toBe(false);
    for (const a of GAMEPLAY_ACTIONS) {
      expect(isActionAllowedWithModal(a, 'settings', 'pause')).toBe(false);
    }
    // Pause -> settings: the UI close button emits openModal('pause') when returnModal === 'pause'.
    expect(isActionAllowedWithModal({ type: 'openModal', modal: 'pause' }, 'settings', 'pause')).toBe(true);
    expect(isActionAllowedWithModal({ type: 'openModal', modal: 'help' }, 'settings', 'pause')).toBe(false);
    expect(isActionAllowedWithModal({ type: 'closeModal' }, 'settings', 'pause')).toBe(true);
    expect(isActionAllowedWithModal({ type: 'updateSetting', patch: { volume: 0.5 } }, 'settings', 'pause')).toBe(true);
  });

  it('help/confirmNew/confirmQuit modals only allow their own buttons', () => {
    expect(isActionAllowedWithModal({ type: 'closeModal' }, 'help', null)).toBe(true);
    expect(isActionAllowedWithModal({ type: 'updateSetting', patch: {} }, 'help', null)).toBe(false);
    expect(isActionAllowedWithModal({ type: 'newGame' }, 'help', null)).toBe(false);
    expect(isActionAllowedWithModal({ type: 'confirmNewGame' }, 'help', null)).toBe(false);

    expect(isActionAllowedWithModal({ type: 'closeModal' }, 'confirmNew', null)).toBe(true);
    expect(isActionAllowedWithModal({ type: 'confirmNewGame' }, 'confirmNew', null)).toBe(true);
    expect(isActionAllowedWithModal({ type: 'newGame' }, 'confirmNew', null)).toBe(false);
    expect(isActionAllowedWithModal({ type: 'toTitle' }, 'confirmNew', null)).toBe(false);
    expect(isActionAllowedWithModal({ type: 'updateSetting', patch: {} }, 'confirmNew', null)).toBe(false);

    expect(isActionAllowedWithModal({ type: 'closeModal' }, 'confirmQuit', null)).toBe(true);
    expect(isActionAllowedWithModal({ type: 'toTitle' }, 'confirmQuit', null)).toBe(true);
    expect(isActionAllowedWithModal({ type: 'newGame' }, 'confirmQuit', null)).toBe(false);
    expect(isActionAllowedWithModal({ type: 'confirmNewGame' }, 'confirmQuit', null)).toBe(false);
    expect(isActionAllowedWithModal({ type: 'updateSetting', patch: {} }, 'confirmQuit', null)).toBe(false);
  });

  it('title settings modal blocks background newGame/continue/openModal(help) but allows modal controls (R3-03)', () => {
    const titleSettings = ctx({ screen: 'title', phase: 'prep', modal: 'settings', returnModal: null, paused: false });
    expect(shouldBlockAction({ type: 'newGame' }, titleSettings)).toBe(true);
    expect(shouldBlockAction({ type: 'continue' }, titleSettings)).toBe(true);
    expect(shouldBlockAction({ type: 'openModal', modal: 'help' }, titleSettings)).toBe(true);
    expect(shouldBlockAction({ type: 'openModal', modal: 'settings' }, titleSettings)).toBe(true);
    expect(shouldBlockAction({ type: 'openModal', modal: 'pause' }, titleSettings)).toBe(true);
    expect(shouldBlockAction({ type: 'confirmNewGame' }, titleSettings)).toBe(true);
    expect(shouldBlockAction({ type: 'toTitle' }, titleSettings)).toBe(true);
    expect(shouldBlockAction({ type: 'closeModal' }, titleSettings)).toBe(false);
    expect(shouldBlockAction({ type: 'updateSetting', patch: { volume: 0.3 } }, titleSettings)).toBe(false);
  });

  it('title confirmNew modal blocks background newGame/help/settings; confirmNewGame and closeModal pass', () => {
    const titleConfirmNew = ctx({ screen: 'title', phase: 'prep', modal: 'confirmNew', returnModal: null });
    expect(shouldBlockAction({ type: 'newGame' }, titleConfirmNew)).toBe(true);
    expect(shouldBlockAction({ type: 'openModal', modal: 'help' }, titleConfirmNew)).toBe(true);
    expect(shouldBlockAction({ type: 'openModal', modal: 'settings' }, titleConfirmNew)).toBe(true);
    expect(shouldBlockAction({ type: 'continue' }, titleConfirmNew)).toBe(true);
    expect(shouldBlockAction({ type: 'confirmNewGame' }, titleConfirmNew)).toBe(false);
    expect(shouldBlockAction({ type: 'closeModal' }, titleConfirmNew)).toBe(false);
  });

  it('pause modal in prep blocks background startWave/tools/upgrade; modal nav + close pass', () => {
    const pausePrep = ctx({ phase: 'prep', modal: 'pause', paused: true });
    expect(shouldBlockAction({ type: 'startWave' }, pausePrep)).toBe(true);
    expect(shouldBlockAction({ type: 'selectTool', tool: 'barricade' }, pausePrep)).toBe(true);
    expect(shouldBlockAction({ type: 'selectBase' }, pausePrep)).toBe(true);
    expect(shouldBlockAction({ type: 'upgradeBase', track: 'fortify' }, pausePrep)).toBe(true);
    expect(shouldBlockAction({ type: 'newGame' }, pausePrep)).toBe(true);
    expect(shouldBlockAction({ type: 'openModal', modal: 'settings' }, pausePrep)).toBe(false);
    expect(shouldBlockAction({ type: 'openModal', modal: 'confirmNew' }, pausePrep)).toBe(false);
    expect(shouldBlockAction({ type: 'openModal', modal: 'confirmQuit' }, pausePrep)).toBe(false);
    expect(shouldBlockAction({ type: 'closeModal' }, pausePrep)).toBe(false);
  });
});

describe('FB-22: victory/defeat end-phase guards', () => {
  it('isEndPhase only matches victory and defeat', () => {
    expect(isEndPhase('victory')).toBe(true);
    expect(isEndPhase('defeat')).toBe(true);
    expect(isEndPhase('prep')).toBe(false);
    expect(isEndPhase('combat')).toBe(false);
  });

  it('victory overlay allows only continueEndless/toTitle; defeat only restartRun/toTitle', () => {
    const victory = ctx({ phase: 'victory' });
    const defeat = ctx({ phase: 'defeat' });
    expect(isActionAllowedInEndPhase({ type: 'continueEndless' }, 'victory')).toBe(true);
    expect(isActionAllowedInEndPhase({ type: 'continueEndless' }, 'defeat')).toBe(false);
    expect(isActionAllowedInEndPhase({ type: 'restartRun' }, 'defeat')).toBe(true);
    expect(isActionAllowedInEndPhase({ type: 'restartRun' }, 'victory')).toBe(false);
    expect(isActionAllowedInEndPhase({ type: 'toTitle' }, 'victory')).toBe(true);
    expect(isActionAllowedInEndPhase({ type: 'toTitle' }, 'defeat')).toBe(true);

    for (const phase of ['victory', 'defeat'] as const) {
      const c = ctx({ phase });
      for (const a of GAMEPLAY_ACTIONS) expect(shouldBlockAction(a, c)).toBe(true);
      expect(shouldBlockAction({ type: 'newGame' }, c)).toBe(true);
      expect(shouldBlockAction({ type: 'continue' }, c)).toBe(true);
      expect(shouldBlockAction({ type: 'confirmNewGame' }, c)).toBe(true);
      expect(shouldBlockAction({ type: 'openModal', modal: 'pause' }, c)).toBe(true);
      expect(shouldBlockAction({ type: 'openModal', modal: 'settings' }, c)).toBe(true);
      expect(shouldBlockAction({ type: 'openModal', modal: 'help' }, c)).toBe(true);
      expect(shouldBlockAction({ type: 'closeModal' }, c)).toBe(true);
      expect(shouldBlockAction({ type: 'updateSetting', patch: { volume: 0.2 } }, c)).toBe(true);
      expect(shouldBlockAction({ type: 'dismissTutorial' }, c)).toBe(true);
    }
    expect(shouldBlockAction({ type: 'continueEndless' }, victory)).toBe(false);
    expect(shouldBlockAction({ type: 'toTitle' }, victory)).toBe(false);
    expect(shouldBlockAction({ type: 'restartRun' }, defeat)).toBe(false);
    expect(shouldBlockAction({ type: 'toTitle' }, defeat)).toBe(false);

    // Every action type is denied in end phase except the explicit overlay buttons.
    for (const type of ALL_ACTION_TYPES) {
      if (type === 'continueEndless' || type === 'restartRun' || type === 'toTitle') continue;
      const action = { type, modal: 'settings', patch: {}, tool: 'barricade', ability: 'flare', track: 'fortify', speed: 2, child: null } as unknown as UIAction;
      expect(shouldBlockAction(action, victory)).toBe(true);
      expect(shouldBlockAction(action, defeat)).toBe(true);
    }
  });

  it('paused Space state blocks gameplay actions but keeps modal/settings/dismiss actions usable', () => {
    const pausedPrep = ctx({ phase: 'prep', paused: true });
    for (const a of GAMEPLAY_ACTIONS) expect(shouldBlockAction(a, pausedPrep)).toBe(true);
    expect(shouldBlockAction({ type: 'openModal', modal: 'settings' }, pausedPrep)).toBe(false);
    expect(shouldBlockAction({ type: 'openModal', modal: 'pause' }, pausedPrep)).toBe(false);
    expect(shouldBlockAction({ type: 'closeModal' }, pausedPrep)).toBe(false);
    expect(shouldBlockAction({ type: 'dismissTutorial' }, pausedPrep)).toBe(false);
    expect(shouldBlockAction({ type: 'updateSetting', patch: { volume: 0.4 } }, pausedPrep)).toBe(false);
  });

  it('real Game state is untouched when end-phase gameplay actions are filtered by the guard', () => {
    const game = Game.newGame(42);
    expect(tryStartWave(game).ok).toBe(true);
    game.drainEvents();
    const endCtx = ctx({ phase: 'victory' });
    const before = clone(game.state);
    let executed = 0;
    for (const action of [...GAMEPLAY_ACTIONS, { type: 'newGame' } as UIAction]) {
      if (shouldBlockAction(action, endCtx)) continue;
      executed += 1;
      if (action.type === 'selectAbility' && action.ability) tryUseAbility(game, action.ability);
    }
    expect(executed).toBe(0);
    expect(clone(game.state)).toEqual(before);
    expect(game.state.abilities.cooldown).toEqual({ flare: 0, overdrive: 0 });
    expect(game.state.abilities.overdriveTimer).toBe(0);
  });
});

describe('FB-23: flare target bounds + invalid-target feedback', () => {
  it('validates the same tile bounds Game.useAbility accepts', () => {
    expect(FLARE_INVALID_TARGET_MESSAGE).toBe('섬광탄을 터뜨릴 지점을 지정하세요.');
    expect(isFlareTargetInBounds(null)).toBe(false);
    expect(isFlareTargetInBounds(undefined)).toBe(false);
    expect(isFlareTargetInBounds({ x: Number.NaN, y: 5 })).toBe(false);
    expect(isFlareTargetInBounds({ x: 5, y: Number.POSITIVE_INFINITY })).toBe(false);
    expect(isFlareTargetInBounds({ x: -0.01, y: 5 })).toBe(false);
    expect(isFlareTargetInBounds({ x: GRID_W + 0.01, y: 5 })).toBe(false);
    expect(isFlareTargetInBounds({ x: 5, y: -1 })).toBe(false);
    expect(isFlareTargetInBounds({ x: 5, y: GRID_H + 0.01 })).toBe(false);
    expect(isFlareTargetInBounds({ x: 0, y: 0 })).toBe(true);
    expect(isFlareTargetInBounds({ x: GRID_W, y: GRID_H })).toBe(true);
    expect(isFlareTargetInBounds({ x: 7.5, y: 5.5 })).toBe(true);
  });

  it('invalid flare clicks fail with the toast message and leave targeting/cooldowns unchanged; valid clicks fire', () => {
    const game = Game.newGame(11);
    const prepFlare = tryUseAbility(game, 'flare', { x: 5, y: 5 });
    expect(prepFlare.ok).toBe(false);
    if (!prepFlare.ok) expect(prepFlare.reason).toBe('not_combat');
    expect(tryStartWave(game).ok).toBe(true);
    game.drainEvents();

    const before = clone(game.state);
    const bad = tryUseAbility(game, 'flare', { x: -1, y: 5 });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.reason).toBe('invalid_target');
      expect(bad.message).toBe(FLARE_INVALID_TARGET_MESSAGE);
    }
    const bad2 = tryUseAbility(game, 'flare', { x: GRID_W + 1, y: 5 });
    expect(bad2.ok).toBe(false);
    if (!bad2.ok) expect(bad2.message).toBe(FLARE_INVALID_TARGET_MESSAGE);
    expect(clone(game.state)).toEqual(before);
    expect(game.state.abilities.cooldown.flare).toBe(0);

    const good = tryUseAbility(game, 'flare', { x: 7.5, y: 5.5 });
    expect(good.ok).toBe(true);
    expect(game.state.abilities.cooldown.flare).toBeGreaterThan(0);
  });
});

describe('FB-26 cooperation: failed ability/upgrade/sell/repair/base actions never change state', () => {
  it('repairAll / upgradeSelected / sellSelected failures return messages and leave state untouched', () => {
    const game = Game.newGame(3);
    game.drainEvents();
    const before = clone(game.state);
    const repair = tryRepairAll(game);
    expect(repair.ok).toBe(false);
    if (!repair.ok) expect(repair.message.length).toBeGreaterThan(0);
    const up = tryUpgradeSelected(game, null);
    expect(up.ok).toBe(false);
    if (!up.ok) expect(up.reason).toBe('not_found');
    const sell = trySellSelected(game, { kind: 'barricade', id: 999 });
    expect(sell.ok).toBe(false);
    if (!sell.ok) expect(sell.reason).toBe('not_found');
    expect(clone(game.state)).toEqual(before);
    expect(game.drainEvents()).toHaveLength(0);
  });

  it('barricade upgrade failure (insufficient scrap) leaves tier/hp/scrap/investment unchanged', () => {
    const game = Game.newGame(5);
    const cell = game.getValidCells('barricade')[0];
    expect(tryPlaceTool(game, 'barricade', cell).ok).toBe(true);
    const id = game.state.barricades[0].id;
    expect(tryUpgradeSelected(game, { kind: 'barricade', id }).ok).toBe(true); // tier 2 (+35)
    expect(tryUpgradeSelected(game, { kind: 'barricade', id }).ok).toBe(true); // tier 3 (+70), scrap 95
    game.drainEvents();
    const before = clone(game.state);
    const res = tryUpgradeSelected(game, { kind: 'barricade', id }); // tier 4 costs 130 > 95
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toBe('insufficient_scrap');
      expect(res.message).toBe('잔해가 부족합니다.');
    }
    expect(clone(game.state)).toEqual(before);
    expect(game.drainEvents()).toHaveLength(0);
  });

  it('base upgrade failure (insufficient scrap) leaves levels/scrap/core untouched', () => {
    const game = Game.newGame(6);
    expect(tryUpgradeBase(game, 'fortify').ok).toBe(true); // 80
    expect(tryUpgradeBase(game, 'armory').ok).toBe(true); // 90 -> scrap 50
    game.drainEvents();
    const before = clone(game.state);
    const res = tryUpgradeBase(game, 'fortify'); // Lv2 costs 160
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe('insufficient_scrap');
    expect(clone(game.state)).toEqual(before);
    expect(game.state.base.levels).toEqual({ fortify: 1, armory: 1, survivors: 0 });
    expect(game.state.scrap).toBe(50);
    expect(game.drainEvents()).toHaveLength(0);
  });

  it('max-level failures for base track, tower and barricade never mutate state', () => {
    const game = Game.newGame(7);
    game.state.scrap = 5000;
    for (let i = 0; i < 3; i += 1) expect(tryUpgradeBase(game, 'fortify').ok).toBe(true);
    const pad = TOWER_PADS[0].cell;
    expect(tryPlaceTool(game, 'pistol', pad).ok).toBe(true);
    const towerId = game.state.towers[0].id;
    for (let i = 0; i < 3; i += 1) expect(tryUpgradeSelected(game, { kind: 'tower', id: towerId }).ok).toBe(true);
    const cell = game.getValidCells('barricade')[0];
    expect(tryPlaceTool(game, 'barricade', cell).ok).toBe(true);
    const barId = game.state.barricades[0].id;
    for (let i = 0; i < 3; i += 1) expect(tryUpgradeSelected(game, { kind: 'barricade', id: barId }).ok).toBe(true);
    game.drainEvents();
    const before = clone(game.state);

    const baseRes = tryUpgradeBase(game, 'fortify');
    expect(baseRes.ok).toBe(false);
    if (!baseRes.ok) {
      expect(baseRes.reason).toBe('max_level');
      expect(baseRes.message.length).toBeGreaterThan(0);
    }
    const towerRes = tryUpgradeSelected(game, { kind: 'tower', id: towerId });
    expect(towerRes.ok).toBe(false);
    if (!towerRes.ok) expect(towerRes.reason).toBe('max_level');
    const barRes = tryUpgradeSelected(game, { kind: 'barricade', id: barId });
    expect(barRes.ok).toBe(false);
    if (!barRes.ok) expect(barRes.reason).toBe('max_level');

    expect(clone(game.state)).toEqual(before);
    expect(game.state.base.levels.fortify).toBe(3);
    expect(game.state.towers[0].level).toBe(4);
    expect(game.state.barricades[0].tier).toBe(4);
    expect(game.drainEvents()).toHaveLength(0);
  });

  it('ability failures (cooldown / not combat) return messages without touching cooldowns, timer or scrap', () => {
    const game = Game.newGame(8);
    game.drainEvents();
    const prepBefore = clone(game.state);
    const notCombat = tryUseAbility(game, 'overdrive');
    expect(notCombat.ok).toBe(false);
    if (!notCombat.ok) expect(notCombat.reason).toBe('not_combat');
    expect(clone(game.state)).toEqual(prepBefore);

    expect(tryStartWave(game).ok).toBe(true);
    game.drainEvents();
    expect(tryUseAbility(game, 'overdrive').ok).toBe(true);
    game.drainEvents();
    const afterOverdrive = clone(game.state);
    const odFail = tryUseAbility(game, 'overdrive');
    expect(odFail.ok).toBe(false);
    if (!odFail.ok) {
      expect(odFail.reason).toBe('cooldown');
      expect(odFail.message.length).toBeGreaterThan(0);
    }
    expect(clone(game.state)).toEqual(afterOverdrive);
    expect(game.drainEvents()).toHaveLength(0);

    expect(tryUseAbility(game, 'flare', { x: 7, y: 5 }).ok).toBe(true);
    game.drainEvents();
    const afterFlare = clone(game.state);
    const flareFail = tryUseAbility(game, 'flare', { x: 7, y: 5 });
    expect(flareFail.ok).toBe(false);
    if (!flareFail.ok) {
      expect(flareFail.reason).toBe('cooldown');
      expect(flareFail.message.length).toBeGreaterThan(0);
    }
    expect(clone(game.state)).toEqual(afterFlare);
    expect(game.drainEvents()).toHaveLength(0);
  });
});
