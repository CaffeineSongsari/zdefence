/**
 * R1 independent test helpers (simulation / balance / save).
 * These helpers intentionally avoid importing tests/game/bot.ts.
 */
import { Game } from '../../../src/game/game';
import {
  ENEMIES,
  TOWERS,
} from '../../../src/game/config';
import { createCombatRuntime, stepCombat } from '../../../src/game/combat';
import type { CombatRuntime } from '../../../src/game/combat';
import {
  getBarricadeBuildCost,
  getBarricadeUpgradeCost,
  getBaseUpgradeCost,
  getTowerBuildCost,
  getTowerUpgradeCost,
} from '../../../src/game/economy';
import { TOWER_PADS } from '../../../src/game/map';
import { Rng } from '../../../src/game/rng';
import { ALL_LIMBS } from '../../../src/game/types';
import type { StorageLike } from '../../../src/game/save';
import type {
  Barricade,
  BarricadeTier,
  BaseTrack,
  CellCoord,
  Enemy,
  EnemyType,
  GameEvent,
  GamePhase,
  GameState,
  LimbSet,
  SpawnEntry,
  Tower,
  TowerLevel,
  TowerType,
} from '../../../src/game/types';

/* ------------------------------------------------------------------ */
/* Storage                                                             */
/* ------------------------------------------------------------------ */

export class MemoryStorage implements StorageLike {
  readonly data = new Map<string, string>();
  failGet = false;
  failSet = false;
  failRemove = false;
  setCalls = 0;

  getItem(key: string): string | null {
    if (this.failGet) throw new Error('getItem blocked');
    return this.data.has(key) ? (this.data.get(key) as string) : null;
  }

  setItem(key: string, value: string): void {
    this.setCalls += 1;
    if (this.failSet) throw new Error('QuotaExceededError');
    this.data.set(key, String(value));
  }

  removeItem(key: string): void {
    if (this.failRemove) throw new Error('removeItem blocked');
    this.data.delete(key);
  }
}

/* ------------------------------------------------------------------ */
/* Event helpers                                                       */
/* ------------------------------------------------------------------ */

export type EventOf<T extends GameEvent['type']> = Extract<GameEvent, { type: T }>;

export function eventsOfType<T extends GameEvent['type']>(
  events: readonly GameEvent[],
  type: T,
): Array<EventOf<T>> {
  return events.filter((e): e is EventOf<T> => e.type === type);
}

/* ------------------------------------------------------------------ */
/* Direct combat-state helpers                                         */
/* ------------------------------------------------------------------ */

export function makeEnemy(type: EnemyType, patch: Partial<Enemy> = {}): Enemy {
  const def = ENEMIES[type];
  const limbs: LimbSet = patch.limbs ? { ...patch.limbs } : { ...ALL_LIMBS };
  const integrity = {
    leftArm: limbs.leftArm ? 1 : 0,
    rightArm: limbs.rightArm ? 1 : 0,
    leftLeg: limbs.leftLeg ? 1 : 0,
    rightLeg: limbs.rightLeg ? 1 : 0,
  };
  const base: Enemy = {
    id: patch.id ?? 9001,
    type,
    variant: 'normal',
    x: 3.5,
    y: 3.5,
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
    limbIntegrity: integrity,
    hitFlash: 0,
    burning: false,
  };
  const merged: Enemy = { ...base, ...patch };
  merged.limbs = patch.limbs ? { ...patch.limbs } : { ...limbs };
  if (patch.limbIntegrity) {
    merged.limbIntegrity = { ...patch.limbIntegrity };
  } else if (patch.limbs) {
    merged.limbIntegrity = integrity;
  }
  return merged;
}

export function makeCombatState(patch: Partial<GameState> = {}): GameState {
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
    seed: 12345,
    rngState: 99,
    nextId: 1,
    totalTime: 0,
    ...patch,
  };
}

export function makeBarricade(
  id: number,
  cell: CellCoord,
  hp = 110,
  tier: BarricadeTier = 1,
  maxHp = hp,
  totalInvested = 20,
): Barricade {
  return {
    id,
    tier,
    cell: { x: cell.x, y: cell.y },
    x: cell.x + 0.5,
    y: cell.y + 0.5,
    hp,
    maxHp,
    totalInvested,
  };
}

