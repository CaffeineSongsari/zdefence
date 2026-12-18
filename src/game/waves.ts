/**
 * Wave definitions for 잔열: AFTERHEAT.
 *
 * - Campaign: 12 handcrafted waves (names, composition, spawn timings, multipliers).
 * - Endless ("잔존 모드"): wave 13+, deterministic scaling and a colossus every 4 waves
 *   starting at wave 16.
 *
 * Balance tuning lives entirely in the tables / constants below so numbers are easy
 * to edit. Everything is deterministic: no Math.random anywhere.
 */
import { CAMPAIGN_WAVES, ENEMY_TYPES } from './config';
import type {
  EnemyType,
  EnemyVariant,
  LimbSet,
  SpawnEntry,
  WaveCompositionItem,
  WavePreview,
} from './types';

export interface WaveDefinition {
  wave: number;
  name: string;
  isBoss: boolean;
  entries: SpawnEntry[];
}

/** Campaign waves that feature a colossus boss. */
export const CAMPAIGN_BOSS_WAVES: readonly number[] = Object.freeze([4, 8, 12]);

/** First endless-mode wave ("잔존 모드"). */
export const ENDLESS_START_WAVE = 13;
/** First endless-mode boss wave; further bosses appear every ENDLESS_BOSS_PERIOD waves. */
export const ENDLESS_BOSS_START = 16;
export const ENDLESS_BOSS_PERIOD = 4;
/** Upper clamp so absurd wave numbers can never overflow counters. */
export const MAX_WAVE = 100000;

/* ------------------------------------------------------------------ */
/* Maimed limb patterns                                                */
/* ------------------------------------------------------------------ */

/** Named limb layouts for `maimed` spawns. Each pattern misses 1–2 limbs. */
export type MaimPattern =
  | 'crawler'
  | 'leftLeg'
  | 'rightLeg'
  | 'leftArm'
  | 'rightArm'
  | 'leftArmLeftLeg'
  | 'rightArmRightLeg'
  | 'leftArmRightLeg'
  | 'rightArmLeftLeg'
  | 'bothArms';

const MAIM_PATTERNS: Record<MaimPattern, LimbSet> = {
  /** Both legs missing → crawls on its arms. */
  crawler: { leftArm: true, rightArm: true, leftLeg: false, rightLeg: false },
  leftLeg: { leftArm: true, rightArm: true, leftLeg: false, rightLeg: true },
  rightLeg: { leftArm: true, rightArm: true, leftLeg: true, rightLeg: false },
  leftArm: { leftArm: false, rightArm: true, leftLeg: true, rightLeg: true },
  rightArm: { leftArm: true, rightArm: false, leftLeg: true, rightLeg: true },
  leftArmLeftLeg: { leftArm: false, rightArm: true, leftLeg: false, rightLeg: true },
  rightArmRightLeg: { leftArm: true, rightArm: false, leftLeg: true, rightLeg: false },
  leftArmRightLeg: { leftArm: false, rightArm: true, leftLeg: true, rightLeg: false },
  rightArmLeftLeg: { leftArm: true, rightArm: false, leftLeg: false, rightLeg: true },
  bothArms: { leftArm: false, rightArm: false, leftLeg: true, rightLeg: true },
};

/** Always returns a fresh, mutable LimbSet copy. */
function makeLimbs(pattern: MaimPattern): LimbSet {
  const src = MAIM_PATTERNS[pattern];
  return {
    leftArm: src.leftArm,
    rightArm: src.rightArm,
    leftLeg: src.leftLeg,
    rightLeg: src.rightLeg,
  };
}

/* ------------------------------------------------------------------ */
/* Campaign waves                                                      */
/* ------------------------------------------------------------------ */

/** Per-entry multiplier override (used e.g. for boss hp tuning). */
interface EntryOverride {
  hp?: number;
  speed?: number;
  reward?: number;
}

interface RawEntry {
  at: number;
  type: EnemyType;
  /** null = normal variant (no `limbs`); otherwise a maimed limb pattern. */
  pattern: MaimPattern | null;
  override?: EntryOverride;
}

/** Normal entry: `variant: 'normal'`, `limbs` omitted. */
function N(at: number, type: EnemyType, override?: EntryOverride): RawEntry {
  return { at, type, pattern: null, override };
}

