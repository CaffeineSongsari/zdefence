import { describe, expect, it } from 'vitest';
// @ts-expect-error Node built-ins exist in Vitest's node environment; the app tsconfig intentionally omits @types/node.
import { readFileSync } from 'node:fs';

/**
 * Concept redesign color discipline:
 * every CSS color across the base sheet and concept skin must be either
 * neutral grayscale/warm-gray (chroma <= 24) or crimson/rose family.
 * Cool hues (blue/cyan/teal/purple/green/violet) and orange/brown/rust are forbidden.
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

interface Sheet {
  name: string;
  raw: string;
  stripped: string;
  blocks: CssBlock[];
  leafBlocks: CssBlock[];
}

function readSheet(name: string, url: string): Sheet {
  const raw: string = readFileSync(new URL(url, import.meta.url), 'utf8');
  const stripped = stripComments(raw);
  const blocks = parseBlocks(raw);
  return {
    name,
    raw,
    stripped,
    blocks,
    leafBlocks: blocks.filter((b) => b.leaf),
  };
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
      if (stack.length === 0) throw new Error('Unmatched closing brace');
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
  if (quote) throw new Error('Unterminated string literal');
  if (stack.length > 0) throw new Error('Unmatched opening brace');
  return blocks;
}

function clampChannel(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)));
}

function parseRgbChannel(part: string): number | null {
  const trimmed = part.trim();
  if (!trimmed) return null;
  if (trimmed.endsWith('%')) {
    const pct = Number.parseFloat(trimmed);
    return Number.isFinite(pct) ? clampChannel((pct / 100) * 255) : null;
  }
  const value = Number.parseFloat(trimmed);
  return Number.isFinite(value) ? clampChannel(value) : null;
}

function hslToRgb(h: number, s: number, l: number): { r: number; g: number; b: number } {
  const hue = ((h % 360) + 360) % 360;
  const sat = Math.max(0, Math.min(1, s));
  const light = Math.max(0, Math.min(1, l));
  const c = (1 - Math.abs(2 * light - 1)) * sat;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = light - c / 2;
  let rp = 0;
  let gp = 0;
  let bp = 0;
  if (hue < 60) [rp, gp, bp] = [c, x, 0];
  else if (hue < 120) [rp, gp, bp] = [x, c, 0];
  else if (hue < 180) [rp, gp, bp] = [0, c, x];
  else if (hue < 240) [rp, gp, bp] = [0, x, c];
  else if (hue < 300) [rp, gp, bp] = [x, 0, c];
  else [rp, gp, bp] = [c, 0, x];
  return {
    r: clampChannel((rp + m) * 255),
    g: clampChannel((gp + m) * 255),
    b: clampChannel((bp + m) * 255),
  };
}

function parseHsl(body: string): { r: number; g: number; b: number } | null {
  const parts = body.split(/[,\s/]+/).filter(Boolean);
  if (parts.length < 3) return null;
  const hue = Number.parseFloat(parts[0]);
  const sat = Number.parseFloat(parts[1]);
  const light = Number.parseFloat(parts[2]);
  if (![hue, sat, light].every((v) => Number.isFinite(v))) return null;
  if (!parts[1].includes('%') || !parts[2].includes('%')) return null;
  return hslToRgb(hue, sat / 100, light / 100);
}

function extractColors(text: string): Rgb[] {
  const out: Rgb[] = [];
  const re = /#([0-9a-fA-F]{3,8})\b|rgba?\(([^)]+)\)|hsla?\(([^)]+)\)/g;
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
    } else if (match[2]) {
      const parts = match[2]
        .split(/[,\s/]+/)
        .filter(Boolean)
        .map(parseRgbChannel);
      const [r, g, b] = parts;
      if (r !== null && g !== null && b !== null && r !== undefined && g !== undefined && b !== undefined) {
        out.push({ r, g, b, raw: match[0] });
      } else {
        // Malformed/unsupported channel syntax: keep it visible as a violation.
        out.push({ r: Number.NaN, g: Number.NaN, b: Number.NaN, raw: match[0] });
      }
    } else if (match[3]) {
      const rgb = parseHsl(match[3]);
      if (rgb) {
        out.push({ ...rgb, raw: match[0] });
      } else {
        out.push({ r: Number.NaN, g: Number.NaN, b: Number.NaN, raw: match[0] });
      }
    }
  }
  return out;
}

function isNeutral(color: Rgb): boolean {
  if (![color.r, color.g, color.b].every(Number.isFinite)) return false;
  return Math.max(color.r, color.g, color.b) - Math.min(color.r, color.g, color.b) <= 24;
}

/** Crimson/rose family: red dominant, blue stays close to or above green (no orange/brown). */
function isCrimson(color: Rgb): boolean {
  if (![color.r, color.g, color.b].every(Number.isFinite)) return false;
  const { r, g, b } = color;
  return r >= g + 24 && r >= b + 10 && b >= g - 6;
}

