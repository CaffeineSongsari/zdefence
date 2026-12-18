/**
 * Offline approximation of the procedural WebAudio "plan" renderer plus
 * signal metrics for sound-design QA (Node-safe, pure, no WebAudio, no deps).
 *
 * This file is a helper module, not a Vitest suite. It exists so tests can
 * compare `GunPlan` recipes against envelope/spectrum targets without a real
 * AudioContext.
 *
 * Fidelity notes / approximations (also documented at each function):
 * - Oscillators are naive (non-band-limited) sine / triangle / sawtooth /
 *   square with phase accumulation and an exponential frequency sweep
 *   `f(t) = f0 * (f1 / f0) ^ clamp(elapsed / sweepTime, 0, 1)` times the
 *   detune factor `2^(cents / 1200)`. Aliasing above Nyquist is NOT modeled
 *   the way WebAudio's band-limited oscillators avoid it.
 * - Noise layers are deterministic white noise (mulberry32, uniform [-1, 1])
 *   per layer. `rate` is ignored: the spectrum of white noise is invariant to
 *   playback-rate resampling, so it does not change any metric here.
 * - Filters are RBJ cookbook biquads (lowpass, highpass, bandpass with
 *   constant skirt gain) in direct form I. Coefficients are recomputed every
 *   32 samples while `freq` sweeps exponentially to `freqEnd` over
 *   `sweep ?? active`. `Q = clamp(q ?? 0.707, 0.05, 30)` (linear Q, not dB).
 *   Other BiquadFilterType values and missing filters are bypassed.
 * - Envelopes follow `src/audio/plan.ts` exactly: 0 before `when`, linear
 *   ramp 0 -> gain over `attack`, hold, then decay to ENV_FLOOR (0.0001)
 *   exponentially (or linearly to 0 when `linear` is true), 0 afterwards.
 *   Layers are summed with no normalization.
 * - analyzeSignal() does not apply the master compressor / limiter in
 *   core.ts; a separate memoryless soft-knee curve model (compressorCurveDb /
 *   compressorGainReductionDb / compressorStaticPeak at the end of this file)
 *   is used for mixer headroom estimates. Layer sums are not normalized or
 *   limited.
 */
import type { GunPlan, PlannedFilter, PlannedLayer } from '../../src/audio/plan';

/** Mirrors the runtime ENV_FLOOR used for exponential decays (never 0). */
const ENV_FLOOR = 0.0001;
const TWO_PI = Math.PI * 2;
const MAX_RENDER_SECONDS = 4.0;
const MAX_SWEEP_SECONDS = 60;
const MAX_LAYER_GAIN = 16;
const MAX_PHASE_SECONDS = 30;
const MIN_FREQ = 1;
const MAX_FREQ = 24000;
const DEFAULT_SPEC_WINDOW_MS = 45;
const FILTER_UPDATE_INTERVAL = 32;

export interface RenderPlanOptions {
  /** Sample rate in Hz (default 16000; 22050 matches the reference WAVs). */
  sampleRate?: number;
  /** Seed for the deterministic white-noise generator (default 1). */
  seed?: number;
  /** Hard cap on rendered length in seconds (clamped to 0..4, default duration + 0.03). */
  maxSeconds?: number;
}

/**
 * Metrics returned by `analyzeSignal`.
 * Band fields are energy percentages (0..100) from the 0..window spectrum.
 */
export interface SignalMetrics {
  /** Time up to the last sample above -60 dB relative to peak (seconds, 0 if silent). */
  durationSec: number;
  /** Maximum absolute sample value. */
  peak: number;
  /** RMS over the first `windowMs` (when given) or the whole signal. */
  rms: number;
  /** Rise time from first sample > 5% of peak to first sample >= 90% of peak (ms). */
  attackMs: number;
  /** Power-weighted spectral centroid of the 0..window analysis (Hz). */
  centroidHz: number;
  /** Share of spectral power below 500 Hz (%). */
  low_lt500: number;
  /** Share of spectral power in 500 Hz .. 2 kHz (%). */
  mid_500_2k: number;
  /** Share of spectral power in 2 .. 4 kHz (%). */
  presence_2k_4k: number;
  /** Share of spectral power in 4 .. 10 kHz (%). */
  bite_4k_10k: number;
  /** Share of spectral power above 10 kHz (%). */
  air_gt10k: number;
  /** Time after the peak sample until the signal last exceeds -20 dB rel. peak (ms). */
  tailTo20DbdMs: number;
  /** Time after the peak sample until the signal last exceeds -40 dB rel. peak (ms). */
  tailTo40DbdMs: number;
}

