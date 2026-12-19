import { describe, expect, it } from 'vitest';
// @ts-expect-error Node built-ins exist in Vitest's node environment; the app tsconfig intentionally omits @types/node.
import { readFileSync } from 'node:fs';
import { BASE_CENTER, ENEMIES } from '../../src/game/config';
import type {
  Barricade,
  Enemy,
  EnemyType,
  GameEvent,
  GameState,
  RenderEffects,
  Tower,
} from '../../src/game/types';
import {
  CRAWL_STAMP_INTERVAL,
  DEATH_CONVULSE_TIME,
  FX_CAPS,
  FxSystem,
  GIB_GRAVITY,
  MAX_SHAKE_PX,
  TARGET_PULSE_MAX_RADIUS,
  TARGET_PULSE_MIN_RADIUS,
  TARGET_PULSE_TIME,
  afterimageDurationFor,
  bloodDecalRadiusFor,
  bloodSprayCountFor,
  clampTargetPulseRadius,
  computeDeathPose,
  crawlStampDue,
  deathPoseDurationFor,
  decayShake,
  grenadeArcHeight,
  integrateGib,
  nextDecalSlot,
  shakeEnvelope,
} from '../../src/render/fx';
import { THERMAL } from '../../src/render/palette';
import { createProjection } from '../../src/render/projection';

/* ------------------------------------------------------------------ */
/* Fakes                                                               */
/* ------------------------------------------------------------------ */

const PROJ = createProjection(1280, 720);

const FX_ON: RenderEffects = { grain: true, shake: true, reducedMotion: false };
const FX_REDUCED: RenderEffects = { grain: true, shake: true, reducedMotion: true };
const FX_NO_SHAKE: RenderEffects = { grain: true, shake: false, reducedMotion: false };

/** Minimal strict CanvasRenderingContext2D stand-in (no DOM required). */
class FakeCtx {
  private stack: Array<Record<string, unknown>> = [];
  private props: Record<string, unknown> = {
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    fillStyle: '#000000',
    strokeStyle: '#000000',
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
  };
  colors = new Set<string>();
  violations: string[] = [];
  nonFinite: string[] = [];
  calls = 0;
  saves = 0;
  restores = 0;
  fills = 0;
  strokes = 0;
  lineTos = 0;
  clearRects = 0;
  drawImages: Array<{ image: unknown; args: number[] }> = [];
  setTransforms: number[][] = [];
  /** Geometry arguments of recent path calls (used to compare rendered poses). */
  coords: number[] = [];

  get balanced(): boolean {
    return this.stack.length === 0 && this.saves === this.restores;
  }

  get globalAlpha(): number {
    return this.props.globalAlpha as number;
  }
  set globalAlpha(v: number) {
    if (!Number.isFinite(v) || v < -1e-6 || v > 1.0001) this.violations.push(`globalAlpha=${v}`);
    this.props.globalAlpha = v;
  }
  get globalCompositeOperation(): string {
    return this.props.globalCompositeOperation as string;
  }
  set globalCompositeOperation(v: string) {
    if (v !== 'source-over' && v !== 'lighter' && v !== 'destination-out') this.violations.push(`composite=${v}`);
    this.props.globalCompositeOperation = v;
  }
  get fillStyle(): string {
    return this.props.fillStyle as string;
  }
  set fillStyle(v: string) {
    this.props.fillStyle = v;
    if (typeof v === 'string') this.colors.add(v);
    else this.violations.push('non-string fillStyle');
  }
  get strokeStyle(): string {
    return this.props.strokeStyle as string;
  }
  set strokeStyle(v: string) {
    this.props.strokeStyle = v;
    if (typeof v === 'string') this.colors.add(v);
    else this.violations.push('non-string strokeStyle');
  }
  get lineWidth(): number {
    return this.props.lineWidth as number;
  }
  set lineWidth(v: number) {
    if (!Number.isFinite(v) || v <= 0) this.violations.push(`lineWidth=${v}`);
    this.props.lineWidth = v;
  }
  get lineCap(): string {
    return this.props.lineCap as string;
  }
  set lineCap(v: string) {
    this.props.lineCap = v;
  }
  get lineJoin(): string {
    return this.props.lineJoin as string;
  }
  set lineJoin(v: string) {
    this.props.lineJoin = v;
  }
  get filter(): string {
    return 'none';
  }
  set filter(_v: string) {
    this.violations.push('ctx.filter used');
  }
  get shadowBlur(): number {
    return 0;
  }
  set shadowBlur(_v: number) {
    this.violations.push('shadowBlur used');
  }

  private nums(name: string, args: unknown[]): void {
    this.calls += 1;
    for (const a of args) {
      if (typeof a === 'number' && !Number.isFinite(a)) {
        this.nonFinite.push(`${name}(${args.join(',')})`);
        break;
      }
    }
  }

  save(): void {
    this.saves += 1;
    this.stack.push({ ...this.props });
    this.calls += 1;
  }
  restore(): void {
    this.restores += 1;
    const top = this.stack.pop();
    if (!top) this.violations.push('restore without save');
    else this.props = top;
    this.calls += 1;
  }
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void {
    this.nums('setTransform', [a, b, c, d, e, f]);
    this.setTransforms.push([a, b, c, d, e, f]);
  }
  beginPath(): void {
    this.calls += 1;
  }
  closePath(): void {
    this.calls += 1;
  }
  moveTo(x: number, y: number): void {
    this.nums('moveTo', [x, y]);
    this.coords.push(x, y);
  }
  lineTo(x: number, y: number): void {
    this.nums('lineTo', [x, y]);
    this.lineTos += 1;
    this.coords.push(x, y);
  }
  arc(x: number, y: number, r: number, s: number, e: number): void {
    this.nums('arc', [x, y, r, s, e]);
    if (!(r >= 0)) this.violations.push(`arc radius ${r}`);
  }
  ellipse(x: number, y: number, rx: number, ry: number, rot: number, s: number, e: number): void {
    this.nums('ellipse', [x, y, rx, ry, rot, s, e]);
    if (!(rx >= 0) || !(ry >= 0)) this.violations.push(`ellipse radii ${rx},${ry}`);
    this.coords.push(x, y, rx, ry, rot);
  }
  fill(): void {
    this.fills += 1;
    this.calls += 1;
  }
  stroke(): void {
    this.strokes += 1;
    this.calls += 1;
  }
  clearRect(x: number, y: number, w: number, h: number): void {
    this.nums('clearRect', [x, y, w, h]);
    this.clearRects += 1;
  }
  fillRect(x: number, y: number, w: number, h: number): void {
    this.nums('fillRect', [x, y, w, h]);
    this.fills += 1;
  }
  drawImage(image: unknown, ...args: number[]): void {
    this.nums('drawImage', args);
    this.drawImages.push({ image, args });
  }
}

/** Factory returning a FakeCtx typed as a real 2D context for draw-call arguments. */
function newCtx(): FakeCtx & CanvasRenderingContext2D {
  return new FakeCtx() as unknown as FakeCtx & CanvasRenderingContext2D;
}

class FakeCanvas {
  width = 0;
  height = 0;
  readonly ctx = newCtx();
  readonly tag: string;
  constructor(tag: string) {
    this.tag = tag;
  }
  getContext(kind: string): FakeCtx | null {
    return kind === '2d' ? this.ctx : null;
  }
}

function withFakeDocument(fn: (created: FakeCanvas[]) => void): void {
  const g = globalThis as unknown as { document?: unknown };
  const original = g.document;
  const created: FakeCanvas[] = [];
  g.document = {
    createElement(tag: string): FakeCanvas {
      const c = new FakeCanvas(tag);
      created.push(c);
      return c;
    },
  };
  try {
    fn(created);
  } finally {
    if (original === undefined) delete g.document;
    else g.document = original;
  }
}

/* ------------------------------------------------------------------ */
/* State builders                                                      */
/* ------------------------------------------------------------------ */

function emptyState(partial: Partial<GameState> = {}): GameState {
  return {
    phase: 'combat',
    endless: false,
    wave: 1,
    scrap: 0,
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
    nextId: 100,
    totalTime: 0,
    ...partial,
  };
}

let enemySeq = 1;
function makeEnemy(partial: Partial<Enemy> = {}): Enemy {
  return {
    id: enemySeq++,
    type: 'walker',
    variant: 'normal',
    x: 3,
    y: 3,
    hp: 30,
    maxHp: 46,
    speed: 1,
    radius: 0.24,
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
    limbs: { leftArm: true, rightArm: true, leftLeg: true, rightLeg: true },
    limbIntegrity: { leftArm: 1, rightArm: 1, leftLeg: 1, rightLeg: 1 },
    hitFlash: 0,
    burning: false,
    ...partial,
  };
}

function makeBarricade(id: number, x: number, y: number): Barricade {
  return { id, tier: 1, cell: { x: Math.floor(x), y: Math.floor(y) }, x, y, hp: 100, maxHp: 110, totalInvested: 20 };
}

function makeTower(id: number, x: number, y: number): Tower {
  return {
    id,
    type: 'pistol',
    level: 1,
    padIndex: 0,
    cell: { x: Math.floor(x), y: Math.floor(y) },
    x,
    y,
    cooldown: 0,
    targetId: null,
    angle: 0,
    ramp: 0,
    totalInvested: 60,
  };
}

const ALL_LIMBS_TRUE = { leftArm: true, rightArm: true, leftLeg: true, rightLeg: true };

function allEventSamples(): GameEvent[] {
  return [
    { type: 'shot', towerId: 1, towerType: 'pistol', level: 4, fromX: 8, fromY: 2, toX: 4, toY: 5 },
    { type: 'shot', towerId: 2, towerType: 'mg', level: 3, fromX: 9, fromY: 4, toX: 6, toY: 6 },
    { type: 'shot', towerId: 3, towerType: 'grenade', level: 2, fromX: 10, fromY: 2, toX: 5, toY: 5 },
    { type: 'defenderShot', slot: 0, fromX: 12, fromY: 1, toX: 9.8, toY: 2.2 },
    { type: 'grenadeLaunched', projectileId: 5, fromX: 10, fromY: 2, toX: 5, toY: 5, duration: 0.75, level: 3 },
    { type: 'explosion', x: 5, y: 5, radius: 1.6, kind: 'grenade', level: 4 },
    { type: 'explosion', x: 6, y: 5.5, radius: 1.2, kind: 'chain', level: 4 },
    { type: 'damage', enemyId: 1, enemyType: 'walker', x: 5, y: 5, damage: 10, kind: 'pistol' },
    { type: 'damage', enemyId: 1, enemyType: 'walker', x: 5, y: 5, damage: 10, kind: 'mg' },
    { type: 'damage', enemyId: 1, enemyType: 'walker', x: 5, y: 5, damage: 10, kind: 'residual' },
    { type: 'damage', enemyId: 1, enemyType: 'walker', x: 5, y: 5, damage: 10, kind: 'flare' },
    { type: 'damage', enemyId: 1, enemyType: 'walker', x: 5, y: 5, damage: 40, kind: 'grenade' },
    { type: 'limbSevered', enemyId: 1, enemyType: 'brute', limb: 'leftArm', x: 5, y: 5, kind: 'grenade' },
    { type: 'limbSevered', enemyId: 2, enemyType: 'walker', limb: 'rightLeg', x: 6, y: 4, kind: 'chain' },
    { type: 'enemyKilled', enemyId: 3, enemyType: 'runner', x: 4.5, y: 4.5, kind: 'pistol', reward: 5, limbs: ALL_LIMBS_TRUE },
    { type: 'enemyKilled', enemyId: 4, enemyType: 'colossus', x: 7, y: 5, kind: 'grenade', reward: 120, limbs: ALL_LIMBS_TRUE },
    { type: 'enemyBreached', enemyId: 5, enemyType: 'walker', x: 11.5, y: 2, damage: 4, coreHp: 96 },
    { type: 'bossPhase', enemyId: 6, phase: 3, x: 7, y: 5 },
    { type: 'scream', enemyId: 7, x: 6, y: 6, radius: 2.6 },
    { type: 'barricadeHit', id: 1, tier: 2, x: 5.5, y: 5.5 },
    { type: 'barricadeBroken', id: 1, tier: 2, x: 5.5, y: 5.5 },
    { type: 'barricadeBuilt', id: 2, tier: 3, x: 6.5, y: 4.5 },
    { type: 'barricadeUpgraded', id: 2, tier: 4, x: 6.5, y: 4.5 },
    { type: 'barricadeSold', id: 3, x: 7.5, y: 3.5, refund: 10 },
    { type: 'towerBuilt', id: 4, towerType: 'mg', level: 1, padIndex: 0, x: 8.5, y: 2.5 },
    { type: 'towerUpgraded', id: 4, towerType: 'mg', level: 4, x: 8.5, y: 2.5 },
    { type: 'towerSold', id: 5, towerType: 'pistol', x: 9.5, y: 3.5, refund: 30 },
    { type: 'baseUpgraded', track: 'fortify', level: 1, cost: 80 },
    { type: 'repairAll', cost: 12, repaired: 5 },
    { type: 'waveStart', wave: 4, total: 30, isBoss: true, name: '첫 거대체' },
    { type: 'waveClear', wave: 4, reward: 80, nextWave: 5 },
    { type: 'abilityFlare', x: 5, y: 5, radius: 2.3, stunDuration: 2.5 },
    { type: 'abilityOverdrive', duration: 6 },
    { type: 'victory', wave: 12 },
    { type: 'defeat', wave: 5, kills: 10 },
  ];
}

/* ------------------------------------------------------------------ */
/* Concept palette discipline (neutral warm grayscale + crimson only)  */
/* ------------------------------------------------------------------ */

