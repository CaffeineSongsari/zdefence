import { describe, expect, it } from 'vitest';
import { Game } from '../../../src/game/game';
import { ENEMY_TYPES, getWaveClearReward } from '../../../src/game/config';
import { MAP_ENTRANCES } from '../../../src/game/map';
import { isValidRunSave, loadRunSave, writeRunSave } from '../../../src/game/save';
import {
  GROUP_STAGGER,
  buildWave,
  getWavePreview,
  isBossWave,
  type WaveDefinition,
} from '../../../src/game/waves';
import { ALL_LIMBS } from '../../../src/game/types';
import type { EnemyType, GameEvent, LimbSet, SpawnEntry } from '../../../src/game/types';
import { MemoryStorage, eventsOfType } from './helpers';

const TYPE_ORDER: readonly EnemyType[] = ['walker', 'runner', 'brute', 'screamer', 'colossus'];

function gapsOf(def: WaveDefinition): number[] {
  return def.entries.slice(1).map((e, i) => e.at - def.entries[i].at);
}

function averageInterval(def: WaveDefinition): number {
  const n = def.entries.length;
  return (def.entries[n - 1].at - def.entries[0].at) / (n - 1);
}

function maxInWindow(times: readonly number[], width: number): number {
  let best = 0;
  for (let i = 0; i < times.length; i += 1) {
    let count = 0;
    for (let j = i; j < times.length && times[j] - times[i] <= width + 1e-9; j += 1) count += 1;
    best = Math.max(best, count);
  }
  return best;
}

function isCrawler(entry: SpawnEntry): boolean {
  return (
    entry.variant === 'maimed' &&
    !!entry.limbs &&
    entry.limbs.leftArm &&
    entry.limbs.rightArm &&
    !entry.limbs.leftLeg &&
    !entry.limbs.rightLeg
  );
}

function missingLimbCount(limbs: LimbSet): number {
  return [limbs.leftArm, limbs.rightArm, limbs.leftLeg, limbs.rightLeg].filter((present) => !present).length;
}

function expectedPreviewFromEntries(wave: number, def: WaveDefinition) {
  const tallies = new Map<EnemyType, { count: number; maimed: number }>();
  for (const entry of def.entries) {
    const cur = tallies.get(entry.type) ?? { count: 0, maimed: 0 };
    cur.count += 1;
    if (entry.variant === 'maimed') cur.maimed += 1;
    tallies.set(entry.type, cur);
  }
  return {
    wave,
    name: def.name,
    isBoss: def.isBoss,
    total: def.entries.length,
    items: TYPE_ORDER.filter((t) => (tallies.get(t)?.count ?? 0) > 0).map((t) => ({
      type: t,
      count: tallies.get(t)!.count,
      maimed: tallies.get(t)!.maimed,
    })),
  };
}

/* ------------------------------------------------------------------ */
/* Campaign wave redesign (CONCEPT 5.4)                                */
/* ------------------------------------------------------------------ */

