import { describe, expect, it } from 'vitest';
import { Game } from '../../src/game/game';
import { TOWER_PADS } from '../../src/game/map';
import { tryPlaceTool, tryStartWave, tryUseAbility } from '../../src/integration/actions';
import {
  PAUSED_BLOCKED_ACTIONS,
  isGameplayActionBlocked,
  isHotkeyAllowedWhilePaused,
  isInputBlocked,
  mapHotkey,
  shouldIgnoreCanvasInput,
  shouldIgnoreGameplayAction,
} from '../../src/integration/input';
import type { UIAction } from '../../src/ui/types';

const UI_ACTION_TYPES: readonly UIAction['type'][] = [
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

describe('pause/modal input gate (FB-07 / R4-03)', () => {
  it('isInputBlocked is true for Space pause or any open modal', () => {
    expect(isInputBlocked({ paused: false, modal: null })).toBe(false);
    expect(isInputBlocked({ paused: true, modal: null })).toBe(true);
    expect(isInputBlocked({ paused: false, modal: 'settings' })).toBe(true);
    expect(isInputBlocked({ paused: false, modal: 'pause' })).toBe(true);
    expect(isInputBlocked({ paused: false, modal: 'help' })).toBe(true);
    expect(isInputBlocked({ paused: false, modal: 'confirmNew' })).toBe(true);
    expect(isInputBlocked({ paused: true, modal: 'pause' })).toBe(true);
  });

  it('while paused only Space (togglePause) is allowed among hotkeys', () => {
    const keys: Array<[string, string]> = [
      ['e', 'KeyE'],
      ['q', 'KeyQ'],
      ['f', 'KeyF'],
      ['1', 'Digit1'],
      ['2', 'Digit2'],
      ['3', 'Digit3'],
      ['4', 'Digit4'],
      ['5', 'Digit5'],
      ['Enter', 'Enter'],
      ['Escape', 'Escape'],
    ];
    for (const [key, code] of keys) {
      const intent = mapHotkey({ key, code });
      expect(intent).not.toBeNull();
      expect(isHotkeyAllowedWhilePaused(intent!)).toBe(false);
    }
    expect(isHotkeyAllowedWhilePaused(mapHotkey({ key: ' ', code: 'Space' })!)).toBe(true);
  });

  it('blocks every gameplay action while paused/modal but keeps meta/modal actions usable', () => {
    const blocked: UIAction['type'][] = [
      'startWave',
      'setSpeed',
      'selectTool',
      'selectBase',
      'selectAbility',
      'upgradeSelected',
      'sellSelected',
      'repairAll',
      'upgradeBase',
    ];
    for (const type of blocked) {
      expect(isGameplayActionBlocked(type)).toBe(true);
      expect(shouldIgnoreGameplayAction(type, { paused: true, modal: null })).toBe(true);
      expect(shouldIgnoreGameplayAction(type, { paused: false, modal: 'settings' })).toBe(true);
      expect(shouldIgnoreGameplayAction(type, { paused: false, modal: null })).toBe(false);
    }
    const allowed = UI_ACTION_TYPES.filter((t) => !PAUSED_BLOCKED_ACTIONS.has(t));
    expect(new Set([...blocked, ...allowed])).toEqual(new Set(UI_ACTION_TYPES));
    for (const type of allowed) {
      expect(isGameplayActionBlocked(type)).toBe(false);
      expect(shouldIgnoreGameplayAction(type, { paused: true, modal: null })).toBe(false);
      expect(shouldIgnoreGameplayAction(type, { paused: false, modal: 'settings' })).toBe(false);
    }
  });

  it('canvas pointer input is blocked on title, during Space pause and while a modal is open', () => {
    expect(shouldIgnoreCanvasInput('title', { paused: false, modal: null })).toBe(true);
    expect(shouldIgnoreCanvasInput('playing', { paused: false, modal: null })).toBe(false);
    expect(shouldIgnoreCanvasInput('playing', { paused: true, modal: null })).toBe(true);
    expect(shouldIgnoreCanvasInput('playing', { paused: false, modal: 'pause' })).toBe(true);
    expect(shouldIgnoreCanvasInput('playing', { paused: false, modal: 'settings' })).toBe(true);
    expect(shouldIgnoreCanvasInput('playing', { paused: true, modal: 'pause' })).toBe(true);
  });

  it('real Game combat stays unchanged when paused inputs are filtered by the gate (E/Q/canvas/UI)', () => {
    const game = Game.newGame(1234);
    expect(tryPlaceTool(game, 'barricade', { x: 2, y: 1 }).ok).toBe(true);
    const pad = TOWER_PADS[0].cell;
    expect(tryPlaceTool(game, 'pistol', pad).ok).toBe(true);
    expect(tryStartWave(game).ok).toBe(true);

    const blockedState = { paused: true, modal: null as null };
    const before = JSON.parse(JSON.stringify(game.state)) as unknown;

    // Keyboard E / Q / F / 1 / 5 / Escape / Enter while paused: all ignored except Space.
    for (const [key, code] of [
      ['e', 'KeyE'],
      ['q', 'KeyQ'],
      ['f', 'KeyF'],
      ['1', 'Digit1'],
      ['5', 'Digit5'],
      ['Escape', 'Escape'],
      ['Enter', 'Enter'],
    ]) {
      const intent = mapHotkey({ key, code })!;
      if (isHotkeyAllowedWhilePaused(intent)) {
        throw new Error(`unexpected hotkey allowed while paused: ${intent}`);
      }
      // App returns before dispatching; Game must never be called.
    }

    // Canvas click on a board cell / enemy area while paused: App's canvas guard returns early.
    expect(shouldIgnoreCanvasInput('playing', blockedState)).toBe(true);

    // HUD ability/tool buttons while paused: all gameplay actions are filtered.
    const pausedActions: UIAction[] = [
      { type: 'selectAbility', ability: 'overdrive' },
      { type: 'selectAbility', ability: 'flare' },
      { type: 'selectTool', tool: 'barricade' },
      { type: 'selectBase' },
      { type: 'setSpeed', speed: 2 },
      { type: 'startWave' },
    ];
    let dispatched = 0;
    for (const action of pausedActions) {
      if (shouldIgnoreGameplayAction(action.type, blockedState)) continue;
      dispatched += 1;
      if (action.type === 'selectAbility' && action.ability) {
        tryUseAbility(game, action.ability);
      }
    }
    expect(dispatched).toBe(0);

    // State (abilities/cooldowns/defenses/scrap/selection-irrelevant sim data) is untouched.
    expect(JSON.parse(JSON.stringify(game.state))).toEqual(before);
    expect(game.state.abilities.cooldown).toEqual({ flare: 0, overdrive: 0 });
    expect(game.state.abilities.overdriveTimer).toBe(0);
    expect(game.state.scrap).toBe((before as { scrap: number }).scrap);
    expect(game.state.towers).toHaveLength(1);
    expect(game.state.barricades).toHaveLength(1);

    // Control: when not paused the same overdrive action does mutate the game.
    expect(shouldIgnoreGameplayAction('selectAbility', { paused: false, modal: null })).toBe(false);
    const res = tryUseAbility(game, 'overdrive');
    expect(res.ok).toBe(true);
    expect(game.state.abilities.overdriveTimer).toBeGreaterThan(0);
    expect(game.state.abilities.cooldown.overdrive).toBeGreaterThan(0);
  });
});
