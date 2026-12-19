/**
 * 잔열: AFTERHEAT — FX system (World/Thermal render team).
 *
 * Owns: particles, limb gibs, tracers, muzzle flashes, expanding rings / flash
 * cores, death heat afterimages, persistent decal layer (blood, scorch,
 * crawling drag marks), residual-heat embers and camera shake.
 *
 * Visual law (CONCEPT-REDESIGN §1·§3 — thermal pod feed, replaces old blue-gray law):
 *  - Neutral warm grayscale (warm whites, dark near-black smoke/ash). No blue/teal/
 *    green/purple tint; every color comes from palette.ts tokens.
 *  - Saturation is reserved for the crimson/rose-red family ONLY: vivid blood
 *    decals/sprays/gib bleeds, crimson sparks/embers/rings, target-lock pulses
 *    and threat accents. Explosions are a white flash core + dark smoke + crimson
 *    sparks & debris; tracers/muzzles stay warm-white with crimson fringes.
 *
 * Simulation / event detail
 * --------------------------
 *  - All event coordinates are continuous tile coords; FX stores world-space
 *    tile coords (+ z heights in tile units) and projects at draw time.
 *  - Decal stamps are stored in world tile coords in a bounded circular buffer
 *    so the offscreen decal layer can be rebuilt after resize/reprojection.
 *  - Pools are fixed-size and preallocated; when full the oldest slot is
 *    recycled (or the spawn is skipped for optional decoration). No unbounded
 *    growth, no per-frame allocations in the hot draw loops.
 *  - Non-DOM safe: every canvas touch is guarded so the system can be driven
 *    headlessly in unit tests.
 */

import { BASE_CENTER, ENEMIES } from '../game/config';
import type {
  EnemyType,
  GameEvent,
  GameState,
  HeatZone,
  LimbId,
  LimbSet,
  Projectile,
  RenderEffects,
  Vec2,
} from '../game/types';
import { THERMAL, clamp, clamp01, hash01, lerp, makeRng } from './palette';
import type { Projection } from './projection';
import { traceGroundCircle } from './projection';

/* ------------------------------------------------------------------ */
/* Caps & constants                                                    */
/* ------------------------------------------------------------------ */

const MAX_PARTICLES = 480;
const MAX_GIBS = 72;
const MAX_TRACERS = 48;
const MAX_RINGS = 24;
const MAX_AFTERIMAGES = 36;
const MAX_DECALS = 160;
const MAX_MUZZLES = 40;
const MAX_HOTSPOTS = 12;
const MAX_PENDING_STAMPS = 256;
const MAX_CRAWL_TRACK = 256;
const MAX_FRAME_DT = 0.05;
/** Minimum seconds between decal-layer rebuilds when the stamp buffer wraps. */
const DECAL_REBUILD_COOLDOWN = 0.2;
const TAU = Math.PI * 2;

/** Pool caps (exported for tests). */
export const FX_CAPS = {
  particles: MAX_PARTICLES,
  gibs: MAX_GIBS,
  tracers: MAX_TRACERS,
  rings: MAX_RINGS,
  afterimages: MAX_AFTERIMAGES,
  decals: MAX_DECALS,
  muzzles: MAX_MUZZLES,
  hotspots: MAX_HOTSPOTS,
} as const;

/* crimson target-lock pulse (pulseTarget) tuning — shares the pooled ring buffer */
export const TARGET_PULSE_TIME = 0.3;
export const TARGET_PULSE_MIN_RADIUS = 0.35;
export const TARGET_PULSE_MAX_RADIUS = 3.0;

/** Clamp a target-lock pulse radius (tiles); undefined/NaN falls back to 0.95. */
export function clampTargetPulseRadius(radiusTiles?: number): number {
  if (radiusTiles === undefined || !Number.isFinite(radiusTiles)) return 0.95;
  return clamp(radiusTiles, TARGET_PULSE_MIN_RADIUS, TARGET_PULSE_MAX_RADIUS);
}

/* particle kinds */
const P_BLOOD = 0;
const P_SMOKE = 1;
const P_SPARK = 2;
const P_DEBRIS = 3;
const P_EMBER = 4;
const P_DUST = 5;

/* decal kinds */
const DECAL_BLOOD = 0;
const DECAL_SCORCH = 1;
const DECAL_SKITTER = 2;

/* precomputed styles — new concept palette (warm neutral grayscale + crimson family).
 * Every color comes from palette.ts tokens (no hardcoded hex here; enforced by test). */
const C_PURE = THERMAL.hot; // pure white flash core / bone-core highlight
const C_WHITE = THERMAL.white; // warm white: hot flesh, tracers, flame core
const C_HOT = THERMAL.hotSoft; // soft warm white
const C_SOFT = THERMAL.coolWhite; // light warm gray
const C_COOL_WHITE = THERMAL.coolWhite; // cooling flesh / soft rings
const C_COOL = THERMAL.coolGray; // warm mid gray
const C_MID = THERMAL.midGray; // neutral smoke / ash
const C_DIM = THERMAL.dimGray; // dark neutral smoke
const C_FAINT = THERMAL.faintGray; // near-black warm smoke
const C_STEEL_LIGHT = THERMAL.steelLight;
const C_ASH = THERMAL.steel; // charred lobes (warm dark)
const C_INK = THERMAL.ink; // dark understroke / scorch core

/* crimson / rose-red family — the ONLY saturation allowed (concept signature accent) */
const C_CRIMSON = THERMAL.crimson;
const C_CRIMSON_BRIGHT = THERMAL.crimsonBright;
const C_CRIMSON_DIM = THERMAL.crimsonDim;
const C_CRIMSON_DEEP = THERMAL.crimsonDeep;
const C_BLOOD_INK = THERMAL.bloodInk;

const BLOOD_COLORS = [THERMAL.blood, THERMAL.bloodLight, THERMAL.bloodMid, THERMAL.bloodDark] as const;
/* smoke/dust: neutral warm dark grays (0 mid gray, 1 dim, 2 near-black faint, 3 steel) */
const SMOKE_COLORS = [THERMAL.midGray, THERMAL.dimGray, THERMAL.faintGray, THERMAL.steelLight] as const;
/* debris: neutral grays (tone >= 4 = crimson-hot fragment in explosions) */
const DEBRIS_COLORS = [THERMAL.coolGray, THERMAL.steelLight, THERMAL.midGray, THERMAL.dimGray] as const;

/* tone → color mappings (particles / rings) */
function sparkColor(tone: number): string {
  return tone === 3 ? C_CRIMSON_BRIGHT : tone === 2 ? C_CRIMSON : tone === 1 ? C_HOT : C_WHITE;
}
function emberColor(tone: number): string {
  return tone === 2 ? C_CRIMSON_BRIGHT : tone === 1 ? C_CRIMSON : C_WHITE;
}
function ringColor(tone: number): string {
  // 0 warm white, 1 warm soft gray, 2 crimson, 3 bright crimson (target lock)
  return tone === 3 ? C_CRIMSON_BRIGHT : tone === 2 ? C_CRIMSON : tone === 1 ? C_SOFT : C_WHITE;
}
function debrisColor(tone: number): string {
  return tone >= 4 ? C_CRIMSON : DEBRIS_COLORS[tone & 3];
}
function glowParticleColor(tone: number, ember: boolean): string {
  const crimson = ember ? tone >= 1 : tone >= 2;
  return crimson ? C_CRIMSON : C_HOT;
}

/* ------------------------------------------------------------------ */
/* Pure helpers (exported for tests)                                   */
/* ------------------------------------------------------------------ */

/** Parabolic height factor 0 → 1 → 0 for grenade flight progress t (clamped 0..1). */
export function grenadeArcHeight(t: number): number {
  const k = clamp01(Number.isFinite(t) ? t : 0);
  return 4 * k * (1 - k);
}

/** Maximum camera shake amplitude (CSS px) that is ever applied. */
export const MAX_SHAKE_PX = 16;
/** Exponential decay rate (per second) of camera shake. */
export const SHAKE_DECAY_RATE = 6.5;
const SHAKE_EPSILON = 0.05;

/** Effective shake amplitude in px: clamps negatives and caps at MAX_SHAKE_PX. */
export function shakeEnvelope(intensity: number): number {
  if (!Number.isFinite(intensity) || intensity <= 0) return 0;
  const capped = Math.min(intensity, MAX_SHAKE_PX);
  return capped < SHAKE_EPSILON ? 0 : capped;
}

/** Advance shake decay by dt seconds; tiny residuals snap to 0. */
export function decayShake(intensity: number, dt: number): number {
  if (!Number.isFinite(intensity) || intensity <= 0) return 0;
  const d = Number.isFinite(dt) && dt > 0 ? dt : 0;
  const v = intensity * Math.exp(-SHAKE_DECAY_RATE * d);
  return v < SHAKE_EPSILON ? 0 : v;
}

const KILL_SPRAY_BASE: Record<EnemyType, number> = {
  walker: 14,
  runner: 11,
  brute: 22,
  screamer: 14,
  colossus: 34,
};
const LIMB_SPRAY_BASE: Record<EnemyType, number> = {
  walker: 10,
  runner: 8,
  brute: 15,
  screamer: 10,
  colossus: 16,
};

/** Blood droplet count for a kill or limb sever (reducedMotion spawns ~45%). */
export function bloodSprayCountFor(
  type: EnemyType,
  cause: 'kill' | 'limb' = 'kill',
  reducedMotion = false,
): number {
  const table = cause === 'limb' ? LIMB_SPRAY_BASE : KILL_SPRAY_BASE;
  const base = table[type] ?? 14;
  return reducedMotion ? Math.max(2, Math.ceil(base * 0.45)) : base;
}

/** Convulsion window (seconds) at the start of every death pose (FB-14). */
export const DEATH_CONVULSE_TIME = 0.26;

const DEATH_DURATION: Record<EnemyType, number> = {
  walker: 2.0,
  runner: 1.85,
  brute: 2.4,
  screamer: 2.05,
  colossus: 3.4,
};
/** Explosive (grenade / chain) kills are torn apart and fade a little faster. */
const DEATH_TORN_DURATION: Record<EnemyType, number> = {
  walker: 1.65,
  runner: 1.55,
  brute: 1.95,
  screamer: 1.7,
  colossus: 3.05,
};

/** How long the death heat afterimage lingers (seconds). Boss is bigger/longer. */
export function afterimageDurationFor(type: EnemyType): number {
  return DEATH_DURATION[type] ?? DEATH_DURATION.walker;
}

/** Death-pose lifetime in seconds; torn (explosive) kills scatter and fade sooner. */
export function deathPoseDurationFor(type: EnemyType, kind: string = 'pistol'): number {
  const torn = kind === 'grenade' || kind === 'chain';
  const table = torn ? DEATH_TORN_DURATION : DEATH_DURATION;
  return table[type] ?? (torn ? DEATH_TORN_DURATION.walker : DEATH_DURATION.walker);
}

/**
 * Procedural folded death pose (FB-14, SPEC §8.2 "관절이 비정상 각도로 접힌 채 경련").
 * All angles are radians; limb angles are screen-space (0 = +x, +y = down), torsoAngle
 * and headAngle are fold magnitudes combined with `lean` (±1 fall direction).
 */
export interface DeathPose {
  /** Normalized lifetime progress 0..1. */
  progress: number;
  /** True while age < DEATH_CONVULSE_TIME (regardless of reducedMotion). */
  convulsing: boolean;
  /** Convulsion amplitude 0..1 (always 0 when reducedMotion, during settle, or after window). */
  jitter: number;
  /** Signed twitch offsets in tile units applied to the whole heap. */
  jitterX: number;
  jitterY: number;
  /** Signed extra torso rotation during convulsion (radians). */
  jitterRot: number;
  /** 0..1 slow further slump during the settle phase (0 when reducedMotion). */
  collapse: number;
  /** Folded torso tilt from upright, radians (≈ 1.0–1.8, far from upright 0). */
  torsoAngle: number;
  /** Abnormal neck/head bend relative to the torso, radians (≈ 1.05–2.9). */
  headAngle: number;
  /** +1 = heap falls to screen-right, -1 = falls to screen-left. */
  lean: number;
  hasLeftArm: boolean;
  hasRightArm: boolean;
  hasLeftLeg: boolean;
  hasRightLeg: boolean;
  leftArmUpper: number;
  leftArmLower: number;
  rightArmUpper: number;
  rightArmLower: number;
  leftLegUpper: number;
  leftLegLower: number;
  rightLegUpper: number;
  rightLegLower: number;
  /** Torn/scattered variant (grenade / chain kills). */
  torn: boolean;
  /** Overall opacity 0..1 (includes appear/fade envelope). */
  alpha: number;
  /** Uniform size scale (reducedMotion shrinks progressively). */
  scale: number;
  /** 0..1 core heat for white-hot → cooled color shift. */
  heat: number;
  /** Dimensions in tile units (multiply by proj.tilePx when drawing). */
  torsoLength: number;
  torsoWidth: number;
  headRadius: number;
  armUpperLen: number;
  armLowerLen: number;
  legUpperLen: number;
  legLowerLen: number;
}

export function createDeathPose(): DeathPose {
  return {
    progress: 0,
    convulsing: true,
    jitter: 0,
    jitterX: 0,
    jitterY: 0,
    jitterRot: 0,
    collapse: 0,
    torsoAngle: 1.2,
    headAngle: 1.3,
    lean: 1,
    hasLeftArm: true,
    hasRightArm: true,
    hasLeftLeg: true,
    hasRightLeg: true,
    leftArmUpper: 0,
    leftArmLower: 0,
    rightArmUpper: 0,
    rightArmLower: 0,
    leftLegUpper: 0,
    leftLegLower: 0,
    rightLegUpper: 0,
    rightLegLower: 0,
    torn: false,
    alpha: 0,
    scale: 1,
    heat: 1,
    torsoLength: 0.3,
    torsoWidth: 0.24,
    headRadius: 0.06,
    armUpperLen: 0.15,
    armLowerLen: 0.14,
    legUpperLen: 0.17,
    legLowerLen: 0.16,
  };
}

function limbBits(limbs: LimbSet | number | null | undefined): number {
  if (typeof limbs === 'number') return Number.isFinite(limbs) ? limbs & 15 : 15;
  return limbsMask(limbs ?? null);
}

/**
 * Compute a deterministic death pose for an enemy at `age` seconds (pure).
 * Pass `out` to write into a preallocated DeathPose (draw loops do this).
 *  - age < DEATH_CONVULSE_TIME: high-frequency jerky convulsion in joint angles,
 *    head, torso twist and whole-heap offset (amplitude decays to 0 at the end).
 *  - age ≥ DEATH_CONVULSE_TIME: pose holds folded and slowly slumps while fading.
 *  - reducedMotion: no jitter / slump / rising; static folded pose fading+shrinking.
 */
export function computeDeathPose(
  type: EnemyType,
  limbs: LimbSet | number | null | undefined,
  kind: string,
  seed: number,
  age: number,
  reducedMotion: boolean,
  out?: DeathPose,
  durationOverride?: number,
): DeathPose {
  const p = out ?? createDeathPose();
  const torn = kind === 'grenade' || kind === 'chain';
  const duration = Math.max(DEATH_CONVULSE_TIME + 0.05, durationOverride ?? deathPoseDurationFor(type, kind));
  const safeAge = Number.isFinite(age) ? Math.max(0, age) : 0;
  const prog = clamp01(safeAge / duration);
  const bits = limbBits(limbs);
  const def = enemyDefFor(type);
  const radius = clamp(def.radius, 0.18, 0.8);
  const H0 = radius * 2.2 + 0.2; // standing-equivalent height in tiles

  const seedNum = Number.isFinite(seed) ? seed : 0;
  const seedF = ((seedNum % 1) + 1) % 1;
  const seedI = (Math.floor(Math.abs(seedNum) * 7919) ^ Math.floor(seedF * 100000)) | 0;

  const lean = hash01(seedI, 1, 17) < 0.5 ? -1 : 1;
  const convulsing = safeAge < DEATH_CONVULSE_TIME;

  /* --- convulsion phase: deterministic ~42 Hz jerks + high-frequency shiver --- */
  let jitter = 0;
  let jitterX = 0;
  let jitterY = 0;
  let jitterRot = 0;
  let kickA = 0;
  let kickB = 0;
  let kickC = 0;
  if (convulsing && !reducedMotion) {
    const tc = clamp01(safeAge / DEATH_CONVULSE_TIME);
    const env = Math.pow(1 - tc, 0.8);
    const typeGain = type === 'colossus' ? 1.3 : type === 'brute' ? 1.15 : type === 'runner' ? 1.08 : 1;
    const e = env * typeGain;
    const step = Math.floor(safeAge * 42 + seedF * 17);
    const q1 = hash01(step, seedI, 101) * 2 - 1;
    const q2 = hash01(step, seedI, 131) * 2 - 1;
    const q3 = hash01(step, seedI, 167) * 2 - 1;
    const q4 = hash01(step, seedI, 193) * 2 - 1;
    const q5 = hash01(step, seedI, 227) * 2 - 1;
    const q6 = hash01(step, seedI, 263) * 2 - 1;
    const micro = Math.sin(safeAge * 96 + seedF * 41);
    jitter = clamp01(e * (0.55 + 0.45 * Math.abs(Math.sin(safeAge * 85 + seedF * 31))));
    jitterX = (q1 * 0.72 + micro * 0.28) * e * 0.034;
    jitterY = (q2 * 0.72 + Math.cos(safeAge * 108 + seedF * 23) * 0.28) * e * 0.022;
    jitterRot = (q3 * 0.75 + micro * 0.25) * e * 0.17;
    // clamped kicks keep folded joints in the unnatural range (> 100°) at all times
    kickA = clamp((q4 * 0.85 + micro * 0.3) * e, -1.25, 1.25);
    kickB = clamp((q5 * 0.85 + Math.sin(safeAge * 88 + 1.7) * 0.3) * e, -1.25, 1.25);
    kickC = clamp((q6 * 0.85 + Math.cos(safeAge * 92 + 0.4) * 0.3) * e, -1.25, 1.25);
  }

  /* --- settle / slump progress (slump disabled for reducedMotion) --- */
  const settleTime = safeAge <= DEATH_CONVULSE_TIME
    ? 0
    : clamp01((safeAge - DEATH_CONVULSE_TIME) / Math.max(0.05, duration - DEATH_CONVULSE_TIME));
  const settleRaw = reducedMotion ? 0 : settleTime;
  const sl = settleRaw * settleRaw * (3 - 2 * settleRaw);

  /* --- folded torso / snapped head --- */
  const typeTorso = type === 'brute' ? 0.06 : type === 'runner' ? -0.04 : type === 'screamer' ? -0.06 : 0;
  const torsoBase = 1.2 + 0.16 * hash01(seedI, 8, 17) + typeTorso + (torn ? 0.1 : 0);
  const headBase = 1.05 + 0.45 * hash01(seedI, 9, 17) + (type === 'screamer' ? 0.4 : 0) + (torn ? 0.14 : 0) + (type === 'colossus' ? 0.1 : 0);
  const torsoAngle = clamp(torsoBase + jitterRot + 0.16 * sl, 1.02, 1.78);
  const headAngle = clamp(headBase + jitterRot * 2.1 + kickC * 1.1 + 0.2 * sl, 1.0, 2.9);

  /* --- folded limb angles: fold magnitudes stay > 100° even while convulsing --- */
  let foldAL = 2.15 + 0.4 * hash01(seedI, 10, 17) + (torn ? 0.18 : 0) - 0.1 * sl;
  let foldAR = 2.2 + 0.4 * hash01(seedI, 11, 17) + (torn ? 0.15 : 0) - 0.1 * sl;
  let foldLL = 2.2 + 0.45 * hash01(seedI, 12, 17) + (torn ? 0.22 : 0) - 0.1 * sl;
  let foldLR = 2.25 + 0.45 * hash01(seedI, 13, 17) + (torn ? 0.18 : 0) - 0.1 * sl;
  // differential jitter is kept small so folds can never straighten into a normal joint
  foldAL += kickB * 0.14;
  foldAR += kickC * 0.14;
  foldLL += kickA * 0.14;
  foldLR += kickB * 0.14;

  let laU = Math.PI + 0.2 + 0.45 * hash01(seedI, 14, 17) + (torn ? -0.35 : 0) + 0.16 * sl;
  let raU = -(0.2 + 0.5 * hash01(seedI, 15, 17)) + (torn ? 0.32 : 0) - 0.12 * sl;
  let llU = Math.PI + 0.12 + 0.4 * hash01(seedI, 16, 17) + (torn ? -0.28 : 0) - 0.12 * sl;
  let rlU = -(0.35 + 0.4 * hash01(seedI, 17, 17)) + (torn ? -0.22 : 0) + 0.14 * sl;
  // common-mode kicks swing the whole folded limb without straightening it
  laU += kickA * 0.62;
  raU -= kickB * 0.58;
  llU += kickC * 0.5;
  rlU -= kickA * 0.46;

  let laL = laU + foldAL;
  let raL = raU - foldAR;
  let llL = llU + foldLL;
  let rlL = rlU - foldLR;

  // mirror the whole heap when falling to screen-left (fold magnitudes preserved)
  if (lean < 0) {
    laU = Math.PI - laU;
    raU = Math.PI - raU;
    llU = Math.PI - llU;
    rlU = Math.PI - rlU;
    laL = Math.PI - laL;
    raL = Math.PI - raL;
    llL = Math.PI - llL;
    rlL = Math.PI - rlL;
  }

  /* --- fade / heat / scale --- */
  const appear = clamp01(0.55 + prog * 14);
  const baseAlpha = type === 'colossus' ? 0.78 : type === 'brute' ? 0.66 : 0.62;
  const alpha = clamp01(baseAlpha * appear * Math.pow(1 - prog, 1.25));
  // reducedMotion: no convulsion/slump motion, only a static folded pose that fades + shrinks
  const scale = reducedMotion ? 1 - 0.38 * settleTime : 1 - 0.1 * prog - 0.02 * sl;
  const heat = clamp01(1 - prog * 1.25);

  /* --- proportions from enemy type --- */
  const lenScale = type === 'runner' ? 1.12 : type === 'brute' ? 0.95 : type === 'screamer' ? 0.98 : 1;
  const torsoLength = H0 * 0.42 * lenScale;
  const torsoWidth = H0 * (type === 'brute' ? 0.4 : type === 'runner' ? 0.28 : type === 'colossus' ? 0.4 : 0.33);
  const headRadius = H0 * (type === 'colossus' ? 0.095 : type === 'brute' ? 0.085 : 0.08);
  const armUpperLen = H0 * 0.2 * (type === 'runner' ? 1.15 : type === 'brute' ? 1.05 : 1);
  const armLowerLen = H0 * 0.19 * (type === 'runner' ? 1.15 : 1);
  const legUpperLen = H0 * 0.23 * lenScale;
  const legLowerLen = H0 * 0.21 * lenScale;

  p.progress = prog;
  p.convulsing = convulsing;
  p.jitter = jitter;
  p.jitterX = jitterX;
  p.jitterY = jitterY;
  p.jitterRot = jitterRot;
  p.collapse = reducedMotion ? 0 : settleRaw;
  p.torsoAngle = torsoAngle;
  p.headAngle = headAngle;
  p.lean = lean;
  p.hasLeftArm = (bits & 1) !== 0;
  p.hasRightArm = (bits & 2) !== 0;
  p.hasLeftLeg = (bits & 4) !== 0;
  p.hasRightLeg = (bits & 8) !== 0;
  p.leftArmUpper = laU;
  p.leftArmLower = laL;
  p.rightArmUpper = raU;
  p.rightArmLower = raL;
  p.leftLegUpper = llU;
  p.leftLegLower = llL;
  p.rightLegUpper = rlU;
  p.rightLegLower = rlL;
  p.torn = torn;
  p.alpha = alpha;
  p.scale = scale;
  p.heat = heat;
  p.torsoLength = torsoLength;
  p.torsoWidth = torsoWidth;
  p.headRadius = headRadius;
  p.armUpperLen = armUpperLen;
  p.armLowerLen = armLowerLen;
  p.legUpperLen = legUpperLen;
  p.legLowerLen = legLowerLen;
  return p;
}

