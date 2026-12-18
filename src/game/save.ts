/**
 * Persistence for 잔열: AFTERHEAT (CONTRACTS 2.3).
 *
 * - Run save: `zdefence.save.v1` (validated thoroughly before use)
 * - Meta:     `zdefence.meta.v1`  (merged with defaults, sanitized)
 * - Settings: `zdefence.settings.v1` (merged with defaults, volume clamped 0..1)
 *
 * Every localStorage access is guarded: unavailable storage, quota errors,
 * security exceptions and corrupt JSON never throw to the caller.
 */
import {
  BASE_TRACKS,
  CAMPAIGN_WAVES,
  DEFAULT_META,
  DEFAULT_SETTINGS,
  GRID_H,
  GRID_W,
  TOWER_TYPES,
  getBarricadeMaxHp,
  getCoreMaxHp,
} from './config';
import { TOWER_PADS, cellCenter, isBarricadeBuildableCell } from './map';
import type {
  Barricade,
  BarricadeTier,
  BaseState,
  BaseTrack,
  CellCoord,
  MetaData,
  RunSaveV1,
  RunStats,
  Settings,
  Tower,
} from './types';

export const SAVE_KEY = 'zdefence.save.v1';
export const META_KEY = 'zdefence.meta.v1';
export const SETTINGS_KEY = 'zdefence.settings.v1';

export interface StorageLike {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
  removeItem(k: string): void;
}

const HP_TOLERANCE = 1e-6;
const CENTER_TOLERANCE = 1e-6;
const MAX_WAVE = 100000;
const MAX_INT = Number.MAX_SAFE_INTEGER;

const TOWER_TYPE_SET: ReadonlySet<string> = new Set<string>(TOWER_TYPES);

/* ------------------------------------------------------------------ */
/* Safe storage access                                                 */
/* ------------------------------------------------------------------ */

function resolveStorage(storage?: StorageLike): StorageLike | null {
  if (storage) return storage;
  try {
    if (typeof window === 'undefined') return null;
    const candidate = window.localStorage;
    if (
      candidate &&
      typeof candidate.getItem === 'function' &&
      typeof candidate.setItem === 'function' &&
      typeof candidate.removeItem === 'function'
    ) {
      return candidate;
    }
  } catch {
    // localStorage unavailable (privacy mode, sandboxed iframe, Node, ...).
  }
  return null;
}

