import { describe, expect, it } from 'vitest';
import type { Barricade, Tower } from '../../src/game/types';
import {
  hasLiveSelection,
  isTutorialPanelVisible,
  planTabTrap,
  tutorialSuppressedByPanel,
} from '../../src/ui/uiLogic';

function barricade(id: number): Barricade {
  return {
    id,
    tier: 1,
    cell: { x: 1, y: 1 },
    x: 1.5,
    y: 1.5,
    hp: 110,
    maxHp: 110,
    totalInvested: 20,
  };
}

function tower(id: number): Tower {
  return {
    id,
    type: 'pistol',
    level: 1,
    padIndex: 0,
    cell: { x: 2, y: 2 },
    x: 2.5,
    y: 2.5,
    cooldown: 0,
    targetId: null,
    angle: 0,
    ramp: 0,
    totalInvested: 60,
  };
}

describe('uiLogic: tutorial panel suppression (FB-19 / R3-01)', () => {
  const state = { phase: 'prep' as const, barricades: [barricade(10)], towers: [tower(20)] };

  it('detects live vs stale selection ids', () => {
    expect(hasLiveSelection(state, null)).toBe(false);
    expect(hasLiveSelection(state, { kind: 'barricade', id: 10 })).toBe(true);
    expect(hasLiveSelection(state, { kind: 'barricade', id: 11 })).toBe(false);
    expect(hasLiveSelection(state, { kind: 'tower', id: 20 })).toBe(true);
    expect(hasLiveSelection(state, { kind: 'tower', id: 10 })).toBe(false);
    expect(hasLiveSelection({ barricades: [], towers: [] }, { kind: 'barricade', id: 10 })).toBe(false);
  });

  it('suppresses the tutorial while the base panel or a selection card is open in prep', () => {
    expect(tutorialSuppressedByPanel(state, { screen: 'playing', basePanelOpen: true, selected: null })).toBe(true);
    expect(
      tutorialSuppressedByPanel(state, {
        screen: 'playing',
        basePanelOpen: false,
        selected: { kind: 'barricade', id: 10 },
      }),
    ).toBe(true);
    expect(
      tutorialSuppressedByPanel(state, {
        screen: 'playing',
        basePanelOpen: false,
        selected: { kind: 'tower', id: 20 },
      }),
    ).toBe(true);
    // Closed panels / stale selections do not suppress.
    expect(tutorialSuppressedByPanel(state, { screen: 'playing', basePanelOpen: false, selected: null })).toBe(false);
    expect(
      tutorialSuppressedByPanel(state, {
        screen: 'playing',
        basePanelOpen: false,
        selected: { kind: 'barricade', id: 999 },
      }),
    ).toBe(false);
    // Title screen and non-prep phases never suppress.
    expect(tutorialSuppressedByPanel(state, { screen: 'title', basePanelOpen: true, selected: null })).toBe(false);
    expect(
      tutorialSuppressedByPanel(
        { ...state, phase: 'combat' },
        { screen: 'playing', basePanelOpen: true, selected: null },
      ),
    ).toBe(false);
  });

  it('restores the tutorial when the panel closes while ui.tutorialVisible stays true', () => {
    const baseUi = {
      screen: 'playing' as const,
      tutorialVisible: true,
      basePanelOpen: false,
      selected: null,
    };
    expect(isTutorialPanelVisible(state, baseUi)).toBe(true);
    expect(isTutorialPanelVisible(state, { ...baseUi, basePanelOpen: true })).toBe(false);
    expect(
      isTutorialPanelVisible(state, { ...baseUi, selected: { kind: 'barricade', id: 10 } }),
    ).toBe(false);
    // Reopening after the panel closes shows it again — tutorialVisible was never mutated.
    expect(isTutorialPanelVisible(state, { ...baseUi })).toBe(true);
    // Dismissed / first wave started (tutorialVisible=false) stays hidden.
    expect(isTutorialPanelVisible(state, { ...baseUi, tutorialVisible: false })).toBe(false);
    expect(isTutorialPanelVisible(state, { ...baseUi, screen: 'title' })).toBe(false);
  });
});

describe('uiLogic: modal/overlay Tab trap (FB-21 / R3-03)', () => {
  it('redirects Tab and Shift+Tab into the dialog when focus is outside its items', () => {
    expect(planTabTrap(3, -1, false)).toEqual({ preventDefault: true, focusIndex: 0 });
    expect(planTabTrap(3, -1, true)).toEqual({ preventDefault: true, focusIndex: 2 });
    expect(planTabTrap(3, 99, false)).toEqual({ preventDefault: true, focusIndex: 0 });
    expect(planTabTrap(3, 99, true)).toEqual({ preventDefault: true, focusIndex: 2 });
  });

  it('wraps at both ends of the dialog focus ring', () => {
    expect(planTabTrap(3, 2, false)).toEqual({ preventDefault: true, focusIndex: 0 });
    expect(planTabTrap(3, 0, true)).toEqual({ preventDefault: true, focusIndex: 2 });
    expect(planTabTrap(1, 0, false)).toEqual({ preventDefault: true, focusIndex: 0 });
    expect(planTabTrap(1, 0, true)).toEqual({ preventDefault: true, focusIndex: 0 });
  });

  it('lets the browser advance focus between interior items', () => {
    expect(planTabTrap(3, 0, false)).toEqual({ preventDefault: false, focusIndex: null });
    expect(planTabTrap(3, 1, false)).toEqual({ preventDefault: false, focusIndex: null });
    expect(planTabTrap(3, 1, true)).toEqual({ preventDefault: false, focusIndex: null });
    expect(planTabTrap(3, 2, true)).toEqual({ preventDefault: false, focusIndex: null });
  });

  it('handles dialogs with no focusable controls', () => {
    expect(planTabTrap(0, -1, false)).toEqual({ preventDefault: true, focusIndex: null });
    expect(planTabTrap(0, 0, true)).toEqual({ preventDefault: true, focusIndex: null });
  });
});
