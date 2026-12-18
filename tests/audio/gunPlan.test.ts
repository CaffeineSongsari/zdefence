import { describe, expect, it } from 'vitest';
import {
  GUN_DURATION_CAPS,
  airCutoff,
  brightScale,
  buildDefenderPlan,
  buildExplosionPlan,
  buildGrenadeLaunchPlan,
  buildMechanicPlan,
  buildMgPlan,
  buildPistolPlan,
  distanceGain,
  gunVariant,
  panFor,
  spatialFromPosition,
  type GunSpatial,
  type GunVariant,
} from '../../src/audio/gunPlan';
import {
  layerActive,
  planLayersEnd,
  type GunPlan,
  type PlannedFilter,
  type PlannedNoise,
  type PlannedTone,
} from '../../src/audio/plan';
import { analyzeSignal, renderPlan, type SignalMetrics } from './planMetrics';

/* ------------------------------------------------------------------ */
/* Shared fixtures / helpers                                           */
/* ------------------------------------------------------------------ */

/** Explicit listener at the shelter centre (independent of config tuning). */
const LISTENER = { x: 12.55, y: 8.25 };
const NEAR: GunSpatial = spatialFromPosition(12.55, 8.25, LISTENER);
const MID: GunSpatial = spatialFromPosition(9.55, 8.25, LISTENER);
const FAR: GunSpatial = spatialFromPosition(2.55, 8.25, LISTENER);

/** Neutral measured-profile variant (pitch 1, gain 1, mid jitter). */
const NOMINAL: GunVariant = { pitch: 1, gain: 1, jitter: 0.5 };

const SAMPLE_RATE = 22050;
const RENDER_SEED = 7;

// Three variant profiles from gunVariant seeds: low pitch, mid, high pitch.
const VARIANT_LOW = gunVariant(4);
const VARIANT_MID = gunVariant(1);
const VARIANT_HIGH = gunVariant(3);
const VARIANTS: GunVariant[] = [VARIANT_LOW, VARIANT_MID, VARIANT_HIGH];
const SPATIALS: GunSpatial[] = [NEAR, MID, FAR];

const VALID_WAVES = new Set<string>(['sine', 'square', 'sawtooth', 'triangle']);
const VALID_FILTER_TYPES = new Set<string>([
  'lowpass',
  'highpass',
  'bandpass',
  'lowshelf',
  'highshelf',
  'peaking',
  'notch',
  'allpass',
]);

type Axis = 'level' | 'slot' | 'none';

interface PlanCase {
  label: string;
  id: string;
  cap: number;
  axis: Axis;
  build: (arg: number, variant: GunVariant, spatial: GunSpatial) => GunPlan;
}

const PLAN_CASES: PlanCase[] = [
  { label: 'pistol', id: 'pistol', cap: GUN_DURATION_CAPS.pistol, axis: 'level', build: (lv, v, s) => buildPistolPlan(lv, v, s) },
  { label: 'defender', id: 'defender', cap: GUN_DURATION_CAPS.defender, axis: 'slot', build: (sl, v, s) => buildDefenderPlan(sl, v, s) },
  { label: 'mg', id: 'mg', cap: GUN_DURATION_CAPS.mg, axis: 'level', build: (lv, v, s) => buildMgPlan(lv, v, s) },
  {
    label: 'grenade-launch',
    id: 'grenade-launch',
    cap: GUN_DURATION_CAPS.grenadeLaunch,
    axis: 'level',
    build: (lv, v, s) => buildGrenadeLaunchPlan(lv, v, s),
  },
  {
    label: 'explosion',
    id: 'explosion',
    cap: GUN_DURATION_CAPS.explosion,
    axis: 'level',
    build: (lv, v, s) => buildExplosionPlan('grenade', lv, v, s),
  },
  {
    label: 'explosion-chain',
    id: 'explosion-chain',
    cap: GUN_DURATION_CAPS.explosionChain,
    axis: 'level',
    build: (lv, v, s) => buildExplosionPlan('chain', lv, v, s),
  },
  {
    label: 'mechanic-build',
    id: 'mechanic-build',
    cap: GUN_DURATION_CAPS.mechanic,
    axis: 'none',
    build: (_a, v, s) => buildMechanicPlan('build', v, s),
  },
  {
    label: 'mechanic-upgrade',
    id: 'mechanic-upgrade',
    cap: GUN_DURATION_CAPS.mechanic,
    axis: 'none',
    build: (_a, v, s) => buildMechanicPlan('upgrade', v, s),
  },
];

const GUN_CASE_LABELS = ['pistol', 'defender', 'mg', 'grenade-launch', 'explosion', 'explosion-chain'] as const;

function axisValues(axis: Axis): number[] {
  if (axis === 'level') return [1, 2, 3, 4];
  if (axis === 'slot') return [0, 1, 2, 3, 4];
  return [0];
}

function getCase(label: string): PlanCase {
  const found = PLAN_CASES.find((c) => c.label === label);
  if (!found) throw new Error(`Unknown plan case: ${label}`);
  return found;
}

function tones(plan: GunPlan): PlannedTone[] {
  return plan.layers.filter((l): l is PlannedTone => l.kind === 'tone');
}

function noises(plan: GunPlan): PlannedNoise[] {
  return plan.layers.filter((l): l is PlannedNoise => l.kind === 'noise');
}

function sumGain(plan: GunPlan): number {
  return plan.layers.reduce((sum, l) => sum + l.gain, 0);
}

function avgToneFreq(plan: GunPlan): number {
  const ts = tones(plan);
  return ts.length > 0 ? ts.reduce((sum, t) => sum + t.freq, 0) / ts.length : 0;
}

function expectFiniteInRange(value: number, lo: number, hi: number, what: string): void {
  expect(Number.isFinite(value), `${what} should be finite, got ${String(value)}`).toBe(true);
  expect(value, `${what} should be >= ${lo}`).toBeGreaterThanOrEqual(lo);
  expect(value, `${what} should be <= ${hi}`).toBeLessThanOrEqual(hi);
}

function expectValidFilter(filter: PlannedFilter, label: string): void {
  expect(filter && typeof filter === 'object', `${label} filter object`).toBe(true);
  expect(VALID_FILTER_TYPES.has(filter.type), `${label} filter type ${filter.type}`).toBe(true);
  expectFiniteInRange(filter.freq, 20, 16000, `${label} filter.freq`);
  if (filter.freqEnd !== undefined) expectFiniteInRange(filter.freqEnd, 20, 16000, `${label} filter.freqEnd`);
  if (filter.sweep !== undefined) {
    expect(Number.isFinite(filter.sweep), `${label} filter.sweep finite`).toBe(true);
    expect(filter.sweep, `${label} filter.sweep > 0`).toBeGreaterThan(0);
  }
  if (filter.q !== undefined) {
    expect(Number.isFinite(filter.q), `${label} filter.q finite`).toBe(true);
    expect(filter.q, `${label} filter.q > 0`).toBeGreaterThan(0);
  }
}

