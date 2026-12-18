import { describe, expect, it } from 'vitest';
import { CAMPAIGN_WAVES, ENEMY_TYPES } from '../../src/game/config';
import {
  CAMPAIGN_BOSS_WAVES,
  CAMPAIGN_WAVE_NAMES,
  ENDLESS_BOSS_START,
  ENDLESS_START_WAVE,
  WAVE_NAMES,
  buildWave,
  getWaveName,
  getWavePreview,
  isBossWave,
  type WaveDefinition,
} from '../../src/game/waves';
import type { EnemyType, LimbSet, SpawnEntry } from '../../src/game/types';

const TYPE_ORDER: readonly EnemyType[] = ['walker', 'runner', 'brute', 'screamer', 'colossus'];
const LIMB_KEYS = ['leftArm', 'rightArm', 'leftLeg', 'rightLeg'] as const;

function byType(entries: readonly SpawnEntry[], type: EnemyType): SpawnEntry[] {
  return entries.filter((entry) => entry.type === type);
}

function missingLimbs(limbs: LimbSet): string[] {
  return LIMB_KEYS.filter((key) => !limbs[key]);
}

function expectValidEntry(entry: SpawnEntry, where: string): void {
  expect(Number.isFinite(entry.at), `${where}: at finite`).toBe(true);
  expect(entry.at, `${where}: at >= 0`).toBeGreaterThanOrEqual(0);
  expect(ENEMY_TYPES, `${where}: type`).toContain(entry.type);
  expect(['normal', 'maimed'], `${where}: variant`).toContain(entry.variant);
  expect(Number.isFinite(entry.hpMultiplier), `${where}: hp`).toBe(true);
  expect(entry.hpMultiplier, `${where}: hp > 0`).toBeGreaterThan(0);
  expect(Number.isFinite(entry.speedMultiplier), `${where}: speed`).toBe(true);
  expect(entry.speedMultiplier, `${where}: speed > 0`).toBeGreaterThan(0);
  expect(Number.isFinite(entry.rewardMultiplier), `${where}: reward`).toBe(true);
  expect(entry.rewardMultiplier, `${where}: reward > 0`).toBeGreaterThan(0);

  if (entry.variant === 'maimed') {
    expect(entry.limbs, `${where}: maimed must set limbs`).toBeDefined();
    const limbs = entry.limbs as LimbSet;
    for (const key of LIMB_KEYS) {
      expect(typeof limbs[key], `${where}: limbs.${key} boolean`).toBe('boolean');
    }
    const missing = missingLimbs(limbs);
    expect(missing.length, `${where}: maimed misses 1-2 limbs`).toBeGreaterThanOrEqual(1);
    expect(missing.length, `${where}: maimed misses 1-2 limbs`).toBeLessThanOrEqual(2);
    expect(entry.type, `${where}: bosses are never maimed`).not.toBe('colossus');
  } else {
    expect(entry.variant, `${where}: normal variant`).toBe('normal');
    expect(entry.limbs, `${where}: normal omits limbs`).toBeUndefined();
    expect('limbs' in entry, `${where}: normal has no limbs key`).toBe(false);
  }
}

function expectValidSchedule(def: WaveDefinition, where: string): void {
  expect(def.entries.length, `${where}: non-empty`).toBeGreaterThan(0);
  for (let i = 0; i < def.entries.length; i += 1) {
    const entry = def.entries[i];
    expectValidEntry(entry, `${where}[${i}]`);
    if (i > 0) {
      const prev = def.entries[i - 1];
      expect(entry.at, `${where}[${i}]: sorted ascending`).toBeGreaterThanOrEqual(prev.at);
      const gap = entry.at - prev.at;
      expect(gap, `${where}[${i}]: spacing not too tight`).toBeGreaterThanOrEqual(0.25);
      expect(gap, `${where}[${i}]: spacing not too sparse`).toBeLessThanOrEqual(1.25);
    }
  }
  // Spawn window stays within a reasonable window (travel time comes on top).
  const lastAt = def.entries[def.entries.length - 1].at;
  expect(lastAt, `${where}: schedule duration`).toBeGreaterThanOrEqual(5);
  expect(lastAt, `${where}: schedule duration`).toBeLessThanOrEqual(45);
}

