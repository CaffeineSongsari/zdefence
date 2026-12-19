/**
 * Procedural one-shot SFX recipes for 잔열: AFTERHEAT.
 *
 * Every recipe builds a small graph on the raw AudioContext:
 *   source(s) -> optional filter -> envelope GainNode -> [panner] -> core.sfxBus()
 * All sources are started and stopped on the context clock, and the longest
 * source owns the `onended` cleanup (disconnect + releaseVoice token).
 * Nothing here ever throws: failures bail out quietly after releasing the slot.
 *
 * Weapon shots, grenade launches, explosions and tower build/upgrade mechanics
 * are rendered from pure `GunPlan` data built in `gunPlan.ts` (shared with the
 * offline metrics tests). All other recipes (damage, enemies, barricades, base,
 * waves, abilities, stings, UI) remain hand-written below.
 */
import type { AudioCore } from './core';
import {
  buildDefenderPlan,
  buildExplosionPlan,
  buildGrenadeLaunchPlan,
  buildMechanicPlan,
  buildMgPlan,
  buildPistolPlan,
  gunVariant,
  type GunSpatial,
  type GunVariant,
} from './gunPlan';
import type { GunPlan } from './plan';

export type SfxUiKind = 'click' | 'select' | 'error' | 'confirm';

/** Neutral spatial profile for callers without position data. */
const NO_SPATIAL: GunSpatial = { distance: 0, pan: 0 };

/** Small scheduling lead so the first envelope event is never in the past. */
const LEAD = 0.003;
/** Near-silent floor for exponential decays (never ramp exponentially to 0). */
const ENV_FLOOR = 0.0001;
/** Extra tail after the envelope so stop() never chops an audible sample. */
const STOP_TAIL = 0.02;

const MIN_FREQ = 12;
const MAX_FREQ = 16000;
const MIN_GAIN = 0.0005;
const MAX_GAIN = 2;

/* ------------------------------------------------------------------ */
/* Small pure helpers                                                  */
/* ------------------------------------------------------------------ */

function clampNum(v: unknown, fallback: number, min: number, max: number): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  return n < min ? min : n > max ? max : n;
}

/** Deterministic 0..1 hash used for subtle pitch/gain variation. */
function hash01(seed: number): number {
  const s = Math.sin(seed * 12.9898 + 4.1414) * 43758.5453;
  return s - Math.floor(s);
}

/** Vary `base` by ±`amount` (0..1) deterministically from `seed`. */
function vary(base: number, amount: number, seed: number): number {
  return base * (1 + (hash01(seed) - 0.5) * 2 * amount);
}

interface EnemyTone {
  pitch: number;
  gain: number;
  decay: number;
}

/** Body mass profile per enemy type (unknown types fall back to walker). */
function enemyProfile(enemyType: string): EnemyTone {
  switch (enemyType) {
    case 'runner':
      return { pitch: 1.15, gain: 0.84, decay: 0.85 };
    case 'screamer':
      return { pitch: 1.08, gain: 0.88, decay: 0.9 };
    case 'brute':
      return { pitch: 0.8, gain: 1.14, decay: 1.15 };
    case 'colossus':
      return { pitch: 0.62, gain: 1.28, decay: 1.4 };
    case 'walker':
    default:
      return { pitch: 1, gain: 1, decay: 1 };
  }
}

/* ------------------------------------------------------------------ */
/* Recipe building blocks                                              */
/* ------------------------------------------------------------------ */

interface FilterSpec {
  type: BiquadFilterType;
  freq: number;
  freqEnd?: number;
  /** Seconds from source start to reach freqEnd. Defaults to the active duration. */
  sweep?: number;
  q?: number;
}

interface ToneSpec {
  wave?: OscillatorType;
  freq: number;
  freqEnd?: number;
  /** Seconds from source start to reach freqEnd. Defaults to the active duration. */
  sweep?: number;
  /** Detune in cents. */
  detune?: number;
  gain: number;
  attack?: number;
  hold?: number;
  decay: number;
  /** Offset from the voice start time. */
  when?: number;
  filter?: FilterSpec;
  /** Linear decay to zero instead of exponential decay (for swells / held notes). */
  linear?: boolean;
}

interface NoiseSpec {
  gain: number;
  attack?: number;
  hold?: number;
  decay: number;
  when?: number;
  /** Playback rate multiplier (default 1). */
  rate?: number;
  filter?: FilterSpec;
  linear?: boolean;
}

/**
 * Schedule a fast-attack / hold / decay envelope.
 * Returns the time at which the envelope reaches its end.
 */
function scheduleEnv(
  param: AudioParam,
  start: number,
  peak: number,
  attack: number,
  hold: number,
  decay: number,
  linear: boolean | undefined,
): number {
  const end = start + attack + hold + decay;
  param.setValueAtTime(0, start);
  param.linearRampToValueAtTime(peak, start + attack);
  const decayStart = start + attack + hold;
  if (hold > 0) param.setValueAtTime(peak, decayStart);
  if (linear) {
    param.linearRampToValueAtTime(0, end);
  } else {
    param.exponentialRampToValueAtTime(ENV_FLOOR, end);
  }
  return end;
}

/**
 * One playing sound: owns the voice token, the nodes it created and the
 * cleanup hook installed on its longest-lived source.
 */
class Voice {
  readonly ctx: AudioContext;
  readonly bus: AudioNode;
  readonly t0: number;

  private readonly core: AudioCore;
  private readonly token: number;
  private readonly noiseBuf: AudioBuffer | null;
  private readonly dest: AudioNode;
  private readonly nodes: AudioNode[] = [];
  private longest: AudioScheduledSourceNode | null = null;
  private longestEnd = -1;
  private cleaned = false;

  constructor(
    core: AudioCore,
    ctx: AudioContext,
    bus: AudioNode,
    noiseBuf: AudioBuffer | null,
    token: number,
    pan = 0,
  ) {
    this.core = core;
    this.ctx = ctx;
    this.bus = bus;
    this.noiseBuf = noiseBuf;
    this.token = token;
    this.dest = this.makeOutput(pan);
    const now = ctx.currentTime;
    this.t0 = (Number.isFinite(now) ? now : 0) + LEAD;
  }

  /**
   * Layer gains feed a stereo panner (when |pan| > 0.02 and the API exists)
   * that feeds the SFX bus; otherwise they go straight to the bus.
   */
  private makeOutput(pan: number): AudioNode {
    const value = clampNum(pan, 0, -1, 1);
    if (Math.abs(value) <= 0.02) return this.bus;
    try {
      const maybe = this.ctx as AudioContext & { createStereoPanner?: () => StereoPannerNode };
      if (typeof maybe.createStereoPanner !== 'function') return this.bus;
      const panner = maybe.createStereoPanner();
      if (!panner) return this.bus;
      panner.pan.value = value;
      this.track(panner);
      panner.connect(this.bus);
      return panner;
    } catch {
      return this.bus;
    }
  }