const NEUTRAL_TOKENS = [
  THERMAL.white,
  THERMAL.hot,
  THERMAL.hotSoft,
  THERMAL.coolWhite,
  THERMAL.coolGray,
  THERMAL.midGray,
  THERMAL.dimGray,
  THERMAL.faintGray,
  THERMAL.steel,
  THERMAL.steelLight,
  THERMAL.ink,
] as const;
const BLOOD_TOKENS = [
  THERMAL.bloodInk,
  THERMAL.bloodDark,
  THERMAL.bloodMid,
  THERMAL.blood,
  THERMAL.bloodLight,
] as const;
const CRIMSON_TOKENS = [
  THERMAL.crimson,
  THERMAL.crimsonBright,
  THERMAL.crimsonDim,
  THERMAL.crimsonDeep,
  THERMAL.warningDark,
  THERMAL.warning,
  THERMAL.warningBright,
] as const;

const NEUTRAL_SET = new Set<string>(NEUTRAL_TOKENS);
const BLOOD_SET = new Set<string>(BLOOD_TOKENS);
/** Bright crimson accent tokens (FX rings/sparks/embers — excludes dark blood-brown). */
const PURE_CRIMSON_SET = new Set<string>([
  THERMAL.crimson,
  THERMAL.crimsonBright,
  THERMAL.crimsonDim,
  THERMAL.crimsonDeep,
]);
const CRIMSON_SET = new Set<string>([...CRIMSON_TOKENS, ...BLOOD_TOKENS]);
const ALLOWED_COLORS = new Set<string>([...NEUTRAL_TOKENS, ...CRIMSON_TOKENS, ...BLOOD_TOKENS]);

function hexRgb(hex: string): { r: number; g: number; b: number } {
  const h = hex.replace('#', '');
  return {
    r: parseInt(h.slice(0, 2), 16),
    g: parseInt(h.slice(2, 4), 16),
    b: parseInt(h.slice(4, 6), 16),
  };
}

type HueFamily = 'neutral' | 'crimson' | 'forbidden';

/**
 * Classify a hex color under the redesign law: neutral warm grayscale (max-min ≤ 16)
 * or crimson/rose-red (red clearly dominant, green lowest, moderate blue).
 * Blue, teal, green, purple, magenta, yellow and orange all return 'forbidden'.
 */
function classifyColor(hex: string): HueFamily {
  if (!/^#[0-9a-fA-F]{6}$/.test(hex)) return 'forbidden';
  const { r, g, b } = hexRgb(hex);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max - min <= 16) return 'neutral';
  if (r > g + 16 && r > b + 12 && g <= b + 2 && b - g <= 48 && b < 140) return 'crimson';
  return 'forbidden';
}

const fxSource: string = readFileSync(new URL('../../src/render/fx.ts', import.meta.url), 'utf8');

function assertConceptColors(colors: Iterable<string>): void {
  for (const col of colors) {
    expect(ALLOWED_COLORS.has(col)).toBe(true);
    expect(classifyColor(col)).not.toBe('forbidden');
  }
}

function assertClean(...ctxs: FakeCtx[]): void {
  for (const c of ctxs) {
    expect(c.violations).toEqual([]);
    expect(c.nonFinite).toEqual([]);
    expect(c.balanced).toBe(true);
  }
}

/* ------------------------------------------------------------------ */
/* Pure helpers                                                        */
/* ------------------------------------------------------------------ */

describe('fx pure helpers', () => {
  it('grenadeArcHeight is a clamped 0..1..0 parabola', () => {
    expect(grenadeArcHeight(0)).toBe(0);
    expect(grenadeArcHeight(0.5)).toBe(1);
    expect(grenadeArcHeight(1)).toBe(0);
    expect(grenadeArcHeight(0.25)).toBeCloseTo(0.75, 6);
    expect(grenadeArcHeight(-3)).toBe(0);
    expect(grenadeArcHeight(4)).toBe(0);
    expect(grenadeArcHeight(Number.NaN)).toBe(0);
    for (let i = 0; i <= 20; i += 1) {
      const v = grenadeArcHeight(i / 20);
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(1);
    }
  });

  it('decayShake / shakeEnvelope clamp, decay monotonically and settle to zero', () => {
    expect(shakeEnvelope(-5)).toBe(0);
    expect(shakeEnvelope(Number.NaN)).toBe(0);
    expect(shakeEnvelope(3)).toBe(3);
    expect(shakeEnvelope(999)).toBe(MAX_SHAKE_PX);
    let v = 12;
    for (let i = 0; i < 8; i += 1) {
      const next = decayShake(v, 0.05);
      expect(next).toBeLessThan(v);
      v = next;
    }
    expect(v).toBeGreaterThan(0);
    for (let i = 0; i < 200; i += 1) v = decayShake(v, 0.05);
    expect(v).toBe(0);
    expect(decayShake(0, 0.05)).toBe(0);
    expect(decayShake(-1, 0.05)).toBe(0);
    expect(decayShake(5, -1)).toBe(5);
  });

  it('bloodSprayCountFor scales by enemy, cause and reduced motion', () => {
    expect(bloodSprayCountFor('colossus')).toBeGreaterThan(bloodSprayCountFor('brute'));
    expect(bloodSprayCountFor('brute')).toBeGreaterThan(bloodSprayCountFor('walker'));
    expect(bloodSprayCountFor('walker')).toBeGreaterThan(bloodSprayCountFor('runner'));
    expect(bloodSprayCountFor('walker', 'limb')).toBeLessThan(bloodSprayCountFor('walker', 'kill'));
    for (const t of ['walker', 'runner', 'brute', 'screamer', 'colossus'] as EnemyType[]) {
      const normal = bloodSprayCountFor(t, 'kill', false);
      const reduced = bloodSprayCountFor(t, 'kill', true);
      expect(reduced).toBeLessThan(normal);
      expect(reduced).toBeGreaterThanOrEqual(2);
    }
    // unknown type falls back safely
    expect(bloodSprayCountFor('mystery' as EnemyType)).toBeGreaterThan(0);
  });

  it('afterimageDurationFor / bloodDecalRadiusFor give boss the biggest values', () => {
    for (const t of ['walker', 'runner', 'brute', 'screamer', 'colossus'] as EnemyType[]) {
      const d = afterimageDurationFor(t);
      expect(d).toBeGreaterThanOrEqual(1.5);
      expect(d).toBeLessThanOrEqual(3.6);
      expect(bloodDecalRadiusFor(t)).toBeGreaterThan(0);
    }
    expect(afterimageDurationFor('colossus')).toBeGreaterThanOrEqual(3.0);
    expect(afterimageDurationFor('colossus')).toBeGreaterThan(afterimageDurationFor('walker'));
    expect(bloodDecalRadiusFor('colossus')).toBeGreaterThan(bloodDecalRadiusFor('brute'));
    expect(bloodDecalRadiusFor('brute')).toBeGreaterThan(bloodDecalRadiusFor('walker'));
  });

  it('nextDecalSlot fills sequentially then caps and reports wraps', () => {
    let write = 0;
    let count = 0;
    for (let i = 0; i < FX_CAPS.decals; i += 1) {
      const r = nextDecalSlot(write, count);
      expect(r.index).toBe(i);
      expect(r.wrapped).toBe(false);
      expect(r.count).toBe(i + 1);
      write = r.nextWrite;
      count = r.count;
    }
    expect(count).toBe(FX_CAPS.decals);
    expect(write).toBe(0);
    const wrapped = nextDecalSlot(write, count);
    expect(wrapped.index).toBe(0);
    expect(wrapped.wrapped).toBe(true);
    expect(wrapped.count).toBe(FX_CAPS.decals);
    expect(wrapped.nextWrite).toBe(1);
    expect(FX_CAPS.decals).toBe(160);
  });

  it('crawlStampDue stamps only after the interval and meaningful movement', () => {
    expect(crawlStampDue(0.5, 0.05)).toBe(false);
    expect(crawlStampDue(0.5, CRAWL_STAMP_INTERVAL - 0.001)).toBe(false);
    expect(crawlStampDue(0.14, CRAWL_STAMP_INTERVAL)).toBe(true);
    expect(crawlStampDue(0.05, CRAWL_STAMP_INTERVAL)).toBe(true);
    expect(crawlStampDue(0.01, 0.5)).toBe(false);
    expect(crawlStampDue(0, 0.5)).toBe(false);
    expect(crawlStampDue(Number.NaN, 0.5)).toBe(false);
    expect(crawlStampDue(0.2, Number.NaN)).toBe(false);
  });

  it('integrateGib launches, bounces, lands once and comes to rest', () => {
    const g = {
      x: 5,
      y: 5,
      z: 0.3,
      vx: 1.5,
      vy: -0.8,
      vz: 4.2,
      rot: 0,
      vrot: 5,
      bounces: 0,
      resting: false,
    };
    expect(GIB_GRAVITY).toBeGreaterThan(0);
    // zero / invalid dt is a no-op
    const before = { ...g };
    expect(integrateGib(g, 0)).toEqual({ bounced: false, landedFirst: false });
    expect(g).toEqual(before);

    let bounces = 0;
    let firstLandings = 0;
    let maxZ = 0;
    let minZ = g.z;
    for (let i = 0; i < 240; i += 1) {
      const res = integrateGib(g, 1 / 60);
      if (res.bounced) bounces += 1;
      if (res.landedFirst) firstLandings += 1;
      maxZ = Math.max(maxZ, g.z);
      minZ = Math.min(minZ, g.z);
    }
    expect(maxZ).toBeGreaterThan(0.6);
    expect(minZ).toBeGreaterThanOrEqual(0);
    expect(bounces).toBeGreaterThanOrEqual(1);
    expect(firstLandings).toBe(1);
    expect(g.resting).toBe(true);
    expect(g.z).toBe(0);
    expect(g.bounces).toBeGreaterThanOrEqual(1);
    // resting gibs stay put
    const pos = { x: g.x, y: g.y, rot: g.rot };
    for (let i = 0; i < 30; i += 1) {
      const res = integrateGib(g, 1 / 60);
      expect(res.bounced).toBe(false);
      expect(res.landedFirst).toBe(false);
    }
    expect(g.x).toBe(pos.x);
    expect(g.y).toBe(pos.y);
    expect(g.rot).toBe(pos.rot);
  });
});

/* ------------------------------------------------------------------ */
/* Headless system behaviour (no DOM)                                  */
/* ------------------------------------------------------------------ */

