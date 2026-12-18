/**
 * Deterministic headless bot for 잔열: AFTERHEAT.
 *
 * The bot plays through the public `Game` API only (plus read-only inspection of
 * `game.state`). It never mutates state directly and uses no randomness or wall
 * clock, so the same seed always produces the same run.
 *
 * Prep policy (see `nextGoal`):
 *  - Repair all damaged barricades first whenever affordable.
 *  - Spend scrap in a readable, fixed priority order: a pistol covering the
 *    southern lane, Armory Lv1 → MG on the pad closest to the base, a second
 *    pistol, Survivors Lv1 → MG Lv2 → two barricades on the base chokepoints
 *    (10,8) and (12,6), then more MGs / Armory Lv2 / grenade / upgrades.
 *  - Goals are bought strictly in order; if the next goal is unaffordable the
 *    bot saves instead of buying low-value filler.
 *
 * Combat policy (see `playWave`):
 *  - Steps `game.update(dt)` at a fixed dt, draining events.
 *  - Overdrive when 4+ enemies are alive, a boss is alive, or 2+ enemies are
 *    close to the base.
 *  - Flare on the densest 2.3-radius cluster (3+ enemies, or a boss with
 *    company / near the base).
 */
import { Game } from '../../src/game/game';
import {
  ABILITY_DEFS,
  BASE_CENTER,
  CAMPAIGN_WAVES,
  ENEMIES,
} from '../../src/game/config';
import {
  getBarricadeUpgradeCost,
  getBaseUpgradeCost,
  getTowerBuildCost,
  getTowerUpgradeCost,
} from '../../src/game/economy';
import { TOWER_PADS, cellKey } from '../../src/game/map';
import type {
  ActionResult,
  CellCoord,
  GameEvent,
  GamePhase,
  TowerLevel,
  TowerType,
} from '../../src/game/types';

/** Phase accessor that does not narrow across mutating Game method calls. */
function currentPhase(game: Game): GamePhase {
  return game.state.phase;
}

export const BOT_DEFAULT_DT = 1 / 30;
export const BOT_DEFAULT_MAX_SECONDS_PER_WAVE = 240;

export interface BotOptions {
  /** Seed for a fresh run (ignored when `game` is provided). */
  seed?: number;
  /** Safety cap for a single wave in simulated seconds; exceeding it is a stall. */
  maxSecondsPerWave?: number;
  /** Simulation step in seconds. */
  dt?: number;
  /** How many endless waves to attempt after victory (default 4 → waves 13..16). */
  endlessWaves?: number;
  /** Optional pre-built game (e.g. a restored save) to continue from. */
  game?: Game;
  /** Set false to stop after victory without entering endless mode. */
  enterEndless?: boolean;
}

export interface BotWaveReport {
  wave: number;
  endless: boolean;
  cleared: boolean;
  endedPhase: string;
  /** Simulated seconds spent inside the combat phase of this wave. */
  time: number;
  /** Scrap at the end of the wave (after clear reward, before next prep). */
  scrap: number;
  baseHp: number;
  baseMaxHp: number;
  barricades: number;
  towers: number;
  /** Enemies killed during this wave. */
  kills: number;
  totalKills: number;
  /** Enemies that reached the base during this wave. */
  breaches: number;
  /** Barricades destroyed during this wave. */
  barricadesLost: number;
  /** Scrap earned during this wave (kill rewards + clear reward). */
  scrapEarned: number;
  /** Number of bossPhase events emitted during this wave. */
  bossPhases: number;
}

export interface BotRunResult {
  game: Game;
  reports: BotWaveReport[];
  events: GameEvent[];
  victory: boolean;
  /** Highest endless wave number cleared (undefined when none was cleared). */
  endlessWaveReached?: number;
}

type Goal = { id: string; cost: number; run: () => ActionResult };

/* ------------------------------------------------------------------ */
/* Prep helpers                                                        */
/* ------------------------------------------------------------------ */

function padCell(padIndex: number): CellCoord {
  return TOWER_PADS[padIndex].cell;
}

function towerAtPad(game: Game, padIndex: number) {
  return game.state.towers.find((t) => t.padIndex === padIndex);
}

function goalBuildTower(game: Game, padIndex: number, type: TowerType): Goal | null {
  if (towerAtPad(game, padIndex)) return null;
  return {
    id: `build:${type}@${padIndex}`,
    cost: getTowerBuildCost(type),
    run: () => game.buildTower(padCell(padIndex), type),
  };
}

