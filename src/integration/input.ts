import type { AbilityId, ToolId } from '../game/types';
import type { ModalId, UIAction } from '../ui/types';
import type { OverlaySelection } from './overlay';

export type HotkeyIntent =
  | 'startWave'
  | 'togglePause'
  | 'toggleSpeed'
  | 'toolBarricade'
  | 'toolPistol'
  | 'toolMg'
  | 'toolGrenade'
  | 'basePanel'
  | 'flare'
  | 'overdrive'
  | 'escape';

export interface KeyLike {
  key: string;
  code?: string;
  repeat?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
}

const CODE_INTENTS: ReadonlyMap<string, HotkeyIntent> = new Map<string, HotkeyIntent>([
  ['Enter', 'startWave'],
  ['NumpadEnter', 'startWave'],
  ['Space', 'togglePause'],
  ['KeyF', 'toggleSpeed'],
  ['KeyQ', 'flare'],
  ['KeyE', 'overdrive'],
  ['Digit1', 'toolBarricade'],
  ['Digit2', 'toolPistol'],
  ['Digit3', 'toolMg'],
  ['Digit4', 'toolGrenade'],
  ['Digit5', 'basePanel'],
  ['Numpad1', 'toolBarricade'],
  ['Numpad2', 'toolPistol'],
  ['Numpad3', 'toolMg'],
  ['Numpad4', 'toolGrenade'],
  ['Numpad5', 'basePanel'],
  ['Escape', 'escape'],
]);

const KEY_INTENTS: ReadonlyMap<string, HotkeyIntent> = new Map<string, HotkeyIntent>([
  ['Enter', 'startWave'],
  [' ', 'togglePause'],
  ['Spacebar', 'togglePause'],
  ['f', 'toggleSpeed'],
  ['F', 'toggleSpeed'],
  ['q', 'flare'],
  ['Q', 'flare'],
  ['e', 'overdrive'],
  ['E', 'overdrive'],
  ['1', 'toolBarricade'],
  ['2', 'toolPistol'],
  ['3', 'toolMg'],
  ['4', 'toolGrenade'],
  ['5', 'basePanel'],
  ['Escape', 'escape'],
  ['Esc', 'escape'],
]);

export function mapHotkey(ev: KeyLike): HotkeyIntent | null {
  if (!ev) return null;
  if (ev.repeat || ev.ctrlKey || ev.metaKey || ev.altKey) return null;
  if (typeof ev.code === 'string') {
    const byCode = CODE_INTENTS.get(ev.code);
    if (byCode !== undefined) return byCode;
  }
  if (typeof ev.key === 'string') {
    const byKey = KEY_INTENTS.get(ev.key);
    if (byKey !== undefined) return byKey;
  }
  return null;
}

const INTERACTIVE_TAGS: ReadonlySet<string> = new Set([
  'BUTTON',
  'INPUT',
  'TEXTAREA',
  'SELECT',
  'SUMMARY',
  'OPTION',
]);

const INTERACTIVE_ROLES: ReadonlySet<string> = new Set([
  'button',
  'link',
  'checkbox',
  'switch',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'radio',
  'tab',
  'textbox',
  'searchbox',
  'slider',
  'spinbutton',
  'combobox',
]);

function readAttribute(el: { getAttribute?: unknown }, name: string): string | null {
  try {
    if (typeof el.getAttribute === 'function') {
      const value = (el.getAttribute as (n: string) => unknown)(name);
      return typeof value === 'string' ? value : null;
    }
  } catch {
    /* hostile getter */
  }
  return null;
}

function hasAttribute(el: { getAttribute?: unknown; hasAttribute?: unknown }, name: string): boolean {
  try {
    if (typeof el.hasAttribute === 'function') {
      return (el.hasAttribute as (n: string) => unknown)(name) === true;
    }
  } catch {
    return false;
  }
  return readAttribute(el, name) !== null;
}

/**
 * True for elements that own keyboard activation/typing while focused:
 * button, a[href], input, select, textarea, summary, option, contenteditable,
 * ARIA widgets (role=button/link/checkbox/switch/menuitem/tab/...), controls and
 * anything carrying a tabindex attribute / non-negative tabIndex (FB-20/R3-02).
 */