describe('FxSystem without DOM', () => {
  it('resize never creates a decal layer and draw calls are no-ops/safe', () => {
    const fx = new FxSystem();
    expect(() => fx.resize(1280, 720, 2, PROJ)).not.toThrow();
    expect(fx.hasDecalLayer()).toBe(false);

    fx.update(0.016, emptyState(), PROJ, 0.1, FX_ON);
    fx.handleEvents(allEventSamples());
    const state = emptyState({
      barricades: [makeBarricade(1, 5.5, 5.5), makeBarricade(2, 6.5, 3.5)],
      towers: [makeTower(1, 8.5, 2.5), makeTower(2, 9.5, 4.5)],
      projectiles: [
        { id: 7, kind: 'grenade', sourceTowerId: 1, towerLevel: 4, fromX: 8, fromY: 2, toX: 4, toY: 6, x: 6, y: 4, elapsed: 0.3, duration: 0.75 },
      ],
      heatZones: [{ id: 1, x: 5, y: 5, radius: 1.3, remaining: 1.8, totalDuration: 2.5, dps: 14, sourceLevel: 3 }],
    });
    const main = newCtx();
    const glow = newCtx();
    for (let i = 0; i < 6; i += 1) {
      fx.update(0.016, state, PROJ, 0.1 + i * 0.016, FX_ON);
      fx.drawDecals(main);
      fx.drawGround(main, PROJ, state, 0.1 + i * 0.016);
      fx.drawAir(main, glow, PROJ, state, 0.1 + i * 0.016);
      fx.drawAir(main, null, PROJ, state, 0.1 + i * 0.016);
    }
    assertClean(main, glow);
    expect(main.drawImages.length).toBe(0);
    expect(main.calls).toBeGreaterThan(50);
    // shake offset is finite
    const off = fx.getShakeOffset(0.3);
    expect(Number.isFinite(off.x) && Number.isFinite(off.y)).toBe(true);
  });

  it('tolerates empty arrays, unknown events and never-allocated state', () => {
    const fx = new FxSystem();
    expect(() => fx.handleEvents([])).not.toThrow();
    expect(() => fx.handleEvents(undefined as unknown as GameEvent[])).not.toThrow();
    expect(() =>
      fx.handleEvents([null, undefined, {}, { type: 'mystery' }, { type: 'shot' }] as unknown as GameEvent[]),
    ).not.toThrow();
    fx.update(0.016, emptyState(), PROJ, 0, FX_ON);
    const c = fx.debugCounts();
    expect(c.gibs).toBe(0);
    expect(c.afterimages).toBe(0);
    expect(c.stamps).toBe(0);
    // malformed numeric fields are ignored rather than producing NaN geometry
    fx.handleEvents([
      { type: 'explosion', x: Number.NaN, y: 2, radius: 1, kind: 'grenade', level: 1 },
      { type: 'shot', towerId: 1, towerType: 'pistol', level: 1, fromX: Number.NaN, fromY: 0, toX: 1, toY: 1 },
    ]);
    fx.update(0.016, emptyState(), PROJ, 0, FX_ON);
    expect(fx.debugCounts().rings).toBe(0);
    expect(fx.debugCounts().tracers).toBe(0);
  });

  it('event mapping produces the expected effect families', () => {
    const fx = new FxSystem();
    fx.update(0.016, emptyState(), PROJ, 0, FX_ON);

    fx.handleEvents([{ type: 'shot', towerId: 1, towerType: 'pistol', level: 4, fromX: 8, fromY: 2, toX: 4, toY: 5 }]);
    fx.update(0.016, emptyState(), PROJ, 0.1, FX_ON);
    expect(fx.debugCounts().tracers).toBe(1);
    expect(fx.debugCounts().muzzles).toBe(1);
    expect(fx.debugCounts().particles).toBeGreaterThan(0);

    // dt clamp: a huge dt must not expire everything at once
    const fx2 = new FxSystem();
    fx2.update(0.016, emptyState(), PROJ, 0, FX_ON);
    fx2.handleEvents([{ type: 'shot', towerId: 1, towerType: 'pistol', level: 1, fromX: 8, fromY: 2, toX: 4, toY: 5 }]);
    fx2.update(10, emptyState(), PROJ, 0.1, FX_ON);
    expect(fx2.debugCounts().tracers).toBe(1);

    // MG: tracer + tiny muzzle, no burst of sparks
    const fxMg = new FxSystem();
    fxMg.update(0.016, emptyState(), PROJ, 0, FX_ON);
    fxMg.handleEvents([{ type: 'shot', towerId: 2, towerType: 'mg', level: 3, fromX: 9, fromY: 4, toX: 6, toY: 6 }]);
    fxMg.update(0.016, emptyState(), PROJ, 0.1, FX_ON);
    expect(fxMg.debugCounts().tracers).toBe(1);
    expect(fxMg.debugCounts().muzzles).toBe(1);
    expect(fxMg.debugCounts().particles).toBe(0);

    // defender shot
    const fxDef = new FxSystem();
    fxDef.update(0.016, emptyState(), PROJ, 0, FX_ON);
    fxDef.handleEvents([{ type: 'defenderShot', slot: 1, fromX: 12, fromY: 1.2, toX: 10, toY: 2 }]);
    fxDef.update(0.016, emptyState(), PROJ, 0.1, FX_ON);
    expect(fxDef.debugCounts().tracers).toBe(1);
    expect(fxDef.debugCounts().muzzles).toBe(1);

    // grenade launched: smoke puff + muzzle flash, no tracer (projectile comes from state)
    const fxGl = new FxSystem();
    fxGl.update(0.016, emptyState(), PROJ, 0, FX_ON);
    fxGl.handleEvents([{ type: 'grenadeLaunched', projectileId: 1, fromX: 10, fromY: 2, toX: 5, toY: 5, duration: 0.75, level: 2 }]);
    fxGl.update(0.016, emptyState(), PROJ, 0.1, FX_ON);
    expect(fxGl.debugCounts().muzzles).toBe(1);
    expect(fxGl.debugCounts().tracers).toBe(0);
    expect(fxGl.debugCounts().particles).toBeGreaterThanOrEqual(3);
  });

  it('caps hold under event storms and every pool drains after its lifetime', () => {
    const fx = new FxSystem();
    fx.update(0.016, emptyState(), PROJ, 0, FX_ON);
    const storm: GameEvent[] = [];
    for (let i = 0; i < 60; i += 1) {
      storm.push({ type: 'explosion', x: 3 + (i % 8), y: 2 + (i % 6), radius: 1.8, kind: i % 3 === 0 ? 'chain' : 'grenade', level: 4 });
      storm.push({ type: 'limbSevered', enemyId: i, enemyType: 'brute', limb: 'leftArm', x: 4 + (i % 7), y: 3, kind: 'grenade' });
      storm.push({ type: 'enemyKilled', enemyId: i, enemyType: i % 5 === 0 ? 'colossus' : 'walker', x: 5, y: 4, kind: 'grenade', reward: 5, limbs: ALL_LIMBS_TRUE });
      storm.push({ type: 'shot', towerId: i, towerType: 'mg', level: 4, fromX: 9, fromY: 2, toX: 6, toY: 5 });
      storm.push({ type: 'shot', towerId: i, towerType: 'pistol', level: 4, fromX: 9, fromY: 2, toX: 6, toY: 5 });
      storm.push({ type: 'damage', enemyId: i, enemyType: 'walker', x: 6, y: 5, damage: 5, kind: 'mg' });
      storm.push({ type: 'bossPhase', enemyId: i, phase: 3, x: 7, y: 5 });
      storm.push({ type: 'scream', enemyId: i, x: 6, y: 6, radius: 2.6 });
      storm.push({ type: 'abilityFlare', x: 5, y: 5, radius: 2.3, stunDuration: 2.5 });
    }
    for (let round = 0; round < 12; round += 1) {
      fx.handleEvents(storm);
      fx.update(0.016, emptyState(), PROJ, round * 0.016, FX_ON);
      const c = fx.debugCounts();
      expect(c.particles).toBeLessThanOrEqual(FX_CAPS.particles);
      expect(c.gibs).toBeLessThanOrEqual(FX_CAPS.gibs);
      expect(c.tracers).toBeLessThanOrEqual(FX_CAPS.tracers);
      expect(c.rings).toBeLessThanOrEqual(FX_CAPS.rings);
      expect(c.afterimages).toBeLessThanOrEqual(FX_CAPS.afterimages);
      expect(c.muzzles).toBeLessThanOrEqual(FX_CAPS.muzzles);
      expect(c.hotspots).toBeLessThanOrEqual(FX_CAPS.hotspots);
      expect(c.stamps).toBeLessThanOrEqual(FX_CAPS.decals);
    }
    // pools were actually exercised
    const peak = fx.debugCounts();
    expect(peak.stamps).toBe(FX_CAPS.decals);
    expect(peak.particles).toBeGreaterThan(0);
    expect(peak.gibs).toBeGreaterThan(0);
    expect(peak.rings).toBeGreaterThan(0);
    expect(peak.afterimages).toBeGreaterThan(0);

    // all transient pools drain (13 seconds of 0.05 steps)
    for (let i = 0; i < 260; i += 1) fx.update(0.05, emptyState(), PROJ, 2 + i * 0.05, FX_ON);
    const c = fx.debugCounts();
    expect(c.particles).toBe(0);
    expect(c.gibs).toBe(0);
    expect(c.tracers).toBe(0);
    expect(c.muzzles).toBe(0);
    expect(c.rings).toBe(0);
    expect(c.afterimages).toBe(0);
    expect(c.hotspots).toBe(0);
    expect(fx.shakeIntensity()).toBe(0);
    // decals persist
    expect(c.stamps).toBe(FX_CAPS.decals);
  });

  it('reset clears pools, stamps, shake, crawl tracking and deferred pulses', () => {
    const fx = new FxSystem();
    fx.update(0.016, emptyState(), PROJ, 0, FX_ON);
    fx.handleEvents(allEventSamples());
    fx.update(0.016, emptyState(), PROJ, 0.02, FX_ON);
    expect(fx.debugCounts().stamps).toBeGreaterThan(0);
    expect(fx.shakeIntensity()).toBeGreaterThan(0);

    fx.reset();
    const c = fx.debugCounts();
    expect(c).toEqual({ particles: 0, gibs: 0, tracers: 0, rings: 0, afterimages: 0, muzzles: 0, stamps: 0, hotspots: 0, crawlTracks: 0 });
    expect(fx.shakeIntensity()).toBe(0);
    expect(fx.getShakeOffset(1.234)).toEqual({ x: 0, y: 0 });
    expect(fx.decalStampCount()).toBe(0);
    expect(fx.decalRebuildCount()).toBe(0);
    // update after reset is stable
    fx.update(0.016, emptyState(), PROJ, 0.02, FX_ON);
    expect(fx.debugCounts().particles).toBe(0);
  });
});

/* ------------------------------------------------------------------ */
/* Shake + reduced motion                                              */
/* ------------------------------------------------------------------ */

describe('FxSystem shake & reduced motion', () => {
  it('reducedMotion reduces particle counts and disables shake', () => {
    const make = (): FxSystem => {
      const fx = new FxSystem();
      fx.resize(1280, 720, 1, PROJ);
      return fx;
    };
    const a = make();
    const b = make();
    a.update(0.016, emptyState(), PROJ, 0, FX_ON);
    b.update(0.016, emptyState(), PROJ, 0, FX_REDUCED);
    const events: GameEvent[] = [
      { type: 'explosion', x: 5, y: 5, radius: 1.6, kind: 'grenade', level: 4 },
      { type: 'enemyKilled', enemyId: 1, enemyType: 'walker', x: 6, y: 5, kind: 'grenade', reward: 5, limbs: ALL_LIMBS_TRUE },
      { type: 'limbSevered', enemyId: 2, enemyType: 'walker', limb: 'leftLeg', x: 6, y: 4, kind: 'grenade' },
    ];
    a.handleEvents(events);
    b.handleEvents(events);
    a.update(0.016, emptyState(), PROJ, 0.1, FX_ON);
    b.update(0.016, emptyState(), PROJ, 0.1, FX_REDUCED);
    const ca = a.debugCounts();
    const cb = b.debugCounts();
    expect(ca.particles).toBeGreaterThan(0);
    expect(cb.particles).toBeGreaterThan(0);
    expect(cb.particles).toBeLessThan(ca.particles);
    expect(ca.gibs).toBe(1);
    expect(cb.gibs).toBe(1);
    expect(ca.afterimages).toBe(1);
    expect(cb.afterimages).toBe(1);
    expect(a.shakeIntensity()).toBeGreaterThan(0);
    expect(b.shakeIntensity()).toBe(0);
    expect(b.getShakeOffset(0.37)).toEqual({ x: 0, y: 0 });
    const off = a.getShakeOffset(0.37);
    expect(Math.abs(off.x) + Math.abs(off.y)).toBeGreaterThan(0);
  });

  it('effects.shake=false disables accumulation and zeroes existing shake', () => {
    const fx = new FxSystem();
    fx.update(0.016, emptyState(), PROJ, 0, FX_ON);
    fx.handleEvents([{ type: 'bossPhase', enemyId: 1, phase: 3, x: 6, y: 5 }]);
    fx.update(0.016, emptyState(), PROJ, 0.1, FX_ON);
    expect(fx.shakeIntensity()).toBeGreaterThan(0);

    fx.update(0.016, emptyState(), PROJ, 0.2, FX_NO_SHAKE);
    expect(fx.shakeIntensity()).toBe(0);
    expect(fx.getShakeOffset(0.5)).toEqual({ x: 0, y: 0 });
    fx.handleEvents([{ type: 'explosion', x: 5, y: 5, radius: 1.8, kind: 'grenade', level: 4 }]);
    fx.update(0.016, emptyState(), PROJ, 0.3, FX_NO_SHAKE);
    expect(fx.shakeIntensity()).toBe(0);
  });

  it('shake is capped for huge events and decays over time', () => {
    const fx = new FxSystem();
    fx.update(0.016, emptyState(), PROJ, 0, FX_ON);
    fx.handleEvents([
      { type: 'bossPhase', enemyId: 1, phase: 3, x: 6, y: 5 },
      { type: 'explosion', x: 6, y: 5, radius: 1.8, kind: 'grenade', level: 4 },
      { type: 'abilityFlare', x: 6, y: 5, radius: 2.3, stunDuration: 2.5 },
      { type: 'enemyBreached', enemyId: 2, enemyType: 'colossus', x: 11, y: 2, damage: 30, coreHp: 70 },
    ]);
    fx.update(0.016, emptyState(), PROJ, 0.02, FX_ON);
    const start = fx.shakeIntensity();
    expect(start).toBeGreaterThan(8);
    expect(start).toBeLessThanOrEqual(MAX_SHAKE_PX);
    let prev = start;
    for (let i = 0; i < 10; i += 1) {
      fx.update(0.05, emptyState(), PROJ, 0.2 + i * 0.05, FX_ON);
      const now = fx.shakeIntensity();
      expect(now).toBeLessThan(prev);
      prev = now;
    }
    for (let i = 0; i < 80; i += 1) fx.update(0.05, emptyState(), PROJ, 1 + i * 0.05, FX_ON);
    expect(fx.shakeIntensity()).toBe(0);
    const off = fx.getShakeOffset(1.2);
    expect(off).toEqual({ x: 0, y: 0 });
  });

  it('shake strength ordering: bossPhase > explosion > limbSevered, breach medium', () => {
    const measure = (ev: GameEvent): number => {
      const fx = new FxSystem();
      fx.update(0.016, emptyState(), PROJ, 0, FX_ON);
      fx.handleEvents([ev]);
      fx.update(0.016, emptyState(), PROJ, 0.02, FX_ON);
      return fx.shakeIntensity();
    };
    const boss = measure({ type: 'bossPhase', enemyId: 1, phase: 3, x: 6, y: 5 });
    const boom = measure({ type: 'explosion', x: 5, y: 5, radius: 1.5, kind: 'grenade', level: 2 });
    const breach = measure({ type: 'enemyBreached', enemyId: 2, enemyType: 'walker', x: 11, y: 2, damage: 4, coreHp: 90 });
    const limb = measure({ type: 'limbSevered', enemyId: 3, enemyType: 'walker', limb: 'leftArm', x: 5, y: 5, kind: 'grenade' });
    expect(boss).toBeGreaterThan(boom);
    expect(boom).toBeGreaterThan(breach);
    expect(breach).toBeGreaterThan(limb);
    expect(limb).toBeGreaterThan(0);
    // larger explosions shake more; chain adds a kick
    const big = measure({ type: 'explosion', x: 5, y: 5, radius: 1.8, kind: 'grenade', level: 4 });
    const small = measure({ type: 'explosion', x: 5, y: 5, radius: 1.35, kind: 'grenade', level: 1 });
    expect(big).toBeGreaterThan(small);
    const chain = measure({ type: 'explosion', x: 5, y: 5, radius: 1.2, kind: 'chain', level: 4 });
    expect(chain).toBeGreaterThan(0);
  });
});

/* ------------------------------------------------------------------ */
/* Event visual families                                               */
/* ------------------------------------------------------------------ */

