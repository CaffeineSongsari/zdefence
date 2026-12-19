import { describe, expect, it } from 'vitest';
import { BASE_CENTER } from '../../src/game/config';
import type { GameState, RenderEffects } from '../../src/game/types';
import {
  BLOOM_HALATION_ALPHA,
  BLOOM_MAX_STRENGTH,
  BLOOM_SPREAD_ALPHA,
  BLOOM_TIGHT_ALPHA,
  CAMERA_DATE,
  CAMERA_ID,
  CAMERA_LAT,
  CAMERA_LON,
  CAMERA_SAFE_PADDING,
  GLITCH_MAX_DURATION,
  GLITCH_MIN_DURATION,
  GLITCH_PERIOD_SEC,
  GRAIN_COARSE_CLUMPS_PER_TILE,
  GRAIN_COARSE_DARK_MAX_ALPHA,
  GRAIN_COARSE_DARK_MIN_ALPHA,
  GRAIN_COARSE_LIGHT_MAX_ALPHA,
  GRAIN_COARSE_LIGHT_MIN_ALPHA,
  GRAIN_COARSE_LIGHT_RATIO,
  GRAIN_COARSE_MAX_PX,
  GRAIN_COARSE_MIN_PX,
  GRAIN_COARSE_STREAKS_PER_TILE,
  GRAIN_DARK_MAX_ALPHA,
  GRAIN_DARK_MIN_ALPHA,
  GRAIN_FINE_ALPHA,
  GRAIN_FPS,
  GRAIN_LIGHT_MAX_ALPHA,
  GRAIN_LIGHT_MIN_ALPHA,
  GRAIN_REDUCED_FPS,
  GRAIN_SHIMMER_ALPHA,
  GRAIN_SPECKS_PER_TILE,
  GRAIN_STREAKS_PER_TILE,
  GRAIN_TILE_COUNT,
  GRAIN_TILE_SIZE,
  HALO_FACTOR,
  HUD_TELEMETRY_HZ,
  HUD_TELEMETRY_REDUCED_HZ,
  SMUDGE_ALPHA,
  SMUDGE_OVERSCAN_X,
  SMUDGE_REDUCED_ALPHA,
  SMUDGE_WIDTH,
  ThermalPost,
  bloomDownsample,
  bloomHalationPx,
  bloomPassAlphas,
  bloomSpreadPx,
  createCameraLayout,
  filmTone,
  formatCameraClock,
  frameGeometry,
  glitchBurst,
  glowTransform,
  grainFrameOffset,
  grainPlan,
  haloDownsample,
  scanNoisePlan,
  sceneHeat,
  smudgeDownsample,
  smudgeDrift,
  telemetrySnapshot,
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
  alpha: number;
}

interface FillRectRecord {
  x: number;
  y: number;
  w: number;
  h: number;
  alpha: number;
  composite: string;
  style: string | null;
  isPattern: boolean;
}

interface FakeDrawImageOp {
  source: unknown;
  composite: string;
  alpha: number;
  args: number[];
  smoothing: boolean;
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

class FakeThermalCtx {
  /** Optional backing-store description for glitch/overlay device-px paths. */
  canvas: { width: number; height: number } | null = null;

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
  strokeCount = 0;
  drawImageCalls = 0;
  drawImageOps: FakeDrawImageOp[] = [];
  createPatternCalls = 0;
  gradientCalls = 0;
  gradients: FakeGradient[] = [];
  patternFills = 0;
  clearRects: number[][] = [];
  transforms: number[][] = [];
  calls: string[] = [];
  texts: TextRecord[] = [];
  fillAlphas: number[] = [];
  fillRects: FillRectRecord[] = [];
  strokeStyles: string[] = [];
  nonFinite = 0;

  private stack: FakeCtxState[] = [];

  /** Throw on the Nth drawImage call (1-based) to exercise rollback paths. */
  failDrawImageAt: number | null = null;

  /** filter / shadowBlur are forbidden by contract ??fail loudly if touched. */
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
    const isPattern = this.fillStyle instanceof FakePattern;
    if (isPattern) this.patternFills += 1;
    this.fillRects.push({
      x,
      y,
      w,
      h,
      alpha: this.globalAlpha,
      composite: this.globalCompositeOperation,
      style: typeof this.fillStyle === 'string' ? this.fillStyle : null,
      isPattern,
    });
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
      smoothing: this.imageSmoothingEnabled,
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
    this.strokeCount += 1;
    this.strokeStyles.push(typeof this.strokeStyle === 'string' ? this.strokeStyle : '');
    this.calls.push('stroke');
  }
  fillText(text: string, x: number, y: number): void {
    this.check(x, y);
    this.texts.push({ text, x, y, align: this.textAlign, alpha: this.globalAlpha });
    this.calls.push('fillText');
  }
  createPattern(source: unknown, repeat: string | null): FakePattern {
    this.createPatternCalls += 1;
    this.calls.push('createPattern');
    return new FakePattern(source, repeat);
  }
  createRadialGradient(): FakeGradient {
    this.gradientCalls += 1;
    const g = new FakeGradient();
    this.gradients.push(g);
    return g;
  }
  createLinearGradient(): FakeGradient {
    this.gradientCalls += 1;
    const g = new FakeGradient();
    this.gradients.push(g);
    return g;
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
    this.ctx = new FakeThermalCtx();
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
    scrap: 0,
    base: { hp: 100, maxHp: 100, levels: { fortify: 0, armory: 0, survivors: 0 } },
    enemies: [],
    projectiles: [],
    heatZones: [],
    towers: [],
    barricades: [],
    stats: { kills: 0, scrapEarned: 0, barricadesLost: 0, enemiesBreached: 0, timePlayed: 0 },
    waveRuntime: null,
    ...patch,
  } as unknown as GameState;
}

function makeEnemy(x: number, y: number, speed = 1.05): Record<string, unknown> {
  return { id: 1, x, y, speed };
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

function parseRgba(color: string): { r: number; g: number; b: number; a: number } | null {
  const m = /^rgba\((\d+),(\d+),(\d+),([\d.]+)\)$/.exec(color);
  if (!m) return null;
  return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: Number(m[4]) };
}

/** Deterministic time inside a glitch burst (progress 0.35..0.65) for a cycle. */
function midBurstTime(cycle: number, viewW = 1280, viewH = 720): number {
  const base = cycle * GLITCH_PERIOD_SEC;
  for (let dt = 0; dt < GLITCH_PERIOD_SEC; dt += 0.002) {
    const b = glitchBurst(base + dt, false, viewW, viewH);
    if (b.active && b.progress > 0.35 && b.progress < 0.65) return base + dt;
  }
  throw new Error('no mid-burst glitch time found');
}

/* ------------------------------------------------------------------ */
/* Core helpers (clock, temperature, heat)                             */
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