/** Maimed entry: `variant: 'maimed'`, explicit `limbs` from the pattern. */
function M(at: number, type: EnemyType, pattern: MaimPattern, override?: EntryOverride): RawEntry {
  return { at, type, pattern, override };
}

interface CampaignWaveSpec {
  name: string;
  /** Default hp multiplier for entries of this wave unless overridden. */
  hp: number;
  /** Default speed multiplier for entries of this wave unless overridden. */
  speed: number;
  /** Default reward multiplier for entries of this wave unless overridden. */
  reward: number;
  entries: readonly RawEntry[];
}

/**
 * Handcrafted campaign table (index 0 = wave 1).
 *
 * Design notes:
 * - W1: walkers only (gentle intro).
 * - W2: introduces runners. W3: introduces brutes (2).
 * - W4/8/12: colossus boss (hp override) + escorts scaled to the wave.
 * - W5: introduces screamers and maimed variants; maimed appear from W5 onward.
 * - `at` is seconds from wave start; spacing between spawns tightens from
 *   roughly 0.75s (early) to 0.28s (late campaign) to keep late packs dense.
 * - Late waves (9-12) lean on brute/screamer density and higher hp/speed
 *   multipliers so even a maxed defense faces real pressure.
 */
const CAMPAIGN_TABLE: readonly CampaignWaveSpec[] = [
  {
    // Wave 1 — 10 walkers
    name: '첫 접촉',
    hp: 1,
    speed: 1,
    reward: 1,
    entries: [
      N(0.6, 'walker'), N(1.35, 'walker'), N(2.1, 'walker'),
      N(2.85, 'walker'), N(3.6, 'walker'), N(4.35, 'walker'),
      N(5.1, 'walker'), N(5.85, 'walker'), N(6.6, 'walker'),
      N(7.35, 'walker'),
    ],
  },
  {
    // Wave 2 — 8 walkers + 6 runners
    name: '질주하는 그림자',
    hp: 1,
    speed: 1,
    reward: 1,
    entries: [
      N(0.5, 'walker'), N(1.1, 'runner'), N(1.7, 'walker'),
      N(2.3, 'runner'), N(2.9, 'walker'), N(3.5, 'runner'),
      N(4.1, 'walker'), N(4.7, 'walker'), N(5.3, 'runner'),
      N(5.9, 'walker'), N(6.5, 'runner'), N(7.1, 'walker'),
      N(7.7, 'runner'), N(8.3, 'walker'),
    ],
  },
  {
    // Wave 3 — 7 walkers + 9 runners + 2 brutes
    name: '부서지는 방벽',
    hp: 1,
    speed: 1,
    reward: 1,
    entries: [
      N(0.5, 'walker'), N(1, 'runner'), N(1.5, 'brute'),
      N(2, 'runner'), N(2.5, 'walker'), N(3, 'runner'),
      N(3.5, 'walker'), N(4, 'runner'), N(4.5, 'walker'),
      N(5, 'runner'), N(5.5, 'brute'), N(6, 'runner'),
      N(6.5, 'walker'), N(7, 'runner'), N(7.5, 'walker'),
      N(8, 'runner'), N(8.5, 'walker'), N(9, 'runner'),
    ],
  },
  {
    // Wave 4 — boss: colossus (hp x1.25) + 13 escorts (6 walkers, 4 runners, 3 brutes)
    name: '첫 거대체',
    hp: 1,
    speed: 1,
    reward: 1,
    entries: [
      N(0.5, 'walker'), N(1, 'runner'), N(1.5, 'brute'),
      N(2, 'walker'), N(2.5, 'runner'), N(3, 'colossus', { hp: 1.25 }),
      N(3.5, 'walker'), N(4, 'brute'), N(4.5, 'walker'),
      N(5, 'runner'), N(5.5, 'walker'), N(6, 'brute'),
      N(6.5, 'runner'), N(7, 'walker'),
    ],
  },
  {
    // Wave 5 — 10 walkers (4 maimed) + 10 runners (3 maimed) + 5 brutes + 5 screamers
    name: '뒤틀린 무리',
    hp: 1.22,
    speed: 1.06,
    reward: 1,
    entries: [
      N(0.4, 'walker'), N(0.78, 'runner'), N(1.16, 'brute'),
      N(1.54, 'screamer'), N(1.92, 'walker'), N(2.3, 'runner'),
      N(2.68, 'walker'), N(3.06, 'runner'), N(3.44, 'brute'),
      N(3.82, 'screamer'), N(4.2, 'walker'), N(4.58, 'runner'),
      N(4.96, 'walker'), N(5.34, 'runner'), N(5.72, 'brute'),
      N(6.1, 'screamer'), N(6.48, 'walker'), N(6.86, 'runner'),
      M(7.24, 'walker', 'crawler'), N(7.62, 'runner'), N(8, 'brute'),
      N(8.38, 'screamer'), M(8.76, 'walker', 'leftArm'), M(9.14, 'runner', 'leftLeg'),
      M(9.52, 'walker', 'rightLeg'), M(9.9, 'runner', 'rightArm'), N(10.28, 'brute'),
      N(10.66, 'screamer'), M(11.04, 'walker', 'leftArmLeftLeg'), M(11.42, 'runner', 'crawler'),
    ],
  },
  {
    // Wave 6 — 11 walkers (4 maimed) + 11 runners (4 maimed) + 7 brutes + 7 screamers
    name: '기어오는 것들',
    hp: 1.28,
    speed: 1.08,
    reward: 1,
    entries: [
      N(0.4, 'walker'), N(0.74, 'runner'), N(1.08, 'brute'),
      N(1.42, 'screamer'), N(1.76, 'walker'), N(2.1, 'runner'),
      N(2.44, 'brute'), N(2.78, 'screamer'), N(3.12, 'walker'),
      N(3.46, 'runner'), N(3.8, 'walker'), N(4.14, 'runner'),
      N(4.48, 'brute'), N(4.82, 'screamer'), N(5.16, 'walker'),
      N(5.5, 'runner'), N(5.84, 'brute'), N(6.18, 'screamer'),
      N(6.52, 'walker'), N(6.86, 'runner'), N(7.2, 'walker'),
      N(7.54, 'runner'), N(7.88, 'brute'), N(8.22, 'screamer'),
      M(8.56, 'walker', 'rightArm'), M(8.9, 'runner', 'rightArmRightLeg'), N(9.24, 'brute'),
      N(9.58, 'screamer'), M(9.92, 'walker', 'leftLeg'), M(10.26, 'runner', 'leftArm'),
      M(10.6, 'walker', 'rightArmRightLeg'), M(10.94, 'runner', 'rightArmLeftLeg'), N(11.28, 'brute'),
      N(11.62, 'screamer'), M(11.96, 'walker', 'rightArmLeftLeg'), M(12.3, 'runner', 'leftLeg'),
    ],
  },
  {
    // Wave 7 — 12 walkers (5 maimed) + 12 runners (5 maimed) + 9 brutes + 9 screamers
    name: '열기 위의 비명',
    hp: 1.34,
    speed: 1.1,
    reward: 1,
    entries: [
      N(0.4, 'walker'), N(0.71, 'runner'), N(1.02, 'brute'),
      N(1.33, 'screamer'), N(1.64, 'walker'), N(1.95, 'runner'),
      N(2.26, 'brute'), N(2.57, 'screamer'), N(2.88, 'walker'),
      N(3.19, 'runner'), N(3.5, 'brute'), N(3.81, 'screamer'),
      N(4.12, 'walker'), N(4.43, 'runner'), N(4.74, 'walker'),
      N(5.05, 'runner'), N(5.36, 'brute'), N(5.67, 'screamer'),
      N(5.98, 'walker'), N(6.29, 'runner'), N(6.6, 'brute'),
      N(6.91, 'screamer'), N(7.22, 'walker'), N(7.53, 'runner'),
      N(7.84, 'brute'), N(8.15, 'screamer'), M(8.46, 'walker', 'crawler'),
      M(8.77, 'runner', 'rightArm'), M(9.08, 'walker', 'leftArm'), M(9.39, 'runner', 'crawler'),
      N(9.7, 'brute'), N(10.01, 'screamer'), M(10.32, 'walker', 'rightLeg'),
      M(10.63, 'runner', 'rightArmRightLeg'), N(10.94, 'brute'), N(11.25, 'screamer'),
      M(11.56, 'walker', 'leftArmLeftLeg'), M(11.87, 'runner', 'leftArm'), N(12.18, 'brute'),
      N(12.49, 'screamer'), M(12.8, 'walker', 'rightArm'), M(13.11, 'runner', 'rightArmLeftLeg'),
    ],
  },
  {
    // Wave 8 — boss: colossus (hp x2.35) + 28 escorts (6 walkers 2 maimed, 6 runners 2 maimed, 8 brutes, 8 screamers)
    name: '두 번째 거대체',
    hp: 1.45,
    speed: 1.13,
    reward: 1,
    entries: [
      N(0.4, 'walker'), N(0.7, 'runner'), N(1, 'brute'),
      N(1.3, 'screamer'), N(1.6, 'brute'), N(1.9, 'screamer'),
      N(2.2, 'walker'), N(2.5, 'runner'), N(2.8, 'brute'),
      N(3.1, 'screamer'), N(3.4, 'walker'), N(3.7, 'runner'),
      N(4, 'brute'), N(4.3, 'screamer'), N(4.6, 'colossus', { hp: 2.35 }),
      N(4.9, 'walker'), N(5.2, 'runner'), N(5.5, 'brute'),
      N(5.8, 'screamer'), N(6.1, 'brute'), N(6.4, 'screamer'),
      M(6.7, 'walker', 'leftLeg'), M(7, 'runner', 'leftLeg'), N(7.3, 'brute'),
      N(7.6, 'screamer'), M(7.9, 'walker', 'rightArmRightLeg'), M(8.2, 'runner', 'rightArm'),
      N(8.5, 'brute'), N(8.8, 'screamer'),
    ],
  },
  {
    // Wave 9 — 8 walkers (4 maimed) + 10 runners (5 maimed) + 20 brutes + 10 screamers
    name: '무너진 사선',
    hp: 2.0,
    speed: 1.16,
    reward: 1,
    entries: [
      N(0.4, 'walker'), N(0.68, 'runner'), N(0.96, 'brute'),
      N(1.24, 'screamer'), N(1.52, 'brute'), N(1.8, 'runner'),
      N(2.08, 'brute'), N(2.36, 'screamer'), N(2.64, 'walker'),
      N(2.92, 'brute'), N(3.2, 'runner'), N(3.48, 'brute'),
      N(3.76, 'screamer'), N(4.04, 'walker'), N(4.32, 'brute'),
      N(4.6, 'runner'), N(4.88, 'brute'), N(5.16, 'screamer'),
      N(5.44, 'brute'), N(5.72, 'walker'), N(6, 'runner'),
      N(6.28, 'brute'), N(6.56, 'screamer'), N(6.84, 'brute'),
      M(7.12, 'walker', 'rightArmLeftLeg'), M(7.4, 'runner', 'crawler'), N(7.68, 'brute'),
      N(7.96, 'screamer'), N(8.24, 'brute'), M(8.52, 'runner', 'rightArmRightLeg'),
      N(8.8, 'brute'), N(9.08, 'screamer'), M(9.36, 'walker', 'crawler'),
      N(9.64, 'brute'), M(9.92, 'runner', 'leftArm'), N(10.2, 'brute'),
      N(10.48, 'screamer'), M(10.76, 'walker', 'leftArm'), N(11.04, 'brute'),
      M(11.32, 'runner', 'rightArmLeftLeg'), N(11.6, 'brute'), N(11.88, 'screamer'),
      N(12.16, 'brute'), M(12.44, 'walker', 'rightLeg'), M(12.72, 'runner', 'leftLeg'),
      N(13, 'brute'), N(13.28, 'screamer'), N(13.56, 'brute'),
    ],
  },
  {
    // Wave 10 — 8 walkers (4 maimed) + 10 runners (5 maimed) + 22 brutes + 10 screamers
    name: '비명의 합창',
    hp: 2.25,
    speed: 1.16,
    reward: 1,
    entries: [
      N(0.4, 'walker'), N(0.68, 'runner'), N(0.96, 'brute'),
      N(1.24, 'screamer'), N(1.52, 'brute'), N(1.8, 'brute'),
      N(2.08, 'runner'), N(2.36, 'screamer'), N(2.64, 'walker'),
      N(2.92, 'brute'), N(3.2, 'brute'), N(3.48, 'runner'),
      N(3.76, 'screamer'), N(4.04, 'brute'), N(4.32, 'walker'),
      N(4.6, 'brute'), N(4.88, 'runner'), N(5.16, 'screamer'),
      N(5.44, 'brute'), N(5.72, 'brute'), N(6, 'walker'),
      N(6.28, 'runner'), N(6.56, 'screamer'), N(6.84, 'brute'),
      N(7.12, 'brute'), M(7.4, 'walker', 'leftArmLeftLeg'), M(7.68, 'runner', 'rightArm'),
      N(7.96, 'brute'), N(8.24, 'screamer'), N(8.52, 'brute'),
      N(8.8, 'brute'), M(9.08, 'runner', 'crawler'), N(9.36, 'screamer'),
      M(9.64, 'walker', 'rightArm'), N(9.92, 'brute'), N(10.2, 'brute'),
      M(10.48, 'runner', 'rightArmRightLeg'), N(10.76, 'screamer'), N(11.04, 'brute'),
      M(11.32, 'walker', 'leftLeg'), N(11.6, 'brute'), M(11.88, 'runner', 'leftArm'),
      N(12.16, 'screamer'), N(12.44, 'brute'), N(12.72, 'brute'),
      M(13, 'walker', 'rightArmRightLeg'), M(13.28, 'runner', 'rightArmLeftLeg'), N(13.56, 'screamer'),
      N(13.84, 'brute'), N(14.12, 'brute'),
    ],
  },
  {
    // Wave 11 — 8 walkers (4 maimed) + 8 runners (4 maimed) + 24 brutes + 10 screamers
    name: '최후의 방벽',
    hp: 2.45,
    speed: 1.17,
    reward: 1,
    entries: [
      N(0.4, 'walker'), N(0.68, 'runner'), N(0.96, 'brute'),
      N(1.24, 'screamer'), N(1.52, 'brute'), N(1.8, 'brute'),
      N(2.08, 'screamer'), N(2.36, 'walker'), N(2.64, 'runner'),
      N(2.92, 'brute'), N(3.2, 'brute'), N(3.48, 'screamer'),
      N(3.76, 'brute'), N(4.04, 'walker'), N(4.32, 'runner'),
      N(4.6, 'brute'), N(4.88, 'brute'), N(5.16, 'screamer'),
      N(5.44, 'brute'), N(5.72, 'walker'), N(6, 'runner'),
      N(6.28, 'brute'), N(6.56, 'screamer'), N(6.84, 'brute'),
      N(7.12, 'brute'), M(7.4, 'walker', 'rightArmLeftLeg'), M(7.68, 'runner', 'leftLeg'),
      N(7.96, 'brute'), N(8.24, 'screamer'), N(8.52, 'brute'),
      N(8.8, 'brute'), N(9.08, 'screamer'), M(9.36, 'walker', 'crawler'),
      M(9.64, 'runner', 'rightArm'), N(9.92, 'brute'), N(10.2, 'brute'),
      N(10.48, 'screamer'), N(10.76, 'brute'), M(11.04, 'walker', 'leftArm'),
      M(11.32, 'runner', 'crawler'), N(11.6, 'brute'), N(11.88, 'brute'),
      N(12.16, 'screamer'), N(12.44, 'brute'), M(12.72, 'walker', 'rightLeg'),
      M(13, 'runner', 'rightArmRightLeg'), N(13.28, 'brute'), N(13.56, 'screamer'),
      N(13.84, 'brute'), N(14.12, 'brute'),
    ],
  },
  {
    // Wave 12 — boss: colossus (hp x4.4) + 49 escorts (6 walkers 3 maimed, 6 runners 3 maimed, 24 brutes, 13 screamers)
    name: '마지막 열기',
    hp: 2.5,
    speed: 1.19,
    reward: 1,
    entries: [
      N(0.4, 'walker'), N(0.68, 'runner'), N(0.96, 'brute'),
      N(1.24, 'screamer'), N(1.52, 'brute'), N(1.8, 'screamer'),
      N(2.08, 'brute'), N(2.36, 'brute'), N(2.64, 'screamer'),
      N(2.92, 'walker'), N(3.2, 'runner'), N(3.48, 'brute'),
      N(3.76, 'brute'), N(4.04, 'screamer'), N(4.32, 'brute'),
      N(4.6, 'brute'), N(4.88, 'screamer'), N(5.16, 'colossus', { hp: 4.4 }),
      N(5.44, 'walker'), N(5.72, 'runner'), N(6, 'brute'),
      N(6.28, 'brute'), N(6.56, 'screamer'), N(6.84, 'brute'),
      N(7.12, 'brute'), N(7.4, 'screamer'), M(7.68, 'walker', 'leftArmLeftLeg'),
      M(7.96, 'runner', 'leftArm'), N(8.24, 'brute'), N(8.52, 'screamer'),
      N(8.8, 'brute'), N(9.08, 'brute'), N(9.36, 'screamer'),
      N(9.64, 'brute'), M(9.92, 'walker', 'rightArm'), M(10.2, 'runner', 'rightArmLeftLeg'),
      N(10.48, 'brute'), N(10.76, 'screamer'), N(11.04, 'brute'),
      N(11.32, 'brute'), N(11.6, 'screamer'), N(11.88, 'brute'),
      M(12.16, 'walker', 'leftLeg'), M(12.44, 'runner', 'leftLeg'), N(12.72, 'brute'),
      N(13, 'screamer'), N(13.28, 'brute'), N(13.56, 'brute'),
      N(13.84, 'screamer'), N(14.12, 'brute'),
    ],
  },
];

