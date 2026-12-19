/**
 * Mix headroom / master limiter regression tests (FB-08, R4-04).
 *
 * These tests pin the master-bus headroom policy:
 *  - the live graph uses COMPRESSOR_POLICY (soft-knee safety limiter, fast release)
 *  - at the default volume (0.7 → master gain 0.49) and worst-case variation,
 *    single pistol / explosion / grenade / mechanic / MG-overlap peaks stay
 *    below the compressor threshold (zero static gain reduction), so normal
 *    play is transparent and automatic fire cannot pump the limiter
 *  - at volume 1.0 only soft-knee reduction applies to single loud shots; a
 *    worst-case 7-voice simultaneous stack is still kept below full scale
 *  - output loudness at default volume stays in a healthy range
 *
 * The compressor estimate uses the offline static soft-knee curve from
 * planMetrics.ts. It ignores detector attack/release memory and the browser's
 * exact knee placement; real listening checks remain in docs/AUDIO-REFERENCE.md.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { AudioEngine, DEFAULT_VOLUME, THROTTLE_WINDOWS } from '../../src/audio/audio';
import {
  AMBIENCE_LAYER_NAMES,
  COMPRESSOR_POLICY,
  type AmbienceLayerName,
  type AudioCore,
} from '../../src/audio/core';
import {
  buildDefenderPlan,
  buildExplosionPlan,
  buildGrenadeLaunchPlan,
  buildMechanicPlan,
  buildMgPlan,
  buildPistolPlan,
  type GunSpatial,
  type GunVariant,
} from '../../src/audio/gunPlan';
import type { GunPlan } from '../../src/audio/plan';
import {
  FakeDynamicsCompressorNode,
  FakeGainNode,
  findInput,
  installFakeAudio,
  lastFakeContext,
  uninstallFakeAudio,
} from './fakeAudio';
import {
  compressorGainReductionDb,
  compressorStaticPeak,
  dbToLinear,
  linearToDb,
  renderPlan,
} from './planMetrics';

const SR = 22050;
const NEAR: GunSpatial = { distance: 0, pan: 0 };
/** Master gain at the default settings volume (volume² = 0.7²). */
const DEFAULT_MASTER = DEFAULT_VOLUME * DEFAULT_VOLUME;
const THRESHOLD_LINEAR = dbToLinear(COMPRESSOR_POLICY.thresholdDb);

const WORST_VARIANTS: readonly { name: string; variant: GunVariant }[] = [
  { name: 'gain 1.1, pitch 1.0, jitter 0', variant: { pitch: 1, gain: 1.1, jitter: 0 } },
  { name: 'gain 1.1, pitch 1.045, jitter 1', variant: { pitch: 1.045, gain: 1.1, jitter: 1 } },
  { name: 'gain 1.1, pitch 0.955, jitter 1', variant: { pitch: 0.955, gain: 1.1, jitter: 1 } },
];
const SEEDS = [7, 101, 202, 303, 404] as const;

function peakOf(samples: Float32Array): number {
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const a = Math.abs(samples[i]);
    if (a > peak) peak = a;
  }
  return peak;
}

function rmsOf(samples: Float32Array, seconds: number): number {
  const n = Math.max(1, Math.min(samples.length, Math.round(seconds * SR)));
  let sum = 0;
  for (let i = 0; i < n; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / n);
}

function render(plan: GunPlan, seed: number): Float32Array {
  return renderPlan(plan, { sampleRate: SR, seed, maxSeconds: plan.duration + 0.03 });
}

/** Max rendered pre-compressor peak over the worst-case variants and seeds. */
function worstRawPeak(build: (variant: GunVariant) => GunPlan): number {
  let max = 0;
  for (const { variant } of WORST_VARIANTS) {
    const plan = build(variant);
    for (const seed of SEEDS) {
      const p = peakOf(render(plan, seed));
      if (p > max) max = p;
    }
  }
  return max;
}

afterEach(() => {
  uninstallFakeAudio();
});

/* ------------------------------------------------------------------ */
/* 1. Policy + live graph                                              */
/* ------------------------------------------------------------------ */