export interface AnalyzeOptions {
  /**
   * Analysis window in milliseconds. Used for `rms` (first windowMs) and for
   * the spectrum snapshot (first windowMs, default 45 ms). The same window is
   * used for both when provided.
   */
  windowMs?: number;
}

const EMPTY_METRICS: SignalMetrics = {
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
};

/* ------------------------------------------------------------------ */
/* Small numeric helpers                                               */
/* ------------------------------------------------------------------ */

function numOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

/** Positive modulo-safe clamp for non-finite input. */
function finiteOr(value: unknown, fallback: number, min: number, max: number): number {
  return clamp(numOr(value, fallback), min, max);
}

/** Deterministic 32-bit PRNG returning floats in [0, 1). */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return (): number => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function layerSeed(baseSeed: number, layerIndex: number): number {
  return (baseSeed + Math.imul(layerIndex + 1, 0x9e3779b1)) >>> 0;
}

/** Exponential sweep from f0 to f1 over sweepTime seconds, clamped in [0, 1]. */
function sweepValue(f0: number, f1: number, sweepTime: number, elapsed: number): number {
  if (f1 === f0) return f0;
  if (!(sweepTime > 0)) return f1;
  const u = elapsed <= 0 ? 0 : elapsed >= sweepTime ? 1 : elapsed / sweepTime;
  return f0 * Math.pow(f1 / f0, u);
}

/**
 * Naive (non-band-limited) oscillator waveform for phase in radians.
 * Phase alignment mirrors WebAudio's 0-crossing starts:
 * sine 0 rising, triangle 0 rising, sawtooth 0 rising then jump, square +1.
 */
function oscillatorSample(wave: string, phase: number): number {
  switch (wave) {
    case 'triangle':
      return (2 / Math.PI) * Math.asin(Math.sin(phase));
    case 'sawtooth': {
      const turns = phase / TWO_PI;
      return 2 * (turns - Math.floor(turns + 0.5));
    }
    case 'square':
      return Math.sin(phase) >= 0 ? 1 : -1;
    case 'sine':
    default:
      return Math.sin(phase);
  }
}

/** Envelope value at `elapsed` seconds after the layer start. */
function envelopeAt(
  elapsed: number,
  attack: number,
  hold: number,
  decay: number,
  peak: number,
  linear: boolean,
): number {
  if (elapsed < 0) return 0;
  if (elapsed < attack) return peak * (elapsed / attack);
  const afterAttack = elapsed - attack;
  if (afterAttack <= hold) return peak;
  const d = afterAttack - hold;
  if (d >= decay) return 0;
  const frac = decay > 0 ? d / decay : 1;
  if (linear) return peak * (1 - frac);
  return peak * Math.pow(ENV_FLOOR / peak, frac);
}

/* ------------------------------------------------------------------ */
/* RBJ biquad filters                                                  */
/* ------------------------------------------------------------------ */

interface FilterState {
  type: 'lowpass' | 'highpass' | 'bandpass';
  f0: number;
  f1: number;
  sweep: number;
  q: number;
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
  x1: number;
  x2: number;
  y1: number;
  y2: number;
  countdown: number;
}

