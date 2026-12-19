import { describe, expect, it } from 'vitest';
import { BASE_CENTER, DEFENDER_ANCHORS, GRID_H, GRID_W, TOWERS } from '../../src/game/config';
import { MAP_ENTRANCES, TILE_MAP, TOWER_PADS, getTileKind } from '../../src/game/map';
import type {
  Barricade,
  BarricadeTier,
  BaseTrack,
  GameEvent,
  GameState,
  Tower,
  TowerLevel,
  TowerType,
} from '../../src/game/types';
import type { StructureEnv } from '../../src/render/contracts';
import { createProjection, cellQuad, type Projection } from '../../src/render/projection';
import {
  TerrainRenderer,
  boardPolygon,
  countTileKinds,
  entryEdgeCells,
  entryMarkers,
  rectPolygon,
  terrainBaseAnchor,
  tilePolygon,
} from '../../src/render/terrain';
import {
  BARRICADE_DAMAGE_STAGE_THRESHOLDS,
  SLOT_BAG_RX,
  SLOT_BAG_RY,
  StructureRenderer,
  barricadeDamageRatio,
  barricadeDamageStage,
  barricadeFootprint,
  baseRoofQuad,
  baseSilhouette,
  defenderAnchorsClearOfBase,
  defenderCountFor,
  defenderSlotLayouts,
  getBaseFootprint,
  getBaseSlab,
  getFiringApron,
  pointInApron,
  pointInPolygon,
  towerAimScreen,
  towerVisualSpec,
} from '../../src/render/structures';

/* ------------------------------------------------------------------ */
/* Minimal DOM-free fake canvas                                         */
/* ------------------------------------------------------------------ */

type AnyFn = (...args: any[]) => any;

class FakeGradient {
  addColorStop(_offset: number, _color: string): void {
    /* noop */
  }
}

class FakeCtx2D {
  private stack: Array<Record<string, unknown>> = [];
  private props: Record<string, unknown> = {
    fillStyle: '#000000',
    strokeStyle: '#000000',
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    miterLimit: 10,
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    filter: 'none',
    shadowBlur: 0,
    shadowColor: 'rgba(0,0,0,0)',
    font: '10px sans-serif',
    textAlign: 'start',
    textBaseline: 'alphabetic',
    lineDashOffset: 0,
  };
  private dash: number[] = [];
  calls = 0;
  strokes = 0;
  fills = 0;
  nonFinite = 0;
  drawImageCalls: unknown[][] = [];
  textCalls = 0;
  texts: Array<{ text: string; font: string; fillStyle: string }> = [];
  fillStyles: string[] = [];
  strokeStyles: string[] = [];
  rectCalls = 0;
  radialGradientCalls = 0;
  dashSets = 0;
  filterSets = 0;
  shadowBlurSets = 0;
  maxSaveDepth = 0;

  private recordStyle(list: string[], style: unknown): void {
    if (typeof style === 'string' && list.length < 6000) list.push(style);
  }
  /* Path-point bounds trace (for cell-alignment / base-containment regression tests). */
  minX = Infinity;
  maxX = -Infinity;
  minY = Infinity;
  maxY = -Infinity;
  firstMoveX = Number.NaN;
  firstMoveY = Number.NaN;
  points: Array<[number, number]> = [];
  private cap = 3000;

  resetTrace(): void {
    this.minX = Infinity;
    this.maxX = -Infinity;
    this.minY = Infinity;
    this.maxY = -Infinity;
    this.firstMoveX = Number.NaN;
    this.firstMoveY = Number.NaN;
    this.points = [];
  }

  private trace(x: number, y: number): void {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x < this.minX) this.minX = x;
    if (x > this.maxX) this.maxX = x;
    if (y < this.minY) this.minY = y;
    if (y > this.maxY) this.maxY = y;
    this.points.push([x, y]);
  }

  get saveDepth(): number {
    return this.stack.length;
  }
  get balanced(): boolean {
    return this.stack.length === 0;
  }

  private rec(name: string, args?: readonly unknown[]): void {
    this.calls += 1;
    if (args) {
      for (let i = 0; i < args.length; i += 1) {
        const a = args[i];
        if (typeof a === 'number' && !Number.isFinite(a)) {
          this.nonFinite += 1;
          if (this.nonFinite <= 3) console.error(`non-finite in ${name}(${args.join(',')})`);
          break;
        }
      }
    }
    if (this.calls < this.cap) void name;
  }

  save(): void {
    this.stack.push({ ...this.props, __dash: [...this.dash] });
    if (this.stack.length > this.maxSaveDepth) this.maxSaveDepth = this.stack.length;
    this.rec('save');
  }
  restore(): void {
    const top = this.stack.pop();
    if (top) {
      const { __dash, ...rest } = top;
      this.props = rest;
      this.dash = __dash as number[];
    }
    this.rec('restore');
  }
  translate(x: number, y: number): void {
    this.rec('translate', [x, y]);
  }
  rotate(a: number): void {
    this.rec('rotate', [a]);
  }
  scale(x: number, y: number): void {
    this.rec('scale', [x, y]);
  }
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void {
    this.rec('setTransform', [a, b, c, d, e, f]);
  }
  transform(a: number, b: number, c: number, d: number, e: number, f: number): void {
    this.rec('transform', [a, b, c, d, e, f]);
  }
  resetTransform(): void {
    this.rec('resetTransform');
  }
  beginPath(): void {
    this.rec('beginPath');
  }
  closePath(): void {
    this.rec('closePath');
  }
  moveTo(x: number, y: number): void {
    if (Number.isNaN(this.firstMoveX)) {
      this.firstMoveX = x;
      this.firstMoveY = y;
    }
    this.trace(x, y);
    this.rec('moveTo', [x, y]);
  }
  lineTo(x: number, y: number): void {
    this.trace(x, y);
    this.rec('lineTo', [x, y]);
  }
  quadraticCurveTo(a: number, b: number, c: number, d: number): void {
    this.rec('quadraticCurveTo', [a, b, c, d]);
  }
  bezierCurveTo(a: number, b: number, c: number, d: number, e: number, f: number): void {
    this.rec('bezierCurveTo', [a, b, c, d, e, f]);
  }
  arc(x: number, y: number, r: number, s: number, e: number, ccw?: boolean): void {
    this.rec('arc', [x, y, r, s, e, ccw]);
  }
  ellipse(x: number, y: number, rx: number, ry: number, rot: number, s: number, e: number, ccw?: boolean): void {
    this.rec('ellipse', [x, y, rx, ry, rot, s, e, ccw]);
  }
  rect(x: number, y: number, w: number, h: number): void {
    this.rectCalls += 1;
    this.rec('rect', [x, y, w, h]);
  }
  roundRect(x: number, y: number, w: number, h: number): void {
    this.rec('roundRect', [x, y, w, h]);
  }
  fill(): void {
    this.fills += 1;
    this.recordStyle(this.fillStyles, this.props.fillStyle);
    this.rec('fill');
  }
  stroke(): void {
    this.strokes += 1;
    this.recordStyle(this.strokeStyles, this.props.strokeStyle);
    this.rec('stroke');
  }
  fillRect(x: number, y: number, w: number, h: number): void {
    this.fills += 1;
    this.recordStyle(this.fillStyles, this.props.fillStyle);
    this.rec('fillRect', [x, y, w, h]);
  }
  strokeRect(x: number, y: number, w: number, h: number): void {
    this.strokes += 1;
    this.recordStyle(this.strokeStyles, this.props.strokeStyle);
    this.rec('strokeRect', [x, y, w, h]);
  }
  clearRect(x: number, y: number, w: number, h: number): void {
    this.rec('clearRect', [x, y, w, h]);
  }
  clip(): void {
    this.rec('clip');
  }
  setLineDash(segments: number[]): void {
    this.dash = [...segments];
    this.dashSets += 1;
    this.rec('setLineDash');
  }
  getLineDash(): number[] {
    return [...this.dash];
  }
  fillText(text: string, x: number, y: number): void {
    this.textCalls += 1;
    if (this.texts.length < 200) {
      this.texts.push({ text: String(text), font: String(this.props.font), fillStyle: String(this.props.fillStyle) });
    }
    this.rec('fillText', [x, y]);
  }
  strokeText(_text: string, x: number, y: number): void {
    this.rec('strokeText', [x, y]);
  }
  measureText(text: string): { width: number } {
    return { width: text.length * 6 };
  }
  createLinearGradient(x0: number, y0: number, x1: number, y1: number): FakeGradient {
    this.rec('createLinearGradient', [x0, y0, x1, y1]);
    return new FakeGradient();
  }
  createRadialGradient(x0: number, y0: number, r0: number, x1: number, y1: number, r1: number): FakeGradient {
    this.radialGradientCalls += 1;
    this.rec('createRadialGradient', [x0, y0, r0, x1, y1, r1]);
    return new FakeGradient();
  }
  drawImage(...args: any[]): void {
    this.rec('drawImage');
    this.drawImageCalls.push(args);
  }

  get fillStyle(): unknown {
    return this.props.fillStyle;
  }
  set fillStyle(v: unknown) {
    this.props.fillStyle = v;
  }
  get strokeStyle(): unknown {
    return this.props.strokeStyle;
  }
  set strokeStyle(v: unknown) {
    this.props.strokeStyle = v;
  }
  get lineWidth(): number {
    return this.props.lineWidth as number;
  }
  set lineWidth(v: number) {
    this.rec('lineWidth', [v]);
    this.props.lineWidth = v;
  }
  get lineCap(): unknown {
    return this.props.lineCap;
  }
  set lineCap(v: unknown) {
    this.props.lineCap = v;
  }
  get lineJoin(): unknown {
    return this.props.lineJoin;
  }
  set lineJoin(v: unknown) {
    this.props.lineJoin = v;
  }
  get globalAlpha(): number {
    return this.props.globalAlpha as number;
  }
  set globalAlpha(v: number) {
    this.rec('globalAlpha', [v]);
    this.props.globalAlpha = v;
  }
  get font(): unknown {
    return this.props.font;
  }
  set font(v: unknown) {
    this.props.font = v;
  }
  get textAlign(): unknown {
    return this.props.textAlign;
  }
  set textAlign(v: unknown) {
    this.props.textAlign = v;
  }
  get textBaseline(): unknown {
    return this.props.textBaseline;
  }
  set textBaseline(v: unknown) {
    this.props.textBaseline = v;
  }
  get filter(): unknown {
    return this.props.filter;
  }
  set filter(v: unknown) {
    this.filterSets += 1;
    this.props.filter = v;
  }
  get shadowBlur(): unknown {
    return this.props.shadowBlur;
  }
  set shadowBlur(v: unknown) {
    this.shadowBlurSets += 1;
    this.props.shadowBlur = v;
  }
}

