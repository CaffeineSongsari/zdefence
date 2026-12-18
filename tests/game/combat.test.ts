import { describe, expect, it } from 'vitest';
import {
  ABILITY_DEFS,
  BASE_CENTER,
  DEFENDER_ANCHORS,
  DEFENDER_BASE_DAMAGE,
  DEFENDER_BASE_INTERVAL,
  DEFENDER_RANGE,
  ENEMIES,
  GRID_H,
  GRID_W,
  TOWERS,
  getDefenderCount,
  getTowerLevelDef,
} from '../../src/game/config';
import {
  BOSS_PHASE_SPEED_FACTORS,
  CHAIN_RADIUS,
  GRENADE_FLIGHT_TIME,
  HEAT_ZONE_TICK_INTERVAL,
  MG_RAMP_PER_SHOT,
  STUN_ARM_MULT,
  createCombatRuntime,
  damageEnemy,
  explodeAt,
  getLimbAttackFactor,
  getLimbSpeedFactor,
  stepCombat,
} from '../../src/game/combat';
import type { CombatRuntime } from '../../src/game/combat';
import {
  BREACH_CELLS,
  MAP_ENTRANCES,
  cellKey,
  getTileKind,
  isBarricadeBuildableCell,
  isInsideGrid,
} from '../../src/game/map';
import { computeFlowField, flowCellIndex, getEnemyFlowProfile, nextCell } from '../../src/game/pathfinding';
import type { FlowField } from '../../src/game/pathfinding';
import { Rng } from '../../src/game/rng';
import { ALL_LIMBS } from '../../src/game/types';
import type {
  Barricade,
  CellCoord,
  Enemy,
  EnemyType,
  GameEvent,
  GameState,
  LimbSet,
  Projectile,
  SpawnEntry,
  Tower,
  TowerLevel,
  TowerType,
  Vec2,
  WaveRuntime,
} from '../../src/game/types';

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

const DT = 1 / 60;
const LIMB_ORDER: readonly (keyof LimbSet)[] = ['leftArm', 'rightArm', 'leftLeg', 'rightLeg'];

const BREACH_KEYS: Set<string> = new Set(BREACH_CELLS.map((c) => cellKey(c.x, c.y)));

type EventOf<T extends GameEvent['type']> = Extract<GameEvent, { type: T }>;

function eventsOf<T extends GameEvent['type']>(events: GameEvent[], type: T): EventOf<T>[] {
  return events.filter((e): e is EventOf<T> => e.type === type);
}

function must<T>(value: T | null | undefined, label = 'value'): T {
  if (value === null || value === undefined) throw new Error(`expected ${label} to be defined`);
  return value;
}

function makeState(patch: Partial<GameState> = {}): GameState {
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
    seed: 1234,
    rngState: 42,
    nextId: 1,
    totalTime: 0,
    ...patch,
  };
}

function makeEnemy(type: EnemyType, patch: Partial<Enemy> = {}): Enemy {
  const def = ENEMIES[type];
  const limbs: LimbSet = patch.limbs ? { ...patch.limbs } : { ...ALL_LIMBS };
  return {
    id: patch.id ?? 1,
    type,
    variant: 'normal',
    x: 5.5,
    y: 5.5,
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
    limbs,
    limbIntegrity: {
      leftArm: limbs.leftArm ? 1 : 0,
      rightArm: limbs.rightArm ? 1 : 0,
      leftLeg: limbs.leftLeg ? 1 : 0,
      rightLeg: limbs.rightLeg ? 1 : 0,
    },
    hitFlash: 0,
    burning: false,
    ...patch,
  };
}

function makeTower(
  type: TowerType,
  level: TowerLevel,
  x: number,
  y: number,
  patch: Partial<Tower> = {},
): Tower {
  return {
    id: patch.id ?? 100,
    type,
    level,
    padIndex: 0,
    cell: { x: Math.floor(x), y: Math.floor(y) },
    x,
    y,
    cooldown: 0,
    targetId: null,
    angle: 0,
    ramp: 0,
    totalInvested: 0,
    ...patch,
  };
}

function makeBarricade(
  id: number,
  cell: CellCoord,
  hp = 110,
  tier: 1 | 2 | 3 | 4 = 1,
): Barricade {
  return {
    id,
    tier,
    cell: { x: cell.x, y: cell.y },
    x: cell.x + 0.5,
    y: cell.y + 0.5,
    hp,
    maxHp: hp,
    totalInvested: 20,
  };
}

function makeWaveRuntime(entries: SpawnEntry[]): WaveRuntime {
  return {
    wave: 1,
    name: 'test',
    isBoss: false,
    entries,
    nextIndex: 0,
    elapsed: 0,
    total: entries.length,
    killed: 0,
    breached: 0,
  };
}

function spawnEntry(at: number, type: EnemyType, patch: Partial<SpawnEntry> = {}): SpawnEntry {
  return {
    at,
    type,
    variant: 'normal',
    hpMultiplier: 1,
    speedMultiplier: 1,
    rewardMultiplier: 1,
    ...patch,
  };
}

interface Ctx {
  state: GameState;
  runtime: CombatRuntime;
  rng: Rng;
  events: GameEvent[];
  emit: (e: GameEvent) => void;
  run: (steps?: number, dt?: number) => void;
}

function setup(patch: Partial<GameState> = {}, seed = 20261218): Ctx {
  const state = makeState(patch);
  const runtime = createCombatRuntime(state);
  const rng = new Rng(seed);
  const events: GameEvent[] = [];
  const emit = (e: GameEvent) => {
    events.push(e);
  };
  const run = (steps = 1, dt = DT) => {
    for (let i = 0; i < steps; i += 1) stepCombat(state, runtime, dt, emit, rng);
  };
  return { state, runtime, rng, events, emit, run };
}

function setupWithEnemies(enemies: Enemy[], patch: Partial<GameState> = {}): Ctx {
  const ctx = setup(patch);
  ctx.state.enemies.push(...enemies);
  return ctx;
}

function cellCenter(x: number, y: number): Vec2 {
  return { x: x + 0.5, y: y + 0.5 };
}

/** Non-breach cells (inside grid) that have a valid next cell in the flow. */
function pathCells(flow: FlowField): CellCoord[] {
  const out: CellCoord[] = [];
  for (let y = 0; y < GRID_H; y += 1) {
    for (let x = 0; x < GRID_W; x += 1) {
      if (!isInsideGrid(x, y)) continue;
      if (BREACH_KEYS.has(cellKey(x, y))) continue;
      if (!nextCell(flow, x, y)) continue;
      out.push({ x, y });
    }
  }
  return out;
}

/** A non-breach cell near the base whose center is within [minDist, maxDist] of BASE_CENTER. */
function findCellNearBase(minDist: number, maxDist: number): CellCoord {
  let fallback: CellCoord | null = null;
  for (let y = 0; y < GRID_H; y += 1) {
    for (let x = 0; x < GRID_W; x += 1) {
      if (BREACH_KEYS.has(cellKey(x, y))) continue;
      const d = Math.hypot(x + 0.5 - BASE_CENTER.x, y + 0.5 - BASE_CENTER.y);
      if (d < minDist || d > maxDist) continue;
      const kind = getTileKind(x, y);
      if (kind === 'road' || kind === 'protected' || kind === 'pad') return { x, y };
      if (!fallback) fallback = { x, y };
    }
  }
  if (fallback) return fallback;
  throw new Error(`no cell near base within [${minDist}, ${maxDist}]`);
}

function farPointFromBase(): Vec2 {
  const candidates: Vec2[] = [
    { x: 0.5, y: 0.5 },
    { x: GRID_W - 0.5, y: 0.5 },
    { x: 0.5, y: GRID_H - 0.5 },
    { x: GRID_W - 0.5, y: GRID_H - 0.5 },
  ];
  for (const p of candidates) {
    if (Math.hypot(p.x - BASE_CENTER.x, p.y - BASE_CENTER.y) > DEFENDER_RANGE + 1) return p;
  }
  throw new Error('no point far from base');
}

/** Two distinct non-breach flow cells within 2 tiles of each other, sorted by distance to base. */
function findEnemyPair(flow: FlowField): [CellCoord, CellCoord] {
  const cells = pathCells(flow);
  for (const a of cells) {
    for (const b of cells) {
      if (a.x === b.x && a.y === b.y) continue;
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      if (d > 2) continue;
      const da = Math.hypot(a.x + 0.5 - BASE_CENTER.x, a.y + 0.5 - BASE_CENTER.y);
      const db = Math.hypot(b.x + 0.5 - BASE_CENTER.x, b.y + 0.5 - BASE_CENTER.y);
      if (Math.abs(da - db) < 0.2) continue;
      return da < db ? [a, b] : [b, a];
    }
  }
  throw new Error('no suitable enemy pair found in flow');
}

/* ---- Barricade setup discovery (works with whatever map/flow lands) ---- */

interface BarricadeSetup {
  barricadeCell: CellCoord;
  approachCell: CellCoord;
  barricadePos: Vec2;
  approachPos: Vec2;
}

let cachedBarricadeSetup: BarricadeSetup | null = null;

function findBarricadeSetup(): BarricadeSetup {
  const profile = getEnemyFlowProfile('walker');
  for (let by = 0; by < GRID_H; by += 1) {
    for (let bx = 0; bx < GRID_W; bx += 1) {
      if (!isInsideGrid(bx, by)) continue;
      if (BREACH_KEYS.has(cellKey(bx, by))) continue;
      if (!isBarricadeBuildableCell(bx, by)) continue;
      const fake = makeBarricade(1, { x: bx, y: by });
      const flow = computeFlowField([fake], 0, profile);
      for (let cy = 0; cy < GRID_H; cy += 1) {
        for (let cx = 0; cx < GRID_W; cx += 1) {
          if (cx === bx && cy === by) continue;
          if (BREACH_KEYS.has(cellKey(cx, cy))) continue;
          const n = nextCell(flow, cx, cy);
          if (n && n.x === bx && n.y === by) {
            return {
              barricadeCell: { x: bx, y: by },
              approachCell: { x: cx, y: cy },
              barricadePos: cellCenter(bx, by),
              approachPos: cellCenter(cx, cy),
            };
          }
        }
      }
    }
  }
  throw new Error('could not find a barricade cell that walker flow attacks');
}

function barricadeSetup(): BarricadeSetup {
  if (!cachedBarricadeSetup) cachedBarricadeSetup = findBarricadeSetup();
  return cachedBarricadeSetup;
}

/** Place an enemy just inside attack range of the barricade, inside the approach cell. */
function placeAdjacentToBarricade(setup: BarricadeSetup, enemy: Enemy, gap = 0.005): void {
  const dx = setup.approachPos.x - setup.barricadePos.x;
  const dy = setup.approachPos.y - setup.barricadePos.y;
  const len = Math.hypot(dx, dy);
  const dist = 0.5 + enemy.radius + gap;
  enemy.x = setup.barricadePos.x + (dx / len) * dist;
  enemy.y = setup.barricadePos.y + (dy / len) * dist;
}

function buildBarricadeCtx(barricadeHp = 110): {
  ctx: Ctx;
  setup: BarricadeSetup;
  barricade: Barricade;
} {
  const bsetup = barricadeSetup();
  const barricade = makeBarricade(50, bsetup.barricadeCell, barricadeHp);
  const ctx = setup({ barricades: [barricade] });
  return { ctx, setup: bsetup, barricade };
}

function speedSnap(
  type: EnemyType,
  limbs: Partial<LimbSet> = {},
  extra: Partial<
    Pick<Enemy, 'enraged' | 'bossPhase' | 'hasteTimer' | 'hasteFactor' | 'slowTimer' | 'slowFactor'>
  > = {},
) {
  return {
    type,
    limbs: { ...ALL_LIMBS, ...limbs },
    enraged: extra.enraged ?? false,
    bossPhase: extra.bossPhase ?? 1,
    hasteTimer: extra.hasteTimer ?? 0,
    hasteFactor: extra.hasteFactor ?? 0,
    slowTimer: extra.slowTimer ?? 0,
    slowFactor: extra.slowFactor ?? 0,
  };
}

/* ------------------------------------------------------------------ */
/* Pure limb / status multipliers                                      */
/* ------------------------------------------------------------------ */

describe('limb speed & attack factors', () => {
  it('legs: 2 → 1.0, 1 → 0.65, 0 → 0.35; no arms ×0.8; enraged ×1.25', () => {
    expect(getLimbSpeedFactor(speedSnap('walker'))).toBeCloseTo(1, 10);
    expect(getLimbSpeedFactor(speedSnap('walker', { leftLeg: false }))).toBeCloseTo(0.65, 10);
    expect(getLimbSpeedFactor(speedSnap('walker', { leftLeg: false, rightLeg: false }))).toBeCloseTo(
      0.35,
      10,
    );
    expect(getLimbSpeedFactor(speedSnap('walker', { rightLeg: false }))).toBeCloseTo(0.65, 10);

    // armless (−20%) multiplies the leg factor
    const armless = speedSnap('walker', { leftArm: false, rightArm: false });
    expect(getLimbSpeedFactor(armless)).toBeCloseTo(STUN_ARM_MULT, 10);
    expect(getLimbSpeedFactor(armless)).toBeCloseTo(0.8, 10);
    expect(
      getLimbSpeedFactor(speedSnap('walker', { leftArm: false, rightArm: false, leftLeg: false })),
    ).toBeCloseTo(0.65 * 0.8, 10);
    expect(
      getLimbSpeedFactor(
        speedSnap('walker', { leftArm: false, rightArm: false, leftLeg: false, rightLeg: false }),
      ),
    ).toBeCloseTo(0.35 * 0.8, 10);
    // one arm does not trigger the armless penalty
    expect(getLimbSpeedFactor(speedSnap('walker', { leftArm: false }))).toBeCloseTo(1, 10);

    // enraged (+25%)
    expect(getLimbSpeedFactor(speedSnap('walker', {}, { enraged: true }))).toBeCloseTo(1.25, 10);
    expect(
      getLimbSpeedFactor(speedSnap('walker', { leftLeg: false }, { enraged: true })),
    ).toBeCloseTo(0.65 * 1.25, 10);
    expect(
      getLimbSpeedFactor(
        speedSnap('walker', { leftLeg: false, rightLeg: false }, { enraged: true }),
      ),
    ).toBeCloseTo(0.35 * 1.25, 10);
  });

  it('boss phase speed ×1.0 / ×1.15 / ×1.3 with no extra enrage multiplier', () => {
    expect(getLimbSpeedFactor(speedSnap('colossus', {}, { bossPhase: 1 }))).toBeCloseTo(1, 10);
    expect(getLimbSpeedFactor(speedSnap('colossus', {}, { bossPhase: 2 }))).toBeCloseTo(1.15, 10);
    expect(getLimbSpeedFactor(speedSnap('colossus', {}, { bossPhase: 3 }))).toBeCloseTo(1.3, 10);
    expect(BOSS_PHASE_SPEED_FACTORS[1]).toBe(1);
    expect(BOSS_PHASE_SPEED_FACTORS[2]).toBeCloseTo(1.15, 10);
    expect(BOSS_PHASE_SPEED_FACTORS[3]).toBeCloseTo(1.3, 10);
    // enraged flag must not add 1.25 to a boss
    expect(
      getLimbSpeedFactor(speedSnap('colossus', {}, { bossPhase: 2, enraged: true })),
    ).toBeCloseTo(1.15, 10);
    expect(
      getLimbSpeedFactor(speedSnap('colossus', {}, { bossPhase: 3, enraged: true })),
    ).toBeCloseTo(1.3, 10);
    // boss limb loss is not possible, but limbs are ignored regardless
    expect(
      getLimbSpeedFactor(
        speedSnap(
          'colossus',
          { leftLeg: false, rightLeg: false, leftArm: false, rightArm: false },
          { bossPhase: 1 },
        ),
      ),
    ).toBeCloseTo(1, 10);
  });

  it('haste (+30%) and slow (−20% / −30%) apply only while timers are > 0', () => {
    expect(getLimbSpeedFactor(speedSnap('walker', {}, { hasteTimer: 2, hasteFactor: 0.3 }))).toBeCloseTo(
      1.3,
      10,
    );
    expect(getLimbSpeedFactor(speedSnap('walker', {}, { hasteTimer: 0, hasteFactor: 0.3 }))).toBeCloseTo(
      1,
      10,
    );
    expect(getLimbSpeedFactor(speedSnap('walker', {}, { slowTimer: 1, slowFactor: 0.2 }))).toBeCloseTo(
      0.8,
      10,
    );
    expect(getLimbSpeedFactor(speedSnap('walker', {}, { slowTimer: 1, slowFactor: 0.3 }))).toBeCloseTo(
      0.7,
      10,
    );
    expect(getLimbSpeedFactor(speedSnap('walker', {}, { slowTimer: 0, slowFactor: 0.3 }))).toBeCloseTo(
      1,
      10,
    );
  });

  it('combines limb, enrage, haste and slow multiplicatively and floors at 0', () => {
    const combined = speedSnap(
      'walker',
      { leftLeg: false, leftArm: false },
      { enraged: true, hasteTimer: 2, hasteFactor: 0.3, slowTimer: 1, slowFactor: 0.3 },
    );
    // 0.65 * 1.25 * 1.3 * 0.7
    expect(getLimbSpeedFactor(combined)).toBeCloseTo(0.65 * 1.25 * 1.3 * 0.7, 10);

    const all = speedSnap(
      'walker',
      { leftArm: false, rightArm: false, leftLeg: false, rightLeg: false },
      { hasteTimer: 1, hasteFactor: 0.3, slowTimer: 1, slowFactor: 0.2 },
    );
    expect(getLimbSpeedFactor(all)).toBeCloseTo(0.35 * 0.8 * 1.3 * 0.8, 10);

    expect(getLimbSpeedFactor(speedSnap('walker', {}, { slowTimer: 1, slowFactor: 1 }))).toBe(0);
    expect(getLimbSpeedFactor(speedSnap('walker', {}, { slowTimer: 1, slowFactor: 1.5 }))).toBe(0);
    expect(getLimbSpeedFactor(speedSnap('walker', {}, { slowTimer: 1, slowFactor: 2.5 }))).toBe(0);
  });

  it('attack factor: arms 2 / 1 / 0 → 1 / 0.6 / 0.25 (legs do not matter)', () => {
    expect(getLimbAttackFactor({ limbs: { ...ALL_LIMBS } })).toBe(1);
    expect(getLimbAttackFactor({ limbs: { ...ALL_LIMBS, leftLeg: false, rightLeg: false } })).toBe(1);
    expect(getLimbAttackFactor({ limbs: { ...ALL_LIMBS, leftArm: false } })).toBeCloseTo(0.6, 10);
    expect(getLimbAttackFactor({ limbs: { ...ALL_LIMBS, rightArm: false } })).toBeCloseTo(0.6, 10);
    expect(getLimbAttackFactor({ limbs: { ...ALL_LIMBS, leftArm: false, rightArm: false } })).toBeCloseTo(
      0.25,
      10,
    );
    expect(
      getLimbAttackFactor({
        limbs: { leftArm: false, rightArm: false, leftLeg: false, rightLeg: false },
      }),
    ).toBeCloseTo(0.25, 10);
  });
});

