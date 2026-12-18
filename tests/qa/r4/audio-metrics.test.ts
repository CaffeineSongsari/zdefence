/**
 * R4 independent audio-object checks (Stable, Node-only, no WebAudio):
 * - renders the 2nd-pass GunPlans with the offline renderer and reports the
 *   same 0-45 ms spectral/envelope metrics used for the WebGame reference WAVs
 * - verifies duration caps, layer budgets, transient attacks and that every
 *   GameEvent type is covered by AudioEngine
 */
import { describe, expect, it } from 'vitest';
import audioSrc from '../../../src/audio/audio.ts?raw';
import {
  buildDefenderPlan,
  buildExplosionPlan,
  buildGrenadeLaunchPlan,
  buildMechanicPlan,
  buildMgPlan,
  buildPistolPlan,
  GUN_DURATION_CAPS,
  gunVariant,
  type GunSpatial,
} from '../../../src/audio/gunPlan';
import type { GunPlan } from '../../../src/audio/plan';
import { AudioEngine, DEFAULT_VOLUME, isBusyEventType, MAX_EVENTS_PER_CALL, THROTTLE_WINDOWS } from '../../../src/audio/audio';
import { COMPRESSOR_POLICY, MAX_VOICES } from '../../../src/audio/core';
import { planLayersEnd } from '../../../src/audio/plan';
import type { GameEvent } from '../../../src/game/types';
import { analyzeSignal, renderPlan } from '../../audio/planMetrics';

const SR = 22050;
const near: GunSpatial = { distance: 0, pan: 0 };

function metrics(plan: GunPlan) {
  const samples = renderPlan(plan, { sampleRate: SR, seed: 1 });
  const m = analyzeSignal(samples, SR, { windowMs: 45 });
  const layerPeakSum = plan.layers.reduce((a, l) => a + l.gain, 0);
  const bands = {
    low: +m.low_lt500.toFixed(1),
    mid: +m.mid_500_2k.toFixed(1),
    presence: +m.presence_2k_4k.toFixed(1),
    bite: +m.bite_4k_10k.toFixed(1),
    air: +m.air_gt10k.toFixed(1),
  };
  return {
    id: plan.id,
    layers: plan.layers.length,
    duration: plan.duration,
    layerEnd: +planLayersEnd(plan.layers).toFixed(3),
    layerPeakSum: +layerPeakSum.toFixed(3),
    renderedDuration: +m.durationSec.toFixed(3),
    attackMs: +m.attackMs.toFixed(2),
    peak: +m.peak.toFixed(3),
    rms45: +m.rms.toFixed(3),
    centroid: +m.centroidHz.toFixed(0),
    bands,
    tail20: +m.tailTo20DbdMs.toFixed(0),
    tail40: +m.tailTo40DbdMs.toFixed(0),
  };
}

