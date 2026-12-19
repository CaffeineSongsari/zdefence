/**
 * Low-level procedural WebAudio core for 잔열: AFTERHEAT.
 *
 * Owns the single AudioContext, the master/sfx/ambience bus graph, the
 * compressed master output, voice-slot accounting and the persistent dark
 * "thermal drone-pod feed" ambience bed. Everything is lazily created and
 * guarded so the module is safe to import / construct in Node (SSR, tests)
 * and never throws.
 *
 * Signal graph:
 *   SFX voices ──► sfxGain ─────┐
 *                               ├─► masterGain ─► compressor ─► destination
 *   ambience layers ─► ambienceGain ┘
 *
 * Ambience layer gains (AMBIENCE_LAYER_NAMES, fixed creation order, the only
 * direct inputs of ambienceGain):
 *   drone, wind, hum, boss, heartbeat, tinnitus, alarm,
 *   buzz, static, motor, sweep, swarm
 * The original seven layers keep their v1 target mixes. The five soundscape
 * layers stay quiet so SFX dominates: buzz (thin electrical hum), static
 * (radio hiss + crackles), motor (tape/motor whir), sweep (sensor pings) and
 * swarm (distant horde bed + formant bursts). Timer-driven one-shots are
 * scheduled from `updateAmbience(..., dt)` (no setTimeout / window) and route
 * into their layer gain so fade/intensity scales them.
 *
 * Volume curve: masterGain = (volume^2) when unmuted, 0 when muted.
 * (Quadratic taper feels more natural than linear on a 0..1 slider.)
 */
import type { GamePhase } from '../game/types';

/** Maximum number of concurrent one-shot SFX voices. */
export const MAX_VOICES = 28;

/**
 * Ambience layer gains in creation order. These are the only direct inputs of
 * the ambience bus gain node.
 */
export const AMBIENCE_LAYER_NAMES = [
  'drone',
  'wind',
  'hum',
  'boss',
  'heartbeat',
  'tinnitus',
  'alarm',
  'buzz',
  'static',
  'motor',
  'sweep',
  'swarm',
] as const;

export type AmbienceLayerName = (typeof AMBIENCE_LAYER_NAMES)[number];

/** Maximum swarm layer gain (the swarm layer target is `swarmLevel * SWARM_LAYER_MAX`). */
export const SWARM_LAYER_MAX = 0.075;

/* ------------------------------------------------------------------ */
/* Tuning constants                                                    */
/* ------------------------------------------------------------------ */

/**
 * Master safety-limiter policy for the DynamicsCompressorNode.
 *
 * Mix headroom rationale (see docs/AUDIO-REFERENCE.md §4):
 * - Threshold -3 dBFS (linear 0.708), 4 dB soft knee (knee region about
 *   -5..-1 dBFS), ratio 4:1. Normal single one-shots and MG overlaps at the
 *   default volume 0.7 (master gain 0.49) stay below the knee (>= ~1.1 dB
 *   margin), so the compressor does nothing in ordinary play: no constant gain
 *   reduction and no pumping.
 * - Only loud material at volume 1.0 or stacked overlaps enters the knee;
 *   the 2 ms attack and 4:1 ratio catch those peaks like a safety limiter.
 * - Release 100 ms is 2x the MG global throttle (50 ms) and 2.5x faster than
 *   the old 250 ms release, so automatic fire cannot accumulate ducking.
 */
export const COMPRESSOR_POLICY = Object.freeze({
  thresholdDb: -3,
  kneeDb: 4,
  ratio: 4,
  attackSec: 0.002,
  releaseSec: 0.1,
});

const COMPRESSOR_THRESHOLD = COMPRESSOR_POLICY.thresholdDb;
const COMPRESSOR_KNEE = COMPRESSOR_POLICY.kneeDb;
const COMPRESSOR_RATIO = COMPRESSOR_POLICY.ratio;
const COMPRESSOR_ATTACK = COMPRESSOR_POLICY.attackSec;
const COMPRESSOR_RELEASE = COMPRESSOR_POLICY.releaseSec;

const MIN_VOICE_DURATION = 0.02;
const MAX_VOICE_DURATION = 30;

const NOISE_SECONDS = 2.0;

/** Short linear master-gain ramp (seconds) to avoid clicks/pops. */
const VOLUME_RAMP_TIME = 0.045;

/** Smoothing time constants (seconds) for ambience parameter changes. */
const AMBIENCE_TIME_CONSTANT = 0.3;
const AMBIENCE_FADE_TIME_CONSTANT = 0.22;

/** Below this core ratio, heartbeat / tinnitus / alarm layers wake up. */
const LOW_CORE_THRESHOLD = 0.35;

const GAIN_EPSILON = 0.001;
const FREQ_EPSILON = 1;

const HEARTBEAT_SLOW_INTERVAL = 1.1;
const HEARTBEAT_FAST_INTERVAL = 0.55;
const ALARM_TOGGLE_INTERVAL = 0.85;
const ALARM_LOW_HZ = 392;
const ALARM_HIGH_HZ = 466.16;

/** Near-silent floor for exponential decays on one-shot child envelopes. */
const ENV_FLOOR = 0.0001;

/* Swarm intensity state */
const SWARM_DENSITY_PREP = 0.35;
const SWARM_DENSITY_COMBAT = 0.7;
const SWARM_DENSITY_BOSS = 0.9;
const SWARM_LOW_CORE_BONUS = 0.1;
const SWARM_RAMP_UP_PER_SEC = 0.18;
const SWARM_RAMP_DOWN_PER_SEC = 0.25;
const SWARM_BOOST_DECAY_SECONDS = 1.8;
const SWARM_BOOST_MAX = 0.4;
const SWARM_BOOST_STEP_MAX = 0.35;
const SWARM_BURST_MIN_LEVEL = 0.05;

/* Feed-soundscape timer intervals (seconds) */
const STATIC_INTERVAL_PREP = 4.0;
const STATIC_INTERVAL_COMBAT = 2.6;
const STATIC_INTERVAL_BOSS = 1.7;
const SWEEP_INTERVAL_PREP = 3.6;
const SWEEP_INTERVAL_COMBAT = 2.4;
const SWEEP_INTERVAL_BOSS = 1.6;
const SWEEP_LOW_CORE_SPEEDUP = 0.2;
const BOSS_SIREN_INTERVAL_MIN = 4.2;
const BOSS_SIREN_INTERVAL_SPAN = 0.4;
const BOSS_SIREN_INTERVAL_INITIAL = 4.4;
const SWARM_BURST_BASE_PREP = 2.8;
const SWARM_BURST_BASE_COMBAT = 1.2;
const SWARM_BURST_BASE_BOSS = 0.9;
const SWARM_BURST_DENSITY_BASE = 1.15;
const SWARM_BURST_DENSITY_SLOPE = 0.25;
const ALERT_INTERVAL_SLOW = 1.5;
const ALERT_INTERVAL_FAST = 1.2;