function goalUpgradeTower(game: Game, padIndex: number, minLevel: TowerLevel): Goal | null {
  const tower = towerAtPad(game, padIndex);
  if (!tower || tower.level >= minLevel) return null;
  return {
    id: `upgrade:${tower.type}@${padIndex}:L${tower.level + 1}`,
    cost: getTowerUpgradeCost(tower.type, tower.level) ?? 0,
    run: () => game.upgradeTower(tower.id),
  };
}

function goalBase(game: Game, track: 'fortify' | 'armory' | 'survivors', minLevel: number): Goal | null {
  const level = game.state.base.levels[track];
  if (level >= minLevel) return null;
  return {
    id: `base:${track}:L${level + 1}`,
    cost: getBaseUpgradeCost(track, level) ?? 0,
    run: () => game.upgradeBase(track),
  };
}

function goalBarricade(game: Game, cell: CellCoord, minTier: number): Goal | null {
  const existing = game.getBarricadeAt(cell);
  if (existing) {
    if (existing.tier >= minTier) return null;
    return {
      id: `upgrade:barricade(${cell.x},${cell.y}):T${existing.tier + 1}`,
      cost: getBarricadeUpgradeCost(existing.tier) ?? 0,
      run: () => game.upgradeBarricade(existing.id),
    };
  }
  // Only build on a cell the game reports as a structurally valid, empty road cell.
  const valid = game.getValidCells('barricade').some((c) => c.x === cell.x && c.y === cell.y);
  if (!valid) return null;
  return {
    id: `build:barricade(${cell.x},${cell.y})`,
    cost: 20,
    run: () => game.placeBarricade(cell),
  };
}

/** Base-chokepoint barricades: south lane (10,8) and east lane (12,6). */
export const BOT_BARRICADES: readonly CellCoord[] = [
  { x: 10, y: 8 },
  { x: 12, y: 6 },
];

/**
 * Ordered spending plan. Every entry that is still incomplete is a candidate;
 * the first one is the current goal. If it is unaffordable the bot saves.
 * `wave` and the upcoming-wave preview can raise/lower specific goals.
 */
function nextGoal(game: Game, wave: number): Goal | null {
  const preview = game.getUpcomingWave();
  // Boss waves / brute packs smash barricades, so invest in thicker tiers earlier.
  const heavy = preview.isBoss || preview.items.some((i) => i.type === 'brute' && i.count >= 2);
  // Large or maimed-heavy waves are worth upgrading AoE (grenade) firepower for.
  const horde =
    preview.total >= 30 || preview.items.some((i) => i.maimed >= 8);
  const barricadeTier = heavy || wave >= 8 ? 3 : 2;
  const grenadeTier = horde ? 3 : 2;

  const goals: Array<Goal | null> = [
    // --- Core early setup ------------------------------------------------
    goalBuildTower(game, 6, 'pistol'), // 60  (7,6) covers the southern lane and base
    goalBase(game, 'armory', 1), // 90  unlocks the MG
    goalBuildTower(game, 8, 'mg'), // 140 (9,7) closest pad to the base
    goalBuildTower(game, 5, 'pistol'), // 60  (8,4) central coverage
    goalBase(game, 'survivors', 1), // 70  3rd defender
    goalUpgradeTower(game, 8, 2), // 110 MG L2

    // --- Chokepoint barricades -------------------------------------------
    // Walkers/runners detour into the col-10 funnel; brutes/bosses smash
    // through these while under fire from the base cluster.
    goalBarricade(game, BOT_BARRICADES[0], barricadeTier),
    goalBarricade(game, BOT_BARRICADES[1], barricadeTier),

    // --- Mid-game firepower ---------------------------------------------
    goalUpgradeTower(game, 5, 2), // 50
    goalBuildTower(game, 3, 'mg'), // 140 (11,2) eastern lane
    goalBase(game, 'armory', 2), // 180 unlocks the grenade launcher
    goalBuildTower(game, 2, 'grenade'), // 260 (9,2) covers the funnel and upper lane
    goalUpgradeTower(game, 6, 2), // 50
    goalUpgradeTower(game, 8, 3), // 200 MG L3 suppression
    goalUpgradeTower(game, 5, 3), // 100
    goalUpgradeTower(game, 3, 2), // 110
    goalBase(game, 'survivors', 2), // 140 4th defender + damage
    goalBuildTower(game, 7, 'mg'), // 140 (5,7) southern lane
    goalUpgradeTower(game, 2, grenadeTier), // 190 / 340 AoE, residual heat zone
    goalUpgradeTower(game, 8, 4), // 340 MG L4 ramp
    goalUpgradeTower(game, 3, 3), // 200
    goalBase(game, 'armory', 3), // 300 +15% all tower damage
    goalUpgradeTower(game, 2, 3), // 340 (if skipped above)
    goalBarricade(game, BOT_BARRICADES[0], 4),
    goalBarricade(game, BOT_BARRICADES[1], 4),

    // --- Late-game maxing ------------------------------------------------
    goalUpgradeTower(game, 6, 3), // 100
    goalUpgradeTower(game, 5, 4), // 180
    goalBase(game, 'survivors', 3), // 240 5th defender
    goalUpgradeTower(game, 7, 2), // 110
    goalUpgradeTower(game, 3, 4), // 340
    goalUpgradeTower(game, 2, 4), // 560 L4 chain explosions
    goalUpgradeTower(game, 6, 4), // 180
    goalBase(game, 'fortify', 1), // 80 tougher core + barricades
    goalUpgradeTower(game, 7, 3), // 200
    goalBuildTower(game, 1, 'pistol'), // 60
    goalUpgradeTower(game, 7, 4), // 340
    goalUpgradeTower(game, 1, 2), // 50
    goalBase(game, 'fortify', 3), // 160 + 260
    goalUpgradeTower(game, 1, 4), // 100 + 180
  ];

  for (const goal of goals) {
    if (goal) return goal;
  }
  return null;
}