export function isInteractiveTarget(target: unknown): boolean {
  if (target === null || target === undefined) return false;
  if (typeof target !== 'object' && typeof target !== 'function') return false;
  try {
    const el = target as {
      tagName?: unknown;
      isContentEditable?: unknown;
      role?: unknown;
      tabIndex?: unknown;
      href?: unknown;
      getAttribute?: unknown;
      hasAttribute?: unknown;
    };

    const rawTag = el.tagName;
    const tag = typeof rawTag === 'string' ? rawTag.trim().toUpperCase() : '';
    if (tag && INTERACTIVE_TAGS.has(tag)) return true;
    if (tag === 'A') {
      if (readAttribute(el, 'href') !== null || hasAttribute(el, 'href')) return true;
      if (typeof el.href === 'string' && el.href.length > 0) return true;
    }
    if (tag === 'AUDIO' || tag === 'VIDEO') {
      if (hasAttribute(el, 'controls')) return true;
    }

    if (el.isContentEditable === true) return true;
    const contentEditable = readAttribute(el, 'contenteditable');
    if (contentEditable !== null) {
      const normalized = contentEditable.trim().toLowerCase();
      if (normalized !== 'false') return true;
    }

    const roleAttr = readAttribute(el, 'role');
    const roleText =
      typeof roleAttr === 'string' ? roleAttr : typeof el.role === 'string' ? el.role : '';
    if (roleText) {
      for (const token of roleText.trim().toLowerCase().split(/\s+/)) {
        if (token && INTERACTIVE_ROLES.has(token)) return true;
      }
    }

    if (hasAttribute(el, 'tabindex')) return true;
    const rawTabIndex = el.tabIndex;
    if (typeof rawTabIndex === 'number' && Number.isFinite(rawTabIndex) && rawTabIndex >= 0) {
      return true;
    }
    if (typeof rawTabIndex === 'string') {
      const parsed = Number(rawTabIndex);
      if (Number.isFinite(parsed) && parsed >= 0) return true;
    }

    return false;
  } catch {
    return false;
  }
}

/**
 * Legacy name kept for existing callers: true when the focused target owns
 * keyboard input — editable fields AND keyboard-interactive elements (buttons,
 * links, ARIA widgets, tabindex elements). Global hotkeys must yield to it.
 */
export function isEditableTarget(target: unknown): boolean {
  return isInteractiveTarget(target);
}

/**
 * FB-20: focused interactive elements own Enter/Space/typing and native
 * activation, so the window hotkey handler must return without preventDefault
 * or dispatching game actions. Escape has no native activation conflict and is
 * still routed globally (modal close / cancel / pause).
 */
export function shouldYieldHotkeyToTarget(target: unknown, intent: HotkeyIntent | null): boolean {
  if (intent === null || intent === 'escape') return false;
  return isInteractiveTarget(target);
}

export interface EscapeContext {
  modal: ModalId;
  activeAbility: AbilityId | null;
  activeTool: ToolId | null;
  selected: OverlaySelection;
  basePanelOpen: boolean;
  paused: boolean;
}

export type EscapePlan =
  | 'closeModal'
  | 'cancelAbility'
  | 'cancelTool'
  | 'cancelSelection'
  | 'closeBasePanel'
  | 'resumeOrPause';

export interface InputBlockState {
  paused: boolean;
  modal: ModalId;
}

/**
 * Unified pause/modal input gate (FB-07/R4-03, FB-06/R4-02):
 * Space pause (`paused`) and any open modal both freeze gameplay input.
 */
export function isInputBlocked(state: InputBlockState): boolean {
  if (!state) return false;
  return Boolean(state.paused) || state.modal !== null;
}

/** While Space-paused (no modal), only Space (pause toggle) is honored. */
export function isHotkeyAllowedWhilePaused(intent: HotkeyIntent): boolean {
  return intent === 'togglePause';
}

/** Gameplay actions that must not run while paused or a modal is open. */
export const PAUSED_BLOCKED_ACTIONS: ReadonlySet<UIAction['type']> = new Set<UIAction['type']>([
  'startWave',
  'setSpeed',
  'selectTool',
  'selectBase',
  'selectAbility',
  'upgradeSelected',
  'sellSelected',
  'repairAll',
  'upgradeBase',
]);

export function isGameplayActionBlocked(type: UIAction['type']): boolean {
  return PAUSED_BLOCKED_ACTIONS.has(type);
}

/** True when a HUD/gameplay action must be ignored in the current pause/modal state. */
export function shouldIgnoreGameplayAction(type: UIAction['type'], state: InputBlockState): boolean {
  return isInputBlocked(state) && isGameplayActionBlocked(type);
}

/** True when canvas pointer input (ability target, build, select, base panel) must be ignored. */
export function shouldIgnoreCanvasInput(screen: 'title' | 'playing', state: InputBlockState): boolean {
  return screen !== 'playing' || isInputBlocked(state);
}

export function planEscape(input: EscapeContext): EscapePlan {
  if (input.modal !== null && input.modal !== undefined) return 'closeModal';
  if (input.activeAbility) return 'cancelAbility';
  if (input.activeTool) return 'cancelTool';
  if (input.selected) return 'cancelSelection';
  if (input.basePanelOpen) return 'closeBasePanel';
  return 'resumeOrPause';
}
