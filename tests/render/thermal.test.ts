import { describe, expect, it } from 'vitest';
import type { GameState, RenderEffects } from '../../src/game/types';
import {
  BLOOM_MAX_STRENGTH,
  BLOOM_SPREAD_ALPHA,
  BLOOM_TIGHT_ALPHA,
  CAMERA_SAFE_PADDING,
  ThermalPost,
  bloomDownsample,
  bloomPassAlphas,
  bloomSpreadPx,
  createCameraLayout,
  formatCameraClock,
  glowTransform,
  grainFrameOffset,
  sceneHeat,
  thermalTemperature,
  type CameraMarker,
} from '../../src/render/thermal';
import { HUD_BOTTOM_PX, HUD_TOP_PX } from '../../src/render/projection';

/* ------------------------------------------------------------------ */
/* Minimal recording 2D context (pure Node, no DOM)                    */
/* ------------------------------------------------------------------ */

interface TextRecord {
  text: string;
  x: number;
  y: number;
  align: string;
}

class FakeGradient {
  stops: Array<{ offset: number; color: string }> = [];
  addColorStop(offset: number, color: string): void {
    this.stops.push({ offset, color });
  }
}

class FakePattern {
  constructor(
    public readonly source: unknown,
    public readonly repeat: string | null,
  ) {}
}

interface FakeCtxState {
  fillStyle: unknown;
  strokeStyle: unknown;
  lineWidth: number;
  lineJoin: string;
  lineCap: string;
  font: string;
  textAlign: string;
  textBaseline: string;
  globalAlpha: number;
  globalCompositeOperation: string;
  imageSmoothingEnabled: boolean;
  imageSmoothingQuality: string;
}

interface FakeDrawImageOp {
  source: unknown;
  composite: string;
  alpha: number;
  args: number[];
}

class FakeThermalCtx {
  /** Set for offscreen surfaces owned by the fake canvas. */
  readonly owner: FakeSurfaceCanvas | null;

  fillStyle: unknown = '';
  strokeStyle: unknown = '';
  lineWidth = 1;
  lineJoin = 'miter';
  lineCap = 'butt';
  font = '';
  textAlign = 'start';
  textBaseline = 'alphabetic';
  globalAlpha = 1;
  globalCompositeOperation = 'source-over';
  imageSmoothingEnabled = true;
  imageSmoothingQuality = 'low';

  saveCount = 0;
  restoreCount = 0;
  drawImageCalls = 0;
  drawImageOps: FakeDrawImageOp[] = [];
  createPatternCalls = 0;
  gradientCalls = 0;
  patternFills = 0;
  clearRects: number[][] = [];
  transforms: number[][] = [];
  calls: string[] = [];
  texts: TextRecord[] = [];
  fillAlphas: number[] = [];
  nonFinite = 0;

  private stack: FakeCtxState[] = [];

  constructor(owner: FakeSurfaceCanvas | null = null) {
    this.owner = owner;
  }

  /** Throw on the Nth drawImage call (1-based) to exercise rollback paths. */
  failDrawImageAt: number | null = null;

  /** filter / shadowBlur are forbidden by contract — fail loudly if touched. */
  get filter(): string {
    throw new Error('ctx.filter must not be used');
  }
  set filter(_v: string) {
    throw new Error('ctx.filter must not be used');
  }
  get shadowBlur(): number {
    throw new Error('ctx.shadowBlur must not be used');
  }
  set shadowBlur(_v: number) {
    throw new Error('ctx.shadowBlur must not be used');
  }
  get shadowColor(): string {
    throw new Error('ctx.shadowColor must not be used');
  }
  set shadowColor(_v: string) {
    throw new Error('ctx.shadowColor must not be used');
  }

  private check(...nums: number[]): void {
    for (const n of nums) if (!Number.isFinite(n)) this.nonFinite += 1;
  }

  save(): void {
    this.saveCount += 1;
    this.stack.push({
      fillStyle: this.fillStyle,
      strokeStyle: this.strokeStyle,
      lineWidth: this.lineWidth,
      lineJoin: this.lineJoin,
      lineCap: this.lineCap,
      font: this.font,
      textAlign: this.textAlign,
      textBaseline: this.textBaseline,
      globalAlpha: this.globalAlpha,
      globalCompositeOperation: this.globalCompositeOperation,
      imageSmoothingEnabled: this.imageSmoothingEnabled,
      imageSmoothingQuality: this.imageSmoothingQuality,
    });
    this.calls.push('save');
  }
  restore(): void {
    this.restoreCount += 1;
    const s = this.stack.pop();
    if (s) {
      this.fillStyle = s.fillStyle;
      this.strokeStyle = s.strokeStyle;
      this.lineWidth = s.lineWidth;
      this.lineJoin = s.lineJoin;
      this.lineCap = s.lineCap;
      this.font = s.font;
      this.textAlign = s.textAlign;
      this.textBaseline = s.textBaseline;
      this.globalAlpha = s.globalAlpha;
      this.globalCompositeOperation = s.globalCompositeOperation;
      this.imageSmoothingEnabled = s.imageSmoothingEnabled;
      this.imageSmoothingQuality = s.imageSmoothingQuality;
    }
    this.calls.push('restore');
  }
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void {
    this.check(a, b, c, d, e, f);
    this.transforms.push([a, b, c, d, e, f]);
    this.calls.push('setTransform');
  }
  translate(x: number, y: number): void {
    this.check(x, y);
    this.calls.push('translate');
  }
  clearRect(x: number, y: number, w: number, h: number): void {
    this.check(x, y, w, h);
    this.clearRects.push([x, y, w, h]);
    this.calls.push('clearRect');
  }
  fillRect(x: number, y: number, w: number, h: number): void {
    this.check(x, y, w, h);
    if (typeof this.fillStyle === 'object' && this.fillStyle !== null) this.patternFills += 1;
    this.calls.push('fillRect');
  }
  drawImage(...args: unknown[]): void {
    for (const a of args) if (typeof a === 'number') this.check(a);
    this.drawImageCalls += 1;
    if (this.failDrawImageAt !== null && this.drawImageCalls === this.failDrawImageAt) {
      this.calls.push('drawImage:throw');
      throw new Error('simulated drawImage failure');
    }
    const nums = args.filter((a): a is number => typeof a === 'number');
    this.drawImageOps.push({
      source: args[0],
      composite: this.globalCompositeOperation,
      alpha: this.globalAlpha,
      args: nums,
    });
    this.calls.push('drawImage');
  }
  beginPath(): void {
    this.calls.push('beginPath');
  }
  closePath(): void {
    this.calls.push('closePath');
  }
  moveTo(x: number, y: number): void {
    this.check(x, y);
    this.calls.push('moveTo');
  }
  lineTo(x: number, y: number): void {
    this.check(x, y);
    this.calls.push('lineTo');
  }
  arc(x: number, y: number, r: number, s: number, e: number): void {
    this.check(x, y, r, s, e);
    this.calls.push('arc');
  }
  fill(): void {
    this.check(this.globalAlpha);
    this.fillAlphas.push(this.globalAlpha);
    this.calls.push('fill');
  }
  stroke(): void {
    this.calls.push('stroke');
  }
  fillText(text: string, x: number, y: number): void {
    this.check(x, y);
    this.texts.push({ text, x, y, align: this.textAlign });
    this.calls.push('fillText');
  }
  createPattern(source: unknown, repeat: string | null): FakePattern {
    this.createPatternCalls += 1;
    this.calls.push('createPattern');
    return new FakePattern(source, repeat);
  }
  createRadialGradient(): FakeGradient {
    this.gradientCalls += 1;
    return new FakeGradient();
  }
  createLinearGradient(): FakeGradient {
    this.gradientCalls += 1;
    return new FakeGradient();
  }

