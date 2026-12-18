/**
 * Economy helpers — pure cost / refund / effect calculations derived from config.ts.
 *
 * Every number comes from config.ts (single source of truth); this module only
 * wraps the lookups in the shapes `Game`, the HUD and tests need.
 */
import {
  BASE_TRACKS,
  BASE_UPGRADES,
  BARRICADE_REPAIR_COST_PER_HP,
  BARRICADE_TIERS,
  SELL_REFUND_RATE,
  TOWERS,
  getBarricadeMaxHp,
  getCoreMaxHp,
} from './config';
import type {
  Barricade,
  BarricadeTier,
  BaseTrack,
  TowerLevel,
  TowerType,
} from './types';

/** Floating point tolerance for deficit / repair calculations. */
const EPSILON = 1e-9;

/** Runtime guard for base upgrade track ids coming from untrusted input. */
export function isValidTrack(track: string): track is BaseTrack {
  return (BASE_TRACKS as readonly string[]).includes(track);
}

/** Scrap cost to build a fresh tier-1 barricade (20). */
export function getBarricadeBuildCost(): number {
  return BARRICADE_TIERS[1].cost;
}

/**
 * Scrap cost to upgrade a barricade from `fromTier` to the next tier,
 * or null when already at the max tier (4) / invalid tier.
 */
export function getBarricadeUpgradeCost(fromTier: BarricadeTier): number | null {
  if (typeof fromTier !== 'number' || !Number.isInteger(fromTier) || fromTier < 1 || fromTier >= 4) {
    return null;
  }
  return BARRICADE_TIERS[(fromTier + 1) as BarricadeTier].cost;
}

/** Scrap refunded when selling / demolishing: floor(totalInvested * SELL_REFUND_RATE). */
export function getBarricadeSellRefund(totalInvested: number): number {
  if (!Number.isFinite(totalInvested) || totalInvested <= 0) return 0;
  return Math.floor(totalInvested * SELL_REFUND_RATE);
}

/** Scrap cost to build a Lv1 tower of the given type. */
export function getTowerBuildCost(type: TowerType): number {
  return TOWERS[type].levels[0].cost;
}

/**
 * Scrap cost to upgrade a tower from `fromLevel` to the next level,
 * or null when already at Lv4 / invalid level.
 */
export function getTowerUpgradeCost(type: TowerType, fromLevel: TowerLevel): number | null {
  const def = TOWERS[type];
  if (!def) return null;
  if (typeof fromLevel !== 'number' || !Number.isInteger(fromLevel) || fromLevel < 1 || fromLevel >= 4) {
    return null;
  }
  return def.levels[fromLevel as 1 | 2 | 3].cost;
}

/** Scrap refunded when selling a tower: floor(totalInvested * SELL_REFUND_RATE). */
export function getTowerSellRefund(totalInvested: number): number {
  if (!Number.isFinite(totalInvested) || totalInvested <= 0) return 0;
  return Math.floor(totalInvested * SELL_REFUND_RATE);
}

/** Whether the tower type is unlocked at the given armory level. */
export function isTowerUnlocked(type: TowerType, armoryLevel: number): boolean {
  const def = TOWERS[type];
  if (!def) return false;
  return Number.isFinite(armoryLevel) && armoryLevel >= def.unlockArmoryLevel;
}

/**
 * "전체 보수" cost: ceil(sum of missing hp * BARRICADE_REPAIR_COST_PER_HP).
 * Returns 0 when nothing is damaged (deficits <= 1e-9 are treated as zero).
 */
export function getBarricadeRepairCost(barricades: readonly Barricade[]): number {
  if (!barricades || barricades.length === 0) return 0;
  let missing = 0;
  for (const barricade of barricades) {
    if (!barricade) continue;
    const deficit = barricade.maxHp - barricade.hp;
    if (Number.isFinite(deficit) && deficit > EPSILON) {
      missing += deficit;
    }
  }
  if (missing <= EPSILON) return 0;
  const raw = missing * BARRICADE_REPAIR_COST_PER_HP;
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  // Snap values within epsilon of an integer to that integer before ceiling so
  // e.g. 60 * 0.05 = 3.0000000000000004 does not round up to 4.
  const nearest = Math.round(raw);
  if (Math.abs(raw - nearest) <= EPSILON) return Math.max(0, nearest);
  return Math.max(0, Math.ceil(raw));
}

/**
 * Scrap cost for the next level of a base upgrade track (0 -> 1 -> 2 -> 3),
 * or null when the track is maxed / invalid.
 */
export function getBaseUpgradeCost(track: BaseTrack, currentLevel: number): number | null {
  if (!isValidTrack(track)) return null;
  if (typeof currentLevel !== 'number' || !Number.isInteger(currentLevel) || currentLevel < 0 || currentLevel > 2) {
    return null;
  }
  return BASE_UPGRADES[track].costs[currentLevel];
}

/** Barricade max hp at a tier with the given fortify level (wraps config). */
export function getBarricadeMaxHpAt(tier: BarricadeTier, fortifyLevel: number): number {
  return getBarricadeMaxHp(tier, fortifyLevel);
}

/** Shelter max hp for the given base upgrade levels (wraps config). */
export function getCoreMaxHpAt(levels: Record<BaseTrack, number>): number {
  return getCoreMaxHp(levels);
}