/* ------------------------------------------------------------------ */
/* damageEnemy: severing, enrage, slow, rewards                        */
/* ------------------------------------------------------------------ */

describe('damageEnemy', () => {
  it('only grenade/chain damage severs limbs', () => {
    for (const kind of ['pistol', 'mg', 'residual', 'flare', 'defender'] as const) {
      const ctx = setup();
      const enemy = makeEnemy('walker', { id: 1, hp: 5000, maxHp: 10000 });
      ctx.state.enemies.push(enemy);
      const res = damageEnemy(ctx.state, enemy, 3000, kind, ctx.emit, { runtime: ctx.runtime });
      expect(res.killed).toBe(false);
      expect(enemy.hp).toBe(2000);
      expect(enemy.limbs).toEqual(ALL_LIMBS);
      expect(enemy.limbIntegrity).toEqual({ leftArm: 1, rightArm: 1, leftLeg: 1, rightLeg: 1 });
      expect(eventsOf(ctx.events, 'limbSevered')).toHaveLength(0);
      expect(eventsOf(ctx.events, 'damage')).toHaveLength(1);
      expect(eventsOf(ctx.events, 'damage')[0]).toMatchObject({
        enemyId: 1,
        enemyType: 'walker',
        damage: 3000,
        kind,
      });
    }
  });

  it('grenade damage reduces integrity by amount × limbVulnerability / maxHp and severs at ≤ 0', () => {
    const ctx = setup();
    const enemy = makeEnemy('walker', { id: 1, hp: 100, maxHp: 100 });
    enemy.limbIntegrity = { leftArm: 0.1, rightArm: 1, leftLeg: 0.05, rightLeg: 1 };
    ctx.state.enemies.push(enemy);

    // loss per limb = 10 * 1.5 / 100 = 0.15
    const res = damageEnemy(ctx.state, enemy, 10, 'grenade', ctx.emit, { runtime: ctx.runtime });
    expect(res.killed).toBe(false);
    expect(enemy.hp).toBe(90);
    expect(enemy.hitFlash).toBe(1);
    expect(enemy.limbs).toEqual({ leftArm: false, rightArm: true, leftLeg: false, rightLeg: true });
    expect(enemy.limbIntegrity.leftArm).toBe(0);
    expect(enemy.limbIntegrity.leftLeg).toBe(0);
    expect(enemy.limbIntegrity.rightArm).toBeCloseTo(0.85, 10);
    expect(enemy.limbIntegrity.rightLeg).toBeCloseTo(0.85, 10);

    const severed = eventsOf(ctx.events, 'limbSevered');
    expect(severed.map((e) => e.limb)).toEqual(['leftArm', 'leftLeg']);
    expect(severed[0]).toMatchObject({ enemyId: 1, enemyType: 'walker', kind: 'grenade' });

    // limb loss affects derived factors
    expect(getLimbSpeedFactor(enemy)).toBeCloseTo(0.65, 10);
    expect(getLimbAttackFactor(enemy)).toBeCloseTo(0.6, 10);
  });

  it('chain damage also severs limbs and emits limbSevered before enemyKilled', () => {
    const ctx = setup();
    const enemy = makeEnemy('walker', { id: 4, hp: 5000, maxHp: 10000 });
    ctx.state.enemies.push(enemy);
    damageEnemy(ctx.state, enemy, 3000, 'grenade', ctx.emit, { runtime: ctx.runtime });
    // integrity now 0.55 on each limb
    ctx.events.length = 0;
    const res = damageEnemy(ctx.state, enemy, 4000, 'chain', ctx.emit, { runtime: ctx.runtime });
    expect(res.killed).toBe(true);
    expect(enemy.limbs).toEqual({ leftArm: false, rightArm: false, leftLeg: false, rightLeg: false });
    const types = ctx.events.map((e) => e.type);
    expect(types).toEqual([
      'damage',
      'limbSevered',
      'limbSevered',
      'limbSevered',
      'limbSevered',
      'enemyKilled',
    ]);
    const killed = eventsOf(ctx.events, 'enemyKilled')[0];
    expect(killed).toMatchObject({ enemyId: 4, kind: 'chain' });
    expect(killed.limbs).toEqual({
      leftArm: false,
      rightArm: false,
      leftLeg: false,
      rightLeg: false,
    });
  });

  it('bosses are immune to limb severing', () => {
    const ctx = setup();
    const boss = makeEnemy('colossus', { id: 9 });
    ctx.state.enemies.push(boss);

    damageEnemy(ctx.state, boss, 600, 'grenade', ctx.emit, { runtime: ctx.runtime });
    expect(boss.hp).toBe(700);
    expect(boss.limbs).toEqual(ALL_LIMBS);
    expect(boss.limbIntegrity).toEqual({ leftArm: 1, rightArm: 1, leftLeg: 1, rightLeg: 1 });
    expect(eventsOf(ctx.events, 'limbSevered')).toHaveLength(0);

    // crosses phase 2 (<= 50%) with chain damage → phase event, still no severing
    ctx.events.length = 0;
    damageEnemy(ctx.state, boss, 200, 'chain', ctx.emit, { runtime: ctx.runtime });
    expect(boss.hp).toBe(500);
    expect(boss.bossPhase).toBe(2);
    expect(eventsOf(ctx.events, 'bossPhase').map((e) => e.phase)).toEqual([2]);
    expect(eventsOf(ctx.events, 'limbSevered')).toHaveLength(0);
    expect(boss.limbs).toEqual(ALL_LIMBS);
    expect(boss.limbIntegrity).toEqual({ leftArm: 1, rightArm: 1, leftLeg: 1, rightLeg: 1 });
  });

  it('derived enrage: turns on at ≤30% hp with a leg, off when all legs are gone', () => {
    const ctx = setup();
    const enemy = makeEnemy('walker', { id: 1, hp: 31, maxHp: 100 });
    ctx.state.enemies.push(enemy);

    damageEnemy(ctx.state, enemy, 1, 'pistol', ctx.emit, { runtime: ctx.runtime });
    expect(enemy.hp).toBe(30);
    expect(enemy.enraged).toBe(true);

    // Sever both legs with a small chain hit: 2 * 1.5 / 100 = 0.03 per limb
    enemy.limbIntegrity.leftLeg = 0.02;
    enemy.limbIntegrity.rightLeg = 0.02;
    ctx.events.length = 0;
    damageEnemy(ctx.state, enemy, 2, 'chain', ctx.emit, { runtime: ctx.runtime });
    expect(enemy.hp).toBe(28);
    expect(enemy.limbs.leftLeg).toBe(false);
    expect(enemy.limbs.rightLeg).toBe(false);
    expect(enemy.limbs.leftArm).toBe(true);
    expect(enemy.enraged).toBe(false);
    expect(getLimbSpeedFactor(enemy)).toBeCloseTo(0.35, 10);

    // legs gone from the start → never enrages even at low hp
    const legless = makeEnemy('walker', {
      id: 2,
      hp: 20,
      maxHp: 100,
      limbs: { leftArm: true, rightArm: true, leftLeg: false, rightLeg: false },
    });
    ctx.state.enemies.push(legless);
    damageEnemy(ctx.state, legless, 5, 'pistol', ctx.emit, { runtime: ctx.runtime });
    expect(legless.hp).toBe(15);
    expect(legless.enraged).toBe(false);
  });

  it('enrage toggles from hp threshold and is re-derived each step (off when legs lost)', () => {
    const ctx = setup();
    const pc = must(pathCells(ctx.runtime.flowFields.walker)[0]);
    const enemy = makeEnemy('walker', { id: 1, hp: 10, maxHp: 46, speed: 0, x: pc.x + 0.5, y: pc.y + 0.5 });
    ctx.state.enemies.push(enemy);
    ctx.run(1);
    expect(enemy.enraged).toBe(true);

    enemy.limbs.leftLeg = false;
    enemy.limbs.rightLeg = false;
    enemy.limbIntegrity.leftLeg = 0;
    enemy.limbIntegrity.rightLeg = 0;
    ctx.run(1);
    expect(enemy.enraged).toBe(false);
    expect(enemy.hp).toBeGreaterThan(0);
  });

  it('MG suppression slow: stronger factor + longer time when stacking', () => {
    const ctx = setup();
    const enemy = makeEnemy('brute');
    ctx.state.enemies.push(enemy);

    damageEnemy(ctx.state, enemy, 1, 'mg', ctx.emit, {
      slow: { factor: 0.2, duration: 1 },
      runtime: ctx.runtime,
    });
    expect(enemy.slowFactor).toBeCloseTo(0.2, 10);
    expect(enemy.slowTimer).toBeCloseTo(1, 10);

    // stronger + longer replaces while active
    enemy.slowTimer = 0.4;
    damageEnemy(ctx.state, enemy, 1, 'mg', ctx.emit, {
      slow: { factor: 0.3, duration: 1 },
      runtime: ctx.runtime,
    });
    expect(enemy.slowFactor).toBeCloseTo(0.3, 10);
    expect(enemy.slowTimer).toBeCloseTo(1, 10);

    // weaker + shorter while active: keeps stronger factor and longer timer
    enemy.slowTimer = 0.3;
    damageEnemy(ctx.state, enemy, 1, 'mg', ctx.emit, {
      slow: { factor: 0.2, duration: 1 },
      runtime: ctx.runtime,
    });
    expect(enemy.slowFactor).toBeCloseTo(0.3, 10);
    expect(enemy.slowTimer).toBeCloseTo(1, 10);

    // weaker + shorter than remaining: nothing shrinks
    enemy.slowTimer = 0.9;
    damageEnemy(ctx.state, enemy, 1, 'mg', ctx.emit, {
      slow: { factor: 0.2, duration: 0.5 },
      runtime: ctx.runtime,
    });
    expect(enemy.slowFactor).toBeCloseTo(0.3, 10);
    expect(enemy.slowTimer).toBeCloseTo(0.9, 10);

    // after expiry, a weaker slow applies fresh
    enemy.slowTimer = 0;
    enemy.slowFactor = 0;
    damageEnemy(ctx.state, enemy, 1, 'mg', ctx.emit, {
      slow: { factor: 0.2, duration: 1 },
      runtime: ctx.runtime,
    });
    expect(enemy.slowFactor).toBeCloseTo(0.2, 10);
    expect(enemy.slowTimer).toBeCloseTo(1, 10);
  });

  it('death grants scaled reward, updates stats/wave counters and cleans transient maps', () => {
    const ctx = setup({
      waveRuntime: makeWaveRuntime([]),
      scrap: 10,
      nextId: 20,
    });
    const enemy = makeEnemy('runner', { id: 7 });
    ctx.state.enemies.push(enemy);
    ctx.runtime.rewardMultipliers.set(7, 1.5);
    ctx.runtime.screamerTimers.set(7, 3);
    const livesBefore = ctx.state.enemies.length;

    const res = damageEnemy(ctx.state, enemy, 999, 'pistol', ctx.emit, { runtime: ctx.runtime });
    expect(res.killed).toBe(true);
    expect(enemy.hp).toBe(0);
    expect(ctx.state.enemies.length).toBe(livesBefore - 1);
    // runner reward 5 × 1.5 = 7.5 → 8
    expect(ctx.state.scrap).toBe(18);
    expect(ctx.state.stats.scrapEarned).toBe(8);
    expect(ctx.state.stats.kills).toBe(1);
    expect(ctx.state.waveRuntime?.killed).toBe(1);
    expect(ctx.runtime.rewardMultipliers.has(7)).toBe(false);
    expect(ctx.runtime.screamerTimers.has(7)).toBe(false);

    const killed = eventsOf(ctx.events, 'enemyKilled')[0];
    expect(killed).toMatchObject({
      enemyId: 7,
      enemyType: 'runner',
      kind: 'pistol',
      reward: 8,
      limbs: ALL_LIMBS,
    });

    // second damage call on the dead object is a no-op (no double rewards)
    ctx.events.length = 0;
    const again = damageEnemy(ctx.state, enemy, 10, 'pistol', ctx.emit, { runtime: ctx.runtime });
    expect(again.killed).toBe(false);
    expect(ctx.events).toHaveLength(0);
    expect(ctx.state.scrap).toBe(18);
  });

  it('defaults reward multiplier to 1 when the enemy was not spawned through a wave', () => {
    const ctx = setup({ waveRuntime: makeWaveRuntime([]) });
    const enemy = makeEnemy('brute', { id: 3 });
    ctx.state.enemies.push(enemy);
    damageEnemy(ctx.state, enemy, 9999, 'pistol', ctx.emit, { runtime: ctx.runtime });
    expect(ctx.state.scrap).toBe(18);
    expect(eventsOf(ctx.events, 'enemyKilled')[0].reward).toBe(18);
    expect(ctx.state.waveRuntime?.killed).toBe(1);
  });
});

/* ------------------------------------------------------------------ */
/* Boss phases                                                         */
/* ------------------------------------------------------------------ */