  asCtx(): CanvasRenderingContext2D {
    return this as unknown as CanvasRenderingContext2D;
  }
}

/** Fake offscreen <canvas> used by the scoped fake-document tests. */
class FakeSurfaceCanvas {
  width = 0;
  height = 0;
  readonly ctx: FakeThermalCtx;

  constructor() {
    this.ctx = new FakeThermalCtx(this);
  }

  getContext(kind: string): FakeThermalCtx | null {
    return kind === '2d' ? this.ctx : null;
  }
}

interface FakeDocRecord {
  canvases: FakeSurfaceCanvas[];
}

/** Install a minimal `document.createElement('canvas')` for one test. */
function withFakeDocument<T>(fn: (doc: FakeDocRecord) => T): T {
  const doc: FakeDocRecord = { canvases: [] };
  const fakeDocument = {
    createElement(tag: string): FakeSurfaceCanvas {
      if (tag !== 'canvas') throw new Error(`unexpected element: ${tag}`);
      const canvas = new FakeSurfaceCanvas();
      doc.canvases.push(canvas);
      return canvas;
    },
  };
  const g = globalThis as unknown as { document?: unknown };
  const had = Object.prototype.hasOwnProperty.call(globalThis, 'document');
  const prev = g.document;
  Object.defineProperty(globalThis, 'document', {
    value: fakeDocument,
    configurable: true,
    writable: true,
  });
  try {
    return fn(doc);
  } finally {
    if (had) {
      Object.defineProperty(globalThis, 'document', {
        value: prev,
        configurable: true,
        writable: true,
      });
    } else {
      delete g.document;
    }
  }
}

function makeState(patch: Partial<Record<string, unknown>> = {}): GameState {
  return {
    phase: 'prep',
    wave: 1,
    base: { hp: 100, maxHp: 100, levels: { fortify: 0, armory: 0, survivors: 0 } },
    enemies: [],
    projectiles: [],
    heatZones: [],
    ...patch,
  } as unknown as GameState;
}

const EFFECTS: RenderEffects = { grain: true, shake: true, reducedMotion: false };
const EXPECTED_MARKER_IDS = [
  'bracketTL',
  'bracketTR',
  'bracketBL',
  'bracketBR',
  'rec',
  'clock',
  'cam',
  'scale',
];

function marker(layout: ReturnType<typeof createCameraLayout>, id: string): CameraMarker {
  const m = layout.markers.find((k) => k.id === id);
  if (!m) throw new Error(`missing marker ${id}`);
  return m;
}

/* ------------------------------------------------------------------ */
/* Pure helpers                                                        */
/* ------------------------------------------------------------------ */

describe('formatCameraClock', () => {
  it('formats seconds as zero-padded HH:MM:SS', () => {
    expect(formatCameraClock(0)).toBe('00:00:00');
    expect(formatCameraClock(1)).toBe('00:00:01');
    expect(formatCameraClock(59.9)).toBe('00:00:59');
    expect(formatCameraClock(60)).toBe('00:01:00');
    expect(formatCameraClock(61.999)).toBe('00:01:01');
    expect(formatCameraClock(3599)).toBe('00:59:59');
    expect(formatCameraClock(3600)).toBe('01:00:00');
    expect(formatCameraClock(3661.7)).toBe('01:01:01');
    expect(formatCameraClock(86399)).toBe('23:59:59');
    expect(formatCameraClock(90061)).toBe('25:01:01');
    expect(formatCameraClock(360000)).toBe('100:00:00');
  });

  it('clamps negative and non-finite input to 00:00:00', () => {
    expect(formatCameraClock(-1)).toBe('00:00:00');
    expect(formatCameraClock(-0.001)).toBe('00:00:00');
    expect(formatCameraClock(Number.NaN)).toBe('00:00:00');
    expect(formatCameraClock(Number.POSITIVE_INFINITY)).toBe('00:00:00');
    expect(formatCameraClock(Number.NEGATIVE_INFINITY)).toBe('00:00:00');
  });

  it('always matches HH:MM:SS structure', () => {
    for (const t of [0, 5, 65, 599, 12345, 99999]) {
      expect(formatCameraClock(t)).toMatch(/^\d{2,}:\d{2}:\d{2}$/);
    }
  });
});

