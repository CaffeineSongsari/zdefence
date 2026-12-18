import { describe, expect, it } from 'vitest';
import { GRID_H, GRID_W } from '../../src/game/config';
import {
  BASE_CELLS,
  BREACH_CELLS,
  MAP_ENTRANCES,
  SPAWN_POINTS,
  TILE_MAP,
  TOWER_PADS,
  cellCenter,
  cellKey,
  getPadByIndex,
  getTileKind,
  isBarricadeBuildableCell,
  isBreachCell,
  isInsideGrid,
} from '../../src/game/map';
import type { CellCoord, TileKind } from '../../src/game/types';

const DIRS: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

const inGrid = (x: number, y: number): boolean => x >= 0 && y >= 0 && x < GRID_W && y < GRID_H;

const isWalkable = (x: number, y: number): boolean => {
  const kind = getTileKind(x, y);
  return kind === 'road' || kind === 'protected';
};

const keyOf = (c: CellCoord): string => `${c.x},${c.y}`;

function allCells(): CellCoord[] {
  const cells: CellCoord[] = [];
  for (let y = 0; y < GRID_H; y += 1) {
    for (let x = 0; x < GRID_W; x += 1) cells.push({ x, y });
  }
  return cells;
}

function walkableNeighbors(x: number, y: number): CellCoord[] {
  const out: CellCoord[] = [];
  for (const [dx, dy] of DIRS) {
    const nx = x + dx;
    const ny = y + dy;
    if (inGrid(nx, ny) && isWalkable(nx, ny)) out.push({ x: nx, y: ny });
  }
  return out;
}

/** BFS over walkable cells (road + protected); returns visit order and distance map. */
function bfsWalkable(starts: readonly CellCoord[]): { dist: Map<string, number>; order: CellCoord[] } {
  const dist = new Map<string, number>();
  const order: CellCoord[] = [];
  for (const s of starts) {
    const k = keyOf(s);
    if (!dist.has(k)) {
      dist.set(k, 0);
      order.push(s);
    }
  }
  for (let qi = 0; qi < order.length; qi += 1) {
    const cur = order[qi];
    const d = dist.get(keyOf(cur))!;
    for (const n of walkableNeighbors(cur.x, cur.y)) {
      const nk = keyOf(n);
      if (!dist.has(nk)) {
        dist.set(nk, d + 1);
        order.push(n);
      }
    }
  }
  return { dist, order };
}

const CHAR_TO_KIND: Record<string, TileKind> = {
  '.': 'road',
  p: 'protected',
  T: 'pad',
  B: 'base',
  '#': 'blocked',
};