/** Korean names of the 12 campaign waves, indexed by wave - 1. */
export const CAMPAIGN_WAVE_NAMES: readonly string[] = Object.freeze(
  CAMPAIGN_TABLE.slice(0, CAMPAIGN_WAVES).map((wave) => wave.name),
);

/** Alias of CAMPAIGN_WAVE_NAMES for consumers that prefer the shorter name. */
export const WAVE_NAMES: readonly string[] = CAMPAIGN_WAVE_NAMES;

/* ------------------------------------------------------------------ */
/* Endless ("잔존 모드") tuning                                         */
/* ------------------------------------------------------------------ */

/** Total enemies (including a boss, if any) for wave 13 before growth. */
const ENDLESS_BASE_COUNT = 34;
/** +8% enemies per wave beyond 13. */
const ENDLESS_COUNT_GROWTH = 0.08;
const ENDLESS_COUNT_CAP = 60;

/** hp multiplier at wave 13, +0.10 per wave (wave 13 = 2.55, wave 16 = 2.85). */
const ENDLESS_HP_BASE = 2.55;
const ENDLESS_HP_STEP = 0.1;

/** speed multiplier at wave 13, +0.02 per wave, capped at 1.5. */
const ENDLESS_SPEED_BASE = 1.2;
const ENDLESS_SPEED_STEP = 0.02;
const ENDLESS_SPEED_CAP = 1.5;