/** Full schema / range validation for a builder output. */
function expectValidPlan(plan: GunPlan, expectedId: string, cap: number): void {
  expect(plan && typeof plan === 'object', 'plan object').toBe(true);
  expect(plan.id, 'plan.id').toBe(expectedId);
  expect(Array.isArray(plan.layers), 'layers array').toBe(true);
  expect(plan.layers.length, `${expectedId} has layers`).toBeGreaterThan(0);

  expectFiniteInRange(plan.pan, -1, 1, `${expectedId} plan.pan`);
  expect(Number.isFinite(plan.distance), `${expectedId} plan.distance finite`).toBe(true);
  expect(plan.distance, `${expectedId} plan.distance >= 0`).toBeGreaterThanOrEqual(0);
  expectFiniteInRange(plan.airCutoff, 3500, 15000, `${expectedId} plan.airCutoff`);

  expect(Number.isFinite(plan.duration), `${expectedId} duration finite`).toBe(true);
  expect(plan.duration, `${expectedId} duration > 0`).toBeGreaterThan(0);
  expect(plan.duration, `${expectedId} duration <= cap ${cap}`).toBeLessThanOrEqual(cap + 1e-9);
  expect(plan.duration, `${expectedId} duration covers all layers`).toBeGreaterThanOrEqual(
    planLayersEnd(plan.layers) - 1e-6,
  );

  plan.layers.forEach((layer, index) => {
    const label = `${expectedId} layer[${index}](${layer?.kind})`;
    expect(layer && typeof layer === 'object', `${label} object`).toBe(true);
    expect(layer.kind === 'tone' || layer.kind === 'noise', `${label} kind`).toBe(true);

    expect(Number.isFinite(layer.gain), `${label} gain finite`).toBe(true);
    expect(layer.gain, `${label} gain > 0`).toBeGreaterThan(0);
    expect(Number.isFinite(layer.attack), `${label} attack finite`).toBe(true);
    expect(layer.attack, `${label} attack >= 0.0005`).toBeGreaterThanOrEqual(0.0005);
    expect(Number.isFinite(layer.hold), `${label} hold finite`).toBe(true);
    expect(layer.hold, `${label} hold >= 0`).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(layer.decay), `${label} decay finite`).toBe(true);
    expect(layer.decay, `${label} decay > 0`).toBeGreaterThan(0);
    expect(Number.isFinite(layer.when), `${label} when finite`).toBe(true);
    expect(layer.when, `${label} when >= 0`).toBeGreaterThanOrEqual(0);
    if (layer.linear !== undefined) expect(typeof layer.linear, `${label} linear bool`).toBe('boolean');

    if (layer.kind === 'tone') {
      expect(VALID_WAVES.has(layer.wave), `${label} wave ${layer.wave}`).toBe(true);
      expectFiniteInRange(layer.freq, 20, 16000, `${label} freq`);
      if (layer.freqEnd !== undefined) expectFiniteInRange(layer.freqEnd, 20, 16000, `${label} freqEnd`);
      if (layer.sweep !== undefined) {
        expect(Number.isFinite(layer.sweep), `${label} sweep finite`).toBe(true);
        expect(layer.sweep, `${label} sweep > 0`).toBeGreaterThan(0);
      }
      if (layer.detune !== undefined) expect(Number.isFinite(layer.detune), `${label} detune finite`).toBe(true);
      if (layer.filter !== undefined) expectValidFilter(layer.filter, label);
    } else {
      expectValidFilter(layer.filter, label);
      if (layer.rate !== undefined) {
        expect(Number.isFinite(layer.rate), `${label} rate finite`).toBe(true);
        expect(layer.rate, `${label} rate > 0`).toBeGreaterThan(0);
      }
    }
  });
}

/**
 * Fast expect-free validator for the large sanitization matrix: returns a list
 * of violations instead of spending tens of thousands of `expect()` calls.
 */
function planViolations(plan: GunPlan, expectedId: string, cap: number): string[] {
  const out: string[] = [];
  const bad = (msg: string): void => {
    if (out.length < 8) out.push(msg);
  };
  const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
  if (!plan || typeof plan !== 'object') return ['plan is not an object'];
  if (plan.id !== expectedId) bad(`id ${String(plan.id)}`);
  if (!Array.isArray(plan.layers) || plan.layers.length === 0) {
    bad('layers missing');
    return out;
  }
  if (!finite(plan.pan) || plan.pan < -1 || plan.pan > 1) bad(`pan ${String(plan.pan)}`);
  if (!finite(plan.distance) || plan.distance < 0 || plan.distance > 1e6) {
    bad(`distance ${String(plan.distance)}`);
  }
  if (!finite(plan.airCutoff) || plan.airCutoff < 3500 || plan.airCutoff > 15000) {
    bad(`airCutoff ${String(plan.airCutoff)}`);
  }
  if (!finite(plan.duration) || plan.duration <= 0 || plan.duration > cap + 1e-9) {
    bad(`duration ${String(plan.duration)}`);
  }
  if (finite(plan.duration) && plan.duration < planLayersEnd(plan.layers) - 1e-6) {
    bad('duration shorter than layers');
  }
  plan.layers.forEach((layer, i) => {
    if (!layer || typeof layer !== 'object') {
      bad(`layer[${i}] not object`);
      return;
    }
    if (layer.kind !== 'tone' && layer.kind !== 'noise') bad(`layer[${i}] kind`);
    if (!finite(layer.gain) || layer.gain <= 0) bad(`layer[${i}] gain ${String(layer.gain)}`);
    if (!finite(layer.attack) || layer.attack < 0.0005) bad(`layer[${i}] attack ${String(layer.attack)}`);
    if (!finite(layer.hold) || layer.hold < 0) bad(`layer[${i}] hold ${String(layer.hold)}`);
    if (!finite(layer.decay) || layer.decay <= 0) bad(`layer[${i}] decay ${String(layer.decay)}`);
    if (!finite(layer.when) || layer.when < 0) bad(`layer[${i}] when ${String(layer.when)}`);
    if (layer.linear !== undefined && typeof layer.linear !== 'boolean') bad(`layer[${i}] linear`);
    if (layer.kind === 'tone') {
      if (!VALID_WAVES.has(layer.wave)) bad(`layer[${i}] wave ${String(layer.wave)}`);
      if (!finite(layer.freq) || layer.freq < 20 || layer.freq > 16000) {
        bad(`layer[${i}] freq ${String(layer.freq)}`);
      }
      if (
        layer.freqEnd !== undefined &&
        (!finite(layer.freqEnd) || layer.freqEnd < 20 || layer.freqEnd > 16000)
      ) {
        bad(`layer[${i}] freqEnd ${String(layer.freqEnd)}`);
      }
      if (layer.sweep !== undefined && (!finite(layer.sweep) || layer.sweep <= 0)) {
        bad(`layer[${i}] sweep ${String(layer.sweep)}`);
      }
      if (layer.detune !== undefined && !finite(layer.detune)) bad(`layer[${i}] detune`);
    } else {
      if (!layer.filter || typeof layer.filter !== 'object') bad(`layer[${i}] filter missing`);
      if (layer.rate !== undefined && (!finite(layer.rate) || layer.rate <= 0)) {
        bad(`layer[${i}] rate ${String(layer.rate)}`);
      }
    }
    const f = layer.filter;
    if (f && typeof f === 'object') {
      if (!VALID_FILTER_TYPES.has(f.type)) bad(`layer[${i}] filter.type ${String(f.type)}`);
      if (!finite(f.freq) || f.freq < 20 || f.freq > 16000) bad(`layer[${i}] filter.freq ${String(f.freq)}`);
      if (
        f.freqEnd !== undefined &&
        (!finite(f.freqEnd) || f.freqEnd < 20 || f.freqEnd > 16000)
      ) {
        bad(`layer[${i}] filter.freqEnd ${String(f.freqEnd)}`);
      }
      if (f.sweep !== undefined && (!finite(f.sweep) || f.sweep <= 0)) {
        bad(`layer[${i}] filter.sweep ${String(f.sweep)}`);
      }
      if (f.q !== undefined && (!finite(f.q) || f.q <= 0)) bad(`layer[${i}] filter.q ${String(f.q)}`);
    }
  });
  return out;
}