  /** Idempotent: disconnect every created node and release the voice token. */
  cleanup(): void {
    if (this.cleaned) return;
    this.cleaned = true;
    const nodes = this.nodes.splice(0, this.nodes.length);
    for (const node of nodes) {
      try {
        node.disconnect();
      } catch {
        /* ignore */
      }
    }
    this.longest = null;
    try {
      this.core.releaseVoice(this.token);
    } catch {
      /* ignore */
    }
  }

  /** Install cleanup on the longest source (or clean up now if nothing was built). */
  finish(): void {
    if (this.cleaned) return;
    const src = this.longest;
    if (!src) {
      this.cleanup();
      return;
    }
    try {
      src.onended = () => this.cleanup();
    } catch {
      this.cleanup();
    }
  }

  private track(node: AudioNode): void {
    this.nodes.push(node);
  }

  private trackSource(src: AudioScheduledSourceNode, stopAt: number): void {
    this.nodes.push(src);
    if (stopAt > this.longestEnd) {
      this.longestEnd = stopAt;
      this.longest = src;
    }
  }

  private makeFilter(spec: FilterSpec, start: number, active: number): BiquadFilterNode {
    const filter = this.ctx.createBiquadFilter();
    this.track(filter);
    filter.type = spec.type;
    filter.Q.setValueAtTime(clampNum(spec.q, 0.8, 0.0001, 30), start);
    const f0 = clampNum(spec.freq, 800, MIN_FREQ, MAX_FREQ);
    filter.frequency.setValueAtTime(f0, start);
    if (spec.freqEnd !== undefined && Number.isFinite(spec.freqEnd)) {
      const f1 = clampNum(spec.freqEnd, f0, MIN_FREQ, MAX_FREQ);
      const sweep = clampNum(spec.sweep, active, 0.005, 10);
      if (Math.abs(f1 - f0) > 0.5) {
        filter.frequency.exponentialRampToValueAtTime(f1, start + sweep);
      }
    }
    return filter;
  }

  /** Oscillator (optional pitch sweep, detune, filter) -> gain envelope -> bus. */
  tone(spec: ToneSpec): void {
    const when = clampNum(spec.when, 0, 0, 30);
    const start = this.t0 + when;
    const attack = clampNum(spec.attack, 0.004, 0.0005, 5);
    const hold = clampNum(spec.hold, 0, 0, 10);
    const decay = clampNum(spec.decay, 0.08, 0.005, 10);
    const active = attack + hold + decay;
    const peak = clampNum(spec.gain, 0.1, MIN_GAIN, MAX_GAIN);

    const osc = this.ctx.createOscillator();
    this.track(osc);
    try {
      osc.type = spec.wave ?? 'sine';
    } catch {
      osc.type = 'sine';
    }

    const f0 = clampNum(spec.freq, 220, MIN_FREQ, MAX_FREQ);
    osc.frequency.setValueAtTime(f0, start);
    if (spec.freqEnd !== undefined && Number.isFinite(spec.freqEnd)) {
      const f1 = clampNum(spec.freqEnd, f0, MIN_FREQ, MAX_FREQ);
      if (Math.abs(f1 - f0) > 0.01) {
        const sweep = clampNum(spec.sweep, active, 0.005, active + 0.5);
        osc.frequency.exponentialRampToValueAtTime(f1, start + sweep);
      }
    }
    const detune = clampNum(spec.detune, 0, -2400, 2400);
    if (detune !== 0) osc.detune.setValueAtTime(detune, start);

    let out: AudioNode = osc;
    if (spec.filter) {
      const filter = this.makeFilter(spec.filter, start, active);
      osc.connect(filter);
      out = filter;
    }
    const gain = this.ctx.createGain();
    this.track(gain);
    scheduleEnv(gain.gain, start, peak, attack, hold, decay, spec.linear);
    out.connect(gain);
    gain.connect(this.dest);

    const stopAt = start + active + STOP_TAIL;
    osc.start(start);
    osc.stop(stopAt);
    this.trackSource(osc, stopAt);
  }

  /** White-noise slice (random offset) -> optional filter -> gain envelope -> bus. */
  noise(spec: NoiseSpec): void {
    const buf = this.noiseBuf;
    if (!buf) return;
    const when = clampNum(spec.when, 0, 0, 30);
    const start = this.t0 + when;
    const attack = clampNum(spec.attack, 0.003, 0.0005, 5);
    const hold = clampNum(spec.hold, 0, 0, 10);
    const decay = clampNum(spec.decay, 0.08, 0.005, 10);
    const active = attack + hold + decay;
    const peak = clampNum(spec.gain, 0.1, MIN_GAIN, MAX_GAIN);
    const rate = clampNum(spec.rate, 1, 0.1, 8);

    const bufDur = Number.isFinite(buf.duration) && buf.duration > 0 ? buf.duration : 2;
    const src = this.ctx.createBufferSource();
    this.track(src);
    src.buffer = buf;
    if (Math.abs(rate - 1) > 0.001) src.playbackRate.setValueAtTime(rate, start);

    const needed = active * rate + 0.05;
    let offset = 0;
    if (needed >= bufDur - 0.02) {
      src.loop = true;
      src.loopStart = 0;
      src.loopEnd = bufDur;
      offset = Math.random() * Math.max(0, bufDur - 0.5);
    } else {
      src.loop = false;
      offset = Math.random() * Math.max(0, bufDur - needed);
    }

    let out: AudioNode = src;
    if (spec.filter) {
      const filter = this.makeFilter(spec.filter, start, active);
      src.connect(filter);
      out = filter;
    }
    const gain = this.ctx.createGain();
    this.track(gain);
    scheduleEnv(gain.gain, start, peak, attack, hold, decay, spec.linear);
    out.connect(gain);
    gain.connect(this.dest);

    const stopAt = start + active + STOP_TAIL;
    src.start(start, offset);
    src.stop(stopAt);
    this.trackSource(src, stopAt);
  }
}

/* ------------------------------------------------------------------ */
/* Sfx: all one-shot recipes                                           */
/* ------------------------------------------------------------------ */

export class Sfx {
  private tick = 0;

  constructor(private readonly core: AudioCore) {}