describe('FxSystem event visuals', () => {
  it('explosion: flash core, shockwave rings, scorch decal, ember hotspot, crimson accents (no blood tokens)', () => {
    const fx = new FxSystem();
    fx.resize(1280, 720, 1, PROJ);
    fx.update(0.016, emptyState(), PROJ, 0, FX_ON);
    fx.handleEvents([{ type: 'explosion', x: 6, y: 5, radius: 1.8, kind: 'grenade', level: 4 }]);
    fx.update(0.016, emptyState(), PROJ, 0.02, FX_ON);
    const c = fx.debugCounts();
    expect(c.rings).toBeGreaterThanOrEqual(3); // core + 2 shockwaves (+ residual ripple at Lv3+)
    expect(c.hotspots).toBe(1);
    expect(c.stamps).toBe(1);
    expect(c.particles).toBeGreaterThan(20);
    expect(c.gibs).toBe(0);
    expect(c.afterimages).toBe(0);

    const main = newCtx();
    fx.drawGround(main, PROJ, emptyState(), 0.3);
    fx.drawAir(main, null, PROJ, emptyState(), 0.3);
    assertClean(main);
    expect(main.colors.size).toBeGreaterThan(0);
    const colors = [...main.colors];
    assertConceptColors(colors);
    expect(colors.some((col) => col === THERMAL.crimson || col === THERMAL.crimsonBright)).toBe(true);
    expect(colors.some((col) => col === THERMAL.hot || col === THERMAL.white || col === THERMAL.hotSoft)).toBe(true);
    expect(colors.some((col) => BLOOD_SET.has(col))).toBe(false);
    // ember hotspot expires
    for (let i = 0; i < 140; i += 1) fx.update(0.05, emptyState(), PROJ, 0.4 + i * 0.05, FX_ON);
    expect(fx.debugCounts().hotspots).toBe(0);
  });

  it('limbSevered: gib physics lands, bleeds and stamps a landing blood decal', () => {
    const fx = new FxSystem();
    fx.resize(1280, 720, 1, PROJ);
    fx.update(0.016, emptyState(), PROJ, 0, FX_ON);
    fx.handleEvents([{ type: 'limbSevered', enemyId: 1, enemyType: 'brute', limb: 'leftLeg', x: 5, y: 5, kind: 'grenade' }]);
    fx.update(0.016, emptyState(), PROJ, 0.02, FX_ON);
    let c = fx.debugCounts();
    expect(c.gibs).toBe(1);
    expect(c.stamps).toBe(1); // initial splatter
    expect(c.particles).toBeGreaterThanOrEqual(bloodSprayCountFor('brute', 'limb', false));
    expect(fx.shakeIntensity()).toBeGreaterThan(0);

    const main = newCtx();
    fx.drawAir(main, null, PROJ, emptyState(), 0.05);
    assertClean(main);
    const usedBlood = [...main.colors].some((col) => BLOOD_SET.has(col));
    expect(usedBlood).toBe(true);
    assertConceptColors(main.colors);
    // severed stump carries vivid crimson rim + dark clot core
    expect(main.colors.has(THERMAL.bloodLight)).toBe(true);
    expect(main.colors.has(THERMAL.bloodInk)).toBe(true);

    // let the gib bounce / land / cool
    let stampedAfterFlight = 0;
    for (let i = 0; i < 70; i += 1) {
      fx.update(0.05, emptyState(), PROJ, 0.1 + i * 0.05, FX_ON);
      if (fx.debugCounts().stamps >= 2) {
        stampedAfterFlight = fx.debugCounts().stamps;
        break;
      }
    }
    expect(stampedAfterFlight).toBeGreaterThanOrEqual(2);
    // eventually expires (~2.9s max + landing)
    for (let i = 0; i < 80; i += 1) fx.update(0.05, emptyState(), PROJ, 4 + i * 0.05, FX_ON);
    c = fx.debugCounts();
    expect(c.gibs).toBe(0);
    expect(c.particles).toBe(0);
  });

  it('enemyKilled: blood decal + spray + afterimage (boss bigger/longer) + embers', () => {
    const walker = new FxSystem();
    const boss = new FxSystem();
    walker.update(0.016, emptyState(), PROJ, 0, FX_ON);
    boss.update(0.016, emptyState(), PROJ, 0, FX_ON);
    walker.handleEvents([{ type: 'enemyKilled', enemyId: 1, enemyType: 'walker', x: 5, y: 4, kind: 'pistol', reward: 5, limbs: ALL_LIMBS_TRUE }]);
    boss.handleEvents([{ type: 'enemyKilled', enemyId: 2, enemyType: 'colossus', x: 6, y: 5, kind: 'pistol', reward: 120, limbs: ALL_LIMBS_TRUE }]);
    walker.update(0.016, emptyState(), PROJ, 0.02, FX_ON);
    boss.update(0.016, emptyState(), PROJ, 0.02, FX_ON);

    expect(walker.debugCounts().afterimages).toBe(1);
    expect(boss.debugCounts().afterimages).toBe(1);
    expect(walker.debugCounts().stamps).toBe(1);
    expect(boss.debugCounts().stamps).toBe(3); // boss leaves extra splatters
    expect(boss.debugCounts().particles).toBeGreaterThan(walker.debugCounts().particles);
    expect(boss.shakeIntensity()).toBeGreaterThan(walker.shakeIntensity());

    // decal layer got painted with blood colors only
    const main = newCtx();
    walker.drawAir(main, null, PROJ, emptyState(), 0.05);
    assertClean(main);
    expect([...main.colors].some((col) => BLOOD_SET.has(col))).toBe(true);

    // death poses: walker 2.0s, colossus 3.4s (non-explosive kills)
    for (let i = 0; i < 40; i += 1) {
      walker.update(0.05, emptyState(), PROJ, 0.1 + i * 0.05, FX_ON);
      boss.update(0.05, emptyState(), PROJ, 0.1 + i * 0.05, FX_ON);
    }
    expect(walker.debugCounts().afterimages).toBe(0); // ~2.03s > 2.0s
    expect(boss.debugCounts().afterimages).toBe(1); // still ~2.03s < 3.4s
    for (let i = 0; i < 30; i += 1) boss.update(0.05, emptyState(), PROJ, 2.5 + i * 0.05, FX_ON);
    expect(boss.debugCounts().afterimages).toBe(0); // ~3.53s > 3.4s
  });

  it('enemyBreached: warm-white impact + crimson threat pulse at the base, medium shake', () => {
    const fx = new FxSystem();
    fx.resize(1280, 720, 1, PROJ);
    fx.update(0.016, emptyState(), PROJ, 0, FX_ON);
    fx.handleEvents([{ type: 'enemyBreached', enemyId: 1, enemyType: 'walker', x: 11.5, y: 2, damage: 4, coreHp: 90 }]);
    fx.update(0.016, emptyState(), PROJ, 0.02, FX_ON);
    expect(fx.debugCounts().rings).toBeGreaterThanOrEqual(3);

    const ground = newCtx();
    const air = newCtx();
    // advance a little so delayed rings appear
    fx.update(0.05, emptyState(), PROJ, 0.07, FX_ON);
    fx.drawGround(ground, PROJ, emptyState(), 0.07);
    fx.drawAir(air, null, PROJ, emptyState(), 0.07);
    assertClean(ground, air);
    // crimson threat ring at the base + crimson embers; still no blood decal tokens
    expect(ground.colors.has(THERMAL.crimson)).toBe(true);
    const all = [...ground.colors, ...air.colors];
    assertConceptColors(all);
    expect(all.some((col) => BLOOD_SET.has(col))).toBe(false);
    expect(BASE_CENTER.x).toBeGreaterThan(10);
  });

  it('bossPhase / scream / abilityFlare create rings, particles and proper shake', () => {
    const fx = new FxSystem();
    fx.resize(1280, 720, 1, PROJ);
    fx.update(0.016, emptyState(), PROJ, 0, FX_ON);
    fx.handleEvents([
      { type: 'bossPhase', enemyId: 1, phase: 2, x: 7, y: 5 },
      { type: 'scream', enemyId: 2, x: 6, y: 6, radius: 2.6 },
      { type: 'abilityFlare', x: 5, y: 5, radius: 2.3, stunDuration: 2.5 },
    ]);
    fx.update(0.016, emptyState(), PROJ, 0.02, FX_ON);
    const c = fx.debugCounts();
    expect(c.rings).toBeGreaterThanOrEqual(8);
    expect(c.particles).toBeGreaterThan(30);
    expect(fx.shakeIntensity()).toBeGreaterThan(8);

    const main = newCtx();
    const glow = newCtx();
    fx.drawGround(main, PROJ, emptyState(), 0.1);
    fx.drawAir(main, glow, PROJ, emptyState(), 0.1);
    assertClean(main, glow);
    for (const col of [...main.colors, ...glow.colors]) expect(ALLOWED_COLORS.has(col)).toBe(true);
    expect(glow.calls).toBeGreaterThan(0);
  });

  it('construction, repairAll and overdrive pulses read state positions', () => {
    const fx = new FxSystem();
    fx.resize(1280, 720, 1, PROJ);
    const state = emptyState({
      barricades: [makeBarricade(1, 5.5, 5.5), makeBarricade(2, 6.5, 3.5)],
      towers: [makeTower(1, 8.5, 2.5), makeTower(2, 9.5, 4.5)],
    });
    fx.update(0.016, state, PROJ, 0, FX_ON);
    fx.handleEvents([
      { type: 'barricadeBuilt', id: 1, tier: 2, x: 5.5, y: 5.5 },
      { type: 'towerUpgraded', id: 1, towerType: 'pistol', level: 3, x: 8.5, y: 2.5 },
      { type: 'barricadeSold', id: 2, x: 6.5, y: 3.5, refund: 10 },
      { type: 'baseUpgraded', track: 'armory', level: 2, cost: 180 },
    ]);
    fx.update(0.016, state, PROJ, 0.02, FX_ON);
    const afterBuild = fx.debugCounts();
    expect(afterBuild.rings).toBeGreaterThanOrEqual(4);
    expect(afterBuild.particles).toBeGreaterThan(0);

    fx.handleEvents([
      { type: 'repairAll', cost: 12, repaired: 4 },
      { type: 'abilityOverdrive', duration: 6 },
    ]);
    fx.update(0.016, state, PROJ, 0.04, FX_ON);
    const afterPulses = fx.debugCounts();
    // repairAll: 2 barricades + base; overdrive: base 2 rings + 2 tower cores
    expect(afterPulses.rings).toBeGreaterThanOrEqual(afterBuild.rings + 5);
    expect(afterPulses.rings).toBeLessThanOrEqual(FX_CAPS.rings);

    const main = newCtx();
    fx.drawGround(main, PROJ, state, 0.1);
    fx.drawAir(main, null, PROJ, state, 0.1);
    assertClean(main);
    for (const col of main.colors) expect(ALLOWED_COLORS.has(col)).toBe(true);
  });

  it('heat zones, projectiles and all event samples draw within the monochrome/blood palette', () => {
    const fx = new FxSystem();
    fx.resize(1280, 720, 1, PROJ);
    const state = emptyState({
      barricades: [makeBarricade(1, 5.5, 5.5)],
      towers: [makeTower(1, 8.5, 2.5)],
      enemies: [makeEnemy({ id: 999, x: 3, y: 3, hp: 20, limbs: { leftArm: true, rightArm: true, leftLeg: false, rightLeg: false } })],
      projectiles: [
        { id: 7, kind: 'grenade', sourceTowerId: 1, towerLevel: 4, fromX: 8, fromY: 2, toX: 4, toY: 6, x: 6, y: 4, elapsed: 0.3, duration: 0.75 },
        { id: 8, kind: 'grenade', sourceTowerId: 1, towerLevel: 1, fromX: 8, fromY: 2, toX: 4, toY: 6, x: 4, y: 6, elapsed: 0.75, duration: 0.75 },
      ],
      heatZones: [
        { id: 1, x: 5, y: 5, radius: 1.4, remaining: 1.8, totalDuration: 3, dps: 18, sourceLevel: 4 },
        { id: 2, x: 7, y: 4, radius: 1.2, remaining: 0.2, totalDuration: 2.5, dps: 14, sourceLevel: 3 },
      ],
    });
    fx.update(0.016, state, PROJ, 0, FX_ON);
    fx.handleEvents(allEventSamples());
    fx.update(0.016, state, PROJ, 0.02, FX_ON);

    const main = newCtx();
    const glow = newCtx();
    fx.drawDecals(main);
    fx.drawGround(main, PROJ, state, 0.25);
    fx.drawAir(main, glow, PROJ, state, 0.25);
    fx.drawGround(main, PROJ, state, 1.3);
    fx.drawAir(main, glow, PROJ, state, 1.3);
    assertClean(main, glow);
    expect(main.calls).toBeGreaterThan(100);
    expect(glow.calls).toBeGreaterThan(0);
    for (const col of [...main.colors, ...glow.colors]) {
      expect(ALLOWED_COLORS.has(col)).toBe(true);
    }
    // heat zone & blood both rendered
    expect(main.colors.has(THERMAL.blood) || main.colors.has(THERMAL.bloodMid)).toBe(true);
    expect(main.colors.has(THERMAL.coolWhite) || main.colors.has(THERMAL.hot)).toBe(true);
  });

  it('MG rapid fire stays within tracer/muzzle caps', () => {
    const fx = new FxSystem();
    fx.resize(1280, 720, 1, PROJ);
    fx.update(0.016, emptyState(), PROJ, 0, FX_ON);
    for (let i = 0; i < 120; i += 1) {
      fx.handleEvents([{ type: 'shot', towerId: 1, towerType: 'mg', level: 4, fromX: 9, fromY: 3, toX: 6, toY: 5 }]);
      fx.update(0.016, emptyState(), PROJ, i * 0.016, FX_ON);
      const c = fx.debugCounts();
      expect(c.tracers).toBeLessThanOrEqual(FX_CAPS.tracers);
      expect(c.muzzles).toBeLessThanOrEqual(FX_CAPS.muzzles);
      expect(c.particles).toBeLessThanOrEqual(FX_CAPS.particles);
    }
    const main = newCtx();
    fx.drawAir(main, null, PROJ, emptyState(), 2);
    assertClean(main);
  });
});

/* ------------------------------------------------------------------ */
/* Crawling blood trail                                                */
/* ------------------------------------------------------------------ */