function computeBiquad(
  type: 'lowpass' | 'highpass' | 'bandpass',
  freq: number,
  q: number,
  sampleRate: number,
): { b0: number; b1: number; b2: number; a1: number; a2: number } {
  const maxF = sampleRate * 0.45;
  const minF = Math.min(5, maxF);
  const f = clamp(freq, minF, maxF);
  const w0 = (TWO_PI * f) / sampleRate;
  const cosw = Math.cos(w0);
  const sinw = Math.sin(w0);
  const alpha = sinw / (2 * q);
  const a0 = 1 + alpha;
  let b0: number;
  let b1: number;
  let b2: number;
  if (type === 'lowpass') {
    b0 = (1 - cosw) / 2;
    b1 = 1 - cosw;
    b2 = b0;
  } else if (type === 'highpass') {
    b0 = (1 + cosw) / 2;
    b1 = -(1 + cosw);
    b2 = b0;
  } else {
    // Bandpass, constant skirt gain (peak gain = Q).
    b0 = sinw / 2;
    b1 = 0;
    b2 = -sinw / 2;
  }
  return {
    b0: b0 / a0,
    b1: b1 / a0,
    b2: b2 / a0,
    a1: (-2 * cosw) / a0,
    a2: (1 - alpha) / a0,
  };
}

function createFilterState(spec: PlannedFilter | undefined, sampleRate: number, active: number): FilterState | null {
  if (!spec || typeof spec !== 'object') return null;
  const type = spec.type;
  if (type !== 'lowpass' && type !== 'highpass' && type !== 'bandpass') return null;
  const f0 = clamp(numOr(spec.freq, 800), MIN_FREQ, MAX_FREQ);
  const rawEnd = numOr(spec.freqEnd, Number.NaN);
  const f1 = Number.isFinite(rawEnd) ? clamp(rawEnd, MIN_FREQ, MAX_FREQ) : f0;
  const rawSweep = numOr(spec.sweep, Number.NaN);
  const sweep = Number.isFinite(rawSweep) && rawSweep > 0 ? Math.min(rawSweep, MAX_SWEEP_SECONDS) : active;
  const q = finiteOr(spec.q, 0.707, 0.05, 30);
  return {
    type,
    f0,
    f1,
    sweep,
    q,
    b0: 1,
    b1: 0,
    b2: 0,
    a1: 0,
    a2: 0,
    x1: 0,
    x2: 0,
    y1: 0,
    y2: 0,
    countdown: 0,
  };
}

function updateFilterCoeffs(state: FilterState, elapsed: number, sampleRate: number): void {
  const freq = sweepValue(state.f0, state.f1, state.sweep, elapsed);
  const c = computeBiquad(state.type, freq, state.q, sampleRate);
  state.b0 = c.b0;
  state.b1 = c.b1;
  state.b2 = c.b2;
  state.a1 = c.a1;
  state.a2 = c.a2;
}

/** Direct-form I biquad step with periodic coefficient updates. */
function processFilter(state: FilterState, x: number, elapsed: number, sampleRate: number): number {
  if (state.countdown <= 0) {
    updateFilterCoeffs(state, elapsed, sampleRate);
    state.countdown = FILTER_UPDATE_INTERVAL;
  }
  state.countdown--;
  let y = state.b0 * x + state.b1 * state.x1 + state.b2 * state.x2 - state.a1 * state.y1 - state.a2 * state.y2;
  if (!Number.isFinite(y)) {
    state.x1 = 0;
    state.x2 = 0;
    state.y1 = 0;
    state.y2 = 0;
    y = 0;
  }
  state.x2 = state.x1;
  state.x1 = x;
  state.y2 = state.y1;
  state.y1 = y;
  return y;
}

/* ------------------------------------------------------------------ */
/* renderPlan                                                          */
/* ------------------------------------------------------------------ */

/**
 * Approximate offline mono render of a `GunPlan`.
 *
 * Output length is `ceil(min(maxSeconds ?? plan.duration + 0.03, 4.0) * sampleRate)`
 * samples (0 if that resolves to <= 0). Sample rate defaults to 16000 Hz.
 * Noise layers use a deterministic mulberry32 stream seeded from `seed ?? 1`
 * plus the layer index, so identical inputs always render identical buffers.
 * Layers are summed without normalization, gain clamping or master limiting.
 * Malformed layers (NaN / Infinity / unknown kind / unsupported filter type)
 * are skipped or sanitized; this function never throws on bad plan data.
 */