function isAllowedColor(color: Rgb): boolean {
  return isNeutral(color) || isCrimson(color);
}

function describeColor(color: Rgb): string {
  return `${color.raw} (rgb ${color.r},${color.g},${color.b})`;
}

/** All CSS named colors except the allowed keywords (black/white/transparent/currentColor). */
const FORBIDDEN_NAMED_COLORS = [
  'aliceblue', 'antiquewhite', 'aqua', 'aquamarine', 'azure', 'beige', 'bisque', 'blanchedalmond',
  'blue', 'blueviolet', 'brown', 'burlywood', 'cadetblue', 'chartreuse', 'chocolate', 'coral',
  'cornflowerblue', 'cornsilk', 'crimson', 'cyan', 'darkblue', 'darkcyan', 'darkgoldenrod',
  'darkgray', 'darkgreen', 'darkgrey', 'darkkhaki', 'darkmagenta', 'darkolivegreen', 'darkorange',
  'darkorchid', 'darkred', 'darksalmon', 'darkseagreen', 'darkslateblue', 'darkslategray',
  'darkslategrey', 'darkturquoise', 'darkviolet', 'deeppink', 'deepskyblue', 'dimgray', 'dimgrey',
  'dodgerblue', 'firebrick', 'floralwhite', 'forestgreen', 'fuchsia', 'gainsboro', 'ghostwhite',
  'gold', 'goldenrod', 'gray', 'green', 'greenyellow', 'grey', 'honeydew', 'hotpink', 'indianred',
  'indigo', 'ivory', 'khaki', 'lavender', 'lavenderblush', 'lawngreen', 'lemonchiffon', 'lightblue',
  'lightcoral', 'lightcyan', 'lightgoldenrodyellow', 'lightgray', 'lightgreen', 'lightgrey',
  'lightpink', 'lightsalmon', 'lightseagreen', 'lightskyblue', 'lightslategray', 'lightslategrey',
  'lightsteelblue', 'lightyellow', 'lime', 'limegreen', 'linen', 'magenta', 'maroon',
  'mediumaquamarine', 'mediumblue', 'mediumorchid', 'mediumpurple', 'mediumseagreen',
  'mediumslateblue', 'mediumspringgreen', 'mediumturquoise', 'mediumvioletred', 'midnightblue',
  'mintcream', 'mistyrose', 'moccasin', 'navajowhite', 'navy', 'oldlace', 'olive', 'olivedrab',
  'orange', 'orangered', 'orchid', 'palegoldenrod', 'palegreen', 'paleturquoise', 'palevioletred',
  'papayawhip', 'peachpuff', 'peru', 'pink', 'plum', 'powderblue', 'purple', 'rebeccapurple', 'red',
  'rosybrown', 'royalblue', 'saddlebrown', 'salmon', 'sandybrown', 'seagreen', 'seashell', 'sienna',
  'silver', 'skyblue', 'slateblue', 'slategray', 'slategrey', 'snow', 'springgreen', 'steelblue',
  'tan', 'teal', 'thistle', 'tomato', 'turquoise', 'violet', 'wheat', 'whitesmoke', 'yellow',
  'yellowgreen',
  // Non-standard legacy accent words that must not return as CSS color keywords.
  'amber', 'brick', 'rust',
];
FORBIDDEN_NAMED_COLORS.sort((a, b) => b.length - a.length);
const FORBIDDEN_NAMED_RE = new RegExp(
  `(?<![-\\w])(?:${FORBIDDEN_NAMED_COLORS.join('|')})(?![-\\w])`,
  'i',
);

