import { getWavePreview } from '../game/waves';
import type { GameState } from '../game/types';
import {
  summarizeWavePreview,
  summarizeWaveRuntime,
  type WaveSummary,
} from './format';

/**
 * Resolves the wave info shown by the HUD.
 * - combat / victory / defeat: live `state.waveRuntime` when present.
 * - prep (or fallback): `getWavePreview(wave, endless)` from `src/game/waves.ts`.
 * Preview summaries are cached per wave/endless because previews are static.
 */
const previewCache = new Map<string, WaveSummary | null>();

export function clearWaveSummaryCache(): void {
  previewCache.clear();
}

export function getWaveSummaryForState(state: Readonly<GameState>): WaveSummary | null {
  const rt = state.waveRuntime;
  if (
    rt &&
    rt.wave === state.wave &&
    (state.phase === 'combat' || state.phase === 'victory' || state.phase === 'defeat')
  ) {
    return summarizeWaveRuntime(rt);
  }

  const key = `${state.wave}|${state.endless ? 1 : 0}`;
  const cached = previewCache.get(key);
  if (cached !== undefined) return cached;

  let summary: WaveSummary | null = null;
  try {
    const preview = getWavePreview(state.wave, state.endless);
    if (preview) summary = summarizeWavePreview(preview);
  } catch {
    summary = null;
  }
  if (previewCache.size > 64) previewCache.clear();
  previewCache.set(key, summary);
  return summary;
}