/** Blood splatter decal radius in tiles for a kill. */
export function bloodDecalRadiusFor(type: EnemyType): number {
  switch (type) {
    case 'colossus':
      return 0.95;
    case 'brute':
      return 0.52;
    case 'screamer':
      return 0.38;
    case 'runner':
      return 0.3;
    default:
      return 0.36;
  }
}

/** Circular-buffer slot allocation for decals (caps at MAX_DECALS, reports wrap). */
export function nextDecalSlot(
  writeIndex: number,
  count: number,
): { index: number; wrapped: boolean; count: number; nextWrite: number } {
  const index = ((writeIndex % MAX_DECALS) + MAX_DECALS) % MAX_DECALS;
  const safeCount = count > 0 ? Math.min(MAX_DECALS, Math.floor(count)) : 0;
  const wrapped = safeCount >= MAX_DECALS;
  return {
    index,
    wrapped,
    count: wrapped ? MAX_DECALS : safeCount + 1,
    nextWrite: (index + 1) % MAX_DECALS,
  };
}

/* crawling blood trail tuning */
export const CRAWL_STAMP_INTERVAL = 0.18;
export const CRAWL_STAMP_MIN_DIST = 0.14;
export const CRAWL_STAMP_DRIFT = 0.03;

/** Stamp rule: timer elapsed and the crawler moved meaningfully (or drifted). */
export function crawlStampDue(dist: number, timer: number): boolean {
  if (!Number.isFinite(timer) || timer < CRAWL_STAMP_INTERVAL) return false;
  if (!Number.isFinite(dist) || dist <= 0) return false;
  return dist >= CRAWL_STAMP_MIN_DIST || dist > CRAWL_STAMP_DRIFT;
}

/* gib physics */
export const GIB_GRAVITY = 20;
export const GIB_BOUNCE = 0.38;

export interface GibBody {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  rot: number;
  vrot: number;
  /** Horizontal speed threshold: below this the piece rests. */
  bounces: number;
  resting: boolean;
}

export interface GibStepResult {
  /** Touched the ground with enough force to bounce this step. */
  bounced: boolean;
  /** First ground contact / settle (time to stamp the landing blood stain). */
  landedFirst: boolean;
}

/**
 * Integrate one severed-limb gib step (all heights/velocities in tile units).
 * Mutates `g`; returns bounce/first-landing events for decal stamping.
 */
export function integrateGib(g: GibBody, dt: number): GibStepResult {
  if (!Number.isFinite(dt) || dt <= 0) return { bounced: false, landedFirst: false };
  const wasResting = g.resting;
  const prevBounces = g.bounces;
  if (wasResting) {
    g.vx = 0;
    g.vy = 0;
    g.vz = 0;
    g.vrot = 0;
    g.z = 0;
    return { bounced: false, landedFirst: false };
  }
  g.x += g.vx * dt;
  g.y += g.vy * dt;
  g.z += g.vz * dt;
  g.vz -= GIB_GRAVITY * dt;
  g.rot += g.vrot * dt;
  let bounced = false;
  if (g.z <= 0) {
    g.z = 0;
    if (g.vz < -1.2) {
      g.vz = -g.vz * GIB_BOUNCE;
      g.vx *= 0.55;
      g.vy *= 0.55;
      g.vrot *= 0.62;
      g.bounces += 1;
      bounced = true;
      // damp horizontal creep so pieces settle near the landing spot
      g.vx *= 0.9;
      g.vy *= 0.9;
    } else {
      g.vz = 0;
      g.vx = 0;
      g.vy = 0;
      g.vrot = 0;
      g.resting = true;
    }
  }
  const landedFirst = !wasResting && prevBounces === 0 && (g.bounces > 0 || g.resting);
  return { bounced, landedFirst };
}

/* ------------------------------------------------------------------ */
/* Internal pool record shapes                                         */
/* ------------------------------------------------------------------ */

interface Particle {
  kind: number;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  life: number;
  maxLife: number;
  size: number;
  size2: number;
  grav: number;
  drag: number;
  rot: number;
  vrot: number;
  tone: number;
  seed: number;
  alpha: number;
  rest: number;
}

interface GibFx extends GibBody {
  shape: number;
  size: number;
  life: number;
  maxLife: number;
  seed: number;
  bleed: number;
  dropTimer: number;
  stamped: boolean;
}

interface TracerFx {
  x0: number;
  y0: number;
  z0: number;
  x1: number;
  y1: number;
  z1: number;
  life: number;
  maxLife: number;
  width: number;
  alpha: number;
  tone: number;
  glow: number;
  bright: number;
}

interface MuzzleFx {
  x: number;
  y: number;
  z: number;
  angle: number;
  length: number;
  width: number;
  alpha: number;
  life: number;
  maxLife: number;
  glow: number;
  seed: number;
}

interface RingFx {
  x: number;
  y: number;
  z: number;
  r0: number;
  r1: number;
  life: number;
  maxLife: number;
  delay: number;
  width: number;
  alpha: number;
  /** 0 warm white, 1 warm soft gray, 2 crimson, 3 bright crimson (target lock) */
  tone: number;
  /** Draw in the ground pass (under structures) instead of the air pass. */
  ground: boolean;
  /** Ground-projected ellipse (traceGroundCircle) vs screen-space circle. */
  projected: boolean;
  /** Filled white-hot flash core. */
  fillRing: boolean;
  /** Very faint interior fill for thermal pulses. */
  softFill: boolean;
  /** 0 linear, 1 ease-out cubic, 2 ease-out quad. */
  ease: number;
  glow: number;
  seed: number;
}

type RingInit = Partial<RingFx> & { x: number; y: number; r0: number; r1: number; life: number };

interface AfterimageFx {
  x: number;
  y: number;
  life: number;
  maxLife: number;
  /** Body radius in tiles (visual scale source). */
  radius: number;
  /** Limb presence bitmask: 1 leftArm, 2 rightArm, 4 leftLeg, 8 rightLeg. */
  limbsMask: number;
  type: EnemyType;
  /** 1 = torn/scattered pose (grenade / chain kill). */
  torn: number;
  boss: number;
  seed: number;
  /** Total pose lifetime in seconds. */
  duration: number;
}

interface DecalStamp {
  kind: number;
  x: number;
  y: number;
  radius: number;
  rot: number;
  alpha: number;
  seed: number;
}

interface Hotspot {
  x: number;
  y: number;
  radius: number;
  life: number;
  maxLife: number;
  seed: number;
}

interface CrawlTrack {
  id: number;
  x: number;
  y: number;
  timer: number;
  seen: number;
}

/* ------------------------------------------------------------------ */
/* Small module helpers                                                */
/* ------------------------------------------------------------------ */

function applyEase(ease: number, t: number): number {
  const k = clamp01(t);
  if (ease === 1) {
    const inv = 1 - k;
    return 1 - inv * inv * inv;
  }
  if (ease === 2) {
    const inv = 1 - k;
    return 1 - inv * inv;
  }
  return k;
}

function enemyDefFor(type: EnemyType) {
  return ENEMIES[type] || ENEMIES.walker;
}

function limbsMask(limbs: LimbSet | null | undefined): number {
  if (!limbs) return 15;
  return (
    (limbs.leftArm ? 1 : 0) |
    (limbs.rightArm ? 2 : 0) |
    (limbs.leftLeg ? 4 : 0) |
    (limbs.rightLeg ? 8 : 0)
  );
}

function limbShape(limb: LimbId): number {
  return limb === 'leftArm' || limb === 'rightArm' ? 0 : 1;
}

function makeParticle(): Particle {
  return {
    kind: 0,
    x: 0,
    y: 0,
    z: 0,
    vx: 0,
    vy: 0,
    vz: 0,
    life: 0,
    maxLife: 1,
    size: 0.04,
    size2: 0.04,
    grav: 0,
    drag: 0,
    rot: 0,
    vrot: 0,
    tone: 0,
    seed: 0,
    alpha: 1,
    rest: 0,
  };
}

function makeGib(): GibFx {
  return {
    x: 0,
    y: 0,
    z: 0,
    vx: 0,
    vy: 0,
    vz: 0,
    rot: 0,
    vrot: 0,
    bounces: 0,
    resting: false,
    shape: 0,
    size: 0.18,
    life: 0,
    maxLife: 1,
    seed: 0,
    bleed: 0,
    dropTimer: 0,
    stamped: false,
  };
}

function makeTracer(): TracerFx {
  return {
    x0: 0,
    y0: 0,
    z0: 0,
    x1: 0,
    y1: 0,
    z1: 0,
    life: 0,
    maxLife: 1,
    width: 0.03,
    alpha: 1,
    tone: 0,
    glow: 0,
    bright: 0,
  };
}

function makeMuzzle(): MuzzleFx {
  return {
    x: 0,
    y: 0,
    z: 0,
    angle: 0,
    length: 0.25,
    width: 0.07,
    alpha: 1,
    life: 0,
    maxLife: 1,
    glow: 0,
    seed: 0,
  };
}

function makeRing(): RingFx {
  return {
    x: 0,
    y: 0,
    z: 0,
    r0: 0,
    r1: 1,
    life: 0,
    maxLife: 1,
    delay: 0,
    width: 0.05,
    alpha: 1,
    tone: 0,
    ground: false,
    projected: false,
    fillRing: false,
    softFill: false,
    ease: 1,
    glow: 0,
    seed: 0,
  };
}

function makeAfterimage(): AfterimageFx {
  return {
    x: 0,
    y: 0,
    life: 0,
    maxLife: 1,
    radius: 0.24,
    limbsMask: 15,
    type: 'walker',
    torn: 0,
    boss: 0,
    seed: 0,
    duration: 1,
  };
}

function makeCrawlTrack(): CrawlTrack {
  return { id: -1, x: 0, y: 0, timer: 0, seen: 0 };
}

function makeStamp(): DecalStamp {
  return { kind: 0, x: 0, y: 0, radius: 0.3, rot: 0, alpha: 0.6, seed: 1 };
}

function makeHotspot(): Hotspot {
  return { x: 0, y: 0, radius: 0.5, life: 0, maxLife: 1, seed: 1 };
}

/* Deterministic LCG for decal shape painting (module-scoped: avoids per-stamp closures). */
let stampLcgState = 1;
function lcgSeed(seed: number): void {
  stampLcgState = seed | 0 || 1;
}
function lcgNext(): number {
  stampLcgState = (Math.imul(stampLcgState, 1664525) + 1013904223) | 0;
  return (stampLcgState >>> 0) / 4294967296;
}

/* ------------------------------------------------------------------ */
/* FxSystem                                                            */
/* ------------------------------------------------------------------ */

export class FxSystem {
  /* view / decal layer */
  private viewW = 0;
  private viewH = 0;
  private dpr = 1;
  private decalCanvas: HTMLCanvasElement | null = null;
  private decalCtx: CanvasRenderingContext2D | null = null;
  private decalProj: Projection | null = null;

  /* settings / rng / shake */
  private rng: () => number = makeRng(0x51a7c0de);
  private reducedMotion = false;
  private effectsShake = true;
  private allowShake = true;
  private shake = 0;
  private rebuildCooldown = 0;

  /* pools (preallocated, fixed length) */
  private readonly particles: Particle[] = [];
  private pCount = 0;
  private pOverflow = 0;

  private readonly gibs: GibFx[] = [];
  private gCount = 0;
  private gOverflow = 0;

  private readonly tracers: TracerFx[] = [];
  private tCount = 0;
  private tOverflow = 0;

  private readonly muzzles: MuzzleFx[] = [];
  private mzCount = 0;
  private mzOverflow = 0;

  private readonly rings: RingFx[] = [];
  private rCount = 0;
  private rOverflow = 0;

  private readonly afterimages: AfterimageFx[] = [];
  private aCount = 0;
  private aOverflow = 0;

  private readonly hotspots: Hotspot[] = [];
  private hotCount = 0;
  private hotOverflow = 0;

  /* decals */
  private readonly stamps: DecalStamp[] = [];
  private stampCount = 0;
  private stampWrite = 0;
  private needsRebuild = false;
  private decalRebuilds = 0;
  private readonly pendingStamps: DecalStamp[] = [];
  private pendingCount = 0;

  /* crawling blood trail tracking (preallocated pool — no Map/iterator churn per frame) */
  private readonly crawlPool: CrawlTrack[] = [];
  private crawlCount = 0;
  private crawlGen = 0;

  /* deferred state-driven pulses */
  private pendingRepairAll = false;
  private pendingOverdrive = false;

  /* scratch objects reused every frame (zero per-frame allocation) */
  private readonly s0: Vec2 = { x: 0, y: 0 };
  private readonly s1: Vec2 = { x: 0, y: 0 };
  private readonly s2: Vec2 = { x: 0, y: 0 };
  private readonly shakeScratch: Vec2 = { x: 0, y: 0 };
  private readonly pose: DeathPose = createDeathPose();

  constructor() {
    for (let i = 0; i < MAX_PARTICLES; i += 1) this.particles.push(makeParticle());
    for (let i = 0; i < MAX_GIBS; i += 1) this.gibs.push(makeGib());
    for (let i = 0; i < MAX_TRACERS; i += 1) this.tracers.push(makeTracer());
    for (let i = 0; i < MAX_MUZZLES; i += 1) this.muzzles.push(makeMuzzle());
    for (let i = 0; i < MAX_RINGS; i += 1) this.rings.push(makeRing());
    for (let i = 0; i < MAX_AFTERIMAGES; i += 1) this.afterimages.push(makeAfterimage());
    for (let i = 0; i < MAX_HOTSPOTS; i += 1) this.hotspots.push(makeHotspot());
    for (let i = 0; i < MAX_DECALS; i += 1) this.stamps.push(makeStamp());
    for (let i = 0; i < MAX_PENDING_STAMPS; i += 1) this.pendingStamps.push(makeStamp());
    for (let i = 0; i < MAX_CRAWL_TRACK; i += 1) this.crawlPool.push(makeCrawlTrack());
  }

  /* ---------------------------------------------------------------- */
  /* Lifecycle / view                                                  */
  /* ---------------------------------------------------------------- */

  /** Full reset: pools, stamps, decal layer, crawl tracking, shake, timers, rng. */
  reset(): void {
    this.pCount = 0;
    this.pOverflow = 0;
    this.gCount = 0;
    this.gOverflow = 0;
    this.tCount = 0;
    this.tOverflow = 0;
    this.mzCount = 0;
    this.mzOverflow = 0;
    this.rCount = 0;
    this.rOverflow = 0;
    this.aCount = 0;
    this.aOverflow = 0;
    this.hotCount = 0;
    this.hotOverflow = 0;

    this.stampCount = 0;
    this.stampWrite = 0;
    this.needsRebuild = false;
    this.decalRebuilds = 0;
    this.rebuildCooldown = 0;
    this.pendingCount = 0;
    for (let i = 0; i < MAX_DECALS; i += 1) {
      const s = this.stamps[i];
      s.kind = 0;
      s.x = 0;
      s.y = 0;
      s.radius = 0;
      s.rot = 0;
      s.alpha = 0;
      s.seed = 0;
    }

    this.crawlCount = 0;
    this.crawlGen = 0;
    for (let i = 0; i < MAX_CRAWL_TRACK; i += 1) this.crawlPool[i].id = -1;

    this.shake = 0;
    this.reducedMotion = false;
    this.effectsShake = true;
    this.allowShake = true;
    this.pendingRepairAll = false;
    this.pendingOverdrive = false;
    this.rng = makeRng(0x51a7c0de);

    this.clearDecalLayer();
  }

  /**
   * Viewport / projection changed. Allocates or resizes the offscreen decal
   * canvas at dpr ≤ 2, sets its transform to CSS px and redraws stored stamps.
   * Safe when `document` is unavailable (decal layer stays null).
   */
  resize(viewW: number, viewH: number, dpr: number, proj: Projection): void {
    const w = Math.max(1, Number.isFinite(viewW) ? viewW : 1);
    const h = Math.max(1, Number.isFinite(viewH) ? viewH : 1);
    const d = clamp(Number.isFinite(dpr) && dpr > 0 ? dpr : 1, 1, 2);
    this.viewW = w;
    this.viewH = h;
    this.dpr = d;
    this.decalProj = proj ?? null;
    this.needsRebuild = false;
    this.rebuildCooldown = 0;

    let canvas: HTMLCanvasElement | null = this.decalCanvas;
    if (!canvas) {
      if (typeof document === 'undefined' || !document || typeof document.createElement !== 'function') {
        this.decalCtx = null;
        return;
      }
      try {
        canvas = document.createElement('canvas');
      } catch {
        canvas = null;
      }
      if (!canvas) {
        this.decalCtx = null;
        return;
      }
      this.decalCanvas = canvas;
    }
    try {
      canvas.width = Math.max(1, Math.round(w * d));
      canvas.height = Math.max(1, Math.round(h * d));
      const ctx = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;
      if (!ctx) {
        this.decalCtx = null;
        return;
      }
      ctx.setTransform(d, 0, 0, d, 0, 0);
      this.decalCtx = ctx;
      ctx.save();
      try {
        ctx.clearRect(0, 0, w, h);
        if (proj && this.stampCount > 0) this.paintAllStamps(ctx, proj);
      } finally {
        ctx.restore();
      }
    } catch {
      this.decalCanvas = null;
      this.decalCtx = null;
    }
  }

  dispose(): void {
    this.reset();
    this.pendingCount = 0;
    if (this.decalCanvas) {
      try {
        this.decalCanvas.width = 0;
        this.decalCanvas.height = 0;
      } catch {
        /* ignore */
      }
    }
    this.decalCanvas = null;
    this.decalCtx = null;
    this.decalProj = null;
    this.viewW = 0;
    this.viewH = 0;
  }

  /* debug / test introspection (not used by the renderer) */
  debugCounts(): {
    particles: number;
    gibs: number;
    tracers: number;
    rings: number;
    afterimages: number;
    muzzles: number;
    stamps: number;
    hotspots: number;
    crawlTracks: number;
  } {
    return {
      particles: this.pCount,
      gibs: this.gCount,
      tracers: this.tCount,
      rings: this.rCount,
      afterimages: this.aCount,
      muzzles: this.mzCount,
      stamps: this.stampCount,
      hotspots: this.hotCount,
      crawlTracks: this.crawlCount,
    };
  }