describe('concept round — campaign density, composition and squad pacing', () => {
  interface ExpectedWave {
    total: number;
    hp: number;
    speed: number;
    walker: number;
    runner: number;
    brute: number;
    screamer: number;
    colossus: number;
    bossHp: number | null;
    maimedWalkers: number;
    maimedRunners: number;
    crawlers: number;
  }
  const EXPECTED: Record<number, ExpectedWave> = {
    1: { total: 13, hp: 1, speed: 1, walker: 13, runner: 0, brute: 0, screamer: 0, colossus: 0, bossHp: null, maimedWalkers: 0, maimedRunners: 0, crawlers: 0 },
    2: { total: 17, hp: 1, speed: 1, walker: 8, runner: 9, brute: 0, screamer: 0, colossus: 0, bossHp: null, maimedWalkers: 0, maimedRunners: 0, crawlers: 0 },
    3: { total: 22, hp: 1, speed: 1, walker: 8, runner: 12, brute: 2, screamer: 0, colossus: 0, bossHp: null, maimedWalkers: 0, maimedRunners: 0, crawlers: 0 },
    4: { total: 27, hp: 1, speed: 1, walker: 10, runner: 10, brute: 6, screamer: 0, colossus: 1, bossHp: 1.25, maimedWalkers: 0, maimedRunners: 0, crawlers: 0 },
    5: { total: 36, hp: 1.3, speed: 1.06, walker: 12, runner: 12, brute: 6, screamer: 6, colossus: 0, bossHp: null, maimedWalkers: 5, maimedRunners: 5, crawlers: 4 },
    6: { total: 43, hp: 1.42, speed: 1.08, walker: 13, runner: 13, brute: 9, screamer: 8, colossus: 0, bossHp: null, maimedWalkers: 6, maimedRunners: 6, crawlers: 5 },
    7: { total: 50, hp: 1.56, speed: 1.1, walker: 14, runner: 14, brute: 12, screamer: 10, colossus: 0, bossHp: null, maimedWalkers: 7, maimedRunners: 7, crawlers: 5 },
    8: { total: 54, hp: 1.8, speed: 1.13, walker: 12, runner: 12, brute: 18, screamer: 11, colossus: 1, bossHp: 2.8, maimedWalkers: 7, maimedRunners: 7, crawlers: 6 },
    9: { total: 58, hp: 2.5, speed: 1.16, walker: 12, runner: 13, brute: 22, screamer: 11, colossus: 0, bossHp: null, maimedWalkers: 7, maimedRunners: 7, crawlers: 6 },
    10: { total: 60, hp: 2.8, speed: 1.17, walker: 12, runner: 13, brute: 24, screamer: 11, colossus: 0, bossHp: null, maimedWalkers: 7, maimedRunners: 7, crawlers: 6 },
    11: { total: 62, hp: 3.1, speed: 1.18, walker: 13, runner: 13, brute: 24, screamer: 12, colossus: 0, bossHp: null, maimedWalkers: 8, maimedRunners: 8, crawlers: 7 },
    12: { total: 64, hp: 3.2, speed: 1.19, walker: 13, runner: 13, brute: 25, screamer: 12, colossus: 1, bossHp: 5.0, maimedWalkers: 8, maimedRunners: 8, crawlers: 7 },
  };

  it('matches the redesigned 1..12 table (13→64 monotonic, 20~35% denser late waves, W3 2 brutes, 4/8/12 bosses)', () => {
    const totals: number[] = [];
    let prevHp = 0;
    let prevSpeed = 0;
    for (let w = 1; w <= 12; w += 1) {
      const def = buildWave(w, false);
      const preview = getWavePreview(w, false);
      const exp = EXPECTED[w];
      totals.push(def.entries.length);
      expect(def.wave).toBe(w);
      expect(def.entries.length, `W${w} total`).toBe(exp.total);
      expect(preview).toEqual(expectedPreviewFromEntries(w, def));

      // composition
      for (const type of TYPE_ORDER) {
        const entries = def.entries.filter((e) => e.type === type);
        const expectedCount =
          type === 'walker' ? exp.walker
          : type === 'runner' ? exp.runner
          : type === 'brute' ? exp.brute
          : type === 'screamer' ? exp.screamer
          : exp.colossus;
        expect(entries.length, `W${w} ${type}`).toBe(expectedCount);
      }
      const maimedWalkers = def.entries.filter((e) => e.type === 'walker' && e.variant === 'maimed');
      const maimedRunners = def.entries.filter((e) => e.type === 'runner' && e.variant === 'maimed');
      expect(maimedWalkers.length, `W${w} maimed walkers`).toBe(exp.maimedWalkers);
      expect(maimedRunners.length, `W${w} maimed runners`).toBe(exp.maimedRunners);
      expect(def.entries.filter(isCrawler).length, `W${w} crawlers`).toBe(exp.crawlers);
      expect(def.entries.filter((e) => e.variant === 'maimed' && e.type !== 'walker' && e.type !== 'runner')).toHaveLength(0);
      for (const entry of def.entries) {
        if (entry.variant === 'maimed') {
          expect(entry.limbs, `W${w} maimed limbs`).toBeDefined();
          expect(missingLimbCount(entry.limbs!)).toBeGreaterThanOrEqual(1);
          expect(missingLimbCount(entry.limbs!)).toBeLessThanOrEqual(2);
          if (entry.type === 'walker' || entry.type === 'runner') {
            expect(Number.isFinite(entry.hpMultiplier)).toBe(true);
          }
        } else {
          expect(entry.limbs, `W${w} normal omits limbs`).toBeUndefined();
        }
      }
      if (w <= 4) {
        expect(def.entries.every((e) => e.variant === 'normal'), `W${w} pre-maimed`).toBe(true);
        expect(def.entries.every((e) => e.type !== 'screamer'), `W${w} pre-screamer`).toBe(true);
      } else {
        expect(maimedWalkers.length).toBeGreaterThan(0);
        expect(maimedRunners.length).toBeGreaterThan(0);
        expect(def.entries.some((e) => e.type === 'screamer')).toBe(true);
        const maimedShare = (maimedWalkers.length + maimedRunners.length) / def.entries.length;
        expect(maimedShare, `W${w} maimed share`).toBeGreaterThanOrEqual(0.2);
        expect(maimedShare, `W${w} maimed share`).toBeLessThanOrEqual(0.32);
      }
      // multipliers: all non-boss entries share wave-level hp/speed; boss override exactly on 4/8/12
      expect(prevHp).toBeLessThanOrEqual(exp.hp);
      expect(prevSpeed).toBeLessThanOrEqual(exp.speed);
      prevHp = exp.hp;
      prevSpeed = exp.speed;
      for (const entry of def.entries) {
        expect(entry.speedMultiplier, `W${w} speed`).toBeCloseTo(exp.speed, 6);
        expect(entry.rewardMultiplier, `W${w} reward`).toBe(1);
        if (entry.type === 'colossus') {
          expect(exp.bossHp, `W${w} boss expected`).not.toBeNull();
          expect(entry.hpMultiplier).toBeCloseTo(exp.bossHp!, 6);
        } else {
          expect(entry.hpMultiplier, `W${w} hp`).toBeCloseTo(exp.hp, 6);
        }
      }
      // boss cycle and mid-wave embedded boss
      const bossWaves = [4, 8, 12];
      expect(def.isBoss, `W${w} isBoss`).toBe(bossWaves.includes(w));
      expect(isBossWave(w, false)).toBe(bossWaves.includes(w));
      const colossi = def.entries.filter((e) => e.type === 'colossus');
      expect(colossi, `W${w} colossi`).toHaveLength(exp.colossus);
      if (exp.colossus === 1) {
        const lastAt = def.entries[def.entries.length - 1].at;
        expect(colossi[0].at).toBeGreaterThanOrEqual(3);
        expect(colossi[0].at).toBeGreaterThan(lastAt * 0.4);
        expect(colossi[0].at).toBeLessThan(lastAt * 0.75);
        expect(colossi[0].variant).toBe('normal');
        expect(colossi[0].limbs).toBeUndefined();
      }
    }
    // monotonic totals, brief bounds, late-wave density increase vs prior 50-entry wave 12
    for (let i = 1; i < totals.length; i += 1) {
      expect(totals[i], `W${i + 1} > W${i}`).toBeGreaterThan(totals[i - 1]);
    }
    expect(totals[0]).toBeGreaterThanOrEqual(12);
    expect(totals[0]).toBeLessThanOrEqual(14);
    expect(totals[11]).toBeGreaterThanOrEqual(55);
    expect(totals[11]).toBeLessThanOrEqual(65);
    expect(totals[11] / 50).toBeGreaterThanOrEqual(1.2);
    expect(totals[11] / 50).toBeLessThanOrEqual(1.35);
    expect(Math.max(...totals)).toBeLessThanOrEqual(70);
    // late wave growth vs late-wave baseline (W9-W12 all at least ~20% denser than old 45-50 range)
    expect(totals[8]).toBeGreaterThanOrEqual(54);
    expect(totals[9]).toBeGreaterThanOrEqual(56);
    expect(totals[10]).toBeGreaterThanOrEqual(58);
    expect(totals[11]).toBeGreaterThanOrEqual(56);
  });

  it('every campaign wave uses 0.04s squads (<=3 members), dense late averaging, and bounded windows', () => {
    expect(GROUP_STAGGER).toBe(0.04);
    for (let w = 1; w <= 12; w += 1) {
      const def = buildWave(w, false);
      const entries = def.entries;
      const times = entries.map((e) => e.at);
      expect(times[0], `W${w} first spawn`).toBeCloseTo(0.5, 6);
      expect(new Set(times).size, `W${w} unique timestamps`).toBe(times.length);
      for (let i = 1; i < times.length; i += 1) expect(times[i]).toBeGreaterThan(times[i - 1]);
      const gaps = gapsOf(def);
      for (const gap of gaps) {
        const tight = Math.abs(gap - GROUP_STAGGER) <= 1e-6;
        expect(tight || gap >= 0.3, `W${w} gap ${gap} must be 0.04 or >=0.30`).toBe(true);
      }
      const tightCount = gaps.filter((gap) => Math.abs(gap - GROUP_STAGGER) <= 1e-6).length;
      expect(tightCount, `W${w} tight squad gaps`).toBeGreaterThanOrEqual(Math.floor(entries.length / 3));
      expect(maxInWindow(times, 0.08), `W${w} max burst in 0.08s`).toBeLessThanOrEqual(3);
      expect(maxInWindow(times, 0.08), `W${w} max burst in 0.08s non-empty`).toBeGreaterThanOrEqual(2);
      expect(times[times.length - 1], `W${w} spawn window cap`).toBeLessThanOrEqual(11.5);
    }
    const avg = (w: number): number => averageInterval(buildWave(w, false));
    expect(avg(1)).toBeGreaterThanOrEqual(0.25);
    expect(avg(1)).toBeLessThanOrEqual(0.32);
    for (let w = 9; w <= 12; w += 1) {
      expect(avg(w), `W${w} late average`).toBeGreaterThanOrEqual(0.15);
      expect(avg(w), `W${w} late average`).toBeLessThanOrEqual(0.19);
    }
    expect(avg(9)).toBeGreaterThanOrEqual(avg(10));
    expect(avg(10)).toBeGreaterThanOrEqual(avg(11));
    expect(avg(11)).toBeGreaterThanOrEqual(avg(12));
    expect(avg(12)).toBeLessThanOrEqual(avg(1) * 0.65);
  });
});