function measure(plan: GunPlan): { full: SignalMetrics; w45: SignalMetrics; nearSamples: Float32Array } {
  const samples = renderPlan(plan, { sampleRate: SAMPLE_RATE, seed: RENDER_SEED });
  return {
    full: analyzeSignal(samples, SAMPLE_RATE),
    w45: analyzeSignal(samples, SAMPLE_RATE, { windowMs: 45 }),
    nearSamples: samples,
  };
}

/* ------------------------------------------------------------------ */
/* 1. Pure helpers                                                     */
/* ------------------------------------------------------------------ */

describe('gunPlan pure helpers', () => {
  it('gunVariant is deterministic, bounded, varied across seeds and safe for bad seeds', () => {
    expect(gunVariant(7)).toEqual(gunVariant(7));
    expect(gunVariant(-3)).toEqual(gunVariant(-3));
    expect(gunVariant(1)).not.toEqual(gunVariant(3));

    const pitches = new Set<string>();
    const gains = new Set<string>();
    const jitters = new Set<string>();
    for (let seed = 0; seed < 20; seed++) {
      const v = gunVariant(seed);
      expectFiniteInRange(v.pitch, 0.955, 1.045, `seed ${seed} pitch`);
      expectFiniteInRange(v.gain, 0.9, 1.1, `seed ${seed} gain`);
      expectFiniteInRange(v.jitter, 0, 1, `seed ${seed} jitter`);
      pitches.add(v.pitch.toFixed(6));
      gains.add(v.gain.toFixed(6));
      jitters.add(v.jitter.toFixed(6));
    }
    expect(pitches.size).toBe(20);
    expect(gains.size).toBe(20);
    expect(jitters.size).toBe(20);

    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const v = gunVariant(bad);
      expect(v).toEqual(gunVariant(0));
      expectFiniteInRange(v.pitch, 0.955, 1.045, 'bad seed pitch');
      expectFiniteInRange(v.gain, 0.9, 1.1, 'bad seed gain');
      expectFiniteInRange(v.jitter, 0, 1, 'bad seed jitter');
    }
    for (const extreme of [1e9, -1e9, 1e6, -1e6, 1e308, -1e308, Number.MAX_VALUE]) {
      const v = gunVariant(extreme);
      expectFiniteInRange(v.pitch, 0.955, 1.045, 'extreme seed pitch');
      expectFiniteInRange(v.gain, 0.9, 1.1, 'extreme seed gain');
      expectFiniteInRange(v.jitter, 0, 1, 'extreme seed jitter');
    }
  });

  it('spatialFromPosition computes listener-relative distance and clamped pan', () => {
    const listener = { x: 10, y: 5 };
    const p = spatialFromPosition(13, 9, listener);
    expect(p.distance).toBeCloseTo(5, 9);
    expect(p.pan).toBeCloseTo(0.5, 9);

    expect(spatialFromPosition(10, 5, listener)).toEqual({ distance: 0, pan: 0 });
    expect(spatialFromPosition(13, 5, listener).pan).toBeCloseTo(0.5, 9);
    expect(spatialFromPosition(16, 5, listener).pan).toBe(1);
    expect(spatialFromPosition(40, 5, listener).pan).toBe(1);
    expect(spatialFromPosition(4, 5, listener).pan).toBe(-1);
    expect(spatialFromPosition(-40, 5, listener).pan).toBe(-1);

    // Pan depends on x only; y contributes to distance.
    const up = spatialFromPosition(13, 25, listener);
    expect(up.pan).toBeCloseTo(0.5, 9);
    expect(up.distance).toBeCloseTo(Math.hypot(3, 20), 9);

    // Explicit listener at the shelter centre: zero distance/pan exactly at it.
    const base = { x: 12.55, y: 8.25 };
    expect(spatialFromPosition(base.x, base.y, base)).toEqual({ distance: 0, pan: 0 });
    expect(spatialFromPosition(base.x + 3, base.y, base).pan).toBeCloseTo(0.5, 9);
    expect(spatialFromPosition(base.x + 100, base.y, base).pan).toBe(1);

    // Default listener: finite, in-range values (do not hardcode config coordinates).
    for (const [x, y] of [
      [0, 0],
      [12.55, 8.25],
      [30, 20],
      [-5, 9],
    ]) {
      const d = spatialFromPosition(x, y);
      expect(Number.isFinite(d.distance)).toBe(true);
      expect(d.distance).toBeGreaterThanOrEqual(0);
      expectFiniteInRange(d.pan, -1, 1, 'default listener pan');
    }
  });

  it('spatialFromPosition survives NaN / Infinity / huge inputs', () => {
    const listener = { x: 10, y: 5 };
    const badNumbers = [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      1e308,
      -1e308,
      1e9,
      -1e9,
    ];
    for (const bad of badNumbers) {
      for (const listenerArg of [listener, undefined]) {
        let s!: GunSpatial;
        expect(() => {
          s = spatialFromPosition(bad, bad, listenerArg);
        }).not.toThrow();
        expect(Number.isFinite(s.distance)).toBe(true);
        expect(s.distance).toBeGreaterThanOrEqual(0);
        expectFiniteInRange(s.pan, -1, 1, 'bad position pan');
      }
    }
    for (const badListener of [
      { x: Number.NaN, y: Number.NaN },
      { x: Number.POSITIVE_INFINITY, y: Number.NEGATIVE_INFINITY },
      { x: 1e308, y: 1e308 },
      null as unknown as { x: number; y: number },
      undefined,
    ]) {
      let s!: GunSpatial;
      expect(() => {
        s = spatialFromPosition(15, 9, badListener);
      }).not.toThrow();
      expect(Number.isFinite(s.distance)).toBe(true);
      expect(s.distance).toBeGreaterThanOrEqual(0);
      expectFiniteInRange(s.pan, -1, 1, 'bad listener pan');
    }
    // Overflowing coordinates fall back to a finite (large) distance.
    const overflow = spatialFromPosition(1e308, 1e308, listener);
    expect(Number.isFinite(overflow.distance)).toBe(true);
    expect(overflow.distance).toBeGreaterThanOrEqual(0);
    expect(overflow.pan).toBe(1);
  });

  it('distanceGain and airCutoff are monotonic non-increasing and bounded', () => {
    const distances = [0, 0.1, 0.5, 1, 2, 4, 8, 12, 18, 30, 60, 200, 1e6];
    let prevGain = Infinity;
    let prevAir = Infinity;
    for (const d of distances) {
      const g = distanceGain(d);
      expectFiniteInRange(g, 0.45, 1, `distanceGain(${d})`);
      expect(g).toBeLessThanOrEqual(prevGain + 1e-12);
      prevGain = g;

      const a = airCutoff(d);
      expectFiniteInRange(a, 3500, 15000, `airCutoff(${d})`);
      expect(a).toBeLessThanOrEqual(prevAir + 1e-9);
      prevAir = a;
    }
    expect(distanceGain(0)).toBe(1);
    expect(distanceGain(1000)).toBe(0.45);
    expect(airCutoff(0)).toBe(15000);
    expect(airCutoff(1000)).toBe(3500);

    // Bad inputs are safe.
    expect(distanceGain(Number.NaN)).toBe(1);
    expect(distanceGain(-5)).toBe(1);
    expectFiniteInRange(distanceGain(Number.POSITIVE_INFINITY), 0.45, 1, 'distanceGain(Infinity)');
    expectFiniteInRange(distanceGain(Number.NEGATIVE_INFINITY), 0.45, 1, 'distanceGain(-Infinity)');
    expect(airCutoff(Number.NaN)).toBe(15000);
    expect(airCutoff(-5)).toBe(15000);
    expectFiniteInRange(airCutoff(Number.POSITIVE_INFINITY), 3500, 15000, 'airCutoff(Infinity)');
    expectFiniteInRange(airCutoff(Number.NEGATIVE_INFINITY), 3500, 15000, 'airCutoff(-Infinity)');

    let prevBright = Infinity;
    for (const d of distances) {
      const b = brightScale(d);
      expectFiniteInRange(b, 0.35, 1, `brightScale(${d})`);
      expect(b).toBeLessThanOrEqual(prevBright + 1e-12);
      prevBright = b;
    }
    expect(brightScale(0)).toBe(1);
    expect(brightScale(Number.NaN)).toBe(1);
  });

  it('panFor clamps to [-1, 1] and handles bad inputs', () => {
    expect(panFor(13, 10)).toBeCloseTo(0.5, 9);
    expect(panFor(7, 10)).toBeCloseTo(-0.5, 9);
    expect(panFor(10, 10)).toBe(0);
    expect(panFor(16, 10)).toBe(1);
    expect(panFor(100, 10)).toBe(1);
    expect(panFor(1e9, 0)).toBe(1);
    expect(panFor(-100, 10)).toBe(-1);
    expect(panFor(-1e9, 0)).toBe(-1);
    expect(panFor(Number.NaN, 0)).toBe(0);
    expect(panFor(Number.POSITIVE_INFINITY, 0)).toBe(0);
    expect(panFor(5, Number.NaN)).toBeCloseTo(5 / 6, 9);
    expect(panFor(Number.NEGATIVE_INFINITY, Number.NaN)).toBe(0);
  });
});