/** reward multiplier at wave 13 (= 1 + 0.05 * (wave - 12)), +0.05 per wave, capped at 2.5. */
const ENDLESS_REWARD_BASE = 1.05;
const ENDLESS_REWARD_STEP = 0.05;
const ENDLESS_REWARD_CAP = 2.5;

/** Endless boss hp multiplier at wave 16, +0.25 per wave beyond 16 (4.6, 5.6, 6.6, ...). */
const ENDLESS_BOSS_HP_BASE = 4.6;
const ENDLESS_BOSS_HP_STEP = 0.25;

/** First escort spawns at 0.5s; escorts follow every 0.35s. */
const ENDLESS_FIRST_AT = 0.5;
const ENDLESS_SPACING = 0.35;

interface EndlessBucket {
  type: EnemyType;
  variant: EnemyVariant;
  weight: number;
}

/** Composition weights for endless waves (sum = 1). Order doubles as tie-break order. */
const ENDLESS_BUCKETS: readonly EndlessBucket[] = [
  { type: 'walker', variant: 'normal', weight: 0.2 },
  { type: 'runner', variant: 'normal', weight: 0.26 },
  { type: 'brute', variant: 'normal', weight: 0.14 },
  { type: 'screamer', variant: 'normal', weight: 0.12 },
  { type: 'walker', variant: 'maimed', weight: 0.14 },
  { type: 'runner', variant: 'maimed', weight: 0.14 },
];

