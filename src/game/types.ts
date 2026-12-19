/**
 * 잔열: AFTERHEAT — shared data contracts.
 *
 * Coordinate system
 * -----------------
 * All gameplay coordinates live on a tile grid (`x` = progress toward the
 * shelter, `y` = lateral). Cell centers are `(cx + 0.5, cy + 0.5)`.
 * The renderer owns the projection from tile coordinates to screen pixels.
 */

export type Vec2 = { x: number; y: number };
export type CellCoord = { x: number; y: number };

export type GamePhase = 'prep' | 'combat' | 'victory' | 'defeat';
export type TowerType = 'pistol' | 'mg' | 'grenade';
export type TowerLevel = 1 | 2 | 3 | 4;
export type BarricadeTier = 1 | 2 | 3 | 4;
export type BaseTrack = 'fortify' | 'armory' | 'survivors';
export type EnemyType = 'walker' | 'runner' | 'brute' | 'screamer' | 'colossus';
export type AbilityId = 'flare' | 'overdrive';
export type LimbId = 'leftArm' | 'rightArm' | 'leftLeg' | 'rightLeg';
export type DamageKind = 'pistol' | 'mg' | 'grenade' | 'chain' | 'residual' | 'flare' | 'defender';
export type ToolId = 'barricade' | TowerType;
export type TileKind = 'blocked' | 'road' | 'protected' | 'pad' | 'base';
export type EnemyVariant = 'normal' | 'maimed';
export type EnemyMoveState = 'moving' | 'attacking' | 'stunned';

export interface LimbSet {
  leftArm: boolean;
  rightArm: boolean;
  leftLeg: boolean;
  rightLeg: boolean;
}

export const ALL_LIMBS: LimbSet = {
  leftArm: true,
  rightArm: true,
  leftLeg: true,
  rightLeg: true,
};

export const LIMB_IDS: readonly LimbId[] = ['leftArm', 'rightArm', 'leftLeg', 'rightLeg'];

/** A single infected unit. Sim-owned; renderers only read it. */
export interface Enemy {
  id: number;
  type: EnemyType;
  variant: EnemyVariant;
  /** Continuous tile position. */
  x: number;
  y: number;
  hp: number;
  maxHp: number;
  /** Base movement speed in tiles/second before status multipliers. */
  speed: number;
  /** Body radius in tiles (used for spacing, splash / visual scale). */
  radius: number;
  moveState: EnemyMoveState;
  /** Barricade currently being attacked, or null. */
  attackBarricadeId: number | null;
  /** Seconds until the next barricade hit while attacking. */
  attackTimer: number;
  /** Remaining stun seconds (flare). */
  stunTimer: number;
  /** Remaining suppression seconds (MG Lv3+). */
  slowTimer: number;
  /** Suppression slow amount, e.g. 0.2 = -20% move speed. */
  slowFactor: number;
  /** Remaining screamer haste seconds. */
  hasteTimer: number;
  /** Screamer haste amount, e.g. 0.3 = +30% move speed. */
  hasteFactor: number;
  /** Non-boss "발악": hp <= 30% and still has at least one leg. Boss: phase >= 2. */
  enraged: boolean;
  /** 1 = normal, 2 = boss <= 50% hp, 3 = boss <= 25% hp. Always 1 for non-boss. */
  bossPhase: 1 | 2 | 3;
  /** Which limbs are still attached. Blasts can remove limbs from non-bosses. */
  limbs: LimbSet;
  /** Remaining limb integrity 0..1 for each limb; 0 when the limb is gone. */
  limbIntegrity: Record<LimbId, number>;
  /** Decays to 0; lets renderers react to fresh hits. */
  hitFlash: number;
  /** True while standing inside a residual heat zone. */
  burning: boolean;
}

export interface Tower {
  id: number;
  type: TowerType;
  level: TowerLevel;
  padIndex: number;
  cell: CellCoord;
  /** Continuous tile position of the tower (pad center). */
  x: number;
  y: number;
  /** Seconds until the next shot. */
  cooldown: number;
  targetId: number | null;
  /** World-space aim angle in radians (atan2(dy, dx) in tile coords). */
  angle: number;
  /** MG Lv4 continuous-fire ramp, 0..1. */
  ramp: number;
  totalInvested: number;
}

export interface Barricade {
  id: number;
  tier: BarricadeTier;
  cell: CellCoord;
  /** Continuous tile position (cell center). */
  x: number;
  y: number;
  hp: number;
  maxHp: number;
  totalInvested: number;
}

/** In-flight grenade. Planar position is interpolated linearly from → to. */
export interface Projectile {
  id: number;
  kind: 'grenade';
  sourceTowerId: number;
  towerLevel: TowerLevel;
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  x: number;
  y: number;
  elapsed: number;
  duration: number;
}

