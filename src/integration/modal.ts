import type { ModalId } from '../ui/types';
import type { GamePhase } from '../game/types';

export interface ModalState {
  modal: ModalId;
  returnModal: ModalId;
  paused: boolean;
}
export type ModalOpenId = Exclude<ModalId, null>;
export interface ModalContext {
  screen: 'title' | 'playing';
  phase: GamePhase;
}

export function canOpenPause(ctx: ModalContext): boolean {
  return ctx.screen === 'playing' && (ctx.phase === 'prep' || ctx.phase === 'combat');
}

export function openModal(state: ModalState, modal: ModalOpenId, ctx: ModalContext): ModalState {
  if (modal === 'pause') {
    if (!canOpenPause(ctx)) return state;
    return { modal: 'pause', returnModal: null, paused: true };
  }
  if (state.modal === modal) return state;
  if (ctx.screen === 'title') {
    return { modal, returnModal: null, paused: state.paused };
  }
  const returnModal = state.modal !== null ? state.modal : null;
  return { modal, returnModal, paused: state.paused };
}

export function closeModal(state: ModalState, ctx: ModalContext): ModalState {
  void ctx;
  if (state.modal === null) {
    return { modal: null, returnModal: null, paused: state.paused };
  }
  if (state.modal === 'pause') {
    return { modal: null, returnModal: null, paused: false };
  }
  if (state.returnModal !== null) {
    return {
      modal: state.returnModal,
      returnModal: null,
      paused: state.returnModal === 'pause' ? true : state.paused,
    };
  }
  return { modal: null, returnModal: null, paused: state.paused };
}

export function dismissModals(): ModalState {
  return { modal: null, returnModal: null, paused: false };
}