describe('boss phase transitions', () => {
  it('emits phase 2 at ≤50% and phase 3 at ≤25% with enrage and speed changes', () => {
    const ctx = setup();
    const boss = makeEnemy('colossus', { id: 9 });
    ctx.state.enemies.push(boss);
    expect(getLimbSpeedFactor(boss)).toBeCloseTo(1.0, 10);

    // 1300 → 650 (= 50%)
    damageEnemy(ctx.state, boss, 650, 'pistol', ctx.emit, { runtime: ctx.runtime });
    expect(boss.hp).toBe(650);
    expect(boss.bossPhase).toBe(2);
    expect(boss.enraged).toBe(true);
    expect(eventsOf(ctx.events, 'bossPhase').map((e) => e.phase)).toEqual([2]);
    expect(getLimbSpeedFactor(boss)).toBeCloseTo(1.15, 10);

    // one point above 25% does not advance
    ctx.events.length = 0;
    damageEnemy(ctx.state, boss, 324, 'pistol', ctx.emit, { runtime: ctx.runtime });
    expect(boss.hp).toBe(326);
    expect(boss.bossPhase).toBe(2);
    expect(eventsOf(ctx.events, 'bossPhase')).toHaveLength(0);

    // 326 → 325 (= 25%)
    damageEnemy(ctx.state, boss, 1, 'pistol', ctx.emit, { runtime: ctx.runtime });
    expect(boss.hp).toBe(325);
    expect(boss.bossPhase).toBe(3);
    expect(boss.enraged).toBe(true);
    expect(eventsOf(ctx.events, 'bossPhase').map((e) => e.phase)).toEqual([3]);
    expect(eventsOf(ctx.events, 'bossPhase')[0]).toMatchObject({ enemyId: 9, phase: 3, x: boss.x, y: boss.y });
    expect(getLimbSpeedFactor(boss)).toBeCloseTo(1.3, 10);
  });

  it('a single massive hit crossing both thresholds emits phase 2 then phase 3 while alive', () => {
    const ctx = setup();
    const boss = makeEnemy('colossus', { id: 5, hp: 1300, maxHp: 1300 });
    ctx.state.enemies.push(boss);

    damageEnemy(ctx.state, boss, 1000, 'grenade', ctx.emit, { runtime: ctx.runtime });
    expect(boss.hp).toBe(300);
    expect(boss.bossPhase).toBe(3);
    expect(boss.enraged).toBe(true);
    expect(eventsOf(ctx.events, 'bossPhase').map((e) => e.phase)).toEqual([2, 3]);
    expect(ctx.state.enemies).toContain(boss);
    expect(eventsOf(ctx.events, 'enemyKilled')).toHaveLength(0);

    // subsequent hits do not re-emit phases
    ctx.events.length = 0;
    damageEnemy(ctx.state, boss, 100, 'pistol', ctx.emit, { runtime: ctx.runtime });
    expect(eventsOf(ctx.events, 'bossPhase')).toHaveLength(0);
    expect(boss.bossPhase).toBe(3);
  });

  it('killing a boss (even with one huge hit) emits no bossPhase events', () => {
    const ctx = setup();
    const boss = makeEnemy('colossus', { id: 6 });
    ctx.state.enemies.push(boss);
    const res = damageEnemy(ctx.state, boss, 1300, 'pistol', ctx.emit, { runtime: ctx.runtime });
    expect(res.killed).toBe(true);
    expect(eventsOf(ctx.events, 'bossPhase')).toHaveLength(0);
    expect(ctx.events.map((e) => e.type)).toEqual(['damage', 'enemyKilled']);

    ctx.events.length = 0;
    const boss2 = makeEnemy('colossus', { id: 7 });
    ctx.state.enemies.push(boss2);
    damageEnemy(ctx.state, boss2, 5000, 'grenade', ctx.emit, { runtime: ctx.runtime });
    expect(eventsOf(ctx.events, 'bossPhase')).toHaveLength(0);
    expect(eventsOf(ctx.events, 'enemyKilled')).toHaveLength(1);
  });

  it('boss movement speed follows phase multipliers in simulation', () => {
    for (const [damage, expected] of [
      [0, 1.0],
      [650, 1.15],
      [980, 1.3],
    ] as const) {
      const ctx = setup();
      const pc = must(pathCells(ctx.runtime.flowFields.colossus)[0]);
      const next = must(nextCell(ctx.runtime.flowFields.colossus, pc.x, pc.y));
      const boss = makeEnemy('colossus', { id: 9, x: pc.x + 0.5, y: pc.y + 0.5 });
      ctx.state.enemies.push(boss);
      if (damage > 0) {
        damageEnemy(ctx.state, boss, damage, 'pistol', ctx.emit, { runtime: ctx.runtime });
      }
      const sx = boss.x;
      const sy = boss.y;
      ctx.run(1);
      const moved = Math.hypot(boss.x - sx, boss.y - sy);
      const dirX = next.x + 0.5 - (pc.x + 0.5);
      const dirY = next.y + 0.5 - (pc.y + 0.5);
      const len = Math.hypot(dirX, dirY);
      // small dt move stays on the segment toward the next cell center
      expect(moved).toBeCloseTo(boss.speed * expected * DT, 6);
      expect((boss.x - sx) * dirX + (boss.y - sy) * dirY).toBeGreaterThan(0);
      expect(len).toBeGreaterThan(0);
    }
  });
});

/* ------------------------------------------------------------------ */
/* Pistol tower                                                        */
/* ------------------------------------------------------------------ */

describe('pistol tower', () => {
  function pistolShot(
    level: TowerLevel,
    enemyPatch: Partial<Enemy>,
    armory = 0,
    type: EnemyType = 'brute',
  ): { ctx: Ctx; enemy: Enemy; damage: number } {
    const ctx = setup({ base: { hp: 100, maxHp: 100, levels: { fortify: 0, armory, survivors: 0 } } });
    const pc = must(pathCells(ctx.runtime.flowFields[type])[0]);
    const enemy = makeEnemy(type, {
      id: 1,
      x: pc.x + 0.5,
      y: pc.y + 0.5,
      speed: 0,
      ...enemyPatch,
    });
    ctx.state.enemies.push(enemy);
    const tower = makeTower('pistol', level, enemy.x + 2, enemy.y, { id: 100 });
    ctx.state.towers.push(tower);
    ctx.run(1);
    const shots = eventsOf(ctx.events, 'shot');
    expect(shots).toHaveLength(1);
    expect(shots[0]).toMatchObject({
      towerId: 100,
      towerType: 'pistol',
      level,
      fromX: tower.x,
      fromY: tower.y,
      toX: enemy.x,
      toY: enemy.y,
    });
    const dmg = eventsOf(ctx.events, 'damage').find((e) => e.kind === 'pistol');
    expect(dmg).toBeDefined();
    return { ctx, enemy, damage: must(dmg).damage };
  }

  it('Lv4 executes for ×1.5 only when hp ≤ 35% maxHp', () => {
    const def4 = getTowerLevelDef('pistol', 4);
    expect(def4.executeThreshold).toBe(0.35);
    // brute maxHp 240 → threshold 84
    const atThreshold = pistolShot(4, { hp: 84, maxHp: 240 });
    expect(atThreshold.damage).toBeCloseTo(48 * 1.5, 10);
    expect(atThreshold.enemy.hp).toBeCloseTo(84 - 72, 10);

    const below = pistolShot(4, { hp: 50, maxHp: 240 });
    expect(below.damage).toBeCloseTo(72, 10);
    // 50 - 72 kills the enemy: hp clamps to 0, it is removed and a kill event fires
    expect(below.enemy.hp).toBe(0);
    expect(below.ctx.state.enemies).not.toContain(below.enemy);
    expect(eventsOf(below.ctx.events, 'enemyKilled')).toHaveLength(1);

    // hp 85 is above 84 → normal 48 damage
    const above = pistolShot(4, { hp: 85, maxHp: 240 });
    expect(above.damage).toBeCloseTo(48, 10);
    expect(above.enemy.hp).toBeCloseTo(37, 10);
  });

  it('Lv1 and Lv3 never execute', () => {
    const lv1 = pistolShot(1, { hp: 5, maxHp: 240 });
    expect(lv1.damage).toBeCloseTo(16, 10);
    const lv3 = pistolShot(3, { hp: 5, maxHp: 240 });
    expect(lv3.damage).toBeCloseTo(33, 10);
  });

  it('armory Lv3 multiplies tower damage by 1.15 (Lv1 and Lv4 execute)', () => {
    const lv1 = pistolShot(1, { hp: 240, maxHp: 240 }, 3);
    expect(lv1.damage).toBeCloseTo(16 * 1.15, 10);

    // execute bonus applies on top of armory: 48 * 1.15 * 1.5
    const lv4 = pistolShot(4, { hp: 80, maxHp: 240 }, 3);
    expect(lv4.damage).toBeCloseTo(48 * 1.15 * 1.5, 10);
  });

  it('keeps a sticky target while in range and re-picks when it dies or leaves range', () => {
    const ctx = setup();
    const [cA, cB] = findEnemyPair(ctx.runtime.flowFields.walker);
    const A = makeEnemy('brute', { id: 1, x: cA.x + 0.5, y: cA.y + 0.5, speed: 0, hp: 100000, maxHp: 100000 });
    const B = makeEnemy('brute', { id: 2, x: cB.x + 0.5, y: cB.y + 0.5, speed: 0, hp: 100000, maxHp: 100000 });
    ctx.state.enemies.push(A, B);
    const tower = makeTower('pistol', 1, (A.x + B.x) / 2, (A.y + B.y) / 2, { id: 100 });
    ctx.state.towers.push(tower);

    // A is closer to BASE_CENTER by construction
    ctx.run(1);
    expect(tower.targetId).toBe(1);

    // move both near the base, with B closer to BASE_CENTER than A: the tower must keep A
    // (sticky) while A stays in range, even though B now has higher progress.
    A.x = BASE_CENTER.x - 2.0;
    A.y = BASE_CENTER.y;
    B.x = BASE_CENTER.x - 1.5;
    B.y = BASE_CENTER.y;
    tower.x = BASE_CENTER.x - 1.75;
    tower.y = BASE_CENTER.y + 1.0;
    expect(Math.hypot(A.x - tower.x, A.y - tower.y)).toBeLessThan(getTowerLevelDef('pistol', 1).range);
    expect(Math.hypot(B.x - tower.x, B.y - tower.y)).toBeLessThan(getTowerLevelDef('pistol', 1).range);
    ctx.run(1);
    expect(tower.targetId).toBe(1);

    // kill A → next step switches to B
    A.hp = 0;
    ctx.state.enemies.splice(ctx.state.enemies.indexOf(A), 1);
    ctx.run(1);
    expect(tower.targetId).toBe(2);

    // B leaves range → target becomes null
    B.x = tower.x + 50;
    ctx.run(1);
    expect(tower.targetId).toBeNull();
    expect(tower.cooldown).toBe(0);
  });
});

/* ------------------------------------------------------------------ */
/* MG tower                                                            */
/* ------------------------------------------------------------------ */

describe('mg tower', () => {
  it('Lv3+ applies suppression slow on hit; Lv1/Lv2 do not', () => {
    for (const [level, factor] of [
      [1, 0],
      [2, 0],
      [3, 0.2],
      [4, 0.3],
    ] as const) {
      const ctx = setup();
      const pc = must(pathCells(ctx.runtime.flowFields.brute)[0]);
      const enemy = makeEnemy('brute', { id: 1, x: pc.x + 0.5, y: pc.y + 0.5 });
      ctx.state.enemies.push(enemy);
      const tower = makeTower('mg', level, enemy.x + 1, enemy.y, { id: 100 });
      ctx.state.towers.push(tower);
      ctx.run(1);
      expect(eventsOf(ctx.events, 'shot')).toHaveLength(1);
      expect(eventsOf(ctx.events, 'shot')[0]).toMatchObject({ towerType: 'mg', level });
      if (factor === 0) {
        expect(enemy.slowTimer).toBe(0);
        expect(enemy.slowFactor).toBe(0);
      } else {
        expect(enemy.slowFactor).toBeCloseTo(factor, 10);
        // applied during tower phase, decremented once during enemy phase
        expect(enemy.slowTimer).toBeCloseTo(1 - DT, 10);
      }
    }
  });

  it('slowed enemies actually move slower', () => {
    const ctx = setup();
    const pc = must(pathCells(ctx.runtime.flowFields.brute)[0]);
    const enemy = makeEnemy('brute', { id: 1, x: pc.x + 0.5, y: pc.y + 0.5 });
    ctx.state.enemies.push(enemy);
    const tower = makeTower('mg', 3, enemy.x + 1, enemy.y, { id: 100 });
    ctx.state.towers.push(tower);
    ctx.run(1);
    expect(enemy.slowTimer).toBeGreaterThan(0);
    const moved = Math.hypot(enemy.x - (pc.x + 0.5), enemy.y - (pc.y + 0.5));
    expect(moved).toBeCloseTo(ENEMIES.brute.speed * 0.8 * DT, 6);
  });

  it('MG Lv4 ramp increases 0.1 per shot up to 1.0 and boosts fire rate', () => {
    const ctx = setup();
    const pc = must(pathCells(ctx.runtime.flowFields.brute)[0]);
    const enemy = makeEnemy('brute', { id: 1, x: pc.x + 0.5, y: pc.y + 0.5, speed: 0, hp: 1e9, maxHp: 1e9 });
    ctx.state.enemies.push(enemy);
    const tower = makeTower('mg', 4, enemy.x + 1, enemy.y, { id: 100 });
    ctx.state.towers.push(tower);

    let shots = 0;
    const rampsAfterShot: number[] = [];
    for (let i = 0; i < 400; i += 1) {
      ctx.events.length = 0;
      ctx.run(1);
      if (eventsOf(ctx.events, 'shot').length > 0) {
        shots += 1;
        rampsAfterShot.push(tower.ramp);
      }
    }
    expect(shots).toBeGreaterThan(25);
    for (let k = 0; k < 10; k += 1) {
      expect(rampsAfterShot[k]).toBeCloseTo(Math.min(1, (k + 1) * MG_RAMP_PER_SHOT), 10);
    }
    expect(rampsAfterShot[0]).toBeCloseTo(0.1, 10);
    expect(rampsAfterShot[10]).toBeCloseTo(1, 10);
    expect(rampsAfterShot[rampsAfterShot.length - 1]).toBe(1);
    expect(Math.max(...rampsAfterShot)).toBeLessThanOrEqual(1);

    // ramped tower out-fires an un-ramped Lv3 tower (interval 0.10) over the same window
    const ctx3 = setup();
    const enemy3 = makeEnemy('brute', { id: 1, x: pc.x + 0.5, y: pc.y + 0.5, speed: 0, hp: 1e9, maxHp: 1e9 });
    ctx3.state.enemies.push(enemy3);
    ctx3.state.towers.push(makeTower('mg', 3, enemy3.x + 1, enemy3.y, { id: 100 }));
    let shots3 = 0;
    for (let i = 0; i < 400; i += 1) {
      ctx3.events.length = 0;
      ctx3.run(1);
      shots3 += eventsOf(ctx3.events, 'shot').length;
    }
    expect(shots).toBeGreaterThan(shots3);
  });

  it('MG Lv4 ramp multiplier ×1.4 at full ramp is applied to cooldown (fires earlier than un-ramped)', () => {
    const pcCell = (ctx: Ctx) => must(pathCells(ctx.runtime.flowFields.brute)[0]);

    const ramped = setup();
    const pcA = pcCell(ramped);
    const eA = makeEnemy('brute', { id: 1, x: pcA.x + 0.5, y: pcA.y + 0.5, speed: 0, hp: 1e9, maxHp: 1e9 });
    ramped.state.enemies.push(eA);
    const tA = makeTower('mg', 4, eA.x + 1, eA.y, { id: 100, cooldown: 0.06, ramp: 1, targetId: 1 });
    ramped.state.towers.push(tA);
    ramped.run(1, 0.05);
    expect(eventsOf(ramped.events, 'shot')).toHaveLength(1);

    const plain = setup();
    const pcB = pcCell(plain);
    const eB = makeEnemy('brute', { id: 1, x: pcB.x + 0.5, y: pcB.y + 0.5, speed: 0, hp: 1e9, maxHp: 1e9 });
    plain.state.enemies.push(eB);
    const tB = makeTower('mg', 4, eB.x + 1, eB.y, { id: 100, cooldown: 0.06, ramp: 0, targetId: 1 });
    plain.state.towers.push(tB);
    plain.run(1, 0.05);
    // 0.06 − 0.05 = 0.01 > 0 → does not fire yet
    expect(eventsOf(plain.events, 'shot')).toHaveLength(0);
    expect(tB.cooldown).toBeCloseTo(0.01, 10);
  });

  it('MG Lv4 ramp resets to 0 when the target changes (including to null)', () => {
    const ctx = setup();
    const [cA, cB] = findEnemyPair(ctx.runtime.flowFields.brute);
    const A = makeEnemy('brute', { id: 1, x: cA.x + 0.5, y: cA.y + 0.5, speed: 0, hp: 1e9, maxHp: 1e9 });
    const B = makeEnemy('brute', { id: 2, x: cB.x + 0.5, y: cB.y + 0.5, speed: 0, hp: 1e9, maxHp: 1e9 });
    ctx.state.enemies.push(A, B);
    const tower = makeTower('mg', 4, (A.x + B.x) / 2, (A.y + B.y) / 2, { id: 100 });
    ctx.state.towers.push(tower);

    // 5 shots on A (closer to base)
    for (let i = 0; i < 5; i += 1) {
      ctx.events.length = 0;
      // force one shot per step by keeping cooldown ready
      tower.cooldown = 0;
      ctx.run(1);
      expect(eventsOf(ctx.events, 'shot')).toHaveLength(1);
    }
    expect(tower.targetId).toBe(1);
    expect(tower.ramp).toBeCloseTo(0.5, 10);

    // A dies → target switches to B → ramp reset then +0.1 for the shot on B
    ctx.state.enemies.splice(ctx.state.enemies.indexOf(A), 1);
    ctx.events.length = 0;
    tower.cooldown = 0;
    ctx.run(1);
    const shots = eventsOf(ctx.events, 'shot');
    expect(shots).toHaveLength(1);
    expect(shots[0].toX).toBeCloseTo(B.x, 10);
    expect(tower.targetId).toBe(2);
    expect(tower.ramp).toBeCloseTo(0.1, 10);

    // B dies → no target → ramp resets to 0
    ctx.state.enemies.splice(ctx.state.enemies.indexOf(B), 1);
    ctx.run(1);
    expect(tower.targetId).toBeNull();
    expect(tower.ramp).toBe(0);
  });

  it('overdrive (+40%) accelerates tower fire rate', () => {
    // direct cooldown check: 0.06 − 0.05×1.4 = −0.01 → fires; without overdrive it wouldn't
    const withOd = setup({ abilities: { cooldown: { flare: 0, overdrive: 0 }, overdriveTimer: 5 } });
    const pc1 = must(pathCells(withOd.runtime.flowFields.brute)[0]);
    const e1 = makeEnemy('brute', { id: 1, x: pc1.x + 0.5, y: pc1.y + 0.5, speed: 0, hp: 1e9, maxHp: 1e9 });
    withOd.state.enemies.push(e1);
    const t1 = makeTower('pistol', 1, e1.x + 1, e1.y, { id: 100, cooldown: 0.06, targetId: 1 });
    withOd.state.towers.push(t1);
    withOd.run(1, 0.05);
    expect(eventsOf(withOd.events, 'shot')).toHaveLength(1);

    const noOd = setup();
    const pc2 = must(pathCells(noOd.runtime.flowFields.brute)[0]);
    const e2 = makeEnemy('brute', { id: 1, x: pc2.x + 0.5, y: pc2.y + 0.5, speed: 0, hp: 1e9, maxHp: 1e9 });
    noOd.state.enemies.push(e2);
    const t2 = makeTower('pistol', 1, e2.x + 1, e2.y, { id: 100, cooldown: 0.06, targetId: 1 });
    noOd.state.towers.push(t2);
    noOd.run(1, 0.05);
    expect(eventsOf(noOd.events, 'shot')).toHaveLength(0);

    // shot-count comparison over 3 seconds
    const countShots = (overdrive: boolean): number => {
      const ctx = setup(
        overdrive
          ? { abilities: { cooldown: { flare: 0, overdrive: 0 }, overdriveTimer: 100 } }
          : {},
      );
      const pc = must(pathCells(ctx.runtime.flowFields.brute)[0]);
      const e = makeEnemy('brute', { id: 1, x: pc.x + 0.5, y: pc.y + 0.5, speed: 0, hp: 1e9, maxHp: 1e9 });
      ctx.state.enemies.push(e);
      ctx.state.towers.push(makeTower('pistol', 1, e.x + 1, e.y, { id: 100 }));
      ctx.run(180);
      return eventsOf(ctx.events, 'shot').length;
    };
    const normal = countShots(false);
    const boosted = countShots(true);
    // 3s / 0.85 ≈ 4 shots (t=0,0.85,1.7,2.55) vs 3s / (0.85/1.4) ≈ 5 shots
    expect(normal).toBe(4);
    expect(boosted).toBe(5);
    expect(boosted).toBeGreaterThan(normal);
  });
});

