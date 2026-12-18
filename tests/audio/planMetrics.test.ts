import { describe, expect, it } from 'vitest';
import type { GunPlan, PlannedLayer, PlannedNoise, PlannedTone } from '../../src/audio/plan';
import {
  analyzeSignal,
  compressorCurveDb,
  compressorGainReductionDb,
  compressorStaticPeak,
  dbToLinear,
  linearToDb,
  renderPlan,
  type SignalMetrics,
} from './planMetrics';

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function makePlan(layers: PlannedLayer[], duration = 0.25): GunPlan {
  return { id: 'test', layers, duration, pan: 0, distance: 0, airCutoff: 20000 };
}

function sine(freq: number, seconds: number, sr: number, amp = 0.8): Float32Array {
  const n = Math.round(seconds * sr);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = amp * Math.sin((2 * Math.PI * freq * i) / sr);
  return out;
}

function bandSum(m: SignalMetrics): number {
  return m.low_lt500 + m.mid_500_2k + m.presence_2k_4k + m.bite_4k_10k + m.air_gt10k;
}

function expectedLength(duration: number, sr: number, maxSeconds?: number): number {
  const limit = Math.min(maxSeconds ?? duration + 0.03, 4.0);
  return Math.ceil(limit * sr);
}

function maxAbsInRange(samples: Float32Array, sr: number, fromSec: number, toSec: number): number {
  const from = Math.max(0, Math.floor(fromSec * sr));
  const to = Math.min(samples.length, Math.ceil(toSec * sr));
  let m = 0;
  for (let i = from; i < to; i++) {
    const a = Math.abs(samples[i]);
    if (a > m) m = a;
  }
  return m;
}

function zeroCrossings(samples: Float32Array, sr: number, fromSec: number, toSec: number): number {
  const from = Math.max(1, Math.floor(fromSec * sr));
  const to = Math.min(samples.length, Math.ceil(toSec * sr));
  let count = 0;
  for (let i = from; i < to; i++) {
    if ((samples[i - 1] < 0 && samples[i] >= 0) || (samples[i - 1] >= 0 && samples[i] < 0)) {
      const prev = samples[i - 1];
      const cur = samples[i];
      if (prev !== 0 || cur !== 0) count++;
    }
  }
  return count;
}

const tone = (over: Partial<PlannedTone> = {}): PlannedTone => ({
  kind: 'tone',
  wave: 'sine',
  freq: 1000,
  gain: 0.5,
  attack: 0.002,
  hold: 0.05,
  decay: 0.1,
  when: 0,
  ...over,
});

const noise = (over: Partial<PlannedNoise> = {}): PlannedNoise => ({
  kind: 'noise',
  gain: 0.4,
  attack: 0.001,
  hold: 0.02,
  decay: 0.08,
  when: 0,
  filter: { type: 'lowpass', freq: 1200, q: 0.707 },
  ...over,
});

/* ------------------------------------------------------------------ */
/* renderPlan: synthesis                                               */
/* ------------------------------------------------------------------ */