/* ------------------------------------------------------------------ */
/* 2. Plan validity across the full matrix                             */
/* ------------------------------------------------------------------ */

describe('gunPlan plan validity matrix', () => {
  it('every builder × level/slot × variant × spatial yields a schema-valid finite plan', () => {
    expect(NEAR.distance).toBe(0);
    expect(NEAR.pan).toBe(0);
    expect(MID.distance).toBeCloseTo(3, 9);
    expect(MID.pan).toBeCloseTo(-0.5, 9);
    expect(FAR.distance).toBeCloseTo(10, 9);
    expect(FAR.pan).toBe(-1);

    let checked = 0;
    for (const c of PLAN_CASES) {
      for (const arg of axisValues(c.axis)) {
        for (const variant of VARIANTS) {
          for (const spatial of SPATIALS) {
            const plan = c.build(arg, variant, spatial);
            expectValidPlan(plan, c.id, c.cap);
            const expectedPan =
              c.axis === 'slot' ? Math.max(-1, Math.min(1, spatial.pan + (arg - 2) * 0.06)) : spatial.pan;
            expect(plan.pan, `${c.label} pan propagates`).toBeCloseTo(expectedPan, 9);
            expect(plan.distance, `${c.label} distance propagates`).toBeCloseTo(spatial.distance, 9);
            expect(plan.airCutoff, `${c.label} airCutoff follows distance`).toBeCloseTo(
              airCutoff(spatial.distance),
              6,
            );
            checked++;
          }
        }
      }
    }
    expect(checked).toBeGreaterThanOrEqual(240);
  });
});

/* ------------------------------------------------------------------ */
/* 3. Design intent / roles                                            */
/* ------------------------------------------------------------------ */

