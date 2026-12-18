/**
 * Low-level procedural WebAudio core for 잔열: AFTERHEAT.
 *
 * Owns the single AudioContext, the master/sfx/ambience bus graph, the
 * compressed master output, voice-slot accounting and the persistent dark
 * ambience bed. Everything is lazily created and guarded so the module is
 * safe to import / construct in Node (SSR, tests) and never throws.
 *
 * Signal graph:
 *   SFX voices ──► sfxGain ─────┐
 *                               ├─► masterGain ─► compressor ─► destination
 *   ambience layers ─► ambienceGain ┘
 *
 * Volume curve: masterGain = (volume^2) when unmuted, 0 when muted.
 * (Quadratic taper feels more natural than linear on a 0..1 slider.)
 */
import type { GamePhase } from '../game/types';

/** Maximum number of concurrent one-shot SFX voices. */
export const MAX_VOICES = 28;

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

/* ------------------------------------------------------------------ */
/* Sanitizers / pure helpers                                           */
/* ------------------------------------------------------------------ */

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
  drone: number;
  wind: number;
  hum: number;
  boss: number;
  heartbeat: number;
  tinnitus: number;
  alarm: number;
  droneFilter: number;
  windFilter: number;
  /** True for victory/defeat: gains fade to 0, filters are left alone. */
  silent: boolean;
}

/**
 * Persistent ambience graph. Layer gains are created in this exact order and
 * are the only direct inputs of ambienceGain:
 *   drone, wind, hum, boss, heartbeat, tinnitus, alarm
 */
interface AmbienceGraph {
  droneGain: GainNode;
  windGain: GainNode;
  humGain: GainNode;
  bossGain: GainNode;
  heartbeatGain: GainNode;
  tinnitusGain: GainNode;
  alarmGain: GainNode;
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

function computeAmbienceTargets(
  phase: GamePhase,
  coreRatio: number,
  bossActive: boolean,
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
      droneFilter: 340,
      windFilter: 480,
      silent: true,
    };
  }
  const combat = phase === 'combat';
  const boss = combat && bossActive;
  const intensity = lowCoreIntensity(coreRatio);
  return {
    drone: boss ? 0.28 : combat ? 0.21 : 0.16,
    wind: boss ? 0.16 : combat ? 0.14 : 0.11,
    hum: boss ? 0.07 : combat ? 0.06 : 0.025,
    boss: boss ? 0.16 : 0,
    heartbeat: intensity * 0.9,
    tinnitus: intensity * 0.02,
    alarm: intensity * 0.06,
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
   * Update ambience layers smoothly. Never throws. Safe before unlock (last
   * state is remembered and applied once the graph exists) and after dispose.
   */
  updateAmbience(phase: GamePhase, coreRatio: number, bossActive: boolean, dt: number): void {
    try {
      if (this.disposed) return;
      const safePhase = sanitizePhase(phase);
      const ratio = sanitizeRatio(coreRatio);
      const boss = Boolean(bossActive);
      const step = sanitizeDt(dt);

      this.ambienceState = { phase: safePhase, coreRatio: ratio, bossActive: boss };

      const ctx = this.ctx;
      const amb = this.ambience;
      if (!ctx || !amb) return;

      const targets = computeAmbienceTargets(safePhase, ratio, boss);
      this.applyAmbience(ctx, targets, targets.silent ? AMBIENCE_FADE_TIME_CONSTANT : AMBIENCE_TIME_CONSTANT);
      this.updateLowCorePulse(ctx, amb, safePhase, ratio, step);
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
    this.ctx = null;
    this.noiseBufferCache = null;
    this.voices.clear();
    this.unlockPromise = null;
    this.heartbeatTimer = 0;
    this.alarmTimer = 0;
    this.alarmHigh = false;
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
      const targets = computeAmbienceTargets(state.phase, state.coreRatio, state.bossActive);

      // Persistent layer gains — the only direct inputs of ambienceGain.
      // Fixed creation order: drone, wind, hum, boss, heartbeat, tinnitus, alarm.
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

    // Alarm: soft two-tone, alternating pitch every ~0.85s of low-core time.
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