function asCanvasContext(fake: FakeCtx2D): CanvasRenderingContext2D {
  return fake as unknown as CanvasRenderingContext2D;
}

function makeFakeCanvas(fakeCtx: FakeCtx2D): HTMLCanvasElement {
  const canvas = {
    width: 0,
    height: 0,
    getContext: (kind: string) => (kind === '2d' ? asCanvasContext(fakeCtx) : null),
  };
  return canvas as unknown as HTMLCanvasElement;
}

/* ------------------------------------------------------------------ */
/* Fixtures                                                             */
/* ------------------------------------------------------------------ */

const proj1280 = createProjection(1280, 720);

function makeState(partial: Partial<GameState> = {}): GameState {
  return {
    phase: 'combat',
    endless: false,
    wave: 1,
    scrap: 100,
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

function makeBarricade(
  id: number,
  tier: BarricadeTier,
  cellX: number,
  cellY: number,
  hp: number,
  maxHp: number,
): Barricade {
  return {
    id,
    tier,
    cell: { x: cellX, y: cellY },
    x: cellX + 0.5,
    y: cellY + 0.5,
    hp,
    maxHp,
    totalInvested: 20,
  };
}

function makeTower(
  id: number,
  type: TowerType,
  level: TowerLevel,
  cellX: number,
  cellY: number,
  angle: number,
  ramp = 0,
): Tower {
  return {
    id,
    type,
    level,
    padIndex: 0,
    cell: { x: cellX, y: cellY },
    x: cellX + 0.5,
    y: cellY + 0.5,
    cooldown: 0,
    targetId: null,
    angle,
    ramp,
    totalInvested: 60,
  };
}

function makeEnv(time = 1): { env: StructureEnv; raw: FakeCtx2D; glow: FakeCtx2D } {
  const raw = new FakeCtx2D();
  const glow = new FakeCtx2D();
  return {
    env: { ctx: asCanvasContext(raw), glowCtx: asCanvasContext(glow), proj: proj1280, time },
    raw,
    glow,
  };
}

function polygonArea(pts: ReadonlyArray<{ x: number; y: number }>): number {
  let a = 0;
  for (let i = 0; i < pts.length; i += 1) {
    const p = pts[i];
    const q = pts[(i + 1) % pts.length];
    a += p.x * q.y - q.x * p.y;
  }
  return Math.abs(a) / 2;
}

/* ------------------------------------------------------------------ */
/* Barricade damage helpers                                             */
/* ------------------------------------------------------------------ */

describe('barricadeDamageRatio / barricadeDamageStage', () => {
  it('computes clamped damage ratio from hp / maxHp', () => {
    expect(barricadeDamageRatio(110, 110)).toBe(0);
    expect(barricadeDamageRatio(55, 110)).toBeCloseTo(0.5, 6);
    expect(barricadeDamageRatio(0, 110)).toBe(1);
    expect(barricadeDamageRatio(-30, 110)).toBe(1);
    expect(barricadeDamageRatio(500, 110)).toBe(0);
  });

  it('treats invalid or missing values as undamaged', () => {
    expect(barricadeDamageRatio(Number.NaN, 100)).toBe(0);
    expect(barricadeDamageRatio(50, Number.NaN)).toBe(0);
    expect(barricadeDamageRatio(50, 0)).toBe(0);
    expect(barricadeDamageRatio(50, -10)).toBe(0);
    expect(barricadeDamageRatio(Number.POSITIVE_INFINITY, 100)).toBe(0);
  });

  it('maps ratio to distinct damage regimes at the documented thresholds', () => {
    expect(BARRICADE_DAMAGE_STAGE_THRESHOLDS).toEqual([0.25, 0.55, 0.8]);
    expect(barricadeDamageStage(0)).toBe(0);
    expect(barricadeDamageStage(0.1)).toBe(0);
    expect(barricadeDamageStage(0.2499)).toBe(0);
    expect(barricadeDamageStage(0.25)).toBe(1);
    expect(barricadeDamageStage(0.4)).toBe(1);
    expect(barricadeDamageStage(0.5499)).toBe(1);
    expect(barricadeDamageStage(0.55)).toBe(2);
    expect(barricadeDamageStage(0.7)).toBe(2);
    expect(barricadeDamageStage(0.7999)).toBe(2);
    expect(barricadeDamageStage(0.8)).toBe(3);
    expect(barricadeDamageStage(1)).toBe(3);
    expect(barricadeDamageStage(1.5)).toBe(3);
    expect(barricadeDamageStage(-0.2)).toBe(0);
    expect(barricadeDamageStage(Number.NaN)).toBe(0);
  });

  it('end-to-end hp → stage mapping for a 900 hp wall', () => {
    const maxHp = 900;
    expect(barricadeDamageStage(barricadeDamageRatio(900, maxHp))).toBe(0);
    expect(barricadeDamageStage(barricadeDamageRatio(650, maxHp))).toBe(1);
    expect(barricadeDamageStage(barricadeDamageRatio(350, maxHp))).toBe(2);
    expect(barricadeDamageStage(barricadeDamageRatio(120, maxHp))).toBe(3);
  });
});

describe('barricadeFootprint', () => {
  it('grows monotonically with tier and stays inside the cell', () => {
    let prevW = 0;
    let prevH = 0;
    for (const tier of [1, 2, 3, 4] as const) {
      const fp = barricadeFootprint(tier, 4, 3);
      expect(fp.x0).toBeGreaterThanOrEqual(4);
      expect(fp.y0).toBeGreaterThanOrEqual(3);
      expect(fp.x1).toBeLessThanOrEqual(5);
      expect(fp.y1).toBeLessThanOrEqual(4);
      const w = fp.x1 - fp.x0;
      expect(w).toBeGreaterThanOrEqual(prevW);
      expect(fp.h).toBeGreaterThan(prevH);
      prevW = w;
      prevH = fp.h;
    }
  });
});

/* ------------------------------------------------------------------ */
/* towerAimScreen                                                       */
/* ------------------------------------------------------------------ */

describe('towerAimScreen', () => {
  const norm = (x: number, y: number) => {
    const l = Math.hypot(x, y);
    return { x: x / l, y: y / l };
  };

  it('angle 0 (+x tile) maps to the normalized screen +x axis', () => {
    const aim = towerAimScreen(0, proj1280);
    const expected = norm(0.94, 0.46);
    expect(aim.x).toBeCloseTo(expected.x, 6);
    expect(aim.y).toBeCloseTo(expected.y, 6);
    expect(Math.hypot(aim.x, aim.y)).toBeCloseTo(1, 6);
    expect(aim.x).toBeGreaterThan(0);
    expect(aim.y).toBeGreaterThan(0);
  });

  it('angle π/2 (+y tile) maps to the normalized screen +y axis', () => {
    const aim = towerAimScreen(Math.PI / 2, proj1280);
    const expected = norm(0.84, -0.42);
    expect(aim.x).toBeCloseTo(expected.x, 6);
    expect(aim.y).toBeCloseTo(expected.y, 6);
    expect(Math.hypot(aim.x, aim.y)).toBeCloseTo(1, 6);
    expect(aim.x).toBeGreaterThan(0);
    expect(aim.y).toBeLessThan(0);
  });

  it('is opposite for opposite angles and matches the diagonal for π/4', () => {
    const a0 = towerAimScreen(0, proj1280);
    const aPi = towerAimScreen(Math.PI, proj1280);
    expect(aPi.x).toBeCloseTo(-a0.x, 6);
    expect(aPi.y).toBeCloseTo(-a0.y, 6);

    const a90 = towerAimScreen(Math.PI / 2, proj1280);
    const a270 = towerAimScreen(-Math.PI / 2, proj1280);
    expect(a270.x).toBeCloseTo(-a90.x, 6);
    expect(a270.y).toBeCloseTo(-a90.y, 6);

    const diag = towerAimScreen(Math.PI / 4, proj1280);
    const expected = norm(0.94 + 0.84, 0.46 - 0.42);
    expect(diag.x).toBeCloseTo(expected.x, 6);
    expect(diag.y).toBeCloseTo(expected.y, 6);
  });

  it('is unit length across a full sweep and tolerates non-finite input', () => {
    for (let i = 0; i < 24; i += 1) {
      const aim = towerAimScreen((i / 24) * Math.PI * 2, proj1280);
      expect(Math.hypot(aim.x, aim.y)).toBeCloseTo(1, 6);
    }
    const fallback = towerAimScreen(Number.NaN, proj1280);
    const a0 = towerAimScreen(0, proj1280);
    expect(fallback.x).toBeCloseTo(a0.x, 6);
    expect(fallback.y).toBeCloseTo(a0.y, 6);
  });
});

/* ------------------------------------------------------------------ */
/* towerVisualSpec                                                      */
/* ------------------------------------------------------------------ */

describe('towerVisualSpec', () => {
  const TYPES: readonly TowerType[] = ['pistol', 'mg', 'grenade'];
  const LEVELS: readonly TowerLevel[] = [1, 2, 3, 4];

  it('reports the tower family and level for all 12 variants', () => {
    for (const type of TYPES) {
      for (const level of LEVELS) {
        const spec = towerVisualSpec(type, level);
        expect(spec.type).toBe(type);
        expect(spec.level).toBe(level);
        expect(spec.barrels).toBeGreaterThanOrEqual(1);
        expect(spec.barrelLength).toBeGreaterThan(0);
        expect(spec.barrelWidth).toBeGreaterThan(0);
        expect(spec.recoilTime).toBeGreaterThan(0);
        expect(spec.recoil).toBeGreaterThan(0);
      }
    }
  });

  it('gives every variant a distinct visual signature (ignoring type/level ids)', () => {
    const signatures = new Set<string>();
    for (const type of TYPES) {
      for (const level of LEVELS) {
        const { type: _t, level: _l, ...visual } = towerVisualSpec(type, level);
        signatures.add(JSON.stringify(visual));
      }
    }
    expect(signatures.size).toBe(12);
  });

  it('evolves each family at every level step and grows silhouette height + reach', () => {
    for (const type of TYPES) {
      const specs = LEVELS.map((l) => towerVisualSpec(type, l));
      for (let i = 1; i < specs.length; i += 1) {
        expect(specs[i].height).toBeGreaterThan(specs[i - 1].height);
        expect(specs[i].barrelLength).toBeGreaterThan(specs[i - 1].barrelLength);
        const { type: _a, level: _b, ...prev } = specs[i - 1];
        const { type: _c, level: _d, ...next } = specs[i];
        expect(JSON.stringify(next)).not.toBe(JSON.stringify(prev));
      }
    }
  });

  it('pistol: watchtower lamp → sensor → reinforced shield → long rifle + large searchlight', () => {
    const s1 = towerVisualSpec('pistol', 1);
    const s2 = towerVisualSpec('pistol', 2);
    const s3 = towerVisualSpec('pistol', 3);
    const s4 = towerVisualSpec('pistol', 4);

    expect([s1, s2, s3, s4].map((s) => s.barrels)).toEqual([1, 1, 1, 1]);
    expect(s1.searchlight).toBe('small');
    expect(s1.sensor).toBe(false);
    expect(s1.shield).toBe(false);
    expect(s2.sensor).toBe(true);
    expect(s2.shield).toBe(false);
    expect(s3.shield).toBe(true);
    expect(s3.searchlight).not.toBe('large');
    expect(s4.searchlight).toBe('large');
    expect(s4.shield).toBe(true);
    expect(s4.sensor).toBe(true);
    expect(s4.barrelLength).toBeGreaterThan(s1.barrelLength * 1.5);
    expect(s4.barrelLength).toBeGreaterThan(s3.barrelLength * 1.4);
    expect(s4.recoilTime).toBeGreaterThanOrEqual(s1.recoilTime);
  });

  it('mg: ammo box → shroud + drum → stabilizer + cooling vents → twin barrels + ramp glow', () => {
    const s1 = towerVisualSpec('mg', 1);
    const s2 = towerVisualSpec('mg', 2);
    const s3 = towerVisualSpec('mg', 3);
    const s4 = towerVisualSpec('mg', 4);

    expect(s1).toMatchObject({ barrels: 1, ammoBox: true, ammoDrum: false, barrelShroud: false, stabilizer: false, coolingVents: false, rampGlow: false });
    expect(s2).toMatchObject({ barrels: 1, ammoBox: false, ammoDrum: true, barrelShroud: true, stabilizer: false, rampGlow: false });
    expect(s3).toMatchObject({ barrels: 1, ammoDrum: true, barrelShroud: true, stabilizer: true, coolingVents: true, rampGlow: false });
    expect(s4).toMatchObject({ barrels: 2, stabilizer: true, coolingVents: true, rampGlow: true });
    expect(s4.barrelWidth).toBeGreaterThanOrEqual(s3.barrelWidth);
    expect(s4.barrelLength).toBeGreaterThan(s3.barrelLength);
  });

  it('grenade: stubby tube → thicker tube + sight → autoloader + heat vents → multi-tube', () => {
    const s1 = towerVisualSpec('grenade', 1);
    const s2 = towerVisualSpec('grenade', 2);
    const s3 = towerVisualSpec('grenade', 3);
    const s4 = towerVisualSpec('grenade', 4);

    expect(s1).toMatchObject({ barrels: 1, sight: false, autoloader: false, heatVents: false, multiTube: false });
    expect(s2).toMatchObject({ barrels: 1, sight: true, autoloader: false, heatVents: false, multiTube: false });
    expect(s2.barrelWidth).toBeGreaterThan(s1.barrelWidth);
    expect(s3).toMatchObject({ barrels: 1, sight: true, autoloader: true, heatVents: true, multiTube: false });
    expect(s3.barrelWidth).toBeGreaterThan(s2.barrelWidth);
    expect(s4).toMatchObject({ sight: true, autoloader: true, heatVents: true, multiTube: true });
    expect(s4.barrels).toBeGreaterThan(1);
    expect(s4.barrelLength).toBeGreaterThan(s3.barrelLength);
  });

  it('clamps out-of-range levels to 1..4', () => {
    expect(towerVisualSpec('mg', 0 as TowerLevel).level).toBe(1);
    expect(towerVisualSpec('mg', 9 as TowerLevel).level).toBe(4);
    expect(towerVisualSpec('pistol', 7 as TowerLevel)).toEqual(towerVisualSpec('pistol', 4));
  });

  it('specs stay consistent with TOWERS family metadata (all four levels defined)', () => {
    for (const type of TYPES) {
      expect(TOWERS[type].levels).toHaveLength(4);
      for (const level of LEVELS) {
        expect(towerVisualSpec(type, level).type).toBe(TOWERS[type].type);
      }
    }
  });
});

/* ------------------------------------------------------------------ */
/* defenderCountFor                                                     */
/* ------------------------------------------------------------------ */

describe('defenderCountFor', () => {
  const lv = (survivors: number): Record<BaseTrack, number> => ({ fortify: 0, armory: 0, survivors });

  it('starts at 2 defenders and adds one per survivors level up to 5', () => {
    expect(defenderCountFor(lv(0))).toBe(2);
    expect(defenderCountFor(lv(1))).toBe(3);
    expect(defenderCountFor(lv(2))).toBe(4);
    expect(defenderCountFor(lv(3))).toBe(5);
  });

  it('clamps out-of-range levels', () => {
    expect(defenderCountFor(lv(9))).toBe(5);
    expect(defenderCountFor(lv(-2))).toBe(2);
  });

  it('tolerates null / undefined / missing fields', () => {
    expect(defenderCountFor(null)).toBe(2);
    expect(defenderCountFor(undefined)).toBe(2);
    expect(defenderCountFor({} as Record<BaseTrack, number>)).toBe(2);
    expect(defenderCountFor({ fortify: 3, armory: 3, survivors: Number.NaN })).toBe(2);
  });
});

/* ------------------------------------------------------------------ */
/* Terrain pure helpers                                                 */
/* ------------------------------------------------------------------ */

describe('terrain helpers', () => {
  it('countTileKinds reflects the live map and sums to the whole grid', () => {
    const counts = countTileKinds();
    const manual = { road: 0, protected: 0, pad: 0, base: 0, blocked: 0 };
    for (let y = 0; y < GRID_H; y += 1) {
      for (let x = 0; x < GRID_W; x += 1) manual[getTileKind(x, y)] += 1;
    }
    expect(counts).toEqual(manual);
    const total = counts.road + counts.protected + counts.pad + counts.base + counts.blocked;
    expect(total).toBe(GRID_W * GRID_H);
    expect(counts.pad).toBe(TOWER_PADS.length);
    expect(TILE_MAP).toHaveLength(GRID_H);
  });

  it('entryEdgeCells covers all 3 entrances in MAP_ENTRANCES order (FB-15)', () => {
    const cells = entryEdgeCells();
    expect(cells).toEqual([
      { x: 5, y: 0 },
      { x: 0, y: 1 },
      { x: 0, y: 4 },
    ]);
    expect(cells).toEqual(MAP_ENTRANCES.map((e) => ({ x: e.entry.x, y: e.entry.y })));
  });

  it('entryMarkers anchors all 3 entrance markers inside the board edge with inward directions (FB-15)', () => {
    const markers = entryMarkers();
    const cells = entryEdgeCells();
    expect(markers).toHaveLength(3);
    expect(markers.map((m) => m.entry)).toEqual(cells);
    expect(markers[0].entry).toEqual({ x: 5, y: 0 }); // top entrance is no longer missing
    for (const m of markers) {
      const kind = getTileKind(m.entry.x, m.entry.y);
      expect(kind === 'road' || kind === 'protected').toBe(true);
      // clamp origin inside the entry cell near the board edge (not outside BOARD_FIT)
      expect(m.center.x).toBeGreaterThanOrEqual(m.entry.x);
      expect(m.center.x).toBeLessThanOrEqual(m.entry.x + 1);
      expect(m.center.y).toBeGreaterThanOrEqual(m.entry.y);
      expect(m.center.y).toBeLessThanOrEqual(m.entry.y + 1);
      // unit direction from spawn toward the entry cell centre
      expect(Math.hypot(m.dir.x, m.dir.y)).toBeCloseTo(1, 6);
      const ec = { x: m.entry.x + 0.5, y: m.entry.y + 0.5 };
      const tx = ec.x - m.spawn.x;
      const ty = ec.y - m.spawn.y;
      const dot = (tx * m.dir.x + ty * m.dir.y) / Math.hypot(tx, ty);
      expect(dot).toBeGreaterThan(0.999);
      // anchor lies on the segment spawn → entry centre (i.e. along the inward direction)
      expect(m.center.x).toBeCloseTo(ec.x - m.dir.x * 0.42, 6);
      expect(m.center.y).toBeCloseTo(ec.y - m.dir.y * 0.42, 6);
    }
    expect(markers[0].dir.x).toBeCloseTo(0, 6);
    expect(markers[0].dir.y).toBeCloseTo(1, 6); // top entrance points into the board (+y)
    expect(markers[1].dir.x).toBeCloseTo(1, 6);
    expect(markers[1].dir.y).toBeCloseTo(0, 6);
    expect(markers[2].dir.x).toBeCloseTo(1, 6);
    expect(markers[2].dir.y).toBeCloseTo(0, 6);
    // All markers project on-screen inside the safe rect and inside the board at 720p & 1080p.
    const board = boardPolygon(proj1280);
    for (const proj of [proj1280, createProjection(1920, 1080)]) {
      for (const m of markers) {
        const p = proj.project(m.center.x, m.center.y, 0);
        expect(p.x).toBeGreaterThan(proj.safe.left);
        expect(p.x).toBeLessThan(proj.safe.right);
        expect(p.y).toBeGreaterThan(proj.safe.top);
        expect(p.y).toBeLessThan(proj.safe.bottom);
        if (proj === proj1280) expect(pointInPolygon(p, board)).toBe(true);
      }
    }
  });

  it('tilePolygon / rectPolygon / boardPolygon project ground-plane corners', () => {
    const quad = cellQuad(proj1280, 3, 4);
    const poly = tilePolygon(proj1280, 3, 4, 0);
    expect(poly).toHaveLength(4);
    for (let i = 0; i < 4; i += 1) {
      expect(poly[i].x).toBeCloseTo(quad[i].x, 6);
      expect(poly[i].y).toBeCloseTo(quad[i].y, 6);
    }
    const inset = tilePolygon(proj1280, 3, 4, 0.1);
    expect(polygonArea(inset)).toBeLessThan(polygonArea(poly));
    expect(polygonArea(inset)).toBeGreaterThan(0);

    const rect = rectPolygon(proj1280, -1, -1, 2, 3);
    expect(rect[0]).toEqual(proj1280.project(-1, -1));
    expect(rect[2]).toEqual(proj1280.project(2, 3));

    const board = boardPolygon(proj1280);
    expect(board).toHaveLength(4);
    expect(board[0]).toEqual(proj1280.project(0, 0));
    expect(board[1]).toEqual(proj1280.project(GRID_W, 0));
    expect(board[2]).toEqual(proj1280.project(GRID_W, GRID_H));
    expect(board[3]).toEqual(proj1280.project(0, GRID_H));
  });

  it('terrainBaseAnchor projects BASE_CENTER onto the ground', () => {
    const a = terrainBaseAnchor(proj1280);
    const expected = proj1280.project(BASE_CENTER.x, BASE_CENTER.y, 0);
    expect(a.x).toBeCloseTo(expected.x, 6);
    expect(a.y).toBeCloseTo(expected.y, 6);
  });
});

/* ------------------------------------------------------------------ */
/* TerrainRenderer cache (DOM-free via injected canvas factory)         */
/* ------------------------------------------------------------------ */

describe('TerrainRenderer cache', () => {
  it('paints once into an offscreen canvas (dpr clamped ≤ 2) and blits with one drawImage', () => {
    const cacheCtx = new FakeCtx2D();
    const canvas = makeFakeCanvas(cacheCtx);
    const terrain = new TerrainRenderer(() => canvas);

    terrain.rebuild(proj1280, 1280, 720, 3);
    expect(terrain.cacheSize).toMatchObject({ width: 2560, height: 1440, cssW: 1280, cssH: 720, ready: true });
    expect(canvas.width).toBe(2560);
    expect(canvas.height).toBe(1440);
    expect(cacheCtx.balanced).toBe(true);
    expect(cacheCtx.nonFinite).toBe(0);
    expect(cacheCtx.fills).toBeGreaterThan(200);
    expect(cacheCtx.textCalls).toBeGreaterThanOrEqual(TOWER_PADS.length);

    const out = new FakeCtx2D();
    terrain.draw(asCanvasContext(out));
    expect(out.drawImageCalls).toHaveLength(1);
    expect(out.drawImageCalls[0]).toEqual([canvas, 0, 0, 1280, 720]);
    expect(out.balanced).toBe(true);

    // Rebuild for another viewport / dpr.
    terrain.rebuild(createProjection(1920, 1080), 1920, 1080, 1.5);
    expect(terrain.cacheSize).toMatchObject({ width: 2880, height: 1620, ready: true });
    const out2 = new FakeCtx2D();
    terrain.draw(asCanvasContext(out2));
    expect(out2.drawImageCalls[0]).toEqual([canvas, 0, 0, 1920, 1080]);

    // Reset / dispose → draw is a no-op.
    terrain.reset();
    const out3 = new FakeCtx2D();
    terrain.draw(asCanvasContext(out3));
    expect(out3.drawImageCalls).toHaveLength(0);

    terrain.rebuild(proj1280, 1280, 720, 2);
    terrain.dispose();
    const out4 = new FakeCtx2D();
    terrain.draw(asCanvasContext(out4));
    expect(out4.drawImageCalls).toHaveLength(0);
  });

  it('rebuilds a rich static terrain cache with balanced state (contract; visual specifics live in terrain.test.ts)', () => {
    const cacheCtx = new FakeCtx2D();
    const canvas = makeFakeCanvas(cacheCtx);
    const terrain = new TerrainRenderer(() => canvas);
    terrain.rebuild(proj1280, 1280, 720, 1);
    expect(terrain.cacheSize.ready).toBe(true);
    expect(cacheCtx.balanced).toBe(true);
    expect(cacheCtx.nonFinite).toBe(0);
    expect(cacheCtx.fills).toBeGreaterThan(200);
    expect(cacheCtx.strokes).toBeGreaterThan(100);
  });

  it('never draws before rebuild and rejects invalid viewports', () => {
    const cacheCtx = new FakeCtx2D();
    const canvas = makeFakeCanvas(cacheCtx);
    const terrain = new TerrainRenderer(() => canvas);
    const out = new FakeCtx2D();
    terrain.draw(asCanvasContext(out));
    expect(out.drawImageCalls).toHaveLength(0);

    terrain.rebuild(proj1280, 0, 720, 2);
    expect(terrain.cacheSize.ready).toBe(false);
    terrain.rebuild(proj1280, 1280, 720, 2);
    expect(terrain.cacheSize.ready).toBe(true);
    terrain.rebuild(proj1280, Number.NaN, 720, 2);
    expect(terrain.cacheSize.ready).toBe(false);
    terrain.draw(asCanvasContext(out));
    expect(out.drawImageCalls).toHaveLength(0);
  });

  it('is safe without a DOM (no document, no factory): rebuild no-ops and draw does nothing', () => {
    const terrain = new TerrainRenderer();
    expect(() => terrain.rebuild(proj1280, 1280, 720, 2)).not.toThrow();
    expect(terrain.cacheSize.ready).toBe(false);
    const out = new FakeCtx2D();
    expect(() => terrain.draw(asCanvasContext(out))).not.toThrow();
    expect(out.drawImageCalls).toHaveLength(0);
    expect(() => terrain.reset()).not.toThrow();
  });
});

/* ------------------------------------------------------------------ */
/* StructureRenderer drawing smoke tests (DOM-free)                     */
/* ------------------------------------------------------------------ */

describe('StructureRenderer events & timers', () => {
  it('reset / handleEvents tolerate unknown and null-ish events without throwing', () => {
    const sr = new StructureRenderer();
    expect(() => sr.reset()).not.toThrow();
    const events = [
      { type: 'waveStart', wave: 1, total: 10, isBoss: false, name: 'w1' },
      { type: 'enemyKilled', enemyId: 1 },
      { type: 'totallyUnknownEvent' },
      null,
      undefined,
      { type: 'barricadeHit' },
      { type: 'shot', towerId: Number.NaN, towerType: 'mg', level: 2 },
    ] as unknown as GameEvent[];
    expect(() => sr.handleEvents(events)).not.toThrow();
    expect(() => sr.handleEvents([])).not.toThrow();
    expect(() => sr.handleEvents(null as unknown as GameEvent[])).not.toThrow();
    expect(() => sr.dispose()).not.toThrow();
  });

  it('places the base sort key behind defenders and approaching enemies', () => {
    const sr = new StructureRenderer();
    const sortY = sr.getBaseSortY(proj1280);
    expect(Number.isFinite(sortY)).toBe(true);
    for (const a of DEFENDER_ANCHORS) {
      expect(sortY).toBeLessThan(proj1280.project(a.x, a.y, 0).y);
    }
    // Typical approach point in front of the shelter.
    expect(sortY).toBeLessThan(proj1280.project(BASE_CENTER.x - 1.0, BASE_CENTER.y, 0).y);
  });
});

describe('StructureRenderer drawing (all variants)', () => {
  it('draws every barricade tier across all damage regimes, ghost and selected states', () => {
    const sr = new StructureRenderer();
    const state = makeState();
    const { env, raw, glow } = makeEnv(2);
    const tiers: readonly BarricadeTier[] = [1, 2, 3, 4];
    const hpCases = [
      [900, 900],
      [700, 1100],
      [350, 1000],
      [80, 1000],
      [0, 1000],
    ] as const;

    for (const tier of tiers) {
      let id = tier * 10;
      for (const [hp, maxHp] of hpCases) {
        id += 1;
        const b = makeBarricade(id, tier, 3 + (tier % 3), 2 + (id % 4), hp, maxHp);
        sr.drawBarricade(env, b, state, { selected: id % 2 === 0 });
      }
      // Ghost rendering (synthetic id -1, no timers).
      sr.drawBarricade(
        env,
        makeBarricade(-1, tier, 5, 5, 110, 110),
        state,
        { ghost: true },
      );
    }
    expect(raw.balanced).toBe(true);
    expect(glow.balanced).toBe(true);
    expect(raw.nonFinite).toBe(0);
    expect(glow.nonFinite).toBe(0);
    expect(raw.fills).toBeGreaterThan(40);
    expect(raw.strokes).toBeGreaterThan(40);
  });

  it('draws every tower type × level with aim, ramp, shot, pulse, selected, ghost and null glow', () => {
    const sr = new StructureRenderer();
    const state = makeState();
    const { env, raw, glow } = makeEnv(1);
    const types: readonly TowerType[] = ['pistol', 'mg', 'grenade'];
    const levels: readonly TowerLevel[] = [1, 2, 3, 4];

    const events: GameEvent[] = [];
    let id = 1;
    for (const type of types) {
      for (const level of levels) {
        sr.handleEvents([
          { type: 'towerBuilt', id, towerType: type, level, padIndex: 0, x: 0, y: 0 },
          { type: 'shot', towerId: id, towerType: type, level, fromX: 0, fromY: 0, toX: 1, toY: 1 },
        ] as GameEvent[]);
        events.length = 0;
        const t = makeTower(id, type, level, 2 + (id % 7), 1 + (id % 6), (id / 12) * Math.PI * 2, (id % 5) / 4);
        sr.drawTower(env, t, state, { selected: id % 3 === 0 });
        id += 1;
      }
    }
    // Ghosts use synthetic id -1 and must not create per-id timers.
    for (const type of types) {
      sr.drawTower(env, makeTower(-1, type, 4, 6, 4, Math.PI / 3), state, { ghost: true });
    }
    expect(events).toHaveLength(0);
    expect(raw.balanced).toBe(true);
    expect(glow.balanced).toBe(true);
    expect(raw.nonFinite).toBe(0);
    expect(glow.nonFinite).toBe(0);

    // Same again with no glow layer at all (must be guarded).
    const raw2 = new FakeCtx2D();
    const envNoGlow: StructureEnv = { ctx: asCanvasContext(raw2), glowCtx: null, proj: proj1280, time: 1.2 };
    for (const type of types) {
      for (const level of levels) {
        sr.drawTower(envNoGlow, makeTower(100 + id, type, level, 7, 3, 0.7, 1), state, { selected: true });
        sr.drawTower(envNoGlow, makeTower(-1, type, level, 7, 3, 0.7), state, { ghost: true });
        id += 1;
      }
    }
    expect(raw2.balanced).toBe(true);
    expect(raw2.nonFinite).toBe(0);
  });

  it('decays per-id timers after events and survives large time jumps / time going backwards', () => {
    const sr = new StructureRenderer();
    const state = makeState();
    const raw = new FakeCtx2D();
    const glow = new FakeCtx2D();
    const env: StructureEnv = { ctx: asCanvasContext(raw), glowCtx: asCanvasContext(glow), proj: proj1280, time: 0 };

    const b = makeBarricade(7, 3, 4, 4, 300, 480);
    const t = makeTower(8, 'mg', 4, 6, 3, 1.1, 0.5);
    sr.handleEvents([
      { type: 'barricadeHit', id: 7, tier: 3, x: 4.5, y: 4.5 },
      { type: 'barricadeUpgraded', id: 7, tier: 3, x: 4.5, y: 4.5 },
      { type: 'shot', towerId: 8, towerType: 'mg', level: 4, fromX: 6.5, fromY: 3.5, toX: 5, toY: 3 },
    ] as GameEvent[]);

    // Frame at t=0 (event state visible), then 0.016s steps for ~1s.
    for (let i = 0; i < 64; i += 1) {
      env.time = i * 0.016;
      sr.drawBarricade(env, b, state);
      sr.drawTower(env, t, state);
      sr.drawBase(env, state);
    }
    // Huge jump then backwards time: no throw, no non-finite geometry.
    env.time = 40;
    sr.drawBarricade(env, b, state);
    sr.drawTower(env, t, state);
    env.time = 1.5;
    sr.drawBarricade(env, b, state);
    sr.drawTower(env, t, state);
    expect(raw.balanced).toBe(true);
    expect(glow.balanced).toBe(true);
    expect(raw.nonFinite).toBe(0);
  });

  it('caps timer maps when flooded with many unique ids', () => {
    const sr = new StructureRenderer();
    const state = makeState();
    const { env, raw, glow } = makeEnv(5);
    const events: GameEvent[] = [];
    for (let i = 0; i < 400; i += 1) {
      events.push({ type: 'barricadeHit', id: i, tier: 2, x: 1, y: 1 });
      events.push({ type: 'shot', towerId: 1000 + i, towerType: 'grenade', level: 3, fromX: 0, fromY: 0, toX: 1, toY: 1 });
    }
    expect(() => sr.handleEvents(events)).not.toThrow();
    sr.drawBarricade(env, makeBarricade(399, 2, 2, 2, 240, 240), state);
    sr.drawTower(env, makeTower(1399, 'grenade', 3, 5, 5, 0), state);
    expect(raw.balanced).toBe(true);
    expect(glow.balanced).toBe(true);
    expect(raw.nonFinite).toBe(0);
  });
});

describe('StructureRenderer cell alignment & save-stack safety', () => {
  it('draws barricade bodies cell-aligned (footprint is cell-origin based, body receives cell centres)', () => {
    const sr = new StructureRenderer();
    const state = makeState();
    const cell = { x: 4, y: 3 };
    const corners = [
      proj1280.project(cell.x, cell.y),
      proj1280.project(cell.x + 1, cell.y),
      proj1280.project(cell.x + 1, cell.y + 1),
      proj1280.project(cell.x, cell.y + 1),
    ];
    const cellMinX = Math.min(...corners.map((p) => p.x));
    const cellMaxX = Math.max(...corners.map((p) => p.x));
    const margin = proj1280.tilePx * 0.25;

    for (const tier of [1, 2, 3, 4] as const) {
      const raw = new FakeCtx2D();
      const env: StructureEnv = { ctx: asCanvasContext(raw), glowCtx: null, proj: proj1280, time: 1 };
      const b = makeBarricade(tier, tier, cell.x, cell.y, 110, 110);
      raw.resetTrace();
      sr.drawBarricade(env, b, state);
      expect(raw.balanced).toBe(true);
      // First traced point is the contact-shadow corner: project(fp.x0 - 0.05, fp.y0 - 0.04).
      const fp = barricadeFootprint(tier, cell.x, cell.y);
      const expected = proj1280.project(fp.x0 - 0.05, fp.y0 - 0.04);
      expect(raw.firstMoveX).toBeCloseTo(expected.x, 5);
      expect(raw.firstMoveY).toBeCloseTo(expected.y, 5);
      // Every traced x stays horizontally inside the cell (no +0.5 tile drift).
      expect(raw.minX).toBeGreaterThanOrEqual(cellMinX - margin);
      expect(raw.maxX).toBeLessThanOrEqual(cellMaxX + margin);
    }
  });

  it('draws barricade ghosts cell-aligned inside their cell frame', () => {
    const sr = new StructureRenderer();
    const state = makeState();
    const cell = { x: 4, y: 3 };
    const corners = cellQuad(proj1280, cell.x, cell.y, 0);
    const cellMinX = Math.min(...corners.map((p) => p.x));
    const cellMaxX = Math.max(...corners.map((p) => p.x));
    const margin = proj1280.tilePx * 0.12;

    for (const tier of [1, 2, 3, 4] as const) {
      const raw = new FakeCtx2D();
      const env: StructureEnv = { ctx: asCanvasContext(raw), glowCtx: null, proj: proj1280, time: 1 };
      const ghost = makeBarricade(-1, tier, cell.x, cell.y, 110, 110);
      raw.resetTrace();
      sr.drawBarricade(env, ghost, state, { ghost: true });
      expect(raw.balanced).toBe(true);
      // First polygon is the cell frame (cellQuad inset 0.06).
      const frameStart = cellQuad(proj1280, cell.x, cell.y, 0.06)[0];
      expect(raw.firstMoveX).toBeCloseTo(frameStart.x, 5);
      expect(raw.firstMoveY).toBeCloseTo(frameStart.y, 5);
      // The hatched ghost mass (frame, prism, wireframe, hatch chords) must stay inside the cell.
      // Old bug: footprint was called with cell centres → everything spilled +0.5 tile right/up.
      expect(raw.minX).toBeGreaterThanOrEqual(cellMinX - margin);
      expect(raw.maxX).toBeLessThanOrEqual(cellMaxX + margin);
    }
  });

  it('never leaks ctx.save()/glow save depth when a drawing helper throws', () => {
    const sr = new StructureRenderer();
    const state = makeState();
    const b = makeBarricade(5, 2, 4, 3, 120, 240);
    const t = makeTower(6, 'pistol', 3, 2, 2, 1.2);
    const cases: Array<{ name: string; run: (env: StructureEnv) => void }> = [
      { name: 'barricade body', run: (env) => sr.drawBarricade(env, b, state, { selected: true }) },
      { name: 'barricade ghost', run: (env) => sr.drawBarricade(env, makeBarricade(-1, 3, 4, 3, 1, 1), state, { ghost: true }) },
      { name: 'tower body', run: (env) => sr.drawTower(env, t, state, { selected: true }) },
      { name: 'tower ghost', run: (env) => sr.drawTower(env, makeTower(-1, 'mg', 4, 3, 3, 1.2), state, { ghost: true }) },
      { name: 'base', run: (env) => sr.drawBase(env, state) },
    ];
    for (const c of cases) {
      const raw = new FakeCtx2D();
      const glow = new FakeCtx2D();
      raw.stroke = () => {
        throw new Error('boom');
      };
      glow.stroke = () => {
        throw new Error('boom');
      };
      const env: StructureEnv = { ctx: asCanvasContext(raw), glowCtx: asCanvasContext(glow), proj: proj1280, time: 1 };
      expect(() => c.run(env), c.name).toThrow('boom');
      expect(raw.balanced, `${c.name} ctx save stack`).toBe(true);
      expect(glow.balanced, `${c.name} glow save stack`).toBe(true);
    }
  });
});

describe('survivor base geometry (FB-11)', () => {
  it('derives the base slab from live map base cells: x 12..14, y 8..10, centre (13, 9)', () => {
    const slab = getBaseSlab();
    expect({ x0: slab.x0, y0: slab.y0, x1: slab.x1, y1: slab.y1, cx: slab.cx, cy: slab.cy }).toEqual({
      x0: 12,
      y0: 8,
      x1: 14,
      y1: 10,
      cx: 13,
      cy: 9,
    });
    const live: Array<{ x: number; y: number }> = [];
    for (let y = 0; y < GRID_H; y += 1) {
      for (let x = 0; x < GRID_W; x += 1) if (getTileKind(x, y) === 'base') live.push({ x, y });
    }
    expect(live.length).toBe(4);
    expect(slab.cells).toEqual(live);
    for (const c of slab.cells) expect(getTileKind(c.x, c.y)).toBe('base');
  });

  it('keeps the bunker footprint inside the slab, centred within 0.15 tile, never in row 7', () => {
    const slab = getBaseSlab();
    expect(getBaseFootprint().roofHeightTiles).toBeCloseTo(0.7, 6);
    for (let f = 0; f <= 3; f += 1) {
      const fp = getBaseFootprint(f);
      expect(Math.abs(fp.cx - slab.cx)).toBeLessThanOrEqual(0.15);
      expect(Math.abs(fp.cy - slab.cy)).toBeLessThanOrEqual(0.15);
      expect(fp.x0).toBeCloseTo(12.28, 6);
      expect(fp.x1).toBeCloseTo(13.72, 6);
      expect(fp.y0).toBeCloseTo(8.28, 6);
      expect(fp.y1).toBeCloseTo(9.72, 6);
      expect(fp.x0).toBeGreaterThanOrEqual(slab.x0);
      expect(fp.x1).toBeLessThanOrEqual(slab.x1);
      expect(fp.y0).toBeGreaterThanOrEqual(slab.y0); // stays out of row 7 (protected apron)
      expect(fp.y1).toBeLessThanOrEqual(slab.y1);
      expect(fp.roofHeightTiles).toBeCloseTo(0.7 + 0.035 * f, 6);
    }
  });

  it('derives the firing apron from the protected cells 4-adjacent to the B slab (BREACH_CELLS ring)', () => {
    const apron = getFiringApron();
    // Live scan: protected cells orthogonally touching a base tile.
    const live: Array<{ x: number; y: number }> = [];
    for (let y = 0; y < GRID_H; y += 1) {
      for (let x = 0; x < GRID_W; x += 1) {
        if (getTileKind(x, y) !== 'protected') continue;
        if (
          getTileKind(x + 1, y) === 'base' ||
          getTileKind(x - 1, y) === 'base' ||
          getTileKind(x, y + 1) === 'base' ||
          getTileKind(x, y - 1) === 'base'
        ) {
          live.push({ x, y });
        }
      }
    }
    expect(live).toEqual([
      { x: 12, y: 7 },
      { x: 13, y: 7 },
      { x: 11, y: 8 },
      { x: 11, y: 9 },
    ]);
    expect(apron.cells).toEqual(live);
    // Merged strips: north strip (12,7)+(13,7), west strip (11,8)+(11,9), inset 0.02.
    expect(apron.strips).toHaveLength(2);
    const north = apron.strips[0];
    const west = apron.strips[1];
    expect(north.cells).toEqual([
      { x: 12, y: 7 },
      { x: 13, y: 7 },
    ]);
    expect([north.x0, north.y0, north.x1, north.y1]).toEqual([12.02, 7.02, 13.98, 7.98]);
    expect(west.cells).toEqual([
      { x: 11, y: 8 },
      { x: 11, y: 9 },
    ]);
    expect([west.x0, west.y0, west.x1, west.y1]).toEqual([11.02, 8.02, 11.98, 9.98]);
    expect([apron.x0, apron.y0, apron.x1, apron.y1]).toEqual([11.02, 7.02, 13.98, 9.98]);
    // Every strip sits strictly inside its protected cells — never on road (11,7) or (10,*).
    for (const s of apron.strips) {
      expect(getTileKind(Math.floor(s.x0), Math.floor(s.y0))).toBe('protected');
      expect(getTileKind(Math.floor(s.x1 - 1e-9), Math.floor(s.y1 - 1e-9))).toBe('protected');
      expect(s.x0).toBeGreaterThanOrEqual(Math.min(...s.cells.map((c) => c.x)));
      expect(s.x1).toBeLessThanOrEqual(Math.max(...s.cells.map((c) => c.x + 1)));
      expect(s.y0).toBeGreaterThanOrEqual(Math.min(...s.cells.map((c) => c.y)));
      expect(s.y1).toBeLessThanOrEqual(Math.max(...s.cells.map((c) => c.y + 1)));
    }
    expect(getTileKind(11, 7)).toBe('road');
    expect(pointInApron(11.5, 7.5, apron)).toBe(false); // buildable road cell (11,7) stays clear
    expect(pointInApron(10.5, 8.5, apron)).toBe(false); // road (10,8) stays clear
    expect(pointInApron(12.5, 8.5, apron)).toBe(false); // B slab itself is not apron
    // All 5 defender anchors lie inside the apron strips.
    for (const a of DEFENDER_ANCHORS) expect(pointInApron(a.x, a.y, apron)).toBe(true);
  });

  it('keeps all 5 defender anchors clear of the bunker roof/wall silhouettes with ≥0.25 tile margin at 720p & 1080p', () => {
    const segDist = (px: number, py: number, ax: number, ay: number, bx: number, by: number): number => {
      const dx = bx - ax;
      const dy = by - ay;
      const l2 = dx * dx + dy * dy || 1;
      const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2));
      return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
    };
    const polyDist = (p: { x: number; y: number }, poly: ReadonlyArray<{ x: number; y: number }>): number => {
      let d = Infinity;
      for (let i = 0; i < poly.length; i += 1) {
        const a = poly[i];
        const b = poly[(i + 1) % poly.length];
        d = Math.min(d, segDist(p.x, p.y, a.x, a.y, b.x, b.y));
      }
      return d;
    };
    for (const proj of [proj1280, createProjection(1920, 1080)]) {
      for (let f = 0; f <= 3; f += 1) {
        expect(defenderAnchorsClearOfBase(proj, f)).toEqual([true, true, true, true, true]);
        const sil = baseSilhouette(proj, f);
        const roof = baseRoofQuad(proj, f);
        expect(roof).toHaveLength(4);
        expect(roof[0].x).toBeCloseTo(sil.roof[0].x, 6);
        expect(roof[0].y).toBeCloseTo(sil.roof[0].y, 6);
        for (const a of DEFENDER_ANCHORS) {
          const p = proj.project(a.x, a.y, 0);
          expect(pointInPolygon(p, roof)).toBe(false);
          expect(pointInPolygon(p, sil.roof)).toBe(false);
          expect(pointInPolygon(p, sil.wallY)).toBe(false);
          expect(pointInPolygon(p, sil.wallX)).toBe(false);
          expect(pointInPolygon(p, sil.footprint)).toBe(false);
          expect(pointInPolygon(p, sil.outline)).toBe(false);
          // distance to roof / walls / footprint / outline ≥ 0.25 tile (reported in tilePx units)
          for (const poly of [sil.roof, sil.wallY, sil.wallX, sil.footprint, sil.outline]) {
            expect(polyDist(p, poly) / proj.tilePx).toBeGreaterThanOrEqual(0.25);
          }
        }
      }
    }
  });

  it('places the base sort key behind every defender anchor at 720p & 1080p', () => {
    const sr = new StructureRenderer();
    for (const proj of [proj1280, createProjection(1920, 1080)]) {
      const slab = getBaseSlab();
      const sortY = sr.getBaseSortY(proj);
      const expected = proj.project(slab.cx, slab.cy, 0).y - 1.4 * proj.tilePx;
      expect(sortY).toBeCloseTo(expected, 6);
      for (const a of DEFENDER_ANCHORS) {
        // every anchor ground sortY is clearly after the base sort key
        expect(proj.project(a.x, a.y, 0).y).toBeGreaterThan(sortY + proj.tilePx * 0.2);
      }
      // typical approach point in front of the B slab still sorts after the base
      expect(sortY).toBeLessThan(proj.project(slab.x0 - 0.8, slab.y0 + 0.2, 0).y);
    }
  });

  it('lays out firing-line cover inside the apron and clear of every anchor foot (2..5 defenders)', () => {
    const apron = getFiringApron();
    const proj = proj1280;
    const tp = proj.tilePx;
    for (const active of [2, 3, 4, 5]) {
      const layouts = defenderSlotLayouts(active);
      expect(layouts).toHaveLength(5);
      for (const slot of layouts) {
        const a = slot.anchor;
        expect(slot.active).toBe(slot.index < active);
        if (!slot.active) {
          expect(slot.bags).toEqual([]);
          expect(slot.post).toBeNull();
          expect(slot.tick).toBeNull();
          continue;
        }
        expect(slot.bags).toHaveLength(2);
        expect(slot.post).not.toBeNull();
        expect(slot.tick).not.toBeNull();
        const ownPx = proj.project(a.x, a.y, 0);
        for (const b of slot.bags) {
          // inside one of the apron strips (protected cells only)
          expect(pointInApron(b.x, b.y, apron)).toBe(true);
          const bPx = proj.project(b.x, b.y, 0);
          for (let j = 0; j < DEFENDER_ANCHORS.length; j += 1) {
            const o = DEFENDER_ANCHORS[j];
            const oPx = proj.project(o.x, o.y, 0);
            const nd = Math.hypot((oPx.x - bPx.x) / (tp * SLOT_BAG_RX), (oPx.y - bPx.y) / (tp * SLOT_BAG_RY));
            // normalized ellipse distance: 1 = on the bag outline; never covers any anchor foot
            if (j === slot.index) expect(nd).toBeGreaterThanOrEqual(2.04);
            else expect(nd).toBeGreaterThan(1.44);
          }
          expect(Math.hypot(bPx.x - ownPx.x, bPx.y - ownPx.y)).toBeGreaterThan(tp * 0.15);
        }
        const post = slot.post!;
        expect(pointInApron(post.x, post.y, apron)).toBe(true);
        const postPx = proj.project(post.x, post.y, 0);
        for (const o of DEFENDER_ANCHORS) {
          const oPx = proj.project(o.x, o.y, 0);
          expect(Math.hypot(oPx.x - postPx.x, oPx.y - postPx.y)).toBeGreaterThan(tp * 0.185);
        }
        const tick = slot.tick!;
        expect(pointInApron(tick.x, tick.y, apron)).toBe(true);
      }
    }
  });

  it('keeps all painted bunker/cover geometry inside the B slab or apron extrusion (drawBase trace, 64 combos + overlays)', () => {
    const slab = getBaseSlab();
    const apron = getFiringApron();
    const proj = proj1280;
    const { ex, ey, tilePx: tp, originX: ox, originY: oy } = proj;
    const det = ex.x * ey.y - ey.x * ex.y;
    // Raised point: screen = project(tx, ty, 0) − (0, z). Ground-unprojected (gx, gy) of a
    // painted pixel relates to its true tile position by tx = gx + kx·dz, ty = gy + ky·dz (dz ≥ 0).
    const kx = -ey.x / det; // +1.075
    const ky = ex.x / det; // −1.203
    type Box = { x0: number; y0: number; x1: number; y1: number };
    const inExtrusion = (px: number, py: number, box: Box, zMaxTiles: number): boolean => {
      const u = (px - ox) / tp;
      const v = (py - oy) / tp;
      const gx = (u * ey.y - ey.x * v) / det;
      const gy = (ex.x * v - u * ex.y) / det;
      const lo = Math.max(0, (box.x0 - gx) / kx, (box.y1 - gy) / ky);
      const hi = Math.min(zMaxTiles, (box.x1 - gx) / kx, (box.y0 - gy) / ky);
      return hi >= lo - 1e-4;
    };
    const slabBox: Box = { x0: slab.x0, y0: slab.y0, x1: slab.x1, y1: slab.y1 };
    const apronBoxes: Box[] = apron.strips.map((s) => ({ x0: s.x0, y0: s.y0, x1: s.x1, y1: s.y1 }));
    const sr = new StructureRenderer();
    const raw = new FakeCtx2D();
    const env: StructureEnv = { ctx: asCanvasContext(raw), glowCtx: null, proj, time: 5 };
    let time = 5;
    const failures: string[] = [];
    const contained = (px: number, py: number): boolean => {
      if (inExtrusion(px, py, slabBox, 2.0)) return true;
      for (const box of apronBoxes) if (inExtrusion(px, py, box, 0.3)) return true;
      return false;
    };
    const check = (label: string): void => {
      for (const [px, py] of raw.points) {
        if (!contained(px, py) && failures.length < 12) failures.push(`${label} (${px.toFixed(1)},${py.toFixed(1)})`);
      }
    };
    let checked = 0;
    for (let f = 0; f <= 3; f += 1) {
      for (let a = 0; a <= 3; a += 1) {
        for (let s = 0; s <= 3; s += 1) {
          const maxHp = 100 + [0, 20, 40, 60][f];
          for (const hp of [maxHp, maxHp * 0.4, maxHp * 0.1]) {
            time += 0.02;
            env.time = time;
            const state = makeState({ base: { hp, maxHp, levels: { fortify: f, armory: a, survivors: s } } });
            raw.resetTrace();
            sr.drawBase(env, state);
            checked += raw.points.length;
            check(`f${f}a${a}s${s} hp${Math.round(hp)}`);
          }
        }
      }
    }
    // Event overlays (upgrade pulse growth, repair sweep, breach flash, overdrive, flare).
    time += 1;
    env.time = time;
    sr.handleEvents([
      { type: 'baseUpgraded', track: 'fortify', level: 3, cost: 0 },
      { type: 'repairAll', cost: 0, repaired: 100 },
      { type: 'enemyBreached', enemyId: 1, enemyType: 'brute', x: 12, y: 8, damage: 20, coreHp: 20 },
      { type: 'abilityOverdrive', duration: 6 },
      { type: 'abilityFlare', x: 12, y: 8, radius: 2.3, stunDuration: 2.5 },
    ] as GameEvent[]);
    const maxState = makeState({ base: { hp: 30, maxHp: 160, levels: { fortify: 3, armory: 3, survivors: 3 } } });
    for (let k = 0; k < 6; k += 1) {
      env.time = time + k * 0.08;
      raw.resetTrace();
      sr.drawBase(env, maxState);
      checked += raw.points.length;
      check(`overlay k${k}`);
    }
    expect(failures).toEqual([]);
    expect(checked).toBeGreaterThan(5000);
    expect(raw.balanced).toBe(true);
  });
});

