import { describe, expect, it } from 'vitest';
import { DEFENDER_ANCHORS } from '../../src/game/config';
import type { Vec2 } from '../../src/game/types';
import {
  THERMAL,
  clamp,
  clamp01,
  drawGroundHalo,
  drawGroundShadow,
  drawMottle,
  drawMuzzleFlash,
  drawThermalCore,
  fillDisc,
  lerp,
  strokeCapsule,
  warmWhite,
} from '../../src/render/characterDraw';
import {
  computeDefenderAim,
  drawDefenderFigure,
  getDefenderStance,
} from '../../src/render/characterDefenders';
import type { DefenderAim, DefenderStance } from '../../src/render/characterDefenders';
import type { CharacterDrawContext } from '../../src/render/characterTypes';
import { createFakeCanvasPair, testProject } from './fakeCanvas';
import type { FakeCanvasContext } from './fakeCanvas';

/* ------------------------------------------------------------------ */
/* Instrumentation                                                     */
/* ------------------------------------------------------------------ */

interface RecordedCall {
  name: string;
  args: unknown[];
}

interface Probe {
  ctx: CanvasRenderingContext2D;
  raw: FakeCanvasContext;
  calls: RecordedCall[];
  badNumbers: string[];
  forbidden: string[];
  scaleCalls: Array<[number, number]>;
  /** Every string assigned to fillStyle / strokeStyle, in order. */
  colors: string[];
  /** Fills painted with rim (#f6f3ec) or warm-white-hot (#fffdf6 / rgba(255,253,246)) styles. */
  hotFills: Array<{ style: string; radii: number[] }>;
  /** Strokes painted with those rim / hot styles. */
  hotStrokes: Array<{ style: string; width: number }>;
}

const FORBIDDEN_METHODS = new Set([
  'createLinearGradient',
  'createRadialGradient',
  'createConicGradient',
  'createPattern',
  'drawImage',
]);

const FORBIDDEN_PROPS = new Set(['filter', 'shadowBlur', 'shadowColor', 'shadowOffsetX', 'shadowOffsetY']);

/** Wrap a fake context in a Proxy that records calls and flags NaN/forbidden use. */
function probe(raw: FakeCanvasContext): Probe {
  const calls: RecordedCall[] = [];
  const badNumbers: string[] = [];
  const forbidden: string[] = [];
  const scaleCalls: Array<[number, number]> = [];
  const colors: string[] = [];
  const hotFills: Array<{ style: string; radii: number[] }> = [];
  const hotStrokes: Array<{ style: string; width: number }> = [];
  let pathRadii: number[] = [];
  const isHotStyle = (style: string): boolean =>
    style === '#f6f3ec' || style === '#fffdf6' || style.startsWith('rgba(255,253,246,');
  const proxy = new Proxy(raw, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        const name = String(prop);
        calls.push({ name, args });
        if (FORBIDDEN_METHODS.has(name)) forbidden.push(`call ${name}`);
        for (const a of args) {
          if (typeof a === 'number' && !Number.isFinite(a)) {
            badNumbers.push(`${name}(${args.map((v) => String(v)).join(',')})`);
          }
        }
        if (name === 'scale' && typeof args[0] === 'number' && typeof args[1] === 'number') {
          scaleCalls.push([args[0], args[1]]);
        }
        // Track rim / hot fill & stroke budgets (batched paths, cheap string checks).
        if (name === 'beginPath') {
          pathRadii = [];
        } else if (name === 'arc' && typeof args[2] === 'number') {
          pathRadii.push(args[2]);
        } else if (name === 'fill' || name === 'fillRect') {
          const style = String(Reflect.get(target, 'fillStyle', target));
          if (isHotStyle(style)) hotFills.push({ style, radii: pathRadii.slice() });
          pathRadii = [];
        } else if (name === 'stroke') {
          const style = String(Reflect.get(target, 'strokeStyle', target));
          if (isHotStyle(style)) {
            hotStrokes.push({ style, width: Number(Reflect.get(target, 'lineWidth', target)) });
          }
          pathRadii = [];
        }
        return value.apply(target, args);
      };
    },
    set(target, prop, value) {
      const name = String(prop);
      if (FORBIDDEN_PROPS.has(name)) forbidden.push(`set ${name}=${String(value)}`);
      if ((name === 'fillStyle' || name === 'strokeStyle') && typeof value === 'string') {
        colors.push(value);
      }
      return Reflect.set(target, prop, value, target);
    },
  });
  return {
    ctx: proxy as unknown as CanvasRenderingContext2D,
    raw,
    calls,
    badNumbers,
    forbidden,
    scaleCalls,
    colors,
    hotFills,
    hotStrokes,
  };
}

/* ------------------------------------------------------------------ */
/* Colour parsing / thermal-feed discipline helpers                    */
/* ------------------------------------------------------------------ */

/** Parse #rgb, #rrggbb, rgb()/rgba() into [r, g, b] (0..255) or null. */
function parseColor(color: string): [number, number, number] | null {
  const c = color.trim();
  if (c.charCodeAt(0) === 35 /* # */) {
    if (c.length === 7) {
      const r = parseInt(c.slice(1, 3), 16);
      const g = parseInt(c.slice(3, 5), 16);
      const b = parseInt(c.slice(5, 7), 16);
      return Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b) ? null : [r, g, b];
    }
    if (c.length === 4) {
      const r = parseInt(c.charAt(1) + c.charAt(1), 16);
      const g = parseInt(c.charAt(2) + c.charAt(2), 16);
      const b = parseInt(c.charAt(3) + c.charAt(3), 16);
      return Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b) ? null : [r, g, b];
    }
    return null;
  }
  const m = /^rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)/i.exec(c);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** Crimson / rose / red / pink detection: red channel clearly dominates. */
function isRedFamily(r: number, g: number, b: number): boolean {
  const other = Math.max(g, b);
  return r - Math.min(g, b) >= 26 && r - other >= 18 && r >= other * 1.12;
}

/** Cool tint detection: blue or green channel exceeding red noticeably. */
function isCoolTinted(r: number, g: number, b: number): boolean {
  return b > r + 4 || g > r + 4;
}

/** Warm-neutral check: r ≥ g ≥ b (small rounding slack) and neither red nor cool. */
function isWarmNeutral(r: number, g: number, b: number): boolean {
  return r + 1 >= g && g + 1 >= b && !isRedFamily(r, g, b) && !isCoolTinted(r, g, b);
}

function colorReport(probe: Probe): string[] {
  return [...probe.colors];
}