/* ------------------------------------------------------------------ */
/* Targeting, angles & grenade fire                                    */
/* ------------------------------------------------------------------ */

describe('tower targeting', () => {
  it('pistol picks the enemy closest to BASE_CENTER within range and updates angle with atan2', () => {
    const ctx = setup();
    const towerPos = { x: 1.5, y: 1.5 };
    const A = makeEnemy('brute', { id: 1, x: 4.5, y: 3.0, speed: 0, hp: 1e9, maxHp: 1e9 });
    const B = makeEnemy('brute', { id: 2, x: 4.0, y: 1.5, speed: 0, hp: 1e9, maxHp: 1e9 });
    ctx.state.enemies.push(A, B);
    const tower = makeTower('pistol', 1, towerPos.x, towerPos.y, { id: 100 });
    ctx.state.towers.push(tower);

    const distA = Math.hypot(A.x - BASE_CENTER.x, A.y - BASE_CENTER.y);
    const distB = Math.hypot(B.x - BASE_CENTER.x, B.y - BASE_CENTER.y);
    expect(distA).toBeLessThan(distB);
    expect(Math.hypot(A.x - tower.x, A.y - tower.y)).toBeLessThan(getTowerLevelDef('pistol', 1).range);
    expect(Math.hypot(B.x - tower.x, B.y - tower.y)).toBeLessThan(getTowerLevelDef('pistol', 1).range);

    ctx.run(1);
    expect(tower.targetId).toBe(1);
    expect(tower.angle).toBeCloseTo(Math.atan2(A.y - tower.y, A.x - tower.x), 10);
    const shots = eventsOf(ctx.events, 'shot');
    expect(shots).toHaveLength(1);
    expect(shots[0]).toMatchObject({ towerId: 100, toX: A.x, toY: A.y });
  });

  it('tie-breaks equal base distance by lower enemy id and ignores enemies out of range', () => {
    const ctx = setup();
    const tower = makeTower('pistol', 1, 1.5, 1.5, { id: 100 });
    ctx.state.towers.push(tower);
    // same position → same distance to base; id 5 vs id 3
    const far = makeEnemy('brute', { id: 1, x: 13.5, y: 9.5, speed: 0 }); // out of range (or on base)
    const e5 = makeEnemy('brute', { id: 5, x: 4.5, y: 2.5, speed: 0, hp: 1e9, maxHp: 1e9 });
    const e3 = makeEnemy('brute', { id: 3, x: 4.5, y: 2.5, speed: 0, hp: 1e9, maxHp: 1e9 });
    ctx.state.enemies.push(far, e5, e3);
    ctx.run(1);
    expect(tower.targetId).toBe(3);
  });

  it('grenade tower picks the densest cluster and updates targetId/angle', () => {
    const ctx = setup();
    const tower = makeTower('grenade', 1, 1.5, 1.5, { id: 100 });
    ctx.state.towers.push(tower);
    const clusterPos: Vec2[] = [
      { x: 4.5, y: 4.5 },
      { x: 4.9, y: 4.5 },
      { x: 4.5, y: 4.9 },
    ];
    const enemies = [
      makeEnemy('brute', { id: 10, x: clusterPos[0].x, y: clusterPos[0].y, speed: 0, hp: 1e9, maxHp: 1e9 }),
      makeEnemy('brute', { id: 11, x: clusterPos[1].x, y: clusterPos[1].y, speed: 0, hp: 1e9, maxHp: 1e9 }),
      makeEnemy('brute', { id: 12, x: clusterPos[2].x, y: clusterPos[2].y, speed: 0, hp: 1e9, maxHp: 1e9 }),
      // lone enemy: inside tower range (5.22 < 6), closer to BASE_CENTER than any cluster
      // member, but isolated (count 1) and far (> 1.35) from the cluster.
      makeEnemy('brute', { id: 13, x: 6.5, y: 3.0, speed: 0, hp: 1e9, maxHp: 1e9 }),
    ];
    ctx.state.enemies.push(...enemies);

    // expected cluster member: closest to BASE_CENTER among the 3-dense candidates
    const cluster = enemies.slice(0, 3);
    const expected = cluster.slice().sort((a, b) => {
      const da = Math.hypot(a.x - BASE_CENTER.x, a.y - BASE_CENTER.y);
      const db = Math.hypot(b.x - BASE_CENTER.x, b.y - BASE_CENTER.y);
      return da !== db ? da - db : a.id - b.id;
    })[0];
    // sanity: the lone enemy is closer to base but must not be chosen
    const loneDist = Math.hypot(enemies[3].x - BASE_CENTER.x, enemies[3].y - BASE_CENTER.y);
    expect(loneDist).toBeLessThan(Math.hypot(expected.x - BASE_CENTER.x, expected.y - BASE_CENTER.y));

    ctx.run(1);
    expect(tower.targetId).toBe(expected.id);
    expect(tower.angle).toBeCloseTo(Math.atan2(expected.y - tower.y, expected.x - tower.x), 10);
    const launched = eventsOf(ctx.events, 'grenadeLaunched');
    expect(launched).toHaveLength(1);
    expect(launched[0]).toMatchObject({
      fromX: tower.x,
      fromY: tower.y,
      toX: expected.x,
      toY: expected.y,
      duration: GRENADE_FLIGHT_TIME,
      level: 1,
    });
    expect(eventsOf(ctx.events, 'shot')).toHaveLength(0);
  });

  it('grenade tower breaks cluster-count ties by base distance, then lowest id', () => {
    const ctx = setup();
    const tower = makeTower('grenade', 1, 1.5, 1.5, { id: 100 });
    ctx.state.towers.push(tower);
    // two isolated enemies in range: counts are both 1 → closest to base wins
    const near = makeEnemy('brute', { id: 20, x: 5.5, y: 3.0, speed: 0, hp: 1e9, maxHp: 1e9 });
    const far = makeEnemy('brute', { id: 21, x: 4.0, y: 4.5, speed: 0, hp: 1e9, maxHp: 1e9 });
    ctx.state.enemies.push(far, near);
    expect(Math.hypot(near.x - BASE_CENTER.x, near.y - BASE_CENTER.y)).toBeLessThan(
      Math.hypot(far.x - BASE_CENTER.x, far.y - BASE_CENTER.y),
    );
    ctx.run(1);
    expect(tower.targetId).toBe(20);

    // identical position with different ids → lower id
    const ctx2 = setup();
    const tower2 = makeTower('grenade', 1, 1.5, 1.5, { id: 100 });
    ctx2.state.towers.push(tower2);
    ctx2.state.enemies.push(
      makeEnemy('brute', { id: 31, x: 4.5, y: 3.0, speed: 0, hp: 1e9, maxHp: 1e9 }),
      makeEnemy('brute', { id: 30, x: 4.5, y: 3.0, speed: 0, hp: 1e9, maxHp: 1e9 }),
    );
    ctx2.run(1);
    expect(tower2.targetId).toBe(30);
  });
});

/* ------------------------------------------------------------------ */
/* Grenades, explosions, residual heat, chain                          */
/* ------------------------------------------------------------------ */

