import type {
  AbilityId,
  CellCoord,
  GameState,
  PathPreview,
  RenderEffects,
  RenderOverlay,
  ToolId,
  Vec2,
} from '../game/types';

export type OverlaySelection = { kind: 'barricade' | 'tower'; id: number } | null;

export interface OverlaySource {
  readonly state: Readonly<GameState>;
  getValidCells(tool: ToolId): CellCoord[];
  getPathPreview(extra?: CellCoord | null): PathPreview;
}

export interface OverlayInput {
  interactive: boolean;
  activeTool: ToolId | null;
  activeAbility: AbilityId | null;
  hoverCell: CellCoord | null;
  pointerWorld: Vec2 | null;
  selected: OverlaySelection;
  effects: RenderEffects;
}

/** Stable empty array shared by every overlay without valid cells. */
const EMPTY_VALID_CELLS: CellCoord[] = [];

export function pruneSelection(
  state: Readonly<GameState>,
  selected: OverlaySelection,
): OverlaySelection {
  if (!selected) return null;
  if (selected.kind === 'barricade') {
    const exists = state.barricades.some((b) => b.id === selected.id);
    return exists ? { kind: selected.kind, id: selected.id } : null;
  }
  const exists = state.towers.some((t) => t.id === selected.id);
  return exists ? { kind: selected.kind, id: selected.id } : null;
}

export function nextToolSelection(current: ToolId | null, tool: ToolId): ToolId | null {
  return current === tool ? null : tool;
}

function sameCell(a: CellCoord, b: CellCoord): boolean {
  return a.x === b.x && a.y === b.y;
}

export class OverlayModel {
  private readonly getSource: () => OverlaySource;
  private revision = 0;
  private readonly validCache = new Map<string, CellCoord[]>();
  private readonly pathCache = new Map<string, PathPreview>();

  constructor(getSource: () => OverlaySource) {
    this.getSource = getSource;
  }

  invalidate(): void {
    this.revision += 1;
    this.validCache.clear();
    this.pathCache.clear();
  }

  build(input: OverlayInput): RenderOverlay {
    const source = this.getSource();
    const state = source.state;
    const prep = input.interactive && state.phase === 'prep';
    const combat = input.interactive && state.phase === 'combat';

    let validCells: CellCoord[] = EMPTY_VALID_CELLS;
    if (prep && input.activeTool !== null) {
      const validKey = `${this.revision}|${input.activeTool}`;
      const cached = this.validCache.get(validKey);
      if (cached !== undefined) {
        validCells = cached;
      } else {
        validCells = source.getValidCells(input.activeTool);
        this.validCache.set(validKey, validCells);
      }
    }

    let pathPreview: PathPreview | null = null;
    if (prep) {
      let extra: CellCoord | null = null;
      if (input.activeTool === 'barricade' && input.hoverCell !== null) {
        if (validCells.some((c) => sameCell(c, input.hoverCell as CellCoord))) {
          extra = { x: input.hoverCell.x, y: input.hoverCell.y };
        }
      }
      const extraKey = extra ? `${extra.x},${extra.y}` : '-';
      const pathKey = `${this.revision}|${extraKey}`;
      const cachedPath = this.pathCache.get(pathKey);
      if (cachedPath !== undefined) {
        pathPreview = cachedPath;
      } else {
        pathPreview = source.getPathPreview(extra);
        this.pathCache.set(pathKey, pathPreview);
      }
    }

    const pointerWorld: Vec2 | null = input.pointerWorld
      ? { x: input.pointerWorld.x, y: input.pointerWorld.y }
      : null;

    const fx = input.effects;
    const effects: RenderEffects = {
      grain: !!fx.grain,
      shake: !!fx.shake,
      reducedMotion: !!fx.reducedMotion,
    };

    return {
      activeTool: prep ? input.activeTool : null,
      activeAbility: combat ? input.activeAbility : null,
      hoverCell: prep ? input.hoverCell : null,
      pointerWorld,
      selected: prep ? pruneSelection(state, input.selected) : null,
      validCells,
      pathPreview,
      showPathPreview: prep,
      effects,
    };
  }
}
