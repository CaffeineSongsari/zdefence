import { describe, expect, it } from 'vitest';
import { Game } from '../../src/game/game';
import {
  ABILITY_DEFS,
  CAMPAIGN_WAVES,
  ENEMIES,
  GRID_H,
  GRID_W,
  START_SCRAP,
  getWaveClearReward,
} from '../../src/game/config';
import { MAP_ENTRANCES, TOWER_PADS } from '../../src/game/map';
import {
  clearRunSave,
  isValidRunSave,
  loadRunSave,
  writeRunSave,
  type StorageLike,
} from '../../src/game/save';
import { getWavePreview } from '../../src/game/waves';
import { playPrep, playWave, runCampaignBot } from './bot';
import type { CellCoord, Enemy, GameEvent, GamePhase, RunSaveV1 } from '../../src/game/types';

function phaseOf(game: Game): GamePhase {
  return game.state.phase;
}

type EventOf<T extends GameEvent['type']> = Extract<GameEvent, { type: T }>;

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
): Array<EventOf<T>> {
  return events.filter((e): e is EventOf<T> => e.type === type);
}

const BARRICADE_BREAK_CELLS: readonly CellCoord[] = [
  { x: 10, y: 8 },
  { x: 12, y: 6 },
  { x: 11, y: 7 },
];

/**
 * Scripted no-tower wave 1 with three tier-1 barricades at the base chokepoints.
 * With all three lanes blocked, walker flow prefers smashing (12,6) and (10,8)
 * over the long detour; defenders still fire from the base.
 */
function runBarricadeBreakScenario() {
  const game = Game.newGame(101);
  for (const cell of BARRICADE_BREAK_CELLS) {
    expect(game.placeBarricade(cell).ok).toBe(true);
  }
  const prepEvents = game.drainEvents();
  const previewWithBarricades = game.getPathPreview();
  expect(previewWithBarricades.breachCells).toContainEqual({ x: 12, y: 6 });
  expect(game.startWave().ok).toBe(true);
  const events: GameEvent[] = [...prepEvents, ...game.drainEvents()];

  let broken: EventOf<'barricadeBroken'> | null = null;
  let attackers: number[] = [];
  const positionsAtBreak = new Map<number, { x: number; y: number }>();
  const movedAfterBreak: number[] = [];
  let stepsSinceBreak = -1;

  for (let i = 0; i < 3600 && game.state.phase === 'combat'; i += 1) {
    const snapshot = game.state.enemies.map((e) => ({
      id: e.id,
      attack: e.attackBarricadeId,
    }));
    game.update(1 / 60);
    const evs = game.drainEvents();
    events.push(...evs);
    for (const e of evs) {
      if (e.type === 'barricadeBroken' && broken === null) {
        broken = e;
        attackers = snapshot.filter((s) => s.attack === e.id).map((s) => s.id);
        for (const id of attackers) {
          const enemy = game.state.enemies.find((x) => x.id === id);
          if (enemy) positionsAtBreak.set(id, { x: enemy.x, y: enemy.y });
        }
        stepsSinceBreak = 0;
      }
    }
    if (stepsSinceBreak >= 0 && broken !== null) {
      stepsSinceBreak += 1;
      if (stepsSinceBreak === 18) {
        // 0.3s after the break, surviving attackers should have moved on.
        for (const [id, pos] of positionsAtBreak) {
          const enemy = game.state.enemies.find((x) => x.id === id);
          if (enemy && Math.hypot(enemy.x - pos.x, enemy.y - pos.y) > 0.1) {
            movedAfterBreak.push(id);
          }
        }
      }
    }
  }

  return { game, events, broken, attackers, movedAfterBreak, previewWithBarricades };
}

function runNoDefenseUntilDefeat(): { game: Game; events: GameEvent[] } {
  const game = Game.newGame(123);
  const events: GameEvent[] = [];
  for (let w = 1; w <= 6 && phaseOf(game) === 'prep'; w += 1) {
    game.startWave();
    events.push(...game.drainEvents());
    let t = 0;
    while (phaseOf(game) === 'combat' && t < 120) {
      game.update(0.1);
      t += 0.1;
      events.push(...game.drainEvents());
    }
    if (phaseOf(game) === 'defeat') break;
  }
  return { game, events };
}