describe('StructureRenderer base', () => {
  it('draws all 4×4×4 upgrade combinations and damage/crisis states safely', () => {
    const sr = new StructureRenderer();
    const { env, raw, glow } = makeEnv(3);
    const tracks: readonly BaseTrack[] = ['fortify', 'armory', 'survivors'];

    for (let f = 0; f <= 3; f += 1) {
      for (let a = 0; a <= 3; a += 1) {
        for (let s = 0; s <= 3; s += 1) {
          const levels = { fortify: f, armory: a, survivors: s };
          const maxHp = 100 + [0, 20, 40, 60][f];
          for (const ratio of [1, 0.6, 0.3, 0.05]) {
            const state = makeState({ base: { hp: maxHp * ratio, maxHp, levels } });
            sr.drawBase(env, state);
          }
        }
      }
    }
    expect(tracks).toHaveLength(3);
    expect(raw.balanced).toBe(true);
    expect(glow.balanced).toBe(true);
    expect(raw.nonFinite).toBe(0);
    expect(glow.nonFinite).toBe(0);
    expect(raw.fills).toBeGreaterThan(1000);
  });

  it('reacts to baseUpgraded / repairAll / enemyBreached / ability events and tolerates empty state', () => {
    const sr = new StructureRenderer();
    const raw = new FakeCtx2D();
    const glow = new FakeCtx2D();
    const env: StructureEnv = { ctx: asCanvasContext(raw), glowCtx: asCanvasContext(glow), proj: proj1280, time: 10 };
    sr.handleEvents([
      { type: 'baseUpgraded', track: 'fortify', level: 2, cost: 160 },
      { type: 'repairAll', cost: 12, repaired: 240 },
      { type: 'enemyBreached', enemyId: 1, enemyType: 'runner', x: 12, y: 2, damage: 55, coreHp: 45 },
      { type: 'abilityFlare', x: 5, y: 4, radius: 2.3, stunDuration: 2.5 },
      { type: 'abilityOverdrive', duration: 6 },
    ] as GameEvent[]);

    const baseState = makeState({
      base: { hp: 30, maxHp: 160, levels: { fortify: 3, armory: 3, survivors: 3 } },
    });
    for (let i = 0; i < 20; i += 1) {
      env.time = 10 + i * 0.05;
      sr.drawBase(env, baseState);
      sr.drawTower(env, makeTower(1, 'pistol', 4, 8, 4, 2.2), baseState, { selected: true });
      sr.drawBarricade(env, makeBarricade(2, 4, 7, 4, 40, 900), baseState, { selected: true });
    }
    expect(raw.balanced).toBe(true);
    expect(glow.balanced).toBe(true);
    expect(raw.nonFinite).toBe(0);
    expect(glow.nonFinite).toBe(0);

    // Empty / degenerate state objects must not throw.
    const bare = {} as unknown as GameState;
    expect(() => sr.drawBase(env, bare)).not.toThrow();
    expect(() => sr.drawBase(env, makeState({ base: null as unknown as GameState['base'] }))).not.toThrow();
    expect(raw.balanced).toBe(true);
    expect(raw.nonFinite).toBe(0);
  });
});

