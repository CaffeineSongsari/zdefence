/**
 * 잔열: AFTERHEAT — combat simulation step.
 *
 * Owns per-substep simulation: ability timers, wave spawning, heat zones,
 * projectiles, towers, defenders, enemies, cleanup. Wave clear detection,
 * phase transitions and ability casting are handled by `Game`.
 *
 * `stepCombat` never touches `state.rngState` (Game syncs it from `rng.state`).
 */
import {
  ABILITY_DEFS,
  BASE_CENTER,
  BOSS_PHASE2_RATIO,
  BOSS_PHASE3_RATIO,
  CRAWL_SPEED_FACTOR,
  DEFENDER_ANCHORS,
  DEFENDER_BASE_DAMAGE,
  DEFENDER_BASE_INTERVAL,
  DEFENDER_RANGE,
  ENEMIES,
  ENEMY_TYPES,
  ENRAGED_HP_RATIO,
  ENRAGED_SPEED_BONUS,
  ONE_LEG_SPEED_FACTOR,
  TOWERS,
  getDefenderCount,
  getDefenderDamageMult,
  getTowerDamageMult,
  getTowerLevelDef,
} from './config';
import { BREACH_CELLS, MAP_ENTRANCES, cellKey, isInsideGrid } from './map';
import { getEnemyFlowProfile, nextCell } from './pathfinding';
import type { FlowField } from './pathfinding';
import { computeFlowField } from './pathfinding';
import type { Rng } from './rng';
import { ALL_LIMBS, LIMB_IDS } from './types';
import type {
  AbilityId,
  Barricade,
  CellCoord,
  DamageKind,
  Enemy,
  EnemyType,
  GameEvent,
  GameState,
  HeatZone,
  LimbId,
  Projectile,
  SpawnEntry,
  Tower,
  TowerLevel,
  TowerType,
  Vec2,
} from './types';

/* ------------------------------------------------------------------ */
/* Exported constants                                                  */
/* ------------------------------------------------------------------ */

/** Radius of the Lv4 grenade chain explosion. */
export const CHAIN_RADIUS = 1.2;
/** Seconds between residual heat zone damage ticks. */
export const HEAT_ZONE_TICK_INTERVAL = 0.25;
/** MG Lv4 ramp gained per shot on the same target (10 shots to max). */
export const MG_RAMP_PER_SHOT = 0.1;
/** Extra movement multiplier when both arms are gone (arms === 0). */
export const STUN_ARM_MULT = 0.8;
/** Grenade flight time in seconds. */
export const GRENADE_FLIGHT_TIME = 0.75;

/** Boss movement multiplier per phase (1 / 2 / 3). */
export const BOSS_PHASE_SPEED_FACTORS: Record<1 | 2 | 3, number> = {
  1: 1.0,
  2: 1.15,
  3: 1.3,
};

/** Arm-count attack multipliers: 2 / 1 / 0 arms. */
const ARMS_2_ATTACK_MULT = 1.0;
const ARMS_1_ATTACK_MULT = 0.6;
const ARMS_0_ATTACK_MULT = 0.25;

const EPS = 1e-9;
const TICK_EPS = 1e-9;
const MAX_TICKS_PER_STEP = 10000;
const SPAWN_JITTER = 0.12;

/* ------------------------------------------------------------------ */
/* Runtime                                                             */
/* ------------------------------------------------------------------ */

export interface CombatRuntime {
  flowFields: Record<EnemyType, FlowField>;
  /** length 5, reset to 0 at wave start (createCombatRuntime) */
  defenderCooldowns: number[];
  /** enemyId → seconds until next scream */
  screamerTimers: Map<number, number>;
  /** enemyId → spawn entry rewardMultiplier (default 1) */
  rewardMultipliers: Map<number, number>;
  /** heatZone id → seconds until next 0.25s tick */
  zoneTickTimers: Map<number, number>;
  /** round-robin lane assignment counter */
  laneCounter: number;
  /** recompute all 5 flowFields from state.barricades + fortify level */
  rebuildFlow(state: GameState): void;
}

export function createCombatRuntime(state: GameState): CombatRuntime {
  const runtime: CombatRuntime = {
    flowFields: {} as Record<EnemyType, FlowField>,
    defenderCooldowns: [0, 0, 0, 0, 0],
    screamerTimers: new Map<number, number>(),
    rewardMultipliers: new Map<number, number>(),
    zoneTickTimers: new Map<number, number>(),
    laneCounter: 0,
    rebuildFlow(s: GameState): void {
      for (const type of ENEMY_TYPES) {
        this.flowFields[type] = computeFlowField(
          s.barricades,
          s.base.levels.fortify,
          getEnemyFlowProfile(type),
        );
      }
    },
  };
  runtime.rebuildFlow(state);
  return runtime;
}

/* ------------------------------------------------------------------ */
/* Pure helpers                                                        */
/* ------------------------------------------------------------------ */