  decalStampCount(): number {
    return this.stampCount;
  }

  decalRebuildCount(): number {
    return this.decalRebuilds;
  }

  hasDecalLayer(): boolean {
    return this.decalCtx !== null;
  }

  /**
   * Crimson target-lock pulse (concept reticle acquisition/switch feedback):
   * short expanding double ring drawn on the ground. Uses the bounded rings
   * pool (2 rings per call, oldest-slot recycling — never grows) and is safe
   * to call headlessly or before resize.
   */
  pulseTarget(x: number, y: number, radiusTiles?: number): void {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    const r = clampTargetPulseRadius(radiusTiles);
    // outer expanding lock ring (bright crimson)
    this.spawnRing({
      x,
      y,
      r0: r * 0.42,
      r1: r,
      life: TARGET_PULSE_TIME,
      width: 0.052,
      alpha: 0.92,
      tone: 3,
      ground: true,
      projected: true,
      softFill: true,
      ease: 1,
      glow: 0,
    });
    // delayed inner crimson tick ring → slight double-ring lock feel
    this.spawnRing({
      x,
      y,
      r0: r * 0.2,
      r1: r * 0.62,
      life: TARGET_PULSE_TIME * 0.72,
      delay: 0.055,
      width: 0.032,
      alpha: 0.82,
      tone: 2,
      ground: true,
      projected: true,
      ease: 1,
      glow: 0,
    });
  }

  /* ---------------------------------------------------------------- */
  /* Event intake                                                      */
  /* ---------------------------------------------------------------- */

  /** Queue visual reactions from simulation events. Unknown types are ignored. */
  handleEvents(events: readonly GameEvent[]): void {
    if (!events || events.length === 0) return;
    for (let i = 0; i < events.length; i += 1) {
      const ev = events[i];
      if (!ev || typeof (ev as { type?: unknown }).type !== 'string') continue;
      switch (ev.type) {
        case 'shot': {
          if (!this.finite4(ev.fromX, ev.fromY, ev.toX, ev.toY)) break;
          const fx = ev.fromX;
          const fy = ev.fromY;
          const dx = ev.toX - fx;
          const dy = ev.toY - fy;
          const len = Math.hypot(dx, dy) || 1;
          const ax = dx / len;
          const ay = dy / len;
          const angle = Math.atan2(dy, dx);
          const level = clamp(ev.level | 0, 1, 4);
          if (ev.towerType === 'pistol') {
            // barrel tip offset along aim; heights line up with the structure tower pivot
            const off = 0.32 + 0.06 * (level - 1) + (level >= 4 ? 0.2 : 0);
            const mx = fx + ax * off;
            const my = fy + ay * off;
            const z0 = 0.84 + 0.05 * level;
            this.spawnTracer(mx, my, z0, ev.toX, ev.toY, 0.28, 0.155 + 0.014 * level, 0.046 + 0.009 * level, 1, 0, 0.16, 1);
            this.spawnMuzzle(mx, my, z0, angle, 0.24 + 0.03 * level, 0.07 + 0.009 * level, 1, 0.06 + 0.004 * level, 0.075 + 0.01 * level);
            const sparks = this.reducedMotion ? 0 : level >= 3 ? 3 : 2;
            for (let k = 0; k < sparks; k += 1) {
              const spread = (this.rng() - 0.5) * 1.1;
              const ca = Math.cos(spread);
              const sa = Math.sin(spread);
              const sp = 1.4 + this.rng() * (1.6 + level * 0.3);
              const p = this.spawnParticle(P_SPARK);
              p.x = mx;
              p.y = my;
              p.z = z0;
              p.vx = (ax * ca - ay * sa) * sp;
              p.vy = (ax * sa + ay * ca) * sp;
              p.vz = 0.3 + this.rng() * 0.9;
              p.life = p.maxLife = 0.1 + this.rng() * 0.12;
              p.size = p.size2 = 0.016 + this.rng() * 0.012;
              p.grav = 8;
              p.drag = 1.4;
              p.tone = this.rng() < 0.35 ? 2 : 0; // warm spark with occasional crimson ember
              p.alpha = 0.95;
              p.seed = this.rng() * 1000;
            }
            if (level >= 4) this.addShake(0.3);
          } else if (ev.towerType === 'mg') {
            // low pintle mount: barely above the sandbags, thin quick tracer
            const off = 0.4 + 0.03 * (level - 1);
            const mx = fx + ax * off;
            const my = fy + ay * off;
            const z0 = 0.36 + 0.045 * level;
            this.spawnTracer(mx, my, z0, ev.toX, ev.toY, 0.28, 0.055, 0.018, 0.85, 1, 0.045, 0.3);
            this.spawnMuzzle(mx, my, z0, angle, 0.125 + 0.012 * level, 0.038 + 0.004 * level, 0.9, 0.032, 0.032);
          } else {
            // grenade launcher: launch puff, flash + smoke (grenade itself lives in state.projectiles)
            const off = 0.4 + 0.03 * (level - 1);
            const mx = fx + ax * off;
            const my = fy + ay * off;
            const z0 = 0.39 + 0.03 * level;
            this.spawnMuzzle(mx, my, z0, angle, 0.3 + 0.03 * level, 0.095, 1, 0.085, 0.085);
            const smokeN = this.scaledCount(3 + (level >= 3 ? 1 : 0), 1);
            for (let k = 0; k < smokeN; k += 1) {
              const sp = 0.7 + this.rng() * 1.1;
              const side = (this.rng() - 0.5) * 0.9;
              this.spawnSmoke(
                mx + ax * 0.1 + (this.rng() - 0.5) * 0.08,
                my + ay * 0.1 + (this.rng() - 0.5) * 0.08,
                z0 - 0.04 + this.rng() * 0.1,
                ax * sp - ay * side,
                ay * sp + ax * side,
                0.18 + this.rng() * 0.3,
                0.06 + this.rng() * 0.05,
                0.24 + this.rng() * 0.12,
                0.55 + this.rng() * 0.5,
                0.32 + this.rng() * 0.12,
              );
            }
            if (!this.reducedMotion) {
              for (let k = 0; k < 2; k += 1) {
                const sp = 1.2 + this.rng() * 1.6;
                const side = (this.rng() - 0.5) * 0.5;
                const p = this.spawnParticle(P_SPARK);
                p.x = mx;
                p.y = my;
                p.z = z0;
                p.vx = ax * sp - ay * side;
                p.vy = ay * sp + ax * side;
                p.vz = 0.4 + this.rng() * 0.8;
                p.life = p.maxLife = 0.12 + this.rng() * 0.14;
                p.size = p.size2 = 0.016 + this.rng() * 0.012;
                p.grav = 8;
                p.drag = 1.2;
                p.tone = k === 0 ? 2 : 0; // crimson launch spark + warm spark
                p.alpha = 0.9;
                p.seed = this.rng() * 1000;
              }
            }
          }
          break;
        }

        case 'defenderShot': {
          if (!this.finite4(ev.fromX, ev.fromY, ev.toX, ev.toY)) break;
          const dx = ev.toX - ev.fromX;
          const dy = ev.toY - ev.fromY;
          const len = Math.hypot(dx, dy) || 1;
          const nx = dx / len;
          const ny = dy / len;
          const angle = Math.atan2(dy, dx);
          const mx = ev.fromX + nx * 0.14;
          const my = ev.fromY + ny * 0.14;
          const z0 = 0.5;
          this.spawnTracer(mx, my, z0, ev.toX, ev.toY, 0.28, 0.1, 0.028, 0.9, 1, 0.075, 0.4);
          this.spawnMuzzle(mx, my, z0, angle, 0.2, 0.052, 0.95, 0.05, 0.05);
          break;
        }

        case 'grenadeLaunched': {
          if (!this.finite4(ev.fromX, ev.fromY, ev.toX, ev.toY)) break;
          const dx = ev.toX - ev.fromX;
          const dy = ev.toY - ev.fromY;
          const len = Math.hypot(dx, dy) || 1;
          const ax = dx / len;
          const ay = dy / len;
          const angle = Math.atan2(dy, dx);
          const level = clamp(ev.level | 0, 1, 4);
          const z0 = 0.42 + 0.03 * level;
          const mx = ev.fromX + ax * 0.42;
          const my = ev.fromY + ay * 0.42;
          this.spawnMuzzle(mx, my, z0, angle, 0.3 + 0.03 * level, 0.095, 1, 0.08, 0.085);
          const smokeN = this.scaledCount(4, 1);
          for (let k = 0; k < smokeN; k += 1) {
            const sp = 0.8 + this.rng() * 1.2;
            const side = (this.rng() - 0.5) * 0.8;
            this.spawnSmoke(
              mx + ax * 0.1 + (this.rng() - 0.5) * 0.08,
              my + ay * 0.1 + (this.rng() - 0.5) * 0.08,
              z0 - 0.04 + this.rng() * 0.1,
              ax * sp - ay * side,
              ay * sp + ax * side,
              0.2 + this.rng() * 0.3,
              0.07 + this.rng() * 0.05,
              0.26 + this.rng() * 0.12,
              0.6 + this.rng() * 0.5,
              0.32 + this.rng() * 0.12,
            );
          }
          if (!this.reducedMotion) {
            const p = this.spawnParticle(P_SPARK);
            const sp = 1.6 + this.rng() * 1.4;
            p.x = mx;
            p.y = my;
            p.z = z0;
            p.vx = ax * sp;
            p.vy = ay * sp;
            p.vz = 0.5 + this.rng() * 0.8;
            p.life = p.maxLife = 0.14 + this.rng() * 0.12;
            p.size = p.size2 = 0.018;
            p.grav = 8;
            p.drag = 1.2;
            p.tone = 2; // crimson launch ember
            p.alpha = 0.9;
            p.seed = this.rng() * 1000;
          }
          break;
        }

        case 'explosion': {
          if (!Number.isFinite(ev.x) || !Number.isFinite(ev.y)) break;
          const x = ev.x;
          const y = ev.y;
          const radius = clamp(Number.isFinite(ev.radius) ? ev.radius : 1.4, 0.4, 3.6);
          const chain = ev.kind === 'chain';
          const level = clamp(ev.level | 0, 1, 4);
          const power = clamp01(radius / 1.8);

          // white-hot flash core
          this.spawnRing({
            x,
            y,
            z: 0.22 + radius * 0.12,
            r0: radius * 0.28,
            r1: radius * (chain ? 0.72 : 0.95),
            life: chain ? 0.16 : 0.22,
            fillRing: true,
            alpha: chain ? 0.72 : 0.95,
            ease: 2,
            glow: 0.9,
          });
          // ground shockwave rings (drawn over the world so units stay readable)
          this.spawnRing({
            x,
            y,
            r0: radius * 0.16,
            r1: radius * (chain ? 1.04 : 1.14),
            life: chain ? 0.3 : 0.46,
            width: chain ? 0.065 : 0.095,
            alpha: chain ? 0.72 : 0.95,
            tone: 0,
            projected: true,
            ease: 1,
            glow: 0.55,
          });
          this.spawnRing({
            x,
            y,
            r0: radius * 0.08,
            r1: radius * (chain ? 0.74 : 0.84),
            life: 0.3,
            delay: 0.055,
            width: 0.048,
            alpha: 0.72,
            tone: 2,
            projected: true,
            ease: 1,
            glow: 0.35,
          });
          if (!chain && level >= 3) {
            // lingering residual-heat ripple (Lv3/Lv4 leave heat zones)
            this.spawnRing({
              x,
              y,
              r0: radius * 0.3,
              r1: radius * 1.02,
              life: 0.85,
              delay: 0.12,
              width: 0.032,
              alpha: 0.42,
              tone: 2,
              projected: true,
              ease: 2,
            });
          }

          // white flash + dark smoke + crimson sparks/embers + mixed debris (no blood tokens here)
          this.spawnSparkBurst(x, y, 0.18 + radius * 0.16, chain ? 10 : 12 + level * 2, 1.8, 4.8 + radius * 1.2, 0.9, 4.2 + power * 1.4, 0.018, 0.04, 0.2, 0.5, 0.62);
          this.spawnDebrisBurst(x, y, 0.12, this.scaledCount(chain ? 6 : 10 + level, 2), 1.4, 4.2, 1.8, 5.2 + power, 0.032, 0.068, 0.55, 1.0, 0.48);

          const smokeN = this.scaledCount(chain ? 3 : 6 + Math.min(4, level), 1);
          for (let k = 0; k < smokeN; k += 1) {
            const a = this.rng() * TAU;
            const d = radius * (0.12 + this.rng() * 0.28);
            const sp = 0.3 + this.rng() * 0.9;
            this.spawnSmoke(
              x + Math.cos(a) * d,
              y + Math.sin(a) * d,
              0.08 + this.rng() * 0.22,
              Math.cos(a) * sp,
              Math.sin(a) * sp,
              0.35 + this.rng() * 0.55,
              0.13 + radius * 0.06 + this.rng() * 0.06,
              0.32 + radius * 0.14 + this.rng() * 0.08,
              0.8 + this.rng() * 0.7,
              0.34 + this.rng() * 0.14,
              k % 3 === 0 ? 0 : k % 2 === 0 ? 2 : 1,
            );
          }
          const dustN = this.scaledCount(chain ? 2 : 4, 1);
          for (let k = 0; k < dustN; k += 1) {
            const a = (k / dustN) * TAU + this.rng() * 0.9;
            const sp = 0.9 + this.rng() * 1.0;
            this.spawnDust(
              x + Math.cos(a) * radius * 0.3,
              y + Math.sin(a) * radius * 0.3,
              Math.cos(a) * sp,
              Math.sin(a) * sp,
              0.12 + this.rng() * 0.06,
              0.34 + radius * 0.1,
              0.45 + this.rng() * 0.3,
              0.25,
              k % 2 === 0 ? 1 : 0,
            );
          }
          const emberN = this.scaledCount(chain ? 3 : 4 + (level >= 3 ? 3 : 0), 1);
          for (let k = 0; k < emberN; k += 1) {
            const a = this.rng() * TAU;
            const d = radius * this.rng() * 0.7;
            this.spawnEmberFx(
              x + Math.cos(a) * d,
              y + Math.sin(a) * d,
              0.06 + this.rng() * 0.25,
              0.016 + this.rng() * 0.016,
              0.9 + this.rng() * 0.8,
              (this.rng() - 0.5) * 0.5,
              (this.rng() - 0.5) * 0.5,
              0.25 + this.rng() * 0.4,
              k % 2 === 0 ? 1 : 0,
            );
          }

          // scorch stamp + lingering ember hotspot
          this.queueStamp(
            DECAL_SCORCH,
            x + (this.rng() - 0.5) * radius * 0.12,
            y + (this.rng() - 0.5) * radius * 0.12,
            radius * (chain ? 0.56 : 0.68),
            chain ? 0.6 : 0.84,
            this.rng() * TAU,
          );
          this.addHotspot(x, y, radius * 0.72, chain ? 2.2 : 3.2 + (level >= 3 ? 1.2 : 0));
          this.addShake(4.2 + radius * 2.2 + (level - 1) * 0.85 + (chain ? 1.2 : 0));
          break;
        }

        case 'damage': {
          if (!Number.isFinite(ev.x) || !Number.isFinite(ev.y)) break;
          const kind = ev.kind;
          if (kind === 'grenade' || kind === 'chain') {
            const n = this.reducedMotion ? 1 : 3;
            this.spawnSparkBurst(ev.x, ev.y, 0.3, n, 0.8, 2.6, 0.3, 1.8, 0.014, 0.028, 0.12, 0.24, 0.5);
            break;
          }
          // non-grenade hits are subtle; skip entirely under reduced motion
          if (this.reducedMotion) break;
          if (kind === 'residual') {
            if (this.rng() < 0.75) {
              const p = this.spawnParticle(P_SPARK);
              const a = this.rng() * TAU;
              const sp = 0.2 + this.rng() * 0.5;
              p.x = ev.x + (this.rng() - 0.5) * 0.12;
              p.y = ev.y + (this.rng() - 0.5) * 0.12;
              p.z = 0.15 + this.rng() * 0.2;
              p.vx = Math.cos(a) * sp;
              p.vy = Math.sin(a) * sp;
              p.vz = 0.55 + this.rng() * 0.6;
              p.life = p.maxLife = 0.25 + this.rng() * 0.22;
              p.size = p.size2 = 0.014 + this.rng() * 0.01;
              p.grav = 2.5;
              p.drag = 1.2;
              p.tone = this.rng() < 0.5 ? 2 : 0; // residual ember tick: crimson or warm
              p.alpha = 0.85;
              p.seed = this.rng() * 1000;
            }
            break;
          }
          const n = kind === 'pistol' ? 2 : 1;
          for (let k = 0; k < n; k += 1) {
            const a = this.rng() * TAU;
            const sp = 0.6 + this.rng() * 1.5;
            const p = this.spawnParticle(P_SPARK);
            p.x = ev.x;
            p.y = ev.y;
            p.z = 0.3 + (this.rng() - 0.5) * 0.12;
            p.vx = Math.cos(a) * sp;
            p.vy = Math.sin(a) * sp;
            p.vz = 0.2 + this.rng() * 1.0;
            p.life = p.maxLife = 0.1 + this.rng() * 0.12;
            p.size = p.size2 = 0.012 + this.rng() * 0.01;
            p.grav = 8;
            p.drag = 1.2;
            p.tone = kind === 'flare' ? (this.rng() < 0.5 ? 3 : 1) : 0;
            p.alpha = 0.8;
            p.seed = this.rng() * 1000;
          }
          break;
        }

        case 'limbSevered': {
          if (!Number.isFinite(ev.x) || !Number.isFinite(ev.y)) break;
          const def = enemyDefFor(ev.enemyType);
          const scale = clamp(def.radius / 0.24, 0.8, 2.1);
          const n = bloodSprayCountFor(ev.enemyType, 'limb', this.reducedMotion);
          this.spawnBloodBurst(ev.x, ev.y, 0.3, n, 0.6, 2.8, 1.2, 4.0, 0.035, 0.072, 0.35, 0.8);
          const out = this.rng() * TAU;
          const sp = 1.5 + this.rng() * 1.8;
          this.spawnGib(ev.x, ev.y, 0.26 + 0.1 * scale, Math.cos(out) * sp, Math.sin(out) * sp, 2.9 + this.rng() * 2.2, ev.limb, scale);
          this.queueStamp(
            DECAL_BLOOD,
            ev.x + (this.rng() - 0.5) * 0.12,
            ev.y + (this.rng() - 0.5) * 0.12,
            0.24 * scale + this.rng() * 0.08,
            0.6,
            this.rng() * TAU,
          );
          this.spawnSparkBurst(ev.x, ev.y, 0.34, this.reducedMotion ? 1 : 2, 0.8, 2.2, 0.4, 1.6, 0.012, 0.022, 0.12, 0.24, 0.35);
          this.addShake(1.1);
          break;
        }

        case 'enemyKilled': {
          if (!Number.isFinite(ev.x) || !Number.isFinite(ev.y)) break;
          const def = enemyDefFor(ev.enemyType);
          const boss = ev.enemyType === 'colossus' || !!def.isBoss;
          const n = bloodSprayCountFor(ev.enemyType, 'kill', this.reducedMotion);
          this.spawnBloodBurst(ev.x, ev.y, 0.34, n, 0.6, 3.4, 1.2, 4.6, 0.035, 0.08, 0.35, 0.85);
          const decalR = bloodDecalRadiusFor(ev.enemyType);
          this.queueStamp(
            DECAL_BLOOD,
            ev.x + (this.rng() - 0.5) * 0.1,
            ev.y + (this.rng() - 0.5) * 0.1,
            decalR * (0.9 + this.rng() * 0.25),
            boss ? 0.82 : 0.7,
            this.rng() * TAU,
          );
          if (boss) {
            const a = this.rng() * TAU;
            this.queueStamp(DECAL_BLOOD, ev.x + Math.cos(a) * decalR * 0.55, ev.y + Math.sin(a) * decalR * 0.55, decalR * 0.62, 0.62, this.rng() * TAU);
            this.queueStamp(DECAL_BLOOD, ev.x - Math.cos(a) * decalR * 0.5, ev.y - Math.sin(a) * decalR * 0.5, decalR * 0.5, 0.55, this.rng() * TAU);
          }
          this.spawnAfterimage(ev.x, ev.y, ev.enemyType, ev.limbs, ev.kind === 'grenade' || ev.kind === 'chain');
          const emberN = this.scaledCount(boss ? 14 : ev.enemyType === 'brute' ? 7 : 4, 1);
          for (let k = 0; k < emberN; k += 1) {
            const a = this.rng() * TAU;
            const d = def.radius * (0.2 + this.rng() * 1.1);
            this.spawnEmberFx(
              ev.x + Math.cos(a) * d,
              ev.y + Math.sin(a) * d,
              0.08 + this.rng() * 0.55,
              0.016 + this.rng() * 0.016,
              0.8 + this.rng() * 0.9,
              (this.rng() - 0.5) * 0.5,
              (this.rng() - 0.5) * 0.5,
              0.25 + this.rng() * 0.45,
              k % 2 === 0 ? 1 : 0,
            );
          }
          this.addShake(boss ? 7.0 : 0.9);
          break;
        }

        case 'enemyBreached': {
          if (!Number.isFinite(ev.x) || !Number.isFinite(ev.y)) break;
          // white flash core + impact ring at the breach point
          this.spawnRing({ x: ev.x, y: ev.y, z: 0.34, r0: 0.14, r1: 0.72, life: 0.2, fillRing: true, alpha: 0.85, ease: 2, glow: 0.8 });
          this.spawnRing({ x: ev.x, y: ev.y, r0: 0.18, r1: 0.95, life: 0.38, width: 0.07, alpha: 0.9, tone: 0, projected: true, ease: 1, glow: 0.45 });
          this.spawnSparkBurst(ev.x, ev.y, 0.34, this.scaledCount(6, 2), 1.2, 3.6, 0.6, 2.8, 0.016, 0.03, 0.18, 0.4, 0.5);
          // crimson threat pulse + brief crimson embers at the shelter
          const dmg = Number.isFinite(ev.damage) ? ev.damage : 5;
          this.spawnRing({
            x: BASE_CENTER.x,
            y: BASE_CENTER.y,
            r0: 0.35,
            r1: 1.55,
            life: 0.65,
            delay: 0.03,
            width: 0.06,
            alpha: 0.62,
            tone: 2,
            ground: true,
            projected: true,
            ease: 1,
          });
          const en = this.reducedMotion ? 1 : 3;
          for (let k = 0; k < en; k += 1) {
            const a = this.rng() * TAU;
            const d = 0.2 + this.rng() * 0.5;
            this.spawnEmberFx(
              BASE_CENTER.x + Math.cos(a) * d,
              BASE_CENTER.y + Math.sin(a) * d,
              0.15 + this.rng() * 0.2,
              0.018 + this.rng() * 0.014,
              0.45 + this.rng() * 0.35,
              (this.rng() - 0.5) * 0.3,
              (this.rng() - 0.5) * 0.3,
              0.3 + this.rng() * 0.35,
              1,
            );
          }
          this.addShake(5.5 + clamp(dmg * 0.12, 0, 4));
          break;
        }

        case 'bossPhase': {
          if (!Number.isFinite(ev.x) || !Number.isFinite(ev.y)) break;
          const phase3 = ev.phase >= 3;
          // warm-white flash core, warm-white outer shockwave, crimson threat ring, soft inner ring
          this.spawnRing({ x: ev.x, y: ev.y, z: 0.55, r0: 0.45, r1: phase3 ? 2.9 : 2.2, life: 0.34, fillRing: true, alpha: 0.95, ease: 2, glow: 1 });
          this.spawnRing({ x: ev.x, y: ev.y, r0: 0.3, r1: phase3 ? 3.7 : 3.0, life: 0.72, width: 0.13, alpha: 0.95, tone: 0, projected: true, ease: 1, glow: 0.7 });
          this.spawnRing({ x: ev.x, y: ev.y, r0: 0.2, r1: phase3 ? 2.9 : 2.3, life: 0.56, delay: 0.1, width: 0.085, alpha: 0.9, tone: 2, projected: true, ease: 1, glow: 0.45 });
          this.spawnRing({ x: ev.x, y: ev.y, r0: 0.1, r1: phase3 ? 1.8 : 1.4, life: 0.42, delay: 0.2, width: 0.045, alpha: 0.55, tone: 1, projected: true, ease: 1, glow: 0.3 });
          // radial heat wave: crimson + warm sparks/embers and dark smoke
          this.spawnSparkBurst(ev.x, ev.y, 0.45, phase3 ? 34 : 26, 2.2, 6.2, 0.3, 2.6, 0.02, 0.042, 0.35, 0.75, 0.58);
          const smokeN = this.scaledCount(phase3 ? 12 : 9, 2);
          for (let k = 0; k < smokeN; k += 1) {
            const a = (k / smokeN) * TAU + this.rng() * 0.5;
            const sp = 1.0 + this.rng() * 1.4;
            this.spawnSmoke(
              ev.x + Math.cos(a) * 0.4,
              ev.y + Math.sin(a) * 0.4,
              0.15 + this.rng() * 0.4,
              Math.cos(a) * sp,
              Math.sin(a) * sp,
              0.3 + this.rng() * 0.5,
              0.2,
              0.55 + this.rng() * 0.2,
              0.8 + this.rng() * 0.6,
              0.3 + this.rng() * 0.12,
              k % 3 === 0 ? 0 : k % 2 === 0 ? 2 : 1,
            );
          }
          const emberN = this.scaledCount(phase3 ? 14 : 10, 2);
          for (let k = 0; k < emberN; k += 1) {
            const a = this.rng() * TAU;
            const d = 0.3 + this.rng() * 1.2;
            this.spawnEmberFx(
              ev.x + Math.cos(a) * d,
              ev.y + Math.sin(a) * d,
              0.1 + this.rng() * 0.5,
              0.018 + this.rng() * 0.02,
              0.9 + this.rng() * 1.0,
              (this.rng() - 0.5) * 0.6,
              (this.rng() - 0.5) * 0.6,
              0.3 + this.rng() * 0.5,
              k % 2 === 0 ? 1 : 0,
            );
          }
          this.addShake(phase3 ? 16 : 12.5);
          break;
        }

        case 'scream': {
          if (!Number.isFinite(ev.x) || !Number.isFinite(ev.y)) break;
          const radius = clamp(Number.isFinite(ev.radius) ? ev.radius : 2.6, 0.6, 5);
          // subtle warm-gray thermal pulse + thin crimson inner ring
          this.spawnRing({ x: ev.x, y: ev.y, r0: 0.28, r1: radius * 1.02, life: 0.55, width: 0.085, alpha: 0.7, tone: 1, projected: true, softFill: true, ease: 2, glow: 0.45 });
          this.spawnRing({ x: ev.x, y: ev.y, r0: 0.18, r1: radius * 0.84, life: 0.44, delay: 0.09, width: 0.042, alpha: 0.55, tone: 2, projected: true, ease: 2, glow: 0.3 });
          const n = this.scaledCount(5, 1);
          for (let k = 0; k < n; k += 1) {
            const a = (k / n) * TAU + this.rng() * 0.8;
            const sp = 1.6 + this.rng() * 1.4;
            const p = this.spawnParticle(P_SPARK);
            p.x = ev.x + Math.cos(a) * 0.45;
            p.y = ev.y + Math.sin(a) * 0.45;
            p.z = 0.25 + this.rng() * 0.2;
            p.vx = Math.cos(a) * sp;
            p.vy = Math.sin(a) * sp;
            p.vz = 0.15 + this.rng() * 0.3;
            p.life = p.maxLife = 0.3 + this.rng() * 0.2;
            p.size = p.size2 = 0.016 + this.rng() * 0.012;
            p.grav = 1.5;
            p.drag = 1.6;
            p.tone = k % 2 === 0 ? 2 : 1; // crimson / warm faint streaks
            p.alpha = 0.55;
            p.seed = this.rng() * 1000;
          }
          break;
        }

        case 'barricadeHit': {
          if (!Number.isFinite(ev.x) || !Number.isFinite(ev.y)) break;
          const n = this.scaledCount(2, 1);
          for (let k = 0; k < n; k += 1) {
            const a = this.rng() * TAU;
            const sp = 0.2 + this.rng() * 0.6;
            this.spawnSmoke(
              ev.x + (this.rng() - 0.5) * 0.2,
              ev.y + (this.rng() - 0.5) * 0.2,
              0.12 + this.rng() * 0.15,
              Math.cos(a) * sp,
              Math.sin(a) * sp,
              0.2 + this.rng() * 0.25,
              0.07 + this.rng() * 0.05,
              0.2 + this.rng() * 0.1,
              0.35 + this.rng() * 0.25,
              0.22,
            );
          }
          this.spawnSparkBurst(ev.x, ev.y, 0.3, this.scaledCount(2, 1), 0.6, 1.8, 0.3, 1.3, 0.012, 0.022, 0.1, 0.22);
          break;
        }

        case 'barricadeBroken': {
          if (!Number.isFinite(ev.x) || !Number.isFinite(ev.y)) break;
          this.spawnDebrisBurst(ev.x, ev.y, 0.15, this.scaledCount(12, 4), 1.2, 3.6, 1.6, 4.4, 0.03, 0.065, 0.5, 0.95);
          const n = this.scaledCount(7, 2);
          for (let k = 0; k < n; k += 1) {
            const a = this.rng() * TAU;
            const sp = 0.35 + this.rng() * 0.95;
            this.spawnSmoke(
              ev.x + (this.rng() - 0.5) * 0.3,
              ev.y + (this.rng() - 0.5) * 0.3,
              0.08 + this.rng() * 0.22,
              Math.cos(a) * sp,
              Math.sin(a) * sp,
              0.2 + this.rng() * 0.35,
              0.12 + this.rng() * 0.08,
              0.32 + this.rng() * 0.16,
              0.65 + this.rng() * 0.5,
              0.3,
            );
          }
          this.spawnDust(ev.x, ev.y, 0, 0, 0.18, 0.6, 0.55, 0.22);
          this.spawnSparkBurst(ev.x, ev.y, 0.3, this.scaledCount(4, 1), 0.8, 2.4, 0.4, 1.8, 0.012, 0.024, 0.12, 0.26);
          this.spawnRing({ x: ev.x, y: ev.y, r0: 0.2, r1: 1.0, life: 0.34, width: 0.05, alpha: 0.42, tone: 1, ground: true, projected: true, ease: 1 });
          this.addShake(3.6);
          break;
        }

        case 'barricadeBuilt':
        case 'towerBuilt': {
          if (!Number.isFinite(ev.x) || !Number.isFinite(ev.y)) break;
          const tier = ev.type === 'barricadeBuilt' ? ev.tier : ev.level;
          // warm-white construction pulse + subtle crimson acquisition tick
          this.spawnRing({ x: ev.x, y: ev.y, r0: 0.14, r1: 0.74 + 0.05 * tier, life: 0.42, width: 0.055, alpha: 0.8, tone: 0, ground: true, projected: true, ease: 1 });
          this.spawnRing({ x: ev.x, y: ev.y, r0: 0.08, r1: 0.46, life: 0.3, delay: 0.05, width: 0.03, alpha: 0.58, tone: 2, ground: true, projected: true, ease: 1 });
          this.spawnRing({ x: ev.x, y: ev.y, z: 0.28, r0: 0.1, r1: 0.42, life: 0.18, fillRing: true, alpha: 0.55, ease: 2, glow: 0.4 });
          const n = this.scaledCount(7, 2);
          for (let k = 0; k < n; k += 1) {
            const a = this.rng() * TAU;
            const d = 0.15 + this.rng() * 0.28;
            this.spawnSparkRising(ev.x + Math.cos(a) * d, ev.y + Math.sin(a) * d, 0.1, 0.018, 0.42);
          }
          break;
        }

        case 'barricadeUpgraded':
        case 'towerUpgraded': {
          if (!Number.isFinite(ev.x) || !Number.isFinite(ev.y)) break;
          const tier = ev.type === 'barricadeUpgraded' ? ev.tier : ev.level;
          this.spawnRing({ x: ev.x, y: ev.y, r0: 0.2, r1: 1.0 + 0.06 * tier, life: 0.5, width: 0.068, alpha: 0.9, tone: 0, ground: true, projected: true, ease: 1 });
          this.spawnRing({ x: ev.x, y: ev.y, r0: 0.12, r1: 0.72 + 0.04 * tier, life: 0.4, delay: 0.08, width: 0.042, alpha: 0.62, tone: 2, ground: true, projected: true, ease: 1 });
          this.spawnRing({ x: ev.x, y: ev.y, z: 0.3, r0: 0.15, r1: 0.62, life: 0.22, fillRing: true, alpha: 0.72, ease: 2, glow: 0.55 });
          const n = this.scaledCount(10 + tier, 3);
          for (let k = 0; k < n; k += 1) {
            const a = this.rng() * TAU;
            const d = 0.12 + this.rng() * 0.36;
            this.spawnSparkRising(ev.x + Math.cos(a) * d, ev.y + Math.sin(a) * d, 0.12, 0.022, 0.5);
          }
          this.addShake(0.8);
          break;
        }

        case 'barricadeSold':
        case 'towerSold': {
          if (!Number.isFinite(ev.x) || !Number.isFinite(ev.y)) break;
          const n = this.scaledCount(6, 2);
          for (let k = 0; k < n; k += 1) {
            const a = this.rng() * TAU;
            const sp = 0.25 + this.rng() * 0.7;
            this.spawnSmoke(
              ev.x + (this.rng() - 0.5) * 0.25,
              ev.y + (this.rng() - 0.5) * 0.25,
              0.08 + this.rng() * 0.25,
              Math.cos(a) * sp,
              Math.sin(a) * sp,
              0.2 + this.rng() * 0.3,
              0.1 + this.rng() * 0.07,
              0.3 + this.rng() * 0.14,
              0.55 + this.rng() * 0.45,
              0.26,
            );
          }
          this.spawnDebrisBurst(ev.x, ev.y, 0.1, this.scaledCount(4, 1), 0.8, 2.0, 1.0, 2.6, 0.028, 0.05, 0.45, 0.8);
          break;
        }

        case 'repairAll': {
          this.pendingRepairAll = true;
          break;
        }

        case 'baseUpgraded': {
          const cx = BASE_CENTER.x;
          const cy = BASE_CENTER.y;
          this.spawnRing({ x: cx, y: cy, r0: 0.5, r1: 2.5, life: 0.8, width: 0.085, alpha: 0.85, tone: 0, ground: true, projected: true, ease: 1 });
          this.spawnRing({ x: cx, y: cy, r0: 0.3, r1: 1.65, life: 0.6, delay: 0.12, width: 0.045, alpha: 0.6, tone: 2, ground: true, projected: true, ease: 1 });
          this.spawnRing({ x: cx, y: cy, z: 0.42, r0: 0.45, r1: 1.25, life: 0.3, fillRing: true, alpha: 0.62, ease: 2, glow: 0.6 });
          const n = this.scaledCount(12, 3);
          for (let k = 0; k < n; k += 1) {
            const a = (k / n) * TAU + this.rng() * 0.5;
            const d = 0.35 + this.rng() * 0.75;
            this.spawnSparkRising(cx + Math.cos(a) * d, cy + Math.sin(a) * d, 0.15, 0.022, 0.55);
          }
          this.addShake(1.2);
          break;
        }

        case 'waveStart': {
          // subtle base scan pulse (crimson tint on boss waves)
          this.spawnRing({
            x: BASE_CENTER.x,
            y: BASE_CENTER.y,
            r0: 0.6,
            r1: 5.2,
            life: 1.1,
            width: 0.035,
            alpha: ev.isBoss ? 0.36 : 0.2,
            tone: ev.isBoss ? 2 : 1,
            ground: true,
            projected: true,
            ease: 2,
          });
          break;
        }

        case 'abilityFlare': {
          if (!Number.isFinite(ev.x) || !Number.isFinite(ev.y)) break;
          const R = clamp(Number.isFinite(ev.radius) && ev.radius > 0 ? ev.radius : 2.3, 0.8, 4.5);
          // flare ground ring (drawn under structures in the ground pass)
          this.spawnRing({ x: ev.x, y: ev.y, r0: R * 0.2, r1: R, life: 0.65, width: 0.075, alpha: 0.72, tone: 0, ground: true, projected: true, ease: 1 });
          // decisive warm-white flash + shock rings, inner crimson ring
          this.spawnRing({ x: ev.x, y: ev.y, z: 0.36, r0: R * 0.25, r1: R * 0.92, life: 0.32, fillRing: true, alpha: 1, ease: 2, glow: 1 });
          this.spawnRing({ x: ev.x, y: ev.y, r0: R * 0.15, r1: R * 1.06, life: 0.52, width: 0.11, alpha: 0.95, tone: 0, projected: true, ease: 1, glow: 0.6 });
          this.spawnRing({ x: ev.x, y: ev.y, r0: R * 0.1, r1: R * 0.78, life: 0.42, delay: 0.08, width: 0.055, alpha: 0.74, tone: 2, projected: true, ease: 1, glow: 0.35 });
          this.spawnSparkBurst(ev.x, ev.y, 0.3, 24, 1.6, 6.0, 0.3, 2.6, 0.018, 0.036, 0.3, 0.6, 0.5);
          const emberN = this.scaledCount(8, 2);
          for (let k = 0; k < emberN; k += 1) {
            const a = this.rng() * TAU;
            const d = R * (0.2 + this.rng() * 0.7);
            this.spawnEmberFx(
              ev.x + Math.cos(a) * d,
              ev.y + Math.sin(a) * d,
              0.1 + this.rng() * 0.3,
              0.016 + this.rng() * 0.016,
              0.7 + this.rng() * 0.7,
              (this.rng() - 0.5) * 0.4,
              (this.rng() - 0.5) * 0.4,
              0.25 + this.rng() * 0.4,
              k % 2 === 0 ? 1 : 0,
            );
          }
          const smokeN = this.scaledCount(4, 1);
          for (let k = 0; k < smokeN; k += 1) {
            const a = (k / smokeN) * TAU + this.rng() * 0.6;
            const sp = 0.5 + this.rng() * 0.8;
            this.spawnSmoke(
              ev.x + Math.cos(a) * R * 0.3,
              ev.y + Math.sin(a) * R * 0.3,
              0.12 + this.rng() * 0.2,
              Math.cos(a) * sp,
              Math.sin(a) * sp,
              0.25 + this.rng() * 0.35,
              0.14,
              0.4 + this.rng() * 0.14,
              0.7 + this.rng() * 0.5,
              0.26 + this.rng() * 0.12,
              k % 2 === 0 ? 1 : 2,
            );
          }
          this.addShake(5.5);
          break;
        }

        case 'abilityOverdrive': {
          // warm-white sweep from the shelter + subtle crimson ring; tower pulses are spawned in update()
          const cx = BASE_CENTER.x;
          const cy = BASE_CENTER.y;
          this.spawnRing({ x: cx, y: cy, r0: 0.4, r1: 5.2, life: 0.75, width: 0.07, alpha: 0.62, tone: 0, ground: true, projected: true, ease: 1 });
          this.spawnRing({ x: cx, y: cy, r0: 0.2, r1: 3.2, life: 0.6, delay: 0.12, width: 0.04, alpha: 0.45, tone: 2, ground: true, projected: true, ease: 1 });
          this.pendingOverdrive = true;
          break;
        }

        case 'waveClear':
        case 'victory':
        case 'defeat':
        default:
          break;
      }
    }
  }