export function renderPlan(plan: GunPlan, options: RenderPlanOptions = {}): Float32Array {
  try {
    const sampleRateRaw = numOr(options?.sampleRate, 16000);
    const sampleRate = sampleRateRaw >= 1000 && sampleRateRaw <= 192000 ? sampleRateRaw : 16000;
    const planDuration = finiteOr(plan?.duration, 0, 0, 3600);
    const rawMax = numOr(options?.maxSeconds, Number.NaN);
    const limitSeconds = Math.min(Number.isFinite(rawMax) ? Math.max(0, rawMax) : planDuration + 0.03, MAX_RENDER_SECONDS);
    const length = Math.max(0, Math.ceil(limitSeconds * sampleRate));
    const out = new Float32Array(length);
    if (length === 0) return out;

    const layers = plan && Array.isArray(plan.layers) ? plan.layers : [];
    const baseSeed = (Math.floor(numOr(options?.seed, 1)) >>> 0) || 1;

    for (let li = 0; li < layers.length; li++) {
      const layer: PlannedLayer | null | undefined = layers[li];
      if (!layer || typeof layer !== 'object') continue;
      const kind = layer.kind;
      if (kind !== 'tone' && kind !== 'noise') continue;

      const when = finiteOr(layer.when, 0, 0, MAX_PHASE_SECONDS);
      const attack = finiteOr(layer.attack, 0, 0, MAX_PHASE_SECONDS);
      const hold = finiteOr(layer.hold, 0, 0, MAX_PHASE_SECONDS);
      const decay = finiteOr(layer.decay, 0, 0, MAX_PHASE_SECONDS);
      const active = attack + hold + decay;
      const peak = finiteOr(layer.gain, 0, 0, MAX_LAYER_GAIN);
      if (!(active > 0) || !(peak > 0)) continue;

      const startN = Math.max(0, Math.ceil(when * sampleRate - 1e-9));
      const endN = Math.min(length, Math.ceil((when + active) * sampleRate - 1e-9));
      if (startN >= endN) continue;

      const linear = layer.linear === true;
      const filterState = createFilterState(layer.filter, sampleRate, active);

      if (kind === 'tone') {
        const f0 = clamp(numOr(layer.freq, 220), MIN_FREQ, MAX_FREQ);
        const rawEnd = numOr(layer.freqEnd, Number.NaN);
        const f1 = Number.isFinite(rawEnd) ? clamp(rawEnd, MIN_FREQ, MAX_FREQ) : f0;
        const rawSweep = numOr(layer.sweep, Number.NaN);
        const sweepTime = Number.isFinite(rawSweep) && rawSweep > 0 ? Math.min(rawSweep, MAX_SWEEP_SECONDS) : active;
        const detune = finiteOr(layer.detune, 0, -4800, 4800);
        const detuneMul = Math.pow(2, detune / 1200);
        const wave = layer.wave;

        let phase = 0;
        for (let n = startN; n < endN; n++) {
          const elapsed = n / sampleRate - when;
          const freq = sweepValue(f0, f1, sweepTime, elapsed) * detuneMul;
          let raw = oscillatorSample(wave, phase);
          phase += (TWO_PI * freq) / sampleRate;
          if (phase >= TWO_PI) phase -= TWO_PI * Math.floor(phase / TWO_PI);
          if (filterState) raw = processFilter(filterState, raw, elapsed, sampleRate);
          const env = envelopeAt(elapsed, attack, hold, decay, peak, linear);
          if (env > 0) out[n] += raw * env;
        }
      } else {
        const rng = mulberry32(layerSeed(baseSeed, li));
        // `layer.rate` is intentionally ignored (white noise is rate-invariant for these metrics).
        for (let n = startN; n < endN; n++) {
          const elapsed = n / sampleRate - when;
          let raw = rng() * 2 - 1;
          if (filterState) raw = processFilter(filterState, raw, elapsed, sampleRate);
          const env = envelopeAt(elapsed, attack, hold, decay, peak, linear);
          if (env > 0) out[n] += raw * env;
        }
      }
    }
    return out;
  } catch {
    return new Float32Array(0);
  }
}

