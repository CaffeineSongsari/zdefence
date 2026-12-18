import type {
  AbilityId,
  BarricadeTier,
  BaseTrack,
  EnemyType,
  MetaData,
  Settings,
  TowerLevel,
  TowerType,
  Vec2,
} from './types';

/** Global tuning. Values marked "draft" may be tuned by the combat team. */
export const GAME_TITLE = '잔열: AFTERHEAT';
export const CAMPAIGN_WAVES = 12;
export const GRID_W = 14;
export const GRID_H = 10;

export const START_SCRAP = 220;
export const START_CORE_HP = 100;
export const STARTING_DEFENDERS = 2;
export const MAX_DEFENDERS = 5;
export const SELL_REFUND_RATE = 0.5;
export const AUTO_REPAIR_FRACTION = 0.2;
export const BARRICADE_REPAIR_COST_PER_HP = 0.05;

export const WAVE_CLEAR_BASE_REWARD = 40;
export const WAVE_CLEAR_REWARD_PER_WAVE = 10;

export function getWaveClearReward(wave: number): number {
  return WAVE_CLEAR_BASE_REWARD + WAVE_CLEAR_REWARD_PER_WAVE * wave;
}

/** Shelter footprint centre in continuous tile coordinates (bottom-right base, 2x2 B tiles at 12..13, 8..9). */
export const BASE_CENTER: Vec2 = { x: 12.55, y: 8.25 };

/**
 * Visual + firing origins of the shelter defenders (up to 5) on the ground
 * firing apron: the protected cells directly adjacent to the 2×2 B-tile
 * shelter slab — (11,8)/(11,9) on the west side and (12,7)/(13,7) in front.
 * Kept outside the bunker roof/wall silhouette and off buildable road cells.
 */
export const DEFENDER_ANCHORS: readonly Vec2[] = [
  { x: 11.03, y: 9.52 },
  { x: 11.28, y: 9.0 },
  { x: 12.15, y: 7.75 },
  { x: 13.0, y: 7.55 },
  { x: 13.75, y: 7.75 },
];

export const DEFENDER_BASE_DAMAGE = 9;
export const DEFENDER_BASE_INTERVAL = 0.6;
export const DEFENDER_RANGE = 3.2;

/* ------------------------------------------------------------------ */
/* Barricades                                                          */
/* ------------------------------------------------------------------ */

export interface BarricadeTierDef {
  name: string;
  short: string;
  /** Tier 1: build cost. Tiers 2-4: upgrade cost from the previous tier. */
  cost: number;
  maxHp: number;
  description: string;
}

export const BARRICADE_TIER_ORDER: readonly BarricadeTier[] = [1, 2, 3, 4];

export const BARRICADE_TIERS: Record<BarricadeTier, BarricadeTierDef> = {
  1: {
    name: '허름한 바리게이트',
    short: '허름한',
    cost: 20,
    maxHp: 110,
    description: '철판과 타이어를 급하게 엮은 첫 방어선.',
  },
  2: {
    name: '보수된 바리게이트',
    short: '보수된',
    cost: 35,
    maxHp: 240,
    description: '판자를 덧대고 용접해 형태를 갖춘 바리게이트.',
  },
  3: {
    name: '견고한 바리게이트',
    short: '견고한',
    cost: 70,
    maxHp: 480,
    description: '철골과 콘크리트 블록으로 버티는 방호물.',
  },
  4: {
    name: '완성된 바리게이트',
    short: '완성된',
    cost: 130,
    maxHp: 900,
    description: '두꺼운 방호벽과 경고등까지 갖춘 최종 형태.',
  },
};

/* ------------------------------------------------------------------ */
/* Towers                                                              */
/* ------------------------------------------------------------------ */

export interface TowerLevelDef {
  name: string;
  /** Lv1: build cost. Lv2-4: upgrade cost from the previous level. */
  cost: number;
  damage: number;
  /** Range in tiles. */
  range: number;
  /** Seconds between shots before fire-rate modifiers. */
  interval: number;
  /** Grenade blast radius in tiles. */
  splashRadius?: number;
  /** Lv3+ grenade residual heat zone. */
  residualDps?: number;
  residualDuration?: number;
  residualRadius?: number;
  /** Lv4 grenade: secondary explosion strength as a fraction of blast damage. */
  chainFraction?: number;
  /** Lv3+ MG: movement slow applied per hit. */
  slowFactor?: number;
  slowDuration?: number;
  /** Lv4 MG: max fire-rate bonus while continuously firing the same target. */
  rampMax?: number;
  /** Lv4 pistol: execute threshold and bonus damage fraction. */
  executeThreshold?: number;
  executeBonus?: number;
  special: string;
}