describe('thermalTemperature', () => {
  it('maps 0..1 to 18..42 °C monotonically', () => {
    expect(thermalTemperature(0)).toBe(18);
    expect(thermalTemperature(1)).toBe(42);
    expect(thermalTemperature(0.5)).toBe(30);
    let prev = thermalTemperature(0);
    for (let i = 1; i <= 200; i += 1) {
      const v = thermalTemperature(i / 200);
      expect(v).toBeGreaterThanOrEqual(prev);
      expect(v).toBeGreaterThanOrEqual(18);
      expect(v).toBeLessThanOrEqual(42);
      prev = v;
    }
    expect(thermalTemperature(1)).toBeGreaterThan(thermalTemperature(0));
  });

  it('clamps out-of-range and non-finite heat values', () => {
    expect(thermalTemperature(-3)).toBe(18);
    expect(thermalTemperature(0)).toBe(18);
    expect(thermalTemperature(2)).toBe(42);
    expect(thermalTemperature(Number.NaN)).toBe(18);
    expect(thermalTemperature(Number.POSITIVE_INFINITY)).toBe(18);
  });

  it('is deterministic', () => {
    expect(thermalTemperature(0.37)).toBe(thermalTemperature(0.37));
    expect(thermalTemperature(0.37)).toBeCloseTo(26.9, 5);
  });
});

describe('sceneHeat', () => {
  it('returns a deterministic 0..1 value without state', () => {
    const h = sceneHeat();
    expect(h).toBeGreaterThanOrEqual(0);
    expect(h).toBeLessThanOrEqual(1);
    expect(sceneHeat(undefined)).toBe(h);
  });

  it('rises with enemies, heat zones, projectiles and combat phase', () => {
    const calm = sceneHeat(makeState());
    const enemies = sceneHeat(makeState({ enemies: new Array(10).fill({}) }));
    const zones = sceneHeat(makeState({ heatZones: new Array(2).fill({}) }));
    const shots = sceneHeat(makeState({ projectiles: new Array(2).fill({}) }));
    const combat = sceneHeat(makeState({ phase: 'combat' }));
    expect(enemies).toBeGreaterThan(calm);
    expect(zones).toBeGreaterThan(calm);
    expect(shots).toBeGreaterThan(calm);
    expect(combat).toBeGreaterThan(calm);
  });

  it('rises as base hp falls and clamps at 1 for extreme states', () => {
    const full = sceneHeat(makeState({ base: { hp: 100, maxHp: 100, levels: {} } }));
    const hurt = sceneHeat(makeState({ base: { hp: 40, maxHp: 100, levels: {} } }));
    const nearlyDead = sceneHeat(makeState({ base: { hp: 0, maxHp: 100, levels: {} } }));
    expect(hurt).toBeGreaterThan(full);
    expect(nearlyDead).toBeGreaterThan(hurt);

    const extreme = sceneHeat(
      makeState({
        phase: 'combat',
        enemies: new Array(500).fill({}),
        heatZones: new Array(100).fill({}),
        projectiles: new Array(100).fill({}),
        base: { hp: 0, maxHp: 100, levels: {} },
      }),
    );
    expect(extreme).toBeLessThanOrEqual(1);
    expect(extreme).toBe(1);
  });

  it('is robust to partial / malformed state objects', () => {
    const h = sceneHeat({} as unknown as GameState);
    expect(h).toBeGreaterThanOrEqual(0);
    expect(h).toBeLessThanOrEqual(1);
    expect(Number.isFinite(h)).toBe(true);
  });
});

describe('createCameraLayout', () => {
  const sizes: ReadonlyArray<[number, number]> = [
    [1280, 720],
    [1920, 1080],
    [1366, 768],
    [1024, 640],
  ];

  it('builds a safe rect with HUD margins (top 64, bottom 106) plus 8px padding', () => {
    for (const [w, h] of sizes) {
      const layout = createCameraLayout(w, h);
      expect(CAMERA_SAFE_PADDING).toBe(8);
      expect(layout.safe).toEqual({
        left: 8,
        top: HUD_TOP_PX + 8,
        right: w - 8,
        bottom: h - HUD_BOTTOM_PX - 8,
        width: w - 16,
        height: h - HUD_TOP_PX - HUD_BOTTOM_PX - 16,
      });
      expect(layout.safe.top).toBe(72);
      expect(layout.safe.bottom).toBe(h - 114);
    }
  });

  it('places all 8 camera markers inside the safe area', () => {
    for (const [w, h] of sizes) {
      const layout = createCameraLayout(w, h);
      const { safe } = layout;
      expect(layout.markers.map((m) => m.id).sort()).toEqual([...EXPECTED_MARKER_IDS].sort());
      for (const m of layout.markers) {
        expect(Number.isFinite(m.x)).toBe(true);
        expect(Number.isFinite(m.y)).toBe(true);
        expect(m.x).toBeGreaterThanOrEqual(safe.left);
        expect(m.x).toBeLessThanOrEqual(safe.right);
        expect(m.y).toBeGreaterThanOrEqual(safe.top);
        expect(m.y).toBeLessThanOrEqual(safe.bottom);
        expect(m.align === 'left' || m.align === 'right').toBe(true);
        // Never clashes with DOM HUD bars.
        expect(m.y).toBeGreaterThanOrEqual(HUD_TOP_PX + 8);
        expect(m.y).toBeLessThanOrEqual(h - HUD_BOTTOM_PX - 8);
        expect(m.x).toBeGreaterThanOrEqual(8 - 1e-9);
        expect(m.x).toBeLessThanOrEqual(w - 8 + 1e-9);
      }
    }
  });

  it('pins anchors at expected positions at 1280×720', () => {
    const layout = createCameraLayout(1280, 720);
    expect(layout.safe).toEqual({ left: 8, top: 72, right: 1272, bottom: 606, width: 1264, height: 534 });
    expect(marker(layout, 'bracketTL')).toMatchObject({ x: 8, y: 72 });
    expect(marker(layout, 'bracketTR')).toMatchObject({ x: 1272, y: 72 });
    expect(marker(layout, 'bracketBL')).toMatchObject({ x: 8, y: 606 });
    expect(marker(layout, 'bracketBR')).toMatchObject({ x: 1272, y: 606 });
    expect(marker(layout, 'rec')).toMatchObject({ x: 24, y: 86, align: 'left' });
    expect(marker(layout, 'clock')).toMatchObject({ x: 24, y: 102, align: 'left' });
    expect(marker(layout, 'cam')).toMatchObject({ x: 1256, y: 86, align: 'right' });
    expect(marker(layout, 'scale')).toMatchObject({ x: 1256, y: 522, align: 'right' });
  });

  it('keeps left-side and right-side markers separated at 1920×1080', () => {
    const layout = createCameraLayout(1920, 1080);
    const rec = marker(layout, 'rec');
    const cam = marker(layout, 'cam');
    const clock = marker(layout, 'clock');
    const scale = marker(layout, 'scale');
    expect(rec.x).toBeLessThan(cam.x);
    expect(clock.x).toBeLessThan(scale.x);
    expect(rec.y).toBeLessThan(clock.y);
    expect(scale.y).toBeGreaterThan(rec.y);
    expect(scale.x).toBe(1920 - 8 - 16);
    expect(scale.y).toBe(1080 - 114 - 84);
  });

  it('is deterministic and safe for degenerate / invalid sizes', () => {
    expect(createCameraLayout(1280, 720)).toEqual(createCameraLayout(1280, 720));
    for (const [w, h] of [
      [0, 0],
      [-10, 50],
      [Number.NaN, Number.NaN],
      [100, 100],
      [40, 10],
    ] as const) {
      const layout = createCameraLayout(w, h);
      expect(Number.isFinite(layout.safe.left)).toBe(true);
      expect(Number.isFinite(layout.safe.top)).toBe(true);
      expect(layout.safe.width).toBeGreaterThanOrEqual(0);
      expect(layout.safe.height).toBeGreaterThanOrEqual(0);
      for (const m of layout.markers) {
        expect(Number.isFinite(m.x)).toBe(true);
        expect(Number.isFinite(m.y)).toBe(true);
        expect(m.x).toBeGreaterThanOrEqual(layout.safe.left);
        expect(m.x).toBeLessThanOrEqual(layout.safe.right);
        expect(m.y).toBeGreaterThanOrEqual(layout.safe.top);
        expect(m.y).toBeLessThanOrEqual(layout.safe.bottom);
      }
    }
  });
});