/**
 * Prep phase: repair first, then buy the next affordable goal in plan order.
 * Stops (saving scrap) when the next goal is unaffordable or the plan is done.
 */
export function playPrep(game: Game, wave: number = game.state.wave): void {
  if (currentPhase(game) !== 'prep') return;

  const repairCost = game.getRepairCost();
  if (repairCost > 0 && game.state.scrap >= repairCost) {
    game.repairAllBarricades();
  }

  for (let i = 0; i < 64; i += 1) {
    const goal = nextGoal(game, wave);
    if (!goal) break;
    if (game.state.scrap < goal.cost) break;
    const result = goal.run();
    if (!result.ok) break;
  }
}

/* ------------------------------------------------------------------ */
/* Combat helpers                                                      */
/* ------------------------------------------------------------------ */

function maybeUseAbilities(game: Game, events: GameEvent[]): void {
  const s = game.state;
  if (s.phase !== 'combat' || s.enemies.length === 0) return;

  // Overdrive: dense packs, bosses, or a small group closing on the base.
  if (s.abilities.cooldown.overdrive <= 0) {
    const bossAlive = s.enemies.some((e) => ENEMIES[e.type].isBoss);
    const nearBase = s.enemies.some(
      (e) => Math.hypot(e.x - BASE_CENTER.x, e.y - BASE_CENTER.y) <= 4,
    );
    if (s.enemies.length >= 4 || bossAlive || (s.enemies.length >= 2 && nearBase)) {
      const res = game.useAbility('overdrive');
      const ev = game.drainEvents();
      events.push(...ev);
      void res;
    }
  }

  // Flare: stun the best cluster within the 2.3-tile radius.
  if (s.abilities.cooldown.flare <= 0 && s.enemies.length > 0) {
    const radius = ABILITY_DEFS.flare.radius ?? 2.3;
    const radiusSq = radius * radius;
    let best: { id: number; x: number; y: number; count: number; score: number; baseDist: number } | null = null;
    for (const candidate of s.enemies) {
      let count = 0;
      let score = 0;
      let hasBoss = false;
      for (const other of s.enemies) {
        const dx = other.x - candidate.x;
        const dy = other.y - candidate.y;
        if (dx * dx + dy * dy > radiusSq) continue;
        count += 1;
        const boss = ENEMIES[other.type].isBoss;
        if (boss) hasBoss = true;
        score += boss ? 2.5 : 1;
      }
      const baseDist = Math.hypot(candidate.x - BASE_CENTER.x, candidate.y - BASE_CENTER.y);
      // Slightly favour clusters that are closer to the base.
      if (baseDist <= 5) score += 0.5;
      if (hasBoss) score += 0.25;
      const better =
        best === null ||
        score > best.score ||
        (score === best.score && baseDist < best.baseDist) ||
        (score === best.score && baseDist === best.baseDist && candidate.id < best.id);
      if (better) {
        best = { id: candidate.id, x: candidate.x, y: candidate.y, count, score, baseDist };
      }
    }
    if (best) {
      const hasBossInRadius = s.enemies.some(
        (e) =>
          ENEMIES[e.type].isBoss &&
          Math.hypot(e.x - best!.x, e.y - best!.y) <= radius,
      );
      const worthIt =
        best.count >= 3 ||
        (hasBossInRadius && (best.count >= 2 || best.baseDist <= 4.5)) ||
        (best.count >= 2 && best.baseDist <= 4);
      if (worthIt) {
        game.useAbility('flare', { x: best.x, y: best.y });
        events.push(...game.drainEvents());
      }
    }
  }
}