describe('master limiter policy and graph', () => {
  it('pins a safety-limiter policy tuned for headroom and MG cadence', () => {
    const p = COMPRESSOR_POLICY;
    // Threshold sits high in the range (linear 0.5–0.71) instead of the old -18 dBFS (0.126).
    expect(p.thresholdDb).toBeGreaterThanOrEqual(-6);
    expect(p.thresholdDb).toBeLessThanOrEqual(-3);
    expect(p.kneeDb).toBeGreaterThanOrEqual(0);
    expect(p.kneeDb).toBeLessThanOrEqual(6);
    expect(p.ratio).toBeGreaterThanOrEqual(2);
    expect(p.ratio).toBeLessThanOrEqual(4);
    expect(p.attackSec).toBeGreaterThanOrEqual(0.001);
    expect(p.attackSec).toBeLessThanOrEqual(0.005);
    // Release is fast enough for automatic fire: ~2x the 50 ms MG throttle, well below 150 ms.
    expect(p.releaseSec).toBeGreaterThanOrEqual(THROTTLE_WINDOWS.mgShot * 2 - 1e-9);
    expect(p.releaseSec).toBeLessThanOrEqual(0.15);
    expect(p.releaseSec).toBeLessThan(0.25); // strictly faster than the old 250 ms release
    expect(THRESHOLD_LINEAR).toBeCloseTo(0.708, 3);
    // Threshold - knee/2 is the start of the soft knee; normal peaks sit below it.
    expect(linearToDb(THRESHOLD_LINEAR) - p.kneeDb / 2).toBeCloseTo(-5, 9);
  });

  it('wires AudioEngine default graph masterGain(0.49) -> compressor(policy) -> destination', async () => {
    installFakeAudio();
    const engine = new AudioEngine();
    await engine.unlock();
    const ctx = lastFakeContext();
    expect(ctx).toBeTruthy();
    if (!ctx) return;

    const comp = findInput(ctx.destination, (n) => n.kind === 'compressor');
    expect(comp).toBeInstanceOf(FakeDynamicsCompressorNode);
    const compressor = comp as FakeDynamicsCompressorNode;
    expect(compressor.outputs).toContain(ctx.destination);
    expect(compressor.threshold.value).toBe(COMPRESSOR_POLICY.thresholdDb);
    expect(compressor.knee.value).toBe(COMPRESSOR_POLICY.kneeDb);
    expect(compressor.ratio.value).toBe(COMPRESSOR_POLICY.ratio);
    expect(compressor.attack.value).toBe(COMPRESSOR_POLICY.attackSec);
    expect(compressor.release.value).toBe(COMPRESSOR_POLICY.releaseSec);

    const master = compressor.inputs.find((n) => n.kind === 'gain');
    expect(master).toBeInstanceOf(FakeGainNode);
    expect((master as FakeGainNode).gain.value).toBeCloseTo(DEFAULT_MASTER, 6);
    // SFX bus and ambience bus both feed the master gain, so every one-shot/mix path passes the limiter.
    expect(master?.inputs.filter((n) => n.kind === 'gain').length).toBeGreaterThanOrEqual(2);
    engine.dispose();
  });
});

/* ------------------------------------------------------------------ */
/* 2. Single-shot headroom                                             */
/* ------------------------------------------------------------------ */

