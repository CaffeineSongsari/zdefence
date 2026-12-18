/**
 * 잔열: AFTERHEAT — structures renderer (barricades, towers, survivor base).
 * Owned by: World/Thermal render team.
 *
 * Visual law (SPEC §2): cold dark monochrome thermal feed. All structures are
 * cold dark neutral grays (THERMAL). The ONLY saturation here is the
 * restrained rust tone (THERMAL.warning*) used for base crisis warnings.
 * Survivors / infected are drawn by the character team and stay white-hot.
 *
 * All drawing happens in CSS pixel space through `env.ctx` (and optionally
 * `env.glowCtx` for small hot accents). No ctx.filter / shadowBlur, no
 * external images or fonts. Pure helpers are exported above the class.
 */

import { BASE_CENTER, DEFENDER_ANCHORS, GRID_H, GRID_W, getDefenderCount } from '../game/config';
import { cellKey, getTileKind } from '../game/map';
import type {
  Barricade,
  BarricadeTier,
  BaseTrack,
  CellCoord,
  GameEvent,
  GameState,
  Tower,
  TowerLevel,
  TowerType,
  Vec2,
} from '../game/types';
import type { StructureDrawOpts, StructureEnv } from './contracts';
import { THERMAL, clamp, clamp01, hash01, lerp, mixHex, rgba } from './palette';
import {
  approxTilePx,
  cellQuad,
  projectCircle,
  type Projection,
  type ScreenPoint,
} from './projection';

type Paint = string | CanvasGradient;

const TAU = Math.PI * 2;
const MAX_TIMERS = 96;
const HIT_DECAY = 1 / 0.24;
const PULSE_DECAY = 1 / 0.42;
const DUST_DECAY = 1 / 0.4;
const SHOT_DECAY: Record<TowerType, number> = {
  pistol: 1 / 0.13,
  mg: 1 / 0.08,
  grenade: 1 / 0.17,
};

/* ------------------------------------------------------------------ */
/* Pure exported helpers (tests / renderer)                             */
/* ------------------------------------------------------------------ */

/** Damage-stage thresholds on the damage ratio (0 intact → 1 destroyed). */
export const BARRICADE_DAMAGE_STAGE_THRESHOLDS = [0.25, 0.55, 0.8] as const;

/**
 * Remaining-health → damage ratio: 0 = pristine, 1 = destroyed. Clamped 0..1.
 * Non-finite inputs or a non-positive maxHp are treated as undamaged (0).
 */
export function barricadeDamageRatio(hp: number, maxHp: number): number {
  if (!Number.isFinite(hp) || !Number.isFinite(maxHp) || maxHp <= 0) return 0;
  return clamp01(1 - hp / maxHp);
}

/** Map damage ratio to a visually distinct regime (0 none, 1 cracks, 2 heavy, 3 near collapse). */
export function barricadeDamageStage(ratio: number): 0 | 1 | 2 | 3 {
  if (!Number.isFinite(ratio) || ratio < BARRICADE_DAMAGE_STAGE_THRESHOLDS[0]) return 0;
  if (ratio < BARRICADE_DAMAGE_STAGE_THRESHOLDS[1]) return 1;
  if (ratio < BARRICADE_DAMAGE_STAGE_THRESHOLDS[2]) return 2;
  return 3;
}

/**
 * Unit screen vector of a tower aim angle given in tile space
 * (`atan2(dy, dx)`), projected onto the tilted ground plane and normalized.
 */
export function towerAimScreen(angle: number, proj: Projection): { x: number; y: number } {
  const a = Number.isFinite(angle) ? angle : 0;
  const dx = Math.cos(a);
  const dy = Math.sin(a);
  const ex = proj && proj.ex && Number.isFinite(proj.ex.x) ? proj.ex : { x: 0.94, y: 0.46 };
  const ey = proj && proj.ey && Number.isFinite(proj.ey.x) ? proj.ey : { x: 0.84, y: -0.42 };
  const sx = dx * ex.x + dy * ey.x;
  const sy = dx * ex.y + dy * ey.y;
  const len = Math.hypot(sx, sy);
  if (!Number.isFinite(len) || len < 1e-9) return { x: 1, y: 0 };
  return { x: sx / len, y: sy / len };
}

export interface TowerVisualSpec {
  readonly type: TowerType;
  readonly level: TowerLevel;
  /** Number of gun tubes / barrels. */
  readonly barrels: number;
  /** Barrel length in tile units. */
  readonly barrelLength: number;
  /** Barrel / tube diameter in tile units. */
  readonly barrelWidth: number;
  /** Overall silhouette height factor (relative). */
  readonly height: number;
  /** Pedestal plate radius in tile units. */
  readonly baseRadius: number;
  /** Reinforced shield plate in front of the gun (pistol Lv3+). */
  readonly shield: boolean;
  /** Searchlight size (pistol: small lamp → Lv4 large searchlight). */
  readonly searchlight: 'none' | 'small' | 'large';
  /** Sensor / monitor lamp (pistol Lv2+). */
  readonly sensor: boolean;
  /** Ammo box on the receiver (mg Lv1). */
  readonly ammoBox: boolean;
  /** Drum magazine (mg Lv2+). */
  readonly ammoDrum: boolean;
  /** Barrel shroud / cooling jacket (mg Lv2+). */
  readonly barrelShroud: boolean;
  /** Stabilizer outriggers (mg Lv3+). */
  readonly stabilizer: boolean;
  /** Twin cooling vents on the receiver (mg Lv3+). */
  readonly coolingVents: boolean;
  /** Optic / sight (grenade Lv2+, pistol Lv4 scope). */
  readonly sight: boolean;
  /** Auto-loader drum (grenade Lv3+). */
  readonly autoloader: boolean;
  /** Heat vent louvers (grenade Lv3+). */
  readonly heatVents: boolean;
  /** Multi-tube cluster (grenade Lv4). */
  readonly multiTube: boolean;
  /** Barrel heat follows `tower.ramp` (mg Lv4). */
  readonly rampGlow: boolean;
  /** Recoil travel in tile units at full shot timer. */
  readonly recoil: number;
  /** Recoil timer duration in seconds. */
  readonly recoilTime: number;
}

const PISTOL_BASE: Omit<TowerVisualSpec, 'level'> = {
  type: 'pistol',
  barrels: 1,
  barrelLength: 0.34,
  barrelWidth: 0.08,
  height: 1.0,
  baseRadius: 0.3,
  shield: false,
  searchlight: 'small',
  sensor: false,
  ammoBox: false,
  ammoDrum: false,
  barrelShroud: false,
  stabilizer: false,
  coolingVents: false,
  sight: false,
  autoloader: false,
  heatVents: false,
  multiTube: false,
  rampGlow: false,
  recoil: 0.05,
  recoilTime: 0.13,
};

const PISTOL_L2: TowerVisualSpec = {
  ...PISTOL_BASE,
  level: 2,
  barrelLength: 0.4,
  barrelWidth: 0.085,
  height: 1.08,
  sensor: true,
};

const PISTOL_L3: TowerVisualSpec = {
  ...PISTOL_L2,
  level: 3,
  barrelLength: 0.46,
  barrelWidth: 0.095,
  height: 1.16,
  baseRadius: 0.32,
  shield: true,
  recoil: 0.06,
  recoilTime: 0.14,
};

const PISTOL_L4: TowerVisualSpec = {
  ...PISTOL_L3,
  level: 4,
  barrelLength: 0.82,
  barrelWidth: 0.105,
  height: 1.3,
  baseRadius: 0.34,
  searchlight: 'large',
  sight: true,
  recoil: 0.085,
  recoilTime: 0.15,
};

const MG_BASE: Omit<TowerVisualSpec, 'level'> = {
  type: 'mg',
  barrels: 1,
  barrelLength: 0.44,
  barrelWidth: 0.1,
  height: 0.72,
  baseRadius: 0.3,
  shield: false,
  searchlight: 'none',
  sensor: false,
  ammoBox: true,
  ammoDrum: false,
  barrelShroud: false,
  stabilizer: false,
  coolingVents: false,
  sight: false,
  autoloader: false,
  heatVents: false,
  multiTube: false,
  rampGlow: false,
  recoil: 0.025,
  recoilTime: 0.075,
};

const MG_L2: TowerVisualSpec = {
  ...MG_BASE,
  level: 2,
  barrelLength: 0.48,
  barrelWidth: 0.105,
  height: 0.8,
  baseRadius: 0.31,
  ammoBox: false,
  ammoDrum: true,
  barrelShroud: true,
  recoil: 0.028,
};

const MG_L3: TowerVisualSpec = {
  ...MG_L2,
  level: 3,
  barrelLength: 0.5,
  barrelWidth: 0.115,
  height: 0.88,
  baseRadius: 0.33,
  stabilizer: true,
  coolingVents: true,
  recoil: 0.03,
};

const MG_L4: TowerVisualSpec = {
  ...MG_L3,
  level: 4,
  barrels: 2,
  barrelLength: 0.58,
  barrelWidth: 0.115,
  height: 0.96,
  baseRadius: 0.35,
  rampGlow: true,
  recoil: 0.035,
};

const GRENADE_BASE: Omit<TowerVisualSpec, 'level'> = {
  type: 'grenade',
  barrels: 1,
  barrelLength: 0.32,
  barrelWidth: 0.24,
  height: 0.72,
  baseRadius: 0.31,
  shield: false,
  searchlight: 'none',
  sensor: false,
  ammoBox: false,
  ammoDrum: false,
  barrelShroud: false,
  stabilizer: false,
  coolingVents: false,
  sight: false,
  autoloader: false,
  heatVents: false,
  multiTube: false,
  rampGlow: false,
  recoil: 0.09,
  recoilTime: 0.16,
};

const GRENADE_L2: TowerVisualSpec = {
  ...GRENADE_BASE,
  level: 2,
  barrelLength: 0.38,
  barrelWidth: 0.28,
  height: 0.78,
  baseRadius: 0.32,
  sight: true,
  recoil: 0.1,
};

const GRENADE_L3: TowerVisualSpec = {
  ...GRENADE_L2,
  level: 3,
  barrelLength: 0.44,
  barrelWidth: 0.31,
  height: 0.86,
  baseRadius: 0.33,
  autoloader: true,
  heatVents: true,
  recoil: 0.11,
};

const GRENADE_L4: TowerVisualSpec = {
  ...GRENADE_L3,
  level: 4,
  barrels: 4,
  barrelLength: 0.56,
  barrelWidth: 0.17,
  height: 0.96,
  baseRadius: 0.36,
  multiTube: true,
  recoil: 0.13,
  recoilTime: 0.17,
};

const TOWER_SPECS: Record<TowerType, readonly TowerVisualSpec[]> = {
  pistol: [
    { ...PISTOL_BASE, level: 1 },
    PISTOL_L2,
    PISTOL_L3,
    PISTOL_L4,
  ],
  mg: [
    { ...MG_BASE, level: 1 },
    MG_L2,
    MG_L3,
    MG_L4,
  ],
  grenade: [
    { ...GRENADE_BASE, level: 1 },
    GRENADE_L2,
    GRENADE_L3,
    GRENADE_L4,
  ],
};

/** Visual specification per tower family × level (Lv1..Lv4). */
export function towerVisualSpec(type: TowerType, level: TowerLevel): TowerVisualSpec {
  const family = TOWER_SPECS[type] ?? TOWER_SPECS.pistol;
  const idx = clampInt(Number.isFinite(level) ? level : 1, 1, 4) - 1;
  return family[idx] ?? TOWER_SPECS.pistol[0];
}

/** Number of defenders on the firing line for the given base upgrade levels. */
export function defenderCountFor(
  levels: Record<BaseTrack, number> | null | undefined,
): number {
  const raw = levels && Number.isFinite(levels.survivors) ? levels.survivors : 0;
  const survivors = clampInt(raw, 0, 3);
  return getDefenderCount({ fortify: 0, armory: 0, survivors });
}

export interface BarricadeFootprint {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** Wall height in tile units. */
  h: number;
}

/**
 * Cell-aligned ground footprint + height (tile units) of each barricade tier.
 * `cellX, cellY` are the CELL ORIGIN (integer cell coordinates, as in `Barricade.cell`);
 * the footprint always sits inside [cellX, cellX+1] × [cellY, cellY+1].
 * Callers that hold a cell centre (cell.x + 0.5) must convert before calling.
 */
export function barricadeFootprint(tier: BarricadeTier, cellX: number, cellY: number): BarricadeFootprint {
  switch (clampInt(tier, 1, 4)) {
    case 1:
      return { x0: cellX + 0.16, y0: cellY + 0.14, x1: cellX + 0.84, y1: cellY + 0.86, h: 0.3 };
    case 2:
      return { x0: cellX + 0.12, y0: cellY + 0.11, x1: cellX + 0.88, y1: cellY + 0.89, h: 0.4 };
    case 3:
      return { x0: cellX + 0.08, y0: cellY + 0.08, x1: cellX + 0.92, y1: cellY + 0.92, h: 0.54 };
    case 4:
    default:
      return { x0: cellX + 0.04, y0: cellY + 0.04, x1: cellX + 0.96, y1: cellY + 0.96, h: 0.7 };
  }
}

/* ------------------------------------------------------------------ */
/* Survivor base geometry (FB-11) — derived dynamically from map.ts     */
/* ------------------------------------------------------------------ */

export interface BaseSlab {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  cx: number;
  cy: number;
  /** Every 'base' cell found on the map (row-major order); empty when the fallback is used. */
  cells: CellCoord[];
}

/**
 * Scan `GRID_W × GRID_H` cells for `getTileKind(x, y) === 'base'` and return the
 * continuous bounding slab. Current map: cells (12..13, 8..9) → x 12..14, y 8..10,
 * centre (13, 9). If the map has no base cells, falls back to BASE_CENTER ± 1.
 */
export function getBaseSlab(): BaseSlab {
  const cells: CellCoord[] = [];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let y = 0; y < GRID_H; y += 1) {
    for (let x = 0; x < GRID_W; x += 1) {
      if (getTileKind(x, y) === 'base') {
        cells.push({ x, y });
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x + 1 > maxX) maxX = x + 1;
        if (y + 1 > maxY) maxY = y + 1;
      }
    }
  }
  if (cells.length === 0) {
    const fx = BASE_CENTER.x;
    const fy = BASE_CENTER.y;
    return { x0: fx - 1, y0: fy - 1, x1: fx + 1, y1: fy + 1, cx: fx, cy: fy, cells: [] };
  }
  return { x0: minX, y0: minY, x1: maxX, y1: maxY, cx: (minX + maxX) / 2, cy: (minY + maxY) / 2, cells };
}

export interface BaseFootprint {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  cx: number;
  cy: number;
  /** Bunker roof height above ground in tile units: 0.7 + 0.035 * fortify. */
  roofHeightTiles: number;
}

/**
 * Bunker body footprint derived from the B slab (inset 0.28 tiles per side).
 * Current map: x 12.28..13.72, y 8.28..9.72, centre (13, 9) — inside the slab.
 */
export function getBaseFootprint(fortify = 0): BaseFootprint {
  const slab = getBaseSlab();
  const insetX = Math.min(0.28, (slab.x1 - slab.x0) * 0.2);
  const insetY = Math.min(0.28, (slab.y1 - slab.y0) * 0.2);
  const x0 = slab.x0 + insetX;
  const x1 = slab.x1 - insetX;
  const y0 = slab.y0 + insetY;
  const y1 = slab.y1 - insetY;
  const f = clampInt(fortify, 0, 3);
  return {
    x0,
    y0,
    x1,
    y1,
    cx: (x0 + x1) / 2,
    cy: (y0 + y1) / 2,
    roofHeightTiles: 0.7 + 0.035 * f,
  };
}

export interface BaseApronStrip {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** Protected apron cells merged into this strip (row-major). */
  cells: CellCoord[];
}

export interface BaseApron {
  /** Bounding box over every apron strip (tile coords). */
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** Every apron cell: protected cells 4-adjacent to the B slab (row-major). Current: (12,7),(13,7),(11,8),(11,9). */
  cells: CellCoord[];
  /**
   * Contiguous strips merged from apron cells, inset 0.02 from the protected cell edges.
   * Current map → north strip (12,7)+(13,7): x 12.02..13.98, y 7.02..7.98 and
   * west strip (11,8)+(11,9): x 11.02..11.98, y 8.02..9.98. Strips sort by y0 then x0.
   */
  strips: BaseApronStrip[];
}

const APRON_INSET = 0.02;

/**
 * Firing apron = protected cells 4-adjacent to the B slab (the map's BREACH_CELLS ring).
 * Contiguous cells merge into strips (inset 0.02) so anchors on a shared cell seam still
 * sit inside the apron while seams against roads / the B slab read clearly. Strictly
 * inside protected cells: never paints on road (11,7) / (10,*) or the B slab itself.
 */
export function getFiringApron(): BaseApron {
  const slab = getBaseSlab();
  const card: ReadonlyArray<readonly [number, number]> = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ];
  const cells: CellCoord[] = [];
  for (let y = 0; y < GRID_H; y += 1) {
    for (let x = 0; x < GRID_W; x += 1) {
      if (getTileKind(x, y) !== 'protected') continue;
      for (const [dx, dy] of card) {
        if (getTileKind(x + dx, y + dy) === 'base') {
          cells.push({ x, y });
          break;
        }
      }
    }
  }
  if (cells.length === 0) {
    // Fallback: protected cells on the row in front of the slab.
    const row = slab.y0 - 1;
    for (let x = Math.floor(slab.x0); x < Math.ceil(slab.x1); x += 1) {
      if (getTileKind(x, row) === 'protected') cells.push({ x, y: row });
    }
    if (cells.length === 0) {
      const strip: BaseApronStrip = {
        x0: slab.x0 + 0.04,
        y0: slab.y0 - 0.84,
        x1: slab.x1 - 0.04,
        y1: slab.y0,
        cells: [],
      };
      return { x0: strip.x0, y0: strip.y0, x1: strip.x1, y1: strip.y1, cells: [], strips: [strip] };
    }
  }
  // Merge 4-connected apron cells into strips.
  const inSet = new Set(cells.map((c) => cellKey(c.x, c.y)));
  const visited = new Set<string>();
  const strips: BaseApronStrip[] = [];
  for (const start of cells) {
    const startKey = cellKey(start.x, start.y);
    if (visited.has(startKey)) continue;
    visited.add(startKey);
    const comp: CellCoord[] = [];
    const queue: CellCoord[] = [start];
    while (queue.length > 0) {
      const cur = queue.shift() as CellCoord;
      comp.push(cur);
      for (const [dx, dy] of card) {
        const nx = cur.x + dx;
        const ny = cur.y + dy;
        const key = cellKey(nx, ny);
        if (!inSet.has(key) || visited.has(key)) continue;
        visited.add(key);
        queue.push({ x: nx, y: ny });
      }
    }
    comp.sort((a, b) => a.y - b.y || a.x - b.x);
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (const c of comp) {
      if (c.x < x0) x0 = c.x;
      if (c.y < y0) y0 = c.y;
      if (c.x + 1 > x1) x1 = c.x + 1;
      if (c.y + 1 > y1) y1 = c.y + 1;
    }
    strips.push({ x0: x0 + APRON_INSET, y0: y0 + APRON_INSET, x1: x1 - APRON_INSET, y1: y1 - APRON_INSET, cells: comp });
  }
  strips.sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
  let bx0 = Infinity;
  let by0 = Infinity;
  let bx1 = -Infinity;
  let by1 = -Infinity;
  for (const s of strips) {
    if (s.x0 < bx0) bx0 = s.x0;
    if (s.y0 < by0) by0 = s.y0;
    if (s.x1 > bx1) bx1 = s.x1;
    if (s.y1 > by1) by1 = s.y1;
  }
  cells.sort((a, b) => a.y - b.y || a.x - b.x);
  return { x0: bx0, y0: by0, x1: bx1, y1: by1, cells, strips };
}

/** True when the tile point lies inside one of the apron strips. */
export function pointInApron(x: number, y: number, apron: BaseApron = getFiringApron()): boolean {
  for (const s of apron.strips) {
    if (x >= s.x0 - 1e-9 && x <= s.x1 + 1e-9 && y >= s.y0 - 1e-9 && y <= s.y1 + 1e-9) return true;
  }
  return false;
}

/** Ray-casting point-in-polygon test (screen space, boundary may be either winding). */
export function pointInPolygon(
  p: { x: number; y: number },
  poly: readonly { x: number; y: number }[],
): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i, i += 1) {
    const a = poly[i];
    const b = poly[j];
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) {
      inside = !inside;
    }
  }
  return inside;
}

export interface BaseSilhouette {
  /** Ground footprint quad [b0,b1,b2,b3]. */
  footprint: ScreenPoint[];
  /** Raised roof quad [t0,t1,t2,t3]. */
  roof: ScreenPoint[];
  /** Visible -y wall [b0,b1,t1,t0]. */
  wallY: ScreenPoint[];
  /** Visible +x wall [b1,b2,t2,t1]. */
  wallX: ScreenPoint[];
  /** Union outline [b0,b1,b2,t2,t3,t0]. */
  outline: ScreenPoint[];
}

/** Raised roof quad of the bunker body in screen space. */
export function baseRoofQuad(proj: Projection, fortify = 0): ScreenPoint[] {
  const fp = getBaseFootprint(fortify);
  const h = proj.tilePx * fp.roofHeightTiles;
  return [
    proj.project(fp.x0, fp.y0, h),
    proj.project(fp.x1, fp.y0, h),
    proj.project(fp.x1, fp.y1, h),
    proj.project(fp.x0, fp.y1, h),
  ];
}

/** Screen-space footprint, roof, visible wall quads and union outline of the bunker body. */
export function baseSilhouette(proj: Projection, fortify = 0): BaseSilhouette {
  const fp = getBaseFootprint(fortify);
  const h = proj.tilePx * fp.roofHeightTiles;
  const b0 = proj.project(fp.x0, fp.y0, 0);
  const b1 = proj.project(fp.x1, fp.y0, 0);
  const b2 = proj.project(fp.x1, fp.y1, 0);
  const b3 = proj.project(fp.x0, fp.y1, 0);
  const t0 = proj.project(fp.x0, fp.y0, h);
  const t1 = proj.project(fp.x1, fp.y0, h);
  const t2 = proj.project(fp.x1, fp.y1, h);
  const t3 = proj.project(fp.x0, fp.y1, h);
  return {
    footprint: [b0, b1, b2, b3],
    roof: [t0, t1, t2, t3],
    wallY: [b0, b1, t1, t0],
    wallX: [b1, b2, t2, t1],
    outline: [b0, b1, b2, t2, t3, t0],
  };
}

/**
 * For each DEFENDER_ANCHORS slot: true when the anchor's ground point lies inside the
 * firing apron and outside the bunker's roof / wall / footprint screen polygons.
 */