  /* ---------------------------------------------------------------- */
  /* Update                                                            */
  /* ---------------------------------------------------------------- */

  /**
   * Advance all timers / physics by dt (clamped 0..0.05), scan crawling
   * enemies for blood trail stamps, expire pools, rebuild decals if needed.
   * Works with a plain state object and without DOM.
   */
  update(
    dt: number,
    state: Readonly<GameState>,
    proj: Projection,
    _time: number,
    effects: RenderEffects,
  ): void {
    const d = clamp(Number.isFinite(dt) ? dt : 0, 0, MAX_FRAME_DT);
    this.reducedMotion = !!effects?.reducedMotion;
    this.effectsShake = effects ? !!effects.shake : true;
    this.allowShake = this.effectsShake && !this.reducedMotion;
    if (!this.allowShake) this.shake = 0;
    else this.shake = decayShake(this.shake, d);
    this.rebuildCooldown = Math.max(0, this.rebuildCooldown - d);

    const safeProj: Projection | null = proj ?? this.decalProj;

    /* deferred state-driven pulses */
    if (this.pendingRepairAll) {
      this.pendingRepairAll = false;
      if (state) this.spawnRepairPulses(state);
    }
    if (this.pendingOverdrive) {
      this.pendingOverdrive = false;
      if (state) this.spawnOverdrivePulses(state);
    }

    /* decals: pending stamps from events + crawling trail */
    if (this.pendingCount > 0) this.flushPendingStamps(safeProj);
    this.updateCrawlTrails(d, state, safeProj);
    if (this.needsRebuild && this.rebuildCooldown <= 0) this.rebuildDecalLayer(safeProj);

    /* particles */
    for (let i = 0; i < this.pCount; ) {
      const p = this.particles[i];
      p.life -= d;
      if (p.life <= 0) {
        this.removeParticleAt(i);
        continue;
      }
      switch (p.kind) {
        case P_SMOKE:
        case P_DUST: {
          const k = Math.exp(-p.drag * d);
          p.vx *= k;
          p.vy *= k;
          p.x += p.vx * d;
          p.y += p.vy * d;
          if (p.kind === P_SMOKE) {
            p.z += p.vz * d;
            p.vz *= Math.exp(-0.6 * d);
          }
          break;
        }
        case P_EMBER: {
          const k = Math.exp(-p.drag * d);
          p.vx *= k;
          p.vy *= k;
          p.x += p.vx * d;
          p.y += p.vy * d;
          p.z += p.vz * d;
          p.vz += 0.18 * d;
          p.rot += p.vrot * d;
          break;
        }
        case P_DEBRIS: {
          if (!p.rest) {
            p.x += p.vx * d;
            p.y += p.vy * d;
            p.z += p.vz * d;
            p.vz -= 20 * d;
            p.rot += p.vrot * d;
            if (p.z <= 0) {
              p.z = 0;
              if (p.vz < -1.6) {
                p.vz = -p.vz * 0.32;
                p.vx *= 0.5;
                p.vy *= 0.5;
                p.vrot *= 0.5;
              } else {
                p.vz = 0;
                p.vx = 0;
                p.vy = 0;
                p.vrot = 0;
                p.rest = 1;
              }
            }
          }
          break;
        }
        default: {
          // blood droplets & sparks: ballistic with ground kill
          const k = Math.exp(-p.drag * d);
          p.vx *= k;
          p.vy *= k;
          p.x += p.vx * d;
          p.y += p.vy * d;
          p.z += p.vz * d;
          p.vz -= p.grav * d;
          if (p.z <= 0) {
            this.removeParticleAt(i);
            continue;
          }
          break;
        }
      }
      i += 1;
    }

    /* gibs */
    for (let i = 0; i < this.gCount; ) {
      const g = this.gibs[i];
      g.life -= d;
      if (g.life <= 0) {
        this.removeGibAt(i);
        continue;
      }
      const res = integrateGib(g, d);
      if (!g.stamped && (res.landedFirst || g.resting)) {
        g.stamped = true;
        this.queueStamp(DECAL_BLOOD, g.x + (this.rng() - 0.5) * 0.06, g.y + (this.rng() - 0.5) * 0.06, g.size * (1.5 + this.rng() * 0.5), 0.52, this.rng() * TAU);
        // landing specks (kept out of the stamp buffer to respect the decal cap)
        if (!this.reducedMotion) {
          this.spawnDust(g.x, g.y, 0, 0, 0.05, 0.14, 0.28, 0.16);
        }
      }
      if (g.bleed > 0) {
        g.bleed -= d;
        g.dropTimer -= d;
        if (g.dropTimer <= 0 && !g.resting && g.z > 0.06) {
          g.dropTimer = 0.045 + this.rng() * 0.025;
          if (this.pCount < MAX_PARTICLES - 24) {
            const p = this.spawnParticle(P_BLOOD);
            p.x = g.x + (this.rng() - 0.5) * 0.05;
            p.y = g.y + (this.rng() - 0.5) * 0.05;
            p.z = g.z;
            p.vx = g.vx * 0.25 + (this.rng() - 0.5) * 0.5;
            p.vy = g.vy * 0.25 + (this.rng() - 0.5) * 0.5;
            p.vz = (this.rng() - 0.5) * 0.5;
            p.life = p.maxLife = 0.28 + this.rng() * 0.22;
            p.size = p.size2 = 0.026 + this.rng() * 0.022;
            p.grav = 16;
            p.drag = 0.5;
            p.tone = this.bloodTone();
            p.alpha = 0.86;
            p.seed = this.rng() * 1000;
          }
        }
      }
      i += 1;
    }

    /* tracers */
    for (let i = 0; i < this.tCount; ) {
      const tr = this.tracers[i];
      tr.life -= d;
      if (tr.life <= 0) {
        this.removeTracerAt(i);
        continue;
      }
      i += 1;
    }

    /* muzzles */
    for (let i = 0; i < this.mzCount; ) {
      const m = this.muzzles[i];
      m.life -= d;
      if (m.life <= 0) {
        this.removeMuzzleAt(i);
        continue;
      }
      i += 1;
    }

    /* rings */
    for (let i = 0; i < this.rCount; ) {
      const r = this.rings[i];
      if (r.delay > 0) {
        r.delay -= d;
        if (r.delay > 0) {
          i += 1;
          continue;
        }
      }
      r.life -= d;
      if (r.life <= 0) {
        this.removeRingAt(i);
        continue;
      }
      i += 1;
    }

    /* afterimages */
    for (let i = 0; i < this.aCount; ) {
      const a = this.afterimages[i];
      a.life -= d;
      if (a.life <= 0) {
        this.removeAfterimageAt(i);
        continue;
      }
      i += 1;
    }

    /* scorch ember hotspots */
    for (let i = 0; i < this.hotCount; ) {
      const h = this.hotspots[i];
      h.life -= d;
      if (h.life <= 0) {
        this.removeHotspotAt(i);
        continue;
      }
      i += 1;
    }

    if (this.needsRebuild && this.rebuildCooldown <= 0) this.rebuildDecalLayer(safeProj);
  }

