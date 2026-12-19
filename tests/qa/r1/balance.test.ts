import { describe, expect, it } from 'vitest';
import { Game } from '../../../src/game/game';
import {
  CAMPAIGN_WAVES,
  ENEMIES,
  START_SCRAP,
  TOWERS,
  getWaveClearReward,
} from '../../../src/game/config';
import { TOWER_PADS } from '../../../src/game/map';
import {
  ENDLESS_BOSS_PERIOD,
  ENDLESS_BOSS_START,
  ENDLESS_START_WAVE,
  buildWave,
  getWavePreview,
  isBossWave,
} from '../../../src/game/waves';
import type { GameEvent, TowerType } from '../../../src/game/types';
import {
  buildTowerTo,
  eventsOfType,
  prepGame,
  runPlanBot,
  type PlanStep,
} from './helpers';

/** Balanced independent plan: mixed towers, a couple of chokepoint barricades, all base tracks. */
const STANDARD_PLAN: PlanStep[] = [
  { kind: 'tower', pad: 6, type: 'pistol', level: 1 },
  { kind: 'base', track: 'armory', level: 1 },
  { kind: 'tower', pad: 8, type: 'mg', level: 1 },
  { kind: 'tower', pad: 5, type: 'pistol', level: 1 },
  { kind: 'base', track: 'survivors', level: 1 },
  { kind: 'tower', pad: 8, type: 'mg', level: 2 },
  { kind: 'barricade', cell: { x: 10, y: 8 }, tier: 2 },
  { kind: 'barricade', cell: { x: 12, y: 6 }, tier: 2 },
  { kind: 'tower', pad: 6, type: 'pistol', level: 2 },
  { kind: 'base', track: 'armory', level: 2 },
  { kind: 'tower', pad: 2, type: 'grenade', level: 1 },
  { kind: 'tower', pad: 8, type: 'mg', level: 3 },
  { kind: 'tower', pad: 5, type: 'pistol', level: 2 },
  { kind: 'base', track: 'survivors', level: 2 },
  { kind: 'tower', pad: 3, type: 'mg', level: 1 },
  { kind: 'tower', pad: 2, type: 'grenade', level: 2 },
  { kind: 'tower', pad: 8, type: 'mg', level: 4 },
  { kind: 'base', track: 'armory', level: 3 },
  { kind: 'tower', pad: 2, type: 'grenade', level: 3 },
  { kind: 'barricade', cell: { x: 10, y: 8 }, tier: 4 },
  { kind: 'barricade', cell: { x: 12, y: 6 }, tier: 4 },
  { kind: 'tower', pad: 2, type: 'grenade', level: 4 },
  { kind: 'tower', pad: 6, type: 'pistol', level: 4 },
  { kind: 'tower', pad: 5, type: 'pistol', level: 4 },
  { kind: 'tower', pad: 3, type: 'mg', level: 4 },
  { kind: 'tower', pad: 7, type: 'mg', level: 1 },
  { kind: 'base', track: 'survivors', level: 3 },
  { kind: 'base', track: 'fortify', level: 3 },
];

/** Deliberately builds no barricades (and no fortify) - only five towers. */
const NO_BARRICADE_PLAN: PlanStep[] = [
  { kind: 'tower', pad: 6, type: 'pistol', level: 1 },
  { kind: 'base', track: 'armory', level: 1 },
  { kind: 'tower', pad: 8, type: 'mg', level: 1 },
  { kind: 'tower', pad: 5, type: 'pistol', level: 1 },
  { kind: 'base', track: 'survivors', level: 1 },
  { kind: 'tower', pad: 8, type: 'mg', level: 2 },
  { kind: 'tower', pad: 6, type: 'pistol', level: 2 },
  { kind: 'base', track: 'armory', level: 2 },
  { kind: 'tower', pad: 2, type: 'grenade', level: 1 },
  { kind: 'tower', pad: 8, type: 'mg', level: 3 },
  { kind: 'tower', pad: 5, type: 'pistol', level: 2 },
  { kind: 'base', track: 'survivors', level: 2 },
  { kind: 'tower', pad: 3, type: 'mg', level: 1 },
  { kind: 'tower', pad: 2, type: 'grenade', level: 2 },
  { kind: 'tower', pad: 8, type: 'mg', level: 4 },
  { kind: 'base', track: 'armory', level: 3 },
  { kind: 'tower', pad: 2, type: 'grenade', level: 3 },
  { kind: 'tower', pad: 6, type: 'pistol', level: 4 },
  { kind: 'tower', pad: 5, type: 'pistol', level: 4 },
  { kind: 'tower', pad: 3, type: 'mg', level: 4 },
  { kind: 'base', track: 'survivors', level: 3 },
  { kind: 'base', track: 'fortify', level: 3 },
];