function mult(def: WaveDefinition, type: EnemyType = 'walker'): {
  hp: number;
  speed: number;
  reward: number;
} {
  const entry = def.entries.find((candidate) => candidate.type === type && candidate.variant === 'normal');
  expect(entry, `wave ${def.wave} has a normal ${type}`).toBeDefined();
  return {
    hp: entry!.hpMultiplier,
    speed: entry!.speedMultiplier,
    reward: entry!.rewardMultiplier,
  };
}

describe('waves: campaign names', () => {
  it('exports 12 unique, non-empty Korean names', () => {
    expect(CAMPAIGN_WAVE_NAMES).toHaveLength(12);
    expect(CAMPAIGN_WAVE_NAMES).toHaveLength(CAMPAIGN_WAVES);
    expect(WAVE_NAMES).toBe(CAMPAIGN_WAVE_NAMES);
    expect(new Set(CAMPAIGN_WAVE_NAMES).size).toBe(12);
    for (const name of CAMPAIGN_WAVE_NAMES) {
      expect(typeof name).toBe('string');
      expect(name.trim().length).toBeGreaterThan(0);
      expect(name).toBe(name.trim());
    }
    expect(CAMPAIGN_WAVE_NAMES[0]).toBe('첫 접촉');
    expect(CAMPAIGN_WAVE_NAMES[3]).toBe('첫 거대체');
    expect(CAMPAIGN_WAVE_NAMES[11]).toBe('마지막 열기');
    expect(CAMPAIGN_BOSS_WAVES).toEqual([4, 8, 12]);
  });

  it('names are immutable and getWaveName matches for each wave', () => {
    expect(Object.isFrozen(CAMPAIGN_WAVE_NAMES)).toBe(true);
    expect(() => {
      (CAMPAIGN_WAVE_NAMES as string[]).push('침입자');
    }).toThrow();
    for (let wave = 1; wave <= 12; wave += 1) {
      expect(getWaveName(wave, false)).toBe(CAMPAIGN_WAVE_NAMES[wave - 1]);
      expect(buildWave(wave, false).name).toBe(CAMPAIGN_WAVE_NAMES[wave - 1]);
    }
  });
});