  /* ---------------------------------------------------------------- */
  /* Crawling blood trail                                              */
  /* ---------------------------------------------------------------- */

  private updateCrawlTrails(d: number, state: Readonly<GameState> | null | undefined, proj: Projection | null): void {
    this.crawlGen = (this.crawlGen + 1) | 0;
    if (this.crawlGen <= 0) {
      this.crawlGen = 1;
      for (let k = 0; k < this.crawlCount; k += 1) this.crawlPool[k].seen = 0;
    }
    const gen = this.crawlGen;
    const pool = this.crawlPool;
    const enemies = state && Array.isArray(state.enemies) ? state.enemies : null;
    if (enemies) {
      for (let i = 0; i < enemies.length; i += 1) {
        const e = enemies[i];
        if (!e || !e.limbs) continue;
        const crawling =
          e.hp > 0 &&
          e.limbs.leftLeg === false &&
          e.limbs.rightLeg === false &&
          e.moveState !== 'stunned';
        if (!crawling) continue;
        if (!Number.isFinite(e.x) || !Number.isFinite(e.y)) continue;
        let tr: CrawlTrack | null = null;
        for (let k = 0; k < this.crawlCount; k += 1) {
          if (pool[k].id === e.id) {
            tr = pool[k];
            break;
          }
        }
        if (!tr) {
          let slot: CrawlTrack | null = null;
          if (this.crawlCount < MAX_CRAWL_TRACK) {
            slot = pool[this.crawlCount];
            this.crawlCount += 1;
          } else {
            // reuse a stale slot from this frame; if all are live, skip tracking this enemy
            // (avoid churn/overwriting active trackers when more than MAX_CRAWL_TRACK crawl)
            for (let k = 0; k < this.crawlCount; k += 1) {
              if (pool[k].seen !== gen) {
                slot = pool[k];
                break;
              }
            }
          }
          if (!slot) continue;
          slot.id = e.id;
          slot.x = e.x;
          slot.y = e.y;
          slot.timer = 0;
          slot.seen = gen;
          continue;
        }
        tr.seen = gen;
        tr.timer += d;
        const dx = e.x - tr.x;
        const dy = e.y - tr.y;
        const dist = Math.hypot(dx, dy);
        if (crawlStampDue(dist, tr.timer)) {
          // stamp slightly behind the crawler's current position
          const bx = dist > 0.02 ? tr.x + dx * 0.6 : e.x;
          const by = dist > 0.02 ? tr.y + dy * 0.6 : e.y;
          const rot = dist > 0.01 ? Math.atan2(dy, dx) : this.rng() * TAU;
          const radius = 0.13 + this.rng() * 0.05;
          this.addStampDirect(DECAL_SKITTER, bx, by, radius, 0.52, rot, this.makeSeed(), proj);
          tr.x = e.x;
          tr.y = e.y;
          tr.timer = 0;
        } else if (tr.timer > 1.0) {
          // idle crawler: keep timer primed so a new drag mark appears soon after moving
          tr.timer = CRAWL_STAMP_INTERVAL;
        }
      }
    }
    // prune stale trackers in place (swap-remove, no iterator allocation)
    for (let k = 0; k < this.crawlCount; ) {
      if (pool[k].seen !== gen) {
        this.crawlCount -= 1;
        if (k !== this.crawlCount) {
          const tmp = pool[k];
          pool[k] = pool[this.crawlCount];
          pool[this.crawlCount] = tmp;
        }
        continue;
      }
      k += 1;
    }
  }

  /* ---------------------------------------------------------------- */
  /* Decal layer                                                       */
  /* ---------------------------------------------------------------- */

  private clearDecalLayer(): void {
    const ctx = this.decalCtx;
    if (!ctx) return;
    try {
      ctx.save();
      ctx.clearRect(0, 0, Math.max(1, this.viewW), Math.max(1, this.viewH));
      ctx.restore();
    } catch {
      /* ignore */
    }
  }

  private queueStamp(kind: number, x: number, y: number, radius: number, alpha: number, rot: number): void {
    if (!Number.isFinite(x) || !Number.isFinite(y) || !(radius > 0) || !(alpha > 0)) return;
    if (this.pendingCount >= MAX_PENDING_STAMPS) return;
    const s = this.pendingStamps[this.pendingCount];
    this.pendingCount += 1;
    s.kind = kind;
    s.x = x;
    s.y = y;
    s.radius = radius;
    s.rot = Number.isFinite(rot) ? rot : 0;
    s.alpha = clamp01(alpha);
    s.seed = this.makeSeed();
  }

  private makeSeed(): number {
    return (this.rng() * 0x7fffffff) | 0;
  }

  private flushPendingStamps(proj: Projection | null): void {
    const pending = this.pendingStamps;
    for (let i = 0; i < this.pendingCount; i += 1) {
      const s = pending[i];
      this.addStampDirect(s.kind, s.x, s.y, s.radius, s.alpha, s.rot, s.seed, proj);
    }
    this.pendingCount = 0;
  }

  private addStampDirect(
    kind: number,
    x: number,
    y: number,
    radius: number,
    alpha: number,
    rot: number,
    seed: number,
    proj: Projection | null,
  ): void {
    const next = nextDecalSlot(this.stampWrite, this.stampCount);
    const slot = this.stamps[next.index];
    slot.kind = kind;
    slot.x = x;
    slot.y = y;
    slot.radius = radius;
    slot.rot = rot;
    slot.alpha = clamp01(alpha);
    slot.seed = seed | 0;
    this.stampWrite = next.nextWrite;
    this.stampCount = next.count;
    if (next.wrapped) {
      this.needsRebuild = true;
      return;
    }
    if (this.decalCtx && proj && !this.needsRebuild) {
      this.paintStamp(this.decalCtx, proj, slot);
    }
  }

  private rebuildDecalLayer(proj: Projection | null): void {
    this.needsRebuild = false;
    this.rebuildCooldown = DECAL_REBUILD_COOLDOWN;
    this.decalRebuilds += 1;
    const ctx = this.decalCtx;
    if (!ctx || !proj) return;
    ctx.save();
    try {
      ctx.clearRect(0, 0, Math.max(1, this.viewW), Math.max(1, this.viewH));
      this.paintAllStamps(ctx, proj);
    } finally {
      ctx.restore();
    }
  }

  private paintAllStamps(ctx: CanvasRenderingContext2D, proj: Projection): void {
    const n = Math.min(this.stampCount, MAX_DECALS);
    if (n <= 0) return;
    ctx.save();
    try {
      for (let k = 0; k < n; k += 1) {
        // chronological order: oldest → newest
        const idx = (this.stampWrite - n + k + MAX_DECALS * 2) % MAX_DECALS;
        this.paintStamp(ctx, proj, this.stamps[idx]);
      }
    } finally {
      ctx.restore();
    }
  }

  /** Blit persistent decal layer in CSS px (single drawImage, no state change). */
  drawDecals(ctx: CanvasRenderingContext2D): void {
    if (!ctx || !this.decalCanvas || typeof ctx.drawImage !== 'function') return;
    if (!(this.viewW > 0) || !(this.viewH > 0)) return;
    if (!this.decalCtx) return;
    ctx.drawImage(this.decalCanvas, 0, 0, this.viewW, this.viewH);
  }

  private paintStamp(ctx: CanvasRenderingContext2D, proj: Projection, s: DecalStamp): void {
    const px = proj.tilePx;
    if (!(px > 0) || !(s.radius > 0) || !(s.alpha > 0)) return;
    if (!Number.isFinite(s.x) || !Number.isFinite(s.y)) return;
    lcgSeed(s.seed);
    ctx.save();
    try {
      if (s.kind === DECAL_SCORCH) {
        // dark radial burn
        ctx.fillStyle = C_INK;
        this.fillGroundBlob(ctx, proj, s.x, s.y, s.radius, s.alpha * 0.4);
        this.fillGroundBlob(ctx, proj, s.x, s.y, s.radius * 0.72, s.alpha * 0.48);
        this.fillGroundBlob(ctx, proj, s.x, s.y, s.radius * 0.42, s.alpha * 0.52);
        // charred lobes around the rim
        ctx.fillStyle = C_ASH;
        const lobes = 5;
        for (let i = 0; i < lobes; i += 1) {
          const a = (i / lobes) * TAU + lcgNext() * 0.9;
          const d = s.radius * (0.45 + lcgNext() * 0.35);
          this.fillGroundBlob(ctx, proj, s.x + Math.cos(a) * d, s.y + Math.sin(a) * d, s.radius * (0.16 + lcgNext() * 0.14), s.alpha * 0.36);
        }
        // faint crimson ember ring (residual heat in the burn)
        ctx.globalAlpha = clamp01(s.alpha * 0.3);
        ctx.strokeStyle = C_CRIMSON_DIM;
        ctx.lineWidth = Math.max(1, px * 0.03);
        ctx.beginPath();
        traceGroundCircle(ctx, proj, s.x, s.y, s.radius * 0.9, 26);
        ctx.stroke();
        // tiny ash specks
        ctx.fillStyle = C_MID;
        for (let i = 0; i < 6; i += 1) {
          const a = lcgNext() * TAU;
          const d = s.radius * (0.2 + lcgNext() * 0.62);
          ctx.globalAlpha = clamp01(s.alpha * (0.22 + lcgNext() * 0.26));
          ctx.beginPath();
          traceGroundCircle(ctx, proj, s.x + Math.cos(a) * d, s.y + Math.sin(a) * d, s.radius * (0.03 + lcgNext() * 0.035), 8);
          ctx.fill();
        }
      } else if (s.kind === DECAL_SKITTER) {
        // crawling drag smear: dark crimson streaks behind the body (concept: infra-red blood trail)
        const dirX = Math.cos(s.rot);
        const dirY = Math.sin(s.rot);
        const half = s.radius * 1.2;
        const steps = 4;
        for (let i = 0; i < steps; i += 1) {
          const k = (i / (steps - 1)) * 2 - 1; // -1..1
          const off = k * half + (lcgNext() - 0.5) * s.radius * 0.3;
          const perp = (lcgNext() - 0.5) * s.radius * 0.4;
          const cx = s.x + dirX * off - dirY * perp;
          const cy = s.y + dirY * off + dirX * perp;
          const r = s.radius * (0.42 + lcgNext() * 0.28) * (1 - 0.22 * Math.abs(k));
          ctx.fillStyle = BLOOD_COLORS[i % 2 === 0 ? 3 : 2]; // bloodDark / bloodMid
          ctx.globalAlpha = clamp01(s.alpha * (0.7 + lcgNext() * 0.3));
          ctx.beginPath();
          traceGroundCircle(ctx, proj, cx, cy, r, 12);
          ctx.fill();
        }
        // thin side drag streaks
        ctx.fillStyle = BLOOD_COLORS[3];
        for (let i = 0; i < 2; i += 1) {
          const side = i === 0 ? -1 : 1;
          const perp = side * s.radius * (0.48 + lcgNext() * 0.38);
          const cx = s.x - dirY * perp + dirX * (lcgNext() - 0.5) * half;
          const cy = s.y + dirX * perp + dirY * (lcgNext() - 0.5) * half;
          ctx.globalAlpha = clamp01(s.alpha * 0.55);
          ctx.beginPath();
          traceGroundCircle(ctx, proj, cx, cy, s.radius * (0.16 + lcgNext() * 0.1), 9);
          ctx.fill();
        }
      } else {
        // vivid crimson blood splatter: pooled core + layered wet blobs + satellites + droplets
        const mainR = s.radius * (0.42 + lcgNext() * 0.12);
        ctx.fillStyle = BLOOD_COLORS[2]; // bloodMid
        ctx.globalAlpha = clamp01(s.alpha * 0.76);
        this.fillBlobShape(ctx, proj, s.x, s.y, mainR, s.rot, 9);
        ctx.fillStyle = BLOOD_COLORS[0]; // blood
        ctx.globalAlpha = clamp01(s.alpha * 0.66);
        this.fillBlobShape(
          ctx,
          proj,
          s.x + (lcgNext() - 0.5) * mainR * 0.35,
          s.y + (lcgNext() - 0.5) * mainR * 0.35,
          mainR * 0.74,
          s.rot + 0.7,
          8,
        );
        // wet crimson highlight catching the feed light
        ctx.fillStyle = BLOOD_COLORS[1]; // bloodLight
        ctx.globalAlpha = clamp01(s.alpha * 0.52);
        this.fillBlobShape(
          ctx,
          proj,
          s.x + mainR * 0.2 * Math.cos(s.rot + 0.4),
          s.y + mainR * 0.2 * Math.sin(s.rot + 0.4),
          mainR * 0.38,
          s.rot + 0.2,
          6,
        );
        // dark pooled clot core
        ctx.fillStyle = C_BLOOD_INK;
        ctx.globalAlpha = clamp01(s.alpha * 0.56);
        this.fillGroundBlob(ctx, proj, s.x, s.y, mainR * 0.46, clamp01(s.alpha * 0.56));
        const sats = 5 + Math.floor(lcgNext() * 3);
        for (let i = 0; i < sats; i += 1) {
          const a = (i / sats) * TAU + lcgNext() * 0.9;
          const d = s.radius * (0.45 + lcgNext() * 0.42);
          const r = s.radius * (0.14 + lcgNext() * 0.2);
          const pick = lcgNext();
          ctx.fillStyle = BLOOD_COLORS[pick < 0.4 ? 2 : pick < 0.68 ? 0 : pick < 0.86 ? 1 : 3];
          ctx.globalAlpha = clamp01(s.alpha * (0.48 + lcgNext() * 0.28));
          this.fillBlobShape(ctx, proj, s.x + Math.cos(a) * d, s.y + Math.sin(a) * d, r, lcgNext() * TAU, 6);
        }
        const drops = 6 + Math.floor(lcgNext() * 4);
        for (let i = 0; i < drops; i += 1) {
          const a = lcgNext() * TAU;
          const d = s.radius * (0.8 + lcgNext() * 0.75);
          const r = s.radius * (0.035 + lcgNext() * 0.055);
          const pick = lcgNext();
          ctx.fillStyle = pick < 0.45 ? BLOOD_COLORS[0] : pick < 0.75 ? BLOOD_COLORS[2] : BLOOD_COLORS[1];
          ctx.globalAlpha = clamp01(s.alpha * (0.42 + lcgNext() * 0.3));
          ctx.beginPath();
          traceGroundCircle(ctx, proj, s.x + Math.cos(a) * d, s.y + Math.sin(a) * d, r, 7);
          ctx.fill();
        }
      }
    } finally {
      ctx.restore();
    }
  }

  private fillGroundBlob(ctx: CanvasRenderingContext2D, proj: Projection, x: number, y: number, radius: number, alpha: number): void {
    ctx.globalAlpha = clamp01(alpha);
    ctx.beginPath();
    traceGroundCircle(ctx, proj, x, y, radius, 16);
    ctx.fill();
  }

  private fillBlobShape(
    ctx: CanvasRenderingContext2D,
    proj: Projection,
    x: number,
    y: number,
    radius: number,
    rot: number,
    points: number,
  ): void {
    const ex = proj.ex;
    const ey = proj.ey;
    const px = proj.tilePx;
    const ox = proj.originX;
    const oy = proj.originY;
    ctx.beginPath();
    for (let i = 0; i < points; i += 1) {
      const a = rot + (i / points) * TAU;
      const rr = radius * (0.78 + lcgNext() * 0.42);
      const tx = x + Math.cos(a) * rr;
      const ty = y + Math.sin(a) * rr;
      const sx = ox + px * (tx * ex.x + ty * ey.x);
      const sy = oy + px * (tx * ex.y + ty * ey.y);
      if (i === 0) ctx.moveTo(sx, sy);
      else ctx.lineTo(sx, sy);
    }
    ctx.closePath();
    ctx.fill();
  }

  /* ---------------------------------------------------------------- */
  /* Ground layer                                                      */
  /* ---------------------------------------------------------------- */

  /** Dynamic ground layer: residual heat zones, ground rings, scorch embers. */
  drawGround(ctx: CanvasRenderingContext2D, proj: Projection, state: Readonly<GameState>, time: number): void {
    if (!ctx || !proj) return;
    const t = Number.isFinite(time) ? time : 0;
    ctx.save();
    try {
      const zones = state && Array.isArray(state.heatZones) ? state.heatZones : null;
      if (zones) {
        for (let i = 0; i < zones.length; i += 1) {
          const z = zones[i];
          if (z) this.drawHeatZone(ctx, proj, z, t);
        }
      }
      // ground-layer rings (construction pulses, base pulses, flare ground ring, crimson lock/threat pulses)
      if (this.rCount > 0) {
        for (let i = 0; i < this.rCount; i += 1) {
          const r = this.rings[i];
          if (r.ground && r.delay <= 0) this.drawRing(ctx, proj, r, false);
        }
      }
      if (this.hotCount > 0) this.drawScorchEmbers(ctx, proj, t);
    } finally {
      ctx.restore();
    }
  }