describe('grainFrameOffset', () => {
  it('is deterministic for the same frame', () => {
    for (const f of [0, 1, 7, 42, 999, -3]) {
      expect(grainFrameOffset(f)).toEqual(grainFrameOffset(f));
    }
  });

  it('returns integers in [0, 256)', () => {
    for (let f = -5; f < 500; f += 1) {
      const o = grainFrameOffset(f);
      expect(Number.isInteger(o.x)).toBe(true);
      expect(Number.isInteger(o.y)).toBe(true);
      expect(o.x).toBeGreaterThanOrEqual(0);
      expect(o.x).toBeLessThan(256);
      expect(o.y).toBeGreaterThanOrEqual(0);
      expect(o.y).toBeLessThan(256);
    }
  });

  it('varies across frames (no frozen grain) and handles non-finite frames', () => {
    const seen = new Set<string>();
    for (let f = 0; f < 30; f += 1) {
      const o = grainFrameOffset(f);
      seen.add(`${o.x},${o.y}`);
    }
    expect(seen.size).toBeGreaterThan(20);
    const a = grainFrameOffset(1);
    const b = grainFrameOffset(2);
    expect(a.x !== b.x || a.y !== b.y).toBe(true);
    const nan = grainFrameOffset(Number.NaN);
    expect(Number.isFinite(nan.x)).toBe(true);
    expect(Number.isFinite(nan.y)).toBe(true);
  });
});

