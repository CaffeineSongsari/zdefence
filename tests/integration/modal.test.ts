import { describe, expect, it } from 'vitest';
import {
  canOpenPause,
  closeModal,
  dismissModals,
  openModal,
  type ModalContext,
  type ModalState,
} from '../../src/integration/modal';
import type { GamePhase } from '../../src/game/types';

const TITLE: ModalContext = { screen: 'title', phase: 'prep' };
const PLAYING_PREP: ModalContext = { screen: 'playing', phase: 'prep' };
const PLAYING_COMBAT: ModalContext = { screen: 'playing', phase: 'combat' };
const PLAYING_VICTORY: ModalContext = { screen: 'playing', phase: 'victory' };
const PLAYING_DEFEAT: ModalContext = { screen: 'playing', phase: 'defeat' };

function state(modal: ModalState['modal'], returnModal: ModalState['returnModal'] = null, paused = false): ModalState {
  return { modal, returnModal, paused };
}

describe('canOpenPause', () => {
  it('allows pause only while playing in prep or combat', () => {
    expect(canOpenPause(PLAYING_PREP)).toBe(true);
    expect(canOpenPause(PLAYING_COMBAT)).toBe(true);
    expect(canOpenPause(PLAYING_VICTORY)).toBe(false);
    expect(canOpenPause(PLAYING_DEFEAT)).toBe(false);
    expect(canOpenPause({ screen: 'title', phase: 'prep' })).toBe(false);
    expect(canOpenPause({ screen: 'title', phase: 'combat' })).toBe(false);
    const phases: GamePhase[] = ['prep', 'combat', 'victory', 'defeat'];
    for (const phase of phases) {
      expect(canOpenPause({ screen: 'title', phase })).toBe(false);
      expect(canOpenPause({ screen: 'playing', phase })).toBe(phase === 'prep' || phase === 'combat');
    }
  });
});

describe('openModal - pause', () => {
  it('opens pause and sets paused in playing prep/combat', () => {
    const before = state(null);
    const snapshot = { ...before };
    const next = openModal(before, 'pause', PLAYING_PREP);
    expect(next).not.toBe(before);
    expect(next).toEqual({ modal: 'pause', returnModal: null, paused: true });
    expect(before).toEqual(snapshot);

    const nextCombat = openModal(state(null), 'pause', PLAYING_COMBAT);
    expect(nextCombat).toEqual({ modal: 'pause', returnModal: null, paused: true });
  });

  it('ignores pause on title, victory and defeat', () => {
    const initial = state(null);
    expect(openModal(initial, 'pause', TITLE)).toBe(initial);
    expect(openModal(initial, 'pause', PLAYING_VICTORY)).toBe(initial);
    expect(openModal(initial, 'pause', PLAYING_DEFEAT)).toBe(initial);
    expect(openModal(initial, 'pause', { screen: 'title', phase: 'victory' })).toBe(initial);
  });

  it('ignores pause when another modal is open? only context matters: still opens pause', () => {
    // While playing prep, opening pause replaces any current modal and clears returnModal.
    const next = openModal(state('settings', 'help', false), 'pause', PLAYING_PREP);
    expect(next).toEqual({ modal: 'pause', returnModal: null, paused: true });
    const nextAgain = openModal(state('pause', null, true), 'pause', PLAYING_COMBAT);
    expect(nextAgain).not.toBeUndefined();
    expect(nextAgain).toEqual({ modal: 'pause', returnModal: null, paused: true });
  });
});

describe('openModal - title modals', () => {
  it('opens settings/help/confirmNew on title with returnModal null and paused preserved', () => {
    for (const modal of ['settings', 'help', 'confirmNew', 'confirmQuit'] as const) {
      const before = state(null, null, false);
      const next = openModal(before, modal, TITLE);
      expect(next).not.toBe(before);
      expect(next).toEqual({ modal, returnModal: null, paused: false });
      expect(before).toEqual({ modal: null, returnModal: null, paused: false });
    }
  });

  it('preserves paused flag on title', () => {
    const next = openModal(state(null, null, true), 'settings', TITLE);
    expect(next).toEqual({ modal: 'settings', returnModal: null, paused: true });
  });

  it('replaces a different title modal without remembering it', () => {
    const next = openModal(state('help', null, false), 'settings', TITLE);
    expect(next).toEqual({ modal: 'settings', returnModal: null, paused: false });
  });

  it('keeps the same modal state unchanged when it is already open on title', () => {
    const before = state('settings', null, false);
    expect(openModal(before, 'settings', TITLE)).toBe(before);
    // Even if returnModal is weird, same-modal is a no-op that keeps returnModal.
    const odd = state('settings', 'pause', true);
    expect(openModal(odd, 'settings', TITLE)).toBe(odd);
  });
});