/** Defenders + barricades only, no towers. */
const NO_TOWER_PLAN: PlanStep[] = [
  { kind: 'base', track: 'survivors', level: 3 },
  { kind: 'barricade', cell: { x: 10, y: 8 }, tier: 4 },
  { kind: 'barricade', cell: { x: 12, y: 6 }, tier: 4 },
  { kind: 'barricade', cell: { x: 11, y: 7 }, tier: 4 },
  { kind: 'base', track: 'fortify', level: 3 },
];

/** Minimal investment: one Lv1 pistol tower only. */
const MINIMAL_PISTOL_PLAN: PlanStep[] = [
  { kind: 'tower', pad: 8, type: 'pistol', level: 1 },
];

describe('R1 campaign headless balance', () => {
  it('an independent standard bot clears waves 1..12 on several seeds without stalling', () => {
    for (const seed of [1, 7, 2024]) {
      const run = runPlanBot({ seed, plan: STANDARD_PLAN, dt: 1 / 30 });
      const s = run.game.state;
      expect(run.victory, `seed ${seed} victory`).toBe(true);
      expect(run.defeated).toBe(false);
      expect(s.phase).toBe('victory');
      expect(s.wave).toBe(CAMPAIGN_WAVES);
      expect(run.records).toHaveLength(CAMPAIGN_WAVES);
      run.records.forEach((r, i) => {
        expect(r.wave).toBe(i + 1);
        expect(r.endless).toBe(false);
        expect(r.cleared, `seed ${seed} wave ${r.wave}`).toBe(true);
        expect(r.endedPhase).toBe(i === 11 ? 'victory' : 'prep');
        expect(r.time).toBeGreaterThan(0);
        expect(r.time).toBeLessThan(60);
        expect(r.baseHp).toBeGreaterThan(0);
        expect(r.baseMaxHp).toBeGreaterThanOrEqual(100);
        expect(r.kills).toBeGreaterThan(0);
        expect(r.towers).toBeGreaterThan(0);
        // every scheduled enemy in the denser wave is resolved (killed or breached)
        expect(r.kills + r.breaches, `seed ${seed} wave ${r.wave} resolved/total`).toBe(
          getWavePreview(r.wave, false).total,
        );
        expect(r.bossPhases, `seed ${seed} wave ${r.wave} boss phases`).toBe(
          [4, 8, 12].includes(r.wave) ? 2 : 0,
        );
      });
      expect(s.base.hp).toBeGreaterThan(0);
      expect(s.base.hp).toBeLessThanOrEqual(s.base.maxHp);
      expect(s.stats.kills).toBe(run.records.reduce((sum, r) => sum + r.kills, 0));
      expect(s.stats.enemiesBreached).toBeGreaterThan(0);
      expect(Number.isFinite(s.scrap) && s.scrap >= 0).toBe(true);
      expect(run.records.reduce((sum, r) => sum + r.time, 0)).toBeLessThan(700);

      // high density produces real late pressure on barricades and core
      const hits = eventsOfType(run.events, 'barricadeHit');
      expect(hits.length).toBeGreaterThan(0);
      expect(eventsOfType(run.events, 'barricadeBroken').length).toBeGreaterThan(0);
      let curWave = 0;
      let lateHits = 0;
      for (const e of run.events) {
        if (e.type === 'waveStart') curWave = e.wave;
        if (e.type === 'barricadeHit' && curWave >= 8) lateHits += 1;
      }
      expect(lateHits).toBeGreaterThan(0);

      const startsEvents = eventsOfType(run.events, 'waveStart');
      const starts = startsEvents.map((e) => e.wave);
      expect(starts).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
      for (const st of startsEvents) {
        expect(st.total, `seed ${seed} wave ${st.wave} waveStart.total`).toBe(
          getWavePreview(st.wave, false).total,
        );
      }
      const clears = eventsOfType(run.events, 'waveClear');
      expect(clears.map((e) => e.wave)).toEqual(starts);
      clears.forEach((c, i) => {
        expect(c.reward).toBe(getWaveClearReward(i + 1));
        expect(c.nextWave).toBe(i === 11 ? null : i + 2);
      });
      expect(eventsOfType(run.events, 'victory')).toEqual([{ type: 'victory', wave: 12 }]);
      // collected scrap equals kill rewards + clear rewards
      const killRewards = eventsOfType(run.events, 'enemyKilled').reduce((sum, e) => sum + e.reward, 0);
      const clearRewards = clears.reduce((sum, e) => sum + e.reward, 0);
      expect(s.stats.scrapEarned).toBe(killRewards + clearRewards);
    }
  }, 120000);

  it('extremes: no defense, one Lv1 pistol, and no-tower builds all fail; no-barricade towers win', () => {
    for (const seed of [1, 7, 123]) {
      const noDef = runPlanBot({ seed, plan: [], dt: 1 / 30 });
      expect(noDef.victory).toBe(false);
      expect(noDef.defeated, `seed ${seed} no defense defeated`).toBe(true);
      expect(noDef.game.state.phase).toBe('defeat');
      expect(noDef.game.state.wave).toBeLessThanOrEqual(6);
      expect(noDef.game.state.base.hp).toBe(0);
      expect(noDef.game.state.towers).toEqual([]);
      expect(noDef.game.state.barricades).toEqual([]);
      expect(noDef.game.toSave()).toBeNull();
    }

    const minimal = runPlanBot({ seed: 1, plan: MINIMAL_PISTOL_PLAN, dt: 1 / 30 });
    expect(minimal.victory).toBe(false);
    expect(minimal.defeated).toBe(true);
    expect(minimal.game.state.wave).toBeLessThan(CAMPAIGN_WAVES);
    expect(minimal.game.state.base.hp).toBe(0);
    expect(minimal.game.state.towers).toHaveLength(1);

    for (const seed of [1, 2]) {
      const noTower = runPlanBot({ seed, plan: NO_TOWER_PLAN, dt: 1 / 30 });
      expect(noTower.victory, `seed ${seed} no-tower`).toBe(false);
      expect(noTower.defeated).toBe(true);
      expect(noTower.game.state.wave).toBeLessThan(CAMPAIGN_WAVES);
      expect(noTower.game.state.towers).toEqual([]);
      expect(noTower.game.state.base.hp).toBe(0);
    }

    for (const seed of [1, 7]) {
      const noBarr = runPlanBot({ seed, plan: NO_BARRICADE_PLAN, dt: 1 / 30 });
      expect(noBarr.victory, `seed ${seed} no-barricade`).toBe(true);
      expect(noBarr.game.state.phase).toBe('victory');
      expect(noBarr.game.state.barricades).toEqual([]);
      expect(noBarr.game.state.base.hp).toBeGreaterThan(0);
      expect(noBarr.game.state.towers.length).toBeGreaterThanOrEqual(4);
      const builtTypes = new Set(
        eventsOfType(noBarr.events, 'towerBuilt').map((e) => e.towerType),
      );
      expect(builtTypes).toEqual(new Set<TowerType>(['pistol', 'mg', 'grenade']));
      expect(eventsOfType(noBarr.events, 'explosion').length).toBeGreaterThan(0);
      expect(eventsOfType(noBarr.events, 'limbSevered').length).toBeGreaterThan(0);
    }
  }, 120000);

  it('emits all 26 GameEvent types across independent scenarios', () => {
    const seen = new Set<GameEvent['type']>();
    const record = (events: readonly GameEvent[]): void => {
      for (const e of events) seen.add(e.type);
    };
    const standard = runPlanBot({ seed: 1, plan: STANDARD_PLAN, dt: 1 / 30 });
    record(standard.events);

    // prep actions including sell + repairAll
    const prep = prepGame(811, 2000);
    prep.placeBarricade({ x: 10, y: 8 });
    const b = prep.state.barricades[0];
    prep.upgradeBarricade(b.id);
    b.hp = 20;
    prep.repairAllBarricades();
    prep.sellBarricade(b.id);
    buildTowerTo(prep, 8, 'pistol', 1);
    const t = prep.state.towers[0];
    prep.upgradeTower(t.id);
    prep.sellTower(t.id);
    prep.upgradeBase('fortify');
    record(prep.drainEvents());

    const defeat = runPlanBot({ seed: 1, plan: [], dt: 1 / 30 });
    record(defeat.events);

    const expected: readonly GameEvent['type'][] = [
      'shot', 'defenderShot', 'grenadeLaunched', 'explosion', 'damage', 'limbSevered',
      'enemyKilled', 'enemyBreached', 'bossPhase', 'scream', 'barricadeBuilt',
      'barricadeUpgraded', 'barricadeHit', 'barricadeBroken', 'barricadeSold',
      'towerBuilt', 'towerUpgraded', 'towerSold', 'baseUpgraded', 'repairAll',
      'waveStart', 'waveClear', 'abilityFlare', 'abilityOverdrive', 'victory', 'defeat',
    ];
    expect(expected).toHaveLength(26);
    const missing = expected.filter((type) => !seen.has(type));
    expect(missing).toEqual([]);
    const kinds = new Set(
      [...standard.events, ...defeat.events]
        .filter((e): e is Extract<GameEvent, { type: 'damage' }> => e.type === 'damage')
        .map((e) => e.kind),
    );
    for (const kind of ['pistol', 'mg', 'grenade', 'chain', 'residual', 'defender']) {
      expect(kinds.has(kind as never), `damage kind ${kind}`).toBe(true);
    }
  }, 120000);

  it('endless mode scales from 60 entries / 3.25 HP / 5.8 boss, caps at 70, and spawns bosses every 4 waves from 16', () => {
    expect(ENDLESS_START_WAVE).toBe(13);
    expect(ENDLESS_BOSS_START).toBe(16);
    expect(ENDLESS_BOSS_PERIOD).toBe(4);
    expect(buildWave(12, true).wave).toBe(13);
    expect(buildWave(1_000_000, true).wave).toBe(100000);
    expect(buildWave(Number.NaN, true).wave).toBe(13);
    expect(buildWave(13, false).wave).toBe(12);

    const expectedTotals: Record<number, number> = { 13: 60, 14: 63, 15: 66, 16: 69, 17: 70, 18: 70, 20: 70, 24: 70 };
    expect(expectedTotals[13]).toBe(60);
    let prevTotal = 0;
    let prevHp = 0;
    let prevSpeed = 0;
    let prevReward = 0;
    let prevBossHp = 0;
    for (let wave = 13; wave <= 44; wave += 1) {
      const def = buildWave(wave, true);
      const preview = getWavePreview(wave, true);
      expect(def.wave).toBe(wave);
      expect(preview.total).toBe(def.entries.length);
      expect(preview.name).toBe(`잔존 ${wave}`);
      const total = def.entries.length;
      expect(total).toBeGreaterThanOrEqual(prevTotal);
      expect(total).toBeLessThanOrEqual(70);
      expect(total).toBeGreaterThanOrEqual(60);
      if (expectedTotals[wave] !== undefined) {
        expect(total, `endless wave ${wave} total`).toBe(expectedTotals[wave]);
      }
      const expectedBoss = wave >= 16 && (wave - 16) % 4 === 0;
      expect(def.isBoss, `wave ${wave} boss`).toBe(expectedBoss);
      expect(isBossWave(wave, true)).toBe(expectedBoss);
      const bossEntries = def.entries.filter((e) => e.type === 'colossus');
      expect(bossEntries).toHaveLength(expectedBoss ? 1 : 0);
      const normals = def.entries.filter((e) => e.type === 'walker' && e.variant === 'normal');
      expect(normals.length).toBeGreaterThan(0);
      const hp = normals[0].hpMultiplier;
      const speed = normals[0].speedMultiplier;
      const reward = normals[0].rewardMultiplier;
      expect(hp).toBeGreaterThanOrEqual(prevHp);
      expect(speed).toBeGreaterThanOrEqual(prevSpeed);
      expect(speed).toBeLessThanOrEqual(1.5);
      expect(reward).toBeGreaterThanOrEqual(prevReward);
      expect(reward).toBeLessThanOrEqual(2.5);
      expect(hp).toBeCloseTo(Math.round((3.25 + 0.1 * (wave - 13)) * 1e4) / 1e4, 6);
      const maimedCount = def.entries.filter((e) => e.variant === 'maimed').length;
      expect(maimedCount).toBeGreaterThan(0);
      expect(maimedCount / total).toBeGreaterThanOrEqual(0.24);
      expect(maimedCount / total).toBeLessThanOrEqual(0.31);
      for (const type of ['walker', 'runner', 'brute', 'screamer'] as const) {
        expect(def.entries.some((e) => e.type === type && e.variant === 'normal'), `${wave} ${type}`).toBe(true);
      }
      const timestamps = def.entries.map((e) => e.at);
      for (let i = 1; i < timestamps.length; i += 1) {
        expect(timestamps[i]).toBeGreaterThan(timestamps[i - 1]);
      }
      const avg = (timestamps[timestamps.length - 1] - timestamps[0]) / (timestamps.length - 1);
      expect(avg).toBeGreaterThanOrEqual(0.15);
      expect(avg).toBeLessThanOrEqual(0.19);
      if (expectedBoss) {
        const bossHp = bossEntries[0].hpMultiplier;
        expect(bossHp).toBeGreaterThan(prevBossHp);
        expect(bossHp).toBeCloseTo(5.8 + 0.25 * (wave - 16), 6);
        // boss is embedded inside a mid-wave squad, included in the total budget
        const bossAt = bossEntries[0].at;
        expect(bossAt).toBeGreaterThan(2);
        expect(bossAt).toBeLessThan(timestamps[timestamps.length - 1] - 1);
        const nearSquad = def.entries.filter((e) => Math.abs(e.at - bossAt) <= 0.08 + 1e-9);
        expect(nearSquad.length).toBeGreaterThanOrEqual(2);
        expect(total - 1).toBeGreaterThanOrEqual(60);
        prevBossHp = bossHp;
      }
      if (wave >= 13 && wave <= 15) expect(bossEntries).toHaveLength(0);
      prevTotal = total;
      prevHp = hp;
      prevSpeed = speed;
      prevReward = reward;
    }
    const w13 = buildWave(13, true);
    const w16 = buildWave(16, true);
    const w17 = buildWave(17, true);
    expect(w13.entries.length).toBe(60);
    expect(w16.entries.length).toBe(69);
    expect(w17.entries.length).toBe(70);
    expect(w16.entries.find((e) => e.type === 'colossus')?.hpMultiplier).toBeCloseTo(5.8, 6);
    expect(buildWave(20, true).entries.find((e) => e.type === 'colossus')?.hpMultiplier).toBeCloseTo(6.8, 6);
    expect(buildWave(44, true).entries[0].speedMultiplier).toBe(1.5);
    expect(buildWave(44, true).entries[0].rewardMultiplier).toBe(2.5);
    expect(buildWave(100, true).entries.length).toBe(70);
  });

  it('continues the campaign into endless waves 13..16 with the standard bot and saves/restores wave 17', () => {
    const run = runPlanBot({ seed: 1, plan: STANDARD_PLAN, dt: 1 / 30, endlessWaves: 4 });
    expect(run.victory).toBe(true);
    expect(run.records).toHaveLength(16);
    expect(run.records[11].endedPhase).toBe('victory');
    for (const r of run.records.slice(12)) {
      expect(r.endless).toBe(true);
      expect(r.cleared, `endless wave ${r.wave}`).toBe(true);
      expect(r.endedPhase).toBe('prep');
      expect(r.baseHp).toBeGreaterThan(0);
      expect(r.time).toBeLessThan(60);
      expect(r.kills + r.breaches).toBe(getWavePreview(r.wave, true).total);
    }
    expect(run.records[12].wave).toBe(13);
    expect(run.records[12].bossPhases).toBe(0);
    expect(run.records[15].wave).toBe(16);
    expect(run.records[15].bossPhases).toBe(2);
    const s = run.game.state;
    expect(s.endless).toBe(true);
    expect(s.phase).toBe('prep');
    expect(s.wave).toBe(17);
    const starts = eventsOfType(run.events, 'waveStart');
    expect(starts.find((e) => e.wave === 16)?.isBoss).toBe(true);
    expect(starts.find((e) => e.wave === 16)?.total).toBe(69);
    const clears13to16 = eventsOfType(run.events, 'waveClear').filter((e) => e.wave >= 13);
    expect(clears13to16.map((e) => e.reward)).toEqual([170, 180, 190, 200]);
    expect(clears13to16.map((e) => e.nextWave)).toEqual([14, 15, 16, 17]);
    const save = run.game.toSave();
    expect(save).not.toBeNull();
    expect(save).toMatchObject({ version: 1, endless: true, wave: 17 });
    const restored = Game.fromSave(save!);
    expect(restored.state.phase).toBe('prep');
    expect(restored.state.wave).toBe(17);
    expect(restored.state.endless).toBe(true);
    expect(restored.state.scrap).toBe(s.scrap);
    expect(restored.state.barricades).toEqual(s.barricades);
    expect(restored.startWave().ok).toBe(true);
    expect(restored.toSave()).toBeNull();
  }, 120000);

  it('clears endless waves 17..20 without collapse and keeps prep save at wave 21', () => {
    const run = runPlanBot({ seed: 1, plan: STANDARD_PLAN, dt: 1 / 30, endlessWaves: 8 });
    expect(run.victory).toBe(true);
    expect(run.records).toHaveLength(20);
    const late = run.records.slice(16);
    expect(late.map((r) => r.wave)).toEqual([17, 18, 19, 20]);
    for (const r of late) {
      expect(r.cleared, `endless wave ${r.wave}`).toBe(true);
      expect(r.endedPhase).toBe('prep');
      expect(r.time).toBeGreaterThan(0);
      expect(r.time).toBeLessThan(90);
      expect(r.baseHp).toBeGreaterThan(0);
      expect(r.kills + r.breaches).toBe(getWavePreview(r.wave, true).total);
    }
    expect(late[3].bossPhases).toBe(2);
    for (const r of late.slice(0, 3)) expect(r.bossPhases).toBe(0);
    const s = run.game.state;
    expect(s.phase).toBe('prep');
    expect(s.endless).toBe(true);
    expect(s.wave).toBe(21);
    const clears = eventsOfType(run.events, 'waveClear').filter((e) => e.wave >= 17);
    expect(clears.map((e) => e.wave)).toEqual([17, 18, 19, 20]);
    expect(clears.map((e) => e.reward)).toEqual([210, 220, 230, 240]);
    expect(clears.map((e) => e.nextWave)).toEqual([18, 19, 20, 21]);
    const save = run.game.toSave();
    expect(save).toMatchObject({ version: 1, endless: true, wave: 21 });
    const restored = Game.fromSave(save!);
    expect(restored.state.wave).toBe(21);
    expect(restored.state.endless).toBe(true);
  }, 120000);

  it('late campaign wave multipliers (incl. wave 9 2.5/1.16) scale monotonically within redesign bounds', () => {
    const normalMult = (wave: number): { hp: number; speed: number } => {
      const entry = buildWave(wave, false).entries.find(
        (e) => e.type === 'walker' && e.variant === 'normal',
      );
      expect(entry, `wave ${wave} normal walker`).toBeDefined();
      return { hp: entry!.hpMultiplier, speed: entry!.speedMultiplier };
    };
    const w8 = normalMult(8);
    const w9 = normalMult(9);
    const w10 = normalMult(10);
    const w11 = normalMult(11);
    const w12 = normalMult(12);
    const e13 = buildWave(13, true).entries.find(
      (e) => e.type === 'walker' && e.variant === 'normal',
    )!;
    const w13 = { hp: e13.hpMultiplier, speed: e13.speedMultiplier };
    expect(w9.hp).toBeGreaterThanOrEqual(2.3);
    expect(w9.hp).toBeLessThanOrEqual(2.7);
    expect(w9.speed).toBeGreaterThanOrEqual(1.15);
    expect(w9.speed).toBeLessThanOrEqual(1.2);
    expect(w8.hp).toBeLessThan(w9.hp);
    expect(w9.hp).toBeLessThan(w10.hp);
    expect(w10.hp).toBeLessThanOrEqual(w11.hp);
    expect(w11.hp).toBeLessThanOrEqual(w12.hp);
    expect(w8.speed).toBeLessThanOrEqual(w9.speed);
    expect(w9.speed).toBeLessThanOrEqual(w10.speed);
    expect(w10.speed).toBeLessThanOrEqual(w11.speed);
    expect(w11.speed).toBeLessThanOrEqual(w12.speed);
    expect(w12.hp).toBeGreaterThanOrEqual(3.0);
    expect(w12.hp).toBeLessThanOrEqual(3.4);
    expect(w12.speed).toBeLessThanOrEqual(1.2);
    // continuity into endless wave 13
    expect(w13.hp).toBeGreaterThan(w12.hp);
    expect(w13.speed).toBeGreaterThanOrEqual(w12.speed);

    const run = runPlanBot({ seed: 1, plan: STANDARD_PLAN, dt: 1 / 30 });
    expect(run.victory).toBe(true);
    const r9 = run.records[8];
    expect(r9.wave).toBe(9);
    expect(r9.cleared).toBe(true);
    expect(r9.time).toBeGreaterThan(0);
    expect(r9.time).toBeLessThan(60);
    expect(r9.kills).toBeGreaterThan(0);
    expect(r9.baseHp).toBeGreaterThan(0);
    const s = run.game.state;
    expect(s.base.hp).toBeGreaterThanOrEqual(s.base.maxHp * 0.25);
    expect(run.records[7].cleared).toBe(true);
    expect(run.records[9].cleared).toBe(true);
  }, 60000);

  it('economy has no scrap exploit: build/upgrade/sell cycles always lose scrap', () => {
    const game = prepGame(801, 1_000_000);
    const start = game.state.scrap;
    const cell = { x: 10, y: 8 };
    const barricadeLoss = 20 + 35 + 70 + 130 - Math.floor(255 * 0.5);
    for (let i = 0; i < 10; i += 1) {
      expect(game.placeBarricade(cell).ok).toBe(true);
      const b = game.getBarricadeAt(cell)!;
      for (let tier = 1; tier < 4; tier += 1) expect(game.upgradeBarricade(b.id).ok).toBe(true);
      expect(game.sellBarricade(b.id).ok).toBe(true);
    }
    expect(game.state.scrap).toBe(start - 10 * barricadeLoss);
    expect(barricadeLoss).toBe(128);

    const towerStart = game.state.scrap;
    const pad = TOWER_PADS[8].cell;
    const pistolCost = TOWERS.pistol.levels.reduce((sum, l) => sum + l.cost, 0);
    const pistolLoss = pistolCost - Math.floor(pistolCost * 0.5);
    for (let i = 0; i < 10; i += 1) {
      expect(game.buildTower(pad, 'pistol').ok).toBe(true);
      const t = game.getTowerAt(pad)!;
      for (let lvl = 1; lvl < 4; lvl += 1) expect(game.upgradeTower(t.id).ok).toBe(true);
      expect(game.sellTower(t.id).ok).toBe(true);
    }
    expect(pistolCost).toBe(390);
    expect(pistolLoss).toBe(195);
    expect(game.state.scrap).toBe(towerStart - 10 * pistolLoss);

    // repairing always costs scrap and never exceeds the deficit-based formula
    expect(game.placeBarricade(cell).ok).toBe(true);
    const b = game.getBarricadeAt(cell)!;
    b.hp = 10;
    const beforeRepair = game.state.scrap;
    expect(game.repairAllBarricades()).toEqual({ ok: true, cost: Math.ceil((110 - 10) * 0.05) });
    expect(game.state.scrap).toBe(beforeRepair - 5);
    expect(b.hp).toBe(110);
  });

  it('starting values, config role invariants and full-run stats stay finite', () => {
    const fresh = Game.newGame(821);
    expect(fresh.state.scrap).toBe(START_SCRAP);
    expect(fresh.state.base.hp).toBe(100);
    expect(fresh.state.base.maxHp).toBe(100);
    expect(fresh.state.towers).toEqual([]);
    expect(fresh.state.barricades).toEqual([]);
    expect(fresh.state.stats).toEqual({
      kills: 0, scrapEarned: 0, barricadesLost: 0, enemiesBreached: 0, timePlayed: 0,
    });
    expect(ENEMIES.runner.speed).toBeGreaterThan(ENEMIES.walker.speed);
    expect(ENEMIES.runner.hp).toBeLessThan(ENEMIES.walker.hp);
    expect(ENEMIES.brute.hp).toBeGreaterThan(ENEMIES.walker.hp);
    expect(ENEMIES.brute.speed).toBeLessThan(ENEMIES.walker.speed);
    expect(ENEMIES.colossus.isBoss).toBe(true);
    expect(ENEMIES.colossus.limbVulnerability).toBe(0);
    expect(ENEMIES.screamer).toMatchObject({
      screamInterval: 6, screamRadius: 2.6, screamHaste: 0.3, screamDuration: 2.5,
    });

    const run = runPlanBot({ seed: 3, plan: NO_BARRICADE_PLAN, dt: 1 / 30 });
    expect(run.victory).toBe(true);
    const s = run.game.state;
    for (const value of [
      s.scrap, s.base.hp, s.base.maxHp, s.totalTime, s.stats.kills, s.stats.scrapEarned,
      s.stats.barricadesLost, s.stats.enemiesBreached, s.stats.timePlayed,
    ]) {
      expect(Number.isFinite(value)).toBe(true);
    }
    expect(s.scrap).toBeGreaterThanOrEqual(0);
    expect(s.base.hp).toBeGreaterThan(0);
    expect(s.base.hp).toBeLessThanOrEqual(s.base.maxHp);
    for (const rec of run.records) {
      expect(Number.isFinite(rec.time)).toBe(true);
      expect(rec.time).toBeGreaterThan(0);
    }
    expect(run.game.state.stats.kills).toBe(
      eventsOfType(run.events, 'enemyKilled').length,
    );
    expect(run.game.state.stats.enemiesBreached).toBe(
      eventsOfType(run.events, 'enemyBreached').length,
    );
    expect(run.game.state.stats.barricadesLost).toBe(
      eventsOfType(run.events, 'barricadeBroken').length,
    );
  }, 120000);
});