describe('renderPlan basic synthesis', () => {
  it('renders a 1 kHz sine with the requested gain, length and silence tail', () => {
    const sr = 16000;
    const plan = makePlan([tone({ freq: 1000, gain: 0.5, attack: 0.002, hold: 0.1, decay: 0.05 })], 0.2);
    const out = renderPlan(plan, { sampleRate: sr });
    expect(out).toBeInstanceOf(Float32Array);
    expect(out.length).toBe(expectedLength(0.2, sr));
    for (let i = 0; i < out.length; i++) expect(Number.isFinite(out[i])).toBe(true);

    // Peak reaches the layer gain (no normalization).
    let peak = 0;
    let peakIndex = 0;
    for (let i = 0; i < out.length; i++) {
      if (Math.abs(out[i]) > peak) {
        peak = Math.abs(out[i]);
        peakIndex = i;
      }
    }
    expect(peak).toBeCloseTo(0.5, 2);
    expect(peakIndex / sr).toBeGreaterThanOrEqual(0.002);

    // Layer ends at 0.152s -> everything after is silent.
    const endSample = Math.ceil((0.002 + 0.1 + 0.05) * sr);
    for (let i = endSample; i < out.length; i++) expect(out[i]).toBe(0);

    const m = analyzeSignal(out, sr);
    expect(m.centroidHz).toBeGreaterThan(950);
    expect(m.centroidHz).toBeLessThan(1050);
    expect(m.mid_500_2k).toBeGreaterThan(95);
    expect(m.peak).toBeCloseTo(peak, 6);
  });

  it('defaults to 16 kHz and supports 22050 Hz; length honours duration + 0.03 and caps', () => {
    const plan = makePlan([tone({ attack: 0.001, hold: 0.01, decay: 0.05 })], 0.2);
    expect(renderPlan(plan).length).toBe(expectedLength(0.2, 16000));
    expect(renderPlan(plan, { sampleRate: 22050 }).length).toBe(expectedLength(0.2, 22050));

    // maxSeconds override and 4.0s hard cap.
    expect(renderPlan(plan, { maxSeconds: 0.05 }).length).toBe(expectedLength(0.2, 16000, 0.05));
    expect(renderPlan(plan, { maxSeconds: 0.1, sampleRate: 22050 }).length).toBe(expectedLength(0.2, 22050, 0.1));
    const longPlan = makePlan([tone()], 10);
    expect(renderPlan(longPlan).length).toBe(4 * 16000);
    expect(renderPlan(longPlan, { sampleRate: 22050, maxSeconds: 99 }).length).toBe(4 * 22050);
    expect(renderPlan(plan, { maxSeconds: 0 }).length).toBe(0);
  });

  it('sums layers without normalization', () => {
    const sr = 16000;
    const single = renderPlan(makePlan([tone({ freq: 1000, gain: 0.3, hold: 0.1, decay: 0.05 })], 0.18), { sampleRate: sr });
    const doubled = renderPlan(
      makePlan(
        [
          tone({ freq: 1000, gain: 0.3, hold: 0.1, decay: 0.05 }),
          tone({ freq: 1000, gain: 0.3, hold: 0.1, decay: 0.05 }),
        ],
        0.18,
      ),
      { sampleRate: sr },
    );
    let p1 = 0;
    let p2 = 0;
    for (let i = 0; i < single.length; i++) {
      p1 = Math.max(p1, Math.abs(single[i]));
      p2 = Math.max(p2, Math.abs(doubled[i]));
    }
    expect(p1).toBeGreaterThan(0.25);
    expect(p2).toBeCloseTo(p1 * 2, 2);
    expect(p2).toBeGreaterThan(0.55); // deliberately not normalized / limited (2 x 0.3)
  });

  it('respects tone `when` offsets and starting phase', () => {
    const sr = 16000;
    const plan = makePlan([tone({ freq: 1000, gain: 0.5, attack: 0.001, hold: 0.03, decay: 0.02, when: 0.02 })], 0.08);
    const out = renderPlan(plan, { sampleRate: sr });
    const startSample = Math.ceil(0.02 * sr);
    for (let i = 0; i < startSample; i++) expect(out[i]).toBe(0);
    expect(Math.abs(out[startSample])).toBeLessThan(0.05); // starts near zero crossing
    expect(out[startSample + 4]).not.toBe(0); // 1 kHz at 16 kHz: quarter period is 4 samples
    const m = analyzeSignal(out, sr);
    expect(m.durationSec).toBeLessThanOrEqual(0.02 + 0.051 + 1 / sr);
  });

  it('models all four oscillator waveform shapes', () => {
    const sr = 16000;
    const base = { freq: 500, gain: 0.5, attack: 0.001, hold: 0.05, decay: 0.02 } as const;
    const peaks: Record<string, number> = {};
    for (const wave of ['sine', 'triangle', 'sawtooth', 'square'] as const) {
      const out = renderPlan(makePlan([tone({ ...base, wave })], 0.1), { sampleRate: sr });
      let peak = 0;
      for (let i = 0; i < out.length; i++) peak = Math.max(peak, Math.abs(out[i]));
      peaks[wave] = peak;
    }
    // Sine peaks at the quarter cycle; triangle/saw/square hit full gain.
    expect(peaks.sine).toBeGreaterThan(0.45);
    expect(peaks.triangle).toBeCloseTo(0.5, 2);
    expect(peaks.sawtooth).toBeCloseTo(0.5, 2);
    expect(peaks.square).toBeCloseTo(0.5, 2);
    for (const wave of ['sine', 'triangle', 'sawtooth', 'square']) {
      expect(peaks[wave]).toBeLessThanOrEqual(0.5 + 1e-6);
    }
  });
});

/* ------------------------------------------------------------------ */
/* renderPlan: envelope semantics                                      */
/* ------------------------------------------------------------------ */