export function makeWaveRuntime(entries: SpawnEntry[]): NonNullable<GameState['waveRuntime']> {
  return {
    wave: 1,
    name: 'qa',
    isBoss: false,
    entries,
    nextIndex: 0,
    elapsed: 0,
    total: entries.length,
    killed: 0,
    breached: 0,
  };
}

export interface CombatCtx {
  state: GameState;
  runtime: CombatRuntime;
  rng: Rng;
  events: GameEvent[];
  emit: (e: GameEvent) => void;
  run: (steps?: number, dt?: number) => void;
}

export function makeCombatCtx(
  patch: Partial<GameState> = {},
  enemies: Enemy[] = [],
  seed = 777001,
): CombatCtx {
  const state = makeCombatState(patch);
  state.enemies.push(...enemies);
  const runtime = createCombatRuntime(state);
  const rng = new Rng(seed);
  const events: GameEvent[] = [];
  const emit = (e: GameEvent): void => {
    events.push(e);
  };
  const run = (steps = 1, dt = 1 / 60): void => {
    for (let i = 0; i < steps; i += 1) {
      stepCombat(state, runtime, dt, emit, rng);
    }
  };
  return { state, runtime, rng, events, emit, run };
}

/**
 * A reliable walker-smash barricade setup on the shipped map:
 * top entrance chokepoint (6,1); approaching cell (5,1).
 * Tier-1 hp 110 -> break cost 7.425 < +8 detour for walkers/brutes.
 */
export const SMASH_BARRICADE_CELL: CellCoord = { x: 6, y: 1 };
export const SMASH_APPROACH_CELL: CellCoord = { x: 5, y: 1 };
export const FAR_PATH_CELL: CellCoord = { x: 5, y: 1 };

export function cellCenter(x: number, y: number): { x: number; y: number } {
  return { x: x + 0.5, y: y + 0.5 };
}

/** Place an enemy at melee distance from a barricade, inside the approach cell. */
export function placeAdjacent(
  enemy: Enemy,
  barricadeCell: CellCoord,
  approachCell: CellCoord,
  gap = 0.005,
): void {
  const bx = barricadeCell.x + 0.5;
  const by = barricadeCell.y + 0.5;
  const ax = approachCell.x + 0.5;
  const ay = approachCell.y + 0.5;
  const dx = ax - bx;
  const dy = ay - by;
  const len = Math.hypot(dx, dy);
  const dist = 0.5 + enemy.radius + gap;
  enemy.x = bx + (dx / len) * dist;
  enemy.y = by + (dy / len) * dist;
}

/* ------------------------------------------------------------------ */
/* Game-level sandbox helpers                                          */
/* ------------------------------------------------------------------ */

/** Fresh prep game with plenty of scrap (override as needed). */
export function prepGame(seed = 101, scrap = 200000): Game {
  const game = Game.newGame(seed);
  game.state.scrap = scrap;
  return game;
}

export function upgradeBaseTo(game: Game, track: BaseTrack, level: number): void {
  let guard = 0;
  while (game.state.base.levels[track] < level && guard < 10) {
    guard += 1;
    const res = game.upgradeBase(track);
    if (!res.ok) throw new Error(`upgradeBase(${track}) failed: ${res.reason}`);
  }
}

export function buildTowerTo(
  game: Game,
  padIndex: number,
  type: TowerType,
  level: TowerLevel,
): Tower {
  const cell = TOWER_PADS[padIndex].cell;
  const needArmory = TOWERS[type].unlockArmoryLevel;
  if (game.state.base.levels.armory < needArmory) {
    upgradeBaseTo(game, 'armory', needArmory);
  }
  let tower = game.getTowerAt(cell);
  if (!tower) {
    const res = game.buildTower(cell, type);
    if (!res.ok) throw new Error(`buildTower(${type}) failed: ${res.reason}`);
    tower = game.getTowerAt(cell);
  }
  if (!tower) throw new Error('tower missing after build');
  let guard = 0;
  while (tower.level < level && guard < 6) {
    guard += 1;
    const res = game.upgradeTower(tower.id);
    if (!res.ok) throw new Error(`upgradeTower failed: ${res.reason}`);
    tower = game.getTowerAt(cell);
    if (!tower) throw new Error('tower missing after upgrade');
  }
  return tower;
}