/** Residual heat zone left by Lv3+ grenades. */
export interface HeatZone {
  id: number;
  x: number;
  y: number;
  radius: number;
  remaining: number;
  totalDuration: number;
  dps: number;
  sourceLevel: TowerLevel;
}

export interface BaseState {
  hp: number;
  maxHp: number;
  /** Upgrade levels 0..3. 0 = not upgraded, 3 = max. */
  levels: Record<BaseTrack, number>;
}

export interface AbilitiesState {
  /** Remaining cooldown seconds per ability. Reset to 0 at wave start. */
  cooldown: Record<AbilityId, number>;
  /** Remaining overdrive seconds (0 when inactive). */
  overdriveTimer: number;
}

/** One scheduled spawn. Times are seconds from wave start. */
export interface SpawnEntry {
  at: number;
  type: EnemyType;
  variant: EnemyVariant;
  /** Initial limb layout for 'maimed' variants; omitted = all limbs present. */
  limbs?: LimbSet;
  hpMultiplier: number;
  speedMultiplier: number;
  rewardMultiplier: number;
}

export interface WaveRuntime {
  wave: number;
  name: string;
  isBoss: boolean;
  entries: SpawnEntry[];
  nextIndex: number;
  elapsed: number;
  total: number;
  killed: number;
  breached: number;
}

export interface RunStats {
  kills: number;
  scrapEarned: number;
  barricadesLost: number;
  enemiesBreached: number;
  timePlayed: number;
}

export interface GameState {
  phase: GamePhase;
  /** True after the player chooses to continue past wave 12. */
  endless: boolean;
  /** Prep: upcoming wave. Combat: current wave. Victory/defeat: last wave. */
  wave: number;
  scrap: number;
  base: BaseState;
  barricades: Barricade[];
  towers: Tower[];
  enemies: Enemy[];
  projectiles: Projectile[];
  heatZones: HeatZone[];
  abilities: AbilitiesState;
  waveRuntime: WaveRuntime | null;
  stats: RunStats;
  seed: number;
  rngState: number;
  nextId: number;
  /** Total simulated run time in seconds. */
  totalTime: number;
}

export interface WaveCompositionItem {
  type: EnemyType;
  count: number;
  maimed: number;
}

export interface WavePreview {
  wave: number;
  name: string;
  isBoss: boolean;
  total: number;
  items: WaveCompositionItem[];
}

export type ActionError =
  | 'not_prep'
  | 'not_combat'
  | 'wrong_phase'
  | 'invalid_cell'
  | 'occupied'
  | 'insufficient_scrap'
  | 'locked'
  | 'max_level'
  | 'not_found'
  | 'cooldown'
  | 'invalid_target'
  | 'nothing_to_repair'
  | 'unknown';

export type ActionResult =
  | { ok: true; cost?: number; refund?: number; message?: string }
  | { ok: false; reason: ActionError; message: string };

/** Predicted standard (walker) routes, continuous tile coordinates. */
export interface PathPreview {
  routes: Vec2[][];
  /** Barricade cells that walker-class flow would break through. */
  breachCells: CellCoord[];
  /** Total number of steps along the primary route. */
  routeLength: number;
}

export interface RenderEffects {
  grain: boolean;
  shake: boolean;
  reducedMotion: boolean;
}

/** UI-driven overlay state consumed by the renderer each frame. */
export interface RenderOverlay {
  activeTool: ToolId | null;
  activeAbility: AbilityId | null;
  hoverCell: CellCoord | null;
  pointerWorld: Vec2 | null;
  selected: { kind: 'barricade' | 'tower'; id: number } | null;
  validCells: CellCoord[];
  pathPreview: PathPreview | null;
  showPathPreview: boolean;
  effects: RenderEffects;
  /** Title/attract backdrop: renderer draws a dense showcase swarm + reticle. */
  attractMode?: boolean;
}

/* ------------------------------------------------------------------ */
/* Events emitted by the simulation for FX / audio / UI                */
/* ------------------------------------------------------------------ */

export interface ShotEvent {
  type: 'shot';
  towerId: number;
  towerType: TowerType;
  level: TowerLevel;
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
}

export interface DefenderShotEvent {
  type: 'defenderShot';
  slot: number;
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
}

export interface GrenadeLaunchedEvent {
  type: 'grenadeLaunched';
  projectileId: number;
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  duration: number;
  level: TowerLevel;
}

export interface ExplosionEvent {
  type: 'explosion';
  x: number;
  y: number;
  radius: number;
  kind: 'grenade' | 'chain';
  level: TowerLevel;
}

export interface DamageEvent {
  type: 'damage';
  enemyId: number;
  enemyType: EnemyType;
  x: number;
  y: number;
  damage: number;
  kind: DamageKind;
}

export interface LimbSeveredEvent {
  type: 'limbSevered';
  enemyId: number;
  enemyType: EnemyType;
  limb: LimbId;
  x: number;
  y: number;
  kind: DamageKind;
}

