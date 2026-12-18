import { describe, expect, it } from 'vitest';
// @ts-expect-error Node built-ins exist in Vitest's node environment; the app tsconfig intentionally omits @types/node.
import { readFileSync } from 'node:fs';

const cssSource: string = readFileSync(new URL('../../src/styles.css', import.meta.url), 'utf8');

/**
 * FB-16 (R2-06) regression: warm accent colors are reserved for the shelter core
 * crisis warning (#core-stat.is-warning / .core-warning). Every other HUD state
 * must stay monochrome and communicate through non-color cues instead.
 */

interface CssBlock {
  chain: string[];
  body: string;
  leaf: boolean;
}

interface Rgb {
  r: number;
  g: number;
  b: number;
  raw: string;
}

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '');
}

/** Minimal brace-aware CSS block parser (handles nested at-rules and quoted strings). */
function parseBlocks(raw: string): CssBlock[] {
  const src = stripComments(raw);
  const blocks: CssBlock[] = [];
  const stack: Array<{ prelude: string; bodyStart: number; hasChild: boolean }> = [];
  let buf = '';
  let quote: string | null = null;

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      buf += ch;
      if (ch === '\\') {
        i += 1;
        if (i < src.length) buf += src[i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === '{') {
      const prelude = buf.trim().replace(/\s+/g, ' ');
      buf = '';
      if (stack.length > 0) stack[stack.length - 1].hasChild = true;
      stack.push({ prelude, bodyStart: i + 1, hasChild: false });
      continue;
    }
    if (ch === '}') {
      const frame = stack.pop();
      if (frame) {
        const body = src.slice(frame.bodyStart, i).trim();
        const chain = [...stack.map((f) => f.prelude), frame.prelude];
        blocks.push({ chain, body, leaf: !frame.hasChild });
      }
      buf = '';
      continue;
    }
    if (ch === ';' && stack.length === 0) {
      buf = '';
      continue;
    }
    buf += ch;
  }
  return blocks;
}

function extractColors(text: string): Rgb[] {
  const out: Rgb[] = [];
  const re = /#([0-9a-fA-F]{3,8})\b|rgba?\(([^)]+)\)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (match[1]) {
      let hex = match[1];
      if (hex.length === 3 || hex.length === 4) {
        hex = hex
          .slice(0, 3)
          .split('')
          .map((c) => c + c)
          .join('');
      }
      if (hex.length !== 6 && hex.length !== 8) continue;
      out.push({
        r: parseInt(hex.slice(0, 2), 16),
        g: parseInt(hex.slice(2, 4), 16),
        b: parseInt(hex.slice(4, 6), 16),
        raw: match[0],
      });
    } else {
      const parts = match[2]
        .split(/[,\s/]+/)
        .filter(Boolean)
        .map((part) => Number.parseFloat(part));
      const [r, g, b] = parts;
      if ([r, g, b].every((v) => typeof v === 'number' && Number.isFinite(v))) {
        out.push({ r, g, b, raw: match[0] });
      }
    }
  }
  return out;
}

/** Warm/rust-ish: red dominant over green over blue (covers red-dominant pixel metric too). */
function isWarm(color: Rgb): boolean {
  return color.r >= color.g + 4 && color.g >= color.b && color.r - color.b >= 6;
}

const WARM_NAMED = /\b(red|orange|brown|tomato|coral|crimson|firebrick|indianred|salmon|chocolate|sienna|maroon|orangered|gold|yellow|amber|rust|brick)\b/i;
const CRISIS_SELECTOR = /^(?:\.core-warning|\.stat--core\.is-warning(?:\s|$))/;
const CRISIS_KEYFRAMES = /^@keyframes crisis-pulse$/;

const blocks = parseBlocks(cssSource);
const leafBlocks = blocks.filter((b) => b.leaf);
const strippedCss = stripComments(cssSource);

function bodiesFor(selector: string): string[] {
  return leafBlocks
    .filter((b) => b.chain[b.chain.length - 1].split(',').map((s) => s.trim()).includes(selector))
    .map((b) => b.body);
}