describe('renderPlan envelope semantics', () => {
  it('applies linear attack, hold, exponential decay to ENV_FLOOR and zero after end', () => {
    const sr = 16000;
    // Attack 10ms, hold 20ms, decay 100ms, gain 0.6, 2 kHz carrier.
    const attack = 0.01;
    const hold = 0.02;
    const decay = 0.1;
    const gain = 0.6;
    const plan = makePlan([tone({ freq: 2000, gain, attack, hold, decay })], 0.13);
    const out = renderPlan(plan, { sampleRate: sr });

    // Attack midpoint (t = 5ms): env = 0.3.
    const attackMid = maxAbsInRange(out, sr, 0.0045, 0.0055);
    expect(attackMid).toBeGreaterThan(0.25);
    expect(attackMid).toBeLessThan(0.34);
    // Near end of hold: env ~ gain.
    const holdEnd = maxAbsInRange(out, sr, 0.026, 0.03);
    expect(holdEnd).toBeGreaterThan(gain * 0.9);
    expect(holdEnd).toBeLessThanOrEqual(gain + 1e-6);

    // Decay midpoint (frac 0.5): env = gain * sqrt(ENV_FLOOR / gain).
    const expMid = gain * Math.sqrt(0.0001 / gain);
    const atMid = maxAbsInRange(out, sr, attack + hold + decay * 0.495, attack + hold + decay * 0.505);
    expect(atMid).toBeGreaterThan(expMid * 0.75);
    expect(atMid).toBeLessThan(expMid * 1.25);

    // End of decay: down near ENV_FLOOR, then exactly 0 after the layer ends.
    const endSample = Math.ceil((attack + hold + decay) * sr);
    const nearEnd = maxAbsInRange(out, sr, (endSample - 40) / sr, endSample / sr);
    expect(nearEnd).toBeLessThan(0.002);
    for (let i = endSample; i < out.length; i++) expect(out[i]).toBe(0);
    expect(out.length).toBeGreaterThan(endSample); // has silent padding
  });

  it('applies linear decay to exact zero when `linear` is true', () => {
    const sr = 16000;
    const attack = 0.01;
    const hold = 0.02;
    const decay = 0.1;
    const gain = 0.6;
    const plan = makePlan([tone({ freq: 2000, gain, attack, hold, decay, linear: true })], 0.13);
    const out = renderPlan(plan, { sampleRate: sr });

    // Decay midpoint: linear env = gain / 2.
    const atMid = maxAbsInRange(out, sr, attack + hold + decay * 0.45, attack + hold + decay * 0.55);
    expect(atMid).toBeGreaterThan(0.2);
    expect(atMid).toBeLessThan(0.35);

    // Near end: heading linearly to 0.
    const endSample = Math.ceil((attack + hold + decay) * sr);
    const nearEnd = maxAbsInRange(out, sr, (endSample - 16) / sr, endSample / sr);
    expect(nearEnd).toBeLessThan(0.02);
    for (let i = endSample; i < out.length; i++) expect(out[i]).toBe(0);
  });

  it('longer decay yields longer -20 dB / -40 dB tails', () => {
    const sr = 16000;
    const shortTail = renderPlan(makePlan([tone({ freq: 3000, gain: 0.5, attack: 0.001, hold: 0.01, decay: 0.05 })], 0.08), {
      sampleRate: sr,
    });
    const longTail = renderPlan(makePlan([tone({ freq: 3000, gain: 0.5, attack: 0.001, hold: 0.01, decay: 0.2 })], 0.25), {
      sampleRate: sr,
    });
    const ms = analyzeSignal(shortTail, sr);
    const ml = analyzeSignal(longTail, sr);
    expect(ms.tailTo20DbdMs).toBeGreaterThan(5);
    expect(ms.tailTo40DbdMs).toBeGreaterThan(ms.tailTo20DbdMs);
    expect(ml.tailTo20DbdMs).toBeGreaterThan(ms.tailTo20DbdMs * 2);
    expect(ml.tailTo40DbdMs).toBeGreaterThan(ms.tailTo40DbdMs * 2);
  });
});

/* ------------------------------------------------------------------ */
/* renderPlan: sweep, detune, filter, noise                            */
/* ------------------------------------------------------------------ */