/** Start combat, then replace the wave schedule with a far-future entry so the wave never clears on its own. */
export function beginSandbox(game: Game): Game {
  game.drainEvents();
  const res = game.startWave();
  if (!res.ok) throw new Error(`startWave failed: ${res.reason}`);
  game.drainEvents();
  const rt = game.state.waveRuntime;
  if (!rt) throw new Error('waveRuntime missing');
  const entry: SpawnEntry = {
    at: 99999,
    type: 'walker',
    variant: 'normal',
    hpMultiplier: 1,
    speedMultiplier: 1,
    rewardMultiplier: 1,
  };
  rt.entries = [entry];
  rt.nextIndex = 0;
  rt.elapsed = 0;
  rt.total = 1;
  rt.killed = 0;
  rt.breached = 0;
  return game;
}

export function runSteps(
  game: Game,
  steps: number,
  events: GameEvent[] = [],
  dt = 1 / 60,
): GameEvent[] {
  for (let i = 0; i < steps; i += 1) {
    game.update(dt);
    events.push(...game.drainEvents());
  }
  return events;
}

export function runSeconds(
  game: Game,
  seconds: number,
  events: GameEvent[] = [],
  dt = 1 / 60,
): GameEvent[] {
  const steps = Math.max(1, Math.round(seconds / dt));
  return runSteps(game, steps, events, dt);
}

/* ------------------------------------------------------------------ */
/* Independent balance bot (plan-driven)                               */
/* ------------------------------------------------------------------ */

export type PlanStep =
  | { kind: 'tower'; pad: number; type: TowerType; level: TowerLevel }
  | { kind: 'base'; track: BaseTrack; level: number }
  | { kind: 'barricade'; cell: CellCoord; tier: number };

type StepOutcome = 'ok' | 'done' | 'noscrap' | 'blocked';

function attemptPlanStep(game: Game, step: PlanStep): StepOutcome {
  const s = game.state;
  if (step.kind === 'tower') {
    const cell = TOWER_PADS[step.pad].cell;
    const tower = game.getTowerAt(cell);
    if (!tower) {
      const cost = getTowerBuildCost(step.type);
      if (s.scrap < cost) return 'noscrap';
      const res = game.buildTower(cell, step.type);
      return res.ok ? 'ok' : 'blocked';
    }
    if (tower.type !== step.type) return 'done';
    if (tower.level >= step.level) return 'done';
    const cost = getTowerUpgradeCost(tower.type, tower.level);
    if (cost === null) return 'done';
    if (s.scrap < cost) return 'noscrap';
    const res = game.upgradeTower(tower.id);
    return res.ok ? 'ok' : 'blocked';
  }
  if (step.kind === 'base') {
    const level = s.base.levels[step.track];
    if (level >= step.level) return 'done';
    const cost = getBaseUpgradeCost(step.track, level);
    if (cost === null) return 'done';
    if (s.scrap < cost) return 'noscrap';
    const res = game.upgradeBase(step.track);
    return res.ok ? 'ok' : 'blocked';
  }
  const existing = game.getBarricadeAt(step.cell);
  if (!existing) {
    const cost = getBarricadeBuildCost();
    if (s.scrap < cost) return 'noscrap';
    const res = game.placeBarricade(step.cell);
    return res.ok ? 'ok' : 'blocked';
  }
  if (existing.tier >= step.tier) return 'done';
  const cost = getBarricadeUpgradeCost(existing.tier);
  if (cost === null) return 'done';
  if (s.scrap < cost) return 'noscrap';
  const res = game.upgradeBarricade(existing.id);
  return res.ok ? 'ok' : 'blocked';
}

export interface BotWaveRecord {
  wave: number;
  endless: boolean;
  cleared: boolean;
  endedPhase: GamePhase;
  time: number;
  baseHp: number;
  baseMaxHp: number;
  scrap: number;
  towers: number;
  barricades: number;
  kills: number;
  breaches: number;
  bossPhases: number;
}

