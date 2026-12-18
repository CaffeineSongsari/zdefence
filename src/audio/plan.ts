/**
 * Shared pure-data contract for procedural one-shot "plans" (manager-owned;
 * teammates code against this file, do not change without telling the manager).
 *
 * A plan is plain data describing layered WebAudio synthesis (oscillators and
 * filtered white-noise bursts with attack/hold/decay envelopes). `sfx.ts`
 * renders plans through the live AudioContext; `tests/audio/planMetrics.ts`
 * renders the same data offline in Node to estimate envelope/spectrum metrics.
 * Keeping one schema for both keeps the tests honest.
 *
 * Envelope semantics (identical to the runtime renderer):
 *   gain 0 at `start` -> linear ramp to `gain` at start + attack
 *   -> hold at `gain` until start + attack + hold
 *   -> decay to ENV_FLOOR (0.0001) at start + attack + hold + decay,
 *      exponentially unless `linear` is true (then linearly to 0).
 *   start = planStart + layer.when.
 */

export interface PlannedFilter {
  type: BiquadFilterType;
  /** Hz at layer start. */
  freq: number;
  /** Optional sweep target in Hz. */
  freqEnd?: number;
  /** Seconds from layer start until freqEnd is reached (defaults to active duration). */
  sweep?: number;
  q?: number;
}

export interface PlannedTone {
  kind: 'tone';
  wave: OscillatorType;
  freq: number;
  freqEnd?: number;
  /** Seconds from layer start until freqEnd is reached (defaults to active duration). */
  sweep?: number;
  /** Detune in cents. */
  detune?: number;
  gain: number;
  attack: number;
  hold: number;
  decay: number;
  /** Offset in seconds from the plan start. */
  when: number;
  /** Linear decay to zero instead of exponential decay to ENV_FLOOR. */
  linear?: boolean;
  filter?: PlannedFilter;
}

export interface PlannedNoise {
  kind: 'noise';
  gain: number;
  attack: number;
  hold: number;
  decay: number;
  /** Offset in seconds from the plan start. */
  when: number;
  linear?: boolean;
  /** Playback-rate multiplier of the noise buffer (default 1). */
  rate?: number;
  filter: PlannedFilter;
}

export type PlannedLayer = PlannedTone | PlannedNoise;

export interface GunPlan {
  /** Stable identifier, e.g. 'pistol', 'mg', 'defender', 'grenade-launch', 'explosion', 'explosion-chain', 'mechanic-build'. */
  id: string;
  layers: PlannedLayer[];
  /** Total planned audible length in seconds (>= every layer end). */
  duration: number;
  /** Stereo position -1..1. */
  pan: number;
  /** Distance in tiles from the listener used to build the plan. */
  distance: number;
  /** Approximate air-absorption cutoff in Hz used to shape bright layers. */
  airCutoff: number;
}

/** Active envelope length of one layer (attack + hold + decay). */
export function layerActive(layer: PlannedLayer): number {
  return layer.attack + layer.hold + layer.decay;
}

/** Seconds from plan start until a layer's envelope has fully ended. */
export function layerEnd(layer: PlannedLayer): number {
  return layer.when + layerActive(layer);
}

/** Maximum layer end over a list of layers (0 for an empty list). */
export function planLayersEnd(layers: readonly PlannedLayer[]): number {
  let end = 0;
  for (const layer of layers) {
    const e = layerEnd(layer);
    if (e > end) end = e;
  }
  return end;
}