describe('gunPlan design intent', () => {
  it('gun plans layer tone + noise with a dry 1–2 ms transient attack', () => {
    for (const label of GUN_CASE_LABELS) {
      const c = getCase(label);
      for (const arg of axisValues(c.axis)) {
        for (const variant of VARIANTS) {
          for (const spatial of SPATIALS) {
            const plan = c.build(arg, variant, spatial);
            expect(tones(plan).length, `${label} has tone layers`).toBeGreaterThan(0);
            expect(noises(plan).length, `${label} has noise layers`).toBeGreaterThan(0);

            const ns = noises(plan);
            const earliest = Math.min(...ns.map((n) => n.when));
            for (const n of ns) {
              if (Math.abs(n.when - earliest) < 1e-9) {
                expect(n.attack, `${label} earliest noise attack ${n.attack}`).toBeLessThanOrEqual(0.002 + 1e-9);
              }
            }
            // No transient starting within the first 5 ms may have a slow attack.
            for (const layer of plan.layers) {
              if (layer.when <= 0.005 + 1e-9) {
                expect(layer.attack, `${label} early transient attack at ${layer.when}`).toBeLessThanOrEqual(
                  0.0025 + 1e-9,
                );
              }
            }
          }
        }
      }
    }
  });

  it('avoids long 2–4 kHz tone rings and stacks at most one sub-bass tone', () => {
    const subBassLimited = new Set(['pistol', 'defender', 'mg', 'explosion', 'explosion-chain']);
    for (const c of PLAN_CASES) {
      for (const arg of axisValues(c.axis)) {
        for (const variant of VARIANTS) {
          for (const spatial of SPATIALS) {
            const plan = c.build(arg, variant, spatial);
            const ts = tones(plan);
            for (const t of ts) {
              const active = layerActive(t);
              if (active > 0.06) {
                const lo = Math.min(t.freq, t.freqEnd ?? t.freq);
                const hi = Math.max(t.freq, t.freqEnd ?? t.freq);
                const intersects2to4k = lo <= 4000 && hi >= 2000;
                expect(
                  intersects2to4k,
                  `${c.label} long tone ring ${lo.toFixed(0)}–${hi.toFixed(0)} Hz active ${active.toFixed(3)}s`,
                ).toBe(false);
              }
            }
            if (subBassLimited.has(c.label)) {
              const subs = ts.filter((t) => t.freq <= 140);
              expect(subs.length, `${c.label} sub-bass tone count`).toBeLessThanOrEqual(1);
            }
          }
        }
      }
    }
  });

  it('keeps pistol/defender/MG layer budgets distinct (defender lighter, MG tight)', () => {
    for (const variant of VARIANTS) {
      for (const spatial of SPATIALS) {
        const pistol1 = buildPistolPlan(1, variant, spatial);
        const pistol4 = buildPistolPlan(4, variant, spatial);
        const defender = buildDefenderPlan(0, variant, spatial);
        const mg = buildMgPlan(1, variant, spatial);

        expect(pistol1.layers.length).toBeGreaterThanOrEqual(5);
        expect(pistol4.layers.length).toBeGreaterThanOrEqual(5);
        expect(defender.layers.length).toBeGreaterThanOrEqual(4);
        expect(mg.layers.length).toBe(4);
        expect(mg.duration).toBeLessThanOrEqual(0.14);
        for (const layer of mg.layers) expect(layer.when).toBeLessThanOrEqual(0.03 + 1e-9);

        // Defender's strongest tone/sine is lighter than the pistol's (same variant/spatial).
        const maxTone = (p: GunPlan): number => Math.max(...tones(p).map((t) => t.gain));
        const maxSine = (p: GunPlan): number => Math.max(...tones(p).filter((t) => t.wave === 'sine').map((t) => t.gain));
        expect(maxTone(defender)).toBeLessThan(maxTone(pistol1));
        expect(maxTone(defender)).toBeLessThan(maxTone(pistol4));
        expect(maxSine(defender)).toBeLessThan(maxSine(pistol1));
        expect(tones(defender).some((t) => t.wave === 'sine')).toBe(true);
        expect(tones(pistol1).some((t) => t.wave === 'sine')).toBe(true);
      }
    }
  });

  it('builds the grenade launch as a chesty sweep with a coherent low pressure tail', () => {
    for (const level of [1, 2, 3, 4]) {
      for (const variant of VARIANTS) {
        for (const spatial of SPATIALS) {
          const plan = buildGrenadeLaunchPlan(level, variant, spatial);
          expect(plan.duration).toBeGreaterThanOrEqual(0.75);
          expect(plan.duration).toBeLessThanOrEqual(0.85);

          const ts = tones(plan);
          const main = ts.find(
            (t) =>
              t.freq >= 300 &&
              t.freqEnd !== undefined &&
              t.freqEnd <= 120 &&
              t.sweep !== undefined &&
              t.sweep >= 0.2 &&
              t.sweep <= 0.25,
          );
          expect(main, 'chesty downward sweep tone').toBeDefined();

          const tail = ts.find(
            (t) =>
              t.when >= 0.12 &&
              t.when <= 0.17 &&
              t.freq >= 100 &&
              t.freq <= 120 &&
              t.freqEnd !== undefined &&
              t.freqEnd >= 35 &&
              t.freqEnd <= 50 &&
              layerActive(t) >= 0.5,
          );
          expect(tail, 'pressure-tail tone').toBeDefined();
          // Natural decay, not a hard gate: long decay portion.
          expect(tail?.decay).toBeGreaterThanOrEqual(0.5);

          // Tail sits after the launch body, never later than 0.17 s.
          expect(tail?.when).toBeGreaterThan(main?.when ?? 0);
        }
      }
    }
  });

  it('makes the explosion heavy/long and the chain shorter, higher and quieter', () => {
    for (const level of [1, 2, 3, 4]) {
      for (const variant of VARIANTS) {
        for (const spatial of SPATIALS) {
          const boom = buildExplosionPlan('grenade', level, variant, spatial);
          const chain = buildExplosionPlan('chain', level, variant, spatial);

          expect(boom.layers.length).toBeGreaterThanOrEqual(6);
          expect(boom.layers.length, 'explosion has more layers than chain').toBeGreaterThan(chain.layers.length);
          expect(boom.duration).toBeGreaterThanOrEqual(0.85);
          expect(boom.duration).toBeLessThanOrEqual(1.15);

          expect(chain.duration).toBeLessThan(0.6);
          expect(chain.duration).toBeLessThan(boom.duration);

          const pitchRatio = avgToneFreq(chain) / avgToneFreq(boom);
          expect(pitchRatio, 'chain tone pitch ratio').toBeGreaterThanOrEqual(1.08);
          expect(pitchRatio, 'chain tone pitch ratio').toBeLessThanOrEqual(1.3);
          expect(sumGain(chain), 'chain total gain lower').toBeLessThan(sumGain(boom));
        }
      }
    }
  });

  it('builds mechanic plans as two clack clusters with metallic rings and no noise slide', () => {
    for (const variant of VARIANTS) {
      for (const spatial of SPATIALS) {
        const build = buildMechanicPlan('build', variant, spatial);
        const upgrade = buildMechanicPlan('upgrade', variant, spatial);

        for (const [kind, plan] of [
          ['build', build],
          ['upgrade', upgrade],
        ] as const) {
          const ns = noises(plan).slice().sort((a, b) => a.when - b.when);
          expect(ns.length, `${kind} has exactly two noise clacks`).toBe(2);
          const [clack1, clack2] = ns;
          expect(clack1.when).toBeGreaterThanOrEqual(0.01);
          expect(clack1.when).toBeLessThanOrEqual(0.03);
          expect(clack2.when).toBeGreaterThanOrEqual(0.14);
          expect(clack2.when).toBeLessThanOrEqual(0.2);
          expect(clack2.when - clack1.when).toBeGreaterThanOrEqual(0.1);

          // No long broadband noise slide.
          for (const n of ns) expect(layerActive(n), `${kind} clack noise active`).toBeLessThanOrEqual(0.12);

          // Each clack has a short metallic ring in 2.2–3.4 kHz.
          const ts = tones(plan);
          for (const clack of ns) {
            const ring = ts.find(
              (t) =>
                Math.abs(t.when - clack.when) <= 0.01 &&
                t.freq >= 2200 &&
                t.freq <= 3400 &&
                (t.freqEnd === undefined || (t.freqEnd >= 2100 && t.freqEnd <= 3400)) &&
                layerActive(t) <= 0.06,
            );
            expect(ring, `${kind} metallic ring near ${clack.when.toFixed(3)}s`).toBeDefined();
          }
        }

        // Upgrade adds one rising confirm tone at ~0.24 s and lasts longer.
        const risingBuild = tones(build).filter((t) => t.when >= 0.22 && t.when <= 0.26);
        const risingUpgrade = tones(upgrade).filter(
          (t) => t.when >= 0.22 && t.when <= 0.26 && t.freqEnd !== undefined && t.freqEnd > t.freq,
        );
        expect(risingBuild).toHaveLength(0);
        expect(risingUpgrade.length).toBeGreaterThanOrEqual(1);
        expect(upgrade.layers.length).toBe(build.layers.length + 1);
        expect(upgrade.duration).toBeGreaterThan(build.duration);
      }
    }
  });

  it('scales pistol and MG plans sensibly with level', () => {
    for (const variant of VARIANTS) {
      for (const spatial of SPATIALS) {
        const pistol = [1, 2, 3, 4].map((lv) => buildPistolPlan(lv, variant, spatial));
        const sums = pistol.map(sumGain);
        for (let i = 1; i < sums.length; i++) {
          expect(sums[i], `pistol L${i + 1} integrated gain >= L${i}`).toBeGreaterThanOrEqual(sums[i - 1] - 1e-9);
        }
        expect(sums[3]).toBeGreaterThanOrEqual(sums[0]);
        expect(sums[3]).toBeGreaterThan(sums[0]); // strictly heavier
        const lowPistol = pistol.map((p) => tones(p)[0]);
        for (let i = 1; i < lowPistol.length; i++) {
          expect(lowPistol[i].freq, 'pistol low body pitch drops with level').toBeLessThanOrEqual(
            lowPistol[i - 1].freq + 1e-9,
          );
          expect(lowPistol[i].gain, 'pistol low body gain rises with level').toBeGreaterThanOrEqual(
            lowPistol[i - 1].gain - 1e-9,
          );
        }
        expect(lowPistol[3].freq).toBeLessThan(lowPistol[0].freq);
        expect(lowPistol[3].gain).toBeGreaterThan(lowPistol[0].gain);

        const mg = [1, 2, 3, 4].map((lv) => buildMgPlan(lv, variant, spatial));
        for (let i = 1; i < mg.length; i++) {
          expect(mg[i].duration, `MG L${i + 1} duration >= L${i}`).toBeGreaterThanOrEqual(mg[i - 1].duration - 1e-9);
        }
        expect(mg[3].duration).toBeGreaterThanOrEqual(mg[0].duration);
        const mgTone = mg.map((p) => tones(p)[0]);
        const mgFilter = mg.map((p) => noises(p)[0].filter.freq);
        for (let i = 1; i < mg.length; i++) {
          expect(mgTone[i].freq, 'MG pitch drops with level').toBeLessThanOrEqual(mgTone[i - 1].freq + 1e-6);
          expect(mgFilter[i], 'MG filter pitch drops with level').toBeLessThanOrEqual(mgFilter[i - 1] + 1e-6);
        }
        expect(mgTone[3].freq).toBeLessThanOrEqual(mgTone[0].freq);
      }
    }
  });
});