describe('grenade projectiles and explosions', () => {
  it('grenade flies for 0.75s, interpolates position, then explodes at the fixed target point', () => {
    const ctx = setup();
    const pc = must(pathCells(ctx.runtime.flowFields.brute)[0]);
    const enemy = makeEnemy('brute', { id: 1, x: pc.x + 0.5, y: pc.y + 0.5, speed: 0, hp: 1000, maxHp: 1000 });
    ctx.state.enemies.push(enemy);
    const tower = makeTower('grenade', 1, enemy.x + 1, enemy.y, { id: 100 });
    ctx.state.towers.push(tower);
    const targetX = enemy.x;
    const targetY = enemy.y;

    ctx.run(1);
    const launched = eventsOf(ctx.events, 'grenadeLaunched');
    expect(launched).toHaveLength(1);
    expect(ctx.state.projectiles).toHaveLength(1);
    const p: Projectile = ctx.state.projectiles[0];
    expect(p).toMatchObject({
      id: launched[0].projectileId,
      kind: 'grenade',
      sourceTowerId: 100,
      towerLevel: 1,
      fromX: tower.x,
      fromY: tower.y,
      toX: targetX,
      toY: targetY,
      // fired during the tower phase (after the projectile phase), so it has not moved yet
      elapsed: 0,
      duration: 0.75,
      x: tower.x,
      y: tower.y,
    });

    // one more step: elapsed = dt and the position interpolates linearly toward the target
    ctx.run(1);
    expect(p.elapsed).toBeCloseTo(DT, 10);
    const t = DT / 0.75;
    expect(p.x).toBeCloseTo(tower.x + (targetX - tower.x) * t, 10);
    expect(p.y).toBeCloseTo(tower.y + (targetY - tower.y) * t, 10);

    // still in flight at ~0.70s (step 43 → elapsed = 42 × dt)
    ctx.run(41);
    expect(ctx.state.projectiles).toHaveLength(1);
    expect(eventsOf(ctx.events, 'explosion')).toHaveLength(0);
    expect(p.elapsed).toBeCloseTo(42 * DT, 10);
    // travelled 0.7 / 0.75 of the way from the tower (6.5) to the fixed target (5.5)
    const tFly = (42 * DT) / 0.75;
    expect(p.x).toBeCloseTo(tower.x + (targetX - tower.x) * tFly, 10);
    expect(p.x).toBeGreaterThan(targetX);
    expect(p.x).toBeLessThan(tower.x);

    // impact after 0.75s total (step 46 → elapsed = 45 × dt = 0.75)
    ctx.run(4);
    expect(ctx.state.projectiles).toHaveLength(0);
    const explosions = eventsOf(ctx.events, 'explosion');
    expect(explosions).toHaveLength(1);
    expect(explosions[0]).toMatchObject({
      type: 'explosion',
      x: targetX,
      y: targetY,
      radius: 1.35,
      kind: 'grenade',
      level: 1,
    });
    const dmg = eventsOf(ctx.events, 'damage').find((e) => e.kind === 'grenade');
    expect(dmg?.damage).toBeCloseTo(42, 10);
    // Lv1 leaves no heat zone
    expect(ctx.state.heatZones).toHaveLength(0);
  });

  it('explosion falloff: 100% at center, 75% at half radius, 50% at edge; enemies outside are untouched', () => {
    const ctx = setup();
    const cx = 5.5;
    const cy = 5.5;
    const r = 1.35;
    const at = (id: number, x: number, y: number) =>
      makeEnemy('brute', { id, x, y, speed: 0, hp: 100000, maxHp: 100000 });
    const center = at(1, cx, cy);
    const half = at(2, cx + r * 0.5, cy);
    // just inside the rim (avoids float ambiguity exactly on the boundary)
    const rimFrac = 0.999999;
    const edge = at(3, cx + r * rimFrac, cy);
    const outside = at(4, cx - r - 0.02, cy);
    ctx.state.enemies.push(center, half, edge, outside);

    explodeAt(ctx.state, cx, cy, 1, ctx.emit, ctx.runtime);
    expect(eventsOf(ctx.events, 'explosion')).toHaveLength(1);
    expect(eventsOf(ctx.events, 'explosion')[0]).toMatchObject({ x: cx, y: cy, radius: r, kind: 'grenade' });
    const dmgByEnemy = new Map(eventsOf(ctx.events, 'damage').map((e) => [e.enemyId, e.damage]));
    expect(dmgByEnemy.get(1)).toBeCloseTo(42, 10);
    expect(dmgByEnemy.get(2)).toBeCloseTo(42 * 0.75, 10);
    // edge: falloff → 50%
    expect(dmgByEnemy.get(3)).toBeCloseTo(42 * (1 - 0.5 * rimFrac), 4);
    expect(dmgByEnemy.get(3)).toBeCloseTo(21, 3);
    expect(dmgByEnemy.has(4)).toBe(false);
    expect(center.hp).toBeCloseTo(100000 - 42, 8);
    expect(half.hp).toBeCloseTo(100000 - 31.5, 8);
    expect(edge.hp).toBeCloseTo(100000 - 42 * (1 - 0.5 * rimFrac), 6);
    expect(outside.hp).toBe(100000);
  });

  it('Lv1 and Lv2 grenades never create heat zones', () => {
    for (const level of [1, 2] as const) {
      const ctx = setup();
      const e = makeEnemy('brute', { id: 1, x: 5.5, y: 5.5, speed: 0, hp: 100000, maxHp: 100000 });
      ctx.state.enemies.push(e);
      explodeAt(ctx.state, 5.5, 5.5, level, ctx.emit, ctx.runtime);
      expect(ctx.state.heatZones).toHaveLength(0);
      expect(ctx.runtime.zoneTickTimers.size).toBe(0);
    }
  });

  it('Lv3 grenade leaves a 2.5s residual zone: 10 ticks of dps×0.25 every 0.25s, sets burning, then expires', () => {
    const ctx = setup();
    const pc = must(pathCells(ctx.runtime.flowFields.brute)[0]);
    const enemy = makeEnemy('brute', {
      id: 1,
      x: pc.x + 0.5,
      y: pc.y + 0.5,
      speed: 0,
      hp: 100000,
      maxHp: 100000,
    });
    ctx.state.enemies.push(enemy);

    explodeAt(ctx.state, enemy.x, enemy.y, 3, ctx.emit, ctx.runtime);
    expect(ctx.state.heatZones).toHaveLength(1);
    const zone = ctx.state.heatZones[0];
    expect(zone).toMatchObject({
      x: enemy.x,
      y: enemy.y,
      radius: 1.2,
      remaining: 2.5,
      totalDuration: 2.5,
      dps: 14,
      sourceLevel: 3,
    });
    expect(ctx.runtime.zoneTickTimers.get(zone.id)).toBeCloseTo(HEAT_ZONE_TICK_INTERVAL, 10);
    ctx.events.length = 0;

    // before 0.25s: inside the active zone (burning) but no residual damage tick yet
    ctx.run(12); // 0.2s
    expect(eventsOf(ctx.events, 'damage').filter((e) => e.kind === 'residual')).toHaveLength(0);
    expect(enemy.burning).toBe(true);

    // first tick at 0.25s (15 steps)
    ctx.run(3);
    let residual = eventsOf(ctx.events, 'damage').filter((e) => e.kind === 'residual');
    expect(residual).toHaveLength(1);
    expect(residual[0].damage).toBeCloseTo(14 * 0.25, 10);
    expect(enemy.burning).toBe(true);

    // finish the zone's lifetime
    ctx.run(140); // total 155 steps > 2.5s
    residual = eventsOf(ctx.events, 'damage').filter((e) => e.kind === 'residual');
    expect(residual).toHaveLength(10);
    for (const d of residual) expect(d.damage).toBeCloseTo(3.5, 10);
    expect(ctx.state.heatZones).toHaveLength(0);
    expect(ctx.runtime.zoneTickTimers.size).toBe(0);
    expect(enemy.burning).toBe(false);
    expect(enemy.hp).toBeCloseTo(100000 - 78 - 35, 6);
  });

  it('Lv4 grenade residual zone: 1.4 radius, 3s, 18 dps → 12 ticks of 4.5 at armory 0 (×1.15 at armory 3)', () => {
    const ctx = setup();
    const pc = must(pathCells(ctx.runtime.flowFields.brute)[0]);
    const enemy = makeEnemy('brute', {
      id: 1,
      x: pc.x + 0.5,
      y: pc.y + 0.5,
      speed: 0,
      hp: 100000,
      maxHp: 100000,
    });
    ctx.state.enemies.push(enemy);

    explodeAt(ctx.state, enemy.x, enemy.y, 4, ctx.emit, ctx.runtime);
    expect(ctx.state.heatZones).toHaveLength(1);
    expect(ctx.state.heatZones[0]).toMatchObject({
      radius: 1.4,
      remaining: 3,
      totalDuration: 3,
      dps: 18,
      sourceLevel: 4,
    });
    ctx.events.length = 0;
    ctx.run(185); // ~3.083s
    const residual = eventsOf(ctx.events, 'damage').filter((e) => e.kind === 'residual');
    expect(residual).toHaveLength(12);
    for (const d of residual) expect(d.damage).toBeCloseTo(4.5, 10);
    expect(ctx.state.heatZones).toHaveLength(0);
    expect(enemy.burning).toBe(false);

    // armory Lv3 scales residual dps by 1.15 (and primary blast too)
    const ctx2 = setup({ base: { hp: 100, maxHp: 100, levels: { fortify: 0, armory: 3, survivors: 0 } } });
    const pc2 = must(pathCells(ctx2.runtime.flowFields.brute)[0]);
    const enemy2 = makeEnemy('brute', {
      id: 1,
      x: pc2.x + 0.5,
      y: pc2.y + 0.5,
      speed: 0,
      hp: 100000,
      maxHp: 100000,
    });
    ctx2.state.enemies.push(enemy2);
    explodeAt(ctx2.state, enemy2.x, enemy2.y, 4, ctx2.emit, ctx2.runtime);
    ctx2.events.length = 0;
    ctx2.run(185);
    const residual2 = eventsOf(ctx2.events, 'damage').filter((e) => e.kind === 'residual');
    expect(residual2).toHaveLength(12);
    for (const d of residual2) expect(d.damage).toBeCloseTo(18 * 1.15 * 0.25, 10);
    expect(eventsOf(ctx2.events, 'damage').every((e) => e.kind === 'residual')).toBe(true);
  });

  it('burning is true only while inside an active zone (leaving clears it)', () => {
    const ctx = setup();
    const pc = must(pathCells(ctx.runtime.flowFields.brute)[0]);
    const enemy = makeEnemy('brute', {
      id: 1,
      x: pc.x + 0.5,
      y: pc.y + 0.5,
      speed: 0,
      hp: 100000,
      maxHp: 100000,
    });
    ctx.state.enemies.push(enemy);
    ctx.state.heatZones.push({
      id: 77,
      x: enemy.x,
      y: enemy.y,
      radius: 1.2,
      remaining: 2,
      totalDuration: 2,
      dps: 14,
      sourceLevel: 3,
    });
    ctx.runtime.zoneTickTimers.set(77, 0.25);
    ctx.run(1);
    expect(enemy.burning).toBe(true);
    // teleport out of the zone
    enemy.x = enemy.x + 5;
    ctx.run(1);
    expect(enemy.burning).toBe(false);
  });

  it('chain explosion (Lv4): one blast per non-boss primary kill at 50% base damage, radius 1.2, no recursion', () => {
    const ctx = setup({ scrap: 0 });
    const cx = 5.5;
    const cy = 5.5;
    // Lv4: baseDamage 105, primary radius 1.8, chain base 52.5, chain radius 1.2
    const A = makeEnemy('walker', {
      id: 1,
      x: cx + 1.7,
      y: cy,
      speed: 0,
      hp: 50,
      maxHp: 50,
    });
    // D is 0.6 from A, outside primary radius → survives with chain damage 52.5 × (1 − 0.5×0.6/1.2) = 39.375
    const D = makeEnemy('brute', {
      id: 2,
      x: cx + 1.7 + 0.6,
      y: cy,
      speed: 0,
      hp: 1000,
      maxHp: 1000,
    });
    // B is 1.0 from A and outside primary radius (dist sqrt(1.7²+1²) ≈ 1.97 > 1.8);
    // chain damage 52.5 × (1 − 0.5/1.2) = 30.625 kills it and severs all limbs.
    const B = makeEnemy('walker', {
      id: 3,
      x: cx + 1.7,
      y: cy + 1.0,
      speed: 0,
      hp: 25,
      maxHp: 25,
    });
    // C is 1.0 from B; if B's chain death triggered another blast C would be hit.
    const C = makeEnemy('brute', {
      id: 4,
      x: cx + 1.7,
      y: cy + 2.0,
      speed: 0,
      hp: 1000,
      maxHp: 1000,
    });
    ctx.state.enemies.push(A, B, C, D);

    explodeAt(ctx.state, cx, cy, 4, ctx.emit, ctx.runtime);

    const explosions = eventsOf(ctx.events, 'explosion');
    expect(explosions).toHaveLength(2);
    expect(explosions[0]).toMatchObject({ x: cx, y: cy, radius: 1.8, kind: 'grenade', level: 4 });
    expect(explosions[1]).toMatchObject({ x: A.x, y: A.y, radius: CHAIN_RADIUS, kind: 'chain', level: 4 });
    expect(CHAIN_RADIUS).toBe(1.2);

    // A died from primary, B died from chain, D survived with falloff, C untouched
    expect(ctx.state.enemies).not.toContain(A);
    expect(ctx.state.enemies).not.toContain(B);
    expect(ctx.state.enemies).toContain(C);
    expect(ctx.state.enemies).toContain(D);
    expect(C.hp).toBe(1000);
    expect(D.hp).toBeCloseTo(1000 - 52.5 * (1 - 0.5 * (0.6 / 1.2)), 8);
    expect(D.hp).toBeCloseTo(960.625, 8);

    const killed = eventsOf(ctx.events, 'enemyKilled');
    expect(killed).toHaveLength(2);
    expect(killed[0]).toMatchObject({ enemyId: 1, kind: 'grenade', reward: 5 });
    expect(killed[1]).toMatchObject({ enemyId: 3, kind: 'chain', reward: 5 });
    expect(killed[1].limbs).toEqual({ leftArm: false, rightArm: false, leftLeg: false, rightLeg: false });
    // chain blast severs limbs with kind 'chain'
    const chainSevered = eventsOf(ctx.events, 'limbSevered').filter((e) => e.kind === 'chain');
    expect(chainSevered).toHaveLength(4);
    expect(chainSevered.every((e) => e.enemyId === 3)).toBe(true);

    const chainDamages = eventsOf(ctx.events, 'damage').filter((e) => e.kind === 'chain');
    expect(chainDamages.map((e) => e.enemyId).sort()).toEqual([2, 3]);
    expect(chainDamages.find((e) => e.enemyId === 2)?.damage).toBeCloseTo(39.375, 10);
    expect(chainDamages.find((e) => e.enemyId === 3)?.damage).toBeCloseTo(30.625, 10);

    expect(ctx.state.scrap).toBe(10);
    expect(ctx.state.stats.kills).toBe(2);
    // residual zone still created once at primary center
    expect(ctx.state.heatZones).toHaveLength(1);
    expect(ctx.state.heatZones[0]).toMatchObject({ x: cx, y: cy, radius: 1.4 });
  });

  it('chain explosions: two non-boss kills by the primary blast produce exactly two chain blasts', () => {
    const ctx = setup();
    // A1 at center (primary 105 kills 10 hp), A2 at 0.6 (primary 105 × (1−0.5×0.6/1.8) = 87.5 kills 10 hp)
    const A1 = makeEnemy('runner', { id: 1, x: 5.5, y: 5.5, speed: 0, hp: 10, maxHp: 10 });
    const A2 = makeEnemy('runner', { id: 2, x: 6.1, y: 5.5, speed: 0, hp: 10, maxHp: 10 });
    // S is inside the primary radius (1.7) but outside both chain radii:
    // from A1 origin (5.5,5.5) it is 1.7 away; from A2 origin (6.1,5.5) it is √(0.6²+1.7²) ≈ 1.80 away.
    const S = makeEnemy('brute', { id: 3, x: 5.5, y: 7.2, speed: 0, hp: 100000, maxHp: 100000 });
    ctx.state.enemies.push(A1, A2, S);
    explodeAt(ctx.state, 5.5, 5.5, 4, ctx.emit, ctx.runtime);
    const explosions = eventsOf(ctx.events, 'explosion');
    expect(explosions).toHaveLength(3);
    expect(explosions.filter((e) => e.kind === 'chain')).toHaveLength(2);
    expect(explosions[1]).toMatchObject({ kind: 'chain', x: 5.5, y: 5.5, radius: 1.2, level: 4 });
    expect(explosions[2]).toMatchObject({ kind: 'chain', x: 6.1, y: 5.5, radius: 1.2, level: 4 });
    // only the primary blast hit S
    const damages = eventsOf(ctx.events, 'damage').filter((e) => e.enemyId === 3);
    expect(damages).toHaveLength(1);
    expect(damages[0]).toMatchObject({ kind: 'grenade' });
    expect(damages[0].damage).toBeCloseTo(105 * (1 - 0.5 * (1.7 / 1.8)), 10);
  });

  it('a boss killed by the primary blast does NOT trigger a chain explosion', () => {
    const ctx = setup();
    const boss = makeEnemy('colossus', { id: 1, x: 5.5, y: 5.5, speed: 0, hp: 80, maxHp: 1300 });
    const near = makeEnemy('walker', { id: 2, x: 6.0, y: 5.5, speed: 0, hp: 1000, maxHp: 1000 });
    ctx.state.enemies.push(boss, near);
    explodeAt(ctx.state, 5.5, 5.5, 4, ctx.emit, ctx.runtime);
    const explosions = eventsOf(ctx.events, 'explosion');
    expect(explosions).toHaveLength(1);
    expect(explosions[0].kind).toBe('grenade');
    const killed = eventsOf(ctx.events, 'enemyKilled');
    expect(killed).toHaveLength(1);
    expect(killed[0]).toMatchObject({ enemyId: 1, enemyType: 'colossus', kind: 'grenade', reward: 120 });
    // near enemy only took the primary hit
    const nearDamages = eventsOf(ctx.events, 'damage').filter((e) => e.enemyId === 2);
    expect(nearDamages).toHaveLength(1);
    expect(nearDamages[0].kind).toBe('grenade');
  });
});

/* ------------------------------------------------------------------ */
/* Defenders                                                           */
/* ------------------------------------------------------------------ */

