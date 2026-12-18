/**
 * Pure, deterministic gun / explosion / mechanic plan builders for
 * 잔열: AFTERHEAT (WebAudio procedural synthesis only).
 *
 * Design targets (inspired by measured recorded-shot profiles: low/mid heavy
 * bodies with a dry 1–2 ms attack, short smoke/action noise ~35–40 ms later
 * and only a short tail — no long 2–4 kHz sine rings, no slow attacks on
 * transients, no stacked subs on small sounds):
 *   - Pistol    : 6 layers, ~0.32–0.34 s, crack + bite + mid body + one low sine + smoke + soft air tail
 *   - Defender  : 5 layers, ~0.18–0.19 s, lighter/brighter than pistol, slot pitch/pan spread
 *   - MG        : 4 layers, ~0.13 s, tight tick + punch + restrained sine + mech tick (safe at 20 shots/s)
 *   - Grenade   : 6 layers, ~0.80–0.82 s, chesty sweep 360→95 Hz + gas noise + low pressure tail
 *   - Explosion : 8 layers (chain 7), ~0.96–1.06 s (chain ~0.47–0.52 s, higher pitch, lower gain)
 *   - Mechanic  : 6 layers build / 7 upgrade, two clacks + tiny metallic rings (+ confirm blip)
 *
 * Every builder sanitizes its inputs, never throws and returns finite data.
 * `audio/sfx.ts` renders these plans through the live AudioContext and
 * `tests/audio/planMetrics.ts` renders the same data offline in Node.
 */
import { BASE_CENTER } from '../game/config';
import type { GunPlan, PlannedFilter, PlannedLayer, PlannedNoise, PlannedTone } from './plan';
import { planLayersEnd } from './plan';

export interface GunVariant {
  /** Pitch multiplier 0.955..1.045. */
  pitch: number;
  /** Gain multiplier 0.9..1.1. */
  gain: number;
  /** Timing-jitter amount 0..1 (applies to non-transient layers only). */
  jitter: number;
}

export interface GunSpatial {
  /** Distance in tiles from the listener (>= 0). */
  distance: number;
  /** Stereo position -1..1. */
  pan: number;
}

/** Hard upper bounds on planned audible length (seconds). */
export const GUN_DURATION_CAPS = Object.freeze({
  pistol: 0.36,
  defender: 0.22,
  mg: 0.18,
  grenadeLaunch: 0.85,
  explosion: 1.15,
  explosionChain: 0.6,
  mechanic: 0.45,
} as const);

const VARIANT_PITCH_MIN = 0.955;
const VARIANT_PITCH_MAX = 1.045;
const VARIANT_GAIN_MIN = 0.9;
const VARIANT_GAIN_MAX = 1.1;

/** Distance shaping constants (arena is ~14×10 tiles). */
const DISTANCE_GAIN_HALF = 18;
const DISTANCE_GAIN_MIN = 0.45;
const AIR_CUTOFF_BASE = 15000;
const AIR_CUTOFF_FALLOFF = 12;
const AIR_CUTOFF_MIN = 3500;
const PAN_SPAN = 6;
const BRIGHT_MIN = 0.35;

/** Global gain trim on chain explosions (0.75–0.85 target band). */
const CHAIN_GAIN = 0.8;

/* ------------------------------------------------------------------ */
/* Sanitizers / pure helpers                                           */
/* ------------------------------------------------------------------ */

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** Deterministic 0..1 hash. */
function hash01(n: number): number {
  const s = Math.sin(n * 12.9898 + 4.1414) * 43758.5453;
  const f = s - Math.floor(s);
  return f < 0 ? 0 : f >= 1 ? 0.999999 : f;
}