describe('renderPlan pitch, filter and noise approximations', () => {
  it('sweeps oscillator frequency exponentially', () => {
    const sr = 16000;
    const plan = makePlan([tone({ freq: 200, freqEnd: 2000, sweep: 0.05, gain: 0.5, attack: 0.001, hold: 0.005, decay: 0.044 })], 0.07);
    const out = renderPlan(plan, { sampleRate: sr });
    const early = zeroCrossings(out, sr, 0.002, 0.012); // ~252..316 Hz
    const late = zeroCrossings(out, sr, 0.04, 0.05); // ~1589..2000 Hz
    expect(late).toBeGreaterThan(early * 4);
  });

  it('applies detune in cents', () => {
    const sr = 16000;
    const plain = renderPlan(makePlan([tone({ freq: 1000, gain: 0.4, hold: 0.05, decay: 0.03 })], 0.08), { sampleRate: sr });
    const octave = renderPlan(makePlan([tone({ freq: 1000, detune: 1200, gain: 0.4, hold: 0.05, decay: 0.03 })], 0.08), {
      sampleRate: sr,
    });
    expect(analyzeSignal(plain, sr).centroidHz).toBeCloseTo(1000, -1);
    expect(analyzeSignal(octave, sr).centroidHz).toBeGreaterThan(1900);
    expect(analyzeSignal(octave, sr).centroidHz).toBeLessThan(2100);
  });

  it('shapes noise with lowpass, highpass and bandpass RBJ filters', () => {
    const sr = 22050;
    const base: Partial<PlannedNoise> = { gain: 0.4, attack: 0.001, hold: 0.1, decay: 0.05 };
    const noisePlan = (filter: PlannedNoise['filter']): Float32Array =>
      renderPlan(makePlan([noise({ ...base, filter })], 0.16), { sampleRate: sr, seed: 7 });

    const lp = analyzeSignal(noisePlan({ type: 'lowpass', freq: 300, q: 0.707 }), sr);
    expect(lp.low_lt500).toBeGreaterThan(80);
    expect(lp.centroidHz).toBeLessThan(600);

    const hp = analyzeSignal(noisePlan({ type: 'highpass', freq: 3000, q: 0.707 }), sr);
    expect(hp.low_lt500).toBeLessThan(1);
    expect(hp.mid_500_2k).toBeLessThan(2);
    expect(hp.presence_2k_4k + hp.bite_4k_10k + hp.air_gt10k).toBeGreaterThan(98);

    const bpSamples = noisePlan({ type: 'bandpass', freq: 1000, q: 5 });
    const bp = analyzeSignal(bpSamples, sr);
    expect(bp.mid_500_2k).toBeGreaterThan(85);
    // Narrowband noise in a 45 ms snapshot has random bin-to-bin variance, so keep this loose.
    expect(bp.centroidHz).toBeGreaterThan(800);
    expect(bp.centroidHz).toBeLessThan(1400);

    // Filter frequency sweep: bright early, dark later in the same noise burst.
    const sweepDown = noisePlan({ type: 'lowpass', freq: 6000, freqEnd: 250, sweep: 0.04, q: 0.707 });
    const early = analyzeSignal(sweepDown, sr, { windowMs: 8 });
    const late = analyzeSignal(sweepDown, sr, { windowMs: 60 });
    expect(early.centroidHz).toBeGreaterThan(1500);
    expect(late.centroidHz).toBeLessThan(900);
    expect(early.centroidHz).toBeGreaterThan(late.centroidHz * 2);

    // Static cutoffs: bright cutoff is much brighter than a dark one.
    const bright = analyzeSignal(noisePlan({ type: 'lowpass', freq: 6000, q: 0.707 }), sr);
    const dark = analyzeSignal(noisePlan({ type: 'lowpass', freq: 250, q: 0.707 }), sr);
    expect(bright.centroidHz).toBeGreaterThan(dark.centroidHz * 3);
  });

  it('renders filters on tones too (lowpass removes harmonics of a sawtooth)', () => {
    const sr = 22050;
    const open = renderPlan(makePlan([tone({ wave: 'sawtooth', freq: 220, gain: 0.4, hold: 0.05, decay: 0.03 })], 0.09), {
      sampleRate: sr,
    });
    const filtered = renderPlan(
      makePlan(
        [tone({ wave: 'sawtooth', freq: 220, gain: 0.4, hold: 0.05, decay: 0.03, filter: { type: 'lowpass', freq: 260, q: 0.707 } })],
        0.09,
      ),
      { sampleRate: sr },
    );
    const mOpen = analyzeSignal(open, sr);
    const mFiltered = analyzeSignal(filtered, sr);
    expect(mOpen.low_lt500).toBeLessThan(95);
    expect(mFiltered.low_lt500).toBeGreaterThan(mOpen.low_lt500);
  });

  it('noise layers are deterministic per seed and vary by seed/layer index', () => {
    const sr = 16000;
    const plan = makePlan([noise({ gain: 0.3, attack: 0.001, hold: 0.05, decay: 0.05 })], 0.12);
    const a = renderPlan(plan, { sampleRate: sr, seed: 42 });
    const b = renderPlan(plan, { sampleRate: sr, seed: 42 });
    const c = renderPlan(plan, { sampleRate: sr, seed: 43 });
    expect(Array.from(a)).toEqual(Array.from(b));
    expect(Array.from(a)).not.toEqual(Array.from(c));

    // Two noise layers get independent streams (not a doubled copy).
    const two = renderPlan(
      makePlan(
        [
          noise({ gain: 0.3, attack: 0.001, hold: 0.05, decay: 0.05 }),
          noise({ gain: 0.3, attack: 0.001, hold: 0.05, decay: 0.05 }),
        ],
        0.12,
      ),
      { sampleRate: sr, seed: 42 },
    );
    const peakOf = (arr: Float32Array): number => arr.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    expect(peakOf(two)).toBeLessThan(peakOf(a) * 2);

    // Wide-open filtered white noise spreads energy across all bands available below Nyquist.
    const wide = renderPlan(
      makePlan([noise({ gain: 0.3, attack: 0.001, hold: 0.05, decay: 0.05, filter: { type: 'lowpass', freq: 7000, q: 0.707 } })], 0.12),
      { sampleRate: sr, seed: 42 },
    );
    const m = analyzeSignal(wide, sr);
    expect(m.low_lt500).toBeGreaterThan(2);
    expect(m.mid_500_2k).toBeGreaterThan(8);
    expect(m.presence_2k_4k).toBeGreaterThan(10);
    expect(m.bite_4k_10k).toBeGreaterThan(20);
    expect(bandSum(m)).toBeCloseTo(100, 1);
  });
});

