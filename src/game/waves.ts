/**
 * Wave definitions for 잔열: AFTERHEAT.
 *
 * - Campaign: 12 handcrafted waves (names, composition, spawn timings, multipliers).
 * - Endless ("잔존 모드"): wave 13+, deterministic scaling and a colossus every 4 waves
 *   starting at wave 16.
 *
 * Both modes spawn in near-simultaneous mixed squads (members spaced GROUP_STAGGER
 * apart) so consecutive spawns fan out across the map's three entrances via the
 * combat spawner's round-robin entrance assignment.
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

/** Seconds between members inside one near-simultaneous squad. */
export const GROUP_STAGGER = 0.04;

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
/* Squad scheduling primitives                                         */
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

/** One member of a squad before expansion into a timed spawn entry. */
interface SquadToken {
  type: EnemyType;
  /** null = normal variant (no `limbs`); otherwise a maimed limb pattern. */
  pattern: MaimPattern | null;
  override?: EntryOverride;
}

/** Normal squad-member token: `variant: 'normal'`, `limbs` omitted. */
function n(type: EnemyType, override?: EntryOverride): SquadToken {
  return { type, pattern: null, override };
}

/** Maimed squad-member token: `variant: 'maimed'`, explicit fresh `limbs` from the pattern. */
function m(type: EnemyType, pattern: MaimPattern, override?: EntryOverride): SquadToken {
  return { type, pattern, override };
}

/** Groups tokens into one near-simultaneous squad (members spawn GROUP_STAGGER apart). */
function squad(...members: SquadToken[]): readonly SquadToken[] {
  return members;
}

function round4(value: number): number {
  return Math.round(value * 1e4) / 1e4;
}

/* ------------------------------------------------------------------ */
/* Campaign waves                                                      */
/* ------------------------------------------------------------------ */

/** First squad of every campaign wave starts here (seconds from wave start). */
const CAMPAIGN_FIRST_AT = 0.5;

interface CampaignWaveSpec {
  name: string;
  /** Default hp multiplier for entries of this wave unless overridden. */
  hp: number;
  /** Default speed multiplier for entries of this wave unless overridden. */
  speed: number;
  /** Default reward multiplier for entries of this wave unless overridden. */
  reward: number;
  /** Seconds between the start times of consecutive squads. */
  gap: number;
  /** Squads in spawn order; members inside each squad are GROUP_STAGGER apart. */
  squads: readonly (readonly SquadToken[])[];
}

/**
 * Handcrafted campaign table (index 0 = wave 1).
 *
 * Design notes:
 * - W1: 13 walkers only (gentle intro, but already arriving in mixed squads).
 * - W2: introduces runners. W3: introduces brutes (2).
 * - W4/8/12: colossus boss embedded in a mid-wave squad (hp override) + escorts
 *   scaled to the wave.
 * - W5: introduces screamers and maimed variants; maimed appear from W5 onward
 *   with crawlers / one-leg / one-arm / two-limb losses mixed through the wave.
 * - Every squad has up to 3 members spaced GROUP_STAGGER (0.04s) apart, so each
 *   squad fans across the map's three entrances almost simultaneously. `gap` is
 *   the spacing between squad starts; it tightens from 0.82s (W1) to 0.48s (W12)
 *   for a dense, screen-filling horde.
 * - Late waves (9-12) lean on brute/screamer density and higher hp/speed
 *   multipliers so even a maxed defense faces real pressure.
 */
