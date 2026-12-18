import type {
  AbilityId,
  BaseTrack,
  MetaData,
  Settings,
  ToolId,
} from '../game/types';

/** Modal identifier owned by the UI layer. `null` means no modal is open. */
export type ModalId =
  | 'settings'
  | 'help'
  | 'pause'
  | 'confirmNew'
  | 'confirmQuit'
  | null;

/** UI-owned state shape consumed by `Hud.update(state, ui)` (see docs/CONTRACTS.md 5.2). */
export interface UiState {
  screen: 'title' | 'playing';
  paused: boolean;
  speed: 1 | 2;
  activeTool: ToolId | null;
  activeAbility: AbilityId | null;
  selected: { kind: 'barricade' | 'tower'; id: number } | null;
  basePanelOpen: boolean;
  modal: ModalId;
  hasSave: boolean;
  settings: Settings;
  meta: MetaData;
  tutorialVisible: boolean;
}

/** Actions emitted by the HUD. Integration (`App`) owns the reducer. */
export type UIAction =
  | { type: 'continue' }
  | { type: 'newGame' }
  | { type: 'confirmNewGame' }
  | { type: 'toTitle' }
  | { type: 'startWave' }
  | { type: 'setSpeed'; speed: 1 | 2 }
  | { type: 'selectTool'; tool: ToolId | null }
  | { type: 'selectBase' }
  | { type: 'selectAbility'; ability: AbilityId | null }
  | { type: 'upgradeSelected' }
  | { type: 'sellSelected' }
  | { type: 'repairAll' }
  | { type: 'upgradeBase'; track: BaseTrack }
  | { type: 'openModal'; modal: Exclude<ModalId, null> }
  | { type: 'closeModal' }
  | { type: 'updateSetting'; patch: Partial<Settings> }
  | { type: 'restartRun' }
  | { type: 'continueEndless' }
  | { type: 'dismissTutorial' };
