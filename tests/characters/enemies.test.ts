/**
 * Tests for src/render/characterEnemies.ts — fused fleshy hunched infected
 * renderer ("thermal pod feed" concept, second art pass).
 *
 * Uses FakeCanvasContext (tests/characters/fakeCanvas.ts) plus a local tracking
 * Proxy that records paint calls (style/alpha/lineWidth/path shape/bbox) to assert:
 *  - ONE fused torso silhouette, wrapped tapered limbs, no ball joints / round knobs
 *  - small forward-hunched head, maw gash (no skull/eye sockets/teeth), stubby nubs
 *  - mid-gray body palette, white only for tiny hotspots, fine low-contrast stipple
 *  - partial broken crimson arcs + 3 bleeding patches (~42% of ids), zero when unmarked
 *  - thin white-only glow layer, balanced save/restore, finite args, no banned APIs
 *  - actorScale, determinism, reducedMotion, robust NaN handling, tight stress budget
 */
import { describe, it, expect } from 'vitest';
import {
  FakeCanvasContext,
  createFakeCanvasPair,
  testProject,
  type FakeCanvasPair,
} from './fakeCanvas';
import { RigAnimator, decideRigPlan } from '../../src/render/rig';
import { drawEnemyFigure } from '../../src/render/characterEnemies';
import type { Enemy, EnemyType, EnemyVariant, LimbSet } from '../../src/game/types';
import type { CharacterDrawContext, EnemyVisualState } from '../../src/render/characterTypes';
import type { RigPlan } from '../../src/render/rigTypes';

/* ------------------------------------------------------------------ */
/* Test helpers                                                        */
/* ------------------------------------------------------------------ */

interface PaintRec {
  kind: 'fill' | 'stroke';
  style: string;
  alpha: number;
  lineWidth: number;
  ops: number;
  moves: number;
  lines: number;
  curves: number;
  arcs: number;
  span: number;
  /** Bounding box centre in local body units. */
  bx: number;
  by: number;
  /** Largest arc / ellipse radius used in the path. */
  maxArc: number;
  /** Longest single straight segment (lineTo) in the path. */
  maxLine: number;
}

interface CallRec {
  name: string;
  args: unknown[];
}

interface TrackedCanvas {
  ctx: CanvasRenderingContext2D;
  raw: FakeCanvasContext;
  bad: string[];
  styles: string[];
  methodNames: string[];
  props: Array<[string, unknown]>;
  sig: { value: number };
  paints: PaintRec[];
  calls: CallRec[];
  /** arc/ellipse calls that occurred while a current point existed without a preceding moveTo. */
  pathViolations: string[];
}

const BANNED_METHODS = new Set([
  'createLinearGradient',
  'createRadialGradient',
  'createPattern',
  'drawImage',
  'fillText',
  'strokeText',
]);

/* Palette constants mirrored from characterEnemies.ts for assertions. */
const C_UNDER = 'rgba(10,10,9,0.72)';
const C_HEAT_BLEED = '#f0e7d8';
const C_BODY = '#c9c7c0';
const C_BODY_HI = '#cfcdc6';
const C_BODY_TOP = '#eae7df';
const C_BODY_DOT = '#efede6';
const C_BACK = '#55534f';
const C_SHADE = '#8b8983';
const C_SHADE2 = '#6f6d68';
const C_LIMB = C_BODY_HI; // near limbs now use the light head/limb tone
const C_GAP = 'rgba(8,8,7,0.9)';
const C_SHADOW_SOFT = 'rgba(12,12,11,0.5)';
const C_CREASE = 'rgba(10,10,9,0.75)';
const C_STIPPLE_DARK = 'rgba(30,28,25,0.58)';
const C_STIPPLE_LIGHT = 'rgba(242,239,231,0.46)';
const C_RED_DEEP = '#8e1f31';
const C_RED_POOL = '#7a1a29';
const C_RED_MID = '#b52b42';
const C_RED_BRIGHT = '#e23a52';
const C_RED_HOT = '#ff4d66';
const C_STUMP = '#6e2630';
const C_STUMP_DARK = '#42151b';
const CRIMSON_STYLES = new Set([C_RED_DEEP, C_RED_POOL, C_RED_MID, C_RED_BRIGHT, C_RED_HOT]);
const BODY_MASS_STYLES = new Set([
  C_BODY,
  C_BODY_HI,
  C_BODY_TOP,
  C_BODY_DOT,
  '#dbd9d2',
  '#d2d0c9',
  '#e2e0d9',
  '#d8d6cf',
  '#f4f2eb',
  '#c4c2bb',
  '#cfcdc6',
  '#ccc9c2',
  '#d7d5ce',
  '#e7e4dc',
  '#efede6',
  '#f2f0e9',
  C_BACK,
  '#63615d',
  '#76736f',
  C_SHADE,
  C_SHADE2,
  '#94928c',
  '#a5a39d',
]);

function mixString(sig: { value: number }, s: string): void {
  for (let i = 0; i < s.length; i++) {
    sig.value = (Math.imul(sig.value, 16777619) ^ s.charCodeAt(i)) >>> 0;
  }
  sig.value = (Math.imul(sig.value, 16777619) ^ 0x1f) >>> 0;
}

