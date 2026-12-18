import { CAMPAIGN_WAVES, ENEMIES } from '../game/config';
import type { GameState, MetaData, RenderEffects, Settings } from '../game/types';
import type { UiState } from '../ui/types';

/** Floating-point safe equality isn't needed here; these helpers only use integers. */
function safeWave(wave: number): number {
  return typeof wave === 'number' && Number.isFinite(wave) ? Math.max(0, Math.floor(wave)) : 0;
}

function safeKillsDelta(killsDelta: number): number {
  return typeof killsDelta === 'number' && Number.isFinite(killsDelta)
    ? Math.max(0, Math.floor(killsDelta))
    : 0;
}

function safeCounter(value: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

export function createDefaultUi(
  meta: MetaData,
  settings: Settings,
  overrides?: Partial<UiState>,
): UiState {
  const base: UiState = {
    screen: 'title',
    paused: false,
    speed: 1,
    activeTool: null,
    activeAbility: null,
    selected: null,
    basePanelOpen: false,
    modal: null,
    hasSave: false,
    settings,
    meta,
    tutorialVisible: false,
  };
  return overrides ? { ...base, ...overrides } : base;
}

export function sanitizeSettingsPatch(patch: Partial<Settings> | null | undefined): Partial<Settings> {
  const out: Partial<Settings> = {};
  if (patch === null || patch === undefined || typeof patch !== 'object') return out;
  const source = patch as Record<string, unknown>;

  if (typeof source.volume === 'number' && Number.isFinite(source.volume)) {
    out.volume = Math.max(0, Math.min(1, source.volume));
  }
  if (typeof source.muted === 'boolean') out.muted = source.muted;
  if (typeof source.grain === 'boolean') out.grain = source.grain;
  if (typeof source.shake === 'boolean') out.shake = source.shake;
  if (typeof source.reducedMotion === 'boolean') out.reducedMotion = source.reducedMotion;

  return out;
}

export function mergeSettings(current: Settings, patch: Partial<Settings> | null | undefined): Settings {
  return { ...current, ...sanitizeSettingsPatch(patch) };
}

export function effectsFromSettings(
  settings: Pick<Settings, 'grain' | 'shake' | 'reducedMotion'>,
): RenderEffects {
  return {
    grain: !!settings.grain,
    shake: !!settings.shake,
    reducedMotion: !!settings.reducedMotion,
  };
}

export function metaAfterWaveClear(meta: MetaData, wave: number, killsDelta: number): MetaData {
  return {
    ...meta,
    bestWave: Math.max(safeCounter(meta.bestWave), safeWave(wave)),
    totalKills: safeCounter(meta.totalKills) + safeKillsDelta(killsDelta),
  };
}

export function metaAfterVictory(meta: MetaData, wave: number, killsDelta: number): MetaData {
  return {
    ...meta,
    bestWave: Math.max(safeCounter(meta.bestWave), safeWave(wave), CAMPAIGN_WAVES),
    clears: meta.clears + 1,
    totalKills: safeCounter(meta.totalKills) + safeKillsDelta(killsDelta),
  };
}

export function metaAfterDefeat(meta: MetaData, wave: number, killsDelta: number): MetaData {
  return {
    ...meta,
    bestWave: Math.max(safeCounter(meta.bestWave), safeWave(wave)),
    totalKills: safeCounter(meta.totalKills) + safeKillsDelta(killsDelta),
  };
}

export function withTutorialSeen(meta: MetaData): MetaData {
  return { ...meta, tutorialSeen: true };
}

export function killsDeltaSince(state: Pick<GameState, 'stats'>, counted: number): number {
  const kills = state?.stats?.kills;
  if (typeof kills !== 'number' || !Number.isFinite(kills)) return 0;
  if (typeof counted !== 'number' || !Number.isFinite(counted)) return 0;
  const base = Math.max(0, Math.floor(counted));
  return Math.max(0, Math.floor(kills) - base);
}

export function isBossActive(state: Pick<GameState, 'enemies'>): boolean {
  if (!state || !Array.isArray(state.enemies)) return false;
  for (const enemy of state.enemies) {
    if (!enemy) continue;
    if (enemy.type === 'colossus') return true;
    const def = ENEMIES[enemy.type];
    if (def && def.isBoss) return true;
  }
  return false;
}

export function coreRatio(state: Pick<GameState, 'base'>): number {
  const base = state?.base;
  if (!base) return 0;
  const hp = base.hp;
  const maxHp = base.maxHp;
  if (typeof hp !== 'number' || typeof maxHp !== 'number') return 0;
  if (!Number.isFinite(hp) || !Number.isFinite(maxHp) || maxHp <= 0) return 0;
  return Math.max(0, Math.min(1, hp / maxHp));
}