/** Deterministic limb-pattern cycle for endless maimed entries (every pattern misses 1–2 limbs). */
const ENDLESS_MAIM_POOL: readonly MaimPattern[] = [
  'crawler',
  'leftLeg',
  'rightArm',
  'leftArmLeftLeg',
  'rightLeg',
  'leftArm',
  'rightArmRightLeg',
  'rightArmLeftLeg',
];

/* ------------------------------------------------------------------ */
/* Builders                                                            */
/* ------------------------------------------------------------------ */

function round4(value: number): number {
  return Math.round(value * 1e4) / 1e4;
}

function normalizeWave(wave: number, endless: boolean): number {
  const fallback = endless ? ENDLESS_START_WAVE : 1;
  // NaN is the only value that cannot be clamped; ±Infinity clamps to the bounds.
  const raw = typeof wave === 'number' && !Number.isNaN(wave) ? Math.floor(wave) : fallback;
  if (endless) {
    return Math.max(ENDLESS_START_WAVE, Math.min(MAX_WAVE, raw));
  }
  return Math.max(1, Math.min(CAMPAIGN_WAVES, raw));
}

function endlessIsBoss(wave: number): boolean {
  return wave >= ENDLESS_BOSS_START && (wave - ENDLESS_BOSS_START) % ENDLESS_BOSS_PERIOD === 0;
}

