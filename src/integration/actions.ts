import { ABILITY_DEFS, GRID_H, GRID_W, TOWERS } from '../game/config';
import type { Game } from '../game/game';
import type {
  AbilityId,
  ActionResult,
  BaseTrack,
  CellCoord,
  GameState,
  ToolId,
  Vec2,
} from '../game/types';
import type { OverlaySelection } from './overlay';

export const INVALID_SELECTION_MESSAGE = '선택한 방어물을 찾을 수 없습니다.';

/** Same message as Game.useAbility('flare', invalidTarget) (FB-23/R3-05). */
export const FLARE_INVALID_TARGET_MESSAGE = '섬광탄을 터뜨릴 지점을 지정하세요.';

/**
 * A flare click only counts inside the tile board (same bounds Game.useAbility
 * accepts). `null` (outside-board pointer) and out-of-range world points are
 * invalid targets: show a toast and keep flare targeting active.
 */
export function isFlareTargetInBounds(target: Vec2 | null | undefined): target is Vec2 {
  if (!target) return false;
  const x = target.x;
  const y = target.y;
  if (typeof x !== 'number' || typeof y !== 'number') return false;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  return x >= 0 && x <= GRID_W && y >= 0 && y <= GRID_H;
}

export function tryPlaceTool(game: Game, tool: ToolId, cell: CellCoord): ActionResult {
  if (tool === 'barricade') return game.placeBarricade(cell);
  return game.buildTower(cell, tool);
}

export function tryUpgradeSelected(game: Game, selected: OverlaySelection): ActionResult {
  if (!selected) return { ok: false, reason: 'not_found', message: INVALID_SELECTION_MESSAGE };
  return selected.kind === 'barricade'
    ? game.upgradeBarricade(selected.id)
    : game.upgradeTower(selected.id);
}

export function trySellSelected(game: Game, selected: OverlaySelection): ActionResult {
  if (!selected) return { ok: false, reason: 'not_found', message: INVALID_SELECTION_MESSAGE };
  return selected.kind === 'barricade'
    ? game.sellBarricade(selected.id)
    : game.sellTower(selected.id);
}

export function tryRepairAll(game: Game): ActionResult {
  return game.repairAllBarricades();
}

export function tryUpgradeBase(game: Game, track: BaseTrack): ActionResult {
  return game.upgradeBase(track);
}

export function tryStartWave(game: Game): ActionResult {
  return game.startWave();
}

export function tryUseAbility(game: Game, ability: AbilityId, target?: Vec2): ActionResult {
  return game.useAbility(ability, target);
}

export function selectionAfterResult(
  selected: OverlaySelection,
  action: 'upgrade' | 'sell',
  result: ActionResult,
): OverlaySelection {
  if (action === 'upgrade') {
    if (selected !== null && !result.ok && result.reason === 'not_found') return null;
    return selected;
  }
  if (result.ok) return null;
  if (result.reason === 'not_found') return null;
  return selected;
}

export type AbilityPlan =
  | { kind: 'cancel' }
  | { kind: 'target'; ability: 'flare' }
  | { kind: 'use'; ability: 'overdrive' }
  | { kind: 'error'; message: string };

export function planAbilitySelect(
  state: Pick<GameState, 'phase' | 'abilities'>,
  activeAbility: AbilityId | null,
  ability: AbilityId | null,
): AbilityPlan {
  if (ability === null) return { kind: 'cancel' };

  if (ability === 'flare') {
    if (activeAbility === 'flare') return { kind: 'cancel' };
    if (state.phase !== 'combat') {
      return { kind: 'error', message: '전투 중에만 능력을 사용할 수 있습니다.' };
    }
    const cd = state.abilities.cooldown.flare;
    if (Number.isFinite(cd) && cd > 0) {
      return {
        kind: 'error',
        message: `${ABILITY_DEFS.flare.label} 쿨다운 중입니다 (${Math.ceil(cd)}초).`,
      };
    }
    return { kind: 'target', ability: 'flare' };
  }

  if (ability === 'overdrive') return { kind: 'use', ability: 'overdrive' };

  return { kind: 'error', message: '알 수 없는 능력입니다.' };
}

export function toolLockReason(tool: ToolId, state: Pick<GameState, 'base'>): string | null {
  if (tool === 'barricade') return null;
  const def = TOWERS[tool];
  if (!def) return null;
  const need = def.unlockArmoryLevel;
  const armoryLevel = state.base.levels.armory;
  if (armoryLevel < need) return `무기고 Lv${need} 필요`;
  return null;
}

export function toolLockToast(reason: string): string {
  return `${reason} — 무기고를 강화하세요`;
}
