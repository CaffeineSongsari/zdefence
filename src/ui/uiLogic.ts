import type { GameState } from '../game/types';
import type { UiState } from './types';

/** True when `ui.selected` still points at an object that exists in the run. */
export function hasLiveSelection(
  state: Pick<GameState, 'barricades' | 'towers'>,
  selected: UiState['selected'],
): boolean {
  if (!selected) return false;
  if (selected.kind === 'barricade') {
    return (state.barricades ?? []).some((b) => b.id === selected.id);
  }
  return (state.towers ?? []).some((t) => t.id === selected.id);
}

/**
 * FB-19 / R3-01: the first-run tutorial is tucked away while a prep management
 * panel (base upgrades or the selected-object card) is open. `ui.tutorialVisible`
 * itself is left untouched so the tutorial returns when the panel closes.
 */
export function tutorialSuppressedByPanel(
  state: Pick<GameState, 'phase' | 'barricades' | 'towers'>,
  ui: Pick<UiState, 'screen' | 'basePanelOpen' | 'selected'>,
): boolean {
  if (ui.screen !== 'playing' || state.phase !== 'prep') return false;
  return Boolean(ui.basePanelOpen) || hasLiveSelection(state, ui.selected);
}

/** Effective tutorial-panel visibility (ui.tutorialVisible minus panel suppression). */
export function isTutorialPanelVisible(
  state: Pick<GameState, 'phase' | 'barricades' | 'towers'>,
  ui: Pick<UiState, 'screen' | 'tutorialVisible' | 'basePanelOpen' | 'selected'>,
): boolean {
  return (
    ui.screen === 'playing' &&
    Boolean(ui.tutorialVisible) &&
    !tutorialSuppressedByPanel(state, ui)
  );
}

export interface TabTrapPlan {
  preventDefault: boolean;
  /** Index in the dialog's focusable list to focus, or null when the browser default is fine. */
  focusIndex: number | null;
}

/**
 * FB-21 / R3-03: decides how Tab/Shift+Tab behaves inside an aria-modal dialog.
 * `activeIndex` is -1 whenever focus is not on one of the dialog's focusable items
 * (e.g. BODY after clicking non-focusable content, or the dialog container itself).
 */
export function planTabTrap(count: number, activeIndex: number, shiftKey: boolean): TabTrapPlan {
  if (count <= 0) return { preventDefault: true, focusIndex: null };
  if (activeIndex < 0 || activeIndex >= count) {
    return { preventDefault: true, focusIndex: shiftKey ? count - 1 : 0 };
  }
  if (shiftKey) {
    return activeIndex === 0
      ? { preventDefault: true, focusIndex: count - 1 }
      : { preventDefault: false, focusIndex: null };
  }
  return activeIndex === count - 1
    ? { preventDefault: true, focusIndex: 0 }
    : { preventDefault: false, focusIndex: null };
}