export function defenderAnchorsClearOfBase(proj: Projection, fortify = 0): boolean[] {
  if (!proj || typeof proj.project !== 'function') return DEFENDER_ANCHORS.map(() => false);
  const sil = baseSilhouette(proj, fortify);
  const apron = getFiringApron();
  return DEFENDER_ANCHORS.map((a) => {
    if (!a || !Number.isFinite(a.x) || !Number.isFinite(a.y)) return false;
    if (!pointInApron(a.x, a.y, apron)) return false;
    const pt = proj.project(a.x, a.y, 0);
    return !(
      pointInPolygon(pt, sil.roof) ||
      pointInPolygon(pt, sil.wallY) ||
      pointInPolygon(pt, sil.wallX) ||
      pointInPolygon(pt, sil.footprint) ||
      pointInPolygon(pt, sil.outline)
    );
  });
}

/** Sandbag footprint radii (screen px per tilePx) used by the firing-line cover. */
export const SLOT_BAG_RX = 0.1;
export const SLOT_BAG_RY = 0.066;
/** Bracket post height in tile units (× tilePx). */
export const SLOT_POST_HEIGHT_TILES = 0.17;

/** Inverse of the fixed quarter-view axes: screen offset (in tilePx units) → tile offset. */
function screenOffsetToTile(sx: number, sy: number): { x: number; y: number } {
  return { x: (0.42 * sx + 0.84 * sy) / 0.7812, y: (0.46 * sx - 0.94 * sy) / 0.7812 };
}

export interface DefenderSlotLayout {
  index: number;
  /** Anchor ground point from DEFENDER_ANCHORS (continuous tile coords). */
  anchor: Vec2;
  active: boolean;
  /** Low-cover sandbag centres (continuous tile coords); empty for inactive slots. */
  bags: Array<{ x: number; y: number }>;
  /** Bracket post base (continuous tile coords) + height in tile units; null when inactive. */
  post: { x: number; y: number; heightTiles: number } | null;
  /** Firing tick centre in front of the cover (continuous tile coords); null when inactive. */
  tick: { x: number; y: number } | null;
}

/** Tile point → screen units (× tilePx, origin-free) using the fixed quarter-view axes. */
function tileToScreenRel(x: number, y: number): { x: number; y: number } {
  return { x: 0.94 * x + 0.84 * y, y: 0.46 * x - 0.42 * y };
}

function rectScreenPolygon(r: { x0: number; y0: number; x1: number; y1: number }): Array<{ x: number; y: number }> {
  return [
    tileToScreenRel(r.x0, r.y0),
    tileToScreenRel(r.x1, r.y0),
    tileToScreenRel(r.x1, r.y1),
    tileToScreenRel(r.x0, r.y1),
  ];
}

/** True when the whole screen-space ellipse (centre + radii, tilePx units) lies inside `poly`. */
function ellipseInsidePolygon(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  poly: readonly { x: number; y: number }[],
): boolean {
  const steps = 12;
  if (!pointInPolygon({ x: cx, y: cy }, poly)) return false;
  for (let k = 0; k < steps; k += 1) {
    const a = (k / steps) * TAU;
    if (!pointInPolygon({ x: cx + Math.cos(a) * rx, y: cy + Math.sin(a) * ry }, poly)) return false;
  }
  return true;
}

/** Strip of the apron that contains (x, y), or the nearest strip. */
function apronStripAt(apron: BaseApron, x: number, y: number): BaseApronStrip {
  let best = apron.strips[0];
  let bestDist = Infinity;
  for (const s of apron.strips) {
    const dx = x < s.x0 ? s.x0 - x : x > s.x1 ? x - s.x1 : 0;
    const dy = y < s.y0 ? s.y0 - y : y > s.y1 ? y - s.y1 : 0;
    const d = dx * dx + dy * dy;
    if (d < bestDist) {
      bestDist = d;
      best = s;
    }
    if (d === 0) break;
  }
  return best;
}

/**
 * Cover directions (screen degrees, +y down) ordered from the enemy-facing side
 * (tile −x / −y) around the anchor to the rear. Extra 5° steps are appended in code.
 */
const SLOT_COVER_PREFERRED: readonly number[] = [
  170, 155, 185, 140, 200, 125, 215, 110, 230, 95, 245, 80, 260, 65, 275, 50, 290, 35, 305, 20, 320, 5, 335, 350,
];
const SLOT_COVER_ANGLES: readonly number[] = (() => {
  const list = [...SLOT_COVER_PREFERRED];
  for (let d = 0; d < 360; d += 5) {
    if (!list.includes(d)) list.push(d);
  }
  return list;
})();
const SLOT_COVER_RADII: readonly number[] = [0.22, 0.25, 0.29];
/** Half-distance between the two sandbags of one cover pair (screen tilePx units). */
const SLOT_COVER_STEP = 0.072;
const SLOT_POST_OFFSETS: ReadonlyArray<readonly [number, number]> = [
  [0.24, -0.02],
  [0.14, -0.14],
  [0.26, 0.1],
  [0.25, -0.2],
  [0.12, 0.16],
  [-0.24, -0.06],
  [-0.22, 0.1],
  [0.08, 0.26],
  [-0.14, -0.2],
  [0.3, 0.02],
];

/**
 * Pure layout of the firing-line emplacements for `activeCount` defenders.
 * Sandbags form a low cover pair shifted to the enemy side of the anchor (screen-space
 * search over the apron strips): every bag ellipse is verified to sit fully inside one
 * apron strip and clear of every defender anchor foot (own anchor ≥ 2.05 bag radii,
 * other anchors ≥ 1.45) so characters and their contact shadows stay readable. The
 * bracket post sits to the side/rear and the firing tick just beyond the cover; all
 * positions stay inside the firing-apron strips.
 */
export function defenderSlotLayouts(activeCount: number): DefenderSlotLayout[] {
  const apron = getFiringApron();
  const stripPolys = apron.strips.map((s) => rectScreenPolygon(s));
  const insideApronEllipse = (cx: number, cy: number): boolean => {
    for (const poly of stripPolys) {
      if (ellipseInsidePolygon(cx, cy, SLOT_BAG_RX, SLOT_BAG_RY, poly)) return true;
    }
    return false;
  };
  const total = DEFENDER_ANCHORS.length;
  const activeN = clampInt(activeCount, 0, total);
  const anchors: Vec2[] = [];
  const anchorsScreen: Array<{ x: number; y: number }> = [];
  for (let i = 0; i < total; i += 1) {
    const raw = DEFENDER_ANCHORS[i];
    const a: Vec2 =
      raw && Number.isFinite(raw.x) && Number.isFinite(raw.y)
        ? { x: raw.x, y: raw.y }
        : { x: apron.x0 + 0.3 + i * 0.3, y: apron.y1 - 0.3 };
    anchors.push(a);
    anchorsScreen.push(tileToScreenRel(a.x, a.y));
  }
  const layouts: DefenderSlotLayout[] = [];

  for (let i = 0; i < total; i += 1) {
    const anchor = anchors[i];
    const aS = anchorsScreen[i];
    const active = i < activeN;
    const layout: DefenderSlotLayout = { index: i, anchor, active, bags: [], post: null, tick: null };

    if (active) {
      const step = SLOT_COVER_STEP;
      let chosen: { sx: number; sy: number; ux: number; uy: number } | null = null;
      let fallback: { sx: number; sy: number; ux: number; uy: number } | null = null;

      // Best-effort fallback (apron-contained + clear of the own anchor only).
      for (const deg of SLOT_COVER_ANGLES) {
        const rad = (deg * Math.PI) / 180;
        const ux = Math.cos(rad);
        const uy = Math.sin(rad);
        for (const radius of SLOT_COVER_RADII) {
          const sx = ux * radius;
          const sy = uy * radius;
          const cA = { x: sx + uy * step, y: sy - ux * step };
          const cB = { x: sx - uy * step, y: sy + ux * step };
          if (!insideApronEllipse(aS.x + cA.x, aS.y + cA.y)) continue;
          if (!insideApronEllipse(aS.x + cB.x, aS.y + cB.y)) continue;
          if (Math.hypot(cA.x / SLOT_BAG_RX, cA.y / SLOT_BAG_RY) < 2) continue;
          if (Math.hypot(cB.x / SLOT_BAG_RX, cB.y / SLOT_BAG_RY) < 2) continue;
          fallback = { sx, sy, ux, uy };
          break;
        }
        if (fallback) break;
      }

      // Primary search: inside an apron strip, clear of own and other anchor feet.
      outer: for (const radius of SLOT_COVER_RADII) {
        for (const deg of SLOT_COVER_ANGLES) {
          const rad = (deg * Math.PI) / 180;
          const ux = Math.cos(rad);
          const uy = Math.sin(rad);
          const sx = ux * radius;
          const sy = uy * radius;
          const cA = { x: sx + uy * step, y: sy - ux * step };
          const cB = { x: sx - uy * step, y: sy + ux * step };
          if (!insideApronEllipse(aS.x + cA.x, aS.y + cA.y)) continue;
          if (!insideApronEllipse(aS.x + cB.x, aS.y + cB.y)) continue;
          let clear = true;
          for (let j = 0; j < total && clear; j += 1) {
            const ajS = anchorsScreen[j];
            for (const c of [cA, cB]) {
              const dx = ajS.x - (aS.x + c.x);
              const dy = ajS.y - (aS.y + c.y);
              const nd = Math.hypot(dx / SLOT_BAG_RX, dy / SLOT_BAG_RY);
              if (j === i ? nd < 2.05 : nd < 1.45) {
                clear = false;
                break;
              }
            }
          }
          if (!clear) continue;
          chosen = { sx, sy, ux, uy };
          break outer;
        }
      }

      const cover = chosen ?? fallback;
      if (cover) {
        const cA = { x: cover.sx + cover.uy * step, y: cover.sy - cover.ux * step };
        const cB = { x: cover.sx - cover.uy * step, y: cover.sy + cover.ux * step };
        const tA = screenOffsetToTile(cA.x, cA.y);
        const tB = screenOffsetToTile(cB.x, cB.y);
        layout.bags = [
          { x: anchor.x + tA.x, y: anchor.y + tA.y },
          { x: anchor.x + tB.x, y: anchor.y + tB.y },
        ];
        // Firing tick: just beyond the cover toward the enemy, clamped inside its apron strip.
        const tickOff = screenOffsetToTile(cover.sx + cover.ux * 0.17, cover.sy + cover.uy * 0.17);
        const bagStrip = apronStripAt(apron, layout.bags[0].x, layout.bags[0].y);
        const tickX = anchor.x + tickOff.x;
        const tickY = anchor.y + tickOff.y;
        if (pointInApron(tickX, tickY, apron)) {
          layout.tick = { x: tickX, y: tickY };
        } else {
          layout.tick = {
            x: clamp(tickX, bagStrip.x0 + 0.03, bagStrip.x1 - 0.03),
            y: clamp(tickY, bagStrip.y0 + 0.03, bagStrip.y1 - 0.03),
          };
        }
      } else {
        // Last-resort deterministic fallback (current map never reaches this branch).
        const fb = apronStripAt(apron, anchor.x, anchor.y);
        layout.bags = [
          {
            x: clamp(anchor.x - 0.12, fb.x0 + 0.06, fb.x1 - 0.06),
            y: clamp(anchor.y - 0.16, fb.y0 + 0.06, fb.y1 - 0.06),
          },
        ];
        layout.tick = {
          x: clamp(anchor.x - 0.12, fb.x0 + 0.06, fb.x1 - 0.06),
          y: clamp(anchor.y - 0.12, fb.y0 + 0.06, fb.y1 - 0.06),
        };
      }

      // Bracket post to the side/rear on screen: inside an apron strip and clear of every anchor foot.
      for (const off of SLOT_POST_OFFSETS) {
        const pd = screenOffsetToTile(off[0], off[1]);
        const px = anchor.x + pd.x;
        const py = anchor.y + pd.y;
        const strip = apronStripAt(apron, px, py);
        if (px < strip.x0 + 0.02 || px > strip.x1 - 0.02 || py < strip.y0 + 0.02 || py > strip.y1 - 0.02) continue;
        const pS = tileToScreenRel(px, py);
        let ok = true;
        for (let j = 0; j < total && ok; j += 1) {
          const ajS = anchorsScreen[j];
          if (Math.hypot(ajS.x - pS.x, ajS.y - pS.y) < 0.19) ok = false;
        }
        if (!ok) continue;
        layout.post = { x: px, y: py, heightTiles: SLOT_POST_HEIGHT_TILES };
        break;
      }
      if (!layout.post) {
        const pd = screenOffsetToTile(SLOT_POST_OFFSETS[0][0], SLOT_POST_OFFSETS[0][1]);
        const strip = apronStripAt(apron, anchor.x + pd.x, anchor.y + pd.y);
        layout.post = {
          x: clamp(anchor.x + pd.x, strip.x0 + 0.03, strip.x1 - 0.03),
          y: clamp(anchor.y + pd.y, strip.y0 + 0.03, strip.y1 - 0.03),
          heightTiles: SLOT_POST_HEIGHT_TILES,
        };
      }
    }
    layouts.push(layout);
  }
  return layouts;
}

/* ------------------------------------------------------------------ */
/* Small utilities                                                      */
/* ------------------------------------------------------------------ */

function clampInt(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  const n = Math.round(v);
  return n < lo ? lo : n > hi ? hi : n;
}

/** Damage dimming: no work at all for undamaged structures; mixHex is memoized. */
function tone(hex: string, dim: number, extra = 0): string {
  const d = clamp01(dim + extra);
  if (d <= 0) return hex;
  return mixHex(hex, THERMAL.ink, d);
}

function lerpPoint(a: ScreenPoint, b: ScreenPoint, t: number): ScreenPoint {
  return { x: lerp(a.x, b.x, t), y: lerp(a.y, b.y, t) };
}

function resolveCell(cell: CellCoord | null | undefined, x: number, y: number): CellCoord {
  if (cell && Number.isFinite(cell.x) && Number.isFinite(cell.y)) {
    return { x: cell.x, y: cell.y };
  }
  const fx = Number.isFinite(x) ? Math.floor(x) : 0;
  const fy = Number.isFinite(y) ? Math.floor(y) : 0;
  return { x: fx, y: fy };
}

function tracePolygon(ctx: CanvasRenderingContext2D, pts: readonly ScreenPoint[]): void {
  if (!pts.length) return;
  ctx.beginPath();
  ctx.moveTo(pts[0].x, pts[0].y);
  for (let i = 1; i < pts.length; i += 1) ctx.lineTo(pts[i].x, pts[i].y);
  ctx.closePath();
}

function fillPolygon(ctx: CanvasRenderingContext2D, pts: readonly ScreenPoint[], fill: Paint): void {
  if (!pts.length) return;
  tracePolygon(ctx, pts);
  ctx.fillStyle = fill;
  ctx.fill();
}

function strokePolygon(ctx: CanvasRenderingContext2D, pts: readonly ScreenPoint[], stroke: Paint, width: number): void {
  if (!pts.length) return;
  tracePolygon(ctx, pts);
  ctx.strokeStyle = stroke;
  ctx.lineWidth = width;
  ctx.stroke();
}

function strokePolyline(ctx: CanvasRenderingContext2D, pts: readonly ScreenPoint[], stroke: Paint, width: number): void {
  if (pts.length < 2) return;
  ctx.beginPath();
  ctx.moveTo(pts[0].x, pts[0].y);
  for (let i = 1; i < pts.length; i += 1) ctx.lineTo(pts[i].x, pts[i].y);
  ctx.strokeStyle = stroke;
  ctx.lineWidth = width;
  ctx.stroke();
}

function strokeSegment(
  ctx: CanvasRenderingContext2D,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  stroke: Paint,
  width: number,
): void {
  ctx.beginPath();
  ctx.moveTo(x0, y0);
  ctx.lineTo(x1, y1);
  ctx.strokeStyle = stroke;
  ctx.lineWidth = width;
  ctx.stroke();
}

/* ------------------------------------------------------------------ */
/* Geometry helpers                                                     */
/* ------------------------------------------------------------------ */

interface PrismPoints {
  b0: ScreenPoint;
  b1: ScreenPoint;
  b2: ScreenPoint;
  b3: ScreenPoint;
  t0: ScreenPoint;
  t1: ScreenPoint;
  t2: ScreenPoint;
  t3: ScreenPoint;
}

/**
 * Tile-space box extruded upward on screen. b0=(x0,y0) b1=(x1,y0) b2=(x1,y1)
 * b3=(x0,y1); b1 is the front-most corner, so the visible vertical faces are
 * (b0,b1) [-y side] and (b1,b2) [+x side].
 */
function prismPoints(
  proj: Projection,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  heightPx: number,
  baseZ = 0,
): PrismPoints {
  const b0 = proj.project(x0, y0, baseZ);
  const b1 = proj.project(x1, y0, baseZ);
  const b2 = proj.project(x1, y1, baseZ);
  const b3 = proj.project(x0, y1, baseZ);
  return {
    b0,
    b1,
    b2,
    b3,
    t0: { x: b0.x, y: b0.y - heightPx },
    t1: { x: b1.x, y: b1.y - heightPx },
    t2: { x: b2.x, y: b2.y - heightPx },
    t3: { x: b3.x, y: b3.y - heightPx },
  };
}

function prismSilhouette(p: PrismPoints): ScreenPoint[] {
  return [p.b0, p.b1, p.b2, p.t2, p.t3, p.t0];
}

function fillPrism(
  ctx: CanvasRenderingContext2D,
  p: PrismPoints,
  sideY: Paint,
  sideX: Paint,
  top: Paint,
): void {
  fillPolygon(ctx, [p.b0, p.b1, p.t1, p.t0], sideY);
  fillPolygon(ctx, [p.b1, p.b2, p.t2, p.t1], sideX);
  fillPolygon(ctx, [p.t0, p.t1, p.t2, p.t3], top);
}

/** Bilinear point on a vertical face: a→b along the ground (u 0..1), raised by v*hPx. */
function facePoint(a: ScreenPoint, b: ScreenPoint, hPx: number, u: number, v: number): ScreenPoint {
  return { x: lerp(a.x, b.x, u), y: lerp(a.y, b.y, u) - hPx * v };
}

function faceQuad(
  a: ScreenPoint,
  b: ScreenPoint,
  hPx: number,
  u0: number,
  v0: number,
  u1: number,
  v1: number,
): ScreenPoint[] {
  return [
    facePoint(a, b, hPx, u0, v0),
    facePoint(a, b, hPx, u1, v0),
    facePoint(a, b, hPx, u1, v1),
    facePoint(a, b, hPx, u0, v1),
  ];
}

function alongPoint(
  origin: ScreenPoint,
  ax: number,
  ay: number,
  px: number,
  py: number,
  along: number,
  perp: number,
  lift = 0,
): ScreenPoint {
  return {
    x: origin.x + ax * along + px * perp,
    y: origin.y + ay * along + py * perp - lift,
  };
}

const cylBase: ScreenPoint[] = [];
const cylTop: ScreenPoint[] = [];
const ringScratch: ScreenPoint[] = [];
const ghostScratch: ScreenPoint[] = [];

/** Extruded ground-plane disc (pedestal / plinth / drum). */
function drawCylinder(
  ctx: CanvasRenderingContext2D,
  proj: Projection,
  cx: number,
  cy: number,
  rTiles: number,
  zPx: number,
  hPx: number,
  topFill: Paint,
  sideFill: Paint,
  rimStroke: Paint | null,
  sides = 12,
): void {
  const n = Math.max(6, sides);
  projectCircle(proj, cx, cy, rTiles, n, cylBase);
  for (let i = 0; i < n; i += 1) {
    const b = cylBase[i];
    b.y -= zPx;
    const t = cylTop[i] ?? (cylTop[i] = { x: 0, y: 0 });
    t.x = b.x;
    t.y = b.y - hPx;
  }

  // Visible front faces (edges whose screen y descends as we walk around).
  let frontIdx = 0;
  let frontY = -Infinity;
  for (let i = 0; i < n; i += 1) {
    const j = (i + 1) % n;
    const bi = cylBase[i];
    const bj = cylBase[j];
    if (bj.y > bi.y - 0.001) {
      fillPolygon(ctx, [bi, bj, cylTop[j], cylTop[i]], sideFill);
    }
    if (bi.y > frontY) {
      frontY = bi.y;
      frontIdx = i;
    }
  }
  // Top cap.
  tracePolygon(ctx, cylTop.slice(0, n));
  ctx.fillStyle = topFill;
  ctx.fill();
  if (rimStroke) {
    ctx.strokeStyle = rimStroke;
    ctx.lineWidth = 1.2;
    ctx.stroke();
  }
  // Vertical sheen at the front-most meridian.
  if (hPx > 3) {
    const f = cylBase[frontIdx];
    strokeSegment(ctx, f.x, f.y - 1, f.x, f.y - hPx + 1, rgba(THERMAL.steelHi, 0.22), Math.max(1, hPx * 0.14));
  }
}

function fillGroundDisc(
  ctx: CanvasRenderingContext2D,
  proj: Projection,
  cx: number,
  cy: number,
  rTiles: number,
  fill: Paint,
  segs = 14,
): void {
  projectCircle(proj, cx, cy, rTiles, segs, ghostScratch);
  fillPolygon(ctx, ghostScratch.slice(0, segs), fill);
}

function strokeGroundRing(
  ctx: CanvasRenderingContext2D,
  proj: Projection,
  cx: number,
  cy: number,
  rTiles: number,
  stroke: Paint,
  width: number,
  segs = 28,
): void {
  projectCircle(proj, cx, cy, rTiles, segs, ringScratch);
  tracePolygon(ctx, ringScratch.slice(0, segs));
  ctx.strokeStyle = stroke;
  ctx.lineWidth = width;
  ctx.stroke();
}

function drawHatch(
  ctx: CanvasRenderingContext2D,
  poly: readonly ScreenPoint[],
  stepPx: number,
  stroke: Paint,
  width: number,
): void {
  if (poly.length < 3) return;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const p of poly) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  const spanY = maxY - minY;
  const spanX = maxX - minX;
  if (!(spanX > 0) || !(spanY > 0)) return;
  const step = Math.max(4, stepPx) * Math.SQRT2;
  ctx.save();
  try {
    tracePolygon(ctx, poly);
    ctx.clip();
    ctx.strokeStyle = stroke;
    ctx.lineWidth = width;
    ctx.beginPath();
    // 45° hatch chords (x + y = k) clamped to the polygon bounding box, so every
    // emitted segment endpoint stays inside the silhouette bounds (tight trace).
    for (let k = minX + minY; k <= maxX + maxY; k += step) {
      const yHigh = Math.max(minY, k - maxX);
      const yLow = Math.min(maxY, k - minX);
      if (yLow <= yHigh) continue;
      ctx.moveTo(k - yHigh, yHigh);
      ctx.lineTo(k - yLow, yLow);
    }
    ctx.stroke();
  } finally {
    ctx.restore();
  }
}

/** Soft two-step glow dot in the low-res glow layer (cold-white or rust). */
function glowBlob(
  env: StructureEnv,
  x: number,
  y: number,
  radius: number,
  alpha: number,
  color: string = THERMAL.coolWhite,
): void {
  const g = env.glowCtx;
  if (!g || !(radius > 0) || !(alpha > 0)) return;
  const a = clamp01(alpha);
  g.save();
  try {
    g.fillStyle = rgba(color, a * 0.42);
    g.beginPath();
    g.arc(x, y, radius, 0, TAU);
    g.fill();
    g.fillStyle = rgba(color, a * 0.75);
    g.beginPath();
    g.arc(x, y, radius * 0.55, 0, TAU);
    g.fill();
  } finally {
    g.restore();
  }
}

