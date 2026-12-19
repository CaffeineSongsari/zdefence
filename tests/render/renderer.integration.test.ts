/**
 * End-to-end integration tests for `GameRenderer` (World/Thermal render team).
 *
 * Pure Node: no jsdom. A lightweight fake DOM/canvas harness is installed on
 * `globalThis` (window, document.createElement('canvas'), ResizeObserver)
 * before the renderer module is dynamically imported. Every context records
 * save/restore balance, paint calls, text, drawImage and non-finite geometry.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  ABILITY_DEFS,
  BASE_CENTER,
  DEFENDER_ANCHORS,
  ENEMIES,
  GRID_H,
  GRID_W,
  getBarricadeMaxHp,
  getCoreMaxHp,
} from '../../src/game/config';
import {
  SPAWN_POINTS,
  TOWER_PADS,
  getTileKind,
  isBarricadeBuildableCell,
} from '../../src/game/map';
import type {
  Barricade,
  BarricadeTier,
  BaseTrack,
  CellCoord,
  DamageKind,
  Enemy,
  EnemyType,
  GameEvent,
  GamePhase,
  GameState,
  LimbId,
  LimbSet,
  PathPreview,
  RenderEffects,
  RenderOverlay,
  Tower,
  TowerLevel,
  TowerType,
  Vec2,
  WaveRuntime,
} from '../../src/game/types';
import { createProjection, type Projection } from '../../src/render/projection';
import { THERMAL, hexToRgb } from '../../src/render/palette';
import { computeReticleLayout, desiredReticleCenter, ENEMY_TAGS, selectPriorityTarget } from '../../src/render/reticle';
import { ACTOR_SCALE, SHOWCASE_COUNT, createShowcaseHorde } from '../../src/render/showcase';

/* ------------------------------------------------------------------ */
/* Fake 2D context / canvas / DOM harness                              */
/* ------------------------------------------------------------------ */

class FakeGradient {
  readonly stops: Array<{ offset: number; color: string }> = [];
  addColorStop(offset: number, color: string): void {
    this.stops.push({ offset, color });
  }
}

const SNAPSHOT_KEYS = [
  'fillStyle',
  'strokeStyle',
  'lineWidth',
  'lineCap',
  'lineJoin',
  'miterLimit',
  'globalAlpha',
  'globalCompositeOperation',
  'font',
  'textAlign',
  'textBaseline',
  'imageSmoothingEnabled',
  'imageSmoothingQuality',
  'lineDashOffset',
  'shadowColor',
  'shadowOffsetX',
  'shadowOffsetY',
  'letterSpacing',
  'wordSpacing',
  '_filter',
  '_shadowBlur',
] as const;

class FakeCtx {
  canvas: FakeCanvas | null = null;

  /* style / paint state (snapshotted by save/restore) */
  fillStyle: string | CanvasGradient | CanvasPattern = '#000000';
  strokeStyle: string | CanvasGradient | CanvasPattern = '#000000';
  lineWidth = 1;
  lineCap: CanvasLineCap = 'butt';
  lineJoin: CanvasLineJoin = 'miter';
  miterLimit = 10;
  globalAlpha = 1;
  globalCompositeOperation = 'source-over';
  font = '10px sans-serif';
  textAlign: CanvasTextAlign = 'start';
  textBaseline: CanvasTextBaseline = 'alphabetic';
  imageSmoothingEnabled = true;
  imageSmoothingQuality: ImageSmoothingQuality = 'low';
  lineDashOffset = 0;
  shadowColor = 'rgba(0, 0, 0, 0)';
  shadowOffsetX = 0;
  shadowOffsetY = 0;
  letterSpacing = '0px';
  wordSpacing = '0px';
  private _filter = 'none';
  private _shadowBlur = 0;
  dash: number[] = [];

  /* bookkeeping */
  stack: Array<Record<string, unknown>> = [];
  maxDepth = 0;
  saveCount = 0;
  restoreCount = 0;
  calls = 0;
  fills = 0;
  strokes = 0;
  fillRectCount = 0;
  fillTextCount = 0;
  drawImageCount = 0;
  setTransformCount = 0;
  clearRectCount = 0;
  moveToCount = 0;
  lineToCount = 0;
  arcCount = 0;
  clipCount = 0;
  rectCount = 0;
  translateCount = 0;
  fillTextCalls: string[] = [];
  drawImageCalls: unknown[][] = [];
  setTransformCalls: Array<[number, number, number, number, number, number]> = [];

  /* opt-in paint tracing (enabled only while recording overlay passes) */
  recordStyles = false;
  styleLog: Array<{ op: 'fill' | 'stroke'; style: string; lineWidth: number }> = [];
  recordMoves = false;
  movePoints: Array<{ x: number; y: number }> = [];
  recordRects = false;
  rectCalls: Array<[number, number, number, number]> = [];
  recordArcs = false;
  arcCalls: Array<[number, number, number]> = [];
  violations: string[] = [];
  nonFinite: string[] = [];

  get balanced(): boolean {
    return this.stack.length === 0;
  }
  get saveDepth(): number {
    return this.stack.length;
  }

  /* forbidden APIs: assigning these records a violation instead of hiding it */
  get filter(): string {
    return this._filter;
  }
  set filter(v: string) {
    this._filter = v;
    if (v && v !== 'none') this.violations.push(`ctx.filter=${String(v)}`);
  }
  get shadowBlur(): number {
    return this._shadowBlur;
  }
  set shadowBlur(v: number) {
    this._shadowBlur = v;
    if (v) this.violations.push(`ctx.shadowBlur=${String(v)}`);
  }

  private snapshot(): Record<string, unknown> {
    const snap: Record<string, unknown> = { __dash: this.dash.slice() };
    for (const key of SNAPSHOT_KEYS) {
      snap[key] = (this as unknown as Record<string, unknown>)[key];
    }
    return snap;
  }

  private checkNums(name: string, args: readonly unknown[]): void {
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i];
      if (typeof a === 'number' && !Number.isFinite(a)) {
        if (this.nonFinite.length < 12) this.nonFinite.push(`${name}(${args.map(String).join(',')})`);
        break;
      }
    }
  }

  private bad(name: string, args: readonly unknown[], test: boolean): void {
    this.checkNums(name, args);
    if (test && this.violations.length < 12) this.violations.push(`${name}(${args.map(String).join(',')})`);
  }

  save(): void {
    this.calls += 1;
    this.saveCount += 1;
    this.stack.push(this.snapshot());
    if (this.stack.length > this.maxDepth) this.maxDepth = this.stack.length;
  }

  restore(): void {
    this.calls += 1;
    this.restoreCount += 1;
    const top = this.stack.pop();
    if (!top) {
      this.violations.push('restore without save');
      return;
    }
    const { __dash, ...rest } = top;
    Object.assign(this, rest);
    this.dash = Array.isArray(__dash) ? (__dash as number[]).slice() : [];
  }

  translate(x: number, y: number): void {
    this.calls += 1;
    this.translateCount += 1;
    this.checkNums('translate', [x, y]);
  }
  rotate(a: number): void {
    this.calls += 1;
    this.checkNums('rotate', [a]);
  }
  scale(x: number, y: number): void {
    this.calls += 1;
    this.checkNums('scale', [x, y]);
  }
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void {
    this.calls += 1;
    this.checkNums('setTransform', [a, b, c, d, e, f]);
    this.setTransformCount += 1;
    this.setTransformCalls.push([a, b, c, d, e, f]);
  }
  transform(a: number, b: number, c: number, d: number, e: number, f: number): void {
    this.calls += 1;
    this.checkNums('transform', [a, b, c, d, e, f]);
  }
  resetTransform(): void {
    this.calls += 1;
  }
  beginPath(): void {
    this.calls += 1;
  }
  closePath(): void {
    this.calls += 1;
  }
  moveTo(x: number, y: number): void {
    this.calls += 1;
    this.moveToCount += 1;
    if (this.recordMoves) this.movePoints.push({ x, y });
    this.checkNums('moveTo', [x, y]);
  }
  lineTo(x: number, y: number): void {
    this.calls += 1;
    this.lineToCount += 1;
    this.checkNums('lineTo', [x, y]);
  }
  quadraticCurveTo(a: number, b: number, c: number, d: number): void {
    this.calls += 1;
    this.checkNums('quadraticCurveTo', [a, b, c, d]);
  }
  bezierCurveTo(a: number, b: number, c: number, d: number, e: number, f: number): void {
    this.calls += 1;
    this.checkNums('bezierCurveTo', [a, b, c, d, e, f]);
  }
  arc(x: number, y: number, r: number, s: number, e: number, ccw?: boolean): void {
    this.calls += 1;
    this.arcCount += 1;
    if (this.recordArcs) this.arcCalls.push([x, y, r]);
    this.bad('arc', [x, y, r, s, e], !(r >= 0));
  }
  ellipse(
    x: number,
    y: number,
    rx: number,
    ry: number,
    rot: number,
    s: number,
    e: number,
    ccw?: boolean,
  ): void {
    this.calls += 1;
    this.bad('ellipse', [x, y, rx, ry, rot, s, e], !(rx >= 0) || !(ry >= 0));
  }
  rect(x: number, y: number, w: number, h: number): void {
    this.calls += 1;
    this.rectCount += 1;
    if (this.recordRects) this.rectCalls.push([x, y, w, h]);
    this.checkNums('rect', [x, y, w, h]);
  }
  roundRect(x: number, y: number, w: number, h: number, radii?: unknown): void {
    this.calls += 1;
    this.checkNums('roundRect', [x, y, w, h]);
  }
  fill(): void {
    this.calls += 1;
    this.fills += 1;
    if (this.recordStyles) {
      this.styleLog.push({ op: 'fill', style: String(this.fillStyle), lineWidth: this.lineWidth });
    }
  }
  stroke(): void {
    this.calls += 1;
    this.strokes += 1;
    if (this.recordStyles) {
      this.styleLog.push({ op: 'stroke', style: String(this.strokeStyle), lineWidth: this.lineWidth });
    }
  }
  clip(): void {
    this.calls += 1;
    this.clipCount += 1;
  }
  fillRect(x: number, y: number, w: number, h: number): void {
    this.calls += 1;
    this.fills += 1;
    this.fillRectCount += 1;
    this.checkNums('fillRect', [x, y, w, h]);
  }
  strokeRect(x: number, y: number, w: number, h: number): void {
    this.calls += 1;
    this.strokes += 1;
    this.checkNums('strokeRect', [x, y, w, h]);
  }
  clearRect(x: number, y: number, w: number, h: number): void {
    this.calls += 1;
    this.clearRectCount += 1;
    this.checkNums('clearRect', [x, y, w, h]);
  }
  fillText(text: string, x: number, y: number, maxWidth?: number): void {
    this.calls += 1;
    this.fillTextCount += 1;
    this.fillTextCalls.push(String(text));
    this.checkNums('fillText', [x, y]);
  }
  strokeText(text: string, x: number, y: number, maxWidth?: number): void {
    this.calls += 1;
    this.checkNums('strokeText', [x, y]);
  }
  measureText(text: string): { width: number } {
    this.calls += 1;
    return { width: String(text).length * 6 };
  }
  drawImage(image: unknown, ...args: unknown[]): void {
    this.calls += 1;
    this.drawImageCount += 1;
    this.checkNums('drawImage', args);
    this.drawImageCalls.push([image, ...args]);
  }
  createLinearGradient(x0: number, y0: number, x1: number, y1: number): CanvasGradient {
    this.calls += 1;
    this.checkNums('createLinearGradient', [x0, y0, x1, y1]);
    return new FakeGradient() as unknown as CanvasGradient;
  }
  createRadialGradient(x0: number, y0: number, r0: number, x1: number, y1: number, r1: number): CanvasGradient {
    this.calls += 1;
    this.checkNums('createRadialGradient', [x0, y0, r0, x1, y1, r1]);
    return new FakeGradient() as unknown as CanvasGradient;
  }
  createPattern(_image: unknown, _repetition: string | null): CanvasPattern | null {
    this.calls += 1;
    return {} as CanvasPattern;
  }
  setLineDash(segments: Iterable<number>): void {
    this.calls += 1;
    this.dash = Array.from(segments ?? []);
  }
  getLineDash(): number[] {
    this.calls += 1;
    return this.dash.slice();
  }
}

/**
 * Wrap a FakeCtx in a Proxy so unknown method names resolve to a no-op
 * function (resilient to new ctx APIs) and unknown props are harmless.
 */
function wrapCtx(raw: FakeCtx): CanvasRenderingContext2D {
  const bound = new Map<PropertyKey, unknown>();
  const noop = (..._args: unknown[]): undefined => undefined;
  const proxy = new Proxy(raw as unknown as Record<PropertyKey, unknown>, {
    get(target, key) {
      if (typeof key === 'symbol') return Reflect.get(target, key, target);
      if (key === 'then' || key === 'toJSON') return undefined;
      if (key in target) {
        const value = Reflect.get(target, key, target);
        if (typeof value === 'function') {
          let b = bound.get(key);
          if (!b) {
            b = (value as (...a: unknown[]) => unknown).bind(target);
            bound.set(key, b);
          }
          return b;
        }
        return value;
      }
      return noop;
    },
    set(target, key, value) {
      return Reflect.set(target, key, value, target);
    },
  });
  return proxy as unknown as CanvasRenderingContext2D;
}

class FakeCanvas {
  width = 0;
  height = 0;
  rect = { left: 0, top: 0, width: 1280, height: 720 };
  clientWidth = 1280;
  clientHeight = 720;
  raw: FakeCtx | null = null;
  ctx: CanvasRenderingContext2D | null = null;
  contextKinds: string[] = [];

  getContext(kind: string): unknown {
    this.contextKinds.push(kind);
    if (kind !== '2d') return null;
    if (!this.ctx) {
      const raw = new FakeCtx();
      raw.canvas = this;
      this.raw = raw;
      this.ctx = wrapCtx(raw);
    }
    return this.ctx;
  }

  setRect(left: number, top: number, width: number, height: number): void {
    this.rect = { left, top, width, height };
    this.clientWidth = width;
    this.clientHeight = height;
  }

  getBoundingClientRect(): {
    left: number;
    top: number;
    width: number;
    height: number;
    right: number;
    bottom: number;
    x: number;
    y: number;
  } {
    const r = this.rect;
    return {
      left: r.left,
      top: r.top,
      width: r.width,
      height: r.height,
      right: r.left + r.width,
      bottom: r.top + r.height,
      x: r.left,
      y: r.top,
    };
  }
}

interface WindowStub {
  devicePixelRatio: number;
  innerWidth: number;
  innerHeight: number;
  addEventListener(type: string, listener: unknown): void;
  removeEventListener(type: string, listener: unknown): void;
}

const G = globalThis as unknown as Record<string, unknown>;
const GLOBAL_KEYS = ['window', 'document', 'ResizeObserver'] as const;
let savedGlobals: Array<{ key: string; existed: boolean; value: unknown }> = [];

const createdCanvases: FakeCanvas[] = [];
const resizeObservers: FakeResizeObserver[] = [];
const windowListeners = new Map<string, Set<unknown>>();
let fakeWindow: WindowStub;

class FakeResizeObserver {
  readonly targets: unknown[] = [];
  disconnected = false;
  constructor(readonly callback: ResizeObserverCallback) {
    resizeObservers.push(this);
  }
  observe(target: unknown): void {
    this.targets.push(target);
  }
  unobserve(_target: unknown): void {
    /* noop */
  }
  disconnect(): void {
    this.disconnected = true;
  }
  trigger(): void {
    this.callback([], this as unknown as ResizeObserver);
  }
}

function listenerCount(type: string): number {
  return windowListeners.get(type)?.size ?? 0;
}

function fireWindowEvent(type: string): void {
  const set = windowListeners.get(type);
  if (!set) return;
  for (const listener of Array.from(set)) {
    if (typeof listener === 'function') {
      (listener as (ev: { type: string }) => void)({ type });
    } else if (listener && typeof (listener as { handleEvent?: unknown }).handleEvent === 'function') {
      (listener as { handleEvent: (ev: { type: string }) => void }).handleEvent({ type });
    }
  }
}

let GameRendererClass: typeof import('../../src/render/renderer').GameRenderer;
let RENDERER_LAYER_ORDER: readonly string[] = [];
type RendererInstance = InstanceType<typeof GameRendererClass>;

interface TestRenderer {
  renderer: RendererInstance;
  canvas: FakeCanvas;
  main: FakeCtx;
  ro: FakeResizeObserver;
}

const activeRenderers: TestRenderer[] = [];

