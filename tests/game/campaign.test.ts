import { describe, expect, it } from 'vitest';
import { Game } from '../../src/game/game';
import {
  CAMPAIGN_WAVES,
  START_CORE_HP,
  START_SCRAP,
  getWaveClearReward,
} from '../../src/game/config';
import { isValidRunSave, loadRunSave, writeRunSave } from '../../src/game/save';
import { TOWER_PADS } from '../../src/game/map';
import { getTowerUpgradeCost } from '../../src/game/economy';
import { getWavePreview } from '../../src/game/waves';
import { playPrep, playWave, runCampaignBot } from './bot';
import type { BotRunResult } from './bot';
import type { StorageLike } from '../../src/game/save';
import type { CellCoord, GameEvent, TowerType } from '../../src/game/types';

class MemoryStorage implements StorageLike {
  private readonly map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.has(key) ? (this.map.get(key) as string) : null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
}

function eventsOfType<T extends GameEvent['type']>(
  events: readonly GameEvent[],
  type: T,
): Array<Extract<GameEvent, { type: T }>> {
  return events.filter((e): e is Extract<GameEvent, { type: T }> => e.type === type);
}

function phaseOf(game: Game): string {
  return game.state.phase;
}

function expectFiniteState(run: BotRunResult): void {
  const s = run.game.state;
  expect(Number.isFinite(s.scrap)).toBe(true);
  expect(Number.isFinite(s.base.hp)).toBe(true);
  expect(Number.isFinite(s.base.maxHp)).toBe(true);
  expect(Number.isFinite(s.totalTime)).toBe(true);
  expect(Number.isFinite(s.stats.kills)).toBe(true);
  expect(Number.isFinite(s.stats.scrapEarned)).toBe(true);
  expect(Number.isFinite(s.stats.timePlayed)).toBe(true);
  for (const t of s.towers) {
    expect(Number.isFinite(t.x) && Number.isFinite(t.y) && Number.isFinite(t.angle)).toBe(true);
    expect(Number.isFinite(t.ramp)).toBe(true);
  }
  for (const b of s.barricades) {
    expect(Number.isFinite(b.hp) && Number.isFinite(b.maxHp)).toBe(true);
    expect(b.hp).toBeGreaterThan(0);
    expect(b.hp).toBeLessThanOrEqual(b.maxHp + 1e-6);
  }
  for (const r of run.reports) {
    for (const value of [
      r.time,
      r.scrap,
      r.baseHp,
      r.baseMaxHp,
      r.kills,
      r.totalKills,
      r.breaches,
      r.barricadesLost,
      r.scrapEarned,
    ]) {
      expect(Number.isFinite(value), `report wave ${r.wave} finite`).toBe(true);
    }
  }
}

