/**
 * Reverse Dijkstra flow field toward the base (BREACH_CELLS) and the standard
 * (walker) route preview used by the prep-phase UI.
 *
 * Walkable cells are road + protected tiles; pads, base and blocked tiles are
 * never entered. Moving one cell costs 1. A barricaded cell adds its expected
 * break time (in tile-equivalent cost) for the enemy profile being routed:
 *
 *   breakCost = (hp / max(epsilon, attackDamage)) * attackInterval * speed * breakFactor
 *
 * Because the grid is tiny (14x10 = 140 cells), a simple O(n^2) select-min
 * Dijkstra is fast enough even when the renderer asks for a preview each frame.
 */
import { ENEMIES, GRID_H, GRID_W, getBarricadeMaxHp } from './config';
import { BREACH_CELLS, MAP_ENTRANCES, getTileKind, isBarricadeBuildableCell, isInsideGrid } from './map';
import type { Barricade, CellCoord, EnemyType, PathPreview, Vec2 } from './types';

export interface FlowProfile {
  breakFactor: number;
  speed: number;
  attackDamage: number;
  attackInterval: number;
}

export interface FlowField {
  /** Cost-to-breach per cell index (`flowCellIndex`). Infinity when unreachable. */
  dist: Float64Array;
  /** Next cell index toward the breach, or -1 at breach targets / unreachable cells. */
  next: Int32Array;
  breakFactor: number;
}

const CELL_COUNT = GRID_W * GRID_H;
const BREAK_COST_EPSILON = 1e-6;

/** Cell index used by FlowField arrays: `y * GRID_W + x`. */
export function flowCellIndex(x: number, y: number): number {
  return y * GRID_W + x;
}

/** Standard (walker) routing profile. */
export const STANDARD_FLOW_PROFILE: FlowProfile = {
  breakFactor: ENEMIES.walker.barricadeBreakFactor,
  speed: ENEMIES.walker.speed,
  attackDamage: ENEMIES.walker.attackDamage,
  attackInterval: ENEMIES.walker.attackInterval,
};

/** Routing profile for one infected type, derived from ENEMIES[type]. */
export function getEnemyFlowProfile(type: EnemyType): FlowProfile {
  const def = ENEMIES[type] ?? ENEMIES.walker;
  return {
    breakFactor: def.barricadeBreakFactor,
    speed: def.speed,
    attackDamage: def.attackDamage,
    attackInterval: def.attackInterval,
  };
}

/** Expected time to destroy a barricade, expressed in tiles of movement cost. */
function getBarricadeBreakCost(hp: number, profile: FlowProfile): number {
  return (
    (hp / Math.max(BREAK_COST_EPSILON, profile.attackDamage)) *
    profile.attackInterval *
    profile.speed *
    profile.breakFactor
  );
}

/* ------------------------------------------------------------------ */
/* Static grid tables (TILE_MAP never changes at runtime)              */
/* ------------------------------------------------------------------ */

const DIRS: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

const WALKABLE = new Uint8Array(CELL_COUNT);
const BUILDABLE = new Uint8Array(CELL_COUNT);
const NEIGHBORS: number[][] = Array.from({ length: CELL_COUNT }, () => []);

for (let y = 0; y < GRID_H; y += 1) {
  for (let x = 0; x < GRID_W; x += 1) {
    const i = flowCellIndex(x, y);
    const kind = getTileKind(x, y);
    WALKABLE[i] = kind === 'road' || kind === 'protected' ? 1 : 0;
    BUILDABLE[i] = isBarricadeBuildableCell(x, y) ? 1 : 0;
  }
}
for (let y = 0; y < GRID_H; y += 1) {
  for (let x = 0; x < GRID_W; x += 1) {
    const i = flowCellIndex(x, y);
    if (WALKABLE[i] === 0) continue;
    for (const [dx, dy] of DIRS) {
      const nx = x + dx;
      const ny = y + dy;
      if (!isInsideGrid(nx, ny)) continue;
      const ni = flowCellIndex(nx, ny);
      if (WALKABLE[ni] !== 0) NEIGHBORS[i].push(ni);
    }
  }
}

const BREACH_INDICES: readonly number[] = BREACH_CELLS.map((c) => flowCellIndex(c.x, c.y));

/* ------------------------------------------------------------------ */
/* Flow field                                                          */
/* ------------------------------------------------------------------ */