/**
 * Plays one wave to completion (or until `maxSeconds` elapses = stall) using
 * the bot's combat policy. If the game is in prep, the wave is started first.
 * Returns every event emitted from `startWave` until the wave ends.
 */
export function playWave(
  game: Game,
  wave: number,
  maxSeconds: number = BOT_DEFAULT_MAX_SECONDS_PER_WAVE,
  dt: number = BOT_DEFAULT_DT,
): { cleared: boolean; events: GameEvent[] } {
  const events: GameEvent[] = [];
  if (currentPhase(game) === 'prep') {
    void wave;
    const started = game.startWave();
    events.push(...game.drainEvents());
    if (!started.ok) return { cleared: false, events };
  } else if (currentPhase(game) !== 'combat') {
    return { cleared: false, events: game.drainEvents() };
  }

  let elapsed = 0;
  while (currentPhase(game) === 'combat' && elapsed < maxSeconds - 1e-9) {
    maybeUseAbilities(game, events);
    game.update(dt);
    elapsed += dt;
    events.push(...game.drainEvents());
  }

  const phase = currentPhase(game);
  const cleared = phase === 'victory' || phase === 'prep';
  return { cleared, events };
}

/* ------------------------------------------------------------------ */
/* Campaign simulation                                                 */
/* ------------------------------------------------------------------ */

/**
 * Runs the full campaign (waves 1..12) and, after victory, optionally enters
 * endless mode and attempts up to `endlessWaves` extra waves (13, 14, ...).
 */
export function runCampaignBot(opts: BotOptions = {}): BotRunResult {
  const seed = opts.seed ?? 1;
  const maxSeconds = opts.maxSecondsPerWave ?? BOT_DEFAULT_MAX_SECONDS_PER_WAVE;
  const dt = opts.dt ?? BOT_DEFAULT_DT;
  const endlessWaves = opts.endlessWaves ?? 4;
  const enterEndless = opts.enterEndless ?? true;
  const game = opts.game ?? Game.newGame(seed);

  const reports: BotWaveReport[] = [];
  const events: GameEvent[] = [];
  let endlessWaveReached: number | undefined;

  const runOneWave = (): BotWaveReport | null => {
    if (currentPhase(game) !== 'prep') return null;
    const wave = game.state.wave;
    const endless = game.state.endless;
    playPrep(game, wave);
    events.push(...game.drainEvents());

    const before = {
      kills: game.state.stats.kills,
      breaches: game.state.stats.enemiesBreached,
      lost: game.state.stats.barricadesLost,
      scrapEarned: game.state.stats.scrapEarned,
      time: game.state.totalTime,
    };
    const result = playWave(game, wave, maxSeconds, dt);
    events.push(...result.events);
    const report: BotWaveReport = {
      wave,
      endless,
      cleared: result.cleared,
      endedPhase: game.state.phase,
      time: game.state.totalTime - before.time,
      scrap: game.state.scrap,
      baseHp: game.state.base.hp,
      baseMaxHp: game.state.base.maxHp,
      barricades: game.state.barricades.length,
      towers: game.state.towers.length,
      kills: game.state.stats.kills - before.kills,
      totalKills: game.state.stats.kills,
      breaches: game.state.stats.enemiesBreached - before.breaches,
      barricadesLost: game.state.stats.barricadesLost - before.lost,
      scrapEarned: game.state.stats.scrapEarned - before.scrapEarned,
      bossPhases: result.events.filter((e) => e.type === 'bossPhase').length,
    };
    reports.push(report);
    return report;
  };

  // Campaign waves 1..12.
  while (currentPhase(game) === 'prep' && !game.state.endless && game.state.wave <= CAMPAIGN_WAVES) {
    const report = runOneWave();
    if (!report || !report.cleared) return { game, reports, events, victory: false, endlessWaveReached };
  }

  const victory = currentPhase(game) === 'victory' && !game.state.endless;
  if (!victory || !enterEndless || endlessWaves <= 0) {
    return { game, reports, events, victory, endlessWaveReached };
  }

  const cont = game.continueEndless();
  events.push(...game.drainEvents());
  if (!cont.ok) return { game, reports, events, victory, endlessWaveReached };

  const lastEndlessWave = CAMPAIGN_WAVES + endlessWaves;
  while (currentPhase(game) === 'prep' && game.state.endless && game.state.wave <= lastEndlessWave) {
    const report = runOneWave();
    if (!report) break;
    if (report.cleared) {
      endlessWaveReached = report.wave;
    } else {
      break;
    }
  }

  return { game, reports, events, victory, endlessWaveReached };
}
