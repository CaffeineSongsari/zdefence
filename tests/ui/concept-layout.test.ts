import { describe, expect, it } from 'vitest';
// @ts-expect-error Node built-ins exist in Vitest's node environment; the app tsconfig intentionally omits @types/node.
import { readFileSync } from 'node:fs';

/**
 * Concept layout regression guards (FB-28 / R3-C01, FB-29 / R3-C02):
 * - feed-frame corner brackets stay inside the 14px letterbox bars so they
 *   cannot cross interactive HUD controls at any viewport.
 * - 901–1200px widths hide the right-mid telemetry ladder (tutorial panel
 *   overlap at 1024×768) and lift the bottom-left ticker above the hint strip.
 */

const baseCss: string = readFileSync(new URL('../../src/ui/concept-base.css', import.meta.url), 'utf8');
const stripped = baseCss.replace(/\/\*[\s\S]*?\*\//g, '');

function blockFor(selector: string): string | null {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:^|[}\\s,])${escaped}\\s*\\{([^{}]*)\\}`, 'm');
  const match = re.exec(stripped);
  return match ? match[1] : null;
}

function declaration(body: string | null, prop: string): string | null {
  if (!body) return null;
  const escaped = prop.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`(?:^|[;\\s])${escaped}\\s*:\\s*([^;]+)`, 'm').exec(body);
  return match ? match[1].trim() : null;
}

function mediaBlock(query: string, contains?: string): string | null {
  let from = 0;
  while (from < stripped.length) {
    const idx = stripped.indexOf(query, from);
    if (idx < 0) return null;
    let depth = 0;
    let started = false;
    for (let i = idx + query.length; i < stripped.length; i += 1) {
      const ch = stripped[i];
      if (ch === '{') {
        depth += 1;
        started = true;
      } else if (ch === '}') {
        depth -= 1;
        if (started && depth === 0) {
          const body = stripped.slice(idx + query.length, i);
          if (!contains || body.includes(contains)) return body;
          break;
        }
      }
    }
    from = idx + query.length;
  }
  return null;
}

describe('FB-29 / R3-C02 feed-frame corner brackets stay inside letterbox bars', () => {
  it('letterbox bars remain 14px and frame stays pointer-events none / absolute', () => {
    const frame = blockFor('.feed-frame');
    const bar = blockFor('.feed-frame__bar');
    expect(declaration(frame, 'pointer-events')).toBe('none');
    expect(declaration(bar, 'height')).toBe('14px');
    expect(declaration(bar, 'pointer-events')).toBe('none');
  });

  it('corner brackets are inset 1px with height <= 12px and contain no top/left 18px offsets', () => {
    const corner = blockFor('.feed-frame__corner');
    expect(corner).not.toBeNull();
    expect(declaration(corner, 'height')).toBe('12px');
    expect(declaration(corner, 'pointer-events')).toBe('none');
    for (const [side, prop] of [
      ['tl', 'top'],
      ['tr', 'top'],
      ['bl', 'bottom'],
      ['br', 'bottom'],
    ] as const) {
      const body = blockFor(`.feed-frame__corner--${side}`);
      expect(declaration(body, prop), `${side} vertical inset`).toBe('1px');
      expect(['left', 'right'].some((h) => declaration(body, h) === '1px')).toBe(true);
    }
  });
});

describe('FB-28 / FB-34 901–1200px telemetry avoids tutorial, hint, base and defenders', () => {
  it('hides both mid-edge ladders and raises the bottom-left ticker inside the 901–1200px media query', () => {
    const media = mediaBlock('@media (min-width: 901px) and (max-width: 1200px)');
    expect(media).not.toBeNull();
    const rm = /\.telemetry__block--rm\s*\{([^}]*)\}/.exec(media ?? '');
    const ladders = /\.telemetry__block--lm\s*,\s*\.telemetry__block--rm\s*\{([^}]*)\}/.exec(media ?? '');
    const bl = /\.telemetry__block--bl\s*\{([^}]*)\}/.exec(media ?? '');
    expect(rm, 'rm rule inside 901–1200px query').not.toBeNull();
    expect(declaration(rm?.[1] ?? null, 'display')).toBe('none');
    expect(ladders, 'lm+rm hide rule inside 901–1200px query').not.toBeNull();
    expect(declaration(ladders?.[1] ?? null, 'display')).toBe('none');
    expect(bl, 'bl rule inside 901–1200px query').not.toBeNull();
    expect(declaration(bl?.[1] ?? null, 'bottom')).toContain('var(--dock-h, 106px)');
    expect(declaration(bl?.[1] ?? null, 'bottom')).toContain('46px');
  });

  it('keeps ≥1280px positions and ≤900px full hide intact', () => {
    expect(declaration(blockFor('.telemetry__block--rm'), 'top')).toBe('max(calc(50% + 24px), 425px)');
    expect(declaration(blockFor('.telemetry__block--lm'), 'top')).toBe('max(calc(50% + 24px), 425px)');
    expect(declaration(blockFor('.telemetry__block--bl'), 'bottom')).toBe('calc(var(--dock-h, 106px) + 3px)');
    const narrow = mediaBlock('@media (max-width: 900px)', '.telemetry {');
    expect(narrow).not.toBeNull();
    expect(/\.telemetry\s*\{[^}]*display\s*:\s*none/.test(narrow ?? '')).toBe(true);
  });
});

describe('FB-32 / R2-C02 compact title UI footprint and bounded scrim', () => {
  it('limits the title column, menu and meta widths so showcase actors stay clear', () => {
    expect(declaration(blockFor('.title-screen__inner'), 'width')).toBe('min(320px, 88vw)');
    expect(declaration(blockFor('.title-screen__inner'), 'margin-left')).toBe('clamp(0px, 1.2vw, 22px)');
    expect(declaration(blockFor('.title-menu'), 'width')).toBe('min(300px, 100%)');
    expect(declaration(blockFor('.title-meta'), 'width')).toBe('min(300px, 100%)');
    expect(declaration(blockFor('.title-screen__ko'), 'font-size')).toBe('clamp(76px, 9.2vw, 148px)');
    const shortViewport = mediaBlock('@media (max-height: 720px)');
    expect(shortViewport).not.toBeNull();
    const koShort = /\.title-screen__ko\s*\{([^}]*)\}/.exec(shortViewport ?? '');
    expect(declaration(koShort?.[1] ?? null, 'font-size')).toBe('clamp(64px, 7.8vw, 112px)');
  });

  it('keeps the left title scrim bounded to 520px instead of spanning most of the screen', () => {
    const bg = declaration(blockFor('.title-screen'), 'background');
    expect(bg).not.toBeNull();
    const leftScrim = (bg ?? '').split('180deg')[0];
    expect(leftScrim).toContain('520px');
    expect(leftScrim).toContain('rgba(3, 3, 4, 0.9) 0px');
    expect(leftScrim).toContain('rgba(0, 0, 0, 0) 520px');
    expect(leftScrim).not.toMatch(/\b[6-9]\d%/);
  });
});