export interface EnemyKilledEvent {
  type: 'enemyKilled';
  enemyId: number;
  enemyType: EnemyType;
  x: number;
  y: number;
  kind: DamageKind;
  reward: number;
  limbs: LimbSet;
}

export interface EnemyBreachedEvent {
  type: 'enemyBreached';
  enemyId: number;
  enemyType: EnemyType;
  x: number;
  y: number;
  damage: number;
  coreHp: number;
}

export interface BossPhaseEvent {
  type: 'bossPhase';
  enemyId: number;
  phase: 2 | 3;
  x: number;
  y: number;
}

export interface ScreamEvent {
  type: 'scream';
  enemyId: number;
  x: number;
  y: number;
  radius: number;
}

export interface BarricadeBuiltEvent {
  type: 'barricadeBuilt';
  id: number;
  tier: BarricadeTier;
  x: number;
  y: number;
}

export interface BarricadeUpgradedEvent {
  type: 'barricadeUpgraded';
  id: number;
  tier: BarricadeTier;
  x: number;
  y: number;
}

export interface BarricadeHitEvent {
  type: 'barricadeHit';
  id: number;
  tier: BarricadeTier;
  x: number;
  y: number;
}

export interface BarricadeBrokenEvent {
  type: 'barricadeBroken';
  id: number;
  tier: BarricadeTier;
  x: number;
  y: number;
}

export interface BarricadeSoldEvent {
  type: 'barricadeSold';
  id: number;
  x: number;
  y: number;
  refund: number;
}

export interface TowerBuiltEvent {
  type: 'towerBuilt';
  id: number;
  towerType: TowerType;
  level: TowerLevel;
  padIndex: number;
  x: number;
  y: number;
}

export interface TowerUpgradedEvent {
  type: 'towerUpgraded';
  id: number;
  towerType: TowerType;
  level: TowerLevel;
  x: number;
  y: number;
}

export interface TowerSoldEvent {
  type: 'towerSold';
  id: number;
  towerType: TowerType;
  x: number;
  y: number;
  refund: number;
}

export interface BaseUpgradedEvent {
  type: 'baseUpgraded';
  track: BaseTrack;
  level: number;
  cost: number;
}

export interface RepairAllEvent {
  type: 'repairAll';
  cost: number;
  repaired: number;
}

export interface WaveStartEvent {
  type: 'waveStart';
  wave: number;
  total: number;
  isBoss: boolean;
  name: string;
}

export interface WaveClearEvent {
  type: 'waveClear';
  wave: number;
  reward: number;
  nextWave: number | null;
}

export interface AbilityFlareEvent {
  type: 'abilityFlare';
  x: number;
  y: number;
  radius: number;
  stunDuration: number;
}

export interface AbilityOverdriveEvent {
  type: 'abilityOverdrive';
  duration: number;
}

export interface VictoryEvent {
  type: 'victory';
  wave: number;
}

export interface DefeatEvent {
  type: 'defeat';
  wave: number;
  kills: number;
}

export type GameEvent =
  | ShotEvent
  | DefenderShotEvent
  | GrenadeLaunchedEvent
  | ExplosionEvent
  | DamageEvent
  | LimbSeveredEvent
  | EnemyKilledEvent
  | EnemyBreachedEvent
  | BossPhaseEvent
  | ScreamEvent
  | BarricadeBuiltEvent
  | BarricadeUpgradedEvent
  | BarricadeHitEvent
  | BarricadeBrokenEvent
  | BarricadeSoldEvent
  | TowerBuiltEvent
  | TowerUpgradedEvent
  | TowerSoldEvent
  | BaseUpgradedEvent
  | RepairAllEvent
  | WaveStartEvent
  | WaveClearEvent
  | AbilityFlareEvent
  | AbilityOverdriveEvent
  | VictoryEvent
  | DefeatEvent;

/* ------------------------------------------------------------------ */
/* Persistence & settings                                              */
/* ------------------------------------------------------------------ */

export interface Settings {
  /** Master volume 0..1. */
  volume: number;
  muted: boolean;
  grain: boolean;
  shake: boolean;
  reducedMotion: boolean;
}

export interface MetaData {
  /** Highest wave reached in any run. */
  bestWave: number;
  /** Number of times wave 12 was cleared. */
  clears: number;
  totalKills: number;
  tutorialSeen: boolean;
}

/** Serializable checkpoint written only while in the prep phase. */
export interface RunSaveV1 {
  version: 1;
  savedAt: number;
  seed: number;
  rngState: number;
  wave: number;
  endless: boolean;
  scrap: number;
  base: BaseState;
  barricades: Barricade[];
  towers: Tower[];
  stats: RunStats;
  nextId: number;
  totalTime: number;
}