describe('single-shot headroom (worst-case variation, rendered offline)', () => {
  const cases: ReadonlyArray<{
    name: string;
    build: (v: GunVariant) => GunPlan;
    /** Max allowed static gain reduction at volume 1.0 (dB, positive magnitude). */
    maxFullReductionDb: number;
  }> = [
    { name: 'pistol Lv1', build: (v) => buildPistolPlan(1, v, NEAR), maxFullReductionDb: 2.0 },
    { name: 'pistol Lv4', build: (v) => buildPistolPlan(4, v, NEAR), maxFullReductionDb: 2.5 },
    { name: 'defender', build: (v) => buildDefenderPlan(0, v, NEAR), maxFullReductionDb: 0.25 },
    { name: 'mg Lv1', build: (v) => buildMgPlan(1, v, NEAR), maxFullReductionDb: 0.25 },
    { name: 'mg Lv4', build: (v) => buildMgPlan(4, v, NEAR), maxFullReductionDb: 0.25 },
    { name: 'grenade launch Lv4', build: (v) => buildGrenadeLaunchPlan(4, v, NEAR), maxFullReductionDb: 1.25 },
    { name: 'explosion Lv4', build: (v) => buildExplosionPlan('grenade', 4, v, NEAR), maxFullReductionDb: 1.5 },
    { name: 'chain Lv4', build: (v) => buildExplosionPlan('chain', 4, v, NEAR), maxFullReductionDb: 0.25 },
    { name: 'mechanic build', build: (v) => buildMechanicPlan('build', v, NEAR), maxFullReductionDb: 0.5 },
    { name: 'mechanic upgrade', build: (v) => buildMechanicPlan('upgrade', v, NEAR), maxFullReductionDb: 0.5 },
  ];

  it('keeps every single one-shot below the compressor threshold at the default volume', () => {
    for (const c of cases) {
      const rawPeak = worstRawPeak(c.build);
      const defaultPeak = rawPeak * DEFAULT_MASTER;
      // At least 1.4 dB of margin below the threshold (pistol Lv4 worst case: ~3.15 dB,
      // and still ~1.15 dB below the start of the centred soft knee at -5 dBFS).
      expect(defaultPeak, `${c.name} default peak ${defaultPeak.toFixed(3)}`).toBeLessThanOrEqual(
        THRESHOLD_LINEAR * 0.85,
      );
      expect(linearToDb(THRESHOLD_LINEAR / defaultPeak), `${c.name} margin`).toBeGreaterThanOrEqual(1.4);
      expect(compressorGainReductionDb(defaultPeak, COMPRESSOR_POLICY), `${c.name} default GR`).toBe(0);
      // Static output equals the raw peak at default volume (transparent).
      expect(compressorStaticPeak(defaultPeak, COMPRESSOR_POLICY)).toBeCloseTo(defaultPeak, 9);
    }
  });

  it('only soft-knee reduction applies to single shots at volume 1.0 and stays below full scale', () => {
    for (const c of cases) {
      const rawPeak = worstRawPeak(c.build);
      const gr = compressorGainReductionDb(rawPeak, COMPRESSOR_POLICY);
      expect(gr, `${c.name} full-volume GR`).toBeLessThanOrEqual(0);
      expect(-gr, `${c.name} full-volume reduction`).toBeLessThanOrEqual(c.maxFullReductionDb);
      expect(compressorStaticPeak(rawPeak, COMPRESSOR_POLICY), `${c.name} full-volume output`).toBeLessThan(0.95);
    }
  });

  it('keeps default-volume one-shots loud enough (peak and 45 ms RMS floors)', () => {
    const pistol = buildPistolPlan(4, WORST_VARIANTS[0].variant, NEAR);
    const explosion = buildExplosionPlan('grenade', 4, WORST_VARIANTS[0].variant, NEAR);
    const pistolSamples = render(pistol, 303);
    const explosionSamples = render(explosion, 303);

    // Pre-compressor peaks at default volume (no reduction applied, so output == default values).
    const pistolPeakOut = compressorStaticPeak(peakOf(pistolSamples) * DEFAULT_MASTER, COMPRESSOR_POLICY);
    const explosionPeakOut = compressorStaticPeak(peakOf(explosionSamples) * DEFAULT_MASTER, COMPRESSOR_POLICY);
    expect(pistolPeakOut).toBeGreaterThanOrEqual(0.3);
    expect(pistolPeakOut).toBeLessThanOrEqual(0.55);
    expect(explosionPeakOut).toBeGreaterThanOrEqual(0.3);
    expect(explosionPeakOut).toBeLessThanOrEqual(0.55);

    const pistolRms = rmsOf(pistolSamples, 0.045) * DEFAULT_MASTER;
    const explosionRms = rmsOf(explosionSamples, 0.045) * DEFAULT_MASTER;
    expect(pistolRms).toBeGreaterThanOrEqual(0.06);
    expect(explosionRms).toBeGreaterThanOrEqual(0.08);
    // Old fixed -18 dB / 6:1 curve would have reduced these peaks by several dB (see docs).
    expect(compressorGainReductionDb(pistolPeakOut, { thresholdDb: -18, kneeDb: 12, ratio: 6 })).toBeLessThan(-3);
    expect(compressorGainReductionDb(explosionPeakOut, { thresholdDb: -18, kneeDb: 12, ratio: 6 })).toBeLessThan(-3);
  });
});

/* ------------------------------------------------------------------ */
/* 3. MG overlap                                                       */
/* ------------------------------------------------------------------ */

