import { describe, expect, it } from 'vitest';
import {
  isEditableTarget,
  isInteractiveTarget,
  mapHotkey,
  planEscape,
  shouldYieldHotkeyToTarget,
  type EscapeContext,
  type HotkeyIntent,
} from '../../src/integration/input';

function domStub(
  tagName: string,
  attrs: Record<string, string> = {},
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const lower: Record<string, string> = {};
  for (const [k, v] of Object.entries(attrs)) lower[k.toLowerCase()] = v;
  return {
    tagName,
    getAttribute: (name: string) => (name.toLowerCase() in lower ? lower[name.toLowerCase()] : null),
    hasAttribute: (name: string) => name.toLowerCase() in lower,
    ...extra,
  };
}

describe('mapHotkey - code priority', () => {
  it('maps physical codes even when key is a Korean IME character', () => {
    expect(mapHotkey({ key: 'ㅂ', code: 'KeyQ' })).toBe('flare');
    expect(mapHotkey({ key: 'ㄷ', code: 'KeyE' })).toBe('overdrive');
    expect(mapHotkey({ key: 'ㄹ', code: 'KeyF' })).toBe('toggleSpeed');
    expect(mapHotkey({ key: 'ㅁ', code: 'KeyF' })).toBe('toggleSpeed');
    expect(mapHotkey({ key: 'ㅓ', code: 'KeyF' })).toBe('toggleSpeed');
  });

  it('maps all supported ev.code values', () => {
    expect(mapHotkey({ key: 'x', code: 'Enter' })).toBe('startWave');
    expect(mapHotkey({ key: 'x', code: 'NumpadEnter' })).toBe('startWave');
    expect(mapHotkey({ key: 'x', code: 'Space' })).toBe('togglePause');
    expect(mapHotkey({ key: 'x', code: 'KeyF' })).toBe('toggleSpeed');
    expect(mapHotkey({ key: 'x', code: 'KeyQ' })).toBe('flare');
    expect(mapHotkey({ key: 'x', code: 'KeyE' })).toBe('overdrive');
    expect(mapHotkey({ key: 'x', code: 'Escape' })).toBe('escape');
  });

  it('maps digit and numpad codes 1..5', () => {
    expect(mapHotkey({ key: '!', code: 'Digit1' })).toBe('toolBarricade');
    expect(mapHotkey({ key: '@', code: 'Digit2' })).toBe('toolPistol');
    expect(mapHotkey({ key: '#', code: 'Digit3' })).toBe('toolMg');
    expect(mapHotkey({ key: '$', code: 'Digit4' })).toBe('toolGrenade');
    expect(mapHotkey({ key: '%', code: 'Digit5' })).toBe('basePanel');

    expect(mapHotkey({ key: 'End', code: 'Numpad1' })).toBe('toolBarricade');
    expect(mapHotkey({ key: 'ArrowDown', code: 'Numpad2' })).toBe('toolPistol');
    expect(mapHotkey({ key: 'PageDown', code: 'Numpad3' })).toBe('toolMg');
    expect(mapHotkey({ key: 'ArrowLeft', code: 'Numpad4' })).toBe('toolGrenade');
    expect(mapHotkey({ key: 'Clear', code: 'Numpad5' })).toBe('basePanel');
  });

  it('prefers code over a conflicting key value', () => {
    expect(mapHotkey({ key: '1', code: 'KeyQ' })).toBe('flare');
    expect(mapHotkey({ key: 'Escape', code: 'Enter' })).toBe('startWave');
    expect(mapHotkey({ key: ' ', code: 'KeyE' })).toBe('overdrive');
    expect(mapHotkey({ key: 'q', code: 'Digit4' })).toBe('toolGrenade');
  });

  it('falls back to key when code is present but unknown', () => {
    expect(mapHotkey({ key: 'q', code: 'Unidentified' })).toBe('flare');
    expect(mapHotkey({ key: 'Q', code: '' })).toBe('flare');
    expect(mapHotkey({ key: 'Enter', code: 'SomeUnknownCode' })).toBe('startWave');
    expect(mapHotkey({ key: '3', code: 'Unidentified' })).toBe('toolMg');
    expect(mapHotkey({ key: 'Escape', code: 'Unidentified' })).toBe('escape');
  });

  it('does not leak Object prototype keys as intents', () => {
    expect(mapHotkey({ key: 'constructor', code: 'constructor' })).toBeNull();
    expect(mapHotkey({ key: 'toString', code: '__proto__' })).toBeNull();
    expect(mapHotkey({ key: 'valueOf' })).toBeNull();
  });
});