describe('map layout', () => {
  it('is a 14x10 grid with only valid tile characters', () => {
    expect(GRID_W).toBe(14);
    expect(GRID_H).toBe(10);
    expect(TILE_MAP).toHaveLength(GRID_H);
    for (let y = 0; y < GRID_H; y += 1) {
      const row = TILE_MAP[y];
      expect(row, `row ${y}`).toHaveLength(GRID_W);
      for (const ch of row) {
        expect(CHAR_TO_KIND[ch], `unexpected tile char '${ch}' in row ${y}`).toBeDefined();
      }
    }
  });

  it('maps tiles and coordinates consistently', () => {
    for (const { x, y } of allCells()) {
      expect(getTileKind(x, y)).toBe(CHAR_TO_KIND[TILE_MAP[y][x]]);
      expect(isInsideGrid(x, y)).toBe(true);
    }
    // outside the grid is always blocked
    for (const [x, y] of [[-1, 0], [0, -1], [GRID_W, 0], [0, GRID_H], [GRID_W, GRID_H], [-5, -5]]) {
      expect(isInsideGrid(x, y)).toBe(false);
      expect(getTileKind(x, y)).toBe('blocked');
    }
    expect(isInsideGrid(0, 0)).toBe(true);
    expect(isInsideGrid(13, 9)).toBe(true);

    expect(cellKey(3, 7)).toBe('3,7');
    expect(cellKey(0, 0)).toBe('0,0');
    expect(cellCenter({ x: 3, y: 7 })).toEqual({ x: 3.5, y: 7.5 });
    const cell = { x: 0, y: 0 };
    const center = cellCenter(cell);
    expect(center).toEqual({ x: 0.5, y: 0.5 });
    expect(center).not.toBe(cell);
  });

  it('has exactly 10 tower pads indexed 0..9 in row-major order', () => {
    const padCells = allCells().filter((c) => getTileKind(c.x, c.y) === 'pad');
    expect(padCells).toHaveLength(10);
    expect(TOWER_PADS).toHaveLength(10);

    const seen = new Set<string>();
    let prevOrder = -1;
    for (let i = 0; i < TOWER_PADS.length; i += 1) {
      const pad = TOWER_PADS[i];
      expect(pad.index).toBe(i);
      expect(getTileKind(pad.cell.x, pad.cell.y)).toBe('pad');
      expect(pad.x).toBe(pad.cell.x + 0.5);
      expect(pad.y).toBe(pad.cell.y + 0.5);
      expect(pad.x).toBeCloseTo(cellCenter(pad.cell).x, 12);
      expect(pad.y).toBeCloseTo(cellCenter(pad.cell).y, 12);

      const key = cellKey(pad.cell.x, pad.cell.y);
      expect(seen.has(key)).toBe(false);
      seen.add(key);

      const order = pad.cell.y * GRID_W + pad.cell.x;
      expect(order).toBeGreaterThan(prevOrder); // row-major: y first, then x
      prevOrder = order;

      expect(getPadByIndex(i)).toBe(pad);
    }
    expect(seen.size).toBe(padCells.length);
    expect(getPadByIndex(-1)).toBeUndefined();
    expect(getPadByIndex(10)).toBeUndefined();
    expect(getPadByIndex(1.5)).toBeUndefined();
    expect(getPadByIndex(Number.NaN)).toBeUndefined();
  });

  it('fixes the 2x2 base in the bottom-right corner', () => {
    const expected = [{ x: 12, y: 8 }, { x: 13, y: 8 }, { x: 12, y: 9 }, { x: 13, y: 9 }];
    expect(BASE_CELLS).toHaveLength(4);
    expect(BASE_CELLS.map(keyOf)).toEqual(expected.map(keyOf));

    const baseFromMap = allCells().filter((c) => getTileKind(c.x, c.y) === 'base');
    expect(baseFromMap.map(keyOf)).toEqual(expected.map(keyOf));

    for (const b of BASE_CELLS) {
      expect(b.x).toBeGreaterThanOrEqual(GRID_W - 2);
      expect(b.y).toBeGreaterThanOrEqual(GRID_H - 2);
    }
    // no base tile anywhere else
    const baseKeys = new Set(expected.map(keyOf));
    for (const { x, y } of allCells()) {
      if (getTileKind(x, y) === 'base') expect(baseKeys.has(cellKey(x, y))).toBe(true);
    }
  });

  it('keeps the apron protected, base area free of blocked tiles, and BREACH_CELLS exact', () => {
    const apron = [{ x: 11, y: 8 }, { x: 11, y: 9 }, { x: 12, y: 7 }, { x: 13, y: 7 }];
    for (const c of apron) {
      expect(getTileKind(c.x, c.y), `apron ${keyOf(c)}`).toBe('protected');
      expect(isBarricadeBuildableCell(c.x, c.y)).toBe(false);
    }
    expect(BREACH_CELLS).toHaveLength(4);
    expect(BREACH_CELLS.map(keyOf).sort()).toEqual(apron.map(keyOf).sort());

    // dynamically derive breach cells: walkable protected cells 4-adjacent to a base tile
    const baseSet = new Set(BASE_CELLS.map(keyOf));
    const derived = allCells().filter((c) => {
      if (getTileKind(c.x, c.y) !== 'protected') return false;
      return DIRS.some(([dx, dy]) => baseSet.has(cellKey(c.x + dx, c.y + dy)));
    });
    expect(derived.map(keyOf).sort()).toEqual(BREACH_CELLS.map(keyOf).sort());

    // isBreachCell agrees everywhere inside the grid and is false outside
    const breachKeys = new Set(BREACH_CELLS.map(keyOf));
    for (const { x, y } of allCells()) {
      expect(isBreachCell(x, y)).toBe(breachKeys.has(cellKey(x, y)));
    }
    for (const [x, y] of [[-1, 0], [12, 8], [13, 9], [10, 8], [5, 1], [1, 1]]) {
      expect(isBreachCell(x, y)).toBe(false);
    }

    // base area cells (11..13, 7..9) contain no blocked tiles
    for (let y = 7; y <= 9; y += 1) {
      for (let x = 11; x <= 13; x += 1) {
        expect(getTileKind(x, y), `base area ${x},${y}`).not.toBe('blocked');
      }
    }
    // all base-adjacent walkable cells are either breach cells or base tiles
    for (const b of BASE_CELLS) {
      for (const [dx, dy] of DIRS) {
        const nx = b.x + dx;
        const ny = b.y + dy;
        if (!inGrid(nx, ny)) continue;
        const kind = getTileKind(nx, ny);
        if (kind === 'protected') expect(isBreachCell(nx, ny)).toBe(true);
        expect(kind === 'base' || kind === 'protected' || kind === 'road').toBe(true);
      }
    }
  });

  it('defines 3 top-left entrances with protected entry lanes and outside spawns', () => {
    expect(MAP_ENTRANCES).toHaveLength(3);
    expect(SPAWN_POINTS).toHaveLength(MAP_ENTRANCES.length);

    const seenEntries = new Set<string>();
    let leftEdgeCount = 0;
    let topEdgeCount = 0;

    MAP_ENTRANCES.forEach((entrance, i) => {
      const { entry, entryCenter, spawn } = entrance;
      expect(isInsideGrid(entry.x, entry.y)).toBe(true);
      expect(isInsideGrid(entryCenter.x, entryCenter.y)).toBe(true);
      expect(getTileKind(entry.x, entry.y), `entry ${keyOf(entry)}`).toBe('protected');
      expect(entryCenter).toEqual(cellCenter(entry));

      // spawn is just outside the grid and close to its entry cell
      expect(isInsideGrid(spawn.x, spawn.y)).toBe(false);
      const gap = Math.hypot(spawn.x - entryCenter.x, spawn.y - entryCenter.y);
      expect(gap).toBeGreaterThan(0.5);
      expect(gap).toBeLessThan(1.5);
      // matching lane: either the x or the y coordinate matches the cell center
      const matchesX = Math.abs(spawn.x - entryCenter.x) < 1e-9;
      const matchesY = Math.abs(spawn.y - entryCenter.y) < 1e-9;
      expect(matchesX || matchesY).toBe(true);
      expect(SPAWN_POINTS[i]).toEqual(spawn);

      // entrance on the top or left edge, inside the top-left region
      const edge: 'left' | 'top' | null = entry.x === 0 ? 'left' : entry.y === 0 ? 'top' : null;
      expect(edge, `entry ${keyOf(entry)} must sit on the top or left edge`).not.toBeNull();
      expect(entry.x).toBeLessThanOrEqual(GRID_W / 2);
      expect(entry.y).toBeLessThanOrEqual(GRID_H / 2);

      // inward direction and first two cells protected (barricades impossible there)
      let inward: readonly [number, number];
      if (edge === 'left') {
        leftEdgeCount += 1;
        inward = [1, 0];
        expect(spawn.x).toBeLessThan(0);
      } else {
        topEdgeCount += 1;
        inward = [0, 1];
        expect(spawn.y).toBeLessThan(0);
      }
      const first = entry;
      const second = { x: entry.x + inward[0], y: entry.y + inward[1] };
      expect(isInsideGrid(second.x, second.y)).toBe(true);
      expect(getTileKind(second.x, second.y), `second cell ${keyOf(second)}`).toBe('protected');
      expect(isBarricadeBuildableCell(first.x, first.y)).toBe(false);
      expect(isBarricadeBuildableCell(second.x, second.y)).toBe(false);

      // child of the edge: the cell behind the entry (outside direction) is not walkable inside the lane
      const k = keyOf(entry);
      expect(seenEntries.has(k)).toBe(false);
      seenEntries.add(k);
    });

    expect(leftEdgeCount).toBe(2);
    expect(topEdgeCount).toBe(1);
  });

  it('connects every entry and every walkable cell to the breach cells (no islands)', () => {
    const walkables = allCells().filter((c) => isWalkable(c.x, c.y));
    expect(walkables.length).toBeGreaterThan(30);

    const fromBreach = bfsWalkable(BREACH_CELLS);
    const unreachable = walkables.filter((c) => !fromBreach.dist.has(keyOf(c)));
    expect(unreachable.map(keyOf)).toEqual([]);

    for (const entrance of MAP_ENTRANCES) {
      const k = keyOf(entrance.entry);
      expect(fromBreach.dist.has(k), `entry ${k} reachable from breach`).toBe(true);

      const fromEntry = bfsWalkable([entrance.entry]);
      const missing = walkables.filter((c) => !fromEntry.dist.has(keyOf(c)));
      expect(missing.map(keyOf)).toEqual([]);
      // each entry reaches at least one breach cell
      expect(BREACH_CELLS.some((b) => fromEntry.dist.has(keyOf(b)))).toBe(true);
    }

    // every walkable cell is road or protected, and breach cells are protected
    for (const { x, y } of walkables) {
      expect(['road', 'protected']).toContain(getTileKind(x, y));
    }
  });

  it('offers plenty of buildable road cells and matches tile kind exactly', () => {
    const roads = allCells().filter((c) => getTileKind(c.x, c.y) === 'road');
    expect(roads.length).toBeGreaterThanOrEqual(30);

    for (let y = -1; y <= GRID_H; y += 1) {
      for (let x = -1; x <= GRID_W; x += 1) {
        expect(isBarricadeBuildableCell(x, y)).toBe(getTileKind(x, y) === 'road');
      }
    }
    // protected / pad / base / blocked cells are never buildable
    for (const c of allCells()) {
      const kind = getTileKind(c.x, c.y);
      if (kind !== 'road') expect(isBarricadeBuildableCell(c.x, c.y)).toBe(false);
    }
    for (const pad of TOWER_PADS) {
      expect(isBarricadeBuildableCell(pad.cell.x, pad.cell.y)).toBe(false);
    }
    for (const b of BASE_CELLS) {
      expect(isBarricadeBuildableCell(b.x, b.y)).toBe(false);
    }
  });

  it('spreads pads across the map, each adjacent to walkable road', () => {
    const fromBreach = bfsWalkable(BREACH_CELLS);
    const ys = TOWER_PADS.map((p) => p.cell.y);
    const xs = TOWER_PADS.map((p) => p.cell.x);

    for (const pad of TOWER_PADS) {
      const adjacent = walkableNeighbors(pad.cell.x, pad.cell.y);
      expect(adjacent.length, `pad ${keyOf(pad.cell)} has adjacent walkable cells`).toBeGreaterThanOrEqual(1);
      for (const n of adjacent) {
        expect(fromBreach.dist.has(keyOf(n)), `pad ${keyOf(pad.cell)} touches reachable road`).toBe(true);
      }
      // within ~1 tile of some walkable cell (stronger than the ~4 tile requirement)
      const nearest = Math.min(
        ...allCells()
          .filter((c) => isWalkable(c.x, c.y))
          .map((c) => Math.hypot(c.x - pad.cell.x, c.y - pad.cell.y)),
      );
      expect(nearest).toBeLessThanOrEqual(1);
    }

    expect(ys.some((y) => y <= 2), 'a pad near the top').toBe(true);
    expect(ys.some((y) => y >= 3 && y <= 6), 'a pad in the mid-map').toBe(true);
    expect(ys.some((y) => y >= 7), 'a pad near the bottom').toBe(true);
    expect(xs.some((x) => x <= 4), 'a pad on the left').toBe(true);
    expect(xs.some((x) => x >= 5 && x <= 8), 'a pad in the center columns').toBe(true);
    expect(xs.some((x) => x >= 9), 'a pad on the right').toBe(true);

    // at least one pad sits near the base (within 4 tiles of a base cell center)
    const baseCenters = BASE_CELLS.map((c) => cellCenter(c));
    const nearBase = TOWER_PADS.some((pad) =>
      baseCenters.some((bc) => Math.hypot(pad.x - bc.x, pad.y - bc.y) <= 4),
    );
    expect(nearBase).toBe(true);
  });
});