export function getLimbSpeedFactor(
  enemy: Pick<
    Enemy,
    'type' | 'limbs' | 'enraged' | 'bossPhase' | 'hasteTimer' | 'hasteFactor' | 'slowTimer' | 'slowFactor'
  >,
): number {
  const def = ENEMIES[enemy.type];
  let factor: number;
  if (def.isBoss) {
    const phase = enemy.bossPhase >= 3 ? 3 : enemy.bossPhase === 2 ? 2 : 1;
    factor = BOSS_PHASE_SPEED_FACTORS[phase];
  } else {
    const legs = (enemy.limbs.leftLeg ? 1 : 0) + (enemy.limbs.rightLeg ? 1 : 0);
    const arms = (enemy.limbs.leftArm ? 1 : 0) + (enemy.limbs.rightArm ? 1 : 0);
    factor =
      legs >= 2 ? 1 : legs === 1 ? ONE_LEG_SPEED_FACTOR : CRAWL_SPEED_FACTOR;
    if (arms === 0) factor *= STUN_ARM_MULT;
    if (enemy.enraged) factor *= 1 + ENRAGED_SPEED_BONUS;
  }
  if (enemy.hasteTimer > 0) factor *= 1 + enemy.hasteFactor;
  if (enemy.slowTimer > 0) factor *= Math.max(0, 1 - enemy.slowFactor);
  return Math.max(0, factor);
}

export function getLimbAttackFactor(enemy: Pick<Enemy, 'limbs'>): number {
  const arms = (enemy.limbs.leftArm ? 1 : 0) + (enemy.limbs.rightArm ? 1 : 0);
  if (arms >= 2) return ARMS_2_ATTACK_MULT;
  if (arms === 1) return ARMS_1_ATTACK_MULT;
  return ARMS_0_ATTACK_MULT;
}

function computeEnraged(enemy: Enemy): boolean {
  if (ENEMIES[enemy.type].isBoss) return enemy.bossPhase >= 2;
  return (
    enemy.hp > 0 &&
    enemy.hp <= enemy.maxHp * ENRAGED_HP_RATIO &&
    (enemy.limbs.leftLeg || enemy.limbs.rightLeg)
  );
}

function distSq(a: Vec2, b: Vec2): number {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return dx * dx + dy * dy;
}

function dist(a: Vec2, b: Vec2): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function findEnemyById(state: GameState, id: number): Enemy | undefined {
  for (const e of state.enemies) {
    if (e.id === id) return e;
  }
  return undefined;
}

function removeEnemyFromState(state: GameState, runtime: CombatRuntime | undefined, enemy: Enemy): void {
  const idx = state.enemies.indexOf(enemy);
  if (idx >= 0) state.enemies.splice(idx, 1);
  if (runtime) {
    runtime.rewardMultipliers.delete(enemy.id);
    runtime.screamerTimers.delete(enemy.id);
  }
}

/* ------------------------------------------------------------------ */
/* Damage / death / limb severing / boss phases                        */
/* ------------------------------------------------------------------ */

export interface DamageOptions {
  slow?: { factor: number; duration: number };
  runtime?: CombatRuntime;
}

/**
 * Central damage application. Handles hit flash, limb severing (grenade /
 * chain only, non-boss), boss phase transitions, derived enrage, MG
 * suppression slow, death rewards and event emission.
 */
export function damageEnemy(
  state: GameState,
  enemy: Enemy,
  amount: number,
  kind: DamageKind,
  emit: (e: GameEvent) => void,
  opts: DamageOptions = {},
): { killed: boolean } {
  if (!(amount > 0) || enemy.hp <= 0) return { killed: false };
  const def = ENEMIES[enemy.type];

  enemy.hp -= amount;
  enemy.hitFlash = 1;
  emit({
    type: 'damage',
    enemyId: enemy.id,
    enemyType: enemy.type,
    x: enemy.x,
    y: enemy.y,
    damage: amount,
    kind,
  });

  // Limb severing: blasts only, non-bosses only.
  if (!def.isBoss && (kind === 'grenade' || kind === 'chain')) {
    const vuln = def.limbVulnerability;
    for (const limb of LIMB_IDS) {
      if (!enemy.limbs[limb]) continue;
      const nextIntegrity = enemy.limbIntegrity[limb] - (amount * vuln) / enemy.maxHp;
      if (nextIntegrity <= 0) {
        enemy.limbIntegrity[limb] = 0;
        enemy.limbs[limb] = false;
        emit({
          type: 'limbSevered',
          enemyId: enemy.id,
          enemyType: enemy.type,
          limb,
          x: enemy.x,
          y: enemy.y,
          kind,
        });
      } else {
        enemy.limbIntegrity[limb] = Math.min(1, nextIntegrity);
      }
    }
  }

  // Boss phase transitions (only while still alive).
  if (def.isBoss && enemy.hp > 0) {
    if (enemy.bossPhase < 2 && enemy.hp <= enemy.maxHp * BOSS_PHASE2_RATIO) {
      enemy.bossPhase = 2;
      enemy.enraged = true;
      emit({ type: 'bossPhase', enemyId: enemy.id, phase: 2, x: enemy.x, y: enemy.y });
    }
    if (enemy.bossPhase < 3 && enemy.hp <= enemy.maxHp * BOSS_PHASE3_RATIO) {
      enemy.bossPhase = 3;
      enemy.enraged = true;
      emit({ type: 'bossPhase', enemyId: enemy.id, phase: 3, x: enemy.x, y: enemy.y });
    }
  }

  // Derived enrage (also toggles off when all legs are lost).
  enemy.enraged = computeEnraged(enemy);

  // MG suppression (applied while alive; stronger value + longer time).
  if (opts.slow && enemy.hp > 0) {
    const { factor, duration } = opts.slow;
    if (enemy.slowTimer > 0) {
      enemy.slowFactor = Math.max(enemy.slowFactor, factor);
      enemy.slowTimer = Math.max(enemy.slowTimer, duration);
    } else {
      enemy.slowFactor = factor;
      enemy.slowTimer = duration;
    }
  }

  // Death.
  if (enemy.hp <= 0) {
    enemy.hp = 0;
    // Read the reward multiplier before removeEnemyFromState deletes it.
    const rewardMult = opts.runtime?.rewardMultipliers.get(enemy.id) ?? 1;
    removeEnemyFromState(state, opts.runtime, enemy);
    const reward = Math.round(def.reward * rewardMult);
    state.scrap += reward;
    state.stats.scrapEarned += reward;
    state.stats.kills += 1;
    if (state.waveRuntime) state.waveRuntime.killed += 1;
    emit({
      type: 'enemyKilled',
      enemyId: enemy.id,
      enemyType: enemy.type,
      x: enemy.x,
      y: enemy.y,
      kind,
      reward,
      limbs: { ...enemy.limbs },
    });
    return { killed: true };
  }
  return { killed: false };
}