  /** Rolling variation seed from event fields, audio clock and call order. */
  private seed(a = 0, b = 0, c = 0): number {
    this.tick = (this.tick + 1) % 99991;
    return (
      (Number.isFinite(a) ? a : 0) * 12.9898 +
      (Number.isFinite(b) ? b : 0) * 78.233 +
      (Number.isFinite(c) ? c : 0) * 37.719 +
      this.now() * 7.13 +
      this.tick * 0.731
    );
  }

  private now(): number {
    try {
      const t = this.core.now();
      return Number.isFinite(t) ? t : 0;
    } catch {
      return 0;
    }
  }

  /**
   * Acquire a voice slot, run the recipe and arm cleanup. `durationSec` is the
   * audible length of the sound (a safety margin is added for the slot expiry).
   * `pan` (-1..1) adds a stereo panner between layer gains and the SFX bus.
   */
  private play(durationSec: number, build: (v: Voice) => void, pan = 0): void {
    let ctx: AudioContext | null = null;
    let bus: AudioNode | null = null;
    let noiseBuf: AudioBuffer | null = null;
    let token: number | null = null;
    try {
      ctx = this.core.context();
      bus = this.core.sfxBus();
      if (!ctx || !bus) return;
      token = this.core.acquireVoice(clampNum(durationSec + 0.08, 0.2, 0.05, 30));
      if (token === null) return;
      try {
        noiseBuf = this.core.noiseBuffer();
      } catch {
        noiseBuf = null;
      }
    } catch {
      if (token !== null) {
        try {
          this.core.releaseVoice(token);
        } catch {
          /* ignore */
        }
      }
      return;
    }

    const voice = new Voice(this.core, ctx, bus, noiseBuf, token, pan);
    try {
      build(voice);
      voice.finish();
    } catch {
      voice.cleanup();
    }
  }

  /**
   * Render a pure GunPlan through the live graph: one voice slot for
   * `plan.duration`, one source chain per layer, optional stereo panner.
   */
  renderPlan(plan: GunPlan): void {
    try {
      if (!plan || !Array.isArray(plan.layers) || plan.layers.length === 0) return;
      const duration = Number.isFinite(plan.duration) && plan.duration > 0 ? plan.duration : 0.25;
      const pan = Number.isFinite(plan.pan) ? Math.max(-1, Math.min(1, plan.pan)) : 0;
      this.play(
        duration,
        (v) => {
          for (const layer of plan.layers) {
            if (!layer || typeof layer !== 'object') continue;
            if (layer.kind === 'tone') {
              v.tone({
                wave: layer.wave,
                freq: layer.freq,
                freqEnd: layer.freqEnd,
                sweep: layer.sweep,
                detune: layer.detune,
                gain: layer.gain,
                attack: layer.attack,
                hold: layer.hold,
                decay: layer.decay,
                when: layer.when,
                filter: layer.filter,
                linear: layer.linear,
              });
            } else if (layer.kind === 'noise') {
              v.noise({
                gain: layer.gain,
                attack: layer.attack,
                hold: layer.hold,
                decay: layer.decay,
                when: layer.when,
                rate: layer.rate,
                filter: layer.filter,
                linear: layer.linear,
              });
            }
          }
        },
        pan,
      );
    } catch {
      /* never throw */
    }
  }

  /* ---------------------------------------------------------------- */
  /* Weapons (plan-based: gunPlan.ts)                                  */
  /* ---------------------------------------------------------------- */

  /** Pistol tower: dry crack + low body plan (Lv1–4, distance/pan aware). */
  pistolShot(level: number, s: number, spatial?: GunSpatial): void {
    this.renderPlan(buildPistolPlan(level, gunVariant(this.seed(s)), spatial ?? NO_SPATIAL));
  }

  /** MG tower: tight, short 4-layer burst (throttled globally by the engine). */
  mgShot(level: number, s: number, spatial?: GunSpatial): void {
    this.renderPlan(buildMgPlan(level, gunVariant(this.seed(s)), spatial ?? NO_SPATIAL));
  }

  /** Grenade tower launch: same chesty launch plan as grenadeLaunched. */
  grenadeShot(level: number, s: number, spatial?: GunSpatial): void {
    this.renderPlan(buildGrenadeLaunchPlan(level, gunVariant(this.seed(s)), spatial ?? NO_SPATIAL));
  }

  /** Defender: lighter, brighter crack; slot adds subtle deterministic pitch/pan spread. */
  defenderShot(slot: number, s: number, spatial?: GunSpatial): void {
    this.renderPlan(buildDefenderPlan(slot, gunVariant(this.seed(s)), spatial ?? NO_SPATIAL));
  }

  /** Grenade launch: chesty "푸웁" with dry low pressure tail (~0.80–0.82 s). */
  grenadeLaunched(level: number, s = 0, spatial?: GunSpatial): void {
    this.renderPlan(buildGrenadeLaunchPlan(level, gunVariant(this.seed(s)), spatial ?? NO_SPATIAL));
  }

  /** Explosion: 'grenade' (long, heavy) or 'chain' (shorter, higher, quieter). */
  explosion(kind: string, level: number, s: number, spatial?: GunSpatial): void {
    this.renderPlan(
      buildExplosionPlan(
        kind === 'chain' ? 'chain' : 'grenade',
        level,
        gunVariant(this.seed(s)),
        spatial ?? NO_SPATIAL,
      ),
    );
  }

  /** Damage tick: very short dull thud/tear + tiny click, quiet. */
  damage(kind: string, enemyType: string, amount: number, s: number): void {
    const p = vary(1, 0.12, s);
    const e = enemyProfile(enemyType);
    const bright = kind === 'flare' ? 1.5 : kind === 'grenade' || kind === 'chain' ? 0.8 : 1;
    const mag = clampNum(amount, 10, 0, 1000) > 40 ? 1.15 : 1;
    const body = p * e.pitch;
    this.play(0.08, (v) => {
      v.noise({
        gain: 0.07 * mag,
        attack: 0.001,
        hold: 0.003,
        decay: 0.035,
        filter: { type: 'lowpass', freq: 620 * body * bright, q: 0.9 },
      });
      v.noise({
        gain: 0.028 * mag,
        attack: 0.001,
        hold: 0.001,
        decay: 0.012,
        when: 0.002,
        filter: { type: 'bandpass', freq: 1900 * p * bright, q: 1.4 },
      });
    });
  }