  private drawHeatZone(ctx: CanvasRenderingContext2D, proj: Projection, zone: HeatZone, time: number): void {
    const px = proj.tilePx;
    const x = zone.x;
    const y = zone.y;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    const radius = clamp(Number.isFinite(zone.radius) ? zone.radius : 1, 0.2, 6);
    const total = zone.totalDuration > 0.01 ? zone.totalDuration : 1;
    const rem = clamp(Number.isFinite(zone.remaining) ? zone.remaining : 0, 0, total);
    const fade = clamp01(rem / 0.45) * clamp01(0.35 + (total - rem) / 0.25);
    if (fade <= 0.004) return;
    const lvl = clamp(zone.sourceLevel | 0, 1, 4);
    const seedBase = (zone.id | 0) * 131 + 7;
    const pulse = 0.5 + 0.5 * Math.sin(time * (4.4 + lvl * 0.55) + zone.id * 1.7);
    ctx.save();
    try {
      ctx.globalCompositeOperation = 'lighter';
      // stacked projected discs = warm residual-heat haze with a crimson ember core
      ctx.fillStyle = C_COOL;
      ctx.globalAlpha = 0.08 * fade;
      ctx.beginPath();
      traceGroundCircle(ctx, proj, x, y, radius * (1 + 0.035 * pulse), 30);
      ctx.fill();
      ctx.fillStyle = C_HOT;
      ctx.globalAlpha = 0.08 * fade;
      ctx.beginPath();
      traceGroundCircle(ctx, proj, x, y, radius * 0.72 * (1 + 0.045 * pulse), 26);
      ctx.fill();
      ctx.fillStyle = C_CRIMSON;
      ctx.globalAlpha = 0.09 * fade;
      ctx.beginPath();
      traceGroundCircle(ctx, proj, x, y, radius * 0.4 * (1 + 0.07 * pulse), 22);
      ctx.fill();
      // pulsing edge rings: crimson ember ring + warm-white inner ring
      ctx.lineJoin = 'round';
      ctx.strokeStyle = C_CRIMSON;
      ctx.lineWidth = Math.max(1, px * 0.04);
      ctx.globalAlpha = (0.24 + 0.26 * pulse) * fade;
      ctx.beginPath();
      traceGroundCircle(ctx, proj, x, y, radius * (0.92 + 0.06 * pulse), 30);
      ctx.stroke();
      ctx.strokeStyle = C_WHITE;
      ctx.lineWidth = Math.max(0.8, px * 0.024);
      ctx.globalAlpha = (0.16 + 0.2 * pulse) * fade;
      ctx.beginPath();
      traceGroundCircle(ctx, proj, x, y, radius * 0.58 * (1 + 0.08 * pulse), 24);
      ctx.stroke();
      // rising embers (deterministic, no pooled state): crimson + warm white
      const embers = lvl >= 4 ? 7 : 5;
      for (let k = 0; k < embers; k += 1) {
        const h1 = hash01(seedBase, k, 11);
        const h2 = hash01(seedBase, k, 29);
        const h3 = hash01(seedBase, k, 53);
        const ph = (time * (0.32 + 0.3 * h1) + h2) % 1;
        const ang = h3 * TAU + time * (0.25 + 0.2 * h1) * (k & 1 ? 1 : -1);
        const rad = radius * (0.15 + 0.62 * h1);
        const pt = proj.projectInto(this.s0, x + Math.cos(ang) * rad, y + Math.sin(ang) * rad, ph * 0.62 * px);
        const flick = 0.7 + 0.3 * Math.sin(time * 12 + k * 2.1);
        ctx.fillStyle = k % 2 === 0 ? C_CRIMSON : C_WHITE;
        ctx.globalAlpha = clamp01((1 - ph) * fade * (0.45 + 0.55 * h3) * flick);
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, Math.max(0.8, (0.012 + 0.02 * h2) * px), 0, TAU);
        ctx.fill();
      }
    } finally {
      ctx.restore();
    }
  }

  private drawScorchEmbers(ctx: CanvasRenderingContext2D, proj: Projection, time: number): void {
    const px = proj.tilePx;
    ctx.save();
    try {
      ctx.globalCompositeOperation = 'lighter';
      for (let i = 0; i < this.hotCount; i += 1) {
        const h = this.hotspots[i];
        const ratio = clamp01(h.life / h.maxLife);
        const seedBase = (h.seed | 0) + 17;
        for (let k = 0; k < 6; k += 1) {
          const h1 = hash01(seedBase, k, 5);
          const h2 = hash01(seedBase, k, 13);
          const h3 = hash01(seedBase, k, 41);
          const ph = (time * (0.2 + 0.22 * h1) + h2) % 1;
          const ang = h3 * TAU;
          const rad = h.radius * (0.15 + 0.72 * h1);
          const pt = proj.projectInto(this.s0, h.x + Math.cos(ang) * rad, h.y + Math.sin(ang) * rad, ph * 0.42 * px);
          const flick = this.reducedMotion ? 0.8 : 0.55 + 0.45 * Math.sin(time * 17 + k * 2.7 + h.seed);
          ctx.fillStyle = k % 2 === 0 ? C_CRIMSON : C_WHITE;
          ctx.globalAlpha = clamp01(ratio * (1 - ph) * flick * 0.85);
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, Math.max(0.7, (0.012 + 0.014 * h2) * px), 0, TAU);
          ctx.fill();
        }
      }
    } finally {
      ctx.restore();
    }
  }

  /* ---------------------------------------------------------------- */
  /* Air layer                                                         */
  /* ---------------------------------------------------------------- */

  /**
   * Air/foreground layer: afterimages, in-flight grenades, tracers, muzzles,
   * flash cores + shockwave/pulse rings, particles, gibs + optional glow pass.
   */
  drawAir(
    ctx: CanvasRenderingContext2D,
    glowCtx: CanvasRenderingContext2D | null,
    proj: Projection,
    state: Readonly<GameState>,
    time: number,
  ): void {
    if (!ctx || !proj) return;
    const t = Number.isFinite(time) ? time : 0;
    const glow = glowCtx || null;
    const projectiles = state && Array.isArray(state.projectiles) ? state.projectiles : null;

    if (this.aCount > 0) this.drawAfterimages(ctx, glow, proj, t);
    if (projectiles && projectiles.length > 0) this.drawProjectiles(ctx, glow, proj, projectiles, t);
    if (this.tCount > 0) this.drawTracers(ctx, glow, proj);
    if (this.mzCount > 0) this.drawMuzzles(ctx, glow, proj);
    if (this.rCount > 0) this.drawRingsAir(ctx, glow, proj);
    if (this.pCount > 0) this.drawParticles(ctx, glow, proj, t);
    if (this.gCount > 0) this.drawGibs(ctx, glow, proj);
  }

  /**
   * Draws collapsed, folded death poses (FB-14): convulsing heap for the first
   * DEATH_CONVULSE_TIME seconds, then holding/slumping while cooling and fading.
   * Uses the preallocated `this.pose` scratch so nothing is allocated per frame.
   */
  private drawAfterimages(
    ctx: CanvasRenderingContext2D,
    glowCtx: CanvasRenderingContext2D | null,
    proj: Projection,
    _time: number,
  ): void {
    const px = proj.tilePx;
    if (!(px > 0)) return;
    const pose = this.pose;
    for (let i = 0; i < this.aCount; i += 1) {
      const a = this.afterimages[i];
      const age = Math.max(0, a.maxLife - a.life);
      computeDeathPose(
        a.type,
        a.limbsMask,
        a.torn ? 'grenade' : 'pistol',
        a.seed,
        age,
        this.reducedMotion,
        pose,
        a.duration,
      );
      const alpha = pose.alpha;
      if (alpha <= 0.004) continue;

      const sc = px * pose.scale;
      const base = proj.projectInto(this.s0, a.x, a.y, 0);
      const lean = pose.lean;
      const cx = base.x + pose.jitterX * sc;
      const anchorY = base.y + pose.jitterY * sc;

      const lt = pose.torsoLength * sc;
      const tw = pose.torsoWidth * sc;
      const halfW = tw * 0.5;
      const rH = pose.headRadius * sc;
      const tAng = pose.torsoAngle;
      // torso axis (hip → shoulder) and its "down-side" perpendicular
      const ux = lean * Math.sin(tAng);
      const uy = -Math.cos(tAng);
      const dnX = -uy * lean;
      const dnY = ux * lean;
      const hipX = cx - ux * lt * 0.12;
      const hipY = anchorY - tw * 0.52;
      const shX = hipX + ux * lt;
      const shY = hipY + uy * lt;
      const tDir = Math.atan2(uy, ux);

      const hotCol = pose.heat > 0.42 ? C_WHITE : C_COOL_WHITE;
      const coreCol = pose.heat > 0.32 ? C_PURE : null;
      const bodyH = a.radius * 2.2 + 0.2;
      const thick =
        Math.max(2, bodyH * sc * 0.082) *
        (a.type === 'brute' || a.type === 'colossus' ? 1.22 : a.type === 'runner' ? 0.86 : 1);

      ctx.save();
      try {
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';

        // 1) legs under the torso — missing legs are omitted (stump)
        if (pose.hasLeftLeg) {
          this.drawDeathLimb(
            ctx,
            hipX - dnX * halfW * 0.4,
            hipY - dnY * halfW * 0.4,
            pose.leftLegUpper,
            pose.leftLegLower,
            pose.legUpperLen * sc,
            pose.legLowerLen * sc,
            thick,
            alpha,
            hotCol,
            coreCol,
          );
        }
        if (pose.hasRightLeg) {
          this.drawDeathLimb(
            ctx,
            hipX + dnX * halfW * 0.4,
            hipY + dnY * halfW * 0.4,
            pose.rightLegUpper,
            pose.rightLegLower,
            pose.legUpperLen * sc,
            pose.legLowerLen * sc,
            thick,
            alpha,
            hotCol,
            coreCol,
          );
        }

        // 2) collapsed torso polygon: dark outer edge → thermal fill → inner heat
        ctx.globalCompositeOperation = 'source-over';
        ctx.strokeStyle = C_INK;
        ctx.fillStyle = C_INK;
        ctx.globalAlpha = clamp01(alpha * 0.8);
        ctx.lineWidth = 3;
        this.traceDeathTorso(ctx, shX, shY, hipX, hipY, ux, uy, dnX, dnY, halfW, lt, pose.torn);
        ctx.fill();
        ctx.stroke();

        ctx.globalCompositeOperation = 'lighter';
        ctx.fillStyle = hotCol;
        ctx.globalAlpha = clamp01(alpha * 0.68);
        this.traceDeathTorso(ctx, shX, shY, hipX, hipY, ux, uy, dnX, dnY, halfW, lt, pose.torn);
        ctx.fill();

        const midX = hipX + ux * lt * 0.52;
        const midY = hipY + uy * lt * 0.52;
        ctx.fillStyle = C_HOT;
        ctx.globalAlpha = clamp01(alpha * (0.24 + 0.3 * pose.heat));
        ctx.beginPath();
        ctx.ellipse(midX, midY, lt * 0.28, halfW * 0.44, tDir, 0, TAU);
        ctx.fill();

        // crimson blood-matted wound across the collapsed torso (source-over crimson)
        const woundX = midX - dnX * halfW * 0.2;
        const woundY = midY - dnY * halfW * 0.2;
        ctx.globalCompositeOperation = 'source-over';
        ctx.fillStyle = C_CRIMSON_DIM;
        ctx.globalAlpha = clamp01(alpha * 0.72);
        ctx.beginPath();
        ctx.ellipse(woundX, woundY, lt * 0.24, halfW * 0.34, tDir + 0.18, 0, TAU);
        ctx.fill();
        ctx.fillStyle = C_CRIMSON;
        ctx.globalAlpha = clamp01(alpha * (0.5 + 0.22 * pose.heat));
        ctx.beginPath();
        ctx.ellipse(woundX + ux * lt * 0.03, woundY + uy * lt * 0.03, lt * 0.15, halfW * 0.2, tDir + 0.32, 0, TAU);
        ctx.fill();
        ctx.fillStyle = C_BLOOD_INK;
        ctx.globalAlpha = clamp01(alpha * 0.55);
        ctx.beginPath();
        ctx.ellipse(woundX - ux * lt * 0.06, woundY - uy * lt * 0.06, lt * 0.07, halfW * 0.1, tDir + 0.4, 0, TAU);
        ctx.fill();

        if (pose.torn) {
          // torn chest gash: bright crimson slash across the collapsed mass
          ctx.strokeStyle = C_CRIMSON_BRIGHT;
          ctx.globalAlpha = clamp01(alpha * 0.85);
          ctx.lineWidth = Math.max(1.2, thick * 0.4);
          ctx.beginPath();
          ctx.moveTo(shX + ux * lt * 0.12 - dnX * halfW * 0.55, shY + uy * lt * 0.12 - dnY * halfW * 0.55);
          ctx.lineTo(shX + ux * lt * 0.2 + dnX * halfW * 0.15, shY + uy * lt * 0.2 + dnY * halfW * 0.15);
          ctx.lineTo(shX + ux * lt * 0.02 + dnX * halfW * 0.5, shY + uy * lt * 0.02 + dnY * halfW * 0.5);
          ctx.stroke();
        }
        if (a.boss > 0) {
          // colossus: exposed white-hot core cluster inside the heap
          ctx.globalCompositeOperation = 'lighter';
          ctx.fillStyle = C_PURE;
          ctx.globalAlpha = clamp01(alpha * 0.42);
          ctx.beginPath();
          ctx.ellipse(hipX + ux * lt * 0.34, hipY + uy * lt * 0.34, lt * 0.14, halfW * 0.3, tDir, 0, TAU);
          ctx.fill();
        }

        // 3) arms twisted across the torso
        if (pose.hasLeftArm) {
          this.drawDeathLimb(
            ctx,
            shX - dnX * halfW * 0.78,
            shY - dnY * halfW * 0.78,
            pose.leftArmUpper,
            pose.leftArmLower,
            pose.armUpperLen * sc,
            pose.armLowerLen * sc,
            thick * 0.86,
            alpha,
            hotCol,
            coreCol,
          );
        }
        if (pose.hasRightArm) {
          this.drawDeathLimb(
            ctx,
            shX + dnX * halfW * 0.78,
            shY + dnY * halfW * 0.78,
            pose.rightArmUpper,
            pose.rightArmLower,
            pose.armUpperLen * sc,
            pose.armLowerLen * sc,
            thick * 0.86,
            alpha,
            hotCol,
            coreCol,
          );
        }

        // 4) snapped head bent at an abnormal angle off the shoulder
        const neckX = shX + ux * lt * 0.05;
        const neckY = shY + uy * lt * 0.05;
        const hAng = tDir + lean * pose.headAngle;
        const neckLen = rH * 1.05 + tw * 0.08;
        const hx = neckX + Math.cos(hAng) * neckLen;
        const hy = neckY + Math.sin(hAng) * neckLen;
        ctx.globalCompositeOperation = 'source-over';
        ctx.strokeStyle = C_INK;
        ctx.fillStyle = C_INK;
        ctx.globalAlpha = clamp01(alpha * 0.8);
        ctx.lineWidth = thick * 0.9 + 2.6;
        ctx.beginPath();
        ctx.moveTo(neckX, neckY);
        ctx.lineTo(hx, hy);
        ctx.stroke();
        ctx.beginPath();
        ctx.ellipse(hx, hy, rH * 1.06 + 1.6, rH * 0.82 + 1.6, hAng, 0, TAU);
        ctx.fill();

        ctx.globalCompositeOperation = 'lighter';
        ctx.strokeStyle = hotCol;
        ctx.globalAlpha = clamp01(alpha * 0.62);
        ctx.lineWidth = thick * 0.9;
        ctx.beginPath();
        ctx.moveTo(neckX, neckY);
        ctx.lineTo(hx, hy);
        ctx.stroke();
        ctx.fillStyle = hotCol;
        ctx.globalAlpha = clamp01(alpha * 0.76);
        ctx.beginPath();
        ctx.ellipse(hx, hy, rH * 1.06, rH * 0.82, hAng, 0, TAU);
        ctx.fill();
        ctx.fillStyle = C_PURE;
        ctx.globalAlpha = clamp01(alpha * (0.25 + 0.3 * pose.heat));
        ctx.beginPath();
        ctx.arc(hx, hy, rH * 0.44, 0, TAU);
        ctx.fill();
      } finally {
        ctx.restore();
      }

      if (glowCtx) {
        const gx = hipX + ux * lt * 0.48;
        const gy = hipY + uy * lt * 0.48;
        glowCtx.save();
        try {
          glowCtx.globalCompositeOperation = 'lighter';
          glowCtx.fillStyle = hotCol;
          glowCtx.globalAlpha = clamp01(alpha * 0.26);
          glowCtx.beginPath();
          glowCtx.ellipse(gx, gy, lt * 0.78, Math.max(halfW * 1.35, lt * 0.32), tDir, 0, TAU);
          glowCtx.fill();
        } finally {
          glowCtx.restore();
        }
      }
    }
  }

  private traceDeathTorso(
    ctx: CanvasRenderingContext2D,
    shX: number,
    shY: number,
    hipX: number,
    hipY: number,
    ux: number,
    uy: number,
    dnX: number,
    dnY: number,
    halfW: number,
    lt: number,
    torn: boolean,
  ): void {
    const sw = halfW * 0.95;
    const hw = halfW * 0.72;
    ctx.beginPath();
    ctx.moveTo(shX - dnX * sw, shY - dnY * sw);
    ctx.lineTo(shX + dnX * sw, shY + dnY * sw);
    if (torn) {
      // jagged torn flank
      ctx.lineTo(shX + dnX * sw * 0.5 + ux * lt * 0.3, shY + dnY * sw * 0.5 + uy * lt * 0.3);
      ctx.lineTo(shX - dnX * sw * 0.1 + ux * lt * 0.52, shY - dnY * sw * 0.1 + uy * lt * 0.52);
      ctx.lineTo(shX + dnX * sw * 0.4 + ux * lt * 0.7, shY + dnY * sw * 0.4 + uy * lt * 0.7);
    }
    ctx.lineTo(hipX + dnX * hw, hipY + dnY * hw);
    ctx.lineTo(hipX - dnX * hw, hipY - dnY * hw);
    ctx.closePath();
  }

  private drawDeathLimb(
    ctx: CanvasRenderingContext2D,
    ox: number,
    oy: number,
    upper: number,
    lower: number,
    lenU: number,
    lenL: number,
    thick: number,
    alpha: number,
    col: string,
    coreCol: string | null,
  ): void {
    const ex = ox + Math.cos(upper) * lenU;
    const ey = oy + Math.sin(upper) * lenU;
    const fx = ex + Math.cos(lower) * lenL;
    const fy = ey + Math.sin(lower) * lenL;
    // dark outer edge (legibility over terrain / overlapping limbs)
    ctx.globalCompositeOperation = 'source-over';
    ctx.strokeStyle = C_INK;
    ctx.globalAlpha = clamp01(alpha * 0.8);
    ctx.lineWidth = thick + 2.6;
    ctx.beginPath();
    ctx.moveTo(ox, oy);
    ctx.lineTo(ex, ey);
    ctx.lineTo(fx, fy);
    ctx.stroke();
    // folded white-hot thermal limb
    ctx.globalCompositeOperation = 'lighter';
    ctx.strokeStyle = col;
    ctx.globalAlpha = clamp01(alpha * 0.8);
    ctx.lineWidth = thick;
    ctx.beginPath();
    ctx.moveTo(ox, oy);
    ctx.lineTo(ex, ey);
    ctx.lineTo(fx, fy);
    ctx.stroke();
    if (coreCol) {
      ctx.strokeStyle = coreCol;
      ctx.globalAlpha = clamp01(alpha * 0.95);
      ctx.lineWidth = Math.max(1, thick * 0.36);
      ctx.beginPath();
      ctx.moveTo(ox, oy);
      ctx.lineTo(ex, ey);
      ctx.lineTo(fx, fy);
      ctx.stroke();
    }
  }

  private drawProjectiles(
    ctx: CanvasRenderingContext2D,
    glowCtx: CanvasRenderingContext2D | null,
    proj: Projection,
    projectiles: readonly Projectile[],
    time: number,
  ): void {
    const px = proj.tilePx;
    if (!(px > 0)) return;
    ctx.save();
    try {
      for (let i = 0; i < projectiles.length; i += 1) {
        const p = projectiles[i];
        if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
        if (!Number.isFinite(p.fromX) || !Number.isFinite(p.fromY) || !Number.isFinite(p.toX) || !Number.isFinite(p.toY)) continue;
        const dur = p.duration > 0.001 ? p.duration : 0.75;
        const t = clamp01((Number.isFinite(p.elapsed) ? p.elapsed : 0) / dur);
        const dx = p.toX - p.fromX;
        const dy = p.toY - p.fromY;
        const dist = Math.hypot(dx, dy);
        const arc = clamp(0.55 + dist * 0.11, 0.6, 1.2);
        const level = clamp(p.towerLevel | 0, 1, 4);
        const gx = p.x;
        const gy = p.y;
        const zTiles = arc * grenadeArcHeight(t);

        // smoke trail behind the grenade
        ctx.globalCompositeOperation = 'source-over';
        for (let k = 5; k >= 1; k -= 1) {
          const tk = t - k * 0.052;
          if (tk <= 0) continue;
          const tx = lerp(p.fromX, p.toX, tk);
          const ty = lerp(p.fromY, p.toY, tk);
          const tz = arc * grenadeArcHeight(tk);
          const pt = proj.projectInto(this.s0, tx, ty, tz * px);
          ctx.fillStyle = SMOKE_COLORS[k & 3];
          ctx.globalAlpha = (1 - k / 6) * 0.34 * (0.55 + 0.45 * t);
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, Math.max(0.8, (0.028 + 0.02 * k) * px), 0, TAU);
          ctx.fill();
        }
        // hot spark trail
        ctx.globalCompositeOperation = 'lighter';
        for (let k = 3; k >= 1; k -= 1) {
          const tk = t - k * 0.018;
          if (tk <= 0) continue;
          const tx = lerp(p.fromX, p.toX, tk);
          const ty = lerp(p.fromY, p.toY, tk);
          const tz = arc * grenadeArcHeight(tk);
          const pt = proj.projectInto(this.s0, tx, ty, tz * px);
          ctx.fillStyle = k === 1 ? C_PURE : k === 2 ? C_CRIMSON_BRIGHT : C_HOT; // warm fuse with crimson flecks
          ctx.globalAlpha = (1 - k / 4) * 0.7;
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, Math.max(1, (0.04 - k * 0.008) * px), 0, TAU);
          ctx.fill();
        }

        // grenade body + pulsing fuse core
        const pt = proj.projectInto(this.s0, gx, gy, zTiles * px);
        const bx = pt.x;
        const by = pt.y;
        const pulse = 0.75 + 0.25 * Math.sin(time * 26 + p.id * 1.7);
        const baseR = Math.max(2, (0.085 + 0.012 * level) * px);
        ctx.globalCompositeOperation = 'source-over';
        ctx.globalAlpha = 0.95;
        ctx.fillStyle = C_MID;
        ctx.beginPath();
        ctx.ellipse(bx, by, baseR, baseR * 0.72, t * 8 + p.id, 0, TAU);
        ctx.fill();
        ctx.globalCompositeOperation = 'lighter';
        ctx.fillStyle = C_HOT;
        ctx.globalAlpha = 0.88;
        ctx.beginPath();
        ctx.arc(bx, by, baseR * 0.62, 0, TAU);
        ctx.fill();
        ctx.fillStyle = C_PURE;
        ctx.globalAlpha = clamp01(0.68 + 0.32 * pulse);
        ctx.beginPath();
        ctx.arc(bx, by, baseR * (0.32 + 0.1 * pulse), 0, TAU);
        ctx.fill();
        // orbiting crimson fuse spark
        const oa = time * 18 + p.id;
        ctx.fillStyle = C_CRIMSON_BRIGHT;
        ctx.globalAlpha = 0.85 * pulse;
        ctx.beginPath();
        ctx.arc(bx + Math.cos(oa) * baseR * 1.15, by + Math.sin(oa) * baseR * 0.62, Math.max(0.8, baseR * 0.16), 0, TAU);
        ctx.fill();

        if (glowCtx) {
          glowCtx.save();
          try {
            glowCtx.globalCompositeOperation = 'lighter';
            glowCtx.fillStyle = C_WHITE;
            glowCtx.globalAlpha = 0.7 * pulse;
            glowCtx.beginPath();
            glowCtx.arc(bx, by, baseR * 2.6, 0, TAU);
            glowCtx.fill();
          } finally {
            glowCtx.restore();
          }
        }
      }
    } finally {
      ctx.restore();
    }
  }

  private drawTracers(ctx: CanvasRenderingContext2D, glowCtx: CanvasRenderingContext2D | null, proj: Projection): void {
    const px = proj.tilePx;
    if (!(px > 0)) return;
    ctx.save();
    try {
      ctx.globalCompositeOperation = 'lighter';
      ctx.lineCap = 'round';
      for (let i = 0; i < this.tCount; i += 1) {
        const tr = this.tracers[i];
        const ratio = clamp01(tr.life / tr.maxLife);
        const alpha = clamp01(tr.alpha * (0.22 + 0.78 * ratio));
        if (alpha <= 0.004) continue;
        const p0 = proj.projectInto(this.s0, tr.x0, tr.y0, tr.z0 * px);
        const x0 = p0.x;
        const y0 = p0.y;
        const p1 = proj.projectInto(this.s1, tr.x1, tr.y1, tr.z1 * px);
        const x1 = p1.x;
        const y1 = p1.y;
        const w = Math.max(0.8, tr.width * px * (0.55 + 0.45 * ratio));
        ctx.strokeStyle = tr.tone === 1 ? C_SOFT : C_WHITE;
        ctx.globalAlpha = alpha;
        ctx.lineWidth = w;
        ctx.beginPath();
        ctx.moveTo(x0, y0);
        ctx.lineTo(x1, y1);
        ctx.stroke();
        if (tr.bright > 0.05) {
          // soft halo stroke for pistol / defender rounds
          ctx.globalAlpha = clamp01(alpha * (0.25 + 0.3 * tr.bright));
          ctx.lineWidth = w * 2.6;
          ctx.beginPath();
          ctx.moveTo(x0, y0);
          ctx.lineTo(x1, y1);
          ctx.stroke();
        }
        if (glowCtx && tr.glow > 0) {
          glowCtx.save();
          try {
            glowCtx.globalCompositeOperation = 'lighter';
            glowCtx.globalAlpha = clamp01(alpha * tr.glow * 2.2);
            glowCtx.strokeStyle = C_WHITE;
            glowCtx.lineWidth = Math.max(1.5, w * 2.2);
            glowCtx.lineCap = 'round';
            glowCtx.beginPath();
            glowCtx.moveTo(x0, y0);
            glowCtx.lineTo(x1, y1);
            glowCtx.stroke();
          } finally {
            glowCtx.restore();
          }
        }
      }
    } finally {
      ctx.restore();
    }
  }

  private drawMuzzles(ctx: CanvasRenderingContext2D, glowCtx: CanvasRenderingContext2D | null, proj: Projection): void {
    const px = proj.tilePx;
    if (!(px > 0)) return;
    ctx.save();
    try {
      ctx.globalCompositeOperation = 'lighter';
      ctx.lineCap = 'round';
      for (let i = 0; i < this.mzCount; i += 1) {
        const m = this.muzzles[i];
        const ratio = clamp01(m.life / m.maxLife);
        const alpha = clamp01(m.alpha * Math.pow(ratio, 1.3));
        if (alpha <= 0.004) continue;
        const p0 = proj.projectInto(this.s0, m.x, m.y, m.z * px);
        const ox = p0.x;
        const oy = p0.y;
        const p1 = proj.projectInto(this.s1, m.x + Math.cos(m.angle), m.y + Math.sin(m.angle), m.z * px);
        let dx = p1.x - ox;
        let dy = p1.y - oy;
        const len = Math.hypot(dx, dy) || 1;
        dx /= len;
        dy /= len;
        const nx = -dy;
        const ny = dx;
        const grow = 0.75 + 0.45 * (1 - ratio);
        const L = m.length * px * grow;
        const W = Math.max(1.2, m.width * px);
        ctx.strokeStyle = C_WHITE;
        ctx.fillStyle = C_WHITE;
        // primary warm-white flame tongue
        ctx.globalAlpha = alpha;
        ctx.lineWidth = W;
        ctx.beginPath();
        ctx.moveTo(ox - dx * L * 0.08, oy - dy * L * 0.08);
        ctx.lineTo(ox + dx * L, oy + dy * L);
        ctx.stroke();
        // crimson side flares framing the warm-white core (no yellow/orange)
        ctx.strokeStyle = C_CRIMSON;
        ctx.globalAlpha = alpha * 0.66;
        ctx.lineWidth = W * 0.55;
        ctx.beginPath();
        ctx.moveTo(ox, oy);
        ctx.lineTo(ox + dx * L * 0.45 + nx * W * 1.45, oy + dy * L * 0.45 + ny * W * 1.45);
        ctx.moveTo(ox, oy);
        ctx.lineTo(ox + dx * L * 0.45 - nx * W * 1.45, oy + dy * L * 0.45 - ny * W * 1.45);
        ctx.stroke();
        // pure-white flame core dot
        ctx.fillStyle = C_PURE;
        ctx.globalAlpha = alpha;
        ctx.beginPath();
        ctx.arc(ox, oy, Math.max(1, W * 0.85), 0, TAU);
        ctx.fill();
        if (glowCtx && m.glow > 0) {
          glowCtx.save();
          try {
            glowCtx.globalCompositeOperation = 'lighter';
            glowCtx.fillStyle = C_WHITE;
            glowCtx.globalAlpha = clamp01(alpha * (0.4 + m.glow * 2.2));
            glowCtx.beginPath();
            glowCtx.arc(ox + dx * L * 0.3, oy + dy * L * 0.3, Math.max(2, L * 0.42 + W), 0, TAU);
            glowCtx.fill();
          } finally {
            glowCtx.restore();
          }
        }
      }
    } finally {
      ctx.restore();
    }
  }

  private drawRingsAir(ctx: CanvasRenderingContext2D, glowCtx: CanvasRenderingContext2D | null, proj: Projection): void {
    ctx.save();
    try {
      // flash cores first, then outline rings on top
      for (let pass = 0; pass < 2; pass += 1) {
        const wantFill = pass === 0;
        for (let i = 0; i < this.rCount; i += 1) {
          const r = this.rings[i];
          if (r.ground || r.delay > 0) continue;
          if (r.fillRing !== wantFill) continue;
          this.drawRing(ctx, proj, r, false);
        }
      }
    } finally {
      ctx.restore();
    }
    if (glowCtx) {
      glowCtx.save();
      try {
        for (let i = 0; i < this.rCount; i += 1) {
          const r = this.rings[i];
          if (r.ground || r.delay > 0 || r.glow <= 0) continue;
          this.drawRing(glowCtx, proj, r, true);
        }
      } finally {
        glowCtx.restore();
      }
    }
  }

  private drawRing(ctx: CanvasRenderingContext2D, proj: Projection, r: RingFx, glowPass: boolean): void {
    if (r.delay > 0) return;
    const px = proj.tilePx;
    if (!(px > 0)) return;
    const t = clamp01(1 - r.life / r.maxLife);
    const ratio = clamp01(r.life / r.maxLife);
    const rad = Math.max(0.001, lerp(r.r0, r.r1, applyEase(r.ease, t)));
    const color = ringColor(r.tone);

    if (r.fillRing) {
      const pt = proj.projectInto(this.s0, r.x, r.y, r.z * px);
      const R = rad * px;
      if (!(R > 0.05)) return;
      ctx.save();
      try {
        ctx.globalCompositeOperation = 'lighter';
        ctx.fillStyle = color;
        if (glowPass) {
          ctx.globalAlpha = clamp01(r.alpha * ratio * (r.glow > 0 ? r.glow : 0.6));
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, R * 1.35, 0, TAU);
          ctx.fill();
        } else {
          const a = clamp01(r.alpha * Math.pow(ratio, 1.6));
          ctx.globalAlpha = a * 0.2;
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, R, 0, TAU);
          ctx.fill();
          ctx.fillStyle = C_HOT;
          ctx.globalAlpha = a * 0.45;
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, R * 0.62, 0, TAU);
          ctx.fill();
          ctx.fillStyle = C_PURE;
          ctx.globalAlpha = a * 0.95;
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, R * 0.34, 0, TAU);
          ctx.fill();
        }
      } finally {
        ctx.restore();
      }
      return;
    }

    if (glowPass && r.glow <= 0) return;
    const alpha = clamp01(r.alpha * Math.pow(ratio, 1.15) * Math.min(1, t * 14 + 0.12));
    if (alpha <= 0.004) return;
    const widthPx = Math.max(0.8, r.width * px * (0.45 + 0.55 * ratio));
    ctx.save();
    try {
      if (r.projected) {
        if (glowPass) {
          ctx.globalCompositeOperation = 'lighter';
          ctx.globalAlpha = clamp01(alpha * r.glow * 0.6);
          ctx.strokeStyle = color;
          ctx.lineWidth = widthPx * 3.2;
          ctx.lineJoin = 'round';
          ctx.beginPath();
          traceGroundCircle(ctx, proj, r.x, r.y, rad, 32);
          ctx.stroke();
        } else {
          if (r.softFill) {
            ctx.fillStyle = color;
            ctx.globalAlpha = alpha * 0.06;
            ctx.beginPath();
            traceGroundCircle(ctx, proj, r.x, r.y, rad, 32);
            ctx.fill();
          }
          ctx.globalAlpha = alpha;
          ctx.strokeStyle = color;
          ctx.lineWidth = widthPx;
          ctx.lineJoin = 'round';
          ctx.beginPath();
          traceGroundCircle(ctx, proj, r.x, r.y, rad, 32);
          ctx.stroke();
          if (r.tone === 0 && r.width >= 0.065) {
            // hot inner edge for thick warm-white shockwaves
            ctx.globalAlpha = alpha * 0.5;
            ctx.strokeStyle = C_PURE;
            ctx.lineWidth = Math.max(0.6, widthPx * 0.38);
            ctx.beginPath();
            traceGroundCircle(ctx, proj, r.x, r.y, rad, 32);
            ctx.stroke();
          }
        }
      } else {
        const pt = proj.projectInto(this.s0, r.x, r.y, r.z * px);
        const R = rad * px;
        if (glowPass) {
          ctx.globalCompositeOperation = 'lighter';
          ctx.globalAlpha = clamp01(alpha * r.glow * 0.55);
          ctx.strokeStyle = color;
          ctx.lineWidth = widthPx * 3;
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, R, 0, TAU);
          ctx.stroke();
        } else {
          ctx.globalAlpha = alpha;
          ctx.strokeStyle = color;
          ctx.lineWidth = widthPx;
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, R, 0, TAU);
          ctx.stroke();
        }
      }
    } finally {
      ctx.restore();
    }
  }

  private drawParticles(
    ctx: CanvasRenderingContext2D,
    glowCtx: CanvasRenderingContext2D | null,
    proj: Projection,
    time: number,
  ): void {
    const px = proj.tilePx;
    if (!(px > 0)) return;

    /* pass A: source-over (blood, smoke, dust, debris) */
    ctx.save();
    try {
      ctx.globalCompositeOperation = 'source-over';
      for (let i = 0; i < this.pCount; i += 1) {
        const p = this.particles[i];
        const ratio = clamp01(p.life / p.maxLife);
        const t = 1 - ratio;
        switch (p.kind) {
          case P_BLOOD: {
            const pt = proj.projectInto(this.s0, p.x, p.y, (p.z > 0 ? p.z : 0) * px);
            ctx.fillStyle = BLOOD_COLORS[p.tone & 3];
            ctx.globalAlpha = clamp01(p.alpha * Math.min(1, ratio * 1.6));
            ctx.beginPath();
            ctx.arc(pt.x, pt.y, Math.max(0.5, p.size * px * (0.55 + 0.45 * ratio)), 0, TAU);
            ctx.fill();
            break;
          }
          case P_SMOKE: {
            const pt = proj.projectInto(this.s0, p.x, p.y, (p.z > 0 ? p.z : 0) * px);
            const env = t < 0.2 ? t / 0.2 : (1 - t) / 0.8;
            ctx.fillStyle = SMOKE_COLORS[p.tone & 3];
            ctx.globalAlpha = clamp01(p.alpha * env);
            ctx.beginPath();
            ctx.arc(pt.x, pt.y, Math.max(0.5, lerp(p.size, p.size2, t) * px), 0, TAU);
            ctx.fill();
            break;
          }
          case P_DUST: {
            const pt = proj.projectInto(this.s0, p.x, p.y, 0);
            const env = t < 0.2 ? t / 0.2 : (1 - t) / 0.8;
            ctx.fillStyle = SMOKE_COLORS[p.tone & 3];
            ctx.globalAlpha = clamp01(p.alpha * env);
            const rr = Math.max(0.5, lerp(p.size, p.size2, t) * px);
            ctx.beginPath();
            ctx.ellipse(pt.x, pt.y, rr * 1.15, rr * 0.62, 0, 0, TAU);
            ctx.fill();
            break;
          }
          case P_DEBRIS: {
            const pt = proj.projectInto(this.s0, p.x, p.y, (p.z > 0 ? p.z : 0) * px);
            const size = Math.max(0.8, p.size * px);
            const cs = Math.cos(p.rot);
            const sn = Math.sin(p.rot);
            ctx.fillStyle = debrisColor(p.tone);
            ctx.globalAlpha = clamp01(p.alpha * Math.min(1, ratio * 3));
            ctx.beginPath();
            ctx.moveTo(pt.x + cs * size * 1.4, pt.y + sn * size * 1.4);
            ctx.lineTo(pt.x - sn * size * 0.7, pt.y + cs * size * 0.7);
            ctx.lineTo(pt.x - cs * size * 1.1, pt.y - sn * size * 1.1);
            ctx.lineTo(pt.x + sn * size * 0.6, pt.y - cs * size * 0.6);
            ctx.closePath();
            ctx.fill();
            break;
          }
          default:
            break;
        }
      }
    } finally {
      ctx.restore();
    }

    /* pass B: additive (sparks, embers) */
    ctx.save();
    try {
      ctx.globalCompositeOperation = 'lighter';
      ctx.lineCap = 'round';
      for (let i = 0; i < this.pCount; i += 1) {
        const p = this.particles[i];
        if (p.kind !== P_SPARK && p.kind !== P_EMBER) continue;
        const ratio = clamp01(p.life / p.maxLife);
        const pt = proj.projectInto(this.s0, p.x, p.y, (p.z > 0 ? p.z : 0) * px);
        if (p.kind === P_SPARK) {
          const back = proj.projectInto(
            this.s1,
            p.x - p.vx * 0.028,
            p.y - p.vy * 0.028,
            Math.max(0, p.z - p.vz * 0.028) * px,
          );
          ctx.strokeStyle = sparkColor(p.tone);
          ctx.globalAlpha = clamp01(p.alpha * Math.pow(ratio, 0.75));
          ctx.lineWidth = Math.max(0.8, p.size * px);
          ctx.beginPath();
          ctx.moveTo(back.x, back.y);
          ctx.lineTo(pt.x, pt.y);
          ctx.stroke();
        } else {
          const flick = this.reducedMotion ? 0.85 : 0.62 + 0.38 * Math.sin(time * 21 + p.seed * 31);
          ctx.fillStyle = emberColor(p.tone);
          ctx.globalAlpha = clamp01(p.alpha * Math.pow(ratio, 0.9) * flick);
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, Math.max(0.8, p.size * px), 0, TAU);
          ctx.fill();
        }
      }
    } finally {
      ctx.restore();
    }

    /* glow pass */
    if (glowCtx) {
      glowCtx.save();
      try {
        glowCtx.globalCompositeOperation = 'lighter';
        for (let i = 0; i < this.pCount; i += 1) {
          const p = this.particles[i];
          if (p.kind !== P_SPARK && p.kind !== P_EMBER) continue;
          const ratio = clamp01(p.life / p.maxLife);
          const pt = proj.projectInto(this.s0, p.x, p.y, (p.z > 0 ? p.z : 0) * px);
          glowCtx.fillStyle = glowParticleColor(p.tone, p.kind === P_EMBER);
          glowCtx.globalAlpha = clamp01(p.alpha * ratio * (p.kind === P_SPARK ? 0.55 : 0.5));
          glowCtx.beginPath();
          glowCtx.arc(pt.x, pt.y, Math.max(1.6, p.size * px * 2.6), 0, TAU);
          glowCtx.fill();
        }
      } finally {
        glowCtx.restore();
      }
    }
  }

  private drawGibs(ctx: CanvasRenderingContext2D, glowCtx: CanvasRenderingContext2D | null, proj: Projection): void {
    const px = proj.tilePx;
    if (!(px > 0)) return;
    ctx.save();
    try {
      ctx.globalCompositeOperation = 'lighter';
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      for (let i = 0; i < this.gCount; i += 1) {
        const g = this.gibs[i];
        const ratio = clamp01(g.life / g.maxLife);
        const fadeOut = clamp01(g.life / 0.55);
        const heat = clamp01(0.3 + 0.7 * ratio);
        const alpha = clamp01((0.45 + 0.55 * heat) * Math.min(1, g.life / 0.15) * fadeOut);
        if (alpha <= 0.004) continue;
        const pt = proj.projectInto(this.s0, g.x, g.y, Math.max(0, g.z) * px);
        const x = pt.x;
        const y = pt.y;
        const s = Math.max(3, g.size * px);
        const colOuter = heat > 0.55 ? C_WHITE : C_COOL_WHITE;
        // vivid crimson bleed at the severed stump (crimson rim + dark clot core)
        const rootX = x - Math.cos(g.rot) * s * 0.42;
        const rootY = y - Math.sin(g.rot) * s * 0.42;
        ctx.globalCompositeOperation = 'source-over';
        ctx.fillStyle = BLOOD_COLORS[1]; // bloodLight crimson
        ctx.globalAlpha = clamp01(alpha * 0.85);
        ctx.beginPath();
        ctx.arc(rootX, rootY, Math.max(1.4, s * 0.26), 0, TAU);
        ctx.fill();
        ctx.fillStyle = C_BLOOD_INK;
        ctx.globalAlpha = clamp01(alpha * 0.72);
        ctx.beginPath();
        ctx.arc(rootX, rootY, Math.max(0.7, s * 0.13), 0, TAU);
        ctx.fill();
        // hot white flesh layers (additive)
        ctx.globalCompositeOperation = 'lighter';
        ctx.strokeStyle = colOuter;
        ctx.globalAlpha = alpha * 0.42;
        this.strokeGibShape(ctx, x, y, s, g.rot, g.shape, s * 0.36);
        // hot mid layer
        ctx.strokeStyle = C_HOT;
        ctx.globalAlpha = alpha * 0.7;
        this.strokeGibShape(ctx, x, y, s, g.rot, g.shape, s * 0.2);
        // white-hot bone core
        ctx.strokeStyle = C_PURE;
        ctx.globalAlpha = alpha * 0.95;
        this.strokeGibShape(ctx, x, y, s, g.rot, g.shape, Math.max(0.9, s * 0.085));
        if (glowCtx) {
          glowCtx.save();
          try {
            glowCtx.globalCompositeOperation = 'lighter';
            glowCtx.fillStyle = C_HOT;
            glowCtx.globalAlpha = alpha * 0.5;
            glowCtx.beginPath();
            glowCtx.arc(x, y, Math.max(2.5, s * 0.72), 0, TAU);
            glowCtx.fill();
          } finally {
            glowCtx.restore();
          }
        }
      }
    } finally {
      ctx.restore();
    }
  }

  private strokeGibShape(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    s: number,
    rot: number,
    shape: number,
    lw: number,
  ): void {
    ctx.lineWidth = lw;
    ctx.beginPath();
    if (shape === 0) {
      // arm: upper arm + forearm bent at the elbow
      const ex = x + Math.cos(rot) * s * 0.95;
      const ey = y + Math.sin(rot) * s * 0.95;
      ctx.moveTo(x - Math.cos(rot) * s * 0.45, y - Math.sin(rot) * s * 0.45);
      ctx.lineTo(ex, ey);
      ctx.lineTo(ex + Math.cos(rot + 1.15) * s * 0.8, ey + Math.sin(rot + 1.15) * s * 0.8);
    } else {
      // leg: thigh + shin bent at the knee
      const kx = x + Math.cos(rot) * s * 1.05;
      const ky = y + Math.sin(rot) * s * 1.05;
      ctx.moveTo(x - Math.cos(rot) * s * 0.5, y - Math.sin(rot) * s * 0.5);
      ctx.lineTo(kx, ky);
      ctx.lineTo(kx + Math.cos(rot - 0.85) * s * 0.95, ky + Math.sin(rot - 0.85) * s * 0.95);
    }
    ctx.stroke();
  }

  /* ---------------------------------------------------------------- */
  /* Camera shake                                                      */
  /* ---------------------------------------------------------------- */

  /** Camera shake offset in CSS px (deterministic in time); {0,0} when motion is reduced. */
  getShakeOffset(time: number): { x: number; y: number } {
    const out = this.shakeScratch;
    out.x = 0;
    out.y = 0;
    if (!this.allowShake || this.reducedMotion) return out;
    const amp = shakeEnvelope(this.shake);
    if (amp <= 0) return out;
    const t = Number.isFinite(time) ? time : 0;
    out.x = (Math.sin(t * 53.1 + 1.3) * 0.62 + Math.sin(t * 31.7 + 0.4) * 0.38) * amp;
    out.y = (Math.cos(t * 47.3 + 0.7) * 0.62 + Math.sin(t * 37.9 + 2.1) * 0.38) * amp * 0.85;
    return out;
  }

  shakeIntensity(): number {
    return this.allowShake && !this.reducedMotion ? shakeEnvelope(this.shake) : 0;
  }

  private addShake(amount: number): void {
    if (!Number.isFinite(amount) || amount <= 0) return;
    // Accumulate even if shake was disabled on the previous frame: update() zeroes it
    // whenever effects.shake / reducedMotion disallow it (and shakeIntensity/getShakeOffset
    // stay gated), so events drained on the first frame after re-enabling shake are kept.
    this.shake = Math.min(MAX_SHAKE_PX * 1.25, this.shake + amount);
  }

  /* ---------------------------------------------------------------- */
  /* Spawn helpers (allocation-free except event-driven rings/stamps)  */
  /* ---------------------------------------------------------------- */

  private finite4(a: number, b: number, c: number, d: number): boolean {
    return Number.isFinite(a) && Number.isFinite(b) && Number.isFinite(c) && Number.isFinite(d);
  }

  private scaledCount(base: number, min: number): number {
    const n = Math.max(0, Math.round(base));
    if (!this.reducedMotion) return n;
    return Math.max(min, Math.round(n * 0.45));
  }

  private bloodTone(): number {
    const r = this.rng();
    if (r < 0.34) return 0; // blood
    if (r < 0.6) return 2; // bloodMid
    if (r < 0.84) return 1; // bloodLight
    return 3; // bloodDark
  }

  private allocParticle(): Particle {
    const idx = this.pCount < MAX_PARTICLES ? this.pCount++ : this.pOverflow++ % MAX_PARTICLES;
    const p = this.particles[idx];
    p.kind = P_SPARK;
    p.x = 0;
    p.y = 0;
    p.z = 0;
    p.vx = 0;
    p.vy = 0;
    p.vz = 0;
    p.life = 1;
    p.maxLife = 1;
    p.size = 0.04;
    p.size2 = 0.04;
    p.grav = 0;
    p.drag = 0;
    p.rot = 0;
    p.vrot = 0;
    p.tone = 0;
    p.seed = 0;
    p.alpha = 1;
    p.rest = 0;
    return p;
  }

  private spawnParticle(kind: number): Particle {
    const p = this.allocParticle();
    p.kind = kind;
    return p;
  }

  private spawnBloodBurst(
    x: number,
    y: number,
    z: number,
    count: number,
    speedMin: number,
    speedMax: number,
    upMin: number,
    upMax: number,
    sizeMin: number,
    sizeMax: number,
    lifeMin: number,
    lifeMax: number,
  ): void {
    for (let i = 0; i < count; i += 1) {
      const a = this.rng() * TAU;
      const sp = lerp(speedMin, speedMax, this.rng());
      const p = this.spawnParticle(P_BLOOD);
      p.x = x + (this.rng() - 0.5) * 0.08;
      p.y = y + (this.rng() - 0.5) * 0.08;
      p.z = z + (this.rng() - 0.5) * 0.08;
      p.vx = Math.cos(a) * sp;
      p.vy = Math.sin(a) * sp;
      p.vz = lerp(upMin, upMax, this.rng());
      p.life = p.maxLife = lerp(lifeMin, lifeMax, this.rng());
      p.size = p.size2 = lerp(sizeMin, sizeMax, this.rng());
      p.grav = 16;
      p.drag = 0.55;
      p.tone = this.bloodTone();
      p.alpha = 0.92;
      p.seed = this.rng() * 1000;
    }
  }

  private spawnSparkBurst(
    x: number,
    y: number,
    z: number,
    count: number,
    speedMin: number,
    speedMax: number,
    upMin: number,
    upMax: number,
    sizeMin: number,
    sizeMax: number,
    lifeMin: number,
    lifeMax: number,
    crimsonShare: number = 0,
  ): void {
    for (let i = 0; i < count; i += 1) {
      const a = this.rng() * TAU;
      const sp = lerp(speedMin, speedMax, this.rng());
      const p = this.spawnParticle(P_SPARK);
      p.x = x;
      p.y = y;
      p.z = z;
      p.vx = Math.cos(a) * sp;
      p.vy = Math.sin(a) * sp;
      p.vz = lerp(upMin, upMax, this.rng());
      p.life = p.maxLife = lerp(lifeMin, lifeMax, this.rng());
      p.size = p.size2 = lerp(sizeMin, sizeMax, this.rng());
      p.grav = 9.5;
      p.drag = 0.9;
      // tone 0 warm white, 2 crimson, 3 bright crimson (concept: crimson sparks/embers)
      p.tone = crimsonShare > 0 && this.rng() < crimsonShare ? (this.rng() < 0.6 ? 2 : 3) : 0;
      p.alpha = 0.95;
      p.seed = this.rng() * 1000;
    }
  }

  private spawnDebrisBurst(
    x: number,
    y: number,
    zBase: number,
    count: number,
    speedMin: number,
    speedMax: number,
    upMin: number,
    upMax: number,
    sizeMin: number,
    sizeMax: number,
    lifeMin: number,
    lifeMax: number,
    crimsonShare: number = 0,
  ): void {
    for (let i = 0; i < count; i += 1) {
      const a = this.rng() * TAU;
      const sp = lerp(speedMin, speedMax, this.rng());
      const p = this.spawnParticle(P_DEBRIS);
      p.x = x + (this.rng() - 0.5) * 0.16;
      p.y = y + (this.rng() - 0.5) * 0.16;
      p.z = zBase + this.rng() * 0.18;
      p.vx = Math.cos(a) * sp;
      p.vy = Math.sin(a) * sp;
      p.vz = lerp(upMin, upMax, this.rng());
      p.life = p.maxLife = lerp(lifeMin, lifeMax, this.rng());
      p.size = p.size2 = lerp(sizeMin, sizeMax, this.rng());
      p.grav = 20;
      p.drag = 0.2;
      p.rot = this.rng() * TAU;
      p.vrot = (this.rng() - 0.5) * 20;
      // tone 0..3 neutral gray fragments, 4 = crimson-hot fragment (explosions)
      p.tone = crimsonShare > 0 && this.rng() < crimsonShare ? 4 : Math.floor(this.rng() * 4);
      p.alpha = 0.95;
      p.seed = this.rng() * 1000;
      p.rest = 0;
    }
  }

  private spawnSmoke(
    x: number,
    y: number,
    z: number,
    vx: number,
    vy: number,
    vz: number,
    size: number,
    size2: number,
    life: number,
    alpha: number,
    tone: number = -1,
  ): void {
    const p = this.spawnParticle(P_SMOKE);
    p.x = x;
    p.y = y;
    p.z = z;
    p.vx = vx;
    p.vy = vy;
    p.vz = vz;
    p.life = p.maxLife = Math.max(0.05, life);
    p.size = size;
    p.size2 = size2;
    p.drag = 1.1;
    p.tone = tone >= 0 ? tone & 3 : Math.floor(this.rng() * 4);
    p.alpha = alpha;
    p.seed = this.rng() * 1000;
  }

  private spawnDust(
    x: number,
    y: number,
    vx: number,
    vy: number,
    size: number,
    size2: number,
    life: number,
    alpha: number,
    tone: number = -1,
  ): void {
    const p = this.spawnParticle(P_DUST);
    p.x = x;
    p.y = y;
    p.z = 0.02;
    p.vx = vx;
    p.vy = vy;
    p.vz = 0;
    p.life = p.maxLife = Math.max(0.05, life);
    p.size = size;
    p.size2 = size2;
    p.drag = 2.0;
    p.tone = tone >= 0 ? tone & 3 : Math.floor(this.rng() * 4);
    p.alpha = alpha;
    p.seed = this.rng() * 1000;
  }

  private spawnEmberFx(
    x: number,
    y: number,
    z: number,
    size: number,
    life: number,
    vx: number,
    vy: number,
    vz: number,
    tone: number,
  ): void {
    const p = this.spawnParticle(P_EMBER);
    p.x = x;
    p.y = y;
    p.z = z;
    p.vx = vx;
    p.vy = vy;
    p.vz = vz;
    p.life = p.maxLife = Math.max(0.05, life);
    p.size = size;
    p.size2 = size;
    p.drag = 1.3;
    p.tone = tone;
    p.alpha = 0.9;
    p.seed = this.rng() * 1000;
    p.vrot = (this.rng() - 0.5) * 2;
  }

  private spawnSparkRising(x: number, y: number, zBase: number, size: number, life: number): void {
    const a = this.rng() * TAU;
    const sp = 0.2 + this.rng() * 0.7;
    const p = this.spawnParticle(P_SPARK);
    p.x = x;
    p.y = y;
    p.z = zBase + this.rng() * 0.12;
    p.vx = Math.cos(a) * sp;
    p.vy = Math.sin(a) * sp;
    p.vz = 1.1 + this.rng() * 1.6;
    p.life = p.maxLife = life * (0.65 + this.rng() * 0.55);
    p.size = p.size2 = size * (0.75 + this.rng() * 0.5);
    p.grav = 6.5;
    p.drag = 0.9;
    p.tone = 0;
    p.alpha = 0.95;
    p.seed = this.rng() * 1000;
  }

  private spawnTracer(
    x0: number,
    y0: number,
    z0: number,
    x1: number,
    y1: number,
    z1: number,
    life: number,
    width: number,
    alpha: number,
    tone: number,
    glow: number,
    bright: number,
  ): void {
    const idx = this.tCount < MAX_TRACERS ? this.tCount++ : this.tOverflow++ % MAX_TRACERS;
    const tr = this.tracers[idx];
    tr.x0 = x0;
    tr.y0 = y0;
    tr.z0 = z0;
    tr.x1 = x1;
    tr.y1 = y1;
    tr.z1 = z1;
    tr.life = tr.maxLife = Math.max(0.01, life);
    tr.width = width;
    tr.alpha = alpha;
    tr.tone = tone;
    tr.glow = glow;
    tr.bright = bright;
  }

  private spawnMuzzle(
    x: number,
    y: number,
    z: number,
    angle: number,
    length: number,
    width: number,
    alpha: number,
    life: number,
    glow: number,
  ): void {
    const idx = this.mzCount < MAX_MUZZLES ? this.mzCount++ : this.mzOverflow++ % MAX_MUZZLES;
    const m = this.muzzles[idx];
    m.x = x;
    m.y = y;
    m.z = z;
    m.angle = angle;
    m.length = length;
    m.width = width;
    m.alpha = alpha;
    m.life = m.maxLife = Math.max(0.01, life);
    m.glow = glow;
    m.seed = this.rng() * 1000;
  }

  private spawnRing(init: RingInit): void {
    const idx = this.rCount < MAX_RINGS ? this.rCount++ : this.rOverflow++ % MAX_RINGS;
    const r = this.rings[idx];
    r.x = init.x;
    r.y = init.y;
    r.z = init.z ?? 0;
    r.r0 = init.r0;
    r.r1 = init.r1;
    r.life = r.maxLife = Math.max(0.01, init.life);
    r.delay = init.delay ?? 0;
    r.width = init.width ?? 0.05;
    r.alpha = init.alpha ?? 1;
    r.tone = init.tone ?? 0;
    r.ground = init.ground ?? false;
    r.projected = init.projected ?? false;
    r.fillRing = init.fillRing ?? false;
    r.softFill = init.softFill ?? false;
    r.ease = init.ease ?? 1;
    r.glow = init.glow ?? 0;
    r.seed = init.seed ?? 0;
  }

  private spawnGib(x: number, y: number, z: number, vx: number, vy: number, vz: number, limb: LimbId, scale: number): void {
    const idx = this.gCount < MAX_GIBS ? this.gCount++ : this.gOverflow++ % MAX_GIBS;
    const g = this.gibs[idx];
    g.x = x;
    g.y = y;
    g.z = z;
    g.vx = vx;
    g.vy = vy;
    g.vz = vz;
    g.rot = this.rng() * TAU;
    g.vrot = (this.rng() - 0.5) * 16;
    g.bounces = 0;
    g.resting = false;
    g.shape = limbShape(limb);
    g.size = (0.16 + this.rng() * 0.05) * scale;
    g.life = g.maxLife = 2.3 + this.rng() * 0.6;
    g.seed = this.rng() * 1000;
    g.bleed = 0.45;
    g.dropTimer = 0.04;
    g.stamped = false;
  }

  private spawnAfterimage(x: number, y: number, type: EnemyType, limbs: LimbSet | null | undefined, torn: boolean): void {
    const def = enemyDefFor(type);
    const idx = this.aCount < MAX_AFTERIMAGES ? this.aCount++ : this.aOverflow++ % MAX_AFTERIMAGES;
    const a = this.afterimages[idx];
    const duration = deathPoseDurationFor(type, torn ? 'grenade' : 'pistol');
    a.x = x;
    a.y = y;
    a.life = a.maxLife = duration;
    a.duration = duration;
    a.radius = clamp(def.radius, 0.18, 0.8);
    a.type = type;
    a.limbsMask = limbsMask(limbs ?? null);
    a.torn = torn ? 1 : 0;
    a.boss = type === 'colossus' || !!def.isBoss ? 1 : 0;
    a.seed = this.rng() * 1000;
  }

  private addHotspot(x: number, y: number, radius: number, life: number): void {
    const idx = this.hotCount < MAX_HOTSPOTS ? this.hotCount++ : this.hotOverflow++ % MAX_HOTSPOTS;
    const h = this.hotspots[idx];
    h.x = x;
    h.y = y;
    h.radius = Math.max(0.1, radius);
    h.life = h.maxLife = Math.max(0.1, life);
    h.seed = Math.floor(this.rng() * 100000);
  }

  /* ---------------------------------------------------------------- */
  /* Deferred state-driven pulses                                      */
  /* ---------------------------------------------------------------- */

  private spawnRepairPulses(state: Readonly<GameState>): void {
    const bars = Array.isArray(state.barricades) ? state.barricades : [];
    const n = Math.min(bars.length, 16);
    for (let i = 0; i < n; i += 1) {
      const b = bars[i];
      if (!b || !Number.isFinite(b.x) || !Number.isFinite(b.y)) continue;
      this.spawnRing({
        x: b.x,
        y: b.y,
        r0: 0.12,
        r1: 0.68,
        life: 0.45,
        delay: i * 0.025,
        width: 0.04,
        alpha: 0.55,
        tone: 0,
        ground: true,
        projected: true,
        ease: 1,
      });
      if (!this.reducedMotion || i % 2 === 0) {
        this.spawnSparkRising(b.x, b.y, 0.18, 0.018, 0.42);
      }
    }
    this.spawnRing({
      x: BASE_CENTER.x,
      y: BASE_CENTER.y,
      r0: 0.3,
      r1: 1.5,
      life: 0.6,
      width: 0.05,
      alpha: 0.45,
      tone: 1,
      ground: true,
      projected: true,
      ease: 1,
    });
  }

  private spawnOverdrivePulses(state: Readonly<GameState>): void {
    const towers = Array.isArray(state.towers) ? state.towers : [];
    const n = Math.min(towers.length, 14);
    for (let i = 0; i < n; i += 1) {
      const tw = towers[i];
      if (!tw || !Number.isFinite(tw.x) || !Number.isFinite(tw.y)) continue;
      this.spawnRing({
        x: tw.x,
        y: tw.y,
        z: 0.36,
        r0: 0.08,
        r1: 0.62,
        life: 0.3,
        delay: i * 0.02,
        fillRing: true,
        alpha: 0.55,
        ease: 2,
        glow: 0.6,
      });
      if (!this.reducedMotion) {
        this.spawnSparkRising(tw.x, tw.y, 0.3, 0.02, 0.42);
      }
    }
  }

  /* ---------------------------------------------------------------- */
  /* Pool removal (swap-remove keeps active range compact)             */
  /* ---------------------------------------------------------------- */

  private removeParticleAt(i: number): void {
    this.pCount -= 1;
    if (i !== this.pCount) {
      const tmp = this.particles[i];
      this.particles[i] = this.particles[this.pCount];
      this.particles[this.pCount] = tmp;
    }
  }

  private removeGibAt(i: number): void {
    this.gCount -= 1;
    if (i !== this.gCount) {
      const tmp = this.gibs[i];
      this.gibs[i] = this.gibs[this.gCount];
      this.gibs[this.gCount] = tmp;
    }
  }

  private removeTracerAt(i: number): void {
    this.tCount -= 1;
    if (i !== this.tCount) {
      const tmp = this.tracers[i];
      this.tracers[i] = this.tracers[this.tCount];
      this.tracers[this.tCount] = tmp;
    }
  }

  private removeMuzzleAt(i: number): void {
    this.mzCount -= 1;
    if (i !== this.mzCount) {
      const tmp = this.muzzles[i];
      this.muzzles[i] = this.muzzles[this.mzCount];
      this.muzzles[this.mzCount] = tmp;
    }
  }

  private removeRingAt(i: number): void {
    this.rCount -= 1;
    if (i !== this.rCount) {
      const tmp = this.rings[i];
      this.rings[i] = this.rings[this.rCount];
      this.rings[this.rCount] = tmp;
    }
  }

  private removeAfterimageAt(i: number): void {
    this.aCount -= 1;
    if (i !== this.aCount) {
      const tmp = this.afterimages[i];
      this.afterimages[i] = this.afterimages[this.aCount];
      this.afterimages[this.aCount] = tmp;
    }
  }

  private removeHotspotAt(i: number): void {
    this.hotCount -= 1;
    if (i !== this.hotCount) {
      const tmp = this.hotspots[i];
      this.hotspots[i] = this.hotspots[this.hotCount];
      this.hotspots[this.hotCount] = tmp;
    }
  }
}