/* ------------------------------------------------------------------ */
/* Concept redesign visuals: dark hardware, crimson LEDs, hover readout */
/* ------------------------------------------------------------------ */

interface ParsedColor {
  r: number;
  g: number;
  b: number;
  a: number;
}

function parseColor(style: string): ParsedColor | null {
  const s = style.trim().toLowerCase();
  const m = /^rgba?\(([^)]+)\)$/.exec(s);
  if (m) {
    const parts = m[1].split(',').map((v) => Number(v.trim()));
    if (parts.length < 3 || parts.slice(0, 3).some((v) => !Number.isFinite(v))) return null;
    return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 && Number.isFinite(parts[3]) ? parts[3] : 1 };
  }
  if (/^#[0-9a-f]{6}$/.test(s)) {
    return {
      r: parseInt(s.slice(1, 3), 16),
      g: parseInt(s.slice(3, 5), 16),
      b: parseInt(s.slice(5, 7), 16),
      a: 1,
    };
  }
  return null;
}

/** Crimson-family check: warm red dominant, clearly separated from neutral warm grays. */
function isCrimsonColor(c: ParsedColor): boolean {
  return c.a > 0.08 && c.r >= 50 && c.r - c.g >= 30 && c.r > c.b;
}

function hasCrimson(styles: readonly string[]): boolean {
  return styles.some((s) => {
    const c = parseColor(s);
    return !!c && isCrimsonColor(c);
  });
}

