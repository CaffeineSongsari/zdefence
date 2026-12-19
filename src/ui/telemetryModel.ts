import { BASE_CENTER } from '../game/config';
import type { GameState } from '../game/types';
import { clamp, formatInt } from './format';
import type { UiState } from './types';

/** Live values rendered by the decorative pod-feed telemetry overlay. */
export interface TelemetryValues {
  nav: string;
  pt: string;
  fov: string;
  rng: string;
  time: string;
  temp: string;
  cam: string;
  navPct: string;
  /** 0..1 marker position for the vertical integrity ladder. */
  navLevel: number;
  spd: string;
  alt: string;
  dest: string;
  ctrl: string;
  stab: string;
  lat: string;
  lon: string;
  dp: string;
}

export function formatTelemetryTime(now: Date): string {
  const h = String(now.getHours()).padStart(2, '0');
  const m = String(now.getMinutes()).padStart(2, '0');
  const s = String(now.getSeconds()).padStart(2, '0');
  return `${h}:${m}:${s}`;
}

/** Tile distance from the shelter core to the closest living infected, or null. */
export function nearestEnemyRange(state: Pick<GameState, 'enemies'>): number | null {
  const enemies = state.enemies ?? [];
  let best: number | null = null;
  for (const e of enemies) {
    if (!Number.isFinite(e.x) || !Number.isFinite(e.y)) continue;
    const d = Math.hypot(e.x - BASE_CENTER.x, e.y - BASE_CENTER.y);
    if (best === null || d < best) best = d;
  }
  return best;
}

/**
 * Derives all telemetry readouts from real game state. Pure & deterministic when
 * `now` is supplied; the DOM overlay calls this at most once per frame.
 */
export function deriveTelemetry(
  state: Readonly<GameState>,
  ui: Pick<UiState, 'speed' | 'screen'>,
  now: Date = new Date(),
): TelemetryValues {
  const enemies = state.enemies ?? [];
  const enemyCount = enemies.length;
  const rt = state.waveRuntime;
  const total = Math.max(0, Math.trunc(Number.isFinite(rt?.total) ? (rt?.total ?? 0) : 0));
  const killedRaw = Number.isFinite(rt?.killed) ? (rt?.killed ?? 0) : 0;
  const killed = Math.max(0, Math.min(total || killedRaw, Math.trunc(killedRaw)));
  const wave = Math.max(0, Math.trunc(Number.isFinite(state.wave) ? state.wave : 0));
  const pad2 = (n: number): string => String(n).padStart(2, '0');
  const waveCode = `WG-${pad2(wave)}`;

  const rawHp = Number.isFinite(state.base?.hp) ? state.base.hp : 0;
  const rawMax = Number.isFinite(state.base?.maxHp) && state.base.maxHp > 0 ? state.base.maxHp : 100;
  const coreHp = Math.max(0, rawHp);
  const coreMax = Math.max(1, rawMax);
  const ratio = clamp(coreHp / coreMax, 0, 1);

  const phaseCode =
    state.phase === 'combat'
      ? 'CMBT'
      : state.phase === 'victory'
        ? 'VICT'
        : state.phase === 'defeat'
          ? 'DEFT'
          : 'PREP';
  const heatZones = state.heatZones?.length ?? 0;
  const temp = 18 + (1 - ratio) * 8 + Math.min(heatZones * 1.5, 8) + Math.min(enemyCount * 0.25, 10);
  const fov = 56 + (1 - ratio) * 12 + Math.min(enemyCount * 0.15, 4);
  const range = nearestEnemyRange(state);
  const speed = ui?.speed === 2 ? 2 : 1;
  const scrap = Number.isFinite(state.scrap) ? state.scrap : 0;
  const pct = Math.round(ratio * 100);

  return {
    nav: enemyCount > 0 ? 'TRACK' : 'HOLD',
    pt: waveCode,
    fov: `${fov.toFixed(1)}°`,
    rng: `[RNG ${range === null ? '--.-' : range.toFixed(1)}]`,
    time: formatTelemetryTime(now),
    temp: `${temp.toFixed(1)}°C`,
    cam:
      state.phase === 'combat'
        ? '02 // LIVE'
        : state.phase === 'victory' || state.phase === 'defeat'
          ? '02 // HOLD'
          : '02 // STBY',
    navPct: `[${pad2(pct)}]`,
    navLevel: ratio,
    spd: `${speed}.0X`,
    alt: formatInt(scrap),
    dest: `${enemyCount}T`,
    ctrl: phaseCode,
    stab: `${pct}%`,
    lat: `${waveCode}${state.endless ? 'E' : 'C'}`,
    lon: `${killed}/${total}`,
    dp: `${Math.trunc(coreHp)}/${Math.trunc(coreMax)}`,
  };
}