describe('FxSystem crawling blood trail', () => {
  it('stamps skitter decals for legless moving crawlers at the configured cadence', () => {
    const fx = new FxSystem();
    fx.resize(1280, 720, 1, PROJ);
    const e = makeEnemy({ id: 42, x: 2, y: 3, speed: 0.6, limbs: { leftArm: true, rightArm: true, leftLeg: false, rightLeg: false } });
    const state = emptyState({ enemies: [e] });
    fx.update(0.016, state, PROJ, 0, FX_ON);
    expect(fx.debugCounts().crawlTracks).toBe(1);

    // 3 updates × 0.05s: moved 0.09 tiles, timer 0.15s < 0.18s → no stamp yet
    for (let i = 0; i < 3; i += 1) {
      e.x += 0.03;
      fx.update(0.05, state, PROJ, i * 0.05, FX_ON);
    }
    expect(fx.decalStampCount()).toBe(0);

    // 4th update: timer = 0.20s, moved 0.15 tiles → stamp
    e.x += 0.04;
    fx.update(0.05, state, PROJ, 0.2, FX_ON);
    expect(fx.decalStampCount()).toBe(1);

    // keeps dragging: next stamp after another interval
    for (let i = 0; i < 4; i += 1) {
      e.x += 0.03;
      fx.update(0.05, state, PROJ, 0.3 + i * 0.05, FX_ON);
    }
    expect(fx.decalStampCount()).toBe(2);
  });

  it('ignores non-crawling, stunned, dead and stationary enemies, and prunes trackers', () => {
    const fx = new FxSystem();
    fx.resize(1280, 720, 1, PROJ);
    const twoLegs = makeEnemy({ id: 1, x: 2, y: 2 });
    const oneLeg = makeEnemy({ id: 2, x: 2, y: 3, limbs: { leftArm: true, rightArm: true, leftLeg: false, rightLeg: true } });
    const stunned = makeEnemy({
      id: 3,
      x: 2,
      y: 4,
      moveState: 'stunned',
      limbs: { leftArm: true, rightArm: true, leftLeg: false, rightLeg: false },
    });
    const dead = makeEnemy({
      id: 4,
      x: 2,
      y: 5,
      hp: 0,
      limbs: { leftArm: true, rightArm: true, leftLeg: false, rightLeg: false },
    });
    const still = makeEnemy({
      id: 5,
      x: 5,
      y: 5,
      limbs: { leftArm: true, rightArm: true, leftLeg: false, rightLeg: false },
    });
    const state = emptyState({ enemies: [twoLegs, oneLeg, stunned, dead, still] });
    for (let i = 0; i < 8; i += 1) {
      twoLegs.x += 0.05;
      oneLeg.x += 0.05;
      stunned.x += 0.05;
      dead.x += 0.05;
      fx.update(0.05, state, PROJ, i * 0.05, FX_ON);
    }
    expect(fx.decalStampCount()).toBe(0);
    // only the living, non-stunned legless crawler is tracked; stationary one is tracked but not stamped
    expect(fx.debugCounts().crawlTracks).toBe(1);

    // a stationary crawler that suddenly moves past the drift threshold stamps once primed
    for (let i = 0; i < 10; i += 1) fx.update(0.05, state, PROJ, 0.5 + i * 0.05, FX_ON);
    expect(fx.decalStampCount()).toBe(0);
    still.x += 0.06;
    fx.update(0.05, state, PROJ, 1.2, FX_ON);
    expect(fx.decalStampCount()).toBe(1);

    // tracker pruning: enemies removed from state disappear from the tracking map
    state.enemies = [];
    fx.update(0.05, state, PROJ, 1.3, FX_ON);
    expect(fx.debugCounts().crawlTracks).toBe(0);
  });
});

/* ------------------------------------------------------------------ */
/* Decal layer with a fake DOM                                         */
/* ------------------------------------------------------------------ */

describe('FxSystem decal layer (fake DOM)', () => {
  it('allocates an offscreen canvas capped at dpr 2, blits with a single drawImage and rebuilds on wrap', () => {
    withFakeDocument((created) => {
      const fx = new FxSystem();
      fx.resize(1280, 720, 3, PROJ); // dpr must clamp to 2
      expect(created.length).toBe(1);
      const canvas = created[0];
      expect(canvas.tag).toBe('canvas');
      expect(canvas.width).toBe(2560);
      expect(canvas.height).toBe(1440);
      expect(canvas.ctx.setTransforms[0]).toEqual([2, 0, 0, 2, 0, 0]);
      expect(fx.hasDecalLayer()).toBe(true);

      // drawDecals with empty layer still blits once (single drawImage, no ctx state touched)
      const main = newCtx();
      fx.drawDecals(main);
      expect(main.drawImages.length).toBe(1);
      expect(main.drawImages[0].image).toBe(canvas);
      expect(main.drawImages[0].args).toEqual([0, 0, 1280, 720]);
      expect(main.saves).toBe(0);
      expect(main.balanced).toBe(true);

      // incremental stamping paints directly onto the decal ctx
      fx.update(0.016, emptyState(), PROJ, 0, FX_ON);
      const fillsBefore = canvas.ctx.fills;
      fx.handleEvents([{ type: 'enemyKilled', enemyId: 1, enemyType: 'walker', x: 5, y: 4, kind: 'pistol', reward: 5, limbs: ALL_LIMBS_TRUE }]);
      fx.update(0.016, emptyState(), PROJ, 0.02, FX_ON);
      expect(fx.decalStampCount()).toBe(1);
      expect(canvas.ctx.fills).toBeGreaterThan(fillsBefore);
      expect(fx.decalRebuildCount()).toBe(0);
      expect(canvas.ctx.balanced).toBe(true);
      expect(canvas.ctx.violations).toEqual([]);

      // stress past the cap: count stays capped, layer wraps/rebuilds, no unbounded growth
      for (let round = 0; round < 6; round += 1) {
        for (let i = 0; i < 40; i += 1) {
          fx.handleEvents([
            { type: 'enemyKilled', enemyId: 100 + i, enemyType: 'walker', x: 2 + (i % 10), y: 2 + (i % 6), kind: 'grenade', reward: 5, limbs: ALL_LIMBS_TRUE },
          ]);
        }
        fx.update(0.04, emptyState(), PROJ, 0.1 + round * 0.132, FX_ON);
        expect(fx.debugCounts().stamps).toBeLessThanOrEqual(FX_CAPS.decals);
      }
      expect(fx.decalStampCount()).toBe(FX_CAPS.decals);
      expect(fx.decalRebuildCount()).toBeGreaterThan(0);
      expect(canvas.ctx.balanced).toBe(true);
      expect(canvas.ctx.violations).toEqual([]);
      expect(canvas.ctx.nonFinite).toEqual([]);

      // resize clears + repaints stored stamps under the new projection / size
      const clearsBefore = canvas.ctx.clearRects;
      const fillsBeforeResize = canvas.ctx.fills;
      const proj2 = createProjection(1920, 1080);
      fx.resize(1920, 1080, 1, proj2);
      expect(canvas.width).toBe(1920);
      expect(canvas.height).toBe(1080);
      expect(canvas.ctx.setTransforms[canvas.ctx.setTransforms.length - 1]).toEqual([1, 0, 0, 1, 0, 0]);
      expect(canvas.ctx.clearRects).toBeGreaterThan(clearsBefore);
      expect(canvas.ctx.fills).toBeGreaterThan(fillsBeforeResize);
      expect(fx.decalStampCount()).toBe(FX_CAPS.decals);
      expect(canvas.ctx.balanced).toBe(true);

      const main2 = newCtx();
      fx.drawDecals(main2);
      expect(main2.drawImages.length).toBe(1);
      expect(main2.drawImages[0].args).toEqual([0, 0, 1920, 1080]);

      // reset clears stamps + layer, keeps the canvas
      fx.reset();
      expect(fx.decalStampCount()).toBe(0);
      expect(fx.hasDecalLayer()).toBe(true);
      const main3 = newCtx();
      fx.drawDecals(main3);
      expect(main3.drawImages.length).toBe(1);

      // dispose drops the layer safely
      fx.dispose();
      expect(fx.hasDecalLayer()).toBe(false);
      const main4 = newCtx();
      fx.drawDecals(main4);
      expect(main4.drawImages.length).toBe(0);
    });
  });

  it('crawler skitter stamps paint dark red-brown drag smears onto the decal layer', () => {
    withFakeDocument((created) => {
      const fx = new FxSystem();
      fx.resize(1280, 720, 2, PROJ);
      const canvas = created[0];
      const e = makeEnemy({
        id: 7,
        x: 3,
        y: 3,
        speed: 0.8,
        limbs: { leftArm: true, rightArm: true, leftLeg: false, rightLeg: false },
      });
      const state = emptyState({ enemies: [e] });
      fx.update(0.016, state, PROJ, 0, FX_ON);
      const fillsBefore = canvas.ctx.fills;
      for (let i = 0; i < 5; i += 1) {
        e.x += 0.04;
        fx.update(0.05, state, PROJ, 0.05 + i * 0.05, FX_ON);
      }
      expect(fx.decalStampCount()).toBeGreaterThanOrEqual(1);
      expect(canvas.ctx.fills).toBeGreaterThan(fillsBefore);
      expect(canvas.ctx.balanced).toBe(true);
      expect(canvas.ctx.violations).toEqual([]);
      // skitter uses only the blood family
      for (const col of canvas.ctx.colors) {
        expect(BLOOD_SET.has(col)).toBe(true);
      }
    });
  });
});

/* ------------------------------------------------------------------ */
/* FB-14: folded convulsing death pose                                 */
/* ------------------------------------------------------------------ */

const LIMBS_NONE = { leftArm: false, rightArm: false, leftLeg: false, rightLeg: false };

function foldAngle(upper: number, lower: number): number {
  let d = Math.abs(lower - upper) % (Math.PI * 2);
  if (d > Math.PI) d = Math.PI * 2 - d;
  return d;
}

function geometrySnapshot(p: ReturnType<typeof computeDeathPose>): number[] {
  return [
    p.jitter,
    p.jitterX,
    p.jitterY,
    p.jitterRot,
    p.collapse,
    p.torsoAngle,
    p.headAngle,
    p.lean,
    p.leftArmUpper,
    p.leftArmLower,
    p.rightArmUpper,
    p.rightArmLower,
    p.leftLegUpper,
    p.leftLegLower,
    p.rightLegUpper,
    p.rightLegLower,
    p.torsoLength,
    p.torsoWidth,
    p.headRadius,
    p.armUpperLen,
    p.armLowerLen,
    p.legUpperLen,
    p.legLowerLen,
  ];
}