  /** Limb severed: wet burst + bone crack + low thump. */
  limbSevered(kind: string, enemyType: string, s: number): void {
    const p = vary(1, 0.1, s);
    const e = enemyProfile(enemyType);
    const wet = kind === 'grenade' || kind === 'chain' ? 1.15 : 1;
    this.play(0.2, (v) => {
      v.noise({
        gain: 0.18 * wet,
        attack: 0.002,
        hold: 0.012,
        decay: 0.1,
        filter: { type: 'bandpass', freq: 820 * p, freqEnd: 360 * p, sweep: 0.1, q: 1.6 },
      });
      v.noise({
        gain: 0.15,
        attack: 0.001,
        hold: 0.002,
        decay: 0.018,
        when: 0.004,
        filter: { type: 'highpass', freq: 2700 * p, q: 0.8 },
      });
      v.tone({
        wave: 'sine',
        freq: 124 * p * e.pitch,
        freqEnd: 48 * p * e.pitch,
        sweep: 0.08,
        gain: 0.17 * e.gain,
        attack: 0.002,
        hold: 0.01,
        decay: 0.09,
      });
    });
  }

  /** Enemy killed: heavy collapse thud (low noise + sine drop). */
  enemyKilled(enemyType: string, s: number): void {
    const e = enemyProfile(enemyType);
    const p = vary(e.pitch, 0.07, s);
    this.play(0.34 * e.decay, (v) => {
      v.noise({
        gain: 0.2 * e.gain,
        attack: 0.002,
        hold: 0.02,
        decay: 0.16 * e.decay,
        filter: { type: 'lowpass', freq: 430 * p, freqEnd: 180 * p, sweep: 0.16, q: 0.8 },
      });
      v.tone({
        wave: 'sine',
        freq: 104 * p,
        freqEnd: 38 * p,
        sweep: 0.14,
        gain: 0.27 * e.gain,
        attack: 0.003,
        hold: 0.015,
        decay: 0.19 * e.decay,
      });
      v.noise({
        gain: 0.07 * e.gain,
        attack: 0.002,
        hold: 0.006,
        decay: 0.055,
        when: 0.015,
        filter: { type: 'bandpass', freq: 950 * p, q: 1.2 },
      });
    });
  }

  /** Enemy breached the base: impact boom + descending two-tone alarm blip. */
  enemyBreached(coreHp: number, damage: number, s: number): void {
    const p = vary(1, 0.05, s);
    this.play(0.62, (v) => {
      v.tone({
        wave: 'sine',
        freq: 86 * p,
        freqEnd: 32 * p,
        sweep: 0.3,
        gain: 0.38,
        attack: 0.003,
        hold: 0.02,
        decay: 0.4,
      });
      v.noise({
        gain: 0.24,
        attack: 0.002,
        hold: 0.02,
        decay: 0.26,
        filter: { type: 'lowpass', freq: 720 * p, freqEnd: 140 * p, sweep: 0.3, q: 0.8 },
      });
      v.tone({
        wave: 'square',
        freq: 640,
        gain: 0.065,
        attack: 0.003,
        hold: 0.075,
        decay: 0.025,
        when: 0.12,
        linear: true,
        filter: { type: 'lowpass', freq: 1700, q: 0.8 },
      });
      v.tone({
        wave: 'square',
        freq: 475,
        gain: 0.065,
        attack: 0.003,
        hold: 0.1,
        decay: 0.05,
        when: 0.235,
        linear: true,
        filter: { type: 'lowpass', freq: 1500, q: 0.8 },
      });
    });
  }

  /**
   * Boss phase transition: huge roar + sub impact with an added low metallic
   * drone/siren character — an inharmonic ring pair (~156 + ~233 Hz, slow
   * swell, ~1.2 s sustained decay) and a muted falling klaxon swell
   * (~147→98 Hz). Phase 3 is lower and slightly longer than phase 2.
   */
  bossPhase(phase: number, s: number): void {
    const p3 = typeof phase === 'number' && phase >= 3;
    const p = vary(1, 0.04, s);
    const lowMul = p3 ? 0.8 : 1;
    const tail = p3 ? 1.25 : 1;
    this.play(p3 ? 1.5 : 1.3, (v) => {
      // --- sub impact + roar (existing) ---
      v.tone({
        wave: 'sine',
        freq: 56 * lowMul * p,
        freqEnd: 22 * lowMul * p,
        sweep: 0.5,
        gain: 0.44,
        attack: 0.004,
        hold: 0.04,
        decay: 0.85 * tail,
      });
      v.tone({
        wave: 'sawtooth',
        freq: 94 * lowMul * p,
        freqEnd: 50 * lowMul * p,
        sweep: 0.65,
        gain: 0.22,
        attack: 0.04,
        hold: 0.16,
        decay: 0.78 * tail,
        filter: { type: 'lowpass', freq: 430 * lowMul, freqEnd: 170 * lowMul, sweep: 0.7, q: 1.2 },
      });
      v.tone({
        wave: 'sawtooth',
        freq: 99 * lowMul * p,
        freqEnd: 53 * lowMul * p,
        sweep: 0.65,
        gain: 0.13,
        attack: 0.05,
        hold: 0.14,
        decay: 0.72 * tail,
        filter: { type: 'lowpass', freq: 380 * lowMul, freqEnd: 160 * lowMul, sweep: 0.7, q: 1.2 },
      });
      v.noise({
        gain: 0.24,
        attack: 0.03,
        hold: 0.12,
        decay: 0.7 * tail,
        filter: { type: 'lowpass', freq: 760 * lowMul, freqEnd: 150 * lowMul, sweep: 0.6, q: 0.8 },
      });

      // --- added low metallic drone / siren character (new, quieter than the roar) ---
      // Inharmonic metallic ring pair (~156 Hz + ~233 Hz) with a slow swell.
      v.tone({
        wave: 'triangle',
        freq: 156 * lowMul,
        freqEnd: 148 * lowMul,
        sweep: 0.9,
        gain: 0.08,
        attack: 0.09,
        hold: 0.2,
        decay: 0.95,
        filter: { type: 'lowpass', freq: 620 * lowMul, freqEnd: 420 * lowMul, sweep: 0.9, q: 1.8 },
      });
      v.tone({
        wave: 'triangle',
        freq: 233 * lowMul,
        freqEnd: 220 * lowMul,
        sweep: 0.8,
        gain: 0.045,
        attack: 0.08,
        hold: 0.16,
        decay: 0.84,
        when: 0.02,
        filter: { type: 'lowpass', freq: 820 * lowMul, freqEnd: 640 * lowMul, sweep: 0.8, q: 2 },
      });
      // Muted falling klaxon swell (saw ~147→98 Hz through a dark lowpass).
      v.tone({
        wave: 'sawtooth',
        freq: 147 * lowMul * p,
        freqEnd: 98 * lowMul * p,
        sweep: 0.9,
        gain: 0.135,
        attack: 0.12,
        hold: 0.25,
        decay: 0.7 * tail,
        when: 0.14,
        filter: { type: 'lowpass', freq: 540 * lowMul, freqEnd: 300 * lowMul, sweep: 0.9, q: 1.3 },
      });
    });
  }