describe('CSS color discipline (FB-16 / R2-06)', () => {
  it('parses the stylesheet into rule blocks', () => {
    expect(typeof cssSource).toBe('string');
    expect(cssSource.length).toBeGreaterThan(10000);
    expect(leafBlocks.length).toBeGreaterThan(150);
    expect(leafBlocks.some((b) => b.chain[0] === ':root')).toBe(true);
  });

  it('keeps every warm color literal inside :root --crisis* tokens', () => {
    const rootBlocks = leafBlocks.filter((b) => b.chain.length === 1 && b.chain[0] === ':root');
    expect(rootBlocks.length).toBe(1);
    const rootBody = rootBlocks[0].body;

    const tokenNames = new Set<string>();
    for (const decl of rootBody.split(';')) {
      const trimmed = decl.trim();
      if (!trimmed) continue;
      const colon = trimmed.indexOf(':');
      if (colon < 0) continue;
      const prop = trimmed.slice(0, colon).trim();
      if (prop.startsWith('--crisis')) tokenNames.add(prop);
      if (extractColors(trimmed).some(isWarm)) {
        expect(prop, `warm literal outside --crisis* token: ${trimmed}`).toMatch(/^--crisis(?:-|$)/);
      }
    }
    for (const token of ['--crisis', '--crisis-deep', '--crisis-bright', '--crisis-ink', '--crisis-line', '--crisis-glow']) {
      expect(tokenNames.has(token), `missing token ${token}`).toBe(true);
    }

    for (const block of leafBlocks) {
      if (block.chain.length === 1 && block.chain[0] === ':root') continue;
      const warm = extractColors(block.body).filter(isWarm);
      expect(
        warm.map((c) => c.raw),
        `warm color literal in non-root rule: ${block.chain.join(' > ')}`,
      ).toEqual([]);
    }
  });

  it('removes legacy brick/rust tokens and warm named colors', () => {
    expect(strippedCss).not.toMatch(/--brick/);
    expect(strippedCss).not.toMatch(/brick-pulse/);
    for (const block of leafBlocks) {
      const match = block.body.match(WARM_NAMED);
      expect(
        match?.[0] ?? null,
        `warm named color in ${block.chain.join(' > ')}`,
      ).toBeNull();
    }
  });

  it('references --crisis* variables only in core-crisis warning rules', () => {
    const crisisSelectors = new Set<string>();
    for (const block of leafBlocks) {
      const usesCrisisVar = /var\(--crisis/.test(block.body);
      const usesCrisisAnim = /crisis-pulse/.test(block.body);
      if (!usesCrisisVar && !usesCrisisAnim) continue;
      const outer = block.chain[0];
      if (outer === ':root') continue;
      const allowed = CRISIS_SELECTOR.test(outer) || CRISIS_KEYFRAMES.test(outer);
      expect(allowed, `--crisis used outside core warning: ${block.chain.join(' > ')}`).toBe(true);
      if (usesCrisisVar && CRISIS_SELECTOR.test(outer)) crisisSelectors.add(outer);
    }

    expect(crisisSelectors.has('.core-warning')).toBe(true);
    expect(crisisSelectors.has('.stat--core.is-warning')).toBe(true);
    expect(crisisSelectors.has('.stat--core.is-warning .bar__fill')).toBe(true);
    expect(strippedCss).toMatch(/@keyframes crisis-pulse\s*\{/);
    // The crisis keyframes may only be referenced by the core warning badge.
    for (const block of leafBlocks) {
      if (/crisis-pulse/.test(block.body)) {
        expect(block.chain[0]).toBe('.core-warning');
      }
    }
  });

  it('keeps non-color cues for monochrome state styles', () => {
    const hasCue = (selector: string, pattern: RegExp) => {
      const bodies = bodiesFor(selector);
      expect(bodies.length, `missing rule for ${selector}`).toBeGreaterThan(0);
      expect(bodies.some((body) => pattern.test(body)), `${selector} lost non-color cue ${pattern}`).toBe(true);
    };

    hasCue('.btn--danger-ghost', /border-style:\s*dashed/);
    hasCue('.tool-card.is-locked', /border-style:\s*dashed/);
    hasCue('.tool-card.is-unaffordable .tool-card__cost', /text-decoration:[^;]*dotted/);
    hasCue('.tool-card__lock', /repeating-linear-gradient/);
    hasCue('.track-card.is-unaffordable', /border-style:\s*dashed/);
    hasCue('.cost-tag.is-unaffordable', /border-style:\s*dashed/);
    hasCue('.phase-chip[data-phase="defeat"]', /border-style:\s*dashed/);
    hasCue('.toast--error', /border-left-style:\s*double/);
    hasCue('.bar--hp.is-warning .bar__fill', /repeating-linear-gradient/);
    hasCue('.end-overlay[data-result="defeat"] .end-card', /border-style:\s*dashed/);
    hasCue('.wave-info__meta.is-alert', /background:/);
  });

  it('keeps --text-faint readable at WCAG AA (>= 4.5:1) on panel and card surfaces (FB-25)', () => {
    const rootBlocks = leafBlocks.filter((b) => b.chain.length === 1 && b.chain[0] === ':root');
    expect(rootBlocks.length).toBe(1);
    const rootBody = rootBlocks[0].body;
    const tokenValue = (name: string): string | null => {
      for (const decl of rootBody.split(';')) {
        const trimmed = decl.trim();
        const colon = trimmed.indexOf(':');
        if (colon < 0) continue;
        if (trimmed.slice(0, colon).trim() === name) return trimmed.slice(colon + 1).trim();
      }
      return null;
    };
    const relativeLuminance = (hex: string): number => {
      const clean = hex.replace('#', '');
      const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean;
      const channels = [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16) / 255);
      const linear = channels.map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
      return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
    };
    const contrast = (fg: string, bg: string): number => {
      const a = relativeLuminance(fg);
      const b = relativeLuminance(bg);
      return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    };

    const faint = tokenValue('--text-faint');
    expect(faint).toMatch(/^#[0-9a-fA-F]{6}$/);
    // Worst-case opaque HUD surfaces: panel (#0a0c0f), track card (#12161a), tool card top (#21272d-ish).
    for (const surface of ['#0a0c0f', '#0f1216', '#12161a', '#161b20', '#1b2126', '#21272d']) {
      expect(
        contrast(faint as string, surface),
        `--text-faint ${faint} contrast on ${surface}`,
      ).toBeGreaterThanOrEqual(4.5);
    }
    expect(contrast(faint as string, '#0a0c0f')).toBeGreaterThanOrEqual(5.5);
    expect(contrast(faint as string, '#12161a')).toBeGreaterThanOrEqual(5.0);
  });
});