/** Fake canvas wrapped in a Proxy that records args/styles/paints/violations. */
function makeTrackedCanvas(): TrackedCanvas {
  const raw = new FakeCanvasContext();
  const bad: string[] = [];
  const styles: string[] = [];
  const methodNames: string[] = [];
  const props: Array<[string, unknown]> = [];
  const paints: PaintRec[] = [];
  const calls: CallRec[] = [];
  const pathViolations: string[] = [];
  const sig = { value: 2166136261 };
  // Minimal canvas path-state tracker: an ellipse/arc appended while a current point
  // exists without an intervening moveTo creates a filled connector wedge/sliver bug.
  let hasPoint = false;
  let movedTo = false;
  let ops = 0;
  let moves = 0;
  let lines = 0;
  let curves = 0;
  let arcs = 0;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let maxArc = 0;
  let maxLine = 0;
  let lastX = 0;
  let lastY = 0;
  const resetPath = (): void => {
    ops = 0;
    moves = 0;
    lines = 0;
    curves = 0;
    arcs = 0;
    minX = Infinity;
    maxX = -Infinity;
    minY = Infinity;
    maxY = -Infinity;
    maxArc = 0;
    maxLine = 0;
  };
  const expand = (x: unknown, y: unknown): void => {
    if (typeof x === 'number' && typeof y === 'number') {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  };
  const proxy = new Proxy(raw, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value === 'function') {
        return (...args: unknown[]) => {
          const name = String(prop);
          methodNames.push(name);
          calls.push({ name, args });
          if (BANNED_METHODS.has(name)) bad.push(`banned method ${name}`);
          mixString(sig, name);
          for (let i = 0; i < args.length; i++) {
            const a = args[i];
            if (typeof a === 'number') {
              if (!Number.isFinite(a)) bad.push(`${name} arg${i}=${String(a)}`);
              sig.value = (Math.imul(sig.value, 16777619) ^ Math.round(a * 1000)) >>> 0;
            } else if (typeof a === 'string') {
              if (a.includes('NaN') || a.includes('undefined') || a.includes('Infinity')) {
                bad.push(`${name} arg${i}=${a}`);
              }
              mixString(sig, a);
            }
          }
          if (name === 'beginPath') {
            resetPath();
            hasPoint = false;
            movedTo = false;
          } else if (name === 'moveTo') {
            expand(args[0], args[1]);
            ops++;
            moves++;
            hasPoint = true;
            movedTo = true;
            lastX = Number(args[0]);
            lastY = Number(args[1]);
          } else if (name === 'closePath') {
            // closePath leaves a current point at the subpath start (not a fresh moveTo)
            hasPoint = true;
            movedTo = false;
          } else if (name === 'lineTo') {
            const x = Number(args[0]);
            const y = Number(args[1]);
            expand(x, y);
            ops++;
            lines++;
            hasPoint = true;
            movedTo = false;
            const dl = Math.hypot(x - lastX, y - lastY);
            if (Number.isFinite(dl) && dl > maxLine) maxLine = dl;
            lastX = x;
            lastY = y;
          } else if (name === 'quadraticCurveTo') {
            expand(args[0], args[1]);
            expand(args[2], args[3]);
            ops++;
            curves++;
            hasPoint = true;
            movedTo = false;
            lastX = Number(args[2]);
            lastY = Number(args[3]);
          } else if (name === 'bezierCurveTo') {
            expand(args[0], args[1]);
            expand(args[2], args[3]);
            expand(args[4], args[5]);
            ops++;
            curves++;
            hasPoint = true;
            movedTo = false;
            lastX = Number(args[4]);
            lastY = Number(args[5]);
          } else if (name === 'arc') {
            if (hasPoint && !movedTo) {
              pathViolations.push(`arc@call${calls.length} appended without moveTo`);
            }
            const ax = Number(args[0]);
            const ay = Number(args[1]);
            const ar = Math.abs(Number(args[2]));
            expand(ax - ar, ay - ar);
            expand(ax + ar, ay + ar);
            ops++;
            arcs++;
            hasPoint = true;
            movedTo = false;
            if (ar > maxArc) maxArc = ar;
          } else if (name === 'ellipse') {
            if (hasPoint && !movedTo) {
              pathViolations.push(`ellipse@call${calls.length} appended without moveTo`);
            }
            const ax = Number(args[0]);
            const ay = Number(args[1]);
            const ar = Math.max(Math.abs(Number(args[2])), Math.abs(Number(args[3])));
            expand(ax - ar, ay - ar);
            expand(ax + ar, ay + ar);
            ops++;
            arcs++;
            hasPoint = true;
            movedTo = false;
            if (ar > maxArc) maxArc = ar;
          } else if (name === 'rect') {
            hasPoint = true;
            movedTo = false;
          } else if (name === 'fill' || name === 'stroke') {
            const style = name === 'fill' ? String(target.fillStyle) : String(target.strokeStyle);
            const valid = Number.isFinite(minX) && Number.isFinite(maxX);
            paints.push({
              kind: name,
              style,
              alpha: Number(target.globalAlpha),
              lineWidth: Number(target.lineWidth),
              ops,
              moves,
              lines,
              curves,
              arcs,
              span: valid ? Math.max(maxX - minX, maxY - minY) : 0,
              bx: valid ? (minX + maxX) * 0.5 : 0,
              by: valid ? (minY + maxY) * 0.5 : 0,
              maxArc,
              maxLine,
            });
          }
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return value;
    },
    set(target, prop, value) {
      const name = String(prop);
      props.push([name, value]);
      if (name === 'fillStyle' || name === 'strokeStyle') {
        if (typeof value === 'string') {
          styles.push(value);
          if (value.includes('NaN') || value.includes('undefined')) bad.push(`set ${name}=${value}`);
          mixString(sig, value);
        } else if (value && typeof value === 'object') {
          bad.push(`non-string ${name}`);
        }
      }
      if (typeof value === 'number') {
        if (!Number.isFinite(value)) bad.push(`set ${name}=${String(value)}`);
        sig.value = (Math.imul(sig.value, 16777619) ^ Math.round(value * 1000)) >>> 0;
      }
      if (name === 'filter' && value !== 'none') bad.push(`filter=${String(value)}`);
      if (name === 'shadowBlur' && Number(value) > 0) bad.push(`shadowBlur=${String(value)}`);
      if (name === 'shadowColor' && value !== 'rgba(0,0,0,0)') bad.push(`shadowColor=${String(value)}`);
      Reflect.set(target, prop, value, target);
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
  return { ctx: proxy, raw, bad, styles, methodNames, props, sig, paints, calls, pathViolations };
}

interface TrackedPair {
  main: TrackedCanvas;
  glow: TrackedCanvas;
  ctx: CanvasRenderingContext2D;
  glowCtx: CanvasRenderingContext2D;
}

function makeTrackedPair(): TrackedPair {
  const main = makeTrackedCanvas();
  const glow = makeTrackedCanvas();
  return { main, glow, ctx: main.ctx, glowCtx: glow.ctx };
}

interface CmdOpts {
  time?: number;
  dt?: number;
  tilePx?: number;
  reducedMotion?: boolean;
  actorScale?: number;
  project?: (x: number, y: number, z?: number) => { x: number; y: number };
}

function makeCmd(
  ctx: CanvasRenderingContext2D,
  glowCtx: CanvasRenderingContext2D | null,
  opts: CmdOpts = {},
): CharacterDrawContext {
  const cmd: CharacterDrawContext = {
    ctx,
    glowCtx,
    time: opts.time ?? 1.25,
    dt: opts.dt ?? 1 / 60,
    project: opts.project ?? testProject,
    tilePx: opts.tilePx ?? 64,
    reducedMotion: !!opts.reducedMotion,
  };
  if (opts.actorScale !== undefined) cmd.actorScale = opts.actorScale;
  return cmd;
}

function limbsOf(leftArm: boolean, rightArm: boolean, leftLeg: boolean, rightLeg: boolean): LimbSet {
  return { leftArm, rightArm, leftLeg, rightLeg };
}

function integrityOf(
  leftArm: number,
  rightArm: number,
  leftLeg: number,
  rightLeg: number,
): Enemy['limbIntegrity'] {
  return { leftArm, rightArm, leftLeg, rightLeg };
}

interface EnemyOpts {
  id?: number;
  type?: EnemyType;
  variant?: EnemyVariant;
  x?: number;
  y?: number;
  hp?: number;
  maxHp?: number;
  radius?: number;
  moveState?: Enemy['moveState'];
  attackBarricadeId?: number | null;
  stunTimer?: number;
  slowTimer?: number;
  hasteTimer?: number;
  enraged?: boolean;
  bossPhase?: 1 | 2 | 3;
  limbs?: LimbSet;
  limbIntegrity?: Enemy['limbIntegrity'];
  hitFlash?: number;
  burning?: boolean;
}

const TYPE_HP: Record<EnemyType, number> = {
  walker: 46,
  runner: 28,
  brute: 240,
  screamer: 75,
  colossus: 1300,
};

const TYPE_SPEED: Record<EnemyType, number> = {
  walker: 1.05,
  runner: 2.05,
  brute: 0.58,
  screamer: 0.95,
  colossus: 0.42,
};

const TYPE_RADIUS: Record<EnemyType, number> = {
  walker: 0.24,
  runner: 0.2,
  brute: 0.36,
  screamer: 0.24,
  colossus: 0.62,
};

function makeEnemy(opts: EnemyOpts = {}): Enemy {
  const type = opts.type ?? 'walker';
  return {
    id: opts.id ?? 1,
    type,
    variant: opts.variant ?? 'normal',
    x: opts.x ?? 3.5,
    y: opts.y ?? 4.5,
    hp: opts.hp ?? TYPE_HP[type],
    maxHp: opts.maxHp ?? TYPE_HP[type],
    speed: TYPE_SPEED[type],
    radius: opts.radius ?? TYPE_RADIUS[type],
    moveState: opts.moveState ?? 'moving',
    attackBarricadeId: opts.attackBarricadeId ?? null,
    attackTimer: 0.2,
    stunTimer: opts.stunTimer ?? 0,
    slowTimer: opts.slowTimer ?? 0,
    slowFactor: opts.slowTimer ? 0.3 : 0,
    hasteTimer: opts.hasteTimer ?? 0,
    hasteFactor: opts.hasteTimer ? 0.3 : 0,
    enraged: opts.enraged ?? false,
    bossPhase: opts.bossPhase ?? 1,
    limbs: opts.limbs ?? limbsOf(true, true, true, true),
    limbIntegrity: opts.limbIntegrity ?? integrityOf(1, 1, 1, 1),
    hitFlash: opts.hitFlash ?? 0,
    burning: opts.burning ?? false,
  };
}

interface VisOpts {
  time?: number;
  dt?: number;
  reducedMotion?: boolean;
  moving?: boolean;
  speedScale?: number;
  facing?: 1 | -1;
  screamTimer?: number;
  screamActive?: boolean;
  triggerScream?: number;
  triggerHit?: number;
  hitKick?: number;
  bossFlash?: number;
  roarTimer?: number;
  age?: number;
  speedNorm?: number;
  crowd?: number;
}

function makeVis(enemy: Enemy, opts: VisOpts = {}): EnemyVisualState {
  const animator = new RigAnimator(enemy.id, enemy.type, enemy.variant);
  const time = opts.time ?? 1.25;
  const dt = opts.dt ?? 1 / 60;
  const screamActive = !!opts.screamActive || (opts.screamTimer ?? 0) > 0;
  const plan: RigPlan = decideRigPlan(enemy, screamActive);
  if (opts.triggerScream !== undefined) animator.triggerScream(opts.triggerScream);
  if (opts.triggerHit !== undefined) animator.triggerHit(opts.triggerHit);
  animator.update({
    time,
    dt,
    plan,
    reducedMotion: !!opts.reducedMotion,
    moving: opts.moving ?? true,
    speedScale: opts.speedScale ?? 1,
    facing: opts.facing ?? 1,
    hitFlash: enemy.hitFlash,
  });
  return {
    id: enemy.id,
    type: enemy.type,
    variant: enemy.variant,
    animator,
    facing: opts.facing ?? 1,
    age: opts.age ?? 1.5,
    moveBlend: 1,
    screamTimer: opts.screamTimer ?? 0,
    roarTimer: opts.roarTimer ?? 0,
    bossFlash: opts.bossFlash ?? 0,
    stagger: 0,
    speedNorm: opts.speedNorm ?? 0.8,
    hitKick: opts.hitKick ?? 0,
    attackTarget: null,
    lastX: enemy.x,
    lastY: enemy.y,
    seenGen: 1,
    animTime: time,
    animInited: true,
    plan,
    crowd: opts.crowd ?? 0,
  };
}

interface DrawOpts extends CmdOpts {
  glow?: boolean;
  pair?: TrackedPair;
}

function drawTracked(enemy: Enemy, vis: EnemyVisualState, opts: DrawOpts = {}): TrackedPair {
  const pair = opts.pair ?? makeTrackedPair();
  const cmd = makeCmd(pair.ctx, opts.glow === false ? null : pair.glowCtx, opts);
  drawEnemyFigure(cmd, enemy, vis);
  return pair;
}

function expectClean(pair: TrackedPair): void {
  expect(pair.main.raw.balanced).toBe(true);
  expect(pair.glow.raw.balanced).toBe(true);
  expect(pair.main.raw.stats.save).toBe(pair.main.raw.stats.restore);
  expect(pair.glow.raw.stats.save).toBe(pair.glow.raw.stats.restore);
  expect([...pair.main.bad, ...pair.glow.bad]).toEqual([]);
  expect([...pair.main.pathViolations, ...pair.glow.pathViolations]).toEqual([]);
}

function expectGlowMonochrome(glow: TrackedCanvas): void {
  expect(glow.styles.length).toBeGreaterThan(0);
  for (const s of glow.styles) expect(s).toBe('#ffffff');
}

function paintsOf(canvas: TrackedCanvas, kind: 'fill' | 'stroke', style: string): PaintRec[] {
  return canvas.paints.filter((p) => p.kind === kind && p.style === style);
}

function hasCrimson(canvas: TrackedCanvas): boolean {
  return canvas.paints.some((p) => CRIMSON_STYLES.has(p.style));
}

/** Lightweight detector: does drawing this enemy mark it crimson? (main layer only) */
function probeMarked(enemy: Enemy, vis: EnemyVisualState, time = 1.25): boolean {
  let crimson = false;
  const main = new Proxy(new FakeCanvasContext(), {
    get(target, prop) {
      return Reflect.get(target, prop, target);
    },
    set(target, prop, value) {
      if (
        (prop === 'fillStyle' || prop === 'strokeStyle') &&
        typeof value === 'string' &&
        CRIMSON_STYLES.has(value)
      ) {
        crimson = true;
      }
      Reflect.set(target, prop, value, target);
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
  drawEnemyFigure(makeCmd(main, null, { time }), enemy, vis);
  return crimson;
}

/** Fast mark-only probe without running the animator update (neutral pose skeleton). */
function isMarkedId(id: number, type: EnemyType): boolean {
  const enemy = makeEnemy({ id, type });
  const animator = new RigAnimator(id, type, 'normal');
  const plan = decideRigPlan(enemy, false);
  const vis: EnemyVisualState = {
    id,
    type,
    variant: 'normal',
    animator,
    facing: 1,
    age: 1,
    moveBlend: 0,
    screamTimer: 0,
    roarTimer: 0,
    bossFlash: 0,
    stagger: 0,
    speedNorm: 0.8,
    hitKick: 0,
    attackTarget: null,
    lastX: enemy.x,
    lastY: enemy.y,
    seenGen: 1,
    animTime: 1,
    animInited: true,
    plan,
    crowd: 0,
  };
  return probeMarked(enemy, vis);
}

function findMarkedId(type: EnemyType, wantMarked: boolean): number {
  for (let id = 1; id <= 200; id++) {
    if (isMarkedId(id, type) === wantMarked) return id;
  }
  throw new Error(`no ${wantMarked ? 'marked' : 'unmarked'} ${type} id found`);
}

/* ------------------------------------------------------------------ */
/* Tests                                                               */
/* ------------------------------------------------------------------ */

describe('drawEnemyFigure', () => {
  it('draws all five infected types in both layers with finite args, balanced state and new palette', () => {
    const types: EnemyType[] = ['walker', 'runner', 'brute', 'screamer', 'colossus'];
    for (let i = 0; i < types.length; i++) {
      const enemy = makeEnemy({ id: 10 + i, type: types[i], x: 2 + i, y: 3 + i });
      const vis = makeVis(enemy);
      const pair = drawTracked(enemy, vis);
      expectClean(pair);
      expectGlowMonochrome(pair.glow);
      expect(pair.main.raw.stats.paths).toBeGreaterThan(15);
      expect(pair.main.raw.stats.paths).toBeLessThan(45);
      expect(pair.glow.raw.stats.paths).toBeGreaterThan(4);
      expect(pair.glow.raw.stats.paths).toBeLessThanOrEqual(22);
      expect(pair.main.raw.stats.fills).toBeGreaterThan(8);
      expect(pair.main.raw.stats.strokes + pair.main.raw.stats.fills).toBeGreaterThan(14);
      // light warm-gray body palette present; old dark / near-white / bright-knob palette gone
      expect(pair.main.styles).toContain(C_BODY);
      expect(pair.main.styles).toContain(C_BODY_HI);
      expect(pair.main.styles).toContain(C_BODY_TOP);
      expect(pair.main.styles).toContain(C_BODY_DOT);
      expect(pair.main.styles).toContain(C_BACK);
      expect(pair.main.styles).toContain(C_SHADE);
      expect(pair.main.styles).toContain(C_GAP);
      expect(pair.main.styles).toContain(C_CREASE);
      for (const old of [
        '#c2c0b9',
        '#c8c6bf',
        '#e8e5dd',
        '#625f5b',
        '#8e8c87',
        '#9c9b96',
        '#a8a7a2',
        '#c2c1bc',
        '#575652',
        '#6f6e6a',
        '#878681',
        '#d6d6d2',
        '#c4c2bc',
        '#f7f4ec',
        '#dfdfdf',
        '#b2b2b2',
        '#9a9a9a',
        'rgba(14,14,13,0.82)',
      ]) {
        expect(pair.main.styles).not.toContain(old);
        expect(pair.glow.styles).not.toContain(old);
      }
      // never draws shadow/dark into glow layer
      expect(
        pair.glow.props.some(
          ([k, v]) => (k === 'fillStyle' || k === 'strokeStyle') && String(v).startsWith('rgba(0,0,0'),
        ),
      ).toBe(false);
    }
  });

  it('gives each type a distinct silhouette (geometry signature differs)', () => {
    const types: EnemyType[] = ['walker', 'runner', 'brute', 'screamer', 'colossus'];
    const sigs = new Set<number>();
    for (let i = 0; i < types.length; i++) {
      const enemy = makeEnemy({ id: 50 + i, type: types[i] });
      const vis = makeVis(enemy, { time: 2.0 });
      const pair = drawTracked(enemy, vis);
      expectClean(pair);
      sigs.add(pair.main.sig.value);
    }
    expect(sigs.size).toBe(types.length);
  });

  it('handles all 16 limb combinations for walkers (missing limbs => crimson-maroon stumps only)', () => {
    for (let mask = 0; mask < 16; mask++) {
      const la = (mask & 1) !== 0;
      const ra = (mask & 2) !== 0;
      const ll = (mask & 4) !== 0;
      const rl = (mask & 8) !== 0;
      const limbs = limbsOf(la, ra, ll, rl);
      const enemy = makeEnemy({
        id: 100 + mask,
        type: 'walker',
        variant: mask === 15 ? 'normal' : 'maimed',
        limbs,
        limbIntegrity: integrityOf(la ? 1 : 0, ra ? 1 : 0, ll ? 1 : 0, rl ? 1 : 0),
      });
      const vis = makeVis(enemy);
      const pair = drawTracked(enemy, vis);
      expectClean(pair);
      expect(pair.main.raw.stats.paths).toBeGreaterThan(14);
      expect(pair.main.raw.stats.paths).toBeLessThan(45);
      expect(pair.glow.raw.stats.paths).toBeGreaterThan(3);
      const missing = (la ? 0 : 1) + (ra ? 0 : 1) + (ll ? 0 : 1) + (rl ? 0 : 1);
      expect(paintsOf(pair.main, 'stroke', C_STUMP).length, `stump caps mask ${mask}`).toBe(missing);
      expect(pair.main.styles.includes(C_STUMP)).toBe(missing > 0);
      expect(pair.glow.styles.includes(C_STUMP)).toBe(false);
      expect(pair.glow.styles.includes(C_RED_BRIGHT)).toBe(false);
      if (mask === 0) {
        expect(vis.animator.plan.crawling || vis.animator.plan.writhe).toBe(true);
      }
      if ((mask & 4) === 0 && (mask & 8) === 0) {
        expect(vis.animator.plan.legCount).toBe(0);
      }
    }
  });

  it('keeps crawling / writhe readable: no-limb torsos still draw mass, ember, halo and glow', () => {
    const writheEnemy = makeEnemy({
      id: 200,
      type: 'walker',
      variant: 'maimed',
      limbs: limbsOf(false, false, false, false),
      limbIntegrity: integrityOf(0, 0, 0, 0),
    });
    const writheVis = makeVis(writheEnemy);
    expect(writheVis.animator.plan.crawling).toBe(true);
    expect(writheVis.animator.plan.writhe).toBe(true);
    const wp = drawTracked(writheEnemy, writheVis);
    expectClean(wp);
    expectGlowMonochrome(wp.glow);
    expect(wp.main.raw.stats.fills).toBeGreaterThan(8);
    expect(wp.main.raw.stats.paths).toBeLessThan(45);
    expect(wp.main.raw.stats.paths).toBeGreaterThan(18);
    expect(wp.glow.raw.stats.fills).toBeGreaterThanOrEqual(4);
    // 4 stumps, extra crawler aura ring, no limbs / finger nubs / limb crease batches
    expect(paintsOf(wp.main, 'stroke', C_STUMP).length).toBe(4);
    expect(paintsOf(wp.main, 'fill', C_LIMB).some((p) => p.curves >= 12)).toBe(false);
    expect(paintsOf(wp.main, 'fill', C_SHADE).length).toBe(0);
    // brighter ember for crawlers (still small & white)
    const whiteFills = wp.main.paints.filter((p) => p.kind === 'fill' && p.style === '#ffffff');
    expect(whiteFills.length).toBe(1);
    expect(whiteFills[0].span).toBeGreaterThan(0.02);

    // runner with both legs gone crawls on arms; brute without arms still readable
    const crawlingRunner = makeEnemy({
      id: 201,
      type: 'runner',
      variant: 'maimed',
      limbs: limbsOf(true, true, false, false),
      limbIntegrity: integrityOf(1, 1, 0, 0),
    });
    const crVis = makeVis(crawlingRunner);
    expect(crVis.animator.plan.crawling).toBe(true);
    const cr = drawTracked(crawlingRunner, crVis);
    expectClean(cr);
    expectGlowMonochrome(cr.glow);
    expect(paintsOf(cr.main, 'stroke', C_STUMP).length).toBe(2);

    const armlessBrute = makeEnemy({
      id: 202,
      type: 'brute',
      variant: 'maimed',
      limbs: limbsOf(false, false, true, true),
      limbIntegrity: integrityOf(0, 0, 1, 1),
    });
    const ab = drawTracked(armlessBrute, makeVis(armlessBrute));
    expectClean(ab);
    expect(paintsOf(ab.main, 'stroke', C_STUMP).length).toBe(2);
  });

  it('handles partial limb loss, damaged limb integrity and maimed variants across types', () => {
    const cases: Array<{ type: EnemyType; limbs: LimbSet; integ: Enemy['limbIntegrity'] }> = [
      {
        type: 'walker',
        limbs: limbsOf(false, true, false, true),
        integ: integrityOf(0, 0.25, 0, 1),
      },
      {
        type: 'runner',
        limbs: limbsOf(true, false, true, false),
        integ: integrityOf(0.3, 0, 1, 0),
      },
      {
        type: 'brute',
        limbs: limbsOf(true, true, false, true),
        integ: integrityOf(0.2, 0.9, 0, 0.35),
      },
      {
        type: 'screamer',
        limbs: limbsOf(true, true, false, false),
        integ: integrityOf(1, 0.15, 0, 0),
      },
      {
        type: 'colossus',
        limbs: limbsOf(true, true, true, true),
        integ: integrityOf(1, 1, 1, 1),
      },
    ];
    for (let i = 0; i < cases.length; i++) {
      const c = cases[i];
      const enemy = makeEnemy({
        id: 300 + i,
        type: c.type,
        variant: c.type === 'colossus' ? 'normal' : 'maimed',
        limbs: c.limbs,
        limbIntegrity: c.integ,
      });
      const pair = drawTracked(enemy, makeVis(enemy));
      expectClean(pair);
      expect(pair.main.raw.stats.paths).toBeGreaterThan(14);
    }

    // damaged limbs: thinner tapered limb fills + ragged tear notches in the crease stroke
    const intact = makeEnemy({ id: 350, type: 'walker' });
    const damaged = makeEnemy({
      id: 350,
      type: 'walker',
      limbIntegrity: integrityOf(0.2, 0.3, 0.25, 0.4),
    });
    const pi = drawTracked(intact, makeVis(intact));
    const pd = drawTracked(damaged, makeVis(damaged));
    expectClean(pd);
    const creaseI = paintsOf(pi.main, 'stroke', C_CREASE)[0];
    const creaseD = paintsOf(pd.main, 'stroke', C_CREASE)[0];
    expect(creaseD.ops).toBeGreaterThan(creaseI.ops + 8);
    const limbI = paintsOf(pi.main, 'fill', C_LIMB).filter((p) => p.moves === 2 && p.curves === 12);
    const limbD = paintsOf(pd.main, 'fill', C_LIMB).filter((p) => p.moves === 2 && p.curves === 12);
    expect(limbI.length).toBe(1); // near legs + arm batched into one fill
    expect(limbD.length).toBe(1);
    expect(limbD[0].span).toBeLessThan(limbI[0].span);
  });

  it('renders colossus boss phases 1, 2 and 3 with escalating torn-cavity / core detail', () => {
    const p1Enemy = makeEnemy({ id: 400, type: 'colossus', bossPhase: 1 });
    const p2Enemy = makeEnemy({ id: 400, type: 'colossus', bossPhase: 2, hp: 650, enraged: true });
    const p3Enemy = makeEnemy({ id: 400, type: 'colossus', bossPhase: 3, hp: 260, enraged: true });
    const plan1 = decideRigPlan(p1Enemy, false);
    const plan2 = decideRigPlan(p2Enemy, false);
    const plan3 = decideRigPlan(p3Enemy, false);
    expect(plan1.exposedCore).toBe(false);
    expect(plan2.exposedCore).toBe(true);
    expect(plan3.exposedCore).toBe(true);
    expect(plan2.bossPhase).toBe(2);
    expect(plan3.bossPhase).toBe(3);

    const d1 = drawTracked(p1Enemy, makeVis(p1Enemy));
    const d2 = drawTracked(p2Enemy, makeVis(p2Enemy, { bossFlash: 0.8, roarTimer: 0.6 }));
    const d3 = drawTracked(p3Enemy, makeVis(p3Enemy, { bossFlash: 1, roarTimer: 1 }));
    expectClean(d1);
    expectClean(d2);
    expectClean(d3);
    expectGlowMonochrome(d2.glow);
    expectGlowMonochrome(d3.glow);
    expect(d2.main.raw.stats.paths).toBeGreaterThan(d1.main.raw.stats.paths);
    expect(d3.main.raw.stats.paths).toBeGreaterThanOrEqual(d2.main.raw.stats.paths);
    expect(d2.glow.raw.stats.paths).toBeGreaterThan(d1.glow.raw.stats.paths);

    const segments = (calls: CallRec[]): number =>
      calls.filter((c) => c.name === 'lineTo' || c.name === 'moveTo').length;
    const curvesOf = (calls: CallRec[]): number =>
      calls.filter((c) => c.name === 'quadraticCurveTo').length;
    expect(segments(d3.main.calls)).toBeGreaterThan(segments(d2.main.calls));
    expect(curvesOf(d3.main.calls)).toBeGreaterThanOrEqual(curvesOf(d2.main.calls));
    expect(segments(d3.glow.calls)).toBeGreaterThan(segments(d2.glow.calls));

    // phase-1 closed mass: sealed seams (no exposed core bloom); phase 2/3: torn dark cavity + hot core
    const white1 = paintsOf(d1.main, 'fill', '#ffffff');
    const white2 = paintsOf(d2.main, 'fill', '#ffffff').filter((p) => p.alpha >= 0.4);
    const white3 = paintsOf(d3.main, 'fill', '#ffffff').filter((p) => p.alpha >= 0.4);
    expect(white2.length).toBe(1); // ragged white-hot ember sliver (tiny, jagged)
    expect(white3.length).toBe(1);
    expect(white1.length).toBe(1);
    expect(white2[0].lines).toBeGreaterThanOrEqual(4); // jagged ember, not a smooth disc
    expect(white3[0].lines).toBeGreaterThanOrEqual(4);
    // every pure-white sliver stays tiny (< 0.12u span)
    expect(white1[0].span).toBeLessThan(0.12);
    expect(white2[0].span).toBeLessThan(0.12);
    expect(white3[0].span).toBeLessThan(0.12);
    expect(white3[0].span).toBeGreaterThanOrEqual(white2[0].span);
    const bloom2 = paintsOf(d2.main, 'fill', '#f2f0e9')[0];
    const bloom3 = paintsOf(d3.main, 'fill', '#f2f0e9')[0];
    expect(bloom2).toBeDefined();
    expect(bloom3).toBeDefined();
    expect(bloom2.alpha).toBeGreaterThanOrEqual(0.18);
    expect(bloom2.alpha).toBeLessThanOrEqual(0.32); // faint warm bloom (no white disc)
    expect(bloom3.alpha).toBeLessThanOrEqual(0.32);
    // glow layer: exposed core radius ~0.17/0.12 * torsoW, one smaller mid halo (no outer ring)
    const glowHot2 = d2.glow.paints.find((p) => p.kind === 'fill' && p.style === '#ffffff' && p.alpha >= 0.8);
    const glowHot3 = d3.glow.paints.find((p) => p.kind === 'fill' && p.style === '#ffffff' && p.alpha >= 0.8);
    expect(glowHot2).toBeDefined();
    expect(glowHot3).toBeDefined();
    expect(glowHot2!.maxArc).toBeLessThanOrEqual(0.62 * 0.12 + 1e-6);
    expect(glowHot3!.maxArc).toBeLessThanOrEqual(0.62 * 0.17 + 1e-6);
    expect(glowHot3!.maxArc).toBeGreaterThan(glowHot2!.maxArc);
    const haloOf = (d: TrackedPair, coreR: number): PaintRec[] =>
      d.glow.paints.filter(
        (p) =>
          p.kind === 'fill' &&
          p.style === '#ffffff' &&
          p.alpha < 0.8 &&
          p.maxArc >= coreR * 1.4 - 1e-6 &&
          p.maxArc <= coreR * 1.7 + 1e-6,
      );
    const glowDim2 = haloOf(d2, glowHot2!.maxArc);
    const glowDim3 = haloOf(d3, glowHot3!.maxArc);
    expect(glowDim2.length).toBe(1); // mid halo only (outer halo fill removed for budget)
    expect(glowDim3.length).toBe(1);
    for (const p of [...glowDim2, ...glowDim3]) {
      expect(p.alpha).toBeGreaterThanOrEqual(0.18);
      expect(p.alpha).toBeLessThanOrEqual(0.21);
      expect(p.maxArc).toBeCloseTo((p === glowDim2[0] ? glowHot2! : glowHot3!).maxArc * 1.5, 4);
    }
    // phase 3: larger torn cavity + extra fangs / fissures
    const gap3 = paintsOf(d3.main, 'fill', C_GAP)[0];
    const gap2 = paintsOf(d2.main, 'fill', C_GAP)[0];
    const gap1 = paintsOf(d1.main, 'fill', C_GAP)[0];
    // (phase-1 gap bbox also includes the 2 ragged notch wedges, so compare against P2/P3 cavity)
    expect(gap3.span).toBeGreaterThan(gap2.span);
    expect(gap3.span).toBeGreaterThan(gap1.span);
    expect(gap1.moves).toBe(4); // chest gash + maw + 2 ragged notch wedges
    expect(gap2.moves).toBe(6); // torn cavity + 2 slivers + maw + 2 notches
    expect(gap3.moves).toBe(7); // phase 3: 3 fissure slivers + 2 notches
    // phase 3 torn cavity is more jagged than phase 2 (more fissure slivers)
    expect(gap3.lines).toBeGreaterThan(gap2.lines);
    expect(gap3.lines).toBeGreaterThan(gap1.lines);
    // dark torn cavity stays dominant around the smaller ember
    expect(gap3.span).toBeGreaterThan(white3[0].span * 1.5);
  });

  it('supports enraged and maimed variants', () => {
    const normal = makeEnemy({ id: 500, type: 'walker', hp: 46 });
    const enraged = makeEnemy({ id: 500, type: 'walker', hp: 10, enraged: true });
    const maimed = makeEnemy({
      id: 502,
      type: 'walker',
      variant: 'maimed',
      limbs: limbsOf(true, false, true, false),
      limbIntegrity: integrityOf(1, 0, 1, 0),
    });
    expect(decideRigPlan(normal, false).enraged).toBe(false);
    expect(decideRigPlan(enraged, false).enraged).toBe(true);
    const pn = drawTracked(normal, makeVis(normal));
    const pe = drawTracked(enraged, makeVis(enraged));
    const pm = drawTracked(maimed, makeVis(maimed));
    expectClean(pn);
    expectClean(pe);
    expectClean(pm);
    expect(pe.main.raw.stats.paths).toBeGreaterThanOrEqual(pn.main.raw.stats.paths);
    expect(pm.main.styles.includes(C_STUMP)).toBe(true);
  });

  it('draws stunned figures with pale static arcs and rigid jitter ticks around the small head', () => {
    const stunned = makeEnemy({ id: 600, moveState: 'stunned', stunTimer: 1.4 });
    const vis = makeVis(stunned, { moving: false });
    expect(vis.animator.plan.action).toBe('stunned');
    const pair = drawTracked(stunned, vis, { time: 1.5 });
    expectClean(pair);
    expectGlowMonochrome(pair.glow);

    const moving = makeEnemy({ id: 600, moveState: 'moving' });
    const base = drawTracked(moving, makeVis(moving), { time: 1.5 });
    expect(pair.main.raw.stats.strokes).toBeGreaterThan(base.main.raw.stats.strokes);
    expect(pair.main.raw.stats.paths).toBeGreaterThan(base.main.raw.stats.paths);
  });

  it('shows attack impact accents for every attack style near the impact phase', () => {
    const styles: Array<RigPlan['attackStyle']> = ['forehead', 'bite', 'elbow', 'slam', 'jaw'];
    for (let i = 0; i < styles.length; i++) {
      const enemy = makeEnemy({
        id: 700,
        type: 'walker',
        moveState: 'attacking',
        attackBarricadeId: 9,
      });
      const vis = makeVis(enemy, { moving: false });
      expect(vis.animator.plan.action).toBe('attack');
      const animAny = vis.animator as unknown as { plan: RigPlan; attackCycle: number };
      const attackedPlan: RigPlan = { ...vis.animator.plan, attackStyle: styles[i] };
      animAny.plan = attackedPlan;
      vis.plan = attackedPlan;

      animAny.attackCycle = 0.95;
      const impact = drawTracked(enemy, vis, { time: 2.1 });
      expectClean(impact);
      expectGlowMonochrome(impact.glow);

      animAny.attackCycle = 0.2;
      const windup = drawTracked(enemy, vis, { time: 2.1 });
      expectClean(windup);
      expect(impact.main.raw.stats.strokes).toBeGreaterThan(windup.main.raw.stats.strokes);
      expect(impact.main.raw.stats.paths).toBeGreaterThan(windup.main.raw.stats.paths);
    }
  });

  it('brightens the screamer maw/throat during scream events (huge dislocated dark maw, no teeth)', () => {
    const calm = makeEnemy({ id: 800, type: 'screamer' });
    const screaming = makeEnemy({ id: 800, type: 'screamer' });
    const pCalm = drawTracked(calm, makeVis(calm));
    const visScream = makeVis(screaming, {
      screamActive: true,
      screamTimer: 1.5,
      triggerScream: 1.5,
    });
    expect(visScream.animator.plan.screaming).toBe(true);
    expect(visScream.animator.scream).toBeGreaterThan(0);
    const pScream = drawTracked(screaming, visScream);
    expectClean(pCalm);
    expectClean(pScream);
    expectGlowMonochrome(pScream.glow);
    expect(pScream.main.raw.stats.fills).toBeGreaterThan(pCalm.main.raw.stats.fills + 1);
    expect(pScream.glow.raw.stats.fills).toBeGreaterThan(pCalm.glow.raw.stats.fills);
    // huge dark maw gap is part of the deep-gap fill (chest gash + big maw + 2 notches)
    const gap = paintsOf(pCalm.main, 'fill', C_GAP)[0];
    expect(gap.moves).toBe(4);
    expect(gap.curves).toBeGreaterThanOrEqual(9);
    // no neat toothy skull / eye sockets
    expect(pCalm.main.styles).not.toContain('#ece5da');
    expect(pCalm.main.styles).not.toContain('#cdbfb6');
  });

  it('adds embers, wisps and hot state accents when burning (static under reducedMotion)', () => {
    const cold = makeEnemy({ id: 900, type: 'walker', burning: false });
    const burning = makeEnemy({ id: 900, type: 'walker', burning: true });
    const pc = drawTracked(cold, makeVis(cold), { time: 2.4 });
    const pb = drawTracked(burning, makeVis(burning), { time: 2.4 });
    const pbRm = drawTracked(burning, makeVis(burning, { reducedMotion: true }), {
      time: 2.4,
      reducedMotion: true,
    });
    expectClean(pc);
    expectClean(pb);
    expectClean(pbRm);
    expectGlowMonochrome(pb.glow);
    expect(pb.main.raw.stats.paths).toBeGreaterThan(pc.main.raw.stats.paths);
    expect(pb.glow.raw.stats.paths).toBeGreaterThan(pc.glow.raw.stats.paths);
    expect(pbRm.main.raw.stats.paths).toBeLessThanOrEqual(pb.main.raw.stats.paths);
    expect(pbRm.main.raw.stats.paths).toBeGreaterThan(pc.main.raw.stats.paths);
    // burning glints use the small hotspot colour
    expect(pb.main.styles).toContain('#fffdf5');
  });

  it('draws slow suppression arcs and haste streaks and restores line dash', () => {
    const plain = makeEnemy({ id: 1000 });
    const slowed = makeEnemy({ id: 1000, slowTimer: 0.8 });
    const hasted = makeEnemy({ id: 1000, hasteTimer: 0.8 });
    const pp = drawTracked(plain, makeVis(plain), { time: 2 });
    const ps = drawTracked(slowed, makeVis(slowed), { time: 2 });
    const ph = drawTracked(hasted, makeVis(hasted), { time: 2 });
    expectClean(pp);
    expectClean(ps);
    expectClean(ph);
    expect(ps.main.raw.stats.paths).toBeGreaterThan(pp.main.raw.stats.paths);
    expect(ps.main.raw.getLineDash()).toEqual([]);
    expect(ph.main.raw.stats.strokes).toBeGreaterThan(pp.main.raw.stats.strokes);
    expect(ph.main.raw.stats.paths).toBeGreaterThan(pp.main.raw.stats.paths);
    expect(ph.glow.raw.stats.strokes).toBeGreaterThan(pp.glow.raw.stats.strokes);
  });

  it('jitters and brightens on hit reactions, respecting reducedMotion', () => {
    const enemy = makeEnemy({ id: 1100, hitFlash: 1 });
    const vis = makeVis(enemy, { hitKick: 0.9, triggerHit: 1 });
    const a = drawTracked(enemy, vis, { time: 3.0 });
    const b = drawTracked(enemy, vis, { time: 3.03 });
    expectClean(a);
    expectClean(b);
    expectGlowMonochrome(a.glow);
    expect(a.main.sig.value).not.toBe(b.main.sig.value);
    const quietEnemy = makeEnemy({ id: 1100 });
    const quiet = drawTracked(quietEnemy, makeVis(quietEnemy), { time: 3.0 });
    expect(a.main.raw.stats.paths).toBeGreaterThan(quiet.main.raw.stats.paths);
    // hit flash lifts the mid-gray masses toward brighter (but still non-white) gray
    expect(quiet.main.raw.stats.fills).toBeGreaterThan(0);
    const hitBright = new Set(['#dbd9d2', '#e2e0d9', '#f4f2eb']);
    const brightFills = a.main.paints.filter((p) => p.kind === 'fill' && hitBright.has(p.style));
    const quietBright = quiet.main.paints.filter(
      (p) => p.kind === 'fill' && hitBright.has(p.style),
    );
    expect(brightFills.length).toBeGreaterThanOrEqual(3);
    expect(brightFills.length).toBeGreaterThan(quietBright.length);

    // reduced motion suppresses jitter / time flicker
    const rmEnemy = makeEnemy({ id: 1100, hitFlash: 1 });
    const rmVis = makeVis(rmEnemy, { hitKick: 0.9, triggerHit: 1, reducedMotion: true });
    const r1 = drawTracked(rmEnemy, rmVis, { time: 3.0, reducedMotion: true });
    const r2 = drawTracked(rmEnemy, rmVis, { time: 3.37, reducedMotion: true });
    expectClean(r1);
    expect(r1.main.sig.value).toBe(r2.main.sig.value);
  });

  it('works with glowCtx = null and keeps main-layer output identical', () => {
    const enemy = makeEnemy({ id: 1200, type: 'brute' });
    const vis = makeVis(enemy);
    const withGlow = drawTracked(enemy, vis);
    const noGlow = drawTracked(enemy, vis, { glow: false });
    expectClean(withGlow);
    expectClean(noGlow);
    expect(noGlow.glow.raw.stats.calls).toBe(0);
    expect(noGlow.main.raw.stats.calls).toBe(withGlow.main.raw.stats.calls);
    expect(noGlow.main.raw.stats.paths).toBe(withGlow.main.raw.stats.paths);
    expect(noGlow.main.sig.value).toBe(withGlow.main.sig.value);
  });

  it('restores dirty canvas state completely on both contexts', () => {
    const pair = makeTrackedPair();
    const enemy = makeEnemy({
      id: 1300,
      type: 'screamer',
      burning: true,
      hitFlash: 0.8,
      slowTimer: 0.5,
      hasteTimer: 0.5,
      variant: 'maimed',
      limbs: limbsOf(false, true, false, true),
      limbIntegrity: integrityOf(0, 0.3, 0, 1),
      moveState: 'stunned',
      stunTimer: 1,
    });
    const vis = makeVis(enemy);
    for (const c of [pair.ctx, pair.glowCtx]) {
      c.fillStyle = '#123456';
      c.strokeStyle = '#654321';
      c.globalAlpha = 0.37;
      c.lineWidth = 3.5;
      c.lineCap = 'butt';
      c.lineJoin = 'miter';
      c.setLineDash([7, 3]);
    }
    const cmd = makeCmd(pair.ctx, pair.glowCtx, { time: 2.2 });
    drawEnemyFigure(cmd, enemy, vis);
    expectClean(pair);
    for (const c of [pair.ctx, pair.glowCtx]) {
      expect(c.fillStyle).toBe('#123456');
      expect(c.strokeStyle).toBe('#654321');
      expect(c.globalAlpha).toBe(0.37);
      expect(c.lineWidth).toBe(3.5);
      expect(c.lineCap).toBe('butt');
      expect(c.lineJoin).toBe('miter');
      expect(c.getLineDash()).toEqual([7, 3]);
    }
  });

  it('never uses gradients, filters, shadowBlur, image draws or text', () => {
    const types: EnemyType[] = ['walker', 'runner', 'brute', 'screamer', 'colossus'];
    for (let i = 0; i < types.length; i++) {
      const enemy = makeEnemy({
        id: 1400 + i,
        type: types[i],
        bossPhase: types[i] === 'colossus' ? 3 : 1,
        burning: true,
        hitFlash: 0.6,
        slowTimer: 0.4,
        hasteTimer: 0.4,
        moveState: 'attacking',
        attackBarricadeId: 2,
        variant: 'maimed',
        limbs: limbsOf(i % 2 === 0, false, false, true),
        limbIntegrity: integrityOf(1, 0, 0, 0.3),
      });
      const vis = makeVis(enemy, { screamActive: true, triggerScream: 1, triggerHit: 0.6 });
      const pair = drawTracked(enemy, vis);
      expectClean(pair);
      expectGlowMonochrome(pair.glow);
      const allMethodNames = [...pair.main.methodNames, ...pair.glow.methodNames];
      for (const banned of BANNED_METHODS) expect(allMethodNames.includes(banned)).toBe(false);
      for (const [name, value] of [...pair.main.props, ...pair.glow.props]) {
        if (name === 'filter') expect(value).toBe('none');
        if (name === 'shadowBlur') expect(Number(value)).toBe(0);
      }
      for (const c of [pair.main.raw, pair.glow.raw]) {
        expect(c.getLineDash()).toEqual([]);
      }
    }
  });

  it('is robust against NaN, undefined, corrupted animator data and fresh animators', () => {
    const weird = makeEnemy({ id: 1500 });
    (weird as unknown as { hitFlash: number }).hitFlash = NaN;
    (weird as unknown as { stunTimer: number }).stunTimer = NaN;
    (weird as unknown as { slowTimer: number }).slowTimer = NaN;
    (weird as unknown as { hasteTimer: number }).hasteTimer = NaN;
    (weird as unknown as { radius: number }).radius = NaN;
    const vis = makeVis(weird);
    (vis as unknown as { hitKick: number }).hitKick = NaN;
    (vis as unknown as { speedNorm: number }).speedNorm = NaN;
    (vis as unknown as { facing: number }).facing = 0;
    const anim = vis.animator as unknown as Record<string, unknown>;
    anim.hitJolt = NaN;
    anim.scream = NaN;
    anim.attackCycle = NaN;
    anim.seed = NaN;
    anim.phase = NaN;
    const pair = drawTracked(weird, vis, { tilePx: NaN, time: NaN });
    expectClean(pair);
    expect(pair.main.raw.stats.paths).toBeGreaterThan(12);
    expectGlowMonochrome(pair.glow);

    const noLimbs = makeEnemy({ id: 1501 });
    (noLimbs as unknown as { limbs: undefined }).limbs = undefined;
    (noLimbs as unknown as { limbIntegrity: undefined }).limbIntegrity = undefined;
    const p2 = drawTracked(noLimbs, makeVis(noLimbs));
    expectClean(p2);
    expect(p2.main.raw.stats.paths).toBeGreaterThan(12);

    const nanPos = makeEnemy({ id: 1507 });
    const nanPosVis = makeVis(nanPos);
    (nanPos as unknown as Record<string, unknown>).x = NaN;
    (nanPos as unknown as Record<string, unknown>).y = undefined;
    const p2b = drawTracked(nanPos, nanPosVis);
    expectClean(p2b);
    expect(p2b.main.raw.stats.paths).toBeGreaterThan(12);

    const corrupt = makeEnemy({ id: 1502, type: 'brute' });
    const corruptVis = makeVis(corrupt);
    corruptVis.animator.skeleton.pelvis.x = NaN;
    corruptVis.animator.skeleton.core.y = Infinity;
    const p3 = drawTracked(corrupt, corruptVis);
    expectClean(p3);
    expect(p3.main.raw.stats.paths).toBeGreaterThan(12);

    const nanEnemy = makeEnemy({ id: 1503 });
    const p4 = drawTracked(nanEnemy, makeVis(nanEnemy), {
      project: () => ({ x: NaN, y: NaN }),
    });
    expectClean(p4);
    expect(p4.main.raw.stats.calls).toBe(0);

    const throwEnemy = makeEnemy({ id: 1504 });
    const p5 = drawTracked(throwEnemy, makeVis(throwEnemy), {
      project: () => {
        throw new Error('project failed');
      },
    });
    expectClean(p5);
    expect(p5.main.raw.stats.calls).toBe(0);

    const freshEnemy = makeEnemy({ id: 1505, type: 'screamer' });
    const freshAnim = new RigAnimator(freshEnemy.id, freshEnemy.type, freshEnemy.variant);
    const freshVis: EnemyVisualState = {
      ...makeVis(freshEnemy),
      animator: freshAnim,
      plan: decideRigPlan(freshEnemy, false),
    };
    const p6 = drawTracked(freshEnemy, freshVis);
    expectClean(p6);
    expect(p6.main.raw.stats.calls + p6.glow.raw.stats.calls).toBeGreaterThan(0);
  });

  it('scales cleanly for tiny and huge tilePx, extreme radius and offscreen coordinates', () => {
    const sizes: Array<{ tilePx: number; radius?: number; x?: number; y?: number }> = [
      { tilePx: 2 },
      { tilePx: 512 },
      { tilePx: 4096, radius: 0.01 },
      { tilePx: 0.5, radius: 5 },
      { tilePx: 64, x: -40, y: 80 },
      { tilePx: 64, x: 1e5, y: -1e5 },
    ];
    for (let i = 0; i < sizes.length; i++) {
      const s = sizes[i];
      const enemy = makeEnemy({
        id: 1600 + i,
        type: i % 2 === 0 ? 'colossus' : 'runner',
        radius: s.radius,
        x: s.x,
        y: s.y,
      });
      const pair = drawTracked(enemy, makeVis(enemy), { tilePx: s.tilePx });
      expectClean(pair);
      expect(pair.main.raw.stats.paths).toBeGreaterThan(12);
      expect(pair.glow.raw.stats.paths).toBeGreaterThan(3);
    }
  });

  it('freezes procedural pulses and flicker under reducedMotion', () => {
    const enemy = makeEnemy({ id: 1700, burning: true, slowTimer: 0.5, hasteTimer: 0.5 });
    const vis = makeVis(enemy);
    const rm1 = drawTracked(enemy, vis, { time: 1.0, reducedMotion: true });
    const rm2 = drawTracked(enemy, vis, { time: 2.6, reducedMotion: true });
    expectClean(rm1);
    expect(rm1.main.sig.value).toBe(rm2.main.sig.value);
    expect(rm1.glow.sig.value).toBe(rm2.glow.sig.value);

    const mv1 = drawTracked(enemy, vis, { time: 1.0 });
    const mv2 = drawTracked(enemy, vis, { time: 2.6 });
    expect(mv1.main.sig.value).not.toBe(mv2.main.sig.value);
    expect(mv1.glow.sig.value).not.toBe(mv2.glow.sig.value);
  });

  it('is deterministic for identical inputs', () => {
    const enemy = makeEnemy({
      id: 1800,
      type: 'colossus',
      bossPhase: 3,
      burning: true,
      hitFlash: 0.5,
      hasteTimer: 0.6,
    });
    const vis = makeVis(enemy, { bossFlash: 0.7, roarTimer: 0.8, triggerHit: 0.5 });
    const a = drawTracked(enemy, vis, { time: 4.2 });
    const b = drawTracked(enemy, vis, { time: 4.2 });
    expectClean(a);
    expectClean(b);
    expect(a.main.sig.value).toBe(b.main.sig.value);
    expect(a.glow.sig.value).toBe(b.glow.sig.value);
    expect(a.main.raw.stats.calls).toBe(b.main.raw.stats.calls);
    expect(a.glow.raw.stats.calls).toBe(b.glow.raw.stats.calls);
  });

  /* ------------------------------------------------------------------ */
  /* Second art pass: fused flesh anatomy, no ball joints, red arcs      */
  /* ------------------------------------------------------------------ */

  it('no ball joints / circular caps / big white fills: solid fills use curves, round fills are tiny', () => {
    const types: EnemyType[] = ['walker', 'runner', 'brute', 'screamer', 'colossus'];
    for (const type of types) {
      const enemy = makeEnemy({ id: findMarkedId(type, false), type });
      const pair = drawTracked(enemy, makeVis(enemy), { time: 2.0 });
      expectClean(pair);
      const main = pair.main;
      // No old bright knob / near-white body palette colours anywhere
      for (const glue of ['#d6d6d2', '#c4c2bc', '#f7f4ec', '#e23a52', '#ff4d66']) {
        expect(main.styles).not.toContain(glue);
      }
      // Solid body fills (alpha >= 0.5, excluding ground shadow/halo) contain no circles/
      // ellipses larger than a small texture dab; all solid mass shapes are smooth curve paths.
      const solidFills = main.paints.filter(
        (p) =>
          p.kind === 'fill' &&
          p.alpha >= 0.5 &&
          !p.style.startsWith('rgba(0,0,0') &&
          !p.style.startsWith('rgba(255,255,255'),
      );
      expect(solidFills.length).toBeGreaterThan(6);
      for (const p of solidFills) {
        expect(p.maxArc, `${type} solid fill round radius (${p.style})`).toBeLessThanOrEqual(0.034);
      }
      // Pure white only as one tiny hotspot fill (ember sliver), never large blobs or strokes
      const whiteFills = main.paints.filter((p) => p.kind === 'fill' && p.style === '#ffffff');
      expect(whiteFills.length, `${type} white fills`).toBe(1);
      expect(whiteFills[0].alpha).toBeGreaterThanOrEqual(0.4);
      expect(whiteFills[0].span, `${type} white hotspot size`).toBeLessThan(0.12);
      expect(whiteFills[0].maxArc).toBe(0);
      expect(main.paints.some((p) => p.kind === 'stroke' && p.style === '#ffffff')).toBe(false);
    }
  });

  it('head: small forward-hunched lump on a thick neck, no oval skull / eye sockets / teeth', () => {
    const types: EnemyType[] = ['walker', 'runner', 'brute', 'screamer', 'colossus'];
    for (const type of types) {
      const enemy = makeEnemy({ id: findMarkedId(type, false), type });
      const pair = drawTracked(enemy, makeVis(enemy), { time: 2.0 });
      expectClean(pair);
      const main = pair.main;
      // main fused torso fill (largest C_BODY fill) and small head lump fill (C_BODY_HI, 1 smooth 5-pt blob)
      const torsoFill = paintsOf(main, 'fill', C_BODY).find((p) => p.moves === 1);
      expect(torsoFill, `${type} torso fill`).toBeDefined();
      const headFill = paintsOf(main, 'fill', C_BODY_HI).find((p) => p.moves === 1 && p.curves === 5);
      expect(headFill, `${type} head lump`).toBeDefined();
      // Head is much smaller than the fused torso (≈0.6x old rendered head)
      expect(headFill!.span, `${type} head/torso ratio`).toBeLessThan(torsoFill!.span * 0.42);
      expect(headFill!.span).toBeLessThan(0.22);
      // Hangs forward of torso centre (facing +x local)
      expect(headFill!.bx, `${type} head forward`).toBeGreaterThan(torsoFill!.bx + 0.005);
      // Thick neck stroke in C_BODY_HI bridges torso to head
      const neck = main.paints.filter(
        (p) => p.kind === 'stroke' && p.style === C_BODY_HI && p.curves === 1 && p.lines === 0,
      );
      expect(neck.length, `${type} neck stroke`).toBeGreaterThanOrEqual(1);
      expect(neck[0].lineWidth).toBeGreaterThanOrEqual(0.05);
      // Deep gaps (chest gash + maw + 2 dark notch wedges) are curved organic shapes, never round sockets
      const gap = paintsOf(main, 'fill', C_GAP)[0];
      expect(gap.arcs).toBe(0);
      expect(gap.moves).toBe(4);
      expect(gap.curves).toBeGreaterThanOrEqual(9);
      expect(gap.lines).toBe(0);
      // No old skull colours / teeth / bone on an intact body
      for (const old of ['#ece5da', '#cdbfb6', '#cdbfb6']) expect(main.styles).not.toContain(old);
      expect(main.styles).not.toContain('rgba(14,14,13,0.82)');
    }
  });

  it('hands & feet: stubby rounded finger/toe nubs (one stroke path), no long spider spikes', () => {
    const types: EnemyType[] = ['walker', 'runner', 'brute', 'screamer', 'colossus'];
    for (const type of types) {
      const enemy = makeEnemy({ id: findMarkedId(type, false), type });
      const pair = drawTracked(enemy, makeVis(enemy), { time: 2.0 });
      expectClean(pair);
      const nubPaints = pair.main.paints.filter(
        (p) => p.kind === 'stroke' && p.style === C_BODY_HI && p.curves === 0 && p.moves >= 6,
      );
      expect(nubPaints.length, `${type} nub batch`).toBe(1);
      const nubs = nubPaints[0];
      // 2 fingers per present hand + 2 stubby toes per present foot = 8 nubs
      expect(nubs.moves, `${type} nub count`).toBe(8);
      expect(nubs.lines).toBe(8);
      expect(nubs.lineWidth).toBeGreaterThanOrEqual(0.024);
      expect(nubs.lineWidth).toBeLessThanOrEqual(0.036);
      // Stubby: each nub segment is short (old spike claws were > 0.14 units)
      expect(nubs.maxLine, `${type} nub length`).toBeGreaterThan(0.02);
      expect(nubs.maxLine, `${type} nub length cap`).toBeLessThanOrEqual(0.065);
      // No flesh/stroke paint in the calm main figure uses a long straight spike segment.
      // (ground/outline underlays and the dark skin-scratch crease stroke are excluded;
      // scratch lengths are asserted separately in the texture test.)
      for (const p of pair.main.paints) {
        if (p.style === C_UNDER || p.style === C_CREASE) continue;
        expect(p.maxLine, `${type} max straight segment (${p.style})`).toBeLessThanOrEqual(0.09);
      }
    }
    // missing right arm drops its 2 finger nubs: 2 far fingers + 2+2 toes = 6 nubs
    const maimed = makeEnemy({
      id: 2300,
      type: 'walker',
      variant: 'maimed',
      limbs: limbsOf(true, false, true, true),
      limbIntegrity: integrityOf(1, 0, 1, 1),
    });
    const pm = drawTracked(maimed, makeVis(maimed), { time: 2.0 });
    const nubM = pm.main.paints.find(
      (p) => p.kind === 'stroke' && p.style === C_BODY_HI && p.curves === 0 && p.moves >= 3,
    );
    expect(nubM).toBeDefined();
    expect(nubM!.moves).toBe(6);
    // writhe: no hands/feet => no nub batch
    const writhe = makeEnemy({
      id: 2301,
      type: 'walker',
      variant: 'maimed',
      limbs: limbsOf(false, false, false, false),
      limbIntegrity: integrityOf(0, 0, 0, 0),
    });
    const pw = drawTracked(writhe, makeVis(writhe), { time: 2.0 });
    expect(
      pw.main.paints.some(
        (p) => p.kind === 'stroke' && p.style === C_BODY_HI && p.curves === 0 && p.moves >= 3,
      ),
    ).toBe(false);
  });

  it('fused silhouette: ONE continuous torso path, layered back/mass/highlight/shadow/folds, wrapped limbs', () => {
    const id = findMarkedId('walker', false);
    const enemy = makeEnemy({ id, type: 'walker' });
    const pair = drawTracked(enemy, makeVis(enemy), { time: 2.0 });
    expectClean(pair);
    const main = pair.main;

    // main torso: exactly one smooth closed path with one moveTo and fused curves
    const torsoFills = paintsOf(main, 'fill', C_BODY);
    expect(torsoFills.length).toBe(1);
    expect(torsoFills[0].moves).toBe(1);
    expect(torsoFills[0].curves).toBeGreaterThanOrEqual(8);
    expect(torsoFills[0].lines).toBe(0);
    expect(torsoFills[0].arcs).toBe(0);

    // darker compact back/under offset mass behind the main torso
    const backFills = paintsOf(main, 'fill', C_BACK);
    expect(backFills.length).toBe(1);
    expect(backFills[0].moves).toBe(1);
    expect(backFills[0].curves).toBeGreaterThanOrEqual(5);
    expect(backFills[0].lines).toBe(0);
    expect(backFills[0].alpha).toBe(1);

    // brighter highlight band + pale dapple (same fill) + belly shadow + 2 dark mottles + deep gaps
    const band = paintsOf(main, 'fill', C_BODY_TOP)[0];
    expect(band).toBeDefined();
    expect(band.alpha).toBeGreaterThanOrEqual(0.55);
    expect(band.alpha).toBeLessThanOrEqual(0.65);
    expect(band.moves).toBe(2); // band + 1 pale dapple sub-blob
    expect(band.curves).toBeGreaterThanOrEqual(6);
    expect(band.lines).toBe(0);
    const shadow = paintsOf(main, 'fill', C_SHADOW_SOFT);
    expect(shadow.length).toBe(1);
    expect(shadow[0].moves).toBe(3); // belly shadow + 2 dark mottle/dapple patches
    expect(shadow[0].curves).toBeGreaterThanOrEqual(8);
    expect(shadow[0].lines).toBe(0);
    const gap = paintsOf(main, 'fill', C_GAP);
    expect(gap.length).toBe(1);
    expect(gap[0].moves).toBe(4); // chest gash + maw gash + 2 ragged notch wedges
    expect(gap[0].curves).toBeGreaterThanOrEqual(9);
    expect(gap[0].lines).toBe(0);
    expect(gap[0].arcs).toBe(0);

    // layering order: outline -> back mass -> main torso -> highlight band
    const idxBack = main.paints.findIndex((p) => p.kind === 'fill' && p.style === C_BACK);
    const idxTorso = main.paints.findIndex((p) => p.kind === 'fill' && p.style === C_BODY);
    const idxBand = main.paints.findIndex((p) => p === band);
    expect(idxBack).toBeLessThan(idxTorso);
    expect(idxTorso).toBeLessThan(idxBand);

    // stronger curved fold/crease stroke: one batched stroke path
    // (elbow/knee creases, arm/thigh separation, flank/back/rib folds, 2 rib slits, 2 scratch lines)
    const creases = paintsOf(main, 'stroke', C_CREASE);
    expect(creases.length).toBe(1);
    expect(creases[0].moves).toBeGreaterThanOrEqual(12);
    expect(creases[0].curves).toBeGreaterThanOrEqual(10);
    expect(creases[0].lines).toBeGreaterThanOrEqual(2);
    expect(creases[0].arcs).toBe(0);
    expect(creases[0].lineWidth).toBeGreaterThanOrEqual(0.022);

    // limbs batched into ONE fill path per depth layer, each limb a 6-anchor closed flesh shape
    const farLimbs = paintsOf(main, 'fill', C_SHADE);
    expect(farLimbs.length).toBe(1);
    expect(farLimbs[0].moves).toBe(2);
    expect(farLimbs[0].curves).toBe(12);
    expect(farLimbs[0].lines).toBe(0);
    expect(farLimbs[0].arcs).toBe(0);
    const nearLimbs = paintsOf(main, 'fill', C_LIMB).filter((p) => p.curves >= 12);
    expect(nearLimbs.length).toBe(1);
    expect(nearLimbs[0].moves).toBe(2);
    expect(nearLimbs[0].curves).toBe(12);
    expect(nearLimbs[0].lines).toBe(0);
    expect(nearLimbs[0].arcs).toBe(0);
    // limbs are wrapped under / merged with torso: far limbs before torso, near limbs after torso
    const idxFar = main.paints.findIndex((p) => p.kind === 'fill' && p.style === C_SHADE);
    const idxNear = main.paints.findIndex((p) => p === nearLimbs[0]);
    expect(idxFar).toBeLessThan(idxTorso);
    expect(idxNear).toBeGreaterThan(idxTorso);
  });

  it('palette: warm light-gray body, dark crevices, white limited to tiny hotspots', () => {
    const luma = (hex: string): number => {
      const r = parseInt(hex.slice(1, 3), 16);
      const g = parseInt(hex.slice(3, 5), 16);
      const b = parseInt(hex.slice(5, 7), 16);
      return 0.299 * r + 0.587 * g + 0.114 * b;
    };
    const channels = (hex: string): [number, number, number] => [
      parseInt(hex.slice(1, 3), 16),
      parseInt(hex.slice(3, 5), 16),
      parseInt(hex.slice(5, 7), 16),
    ];
    const rgbaAlpha = (rgba: string): number => Number(rgba.slice(rgba.lastIndexOf(',') + 1, -1));
    const id = findMarkedId('walker', false);
    const enemy = makeEnemy({ id, type: 'walker' });
    const pair = drawTracked(enemy, makeVis(enemy), { time: 2.0 });
    expectClean(pair);
    const main = pair.main;
    // body / shaded / back / highlight tones all painted
    for (const c of [C_BODY, C_BODY_HI, C_BODY_TOP, C_BODY_DOT, C_BACK, C_SHADE]) {
      expect(main.styles, `palette ${c}`).toContain(c);
    }
    for (const old of [
      '#c2c0b9',
      '#c8c6bf',
      '#e8e5dd',
      '#625f5b',
      '#8e8c87',
      '#9c9b96',
      '#a8a7a2',
      '#c2c1bc',
      '#575652',
      '#6f6e6a',
      '#878681',
      '#7e1c2c',
      '#d23149',
      '#d6d6d2',
      '#f7f4ec',
      '#dfdfdf',
      '#b2b2b2',
      '#9a9a9a',
      '#5a2a26',
    ]) {
      expect(main.styles).not.toContain(old);
    }
    // warm light-gray body masses vs dark back/far tones and deep crevices
    const bodyL = luma(C_BODY);
    expect(bodyL).toBeGreaterThanOrEqual(180);
    expect(bodyL).toBeLessThanOrEqual(202);
    expect(luma(C_BODY_HI)).toBeGreaterThanOrEqual(bodyL);
    expect(luma(C_BODY_HI)).toBeLessThanOrEqual(205);
    expect(luma(C_BODY_TOP)).toBeGreaterThanOrEqual(215);
    expect(luma(C_BODY_DOT)).toBeGreaterThanOrEqual(225);
    expect(luma(C_SHADE)).toBeGreaterThanOrEqual(120);
    expect(luma(C_SHADE)).toBeLessThanOrEqual(160);
    expect(luma(C_BACK)).toBeLessThanOrEqual(120);
    expect(bodyL - luma(C_SHADE)).toBeGreaterThanOrEqual(30);
    expect(bodyL - luma(C_BACK)).toBeGreaterThanOrEqual(80);
    for (const c of [C_BODY, C_BODY_HI, C_BODY_TOP, C_BODY_DOT, C_SHADE, C_BACK]) {
      const [r, g, b] = channels(c);
      expect(r >= g && g >= b, `warm neutral ${c}`).toBe(true);
      expect(r - b, `warm neutral chroma ${c}`).toBeLessThanOrEqual(16);
      expect(r - b).toBeGreaterThanOrEqual(3); // warm, never blue/green
    }
    // deep dark creases / gaps (stronger local contrast)
    expect(rgbaAlpha(C_GAP)).toBeGreaterThanOrEqual(0.88);
    expect(rgbaAlpha(C_CREASE)).toBeGreaterThanOrEqual(0.7);
    expect(rgbaAlpha(C_STIPPLE_DARK)).toBeGreaterThanOrEqual(0.55);
    expect(rgbaAlpha(C_STIPPLE_LIGHT)).toBeGreaterThanOrEqual(0.42);
    // pure white only as exactly one tiny ember sliver; no white strokes or near-white body fills
    const whiteFills = main.paints.filter((p) => p.kind === 'fill' && p.style === '#ffffff');
    expect(whiteFills.length).toBe(1);
    expect(whiteFills[0].span).toBeLessThan(0.12);
    expect(whiteFills[0].alpha).toBeGreaterThanOrEqual(0.9);
    const whiteStrokes = main.paints.filter((p) => p.kind === 'stroke' && p.style === '#ffffff');
    expect(whiteStrokes.length).toBe(0);
    expect(main.styles).not.toContain('#f2f0e9');
    expect(main.styles).not.toContain('#fffdf5');
    // pale heat-bleed fill removed from calm main body (still present as crawl/haste stroke accents)
    expect(main.paints.some((p) => p.kind === 'fill' && p.style === C_HEAT_BLEED)).toBe(false);
    expect(pair.glow.paints.some((p) => p.style === C_HEAT_BLEED)).toBe(false);
  });

  it('stipple: 16 oval dabs (9 dark + 7 light) batched into 2 fills, higher contrast, none in glow', () => {
    const types: EnemyType[] = ['walker', 'runner', 'brute', 'screamer', 'colossus'];
    for (const type of types) {
      const enemy = makeEnemy({ id: findMarkedId(type, false), type });
      const pair = drawTracked(enemy, makeVis(enemy), { time: 2.0 });
      expectClean(pair);
      const dark = paintsOf(pair.main, 'fill', C_STIPPLE_DARK);
      const light = paintsOf(pair.main, 'fill', C_STIPPLE_LIGHT);
      expect(dark.length, `${type} dark stipple fills`).toBe(1);
      expect(light.length, `${type} light stipple fills`).toBe(1);
      // 9 dark + 7 light ellipse dabs; every subpath after the first starts with moveTo
      expect(dark[0].arcs, `${type} dark dab count`).toBe(9);
      expect(light[0].arcs, `${type} light dab count`).toBe(7);
      expect(dark[0].moves, `${type} dark dab moveTo starts`).toBe(8);
      expect(light[0].moves, `${type} light dab moveTo starts`).toBe(6);
      expect(dark[0].lines).toBe(0);
      expect(light[0].lines).toBe(0);
      // dab radii ~0.010-0.028u (small type scaling)
      expect(dark[0].maxArc, `${type} stipple dark dab radius`).toBeLessThanOrEqual(0.032);
      expect(dark[0].maxArc).toBeGreaterThanOrEqual(0.015);
      expect(light[0].maxArc, `${type} stipple light dab radius`).toBeLessThanOrEqual(0.032);
      expect(light[0].maxArc).toBeGreaterThanOrEqual(0.015);
      // spans cover body + limb anchors (visible texture, not one tiny cluster)
      expect(dark[0].span).toBeGreaterThan(0.18);
      expect(pair.glow.paints.some((p) => p.style === C_STIPPLE_DARK)).toBe(false);
      expect(pair.glow.paints.some((p) => p.style === C_STIPPLE_LIGHT)).toBe(false);
    }
    // reducedMotion keeps stipple static
    const enemy = makeEnemy({ id: 2200, type: 'brute' });
    const vis = makeVis(enemy, { reducedMotion: true });
    const r1 = drawTracked(enemy, vis, { time: 1, reducedMotion: true });
    const r2 = drawTracked(enemy, vis, { time: 4.5, reducedMotion: true });
    expect(r1.main.sig.value).toBe(r2.main.sig.value);
  });

  it('ghost smear: one subtle pale trail fill for fast movers only, skipped in reducedMotion', () => {
    const runner = makeEnemy({ id: 2400, type: 'runner' });
    const runnerVis = makeVis(runner, { time: 2.0, speedNorm: 1.4 });
    expect(runnerVis.animator.plan.quad).toBe(true);
    const fast = drawTracked(runner, runnerVis, { time: 2.0 });
    expectClean(fast);
    const ghostFills = fast.main.paints.filter(
      (p) => p.kind === 'fill' && p.style === C_BODY && p.alpha >= 0.07 && p.alpha <= 0.1,
    );
    expect(ghostFills.length).toBe(1);
    expect(ghostFills[0].arcs).toBe(1);
    // ghost is painted before the solid torso mass (alpha 1) and before near limbs
    const solidCore = fast.main.paints.findIndex(
      (p) => p.kind === 'fill' && p.style === C_BODY && p.alpha === 1,
    );
    const ghostIdx = fast.main.paints.findIndex((p) => p === ghostFills[0]);
    expect(ghostIdx).toBeLessThan(solidCore);

    // reduced motion => no ghost smear at all
    const runnerVisRm = makeVis(runner, { time: 2.0, speedNorm: 1.4, reducedMotion: true });
    const calm = drawTracked(runner, runnerVisRm, { time: 2.0, reducedMotion: true });
    expectClean(calm);
    expect(
      calm.main.paints.some(
        (p) => p.kind === 'fill' && p.style === C_BODY && p.alpha > 0.05 && p.alpha < 0.5,
      ),
    ).toBe(false);
    expect(fast.main.raw.stats.paths).toBeGreaterThan(calm.main.raw.stats.paths);
  });

  it('texture: dark mottle/pale dapple patches, rib slits + scratches, ragged silhouette notches, seed-varied', () => {
    const idA = findMarkedId('walker', false);
    let idB = idA + 1;
    while (idB < idA + 400 && isMarkedId(idB, 'walker')) idB++;
    const a = makeEnemy({ id: idA, type: 'walker' });
    const b = makeEnemy({ id: idB, type: 'walker' });
    const pa = drawTracked(a, makeVis(a), { time: 2.0 });
    const pb = drawTracked(b, makeVis(b), { time: 2.0 });
    expectClean(pa);
    expectClean(pb);
    const main = pa.main;

    // belly shadow + 2 dark mottle/dapple patches batched in ONE fill path (moves=3, 8 quads)
    const shadow = paintsOf(main, 'fill', C_SHADOW_SOFT);
    expect(shadow.length).toBe(1);
    expect(shadow[0].moves).toBe(3);
    expect(shadow[0].curves).toBe(8);
    expect(shadow[0].lines).toBe(0);
    expect(shadow[0].arcs).toBe(0);

    // highlight band + 1 pale dapple batched in ONE fill path (moves=2, 6 quads), alpha ~0.55-0.65
    const band = paintsOf(main, 'fill', C_BODY_TOP)[0];
    expect(band.moves).toBe(2);
    expect(band.curves).toBe(6);
    expect(band.alpha).toBeGreaterThanOrEqual(0.55);
    expect(band.alpha).toBeLessThanOrEqual(0.65);

    // ragged silhouette: dark gap fill carries chest gash + maw + 2 seed-varied notch wedges
    const gap = paintsOf(main, 'fill', C_GAP)[0];
    expect(gap.moves).toBe(4);
    expect(gap.curves).toBeGreaterThanOrEqual(9);
    expect(gap.lines).toBe(0);
    expect(gap.arcs).toBe(0);

    // stronger batched folds/ribs + 2 rib curves + 2 slanted scratch lines in the crease stroke
    const creases = paintsOf(main, 'stroke', C_CREASE)[0];
    expect(creases.moves).toBeGreaterThanOrEqual(12);
    expect(creases.curves).toBeGreaterThanOrEqual(10);
    expect(creases.lines).toBeGreaterThanOrEqual(2);
    expect(creases.arcs).toBe(0);
    expect(creases.lineWidth).toBeGreaterThanOrEqual(0.022);
    expect(creases.maxLine).toBeGreaterThan(0.05); // visible skin-break slash
    expect(creases.maxLine).toBeLessThan(0.25);

    // seed-varied ragged/mottle/scratch geometry differs between two unmarked ids
    expect(pa.main.sig.value).not.toBe(pb.main.sig.value);

    // texture never leaks into the thin white-only glow layer
    for (const glowStyle of [C_SHADOW_SOFT, C_STIPPLE_DARK, C_STIPPLE_LIGHT, C_CREASE, C_GAP]) {
      expect(pa.glow.paints.some((p) => p.style === glowStyle)).toBe(false);
    }
  });

  it('path hygiene: never appends arc/ellipse without moveTo (no connector wedges/slivers)', () => {
    const types: EnemyType[] = ['walker', 'runner', 'brute', 'screamer', 'colossus'];
    const cases: Array<{ type: EnemyType; opts?: EnemyOpts; vis?: VisOpts }> = [];
    for (const type of types) {
      cases.push({ type, opts: { id: findMarkedId(type, true) } });
      cases.push({ type, opts: { id: findMarkedId(type, false) } });
    }
    cases.push({
      type: 'walker',
      opts: {
        id: findMarkedId('walker', true),
        burning: true,
        hitFlash: 0.9,
        slowTimer: 0.5,
        hasteTimer: 0.5,
        moveState: 'attacking',
        attackBarricadeId: 3,
      },
      vis: { triggerHit: 0.9, hitKick: 0.5 },
    });
    cases.push({
      type: 'walker',
      opts: { id: findMarkedId('walker', true), moveState: 'stunned', stunTimer: 1 },
      vis: { moving: false },
    });
    cases.push({
      type: 'screamer',
      opts: { id: findMarkedId('screamer', true) },
      vis: { screamActive: true, triggerScream: 1, screamTimer: 1 },
    });
    cases.push({
      type: 'walker',
      opts: {
        id: findMarkedId('walker', true),
        variant: 'maimed',
        limbs: limbsOf(false, false, false, false),
        limbIntegrity: integrityOf(0, 0, 0, 0),
      },
    });
    cases.push({
      type: 'colossus',
      opts: { id: findMarkedId('colossus', true), bossPhase: 3, burning: true },
      vis: { bossFlash: 0.8, roarTimer: 0.7 },
    });
    let sawEllipse = false;
    let sawArc = false;
    for (const c of cases) {
      const enemy = makeEnemy({ ...c.opts, type: c.type });
      const vis = makeVis(enemy, c.vis);
      const pair = drawTracked(enemy, vis, { time: 2.0 });
      expectClean(pair);
      expect(pair.main.pathViolations, `${c.type} main path violations`).toEqual([]);
      expect(pair.glow.pathViolations, `${c.type} glow path violations`).toEqual([]);
      if (pair.main.calls.some((call) => call.name === 'ellipse')) sawEllipse = true;
      if (pair.glow.calls.some((call) => call.name === 'arc')) sawArc = true;
    }
    expect(sawEllipse).toBe(true);
    expect(sawArc).toBe(true);
  });

  it('red marks: deterministic 48-58% per type and combined across ids 1..400', () => {
    const types: EnemyType[] = ['walker', 'runner', 'brute', 'screamer', 'colossus'];
    let combinedMarked = 0;
    for (const type of types) {
      let marked = 0;
      let firstMarked = -1;
      let firstUnmarked = -1;
      for (let id = 1; id <= 400; id++) {
        const m = isMarkedId(id, type);
        if (m) marked++;
        if (m && firstMarked < 0) firstMarked = id;
        if (!m && firstUnmarked < 0) firstUnmarked = id;
      }
      const fraction = marked / 400;
      combinedMarked += marked;
      expect(fraction, `${type} mark rate`).toBeGreaterThanOrEqual(0.48);
      expect(fraction, `${type} mark rate`).toBeLessThanOrEqual(0.58);
      expect(firstMarked).toBeGreaterThan(0);
      expect(firstUnmarked).toBeGreaterThan(0);
    }
    const combined = combinedMarked / 2000;
    expect(combined, 'combined mark rate').toBeGreaterThanOrEqual(0.48);
    expect(combined, 'combined mark rate').toBeLessThanOrEqual(0.58);
    // deterministic across time / redraws
    const markedId = findMarkedId('walker', true);
    const unmarkedId = findMarkedId('walker', false);
    const mEnemy = makeEnemy({ id: markedId, type: 'walker' });
    expect(probeMarked(mEnemy, makeVis(mEnemy), 1.0)).toBe(true);
    expect(probeMarked(mEnemy, makeVis(mEnemy), 7.3)).toBe(true);
    const uEnemy = makeEnemy({ id: unmarkedId, type: 'walker' });
    expect(probeMarked(uEnemy, makeVis(uEnemy), 1.0)).toBe(false);
    expect(probeMarked(uEnemy, makeVis(uEnemy), 7.3)).toBe(false);
  });

  it('red marks: marked creatures get 1-2 partial broken arc groups + 3 layered bleeding patches', () => {
    const markedId = findMarkedId('walker', true);
    const unmarkedId = findMarkedId('walker', false);
    const markedEnemy = makeEnemy({ id: markedId, type: 'walker' });
    const markedVis = makeVis(markedEnemy);
    const mp = drawTracked(markedEnemy, markedVis, { time: 2.0 });
    expectClean(mp);
    expectGlowMonochrome(mp.glow);

    // ---- multi-arcs: 2 deep fragments (fuzz + echo) behind + 3 bright fragments + short hot segment ----
    const deepArc = paintsOf(mp.main, 'stroke', C_RED_DEEP);
    const brightArc = paintsOf(mp.main, 'stroke', C_RED_BRIGHT);
    const hotArc = paintsOf(mp.main, 'stroke', C_RED_HOT);
    expect(deepArc.length).toBe(1);
    expect(brightArc.length).toBe(1);
    expect(hotArc.length).toBe(1);
    // Each is an open, partial arc fragment batch (quadratic curves only, zero arcs/closed shapes)
    for (const arc of [deepArc[0], brightArc[0], hotArc[0]]) {
      expect(arc.lines).toBe(0);
      expect(arc.arcs).toBe(0);
      expect(arc.kind).toBe('stroke');
      expect(arc.moves).toBeGreaterThanOrEqual(1);
    }
    expect(deepArc[0].moves).toBe(2); // deep fuzz + closer echo fragment
    expect(deepArc[0].curves).toBe(2);
    expect(brightArc[0].moves).toBe(3); // 3 longer broken bright fragments, each a short partial arc
    expect(brightArc[0].curves).toBe(3);
    expect(hotArc[0].moves).toBe(1); // 1 short hot segment nested on a bright fragment
    expect(hotArc[0].curves).toBe(1);
    // rings HUG the body: span stays near the torso, never a huge ellipse crossing the frame
    // (R <= torsoW*1.05 + 0.1; walker torsoW=0.25 -> ring diameter ~0.73, old was ~0.95+)
    const walkerRingCap = 2 * (0.25 * 1.05 + 0.1) + 0.07;
    for (const arc of [deepArc[0], brightArc[0], hotArc[0]]) {
      expect(arc.span, 'arc span hugs body').toBeLessThanOrEqual(walkerRingCap);
    }
    // behind arc is painted after outline but before body masses; over arcs after torso mass
    const idxOutline = mp.main.paints.findIndex((p) => p.style === C_UNDER);
    const idxDeep = mp.main.paints.findIndex((p) => p === deepArc[0]);
    const idxBright = mp.main.paints.findIndex((p) => p === brightArc[0]);
    const idxHot = mp.main.paints.findIndex((p) => p === hotArc[0]);
    const idxFirstMass = mp.main.paints.findIndex(
      (p) => p !== deepArc[0] && BODY_MASS_STYLES.has(p.style),
    );
    const idxTorso = mp.main.paints.findIndex((p) => p.kind === 'fill' && p.style === C_BODY);
    expect(idxDeep).toBeGreaterThan(idxOutline);
    expect(idxDeep).toBeLessThan(idxFirstMass);
    expect(idxBright).toBeGreaterThan(idxTorso);
    expect(idxHot).toBeGreaterThan(idxTorso);
    expect(deepArc[0].lineWidth).toBeGreaterThanOrEqual(0.17 * 0.25 - 1e-6); // W*0.17 walker
    expect(brightArc[0].lineWidth).toBeGreaterThanOrEqual(0.095 * 0.25 - 1e-6); // W*0.095
    expect(deepArc[0].lineWidth).toBeGreaterThan(brightArc[0].lineWidth); // wide low-alpha fuzz
    expect(brightArc[0].lineWidth).toBeGreaterThanOrEqual(hotArc[0].lineWidth); // thin bright / hot

    // ---- halo bleed + 4 bleeding pools + 4 drips: deep halo -> pool -> mid + satellites -> tiny hot ----
    const halo = paintsOf(mp.main, 'fill', C_RED_DEEP);
    const pool = paintsOf(mp.main, 'fill', C_RED_POOL);
    const mid = paintsOf(mp.main, 'fill', C_RED_MID);
    const specks = paintsOf(mp.main, 'fill', C_RED_HOT);
    expect(halo.length).toBe(1);
    expect(pool.length).toBe(1);
    expect(mid.length).toBe(1);
    expect(specks.length).toBe(1);
    // soft deep-crimson bleed halo: 4 irregular one-quad crescents in ONE low-alpha fill path
    expect(halo[0].moves).toBe(4);
    expect(halo[0].curves).toBe(4);
    expect(halo[0].lines).toBe(0);
    expect(halo[0].arcs).toBe(0);
    expect(halo[0].alpha).toBeGreaterThanOrEqual(0.18);
    expect(halo[0].alpha).toBeLessThanOrEqual(0.4);
    // outer deep pool: 4 lobed pools (chest/maw/joint/back-flank) + 4 elongated drip/smear lobes
    expect(pool[0].moves).toBe(8);
    expect(pool[0].curves).toBe(21); // 4+2+2+3 pool lobes + 3+3+2+2 streak lobes
    expect(pool[0].lines).toBe(0);
    expect(pool[0].arcs).toBe(0);
    expect(pool[0].alpha).toBeGreaterThanOrEqual(0.45);
    // mid layer: 4 lobed cores + 4 drip cores + 12 detached satellite droplets (3/pool, moveTo each)
    expect(mid[0].moves).toBe(20); // 4 cores + 4 drips + 12 satellite moveTo starts
    expect(mid[0].curves).toBe(17); // 3+2+2+2 cores + 4x2 drip cores
    expect(mid[0].arcs, 'satellite droplets').toBe(12);
    expect(mid[0].lines).toBe(0);
    expect(mid[0].maxArc).toBeLessThan(0.05);
    // hot layer is only 2 tiny specks (ellipses; second starts with explicit moveTo)
    expect(specks[0].arcs).toBe(2);
    expect(specks[0].moves).toBe(1);
    expect(specks[0].maxArc).toBeLessThan(0.04);
    // halo is behind the pools; stacked alpha: halo < deep pool < mid < tiny hot specks
    const idxHalo = mp.main.paints.findIndex((p) => p === halo[0]);
    const idxPool = mp.main.paints.findIndex((p) => p === pool[0]);
    expect(idxHalo).toBeGreaterThan(idxTorso);
    expect(idxHalo).toBeLessThan(idxPool);
    expect(halo[0].alpha).toBeLessThan(pool[0].alpha);
    expect(pool[0].alpha).toBeLessThan(mid[0].alpha);
    expect(mid[0].alpha).toBeLessThan(specks[0].alpha);
    expect(pool[0].span).toBeGreaterThan(0.25);
    expect(mid[0].span).toBeGreaterThan(0.2);
    // exactly 7 crimson paints total (behind arc + 2 over strokes + halo + 3 patch fills)
    expect(mp.main.paints.filter((p) => CRIMSON_STYLES.has(p.style)).length).toBe(7);

    // ---- pulse (non-rm) vs static under reducedMotion ----
    const t1 = drawTracked(markedEnemy, markedVis, { time: 0.7 });
    const t2 = drawTracked(markedEnemy, markedVis, { time: 1.9 });
    const alphaOf = (p: TrackedPair, style: string): number =>
      p.main.paints.find((x) => x.style === style && x.kind === 'fill')?.alpha ?? 0;
    expect(alphaOf(t1, C_RED_POOL)).not.toBeCloseTo(alphaOf(t2, C_RED_POOL), 4);
    expect(alphaOf(t1, C_RED_MID)).not.toBeCloseTo(alphaOf(t2, C_RED_MID), 4);
    const rmVis = makeVis(markedEnemy, { reducedMotion: true });
    const rm1 = drawTracked(markedEnemy, rmVis, { time: 0.7, reducedMotion: true });
    const rm2 = drawTracked(markedEnemy, rmVis, { time: 2.9, reducedMotion: true });
    expect(rm1.main.sig.value).toBe(rm2.main.sig.value);

    // ---- unmarked: zero crimson/rose and zero stump maroon (all limbs intact) ----
    const unmarkedEnemy = makeEnemy({ id: unmarkedId, type: 'walker' });
    const up = drawTracked(unmarkedEnemy, makeVis(unmarkedEnemy), { time: 2.0 });
    expectClean(up);
    expect(hasCrimson(up.main)).toBe(false);
    for (const style of [
      C_RED_DEEP,
      C_RED_POOL,
      C_RED_MID,
      C_RED_BRIGHT,
      C_RED_HOT,
      C_STUMP,
      C_STUMP_DARK,
    ]) {
      expect(up.main.styles).not.toContain(style);
      expect(up.glow.styles).not.toContain(style);
    }
    expect(mp.glow.paints.some((p) => CRIMSON_STYLES.has(p.style))).toBe(false);
  });

  it('red marks: burning boosts crimson intensity; marked colossus p3 shows rose cavity veins + larger arcs', () => {
    const markedId = findMarkedId('walker', true);
    const cold = makeEnemy({ id: markedId, type: 'walker', burning: false });
    const burning = makeEnemy({ id: markedId, type: 'walker', burning: true });
    const pc = drawTracked(cold, makeVis(cold), { time: 2.2 });
    const pb = drawTracked(burning, makeVis(burning), { time: 2.2 });
    const poolAlpha = (p: TrackedPair): number =>
      p.main.paints.find((x) => x.kind === 'fill' && x.style === C_RED_POOL)?.alpha ?? 0;
    expect(poolAlpha(pb)).toBeGreaterThan(poolAlpha(pc));

    let colId = -1;
    for (let id = 1; id <= 80; id++) {
      if (isMarkedId(id, 'colossus')) {
        colId = id;
        break;
      }
    }
    expect(colId).toBeGreaterThan(0);
    const colEnemy = makeEnemy({ id: colId, type: 'colossus', bossPhase: 3, enraged: true });
    const cp = drawTracked(colEnemy, makeVis(colEnemy, { bossFlash: 0.7, roarTimer: 0.6 }), {
      time: 2.0,
    });
    expectClean(cp);
    // rose veins inside the dark torn cavity (extra C_RED_HOT stroke alongside the hot arc);
    // phase 3 adds a third branching vein (3 smooth curves, zero straight lines)
    const roseStrokes = paintsOf(cp.main, 'stroke', C_RED_HOT);
    expect(roseStrokes.length).toBe(2);
    const roseVeins = roseStrokes.find((p) => p.moves === 3 && p.curves === 3 && p.lines === 0);
    expect(roseVeins).toBeDefined();
    // phase 2 keeps 2 veins
    const colEnemy2 = makeEnemy({ id: colId, type: 'colossus', bossPhase: 2, enraged: true });
    const cp2 = drawTracked(colEnemy2, makeVis(colEnemy2, { bossFlash: 0.7, roarTimer: 0.6 }), {
      time: 2.0,
    });
    const rose2 = paintsOf(cp2.main, 'stroke', C_RED_HOT).find(
      (p) => p.moves === 2 && p.curves === 2 && p.lines === 0,
    );
    expect(rose2).toBeDefined();
    // larger partial arc batch: wider span + thicker stroke than the walker arc, still hugging torso
    const colBright = paintsOf(cp.main, 'stroke', C_RED_BRIGHT)[0];
    const walkerBright = paintsOf(pc.main, 'stroke', C_RED_BRIGHT)[0];
    expect(colBright.span).toBeGreaterThan(walkerBright.span * 1.5);
    expect(colBright.span).toBeLessThanOrEqual(2 * (0.62 * 1.05 + 0.1) + 0.1);
    expect(colBright.lineWidth).toBeGreaterThan(walkerBright.lineWidth * 1.5);
    expect(colBright.moves).toBe(3);
    expect(colBright.curves).toBe(3);
    expect(colBright.arcs).toBe(0);
    // boss also uses halo + 4 pools (chest/maw/joint/back-flank) + 4 drip/smear lobes + 12 satellites
    expect(paintsOf(cp.main, 'fill', C_RED_HOT)[0].arcs).toBe(2);
    expect(paintsOf(cp.main, 'fill', C_RED_HOT)[0].moves).toBe(1);
    expect(paintsOf(cp.main, 'fill', C_RED_DEEP).length).toBe(1); // halo bleed fill
    expect(paintsOf(cp.main, 'fill', C_RED_DEEP)[0].moves).toBe(4);
    expect(paintsOf(cp.main, 'fill', C_RED_POOL)[0].moves).toBe(8);
    expect(paintsOf(cp.main, 'fill', C_RED_POOL)[0].curves).toBe(21);
    expect(paintsOf(cp.main, 'fill', C_RED_MID)[0].moves).toBe(20); // 4 cores + 4 drips + 12 droplet moveTo
    expect(paintsOf(cp.main, 'fill', C_RED_MID)[0].curves).toBe(17);
    expect(paintsOf(cp.main, 'fill', C_RED_MID)[0].arcs).toBe(12);
  });

  it('actorScale: scales figure, ground shadow/halo and hit jitter, clamps invalid values', () => {
    const probe = (actorScale: number | undefined, hit = false) => {
      const enemy = makeEnemy({ id: 42, type: 'runner', hitFlash: hit ? 1 : 0 });
      const vis = makeVis(enemy, {
        time: 2.0,
        triggerHit: hit ? 1 : undefined,
        hitKick: hit ? 1 : 0,
      });
      const pair = makeTrackedPair();
      const cmd = makeCmd(pair.ctx, pair.glowCtx, { time: 2.0, actorScale });
      drawEnemyFigure(cmd, enemy, vis);
      expectClean(pair);
      const scales = pair.main.calls
        .filter((c) => c.name === 'scale')
        .map((c) => Math.abs(Number(c.args[0])));
      expect(scales.length).toBeGreaterThan(0);
      const firstTranslate = pair.main.calls.findIndex((c) => c.name === 'translate');
      const groundEllipses = pair.main.calls
        .slice(0, firstTranslate)
        .filter((c) => c.name === 'ellipse')
        .map((c) => Number(c.args[2]));
      expect(groundEllipses.length).toBeGreaterThanOrEqual(3);
      const translate = pair.main.calls[firstTranslate];
      const base = testProject(enemy.x, enemy.y, 0);
      const jx = Number(translate.args[0]) - base.x;
      const jy = Number(translate.args[1]) - base.y;
      return {
        maxScale: Math.max(...scales),
        shadowRx: groundEllipses[0],
        haloRx: Math.max(...groundEllipses.slice(1)),
        jitMag: Math.hypot(jx, jy),
      };
    };
    const base = probe(undefined);
    const one = probe(1);
    const scaled = probe(1.3);
    const nan = probe(Number.NaN);
    const zero = probe(0);
    const tiny = probe(0.01);
    const huge = probe(100);
    expect(base.maxScale).toBeGreaterThan(5);
    expect(one.maxScale).toBeCloseTo(base.maxScale, 4);
    expect(nan.maxScale).toBeCloseTo(base.maxScale, 4);
    expect(zero.maxScale).toBeCloseTo(base.maxScale, 4);
    expect(scaled.maxScale / base.maxScale).toBeCloseTo(1.3, 3);
    expect(scaled.shadowRx / base.shadowRx).toBeCloseTo(1.3, 3);
    expect(scaled.haloRx / base.haloRx).toBeCloseTo(1.3, 3);
    expect(base.haloRx).toBeLessThanOrEqual(64 * 0.46 + 1e-6);
    expect(scaled.haloRx).toBeLessThanOrEqual(64 * 1.3 * 0.46 + 1e-6);
    expect(tiny.maxScale / base.maxScale).toBeCloseTo(0.25, 3);
    expect(huge.maxScale / base.maxScale).toBeCloseTo(4, 3);
    const hitBase = probe(1, true);
    const hitScaled = probe(1.3, true);
    expect(hitBase.jitMag).toBeGreaterThan(0.2);
    expect(hitScaled.jitMag / hitBase.jitMag).toBeCloseTo(1.3, 3);
  });

  it('glow layer: thin, white-only, no crimson, cap alpha <= 0.9 and small path budget', () => {
    const states: Array<{ type: EnemyType; enemy: Partial<EnemyOpts>; vis?: VisOpts }> = [
      { type: 'walker', enemy: { id: findMarkedId('walker', true) } },
      { type: 'runner', enemy: { id: findMarkedId('runner', true) } },
      { type: 'brute', enemy: { id: findMarkedId('brute', true), burning: true, hitFlash: 0.8 } },
      {
        type: 'screamer',
        enemy: { id: findMarkedId('screamer', true) },
        vis: { screamActive: true, triggerScream: 1 },
      },
      { type: 'colossus', enemy: { id: 402, bossPhase: 3, enraged: true } },
      {
        type: 'walker',
        enemy: {
          id: 2500,
          variant: 'maimed',
          limbs: limbsOf(false, false, true, true),
          limbIntegrity: integrityOf(0, 0, 1, 1),
          burning: true,
          hasteTimer: 0.5,
        },
      },
      {
        type: 'walker',
        enemy: {
          id: 2501,
          variant: 'maimed',
          limbs: limbsOf(false, false, false, false),
          limbIntegrity: integrityOf(0, 0, 0, 0),
        },
      },
    ];
    for (const s of states) {
      const enemy = makeEnemy({ ...s.enemy, type: s.type });
      const vis = makeVis(enemy, s.vis);
      const pair = drawTracked(enemy, vis, { time: 2.0 });
      expectClean(pair);
      const glow = pair.glow;
      expect(glow.paints.length).toBeGreaterThanOrEqual(4);
      expect(glow.raw.stats.paths).toBeLessThanOrEqual(10);
      const fills = glow.paints.filter((p) => p.kind === 'fill');
      expect(fills.length).toBeLessThanOrEqual(10);
      for (const p of glow.paints) {
        expect(p.style, `${s.type} glow style`).toBe('#ffffff');
        expect(p.alpha).toBeLessThanOrEqual(0.9 + 1e-9);
        if (p.kind === 'stroke') expect(p.lineWidth).toBeLessThanOrEqual(0.25 + 1e-9);
        if (CRIMSON_STYLES.has(p.style)) throw new Error('crimson leaked into glow');
      }
      expect(glow.paints.some((p) => p.kind === 'fill' && p.alpha >= 0.8)).toBe(true);
      for (const forbidden of [C_UNDER, C_GAP, C_HEAT_BLEED, C_STIPPLE_DARK, C_STUMP]) {
        expect(glow.paints.some((p) => p.style === forbidden)).toBe(false);
      }
    }

    // Glow batching: calm walker uses ONE batched centerline stroke path (was 6 strokes/limbs),
    // and the whole glow pass stays at ~5 paths / <= 38 calls.
    const calm = makeEnemy({ id: 2599, type: 'walker' });
    const calmPair = drawTracked(calm, makeVis(calm), { time: 2.0 });
    expectClean(calmPair);
    expect(calmPair.glow.paints.filter((p) => p.kind === 'stroke').length).toBe(1);
    expect(calmPair.glow.raw.stats.paths).toBeLessThanOrEqual(5);
    expect(calmPair.glow.raw.stats.calls).toBeLessThanOrEqual(38);
  });

  it('glow crowd attenuation: stronger dimming for centerlines/halos, readable hot core', () => {
    const enemy = makeEnemy({ id: findMarkedId('walker', false), type: 'walker' });
    const open = drawTracked(enemy, makeVis(enemy, { crowd: 0, time: 2.0 }), { time: 2.0 });
    const dense = drawTracked(enemy, makeVis(enemy, { crowd: 1, time: 2.0 }), { time: 2.0 });
    expectClean(open);
    expectClean(dense);

    // centerline stroke: crowdDim = 1 - 0.68*crowd -> 0.32 at full crowd
    const strokeOf = (c: TrackedCanvas): PaintRec | undefined =>
      c.paints.find((p) => p.kind === 'stroke');
    const so = strokeOf(open.glow);
    const sd = strokeOf(dense.glow);
    expect(so).toBeDefined();
    expect(sd).toBeDefined();
    expect(sd!.alpha / so!.alpha).toBeCloseTo(1 - 0.68, 5);

    // mid halo fill (core*1.5 + folded head spot, arcs=2): haloAtt = 1 - 0.62*crowd -> 0.38
    const midOf = (c: TrackedCanvas): PaintRec | undefined =>
      c.paints.find((p) => p.kind === 'fill' && p.arcs === 2);
    const mo = midOf(open.glow);
    const md = midOf(dense.glow);
    expect(mo).toBeDefined();
    expect(md).toBeDefined();
    expect(md!.alpha / mo!.alpha).toBeCloseTo(1 - 0.62, 5);

    // hot core fill: coreAtt = 1 - 0.22*crowd -> 0.78, still readable (> 0.6) but below 0.8 cap
    const coreOf = (c: TrackedCanvas): PaintRec | undefined =>
      c.paints.find((p) => p.kind === 'fill' && p.arcs === 1 && p.alpha > 0.5);
    const co = coreOf(open.glow);
    const cd = coreOf(dense.glow);
    expect(co).toBeDefined();
    expect(cd).toBeDefined();
    expect(co!.alpha).toBeCloseTo(0.86, 5);
    expect(cd!.alpha / co!.alpha).toBeCloseTo(1 - 0.22, 5);
    expect(cd!.alpha).toBeGreaterThan(0.6);
    expect(cd!.alpha).toBeLessThan(0.8);
    expect(cd!.alpha).toBeGreaterThan(md!.alpha);
  });

  it('stress: 80 enemies across types/states for 5 frames stays fast with tight budget', () => {
    const count = 80;
    const types: EnemyType[] = ['walker', 'runner', 'brute', 'screamer', 'colossus'];
    const enemies: Enemy[] = [];
    const visList: EnemyVisualState[] = [];
    for (let i = 0; i < count; i++) {
      const type = types[i % types.length];
      const maimed = i % 3 === 0;
      const enemy = makeEnemy({
        id: 2000 + i,
        type,
        variant: maimed ? 'maimed' : 'normal',
        x: 1 + (i % 10) * 1.1,
        y: 1 + Math.floor(i / 10) * 1.1,
        radius: TYPE_RADIUS[type] * (0.9 + (i % 5) * 0.04),
        bossPhase: type === 'colossus' ? (((i % 3) + 1) as 1 | 2 | 3) : 1,
        limbs: maimed
          ? limbsOf(i % 2 === 0, i % 4 !== 0, i % 5 !== 0, i % 6 !== 0)
          : limbsOf(true, true, true, true),
        limbIntegrity: integrityOf(
          i % 4 === 0 ? 0.3 : 1,
          i % 5 === 0 ? 0.2 : 1,
          i % 6 === 0 ? 0.35 : 1,
          1,
        ),
        hitFlash: i % 7 === 0 ? 0.8 : 0,
        burning: i % 5 === 0,
        slowTimer: i % 6 === 0 ? 0.4 : 0,
        hasteTimer: i % 8 === 0 ? 0.4 : 0,
        moveState: i % 11 === 0 ? 'stunned' : i % 9 === 0 ? 'attacking' : 'moving',
        attackBarricadeId: i % 9 === 0 ? 5 : null,
        stunTimer: i % 11 === 0 ? 0.6 : 0,
      });
      enemies.push(enemy);
      visList.push(
        makeVis(enemy, { triggerScream: type === 'screamer' && i % 2 === 0 ? 1 : undefined }),
      );
    }

    const pair: FakeCanvasPair = createFakeCanvasPair();
    const t0 = performance.now();
    let frames = 0;
    for (let f = 0; f < 5; f++) {
      const time = 1 + f / 60;
      const dt = 1 / 60;
      for (let i = 0; i < count; i++) {
        const enemy = enemies[i];
        const vis = visList[i];
        const screamActive = enemy.type === 'screamer' && i % 2 === 0;
        vis.screamTimer = screamActive ? 0.8 : 0;
        const plan = decideRigPlan(enemy, screamActive);
        vis.plan = plan;
        vis.animator.update({
          time,
          dt,
          plan,
          reducedMotion: false,
          moving: enemy.moveState === 'moving',
          speedScale: 1,
          facing: i % 2 === 0 ? 1 : -1,
          hitFlash: enemy.hitFlash,
        });
        vis.animTime = time;
        vis.facing = i % 2 === 0 ? 1 : -1;
        const cmd = makeCmd(pair.ctx, pair.glowCtx, { time, dt, tilePx: 64 });
        drawEnemyFigure(cmd, enemy, vis);
      }
      frames++;
    }
    const elapsed = performance.now() - t0;
    const draws = count * frames;
    expect(pair.raw.balanced).toBe(true);
    expect(pair.rawGlow.balanced).toBe(true);
    expect(pair.raw.stats.save).toBe(pair.raw.stats.restore);
    expect(pair.rawGlow.stats.save).toBe(pair.rawGlow.stats.restore);
    expect(frames).toBe(5);
    expect(elapsed).toBeLessThan(1000);
    // R2 + red-coverage budget: fused torso hulls, 6-anchor batched limbs, batched texture/red ops,
    // batched glow centerlines, explicit moveTo subpath starts for dabs/droplets, enlarged 4 pools
    // + 4 drip/smear streaks + 12 satellites + one batched bleed-halo fill + longer/thicker arcs.
    // Was 410 / 36 paths before R2, 263 calls before the moveTo fix, 280.5 before red coverage passes.
    expect(pair.raw.stats.paths / draws).toBeLessThan(30);
    expect(pair.rawGlow.stats.paths / draws).toBeLessThan(8);
    expect(pair.raw.stats.calls / draws).toBeLessThan(305);
    expect(pair.rawGlow.stats.calls / draws).toBeLessThan(42);
    expect(pair.rawGlow.stats.paths).toBeLessThan(pair.raw.stats.paths);
  });
});