function finiteOr(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

/* ------------------------------------------------------------------ */
/* Variant / spatial shaping                                           */
/* ------------------------------------------------------------------ */

/**
 * Deterministic variation profile for one shot: pitch 0.955..1.045,
 * gain 0.9..1.1, jitter 0..1. Same seed → same variant; bad seeds act as 0.
 */
export function gunVariant(seed: number): GunVariant {
  // Fold huge seeds into a bounded range first so hash inputs can never overflow.
  const raw = finiteOr(seed, 0);
  const s = ((raw % 100003) + 100003) % 100003;
  const r1 = hash01(s * 0.7139 + 11.31);
  const r2 = hash01(s * 1.2713 + 47.77);
  const r3 = hash01(s * 2.117 + 93.19);
  return {
    pitch: VARIANT_PITCH_MIN + r1 * (VARIANT_PITCH_MAX - VARIANT_PITCH_MIN),
    gain: VARIANT_GAIN_MIN + r2 * (VARIANT_GAIN_MAX - VARIANT_GAIN_MIN),
    jitter: r3,
  };
}

/** Stereo pan for a world x relative to the listener x (span 6 tiles → -1..1). */
export function panFor(x: number, listenerX: number): number {
  const px = finiteOr(x, 0);
  const lx = finiteOr(listenerX, 0);
  return clamp((px - lx) / PAN_SPAN, -1, 1);
}

/** Mild inverse-distance gain, clamped to 0.45..1 (distance clamped >= 0). */
export function distanceGain(distance: number): number {
  const d = Math.max(0, finiteOr(distance, 0));
  return clamp(1 / (1 + d / DISTANCE_GAIN_HALF), DISTANCE_GAIN_MIN, 1);
}

/** Approximate air absorption cutoff in Hz (3500..15000, always positive). */
export function airCutoff(distance: number): number {
  const d = Math.max(0, finiteOr(distance, 0));
  return clamp(AIR_CUTOFF_BASE * Math.exp(-d / AIR_CUTOFF_FALLOFF), AIR_CUTOFF_MIN, AIR_CUTOFF_BASE);
}

/** Extra attenuation for bright layers with distance (0.35..1). */
export function brightScale(distance: number): number {
  const d = Math.max(0, finiteOr(distance, 0));
  return clamp(BRIGHT_MIN + (1 - BRIGHT_MIN) * Math.exp(-d / 8), BRIGHT_MIN, 1);
}

/**
 * World position → distance + pan relative to the listener (defaults to the
 * shelter at BASE_CENTER; read inside the function so config changes apply).
 */
export function spatialFromPosition(
  x: number,
  y: number,
  listener?: { x: number; y: number },
): GunSpatial {
  const rawListener = listener && typeof listener === 'object' ? listener : null;
  const baseX = finiteOr(BASE_CENTER.x, 0);
  const baseY = finiteOr(BASE_CENTER.y, 0);
  const lx = finiteOr(rawListener?.x, baseX);
  const ly = finiteOr(rawListener?.y, baseY);
  const px = finiteOr(x, lx);
  const py = finiteOr(y, ly);
  const rawDist = Math.hypot(px - lx, py - ly);
  const distance = Number.isFinite(rawDist) ? rawDist : 1e6;
  return { distance, pan: panFor(px, lx) };
}

/* ------------------------------------------------------------------ */
/* Layer construction helpers                                          */
/* ------------------------------------------------------------------ */

interface CleanVariant {
  pitch: number;
  gain: number;
  jitter: number;
}

function cleanVariant(v: unknown): CleanVariant {
  const o = (v && typeof v === 'object' ? v : {}) as Partial<GunVariant>;
  return {
    pitch: clamp(finiteOr(o.pitch, 1), VARIANT_PITCH_MIN, VARIANT_PITCH_MAX),
    gain: clamp(finiteOr(o.gain, 1), VARIANT_GAIN_MIN, VARIANT_GAIN_MAX),
    jitter: clamp(finiteOr(o.jitter, 0), 0, 1),
  };
}

interface CleanSpatial {
  distance: number;
  pan: number;
}

function cleanSpatial(s: unknown): CleanSpatial {
  const o = (s && typeof s === 'object' ? s : {}) as Partial<GunSpatial>;
  const distance = clamp(finiteOr(o.distance, 0), 0, 1e6);
  return { distance, pan: clamp(finiteOr(o.pan, 0), -1, 1) };
}

/** Per-plan scaling context applied to every layer. */
interface LayerCtx {
  /** Effective pitch multiplier (variant pitch × weapon/level/slot/kind modifiers). */
  pitch: number;
  /** Effective gain (variant gain × distance gain × weapon/level/kind modifiers). */
  gain: number;
  /** Extra factor for bright layers (brightScale). */
  bright: number;
  /** Jitter amount 0..1. */
  jitter: number;
}

/** Deterministic timing offset for non-transient layers; 0 when jitter is 0. */
function jitterAt(key: number, jitter: number, amount: number): number {
  if (!(jitter > 0) || !(amount > 0)) return 0;
  const r = hash01(key * 7.313 + jitter * 53.17 + 1.93);
  return (r * 2 - 1) * amount * jitter;
}

function jitterWhen(
  baseWhen: number,
  key: number | undefined,
  amount: number | undefined,
  jitter: number,
): number {
  if (key === undefined || amount === undefined) return baseWhen;
  const shifted = baseWhen + jitterAt(key, jitter, amount);
  return shifted > 0 ? shifted : 0;
}

function scaleFilter(f: PlannedFilter, pitch: number): PlannedFilter {
  const out: PlannedFilter = { type: f.type, freq: f.freq * pitch };
  if (f.freqEnd !== undefined) out.freqEnd = f.freqEnd * pitch;
  if (f.sweep !== undefined) out.sweep = f.sweep;
  if (f.q !== undefined) out.q = f.q;
  return out;
}

interface ToneSpec {
  wave: OscillatorType;
  freq: number;
  freqEnd?: number;
  sweep?: number;
  detune?: number;
  gain: number;
  attack: number;
  hold: number;
  decay: number;
  when: number;
  linear?: boolean;
  filter?: PlannedFilter;
  /** Bright layers get an extra × brightScale. */
  bright?: boolean;
  /** Non-transient layers: deterministic timing jitter key + max shift (s). */
  jitterKey?: number;
  jitterAmount?: number;
  /** Extra per-layer pitch factor (level heaviness, slot, chain, etc.). */
  pitchMul?: number;
}

interface NoiseSpec {
  gain: number;
  attack: number;
  hold: number;
  decay: number;
  when: number;
  filter: PlannedFilter;
  linear?: boolean;
  rate?: number;
  bright?: boolean;
  jitterKey?: number;
  jitterAmount?: number;
  pitchMul?: number;
}

function makeTone(ctx: LayerCtx, s: ToneSpec): PlannedTone {
  const pitch = ctx.pitch * (s.pitchMul ?? 1);
  const layer: PlannedTone = {
    kind: 'tone',
    wave: s.wave,
    freq: s.freq * pitch,
    gain: s.gain * ctx.gain * (s.bright ? ctx.bright : 1),
    attack: s.attack,
    hold: s.hold,
    decay: s.decay,
    when: jitterWhen(s.when, s.jitterKey, s.jitterAmount, ctx.jitter),
  };
  if (s.freqEnd !== undefined) layer.freqEnd = s.freqEnd * pitch;
  if (s.sweep !== undefined) layer.sweep = s.sweep;
  if (s.detune !== undefined) layer.detune = s.detune;
  if (s.linear !== undefined) layer.linear = s.linear;
  if (s.filter) layer.filter = scaleFilter(s.filter, pitch);
  return layer;
}

function makeNoise(ctx: LayerCtx, s: NoiseSpec): PlannedNoise {
  const pitch = ctx.pitch * (s.pitchMul ?? 1);
  const layer: PlannedNoise = {
    kind: 'noise',
    gain: s.gain * ctx.gain * (s.bright ? ctx.bright : 1),
    attack: s.attack,
    hold: s.hold,
    decay: s.decay,
    when: jitterWhen(s.when, s.jitterKey, s.jitterAmount, ctx.jitter),
    filter: scaleFilter(s.filter, pitch),
  };
  if (s.linear !== undefined) layer.linear = s.linear;
  if (s.rate !== undefined) layer.rate = s.rate;
  return layer;
}

/** Round the longest layer end up to the next centisecond, bounded by `cap`. */
function finishPlan(
  id: string,
  layers: PlannedLayer[],
  pan: number,
  distance: number,
  cap: number,
): GunPlan {
  const end = planLayersEnd(layers);
  const rounded = Math.ceil((end - 1e-9) * 100) / 100;
  const duration = Math.max(0.01, Math.min(cap, rounded));
  return {
    id,
    layers,
    duration,
    pan: clamp(finiteOr(pan, 0), -1, 1),
    distance: clamp(finiteOr(distance, 0), 0, 1e6),
    airCutoff: airCutoff(distance),
  };
}

function sanitizeLevel(level: number): number {
  return typeof level === 'number' && Number.isFinite(level) ? clamp(Math.round(level), 1, 4) : 1;
}

function sanitizeSlot(slot: number): number {
  return typeof slot === 'number' && Number.isFinite(slot) ? clamp(Math.round(slot), 0, 4) : 0;
}

/** 0 at level 1 → 1 at level 4. */
function levelT(lv: number): number {
  return (lv - 1) / 3;
}

function baseCtx(v: CleanVariant, sp: CleanSpatial): LayerCtx {
  return {
    pitch: v.pitch,
    gain: v.gain * distanceGain(sp.distance),
    bright: brightScale(sp.distance),
    jitter: v.jitter,
  };
}

/* ------------------------------------------------------------------ */
/* Weapon plans                                                        */
/* ------------------------------------------------------------------ */

/**
 * Pistol tower (Lv1–4): dry crack + bite snap + mid body + one low sine
 * drop + delayed action/smoke noise + soft air tail. ~0.32–0.34 s.
 */
export function buildPistolPlan(level: number, variant: GunVariant, spatial: GunSpatial): GunPlan {
  const lv = sanitizeLevel(level);
  const t = levelT(lv);
  const v = cleanVariant(variant);
  const sp = cleanSpatial(spatial);
  const ctx = baseCtx(v, sp);

  // Level up = slightly heavier (lower body pitch, more body weight); Lv4 adds a touch more crack.
  const heavy = 1 - 0.06 * t;
  const bodyGain = 1 + 0.08 * t;
  const crackGain = 1 + 0.09 * t;
  const biteGain = 1 + 0.12 * t;

  const layers: PlannedLayer[] = [
    // (a) dry crack transient — highpass ~2400→1300 Hz, 1 ms attack.
    makeNoise(ctx, {
      gain: 0.29 * crackGain,
      attack: 0.001,
      hold: 0.003,
      decay: 0.055,
      when: 0,
      bright: true,
      filter: { type: 'highpass', freq: 2400, freqEnd: 1300, sweep: 0.05, q: 0.8 },
    }),
    // (b) bite snap — 4.2–5.2 kHz band, very short.
    makeNoise(ctx, {
      gain: 0.17 * biteGain,
      attack: 0.001,
      hold: 0.001,
      decay: 0.03,
      when: 0,
      bright: true,
      filter: { type: 'highpass', freq: 5200, freqEnd: 4200, sweep: 0.028, q: 0.9 },
    }),
    // (c) mid body — bandpass 1500→420 Hz sweep (carries the 500 Hz–2 kHz weight).
    makeNoise(ctx, {
      gain: 0.56 * bodyGain,
      attack: 0.001,
      hold: 0.02,
      decay: 0.13,
      when: 0,
      pitchMul: heavy,
      filter: { type: 'bandpass', freq: 1500, freqEnd: 420, sweep: 0.12, q: 0.8 },
    }),
    // (d) single low body sine drop — the only sub layer, restrained so the crack stays on top.
    makeTone(ctx, {
      wave: 'sine',
      freq: 92,
      freqEnd: 42,
      sweep: 0.17,
      gain: 0.155 * bodyGain,
      attack: 0.002,
      hold: 0.018,
      decay: 0.15 + 0.02 * t,
      when: 0,
      pitchMul: heavy,
    }),
    // (e) action / smoke noise ~38 ms after the shot (non-transient, jittered).
    makeNoise(ctx, {
      gain: 0.11,
      attack: 0.0015,
      hold: 0,
      decay: 0.04,
      when: 0.038,
      bright: true,
      jitterKey: 11,
      jitterAmount: 0.006,
      filter: { type: 'bandpass', freq: 2300, freqEnd: 1500, sweep: 0.04, q: 1.5 },
    }),
    // (f) soft air tail — lowpass 900→200 Hz, slow swell, carries the ~0.33 s total.
    makeNoise(ctx, {
      gain: 0.06,
      attack: 0.01,
      hold: 0.012,
      decay: 0.27,
      when: 0.022,
      jitterKey: 12,
      jitterAmount: 0.008,
      filter: { type: 'lowpass', freq: 900, freqEnd: 200, sweep: 0.27, q: 0.8 },
    }),
  ];
  return finishPlan('pistol', layers, sp.pan, sp.distance, GUN_DURATION_CAPS.pistol);
}

/**
 * Shelter defender: lighter/brighter than the pistol (≤0.20 s). The slot
 * (0..4) adds a subtle deterministic pitch (±3%) and pan (±0.12) spread.
 */
export function buildDefenderPlan(slot: number, variant: GunVariant, spatial: GunSpatial): GunPlan {
  const sl = sanitizeSlot(slot);
  const v = cleanVariant(variant);
  const sp = cleanSpatial(spatial);

  const slotPitch = 1 + (sl - 2) * 0.015; // 0.97 .. 1.03
  const slotPan = (sl - 2) * 0.06; // -0.12 .. +0.12
  const pan = clamp(sp.pan + slotPan, -1, 1);
  const ctx: LayerCtx = {
    pitch: v.pitch * slotPitch,
    gain: v.gain * distanceGain(sp.distance),
    bright: brightScale(sp.distance),
    jitter: v.jitter,
  };

  const layers: PlannedLayer[] = [
    // bright dry crack ~2600→1400 Hz.
    makeNoise(ctx, {
      gain: 0.24,
      attack: 0.001,
      hold: 0.002,
      decay: 0.045,
      when: 0,
      bright: true,
      filter: { type: 'highpass', freq: 2600, freqEnd: 1400, sweep: 0.04, q: 0.8 },
    }),
    // short mid body ~1500→550 Hz.
    makeNoise(ctx, {
      gain: 0.3,
      attack: 0.001,
      hold: 0.008,
      decay: 0.065,
      when: 0,
      filter: { type: 'bandpass', freq: 1500, freqEnd: 550, sweep: 0.06, q: 0.9 },
    }),
    // light low sine ~130→62 Hz (no heavy sub).
    makeTone(ctx, {
      wave: 'sine',
      freq: 130,
      freqEnd: 62,
      sweep: 0.07,
      gain: 0.07,
      attack: 0.0015,
      hold: 0.01,
      decay: 0.07,
      when: 0,
    }),
    // smoke tick ~30 ms later.
    makeNoise(ctx, {
      gain: 0.055,
      attack: 0.0015,
      hold: 0,
      decay: 0.03,
      when: 0.03,
      bright: true,
      jitterKey: 21,
      jitterAmount: 0.005,
      filter: { type: 'bandpass', freq: 2300, freqEnd: 1500, sweep: 0.03, q: 1.5 },
    }),
    // short soft air tail.
    makeNoise(ctx, {
      gain: 0.03,
      attack: 0.006,
      hold: 0.008,
      decay: 0.15,
      when: 0.015,
      jitterKey: 22,
      jitterAmount: 0.006,
      filter: { type: 'lowpass', freq: 1100, freqEnd: 300, sweep: 0.15, q: 0.8 },
    }),
  ];
  return finishPlan('defender', layers, pan, sp.distance, GUN_DURATION_CAPS.defender);
}

/**
 * MG tower (Lv1–4): tight & short (≤0.16 s), 4 layers, ~0.7–0.8× pistol
 * weight, one restrained sub, no smoke/tail so 20 shots/s never pumps the
 * limiter. Level slightly lowers pitch and adds weight.
 */
export function buildMgPlan(level: number, variant: GunVariant, spatial: GunSpatial): GunPlan {
  const lv = sanitizeLevel(level);
  const t = levelT(lv);
  const v = cleanVariant(variant);
  const sp = cleanSpatial(spatial);

  const heavy = 1 - 0.05 * t;
  const weight = 1 + 0.06 * t;
  const ctx: LayerCtx = {
    pitch: v.pitch * heavy,
    gain: v.gain * distanceGain(sp.distance),
    bright: brightScale(sp.distance),
    jitter: v.jitter,
  };

  const layers: PlannedLayer[] = [
    // sharp tick — highpass ~2200→1600 Hz, sub-millisecond attack.
    makeNoise(ctx, {
      gain: 0.22,
      attack: 0.0009,
      hold: 0.001,
      decay: 0.014,
      when: 0,
      bright: true,
      filter: { type: 'highpass', freq: 2200, freqEnd: 1600, sweep: 0.014, q: 0.8 },
    }),
    // punch noise — bandpass 800→280 Hz (mid/low weight).
    makeNoise(ctx, {
      gain: 0.38 * weight,
      attack: 0.001,
      hold: 0.01,
      decay: 0.08,
      when: 0,
      filter: { type: 'bandpass', freq: 800, freqEnd: 280, sweep: 0.075, q: 0.75 },
    }),
    // restrained low sine drop — one short sub per shot (kept low to avoid limiter pumping).
    makeTone(ctx, {
      wave: 'sine',
      freq: 96,
      freqEnd: 46,
      sweep: 0.09,
      gain: 0.125 * weight,
      attack: 0.0015,
      hold: 0.008,
      decay: 0.09 + 0.012 * t,
      when: 0,
    }),
    // tiny mechanical tick.
    makeNoise(ctx, {
      gain: 0.05,
      attack: 0.001,
      hold: 0,
      decay: 0.01,
      when: 0.004,
      bright: true,
      filter: { type: 'bandpass', freq: 2600, freqEnd: 2400, sweep: 0.01, q: 2.2 },
    }),
  ];
  return finishPlan('mg', layers, sp.pan, sp.distance, GUN_DURATION_CAPS.mg);
}

/**
 * Grenade launch ("푸웁/퉁"): chesty downward sweep 360→95 Hz over 0.22 s,
 * bandpass + lowpass gas noise, dry low pressure tail at +0.14 s and a tiny
 * action tick. Used for both `grenadeLaunched` and `shot` towerType grenade.
 */
export function buildGrenadeLaunchPlan(
  level: number,
  variant: GunVariant,
  spatial: GunSpatial,
): GunPlan {
  const lv = sanitizeLevel(level);
  const t = levelT(lv);
  const v = cleanVariant(variant);
  const sp = cleanSpatial(spatial);

  const lvlGain = 0.94 + 0.03 * lv; // 0.97 .. 1.06
  const heavy = 1 - 0.03 * t;
  const ctx: LayerCtx = {
    pitch: v.pitch * heavy,
    gain: v.gain * distanceGain(sp.distance) * lvlGain,
    bright: brightScale(sp.distance),
    jitter: v.jitter,
  };

  // Both pressure-tail layers share one jittered start so the tail stays coherent.
  const tailWhen = Math.max(0.1, 0.14 + jitterAt(31, v.jitter, 0.008));

  const layers: PlannedLayer[] = [
    // chesty main puff sine 360→95 Hz over 0.22 s.
    makeTone(ctx, {
      wave: 'sine',
      freq: 360,
      freqEnd: 95,
      sweep: 0.22,
      gain: 0.42,
      attack: 0.002,
      hold: 0.02,
      decay: 0.2,
      when: 0,
    }),
    // bandpass gas puff 680→210 Hz.
    makeNoise(ctx, {
      gain: 0.44,
      attack: 0.0015,
      hold: 0.03,
      decay: 0.2,
      when: 0,
      filter: { type: 'bandpass', freq: 680, freqEnd: 210, sweep: 0.22, q: 1.0 },
    }),
    // lowpass escaping gas 1000→160 Hz.
    makeNoise(ctx, {
      gain: 0.2,
      attack: 0.002,
      hold: 0.03,
      decay: 0.27,
      when: 0,
      filter: { type: 'lowpass', freq: 1000, freqEnd: 160, sweep: 0.28, q: 0.8 },
    }),
    // low pressure tail sine at +0.14 s (natural decay, no discrete echo).
    makeTone(ctx, {
      wave: 'sine',
      freq: 110,
      freqEnd: 42,
      sweep: 0.6,
      gain: 0.28,
      attack: 0.005,
      hold: 0.06,
      decay: 0.6,
      when: tailWhen,
    }),
    // low pressure tail noise 420→60 Hz at +0.14 s.
    makeNoise(ctx, {
      gain: 0.18,
      attack: 0.005,
      hold: 0.06,
      decay: 0.6,
      when: tailWhen,
      filter: { type: 'lowpass', freq: 420, freqEnd: 60, sweep: 0.6, q: 0.8 },
    }),
    // tiny mechanical action tick.
    makeNoise(ctx, {
      gain: 0.08,
      attack: 0.001,
      hold: 0,
      decay: 0.03,
      when: 0.025,
      bright: true,
      filter: { type: 'bandpass', freq: 1600, freqEnd: 900, sweep: 0.03, q: 1.5 },
    }),
  ];
  return finishPlan('grenade-launch', layers, sp.pan, sp.distance, GUN_DURATION_CAPS.grenadeLaunch);
}

/**
 * Explosion. 'grenade' → id 'explosion' (~0.96–1.06 s, 8 layers);
 * 'chain' → id 'explosion-chain' (~0.47–0.52 s, 7 layers) with pitch ×~1.15–1.18,
 * gains ×0.8, shorter sub and 2 debris ticks.
 */
export function buildExplosionPlan(
  kind: 'grenade' | 'chain',
  level: number,
  variant: GunVariant,
  spatial: GunSpatial,
): GunPlan {
  const lv = sanitizeLevel(level);
  const t = levelT(lv);
  const v = cleanVariant(variant);
  const sp = cleanSpatial(spatial);
  const dist = distanceGain(sp.distance);
  const bright = brightScale(sp.distance);

  if (kind === 'chain') {
    const chainPitch = 1.15 + 0.03 * t; // ×1.15..1.18 on top of variant.pitch
    const lvlGain = CHAIN_GAIN * (1 + 0.05 * t);
    const ctx: LayerCtx = {
      pitch: v.pitch * chainPitch,
      gain: v.gain * dist * lvlGain,
      bright,
      jitter: v.jitter,
    };
    const layers: PlannedLayer[] = [
      // short sub drop.
      makeTone(ctx, {
        wave: 'sine',
        freq: 85,
        freqEnd: 35,
        sweep: 0.22,
        gain: 0.3,
        attack: 0.0015,
        hold: 0.03,
        decay: 0.27 + 0.04 * t,
        when: 0,
      }),
      // low roar.
      makeNoise(ctx, {
        gain: 0.28,
        attack: 0.002,
        hold: 0.04,
        decay: 0.42 + 0.05 * t,
        when: 0,
        filter: { type: 'lowpass', freq: 240, freqEnd: 50, sweep: 0.4, q: 0.8 },
      }),
      // mid crack.
      makeNoise(ctx, {
        gain: 0.42,
        attack: 0.0015,
        hold: 0.015,
        decay: 0.16,
        when: 0.004,
        filter: { type: 'bandpass', freq: 1400, freqEnd: 280, sweep: 0.16, q: 0.8 },
      }),
      // high crack (bright).
      makeNoise(ctx, {
        gain: 0.22,
        attack: 0.001,
        hold: 0.002,
        decay: 0.05,
        when: 0.005,
        bright: true,
        filter: { type: 'highpass', freq: 2000, freqEnd: 1100, sweep: 0.05, q: 0.7 },
      }),
      // smoke / air tail (jittered).
      makeNoise(ctx, {
        gain: 0.15,
        attack: 0.012,
        hold: 0.03,
        decay: 0.36,
        when: 0.04,
        jitterKey: 41,
        jitterAmount: 0.01,
        filter: { type: 'lowpass', freq: 700, freqEnd: 110, sweep: 0.36, q: 0.8 },
      }),
      // two debris ticks (bright, jittered).
      makeNoise(ctx, {
        gain: 0.05,
        attack: 0.001,
        hold: 0,
        decay: 0.024,
        when: 0.14,
        bright: true,
        jitterKey: 42,
        jitterAmount: 0.015,
        filter: { type: 'bandpass', freq: 1800, freqEnd: 1400, sweep: 0.024, q: 1.7 },
      }),
      makeNoise(ctx, {
        gain: 0.045,
        attack: 0.001,
        hold: 0,
        decay: 0.02,
        when: 0.23,
        bright: true,
        jitterKey: 43,
        jitterAmount: 0.015,
        filter: { type: 'bandpass', freq: 2800, freqEnd: 2200, sweep: 0.02, q: 1.9 },
      }),
    ];
    return finishPlan('explosion-chain', layers, sp.pan, sp.distance, GUN_DURATION_CAPS.explosionChain);
  }

  const lvlGain = 1 + 0.05 * t;
  const ctx: LayerCtx = {
    pitch: v.pitch,
    gain: v.gain * dist * lvlGain,
    bright,
    jitter: v.jitter,
  };
  const layers: PlannedLayer[] = [
    // sub-bass drop 85→35 Hz.
    makeTone(ctx, {
      wave: 'sine',
      freq: 85,
      freqEnd: 35,
      sweep: 0.5,
      gain: 0.28,
      attack: 0.002,
      hold: 0.04,
      decay: 0.55 + 0.08 * t,
      when: 0,
    }),
    // low roar noise 240→50 Hz.
    makeNoise(ctx, {
      gain: 0.3,
      attack: 0.002,
      hold: 0.05,
      decay: 0.9 + 0.1 * t,
      when: 0,
      filter: { type: 'lowpass', freq: 240, freqEnd: 50, sweep: 0.8, q: 0.8 },
    }),
    // mid crack ~4 ms in.
    makeNoise(ctx, {
      gain: 0.46,
      attack: 0.0015,
      hold: 0.02,
      decay: 0.28,
      when: 0.004,
      filter: { type: 'bandpass', freq: 1400, freqEnd: 280, sweep: 0.28, q: 0.8 },
    }),
    // high crack ~6 ms in (bright).
    makeNoise(ctx, {
      gain: 0.18,
      attack: 0.001,
      hold: 0.004,
      decay: 0.08,
      when: 0.006,
      bright: true,
      filter: { type: 'highpass', freq: 2000, freqEnd: 1100, sweep: 0.08, q: 0.7 },
    }),
    // smoke / air tail (slow swell, jittered).
    makeNoise(ctx, {
      gain: 0.15,
      attack: 0.015,
      hold: 0.05,
      decay: 0.68 + 0.1 * t,
      when: 0.06,
      jitterKey: 44,
      jitterAmount: 0.012,
      filter: { type: 'lowpass', freq: 700, freqEnd: 110, sweep: 0.68, q: 0.8 },
    }),
    // three debris ticks (bright, jittered).
    makeNoise(ctx, {
      gain: 0.06,
      attack: 0.001,
      hold: 0,
      decay: 0.03,
      when: 0.19,
      bright: true,
      jitterKey: 45,
      jitterAmount: 0.015,
      filter: { type: 'bandpass', freq: 1500, freqEnd: 1100, sweep: 0.03, q: 1.6 },
    }),
    makeNoise(ctx, {
      gain: 0.052,
      attack: 0.001,
      hold: 0,
      decay: 0.026,
      when: 0.27,
      bright: true,
      jitterKey: 46,
      jitterAmount: 0.015,
      filter: { type: 'bandpass', freq: 2500, freqEnd: 2000, sweep: 0.026, q: 1.8 },
    }),
    makeNoise(ctx, {
      gain: 0.045,
      attack: 0.001,
      hold: 0,
      decay: 0.022,
      when: 0.36,
      bright: true,
      jitterKey: 47,
      jitterAmount: 0.015,
      filter: { type: 'bandpass', freq: 3200, freqEnd: 2500, sweep: 0.022, q: 2.0 },
    }),
  ];
  return finishPlan('explosion', layers, sp.pan, sp.distance, GUN_DURATION_CAPS.explosion);
}

/**
 * Tower build/upgrade mechanics: two distinct clacks (pump/bolt style) with
 * short inharmonic metallic rings and low body thumps; 'upgrade' adds a rising
 * confirm blip. No broadband noise slides. Total ≤0.42 s.
 */
export function buildMechanicPlan(
  kind: 'build' | 'upgrade',
  variant: GunVariant,
  spatial: GunSpatial,
): GunPlan {
  const upgrade = kind === 'upgrade';
  const v = cleanVariant(variant);
  const sp = cleanSpatial(spatial);
  const ctx = baseCtx(v, sp);

  // Clack 1 is the first transient and stays exactly at 0.015 s; clack 2 (heavier
  // lock) gets deterministic jitter within 0.160..0.184 s.
  const clack1When = 0.015;
  const clack2When = 0.172 + jitterAt(51, v.jitter, 0.012);

  const layers: PlannedLayer[] = [
    // --- clack 1: rack / unlock ---
    makeNoise(ctx, {
      gain: 0.18,
      attack: 0.0008,
      hold: 0.002,
      decay: 0.02,
      when: clack1When,
      bright: true,
      filter: { type: 'bandpass', freq: 3000, freqEnd: 2400, sweep: 0.02, q: 3 },
    }),
    makeTone(ctx, {
      wave: 'triangle',
      freq: 150,
      freqEnd: 95,
      sweep: 0.07,
      gain: 0.26,
      attack: 0.002,
      hold: 0.008,
      decay: 0.07,
      when: clack1When,
    }),
    makeTone(ctx, {
      wave: 'triangle',
      freq: 2700,
      freqEnd: 2600,
      sweep: 0.02,
      gain: 0.07,
      attack: 0.001,
      hold: 0.002,
      decay: 0.02,
      when: clack1When,
      bright: true,
    }),
    // --- clack 2: heavier lock ---
    makeNoise(ctx, {
      gain: 0.2,
      attack: 0.0008,
      hold: 0.002,
      decay: 0.026,
      when: clack2When,
      bright: true,
      filter: { type: 'bandpass', freq: 2800, freqEnd: 2100, sweep: 0.026, q: 3 },
    }),
    makeTone(ctx, {
      wave: 'sine',
      freq: 130,
      freqEnd: 70,
      sweep: 0.1,
      gain: 0.3,
      attack: 0.002,
      hold: 0.01,
      decay: 0.1,
      when: clack2When,
    }),
    makeTone(ctx, {
      wave: 'triangle',
      freq: 2400,
      freqEnd: 2300,
      sweep: 0.03,
      gain: 0.06,
      attack: 0.001,
      hold: 0.002,
      decay: 0.03,
      when: clack2When,
      bright: true,
    }),
  ];

  if (upgrade) {
    // rising confirm blip (440→660 Hz).
    layers.push(
      makeTone(ctx, {
        wave: 'triangle',
        freq: 440,
        freqEnd: 660,
        sweep: 0.14,
        gain: 0.09,
        attack: 0.004,
        hold: 0.03,
        decay: 0.14,
        when: 0.24,
      }),
    );
  }

  return finishPlan(
    upgrade ? 'mechanic-upgrade' : 'mechanic-build',
    layers,
    sp.pan,
    sp.distance,
    GUN_DURATION_CAPS.mechanic,
  );
}