/* ------------------------------------------------------------------ */
/* Endless redesign                                                    */
/* ------------------------------------------------------------------ */

describe('concept round — endless 13..24+ density, scaling and boss cadence', () => {
  it('matches 60/63/66/69/70 cap, HP 3.25+0.1/wave, endless squads and 4-wave boss cycle from 16', () => {
    const expectedTotals = [60, 63, 66, 69, 70, 70, 70, 70, 70, 70, 70, 70];
    for (let i = 0; i < 12; i += 1) {
      const wave = 13 + i;
      const def = buildWave(wave, true);
      const times = def.entries.map((e) => e.at);
      expect(def.entries.length, `E${wave} total`).toBe(expectedTotals[i]);
      expect(new Set(times).size, `E${wave} unique timestamps`).toBe(times.length);
      for (let k = 1; k < times.length; k += 1) expect(times[k]).toBeGreaterThan(times[k - 1]);
      expect(times[0]).toBeCloseTo(0.5, 6);
      expect(times[times.length - 1], `E${wave} window`).toBeLessThanOrEqual(12.5);
      const gaps = gapsOf(def);
      for (const gap of gaps) {
        const tight = Math.abs(gap - GROUP_STAGGER) <= 1e-6;
        expect(tight || gap >= 0.3, `E${wave} gap ${gap}`).toBe(true);
      }
      expect(gaps.filter((g) => Math.abs(g - GROUP_STAGGER) <= 1e-6).length).toBeGreaterThanOrEqual(Math.floor(def.entries.length / 3));
      expect(maxInWindow(times, 0.08), `E${wave} max burst`).toBeLessThanOrEqual(3);
      const avg = averageInterval(def);
      expect(avg).toBeGreaterThanOrEqual(0.15);
      expect(avg).toBeLessThanOrEqual(0.19);

      const normal = def.entries.find((e) => e.type === 'walker' && e.variant === 'normal')!;
      expect(normal.hpMultiplier).toBeCloseTo(3.25 + 0.1 * (wave - 13), 6);
      expect(normal.speedMultiplier).toBeCloseTo(1.2 + 0.02 * (wave - 13), 6);
      expect(normal.rewardMultiplier).toBeCloseTo(1.05 + 0.05 * (wave - 13), 6);
      const maimed = def.entries.filter((e) => e.variant === 'maimed');
      expect(maimed.length / def.entries.length).toBeGreaterThanOrEqual(0.24);
      expect(maimed.length / def.entries.length).toBeLessThanOrEqual(0.31);
      expect(maimed.some((e) => e.type === 'walker')).toBe(true);
      expect(maimed.some((e) => e.type === 'runner')).toBe(true);
      expect(def.entries.some(isCrawler)).toBe(true);
      for (const type of ['walker', 'runner', 'brute', 'screamer'] as const) {
        expect(def.entries.some((e) => e.type === type && e.variant === 'normal'), `E${wave} ${type}`).toBe(true);
      }
      const bossWave = wave >= 16 && (wave - 16) % 4 === 0;
      expect(def.isBoss).toBe(bossWave);
      expect(isBossWave(wave, true)).toBe(bossWave);
      expect(getWavePreview(wave, true)).toEqual(expectedPreviewFromEntries(wave, def));
      const bosses = def.entries.filter((e) => e.type === 'colossus');
      expect(bosses).toHaveLength(bossWave ? 1 : 0);
      if (bossWave) {
        expect(bosses[0].hpMultiplier).toBeCloseTo(5.8 + 0.25 * (wave - 16), 6);
        expect(bosses[0].at).toBeGreaterThan(2);
        expect(bosses[0].at).toBeLessThan(times[times.length - 1] - 1);
        expect(def.entries.filter((e) => Math.abs(e.at - bosses[0].at) <= 0.08 + 1e-9).length).toBeGreaterThanOrEqual(2);
      }
    }
    // caps and clamping at extreme waves
    const far = buildWave(100000, true);
    expect(far.wave).toBe(100000);
    expect(far.entries.length).toBe(70);
    const farNormal = far.entries.find((e) => e.type === 'walker' && e.variant === 'normal')!;
    expect(farNormal.speedMultiplier).toBe(1.5);
    expect(farNormal.rewardMultiplier).toBe(2.5);
    expect(buildWave(99, true).isBoss).toBe(false);
    expect(buildWave(100, true).isBoss).toBe(true);
    expect(buildWave(12, true)).toEqual(buildWave(13, true));
  });

  it('returns fresh deterministic schedules and limb objects for the new large waves', () => {
    const a = buildWave(12, false);
    const b = buildWave(12, false);
    expect(a).toEqual(b);
    expect(a.entries).not.toBe(b.entries);
    const maimedA = a.entries.find((e) => e.variant === 'maimed')!;
    const maimedB = b.entries.find((e) => e.variant === 'maimed')!;
    expect(maimedA.limbs).not.toBe(maimedB.limbs);
    maimedA.limbs!.leftArm = !maimedA.limbs!.leftArm;
    maimedA.at = 999;
    expect(buildWave(12, false)).toEqual(b);
    expect(maimedB.limbs!.leftArm).toBe(!maimedA.limbs!.leftArm);
    const p = getWavePreview(12, false);
    const snapshot = JSON.parse(JSON.stringify(p));
    p.items[0].count = 999;
    expect(getWavePreview(12, false)).toEqual(snapshot);
    expect(buildWave(16, true)).toEqual(buildWave(16, true));
  });
});

