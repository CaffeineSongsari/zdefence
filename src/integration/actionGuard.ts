/**
 * Action dispatcher guards (FB-21/R3-03, FB-22/R3-04).
 *
 * Second line of defense behind the UI focus trap/inert: the App only executes
 * actions that belong to the currently open modal (or end-of-run overlay).
 * Background buttons activated by stray focus/keyboard shortcuts cannot start
 * a game, open another modal, build, change settings, or resume/pause while a
 * modal/overlay owns the screen.
 */
import type { GamePhase } from '../game/types';
import type { ModalId, UIAction } from '../ui/types';
import { shouldIgnoreGameplayAction } from './input';

export interface ActionGuardContext {
  screen: 'title' | 'playing';
  phase: GamePhase;
  modal: ModalId;
  /** Modal that opened the current modal (used for pause -> settings return). */
  returnModal: ModalId;
  paused: boolean;
}

export function isEndPhase(phase: GamePhase): boolean {
  return phase === 'victory' || phase === 'defeat';
}

/**
 * Actions allowed while a modal is open.
 * Only the modal's own controls: close/cancel, settings inputs, confirm new
 * game, confirm quit -> title, and modal-to-modal navigation.
 */
export function isActionAllowedWithModal(
  action: UIAction,
  modal: ModalId,
  returnModal: ModalId,
): boolean {
  if (modal === null) return true;
  switch (action.type) {
    case 'closeModal':
      return true;
    case 'updateSetting':
      return modal === 'settings';
    case 'confirmNewGame':
      return modal === 'confirmNew';
    case 'toTitle':
      return modal === 'confirmQuit';
    case 'openModal': {
      if (modal === 'pause') {
        // Pause modal buttons: settings / confirmNew / confirmQuit.
        return (
          action.modal === 'settings' ||
          action.modal === 'confirmNew' ||
          action.modal === 'confirmQuit'
        );
      }
      if (modal === 'settings') {
        // The UI emits openModal('pause') when closing settings that was opened
        // from the pause modal (settingsFromPause); otherwise closing uses closeModal.
        return action.modal === 'pause' && returnModal === 'pause';
      }
      return false;
    }
    default:
      return false;
  }
}

/** Actions allowed while the victory/defeat overlay owns the screen. */
export function isActionAllowedInEndPhase(action: UIAction, phase: GamePhase): boolean {
  switch (action.type) {
    case 'continueEndless':
      return phase === 'victory';
    case 'restartRun':
      return phase === 'defeat';
    case 'toTitle':
      return true;
    default:
      return false;
  }
}

/** True when the App action dispatcher must ignore this action. */
export function shouldBlockAction(action: UIAction, ctx: ActionGuardContext): boolean {
  if (!action || typeof action !== 'object') return true;
  if (ctx.modal !== null) {
    return !isActionAllowedWithModal(action, ctx.modal, ctx.returnModal);
  }
  if (ctx.screen === 'playing' && isEndPhase(ctx.phase)) {
    return !isActionAllowedInEndPhase(action, ctx.phase);
  }
  return shouldIgnoreGameplayAction(action.type, { paused: ctx.paused, modal: null });
}