/* ------------------------------------------------------------------ */
/* Grenade explosions                                                  */
/* ------------------------------------------------------------------ */

/**
 * Resolve a grenade impact at (x, y) for a tower of the given level:
 * primary blast with linear falloff (100% center → 50% edge), Lv3+ residual
 * heat zone, Lv4 chain explosions from non-boss enemies killed by the
 * primary blast (one hop only).
 */
export function explodeAt(
  state: GameState,
  x: number,
  y: number,
  towerLevel: TowerLevel,
  emit: (e: GameEvent) => void,
  runtime?: CombatRuntime,
): void {
  const def = TOWERS.grenade.levels[towerLevel - 1];
  const armoryMult = getTowerDamageMult(state.base.levels.armory);
  const baseDamage = def.damage * armoryMult;
  const radius = def.splashRadius ?? 1.35;

  emit({ type: 'explosion', x, y, radius, kind: 'grenade', level: towerLevel });

  // Primary blast. Killed enemies are removed from state.enemies immediately.
  const primaryTargets = state.enemies.filter(
    (e) => e.hp > 0 && Math.hypot(e.x - x, e.y - y) <= radius,
  );
  const chainOrigins: Vec2[] = [];
  for (const enemy of primaryTargets) {
    if (enemy.hp <= 0) continue;
    const d = Math.hypot(enemy.x - x, enemy.y - y);
    const falloff = Math.max(0.5, 1 - 0.5 * (d / radius));
    const dmg = baseDamage * falloff;
    const nonBoss = !ENEMIES[enemy.type].isBoss;
    const ex = enemy.x;
    const ey = enemy.y;
    const res = damageEnemy(state, enemy, dmg, 'grenade', emit, { runtime });
    if (res.killed && nonBoss) chainOrigins.push({ x: ex, y: ey });
  }

  // Residual heat zone (Lv3+).
  if (def.residualDps != null && def.residualDuration != null && def.residualRadius != null) {
    const zone: HeatZone = {
      id: state.nextId++,
      x,
      y,
      radius: def.residualRadius,
      remaining: def.residualDuration,
      totalDuration: def.residualDuration,
      dps: def.residualDps * armoryMult,
      sourceLevel: towerLevel,
    };
    state.heatZones.push(zone);
    if (runtime) runtime.zoneTickTimers.set(zone.id, HEAT_ZONE_TICK_INTERVAL);
  }

  // Chain explosions (Lv4): one hop only, never recursive, never spawn zones.
  if (def.chainFraction != null) {
    const chainBase = baseDamage * def.chainFraction;
    const chainRadius = CHAIN_RADIUS;
    for (const origin of chainOrigins) {
      emit({
        type: 'explosion',
        x: origin.x,
        y: origin.y,
        radius: chainRadius,
        kind: 'chain',
        level: towerLevel,
      });
      const chainTargets = state.enemies.filter(
        (e) => e.hp > 0 && Math.hypot(e.x - origin.x, e.y - origin.y) <= chainRadius,
      );
      for (const enemy of chainTargets) {
        if (enemy.hp <= 0) continue;
        const d = Math.hypot(enemy.x - origin.x, enemy.y - origin.y);
        const falloff = Math.max(0.5, 1 - 0.5 * (d / chainRadius));
        const dmg = chainBase * falloff;
        damageEnemy(state, enemy, dmg, 'chain', emit, { runtime });
      }
    }
  }
}

/* ------------------------------------------------------------------ */
/* Spawning                                                            */
/* ------------------------------------------------------------------ */