describe('waves: campaign structure', () => {
  const waves = Array.from({ length: 12 }, (_, i) => buildWave(i + 1, false));

  it('every wave has a valid, sorted, non-empty schedule', () => {
    for (const def of waves) {
      const where = `campaign wave ${def.wave}`;
      expect(def.wave).toBeGreaterThanOrEqual(1);
      expect(def.wave).toBeLessThanOrEqual(12);
      expect(def.name.length).toBeGreaterThan(0);
      expectValidSchedule(def, where);
      // No duplicate timestamps within a wave (keeps spawn order unambiguous).
      const times = def.entries.map((entry) => entry.at);
      expect(new Set(times).size, `${where}: unique timestamps`).toBe(times.length);
    }
  });

  it('wave 1 is a gentle walker-only intro', () => {
    const def = waves[0];
    expect(byType(def.entries, 'walker')).toHaveLength(def.entries.length);
    expect(def.entries.length).toBeGreaterThanOrEqual(8);
    expect(def.entries.length).toBeLessThanOrEqual(10);
    expect(def.entries.every((entry) => entry.variant === 'normal')).toBe(true);
    expect(def.isBoss).toBe(false);
  });

  it('wave 2 introduces runners with a modest mixture', () => {
    const def = waves[1];
    const walkers = byType(def.entries, 'walker');
    const runners = byType(def.entries, 'runner');
    expect(runners.length).toBeGreaterThan(0);
    expect(walkers.length).toBeGreaterThan(0);
    expect(def.entries.length).toBeGreaterThanOrEqual(10);
    expect(def.entries.length).toBeLessThanOrEqual(14);
    expect(byType(def.entries, 'brute')).toHaveLength(0);
    expect(byType(def.entries, 'colossus')).toHaveLength(0);
  });

  it('wave 3 introduces brutes alongside walkers and runners', () => {
    const def = waves[2];
    expect(byType(def.entries, 'brute')).toHaveLength(2);
    expect(byType(def.entries, 'walker').length).toBeGreaterThan(0);
    expect(byType(def.entries, 'runner').length).toBeGreaterThan(0);
    expect(def.entries.length).toBeGreaterThanOrEqual(14);
    expect(def.entries.length).toBeLessThanOrEqual(18);
    // Brutes are normal variants with no missing limbs.
    for (const brute of byType(def.entries, 'brute')) {
      expect(brute.variant).toBe('normal');
      expect(brute.limbs).toBeUndefined();
    }
  });

  it('boss waves 4, 8, 12 contain exactly one colossus scaled to the wave', () => {
    const expected: Record<number, { minHp: number; maxHp: number; minEscorts: number; maxEscorts: number }> = {
      4: { minHp: 1.0, maxHp: 1.5, minEscorts: 9, maxEscorts: 14 },
      8: { minHp: 2.0, maxHp: 2.6, minEscorts: 20, maxEscorts: 32 },
      12: { minHp: 3.5, maxHp: 4.6, minEscorts: 36, maxEscorts: 50 },
    };
    for (const wave of [4, 8, 12]) {
      const def = waves[wave - 1];
      expect(def.isBoss).toBe(true);
      expect(isBossWave(wave, false)).toBe(true);
      const colossi = byType(def.entries, 'colossus');
      expect(colossi).toHaveLength(1);
      expect(colossi[0].variant).toBe('normal');
      expect(colossi[0].limbs).toBeUndefined();
      expect(colossi[0].hpMultiplier).toBeGreaterThanOrEqual(expected[wave].minHp);
      expect(colossi[0].hpMultiplier).toBeLessThanOrEqual(expected[wave].maxHp);
      const escorts = def.entries.length - 1;
      expect(escorts).toBeGreaterThanOrEqual(expected[wave].minEscorts);
      expect(escorts).toBeLessThanOrEqual(expected[wave].maxEscorts);
      // Boss does not spawn at t=0.
      expect(colossi[0].at).toBeGreaterThanOrEqual(3);
    }
    // Boss hp escalates across the campaign.
    const bossHp = [4, 8, 12].map((wave) => byType(waves[wave - 1].entries, 'colossus')[0].hpMultiplier);
    expect(bossHp[0]).toBeLessThan(bossHp[1]);
    expect(bossHp[1]).toBeLessThan(bossHp[2]);
  });

  it('non-boss campaign waves never contain a colossus', () => {
    for (const def of waves) {
      const boss = [4, 8, 12].includes(def.wave);
      expect(def.isBoss).toBe(boss);
      expect(isBossWave(def.wave, false)).toBe(boss);
      expect(byType(def.entries, 'colossus')).toHaveLength(boss ? 1 : 0);
    }
  });

  it('screamers first appear at wave 5 and are absent in waves 1-4', () => {
    for (let wave = 1; wave <= 4; wave += 1) {
      expect(byType(waves[wave - 1].entries, 'screamer'), `wave ${wave}`).toHaveLength(0);
    }
    expect(byType(waves[4].entries, 'screamer').length).toBeGreaterThan(0);
    for (let wave = 5; wave <= 12; wave += 1) {
      expect(byType(waves[wave - 1].entries, 'screamer').length, `wave ${wave}`).toBeGreaterThan(0);
    }
  });

  it('maimed variants are absent in waves 1-4 and naturally mixed from wave 5 on', () => {
    for (let wave = 1; wave <= 4; wave += 1) {
      const maimed = waves[wave - 1].entries.filter((entry) => entry.variant === 'maimed');
      expect(maimed, `wave ${wave}`).toHaveLength(0);
    }
    for (let wave = 5; wave <= 12; wave += 1) {
      const entries = waves[wave - 1].entries;
      const maimed = entries.filter((entry) => entry.variant === 'maimed');
      expect(maimed.length, `wave ${wave} maimed count`).toBeGreaterThan(0);
      // Natural mix: both normal and maimed present, and most of the wave is not maimed.
      expect(maimed.length).toBeLessThan(entries.length / 2 + 1);
      expect(entries.length - maimed.length).toBeGreaterThan(maimed.length);
    }
  });

  it('maimed variants cover crawlers, one-leg, one-arm and two-limb losses', () => {
    const maimed = waves.slice(4).flatMap((def) => def.entries.filter((entry) => entry.variant === 'maimed'));
    expect(maimed.length).toBeGreaterThan(20);
    const crawlers = maimed.filter((entry) => !entry.limbs!.leftLeg && !entry.limbs!.rightLeg);
    const oneLeg = maimed.filter((entry) => entry.limbs!.leftLeg !== entry.limbs!.rightLeg && entry.limbs!.leftArm && entry.limbs!.rightArm);
    const oneArm = maimed.filter((entry) => entry.limbs!.leftArm !== entry.limbs!.rightArm && entry.limbs!.leftLeg && entry.limbs!.rightLeg);
    const twoLimbs = maimed.filter((entry) => missingLimbs(entry.limbs!).length === 2);
    expect(crawlers.length).toBeGreaterThanOrEqual(3);
    expect(oneLeg.length).toBeGreaterThanOrEqual(4);
    expect(oneArm.length).toBeGreaterThanOrEqual(4);
    expect(twoLimbs.length).toBeGreaterThanOrEqual(8);
    // Maimed variants are spread across multiple enemy types.
    const maimedTypes = new Set(maimed.map((entry) => entry.type));
    expect(maimedTypes.has('walker')).toBe(true);
    expect(maimedTypes.has('runner')).toBe(true);
    expect(maimedTypes.size).toBeGreaterThanOrEqual(2);
  });

  it('late campaign waves stay within perf-friendly sizes and multipliers scale monotonically', () => {
    const firstHalf = [1, 2, 3, 4].map((wave) => mult(waves[wave - 1]));
    for (const m of firstHalf) {
      expect(m.hp).toBe(1);
      expect(m.speed).toBe(1);
      expect(m.reward).toBe(1);
    }
    // Monotonic scaling through waves 5..12 (steep late-game ramp, still capped).
    const hpSeries: number[] = [];
    const speedSeries: number[] = [];
    for (let wave = 5; wave <= 12; wave += 1) {
      const m = mult(waves[wave - 1]);
      hpSeries.push(m.hp);
      speedSeries.push(m.speed);
      expect(m.reward).toBe(1);
      expect(m.hp).toBeLessThanOrEqual(2.6);
      expect(m.speed).toBeLessThanOrEqual(1.2);
    }
    for (let i = 1; i < hpSeries.length; i += 1) {
      expect(hpSeries[i]).toBeGreaterThanOrEqual(hpSeries[i - 1]);
      expect(speedSeries[i]).toBeGreaterThanOrEqual(speedSeries[i - 1]);
    }
    expect(hpSeries[hpSeries.length - 1]).toBeGreaterThan(1.1);
    expect(speedSeries[speedSeries.length - 1]).toBeGreaterThan(1.05);

    for (const def of waves) {
      expect(def.entries.length).toBeLessThanOrEqual(50);
    }
    // Late waves are meaty (up to 50 entries, including the boss on wave 12).
    for (const wave of [9, 10, 11, 12]) {
      expect(waves[wave - 1].entries.length).toBeGreaterThanOrEqual(28);
      expect(waves[wave - 1].entries.length).toBeLessThanOrEqual(50);
    }
    // Total campaign enemy count is bigger in the second half than the first.
    const count = (list: WaveDefinition[]) => list.reduce((sum, def) => sum + def.entries.length, 0);
    expect(count(waves.slice(6))).toBeGreaterThan(count(waves.slice(0, 6)));
  });

  it('uses all enemy types across the campaign', () => {
    const seen = new Set(waves.flatMap((def) => def.entries.map((entry) => entry.type)));
    for (const type of TYPE_ORDER) {
      expect(seen.has(type), `type ${type}`).toBe(true);
    }
  });
});