  /** Screamer: shrill pitch-swept shriek + heatwave hiss. */
  scream(s: number): void {
    const p = vary(1, 0.09, s);
    this.play(0.9, (v) => {
      v.tone({
        wave: 'sawtooth',
        freq: 470 * p,
        freqEnd: 1080 * p,
        sweep: 0.36,
        gain: 0.115,
        attack: 0.045,
        hold: 0.12,
        decay: 0.5,
        filter: { type: 'bandpass', freq: 900 * p, freqEnd: 1650 * p, sweep: 0.42, q: 3.6 },
      });
      v.tone({
        wave: 'triangle',
        freq: 705 * p,
        freqEnd: 1620 * p,
        sweep: 0.36,
        gain: 0.05,
        attack: 0.06,
        hold: 0.1,
        decay: 0.46,
      });
      v.noise({
        gain: 0.095,
        attack: 0.05,
        hold: 0.1,
        decay: 0.46,
        filter: { type: 'highpass', freq: 1500 * p, freqEnd: 3300 * p, sweep: 0.42, q: 0.9 },
      });
      v.noise({
        gain: 0.05,
        attack: 0.14,
        hold: 0.12,
        decay: 0.34,
        filter: { type: 'bandpass', freq: 2100 * p, freqEnd: 2800 * p, sweep: 0.45, q: 3.2 },
      });
    });
  }

  /* ---------------------------------------------------------------- */
  /* Structures / economy                                              */
  /* ---------------------------------------------------------------- */

  /** Barricade built: metallic install clank. */
  barricadeBuilt(tier: number): void {
    const t = clampNum(tier, 1, 1, 4);
    const f = 1.14 - t * 0.07;
    const g = 0.82 + t * 0.07;
    this.play(0.26, (v) => {
      v.noise({
        gain: 0.13 * g,
        attack: 0.001,
        hold: 0.004,
        decay: 0.05,
        filter: { type: 'bandpass', freq: 1750 * f, q: 1.6 },
      });
      v.tone({
        wave: 'square',
        freq: 540 * f,
        freqEnd: 500 * f,
        sweep: 0.1,
        gain: 0.075 * g,
        attack: 0.001,
        hold: 0.004,
        decay: 0.1,
        filter: { type: 'bandpass', freq: 1350 * f, q: 2.4 },
      });
      v.tone({
        wave: 'sine',
        freq: 1480 * f,
        freqEnd: 1430 * f,
        sweep: 0.1,
        gain: 0.045 * g,
        attack: 0.001,
        hold: 0.003,
        decay: 0.085,
      });
      v.tone({
        wave: 'sine',
        freq: 116 * f,
        freqEnd: 70 * f,
        sweep: 0.07,
        gain: 0.19 * g,
        attack: 0.002,
        hold: 0.01,
        decay: 0.1,
      });
    });
  }

  /** Barricade upgraded: reinforce clank + rising hum. */
  barricadeUpgraded(tier: number): void {
    const t = clampNum(tier, 1, 1, 4);
    const f = 1.08 - t * 0.05;
    this.play(0.6, (v) => {
      v.noise({
        gain: 0.12,
        attack: 0.001,
        hold: 0.004,
        decay: 0.06,
        filter: { type: 'bandpass', freq: 1600 * f, q: 2 },
      });
      v.tone({
        wave: 'triangle',
        freq: 490 * f,
        freqEnd: 455 * f,
        sweep: 0.12,
        gain: 0.085,
        attack: 0.001,
        hold: 0.005,
        decay: 0.12,
        filter: { type: 'bandpass', freq: 1200 * f, q: 2.2 },
      });
      v.tone({
        wave: 'sine',
        freq: 104 * f,
        freqEnd: 62 * f,
        sweep: 0.08,
        gain: 0.15,
        attack: 0.002,
        hold: 0.01,
        decay: 0.1,
        when: 0.01,
      });
      v.tone({
        wave: 'sawtooth',
        freq: 108 * f,
        freqEnd: 218 * f,
        sweep: 0.34,
        gain: 0.1,
        attack: 0.09,
        hold: 0.09,
        decay: 0.24,
        when: 0.08,
        linear: true,
        filter: { type: 'lowpass', freq: 650, freqEnd: 1350, sweep: 0.36, q: 1.1 },
      });
    });
  }

  /** Barricade hit: metal thud / rattle. */
  barricadeHit(tier: number, s: number): void {
    const t = clampNum(tier, 1, 1, 4);
    const p = vary(1.06 - t * 0.05, 0.07, s);
    this.play(0.14, (v) => {
      v.noise({
        gain: 0.125,
        attack: 0.001,
        hold: 0.003,
        decay: 0.055,
        filter: { type: 'bandpass', freq: 900 * p, freqEnd: 460 * p, sweep: 0.06, q: 1.5 },
      });
      v.tone({
        wave: 'triangle',
        freq: 210 * p,
        freqEnd: 108 * p,
        sweep: 0.06,
        gain: 0.16,
        attack: 0.001,
        hold: 0.004,
        decay: 0.08,
      });
      v.noise({
        gain: 0.04,
        attack: 0.001,
        hold: 0.002,
        decay: 0.025,
        when: 0.006,
        filter: { type: 'highpass', freq: 2100 * p, q: 0.9 },
      });
    });
  }

  /** Barricade broken: crash + metal ring + low boom. */
  barricadeBroken(tier: number): void {
    const t = clampNum(tier, 1, 1, 4);
    const f = 1.05 - t * 0.04;
    this.play(0.62, (v) => {
      v.tone({
        wave: 'sine',
        freq: 96 * f,
        freqEnd: 34 * f,
        sweep: 0.25,
        gain: 0.34,
        attack: 0.003,
        hold: 0.02,
        decay: 0.4,
      });
      v.noise({
        gain: 0.3,
        attack: 0.002,
        hold: 0.03,
        decay: 0.34,
        filter: { type: 'lowpass', freq: 2600 * f, freqEnd: 280 * f, sweep: 0.32, q: 0.8 },
      });
      v.tone({
        wave: 'triangle',
        freq: 760 * f,
        freqEnd: 590 * f,
        sweep: 0.28,
        gain: 0.075,
        attack: 0.002,
        hold: 0.03,
        decay: 0.26,
        filter: { type: 'bandpass', freq: 1150 * f, q: 3 },
      });
      v.noise({
        gain: 0.075,
        attack: 0.005,
        hold: 0.02,
        decay: 0.22,
        when: 0.01,
        filter: { type: 'bandpass', freq: 2500 * f, q: 3.2 },
      });
    });
  }