describe('defenders', () => {
  it('createCombatRuntime resets defender cooldowns to five zeros', () => {
    const runtime = createCombatRuntime(makeState());
    expect(runtime.defenderCooldowns).toEqual([0, 0, 0, 0, 0]);
    runtime.defenderCooldowns[2] = 5;
    const fresh = createCombatRuntime(makeState());
    expect(fresh.defenderCooldowns).toEqual([0, 0, 0, 0, 0]);
  });

  it('active defender count = 2 + survivors level (capped at 5); all fire immediately at wave start', () => {
    for (const [survivors, expected] of [
      [0, 2],
      [1, 3],
      [2, 4],
      [3, 5],
    ] as const) {
      expect(getDefenderCount({ fortify: 0, armory: 0, survivors })).toBe(expected);
      const cell = findCellNearBase(1.5, 3.15);
      const ctx = setupWithEnemies(
        [makeEnemy('brute', { id: 1, x: cell.x + 0.5, y: cell.y + 0.5, speed: 0, hp: 100000, maxHp: 100000 })],
        { base: { hp: 100, maxHp: 100, levels: { fortify: 0, armory: 0, survivors } } },
      );
      ctx.run(1);
      const shots = eventsOf(ctx.events, 'defenderShot');
      expect(shots).toHaveLength(expected);
      expect(shots.map((s) => s.slot).sort()).toEqual(
        Array.from({ length: expected }, (_, i) => i),
      );
      for (const s of shots) {
        expect(s.fromX).toBeCloseTo(DEFENDER_ANCHORS[s.slot].x, 10);
        expect(s.fromY).toBeCloseTo(DEFENDER_ANCHORS[s.slot].y, 10);
      }
    }
  });

  it('fires every DEFENDER_BASE_INTERVAL (0.6s) and stays ready when no target exists', () => {
    const cell = findCellNearBase(1.5, 3.15);
    const ctx = setupWithEnemies([
      makeEnemy('brute', { id: 1, x: cell.x + 0.5, y: cell.y + 0.5, speed: 0, hp: 100000, maxHp: 100000 }),
    ]);
    const shotSteps: number[] = [];
    for (let step = 1; step <= 80; step += 1) {
      ctx.events.length = 0;
      ctx.run(1);
      if (eventsOf(ctx.events, 'defenderShot').length > 0) shotSteps.push(step);
    }
    // two defenders fire when the 0.6s cooldown elapses (36 steps): due times 0, 0.6, 1.2
    expect(shotSteps).toEqual([1, 36, 72]);
    for (const cd of ctx.runtime.defenderCooldowns) expect(cd).toBeGreaterThanOrEqual(0);

    // no target in range → cooldown drops to 0 and nothing fires
    const far = farPointFromBase();
    const ctx2 = setupWithEnemies([
      makeEnemy('brute', { id: 1, x: far.x, y: far.y, speed: 0, hp: 100000, maxHp: 100000 }),
    ]);
    ctx2.run(3);
    expect(eventsOf(ctx2.events, 'defenderShot')).toHaveLength(0);
    expect(ctx2.runtime.defenderCooldowns.slice(0, 2)).toEqual([0, 0]);
  });

  it('targets enemies within DEFENDER_RANGE of BASE_CENTER (not anchor range)', () => {
    const inside = findCellNearBase(2.6, 3.18);
    const insideDist = Math.hypot(inside.x + 0.5 - BASE_CENTER.x, inside.y + 0.5 - BASE_CENTER.y);
    expect(insideDist).toBeLessThanOrEqual(DEFENDER_RANGE);

    const ctx = setupWithEnemies([
      makeEnemy('brute', { id: 1, x: inside.x + 0.5, y: inside.y + 0.5, speed: 0, hp: 100000, maxHp: 100000 }),
    ]);
    ctx.run(1);
    expect(eventsOf(ctx.events, 'defenderShot')).toHaveLength(2);

    // just outside the range → no shots
    const far = farPointFromBase();
    expect(Math.hypot(far.x - BASE_CENTER.x, far.y - BASE_CENTER.y)).toBeGreaterThan(DEFENDER_RANGE);
    const ctxFar = setupWithEnemies([
      makeEnemy('brute', { id: 1, x: far.x, y: far.y, speed: 0, hp: 100000, maxHp: 100000 }),
    ]);
    ctxFar.run(1);
    expect(eventsOf(ctxFar.events, 'defenderShot')).toHaveLength(0);
  });

  it('damage scales with survivors (9 / 9 / 10.35 / 11.7); overdrive accelerates defender fire rate ×1.4', () => {
    for (const [survivors, expectedDmg] of [
      [0, DEFENDER_BASE_DAMAGE],
      [1, DEFENDER_BASE_DAMAGE],
      [2, DEFENDER_BASE_DAMAGE * 1.15],
      [3, DEFENDER_BASE_DAMAGE * 1.3],
    ] as const) {
      const cell = findCellNearBase(1.5, 3.15);
      const ctx = setupWithEnemies(
        [makeEnemy('brute', { id: 1, x: cell.x + 0.5, y: cell.y + 0.5, speed: 0, hp: 100000, maxHp: 100000 })],
        { base: { hp: 100, maxHp: 100, levels: { fortify: 0, armory: 0, survivors } } },
      );
      ctx.run(1);
      const dmg = eventsOf(ctx.events, 'damage').filter((e) => e.kind === 'defender');
      expect(dmg).toHaveLength(2 + survivors);
      for (const d of dmg) expect(d.damage).toBeCloseTo(expectedDmg, 10);
    }

    // overdrive: same 9 damage per shot, cooldown accelerated ×1.4 → 3 shots per defender in 1s (vs 2).
    const cell = findCellNearBase(1.5, 3.15);
    const odCtx = setupWithEnemies(
      [makeEnemy('brute', { id: 1, x: cell.x + 0.5, y: cell.y + 0.5, speed: 0, hp: 100000, maxHp: 100000 })],
      { abilities: { cooldown: { flare: 0, overdrive: 0 }, overdriveTimer: 5 } },
    );
    odCtx.run(60);
    const odDmg = eventsOf(odCtx.events, 'damage').filter((e) => e.kind === 'defender');
    expect(odDmg).toHaveLength(2 * 3);
    for (const d of odDmg) expect(d.damage).toBeCloseTo(DEFENDER_BASE_DAMAGE, 10);
    expect(odCtx.state.abilities.overdriveTimer).toBeCloseTo(4, 10);

    const normalCtx = setupWithEnemies(
      [makeEnemy('brute', { id: 1, x: cell.x + 0.5, y: cell.y + 0.5, speed: 0, hp: 100000, maxHp: 100000 })],
    );
    normalCtx.run(60);
    const normalDmg = eventsOf(normalCtx.events, 'damage').filter((e) => e.kind === 'defender');
    expect(normalDmg).toHaveLength(2 * 2);
    for (const d of normalDmg) expect(d.damage).toBeCloseTo(DEFENDER_BASE_DAMAGE, 10);
  });

  it('each defender slot picks the in-range enemy nearest to its own anchor', () => {
    const unit = (from: Vec2, to: Vec2): Vec2 => {
      const dx = to.x - from.x;
      const dy = to.y - from.y;
      const len = Math.hypot(dx, dy);
      return { x: dx / len, y: dy / len };
    };
    const anchor0 = DEFENDER_ANCHORS[0];
    const anchor1 = DEFENDER_ANCHORS[1];
    const u0 = unit(BASE_CENTER, anchor0);
    const u1 = unit(BASE_CENTER, anchor1);
    const pos1 = { x: anchor0.x + u0.x * 0.3, y: anchor0.y + u0.y * 0.3 };
    const pos2 = { x: anchor1.x + u1.x * 0.3, y: anchor1.y + u1.y * 0.3 };
    const E1 = makeEnemy('brute', { id: 1, x: pos1.x, y: pos1.y, speed: 0, hp: 100000, maxHp: 100000 });
    const E2 = makeEnemy('brute', { id: 2, x: pos2.x, y: pos2.y, speed: 0, hp: 100000, maxHp: 100000 });
    // both must be inside the base-centred firing range
    expect(Math.hypot(E1.x - BASE_CENTER.x, E1.y - BASE_CENTER.y)).toBeLessThan(DEFENDER_RANGE);
    expect(Math.hypot(E2.x - BASE_CENTER.x, E2.y - BASE_CENTER.y)).toBeLessThan(DEFENDER_RANGE);

    const ctx = setupWithEnemies([E1, E2]);
    ctx.run(1);
    const shots = eventsOf(ctx.events, 'defenderShot');
    expect(shots).toHaveLength(2);
    for (const slot of [0, 1]) {
      const anchor = DEFENDER_ANCHORS[slot];
      const d1 = Math.hypot(E1.x - anchor.x, E1.y - anchor.y);
      const d2 = Math.hypot(E2.x - anchor.x, E2.y - anchor.y);
      const expected = d1 <= d2 ? E1 : E2;
      const shot = must(shots.find((s) => s.slot === slot));
      expect(shot.toX).toBeCloseTo(expected.x, 10);
      expect(shot.toY).toBeCloseTo(expected.y, 10);
    }
  });
});

/* ------------------------------------------------------------------ */
/* Screamer                                                            */
/* ------------------------------------------------------------------ */

describe('screamer', () => {
  it('screams on its timer: emits scream, hastes enemies within radius 2.6 (including itself)', () => {
    const ctx = setup();
    const pc = must(pathCells(ctx.runtime.flowFields.screamer)[0]);
    const screamer = makeEnemy('screamer', { id: 1, x: pc.x + 0.5, y: pc.y + 0.5, speed: 0 });
    const near = makeEnemy('walker', { id: 2, x: screamer.x + 2.0, y: screamer.y, speed: 0 });
    const edge = makeEnemy('walker', { id: 3, x: screamer.x, y: screamer.y + 2.55, speed: 0 });
    const far = makeEnemy('walker', { id: 4, x: screamer.x + 2.7, y: screamer.y, speed: 0 });
    ctx.state.enemies.push(screamer, near, edge, far);
    ctx.runtime.screamerTimers.set(1, 0.02);

    ctx.run(1); // 0.0167 < 0.02 → no scream yet
    expect(eventsOf(ctx.events, 'scream')).toHaveLength(0);
    expect(near.hasteTimer).toBe(0);

    ctx.run(1); // timer hits 0 → scream
    const screams = eventsOf(ctx.events, 'scream');
    expect(screams).toHaveLength(1);
    expect(screams[0]).toMatchObject({
      enemyId: 1,
      x: screamer.x,
      y: screamer.y,
      radius: 2.6,
    });
    expect(ctx.runtime.screamerTimers.get(1)).toBeCloseTo(6, 10);

    for (const buffed of [screamer, near, edge]) {
      expect(buffed.hasteFactor).toBeCloseTo(0.3, 10);
      expect(buffed.hasteTimer).toBeGreaterThan(2.4);
      expect(buffed.hasteTimer).toBeLessThanOrEqual(2.5);
      expect(getLimbSpeedFactor(buffed)).toBeCloseTo(1.3, 10);
    }
    expect(far.hasteTimer).toBe(0);
    expect(far.hasteFactor).toBe(0);
    expect(getLimbSpeedFactor(far)).toBeCloseTo(1, 10);
  });

  it('scream period is 6s', () => {
    const ctx = setup();
    const pc = must(pathCells(ctx.runtime.flowFields.screamer)[0]);
    const screamer = makeEnemy('screamer', { id: 1, x: pc.x + 0.5, y: pc.y + 0.5, speed: 0 });
    ctx.state.enemies.push(screamer);
    ctx.runtime.screamerTimers.set(1, 0.01);
    ctx.run(1);
    expect(eventsOf(ctx.events, 'scream')).toHaveLength(1);

    // 5.9s later: still no second scream
    ctx.run(354); // 5.9s
    expect(eventsOf(ctx.events, 'scream')).toHaveLength(1);
    // cross 6s → second scream
    ctx.run(10);
    expect(eventsOf(ctx.events, 'scream')).toHaveLength(2);
    // and a third one 6s after the second
    ctx.run(350);
    expect(eventsOf(ctx.events, 'scream')).toHaveLength(2);
    ctx.run(15);
    expect(eventsOf(ctx.events, 'scream')).toHaveLength(3);
  });

  it('a stunned screamer does not scream and its scream timer does not tick', () => {
    const ctx = setup();
    const pc = must(pathCells(ctx.runtime.flowFields.screamer)[0]);
    const screamer = makeEnemy('screamer', {
      id: 1,
      x: pc.x + 0.5,
      y: pc.y + 0.5,
      speed: 0,
      stunTimer: 1,
    });
    ctx.state.enemies.push(screamer);
    ctx.runtime.screamerTimers.set(1, 0.01);
    ctx.run(10);
    expect(eventsOf(ctx.events, 'scream')).toHaveLength(0);
    expect(screamer.moveState).toBe('stunned');
    expect(ctx.runtime.screamerTimers.get(1)).toBeCloseTo(0.01, 10);
    expect(screamer.hasteTimer).toBe(0);

    // once the stun runs out, the pending scream fires
    ctx.run(55); // total 65 steps > 60 (1s stun)
    expect(eventsOf(ctx.events, 'scream')).toHaveLength(1);
    expect(screamer.hasteFactor).toBeCloseTo(0.3, 10);
  });
});

/* ------------------------------------------------------------------ */
/* Stun / status timers                                                */
/* ------------------------------------------------------------------ */

describe('stun and status timers', () => {
  it('stun stops movement; all other timers still tick; no events are emitted', () => {
    const ctx = setup();
    const pc = must(pathCells(ctx.runtime.flowFields.walker)[0]);
    const start = cellCenter(pc.x, pc.y);
    const enemy = makeEnemy('walker', {
      id: 1,
      x: start.x,
      y: start.y,
      stunTimer: 1,
      hitFlash: 1,
      slowTimer: 0.5,
      slowFactor: 0.2,
      hasteTimer: 0.5,
      hasteFactor: 0.3,
      attackTimer: 0.5,
    });
    ctx.state.enemies.push(enemy);

    ctx.run(1);
    expect(enemy.moveState).toBe('stunned');
    expect(enemy.x).toBe(start.x);
    expect(enemy.y).toBe(start.y);
    expect(enemy.stunTimer).toBeCloseTo(1 - DT, 10);
    expect(enemy.hitFlash).toBeCloseTo(1 - DT, 10);
    expect(enemy.slowTimer).toBeCloseTo(0.5 - DT, 10);
    expect(enemy.slowFactor).toBeCloseTo(0.2, 10);
    expect(enemy.hasteTimer).toBeCloseTo(0.5 - DT, 10);
    expect(enemy.hasteFactor).toBeCloseTo(0.3, 10);
    expect(enemy.attackTimer).toBeCloseTo(0.5, 10);
    expect(ctx.events).toHaveLength(0);

    // still stunned at step 59, moving again on step 60 (stunTimer 1 − 60×dt → 0)
    ctx.run(58);
    expect(enemy.moveState).toBe('stunned');
    expect(enemy.x).toBe(start.x);
    expect(enemy.stunTimer).toBeGreaterThan(0);
    ctx.run(1);
    expect(enemy.stunTimer).toBe(0);
    expect(enemy.moveState).not.toBe('stunned');
    expect(Math.hypot(enemy.x - start.x, enemy.y - start.y)).toBeGreaterThan(0);
    // slow expired (0.5s) a while ago, haste expired (0.5s) → factors reset
    expect(enemy.slowFactor).toBe(0);
    expect(enemy.hasteFactor).toBe(0);
  });

  it('a stunned enemy does not attack a barricade and its attackTimer does not tick', () => {
    const { ctx, setup: bsetup } = buildBarricadeCtx(110);
    const enemy = makeEnemy('walker', { id: 1, stunTimer: 1, attackTimer: 0.25, moveState: 'attacking' });
    placeAdjacentToBarricade(bsetup, enemy);
    ctx.state.enemies.push(enemy);
    ctx.run(10);
    expect(ctx.events).toHaveLength(0);
    expect(enemy.moveState).toBe('stunned');
    expect(enemy.attackTimer).toBeCloseTo(0.25, 10);
    expect(bsetup.barricadePos).toBeDefined();
    expect(ctx.state.barricades[0].hp).toBe(110);
    expect(ctx.state.stats.barricadesLost).toBe(0);
  });

  it('burning still updates while stunned', () => {
    const ctx = setup();
    const pc = must(pathCells(ctx.runtime.flowFields.walker)[0]);
    const enemy = makeEnemy('walker', {
      id: 1,
      x: pc.x + 0.5,
      y: pc.y + 0.5,
      speed: 0,
      stunTimer: 10,
      hp: 1000,
      maxHp: 1000,
    });
    ctx.state.enemies.push(enemy);
    ctx.state.heatZones.push({
      id: 5,
      x: enemy.x,
      y: enemy.y,
      radius: 1.2,
      remaining: 1,
      totalDuration: 1,
      dps: 14,
      sourceLevel: 3,
    });
    ctx.runtime.zoneTickTimers.set(5, 0.25);
    ctx.run(16); // > 0.25s: one residual tick applied while stunned
    expect(enemy.burning).toBe(true);
    expect(enemy.moveState).toBe('stunned');
    expect(enemy.x).toBe(pc.x + 0.5);
    const residual = eventsOf(ctx.events, 'damage').filter((e) => e.kind === 'residual');
    expect(residual).toHaveLength(1);
    expect(residual[0].damage).toBeCloseTo(3.5, 10);
  });
});

