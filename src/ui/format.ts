import {
  ABILITY_DEFS,
  ABILITY_ORDER,
  BARRICADE_REPAIR_COST_PER_HP,
  BARRICADE_TIERS,
  BASE_TRACKS,
  BASE_UPGRADES,
  ENEMIES,
  ENEMY_TYPES,
  SELL_REFUND_RATE,
  TOWERS,
  getBarricadeMaxHp,
  getCoreMaxHp,
  getDefenderCount,
  getTowerLevelDef,
  type TowerLevelDef,
} from '../game/config';
import type {
  AbilityId,
  Barricade,
  BarricadeTier,
  BaseTrack,
  EnemyType,
  GameState,
  Tower,
  TowerLevel,
  ToolId,
  WavePreview,
  WaveRuntime,
} from '../game/types';
import type { UiState } from './types';

/** Threshold (fraction of max) below which HP is flagged as critical. */
export const CRITICAL_HP_RATIO = 0.3;
/** Maximum upgrade level for barricades, towers and base tracks. */
export const MAX_UPGRADE_LEVEL = 4;
export const MAX_BASE_LEVEL = 3;

/* ------------------------------------------------------------------ */
/* Numbers / formatting                                                */
/* ------------------------------------------------------------------ */

export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

/** 0..1 ratio, safe for zero/invalid denominators. */
export function ratio(current: number, max: number): number {
  if (!Number.isFinite(current) || !Number.isFinite(max) || max <= 0) return 0;
  return clamp(current / max, 0, 1);
}

export function isCriticalHp(current: number, max: number): boolean {
  if (!Number.isFinite(current) || !Number.isFinite(max) || max <= 0) return false;
  return ratio(current, max) <= CRITICAL_HP_RATIO;
}