describe('mapHotkey - key fallback', () => {
  it('maps Enter, Space variants, letters and digits', () => {
    expect(mapHotkey({ key: 'Enter' })).toBe('startWave');
    expect(mapHotkey({ key: ' ' })).toBe('togglePause');
    expect(mapHotkey({ key: 'Spacebar' })).toBe('togglePause');
    expect(mapHotkey({ key: 'f' })).toBe('toggleSpeed');
    expect(mapHotkey({ key: 'F' })).toBe('toggleSpeed');
    expect(mapHotkey({ key: 'q' })).toBe('flare');
    expect(mapHotkey({ key: 'Q' })).toBe('flare');
    expect(mapHotkey({ key: 'e' })).toBe('overdrive');
    expect(mapHotkey({ key: 'E' })).toBe('overdrive');
  });

  it('maps digits 1..5 to tools and base panel', () => {
    expect(mapHotkey({ key: '1' })).toBe('toolBarricade');
    expect(mapHotkey({ key: '2' })).toBe('toolPistol');
    expect(mapHotkey({ key: '3' })).toBe('toolMg');
    expect(mapHotkey({ key: '4' })).toBe('toolGrenade');
    expect(mapHotkey({ key: '5' })).toBe('basePanel');
  });

  it('maps Escape and Esc', () => {
    expect(mapHotkey({ key: 'Escape' })).toBe('escape');
    expect(mapHotkey({ key: 'Esc' })).toBe('escape');
  });

  it('returns null for unrelated keys', () => {
    expect(mapHotkey({ key: 'a' })).toBeNull();
    expect(mapHotkey({ key: 'F1' })).toBeNull();
    expect(mapHotkey({ key: '0' })).toBeNull();
    expect(mapHotkey({ key: '6' })).toBeNull();
    expect(mapHotkey({ key: 'Tab' })).toBeNull();
    expect(mapHotkey({ key: 'ArrowUp' })).toBeNull();
    expect(mapHotkey({ key: '' })).toBeNull();
    expect(mapHotkey({ key: 'Korean', code: 'KeyZ' })).toBeNull();
  });
});

describe('mapHotkey - modifier and repeat guards', () => {
  const base = { key: 'Enter', code: 'Enter' };

  it('ignores repeated keydown events', () => {
    expect(mapHotkey({ ...base, repeat: true })).toBeNull();
    expect(mapHotkey({ key: 'q', code: 'KeyQ', repeat: true })).toBeNull();
    expect(mapHotkey({ key: ' ', code: 'Space', repeat: true })).toBeNull();
    expect(mapHotkey({ ...base, repeat: false })).toBe('startWave');
  });

  it('ignores events with ctrl, meta or alt held', () => {
    expect(mapHotkey({ ...base, ctrlKey: true })).toBeNull();
    expect(mapHotkey({ ...base, metaKey: true })).toBeNull();
    expect(mapHotkey({ ...base, altKey: true })).toBeNull();
    expect(mapHotkey({ key: 'q', code: 'KeyQ', ctrlKey: true })).toBeNull();
    expect(mapHotkey({ key: '1', ctrlKey: true })).toBeNull();
    expect(mapHotkey({ key: ' ', metaKey: true })).toBeNull();
    expect(mapHotkey({ key: 'Escape', altKey: true })).toBeNull();
  });

  it('does not treat explicit false modifiers as blockers', () => {
    expect(
      mapHotkey({
        key: 'q',
        code: 'KeyQ',
        repeat: false,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
      }),
    ).toBe('flare');
  });
});