/* ------------------------------------------------------------------ */
/* Movement & breaching                                                */
/* ------------------------------------------------------------------ */

describe('movement and breaching', () => {
  it('enemy on a breach cell breaches: core damage, events, counters, removal, map cleanup', () => {
    const cell = must(BREACH_CELLS[0]);
    const ctx = setup({ waveRuntime: makeWaveRuntime([]) });
    const enemy = makeEnemy('walker', { id: 7, x: cell.x + 0.5, y: cell.y + 0.5 });
    ctx.state.enemies.push(enemy);
    ctx.runtime.rewardMultipliers.set(7, 1.5);
    ctx.runtime.screamerTimers.set(7, 4);

    ctx.run(1);
    expect(ctx.state.base.hp).toBe(100 - ENEMIES.walker.breachDamage);
    expect(ctx.state.stats.enemiesBreached).toBe(1);
    expect(ctx.state.waveRuntime?.breached).toBe(1);
    expect(ctx.state.waveRuntime?.killed).toBe(0);
    expect(ctx.state.enemies).toHaveLength(0);
    expect(ctx.runtime.rewardMultipliers.has(7)).toBe(false);
    expect(ctx.runtime.screamerTimers.has(7)).toBe(false);
    const breached = eventsOf(ctx.events, 'enemyBreached');
    expect(breached).toHaveLength(1);
    expect(breached[0]).toMatchObject({
      enemyId: 7,
      enemyType: 'walker',
      damage: 4,
      coreHp: 96,
    });
    // no kill reward for breaching
    expect(ctx.state.scrap).toBe(0);
    expect(ctx.state.stats.kills).toBe(0);
  });

  it('breach damage is independent of limbs and clamps core hp at 0', () => {
    const cell = must(BREACH_CELLS[0]);
    const ctx = setup();
    ctx.state.base.hp = 2;
    ctx.state.enemies.push(
      makeEnemy('walker', {
        id: 1,
        x: cell.x + 0.5,
        y: cell.y + 0.5,
        limbs: { leftArm: false, rightArm: false, leftLeg: false, rightLeg: false },
      }),
    );
    ctx.run(1);
    expect(ctx.state.base.hp).toBe(0);
    const ev = eventsOf(ctx.events, 'enemyBreached')[0];
    expect(ev).toMatchObject({ damage: 4, coreHp: 0 });
  });

  it('an enemy approaching a breach cell center breaches once it gets close enough', () => {
    const cell = must(BREACH_CELLS[0]);
    const ctx = setup();
    const enemy = makeEnemy('runner', { id: 1, x: cell.x + 0.5 + 0.3, y: cell.y + 0.5 });
    ctx.state.enemies.push(enemy);
    let breachedAtStep = -1;
    for (let step = 1; step <= 40; step += 1) {
      ctx.run(1);
      if (ctx.state.enemies.length === 0) {
        breachedAtStep = step;
        break;
      }
    }
    expect(breachedAtStep).toBeGreaterThan(0);
    expect(breachedAtStep).toBeLessThanOrEqual(10);
    expect(ctx.state.base.hp).toBe(100 - ENEMIES.runner.breachDamage);
    expect(eventsOf(ctx.events, 'enemyBreached')).toHaveLength(1);
  });

  it('crawlers (0 legs) still move toward the base at CRAWL_SPEED_FACTOR; armless multiplies ×0.8', () => {
    const ctx = setup();
    const pc = must(pathCells(ctx.runtime.flowFields.walker)[0]);
    const next = must(nextCell(ctx.runtime.flowFields.walker, pc.x, pc.y));
    const start = cellCenter(pc.x, pc.y);
    const nextPos = cellCenter(next.x, next.y);

    const crawler = makeEnemy('walker', {
      id: 1,
      x: start.x,
      y: start.y,
      limbs: { leftArm: true, rightArm: true, leftLeg: false, rightLeg: false },
    });
    ctx.state.enemies.push(crawler);
    ctx.run(10);
    const moved = Math.hypot(crawler.x - start.x, crawler.y - start.y);
    expect(moved).toBeCloseTo(ENEMIES.walker.speed * 0.35 * 10 * DT, 8);
    // moved toward the next cell center
    const dirX = nextPos.x - start.x;
    const dirY = nextPos.y - start.y;
    expect((crawler.x - start.x) * dirX + (crawler.y - start.y) * dirY).toBeGreaterThan(0);

    // torso only: 0 legs, 0 arms → 0.35 × 0.8
    const ctx2 = setup();
    const pc2 = must(pathCells(ctx2.runtime.flowFields.walker)[0]);
    const start2 = cellCenter(pc2.x, pc2.y);
    const torso = makeEnemy('walker', {
      id: 1,
      x: start2.x,
      y: start2.y,
      limbs: { leftArm: false, rightArm: false, leftLeg: false, rightLeg: false },
    });
    ctx2.state.enemies.push(torso);
    ctx2.run(10);
    const moved2 = Math.hypot(torso.x - start2.x, torso.y - start2.y);
    expect(moved2).toBeCloseTo(ENEMIES.walker.speed * 0.35 * 0.8 * 10 * DT, 8);
  });

  it('one-legged and enraged enemies move faster than crawlers', () => {
    const pc = must(pathCells(setup().runtime.flowFields.walker)[0]);
    const runDist = (patch: Partial<Enemy>): number => {
      const ctx = setup();
      const start = cellCenter(pc.x, pc.y);
      const enemy = makeEnemy('walker', { id: 1, x: start.x, y: start.y, ...patch });
      ctx.state.enemies.push(enemy);
      ctx.run(5);
      return Math.hypot(enemy.x - start.x, enemy.y - start.y);
    };
    const base = ENEMIES.walker.speed * 5 * DT;
    expect(runDist({})).toBeCloseTo(base, 8);
    expect(runDist({ limbs: { ...ALL_LIMBS, leftLeg: false } })).toBeCloseTo(base * 0.65, 8);
    // enraged: hp <= 30% with a leg
    expect(runDist({ hp: 10, maxHp: 46 })).toBeCloseTo(base * 1.25, 8);
    // hp ≤ 30% but no legs → not enraged, crawls
    expect(
      runDist({ hp: 10, maxHp: 46, limbs: { leftArm: true, rightArm: true, leftLeg: false, rightLeg: false } }),
    ).toBeCloseTo(base * 0.35, 8);
  });

  it('outside the grid enemies walk toward the nearest entrance and then follow the flow to breach', () => {
    const entrance = must(MAP_ENTRANCES[0]);
    expect(isInsideGrid(Math.floor(entrance.spawn.x), Math.floor(entrance.spawn.y))).toBe(false);
    const ctx = setup({ waveRuntime: makeWaveRuntime([]), rngState: 4242 });
    // plenty of hp so base defenders cannot kill it before it reaches the breach
    const enemy = makeEnemy('walker', {
      id: 1,
      x: entrance.spawn.x,
      y: entrance.spawn.y,
      hp: 1e6,
      maxHp: 1e6,
    });
    ctx.state.enemies.push(enemy);
    const d0 = Math.hypot(entrance.entryCenter.x - enemy.x, entrance.entryCenter.y - enemy.y);

    ctx.run(1);
    const d1 = Math.hypot(entrance.entryCenter.x - enemy.x, entrance.entryCenter.y - enemy.y);
    expect(d0 - d1).toBeCloseTo(ENEMIES.walker.speed * DT, 8);
    expect(ctx.state.rngState).toBe(4242);

    // continue until breach; must happen in reasonable time and never stall
    let steps = 1;
    while (ctx.state.enemies.length > 0 && steps < 8000) {
      ctx.run(1);
      steps += 1;
    }
    expect(ctx.state.enemies).toHaveLength(0);
    expect(steps).toBeLessThan(8000);
    expect(eventsOf(ctx.events, 'enemyBreached')).toHaveLength(1);
    expect(eventsOf(ctx.events, 'enemyBreached')[0]).toMatchObject({
      enemyId: 1,
      enemyType: 'walker',
      damage: ENEMIES.walker.breachDamage,
    });
    expect(ctx.state.base.hp).toBe(100 - ENEMIES.walker.breachDamage);
    expect(ctx.state.waveRuntime?.breached).toBe(1);
    expect(ctx.state.rngState).toBe(4242);
  });

  it('a flow-less enemy falls back to the nearest breach cell instead of stalling', () => {
    const cell = must(BREACH_CELLS[0]);
    const ctx = setup();
    // force a broken/empty flow field for walker (all next = -1) → nextCell returns null
    const flow = ctx.runtime.flowFields.walker;
    flow.next.fill(-1);
    const pc = must(pathCells(createCombatRuntime(makeState()).flowFields.walker)[0]);
    // huge hp so base defenders cannot kill it on the way in
    const enemy = makeEnemy('runner', { id: 1, x: pc.x + 0.5, y: pc.y + 0.5, hp: 1e6, maxHp: 1e6 });
    ctx.state.enemies.push(enemy);

    let steps = 0;
    while (ctx.state.enemies.length > 0 && steps < 8000) {
      ctx.run(1);
      steps += 1;
    }
    expect(ctx.state.enemies).toHaveLength(0);
    expect(steps).toBeLessThan(8000);
    const ev = eventsOf(ctx.events, 'enemyBreached');
    expect(ev).toHaveLength(1);
    // breached at the breach cell center nearest to the start cell
    let nearest = cell;
    let bestD = Infinity;
    for (const b of BREACH_CELLS) {
      const d = Math.hypot(b.x + 0.5 - (pc.x + 0.5), b.y + 0.5 - (pc.y + 0.5));
      if (d < bestD) {
        bestD = d;
        nearest = b;
      }
    }
    // breached within 0.1 tiles of the nearest breach cell center
    expect(Math.abs(ev[0].x - (nearest.x + 0.5))).toBeLessThanOrEqual(0.1 + 1e-9);
    expect(Math.abs(ev[0].y - (nearest.y + 0.5))).toBeLessThanOrEqual(0.1 + 1e-9);
    expect(ctx.state.base.hp).toBe(100 - ENEMIES.runner.breachDamage);
  });
});

/* ------------------------------------------------------------------ */
/* Barricade combat                                                    */
/* ------------------------------------------------------------------ */

describe('barricade attacks', () => {
  it('enemy walks to the next-cell barricade, stops at 0.5 + radius, and hits every attackInterval', () => {
    const { ctx, setup: bsetup, barricade } = buildBarricadeCtx(110);
    const start = bsetup.approachPos;
    const enemy = makeEnemy('walker', { id: 1, x: start.x, y: start.y });
    ctx.state.enemies.push(enemy);
    const stopDist = 0.5 + enemy.radius;
    const hitSteps: number[] = [];
    let firstHit: EventOf<'barricadeHit'> | undefined;
    let minDist = Infinity;
    let sawBroken = false;

    for (let step = 1; step <= 190; step += 1) {
      ctx.events.length = 0;
      ctx.run(1);
      const d = Math.hypot(enemy.x - bsetup.barricadePos.x, enemy.y - bsetup.barricadePos.y);
      minDist = Math.min(minDist, d);
      const hits = eventsOf(ctx.events, 'barricadeHit');
      if (hits.length > 0) {
        hitSteps.push(step);
        if (!firstHit) firstHit = hits[0];
      }
      if (eventsOf(ctx.events, 'barricadeBroken').length > 0) sawBroken = true;
      // the enemy stays inside the approach cell and never enters the barricade cell
      expect(Math.floor(enemy.x)).toBe(bsetup.approachCell.x);
      expect(Math.floor(enemy.y)).toBe(bsetup.approachCell.y);
    }

    expect(sawBroken).toBe(false);
    expect(hitSteps).toHaveLength(3);
    expect(hitSteps[1] - hitSteps[0]).toBe(60);
    expect(hitSteps[2] - hitSteps[1]).toBe(60);
    // first hit lands on the arrival tick
    expect(hitSteps[0]).toBeLessThanOrEqual(40);
    expect(minDist).toBeGreaterThanOrEqual(stopDist - 1e-9);
    const finalD = Math.hypot(enemy.x - bsetup.barricadePos.x, enemy.y - bsetup.barricadePos.y);
    expect(finalD).toBeGreaterThanOrEqual(stopDist - 1e-9);
    expect(finalD).toBeLessThanOrEqual(stopDist + 0.02 + 1e-9);

    // walker: 14 dmg per hit × 3
    expect(barricade.hp).toBeCloseTo(110 - 42, 8);
    expect(enemy.moveState).toBe('attacking');
    expect(enemy.attackBarricadeId).toBe(barricade.id);
    expect(firstHit).toMatchObject({
      type: 'barricadeHit',
      id: 50,
      tier: 1,
      x: bsetup.barricadePos.x,
      y: bsetup.barricadePos.y,
    });
  });

  it('barricade damage scales with remaining arms (2 / 1 / 0 → 1 / 0.6 / 0.25); legs do not matter', () => {
    const cases: Array<{ limbs: LimbSet; factor: number }> = [
      { limbs: { ...ALL_LIMBS }, factor: 1 },
      { limbs: { ...ALL_LIMBS, leftArm: false }, factor: 0.6 },
      { limbs: { ...ALL_LIMBS, rightArm: false }, factor: 0.6 },
      { limbs: { ...ALL_LIMBS, leftArm: false, rightArm: false }, factor: 0.25 },
      {
        limbs: { leftArm: true, rightArm: true, leftLeg: false, rightLeg: false },
        factor: 1,
      },
      {
        limbs: { leftArm: false, rightArm: false, leftLeg: false, rightLeg: false },
        factor: 0.25,
      },
    ];
    for (const c of cases) {
      // Tier-1 hp (110) keeps the walker flow entering the barricade cell; higher hp makes
      // the flow prefer a detour instead.
      const { ctx, setup: bsetup, barricade } = buildBarricadeCtx(110);
      const enemy = makeEnemy('walker', { id: 1, limbs: c.limbs });
      placeAdjacentToBarricade(bsetup, enemy);
      ctx.state.enemies.push(enemy);
      ctx.run(1);
      expect(eventsOf(ctx.events, 'barricadeHit')).toHaveLength(1);
      expect(barricade.hp).toBeCloseTo(110 - 14 * c.factor, 8);
      expect(enemy.moveState).toBe('attacking');
      expect(enemy.attackBarricadeId).toBe(50);
    }
  });

  it('barricade destruction emits barricadeBroken, increments barricadesLost, clears attackers, rebuilds flow to detour', () => {
    const { ctx, setup: bsetup, barricade } = buildBarricadeCtx(10);
    const attacker = makeEnemy('walker', { id: 1 });
    placeAdjacentToBarricade(bsetup, attacker);
    const otherAttacker = makeEnemy('walker', { id: 2, x: bsetup.barricadePos.x, y: bsetup.barricadePos.y });
    // a second enemy already in melee range on the same barricade (stunned so it cannot act itself)
    otherAttacker.x = attacker.x;
    otherAttacker.y = attacker.y;
    otherAttacker.stunTimer = 1;
    otherAttacker.moveState = 'attacking';
    otherAttacker.attackBarricadeId = 50;
    otherAttacker.attackTimer = 0.5;
    ctx.state.enemies.push(attacker, otherAttacker);

    const oldFlow = ctx.runtime.flowFields.walker;
    const oldNext = nextCell(oldFlow, bsetup.approachCell.x, bsetup.approachCell.y);
    expect(oldNext).toEqual(bsetup.barricadeCell);

    ctx.run(1);
    const types = ctx.events.map((e) => e.type);
    expect(types).toEqual(['barricadeHit', 'barricadeBroken']);
    const broken = eventsOf(ctx.events, 'barricadeBroken')[0];
    expect(broken).toMatchObject({
      id: 50,
      tier: 1,
      x: bsetup.barricadePos.x,
      y: bsetup.barricadePos.y,
    });
    expect(ctx.state.barricades).toHaveLength(0);
    expect(barricade.hp).toBeLessThanOrEqual(0);
    expect(ctx.state.stats.barricadesLost).toBe(1);

    // flow was rebuilt on destruction: new flow object matching a fresh computation with no barricade
    const freshFlow = computeFlowField(ctx.state.barricades, 0, getEnemyFlowProfile('walker'));
    expect(ctx.runtime.flowFields.walker).not.toBe(oldFlow);
    const expectedNext = nextCell(freshFlow, bsetup.approachCell.x, bsetup.approachCell.y);
    const actualNext = nextCell(ctx.runtime.flowFields.walker, bsetup.approachCell.x, bsetup.approachCell.y);
    expect(actualNext).toEqual(expectedNext);
    expect(Array.from(ctx.runtime.flowFields.walker.next)).toEqual(Array.from(freshFlow.next));

    // attack state cleared for every enemy that pointed at the broken barricade
    expect(attacker.attackBarricadeId).toBeNull();
    expect(attacker.moveState).toBe('moving');
    expect(attacker.attackTimer).toBe(0);
    expect(otherAttacker.attackBarricadeId).toBeNull();
    expect(otherAttacker.attackTimer).toBe(0);
    expect(otherAttacker.moveState).toBe('stunned');

    // attacker resumes moving next step along the new route
    const posBefore = { x: attacker.x, y: attacker.y };
    ctx.events.length = 0;
    ctx.run(1);
    expect(attacker.attackBarricadeId).toBeNull();
    expect(attacker.moveState).toBe('moving');
    const moved = Math.hypot(attacker.x - posBefore.x, attacker.y - posBefore.y);
    expect(moved).toBeCloseTo(ENEMIES.walker.speed * DT, 8);
    expect(eventsOf(ctx.events, 'barricadeHit')).toHaveLength(0);
  });

  it('enemy breaks through a tier-1 barricade and eventually breaches (never stalls)', () => {
    const { ctx, setup: bsetup, barricade } = buildBarricadeCtx(110);
    const start = bsetup.approachPos;
    ctx.state.waveRuntime = makeWaveRuntime([]);
    // huge hp so base defenders cannot kill it after it passes the barricade
    const enemy = makeEnemy('walker', { id: 1, x: start.x, y: start.y, hp: 1e6, maxHp: 1e6 });
    ctx.state.enemies.push(enemy);

    let steps = 0;
    while (ctx.state.enemies.length > 0 && steps < 8000 && eventsOf(ctx.events, 'enemyBreached').length === 0) {
      ctx.run(1);
      steps += 1;
    }
    // 110 hp / 14 dmg = 8 hits → destroyed
    expect(eventsOf(ctx.events, 'barricadeBroken')).toHaveLength(1);
    expect(barricade.hp).toBeLessThanOrEqual(0);
    expect(ctx.state.barricades).toHaveLength(0);
    expect(ctx.state.stats.barricadesLost).toBe(1);
    expect(eventsOf(ctx.events, 'enemyBreached')).toHaveLength(1);
    expect(ctx.state.base.hp).toBe(100 - ENEMIES.walker.breachDamage);
    expect(ctx.state.waveRuntime?.breached).toBe(1);
    expect(steps).toBeLessThan(8000);
    // 8 hits at 1s intervals require at least ~7s
    expect(steps).toBeGreaterThan(7 * 60);
  });

  it('stale attackBarricadeId on an enemy is cleared when the barricade is missing', () => {
    const ctx = setup();
    const pc = must(pathCells(ctx.runtime.flowFields.walker)[0]);
    const enemy = makeEnemy('walker', {
      id: 1,
      x: pc.x + 0.5,
      y: pc.y + 0.5,
      speed: 0,
      moveState: 'attacking',
      attackBarricadeId: 999,
      attackTimer: 0.4,
    });
    ctx.state.enemies.push(enemy);
    ctx.run(1);
    expect(enemy.attackBarricadeId).toBeNull();
    expect(enemy.moveState).toBe('moving');
    expect(enemy.attackTimer).toBe(0);
  });
});