  /** Barricade sold: descending tone + scrape. */
  barricadeSold(refund: number): void {
    this.play(0.36, (v) => {
      v.noise({
        gain: 0.038,
        attack: 0.001,
        hold: 0.001,
        decay: 0.014,
        filter: { type: 'highpass', freq: 2600, q: 0.9 },
      });
      v.tone({
        wave: 'triangle',
        freq: 530,
        freqEnd: 255,
        sweep: 0.24,
        gain: 0.11,
        attack: 0.005,
        hold: 0.05,
        decay: 0.18,
      });
      v.noise({
        gain: 0.065,
        attack: 0.012,
        hold: 0.03,
        decay: 0.16,
        when: 0.02,
        filter: { type: 'bandpass', freq: 1900, freqEnd: 850, sweep: 0.18, q: 1.3 },
      });
    });
  }

  /** GunVariant for mechanic plans: skips work for pistol, nudges pitch per tower type. */
  private mechanicVariant(s: number, towerType: string): GunVariant {
    const variant = gunVariant(
      this.seed(s, towerType === 'grenade' ? 2 : towerType === 'mg' ? 1 : 0),
    );
    const nudge = towerType === 'grenade' ? -0.035 : towerType === 'mg' ? -0.015 : 0;
    if (nudge === 0) return variant;
    return {
      pitch: clampNum(variant.pitch + nudge, variant.pitch, 0.955, 1.045),
      gain: variant.gain,
      jitter: variant.jitter,
    };
  }

  /** Tower built: two-clack mechanic plan (pitch nudged slightly by tower type). */
  towerBuilt(towerType: string, s = 0, spatial?: GunSpatial): void {
    this.renderPlan(
      buildMechanicPlan('build', this.mechanicVariant(s, towerType), spatial ?? NO_SPATIAL),
    );
  }

  /** Tower upgraded: heavier two-clack mechanic plan + rising confirm blip. */
  towerUpgraded(towerType: string, level: number, s = 0, spatial?: GunSpatial): void {
    this.renderPlan(
      buildMechanicPlan('upgrade', this.mechanicVariant(s, towerType), spatial ?? NO_SPATIAL),
    );
  }

  /** Tower sold: descending mechanical tone + scrape. */
  towerSold(towerType: string): void {
    const f = towerType === 'grenade' ? 0.85 : towerType === 'mg' ? 0.93 : 1;
    this.play(0.36, (v) => {
      v.tone({
        wave: 'square',
        freq: 440 * f,
        freqEnd: 178 * f,
        sweep: 0.24,
        gain: 0.07,
        attack: 0.004,
        hold: 0.03,
        decay: 0.2,
        filter: { type: 'lowpass', freq: 1200, freqEnd: 600, sweep: 0.26, q: 1.1 },
      });
      v.tone({
        wave: 'triangle',
        freq: 220 * f,
        freqEnd: 108 * f,
        sweep: 0.24,
        gain: 0.095,
        attack: 0.004,
        hold: 0.03,
        decay: 0.22,
      });
      v.noise({
        gain: 0.05,
        attack: 0.01,
        hold: 0.02,
        decay: 0.14,
        filter: { type: 'bandpass', freq: 1400 * f, freqEnd: 600 * f, sweep: 0.16, q: 1.3 },
      });
    });
  }

  /** Base upgraded: deep rising confirm swell + clang. */
  baseUpgraded(track: string, level: number): void {
    const lv = clampNum(level, 1, 1, 3);
    const f = track === 'fortify' ? 0.9 : track === 'armory' ? 1 : 1.08;
    const g = 0.88 + lv * 0.07;
    this.play(0.95, (v) => {
      v.tone({
        wave: 'sine',
        freq: 55 * f,
        freqEnd: 110 * f,
        sweep: 0.5,
        gain: 0.25 * g,
        attack: 0.09,
        hold: 0.06,
        decay: 0.2,
        linear: true,
      });
      v.tone({
        wave: 'triangle',
        freq: 110 * f,
        freqEnd: 220 * f,
        sweep: 0.5,
        gain: 0.15 * g,
        attack: 0.1,
        hold: 0.06,
        decay: 0.2,
        filter: { type: 'lowpass', freq: 600, freqEnd: 1400, sweep: 0.5, q: 1 },
      });
      v.tone({
        wave: 'triangle',
        freq: 520 * f,
        freqEnd: 500 * f,
        sweep: 0.3,
        gain: 0.1 * g,
        attack: 0.002,
        hold: 0.025,
        decay: 0.32,
        when: 0.42,
        filter: { type: 'bandpass', freq: 1200, q: 3 },
      });
      v.noise({
        gain: 0.06 * g,
        attack: 0.001,
        hold: 0.002,
        decay: 0.035,
        when: 0.42,
        filter: { type: 'highpass', freq: 2100, q: 0.9 },
      });
    });
  }

  /** Repair all: three quick metallic taps + rising tone. */
  repairAll(repaired: number): void {
    const n = Number.isFinite(repaired) ? Math.max(0, Math.min(20, Math.floor(repaired))) : 0;
    const g = n > 6 ? 1.06 : 1;
    this.play(0.62, (v) => {
      v.noise({
        gain: 0.085 * g,
        attack: 0.001,
        hold: 0.002,
        decay: 0.022,
        when: 0,
        filter: { type: 'bandpass', freq: 1900, q: 2.2 },
      });
      v.noise({
        gain: 0.08 * g,
        attack: 0.001,
        hold: 0.002,
        decay: 0.022,
        when: 0.075,
        filter: { type: 'bandpass', freq: 2150, q: 2.2 },
      });
      v.noise({
        gain: 0.08 * g,
        attack: 0.001,
        hold: 0.002,
        decay: 0.022,
        when: 0.15,
        filter: { type: 'bandpass', freq: 2400, q: 2.2 },
      });
      v.tone({
        wave: 'triangle',
        freq: 330,
        freqEnd: 660,
        sweep: 0.34,
        gain: 0.085 * g,
        attack: 0.04,
        hold: 0.08,
        decay: 0.24,
        when: 0.1,
        linear: true,
      });
    });
  }

  /* ---------------------------------------------------------------- */
  /* Waves / abilities / stings                                        */
  /* ---------------------------------------------------------------- */

