/**
 * Internal module contracts shared between world-render modules.
 * Owned by: World/Thermal render team (manager foundation).
 * Teammates: implement against these exact shapes; do not rename exports.
 */

import type { GameState, RenderEffects } from '../game/types';
import type { Projection } from './projection';

/** Environment passed to structure draw calls (CSS px coordinate space). */
export interface StructureEnv {
  ctx: CanvasRenderingContext2D;
  /** Low-res glow layer, already transformed to CSS px; may be null. */
  glowCtx: CanvasRenderingContext2D | null;
  proj: Projection;
  time: number;
}

export interface StructureDrawOpts {
  selected?: boolean;
  /** Hover highlight + live HP/level readout (concept redesign). */
  hovered?: boolean;
  ghost?: boolean;
}

/** View-level parameters for FX draw calls. */
export interface FxView {
  proj: Projection;
  viewW: number;
  viewH: number;
  time: number;
  effects: RenderEffects;
  state: Readonly<GameState>;
}