/* ------------------------------------------------------------------ */
/* Wave spawning, ability timers, runtime & cleanup                    */
/* ------------------------------------------------------------------ */

describe('wave spawning', () => {
  it('spawns entries at their scheduled times with multipliers, limbs, reward map and screamer timer', () => {
    const maimedLimbs: LimbSet = { leftArm: false, rightArm: true, leftLeg: true, rightLeg: false };
    const entries: SpawnEntry[] = [
      spawnEntry(0, 'walker', { hpMultiplier: 1.25, speedMultiplier: 1.5, rewardMultiplier: 1.5 }),
      spawnEntry(0, 'runner'),
      spawnEntry(0.1, 'screamer', { variant: 'maimed', limbs: maimedLimbs, hpMultiplier: 1.2, rewardMultiplier: 2 }),
      spawnEntry(0.5, 'brute', { rewardMultiplier: 1.1 }),
    ];
    const ctx = setup({ waveRuntime: makeWaveRuntime(entries), nextId: 100, rngState: 777 });
    const rngBefore = ctx.rng.state;
    const totalEntrances = MAP_ENTRANCES.length;
    expect(totalEntrances).toBeGreaterThanOrEqual(2);

    // step 1 (t≈0.0167): only the at=0 entries due → walker + runner
    ctx.run(1);
    const rt = must(ctx.state.waveRuntime);
    expect(rt.elapsed).toBeCloseTo(DT, 10);
    expect(rt.nextIndex).toBe(2);
    expect(ctx.state.enemies).toHaveLength(2);
    expect(ctx.rng.state).not.toBe(rngBefore);
    expect(ctx.state.rngState).toBe(777); // stepCombat never touches state.rngState
    expect(rt.total).toBe(4);
    expect(ctx.runtime.laneCounter).toBe(2);

    // walker fields
    const walker = ctx.state.enemies[0];
    expect(walker).toMatchObject({
      id: 100,
      type: 'walker',
      variant: 'normal',
      hp: 58, // round(46 × 1.25) = 58 (57.5 rounds up)
      maxHp: 58,
      radius: ENEMIES.walker.radius,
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
    });
    expect(walker.speed).toBeCloseTo(ENEMIES.walker.speed * 1.5, 10);
    expect(walker.limbs).toEqual(ALL_LIMBS);
    expect(walker.limbIntegrity).toEqual({ leftArm: 1, rightArm: 1, leftLeg: 1, rightLeg: 1 });
    expect(ctx.runtime.rewardMultipliers.get(100)).toBe(1.5);
    expect(ctx.runtime.screamerTimers.has(100)).toBe(false);

    const runner = ctx.state.enemies[1];
    expect(runner).toMatchObject({ id: 101, type: 'runner', variant: 'normal' });
    expect(runner.hp).toBe(ENEMIES.runner.hp);
    expect(ctx.state.nextId).toBe(102);

    // still 2 enemies at t≈0.1167 (screamer at 0.1 not yet), 3 after 0.1s
    ctx.run(5); // elapsed 6/60 = 0.1 → floating point may be just under; check next step
    ctx.run(1); // elapsed 7/60 ≈ 0.1167 → screamer spawned
    expect(rt.nextIndex).toBe(3);
    expect(ctx.state.enemies).toHaveLength(3);
    const screamer = ctx.state.enemies[2];
    expect(screamer).toMatchObject({ id: 102, type: 'screamer', variant: 'maimed' });
    expect(screamer.hp).toBe(90); // round(75 × 1.2)
    expect(screamer.limbs).toEqual(maimedLimbs);
    expect(screamer.limbIntegrity).toEqual({ leftArm: 0, rightArm: 1, leftLeg: 1, rightLeg: 0 });
    expect(ctx.runtime.rewardMultipliers.get(102)).toBe(2);
    // The scream timer ticks on the spawn step too (approach no longer pauses it).
    expect(ctx.runtime.screamerTimers.get(102)).toBeCloseTo(6 - DT, 10);

    // brute at 0.5 not yet spawned at t≈0.4833
    ctx.run(22); // elapsed 29/60 ≈ 0.4833
    expect(rt.nextIndex).toBe(3);
    ctx.run(3); // elapsed 32/60 ≈ 0.5333
    expect(rt.nextIndex).toBe(4);
    expect(ctx.state.enemies).toHaveLength(4);
    const brute = ctx.state.enemies[3];
    expect(brute).toMatchObject({ id: 103, type: 'brute' });
    expect(ctx.runtime.rewardMultipliers.get(103)).toBe(1.1);
    expect(ctx.runtime.laneCounter).toBe(4);

    // lane spread: each enemy was assigned entrances round-robin (within small jitter + a
    // few steps of movement, the nearest entrance is its assigned one).
    for (let i = 0; i < 4; i += 1) {
      const e = ctx.state.enemies[i];
      let nearest = 0;
      let bestD = Infinity;
      for (let k = 0; k < MAP_ENTRANCES.length; k += 1) {
        const d = Math.hypot(MAP_ENTRANCES[k].spawn.x - e.x, MAP_ENTRANCES[k].spawn.y - e.y);
        if (d < bestD) {
          bestD = d;
          nearest = k;
        }
      }
      expect(nearest).toBe(i % totalEntrances);
      const assigned = MAP_ENTRANCES[i % totalEntrances];
      const distFromSpawn = Math.hypot(assigned.spawn.x - e.x, assigned.spawn.y - e.y);
      // lateral jitter (≤0.12) + a few steps of movement toward the entry center
      const stepsMoved = i === 0 || i === 1 ? 32 : i === 2 ? 26 : 3;
      expect(distFromSpawn).toBeLessThanOrEqual(0.12 + e.speed * stepsMoved * DT + 0.02);
    }
  });

  it('spawn jitter is a small lateral offset (≤ 0.12) from the assigned entrance spawn', () => {
    for (let trial = 0; trial < 5; trial += 1) {
      const ctx = setup(
        {
          waveRuntime: makeWaveRuntime([spawnEntry(0, 'walker')]),
          nextId: 1,
        },
        1000 + trial * 7919,
      );
      ctx.run(1);
      const e = ctx.state.enemies[0];
      const entrance = MAP_ENTRANCES[0];
      // reconstruct jitter from the lateral component: movement in step 1 is toward entryCenter
      const sx = entrance.spawn.x;
      const sy = entrance.spawn.y;
      const ax = entrance.entryCenter.x;
      const ay = entrance.entryCenter.y;
      const len = Math.hypot(ax - sx, ay - sy);
      const nx = -(ay - sy) / len;
      const ny = (ax - sx) / len;
      const lateral = (e.x - sx) * nx + (e.y - sy) * ny;
      expect(Math.abs(lateral)).toBeLessThanOrEqual(0.12 + 0.006);
      expect(ctx.runtime.laneCounter).toBe(1);
    }
  });
});

describe('ability timers', () => {
  it('ticks flare/overdrive cooldowns and overdriveTimer, clamping at 0', () => {
    const ctx = setup({
      abilities: { cooldown: { flare: 35, overdrive: 45 }, overdriveTimer: 6 },
    });
    ctx.run(1);
    expect(ctx.state.abilities.cooldown.flare).toBeCloseTo(35 - DT, 10);
    expect(ctx.state.abilities.cooldown.overdrive).toBeCloseTo(45 - DT, 10);
    expect(ctx.state.abilities.overdriveTimer).toBeCloseTo(6 - DT, 10);

    // run well past all timers → clamped to exactly 0
    ctx.run(3000);
    expect(ctx.state.abilities.cooldown.flare).toBe(0);
    expect(ctx.state.abilities.cooldown.overdrive).toBe(0);
    expect(ctx.state.abilities.overdriveTimer).toBe(0);
    expect(ABILITY_DEFS.flare.cooldown).toBe(35);
    expect(ABILITY_DEFS.overdrive.cooldown).toBe(45);
  });
});

describe('runtime, rebuildFlow and cleanup', () => {
  it('createCombatRuntime computes flow fields for all enemy types and starts with zeroed state', () => {
    const state = makeState();
    const runtime = createCombatRuntime(state);
    for (const type of Object.keys(ENEMIES) as EnemyType[]) {
      const flow = runtime.flowFields[type];
      expect(flow).toBeDefined();
      expect(flow.next.length).toBeGreaterThan(0);
      expect(flow.dist.length).toBe(flow.next.length);
    }
    expect(runtime.defenderCooldowns).toEqual([0, 0, 0, 0, 0]);
    expect(runtime.screamerTimers.size).toBe(0);
    expect(runtime.rewardMultipliers.size).toBe(0);
    expect(runtime.zoneTickTimers.size).toBe(0);
    expect(runtime.laneCounter).toBe(0);
    expect(typeof runtime.rebuildFlow).toBe('function');
  });

  it('rebuildFlow recomputes fields from state.barricades + fortify level', () => {
    const setupInfo = barricadeSetup();
    const state = makeState();
    const runtime = createCombatRuntime(state);
    const cellIdx = flowCellIndex(setupInfo.approachCell.x, setupInfo.approachCell.y);
    const beforeFlow = runtime.flowFields.walker;
    const distBefore = beforeFlow.dist[cellIdx];
    expect(nextCell(beforeFlow, setupInfo.approachCell.x, setupInfo.approachCell.y)).toEqual(
      setupInfo.barricadeCell,
    );

    state.barricades.push(makeBarricade(1, setupInfo.barricadeCell));
    runtime.rebuildFlow(state);
    const expected = computeFlowField(
      state.barricades,
      state.base.levels.fortify,
      getEnemyFlowProfile('walker'),
    );
    // new field object, identical to a fresh computation, with higher cost at the approach cell
    expect(runtime.flowFields.walker).not.toBe(beforeFlow);
    expect(Array.from(runtime.flowFields.walker.next)).toEqual(Array.from(expected.next));
    expect(runtime.flowFields.walker.dist[cellIdx]).toBeCloseTo(expected.dist[cellIdx], 10);
    expect(runtime.flowFields.walker.dist[cellIdx]).toBeGreaterThan(distBefore);
    const after = nextCell(runtime.flowFields.walker, setupInfo.approachCell.x, setupInfo.approachCell.y);
    expect(after).toEqual(setupInfo.barricadeCell);
  });

  it('cleanup removes stale transient map entries for enemies and zones', () => {
    const ctx = setup();
    ctx.runtime.rewardMultipliers.set(555, 2);
    ctx.runtime.screamerTimers.set(556, 2);
    ctx.runtime.zoneTickTimers.set(557, 0.25);
    ctx.run(1);
    expect(ctx.runtime.rewardMultipliers.has(555)).toBe(false);
    expect(ctx.runtime.screamerTimers.has(556)).toBe(false);
    expect(ctx.runtime.zoneTickTimers.has(557)).toBe(false);
  });

  it('stepCombat is a no-op for non-positive dt and never mutates state.rngState', () => {
    const ctx = setup({ rngState: 31337 });
    const pc = must(pathCells(ctx.runtime.flowFields.walker)[0]);
    const enemy = makeEnemy('walker', { id: 1, x: pc.x + 0.5, y: pc.y + 0.5 });
    ctx.state.enemies.push(enemy);
    const x0 = enemy.x;
    const y0 = enemy.y;
    stepCombat(ctx.state, ctx.runtime, 0, ctx.emit, ctx.rng);
    stepCombat(ctx.state, ctx.runtime, -1, ctx.emit, ctx.rng);
    expect(enemy.x).toBe(x0);
    expect(enemy.y).toBe(y0);
    expect(ctx.events).toHaveLength(0);
    ctx.run(3);
    expect(ctx.state.rngState).toBe(31337);
    expect(Math.hypot(enemy.x - x0, enemy.y - y0)).toBeGreaterThan(0);
  });

  it('stepCombat is deterministic for the same seed (spawning + simulation)', () => {
    const runOnce = () => {
      const entries: SpawnEntry[] = [
        spawnEntry(0, 'walker'),
        spawnEntry(0, 'runner'),
        spawnEntry(0.05, 'screamer'),
        spawnEntry(0.1, 'brute'),
      ];
      const ctx = setup({ waveRuntime: makeWaveRuntime(entries), nextId: 1 });
      ctx.run(60);
      return {
        enemies: ctx.state.enemies.map((e) => ({ id: e.id, type: e.type, x: e.x, y: e.y })),
        rng: ctx.rng.state,
        laneCounter: ctx.runtime.laneCounter,
      };
    };
    const a = runOnce();
    const b = runOnce();
    expect(a).toEqual(b);
    expect(a.enemies).toHaveLength(4);
  });
});