function getEndlessName(wave: number): string {
  return `잔존 ${wave}`;
}

function toSpawnEntry(raw: RawEntry, spec: CampaignWaveSpec): SpawnEntry {
  const hpMultiplier = raw.override?.hp ?? spec.hp;
  const speedMultiplier = raw.override?.speed ?? spec.speed;
  const rewardMultiplier = raw.override?.reward ?? spec.reward;
  if (raw.pattern === null) {
    return {
      at: raw.at,
      type: raw.type,
      variant: 'normal',
      hpMultiplier,
      speedMultiplier,
      rewardMultiplier,
    };
  }
  return {
    at: raw.at,
    type: raw.type,
    variant: 'maimed',
    limbs: makeLimbs(raw.pattern),
    hpMultiplier,
    speedMultiplier,
    rewardMultiplier,
  };
}

function sortEntries(entries: SpawnEntry[]): SpawnEntry[] {
  entries.sort((a, b) => a.at - b.at);
  return entries;
}

function buildCampaignWave(wave: number): WaveDefinition {
  const spec = CAMPAIGN_TABLE[wave - 1];
  const entries = sortEntries(spec.entries.map((raw) => toSpawnEntry(raw, spec)));
  return {
    wave,
    name: spec.name,
    isBoss: CAMPAIGN_BOSS_WAVES.includes(wave),
    entries,
  };
}