describe('waves: preview', () => {
  function expectPreviewMatches(wave: number, endless: boolean): void {
    const def = buildWave(wave, endless);
    const preview = getWavePreview(wave, endless);
    expect(preview.wave).toBe(def.wave);
    expect(preview.name).toBe(def.name);
    expect(preview.isBoss).toBe(def.isBoss);
    expect(preview.total).toBe(def.entries.length);

    // Stable type order, only present types, no zero counts.
    let lastOrder = -1;
    let total = 0;
    let maimedTotal = 0;
    for (const item of preview.items) {
      const order = TYPE_ORDER.indexOf(item.type);
      expect(order).toBeGreaterThan(lastOrder);
      lastOrder = order;
      expect(item.count).toBeGreaterThan(0);
      expect(item.maimed).toBeGreaterThanOrEqual(0);
      expect(item.maimed).toBeLessThanOrEqual(item.count);
      const entries = byType(def.entries, item.type);
      expect(item.count).toBe(entries.length);
      expect(item.maimed).toBe(entries.filter((entry) => entry.variant === 'maimed').length);
      total += item.count;
      maimedTotal += item.maimed;
    }
    expect(total).toBe(def.entries.length);
    expect(maimedTotal).toBe(def.entries.filter((entry) => entry.variant === 'maimed').length);
    // Every type present in the wave has an item.
    const presentTypes = new Set(def.entries.map((entry) => entry.type));
    expect(preview.items.map((item) => item.type)).toEqual(TYPE_ORDER.filter((type) => presentTypes.has(type)));
  }

  it('aggregates campaign previews to match buildWave', () => {
    for (let wave = 1; wave <= 12; wave += 1) {
      expectPreviewMatches(wave, false);
    }
  });

  it('has concrete campaign preview shapes (wave 1, 4, 5, 12)', () => {
    expect(getWavePreview(1, false)).toEqual({
      wave: 1,
      name: '첫 접촉',
      isBoss: false,
      total: 10,
      items: [{ type: 'walker', count: 10, maimed: 0 }],
    });
    const p4 = getWavePreview(4, false);
    expect(p4.isBoss).toBe(true);
    expect(p4.total).toBe(14);
    expect(p4.items).toEqual([
      { type: 'walker', count: 6, maimed: 0 },
      { type: 'runner', count: 4, maimed: 0 },
      { type: 'brute', count: 3, maimed: 0 },
      { type: 'colossus', count: 1, maimed: 0 },
    ]);
    const p5 = getWavePreview(5, false);
    expect(p5.items).toEqual([
      { type: 'walker', count: 10, maimed: 4 },
      { type: 'runner', count: 10, maimed: 3 },
      { type: 'brute', count: 5, maimed: 0 },
      { type: 'screamer', count: 5, maimed: 0 },
    ]);
    expect(p5.total).toBe(30);
    const p12 = getWavePreview(12, false);
    expect(p12).toEqual({
      wave: 12,
      name: '마지막 열기',
      isBoss: true,
      total: 50,
      items: [
        { type: 'walker', count: 6, maimed: 3 },
        { type: 'runner', count: 6, maimed: 3 },
        { type: 'brute', count: 24, maimed: 0 },
        { type: 'screamer', count: 13, maimed: 0 },
        { type: 'colossus', count: 1, maimed: 0 },
      ],
    });
  });

  it('aggregates endless previews to match buildWave', () => {
    for (let wave = 13; wave <= 30; wave += 1) {
      expectPreviewMatches(wave, true);
    }
    expectPreviewMatches(12, true);
  });
});