describe('openModal - playing modals', () => {
  it('opens a modal from no modal without paused change', () => {
    const before = state(null, null, false);
    const next = openModal(before, 'settings', PLAYING_PREP);
    expect(next).not.toBe(before);
    expect(next).toEqual({ modal: 'settings', returnModal: null, paused: false });
    expect(before).toEqual({ modal: null, returnModal: null, paused: false });

    const help = openModal(state(null, null, false), 'help', PLAYING_COMBAT);
    expect(help).toEqual({ modal: 'help', returnModal: null, paused: false });
  });

  it('does not set paused when settings/help is opened directly during combat', () => {
    const next = openModal(state(null, null, false), 'settings', PLAYING_COMBAT);
    expect(next).toEqual({ modal: 'settings', returnModal: null, paused: false });
    const help = openModal(state(null, null, false), 'help', PLAYING_PREP);
    expect(help).toEqual({ modal: 'help', returnModal: null, paused: false });
  });

  it('remembers pause as returnModal when opening settings/confirmNew/confirmQuit from pause', () => {
    for (const modal of ['settings', 'confirmNew', 'confirmQuit', 'help'] as const) {
      const pauseState = state('pause', null, true);
      const next = openModal(pauseState, modal, PLAYING_PREP);
      expect(next).not.toBe(pauseState);
      expect(next).toEqual({ modal, returnModal: 'pause', paused: true });
      expect(pauseState).toEqual({ modal: 'pause', returnModal: null, paused: true });
    }
  });

  it('remembers the previous non-pause modal as returnModal and preserves paused', () => {
    const next = openModal(state('settings', null, false), 'confirmNew', PLAYING_COMBAT);
    expect(next).toEqual({ modal: 'confirmNew', returnModal: 'settings', paused: false });
    const fromHelp = openModal(state('help', null, true), 'settings', PLAYING_PREP);
    expect(fromHelp).toEqual({ modal: 'settings', returnModal: 'help', paused: true });
  });

  it('returns state unchanged when the same modal is already open (keeping returnModal)', () => {
    const before = state('settings', 'pause', true);
    expect(openModal(before, 'settings', PLAYING_PREP)).toBe(before);
    expect(openModal(before, 'settings', PLAYING_COMBAT)).toBe(before);
    const titleLike = state('help', null, false);
    expect(openModal(titleLike, 'help', PLAYING_PREP)).toBe(titleLike);
  });

  it('treats victory/defeat as playing for non-pause modals without changing paused', () => {
    const next = openModal(state(null, null, false), 'settings', PLAYING_VICTORY);
    expect(next).toEqual({ modal: 'settings', returnModal: null, paused: false });
  });
});