describe('isEditableTarget', () => {
  it('returns false for null/undefined/primitives/plain objects', () => {
    expect(isEditableTarget(null)).toBe(false);
    expect(isEditableTarget(undefined)).toBe(false);
    expect(isEditableTarget({})).toBe(false);
    expect(isEditableTarget('INPUT')).toBe(false);
    expect(isEditableTarget(42)).toBe(false);
    expect(isEditableTarget(true)).toBe(false);
    expect(isEditableTarget({ tagName: 'DIV' })).toBe(false);
    expect(isEditableTarget({ tagName: 123 })).toBe(false);
  });

  it('detects INPUT, TEXTAREA and SELECT case-insensitively', () => {
    expect(isEditableTarget({ tagName: 'INPUT' })).toBe(true);
    expect(isEditableTarget({ tagName: 'input' })).toBe(true);
    expect(isEditableTarget({ tagName: 'Input' })).toBe(true);
    expect(isEditableTarget({ tagName: 'TEXTAREA' })).toBe(true);
    expect(isEditableTarget({ tagName: 'textarea' })).toBe(true);
    expect(isEditableTarget({ tagName: 'SELECT' })).toBe(true);
    expect(isEditableTarget({ tagName: 'select' })).toBe(true);
    expect(isEditableTarget({ tagName: '  input  ' })).toBe(true);
  });

  it('detects contenteditable elements', () => {
    expect(isEditableTarget({ isContentEditable: true })).toBe(true);
    expect(isEditableTarget({ tagName: 'DIV', isContentEditable: true })).toBe(true);
    expect(isEditableTarget({ tagName: 'DIV', isContentEditable: false })).toBe(false);
    expect(isEditableTarget({ isContentEditable: 'true' })).toBe(false);
    expect(isEditableTarget({ isContentEditable: 1 })).toBe(false);
  });

  it('returns false for non-interactive DOM-like objects (canvas/body/div)', () => {
    expect(isEditableTarget({ tagName: 'CANVAS', pickCell: () => null })).toBe(false);
    expect(isEditableTarget({ tagName: 'BODY', isContentEditable: false })).toBe(false);
    expect(isEditableTarget(domStub('DIV'))).toBe(false);
    expect(isEditableTarget(domStub('BODY'))).toBe(false);
  });

  it('treats focused buttons, summaries, options, links, ARIA widgets and tabindex elements as keyboard-interactive (FB-20)', () => {
    // Buttons and native form controls own Enter/Space activation.
    expect(isEditableTarget({ tagName: 'BUTTON' })).toBe(true);
    expect(isEditableTarget({ tagName: 'button' })).toBe(true);
    expect(isInteractiveTarget(domStub('BUTTON', { type: 'button' }))).toBe(true);
    expect(isInteractiveTarget(domStub('SUMMARY'))).toBe(true);
    expect(isInteractiveTarget(domStub('OPTION'))).toBe(true);
    // a[href] only (anchor without href has no native activation).
    expect(isInteractiveTarget(domStub('A', { href: '#' }))).toBe(true);
    expect(isInteractiveTarget({ tagName: 'A', href: 'https://example.test/' })).toBe(true);
    expect(isInteractiveTarget(domStub('A', {}))).toBe(false);
    // ARIA widgets.
    for (const role of [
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
    ]) {
      expect(isInteractiveTarget(domStub('DIV', { role }))).toBe(true);
      expect(isInteractiveTarget({ tagName: 'SPAN', role })).toBe(true);
    }
    expect(isInteractiveTarget(domStub('DIV', { role: 'presentation' }))).toBe(false);
    expect(isInteractiveTarget(domStub('DIV', { role: 'region' }))).toBe(false);
    // tabindex attribute or non-negative tabIndex property.
    expect(isInteractiveTarget(domStub('DIV', { tabindex: '0' }))).toBe(true);
    expect(isInteractiveTarget(domStub('DIV', { tabindex: '-1' }))).toBe(true);
    expect(isInteractiveTarget({ tagName: 'DIV', tabIndex: 0 })).toBe(true);
    expect(isInteractiveTarget({ tagName: 'DIV', tabIndex: -1 })).toBe(false);
    // contenteditable attribute variant.
    expect(isInteractiveTarget(domStub('DIV', { contenteditable: 'true' }))).toBe(true);
    expect(isInteractiveTarget(domStub('DIV', { contenteditable: 'false' }))).toBe(false);
    // Non-interactive targets stay false.
    expect(isInteractiveTarget(domStub('CANVAS'))).toBe(false);
    expect(isInteractiveTarget(domStub('DIV', {}, { tabIndex: -1 }))).toBe(false);
    expect(isInteractiveTarget(domStub('BODY'))).toBe(false);
  });

  it('shouldYieldHotkeyToTarget yields Enter/Space/shortcut keys on interactive targets but keeps Escape global (FB-20)', () => {
    const button = domStub('BUTTON', { type: 'button' });
    const allButEscape: HotkeyIntent[] = [
      'startWave',
      'togglePause',
      'toggleSpeed',
      'toolBarricade',
      'toolPistol',
      'toolMg',
      'toolGrenade',
      'basePanel',
      'flare',
      'overdrive',
    ];
    for (const intent of allButEscape) {
      expect(shouldYieldHotkeyToTarget(button, intent)).toBe(true);
      expect(shouldYieldHotkeyToTarget(domStub('INPUT', { type: 'range' }), intent)).toBe(true);
      expect(shouldYieldHotkeyToTarget(domStub('DIV', { role: 'button' }), intent)).toBe(true);
      expect(shouldYieldHotkeyToTarget(domStub('DIV', { tabindex: '0' }), intent)).toBe(true);
      expect(shouldYieldHotkeyToTarget(domStub('A', { href: '#' }), intent)).toBe(true);
      expect(shouldYieldHotkeyToTarget(domStub('DIV'), intent)).toBe(false);
      expect(shouldYieldHotkeyToTarget(domStub('CANVAS'), intent)).toBe(false);
      expect(shouldYieldHotkeyToTarget(domStub('BODY'), intent)).toBe(false);
      expect(shouldYieldHotkeyToTarget(null, intent)).toBe(false);
    }
    // Escape has no native activation conflict: routed globally even on buttons/inputs.
    expect(shouldYieldHotkeyToTarget(button, 'escape')).toBe(false);
    expect(shouldYieldHotkeyToTarget(domStub('INPUT', { type: 'range' }), 'escape')).toBe(false);
    expect(shouldYieldHotkeyToTarget(button, null)).toBe(false);
  });

  it('never throws on hostile getters', () => {
    const tagThrows = {};
    Object.defineProperty(tagThrows, 'tagName', {
      get() {
        throw new Error('boom');
      },
    });
    expect(isEditableTarget(tagThrows)).toBe(false);

    const editThrows = { tagName: 'DIV' };
    Object.defineProperty(editThrows, 'isContentEditable', {
      get() {
        throw new Error('boom');
      },
    });
    expect(isEditableTarget(editThrows)).toBe(false);
  });
});