export function computeFlowField(
  barricades: readonly Barricade[],
  fortifyLevel: number,
  profile: FlowProfile,
  extraBarricade?: { cell: CellCoord; hp: number } | null,
): FlowField {
  // Existing barricades carry their current hp; fortifyLevel is only needed by
  // callers (buildPathPreview) when deriving hp for a virtual extra barricade.
  void fortifyLevel;

  const dist = new Float64Array(CELL_COUNT);
  dist.fill(Infinity);
  const next = new Int32Array(CELL_COUNT);
  next.fill(-1);
  const done = new Uint8Array(CELL_COUNT);

  // Extra cost of entering each barricaded cell (only road cells can hold one;
  // one barricade per cell, first valid placement wins for duplicate cells).
  const breakCostByCell = new Map<number, number>();
  for (const barricade of barricades) {
    const cell = barricade.cell;
    if (!cell || !isInsideGrid(cell.x, cell.y)) continue;
    const i = flowCellIndex(cell.x, cell.y);
    if (BUILDABLE[i] === 0) continue;
    if (!breakCostByCell.has(i)) {
      breakCostByCell.set(i, getBarricadeBreakCost(Math.max(0, barricade.hp), profile));
    }
  }
  if (extraBarricade && extraBarricade.cell) {
    const cell = extraBarricade.cell;
    if (isInsideGrid(cell.x, cell.y)) {
      const i = flowCellIndex(cell.x, cell.y);
      // Ignore the virtual barricade when the cell is not buildable or already occupied.
      if (BUILDABLE[i] !== 0 && !breakCostByCell.has(i)) {
        breakCostByCell.set(i, getBarricadeBreakCost(Math.max(0, extraBarricade.hp), profile));
      }
    }
  }

  // Targets: every breach cell has cost 0 and no successor.
  for (const target of BREACH_INDICES) {
    dist[target] = 0;
  }

  for (let iteration = 0; iteration < CELL_COUNT; iteration += 1) {
    // Select-min over the unfinalized cells.
    let u = -1;
    let best = Infinity;
    for (let i = 0; i < CELL_COUNT; i += 1) {
      if (done[i] === 0 && dist[i] < best) {
        best = dist[i];
        u = i;
      }
    }
    if (u < 0) break;
    done[u] = 1;

    const neighbors = NEIGHBORS[u];
    for (let n = 0; n < neighbors.length; n += 1) {
      const v = neighbors[n];
      if (done[v] !== 0) continue;
      // next[v] = u; the barricade (if any) sits on v, the cell being relaxed.
      const breakCost = breakCostByCell.get(v);
      const candidate = best + 1 + (breakCost !== undefined ? breakCost : 0);
      if (candidate < dist[v]) {
        dist[v] = candidate;
        next[v] = u;
      }
    }
  }

  return { dist, next, breakFactor: profile.breakFactor };
}

/** Returns the next cell from (x, y) toward the nearest breach, or null (breach/unreachable/outside). */
export function nextCell(flow: FlowField, x: number, y: number): CellCoord | null {
  if (!Number.isInteger(x) || !Number.isInteger(y) || !isInsideGrid(x, y)) return null;
  const n = flow.next[flowCellIndex(x, y)];
  if (n === undefined || n < 0) return null;
  return { x: n % GRID_W, y: Math.floor(n / GRID_W) };
}

/* ------------------------------------------------------------------ */
/* Standard (walker) path preview                                      */
/* ------------------------------------------------------------------ */

export function buildPathPreview(
  barricades: readonly Barricade[],
  fortifyLevel: number,
  extraBarricadeCell?: CellCoord | null,
): PathPreview {
  // A virtual preview barricade is a fresh tier-1 barricade scaled by fortify.
  let extra: { cell: CellCoord; hp: number } | null = null;
  if (extraBarricadeCell) {
    const { x, y } = extraBarricadeCell;
    if (
      Number.isInteger(x) &&
      Number.isInteger(y) &&
      isInsideGrid(x, y) &&
      isBarricadeBuildableCell(x, y) &&
      !barricades.some((b) => b.cell && b.cell.x === x && b.cell.y === y)
    ) {
      extra = { cell: { x, y }, hp: getBarricadeMaxHp(1, fortifyLevel) };
    }
  }

  const flow = computeFlowField(barricades, fortifyLevel, STANDARD_FLOW_PROFILE, extra);

  // Road cells holding a barricade (real or virtual) that the walker flow may smash through.
  const barricadeCells = new Set<number>();
  for (const barricade of barricades) {
    const cell = barricade.cell;
    if (!cell || !isInsideGrid(cell.x, cell.y)) continue;
    const i = flowCellIndex(cell.x, cell.y);
    if (BUILDABLE[i] !== 0) barricadeCells.add(i);
  }
  if (extra) {
    barricadeCells.add(flowCellIndex(extra.cell.x, extra.cell.y));
  }

  const routes: Vec2[][] = [];
  const breachCells: CellCoord[] = [];
  const recordedBreach = new Set<number>();

  for (const entrance of MAP_ENTRANCES) {
    const entry = entrance.entry;
    if (!isInsideGrid(entry.x, entry.y)) continue;
    const start = flowCellIndex(entry.x, entry.y);
    if (!Number.isFinite(flow.dist[start])) continue; // unreachable entrance -> omit its route

    const route: Vec2[] = [];
    let current = start;
    let guard = 0;
    while (current >= 0 && guard <= CELL_COUNT) {
      guard += 1;
      const cx = current % GRID_W;
      const cy = Math.floor(current / GRID_W);
      route.push({ x: cx + 0.5, y: cy + 0.5 });
      if (barricadeCells.has(current) && !recordedBreach.has(current)) {
        recordedBreach.add(current);
        breachCells.push({ x: cx, y: cy });
      }
      current = flow.next[current];
    }
    if (route.length > 0) routes.push(route);
  }

  return {
    routes,
    breachCells,
    routeLength: routes.length > 0 ? routes[0].length : 0,
  };
}