describe('MG overlap headroom (50 ms global throttle)', () => {
  function mgOverlap(level: number, variant: GunVariant, extraVoices = 2): { peak: number; voices: number } {
    const plan = buildMgPlan(level, variant, NEAR);
    const voiceLife = plan.duration + 0.08; // Sfx.play reserves duration + 0.08 s
    const voices = Math.ceil(voiceLife / THROTTLE_WINDOWS.mgShot) + extraVoices;
    const stride = Math.round(THROTTLE_WINDOWS.mgShot * SR);
    const voiceLen = Math.round((plan.duration + 0.03) * SR) + 2;
    const mix = new Float32Array(stride * (voices - 1) + voiceLen);
    for (let k = 0; k < voices; k++) {
      const voice = render(plan, 101 + k * 7);
      const off = k * stride;
      for (let i = 0; i < voice.length && off + i < mix.length; i++) mix[off + i] += voice[i];
    }
    return { peak: peakOf(mix), voices };
  }

  it('stays below threshold at default volume and at volume 1.0 (no compression, no accumulation)', () => {
    for (const level of [1, 4]) {
      for (const { name, variant } of WORST_VARIANTS) {
        const single = peakOf(render(buildMgPlan(level, variant, NEAR), 101));
        const { peak, voices } = mgOverlap(level, variant);
        const label = `MG L${level} (${name})`;
        expect(voices, `${label} overlapping voices`).toBeGreaterThanOrEqual(5);

        // Staggered overlap does not build up amplitude like a coherent stack.
        expect(peak, `${label} overlap vs single`).toBeLessThanOrEqual(single * 1.25);

        const defaultPeak = peak * DEFAULT_MASTER;
        expect(defaultPeak, `${label} default peak`).toBeLessThanOrEqual(THRESHOLD_LINEAR * 0.6);
        expect(compressorGainReductionDb(defaultPeak, COMPRESSOR_POLICY), `${label} default GR`).toBe(0);
        // Even at volume 1.0 the overlap stays under the threshold → zero reduction, no pumping.
        expect(peak, `${label} full-volume peak`).toBeLessThan(THRESHOLD_LINEAR);
        expect(compressorGainReductionDb(peak, COMPRESSOR_POLICY), `${label} full-volume GR`).toBe(0);
      }
    }
  });

  it('release time is not long enough to bridge consecutive MG shots', () => {
    // A 250 ms release used to hold reduction across ~5 throttled shots; the new policy recovers in ~2 slots.
    const slots = COMPRESSOR_POLICY.releaseSec / THROTTLE_WINDOWS.mgShot;
    expect(slots).toBeLessThanOrEqual(3);
    expect(THROTTLE_WINDOWS.mgShot).toBe(0.05);
  });
});

/* ------------------------------------------------------------------ */
/* 4. Worst-case stack safety                                          */
/* ------------------------------------------------------------------ */

describe('worst-case simultaneous stack', () => {
  it('limits extreme multi-voice overlaps below full scale without heavy reduction', () => {
    const v = WORST_VARIANTS[0].variant;
    const stack: GunPlan[] = [
      buildExplosionPlan('grenade', 4, v, NEAR),
      buildExplosionPlan('chain', 4, v, NEAR),
      buildPistolPlan(4, v, NEAR),
      buildMgPlan(4, v, NEAR),
      buildMgPlan(4, { ...v, jitter: 1 }, NEAR),
      buildGrenadeLaunchPlan(4, v, NEAR),
      buildDefenderPlan(4, v, NEAR),
    ];
    const rendered = stack.map((p) => render(p, 11));
    const len = Math.max(...rendered.map((r) => r.length));
    const mix = new Float32Array(len);
    for (const buf of rendered) {
      for (let i = 0; i < buf.length; i++) mix[i] += buf[i];
    }
    const rawPeak = peakOf(mix);
    expect(rawPeak).toBeGreaterThan(THRESHOLD_LINEAR); // genuinely overloaded input

    // Volume 1.0 (master = 1): soft-knee limiting keeps output below 0 dBFS with modest reduction.
    const grFull = compressorGainReductionDb(rawPeak, COMPRESSOR_POLICY);
    expect(-grFull).toBeLessThanOrEqual(12);
    expect(compressorStaticPeak(rawPeak, COMPRESSOR_POLICY)).toBeLessThan(1.0);

    // Default volume (master = 0.49): even this 7-voice stack stays below full scale.
    const defaultPeak = rawPeak * DEFAULT_MASTER;
    const grDefault = compressorGainReductionDb(defaultPeak, COMPRESSOR_POLICY);
    expect(-grDefault).toBeLessThanOrEqual(4.5);
    expect(compressorStaticPeak(defaultPeak, COMPRESSOR_POLICY)).toBeLessThan(1.0);
  });
});

/* ------------------------------------------------------------------ */
/* 5. Feed soundscape ambience budget (concept redesign)               */
/* ------------------------------------------------------------------ */