/* ------------------------------------------------------------------ */
/* Preview ↔ runtime spawner                                           */
/* ------------------------------------------------------------------ */

interface SpawnRecord {
  id: number;
  t: number;
  lane: number;
  laneDist: number;
  type: EnemyType;
  variant: string;
  limbs: LimbSet;
}

function spawnRecordsFor(
  game: Game,
  steps: number,
  dt = 1 / 60,
  eventsOut?: GameEvent[],
): SpawnRecord[] {
  const seen = new Set<number>();
  const out: SpawnRecord[] = [];
  for (let i = 0; i < steps; i += 1) {
    game.update(dt);
    const evs = game.drainEvents();
    if (eventsOut) eventsOut.push(...evs);
    for (const e of game.state.enemies) {
      if (seen.has(e.id)) continue;
      seen.add(e.id);
      let lane = 0;
      let laneDist = Infinity;
      MAP_ENTRANCES.forEach((entrance, idx) => {
        const d = Math.hypot(e.x - entrance.spawn.x, e.y - entrance.spawn.y);
        if (d < laneDist) {
          laneDist = d;
          lane = idx;
        }
      });
      out.push({
        id: e.id,
        t: game.state.totalTime,
        lane,
        laneDist,
        type: e.type,
        variant: e.variant,
        limbs: { ...e.limbs },
      });
    }
  }
  return out;
}