describe('fx death pose helpers (FB-14)', () => {
  it('convulsion window is 0.24–0.28s and lifetimes follow enemy type and kill kind', () => {
    expect(DEATH_CONVULSE_TIME).toBeGreaterThanOrEqual(0.24);
    expect(DEATH_CONVULSE_TIME).toBeLessThanOrEqual(0.28);
    for (const t of ['walker', 'runner', 'brute', 'screamer'] as EnemyType[]) {
      const d = deathPoseDurationFor(t, 'pistol');
      expect(d).toBeGreaterThanOrEqual(1.8);
      expect(d).toBeLessThanOrEqual(2.4);
    }
    const bossGun = deathPoseDurationFor('colossus', 'pistol');
    expect(bossGun).toBeGreaterThanOrEqual(3.0);
    expect(bossGun).toBeLessThanOrEqual(3.6);
    expect(bossGun).toBeGreaterThan(deathPoseDurationFor('brute', 'pistol'));
    expect(bossGun).toBeGreaterThan(deathPoseDurationFor('walker', 'pistol'));
    // non-explosive kinds share the gunshot duration; explosive kinds are torn & shorter
    expect(deathPoseDurationFor('walker', 'mg')).toBe(deathPoseDurationFor('walker', 'pistol'));
    expect(deathPoseDurationFor('walker', 'defender')).toBe(deathPoseDurationFor('walker', 'pistol'));
    expect(deathPoseDurationFor('walker', 'residual')).toBe(deathPoseDurationFor('walker', 'pistol'));
    expect(deathPoseDurationFor('walker', 'grenade')).toBeLessThan(deathPoseDurationFor('walker', 'pistol'));
    expect(deathPoseDurationFor('brute', 'chain')).toBeLessThan(deathPoseDurationFor('brute', 'mg'));
    expect(deathPoseDurationFor('colossus', 'grenade')).toBeGreaterThanOrEqual(3.0);
    expect(deathPoseDurationFor('colossus', 'chain')).toBeGreaterThan(deathPoseDurationFor('walker', 'chain'));
    expect(afterimageDurationFor('colossus')).toBe(bossGun);
  });

  it('pose is collapsed and folded: torso tilted far from upright, joints folded >100° always', () => {
    for (const type of ['walker', 'runner', 'brute', 'screamer', 'colossus'] as EnemyType[]) {
      for (const kind of ['pistol', 'mg', 'defender', 'flare', 'residual', 'grenade', 'chain']) {
        for (const age of [0, 0.04, 0.13, 0.25, 0.4, 0.9, 1.5]) {
          const p = computeDeathPose(type, ALL_LIMBS_TRUE, kind, 0.4271, age, false);
          expect(p.torn).toBe(kind === 'grenade' || kind === 'chain');
          // torso rotation large (far from upright = 0) → heap lies collapsed
          expect(p.torsoAngle).toBeGreaterThan(1.0);
          expect(p.torsoAngle).toBeLessThanOrEqual(1.78);
          // abnormal neck bend
          expect(p.headAngle).toBeGreaterThanOrEqual(1.0);
          // every joint folds well beyond the ~100° human range
          expect(foldAngle(p.leftArmUpper, p.leftArmLower)).toBeGreaterThan((100 * Math.PI) / 180);
          expect(foldAngle(p.rightArmUpper, p.rightArmLower)).toBeGreaterThan((100 * Math.PI) / 180);
          expect(foldAngle(p.leftLegUpper, p.leftLegLower)).toBeGreaterThan((100 * Math.PI) / 180);
          expect(foldAngle(p.rightLegUpper, p.rightLegLower)).toBeGreaterThan((100 * Math.PI) / 180);
          // collapsed heap height (torso tilt + thickness + head) is far lower than standing
          const standing = ENEMIES[type].radius * 2.2 + 0.2;
          const heapHeight =
            Math.cos(p.torsoAngle) * p.torsoLength + p.torsoWidth * 0.95 + p.headRadius * 0.9;
          expect(heapHeight).toBeLessThan(standing * 0.72);
        }
      }
    }
  });

  it('normal motion convulses frame-to-frame for 0.2–0.3s then settles with zero jitter', () => {
    const type: EnemyType = 'walker';
    const seed = 0.618;
    const f1 = computeDeathPose(type, ALL_LIMBS_TRUE, 'pistol', seed, 0.02, false);
    const f2 = computeDeathPose(type, ALL_LIMBS_TRUE, 'pistol', seed, 0.02 + 1 / 60, false);
    const f3 = computeDeathPose(type, ALL_LIMBS_TRUE, 'pistol', seed, 0.02 + 2 / 60, false);
    expect(f1.jitter).toBeGreaterThan(0);
    expect(f2.jitter).toBeGreaterThan(0);
    expect(f1.convulsing).toBe(true);
    expect(geometrySnapshot(f1)).not.toEqual(geometrySnapshot(f2));
    expect(geometrySnapshot(f2)).not.toEqual(geometrySnapshot(f3));
    expect(geometrySnapshot(f1)).not.toEqual(geometrySnapshot(f3));

    // jitter envelope stays positive inside the window and vanishes at/after it
    for (const age of [0, 0.03, 0.08, 0.15, 0.21, DEATH_CONVULSE_TIME - 0.001]) {
      const p = computeDeathPose(type, ALL_LIMBS_TRUE, 'pistol', seed, age, false);
      expect(p.jitter).toBeGreaterThan(0);
      expect(p.convulsing).toBe(true);
    }
    for (const age of [DEATH_CONVULSE_TIME, 0.28, 0.35, 0.8]) {
      const p = computeDeathPose(type, ALL_LIMBS_TRUE, 'pistol', seed, age, false);
      expect(p.jitter).toBe(0);
      expect(p.jitterX).toBe(0);
      expect(p.jitterY).toBe(0);
      expect(p.jitterRot).toBe(0);
      expect(p.convulsing).toBe(false);
    }
    // amplitude decays: strongest right at death, weaker at the tail of the window
    let early = 0;
    let late = 0;
    for (let i = 0; i < 12; i += 1) {
      early = Math.max(early, computeDeathPose(type, ALL_LIMBS_TRUE, 'pistol', seed, 0.005 + i * 0.006, false).jitter);
      late = Math.max(
        late,
        computeDeathPose(type, ALL_LIMBS_TRUE, 'pistol', seed, 0.2 + i * 0.004, false).jitter,
      );
    }
    expect(early).toBeGreaterThan(late);
    expect(late).toBeGreaterThan(0);
    // settle keeps the body folded, slumps further and fades/cools monotonically
    const settleA = computeDeathPose(type, ALL_LIMBS_TRUE, 'pistol', seed, 0.3, false);
    const settleB = computeDeathPose(type, ALL_LIMBS_TRUE, 'pistol', seed, 1.0, false);
    const settleC = computeDeathPose(type, ALL_LIMBS_TRUE, 'pistol', seed, 1.8, false);
    expect(settleB.collapse).toBeGreaterThan(settleA.collapse);
    expect(settleB.torsoAngle).toBeGreaterThan(settleA.torsoAngle);
    expect(settleA.alpha).toBeGreaterThan(settleB.alpha);
    expect(settleB.alpha).toBeGreaterThan(settleC.alpha);
    expect(settleB.heat).toBeLessThan(settleA.heat);
    expect(settleB.torsoAngle).toBeGreaterThan(1.0);
  });

  it('reducedMotion holds a static folded pose (zero jitter/slump, no motion) that fades and shrinks', () => {
    const type: EnemyType = 'walker';
    const seed = 0.2718;
    const ages = [0.005, 0.06, 0.12, 0.19, DEATH_CONVULSE_TIME - 0.002];
    const snaps = ages.map((age) => geometrySnapshot(computeDeathPose(type, ALL_LIMBS_TRUE, 'pistol', seed, age, true)));
    for (const snap of snaps) expect(snap).toEqual(snaps[0]);
    for (const age of [0.01, 0.15, 0.24]) {
      const p = computeDeathPose(type, ALL_LIMBS_TRUE, 'pistol', seed, age, true);
      expect(p.jitter).toBe(0);
      expect(p.jitterX).toBe(0);
      expect(p.jitterY).toBe(0);
      expect(p.jitterRot).toBe(0);
      expect(p.collapse).toBe(0);
      expect(p.scale).toBe(1); // static size during the convulsion window
      expect(p.torsoAngle).toBeGreaterThan(1.0);
      const normal = computeDeathPose(type, ALL_LIMBS_TRUE, 'pistol', seed, age, false);
      expect(geometrySnapshot(p)).not.toEqual(geometrySnapshot(normal));
    }
    // still folded, then shrinks and fades over the lifetime
    const early = computeDeathPose(type, ALL_LIMBS_TRUE, 'pistol', seed, 0.1, true);
    const mid = computeDeathPose(type, ALL_LIMBS_TRUE, 'pistol', seed, 1.0, true);
    const late = computeDeathPose(type, ALL_LIMBS_TRUE, 'pistol', seed, 1.85, true);
    expect(geometrySnapshot(mid)).toEqual(geometrySnapshot(early));
    expect(mid.scale).toBeLessThan(early.scale);
    expect(late.scale).toBeLessThan(mid.scale);
    expect(early.alpha).toBeGreaterThan(mid.alpha);
    expect(mid.alpha).toBeGreaterThan(late.alpha);
    expect(late.alpha).toBeLessThan(0.05);
    expect(mid.torsoAngle).toBeGreaterThan(1.0);
  });

  it('limb presence reflects the killed enemy limbs (all false → limbless torso only)', () => {
    const none = computeDeathPose('walker', LIMBS_NONE, 'grenade', 0.5, 0.1, false);
    expect(none.hasLeftArm || none.hasRightArm || none.hasLeftLeg || none.hasRightLeg).toBe(false);
    const full = computeDeathPose('walker', ALL_LIMBS_TRUE, 'grenade', 0.5, 0.1, false);
    expect(full.hasLeftArm && full.hasRightArm && full.hasLeftLeg && full.hasRightLeg).toBe(true);
    const oneLeg = computeDeathPose(
      'walker',
      { leftArm: false, rightArm: false, leftLeg: true, rightLeg: false },
      'pistol',
      0.5,
      0.1,
      false,
    );
    expect(oneLeg.hasLeftLeg).toBe(true);
    expect(oneLeg.hasLeftArm || oneLeg.hasRightArm || oneLeg.hasRightLeg).toBe(false);
    // numeric bitmask accepted too (1 leftArm, 4 leftLeg)
    const bits = computeDeathPose('walker', 5, 'pistol', 0.5, 0.1, false);
    expect(bits.hasLeftArm).toBe(true);
    expect(bits.hasLeftLeg).toBe(true);
    expect(bits.hasRightArm).toBe(false);
    expect(bits.hasRightLeg).toBe(false);
    // null/undefined falls back to all limbs present
    const missing = computeDeathPose('walker', null, 'pistol', 0.5, 0.1, false);
    expect(missing.hasLeftArm && missing.hasRightArm && missing.hasLeftLeg && missing.hasRightLeg).toBe(true);
    // out param is reused (no allocation)
    const scratch = computeDeathPose('walker', ALL_LIMBS_TRUE, 'pistol', 0.2, 0.05, false);
    const same = computeDeathPose('brute', ALL_LIMBS_TRUE, 'pistol', 0.2, 0.05, false, scratch);
    expect(same).toBe(scratch);
    expect(same.torsoWidth).toBeGreaterThan(computeDeathPose('walker', ALL_LIMBS_TRUE, 'pistol', 0.2, 0.05, false).torsoWidth);
  });

  it('colossus is larger and longer-lived than other types', () => {
    const w = computeDeathPose('walker', ALL_LIMBS_TRUE, 'pistol', 0.33, 0.3, true);
    const b = computeDeathPose('brute', ALL_LIMBS_TRUE, 'pistol', 0.33, 0.3, true);
    const c = computeDeathPose('colossus', ALL_LIMBS_TRUE, 'pistol', 0.33, 0.3, true);
    expect(c.torsoLength).toBeGreaterThan(w.torsoLength);
    expect(c.torsoWidth).toBeGreaterThan(w.torsoWidth);
    expect(c.headRadius).toBeGreaterThan(w.headRadius);
    expect(c.legUpperLen).toBeGreaterThan(w.legUpperLen);
    expect(c.armUpperLen).toBeGreaterThan(w.armUpperLen);
    expect(b.torsoWidth).toBeGreaterThan(w.torsoWidth);
    expect(deathPoseDurationFor('colossus', 'pistol')).toBeGreaterThan(deathPoseDurationFor('brute', 'pistol'));
  });
});

describe('FxSystem death pose rendering (FB-14)', () => {
  const killWalker = (kind: 'pistol' | 'grenade' | 'chain' = 'pistol'): GameEvent => ({
    type: 'enemyKilled',
    enemyId: 1,
    enemyType: 'walker',
    x: 5,
    y: 4,
    kind,
    reward: 5,
    limbs: ALL_LIMBS_TRUE,
  });

  it('non-explosive kill renders a folded heap that twitches frame-to-frame during convulsion', () => {
    const fx = new FxSystem();
    fx.resize(1280, 720, 1, PROJ);
    fx.update(0.016, emptyState(), PROJ, 0, FX_ON);
    fx.handleEvents([killWalker('pistol')]);
    fx.update(0.016, emptyState(), PROJ, 0.016, FX_ON);
    expect(fx.debugCounts().afterimages).toBe(1);

    const ctx = newCtx();
    fx.drawAir(ctx, null, PROJ, emptyState(), 0.016);
    assertClean(ctx);
    expect(ctx.strokes).toBeGreaterThan(4);
    const first = ctx.coords.slice();
    expect(first.length).toBeGreaterThan(20);
    // only concept palette colors are used: warm-white hot flesh + dark ink edge + crimson wound
    expect(ctx.colors.has(THERMAL.ink)).toBe(true);
    assertConceptColors(ctx.colors);
    expect([...ctx.colors].some((col) => col === THERMAL.crimson || col === THERMAL.crimsonDim)).toBe(true);
    expect(ctx.colors.has(THERMAL.bloodInk)).toBe(true); // dark crimson wound core

    // next frames inside the 0.26s convulsion window: geometry keeps changing
    fx.update(0.05, emptyState(), PROJ, 0.066, FX_ON);
    ctx.coords.length = 0;
    fx.drawAir(ctx, null, PROJ, emptyState(), 0.066);
    const second = ctx.coords.slice();
    expect(second).not.toEqual(first);

    fx.update(0.05, emptyState(), PROJ, 0.116, FX_ON);
    ctx.coords.length = 0;
    fx.drawAir(ctx, null, PROJ, emptyState(), 0.116);
    const third = ctx.coords.slice();
    expect(third).not.toEqual(second);
    assertClean(ctx);

    // after the convulsion window the pose still holds/slumps and fades out by ~2.0s
    for (let i = 0; i < 6; i += 1) fx.update(0.05, emptyState(), PROJ, 0.2 + i * 0.05, FX_ON);
    fx.drawAir(ctx, null, PROJ, emptyState(), 0.5);
    assertClean(ctx);
    for (let i = 0; i < 34; i += 1) fx.update(0.05, emptyState(), PROJ, 0.6 + i * 0.05, FX_ON);
    expect(fx.debugCounts().afterimages).toBe(0);
  });

  it('reducedMotion renders identical static coordinates across the convulsion window', () => {
    const fx = new FxSystem();
    fx.resize(1280, 720, 1, PROJ);
    fx.update(0.016, emptyState(), PROJ, 0, FX_REDUCED);
    fx.handleEvents([killWalker('pistol')]);
    fx.update(0.016, emptyState(), PROJ, 0.016, FX_REDUCED);

    const ctx = newCtx();
    fx.drawAir(ctx, null, PROJ, emptyState(), 0.016);
    const early = ctx.coords.slice();
    expect(early.length).toBeGreaterThan(20);

    for (let i = 0; i < 3; i += 1) fx.update(0.05, emptyState(), PROJ, 0.05 + i * 0.05, FX_REDUCED);
    ctx.coords.length = 0;
    fx.drawAir(ctx, null, PROJ, emptyState(), 0.2);
    const later = ctx.coords.slice();
    // static folded pose: identical geometry frame-to-frame (no jitter, no rising, no slide)
    expect(later).toEqual(early);
    assertClean(ctx);

    // still present past the convulsion window, then shrinks/fades and expires
    for (let i = 0; i < 38; i += 1) fx.update(0.05, emptyState(), PROJ, 0.3 + i * 0.05, FX_REDUCED);
    expect(fx.debugCounts().afterimages).toBe(0);
  });

  it('missing limbs are omitted from the drawn pose (limbless corpse has fewer limb segments)', () => {
    const drawKill = (limbs: typeof ALL_LIMBS_TRUE | typeof LIMBS_NONE): FakeCtx => {
      const fx = new FxSystem();
      fx.update(0.016, emptyState(), PROJ, 0, FX_ON);
      fx.handleEvents([
        {
          type: 'enemyKilled',
          enemyId: 9,
          enemyType: 'brute',
          x: 5,
          y: 4,
          kind: 'pistol',
          reward: 18,
          limbs,
        },
      ]);
      fx.update(0.016, emptyState(), PROJ, 0.016, FX_ON);
      const ctx = newCtx();
      fx.drawAir(ctx, null, PROJ, emptyState(), 0.016);
      assertClean(ctx);
      return ctx;
    };
    const full = drawKill(ALL_LIMBS_TRUE);
    const none = drawKill(LIMBS_NONE);
    expect(full.lineTos).toBeGreaterThan(none.lineTos + 12);
    expect(none.strokes).toBeGreaterThan(0); // torso + head still drawn for the limbless stump
    expect(none.colors.has(THERMAL.ink)).toBe(true);
  });

  it('explosive kills use the shorter torn pose; colossus stays longer; flood stays capped', () => {
    const torn = new FxSystem();
    const normal = new FxSystem();
    const boss = new FxSystem();
    for (const fx of [torn, normal, boss]) fx.update(0.016, emptyState(), PROJ, 0, FX_ON);
    torn.handleEvents([killWalker('grenade')]);
    normal.handleEvents([killWalker('pistol')]);
    boss.handleEvents([
      { type: 'enemyKilled', enemyId: 2, enemyType: 'colossus', x: 6, y: 5, kind: 'chain', reward: 120, limbs: ALL_LIMBS_TRUE },
    ]);
    for (let i = 0; i < 37; i += 1) {
      torn.update(0.05, emptyState(), PROJ, 0.05 + i * 0.05, FX_ON);
      normal.update(0.05, emptyState(), PROJ, 0.05 + i * 0.05, FX_ON);
      boss.update(0.05, emptyState(), PROJ, 0.05 + i * 0.05, FX_ON);
    }
    // age ≈ 1.866s: torn walker (1.65s) gone, normal walker (2.0s) still cooling, torn colossus (3.05s) alive
    expect(torn.debugCounts().afterimages).toBe(0);
    expect(normal.debugCounts().afterimages).toBe(1);
    expect(boss.debugCounts().afterimages).toBe(1);
    const ctx = newCtx();
    normal.drawAir(ctx, null, PROJ, emptyState(), 2);
    boss.drawAir(ctx, null, PROJ, emptyState(), 2);
    assertClean(ctx);
    for (const col of ctx.colors) expect(ALLOWED_COLORS.has(col)).toBe(true);

    // torn variant is still folded and renders without error
    const fx = new FxSystem();
    fx.update(0.016, emptyState(), PROJ, 0, FX_ON);
    fx.handleEvents([killWalker('grenade')]);
    fx.update(0.016, emptyState(), PROJ, 0.016, FX_ON);
    const tornCtx = newCtx();
    fx.drawAir(tornCtx, null, PROJ, emptyState(), 0.03);
    assertClean(tornCtx);
    expect(tornCtx.strokes).toBeGreaterThan(4);
    expect(tornCtx.colors.has(THERMAL.crimsonBright)).toBe(true); // torn crimson gash

    for (let i = 0; i < 26; i += 1) boss.update(0.05, emptyState(), PROJ, 2.2 + i * 0.05, FX_ON);
    expect(boss.debugCounts().afterimages).toBe(0);

    // flood: afterimage pool never exceeds MAX_AFTERIMAGES and drawing stays clean
    const flood = new FxSystem();
    flood.update(0.016, emptyState(), PROJ, 0, FX_ON);
    const events: GameEvent[] = [];
    for (let i = 0; i < 90; i += 1) {
      events.push({
        type: 'enemyKilled',
        enemyId: i,
        enemyType: (['walker', 'runner', 'brute', 'screamer', 'colossus'] as EnemyType[])[i % 5],
        x: 2 + (i % 10),
        y: 2 + (i % 6),
        kind: i % 3 === 0 ? 'grenade' : 'pistol',
        reward: 5,
        limbs: i % 4 === 0 ? ALL_LIMBS_TRUE : { leftArm: i % 2 === 0, rightArm: false, leftLeg: i % 3 === 0, rightLeg: false },
      });
    }
    flood.handleEvents(events);
    for (let frame = 0; frame < 6; frame += 1) {
      flood.update(0.04, emptyState(), PROJ, 0.04 + frame * 0.04, FX_ON);
      expect(flood.debugCounts().afterimages).toBeLessThanOrEqual(FX_CAPS.afterimages);
      const fc = newCtx();
      const g = newCtx();
      flood.drawAir(fc, g, PROJ, emptyState(), 0.1 + frame * 0.04);
      assertClean(fc, g);
    }
    expect(flood.debugCounts().afterimages).toBe(FX_CAPS.afterimages);
  });
});