export interface BotRunResult {
  game: Game;
  records: BotWaveRecord[];
  events: GameEvent[];
  victory: boolean;
  defeated: boolean;
}

export interface BotOptions {
  seed: number;
  plan: readonly PlanStep[];
  maxWaves?: number;
  dt?: number;
  maxSecondsPerWave?: number;
  endlessWaves?: number;
}

function currentPhase(game: Game): GamePhase {
  return game.state.phase;
}

function botPlayWave(game: Game, dt: number, maxSeconds: number): GameEvent[] {
  const events: GameEvent[] = [];
  if (currentPhase(game) !== 'prep') return events;
  const start = game.startWave();
  events.push(...game.drainEvents());
  if (!start.ok) return events;
  let t = 0;
  while (currentPhase(game) === 'combat' && t < maxSeconds) {
    const s = game.state;
    if (s.enemies.length > 0) {
      if (s.abilities.cooldown.overdrive <= 0) {
        const res = game.useAbility('overdrive');
        void res;
        events.push(...game.drainEvents());
      }
      if (s.abilities.cooldown.flare <= 0) {
        const target = s.enemies[0];
        const res = game.useAbility('flare', { x: target.x, y: target.y });
        void res;
        events.push(...game.drainEvents());
      }
    }
    game.update(dt);
    t += dt;
    events.push(...game.drainEvents());
  }
  return events;
}

export function runPlanBot(opts: BotOptions): BotRunResult {
  const dt = opts.dt ?? 1 / 30;
  const maxSeconds = opts.maxSecondsPerWave ?? 180;
  const game = Game.newGame(opts.seed);
  const records: BotWaveRecord[] = [];
  const events: GameEvent[] = [];
  const campaignMax = opts.maxWaves ?? 12;
  const endlessExtra = opts.endlessWaves ?? 0;

  const runWave = (): boolean => {
    if (currentPhase(game) !== 'prep') return false;
    const wave = game.state.wave;
    const endless = game.state.endless;

    // repair damaged barricades first when affordable
    const repairCost = game.getRepairCost();
    if (repairCost > 0 && game.state.scrap >= repairCost) {
      game.repairAllBarricades();
      events.push(...game.drainEvents());
    }
    // greedy pass over the plan while any action succeeds
    let progress = true;
    let guard = 0;
    while (progress && guard < 120) {
      guard += 1;
      progress = false;
      for (const step of opts.plan) {
        const outcome = attemptPlanStep(game, step);
        if (outcome === 'ok') progress = true;
      }
    }
    events.push(...game.drainEvents());

    const before = {
      time: game.state.totalTime,
      kills: game.state.stats.kills,
      breaches: game.state.stats.enemiesBreached,
    };
    const waveEvents = botPlayWave(game, dt, maxSeconds);
    events.push(...waveEvents);
    const s = game.state;
    const cleared = s.phase === 'victory' || s.phase === 'prep';
    records.push({
      wave,
      endless,
      cleared,
      endedPhase: s.phase,
      time: s.totalTime - before.time,
      baseHp: s.base.hp,
      baseMaxHp: s.base.maxHp,
      scrap: s.scrap,
      towers: s.towers.length,
      barricades: s.barricades.length,
      kills: s.stats.kills - before.kills,
      breaches: s.stats.enemiesBreached - before.breaches,
      bossPhases: waveEvents.filter((e) => e.type === 'bossPhase').length,
    });
    return cleared;
  };

  for (let i = 0; i < campaignMax; i += 1) {
    if (currentPhase(game) !== 'prep' || game.state.endless) break;
    if (!runWave()) break;
  }
  const victory = currentPhase(game) === 'victory' && !game.state.endless;
  if (victory && endlessExtra > 0) {
    const cont = game.continueEndless();
    events.push(...game.drainEvents());
    if (cont.ok) {
      const endWave = 12 + endlessExtra;
      while (currentPhase(game) === 'prep' && game.state.endless && game.state.wave <= endWave) {
        if (!runWave()) break;
      }
    }
  }
  return { game, records, events, victory, defeated: currentPhase(game) === 'defeat' };
}