/** Integer with thousands separators, e.g. 1234 -> "1,234". */
export function formatInt(value: number): string {
  if (!Number.isFinite(value)) return '0';
  const rounded = Math.round(value);
  const sign = rounded < 0 ? '-' : '';
  return sign + String(Math.abs(rounded)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** Trimmed decimal for stats: 5.5 -> "5.5", 6 -> "6". */
export function formatStat(value: number): string {
  if (!Number.isFinite(value)) return '0';
  return String(Number(value.toFixed(2)));
}

/** mm:ss (or h:mm:ss past one hour). */
export function formatDuration(totalSeconds: number): string {
  const safe = Number.isFinite(totalSeconds) ? Math.max(0, Math.floor(totalSeconds)) : 0;
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** One-decimal countdown text without a unit, e.g. "34.2". */
export function formatCooldown(seconds: number): string {
  const safe = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  return safe.toFixed(1);
}

/* ------------------------------------------------------------------ */
/* Tools / economy                                                     */
/* ------------------------------------------------------------------ */

export const TOOL_ORDER: readonly ToolId[] = ['barricade', 'pistol', 'mg', 'grenade'];
export const TOOL_HOTKEYS: Record<ToolId, string> = {
  barricade: '1',
  pistol: '2',
  mg: '3',
  grenade: '4',
};
export const BASE_HOTKEY = '5';

export function toolLabel(tool: ToolId): string {
  return tool === 'barricade' ? '바리게이트' : TOWERS[tool].label;
}

/** Build cost for a fresh tool placement. */
export function toolCost(tool: ToolId): number {
  return tool === 'barricade' ? BARRICADE_TIERS[1].cost : TOWERS[tool].levels[0].cost;
}

/** null when the tool is unlocked, otherwise a short Korean lock reason. */
export function toolLockReason(
  tool: ToolId,
  state: Pick<GameState, 'base'>,
): string | null {
  if (tool === 'barricade') return null;
  const need = TOWERS[tool].unlockArmoryLevel;
  if (need <= 0) return null;
  const armory = state.base?.levels?.armory ?? 0;
  return armory < need ? `무기고 Lv${need} 필요` : null;
}

export interface ToolInfo {
  tool: ToolId;
  label: string;
  cost: number;
  hotkey: string;
  locked: boolean;
  lockReason: string | null;
  affordable: boolean;
}

export function getToolInfos(state: Pick<GameState, 'scrap' | 'base'>): ToolInfo[] {
  return TOOL_ORDER.map((tool) => {
    const cost = toolCost(tool);
    const lockReason = toolLockReason(tool, state);
    return {
      tool,
      label: toolLabel(tool),
      cost,
      hotkey: TOOL_HOTKEYS[tool],
      locked: lockReason !== null,
      lockReason,
      affordable: (state.scrap ?? 0) >= cost,
    };
  });
}

/** floor(totalInvested * 0.5) — shared by barricade and tower sales. */
export function sellRefund(totalInvested: number): number {
  if (!Number.isFinite(totalInvested) || totalInvested <= 0) return 0;
  return Math.floor(totalInvested * SELL_REFUND_RATE);
}

/** Total scrap needed to fully repair every barricade (ceil(sum(deficit) * 0.05)). */
export function repairAllCost(barricades: readonly Barricade[]): number {
  let missing = 0;
  for (const b of barricades) {
    const deficit = b.maxHp - b.hp;
    if (Number.isFinite(deficit) && deficit > 0) missing += deficit;
  }
  if (missing <= 1e-6) return 0;
  return Math.max(0, Math.ceil(missing * BARRICADE_REPAIR_COST_PER_HP - 1e-9));
}

/* ------------------------------------------------------------------ */
/* Upgrade views                                                       */
/* ------------------------------------------------------------------ */

export interface BarricadeUpgradeView {
  tier: BarricadeTier;
  currentName: string;
  maxTier: number;
  refund: number;
  next: {
    tier: BarricadeTier;
    name: string;
    cost: number;
    maxHp: number;
    description: string;
  } | null;
}

export function getBarricadeUpgradeView(
  barricade: Pick<Barricade, 'tier' | 'totalInvested'>,
  fortifyLevel: number,
): BarricadeUpgradeView {
  const rawTier = Math.trunc(barricade.tier);
  const tier = (Number.isFinite(rawTier) ? Math.min(MAX_UPGRADE_LEVEL, Math.max(1, rawTier)) : 1) as BarricadeTier;
  const def = BARRICADE_TIERS[tier];
  const nextTier = (tier < MAX_UPGRADE_LEVEL ? tier + 1 : null) as BarricadeTier | null;
  let next: BarricadeUpgradeView['next'] = null;
  if (nextTier !== null) {
    const nextDef = BARRICADE_TIERS[nextTier];
    next = {
      tier: nextTier,
      name: nextDef.name,
      cost: nextDef.cost,
      maxHp: getBarricadeMaxHp(nextTier, fortifyLevel),
      description: nextDef.description,
    };
  }
  return {
    tier,
    currentName: def.name,
    maxTier: MAX_UPGRADE_LEVEL,
    refund: sellRefund(barricade.totalInvested),
    next,
  };
}

export interface TowerUpgradeView {
  type: Tower['type'];
  level: TowerLevel;
  currentName: string;
  maxLevel: number;
  refund: number;
  currentSpecial: string;
  next: {
    level: TowerLevel;
    name: string;
    cost: number;
    special: string;
    statLine: string;
  } | null;
}

export function towerStatLine(current: TowerLevelDef, next: TowerLevelDef): string {
  return [
    `피해 ${formatStat(current.damage)}→${formatStat(next.damage)}`,
    `사거리 ${formatStat(current.range)}→${formatStat(next.range)}`,
    `간격 ${formatStat(current.interval)}→${formatStat(next.interval)}초`,
  ].join(' · ');
}

export function getTowerUpgradeView(
  tower: Pick<Tower, 'type' | 'level' | 'totalInvested'>,
): TowerUpgradeView {
  const rawLevel = Math.trunc(tower.level);
  const level = (Number.isFinite(rawLevel) ? Math.min(MAX_UPGRADE_LEVEL, Math.max(1, rawLevel)) : 1) as TowerLevel;
  const currentDef = getTowerLevelDef(tower.type, level);
  const nextLevel = (level < MAX_UPGRADE_LEVEL ? level + 1 : null) as TowerLevel | null;
  let next: TowerUpgradeView['next'] = null;
  if (nextLevel !== null) {
    const nextDef = getTowerLevelDef(tower.type, nextLevel);
    next = {
      level: nextLevel,
      name: nextDef.name,
      cost: nextDef.cost,
      special: nextDef.special,
      statLine: towerStatLine(currentDef, nextDef),
    };
  }
  return {
    type: tower.type,
    level,
    currentName: currentDef.name,
    maxLevel: MAX_UPGRADE_LEVEL,
    refund: sellRefund(tower.totalInvested),
    currentSpecial: currentDef.special,
    next,
  };
}

export interface BaseTrackView {
  track: BaseTrack;
  label: string;
  summary: string;
  level: number;
  maxLevel: number;
  currentEffect: string | null;
  nextEffect: string | null;
  nextCost: number | null;
  affordable: boolean;
  maxed: boolean;
  canUpgrade: boolean;
}

export function getBaseTrackView(
  track: BaseTrack,
  state: Pick<GameState, 'scrap' | 'base'>,
): BaseTrackView {
  const def = BASE_UPGRADES[track];
  const level = clamp(Math.trunc(state.base?.levels?.[track] ?? 0), 0, MAX_BASE_LEVEL);
  const maxed = level >= MAX_BASE_LEVEL;
  const nextCost = maxed ? null : def.costs[level];
  const nextEffect = maxed ? null : def.effects[level];
  const affordable = nextCost !== null && (state.scrap ?? 0) >= nextCost;
  return {
    track,
    label: def.label,
    summary: def.summary,
    level,
    maxLevel: MAX_BASE_LEVEL,
    currentEffect: level > 0 ? def.effects[level - 1] : null,
    nextEffect,
    nextCost,
    affordable,
    maxed,
    canUpgrade: !maxed && affordable,
  };
}

export function getBaseTrackViews(state: Pick<GameState, 'scrap' | 'base'>): BaseTrackView[] {
  return BASE_TRACKS.map((track) => getBaseTrackView(track, state));
}

/** Derived shelter summary for panels (core HP, defenders, base multipliers). */
export function getShelterSummary(state: Pick<GameState, 'base'>): {
  coreMaxHp: number;
  defenderCount: number;
  fortifyLevel: number;
  armoryLevel: number;
  survivorsLevel: number;
} {
  const levels = state.base.levels;
  return {
    coreMaxHp: state.base.maxHp || getCoreMaxHp(levels),
    defenderCount: getDefenderCount(levels),
    fortifyLevel: levels.fortify,
    armoryLevel: levels.armory,
    survivorsLevel: levels.survivors,
  };
}

/* ------------------------------------------------------------------ */
/* Abilities                                                           */
/* ------------------------------------------------------------------ */

export type AbilityKind = 'ready' | 'cooldown' | 'targeting' | 'active' | 'unavailable';

export interface AbilityView {
  id: AbilityId;
  label: string;
  hotkey: string;
  description: string;
  kind: AbilityKind;
  cooldown: number;
  activeRemaining: number;
  /** True when clicking the button should emit selectAbility(id). */
  canUse: boolean;
  /** True when the button is the flare target-selection toggle (aria-pressed). */
  pressed: boolean;
  statusText: string;
  timerText: string;
}

export function getAbilityViews(
  state: Pick<GameState, 'phase' | 'abilities'>,
  ui: Pick<UiState, 'activeAbility'>,
): AbilityView[] {
  const inCombat = state.phase === 'combat';
  return ABILITY_ORDER.map((id): AbilityView => {
    const def = ABILITY_DEFS[id];
    const cd = Math.max(0, state.abilities?.cooldown?.[id] ?? 0);
    const activeRemaining = id === 'overdrive'
      ? Math.max(0, state.abilities?.overdriveTimer ?? 0)
      : 0;
    const base = {
      id,
      label: def.label,
      hotkey: def.hotkey,
      description: def.description,
      cooldown: cd,
      activeRemaining,
    };

    if (!inCombat) {
      return {
        ...base,
        kind: 'unavailable',
        canUse: false,
        pressed: false,
        statusText: '전투 전용',
        timerText: '',
      };
    }

    if (id === 'flare') {
      if (cd > 0) {
        return {
          ...base,
          kind: 'cooldown',
          canUse: false,
          pressed: false,
          statusText: `쿨다운 ${formatCooldown(cd)}초`,
          timerText: `${formatCooldown(cd)}s`,
        };
      }
      if (ui.activeAbility === 'flare') {
        return {
          ...base,
          kind: 'targeting',
          canUse: true,
          pressed: true,
          statusText: '대상 지정 중 · 클릭',
          timerText: '',
        };
      }
      return {
        ...base,
        kind: 'ready',
        canUse: true,
        pressed: false,
        statusText: '준비됨',
        timerText: '',
      };
    }

    // overdrive
    if (activeRemaining > 0) {
      return {
        ...base,
        kind: 'active',
        canUse: false,
        pressed: false,
        statusText: `지속 중 ${formatCooldown(activeRemaining)}초`,
        timerText: `${formatCooldown(activeRemaining)}s`,
      };
    }
    if (cd > 0) {
      return {
        ...base,
        kind: 'cooldown',
        canUse: false,
        pressed: false,
        statusText: `쿨다운 ${formatCooldown(cd)}초`,
        timerText: `${formatCooldown(cd)}s`,
      };
    }
    return {
      ...base,
      kind: 'ready',
      canUse: true,
      pressed: false,
      statusText: '준비됨',
      timerText: '',
    };
  });
}

/* ------------------------------------------------------------------ */
/* Wave summaries                                                      */
/* ------------------------------------------------------------------ */

export interface WaveChipView {
  type: EnemyType;
  label: string;
  count: number;
}

export interface WaveSummary {
  wave: number;
  name: string;
  isBoss: boolean;
  total: number;
  chips: WaveChipView[];
  maimed: number;
}

function enemyLabel(type: EnemyType): string {
  return ENEMIES[type]?.label ?? type;
}

function orderEnemyTypes(types: Iterable<EnemyType>): EnemyType[] {
  const present = new Set(types);
  const ordered: EnemyType[] = [];
  for (const t of ENEMY_TYPES) {
    if (present.has(t)) {
      ordered.push(t);
      present.delete(t);
    }
  }
  for (const t of present) ordered.push(t);
  return ordered;
}

/** Summarizes a `WavePreview` (prep / stage info). */
export function summarizeWavePreview(
  preview: Pick<WavePreview, 'wave' | 'name' | 'isBoss' | 'total' | 'items'>,
): WaveSummary {
  const counts = new Map<EnemyType, number>();
  let maimed = 0;
  for (const item of preview.items ?? []) {
    const count = Math.max(0, Math.round(item.count));
    counts.set(item.type, (counts.get(item.type) ?? 0) + count);
    maimed += Math.max(0, Math.round(item.maimed ?? 0));
  }
  const chips = orderEnemyTypes(counts.keys())
    .map((type) => ({ type, label: enemyLabel(type), count: counts.get(type) ?? 0 }))
    .filter((chip) => chip.count > 0);
  const total = Math.max(0, Math.round(preview.total)) || chips.reduce((sum, c) => sum + c.count, 0);
  return {
    wave: preview.wave,
    name: preview.name?.trim() || `웨이브 ${preview.wave}`,
    isBoss: Boolean(preview.isBoss),
    total,
    chips,
    maimed,
  };
}

/** Summarizes live `WaveRuntime` (combat / end screens). */
export function summarizeWaveRuntime(runtime: WaveRuntime): WaveSummary {
  const counts = new Map<EnemyType, number>();
  let maimed = 0;
  const entries = runtime.entries ?? [];
  for (const entry of entries) {
    counts.set(entry.type, (counts.get(entry.type) ?? 0) + 1);
    if (entry.variant === 'maimed') maimed += 1;
  }
  const chips = orderEnemyTypes(counts.keys())
    .map((type) => ({ type, label: enemyLabel(type), count: counts.get(type) ?? 0 }))
    .filter((chip) => chip.count > 0);
  const total = Math.max(0, Math.round(runtime.total)) || entries.length;
  return {
    wave: runtime.wave,
    name: runtime.name?.trim() || `웨이브 ${runtime.wave}`,
    isBoss: Boolean(runtime.isBoss),
    total,
    chips,
    maimed,
  };
}

/** Wave number padded for the top bar, e.g. 3 -> "03". */
export function formatWaveNumber(wave: number): string {
  const safe = Number.isFinite(wave) ? Math.max(0, Math.trunc(wave)) : 0;
  return String(safe).padStart(2, '0');
}

/** Phase label shown in the top bar. */
export function phaseLabel(phase: GameState['phase']): string {
  switch (phase) {
    case 'prep':
      return '정비';
    case 'combat':
      return '전투';
    case 'victory':
      return '승리';
    case 'defeat':
      return '패배';
    default:
      return '';
  }
}

/** Best-wave label; "—" when no record exists yet. */
export function formatBestWave(bestWave: number): string {
  if (!Number.isFinite(bestWave) || bestWave <= 0) return '—';
  return `W${Math.round(bestWave)}`;
}

/** Short summary chips text for badges such as "기형 4". */
export function formatMaimed(maimed: number): string {
  return `기형 ${formatInt(Math.max(0, maimed))}`;
}