function spawnFromEntry(
  state: GameState,
  runtime: CombatRuntime,
  entry: SpawnEntry,
  rng: Rng,
): Enemy | null {
  if (MAP_ENTRANCES.length === 0) return null;
  const entrance = MAP_ENTRANCES[runtime.laneCounter % MAP_ENTRANCES.length];
  runtime.laneCounter += 1;

  // Tiny deterministic lateral jitter around the spawn point. Always consumes
  // rng at least once per spawn so the seeded stream advances.
  const jitter = rng.range(-SPAWN_JITTER, SPAWN_JITTER);
  const dx = entrance.entryCenter.x - entrance.spawn.x;
  const dy = entrance.entryCenter.y - entrance.spawn.y;
  const len = Math.hypot(dx, dy);
  const perpX = len > 0 ? -dy / len : 0;
  const perpY = len > 0 ? dx / len : 1;
  const x = entrance.spawn.x + perpX * jitter;
  const y = entrance.spawn.y + perpY * jitter;

  const def = ENEMIES[entry.type];
  const hp = Math.max(1, Math.round(def.hp * entry.hpMultiplier));
  const limbs = entry.limbs ? { ...entry.limbs } : { ...ALL_LIMBS };
  const limbIntegrity: Record<LimbId, number> = {
    leftArm: limbs.leftArm ? 1 : 0,
    rightArm: limbs.rightArm ? 1 : 0,
    leftLeg: limbs.leftLeg ? 1 : 0,
    rightLeg: limbs.rightLeg ? 1 : 0,
  };

  const id = state.nextId++;
  const enemy: Enemy = {
    id,
    type: entry.type,
    variant: entry.variant,
    x,
    y,
    hp,
    maxHp: hp,
    speed: def.speed * entry.speedMultiplier,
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
    limbIntegrity,
    hitFlash: 0,
    burning: false,
  };
  state.enemies.push(enemy);
  runtime.rewardMultipliers.set(id, entry.rewardMultiplier);
  if (entry.type === 'screamer') {
    runtime.screamerTimers.set(id, ENEMIES.screamer.screamInterval ?? 6);
  }
  return enemy;
}

/* ------------------------------------------------------------------ */
/* Heat zones                                                          */
/* ------------------------------------------------------------------ */

function updateHeatZones(
  state: GameState,
  runtime: CombatRuntime,
  dt: number,
  emit: (e: GameEvent) => void,
): void {
  if (state.heatZones.length === 0) return;
  const survivors: HeatZone[] = [];
  for (const zone of state.heatZones) {
    zone.remaining -= dt;
    let timer = runtime.zoneTickTimers.get(zone.id) ?? HEAT_ZONE_TICK_INTERVAL;
    timer -= dt;
    let guard = 0;
    while (timer <= TICK_EPS && guard < MAX_TICKS_PER_STEP) {
      const targets = state.enemies.filter(
        (e) => e.hp > 0 && Math.hypot(e.x - zone.x, e.y - zone.y) <= zone.radius,
      );
      for (const enemy of targets) {
        if (enemy.hp <= 0) continue;
        damageEnemy(
          state,
          enemy,
          zone.dps * HEAT_ZONE_TICK_INTERVAL,
          'residual',
          emit,
          { runtime },
        );
      }
      timer += HEAT_ZONE_TICK_INTERVAL;
      guard += 1;
    }
    const expired = zone.remaining <= EPS;
    if (expired) {
      runtime.zoneTickTimers.delete(zone.id);
    } else {
      runtime.zoneTickTimers.set(zone.id, timer);
      survivors.push(zone);
    }
  }
  state.heatZones = survivors;
}

/* ------------------------------------------------------------------ */
/* Projectiles                                                         */
/* ------------------------------------------------------------------ */

function updateProjectiles(
  state: GameState,
  runtime: CombatRuntime,
  dt: number,
  emit: (e: GameEvent) => void,
): void {
  if (state.projectiles.length === 0) return;
  const flying: Projectile[] = [];
  const landed: Projectile[] = [];
  for (const p of state.projectiles) {
    p.elapsed += dt;
    const t = p.duration > 0 ? Math.min(1, Math.max(0, p.elapsed / p.duration)) : 1;
    p.x = p.fromX + (p.toX - p.fromX) * t;
    p.y = p.fromY + (p.toY - p.fromY) * t;
    if (p.elapsed >= p.duration - EPS) {
      p.x = p.toX;
      p.y = p.toY;
      landed.push(p);
    } else {
      flying.push(p);
    }
  }
  if (landed.length > 0) state.projectiles = flying;
  for (const p of landed) {
    explodeAt(state, p.toX, p.toY, p.towerLevel, emit, runtime);
  }
}

/* ------------------------------------------------------------------ */
/* Towers                                                              */
/* ------------------------------------------------------------------ */

function findProgressTarget(state: GameState, tower: Tower, range: number): Enemy | null {
  const rangeSq = range * range;
  let best: Enemy | null = null;
  let bestBaseSq = Infinity;
  for (const e of state.enemies) {
    if (e.hp <= 0) continue;
    if (distSq(e, tower) > rangeSq) continue;
    const baseSq = distSq(e, BASE_CENTER);
    if (
      best === null ||
      baseSq < bestBaseSq ||
      (baseSq === bestBaseSq && e.id < best.id)
    ) {
      best = e;
      bestBaseSq = baseSq;
    }
  }
  return best;
}