export interface TowerDef {
  type: TowerType;
  /** Base family label. */
  label: string;
  role: string;
  /** Required armory level (0 = available from the start). */
  unlockArmoryLevel: number;
  levels: [TowerLevelDef, TowerLevelDef, TowerLevelDef, TowerLevelDef];
}

export const TOWER_TYPES: readonly TowerType[] = ['pistol', 'mg', 'grenade'];

export const TOWERS: Record<TowerType, TowerDef> = {
  pistol: {
    type: 'pistol',
    label: '권총감시탑',
    role: '긴 사거리 단일 저격탑',
    unlockArmoryLevel: 0,
    levels: [
      {
        name: '권총감시탑',
        cost: 60,
        damage: 16,
        range: 5.3,
        interval: 0.85,
        special: '긴 사거리에서 한 발씩 노리는 기본 단일 사격탑.',
      },
      {
        name: '개량 권총감시탑',
        cost: 50,
        damage: 22,
        range: 5.8,
        interval: 0.82,
        special: '사거리 +0.5, 피해 +38%. 감시등이 추가됩니다.',
      },
      {
        name: '정밀 권총감시탑',
        cost: 100,
        damage: 33,
        range: 6.2,
        interval: 0.72,
        special: '사거리 +0.4, 피해 +50%, 연사 +14%. 강화 방패가 붙습니다.',
      },
      {
        name: '처형자 감시탑',
        cost: 180,
        damage: 48,
        range: 6.6,
        interval: 0.62,
        executeThreshold: 0.35,
        executeBonus: 0.5,
        special: '체력 35% 이하 대상에게 피해 +50%. 장총과 대형 서치라이트.',
      },
    ],
  },
  mg: {
    type: 'mg',
    label: '기관총포탑',
    role: '짧은 사거리 고연사 포탑',
    unlockArmoryLevel: 1,
    levels: [
      {
        name: '기관총포탑',
        cost: 140,
        damage: 5.5,
        range: 3.8,
        interval: 0.11,
        special: '짧은 사거리에서 높은 연사로 질주자와 다수를 갈아내는 포탑.',
      },
      {
        name: '중기관총포탑',
        cost: 110,
        damage: 7,
        range: 4.1,
        interval: 0.105,
        special: '사거리 +0.3, 피해 +27%, 연사 +5%. 탄약통이 추가됩니다.',
      },
      {
        name: '제압 기관총포탑',
        cost: 200,
        damage: 8.6,
        range: 4.3,
        interval: 0.1,
        slowFactor: 0.2,
        slowDuration: 1,
        special: '명중한 대상의 이동속도를 1초간 20% 늦춥니다.',
      },
      {
        name: '폭풍 기관총포탑',
        cost: 340,
        damage: 10.5,
        range: 4.6,
        interval: 0.095,
        slowFactor: 0.3,
        slowDuration: 1,
        rampMax: 0.4,
        special: '제압 -30%. 같은 대상을 계속 쏘면 연사가 최대 +40%까지 가속합니다.',
      },
    ],
  },
  grenade: {
    type: 'grenade',
    label: '유탄발사기',
    role: '광역 폭발·절단 특화',
    unlockArmoryLevel: 2,
    levels: [
      {
        name: '유탄발사기',
        cost: 260,
        damage: 42,
        range: 6,
        interval: 2.6,
        splashRadius: 1.35,
        special: '포물선 유탄으로 범위 폭발. 밀집 무리와 바리게이트를 부수는 감염자에게 강합니다.',
      },
      {
        name: '개량 유탄발사기',
        cost: 190,
        damage: 62,
        range: 6.3,
        interval: 2.3,
        splashRadius: 1.5,
        special: '폭발 범위 +0.15, 피해 +48%, 재장전 단축.',
      },
      {
        name: '잔열 유탄발사기',
        cost: 340,
        damage: 78,
        range: 6.6,
        interval: 2.15,
        splashRadius: 1.6,
        residualDps: 14,
        residualDuration: 2.5,
        residualRadius: 1.2,
        special: '폭발 후 2.5초간 잔열 지대를 남겨 초당 피해를 줍니다.',
      },
      {
        name: '연쇄 유탄발사기',
        cost: 560,
        damage: 105,
        range: 7,
        interval: 2,
        splashRadius: 1.8,
        residualDps: 18,
        residualDuration: 3,
        residualRadius: 1.4,
        chainFraction: 0.5,
        special: '폭발로 죽은 적이 50% 위력으로 2차 폭발(연쇄 1회). 잔열 지대가 더 강해집니다.',
      },
    ],
  },
};

/* ------------------------------------------------------------------ */
/* Base upgrades                                                       */
/* ------------------------------------------------------------------ */