/* ------------------------------------------------------------------ */
/* Barricades                                                           */
/* ------------------------------------------------------------------ */

interface BarricadeBodyInfo {
  cx: number;
  cy: number;
  tp: number;
  tier: BarricadeTier;
  stage: 0 | 1 | 2 | 3;
  ratio: number;
  time: number;
  id: number;
  hit: number;
  pulse: number;
  dust: number;
  seed: number;
}

function drawCracksOnFaces(
  ctx: CanvasRenderingContext2D,
  p: PrismPoints,
  hPx: number,
  tp: number,
  stage: 0 | 1 | 2 | 3,
  ratio: number,
  seed: number,
  opts?: { hole?: boolean },
): void {
  const count = stage === 0 ? (ratio > 0.1 ? 1 : 0) : stage === 1 ? 2 : stage === 2 ? 4 : 6;
  for (let i = 0; i < count; i += 1) {
    const onX = (i & 1) === 0;
    const a = onX ? p.b1 : p.b0;
    const b = onX ? p.b2 : p.b1;
    const base = seed + i * 13;
    let u = 0.14 + hash01(base, 3, 17) * 0.72;
    let v = 0.95;
    const pts: ScreenPoint[] = [facePoint(a, b, hPx, u, v)];
    const segs = 3 + (i % 2);
    for (let s = 0; s < segs; s += 1) {
      u = clamp(u + (hash01(base, s, 31) - 0.5) * 0.24, 0.05, 0.95);
      v = clamp(v - 0.1 - hash01(base, s, 37) * 0.11, 0.06, 0.95);
      pts.push(facePoint(a, b, hPx, u, v));
    }
    strokePolyline(ctx, pts, rgba(THERMAL.ink, 0.82), Math.max(1.2, tp * (stage >= 2 ? 0.034 : 0.024)));
    const lip: ScreenPoint[] = pts.map((q) => ({ x: q.x + 0.9, y: q.y + 0.5 }));
    strokePolyline(ctx, lip, rgba(THERMAL.coolWhite, stage >= 2 ? 0.16 : 0.1), 1);
    if (stage >= 2 && pts.length >= 3) {
      const o = pts[1];
      const br = facePoint(a, b, hPx, clamp(u + 0.12, 0.05, 0.95), clamp(v + 0.06, 0.06, 0.95));
      strokeSegment(ctx, o.x, o.y, br.x, br.y, rgba(THERMAL.ink, 0.72), Math.max(1, tp * 0.022));
    }
  }

  // Dark gouges / scorch patches.
  const gouges = stage === 0 ? 0 : stage === 1 ? 1 : stage === 2 ? 2 : 3;
  for (let g = 0; g < gouges; g += 1) {
    const onX = (g & 1) === 0;
    const a = onX ? p.b1 : p.b0;
    const b = onX ? p.b2 : p.b1;
    const u0 = 0.25 + hash01(seed + 50 + g, 3, 5) * 0.5;
    const v0 = 0.25 + hash01(seed + 50 + g, 4, 7) * 0.4;
    const w = 0.07 + hash01(seed + 50 + g, 5, 9) * 0.07;
    const hh = 0.09 + hash01(seed + 50 + g, 6, 11) * 0.1;
    const q = [facePoint(a, b, hPx, u0 - w, v0), facePoint(a, b, hPx, u0 + w, v0 + hh * 0.2), facePoint(a, b, hPx, u0 + w * 0.6, v0 + hh), facePoint(a, b, hPx, u0 - w * 0.7, v0 + hh * 0.72)];
    fillPolygon(ctx, q, rgba(THERMAL.ink, 0.42));
  }

  // Breach hole when near collapse.
  if (stage >= 3 && opts?.hole) {
    const a = p.b1;
    const b = p.b2;
    const hole = [
      facePoint(a, b, hPx, 0.34, 0.1),
      facePoint(a, b, hPx, 0.42, 0.62),
      facePoint(a, b, hPx, 0.56, 0.5),
      facePoint(a, b, hPx, 0.67, 0.74),
      facePoint(a, b, hPx, 0.72, 0.16),
      facePoint(a, b, hPx, 0.55, 0.06),
    ];
    fillPolygon(ctx, hole, rgba(THERMAL.ink, 0.86));
    strokePolygon(ctx, hole, rgba(THERMAL.steelMid, 0.5), 1.2);
    strokeSegment(ctx, hole[1].x, hole[1].y, hole[1].x + tp * 0.045, hole[1].y - tp * 0.05, rgba(THERMAL.steelMid, 0.72), 1.3);
    strokeSegment(ctx, hole[3].x, hole[3].y, hole[3].x - tp * 0.035, hole[3].y + tp * 0.045, rgba(THERMAL.steelMid, 0.72), 1.3);
  }
}

function drawTopNotch(ctx: CanvasRenderingContext2D, p: PrismPoints, tp: number, stage: 0 | 1 | 2 | 3, seam = 1): void {
  if (stage < 2) return;
  const cut = (stage === 2 ? 0.2 : 0.32) / seam;
  const a = lerpPoint(p.t1, p.t0, cut);
  const depth = tp * (stage === 2 ? 0.06 : 0.1);
  const mid = lerpPoint(a, p.t1, 0.5);
  fillPolygon(
    ctx,
    [a, p.t1, { x: lerp(mid.x, p.t1.x, 0.45), y: mid.y + depth * 1.15 }, { x: lerp(a.x, mid.x, 0.55), y: mid.y + depth * 0.72 }],
    rgba(THERMAL.ink, 0.82),
  );
  strokePolyline(ctx, [a, { x: lerp(a.x, mid.x, 0.55), y: mid.y + depth * 0.72 }], rgba(THERMAL.coolWhite, 0.16), 1);
}

function drawWireCrown(
  ctx: CanvasRenderingContext2D,
  a: ScreenPoint,
  b: ScreenPoint,
  postH: number,
  tp: number,
  alpha: number,
): void {
  strokeSegment(ctx, a.x, a.y, a.x, a.y - postH, rgba(THERMAL.steelLight, 0.8 * alpha), 1.6);
  strokeSegment(ctx, b.x, b.y, b.x, b.y - postH, rgba(THERMAL.steelLight, 0.8 * alpha), 1.6);
  const wire: ScreenPoint[] = [];
  const steps = 6;
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    wire.push({
      x: lerp(a.x, b.x, t),
      y: lerp(a.y, b.y, t) - postH + (i % 2 === 0 ? 0 : tp * 0.045),
    });
  }
  strokePolyline(ctx, wire, rgba(THERMAL.steelHi, 0.36 * alpha), 1.1);
}

function drawBarricadeBody(ctx: CanvasRenderingContext2D, env: StructureEnv, info: BarricadeBodyInfo): void {
  const proj = env.proj;
  const { cx, cy, tp, tier, stage, ratio, time, id, hit, pulse, dust, seed } = info;
  // info.cx / info.cy are cell CENTRES; barricadeFootprint expects the cell origin so the
  // wall stays aligned with its cell highlight / selection bracket / attack point.
  const fp = barricadeFootprint(tier, cx - 0.5, cy - 0.5);
  const { x0, y0, x1, y1 } = fp;
  const hPx = tp * fp.h;
  const dim = stage === 0 ? 0 : stage === 1 ? 0.07 : stage === 2 ? 0.16 : 0.27;
  const rim = 1 - dim;
  const p = prismPoints(proj, x0, y0, x1, y1, hPx);

  // Ground contact shadow.
  fillPolygon(ctx, rectPolygonLocal(proj, x0 - 0.05, y0 - 0.04, x1 + 0.06, y1 + 0.05), rgba(THERMAL.ink, 0.5));

  let crackPrism = p;
  let crackH = hPx;

  if (tier === 1) {
    // T1 허름한: sheet metal, tire stack, chain-link wire.
    fillPolygon(ctx, [p.b0, p.b1, p.t1, p.t0], tone(THERMAL.steelDark, dim, 0.12));
    fillPolygon(ctx, [p.b1, p.b2, p.t2, p.t1], tone(THERMAL.steel, dim, 0.04));
    fillPolygon(ctx, [p.t0, p.t1, p.t2, p.t3], tone(mixHex(THERMAL.steel, THERMAL.steelMid, 0.6), dim));

    // Corrugated sheet ribs.
    for (let i = 1; i <= 4; i += 1) {
      const u = i / 5;
      const a = facePoint(p.b1, p.b2, hPx, u, 0.08);
      const b = facePoint(p.b1, p.b2, hPx, u, 0.92);
      strokeSegment(ctx, a.x, a.y, b.x, b.y, rgba(THERMAL.steelDark, 0.7), 1.2);
    }
    // Sheet overlap seam on the -y face.
    const s0 = facePoint(p.b0, p.b1, hPx, 0.05, 0.55);
    const s1 = facePoint(p.b0, p.b1, hPx, 0.95, 0.55);
    strokeSegment(ctx, s0.x, s0.y, s1.x, s1.y, rgba(THERMAL.steelHi, 0.3 * rim), 1.1);

    // Bent flap of sheet metal poking up on the left end.
    const flapA = lerpPoint(p.t0, p.t1, 0.05);
    const flapB = lerpPoint(p.t0, p.t1, 0.5);
    fillPolygon(
      ctx,
      [flapA, flapB, { x: lerp(flapB.x, p.t1.x, 0.18), y: flapB.y - tp * 0.06 }, { x: flapA.x + tp * 0.03, y: flapA.y - tp * 0.035 }],
      tone(THERMAL.steelMid, dim),
    );
    strokeSegment(ctx, flapA.x, flapA.y, flapA.x + tp * 0.03, flapA.y - tp * 0.035, rgba(THERMAL.steelHi, 0.5 * rim), 1.1);

    // Tire stack leaning at the left-front corner.
    const tg = proj.project(x0 - 0.03, y0 + 0.42);
    for (let i = 0; i < 2; i += 1) {
      const ty = tg.y - tp * (0.035 + i * 0.085);
      ctx.beginPath();
      ctx.ellipse(tg.x, ty, tp * 0.115, tp * 0.075, 0, 0, TAU);
      ctx.fillStyle = tone(THERMAL.steelDark, dim, 0.08);
      ctx.fill();
      ctx.strokeStyle = rgba(THERMAL.steelMid, 0.8 * rim);
      ctx.lineWidth = 1.6;
      ctx.stroke();
      ctx.beginPath();
      ctx.ellipse(tg.x, ty, tp * 0.05, tp * 0.03, 0, 0, TAU);
      ctx.fillStyle = rgba(THERMAL.ink, 0.92);
      ctx.fill();
    }

    // Top edge + wire crown.
    strokePolyline(ctx, [p.t0, p.t1, p.t2], rgba(THERMAL.steelHi, 0.42 * rim), 1.3);
    const wA = lerpPoint(p.t0, p.t1, 0.14);
    const wB = lerpPoint(p.t1, p.t2, 0.18);
    drawWireCrown(ctx, wA, wB, tp * 0.13, tp, rim);
  } else if (tier === 2) {
    // T2 보수된: planks added, weld seams, straps.
    fillPrism(
      ctx,
      p,
      tone(mixHex(THERMAL.steelDark, THERMAL.steel, 0.7), dim),
      tone(mixHex(THERMAL.steel, THERMAL.steelMid, 0.5), dim),
      tone(mixHex(THERMAL.steelMid, THERMAL.steelLight, 0.35), dim),
    );
    const plank = tone(mixHex(THERMAL.steel, THERMAL.concreteLight, 0.45), dim);
    const plankEdge = rgba(THERMAL.ink, 0.7);
    const board = (a: ScreenPoint, b: ScreenPoint, u0: number, u1: number, v0: number, v1: number, th: number): void => {
      const q = [
        facePoint(a, b, hPx, u0, v0),
        facePoint(a, b, hPx, u1, v1),
        facePoint(a, b, hPx, u1, v1 + th),
        facePoint(a, b, hPx, u0, v0 + th),
      ];
      fillPolygon(ctx, q, plank);
      strokePolygon(ctx, q, plankEdge, 1);
      strokeSegment(ctx, q[3].x, q[3].y, q[2].x, q[2].y, rgba(THERMAL.coolWhite, 0.22 * rim), 1);
    };
    // +x face planks (diagonal brace + lower rail).
    board(p.b1, p.b2, 0.05, 0.95, 0.14, 0.38, 0.14);
    board(p.b1, p.b2, 0.07, 0.93, 0.62, 0.72, 0.12);
    // -y face plank.
    board(p.b0, p.b1, 0.09, 0.91, 0.22, 0.44, 0.15);

    // Corner posts.
    const post = (a: ScreenPoint, b: ScreenPoint, u0: number, u1: number): void => {
      const q = faceQuad(a, b, hPx, u0, 0, u1, 0.98);
      fillPolygon(ctx, q, tone(THERMAL.steelDark, dim, 0.02));
      const e0 = facePoint(a, b, hPx, u0, 0.02);
      const e1 = facePoint(a, b, hPx, u0, 0.98);
      strokeSegment(ctx, e0.x, e0.y, e1.x, e1.y, rgba(THERMAL.steelHi, 0.4 * rim), 1);
    };
    post(p.b1, p.b2, 0.0, 0.07);
    post(p.b1, p.b2, 0.93, 1.0);
    post(p.b0, p.b1, 0.0, 0.06);
    post(p.b0, p.b1, 0.94, 1.0);

    // Dark straps wrapping over the top.
    for (const u of [0.33, 0.68]) {
      const topIn = lerpPoint(p.t1, p.t2, u);
      const topOut = lerpPoint(p.t0, p.t3, u);
      strokeSegment(ctx, topIn.x, topIn.y, topOut.x, topOut.y, rgba(THERMAL.ink, 0.5), Math.max(2.4, tp * 0.055));
      const sa = facePoint(p.b1, p.b2, hPx, u, 0.02);
      const sb = facePoint(p.b1, p.b2, hPx, u, 0.98);
      strokeSegment(ctx, sa.x, sa.y, sb.x, sb.y, rgba(THERMAL.ink, 0.48), Math.max(2, tp * 0.045));
    }

    // Weld beads along the corner seam.
    const bead = rgba(THERMAL.steelHi, 0.7 * rim);
    for (let i = 0; i < 5; i += 1) {
      const w = facePoint(p.b1, p.b2, hPx, 0.085, 0.14 + i * 0.18);
      ctx.beginPath();
      ctx.arc(w.x, w.y, Math.max(1.1, tp * 0.02), 0, TAU);
      ctx.fillStyle = bead;
      ctx.fill();
    }
    strokePolyline(ctx, [p.b0, p.t0], rgba(THERMAL.steelHi, 0.35 * rim), 1.2);
    strokePolyline(ctx, [p.t0, p.t1, p.t2], rgba(THERMAL.steelHi, 0.5 * rim), 1.4);
    const wA = lerpPoint(p.t0, p.t1, 0.12);
    const wB = lerpPoint(p.t1, p.t2, 0.14);
    drawWireCrown(ctx, wA, wB, tp * 0.11, tp, rim);
  } else if (tier === 3) {
    // T3 견고한: steel frame + concrete blocks.
    const concH = hPx * 0.84;
    crackPrism = prismPoints(proj, x0, y0, x1, y1, concH);
    crackH = concH;
    fillPrism(
      ctx,
      crackPrism,
      tone(mixHex(THERMAL.concreteDark, THERMAL.concrete, 0.35), dim),
      tone(mixHex(THERMAL.concreteDark, THERMAL.concrete, 0.6), dim),
      tone(mixHex(THERMAL.concrete, THERMAL.concreteLight, 0.5), dim),
    );
    // Block joints.
    for (const [a, b] of [
      [crackPrism.b1, crackPrism.b2],
      [crackPrism.b0, crackPrism.b1],
    ] as const) {
      const h0 = facePoint(a, b, concH, 0.02, 0.5);
      const h1 = facePoint(a, b, concH, 0.98, 0.5);
      strokeSegment(ctx, h0.x, h0.y, h1.x, h1.y, rgba(THERMAL.ink, 0.5), 1.1);
      for (const u of [0.33, 0.66]) {
        const v0 = facePoint(a, b, concH, u, 0.02);
        const v1 = facePoint(a, b, concH, u, 0.98);
        strokeSegment(ctx, v0.x, v0.y, v1.x, v1.y, rgba(THERMAL.ink, 0.45), 1.1);
      }
    }

    // Steel frame posts on both visible faces.
    const post = (a: ScreenPoint, b: ScreenPoint, u0: number, u1: number): void => {
      fillPolygon(ctx, faceQuad(a, b, concH, u0, 0, u1, 0.99), tone(THERMAL.steelMid, dim));
      const e0 = facePoint(a, b, concH, u0, 0.02);
      const e1 = facePoint(a, b, concH, u0, 0.98);
      strokeSegment(ctx, e0.x, e0.y, e1.x, e1.y, rgba(THERMAL.steelHi, 0.5 * rim), 1.2);
    };
    post(crackPrism.b1, crackPrism.b2, 0.03, 0.12);
    post(crackPrism.b1, crackPrism.b2, 0.44, 0.52);
    post(crackPrism.b1, crackPrism.b2, 0.86, 0.95);
    post(crackPrism.b0, crackPrism.b1, 0.04, 0.1);
    post(crackPrism.b0, crackPrism.b1, 0.9, 0.96);

    // Diagonal steel brace on the +x face.
    const da = facePoint(crackPrism.b1, crackPrism.b2, concH, 0.12, 0.12);
    const db = facePoint(crackPrism.b1, crackPrism.b2, concH, 0.86, 0.82);
    strokeSegment(ctx, da.x, da.y, db.x, db.y, tone(THERMAL.steelMid, dim), Math.max(2.6, tp * 0.055));
    strokeSegment(ctx, da.x, da.y - 0.8, db.x, db.y - 0.8, rgba(THERMAL.steelHi, 0.45 * rim), 1);

    // Top steel beam frame (overhangs slightly).
    const beamH = hPx - concH;
    const beam = prismPoints(proj, x0 - 0.015, y0 - 0.015, x1 + 0.015, y1 + 0.015, beamH, concH);
    fillPrism(ctx, beam, tone(THERMAL.steel, dim), tone(THERMAL.steelMid, dim), tone(mixHex(THERMAL.steelMid, THERMAL.steelLight, 0.5), dim));
    strokePolyline(ctx, [beam.t0, beam.t1, beam.t2], rgba(THERMAL.steelHi, 0.58 * rim), 1.5);
    strokeSegment(ctx, beam.t0.x, beam.t0.y, beam.b0.x, beam.b0.y, rgba(THERMAL.steelHi, 0.32 * rim), 1);

    // Concrete cap block on top.
    const cap = prismPoints(proj, x0 + 0.16, y0 + 0.2, x1 - 0.16, y1 - 0.2, tp * 0.075, hPx);
    fillPrism(
      ctx,
      cap,
      tone(THERMAL.concreteDark, dim),
      tone(THERMAL.concrete, dim),
      tone(mixHex(THERMAL.concrete, THERMAL.concreteLight, 0.6), dim),
    );
    strokePolyline(ctx, [cap.t0, cap.t1, cap.t2], rgba(THERMAL.coolWhite, 0.26 * rim), 1.1);
  } else {
    // T4 완성된: thick wall, reinforced plates, buttresses, warning lamps.
    const wallH = hPx * 0.84;
    crackPrism = prismPoints(proj, x0, y0, x1, y1, wallH);
    crackH = wallH;
    fillPrism(
      ctx,
      crackPrism,
      tone(mixHex(THERMAL.concreteDark, THERMAL.concrete, 0.36), dim),
      tone(mixHex(THERMAL.concreteDark, THERMAL.concrete, 0.62), dim),
      tone(mixHex(THERMAL.concrete, THERMAL.concreteLight, 0.5), dim),
    );
    // Formwork lines.
    for (const [a, b] of [
      [crackPrism.b1, crackPrism.b2],
      [crackPrism.b0, crackPrism.b1],
    ] as const) {
      for (const v of [0.34, 0.67]) {
        const l0 = facePoint(a, b, wallH, 0.03, v);
        const l1 = facePoint(a, b, wallH, 0.97, v);
        strokeSegment(ctx, l0.x, l0.y, l1.x, l1.y, rgba(THERMAL.ink, 0.45), 1.1);
      }
      for (const u of [0.33, 0.66]) {
        const l0 = facePoint(a, b, wallH, u, 0.03);
        const l1 = facePoint(a, b, wallH, u, 0.97);
        strokeSegment(ctx, l0.x, l0.y, l1.x, l1.y, rgba(THERMAL.ink, 0.38), 1);
      }
    }
    // Buttress bands at the wall ends.
    for (const [a, b] of [
      [crackPrism.b1, crackPrism.b2],
      [crackPrism.b0, crackPrism.b1],
    ] as const) {
      for (const [u0, u1] of [
        [0.0, 0.07],
        [0.93, 1.0],
      ] as const) {
        fillPolygon(ctx, faceQuad(a, b, wallH, u0, 0, u1, 0.97), tone(THERMAL.steelMid, dim));
        const e0 = facePoint(a, b, wallH, u0, 0.02);
        const e1 = facePoint(a, b, wallH, u0, 0.96);
        strokeSegment(ctx, e0.x, e0.y, e1.x, e1.y, rgba(THERMAL.steelHi, 0.45 * rim), 1.2);
      }
    }
    // Bolted steel armor plates on the +x face.
    const plateFill = tone(mixHex(THERMAL.steel, THERMAL.steelMid, 0.55), dim);
    for (const [u0, u1] of [
      [0.11, 0.47],
      [0.53, 0.89],
    ] as const) {
      const q = faceQuad(crackPrism.b1, crackPrism.b2, wallH, u0, 0.16, u1, 0.64);
      fillPolygon(ctx, q, plateFill);
      strokePolygon(ctx, q, rgba(THERMAL.ink, 0.78), 1.3);
      strokeSegment(ctx, q[3].x, q[3].y, q[2].x, q[2].y, rgba(THERMAL.steelHi, 0.45 * rim), 1.1);
      for (const [ru, rv] of [
        [u0 + 0.04, 0.21],
        [u1 - 0.04, 0.21],
        [u1 - 0.04, 0.59],
        [u0 + 0.04, 0.59],
      ] as const) {
        const rp = facePoint(crackPrism.b1, crackPrism.b2, wallH, ru, rv);
        ctx.beginPath();
        ctx.arc(rp.x, rp.y, Math.max(1, tp * 0.018), 0, TAU);
        ctx.fillStyle = rgba(THERMAL.steelHi, 0.62 * rim);
        ctx.fill();
      }
    }
    // Plate + hazard slashes on the -y face.
    const plateY = faceQuad(crackPrism.b0, crackPrism.b1, wallH, 0.16, 0.2, 0.84, 0.62);
    fillPolygon(ctx, plateY, tone(mixHex(THERMAL.steel, THERMAL.steelMid, 0.45), dim));
    strokePolygon(ctx, plateY, rgba(THERMAL.ink, 0.75), 1.3);
    for (let i = 0; i < 3; i += 1) {
      const u = 0.3 + i * 0.16;
      const a = facePoint(crackPrism.b0, crackPrism.b1, wallH, u, 0.24);
      const b = facePoint(crackPrism.b0, crackPrism.b1, wallH, u + 0.05, 0.58);
      strokeSegment(ctx, a.x, a.y, b.x, b.y, rgba(THERMAL.ink, 0.6), Math.max(1.6, tp * 0.034));
    }

    // Parapet cap with steel cladding.
    const cap = prismPoints(proj, x0 + 0.06, y0 + 0.06, x1 - 0.06, y1 - 0.06, hPx - wallH, wallH);
    fillPrism(
      ctx,
      cap,
      tone(THERMAL.steel, dim),
      tone(THERMAL.steelMid, dim),
      tone(mixHex(THERMAL.steelMid, THERMAL.steelLight, 0.55), dim),
    );
    strokePolyline(ctx, [cap.t0, cap.t1, cap.t2], rgba(THERMAL.steelHi, 0.62 * rim), 1.6);
    strokePolyline(ctx, [cap.t3, cap.t0], rgba(THERMAL.steelHi, 0.35 * rim), 1.2);

    // Warning lamps on posts (cold-white blink — the only bright elements).
    const lamps: ReadonlyArray<{ a: ScreenPoint; b: ScreenPoint; t: number }> = [
      { a: cap.t0, b: cap.t1, t: 0.12 },
      { a: cap.t1, b: cap.t2, t: 0.56 },
    ];
    for (let li = 0; li < lamps.length; li += 1) {
      const lp = lamps[li];
      const base = lerpPoint(lp.a, lp.b, lp.t);
      const postH = tp * 0.12;
      strokeSegment(ctx, base.x, base.y, base.x, base.y - postH, tone(THERMAL.steelDark, dim, 0.12), Math.max(2, tp * 0.032));
      const hy = base.y - postH - tp * 0.02;
      ctx.beginPath();
      ctx.arc(base.x, hy, Math.max(2.6, tp * 0.05), 0, TAU);
      ctx.fillStyle = tone(THERMAL.steel, dim);
      ctx.fill();
      ctx.strokeStyle = rgba(THERMAL.steelHi, 0.55 * rim);
      ctx.lineWidth = 1;
      ctx.stroke();
      const blink = 0.5 + 0.5 * Math.sin(time * 2.6 + id * 1.7 + li * 2.3);
      const lit = 0.3 + 0.7 * blink * blink;
      ctx.beginPath();
      ctx.arc(base.x, hy - 0.5, Math.max(1.8, tp * 0.03), 0, TAU);
      ctx.fillStyle = rgba(THERMAL.hot, 0.35 + 0.65 * lit);
      ctx.fill();
      glowBlob(env, base.x, hy, tp * (0.1 + 0.05 * lit), 0.2 * lit, THERMAL.coolWhite);
    }
  }

  // Damage regimes: cracks → heavy cracks → near collapse.
  drawCracksOnFaces(ctx, crackPrism, crackH, tp, stage, ratio, seed, { hole: stage >= 3 });
  drawTopNotch(ctx, p, tp, stage);
  // Missing chunk of the top on near collapse.
  if (stage >= 3) {
    const c = lerpPoint(p.t1, p.t2, 0.35);
    fillPolygon(
      ctx,
      [c, { x: c.x + tp * 0.1, y: c.y - tp * 0.05 }, { x: c.x + tp * 0.14, y: c.y + tp * 0.02 }, { x: c.x + tp * 0.04, y: c.y + tp * 0.07 }],
      rgba(THERMAL.ink, 0.78),
    );
    // Pulverized debris at the foot of the wall.
    const fb = proj.project(x0 - 0.02, y0 + 0.72);
    ctx.fillStyle = rgba(THERMAL.rubble, 0.6);
    ctx.beginPath();
    ctx.ellipse(fb.x, fb.y, tp * 0.085, tp * 0.055, 0.2, 0, TAU);
    ctx.fill();
    ctx.beginPath();
    ctx.ellipse(fb.x + tp * 0.11, fb.y + tp * 0.03, tp * 0.05, tp * 0.036, -0.2, 0, TAU);
    ctx.fill();
  }

  // Hit flash + glow pop.
  if (hit > 0) {
    fillPolygon(ctx, prismSilhouette(p), rgba(THERMAL.coolWhite, 0.26 * hit));
    const mid = { x: (p.t1.x + p.b1.x) * 0.5, y: (p.t1.y + p.b1.y) * 0.5 };
    glowBlob(env, mid.x, mid.y, tp * 0.5, 0.2 * hit, THERMAL.coolWhite);
  }

  // Built / upgraded pulse ring.
  if (pulse > 0) {
    const grow = 1 - pulse;
    const ring = prismPoints(proj, x0 - 0.04 - grow * 0.12, y0 - 0.04 - grow * 0.12, x1 + 0.04 + grow * 0.12, y1 + 0.04 + grow * 0.12, hPx);
    strokePolyline(ctx, [ring.b0, ring.b1, ring.b2], rgba(THERMAL.hot, 0.72 * pulse), 2.2);
    strokePolygon(ctx, [ring.t0, ring.t1, ring.t2, ring.t3], rgba(THERMAL.hot, 0.55 * pulse), 1.8);
    fillPolygon(ctx, prismSilhouette(p), rgba(THERMAL.coolWhite, 0.18 * pulse));
    glowBlob(env, p.t1.x, p.t1.y - tp * 0.08, tp * (0.5 + 0.28 * pulse), 0.24 * pulse, THERMAL.coolWhite);
  }

  // Dust ticks from recent hits.
  if (dust > 0) {
    const prog = 1 - dust;
    for (let k = 0; k < 3; k += 1) {
      const hx = hash01(seed, k, 71);
      const hy = hash01(seed, k, 73);
      const bx = lerp(p.t0.x, p.t2.x, 0.2 + hx * 0.58) + (hx - 0.5) * tp * 0.34 * prog;
      const by = lerp(p.t1.y, p.t2.y, 0.5) - prog * tp * (0.12 + hy * 0.24) - hy * tp * 0.08;
      ctx.beginPath();
      ctx.arc(bx, by, tp * (0.04 + 0.07 * prog + hy * 0.02), 0, TAU);
      ctx.fillStyle = rgba(THERMAL.coolGray, 0.26 * dust * (0.5 + hy * 0.5));
      ctx.fill();
    }
  }
}