/** Largest-remainder apportionment of `total` items across weights (deterministic). */
function allocateCounts(total: number, weights: readonly number[]): number[] {
  const weightSum = weights.reduce((sum, weight) => sum + weight, 0);
  if (total <= 0 || weightSum <= 0) return weights.map(() => 0);
  const exact = weights.map((weight) => (total * weight) / weightSum);
  const counts = exact.map((value) => Math.floor(value));
  let remaining = total - counts.reduce((sum, count) => sum + count, 0);
  const order = exact
    .map((value, index) => ({ remainder: value - Math.floor(value), index }))
    .sort((a, b) => (b.remainder - a.remainder) || (a.index - b.index));
  for (let k = 0; k < order.length && remaining > 0; k += 1) {
    counts[order[k].index] += 1;
    remaining -= 1;
  }
  return counts;
}

/** Spreads each bucket evenly across `total` slots using deterministic linear probing. */
function spreadSequence(counts: readonly number[]): number[] {
  const total = counts.reduce((sum, count) => sum + count, 0);
  if (total === 0) return [];
  const slots: number[] = new Array<number>(total).fill(-1);
  for (let bucket = 0; bucket < counts.length; bucket += 1) {
    const count = counts[bucket];
    for (let k = 0; k < count; k += 1) {
      let pos = Math.floor(((k + 0.5) * total) / count);
      if (pos >= total) pos = total - 1;
      while (slots[pos] !== -1) {
        pos = (pos + 1) % total;
      }
      slots[pos] = bucket;
    }
  }
  return slots;
}