/* ------------------------------------------------------------------ */
/* renderPlan: robustness                                              */
/* ------------------------------------------------------------------ */

describe('renderPlan robustness', () => {
  it('returns silence for an empty layer list or zero-length output without throwing', () => {
    const sr = 16000;
    const empty = renderPlan(makePlan([], 0.1), { sampleRate: sr });
    expect(empty.length).toBe(expectedLength(0.1, sr));
    expect(empty.every((v) => v === 0)).toBe(true);

    const zero = renderPlan(makePlan([tone()], 0.1), { sampleRate: sr, maxSeconds: -1 });
    expect(zero.length).toBe(0);
  });

  it('skips/sanitizes malformed layers and NaN fields without throwing', () => {
    const sr = 16000;
    const badLayers = [
      null,
      undefined,
      { kind: 'bogus' },
      tone({ freq: Number.NaN, freqEnd: Infinity, sweep: -5, detune: Number.NaN, when: Number.NaN }),
      tone({ attack: Number.NaN, hold: -1, decay: Number.NaN }),
      tone({ attack: -1, hold: -1, decay: -1 }),
      tone({ gain: Number.NaN }),
      tone({ gain: Infinity, attack: 0.001, hold: 0.01, decay: 0.02, when: 0.001 }),
      tone({ filter: { type: 'notch', freq: Number.NaN } }),
      tone({ filter: { type: 'lowpass', freq: Number.NaN, freqEnd: Infinity, q: Number.NaN, sweep: Number.NaN } }),
      noise({ filter: { type: 'peaking', freq: 1000 } }),
      noise({ filter: { type: 'bandpass', freq: Number.NaN, freqEnd: -100, q: Number.NaN } }),
    ] as unknown as PlannedLayer[];
    const plan = { id: 'bad', layers: badLayers, duration: Number.NaN, pan: 0, distance: 0, airCutoff: 0 } as GunPlan;
    let out!: Float32Array;
    expect(() => {
      out = renderPlan(plan, { sampleRate: sr, seed: Number.NaN });
    }).not.toThrow();
    expect(out.length).toBe(expectedLength(0, sr)); // NaN duration falls back to 0
    for (let i = 0; i < out.length; i++) expect(Number.isFinite(out[i])).toBe(true);

    let out2!: Float32Array;
    expect(() => {
      out2 = renderPlan(plan, { sampleRate: Number.NaN, maxSeconds: Number.NaN });
    }).not.toThrow();
    expect(out2.length).toBeGreaterThan(0);
    for (let i = 0; i < out2.length; i++) expect(Number.isFinite(out2[i])).toBe(true);

    // Null-ish plan object.
    expect(() => renderPlan(null as unknown as GunPlan)).not.toThrow();
    expect(renderPlan(null as unknown as GunPlan).length).toBeGreaterThanOrEqual(0);
  });
});

/* ------------------------------------------------------------------ */
/* analyzeSignal: synthetic tones and noise                            */
/* ------------------------------------------------------------------ */