function rectPolygonLocal(proj: Projection, x0: number, y0: number, x1: number, y1: number): ScreenPoint[] {
  return [proj.project(x0, y0), proj.project(x1, y0), proj.project(x1, y1), proj.project(x0, y1)];
}

function drawCellBrackets(
  ctx: CanvasRenderingContext2D,
  proj: Projection,
  cellX: number,
  cellY: number,
  inset: number,
  stroke: Paint,
  width: number,
  lenTiles = 0.18,
): void {
  const x0 = cellX + inset;
  const y0 = cellY + inset;
  const x1 = cellX + 1 - inset;
  const y1 = cellY + 1 - inset;
  const corners: ReadonlyArray<[number, number, number, number]> = [
    [x0, y0, 1, 1],
    [x1, y0, -1, 1],
    [x1, y1, -1, -1],
    [x0, y1, 1, -1],
  ];
  ctx.save();
  try {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = width;
    ctx.lineJoin = 'miter';
    ctx.beginPath();
    for (const [cx, cy, sx, sy] of corners) {
      const o = proj.project(cx, cy);
      const px = proj.project(cx + sx * lenTiles, cy);
      const py = proj.project(cx, cy + sy * lenTiles);
      ctx.moveTo(px.x, px.y);
      ctx.lineTo(o.x, o.y);
      ctx.lineTo(py.x, py.y);
    }
    ctx.stroke();
  } finally {
    ctx.restore();
  }
}

function drawSelectionBracket(
  ctx: CanvasRenderingContext2D,
  env: StructureEnv,
  cellX: number,
  cellY: number,
  tp: number,
): void {
  const inset = 0.025;
  const quad = cellQuad(env.proj, cellX, cellY, inset);
  strokePolygon(ctx, quad, rgba(THERMAL.coolWhite, 0.6), 1.6);
  drawCellBrackets(ctx, env.proj, cellX, cellY, inset, rgba(THERMAL.hot, 0.95), Math.max(2, tp * 0.05), 0.2);
  const g = env.glowCtx;
  if (g) {
    g.save();
    try {
      tracePolygon(g, quad);
      g.strokeStyle = rgba(THERMAL.coolWhite, 0.26);
      g.lineWidth = Math.max(4, tp * 0.12);
      g.stroke();
    } finally {
      g.restore();
    }
  }
}

function drawBarricadeGhost(env: StructureEnv, b: Barricade): void {
  const ctx = env.ctx;
  const proj = env.proj;
  const tp = proj.tilePx;
  const cell = resolveCell(b?.cell, Number.isFinite(b?.x) ? b.x : 0, Number.isFinite(b?.y) ? b.y : 0);
  const tier = clampInt(b?.tier ?? 1, 1, 4) as BarricadeTier;
  // barricadeFootprint is cell-origin based → pass the cell origin (not the centre).
  const fp = barricadeFootprint(tier, cell.x, cell.y);
  const hPx = tp * fp.h;
  const p = prismPoints(proj, fp.x0, fp.y0, fp.x1, fp.y1, hPx);
  const sil = prismSilhouette(p);

  ctx.save();
  try {
    ctx.lineJoin = 'miter';
    // Ground footprint + cell frame.
    fillPolygon(ctx, cellQuad(proj, cell.x, cell.y, 0.06), rgba(THERMAL.coolWhite, 0.1));
    strokePolygon(ctx, cellQuad(proj, cell.x, cell.y, 0.04), rgba(THERMAL.hotSoft, 0.6), 1.4);
    // Translucent cold-white mass.
    fillPolygon(ctx, [p.b0, p.b1, p.t1, p.t0], rgba(THERMAL.coolWhite, 0.14));
    fillPolygon(ctx, [p.b1, p.b2, p.t2, p.t1], rgba(THERMAL.coolWhite, 0.2));
    fillPolygon(ctx, [p.t0, p.t1, p.t2, p.t3], rgba(THERMAL.hot, 0.24));
    // Hatching + wireframe.
    drawHatch(ctx, sil, Math.max(4.5, tp * 0.13), rgba(THERMAL.hot, 0.5), 1);
    strokePolygon(ctx, sil, rgba(THERMAL.hot, 0.85), 1.5);
    strokePolygon(ctx, [p.t0, p.t1, p.t2, p.t3], rgba(THERMAL.white, 0.9), 1.4);
    strokeSegment(ctx, p.b1.x, p.b1.y, p.t1.x, p.t1.y, rgba(THERMAL.hot, 0.55), 1);
  } finally {
    ctx.restore();
  }
}

/* ------------------------------------------------------------------ */
/* Towers                                                               */
/* ------------------------------------------------------------------ */

interface TowerDrawInfo {
  cx: number;
  cy: number;
  tp: number;
  U: number;
  type: TowerType;
  level: TowerLevel;
  spec: TowerVisualSpec;
  aimX: number;
  aimY: number;
  shot: number;
  pulse: number;
  ramp: number;
  time: number;
  id: number;
  overdrivePulse: number;
}

function drawGunBarrel(
  ctx: CanvasRenderingContext2D,
  a: ScreenPoint,
  b: ScreenPoint,
  widthPx: number,
  main: Paint,
  casing: Paint,
  highlight: Paint | null,
): void {
  const w = Math.max(1.6, widthPx);
  ctx.lineCap = 'butt';
  ctx.beginPath();
  ctx.moveTo(a.x, a.y);
  ctx.lineTo(b.x, b.y);
  ctx.strokeStyle = casing;
  ctx.lineWidth = w + Math.max(2, w * 0.55);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(a.x, a.y);
  ctx.lineTo(b.x, b.y);
  ctx.strokeStyle = main;
  ctx.lineWidth = w;
  ctx.stroke();
  if (highlight) {
    ctx.beginPath();
    ctx.moveTo(a.x, a.y - w * 0.28);
    ctx.lineTo(b.x, b.y - w * 0.28);
    ctx.strokeStyle = highlight;
    ctx.lineWidth = Math.max(0.8, w * 0.22);
    ctx.stroke();
  }
}

function drawMuzzleShot(
  env: StructureEnv,
  muzzle: ScreenPoint,
  ax: number,
  ay: number,
  px: number,
  py: number,
  tp: number,
  shot: number,
  radiusTiles: number,
  glowAlpha: number,
): void {
  if (!(shot > 0.02)) return;
  const ctx = env.ctx;
  const s = clamp01(shot);
  const r = tp * radiusTiles * (0.6 + 0.5 * s);
  const tip = { x: muzzle.x + ax * r * 2.0, y: muzzle.y + ay * r * 2.0 };
  const l = { x: muzzle.x + ax * r * 0.45 - px * r * 0.65, y: muzzle.y + ay * r * 0.45 - py * r * 0.65 };
  const rr = { x: muzzle.x + ax * r * 0.45 + px * r * 0.65, y: muzzle.y + ay * r * 0.45 + py * r * 0.65 };
  fillPolygon(ctx, [muzzle, l, tip, rr], rgba(THERMAL.hot, 0.82 * s));
  glowBlob(env, tip.x, tip.y, tp * 0.2 * (0.7 + 0.6 * s), glowAlpha * s, THERMAL.coolWhite);
}

function drawSandbagEllipse(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  tp: number,
  scale = 1,
): void {
  ctx.beginPath();
  ctx.ellipse(x, y, tp * 0.12 * scale, tp * 0.08 * scale, 0, 0, TAU);
  ctx.fillStyle = mixHex(THERMAL.concrete, THERMAL.concreteLight, 0.45);
  ctx.fill();
  ctx.strokeStyle = rgba(THERMAL.ink, 0.65);
  ctx.lineWidth = 1.2;
  ctx.stroke();
  ctx.beginPath();
  ctx.ellipse(x, y - 1, tp * 0.085 * scale, tp * 0.048 * scale, 0, Math.PI, TAU);
  ctx.strokeStyle = rgba(THERMAL.concreteEdge, 0.55);
  ctx.lineWidth = 1.1;
  ctx.stroke();
}

function drawSandbagCollar(
  ctx: CanvasRenderingContext2D,
  proj: Projection,
  cx: number,
  cy: number,
  radiusTiles: number,
  tp: number,
): void {
  const bags: Array<{ x: number; y: number; sy: number }> = [];
  const baseAng = 2.3; // tile-space direction that points screen-down (toward viewer)
  for (let i = 0; i < 3; i += 1) {
    const a = baseAng + (i - 1) * 0.56;
    const r = radiusTiles + 0.06;
    const p = proj.project(cx + Math.cos(a) * r, cy + Math.sin(a) * r);
    bags.push({ x: p.x, y: p.y, sy: p.y });
  }
  bags.sort((a, b) => a.sy - b.sy);
  for (const b of bags) drawSandbagEllipse(ctx, b.x, b.y, tp, 1);
}

function drawTowerPlinth(ctx: CanvasRenderingContext2D, env: StructureEnv, info: TowerDrawInfo): void {
  const proj = env.proj;
  const { cx, cy, tp, spec } = info;
  fillGroundDisc(ctx, proj, cx, cy, spec.baseRadius + 0.1, rgba(THERMAL.ink, 0.55), 14);
  drawCylinder(
    ctx,
    proj,
    cx,
    cy,
    spec.baseRadius,
    0,
    tp * 0.11,
    mixHex(THERMAL.concrete, THERMAL.concreteLight, 0.42),
    THERMAL.concreteDark,
    rgba(THERMAL.concreteEdge, 0.85),
    14,
  );
  // Anchor bolts around the plate.
  ctx.fillStyle = rgba(THERMAL.steelHi, 0.55);
  for (let i = 0; i < 4; i += 1) {
    const a = Math.PI * 0.25 + i * Math.PI * 0.5;
    const bp = proj.project(cx + Math.cos(a) * spec.baseRadius * 0.76, cy + Math.sin(a) * spec.baseRadius * 0.76, tp * 0.11);
    ctx.beginPath();
    ctx.arc(bp.x, bp.y, Math.max(1, tp * 0.02), 0, TAU);
    ctx.fill();
  }
  // Overdrive pulse ring.
  if (info.overdrivePulse > 0) {
    strokeGroundRing(
      ctx,
      proj,
      cx,
      cy,
      spec.baseRadius + 0.07,
      rgba(THERMAL.coolWhite, 0.22 + 0.45 * info.overdrivePulse),
      2,
      24,
    );
  }
}

function drawPistolTower(ctx: CanvasRenderingContext2D, env: StructureEnv, info: TowerDrawInfo): void {
  const proj = env.proj;
  const { cx, cy, tp, U, spec, level, aimX, aimY, shot, time, id } = info;
  const px = -aimY;
  const py = aimX;
  const g0 = proj.project(cx, cy, 0);
  drawTowerPlinth(ctx, env, info);

  // Mast (watchtower pedestal).
  const plateH = tp * 0.11;
  const platformZ = tp * (0.13 + 0.6 * spec.height);
  const mastH = Math.max(tp * 0.2, platformZ - plateH);
  const mastR = 0.095 + 0.012 * (level - 1);
  drawCylinder(
    ctx,
    proj,
    cx,
    cy,
    mastR,
    plateH,
    mastH,
    THERMAL.steel,
    THERMAL.steelDark,
    rgba(THERMAL.steelMid, 0.9),
    10,
  );
  // Cross braces + sheen on the mast front.
  const mastTop = g0.y - plateH - mastH;
  const rx = tp * mastR * 0.85;
  const brace = rgba(THERMAL.steelLight, 0.6);
  strokeSegment(ctx, g0.x - rx, g0.y - plateH - 1, g0.x + rx * 0.72, mastTop + 1, brace, 1.3);
  strokeSegment(ctx, g0.x + rx, g0.y - plateH - 1, g0.x - rx * 0.72, mastTop + 1, brace, 1.3);
  strokeSegment(ctx, g0.x - rx * 0.3, g0.y - plateH - 2, g0.x - rx * 0.3, mastTop + 2, rgba(THERMAL.steelHi, 0.24), 1.2);

  // Platform disc + railing.
  const platH = tp * 0.065;
  const platR = 0.235;
  drawCylinder(
    ctx,
    proj,
    cx,
    cy,
    platR,
    platformZ,
    platH,
    mixHex(THERMAL.steel, THERMAL.steelMid, 0.6),
    THERMAL.steelDark,
    rgba(THERMAL.steelHi, 0.6),
    12,
  );
  const railZ = platformZ + platH;
  const railY = g0.y - railZ;
  const railHalf = tp * platR * 0.94;
  const railH = tp * 0.085;
  ctx.strokeStyle = rgba(THERMAL.steelLight, 0.62);
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.moveTo(g0.x - railHalf, railY - 2);
  ctx.lineTo(g0.x - railHalf, railY - railH);
  ctx.lineTo(g0.x + railHalf, railY - railH);
  ctx.lineTo(g0.x + railHalf, railY - 2);
  ctx.stroke();
  strokeSegment(ctx, g0.x - railHalf, railY - railH * 0.55, g0.x + railHalf, railY - railH * 0.55, rgba(THERMAL.steelLight, 0.4), 1);

  // Turret pivot.
  const pivotZ = railZ + tp * 0.1;
  const pivot = proj.project(cx, cy, pivotZ);
  const recoil = shot * spec.recoil * U;
  ctx.beginPath();
  ctx.arc(pivot.x, pivot.y + tp * 0.02, tp * 0.075, 0, TAU);
  ctx.fillStyle = THERMAL.steelDark;
  ctx.fill();
  ctx.strokeStyle = rgba(THERMAL.steelMid, 0.9);
  ctx.lineWidth = 1.2;
  ctx.stroke();

  // Searchlight (small lamp Lv1-3, large searchlight Lv4) on the left of the gun.
  const large = spec.searchlight === 'large';
  const lampOff = (large ? 0.2 : 0.15) * tp;
  const lampDist = (large ? 0.12 : 0.03) * tp;
  const lampC = alongPoint(pivot, aimX, aimY, px, py, lampDist, -lampOff);
  strokeSegment(ctx, pivot.x, pivot.y, lampC.x, lampC.y, rgba(THERMAL.steelMid, 0.8), Math.max(1.5, tp * 0.03));
  const lampR = large ? tp * 0.105 : tp * 0.07;

  if (large) {
    // Subtle cold searchlight cone.
    const coneLen = tp * 1.45;
    const spread = 0.3;
    const c1 = { x: lampC.x + (aimX * Math.cos(spread) - aimY * Math.sin(spread)) * coneLen, y: lampC.y + (aimX * Math.sin(spread) + aimY * Math.cos(spread)) * coneLen };
    const c2 = { x: lampC.x + (aimX * Math.cos(-spread) - aimY * Math.sin(-spread)) * coneLen, y: lampC.y + (aimX * Math.sin(-spread) + aimY * Math.cos(-spread)) * coneLen };
    fillPolygon(ctx, [lampC, c1, c2], rgba(THERMAL.coolWhite, 0.055));
    strokeSegment(ctx, lampC.x, lampC.y, c1.x, c1.y, rgba(THERMAL.coolWhite, 0.1), 1);
    strokeSegment(ctx, lampC.x, lampC.y, c2.x, c2.y, rgba(THERMAL.coolWhite, 0.1), 1);
  }
  ctx.beginPath();
  ctx.arc(lampC.x, lampC.y, lampR, 0, TAU);
  ctx.fillStyle = THERMAL.steelDark;
  ctx.fill();
  ctx.strokeStyle = rgba(THERMAL.steelLight, 0.82);
  ctx.lineWidth = 1.4;
  ctx.stroke();
  const lens = { x: lampC.x + aimX * lampR * 0.45, y: lampC.y + aimY * lampR * 0.45 };
  const flick = 0.75 + 0.25 * Math.sin(time * 7.3 + id);
  ctx.beginPath();
  ctx.arc(lens.x, lens.y, lampR * 0.52, 0, TAU);
  ctx.fillStyle = rgba(THERMAL.hot, 0.84 * flick);
  ctx.fill();
  glowBlob(env, lens.x, lens.y, lampR * (large ? 3.0 : 2.1), (large ? 0.26 : 0.16) * flick, THERMAL.coolWhite);

  // Sensor / monitor lamp (Lv2+) on the opposite side.
  if (spec.sensor) {
    const senC = alongPoint(pivot, aimX, aimY, px, py, -0.02 * tp, 0.17 * tp);
    strokeSegment(ctx, pivot.x, pivot.y, senC.x, senC.y, rgba(THERMAL.steelMid, 0.72), Math.max(1.2, tp * 0.022));
    ctx.beginPath();
    ctx.ellipse(senC.x, senC.y, tp * 0.065, tp * 0.048, Math.atan2(aimY, aimX), 0, TAU);
    ctx.fillStyle = THERMAL.steelDark;
    ctx.fill();
    ctx.strokeStyle = rgba(THERMAL.steelLight, 0.75);
    ctx.lineWidth = 1.2;
    ctx.stroke();
    const dot = { x: senC.x + aimX * tp * 0.03, y: senC.y + aimY * tp * 0.03 };
    ctx.beginPath();
    ctx.arc(dot.x, dot.y, Math.max(1.3, tp * 0.024), 0, TAU);
    ctx.fillStyle = rgba(THERMAL.hot, 0.9);
    ctx.fill();
    glowBlob(env, dot.x, dot.y, tp * 0.12, 0.2, THERMAL.coolWhite);
  }

  // Receiver + barrel.
  const barrelLen = spec.barrelLength * U;
  const bw = spec.barrelWidth * U;
  const recHalfL = (large ? 0.15 : 0.1) * tp;
  const recHalfW = bw * 0.95;
  const rc = { x: pivot.x - aimX * recoil, y: pivot.y - aimY * recoil };
  const rA = alongPoint(rc, aimX, aimY, px, py, -recHalfL, -recHalfW);
  const rB = alongPoint(rc, aimX, aimY, px, py, recHalfL, -recHalfW);
  const rC = alongPoint(rc, aimX, aimY, px, py, recHalfL, recHalfW);
  const rD = alongPoint(rc, aimX, aimY, px, py, -recHalfL, recHalfW);
  fillPolygon(ctx, [rA, rB, rC, rD], THERMAL.steelMid);
  strokePolygon(ctx, [rA, rB, rC, rD], rgba(THERMAL.ink, 0.82), 1.2);
  strokeSegment(ctx, rA.x, rA.y - 1.2, rB.x, rB.y - 1.2, rgba(THERMAL.steelHi, 0.45), 1);

  const bStart = alongPoint(rc, aimX, aimY, px, py, 0.04 * tp, 0);
  const bEnd = alongPoint(rc, aimX, aimY, px, py, 0.04 * tp + barrelLen, 0);
  drawGunBarrel(ctx, bStart, bEnd, bw, mixHex(THERMAL.steelMid, THERMAL.steelLight, 0.35), THERMAL.steelDark, rgba(THERMAL.steelHi, 0.55));

  if (large) {
    // Lv4 처형자: stock, muzzle brake, long scope.
    const stockEnd = alongPoint(rc, aimX, aimY, px, py, -0.3 * tp, 0);
    const stockRoot = alongPoint(rc, aimX, aimY, px, py, -0.1 * tp, 0);
    ctx.lineCap = 'round';
    strokeSegment(ctx, stockRoot.x, stockRoot.y, stockEnd.x, stockEnd.y, THERMAL.steelDark, Math.max(3.4, bw * 2.0));
    strokeSegment(ctx, stockRoot.x, stockRoot.y, stockEnd.x, stockEnd.y, THERMAL.steel, Math.max(1.6, bw * 1.05));
    ctx.lineCap = 'butt';
    const brakeC = alongPoint(rc, aimX, aimY, px, py, 0.04 * tp + barrelLen - tp * 0.055, 0);
    strokeSegment(
      ctx,
      brakeC.x - px * bw * 1.25,
      brakeC.y - py * bw * 1.25,
      brakeC.x + px * bw * 1.25,
      brakeC.y + py * bw * 1.25,
      THERMAL.steelDark,
      Math.max(2.4, tp * 0.048),
    );
    const scopeA = alongPoint(rc, aimX, aimY, px, py, -0.06 * tp, 0, tp * 0.09);
    const scopeB = alongPoint(rc, aimX, aimY, px, py, 0.15 * tp, 0, tp * 0.09);
    ctx.lineCap = 'round';
    strokeSegment(ctx, scopeA.x, scopeA.y, scopeB.x, scopeB.y, THERMAL.steelDark, Math.max(2.6, bw * 1.55));
    strokeSegment(ctx, scopeA.x, scopeA.y, scopeB.x, scopeB.y, rgba(THERMAL.steelLight, 0.88), Math.max(1.2, bw * 0.62));
    ctx.lineCap = 'butt';
    // Scope mounts.
    strokeSegment(ctx, scopeA.x, scopeA.y, lerp(scopeA.x, rA.x, 0.5), scopeA.y + tp * 0.08, THERMAL.steelDark, 1.6);
    ctx.beginPath();
    ctx.arc(scopeB.x, scopeB.y, Math.max(1.4, bw * 0.48), 0, TAU);
    ctx.fillStyle = rgba(THERMAL.hotSoft, 0.86);
    ctx.fill();
  }

  // Reinforced shield plate (Lv3+) in front of the gun.
  if (spec.shield) {
    const dist = 0.2 * tp;
    const halfW = (large ? 0.23 : 0.2) * tp;
    const plateH = (large ? 0.23 : 0.21) * tp;
    const base = alongPoint(rc, aimX, aimY, px, py, dist, 0);
    const leftB = { x: base.x - px * halfW, y: base.y - py * halfW + tp * 0.075 };
    const rightB = { x: base.x + px * halfW, y: base.y + py * halfW + tp * 0.075 };
    const q = [leftB, rightB, { x: rightB.x, y: rightB.y - plateH }, { x: leftB.x, y: leftB.y - plateH }];
    fillPolygon(ctx, q, large ? THERMAL.steelMid : mixHex(THERMAL.steel, THERMAL.steelMid, 0.62));
    strokePolygon(ctx, q, rgba(THERMAL.ink, 0.85), 1.4);
    strokeSegment(ctx, q[3].x, q[3].y, q[2].x, q[2].y, rgba(THERMAL.steelHi, 0.82), 1.6);
    // Viewing slit.
    const sl = lerpPoint(leftB, rightB, 0.28);
    const sr = lerpPoint(leftB, rightB, 0.72);
    strokeSegment(ctx, sl.x, sl.y - plateH * 0.58, sr.x, sr.y - plateH * 0.58, rgba(THERMAL.ink, 0.88), Math.max(1.6, tp * 0.036));
    // Rivets.
    ctx.fillStyle = rgba(THERMAL.steelHi, 0.65);
    for (const s of [0.1, 0.9]) {
      for (const v of [0.2, 0.8]) {
        const rp = lerpPoint(leftB, rightB, s);
        rp.y -= plateH * v;
        ctx.beginPath();
        ctx.arc(rp.x, rp.y, Math.max(1, tp * 0.017), 0, TAU);
        ctx.fill();
      }
    }
  }

  // Muzzle flash cue on shot.
  const muzzle = alongPoint(rc, aimX, aimY, px, py, 0.04 * tp + barrelLen, 0);
  drawMuzzleShot(env, muzzle, aimX, aimY, px, py, tp, shot, 0.15, 0.42);
}