/* ------------------------------------------------------------------ */
/* 4. Variation                                                        */
/* ------------------------------------------------------------------ */

describe('gunPlan variation', () => {
  it('different seeds change layer frequencies and gains; same seed+args is identical', () => {
    const seedA = 1;
    const seedB = 3;
    const variantA = gunVariant(seedA);
    const variantB = gunVariant(seedB);
    // Sanity: these seed profiles really differ in pitch and gain.
    expect(Math.abs(variantA.pitch / variantB.pitch - 1)).toBeGreaterThan(0.02);
    expect(Math.abs(variantA.gain / variantB.gain - 1)).toBeGreaterThan(0.02);

    for (const c of PLAN_CASES) {
      const arg = c.axis === 'level' ? 2 : c.axis === 'slot' ? 2 : 0;
      const a = c.build(arg, variantA, NEAR);
      const b = c.build(arg, variantB, NEAR);
      const aAgain = c.build(arg, gunVariant(seedA), NEAR);
      expect(a, `${c.label} deterministic`).toEqual(aAgain);
      expect(JSON.stringify(b)).not.toBe(JSON.stringify(a));

      expect(b.layers.length, `${c.label} layer count stable`).toBe(a.layers.length);
      let maxFreqRel = 0;
      let maxGainRel = 0;
      for (let i = 0; i < a.layers.length; i++) {
        const la = a.layers[i];
        const lb = b.layers[i];
        maxGainRel = Math.max(maxGainRel, Math.abs(lb.gain / la.gain - 1));
        if (la.kind === 'tone' && lb.kind === 'tone') {
          maxFreqRel = Math.max(maxFreqRel, Math.abs(lb.freq / la.freq - 1));
        } else if (la.kind === 'noise' && lb.kind === 'noise') {
          maxFreqRel = Math.max(maxFreqRel, Math.abs(lb.filter.freq / la.filter.freq - 1));
        }
      }
      // Gain varies by the variant's gain multiplier (~0.9046 vs ~1.0588 for seeds 1/3).
      expect(maxFreqRel, `${c.label} frequency varies across seeds`).toBeGreaterThan(0.01);
      expect(maxGainRel, `${c.label} gain varies across seeds`).toBeGreaterThan(0.01);
    }
  });

  it('defender slots spread pitch and pan deterministically', () => {
    const s0 = buildDefenderPlan(0, NOMINAL, NEAR);
    const s4 = buildDefenderPlan(4, NOMINAL, NEAR);
    const tone0 = tones(s0)[0];
    const tone4 = tones(s4)[0];
    const pitchRatio = tone4.freq / tone0.freq;
    expect(pitchRatio, 'slot 4 pitch >= slot 0 pitch + 2%').toBeGreaterThanOrEqual(1.02);
    expect(pitchRatio).toBeCloseTo(1.03 / 0.97, 4);
    expect(s4.pan - s0.pan, 'slot pan offset').toBeCloseTo(0.24, 6);
    expect(s0.pan).toBeLessThan(s4.pan);

    // Slot-specific plans are deterministic and differ across slots.
    expect(buildDefenderPlan(3, gunVariant(9), MID)).toEqual(buildDefenderPlan(3, gunVariant(9), MID));
    const midSlots = [0, 1, 2, 3, 4].map((sl) => buildDefenderPlan(sl, NOMINAL, NEAR));
    const pans = midSlots.map((p) => p.pan);
    for (let i = 1; i < pans.length; i++) expect(pans[i]).toBeGreaterThan(pans[i - 1]);
  });
});

/* ------------------------------------------------------------------ */
/* 5. Spatial behaviour                                                */
/* ------------------------------------------------------------------ */

describe('gunPlan spatial shaping', () => {
  it('propagates pan and distance, with defender slot offsets clamped to [-1, 1]', () => {
    const rightPos = spatialFromPosition(14.55, 8.25, LISTENER);
    expect(rightPos.pan).toBeCloseTo(1 / 3, 9);
    for (const c of PLAN_CASES) {
      const arg = c.axis === 'slot' ? 2 : 1;
      const plan = c.build(arg, NOMINAL, rightPos);
      expect(plan.pan, `${c.label} pan`).toBeCloseTo(rightPos.pan, 9);
      expect(plan.distance, `${c.label} distance`).toBeCloseTo(rightPos.distance, 9);
    }

    // Extreme right: spatial pan already clamps to 1; defender slots stay within [-1, 1].
    const extremeRight = spatialFromPosition(40, 8.25, LISTENER);
    expect(extremeRight.pan).toBe(1);
    expect(buildPistolPlan(1, NOMINAL, extremeRight).pan).toBe(1);
    expect(buildDefenderPlan(0, NOMINAL, extremeRight).pan).toBeCloseTo(0.88, 9);
    expect(buildDefenderPlan(4, NOMINAL, extremeRight).pan).toBe(1);
    for (let slot = 0; slot <= 4; slot++) {
      expectFiniteInRange(buildDefenderPlan(slot, NOMINAL, extremeRight).pan, -1, 1, 'defender right pan');
    }

    // Extreme left: symmetric clamp.
    const extremeLeft = spatialFromPosition(-40, 8.25, LISTENER);
    expect(extremeLeft.pan).toBe(-1);
    expect(buildDefenderPlan(0, NOMINAL, extremeLeft).pan).toBe(-1);
    expect(buildDefenderPlan(4, NOMINAL, extremeLeft).pan).toBeCloseTo(-0.88, 9);
    for (let slot = 0; slot <= 4; slot++) {
      expectFiniteInRange(buildDefenderPlan(slot, NOMINAL, extremeLeft).pan, -1, 1, 'defender left pan');
    }

    // Near listener at the base: zero distance and centred.
    const near = spatialFromPosition(12.55, 8.25, LISTENER);
    expect(near).toEqual({ distance: 0, pan: 0 });
    for (const c of PLAN_CASES) {
      const arg = c.axis === 'slot' ? 2 : 1;
      const plan = c.build(arg, NOMINAL, near);
      expect(plan.pan).toBe(0);
      expect(plan.distance).toBe(0);
      expect(plan.airCutoff).toBe(15000);
    }
  });

  it('applies distance gain to every layer and extra bright-layer attenuation', () => {
    const dg = distanceGain(FAR.distance);
    const bs = brightScale(FAR.distance);
    expect(dg).toBeLessThan(0.8);
    expect(bs).toBeLessThan(0.7);

    const compareSpatial = (label: string, near: GunPlan, far: GunPlan): void => {
      expect(far.layers.length, `${label} same layer count`).toBe(near.layers.length);
      expect(sumGain(far), `${label} far total gain lower`).toBeLessThan(sumGain(near) * dg + 1e-9);
      expect(sumGain(far)).toBeLessThan(sumGain(near));

      const brightIdx: number[] = [];
      for (let i = 0; i < near.layers.length; i++) {
        const ratio = far.layers[i].gain / near.layers[i].gain;
        const isPlain = Math.abs(ratio - dg) < 1e-6;
        const isBright = Math.abs(ratio - dg * bs) < 1e-6;
        expect(isPlain || isBright, `${label} layer ${i} ratio ${ratio.toFixed(4)} is dg or dg*bright`).toBe(true);
        if (isBright) {
          brightIdx.push(i);
          expect(ratio, `${label} bright layer ${i} attenuated at least as much as body`).toBeLessThanOrEqual(
            dg + 1e-9,
          );
        }
      }
      expect(brightIdx.length, `${label} has bright layers`).toBeGreaterThan(0);

      const brightGain = (plan: GunPlan): number => brightIdx.reduce((sum, i) => sum + plan.layers[i].gain, 0);
      const nearFrac = brightGain(near) / sumGain(near);
      const farFrac = brightGain(far) / sumGain(far);
      expect(nearFrac).toBeGreaterThan(0);
      expect(farFrac, `${label} bright gain fraction drops with distance`).toBeLessThan(nearFrac);
    };

    for (const variant of VARIANTS) {
      for (const level of [1, 4]) {
        compareSpatial(
          `pistol L${level}`,
          buildPistolPlan(level, variant, NEAR),
          buildPistolPlan(level, variant, FAR),
        );
        compareSpatial(`mg L${level}`, buildMgPlan(level, variant, NEAR), buildMgPlan(level, variant, FAR));
        compareSpatial(
          `explosion L${level}`,
          buildExplosionPlan('grenade', level, variant, NEAR),
          buildExplosionPlan('grenade', level, variant, FAR),
        );
      }
    }
  });
});