describe('closeModal', () => {
  it('returns a new closed state when no modal is open, preserving paused', () => {
    const before = state(null, null, false);
    const next = closeModal(before, PLAYING_PREP);
    expect(next).not.toBe(before);
    expect(next).toEqual({ modal: null, returnModal: null, paused: false });

    const paused = state(null, null, true);
    const nextPaused = closeModal(paused, PLAYING_PREP);
    expect(nextPaused).not.toBe(paused);
    expect(nextPaused).toEqual({ modal: null, returnModal: null, paused: true });
  });

  it('resumes when closing pause', () => {
    const before = state('pause', null, true);
    const next = closeModal(before, PLAYING_COMBAT);
    expect(next).not.toBe(before);
    expect(next).toEqual({ modal: null, returnModal: null, paused: false });
    expect(before).toEqual({ modal: 'pause', returnModal: null, paused: true });
  });

  it('returns to pause when closing settings/confirmNew/confirmQuit opened from pause', () => {
    const fromPause = closeModal(state('settings', 'pause', true), PLAYING_PREP);
    expect(fromPause).toEqual({ modal: 'pause', returnModal: null, paused: true });

    const confirm = closeModal(state('confirmNew', 'pause', true), PLAYING_PREP);
    expect(confirm).toEqual({ modal: 'pause', returnModal: null, paused: true });

    const quit = closeModal(state('confirmQuit', 'pause', true), PLAYING_COMBAT);
    expect(quit).toEqual({ modal: 'pause', returnModal: null, paused: true });
  });

  it('returns to the remembered non-pause modal and preserves paused', () => {
    expect(closeModal(state('confirmNew', 'settings', false), PLAYING_PREP)).toEqual({
      modal: 'settings',
      returnModal: null,
      paused: false,
    });
    expect(closeModal(state('settings', 'help', true), PLAYING_PREP)).toEqual({
      modal: 'help',
      returnModal: null,
      paused: true,
    });
  });

  it('closes fully when a non-pause modal has no returnModal, preserving paused', () => {
    const before = state('settings', null, false);
    const next = closeModal(before, PLAYING_PREP);
    expect(next).not.toBe(before);
    expect(next).toEqual({ modal: null, returnModal: null, paused: false });

    const paused = closeModal(state('help', null, true), PLAYING_COMBAT);
    expect(paused).toEqual({ modal: null, returnModal: null, paused: true });

    const confirm = closeModal(state('confirmNew', null, false), TITLE);
    expect(confirm).toEqual({ modal: null, returnModal: null, paused: false });
  });

  it('closes pause back to nothing if returnModal was pause? pause always resumes', () => {
    const next = closeModal(state('pause', 'settings', true), PLAYING_PREP);
    expect(next).toEqual({ modal: null, returnModal: null, paused: false });
  });

  it('does not mutate input', () => {
    const before = state('settings', 'pause', true);
    const snapshot = { ...before };
    closeModal(before, PLAYING_PREP);
    expect(before).toEqual(snapshot);
  });
});

describe('dismissModals and full flows', () => {
  it('dismissModals always returns cleared, unpaused state', () => {
    expect(dismissModals()).toEqual({ modal: null, returnModal: null, paused: false });
    const first = dismissModals();
    const second = dismissModals();
    expect(first).not.toBe(second);
  });

  it('pause -> settings -> close -> pause -> close flow', () => {
    let s: ModalState = state(null, null, false);
    s = openModal(s, 'pause', PLAYING_COMBAT);
    expect(s).toEqual({ modal: 'pause', returnModal: null, paused: true });
    s = openModal(s, 'settings', PLAYING_COMBAT);
    expect(s).toEqual({ modal: 'settings', returnModal: 'pause', paused: true });
    s = openModal(s, 'settings', PLAYING_COMBAT);
    expect(s).toEqual({ modal: 'settings', returnModal: 'pause', paused: true });
    s = closeModal(s, PLAYING_COMBAT);
    expect(s).toEqual({ modal: 'pause', returnModal: null, paused: true });
    s = closeModal(s, PLAYING_COMBAT);
    expect(s).toEqual({ modal: null, returnModal: null, paused: false });
  });

  it('pause -> confirmNew -> close (confirm cancel) -> pause -> confirmNew -> close pause resumes', () => {
    let s: ModalState = state(null, null, false);
    s = openModal(s, 'pause', PLAYING_PREP);
    s = openModal(s, 'confirmNew', PLAYING_PREP);
    expect(s).toEqual({ modal: 'confirmNew', returnModal: 'pause', paused: true });
    s = closeModal(s, PLAYING_PREP);
    expect(s).toEqual({ modal: 'pause', returnModal: null, paused: true });
    s = openModal(s, 'confirmNew', PLAYING_PREP);
    s = closeModal(s, PLAYING_PREP);
    expect(s).toEqual({ modal: 'pause', returnModal: null, paused: true });
    s = closeModal(s, PLAYING_PREP);
    expect(s).toEqual({ modal: null, returnModal: null, paused: false });
  });

  it('dismissModals clears nested modal state', () => {
    const s = openModal(openModal(state(null, null, false), 'pause', PLAYING_PREP), 'help', PLAYING_PREP);
    expect(s).toEqual({ modal: 'help', returnModal: 'pause', paused: true });
    expect(dismissModals()).toEqual({ modal: null, returnModal: null, paused: false });
  });
});