describe('analyzeSignal spectral metrics', () => {
  it('locates 100 Hz, 1 kHz and 5 kHz sines in the right bands (16 kHz)', () => {
    const sr = 16000;
    const low = analyzeSignal(sine(100, 0.2, sr), sr);
    expect(low.centroidHz).toBeGreaterThan(90);
    expect(low.centroidHz).toBeLessThan(110);
    expect(low.low_lt500).toBeGreaterThan(99);
    expect(bandSum(low)).toBeCloseTo(100, 1);

    const mid = analyzeSignal(sine(1000, 0.2, sr), sr);
    expect(mid.centroidHz).toBeGreaterThan(980);
    expect(mid.centroidHz).toBeLessThan(1020);
    expect(mid.mid_500_2k).toBeGreaterThan(99);

    const bite = analyzeSignal(sine(5000, 0.2, sr), sr);
    expect(bite.centroidHz).toBeGreaterThan(4900);
    expect(bite.centroidHz).toBeLessThan(5100);
    expect(bite.bite_4k_10k).toBeGreaterThan(99);
    // 16 kHz sample rate: Nyquist 8 kHz, so the >10 kHz band is necessarily empty.
    expect(bite.air_gt10k).toBe(0);
  });

  it('locates sines at 22.05 kHz including the air band', () => {
    const sr = 22050;
    const mid = analyzeSignal(sine(1000, 0.2, sr), sr);
    expect(mid.centroidHz).toBeGreaterThan(970);
    expect(mid.centroidHz).toBeLessThan(1030);
    expect(mid.mid_500_2k).toBeGreaterThan(99);

    const presence = analyzeSignal(sine(3000, 0.2, sr), sr);
    expect(presence.centroidHz).toBeGreaterThan(2900);
    expect(presence.centroidHz).toBeLessThan(3100);
    expect(presence.presence_2k_4k).toBeGreaterThan(99);

    const air = analyzeSignal(sine(10500, 0.2, sr), sr);
    expect(air.centroidHz).toBeGreaterThan(10200);
    expect(air.centroidHz).toBeLessThan(10800);
    expect(air.air_gt10k).toBeGreaterThan(95);
  });

  it('white noise populates every band and percentages sum to 100', () => {
    const sr = 22050;
    // Deterministic LCG white noise.
    let state = 123456789;
    const n = Math.round(0.2 * sr);
    const samples = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      samples[i] = (state / 4294967296) * 2 - 1;
    }
    const m = analyzeSignal(samples, sr);
    expect(m.low_lt500).toBeGreaterThan(0.5);
    expect(m.mid_500_2k).toBeGreaterThan(0.5);
    expect(m.presence_2k_4k).toBeGreaterThan(0.5);
    expect(m.bite_4k_10k).toBeGreaterThan(0.5);
    expect(m.air_gt10k).toBeGreaterThan(0.5);
    expect(bandSum(m)).toBeCloseTo(100, 1);
    expect(m.centroidHz).toBeGreaterThan(5000);
    expect(m.centroidHz).toBeLessThan(7000);
  });

  it('uses the first 45 ms by default and honours a custom windowMs', () => {
    const sr = 16000;
    const n = Math.round(0.2 * sr);
    const samples = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const t = i / sr;
      const f = t < 0.045 ? 500 : 4000;
      samples[i] = 0.5 * Math.sin(2 * Math.PI * f * t);
    }
    const head = analyzeSignal(samples, sr);
    expect(head.centroidHz).toBeGreaterThan(450);
    expect(head.centroidHz).toBeLessThan(550);

    const later = analyzeSignal(samples, sr, { windowMs: 100 });
    expect(later.centroidHz).toBeGreaterThan(1500);

    const shortWin = analyzeSignal(samples, sr, { windowMs: 20 });
    expect(shortWin.centroidHz).toBeGreaterThan(450);
    expect(shortWin.centroidHz).toBeLessThan(550);
    // Invalid windowMs falls back to defaults.
    expect(analyzeSignal(samples, sr, { windowMs: Number.NaN }).centroidHz).toBeCloseTo(head.centroidHz, 3);
    expect(analyzeSignal(samples, sr, { windowMs: -10 }).centroidHz).toBeCloseTo(head.centroidHz, 3);
  });
});

/* ------------------------------------------------------------------ */
/* analyzeSignal: envelope metrics                                     */
/* ------------------------------------------------------------------ */