function declarationValues(body: string): string[] {
  const values: string[] = [];
  for (const declaration of body.split(';')) {
    const colon = declaration.indexOf(':');
    if (colon < 0) continue;
    // Quoted strings (content, font names) are not color values.
    const value = declaration.slice(colon + 1).replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""');
    values.push(value);
  }
  return values;
}

function namedColorViolations(sheet: Sheet): string[] {
  const hits: string[] = [];
  for (const block of sheet.leafBlocks) {
    for (const value of declarationValues(block.body)) {
      const match = FORBIDDEN_NAMED_RE.exec(value);
      if (match) {
        hits.push(`${block.chain.join(' > ')}: ${match[0]} in "${value.trim()}"`);
      }
    }
  }
  return hits;
}

function rootBlocks(sheet: Sheet): CssBlock[] {
  return sheet.leafBlocks.filter((b) => b.chain.length === 1 && b.chain[0] === ':root');
}

function tokenMap(sheet: Sheet): Map<string, string> {
  const tokens = new Map<string, string>();
  for (const block of rootBlocks(sheet)) {
    for (const declaration of block.body.split(';')) {
      const trimmed = declaration.trim();
      if (!trimmed.startsWith('--')) continue;
      const colon = trimmed.indexOf(':');
      if (colon < 0) continue;
      const prop = trimmed.slice(0, colon).trim();
      const value = trimmed.slice(colon + 1).trim();
      tokens.set(prop, value);
    }
  }
  return tokens;
}

function parseOpaqueColor(value: string): { r: number; g: number; b: number } {
  const colors = extractColors(value);
  if (colors.length !== 1) {
    throw new Error(`Expected a single color literal, got "${value}"`);
  }
  const [color] = colors;
  if (![color.r, color.g, color.b].every(Number.isFinite)) {
    throw new Error(`Unparseable color literal "${color.raw}"`);
  }
  return { r: color.r, g: color.g, b: color.b };
}

