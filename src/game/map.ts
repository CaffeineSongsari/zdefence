/**
 * Battlefield layout — owned by the Combat Systems team.
 *
 * Indexed by [y][x]: y = 0 (top) .. GRID_H-1 (bottom), x = 0 (left) .. GRID_W-1 (right).
 * Characters: '.' road, 'p' protected, 'T' tower pad, 'B' base, '#' blocked.
 *
 * Layout summary (14 x 10):
 *   #####p########   top entrance (5,0) -> (5,1), both protected
 *   pp...p.......#   left-upper entrance (0,1) -> (1,1); north lane runs east
 *   #.T##T#.#T.T.#   north-east loop (col 10 / col 12 branches) around pads (9,2)/(11,2)
 *   #.....#....#.#   middle cross-street
 *   pp.##T##T#...#   left-lower entrance (0,4) -> (1,4); center cross-street
 *   ##.#.......#.#
 *   #..#...T##....   southern lane, fed from the left, joins the base from the west
 *   #..#.T.##T..pp   apron: (12,7)/(13,7) protected; (11,7) is the last barricade spot
 *   #..........pBB   base 2x2 at (12..13, 8..9), breach cells (11,8)/(11,9)
 *   ####T#####.pBB
 *
 * Three entrances sit outside the top-left / top edge. Their first two cells
 * (from the edge inward) are always protected so barricades can never be built
 * on top of a spawn lane. The four protected cells touching the base are the
 * flow-field targets (BREACH_CELLS).
 */
import { GRID_H, GRID_W } from './config';
import type { CellCoord, TileKind, Vec2 } from './types';

export const TILE_MAP: readonly string[] = [
  '#####p########',
  'pp...p.......#',
  '#.T##T#.#T.T.#',
  '#.....#....#.#',
  'pp.##T##T#...#',
  '##.#.......#.#',
  '#..#...T##....',
  '#..#.T.##T..pp',
  '#..........pBB',
  '####T#####.pBB',
];

const KIND: Record<string, TileKind> = {
  '.': 'road',
  p: 'protected',
  T: 'pad',
  B: 'base',
  '#': 'blocked',
};

export interface TowerPad {
  index: number;
  cell: CellCoord;
  x: number;
  y: number;
}

export interface MapEntrance {
  /** Continuous spawn position just outside the grid. */
  spawn: Vec2;
  /** First walkable cell inside the grid (protected). */
  entry: CellCoord;
  /** Center of the entry cell. */
  entryCenter: Vec2;
}

export function isInsideGrid(x: number, y: number): boolean {
  return x >= 0 && y >= 0 && x < GRID_W && y < GRID_H;
}

export function getTileKind(x: number, y: number): TileKind {
  if (!isInsideGrid(x, y)) return 'blocked';
  const row = TILE_MAP[y];
  if (row === undefined) return 'blocked';
  const ch = row[x];
  return (ch !== undefined && KIND[ch]) || 'blocked';
}

export function cellKey(x: number, y: number): string {
  return `${x},${y}`;
}

export function cellCenter(cell: CellCoord): Vec2 {
  return { x: cell.x + 0.5, y: cell.y + 0.5 };
}

export const TOWER_PADS: readonly TowerPad[] = (() => {
  const pads: TowerPad[] = [];
  for (let y = 0; y < GRID_H; y += 1) {
    for (let x = 0; x < GRID_W; x += 1) {
      if (getTileKind(x, y) === 'pad') {
        const center = cellCenter({ x, y });
        pads.push({ index: pads.length, cell: { x, y }, x: center.x, y: center.y });
      }
    }
  }
  return pads;
})();

export function getPadByIndex(index: number): TowerPad | undefined {
  if (!Number.isInteger(index) || index < 0 || index >= TOWER_PADS.length) return undefined;
  return TOWER_PADS[index];
}

function entrance(entry: CellCoord, spawn: Vec2): MapEntrance {
  return { spawn, entry, entryCenter: cellCenter(entry) };
}

/**
 * Infected spawn lanes (top-left outside -> first protected cell inside).
 * Order: top edge, left edge (upper), left edge (lower).
 */
export const MAP_ENTRANCES: readonly MapEntrance[] = [
  entrance({ x: 5, y: 0 }, { x: 5.5, y: -0.7 }),
  entrance({ x: 0, y: 1 }, { x: -0.7, y: 1.5 }),
  entrance({ x: 0, y: 4 }, { x: -0.7, y: 4.5 }),
];

/** Kept for backwards compatibility with the initial stub; mirrors MAP_ENTRANCES spawns. */
export const SPAWN_POINTS: readonly Vec2[] = MAP_ENTRANCES.map((e) => e.spawn);

/** All 'B' cells (row-major order). */
export const BASE_CELLS: readonly CellCoord[] = (() => {
  const cells: CellCoord[] = [];
  for (let y = 0; y < GRID_H; y += 1) {
    for (let x = 0; x < GRID_W; x += 1) {
      if (getTileKind(x, y) === 'base') cells.push({ x, y });
    }
  }
  return cells;
})();

const CARDINAL: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

/** Walkable protected cells 4-adjacent to a base tile: the flow-field targets. */
export const BREACH_CELLS: readonly CellCoord[] = (() => {
  const cells: CellCoord[] = [];
  for (let y = 0; y < GRID_H; y += 1) {
    for (let x = 0; x < GRID_W; x += 1) {
      if (getTileKind(x, y) !== 'protected') continue;
      const touchesBase = CARDINAL.some(([dx, dy]) => getTileKind(x + dx, y + dy) === 'base');
      if (touchesBase) cells.push({ x, y });
    }
  }
  return cells;
})();

const BREACH_KEYS: ReadonlySet<string> = new Set(BREACH_CELLS.map((c) => cellKey(c.x, c.y)));

export function isBreachCell(x: number, y: number): boolean {
  return BREACH_KEYS.has(cellKey(x, y));
}

/** Purely tile-kind based: true iff inside the grid and the tile is 'road'. Occupancy is checked by Game. */
export function isBarricadeBuildableCell(x: number, y: number): boolean {
  return getTileKind(x, y) === 'road';
}