describe('waves: fresh copies', () => {
  it('returns fresh arrays, entries and limb objects on every call (campaign)', () => {
    const a = buildWave(5, false);
    const b = buildWave(5, false);
    expect(a).toEqual(b);
    expect(a).not.toBe(b);
    expect(a.entries).not.toBe(b.entries);
    expect(a.entries[0]).not.toBe(b.entries[0]);

    const maimedA = a.entries.find((entry) => entry.variant === 'maimed')!;
    const maimedB = b.entries.find((entry) => entry.variant === 'maimed')!;
    expect(maimedA.limbs).not.toBe(maimedB.limbs);

    const snapshot = JSON.parse(JSON.stringify(b)) as WaveDefinition;
    maimedA.limbs!.leftArm = !maimedA.limbs!.leftArm;
    maimedA.limbs!.rightLeg = !maimedA.limbs!.rightLeg;
    maimedA.at = 999;
    maimedA.hpMultiplier = 42;
    a.entries[0].at = -5;
    a.entries.push({ ...a.entries[0] });
    a.entries.length = 1;
    a.name = 'mutated';
    a.isBoss = true;

    expect(buildWave(5, false)).toEqual(snapshot);
  });

  it('returns fresh limb objects on every call (endless)', () => {
    const a = buildWave(13, true);
    const snapshot = JSON.parse(JSON.stringify(a)) as WaveDefinition;
    for (const entry of a.entries) {
      if (entry.limbs) {
        entry.limbs.leftArm = !entry.limbs.leftArm;
        entry.limbs.leftLeg = !entry.limbs.leftLeg;
      }
      entry.at = 0;
      entry.rewardMultiplier = 99;
    }
    a.entries.length = 0;
    expect(buildWave(13, true)).toEqual(snapshot);
  });

  it('preview returns fresh item arrays', () => {
    const p1 = getWavePreview(12, false);
    const snapshot = JSON.parse(JSON.stringify(p1));
    p1.items[0].count = 999;
    p1.items[0].maimed = 999;
    p1.items.push({ type: 'colossus', count: 50, maimed: 0 });
    p1.items.reverse();
    p1.total = 0;
    expect(getWavePreview(12, false)).toEqual(snapshot);
  });
});