/* ------------------------------------------------------------------ */
/* 6. Sanitization                                                     */
/* ------------------------------------------------------------------ */

describe('gunPlan sanitization', () => {
  const badVariants: unknown[] = [
    null,
    undefined,
    Number.NaN,
    { pitch: Number.NaN, gain: Number.POSITIVE_INFINITY, jitter: Number.NEGATIVE_INFINITY },
    { pitch: 1e9, gain: -1e9, jitter: 1e9 },
    { pitch: -1e9, gain: 1e9, jitter: -1 },
  ];
  const badSpatials: unknown[] = [
    null,
    undefined,
    Number.NaN,
    { distance: Number.NaN, pan: Number.NaN },
    { distance: Number.POSITIVE_INFINITY, pan: Number.POSITIVE_INFINITY },
    { distance: Number.NEGATIVE_INFINITY, pan: Number.NEGATIVE_INFINITY },
    { distance: 1e9, pan: 1e9 },
    { distance: -1e9, pan: -1e9 },
  ];
  const badArgs: unknown[] = [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    1e9,
    -1e9,
    0,
    -5,
    undefined,
    null,
    'loud',
    {},
  ];

  it('level/slot builders clamp invalid arguments and never throw', () => {
    const violations: string[] = [];
    let checked = 0;
    for (const c of PLAN_CASES) {
      if (c.axis === 'none') continue;
      for (const rawArg of badArgs) {
        for (const rawVariant of badVariants) {
          for (const rawSpatial of badSpatials) {
            checked++;
            let plan: GunPlan;
            try {
              plan = c.build(rawArg as number, rawVariant as GunVariant, rawSpatial as GunSpatial);
            } catch (err) {
              violations.push(`${c.label} arg=${String(rawArg)} threw: ${String(err)}`);
              continue;
            }
            const problems = planViolations(plan, c.id, c.cap);
            if (problems.length > 0) {
              violations.push(
                `${c.label} arg=${String(rawArg)} variant=${String(rawVariant)} spatial=${String(rawSpatial)}: ${problems.join('; ')}`,
              );
            }
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(3000);
    expect(violations.slice(0, 10)).toEqual([]);
  });

  it('NaN/absent modifiers fall back to documented defaults', () => {
    const defaultVariant: GunVariant = { pitch: 1, gain: 1, jitter: 0 };
    const zeroSpatial: GunSpatial = { distance: 0, pan: 0 };
    const weirdVariant = { pitch: Number.NaN, gain: Number.NaN, jitter: Number.NaN } as GunVariant;
    const weirdSpatial = { distance: Number.NaN, pan: Number.NaN } as GunSpatial;
    const nullVariant = null as unknown as GunVariant;
    const nullSpatial = null as unknown as GunSpatial;

    expect(buildPistolPlan(Number.NaN, weirdVariant, weirdSpatial)).toEqual(
      buildPistolPlan(1, defaultVariant, zeroSpatial),
    );
    expect(buildPistolPlan(undefined as unknown as number, nullVariant, nullSpatial)).toEqual(
      buildPistolPlan(1, defaultVariant, zeroSpatial),
    );
    expect(buildPistolPlan(1e9, NOMINAL, NEAR)).toEqual(buildPistolPlan(4, NOMINAL, NEAR));
    expect(buildPistolPlan(-1e9, NOMINAL, NEAR)).toEqual(buildPistolPlan(1, NOMINAL, NEAR));

    expect(buildMgPlan(Number.POSITIVE_INFINITY, NOMINAL, NEAR)).toEqual(buildMgPlan(1, NOMINAL, NEAR));
    expect(buildDefenderPlan(Number.NaN, weirdVariant, zeroSpatial)).toEqual(
      buildDefenderPlan(0, defaultVariant, zeroSpatial),
    );
    expect(buildDefenderPlan(1e9, NOMINAL, NEAR)).toEqual(buildDefenderPlan(4, NOMINAL, NEAR));
    expect(buildDefenderPlan(-1e9, NOMINAL, NEAR)).toEqual(buildDefenderPlan(0, NOMINAL, NEAR));
    expect(buildExplosionPlan('bogus' as unknown as 'grenade' | 'chain', 1, NOMINAL, NEAR).id).toBe('explosion');
    expect(buildExplosionPlan(null as unknown as 'grenade' | 'chain', 1, NOMINAL, NEAR).id).toBe('explosion');
    expect(buildMechanicPlan('bogus' as unknown as 'build' | 'upgrade', NOMINAL, NEAR).id).toBe('mechanic-build');
    expect(buildMechanicPlan(undefined as unknown as 'build' | 'upgrade', NOMINAL, NEAR).id).toBe('mechanic-build');

    // Extreme sanitized spatial values clamp instead of producing NaN/Infinity.
    const farOut = buildPistolPlan(1, NOMINAL, { distance: 1e9, pan: 1e9 });
    expectValidPlan(farOut, 'pistol', GUN_DURATION_CAPS.pistol);
    expect(farOut.pan).toBe(1);
    expect(farOut.distance).toBeGreaterThan(0);
    expect(farOut.distance).toBeLessThanOrEqual(1e6);
    expect(farOut.airCutoff).toBe(3500);
    // Negative / NaN distances collapse to zero (near listener).
    const nearOut = buildPistolPlan(1, NOMINAL, { distance: -1e9, pan: -1e9 });
    expect(nearOut.pan).toBe(-1);
    expect(nearOut.distance).toBe(0);
    expect(nearOut.airCutoff).toBe(15000);
  });
});

/* ------------------------------------------------------------------ */
/* 7. Offline render metrics (22050 Hz, seed 7, 45 ms window)          */
/* ------------------------------------------------------------------ */

describe('gunPlan offline audio profile', () => {
  it('pistol Lv1 near: punchy attack, balanced low/mid weight, short duration', () => {
    const plan = buildPistolPlan(1, NOMINAL, NEAR);
    expect(plan.duration).toBeCloseTo(0.32, 2);
    const { full, w45 } = measure(plan);

    expect(w45.attackMs).toBeGreaterThanOrEqual(0);
    expect(w45.attackMs, 'pistol attackMs').toBeLessThanOrEqual(6);
    expectFiniteInRange(full.centroidHz, 850, 1550, 'pistol centroid');
    expectFiniteInRange(full.low_lt500, 40, 62, 'pistol low_lt500');
    expectFiniteInRange(full.mid_500_2k, 20, 38, 'pistol mid_500_2k');
    expectFiniteInRange(full.presence_2k_4k + full.bite_4k_10k, 8, 28, 'pistol presence+bite');
    expect(full.durationSec, 'pistol measured duration').toBeLessThanOrEqual(0.36);
    expect(w45.rms, 'pistol rms45').toBeGreaterThan(0);
    expect(full.rms, 'pistol full rms').toBeGreaterThan(0);
    expect(full.peak).toBeLessThan(1.2);
  });

  it('MG Lv1 near: tight, low-mid thud, lighter than the pistol', () => {
    const pistol = measure(buildPistolPlan(1, NOMINAL, NEAR));
    const plan = buildMgPlan(1, NOMINAL, NEAR);
    expect(plan.duration).toBeCloseTo(0.1, 2);
    const { full, w45 } = measure(plan);

    expect(w45.attackMs, 'MG attackMs').toBeLessThanOrEqual(4);
    expectFiniteInRange(full.centroidHz, 350, 750, 'MG centroid');
    expectFiniteInRange(full.low_lt500, 60, 84, 'MG low_lt500');
    expectFiniteInRange(full.mid_500_2k, 12, 30, 'MG mid_500_2k');
    expect(full.presence_2k_4k + full.bite_4k_10k, 'MG presence+bite').toBeLessThanOrEqual(14);
    expect(full.durationSec, 'MG measured duration').toBeLessThanOrEqual(0.15);
    expect(full.rms, 'MG full rms lighter than pistol').toBeLessThan(pistol.full.rms * 0.95);
    expect(w45.rms).toBeGreaterThan(0);
  });

  it('defender near: lighter/brighter than the pistol', () => {
    const pistol = measure(buildPistolPlan(1, NOMINAL, NEAR));
    const plan = buildDefenderPlan(0, NOMINAL, NEAR);
    expect(plan.duration).toBeCloseTo(0.19, 2);
    const { full, w45 } = measure(plan);

    expect(full.centroidHz, 'defender brighter than pistol').toBeGreaterThan(pistol.full.centroidHz);
    expect(full.rms, 'defender lighter than pistol').toBeLessThan(pistol.full.rms);
    expect(full.durationSec, 'defender measured duration').toBeLessThanOrEqual(0.22);
    expect(full.low_lt500, 'defender low share').toBeLessThanOrEqual(58);
    expect(w45.rms).toBeGreaterThan(0);
  });

  it('grenade launch: chesty, low, sustained tail', () => {
    const plan = buildGrenadeLaunchPlan(1, NOMINAL, NEAR);
    const { full, w45 } = measure(plan);

    expect(w45.attackMs, 'grenade launch attackMs').toBeLessThanOrEqual(6);
    expect(full.low_lt500, 'grenade launch low_lt500').toBeGreaterThanOrEqual(82);
    expectFiniteInRange(full.centroidHz, 220, 520, 'grenade launch centroid');
    expect(full.tailTo20DbdMs, 'grenade launch tail to -20 dB').toBeGreaterThanOrEqual(200);
    expect(full.peak).toBeLessThan(1.2);
    expect(full.durationSec).toBeGreaterThan(0.5);
  });

  it('explosion: heavy sustained boom; chain is shorter and snappier', () => {
    const boom = measure(buildExplosionPlan('grenade', 1, NOMINAL, NEAR));
    expect(boom.w45.attackMs, 'explosion attackMs').toBeLessThanOrEqual(20);
    expectFiniteInRange(boom.full.low_lt500, 68, 90, 'explosion low_lt500');
    expectFiniteInRange(boom.full.centroidHz, 350, 850, 'explosion centroid');
    expect(boom.full.tailTo20DbdMs, 'explosion tail to -20 dB').toBeGreaterThanOrEqual(100);
    expect(boom.full.peak).toBeLessThan(1.2);

    const chainPlan = buildExplosionPlan('chain', 1, NOMINAL, NEAR);
    const chain = measure(chainPlan);
    expect(chainPlan.duration).toBeLessThanOrEqual(0.6);
    expect(chain.full.durationSec, 'chain measured duration').toBeLessThanOrEqual(0.6);
    // Either brighter or shorter-tailed than the grenade explosion.
    expect(
      chain.full.centroidHz > boom.full.centroidHz || chain.full.tailTo20DbdMs < boom.full.tailTo20DbdMs,
      `chain centroid ${chain.full.centroidHz.toFixed(0)} / tail ${chain.full.tailTo20DbdMs.toFixed(0)} vs boom ${boom.full.centroidHz.toFixed(0)} / ${boom.full.tailTo20DbdMs.toFixed(0)}`,
    ).toBe(true);
    expect(chain.full.rms).toBeLessThan(boom.full.rms);
  });

  it('mechanic build: no clipping, nonzero RMS', () => {
    const plan = buildMechanicPlan('build', NOMINAL, NEAR);
    const { full, w45 } = measure(plan);
    expect(full.peak, 'mechanic build peak below clipping').toBeLessThan(1.2);
    expect(full.peak).toBeGreaterThan(0.05);
    expect(full.rms, 'mechanic build full rms').toBeGreaterThan(0);
    expect(w45.rms, 'mechanic build rms45').toBeGreaterThan(0);

    const upgrade = measure(buildMechanicPlan('upgrade', NOMINAL, NEAR));
    expect(upgrade.full.peak).toBeLessThan(1.2);
    expect(upgrade.full.rms).toBeGreaterThan(0);
  });

  it('far listener: quieter and not brighter than near', () => {
    const near = measure(buildPistolPlan(1, NOMINAL, NEAR));
    const farSpatial = spatialFromPosition(2.55, 8.25, LISTENER);
    expect(farSpatial.distance).toBeCloseTo(10, 9);
    const farPlan = buildPistolPlan(1, NOMINAL, farSpatial);
    const far = measure(farPlan);

    expect(far.full.rms, 'far full rms < 0.7 x near').toBeLessThan(near.full.rms * 0.7);
    expect(far.full.peak).toBeLessThan(near.full.peak);
    // Air absorption never makes the far shot brighter than the near one.
    expect(far.full.centroidHz, 'far centroid not brighter').toBeLessThanOrEqual(near.full.centroidHz * 1.05);
    expect(far.full.low_lt500).toBeGreaterThanOrEqual(near.full.low_lt500 - 1e-9);
  });
});