/* ------------------------------------------------------------------ */
/* FB-17: per-frame allocation hygiene                                 */
/* ------------------------------------------------------------------ */

describe('FxSystem allocation hygiene (FB-17)', () => {
  it('getShakeOffset returns the same reused scratch object every call', () => {
    const fx = new FxSystem();
    fx.update(0.016, emptyState(), PROJ, 0, FX_ON);
    const idle = fx.getShakeOffset(0.2);
    expect(idle).toEqual({ x: 0, y: 0 });
    fx.handleEvents([{ type: 'explosion', x: 5, y: 5, radius: 1.6, kind: 'grenade', level: 4 }]);
    fx.update(0.016, emptyState(), PROJ, 0.02, FX_ON);
    const moving = fx.getShakeOffset(0.3);
    expect(moving).toBe(idle);
    expect(Math.abs(moving.x) + Math.abs(moving.y)).toBeGreaterThan(0);
    const again = fx.getShakeOffset(0.35);
    expect(again).toBe(idle);
    for (let i = 0; i < 100; i += 1) fx.update(0.05, emptyState(), PROJ, 1 + i * 0.05, FX_ON);
    const settled = fx.getShakeOffset(2);
    expect(settled).toBe(idle);
    expect(settled).toEqual({ x: 0, y: 0 });
  });

  it('crawl tracker pool is bounded, reuses slots and prunes stale entries', () => {
    const fx = new FxSystem();
    fx.resize(1280, 720, 1, PROJ);
    const enemies: Enemy[] = [];
    for (let i = 0; i < 300; i += 1) {
      enemies.push(
        makeEnemy({
          id: 1000 + i,
          x: 1 + (i % 12),
          y: 1 + (i % 8),
          limbs: { leftArm: true, rightArm: true, leftLeg: false, rightLeg: false },
        }),
      );
    }
    const state = emptyState({ enemies });
    fx.update(0.016, state, PROJ, 0, FX_ON);
    expect(fx.debugCounts().crawlTracks).toBeLessThanOrEqual(256);
    expect(fx.debugCounts().crawlTracks).toBeGreaterThan(200);

    // move every crawler: stamps stay under the decal cap while the tracker stays bounded
    for (let step = 0; step < 6; step += 1) {
      for (const e of enemies) e.x += 0.06;
      fx.update(0.05, state, PROJ, 0.05 + step * 0.05, FX_ON);
      expect(fx.debugCounts().crawlTracks).toBeLessThanOrEqual(256);
      expect(fx.debugCounts().stamps).toBeLessThanOrEqual(FX_CAPS.decals);
    }
    expect(fx.debugCounts().stamps).toBeGreaterThan(0);
    expect(fx.debugCounts().stamps).toBeLessThanOrEqual(FX_CAPS.decals);
    // removing enemies prunes all trackers on the next update (swap-remove in place)
    state.enemies = [];
    fx.update(0.05, state, PROJ, 0.4, FX_ON);
    expect(fx.debugCounts().crawlTracks).toBe(0);
    // pool is reusable after pruning
    state.enemies = [enemies[0]];
    fx.update(0.05, state, PROJ, 0.45, FX_ON);
    expect(fx.debugCounts().crawlTracks).toBe(1);
    fx.reset();
    expect(fx.debugCounts().crawlTracks).toBe(0);
  });

  it('pending decal stamps reuse preallocated slots and stay bounded under event bursts', () => {
    const fx = new FxSystem();
    fx.resize(1280, 720, 1, PROJ);
    fx.update(0.016, emptyState(), PROJ, 0, FX_ON);
    const burst: GameEvent[] = [];
    for (let i = 0; i < 400; i += 1) {
      burst.push({ type: 'enemyKilled', enemyId: i, enemyType: 'walker', x: 4, y: 4, kind: 'pistol', reward: 5, limbs: ALL_LIMBS_TRUE });
    }
    fx.handleEvents(burst);
    fx.update(0.016, emptyState(), PROJ, 0.02, FX_ON);
    expect(fx.debugCounts().stamps).toBe(FX_CAPS.decals);
    expect(fx.debugCounts().afterimages).toBe(FX_CAPS.afterimages);
    // a second burst after flushing reuses the same pending slots without exceeding caps
    fx.handleEvents(burst.slice(0, 50));
    fx.update(0.05, emptyState(), PROJ, 0.07, FX_ON);
    expect(fx.debugCounts().stamps).toBe(FX_CAPS.decals);
    const ctx = newCtx();
    fx.drawDecals(ctx);
    fx.drawGround(ctx, PROJ, emptyState(), 0.1);
    fx.drawAir(ctx, null, PROJ, emptyState(), 0.1);
    assertClean(ctx);
    fx.reset();
    expect(fx.debugCounts().stamps).toBe(0);
    // after reset a fresh stamp is accepted and flushed normally
    fx.handleEvents([{ type: 'enemyKilled', enemyId: 1, enemyType: 'walker', x: 4, y: 4, kind: 'pistol', reward: 5, limbs: ALL_LIMBS_TRUE }]);
    fx.update(0.016, emptyState(), PROJ, 0.2, FX_ON);
    expect(fx.debugCounts().stamps).toBe(1);
  });
});

/* ------------------------------------------------------------------ */
/* Concept redesign: thermal pod-feed palette + crimson accent         */
/* ------------------------------------------------------------------ */

describe('fx concept palette discipline', () => {
  it('allows neutral warm grays + crimson family only; rejects blue/teal/green/purple/magenta/yellow/orange', () => {
    for (const hex of NEUTRAL_TOKENS) expect(classifyColor(hex)).toBe('neutral');
    for (const hex of CRIMSON_TOKENS) expect(classifyColor(hex)).toBe('crimson');
    for (const hex of BLOOD_TOKENS) expect(classifyColor(hex)).toBe('crimson');
    for (const hex of ALLOWED_COLORS) expect(classifyColor(hex)).not.toBe('forbidden');
    // 3-digit / malformed hex cannot sneak through as allowed
    expect(classifyColor('#fff')).toBe('forbidden');
    expect(classifyColor('red')).toBe('forbidden');
    // representative forbidden hues: blue, teal, cyan, green, purple, magenta, yellow, orange
    const forbidden = ['#3a6ea5', '#2a9d8f', '#22b8cf', '#4caf50', '#8a4fd0', '#ff40c0', '#ffd23a', '#ff8a1f', '#1b4fd0', '#7a3cff'];
    for (const bad of forbidden) expect(classifyColor(bad)).toBe('forbidden');
  });

  it('fx.ts uses palette.ts tokens only — no hardcoded hex color literals', () => {
    expect(fxSource).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(fxSource).toContain("from './palette'");
    expect(fxSource).toContain('THERMAL.crimson');
    expect(fxSource).toContain('THERMAL.bloodInk');
    expect(fxSource).toContain('THERMAL.steel');
  });

  it('every color drawn across all events + heat zones + projectiles + decals is neutral or crimson (no blue/teal/green/purple)', () => {
    const fx = new FxSystem();
    fx.resize(1280, 720, 1, PROJ);
    const state = emptyState({
      barricades: [makeBarricade(1, 5.5, 5.5)],
      towers: [makeTower(1, 8.5, 2.5)],
      enemies: [makeEnemy({ id: 1, x: 3, y: 3, hp: 20, limbs: { leftArm: true, rightArm: true, leftLeg: false, rightLeg: false } })],
      projectiles: [
        { id: 7, kind: 'grenade', sourceTowerId: 1, towerLevel: 4, fromX: 8, fromY: 2, toX: 4, toY: 6, x: 6, y: 4, elapsed: 0.3, duration: 0.75 },
      ],
      heatZones: [{ id: 1, x: 5, y: 5, radius: 1.4, remaining: 1.8, totalDuration: 3, dps: 18, sourceLevel: 4 }],
    });
    fx.update(0.016, state, PROJ, 0, FX_ON);
    fx.handleEvents(allEventSamples());
    fx.pulseTarget(6, 5, 1.1);
    fx.pulseTarget(7, 4);
    fx.update(0.016, state, PROJ, 0.02, FX_ON);

    const main = newCtx();
    const glow = newCtx();
    fx.drawDecals(main);
    fx.drawGround(main, PROJ, state, 0.25);
    fx.drawAir(main, glow, PROJ, state, 0.25);
    fx.update(0.05, state, PROJ, 0.3, FX_ON);
    fx.drawGround(main, PROJ, state, 0.5);
    fx.drawAir(main, glow, PROJ, state, 0.5);
    assertClean(main, glow);
    const all = [...main.colors, ...glow.colors];
    expect(all.length).toBeGreaterThan(10);
    for (const col of all) {
      expect(classifyColor(col)).not.toBe('forbidden');
      expect(ALLOWED_COLORS.has(col)).toBe(true);
    }
    const families = new Set(all.map((col) => classifyColor(col)));
    expect(families.has('neutral')).toBe(true);
    expect(families.has('crimson')).toBe(true);
  });
});

