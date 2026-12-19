import { describe, expect, it, vi } from 'vitest';
import { Game } from '../../src/game/game';
import type {
  CellCoord,
  GameState,
  PathPreview,
  RenderEffects,
  ToolId,
} from '../../src/game/types';
import {
  OverlayModel,
  nextToolSelection,
  pruneSelection,
  type OverlayInput,
  type OverlaySelection,
  type OverlaySource,
} from '../../src/integration/overlay';

function makeState(overrides: Partial<GameState> = {}): GameState {
  return {
    phase: 'prep',
    endless: false,
    wave: 1,
    scrap: 100,
    base: { hp: 100, maxHp: 100, levels: { fortify: 0, armory: 0, survivors: 0 } },
    barricades: [],
    towers: [],
    enemies: [],
    projectiles: [],
    heatZones: [],
    abilities: { cooldown: { flare: 0, overdrive: 0 }, overdriveTimer: 0 },
    waveRuntime: null,
    stats: { kills: 0, scrapEarned: 0, barricadesLost: 0, enemiesBreached: 0, timePlayed: 0 },
    seed: 1,
    rngState: 1,
    nextId: 10,
    totalTime: 0,
    ...overrides,
  };
}

const BARRICADE_1 = {
  id: 1,
  tier: 1 as const,
  cell: { x: 2, y: 3 },
  x: 2.5,
  y: 3.5,
  hp: 110,
  maxHp: 110,
  totalInvested: 20,
};
const BARRICADE_2 = {
  id: 2,
  tier: 1 as const,
  cell: { x: 3, y: 3 },
  x: 3.5,
  y: 3.5,
  hp: 110,
  maxHp: 110,
  totalInvested: 20,
};
const TOWER_7 = {
  id: 7,
  type: 'pistol' as const,
  level: 1 as const,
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

function stateWithStructures(): GameState {
  return makeState({ barricades: [BARRICADE_1, BARRICADE_2], towers: [TOWER_7] });
}

const VALID_CELLS: CellCoord[] = [
  { x: 4, y: 1 },
  { x: 5, y: 1 },
  { x: 6, y: 1 },
];

function makeSource(state: GameState, validCells: CellCoord[] = VALID_CELLS) {
  const getValidCells = vi.fn((_tool: ToolId): CellCoord[] => validCells.map((c) => ({ x: c.x, y: c.y })));
  const getPathPreview = vi.fn((extra?: CellCoord | null): PathPreview => ({
    routes: extra ? [[{ x: extra.x + 0.5, y: extra.y + 0.5 }]] : [],
    breachCells: extra ? [{ x: extra.x, y: extra.y }] : [],
    routeLength: extra ? 1 : 0,
  }));
  const source: OverlaySource = { state, getValidCells, getPathPreview };
  return { source, getValidCells, getPathPreview };
}

function makeInput(overrides: Partial<OverlayInput> = {}): OverlayInput {
  return {
    interactive: true,
    activeTool: null,
    activeAbility: null,
    hoverCell: null,
    pointerWorld: null,
    selected: null,
    effects: { grain: true, shake: true, reducedMotion: false },
    ...overrides,
  };
}

describe('pruneSelection', () => {
  const state = stateWithStructures();

  it('returns null for a null selection', () => {
    expect(pruneSelection(state, null)).toBeNull();
  });

  it('returns a copy when the barricade/tower still exists', () => {
    const sel: OverlaySelection = { kind: 'barricade', id: 2 };
    const pruned = pruneSelection(state, sel);
    expect(pruned).toEqual({ kind: 'barricade', id: 2 });
    expect(pruned).not.toBe(sel);

    const towerSel: OverlaySelection = { kind: 'tower', id: 7 };
    const towerPruned = pruneSelection(state, towerSel);
    expect(towerPruned).toEqual({ kind: 'tower', id: 7 });
    expect(towerPruned).not.toBe(towerSel);
  });

  it('returns null when the referenced structure no longer exists', () => {
    expect(pruneSelection(state, { kind: 'barricade', id: 99 })).toBeNull();
    expect(pruneSelection(state, { kind: 'tower', id: 99 })).toBeNull();
    // Kind mismatch: id 1 is a barricade, not a tower; id 7 is a tower, not a barricade.
    expect(pruneSelection(state, { kind: 'tower', id: 1 })).toBeNull();
    expect(pruneSelection(state, { kind: 'barricade', id: 7 })).toBeNull();
  });
});

describe('nextToolSelection', () => {
  it('selects a tool when none/another was active', () => {
    expect(nextToolSelection(null, 'barricade')).toBe('barricade');
    expect(nextToolSelection('barricade', 'pistol')).toBe('pistol');
    expect(nextToolSelection('pistol', 'mg')).toBe('mg');
    expect(nextToolSelection('grenade', 'barricade')).toBe('barricade');
  });

  it('toggles off when the same tool is selected again', () => {
    expect(nextToolSelection('barricade', 'barricade')).toBeNull();
    expect(nextToolSelection('pistol', 'pistol')).toBeNull();
    expect(nextToolSelection('mg', 'mg')).toBeNull();
    expect(nextToolSelection('grenade', 'grenade')).toBeNull();
  });
});

describe('OverlayModel - title / non-interactive', () => {
  it('clears tool, ability, hover, selection, cells and path while keeping pointerWorld and effects copies', () => {
    const { source, getValidCells, getPathPreview } = makeSource(stateWithStructures());
    const model = new OverlayModel(() => source);
    const pointer = { x: 4.25, y: 1.75 };
    const effects: RenderEffects = { grain: true, shake: false, reducedMotion: true };
    const overlay = model.build(
      makeInput({
        interactive: false,
        activeTool: 'barricade',
        activeAbility: 'flare',
        hoverCell: { x: 4, y: 1 },
        pointerWorld: pointer,
        selected: { kind: 'barricade', id: 1 },
        effects,
      }),
    );

    expect(overlay.activeTool).toBeNull();
    expect(overlay.activeAbility).toBeNull();
    expect(overlay.hoverCell).toBeNull();
    expect(overlay.selected).toBeNull();
    expect(overlay.validCells).toEqual([]);
    expect(overlay.pathPreview).toBeNull();
    expect(overlay.showPathPreview).toBe(false);
    expect(overlay.pointerWorld).toEqual({ x: 4.25, y: 1.75 });
    expect(overlay.pointerWorld).not.toBe(pointer);
    expect(overlay.effects).toEqual({ grain: true, shake: false, reducedMotion: true });
    expect(overlay.effects).not.toBe(effects);

    expect(getValidCells).not.toHaveBeenCalled();
    expect(getPathPreview).not.toHaveBeenCalled();
  });

  it('keeps null pointerWorld as null and returns a fresh overlay object each build', () => {
    const { source } = makeSource(makeState());
    const model = new OverlayModel(() => source);
    const a = model.build(makeInput({ interactive: false }));
    const b = model.build(makeInput({ interactive: false }));
    expect(a).not.toBe(b);
    expect(a.pointerWorld).toBeNull();
    expect(a.effects).not.toBe(b.effects);
  });
});

describe('OverlayModel - attractMode (CONCEPT-REDESIGN title showcase)', () => {
  it('sets attractMode=true and keeps every gameplay overlay empty (tool/ability/hover/pointer/selection/cells/path)', () => {
    const { source, getValidCells, getPathPreview } = makeSource(stateWithStructures());
    const model = new OverlayModel(() => source);
    const pointer = { x: 4.25, y: 1.75 };
    const effects: RenderEffects = { grain: true, shake: false, reducedMotion: false };
    const overlay = model.build(
      makeInput({
        interactive: true,
        attractMode: true,
        activeTool: 'barricade',
        activeAbility: 'flare',
        hoverCell: { x: 4, y: 1 },
        pointerWorld: pointer,
        selected: { kind: 'barricade', id: 1 },
        effects,
      }),
    );

    expect(overlay.attractMode).toBe(true);
    expect(overlay.activeTool).toBeNull();
    expect(overlay.activeAbility).toBeNull();
    expect(overlay.hoverCell).toBeNull();
    expect(overlay.pointerWorld).toBeNull();
    expect(overlay.selected).toBeNull();
    expect(overlay.validCells).toEqual([]);
    expect(overlay.pathPreview).toBeNull();
    expect(overlay.showPathPreview).toBe(false);
    expect(overlay.effects).toEqual({ grain: true, shake: false, reducedMotion: false });
    expect(overlay.effects).not.toBe(effects);
    expect(getValidCells).not.toHaveBeenCalled();
    expect(getPathPreview).not.toHaveBeenCalled();
  });

  it('reports attractMode=false for gameplay builds and switches cleanly back to prep overlays when leaving attract', () => {
    const { source, getValidCells, getPathPreview } = makeSource(stateWithStructures());
    const model = new OverlayModel(() => source);

    const title = model.build(makeInput({ interactive: false, attractMode: true }));
    expect(title.attractMode).toBe(true);
    expect(title.showPathPreview).toBe(false);

    const prep = model.build(makeInput({ interactive: true, attractMode: false, activeTool: 'barricade' }));
    expect(prep.attractMode).toBe(false);
    expect(prep.activeTool).toBe('barricade');
    expect(prep.showPathPreview).toBe(true);
    expect(prep.validCells).toEqual(VALID_CELLS);
    expect(prep.pathPreview).not.toBeNull();
    expect(getValidCells).toHaveBeenCalledTimes(1);
    expect(getPathPreview).toHaveBeenCalledTimes(1);

    const combatState = stateWithStructures();
    combatState.phase = 'combat';
    const combatSource = makeSource(combatState);
    const combatModel = new OverlayModel(() => combatSource.source);
    const combat = combatModel.build(makeInput({ interactive: true, attractMode: false, activeAbility: 'flare' }));
    expect(combat.attractMode).toBe(false);
    expect(combat.activeAbility).toBe('flare');
    expect(combat.showPathPreview).toBe(false);
    expect(combat.validCells).toEqual([]);
    expect(combat.pathPreview).toBeNull();
    expect(combatSource.getPathPreview).not.toHaveBeenCalled();
  });

  it('works with the real preview Game as source (title attract empty; playing prep exposes path preview)', () => {
    const game = Game.newGame(123);
    const model = new OverlayModel(() => game);
    const title = model.build(makeInput({ interactive: false, attractMode: true, pointerWorld: { x: 2, y: 3 } }));
    expect(title.attractMode).toBe(true);
    expect(title.validCells).toEqual([]);
    expect(title.pathPreview).toBeNull();
    expect(title.showPathPreview).toBe(false);
    expect(title.pointerWorld).toBeNull();

    const prep = model.build(makeInput({ interactive: true, attractMode: false, activeTool: 'barricade' }));
    expect(prep.attractMode).toBe(false);
    expect(prep.showPathPreview).toBe(true);
    expect(prep.validCells.length).toBeGreaterThan(0);
    expect(prep.pathPreview).not.toBeNull();
    expect(prep.pathPreview?.routes.length).toBeGreaterThan(0);
  });
});

describe('OverlayModel - prep', () => {
  it('shows the standard path preview even without a tool and uses a stable empty validCells array', () => {
    const { source, getValidCells, getPathPreview } = makeSource(stateWithStructures());
    const model = new OverlayModel(() => source);
    const overlay = model.build(makeInput({ activeTool: null }));

    expect(overlay.showPathPreview).toBe(true);
    expect(overlay.activeTool).toBeNull();
    expect(overlay.activeAbility).toBeNull();
    expect(overlay.hoverCell).toBeNull();
    expect(overlay.validCells).toEqual([]);
    expect(overlay.pathPreview).not.toBeNull();
    expect(overlay.pathPreview?.routeLength).toBe(0);
    expect(getValidCells).not.toHaveBeenCalled();
    expect(getPathPreview).toHaveBeenCalledTimes(1);
    expect(getPathPreview).toHaveBeenCalledWith(null);

    const second = model.build(makeInput({ activeTool: null }));
    expect(second.validCells).toBe(overlay.validCells);
    expect(second.validCells).toHaveLength(0);
    expect(getPathPreview).toHaveBeenCalledTimes(1); // cached with null extra
  });

  it('uses getValidCells(activeTool) for tower tools and never passes a hover extra', () => {
    const { source, getValidCells, getPathPreview } = makeSource(stateWithStructures());
    const model = new OverlayModel(() => source);
    const overlay = model.build(
      makeInput({
        activeTool: 'pistol',
        activeAbility: 'flare', // ignored in prep
        hoverCell: { x: 4, y: 1 }, // a valid cell for the fake source, but not a barricade tool
        selected: { kind: 'tower', id: 7 },
      }),
    );

    expect(overlay.showPathPreview).toBe(true);
    expect(overlay.activeTool).toBe('pistol');
    expect(overlay.activeAbility).toBeNull();
    expect(overlay.hoverCell).toEqual({ x: 4, y: 1 });
    expect(overlay.selected).toEqual({ kind: 'tower', id: 7 });
    expect(overlay.validCells).toEqual(VALID_CELLS);
    expect(getValidCells).toHaveBeenCalledTimes(1);
    expect(getValidCells).toHaveBeenCalledWith('pistol');
    expect(getPathPreview).toHaveBeenCalledTimes(1);
    expect(getPathPreview).toHaveBeenCalledWith(null);
  });

  it('passes hoverCell as extra only when the barricade tool is active and the cell is valid', () => {
    const { source, getValidCells, getPathPreview } = makeSource(stateWithStructures());
    const model = new OverlayModel(() => source);
    const hover = { x: 5, y: 1 };
    const overlay = model.build(
      makeInput({
        activeTool: 'barricade',
        hoverCell: hover,
        pointerWorld: { x: 5.5, y: 1.5 },
      }),
    );

    expect(getValidCells).toHaveBeenCalledWith('barricade');
    expect(overlay.validCells).toEqual(VALID_CELLS);
    expect(getPathPreview).toHaveBeenCalledTimes(1);
    expect(getPathPreview.mock.calls[0][0]).toEqual({ x: 5, y: 1 });
    expect(getPathPreview.mock.calls[0][0]).not.toBe(hover);
    expect(overlay.pathPreview).toEqual({
      routes: [[{ x: 5.5, y: 1.5 }]],
      breachCells: [{ x: 5, y: 1 }],
      routeLength: 1,
    });
    expect(overlay.hoverCell).toBe(hover);
    expect(overlay.pointerWorld).toEqual({ x: 5.5, y: 1.5 });
    expect(overlay.showPathPreview).toBe(true);
  });

  it('uses a null extra for barricade hover on invalid cells or when hoverCell is null', () => {
    const { source, getPathPreview } = makeSource(stateWithStructures());
    const model = new OverlayModel(() => source);

    const invalid = model.build(
      makeInput({ activeTool: 'barricade', hoverCell: { x: 13, y: 9 } }),
    );
    expect(invalid.pathPreview?.routeLength).toBe(0);
    expect(getPathPreview).toHaveBeenCalledTimes(1);
    expect(getPathPreview.mock.calls[0][0]).toBeNull();

    const noHover = model.build(makeInput({ activeTool: 'barricade', hoverCell: null }));
    expect(noHover.pathPreview?.routeLength).toBe(0);
    expect(getPathPreview).toHaveBeenCalledTimes(1); // same null-extra cache entry
  });

  it('prunes stale selections in prep and copies valid ones', () => {
    const { source } = makeSource(stateWithStructures());
    const model = new OverlayModel(() => source);

    const validSel: OverlaySelection = { kind: 'barricade', id: 2 };
    const kept = model.build(makeInput({ selected: validSel }));
    expect(kept.selected).toEqual({ kind: 'barricade', id: 2 });
    expect(kept.selected).not.toBe(validSel);

    const stale = model.build(makeInput({ selected: { kind: 'barricade', id: 42 } }));
    expect(stale.selected).toBeNull();

    const staleTower = model.build(makeInput({ selected: { kind: 'tower', id: 1 } }));
    expect(staleTower.selected).toBeNull();
  });
});

describe('OverlayModel - combat', () => {
  it('keeps ability and pointerWorld/effects but clears tool, hover, selection, validCells and path', () => {
    const { source, getValidCells, getPathPreview } = makeSource(
      makeState({ phase: 'combat', barricades: [BARRICADE_1], towers: [TOWER_7] }),
    );
    const model = new OverlayModel(() => source);
    const pointer = { x: 2, y: 3 };
    const overlay = model.build(
      makeInput({
        activeTool: 'barricade',
        activeAbility: 'flare',
        hoverCell: { x: 4, y: 1 },
        pointerWorld: pointer,
        selected: { kind: 'barricade', id: 1 },
      }),
    );

    expect(overlay.activeTool).toBeNull();
    expect(overlay.activeAbility).toBe('flare');
    expect(overlay.hoverCell).toBeNull();
    expect(overlay.selected).toBeNull();
    expect(overlay.validCells).toEqual([]);
    expect(overlay.pathPreview).toBeNull();
    expect(overlay.showPathPreview).toBe(false);
    expect(overlay.pointerWorld).toEqual(pointer);
    expect(overlay.pointerWorld).not.toBe(pointer);
    expect(getValidCells).not.toHaveBeenCalled();
    expect(getPathPreview).not.toHaveBeenCalled();
  });

  it('supports overdrive ability and reuses the stable empty validCells array', () => {
    const { source } = makeSource(makeState({ phase: 'combat' }));
    const model = new OverlayModel(() => source);
    const combat = model.build(makeInput({ activeAbility: 'overdrive', activeTool: 'pistol' }));
    expect(combat.activeAbility).toBe('overdrive');
    expect(combat.validCells).toHaveLength(0);

    const prepNoTool = model.build(makeInput({ activeTool: null }));
    expect(prepNoTool.validCells).toBe(combat.validCells);

    const title = model.build(makeInput({ interactive: false }));
    expect(title.validCells).toBe(combat.validCells);
  });
});

describe('OverlayModel - victory/defeat phases', () => {
  it('treats victory and defeat like non-interactive even when interactive is true', () => {
    for (const phase of ['victory', 'defeat'] as const) {
      const { source, getValidCells, getPathPreview } = makeSource(
        makeState({ phase, barricades: [BARRICADE_1], towers: [TOWER_7] }),
      );
      const model = new OverlayModel(() => source);
      const overlay = model.build(
        makeInput({
          activeTool: 'barricade',
          activeAbility: 'flare',
          hoverCell: { x: 4, y: 1 },
          pointerWorld: { x: 1, y: 2 },
          selected: { kind: 'tower', id: 7 },
        }),
      );
      expect(overlay.activeTool).toBeNull();
      expect(overlay.activeAbility).toBeNull();
      expect(overlay.hoverCell).toBeNull();
      expect(overlay.selected).toBeNull();
      expect(overlay.validCells).toEqual([]);
      expect(overlay.pathPreview).toBeNull();
      expect(overlay.showPathPreview).toBe(false);
      expect(overlay.pointerWorld).toEqual({ x: 1, y: 2 });
      expect(getValidCells).not.toHaveBeenCalled();
      expect(getPathPreview).not.toHaveBeenCalled();
    }
  });
});

describe('OverlayModel - caching and invalidation', () => {
  it('reuses validCells and pathPreview across builds with the same revision/tool/extra', () => {
    const { source, getValidCells, getPathPreview } = makeSource(stateWithStructures());
    const model = new OverlayModel(() => source);

    const a = model.build(makeInput({ activeTool: 'pistol', pointerWorld: { x: 1, y: 1 } }));
    const b = model.build(makeInput({ activeTool: 'pistol', pointerWorld: { x: 2, y: 2 } }));

    expect(a).not.toBe(b);
    expect(getValidCells).toHaveBeenCalledTimes(1);
    expect(getPathPreview).toHaveBeenCalledTimes(1);
    expect(b.validCells).toBe(a.validCells);
    expect(b.pathPreview).toBe(a.pathPreview);
    expect(b.pointerWorld).toEqual({ x: 2, y: 2 });
    expect(b.pointerWorld).not.toBe(a.pointerWorld);
    expect(b.effects).not.toBe(a.effects);
  });

  it('caches validCells per tool within a revision and recomputes after switching tools', () => {
    const { source, getValidCells } = makeSource(stateWithStructures());
    const model = new OverlayModel(() => source);

    model.build(makeInput({ activeTool: 'pistol' }));
    model.build(makeInput({ activeTool: 'pistol' }));
    expect(getValidCells).toHaveBeenCalledTimes(1);

    model.build(makeInput({ activeTool: 'barricade' }));
    expect(getValidCells).toHaveBeenCalledTimes(2);
    expect(getValidCells).toHaveBeenLastCalledWith('barricade');

    model.build(makeInput({ activeTool: 'pistol' }));
    expect(getValidCells).toHaveBeenCalledTimes(2); // cached per key
  });

  it('recomputes the path only when the extra changes between valid barricade hover cells', () => {
    const { source, getPathPreview } = makeSource(stateWithStructures());
    const model = new OverlayModel(() => source);

    const a = model.build(makeInput({ activeTool: 'barricade', hoverCell: { x: 4, y: 1 } }));
    expect(getPathPreview).toHaveBeenCalledTimes(1);
    expect(getPathPreview).toHaveBeenLastCalledWith({ x: 4, y: 1 });

    // Same valid cell -> cached.
    const aAgain = model.build(makeInput({ activeTool: 'barricade', hoverCell: { x: 4, y: 1 } }));
    expect(getPathPreview).toHaveBeenCalledTimes(1);
    expect(aAgain.pathPreview).toBe(a.pathPreview);

    // Different valid cell -> new extra, recompute.
    const b = model.build(makeInput({ activeTool: 'barricade', hoverCell: { x: 6, y: 1 } }));
    expect(getPathPreview).toHaveBeenCalledTimes(2);
    expect(getPathPreview).toHaveBeenLastCalledWith({ x: 6, y: 1 });
    expect(b.pathPreview?.breachCells).toEqual([{ x: 6, y: 1 }]);

    // Back to the first valid cell -> cached.
    const aBack = model.build(makeInput({ activeTool: 'barricade', hoverCell: { x: 4, y: 1 } }));
    expect(getPathPreview).toHaveBeenCalledTimes(2);
    expect(aBack.pathPreview).toBe(a.pathPreview);
  });

  it('keeps extra=null and reuses the cache while moving between invalid hover cells', () => {
    const { source, getPathPreview } = makeSource(stateWithStructures());
    const model = new OverlayModel(() => source);

    const first = model.build(makeInput({ activeTool: 'barricade', hoverCell: { x: 0, y: 0 } }));
    expect(getPathPreview).toHaveBeenCalledTimes(1);
    expect(getPathPreview).toHaveBeenLastCalledWith(null);

    const second = model.build(makeInput({ activeTool: 'barricade', hoverCell: { x: 13, y: 9 } }));
    const third = model.build(makeInput({ activeTool: 'barricade', hoverCell: { x: 5, y: 3 } }));
    expect(getPathPreview).toHaveBeenCalledTimes(1);
    expect(second.pathPreview).toBe(first.pathPreview);
    expect(third.pathPreview).toBe(first.pathPreview);

    // Valid hover switches extra, then invalid hover returns to the cached null-extra preview.
    const valid = model.build(makeInput({ activeTool: 'barricade', hoverCell: { x: 5, y: 1 } }));
    expect(getPathPreview).toHaveBeenCalledTimes(2);
    expect(valid.pathPreview).not.toBe(first.pathPreview);

    const invalidAgain = model.build(makeInput({ activeTool: 'barricade', hoverCell: { x: 12, y: 0 } }));
    expect(getPathPreview).toHaveBeenCalledTimes(2);
    expect(invalidAgain.pathPreview).toBe(first.pathPreview);
  });

  it('does not cache path previews across different tools when extra is null', () => {
    const { source, getPathPreview } = makeSource(stateWithStructures());
    const model = new OverlayModel(() => source);

    model.build(makeInput({ activeTool: 'pistol' }));
    model.build(makeInput({ activeTool: 'mg' }));
    expect(getPathPreview).toHaveBeenCalledTimes(1); // both null extra, same revision
  });

  it('recomputes both validCells and pathPreview after invalidate()', () => {
    const { source, getValidCells, getPathPreview } = makeSource(stateWithStructures());
    const model = new OverlayModel(() => source);

    const before = model.build(makeInput({ activeTool: 'barricade', hoverCell: { x: 4, y: 1 } }));
    expect(getValidCells).toHaveBeenCalledTimes(1);
    expect(getPathPreview).toHaveBeenCalledTimes(1);

    model.invalidate();
    const after = model.build(makeInput({ activeTool: 'barricade', hoverCell: { x: 4, y: 1 } }));
    expect(getValidCells).toHaveBeenCalledTimes(2);
    expect(getPathPreview).toHaveBeenCalledTimes(2);
    expect(after.validCells).toEqual(before.validCells);
    expect(after.validCells).not.toBe(before.validCells);
    expect(after.pathPreview).toEqual(before.pathPreview);
    expect(after.pathPreview).not.toBe(before.pathPreview);

    // Subsequent builds in the new revision are cached again.
    model.build(makeInput({ activeTool: 'barricade', hoverCell: { x: 4, y: 1 } }));
    expect(getValidCells).toHaveBeenCalledTimes(2);
    expect(getPathPreview).toHaveBeenCalledTimes(2);
  });

  it('picks up structural changes after invalidate() through a mutable source', () => {
    const state = makeState({ barricades: [] });
    let cells: CellCoord[] = [{ x: 4, y: 1 }];
    let paths = 0;
    const source: OverlaySource = {
      state,
      getValidCells: () => cells.map((c) => ({ ...c })),
      getPathPreview: (extra) => {
        paths += 1;
        return { routes: [], breachCells: extra ? [{ ...extra }] : [], routeLength: paths };
      },
    };
    const model = new OverlayModel(() => source);

    const first = model.build(makeInput({ activeTool: 'barricade', hoverCell: { x: 4, y: 1 } }));
    expect(first.validCells).toEqual([{ x: 4, y: 1 }]);
    expect(first.pathPreview?.routeLength).toBe(1);

    state.barricades = [BARRICADE_1];
    cells = [{ x: 5, y: 1 }];
    const stale = model.build(makeInput({ activeTool: 'barricade', hoverCell: { x: 4, y: 1 } }));
    expect(stale.validCells).toEqual([{ x: 4, y: 1 }]); // still cached until invalidate
    expect(stale.pathPreview?.routeLength).toBe(1);

    model.invalidate();
    const fresh = model.build(makeInput({ activeTool: 'barricade', hoverCell: { x: 5, y: 1 } }));
    expect(fresh.validCells).toEqual([{ x: 5, y: 1 }]);
    expect(fresh.pathPreview?.routeLength).toBe(2);
    expect(fresh.pathPreview?.breachCells).toEqual([{ x: 5, y: 1 }]);
  });
});

describe('OverlayModel - effects and pointer copies', () => {
  it('coerces effects to booleans and returns fresh copies', () => {
    const { source } = makeSource(makeState());
    const model = new OverlayModel(() => source);
    const input = makeInput({
      effects: { grain: 1, shake: 0, reducedMotion: undefined } as unknown as RenderEffects,
    });
    const overlay = model.build(input);
    expect(overlay.effects).toEqual({ grain: true, shake: false, reducedMotion: false });
    expect(overlay.effects).not.toBe(input.effects);
    expect(typeof overlay.effects.grain).toBe('boolean');
    expect(typeof overlay.effects.shake).toBe('boolean');
    expect(typeof overlay.effects.reducedMotion).toBe('boolean');
  });

  it('mutating returned effects/pointerWorld does not affect the input', () => {
    const { source } = makeSource(makeState());
    const model = new OverlayModel(() => source);
    const pointer = { x: 1, y: 2 };
    const effects: RenderEffects = { grain: true, shake: true, reducedMotion: false };
    const overlay = model.build(makeInput({ pointerWorld: pointer, effects }));
    overlay.effects.grain = false;
    if (overlay.pointerWorld) overlay.pointerWorld.x = 99;
    expect(effects.grain).toBe(true);
    expect(pointer.x).toBe(1);
  });

  it('reads the source lazily from the getter on every build (game switch via closure)', () => {
    const a = makeSource(makeState({ phase: 'prep' }));
    const b = makeSource(makeState({ phase: 'combat' }));
    let current = a.source;
    const model = new OverlayModel(() => current);
    expect(model.build(makeInput({ activeTool: 'pistol' })).activeTool).toBe('pistol');
    current = b.source;
    model.invalidate();
    const combatOverlay = model.build(makeInput({ activeTool: 'pistol', activeAbility: 'flare' }));
    expect(combatOverlay.activeTool).toBeNull();
    expect(combatOverlay.activeAbility).toBe('flare');
  });
});

describe('OverlayModel with a real Game', () => {
  it('prep barricade hover yields the game path preview; combat clears the overlay', () => {
    const game = Game.newGame(123);
    const source: OverlaySource = {
      get state() {
        return game.state;
      },
      getValidCells: (tool) => game.getValidCells(tool),
      getPathPreview: (extra) => game.getPathPreview(extra),
    };
    const model = new OverlayModel(() => source);

    const validCells = game.getValidCells('barricade');
    expect(validCells.length).toBeGreaterThan(0);
    const hover = validCells[0];

    const prepOverlay = model.build(
      makeInput({ activeTool: 'barricade', hoverCell: hover, pointerWorld: { x: hover.x + 0.5, y: hover.y + 0.5 } }),
    );
    expect(prepOverlay.showPathPreview).toBe(true);
    expect(prepOverlay.validCells).toEqual(validCells);
    expect(prepOverlay.pathPreview).toEqual(game.getPathPreview(hover));
    expect(prepOverlay.activeTool).toBe('barricade');
    expect(prepOverlay.selected).toBeNull();

    expect(game.startWave().ok).toBe(true);
    model.invalidate();

    const combatOverlay = model.build(
      makeInput({
        activeTool: 'barricade',
        activeAbility: 'overdrive',
        hoverCell: hover,
        pointerWorld: { x: 1.5, y: 2.5 },
        selected: { kind: 'barricade', id: 1 },
      }),
    );
    expect(combatOverlay.activeTool).toBeNull();
    expect(combatOverlay.activeAbility).toBe('overdrive');
    expect(combatOverlay.hoverCell).toBeNull();
    expect(combatOverlay.selected).toBeNull();
    expect(combatOverlay.validCells).toEqual([]);
    expect(combatOverlay.pathPreview).toBeNull();
    expect(combatOverlay.showPathPreview).toBe(false);
    expect(combatOverlay.pointerWorld).toEqual({ x: 1.5, y: 2.5 });
  });

  it('keeps selection for a barricade placed through the real game and drops it after selling', () => {
    const game = Game.newGame(321);
    const source: OverlaySource = {
      get state() {
        return game.state;
      },
      getValidCells: (tool) => game.getValidCells(tool),
      getPathPreview: (extra) => game.getPathPreview(extra),
    };
    const model = new OverlayModel(() => source);
    const cell = game.getValidCells('barricade')[0];
    expect(game.placeBarricade(cell).ok).toBe(true);
    const id = game.state.barricades[0].id;
    model.invalidate();

    const selected = model.build(makeInput({ selected: { kind: 'barricade', id } }));
    expect(selected.selected).toEqual({ kind: 'barricade', id });

    expect(game.sellBarricade(id).ok).toBe(true);
    model.invalidate();
    expect(model.build(makeInput({ selected: { kind: 'barricade', id } })).selected).toBeNull();
  });
});