beforeAll(async () => {
  savedGlobals = GLOBAL_KEYS.map((key) => ({ key, existed: key in G, value: G[key] }));

  fakeWindow = {
    devicePixelRatio: 1,
    innerWidth: 1280,
    innerHeight: 720,
    addEventListener(type: string, listener: unknown): void {
      if (!listener) return;
      let set = windowListeners.get(type);
      if (!set) {
        set = new Set<unknown>();
        windowListeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type: string, listener: unknown): void {
      windowListeners.get(type)?.delete(listener);
    },
  };

  G.window = fakeWindow;
  G.document = {
    createElement(tag: string): unknown {
      if (tag === 'canvas') {
        const c = new FakeCanvas();
        createdCanvases.push(c);
        return c;
      }
      return { tagName: String(tag).toUpperCase(), style: {} };
    },
  };
  G.ResizeObserver = FakeResizeObserver;

  const mod = await import('../../src/render/renderer');
  GameRendererClass = mod.GameRenderer;
  RENDERER_LAYER_ORDER = [...mod.RENDERER_LAYER_ORDER];
});

afterEach(() => {
  for (const entry of activeRenderers.splice(0)) {
    try {
      entry.renderer.dispose();
    } catch {
      /* individual tests may already have disposed it */
    }
  }
  fakeWindow.devicePixelRatio = 1;
  windowListeners.clear();
  createdCanvases.length = 0;
  resizeObservers.length = 0;
});

afterAll(() => {
  for (const { key, existed, value } of savedGlobals) {
    if (existed) G[key] = value;
    else delete G[key];
  }
  savedGlobals = [];
});

function makeRenderer(opts: { width?: number; height?: number; dpr?: number; left?: number; top?: number } = {}): TestRenderer {
  const { width = 1280, height = 720, dpr = 1, left = 0, top = 0 } = opts;
  fakeWindow.devicePixelRatio = dpr;
  const canvas = new FakeCanvas();
  canvas.setRect(left, top, width, height);
  const roBefore = resizeObservers.length;
  const renderer = new GameRendererClass(canvas as unknown as HTMLCanvasElement);
  const main = canvas.raw;
  if (!main) throw new Error('GameRenderer did not request a 2d context for the canvas');
  const ro =
    resizeObservers.length > roBefore
      ? resizeObservers[resizeObservers.length - 1]
      : (null as unknown as FakeResizeObserver);
  const entry: TestRenderer = { renderer, canvas, main, ro };
  activeRenderers.push(entry);
  return entry;
}

function resizeViaObserver(t: TestRenderer, width: number, height: number, left?: number, top?: number): void {
  t.canvas.setRect(left ?? t.canvas.rect.left, top ?? t.canvas.rect.top, width, height);
  t.ro.trigger();
}

function offscreenWithCtx(): FakeCanvas[] {
  return createdCanvases.filter((c) => c.raw !== null);
}

function expectOffscreenBalanced(): void {
  const offscreens = offscreenWithCtx();
  expect(offscreens.length, 'expected offscreen canvases (terrain/decals/glow/overlay/noise)').toBeGreaterThan(0);
  for (const c of offscreens) {
    const raw = c.raw as FakeCtx;
    expect(raw.violations, `offscreen violations (${raw.violations.join('; ')})`).toEqual([]);
    expect(raw.nonFinite, `offscreen non-finite (${raw.nonFinite.join('; ')})`).toEqual([]);
    expect(raw.stack.length, 'offscreen save/restore depth').toBe(0);
  }
}

/** Render one frame and assert save/restore balance, paint work and finite geometry. */
function renderFrame(
  t: TestRenderer,
  state: GameState,
  overlay: RenderOverlay,
  time: number,
  dt: number,
  opts: { checkOffscreen?: boolean } = {},
): void {
  const beforeTransforms = t.main.setTransformCount;
  const beforeDrawImages = t.main.drawImageCount;
  let error: unknown = null;
  try {
    t.renderer.render(state, overlay, time, dt);
  } catch (e) {
    error = e;
  }
  expect(error, `render threw: ${error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error)}`).toBeNull();
  expect(t.main.stack.length, 'main ctx save/restore imbalance').toBe(0);
  expect(t.main.violations, 'main ctx violations').toEqual([]);
  expect(t.main.nonFinite, 'non-finite coordinates/values').toEqual([]);
  expect(t.main.setTransformCount, 'setTransform should run every frame').toBeGreaterThan(beforeTransforms);
  expect(t.main.drawImageCount, 'drawImage should run every frame').toBeGreaterThan(beforeDrawImages);
  if (opts.checkOffscreen !== false) expectOffscreenBalanced();
}

/* ------------------------------------------------------------------ */
/* Fixtures: thorough game states                                      */
/* ------------------------------------------------------------------ */

const ALL_LIMBS: LimbSet = { leftArm: true, rightArm: true, leftLeg: true, rightLeg: true };
const NO_LEGS: LimbSet = { leftArm: true, rightArm: true, leftLeg: false, rightLeg: false };
const NO_LIMBS: LimbSet = { leftArm: false, rightArm: false, leftLeg: false, rightLeg: false };
const ONE_LEG: LimbSet = { leftArm: true, rightArm: true, leftLeg: true, rightLeg: false };
const ONE_ARM: LimbSet = { leftArm: false, rightArm: true, leftLeg: true, rightLeg: true };

function integrityFor(limbs: LimbSet, present = 1): Record<LimbId, number> {
  return {
    leftArm: limbs.leftArm ? present : 0,
    rightArm: limbs.rightArm ? present : 0,
    leftLeg: limbs.leftLeg ? present : 0,
    rightLeg: limbs.rightLeg ? present : 0,
  };
}

const ROAD_CELLS: CellCoord[] = [];
const BARRICADE_VALID_CELLS: CellCoord[] = [];
const TOWER_VALID_CELLS: CellCoord[] = TOWER_PADS.map((p) => ({ x: p.cell.x, y: p.cell.y }));
let blockedCell: CellCoord | null = null;
let protectedCell: CellCoord | null = null;
for (let y = 0; y < GRID_H; y += 1) {
  for (let x = 0; x < GRID_W; x += 1) {
    const kind = getTileKind(x, y);
    if (isBarricadeBuildableCell(x, y)) {
      ROAD_CELLS.push({ x, y });
      BARRICADE_VALID_CELLS.push({ x, y });
    }
    if (kind === 'blocked' && blockedCell === null) blockedCell = { x, y };
    if (kind === 'protected' && protectedCell === null) protectedCell = { x, y };
  }
}
if (blockedCell === null || protectedCell === null || ROAD_CELLS.length < 10) {
  throw new Error('map fixture missing blocked / protected / road cells');
}
const BLOCKED_CELL: CellCoord = blockedCell;
const PROTECTED_CELL: CellCoord = protectedCell;

function makeEnemy(id: number, type: EnemyType, x: number, y: number, partial: Partial<Enemy> = {}): Enemy {
  const def = ENEMIES[type];
  const limbs = partial.limbs ? { ...partial.limbs } : { ...ALL_LIMBS };
  return {
    id,
    type,
    variant: 'normal',
    x,
    y,
    hp: def.hp,
    maxHp: def.hp,
    speed: def.speed,
    radius: def.radius,
    moveState: 'moving',
    attackBarricadeId: null,
    attackTimer: 0,
    stunTimer: 0,
    slowTimer: 0,
    slowFactor: 0,
    hasteTimer: 0,
    hasteFactor: 0,
    enraged: false,
    bossPhase: 1,
    hitFlash: 0,
    burning: false,
    ...partial,
    limbs,
    limbIntegrity: partial.limbIntegrity ?? integrityFor(limbs),
  };
}

function makeBarricade(
  id: number,
  tier: BarricadeTier,
  cell: CellCoord,
  hpRatio: number,
  fortify = 0,
  totalInvested = 50,
): Barricade {
  const maxHp = getBarricadeMaxHp(tier, fortify);
  return {
    id,
    tier,
    cell: { x: cell.x, y: cell.y },
    x: cell.x + 0.5,
    y: cell.y + 0.5,
    hp: Math.max(0, Math.min(maxHp, maxHp * hpRatio)),
    maxHp,
    totalInvested,
  };
}

function makeTower(
  id: number,
  type: TowerType,
  level: TowerLevel,
  padIndex: number,
  angle: number,
  partial: Partial<Tower> = {},
): Tower {
  const pad = TOWER_PADS[padIndex % TOWER_PADS.length];
  return {
    id,
    type,
    level,
    padIndex: pad.index,
    cell: { x: pad.cell.x, y: pad.cell.y },
    x: pad.x,
    y: pad.y,
    cooldown: 0.3,
    targetId: null,
    angle,
    ramp: 0,
    totalInvested: 60,
    ...partial,
  };
}

/** 3 tower types × Lv1..4 (12 towers across the 10 pads). */
function makeAllTowers(): Tower[] {
  const towers: Tower[] = [];
  const types: readonly TowerType[] = ['pistol', 'mg', 'grenade'];
  const levels: readonly TowerLevel[] = [1, 2, 3, 4];
  let id = 100;
  let i = 0;
  for (const type of types) {
    for (const level of levels) {
      const angle = -Math.PI + (i / 12) * Math.PI * 2;
      towers.push(
        makeTower(id, type, level, i % TOWER_PADS.length, angle, {
          ramp: type === 'mg' ? (level === 4 ? 0.82 : 0.3) : 0,
          cooldown: 0.6 - level * 0.08,
          targetId: i % 3 === 0 ? 1 : null,
          totalInvested: 60 + (level - 1) * 90,
        }),
      );
      id += 1;
      i += 1;
    }
  }
  return towers;
}

function makeWaveRuntime(wave: number, killed: number, breached: number, total: number): WaveRuntime {
  return {
    wave,
    name: `웨이브 ${wave}`,
    isBoss: wave % 4 === 0,
    entries: [
      { at: 0, type: 'walker', variant: 'normal', hpMultiplier: 1, speedMultiplier: 1, rewardMultiplier: 1 },
      {
        at: 1.5,
        type: 'runner',
        variant: 'maimed',
        limbs: { ...ONE_LEG },
        hpMultiplier: 1.1,
        speedMultiplier: 1.1,
        rewardMultiplier: 1,
      },
    ],
    nextIndex: 1,
    elapsed: 12.5,
    total,
    killed,
    breached,
  };
}

function emptyState(phase: GamePhase = 'combat', partial: Partial<GameState> = {}): GameState {
  return {
    phase,
    endless: false,
    wave: phase === 'prep' ? 2 : 1,
    scrap: 220,
    base: { hp: 100, maxHp: 100, levels: { fortify: 0, armory: 0, survivors: 0 } },
    barricades: [],
    towers: [],
    enemies: [],
    projectiles: [],
    heatZones: [],
    abilities: { cooldown: { flare: 0, overdrive: 0 }, overdriveTimer: 0 },
    waveRuntime: null,
    stats: { kills: 0, scrapEarned: 0, barricadesLost: 0, enemiesBreached: 0, timePlayed: 0 },
    seed: 1,
    rngState: 1,
    nextId: 1,
    totalTime: 0,
    ...partial,
  };
}

function makeThoroughCombatState(partial: Partial<GameState> = {}): GameState {
  const fortify = 2;
  const levels: Record<BaseTrack, number> = { fortify, armory: 3, survivors: 3 };
  const maxHp = getCoreMaxHp(levels); // 140
  const barricades: Barricade[] = [
    makeBarricade(1, 1, ROAD_CELLS[0], 1.0, fortify, 20), // full
    makeBarricade(2, 2, ROAD_CELLS[1], 0.55, fortify, 55), // stage 1 (cracks)
    makeBarricade(3, 3, ROAD_CELLS[2], 0.32, fortify, 125), // stage 2 (heavy)
    makeBarricade(4, 4, ROAD_CELLS[3], 0.09, fortify, 255), // stage 3 (near collapse)
    makeBarricade(5, 4, ROAD_CELLS[4], 0.004, fortify, 255), // almost destroyed
    makeBarricade(6, 2, ROAD_CELLS[5], 0.0, fortify, 55), // hp 0 edge case
  ];
  const towers = makeAllTowers();

  const enemies: Enemy[] = [
    makeEnemy(1, 'walker', 4.2, 2.5, { hp: 30, hitFlash: 0.4 }),
    makeEnemy(2, 'runner', 6.4, 5.3, { hp: 18, hitFlash: 0.9 }),
    makeEnemy(3, 'brute', 7.1, 3.6, {
      variant: 'maimed',
      limbs: { ...ONE_ARM },
      hp: 140,
      speed: ENEMIES.brute.speed,
      moveState: 'attacking',
      attackBarricadeId: 2,
      attackTimer: 0.4,
    }),
    makeEnemy(4, 'brute', 8.3, 6.2, { hp: 50, enraged: true }), // <= 30% enraged
    makeEnemy(5, 'screamer', 5.6, 6.5, { hp: 60, hasteTimer: 1.4, hasteFactor: 0.3 }),
    makeEnemy(6, 'colossus', 8.6, 4.2, { hp: 520, bossPhase: 2, enraged: true }),
    makeEnemy(7, 'colossus', 9.4, 5.6, { hp: 210, bossPhase: 3, enraged: true }),
    // crawling (both legs severed, still moving)
    makeEnemy(8, 'walker', 3.6, 7.3, { hp: 12, limbs: { ...NO_LEGS }, speed: 0.35 }),
    makeEnemy(9, 'walker', 2.8, 5.2, { variant: 'maimed', hp: 8, limbs: { ...NO_LIMBS }, speed: 0.35 }),
    makeEnemy(10, 'walker', 4.8, 4.4, { hp: 20, limbs: { ...ONE_LEG }, speed: 0.65 }),
    makeEnemy(11, 'screamer', 6.9, 2.2, { hp: 40, moveState: 'stunned', stunTimer: 1.6 }),
    makeEnemy(12, 'walker', 5.4, 3.3, {
      hp: 25,
      moveState: 'attacking',
      attackBarricadeId: 1,
      attackTimer: 0.2,
    }),
    makeEnemy(13, 'runner', 7.8, 7.1, {
      hp: 11,
      slowTimer: 0.8,
      slowFactor: 0.3,
      burning: true,
    }),
    makeEnemy(14, 'walker', 9.8, 2.4, {
      variant: 'maimed',
      hp: 30,
      limbs: { ...NO_LIMBS },
      burning: true,
      moveState: 'moving',
    }),
    makeEnemy(15, 'walker', SPAWN_POINTS[0].x, SPAWN_POINTS[0].y, { hp: 46 }),
  ];

  const grenade3 = towers.find((t) => t.type === 'grenade' && t.level === 3) ?? towers[8];
  const grenade4 = towers.find((t) => t.type === 'grenade' && t.level === 4) ?? towers[11];

  return emptyState('combat', {
    wave: 8,
    scrap: 180,
    base: { hp: Math.round(maxHp * 0.32), maxHp, levels }, // crisis (< 0.35)
    barricades,
    towers,
    enemies,
    projectiles: [
      {
        id: 30,
        kind: 'grenade',
        sourceTowerId: grenade3.id,
        towerLevel: 3,
        fromX: grenade3.x,
        fromY: grenade3.y,
        toX: 5.5,
        toY: 4.5,
        x: 8.2,
        y: 3.4,
        elapsed: 0.35,
        duration: 0.75,
      },
      {
        id: 31,
        kind: 'grenade',
        sourceTowerId: grenade4.id,
        towerLevel: 4,
        fromX: grenade4.x,
        fromY: grenade4.y,
        toX: 4.5,
        toY: 6.5,
        x: 6.8,
        y: 4.8,
        elapsed: 0.6,
        duration: 0.8,
      },
    ],
    heatZones: [
      { id: 40, x: 5.5, y: 4.5, radius: 1.2, remaining: 1.2, totalDuration: 2.5, dps: 14, sourceLevel: 3 },
      { id: 41, x: 4.6, y: 6.4, radius: 1.4, remaining: 2.4, totalDuration: 3, dps: 18, sourceLevel: 4 },
      { id: 42, x: 6.5, y: 5.5, radius: 1.4, remaining: 0.04, totalDuration: 3, dps: 18, sourceLevel: 4 },
    ],
    abilities: { cooldown: { flare: 12.5, overdrive: 30 }, overdriveTimer: 3.4 },
    waveRuntime: makeWaveRuntime(8, 14, 1, 26),
    stats: { kills: 14, scrapEarned: 140, barricadesLost: 1, enemiesBreached: 1, timePlayed: 42.5 },
    seed: 12345,
    rngState: 67890,
    nextId: 200,
    totalTime: 42.5,
    ...partial,
  });
}

function makeThoroughPrepState(partial: Partial<GameState> = {}): GameState {
  const levels: Record<BaseTrack, number> = { fortify: 3, armory: 3, survivors: 3 };
  const maxHp = getCoreMaxHp(levels); // 160
  return emptyState('prep', {
    wave: 5,
    scrap: 260,
    base: { hp: maxHp, maxHp, levels },
    barricades: [
      makeBarricade(1, 1, ROAD_CELLS[0], 1.0, 3, 20),
      makeBarricade(2, 2, ROAD_CELLS[1], 0.6, 3, 55),
      makeBarricade(3, 3, ROAD_CELLS[2], 0.35, 3, 125),
      makeBarricade(4, 4, ROAD_CELLS[3], 0.2, 3, 255),
    ],
    towers: makeAllTowers(),
    waveRuntime: null,
    stats: { kills: 31, scrapEarned: 420, barricadesLost: 0, enemiesBreached: 0, timePlayed: 95.2 },
    seed: 4242,
    rngState: 999,
    nextId: 100,
    totalTime: 95.2,
    ...partial,
  });
}

/* ------------------------------------------------------------------ */
/* Overlay / event fixtures                                            */
/* ------------------------------------------------------------------ */

const DEFAULT_EFFECTS: RenderEffects = { grain: true, shake: true, reducedMotion: false };

function makeOverlay(partial: Partial<RenderOverlay> = {}): RenderOverlay {
  const { effects, ...rest } = partial;
  return {
    activeTool: null,
    activeAbility: null,
    hoverCell: null,
    pointerWorld: null,
    selected: null,
    validCells: [],
    pathPreview: null,
    showPathPreview: false,
    effects: { ...DEFAULT_EFFECTS, ...(effects ?? {}) },
    ...rest,
  };
}

function makePathPreview(breach: CellCoord[] = []): PathPreview {
  const routeA: Vec2[] = [
    { x: -0.3, y: 1.5 },
    { x: 0.5, y: 1.5 },
    { x: 1.5, y: 1.5 },
    { x: 2.5, y: 1.5 },
    { x: 3.5, y: 2.5 },
    { x: 4.5, y: 3.5 },
    { x: 5.5, y: 4.5 },
    { x: 6.5, y: 5.5 },
    { x: 7.5, y: 6.5 },
    { x: 8.5, y: 8.5 },
    { x: 9.5, y: 8.5 },
    { x: 10.5, y: 8.5 },
    { x: 11.5, y: 8.5 },
  ];
  const routeB: Vec2[] = [
    { x: -0.3, y: 6.5 },
    { x: 0.5, y: 6.5 },
    { x: 1.5, y: 6.5 },
    { x: 2.5, y: 6.5 },
    { x: 3.5, y: 6.5 },
    { x: 4.5, y: 6.5 },
    { x: 5.5, y: 7.5 },
    { x: 6.5, y: 7.5 },
    { x: 7.5, y: 7.5 },
    { x: 8.5, y: 7.5 },
    { x: 9.5, y: 8.25 },
    { x: 10.5, y: 8.25 },
    { x: 11.5, y: 8.25 },
  ];
  return {
    routes: [routeA, routeB],
    breachCells: [...breach, { x: ROAD_CELLS[0].x, y: ROAD_CELLS[0].y }],
    routeLength: routeA.length,
  };
}

const EXPECTED_EVENT_TYPES: readonly string[] = [
  'shot',
  'defenderShot',
  'grenadeLaunched',
  'explosion',
  'damage',
  'limbSevered',
  'enemyKilled',
  'enemyBreached',
  'bossPhase',
  'scream',
  'barricadeBuilt',
  'barricadeUpgraded',
  'barricadeHit',
  'barricadeBroken',
  'barricadeSold',
  'towerBuilt',
  'towerUpgraded',
  'towerSold',
  'baseUpgraded',
  'repairAll',
  'waveStart',
  'waveClear',
  'abilityFlare',
  'abilityOverdrive',
  'victory',
  'defeat',
];

function makeAllEvents(): GameEvent[] {
  const events: GameEvent[] = [];

  // shot: every tower type × level (12)
  for (const tower of makeAllTowers()) {
    const targetX = 5 + (tower.id % 4);
    const targetY = 4 + (tower.id % 3);
    events.push({
      type: 'shot',
      towerId: tower.id,
      towerType: tower.type,
      level: tower.level,
      fromX: tower.x,
      fromY: tower.y,
      toX: targetX,
      toY: targetY,
    });
  }
  // defender shots (including a high slot)
  events.push({
    type: 'defenderShot',
    slot: 0,
    fromX: DEFENDER_ANCHORS[0].x,
    fromY: DEFENDER_ANCHORS[0].y,
    toX: 9.2,
    toY: 7.4,
  });
  events.push({
    type: 'defenderShot',
    slot: 4,
    fromX: DEFENDER_ANCHORS[4].x,
    fromY: DEFENDER_ANCHORS[4].y,
    toX: 8.8,
    toY: 6.6,
  });
  // grenades launched (Lv3, Lv4)
  events.push({ type: 'grenadeLaunched', projectileId: 50, fromX: 9.5, fromY: 2.5, toX: 5.5, toY: 4.5, duration: 0.75, level: 3 });
  events.push({ type: 'grenadeLaunched', projectileId: 51, fromX: 10.5, fromY: 1.5, toX: 4.5, toY: 6.5, duration: 0.8, level: 4 });
  // explosions: grenade Lv1..4 + chain
  const blasts: Array<{ kind: 'grenade' | 'chain'; level: TowerLevel; radius: number }> = [
    { kind: 'grenade', level: 1, radius: 1.35 },
    { kind: 'grenade', level: 2, radius: 1.5 },
    { kind: 'grenade', level: 3, radius: 1.6 },
    { kind: 'grenade', level: 4, radius: 1.8 },
    { kind: 'chain', level: 4, radius: 1.2 },
  ];
  for (const b of blasts) {
    events.push({ type: 'explosion', x: 5.5, y: 4.5, radius: b.radius, kind: b.kind, level: b.level });
  }
  // damage: every DamageKind
  const damageKinds: readonly DamageKind[] = ['pistol', 'mg', 'grenade', 'chain', 'residual', 'flare', 'defender'];
  for (const kind of damageKinds) {
    events.push({ type: 'damage', enemyId: 1, enemyType: 'walker', x: 5.2, y: 4.1, damage: 12, kind });
  }
  // limbSevered: every limb
  const limbs: readonly LimbId[] = ['leftArm', 'rightArm', 'leftLeg', 'rightLeg'];
  for (const limb of limbs) {
    events.push({ type: 'limbSevered', enemyId: 2, enemyType: 'brute', limb, x: 6.1, y: 3.7, kind: 'grenade' });
  }
  // enemyKilled: every enemy type + boss, varied limb states
  const enemyTypes: readonly EnemyType[] = ['walker', 'runner', 'brute', 'screamer', 'colossus'];
  for (const enemyType of enemyTypes) {
    events.push({
      type: 'enemyKilled',
      enemyId: 10,
      enemyType,
      x: 6.2,
      y: 4.2,
      kind: enemyType === 'colossus' ? 'grenade' : 'pistol',
      reward: ENEMIES[enemyType].reward,
      limbs: enemyType === 'colossus' ? { ...ALL_LIMBS } : { ...NO_LEGS },
    });
  }
  events.push({ type: 'enemyKilled', enemyId: 11, enemyType: 'walker', x: 7.2, y: 5.2, kind: 'flare', reward: 5, limbs: { ...NO_LIMBS } });
  events.push({ type: 'enemyBreached', enemyId: 12, enemyType: 'runner', x: 11.5, y: 8.25, damage: 3, coreHp: 97 });
  events.push({ type: 'bossPhase', enemyId: 13, phase: 2, x: 8.4, y: 4.1 });
  events.push({ type: 'bossPhase', enemyId: 13, phase: 3, x: 9.2, y: 5.5 });
  events.push({ type: 'scream', enemyId: 14, x: 5.6, y: 6.5, radius: 2.6 });
  // barricades
  events.push({ type: 'barricadeBuilt', id: 70, tier: 1, x: 4.5, y: 2.5 });
  events.push({ type: 'barricadeUpgraded', id: 70, tier: 2, x: 4.5, y: 2.5 });
  events.push({ type: 'barricadeHit', id: 70, tier: 2, x: 4.5, y: 2.5 });
  events.push({ type: 'barricadeBroken', id: 70, tier: 2, x: 4.5, y: 2.5 });
  events.push({ type: 'barricadeSold', id: 71, x: 5.5, y: 3.5, refund: 15 });
  // towers
  events.push({ type: 'towerBuilt', id: 72, towerType: 'pistol', level: 1, padIndex: 0, x: TOWER_PADS[0].x, y: TOWER_PADS[0].y });
  events.push({ type: 'towerUpgraded', id: 72, towerType: 'pistol', level: 3, x: TOWER_PADS[0].x, y: TOWER_PADS[0].y });
  events.push({ type: 'towerSold', id: 72, towerType: 'pistol', x: TOWER_PADS[0].x, y: TOWER_PADS[0].y, refund: 40 });
  // base / economy
  events.push({ type: 'baseUpgraded', track: 'fortify', level: 2, cost: 160 });
  events.push({ type: 'baseUpgraded', track: 'armory', level: 3, cost: 300 });
  events.push({ type: 'baseUpgraded', track: 'survivors', level: 1, cost: 70 });
  events.push({ type: 'repairAll', cost: 23, repaired: 12 });
  // wave flow
  events.push({ type: 'waveStart', wave: 5, total: 30, isBoss: true, name: '웨이브 5' });
  events.push({ type: 'waveClear', wave: 5, reward: 90, nextWave: 6 });
  // abilities
  events.push({ type: 'abilityFlare', x: 5.5, y: 4.5, radius: 2.3, stunDuration: 2.5 });
  events.push({ type: 'abilityOverdrive', duration: 6 });
  // end states
  events.push({ type: 'victory', wave: 12 });
  events.push({ type: 'defeat', wave: 9, kills: 142 });
  // unknown future event types must be ignored
  events.push({ type: 'unknownEventType', x: 3, y: 4, payload: { nested: true } } as unknown as GameEvent);
  events.push({ type: 'anotherFutureEvent' } as unknown as GameEvent);
  return events;
}

/* ------------------------------------------------------------------ */
/* 1. Construction, DPR clamp, resize wiring                           */
/* ------------------------------------------------------------------ */

describe('GameRenderer sizing, DPR clamp and resize wiring', () => {
  it('constructs at 1280×720 with DPR 1: backing store 1280×720, observer + window resize wired', () => {
    const t = makeRenderer({ width: 1280, height: 720, dpr: 1 });
    expect(t.canvas.width).toBe(1280);
    expect(t.canvas.height).toBe(720);
    expect(t.canvas.contextKinds).toContain('2d');
    expect(t.ro).not.toBeNull();
    expect(t.ro.targets).toContain(t.canvas);
    expect(t.ro.disconnected).toBe(false);
    expect(listenerCount('resize')).toBe(1);

    renderFrame(t, makeThoroughPrepState(), makeOverlay(), 0, 1 / 60);
    expect(t.main.setTransformCalls[0]).toEqual([1, 0, 0, 1, 0, 0]);
    expect(t.main.fillTextCalls).not.toContain('REC');
    expect(t.main.fillTextCalls).not.toContain('CAM-02');
    expect(t.main.fillTextCalls).not.toContain('METRICS');
    expect(t.main.fillTextCalls).not.toContain('DRONE POD');
    expect(t.main.fillTextCalls).toContain('TGT');
  });

  it('clamps DPR 3 to 2 (2560×1440 backing for 1280×720 CSS) and DPR <1 to 1', () => {
    const hi = makeRenderer({ width: 1280, height: 720, dpr: 3 });
    expect(hi.canvas.width).toBe(2560);
    expect(hi.canvas.height).toBe(1440);
    renderFrame(hi, makeThoroughPrepState(), makeOverlay(), 0.5, 1 / 60);
    expect(hi.main.setTransformCalls[0]).toEqual([2, 0, 0, 2, 0, 0]);

    const lo = makeRenderer({ width: 1280, height: 720, dpr: 0.5 });
    expect(lo.canvas.width).toBe(1280);
    expect(lo.canvas.height).toBe(720);
    renderFrame(lo, makeThoroughPrepState(), makeOverlay(), 0.5, 1 / 60);
    expect(lo.main.setTransformCalls[0]).toEqual([1, 0, 0, 1, 0, 0]);
  });

  it('resizes to 1920×1080 via ResizeObserver callback and via window resize listener', () => {
    const t = makeRenderer({ width: 1280, height: 720, dpr: 1 });
    renderFrame(t, makeThoroughPrepState(), makeOverlay(), 0, 1 / 60);

    // ResizeObserver path: change CSS rect → callback marks dirty → next render resizes + rebuilds caches.
    resizeViaObserver(t, 1920, 1080);
    expect(t.canvas.width).toBe(1280); // lazily applied on next render/ensureSize
    renderFrame(t, makeThoroughPrepState(), makeOverlay(), 1 / 60, 1 / 60);
    expect(t.canvas.width).toBe(1920);
    expect(t.canvas.height).toBe(1080);
    expect(t.main.setTransformCalls[t.main.setTransformCalls.length - 1]).toEqual([1, 0, 0, 1, 0, 0]);

    // Window resize listener path (dpr 1): 1366×768.
    t.canvas.setRect(0, 0, 1366, 768);
    fireWindowEvent('resize');
    renderFrame(t, makeThoroughPrepState(), makeOverlay(), 2 / 60, 1 / 60);
    expect(t.canvas.width).toBe(1366);
    expect(t.canvas.height).toBe(768);

    // Back to 1920×1080 via window event.
    t.canvas.setRect(0, 0, 1920, 1080);
    fireWindowEvent('resize');
    renderFrame(t, makeThoroughPrepState(), makeOverlay(), 3 / 60, 1 / 60);
    expect(t.canvas.width).toBe(1920);
    expect(t.canvas.height).toBe(1080);
  });

  it('resizes to 1920×1080 at DPR 3 as 3840×2160 (DPR remains clamped at 2)', () => {
    const t = makeRenderer({ width: 1280, height: 720, dpr: 3 });
    renderFrame(t, makeThoroughCombatState(), makeOverlay(), 0, 1 / 60);
    expect(t.canvas.width).toBe(2560);
    expect(t.canvas.height).toBe(1440);

    const transformsBefore = t.main.setTransformCount;
    resizeViaObserver(t, 1920, 1080);
    renderFrame(t, makeThoroughCombatState(), makeOverlay(), 1 / 60, 1 / 60);
    expect(t.canvas.width).toBe(3840);
    expect(t.canvas.height).toBe(2160);
    // First transform of the frame is the DPR-scaled CSS-px space (still capped at 2).
    expect(t.main.setTransformCalls[transformsBefore]).toEqual([2, 0, 0, 2, 0, 0]);
    // HUD still reports REC / CAM-02 after the resize rebuild.
    expect(t.main.fillTextCalls).not.toContain('REC');
    expect(t.main.fillTextCalls).not.toContain('CAM-02');
    expect(t.main.fillTextCalls).not.toContain('METRICS');
    expect(t.main.fillTextCalls).not.toContain('DRONE POD');
    expect(t.main.fillTextCalls).toContain('TGT');
    expectOffscreenBalanced();
  });
});

/* ------------------------------------------------------------------ */
/* 2. Full-frame rendering (prep + combat overlays, effects variants)  */
/* ------------------------------------------------------------------ */

describe('GameRenderer render: 20+ consecutive frames across prep and combat', () => {
  it('renders prep overlays: barricade ghost, tower hover + range, invalid hover, path preview, selections', () => {
    const t = makeRenderer({ width: 1280, height: 720, dpr: 1 });
    const state = makeThoroughPrepState();
    const barricadeHover = ROAD_CELLS[Math.min(ROAD_CELLS.length - 1, 8)];
    const padHover = TOWER_PADS[0].cell;
    const towerId = state.towers[4].id;
    const barricadeId = state.barricades[2].id;
    const breach: CellCoord[] = [
      { x: ROAD_CELLS[1].x, y: ROAD_CELLS[1].y },
      { x: ROAD_CELLS[2].x, y: ROAD_CELLS[2].y },
    ];

    for (let frame = 0; frame < 24; frame += 1) {
      const phase = frame % 4;
      let overlay: RenderOverlay;
      if (phase === 0) {
        // barricade tool + valid cells + valid hover (ghost) + path preview + breach markers + selection
        overlay = makeOverlay({
          activeTool: 'barricade',
          validCells: BARRICADE_VALID_CELLS,
          hoverCell: barricadeHover,
          showPathPreview: true,
          pathPreview: makePathPreview(breach),
          selected: { kind: 'tower', id: towerId },
        });
      } else if (phase === 1) {
        // tower tool + valid pads + valid hover pad (ghost + range ring) + selection barricade
        overlay = makeOverlay({
          activeTool: 'pistol',
          validCells: TOWER_VALID_CELLS,
          hoverCell: padHover,
          showPathPreview: true,
          pathPreview: makePathPreview(breach),
          selected: { kind: 'barricade', id: barricadeId },
        });
      } else if (phase === 2) {
        // hover invalid cell (blocked) + valid cells + path preview
        overlay = makeOverlay({
          activeTool: 'barricade',
          validCells: BARRICADE_VALID_CELLS,
          hoverCell: BLOCKED_CELL,
          showPathPreview: true,
          pathPreview: makePathPreview(breach),
          selected: null,
        });
      } else {
        // hover invalid protected cell with grenade tool + selected tower
        overlay = makeOverlay({
          activeTool: 'grenade',
          validCells: TOWER_VALID_CELLS,
          hoverCell: PROTECTED_CELL,
          showPathPreview: false,
          pathPreview: makePathPreview(breach),
          selected: { kind: 'tower', id: towerId },
        });
      }
      renderFrame(t, state, overlay, frame / 60, 1 / 60);
    }

    expect(t.main.fillTextCalls).not.toContain('REC');
    expect(t.main.fillTextCalls).not.toContain('CAM-02');
    expect(t.main.fillTextCalls).not.toContain('METRICS');
    expect(t.main.fillTextCalls).not.toContain('DRONE POD');
    expect(t.main.fillTextCalls).toContain('TGT');
    expect(t.main.maxDepth).toBeGreaterThan(0);
    expect(t.main.fills).toBeGreaterThan(2000);
    expect(t.main.strokes).toBeGreaterThan(500);
    expect(t.main.drawImageCount).toBeGreaterThanOrEqual(24 * 4);
    expectOffscreenBalanced();
  });

  it('renders 20+ combat frames with all enemies, projectiles, heat zones, overdrive, crisis base, flare targeting & effect variants', () => {
    const t = makeRenderer({ width: 1280, height: 720, dpr: 1 });
    const state = makeThoroughCombatState();
    // pointer target that is within the board: flare circle radius = ABILITY_DEFS.flare.radius (2.3)
    const pointerWorld: Vec2 = { x: 5.6, y: 4.4 };
    expect(ABILITY_DEFS.flare.radius).toBeCloseTo(2.3, 6);

    const effectsCycle: RenderEffects[] = [
      { grain: true, shake: true, reducedMotion: false },
      { grain: false, shake: false, reducedMotion: false },
      { grain: true, shake: false, reducedMotion: true },
      { grain: false, shake: true, reducedMotion: true },
    ];
    const towerId = state.towers[8].id;
    const barricadeId = state.barricades[1].id;

    for (let frame = 0; frame < 24; frame += 1) {
      const effects = effectsCycle[frame % effectsCycle.length];
      const overlay = makeOverlay({
        activeAbility: frame % 5 === 4 ? 'overdrive' : 'flare',
        pointerWorld,
        activeTool: frame % 3 === 0 ? 'barricade' : null, // ignored outside prep
        validCells: frame % 3 === 0 ? BARRICADE_VALID_CELLS : [],
        hoverCell: frame % 3 === 0 ? ROAD_CELLS[7] : null,
        selected: frame % 2 === 0 ? { kind: 'tower', id: towerId } : { kind: 'barricade', id: barricadeId },
        effects,
      });
      renderFrame(t, state, overlay, frame / 60 + 0.25, 1 / 60);
    }

    expect(t.main.fillTextCalls).not.toContain('REC');
    expect(t.main.fillTextCalls).not.toContain('CAM-02');
    expect(t.main.fillTextCalls).not.toContain('METRICS');
    expect(t.main.fillTextCalls).not.toContain('DRONE POD');
    expect(t.main.fillTextCalls).toContain('TGT');
    expect(t.main.maxDepth).toBeGreaterThan(0);
    expect(t.main.drawImageCount).toBeGreaterThanOrEqual(24 * 4);
    expect(t.main.fills).toBeGreaterThan(1000);
    expectOffscreenBalanced();
  });

  it('covers every phase and base upgrade progression (incl. crisis hp ratio < 0.35) without breaking balance', () => {
    const t = makeRenderer({ width: 1280, height: 720, dpr: 1 });
    const progressions: Array<Record<BaseTrack, number>> = [
      { fortify: 0, armory: 0, survivors: 0 },
      { fortify: 1, armory: 1, survivors: 1 },
      { fortify: 2, armory: 2, survivors: 2 },
      { fortify: 3, armory: 3, survivors: 3 },
    ];
    const phases: readonly GamePhase[] = ['prep', 'combat', 'victory', 'defeat'];
    let time = 0;
    for (const levels of progressions) {
      const maxHp = getCoreMaxHp(levels);
      for (const phase of phases) {
        const hp = phase === 'defeat' ? 0 : levelCrisisHp(phase, maxHp);
        const base = { hp, maxHp, levels };
        const state =
          phase === 'prep'
            ? makeThoroughPrepState({ base })
            : makeThoroughCombatState({ phase, base, waveRuntime: phase === 'combat' ? makeWaveRuntime(8, 12, 1, 26) : null });
        renderFrame(t, state, makeOverlay(), time, 1 / 60, { checkOffscreen: false });
        time += 1 / 60;
      }
    }
    expectOffscreenBalanced();
  });
});

function levelCrisisHp(phase: GamePhase, maxHp: number): number {
  // combat and victory frames use a crisis ratio (< 0.35); prep stays healthy.
  if (phase === 'prep') return maxHp;
  return Math.floor(maxHp * 0.3);
}

/* ------------------------------------------------------------------ */
/* 3. handleEvents: every GameEvent type + unknown events              */
/* ------------------------------------------------------------------ */

describe('GameRenderer handleEvents', () => {
  it('handles every GameEvent type (plus unknown events) and keeps rendering stable', () => {
    const t = makeRenderer({ width: 1280, height: 720, dpr: 1 });
    const state = makeThoroughCombatState();
    const events = makeAllEvents();

    const seenTypes = new Set<string>(events.map((e) => e.type as string));
    for (const type of EXPECTED_EVENT_TYPES) {
      expect(seenTypes.has(type), `fixture must include event type "${type}"`).toBe(true);
    }
    expect(seenTypes.size).toBe(EXPECTED_EVENT_TYPES.length + 2); // + 2 unknown event types

    // Events alone must not touch the main context or break balance.
    const callsBefore = t.main.calls;
    expect(() => t.renderer.handleEvents(events)).not.toThrow();
    expect(t.main.calls).toBe(callsBefore);
    expect(t.main.balanced).toBe(true);
    expect(() => t.renderer.handleEvents([])).not.toThrow();
    expect(() => t.renderer.handleEvents([] as GameEvent[])).not.toThrow();

    const overlay = makeOverlay({ activeAbility: 'flare', pointerWorld: { x: 6.2, y: 5.1 } });
    for (let frame = 0; frame < 10; frame += 1) {
      renderFrame(t, state, overlay, 10 + frame * 0.016, 0.016);
    }
    // Timed FX (shot/pulse timers) decay over further frames too.
    for (let frame = 0; frame < 5; frame += 1) {
      renderFrame(t, state, makeOverlay(), 10.16 + frame * 0.04, 0.04);
    }
    expect(t.main.fillTextCalls).not.toContain('REC');
    expect(t.main.fillTextCalls).not.toContain('CAM-02');
    expect(t.main.fillTextCalls).not.toContain('METRICS');
    expect(t.main.fillTextCalls).not.toContain('DRONE POD');
    expect(t.main.fillTextCalls).toContain('TGT');
    expectOffscreenBalanced();
  });

  it('renders empty-array states safely (all arrays empty, all phases)', () => {
    const t = makeRenderer({ width: 1280, height: 720, dpr: 1 });
    const phases: readonly GamePhase[] = ['prep', 'combat', 'victory', 'defeat'];
    let time = 0;
    for (const phase of phases) {
      const state = emptyState(phase);
      for (let i = 0; i < 2; i += 1) {
        renderFrame(t, state, makeOverlay(), time, 1 / 60);
        time += 1 / 60;
      }
    }
    // Events on an empty state (no barricades / towers / enemies) are safe too.
    expect(() => t.renderer.handleEvents(makeAllEvents())).not.toThrow();
    renderFrame(t, emptyState('combat'), makeOverlay(), time, 1 / 60);
    expectOffscreenBalanced();
  });
});

/* ------------------------------------------------------------------ */
/* 4. Picking: pickCell / pickWorld with client offsets                 */
/* ------------------------------------------------------------------ */

function clientPoint(t: TestRenderer, tx: number, ty: number, proj?: Projection): Vec2 {
  const p = proj ?? createProjection(t.canvas.rect.width, t.canvas.rect.height);
  const s = p.project(tx, ty);
  return { x: s.x + t.canvas.rect.left, y: s.y + t.canvas.rect.top };
}

function expectPickClose(actual: Vec2 | null, expected: Vec2, eps = 1e-6): void {
  expect(actual, 'pickWorld should not be null').not.toBeNull();
  expect(Math.abs((actual as Vec2).x - expected.x)).toBeLessThanOrEqual(eps);
  expect(Math.abs((actual as Vec2).y - expected.y)).toBeLessThanOrEqual(eps);
}

function assertPickingMatchesProjection(t: TestRenderer, proj: Projection): void {
  // Every cell centre maps to its own cell, even with rect offset (left/top).
  for (let y = 0; y < GRID_H; y += 1) {
    for (let x = 0; x < GRID_W; x += 1) {
      const c = clientPoint(t, x + 0.5, y + 0.5, proj);
      expect(t.renderer.pickCell(c.x, c.y), `cell centre (${x},${y})`).toEqual({ x, y });
    }
  }

  // Corners, inside-edge points, near-edge points.
  const cellCases: Array<{ tx: number; ty: number; expected: CellCoord | null; label: string }> = [
    { tx: 0, ty: 0, expected: { x: 0, y: 0 }, label: 'board top-left corner' },
    { tx: 0.0001, ty: 0.0001, expected: { x: 0, y: 0 }, label: 'just inside (0,0)' },
    { tx: 13, ty: 9, expected: { x: 13, y: 9 }, label: 'corner (13,9)' },
    { tx: 13.0001, ty: 9.0001, expected: { x: 13, y: 9 }, label: 'inside last cell' },
    { tx: 13.9999, ty: 9.9999, expected: { x: 13, y: 9 }, label: 'near bottom-right' },
    { tx: 0, ty: 5, expected: { x: 0, y: 5 }, label: 'left edge midpoint' },
    { tx: 0, ty: 5.5, expected: { x: 0, y: 5 }, label: 'left edge (0,5.5)' },
    { tx: 7, ty: 0, expected: { x: 7, y: 0 }, label: 'top edge midpoint' },
    { tx: 7.5, ty: 0, expected: { x: 7, y: 0 }, label: 'top edge (7.5,0)' },
    { tx: 13.0001, ty: 5.5, expected: { x: 13, y: 5 }, label: 'right edge inside' },
    { tx: 7.5, ty: 9.0001, expected: { x: 7, y: 9 }, label: 'bottom edge inside' },
    { tx: GRID_W, ty: 5, expected: null, label: 'right edge outside' },
    { tx: GRID_W, ty: 5.0001, expected: null, label: 'just past right edge' },
    { tx: 7, ty: GRID_H, expected: null, label: 'bottom edge outside' },
    { tx: 7.5, ty: GRID_H + 0.0001, expected: null, label: 'just past bottom edge' },
    { tx: -0.0001, ty: 5, expected: null, label: 'just left of board' },
    { tx: 5, ty: -0.0001, expected: null, label: 'just above board' },
    { tx: GRID_W, ty: GRID_H, expected: null, label: 'bottom-right corner outside' },
  ];
  for (const c of cellCases) {
    const p = clientPoint(t, c.tx, c.ty, proj);
    expect(t.renderer.pickCell(p.x, p.y), c.label).toEqual(c.expected);
  }

  // pickWorld round-trips continuous tile coordinates within 1e-6.
  const worldSamples: Vec2[] = [
    { x: 0, y: 0 },
    { x: GRID_W, y: GRID_H },
    { x: 0.001, y: 0.001 },
    { x: GRID_W - 0.001, y: GRID_H - 0.001 },
    { x: 4.25, y: 7.75 },
    { x: 6.321, y: 2.987 },
    { x: 9.87, y: 1.23 },
    { x: BASE_CENTER.x, y: BASE_CENTER.y },
    { x: 13, y: 9 },
  ];
  for (const w of worldSamples) {
    const c = clientPoint(t, w.x, w.y, proj);
    expectPickClose(t.renderer.pickWorld(c.x, c.y), w, 1e-6);
  }

  // pickWorld rejects points outside the board and pickCell returns null there too.
  const outsideWorld: Vec2[] = [
    { x: -0.02, y: 5 },
    { x: GRID_W + 0.02, y: 5 },
    { x: 5, y: -0.02 },
    { x: 5, y: GRID_H + 0.02 },
    { x: -0.02, y: -0.02 },
    { x: GRID_W + 0.02, y: GRID_H + 0.02 },
  ];
  for (const w of outsideWorld) {
    const c = clientPoint(t, w.x, w.y, proj);
    expect(t.renderer.pickWorld(c.x, c.y), `pickWorld outside (${w.x},${w.y})`).toBeNull();
    expect(t.renderer.pickCell(c.x, c.y), `pickCell outside (${w.x},${w.y})`).toBeNull();
  }
}

describe('GameRenderer picking', () => {
  it('pickCell/pickWorld match createProjection(1280,720) with client offset left=100 top=50', () => {
    const t = makeRenderer({ width: 1280, height: 720, dpr: 1, left: 100, top: 50 });
    const proj = createProjection(1280, 720);
    assertPickingMatchesProjection(t, proj);

    // Client offset is respected: raw projected screen px (without rect offset) must NOT match.
    const target: Vec2 = { x: 13.5, y: 9.5 };
    const s = proj.project(target.x, target.y);
    expect(t.renderer.pickCell(s.x + 100, s.y + 50)).toEqual({ x: 13, y: 9 });
    expect(t.renderer.pickCell(s.x, s.y)).not.toEqual({ x: 13, y: 9 });
    expectPickClose(t.renderer.pickWorld(s.x + 100, s.y + 50), target, 1e-6);
    const withoutOffset = t.renderer.pickWorld(s.x, s.y);
    if (withoutOffset) {
      expect(Math.abs(withoutOffset.x - target.x) + Math.abs(withoutOffset.y - target.y)).toBeGreaterThan(0.1);
    }

    // Clicks outside the canvas rect are rejected (CSS px = client - rect.left/top).
    const inside = clientPoint(t, 5.5, 5.5, proj);
    const { left, top, width, height } = t.canvas.rect;
    expect(t.renderer.pickCell(left - 50, inside.y)).toBeNull(); // css x = -50
    expect(t.renderer.pickCell(inside.x, top - 50)).toBeNull(); // css y = -50
    expect(t.renderer.pickCell(left + width + 50, inside.y)).toBeNull(); // beyond right edge
    expect(t.renderer.pickCell(inside.x, top + height + 50)).toBeNull(); // beyond bottom edge
    expect(t.renderer.pickWorld(left - 50, inside.y)).toBeNull();
    expect(t.renderer.pickWorld(left + width + 50, inside.y)).toBeNull();
    expect(t.renderer.pickWorld(inside.x, top - 50)).toBeNull();
    expect(t.renderer.pickWorld(inside.x, top + height + 50)).toBeNull();
    // Non-finite client coords are rejected safely.
    expect(t.renderer.pickCell(Number.NaN, inside.y)).toBeNull();
    expect(t.renderer.pickWorld(Number.NaN, Number.NaN)).toBeNull();
  });

  it('round-trips at 1920×1080 (resized) with client offset left=40 top=25', () => {
    const t = makeRenderer({ width: 1280, height: 720, dpr: 1, left: 100, top: 50 });
    resizeViaObserver(t, 1920, 1080, 40, 25);
    renderFrame(t, makeThoroughPrepState(), makeOverlay(), 0, 1 / 60);
    expect(t.canvas.width).toBe(1920);
    expect(t.canvas.height).toBe(1080);

    const proj = createProjection(1920, 1080);
    assertPickingMatchesProjection(t, proj);

    // offset respected at the new rect too
    const s = proj.project(GRID_W - 0.5, GRID_H - 0.5);
    expect(t.renderer.pickCell(s.x + 40, s.y + 25)).toEqual({ x: GRID_W - 1, y: GRID_H - 1 });
    expect(t.renderer.pickCell(s.x, s.y)).not.toEqual({ x: GRID_W - 1, y: GRID_H - 1 });
    // sanity: the HD projection really differs from the 1280×720 one.
    const hd = createProjection(1920, 1080);
    expect(hd.tilePx).not.toBeCloseTo(createProjection(1280, 720).tilePx, 3);
  });

  it('also works at DPR 2 (client coords stay CSS px, backing store is 2×)', () => {
    const t = makeRenderer({ width: 1280, height: 720, dpr: 2, left: 20, top: 10 });
    expect(t.canvas.width).toBe(2560);
    expect(t.canvas.height).toBe(1440);
    renderFrame(t, makeThoroughPrepState(), makeOverlay(), 0, 1 / 60);
    assertPickingMatchesProjection(t, createProjection(1280, 720));
  });
});

/* ------------------------------------------------------------------ */
/* 5. reset() mid-run and dispose()                                    */
/* ------------------------------------------------------------------ */

describe('GameRenderer reset and dispose', () => {
  it('reset(state) mid-run rebuilds terrain/decals/glow caches and keeps rendering cleanly', () => {
    const t = makeRenderer({ width: 1280, height: 720, dpr: 1 });
    const state = makeThoroughCombatState();
    const crawler = state.enemies.find((e) => e.id === 8) as Enemy;

    // Produce decal stamps: kills/severs via events + crawling drag marks via movement.
    t.renderer.handleEvents(makeAllEvents());
    const overlay = makeOverlay({ activeAbility: 'flare', pointerWorld: { x: 6.2, y: 5.1 } });
    for (let frame = 0; frame < 16; frame += 1) {
      crawler.x += 0.03;
      crawler.y += 0.01;
      renderFrame(t, state, overlay, 20 + frame / 60, 1 / 60);
    }

    // Find the decal layer (the offscreen canvas with clearRect + fills from stamps).
    const decalCandidatesBefore = offscreenWithCtx();
    expect(decalCandidatesBefore.length).toBeGreaterThanOrEqual(6); // terrain, decal, glow, overlay, 3 noise tiles
    const decalLayer = decalCandidatesBefore.find((c) => (c.raw as FakeCtx).stack.length === 0 && (c.raw as FakeCtx).fills > 0);
    expect(decalLayer).toBeDefined();

    const canvasesBefore = createdCanvases.length;
    const clearsBefore = offscreenWithCtx().reduce((sum, c) => sum + (c.raw as FakeCtx).clearRectCount, 0);
    const terrainBefore = offscreenWithCtx()[0];

    expect(() => t.renderer.reset(state)).not.toThrow();

    // terrain cache canvas was disposed (width=0) and a fresh cache canvas created on rebuild.
    expect(terrainBefore.width).toBe(0);
    expect(terrainBefore.height).toBe(0);
    expect(createdCanvases.length).toBeGreaterThan(canvasesBefore);
    const clearsAfter = offscreenWithCtx().reduce((sum, c) => sum + (c.raw as FakeCtx).clearRectCount, 0);
    expect(clearsAfter).toBeGreaterThan(clearsBefore);

    // Rendering after reset is stable (terrain + decal layer + glow rebuilt).
    const overlayAfter = makeOverlay({ selected: { kind: 'barricade', id: state.barricades[0].id } });
    for (let frame = 0; frame < 12; frame += 1) {
      crawler.x += 0.03;
      crawler.y += 0.01;
      renderFrame(t, state, overlayAfter, 21 + frame / 60, 1 / 60);
    }
    t.renderer.handleEvents(makeAllEvents());
    for (let frame = 0; frame < 4; frame += 1) {
      renderFrame(t, state, overlayAfter, 22 + frame / 60, 1 / 60);
    }
    expect(t.main.fillTextCalls).not.toContain('REC');
    expect(t.main.fillTextCalls).not.toContain('CAM-02');
    expect(t.main.fillTextCalls).not.toContain('METRICS');
    expect(t.main.fillTextCalls).not.toContain('DRONE POD');
    expect(t.main.fillTextCalls).toContain('TGT');
    expectOffscreenBalanced();
  });

  it('dispose() is idempotent and turns render/pick/handleEvents/reset into safe no-ops', () => {
    const t = makeRenderer({ width: 1280, height: 720, dpr: 1 });
    const state = makeThoroughCombatState();
    renderFrame(t, state, makeOverlay(), 1, 1 / 60);
    expect(listenerCount('resize')).toBe(1);

    expect(() => t.renderer.dispose()).not.toThrow();
    expect(t.ro.disconnected).toBe(true);
    expect(listenerCount('resize')).toBe(0);

    // Second dispose is a safe no-op.
    expect(() => t.renderer.dispose()).not.toThrow();
    expect(t.ro.disconnected).toBe(true);

    const callsAfterDispose = t.main.calls;
    expect(() => t.renderer.render(state, makeOverlay(), 2, 1 / 60)).not.toThrow();
    expect(t.main.calls).toBe(callsAfterDispose);
    expect(t.renderer.pickCell(clientPoint(t, 5.5, 5.5).x, clientPoint(t, 5.5, 5.5).y)).toBeNull();
    expect(t.renderer.pickWorld(clientPoint(t, 5.5, 5.5).x, clientPoint(t, 5.5, 5.5).y)).toBeNull();
    expect(() => t.renderer.handleEvents(makeAllEvents())).not.toThrow();
    expect(() => t.renderer.handleEvents([])).not.toThrow();
    expect(() => t.renderer.reset(state)).not.toThrow();
    expect(t.main.calls).toBe(callsAfterDispose);
    expect(t.main.balanced).toBe(true);
    expect(() => t.renderer.dispose()).not.toThrow();
    expectOffscreenBalanced();
  });
});

/* ------------------------------------------------------------------ */
/* 6. Partial / unknown overlay & timing resilience                    */
/* ------------------------------------------------------------------ */

describe('GameRenderer resilience: partial overlays & extreme timing', () => {
  it('handles null/empty/partial overlays and extreme dt/time values without throwing', () => {
    const t = makeRenderer({ width: 1280, height: 720, dpr: 1 });
    const prep = makeThoroughPrepState();
    const combat = makeThoroughCombatState();

    const partialOverlays: Array<{ label: string; overlay: RenderOverlay }> = [
      {
        label: 'minimal full overlay',
        overlay: makeOverlay({ pathPreview: null, validCells: [], selected: null, showPathPreview: true }),
      },
      {
        label: 'empty path preview',
        overlay: makeOverlay({
          showPathPreview: true,
          pathPreview: { routes: [], breachCells: [], routeLength: 0 },
          activeTool: 'barricade',
          hoverCell: ROAD_CELLS[6],
          validCells: BARRICADE_VALID_CELLS,
        }),
      },
      {
        label: 'selected id missing from state',
        overlay: makeOverlay({ selected: { kind: 'tower', id: 99999 } }),
      },
      {
        label: 'missing effects',
        overlay: { activeTool: null, activeAbility: null, hoverCell: null, pointerWorld: null, selected: null, validCells: [], pathPreview: null, showPathPreview: false } as unknown as RenderOverlay,
      },
      {
        label: 'empty object cast to overlay',
        overlay: {} as unknown as RenderOverlay,
      },
      {
        label: 'null-ish fields cast to overlay',
        overlay: {
          activeTool: 'barricade',
          activeAbility: 'flare',
          hoverCell: null,
          pointerWorld: { x: Number.NaN, y: Number.POSITIVE_INFINITY },
          selected: { kind: 'barricade', id: 99999 },
          validCells: null,
          pathPreview: null,
          showPathPreview: true,
          effects: { grain: true, shake: true, reducedMotion: false },
        } as unknown as RenderOverlay,
      },
      {
        label: 'overdrive targeting + missing pointerWorld',
        overlay: makeOverlay({ activeAbility: 'overdrive', pointerWorld: null, selected: { kind: 'barricade', id: combat.barricades[0].id } }),
      },
    ];

    const timings: Array<{ time: number; dt: number; label: string }> = [
      { time: 0, dt: 0, label: 't=0 dt=0' },
      { time: 0, dt: 1.0, label: 't=0 dt=1.0' },
      { time: 1 / 60, dt: -0.5, label: 'dt=-0.5' },
      { time: 12345.678, dt: 0.016, label: 'large time' },
      { time: 12345.678, dt: 0, label: 'large time dt=0' },
      { time: 0, dt: Number.NaN, label: 't=0 dt=NaN' },
      { time: 86399.99, dt: 0.05, label: 'near 24h clock' },
    ];

    for (const { label, overlay } of partialOverlays) {
      for (const timing of timings) {
        renderFrame(t, prep, overlay, timing.time, timing.dt);
        renderFrame(t, combat, overlay, timing.time, timing.dt, { checkOffscreen: false });
        expect(t.main.stack.length, `${label} / ${timing.label} balance`).toBe(0);
      }
    }
    expectOffscreenBalanced();

    // Negative time + time going backwards across frames (camera HUD clock clamps at 0).
    renderFrame(t, combat, makeOverlay({ activeAbility: 'flare', pointerWorld: { x: 4.4, y: 5.2 } }), 5, 0.016);
    renderFrame(t, combat, makeOverlay({ activeAbility: 'flare', pointerWorld: { x: 4.4, y: 5.2 } }), -3, 0.016);
    renderFrame(t, combat, makeOverlay(), 0.5, 0.016);
    renderFrame(t, prep, makeOverlay({ activeTool: 'barricade', hoverCell: ROAD_CELLS[6], validCells: BARRICADE_VALID_CELLS, showPathPreview: true, pathPreview: makePathPreview() }), -10, -1);
  });

  it('renders dense combat state at 1920×1080 with 30 consecutive frames and stays balanced', () => {
    const t = makeRenderer({ width: 1280, height: 720, dpr: 1 });
    resizeViaObserver(t, 1920, 1080);
    const state = makeThoroughCombatState();
    const overlay = makeOverlay({
      activeAbility: 'flare',
      pointerWorld: { x: 6.4, y: 4.8 },
      selected: { kind: 'tower', id: state.towers[11].id },
      effects: { grain: true, shake: true, reducedMotion: false },
    });
    t.renderer.handleEvents(makeAllEvents());
    for (let frame = 0; frame < 30; frame += 1) {
      renderFrame(t, state, overlay, 100 + frame / 60, 1 / 60, { checkOffscreen: false });
    }
    expect(t.canvas.width).toBe(1920);
    expect(t.canvas.height).toBe(1080);
    expect(t.main.fillTextCalls).not.toContain('REC');
    expect(t.main.fillTextCalls).not.toContain('CAM-02');
    expect(t.main.fillTextCalls).not.toContain('METRICS');
    expect(t.main.fillTextCalls).not.toContain('DRONE POD');
    expect(t.main.fillTextCalls).toContain('TGT');
    expectOffscreenBalanced();
  });
});

/* ------------------------------------------------------------------ */
/* 7. FB-12 / R2-02 regression: overlay layer order & top-pass content */
/* ------------------------------------------------------------------ */

interface SpyHandle {
  calls: unknown[][];
  restore: () => void;
}

function spyCall(
  host: Record<string, any>,
  key: string,
  label: string,
  log: string[],
  hooks: { onEnter?: () => void; onExit?: () => void } = {},
): SpyHandle {
  const original = host[key];
  if (typeof original !== 'function') throw new Error(`cannot spy on missing method "${label}"`);
  const hadOwn = Object.prototype.hasOwnProperty.call(host, key);
  const calls: unknown[][] = [];
  host[key] = function (this: unknown, ...args: unknown[]) {
    calls.push(args);
    log.push(`+${label}`);
    hooks.onEnter?.();
    try {
      return original.apply(this, args);
    } finally {
      log.push(`-${label}`);
      hooks.onExit?.();
    }
  };
  return {
    calls,
    restore() {
      if (hadOwn) host[key] = original;
      else delete host[key];
    },
  };
}

/* Macro phases in the order required by CONCEPT-REDESIGN §5.2 / CONTRACTS §4 (labels mirror RENDERER_LAYER_ORDER). */
const MACRO_SPY_TARGETS: ReadonlyArray<{ target: 'renderer' | 'terrain' | 'fx' | 'thermal'; key: string; layer: string }> = [
  { target: 'terrain', key: 'draw', layer: 'terrain' },
  { target: 'terrain', key: 'drawAmbient', layer: 'ambient' },
  { target: 'fx', key: 'drawDecals', layer: 'decals' },
  { target: 'fx', key: 'drawGround', layer: 'groundFx' },
  { target: 'renderer', key: 'drawGroundOverlays', layer: 'groundOverlays' },
  { target: 'renderer', key: 'drawWorld', layer: 'world' },
  { target: 'fx', key: 'drawAir', layer: 'airFx' },
  { target: 'thermal', key: 'compositeGlow', layer: 'bloom' },
  { target: 'thermal', key: 'applyPost', layer: 'thermalPost' },
  { target: 'renderer', key: 'drawTopOverlays', layer: 'topOverlays' },
  { target: 'renderer', key: 'drawReticleStage', layer: 'reticle' },
];

type Transform6 = [number, number, number, number, number, number];

function lastSetTransform(main: FakeCtx): Transform6 | null {
  const calls = main.setTransformCalls;
  return calls.length > 0 ? ([...calls[calls.length - 1]] as Transform6) : null;
}

function hasAmbientLayer(renderer: RendererInstance): boolean {
  const terrain = (renderer as unknown as { terrain?: { drawAmbient?: unknown } }).terrain;
  return !!terrain && typeof terrain.drawAmbient === 'function';
}

/** RENDERER_LAYER_ORDER filtered to the layers actually present in this build (ambient is optional). */
function activeLayerOrder(renderer: RendererInstance): string[] {
  return [...RENDERER_LAYER_ORDER].filter((layer) => layer !== 'ambient' || hasAmbientLayer(renderer));
}

interface TopPassProbe {
  fills: number;
  strokes: number;
  moveTo: number;
  lineTo: number;
  arc: number;
  styles: FakeCtx['styleLog'];
  lastTransformBefore: Transform6 | null;
  translateCountAtEntry: number;
}

interface ReticlePassProbe {
  arcs: Array<[number, number, number]>;
  texts: string[];
  lastTransformBefore: Transform6 | null;
}

interface OrderProbe {
  log: string[];
  calls: Map<string, unknown[][]>;
  macroLabels: Set<string>;
  top: TopPassProbe | null;
  reticle: ReticlePassProbe | null;
  restore: () => void;
}

interface TopSnapshot {
  fills: number;
  strokes: number;
  moveTo: number;
  lineTo: number;
  arc: number;
  translateCount: number;
  lastTransform: Transform6 | null;
}

/** Wrap the renderer's phase methods (and world sub-draws) and log entry/exit + top/reticle paints. */
function instrumentRenderer(t: TestRenderer): OrderProbe {
  const r = t.renderer as unknown as Record<string, any> & {
    fx: Record<string, any>;
    thermal: Record<string, any>;
    structures: Record<string, any>;
    characters: Record<string, any>;
    terrain: Record<string, any>;
  };
  const log: string[] = [];
  const handles: SpyHandle[] = [];
  const calls = new Map<string, unknown[][]>();
  const macroLabels = new Set(MACRO_SPY_TARGETS.map((s) => s.layer));
  const topState: { enter: TopSnapshot | null } = { enter: null };
  const reticleState: { enter: { textLen: number; lastTransform: Transform6 | null } | null } = { enter: null };
  const probe: OrderProbe = {
    log,
    calls,
    macroLabels,
    top: null,
    reticle: null,
    restore: () => {
      for (let i = handles.length - 1; i >= 0; i -= 1) handles[i].restore();
      t.main.recordStyles = false;
      t.main.recordArcs = false;
    },
  };

  for (const spec of MACRO_SPY_TARGETS) {
    if (spec.layer === 'ambient' && !hasAmbientLayer(t.renderer)) continue;
    const host = spec.target === 'renderer' ? r : (r[spec.target] as Record<string, any>);
    let hooks: { onEnter?: () => void; onExit?: () => void } = {};
    if (spec.layer === 'topOverlays') {
      hooks = {
        onEnter: () => {
          topState.enter = {
            fills: t.main.fills,
            strokes: t.main.strokes,
            moveTo: t.main.moveToCount,
            lineTo: t.main.lineToCount,
            arc: t.main.arcCount,
            translateCount: t.main.translateCount,
            lastTransform: lastSetTransform(t.main),
          };
          t.main.styleLog.length = 0;
          t.main.recordStyles = true;
        },
        onExit: () => {
          t.main.recordStyles = false;
          const enter = topState.enter;
          if (!enter) return;
          probe.top = {
            fills: t.main.fills - enter.fills,
            strokes: t.main.strokes - enter.strokes,
            moveTo: t.main.moveToCount - enter.moveTo,
            lineTo: t.main.lineToCount - enter.lineTo,
            arc: t.main.arcCount - enter.arc,
            styles: t.main.styleLog.map((e) => ({ ...e })),
            lastTransformBefore: enter.lastTransform,
            translateCountAtEntry: enter.translateCount,
          };
        },
      };
    } else if (spec.layer === 'reticle') {
      hooks = {
        onEnter: () => {
          reticleState.enter = {
            textLen: t.main.fillTextCalls.length,
            lastTransform: lastSetTransform(t.main),
          };
          t.main.arcCalls.length = 0;
          t.main.recordArcs = true;
        },
        onExit: () => {
          t.main.recordArcs = false;
          const enter = reticleState.enter;
          if (!enter) return;
          probe.reticle = {
            arcs: t.main.arcCalls.map((a) => [...a] as [number, number, number]),
            texts: t.main.fillTextCalls.slice(enter.textLen),
            lastTransformBefore: enter.lastTransform,
          };
        },
      };
    }
    const h = spyCall(host, spec.key, spec.layer, log, hooks);
    handles.push(h);
    calls.set(spec.layer, h.calls);
  }

  /* World sub-draws: must all occur nested between +world and -world. */
  const subs: Array<[Record<string, any>, string]> = [
    [r.structures, 'drawBase'],
    [r.structures, 'drawBarricade'],
    [r.structures, 'drawTower'],
    [r.characters, 'drawEnemy'],
    [r.characters, 'drawDefender'],
  ];
  for (const [host, key] of subs) {
    const h = spyCall(host, key, key, log);
    handles.push(h);
    calls.set(key, h.calls);
  }
  return probe;
}

interface ParsedPaint {
  op: 'fill' | 'stroke';
  style: string;
  lineWidth: number;
  r: number;
  g: number;
  b: number;
  a: number;
  luma: number;
}

function parsePaintColor(style: string): { r: number; g: number; b: number; a: number; luma: number } | null {
  const m = /^rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)(?:\s*,\s*([0-9.]+))?\s*\)$/i.exec(style.trim());
  if (!m) return null;
  const r = Number(m[1]);
  const g = Number(m[2]);
  const b = Number(m[3]);
  const a = m[4] === undefined ? 1 : Number(m[4]);
  return { r, g, b, a, luma: (r + g + b) / 3 };
}