describe('fx crimson target-lock pulse (pulseTarget)', () => {
  it('clampTargetPulseRadius clamps/defaults safely and TARGET_PULSE_TIME is short', () => {
    expect(TARGET_PULSE_TIME).toBeGreaterThanOrEqual(0.25);
    expect(TARGET_PULSE_TIME).toBeLessThanOrEqual(0.35);
    expect(clampTargetPulseRadius(undefined)).toBe(0.95);
    expect(clampTargetPulseRadius(Number.NaN)).toBe(0.95);
    expect(clampTargetPulseRadius(0.01)).toBe(TARGET_PULSE_MIN_RADIUS);
    expect(clampTargetPulseRadius(999)).toBe(TARGET_PULSE_MAX_RADIUS);
    expect(clampTargetPulseRadius(1.2)).toBe(1.2);
    expect(TARGET_PULSE_MIN_RADIUS).toBeGreaterThan(0);
    expect(TARGET_PULSE_MAX_RADIUS).toBeGreaterThan(TARGET_PULSE_MIN_RADIUS);
  });

  it('spawns a pooled double crimson ring, draws crimson on the ground layer and expires', () => {
    // headless before any resize: never throws
    const headless = new FxSystem();
    expect(() => headless.pulseTarget(4, 4)).not.toThrow();
    const hc = newCtx();
    expect(() => {
      headless.update(0.016, emptyState(), PROJ, 0.02, FX_ON);
      headless.drawGround(hc, PROJ, emptyState(), 0.05);
    }).not.toThrow();
    assertClean(hc);

    const fx = new FxSystem();
    fx.resize(1280, 720, 1, PROJ);
    fx.update(0.016, emptyState(), PROJ, 0, FX_ON);
    const before = fx.debugCounts().rings;
    fx.pulseTarget(6, 5, 1.2);
    expect(fx.debugCounts().rings).toBe(before + 2); // outer lock ring + delayed inner tick ring
    fx.update(0.016, emptyState(), PROJ, 0.02, FX_ON);
    const ground = newCtx();
    fx.drawGround(ground, PROJ, emptyState(), 0.03);
    assertClean(ground);
    expect(ground.strokes).toBeGreaterThan(0);
    expect(ground.fills).toBeGreaterThan(0);
    expect(ground.colors.size).toBeGreaterThan(0);
    // lock pulse is pure crimson family on the ground layer
    for (const col of ground.colors) expect(classifyColor(col)).toBe('crimson');
    expect(ground.colors.has(THERMAL.crimson) || ground.colors.has(THERMAL.crimsonBright)).toBe(true);

    // invalid coordinates are ignored
    const held = fx.debugCounts().rings;
    fx.pulseTarget(Number.NaN, 3);
    fx.pulseTarget(2, Number.POSITIVE_INFINITY);
    fx.pulseTarget(2, 2, Number.NaN); // NaN radius falls back to default radius, still valid
    expect(fx.debugCounts().rings).toBe(held + 2);

    // short-lived: all pulse rings gone within ~TARGET_PULSE_TIME
    for (let i = 0; i < 10; i += 1) fx.update(0.05, emptyState(), PROJ, 0.1 + i * 0.05, FX_ON);
    expect(fx.debugCounts().rings).toBe(0);
  });

  it('stays pooled/capped under a pulse flood and never allocates decals', () => {
    const fx = new FxSystem();
    fx.resize(1280, 720, 1, PROJ);
    fx.update(0.016, emptyState(), PROJ, 0, FX_ON);
    for (let i = 0; i < 120; i += 1) {
      fx.pulseTarget(2 + (i % 10), 2 + (i % 6), 0.5 + (i % 5) * 0.4);
      expect(fx.debugCounts().rings).toBeLessThanOrEqual(FX_CAPS.rings);
    }
    expect(fx.debugCounts().rings).toBe(FX_CAPS.rings); // bounded pool, oldest slots recycled
    expect(fx.debugCounts().rings).toBeLessThanOrEqual(24);
    expect(fx.debugCounts().stamps).toBe(0);
    expect(fx.debugCounts().particles).toBe(0);
    fx.update(0.016, emptyState(), PROJ, 0.02, FX_ON);
    const ctx = newCtx();
    const glow = newCtx();
    fx.drawGround(ctx, PROJ, emptyState(), 0.03);
    fx.drawAir(ctx, glow, PROJ, emptyState(), 0.03);
    assertClean(ctx, glow);
    for (const col of ctx.colors) expect(classifyColor(col)).toBe('crimson');
    for (let i = 0; i < 10; i += 1) fx.update(0.05, emptyState(), PROJ, 0.1 + i * 0.05, FX_ON);
    expect(fx.debugCounts().rings).toBe(0);
  });
});

describe('fx concept accent mapping (tracers, muzzles, explosion, heat, decals, shake re-enable)', () => {
  it('tracers and muzzle flashes stay warm-white with crimson accents (no yellow/orange/blue)', () => {
    const shoot = (ev: GameEvent): FakeCtx => {
      const fx = new FxSystem();
      fx.update(0.016, emptyState(), PROJ, 0, FX_ON);
      fx.handleEvents([ev]);
      fx.update(0.016, emptyState(), PROJ, 0.02, FX_ON);
      const ctx = newCtx();
      fx.drawAir(ctx, null, PROJ, emptyState(), 0.03);
      assertClean(ctx);
      assertConceptColors(ctx.colors);
      return ctx;
    };
    const pistol = shoot({ type: 'shot', towerId: 1, towerType: 'pistol', level: 4, fromX: 8, fromY: 2, toX: 4, toY: 5 });
    const mg = shoot({ type: 'shot', towerId: 2, towerType: 'mg', level: 3, fromX: 9, fromY: 4, toX: 6, toY: 6 });
    const defender = shoot({ type: 'defenderShot', slot: 0, fromX: 12, fromY: 1, toX: 9.8, toY: 2.2 });
    for (const ctx of [pistol, mg, defender]) {
      // warm-white tracer / flame tongue + pure-white core dot present
      expect(ctx.colors.has(THERMAL.white)).toBe(true);
      expect(ctx.colors.has(THERMAL.hot)).toBe(true);
      // crimson appears only as thin muzzle-fringe accents, never forbidden hues
      for (const col of ctx.colors) expect(classifyColor(col)).not.toBe('forbidden');
    }
    expect(pistol.colors.has(THERMAL.crimson)).toBe(true);
    expect(defender.colors.has(THERMAL.crimson)).toBe(true);
    // MG stays a tiny quick warm-white streak (small draw footprint)
    expect(mg.calls).toBeLessThan(pistol.calls);
  });

  it('explosion: white flash core, dark neutral smoke, crimson sparks/embers/debris/ring — no blood tokens', () => {
    const fx = new FxSystem();
    fx.resize(1280, 720, 1, PROJ);
    fx.update(0.016, emptyState(), PROJ, 0, FX_ON);
    fx.handleEvents([
      { type: 'explosion', x: 6, y: 5, radius: 1.8, kind: 'grenade', level: 4 },
      { type: 'explosion', x: 7, y: 5.5, radius: 1.2, kind: 'chain', level: 4 },
    ]);
    fx.update(0.016, emptyState(), PROJ, 0.02, FX_ON);
    const main = newCtx();
    const glow = newCtx();
    fx.drawAir(main, glow, PROJ, emptyState(), 0.06);
    assertClean(main, glow);
    assertConceptColors([...main.colors, ...glow.colors]);
    // white flash core / warm sparks
    expect(main.colors.has(THERMAL.hot) || main.colors.has(THERMAL.white) || main.colors.has(THERMAL.hotSoft)).toBe(true);
    // crimson sparks, embers, debris fragments and the inner crimson shock ring
    expect(main.colors.has(THERMAL.crimson) || main.colors.has(THERMAL.crimsonBright)).toBe(true);
    // dark neutral smoke/dust uses only warm gray tokens
    const neutralUsed = [...main.colors].filter((col) => classifyColor(col) === 'neutral');
    expect(neutralUsed.length).toBeGreaterThan(0);
    expect(neutralUsed.some((col) => col === THERMAL.midGray || col === THERMAL.dimGray || col === THERMAL.faintGray || col === THERMAL.steel)).toBe(true);
    // no yellow/orange anywhere in main or glow
    expect([...main.colors, ...glow.colors].some((col) => classifyColor(col) === 'forbidden')).toBe(false);
    // explosions never emit blood decal tokens
    expect([...main.colors].some((col) => BLOOD_SET.has(col))).toBe(false);
    // glow buffer carries crimson ember/spark bloom
    expect([...glow.colors].some((col) => col === THERMAL.crimson || col === THERMAL.crimsonBright || col === THERMAL.hotSoft)).toBe(true);
  });

  it('boss phase and flare shockwaves pair warm-white with a crimson ring', () => {
    const fx = new FxSystem();
    fx.resize(1280, 720, 1, PROJ);
    fx.update(0.016, emptyState(), PROJ, 0, FX_ON);
    fx.handleEvents([{ type: 'bossPhase', enemyId: 1, phase: 2, x: 7, y: 5 }]);
    fx.update(0.016, emptyState(), PROJ, 0.02, FX_ON);
    const air = newCtx();
    fx.drawAir(air, null, PROJ, emptyState(), 0.1);
    assertClean(air);
    assertConceptColors(air.colors);
    expect(air.colors.has(THERMAL.crimson)).toBe(true); // crimson threat ring + embers/sparks
    expect(air.colors.has(THERMAL.white) || air.colors.has(THERMAL.hot) || air.colors.has(THERMAL.hotSoft)).toBe(true);
  });

  it('residual heat zones glow with warm white + crimson ember rings', () => {
    const fx = new FxSystem();
    const state = emptyState({
      heatZones: [{ id: 1, x: 5, y: 5, radius: 1.4, remaining: 1.6, totalDuration: 3, dps: 18, sourceLevel: 4 }],
    });
    fx.update(0.016, state, PROJ, 0, FX_ON);
    const ground = newCtx();
    fx.drawGround(ground, PROJ, state, 0.4);
    assertClean(ground);
    assertConceptColors(ground.colors);
    expect(ground.colors.has(THERMAL.crimson)).toBe(true); // ember core + crimson pulse ring
    expect(ground.colors.has(THERMAL.white) || ground.colors.has(THERMAL.hotSoft)).toBe(true);
    expect(ground.colors.has(THERMAL.coolGray)).toBe(true); // outer warm-gray haze
    expect(ground.strokes).toBeGreaterThanOrEqual(2);
  });

  it('decal painting: vivid crimson blood, neutral scorch with faint crimson ember ring (no blue-gray hardcode)', () => {
    withFakeDocument((created) => {
      const fx = new FxSystem();
      fx.resize(1280, 720, 1, PROJ);
      fx.update(0.016, emptyState(), PROJ, 0, FX_ON);
      fx.handleEvents([
        { type: 'enemyKilled', enemyId: 1, enemyType: 'walker', x: 4, y: 4, kind: 'pistol', reward: 5, limbs: ALL_LIMBS_TRUE },
        { type: 'explosion', x: 6, y: 5, radius: 1.5, kind: 'grenade', level: 2 },
      ]);
      fx.update(0.016, emptyState(), PROJ, 0.02, FX_ON);
      const decal = created[0].ctx;
      assertClean(decal);
      assertConceptColors(decal.colors);
      // blood splatter painted with new vivid crimson blood tokens
      expect(decal.colors.has(THERMAL.bloodMid) || decal.colors.has(THERMAL.blood)).toBe(true);
      expect(decal.colors.has(THERMAL.bloodLight) || decal.colors.has(THERMAL.bloodInk)).toBe(true);
      // scorch: dark ink + warm-dark neutral char lobes (steel) + faint crimson-dim ember ring
      expect(decal.colors.has(THERMAL.ink)).toBe(true);
      expect(decal.colors.has(THERMAL.steel)).toBe(true);
      expect(decal.colors.has(THERMAL.crimsonDim)).toBe(true);
      // old bluish ash hardcode is gone
      expect(decal.colors.has('#1c252d')).toBe(false);
      expect(decal.colors.has(THERMAL.midGray)).toBe(true); // ash specks
    });
  });

  it('randomized stress: 400 mixed kills/explosions paint only concept-palette colors onto decals', () => {
    withFakeDocument((created) => {
      const fx = new FxSystem();
      fx.resize(1280, 720, 1, PROJ);
      fx.update(0.016, emptyState(), PROJ, 0, FX_ON);
      const events: GameEvent[] = [];
      for (let i = 0; i < 60; i += 1) {
        events.push({ type: 'enemyKilled', enemyId: i, enemyType: 'walker', x: 3, y: 3, kind: 'pistol', reward: 5, limbs: ALL_LIMBS_TRUE });
        events.push({ type: 'explosion', x: 6, y: 5, radius: 1.5, kind: 'grenade', level: 3 });
      }
      fx.handleEvents(events);
      fx.update(0.016, emptyState(), PROJ, 0.02, FX_ON);
      const decal = created[0].ctx;
      assertClean(decal);
      assertConceptColors(decal.colors);
      for (const col of decal.colors) {
        const family = classifyColor(col);
        const allowedTokens = NEUTRAL_SET.has(col) || CRIMSON_SET.has(col);
        expect(allowedTokens).toBe(true);
        expect(family).not.toBe('forbidden');
      }
    });
  });

  it('shake events drained on the first frame after re-enabling effects.shake are kept; reducedMotion stays zero', () => {
    const fx = new FxSystem();
    fx.update(0.016, emptyState(), PROJ, 0, FX_NO_SHAKE);
    fx.handleEvents([{ type: 'bossPhase', enemyId: 1, phase: 3, x: 6, y: 5 }]);
    // still gated while disabled on the previous frame
    expect(fx.shakeIntensity()).toBe(0);
    expect(fx.getShakeOffset(0.1)).toEqual({ x: 0, y: 0 });
    // first frame with shake re-enabled applies the accumulated event shake
    fx.update(0.016, emptyState(), PROJ, 0.02, FX_ON);
    expect(fx.shakeIntensity()).toBeGreaterThan(8);
    // reducedMotion always zeroes it
    const red = new FxSystem();
    red.update(0.016, emptyState(), PROJ, 0, FX_REDUCED);
    red.handleEvents([{ type: 'bossPhase', enemyId: 1, phase: 3, x: 6, y: 5 }]);
    red.update(0.016, emptyState(), PROJ, 0.02, FX_REDUCED);
    expect(red.shakeIntensity()).toBe(0);
    expect(red.getShakeOffset(0.2)).toEqual({ x: 0, y: 0 });
  });
});