function drawMgTower(ctx: CanvasRenderingContext2D, env: StructureEnv, info: TowerDrawInfo): void {
  const proj = env.proj;
  const { cx, cy, tp, U, spec, level, aimX, aimY, shot, ramp, overdrivePulse } = info;
  const px = -aimY;
  const py = aimX;
  const g0 = proj.project(cx, cy, 0);

  // Stabilizer outriggers (Lv3+) sit on the ground under the plinth.
  if (spec.stabilizer) {
    for (const s of [-1, 1]) {
      const foot = {
        x: g0.x + px * s * tp * 0.46 + aimX * tp * 0.05,
        y: g0.y + py * s * tp * 0.46 + aimY * tp * 0.05 + tp * 0.02,
      };
      const root = { x: g0.x + px * s * tp * 0.16, y: g0.y + py * s * tp * 0.16 - tp * 0.09 };
      strokeSegment(ctx, root.x, root.y, foot.x, foot.y, THERMAL.steelDark, Math.max(3.4, tp * 0.085));
      strokeSegment(ctx, root.x, root.y, foot.x, foot.y, THERMAL.steelMid, Math.max(1.6, tp * 0.042));
      ctx.beginPath();
      ctx.ellipse(foot.x, foot.y + 1, tp * 0.075, tp * 0.046, 0, 0, TAU);
      ctx.fillStyle = THERMAL.steelDark;
      ctx.fill();
      ctx.strokeStyle = rgba(THERMAL.steelMid, 0.85);
      ctx.lineWidth = 1.2;
      ctx.stroke();
    }
  }

  drawTowerPlinth(ctx, env, info);
  drawSandbagCollar(ctx, proj, cx, cy, spec.baseRadius, tp);

  // Pintle mount block.
  const mountZ = tp * 0.11;
  const mountH = tp * (0.14 + 0.05 * (level - 1));
  const mb = prismPoints(proj, cx - 0.17, cy - 0.17, cx + 0.17, cy + 0.17, mountH, mountZ);
  fillPrism(ctx, mb, THERMAL.steelDark, THERMAL.steel, THERMAL.steelMid);
  strokePolyline(ctx, [mb.t0, mb.t1, mb.t2], rgba(THERMAL.steelHi, 0.55), 1.3);

  const pivotZ = mountZ + mountH + tp * 0.085;
  const pivot = proj.project(cx, cy, pivotZ);
  const recoil = shot * spec.recoil * U;
  const rc = { x: pivot.x - aimX * recoil, y: pivot.y - aimY * recoil };
  const bw = spec.barrelWidth * U;
  const halfL = (0.15 + 0.02 * (level - 1)) * tp;
  const halfW = (0.075 + 0.02 * (level - 1)) * tp;

  // Receiver.
  const rA = alongPoint(rc, aimX, aimY, px, py, -halfL, -halfW);
  const rB = alongPoint(rc, aimX, aimY, px, py, halfL, -halfW);
  const rC = alongPoint(rc, aimX, aimY, px, py, halfL, halfW);
  const rD = alongPoint(rc, aimX, aimY, px, py, -halfL, halfW);
  fillPolygon(ctx, [rA, rB, rC, rD], THERMAL.steelMid);
  strokePolygon(ctx, [rA, rB, rC, rD], rgba(THERMAL.ink, 0.85), 1.3);
  strokeSegment(ctx, rA.x, rA.y - tp * 0.036, rB.x, rB.y - tp * 0.036, rgba(THERMAL.steelHi, 0.62), 1.4);
  ctx.beginPath();
  ctx.arc(rc.x, rc.y + tp * 0.01, tp * 0.036, 0, TAU);
  ctx.fillStyle = THERMAL.steelDark;
  ctx.fill();

  // Barrels (single Lv1-3, twin Lv4).
  const barrelBase = 0.13 * tp;
  const barrelLen = spec.barrelLength * U;
  const offsets = spec.barrels >= 2 ? [-bw * 0.78, bw * 0.78] : [0];
  const heat = spec.rampGlow ? clamp01(ramp) : 0;
  const barrelColor = heat > 0 ? mixHex(THERMAL.steelMid, THERMAL.hotSoft, 0.55 * heat) : mixHex(THERMAL.steel, THERMAL.steelLight, 0.45);
  for (const off of offsets) {
    const bs = alongPoint(rc, aimX, aimY, px, py, barrelBase, off);
    const be = alongPoint(rc, aimX, aimY, px, py, barrelBase + barrelLen, off);
    if (spec.barrelShroud) {
      const shroudEnd = alongPoint(rc, aimX, aimY, px, py, barrelBase + barrelLen * 0.46, off);
      drawGunBarrel(
        ctx,
        bs,
        shroudEnd,
        bw * 1.72,
        mixHex(THERMAL.steel, THERMAL.steelMid, 0.52),
        THERMAL.steelDark,
        rgba(THERMAL.steelHi, 0.45),
      );
      // Shroud vents.
      for (let k = 1; k <= 3; k += 1) {
        const vp = alongPoint(rc, aimX, aimY, px, py, barrelBase + barrelLen * 0.46 * (k / 4), off);
        strokeSegment(ctx, vp.x, vp.y - bw * 0.36, vp.x + aimX * tp * 0.012, vp.y + aimY * tp * 0.012 - bw * 0.36, rgba(THERMAL.ink, 0.78), Math.max(1, bw * 0.34));
      }
      drawGunBarrel(ctx, shroudEnd, be, bw * 0.92, barrelColor, THERMAL.steelDark, rgba(THERMAL.steelHi, 0.5));
      strokeSegment(
        ctx,
        be.x - px * bw * 0.85,
        be.y - py * bw * 0.85,
        be.x + px * bw * 0.85,
        be.y + py * bw * 0.85,
        THERMAL.steelDark,
        Math.max(2.2, bw * 0.6),
      );
    } else {
      drawGunBarrel(ctx, bs, be, bw, barrelColor, THERMAL.steelDark, rgba(THERMAL.steelHi, 0.5));
      const fs = alongPoint(rc, aimX, aimY, px, py, barrelBase + barrelLen * 0.88, off, bw * 0.9);
      strokeSegment(ctx, fs.x, fs.y, fs.x, fs.y + bw * 0.35, THERMAL.steelDark, Math.max(1.4, tp * 0.025));
    }
    if (heat > 0.02) {
      const hs = alongPoint(rc, aimX, aimY, px, py, barrelBase + barrelLen * 0.35, off);
      const he = alongPoint(rc, aimX, aimY, px, py, barrelBase + barrelLen, off);
      strokeSegment(ctx, hs.x, hs.y, he.x, he.y, rgba(THERMAL.hotSoft, 0.45 * heat), Math.max(1.2, bw * 0.42));
      glowBlob(env, be.x, be.y, tp * (0.1 + 0.07 * heat), 0.1 + 0.24 * heat, THERMAL.coolWhite);
    }
  }

  // Shot flash at each muzzle (small, rapid for MG).
  if (shot > 0.02) {
    const s = clamp01(shot);
    for (const off of offsets) {
      const mz = alongPoint(rc, aimX, aimY, px, py, barrelBase + barrelLen, off);
      const r = tp * 0.055 * (0.5 + 0.6 * s);
      const tip = alongPoint(rc, aimX, aimY, px, py, barrelBase + barrelLen + r * 1.7, off);
      const l = alongPoint(rc, aimX, aimY, px, py, barrelBase + barrelLen + r * 0.3, off - r * 0.55);
      const rr = alongPoint(rc, aimX, aimY, px, py, barrelBase + barrelLen + r * 0.3, off + r * 0.55);
      fillPolygon(ctx, [mz, l, tip, rr], rgba(THERMAL.hot, 0.82 * s));
      glowBlob(env, tip.x, tip.y, tp * 0.17, 0.34 * s, THERMAL.coolWhite);
    }
  }

  // Ammo feed: belt box (Lv1) or drum (Lv2+).
  if (spec.ammoDrum) {
    const dc = alongPoint(rc, aimX, aimY, px, py, -0.02 * tp, 0.19 * tp, tp * 0.02);
    const dr = tp * (0.092 + 0.008 * (level - 2));
    ctx.beginPath();
    ctx.arc(dc.x, dc.y, dr, 0, TAU);
    ctx.fillStyle = THERMAL.steelDark;
    ctx.fill();
    ctx.strokeStyle = rgba(THERMAL.steelMid, 0.95);
    ctx.lineWidth = Math.max(1.8, tp * 0.04);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(dc.x, dc.y, dr * 0.42, 0, TAU);
    ctx.fillStyle = THERMAL.steel;
    ctx.fill();
    ctx.strokeStyle = rgba(THERMAL.steelHi, 0.6);
    ctx.lineWidth = 1.2;
    ctx.stroke();
    // Belt links into the receiver.
    ctx.fillStyle = rgba(THERMAL.steelHi, 0.65);
    for (let k = 0; k < 3; k += 1) {
      const bp = alongPoint(rc, aimX, aimY, px, py, -0.02 * tp + k * tp * 0.034, tp * (0.13 - k * tp * 0.012), tp * 0.02);
      ctx.fillRect(bp.x - 1.5, bp.y - 1.5, 3, 3);
    }
  } else if (spec.ammoBox) {
    const bc = alongPoint(rc, aimX, aimY, px, py, -0.02 * tp, 0.155 * tp, tp * 0.01);
    const a = alongPoint(bc, aimX, aimY, px, py, -0.075 * tp, -0.055 * tp);
    const b = alongPoint(bc, aimX, aimY, px, py, 0.075 * tp, -0.055 * tp);
    const c = alongPoint(bc, aimX, aimY, px, py, 0.075 * tp, 0.055 * tp);
    const d = alongPoint(bc, aimX, aimY, px, py, -0.075 * tp, 0.055 * tp);
    fillPolygon(ctx, [a, b, c, d], mixHex(THERMAL.steel, THERMAL.steelMid, 0.55));
    strokePolygon(ctx, [a, b, c, d], rgba(THERMAL.ink, 0.85), 1.3);
    strokeSegment(ctx, a.x, a.y - 1.5, b.x, b.y - 1.5, rgba(THERMAL.steelHi, 0.55), 1);
  }

  // Twin cooling vents (Lv3+) on the rear receiver top.
  if (spec.coolingVents) {
    for (const s of [-1, 1]) {
      for (let k = 0; k < 2; k += 1) {
        const vp = alongPoint(rc, aimX, aimY, px, py, -halfL * 0.72 + k * tp * 0.04, s * halfW * 0.55, tp * 0.048);
        strokeSegment(ctx, vp.x - px * tp * 0.035, vp.y - py * tp * 0.035, vp.x + px * tp * 0.035, vp.y + py * tp * 0.035, rgba(THERMAL.ink, 0.85), Math.max(1.6, tp * 0.032));
        strokeSegment(
          ctx,
          vp.x - px * tp * 0.035,
          vp.y - py * tp * 0.035 - 1.3,
          vp.x + px * tp * 0.035,
          vp.y + py * tp * 0.035 - 1.3,
          rgba(THERMAL.steelHi, 0.45),
          1,
        );
      }
    }
  }

  // Ramp pips (Lv4): receiver heat indicator fills with `tower.ramp`.
  if (spec.rampGlow) {
    for (let i = 0; i < 3; i += 1) {
      const pip = alongPoint(rc, aimX, aimY, px, py, -halfL * 0.55 + i * halfL * 0.32, -halfW * 0.52, tp * 0.055);
      const on = heat >= (i + 1) / 3 - 0.05;
      ctx.beginPath();
      ctx.arc(pip.x, pip.y, Math.max(1.4, tp * 0.024), 0, TAU);
      ctx.fillStyle = on ? rgba(THERMAL.hot, 0.55 + 0.45 * heat) : rgba(THERMAL.ink, 0.8);
      ctx.fill();
      if (on) glowBlob(env, pip.x, pip.y, tp * 0.09, 0.24 * heat, THERMAL.coolWhite);
    }
  }

  if (overdrivePulse > 0.6) {
    glowBlob(env, pivot.x, pivot.y - tp * 0.05, tp * 0.2, 0.12 * overdrivePulse, THERMAL.coolWhite);
  }
}

function drawGrenadeTube(
  ctx: CanvasRenderingContext2D,
  a: ScreenPoint,
  b: ScreenPoint,
  w: number,
  px: number,
  py: number,
  dim: number,
): void {
  const casing = mixHex(THERMAL.ink, THERMAL.steelDark, 0.5);
  const main = mixHex(THERMAL.steelMid, THERMAL.ink, dim);
  const light = mixHex(THERMAL.steelLight, THERMAL.ink, dim);
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(a.x, a.y);
  ctx.lineTo(b.x, b.y);
  ctx.strokeStyle = casing;
  ctx.lineWidth = w + Math.max(2.4, w * 0.42);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(a.x, a.y);
  ctx.lineTo(b.x, b.y);
  ctx.strokeStyle = main;
  ctx.lineWidth = w;
  ctx.stroke();
  ctx.lineCap = 'butt';
  // Sheen along the top of the tube.
  ctx.beginPath();
  ctx.moveTo(a.x, a.y - w * 0.26);
  ctx.lineTo(b.x, b.y - w * 0.26);
  ctx.strokeStyle = rgba(THERMAL.steelHi, dim > 0 ? 0.2 : 0.5);
  ctx.lineWidth = Math.max(1, w * 0.2);
  ctx.stroke();
  // Muzzle collar + bore.
  const collarW = w * 0.68;
  strokeSegment(ctx, b.x - px * collarW, b.y - py * collarW, b.x + px * collarW, b.y + py * collarW, casing, Math.max(2.4, w * 0.38));
  strokeSegment(ctx, b.x - px * collarW * 0.92, b.y - py * collarW * 0.92, b.x + px * collarW * 0.92, b.y + py * collarW * 0.92, light, Math.max(1.2, w * 0.24));
  ctx.beginPath();
  ctx.arc(b.x, b.y, Math.max(1.6, w * 0.3), 0, TAU);
  ctx.fillStyle = rgba(THERMAL.ink, 0.95);
  ctx.fill();
  ctx.strokeStyle = rgba(THERMAL.steelLight, 0.55 * (1 - dim));
  ctx.lineWidth = 1;
  ctx.stroke();
}