function findClusterTarget(state: GameState, tower: Tower, range: number): Enemy | null {
  const rangeSq = range * range;
  const splashSq = (getTowerLevelDef('grenade', tower.level).splashRadius ?? 1.35) ** 2;
  let best: Enemy | null = null;
  let bestCount = -1;
  let bestBaseSq = Infinity;
  for (const e of state.enemies) {
    if (e.hp <= 0) continue;
    if (distSq(e, tower) > rangeSq) continue;
    let count = 0;
    for (const o of state.enemies) {
      if (o.hp <= 0) continue;
      if (distSq(e, o) <= splashSq) count += 1;
    }
    const baseSq = distSq(e, BASE_CENTER);
    const better =
      best === null ||
      count > bestCount ||
      (count === bestCount &&
        (baseSq < bestBaseSq || (baseSq === bestBaseSq && e.id < best.id)));
    if (better) {
      best = e;
      bestCount = count;
      bestBaseSq = baseSq;
    }
  }
  return best;
}

function updateTowers(
  state: GameState,
  runtime: CombatRuntime,
  dt: number,
  emit: (e: GameEvent) => void,
): void {
  const armoryMult = getTowerDamageMult(state.base.levels.armory);
  const overdriveBonus = ABILITY_DEFS.overdrive.fireRateBonus ?? 0;
  const overdriveMult = state.abilities.overdriveTimer > 0 ? 1 + overdriveBonus : 1;

  for (const tower of state.towers) {
    const def = getTowerLevelDef(tower.type, tower.level);
    let target: Enemy | null;

    if (tower.type === 'grenade') {
      target = findClusterTarget(state, tower, def.range);
      const newId = target ? target.id : null;
      if (newId !== tower.targetId) tower.targetId = newId;
    } else {
      const current = tower.targetId != null ? findEnemyById(state, tower.targetId) : undefined;
      if (current && current.hp > 0 && distSq(current, tower) <= def.range * def.range) {
        target = current;
      } else {
        target = findProgressTarget(state, tower, def.range);
      }
      const newId = target ? target.id : null;
      if (newId !== tower.targetId) {
        tower.targetId = newId;
        if (tower.type === 'mg') tower.ramp = 0;
      }
    }

    if (!target) {
      tower.cooldown = 0;
      continue;
    }

    tower.angle = Math.atan2(target.y - tower.y, target.x - tower.x);

    const rampMult =
      tower.type === 'mg' && tower.level === 4 && def.rampMax != null
        ? 1 + tower.ramp * def.rampMax
        : 1;
    tower.cooldown -= dt * overdriveMult * rampMult;
    if (tower.cooldown > EPS) continue;

    // Fire (at most one shot per tower per step).
    if (tower.type === 'pistol') {
      let dmg = def.damage * armoryMult;
      if (
        def.executeThreshold != null &&
        def.executeBonus != null &&
        target.hp <= target.maxHp * def.executeThreshold
      ) {
        dmg *= 1 + def.executeBonus;
      }
      emit({
        type: 'shot',
        towerId: tower.id,
        towerType: 'pistol',
        level: tower.level,
        fromX: tower.x,
        fromY: tower.y,
        toX: target.x,
        toY: target.y,
      });
      damageEnemy(state, target, dmg, 'pistol', emit, { runtime });
    } else if (tower.type === 'mg') {
      const dmg = def.damage * armoryMult;
      emit({
        type: 'shot',
        towerId: tower.id,
        towerType: 'mg',
        level: tower.level,
        fromX: tower.x,
        fromY: tower.y,
        toX: target.x,
        toY: target.y,
      });
      const opts: DamageOptions = { runtime };
      if (def.slowFactor != null && def.slowDuration != null && tower.level >= 3) {
        opts.slow = { factor: def.slowFactor, duration: def.slowDuration };
      }
      damageEnemy(state, target, dmg, 'mg', emit, opts);
      if (def.rampMax != null) {
        tower.ramp = Math.min(1, tower.ramp + MG_RAMP_PER_SHOT);
      }
    } else {
      // grenade: launch a fixed-target projectile.
      const id = state.nextId++;
      const projectile: Projectile = {
        id,
        kind: 'grenade',
        sourceTowerId: tower.id,
        towerLevel: tower.level,
        fromX: tower.x,
        fromY: tower.y,
        toX: target.x,
        toY: target.y,
        x: tower.x,
        y: tower.y,
        elapsed: 0,
        duration: GRENADE_FLIGHT_TIME,
      };
      state.projectiles.push(projectile);
      emit({
        type: 'grenadeLaunched',
        projectileId: id,
        fromX: tower.x,
        fromY: tower.y,
        toX: target.x,
        toY: target.y,
        duration: GRENADE_FLIGHT_TIME,
        level: tower.level,
      });
    }
    tower.cooldown = Math.max(0, tower.cooldown + def.interval);
  }
}

/* ------------------------------------------------------------------ */
/* Defenders                                                           */
/* ------------------------------------------------------------------ */