/* ------------------------------------------------------------------ */
/* analyzeSignal                                                       */
/* ------------------------------------------------------------------ */

/** In-place iterative radix-2 Cooley-Tukey FFT. Length must be a power of two. */
function fftInPlace(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const ang = -TWO_PI / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let j = 0; j < half; j++) {
        const a = i + j;
        const b = a + half;
        const vr = re[b] * cr - im[b] * ci;
        const vi = re[b] * ci + im[b] * cr;
        const ur = re[a];
        const ui = im[a];
        re[a] = ur + vr;
        im[a] = ui + vi;
        re[b] = ur - vr;
        im[b] = ui - vi;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
}

/**
 * Measure envelope and spectral metrics of a mono signal.
 *
 * - Non-finite samples are treated as 0.
 * - Duration: time of the last sample whose magnitude exceeds -60 dB relative
 *   to the peak (fallback 0 for silence).
 * - RMS: whole signal, or the first `windowMs` milliseconds when provided.
 * - Attack: first sample > 5% of peak to first sample >= 90% of peak.
 * - Tails: time after the peak sample until the signal last exceeds -20 dB /
 *   -40 dB relative to the peak (sample-amplitude based, not a smoothed RMS).
 * - Spectrum: Hann-windowed snapshot of the first `windowMs` ms (default
 *   45 ms, mirroring the reference analyzer's 0-45 ms profile), zero-padded
 *   to the next power of two (>= 2), radix-2 FFT. Bins k = 1 .. N/2 - 1
 *   (DC and Nyquist excluded). Band percentages sum to 100 when there is
 *   spectral power, otherwise all zeros. Note: with a 16 kHz sample rate the
 *   Nyquist frequency is 8 kHz, so `air_gt10k` is necessarily 0 there; use
 *   22050 Hz or higher to measure the air band.
 */