describe('concept round — WavePreview matches runtime schedule and 3-lane squads', () => {
  it('getWavePreview matches buildWave tallies for campaign 1..12 and endless 13..40, and startWave runtime entries match schedule', () => {
    for (let w = 1; w <= 12; w += 1) {
      const def = buildWave(w, false);
      expect(getWavePreview(w, false)).toEqual(expectedPreviewFromEntries(w, def));
    }
    for (let w = 1; w <= 12; w += 1) {
      const game = Game.newGame(5100 + w);
      game.state.wave = w;
      expect(game.getUpcomingWave()).toEqual(getWavePreview(w, false));
      const res = game.startWave();
      expect(res.ok).toBe(true);
      const rt = game.state.waveRuntime!;
      const def = buildWave(w, false);
      expect(rt.wave).toBe(w);
      expect(rt.name).toBe(def.name);
      expect(rt.isBoss).toBe(def.isBoss);
      expect(rt.total).toBe(def.entries.length);
      expect(rt.entries).toEqual(def.entries);
    }
    for (const w of [13, 14, 16, 17, 20, 24, 40]) {
      const def = buildWave(w, true);
      expect(getWavePreview(w, true)).toEqual(expectedPreviewFromEntries(w, def));
      const game = Game.newGame(5200 + w);
      game.state.endless = true;
      game.state.wave = w;
      expect(game.getUpcomingWave()).toEqual(getWavePreview(w, true));
      expect(game.startWave().ok).toBe(true);
      const rt = game.state.waveRuntime!;
      expect(rt).toMatchObject({ wave: w, name: def.name, isBoss: def.isBoss, total: def.entries.length });
      expect(rt.entries).toEqual(def.entries);
    }
  });

  it('runtime wave 1 spawns all 13 schedule entries with matching types/timing across the 3 entrances', () => {
    const game = Game.newGame(5301);
    const def = buildWave(1, false);
    expect(game.startWave().ok).toBe(true);
    game.drainEvents();
    const events: GameEvent[] = [];
    const spawns = spawnRecordsFor(game, 70 * 60, 1 / 60, events);
    expect(spawns).toHaveLength(13);
    spawns.forEach((sp, i) => {
      const entry = def.entries[i];
      expect(sp.t, `spawn ${i} time vs at`).toBeGreaterThanOrEqual(entry.at - 1e-6);
      expect(sp.t - entry.at, `spawn ${i} time lag`).toBeLessThanOrEqual(0.04);
      expect(sp.type).toBe(entry.type);
      expect(sp.variant).toBe(entry.variant);
      expect(sp.limbs).toEqual(entry.limbs ?? ALL_LIMBS);
      expect(sp.lane).toBe(i % MAP_ENTRANCES.length);
      expect(sp.laneDist).toBeLessThan(0.3);
    });
    // 3 entrances used in the very first squad within 0.08s + stagger
    expect(new Set(spawns.slice(0, 3).map((s) => s.lane)).size).toBe(3);
    expect(spawns[2].t - spawns[0].t).toBeLessThanOrEqual(0.12);
    expect(spawns[0].t).toBeCloseTo(0.5, 1);
    expect(spawns[3].t - spawns[0].t).toBeGreaterThanOrEqual(0.78);
    expect(spawns[3].t - spawns[0].t).toBeLessThanOrEqual(0.86);
    const laneCounts = [0, 0, 0];
    for (const sp of spawns) laneCounts[sp.lane] += 1;
    expect(laneCounts).toEqual([5, 4, 4]);
    expect(game.state.phase).toBe('prep');
    expect(game.state.wave).toBe(2);
    const clear = eventsOfType(events, 'waveClear');
    expect(clear).toHaveLength(1);
    expect(clear[0]).toEqual({ type: 'waveClear', wave: 1, reward: 50, nextWave: 2 });
    // all 13 resolved as kills + breaches
    expect(game.state.stats.kills + game.state.stats.enemiesBreached).toBe(13);
    expect(game.state.stats.kills + game.state.stats.enemiesBreached).toBe(getWavePreview(1, false).total);
  }, 60000);

  it('runtime wave 12 opens with 3-member mixed squads fanning across all 3 entrances at 0.04s stagger', () => {
    const game = Game.newGame(5302);
    game.state.wave = 12;
    expect(game.startWave().ok).toBe(true);
    game.drainEvents();
    const spawns = spawnRecordsFor(game, Math.ceil(1.8 * 60));
    const def = buildWave(12, false);
    expect(spawns).toHaveLength(9);
    spawns.forEach((sp, i) => {
      const entry = def.entries[i];
      expect(sp.t - entry.at).toBeGreaterThanOrEqual(-1e-6);
      expect(sp.t - entry.at).toBeLessThanOrEqual(0.04);
      expect(sp.type).toBe(entry.type);
      expect(sp.variant).toBe(entry.variant);
      expect(sp.limbs).toEqual(entry.limbs ?? ALL_LIMBS);
      expect(sp.lane).toBe(i % 3);
      expect(sp.laneDist).toBeLessThan(0.3);
    });
    for (let squad = 0; squad < 3; squad += 1) {
      const s = spawns.slice(squad * 3, squad * 3 + 3);
      expect(new Set(s.map((x) => x.lane)).size).toBe(3);
      expect(Math.abs(s[1].t - s[0].t - 0.04)).toBeLessThanOrEqual(0.035);
      expect(Math.abs(s[2].t - s[1].t - 0.04)).toBeLessThanOrEqual(0.035);
      expect(s[2].t - s[0].t).toBeLessThanOrEqual(0.12);
    }
    expect(spawns[3].t - spawns[0].t).toBeGreaterThanOrEqual(0.44);
    expect(spawns[3].t - spawns[0].t).toBeLessThanOrEqual(0.56);
    expect(spawns.some((s) => s.variant === 'maimed')).toBe(true);
    expect(game.state.base.hp).toBe(100);
    expect(game.state.phase).toBe('combat');
  }, 60000);
});