describe('planEscape', () => {
  const ctx = (overrides: Partial<EscapeContext> = {}): EscapeContext => ({
    modal: null,
    activeAbility: null,
    activeTool: null,
    selected: null,
    basePanelOpen: false,
    paused: false,
    ...overrides,
  });

  it('returns resumeOrPause when nothing else is active', () => {
    expect(planEscape(ctx())).toBe('resumeOrPause');
    expect(planEscape(ctx({ paused: true }))).toBe('resumeOrPause');
  });

  it('handles each single active state', () => {
    expect(planEscape(ctx({ modal: 'settings' }))).toBe('closeModal');
    expect(planEscape(ctx({ modal: 'pause' }))).toBe('closeModal');
    expect(planEscape(ctx({ modal: 'confirmNew' }))).toBe('closeModal');
    expect(planEscape(ctx({ activeAbility: 'flare' }))).toBe('cancelAbility');
    expect(planEscape(ctx({ activeAbility: 'overdrive' }))).toBe('cancelAbility');
    expect(planEscape(ctx({ activeTool: 'barricade' }))).toBe('cancelTool');
    expect(planEscape(ctx({ activeTool: 'pistol' }))).toBe('cancelTool');
    expect(planEscape(ctx({ selected: { kind: 'tower', id: 1 } }))).toBe('cancelSelection');
    expect(planEscape(ctx({ basePanelOpen: true }))).toBe('closeBasePanel');
  });

  it('follows the exact priority order: modal > ability > tool > selection > basePanel > pause', () => {
    const everything = ctx({
      modal: 'pause',
      activeAbility: 'flare',
      activeTool: 'barricade',
      selected: { kind: 'barricade', id: 1 },
      basePanelOpen: true,
      paused: true,
    });
    expect(planEscape(everything)).toBe('closeModal');
    expect(planEscape({ ...everything, modal: null })).toBe('cancelAbility');
    expect(planEscape({ ...everything, modal: null, activeAbility: null })).toBe('cancelTool');
    expect(planEscape({ ...everything, modal: null, activeAbility: null, activeTool: null })).toBe(
      'cancelSelection',
    );
    expect(
      planEscape({ ...everything, modal: null, activeAbility: null, activeTool: null, selected: null }),
    ).toBe('closeBasePanel');
    expect(
      planEscape({
        ...everything,
        modal: null,
        activeAbility: null,
        activeTool: null,
        selected: null,
        basePanelOpen: false,
      }),
    ).toBe('resumeOrPause');
  });

  it('checks each adjacent pair of priorities', () => {
    expect(planEscape(ctx({ modal: 'help', activeAbility: 'flare' }))).toBe('closeModal');
    expect(planEscape(ctx({ activeAbility: 'overdrive', activeTool: 'mg' }))).toBe('cancelAbility');
    expect(planEscape(ctx({ activeTool: 'grenade', selected: { kind: 'tower', id: 2 } }))).toBe('cancelTool');
    expect(planEscape(ctx({ selected: { kind: 'barricade', id: 2 }, basePanelOpen: true }))).toBe(
      'cancelSelection',
    );
    expect(planEscape(ctx({ basePanelOpen: true, paused: true }))).toBe('closeBasePanel');
  });
});