  /**
   * Wave start: low saw horn swell. Boss waves keep the horn (lower, longer)
   * and add a beat-frequency saw drone pair (~55 / 60.2 Hz), a low two-tone
   * metal siren swell (147 → 196 Hz) and a brief inharmonic partial (~233 Hz)
   * so a boss wave reads as an incoming threat klaxon. Total ~2.4 s.
   */
  waveStart(isBoss: boolean, wave: number): void {
    const boss = !!isBoss;
    const f = boss ? 0.5 : 1;
    this.play(boss ? 2.4 : 1.15, (v) => {
      // --- low saw horn swell (existing) ---
      v.tone({
        wave: 'sawtooth',
        freq: 146.8 * f,
        freqEnd: 220 * f,
        sweep: boss ? 0.7 : 0.45,
        gain: boss ? 0.23 : 0.15,
        attack: boss ? 0.22 : 0.12,
        hold: boss ? 0.5 : 0.22,
        decay: boss ? 0.85 : 0.42,
        filter: {
          type: 'lowpass',
          freq: boss ? 430 : 720,
          freqEnd: boss ? 680 : 1150,
          sweep: 0.6,
          q: 1.1,
        },
      });
      v.tone({
        wave: 'sawtooth',
        freq: 146.8 * f,
        freqEnd: 220 * f,
        sweep: boss ? 0.7 : 0.45,
        detune: 9,
        gain: boss ? 0.13 : 0.08,
        attack: boss ? 0.22 : 0.12,
        hold: boss ? 0.48 : 0.2,
        decay: boss ? 0.85 : 0.42,
        filter: {
          type: 'lowpass',
          freq: boss ? 430 : 720,
          freqEnd: boss ? 680 : 1150,
          sweep: 0.6,
          q: 1.1,
        },
      });
      v.tone({
        wave: 'sine',
        freq: 73.4 * f,
        gain: boss ? 0.2 : 0.11,
        attack: boss ? 0.2 : 0.1,
        hold: boss ? 0.45 : 0.2,
        decay: boss ? 0.8 : 0.38,
      });
      v.noise({
        gain: boss ? 0.11 : 0.065,
        attack: boss ? 0.2 : 0.12,
        hold: boss ? 0.35 : 0.18,
        decay: boss ? 0.6 : 0.32,
        filter: { type: 'lowpass', freq: boss ? 420 : 620, q: 0.7 },
      });

      if (!boss) return;

      // --- boss-only: beat-frequency sawtooth drone pair (55 / 60.2 Hz, ~5 Hz beat) ---
      v.tone({
        wave: 'sawtooth',
        freq: 55,
        gain: 0.1,
        attack: 0.38,
        hold: 0.95,
        decay: 0.85,
        when: 0.04,
        filter: { type: 'lowpass', freq: 500, freqEnd: 580, sweep: 1.2, q: 1.5 },
      });
      v.tone({
        wave: 'sawtooth',
        freq: 60.2,
        gain: 0.085,
        attack: 0.42,
        hold: 0.9,
        decay: 0.8,
        when: 0.07,
        filter: { type: 'lowpass', freq: 520, freqEnd: 600, sweep: 1.2, q: 1.5 },
      });
      // --- boss-only: low two-tone metal siren swell (147 Hz then 196 Hz) ---
      v.tone({
        wave: 'sawtooth',
        freq: 147,
        gain: 0.09,
        attack: 0.24,
        hold: 0.3,
        decay: 0.55,
        when: 0.2,
        filter: { type: 'lowpass', freq: 820, freqEnd: 700, sweep: 0.6, q: 1.3 },
      });
      v.tone({
        wave: 'sawtooth',
        freq: 196,
        gain: 0.1,
        attack: 0.22,
        hold: 0.42,
        decay: 0.68,
        when: 1.0,
        filter: { type: 'lowpass', freq: 920, freqEnd: 760, sweep: 0.7, q: 1.3 },
      });
      // --- boss-only: brief inharmonic metallic partial (~233 Hz, 0.26 s active) ---
      v.tone({
        wave: 'triangle',
        freq: 233,
        freqEnd: 227,
        sweep: 0.16,
        gain: 0.045,
        attack: 0.02,
        hold: 0.08,
        decay: 0.16,
        when: 1.0,
        filter: { type: 'lowpass', freq: 1200, q: 1.4 },
      });
    });
  }

  /** Wave clear: short rising release arpeggio (open, cold). */
  waveClear(wave: number): void {
    this.play(0.62, (v) => {
      const notes = [392.0, 523.25, 659.25, 783.99];
      const whens = [0, 0.09, 0.18, 0.27];
      const gains = [0.115, 0.115, 0.12, 0.13];
      for (let i = 0; i < notes.length; i++) {
        v.tone({
          wave: 'sine',
          freq: notes[i],
          gain: gains[i],
          attack: 0.006,
          hold: 0.035,
          decay: i === notes.length - 1 ? 0.28 : 0.22,
          when: whens[i],
        });
      }
    });
  }

  /** Flare ability: brief flashbang (bright burst + ring + thump). */
  abilityFlare(stunDuration: number): void {
    this.play(0.5, (v) => {
      v.noise({
        gain: 0.25,
        attack: 0.002,
        hold: 0.02,
        decay: 0.22,
        filter: { type: 'highpass', freq: 3000, freqEnd: 1800, sweep: 0.18, q: 0.8 },
      });
      v.noise({
        gain: 0.11,
        attack: 0.001,
        hold: 0.005,
        decay: 0.07,
        filter: { type: 'bandpass', freq: 1300, q: 0.9 },
      });
      v.tone({
        wave: 'sine',
        freq: 2380,
        freqEnd: 2280,
        sweep: 0.3,
        gain: 0.085,
        attack: 0.004,
        hold: 0.05,
        decay: 0.28,
      });
      v.tone({
        wave: 'sine',
        freq: 140,
        freqEnd: 50,
        sweep: 0.12,
        gain: 0.24,
        attack: 0.002,
        hold: 0.01,
        decay: 0.16,
      });
    });
  }

  /** Overdrive ability: rising power-up sweep. */
  abilityOverdrive(duration: number): void {
    this.play(0.8, (v) => {
      v.tone({
        wave: 'sawtooth',
        freq: 120,
        freqEnd: 480,
        sweep: 0.5,
        gain: 0.125,
        attack: 0.05,
        hold: 0.4,
        decay: 0.18,
        filter: { type: 'lowpass', freq: 500, freqEnd: 2300, sweep: 0.5, q: 1.4 },
      });
      v.tone({
        wave: 'sine',
        freq: 180,
        freqEnd: 720,
        sweep: 0.5,
        gain: 0.085,
        attack: 0.05,
        hold: 0.4,
        decay: 0.16,
      });
      v.noise({
        gain: 0.095,
        attack: 0.05,
        hold: 0.4,
        decay: 0.15,
        filter: { type: 'bandpass', freq: 420, freqEnd: 3000, sweep: 0.5, q: 1.5 },
      });
    });
  }