function safeGet(storage: StorageLike | null, key: string): string | null {
  if (!storage) return null;
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function safeSet(storage: StorageLike | null, key: string, value: string): boolean {
  if (!storage) return false;
  try {
    storage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function safeRemove(storage: StorageLike | null, key: string): void {
  if (!storage) return;
  try {
    storage.removeItem(key);
  } catch {
    // Ignore: removing a save must never break gameplay.
  }
}

function parseJson(raw: string | null): unknown {
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

/* ------------------------------------------------------------------ */
/* Validation primitives                                               */
/* ------------------------------------------------------------------ */

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonNegFinite(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0;
}

function isPositiveFinite(value: unknown): value is number {
  return isFiniteNumber(value) && value > 0;
}

function isIntInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

function isCell(value: unknown): value is CellCoord {
  return (
    isRecord(value) &&
    isIntInRange(value.x, 0, GRID_W - 1) &&
    isIntInRange(value.y, 0, GRID_H - 1)
  );
}

function isValidBarricade(value: unknown, fortifyLevel: number): value is Barricade {
  if (!isRecord(value)) return false;
  if (!isIntInRange(value.id, 0, MAX_INT)) return false;
  if (!isIntInRange(value.tier, 1, 4)) return false;
  if (!isCell(value.cell)) return false;
  // Barricades live only on buildable road cells (SPEC 4/5).
  if (!isBarricadeBuildableCell(value.cell.x, value.cell.y)) return false;
  const center = cellCenter(value.cell);
  if (!isFiniteNumber(value.x) || !isFiniteNumber(value.y)) return false;
  if (
    Math.abs(value.x - center.x) > CENTER_TOLERANCE ||
    Math.abs(value.y - center.y) > CENTER_TOLERANCE
  ) {
    return false;
  }
  if (!isPositiveFinite(value.hp) || !isPositiveFinite(value.maxHp)) return false;
  // Max HP is a pure function of tier × fortify multiplier; a mismatch is a corrupt/tampered save.
  if (value.maxHp !== getBarricadeMaxHp(value.tier as BarricadeTier, fortifyLevel)) return false;
  if (value.hp > value.maxHp + HP_TOLERANCE) return false;
  if (!isNonNegFinite(value.totalInvested)) return false;
  return true;
}

function isValidTower(value: unknown): value is Tower {
  if (!isRecord(value)) return false;
  if (!isIntInRange(value.id, 0, MAX_INT)) return false;
  if (typeof value.type !== 'string' || !TOWER_TYPE_SET.has(value.type)) return false;
  if (!isIntInRange(value.level, 1, 4)) return false;
  if (!isIntInRange(value.padIndex, 0, TOWER_PADS.length - 1)) return false;
  if (!isCell(value.cell)) return false;
  const pad = TOWER_PADS[value.padIndex];
  if (!pad) return false;
  // Towers sit on a fixed pad: padIndex, cell and coordinates must all agree.
  if (value.cell.x !== pad.cell.x || value.cell.y !== pad.cell.y) return false;
  if (!isFiniteNumber(value.x) || !isFiniteNumber(value.y)) return false;
  if (
    Math.abs(value.x - pad.x) > CENTER_TOLERANCE ||
    Math.abs(value.y - pad.y) > CENTER_TOLERANCE
  ) {
    return false;
  }
  if (!isNonNegFinite(value.cooldown)) return false;
  if (!(value.targetId === null || isFiniteNumber(value.targetId))) return false;
  if (!isFiniteNumber(value.angle)) return false;
  if (!isFiniteNumber(value.ramp) || value.ramp < 0 || value.ramp > 1) return false;
  if (!isNonNegFinite(value.totalInvested)) return false;
  return true;
}

function isValidBaseState(value: unknown): value is BaseState {
  if (!isRecord(value)) return false;
  // hp === 0 is the defeat state: such a run can never be resumed from a save (SPEC 3/11).
  if (!isPositiveFinite(value.hp) || !isPositiveFinite(value.maxHp)) return false;
  if (!isRecord(value.levels)) return false;
  const levels = value.levels;
  for (const track of BASE_TRACKS) {
    if (!isIntInRange(levels[track], 0, 3)) return false;
  }
  const expectedMaxHp = getCoreMaxHp({
    fortify: levels.fortify as number,
    armory: levels.armory as number,
    survivors: levels.survivors as number,
  });
  if (value.maxHp !== expectedMaxHp) return false;
  if (value.hp > value.maxHp + HP_TOLERANCE) return false;
  return true;
}

function isValidStats(value: unknown): value is RunStats {
  if (!isRecord(value)) return false;
  if (!isNonNegFinite(value.kills)) return false;
  if (!isNonNegFinite(value.scrapEarned)) return false;
  if (!isNonNegFinite(value.barricadesLost)) return false;
  if (!isNonNegFinite(value.enemiesBreached)) return false;
  if (!isNonNegFinite(value.timePlayed)) return false;
  return true;
}

/* ------------------------------------------------------------------ */
/* Run save                                                            */
/* ------------------------------------------------------------------ */

/** Thorough structural validation of a run save (version 1). */
export function isValidRunSave(value: unknown): value is RunSaveV1 {
  if (!isRecord(value)) return false;
  if (value.version !== 1) return false;
  if (!isFiniteNumber(value.savedAt)) return false;
  if (!isFiniteNumber(value.seed) || !isFiniteNumber(value.rngState)) return false;
  if (!isIntInRange(value.wave, 1, MAX_WAVE)) return false;
  if (typeof value.endless !== 'boolean') return false;
  // A campaign checkpoint never sits past wave 12; endless checkpoints start at wave 13.
  if (value.endless) {
    if (value.wave < CAMPAIGN_WAVES + 1) return false;
  } else if (value.wave > CAMPAIGN_WAVES) {
    return false;
  }
  if (!isNonNegFinite(value.scrap)) return false;
  if (!isValidBaseState(value.base)) return false;

  const barricadesRaw = value.barricades;
  const towersRaw = value.towers;
  if (!Array.isArray(barricadesRaw) || !Array.isArray(towersRaw)) return false;

  const seenIds = new Set<number>();
  const barricadeCells = new Set<string>();
  const fortifyLevel = value.base.levels.fortify;

  for (const item of barricadesRaw) {
    if (!isValidBarricade(item, fortifyLevel)) return false;
    if (seenIds.has(item.id)) return false;
    seenIds.add(item.id);
    const cellKey = `${item.cell.x},${item.cell.y}`;
    if (barricadeCells.has(cellKey)) return false;
    barricadeCells.add(cellKey);
  }

  const padIndices = new Set<number>();
  const towerCells = new Set<string>();

  for (const item of towersRaw) {
    if (!isValidTower(item)) return false;
    if (seenIds.has(item.id)) return false;
    seenIds.add(item.id);
    if (padIndices.has(item.padIndex)) return false;
    padIndices.add(item.padIndex);
    const cellKey = `${item.cell.x},${item.cell.y}`;
    if (towerCells.has(cellKey) || barricadeCells.has(cellKey)) return false;
    towerCells.add(cellKey);
  }

  if (!isValidStats(value.stats)) return false;
  const nextId = value.nextId;
  if (!isIntInRange(nextId, 1, MAX_INT)) return false;
  for (const id of seenIds) {
    if (nextId <= id) return false;
  }
  if (!isNonNegFinite(value.totalTime)) return false;
  return true;
}

function cloneBarricade(barricade: Barricade): Barricade {
  return {
    id: barricade.id,
    tier: barricade.tier,
    cell: { x: barricade.cell.x, y: barricade.cell.y },
    x: barricade.x,
    y: barricade.y,
    hp: barricade.hp,
    maxHp: barricade.maxHp,
    totalInvested: barricade.totalInvested,
  };
}

function cloneTower(tower: Tower): Tower {
  return {
    id: tower.id,
    type: tower.type,
    level: tower.level,
    padIndex: tower.padIndex,
    cell: { x: tower.cell.x, y: tower.cell.y },
    x: tower.x,
    y: tower.y,
    cooldown: tower.cooldown,
    targetId: tower.targetId,
    angle: tower.angle,
    ramp: tower.ramp,
    totalInvested: tower.totalInvested,
  };
}

/** Deep, field-for-field copy of a valid run save (strips unknown extra keys). */
export function cloneRunSave(save: RunSaveV1): RunSaveV1 {
  const levels: Record<BaseTrack, number> = {
    fortify: save.base.levels.fortify,
    armory: save.base.levels.armory,
    survivors: save.base.levels.survivors,
  };
  return {
    version: 1,
    savedAt: save.savedAt,
    seed: save.seed,
    rngState: save.rngState,
    wave: save.wave,
    endless: save.endless,
    scrap: save.scrap,
    base: { hp: save.base.hp, maxHp: save.base.maxHp, levels },
    barricades: save.barricades.map(cloneBarricade),
    towers: save.towers.map(cloneTower),
    stats: {
      kills: save.stats.kills,
      scrapEarned: save.stats.scrapEarned,
      barricadesLost: save.stats.barricadesLost,
      enemiesBreached: save.stats.enemiesBreached,
      timePlayed: save.stats.timePlayed,
    },
    nextId: save.nextId,
    totalTime: save.totalTime,
  };
}

/** Loads and validates the run save; returns null when absent, corrupt or invalid. */
export function loadRunSave(storage?: StorageLike): RunSaveV1 | null {
  const parsed = parseJson(safeGet(resolveStorage(storage), SAVE_KEY));
  if (!isValidRunSave(parsed)) return null;
  return cloneRunSave(parsed);
}

/**
 * Validates and writes the run save with `version: 1` guaranteed.
 * Returns false (never throws) when storage is unavailable, throws, or the save is invalid.
 */
export function writeRunSave(save: RunSaveV1, storage?: StorageLike): boolean {
  const target = resolveStorage(storage);
  if (!target) return false;
  try {
    const candidate = { ...(save as RunSaveV1), version: 1 as const };
    if (!isValidRunSave(candidate)) return false;
    return safeSet(target, SAVE_KEY, JSON.stringify(cloneRunSave(candidate)));
  } catch {
    return false;
  }
}

/** Removes the run save (no-op when storage is unavailable or throws). */
export function clearRunSave(storage?: StorageLike): void {
  safeRemove(resolveStorage(storage), SAVE_KEY);
}

/* ------------------------------------------------------------------ */
/* Meta                                                                */
/* ------------------------------------------------------------------ */

function toNonNegInt(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return fallback;
  return Math.min(Math.floor(value), MAX_INT);
}

/** Normalizes any value into a fresh, valid MetaData object. */
export function sanitizeMeta(input: unknown): MetaData {
  const source = isRecord(input) ? input : {};
  return {
    bestWave: toNonNegInt(source.bestWave, DEFAULT_META.bestWave),
    clears: toNonNegInt(source.clears, DEFAULT_META.clears),
    totalKills: toNonNegInt(source.totalKills, DEFAULT_META.totalKills),
    tutorialSeen:
      typeof source.tutorialSeen === 'boolean' ? source.tutorialSeen : DEFAULT_META.tutorialSeen,
  };
}

/** Loads meta, merging with defaults and sanitizing invalid fields. */
export function loadMeta(storage?: StorageLike): MetaData {
  const parsed = parseJson(safeGet(resolveStorage(storage), META_KEY));
  return sanitizeMeta(parsed);
}

/** Sanitizes and writes meta. Returns false (never throws) on failure. */
export function writeMeta(meta: MetaData, storage?: StorageLike): boolean {
  const target = resolveStorage(storage);
  if (!target) return false;
  try {
    return safeSet(target, META_KEY, JSON.stringify(sanitizeMeta(meta)));
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* Settings                                                            */
/* ------------------------------------------------------------------ */

function clampVolume(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(1, value));
}

function sanitizeBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

/** Normalizes any value into a fresh Settings object (volume clamped 0..1). */
export function sanitizeSettings(input: unknown): Settings {
  const source = isRecord(input) ? input : {};
  return {
    volume: clampVolume(source.volume, DEFAULT_SETTINGS.volume),
    muted: sanitizeBoolean(source.muted, DEFAULT_SETTINGS.muted),
    grain: sanitizeBoolean(source.grain, DEFAULT_SETTINGS.grain),
    shake: sanitizeBoolean(source.shake, DEFAULT_SETTINGS.shake),
    reducedMotion: sanitizeBoolean(source.reducedMotion, DEFAULT_SETTINGS.reducedMotion),
  };
}

/** Loads settings, merging with defaults; volume is clamped to 0..1. */
export function loadSettings(storage?: StorageLike): Settings {
  const parsed = parseJson(safeGet(resolveStorage(storage), SETTINGS_KEY));
  return sanitizeSettings(parsed);
}

/** Sanitizes (clamps volume, ensures booleans) and writes settings. Returns false on failure. */
export function writeSettings(settings: Settings, storage?: StorageLike): boolean {
  const target = resolveStorage(storage);
  if (!target) return false;
  try {
    return safeSet(target, SETTINGS_KEY, JSON.stringify(sanitizeSettings(settings)));
  } catch {
    return false;
  }
}