describe('analyzeSignal envelope metrics', () => {
  it('measures peak, whole-signal RMS and windowed RMS', () => {
    const sr = 16000;
    const n = Math.round(0.2 * sr);
    const samples = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const amp = i < 0.05 * sr ? 1 : 0.1;
      samples[i] = amp * Math.sin((2 * Math.PI * 1000 * i) / sr);
    }
    const whole = analyzeSignal(samples, sr);
    expect(whole.peak).toBeCloseTo(1, 2);
    expect(whole.rms).toBeCloseTo(Math.sqrt((0.05 * 0.5 + 0.15 * 0.005) / 0.2), 3);

    const windowed = analyzeSignal(samples, sr, { windowMs: 45 });
    expect(windowed.rms).toBeGreaterThan(0.65);
    expect(windowed.rms).toBeLessThan(0.75);
    expect(windowed.rms).toBeGreaterThan(whole.rms);
  });

  it('computes attack time from 5% to 90% of peak', () => {
    const sr = 16000;
    const n = 1600; // 0.1s linear ramp 0 -> 1
    const ramp = new Float32Array(n);
    for (let i = 0; i < n; i++) ramp[i] = i / (n - 1);
    const m = analyzeSignal(ramp, sr);
    // (0.90 - 0.05) * 99.94ms ~= 84.95ms
    expect(m.attackMs).toBeGreaterThan(84);
    expect(m.attackMs).toBeLessThan(86.5);
    expect(m.peak).toBe(1);
    // A one-shot ramp is almost entirely low-frequency energy (Hann leakage below 500 Hz).
    expect(m.low_lt500).toBeGreaterThan(95);
    expect(m.centroidHz).toBeLessThan(500);
  });

  it('synthetic exponential decay matches expected -20 dB / -40 dB tail times', () => {
    const sr = 16000;
    const tau = 0.02;
    const n = Math.round(0.2 * sr);
    const samples = new Float32Array(n);
    for (let i = 0; i < n; i++) samples[i] = Math.exp(-i / (sr * tau));
    const m = analyzeSignal(samples, sr);
    expect(m.tailTo20DbdMs).toBeCloseTo(Math.LN10 * tau * 1000, 0); // 46.05 ms
    expect(m.tailTo40DbdMs).toBeCloseTo(Math.LN10 * 2 * tau * 1000, 0); // 92.10 ms
    expect(m.tailTo40DbdMs).toBeGreaterThan(m.tailTo20DbdMs);
    // Audible duration ends when the decay crosses -60 dB: tau * ln(1000) ~= 0.138s.
    expect(m.durationSec).toBeCloseTo(tau * Math.log(1000), 2);
  });

  it('reports duration up to the last sample above -60 dB relative to peak', () => {
    const sr = 10000;
    const samples = new Float32Array(sr); // 1 second total
    samples[0] = 1;
    for (let i = 1; i <= 200; i++) samples[i] = 0.002; // above 0.001 threshold up to index 200
    const m = analyzeSignal(samples, sr);
    expect(m.durationSec).toBeCloseTo(0.0201, 5);
    expect(m.peak).toBe(1);
    // Below-threshold noise later in the buffer does not extend duration.
    samples[5000] = 0.0005;
    expect(analyzeSignal(samples, sr).durationSec).toBeCloseTo(0.0201, 5);
  });

  it('handles silence, empty input and non-finite samples without throwing', () => {
    expect(analyzeSignal(new Float32Array(0), 16000)).toEqual({
      durationSec: 0,
      peak: 0,
      rms: 0,
      attackMs: 0,
      centroidHz: 0,
      low_lt500: 0,
      mid_500_2k: 0,
      presence_2k_4k: 0,
      bite_4k_10k: 0,
      air_gt10k: 0,
      tailTo20DbdMs: 0,
      tailTo40DbdMs: 0,
    });
    expect(analyzeSignal(new Float32Array(800), 16000).peak).toBe(0);
    expect(analyzeSignal(null as unknown as Float32Array, 16000).peak).toBe(0);
    expect(analyzeSignal(new Float32Array(10), Number.NaN).peak).toBe(0);

    const bad = new Float32Array(800);
    bad.fill(Number.NaN);
    bad[10] = Number.POSITIVE_INFINITY;
    bad[20] = Number.NEGATIVE_INFINITY;
    let m!: SignalMetrics;
    expect(() => {
      m = analyzeSignal(bad, 16000);
    }).not.toThrow();
    expect(m.peak).toBe(0);
    expect(m.centroidHz).toBe(0);

    // Partially bad signal still measures the valid samples.
    const mixed = sine(1000, 0.1, 16000, 0.5);
    mixed[0] = Number.NaN;
    mixed[5] = Number.POSITIVE_INFINITY;
    let mm!: SignalMetrics;
    expect(() => {
      mm = analyzeSignal(mixed, 16000);
    }).not.toThrow();
    for (const value of Object.values(mm)) expect(Number.isFinite(value)).toBe(true);
    expect(mm.peak).toBeCloseTo(0.5, 2);
    expect(mm.centroidHz).toBeGreaterThan(950);
    expect(mm.centroidHz).toBeLessThan(1050);
  });
});