function buildEndlessWave(wave: number): WaveDefinition {
  const step = wave - ENDLESS_START_WAVE;
  const boss = endlessIsBoss(wave);
  const total = Math.min(
    ENDLESS_COUNT_CAP,
    Math.round(ENDLESS_BASE_COUNT * (1 + ENDLESS_COUNT_GROWTH * step)),
  );
  const escorts = Math.max(0, total - (boss ? 1 : 0));

  const hpMultiplier = round4(ENDLESS_HP_BASE + ENDLESS_HP_STEP * step);
  const speedMultiplier = round4(Math.min(ENDLESS_SPEED_CAP, ENDLESS_SPEED_BASE + ENDLESS_SPEED_STEP * step));
  const rewardMultiplier = round4(Math.min(ENDLESS_REWARD_CAP, ENDLESS_REWARD_BASE + ENDLESS_REWARD_STEP * step));

  const counts = allocateCounts(escorts, ENDLESS_BUCKETS.map((bucket) => bucket.weight));
  const sequence = spreadSequence(counts);
  const seen: number[] = ENDLESS_BUCKETS.map(() => 0);
  const entries: SpawnEntry[] = [];

  // Boss waves reserve one spawn slot for the colossus so every gap stays equal.
  const bossSlot = boss ? Math.max(2, Math.min(escorts - 1, Math.floor(escorts * 0.3))) : -1;

  for (let i = 0; i < sequence.length; i += 1) {
    const bucketIndex = sequence[i];
    const bucket = ENDLESS_BUCKETS[bucketIndex];
    const slot = bossSlot >= 0 && i >= bossSlot ? i + 1 : i;
    const at = round4(ENDLESS_FIRST_AT + slot * ENDLESS_SPACING);
    if (bucket.variant === 'maimed') {
      const patternIndex = (seen[bucketIndex] + bucketIndex * 3) % ENDLESS_MAIM_POOL.length;
      seen[bucketIndex] += 1;
      entries.push({
        at,
        type: bucket.type,
        variant: 'maimed',
        limbs: makeLimbs(ENDLESS_MAIM_POOL[patternIndex]),
        hpMultiplier,
        speedMultiplier,
        rewardMultiplier,
      });
    } else {
      entries.push({
        at,
        type: bucket.type,
        variant: 'normal',
        hpMultiplier,
        speedMultiplier,
        rewardMultiplier,
      });
    }
  }

  if (boss) {
    const bossAt = round4(ENDLESS_FIRST_AT + bossSlot * ENDLESS_SPACING);
    entries.push({
      at: bossAt,
      type: 'colossus',
      variant: 'normal',
      hpMultiplier: round4(ENDLESS_BOSS_HP_BASE + ENDLESS_BOSS_HP_STEP * (wave - ENDLESS_BOSS_START)),
      speedMultiplier,
      rewardMultiplier,
    });
  }

  return {
    wave,
    name: getEndlessName(wave),
    isBoss: boss,
    entries: sortEntries(entries),
  };
}

/* ------------------------------------------------------------------ */
/* Public API                                                          */
/* ------------------------------------------------------------------ */

/**
 * Builds the spawn schedule for a wave. Always returns fresh objects/arrays.
 * - Campaign (endless=false): `wave` is clamped to 1..12.
 * - Endless (endless=true): `wave` is clamped to 13..MAX_WAVE (12 → 13).
 */
export function buildWave(wave: number, endless: boolean): WaveDefinition {
  const w = normalizeWave(wave, endless);
  return endless ? buildEndlessWave(w) : buildCampaignWave(w);
}

/** Aggregated preview for the prep UI (computed from buildWave). */
export function getWavePreview(wave: number, endless: boolean): WavePreview {
  const def = buildWave(wave, endless);
  const tally = new Map<EnemyType, { count: number; maimed: number }>();
  for (const entry of def.entries) {
    const current = tally.get(entry.type) ?? { count: 0, maimed: 0 };
    current.count += 1;
    if (entry.variant === 'maimed') current.maimed += 1;
    tally.set(entry.type, current);
  }
  const items: WaveCompositionItem[] = [];
  for (const type of ENEMY_TYPES) {
    const current = tally.get(type);
    if (current && current.count > 0) {
      items.push({ type, count: current.count, maimed: current.maimed });
    }
  }
  return {
    wave: def.wave,
    name: def.name,
    isBoss: def.isBoss,
    total: def.entries.length,
    items,
  };
}

/** Whether the (normalized) wave contains a colossus boss. */
export function isBossWave(wave: number, endless: boolean): boolean {
  const w = normalizeWave(wave, endless);
  return endless ? endlessIsBoss(w) : CAMPAIGN_BOSS_WAVES.includes(w);
}

/** Display name for the (normalized) wave. */
export function getWaveName(wave: number, endless: boolean): string {
  const w = normalizeWave(wave, endless);
  return endless ? getEndlessName(w) : CAMPAIGN_WAVE_NAMES[w - 1];
}