/* ------------------------------------------------------------------ */
/* Camera layout                                                       */
/* ------------------------------------------------------------------ */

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
    // Concept layout: REC top-left, CAM-02 + TIME top-right, ruler right-mid.
    expect(marker(layout, 'rec')).toMatchObject({ x: 24, y: 86, align: 'left' });
    expect(marker(layout, 'cam')).toMatchObject({ x: 1256, y: 86, align: 'right' });
    expect(marker(layout, 'clock')).toMatchObject({ x: 1256, y: 102, align: 'right' });
    expect(marker(layout, 'scale')).toMatchObject({ x: 1256, y: 269, align: 'right' });
  });

  it('anchors the right-mid ruler to the vertical middle at 1920×1080', () => {
    const layout = createCameraLayout(1920, 1080);
    expect(layout.safe).toEqual({ left: 8, top: 72, right: 1912, bottom: 966, width: 1904, height: 894 });
    expect(marker(layout, 'scale')).toMatchObject({ x: 1896, y: 449, align: 'right' });
    const rec = marker(layout, 'rec');
    const cam = marker(layout, 'cam');
    expect(rec.x).toBeLessThan(cam.x);
    expect(rec.y).toBeLessThanOrEqual(cam.y);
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

/* ------------------------------------------------------------------ */
/* Thick grain plan                                                    */
/* ------------------------------------------------------------------ */

describe('grainPlan & grain constants (dual-scale, low-contrast)', () => {
  it('uses large cached tiles: fine 1px specks + coarse 2??px clumps at low alphas', () => {
    expect(GRAIN_TILE_SIZE).toBe(192);
    expect(GRAIN_TILE_COUNT).toBe(4);
    expect(GRAIN_TILE_COUNT).toBeLessThanOrEqual(4);
    expect(GRAIN_SPECKS_PER_TILE).toBeGreaterThanOrEqual(1400);
    expect(GRAIN_SPECKS_PER_TILE).toBeLessThanOrEqual(2600);
    expect(GRAIN_STREAKS_PER_TILE).toBeGreaterThan(0);
    expect(GRAIN_STREAKS_PER_TILE).toBeLessThanOrEqual(50);
    expect(GRAIN_FPS).toBe(24);
    expect(GRAIN_REDUCED_FPS).toBeLessThan(GRAIN_FPS);

    // Coarse scale: 2??px clumps + occasional short streaks baked in-tile.
    expect(GRAIN_COARSE_MIN_PX).toBe(2);
    expect(GRAIN_COARSE_MAX_PX).toBe(4);
    expect(GRAIN_COARSE_CLUMPS_PER_TILE).toBeGreaterThanOrEqual(300);
    expect(GRAIN_COARSE_CLUMPS_PER_TILE).toBeLessThanOrEqual(900);
    expect(GRAIN_COARSE_STREAKS_PER_TILE).toBeGreaterThan(0);
    expect(GRAIN_COARSE_STREAKS_PER_TILE).toBeLessThanOrEqual(50);
    expect(GRAIN_COARSE_LIGHT_RATIO).toBeGreaterThan(0.5);
    expect(GRAIN_COARSE_LIGHT_RATIO).toBeLessThan(0.72);

    // Grain energy: visible texture (overall fill ??0.95, shimmer ??0.20).
    expect(GRAIN_FINE_ALPHA).toBeLessThanOrEqual(1);
    expect(GRAIN_FINE_ALPHA).toBeGreaterThan(0.5);
    expect(GRAIN_SHIMMER_ALPHA).toBeLessThanOrEqual(0.26);
    expect(GRAIN_SHIMMER_ALPHA).toBeGreaterThan(0);

    // Fine speck alpha ranges.
    expect(GRAIN_LIGHT_MIN_ALPHA).toBeCloseTo(0.035, 6);
    expect(GRAIN_LIGHT_MAX_ALPHA).toBeCloseTo(0.1, 6);
    expect(GRAIN_DARK_MIN_ALPHA).toBeCloseTo(0.04, 6);
    expect(GRAIN_DARK_MAX_ALPHA).toBeCloseTo(0.11, 6);
    // Coarse clump alpha ranges: lower than fine peaks (bigger area), still visible.
    expect(GRAIN_COARSE_LIGHT_MIN_ALPHA).toBeGreaterThanOrEqual(0.02);
    expect(GRAIN_COARSE_LIGHT_MIN_ALPHA).toBeLessThan(GRAIN_COARSE_LIGHT_MAX_ALPHA);
    expect(GRAIN_COARSE_LIGHT_MAX_ALPHA).toBeLessThanOrEqual(0.085);
    expect(GRAIN_COARSE_LIGHT_MAX_ALPHA).toBeGreaterThanOrEqual(0.045);
    expect(GRAIN_COARSE_DARK_MIN_ALPHA).toBeGreaterThanOrEqual(0.03);
    expect(GRAIN_COARSE_DARK_MIN_ALPHA).toBeLessThan(GRAIN_COARSE_DARK_MAX_ALPHA);
    expect(GRAIN_COARSE_DARK_MAX_ALPHA).toBeLessThanOrEqual(0.1);
    expect(GRAIN_COARSE_DARK_MAX_ALPHA).toBeLessThanOrEqual(GRAIN_DARK_MAX_ALPHA);
    // Peak effective contrast stays controlled (never the old white snowstorm).
    const peakLight = GRAIN_LIGHT_MAX_ALPHA * GRAIN_FINE_ALPHA + GRAIN_LIGHT_MAX_ALPHA * GRAIN_SHIMMER_ALPHA;
    const peakDark = GRAIN_DARK_MAX_ALPHA * GRAIN_FINE_ALPHA;
    expect(peakLight).toBeLessThanOrEqual(0.14);
    expect(peakDark).toBeLessThanOrEqual(0.12);
    // Coarse light clumps visibly lift shadows/midtones without blowing out.
    const coarseLightPeak = GRAIN_COARSE_LIGHT_MAX_ALPHA * GRAIN_FINE_ALPHA;
    expect(coarseLightPeak).toBeGreaterThan(0.04);
    expect(coarseLightPeak).toBeLessThanOrEqual(0.085);
  });

  it('returns two deterministic pattern layers with valid tiles, offsets and alphas', () => {
    const plan = grainPlan(0);
    expect(plan).toEqual(grainPlan(0));
    expect(plan.frame).toBe(0);
    expect(plan.fps).toBe(GRAIN_FPS);
    expect(plan.layers).toHaveLength(2);
    expect(plan.layers[0].composite).toBe('source-over');
    expect(plan.layers[1].composite).toBe('screen');
    expect(plan.layers[0].alpha).toBeCloseTo(GRAIN_FINE_ALPHA, 12);
    expect(plan.layers[0].alpha).toBeLessThanOrEqual(1);
    expect(plan.layers[1].alpha).toBeCloseTo(GRAIN_SHIMMER_ALPHA, 12);
    expect(plan.layers[1].alpha).toBeLessThanOrEqual(0.26);
    for (const layer of plan.layers) {
      expect(Number.isInteger(layer.tile)).toBe(true);
      expect(layer.tile).toBeGreaterThanOrEqual(0);
      expect(layer.tile).toBeLessThan(GRAIN_TILE_COUNT);
      expect(Number.isInteger(layer.offsetX)).toBe(true);
      expect(Number.isInteger(layer.offsetY)).toBe(true);
      expect(layer.offsetX).toBeGreaterThanOrEqual(0);
      expect(layer.offsetX).toBeLessThan(GRAIN_TILE_SIZE);
      expect(layer.offsetY).toBeGreaterThanOrEqual(0);
      expect(layer.offsetY).toBeLessThan(GRAIN_TILE_SIZE);
      expect(layer.alpha).toBeGreaterThan(0);
      expect(layer.alpha).toBeLessThanOrEqual(1);
    }
    expect(plan.layers[0].tile).not.toBe(plan.layers[1].tile);
    // Layer 0 uses the same frame offset helper.
    const off = grainFrameOffset(0);
    expect(plan.layers[0].offsetX).toBe(off.x % GRAIN_TILE_SIZE);
    expect(plan.layers[0].offsetY).toBe(off.y % GRAIN_TILE_SIZE);
  });

  it('boils grain: tile + offset change every frame and tiles cycle across all 4', () => {
    const tilesSeen = new Set<number>();
    const offsets = new Set<string>();
    for (let frame = 0; frame < 12; frame += 1) {
      const plan = grainPlan(frame / GRAIN_FPS);
      expect(plan.frame).toBe(frame);
      const a = plan.layers[0];
      const b = plan.layers[1];
      tilesSeen.add(a.tile);
      expect(a.tile).not.toBe(b.tile);
      expect(a.offsetX !== b.offsetX || a.offsetY !== b.offsetY).toBe(true);
      offsets.add(`${a.offsetX},${a.offsetY}`);
      const next = grainPlan((frame + 1) / GRAIN_FPS).layers[0];
      expect(next.offsetX !== a.offsetX || next.offsetY !== a.offsetY).toBe(true);
    }
    expect(tilesSeen.size).toBe(GRAIN_TILE_COUNT);
    expect(offsets.size).toBeGreaterThanOrEqual(10);
  });

  it('slows down and dims under reducedMotion', () => {
    const normal = grainPlan(2.0, false);
    const reduced = grainPlan(2.0, true);
    expect(normal.fps).toBe(24);
    expect(reduced.fps).toBe(GRAIN_REDUCED_FPS);
    expect(normal.frame).toBe(48);
    expect(reduced.frame).toBe(10);
    for (let i = 0; i < 2; i += 1) {
      expect(reduced.layers[i].alpha).toBeLessThan(normal.layers[i].alpha);
      expect(reduced.layers[i].alpha).toBeGreaterThan(0);
    }
    expect(grainPlan(2.0, true)).toEqual(reduced);
  });

  it('tolerates negative / non-finite time', () => {
    for (const bad of [-5, Number.NaN, Number.NEGATIVE_INFINITY]) {
      const plan = grainPlan(bad);
      expect(plan.frame).toBe(0);
      expect(plan.layers).toHaveLength(2);
      expect(plan).toEqual(grainPlan(0));
    }
  });
});

/* ------------------------------------------------------------------ */
/* Bloom plan                                                          */
/* ------------------------------------------------------------------ */

describe('bloomPassAlphas / bloomSpreadPx / bloomHalationPx', () => {
  it('uses three screen passes with bounded alphas at strength 1', () => {
    const plan = bloomPassAlphas(1);
    expect(plan.composite).toBe('screen');
    expect(plan.tight).toBeCloseTo(BLOOM_TIGHT_ALPHA, 12);
    expect(plan.spread).toBeCloseTo(BLOOM_SPREAD_ALPHA, 12);
    expect(plan.halation).toBeCloseTo(BLOOM_HALATION_ALPHA, 12);
    expect(plan.tight).toBeCloseTo(0.72, 12);
    expect(plan.spread).toBeCloseTo(0.34, 12);
    expect(BLOOM_HALATION_ALPHA).toBeGreaterThanOrEqual(0.18);
    expect(BLOOM_HALATION_ALPHA).toBeLessThanOrEqual(0.26);
    expect(plan.halation).toBeCloseTo(BLOOM_HALATION_ALPHA, 12);
    expect(plan.total).toBeCloseTo(0.72 + BLOOM_SPREAD_ALPHA + BLOOM_HALATION_ALPHA, 12);
    expect(plan.tight).toBeGreaterThan(plan.spread);
    expect(plan.spread).toBeGreaterThan(plan.halation);
    expect(plan.halation).toBeGreaterThan(0);
    for (const k of ['tight', 'spread', 'halation'] as const) {
      expect(plan[k]).toBeLessThanOrEqual(1);
    }
  });

  it('is monotonic non-decreasing in strength and bounded in [0, 1]', () => {
    let prev = bloomPassAlphas(0);
    expect(prev.total).toBe(0);
    for (let i = 1; i <= 200; i += 1) {
      const plan = bloomPassAlphas(i / 200);
      expect(plan.composite).toBe('screen');
      for (const k of ['tight', 'spread', 'halation'] as const) {
        expect(plan[k]).toBeGreaterThanOrEqual(0);
        expect(plan[k]).toBeLessThanOrEqual(1);
        expect(plan[k]).toBeGreaterThanOrEqual(prev[k]);
      }
      expect(plan.total).toBeCloseTo(plan.tight + plan.spread + plan.halation, 12);
      expect(plan.total).toBeGreaterThanOrEqual(prev.total);
      prev = plan;
    }
    expect(prev.total).toBeGreaterThan(bloomPassAlphas(0).total);
  });

  it('scales linearly at renderer strength 0.62 and stays non-saturating', () => {
    const plan = bloomPassAlphas(0.62);
    expect(plan.tight).toBeCloseTo(0.4464, 12);
    expect(plan.spread).toBeCloseTo(0.34 * 0.62, 12);
    expect(plan.halation).toBeCloseTo(BLOOM_HALATION_ALPHA * 0.62, 12);
    expect(plan.total).toBeCloseTo(0.72 * 0.62 + 0.34 * 0.62 + BLOOM_HALATION_ALPHA * 0.62, 12);
    expect(plan.halation).toBeCloseTo(0.1364, 12);
    expect(plan.total).toBeCloseTo(0.7936, 12);

    // Screen is nonlinear: on a bright destination (0.8) each pass adds only
    // alpha*src*(1-dest), unlike additive 'lighter' which adds full alpha.
    const screenPass = (dest: number, alpha: number, src = 1): number =>
      (1 - alpha) * dest + alpha * (dest + src - dest * src);
    let d = 0.8;
    for (const a of [plan.tight, plan.spread, plan.halation]) d = screenPass(d, a);
    const screenDelta = d - 0.8;
    const oldLighterDelta = (0.62 + 0.34) * 0.62;
    expect(screenDelta).toBeLessThan(oldLighterDelta * 0.75);
    expect(screenDelta).toBeLessThan(0.15);
    // On dark ground the halo is still clearly visible.
    let dk = 0.04;
    for (const a of [plan.tight, plan.spread, plan.halation]) dk = screenPass(dk, a);
    expect(dk - 0.04).toBeGreaterThan(0.4);
  });

  it('clamps huge strength and disables bloom at 0 or below', () => {
    for (const huge of [1.0001, 5, 1e9, Number.POSITIVE_INFINITY]) {
      const plan = bloomPassAlphas(huge);
      expect(plan.tight).toBeCloseTo(0.72, 12);
      expect(plan.spread).toBeCloseTo(BLOOM_SPREAD_ALPHA, 12);
      expect(plan.halation).toBeCloseTo(BLOOM_HALATION_ALPHA, 12);
      expect(plan.tight).toBeLessThanOrEqual(1);
      expect(plan.spread).toBeLessThanOrEqual(1);
      expect(plan.halation).toBeLessThanOrEqual(1);
      expect(BLOOM_MAX_STRENGTH).toBe(1);
    }
    for (const off of [0, -0.5, -100, Number.NEGATIVE_INFINITY]) {
      const plan = bloomPassAlphas(off);
      expect(plan.tight).toBe(0);
      expect(plan.spread).toBe(0);
      expect(plan.halation).toBe(0);
      expect(plan.total).toBe(0);
    }
    expect(bloomPassAlphas(Number.NaN).tight).toBeCloseTo(0.72, 12);
    expect(bloomPassAlphas(Number.NaN).spread).toBeCloseTo(BLOOM_SPREAD_ALPHA, 12);
    expect(bloomPassAlphas(Number.NaN).halation).toBeCloseTo(BLOOM_HALATION_ALPHA, 12);
  });

  it('spread px (4..16) and halation px (12..44) are bounded and tolerant', () => {
    expect(bloomSpreadPx(1280)).toBeCloseTo(9.6, 12);
    expect(bloomSpreadPx(1920)).toBeCloseTo(14.4, 12);
    expect(bloomSpreadPx(4000)).toBe(16);
    expect(bloomSpreadPx(100)).toBe(4);
    expect(bloomSpreadPx(0)).toBe(4);
    expect(bloomSpreadPx(Number.NaN)).toBe(4);

    expect(bloomHalationPx(1280)).toBeCloseTo(30.72, 12);
    expect(bloomHalationPx(1920)).toBeCloseTo(44, 12);
    expect(bloomHalationPx(4000)).toBe(44);
    expect(bloomHalationPx(100)).toBe(12);
    expect(bloomHalationPx(0)).toBe(12);
    expect(bloomHalationPx(Number.NaN)).toBe(12);
    expect(bloomHalationPx(1280)).toBeGreaterThan(bloomSpreadPx(1280));
    for (const w of [320, 800, 1280, 1920, 3840]) {
      expect(bloomSpreadPx(w)).toBeGreaterThanOrEqual(4);
      expect(bloomSpreadPx(w)).toBeLessThanOrEqual(16);
      expect(bloomHalationPx(w)).toBeGreaterThanOrEqual(12);
      expect(bloomHalationPx(w)).toBeLessThanOrEqual(44);
    }
  });
});

describe('bloomDownsample & glowTransform', () => {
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

    // Halo buffer: 1/4 of glow ??1/12??/16 of the view.
    expect(HALO_FACTOR).toBe(4);
    expect(haloDownsample(320, 180)).toEqual({ width: 80, height: 45 });
    expect(haloDownsample(480, 270)).toEqual({ width: 120, height: 68 });
    expect(haloDownsample(342, 192)).toEqual({ width: 86, height: 48 });
    for (const [w, h] of [
      [800, 600],
      [1280, 720],
      [1920, 1080],
      [1366, 768],
    ] as const) {
      const glow = bloomDownsample(w, h);
      const halo = haloDownsample(glow.width, glow.height);
      expect(halo.width).toBeLessThanOrEqual(Math.ceil(w / 12));
      expect(halo.width).toBeGreaterThanOrEqual(Math.floor(w / 16));
      expect(halo.height).toBeLessThanOrEqual(Math.ceil(h / 12));
      expect(halo.height).toBeGreaterThanOrEqual(Math.floor(h / 16));
    }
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

/* ------------------------------------------------------------------ */
/* Smoky film base tone                                                */
/* ------------------------------------------------------------------ */

describe('filmTone', () => {
  it('returns deterministic warm-neutral tone values with exposure lift and softened vignette (FB-31)', () => {
    const a = filmTone();
    expect(a).toEqual(filmTone());
    // Warm gray: r > g > b (never blue).
    expect(a.haze.r).toBeGreaterThan(a.haze.g);
    expect(a.haze.g).toBeGreaterThan(a.haze.b);
    expect(a.haze).toEqual({ r: 152, g: 146, b: 136 });
    // Flat warm haze lift raised (~0.085) to open shadows per R2 FB-31.
    expect(a.hazeAlpha).toBeGreaterThanOrEqual(0.06);
    expect(a.hazeAlpha).toBeLessThanOrEqual(0.11);
    expect(a.hazeAlpha).toBeCloseTo(0.085, 6);
    expect(a.fogAlpha).toBeGreaterThan(0);
    expect(a.fogAlpha).toBeLessThanOrEqual(0.1);
    expect(a.sootAlpha).toBeGreaterThan(0);
    expect(a.sootAlpha).toBeLessThanOrEqual(0.1);
    expect(a.smokeAlpha).toBeGreaterThan(0);
    expect(a.smokeAlpha).toBeLessThanOrEqual(0.06);
    // Scanlines softened; vignette/edges eased (0.3..0.48) so the feed is not crushed.
    expect(a.scanlineAlpha).toBeLessThan(0.25);
    expect(a.scanlineLightAlpha).toBeLessThan(a.scanlineAlpha);
    expect(a.vignetteMaxAlpha).toBeGreaterThanOrEqual(0.3);
    expect(a.vignetteMaxAlpha).toBeLessThanOrEqual(0.48);
    expect(a.vignetteMaxAlpha).toBeCloseTo(0.38, 6);
    expect(a.edgeVAlpha).toBeLessThanOrEqual(0.26);
    expect(a.edgeVAlpha).toBeGreaterThanOrEqual(0.14);
    expect(a.edgeHAlpha).toBeLessThanOrEqual(0.16);
    expect(a.edgeHAlpha).toBeGreaterThanOrEqual(0.06);
    // More localized fog patches + dark soot mottling (richer low-frequency texture).
    expect(a.fogPatches.length).toBeGreaterThanOrEqual(6);
    expect(a.fogPatches.length).toBeLessThanOrEqual(9);
    expect(a.sootPatches.length).toBeGreaterThanOrEqual(3);
    expect(a.sootPatches.length).toBeLessThanOrEqual(6);
    for (const p of [...a.fogPatches, ...a.sootPatches]) {
      expect(p.cx).toBeGreaterThan(0);
      expect(p.cx).toBeLessThan(1);
      expect(p.cy).toBeGreaterThan(0);
      expect(p.cy).toBeLessThan(1);
      expect(p.radius).toBeGreaterThan(0.1);
      expect(p.radius).toBeLessThan(0.45);
      expect(p.alpha).toBeGreaterThan(0);
      expect(p.alpha).toBeLessThanOrEqual(1);
    }
    for (const p of a.fogPatches) {
      expect(p.alpha * a.fogAlpha).toBeLessThanOrEqual(0.1);
    }
    for (const p of a.sootPatches) {
      expect(p.alpha * a.sootAlpha).toBeLessThanOrEqual(0.16);
    }
  });

  it('exposure lift estimate opens shadows without washing out gameplay (FB-31)', () => {
    const t = filmTone();
    // Flat lift alone on near-black (#070707 ??7/255).
    const lifted = (7 * (1 - t.hazeAlpha) + 152 * t.hazeAlpha) / 255;
    expect(lifted).toBeGreaterThan(0.06);
    expect(lifted).toBeLessThan(0.09);
    // Even with peak localized fog on top, the ground stays mid-dark warm gray
    // (bright defenders/reticle at 0.9+ remain clearly separable).
    const foggy = lifted * (1 - t.fogAlpha) + (152 / 255) * t.fogAlpha;
    expect(foggy).toBeLessThan(0.15);
  });
});

/* ------------------------------------------------------------------ */
/* Dirty-film smudge layer (pure helpers)                              */
/* ------------------------------------------------------------------ */

describe('smudge layer helpers', () => {
  it('pre-renders a small 160??40px wide buffer with the viewport aspect', () => {
    expect(SMUDGE_WIDTH).toBeGreaterThanOrEqual(160);
    expect(SMUDGE_WIDTH).toBeLessThanOrEqual(240);
    expect(smudgeDownsample(1280, 720)).toEqual({ width: SMUDGE_WIDTH, height: 113 });
    expect(smudgeDownsample(1920, 1080)).toEqual({ width: SMUDGE_WIDTH, height: 113 });
    for (const [w, h] of [
      [800, 600],
      [1280, 720],
      [1920, 1080],
      [1024, 640],
    ] as const) {
      const d = smudgeDownsample(w, h);
      expect(d.width).toBeGreaterThanOrEqual(160);
      expect(d.width).toBeLessThanOrEqual(240);
      expect(d.height).toBeGreaterThanOrEqual(1);
      expect(d.height / d.width).toBeCloseTo(h / w, 1);
    }
    // Invalid sizes fall back safely.
    const bad = smudgeDownsample(Number.NaN, -5);
    expect(Number.isFinite(bad.width) && Number.isFinite(bad.height)).toBe(true);
    expect(bad.width).toBeGreaterThanOrEqual(160);
    expect(smudgeDownsample(1, 1).height).toBe(SMUDGE_WIDTH);
  });

  it('alpha bounds eased into the ~0.22-0.42 range (FB-31 smudge crush fix)', () => {
    expect(SMUDGE_ALPHA).toBeGreaterThanOrEqual(0.22);
    expect(SMUDGE_ALPHA).toBeLessThanOrEqual(0.42);
    expect(SMUDGE_REDUCED_ALPHA).toBeGreaterThanOrEqual(0.18);
    expect(SMUDGE_REDUCED_ALPHA).toBeLessThan(SMUDGE_ALPHA);
    expect(SMUDGE_REDUCED_ALPHA).toBeLessThanOrEqual(0.42);
  });

  it('drifts very slowly, deterministically, stays inside overscan, and is static under reducedMotion', () => {
    const a = smudgeDrift(12.5, false, 1280, 720);
    expect(a).toEqual(smudgeDrift(12.5, false, 1280, 720));
    const later = smudgeDrift(22.5, false, 1280, 720);
    expect(a.dx !== later.dx || a.dy !== later.dy).toBe(true);
    // Very slow: over 10s the drift moves only a few CSS px (well under overscan).
    expect(Math.abs(later.dx - a.dx)).toBeLessThan(12);
    expect(Math.abs(later.dy - a.dy)).toBeLessThan(8);
    // Bounded within the overscan margin at every time (never exposes an edge).
    for (let t = 0; t < 400; t += 7.3) {
      const d = smudgeDrift(t, false, 1280, 720);
      expect(Math.abs(d.dx)).toBeLessThan(1280 * SMUDGE_OVERSCAN_X);
      expect(Math.abs(d.dy)).toBeLessThan(720 * SMUDGE_OVERSCAN_X);
    }
    // reducedMotion ??completely static, no drift.
    for (const t of [0, 3, 42.5, 500]) {
      expect(smudgeDrift(t, true, 1280, 720)).toEqual({ dx: 0, dy: 0 });
    }
    // Negative / non-finite time and invalid sizes tolerate safely.
    expect(smudgeDrift(-5, false, 1280, 720)).toEqual(smudgeDrift(0, false, 1280, 720));
    expect(smudgeDrift(Number.NaN, false, 1280, 720)).toEqual(smudgeDrift(0, false, 1280, 720));
    const bad = smudgeDrift(10, false, Number.NaN, -1);
    expect(Number.isFinite(bad.dx) && Number.isFinite(bad.dy)).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* Glitch bursts                                                       */
/* ------------------------------------------------------------------ */

describe('glitchBurst', () => {
  it('is deterministic for identical inputs', () => {
    const t = midBurstTime(0);
    expect(glitchBurst(t)).toEqual(glitchBurst(t));
    expect(glitchBurst(3.0)).toEqual(glitchBurst(3.0));
  });

  it('is inactive between bursts (safe quiet windows inside each 5s cycle)', () => {
    for (const t of [0, 3.0, 3.5, 4.0, 4.999, 21, 65.2, 3723.4]) {
      const b = glitchBurst(t, false, 1280, 720);
      expect(b.active).toBe(false);
      expect(b.bands).toEqual([]);
      expect(b.intensity).toBe(0);
      expect(b.progress).toBe(0);
    }
  });

  it('bursts once per ~5s window, lasting 0.12??.25s, with 2?? torn strips', () => {
    const step = 0.005;
    interface Run {
      start: number;
      end: number;
      maxIntensity: number;
    }
    const runs: Run[] = [];
    let current: Run | null = null;
    for (let t = 0; t < 30; t += step) {
      const b = glitchBurst(t, false, 1280, 720);
      if (b.active) {
        if (!current) current = { start: t, end: t, maxIntensity: 0 };
        current.end = t;
        current.maxIntensity = Math.max(current.maxIntensity, b.intensity);
      } else if (current) {
        runs.push(current);
        current = null;
      }
    }
    if (current) runs.push(current);

    expect(runs).toHaveLength(6); // one burst per 5s cycle
    for (const run of runs) {
      const measured = run.end - run.start + step;
      expect(measured).toBeGreaterThanOrEqual(GLITCH_MIN_DURATION - step);
      expect(measured).toBeLessThanOrEqual(GLITCH_MAX_DURATION + step);
      expect(run.maxIntensity).toBeGreaterThan(0.8);
    }
    for (let i = 1; i < runs.length; i += 1) {
      const gap = runs[i].start - runs[i - 1].start;
      expect(gap).toBeGreaterThanOrEqual(3.9);
      expect(gap).toBeLessThanOrEqual(6.1);
    }
  });

  it('mid-burst bands shift horizontally, stay in bounds and carry bright streaks', () => {
    for (let cycle = 0; cycle < 6; cycle += 1) {
      const t = midBurstTime(cycle);
      for (const [w, h] of [
        [1280, 720],
        [1920, 1080],
      ] as const) {
        const b = glitchBurst(t, false, w, h);
        expect(b.active).toBe(true);
        expect(b.intensity).toBeGreaterThan(0.7);
        expect(b.intensity).toBeLessThanOrEqual(1);
        expect(b.progress).toBeGreaterThan(0);
        expect(b.progress).toBeLessThan(1);
        expect(b.bands.length).toBeGreaterThanOrEqual(2);
        expect(b.bands.length).toBeLessThanOrEqual(4);
        for (const band of b.bands) {
          expect(band.height).toBeGreaterThanOrEqual(6);
          expect(band.height).toBeLessThanOrEqual(28);
          expect(band.y).toBeGreaterThanOrEqual(0);
          expect(band.y + band.height).toBeLessThanOrEqual(h);
          expect(Math.abs(band.offsetX)).toBeGreaterThanOrEqual(1);
          expect(Math.abs(band.offsetX)).toBeLessThanOrEqual(34.001);
          expect(Number.isInteger(band.offsetX)).toBe(false);
          expect(band.streaks.length).toBeGreaterThanOrEqual(1);
          for (const s of band.streaks) {
            expect(s.alpha).toBeGreaterThan(0);
            expect(s.alpha).toBeLessThanOrEqual(1);
            expect(s.width).toBeGreaterThan(0);
            expect(s.height).toBeGreaterThanOrEqual(1);
            expect(s.x).toBeGreaterThanOrEqual(0);
            expect(s.y).toBeGreaterThanOrEqual(band.y - 0.001);
            expect(s.x + s.width).toBeLessThanOrEqual(w + 0.001);
          }
        }
      }
    }
  });

  it('reducedMotion fully suppresses tearing/displacement', () => {
    for (let t = 0; t < 30; t += 0.01) {
      const b = glitchBurst(t, true, 1280, 720);
      expect(b.active).toBe(false);
      expect(b.intensity).toBe(0);
      expect(b.bands).toEqual([]);
      expect(b.duration).toBe(0);
    }
  });

  it('tolerates negative / non-finite time and invalid viewport sizes', () => {
    for (const bad of [-10, Number.NaN, Number.NEGATIVE_INFINITY]) {
      const b = glitchBurst(bad, false, 1280, 720);
      expect(b.active).toBe(false);
      expect(b.bands).toEqual([]);
    }
    const mid = midBurstTime(0, 0, 0); // falls back to 1280×720
    const b = glitchBurst(mid, false, Number.NaN, -50);
    expect(b.active).toBe(true);
    for (const band of b.bands) {
      expect(Number.isFinite(band.y)).toBe(true);
      expect(band.y + band.height).toBeLessThanOrEqual(720);
    }
  });
});

/* ------------------------------------------------------------------ */
/* Rolling scan noise                                                  */
/* ------------------------------------------------------------------ */

describe('scanNoisePlan', () => {
  it('is deterministic and produces bounded dark/light bands + noise line', () => {
    const plan = scanNoisePlan(12.34, false, 1280, 720);
    expect(plan).toEqual(scanNoisePlan(12.34, false, 1280, 720));
    expect(plan.bands.length).toBeGreaterThanOrEqual(2);
    expect(plan.bands.some((b) => b.tone === 'dark')).toBe(true);
    expect(plan.bands.some((b) => b.tone === 'light')).toBe(true);
    for (const b of plan.bands) {
      expect(b.x).toBe(0);
      expect(b.width).toBe(1280);
      expect(b.height).toBeGreaterThan(0);
      expect(b.alpha).toBeGreaterThan(0);
      expect(b.alpha).toBeLessThanOrEqual(0.2);
    }
    expect(plan.lineY).toBeGreaterThanOrEqual(0);
    expect(plan.lineY).toBeLessThanOrEqual(719);
    expect(plan.lineAlpha).toBeGreaterThan(0);
    expect(plan.lineAlpha).toBeLessThanOrEqual(0.12);
  });

  it('rolls the bands and noise line over time', () => {
    const a = scanNoisePlan(0, false, 1280, 720);
    const b = scanNoisePlan(2, false, 1280, 720);
    expect(a.bands[1].y).not.toBeCloseTo(b.bands[1].y, 3);
    const lines = new Set<number>();
    for (let i = 0; i < 12; i += 1) lines.add(scanNoisePlan(i * 0.37, false, 1280, 720).lineY);
    expect(lines.size).toBeGreaterThan(4);
  });

  it('dims and slows under reducedMotion', () => {
    const n0 = scanNoisePlan(0, false, 1280, 720);
    const n1 = scanNoisePlan(0.2, false, 1280, 720);
    const r0 = scanNoisePlan(0, true, 1280, 720);
    const r1 = scanNoisePlan(0.2, true, 1280, 720);
    const sum = (p: ReturnType<typeof scanNoisePlan>): number =>
      p.bands.reduce((s, b) => s + b.alpha, 0);
    expect(sum(r0)).toBeLessThan(sum(n0));
    expect(sum(r0)).toBeCloseTo(sum(n0) * 0.45, 5);
    expect(Math.abs(r1.bands[1].y - r0.bands[1].y)).toBeLessThan(
      Math.abs(n1.bands[1].y - n0.bands[1].y),
    );
    expect(r0.lineAlpha).toBeLessThan(n0.lineAlpha);
  });

  it('tolerates invalid inputs', () => {
    const plan = scanNoisePlan(Number.NaN, false, -10, 0);
    expect(plan.bands.every((b) => Number.isFinite(b.y) && Number.isFinite(b.alpha))).toBe(true);
    expect(Number.isFinite(plan.lineY)).toBe(true);
    expect(Number.isFinite(plan.lineAlpha)).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* Letterbox / frame geometry                                          */
/* ------------------------------------------------------------------ */

describe('frameGeometry', () => {
  it('builds thin black letterbox bars (13px @720p, 16px @1080p) and a hairline frame', () => {
    const hd = frameGeometry(1280, 720);
    expect(hd.barHeight).toBe(13);
    expect(hd.topBar).toEqual({ x: 0, y: 0, width: 1280, height: 13 });
    expect(hd.bottomBar).toEqual({ x: 0, y: 707, width: 1280, height: 13 });
    expect(hd.frameInset).toBe(19);
    expect(hd.frame).toEqual({ left: 19, top: 19, right: 1261, bottom: 701, width: 1242, height: 682 });
    expect(hd.lineWidth).toBe(1);
    expect(hd.frameAlpha).toBeCloseTo(0.5, 6);
    expect(hd.bracketLen).toBe(14);

    const fhd = frameGeometry(1920, 1080);
    expect(fhd.barHeight).toBe(16);
    expect(fhd.topBar).toEqual({ x: 0, y: 0, width: 1920, height: 16 });
    expect(fhd.bottomBar).toEqual({ x: 0, y: 1064, width: 1920, height: 16 });
    expect(fhd.frameInset).toBe(22);
    expect(fhd.frame).toEqual({ left: 22, top: 22, right: 1898, bottom: 1058, width: 1876, height: 1036 });
  });

  it('keeps bars small (10..16px), symmetric, and clear of the board safe area', () => {
    for (const [w, h] of [
      [1280, 720],
      [1920, 1080],
      [1366, 768],
      [1024, 640],
      [800, 600],
    ] as const) {
      const fg = frameGeometry(w, h);
      expect(fg.barHeight).toBeGreaterThanOrEqual(10);
      expect(fg.barHeight).toBeLessThanOrEqual(16);
      expect(fg.topBar.y).toBe(0);
      expect(fg.topBar.height).toBe(fg.barHeight);
      expect(fg.bottomBar.y).toBe(h - fg.barHeight);
      expect(fg.bottomBar.height).toBe(fg.barHeight);
      expect(fg.topBar.width).toBe(w);
      expect(fg.bottomBar.width).toBe(w);
      // Hairline frame sits just inside the bars and inside the viewport.
      expect(fg.frameInset).toBe(fg.barHeight + 6);
      expect(fg.frame.left).toBeGreaterThan(fg.topBar.height);
      expect(fg.frame.top).toBeGreaterThan(fg.topBar.height);
      expect(fg.frame.right).toBeLessThan(w);
      expect(fg.frame.bottom).toBeLessThan(fg.bottomBar.y);
      expect(fg.frame.width).toBeGreaterThan(0);
      expect(fg.frame.height).toBeGreaterThan(0);
      // Never touches the board: projection safe area is top 64 / bottom 106.
      expect(fg.frame.top).toBeLessThan(HUD_TOP_PX - 16);
      expect(h - fg.frame.bottom).toBeLessThan(HUD_BOTTOM_PX - 16);
    }
    // Scales slightly with height.
    expect(frameGeometry(1280, 600).barHeight).toBeLessThan(frameGeometry(1280, 720).barHeight);
    expect(frameGeometry(1280, 720).barHeight).toBeLessThan(frameGeometry(1280, 1080).barHeight);
  });

  it('is safe for degenerate viewports', () => {
    for (const [w, h] of [
      [0, 0],
      [-10, 30],
      [Number.NaN, Number.NaN],
      [40, 12],
    ] as const) {
      const fg = frameGeometry(w, h);
      expect(Number.isFinite(fg.barHeight)).toBe(true);
      expect(Number.isFinite(fg.frameInset)).toBe(true);
      expect(fg.barHeight).toBeGreaterThanOrEqual(0);
      expect(fg.bottomBar.y).toBeGreaterThanOrEqual(0);
      expect(fg.frame.width).toBeGreaterThanOrEqual(0);
      expect(fg.frame.height).toBeGreaterThanOrEqual(0);
      expect(Number.isFinite(fg.topBar.height + fg.bottomBar.height)).toBe(true);
      if (h > 0) expect(fg.topBar.height + fg.bottomBar.height).toBeLessThanOrEqual(h);
    }
  });
});

/* ------------------------------------------------------------------ */
/* Telemetry snapshot                                                  */
/* ------------------------------------------------------------------ */

describe('telemetrySnapshot', () => {
  it('is deterministic and exposes static pod identity', () => {
    const s = telemetrySnapshot(makeState(), 42.5);
    expect(s).toEqual(telemetrySnapshot(makeState(), 42.5));
    expect(s.cam).toBe(CAMERA_ID);
    expect(s.cam).toBe('CAM-02');
    expect(s.date).toBe(CAMERA_DATE);
    expect(s.date).toBe('27/09/2042');
    expect(s.lat).toBe(CAMERA_LAT);
    expect(s.lon).toBe(CAMERA_LON);
    expect(s.fovDeg).toBe(68);
  });

  it('clock follows timeSec deterministically and clamps negatives', () => {
    expect(telemetrySnapshot(undefined, 3661.9).clock).toBe('01:01:01');
    expect(telemetrySnapshot(undefined, 0).clock).toBe('00:00:00');
    expect(telemetrySnapshot(undefined, -50).clock).toBe('00:00:00');
    expect(telemetrySnapshot(undefined, Number.NaN).clock).toBe('00:00:00');
  });

  it('pod motion values (PT, NAV, heading, DP) change with time', () => {
    const a = telemetrySnapshot(undefined, 5);
    const b = telemetrySnapshot(undefined, 6);
    expect(a.clock).not.toBe(b.clock);
    expect(a.panDeg).not.toBe(b.panDeg);
    expect(a.tiltDeg).not.toBe(b.tiltDeg);
    expect(a.navValue).not.toBe(b.navValue);
    expect(a.navHeading).not.toBe(b.navHeading);
    expect(a.dp).not.toBe(b.dp);
    expect(a.navHeading).toBeGreaterThanOrEqual(0);
    expect(a.navHeading).toBeLessThan(360);
    expect(Number.isFinite(a.panDeg)).toBe(true);
    expect(Number.isFinite(a.tiltDeg)).toBe(true);
  });

  it('derives METRICS from live GameState (speed, altitude, destination, ctrl, stab)', () => {
    const prep = telemetrySnapshot(makeState({ wave: 3 }), 10);
    expect(prep.ctrlMode).toBe('PREP');
    expect(prep.speed).toBe(0);
    expect(prep.altitude).toBe(120 + 3 * 4);
    expect(prep.destKilled).toBe(0);
    expect(prep.destTotal).toBe(0);
    expect(prep.destText).toBe('0');
    expect(prep.stab).toBeCloseTo(0.98, 2);

    const enemies = [
      makeEnemy(9, 4, 1.0),
      makeEnemy(10, 5, 2.0),
      makeEnemy(11, 3, 0.5),
      makeEnemy(8, 6, 1.5),
    ];
    const combat = telemetrySnapshot(
      makeState({
        phase: 'combat',
        wave: 6,
        enemies,
        waveRuntime: { killed: 12, total: 48, elapsed: 10, wave: 6 },
        base: { hp: 70, maxHp: 100, levels: {} },
      }),
      10,
    );
    expect(combat.ctrlMode).toBe('COMBAT');
    expect(combat.speed).toBeCloseTo(5.0 * 1.4, 1);
    expect(combat.speed).toBeGreaterThan(prep.speed);
    expect(combat.altitude).toBe(120 + 6 * 4);
    expect(combat.altitude).toBeGreaterThan(prep.altitude);
    expect(combat.destKilled).toBe(12);
    expect(combat.destTotal).toBe(48);
    expect(combat.destText).toBe('12/48');
    expect(combat.stab).toBeLessThan(prep.stab);
    expect(combat.stab).toBeGreaterThanOrEqual(0.05);
    expect(combat.dp).toBeGreaterThan(prep.dp);
    expect(combat.tempC).toBeGreaterThan(prep.tempC);
    expect(combat.tempC).toBe(thermalTemperature(sceneHeat(makeState({ phase: 'combat', wave: 175, enemies, heatZones: [], base: { hp: 70, maxHp: 100, levels: {} } }))));

    for (const phase of ['victory', 'defeat'] as const) {
      expect(telemetrySnapshot(makeState({ phase }), 1).ctrlMode).toBe(phase.toUpperCase());
    }
    expect(telemetrySnapshot(undefined, 1).ctrlMode).toBe('STANDBY');
    expect(telemetrySnapshot(undefined, 1).altitude).toBe(120);
  });

  it('range readout tracks nearest enemy distance and falls back to ~154 when quiet', () => {
    const quiet = telemetrySnapshot(undefined, 20);
    expect(quiet.range).toBeGreaterThan(153);
    expect(quiet.range).toBeLessThan(155);
    const quietState = telemetrySnapshot(makeState({ wave: 1 }), 20);
    expect(quietState.range).toBeCloseTo(quiet.range, 5);
    expect(telemetrySnapshot(makeState({ wave: 3 }), 20).range).toBeGreaterThan(quiet.range);

    const near = telemetrySnapshot(
      makeState({
        phase: 'combat',
        enemies: [makeEnemy(BASE_CENTER.x - 1, BASE_CENTER.y, 1.05)],
      }),
      20,
    );
    expect(near.range).toBeGreaterThan(10);
    expect(near.range).toBeLessThan(11.5);
    const far = telemetrySnapshot(
      makeState({
        phase: 'combat',
        enemies: [makeEnemy(BASE_CENTER.x - 1, BASE_CENTER.y, 1.05), makeEnemy(2, 8, 1)],
      }),
      20,
    );
    expect(far.range).toBeCloseTo(near.range, 5);
    const onlyFar = telemetrySnapshot(
      makeState({ phase: 'combat', enemies: [makeEnemy(BASE_CENTER.x - 10, BASE_CENTER.y, 1)] }),
      20,
    );
    expect(onlyFar.range).toBeGreaterThan(100);
    expect(onlyFar.range).toBeLessThan(118);
  });

  it('tempC equals thermalTemperature(sceneHeat(state)) and rises with heat', () => {
    const cold = telemetrySnapshot(makeState(), 7);
    expect(cold.tempC).toBe(thermalTemperature(sceneHeat(makeState())));
    expect(cold.heat).toBeCloseTo(sceneHeat(makeState()), 12);

    const hotState = makeState({
      phase: 'combat',
      enemies: new Array(20).fill({}).map(() => makeEnemy(6, 5, 1)),
      heatZones: new Array(5).fill({}),
      base: { hp: 30, maxHp: 100, levels: {} },
    });
    const hot = telemetrySnapshot(hotState, 7);
    expect(hot.tempC).toBe(thermalTemperature(sceneHeat(hotState)));
    expect(hot.tempC).toBeGreaterThan(cold.tempC);
    expect(hot.stab).toBeLessThan(cold.stab);
  });

  it('is robust to malformed / empty state objects', () => {
    const s = telemetrySnapshot({} as unknown as GameState, 3);
    for (const v of [
      s.navHeading,
      s.panDeg,
      s.tiltDeg,
      s.fovDeg,
      s.navValue,
      s.range,
      s.tempC,
      s.heat,
      s.speed,
      s.altitude,
      s.stab,
      s.dp,
    ]) {
      expect(Number.isFinite(v)).toBe(true);
    }
    expect(s.ctrlMode).toBe('STANDBY');
    expect(s.destText).toBe('0');
  });
});

/* ------------------------------------------------------------------ */
/* ThermalPost ??non-DOM safety (pure Node: document undefined)         */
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
    expect(() => post.applyPost(new FakeThermalCtx().asCtx(), 0, 0, 1, EFFECTS)).not.toThrow();
  });

  it('applyPost draws the full telemetry HUD inside the safe area without DOM buffers', () => {
    const post = new ThermalPost();
    const fake = new FakeThermalCtx();
    // Local time 65.2 ??0.2s into a 5s window: always between glitch bursts.
    expect(() =>
      post.applyPost(fake.asCtx(), 1280, 720, 65.2, EFFECTS, makeState()),
    ).not.toThrow();

    expect(fake.saveCount).toBeGreaterThan(0);
    expect(fake.saveCount).toBe(fake.restoreCount);
    expect(fake.nonFinite).toBe(0);
    // No offscreen assets without DOM ??no drawImage/patterns/gradients.
    expect(fake.drawImageCalls).toBe(0);
    expect(fake.createPatternCalls).toBe(0);
    expect(fake.gradientCalls).toBe(0);

    const layout = createCameraLayout(1280, 720);
    const texts = fake.texts.map((t) => t.text);
    const has = (prefix: string): boolean => texts.some((t) => t.startsWith(prefix));

    // Concept telemetry blocks, all alive.
    expect(texts).toContain('REC');
    expect(texts).toContain('CAM-02');
    expect(texts).toContain('TIME 00:01:05');
    expect(texts).toContain('IR    LWIR');
    expect(texts).toContain('27/09/2042');
    expect(has('NAV   ')).toBe(true);
    expect(has('PT    ')).toBe(true);
    expect(texts).toContain('FOV   68°');
    expect(texts).toContain('RNG');
    expect(texts.some((t) => /^\[\d+\.\d\]$/.test(t))).toBe(true);
    expect(texts.some((t) => /^NAV \[-?\d+\.\d\]$/.test(t))).toBe(true);
    expect(texts).toContain('TEMP');
    expect(texts).toContain('42°C');
    expect(texts).toContain('18°C');
    expect(texts).toContain('[22.8°C]'); // prep, full hp, no enemies ??heat 0.2
    expect(texts).toContain('METRICS');
    expect(texts).toContain('SPD    0.0 m/s');
    expect(texts).toContain('ALT    124 m');
    expect(texts).toContain('DEST   0');
    expect(texts).toContain('CTRL MODE  PREP');
    expect(texts).toContain('STAB');
    expect(texts).toContain('0.98');
    expect(texts).toContain('DRONE POD');
    expect(texts).toContain(`LAT   ${CAMERA_LAT}`);
    expect(texts).toContain(`LON   ${CAMERA_LON}`);
    expect(texts.some((t) => /^DP    \d+\.\d$/.test(t))).toBe(true);

    // Every HUD text anchor stays inside the safe playfield.
    for (const t of fake.texts) {
      expect(t.x).toBeGreaterThanOrEqual(layout.safe.left);
      expect(t.x).toBeLessThanOrEqual(layout.safe.right);
      expect(t.y).toBeGreaterThanOrEqual(layout.safe.top);
      expect(t.y).toBeLessThanOrEqual(layout.safe.bottom);
      expect(t.y).toBeGreaterThanOrEqual(HUD_TOP_PX);
      expect(t.y).toBeLessThanOrEqual(720 - HUD_BOTTOM_PX);
      expect(['left', 'right']).toContain(t.align);
    }
    for (const a of fake.fillAlphas) {
      expect(a).toBeGreaterThanOrEqual(0);
      expect(a).toBeLessThanOrEqual(1);
    }

    // Telemetry contrast tiers: primary values 0.75??.9, secondary 0.5??.65.
    const isPrimaryText = (s: string): boolean =>
      s === 'REC' ||
      s === 'CAM-02' ||
      s.startsWith('TIME ') ||
      s.startsWith('NAV   ') ||
      s === 'METRICS' ||
      s === 'STAB' ||
      s === 'DRONE POD' ||
      s === '0.98' ||
      /^\[\d+\.\d\]$/.test(s) ||
      /^NAV \[-?\d+\.\d\]$/.test(s) ||
      /^\[\d+\.\d°C\]$/.test(s);
    for (const t of fake.texts) {
      expect(t.alpha).toBeGreaterThanOrEqual(0.5);
      expect(t.alpha).toBeLessThanOrEqual(0.9);
      if (isPrimaryText(t.text)) {
        expect(t.alpha).toBeGreaterThanOrEqual(0.75);
      } else {
        expect(t.alpha).toBeGreaterThanOrEqual(0.5);
        expect(t.alpha).toBeLessThanOrEqual(0.65);
      }
    }
  });

  it('keeps telemetry inside the safe area at 1920×1080 too (after resize)', () => {
    const post = new ThermalPost();
    post.resize(1280, 720, 2);
    const fake = new FakeThermalCtx();
    // 3723.4 ??local 3.4s into its 5s window: safely between bursts.
    post.applyPost(fake.asCtx(), 1920, 1080, 3723.4, EFFECTS, makeState());
    const layout = createCameraLayout(1920, 1080);
    expect(fake.texts.map((t) => t.text)).toContain('TIME 01:02:03');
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
      const readout = fake.texts.map((t) => t.text).filter((s) => /^\[\d+\.\d°C\]$/.test(s));
      expect(readout).toHaveLength(1);
      return readout[0];
    };
    const cold = run(makeState());
    const hotState = makeState({
      phase: 'combat',
      enemies: new Array(20).fill({}).map(() => makeEnemy(6, 5, 1)),
      heatZones: new Array(5).fill({}),
      base: { hp: 30, maxHp: 100, levels: {} },
    });
    const hot = run(hotState);
    expect(parseFloat(hot.slice(1))).toBeGreaterThan(parseFloat(cold.slice(1)));
    expect(hot).toBe(`[${thermalTemperature(sceneHeat(hotState)).toFixed(1)}°C]`);
    expect(cold).toBe(`[${thermalTemperature(sceneHeat(makeState())).toFixed(1)}°C]`);
    // No state ??ambient 0.28 heat.
    expect(run(undefined)).toBe('[24.7°C]');
  });

  it('reducedMotion steadies the REC blink', () => {
    const blinkAt = (t: number, reducedMotion: boolean): number => {
      const post = new ThermalPost();
      const fake = new FakeThermalCtx();
      post.applyPost(fake.asCtx(), 1280, 720, t, { ...EFFECTS, reducedMotion });
      expect(fake.fillAlphas.length).toBeGreaterThan(0);
      return fake.fillAlphas[0]; // REC dot fill
    };
    const blinkOff = blinkAt(0.9, false); // off part of the 1.25s blink cycle
    const blinkOn = blinkAt(0.0, false);
    const steady = blinkAt(0.9, true);
    expect(blinkOff).toBeLessThan(blinkOn);
    expect(steady).toBeCloseTo(0.9, 5);
    expect(steady).toBeGreaterThan(blinkOff);
    const post = new ThermalPost();
    const fake = new FakeThermalCtx();
    expect(() =>
      post.applyPost(fake.asCtx(), 1280, 720, 33.3, { grain: true, shake: false, reducedMotion: true }),
    ).not.toThrow();
    expect(fake.nonFinite).toBe(0);
    expect(fake.saveCount).toBe(fake.restoreCount);
  });

  it('still draws telemetry when grain is disabled', () => {
    const post = new ThermalPost();
    const fake = new FakeThermalCtx();
    post.applyPost(fake.asCtx(), 1280, 720, 5, { grain: false, shake: false, reducedMotion: false });
    const texts = fake.texts.map((t) => t.text);
    expect(texts).toContain('REC');
    expect(texts).toContain('CAM-02');
    expect(texts).toContain('TIME 00:00:05');
    expect(fake.nonFinite).toBe(0);
    expect(fake.saveCount).toBe(fake.restoreCount);
  });

  it('draws letterbox bars + frame even when grain and reducedMotion are off', () => {
    const post = new ThermalPost();
    const fake = new FakeThermalCtx();
    post.applyPost(fake.asCtx(), 1280, 720, 3.0, { grain: false, shake: false, reducedMotion: true });
    const fg = frameGeometry(1280, 720);
    const hasBar = (y: number): boolean =>
      fake.fillRects.some(
        (r) =>
          r.x === 0 &&
          r.y === y &&
          r.w === 1280 &&
          r.h === fg.barHeight &&
          r.alpha === 1 &&
          r.composite === 'source-over' &&
          r.style === '#030303',
      );
    expect(hasBar(0)).toBe(true);
    expect(hasBar(720 - fg.barHeight)).toBe(true);
    // Frame hairline + bracket strokes executed.
    expect(fake.strokeCount).toBeGreaterThanOrEqual(2);
    expect(fake.saveCount).toBe(fake.restoreCount);
  });

  it('skips dense telemetry on narrow viewports without throwing', () => {
    const post = new ThermalPost();
    // Too short for any safe HUD area: no throw, no text.
    const tiny = new FakeThermalCtx();
    expect(() => post.applyPost(tiny.asCtx(), 240, 140, 3.911, EFFECTS, makeState())).not.toThrow();
    expect(tiny.saveCount).toBe(tiny.restoreCount);
    expect(tiny.nonFinite).toBe(0);

    // Narrow but tall enough: compact header only (REC / CAM-02 / TIME).
    const narrow = new FakeThermalCtx();
    expect(() => post.applyPost(narrow.asCtx(), 360, 300, 3.911, EFFECTS, makeState())).not.toThrow();
    const texts = narrow.texts.map((t) => t.text);
    expect(texts).toContain('REC');
    expect(texts).toContain('CAM-02');
    expect(texts.some((t) => t.startsWith('TIME 00:00:03'))).toBe(true);
    expect(texts).not.toContain('METRICS');
    expect(narrow.saveCount).toBe(narrow.restoreCount);
    expect(narrow.nonFinite).toBe(0);
  });

  it('glitch bursts draw bright noise streaks without canvas pixels (non-reduced only)', () => {
    const tMid = midBurstTime(0);
    const run = (reduced: boolean): FakeThermalCtx => {
      const post = new ThermalPost();
      const fake = new FakeThermalCtx();
      post.applyPost(fake.asCtx(), 1280, 720, tMid, { grain: false, shake: false, reducedMotion: reduced });
      return fake;
    };
    const normal = run(false);
    const reduced = run(true);
    const screenStreaks = (f: FakeThermalCtx): number =>
      f.fillRects.filter((r) => r.composite === 'screen' && r.style === '#f6f4ef').length;
    expect(glitchBurst(tMid).active).toBe(true);
    expect(screenStreaks(normal)).toBe(glitchBurst(tMid).bands.length * 2);
    expect(screenStreaks(reduced)).toBe(0);
  });
});

/* ------------------------------------------------------------------ */
/* ThermalPost buffers (scoped fake DOM)                               */
/* ------------------------------------------------------------------ */

describe('ThermalPost buffers (scoped fake DOM)', () => {
  it('resize creates glow + tiny halo + device-res overlay + low-res smudge; beginGlow maps exactly', () => {
    withFakeDocument((doc) => {
      const post = new ThermalPost();
      post.resize(1280, 720, 2);
      expect(doc.canvases).toHaveLength(4);
      const [glow, halo, overlay, smudge] = doc.canvases;
      expect([glow.width, glow.height]).toEqual([320, 180]);
      expect([halo.width, halo.height]).toEqual([80, 45]);
      expect([overlay.width, overlay.height]).toEqual([2560, 1440]);
      expect([smudge.width, smudge.height]).toEqual([SMUDGE_WIDTH, 113]);
      // Single baked overlay: softened scanlines + vignette + edge darkening
      // + 7 fog patches + 4 soot mottle patches + 2 smoke bands = 16 gradients.
      expect(overlay.ctx.gradientCalls).toBe(16);
      expect(overlay.ctx.gradients).toHaveLength(16);
      const gradientFill = overlay.ctx.fillRects.filter((r) => r.style === null && !r.isPattern);
      expect(gradientFill.length).toBe(16);
      // Every overlay gradient stop is neutral warm (r ??g ??b), never blue.
      let hazeStops = 0;
      for (const gr of overlay.ctx.gradients) {
        expect(gr.stops.length).toBeGreaterThanOrEqual(2);
        for (const s of gr.stops) {
          const c = parseRgba(s.color);
          expect(c).not.toBeNull();
          expect(c!.r).toBeGreaterThanOrEqual(c!.g);
          expect(c!.g).toBeGreaterThanOrEqual(c!.b);
          expect(c!.a).toBeGreaterThanOrEqual(0);
          expect(c!.a).toBeLessThanOrEqual(0.6);
          if (c!.r === 152 && c!.g === 146 && c!.b === 136) hazeStops += 1;
        }
      }
      expect(hazeStops).toBeGreaterThan(10);
      // Reduced flat warm-gray haze lift baked across the whole overlay.
      expect(
        overlay.ctx.fillRects.some(
          (r) =>
            r.style === 'rgba(152,146,136,0.085)' &&
            r.x === 0 &&
            r.y === 0 &&
            r.w === 2560 &&
            r.h === 1440,
        ),
      ).toBe(true);

      // Smudge canvas: warm-gray wisps + dark soot smudges + faint scratches.
      expect(smudge.ctx.gradientCalls).toBeGreaterThanOrEqual(10);
      let wispStops = 0;
      let sootStops = 0;
      for (const gr of smudge.ctx.gradients) {
        expect(gr.stops.length).toBeGreaterThanOrEqual(3);
        for (const s of gr.stops) {
          const c = parseRgba(s.color);
          expect(c).not.toBeNull();
          expect(c!.r).toBeGreaterThanOrEqual(c!.g);
          expect(c!.g).toBeGreaterThanOrEqual(c!.b);
          expect(c!.a).toBeGreaterThanOrEqual(0);
          expect(c!.a).toBeLessThanOrEqual(0.3);
          if (c!.r === 168 || c!.r === 152) wispStops += 1;
          if (c!.r === 14) sootStops += 1;
        }
      }
      expect(wispStops).toBeGreaterThanOrEqual(10);
      expect(sootStops).toBeGreaterThanOrEqual(6);
      // Faint scratches (stroked lines) and dust specks, all warm neutral.
      expect(smudge.ctx.strokeCount).toBeGreaterThanOrEqual(20);
      for (const ss of smudge.ctx.strokeStyles) {
        const c = parseRgba(ss);
        expect(c).not.toBeNull();
        expect(c!.r).toBeGreaterThanOrEqual(c!.g);
        expect(c!.g).toBeGreaterThanOrEqual(c!.b);
        expect(c!.a).toBeGreaterThan(0);
        expect(c!.a).toBeLessThanOrEqual(0.2);
      }
      const smudgeRects = smudge.ctx.fillRects.filter((r) => r.style !== null);
      expect(smudgeRects.length).toBeGreaterThanOrEqual(30);
      for (const r of smudgeRects) {
        const c = parseRgba(r.style ?? '');
        expect(c).not.toBeNull();
        expect(c!.r).toBeGreaterThanOrEqual(c!.g);
        expect(c!.g).toBeGreaterThanOrEqual(c!.b);
      }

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

      expect(post.beginGlow()).toBe(g);
      expect(gctx.clearRects).toHaveLength(2);
      expect(doc.canvases).toHaveLength(4);
      expect(overlay.ctx.gradientCalls).toBe(16);
      expect(smudge.ctx.gradientCalls).toBeGreaterThanOrEqual(10);
      post.dispose();
    });
  });

  it('clamps dpr to 2, caches repeated resize, and dispose releases all buffers', () => {
    withFakeDocument((doc) => {
      const post = new ThermalPost();
      post.resize(1920, 1080, 3); // dpr clamped to 2
      expect(doc.canvases).toHaveLength(4);
      const [glow, halo, overlay, smudge] = doc.canvases;
      expect([glow.width, glow.height]).toEqual([480, 270]);
      expect([halo.width, halo.height]).toEqual([120, 68]);
      expect([overlay.width, overlay.height]).toEqual([3840, 2160]);
      expect([smudge.width, smudge.height]).toEqual([SMUDGE_WIDTH, 113]);
      const g = post.beginGlow() as unknown as FakeThermalCtx;
      expect(g.transforms[g.transforms.length - 1]).toEqual([0.25, 0, 0, 0.25, 0, 0]);

      const overlayGradients = overlay.ctx.gradientCalls;
      const smudgeGradients = smudge.ctx.gradientCalls;
      post.resize(1920, 1080, 2); // identical effective args ??cached
      expect(doc.canvases).toHaveLength(4);
      expect(overlay.ctx.gradientCalls).toBe(overlayGradients);
      expect(overlayGradients).toBe(16);
      expect(smudge.ctx.gradientCalls).toBe(smudgeGradients);

      post.dispose();
      expect(glow.width).toBe(0);
      expect(halo.width).toBe(0);
      expect(overlay.width).toBe(0);
      expect(smudge.width).toBe(0);
      expect(post.beginGlow()).toBeNull();
    });
  });

  it('rebuilds the smudge layer only when its low-res dimensions change', () => {
    withFakeDocument((doc) => {
      const post = new ThermalPost();
      post.resize(1280, 720, 1);
      const firstSmudge = doc.canvases[3];
      expect([firstSmudge.width, firstSmudge.height]).toEqual([SMUDGE_WIDTH, 113]);
      const firstGradients = firstSmudge.ctx.gradientCalls;

      // Same CSS size, dpr change: glow/halo/smudge are reused; only the
      // device-res overlay is rebuilt.
      post.resize(1280, 720, 2);
      expect(doc.canvases).toHaveLength(5);
      const keptSmudge = doc.canvases[3];
      expect(keptSmudge).toBe(firstSmudge);
      expect(keptSmudge.width).toBe(SMUDGE_WIDTH);
      expect(keptSmudge.ctx.gradientCalls).toBe(firstGradients);

      // New aspect ??different smudge height ??rebuilt & repainted.
      post.resize(1024, 768, 1);
      const lastSmudge = doc.canvases[doc.canvases.length - 1];
      expect(lastSmudge).not.toBe(firstSmudge);
      expect(firstSmudge.width).toBe(0);
      expect([lastSmudge.width, lastSmudge.height]).toEqual([SMUDGE_WIDTH, 150]);
      expect(lastSmudge.ctx.gradientCalls).toBeGreaterThanOrEqual(10);
      post.dispose();
    });
  });

  it('beginGlow mapping is exact for non-divisible viewports (1366×768)', () => {
    withFakeDocument((doc) => {
      const post = new ThermalPost();
      post.resize(1366, 768, 1);
      const glow = doc.canvases[0];
      const halo = doc.canvases[1];
      expect([glow.width, glow.height]).toEqual([342, 192]);
      expect([halo.width, halo.height]).toEqual([86, 48]);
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

  it('compositeGlow downsamples glow→alo then emits three screen passes (tight/spread/halo) and restores state', () => {
    withFakeDocument((doc) => {
      const post = new ThermalPost();
      post.resize(1280, 720, 1);
      const [glow, halo] = doc.canvases;
      const main = new FakeThermalCtx();
      main.fillStyle = '#123456';
      main.globalAlpha = 0.7;
      main.globalCompositeOperation = 'multiply';

      // Record order across halo-ctx downsample + main-ctx passes.
      const order: string[] = [];
      const haloDraw = halo.ctx.drawImage.bind(halo.ctx);
      halo.ctx.drawImage = (...args: unknown[]): void => {
        order.push('halo-downsample');
        haloDraw(...args);
      };
      const mainDraw = main.drawImage.bind(main);
      main.drawImage = (...args: unknown[]): void => {
        order.push(args[0] === glow ? 'glow' : args[0] === halo ? 'halo' : 'other');
        mainDraw(...args);
      };

      post.compositeGlow(main.asCtx(), 1);

      expect(order).toEqual(['halo-downsample', 'glow', 'glow', 'halo']);
      // Tiny halo buffer: glowCanvas 320×180 downsampled to 80×45 (bilinear).
      expect(halo.ctx.drawImageOps).toHaveLength(1);
      const down = halo.ctx.drawImageOps[0];
      expect(down.source).toBe(glow);
      expect(down.composite).toBe('source-over');
      expect(down.alpha).toBe(1);
      expect(down.smoothing).toBe(true);
      expect(down.args).toEqual([0, 0, 320, 180, 0, 0, 80, 45]);
      expect(halo.ctx.clearRects[halo.ctx.clearRects.length - 1]).toEqual([0, 0, 80, 45]);
      expect(halo.ctx.saveCount).toBe(halo.ctx.restoreCount);
      expect(halo.ctx.globalAlpha).toBe(1);
      expect(halo.ctx.globalCompositeOperation).toBe('source-over');

      expect(main.drawImageOps).toHaveLength(3);
      for (const op of main.drawImageOps) {
        expect(op.composite).toBe('screen');
        expect(op.composite).not.toBe('lighter');
        expect(op.alpha).toBeGreaterThan(0);
        expect(op.alpha).toBeLessThanOrEqual(1);
        expect(op.smoothing).toBe(true);
      }
      expect(main.drawImageOps[0].alpha).toBeCloseTo(BLOOM_TIGHT_ALPHA, 12);
      expect(main.drawImageOps[0].alpha).toBeCloseTo(0.72, 12);
      expect(main.drawImageOps[1].alpha).toBeCloseTo(BLOOM_SPREAD_ALPHA, 12);
      expect(main.drawImageOps[1].alpha).toBeCloseTo(0.34, 12);
      expect(main.drawImageOps[2].alpha).toBeCloseTo(BLOOM_HALATION_ALPHA, 12);
      expect(main.drawImageOps[2].alpha).toBeGreaterThanOrEqual(0.18);
      expect(main.drawImageOps[2].alpha).toBeLessThanOrEqual(0.26);
      // Pass 1 tight at native mapping; pass 2 spread; pass 3 wide halo full-view.
      const [glowW, glowH] = [glow.width, glow.height];
      expect(main.drawImageOps[0].source).toBe(glow);
      expect(main.drawImageOps[0].args).toEqual([0, 0, glowW, glowH, 0, 0, 1280, 720]);
      const spread = bloomSpreadPx(1280);
      expect(main.drawImageOps[1].source).toBe(glow);
      expect(main.drawImageOps[1].args[4]).toBeCloseTo(-spread, 12);
      expect(main.drawImageOps[1].args[5]).toBeCloseTo(-spread, 12);
      expect(main.drawImageOps[1].args[6]).toBeCloseTo(1280 + spread * 2, 12);
      expect(main.drawImageOps[1].args[7]).toBeCloseTo(720 + spread * 2, 12);
      // Pass 3 uses the tiny halo buffer upscaled full-view (not stretched glow).
      expect(main.drawImageOps[2].source).toBe(halo);
      expect(main.drawImageOps[2].args).toEqual([0, 0, 80, 45, 0, 0, 1280, 720]);
      expect(main.drawImageOps[2].args).not.toEqual([
        -bloomHalationPx(1280),
        -bloomHalationPx(1280),
        1280 + bloomHalationPx(1280) * 2,
        720 + bloomHalationPx(1280) * 2,
      ]);

      // Opacity / composite / fill restored after the passes.
      expect(main.saveCount).toBe(main.restoreCount);
      expect(main.globalCompositeOperation).toBe('multiply');
      expect(main.globalAlpha).toBe(0.7);
      expect(main.fillStyle).toBe('#123456');

      // Strength 0.62 (renderer value) scales all three screen passes.
      const main2 = new FakeThermalCtx();
      post.compositeGlow(main2.asCtx(), 0.62);
      expect(halo.ctx.drawImageOps).toHaveLength(2);
      expect(main2.drawImageOps).toHaveLength(3);
      expect(main2.drawImageOps.every((o) => o.composite === 'screen')).toBe(true);
      expect(main2.drawImageOps[0].alpha).toBeCloseTo(0.4464, 12);
      expect(main2.drawImageOps[1].alpha).toBeCloseTo(0.34 * 0.62, 12);
      expect(main2.drawImageOps[2].alpha).toBeCloseTo(BLOOM_HALATION_ALPHA * 0.62, 12);
      expect(main2.drawImageOps[2].alpha).toBeCloseTo(0.1364, 12);
      expect(main2.drawImageOps[2].source).toBe(halo);
      expect(main2.saveCount).toBe(main2.restoreCount);
      expect(halo.ctx.saveCount).toBe(halo.ctx.restoreCount);
      post.dispose();
    });
  });

  it('compositeGlow falls back safely if the halo downsample fails', () => {
    withFakeDocument((doc) => {
      const post = new ThermalPost();
      post.resize(1280, 720, 1);
      const [glow, halo] = doc.canvases;
      halo.ctx.failDrawImageAt = 1;
      const main = new FakeThermalCtx();
      main.globalCompositeOperation = 'multiply';
      expect(() => post.compositeGlow(main.asCtx(), 1)).not.toThrow();
      // Main still draws 3 screen passes; pass 3 falls back to stretched glow.
      expect(main.drawImageOps).toHaveLength(3);
      expect(main.drawImageOps.every((o) => o.composite === 'screen')).toBe(true);
      expect(main.drawImageOps[2].source).toBe(glow);
      const haloPx = bloomHalationPx(1280);
      expect(main.drawImageOps[2].args[4]).toBeCloseTo(-haloPx, 12);
      expect(main.drawImageOps[2].args[5]).toBeCloseTo(-haloPx, 12);
      expect(main.drawImageOps[2].args[6]).toBeCloseTo(1280 + haloPx * 2, 12);
      expect(main.drawImageOps[2].args[7]).toBeCloseTo(720 + haloPx * 2, 12);
      expect(main.saveCount).toBe(main.restoreCount);
      expect(main.globalCompositeOperation).toBe('multiply');
      expect(halo.ctx.saveCount).toBe(halo.ctx.restoreCount);
      post.dispose();
    });
  });

  it('compositeGlow: strength ??0 / no buffer is a no-op, huge strength clamps', () => {
    withFakeDocument((doc) => {
      const post = new ThermalPost();
      post.resize(1280, 720, 1);
      const [, halo] = doc.canvases;
      for (const s of [0, -0.5, -100, Number.NEGATIVE_INFINITY]) {
        const main = new FakeThermalCtx();
        post.compositeGlow(main.asCtx(), s);
        expect(main.drawImageCalls).toBe(0);
        expect(main.saveCount).toBe(0);
        expect(main.calls).toHaveLength(0);
      }
      // Strength 0 never even touches the halo buffer.
      expect(halo.ctx.drawImageCalls).toBe(0);
      for (const s of [5, 1e9, Number.POSITIVE_INFINITY, Number.NaN]) {
        const main = new FakeThermalCtx();
        post.compositeGlow(main.asCtx(), s);
        expect(main.drawImageCalls).toBe(3);
        expect(main.drawImageOps[0].alpha).toBeCloseTo(0.72, 12);
        expect(main.drawImageOps[1].alpha).toBeCloseTo(BLOOM_SPREAD_ALPHA, 12);
        expect(main.drawImageOps[2].alpha).toBeCloseTo(BLOOM_HALATION_ALPHA, 12);
        expect(main.drawImageOps.every((o) => o.composite === 'screen')).toBe(true);
        expect(main.drawImageOps[2].source).toBe(halo);
        expect(main.saveCount).toBe(main.restoreCount);
      }
      const fresh = new ThermalPost();
      const main = new FakeThermalCtx();
      fresh.compositeGlow(main.asCtx(), 1);
      expect(main.drawImageCalls).toBe(0);
      post.dispose();
    });
  });

  it('compositeGlow restores ctx state if drawImage throws mid-pass', () => {
    withFakeDocument((doc) => {
      const post = new ThermalPost();
      post.resize(1280, 720, 1);
      const [, halo] = doc.canvases;
      const main = new FakeThermalCtx();
      main.globalCompositeOperation = 'multiply';
      main.globalAlpha = 0.7;
      main.failDrawImageAt = 2;
      expect(() => post.compositeGlow(main.asCtx(), 1)).not.toThrow();
      expect(main.saveCount).toBe(1);
      expect(main.restoreCount).toBe(1);
      expect(main.globalCompositeOperation).toBe('multiply');
      expect(main.globalAlpha).toBe(0.7);
      expect(halo.ctx.saveCount).toBe(halo.ctx.restoreCount);
      post.dispose();
    });
  });

  it('applyPost: smudge ??dual-scale cached grain ??single overlay per frame, no per-frame assets', () => {
    withFakeDocument((doc) => {
      const post = new ThermalPost();
      post.resize(1280, 720, 2);
      const glow = doc.canvases[0];
      const halo = doc.canvases[1];
      const overlay = doc.canvases[2];
      const smudge = doc.canvases[3];
      expect(overlay.ctx.gradientCalls).toBe(16);
      const smudgeGradients = smudge.ctx.gradientCalls;

      const main = new FakeThermalCtx();
      // 3.0s ??local 3.0s into the 5s window: always between glitch bursts.
      post.applyPost(main.asCtx(), 1280, 720, 3.0, EFFECTS, makeState());

      // Two drawImages per quiet applyPost: smudge layer then the cached overlay.
      expect(main.drawImageCalls).toBe(2);
      expect(main.drawImageOps).toHaveLength(2);
      const overX = 1280 * SMUDGE_OVERSCAN_X;
      const overY = 720 * SMUDGE_OVERSCAN_X;
      const drift = smudgeDrift(3.0, false, 1280, 720);
      expect(main.drawImageOps[0].source).toBe(smudge);
      expect(main.drawImageOps[0].composite).toBe('source-over');
      expect(main.drawImageOps[0].alpha).toBeCloseTo(SMUDGE_ALPHA, 12);
      expect(main.drawImageOps[0].alpha).toBeGreaterThanOrEqual(0.22);
      expect(main.drawImageOps[0].alpha).toBeLessThanOrEqual(0.42);
      expect(main.drawImageOps[0].smoothing).toBe(true);
      expect(main.drawImageOps[0].args[0]).toBe(0);
      expect(main.drawImageOps[0].args[1]).toBe(0);
      expect(main.drawImageOps[0].args[2]).toBe(smudge.width);
      expect(main.drawImageOps[0].args[3]).toBe(smudge.height);
      expect(main.drawImageOps[0].args[4]).toBeCloseTo(-overX + drift.dx, 9);
      expect(main.drawImageOps[0].args[5]).toBeCloseTo(-overY + drift.dy, 9);
      expect(main.drawImageOps[0].args[6]).toBeCloseTo(1280 + overX * 2, 9);
      expect(main.drawImageOps[0].args[7]).toBeCloseTo(720 + overY * 2, 9);

      expect(main.drawImageOps[1].source).toBe(overlay);
      expect(main.drawImageOps[1].composite).toBe('source-over');
      expect(main.drawImageOps[1].args).toEqual([0, 0, 2560, 1440, 0, 0, 2560, 1440]);

      // Order: smudge drawImage ??grain pattern fills ??overlay drawImage.
      const firstDraw = main.calls.indexOf('drawImage');
      const lastDraw = main.calls.lastIndexOf('drawImage');
      expect(firstDraw).toBeGreaterThanOrEqual(0);
      expect(lastDraw).toBeGreaterThan(firstDraw);
      const betweenDraws = main.calls.slice(firstDraw + 1, lastDraw);
      expect(betweenDraws.filter((c) => c === 'fillRect').length).toBeGreaterThanOrEqual(2);
      expect(main.patternFills).toBe(2);
      expect(main.fillRects.some((r) => r.isPattern)).toBe(true);

      // 4 tiles: 192px, fine 1px specks + coarse 2??px clumps + short streaks.
      expect(doc.canvases).toHaveLength(4 + GRAIN_TILE_COUNT);
      const tiles = doc.canvases.slice(4);
      expect(tiles).toHaveLength(4);
      const tileArea = GRAIN_TILE_SIZE * GRAIN_TILE_SIZE;
      const expectedTileRects =
        GRAIN_SPECKS_PER_TILE +
        GRAIN_STREAKS_PER_TILE +
        GRAIN_COARSE_CLUMPS_PER_TILE +
        GRAIN_COARSE_STREAKS_PER_TILE;
      for (const tile of tiles) {
        expect([tile.width, tile.height]).toEqual([GRAIN_TILE_SIZE, GRAIN_TILE_SIZE]);
        expect(tile.ctx.fillRects.length).toBe(expectedTileRects);
        const specks = tile.ctx.fillRects.slice(0, GRAIN_SPECKS_PER_TILE);
        const streaks = tile.ctx.fillRects.slice(
          GRAIN_SPECKS_PER_TILE,
          GRAIN_SPECKS_PER_TILE + GRAIN_STREAKS_PER_TILE,
        );
        const coarseStart = GRAIN_SPECKS_PER_TILE + GRAIN_STREAKS_PER_TILE;
        const clumps = tile.ctx.fillRects.slice(coarseStart, coarseStart + GRAIN_COARSE_CLUMPS_PER_TILE);
        const coarseStreaks = tile.ctx.fillRects.slice(coarseStart + GRAIN_COARSE_CLUMPS_PER_TILE);
        expect(clumps).toHaveLength(GRAIN_COARSE_CLUMPS_PER_TILE);
        expect(coarseStreaks).toHaveLength(GRAIN_COARSE_STREAKS_PER_TILE);

        let lightCount = 0;
        let darkCount = 0;
        let onePx = 0;
        let bigPx = 0;
        let alphaArea = 0;
        let area = 0;
        for (const r of specks) {
          const c = parseRgba(r.style ?? '');
          expect(c).not.toBeNull();
          // Warm white (246,244,239) or warm black (5,5,5): r ??g ??b, never blue.
          expect(c!.r).toBeGreaterThanOrEqual(c!.g);
          expect(c!.g).toBeGreaterThanOrEqual(c!.b);
          if (r.w === 1 && r.h === 1) onePx += 1;
          else bigPx += 1;
          if (c!.r === 246) {
            lightCount += 1;
            expect(c!.a).toBeGreaterThanOrEqual(0.0349);
            expect(c!.a).toBeLessThanOrEqual(0.1001);
          } else {
            darkCount += 1;
            expect(c!.r).toBe(5);
            expect(c!.a).toBeGreaterThanOrEqual(0.0399);
            expect(c!.a).toBeLessThanOrEqual(0.1101);
          }
          alphaArea += c!.a * r.w * r.h;
          area += r.w * r.h;
        }
        expect(lightCount).toBeGreaterThan(0);
        expect(darkCount).toBeGreaterThan(0);
        expect(lightCount + darkCount).toBe(GRAIN_SPECKS_PER_TILE);
        // Mostly 1px specks, only a few 2px / 3px.
        expect(onePx / GRAIN_SPECKS_PER_TILE).toBeGreaterThan(0.85);
        expect(bigPx / GRAIN_SPECKS_PER_TILE).toBeLessThan(0.15);
        // Coverage ~6% of the tile with a low mean alpha (~0.05).
        expect(area / tileArea).toBeGreaterThan(0.035);
        expect(area / tileArea).toBeLessThan(0.12);
        const energy = alphaArea / tileArea;
        expect(energy).toBeGreaterThan(0.002);
        expect(energy).toBeLessThan(0.009);
        expect(energy * GRAIN_FINE_ALPHA).toBeLessThan(0.008);
        // Streaks are faint, thin and short.
        for (const r of streaks) {
          const c = parseRgba(r.style ?? '');
          expect(c).not.toBeNull();
          expect(c!.a).toBeGreaterThan(0);
          expect(c!.a).toBeLessThanOrEqual(0.051);
          expect(r.h).toBe(1);
          expect(r.w).toBeLessThanOrEqual(7);
        }

        // Coarse clumps: 2??px blobs, low alpha, mix of light/dark.
        let coarseLight = 0;
        let coarseDark = 0;
        let coarseArea = 0;
        let coarseAlphaArea = 0;
        for (const r of clumps) {
          expect(r.w).toBeGreaterThanOrEqual(GRAIN_COARSE_MIN_PX);
          expect(r.w).toBeLessThanOrEqual(GRAIN_COARSE_MAX_PX);
          expect(r.h).toBeGreaterThanOrEqual(GRAIN_COARSE_MIN_PX);
          expect(r.h).toBeLessThanOrEqual(GRAIN_COARSE_MAX_PX);
          const c = parseRgba(r.style ?? '');
          expect(c).not.toBeNull();
          expect(c!.r).toBeGreaterThanOrEqual(c!.g);
          expect(c!.g).toBeGreaterThanOrEqual(c!.b);
          if (c!.r === 246) {
            coarseLight += 1;
            expect(c!.a).toBeGreaterThanOrEqual(GRAIN_COARSE_LIGHT_MIN_ALPHA - 0.0005);
            expect(c!.a).toBeLessThanOrEqual(GRAIN_COARSE_LIGHT_MAX_ALPHA + 0.0005);
          } else {
            coarseDark += 1;
            expect(c!.r).toBe(5);
            expect(c!.a).toBeGreaterThanOrEqual(GRAIN_COARSE_DARK_MIN_ALPHA - 0.0005);
            expect(c!.a).toBeLessThanOrEqual(GRAIN_COARSE_DARK_MAX_ALPHA + 0.0005);
          }
          coarseArea += r.w * r.h;
          coarseAlphaArea += c!.a * r.w * r.h;
        }
        expect(coarseLight).toBeGreaterThan(0);
        expect(coarseDark).toBeGreaterThan(0);
        // Light/dark split follows GRAIN_COARSE_LIGHT_RATIO (shadows/midtones gritty).
        expect(coarseLight / GRAIN_COARSE_CLUMPS_PER_TILE).toBeGreaterThan(
          GRAIN_COARSE_LIGHT_RATIO - 0.1,
        );
        expect(coarseLight / GRAIN_COARSE_CLUMPS_PER_TILE).toBeLessThan(
          GRAIN_COARSE_LIGHT_RATIO + 0.1,
        );
        // Coarse coverage is a substantial share of total grain coverage.
        expect(coarseArea / tileArea).toBeGreaterThan(0.06);
        expect(coarseArea / tileArea).toBeLessThan(0.18);
        expect(coarseArea / (coarseArea + area)).toBeGreaterThan(0.35);
        expect(coarseArea / (coarseArea + area)).toBeLessThan(0.78);
        const coarseEnergy = coarseAlphaArea / tileArea;
        expect(coarseEnergy).toBeGreaterThan(0.003);
        expect(coarseEnergy).toBeLessThan(0.011);
        // Coarse streaks: occasional short faint streaks (4??2px, 1??px thick).
        for (const r of coarseStreaks) {
          const c = parseRgba(r.style ?? '');
          expect(c).not.toBeNull();
          expect(c!.r).toBeGreaterThanOrEqual(c!.g);
          expect(c!.g).toBeGreaterThanOrEqual(c!.b);
          expect(c!.a).toBeGreaterThan(0);
          expect(c!.a).toBeLessThanOrEqual(0.056);
          expect(r.w).toBeGreaterThanOrEqual(4);
          expect(r.w).toBeLessThanOrEqual(12);
          expect(r.h).toBeGreaterThanOrEqual(1);
          expect(r.h).toBeLessThanOrEqual(2);
        }
      }

      // Cached patterns (4) + two grain pattern fills for this frame:
      // combined fine+coarse source-over ??0.95, subtle screen shimmer ??0.20.
      expect(main.createPatternCalls).toBe(4);
      expect(main.patternFills).toBe(2);
      const grainFills = main.fillRects.filter((r) => r.isPattern);
      expect(grainFills).toHaveLength(2);
      expect(grainFills[0].composite).toBe('source-over');
      expect(grainFills[1].composite).toBe('screen');
      expect(grainFills[0].alpha).toBeCloseTo(GRAIN_FINE_ALPHA, 6);
      expect(grainFills[0].alpha).toBeLessThanOrEqual(1);
      expect(grainFills[1].alpha).toBeCloseTo(GRAIN_SHIMMER_ALPHA, 6);
      expect(grainFills[1].alpha).toBeLessThanOrEqual(0.26);
      expect(overlay.ctx.gradientCalls).toBe(16);
      expect(smudge.ctx.gradientCalls).toBe(smudgeGradients);
      expect(main.saveCount).toBe(main.restoreCount);

      // Later frames reuse every cached asset (no per-frame gradient/pattern).
      for (let i = 1; i <= 4; i += 1) {
        post.applyPost(main.asCtx(), 1280, 720, 3.0 + i * 0.25, EFFECTS, makeState());
      }
      expect(main.drawImageCalls).toBe(10); // smudge + overlay per frame
      expect(main.patternFills).toBe(10); // two grain fills per frame
      expect(main.createPatternCalls).toBe(4); // patterns cached
      expect(overlay.ctx.gradientCalls).toBe(16); // gradients baked once
      expect(smudge.ctx.gradientCalls).toBe(smudgeGradients); // painted once
      expect(doc.canvases).toHaveLength(4 + GRAIN_TILE_COUNT); // no new buffers
      expect(main.saveCount).toBe(main.restoreCount);
      expect(main.nonFinite).toBe(0);
      expect(glow.width).toBe(320);
      expect(halo.width).toBe(80);
      post.dispose();
    });
  });

  it('grain only when effects.grain: disabled ??zero grain fills, smudge+overlay still drawn', () => {
    withFakeDocument((doc) => {
      const post = new ThermalPost();
      post.resize(1280, 720, 1);
      const main = new FakeThermalCtx();
      post.applyPost(main.asCtx(), 1280, 720, 3.0, { grain: false, shake: false, reducedMotion: false });
      expect(main.drawImageCalls).toBe(2); // smudge + overlay
      expect(main.patternFills).toBe(0);
      expect(main.createPatternCalls).toBe(0);
      expect(doc.canvases).toHaveLength(4); // glow + halo + overlay + smudge, no noise tiles

      // Toggle grain on: tiles/patterns build lazily, two grain fills.
      post.applyPost(main.asCtx(), 1280, 720, 3.25, { grain: true, shake: false, reducedMotion: false });
      expect(main.drawImageCalls).toBe(4);
      expect(main.patternFills).toBe(2);
      expect(main.createPatternCalls).toBe(4);
      expect(doc.canvases).toHaveLength(4 + GRAIN_TILE_COUNT);

      // Toggle grain off again: no additional grain fill, smudge+overlay still drawn.
      post.applyPost(main.asCtx(), 1280, 720, 3.5, { grain: false, shake: false, reducedMotion: false });
      expect(main.drawImageCalls).toBe(6);
      expect(main.patternFills).toBe(2);
      expect(main.saveCount).toBe(main.restoreCount);
      post.dispose();
    });
  });

  it('reducedMotion lowers grain alpha, keeps smudge static/low, uses slower grain plan', () => {
    withFakeDocument((doc) => {
      const post = new ThermalPost();
      post.resize(1280, 720, 1);
      const smudge = doc.canvases[3];
      const normal = new FakeThermalCtx();
      const reduced = new FakeThermalCtx();
      post.applyPost(normal.asCtx(), 1280, 720, 3.0, EFFECTS, makeState());
      post.applyPost(reduced.asCtx(), 1280, 720, 3.0, { ...EFFECTS, reducedMotion: true }, makeState());
      const nf = normal.fillRects.filter((r) => r.isPattern);
      const rf = reduced.fillRects.filter((r) => r.isPattern);
      expect(nf).toHaveLength(2);
      expect(rf).toHaveLength(2);
      expect(rf[0].alpha).toBeLessThan(nf[0].alpha);
      expect(rf[1].alpha).toBeLessThan(nf[1].alpha);
      // Smudge layer: lower alpha and zero drift under reducedMotion.
      const nSm = normal.drawImageOps.find((o) => o.source === smudge);
      const rSm = reduced.drawImageOps.find((o) => o.source === smudge);
      expect(nSm).toBeDefined();
      expect(rSm).toBeDefined();
      expect(rSm!.alpha).toBeCloseTo(SMUDGE_REDUCED_ALPHA, 12);
      expect(rSm!.alpha).toBeLessThan(nSm!.alpha);
      expect(rSm!.alpha).toBeGreaterThanOrEqual(0.18);
      const overX = 1280 * SMUDGE_OVERSCAN_X;
      const overY = 720 * SMUDGE_OVERSCAN_X;
      expect(rSm!.args[4]).toBeCloseTo(-overX, 12);
      expect(rSm!.args[5]).toBeCloseTo(-overY, 12);
      const nDrift = smudgeDrift(3.0, false, 1280, 720);
      expect(nSm!.args[4]).toBeCloseTo(-overX + nDrift.dx, 9);
      expect(nSm!.args[5]).toBeCloseTo(-overY + nDrift.dy, 9);

      // No glitch tearing can occur under reducedMotion even at a burst time.
      const tMid = midBurstTime(1);
      const reducedMid = new FakeThermalCtx();
      reducedMid.canvas = { width: 1280, height: 720 };
      post.applyPost(reducedMid.asCtx(), 1280, 720, tMid, { ...EFFECTS, reducedMotion: true }, makeState());
      const tearOps = reducedMid.drawImageOps.filter((o) => o.source === reducedMid.canvas);
      expect(tearOps).toHaveLength(0);
      expect(reducedMid.drawImageCalls).toBe(2); // smudge + overlay only
      post.dispose();
    });
  });

  it('glitch burst tears strips from ctx.canvas, draws streaks, and restores state', () => {
    withFakeDocument((doc) => {
      const post = new ThermalPost();
      post.resize(1280, 720, 1);
      const overlay = doc.canvases[2];
      const smudge = doc.canvases[3];
      const tMid = midBurstTime(2);
      const burst = glitchBurst(tMid, false, 1280, 720);
      expect(burst.active).toBe(true);
      expect(burst.bands.length).toBeGreaterThanOrEqual(2);

      const main = new FakeThermalCtx();
      main.canvas = { width: 1280, height: 720 };
      main.globalCompositeOperation = 'multiply';
      main.globalAlpha = 0.6;
      main.fillStyle = '#123456';
      post.applyPost(main.asCtx(), 1280, 720, tMid, { grain: false, shake: false, reducedMotion: false }, makeState());

      // Smudge + overlay drawn once each + one tearing drawImage per band, sourced from canvas.
      const tearOps = main.drawImageOps.filter((o) => o.source === main.canvas);
      expect(tearOps).toHaveLength(burst.bands.length);
      expect(main.drawImageOps.filter((o) => o.source === overlay)).toHaveLength(1);
      expect(main.drawImageOps.filter((o) => o.source === smudge)).toHaveLength(1);
      expect(main.drawImageCalls).toBe(burst.bands.length + 2);
      // Smudge drawn first, then tearing, then the cached overlay on top.
      const overlayIdx = main.drawImageOps.findIndex((o) => o.source === overlay);
      const firstTearIdx = main.drawImageOps.findIndex((o) => o.source === main.canvas);
      let lastTearIdx = -1;
      for (let i = 0; i < main.drawImageOps.length; i += 1) {
        if (main.drawImageOps[i].source === main.canvas) lastTearIdx = i;
      }
      expect(main.drawImageOps[0].source).toBe(smudge);
      expect(firstTearIdx).toBeGreaterThan(0);
      expect(overlayIdx).toBeGreaterThan(lastTearIdx);
      for (const op of tearOps) {
        expect(op.composite).toBe('source-over');
        expect(op.args).toHaveLength(8);
        for (const n of op.args) expect(Number.isFinite(n)).toBe(true);
      }
      // Bright noise streaks drawn with 'screen' at device scale.
      const streaks = main.fillRects.filter((r) => r.composite === 'screen' && r.style === '#f6f4ef');
      expect(streaks.length).toBe(burst.bands.length * 2);
      for (const s of streaks) {
        expect(s.alpha).toBeGreaterThan(0);
        expect(s.alpha).toBeLessThanOrEqual(1);
        expect(s.x).toBeGreaterThanOrEqual(0);
        expect(s.x + s.w).toBeLessThanOrEqual(1280);
      }
      // Device-px identity transform used for tearing, then state fully restored.
      expect(main.transforms[main.transforms.length - 1]).toEqual([1, 0, 0, 1, 0, 0]);
      expect(main.saveCount).toBe(main.restoreCount);
      expect(main.globalCompositeOperation).toBe('multiply');
      expect(main.globalAlpha).toBe(0.6);
      expect(main.fillStyle).toBe('#123456');

      // Same time but reducedMotion ??no tearing, no streaks.
      const quiet = new FakeThermalCtx();
      quiet.canvas = { width: 1280, height: 720 };
      post.applyPost(quiet.asCtx(), 1280, 720, tMid, { grain: false, shake: false, reducedMotion: true }, makeState());
      expect(quiet.drawImageOps.filter((o) => o.source === quiet.canvas)).toHaveLength(0);
      expect(quiet.fillRects.filter((r) => r.composite === 'screen')).toHaveLength(0);
      expect(quiet.drawImageCalls).toBe(2); // smudge + overlay
      post.dispose();
    });
  });

  it('reset clears the glow buffer; dispose releases all buffers and disables composite', () => {
    withFakeDocument((doc) => {
      const post = new ThermalPost();
      post.resize(1280, 720, 1);
      const glow = doc.canvases[0];
      const halo = doc.canvases[1];
      const overlay = doc.canvases[2];
      const smudge = doc.canvases[3];
      post.beginGlow();
      const clearsBefore = glow.ctx.clearRects.length;
      post.reset();
      expect(glow.ctx.clearRects.length).toBe(clearsBefore + 1);
      expect(glow.ctx.clearRects[glow.ctx.clearRects.length - 1]).toEqual([0, 0, 320, 180]);
      expect(glow.ctx.transforms[glow.ctx.transforms.length - 1]).toEqual([1, 0, 0, 1, 0, 0]);
      expect(glow.ctx.saveCount).toBe(glow.ctx.restoreCount);

      post.dispose();
      expect(glow.width).toBe(0);
      expect(halo.width).toBe(0);
      expect(overlay.width).toBe(0);
      expect(smudge.width).toBe(0);
      expect(post.beginGlow()).toBeNull();
      const main = new FakeThermalCtx();
      post.compositeGlow(main.asCtx(), 1);
      expect(main.drawImageCalls).toBe(0);
      // After dispose, applyPost still runs safely (buffers rebuilt lazily under DOM).
      const after = new FakeThermalCtx();
      expect(() => post.applyPost(after.asCtx(), 1280, 720, 3.0, EFFECTS, makeState())).not.toThrow();
      expect(after.saveCount).toBe(after.restoreCount);
      expect(after.nonFinite).toBe(0);
      post.dispose();
    });
  });
});

/* ------------------------------------------------------------------ */
/* Telemetry caching (per-frame allocation / state-read cut)           */
/* ------------------------------------------------------------------ */

function countingState(
  base: GameState,
  counter: { reads: number },
): GameState {
  return new Proxy(base, {
    get(target, prop, receiver) {
      if (typeof prop === 'string') counter.reads += 1;
      return Reflect.get(target, prop, receiver);
    },
  });
}

describe('Telemetry cache inside ThermalPost (scoped fake DOM)', () => {
  it('repeated applyPost frames do not re-read state every frame (60fps over 2s)', () => {
    withFakeDocument(() => {
      const post = new ThermalPost();
      post.resize(1280, 720, 1);
      const base = makeState({
        phase: 'combat',
        wave: 4,
        enemies: [makeEnemy(9, 4), makeEnemy(10, 5)] as unknown as GameState['enemies'],
        heatZones: [{}] as unknown as GameState['heatZones'],
      });
      // Baseline accessor reads for one uncached telemetrySnapshot.
      const probe = { reads: 0 };
      telemetrySnapshot(countingState(base, probe), 0);
      expect(probe.reads).toBeGreaterThan(5);

      const counter = { reads: 0 };
      const state = countingState(base, counter);
      const main = new FakeThermalCtx();
      for (let i = 0; i < 120; i += 1) {
        post.applyPost(main.asCtx(), 1280, 720, i / 60, EFFECTS, state);
      }
      // 6Hz over 2s ??~12 refreshes (not 120).
      expect(HUD_TELEMETRY_HZ).toBe(6);
      expect(post.telemetryRefreshCount).toBeGreaterThanOrEqual(10);
      expect(post.telemetryRefreshCount).toBeLessThanOrEqual(15);
      // State reads scale with refreshes, far below per-frame snapshot reads.
      expect(counter.reads).toBeGreaterThan(0);
      expect(counter.reads).toBeLessThanOrEqual(probe.reads * (post.telemetryRefreshCount + 1));
      expect(counter.reads).toBeLessThan(probe.reads * 20);
      expect(counter.reads / 120).toBeLessThan(probe.reads / 4);
      expect(main.saveCount).toBe(main.restoreCount);
      post.dispose();
    });
  });

  it('refreshes at 4??Hz, stays cached between ticks, updates live output, forces refresh on resize/rollback', () => {
    withFakeDocument(() => {
      const post = new ThermalPost();
      post.resize(1280, 720, 1);
      const main1 = new FakeThermalCtx();
      post.applyPost(
        main1.asCtx(),
        1280,
        720,
        10.0,
        EFFECTS,
        makeState({ phase: 'prep', wave: 1 }),
      );
      expect(post.telemetryRefreshCount).toBe(1);
      const t1 = main1.texts.map((t) => t.text);
      expect(t1).toContain('TIME 00:00:10');
      expect(t1).toContain('CTRL MODE  PREP');

      // +20ms frame: cached; state proxy is not even read.
      const early = { reads: 0 };
      const hotState = countingState(
        makeState({
          phase: 'combat',
          wave: 5,
          enemies: [
            makeEnemy(6, 5),
            makeEnemy(6.5, 5.2),
            makeEnemy(5.5, 4.8),
          ] as unknown as GameState['enemies'],
          base: { hp: 40, maxHp: 100, levels: {} },
        }),
        early,
      );
      const main2 = new FakeThermalCtx();
      post.applyPost(main2.asCtx(), 1280, 720, 10.02, EFFECTS, hotState);
      expect(post.telemetryRefreshCount).toBe(1);
      expect(early.reads).toBe(0);
      expect(main2.texts.map((t) => t.text)).toContain('CTRL MODE  PREP');
      expect(main2.texts.map((t) => t.text)).toContain('TIME 00:00:10');

      // Past the 6Hz interval: refreshes and output goes live.
      const main3 = new FakeThermalCtx();
      post.applyPost(main3.asCtx(), 1280, 720, 11.0, EFFECTS, hotState);
      expect(post.telemetryRefreshCount).toBe(2);
      expect(early.reads).toBeGreaterThan(5);
      const t3 = main3.texts.map((t) => t.text);
      expect(t3).toContain('TIME 00:00:11');
      expect(t3).toContain('CTRL MODE  COMBAT');
      const temp3 = t3.find((s) => /^\[\d+\.\d°C\]$/.test(s));
      expect(temp3).toBeDefined();
      expect(parseFloat(temp3!.slice(1))).toBeGreaterThan(22.8);

      // Interval check: 0.1s later still cached; 0.18s later refreshed.
      expect(HUD_TELEMETRY_HZ).toBeGreaterThanOrEqual(4);
      expect(HUD_TELEMETRY_HZ).toBeLessThanOrEqual(8);
      const main4 = new FakeThermalCtx();
      post.applyPost(main4.asCtx(), 1280, 720, 11.1, EFFECTS, hotState);
      expect(post.telemetryRefreshCount).toBe(2);
      const main5 = new FakeThermalCtx();
      post.applyPost(main5.asCtx(), 1280, 720, 11.18, EFFECTS, hotState);
      expect(post.telemetryRefreshCount).toBe(3);

      // Resize forces a refresh on the very next frame regardless of interval.
      post.resize(1920, 1080, 1);
      const main6 = new FakeThermalCtx();
      post.applyPost(main6.asCtx(), 1920, 1080, 11.2, EFFECTS, hotState);
      expect(post.telemetryRefreshCount).toBe(4);
      expect(main6.texts.map((t) => t.text)).toContain('TIME 00:00:11');

      // Time rolling backwards (new run/reset) also forces a refresh.
      const main7 = new FakeThermalCtx();
      post.applyPost(main7.asCtx(), 1920, 1080, 5.0, EFFECTS, hotState);
      expect(post.telemetryRefreshCount).toBe(5);
      expect(main7.texts.map((t) => t.text)).toContain('TIME 00:00:05');

      // Dispose clears the cache and debug counter.
      post.dispose();
      expect(post.telemetryRefreshCount).toBe(0);
    });
  });

  it('updates slower under reducedMotion and stays safe on malformed state', () => {
    withFakeDocument(() => {
      expect(HUD_TELEMETRY_REDUCED_HZ).toBeLessThan(HUD_TELEMETRY_HZ);
      expect(HUD_TELEMETRY_REDUCED_HZ).toBeGreaterThanOrEqual(1);
      const post = new ThermalPost();
      post.resize(1280, 720, 1);
      const reduced = { ...EFFECTS, reducedMotion: true };
      const main = new FakeThermalCtx();
      post.applyPost(main.asCtx(), 1280, 720, 20.0, reduced, makeState());
      expect(post.telemetryRefreshCount).toBe(1);

      // +0.2s: a normal (6Hz) cache would refresh; reduced (2Hz) stays cached.
      const still = new FakeThermalCtx();
      post.applyPost(still.asCtx(), 1280, 720, 20.2, reduced, makeState());
      expect(post.telemetryRefreshCount).toBe(1);
      const next = new FakeThermalCtx();
      post.applyPost(next.asCtx(), 1280, 720, 20.55, reduced, makeState());
      expect(post.telemetryRefreshCount).toBe(2);
      expect(next.texts.map((t) => t.text).some((s) => s.startsWith('TIME 00:00:20'))).toBe(true);

      // 60 frames over 2s at 30fps ??~2Hz ??~4 refreshes.
      const before = post.telemetryRefreshCount;
      for (let i = 1; i <= 60; i += 1) {
        post.applyPost(main.asCtx(), 1280, 720, 30 + i / 30, reduced, makeState());
      }
      const added = post.telemetryRefreshCount - before;
      expect(added).toBeGreaterThanOrEqual(3);
      expect(added).toBeLessThanOrEqual(6);

      // HUD fully empty/saved off: first frame without layout still skips; malformed state is tolerated.
      const emptyPost = new ThermalPost();
      const tiny = new FakeThermalCtx();
      expect(() =>
        emptyPost.applyPost(tiny.asCtx(), 240, 140, 1, EFFECTS, {} as GameState),
      ).not.toThrow();
      const malformed = new FakeThermalCtx();
      expect(() =>
        post.applyPost(malformed.asCtx(), 1280, 720, 50.0, EFFECTS, {} as GameState),
      ).not.toThrow();
      expect(malformed.texts.map((t) => t.text)).toContain('CTRL MODE  STANDBY');
      expect(malformed.nonFinite).toBe(0);
      expect(malformed.saveCount).toBe(malformed.restoreCount);
      post.dispose();
    });
  });

  it('hides all canvas telemetry blocks when showTelemetry=false (gameplay) and refreshes on re-show (title)', () => {
    withFakeDocument(() => {
      const post = new ThermalPost();
      post.resize(1280, 720, 1);
      const count = { reads: 0 };
      const state = countingState(
        makeState({
          phase: 'combat',
          wave: 3,
          base: { hp: 40, maxHp: 100, levels: {} },
          enemies: [makeEnemy(6, 5)] as unknown as GameState['enemies'],
        }),
        count,
      );
      /* Gameplay: no HUD text/markers at all, state never read for telemetry,
       * but film post (overlay/frame/grain) still applies. */
      const hidden = new FakeThermalCtx();
      for (let i = 0; i < 12; i += 1) {
        post.applyPost(hidden.asCtx(), 1280, 720, 12 + i / 60, EFFECTS, state, false);
      }
      expect(hidden.texts).toHaveLength(0);
      expect(count.reads).toBe(0);
      expect(post.telemetryRefreshCount).toBe(0);
      expect(hidden.drawImageCalls).toBeGreaterThanOrEqual(12); // cached overlay still drawn
      expect(hidden.saveCount).toBe(hidden.restoreCount);

      /* Title/attract: canvas telemetry blocks appear immediately (fresh). */
      const shown = new FakeThermalCtx();
      post.applyPost(shown.asCtx(), 1280, 720, 13.0, EFFECTS, state, true);
      const texts = shown.texts.map((t) => t.text);
      expect(texts).toContain('REC');
      expect(texts).toContain('CAM-02');
      expect(texts.some((s) => s.startsWith('METRICS'))).toBe(true);
      expect(texts.some((s) => s.startsWith('DRONE POD'))).toBe(true);
      expect(texts.some((s) => s.startsWith('NAV'))).toBe(true);
      expect(post.telemetryRefreshCount).toBe(1);
      expect(count.reads).toBeGreaterThan(0);

      /* Hide again (gameplay), then re-show within the 6Hz window with a
       * different state: visibility toggle must force a fresh snapshot. */
      const hiddenAgain = new FakeThermalCtx();
      post.applyPost(hiddenAgain.asCtx(), 1280, 720, 13.1, EFFECTS, state, false);
      expect(hiddenAgain.texts).toHaveLength(0);
      const freshCount = { reads: 0 };
      const fresh = new FakeThermalCtx();
      post.applyPost(
        fresh.asCtx(),
        1280,
        720,
        13.12,
        EFFECTS,
        countingState(makeState({ phase: 'prep', wave: 1 }), freshCount),
        true,
      );
      expect(fresh.texts.map((t) => t.text)).toContain('CTRL MODE  PREP');
      expect(post.telemetryRefreshCount).toBe(2);
      expect(freshCount.reads).toBeGreaterThan(0);
      expect(fresh.saveCount).toBe(fresh.restoreCount);
      post.dispose();
    });
  });
});

describe('after scoped fake DOM tests', () => {
  it('restores the global document (non-DOM environment intact)', () => {
    expect(typeof document).toBe('undefined');
  });
});