describe('pod-feed soundscape ambience stays inside the headroom budget', () => {
  /** Read the current target of each of the 12 ambience layer gains from the live fake graph. */
  function readLayerTargets(): Record<AmbienceLayerName, number> {
    const ctx = lastFakeContext();
    if (!ctx) throw new Error('fake context missing');
    const compressor = findInput(ctx.destination, (n) => n.kind === 'compressor');
    const master = compressor?.inputs.find((n) => n.kind === 'gain');
    const ambience = master?.inputs.find(
      (n) => n.kind === 'gain' && n.inputs.filter((x) => x.kind === 'gain').length === AMBIENCE_LAYER_NAMES.length,
    );
    if (!ambience) throw new Error('ambience bus with layer gains not found');
    const layers = ambience.inputs as FakeGainNode[];
    const out = {} as Record<AmbienceLayerName, number>;
    AMBIENCE_LAYER_NAMES.forEach((name, index) => {
      const param = layers[index].gain;
      out[name] = param.lastTarget ?? param.value;
    });
    return out;
  }

  const SENSOR_BED: readonly AmbienceLayerName[] = ['buzz', 'static', 'motor', 'swarm'];
  /** Peak child amplitude of a sensor sweep ping at sweepGain target 1.0 (core.ts: main blip 0.05). */
  const SWEEP_PING_PEAK = 0.05;

  it('keeps new sensor/swarm layers quiet under healthy and critical boss combat, below threshold with a worst explosion', async () => {
    const explosionDefaultPeak =
      worstRawPeak((v) => buildExplosionPlan('grenade', 4, v, NEAR)) * DEFAULT_MASTER;

    const scenarios: ReadonlyArray<{ name: string; coreRatio: number; maxBed: number }> = [
      { name: 'boss combat healthy core', coreRatio: 1, maxBed: 0.18 },
      { name: 'boss combat critical core', coreRatio: 0.05, maxBed: 0.24 },
    ];

    for (const scenario of scenarios) {
      installFakeAudio();
      const engine = new AudioEngine();
      await engine.unlock();
      const ctx = lastFakeContext();
      expect(ctx, scenario.name).toBeTruthy();
      // 24 × 0.25 s = 6 s: enough for swarm density (max ramp 0.18/s) to settle.
      for (let i = 0; i < 24; i++) engine.update('combat', scenario.coreRatio, true, 0.25);
      const targets = readLayerTargets();

      // New layers stay tiny relative to the SFX buses.
      const bedSum = SENSOR_BED.reduce((sum, name) => sum + targets[name], 0);
      expect(targets.buzz, `${scenario.name} buzz`).toBeLessThanOrEqual(0.04);
      expect(targets.static, `${scenario.name} static`).toBeLessThanOrEqual(0.05);
      expect(targets.motor, `${scenario.name} motor`).toBeLessThanOrEqual(0.04);
      expect(targets.swarm, `${scenario.name} swarm`).toBeLessThanOrEqual(0.078);
      expect(targets.sweep, `${scenario.name} sweep`).toBe(1.0);
      expect(bedSum, `${scenario.name} bed sum`).toBeLessThanOrEqual(scenario.maxBed);
      // Old mix targets are untouched by the soundscape addition.
      expect(targets.drone).toBeCloseTo(0.28, 2);
      expect(targets.wind).toBeCloseTo(0.16, 2);
      expect(targets.boss).toBeCloseTo(0.16, 2);

      // Conservative bound: every new layer at full child amplitude + one sweep ping peak.
      const newAmbienceRawBound = bedSum + SWEEP_PING_PEAK * targets.sweep;
      const combinedPeak = explosionDefaultPeak + newAmbienceRawBound * DEFAULT_MASTER;
      expect(combinedPeak, `${scenario.name} explosion + feed bed`).toBeLessThanOrEqual(
        THRESHOLD_LINEAR * 0.85,
      );
      expect(compressorGainReductionDb(combinedPeak, COMPRESSOR_POLICY)).toBe(0);

      // The swarm layer gain is literally swarmLevel × SWARM_LAYER_MAX (0.075).
      const core = (engine as unknown as { core: AudioCore }).core;
      expect(core.swarmLevel()).toBeGreaterThanOrEqual(0.3);
      expect(targets.swarm).toBeLessThanOrEqual(core.swarmLevel() * 0.075 + 0.0015);

      engine.dispose();
      uninstallFakeAudio();
    }
  });
});