function countCrimsonFills(raw: FakeCtx2D): number {
  return raw.fillStyles.filter((s) => {
    const c = parseColor(s);
    return !!c && isCrimsonColor(c);
  }).length;
}

function luminance(c: ParsedColor): number {
  return (0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b) / 255;
}

function brightStrokeCount(raw: FakeCtx2D): number {
  return raw.strokeStyles.reduce((n, s) => {
    const c = parseColor(s);
    return n + (c && c.a > 0.5 && luminance(c) > 0.72 ? 1 : 0);
  }, 0);
}

function darkFillFraction(raw: FakeCtx2D): number {
  let parsed = 0;
  let dark = 0;
  for (const s of raw.fillStyles) {
    const c = parseColor(s);
    if (!c) continue;
    parsed += 1;
    if (luminance(c) < 0.5) dark += 1;
  }
  return parsed > 0 ? dark / parsed : 0;
}

function drawFreshBarricade(
  tier: BarricadeTier,
  hp = 900,
  maxHp = 900,
  opts?: { hovered?: boolean; selected?: boolean; ghost?: boolean },
): { raw: FakeCtx2D; glow: FakeCtx2D } {
  const raw = new FakeCtx2D();
  const glow = new FakeCtx2D();
  const env: StructureEnv = { ctx: asCanvasContext(raw), glowCtx: asCanvasContext(glow), proj: proj1280, time: 2 };
  const sr = new StructureRenderer();
  sr.drawBarricade(env, makeBarricade(tier, tier, 4, 3, hp, maxHp), makeState(), opts);
  expect(raw.balanced).toBe(true);
  expect(glow.balanced).toBe(true);
  return { raw, glow };
}