/* ------------------------------------------------------------------ */
/* Static compressor (soft-knee limiter) model                         */
/* ------------------------------------------------------------------ */

describe('static compressor model', () => {
  const policy = { thresholdDb: -3, kneeDb: 4, ratio: 4 }; // knee spans [-5, -1] dBFS

  it('leaves signals below the knee untouched and compresses above the knee', () => {
    for (const x of [-60, -24, -12, -7.5, -5]) {
      expect(compressorCurveDb(x, policy)).toBeCloseTo(x, 9);
      expect(compressorGainReductionDb(dbToLinear(x), policy)).toBe(0);
    }
    // Above threshold + knee/2 (-1 dBFS): hard-knee region, out = T + (x - T) / ratio.
    for (const x of [-0.99, 3, 8, 12, 20]) {
      expect(compressorCurveDb(x, policy)).toBeCloseTo(-3 + (x + 3) / 4, 9);
      expect(compressorGainReductionDb(dbToLinear(x), policy)).toBeCloseTo(-0.75 * (x + 3), 9);
    }
    // Knee midpoint (at threshold -3 dBFS, d = knee/2 = 2 dB): partial reduction.
    const mid = compressorCurveDb(-3, policy);
    expect(mid).toBeCloseTo(-3.375, 9);
    expect(compressorGainReductionDb(dbToLinear(-3), policy)).toBeCloseTo(-0.375, 9);
  });

  it('is continuous at the knee boundaries and monotonic in output level', () => {
    const atKneeStart = compressorCurveDb(-5, policy);
    const atKneeEnd = compressorCurveDb(-1, policy);
    expect(atKneeStart).toBeCloseTo(-5, 9);
    expect(atKneeEnd).toBeCloseTo(-3 + 2 / 4, 9);
    // Just inside each boundary.
    expect(compressorCurveDb(-5 + 1e-6, policy)).toBeCloseTo(-5, 5);
    expect(compressorCurveDb(-1 - 1e-6, policy)).toBeCloseTo(atKneeEnd, 4);
    // Hard-knee continuity: just above -1 dBFS follows the ratio line.
    expect(compressorCurveDb(-1 + 1e-6, policy)).toBeCloseTo(-3 + (2 + 1e-6) / 4, 5);

    let prevOut = -Infinity;
    let prevGr = 0;
    for (let x = -30; x <= 24; x += 0.5) {
      const out = compressorCurveDb(x, policy);
      const gr = compressorGainReductionDb(dbToLinear(x), policy);
      expect(out).toBeGreaterThanOrEqual(prevOut - 1e-9);
      expect(gr).toBeLessThanOrEqual(prevGr + 1e-9);
      expect(gr).toBeLessThanOrEqual(0);
      expect(compressorStaticPeak(dbToLinear(x), policy)).toBeCloseTo(dbToLinear(out), 9);
      prevOut = out;
      prevGr = gr;
    }
  });

  it('handles silence, bad inputs and a disabled ratio safely', () => {
    expect(compressorGainReductionDb(0, policy)).toBe(0);
    expect(compressorGainReductionDb(-1, policy)).toBe(0);
    expect(compressorGainReductionDb(Number.NaN, policy)).toBe(0);
    expect(compressorGainReductionDb(Number.POSITIVE_INFINITY, policy)).toBe(0);
    expect(compressorStaticPeak(Number.NaN, policy)).toBe(0);
    expect(compressorCurveDb(Number.NaN, policy)).toBe(0);
    expect(compressorCurveDb(6, { thresholdDb: -3, kneeDb: 0, ratio: 1 })).toBe(6);
    // Hard knee (knee 0) switches straight to the ratio above threshold.
    expect(compressorCurveDb(4, { thresholdDb: -3, kneeDb: 0, ratio: 4 })).toBeCloseTo(-3 + 7 / 4, 9);
    // Below-threshold signals pass unchanged for any ratio.
    expect(compressorCurveDb(-8, { thresholdDb: -3, kneeDb: 4, ratio: 12 })).toBeCloseTo(-8, 9);
    expect(linearToDb(1)).toBe(0);
    expect(linearToDb(0)).toBe(-Infinity);
    expect(dbToLinear(0)).toBeCloseTo(1, 12);
    expect(dbToLinear(Number.NaN)).toBe(0);
  });
});
