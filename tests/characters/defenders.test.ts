import { describe, expect, it } from 'vitest';
import { DEFENDER_ANCHORS } from '../../src/game/config';
import type { Vec2 } from '../../src/game/types';
import {
  THERMAL,
  clamp,
  clamp01,
  drawGroundHalo,
  drawGroundShadow,
  drawMuzzleFlash,
  drawThermalCore,
  fillDisc,
  lerp,
  strokeCapsule,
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
        return value.apply(target, args);
      };
    },
    set(target, prop, value) {
      const name = String(prop);
      if (FORBIDDEN_PROPS.has(name)) forbidden.push(`set ${name}=${String(value)}`);
      return Reflect.set(target, prop, value, target);
    },
  });
  return { ctx: proxy as unknown as CanvasRenderingContext2D, raw, calls, badNumbers, forbidden, scaleCalls };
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
/* characterDraw helpers                                               */
/* ------------------------------------------------------------------ */

describe('characterDraw helpers', () => {
  it('exposes THERMAL, clamp/lerp math and save/restore-free ground + limb primitives', () => {
    expect(THERMAL.shadow).toBe('rgba(0,0,0,0.42)');
    expect(THERMAL.halo).toBe('rgba(255,255,255,0.14)');
    expect(THERMAL.dim).toBe('#9a9a9a');
    expect(THERMAL.body).toBe('#e6e6e6');
    expect(THERMAL.hot).toBe('#ffffff');
    expect(THERMAL.blood).toBe('#5a2a26');
    expect(THERMAL.bone).toBe('#d8c8c0');
    for (const v of Object.values(THERMAL)) expect(typeof v).toBe('string');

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

    // --- drawGroundShadow ---
    {
      const pair = createFakeCanvasPair();
      const p = probe(pair.raw);
      drawGroundShadow(p.ctx, 100, 200, 30, 12, 0.5);
      expect(p.raw.stats.fills).toBe(1);
      expect(p.raw.stats.strokes).toBe(0);
      expect(p.raw.stats.save).toBe(0);
      expect(p.raw.stats.restore).toBe(0);
      expect(String(p.raw.fillStyle).startsWith('rgba(0,0,0,')).toBe(true);
      expect(parseFloat(String(p.raw.fillStyle).split(',')[3])).toBeCloseTo(0.21, 3);
      const ell = p.calls.filter((c) => c.name === 'ellipse');
      expect(ell.length).toBe(1);
      expect(ell[0].args.slice(0, 4)).toEqual([100, 200, 30, 12]);

      drawGroundShadow(p.ctx, 10, 20, 30, 12);
      expect(parseFloat(String(p.raw.fillStyle).split(',')[3])).toBeCloseTo(0.42, 3);
      const fillsBefore = p.raw.stats.fills;
      drawGroundShadow(p.ctx, NaN, 20, 30, 12);
      drawGroundShadow(p.ctx, 10, 20, 0, 12);
      drawGroundShadow(p.ctx, 10, 20, 30, 12, 0);
      drawGroundShadow(p.ctx, 10, 20, 30, 12, NaN);
      expect(p.raw.stats.fills).toBe(fillsBefore);
      expect(p.badNumbers).toEqual([]);
      expect(p.forbidden).toEqual([]);
    }

    // --- drawGroundHalo ---
    {
      const pair = createFakeCanvasPair();
      const p = probe(pair.raw);
      drawGroundHalo(p.ctx, 50, 60, 40, 16, 0.5);
      const ell = p.calls.filter((c) => c.name === 'ellipse').map((c) => c.args);
      expect(ell.length).toBe(2);
      expect(ell[0].slice(0, 4)).toEqual([50, 60, 40, 16]);
      expect(ell[1][2]).toBeCloseTo(40 * 0.62, 6);
      expect(ell[1][3]).toBeCloseTo(16 * 0.62, 6);
      expect(p.raw.stats.fills).toBe(2);
      expect(p.raw.stats.save).toBe(0);
      expect(String(p.raw.fillStyle).startsWith('rgba(255,255,255,')).toBe(true);
      expect(parseFloat(String(p.raw.fillStyle).split(',')[3])).toBeCloseTo(0.17 * 0.5, 3);

      drawGroundHalo(p.ctx, 0, 0, 10, 5, 1, '#ff8040');
      expect(p.raw.fillStyle).toBe('rgba(255,128,64,0.17)');
      drawGroundHalo(p.ctx, 0, 0, 10, 5, 1, 'rgb(10, 20, 30)');
      expect(p.raw.fillStyle).toBe('rgba(10,20,30,0.17)');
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

      fillDisc(p.ctx, 10, 20, 7, '#ff0000');
      expect(p.raw.fillStyle).toBe('#ff0000');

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

  it('drawThermalCore and drawMuzzleFlash are gradient-free, finite and scaled by intensity/alpha', () => {
    // --- drawThermalCore ---
    const pair = createFakeCanvasPair();
    const p = probe(pair.raw);
    drawThermalCore(p.ctx, 30, 40, 10, 1, 0, 0);
    expect(p.raw.stats.fills).toBe(3);
    expect(p.raw.stats.strokes).toBe(0);
    expect(p.raw.stats.save).toBe(0);
    expect(p.raw.stats.restore).toBe(0);
    const arcs = p.calls.filter((c) => c.name === 'arc').map((c) => c.args);
    expect(arcs.length).toBe(3);
    // Three concentric discs with descending radii.
    expect(arcs[0][2] as number).toBeGreaterThan(arcs[1][2] as number);
    expect(arcs[1][2] as number).toBeGreaterThan(arcs[2][2] as number);
    for (const a of arcs) {
      expect(a[0]).toBe(30);
      expect(a[1]).toBe(40);
      expect(a[3]).toBe(0);
      expect(a[4]).toBeCloseTo(Math.PI * 2, 6);
    }
    const alphaOf = (s: unknown) => parseFloat(String(s).split(',')[3]);
    expect(alphaOf(p.raw.fillStyle)).toBeCloseTo(1, 3); // white-hot centre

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
    expect(alphaOf(p4.raw.fillStyle)).toBeCloseTo(0.62 + 0.38 * 0.5, 3);
    const fillsBefore = p.raw.stats.fills;
    drawThermalCore(p.ctx, 30, 40, 10, 0, 0, 0);
    drawThermalCore(p.ctx, NaN, 40, 10, 1, 0, 0);
    drawThermalCore(p.ctx, 30, 40, 0, 1, 0, 0);
    drawThermalCore(p.ctx, 30, 40, 10, 1, 0, 0);
    drawThermalCore(p.ctx, 30, 40, 10, 1, NaN, NaN);
    expect(p.raw.stats.fills).toBe(fillsBefore + 6); // two surviving draws (finite and NaN-time fallback)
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
});