/* ------------------------------------------------------------------ */
/* Save / integration flow under the new density                       */
/* ------------------------------------------------------------------ */

describe('concept round — save/meta flow regression with new waves', () => {
  it('prep-only save at wave 2 after a real dense wave 1 rollback still works', () => {
    const game = Game.newGame(5401);
    expect(game.startWave().ok).toBe(true);
    game.drainEvents();
    let guard = 0;
    while (game.state.phase === 'combat' && guard < 60 * 60) {
      game.update(1 / 60);
      game.drainEvents();
      guard += 1;
    }
    expect(game.state.phase).toBe('prep');
    expect(game.state.wave).toBe(2);
    expect(game.state.scrap).toBe(220 + game.state.stats.scrapEarned);
    const save = game.toSave();
    expect(save).not.toBeNull();
    expect(save).toMatchObject({ version: 1, wave: 2, endless: false });
    expect(isValidRunSave(save)).toBe(true);
    const store = new MemoryStorage();
    expect(writeRunSave(save!, store)).toBe(true);
    expect(loadRunSave(store)).toEqual(save);

    // start wave 2 (combat is not saved)
    expect(game.state.waveRuntime).toBeNull();
    expect(game.startWave().ok).toBe(true);
    game.drainEvents();
    const rt = game.state.waveRuntime!;
    expect(rt.entries).toEqual(buildWave(2, false).entries);
    expect(rt.total).toBe(getWavePreview(2, false).total);
    game.update(1);
    expect(game.toSave()).toBeNull();
    // stored checkpoint remains the prep wave 2 state
    expect(loadRunSave(store)).toEqual(save);
    const refreshed = Game.fromSave(loadRunSave(store)!);
    expect(refreshed.state.phase).toBe('prep');
    expect(refreshed.state.wave).toBe(2);
    expect(refreshed.state.scrap).toBe(save!.scrap);
    expect(refreshed.state.stats).toEqual(save!.stats);
    expect(refreshed.getUpcomingWave()).toEqual(getWavePreview(2, false));
    expect(refreshed.startWave().ok).toBe(true);
    expect(refreshed.state.waveRuntime!.entries).toEqual(buildWave(2, false).entries);
    expect(refreshed.toSave()).toBeNull();
    expect(getWaveClearReward(12)).toBe(160);
  });
});