describe('campaign simulation (bot)', () => {
  it('clears campaign waves 1..12 without stalling on several seeds', () => {
    let barricadeLossesAcrossSeeds = 0;
    for (const seed of [1, 7, 2024]) {
      const run = runCampaignBot({ seed, endlessWaves: 0, maxSecondsPerWave: 120 });
      const s = run.game.state;
      expect(run.victory, `seed ${seed} victory`).toBe(true);
      expect(run.game.state.phase).toBe('victory');
      expect(run.game.state.wave).toBe(CAMPAIGN_WAVES);
      expect(run.reports).toHaveLength(CAMPAIGN_WAVES);
      expectFiniteState(run);

      for (let i = 0; i < run.reports.length; i += 1) {
        const r = run.reports[i];
        expect(r.wave).toBe(i + 1);
        expect(r.endless).toBe(false);
        expect(r.cleared, `seed ${seed} wave ${r.wave} cleared`).toBe(true);
        expect(r.endedPhase).toBe(i === CAMPAIGN_WAVES - 1 ? 'victory' : 'prep');
        expect(r.time).toBeGreaterThan(0);
        expect(r.time).toBeLessThanOrEqual(120);
        // No zero-progress stall: every wave finishes well before the cap.
        expect(r.time).toBeLessThan(60);
        expect(r.baseHp).toBeGreaterThan(0);
        expect(r.baseHp).toBeGreaterThanOrEqual(r.baseMaxHp * 0.25);
        expect(r.towers).toBeGreaterThan(0);
        expect(r.kills).toBeGreaterThan(0);
        // Boss waves emit two phase transitions (50% and 25% hp).
        if ([4, 8, 12].includes(r.wave)) {
          expect(r.bossPhases, `seed ${seed} wave ${r.wave} boss phases`).toBe(2);
        } else {
          expect(r.bossPhases).toBe(0);
        }
      }

      // Starting values were actually used (not a mutated/cheated state).
      expect(s.base.maxHp).toBeGreaterThanOrEqual(START_CORE_HP);
      expect(run.reports.reduce((sum, r) => sum + r.kills, 0)).toBe(s.stats.kills);
      expect(run.events.some((e) => e.type === 'defeat')).toBe(false);

      // The campaign leaves a mark: core damage and/or barricade losses occur,
      // and the bot still finishes with a comfortable core buffer.
      expect(run.reports.some((r) => r.breaches > 0 || r.barricadesLost > 0)).toBe(true);
      expect(run.reports.slice(4).some((r) => r.breaches > 0 || r.barricadesLost > 0)).toBe(true);
      expect(run.reports.some((r) => r.breaches > 0)).toBe(true);
      barricadeLossesAcrossSeeds += run.reports.reduce((sum, r) => sum + r.barricadesLost, 0);
      expect(s.base.hp).toBeLessThan(s.base.maxHp);
      expect(s.base.hp).toBeGreaterThanOrEqual(s.base.maxHp * 0.4);

      const starts = eventsOfType(run.events, 'waveStart');
      expect(starts.map((e) => e.wave)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
      for (const st of starts) {
        expect(st.isBoss).toBe([4, 8, 12].includes(st.wave));
        expect(st.total).toBe(getWavePreview(st.wave, false).total);
        expect(st.name).toBe(getWavePreview(st.wave, false).name);
      }

      const clears = eventsOfType(run.events, 'waveClear');
      expect(clears).toHaveLength(CAMPAIGN_WAVES);
      for (let w = 1; w <= CAMPAIGN_WAVES; w += 1) {
        const ev = clears[w - 1];
        expect(ev.wave).toBe(w);
        expect(ev.reward).toBe(getWaveClearReward(w));
        expect(ev.nextWave).toBe(w === CAMPAIGN_WAVES ? null : w + 1);
      }

      const victories = eventsOfType(run.events, 'victory');
      expect(victories).toEqual([{ type: 'victory', wave: 12 }]);
    }
    // Across seeds, late brutes also break through at least one barricade.
    expect(barricadeLossesAcrossSeeds).toBeGreaterThan(0);
  }, 60_000);

  it('is deterministic: the same seed produces identical reports, events and state', () => {
    const a = runCampaignBot({ seed: 7, endlessWaves: 0 });
    const b = runCampaignBot({ seed: 7, endlessWaves: 0 });
    expect(a.reports).toEqual(b.reports);
    expect(a.events).toEqual(b.events);
    expect(a.victory).toBe(true);
    expect(a.game.state).toEqual(b.game.state);
  }, 60_000);

  it('is not zero-effort: the bot builds structures, fights with all tower families and faces pressure', () => {
    const run = runCampaignBot({ seed: 1, endlessWaves: 0 });
    const events = run.events;

    expect(eventsOfType(events, 'towerBuilt').length).toBeGreaterThanOrEqual(4);
    expect(eventsOfType(events, 'towerUpgraded').length).toBeGreaterThanOrEqual(5);
    expect(eventsOfType(events, 'barricadeBuilt').length).toBeGreaterThanOrEqual(2);
    expect(eventsOfType(events, 'barricadeUpgraded').length).toBeGreaterThanOrEqual(2);
    expect(eventsOfType(events, 'baseUpgraded').length).toBeGreaterThanOrEqual(3);
    expect(new Set(eventsOfType(events, 'towerBuilt').map((e) => e.towerType))).toEqual(
      new Set(['pistol', 'mg', 'grenade']),
    );

    const shots = eventsOfType(events, 'shot');
    expect(shots.length).toBeGreaterThan(500);
    expect(shots.some((e) => e.towerType === 'pistol')).toBe(true);
    expect(shots.some((e) => e.towerType === 'mg')).toBe(true);
    expect(eventsOfType(events, 'defenderShot').length).toBeGreaterThan(0);
    expect(eventsOfType(events, 'grenadeLaunched').length).toBeGreaterThan(0);
    expect(eventsOfType(events, 'explosion').length).toBeGreaterThan(0);
    expect(eventsOfType(events, 'limbSevered').length).toBeGreaterThan(0);
    expect(eventsOfType(events, 'scream').length).toBeGreaterThan(0);

    const kills = eventsOfType(events, 'enemyKilled');
    expect(kills.length).toBe(run.game.state.stats.kills);
    const colossusKills = kills.filter((e) => e.enemyType === 'colossus');
    const colossusBreaches = eventsOfType(events, 'enemyBreached').filter(
      (e) => e.enemyType === 'colossus',
    );
    // Every boss is resolved (killed or, for a leaked wave-8 colossus, breaches the core);
    // the final and first bosses are killed outright.
    expect(colossusKills.length + colossusBreaches.length).toBe(3);
    expect(colossusKills.length).toBeGreaterThanOrEqual(2);
    const phases = eventsOfType(events, 'bossPhase');
    expect(phases.map((e) => e.phase).sort()).toEqual([2, 2, 2, 3, 3, 3]);

    // Abilities are actually used during combat.
    expect(eventsOfType(events, 'abilityFlare').length).toBeGreaterThanOrEqual(CAMPAIGN_WAVES);
    expect(eventsOfType(events, 'abilityOverdrive').length).toBeGreaterThanOrEqual(CAMPAIGN_WAVES);

    // Pressure existed: barricades took hits, needed repairs between waves,
    // late waves (8-12) contributed real hits, and enemies got through to the core.
    expect(eventsOfType(events, 'barricadeHit').length).toBeGreaterThan(0);
    expect(eventsOfType(events, 'repairAll').some((e) => e.cost > 0)).toBe(true);
    const breaches = eventsOfType(events, 'enemyBreached');
    expect(breaches.length).toBeGreaterThan(0);
    const lateHits: Record<number, number> = {};
    const lateBreachDamage: Record<number, number> = {};
    let currentWave = 0;
    for (const e of events) {
      if (e.type === 'waveStart') currentWave = e.wave;
      if (e.type === 'barricadeHit' && currentWave >= 8) {
        lateHits[currentWave] = (lateHits[currentWave] ?? 0) + 1;
      }
      if (e.type === 'enemyBreached' && currentWave >= 6) {
        lateBreachDamage[currentWave] = (lateBreachDamage[currentWave] ?? 0) + e.damage;
      }
    }
    expect(Object.values(lateHits).reduce((sum, n) => sum + n, 0)).toBeGreaterThan(0);
    expect(
      Object.values(lateBreachDamage).reduce((sum, n) => sum + n, 0),
      'late waves (6-12) breach the core at least once',
    ).toBeGreaterThan(0);

    // Strong bot outcome: it survives the campaign with a healthy base.
    const s = run.game.state;
    expect(s.base.hp).toBeGreaterThanOrEqual(s.base.maxHp * 0.25);
    expect(s.towers.length).toBeGreaterThanOrEqual(5);
    expect(s.barricades.length).toBeGreaterThanOrEqual(2);
    expect(s.scrap).toBeGreaterThanOrEqual(0);
  }, 60_000);

  it('continues into endless mode, clears wave 13 and reaches the wave 16 boss', () => {
    const run = runCampaignBot({ seed: 1, endlessWaves: 4 });
    const s = run.game.state;
    expect(run.victory).toBe(true);
    expect(run.reports).toHaveLength(16);
    expect(run.reports[11].endedPhase).toBe('victory');
    expect(run.endlessWaveReached).toBe(16);

    for (const r of run.reports.slice(12)) {
      expect(r.endless).toBe(true);
      expect(r.cleared).toBe(true);
      expect(r.endedPhase).toBe('prep');
      expect(r.baseHp).toBeGreaterThan(0);
      expect(r.time).toBeLessThan(60);
    }
    const w13 = run.reports[12];
    expect(w13.wave).toBe(13);
    expect(w13.bossPhases).toBe(0);
    const w16 = run.reports[15];
    expect(w16.wave).toBe(16);
    expect(w16.bossPhases).toBe(2);
    expect(getWavePreview(16, true).isBoss).toBe(true);

    expect(s.endless).toBe(true);
    expect(s.phase).toBe('prep');
    expect(s.wave).toBe(17);
    const wave17Save = run.game.toSave();
    expect(wave17Save).not.toBeNull();
    expect(isValidRunSave(wave17Save)).toBe(true);
    expect(wave17Save).toMatchObject({ wave: 17, endless: true });
    const wave17Restored = Game.fromSave(wave17Save!);
    expect(wave17Restored.state.phase).toBe('prep');
    expect(wave17Restored.state.wave).toBe(17);
    expect(wave17Restored.state.endless).toBe(true);
    const wave16Start = eventsOfType(run.events, 'waveStart').find((e) => e.wave === 16);
    expect(wave16Start?.isBoss).toBe(true);

    // Manual victory -> continueEndless() -> wave 13 prep -> save -> clear wave 13.
    const campaign = runCampaignBot({ seed: 2, endlessWaves: 0 });
    const game = campaign.game;
    expect(game.state.phase).toBe('victory');
    expect(game.toSave()).toBeNull();
    const cont = game.continueEndless();
    expect(cont.ok).toBe(true);
    expect(game.state.endless).toBe(true);
    expect(game.state.phase).toBe('prep');
    expect(game.state.wave).toBe(13);
    expect(game.getUpcomingWave()).toEqual(getWavePreview(13, true));

    const save = game.toSave();
    expect(save).not.toBeNull();
    expect(isValidRunSave(save)).toBe(true);
    expect(save!.endless).toBe(true);
    expect(save!.wave).toBe(13);
    const storage = new MemoryStorage();
    expect(writeRunSave(save!, storage)).toBe(true);
    const loaded = loadRunSave(storage);
    expect(loaded).toEqual(save);

    playPrep(game, 13);
    game.drainEvents();
    const res = playWave(game, 13);
    expect(res.cleared).toBe(true);
    expect(game.state.phase).toBe('prep');
    expect(game.state.wave).toBe(14);
    expect(game.state.endless).toBe(true);
    expect(game.getUpcomingWave()).toEqual(getWavePreview(14, true));
  }, 60_000);

  it('no-defense control run is defeated by real breaches within a few waves', () => {
    const game = Game.newGame(123);
    expect(game.state.scrap).toBe(START_SCRAP);
    const events: GameEvent[] = [];
    let wavesAttempted = 0;
    for (let w = 1; w <= 6 && phaseOf(game) === 'prep'; w += 1) {
      wavesAttempted = w;
      expect(game.state.wave).toBe(w);
      expect(game.startWave().ok).toBe(true);
      events.push(...game.drainEvents());
      let t = 0;
      while (phaseOf(game) === 'combat' && t < 120) {
        game.update(0.1);
        t += 0.1;
        events.push(...game.drainEvents());
      }
      if (phaseOf(game) === 'defeat') break;
    }

    expect(game.state.phase).toBe('defeat');
    expect(game.state.base.hp).toBe(0);
    expect(wavesAttempted).toBeLessThanOrEqual(6);
    expect(game.state.towers).toEqual([]);
    expect(game.state.barricades).toEqual([]);
    expect(game.toSave()).toBeNull();
    // Scrap was earned from kills/clear rewards but never spent.
    expect(game.state.scrap).toBeGreaterThan(START_SCRAP);
    expect(game.state.stats.kills).toBeGreaterThan(0);

    const breaches = eventsOfType(events, 'enemyBreached');
    expect(breaches.length).toBeGreaterThan(0);
    expect(breaches[breaches.length - 1].coreHp).toBe(0);
    expect(eventsOfType(events, 'waveClear').length).toBe(wavesAttempted - 1);
    const defeats = eventsOfType(events, 'defeat');
    expect(defeats).toEqual([
      { type: 'defeat', wave: wavesAttempted, kills: game.state.stats.kills },
    ]);

    // Defeat is terminal: further updates are no-ops.
    const timeAtDefeat = game.state.totalTime;
    const eventsBefore = events.length;
    game.update(10);
    expect(game.state.totalTime).toBe(timeAtDefeat);
    expect(game.drainEvents()).toEqual([]);
    expect(events.length).toBe(eventsBefore);
  }, 60_000);
});

/* ------------------------------------------------------------------ */
/* Extremes: minimal investment and no-tower builds must fail          */
/* ------------------------------------------------------------------ */

function runUntilDefeatOrVictory(seed: number, prep: (g: Game) => void): Game {
  const game = Game.newGame(seed);
  for (let w = 1; w <= CAMPAIGN_WAVES && phaseOf(game) === 'prep'; w += 1) {
    prep(game);
    game.drainEvents();
    const res = playWave(game, w);
    game.drainEvents();
    if (!res.cleared) break;
  }
  return game;
}

function prepSingleLv1Pistol(game: Game): void {
  if (game.state.towers.length === 0) {
    game.buildTower(TOWER_PADS[8].cell, 'pistol');
  }
}

const NO_TOWER_BARRICADE_ORDER: ReadonlyArray<CellCoord> = [
  { x: 10, y: 8 },
  { x: 12, y: 6 },
  { x: 11, y: 7 },
];

/** No towers: every scrap goes into fortify, survivors and chokepoint barricades. */
function prepNoTowerMaxDefense(game: Game): void {
  if (phaseOf(game) !== 'prep') return;
  const repair = game.getRepairCost();
  if (repair > 0 && game.state.scrap >= repair) game.repairAllBarricades();
  for (let i = 0; i < 32; i += 1) {
    const s = game.state;
    let acted = false;
    if (s.base.levels.fortify < 3 && game.upgradeBase('fortify').ok) {
      acted = true;
    } else if (s.base.levels.survivors < 3 && game.upgradeBase('survivors').ok) {
      acted = true;
    } else {
      const upgrading = s.barricades.find((b) => b.tier < 4);
      if (upgrading) {
        acted = game.upgradeBarricade(upgrading.id).ok;
      } else {
        const cell = NO_TOWER_BARRICADE_ORDER.find(
          (c) => s.barricades.every((b) => b.cell.x !== c.x || b.cell.y !== c.y),
        );
        if (cell) acted = game.placeBarricade(cell).ok;
      }
    }
    if (!acted) break;
  }
}

describe('balance — extremes still fail before wave 12', () => {
  it('a single Lv1 pistol with no further investment is defeated before wave 12', () => {
    for (const seed of [1, 7]) {
      const game = runUntilDefeatOrVictory(seed, prepSingleLv1Pistol);
      expect(phaseOf(game), `seed ${seed} minimal pistol`).toBe('defeat');
      expect(game.state.base.hp).toBe(0);
      expect(game.state.wave).toBeLessThan(CAMPAIGN_WAVES);
      expect(game.state.towers).toHaveLength(1);
      expect(game.state.towers[0].level).toBe(1);
    }
  }, 60_000);

  it('no-tower max fortify/survivors/barricades is defeated before wave 12', () => {
    for (const seed of [1, 7]) {
      const game = runUntilDefeatOrVictory(seed, prepNoTowerMaxDefense);
      expect(phaseOf(game), `seed ${seed} no-tower max defense`).toBe('defeat');
      expect(game.state.base.hp).toBe(0);
      expect(game.state.wave).toBeLessThan(CAMPAIGN_WAVES);
      expect(game.state.towers).toEqual([]);
      expect(
        game.state.base.levels.fortify + game.state.base.levels.survivors,
      ).toBeGreaterThan(0);
    }
  }, 60_000);
});

/* ------------------------------------------------------------------ */
/* Softer edge: a casual, suboptimal build should still have a chance  */
/* ------------------------------------------------------------------ */

const CASUAL_PLAN: ReadonlyArray<{ pad: number; type: TowerType }> = [
  { pad: 8, type: 'pistol' },
  { pad: 6, type: 'mg' },
  { pad: 5, type: 'pistol' },
  { pad: 3, type: 'pistol' },
  { pad: 2, type: 'grenade' },
  { pad: 7, type: 'mg' },
];

const CASUAL_CAPS: Record<TowerType, number> = { pistol: 4, mg: 4, grenade: 3 };

/** One deterministic prep action for the casual build (no barricades). */
function casualPrepStep(game: Game): boolean {
  const s = game.state;
  const next = CASUAL_PLAN.find((p) => !s.towers.some((t) => t.padIndex === p.pad));
  const upgradable = [...s.towers]
    .filter((t) => t.level < CASUAL_CAPS[t.type])
    .sort(
      (a, b) =>
        a.level - b.level ||
        (getTowerUpgradeCost(a.type, a.level) ?? 999) -
          (getTowerUpgradeCost(b.type, b.level) ?? 999),
    );
  const tryUpgrade = () => {
    for (const t of upgradable) {
      if (game.upgradeTower(t.id).ok) return true;
    }
    return false;
  };
  if (next) {
    const needArmory = next.type === 'mg' ? 1 : next.type === 'grenade' ? 2 : 0;
    if (s.base.levels.armory < needArmory && game.upgradeBase('armory').ok) return true;
    if (game.buildTower(TOWER_PADS[next.pad].cell, next.type).ok) return true;
    // If the next pad is unaffordable, spend on a tower upgrade instead of idling.
    if (tryUpgrade()) return true;
  } else if (tryUpgrade()) {
    return true;
  }
  if (s.base.levels.survivors < 3 && game.upgradeBase('survivors').ok) return true;
  if (s.base.levels.armory < 3 && s.towers.length >= 3 && game.upgradeBase('armory').ok) return true;
  if (s.base.levels.fortify < 3 && game.upgradeBase('fortify').ok) return true;
  return false;
}

describe('balance — softer edge', () => {
  it('a casual no-barricade 6-pad build still clears waves 1..12 with the base alive', () => {
    const game = Game.newGame(1);
    for (let w = 1; w <= CAMPAIGN_WAVES; w += 1) {
      expect(phaseOf(game)).toBe('prep');
      expect(game.state.wave).toBe(w);
      for (let i = 0; i < 64; i += 1) {
        if (!casualPrepStep(game)) break;
      }
      game.drainEvents();
      const res = playWave(game, w);
      expect(res.cleared, `casual build wave ${w}`).toBe(true);
      game.drainEvents();
    }
    expect(game.state.phase).toBe('victory');
    expect(game.state.barricades).toEqual([]);
    expect(game.state.towers).toHaveLength(6);
    expect(game.state.base.hp).toBeGreaterThan(0);
    expect(game.state.base.hp).toBeGreaterThanOrEqual(game.state.base.maxHp * 0.4);
  }, 60_000);
});