describe('integration — events and real combat through the Game API', () => {
  it('emits every GameEvent type and every combat damage kind at least once', () => {
    const seenTypes = new Set<GameEvent['type']>();
    const damageKinds = new Set<string>();
    const explosionKinds = new Set<string>();
    const shotTowerTypes = new Set<string>();
    const killedKinds = new Set<string>();
    const record = (events: readonly GameEvent[]) => {
      for (const e of events) {
        seenTypes.add(e.type);
        if (e.type === 'damage') damageKinds.add(e.kind);
        if (e.type === 'explosion') explosionKinds.add(e.kind);
        if (e.type === 'shot') shotTowerTypes.add(e.towerType);
        if (e.type === 'enemyKilled') killedKinds.add(e.kind);
      }
    };

    // 1) Full bot campaign + endless waves (combat events, all damage kinds,
    //    grenade + chain explosions, boss phases, screams, repairs...).
    const run = runCampaignBot({ seed: 1, endlessWaves: 4 });
    expect(run.victory).toBe(true);
    record(run.events);

    // 2) Prep-phase build / upgrade / sell events (the bot never sells).
    const prep = Game.newGame(11);
    const cell = prep.getValidCells('barricade')[0];
    expect(prep.placeBarricade(cell).ok).toBe(true);
    expect(prep.upgradeBarricade(prep.getBarricadeAt(cell)!.id).ok).toBe(true);
    expect(prep.sellBarricade(prep.getBarricadeAt(cell)!.id).ok).toBe(true);
    const pad = TOWER_PADS[0].cell;
    expect(prep.buildTower(pad, 'pistol').ok).toBe(true);
    expect(prep.upgradeTower(prep.getTowerAt(pad)!.id).ok).toBe(true);
    expect(prep.sellTower(prep.getTowerAt(pad)!.id).ok).toBe(true);
    record(prep.drainEvents());

    // 3) Barricade break / breach scenario.
    const breakScenario = runBarricadeBreakScenario();
    record(breakScenario.events);

    // 4) No-defense control run.
    const defeatRun = runNoDefenseUntilDefeat();
    record(defeatRun.events);

    const expectedTypes: readonly GameEvent['type'][] = [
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
    for (const type of expectedTypes) {
      expect(seenTypes.has(type), `missing GameEvent type: ${type}`).toBe(true);
    }

    expect(damageKinds).toEqual(
      new Set(['pistol', 'mg', 'grenade', 'chain', 'residual', 'defender']),
    );
    // Flare applies no damage per spec.
    expect(damageKinds.has('flare')).toBe(false);
    expect(explosionKinds).toEqual(new Set(['grenade', 'chain']));
    expect([...shotTowerTypes].sort()).toEqual(['mg', 'pistol']);
    for (const kind of ['pistol', 'mg', 'grenade', 'chain', 'residual', 'defender']) {
      expect(killedKinds.has(kind), `missing enemyKilled kind ${kind}`).toBe(true);
    }

    const phases = eventsOfType(run.events, 'bossPhase').map((e) => e.phase);
    expect(phases).toContain(2);
    expect(phases).toContain(3);
    const flares = eventsOfType(run.events, 'abilityFlare');
    expect(flares.every((e) => e.radius === ABILITY_DEFS.flare.radius && e.stunDuration === 2.5)).toBe(true);
    const overdrives = eventsOfType(run.events, 'abilityOverdrive');
    expect(overdrives.every((e) => e.duration === ABILITY_DEFS.overdrive.duration)).toBe(true);
  }, 60_000);

  it('pistol tower kills spawning enemies that move along the route and pays rewards', () => {
    const game = Game.newGame(101);
    playPrep(game, 1);
    const prepEvents = game.drainEvents();
    expect(prepEvents.some((e) => e.type === 'towerBuilt' && e.towerType === 'pistol')).toBe(true);
    expect(game.state.towers).toHaveLength(1);
    expect(game.state.towers[0].type).toBe('pistol');
    const scrapAfterPrep = game.state.scrap;
    expect(scrapAfterPrep).toBeLessThan(START_SCRAP);

    expect(game.startWave().ok).toBe(true);
    game.drainEvents();
    const waveEvents: GameEvent[] = [];

    // Wait for the first spawn.
    for (let i = 0; i < 200 && game.state.enemies.length === 0; i += 1) {
      game.update(1 / 60);
      waveEvents.push(...game.drainEvents());
    }
    expect(game.state.enemies.length).toBeGreaterThan(0);
    const first = game.state.enemies[0];
    const startPos = { x: first.x, y: first.y };
    expect(Number.isFinite(first.x) && Number.isFinite(first.y)).toBe(true);

    // 0.5s later the same enemy has visibly moved (positions change every step).
    for (let i = 0; i < 30; i += 1) {
      game.update(1 / 60);
      waveEvents.push(...game.drainEvents());
    }
    const stillThere = game.state.enemies.find((e) => e.id === first.id);
    expect(stillThere).toBeDefined();
    expect(Math.hypot(stillThere!.x - startPos.x, stillThere!.y - startPos.y)).toBeGreaterThan(0.2);
    const prev = { x: stillThere!.x, y: stillThere!.y };
    game.update(1 / 60);
    waveEvents.push(...game.drainEvents());
    const nextPos = game.state.enemies.find((e) => e.id === first.id)!;
    expect(Math.hypot(nextPos.x - prev.x, nextPos.y - prev.y)).toBeGreaterThan(0);

    // Play out the rest of the wave.
    for (let i = 0; i < 3600 && game.state.phase === 'combat'; i += 1) {
      game.update(1 / 60);
      waveEvents.push(...game.drainEvents());
    }
    expect(game.state.phase).toBe('prep');
    expect(game.state.wave).toBe(2);

    const shots = eventsOfType(waveEvents, 'shot');
    expect(shots.length).toBeGreaterThan(0);
    expect(shots.every((e) => e.towerType === 'pistol' && e.towerId === game.state.towers[0].id)).toBe(true);
    expect(shots.every((e) => e.level === 1)).toBe(true);

    const kills = eventsOfType(waveEvents, 'enemyKilled');
    const breaches = eventsOfType(waveEvents, 'enemyBreached');
    const waveTotal = getWavePreview(1, false).total;
    expect(waveTotal).toBe(13);
    expect(kills.length).toBeGreaterThan(0);
    expect(kills.length + breaches.length).toBe(waveTotal);
    expect(kills.every((e) => e.enemyType === 'walker' && e.reward === 5)).toBe(true);
    expect(kills.some((e) => e.kind === 'pistol')).toBe(true);
    expect(game.state.stats.kills).toBe(kills.length);
    expect(game.state.stats.scrapEarned).toBe(kills.length * 5 + getWaveClearReward(1));
    expect(game.state.scrap).toBe(scrapAfterPrep + kills.length * 5 + getWaveClearReward(1));
    expect(game.state.base.hp).toBe(100 - breaches.length * 4);
  }, 60_000);

  it('barricade on the route is hit, breaks, increments barricadesLost, opens the flow and reroutes attackers', () => {
    const { game, events, broken, attackers, movedAfterBreak, previewWithBarricades } =
      runBarricadeBreakScenario();

    expect(broken).not.toBeNull();
    expect(broken!).toMatchObject({
      type: 'barricadeBroken',
      id: 2,
      tier: 1,
      x: 12.5,
      y: 6.5,
    });
    const hitsOnBroken = eventsOfType(events, 'barricadeHit').filter((e) => e.id === broken!.id);
    expect(hitsOnBroken.length).toBeGreaterThan(0);
    expect(hitsOnBroken.every((e) => e.tier === 1 && e.x === 12.5 && e.y === 6.5)).toBe(true);

    // Enemies were actively attacking the cell before it broke, and rerouted after.
    expect(attackers.length).toBeGreaterThan(0);
    expect(movedAfterBreak.length).toBeGreaterThan(0);

    // The broken barricade is gone and the loss counter incremented (later
    // squads may also break a second barricade in the same wave).
    expect(game.state.barricades.some((b) => b.id === 2)).toBe(false);
    expect(game.getBarricadeAt({ x: 12, y: 6 })).toBeUndefined();
    const brokenEvents = eventsOfType(events, 'barricadeBroken');
    expect(game.state.stats.barricadesLost).toBe(brokenEvents.length);
    expect(game.state.stats.barricadesLost).toBeGreaterThanOrEqual(1);
    expect(game.state.barricades.length).toBe(BARRICADE_BREAK_CELLS.length - brokenEvents.length);

    // Breach path preview changes: east lane detours through (12,6) before, open after.
    expect(previewWithBarricades.breachCells).toContainEqual({ x: 12, y: 6 });
    const afterPreview = game.getPathPreview();
    expect(afterPreview.breachCells).not.toContainEqual({ x: 12, y: 6 });
    expect(afterPreview.routes.length).toBeGreaterThan(0);
    for (const route of afterPreview.routes) {
      for (const p of route) {
        expect(Number.isFinite(p.x) && Number.isFinite(p.y)).toBe(true);
      }
    }

    // Wave finished: defenders killed some walkers, the rest breached the core.
    expect(game.state.phase).toBe('prep');
    expect(game.state.wave).toBe(2);
    expect(eventsOfType(events, 'waveClear')).toEqual([
      { type: 'waveClear', wave: 1, reward: getWaveClearReward(1), nextWave: 2 },
    ]);
    const kills = eventsOfType(events, 'enemyKilled');
    const breaches = eventsOfType(events, 'enemyBreached');
    const waveTotal = getWavePreview(1, false).total;
    expect(waveTotal).toBe(13);
    expect(kills.length).toBeGreaterThan(0);
    expect(kills.every((e) => e.kind === 'defender')).toBe(true);
    expect(game.state.stats.kills).toBe(kills.length);
    expect(breaches.length).toBe(waveTotal - kills.length);
    expect(breaches.length).toBeGreaterThan(0);
    expect(breaches.every((e) => e.damage === 4 && e.enemyType === 'walker')).toBe(true);
    expect(game.state.base.hp).toBe(100 - breaches.length * 4);
    expect(game.state.scrap).toBe(
      START_SCRAP - 3 * 20 + kills.length * 5 + getWaveClearReward(1),
    );
    // Enemies are all cleaned up after the clear.
    expect(game.state.enemies).toEqual([]);
  }, 60_000);
});

describe('integration — large dt, save/resume, abilities, previews', () => {
  it('handles large dt safely and matches fixed small-step simulation', () => {
    // update(1) == 60 × update(1/60) for a freshly started wave with no towers.
    const a = Game.newGame(55);
    const b = Game.newGame(55);
    a.startWave();
    b.startWave();
    a.drainEvents();
    b.drainEvents();
    a.update(1);
    for (let i = 0; i < 60; i += 1) b.update(1 / 60);

    expect(a.state.phase).toBe('combat');
    expect(b.state.phase).toBe('combat');
    expect(a.state.waveRuntime!.elapsed).toBeCloseTo(1, 9);
    expect(b.state.waveRuntime!.elapsed).toBeCloseTo(1, 9);
    expect(a.state.totalTime).toBeCloseTo(1, 9);
    expect(b.state.totalTime).toBeCloseTo(1, 9);
    expect(a.state.enemies.length).toBe(3);
    expect(b.state.enemies.length).toBe(3);
    for (let i = 0; i < 3; i += 1) {
      expect(a.state.enemies[i].id).toBe(b.state.enemies[i].id);
      expect(a.state.enemies[i].x).toBeCloseTo(b.state.enemies[i].x, 10);
      expect(a.state.enemies[i].y).toBeCloseTo(b.state.enemies[i].y, 10);
      expect(a.state.enemies[i].hp).toBeCloseTo(b.state.enemies[i].hp, 10);
    }

    // A 5s step mid-combat advances the clock and keeps simulating.
    const c = Game.newGame(56);
    playPrep(c, 1);
    c.drainEvents();
    c.startWave();
    c.drainEvents();
    const t0 = c.state.totalTime;
    c.update(5);
    expect(c.state.phase).toBe('combat');
    expect(c.state.totalTime - t0).toBeCloseTo(5, 6);
    expect(c.state.waveRuntime!.elapsed).toBeCloseTo(5, 6);
    expect(c.state.enemies.length).toBeGreaterThanOrEqual(5);

    // Invalid dt values are ignored (no hang, no time drift).
    const t1 = c.state.totalTime;
    c.update(0);
    c.update(-3);
    c.update(Number.NaN);
    c.update(Number.POSITIVE_INFINITY);
    expect(c.state.totalTime).toBe(t1);

    // Enormous dt terminates cleanly at the phase boundary instead of hanging.
    const d = Game.newGame(56);
    d.startWave();
    d.drainEvents();
    d.update(1000);
    expect(d.state.phase).toBe('prep');
    expect(d.state.wave).toBe(2);
    expect(d.state.waveRuntime).toBeNull();
    expect(d.state.enemies).toEqual([]);
    expect(Number.isFinite(d.state.totalTime)).toBe(true);
    expect(d.state.totalTime).toBeGreaterThan(10);
    expect(d.state.totalTime).toBeLessThanOrEqual(1000);
    // Prep updates are no-ops.
    const t2 = d.state.totalTime;
    d.update(5);
    expect(d.state.totalTime).toBe(t2);
  }, 60_000);

  it('update(1e6) matches repeated fixed 1/60 steps until the wave ends (R1-02 regression)', () => {
    const makeWave1 = () => {
      const g = Game.newGame(601);
      g.state.scrap = 1000;
      expect(g.buildTower(TOWER_PADS[8].cell, 'pistol').ok).toBe(true);
      g.drainEvents();
      expect(g.startWave().ok).toBe(true);
      g.drainEvents();
      return g;
    };

    const fixed = makeWave1();
    let steps = 0;
    while (fixed.state.phase === 'combat' && steps < 60 * 120) {
      fixed.update(1 / 60);
      fixed.drainEvents();
      steps += 1;
    }
    expect(fixed.state.phase).toBe('prep');
    expect(fixed.state.wave).toBe(2);

    const huge = makeWave1();
    huge.update(1_000_000);
    huge.drainEvents();

    expect(huge.state.phase).toBe(fixed.state.phase);
    expect(huge.state.wave).toBe(fixed.state.wave);
    expect(huge.state.base.hp).toBe(fixed.state.base.hp);
    expect(huge.state.stats.kills).toBe(fixed.state.stats.kills);
    expect(huge.state.stats.enemiesBreached).toBe(fixed.state.stats.enemiesBreached);
    expect(huge.state.totalTime).toBeCloseTo(fixed.state.totalTime, 9);
    expect(huge.state.waveRuntime).toBeNull();
    expect(Number.isFinite(huge.state.totalTime)).toBe(true);
    expect(huge.state.totalTime).toBeLessThan(120);

    // Other huge finite dt values never break the ≤1/60 sub-step invariant either.
    for (const dt of [3333.34, 1e7, 1e12]) {
      const g = makeWave1();
      g.update(dt);
      expect(g.state.phase).toBe('prep');
      expect(g.state.totalTime).toBeCloseTo(fixed.state.totalTime, 9);
      expect(g.state.base.hp).toBe(fixed.state.base.hp);
    }
  }, 60_000);

  it('save/resume mid-campaign preserves every field and continues to victory identically', () => {
    const baseline = runCampaignBot({ seed: 314, endlessWaves: 0 });
    expect(baseline.victory).toBe(true);
    expect(baseline.reports).toHaveLength(CAMPAIGN_WAVES);

    const game = Game.newGame(314);
    for (let w = 1; w <= 3; w += 1) {
      expect(game.state.phase).toBe('prep');
      playPrep(game, w);
      game.drainEvents();
      const res = playWave(game, w);
      expect(res.cleared).toBe(true);
      game.drainEvents();
    }
    expect(game.state.phase).toBe('prep');
    expect(game.state.wave).toBe(4);
    // Do wave-4 prep spending before checkpointing (towers/barricades present).
    playPrep(game, 4);
    const prepEvents = game.drainEvents();
    expect(
      prepEvents.some(
        (e) =>
          e.type === 'towerBuilt' ||
          e.type === 'towerUpgraded' ||
          e.type === 'barricadeBuilt' ||
          e.type === 'barricadeUpgraded' ||
          e.type === 'baseUpgraded',
      ),
    ).toBe(true);

    const save = game.toSave();
    expect(save).not.toBeNull();
    expect(isValidRunSave(save)).toBe(true);
    expect(save!.version).toBe(1);
    expect(save!.wave).toBe(4);
    expect(save!.endless).toBe(false);
    expect(save!.towers.length).toBe(game.state.towers.length);
    expect(save!.barricades.length).toBe(game.state.barricades.length);
    expect(save!.barricades.length).toBeGreaterThan(0);
    expect(save!.stats.kills).toBeGreaterThan(0);

    // Combat is never saved.
    const probe = Game.fromSave(save!);
    expect(probe.startWave().ok).toBe(true);
    expect(probe.toSave()).toBeNull();
    probe.update(0.5);
    expect(probe.toSave()).toBeNull();
    expect(probe.state.phase).toBe('combat');

    // Storage round-trip.
    const storage = new MemoryStorage();
    expect(writeRunSave(save!, storage)).toBe(true);
    const loaded = loadRunSave(storage);
    expect(loaded).toEqual(save);
    expect(isValidRunSave(loaded)).toBe(true);

    const restored = Game.fromSave(loaded!);
    expect(restored.state.phase).toBe('prep');
    expect(restored.state.wave).toBe(save!.wave);
    expect(restored.state.endless).toBe(save!.endless);
    expect(restored.state.scrap).toBe(save!.scrap);
    expect(restored.state.base).toEqual(save!.base);
    expect(restored.state.towers).toEqual(save!.towers);
    expect(restored.state.barricades).toEqual(save!.barricades);
    expect(restored.state.stats).toEqual(save!.stats);
    expect(restored.state.nextId).toBe(save!.nextId);
    expect(restored.state.totalTime).toBe(save!.totalTime);
    expect(restored.state.seed).toBe(save!.seed);
    expect(restored.state.rngState).toBe(save!.rngState);
    expect(restored.state.enemies).toEqual([]);
    expect(restored.state.waveRuntime).toBeNull();
    const viaCtor = new Game({ save: loaded! });
    expect(viaCtor.state).toEqual(restored.state);

    // Continuing from the restored save reproduces the uninterrupted run.
    const resumed = runCampaignBot({ game: restored, endlessWaves: 0 });
    expect(resumed.victory).toBe(true);
    expect(resumed.reports.map((r) => r.wave)).toEqual([4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(resumed.reports.every((r) => r.cleared)).toBe(true);
    expect(resumed.reports).toEqual(baseline.reports.slice(3));
    expect(resumed.game.state.phase).toBe('victory');
    expect(resumed.game.state.base.hp).toBe(baseline.game.state.base.hp);

    clearRunSave(storage);
    expect(loadRunSave(storage)).toBeNull();
  }, 60_000);

  it('flare stuns enemies inside radius 2.3 (normal 2.5s, boss 1s) and freezes movement', () => {
    const game = Game.newGame(77);
    for (let w = 1; w <= 3; w += 1) {
      playPrep(game, w);
      game.drainEvents();
      expect(playWave(game, w).cleared).toBe(true);
      game.drainEvents();
    }
    playPrep(game, 4);
    game.drainEvents();
    expect(game.startWave().ok).toBe(true);
    game.drainEvents();

    let boss: Enemy | undefined;
    for (let i = 0; i < 60 * 30 && game.state.phase === 'combat'; i += 1) {
      game.update(1 / 60);
      game.drainEvents();
      const found = game.state.enemies.find((e) => e.type === 'colossus');
      if (found && found.x > 0.3 && found.x < GRID_W && found.y > 0.3 && found.y < GRID_H) {
        boss = found;
        break;
      }
    }
    expect(boss).toBeDefined();
    const target = { x: boss!.x, y: boss!.y };
    const radius = ABILITY_DEFS.flare.radius!;
    expect(radius).toBe(2.3);

    const inRadius = game.state.enemies.filter(
      (e) => Math.hypot(e.x - target.x, e.y - target.y) <= radius,
    );
    const outRadius = game.state.enemies.filter(
      (e) => Math.hypot(e.x - target.x, e.y - target.y) > radius,
    );
    expect(inRadius.some((e) => e.type === 'colossus')).toBe(true);
    expect(inRadius.some((e) => e.type !== 'colossus')).toBe(true);
    expect(outRadius.length).toBeGreaterThan(0);
    expect(outRadius.every((e) => e.stunTimer === 0 && e.moveState !== 'stunned')).toBe(true);

    const bossId = boss!.id;
    const bossPosBefore = { x: boss!.x, y: boss!.y };
    expect(game.useAbility('flare', target)).toEqual({ ok: true });
    expect(game.drainEvents()).toEqual([
      { type: 'abilityFlare', x: target.x, y: target.y, radius, stunDuration: 2.5 },
    ]);
    for (const enemy of inRadius) {
      expect(enemy.moveState, `${enemy.type} moveState`).toBe('stunned');
      expect(enemy.stunTimer, `${enemy.type} stun duration`).toBeCloseTo(
        ENEMIES[enemy.type].isBoss ? 1 : 2.5,
        10,
      );
    }
    // Cooldown blocks an immediate second cast.
    expect(game.useAbility('flare', target)).toMatchObject({ ok: false, reason: 'cooldown' });

    // 0.5s later: the boss is still stunned and frozen in place.
    for (let i = 0; i < 30; i += 1) {
      game.update(1 / 60);
      game.drainEvents();
    }
    const bossMid = game.state.enemies.find((e) => e.id === bossId);
    expect(bossMid).toBeDefined();
    expect(bossMid!.stunTimer).toBeCloseTo(0.5, 5);
    expect(bossMid!.moveState).toBe('stunned');
    expect(
      Math.hypot(bossMid!.x - bossPosBefore.x, bossMid!.y - bossPosBefore.y),
    ).toBeLessThan(1e-9);
    const stillStunnedNormals = inRadius.filter(
      (e) => e.type !== 'colossus' && game.state.enemies.some((x) => x.id === e.id),
    );
    expect(stillStunnedNormals.length).toBeGreaterThan(0);
    for (const enemy of stillStunnedNormals) {
      const now = game.state.enemies.find((x) => x.id === enemy.id)!;
      expect(now.stunTimer).toBeCloseTo(2.0, 5);
      expect(now.moveState).toBe('stunned');
    }

    // 0.7s later (1.2s after the flare): boss stun is over and moving again,
    // while non-bosses are still stunned (2.5s).
    for (let i = 0; i < 42; i += 1) {
      game.update(1 / 60);
      game.drainEvents();
    }
    const bossAfter = game.state.enemies.find((e) => e.id === bossId);
    if (bossAfter) {
      expect(bossAfter.stunTimer).toBe(0);
      expect(bossAfter.moveState).not.toBe('stunned');
    }
    for (const enemy of stillStunnedNormals) {
      const now = game.state.enemies.find((x) => x.id === enemy.id);
      if (now) {
        expect(now.stunTimer).toBeGreaterThan(1.2);
        expect(now.moveState).toBe('stunned');
      }
    }
  }, 60_000);

  it('overdrive increases tower fire rate for 6s and consumes its cooldown', () => {
    // Deterministic mid-campaign checkpoint: pistol@6 + mg@8, wave 2 prep.
    const setup = Game.newGame(77);
    playPrep(setup, 1);
    setup.drainEvents();
    expect(playWave(setup, 1).cleared).toBe(true);
    setup.drainEvents();
    playPrep(setup, 2);
    setup.drainEvents();
    expect(setup.state.towers.map((t) => `${t.type}${t.level}`)).toEqual(['pistol1', 'mg1']);
    const save = setup.toSave();
    expect(save).not.toBeNull();

    const a = Game.fromSave(save!);
    const b = Game.fromSave(save!);
    a.startWave();
    b.startWave();
    a.drainEvents();
    b.drainEvents();

    // Run both identically for 4s (so enemies are in range), then overdrive in b.
    for (let i = 0; i < 4 * 60; i += 1) {
      a.update(1 / 60);
      b.update(1 / 60);
      a.drainEvents();
      b.drainEvents();
    }
    expect(b.useAbility('overdrive')).toEqual({ ok: true });
    expect(b.drainEvents()).toEqual([{ type: 'abilityOverdrive', duration: 6 }]);
    expect(b.state.abilities.overdriveTimer).toBe(6);
    expect(b.state.abilities.cooldown.overdrive).toBe(45);
    expect(b.useAbility('overdrive')).toMatchObject({ ok: false, reason: 'cooldown' });
    expect(b.drainEvents()).toEqual([]);

    const shotsA: Array<{ t: number; towerType: string }> = [];
    const shotsB: Array<{ t: number; towerType: string }> = [];
    for (let i = 1; i <= 6 * 60; i += 1) {
      a.update(1 / 60);
      b.update(1 / 60);
      const t = 4 + i / 60;
      for (const e of a.drainEvents()) if (e.type === 'shot') shotsA.push({ t, towerType: e.towerType });
      for (const e of b.drainEvents()) if (e.type === 'shot') shotsB.push({ t, towerType: e.towerType });
      if (i === 180) {
        expect(b.state.abilities.overdriveTimer).toBeGreaterThan(2.5);
        expect(b.state.abilities.overdriveTimer).toBeLessThan(3.5);
      }
    }

    const pistolA = shotsA.filter((s) => s.towerType === 'pistol').map((s) => s.t);
    const pistolB = shotsB.filter((s) => s.towerType === 'pistol').map((s) => s.t);
    expect(pistolA.length).toBeGreaterThanOrEqual(6);
    expect(pistolB.length).toBeGreaterThan(pistolA.length);

    const gaps = (times: number[]) => times.slice(1).map((t, i) => t - times[i]).sort((x, y) => x - y);
    const median = (values: number[]) => values[Math.floor(values.length / 2)];
    const gapA = median(gaps(pistolA));
    const gapB = median(gaps(pistolB));
    // Base interval 0.85s; overdrive +40% fire rate → 0.85 / 1.4 ≈ 0.607s.
    expect(gapA).toBeGreaterThan(0.8);
    expect(gapA).toBeLessThan(0.9);
    expect(gapB).toBeGreaterThan(0.55);
    expect(gapB).toBeLessThan(0.66);
    expect(gapB).toBeLessThan(gapA * 0.8);
    expect(shotsB.some((s) => s.towerType === 'mg')).toBe(true);

    expect(b.state.abilities.overdriveTimer).toBe(0);
    expect(b.state.abilities.cooldown.overdrive).toBeCloseTo(39, 3);
    expect(a.state.abilities.cooldown.overdrive).toBe(0);
  }, 60_000);

  it('ability cooldowns tick only in combat and reset at the next wave start', () => {
    const game = Game.newGame(88);
    expect(game.useAbility('flare', { x: 5, y: 5 })).toMatchObject({ ok: false, reason: 'not_combat' });
    expect(game.useAbility('overdrive')).toMatchObject({ ok: false, reason: 'not_combat' });
    expect(game.useAbility('flare')).toMatchObject({ ok: false, reason: 'not_combat' });
    // Cooldowns are not ticking during prep even though they are 0.
    game.update(5);
    expect(game.state.abilities.cooldown).toEqual({ flare: 0, overdrive: 0 });

    expect(game.startWave().ok).toBe(true);
    game.drainEvents();
    expect(game.useAbility('overdrive')).toEqual({ ok: true });
    expect(game.useAbility('flare', { x: 5, y: 5 })).toEqual({ ok: true });
    expect(game.useAbility('flare', { x: 5, y: 5 })).toMatchObject({ ok: false, reason: 'cooldown' });
    game.drainEvents();
    expect(game.state.abilities.cooldown).toEqual({ flare: 35, overdrive: 45 });

    game.update(1 / 60);
    game.drainEvents();
    expect(game.state.abilities.cooldown.flare).toBeCloseTo(35 - 1 / 60, 6);
    expect(game.state.abilities.cooldown.overdrive).toBeCloseTo(45 - 1 / 60, 6);

    // Let wave 1 finish with no towers (defenders still keep the base alive).
    for (let i = 0; i < 600 && game.state.phase === 'combat'; i += 1) {
      game.update(0.1);
      game.drainEvents();
    }
    expect(game.state.phase).toBe('prep');
    expect(game.state.wave).toBe(2);
    const flareCd = game.state.abilities.cooldown.flare;
    const overdriveCd = game.state.abilities.cooldown.overdrive;
    expect(flareCd).toBeGreaterThan(0);
    expect(overdriveCd).toBeGreaterThan(0);

    // Prep: update does nothing and cooldowns freeze.
    game.update(5);
    expect(game.state.abilities.cooldown.flare).toBe(flareCd);
    expect(game.state.abilities.cooldown.overdrive).toBe(overdriveCd);
    expect(game.useAbility('flare', { x: 5, y: 5 })).toMatchObject({ ok: false, reason: 'not_combat' });

    // Next wave start resets cooldowns to 0.
    expect(game.startWave().ok).toBe(true);
    expect(game.state.abilities.cooldown).toEqual({ flare: 0, overdrive: 0 });
    expect(game.state.abilities.overdriveTimer).toBe(0);
    expect(game.useAbility('flare', { x: 5, y: 5 })).toEqual({ ok: true });
  }, 60_000);

  it('wave previews across all 12 waves and into endless match getWavePreview', () => {
    const game = Game.newGame(1234);
    const clearEvents: Array<EventOf<'waveClear'>> = [];

    for (let w = 1; w <= CAMPAIGN_WAVES; w += 1) {
      expect(game.state.phase).toBe('prep');
      expect(game.state.wave).toBe(w);
      const preview = game.getUpcomingWave();
      expect(preview).toEqual(getWavePreview(w, false));
      expect(preview.isBoss).toBe([4, 8, 12].includes(w));
      expect(preview.items.reduce((sum, item) => sum + item.count, 0)).toBe(preview.total);
      if (preview.isBoss) {
        expect(preview.items.find((i) => i.type === 'colossus')?.count).toBe(1);
      } else {
        expect(preview.items.some((i) => i.type === 'colossus')).toBe(false);
      }
      expect(preview.name.length).toBeGreaterThan(0);

      playPrep(game, w);
      game.drainEvents();
      const res = playWave(game, w);
      expect(res.cleared, `wave ${w} cleared`).toBe(true);
      const clears = eventsOfType(res.events, 'waveClear');
      expect(clears).toHaveLength(1);
      clearEvents.push(clears[0]);
      expect(clears[0]).toEqual({
        type: 'waveClear',
        wave: w,
        reward: getWaveClearReward(w),
        nextWave: w === CAMPAIGN_WAVES ? null : w + 1,
      });
      expect(res.events.some((e) => e.type === 'waveStart' && e.wave === w && e.isBoss === preview.isBoss)).toBe(true);
    }
    expect(game.state.phase).toBe('victory');
    expect(game.state.wave).toBe(12);
    expect(clearEvents).toHaveLength(CAMPAIGN_WAVES);
    // Rewards follow the config formula for every observed wave.
    for (let w = 1; w <= CAMPAIGN_WAVES; w += 1) {
      expect(clearEvents[w - 1].reward).toBe(40 + 10 * w);
    }

    // Endless previews (13, then 14 after clearing 13).
    expect(game.continueEndless().ok).toBe(true);
    expect(game.getUpcomingWave()).toEqual(getWavePreview(13, true));
    expect(game.getUpcomingWave().wave).toBe(13);
    expect(game.getUpcomingWave().isBoss).toBe(false);
    playPrep(game, 13);
    game.drainEvents();
    const r13 = playWave(game, 13);
    expect(r13.cleared).toBe(true);
    expect(eventsOfType(r13.events, 'waveClear')[0]).toEqual({
      type: 'waveClear',
      wave: 13,
      reward: getWaveClearReward(13),
      nextWave: 14,
    });
    expect(game.state.phase).toBe('prep');
    expect(game.state.wave).toBe(14);
    expect(game.state.endless).toBe(true);
    expect(game.getUpcomingWave()).toEqual(getWavePreview(14, true));
    expect(game.getUpcomingWave().isBoss).toBe(false);
  }, 60_000);

  it('dense squads spawn near-simultaneously from all three entrances (wave 1 and wave 12)', () => {
    const laneOf = (x: number, y: number): number => {
      let best = -1;
      let bestDist = Infinity;
      for (let i = 0; i < MAP_ENTRANCES.length; i += 1) {
        const entrance = MAP_ENTRANCES[i];
        const d = Math.min(
          Math.hypot(x - entrance.spawn.x, y - entrance.spawn.y),
          Math.hypot(x - entrance.entryCenter.x, y - entrance.entryCenter.y),
        );
        if (d < bestDist) {
          bestDist = d;
          best = i;
        }
      }
      return best;
    };

    interface SpawnRecord {
      id: number;
      at: number;
      x: number;
      y: number;
      lane: number;
    }

    const observeSpawning = (game: Game, seconds: number): SpawnRecord[] => {
      expect(game.state.phase).toBe('prep');
      expect(game.startWave().ok).toBe(true);
      game.drainEvents();
      const seen = new Set<number>();
      const spawns: SpawnRecord[] = [];
      const dt = 1 / 60;
      const steps = Math.round(seconds / dt);
      for (let s = 1; s <= steps; s += 1) {
        game.update(dt);
        game.drainEvents();
        for (const e of game.state.enemies) {
          if (seen.has(e.id)) continue;
          seen.add(e.id);
          const lane = laneOf(e.x, e.y);
          const entrance = MAP_ENTRANCES[lane];
          const dist = Math.min(
            Math.hypot(e.x - entrance.spawn.x, e.y - entrance.spawn.y),
            Math.hypot(e.x - entrance.entryCenter.x, e.y - entrance.entryCenter.y),
          );
          expect(dist, `enemy ${e.id} spawned near entrance ${lane}`).toBeLessThan(2.5);
          spawns.push({ id: e.id, at: s * dt, x: e.x, y: e.y, lane });
        }
      }
      return spawns;
    };

    const clustersOf = (spawns: SpawnRecord[]): SpawnRecord[][] => {
      const clusters: SpawnRecord[][] = [];
      for (const s of spawns) {
        const last = clusters[clusters.length - 1];
        if (last && s.at - last[last.length - 1].at <= 0.1 + 1e-9) last.push(s);
        else clusters.push([s]);
      }
      return clusters;
    };

    // Wave 1: the opening 3-member squad fans out across all 3 entrances within 0.1s.
    const game1 = Game.newGame(4242);
    expect(MAP_ENTRANCES).toHaveLength(3);
    expect(game1.getUpcomingWave().total).toBe(13);
    const spawns1 = observeSpawning(game1, 1.1);
    expect(spawns1).toHaveLength(3);
    const clusters1 = clustersOf(spawns1);
    expect(clusters1).toHaveLength(1);
    expect(clusters1[0]).toHaveLength(3);
    expect(clusters1[0][2].at - clusters1[0][0].at).toBeLessThanOrEqual(0.1);
    expect(clusters1[0].map((s) => s.lane).sort()).toEqual([0, 1, 2]);

    // Wave 12 (via a valid wave-12 prep save): dense late-wave squad stream.
    const save12: RunSaveV1 = {
      version: 1,
      savedAt: 0,
      seed: 2024,
      rngState: 123456789,
      wave: 12,
      endless: false,
      scrap: 0,
      base: { hp: 100, maxHp: 100, levels: { fortify: 0, armory: 0, survivors: 0 } },
      barricades: [],
      towers: [],
      stats: { kills: 0, scrapEarned: 0, barricadesLost: 0, enemiesBreached: 0, timePlayed: 0 },
      nextId: 1,
      totalTime: 0,
    };
    expect(isValidRunSave(save12)).toBe(true);
    const game12 = Game.fromSave(save12);
    expect(game12.state.wave).toBe(12);
    expect(game12.getUpcomingWave().total).toBe(64);
    const spawns12 = observeSpawning(game12, 1.7);
    expect(game12.state.phase).toBe('combat');
    // Burst density: at least 6 enemies have spawned within the first 1.5s.
    const openingBurst = spawns12.filter((s) => s.at <= 1.5 + 1e-9);
    expect(openingBurst.length).toBeGreaterThanOrEqual(6);
    expect(new Set(openingBurst.map((s) => s.lane)).size).toBe(3);
    // Consecutive squads: each cluster is a 3-member group spread across all 3 entrances.
    const clusters12 = clustersOf(spawns12);
    expect(clusters12.length).toBeGreaterThanOrEqual(3);
    for (const cluster of clusters12.slice(0, 3)) {
      expect(cluster.length).toBeGreaterThanOrEqual(3);
      expect(cluster[cluster.length - 1].at - cluster[0].at).toBeLessThanOrEqual(0.1 + 1e-9);
      expect(new Set(cluster.slice(0, 3).map((s) => s.lane)).size).toBe(3);
    }
  }, 60_000);
});