function parsePaints(styles: FakeCtx['styleLog']): ParsedPaint[] {
  return styles.map((entry) => {
    const c = parsePaintColor(entry.style);
    if (!c) throw new Error(`unexpected non-rgba paint style in overlay pass: ${entry.style}`);
    return { op: entry.op, style: entry.style, lineWidth: entry.lineWidth, ...c };
  });
}

function callIsolated(draw: (ctx: CanvasRenderingContext2D) => void): FakeCtx {
  const raw = new FakeCtx();
  raw.recordStyles = true;
  raw.recordMoves = true;
  raw.recordRects = true;
  const ctx = wrapCtx(raw);
  draw(ctx);
  return raw;
}

/* Palette-relative color checks: resolved against THERMAL tokens so visual tweaks stay green. */
type RgbLike = { r: number; g: number; b: number };

function closeToHex(c: RgbLike, hex: string, tol = 8): boolean {
  const t = hexToRgb(hex);
  return Math.abs(c.r - t.r) <= tol && Math.abs(c.g - t.g) <= tol && Math.abs(c.b - t.b) <= tol;
}

function isInkTone(p: RgbLike): boolean {
  return closeToHex(p, THERMAL.ink, 8);
}

function isCrimsonTone(p: RgbLike): boolean {
  return [THERMAL.crimsonBright, THERMAL.crimson, THERMAL.bloodLight, THERMAL.warningBright, THERMAL.blood].some(
    (hex) => closeToHex(p, hex, 10),
  );
}