const CAMPAIGN_TABLE: readonly CampaignWaveSpec[] = [
  {
    // Wave 1 — 13 walkers (normal): 4x3 + 1
    name: '첫 접촉',
    hp: 1,
    speed: 1,
    reward: 1,
    gap: 0.82,
    squads: [
      squad(n('walker'), n('walker'), n('walker')),
      squad(n('walker'), n('walker'), n('walker')),
      squad(n('walker'), n('walker'), n('walker')),
      squad(n('walker')),
      squad(n('walker'), n('walker'), n('walker')),
    ],
  },
  {
    // Wave 2 — 8 walkers + 9 runners (all normal): 5x3 + 2
    name: '질주하는 그림자',
    hp: 1,
    speed: 1,
    reward: 1,
    gap: 0.72,
    squads: [
      squad(n('walker'), n('runner'), n('walker')),
      squad(n('runner'), n('walker'), n('runner')),
      squad(n('walker'), n('runner'), n('runner')),
      squad(n('walker'), n('runner'), n('walker')),
      squad(n('walker'), n('runner')),
      squad(n('runner'), n('walker'), n('runner')),
    ],
  },
  {
    // Wave 3 — 8 walkers + 12 runners + 2 brutes (all normal): 7x3 + 1
    name: '부서지는 방벽',
    hp: 1,
    speed: 1,
    reward: 1,
    gap: 0.64,
    squads: [
      squad(n('walker'), n('runner'), n('runner')),
      squad(n('brute'), n('runner'), n('walker')),
      squad(n('runner'), n('walker'), n('runner')),
      squad(n('runner')),
      squad(n('walker'), n('brute'), n('runner')),
      squad(n('runner'), n('walker'), n('runner')),
      squad(n('runner'), n('runner'), n('walker')),
      squad(n('walker'), n('walker'), n('runner')),
    ],
  },
  {
    // Wave 4 — boss (hp x1.25) + 10 walkers + 10 runners + 6 brutes (all normal): 9x3
    name: '첫 거대체',
    hp: 1,
    speed: 1,
    reward: 1,
    gap: 0.6,
    squads: [
      squad(n('walker'), n('runner'), n('brute')),
      squad(n('walker'), n('runner'), n('runner')),
      squad(n('brute'), n('walker'), n('runner')),
      squad(n('walker'), n('brute'), n('runner')),
      squad(n('walker'), n('runner'), n('runner')),
      squad(n('walker'), n('colossus', { hp: 1.25 }), n('runner')),
      squad(n('brute'), n('walker'), n('runner')),
      squad(n('brute'), n('walker'), n('walker')),
      squad(n('brute'), n('walker'), n('runner')),
    ],
  },
  {
    // Wave 5 — 12 walkers (5 maimed) + 12 runners (5 maimed) + 6 brutes + 6 screamers; 4 crawlers
    name: '뒤틀린 무리',
    hp: 1.3,
    speed: 1.06,
    reward: 1,
    gap: 0.64,
    squads: [
      squad(n('walker'), n('runner'), n('brute')),
      squad(n('walker'), n('runner'), n('screamer')),
      squad(m('walker', 'crawler'), n('runner'), n('brute')),
      squad(n('walker'), m('runner', 'leftArm'), n('screamer')),
      squad(m('walker', 'leftLeg'), n('runner'), n('brute')),
      squad(n('walker'), m('runner', 'crawler'), n('screamer')),
      squad(m('walker', 'rightArm'), n('runner'), n('brute')),
      squad(n('walker'), m('runner', 'rightLeg'), n('screamer')),
      squad(m('walker', 'leftArmLeftLeg'), n('runner'), n('brute')),
      squad(n('walker'), m('runner', 'rightArmRightLeg'), n('screamer')),
      squad(m('walker', 'crawler'), n('runner'), n('brute')),
      squad(n('walker'), m('runner', 'crawler'), n('screamer')),
    ],
  },
  {
    // Wave 6 — 13 walkers (6 maimed) + 13 runners (6 maimed) + 9 brutes + 8 screamers; 5 crawlers
    name: '기어오는 것들',
    hp: 1.42,
    speed: 1.08,
    reward: 1,
    gap: 0.6,
    squads: [
      squad(n('walker'), m('walker', 'crawler'), n('brute')),
      squad(n('runner'), m('runner', 'crawler'), n('screamer')),
      squad(n('walker'), m('runner', 'leftLeg'), n('screamer')),
      squad(n('brute'), m('walker', 'rightLeg'), n('runner')),
      squad(n('walker'), m('walker', 'leftArm'), n('brute')),
      squad(m('runner', 'leftArmLeftLeg'), n('runner'), n('screamer')),
      squad(n('walker'), m('runner', 'crawler'), n('brute')),
      squad(n('screamer')),
      squad(m('walker', 'rightArmRightLeg'), n('runner'), n('brute')),
      squad(n('walker'), m('runner', 'rightArmLeftLeg'), n('brute')),
      squad(n('runner'), m('walker', 'crawler'), n('screamer')),
      squad(n('brute'), m('walker', 'rightArm'), n('screamer')),
      squad(m('runner', 'crawler'), n('walker'), n('brute')),
      squad(n('walker'), n('runner'), n('screamer')),
      squad(n('runner'), n('brute'), n('screamer')),
    ],
  },
  {
    // Wave 7 — 14 walkers (7 maimed) + 14 runners (7 maimed) + 12 brutes + 10 screamers; 5 crawlers
    name: '열기 위의 비명',
    hp: 1.56,
    speed: 1.1,
    reward: 1,
    gap: 0.57,
    squads: [
      squad(n('walker'), m('walker', 'crawler'), n('brute')),
      squad(n('screamer'), n('runner'), m('runner', 'crawler')),
      squad(m('walker', 'leftLeg'), n('brute'), n('runner')),
      squad(n('brute'), n('walker'), n('screamer')),
      squad(m('runner', 'rightLeg'), n('screamer'), n('walker')),
      squad(m('walker', 'rightArm'), n('runner'), n('brute')),
      squad(m('runner', 'leftArm'), n('screamer'), n('walker')),
      squad(n('brute'), m('runner', 'rightArmRightLeg'), n('screamer')),
      squad(n('brute'), n('screamer')),
      squad(m('walker', 'leftArmLeftLeg'), n('runner'), n('screamer')),
      squad(m('runner', 'crawler'), n('walker'), n('brute')),
      squad(m('walker', 'rightArmLeftLeg'), n('runner'), n('screamer')),
      squad(n('brute'), m('walker', 'crawler'), n('screamer')),
      squad(m('runner', 'leftArmRightLeg'), n('walker'), n('brute')),
      squad(m('walker', 'leftArm'), n('runner'), n('brute')),
      squad(m('runner', 'crawler'), n('runner'), n('brute')),
      squad(n('brute'), n('walker'), n('screamer')),
    ],
  },
  {
    // Wave 8 — boss (hp x2.35) + 12 walkers (7 maimed) + 12 runners (7 maimed) + 18 brutes + 11 screamers; 6 crawlers
    name: '두 번째 거대체',
    hp: 1.8,
    speed: 1.13,
    reward: 1,
    gap: 0.54,
    squads: [
      squad(n('walker'), m('walker', 'crawler'), n('brute')),
      squad(n('brute'), m('runner', 'leftArm'), n('screamer')),
      squad(n('screamer'), n('runner'), m('runner', 'crawler')),
      squad(m('walker', 'leftArmLeftLeg'), n('brute'), n('screamer')),
      squad(n('brute'), m('walker', 'rightLeg'), n('runner')),
      squad(n('brute'), n('walker'), n('brute')),
      squad(m('runner', 'leftLeg'), n('walker'), n('screamer')),
      squad(n('brute'), m('runner', 'crawler'), n('screamer')),
      squad(n('brute'), n('colossus', { hp: 2.8 }), n('screamer')),
      squad(m('runner', 'crawler'), n('brute'), n('screamer')),
      squad(m('walker', 'leftArm'), n('runner'), n('brute')),
      squad(n('screamer'), m('walker', 'crawler'), n('brute')),
      squad(m('runner', 'rightArm'), n('screamer'), n('walker')),
      squad(n('brute'), n('walker'), n('brute')),
      squad(m('walker', 'rightArm'), n('runner'), n('brute')),
      squad(n('brute'), n('runner'), n('screamer')),
      squad(m('walker', 'crawler'), n('brute'), n('screamer')),
      squad(m('runner', 'rightArmLeftLeg'), n('brute'), n('brute')),
    ],
  },
  {
    // Wave 9 — 12 walkers (7 maimed) + 13 runners (7 maimed) + 22 brutes + 11 screamers; 6 crawlers
    name: '무너진 사선',
    hp: 2.5,
    speed: 1.16,
    reward: 1,
    gap: 0.52,
    squads: [
      squad(n('brute'), m('walker', 'crawler'), n('screamer')),
      squad(n('walker'), n('brute'), m('runner', 'crawler')),
      squad(n('runner'), n('screamer'), n('brute')),
      squad(n('brute'), m('walker', 'leftLeg'), n('brute')),
      squad(n('walker'), n('screamer'), m('runner', 'rightLeg')),
      squad(n('brute'), n('runner'), n('screamer')),
      squad(n('brute'), m('walker', 'rightArm'), n('screamer')),
      squad(n('walker'), m('runner', 'leftArm'), n('brute')),
      squad(n('screamer')),
      squad(m('walker', 'leftArmLeftLeg'), n('brute'), n('brute')),
      squad(n('brute'), n('runner'), n('screamer')),
      squad(m('runner', 'rightArmRightLeg'), n('brute'), n('screamer')),
      squad(n('walker'), n('screamer'), m('walker', 'crawler')),
      squad(n('brute'), n('runner'), n('brute')),
      squad(n('brute'), m('runner', 'crawler'), n('screamer')),
      squad(m('walker', 'rightArmLeftLeg'), n('brute'), n('brute')),
      squad(n('walker'), n('runner'), m('runner', 'leftArmRightLeg')),
      squad(n('brute'), m('walker', 'crawler'), n('screamer')),
      squad(n('runner'), n('brute'), n('brute')),
      squad(n('brute'), m('runner', 'crawler'), n('brute')),
    ],
  },
  {
    // Wave 10 — 12 walkers (7 maimed) + 13 runners (7 maimed) + 24 brutes + 11 screamers; 6 crawlers
    name: '비명의 합창',
    hp: 2.8,
    speed: 1.17,
    reward: 1,
    gap: 0.51,
    squads: [
      squad(n('brute'), m('walker', 'crawler'), n('screamer')),
      squad(n('walker'), n('screamer'), m('runner', 'crawler')),
      squad(n('runner'), n('brute'), n('brute')),
      squad(n('brute'), m('walker', 'rightLeg'), n('screamer')),
      squad(m('runner', 'leftLeg'), n('brute'), n('screamer')),
      squad(n('walker'), n('brute'), m('walker', 'leftArm')),
      squad(n('runner'), n('brute'), n('brute')),
      squad(n('brute'), m('runner', 'leftArm'), n('screamer')),
      squad(m('walker', 'rightArmRightLeg'), n('screamer'), n('brute')),
      squad(m('runner', 'rightArmLeftLeg'), n('screamer'), n('walker')),
      squad(m('walker', 'crawler'), n('brute'), n('brute')),
      squad(n('brute'), m('runner', 'crawler'), n('screamer')),
      squad(n('runner'), n('brute'), n('brute')),
      squad(m('walker', 'rightArm'), n('brute'), m('runner', 'bothArms')),
      squad(n('walker'), n('screamer'), n('brute')),
      squad(m('walker', 'crawler'), n('brute'), n('brute')),
      squad(m('runner', 'crawler'), n('brute'), n('brute')),
      squad(n('runner'), n('screamer'), n('walker')),
      squad(n('brute'), n('runner'), n('screamer')),
      squad(n('runner'), n('brute'), n('brute')),
    ],
  },
  {
    // Wave 11 — 13 walkers (8 maimed) + 13 runners (8 maimed) + 24 brutes + 12 screamers; 7 crawlers
    name: '최후의 방벽',
    hp: 3.1,
    speed: 1.18,
    reward: 1,
    gap: 0.5,
    squads: [
      squad(n('brute'), m('walker', 'crawler'), n('screamer')),
      squad(n('runner'), n('brute'), n('brute')),
      squad(n('screamer'), m('runner', 'crawler'), n('brute')),
      squad(n('walker'), n('brute'), n('screamer')),
      squad(m('walker', 'leftLeg'), n('runner'), m('runner', 'rightLeg')),
      squad(m('walker', 'rightArm'), n('brute'), n('brute')),
      squad(n('brute'), n('walker'), n('screamer')),
      squad(m('runner', 'leftArm'), n('screamer'), n('brute')),
      squad(m('walker', 'leftArm'), n('brute'), n('brute')),
      squad(n('brute'), n('screamer')),
      squad(n('walker'), n('screamer'), m('runner', 'crawler')),
      squad(n('brute'), m('walker', 'leftArmLeftLeg'), n('screamer')),
      squad(n('runner'), n('brute'), n('brute')),
      squad(n('brute'), m('runner', 'rightArmRightLeg'), n('screamer')),
      squad(m('walker', 'crawler'), n('brute'), n('brute')),
      squad(n('walker'), n('runner'), m('runner', 'bothArms')),
      squad(n('brute'), m('walker', 'rightArmLeftLeg'), n('screamer')),
      squad(n('screamer'), n('walker'), n('brute')),
      squad(n('runner'), n('brute'), m('runner', 'crawler')),
      squad(m('walker', 'crawler'), n('brute'), n('brute')),
      squad(n('brute'), m('runner', 'crawler'), n('screamer')),
    ],
  },
  {
    // Wave 12 — boss (hp x4.4) + 13 walkers (8 maimed) + 13 runners (8 maimed) + 25 brutes + 12 screamers; 7 crawlers
    name: '마지막 열기',
    hp: 3.2,
    speed: 1.19,
    reward: 1,
    gap: 0.48,
    squads: [
      squad(n('brute'), m('walker', 'crawler'), n('screamer')),
      squad(n('walker'), n('screamer'), m('runner', 'crawler')),
      squad(n('screamer'), n('runner'), n('brute')),
      squad(n('brute'), m('walker', 'leftLeg'), n('brute')),
      squad(m('walker', 'rightArm'), n('runner'), m('runner', 'rightLeg')),
      squad(n('walker'), n('screamer'), n('brute')),
      squad(n('brute'), m('runner', 'leftArm'), n('screamer')),
      squad(n('screamer')),
      squad(m('walker', 'leftArmLeftLeg'), n('brute'), n('brute')),
      squad(n('walker'), n('brute'), m('runner', 'rightArmRightLeg')),
      squad(n('colossus', { hp: 5.0 }), n('brute'), n('screamer')),
      squad(n('brute'), n('runner'), n('screamer')),
      squad(m('walker', 'crawler'), n('brute'), n('brute')),
      squad(m('runner', 'crawler'), n('screamer'), n('brute')),
      squad(n('walker'), n('screamer'), m('walker', 'rightArmLeftLeg')),
      squad(m('runner', 'bothArms'), n('brute'), n('brute')),
      squad(n('walker'), n('brute'), n('screamer')),
      squad(n('runner'), n('brute'), n('brute')),
      squad(m('walker', 'leftArmRightLeg'), n('brute'), m('runner', 'crawler')),
      squad(n('brute'), m('walker', 'crawler'), n('screamer')),
      squad(n('runner'), n('brute'), n('brute')),
      squad(m('runner', 'crawler'), n('brute'), n('brute')),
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
export const ENDLESS_BASE_COUNT = 60;
/** +5% of base per wave beyond 13 (60, 63, 66, 69, 72 → capped at 70). */
const ENDLESS_COUNT_GROWTH = 0.05;
const ENDLESS_COUNT_CAP = 70;

/** hp multiplier at wave 13, +0.10 per wave. */
const ENDLESS_HP_BASE = 3.25;
const ENDLESS_HP_STEP = 0.1;

/** speed multiplier at wave 13, +0.02 per wave, capped at 1.5. */
const ENDLESS_SPEED_BASE = 1.2;
const ENDLESS_SPEED_STEP = 0.02;
const ENDLESS_SPEED_CAP = 1.5;

/** reward multiplier at wave 13 (= 1 + 0.05 * (wave - 12)), +0.05 per wave, capped at 2.5. */
const ENDLESS_REWARD_BASE = 1.05;
const ENDLESS_REWARD_STEP = 0.05;
const ENDLESS_REWARD_CAP = 2.5;

/** Endless boss hp multiplier at wave 16, +0.25 per wave beyond 16 (5.8, 6.8, 7.8, ...). */
const ENDLESS_BOSS_HP_BASE = 5.8;
const ENDLESS_BOSS_HP_STEP = 0.25;

/** Endless squads: first group at 0.5s, then one group start every 0.50s (≈0.167s/entry). */
const ENDLESS_FIRST_AT = 0.5;
const ENDLESS_GROUP_GAP = 0.5;

interface EndlessBucket {
  type: EnemyType;
  variant: EnemyVariant;
  weight: number;
}

/** Composition weights for endless waves (sum = 1, maimed share = 0.28). Order = tie-break. */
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

/** Expands a wave's squads into timed spawn entries (GROUP_STAGGER inside each squad). */
function expandSquads(spec: CampaignWaveSpec): RawEntry[] {
  const raw: RawEntry[] = [];
  for (let squadIndex = 0; squadIndex < spec.squads.length; squadIndex += 1) {
    const members = spec.squads[squadIndex];
    const squadStart = CAMPAIGN_FIRST_AT + squadIndex * spec.gap;
    for (let memberIndex = 0; memberIndex < members.length; memberIndex += 1) {
      const token = members[memberIndex];
      raw.push({
        at: round4(squadStart + memberIndex * GROUP_STAGGER),
        type: token.type,
        pattern: token.pattern,
        override: token.override,
      });
    }
  }
  return raw;
}

function buildCampaignWave(wave: number): WaveDefinition {
  const spec = CAMPAIGN_TABLE[wave - 1];
  const entries = sortEntries(expandSquads(spec).map((raw) => toSpawnEntry(raw, spec)));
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

  // Group every 3 slots into one near-simultaneous squad. On boss waves, reserve a
  // member slot inside a mid-wave squad for the colossus so the total stays exact.
  const squadCount = Math.max(1, Math.ceil(total / 3));
  let bossSlot = -1;
  if (boss) {
    const lastSquadIndex = Math.floor((total - 1) / 3);
    const midSquad = Math.min(Math.floor(squadCount / 2), lastSquadIndex);
    const groupStartSlot = midSquad * 3;
    const groupSize = Math.min(3, total - groupStartSlot);
    bossSlot = groupStartSlot + (groupSize >= 2 ? 1 : 0);
  }

  const bossHp = round4(ENDLESS_BOSS_HP_BASE + ENDLESS_BOSS_HP_STEP * (wave - ENDLESS_BOSS_START));
  let cursor = 0;
  for (let slot = 0; slot < total; slot += 1) {
    const squadIndex = Math.floor(slot / 3);
    const memberIndex = slot % 3;
    const at = round4(
      ENDLESS_FIRST_AT + squadIndex * ENDLESS_GROUP_GAP + memberIndex * GROUP_STAGGER,
    );
    if (slot === bossSlot) {
      entries.push({
        at,
        type: 'colossus',
        variant: 'normal',
        hpMultiplier: bossHp,
        speedMultiplier,
        rewardMultiplier,
      });
      continue;
    }
    const bucketIndex = sequence[cursor];
    cursor += 1;
    const bucket = ENDLESS_BUCKETS[bucketIndex];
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