function updateDefenders(
  state: GameState,
  runtime: CombatRuntime,
  dt: number,
  emit: (e: GameEvent) => void,
): void {
  const count = getDefenderCount(state.base.levels);
  const survivorsMult = getDefenderDamageMult(state.base.levels.survivors);
  const overdriveBonus = ABILITY_DEFS.overdrive.fireRateBonus ?? 0;
  const overdriveMult = state.abilities.overdriveTimer > 0 ? 1 + overdriveBonus : 1;
  const rangeSq = DEFENDER_RANGE * DEFENDER_RANGE;

  for (let slot = 0; slot < count; slot += 1) {
    const anchor = DEFENDER_ANCHORS[slot];
    if (!anchor) break;
    let cd = runtime.defenderCooldowns[slot] ?? 0;
    // Overdrive speeds up fire rate (interval / 1.4) for towers and defenders alike.
    cd -= dt * overdriveMult;
    if (cd <= EPS) {
      let best: Enemy | null = null;
      let bestDistSq = Infinity;
      for (const e of state.enemies) {
        if (e.hp <= 0) continue;
        if (distSq(e, BASE_CENTER) > rangeSq) continue;
        const dsq = distSq(e, anchor);
        if (best === null || dsq < bestDistSq || (dsq === bestDistSq && e.id < best.id)) {
          best = e;
          bestDistSq = dsq;
        }
      }
      if (best) {
        const dmg = DEFENDER_BASE_DAMAGE * survivorsMult;
        emit({
          type: 'defenderShot',
          slot,
          fromX: anchor.x,
          fromY: anchor.y,
          toX: best.x,
          toY: best.y,
        });
        damageEnemy(state, best, dmg, 'defender', emit, { runtime });
        cd += DEFENDER_BASE_INTERVAL;
      } else {
        cd = 0;
      }
    }
    runtime.defenderCooldowns[slot] = cd;
  }
}

/* ------------------------------------------------------------------ */
/* Enemies                                                             */
/* ------------------------------------------------------------------ */

const BREACH_KEYS: Set<string> = new Set(BREACH_CELLS.map((c) => cellKey(c.x, c.y)));

function moveToward(enemy: Enemy, tx: number, ty: number, step: number): void {
  const dx = tx - enemy.x;
  const dy = ty - enemy.y;
  const d = Math.hypot(dx, dy);
  if (d <= step || d <= 0) {
    enemy.x = tx;
    enemy.y = ty;
    return;
  }
  enemy.x += (dx / d) * step;
  enemy.y += (dy / d) * step;
}

function breachEnemy(
  state: GameState,
  runtime: CombatRuntime,
  enemy: Enemy,
  emit: (e: GameEvent) => void,
): void {
  const damage = ENEMIES[enemy.type].breachDamage;
  state.base.hp = Math.max(0, state.base.hp - damage);
  state.stats.enemiesBreached += 1;
  if (state.waveRuntime) state.waveRuntime.breached += 1;
  emit({
    type: 'enemyBreached',
    enemyId: enemy.id,
    enemyType: enemy.type,
    x: enemy.x,
    y: enemy.y,
    damage,
    coreHp: state.base.hp,
  });
  removeEnemyFromState(state, runtime, enemy);
}

function destroyBarricade(
  state: GameState,
  runtime: CombatRuntime,
  barricade: Barricade,
  barricadeByCell: Map<string, Barricade>,
  emit: (e: GameEvent) => void,
): void {
  const idx = state.barricades.indexOf(barricade);
  if (idx >= 0) state.barricades.splice(idx, 1);
  barricadeByCell.delete(cellKey(barricade.cell.x, barricade.cell.y));
  state.stats.barricadesLost += 1;
  const brokenId = barricade.id;
  emit({
    type: 'barricadeBroken',
    id: brokenId,
    tier: barricade.tier,
    x: barricade.x,
    y: barricade.y,
  });
  for (const e of state.enemies) {
    if (e.attackBarricadeId === brokenId) {
      e.attackBarricadeId = null;
      e.attackTimer = 0;
      if (e.moveState === 'attacking') {
        e.moveState = e.stunTimer > 0 ? 'stunned' : 'moving';
      }
    }
  }
  runtime.rebuildFlow(state);
}

function nearestBreachCenter(enemy: Enemy): Vec2 | null {
  let best: Vec2 | null = null;
  let bestD = Infinity;
  for (const cell of BREACH_CELLS) {
    const cx = cell.x + 0.5;
    const cy = cell.y + 0.5;
    const d = Math.hypot(cx - enemy.x, cy - enemy.y);
    if (d < bestD) {
      bestD = d;
      best = { x: cx, y: cy };
    }
  }
  return best;
}

/**
 * Periodic screamer pulse. Runs for every living, non-stunned screamer
 * regardless of whether it has entered the grid yet (SPEC 8.1: every 6s;
 * 8.4: stun halts screaming and its countdown).
 */