  /** Victory: ascending cold open-fifth arpeggio (heroic but hollow), ~1.5s. */
  victory(wave: number): void {
    this.play(1.62, (v) => {
      v.tone({
        wave: 'triangle',
        freq: 220.0,
        gain: 0.12,
        attack: 0.006,
        hold: 0.05,
        decay: 0.45,
        when: 0,
      });
      v.tone({
        wave: 'triangle',
        freq: 329.63,
        gain: 0.125,
        attack: 0.006,
        hold: 0.05,
        decay: 0.5,
        when: 0.13,
      });
      v.tone({
        wave: 'triangle',
        freq: 440.0,
        gain: 0.13,
        attack: 0.006,
        hold: 0.06,
        decay: 0.55,
        when: 0.26,
      });
      v.tone({
        wave: 'triangle',
        freq: 659.25,
        gain: 0.14,
        attack: 0.008,
        hold: 0.22,
        decay: 0.9,
        when: 0.4,
      });
    });
  }

  /** Defeat: descending dark low brass sting, ~1.7s. */
  defeat(wave: number): void {
    this.play(1.8, (v) => {
      v.tone({
        wave: 'sawtooth',
        freq: 146.83,
        gain: 0.125,
        attack: 0.02,
        hold: 0.2,
        decay: 0.55,
        when: 0,
        filter: { type: 'lowpass', freq: 520, q: 0.9 },
      });
      v.tone({
        wave: 'sawtooth',
        freq: 130.81,
        gain: 0.125,
        attack: 0.02,
        hold: 0.2,
        decay: 0.55,
        when: 0.24,
        filter: { type: 'lowpass', freq: 480, q: 0.9 },
      });
      v.tone({
        wave: 'sawtooth',
        freq: 116.54,
        gain: 0.135,
        attack: 0.02,
        hold: 0.22,
        decay: 0.6,
        when: 0.47,
        filter: { type: 'lowpass', freq: 440, q: 0.9 },
      });
      v.tone({
        wave: 'sawtooth',
        freq: 110.0,
        freqEnd: 73.42,
        sweep: 1.0,
        gain: 0.165,
        attack: 0.03,
        hold: 0.2,
        decay: 0.75,
        when: 0.72,
        filter: { type: 'lowpass', freq: 400, freqEnd: 260, sweep: 0.9, q: 0.9 },
      });
    });
  }

  /* ---------------------------------------------------------------- */
  /* UI                                                                */
  /* ---------------------------------------------------------------- */

  /**
   * UI palette: short sensor/console ticks and ack tones for the thermal pod
   * feed. All four stay quiet (layer peaks ≤ 0.08), total ≤ 0.28 s and avoid
   * 2–4 kHz tonal rings (the bandpass noise ticks are brief broadband ticks).
   */
  ui(kind: SfxUiKind): void {
    if (kind === 'click') {
      // Dry sensor tick: tight ~3.4 kHz bandpass transient + tiny falling blip.
      this.play(0.04, (v) => {
        v.noise({
          gain: 0.07,
          attack: 0.0008,
          hold: 0.001,
          decay: 0.014,
          filter: { type: 'bandpass', freq: 3400, freqEnd: 3200, sweep: 0.014, q: 3.2 },
        });
        v.tone({
          wave: 'sine',
          freq: 1320,
          freqEnd: 1120,
          sweep: 0.02,
          gain: 0.04,
          attack: 0.001,
          hold: 0.002,
          decay: 0.022,
        });
      });
      return;
    }
    if (kind === 'select') {
      // Sensor lock/ack: quick contact tick then a two-step rising blip (880 → 1320 Hz).
      this.play(0.11, (v) => {
        v.noise({
          gain: 0.055,
          attack: 0.0008,
          hold: 0.001,
          decay: 0.012,
          filter: { type: 'bandpass', freq: 3200, freqEnd: 2900, sweep: 0.012, q: 3 },
        });
        v.tone({
          wave: 'triangle',
          freq: 880,
          gain: 0.055,
          attack: 0.002,
          hold: 0.008,
          decay: 0.035,
          when: 0,
        });
        v.tone({
          wave: 'sine',
          freq: 1320,
          gain: 0.06,
          attack: 0.002,
          hold: 0.012,
          decay: 0.05,
          when: 0.035,
        });
      });
      return;
    }
    if (kind === 'error') {
      // Muted denial: double low buzz (132 → 117 Hz through a lowpass) + short bandpass click.
      this.play(0.22, (v) => {
        v.noise({
          gain: 0.035,
          attack: 0.001,
          hold: 0.001,
          decay: 0.014,
          filter: { type: 'bandpass', freq: 1600, freqEnd: 1200, sweep: 0.014, q: 2.2 },
        });
        v.tone({
          wave: 'square',
          freq: 132,
          gain: 0.07,
          attack: 0.003,
          hold: 0.05,
          decay: 0.02,
          when: 0,
          linear: true,
          filter: { type: 'lowpass', freq: 650, q: 1 },
        });
        v.tone({
          wave: 'square',
          freq: 117,
          gain: 0.07,
          attack: 0.003,
          hold: 0.06,
          decay: 0.03,
          when: 0.095,
          linear: true,
          filter: { type: 'lowpass', freq: 620, q: 1 },
        });
      });
      return;
    }
    if (kind === 'confirm') {
      // Sensor confirm: two-note rising ack (660 → 990 Hz, soft 3 ms attack) +
      // quiet fifth harmonic and a tiny high sensor tick.
      this.play(0.28, (v) => {
        v.tone({ wave: 'triangle', freq: 660, gain: 0.075, attack: 0.003, hold: 0.028, decay: 0.1, when: 0 });
        v.tone({ wave: 'triangle', freq: 990, gain: 0.08, attack: 0.003, hold: 0.035, decay: 0.15, when: 0.07 });
        v.tone({ wave: 'sine', freq: 1485, gain: 0.02, attack: 0.004, hold: 0.02, decay: 0.11, when: 0.07 });
        v.noise({
          gain: 0.028,
          attack: 0.0008,
          hold: 0.001,
          decay: 0.012,
          when: 0.07,
          filter: { type: 'bandpass', freq: 3300, freqEnd: 3000, sweep: 0.012, q: 3 },
        });
      });
    }
  }
}