export function analyzeSignal(samples: Float32Array, sampleRate: number, options: AnalyzeOptions = {}): SignalMetrics {
  try {
    if (!samples || typeof samples.length !== 'number' || samples.length === 0) return { ...EMPTY_METRICS };
    const sr = numOr(sampleRate, 16000) > 0 ? numOr(sampleRate, 16000) : 16000;
    const n = samples.length;
    const at = (i: number): number => {
      const v = samples[i];
      return Number.isFinite(v) ? v : 0;
    };

    // Pass 1: peak, first peak index, total energy.
    let peak = 0;
    let peakIndex = 0;
    let sumSq = 0;
    for (let i = 0; i < n; i++) {
      const v = at(i);
      const a = Math.abs(v);
      if (a > peak) {
        peak = a;
        peakIndex = i;
      }
      sumSq += v * v;
    }
    if (!(peak > 0)) return { ...EMPTY_METRICS };

    const rawWindowMs = options?.windowMs;
    const hasWindow = typeof rawWindowMs === 'number' && Number.isFinite(rawWindowMs) && rawWindowMs > 0;
    const specWindowMs = hasWindow ? (rawWindowMs as number) : DEFAULT_SPEC_WINDOW_MS;

    // RMS: first windowMs when provided, else the whole signal.
    let rms: number;
    if (hasWindow) {
      const wSamples = Math.max(1, Math.min(n, Math.round(((rawWindowMs as number) / 1000) * sr)));
      let sum = 0;
      for (let i = 0; i < wSamples; i++) {
        const v = at(i);
        sum += v * v;
      }
      rms = Math.sqrt(sum / wSamples);
    } else {
      rms = Math.sqrt(sumSq / n);
    }

    // Duration: last sample above -60 dB relative to peak.
    const durThreshold = peak * 0.001;
    let lastAudible = peakIndex;
    for (let i = n - 1; i >= peakIndex; i--) {
      if (Math.abs(at(i)) > durThreshold) {
        lastAudible = i;
        break;
      }
    }
    const durationSec = (lastAudible + 1) / sr;

    // Attack: 5% -> 90% rise.
    const loThreshold = peak * 0.05;
    const hiThreshold = peak * 0.9;
    let i5 = -1;
    let i90 = -1;
    for (let i = 0; i < n; i++) {
      const a = Math.abs(at(i));
      if (i5 < 0 && a > loThreshold) i5 = i;
      if (a >= hiThreshold) {
        i90 = i;
        break;
      }
    }
    const attackMs = i5 >= 0 && i90 >= i5 ? ((i90 - i5) / sr) * 1000 : 0;

    // Tails: time after peak until the last sample above ratio * peak.
    const tailAfter = (ratio: number): number => {
      const threshold = peak * ratio;
      for (let i = n - 1; i >= peakIndex; i--) {
        if (Math.abs(at(i)) > threshold) return ((i - peakIndex) / sr) * 1000;
      }
      return 0;
    };
    const tailTo20DbdMs = tailAfter(0.1);
    const tailTo40DbdMs = tailAfter(0.01);

    // Spectral snapshot: Hann window over first specWindowMs, zero-padded to pow2.
    const winLen = Math.max(1, Math.min(n, Math.round((specWindowMs / 1000) * sr)));
    let fftSize = 1;
    while (fftSize < winLen) fftSize <<= 1;
    if (fftSize < 2) fftSize = 2;
    const re = new Float64Array(fftSize);
    const im = new Float64Array(fftSize);
    const denom = Math.max(1, winLen - 1);
    for (let i = 0; i < winLen; i++) {
      const w = 0.5 - 0.5 * Math.cos((TWO_PI * i) / denom);
      re[i] = at(i) * w;
    }
    fftInPlace(re, im);

    let total = 0;
    let weighted = 0;
    let low = 0;
    let mid = 0;
    let presence = 0;
    let bite = 0;
    let air = 0;
    const half = fftSize >> 1;
    for (let k = 1; k < half; k++) {
      const f = (k * sr) / fftSize;
      const p = re[k] * re[k] + im[k] * im[k];
      if (!(p > 0)) continue;
      total += p;
      weighted += f * p;
      if (f < 500) low += p;
      else if (f < 2000) mid += p;
      else if (f < 4000) presence += p;
      else if (f < 10000) bite += p;
      else air += p;
    }

    let centroidHz = 0;
    let lowPct = 0;
    let midPct = 0;
    let presencePct = 0;
    let bitePct = 0;
    let airPct = 0;
    if (total > 1e-20) {
      centroidHz = weighted / total;
      lowPct = (low / total) * 100;
      midPct = (mid / total) * 100;
      presencePct = (presence / total) * 100;
      bitePct = (bite / total) * 100;
      airPct = (air / total) * 100;
    }

    return {
      durationSec,
      peak,
      rms,
      attackMs,
      centroidHz: Number.isFinite(centroidHz) ? centroidHz : 0,
      low_lt500: lowPct,
      mid_500_2k: midPct,
      presence_2k_4k: presencePct,
      bite_4k_10k: bitePct,
      air_gt10k: airPct,
      tailTo20DbdMs,
      tailTo40DbdMs,
    };
  } catch {
    return { ...EMPTY_METRICS };
  }
}

/* ------------------------------------------------------------------ */
/* Static compressor (soft-knee limiter) model                         */
/* ------------------------------------------------------------------ */

export interface CompressorSettings {
  /** Threshold in dBFS (negative). */
  thresholdDb: number;
  /** Soft-knee width in dB, centred on the threshold: [threshold - knee/2, threshold + knee/2]. */
  kneeDb: number;
  /** Compression ratio above the knee (e.g. 4 = 4:1). */
  ratio: number;
  /** Detector attack in seconds (metadata; static curve ignores it). */
  attackSec: number;
  /** Detector release in seconds (metadata; static curve ignores it). */
  releaseSec: number;
}