function updateScreamer(
  state: GameState,
  runtime: CombatRuntime,
  enemy: Enemy,
  dt: number,
  emit: (e: GameEvent) => void,
): void {
  if (enemy.type !== 'screamer' || enemy.hp <= 0) return;
  const def = ENEMIES.screamer;
  const interval = def.screamInterval ?? 6;
  const radius = def.screamRadius ?? 2.6;
  const haste = def.screamHaste ?? 0.3;
  const duration = def.screamDuration ?? 2.5;
  let timer = runtime.screamerTimers.get(enemy.id) ?? interval;
  timer -= dt;
  if (timer <= EPS) {
    timer = interval;
    emit({ type: 'scream', enemyId: enemy.id, x: enemy.x, y: enemy.y, radius });
    for (const other of state.enemies) {
      if (other.hp <= 0) continue;
      if (Math.hypot(other.x - enemy.x, other.y - enemy.y) <= radius) {
        other.hasteFactor = Math.max(other.hasteFactor, haste);
        other.hasteTimer = Math.max(other.hasteTimer, duration);
      }
    }
  }
  runtime.screamerTimers.set(enemy.id, timer);
}

function updateEnemy(
  state: GameState,
  runtime: CombatRuntime,
  enemy: Enemy,
  dt: number,
  emit: (e: GameEvent) => void,
  barricadeByCell: Map<string, Barricade>,
): void {
  if (enemy.hp <= 0) return;

  // 1. Timers (tick even while stunned). Epsilon snapping avoids one-step
  // drift from floating-point dt accumulation.
  enemy.stunTimer = Math.max(0, enemy.stunTimer - dt);
  if (enemy.stunTimer <= EPS) enemy.stunTimer = 0;
  enemy.hitFlash = Math.max(0, enemy.hitFlash - dt);
  enemy.slowTimer = Math.max(0, enemy.slowTimer - dt);
  if (enemy.slowTimer <= EPS) {
    enemy.slowTimer = 0;
    enemy.slowFactor = 0;
  }
  enemy.hasteTimer = Math.max(0, enemy.hasteTimer - dt);
  if (enemy.hasteTimer <= EPS) {
    enemy.hasteTimer = 0;
    enemy.hasteFactor = 0;
  }

  // Derived state.
  enemy.enraged = computeEnraged(enemy);

  // 2. Stun: no movement, no barricade attack, no scream countdown.
  if (enemy.stunTimer > 0) {
    enemy.moveState = 'stunned';
    return;
  }

  const def = ENEMIES[enemy.type];
  const factor = getLimbSpeedFactor(enemy);
  const speed = Math.max(0, enemy.speed * factor);
  const step = speed * dt;

  // 3. Outside the grid: converge on the nearest entrance entry center.
  let cx = Math.floor(enemy.x);
  let cy = Math.floor(enemy.y);
  if (!isInsideGrid(cx, cy)) {
    let best: Vec2 | null = null;
    let bestD = Infinity;
    for (const entrance of MAP_ENTRANCES) {
      const d = Math.hypot(entrance.entryCenter.x - enemy.x, entrance.entryCenter.y - enemy.y);
      if (d < bestD) {
        bestD = d;
        best = entrance.entryCenter;
      }
    }
    if (best) moveToward(enemy, best.x, best.y, step);
    enemy.moveState = 'moving';
    enemy.attackBarricadeId = null;
    enemy.attackTimer = 0;
    // The scream timer still ticks while approaching from outside the grid, so the
    // first scream lands 6s after spawn instead of being delayed by the approach.
    updateScreamer(state, runtime, enemy, dt, emit);
    return;
  }

  // 4. Standing on a breach cell: walk to its center and breach.
  if (BREACH_KEYS.has(cellKey(cx, cy))) {
    const ccx = cx + 0.5;
    const ccy = cy + 0.5;
    const d = Math.hypot(ccx - enemy.x, ccy - enemy.y);
    const threshold = Math.max(0.08, step);
    if (d <= threshold) {
      breachEnemy(state, runtime, enemy, emit);
      return;
    }
    moveToward(enemy, ccx, ccy, step);
    const dAfter = Math.hypot(ccx - enemy.x, ccy - enemy.y);
    if (dAfter <= 0.1) {
      breachEnemy(state, runtime, enemy, emit);
      return;
    }
    enemy.moveState = 'moving';
    enemy.attackBarricadeId = null;
    enemy.attackTimer = 0;
    updateScreamer(state, runtime, enemy, dt, emit);
    return;
  }

  // 5. Follow the flow field.
  const flow = runtime.flowFields[enemy.type];
  const next = nextCell(flow, cx, cy);

  if (!next) {
    // Safety fallback: head straight for the nearest breach cell so enemies
    // never stall.
    const target = nearestBreachCenter(enemy);
    if (!target) return;
    const d = Math.hypot(target.x - enemy.x, target.y - enemy.y);
    if (d <= Math.max(0.1, step)) {
      moveToward(enemy, target.x, target.y, step);
      enemy.moveState = 'moving';
      enemy.attackBarricadeId = null;
      enemy.attackTimer = 0;
      breachEnemy(state, runtime, enemy, emit);
      return;
    }
    moveToward(enemy, target.x, target.y, step);
    const dAfter = Math.hypot(target.x - enemy.x, target.y - enemy.y);
    if (dAfter <= 0.1) {
      breachEnemy(state, runtime, enemy, emit);
      return;
    }
    enemy.moveState = 'moving';
    enemy.attackBarricadeId = null;
    enemy.attackTimer = 0;
    updateScreamer(state, runtime, enemy, dt, emit);
    return;
  }

  const nx = next.x + 0.5;
  const ny = next.y + 0.5;
  const barricade = barricadeByCell.get(cellKey(next.x, next.y)) ?? null;

  if (!barricade) {
    moveToward(enemy, nx, ny, step);
    enemy.moveState = 'moving';
    enemy.attackBarricadeId = null;
    enemy.attackTimer = 0;
  } else {
    const stopDist = 0.5 + enemy.radius;
    let d = Math.hypot(nx - enemy.x, ny - enemy.y);
    if (d > stopDist) {
      const moveAmt = Math.min(step, d - stopDist);
      if (moveAmt > 0) {
        const ux = (nx - enemy.x) / d;
        const uy = (ny - enemy.y) / d;
        enemy.x += ux * moveAmt;
        enemy.y += uy * moveAmt;
        d -= moveAmt;
      }
    }
    if (d <= stopDist + 0.02) {
      enemy.moveState = 'attacking';
      enemy.attackBarricadeId = barricade.id;
      enemy.attackTimer -= dt;
      if (enemy.attackTimer <= EPS) {
        // One hit per enemy per step at most.
        enemy.attackTimer = def.attackInterval;
        const damage = def.attackDamage * getLimbAttackFactor(enemy);
        barricade.hp -= damage;
        emit({
          type: 'barricadeHit',
          id: barricade.id,
          tier: barricade.tier,
          x: barricade.x,
          y: barricade.y,
        });
        if (barricade.hp <= 0) {
          destroyBarricade(state, runtime, barricade, barricadeByCell, emit);
        }
      }
    } else {
      enemy.moveState = 'moving';
      enemy.attackBarricadeId = null;
      enemy.attackTimer = 0;
    }
  }

  updateScreamer(state, runtime, enemy, dt, emit);
}