function drawGrenadeTower(ctx: CanvasRenderingContext2D, env: StructureEnv, info: TowerDrawInfo): void {
  const proj = env.proj;
  const { cx, cy, tp, U, spec, level, aimX, aimY: rawAy, shot, time, id } = info;
  // Lobbed tube: tilt the aim slightly upward for a mortar-like silhouette.
  let ax = aimX;
  let ay = rawAy - 0.2;
  const al = Math.hypot(ax, ay) || 1;
  ax /= al;
  ay /= al;
  const px = -ay;
  const py = ax;

  drawTowerPlinth(ctx, env, info);
  drawSandbagCollar(ctx, proj, cx, cy, spec.baseRadius + 0.02, tp);

  // Pedestal drum.
  const pedZ = tp * 0.11;
  const pedH = tp * (0.15 + 0.03 * (level - 1));
  drawCylinder(ctx, proj, cx, cy, 0.185, pedZ, pedH, THERMAL.steel, THERMAL.steelDark, rgba(THERMAL.steelMid, 0.9), 12);

  const pivotZ = pedZ + pedH + tp * 0.11;
  const pivot = proj.project(cx, cy, pivotZ);
  const recoil = shot * spec.recoil * U;
  const rc = { x: pivot.x - ax * recoil, y: pivot.y - ay * recoil + shot * tp * 0.02 };
  const bw = spec.barrelWidth * U;
  const tubeLen = spec.barrelLength * U;

  // Trunnion yoke arms + cradle block.
  const yokeA = alongPoint(pivot, ax, ay, px, py, 0, -bw * 0.98);
  const yokeB = alongPoint(pivot, ax, ay, px, py, 0, bw * 0.98);
  strokeSegment(ctx, yokeA.x, yokeA.y + tp * 0.075, yokeA.x, yokeA.y - tp * 0.02, THERMAL.steel, Math.max(2.4, tp * 0.055));
  strokeSegment(ctx, yokeB.x, yokeB.y + tp * 0.075, yokeB.x, yokeB.y - tp * 0.02, THERMAL.steel, Math.max(2.4, tp * 0.055));

  const cA = alongPoint(rc, ax, ay, px, py, -tp * 0.11, -bw * 0.74);
  const cB = alongPoint(rc, ax, ay, px, py, tp * 0.08, -bw * 0.74);
  const cC = alongPoint(rc, ax, ay, px, py, tp * 0.08, bw * 0.74);
  const cD = alongPoint(rc, ax, ay, px, py, -tp * 0.11, bw * 0.74);
  fillPolygon(ctx, [cA, cB, cC, cD], THERMAL.steelMid);
  strokePolygon(ctx, [cA, cB, cC, cD], rgba(THERMAL.ink, 0.85), 1.3);

  let primaryMuzzle: ScreenPoint;
  if (spec.multiTube) {
    // 연쇄 (Lv4): 2×2 multi-tube cluster — back row lifted + darker first.
    const spacing = bw * 0.64;
    const lift = bw * 1.04;
    const rows: ReadonlyArray<{ lift: number; offs: readonly number[]; dim: number }> = [
      { lift, offs: [-spacing, spacing], dim: 0.3 },
      { lift: 0, offs: [-spacing, spacing], dim: 0 },
    ];
    for (const row of rows) {
      for (const off of row.offs) {
        const ts = alongPoint(rc, ax, ay, px, py, -tp * 0.045, off, row.lift);
        const te = alongPoint(rc, ax, ay, px, py, tubeLen, off, row.lift);
        drawGrenadeTube(ctx, ts, te, bw, px, py, row.dim);
      }
    }
    // Muzzle cue originates from the front row (closest to viewer).
    primaryMuzzle = alongPoint(rc, ax, ay, px, py, tubeLen, 0, 0);
  } else {
    const ts = alongPoint(rc, ax, ay, px, py, -tp * 0.045, 0);
    const te = alongPoint(rc, ax, ay, px, py, tubeLen, 0);
    drawGrenadeTube(ctx, ts, te, bw, px, py, 0);
    primaryMuzzle = te;
  }

  // Sight / optic (Lv2+).
  if (spec.sight) {
    const scOff = bw * 0.95 + tp * 0.065;
    const sc = alongPoint(rc, ax, ay, px, py, -tp * 0.03, 0, scOff);
    const sA = alongPoint(sc, ax, ay, px, py, -tp * 0.055, -tp * 0.032);
    const sB = alongPoint(sc, ax, ay, px, py, tp * 0.05, -tp * 0.032);
    const sC = alongPoint(sc, ax, ay, px, py, tp * 0.05, tp * 0.032);
    const sD = alongPoint(sc, ax, ay, px, py, -tp * 0.055, tp * 0.032);
    fillPolygon(ctx, [sA, sB, sC, sD], THERMAL.steelMid);
    strokePolygon(ctx, [sA, sB, sC, sD], rgba(THERMAL.ink, 0.85), 1.2);
    const lens = alongPoint(sc, ax, ay, px, py, tp * 0.056, 0);
    ctx.beginPath();
    ctx.arc(lens.x, lens.y, Math.max(1.4, tp * 0.024), 0, TAU);
    ctx.fillStyle = rgba(THERMAL.hot, 0.9);
    ctx.fill();
    glowBlob(env, lens.x, lens.y, tp * 0.11, 0.18, THERMAL.coolWhite);
  }

  // Heat vents (Lv3+): louvers on the rear-top of the tube + faint residual glow.
  if (spec.heatVents) {
    for (let i = 0; i < 3; i += 1) {
      const vc = alongPoint(rc, ax, ay, px, py, -tp * 0.01 + i * tp * 0.048, 0, bw * 0.72);
      strokeSegment(ctx, vc.x - px * tp * 0.028, vc.y - py * tp * 0.028, vc.x + px * tp * 0.028, vc.y + py * tp * 0.028, rgba(THERMAL.ink, 0.88), Math.max(1.6, tp * 0.032));
      strokeSegment(ctx, vc.x - px * tp * 0.028, vc.y - py * tp * 0.028 - 1.2, vc.x + px * tp * 0.028, vc.y + py * tp * 0.028 - 1.2, rgba(THERMAL.steelHi, 0.45), 1);
    }
    const rear = alongPoint(rc, ax, ay, px, py, tp * 0.03, 0, bw * 0.5);
    const ember = 0.07 + 0.035 * Math.sin(time * 3.1 + id);
    glowBlob(env, rear.x, rear.y, tp * 0.3, ember, THERMAL.coolWhite);
  }

  // Auto-loader drum (Lv3+) on the right side.
  if (spec.autoloader) {
    const dr = tp * (spec.multiTube ? 0.14 : 0.118);
    const dc = alongPoint(rc, ax, ay, px, py, -tp * 0.02, bw * 0.86 + dr * 0.72, -tp * 0.01);
    ctx.beginPath();
    ctx.arc(dc.x, dc.y, dr, 0, TAU);
    ctx.fillStyle = THERMAL.steelDark;
    ctx.fill();
    ctx.strokeStyle = rgba(THERMAL.steelMid, 0.95);
    ctx.lineWidth = Math.max(2, tp * 0.042);
    ctx.stroke();
    // Chambers.
    for (let i = 0; i < 3; i += 1) {
      const a = (i / 3) * TAU + 0.5;
      const cxh = dc.x + Math.cos(a) * dr * 0.5;
      const cyh = dc.y + Math.sin(a) * dr * 0.5;
      ctx.beginPath();
      ctx.arc(cxh, cyh, Math.max(1.8, dr * 0.3), 0, TAU);
      ctx.fillStyle = rgba(THERMAL.ink, 0.92);
      ctx.fill();
      ctx.strokeStyle = rgba(THERMAL.steelHi, 0.55);
      ctx.lineWidth = 1;
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.arc(dc.x, dc.y, dr * 0.2, 0, TAU);
    ctx.fillStyle = rgba(THERMAL.steelHi, 0.6);
    ctx.fill();
  }

  // Muzzle flash / powder puff on shot (strong for grenade launchers).
  if (shot > 0.02) {
    const s = clamp01(shot);
    const mz = primaryMuzzle;
    const r = tp * (0.075 + 0.075 * (1 - s));
    ctx.beginPath();
    ctx.arc(mz.x + ax * tp * 0.07, mz.y + ay * tp * 0.07, r, 0, TAU);
    ctx.fillStyle = rgba(THERMAL.hotSoft, 0.3 * s);
    ctx.fill();
    ctx.strokeStyle = rgba(THERMAL.coolWhite, 0.42 * s);
    ctx.lineWidth = 1.8;
    ctx.stroke();
    glowBlob(env, mz.x + ax * tp * 0.09, mz.y + ay * tp * 0.09, tp * 0.3, 0.42 * s, THERMAL.coolWhite);
  }
}

function drawTowerSelection(
  ctx: CanvasRenderingContext2D,
  env: StructureEnv,
  cx: number,
  cy: number,
  spec: TowerVisualSpec,
  tp: number,
): void {
  const proj = env.proj;
  const ringR = spec.baseRadius + 0.15;
  strokeGroundRing(ctx, proj, cx, cy, ringR, rgba(THERMAL.coolWhite, 0.32), Math.max(4, tp * 0.1), 28);
  strokeGroundRing(ctx, proj, cx, cy, ringR, rgba(THERMAL.hot, 0.95), 2.2, 28);
  drawCellBrackets(ctx, proj, Math.floor(cx), Math.floor(cy), 0.035, rgba(THERMAL.hot, 0.92), Math.max(2, tp * 0.05), 0.18);
  const g = env.glowCtx;
  if (g) {
    g.save();
    try {
      projectCircle(proj, cx, cy, ringR, 28, ringScratch);
      tracePolygon(g, ringScratch.slice(0, 28));
      g.strokeStyle = rgba(THERMAL.coolWhite, 0.26);
      g.lineWidth = Math.max(4, tp * 0.12);
      g.stroke();
    } finally {
      g.restore();
    }
  }
}

function drawTowerStructure(ctx: CanvasRenderingContext2D, env: StructureEnv, info: TowerDrawInfo): void {
  const { type } = info;
  if (type === 'mg') drawMgTower(ctx, env, info);
  else if (type === 'grenade') drawGrenadeTower(ctx, env, info);
  else drawPistolTower(ctx, env, info);

  // Built / upgraded pulse ring expanding over the ground plate.
  if (info.pulse > 0) {
    const grow = 1 - info.pulse;
    const ringR = info.spec.baseRadius + 0.1 + grow * 0.38;
    strokeGroundRing(ctx, env.proj, info.cx, info.cy, ringR, rgba(THERMAL.hot, 0.8 * info.pulse), 2.2, 26);
    const c = env.proj.project(info.cx, info.cy, env.proj.tilePx * 0.3);
    glowBlob(env, c.x, c.y, info.tp * 0.7, 0.2 * info.pulse, THERMAL.coolWhite);
  }
}

function drawTowerGhost(env: StructureEnv, t: Tower): void {
  const ctx = env.ctx;
  const proj = env.proj;
  const tp = proj.tilePx;
  const U = approxTilePx(proj);
  const type: TowerType = t?.type === 'mg' || t?.type === 'grenade' || t?.type === 'pistol' ? t.type : 'pistol';
  const level = clampInt(t?.level ?? 1, 1, 4) as TowerLevel;
  const spec = towerVisualSpec(type, level);
  const cell = resolveCell(t?.cell, Number.isFinite(t?.x) ? (t as Tower).x : 0, Number.isFinite(t?.y) ? (t as Tower).y : 0);
  const cx = Number.isFinite(t?.x) ? t.x : cell.x + 0.5;
  const cy = Number.isFinite(t?.y) ? t.y : cell.y + 0.5;
  const aim = towerAimScreen(t?.angle ?? 0, proj);
  const px = -aim.y;
  const py = aim.x;

  ctx.save();
  try {
    ctx.lineJoin = 'miter';
    // Ground footprint ring + cell frame.
    projectCircle(proj, cx, cy, spec.baseRadius + 0.1, 20, ghostScratch);
    const ring = ghostScratch.slice(0, 20);
    fillPolygon(ctx, ring, rgba(THERMAL.coolWhite, 0.1));
    strokePolygon(ctx, ring, rgba(THERMAL.hotSoft, 0.65), 1.4);
    drawCellBrackets(ctx, proj, cell.x, cell.y, 0.04, rgba(THERMAL.hotSoft, 0.55), 1.3, 0.16);

    // Pedestal/turret mass silhouette.
    const baseZ = tp * 0.08;
    const bodyH = tp * (type === 'pistol' ? 0.3 + 0.26 * spec.height : type === 'mg' ? 0.34 + 0.14 * spec.height : 0.34 + 0.12 * spec.height);
    const half = 0.19;
    const p = prismPoints(proj, cx - half, cy - half, cx + half, cy + half, bodyH, baseZ);
    const sil = prismSilhouette(p);
    fillPolygon(ctx, [p.b0, p.b1, p.t1, p.t0], rgba(THERMAL.coolWhite, 0.14));
    fillPolygon(ctx, [p.b1, p.b2, p.t2, p.t1], rgba(THERMAL.coolWhite, 0.2));
    fillPolygon(ctx, [p.t0, p.t1, p.t2, p.t3], rgba(THERMAL.hot, 0.24));
    drawHatch(ctx, sil, Math.max(4.5, tp * 0.13), rgba(THERMAL.hot, 0.5), 1);
    strokePolygon(ctx, sil, rgba(THERMAL.hot, 0.85), 1.5);
    strokePolygon(ctx, [p.t0, p.t1, p.t2, p.t3], rgba(THERMAL.white, 0.9), 1.4);

    // Barrel wireframe(s).
    const pivot = proj.project(cx, cy, baseZ + bodyH);
    const len = Math.max(tp * 0.2, spec.barrelLength * U);
    const bw = Math.max(2, spec.barrelWidth * U);
    const count = Math.max(1, spec.barrels);
    const isMulti = spec.multiTube;
    const passCount = isMulti ? 4 : count >= 2 ? 2 : 1;
    for (let i = 0; i < passCount; i += 1) {
      let lat = 0;
      let lift = 0;
      if (isMulti) {
        lat = i % 2 === 0 ? -bw * 0.64 : bw * 0.64;
        lift = i < 2 ? bw * 1.04 : 0;
      } else if (count >= 2) {
        lat = i === 0 ? -bw * 0.78 : bw * 0.78;
      }
      const a = alongPoint(pivot, aim.x, aim.y, px, py, 0, lat, lift);
      const b = alongPoint(pivot, aim.x, aim.y, px, py, len, lat, lift);
      ctx.lineCap = 'round';
      strokeSegment(ctx, a.x, a.y, b.x, b.y, rgba(THERMAL.hot, 0.55), bw + 2.4);
      strokeSegment(ctx, a.x, a.y, b.x, b.y, rgba(THERMAL.white, 0.92), Math.max(1.4, bw * 0.55));
    }
    ctx.lineCap = 'butt';
  } finally {
    ctx.restore();
  }
}

/* ------------------------------------------------------------------ */
/* Survivor base                                                        */
/* ------------------------------------------------------------------ */

interface BasePaintInfo {
  fortify: number;
  armory: number;
  survivors: number;
  defenders: number;
  hpRatio: number;
  damage: number;
  crisis: boolean;
  dmgStage: 0 | 1 | 2 | 3;
  breach: number;
  pulse: number;
  repair: number;
  overdrive: boolean;
  flare: boolean;
  time: number;
}

function drawSandbagRow(
  ctx: CanvasRenderingContext2D,
  proj: Projection,
  xa: number,
  ya: number,
  xb: number,
  yb: number,
  zPx: number,
  tp: number,
  count: number,
): void {
  const n = Math.max(1, count);
  for (let i = 0; i < n; i += 1) {
    const t = n === 1 ? 0.5 : i / (n - 1);
    const p = proj.project(lerp(xa, xb, t), lerp(ya, yb, t), zPx);
    drawSandbagEllipse(ctx, p.x, p.y - tp * 0.045, tp, 1.02);
  }
}

function drawAmmoCrate(
  ctx: CanvasRenderingContext2D,
  proj: Projection,
  tx: number,
  ty: number,
  halfX: number,
  halfY: number,
  zPx: number,
  hPx: number,
  dim: number,
): void {
  const p = prismPoints(proj, tx - halfX, ty - halfY, tx + halfX, ty + halfY, hPx, zPx);
  fillPrism(
    ctx,
    p,
    tone(mixHex(THERMAL.steel, THERMAL.steelMid, 0.3), dim, 0.05),
    tone(mixHex(THERMAL.steel, THERMAL.steelMid, 0.6), dim),
    tone(mixHex(THERMAL.steelMid, THERMAL.steelLight, 0.35), dim),
  );
  strokePolyline(ctx, [p.t0, p.t1, p.t2], rgba(THERMAL.steelHi, 0.55 * (1 - dim)), 1.1);
  const sA = lerpPoint(p.t0, p.t1, 0.5);
  const sB = lerpPoint(p.t1, p.t2, 0.5);
  strokeSegment(ctx, sA.x, sA.y, sB.x, sB.y, rgba(THERMAL.ink, 0.55), 1.2);
  const mid = lerpPoint(p.b1, p.b2, 0.5);
  strokeSegment(ctx, mid.x - 2.2, mid.y - hPx * 0.5, mid.x + 2.2, mid.y - hPx * 0.5, rgba(THERMAL.coolGray, 0.6), 1.2);
}

function drawWeaponRack(
  ctx: CanvasRenderingContext2D,
  proj: Projection,
  tx: number,
  ty: number,
  zPx: number,
  tp: number,
  guns: number,
  dim: number,
): void {
  const base = proj.project(tx, ty, zPx);
  const rackW = tp * 0.26;
  const rackH = tp * 0.25;
  const left = { x: base.x - rackW / 2, y: base.y };
  const right = { x: base.x + rackW / 2, y: base.y + tp * 0.03 };
  strokeSegment(ctx, left.x, left.y, left.x, left.y - rackH, tone(THERMAL.steelDark, dim, 0.08), Math.max(2, tp * 0.04));
  strokeSegment(ctx, right.x, right.y, right.x, right.y - rackH, tone(THERMAL.steelDark, dim, 0.08), Math.max(2, tp * 0.04));
  strokeSegment(ctx, left.x - 2, left.y - rackH, right.x + 2, right.y - rackH, tone(THERMAL.steelMid, dim), Math.max(1.8, tp * 0.036));
  strokeSegment(ctx, left.x, left.y - rackH * 0.42, right.x, right.y - rackH * 0.42, tone(THERMAL.steel, dim), Math.max(1.4, tp * 0.028));
  const n = Math.max(1, guns);
  for (let i = 0; i < n; i += 1) {
    const t = n === 1 ? 0.5 : i / (n - 1);
    const f = 0.2 + t * 0.6;
    const gx = lerp(left.x, right.x, f);
    const gy = lerp(left.y, right.y, f) - rackH * 0.12;
    const lean = (t - 0.5) * tp * 0.06;
    ctx.lineCap = 'butt';
    strokeSegment(ctx, gx, gy, gx + lean, gy - rackH * 0.95, tone(THERMAL.steelDark, dim, 0.02), Math.max(2.6, tp * 0.05));
    strokeSegment(ctx, gx, gy, gx + lean, gy - rackH * 0.95, tone(THERMAL.steelLight, dim), Math.max(1, tp * 0.018));
  }
}

/**
 * Firing apron (FB-11): cold concrete/steel ground plates on the map's designated apron
 * — the protected cells 4-adjacent to the B slab (BREACH_CELLS ring, current map:
 * west strip (11,8)+(11,9) and north strip (12,7)+(13,7)). Each contiguous strip is
 * inset 0.02 from its protected cells, so nothing paints on road (11,7)/(10,*) or the
 * B slab. Includes subtle hazard stripes, mini edge ticks, concrete joints where cells
 * meet, wear scuffs and a thin threshold strip inside the B slab front edge.
 */
function drawFiringApron(
  ctx: CanvasRenderingContext2D,
  proj: Projection,
  tp: number,
  slab: BaseSlab,
  apron: BaseApron,
): void {
  for (const s of apron.strips) {
    const outer = rectPolygonLocal(proj, s.x0, s.y0, s.x1, s.y1);
    fillPolygon(ctx, outer, mixHex(THERMAL.concreteDark, THERMAL.concrete, 0.42));

    const ix0 = s.x0 + 0.045;
    const ix1 = s.x1 - 0.045;
    const iy0 = s.y0 + 0.1;
    const iy1 = s.y1 - 0.045;
    if (ix1 - ix0 > 0.08 && iy1 - iy0 > 0.08) {
      const inner = rectPolygonLocal(proj, ix0, iy0, ix1, iy1);
      fillPolygon(ctx, inner, mixHex(THERMAL.concreteDark, THERMAL.concrete, 0.58));
      strokePolygon(ctx, inner, rgba(THERMAL.concreteEdge, 0.42), 1.1);

      // Expansion joints inside the plate.
      for (const t of [0.33, 0.66]) {
        const x = lerp(ix0, ix1, t);
        const p0 = proj.project(x, iy0 + 0.02);
        const p1 = proj.project(x, iy1 - 0.02);
        strokeSegment(ctx, p0.x, p0.y, p1.x, p1.y, rgba(THERMAL.ink, 0.34), 1);
      }
      const m0 = proj.project(ix0 + 0.02, (iy0 + iy1) / 2);
      const m1 = proj.project(ix1 - 0.02, (iy0 + iy1) / 2);
      strokeSegment(ctx, m0.x, m0.y, m1.x, m1.y, rgba(THERMAL.ink, 0.28), 1);

      // Edge wear scuffs (subtle darker streaks inside the plate).
      for (const sc of [
        [ix0 + 0.08, iy1 - 0.09, Math.min(0.22, (ix1 - ix0) * 0.35)],
        [ix1 - 0.32, iy0 + 0.14, Math.min(0.2, (ix1 - ix0) * 0.3)],
      ] as const) {
        const p0 = proj.project(clamp(sc[0], ix0, ix1), clamp(sc[1], iy0, iy1));
        const p1 = proj.project(clamp(sc[0] + sc[2], ix0, ix1), clamp(sc[1] + 0.03, iy0, iy1));
        strokeSegment(ctx, p0.x, p0.y, p1.x, p1.y, rgba(THERMAL.ink, 0.28), Math.max(2, tp * 0.05));
      }
    }

    // Concrete joints where apron cells meet inside a merged strip (seams read clearly).
    for (const c of s.cells) {
      const bx = c.x + 1;
      if (bx > s.x0 + 0.1 && bx < s.x1 - 0.1) {
        const p0 = proj.project(bx, s.y0 + 0.01);
        const p1 = proj.project(bx, s.y1 - 0.01);
        strokeSegment(ctx, p0.x, p0.y, p1.x, p1.y, rgba(THERMAL.ink, 0.5), 1.3);
        const q0 = proj.project(bx + 0.018, s.y0 + 0.01);
        const q1 = proj.project(bx + 0.018, s.y1 - 0.01);
        strokeSegment(ctx, q0.x, q0.y, q1.x, q1.y, rgba(THERMAL.coolWhite, 0.07), 1);
      }
      const by = c.y + 1;
      if (by > s.y0 + 0.1 && by < s.y1 - 0.1) {
        const p0 = proj.project(s.x0 + 0.01, by);
        const p1 = proj.project(s.x1 - 0.01, by);
        strokeSegment(ctx, p0.x, p0.y, p1.x, p1.y, rgba(THERMAL.ink, 0.5), 1.3);
        const q0 = proj.project(s.x0 + 0.01, by + 0.018);
        const q1 = proj.project(s.x1 - 0.01, by + 0.018);
        strokeSegment(ctx, q0.x, q0.y, q1.x, q1.y, rgba(THERMAL.coolWhite, 0.07), 1);
      }
    }

    // Hazard stripes along the strip's front edge, clamped inside the strip.
    ctx.save();
    try {
      tracePolygon(ctx, outer);
      ctx.clip();
      for (let x = s.x0 - 0.04; x < s.x1; x += 0.17) {
        fillPolygon(
          ctx,
          [
            proj.project(clamp(x, s.x0, s.x1), s.y0 + 0.02),
            proj.project(clamp(x + 0.085, s.x0, s.x1), s.y0 + 0.02),
            proj.project(clamp(x + 0.15, s.x0, s.x1), s.y0 + 0.095),
            proj.project(clamp(x + 0.065, s.x0, s.x1), s.y0 + 0.095),
          ],
          rgba(THERMAL.protectedLine, 0.4),
        );
      }
    } finally {
      ctx.restore();
    }

    // Mini ticks along the front lip.
    const ticks = Math.max(3, Math.round((s.x1 - s.x0) / 0.2));
    for (let k = 0; k <= ticks; k += 1) {
      const x = lerp(s.x0 + 0.08, s.x1 - 0.08, k / ticks);
      const p0 = proj.project(x, s.y0 + 0.025);
      const p1 = proj.project(x, s.y0 + 0.085);
      strokeSegment(ctx, p0.x, p0.y, p1.x, p1.y, rgba(THERMAL.concreteEdge, 0.5), 1);
    }

    // Outer edge + corner brackets.
    strokePolygon(ctx, outer, rgba(THERMAL.concreteEdge, 0.62), 1.5);
    const br = 0.1;
    const corners: ReadonlyArray<[number, number, number, number]> = [
      [s.x0, s.y0, 1, 1],
      [s.x1, s.y0, -1, 1],
      [s.x1, s.y1, -1, -1],
      [s.x0, s.y1, 1, -1],
    ];
    ctx.strokeStyle = rgba(THERMAL.padMark, 0.45);
    ctx.lineWidth = Math.max(1.4, tp * 0.03);
    ctx.beginPath();
    for (const [cx, cy, sx, sy] of corners) {
      const o = proj.project(cx, cy);
      const px = proj.project(cx + sx * br, cy);
      const py = proj.project(cx, cy + sy * br);
      ctx.moveTo(px.x, px.y);
      ctx.lineTo(o.x, o.y);
      ctx.lineTo(py.x, py.y);
    }
    ctx.stroke();
  }

  // Thin concrete threshold strip inside the B slab front edge behind the strips that touch it.
  let tx0 = Infinity;
  let tx1 = -Infinity;
  for (const s of apron.strips) {
    if (s.y1 >= slab.y0 - 0.05) {
      if (s.x0 < tx0) tx0 = s.x0;
      if (s.x1 > tx1) tx1 = s.x1;
    }
  }
  if (Number.isFinite(tx0) && Number.isFinite(tx1) && tx1 > tx0) {
    const x0 = clamp(tx0 - 0.02, slab.x0 + 0.005, slab.x1 - 0.005);
    const x1 = clamp(tx1 + 0.02, slab.x0 + 0.005, slab.x1 - 0.005);
    const th = rectPolygonLocal(proj, x0, slab.y0 + 0.012, x1, slab.y0 + 0.086);
    fillPolygon(ctx, th, mixHex(THERMAL.concrete, THERMAL.concreteLight, 0.45));
    strokePolygon(ctx, th, rgba(THERMAL.ink, 0.45), 1.1);
  }
}

/**
 * Firing-line emplacements from defenderSlotLayouts(): flat slot pads (under the
 * characters), low sandbag cover pairs, bracket posts and firing ticks. All 3-D cover
 * sits inside an apron strip and clear of every anchor foot / contact shadow.
 */
function drawDefenderSlots(
  ctx: CanvasRenderingContext2D,
  env: StructureEnv,
  tp: number,
  apron: BaseApron,
  layouts: readonly DefenderSlotLayout[],
  info: BasePaintInfo,
): void {
  const proj = env.proj;
  const time = info.time;
  const missing = { x0: apron.x0, y0: apron.y0, x1: apron.x1, y1: apron.y1 };

  // Flat slot pads on the apron ground (beneath characters; never cover feet).
  // Corner ticks are clamped into the strip that owns the anchor.
  for (const slot of layouts) {
    const a = slot.anchor;
    const strip = apron.strips.length > 0 ? apronStripAt(apron, a.x, a.y) : missing;
    const minX = strip.x0 + 0.025;
    const maxX = strip.x1 - 0.025;
    const minY = strip.y0 + 0.025;
    const maxY = strip.y1 - 0.025;
    const r = 0.17;
    const arm = 0.07;
    ctx.save();
    try {
      ctx.strokeStyle = rgba(THERMAL.padMark, slot.active ? 0.44 : 0.24);
      ctx.lineWidth = 1.3;
      ctx.lineJoin = 'miter';
      ctx.beginPath();
      for (const [sx, sy] of [
        [-1, -1],
        [1, -1],
        [1, 1],
        [-1, 1],
      ] as const) {
        const cx = clamp(a.x + sx * r, minX, maxX);
        const cy = clamp(a.y + sy * r, minY, maxY);
        const o = proj.project(cx, cy);
        const px = proj.project(clamp(cx - sx * arm, minX, maxX), cy);
        const py = proj.project(cx, clamp(cy - sy * arm, minY, maxY));
        ctx.moveTo(px.x, px.y);
        ctx.lineTo(o.x, o.y);
        ctx.lineTo(py.x, py.y);
      }
      ctx.stroke();
    } finally {
      ctx.restore();
    }
  }

  // Bracket posts (behind the cover on screen where they overlap).
  for (const slot of layouts) {
    if (!slot.active || !slot.post) continue;
    const postBase = proj.project(slot.post.x, slot.post.y);
    const postH = tp * slot.post.heightTiles;
    strokeSegment(ctx, postBase.x, postBase.y, postBase.x, postBase.y - postH, THERMAL.steelDark, Math.max(2.2, tp * 0.045));
    strokeSegment(ctx, postBase.x, postBase.y, postBase.x, postBase.y - postH, rgba(THERMAL.steelMid, 0.9), Math.max(1, tp * 0.02));
    ctx.beginPath();
    ctx.arc(postBase.x, postBase.y - postH - tp * 0.018, Math.max(1.6, tp * 0.028), 0, TAU);
    ctx.fillStyle = rgba(THERMAL.coolGray, 0.85);
    ctx.fill();
    if (info.overdrive) {
      const pulse = 0.5 + 0.5 * Math.sin(time * 9 - slot.index * 0.8);
      ctx.beginPath();
      ctx.arc(postBase.x, postBase.y - postH - tp * 0.018, Math.max(2, tp * 0.038), 0, TAU);
      ctx.fillStyle = rgba(THERMAL.hot, 0.4 + 0.55 * pulse);
      ctx.fill();
      glowBlob(env, postBase.x, postBase.y - postH - tp * 0.018, tp * 0.13, 0.16 + 0.2 * pulse, THERMAL.coolWhite);
    }
    // Firing tick: flat ground-plane chevron just beyond the cover pair, clamped inside its strip.
    if (slot.tick) {
      const strip = apron.strips.length > 0 ? apronStripAt(apron, slot.tick.x, slot.tick.y) : missing;
      const r = Math.max(4, tp * 0.1) / tp; // chevron size in tilePx units
      const oA = screenOffsetToTile(-r, -r * 0.6);
      const oB = screenOffsetToTile(r * 0.35, r * 0.08);
      const oC = screenOffsetToTile(-r, r * 0.82);
      const tickAt = (o: { x: number; y: number }): ScreenPoint =>
        proj.project(
          clamp(slot.tick!.x + o.x, strip.x0 + 0.01, strip.x1 - 0.01),
          clamp(slot.tick!.y + o.y, strip.y0 + 0.01, strip.y1 - 0.01),
        );
      const tA = tickAt(oA);
      const tB = tickAt(oB);
      const tC = tickAt(oC);
      ctx.strokeStyle = rgba(THERMAL.padMark, 0.6);
      ctx.lineWidth = Math.max(1.5, tp * 0.03);
      ctx.lineJoin = 'miter';
      ctx.beginPath();
      ctx.moveTo(tA.x, tA.y);
      ctx.lineTo(tB.x, tB.y);
      ctx.lineTo(tC.x, tC.y);
      ctx.stroke();
    }
  }

  // Low sandbag cover pairs, drawn far → near on screen.
  for (const slot of layouts) {
    if (!slot.active || slot.bags.length === 0) continue;
    const bags = slot.bags.map((b) => proj.project(b.x, b.y)).sort((a, b) => a.y - b.y);
    for (const bp of bags) {
      ctx.beginPath();
      ctx.ellipse(bp.x, bp.y, tp * SLOT_BAG_RX, tp * SLOT_BAG_RY, 0, 0, TAU);
      ctx.fillStyle = mixHex(THERMAL.concrete, THERMAL.concreteLight, 0.5);
      ctx.fill();
      ctx.strokeStyle = rgba(THERMAL.ink, 0.7);
      ctx.lineWidth = 1.2;
      ctx.stroke();
      ctx.beginPath();
      ctx.ellipse(bp.x, bp.y - 1, tp * SLOT_BAG_RX * 0.7, tp * SLOT_BAG_RY * 0.6, 0, Math.PI, TAU);
      ctx.strokeStyle = rgba(THERMAL.concreteEdge, 0.6);
      ctx.lineWidth = 1.1;
      ctx.stroke();
    }
  }
}

function paintBase(ctx: CanvasRenderingContext2D, env: StructureEnv, info: BasePaintInfo): void {
  const proj = env.proj;
  const tp = proj.tilePx;
  const time = info.time;
  // FB-11: everything is derived from the live B slab on the map (never BASE_CENTER ± old offsets).
  const slab = getBaseSlab();
  const apron = getFiringApron();
  const fp = getBaseFootprint(info.fortify);
  const x0 = fp.x0;
  const x1 = fp.x1;
  const y0 = fp.y0;
  const y1 = fp.y1;
  const bodyH = tp * fp.roofHeightTiles;
  const dim = info.dmgStage === 0 ? 0 : info.dmgStage === 1 ? 0.06 : info.dmgStage === 2 ? 0.15 : 0.25;
  const rim = 1 - dim;

  /* ---- 1. Firing apron (protected row in front of the B slab) + slab shadow ---- */
  drawFiringApron(ctx, proj, tp, slab, apron);
  // Contact shadow under the bunker, clamped inside the B slab (never row 7 / x<12).
  fillPolygon(
    ctx,
    rectPolygonLocal(
      proj,
      clamp(x0 - 0.2, slab.x0 + 0.02, slab.x1 - 0.02),
      clamp(y0 - 0.19, slab.y0 + 0.09, slab.y1 - 0.02),
      clamp(x1 + 0.22, slab.x0 + 0.02, slab.x1 - 0.02),
      clamp(y1 + 0.2, slab.y0 + 0.02, slab.y1 - 0.02),
    ),
    rgba(THERMAL.ink, 0.5),
  );

  /* ---- 2. Firing line: slots, sandbag cover, posts, empty ticks ---- */
  drawDefenderSlots(ctx, env, tp, apron, defenderSlotLayouts(info.defenders), info);

  /* ---- 3. Bunker mass ---- */
  const p = prismPoints(proj, x0, y0, x1, y1, bodyH);
  fillPolygon(ctx, [p.b0, p.b1, p.t1, p.t0], tone(mixHex(THERMAL.concreteDark, THERMAL.concrete, 0.35), dim));
  fillPolygon(ctx, [p.b1, p.b2, p.t2, p.t1], tone(mixHex(THERMAL.concreteDark, THERMAL.concrete, 0.62), dim));
  fillPolygon(ctx, [p.t0, p.t1, p.t2, p.t3], tone(mixHex(THERMAL.concrete, THERMAL.concreteLight, 0.55), dim));
  strokePolyline(ctx, [p.b0, p.b1, p.b2], rgba(THERMAL.ink, 0.78), 1.8);

  // Formwork seams.
  const fyA = p.b0;
  const fyB = p.b1;
  const fxA = p.b1;
  const fxB = p.b2;
  for (const u of [0.25, 0.5, 0.75]) {
    const a = facePoint(fyA, fyB, bodyH, u, 0.02);
    const b = facePoint(fyA, fyB, bodyH, u, 0.98);
    strokeSegment(ctx, a.x, a.y, b.x, b.y, rgba(THERMAL.ink, 0.42), 1);
  }
  {
    const a = facePoint(fyA, fyB, bodyH, 0.02, 0.44);
    const b = facePoint(fyA, fyB, bodyH, 0.98, 0.44);
    strokeSegment(ctx, a.x, a.y, b.x, b.y, rgba(THERMAL.ink, 0.35), 1);
  }
  for (const u of [0.33, 0.66]) {
    const a = facePoint(fxA, fxB, bodyH, u, 0.02);
    const b = facePoint(fxA, fxB, bodyH, u, 0.98);
    strokeSegment(ctx, a.x, a.y, b.x, b.y, rgba(THERMAL.ink, 0.42), 1);
  }
  {
    const a = facePoint(fxA, fxB, bodyH, 0.02, 0.52);
    const b = facePoint(fxA, fxB, bodyH, 0.98, 0.52);
    strokeSegment(ctx, a.x, a.y, b.x, b.y, rgba(THERMAL.ink, 0.35), 1);
  }

  // Roof plate seam.
  const roof = prismPoints(proj, x0 + 0.08, y0 + 0.08, x1 - 0.08, y1 - 0.08, 0, bodyH);
  const roofQ = [roof.t0, roof.t1, roof.t2, roof.t3];
  fillPolygon(ctx, roofQ, rgba(THERMAL.concreteLight, 0.24));
  strokePolygon(ctx, roofQ, rgba(THERMAL.concreteEdge, 0.42), 1.1);

  // Entrance step + blast hatch on the -y face.
  const step = rectPolygonLocal(proj, x0 + 0.12, y0 - 0.14, x0 + 0.54, y0);
  fillPolygon(ctx, step, mixHex(THERMAL.concrete, THERMAL.concreteLight, 0.28));
  strokePolygon(ctx, step, rgba(THERMAL.ink, 0.55), 1.1);
  const frame = faceQuad(fyA, fyB, bodyH, 0.12, 0.0, 0.5, 0.78);
  fillPolygon(ctx, frame, tone(mixHex(THERMAL.steelDark, THERMAL.steel, 0.45), dim));
  strokePolygon(ctx, frame, rgba(THERMAL.steelMid, 0.85 * rim), 1.6);
  const door = faceQuad(fyA, fyB, bodyH, 0.16, 0.06, 0.46, 0.7);
  fillPolygon(ctx, door, tone(mixHex(THERMAL.steelDark, THERMAL.ink, 0.22), dim));
  for (const v of [0.2, 0.34, 0.48]) {
    const a = facePoint(fyA, fyB, bodyH, 0.18, v);
    const b = facePoint(fyA, fyB, bodyH, 0.44, v);
    strokeSegment(ctx, a.x, a.y, b.x, b.y, rgba(THERMAL.steelMid, 0.62 * rim), 1.2);
  }
  const wheel = facePoint(fyA, fyB, bodyH, 0.31, 0.38);
  ctx.beginPath();
  ctx.arc(wheel.x, wheel.y, Math.max(3, tp * 0.055), 0, TAU);
  ctx.strokeStyle = rgba(THERMAL.steelHi, 0.78 * rim);
  ctx.lineWidth = 1.5;
  ctx.stroke();
  strokeSegment(ctx, wheel.x - tp * 0.038, wheel.y, wheel.x + tp * 0.038, wheel.y, rgba(THERMAL.steelHi, 0.6 * rim), 1.1);
  strokeSegment(ctx, wheel.x, wheel.y - tp * 0.038, wheel.x, wheel.y + tp * 0.038, rgba(THERMAL.steelHi, 0.6 * rim), 1.1);

  // Vent grille on the -y face (right of the hatch).
  strokePolygon(ctx, faceQuad(fyA, fyB, bodyH, 0.6, 0.26, 0.9, 0.62), rgba(THERMAL.ink, 0.55), 1.2);
  for (let i = 0; i < 4; i += 1) {
    const v = 0.32 + i * 0.076;
    const a = facePoint(fyA, fyB, bodyH, 0.62, v);
    const b = facePoint(fyA, fyB, bodyH, 0.88, v);
    strokeSegment(ctx, a.x, a.y, b.x, b.y, rgba(THERMAL.ink, 0.82), Math.max(1.4, tp * 0.036));
  }

  // Bolted steel blast plates on the +x face.
  const plateFill = tone(mixHex(THERMAL.steel, THERMAL.steelMid, 0.42), dim);
  for (const [u0, u1] of [
    [0.07, 0.46],
    [0.54, 0.93],
  ] as const) {
    const q = faceQuad(fxA, fxB, bodyH, u0, 0.12, u1, 0.74);
    fillPolygon(ctx, q, plateFill);
    strokePolygon(ctx, q, rgba(THERMAL.ink, 0.76), 1.4);
    strokeSegment(ctx, q[3].x, q[3].y, q[2].x, q[2].y, rgba(THERMAL.steelHi, 0.4 * rim), 1.1);
    for (const [ru, rv] of [
      [u0 + 0.04, 0.18],
      [u1 - 0.04, 0.18],
      [u1 - 0.04, 0.68],
      [u0 + 0.04, 0.68],
    ] as const) {
      const rp = facePoint(fxA, fxB, bodyH, ru, rv);
      ctx.beginPath();
      ctx.arc(rp.x, rp.y, Math.max(1, tp * 0.02), 0, TAU);
      ctx.fillStyle = rgba(THERMAL.steelHi, 0.6 * rim);
      ctx.fill();
    }
  }

  // Roof edge highlight.
  strokePolyline(ctx, [p.t0, p.t1, p.t2], rgba(THERMAL.concreteEdge, 0.85), 1.8);
  strokePolyline(ctx, [p.t0, p.t1, p.t2], rgba(THERMAL.coolWhite, 0.2 * rim), 1);

  /* ---- 4. Bunker damage (under roof equipment) ---- */
  drawCracksOnFaces(ctx, p, bodyH, tp, info.dmgStage, info.damage, 977, { hole: info.dmgStage >= 3 });
  drawTopNotch(ctx, p, tp, info.dmgStage, 1.6);
  if (info.dmgStage >= 2) {
    // Scorch on the roof.
    const sc = lerpPoint(lerpPoint(p.t0, p.t1, 0.52), lerpPoint(p.t3, p.t2, 0.52), 0.46);
    ctx.beginPath();
    ctx.ellipse(sc.x, sc.y, tp * 0.3, tp * 0.13, 0.35, 0, TAU);
    ctx.fillStyle = rgba(THERMAL.ink, 0.34);
    ctx.fill();
  }
  if (info.dmgStage >= 3) {
    // Collapsed masonry at the foot of the wall.
    for (const [dx, dy, rx, ry] of [
      [x0 - 0.1, y0 + 0.62, 0.12, 0.075],
      [x0 - 0.02, y0 + 0.84, 0.08, 0.05],
      [x0 + 0.06, y0 + 0.48, 0.07, 0.05],
    ] as const) {
      const dp = proj.project(dx, dy);
      ctx.beginPath();
      ctx.ellipse(dp.x, dp.y, tp * rx, tp * ry, 0.2, 0, TAU);
      ctx.fillStyle = rgba(THERMAL.rubble, 0.62);
      ctx.fill();
      ctx.strokeStyle = rgba(THERMAL.ink, 0.6);
      ctx.lineWidth = 1;
      ctx.stroke();
    }
  }

  /* ---- 5. Fortify: parapets, roof sandbags, heavy bastion ---- */
  const parH = tp * 0.1;
  if (info.fortify >= 2) {
    const par1 = prismPoints(proj, x0, y0, x1, y0 + 0.11, parH, bodyH);
    fillPrism(ctx, par1, tone(THERMAL.steel, dim), tone(THERMAL.steelMid, dim), tone(THERMAL.steelLight, dim));
    const par2 = prismPoints(proj, x1 - 0.11, y0 + 0.11, x1, y1, parH, bodyH);
    fillPrism(ctx, par2, tone(THERMAL.steelDark, dim), tone(THERMAL.steel, dim), tone(THERMAL.steelMid, dim));
    strokePolyline(ctx, [par1.t0, par1.t1, par1.t2], rgba(THERMAL.steelHi, 0.62 * rim), 1.4);
    strokePolyline(ctx, [par2.t0, par2.t1, par2.t2], rgba(THERMAL.steelHi, 0.62 * rim), 1.4);
  }
  if (info.fortify >= 1) {
    // Roof sandbag rows kept strictly inside the footprint (ellipse radii included).
    drawSandbagRow(ctx, proj, x0 + 0.17, y0 + 0.22, x1 - 0.25, y0 + 0.22, bodyH, tp, 5);
    drawSandbagRow(ctx, proj, x1 - 0.24, y0 + 0.34, x1 - 0.24, y1 - 0.28, bodyH, tp, 4);
  }
  if (info.fortify >= 2) {
    // Sloped steel armor slab leaning on the right-front parapet (inside footprint).
    const zBase = bodyH + parH;
    const a0 = proj.project(x1 - 0.1, y0 + 0.36, zBase);
    const a1 = proj.project(x1 - 0.1, y0 + 0.94, zBase);
    const slab = [a0, a1, { x: a1.x + tp * 0.02, y: a1.y - tp * 0.15 }, { x: a0.x + tp * 0.02, y: a0.y - tp * 0.15 }];
    fillPolygon(ctx, slab, tone(mixHex(THERMAL.steel, THERMAL.steelMid, 0.55), dim));
    strokePolygon(ctx, slab, rgba(THERMAL.ink, 0.75), 1.3);
    strokeSegment(ctx, slab[3].x, slab[3].y, slab[2].x, slab[2].y, rgba(THERMAL.steelHi, 0.65 * rim), 1.4);
    ctx.fillStyle = rgba(THERMAL.steelHi, 0.6 * rim);
    for (const t of [0.2, 0.5, 0.8]) {
      const rp = lerpPoint(lerpPoint(a0, a1, t), { x: lerp(a0.x, a1.x, t) + tp * 0.015, y: lerp(a0.y, a1.y, t) - tp * 0.085 }, 0.5);
      ctx.beginPath();
      ctx.arc(rp.x, rp.y, Math.max(1, tp * 0.017), 0, TAU);
      ctx.fill();
    }
  }
  if (info.fortify >= 3) {
    // Corner bastion at the front-right roof corner (within the footprint).
    const bast = prismPoints(proj, x1 - 0.36, y0, x1, y0 + 0.36, tp * 0.36, bodyH);
    fillPrism(
      ctx,
      bast,
      tone(mixHex(THERMAL.concreteDark, THERMAL.concrete, 0.35), dim),
      tone(mixHex(THERMAL.concreteDark, THERMAL.concrete, 0.6), dim),
      tone(mixHex(THERMAL.concrete, THERMAL.concreteLight, 0.5), dim),
    );
    strokePolyline(ctx, [bast.t0, bast.t1, bast.t2], rgba(THERMAL.steelHi, 0.55 * rim), 1.5);
    strokePolyline(ctx, [bast.t3, bast.t0], rgba(THERMAL.steelHi, 0.3 * rim), 1.1);
    // Rear merlons along the back roof edge (within the footprint).
    for (const mx of [0.12, 0.42, 0.72, 1.0]) {
      const mer = prismPoints(proj, x0 + mx, y1 - 0.13, Math.min(x1, x0 + mx + 0.2), y1, tp * 0.2, bodyH);
      fillPrism(
        ctx,
        mer,
        tone(THERMAL.concreteDark, dim),
        tone(THERMAL.concrete, dim),
        tone(mixHex(THERMAL.concrete, THERMAL.concreteLight, 0.55), dim),
      );
      strokePolyline(ctx, [mer.t0, mer.t1, mer.t2], rgba(THERMAL.coolWhite, 0.28 * rim), 1.2);
    }
  }

  /* ---- 6. Roof vent stack + smoke ---- */
  const vent = prismPoints(proj, x1 - 0.42, y0 + 0.24, x1 - 0.16, y0 + 0.5, tp * 0.34, bodyH);
  fillPrism(ctx, vent, tone(THERMAL.steelDark, dim, 0.05), tone(THERMAL.steel, dim), tone(THERMAL.steelMid, dim));
  strokePolyline(ctx, [vent.t0, vent.t1, vent.t2], rgba(THERMAL.steelHi, 0.5 * rim), 1.2);
  const cap = prismPoints(proj, x1 - 0.45, y0 + 0.21, x1 - 0.13, y0 + 0.53, tp * 0.06, bodyH + tp * 0.34);
  fillPrism(ctx, cap, tone(THERMAL.steelDark, dim), tone(THERMAL.steelMid, dim), tone(THERMAL.steelLight, dim));
  const capC = lerpPoint(lerpPoint(cap.t0, cap.t1, 0.5), lerpPoint(cap.t3, cap.t2, 0.5), 0.5);
  for (let i = 0; i < 4; i += 1) {
    const prog = (i + 1) / 4;
    const px = capC.x + Math.sin(time * 0.7 + i * 1.6) * tp * 0.05 * prog;
    const py = capC.y - tp * (0.07 + prog * 0.6);
    const r = tp * (0.06 + prog * 0.11);
    ctx.beginPath();
    ctx.ellipse(px, py, r, r * 0.75, 0, 0, TAU);
    ctx.fillStyle = rgba(THERMAL.coolGray, 0.11 - i * 0.022);
    ctx.fill();
  }

  /* ---- 7. Antenna mast + beacon ---- */
  const ab = proj.project(x0 + 0.26, y1 - 0.26, bodyH);
  const antennaH = tp * (0.82 + 0.08 * info.fortify);
  const top = { x: ab.x, y: ab.y - antennaH };
  strokeSegment(ctx, ab.x, ab.y, top.x, top.y, rgba(THERMAL.steelDark, 0.96), Math.max(2.2, tp * 0.042));
  strokeSegment(ctx, ab.x, ab.y, top.x, top.y, rgba(THERMAL.steelMid, 0.95), Math.max(1, tp * 0.018));
  for (const [t, hw] of [
    [0.7, 0.09],
    [0.85, 0.06],
  ] as const) {
    const cy = lerp(ab.y, top.y, t);
    const cx = lerp(ab.x, top.x, t);
    strokeSegment(ctx, cx - tp * hw, cy, cx + tp * hw, cy, rgba(THERMAL.steelMid, 0.85), 1.3);
  }
  const beatSlow = 0.5 + 0.5 * Math.sin(time * 2.1 + 0.4);
  const flash = info.flare ? 1 : Math.max(beatSlow * beatSlow, info.overdrive ? 0.5 + 0.5 * Math.sin(time * 10) : 0);
  ctx.beginPath();
  ctx.arc(top.x, top.y - tp * 0.02, Math.max(1.9, tp * 0.038), 0, TAU);
  ctx.fillStyle = rgba(THERMAL.hot, 0.3 + 0.7 * flash);
  ctx.fill();
  glowBlob(
    env,
    top.x,
    top.y - tp * 0.02,
    tp * (0.12 + 0.08 * flash + (info.flare ? 0.16 : 0)),
    0.14 + 0.22 * flash + (info.flare ? 0.24 : 0),
    THERMAL.coolWhite,
  );

  /* ---- 8. Armory: ammo crates, weapon racks, mortar ---- */
  if (info.armory >= 1) {
    const crateH = tp * (0.09 + 0.018 * info.armory);
    for (let i = info.armory - 1; i >= 0; i -= 1) {
      const ccx = x0 + 0.54 + i * 0.27;
      const ccy = y1 - 0.46 - (i % 2) * 0.18;
      drawAmmoCrate(ctx, proj, ccx, ccy, 0.1, 0.085, bodyH, crateH, dim);
    }
    drawWeaponRack(ctx, proj, x0 + 0.6, y0 + 0.5, bodyH, tp, 2 + (info.armory >= 3 ? 1 : 0), dim);
    if (info.armory >= 2) {
      drawWeaponRack(ctx, proj, x0 + 0.9, y0 + 0.74, bodyH, tp, 3, dim);
      // Leaning mortar tube waiting for its crew.
      const mb = proj.project(x0 + 0.44, y1 - 0.72, bodyH);
      const mt = { x: mb.x + tp * 0.16, y: mb.y - tp * 0.32 };
      ctx.lineCap = 'round';
      strokeSegment(ctx, mb.x, mb.y, mt.x, mt.y, THERMAL.steelDark, Math.max(3, tp * 0.06));
      strokeSegment(ctx, mb.x, mb.y, mt.x, mt.y, THERMAL.steelMid, Math.max(1.6, tp * 0.034));
      ctx.lineCap = 'butt';
    }
  }

  /* ---- 9. Extra damage smoke (heavy damage) ---- */
  if (info.damage > 0.45) {
    const src = lerpPoint(p.t1, p.t2, 0.35);
    const base = { x: src.x, y: src.y - bodyH * 0.02 };
    for (let i = 0; i < 3; i += 1) {
      const prog = (i + 1) / 3;
      const px = base.x + Math.sin(time * 0.9 + i * 1.9) * tp * 0.06 * prog - tp * 0.04 * prog;
      const py = base.y - tp * (0.05 + prog * 0.48);
      const r = tp * (0.055 + prog * 0.1);
      ctx.beginPath();
      ctx.ellipse(px, py, r, r * 0.72, 0, 0, TAU);
      ctx.fillStyle = rgba(THERMAL.midGray, 0.16 - i * 0.035);
      ctx.fill();
    }
  }

  /* ---- 10. Crisis warning (restrained rust — the only saturation here) ---- */
  if (info.crisis) {
    const beat = 0.5 + 0.5 * Math.sin(time * 5.4);
    // Pulsing warning strip along the roof's front edges.
    const stripY = tp * 0.03;
    const s0 = { x: p.t0.x, y: p.t0.y - stripY };
    const s1 = { x: p.t1.x, y: p.t1.y - stripY };
    const s2 = { x: p.t2.x, y: p.t2.y - stripY };
    ctx.save();
    try {
      ctx.setLineDash([Math.max(4, tp * 0.16), Math.max(3, tp * 0.11)]);
      ctx.lineCap = 'butt';
      strokePolyline(ctx, [s0, s1, s2], rgba(THERMAL.warningDark, 0.9), Math.max(3.4, tp * 0.085));
      strokePolyline(ctx, [s0, s1, s2], rgba(THERMAL.warningBright, 0.5 + 0.45 * beat), Math.max(1.6, tp * 0.038));
    } finally {
      ctx.restore();
    }

    // Hazard slashes beside the entrance hatch.
    for (let i = 0; i < 3; i += 1) {
      const u = 0.535 + i * 0.045;
      const a = facePoint(fyA, fyB, bodyH, u, 0.08);
      const b = facePoint(fyA, fyB, bodyH, u + 0.022, 0.22);
      strokeSegment(ctx, a.x, a.y, b.x, b.y, rgba(THERMAL.warning, 0.8), Math.max(2, tp * 0.045));
    }

    // Two warning beacons on the roof.
    const lampZ = bodyH + (info.fortify >= 2 ? parH : 0);
    const beacons: ReadonlyArray<{ x: number; y: number }> = [
      { x: x0 + 0.18, y: y0 + 0.34 },
      { x: x1 - 0.5, y: y0 + 0.66 },
    ];
    for (let i = 0; i < beacons.length; i += 1) {
      const bp = proj.project(beacons[i].x, beacons[i].y, lampZ);
      const blink = 0.5 + 0.5 * Math.sin(time * 5.4 + i * 1.7);
      const lit = 0.35 + 0.65 * blink * blink;
      ctx.beginPath();
      ctx.arc(bp.x, bp.y - tp * 0.055, Math.max(3, tp * 0.055), 0, TAU);
      ctx.fillStyle = THERMAL.steelDark;
      ctx.fill();
      ctx.strokeStyle = rgba(THERMAL.steelMid, 0.9);
      ctx.lineWidth = 1.3;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(bp.x, bp.y - tp * 0.055, Math.max(2, tp * 0.036), 0, TAU);
      ctx.fillStyle = rgba(THERMAL.warningBright, 0.45 + 0.55 * lit);
      ctx.fill();
      glowBlob(env, bp.x, bp.y - tp * 0.055, tp * 0.2, 0.18 + 0.24 * lit, THERMAL.warning);
    }
  }

  /* ---- 11. Event overlays: breach flash, upgrade pulse, repair sweep ---- */
  if (info.pulse > 0) {
    // Expanding upgrade ring, clamped to the B slab (never paints into row 7 / neighboring cells).
    const grow = 1 - info.pulse;
    const e = 0.22 * grow;
    const ring = rectPolygonLocal(
      proj,
      clamp(x0 - 0.06 - e, slab.x0 + 0.02, slab.x1 - 0.02),
      clamp(y0 - 0.06 - e, slab.y0 + 0.02, slab.y1 - 0.02),
      clamp(x1 + 0.06 + e, slab.x0 + 0.02, slab.x1 - 0.02),
      clamp(y1 + 0.06 + e, slab.y0 + 0.02, slab.y1 - 0.02),
    );
    strokePolygon(ctx, ring, rgba(THERMAL.hot, 0.72 * info.pulse), 2.4);
    fillPolygon(ctx, roofQ, rgba(THERMAL.coolWhite, 0.22 * info.pulse));
    glowBlob(env, p.t1.x, p.t1.y - tp * 0.2, tp * (0.6 + 0.3 * info.pulse), 0.2 * info.pulse, THERMAL.coolWhite);
  }
  if (info.repair > 0) {
    // Repair scan line swept across the bunker body itself (no spill beyond the footprint).
    const leftX = Math.min(p.b0.x, p.t0.x, p.b3.x, p.t3.x);
    const rightX = Math.max(p.b1.x, p.t1.x, p.b2.x, p.t2.x);
    const topY = Math.min(p.t0.y, p.t1.y, p.t2.y, p.t3.y);
    const botY = Math.max(p.b0.y, p.b1.y, p.b2.y);
    const yLine = lerp(topY, botY, 1 - info.repair);
    strokeSegment(ctx, leftX, yLine, rightX, yLine, rgba(THERMAL.coolWhite, 0.08 + 0.1 * info.repair), Math.max(6, tp * 0.16));
    strokeSegment(ctx, leftX, yLine, rightX, yLine, rgba(THERMAL.hotSoft, 0.7 * info.repair), 2);
  }
  if (info.breach > 0) {
    fillPolygon(ctx, prismSilhouette(p), rgba(THERMAL.hot, 0.24 * info.breach));
    const doorC = facePoint(fyA, fyB, bodyH, 0.31, 0.42);
    ctx.beginPath();
    ctx.arc(doorC.x, doorC.y, tp * 0.25 * (1.25 - info.breach * 0.45), 0, TAU);
    ctx.strokeStyle = rgba(THERMAL.hot, 0.55 * info.breach);
    ctx.lineWidth = 2.2;
    ctx.stroke();
    glowBlob(env, doorC.x, doorC.y, tp * (0.5 + 0.32 * (1 - info.breach)), 0.42 * info.breach, THERMAL.coolWhite);
  }
}

/* ------------------------------------------------------------------ */
/* StructureRenderer                                                    */
/* ------------------------------------------------------------------ */

interface FxTimer {
  hit: number;
  shot: number;
  pulse: number;
  dust: number;
  type: TowerType;
  lastTick: number;
}

export class StructureRenderer {
  private readonly barricadeFx = new Map<number, FxTimer>();
  private readonly towerFx = new Map<number, FxTimer>();
  private lastTime = -1;
  private tick = 0;
  private baseBreach = 0;
  private basePulse = 0;
  private baseRepair = 0;
  private flareTimer = 0;
  private overdrive = 0;

  reset(): void {
    this.barricadeFx.clear();
    this.towerFx.clear();
    this.lastTime = -1;
    this.tick = 0;
    this.baseBreach = 0;
    this.basePulse = 0;
    this.baseRepair = 0;
    this.flareTimer = 0;
    this.overdrive = 0;
  }

  /** Listen to barricade/tower/base/ability events; unknown events are ignored. */
  handleEvents(events: readonly GameEvent[]): void {
    if (!events || typeof (events as Iterable<GameEvent>)[Symbol.iterator] !== 'function') return;
    for (const ev of events) {
      if (!ev || typeof ev !== 'object') continue;
      switch (ev.type) {
        case 'barricadeHit': {
          const tm = this.ensureTimer(this.barricadeFx, ev.id, 'pistol');
          if (tm) {
            tm.hit = 1;
            tm.dust = 1;
          }
          break;
        }
        case 'barricadeBuilt':
        case 'barricadeUpgraded': {
          const tm = this.ensureTimer(this.barricadeFx, ev.id, 'pistol');
          if (tm) tm.pulse = 1;
          break;
        }
        case 'barricadeBroken':
        case 'barricadeSold':
          this.barricadeFx.delete(ev.id);
          break;
        case 'towerBuilt':
        case 'towerUpgraded': {
          const tm = this.ensureTimer(this.towerFx, ev.id, ev.towerType === 'mg' || ev.towerType === 'grenade' ? ev.towerType : 'pistol');
          if (tm) tm.pulse = 1;
          break;
        }
        case 'towerSold':
          this.towerFx.delete(ev.id);
          break;
        case 'shot': {
          const tt: TowerType = ev.towerType === 'mg' || ev.towerType === 'grenade' ? ev.towerType : 'pistol';
          const tm = this.ensureTimer(this.towerFx, ev.towerId, tt);
          if (tm) {
            tm.type = tt;
            tm.shot = 1;
          }
          break;
        }
        case 'baseUpgraded':
          this.basePulse = 1;
          break;
        case 'repairAll':
          this.baseRepair = 1;
          break;
        case 'enemyBreached':
          this.baseBreach = 1;
          break;
        case 'abilityFlare':
          this.flareTimer = 0.45;
          break;
        case 'abilityOverdrive': {
          const dur = Number.isFinite(ev.duration) ? ev.duration : 6;
          this.overdrive = clamp(dur, 0, 30);
          break;
        }
        default:
          break;
      }
    }
  }

  /**
   * Depth-sort key (screen Y) so the base sits behind defenders and approaching enemies.
   * Derived from the map's B slab centre (FB-11), not BASE_CENTER.
   */
  getBaseSortY(proj: Projection): number {
    if (!proj || typeof proj.project !== 'function') return 0;
    const slab = getBaseSlab();
    const p = proj.project(slab.cx, slab.cy, 0);
    return p.y - 1.4 * proj.tilePx;
  }

  drawBarricade(
    env: StructureEnv,
    b: Barricade,
    state: Readonly<GameState>,
    opts?: StructureDrawOpts,
  ): void {
    if (!env || !env.ctx || !env.proj || !b) return;
    void state;
    if (opts?.ghost) {
      drawBarricadeGhost(env, b);
      return;
    }
    this.advanceClock(env);
    const ctx = env.ctx;
    const proj = env.proj;
    const tp = proj.tilePx;
    const cell = resolveCell(b.cell, Number.isFinite(b.x) ? b.x : 0, Number.isFinite(b.y) ? b.y : 0);
    const cx = cell.x + 0.5;
    const cy = cell.y + 0.5;
    const screenC = proj.project(cx, cy, 0);
    if (screenC.x < -tp * 2.5 || screenC.x > proj.viewW + tp * 2.5 || screenC.y < -tp * 3.5 || screenC.y > proj.viewH + tp * 3) return;

    const tier = clampInt(b.tier ?? 1, 1, 4) as BarricadeTier;
    const id = Number.isFinite(b.id) ? b.id : -1;
    const anim = this.barricadeFx.get(id);
    const hit = anim ? anim.hit : 0;
    const pulse = anim ? anim.pulse : 0;
    const dust = anim ? anim.dust : 0;
    const ratio = barricadeDamageRatio(b.hp, b.maxHp);
    const stage = barricadeDamageStage(ratio);
    const time = Number.isFinite(env.time) ? env.time : 0;
    const seed = (id * 37 + 11) | 0;

    ctx.save();
    try {
      ctx.lineCap = 'butt';
      ctx.lineJoin = 'miter';

      // Hit shake.
      if (hit > 0) {
        const amp = tp * 0.055 * hit;
        ctx.translate(Math.sin(time * 78 + seed) * amp, Math.cos(time * 61 + seed * 1.31) * amp * 0.6);
      }
      // Damage tilt around the footprint base.
      if (stage > 0) {
        const dir = hash01(seed, 5, 3) < 0.5 ? -1 : 1;
        const tilt = (stage === 1 ? 0.012 : stage === 2 ? 0.026 : 0.045) * dir;
        // Pivot around the footprint base so the wall leans rather than slides.
        const anchor = proj.project(cx, cy, 0);
        ctx.translate(anchor.x, anchor.y);
        ctx.rotate(tilt);
        ctx.translate(-anchor.x, -anchor.y);
      }

      drawBarricadeBody(ctx, env, {
        cx,
        cy,
        tp,
        tier,
        stage,
        ratio,
        time,
        id,
        hit,
        pulse,
        dust,
        seed,
      });
    } finally {
      ctx.restore();
    }

    if (opts?.selected) drawSelectionBracket(ctx, env, cell.x, cell.y, tp);
  }

  drawTower(
    env: StructureEnv,
    t: Tower,
    state: Readonly<GameState>,
    opts?: StructureDrawOpts,
  ): void {
    if (!env || !env.ctx || !env.proj || !t) return;
    void state;
    if (opts?.ghost) {
      drawTowerGhost(env, t);
      return;
    }
    this.advanceClock(env);
    const ctx = env.ctx;
    const proj = env.proj;
    const tp = proj.tilePx;
    const cell = resolveCell(t.cell, Number.isFinite(t.x) ? t.x : 0, Number.isFinite(t.y) ? t.y : 0);
    const cx = Number.isFinite(t.x) ? t.x : cell.x + 0.5;
    const cy = Number.isFinite(t.y) ? t.y : cell.y + 0.5;
    const screenC = proj.project(cx, cy, 0);
    if (screenC.x < -tp * 3.5 || screenC.x > proj.viewW + tp * 3.5 || screenC.y < -tp * 4.5 || screenC.y > proj.viewH + tp * 3.5) return;

    const type: TowerType = t.type === 'mg' || t.type === 'grenade' || t.type === 'pistol' ? t.type : 'pistol';
    const level = clampInt(t.level ?? 1, 1, 4) as TowerLevel;
    const spec = towerVisualSpec(type, level);
    const id = Number.isFinite(t.id) ? t.id : -1;
    const anim = this.towerFx.get(id);
    const shot = anim ? anim.shot : 0;
    const pulse = anim ? anim.pulse : 0;
    const aim = towerAimScreen(t.angle, proj);
    const ramp = spec.rampGlow ? clamp01(Number.isFinite(t.ramp) ? t.ramp : 0) : 0;
    const time = Number.isFinite(env.time) ? env.time : 0;
    const overdriveActive = this.overdrive > 0;
    const overdrivePulse = overdriveActive ? 0.5 + 0.5 * Math.sin(time * 10 + cx * 2.1) : 0;

    ctx.save();
    try {
      ctx.lineCap = 'butt';
      ctx.lineJoin = 'miter';
      drawTowerStructure(ctx, env, {
        cx,
        cy,
        tp,
        U: approxTilePx(proj),
        type,
        level,
        spec,
        aimX: aim.x,
        aimY: aim.y,
        shot,
        pulse,
        ramp,
        time,
        id,
        overdrivePulse,
      });
    } finally {
      ctx.restore();
    }

    if (opts?.selected) drawTowerSelection(ctx, env, cx, cy, spec, tp);
  }

  drawBase(env: StructureEnv, state: Readonly<GameState>): void {
    if (!env || !env.ctx || !env.proj) return;
    this.advanceClock(env);
    const ctx = env.ctx;
    const proj = env.proj;
    const tp = proj.tilePx;
    const slab = getBaseSlab();
    const anchor = proj.project(slab.cx, slab.cy, 0);
    if (anchor.x < -tp * 5 || anchor.x > proj.viewW + tp * 5 || anchor.y < -tp * 6 || anchor.y > proj.viewH + tp * 5) return;

    const base = state?.base;
    const levels = base?.levels;
    const fortify = clampInt(levels?.fortify ?? 0, 0, 3);
    const armory = clampInt(levels?.armory ?? 0, 0, 3);
    const survivors = clampInt(levels?.survivors ?? 0, 0, 3);
    const maxHp = Number.isFinite(base?.maxHp) && (base as { maxHp: number }).maxHp > 0 ? (base as { maxHp: number }).maxHp : 100;
    const hpRaw = Number.isFinite(base?.hp) ? Math.max(0, base?.hp ?? maxHp) : maxHp;
    const hpRatio = clamp01(hpRaw / maxHp);
    const damage = clamp01(1 - hpRatio);
    const time = Number.isFinite(env.time) ? env.time : 0;
    const defenders = defenderCountFor({ fortify, armory, survivors });

    ctx.save();
    try {
      ctx.lineCap = 'butt';
      ctx.lineJoin = 'miter';
      const breach = clamp01(this.baseBreach);
      if (breach > 0) {
        const amp = tp * 0.1 * breach;
        ctx.translate(Math.sin(time * 73) * amp, Math.cos(time * 59) * amp * 0.65);
      }
      paintBase(ctx, env, {
        fortify,
        armory,
        survivors,
        defenders,
        hpRatio,
        damage,
        crisis: hpRatio <= 0.35,
        dmgStage: barricadeDamageStage(damage),
        breach,
        pulse: clamp01(this.basePulse),
        repair: clamp01(this.baseRepair),
        overdrive: this.overdrive > 0,
        flare: this.flareTimer > 0,
        time,
      });
    } finally {
      ctx.restore();
    }
  }

  dispose(): void {
    this.reset();
  }

  /* ---- internal timers ---- */

  private ensureTimer(map: Map<number, FxTimer>, id: number, type: TowerType): FxTimer | null {
    if (!Number.isFinite(id)) return null;
    let tm = map.get(id);
    if (tm) {
      tm.lastTick = this.tick;
      return tm;
    }
    if (map.size >= MAX_TIMERS) {
      let oldestKey: number | null = null;
      let oldestTick = Infinity;
      map.forEach((v, k) => {
        if (v.lastTick < oldestTick) {
          oldestTick = v.lastTick;
          oldestKey = k;
        }
      });
      if (oldestKey !== null) map.delete(oldestKey);
    }
    tm = { hit: 0, shot: 0, pulse: 0, dust: 0, type, lastTick: this.tick };
    map.set(id, tm);
    return tm;
  }

  private advanceClock(env: StructureEnv): void {
    const t = env && Number.isFinite(env.time) ? env.time : 0;
    if (this.lastTime < 0 || t < this.lastTime) {
      this.lastTime = t;
      return;
    }
    const dt = t - this.lastTime;
    if (dt <= 0) return;
    this.lastTime = t;
    const step = Math.min(0.1, dt);
    this.tick += 1;

    this.decayMap(this.barricadeFx, step);
    this.decayMap(this.towerFx, step);

    this.baseBreach = Math.max(0, this.baseBreach - step / 0.55);
    this.basePulse = Math.max(0, this.basePulse - step * PULSE_DECAY);
    this.baseRepair = Math.max(0, this.baseRepair - step / 0.85);
    this.flareTimer = Math.max(0, this.flareTimer - step);
    this.overdrive = Math.max(0, this.overdrive - step);
  }

  private decayMap(map: Map<number, FxTimer>, dt: number): void {
    if (map.size === 0) return;
    const dead = DEAD_TIMER_IDS;
    dead.length = 0;
    map.forEach((tm, id) => {
      tm.hit = Math.max(0, tm.hit - dt * HIT_DECAY);
      tm.pulse = Math.max(0, tm.pulse - dt * PULSE_DECAY);
      tm.dust = Math.max(0, tm.dust - dt * DUST_DECAY);
      tm.shot = Math.max(0, tm.shot - dt * (SHOT_DECAY[tm.type] ?? SHOT_DECAY.pistol));
      if (tm.hit <= 0 && tm.shot <= 0 && tm.pulse <= 0 && tm.dust <= 0) dead.push(id);
    });
    for (let i = 0; i < dead.length; i += 1) map.delete(dead[i]);
    dead.length = 0;
  }
}

/** Reused scratch for expired timer ids (single-threaded render loop). */
const DEAD_TIMER_IDS: number[] = [];