/* ------------------------------------------------------------------ */
/* Sanitizers / pure helpers                                           */
/* ------------------------------------------------------------------ */

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function sanitizeVolume(value: unknown): number {
  if (typeof value !== 'number' || Number.isNaN(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function sanitizePhase(value: unknown): GamePhase {
  return value === 'combat' || value === 'victory' || value === 'defeat' ? value : 'prep';
}

function sanitizeRatio(value: unknown): number {
  if (typeof value !== 'number' || Number.isNaN(value)) return 1;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function sanitizeDt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(0.25, value);
}

function sanitizeDuration(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return MIN_VOICE_DURATION;
  return Math.min(MAX_VOICE_DURATION, Math.max(MIN_VOICE_DURATION, value));
}

/** 0 at/above the threshold, 1 at coreRatio 0. */
function lowCoreIntensity(coreRatio: number): number {
  if (!(coreRatio < LOW_CORE_THRESHOLD)) return 0;
  const v = (LOW_CORE_THRESHOLD - coreRatio) / LOW_CORE_THRESHOLD;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/* ------------------------------------------------------------------ */
/* Internal graph shapes                                               */
/* ------------------------------------------------------------------ */

interface RememberedAmbience {
  phase: GamePhase;
  coreRatio: number;
  bossActive: boolean;
}

interface AmbienceTargets {
  // Original 7 layers (v1 mix, unchanged).
  drone: number;
  wind: number;
  hum: number;
  boss: number;
  heartbeat: number;
  tinnitus: number;
  alarm: number;
  // Feed-soundscape layers.
  buzz: number;
  static: number;
  motor: number;
  sweep: number;
  swarm: number;
  droneFilter: number;
  windFilter: number;
  /** True for victory/defeat: gains fade to 0, filters are left alone. */
  silent: boolean;
}

/**
 * Persistent ambience graph. Layer gains are created in AMBIENCE_LAYER_NAMES
 * order and are the only direct inputs of ambienceGain.
 */
interface AmbienceGraph {
  droneGain: GainNode;
  windGain: GainNode;
  humGain: GainNode;
  bossGain: GainNode;
  heartbeatGain: GainNode;
  tinnitusGain: GainNode;
  alarmGain: GainNode;
  buzzGain: GainNode;
  staticGain: GainNode;
  motorGain: GainNode;
  sweepGain: GainNode;
  swarmGain: GainNode;
  droneFilter: BiquadFilterNode;
  windFilter: BiquadFilterNode;
  alarmOsc: OscillatorNode;
  sources: AudioScheduledSourceNode[];
  nodes: AudioNode[];
  /** Last gain/filter targets applied or scheduled (for dedupe). */
  last: AmbienceTargets;
}

interface PendingThump {
  osc: OscillatorNode;
  env: GainNode;
}

/** A tracked timer-driven one-shot (sweep ping, crackle, swarm burst, ...). */
interface PendingBurst {
  nodes: AudioNode[];
  sources: AudioScheduledSourceNode[];
}

function computeAmbienceTargets(
  phase: GamePhase,
  coreRatio: number,
  bossActive: boolean,
  swarmLevel: number,
): AmbienceTargets {
  if (phase === 'victory' || phase === 'defeat') {
    return {
      drone: 0,
      wind: 0,
      hum: 0,
      boss: 0,
      heartbeat: 0,
      tinnitus: 0,
      alarm: 0,
      buzz: 0,
      static: 0,
      motor: 0,
      sweep: 0,
      swarm: 0,
      droneFilter: 340,
      windFilter: 480,
      silent: true,
    };
  }
  const combat = phase === 'combat';
  const boss = combat && bossActive;
  const intensity = lowCoreIntensity(coreRatio);
  const level = clamp(Number.isFinite(swarmLevel) ? swarmLevel : 0, 0, 1);
  return {
    drone: boss ? 0.28 : combat ? 0.21 : 0.16,
    wind: boss ? 0.16 : combat ? 0.14 : 0.11,
    hum: boss ? 0.07 : combat ? 0.06 : 0.025,
    boss: boss ? 0.16 : 0,
    heartbeat: intensity * 0.9,
    tinnitus: intensity * 0.02,
    alarm: intensity * 0.06,
    // Feed soundscape (kept quiet: boss healthy buzz+static+motor+swarm = 0.1675 <= 0.17).
    buzz: (boss ? 0.03 : combat ? 0.024 : 0.016) + 0.006 * intensity,
    static: (boss ? 0.038 : combat ? 0.032 : 0.024) + 0.006 * intensity,
    motor: boss ? 0.032 : combat ? 0.026 : 0.018,
    sweep: boss ? 1.0 : combat ? 1.0 : 0.8,
    swarm: level * SWARM_LAYER_MAX,
    droneFilter: boss ? 920 : combat ? 650 : 340,
    windFilter: boss ? 780 : combat ? 640 : 480,
    silent: false,
  };
}

/* ------------------------------------------------------------------ */
/* AudioCore                                                           */
/* ------------------------------------------------------------------ */

export class AudioCore {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private compressor: DynamicsCompressorNode | null = null;
  private sfxGain: GainNode | null = null;
  private ambienceGain: GainNode | null = null;
  private ambience: AmbienceGraph | null = null;

  private disposed = false;
  private unlockPromise: Promise<void> | null = null;

  private volume = 1;
  private muted = false;

  private noiseBufferCache: AudioBuffer | null = null;

  private voices = new Map<number, number>();
  private nextVoiceToken = 1;

  private ambienceState: RememberedAmbience = {
    phase: 'prep',
    coreRatio: 1,
    bossActive: false,
  };
  private heartbeatTimer = 0;
  private alarmTimer = 0;
  private alarmHigh = false;
  private pendingThumps: PendingThump[] = [];

  // Swarm intensity state (advances in updateAmbience even before unlock).
  private swarmDensity = 0;
  private swarmBoost = 0;

  // Feed-soundscape timers (advanced by sanitized dt inside updateAmbience).
  private staticTimer = 0;
  private staticJitter = 1;
  private sweepTimer = 0;
  private sweepJitter = 1;
  private bossSirenTimer = 0;
  private bossSirenInterval = BOSS_SIREN_INTERVAL_INITIAL;
  private swarmBurstTimer = 0;
  private swarmBurstJitter = 1;
  private alertTimer = 0;
  private pendingBursts: PendingBurst[] = [];

  /** Deterministic PRNG for burst variants and interval jitter (LCG). */
  private rngState = 0x9e3779b9;

  constructor() {
    /* must not touch window / AudioContext */
  }

  /**
   * Lazily create the AudioContext and resume it (user gesture).
   * Never throws and never rejects. Safe to call multiple times / concurrently.
   */
  unlock(): Promise<void> {
    try {
      if (this.disposed) return Promise.resolve();
      if (this.unlockPromise) return this.unlockPromise;
      const run: Promise<void> = this.doUnlock().catch((): void => {});
      let tracked: Promise<void>;
      tracked = run.finally(() => {
        if (this.unlockPromise === tracked) this.unlockPromise = null;
      });
      this.unlockPromise = tracked;
      return tracked;
    } catch {
      return Promise.resolve();
    }
  }

  private async doUnlock(): Promise<void> {
    if (this.disposed) return;

    if (!this.ctx) {
      const g = globalThis as unknown as {
        AudioContext?: unknown;
        webkitAudioContext?: unknown;
      };
      const Ctor = g.AudioContext ?? g.webkitAudioContext;
      if (typeof Ctor !== 'function') return;

      let created: AudioContext;
      try {
        created = new (Ctor as new () => AudioContext)();
      } catch {
        return;
      }
      if (!created) return;

      try {
        this.ctx = created;
        this.buildGraph(created);
      } catch {
        // Building failed: clean up everything and stay harmless.
        this.teardownGraph();
        this.stopPendingThumps();
        this.stopPendingBursts();
        this.ctx = null;
        this.noiseBufferCache = null;
        this.closeContextQuietly(created);
        return;
      }
    }

    const ctx = this.ctx;
    if (!ctx || this.disposed) return;

    try {
      if (ctx.state !== 'running') {
        await ctx.resume();
      }
    } catch {
      /* stay suspended; a later unlock() may retry the resume */
    }
  }

  /** True once an AudioContext has been created (it may still be suspended). */
  isUnlocked(): boolean {
    try {
      return !this.disposed && this.ctx !== null;
    } catch {
      return false;
    }
  }

  /** True when a context exists and ctx.state === 'running'. */
  isRunning(): boolean {
    return this.context() !== null;
  }

  /**
   * The AudioContext when it exists and is usable (state === 'running');
   * otherwise null. Never returns a suspended / interrupted / closed context.
   */
  context(): AudioContext | null {
    try {
      if (this.disposed) return null;
      const ctx = this.ctx;
      if (!ctx) return null;
      return ctx.state === 'running' ? ctx : null;
    } catch {
      return null;
    }
  }

  /** SFX bus input node (one-shots connect here), or null without a running context. */
  sfxBus(): AudioNode | null {
    try {
      if (!this.context()) return null;
      return this.sfxGain;
    } catch {
      return null;
    }
  }

  /** Current AudioContext time, or 0 when there is no context. */
  now(): number {
    try {
      if (this.disposed) return 0;
      const ctx = this.ctx;
      if (!ctx) return 0;
      const t = ctx.currentTime;
      return typeof t === 'number' && Number.isFinite(t) ? t : 0;
    } catch {
      return 0;
    }
  }

  /**
   * Apply master volume (clamped 0..1) and mute, smoothly (no clicks/pops).
   * Safe before unlock (remembered and applied when the graph is built) and after dispose.
   */
  setVolume(volume: number, muted: boolean): void {
    try {
      if (this.disposed) return;
      this.volume = sanitizeVolume(volume);
      this.muted = Boolean(muted);
      const ctx = this.ctx;
      const master = this.masterGain;
      if (!ctx || !master) return;
      const gain = master.gain;
      const now = ctx.currentTime;
      const target = this.volumeTarget();
      gain.cancelScheduledValues(now);
      gain.setValueAtTime(gain.value, now);
      gain.linearRampToValueAtTime(target, now + VOLUME_RAMP_TIME);
    } catch {
      /* never throw */
    }
  }

  /**
   * Reserve a voice slot for a one-shot of duration `durationSec` (used to
   * expire leaked slots). Prunes expired slots first. Returns a token, or
   * null when there is no running context or the voice cap is reached.
   */
  acquireVoice(durationSec: number): number | null {
    try {
      if (this.disposed) return null;
      const ctx = this.context();
      if (!ctx) return null;
      const now = ctx.currentTime;
      this.pruneVoices(now);
      if (this.voices.size >= MAX_VOICES) return null;
      const duration = sanitizeDuration(durationSec);
      let token = this.nextVoiceToken++;
      while (this.voices.has(token)) token = this.nextVoiceToken++;
      this.voices.set(token, now + duration);
      return token;
    } catch {
      return null;
    }
  }

  /** Release a previously acquired voice token early (idempotent, null-safe). */
  releaseVoice(token: number | null): void {
    try {
      if (token === null || token === undefined) return;
      this.voices.delete(token);
    } catch {
      /* never throw */
    }
  }

  /** Number of currently active (non-expired) voice slots. */
  activeVoiceCount(): number {
    try {
      if (this.disposed) return 0;
      if (this.ctx) this.pruneVoices(this.ctx.currentTime);
      return this.voices.size;
    } catch {
      return 0;
    }
  }

  /** Shared cached white-noise buffer (mono, ~2s), or null without a context. */
  noiseBuffer(): AudioBuffer | null {
    try {
      if (this.disposed) return null;
      const ctx = this.ctx;
      if (!ctx) return null;
      return this.ensureNoiseBuffer(ctx);
    } catch {
      return null;
    }
  }

  /**
   * Horde intensity boost for dramatic beats (explosion, breach, boss roar).
   * Adds clamp(amount, 0, 0.35) to the decaying boost (total boost <= 0.4).
   * NaN / non-finite / non-positive amounts are ignored. Safe before unlock
   * (remembered) and after dispose (no-op). Never throws.
   */
  boostSwarm(amount: number): void {
    try {
      if (this.disposed) return;
      if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) return;
      const add = Math.min(SWARM_BOOST_STEP_MAX, amount);
      this.swarmBoost = clamp(this.swarmBoost + add, 0, SWARM_BOOST_MAX);
      const ctx = this.ctx;
      const amb = this.ambience;
      if (ctx && amb) {
        const state = this.ambienceState;
        const targets = computeAmbienceTargets(state.phase, state.coreRatio, state.bossActive, this.swarmLevel());
        this.applyAmbience(
          ctx,
          targets,
          targets.silent ? AMBIENCE_FADE_TIME_CONSTANT : AMBIENCE_TIME_CONSTANT,
        );
      }
    } catch {
      /* never throw */
    }
  }

  /** Current swarm intensity 0..1 (density ramp + decaying boost); 0 after dispose. */
  swarmLevel(): number {
    try {
      if (this.disposed) return 0;
      const level = clamp(this.swarmDensity + this.swarmBoost, 0, 1);
      return Number.isFinite(level) ? level : 0;
    } catch {
      return 0;
    }
  }

  /**
   * Update ambience layers smoothly. Never throws. Safe before unlock (last
   * state is remembered and applied once the graph exists) and after dispose.
   * Also advances swarm density/boost and drives the feed-soundscape timers
   * (sensor pings, static crackles, swarm bursts, boss siren, low-core alert).
   */
  updateAmbience(phase: GamePhase, coreRatio: number, bossActive: boolean, dt: number): void {
    try {
      if (this.disposed) return;
      const safePhase = sanitizePhase(phase);
      const ratio = sanitizeRatio(coreRatio);
      const boss = Boolean(bossActive);
      const step = sanitizeDt(dt);

      this.ambienceState = { phase: safePhase, coreRatio: ratio, bossActive: boss };

      const isEnd = safePhase === 'victory' || safePhase === 'defeat';
      const combat = safePhase === 'combat';
      const effectiveBoss = combat && boss;
      const intensity = lowCoreIntensity(ratio);

      // Swarm intensity state advances even before unlock (combat ramps up over ~3–4 s).
      const baseDensity = effectiveBoss
        ? SWARM_DENSITY_BOSS
        : combat
          ? SWARM_DENSITY_COMBAT
          : SWARM_DENSITY_PREP;
      const densityTarget = isEnd ? 0 : clamp(baseDensity + SWARM_LOW_CORE_BONUS * intensity, 0, 1);
      if (step > 0) {
        const delta = densityTarget - this.swarmDensity;
        const maxUp = SWARM_RAMP_UP_PER_SEC * step;
        const maxDown = SWARM_RAMP_DOWN_PER_SEC * step;
        this.swarmDensity = clamp(this.swarmDensity + clamp(delta, -maxDown, maxUp), 0, 1);
        this.swarmBoost = clamp(
          this.swarmBoost * Math.exp(-step / SWARM_BOOST_DECAY_SECONDS),
          0,
          SWARM_BOOST_MAX,
        );
      }

      const ctx = this.ctx;
      const amb = this.ambience;
      if (!ctx || !amb) return;

      const targets = computeAmbienceTargets(safePhase, ratio, boss, this.swarmLevel());
      this.applyAmbience(ctx, targets, targets.silent ? AMBIENCE_FADE_TIME_CONSTANT : AMBIENCE_TIME_CONSTANT);
      this.updateLowCorePulse(ctx, amb, safePhase, ratio, step);
      this.updateSoundscape(ctx, amb, safePhase, intensity, effectiveBoss, step);
    } catch {
      /* never throw */
    }
  }

  /** Stop everything, close the context safely, release all nodes. All later calls are harmless. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const ctx = this.ctx;
    try {
      this.teardownGraph();
    } catch {
      /* ignore */
    }
    this.stopPendingThumps();
    this.stopPendingBursts();
    this.ctx = null;
    this.noiseBufferCache = null;
    this.voices.clear();
    this.unlockPromise = null;
    this.heartbeatTimer = 0;
    this.alarmTimer = 0;
    this.alarmHigh = false;
    this.swarmDensity = 0;
    this.swarmBoost = 0;
    this.resetSoundscapeTimers();
    if (ctx) this.closeContextQuietly(ctx);
  }

  /* ---------------------------------------------------------------- */
  /* Internals                                                         */
  /* ---------------------------------------------------------------- */

  private volumeTarget(): number {
    return this.muted ? 0 : this.volume * this.volume;
  }

  private pruneVoices(now: number): void {
    for (const [token, expiry] of this.voices) {
      if (expiry <= now) this.voices.delete(token);
    }
  }

  private nextRandom(): number {
    this.rngState = (Math.imul(this.rngState, 1664525) + 1013904223) >>> 0;
    return this.rngState / 4294967296;
  }

  private resetSoundscapeTimers(): void {
    this.staticTimer = 0;
    this.staticJitter = 1;
    this.sweepTimer = 0;
    this.sweepJitter = 1;
    this.bossSirenTimer = 0;
    this.bossSirenInterval = BOSS_SIREN_INTERVAL_INITIAL;
    this.swarmBurstTimer = 0;
    this.swarmBurstJitter = 1;
    this.alertTimer = 0;
  }

  private ensureNoiseBuffer(ctx: AudioContext): AudioBuffer {
    if (this.noiseBufferCache) return this.noiseBufferCache;
    const sampleRate = ctx.sampleRate;
    const length = Math.max(1, Math.floor(sampleRate * NOISE_SECONDS));
    const buffer = ctx.createBuffer(1, length, sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < data.length; i++) {
      data[i] = Math.random() * 2 - 1;
    }
    this.noiseBufferCache = buffer;
    return buffer;
  }

  private closeContextQuietly(ctx: AudioContext): void {
    try {
      if (ctx.state === 'closed') return;
      const result = ctx.close();
      if (result && typeof (result as Promise<void>).catch === 'function') {
        (result as Promise<void>).catch(() => {});
      }
    } catch {
      /* ignore */
    }
  }

  private buildGraph(ctx: AudioContext): void {
    const master = ctx.createGain();
    this.masterGain = master;
    master.gain.value = this.volumeTarget();

    const compressor = ctx.createDynamicsCompressor();
    this.compressor = compressor;
    compressor.threshold.value = COMPRESSOR_THRESHOLD;
    compressor.knee.value = COMPRESSOR_KNEE;
    compressor.ratio.value = COMPRESSOR_RATIO;
    compressor.attack.value = COMPRESSOR_ATTACK;
    compressor.release.value = COMPRESSOR_RELEASE;

    const sfx = ctx.createGain();
    this.sfxGain = sfx;
    sfx.gain.value = 1;
    const ambienceBus = ctx.createGain();
    this.ambienceGain = ambienceBus;
    ambienceBus.gain.value = 1;

    master.connect(compressor);
    compressor.connect(ctx.destination);
    sfx.connect(master);
    ambienceBus.connect(master);

    this.ambience = this.buildAmbience(ctx, ambienceBus, this.ambienceState);
    this.heartbeatTimer = 0;
    this.alarmTimer = 0;
    this.alarmHigh = false;
    this.resetSoundscapeTimers();
  }

  private teardownGraph(): void {
    const amb = this.ambience;
    this.ambience = null;
    if (amb) {
      for (const source of amb.sources) {
        try {
          source.stop();
        } catch {
          /* ignore */
        }
      }
      for (const node of amb.nodes) {
        try {
          node.disconnect();
        } catch {
          /* ignore */
        }
      }
    }
    const buses: Array<AudioNode | null> = [this.sfxGain, this.ambienceGain, this.masterGain, this.compressor];
    for (const node of buses) {
      if (!node) continue;
      try {
        node.disconnect();
      } catch {
        /* ignore */
      }
    }
    this.sfxGain = null;
    this.ambienceGain = null;
    this.masterGain = null;
    this.compressor = null;
  }

  private buildAmbience(ctx: AudioContext, bus: GainNode, state: RememberedAmbience): AmbienceGraph {
    const nodes: AudioNode[] = [];
    const sources: AudioScheduledSourceNode[] = [];
    const trackNode = <T extends AudioNode>(node: T): T => {
      nodes.push(node);
      return node;
    };
    const trackSource = <T extends AudioScheduledSourceNode>(source: T): T => {
      sources.push(source);
      nodes.push(source);
      return source;
    };

    try {
      const targets = computeAmbienceTargets(
        state.phase,
        state.coreRatio,
        state.bossActive,
        this.swarmLevel(),
      );

      // Persistent layer gains — the only direct inputs of ambienceGain.
      // Fixed creation order: AMBIENCE_LAYER_NAMES.
      const makeLayer = (level: number): GainNode => {
        const gain = trackNode(ctx.createGain());
        gain.gain.value = level;
        gain.connect(bus);
        return gain;
      };
      const droneGain = makeLayer(targets.drone);
      const windGain = makeLayer(targets.wind);
      const humGain = makeLayer(targets.hum);
      const bossGain = makeLayer(targets.boss);
      const heartbeatGain = makeLayer(targets.heartbeat);
      const tinnitusGain = makeLayer(targets.tinnitus);
      const alarmGain = makeLayer(targets.alarm);
      const buzzGain = makeLayer(targets.buzz);
      const staticGain = makeLayer(targets.static);
      const motorGain = makeLayer(targets.motor);
      const sweepGain = makeLayer(targets.sweep);
      const swarmGain = makeLayer(targets.swarm);

      // Low drone: two detuned low oscillators through a dark lowpass.
      const droneFilter = trackNode(ctx.createBiquadFilter());
      droneFilter.type = 'lowpass';
      droneFilter.frequency.value = targets.droneFilter;
      droneFilter.Q.value = 1.2;
      droneFilter.connect(droneGain);
      const droneMix = trackNode(ctx.createGain());
      droneMix.gain.value = 0.42;
      droneMix.connect(droneFilter);
      const droneOscA = trackSource(ctx.createOscillator());
      droneOscA.type = 'sawtooth';
      droneOscA.frequency.value = 41.2;
      const droneOscB = trackSource(ctx.createOscillator());
      droneOscB.type = 'triangle';
      droneOscB.frequency.value = 55.0;
      droneOscB.detune.value = -9;
      droneOscA.connect(droneMix);
      droneOscB.connect(droneMix);

      // Wind: looping noise through a bandpass.
      const windFilter = trackNode(ctx.createBiquadFilter());
      windFilter.type = 'bandpass';
      windFilter.frequency.value = targets.windFilter;
      windFilter.Q.value = 0.7;
      windFilter.connect(windGain);
      const windSource = trackSource(ctx.createBufferSource());
      windSource.buffer = this.ensureNoiseBuffer(ctx);
      windSource.loop = true;
      windSource.connect(windFilter);

      // Electrical hum: 50 Hz + 100 Hz harmonic through a bandpass.
      const humFilter = trackNode(ctx.createBiquadFilter());
      humFilter.type = 'bandpass';
      humFilter.frequency.value = 100;
      humFilter.Q.value = 0.6;
      humFilter.connect(humGain);
      const humMix = trackNode(ctx.createGain());
      humMix.gain.value = 0.55;
      humMix.connect(humFilter);
      const humOscMain = trackSource(ctx.createOscillator());
      humOscMain.type = 'sine';
      humOscMain.frequency.value = 50;
      const humOscHarmonic = trackSource(ctx.createOscillator());
      humOscHarmonic.type = 'triangle';
      humOscHarmonic.frequency.value = 100;
      const humHarmonicGain = trackNode(ctx.createGain());
      humHarmonicGain.gain.value = 0.3;
      humOscMain.connect(humMix);
      humOscHarmonic.connect(humHarmonicGain);
      humHarmonicGain.connect(humMix);

      // Boss tension: dissonant detuned saw pair through a resonant lowpass.
      const bossFilter = trackNode(ctx.createBiquadFilter());
      bossFilter.type = 'lowpass';
      bossFilter.frequency.value = 420;
      bossFilter.Q.value = 3;
      bossFilter.connect(bossGain);
      const bossMix = trackNode(ctx.createGain());
      bossMix.gain.value = 0.38;
      bossMix.connect(bossFilter);
      const bossOscA = trackSource(ctx.createOscillator());
      bossOscA.type = 'sawtooth';
      bossOscA.frequency.value = 73.42;
      const bossOscB = trackSource(ctx.createOscillator());
      bossOscB.type = 'sawtooth';
      bossOscB.frequency.value = 77.78;
      bossOscA.connect(bossMix);
      bossOscB.connect(bossMix);

      // Tinnitus: quiet high sine.
      const tinnitusOsc = trackSource(ctx.createOscillator());
      tinnitusOsc.type = 'sine';
      tinnitusOsc.frequency.value = 6200;
      tinnitusOsc.connect(tinnitusGain);

      // Alarm: soft two-tone oscillator (pitch toggled by updateAmbience).
      const alarmOsc = trackSource(ctx.createOscillator());
      alarmOsc.type = 'triangle';
      alarmOsc.frequency.value = ALARM_LOW_HZ;
      const alarmLevel = trackNode(ctx.createGain());
      alarmLevel.gain.value = 0.6;
      alarmOsc.connect(alarmLevel);
      alarmLevel.connect(alarmGain);

      // Buzz: thin electrical hum (124 Hz saw + 249 Hz triangle) through HP + BP.
      const buzzMix = trackNode(ctx.createGain());
      buzzMix.gain.value = 0.5;
      const buzzHighpass = trackNode(ctx.createBiquadFilter());
      buzzHighpass.type = 'highpass';
      buzzHighpass.frequency.value = 480;
      buzzHighpass.Q.value = 0.7;
      const buzzBandpass = trackNode(ctx.createBiquadFilter());
      buzzBandpass.type = 'bandpass';
      buzzBandpass.frequency.value = 760;
      buzzBandpass.Q.value = 1.0;
      const buzzTrim = trackNode(ctx.createGain());
      buzzTrim.gain.value = 0.85;
      buzzMix.connect(buzzHighpass);
      buzzHighpass.connect(buzzBandpass);
      buzzBandpass.connect(buzzTrim);
      buzzTrim.connect(buzzGain);
      const buzzOscA = trackSource(ctx.createOscillator());
      buzzOscA.type = 'sawtooth';
      buzzOscA.frequency.value = 124;
      const buzzOscB = trackSource(ctx.createOscillator());
      buzzOscB.type = 'triangle';
      buzzOscB.frequency.value = 249;
      const buzzOscAGain = trackNode(ctx.createGain());
      buzzOscAGain.gain.value = 0.6;
      const buzzOscBGain = trackNode(ctx.createGain());
      buzzOscBGain.gain.value = 0.4;
      buzzOscA.connect(buzzOscAGain);
      buzzOscAGain.connect(buzzMix);
      buzzOscB.connect(buzzOscBGain);
      buzzOscBGain.connect(buzzMix);

      // Static: looping radio hiss (BP ~2900 Hz Q 0.7 → LP ~6500 Hz).
      const staticBandpass = trackNode(ctx.createBiquadFilter());
      staticBandpass.type = 'bandpass';
      staticBandpass.frequency.value = 2900;
      staticBandpass.Q.value = 0.7;
      const staticLowpass = trackNode(ctx.createBiquadFilter());
      staticLowpass.type = 'lowpass';
      staticLowpass.frequency.value = 6500;
      staticLowpass.Q.value = 0.7;
      staticBandpass.connect(staticLowpass);
      staticLowpass.connect(staticGain);
      const staticSource = trackSource(ctx.createBufferSource());
      staticSource.buffer = this.ensureNoiseBuffer(ctx);
      staticSource.loop = true;
      staticSource.connect(staticBandpass);

      // Motor: tape/motor whir (triangle 86 Hz + sawtooth 172.5 Hz → LP 420 Hz).
      const motorMix = trackNode(ctx.createGain());
      motorMix.gain.value = 0.45;
      const motorFilter = trackNode(ctx.createBiquadFilter());
      motorFilter.type = 'lowpass';
      motorFilter.frequency.value = 420;
      motorFilter.Q.value = 1.0;
      motorMix.connect(motorFilter);
      motorFilter.connect(motorGain);
      const motorOscA = trackSource(ctx.createOscillator());
      motorOscA.type = 'triangle';
      motorOscA.frequency.value = 86;
      const motorOscB = trackSource(ctx.createOscillator());
      motorOscB.type = 'sawtooth';
      motorOscB.frequency.value = 172.5;
      motorOscA.connect(motorMix);
      motorOscB.connect(motorMix);

      // Sweep: no persistent nodes; sweepGain only receives timer-driven pings.

      // Swarm bed: distant murmur (noise → two parallel bandpass formants) + quiet growl.
      const swarmNoise = trackSource(ctx.createBufferSource());
      swarmNoise.buffer = this.ensureNoiseBuffer(ctx);
      swarmNoise.loop = true;
      const swarmFormant1 = trackNode(ctx.createBiquadFilter());
      swarmFormant1.type = 'bandpass';
      swarmFormant1.frequency.value = 330;
      swarmFormant1.Q.value = 1.6;
      const swarmFormant2 = trackNode(ctx.createBiquadFilter());
      swarmFormant2.type = 'bandpass';
      swarmFormant2.frequency.value = 820;
      swarmFormant2.Q.value = 2.2;
      const swarmFormantGain1 = trackNode(ctx.createGain());
      swarmFormantGain1.gain.value = 0.16;
      const swarmFormantGain2 = trackNode(ctx.createGain());
      swarmFormantGain2.gain.value = 0.1;
      swarmNoise.connect(swarmFormant1);
      swarmFormant1.connect(swarmFormantGain1);
      swarmFormantGain1.connect(swarmGain);
      swarmNoise.connect(swarmFormant2);
      swarmFormant2.connect(swarmFormantGain2);
      swarmFormantGain2.connect(swarmGain);
      const swarmGrowl = trackSource(ctx.createOscillator());
      swarmGrowl.type = 'triangle';
      swarmGrowl.frequency.value = 58;
      const swarmGrowlFilter = trackNode(ctx.createBiquadFilter());
      swarmGrowlFilter.type = 'lowpass';
      swarmGrowlFilter.frequency.value = 240;
      swarmGrowlFilter.Q.value = 0.8;
      const swarmGrowlGain = trackNode(ctx.createGain());
      swarmGrowlGain.gain.value = 0.2;
      swarmGrowl.connect(swarmGrowlFilter);
      swarmGrowlFilter.connect(swarmGrowlGain);
      swarmGrowlGain.connect(swarmGain);

      const startAt = ctx.currentTime;
      for (const source of sources) source.start(startAt);

      return {
        droneGain,
        windGain,
        humGain,
        bossGain,
        heartbeatGain,
        tinnitusGain,
        alarmGain,
        buzzGain,
        staticGain,
        motorGain,
        sweepGain,
        swarmGain,
        droneFilter,
        windFilter,
        alarmOsc,
        sources,
        nodes,
        last: { ...targets },
      };
    } catch (err) {
      for (const source of sources) {
        try {
          source.stop();
        } catch {
          /* ignore */
        }
      }
      for (const node of nodes) {
        try {
          node.disconnect();
        } catch {
          /* ignore */
        }
      }
      throw err;
    }
  }

  private applyAmbience(ctx: AudioContext, next: AmbienceTargets, timeConstant: number): void {
    const amb = this.ambience;
    if (!amb) return;
    const now = ctx.currentTime;
    const last = amb.last;
    const ramp = (param: AudioParam, target: number, prev: number, epsilon: number): number => {
      if (Math.abs(target - prev) <= epsilon) return prev;
      try {
        param.cancelScheduledValues(now);
        param.setTargetAtTime(target, now, timeConstant);
        return target;
      } catch {
        return prev;
      }
    };

    last.drone = ramp(amb.droneGain.gain, next.drone, last.drone, GAIN_EPSILON);
    last.wind = ramp(amb.windGain.gain, next.wind, last.wind, GAIN_EPSILON);
    last.hum = ramp(amb.humGain.gain, next.hum, last.hum, GAIN_EPSILON);
    last.boss = ramp(amb.bossGain.gain, next.boss, last.boss, GAIN_EPSILON);
    last.heartbeat = ramp(amb.heartbeatGain.gain, next.heartbeat, last.heartbeat, GAIN_EPSILON);
    last.tinnitus = ramp(amb.tinnitusGain.gain, next.tinnitus, last.tinnitus, GAIN_EPSILON);
    last.alarm = ramp(amb.alarmGain.gain, next.alarm, last.alarm, GAIN_EPSILON);
    last.buzz = ramp(amb.buzzGain.gain, next.buzz, last.buzz, GAIN_EPSILON);
    last.static = ramp(amb.staticGain.gain, next.static, last.static, GAIN_EPSILON);
    last.motor = ramp(amb.motorGain.gain, next.motor, last.motor, GAIN_EPSILON);
    last.sweep = ramp(amb.sweepGain.gain, next.sweep, last.sweep, GAIN_EPSILON);
    last.swarm = ramp(amb.swarmGain.gain, next.swarm, last.swarm, GAIN_EPSILON);
    if (!next.silent) {
      last.droneFilter = ramp(amb.droneFilter.frequency, next.droneFilter, last.droneFilter, FREQ_EPSILON);
      last.windFilter = ramp(amb.windFilter.frequency, next.windFilter, last.windFilter, FREQ_EPSILON);
    }
    last.silent = next.silent;
  }

  private updateLowCorePulse(
    ctx: AudioContext,
    amb: AmbienceGraph,
    phase: GamePhase,
    coreRatio: number,
    dt: number,
  ): void {
    const isEnd = phase === 'victory' || phase === 'defeat';
    const intensity = lowCoreIntensity(coreRatio);
    if (isEnd || intensity <= 0) {
      this.heartbeatTimer = 0;
      this.alarmTimer = 0;
      return;
    }

    // Heartbeat: one "lub-dub" pair per beat, faster as the core weakens.
    const interval = HEARTBEAT_SLOW_INTERVAL - (HEARTBEAT_SLOW_INTERVAL - HEARTBEAT_FAST_INTERVAL) * intensity;
    this.heartbeatTimer += dt;
    if (this.heartbeatTimer >= interval) {
      this.heartbeatTimer -= interval;
      if (this.heartbeatTimer >= interval) this.heartbeatTimer = 0;
      this.scheduleHeartbeat(ctx, amb);
    }

    // Alarm: soft two-tone oscillator, alternating pitch every ~0.85s of low-core time.
    this.alarmTimer += dt;
    if (this.alarmTimer >= ALARM_TOGGLE_INTERVAL) {
      this.alarmTimer -= ALARM_TOGGLE_INTERVAL;
      if (this.alarmTimer >= ALARM_TOGGLE_INTERVAL) this.alarmTimer = 0;
      this.alarmHigh = !this.alarmHigh;
      const freq = this.alarmHigh ? ALARM_HIGH_HZ : ALARM_LOW_HZ;
      try {
        const param = amb.alarmOsc.frequency;
        const now = ctx.currentTime;
        param.cancelScheduledValues(now);
        param.setTargetAtTime(freq, now, 0.05);
      } catch {
        /* ignore */
      }
    }
  }

  /** Timer-driven feed soundscape (static crackle, sensor sweep, boss siren, swarm bursts, alert pulse). */
  private updateSoundscape(
    ctx: AudioContext,
    amb: AmbienceGraph,
    phase: GamePhase,
    intensity: number,
    boss: boolean,
    dt: number,
  ): void {
    if (phase === 'victory' || phase === 'defeat') {
      this.resetSoundscapeTimers();
      return;
    }
    const combat = phase === 'combat';

    // Radio static crackle / squelch.
    this.staticTimer += dt;
    const staticBase = boss ? STATIC_INTERVAL_BOSS : combat ? STATIC_INTERVAL_COMBAT : STATIC_INTERVAL_PREP;
    const staticInterval = staticBase * this.staticJitter;
    if (this.staticTimer >= staticInterval) {
      this.staticTimer -= staticInterval;
      if (this.staticTimer >= staticInterval) this.staticTimer = 0;
      this.scheduleStaticCrackle(ctx, amb);
      this.staticJitter = 0.9 + 0.2 * this.nextRandom();
    }

    // Periodic sensor sweep / sonar ping (faster with low-core intensity).
    this.sweepTimer += dt;
    const sweepBase = boss ? SWEEP_INTERVAL_BOSS : combat ? SWEEP_INTERVAL_COMBAT : SWEEP_INTERVAL_PREP;
    const sweepInterval = Math.max(0.4, sweepBase * (1 - SWEEP_LOW_CORE_SPEEDUP * intensity) * this.sweepJitter);
    if (this.sweepTimer >= sweepInterval) {
      this.sweepTimer -= sweepInterval;
      if (this.sweepTimer >= sweepInterval) this.sweepTimer = 0;
      this.scheduleSweepPing(ctx, amb);
      this.sweepJitter = 0.92 + 0.16 * this.nextRandom();
    }

    // Boss ambient siren swells (combat + bossActive only).
    if (boss) {
      this.bossSirenTimer += dt;
      if (this.bossSirenTimer >= this.bossSirenInterval) {
        this.bossSirenTimer -= this.bossSirenInterval;
        if (this.bossSirenTimer >= this.bossSirenInterval) this.bossSirenTimer = 0;
        this.scheduleBossSiren(ctx, amb);
        this.bossSirenInterval =
          BOSS_SIREN_INTERVAL_MIN + BOSS_SIREN_INTERVAL_SPAN * this.nextRandom();
      }
    } else {
      this.bossSirenTimer = 0;
    }

    // Distant horde bursts (only while the swarm layer is above the floor).
    const level = this.swarmLevel();
    if (level > SWARM_BURST_MIN_LEVEL) {
      this.swarmBurstTimer += dt;
      const burstBase = boss ? SWARM_BURST_BASE_BOSS : combat ? SWARM_BURST_BASE_COMBAT : SWARM_BURST_BASE_PREP;
      const burstInterval = Math.max(
        0.35,
        burstBase *
          (SWARM_BURST_DENSITY_BASE - SWARM_BURST_DENSITY_SLOPE * this.swarmDensity) *
          this.swarmBurstJitter,
      );
      if (this.swarmBurstTimer >= burstInterval) {
        this.swarmBurstTimer -= burstInterval;
        if (this.swarmBurstTimer >= burstInterval) this.swarmBurstTimer = 0;
        this.scheduleSwarmBurst(ctx, amb);
        this.swarmBurstJitter = 0.88 + 0.24 * this.nextRandom();
      }
    } else {
      this.swarmBurstTimer = 0;
    }

    // Low-core muted two-beep alert pulse (only while the core is critical).
    if (intensity > 0) {
      this.alertTimer += dt;
      const alertInterval = ALERT_INTERVAL_SLOW - (ALERT_INTERVAL_SLOW - ALERT_INTERVAL_FAST) * intensity;
      if (this.alertTimer >= alertInterval) {
        this.alertTimer -= alertInterval;
        if (this.alertTimer >= alertInterval) this.alertTimer = 0;
        this.scheduleAlertPulse(ctx, amb);
      }
    } else {
      this.alertTimer = 0;
    }
  }

  /* ---------------------------------------------------------------- */
  /* One-shot scheduling helpers (heartbeat remains above)             */
  /* ---------------------------------------------------------------- */

  /** Linear attack → hold → exponential decay to ENV_FLOOR (or linear to 0). Returns end time. */
  private scheduleChildEnvelope(
    param: AudioParam,
    start: number,
    peak: number,
    attack: number,
    hold: number,
    decay: number,
    linearDecay = false,
  ): number {
    const end = start + attack + hold + decay;
    param.setValueAtTime(0, start);
    param.linearRampToValueAtTime(peak, start + attack);
    if (hold > 0) param.setValueAtTime(peak, start + attack + hold);
    if (linearDecay) param.linearRampToValueAtTime(0, end);
    else param.exponentialRampToValueAtTime(ENV_FLOOR, end);
    return end;
  }

  private registerBurst(nodes: AudioNode[], sources: AudioScheduledSourceNode[], longest: AudioScheduledSourceNode): void {
    const entry: PendingBurst = { nodes, sources };
    const cleanup = (): void => {
      const i = this.pendingBursts.indexOf(entry);
      if (i >= 0) this.pendingBursts.splice(i, 1);
      for (const node of nodes) {
        try {
          node.disconnect();
        } catch {
          /* ignore */
        }
      }
    };
    longest.onended = cleanup;
    this.pendingBursts.push(entry);
  }

  private abortBurst(nodes: AudioNode[], sources: AudioScheduledSourceNode[]): void {
    for (const source of sources) {
      try {
        source.onended = null;
      } catch {
        /* ignore */
      }
      try {
        source.stop();
      } catch {
        /* ignore */
      }
    }
    for (const node of nodes) {
      try {
        node.disconnect();
      } catch {
        /* ignore */
      }
    }
  }

  private stopPendingBursts(): void {
    const list = this.pendingBursts;
    this.pendingBursts = [];
    for (const entry of list) {
      for (const source of entry.sources) {
        try {
          source.onended = null;
        } catch {
          /* ignore */
        }
        try {
          source.stop();
        } catch {
          /* ignore */
        }
      }
      for (const node of entry.nodes) {
        try {
          node.disconnect();
        } catch {
          /* ignore */
        }
      }
    }
  }

  /** Short bandpassed noise "squelch" burst into staticGain (0.05–0.075 s, child peak 0.38–0.46). */
  private scheduleStaticCrackle(ctx: AudioContext, amb: AmbienceGraph): void {
    const nodes: AudioNode[] = [];
    const sources: AudioScheduledSourceNode[] = [];
    try {
      const t = ctx.currentTime;
      const duration = 0.05 + 0.025 * this.nextRandom();
      const attack = 0.003;
      const hold = 0.004;
      const decay = Math.max(0.01, duration - attack - hold);
      const peak = 0.38 + 0.08 * this.nextRandom();

      const src = ctx.createBufferSource();
      src.buffer = this.ensureNoiseBuffer(ctx);
      src.loop = true;
      const filter = ctx.createBiquadFilter();
      filter.type = 'bandpass';
      filter.Q.value = 1.4;
      filter.frequency.setValueAtTime(3800, t);
      filter.frequency.exponentialRampToValueAtTime(2400, t + duration);
      const env = ctx.createGain();
      const end = this.scheduleChildEnvelope(env.gain, t, peak, attack, hold, decay);

      src.connect(filter);
      filter.connect(env);
      env.connect(amb.staticGain);
      nodes.push(src, filter, env);
      sources.push(src);

      src.start(t);
      src.stop(end + 0.03);
      this.registerBurst(nodes, sources, src);
    } catch {
      this.abortBurst(nodes, sources);
    }
  }

  /** Sensor sweep ping: main 1560→1180 Hz blip (peak 0.05) + echo (0.012) + BP tick (0.02) into sweepGain. */
  private scheduleSweepPing(ctx: AudioContext, amb: AmbienceGraph): void {
    const nodes: AudioNode[] = [];
    const sources: AudioScheduledSourceNode[] = [];
    try {
      const t = ctx.currentTime;

      // Main blip: sine 1560→1180 Hz, 4 ms attack, 0.2 s decay, peak 0.05.
      const mainOsc = ctx.createOscillator();
      mainOsc.type = 'sine';
      mainOsc.frequency.setValueAtTime(1560, t);
      mainOsc.frequency.exponentialRampToValueAtTime(1180, t + 0.2);
      const mainEnv = ctx.createGain();
      const mainEnd = this.scheduleChildEnvelope(mainEnv.gain, t, 0.05, 0.004, 0, 0.2);
      mainOsc.connect(mainEnv);
      mainEnv.connect(amb.sweepGain);
      mainOsc.start(t);
      mainOsc.stop(mainEnd + 0.04);
      nodes.push(mainOsc, mainEnv);
      sources.push(mainOsc);

      // Faint echo blip at +0.16 s: sine 1240→940 Hz, peak 0.012, 0.146 s decay.
      const echoStart = t + 0.16;
      const echoOsc = ctx.createOscillator();
      echoOsc.type = 'sine';
      echoOsc.frequency.setValueAtTime(1240, echoStart);
      echoOsc.frequency.exponentialRampToValueAtTime(940, echoStart + 0.15);
      const echoEnv = ctx.createGain();
      const echoEnd = this.scheduleChildEnvelope(echoEnv.gain, echoStart, 0.012, 0.004, 0, 0.146);
      echoOsc.connect(echoEnv);
      echoEnv.connect(amb.sweepGain);
      echoOsc.start(echoStart);
      echoOsc.stop(echoEnd + 0.04);
      nodes.push(echoOsc, echoEnv);
      sources.push(echoOsc);

      // Tiny bandpass tick at the start.
      const tickSrc = ctx.createBufferSource();
      tickSrc.buffer = this.ensureNoiseBuffer(ctx);
      tickSrc.loop = true;
      const tickFilter = ctx.createBiquadFilter();
      tickFilter.type = 'bandpass';
      tickFilter.frequency.value = 3200;
      tickFilter.Q.value = 2.5;
      const tickEnv = ctx.createGain();
      const tickEnd = this.scheduleChildEnvelope(tickEnv.gain, t, 0.02, 0.001, 0.001, 0.012);
      tickSrc.connect(tickFilter);
      tickFilter.connect(tickEnv);
      tickEnv.connect(amb.sweepGain);
      tickSrc.start(t);
      tickSrc.stop(tickEnd + 0.03);
      nodes.push(tickSrc, tickFilter, tickEnv);
      sources.push(tickSrc);

      this.registerBurst(nodes, sources, echoOsc); // echo ends last
    } catch {
      this.abortBurst(nodes, sources);
    }
  }

  /** Swarm horde burst: (a) low formant groan or (b) scrape/footstep with tiny thud, into swarmGain. */
  private scheduleSwarmBurst(ctx: AudioContext, amb: AmbienceGraph): void {
    const nodes: AudioNode[] = [];
    const sources: AudioScheduledSourceNode[] = [];
    try {
      const t = ctx.currentTime;
      const groan = this.nextRandom() < 0.55;
      let longest: AudioScheduledSourceNode;

      if (groan) {
        // (a) Low formant groan: sawtooth 84→64 Hz through two bandpass formants.
        const attack = 0.06 + 0.04 * this.nextRandom();
        const hold = 0.08;
        const decay = 0.3 + 0.1 * this.nextRandom();
        const active = attack + hold + decay;
        const peak = 0.5 + 0.15 * this.nextRandom(); // 0.50–0.65 → effective <= 0.049 at max swarm gain

        const osc = ctx.createOscillator();
        osc.type = 'sawtooth';
        osc.frequency.setValueAtTime(84, t);
        osc.frequency.exponentialRampToValueAtTime(64, t + active);
        const formant1 = ctx.createBiquadFilter();
        formant1.type = 'bandpass';
        formant1.Q.value = 3.5;
        formant1.frequency.setValueAtTime(350, t);
        formant1.frequency.exponentialRampToValueAtTime(300, t + active);
        const formant2 = ctx.createBiquadFilter();
        formant2.type = 'bandpass';
        formant2.Q.value = 4;
        formant2.frequency.setValueAtTime(760, t);
        formant2.frequency.exponentialRampToValueAtTime(520, t + active);
        const formantGain1 = ctx.createGain();
        formantGain1.gain.value = 0.7;
        const formantGain2 = ctx.createGain();
        formantGain2.gain.value = 0.5;
        const env = ctx.createGain();
        const end = this.scheduleChildEnvelope(env.gain, t, peak, attack, hold, decay);

        osc.connect(formant1);
        formant1.connect(formantGain1);
        formantGain1.connect(env);
        osc.connect(formant2);
        formant2.connect(formantGain2);
        formantGain2.connect(env);
        env.connect(amb.swarmGain);

        osc.start(t);
        osc.stop(end + 0.04);
        nodes.push(osc, formant1, formant2, formantGain1, formantGain2, env);
        sources.push(osc);
        longest = osc;
      } else {
        // (b) Scrape / footstep: bandpass noise 1700→900 Hz + tiny sine thud.
        const attack = 0.012;
        const hold = 0.012;
        const total = 0.06 + 0.06 * this.nextRandom(); // 0.06–0.12 s active
        const decay = Math.max(0.02, total - attack - hold);
        const peak = 0.35 + 0.15 * this.nextRandom(); // 0.35–0.50

        const src = ctx.createBufferSource();
        src.buffer = this.ensureNoiseBuffer(ctx);
        src.loop = true;
        const filter = ctx.createBiquadFilter();
        filter.type = 'bandpass';
        filter.Q.value = 1.6;
        filter.frequency.setValueAtTime(1700, t);
        filter.frequency.exponentialRampToValueAtTime(900, t + attack + hold + decay);
        const env = ctx.createGain();
        const end = this.scheduleChildEnvelope(env.gain, t, peak, attack, hold, decay);
        src.connect(filter);
        filter.connect(env);
        env.connect(amb.swarmGain);
        src.start(t);
        src.stop(end + 0.04);
        nodes.push(src, filter, env);
        sources.push(src);

        const thudStart = t + 0.005;
        const thud = ctx.createOscillator();
        thud.type = 'sine';
        thud.frequency.setValueAtTime(70, thudStart);
        thud.frequency.exponentialRampToValueAtTime(50, thudStart + 0.09);
        const thudEnv = ctx.createGain();
        const thudEnd = this.scheduleChildEnvelope(thudEnv.gain, thudStart, 0.15, 0.004, 0.005, 0.08);
        thud.connect(thudEnv);
        thudEnv.connect(amb.swarmGain);
        thud.start(thudStart);
        thud.stop(thudEnd + 0.03);
        nodes.push(thud, thudEnv);
        sources.push(thud);

        longest = end + 0.04 >= thudEnd + 0.03 ? src : thud;
      }

      this.registerBurst(nodes, sources, longest);
    } catch {
      this.abortBurst(nodes, sources);
    }
  }

  /** Boss ambient siren swell: sawtooth 98→147→98 Hz through LP 520 Hz + inharmonic partial into bossGain. */
  private scheduleBossSiren(ctx: AudioContext, amb: AmbienceGraph): void {
    const nodes: AudioNode[] = [];
    const sources: AudioScheduledSourceNode[] = [];
    try {
      const t = ctx.currentTime;
      const peak = 0.22 + 0.06 * this.nextRandom(); // 0.22–0.28 → effective <= 0.045 at bossGain 0.16

      const main = ctx.createOscillator();
      main.type = 'sawtooth';
      main.frequency.setValueAtTime(98, t);
      main.frequency.exponentialRampToValueAtTime(147, t + 0.3);
      main.frequency.exponentialRampToValueAtTime(98, t + 0.65);
      const filter = ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.value = 520;
      filter.Q.value = 1.8;
      const env = ctx.createGain();
      const end = this.scheduleChildEnvelope(env.gain, t, peak, 0.15, 0.25, 0.5);
      main.connect(filter);
      filter.connect(env);
      env.connect(amb.bossGain);
      main.start(t);
      main.stop(end + 0.04);
      nodes.push(main, filter, env);
      sources.push(main);

      // Short inharmonic metallic partial (174.6 Hz or 246.9 Hz, 0.2 s, quiet).
      const partialStart = t + 0.05;
      const partial = ctx.createOscillator();
      partial.type = 'triangle';
      partial.frequency.value = this.nextRandom() < 0.5 ? 174.6 : 246.9;
      const partialEnv = ctx.createGain();
      const partialEnd = this.scheduleChildEnvelope(partialEnv.gain, partialStart, 0.07, 0.01, 0.04, 0.15);
      partial.connect(partialEnv);
      partialEnv.connect(amb.bossGain);
      partial.start(partialStart);
      partial.stop(partialEnd + 0.03);
      nodes.push(partial, partialEnv);
      sources.push(partial);

      this.registerBurst(nodes, sources, main);
    } catch {
      this.abortBurst(nodes, sources);
    }
  }

  /** Low-core muted alert pulse: 466 Hz triangle + 392 Hz sine beeps + low 233 Hz support into alarmGain. */
  private scheduleAlertPulse(ctx: AudioContext, amb: AmbienceGraph): void {
    const nodes: AudioNode[] = [];
    const sources: AudioScheduledSourceNode[] = [];
    try {
      const t = ctx.currentTime;
      const addNote = (
        wave: OscillatorType,
        freq: number,
        start: number,
        peak: number,
        attack: number,
        hold: number,
        decay: number,
      ): AudioScheduledSourceNode => {
        const osc = ctx.createOscillator();
        osc.type = wave;
        osc.frequency.setValueAtTime(freq, start);
        const env = ctx.createGain();
        const end = this.scheduleChildEnvelope(env.gain, start, peak, attack, hold, decay);
        osc.connect(env);
        env.connect(amb.alarmGain);
        osc.start(start);
        osc.stop(end + 0.03);
        nodes.push(osc, env);
        sources.push(osc);
        return osc;
      };

      // Two muted beeps in the same pitch family as the alarm toggle, plus low support.
      addNote('triangle', ALARM_HIGH_HZ, t, 0.36, 0.006, 0.05, 0.13);
      const second = addNote('sine', ALARM_LOW_HZ, t + 0.2, 0.34, 0.006, 0.05, 0.15);
      addNote('sine', 233.08, t, 0.16, 0.01, 0.06, 0.18);
      this.registerBurst(nodes, sources, second); // second beep ends last
    } catch {
      this.abortBurst(nodes, sources);
    }
  }

  private scheduleHeartbeat(ctx: AudioContext, amb: AmbienceGraph): void {
    const now = ctx.currentTime;
    // "lub" then "dub".
    this.scheduleThump(ctx, amb, now, 0.9, 0.2);
    this.scheduleThump(ctx, amb, now + 0.16, 0.62, 0.17);
  }

  private scheduleThump(
    ctx: AudioContext,
    amb: AmbienceGraph,
    startTime: number,
    peak: number,
    length: number,
  ): void {
    let osc: OscillatorNode | null = null;
    let env: GainNode | null = null;
    try {
      const t = Math.max(startTime, ctx.currentTime);
      osc = ctx.createOscillator();
      env = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(64, t);
      osc.frequency.exponentialRampToValueAtTime(34, t + length);
      env.gain.setValueAtTime(0.0001, t);
      env.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), t + 0.018);
      env.gain.exponentialRampToValueAtTime(0.0001, t + length + 0.05);
      osc.connect(env);
      env.connect(amb.heartbeatGain);

      const entry: PendingThump = { osc, env };
      const cleanup = (): void => {
        const i = this.pendingThumps.indexOf(entry);
        if (i >= 0) this.pendingThumps.splice(i, 1);
        try {
          osc?.disconnect();
        } catch {
          /* ignore */
        }
        try {
          env?.disconnect();
        } catch {
          /* ignore */
        }
      };
      osc.onended = cleanup;
      osc.start(t);
      osc.stop(t + length + 0.06);
      this.pendingThumps.push(entry);
    } catch {
      try {
        osc?.disconnect();
      } catch {
        /* ignore */
      }
      try {
        env?.disconnect();
      } catch {
        /* ignore */
      }
    }
  }

  private stopPendingThumps(): void {
    const list = this.pendingThumps;
    this.pendingThumps = [];
    for (const { osc, env } of list) {
      try {
        osc.onended = null;
      } catch {
        /* ignore */
      }
      try {
        osc.stop();
      } catch {
        /* ignore */
      }
      try {
        osc.disconnect();
      } catch {
        /* ignore */
      }
      try {
        env.disconnect();
      } catch {
        /* ignore */
      }
    }
  }
}