describe('waves: endless mode (잔존 모드)', () => {
  it('clamps endless waves to >= 13 (wave 12 & lower become 13)', () => {
    expect(ENDLESS_START_WAVE).toBe(13);
    expect(buildWave(12, true).wave).toBe(13);
    expect(buildWave(1, true).wave).toBe(13);
    expect(buildWave(0, true).wave).toBe(13);
    expect(buildWave(-50, true).wave).toBe(13);
    expect(buildWave(13, true).wave).toBe(13);
    expect(buildWave(13.9, true).wave).toBe(13);
    expect(buildWave(16.9, true).wave).toBe(16);
    expect(buildWave(12, true)).toEqual(buildWave(13, true));
    expect(getWaveName(12, true)).toBe('잔존 13');
    expect(isBossWave(12, true)).toBe(false);
    expect(isBossWave(4, true)).toBe(false);
    // Huge wave numbers are clamped safely.
    expect(buildWave(1_000_000, true).wave).toBe(100000);
    expect(buildWave(Number.POSITIVE_INFINITY, true).wave).toBe(100000);
    expect(buildWave(Number.NEGATIVE_INFINITY, true).wave).toBe(13);
    expect(buildWave(Number.NaN, true).wave).toBe(13);
  });

  it('names endless waves 잔존 N', () => {
    for (const wave of [13, 14, 15, 16, 20, 24, 37]) {
      expect(getWaveName(wave, true)).toBe(`잔존 ${wave}`);
      expect(buildWave(wave, true).name).toBe(`잔존 ${wave}`);
      expect(getWavePreview(wave, true).name).toBe(`잔존 ${wave}`);
    }
  });

  it('wave 13 has a reasonable size and contains every regular type plus maimed', () => {
    const def = buildWave(13, true);
    expectValidSchedule(def, 'endless 13');
    expect(def.isBoss).toBe(false);
    expect(def.entries.length).toBeGreaterThanOrEqual(28);
    expect(def.entries.length).toBeLessThanOrEqual(45);
    for (const type of ['walker', 'runner', 'brute', 'screamer'] as EnemyType[]) {
      expect(byType(def.entries, type).length, `endless 13 has ${type}`).toBeGreaterThan(0);
    }
    const maimed = def.entries.filter((entry) => entry.variant === 'maimed');
    expect(maimed.length).toBeGreaterThan(0);
    expect(maimed.some((entry) => entry.type === 'walker')).toBe(true);
    expect(maimed.some((entry) => entry.type === 'runner')).toBe(true);
    expect(byType(def.entries, 'colossus')).toHaveLength(0);
    // Continuity from the end of the campaign: wave 13 is at least as hard as wave 12.
    const m12 = mult(buildWave(12, false));
    const m13 = mult(def);
    expect(m13.hp).toBeGreaterThan(m12.hp);
    expect(m13.speed).toBeGreaterThanOrEqual(m12.speed);
    expect(m13.reward).toBeGreaterThanOrEqual(1);
  });

  it('every endless wave has valid sorted entries with maimed limbs', () => {
    for (let wave = 13; wave <= 40; wave += 1) {
      const def = buildWave(wave, true);
      expect(def.wave).toBe(wave);
      expectValidSchedule(def, `endless ${wave}`);
      expect(def.entries.length).toBeLessThanOrEqual(60);
      const maimed = def.entries.filter((entry) => entry.variant === 'maimed');
      expect(maimed.length, `endless ${wave} maimed`).toBeGreaterThan(0);
      // Non-boss entries share the wave-level multipliers.
      const m = mult(def);
      for (const entry of def.entries) {
        if (entry.type === 'colossus') continue;
        expect(entry.hpMultiplier).toBe(m.hp);
        expect(entry.speedMultiplier).toBe(m.speed);
        expect(entry.rewardMultiplier).toBe(m.reward);
      }
    }
  });

  it('scales hp, speed and reward monotonically from wave 13 to 16', () => {
    const series = [13, 14, 15, 16].map((wave) => mult(buildWave(wave, true)));
    for (let i = 1; i < series.length; i += 1) {
      expect(series[i].hp).toBeGreaterThan(series[i - 1].hp);
      expect(series[i].speed).toBeGreaterThan(series[i - 1].speed);
      expect(series[i].reward).toBeGreaterThan(series[i - 1].reward);
    }
    expect(series[0]).toEqual({ hp: 2.55, speed: 1.2, reward: 1.05 });
    expect(series[3].hp).toBeCloseTo(2.85, 6);
    expect(series[3].speed).toBeCloseTo(1.26, 6);
    expect(series[3].reward).toBeCloseTo(1.2, 6);
    // +0.1 hp per wave.
    expect(series[1].hp - series[0].hp).toBeCloseTo(0.1, 6);
    expect(series[2].speed - series[1].speed).toBeCloseTo(0.02, 6);
    expect(series[0].reward).toBeCloseTo(1 + 0.05 * (13 - 12), 6);
    expect(series[3].reward).toBeCloseTo(1 + 0.05 * (16 - 12), 6);
  });

  it('speed and reward caps are respected while hp keeps growing', () => {
    const late = mult(buildWave(80, true));
    expect(late.speed).toBe(1.5);
    expect(late.reward).toBe(2.5);
    const later = mult(buildWave(120, true));
    expect(later.hp).toBeGreaterThan(late.hp);
    expect(later.speed).toBe(1.5);
    expect(later.reward).toBe(2.5);
    // Monotonic non-decreasing across a wide range.
    for (let wave = 14; wave <= 60; wave += 1) {
      const prev = mult(buildWave(wave - 1, true));
      const cur = mult(buildWave(wave, true));
      expect(cur.hp).toBeGreaterThan(prev.hp);
      expect(cur.speed).toBeGreaterThanOrEqual(prev.speed);
      expect(cur.reward).toBeGreaterThanOrEqual(prev.reward);
    }
  });

  it('boss appears periodically at waves 16, 20, 24, ... (no boss at 13-15, 17-19)', () => {
    expect(ENDLESS_BOSS_START).toBe(16);
    for (let wave = 13; wave <= 40; wave += 1) {
      const expectedBoss = wave >= 16 && wave % 4 === 0;
      expect(isBossWave(wave, true), `isBossWave(${wave})`).toBe(expectedBoss);
      const def = buildWave(wave, true);
      expect(def.isBoss, `buildWave(${wave}).isBoss`).toBe(expectedBoss);
      const colossi = byType(def.entries, 'colossus');
      expect(colossi, `colossi at ${wave}`).toHaveLength(expectedBoss ? 1 : 0);
      if (expectedBoss) {
        expect(colossi[0].variant).toBe('normal');
        expect(colossi[0].limbs).toBeUndefined();
        expect(colossi[0].at).toBeGreaterThan(2);
      }
    }
    for (const wave of [14, 15, 17, 18, 19, 21, 22, 23, 25]) {
      expect(isBossWave(wave, true)).toBe(false);
    }
    for (const wave of [16, 20, 24, 28, 32, 36, 40]) {
      expect(isBossWave(wave, true)).toBe(true);
    }
  });

  it('endless boss hp scales with the wave', () => {
    const bossHp = (wave: number) => byType(buildWave(wave, true).entries, 'colossus')[0].hpMultiplier;
    expect(bossHp(16)).toBeCloseTo(4.6, 6);
    expect(bossHp(20)).toBeCloseTo(5.6, 6);
    expect(bossHp(24)).toBeCloseTo(6.6, 6);
    expect(bossHp(28)).toBeCloseTo(7.6, 6);
    expect(bossHp(20)).toBeGreaterThan(bossHp(16));
    expect(bossHp(24)).toBeGreaterThan(bossHp(20));
    // Boss hp stays above escort hp on boss waves.
    for (const wave of [16, 20, 24, 28]) {
      expect(bossHp(wave)).toBeGreaterThan(mult(buildWave(wave, true)).hp);
    }
  });

  it('enemy count grows gently and is capped at 60', () => {
    const totals = Array.from({ length: 12 }, (_, i) => buildWave(13 + i, true).entries.length);
    expect(totals[0]).toBe(34);
    for (let i = 1; i < totals.length; i += 1) {
      expect(totals[i]).toBeGreaterThanOrEqual(totals[i - 1]);
    }
    expect(totals[3]).toBeGreaterThan(totals[0]); // wave 16 > wave 13
    expect(buildWave(60, true).entries.length).toBe(60);
    expect(buildWave(70, true).entries.length).toBe(60);
    expect(buildWave(100, true).entries.length).toBe(60);
    expect(buildWave(100000, true).entries.length).toBe(60);
    // Boss waves include the boss inside the total budget.
    expect(buildWave(16, true).entries.length).toBe(42);
    for (let wave = 13; wave <= 70; wave += 1) {
      const total = buildWave(wave, true).entries.length;
      expect(total).toBeLessThanOrEqual(60);
      expect(total).toBeGreaterThan(0);
    }
  });

  it('is deterministic (no randomness) across calls', () => {
    for (const wave of [13, 14, 16, 17, 20, 24, 35, 60]) {
      expect(buildWave(wave, true)).toEqual(buildWave(wave, true));
      expect(getWavePreview(wave, true)).toEqual(getWavePreview(wave, true));
    }
  });
});

describe('waves: normalization of out-of-range campaign input', () => {
  it('clamps campaign waves into 1..12 and falls back on non-finite input', () => {
    expect(buildWave(0, false).wave).toBe(1);
    expect(buildWave(-7, false).wave).toBe(1);
    expect(buildWave(1.9, false).wave).toBe(1);
    expect(buildWave(13, false).wave).toBe(12);
    expect(buildWave(999, false).wave).toBe(12);
    expect(buildWave(Number.NaN, false).wave).toBe(1);
    expect(buildWave(Number.POSITIVE_INFINITY, false).wave).toBe(12);
    expect(buildWave(Number.NEGATIVE_INFINITY, false).wave).toBe(1);
    expect(buildWave(99, false)).toEqual(buildWave(12, false));
    expect(getWaveName(99, false)).toBe('마지막 열기');
    expect(getWaveName(0, false)).toBe('첫 접촉');
    expect(isBossWave(99, false)).toBe(true);
    expect(isBossWave(0, false)).toBe(false);
    expect(getWavePreview(99, false).wave).toBe(12);
    expect(isBossWave(Number.NaN, false)).toBe(false);
    expect(isBossWave(Number.POSITIVE_INFINITY, false)).toBe(true);
  });
});