function isWarmLightTone(p: RgbLike): boolean {
  return [THERMAL.white, THERMAL.hot, THERMAL.hotSoft, THERMAL.coolWhite].some((hex) => closeToHex(p, hex, 8));
}

function saturationSpread(p: RgbLike): number {
  return Math.max(p.r, p.g, p.b) - Math.min(p.r, p.g, p.b);
}

/** Warm neutral whites/grays — rejects teal/blue/purple/green tints. */
function isNeutralWarmTone(p: RgbLike): boolean {
  return saturationSpread(p) <= 28 && p.r >= p.g - 2 && p.g >= p.b - 2;
}

const EXPECTED_LAYER_ORDER: readonly string[] = [
  'terrain',
  'ambient',
  'decals',
  'groundFx',
  'groundOverlays',
  'world',
  'airFx',
  'bloom',
  'thermalPost',
  'topOverlays',
  'reticle',
];

describe('FB-12 / R2-02 regression: overlay layer order & top-pass markers', () => {
  it('exports RENDERER_LAYER_ORDER with ambient, topOverlays and reticle in concept pod-feed order', () => {
    expect(RENDERER_LAYER_ORDER).toEqual([...EXPECTED_LAYER_ORDER]);
    const idx = (name: string): number => RENDERER_LAYER_ORDER.indexOf(name);
    expect(idx('terrain')).toBeLessThan(idx('ambient'));
    expect(idx('ambient')).toBeLessThan(idx('decals'));
    expect(idx('groundOverlays')).toBeLessThan(idx('world'));
    expect(idx('world')).toBeLessThan(idx('airFx'));
    expect(idx('airFx')).toBeLessThan(idx('bloom'));
    expect(idx('bloom')).toBeLessThan(idx('thermalPost'));
    expect(idx('thermalPost')).toBeLessThan(idx('topOverlays'));
    expect(idx('topOverlays')).toBeLessThan(idx('reticle'));
  });

  it('renders macro phases in strict order (prep, breach + invalid hover + selections) with structures nested inside world', () => {
    const t = makeRenderer({ width: 1280, height: 720, dpr: 1 });
    const state = makeThoroughPrepState();
    const occupied = state.barricades[0].cell;
    const validCells = BARRICADE_VALID_CELLS.filter((c) => !(c.x === occupied.x && c.y === occupied.y));
    const breach: CellCoord[] = [
      { x: state.barricades[1].cell.x, y: state.barricades[1].cell.y },
      { x: state.barricades[3].cell.x, y: state.barricades[3].cell.y },
    ];
    const baseOverlay = {
      activeTool: 'barricade' as const,
      hoverCell: occupied, // occupied/invalid cell → invalid-hover X lives in the top pass
      validCells,
      showPathPreview: true,
      pathPreview: makePathPreview(breach),
    };
    const selections: Array<RenderOverlay['selected']> = [
      { kind: 'tower', id: state.towers[0].id },
      { kind: 'barricade', id: state.barricades[1].id },
    ];

    for (const selected of selections) {
      const probe = instrumentRenderer(t);
      try {
        renderFrame(t, state, makeOverlay({ ...baseOverlay, selected }), 2.5, 1 / 60);

        // 1. Strict macro order, flat across the frame: terrain → ambient → … → thermalPost → topOverlays → reticle.
        const macroLog = probe.log.filter((line) => probe.macroLabels.has(line.slice(1)));
        expect(macroLog).toEqual(activeLayerOrder(t.renderer).flatMap((layer) => [`+${layer}`, `-${layer}`]));

        // 2. Base/barricades/towers/defenders all draw inside `world`, never before groundOverlays or after airFx.
        const worldStart = probe.log.indexOf('+world');
        const worldEnd = probe.log.indexOf('-world');
        expect(worldStart).toBeGreaterThan(-1);
        expect(worldEnd).toBeGreaterThan(worldStart);
        const subPattern = /^[+-](drawBase|drawBarricade|drawTower|drawEnemy|drawDefender)$/;
        const subLines = probe.log.map((line, i) => ({ line, i })).filter((e) => subPattern.test(e.line));
        expect(subLines.length).toBeGreaterThan(0);
        for (const e of subLines) {
          expect(e.i, `${e.line} must be inside world`).toBeGreaterThan(worldStart);
          expect(e.i, `${e.line} must be inside world`).toBeLessThan(worldEnd);
        }
        expect(probe.calls.get('drawBase')?.length).toBe(1);
        expect(probe.calls.get('drawBarricade')?.length).toBe(state.barricades.length);
        expect(probe.calls.get('drawTower')?.length).toBe(state.towers.length);
        expect(probe.calls.get('drawDefender')?.length).toBe(5); // survivors Lv3

        // 3. Bloom is composited with the renderer's pod-feed strength (0.55), before applyPost and top overlays.
        const glowArgs = probe.calls.get('bloom')?.[0];
        expect(glowArgs).toBeDefined();
        expect(glowArgs?.[1]).toBeCloseTo(1.3, 6);

        // 4. Top pass ran after applyPost and painted the breach + hover markers.
        expect(probe.top).not.toBeNull();
        expect(probe.top!.fills).toBeGreaterThanOrEqual(3);
        expect(probe.top!.strokes).toBeGreaterThanOrEqual(10);
        expect(probe.top!.moveTo).toBeGreaterThanOrEqual(12); // 3 breach + 1 hover cells × (outline + X)
        expect(probe.top!.lineTo).toBeGreaterThanOrEqual(20);
        expect(probe.top!.lastTransformBefore).toEqual([1, 0, 0, 1, 0, 0]);

        expect(t.main.balanced).toBe(true);
        expect(t.main.violations).toEqual([]);
        expectOffscreenBalanced();
      } finally {
        probe.restore();
      }
    }
  });

  it('runs topOverlays after thermalPost under shake and every effects variant, outside the shake transform', () => {
    const t = makeRenderer({ width: 1280, height: 720, dpr: 1 });
    const state = makeThoroughCombatState();
    const fx = (t.renderer as unknown as { fx: { shakeIntensity(): number } }).fx;
    const overlayBase = {
      activeAbility: 'flare' as const,
      pointerWorld: { x: 6.2, y: 5.1 },
      selected: { kind: 'tower' as const, id: state.towers[3].id },
    };
    const shakeEvents: GameEvent[] = [
      { type: 'explosion', x: 6, y: 5, radius: 1.8, kind: 'grenade', level: 4 },
      { type: 'bossPhase', enemyId: state.enemies[5].id, phase: 2, x: 6.4, y: 4.6 },
      { type: 'shot', towerId: state.towers[0].id, towerType: 'pistol', level: 4, fromX: state.towers[0].x, fromY: state.towers[0].y, toX: 6.4, toY: 4.6 },
    ];
    let time = 0.016;

    const runVariant = (effects: RenderEffects, expectShake: boolean): void => {
      // Fire fresh shake sources right before the frame (like game events drained by the App loop).
      t.renderer.handleEvents(shakeEvents);
      const shakeBefore = fx.shakeIntensity();
      if (expectShake) expect(shakeBefore, JSON.stringify(effects)).toBeGreaterThan(0.001);

      const probe = instrumentRenderer(t);
      const translateBefore = t.main.translateCount;
      try {
        renderFrame(t, state, makeOverlay({ ...overlayBase, effects }), time, 1 / 60);

        const macroLog = probe.log.filter((line) => probe.macroLabels.has(line.slice(1)));
        expect(macroLog, JSON.stringify(effects)).toEqual(
          activeLayerOrder(t.renderer).flatMap((layer) => [`+${layer}`, `-${layer}`]),
        );

        // World sub-draws (incl. structures) stay inside world for combat too.
        const worldStart = probe.log.indexOf('+world');
        const worldEnd = probe.log.indexOf('-world');
        for (let i = 0; i < probe.log.length; i += 1) {
          if (/^[+-](drawBase|drawBarricade|drawTower|drawEnemy|drawDefender)$/.test(probe.log[i])) {
            expect(i).toBeGreaterThan(worldStart);
            expect(i).toBeLessThan(worldEnd);
          }
        }
        expect(probe.calls.get('drawEnemy')?.length).toBe(state.enemies.length);
        expect(probe.calls.get('drawBase')?.length).toBe(1);

        // Top pass executed after applyPost and drew the flare reticle even with shake/reducedMotion.
        expect(probe.top).not.toBeNull();
        expect(probe.top!.fills).toBeGreaterThanOrEqual(3);
        expect(probe.top!.strokes).toBeGreaterThanOrEqual(8);
        expect(probe.top!.arc).toBe(2);
        // It begins in pure DPR-scaled CSS space, i.e. outside the camera shake translate.
        expect(probe.top!.lastTransformBefore).toEqual([1, 0, 0, 1, 0, 0]);
        if (expectShake) {
          // Shake translate was applied earlier in the frame (inside world/bloom save-block)...
          expect(t.main.translateCount).toBeGreaterThan(translateBefore);
          expect(fx.shakeIntensity()).toBeGreaterThan(0);
        } else {
          // shake:false / reducedMotion:true must suppress shake after the FX update.
          expect(fx.shakeIntensity()).toBe(0);
        }
        // ...and nothing (neither shake nor other transforms) translates after the top pass starts.
        expect(t.main.translateCount).toBe(probe.top!.translateCountAtEntry);

        // Context state hygiene after the frame.
        expect((t.main as unknown as { globalAlpha: number }).globalAlpha).toBe(1);
        expect((t.main as unknown as { globalCompositeOperation: string }).globalCompositeOperation).toBe('source-over');
        expect(t.main.balanced).toBe(true);
        expect(t.main.violations).toEqual([]);
        expect(t.main.nonFinite).toEqual([]);
      } finally {
        probe.restore();
      }
      time += 1 / 60;
    };

    // Shake enabled (grain on, then off): pending shake is real, transforms precede bloom, top pass is unshaken.
    runVariant({ grain: true, shake: true, reducedMotion: false }, true);
    runVariant({ grain: false, shake: true, reducedMotion: false }, true);
    // Shake off.
    runVariant({ grain: false, shake: false, reducedMotion: false }, false);
    // reducedMotion overrides shake (both with and without the shake setting enabled).
    runVariant({ grain: true, shake: false, reducedMotion: true }, false);
    runVariant({ grain: false, shake: true, reducedMotion: true }, false);
    expectOffscreenBalanced();
  });

  it('top pass draws visible dark-understroke + bright-core markers for breach cells, invalid hover and flare (radius 2.3)', () => {
    const t = makeRenderer({ width: 1280, height: 720, dpr: 1 });
    const r = t.renderer as unknown as Record<string, any>;
    const proj = createProjection(1280, 720);
    const projHd = createProjection(1920, 1080);
    const prep = makeThoroughPrepState();
    const combat = makeThoroughCombatState();

    /* ---- prep: 2 breach cells + invalid hover over an occupied cell ---- */
    const occupied = prep.barricades[0].cell;
    const breach: CellCoord[] = [
      { x: prep.barricades[1].cell.x, y: prep.barricades[1].cell.y },
      { x: prep.barricades[3].cell.x, y: prep.barricades[3].cell.y },
    ];
    const validCells = BARRICADE_VALID_CELLS.filter((c) => !(c.x === occupied.x && c.y === occupied.y));
    const prepOverlay = makeOverlay({
      activeTool: 'barricade',
      hoverCell: occupied,
      validCells,
      showPathPreview: true,
      pathPreview: makePathPreview(breach),
    });

    const safe = proj.safe;
    const raw = callIsolated((ctx) => r.drawTopOverlays(ctx, prep, prepOverlay, proj, 1.25, DEFAULT_EFFECTS));
    expect(raw.stack.length).toBe(0);
    expect(raw.violations).toEqual([]);
    expect(raw.nonFinite).toEqual([]);
    // Clip to the HUD-safe playfield (computed from the projection contract, not hardcoded px).
    expect(raw.clipCount).toBe(1);
    expect(raw.rectCalls[0]).toEqual([safe.left, safe.top, safe.width, safe.height]);

    // Visible marker geometry: under-fills + diamond/X strokes (3 breach cells incl. extra + 1 hover cell).
    expect(raw.fills).toBeGreaterThanOrEqual(3);
    expect(raw.strokes).toBeGreaterThanOrEqual(10);
    expect(raw.moveToCount).toBeGreaterThanOrEqual(12); // 4 cells × (1 outline moveTo + 2 X moveTos)
    expect(raw.lineToCount).toBeGreaterThanOrEqual(20); // 4 cells × (3 outline + 2 X lineTos)

    // Palette proof (CONCEPT-REDESIGN: ink understrokes + crimson/warm-white cores, resolved via THERMAL tokens).
    const paints = parsePaints(raw.styleLog);
    expect(paints.length).toBe(raw.styleLog.length);
    const darkStrokes = paints.filter((p) => p.op === 'stroke' && isInkTone(p) && p.a >= 0.7 && p.lineWidth >= 3.4);
    const darkFills = paints.filter((p) => p.op === 'fill' && isInkTone(p) && p.a >= 0.1 && p.a <= 0.45);
    const crimsonStrokes = paints.filter((p) => p.op === 'stroke' && isCrimsonTone(p) && p.a >= 0.55 && p.lineWidth <= 3.5);
    const warmCoreStrokes = paints.filter(
      (p) => p.op === 'stroke' && isWarmLightTone(p) && p.luma >= 235 && p.a >= 0.8 && p.lineWidth <= 3,
    );
    expect(darkStrokes.length).toBeGreaterThanOrEqual(6); // breach diamond/X + hover cell/X understrokes
    expect(crimsonStrokes.length).toBeGreaterThanOrEqual(6); // breach diamond/X + hover cell crimson threat cores
    expect(warmCoreStrokes.length).toBeGreaterThanOrEqual(1); // warm-white invalid-hover X core
    expect(darkFills.length).toBeGreaterThanOrEqual(3); // translucent ink under-fills

    // Only ink / crimson family / warm neutral tones may appear (no teal/blue/green sprinkles).
    for (const p of paints) {
      expect(isInkTone(p) || isCrimsonTone(p) || isNeutralWarmTone(p), `unexpected marker color ${p.style}`).toBe(true);
    }
    const darkLineWidths = darkStrokes.map((p) => p.lineWidth);
    const coreLineWidths = [...crimsonStrokes, ...warmCoreStrokes].map((p) => p.lineWidth);
    expect(Math.min(...darkLineWidths)).toBeGreaterThanOrEqual(4.4);
    expect(Math.max(...darkLineWidths)).toBeGreaterThanOrEqual(6.2);
    expect(Math.max(...coreLineWidths)).toBeLessThanOrEqual(3.5);
    expect(Math.max(...coreLineWidths)).toBeGreaterThanOrEqual(2.5);
    // Understroke is clearly thicker than the bright core it backs.
    expect(Math.max(...darkLineWidths)).toBeGreaterThan(Math.max(...coreLineWidths) * 1.8);

    /* ---- combat: flare reticle (radius 2.3) with normal & reducedMotion effects ---- */
    const pw = { x: 6.2, y: 5.1 };
    const flareOverlay = makeOverlay({ activeAbility: 'flare', pointerWorld: pw });
    for (const effects of [
      { grain: true, shake: true, reducedMotion: false },
      { grain: false, shake: false, reducedMotion: true },
    ] as RenderEffects[]) {
      const fraw = callIsolated((ctx) => r.drawTopOverlays(ctx, combat, flareOverlay, proj, 3.7, effects));
      expect(fraw.stack.length).toBe(0);
      expect(fraw.violations).toEqual([]);
      expect(fraw.clipCount).toBe(1);
      expect(fraw.rectCalls[0]).toEqual([safe.left, safe.top, safe.width, safe.height]);
      expect(fraw.fills).toBeGreaterThanOrEqual(3);
      expect(fraw.strokes).toBeGreaterThanOrEqual(8);
      expect(fraw.arcCount).toBe(2); // ink center halo + crimson center dot
      // 3 traced ground circles (ring, outer ring, center ring) + 2 crosshair lines = 5 moveTo;
      // the 56/56/20-segment circles emit 55+55+19 lineTo, plus 2 crosshair lineTo.
      expect(fraw.moveToCount).toBe(5);
      expect(fraw.lineToCount).toBeGreaterThanOrEqual(130);

      // Radius 2.3: the first traced vertex is the ring start at (pw.x + 2.3, pw.y).
      const firstMove = fraw.movePoints[0];
      expect(firstMove).toBeDefined();
      const tilePt = proj.unproject(firstMove.x, firstMove.y);
      expect(tilePt.x - pw.x).toBeCloseTo(ABILITY_DEFS.flare.radius ?? 2.3, 6);
      expect(tilePt.y - pw.y).toBeCloseTo(0, 6);

      const fp = parsePaints(fraw.styleLog);
      const fDark = fp.filter((p) => p.op === 'stroke' && isInkTone(p) && p.a >= 0.6 && p.lineWidth >= 3.2);
      const fCrimson = fp.filter((p) => p.op === 'stroke' && isCrimsonTone(p) && p.a >= 0.5 && p.lineWidth <= 2.8);
      const fWhite = fp.filter((p) => p.op === 'stroke' && isWarmLightTone(p) && p.luma >= 235 && p.a >= 0.6);
      const fCrimsonFill = fp.filter((p) => p.op === 'fill' && isCrimsonTone(p) && p.a >= 0.6);
      const fInkFills = fp.filter((p) => p.op === 'fill' && isInkTone(p));
      expect(fDark.length).toBeGreaterThanOrEqual(4); // ring, outer ring, center ring, crosshair understrokes
      expect(fCrimson.length).toBeGreaterThanOrEqual(2); // outer + center ring crimson cores
      expect(fWhite.length).toBeGreaterThanOrEqual(2); // white dashed ring + crosshair core
      expect(fCrimsonFill.length).toBeGreaterThanOrEqual(1); // crimson center dot core
      expect(fInkFills.length).toBeGreaterThanOrEqual(2); // translucent zone fill + ink center halo
      for (const p of fp) {
        expect(isInkTone(p) || isCrimsonTone(p) || isNeutralWarmTone(p), `unexpected flare color ${p.style}`).toBe(true);
      }
      const fDarkLw = fDark.map((p) => p.lineWidth);
      const fCoreLw = [...fCrimson, ...fWhite].map((p) => p.lineWidth);
      expect(Math.min(...fDarkLw)).toBeGreaterThanOrEqual(3.4);
      expect(Math.max(...fDarkLw)).toBeGreaterThanOrEqual(6.4);
      expect(Math.max(...fCoreLw)).toBeLessThanOrEqual(2.8);
      expect(Math.max(...fDarkLw)).toBeGreaterThan(Math.max(...fCoreLw) * 2);
    }

    // HD safe rect clip.
    const hd = callIsolated((ctx) => r.drawTopOverlays(ctx, combat, flareOverlay, projHd, 1, DEFAULT_EFFECTS));
    expect(hd.rectCalls[0]).toEqual([projHd.safe.left, projHd.safe.top, projHd.safe.width, projHd.safe.height]);
  });

  it('top pass performs zero marker strokes when no top-overlay condition applies', () => {
    const t = makeRenderer({ width: 1280, height: 720, dpr: 1 });
    const r = t.renderer as unknown as Record<string, any>;
    const proj = createProjection(1280, 720);
    const prep = makeThoroughPrepState();
    const combat = makeThoroughCombatState();
    const validHover = ROAD_CELLS[ROAD_CELLS.length - 1];

    const cases: Array<{ label: string; state: GameState; overlay: RenderOverlay }> = [
      {
        label: 'prep: no activeTool, no path preview, selected tower only',
        state: prep,
        overlay: makeOverlay({ selected: { kind: 'tower', id: prep.towers[0].id } }),
      },
      {
        label: 'prep: valid hover (highlight is a ground overlay)',
        state: prep,
        overlay: makeOverlay({ activeTool: 'barricade', hoverCell: validHover, validCells: BARRICADE_VALID_CELLS }),
      },
      {
        label: 'prep: path preview with routes but empty breachCells',
        state: prep,
        overlay: makeOverlay({
          activeTool: 'barricade',
          validCells: BARRICADE_VALID_CELLS,
          showPathPreview: true,
          pathPreview: { routes: makePathPreview().routes, breachCells: [], routeLength: 13 },
        }),
      },
      {
        label: 'prep: showPathPreview=false even though breachCells exist',
        state: prep,
        overlay: makeOverlay({ showPathPreview: false, pathPreview: makePathPreview([ROAD_CELLS[1]]) }),
      },
      {
        label: 'prep: flare overlay in wrong phase',
        state: prep,
        overlay: makeOverlay({ activeAbility: 'flare', pointerWorld: { x: 5, y: 5 } }),
      },
      {
        label: 'combat: no flare, breach preview ignored outside prep',
        state: combat,
        overlay: makeOverlay({
          activeAbility: null,
          pointerWorld: { x: 5, y: 5 },
          selected: { kind: 'tower', id: combat.towers[0].id },
          showPathPreview: true,
          pathPreview: makePathPreview([ROAD_CELLS[1]]),
        }),
      },
      {
        label: 'combat: flare without pointerWorld',
        state: combat,
        overlay: makeOverlay({ activeAbility: 'flare', pointerWorld: null }),
      },
      {
        label: 'combat: overdrive ability (no targeting reticle)',
        state: combat,
        overlay: makeOverlay({ activeAbility: 'overdrive', pointerWorld: { x: 5, y: 5 } }),
      },
    ];

    for (const c of cases) {
      const raw = callIsolated((ctx) => r.drawTopOverlays(ctx, c.state, c.overlay, proj, 1.1, DEFAULT_EFFECTS));
      expect(raw.fills, `${c.label}: fills`).toBe(0);
      expect(raw.strokes, `${c.label}: strokes`).toBe(0);
      expect(raw.moveToCount, `${c.label}: moveTo`).toBe(0);
      expect(raw.lineToCount, `${c.label}: lineTo`).toBe(0);
      expect(raw.arcCount, `${c.label}: arc`).toBe(0);
      expect(raw.styleLog, `${c.label}: paints`).toEqual([]);
      expect(raw.clipCount, `${c.label}: still clips to safe rect`).toBe(1);
      expect(raw.stack.length, `${c.label}: balanced`).toBe(0);
      expect(raw.violations, `${c.label}: violations`).toEqual([]);
    }

    // Full-frame counterpart: combat with no overlay → topOverlays still scheduled, zero paints inside it.
    const probe = instrumentRenderer(t);
    try {
      renderFrame(t, combat, makeOverlay(), 4, 1 / 60);
      expect(probe.log).toContain('+topOverlays');
      expect(probe.top).not.toBeNull();
      expect(probe.top!.fills).toBe(0);
      expect(probe.top!.strokes).toBe(0);
      expect(probe.top!.styles).toEqual([]);
    } finally {
      probe.restore();
    }
  });

  it('ground pass still draws valid cells / routes / selection / overdrive, but no longer draws breach markers, invalid-hover X or the flare circle', () => {
    const t = makeRenderer({ width: 1280, height: 720, dpr: 1 });
    const r = t.renderer as unknown as Record<string, any>;
    const proj = createProjection(1280, 720);
    const prep = makeThoroughPrepState();
    const combatNoOverdrive = makeThoroughCombatState({
      abilities: { cooldown: { flare: 0, overdrive: 0 }, overdriveTimer: 0 },
    });

    const occupied = prep.barricades[0].cell;
    const breach: CellCoord[] = [
      { x: prep.barricades[1].cell.x, y: prep.barricades[1].cell.y },
      { x: prep.barricades[2].cell.x, y: prep.barricades[2].cell.y },
    ];

    /* (a) Breach cells + invalid hover, no routes, empty validCells: ground pass draws nothing. */
    const breachOnlyOverlay = makeOverlay({
      activeTool: 'barricade',
      hoverCell: occupied,
      validCells: [],
      showPathPreview: true,
      pathPreview: { routes: [], breachCells: breach.map((c) => ({ ...c })), routeLength: 0 },
    });
    const groundBreach = callIsolated((ctx) => r.drawGroundOverlays(ctx, prep, breachOnlyOverlay, proj, 1.3, DEFAULT_EFFECTS));
    expect(groundBreach.fills).toBe(0);
    expect(groundBreach.strokes).toBe(0);
    expect(groundBreach.moveToCount).toBe(0);
    expect(groundBreach.styleLog).toEqual([]);
    expect(groundBreach.stack.length).toBe(0);
    expect(groundBreach.clipCount).toBe(1);

    // The same overlay through the top pass DOES paint the breach + hover markers.
    const topBreach = callIsolated((ctx) => r.drawTopOverlays(ctx, prep, breachOnlyOverlay, proj, 1.3, DEFAULT_EFFECTS));
    expect(topBreach.fills).toBeGreaterThanOrEqual(3);
    expect(topBreach.strokes).toBeGreaterThanOrEqual(10);

    /* (b) Routes only + invalid hover: ground pass draws light route strokes, top pass has zero dark understrokes. */
    const routesOverlay = makeOverlay({
      activeTool: 'barricade',
      hoverCell: occupied,
      validCells: [],
      showPathPreview: true,
      pathPreview: { routes: makePathPreview().routes, breachCells: [], routeLength: 13 },
    });
    const groundRoutes = callIsolated((ctx) => r.drawGroundOverlays(ctx, prep, routesOverlay, proj, 1.3, DEFAULT_EFFECTS));
    expect(groundRoutes.strokes).toBeGreaterThanOrEqual(6); // 2 routes × (halo + dotted line + chevrons)
    expect(groundRoutes.fills).toBe(0);
    const groundRoutePaints = parsePaints(groundRoutes.styleLog);
    expect(groundRoutePaints.length).toBeGreaterThanOrEqual(6);
    expect(groundRoutePaints.some((p) => isInkTone(p) || isCrimsonTone(p))).toBe(false); // no threat/understroke colors
    expect(groundRoutePaints.every((p) => isNeutralWarmTone(p))).toBe(true); // warm-neutral route lines
    expect(groundRoutePaints.every((p) => p.a <= 0.8)).toBe(true); // ground stays faint/translucent
    expect(groundRoutes.stack.length).toBe(0);

    // Same routes-only overlay in the top pass: only the invalid-hover marker (1 fill, 4 strokes).
    const topRoutes = callIsolated((ctx) => r.drawTopOverlays(ctx, prep, routesOverlay, proj, 1.3, DEFAULT_EFFECTS));
    const topRoutePaints = parsePaints(topRoutes.styleLog);
    expect(topRoutes.fills).toBe(1); // one ink under-fill for the hover cell
    expect(topRoutes.strokes).toBe(4); // cell: dark + crimson core; X: dark + warm-white core
    expect(topRoutePaints.some((p) => p.op === 'stroke' && isInkTone(p) && p.a >= 0.8 && p.lineWidth >= 4)).toBe(true);
    expect(topRoutePaints.some((p) => p.op === 'stroke' && isCrimsonTone(p))).toBe(true);
    expect(topRoutePaints.some((p) => p.op === 'stroke' && isWarmLightTone(p))).toBe(true);

    /* (c) Valid hover + validCells + selection: ground pass draws all of it, top pass draws nothing. */
    const validHover = ROAD_CELLS[ROAD_CELLS.length - 1];
    const validOverlay = makeOverlay({
      activeTool: 'barricade',
      hoverCell: validHover,
      validCells: BARRICADE_VALID_CELLS,
      showPathPreview: true,
      pathPreview: { routes: makePathPreview().routes, breachCells: [], routeLength: 13 },
      selected: { kind: 'tower', id: prep.towers[0].id },
    });
    const groundValid = callIsolated((ctx) => r.drawGroundOverlays(ctx, prep, validOverlay, proj, 1.3, DEFAULT_EFFECTS));
    const topValid = callIsolated((ctx) => r.drawTopOverlays(ctx, prep, validOverlay, proj, 1.3, DEFAULT_EFFECTS));
    expect(groundValid.fills).toBeGreaterThanOrEqual(BARRICADE_VALID_CELLS.length + 2); // valid cells + hover + selection ring
    expect(groundValid.strokes).toBeGreaterThanOrEqual(BARRICADE_VALID_CELLS.length + 6);
    expect(groundValid.stack.length).toBe(0);
    const validPaints = parsePaints(groundValid.styleLog);
    expect(validPaints.length).toBeGreaterThanOrEqual(BARRICADE_VALID_CELLS.length);
    expect(validPaints.some((p) => isInkTone(p) || isCrimsonTone(p))).toBe(false); // warm-white sensor markers / rings only
    expect(validPaints.every((p) => isNeutralWarmTone(p))).toBe(true);
    expect(topValid.fills).toBe(0);
    expect(topValid.strokes).toBe(0);
    expect(topValid.styleLog).toEqual([]);

    /* (d) Combat flare: ground pass no longer draws the circle; top pass does. */
    const flareOverlay = makeOverlay({ activeAbility: 'flare', pointerWorld: { x: 6.2, y: 5.1 } });
    const groundFlare = callIsolated((ctx) => r.drawGroundOverlays(ctx, combatNoOverdrive, flareOverlay, proj, 1.3, DEFAULT_EFFECTS));
    expect(groundFlare.fills).toBe(0);
    expect(groundFlare.strokes).toBe(0);
    expect(groundFlare.moveToCount).toBe(0);
    expect(groundFlare.styleLog).toEqual([]);
    const topFlare = callIsolated((ctx) => r.drawTopOverlays(ctx, combatNoOverdrive, flareOverlay, proj, 1.3, DEFAULT_EFFECTS));
    expect(topFlare.fills).toBeGreaterThanOrEqual(3);
    expect(topFlare.strokes).toBeGreaterThanOrEqual(8);
    expect(topFlare.moveToCount).toBe(5); // 3 ground circles + 2 crosshair arms
    expect(topFlare.lineToCount).toBeGreaterThanOrEqual(130);

    /* (e) Ground pass still draws overdrive perimeter + selection ring when present. */
    const combatOverdrive = makeThoroughCombatState();
    const overdriveOverlay = makeOverlay({ selected: { kind: 'tower', id: combatOverdrive.towers[0].id } });
    const groundOd = callIsolated((ctx) => r.drawGroundOverlays(ctx, combatOverdrive, overdriveOverlay, proj, 1.3, DEFAULT_EFFECTS));
    expect(groundOd.fills).toBeGreaterThanOrEqual(1); // overdrive ring fill (selected tower ring fill may be clipped)
    expect(groundOd.strokes).toBeGreaterThanOrEqual(2);
    expect(groundOd.stack.length).toBe(0);
    const odPaints = parsePaints(groundOd.styleLog);
    expect(odPaints.some((p) => isInkTone(p) || isCrimsonTone(p))).toBe(false);
    expect(odPaints.every((p) => isNeutralWarmTone(p))).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* 8. Concept redesign (pod feed): reticle, attract showcase, scale    */
/* ------------------------------------------------------------------ */

const ATTRACT_SKIPPED_LAYERS: ReadonlySet<string> = new Set(['groundFx', 'groundOverlays', 'world', 'topOverlays']);

describe('Concept redesign (pod feed): reticle, showcase attract mode, actor scale, hover & pulses', () => {
  it('prep reticle draws TGT after thermal post, snaps to pointerWorld first, eases smoothly, and falls back to hoverCell', () => {
    const t = makeRenderer({ width: 1280, height: 720, dpr: 1 });
    const lightPrep = emptyState('prep');
    const proj = createProjection(1280, 720);
    const layout = computeReticleLayout(1280, 720);
    // Large reticle: diameter ≈ 64% of viewport height (clamped by the width limit).
    expect(layout.diameter).toBeCloseTo(720 * 0.64, 6);

    const probe = instrumentRenderer(t);
    try {
      let rt = 0.3;
      // Frame 1: pointerWorld left of center; hoverCell elsewhere must be ignored while pointerWorld is set.
      const leftPointer: Vec2 = { x: 0.8, y: 1.2 };
      renderFrame(t, lightPrep, makeOverlay({ pointerWorld: leftPointer, hoverCell: { x: 12, y: 8 } }), rt, 1 / 60);
      expect(probe.reticle).not.toBeNull();
      const r1 = probe.reticle!.arcs[0];
      expect(r1).toBeDefined();
      expect(r1[2]).toBeCloseTo(layout.radius, 5);
      const focusL = proj.project(leftPointer.x, leftPointer.y);
      const wantL = desiredReticleCenter(1280, 720, focusL.x, focusL.y, 1280 * 0.14, 720 * 0.07);
      expect(r1[0]).toBeCloseTo(wantL.x, 4); // first frame snaps to the pointer-derived focus
      expect(r1[1]).toBeCloseTo(wantL.y, 4);
      expect(r1[0]).toBeLessThan(layout.cx);
      expect(probe.reticle!.texts).toContain('TGT');
      expect(probe.reticle!.texts.some((s) => s.includes('%'))).toBe(false); // no target lock in prep
      expect(probe.reticle!.lastTransformBefore).toEqual([1, 0, 0, 1, 0, 0]);

      // Pointer jumps to the far right → the reticle eases toward the new desired center frame by frame.
      const rightPointer: Vec2 = { x: 13.4, y: 8.5 };
      const focusR = proj.project(rightPointer.x, rightPointer.y);
      const wantR = desiredReticleCenter(1280, 720, focusR.x, focusR.y, 1280 * 0.14, 720 * 0.07);
      const centers: Array<[number, number]> = [];
      const ease = (overlay: RenderOverlay, dt: number): void => {
        rt += dt;
        renderFrame(t, lightPrep, overlay, rt, dt);
        centers.push([probe.reticle!.arcs[0][0], probe.reticle!.arcs[0][1]]);
      };
      ease(makeOverlay({ pointerWorld: rightPointer }), 1 / 60);
      for (let i = 0; i < 16; i += 1) ease(makeOverlay({ pointerWorld: rightPointer }), 0.1);
      // Distance to the pointer-derived center shrinks every frame (smooth easing, never a single-frame snap).
      const dists = centers.map((c) => Math.hypot(c[0] - wantR.x, c[1] - wantR.y));
      for (let i = 1; i < dists.length; i += 1) {
        expect(dists[i]).toBeLessThanOrEqual(dists[i - 1] + 1e-6);
      }
      expect(centers[centers.length - 1][0]).toBeGreaterThan(r1[0] + 50);
      expect(dists[1]).toBeGreaterThan(5); // not yet at the target after the first eased steps
      const settled = probe.reticle!.arcs[0];
      expect(Math.abs(settled[0] - wantR.x)).toBeLessThan(0.5);
      expect(Math.abs(settled[1] - wantR.y)).toBeLessThan(0.5);

      // hoverCell fallback when pointerWorld is absent: eases toward the hovered cell centre.
      const hoverCell = { x: 2, y: 7 };
      const focusH = proj.project(hoverCell.x + 0.5, hoverCell.y + 0.5);
      const wantH = desiredReticleCenter(1280, 720, focusH.x, focusH.y, 1280 * 0.14, 720 * 0.07);
      const beforeHover = probe.reticle!.arcs[0][0];
      ease(makeOverlay({ pointerWorld: null, hoverCell }), 0.1);
      const rH = probe.reticle!.arcs[0];
      expect(rH[0]).toBeLessThan(beforeHover); // moved left toward the hovered cell
      expect(rH[0]).toBeGreaterThan(wantH.x); // but eased, not snapped
      for (let i = 0; i < 13; i += 1) ease(makeOverlay({ pointerWorld: null, hoverCell }), 0.1);
      const settledH = probe.reticle!.arcs[0];
      expect(Math.abs(settledH[0] - wantH.x)).toBeLessThan(0.5);
      expect(Math.abs(settledH[1] - wantH.y)).toBeLessThan(0.5);
      expect(probe.reticle!.texts).toContain('TGT'); // reticle always redraws after thermal post

      expect(t.main.balanced).toBe(true);
      expect(t.main.violations).toEqual([]);
      expect(t.main.nonFinite).toEqual([]);
    } finally {
      probe.restore();
    }
    expectOffscreenBalanced();
  });

  it('combat reticle adds a target-lock tag for the priority boss after post, and none when no enemy is alive', () => {
    const t = makeRenderer({ width: 1280, height: 720, dpr: 1 });
    const combat = makeThoroughCombatState();
    const boss3 = combat.enemies.find((e) => e.id === 7) as Enemy;
    const probe = instrumentRenderer(t);
    try {
      // Priority: phase-3 colossus (id 7, hp 210/1300 → 16%).
      renderFrame(t, combat, makeOverlay(), 1.2, 1 / 60);
      expect(probe.reticle).not.toBeNull();
      expect(probe.reticle!.texts).toContain('TGT');
      const expectedTag = `${ENEMY_TAGS[boss3.type]} ${Math.round((boss3.hp / boss3.maxHp) * 100)}%`;
      expect(expectedTag).toBe(`${ENEMY_TAGS.colossus} 16%`);
      expect(probe.reticle!.texts).toContain(expectedTag);
      expect(probe.reticle!.lastTransformBefore).toEqual([1, 0, 0, 1, 0, 0]);
      const lockedArcCount = probe.reticle!.arcs.length;

      // reducedMotion + long time still draws the lock without throwing or non-finite geometry.
      renderFrame(t, combat, makeOverlay({ effects: { grain: false, shake: false, reducedMotion: true } }), 98765.25, 0.05);
      expect(probe.reticle!.texts).toContain(expectedTag);
      expect(probe.reticle!.texts).toContain('TGT');

      // No living enemy → reticle only, no lock ring arcs and no '%' tag.
      const emptyCombat = makeThoroughCombatState({ enemies: [] });
      renderFrame(t, emptyCombat, makeOverlay(), 1.3, 1 / 60);
      expect(probe.reticle!.texts).toContain('TGT');
      expect(probe.reticle!.texts.some((s) => s.includes('%'))).toBe(false);
      for (const label of Object.values(ENEMY_TAGS)) {
        expect(probe.reticle!.texts.some((s) => s.startsWith(label))).toBe(false);
      }
      expect(probe.reticle!.arcs.length).toBeLessThan(lockedArcCount); // lock adds its own segmented ring arcs

      // Target lock near the bottom-right edge exercises the tag-box clamping branch.
      const edgeBoss = makeEnemy(50, 'colossus', 13.85, 9.75, { hp: 195, bossPhase: 3 });
      const edgeState = makeThoroughCombatState({ enemies: [edgeBoss] });
      renderFrame(t, edgeState, makeOverlay(), 1.4, 1 / 60);
      expect(probe.reticle!.texts).toContain(`COLOSSUS ${Math.round((195 / edgeBoss.maxHp) * 100)}%`);
      // dt=0 / time=0 lock draw is still safe.
      renderFrame(t, edgeState, makeOverlay(), 0, 0);
      expect(probe.reticle!.texts.filter((s) => s.includes('%')).length).toBeGreaterThanOrEqual(1);

      expect(t.main.balanced).toBe(true);
      expect(t.main.violations).toEqual([]);
      expect(t.main.nonFinite).toEqual([]);
    } finally {
      probe.restore();
    }
    expectOffscreenBalanced();
  });

  it('sensor markers: prep valid pads draw ring + cardinal ticks, road cells draw brackets + centre dot in warm-white tones', () => {
    const t = makeRenderer({ width: 1280, height: 720, dpr: 1 });
    const r = t.renderer as unknown as Record<string, any>;
    const proj = createProjection(1280, 720);
    const prep = makeThoroughPrepState();
    const padCell = TOWER_PADS[0].cell;
    const roadCell = ROAD_CELLS[0];

    // Pad cell only: thin ground ring (fill + stroke) + 4 cardinal tick lines, no old cell-filling diamond.
    const padRaw = callIsolated((ctx) =>
      r.drawGroundOverlays(
        ctx,
        prep,
        makeOverlay({ activeTool: 'pistol', validCells: [{ x: padCell.x, y: padCell.y }] }),
        proj,
        1.5,
        DEFAULT_EFFECTS,
      ),
    );
    expect(padRaw.fills).toBeGreaterThanOrEqual(1);
    expect(padRaw.strokes).toBeGreaterThanOrEqual(2); // ring + cardinal ticks
    expect(padRaw.moveToCount).toBeGreaterThanOrEqual(5); // ring start + 4 ticks
    expect(padRaw.arcCount).toBe(0);
    const padPaints = parsePaints(padRaw.styleLog);
    expect(padPaints.every((p) => isNeutralWarmTone(p) && p.luma >= 150)).toBe(true);
    expect(padPaints.some((p) => p.op === 'stroke' && closeToHex(p, THERMAL.hotSoft, 8))).toBe(true);
    expect(padPaints.some((p) => isInkTone(p) || isCrimsonTone(p))).toBe(false);

    // Barricade road cell only: 4 corner brackets (stroke) + centre dot (arc fill).
    const roadRaw = callIsolated((ctx) =>
      r.drawGroundOverlays(
        ctx,
        prep,
        makeOverlay({ activeTool: 'barricade', validCells: [{ x: roadCell.x, y: roadCell.y }] }),
        proj,
        1.5,
        DEFAULT_EFFECTS,
      ),
    );
    expect(roadRaw.strokes).toBeGreaterThanOrEqual(1);
    expect(roadRaw.fills).toBeGreaterThanOrEqual(1);
    expect(roadRaw.arcCount).toBeGreaterThanOrEqual(1); // centre dot
    expect(roadRaw.moveToCount).toBeGreaterThanOrEqual(4); // 4 bracket corners
    const roadPaints = parsePaints(roadRaw.styleLog);
    expect(roadPaints.every((p) => isNeutralWarmTone(p) && p.luma >= 150)).toBe(true);
    expect(roadPaints.some((p) => isInkTone(p) || isCrimsonTone(p))).toBe(false);

    // Pad + road cells together plus a valid road hover: all markers warm white, hover ring brighter/thicker.
    const bothRaw = callIsolated((ctx) =>
      r.drawGroundOverlays(
        ctx,
        prep,
        makeOverlay({
          activeTool: 'barricade',
          validCells: [{ x: padCell.x, y: padCell.y }, { x: roadCell.x, y: roadCell.y }],
          hoverCell: { x: roadCell.x, y: roadCell.y },
        }),
        proj,
        1.5,
        DEFAULT_EFFECTS,
      ),
    );
    expect(bothRaw.fills).toBeGreaterThanOrEqual(3); // pad ring + road dot + hover fill
    expect(bothRaw.strokes).toBeGreaterThanOrEqual(4);
    expect(bothRaw.arcCount).toBeGreaterThanOrEqual(1);
    const bothPaints = parsePaints(bothRaw.styleLog);
    expect(bothPaints.some((p) => isInkTone(p) || isCrimsonTone(p))).toBe(false);
    expect(bothPaints.every((p) => isNeutralWarmTone(p) && p.a <= 0.95)).toBe(true);
    expect(bothRaw.styleLog.some((e) => e.op === 'stroke' && e.lineWidth >= 1.5)).toBe(true); // hover highlight
    expect(bothRaw.stack.length).toBe(0);
    expect(bothRaw.clipCount).toBe(1);
  });

  it('attract mode draws the synthetic showcase horde, skips gameplay/structure/top passes, resets FX on switches and keeps the reticle', () => {
    const t = makeRenderer({ width: 1280, height: 720, dpr: 1 });
    const r = t.renderer as unknown as Record<string, any>;
    const realEnemy = makeEnemy(1, 'walker', 4.2, 4.5);
    const realState = makeThoroughCombatState({ enemies: [realEnemy] });
    const probe = instrumentRenderer(t);
    const extraHandles: SpyHandle[] = [];
    const extraLog: string[] = [];
    const addSpy = (host: Record<string, any>, key: string): unknown[][] => {
      const h = spyCall(host, key, key, extraLog);
      extraHandles.push(h);
      return h.calls;
    };

    try {
      const syncCalls = addSpy(r.characters, 'sync');
      const resetChars = addSpy(r.characters, 'reset');
      const resetFx = addSpy(r.fx, 'reset');
      const pulseCalls = addSpy(r.fx, 'pulseTarget');
      const drawDefenderCalls = addSpy(r.characters, 'drawDefender');

      /* ---- Frame 1: normal combat world ---- */
      renderFrame(t, realState, makeOverlay(), 0.1, 1 / 60);
      expect(syncCalls.length).toBe(1);
      expect(syncCalls[0][0]).toBe(realState);
      let enemyCalls = probe.calls.get('drawEnemy') ?? [];
      expect(enemyCalls.length).toBe(1);
      expect((enemyCalls[0][1] as Enemy).id).toBe(realEnemy.id);
      expect(probe.calls.get('drawBase')?.length).toBe(1);
      expect(probe.calls.get('drawBarricade')?.length).toBe(realState.barricades.length);
      expect(probe.calls.get('drawTower')?.length).toBe(realState.towers.length);
      expect(drawDefenderCalls.length).toBeGreaterThanOrEqual(2);
      expect(probe.calls.get('topOverlays')?.length).toBe(1);
      expect(probe.calls.get('reticle')?.length).toBe(1);
      expect(probe.reticle?.texts).toContain('TGT');
      expect(probe.calls.get('bloom')?.[0]?.[1]).toBeCloseTo(1.3, 6);
      expect(resetFx.length).toBe(0); // initial mode is not a transition
      expect(resetChars.length).toBe(0);

      const baseBefore = probe.calls.get('drawBase')?.length ?? 0;
      const barricadeBefore = probe.calls.get('drawBarricade')?.length ?? 0;
      const towerBefore = probe.calls.get('drawTower')?.length ?? 0;
      const defenderBefore = drawDefenderCalls.length;
      const groundBefore = probe.calls.get('groundFx')?.length ?? 0;
      const groundOverlayBefore = probe.calls.get('groundOverlays')?.length ?? 0;
      const topBefore = probe.calls.get('topOverlays')?.length ?? 0;
      const pulseBefore = pulseCalls.length;

      /* ---- Frame 2: enter attract with the same real state ---- */
      const logStartEnter = probe.log.length;
      renderFrame(t, realState, makeOverlay({ attractMode: true }), 0.12, 1 / 60);
      expect(resetFx.length).toBe(1); // FX reset on entering attract
      expect(resetChars.length).toBe(1);
      expect(syncCalls.length).toBe(2);
      const synthState = syncCalls[1][0] as GameState;
      expect(synthState).not.toBe(realState);
      expect(synthState.enemies).not.toBe(realState.enemies);
      expect(synthState.enemies.length).toBe(SHOWCASE_COUNT);
      expect(SHOWCASE_COUNT).toBeGreaterThanOrEqual(30);
      expect(synthState.enemies.every((e) => e.id >= 900000)).toBe(true);
      expect(realState.enemies.length).toBe(1); // real state untouched

      // Showcase actors all drawn through CharacterRenderer with the enlarged showcase scale.
      enemyCalls = probe.calls.get('drawEnemy') ?? [];
      expect(enemyCalls.length).toBe(1 + SHOWCASE_COUNT);
      const showcaseCalls = enemyCalls.slice(1);
      const tilePx = (r.proj as Projection).tilePx;
      for (const call of showcaseCalls) {
        const cmd = call[0] as { actorScale?: number; tilePx: number };
        expect(cmd.actorScale).toBeCloseTo(ACTOR_SCALE, 9);
        expect((call[1] as Enemy).id).toBeGreaterThanOrEqual(900000);
      }
      for (const call of showcaseCalls.slice(0, 6)) {
        expect((call[0] as { tilePx: number }).tilePx).toBeCloseTo(tilePx * 2.36, 5);
      }

      // No structures / defenders / ground overlays / top overlays / target pulses in attract.
      expect(probe.calls.get('drawBase')?.length).toBe(baseBefore);
      expect(probe.calls.get('drawBarricade')?.length).toBe(barricadeBefore);
      expect(probe.calls.get('drawTower')?.length).toBe(towerBefore);
      expect(drawDefenderCalls.length).toBe(defenderBefore);
      expect(probe.calls.get('groundFx')?.length).toBe(groundBefore);
      expect(probe.calls.get('groundOverlays')?.length).toBe(groundOverlayBefore);
      expect(probe.calls.get('topOverlays')?.length).toBe(topBefore);
      expect(pulseCalls.length).toBe(pulseBefore);
      // Air FX + character sync receive the synthetic showcase state.
      expect(probe.calls.get('airFx')?.[1]?.[3]).toBe(synthState);
      expect(probe.calls.get('bloom')?.[1]?.[1]).toBeCloseTo(1.3, 6);

      // Macro order in attract skips ground/world/top passes; reticle still drawn last.
      const macroAttract = probe.log
        .slice(logStartEnter)
        .filter((line) => probe.macroLabels.has(line.slice(1)));
      const attractLayers = activeLayerOrder(t.renderer).filter((layer) => !ATTRACT_SKIPPED_LAYERS.has(layer));
      expect(attractLayers).toEqual(RENDERER_LAYER_ORDER.filter((layer) => !ATTRACT_SKIPPED_LAYERS.has(layer)));
      expect(macroAttract).toEqual(attractLayers.flatMap((layer) => [`+${layer}`, `-${layer}`]));
      expect(probe.reticle).not.toBeNull();
      expect(probe.reticle!.texts).toContain('TGT');
      const layout = computeReticleLayout(1280, 720);
      expect(probe.reticle!.arcs[0][0]).toBeCloseTo(layout.cx, 3); // fixed center in attract
      expect(probe.reticle!.arcs[0][1]).toBeCloseTo(layout.cy, 3);
      expect(probe.reticle!.arcs[0][2]).toBeCloseTo(layout.radius, 5);

      /* ---- Staying in attract does not reset again; horde drifts ---- */
      renderFrame(t, realState, makeOverlay({ attractMode: true }), 0.16, 0.05);
      expect(resetFx.length).toBe(1);
      expect(resetChars.length).toBe(1);
      const actors = (r.showcase as { actors: Array<{ u: number; v: number }> }).actors;
      const beforeUs = actors.map((a) => a.u);
      for (let i = 0; i < 6; i += 1) {
        renderFrame(t, realState, makeOverlay({ attractMode: true }), 0.2 + i * 0.05, 0.05, { checkOffscreen: i === 5 });
      }
      const maxDrift = Math.max(...actors.map((a, i) => Math.abs(a.u - beforeUs[i])));
      expect(maxDrift).toBeGreaterThan(1e-4);

      /* ---- Leave attract: resets again, real world/structure/top passes return ---- */
      const logStartLeave = probe.log.length;
      const resetsBeforeLeave = resetFx.length;
      renderFrame(t, realState, makeOverlay(), 0.6, 1 / 60);
      expect(resetFx.length).toBe(resetsBeforeLeave + 1);
      expect(resetChars.length).toBe(resetsBeforeLeave + 1);
      expect(syncCalls[syncCalls.length - 1][0]).toBe(realState);
      const backEnemyCalls = probe.calls.get('drawEnemy') ?? [];
      expect((backEnemyCalls[backEnemyCalls.length - 1][1] as Enemy).id).toBe(realEnemy.id);
      expect(probe.calls.get('drawBase')?.length).toBe(baseBefore + 1);
      expect(probe.calls.get('drawBarricade')?.length).toBe(barricadeBefore + realState.barricades.length);
      expect(probe.calls.get('drawTower')?.length).toBe(towerBefore + realState.towers.length);
      expect(probe.calls.get('topOverlays')?.length).toBe(topBefore + 1);
      expect(probe.calls.get('bloom')?.slice(-1)[0]?.[1]).toBeCloseTo(1.3, 6);
      expect(probe.reticle).not.toBeNull();
      expect(probe.reticle!.texts).toContain('TGT');
      const macroBack = probe.log
        .slice(logStartLeave)
        .filter((line) => probe.macroLabels.has(line.slice(1)));
      expect(macroBack).toEqual(activeLayerOrder(t.renderer).flatMap((layer) => [`+${layer}`, `-${layer}`]));

      /* ---- Re-enter attract: horde starts from the deterministic seed again ---- */
      const seed = createShowcaseHorde();
      renderFrame(t, realState, makeOverlay({ attractMode: true }), 0, 0);
      expect(resetFx.length).toBe(resetsBeforeLeave + 2);
      for (let i = 0; i < actors.length; i += 1) {
        expect(actors[i].u).toBeCloseTo(seed.actors[i].u, 10);
        expect(actors[i].v).toBeCloseTo(seed.actors[i].v, 10);
      }
      // real state remains untouched by all showcase frames
      expect(realState.enemies.length).toBe(1);
      expect(realState.enemies[0]).toBe(realEnemy);
      expect(t.main.balanced).toBe(true);
      expect(t.main.violations).toEqual([]);
      expect(t.main.nonFinite).toEqual([]);
    } finally {
      for (let i = extraHandles.length - 1; i >= 0; i -= 1) extraHandles[i].restore();
      probe.restore();
    }
    expectOffscreenBalanced();
  });

  it('attract mode renders at 1280×720 and 1920×1080 across grain/shake/reducedMotion variants with balanced contexts', () => {
    const t = makeRenderer({ width: 1280, height: 720, dpr: 1 });
    const state = makeThoroughCombatState({ enemies: [makeEnemy(1, 'walker', 4.2, 4.5)] });
    const variants: RenderEffects[] = [
      { grain: true, shake: true, reducedMotion: false },
      { grain: false, shake: false, reducedMotion: false },
      { grain: true, shake: false, reducedMotion: true },
    ];
    let time = 0.5;
    const viewports = [
      { w: 1280, h: 720 },
      { w: 1920, h: 1080 },
    ];
    for (const vp of viewports) {
      if (vp.w !== 1280) resizeViaObserver(t, vp.w, vp.h);
      /* Gameplay frame: canvas telemetry blocks must stay hidden (DOM owns them);
       * only the reticle TGT box / lock tags and in-world readouts remain. */
      const gameTextStart = t.main.fillTextCalls.length;
      renderFrame(t, state, makeOverlay(), time, 1 / 60, { checkOffscreen: false }); // leave attract (gameplay)
      const gameTexts = t.main.fillTextCalls.slice(gameTextStart);
      expect(gameTexts).toContain('TGT');
      for (const hidden of ['REC', 'CAM-02', 'METRICS', 'DRONE POD']) {
        expect(gameTexts).not.toContain(hidden);
      }
      expect(gameTexts.some((s) => s.startsWith('NAV') || s.startsWith('TIME') || s.startsWith('RNG'))).toBe(false);
      time += 1 / 60;
      /* Attract/title frames: canvas telemetry blocks appear (DOM hidden). */
      const attractStart = t.main.fillTextCalls.length;
      for (const effects of variants) {
        for (let i = 0; i < 2; i += 1) {
          renderFrame(t, state, makeOverlay({ attractMode: true, effects }), time, 1 / 60, {
            checkOffscreen: i === 0,
          });
          time += 1 / 60;
        }
      }
      const attractTexts = t.main.fillTextCalls.slice(attractStart);
      expect(attractTexts).toContain('TGT');
      expect(attractTexts).toContain('REC');
      expect(attractTexts).toContain('CAM-02');
      expect(attractTexts).toContain('METRICS');
      expect(attractTexts.some((s) => s.startsWith('DRONE POD'))).toBe(true);
      expect(t.canvas.width).toBe(vp.w);
      expect(t.canvas.height).toBe(vp.h);
    }
    // Leaving attract at the end: gameplay world renders normally again at 1920×1080.
    renderFrame(t, state, makeOverlay(), time, 1 / 60);
    expectOffscreenBalanced();
  });

  it('passes actorScale 1.3 to enemy/defender draw commands and hovered/selected opts to structures', () => {
    const t = makeRenderer({ width: 1280, height: 720, dpr: 1 });
    const prep = makeThoroughPrepState();
    const combat = makeThoroughCombatState();
    const r = t.renderer as unknown as Record<string, any>;
    const probe = instrumentRenderer(t);
    try {
      const tilePx = (r.proj as Projection).tilePx;
      const hoverTower = prep.towers[2];
      const hoverBarricade = prep.barricades[1];
      const towerCount = prep.towers.length;
      const barricadeCount = prep.barricades.length;

      /* ---- Prep frame 1: hover a tower cell without an active tool ---- */
      renderFrame(t, prep, makeOverlay({ hoverCell: { x: hoverTower.cell.x, y: hoverTower.cell.y } }), 1, 1 / 60);
      const frame1Towers = probe.calls.get('drawTower') ?? [];
      expect(frame1Towers.length).toBe(towerCount);
      for (const call of frame1Towers) {
        const tw = call[1] as Tower;
        const opts = call[3] as { selected?: boolean; hovered?: boolean; ghost?: boolean };
        expect(opts.ghost).toBeFalsy();
        if (tw.id === hoverTower.id) {
          expect(opts.hovered).toBe(true);
          expect(opts.selected).toBe(false);
        } else {
          expect(opts.hovered).toBeFalsy();
          expect(opts.selected).toBe(false);
        }
      }
      const defenderCalls = probe.calls.get('drawDefender') ?? [];
      expect(defenderCalls.length).toBeGreaterThanOrEqual(2);
      for (const call of defenderCalls) {
        const cmd = call[0] as {
          actorScale?: number;
          tilePx: number;
          reducedMotion: boolean;
          project: (x: number, y: number) => Vec2;
        };
        expect(cmd.actorScale).toBeCloseTo(ACTOR_SCALE, 9);
        expect(cmd.tilePx).toBeCloseTo(tilePx * 0.96, 5);
        expect(cmd.reducedMotion).toBe(false);
        const p = cmd.project(5, 5);
        expect(Number.isFinite(p.x) && Number.isFinite(p.y)).toBe(true);
      }

      /* ---- Prep frame 2: hover a barricade cell ---- */
      renderFrame(t, prep, makeOverlay({ hoverCell: { x: hoverBarricade.cell.x, y: hoverBarricade.cell.y } }), 1.1, 1 / 60);
      const allBarricades = probe.calls.get('drawBarricade') ?? [];
      expect(allBarricades.length).toBe(barricadeCount * 2);
      const frame2Barricades = allBarricades.slice(barricadeCount);
      let hoveredBarricades = 0;
      for (const call of frame2Barricades) {
        const b = call[1] as Barricade;
        const opts = call[3] as { selected?: boolean; hovered?: boolean };
        if (b.id === hoverBarricade.id) {
          expect(opts.hovered).toBe(true);
          expect(opts.selected).toBe(false);
          hoveredBarricades += 1;
        } else {
          expect(opts.hovered).toBeFalsy();
        }
      }
      expect(hoveredBarricades).toBe(1);

      /* ---- Prep frame 3: hover + select the same tower → selected wins, hovered not set ---- */
      renderFrame(
        t,
        prep,
        makeOverlay({
          hoverCell: { x: hoverTower.cell.x, y: hoverTower.cell.y },
          selected: { kind: 'tower', id: hoverTower.id },
        }),
        1.2,
        1 / 60,
      );
      const frame3Towers = (probe.calls.get('drawTower') ?? []).slice(towerCount * 2);
      const selectedCall = frame3Towers.find((c) => (c[1] as Tower).id === hoverTower.id);
      expect(selectedCall).toBeDefined();
      const selectedOpts = selectedCall![3] as { selected?: boolean; hovered?: boolean };
      expect(selectedOpts.selected).toBe(true);
      expect(selectedOpts.hovered).toBeFalsy();

      /* ---- Combat frame: enemies get actorScale; hovered opts are prep-only, selection still applies ---- */
      const enemyCallsBefore = probe.calls.get('drawEnemy')?.length ?? 0;
      renderFrame(
        t,
        combat,
        makeOverlay({
          hoverCell: { x: hoverTower.cell.x, y: hoverTower.cell.y },
          selected: { kind: 'tower', id: hoverTower.id },
        }),
        1.3,
        1 / 60,
      );
      const enemyCalls = (probe.calls.get('drawEnemy') ?? []).slice(enemyCallsBefore);
      expect(enemyCalls.length).toBe(combat.enemies.length);
      for (const call of enemyCalls) {
        const cmd = call[0] as { actorScale?: number; tilePx: number; reducedMotion: boolean };
        expect(cmd.actorScale).toBeCloseTo(ACTOR_SCALE, 9);
        expect(cmd.tilePx).toBeCloseTo(tilePx * 1.46, 5);
        expect(cmd.reducedMotion).toBe(false);
      }
      const combatTowerCalls = (probe.calls.get('drawTower') ?? []).slice(towerCount * 3);
      expect(combatTowerCalls.length).toBe(combat.towers.length);
      const combatSel = combatTowerCalls.find((c) => (c[1] as Tower).id === hoverTower.id);
      expect(combatSel).toBeDefined();
      const combatSelOpts = combatSel![3] as { selected?: boolean; hovered?: boolean };
      expect(combatSelOpts.selected).toBe(true);
      expect(combatSelOpts.hovered).toBeFalsy();
      for (const call of combatTowerCalls) {
        expect((call[3] as { hovered?: boolean }).hovered).toBeFalsy();
      }

      expect(t.main.balanced).toBe(true);
      expect(t.main.violations).toEqual([]);
      expect(t.main.nonFinite).toEqual([]);
    } finally {
      probe.restore();
    }
    expectOffscreenBalanced();
  });

  it('pulses the FX target ring once per prioritized combat target change (never in prep or attract)', () => {
    const t = makeRenderer({ width: 1280, height: 720, dpr: 1 });
    const r = t.renderer as unknown as Record<string, any>;
    const state = makeThoroughCombatState();
    const pulse = spyCall(r.fx, 'pulseTarget', 'pulseTarget', []);
    try {
      // Prep never pulses.
      renderFrame(t, makeThoroughPrepState(), makeOverlay(), 1 / 60, 1 / 60, { checkOffscreen: false });
      expect(pulse.calls.length).toBe(0);

      // Combat frame 1: priority target is the phase-3 colossus (id 7) → one pulse.
      const boss3 = state.enemies.find((e) => e.id === 7) as Enemy;
      const boss2 = state.enemies.find((e) => e.id === 6) as Enemy;
      renderFrame(t, state, makeOverlay(), 0.2, 1 / 60);
      expect(pulse.calls.length).toBe(1);
      expect(pulse.calls[0][0]).toBeCloseTo(boss3.x, 9);
      expect(pulse.calls[0][1]).toBeCloseTo(boss3.y, 9);
      expect(pulse.calls[0][2]).toBeCloseTo(boss3.radius * 1.7 + 0.25, 9);

      // Same target → no repeat pulse.
      renderFrame(t, state, makeOverlay(), 0.25, 1 / 60, { checkOffscreen: false });
      expect(pulse.calls.length).toBe(1);

      // Kill phase-3 boss → lock switches to phase-2 colossus (id 6) → new pulse.
      boss3.hp = 0;
      renderFrame(t, state, makeOverlay(), 0.3, 1 / 60, { checkOffscreen: false });
      expect(pulse.calls.length).toBe(2);
      expect(pulse.calls[1][0]).toBeCloseTo(boss2.x, 9);
      expect(pulse.calls[1][1]).toBeCloseTo(boss2.y, 9);

      // Kill second boss → lock switches to nearest non-boss → new pulse.
      boss2.hp = 0;
      renderFrame(t, state, makeOverlay(), 0.35, 1 / 60, { checkOffscreen: false });
      expect(pulse.calls.length).toBe(3);
      const next = selectPriorityTarget(state.enemies) as Enemy;
      expect(next.type).not.toBe('colossus');
      expect(pulse.calls[2][0]).toBeCloseTo(next.x, 9);
      expect(pulse.calls[2][1]).toBeCloseTo(next.y, 9);

      // Clearing all enemies drops the lock quietly; a fresh enemy pulses again.
      const saved = state.enemies.slice();
      state.enemies = [];
      renderFrame(t, state, makeOverlay(), 0.4, 1 / 60, { checkOffscreen: false });
      expect(pulse.calls.length).toBe(3);
      state.enemies = saved;
      renderFrame(t, state, makeOverlay(), 0.45, 1 / 60, { checkOffscreen: false });
      expect(pulse.calls.length).toBe(4);

      // Attract mode never pulses even with living enemies in the real state.
      const beforeAttract = pulse.calls.length;
      renderFrame(t, state, makeOverlay({ attractMode: true }), 0.5, 1 / 60, { checkOffscreen: false });
      expect(pulse.calls.length).toBe(beforeAttract);
      expect(t.main.balanced).toBe(true);
      expect(t.main.violations).toEqual([]);
    } finally {
      pulse.restore();
    }
    expectOffscreenBalanced();
  });
});