/**
 * Static soft-knee compressor curve (approximation of WebAudio
 * DynamicsCompressorNode). Uses the standard continuous soft knee centred on
 * the threshold, spanning [threshold - knee/2, threshold + knee/2]:
 *   x <= T - knee/2           -> x                       (no reduction)
 *   T - knee/2 < x < T+knee/2 -> x + (1/ratio - 1) d^2 / (2 knee), d = x - (T - knee/2)
 *   x >= T + knee/2           -> T + (x - T) / ratio
 * Returns the output level in dB for an input level in dB.
 *
 * LIMITATIONS: this is the memoryless transfer curve only. It ignores the
 * detector's attack/release ballistics (a 2 ms attack lets a very fast
 * transient overshoot slightly; a 100 ms release keeps gain reduction alive
 * between overlapping voices), filter/detector weighting and the browser's
 * exact knee placement (browsers differ in whether the knee is centred on or
 * starts at the threshold; the live policy is safe under both conventions
 * because normal peaks sit below threshold - knee/2). Use it as a
 * conservative planning estimate, not as a sample-accurate simulation.
 */
export function compressorCurveDb(
  inputDb: number,
  settings: Pick<CompressorSettings, 'thresholdDb' | 'kneeDb' | 'ratio'>,
): number {
  if (typeof inputDb !== 'number' || !Number.isFinite(inputDb)) return 0;
  const threshold = finiteOr(settings?.thresholdDb, 0, -120, 60);
  const knee = finiteOr(settings?.kneeDb, 0, 0, 60);
  const ratio = finiteOr(settings?.ratio, 1, 1, 40);
  if (ratio <= 1) return inputDb;
  if (knee > 0) {
    // Continuous quadratic soft knee centred on the threshold: spans
    // [threshold - knee/2, threshold + knee/2], slope 1 at the low end and
    // slope 1/ratio at the high end.
    const d = inputDb - (threshold - knee / 2);
    if (d <= 0) return inputDb;
    if (d < knee) return inputDb + (1 / ratio - 1) * ((d * d) / (2 * knee));
    return threshold + (inputDb - threshold) / ratio;
  }
  return inputDb <= threshold ? inputDb : threshold + (inputDb - threshold) / ratio;
}

/** Convert a linear amplitude to dBFS. Returns -Infinity for non-positive input. */
export function linearToDb(linear: number): number {
  return linear > 0 && Number.isFinite(linear) ? 20 * Math.log10(linear) : Number.NEGATIVE_INFINITY;
}

/** Convert dBFS to linear amplitude. */
export function dbToLinear(db: number): number {
  return typeof db === 'number' && Number.isFinite(db) ? Math.pow(10, db / 20) : 0;
}

/**
 * Static gain reduction in dB (<= 0) for a linear peak level under the
 * soft-knee curve. Returns 0 for silence / bad input / below-threshold peaks.
 */
export function compressorGainReductionDb(
  peakLinear: number,
  settings: Pick<CompressorSettings, 'thresholdDb' | 'kneeDb' | 'ratio'>,
): number {
  if (typeof peakLinear !== 'number' || !Number.isFinite(peakLinear) || peakLinear <= 0) return 0;
  const inputDb = linearToDb(peakLinear);
  const outDb = compressorCurveDb(inputDb, settings);
  const reduction = outDb - inputDb;
  return Number.isFinite(reduction) ? Math.min(0, reduction) : 0;
}

/** Output linear peak after the static soft-knee curve (no attack/release memory). */
export function compressorStaticPeak(
  peakLinear: number,
  settings: Pick<CompressorSettings, 'thresholdDb' | 'kneeDb' | 'ratio'>,
): number {
  if (typeof peakLinear !== 'number' || !Number.isFinite(peakLinear) || peakLinear <= 0) return 0;
  return peakLinear * dbToLinear(compressorGainReductionDb(peakLinear, settings));
}