export interface BaseUpgradeDef {
  track: BaseTrack;
  label: string;
  summary: string;
  /** Costs for reaching Lv1, Lv2, Lv3. */
  costs: [number, number, number];
  /** Human-readable cumulative effect at Lv1, Lv2, Lv3. */
  effects: [string, string, string];
}

export const BASE_TRACKS: readonly BaseTrack[] = ['fortify', 'armory', 'survivors'];

export const BASE_UPGRADES: Record<BaseTrack, BaseUpgradeDef> = {
  fortify: {
    track: 'fortify',
    label: '방호 공사',
    summary: '바리게이트와 기지의 최대 내구도를 올립니다.',
    costs: [80, 160, 260],
    effects: [
      '바리게이트 최대 내구도 +15%, 기지 최대 내구도 +20',
      '바리게이트 최대 내구도 +30%, 기지 최대 내구도 +40',
      '바리게이트 최대 내구도 +50%, 기지 최대 내구도 +60',
    ],
  },
  armory: {
    track: 'armory',
    label: '무기고',
    summary: '새 포탑을 해금하고 마지막에 모든 타워를 강화합니다.',
    costs: [90, 180, 300],
    effects: ['기관총포탑 해금', '유탄발사기 해금', '모든 타워 피해 +15%'],
  },
  survivors: {
    track: 'survivors',
    label: '생존자 조직',
    summary: '기지 사격선의 방어 인원과 화력을 늘립니다.',
    costs: [70, 140, 240],
    effects: ['방어 인원 3명', '방어 인원 4명, 방어 피해 +15%', '방어 인원 5명, 방어 피해 +30%'],
  },
};

/** Indexed by fortify level 0..3. */
export const FORTIFY_BARRICADE_MULT = [1, 1.15, 1.3, 1.5] as const;
/** Indexed by fortify level 0..3. Added to START_CORE_HP. */
export const FORTIFY_CORE_BONUS = [0, 20, 40, 60] as const;
/** Indexed by survivors level 0..3. */
export const SURVIVOR_DAMAGE_MULT = [1, 1, 1.15, 1.3] as const;
/** Applied at armory Lv3. */
export const ARMORY_MAX_DAMAGE_MULT = 1.15;

export function getDefenderCount(levels: Record<BaseTrack, number>): number {
  return Math.min(MAX_DEFENDERS, STARTING_DEFENDERS + levels.survivors);
}

export function getCoreMaxHp(levels: Record<BaseTrack, number>): number {
  return START_CORE_HP + FORTIFY_CORE_BONUS[Math.max(0, Math.min(3, levels.fortify))];
}

export function getBarricadeMaxHp(tier: BarricadeTier, fortifyLevel: number): number {
  const mult = FORTIFY_BARRICADE_MULT[Math.max(0, Math.min(3, fortifyLevel))];
  // Decimal-safe half-up rounding: 110 * 1.15 is 126.49999999999999 in IEEE754,
  // but mathematically 126.5 and must round up to 127 (SPEC 5/7).
  return Math.floor(BARRICADE_TIERS[tier].maxHp * mult + 0.5 + 1e-9);
}

export function getTowerDamageMult(armoryLevel: number): number {
  return armoryLevel >= 3 ? ARMORY_MAX_DAMAGE_MULT : 1;
}

export function getDefenderDamageMult(survivorsLevel: number): number {
  const lvl = Math.max(0, Math.min(3, survivorsLevel));
  return SURVIVOR_DAMAGE_MULT[lvl];
}

/* ------------------------------------------------------------------ */
/* Enemies                                                             */
/* ------------------------------------------------------------------ */

export interface EnemyDef {
  type: EnemyType;
  label: string;
  description: string;
  hp: number;
  /** Tiles per second. */
  speed: number;
  /** Body radius in tiles. */
  radius: number;
  breachDamage: number;
  attackDamage: number;
  /** Seconds between hits on a barricade. */
  attackInterval: number;
  /** Lower = more willing to smash through barricades instead of detouring. */
  barricadeBreakFactor: number;
  reward: number;
  isBoss: boolean;
  /** Blast damage multiplier applied to each present limb's integrity. */
  limbVulnerability: number;
  /* Screamer only */
  screamInterval?: number;
  screamRadius?: number;
  screamHaste?: number;
  screamDuration?: number;
}