function drawFreshTower(
  type: TowerType,
  level: TowerLevel,
  opts?: { hovered?: boolean; selected?: boolean; ghost?: boolean },
): { raw: FakeCtx2D; glow: FakeCtx2D } {
  const raw = new FakeCtx2D();
  const glow = new FakeCtx2D();
  const env: StructureEnv = { ctx: asCanvasContext(raw), glowCtx: asCanvasContext(glow), proj: proj1280, time: 2 };
  const sr = new StructureRenderer();
  sr.drawTower(env, makeTower(level, type, level, 4, 3, 0.9, 0.7), makeState(), opts);
  expect(raw.balanced).toBe(true);
  expect(glow.balanced).toBe(true);
  return { raw, glow };
}

describe('structure concept visuals (dark hardware + crimson signals)', () => {
  it('barricades T1-T4: dark fills, restrained rims and crimson status/warning LEDs', () => {
    for (const tier of [1, 2, 3, 4] as const) {
      const { raw, glow } = drawFreshBarricade(tier, 900, 900);
      expect(hasCrimson(raw.fillStyles) || hasCrimson(raw.strokeStyles), `T${tier} crimson`).toBe(true);
      expect(brightStrokeCount(raw), `T${tier} bright white strokes`).toBe(0);
      expect(darkFillFraction(raw), `T${tier} dark fills`).toBeGreaterThan(0.5);
      expect(raw.filterSets).toBe(0);
      expect(raw.shadowBlurSets).toBe(0);
      expect(glow.filterSets).toBe(0);
      expect(glow.shadowBlurSets).toBe(0);
    }
    // T4 warning lamps are crimson (bright family) and pulse with time.
    const t4a = new FakeCtx2D();
    const t4b = new FakeCtx2D();
    const sr = new StructureRenderer();
    sr.drawBarricade(
      { ctx: asCanvasContext(t4a), glowCtx: null, proj: proj1280, time: 1 },
      makeBarricade(40, 4, 4, 3, 900, 900),
      makeState(),
    );
    sr.drawBarricade(
      { ctx: asCanvasContext(t4b), glowCtx: null, proj: proj1280, time: 2.4 },
      makeBarricade(41, 4, 4, 3, 900, 900),
      makeState(),
    );
    expect(hasCrimson(t4a.fillStyles)).toBe(true);
    expect(hasCrimson(t4b.fillStyles)).toBe(true);
    expect(t4a.balanced).toBe(true);
  });

  it('towers 3 types x Lv1-4: dark hardware fills, no bright white rims, crimson LEDs increase with level', () => {
    const types: readonly TowerType[] = ['pistol', 'mg', 'grenade'];
    for (const type of types) {
      const counts: number[] = [];
      for (const level of [1, 2, 3, 4] as const) {
        const { raw } = drawFreshTower(type, level);
        expect(hasCrimson(raw.fillStyles) || hasCrimson(raw.strokeStyles), `${type} L${level} crimson`).toBe(true);
        expect(brightStrokeCount(raw), `${type} L${level} bright white strokes`).toBe(0);
        expect(darkFillFraction(raw), `${type} L${level} dark fills`).toBeGreaterThan(0.6);
        expect(raw.filterSets).toBe(0);
        expect(raw.shadowBlurSets).toBe(0);
        counts.push(countCrimsonFills(raw));
      }
      expect(counts[1], `${type} L2 adds crimson LEDs`).toBeGreaterThan(counts[0]);
      expect(counts[2], `${type} L3 adds crimson LEDs`).toBeGreaterThan(counts[1]);
      expect(counts[3], `${type} L4 adds crimson LEDs`).toBeGreaterThan(counts[2]);
    }
  });

  it('base: dark bunker fills with crimson threat LEDs/LED beacons in normal and crisis states', () => {
    for (const hp of [100, 18]) {
      const raw = new FakeCtx2D();
      const glow = new FakeCtx2D();
      const env: StructureEnv = { ctx: asCanvasContext(raw), glowCtx: asCanvasContext(glow), proj: proj1280, time: 2 };
      const sr = new StructureRenderer();
      sr.drawBase(env, makeState({ base: { hp, maxHp: 100, levels: { fortify: 3, armory: 3, survivors: 3 } } }));
      expect(hasCrimson(raw.fillStyles) || hasCrimson(raw.strokeStyles), `base hp ${hp} crimson`).toBe(true);
      expect(brightStrokeCount(raw), `base hp ${hp} bright white strokes`).toBe(0);
      expect(darkFillFraction(raw), `base hp ${hp} dark fills`).toBeGreaterThan(0.6);
      expect(raw.filterSets).toBe(0);
      expect(raw.shadowBlurSets).toBe(0);
      expect(glow.filterSets).toBe(0);
      expect(glow.shadowBlurSets).toBe(0);
      expect(raw.balanced).toBe(true);
      expect(glow.balanced).toBe(true);
    }
  });

  it('hovered / selected draws corner brackets, crimson ticks and a compact mono numeric readout', () => {
    const towerNormal = drawFreshTower('pistol', 4);
    const towerHover = drawFreshTower('pistol', 4, { hovered: true });
    const towerSelected = drawFreshTower('pistol', 4, { selected: true });
    expect(towerNormal.raw.textCalls).toBe(0);
    expect(towerHover.raw.textCalls).toBeGreaterThanOrEqual(1);
    expect(towerHover.raw.texts.some((t) => /Lv4/.test(t.text) && /\d/.test(t.text.replace(/Lv4/, '')))).toBe(true);
    expect(towerHover.raw.strokes).toBeGreaterThan(towerNormal.raw.strokes);
    expect(hasCrimson(towerHover.raw.strokeStyles)).toBe(true);
    expect(towerHover.raw.filterSets).toBe(0);
    expect(towerHover.raw.balanced).toBe(true);
    for (const t of towerHover.raw.texts) {
      const px = Number((/(\d+(?:\.\d+)?)px/.exec(t.font) || [])[1]);
      expect(px).toBeGreaterThanOrEqual(8);
      expect(px).toBeLessThanOrEqual(10);
      expect(/mono|Consolas/i.test(t.font)).toBe(true);
      const c = parseColor(t.fillStyle);
      expect(c).not.toBeNull();
      expect(luminance(c as ParsedColor)).toBeGreaterThan(0.75);
    }
    expect(towerSelected.raw.textCalls).toBeGreaterThanOrEqual(1);
    expect(towerSelected.raw.texts.some((t) => /Lv4/.test(t.text))).toBe(true);
    expect(towerSelected.raw.strokes).toBeGreaterThanOrEqual(towerHover.raw.strokes);
    expect(hasCrimson(towerSelected.raw.strokeStyles)).toBe(true);
    expect(towerSelected.raw.balanced).toBe(true);

    const bNormal = drawFreshBarricade(4, 620, 900);
    const bHover = drawFreshBarricade(4, 620, 900, { hovered: true });
    const bSelected = drawFreshBarricade(4, 620, 900, { selected: true });
    expect(bNormal.raw.textCalls).toBe(0);
    expect(bHover.raw.textCalls).toBeGreaterThanOrEqual(1);
    expect(bHover.raw.texts.some((t) => t.text.includes('620/900'))).toBe(true);
    expect(bHover.raw.strokes).toBeGreaterThan(bNormal.raw.strokes);
    expect(hasCrimson(bHover.raw.strokeStyles)).toBe(true);
    expect(bHover.raw.filterSets).toBe(0);
    expect(bSelected.raw.textCalls).toBeGreaterThanOrEqual(1);
    expect(bSelected.raw.texts.some((t) => t.text.includes('620/900'))).toBe(true);
    expect(bSelected.raw.strokes).toBeGreaterThanOrEqual(bHover.raw.strokes);
    expect(bSelected.raw.balanced).toBe(true);
  });

  it('ghost silhouettes are dashed warm-white/crimson wireframes with no timers and no time dependence', () => {
    for (const tier of [1, 2, 3, 4] as const) {
      const a = new FakeCtx2D();
      const b = new FakeCtx2D();
      const ga = new FakeCtx2D();
      const gb = new FakeCtx2D();
      const sr = new StructureRenderer();
      sr.drawBarricade(
        { ctx: asCanvasContext(a), glowCtx: asCanvasContext(ga), proj: proj1280, time: 1 },
        makeBarricade(-1, tier, 4, 3, 110, 110),
        makeState(),
        { ghost: true },
      );
      sr.drawBarricade(
        { ctx: asCanvasContext(b), glowCtx: asCanvasContext(gb), proj: proj1280, time: 9 },
        makeBarricade(-1, tier, 4, 3, 110, 110),
        makeState(),
        { ghost: true },
      );
      expect(a.balanced && b.balanced && ga.balanced && gb.balanced).toBe(true);
      expect(a.calls).toBe(b.calls);
      expect(a.fills).toBe(b.fills);
      expect(a.strokes).toBe(b.strokes);
      expect(a.textCalls).toBe(0);
      expect(a.dashSets).toBeGreaterThan(0);
      expect(ga.calls).toBe(0); // ghosts never create glow/timer effects
      expect(hasCrimson(a.strokeStyles) || hasCrimson(a.fillStyles)).toBe(true);
    }
    for (const type of ['pistol', 'mg', 'grenade'] as const) {
      const a = new FakeCtx2D();
      const b = new FakeCtx2D();
      const sr = new StructureRenderer();
      const tower = makeTower(-1, type, 4, 4, 3, 1.2);
      sr.drawTower({ ctx: asCanvasContext(a), glowCtx: null, proj: proj1280, time: 1 }, tower, makeState(), { ghost: true });
      sr.drawTower({ ctx: asCanvasContext(b), glowCtx: null, proj: proj1280, time: 9 }, tower, makeState(), { ghost: true });
      expect(a.balanced && b.balanced).toBe(true);
      expect(a.calls).toBe(b.calls);
      expect(a.fills).toBe(b.fills);
      expect(a.strokes).toBe(b.strokes);
      expect(a.textCalls).toBe(0);
      expect(a.dashSets).toBeGreaterThan(0);
      expect(hasCrimson(a.strokeStyles) || hasCrimson(a.fillStyles)).toBe(true);
    }

    // Drawing a ghost with a real-looking id must not seed per-id timers: the next
    // normal draw must match a brand-new renderer exactly (no pulse/hit/shot state).
    const state = makeState();
    const b = makeBarricade(77, 3, 4, 3, 300, 480);
    const t = makeTower(77, 'mg', 4, 4, 3, 0.9, 0.4);
    const barSeq = new StructureRenderer();
    barSeq.drawBarricade(
      { ctx: asCanvasContext(new FakeCtx2D()), glowCtx: null, proj: proj1280, time: 1 },
      b,
      state,
      { ghost: true },
    );
    const barRaw = new FakeCtx2D();
    const barGlow = new FakeCtx2D();
    barSeq.drawBarricade(
      { ctx: asCanvasContext(barRaw), glowCtx: asCanvasContext(barGlow), proj: proj1280, time: 1 },
      b,
      state,
    );
    const barFreshRaw = new FakeCtx2D();
    const barFreshGlow = new FakeCtx2D();
    new StructureRenderer().drawBarricade(
      { ctx: asCanvasContext(barFreshRaw), glowCtx: asCanvasContext(barFreshGlow), proj: proj1280, time: 1 },
      b,
      state,
    );
    expect(barRaw.calls).toBe(barFreshRaw.calls);
    expect(barRaw.fills).toBe(barFreshRaw.fills);
    expect(barRaw.strokes).toBe(barFreshRaw.strokes);
    expect(barGlow.calls).toBe(barFreshGlow.calls);

    const towerSeq = new StructureRenderer();
    towerSeq.drawTower(
      { ctx: asCanvasContext(new FakeCtx2D()), glowCtx: null, proj: proj1280, time: 1 },
      t,
      state,
      { ghost: true },
    );
    const towerRaw = new FakeCtx2D();
    const towerGlow = new FakeCtx2D();
    towerSeq.drawTower(
      { ctx: asCanvasContext(towerRaw), glowCtx: asCanvasContext(towerGlow), proj: proj1280, time: 1 },
      t,
      state,
    );
    const towerFreshRaw = new FakeCtx2D();
    const towerFreshGlow = new FakeCtx2D();
    new StructureRenderer().drawTower(
      { ctx: asCanvasContext(towerFreshRaw), glowCtx: asCanvasContext(towerFreshGlow), proj: proj1280, time: 1 },
      t,
      state,
    );
    expect(towerRaw.calls).toBe(towerFreshRaw.calls);
    expect(towerRaw.fills).toBe(towerFreshRaw.fills);
    expect(towerRaw.strokes).toBe(towerFreshRaw.strokes);
    expect(towerGlow.calls).toBe(towerFreshGlow.calls);
  });
});