describe('bloomDownsample', () => {
  it('defaults to factor 4 (~1/4 resolution)', () => {
    expect(bloomDownsample(1280, 720)).toEqual({ width: 320, height: 180 });
    expect(bloomDownsample(1920, 1080)).toEqual({ width: 480, height: 270 });
  });

  it('supports custom factors and never exceeds ceil(view / factor)', () => {
    expect(bloomDownsample(1280, 720, 2)).toEqual({ width: 640, height: 360 });
    expect(bloomDownsample(1280, 720, 8)).toEqual({ width: 160, height: 90 });
    expect(bloomDownsample(1366, 768)).toEqual({ width: 342, height: 192 });
    const d = bloomDownsample(1366, 768);
    expect(d.width * 4).toBeGreaterThanOrEqual(1366);
    expect(d.height * 4).toBeGreaterThanOrEqual(768);
    expect(d.width).toBeLessThanOrEqual(Math.ceil(1366 / 4));
    expect(d.height).toBeLessThanOrEqual(Math.ceil(768 / 4));
  });

  it('falls back to factor 4 for invalid factors and clamps to at least 1px', () => {
    for (const bad of [0, -2, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(bloomDownsample(1280, 720, bad)).toEqual({ width: 320, height: 180 });
    }
    expect(bloomDownsample(2, 2)).toEqual({ width: 1, height: 1 });
    expect(bloomDownsample(0, -5)).toEqual({ width: 1, height: 1 });
    expect(bloomDownsample(Number.NaN, 720)).toEqual({ width: 1, height: 180 });
  });

  it('glowTransform maps CSS px (0,0)..(viewW,viewH) onto the whole low-res buffer', () => {
    const s1 = glowTransform(1280, 720, 320, 180);
    expect(s1).toEqual({ scaleX: 0.25, scaleY: 0.25 });
    expect(1280 * s1.scaleX).toBe(320);
    expect(720 * s1.scaleY).toBe(180);

    const d = bloomDownsample(1366, 768);
    const s2 = glowTransform(1366, 768, d.width, d.height);
    expect(1366 * s2.scaleX).toBeCloseTo(d.width, 12);
    expect(768 * s2.scaleY).toBeCloseTo(d.height, 12);

    const bad = glowTransform(0, Number.NaN, 0, 0);
    expect(Number.isFinite(bad.scaleX)).toBe(true);
    expect(Number.isFinite(bad.scaleY)).toBe(true);
  });
});

describe('bloomPassAlphas & bloomSpreadPx', () => {
  it('uses screen blending for both passes with bounded alphas at strength 1', () => {
    const plan = bloomPassAlphas(1);
    expect(plan.composite).toBe('screen');
    expect(plan.tight).toBeCloseTo(BLOOM_TIGHT_ALPHA, 12);
    expect(plan.spread).toBeCloseTo(BLOOM_SPREAD_ALPHA, 12);
    expect(plan.tight).toBeCloseTo(0.72, 12);
    expect(plan.spread).toBeCloseTo(0.36, 12);
    expect(plan.total).toBeCloseTo(1.08, 12);
    expect(plan.tight).toBeGreaterThan(0);
    expect(plan.spread).toBeGreaterThan(0);
    expect(plan.tight).toBeLessThanOrEqual(1);
    expect(plan.spread).toBeLessThanOrEqual(1);
    expect(plan.tight).toBeGreaterThan(plan.spread);
  });

  it('is monotonic non-decreasing in strength and bounded in [0, 1]', () => {
    let prev = bloomPassAlphas(0);
    expect(prev.total).toBe(0);
    for (let i = 1; i <= 200; i += 1) {
      const plan = bloomPassAlphas(i / 200);
      expect(plan.composite).toBe('screen');
      expect(plan.tight).toBeGreaterThanOrEqual(0);
      expect(plan.tight).toBeLessThanOrEqual(1);
      expect(plan.spread).toBeGreaterThanOrEqual(0);
      expect(plan.spread).toBeLessThanOrEqual(1);
      expect(plan.total).toBeCloseTo(plan.tight + plan.spread, 12);
      expect(plan.total).toBeGreaterThanOrEqual(prev.total);
      expect(plan.tight).toBeGreaterThanOrEqual(prev.tight);
      expect(plan.spread).toBeGreaterThanOrEqual(prev.spread);
      prev = plan;
    }
    expect(prev.total).toBeGreaterThan(bloomPassAlphas(0).total);
  });

  it('matches the renderer strength 0.62 and scales linearly below the clamp', () => {
    const plan = bloomPassAlphas(0.62);
    expect(plan.tight).toBeCloseTo(0.72 * 0.62, 12);
    expect(plan.spread).toBeCloseTo(0.36 * 0.62, 12);
    expect(plan.tight).toBeCloseTo(0.4464, 12);
    expect(plan.spread).toBeCloseTo(0.2232, 12);
    expect(plan.total).toBeCloseTo(0.6696, 12);

    // Screen is nonlinear: on an already-bright destination (0.8) each pass
    // adds only alpha*src*(1-dest), unlike additive 'lighter' which adds alpha.
    const screenPass = (dest: number, alpha: number, src = 1): number =>
      (1 - alpha) * dest + alpha * (dest + src - dest * src);
    const d1 = screenPass(0.8, plan.tight);
    const d2 = screenPass(d1, plan.spread);
    const screenDelta = d2 - 0.8;
    const oldLighterDelta = (0.62 + 0.34) * 0.62; // old 2-pass additive total at 0.62
    expect(screenDelta).toBeLessThan(oldLighterDelta * 0.75);
    expect(screenDelta).toBeLessThan(0.15);
    // On dark ground the halo is still clearly visible.
    const dark1 = screenPass(0.04, plan.tight);
    const dark2 = screenPass(dark1, plan.spread);
    expect(dark2 - 0.04).toBeGreaterThan(0.4);
  });

  it('clamps huge strength and disables bloom at 0 or below', () => {
    for (const huge of [1.0001, 5, 1e9, Number.POSITIVE_INFINITY]) {
      const plan = bloomPassAlphas(huge);
      expect(plan.tight).toBeCloseTo(0.72, 12);
      expect(plan.spread).toBeCloseTo(0.36, 12);
      expect(plan.tight).toBeLessThanOrEqual(1);
      expect(plan.spread).toBeLessThanOrEqual(1);
      expect(BLOOM_MAX_STRENGTH).toBe(1);
    }
    for (const off of [0, -0.5, -100, Number.NEGATIVE_INFINITY]) {
      const plan = bloomPassAlphas(off);
      expect(plan.tight).toBe(0);
      expect(plan.spread).toBe(0);
      expect(plan.total).toBe(0);
    }
    // NaN falls back to the default strength 1.
    expect(bloomPassAlphas(Number.NaN).tight).toBeCloseTo(0.72, 12);
    expect(bloomPassAlphas(Number.NaN).spread).toBeCloseTo(0.36, 12);
  });

  it('spread px is bounded 4..16 and tolerant of invalid widths', () => {
    expect(bloomSpreadPx(1280)).toBeCloseTo(9.6, 12);
    expect(bloomSpreadPx(1920)).toBeCloseTo(14.4, 12);
    expect(bloomSpreadPx(1920)).toBeLessThanOrEqual(16);
    expect(bloomSpreadPx(4000)).toBe(16);
    expect(bloomSpreadPx(100)).toBe(4);
    expect(bloomSpreadPx(0)).toBe(4);
    expect(bloomSpreadPx(Number.NaN)).toBe(4);
    for (const w of [320, 800, 1280, 1920, 3840]) {
      expect(bloomSpreadPx(w)).toBeGreaterThanOrEqual(4);
      expect(bloomSpreadPx(w)).toBeLessThanOrEqual(16);
    }
  });
});

/* ------------------------------------------------------------------ */
/* ThermalPost — non-DOM safety (pure Node: document undefined)         */
/* ------------------------------------------------------------------ */

describe('ThermalPost without DOM', () => {
  it('runs in a non-DOM environment', () => {
    expect(typeof document).toBe('undefined');
  });

  it('beginGlow / reset / dispose are safe no-ops before resize', () => {
    const post = new ThermalPost();
    expect(post.beginGlow()).toBeNull();
    expect(() => post.reset()).not.toThrow();
    expect(() => post.dispose()).not.toThrow();
    expect(() => post.dispose()).not.toThrow();
  });

  it('compositeGlow is a no-op when glow buffer is unavailable', () => {
    const post = new ThermalPost();
    const fake = new FakeThermalCtx();
    expect(() => post.compositeGlow(fake.asCtx())).not.toThrow();
    expect(() => post.compositeGlow(fake.asCtx(), 1.5)).not.toThrow();
    expect(() => post.compositeGlow(null as unknown as CanvasRenderingContext2D)).not.toThrow();

    post.resize(1280, 720, 2);
    expect(post.beginGlow()).toBeNull();
    expect(() => post.compositeGlow(fake.asCtx())).not.toThrow();
    expect(fake.drawImageCalls).toBe(0);
    expect(fake.createPatternCalls).toBe(0);
    expect(fake.gradientCalls).toBe(0);
  });

  it('resize never throws without DOM and tolerates bad arguments', () => {
    const post = new ThermalPost();
    expect(() => post.resize(1280, 720, 2)).not.toThrow();
    expect(() => post.resize(0, -1, 99)).not.toThrow();
    expect(() => post.resize(Number.NaN, 720, 0)).not.toThrow();
    expect(post.beginGlow()).toBeNull();
    post.dispose();
  });

  it('applyPost never throws with an empty / missing context', () => {
    const post = new ThermalPost();
    expect(() => post.applyPost({} as CanvasRenderingContext2D, 1280, 720, 1, EFFECTS)).not.toThrow();
    expect(() =>
      post.applyPost(null as unknown as CanvasRenderingContext2D, 1280, 720, 1, EFFECTS),
    ).not.toThrow();
    // Never resized / zero viewport: must not throw either.
    expect(() => post.applyPost(new FakeThermalCtx().asCtx(), 0, 0, 1, EFFECTS)).not.toThrow();
  });

  it('applyPost draws camera HUD inside the safe area without DOM buffers', () => {
    const post = new ThermalPost();
    const fake = new FakeThermalCtx();
    expect(() =>
      post.applyPost(fake.asCtx(), 1280, 720, 65.2, EFFECTS, makeState()),
    ).not.toThrow();

    expect(fake.saveCount).toBeGreaterThan(0);
    expect(fake.saveCount).toBe(fake.restoreCount);
    expect(fake.nonFinite).toBe(0);
    // No offscreen assets without DOM → no drawImage/patterns/gradients.
    expect(fake.drawImageCalls).toBe(0);
    expect(fake.createPatternCalls).toBe(0);
    expect(fake.gradientCalls).toBe(0);

    const layout = createCameraLayout(1280, 720);
    const texts = fake.texts.map((t) => t.text);
    expect(texts).toContain('REC');
    expect(texts).toContain('CAM-02');
    expect(texts).toContain('00:01:05');
    expect(texts).toContain('42°C');
    expect(texts).toContain('18°C');
    expect(texts).toContain('TEMP');
    expect(texts.some((t) => /^\d+\.\d°C$/.test(t))).toBe(true);

    // Every HUD text anchor stays inside the safe playfield.
    for (const t of fake.texts) {
      expect(t.x).toBeGreaterThanOrEqual(layout.safe.left);
      expect(t.x).toBeLessThanOrEqual(layout.safe.right);
      expect(t.y).toBeGreaterThanOrEqual(layout.safe.top);
      expect(t.y).toBeLessThanOrEqual(layout.safe.bottom);
      expect(t.align === 'left' || t.align === 'right' || t.align === 'start' || t.align === 'end').toBe(true);
      expect(t.y).toBeGreaterThanOrEqual(HUD_TOP_PX);
      expect(t.y).toBeLessThanOrEqual(720 - HUD_BOTTOM_PX);
    }
    for (const a of fake.fillAlphas) {
      expect(a).toBeGreaterThanOrEqual(0);
      expect(a).toBeLessThanOrEqual(1);
    }
  });

  it('keeps HUD text inside the safe area at 1920×1080 too (after resize)', () => {
    const post = new ThermalPost();
    post.resize(1280, 720, 2);
    const fake = new FakeThermalCtx();
    post.applyPost(fake.asCtx(), 1920, 1080, 3723.4, EFFECTS, makeState());
    const layout = createCameraLayout(1920, 1080);
    expect(fake.texts.map((t) => t.text)).toContain('01:02:03');
    for (const t of fake.texts) {
      expect(t.x).toBeGreaterThanOrEqual(layout.safe.left);
      expect(t.x).toBeLessThanOrEqual(layout.safe.right);
      expect(t.y).toBeGreaterThanOrEqual(layout.safe.top);
      expect(t.y).toBeLessThanOrEqual(layout.safe.bottom);
    }
    expect(fake.saveCount).toBe(fake.restoreCount);
    expect(fake.nonFinite).toBe(0);
    post.dispose();
  });

  it('shows a higher temperature readout for a hotter scene state', () => {
    const run = (state?: GameState): string => {
      const post = new ThermalPost();
      const fake = new FakeThermalCtx();
      post.applyPost(fake.asCtx(), 1280, 720, 12, EFFECTS, state);
      const readout = fake.texts.map((t) => t.text).filter((s) => /^\d+\.\d°C$/.test(s));
      expect(readout).toHaveLength(1);
      return readout[0];
    };
    const cold = run(makeState());
    const hotState = makeState({
      phase: 'combat',
      enemies: new Array(20).fill({}),
      heatZones: new Array(5).fill({}),
      base: { hp: 30, maxHp: 100, levels: {} },
    });
    const hot = run(hotState);
    expect(parseFloat(hot)).toBeGreaterThan(parseFloat(cold));
    expect(hot).toBe(`${thermalTemperature(sceneHeat(hotState)).toFixed(1)}°C`);
    expect(cold).toBe(`${thermalTemperature(sceneHeat(makeState())).toFixed(1)}°C`);
  });

  it('reducedMotion steadies the REC blink and lowers flicker', () => {
    const blinkAt = (t: number, reducedMotion: boolean): number => {
      const post = new ThermalPost();
      const fake = new FakeThermalCtx();
      post.applyPost(fake.asCtx(), 1280, 720, t, { ...EFFECTS, reducedMotion });
      expect(fake.fillAlphas.length).toBeGreaterThan(0);
      return fake.fillAlphas[0]; // REC dot fill
    };
    // t = 0.9s sits in the "off" part of the 1.25s blink cycle.
    const blinkOff = blinkAt(0.9, false);
    const blinkOn = blinkAt(0.0, false);
    const steady = blinkAt(0.9, true);
    expect(blinkOff).toBeLessThan(blinkOn);
    expect(steady).toBeCloseTo(0.92, 5);
    expect(steady).toBeGreaterThan(blinkOff);
    // Reduced-motion frame does not reference DOM-only APIs either.
    const post = new ThermalPost();
    const fake = new FakeThermalCtx();
    expect(() =>
      post.applyPost(fake.asCtx(), 1280, 720, 33.3, { grain: true, shake: false, reducedMotion: true }),
    ).not.toThrow();
    expect(fake.nonFinite).toBe(0);
    expect(fake.saveCount).toBe(fake.restoreCount);
  });

  it('still draws HUD when grain is disabled', () => {
    const post = new ThermalPost();
    const fake = new FakeThermalCtx();
    post.applyPost(fake.asCtx(), 1280, 720, 5, { grain: false, shake: false, reducedMotion: false });
    const texts = fake.texts.map((t) => t.text);
    expect(texts).toContain('REC');
    expect(texts).toContain('CAM-02');
    expect(texts).toContain('00:00:05');
    expect(fake.nonFinite).toBe(0);
    expect(fake.saveCount).toBe(fake.restoreCount);
  });
});

/* ------------------------------------------------------------------ */
/* ThermalPost with a scoped fake document (real offscreen buffers)    */
/* ------------------------------------------------------------------ */

describe('ThermalPost buffers (scoped fake DOM)', () => {
  it('resize creates a quarter-res glow buffer + device-res overlay; beginGlow maps exactly', () => {
    withFakeDocument((doc) => {
      const post = new ThermalPost();
      post.resize(1280, 720, 2);
      expect(doc.canvases).toHaveLength(2);
      const [glow, overlay] = doc.canvases;
      expect([glow.width, glow.height]).toEqual([320, 180]);
      expect([overlay.width, overlay.height]).toEqual([2560, 1440]);
      expect(overlay.ctx.gradientCalls).toBe(1); // cached vignette

      const g = post.beginGlow();
      expect(g).not.toBeNull();
      const gctx = g as unknown as FakeThermalCtx;
      expect(gctx).toBe(glow.ctx);
      expect(gctx.clearRects).toEqual([[0, 0, 320, 180]]);
      const tr = gctx.transforms[gctx.transforms.length - 1];
      expect(tr).toEqual([0.25, 0, 0, 0.25, 0, 0]);
      // CSS px (0,0)..(1280,720) maps onto the entire 320×180 buffer.
      expect(1280 * tr[0]).toBeCloseTo(320, 12);
      expect(720 * tr[3]).toBeCloseTo(180, 12);

      // Second call clears again without reallocating or rebuilding the overlay.
      expect(post.beginGlow()).toBe(g);
      expect(gctx.clearRects).toHaveLength(2);
      expect(doc.canvases).toHaveLength(2);
      expect(overlay.ctx.gradientCalls).toBe(1);
      post.dispose();
    });
  });

  it('clamps dpr to 2, caches repeated resize, and dispose releases buffers', () => {
    withFakeDocument((doc) => {
      const post = new ThermalPost();
      post.resize(1920, 1080, 3); // dpr clamped to 2
      const [glow, overlay] = doc.canvases;
      expect([glow.width, glow.height]).toEqual([480, 270]);
      expect([overlay.width, overlay.height]).toEqual([3840, 2160]);
      const g = post.beginGlow() as unknown as FakeThermalCtx;
      expect(g.transforms[g.transforms.length - 1]).toEqual([0.25, 0, 0, 0.25, 0, 0]);

      post.resize(1920, 1080, 2); // identical effective args → cached
      expect(doc.canvases).toHaveLength(2);
      expect(overlay.ctx.gradientCalls).toBe(1);

      post.dispose();
      expect(glow.width).toBe(0);
      expect(overlay.width).toBe(0);
      expect(post.beginGlow()).toBeNull();
    });
  });

  it('beginGlow mapping is exact for non-divisible viewports (1366×768)', () => {
    withFakeDocument((doc) => {
      const post = new ThermalPost();
      post.resize(1366, 768, 1);
      const glow = doc.canvases[0];
      expect([glow.width, glow.height]).toEqual([342, 192]);
      const g = post.beginGlow() as unknown as FakeThermalCtx;
      const tr = g.transforms[g.transforms.length - 1];
      expect(1366 * tr[0]).toBeCloseTo(342, 12);
      expect(768 * tr[3]).toBeCloseTo(192, 12);
      expect(tr[1]).toBe(0);
      expect(tr[2]).toBe(0);
      expect(tr[4]).toBe(0);
      expect(tr[5]).toBe(0);
      post.dispose();
    });
  });

  it('compositeGlow emits two screen passes with planned alphas and restores ctx state', () => {
    withFakeDocument(() => {
      const post = new ThermalPost();
      post.resize(1280, 720, 1);
      const main = new FakeThermalCtx();
      main.fillStyle = '#123456';
      main.globalAlpha = 0.7;
      main.globalCompositeOperation = 'multiply';
      post.compositeGlow(main.asCtx(), 1);

      expect(main.drawImageOps).toHaveLength(2);
      for (const op of main.drawImageOps) {
        expect(op.composite).toBe('screen');
        expect(op.alpha).toBeGreaterThan(0);
        expect(op.alpha).toBeLessThanOrEqual(1);
        expect(op.composite).not.toBe('lighter');
      }
      expect(main.drawImageOps[0].alpha).toBeCloseTo(0.72, 12);
      expect(main.drawImageOps[1].alpha).toBeCloseTo(0.36, 12);
      // Pass 1 tight at native mapping; pass 2 slightly spread.
      expect(main.drawImageOps[0].args).toEqual([0, 0, 320, 180, 0, 0, 1280, 720]);
      const spread = bloomSpreadPx(1280);
      expect(main.drawImageOps[1].args[4]).toBeCloseTo(-spread, 12);
      expect(main.drawImageOps[1].args[5]).toBeCloseTo(-spread, 12);
      expect(main.drawImageOps[1].args[6]).toBeCloseTo(1280 + spread * 2, 12);
      expect(main.drawImageOps[1].args[7]).toBeCloseTo(720 + spread * 2, 12);

      // opacity/state restored after the passes.
      expect(main.saveCount).toBe(main.restoreCount);
      expect(main.globalCompositeOperation).toBe('multiply');
      expect(main.globalAlpha).toBe(0.7);
      expect(main.fillStyle).toBe('#123456');

      // Strength 0.62 (renderer value) scales both screen pass alphas.
      const main2 = new FakeThermalCtx();
      post.compositeGlow(main2.asCtx(), 0.62);
      expect(main2.drawImageOps).toHaveLength(2);
      expect(main2.drawImageOps[0].composite).toBe('screen');
      expect(main2.drawImageOps[1].composite).toBe('screen');
      expect(main2.drawImageOps[0].alpha).toBeCloseTo(0.4464, 12);
      expect(main2.drawImageOps[1].alpha).toBeCloseTo(0.2232, 12);
      expect(main2.saveCount).toBe(main2.restoreCount);
      post.dispose();
    });
  });

  it('compositeGlow: strength ≤ 0 / no buffer is a no-op, huge strength clamps', () => {
    withFakeDocument(() => {
      const post = new ThermalPost();
      post.resize(1280, 720, 1);
      for (const s of [0, -0.5, -100, Number.NEGATIVE_INFINITY]) {
        const main = new FakeThermalCtx();
        post.compositeGlow(main.asCtx(), s);
        expect(main.drawImageCalls).toBe(0);
        expect(main.saveCount).toBe(0);
        expect(main.calls).toHaveLength(0);
      }
      for (const s of [5, 1e9, Number.POSITIVE_INFINITY, Number.NaN]) {
        const main = new FakeThermalCtx();
        post.compositeGlow(main.asCtx(), s);
        expect(main.drawImageCalls).toBe(2);
        expect(main.drawImageOps[0].alpha).toBeCloseTo(0.72, 12);
        expect(main.drawImageOps[1].alpha).toBeCloseTo(0.36, 12);
        expect(main.drawImageOps.every((o) => o.composite === 'screen')).toBe(true);
        expect(main.saveCount).toBe(main.restoreCount);
      }
      // Before resize → no glow buffer → no-op.
      const fresh = new ThermalPost();
      const main = new FakeThermalCtx();
      fresh.compositeGlow(main.asCtx(), 1);
      expect(main.drawImageCalls).toBe(0);
      post.dispose();
    });
  });

  it('compositeGlow restores ctx state if drawImage throws mid-pass', () => {
    withFakeDocument(() => {
      const post = new ThermalPost();
      post.resize(1280, 720, 1);
      const main = new FakeThermalCtx();
      main.globalCompositeOperation = 'multiply';
      main.globalAlpha = 0.7;
      main.failDrawImageAt = 2;
      expect(() => post.compositeGlow(main.asCtx(), 1)).not.toThrow();
      expect(main.saveCount).toBe(1);
      expect(main.restoreCount).toBe(1);
      expect(main.globalCompositeOperation).toBe('multiply');
      expect(main.globalAlpha).toBe(0.7);
      post.dispose();
    });
  });

  it('applyPost draws the cached vignette/scanline overlay exactly once per frame', () => {
    withFakeDocument((doc) => {
      const post = new ThermalPost();
      post.resize(1280, 720, 2);
      const overlay = doc.canvases[1];
      expect(overlay.ctx.gradientCalls).toBe(1);

      const main = new FakeThermalCtx();
      post.applyPost(main.asCtx(), 1280, 720, 1.0, EFFECTS, makeState());

      // Exactly one drawImage per applyPost: the single cached overlay
      // (vignette + scanlines). No glow composite happens inside applyPost.
      expect(main.drawImageCalls).toBe(1);
      expect(main.drawImageOps).toHaveLength(1);
      expect(main.drawImageOps[0].source).toBe(overlay);
      expect(main.drawImageOps[0].composite).toBe('source-over');
      expect(main.drawImageOps[0].args).toEqual([0, 0, 2560, 1440, 0, 0, 2560, 1440]);

      // Noise tiles (3) built lazily + patterns cached once.
      expect(doc.canvases).toHaveLength(2 + 3);
      expect(main.createPatternCalls).toBe(3);
      expect(main.patternFills).toBe(1);
      expect(overlay.ctx.gradientCalls).toBe(1);
      expect(main.saveCount).toBe(main.restoreCount);

      // Later frames reuse every cached asset (no per-frame gradient/pattern).
      for (let i = 0; i < 4; i += 1) {
        post.applyPost(main.asCtx(), 1280, 720, 2 + i * 0.25, EFFECTS, makeState());
      }
      expect(main.drawImageCalls).toBe(5); // one overlay per frame
      expect(main.patternFills).toBe(5); // one grain fill per frame
      expect(main.createPatternCalls).toBe(3); // patterns cached
      expect(overlay.ctx.gradientCalls).toBe(1); // gradient cached
      expect(doc.canvases).toHaveLength(5); // no new buffers
      expect(main.saveCount).toBe(main.restoreCount);
      expect(main.nonFinite).toBe(0);
      post.dispose();
    });
  });

  it('grain only when effects.grain: disabled → zero grain fills, overlay still once', () => {
    withFakeDocument((doc) => {
      const post = new ThermalPost();
      post.resize(1280, 720, 1);
      const main = new FakeThermalCtx();
      post.applyPost(main.asCtx(), 1280, 720, 1, { grain: false, shake: false, reducedMotion: false });
      expect(main.drawImageCalls).toBe(1); // overlay only
      expect(main.patternFills).toBe(0);
      expect(main.createPatternCalls).toBe(0);
      expect(doc.canvases).toHaveLength(2); // glow + overlay, no noise tiles

      // Toggle grain on: assets build lazily, one grain fill this frame.
      post.applyPost(main.asCtx(), 1280, 720, 1.25, { grain: true, shake: false, reducedMotion: false });
      expect(main.drawImageCalls).toBe(2);
      expect(main.patternFills).toBe(1);
      expect(main.createPatternCalls).toBe(3);
      expect(doc.canvases).toHaveLength(5);

      // Toggle grain off again: no additional grain fill, overlay still once.
      post.applyPost(main.asCtx(), 1280, 720, 1.5, { grain: false, shake: false, reducedMotion: false });
      expect(main.drawImageCalls).toBe(3);
      expect(main.patternFills).toBe(1);
      expect(main.saveCount).toBe(main.restoreCount);
      post.dispose();
    });
  });

  it('reset clears the glow buffer; dispose releases buffers and disables composite', () => {
    withFakeDocument((doc) => {
      const post = new ThermalPost();
      post.resize(1280, 720, 1);
      const glow = doc.canvases[0];
      post.beginGlow();
      const clearsBefore = glow.ctx.clearRects.length;
      post.reset();
      expect(glow.ctx.clearRects.length).toBe(clearsBefore + 1);
      expect(glow.ctx.clearRects[glow.ctx.clearRects.length - 1]).toEqual([0, 0, 320, 180]);
      expect(glow.ctx.transforms[glow.ctx.transforms.length - 1]).toEqual([1, 0, 0, 1, 0, 0]);
      expect(glow.ctx.saveCount).toBe(glow.ctx.restoreCount);

      post.dispose();
      expect(glow.width).toBe(0);
      expect(post.beginGlow()).toBeNull();
      const main = new FakeThermalCtx();
      post.compositeGlow(main.asCtx(), 1);
      expect(main.drawImageCalls).toBe(0);
    });
  });
});

describe('after scoped fake DOM tests', () => {
  it('restores the global document (non-DOM environment intact)', () => {
    expect(typeof document).toBe('undefined');
  });
});