export const ENEMIES: Record<EnemyType, EnemyDef> = {
  walker: {
    type: 'walker',
    label: '배회자',
    description: '중간 속도·체력의 기본 감염자. 쓰러질 듯 절뚝이다가도 멈추지 않습니다.',
    hp: 46,
    speed: 1.05,
    radius: 0.24,
    breachDamage: 4,
    attackDamage: 14,
    attackInterval: 1,
    barricadeBreakFactor: 0.9,
    reward: 5,
    isBoss: false,
    limbVulnerability: 1.5,
  },
  runner: {
    type: 'runner',
    label: '질주자',
    description: '빠르고 약한 사족보행 감염자. 우회로를 선호합니다.',
    hp: 28,
    speed: 2.05,
    radius: 0.2,
    breachDamage: 3,
    attackDamage: 8,
    attackInterval: 0.7,
    barricadeBreakFactor: 1.7,
    reward: 5,
    isBoss: false,
    limbVulnerability: 1.7,
  },
  brute: {
    type: 'brute',
    label: '파괴자',
    description: '느리고 단단하며 바리게이트를 적극적으로 부수는 비대칭 거구.',
    hp: 240,
    speed: 0.58,
    radius: 0.36,
    breachDamage: 12,
    attackDamage: 44,
    attackInterval: 1.25,
    barricadeBreakFactor: 0.35,
    reward: 18,
    isBoss: false,
    limbVulnerability: 0.6,
  },
  screamer: {
    type: 'screamer',
    label: '비명자',
    description: '주기적으로 열파를 내질러 주변 감염자를 가속합니다.',
    hp: 75,
    speed: 0.95,
    radius: 0.24,
    breachDamage: 5,
    attackDamage: 10,
    attackInterval: 1,
    barricadeBreakFactor: 1.1,
    reward: 12,
    isBoss: false,
    limbVulnerability: 1.1,
    screamInterval: 6,
    screamRadius: 2.6,
    screamHaste: 0.3,
    screamDuration: 2.5,
  },
  colossus: {
    type: 'colossus',
    label: '거대체',
    description: '여러 신체가 융합된 보스. 체력이 줄면 몸이 갈라지고 사족으로 돌진합니다.',
    hp: 1300,
    speed: 0.42,
    radius: 0.62,
    breachDamage: 30,
    attackDamage: 110,
    attackInterval: 1.6,
    barricadeBreakFactor: 0.3,
    reward: 120,
    isBoss: true,
    limbVulnerability: 0,
  },
};

export const ENEMY_TYPES: readonly EnemyType[] = ['walker', 'runner', 'brute', 'screamer', 'colossus'];

/** Non-boss "발악" threshold and speed bonus. */
export const ENRAGED_HP_RATIO = 0.3;
export const ENRAGED_SPEED_BONUS = 0.25;
/** Boss phase thresholds. */
export const BOSS_PHASE2_RATIO = 0.5;
export const BOSS_PHASE3_RATIO = 0.25;
/** Crawler movement / attack penalties when legs are lost. */
export const CRAWL_SPEED_FACTOR = 0.35;
export const ONE_LEG_SPEED_FACTOR = 0.65;

/* ------------------------------------------------------------------ */
/* Abilities                                                           */
/* ------------------------------------------------------------------ */

export interface AbilityDef {
  id: AbilityId;
  label: string;
  hotkey: string;
  cooldown: number;
  description: string;
  /* flare */
  radius?: number;
  stunDuration?: number;
  bossStunDuration?: number;
  /* overdrive */
  duration?: number;
  fireRateBonus?: number;
}

export const ABILITY_DEFS: Record<AbilityId, AbilityDef> = {
  flare: {
    id: 'flare',
    label: '섬광탄',
    hotkey: 'Q',
    cooldown: 35,
    radius: 2.3,
    stunDuration: 2.5,
    bossStunDuration: 1,
    description: '지정 지점에 섬광을 터뜨려 범위 내 감염자를 기절시킵니다. 보스는 더 짧게 기절합니다.',
  },
  overdrive: {
    id: 'overdrive',
    label: '집중 포화',
    hotkey: 'E',
    cooldown: 45,
    duration: 6,
    fireRateBonus: 0.4,
    description: '6초간 모든 타워와 생존자의 연사속도를 40% 높입니다.',
  },
};

export const ABILITY_ORDER: readonly AbilityId[] = ['flare', 'overdrive'];

/* ------------------------------------------------------------------ */
/* Defaults                                                            */
/* ------------------------------------------------------------------ */

export const DEFAULT_SETTINGS: Settings = {
  volume: 0.7,
  muted: false,
  grain: true,
  shake: true,
  reducedMotion: false,
};

export const DEFAULT_META: MetaData = {
  bestWave: 0,
  clears: 0,
  totalKills: 0,
  tutorialSeen: false,
};

/** Helper used by UI and combat to read a tower tier. */
export function getTowerLevelDef(type: TowerType, level: TowerLevel): TowerLevelDef {
  return TOWERS[type].levels[level - 1];
}