/** Rec.709 relative luma (0..255) from 8-bit channels. */
function luma(r: number, g: number, b: number): number {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** Rec.709 luma of a colour string (hex or rgb/rgba). */
function lumaOf(color: string): number {
  const rgb = parseColor(color);
  if (!rgb) throw new Error(`unparseable colour: ${color}`);
  return luma(rgb[0], rgb[1], rgb[2]);
}

function snapshot(raw: FakeCanvasContext) {
  return {
    fillStyle: raw.fillStyle,
    strokeStyle: raw.strokeStyle,
    lineWidth: raw.lineWidth,
    lineCap: raw.lineCap,
    lineJoin: raw.lineJoin,
    globalAlpha: raw.globalAlpha,
    filter: raw.filter,
    shadowBlur: raw.shadowBlur,
    shadowColor: raw.shadowColor,
    lineDash: raw.getLineDash(),
  };
}

interface CmdOptions {
  time?: number;
  tilePx?: number;
  reducedMotion?: boolean;
  glow?: boolean;
  project?: (x: number, y: number, z?: number) => { x: number; y: number };
}

function makeCmd(opts: CmdOptions = {}) {
  const pair = createFakeCanvasPair();
  const main = probe(pair.raw);
  const glow = opts.glow === false ? null : probe(pair.rawGlow);
  const cmd: CharacterDrawContext = {
    ctx: main.ctx,
    glowCtx: glow ? glow.ctx : null,
    time: opts.time ?? 0,
    dt: 1 / 60,
    project: opts.project ?? testProject,
    tilePx: opts.tilePx ?? 64,
    reducedMotion: opts.reducedMotion ?? false,
  };
  return { cmd, main, glow, pair };
}

function expectClean(main: Probe, glow: Probe | null): void {
  expect(main.badNumbers).toEqual([]);
  expect(main.forbidden).toEqual([]);
  expect(main.raw.balanced).toBe(true);
  expect(main.raw.stats.save).toBeGreaterThan(0);
  expect(main.raw.stats.save).toBe(main.raw.stats.restore);
  if (glow) {
    expect(glow.badNumbers).toEqual([]);
    expect(glow.forbidden).toEqual([]);
    expect(glow.raw.balanced).toBe(true);
    expect(glow.raw.stats.save).toBeGreaterThan(0);
    expect(glow.raw.stats.save).toBe(glow.raw.stats.restore);
  }
}

/* ------------------------------------------------------------------ */
/* Stances                                                             */
/* ------------------------------------------------------------------ */

describe('getDefenderStance', () => {
  it('returns five distinct, finite, natural stances and wraps slots 0..4', () => {
    const stances: DefenderStance[] = [];
    for (let s = 0; s < 5; s++) {
      const st = getDefenderStance(s);
      stances.push(st);
      for (const key of ['crouch', 'lean', 'legSpread', 'rifleLength', 'build', 'phase', 'stanceY'] as const) {
        expect(Number.isFinite(st[key])).toBe(true);
      }
      expect([0, 1, 2]).toContain(st.headgear);
      expect(st.crouch).toBeGreaterThanOrEqual(0);
      expect(st.crouch).toBeLessThanOrEqual(0.45);
      expect(st.lean).toBeGreaterThan(0);
      expect(st.lean).toBeLessThan(0.2);
      expect(st.legSpread).toBeGreaterThan(0.05);
      expect(st.legSpread).toBeLessThan(0.25);
      expect(st.rifleLength).toBeGreaterThan(0.7);
      expect(st.rifleLength).toBeLessThanOrEqual(1);
      expect(st.build).toBeGreaterThan(0.85);
      expect(st.build).toBeLessThanOrEqual(1.1);
      expect(Math.abs(st.stanceY)).toBeLessThan(0.1);
    }

    // Every slot is visually distinct, with unique idle phases and all 3 headgear kinds.
    expect(new Set(stances.map((s) => JSON.stringify(s))).size).toBe(5);
    expect(new Set(stances.map((s) => s.phase)).size).toBe(5);
    expect(new Set(stances.map((s) => s.headgear)).size).toBe(3);

    // Intended posture ordering: 3 low/wide, 1 mid crouch, 0/4 upright, 4 tall/leaning.
    expect(stances[3].crouch).toBeGreaterThan(stances[1].crouch);
    expect(stances[1].crouch).toBeGreaterThan(stances[0].crouch);
    expect(stances[3].legSpread).toBeGreaterThan(stances[0].legSpread);
    expect(stances[4].lean).toBeGreaterThan(stances[0].lean);
    expect(stances[4].rifleLength).toBeGreaterThan(stances[1].rifleLength);
    expect(stances[3].stanceY).toBeLessThan(0);

    // Wrapping via ((slot % 5) + 5) % 5, non-finite → slot 0, fractional truncates.
    expect(getDefenderStance(5)).toEqual(stances[0]);
    expect(getDefenderStance(10)).toEqual(stances[0]);
    expect(getDefenderStance(-1)).toEqual(stances[4]);
    expect(getDefenderStance(-5)).toEqual(stances[0]);
    expect(getDefenderStance(12)).toEqual(stances[2]);
    expect(getDefenderStance(-13)).toEqual(stances[2]);
    expect(getDefenderStance(3.9)).toEqual(stances[3]);
    expect(getDefenderStance(NaN)).toEqual(stances[0]);
    expect(getDefenderStance(Infinity)).toEqual(stances[0]);
    expect(getDefenderStance(-Infinity)).toEqual(stances[0]);

    // Results are fresh copies: mutating one must not poison the stance table.
    const copy = getDefenderStance(0);
    copy.crouch = 0.9;
    expect(getDefenderStance(0).crouch).toBe(stances[0].crouch);
  });
});

/* ------------------------------------------------------------------ */
/* Aim solve                                                           */
/* ------------------------------------------------------------------ */

describe('computeDefenderAim', () => {
  it('returns a level, no-target aim with default facing -1 when aimPoint is null', () => {
    const anchor = { x: 8, y: 5 };
    const base = { x: 640, y: 360 };
    const aim = computeDefenderAim(anchor, null, testProject, base, 40);
    expect(aim.hasTarget).toBe(false);
    expect(aim.facing).toBe(-1);
    expect(aim.angle).toBe(0);
    expect(aim.distance).toBe(0);
    expect(aim.targetX).toBe(640);
    expect(aim.targetY).toBe(320);

    const rightDefault = computeDefenderAim(anchor, null, testProject, base, 40, 1);
    expect(rightDefault.hasTarget).toBe(false);
    expect(rightDefault.facing).toBe(1);
    expect(rightDefault.angle).toBe(0);
  });

  it('tracks left/right targets and derives elevation from shoulder height', () => {
    const anchor = { x: 8, y: 5 };
    const base = testProject(anchor.x, anchor.y, 0);
    const shoulderH = 44;

    const leftTarget = testProject(5, 5, 0);
    const left = computeDefenderAim(anchor, { x: 5, y: 5 }, testProject, base, shoulderH);
    expect(left.hasTarget).toBe(true);
    expect(left.facing).toBe(-1);
    expect(left.targetX).toBe(leftTarget.x);
    expect(left.targetY).toBe(leftTarget.y);
    expect(left.distance).toBeCloseTo(3, 6);
    expect(left.angle).toBeCloseTo(Math.atan2(base.y - shoulderH - leftTarget.y, base.x - leftTarget.x), 9);

    const rightTarget = testProject(10, 5, 0);
    const right = computeDefenderAim(anchor, { x: 10, y: 5 }, testProject, base, shoulderH);
    expect(right.hasTarget).toBe(true);
    expect(right.facing).toBe(1);
    expect(right.targetX).toBe(rightTarget.x);
    expect(right.targetY).toBe(rightTarget.y);
    expect(right.distance).toBeCloseTo(2, 6);
    expect(right.angle).toBeCloseTo(Math.atan2(base.y - shoulderH - rightTarget.y, rightTarget.x - base.x), 9);

    // Exact synthetic projection: target screen (520, 280), shoulder y 300.
    const proj = (x: number, y: number, z = 0) => ({ x: 200 + x * 40, y: 400 - y * 30 - z });
    const a2 = { x: 3, y: 2 };
    const base2 = proj(a2.x, a2.y, 0);
    const exact = computeDefenderAim(a2, { x: 8, y: 4 }, proj, base2, 40);
    expect(exact.hasTarget).toBe(true);
    expect(exact.facing).toBe(1);
    expect(exact.targetX).toBe(520);
    expect(exact.targetY).toBe(280);
    expect(exact.distance).toBeCloseTo(Math.hypot(5, 2), 9);
    expect(exact.angle).toBeCloseTo(Math.atan2(20, 200), 9);
  });

  it('aims up at higher targets, down at lower targets, and clamps to [-0.85, 0.55]', () => {
    const anchor = { x: 8, y: 5 };
    const base = testProject(anchor.x, anchor.y, 0); // (692, 320)
    const shoulderH = 44; // shoulder screen y = 276

    // Moderate upward target: target (482, 257) → forward 210, dy +19.
    const upMod = computeDefenderAim(anchor, { x: 5, y: 3.5 }, testProject, base, shoulderH);
    expect(upMod.facing).toBe(-1);
    expect(upMod.angle).toBeCloseTo(Math.atan2(19, 210), 9);
    expect(upMod.angle).toBeGreaterThan(0);

    // Steep upward target → clamped to +0.55.
    const upClamp = computeDefenderAim(anchor, { x: 8, y: 3 }, testProject, base, shoulderH);
    expect(upClamp.hasTarget).toBe(true);
    expect(upClamp.angle).toBe(0.55);

    // Steep downward target → clamped to -0.85.
    const downClamp = computeDefenderAim(anchor, { x: 8, y: 9 }, testProject, base, shoulderH);
    expect(downClamp.hasTarget).toBe(true);
    expect(downClamp.facing).toBe(1);
    expect(downClamp.angle).toBe(-0.85);

    const steepDown = computeDefenderAim({ x: 0, y: 0 }, { x: 1, y: 0 }, () => ({ x: 100, y: 1000 }), { x: 0, y: 0 }, 0);
    expect(steepDown.hasTarget).toBe(true);
    expect(steepDown.angle).toBe(-0.85);

    // Shoulder height shifts elevation: lower shoulder → target appears higher → larger angle.
    const lowShoulder = computeDefenderAim(anchor, { x: 5, y: 5 }, testProject, base, 0);
    const highShoulder = computeDefenderAim(anchor, { x: 5, y: 5 }, testProject, base, 200);
    expect(lowShoulder.angle).toBeGreaterThan(highShoulder.angle);
  });

  it('keeps default facing when the target is too close or vertically aligned within 1px', () => {
    const anchor = { x: 8, y: 5 };
    const base = { x: 500, y: 300 };

    // Closer than 0.05 tiles → no target, level aim.
    const close = computeDefenderAim(anchor, { x: 8.03, y: 5.01 }, testProject, base, 40);
    expect(close.hasTarget).toBe(false);
    expect(close.facing).toBe(-1);
    expect(close.angle).toBe(0);
    expect(close.distance).toBe(0);
    expect(close.targetX).toBe(base.x);
    expect(close.targetY).toBe(base.y - 40);

    // Just outside the threshold → real target.
    const edge = computeDefenderAim(anchor, { x: 8.06, y: 5 }, testProject, base, 40);
    expect(edge.hasTarget).toBe(true);
    expect(edge.distance).toBeCloseTo(0.06, 9);

    // Projecting exactly onto the base screen point (0 px) keeps default facing.
    const same = computeDefenderAim(anchor, { x: 10, y: 5 }, () => ({ x: base.x, y: base.y }), base, 40);
    expect(same.hasTarget).toBe(true);
    expect(same.facing).toBe(-1);

    // Horizontal delta within 1 px keeps defaultFacing, even if target is on the other side.
    const projNear = (x: number, y: number, z = 0) => ({
      x: base.x + (x - anchor.x) * 0.4,
      y: base.y - (y - anchor.y) * 20 - z,
    });
    const vertWithDefaultLeft = computeDefenderAim(anchor, { x: 9, y: 5 }, projNear, base, 40, -1);
    expect(vertWithDefaultLeft.hasTarget).toBe(true);
    expect(vertWithDefaultLeft.facing).toBe(-1);
    const vertWithDefaultRight = computeDefenderAim(anchor, { x: 7, y: 5 }, projNear, base, 40, 1);
    expect(vertWithDefaultRight.hasTarget).toBe(true);
    expect(vertWithDefaultRight.facing).toBe(1);

    // Beyond 1 px the screen delta sign wins over defaultFacing.
    const projWide = (x: number, y: number, z = 0) => ({ x: base.x + (x - anchor.x) * 40, y: base.y - z });
    const leftWins = computeDefenderAim(anchor, { x: 7, y: 5 }, projWide, base, 40, 1);
    expect(leftWins.facing).toBe(-1);
    const rightWins = computeDefenderAim(anchor, { x: 9, y: 5 }, projWide, base, 40, -1);
    expect(rightWins.facing).toBe(1);
  });

  it('is robust to non-finite inputs, NaN/throwing projections and odd defaults', () => {
    const anchor = { x: 8, y: 5 };
    const base = { x: 500, y: 300 };
    const expectNoTarget = (aim: DefenderAim) => {
      expect(aim.hasTarget).toBe(false);
      expect(aim.angle).toBe(0);
      expect(aim.distance).toBe(0);
      expect(Number.isFinite(aim.targetX)).toBe(true);
      expect(Number.isFinite(aim.targetY)).toBe(true);
      expect(aim.facing === 1 || aim.facing === -1).toBe(true);
    };

    expectNoTarget(computeDefenderAim(anchor, { x: NaN, y: 5 }, testProject, base, 40));
    expectNoTarget(computeDefenderAim(anchor, { x: 3, y: Infinity }, testProject, base, 40));
    expectNoTarget(computeDefenderAim({ x: NaN, y: 5 }, { x: 3, y: 5 }, testProject, base, 40));
    expectNoTarget(computeDefenderAim(anchor, { x: 3, y: 5 }, () => ({ x: NaN, y: 100 }), base, 40));
    expectNoTarget(computeDefenderAim(anchor, { x: 3, y: 5 }, () => ({ x: 100, y: Infinity }), base, 40));
    expectNoTarget(
      computeDefenderAim(
        anchor,
        { x: 3, y: 5 },
        () => {
          throw new Error('project failed');
        },
        base,
        40,
      ),
    );
    expectNoTarget(computeDefenderAim(anchor, { x: 3, y: 5 }, null as any, base, 40));
    expectNoTarget(computeDefenderAim(null as any, { x: 3, y: 5 }, testProject, base, 40));
    expectNoTarget(computeDefenderAim(anchor, null, testProject, null as any, NaN));

    // Non-finite base / shoulder height still yields a finite, clamped aim.
    const fin = computeDefenderAim(anchor, { x: 3, y: 5 }, testProject, { x: NaN, y: NaN }, NaN);
    expect(fin.hasTarget).toBe(true);
    expect(Number.isFinite(fin.angle)).toBe(true);
    expect(fin.angle).toBeGreaterThanOrEqual(-0.85);
    expect(fin.angle).toBeLessThanOrEqual(0.55);
    expect(Number.isFinite(fin.distance)).toBe(true);
    expect(Number.isFinite(fin.targetX)).toBe(true);
    expect(Number.isFinite(fin.targetY)).toBe(true);

    // Odd defaultFacing values fall back to -1; +1 is honoured.
    expect(computeDefenderAim(anchor, null, testProject, base, 40, 0 as any).facing).toBe(-1);
    expect(computeDefenderAim(anchor, null, testProject, base, 40, NaN as any).facing).toBe(-1);
    expect(computeDefenderAim(anchor, null, testProject, base, 40, -1).facing).toBe(-1);
    expect(computeDefenderAim(anchor, null, testProject, base, 40, 1).facing).toBe(1);
  });
});

/* ------------------------------------------------------------------ */
/* drawDefenderFigure                                                  */
/* ------------------------------------------------------------------ */

describe('drawDefenderFigure', () => {
  it('draws all slots 0..5 across null/left/right/above/close targets with clean layers', () => {
    const { cmd, main, glow, pair } = makeCmd({ time: 1.25 });
    const beforeMain = snapshot(pair.raw);
    const beforeGlow = snapshot(pair.rawGlow);
    const aimsFor = (anchor: Vec2): Array<Vec2 | null> => [
      null,
      { x: 6, y: 2 }, // left / up
      { x: 19, y: 3 }, // right
      { x: anchor.x, y: anchor.y - 0.5 }, // above (screen-up in testProject)
      { x: anchor.x + 0.01, y: anchor.y + 0.01 }, // too close → no target
    ];

    for (let slot = 0; slot < 6; slot++) {
      const anchor = DEFENDER_ANCHORS[slot % 5];
      for (const aimPoint of aimsFor(anchor)) {
        const prevCalls = main.raw.stats.calls;
        const prevGlowCalls = glow!.raw.stats.calls;
        drawDefenderFigure(cmd, slot, anchor, aimPoint, slot / 5);
        expect(main.raw.stats.calls).toBeGreaterThan(prevCalls);
        expect(glow!.raw.stats.calls).toBeGreaterThan(prevGlowCalls);
        // Every figure is self-contained: balanced after each call.
        expect(main.raw.balanced).toBe(true);
        expect(glow!.raw.balanced).toBe(true);
        expect(main.raw.stats.save).toBe(main.raw.stats.restore);
        expect(glow!.raw.stats.save).toBe(glow!.raw.stats.restore);
      }
    }

    expectClean(main, glow);
    expect(main.raw.stats.save).toBe(30);
    expect(glow!.raw.stats.save).toBe(30);
    expect(main.raw.stats.strokes + main.raw.stats.fills).toBeGreaterThan(30 * 20);
    expect(main.raw.stats.strokes).toBeGreaterThan(30 * 10);
    expect(main.raw.stats.fills).toBeGreaterThan(30 * 8);
    expect(main.raw.stats.paths).toBeGreaterThan(30 * 10);
    expect(glow!.raw.stats.strokes).toBeGreaterThan(30 * 8);
    expect(glow!.raw.stats.fills).toBeGreaterThan(30 * 2);

    // Both facings were exercised via the mirrored local transform.
    const mainSigns = new Set(main.scaleCalls.map(([sx]) => Math.sign(sx)));
    expect(mainSigns.has(1)).toBe(true);
    expect(mainSigns.has(-1)).toBe(true);
    expect(main.scaleCalls.every(([, sy]) => sy < 0)).toBe(true);
    expect(glow!.scaleCalls.every(([, sy]) => sy < 0)).toBe(true);

    // Transform + alpha + style props fully restored on both contexts.
    expect(snapshot(pair.raw)).toEqual(beforeMain);
    expect(snapshot(pair.rawGlow)).toEqual(beforeGlow);
  });

  it('scales recoil and muzzle flash with fireFlash (0 / 0.4 / 1) and treats NaN as 0', () => {
    const anchor = DEFENDER_ANCHORS[0];
    const target = { x: 6, y: 1.5 };
    const run = (flash: number) => {
      const { cmd, main, glow } = makeCmd({ time: 0.4 });
      drawDefenderFigure(cmd, 0, anchor, target, flash);
      expectClean(main, glow);
      const arcRadii = main.calls.filter((c) => c.name === 'arc').map((c) => c.args[2] as number);
      return {
        main,
        glow: glow!,
        calls: main.calls.length,
        total: main.raw.stats.strokes + main.raw.stats.fills,
        glowTotal: glow!.raw.stats.strokes + glow!.raw.stats.fills,
        maxArc: Math.max(...arcRadii),
        glows: glow!.calls,
      };
    };

    const zero = run(0);
    const mid = run(0.4);
    const full = run(1);
    const nan = run(NaN);
    const neg = run(-3);
    const over = run(7);

    // Flash 0 adds no flash primitives at all.
    expect(mid.total).toBeGreaterThan(zero.total);
    expect(mid.glowTotal).toBeGreaterThan(zero.glowTotal);
    expect(full.total).toBe(mid.total); // same primitive count, larger geometry
    expect(full.maxArc).toBeGreaterThan(mid.maxArc);
    expect(mid.maxArc).toBeGreaterThan(zero.maxArc);
    expect(full.glowTotal).toBe(mid.glowTotal);
    // Flash-specific glow disc radius grows with fireFlash.
    const glowArc = (p: Probe) => Math.max(...p.calls.filter((c) => c.name === 'arc').map((c) => c.args[2] as number));
    expect(glowArc(full.glow)).toBeGreaterThan(glowArc(mid.glow));
    expect(glowArc(mid.glow)).toBeGreaterThan(glowArc(zero.glow));

    // NaN behaves exactly like 0; negative clamps to 0; >1 clamps to 1.
    expect(nan.calls).toBe(zero.calls);
    expect(nan.total).toBe(zero.total);
    expect(nan.glowTotal).toBe(zero.glowTotal);
    expect(neg.calls).toBe(zero.calls);
    expect(neg.total).toBe(zero.total);
    expect(over.total).toBe(full.total);
    expect(over.maxArc).toBeCloseTo(full.maxArc, 12);
  });

  it('works when glowCtx is null', () => {
    const { cmd, main } = makeCmd({ glow: false, time: 0.8 });
    expect(() => drawDefenderFigure(cmd, 2, DEFENDER_ANCHORS[2], { x: 6, y: 2 }, 0.5)).not.toThrow();
    expectClean(main, null);
    expect(main.raw.stats.strokes + main.raw.stats.fills).toBeGreaterThan(20);
    expect(cmd.glowCtx).toBeNull();
  });

  it('animates idle breathing/rifle sway and shrinks the motion under reducedMotion', () => {
    const anchor = DEFENDER_ANCHORS[0];
    const target = { x: 6, y: 1.5 };
    const draw = (time: number, reducedMotion: boolean) => {
      const { cmd, main, glow } = makeCmd({ time, reducedMotion });
      drawDefenderFigure(cmd, 0, anchor, target, 0);
      expectClean(main, glow);
      return main;
    };
    const delta = (a: Probe, b: Probe): number => {
      expect(a.calls.length).toBe(b.calls.length);
      let sum = 0;
      for (let i = 0; i < a.calls.length; i++) {
        const ca = a.calls[i];
        const cb = b.calls[i];
        expect(ca.name).toBe(cb.name);
        if (ca.name === 'moveTo' || ca.name === 'lineTo' || ca.name === 'arc' || ca.name === 'ellipse') {
          for (let k = 0; k < ca.args.length; k++) {
            const va = ca.args[k];
            const vb = cb.args[k];
            if (typeof va === 'number' && typeof vb === 'number') sum += Math.abs(va - vb);
          }
        }
      }
      return sum;
    };

    // Deterministic at the same time value.
    const fullA = draw(0.6, false);
    const fullACopy = draw(0.6, false);
    expect(delta(fullA, fullACopy)).toBe(0);

    const fullB = draw(2.4, false);
    const reducedA = draw(0.6, true);
    const reducedB = draw(2.4, true);
    const fullMotion = delta(fullA, fullB);
    const reducedMotionDelta = delta(reducedA, reducedB);
    expect(fullMotion).toBeGreaterThan(0);
    expect(reducedMotionDelta).toBeGreaterThan(0);
    expect(fullMotion).toBeGreaterThan(reducedMotionDelta * 1.5);
    // Full and reduced differ at the same timestamp.
    expect(delta(fullA, reducedA)).toBeGreaterThan(0);
  });

  it('mirrors the local transform for left vs right aim and keeps the glow transform consistent', () => {
    const anchor = { x: 8, y: 5 };
    const left = makeCmd();
    drawDefenderFigure(left.cmd, 0, anchor, { x: 4, y: 5 }, 0.3);
    expectClean(left.main, left.glow);
    expect(left.main.scaleCalls[0][0]).toBeLessThan(0);
    expect(left.main.scaleCalls[0][1]).toBeLessThan(0);
    expect(left.glow!.scaleCalls[0][0]).toBeLessThan(0);
    expect(left.glow!.scaleCalls[0][1]).toBeLessThan(0);
    expect(Math.sign(left.main.scaleCalls[0][0])).toBe(Math.sign(left.glow!.scaleCalls[0][0]));

    const right = makeCmd();
    drawDefenderFigure(right.cmd, 0, anchor, { x: 12, y: 5 }, 0.3);
    expectClean(right.main, right.glow);
    expect(right.main.scaleCalls[0][0]).toBeGreaterThan(0);
    expect(right.main.scaleCalls[0][1]).toBeLessThan(0);
    expect(Math.sign(right.main.scaleCalls[0][0])).toBe(Math.sign(right.glow!.scaleCalls[0][0]));
  });

  it('never throws with broken contexts, throwing projections or out-of-range inputs', () => {
    const anchor = { x: 12, y: 1 };
    const target = { x: 6, y: 1.2 };

    // Null cmd / missing ctx.
    expect(() => drawDefenderFigure(null as any, 0, anchor, null, 0)).not.toThrow();
    expect(() => drawDefenderFigure({} as any, 0, anchor, null, 0)).not.toThrow();

    // Project throws / returns non-finite / returns null: nothing drawn, no throw.
    const badProjects: Array<(x: number, y: number, z?: number) => any> = [
      () => {
        throw new Error('boom');
      },
      () => ({ x: NaN, y: 10 }),
      () => ({ x: 10, y: Infinity }),
      () => null,
    ];
    for (const project of badProjects) {
      const { cmd, main, glow } = makeCmd({ project });
      expect(() => drawDefenderFigure(cmd, 0, anchor, target, 0)).not.toThrow();
      expect(main.raw.stats.save).toBe(0);
      expect(glow!.raw.stats.save).toBe(0);
      expect(main.raw.balanced).toBe(true);
    }

    // Non-finite anchor / missing project.
    {
      const { cmd, main, glow } = makeCmd();
      expect(() => drawDefenderFigure(cmd, 0, { x: NaN, y: 1 }, target, 0)).not.toThrow();
      expect(main.raw.stats.calls).toBe(0);
      expect(glow!.raw.stats.calls).toBe(0);
      const { cmd: cmd2, main: main2 } = makeCmd();
      (cmd2 as any).project = null;
      expect(() => drawDefenderFigure(cmd2, 0, anchor, target, 0)).not.toThrow();
      expect(main2.raw.stats.calls).toBe(0);
    }

    // Weird slot / tilePx / time / fireFlash still draw finite primitives.
    for (const slot of [NaN, -97, 999, 2.9, -Infinity]) {
      const { cmd, main, glow } = makeCmd({ time: NaN, tilePx: NaN });
      expect(() => drawDefenderFigure(cmd, slot, anchor, target, Infinity)).not.toThrow();
      expectClean(main, glow);
      expect(main.raw.stats.fills + main.raw.stats.strokes).toBeGreaterThan(0);
    }
    for (const tilePx of [0, -12, Infinity, NaN]) {
      const { cmd, main, glow } = makeCmd({ tilePx, time: 0.5 });
      expect(() => drawDefenderFigure(cmd, 1, anchor, target, 0.5)).not.toThrow();
      expectClean(main, glow);
      expect(main.raw.stats.strokes).toBeGreaterThan(0);
    }

    // Undefined glowCtx.
    {
      const { cmd, main } = makeCmd({ glow: false });
      (cmd as any).glowCtx = undefined;
      expect(() => drawDefenderFigure(cmd, 1, anchor, null, 0)).not.toThrow();
      expectClean(main, null);
    }

    // Main ctx that throws mid-figure: save/restore stays balanced and glow still draws.
    {
      const pair = createFakeCanvasPair();
      let budget = 16;
      let failed = false;
      const failing = new Proxy(pair.raw, {
        get(rawTarget, prop) {
          const value = Reflect.get(rawTarget, prop, rawTarget);
          if (typeof value !== 'function') return value;
          return (...args: unknown[]) => {
            if (!failed) {
              budget -= 1;
              if (budget <= 0) {
                failed = true;
                throw new Error('canvas failure');
              }
            }
            return value.apply(rawTarget, args);
          };
        },
      });
      const glow = probe(pair.rawGlow);
      const cmd: CharacterDrawContext = {
        ctx: failing as unknown as CanvasRenderingContext2D,
        glowCtx: glow.ctx,
        time: 1,
        dt: 1 / 60,
        project: testProject,
        tilePx: 64,
        reducedMotion: false,
      };
      expect(() => drawDefenderFigure(cmd, 2, anchor, target, 0.7)).not.toThrow();
      expect(failed).toBe(true);
      expect(pair.raw.balanced).toBe(true);
      expect(pair.raw.stats.save).toBe(pair.raw.stats.restore);
      expect(pair.raw.stats.save).toBe(1);
      expectClean(glow, null);
      expect(glow.raw.stats.strokes + glow.raw.stats.fills).toBeGreaterThan(5);
    }

    // Glow ctx that throws mid-figure: main + glow stay balanced, no throw.
    {
      const pair = createFakeCanvasPair();
      let budget = 5;
      let failed = false;
      const failing = new Proxy(pair.rawGlow, {
        get(rawTarget, prop) {
          const value = Reflect.get(rawTarget, prop, rawTarget);
          if (typeof value !== 'function') return value;
          return (...args: unknown[]) => {
            if (!failed) {
              budget -= 1;
              if (budget <= 0) {
                failed = true;
                throw new Error('glow failure');
              }
            }
            return value.apply(rawTarget, args);
          };
        },
      });
      const main = probe(pair.raw);
      const cmd: CharacterDrawContext = {
        ctx: main.ctx,
        glowCtx: failing as unknown as CanvasRenderingContext2D,
        time: 1,
        dt: 1 / 60,
        project: testProject,
        tilePx: 64,
        reducedMotion: false,
      };
      expect(() => drawDefenderFigure(cmd, 2, anchor, target, 0.7)).not.toThrow();
      expect(failed).toBe(true);
      expect(pair.rawGlow.balanced).toBe(true);
      expect(pair.rawGlow.stats.save).toBe(pair.rawGlow.stats.restore);
      expectClean(main, null);
    }
  });

  it('stress: 5 defenders × 60 frames stays balanced, numeric-clean and fast', () => {
    const { cmd, main, glow } = makeCmd();
    const start = performance.now();
    for (let f = 0; f < 60; f++) {
      cmd.time = f / 60;
      for (let s = 0; s < 5; s++) {
        const anchor = DEFENDER_ANCHORS[s];
        const target =
          f % 4 === 0 ? null : { x: 7 + ((f * 7 + s * 13) % 6), y: ((f * 3 + s * 5) % 10) + 0.5 };
        const flash = (f + s) % 11 === 0 ? 0.85 : 0;
        drawDefenderFigure(cmd, s, anchor, target, flash);
      }
    }
    const elapsed = performance.now() - start;

    expectClean(main, glow);
    expect(main.raw.stats.save).toBe(300);
    expect(main.raw.stats.restore).toBe(300);
    expect(glow!.raw.stats.save).toBe(300);
    expect(glow!.raw.stats.restore).toBe(300);
    expect(main.raw.stats.strokes + main.raw.stats.fills).toBeGreaterThan(300 * 25);
    expect(glow!.raw.stats.strokes + glow!.raw.stats.fills).toBeGreaterThan(300 * 10);
    expect(main.badNumbers).toEqual([]);
    expect(glow!.badNumbers).toEqual([]);
    expect(elapsed).toBeLessThan(1500);
  });
});

/* ------------------------------------------------------------------ */
/* actorScale + thermal-feed restyle                                   */
/* ------------------------------------------------------------------ */

describe('defender actorScale & thermal-feed restyle', () => {
  it('actorScale multiplies figure, shadow/halo, flash and aim shoulder height; clamps and falls back to 1', () => {
    const anchor = { x: 8, y: 5 };
    const tilePx = 80;
    const draw = (actorScale: unknown, target: Vec2, project = testProject) => {
      const { cmd, main, glow } = makeCmd({ time: 0.5, tilePx, project });
      if (actorScale !== undefined) (cmd as any).actorScale = actorScale;
      drawDefenderFigure(cmd, 0, anchor, target, 0.8);
      expectClean(main, glow);
      return { main, glow: glow! };
    };
    const baseTarget = { x: 6, y: 5 }; // left, slightly down on screen (testProject)
    const base = draw(1, baseTarget);
    const baseScale = -tilePx * 0.95; // facing -1 (enemies approach from the left)
    expect(base.main.scaleCalls[0][0]).toBeCloseTo(baseScale, 9);
    expect(base.main.scaleCalls[0][1]).toBeCloseTo(baseScale, 9);
    expect(base.glow.scaleCalls[0][0]).toBeCloseTo(baseScale, 9);

    // 1.3x: transform scale, screen-space ellipses and effective flash radius all grow by 1.3.
    const big = draw(1.3, baseTarget);
    expect(big.main.scaleCalls[0][0] / base.main.scaleCalls[0][0]).toBeCloseTo(1.3, 9);
    expect(big.main.scaleCalls[0][1] / base.main.scaleCalls[0][1]).toBeCloseTo(1.3, 9);
    expect(big.glow.scaleCalls[0][0] / base.glow.scaleCalls[0][0]).toBeCloseTo(1.3, 9);
    const ell = (p: Probe) => p.calls.filter((c) => c.name === 'ellipse').map((c) => c.args.slice(2, 4) as number[]);
    const baseEll = ell(base.main);
    const bigEll = ell(big.main);
    expect(baseEll.length).toBe(6); // shadow + 3 ground halo + 2 body heat halo
    expect(bigEll.length).toBe(baseEll.length);
    for (let i = 0; i < baseEll.length; i++) {
      expect(bigEll[i][0] / baseEll[i][0]).toBeCloseTo(1.3, 9);
      expect(bigEll[i][1] / baseEll[i][1]).toBeCloseTo(1.3, 9);
    }
    const maxArc = (p: Probe) => Math.max(...p.calls.filter((c) => c.name === 'arc').map((c) => c.args[2] as number));
    // Effective on-screen muzzle flash radius = local arc radius × transform scale.
    const effFlash = (p: Probe) => maxArc(p) * Math.abs(p.scaleCalls[0][0]);
    expect(effFlash(big.main) / effFlash(base.main)).toBeCloseTo(1.3, 9);
    expect(effFlash(big.glow) / effFlash(base.glow)).toBeCloseTo(1.3, 9);
    expect(maxArc(big.main)).toBeCloseTo(maxArc(base.main), 12); // local geometry is in body units

    // Shoulder height used for aim elevation scales with actorScale: a 1.3x actor aiming
    // at a target raised on screen by (shoulderScaled - shoulderUnscaled) gets the same
    // barrel elevation as the 1.0x actor aiming at the original target, so all local
    // (post-transform) body draw calls must match.
    const shoulderUnscaled = tilePx * 0.95 * 0.72;
    const shoulderScaled = tilePx * 1.3 * 0.95 * 0.72;
    const bs = testProject(anchor.x, anchor.y, 0);
    const projAdjust = (x: number, y: number, z = 0) => ({
      x: bs.x + (x - anchor.x) * 64,
      y: bs.y + (y - anchor.y) * 100 - (Number.isFinite(z) ? (z as number) : 0),
    });
    // Same screen dx (-128) and dy (-shoulderUnscaled) as the unscaled draw at baseTarget.
    const targetForScaled = { x: 6, y: 5 - (shoulderScaled - shoulderUnscaled) / 100 };
    const bigAim = draw(1.3, targetForScaled, projAdjust);
    const localBody = (p: Probe) => {
      const idx = p.calls.findIndex((c) => c.name === 'scale');
      expect(idx).toBeGreaterThan(0);
      return p.calls.slice(idx + 2); // skip scale() + the stanceY translate()
    };
    const expectCallsClose = (a: RecordedCall[], b: RecordedCall[]) => {
      expect(a.length).toBe(b.length);
      for (let i = 0; i < a.length; i++) {
        expect(a[i].name).toBe(b[i].name);
        expect(a[i].args.length).toBe(b[i].args.length);
        for (let k = 0; k < a[i].args.length; k++) {
          const va = a[i].args[k];
          const vb = b[i].args[k];
          if (typeof va === 'number' && typeof vb === 'number') expect(va).toBeCloseTo(vb, 6);
          else expect(va).toEqual(vb);
        }
      }
    };
    expectCallsClose(localBody(base.main), localBody(bigAim.main));
    expectCallsClose(localBody(base.glow), localBody(bigAim.glow));
    // Sanity: with the unscaled target the 1.3x aim elevation differs → local draws differ.
    const bigWrong = draw(1.3, baseTarget);
    const la = localBody(base.main);
    const lb = localBody(bigWrong.main);
    expect(lb.length).toBe(la.length);
    let differs = false;
    for (let i = 0; i < la.length && !differs; i++) {
      for (let k = 0; k < la[i].args.length; k++) {
        const va = la[i].args[k];
        const vb = lb[i].args[k];
        if (typeof va === 'number' && typeof vb === 'number' && Math.abs(va - vb) > 1e-3) {
          differs = true;
          break;
        }
      }
    }
    expect(differs).toBe(true);

    // NaN / 0 / negative / ±Infinity / missing fall back to 1 (identical output).
    for (const bad of [NaN, 0, -2, -Infinity, Infinity, undefined]) {
      const r = draw(bad, baseTarget);
      expect(r.main.scaleCalls[0][0]).toBeCloseTo(base.main.scaleCalls[0][0], 12);
      expect(r.main.calls.length).toBe(base.main.calls.length);
      expect(r.glow.calls.length).toBe(base.glow.calls.length);
      expect(r.main.colors).toEqual(base.main.colors);
      expect(r.glow.colors).toEqual(base.glow.colors);
    }

    // Positive extremes clamp to 0.25..4; fractional values stay continuous.
    const tiny = draw(0.001, baseTarget);
    expect(tiny.main.scaleCalls[0][0] / base.main.scaleCalls[0][0]).toBeCloseTo(0.25, 9);
    expect(tiny.glow.scaleCalls[0][0] / base.glow.scaleCalls[0][0]).toBeCloseTo(0.25, 9);
    const huge = draw(99, baseTarget);
    expect(huge.main.scaleCalls[0][0] / base.main.scaleCalls[0][0]).toBeCloseTo(4, 9);
    expect(huge.main.badNumbers).toEqual([]);
    const mid = draw(1.15, baseTarget);
    expect(mid.main.scaleCalls[0][0] / base.main.scaleCalls[0][0]).toBeCloseTo(1.15, 9);
  });

  it('keeps every defender + helper paint warm-neutral: no crimson/rose/red/pink and no cool whites', () => {
    // --- validator self-checks ---
    for (const red of ['#e23a52', '#ff4d66', '#ff88aa', 'rgb(220,40,60)', 'rgba(255,0,0,0.5)', '#c2185b']) {
      const rgb = parseColor(red);
      expect(rgb).not.toBeNull();
      expect(isRedFamily(rgb![0], rgb![1], rgb![2])).toBe(true);
      expect(isWarmNeutral(rgb![0], rgb![1], rgb![2])).toBe(false);
    }
    for (const ok of [
      '#e0dcd5',
      '#ece9e2',
      '#f6f3ec',
      '#fffdf6',
      '#c2beb7',
      '#a5a29c',
      '#9f9c96',
      '#6f6d68',
      '#55534f',
      '#8a8781',
      'rgba(244,240,230,0.5)',
      'rgba(255,253,246,0.9)',
      'rgba(0,0,0,0.5)',
    ]) {
      const rgb = parseColor(ok)!;
      expect(rgb).not.toBeNull();
      expect(isWarmNeutral(rgb[0], rgb[1], rgb[2])).toBe(true);
      expect(isRedFamily(rgb[0], rgb[1], rgb[2])).toBe(false);
    }
    expect(isCoolTinted(230, 240, 255)).toBe(true);
    expect(isWarmNeutral(230, 240, 255)).toBe(false);
    expect(isCoolTinted(255, 255, 255)).toBe(false);
    expect(isRedFamily(240, 238, 232)).toBe(false);

    // --- sweep all 15 slot × facing × flash combos; every paint color on both layers ---
    const seen = new Set<string>();
    let paintCount = 0;
    for (let slot = 0; slot < 5; slot++) {
      for (const dir of [-1, 1] as const) {
        for (const flash of [0, 0.6, 1]) {
          const anchor = DEFENDER_ANCHORS[slot];
          const { cmd, main, glow } = makeCmd({ time: 0.7 + slot * 0.31, tilePx: 64 });
          drawDefenderFigure(cmd, slot, anchor, { x: anchor.x + dir * 2.2, y: anchor.y + 0.3 }, flash);
          expectClean(main, glow);
          for (const c of [...colorReport(main), ...colorReport(glow!)]) {
            paintCount++;
            seen.add(c);
            const rgb = parseColor(c);
            expect(rgb).not.toBeNull();
            const r = rgb![0];
            const g = rgb![1];
            const b = rgb![2];
            expect(isRedFamily(r, g, b)).toBe(false);
            expect(isCoolTinted(r, g, b)).toBe(false);
            expect(isWarmNeutral(r, g, b)).toBe(true);
          }
        }
      }
    }
    expect(paintCount).toBeGreaterThan(15 * 20);

    // Warm-gray palette anchors actually appear; legacy / cool colors are gone.
    for (const required of [
      '#e0dcd5', // main body (raised above infected-like gray, below rim)
      '#ece9e2', // lit body planes / pale cores
      '#f6f3ec', // rim strokes/fills
      '#fffdf6', // tiny glints
      '#c2beb7', // secondary warm gray (headgear, gear, stock)
      '#a5a29c', // dim gear / support-hand glove
      '#9f9c96', // far limbs
      '#6f6d68', // vest
      '#55534f', // dark gear
      '#8a8781', // detail / scuffs
    ]) {
      expect(seen.has(required)).toBe(true);
    }
    for (const banned of [
      '#ffffff',
      '#cfccc5', // prior pass body (too dim against raised infected)
      '#d6d3cc',
      '#eeece5',
      '#f0eee8',
      '#e2dfd8',
      '#c9c6bf',
      '#b4b1ab',
      '#a8a5a0',
      '#96938d',
      '#e6e6e6',
      '#9a9a9a',
      '#b6b6b6',
      '#d4d4d4',
      '#666666',
      '#7c7c7c',
      '#737373',
    ]) {
      expect(seen.has(banned)).toBe(false);
    }
    const allColors = [...seen];
    expect(allColors.some((c) => c.startsWith('rgba(255,255,255'))).toBe(false);
    expect(allColors.some((c) => c.startsWith('rgba(244,240,230'))).toBe(true);
    expect(allColors.some((c) => c.startsWith('rgba(255,253,246'))).toBe(true);
    expect(allColors.some((c) => c.startsWith('rgba(240,238,232'))).toBe(false);

    // Opaque main-layer colors are limited to the raised warm-gray defender palette.
    const allowedHex = new Set([
      '#e0dcd5',
      '#ece9e2',
      '#f6f3ec',
      '#fffdf6',
      '#c2beb7',
      '#a5a29c',
      '#9f9c96',
      '#6f6d68',
      '#55534f',
      '#8a8781',
    ]);
    const maxChannel = (hex: string) => Math.max(...parseColor(hex)!.slice(0, 3));
    for (const c of seen) {
      if (!c.startsWith('#')) continue;
      expect(allowedHex.has(c)).toBe(true);
      // Everything except the tiny pure-white glint stays at or below rim brightness (#f6f3ec, 246).
      if (c !== '#fffdf6') expect(maxChannel(c)).toBeLessThanOrEqual(246);
    }
    // Explicit palette bands for gear / far / secondary / body / lit / rim / glint.
    expect(maxChannel('#6f6d68')).toBe(111);
    expect(maxChannel('#9f9c96')).toBe(159);
    expect(maxChannel('#a5a29c')).toBe(165);
    expect(maxChannel('#c2beb7')).toBe(194);
    expect(maxChannel('#e0dcd5')).toBe(224);
    expect(maxChannel('#ece9e2')).toBe(236);
    expect(maxChannel('#f6f3ec')).toBe(246);
    // Luma ordering: gear < far < dim gear < secondary < main body < lit planes < rim < glint.
    expect(lumaOf('#6f6d68')).toBeLessThan(lumaOf('#8a8781'));
    expect(lumaOf('#8a8781')).toBeLessThan(lumaOf('#9f9c96'));
    expect(lumaOf('#9f9c96')).toBeLessThan(lumaOf('#a5a29c'));
    expect(lumaOf('#a5a29c')).toBeLessThan(lumaOf('#c2beb7'));
    expect(lumaOf('#c2beb7')).toBeLessThan(lumaOf('#e0dcd5'));
    expect(lumaOf('#e0dcd5')).toBeLessThan(lumaOf('#ece9e2'));
    expect(lumaOf('#ece9e2')).toBeLessThan(lumaOf('#f6f3ec'));
    expect(lumaOf('#f6f3ec')).toBeLessThan(lumaOf('#fffdf6'));
    // Main body luma sits between raised infected-like body grays (~190) and pure white (~253).
    const bodyLuma = lumaOf('#e0dcd5');
    const litLuma = lumaOf('#ece9e2');
    expect(bodyLuma).toBeGreaterThan(205);
    expect(bodyLuma).toBeLessThan(240);
    expect(bodyLuma).toBeGreaterThan(lumaOf('#c0beb7') + 15); // brighter than raised infected torso lower bound
    expect(bodyLuma).toBeGreaterThan(lumaOf('#c6c4bd') + 15); // brighter than raised infected torso upper bound
    expect(bodyLuma).toBeLessThan(lumaOf('#ffffff') - 20);
    expect(litLuma).toBeGreaterThan(bodyLuma + 8);
    expect(litLuma).toBeLessThan(lumaOf('#ffffff') - 10);
    expect(lumaOf('#f6f3ec')).toBeLessThan(lumaOf('#ffffff') - 5); // rim stays below pure white
    expect(lumaOf('#fffdf6')).toBeGreaterThan(250); // pure-white family reserved for tiny glints/flash
    // Body main fill must stay darker than the lit planes and the rim tone (no broad near-white body).
    expect(maxChannel('#e0dcd5')).toBeLessThan(maxChannel('#ece9e2'));
    expect(maxChannel('#ece9e2')).toBeLessThan(maxChannel('#f6f3ec'));
    expect(maxChannel('#f6f3ec')).toBeLessThan(maxChannel('#fffdf6'));
    // Pure white hex only appears as the tiny glint colour; rgba(255,253,246) only from flash.
    for (const c of allColors) {
      if (c.startsWith('rgba(255,253,246,')) {
        const rgb = parseColor(c)!;
        expect(rgb).toEqual([255, 253, 246]);
      }
    }

    // Helper primitives emit only warm whites too.
    const hp = probe(createFakeCanvasPair().raw);
    drawGroundHalo(hp.ctx, 0, 0, 10, 5, 1);
    fillDisc(hp.ctx, 0, 0, 5);
    strokeCapsule(hp.ctx, 0, 0, 5, 5, 2);
    drawThermalCore(hp.ctx, 0, 0, 5, 1, 0, 0);
    drawMuzzleFlash(hp.ctx, 0, 0, 0, 5, 1);
    for (const c of hp.colors) {
      const rgb = parseColor(c);
      expect(rgb).not.toBeNull();
      expect(isWarmNeutral(rgb![0], rgb![1], rgb![2])).toBe(true);
    }
  });

  it('keeps main bodies in the warm-gray band with pure-white limited to tiny glints and flash hotspots', () => {
    for (let slot = 0; slot < 5; slot++) {
      const anchor = DEFENDER_ANCHORS[slot];
      const target = { x: anchor.x - 2.2, y: anchor.y + 0.5 };
      for (const flash of [0, 0.6, 1]) {
        const { cmd, main, glow } = makeCmd({ time: 0.9 + slot * 0.23 });
        drawDefenderFigure(cmd, slot, anchor, target, flash);
        expectClean(main, glow);

        // Glow layer never uses opaque pure white — only warm white (244,240,230).
        expect(glow!.colors.every((c) => c.startsWith('rgba(244,240,230,'))).toBe(true);

        // Opaque pure-white hex is reserved for exactly 2 tiny glints: chest lamp + headgear top.
        const glints = main.hotFills.filter((f) => f.style === '#fffdf6');
        expect(glints.length).toBe(2);
        for (const g of glints) {
          expect(g.radii.length).toBe(1);
          expect(g.radii[0]).toBeGreaterThan(0);
          expect(g.radii[0]).toBeLessThanOrEqual(0.02); // 0.018*build chest lamp, 0.013–0.015 headgear dot
        }
        // #fffdf6 is never used as a stroke paint.
        expect(main.hotStrokes.filter((s) => s.style === '#fffdf6').length).toBe(0);

        // Rim tone #f6f3ec is limited to small top/side accents (fills ≤ 0.04, strokes ≤ 0.06 wide).
        const rimFills = main.hotFills.filter((f) => f.style === '#f6f3ec');
        expect(rimFills.length).toBeGreaterThan(0);
        expect(rimFills.length).toBeLessThanOrEqual(8);
        for (const f of rimFills) {
          expect(f.radii.length).toBeGreaterThan(0);
          for (const r of f.radii) expect(r).toBeLessThanOrEqual(0.04);
        }
        const rimStrokes = main.hotStrokes.filter((s) => s.style === '#f6f3ec');
        expect(rimStrokes.length).toBeGreaterThan(0);
        expect(rimStrokes.length).toBeLessThanOrEqual(7);
        for (const s of rimStrokes) {
          expect(s.width).toBeGreaterThan(0);
          expect(s.width).toBeLessThanOrEqual(0.06);
        }

        // Muzzle flash adds at most one hot fill (centre) + one thin inner-star stroke.
        const flashFills = main.hotFills.filter((f) => f.style.startsWith('rgba(255,253,246,'));
        const flashStrokes = main.hotStrokes.filter((s) => s.style.startsWith('rgba(255,253,246,'));
        if (flash > 0) {
          expect(flashFills.length).toBe(1);
          expect(flashFills[0].radii.length).toBe(1);
          expect(flashFills[0].radii[0]).toBeCloseTo((0.085 + 0.105 * flash) * 0.42, 9);
          expect(flashFills[0].radii[0]).toBeLessThanOrEqual(0.081);
          expect(flashStrokes.length).toBe(1);
          expect(flashStrokes[0].width).toBeCloseTo((0.085 + 0.105 * flash) * 0.2, 9);
          expect(flashStrokes[0].width).toBeLessThanOrEqual(0.0385);
        } else {
          expect(flashFills.length).toBe(0);
          expect(flashStrokes.length).toBe(0);
        }

        // Warm-gray body paints dominate; pure-white paint ops stay tiny in count.
        const bodyMain = main.colors.filter((c) => c === '#e0dcd5').length;
        const bodyLit = main.colors.filter((c) => c === '#ece9e2').length;
        const whitePaints = main.colors.filter(
          (c) => c === '#fffdf6' || c.startsWith('rgba(255,253,246,'),
        ).length;
        expect(bodyMain).toBeGreaterThanOrEqual(14);
        expect(bodyLit).toBeGreaterThanOrEqual(12);
        expect(whitePaints).toBeLessThanOrEqual(4); // 2 glints (+ flash fill + star stroke when firing)
        expect(bodyMain + bodyLit).toBeGreaterThan(whitePaints * 6);

        // Brightness separation: dominant painted body masses are warm gray brighter than
        // raised infected (~#c0beb7–#c6c4bd) yet clearly below the rim/glint/white end.
        const bodyLuma = lumaOf('#e0dcd5');
        const litLuma = lumaOf('#ece9e2');
        expect(bodyLuma).toBeGreaterThan(lumaOf('#c6c4bd') + 15);
        expect(bodyLuma).toBeGreaterThan(205);
        expect(bodyLuma).toBeLessThan(240);
        expect(litLuma).toBeGreaterThan(bodyLuma + 8);
        expect(litLuma).toBeLessThan(245);
        // Most opaque fills/strokes in the main layer are body/lit warm grays, not near-white.
        const mainHexPaints = main.colors.filter((c) => c.startsWith('#'));
        expect((bodyMain + bodyLit) / mainHexPaints.length).toBeGreaterThan(0.3);
        // No large pure-white fill: the only pure-white fills are the two tiny glints (+ flash centre).
        const nearWhiteFills = main.hotFills.filter((f) => f.style === '#fffdf6' || f.style.startsWith('rgba(255,253,246,'));
        for (const f of nearWhiteFills) {
          for (const r of f.radii) expect(r).toBeLessThanOrEqual(0.081);
        }
      }
    }
  });

  it('renders layered organic figures: body heat halo, feathered edges, batched mottle dabs and warm glow', () => {
    const anchor = DEFENDER_ANCHORS[0];
    const { cmd, main, glow } = makeCmd({ time: 0.7 });
    drawDefenderFigure(cmd, 3, anchor, { x: anchor.x - 2.2, y: anchor.y + 0.5 }, 0.7);
    expectClean(main, glow);

    // 1) Screen-space layers before the figure transform: shadow + 3 ground halo + 2 body heat halos.
    const ellipses = main.calls.filter((c) => c.name === 'ellipse');
    expect(ellipses.length).toBe(6);
    const firstScaleIdx = main.calls.findIndex((c) => c.name === 'scale');
    expect(firstScaleIdx).toBeGreaterThan(0);
    expect(main.calls[0].name).toBe('save');
    // Body heat halo sits behind the figure (between ground halo and the transform).
    const haloColorCalls = main.colors.filter((c) => c.startsWith('rgba(244,240,230,'));
    const faintHalo = haloColorCalls.filter((c) => parseFloat(c.split(',')[3]) <= 0.12);
    expect(haloColorCalls.length).toBeGreaterThanOrEqual(4);
    expect(faintHalo.length).toBeGreaterThanOrEqual(5);
    // Softened halo stack: body-heat layers sit at 0.03/0.042 base (was 0.05/0.065) and
    // outer ground-halo ring at 0.036*intensity (was 0.06*intensity) — no heavy outer rings.
    const bodyHalo = (c: string) => c.startsWith('rgba(244,240,230,0.03') || c.startsWith('rgba(244,240,230,0.04');
    expect(main.colors.filter(bodyHalo).length).toBeGreaterThanOrEqual(2);
    const veryFaint = haloColorCalls.filter((c) => parseFloat(c.split(',')[3]) <= 0.04);
    expect(veryFaint.length).toBeGreaterThanOrEqual(3);
    // Body-heat ellipses stay inside the former footprint (reduced outer radii).
    const bodyOuter = ellipses[4].args;
    const groundOuter = ellipses[1].args;
    const figureH = 64 * 0.95;
    expect(Number(bodyOuter[2])).toBeLessThan(figureH * 0.4); // was 0.42
    expect(Number(bodyOuter[3])).toBeLessThan(figureH * 0.52); // was 0.54
    expect(Number(groundOuter[2])).toBeCloseTo(64 * 0.38 * 0.92, 6); // was 64 * 0.38
    expect(Number(groundOuter[3])).toBeCloseTo(64 * 0.155 * 0.92, 6);
    // Glow layer keeps a warm, broad contact skirt with softened alphas.
    expect(glow!.colors).toContain('rgba(244,240,230,0.16)'); // was 0.2
    expect(glow!.colors.some((c) => c.startsWith('rgba(244,240,230,0.05'))).toBe(true); // body bloom ~0.055 (was 0.075)

    // 2) Mottled grain: many batched paths (multiple dabs in one fill) on torso, vest, limbs, headgear.
    let batches = 0;
    let bigBatches = 0;
    let batchArcs = 0;
    for (let i = 0; i < main.calls.length; i++) {
      if (main.calls[i].name !== 'beginPath') continue;
      let arcs = 0;
      let j = i + 1;
      for (; j < main.calls.length; j++) {
        const n = main.calls[j].name;
        if (n === 'arc') arcs++;
        else if (n === 'fill' || n === 'stroke' || n === 'beginPath') break;
      }
      if (arcs >= 2 && main.calls[j] && main.calls[j].name === 'fill') {
        batches++;
        batchArcs += arcs;
        if (arcs >= 3) bigBatches++;
      }
    }
    expect(batches).toBeGreaterThanOrEqual(12); // torso ×3, vest ×2, limbs, headgear
    expect(bigBatches).toBeGreaterThanOrEqual(8);
    expect(batchArcs).toBeGreaterThanOrEqual(48);
    const dabColors = main.colors.filter(
      (c) =>
        c.startsWith('rgba(63,59,53,') ||
        c.startsWith('rgba(246,243,236,') ||
        c.startsWith('rgba(236,233,226,'),
    );
    expect(dabColors.length).toBeGreaterThanOrEqual(12);
    // Pure-white-family (255,253,246) paint appears only from the muzzle flash star/centre.
    const hotFlashColors = main.colors.filter((c) => c.startsWith('rgba(255,253,246,'));
    expect(hotFlashColors.length).toBe(2); // inner star stroke (0.665) + centre fill (0.7)
    expect(hotFlashColors).toContain('rgba(255,253,246,0.665)');
    expect(hotFlashColors).toContain('rgba(255,253,246,0.7)');
    expect(main.colors.some((c) => c.startsWith('rgba(240,238,232,'))).toBe(false);
    // Only the two tiny glints use the opaque #fffdf6 hex (non-firing areas).
    expect(main.colors.filter((c) => c === '#fffdf6').length).toBe(2);

    // 3) Layered limbs & torso: feather under-stroke + body + pale core + soft inner shading.
    expect(main.raw.stats.strokes).toBeGreaterThanOrEqual(55);
    expect(main.colors).toContain('rgba(196,190,178,0.30)'); // organic feather edge
    expect(main.colors).toContain('rgba(168,164,156,0.24)'); // dim feather edge
    expect(main.colors).toContain('rgba(124,119,109,0.24)'); // soft inner torso shade
    expect(main.colors).toContain('rgba(74,70,63,0.26)');
    expect(main.colors).toContain('rgba(48,46,42,0.42)'); // vest inner shade
    // Body tones layer warm-gray → lit planes → rim → tiny glint: body < lit < rim < glint.
    expect(main.colors).toContain('#e0dcd5');
    expect(main.colors).toContain('#ece9e2');
    expect(main.colors).toContain('#f6f3ec');
    expect(main.colors).toContain('#fffdf6');
    for (const prior of ['#cfccc5', '#d6d3cc', '#eeece5', '#f0eee8', '#e2dfd8']) {
      expect(main.colors).not.toContain(prior);
    }

    // 4) Glow layer: warm-white only, layered core strokes + bloom + flash discs, alpha ≤ 0.75.
    expect(glow!.colors.length).toBeGreaterThanOrEqual(6);
    for (const c of glow!.colors) {
      expect(c.startsWith('rgba(244,240,230,')).toBe(true);
      const a = parseFloat(c.split(',')[3]);
      expect(a).toBeGreaterThan(0);
      expect(a).toBeLessThanOrEqual(0.75);
    }
    expect(glow!.colors).toContain('rgba(244,240,230,0.62)'); // torso alpha (+6% for raised body, was 0.58)
    expect(glow!.colors).toContain('rgba(244,240,230,0.75)'); // head hotspot (was 0.72)
    expect(glow!.colors).toContain('rgba(244,240,230,0.16)'); // ground pool unchanged
    expect(glow!.colors.some((c) => c.startsWith('rgba(244,240,230,0.05'))).toBe(true); // body bloom 0.055 unchanged
    // Glow body/torso raised only slightly (+6%): 0.46 far / 0.59 near / 0.62 torso / 0.75 head.
    for (const raised of ['0.46', '0.59', '0.62', '0.75', '0.3', '0.34', '0.28']) {
      expect(glow!.colors).toContain(`rgba(244,240,230,${raised})`);
    }
    // No legacy bright alphas re-inflated; flash discs stay soft (0.18*flash, 0.5+0.32*flash).
    for (const old of ['0.84', '0.72', '0.68', '0.58', '0.56', '0.44', '0.22']) {
      expect(glow!.colors).not.toContain(`rgba(244,240,230,${old})`);
    }
    expect(glow!.colors).toContain('rgba(244,240,230,0.126)'); // 0.18 * 0.7 flash outer halo
    expect(glow!.colors).toContain('rgba(244,240,230,0.724)'); // 0.5 + 0.32 * 0.7 flash core
    expect(new Set(glow!.colors).size).toBeGreaterThanOrEqual(6); // multiple alpha layers, not one flat tone
    expect(glow!.raw.stats.fills).toBeGreaterThanOrEqual(6);
    expect(glow!.raw.stats.strokes).toBeGreaterThanOrEqual(12);

    // 5) Still no gradients / filters / drawImage / Path2D / NaN.
    expect(main.forbidden).toEqual([]);
    expect(glow!.forbidden).toEqual([]);
    expect(main.badNumbers).toEqual([]);
    expect(glow!.badNumbers).toEqual([]);
    expect(main.scaleCalls.length).toBe(1);
  });
});

/* ------------------------------------------------------------------ */
/* characterDraw helpers                                               */
/* ------------------------------------------------------------------ */

describe('characterDraw helpers', () => {
  it('exposes the warm-neutral THERMAL palette, clamp/lerp math and save/restore-free ground + limb primitives', () => {
    expect(THERMAL.shadow).toBe('rgba(0,0,0,0.5)');
    expect(THERMAL.halo).toBe('rgba(244,240,230,0.14)');
    expect(THERMAL.dim).toBe('#a8a5a0');
    expect(THERMAL.body).toBe('#e2dfd8');
    expect(THERMAL.hot).toBe('#fffdf6');
    expect(THERMAL.blood).toBe('#6a5f57');
    expect(THERMAL.bone).toBe('#d8cfc4');
    for (const v of Object.values(THERMAL)) {
      expect(typeof v).toBe('string');
      const rgb = parseColor(v);
      expect(rgb).not.toBeNull();
      expect(isWarmNeutral(rgb![0], rgb![1], rgb![2])).toBe(true);
      expect(isRedFamily(rgb![0], rgb![1], rgb![2])).toBe(false);
    }

    expect(clamp(5, 0, 3)).toBe(3);
    expect(clamp(-1, 0, 3)).toBe(0);
    expect(clamp(2, 0, 3)).toBe(2);
    expect(clamp(NaN, 1, 4)).toBe(1);
    expect(clamp01(-0.2)).toBe(0);
    expect(clamp01(0.4)).toBe(0.4);
    expect(clamp01(2)).toBe(1);
    expect(clamp01(NaN)).toBe(0);
    expect(lerp(10, 20, 0.25)).toBe(12.5);
    expect(lerp(-2, 2, NaN)).toBe(-2);
    expect(lerp(0, 10, 1.5)).toBe(15);

    // --- drawGroundShadow (0.50 base opacity, warm black shadow) ---
    {
      const pair = createFakeCanvasPair();
      const p = probe(pair.raw);
      drawGroundShadow(p.ctx, 100, 200, 30, 12, 0.5);
      expect(p.raw.stats.fills).toBe(1);
      expect(p.raw.stats.strokes).toBe(0);
      expect(p.raw.stats.save).toBe(0);
      expect(p.raw.stats.restore).toBe(0);
      expect(String(p.raw.fillStyle)).toBe('rgba(0,0,0,0.25)');
      const ell = p.calls.filter((c) => c.name === 'ellipse');
      expect(ell.length).toBe(1);
      expect(ell[0].args.slice(0, 4)).toEqual([100, 200, 30, 12]);

      drawGroundShadow(p.ctx, 10, 20, 30, 12);
      expect(String(p.raw.fillStyle)).toBe('rgba(0,0,0,0.5)');
      const fillsBefore = p.raw.stats.fills;
      drawGroundShadow(p.ctx, NaN, 20, 30, 12);
      drawGroundShadow(p.ctx, 10, 20, 0, 12);
      drawGroundShadow(p.ctx, 10, 20, 30, 12, 0);
      drawGroundShadow(p.ctx, 10, 20, 30, 12, NaN);
      expect(p.raw.stats.fills).toBe(fillsBefore);
      expect(p.badNumbers).toEqual([]);
      expect(p.forbidden).toEqual([]);
    }

    // --- drawGroundHalo (three warm-white concentric ellipses, softened low-alpha steps) ---
    {
      const alphaOf = (s: unknown) => parseFloat(String(s).split(',')[3]);
      const pair = createFakeCanvasPair();
      const p = probe(pair.raw);
      drawGroundHalo(p.ctx, 50, 60, 40, 16, 0.5);
      const ell = p.calls.filter((c) => c.name === 'ellipse').map((c) => c.args);
      expect(ell.length).toBe(3);
      expect(ell[0][0]).toBe(50);
      expect(ell[0][1]).toBe(60);
      // Outer / mid rings were tightened slightly (0.92 and 0.68 of the footprint).
      expect(ell[0][2]).toBeCloseTo(40 * 0.92, 6);
      expect(ell[0][3]).toBeCloseTo(16 * 0.92, 6);
      expect(ell[1][2]).toBeCloseTo(40 * 0.68, 6);
      expect(ell[1][3]).toBeCloseTo(16 * 0.68, 6);
      expect(ell[2][2]).toBeCloseTo(40 * 0.44, 6);
      expect(ell[2][3]).toBeCloseTo(16 * 0.44, 6);
      expect(p.raw.stats.fills).toBe(3);
      expect(p.raw.stats.save).toBe(0);
      expect(p.colors.every((c) => c.startsWith('rgba(244,240,230,'))).toBe(true);
      // Softened ramp at intensity 0.5: 0.018 → 0.034 → 0.053 (was 0.03 → 0.055 → 0.075).
      expect(p.colors).toEqual(['rgba(244,240,230,0.018)', 'rgba(244,240,230,0.034)', 'rgba(244,240,230,0.053)']);
      expect(String(p.raw.fillStyle)).toBe('rgba(244,240,230,0.053)');
      // Low-contrast outer rings: outer/mid reduced ~40%, gentle adjacent steps.
      expect(alphaOf(p.colors[0])).toBe(0.018); // 0.036 * 0.5
      expect(alphaOf(p.colors[1])).toBe(0.034); // 0.068 * 0.5
      expect(alphaOf(p.colors[2])).toBe(0.053); // 0.105 * 0.5 = 0.0525 rounded to 3 decimals
      expect(0.053).toBeCloseTo(0.105 * 0.5, 2);
      expect(alphaOf(p.colors[0]) / alphaOf(p.colors[2])).toBeLessThan(0.36); // was 0.4
      expect(alphaOf(p.colors[1]) - alphaOf(p.colors[0])).toBeLessThan(0.02); // gentle outer step
      expect(alphaOf(p.colors[2]) - alphaOf(p.colors[1])).toBeLessThan(0.025);

      // Intensity 1 caps the inner layer at 0.105 (was 0.15) and keeps custom colour path.
      drawGroundHalo(p.ctx, 0, 0, 10, 5, 1, '#ff8040');
      expect(p.raw.fillStyle).toBe('rgba(255,128,64,0.105)');
      drawGroundHalo(p.ctx, 0, 0, 10, 5, 1, 'rgb(10, 20, 30)');
      expect(p.raw.fillStyle).toBe('rgba(10,20,30,0.105)');
      drawGroundHalo(p.ctx, 0, 0, 10, 5, 1, 'not-a-color');
      expect(p.raw.fillStyle).toBe('rgba(244,240,230,0.105)');
      const fillsBefore = p.raw.stats.fills;
      drawGroundHalo(p.ctx, 0, 0, 10, 5, 0);
      drawGroundHalo(p.ctx, 0, 0, 10, 5, NaN);
      drawGroundHalo(p.ctx, NaN, 0, 10, 5, 1);
      expect(p.raw.stats.fills).toBe(fillsBefore);
      expect(p.badNumbers).toEqual([]);
      expect(p.forbidden).toEqual([]);
    }

    // --- strokeCapsule ---
    {
      const pair = createFakeCanvasPair();
      const p = probe(pair.raw);
      strokeCapsule(p.ctx, 1, 2, 3, 4, 5);
      expect(p.raw.stats.strokes).toBe(1);
      expect(p.raw.stats.fills).toBe(0);
      expect(p.raw.stats.save).toBe(0);
      expect(p.raw.lineCap).toBe('round');
      expect(p.raw.lineWidth).toBe(5);
      expect(p.raw.strokeStyle).toBe(THERMAL.body);
      expect(p.calls.map((c) => c.name)).toEqual(['beginPath', 'moveTo', 'lineTo', 'stroke']);
      expect(p.calls[1].args).toEqual([1, 2]);
      expect(p.calls[2].args).toEqual([3, 4]);

      strokeCapsule(p.ctx, 1, 2, 3, 4, 2, '#123456');
      expect(p.raw.strokeStyle).toBe('#123456');
      expect(p.raw.lineWidth).toBe(2);

      // Zero-length capsule degrades to a filled disc.
      strokeCapsule(p.ctx, 7, 7, 7, 7, 4, '#abcdef');
      expect(p.raw.stats.fills).toBe(1);
      expect(p.raw.fillStyle).toBe('#abcdef');

      const callsBefore = p.raw.stats.calls;
      strokeCapsule(p.ctx, NaN, 0, 1, 1, 4);
      strokeCapsule(p.ctx, 0, 0, 1, 1, 0);
      strokeCapsule(p.ctx, 0, 0, 1, 1, NaN);
      expect(p.raw.stats.calls).toBe(callsBefore);
      expect(p.badNumbers).toEqual([]);
      expect(p.forbidden).toEqual([]);
    }

    // --- fillDisc ---
    {
      const pair = createFakeCanvasPair();
      const p = probe(pair.raw);
      fillDisc(p.ctx, 10, 20, 7);
      expect(p.raw.stats.fills).toBe(1);
      expect(p.raw.stats.save).toBe(0);
      expect(p.raw.fillStyle).toBe(THERMAL.body);
      const arc = p.calls.find((c) => c.name === 'arc');
      expect(arc).toBeDefined();
      expect(arc!.args.slice(0, 3)).toEqual([10, 20, 7]);
      expect(arc!.args[3]).toBe(0);
      expect(arc!.args[4]).toBeCloseTo(Math.PI * 2, 6);

      fillDisc(p.ctx, 10, 20, 7, '#abcdef');
      expect(p.raw.fillStyle).toBe('#abcdef');

      const fillsBefore = p.raw.stats.fills;
      fillDisc(p.ctx, NaN, 20, 7);
      fillDisc(p.ctx, 10, 20, -1);
      fillDisc(p.ctx, 10, 20, 0);
      fillDisc(p.ctx, 10, Infinity, 7);
      expect(p.raw.stats.fills).toBe(fillsBefore);
      expect(p.badNumbers).toEqual([]);
      expect(p.forbidden).toEqual([]);
    }
  });

  it('drawThermalCore and drawMuzzleFlash are gradient-free, warm-white, finite and scaled by intensity/alpha', () => {
    const alphaOf = (s: unknown) => parseFloat(String(s).split(',')[3]);
    // --- drawThermalCore: four warm concentric discs ---
    const pair = createFakeCanvasPair();
    const p = probe(pair.raw);
    drawThermalCore(p.ctx, 30, 40, 10, 1, 0, 0);
    expect(p.raw.stats.fills).toBe(4);
    expect(p.raw.stats.strokes).toBe(0);
    expect(p.raw.stats.save).toBe(0);
    expect(p.raw.stats.restore).toBe(0);
    const arcs = p.calls.filter((c) => c.name === 'arc').map((c) => c.args);
    expect(arcs.length).toBe(4);
    // Four concentric discs with descending radii.
    for (let i = 0; i < 3; i++) {
      expect(arcs[i][2] as number).toBeGreaterThan(arcs[i + 1][2] as number);
      expect(arcs[i][2]).toBeCloseTo((arcs[0][2] as number) * [1, 1.42 / 2.15, 0.94 / 2.15, 0.56 / 2.15][i], 6);
    }
    for (const a of arcs) {
      expect(a[0]).toBe(30);
      expect(a[1]).toBe(40);
      expect(a[3]).toBe(0);
      expect(a[4]).toBeCloseTo(Math.PI * 2, 6);
    }
    // All four layers are warm white / hot warm white — never cool pure white.
    expect(p.colors.length).toBe(4);
    expect(p.colors[0]).toMatch(/^rgba\(244,240,230,/);
    expect(p.colors[1]).toMatch(/^rgba\(244,240,230,/);
    expect(p.colors[2]).toMatch(/^rgba\(255,253,246,/);
    expect(p.colors[3]).toMatch(/^rgba\(255,253,246,/);
    expect(alphaOf(p.raw.fillStyle)).toBeCloseTo(1, 3);
    expect(p.colors.some((c) => c.startsWith('rgba(255,255,255'))).toBe(false);

    // Pulse moves radii with time and with seed.
    const p2 = probe(createFakeCanvasPair().raw);
    drawThermalCore(p2.ctx, 30, 40, 10, 1, 0.46, 0);
    const outer2 = p2.calls.filter((c) => c.name === 'arc')[0].args[2] as number;
    expect(Math.abs(outer2 - (arcs[0][2] as number))).toBeGreaterThan(0.05);
    const p3 = probe(createFakeCanvasPair().raw);
    drawThermalCore(p3.ctx, 30, 40, 10, 1, 0.46, 1.3);
    expect(p3.calls.filter((c) => c.name === 'arc')[0].args[2]).not.toBeCloseTo(outer2, 4);

    // Intensity scaling + skipped / NaN-tolerant calls.
    const p4 = probe(createFakeCanvasPair().raw);
    drawThermalCore(p4.ctx, 0, 0, 10, 0.5, 0, 0);
    expect(alphaOf(p4.raw.fillStyle)).toBeCloseTo(0.68 + 0.32 * 0.5, 3);
    expect(alphaOf(p4.colors[0])).toBeCloseTo(0.045, 3);
    const fillsBefore = p.raw.stats.fills;
    drawThermalCore(p.ctx, 30, 40, 10, 0, 0, 0);
    drawThermalCore(p.ctx, NaN, 40, 10, 1, 0, 0);
    drawThermalCore(p.ctx, 30, 40, 0, 1, 0, 0);
    drawThermalCore(p.ctx, 30, 40, 10, 1, 0, 0);
    drawThermalCore(p.ctx, 30, 40, 10, 1, NaN, NaN);
    expect(p.raw.stats.fills).toBe(fillsBefore + 8); // two surviving draws × 4 discs
    expect(p.badNumbers).toEqual([]);
    expect(p.forbidden).toEqual([]);
    expect(p2.forbidden).toEqual([]);

    // --- drawMuzzleFlash ---
    const fp = createFakeCanvasPair();
    const f = probe(fp.raw);
    drawMuzzleFlash(f.ctx, 100, 120, 0, 10, 1);
    expect(fp.raw.stats.strokes).toBe(2);
    expect(fp.raw.stats.fills).toBe(1);
    expect(fp.raw.stats.save).toBe(0);
    expect(fp.raw.lineCap).toBe('round');
    expect(fp.raw.lineWidth).toBeCloseTo(2, 6); // inner star width = size * 0.2
    expect(f.forbidden).toEqual([]);
    expect(f.badNumbers).toEqual([]);
    const starCalls = f.calls.filter((c) => c.name === 'stroke');
    expect(starCalls.length).toBe(2);
    // Warm-white star layers + hot warm centre; no cool pure white anywhere.
    expect(f.colors.length).toBe(3);
    expect(f.colors[0]).toMatch(/^rgba\(244,240,230,/);
    expect(f.colors[1]).toMatch(/^rgba\(255,253,246,/);
    expect(f.colors[2]).toMatch(/^rgba\(255,253,246,/);
    expect(f.colors.some((c) => c.startsWith('rgba(255,255,255'))).toBe(false);

    // alpha <= 0 / non-finite coords / zero size draw nothing.
    const callsBefore = fp.raw.stats.calls;
    drawMuzzleFlash(f.ctx, 100, 120, 0, 10, 0);
    drawMuzzleFlash(f.ctx, 100, 120, 0, 10, -1);
    drawMuzzleFlash(f.ctx, 100, 120, 0, 10, NaN);
    drawMuzzleFlash(f.ctx, NaN, 120, 0, 10, 1);
    drawMuzzleFlash(f.ctx, 100, 120, 0, 0, 1);
    drawMuzzleFlash(f.ctx, 100, 120, NaN, 10, 1); // NaN angle falls back to 0 → still draws
    expect(fp.raw.stats.strokes).toBe(2 + 2);
    expect(f.badNumbers).toEqual([]);
    expect(fp.raw.stats.calls).toBeGreaterThan(callsBefore);

    // Size/alpha scaling and direction in the caller's transform space.
    const fq = createFakeCanvasPair();
    const fqProbe = probe(fq.raw);
    drawMuzzleFlash(fqProbe.ctx, 50, 50, Math.PI / 2, 20, 0.5);
    expect(fq.raw.lineWidth).toBeCloseTo(4, 6); // 20 * 0.2
    const centerArc = fqProbe.calls.find((c) => c.name === 'arc')!;
    expect(centerArc.args[2]).toBeCloseTo(20 * 0.42, 9);
    expect(alphaOf(fq.raw.fillStyle)).toBeCloseTo(0.5, 3);
    const move = fqProbe.calls.find((c) => c.name === 'moveTo')!.args;
    const line = fqProbe.calls.find((c) => c.name === 'lineTo')!.args;
    // Forward spike follows +angle: atan2-style (cos, sin) in the current space.
    expect(move[0] as number).toBeCloseTo(50, 6);
    expect(line[0] as number).toBeCloseTo(50, 6);
    expect(line[1] as number).toBeGreaterThan(move[1] as number);
    expect(fqProbe.badNumbers).toEqual([]);
    expect(fqProbe.forbidden).toEqual([]);
  });

  it('warmWhite formats warm translucent whites and drawMottle batches deterministic dabs', () => {
    // --- warmWhite ---
    expect(warmWhite(1)).toBe('rgba(244,240,230,1)');
    expect(warmWhite(0.5)).toBe('rgba(244,240,230,0.5)');
    expect(warmWhite(0.12345)).toBe('rgba(244,240,230,0.123)');
    expect(warmWhite(-2)).toBe('rgba(244,240,230,0)');
    expect(warmWhite(5)).toBe('rgba(244,240,230,1)');
    expect(warmWhite(NaN)).toBe('rgba(244,240,230,0)');
    expect(warmWhite(Infinity)).toBe('rgba(244,240,230,0)');
    for (const a of [0, 0.2, 0.5, 1]) {
      const rgb = parseColor(warmWhite(a));
      expect(rgb).toEqual([244, 240, 230]);
    }

    // --- drawMottle ---
    const pair = createFakeCanvasPair();
    const p = probe(pair.raw);
    drawMottle(p.ctx, 10, 20, 30, 12, 3.7, 9, 1.5, 'rgba(63,59,53,0.22)', 0.4);
    expect(p.raw.stats.fills).toBe(1);
    expect(p.raw.stats.strokes).toBe(0);
    expect(p.raw.stats.save).toBe(0);
    expect(p.raw.stats.restore).toBe(0);
    const arcCalls = p.calls.filter((c) => c.name === 'arc');
    expect(arcCalls.length).toBe(9); // all dabs batched into one path + one fill
    expect(p.calls.filter((c) => c.name === 'beginPath').length).toBe(1);
    expect(p.calls.filter((c) => c.name === 'moveTo').length).toBe(9);
    for (const a of arcCalls) {
      const [px, py, r] = a.args as number[];
      expect(Number.isFinite(px) && Number.isFinite(py) && Number.isFinite(r)).toBe(true);
      expect(r).toBeGreaterThanOrEqual(1.5 * 0.55 - 1e-9);
      expect(r).toBeLessThanOrEqual(1.5 * 1.25 + 1e-9);
      // Inside the rotated ellipse: distance from centre is bounded.
      expect(Math.hypot(px - 10, py - 20)).toBeLessThanOrEqual(Math.hypot(30, 12) * (1.25 / 1.5) + 1.6);
    }
    expect(p.badNumbers).toEqual([]);
    expect(p.forbidden).toEqual([]);
    expect(p.colors).toEqual(['rgba(63,59,53,0.22)']);

    // Deterministic for the same seed, different for a different seed.
    const q1 = probe(createFakeCanvasPair().raw);
    const q2 = probe(createFakeCanvasPair().raw);
    const q3 = probe(createFakeCanvasPair().raw);
    drawMottle(q1.ctx, 10, 20, 30, 12, 3.7, 9, 1.5, '#e2dfd8', 0.4);
    drawMottle(q2.ctx, 10, 20, 30, 12, 3.7, 9, 1.5, '#e2dfd8', 0.4);
    drawMottle(q3.ctx, 10, 20, 30, 12, 3.8, 9, 1.5, '#e2dfd8', 0.4);
    expect(q1.calls.map((c) => c.args)).toEqual(q2.calls.map((c) => c.args));
    expect(q3.calls.map((c) => c.args)).not.toEqual(q1.calls.map((c) => c.args));

    // Count clamping (0 / negative / NaN → nothing; huge → capped at 64), finite guards.
    const r = probe(createFakeCanvasPair().raw);
    drawMottle(r.ctx, 0, 0, 10, 10, 1, 0, 1, '#fffdf6');
    drawMottle(r.ctx, 0, 0, 10, 10, 1, -5, 1, '#fffdf6');
    drawMottle(r.ctx, 0, 0, 10, 10, 1, NaN, 1, '#fffdf6');
    drawMottle(r.ctx, NaN, 0, 10, 10, 1, 5, 1, '#fffdf6');
    drawMottle(r.ctx, 0, 0, 0, 10, 1, 5, 1, '#fffdf6');
    drawMottle(r.ctx, 0, 0, 10, 10, 1, 5, 0, '#fffdf6');
    drawMottle(r.ctx, 0, 0, 10, 10, 1, 5, 1, '');
    expect(r.raw.stats.fills).toBe(0);
    expect(r.raw.stats.calls).toBe(0);
    drawMottle(r.ctx, 0, 0, 10, 10, NaN, 999, 1, '#fffdf6', NaN);
    expect(r.calls.filter((c) => c.name === 'arc').length).toBe(64);
    expect(r.raw.stats.fills).toBe(1);
    expect(r.badNumbers).toEqual([]);
    expect(r.forbidden).toEqual([]);
  });
});