describe('R4 audio objective metrics (2nd-pass plans)', () => {
  it('reports duration/band metrics and stays within documented layer/duration budgets', () => {
    const v = gunVariant(12345);
    const plans: GunPlan[] = [
      buildPistolPlan(1, v, near),
      buildPistolPlan(4, v, near),
      buildDefenderPlan(0, v, near),
      buildMgPlan(1, v, near),
      buildMgPlan(4, v, near),
      buildGrenadeLaunchPlan(4, v, near),
      buildExplosionPlan('grenade', 4, v, near),
      buildExplosionPlan('chain', 4, v, near),
      buildMechanicPlan('build', v, near),
      buildMechanicPlan('upgrade', v, near),
    ];
    const table = plans.map(metrics);
    // Visible in `npx vitest run tests/qa/r4/audio-metrics.test.ts --reporter=verbose`
    console.log('R4_AUDIO_METRICS ' + JSON.stringify(table));

    expect(table.length).toBe(10);
    for (const row of table) {
      expect(row.duration, row.id).toBeGreaterThan(0);
      expect(row.duration, row.id).toBeLessThanOrEqual(GUN_DURATION_CAPS.explosion);
      expect(row.layerEnd, `${row.id} layers must fit plan.duration`).toBeLessThanOrEqual(row.duration + 1e-6);
      expect(row.renderedDuration, row.id).toBeGreaterThan(0.01);
      expect(Number.isFinite(row.centroid)).toBe(true);
      expect(row.centroid).toBeGreaterThanOrEqual(0);
      expect(row.peak).toBeGreaterThan(0);
      expect(row.peak).toBeLessThan(4);
      expect(row.layers).toBeGreaterThanOrEqual(1);
      expect(row.layers).toBeLessThanOrEqual(16);
    }
    // Every plan has a stable, unique id and a cap-defined duration.
    const byId = new Map(table.map((r) => [r.id, r]));
    expect(byId.has('pistol')).toBe(true);
    expect(byId.has('mg')).toBe(true);
    expect(byId.has('defender')).toBe(true);
    expect(byId.has('grenade-launch')).toBe(true);
    expect(byId.has('explosion')).toBe(true);
    expect(byId.has('explosion-chain')).toBe(true);
    expect(byId.get('explosion-chain')!.duration).toBeLessThan(byId.get('explosion')!.duration);
  });

  it('independent 26-event coverage + two-pass starvation guard + throttle sanity', () => {
    const types: GameEvent['type'][] = [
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
    expect(new Set(types).size).toBe(26);
    // Independent static check: dispatch switch cases and the two pass sets in audio.ts cover all 26.
    const cases = new Set([...audioSrc.matchAll(/case '([a-zA-Z]+)':/g)].map((m) => m[1]));
    expect([...cases].sort()).toEqual([...types].sort());
    const setOf = (name: string): string[] => {
      const m = new RegExp(`${name}:[\\s\\S]*?new Set<string>\\(\\[([\\s\\S]*?)\\]\\)`).exec(audioSrc);
      return m ? [...m[1].matchAll(/'([a-zA-Z]+)'/g)].map((x) => x[1]) : [];
    };
    const busy = setOf('BUSY_EVENT_TYPES');
    const rare = setOf('RARE_EVENT_TYPES');
    expect(busy.length + rare.length).toBe(26);
    expect(new Set([...busy, ...rare]).size).toBe(26);
    expect(busy.filter((t) => rare.includes(t))).toEqual([]);
    expect(String(AudioEngine.prototype.handleEvents)).toContain('runPass');
    expect(MAX_EVENTS_PER_CALL).toBeGreaterThanOrEqual(32);
    expect(MAX_VOICES).toBeGreaterThanOrEqual(12);
    expect(THROTTLE_WINDOWS.mgShot).toBeGreaterThanOrEqual(0.03);
    expect(THROTTLE_WINDOWS.mgShot).toBeLessThanOrEqual(0.1);
    expect(isBusyEventType('shot')).toBe(true);
    expect(isBusyEventType('waveStart')).toBe(false);
  });

  it('FB-08 compressor policy: single/MG/stack headroom, no clipping, no excessive loudness loss', () => {
    const policy = COMPRESSOR_POLICY;
    expect(policy.thresholdDb).toBe(-3);
    expect(policy.kneeDb).toBe(4);
    expect(policy.ratio).toBe(4);
    expect(policy.attackSec).toBe(0.002);
    expect(policy.releaseSec).toBe(0.1);
    expect(policy.releaseSec).toBeGreaterThanOrEqual(THROTTLE_WINDOWS.mgShot * 2 - 1e-9);
    expect(THROTTLE_WINDOWS.mgShot).toBe(0.05);

    const thresholdLinear = Math.pow(10, policy.thresholdDb / 20);
    const kneeStartLinear = Math.pow(10, (policy.thresholdDb - policy.kneeDb / 2) / 20);
    // Independent soft-knee curve (centred knee) to check the documented planning model.
    const staticGrDb = (peak: number): number => {
      if (!(peak > 0) || !Number.isFinite(peak)) return 0;
      const db = 20 * Math.log10(peak);
      const T = policy.thresholdDb;
      const K = policy.kneeDb;
      const R = policy.ratio;
      const d = db - (T - K / 2);
      let out: number;
      if (d <= 0) out = db;
      else if (K > 0 && d < K) out = db + (1 / R - 1) * (d * d) / (2 * K);
      else out = T + (db - T) / R;
      return Math.min(0, out - db);
    };
    const outputPeak = (peak: number): number => peak * Math.pow(10, staticGrDb(peak) / 20);

    const render = (p: GunPlan, seed: number) =>
      renderPlan(p, { sampleRate: SR, seed, maxSeconds: p.duration + 0.03 });
    const peakOf = (a: Float32Array): number => {
      let m = 0;
      for (let i = 0; i < a.length; i += 1) if (Math.abs(a[i]) > m) m = Math.abs(a[i]);
      return m;
    };
    const variants = [
      { pitch: 1, gain: 1.1, jitter: 0 },
      { pitch: 1.045, gain: 1.1, jitter: 1 },
      { pitch: 0.955, gain: 1.1, jitter: 1 },
    ];
    const seeds = [7, 101, 202, 303, 404];
    const worstRaw = (build: (v: (typeof variants)[number]) => GunPlan): number => {
      let max = 0;
      for (const v of variants) {
        const plan = build(v);
        for (const seed of seeds) {
          const p = peakOf(render(plan, seed));
          if (p > max) max = p;
        }
      }
      return max;
    };
    const masterDefault = DEFAULT_VOLUME * DEFAULT_VOLUME; // 0.7^2 = 0.49
    expect(masterDefault).toBeCloseTo(0.49, 9);

    const singleBuilders: Array<{ name: string; build: (v: (typeof variants)[number]) => GunPlan }> = [
      { name: 'pistol Lv1', build: (v) => buildPistolPlan(1, v, near) },
      { name: 'pistol Lv4', build: (v) => buildPistolPlan(4, v, near) },
      { name: 'defender', build: (v) => buildDefenderPlan(0, v, near) },
      { name: 'mg Lv1', build: (v) => buildMgPlan(1, v, near) },
      { name: 'mg Lv4', build: (v) => buildMgPlan(4, v, near) },
      { name: 'grenade launch Lv4', build: (v) => buildGrenadeLaunchPlan(4, v, near) },
      { name: 'explosion Lv4', build: (v) => buildExplosionPlan('grenade', 4, v, near) },
      { name: 'chain Lv4', build: (v) => buildExplosionPlan('chain', 4, v, near) },
      { name: 'mechanic build', build: (v) => buildMechanicPlan('build', v, near) },
      { name: 'mechanic upgrade', build: (v) => buildMechanicPlan('upgrade', v, near) },
    ];
    const singles: Record<string, unknown> = {};
    for (const c of singleBuilders) {
      const raw = worstRaw(c.build);
      const def = raw * masterDefault;
      expect(def, `${c.name} default volume below soft-knee start (-5 dBFS)`).toBeLessThan(kneeStartLinear);
      expect(staticGrDb(def), `${c.name} default GR = 0`).toBe(0);
      expect(staticGrDb(raw), `${c.name} full-volume GR bounded`).toBeGreaterThanOrEqual(-6);
      expect(outputPeak(raw), `${c.name} full-volume output < 1.0`).toBeLessThan(1.0);
      singles[c.name] = {
        rawPeak: +raw.toFixed(3),
        rawDbfs: +(20 * Math.log10(raw)).toFixed(1),
        defaultPeak: +def.toFixed(3),
        defaultGrDb: +staticGrDb(def).toFixed(2),
        fullGrDb: +staticGrDb(raw).toFixed(2),
        fullOutputPeak: +outputPeak(raw).toFixed(3),
      };
    }
    // Key values published in docs/AUDIO-REFERENCE.md §4.1 (same renderer/variants/seeds).
    const p1 = singles['pistol Lv1'] as { rawPeak: number };
    const p4 = singles['pistol Lv4'] as { rawPeak: number; fullGrDb: number; fullOutputPeak: number };
    const e4 = singles['explosion Lv4'] as { rawPeak: number };
    const m1 = singles['mg Lv1'] as { rawPeak: number };
    expect(p1.rawPeak).toBeCloseTo(0.903, 2);
    expect(p4.rawPeak).toBeCloseTo(1.006, 2);
    expect(p4.fullGrDb).toBeCloseTo(-2.29, 1);
    expect(p4.fullOutputPeak).toBeCloseTo(0.773, 2);
    expect(e4.rawPeak).toBeCloseTo(0.865, 2);
    expect(m1.rawPeak).toBeCloseTo(0.495, 2);
    // Loudness not hollowed out at default volume.
    const pistolLv4Default = (singles['pistol Lv4'] as { defaultPeak: number }).defaultPeak;
    const explosionDefault = (singles['explosion Lv4'] as { defaultPeak: number }).defaultPeak;
    expect(pistolLv4Default).toBeGreaterThanOrEqual(0.3);
    expect(pistolLv4Default).toBeLessThanOrEqual(0.55);
    expect(explosionDefault).toBeGreaterThanOrEqual(0.3);
    expect(explosionDefault).toBeLessThanOrEqual(0.55);

    // MG 6-voice staggered overlap (4 slots by throttle + 2 margin, as documented).
    const mgVoices: Record<string, unknown> = {};
    for (const level of [1, 4]) {
      const plan = buildMgPlan(level, variants[0], near);
      const stride = Math.round(THROTTLE_WINDOWS.mgShot * SR);
      const voiceCount = 6;
      const voiceLen = Math.round((plan.duration + 0.03) * SR);
      const mix = new Float32Array(stride * (voiceCount - 1) + voiceLen);
      for (let k = 0; k < voiceCount; k += 1) {
        const voice = render(plan, 101 + k * 7);
        const off = k * stride;
        for (let i = 0; i < voice.length && off + i < mix.length; i += 1) mix[off + i] += voice[i];
      }
      const raw = peakOf(mix);
      const def = raw * masterDefault;
      expect(raw, `MG L${level} 6-voice overlap below threshold even at volume 1.0`).toBeLessThan(thresholdLinear);
      expect(staticGrDb(raw)).toBe(0);
      expect(staticGrDb(def)).toBe(0);
      mgVoices[`mg L${level}`] = { voices: voiceCount, rawPeak: +raw.toFixed(3), defaultPeak: +def.toFixed(3) };
    }
    expect((mgVoices['mg L1'] as { rawPeak: number }).rawPeak).toBeGreaterThan(0.35);
    expect((mgVoices['mg L1'] as { rawPeak: number }).rawPeak).toBeLessThan(0.6);

    // Worst-case 7-voice simultaneous stack (same set as documented).
    const stackPlans = [
      buildExplosionPlan('grenade', 4, variants[0], near),
      buildExplosionPlan('chain', 4, variants[0], near),
      buildPistolPlan(4, variants[0], near),
      buildMgPlan(4, variants[0], near),
      buildMgPlan(4, { ...variants[0], jitter: 1 }, near),
      buildGrenadeLaunchPlan(4, variants[0], near),
      buildDefenderPlan(4, variants[0], near),
    ];
    const rendered = stackPlans.map((p) => render(p, 11));
    const maxLen = Math.max(...rendered.map((r) => r.length));
    const stackMix = new Float32Array(maxLen);
    for (const buf of rendered) for (let i = 0; i < buf.length; i += 1) stackMix[i] += buf[i];
    const stackRaw = peakOf(stackMix);
    const stackDefault = stackRaw * masterDefault;
    const stackGrFull = staticGrDb(stackRaw);
    const stackGrDefault = staticGrDb(stackDefault);
    const stackOutFull = outputPeak(stackRaw);
    const stackOutDefault = outputPeak(stackDefault);
    expect(stackRaw).toBeGreaterThan(thresholdLinear);
    expect(stackOutFull).toBeLessThan(1.0);
    expect(-stackGrFull).toBeLessThanOrEqual(12);
    expect(-stackGrDefault).toBeLessThanOrEqual(4.5);
    expect(stackOutDefault).toBeLessThan(1.0);
    expect(stackRaw).toBeCloseTo(2.506, 2);
    expect(stackGrFull).toBeCloseTo(-8.23, 1);
    expect(stackOutFull).toBeCloseTo(0.971, 2);
    expect(stackGrDefault).toBeCloseTo(-3.59, 1);
    expect(stackOutDefault).toBeCloseTo(0.812, 2);

    const rows = {
      policy,
      thresholdLinear: +thresholdLinear.toFixed(4),
      kneeStartLinear: +kneeStartLinear.toFixed(4),
      defaultMasterGain: +masterDefault.toFixed(3),
      singles,
      mg6Overlap: mgVoices,
      sevenVoiceStack: {
        rawPeak: +stackRaw.toFixed(3),
        fullGrDb: +stackGrFull.toFixed(2),
        fullOutputPeak: +stackOutFull.toFixed(3),
        defaultPeak: +stackDefault.toFixed(3),
        defaultGrDb: +stackGrDefault.toFixed(2),
        defaultOutputPeak: +stackOutDefault.toFixed(3),
      },
      note: 'independent soft-knee check with offline renderPlan; real DynamicsCompressor ballistics/listening not modeled',
    };
    console.log('R4_AUDIO_LIMITER ' + JSON.stringify(rows));
  });
});