/* ------------------------------------------------------------------ */
/* Cleanup                                                             */
/* ------------------------------------------------------------------ */

function cleanup(
  state: GameState,
  runtime: CombatRuntime,
): void {
  // Drop stale transient map entries for enemies/zones that no longer exist.
  const enemyIds = new Set<number>();
  for (const e of state.enemies) enemyIds.add(e.id);
  for (const id of Array.from(runtime.rewardMultipliers.keys())) {
    if (!enemyIds.has(id)) runtime.rewardMultipliers.delete(id);
  }
  for (const id of Array.from(runtime.screamerTimers.keys())) {
    if (!enemyIds.has(id)) runtime.screamerTimers.delete(id);
  }
  const zoneIds = new Set<number>();
  for (const z of state.heatZones) zoneIds.add(z.id);
  for (const id of Array.from(runtime.zoneTickTimers.keys())) {
    if (!zoneIds.has(id)) runtime.zoneTickTimers.delete(id);
  }

  // Recompute burning for every remaining enemy.
  const zones = state.heatZones;
  for (const enemy of state.enemies) {
    let burning = false;
    for (const z of zones) {
      if (z.remaining > 0 && Math.hypot(enemy.x - z.x, enemy.y - z.y) <= z.radius) {
        burning = true;
        break;
      }
    }
    enemy.burning = burning;
  }
}

/* ------------------------------------------------------------------ */
/* Main step                                                           */
/* ------------------------------------------------------------------ */

export function stepCombat(
  state: GameState,
  runtime: CombatRuntime,
  dt: number,
  emit: (e: GameEvent) => void,
  rng: Rng,
): void {
  if (!(dt > 0)) return;

  // 1. Ability timers (cooldowns only tick during combat).
  const cd = state.abilities.cooldown;
  cd.flare = Math.max(0, cd.flare - dt);
  if (cd.flare <= EPS) cd.flare = 0;
  cd.overdrive = Math.max(0, cd.overdrive - dt);
  if (cd.overdrive <= EPS) cd.overdrive = 0;
  state.abilities.overdriveTimer = Math.max(0, state.abilities.overdriveTimer - dt);
  if (state.abilities.overdriveTimer <= EPS) state.abilities.overdriveTimer = 0;

  // 2. Wave spawning.
  const rt = state.waveRuntime;
  if (rt) {
    rt.elapsed += dt;
    rt.total = rt.entries.length;
    while (rt.nextIndex < rt.entries.length && rt.entries[rt.nextIndex].at <= rt.elapsed) {
      const entry = rt.entries[rt.nextIndex];
      rt.nextIndex += 1;
      spawnFromEntry(state, runtime, entry, rng);
    }
  }

  // 3. Heat zones.
  updateHeatZones(state, runtime, dt, emit);

  // 4. Projectiles.
  updateProjectiles(state, runtime, dt, emit);

  // 5. Towers.
  updateTowers(state, runtime, dt, emit);

  // 6. Defenders.
  updateDefenders(state, runtime, dt, emit);

  // 7. Enemies.
  const barricadeByCell = new Map<string, Barricade>();
  for (const b of state.barricades) barricadeByCell.set(cellKey(b.cell.x, b.cell.y), b);
  const roster = state.enemies.slice();
  for (const enemy of roster) {
    if (enemy.hp <= 0) continue;
    updateEnemy(state, runtime, enemy, dt, emit, barricadeByCell);
  }

  // 8. Cleanup.
  cleanup(state, runtime);
}