function relativeLuminance(color: { r: number; g: number; b: number }): number {
  const channels = [color.r, color.g, color.b].map((channel) => {
    const v = clampChannel(channel) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrastRatio(fg: { r: number; g: number; b: number }, bg: { r: number; g: number; b: number }): number {
  const a = relativeLuminance(fg);
  const b = relativeLuminance(bg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

const sheets: Sheet[] = [
  readSheet('src/styles.css', '../../src/styles.css'),
  readSheet('src/ui/concept-base.css', '../../src/ui/concept-base.css'),
  readSheet('src/ui/concept-overlays.css', '../../src/ui/concept-overlays.css'),
  readSheet('src/ui/concept-hud.css', '../../src/ui/concept-hud.css'),
];

const sheetByName = (name: string): Sheet => {
  const sheet = sheets.find((item) => item.name === name);
  if (!sheet) throw new Error(`Missing sheet ${name}`);
  return sheet;
};

const stylesSheet = sheetByName('src/styles.css');
const conceptBase = sheetByName('src/ui/concept-base.css');
const conceptOverlays = sheetByName('src/ui/concept-overlays.css');
const conceptHud = sheetByName('src/ui/concept-hud.css');
const conceptSheets = [conceptBase, conceptOverlays, conceptHud];

function bodiesFor(selector: string): string[] {
  return stylesSheet.leafBlocks
    .filter((b) =>
      b.chain[b.chain.length - 1]
        .split(',')
        .map((s) => s.trim())
        .includes(selector),
    )
    .map((b) => b.body);
}

describe('CSS color discipline (concept thermal-pod feed)', () => {
  it('parses every stylesheet and keeps concept sheets non-trivial', () => {
    for (const sheet of sheets) {
      expect(() => parseBlocks(sheet.raw), `${sheet.name} must parse cleanly`).not.toThrow();
      expect(sheet.blocks.length, `${sheet.name} produced no CSS blocks`).toBeGreaterThan(0);
      expect(
        sheet.stripped.trim().length,
        `${sheet.name} has no CSS content after stripping comments (stub)`,
      ).toBeGreaterThan(0);
    }
    expect(stylesSheet.leafBlocks.length).toBeGreaterThan(150);
    for (const sheet of conceptSheets) {
      expect(
        sheet.stripped.length,
        `${sheet.name} is still a stub (${sheet.stripped.length} non-comment chars)`,
      ).toBeGreaterThan(500);
    }
    expect(rootBlocks(conceptBase).length, 'concept-base must define :root tokens').toBeGreaterThan(0);
  });

  it('allows only neutral grayscale or crimson/rose color literals in every stylesheet', () => {
    for (const sheet of sheets) {
      const offenders = extractColors(sheet.stripped).filter((color) => !isAllowedColor(color));
      expect(
        offenders.map(describeColor),
        `non-neutral / non-crimson color literals in ${sheet.name}`,
      ).toEqual([]);
    }
  });

  it('rejects chromatic CSS named colors in declaration values', () => {
    for (const sheet of sheets) {
      expect(
        namedColorViolations(sheet),
        `chromatic named color keywords in ${sheet.name}`,
      ).toEqual([]);
    }
  });

  it('defines crimson/rose tokens in concept-base and uses red accents across the concept skin', () => {
    const tokens = tokenMap(conceptBase);
    const redTokens = ['--red', '--red-bright', '--red-deep', '--red-ink', '--red-tint', '--red-line'];
    for (const token of redTokens) {
      const value = tokens.get(token);
      expect(value, `missing ${token} in concept-base :root`).toBeDefined();
      const colors = extractColors(value ?? '');
      expect(colors.length, `${token} must carry a color literal (got "${value}")`).toBeGreaterThan(0);
      for (const color of colors) {
        expect(isCrimson(color), `${token} ${describeColor(color)} must be crimson/rose`).toBe(true);
      }
    }

    for (const sheet of [conceptOverlays, conceptHud]) {
      const varUses = sheet.stripped.match(/var\(\s*--red/gi)?.length ?? 0;
      const redLiterals = extractColors(sheet.stripped).filter(isCrimson).length;
      expect(
        varUses + redLiterals,
        `${sheet.name} must use var(--red*) or crimson literals at least 3 times (found ${varUses} vars + ${redLiterals} literals)`,
      ).toBeGreaterThanOrEqual(3);
    }
  });

  it('keeps concept-base tokens readable at WCAG AA contrast', () => {
    const tokens = tokenMap(conceptBase);
    const expectContrast = (token: string, bgHex: string, min: number): void => {
      const value = tokens.get(token);
      expect(value, `missing ${token} in concept-base :root`).toBeDefined();
      const fg = parseOpaqueColor(value ?? '');
      const bg = parseOpaqueColor(bgHex);
      const ratio = contrastRatio(fg, bg);
      expect(
        ratio,
        `${token} (${value}) on ${bgHex} contrast ${ratio.toFixed(2)} < ${min}`,
      ).toBeGreaterThanOrEqual(min);
    };

    expectContrast('--ink', '#050505', 14);
    expectContrast('--ink', '#212121', 10);
    expectContrast('--dim', '#121213', 7);
    for (const surface of ['#050505', '#0b0b0c', '#121213', '#1a1a1a', '#212121']) {
      expectContrast('--faint', surface, 4.5);
    }
    expectContrast('--ink-strong', '#050505', 15);
    expectContrast('--red-bright', '#050505', 4.5);
    expectContrast('--red-bright', '#0b0b0c', 4.5);
    expectContrast('--red-ink', '#050505', 7);
    expectContrast('--red-ink', '#0b0b0c', 7);
    expectContrast('--red', '#050505', 4.5);
    expectContrast('--red', '#0b0b0c', 4.5);
  });

  it('removes legacy brick tokens and keeps concept geometry tokens', () => {
    for (const sheet of sheets) {
      expect(sheet.stripped, `${sheet.name} still defines/uses --brick`).not.toMatch(/--brick/i);
      expect(sheet.stripped, `${sheet.name} still uses brick-pulse`).not.toMatch(/brick-pulse/i);
    }
    const tokens = tokenMap(conceptBase);
    expect(tokens.get('--dock-h'), 'concept-base --dock-h geometry token').toBe('106px');
    expect(tokens.get('--topbar-h'), 'concept-base --topbar-h geometry token').toBe('64px');
  });

  it('keeps non-color cues for monochrome state styles in the base sheet', () => {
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
});
