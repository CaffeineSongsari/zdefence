import { describe, expect, it } from 'vitest';
import { ENEMIES, ENEMY_TYPES, GRID_H, GRID_W, getBarricadeMaxHp } from '../../src/game/config';
import {
  BREACH_CELLS,
  MAP_ENTRANCES,
  getTileKind,
  isBarricadeBuildableCell,
  isBreachCell,
  isInsideGrid,
} from '../../src/game/map';
import type { MapEntrance } from '../../src/game/map';
import {
  STANDARD_FLOW_PROFILE,
  buildPathPreview,
  computeFlowField,
  flowCellIndex,
  getEnemyFlowProfile,
  nextCell,
} from '../../src/game/pathfinding';
import type { FlowField, FlowProfile } from '../../src/game/pathfinding';
import type { Barricade, BarricadeTier, CellCoord, Vec2 } from '../../src/game/types';

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

const CELL_COUNT = GRID_W * GRID_H;
const DIRS: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

const cell = (x: number, y: number): CellCoord => ({ x, y });
const keyOf = (c: CellCoord): string => `${c.x},${c.y}`;

function makeBarricade(
  x: number,
  y: number,
  hp: number,
  tier: BarricadeTier = 1,
  fortifyLevel = 0,
  id = 1,
): Barricade {
  return {
    id,
    tier,
    cell: { x, y },
    x: x + 0.5,
    y: y + 0.5,
    hp,
    maxHp: getBarricadeMaxHp(tier, fortifyLevel),
    totalInvested: 0,
  };
}

/** Fresh full-health tier-1 barricade (110 hp at fortify 0). */
function tier1Barricade(x: number, y: number, fortifyLevel = 0): Barricade {
  return makeBarricade(x, y, getBarricadeMaxHp(1, fortifyLevel), 1, fortifyLevel);
}

/** Independent reference implementation of the expected break cost formula. */
function expectedBreakCost(hp: number, profile: FlowProfile): number {
  return (
    (hp / Math.max(1e-6, profile.attackDamage)) *
    profile.attackInterval *
    profile.speed *
    profile.breakFactor
  );
}

const WALKER = getEnemyFlowProfile('walker');
const RUNNER = getEnemyFlowProfile('runner');
const BRUTE = getEnemyFlowProfile('brute');

function entranceAt(x: number, y: number): MapEntrance {
  const found = MAP_ENTRANCES.find((e) => e.entry.x === x && e.entry.y === y);
  if (!found) throw new Error(`No map entrance with entry cell (${x},${y})`);
  return found;
}

// Actual entrance cells from TILE_MAP: top edge, left edge upper, left edge lower.
const TOP = entranceAt(5, 0);
const LEFT_UPPER = entranceAt(0, 1);
const LEFT_LOWER = entranceAt(0, 4);

function isWalkable(x: number, y: number): boolean {
  const kind = getTileKind(x, y);
  return kind === 'road' || kind === 'protected';
}

function walkableNeighbors(x: number, y: number): CellCoord[] {
  const out: CellCoord[] = [];
  for (const [dx, dy] of DIRS) {
    const nx = x + dx;
    const ny = y + dy;
    if (isInsideGrid(nx, ny) && isWalkable(nx, ny)) out.push({ x: nx, y: ny });
  }
  return out;
}

/** Follow the flow field from `start` until a breach target (null next) or a cycle. */
function followRoute(flow: FlowField, start: CellCoord): CellCoord[] {
  const route: CellCoord[] = [];
  const seen = new Set<string>();
  let cur: CellCoord | null = start;
  while (cur) {
    const key = keyOf(cur);
    if (seen.has(key)) throw new Error(`Cycle in flow route at ${key}`);
    seen.add(key);
    route.push(cur);
    cur = nextCell(flow, cur.x, cur.y);
  }
  return route;
}

function containsCell(cells: readonly CellCoord[], target: CellCoord): boolean {
  return cells.some((c) => c.x === target.x && c.y === target.y);
}

function routeCells(route: readonly Vec2[]): CellCoord[] {
  return route.map((p) => ({ x: Math.floor(p.x), y: Math.floor(p.y) }));
}

function expectSameFlow(actual: FlowField, expected: FlowField): void {
  expect(Array.from(actual.dist)).toEqual(Array.from(expected.dist));
  expect(Array.from(actual.next)).toEqual(Array.from(expected.next));
  expect(actual.breakFactor).toBe(expected.breakFactor);
}

/** BFS over walkable cells; optionally treats one cell as impassable. */
function bfsDistances(starts: readonly CellCoord[], blocked?: CellCoord): Map<string, number> {
  const dist = new Map<string, number>();
  const queue: CellCoord[] = [];
  for (const s of starts) {
    const k = keyOf(s);
    if (!dist.has(k)) {
      dist.set(k, 0);
      queue.push(s);
    }
  }
  for (let qi = 0; qi < queue.length; qi += 1) {
    const cur = queue[qi];
    const d = dist.get(keyOf(cur))!;
    for (const [dx, dy] of DIRS) {
      const nx = cur.x + dx;
      const ny = cur.y + dy;
      if (!isInsideGrid(nx, ny) || !isWalkable(nx, ny)) continue;
      if (blocked && nx === blocked.x && ny === blocked.y) continue;
      const nk = `${nx},${ny}`;
      if (!dist.has(nk)) {
        dist.set(nk, d + 1);
        queue.push({ x: nx, y: ny });
      }
    }
  }
  return dist;
}

/** Unweighted shortest path length (in moves) from `from` to any breach cell. */
function shortestToBreach(from: CellCoord, blocked?: CellCoord): number {
  const dist = bfsDistances([from], blocked);
  let best = Infinity;
  for (const b of BREACH_CELLS) {
    const d = dist.get(keyOf(b));
    if (d !== undefined && d < best) best = d;
  }
  return best;
}

function checkRouteShape(route: Vec2[], entrance: MapEntrance): void {
  expect(route.length).toBeGreaterThan(1);
  // Starts at the entrance's entry cell center (continuous tile coordinates).
  expect(route[0]).toEqual(entrance.entryCenter);

  const seen = new Set<string>();
  for (let i = 0; i < route.length; i += 1) {
    const p = route[i];
    // Every waypoint is a cell center: floor(x) + 0.5.
    expect(p.x - Math.floor(p.x)).toBeCloseTo(0.5, 9);
    expect(p.y - Math.floor(p.y)).toBeCloseTo(0.5, 9);
    const cx = Math.floor(p.x);
    const cy = Math.floor(p.y);
    expect(isInsideGrid(cx, cy)).toBe(true);
    expect(isWalkable(cx, cy), `route point ${cx},${cy} is walkable`).toBe(true);

    const k = `${cx},${cy}`;
    expect(seen.has(k), `duplicate route cell ${k}`).toBe(false);
    seen.add(k);

    if (i > 0) {
      const prev = route[i - 1];
      const dx = Math.abs(p.x - prev.x);
      const dy = Math.abs(p.y - prev.y);
      // Consecutive centers are 4-neighbor adjacent.
      expect(Math.abs(dx + dy - 1)).toBeLessThan(1e-9);
    }
  }

  // Ends on a breach cell.
  const last = route[route.length - 1];
  expect(isBreachCell(Math.floor(last.x), Math.floor(last.y))).toBe(true);
  for (const b of BREACH_CELLS) {
    expect(isWalkable(b.x, b.y)).toBe(true);
  }
}

/* ------------------------------------------------------------------ */
/* Profiles and cell indexing                                          */
/* ------------------------------------------------------------------ */

describe('flow profiles and cell indexing', () => {
  it('derives profiles from ENEMIES and exposes the standard walker profile', () => {
    expect(STANDARD_FLOW_PROFILE).toEqual({
      breakFactor: ENEMIES.walker.barricadeBreakFactor,
      speed: ENEMIES.walker.speed,
      attackDamage: ENEMIES.walker.attackDamage,
      attackInterval: ENEMIES.walker.attackInterval,
    });
    expect(STANDARD_FLOW_PROFILE).toEqual(WALKER);

    for (const type of ENEMY_TYPES) {
      const def = ENEMIES[type];
      expect(getEnemyFlowProfile(type)).toEqual({
        breakFactor: def.barricadeBreakFactor,
        speed: def.speed,
        attackDamage: def.attackDamage,
        attackInterval: def.attackInterval,
      });
    }

    // Runners avoid barricades, brutes smash through them.
    expect(RUNNER.breakFactor).toBeGreaterThan(WALKER.breakFactor);
    expect(BRUTE.breakFactor).toBeLessThan(WALKER.breakFactor);
  });

  it('maps coordinates row-major with flowCellIndex', () => {
    expect(flowCellIndex(0, 0)).toBe(0);
    expect(flowCellIndex(13, 0)).toBe(13);
    expect(flowCellIndex(0, 1)).toBe(14);
    expect(flowCellIndex(13, 9)).toBe(139);
    for (let y = 0; y < GRID_H; y += 1) {
      for (let x = 0; x < GRID_W; x += 1) {
        expect(flowCellIndex(x, y)).toBe(y * GRID_W + x);
      }
    }
  });
});

/* ------------------------------------------------------------------ */
/* computeFlowField                                                    */
/* ------------------------------------------------------------------ */

describe('computeFlowField', () => {
  it('returns typed arrays of grid size targeting the breach cells', () => {
    const flow = computeFlowField([], 0, STANDARD_FLOW_PROFILE);
    expect(flow.dist).toBeInstanceOf(Float64Array);
    expect(flow.next).toBeInstanceOf(Int32Array);
    expect(flow.dist).toHaveLength(CELL_COUNT);
    expect(flow.next).toHaveLength(CELL_COUNT);
    expect(flow.breakFactor).toBe(WALKER.breakFactor);

    for (const b of BREACH_CELLS) {
      const i = flowCellIndex(b.x, b.y);
      expect(flow.dist[i]).toBe(0);
      expect(flow.next[i]).toBe(-1);
      expect(nextCell(flow, b.x, b.y)).toBeNull();
    }
  });

  it('computes unweighted shortest paths to the breach without barricades', () => {
    const flow = computeFlowField([], 0, STANDARD_FLOW_PROFILE);
    const bfs = bfsDistances(BREACH_CELLS);

    for (let y = 0; y < GRID_H; y += 1) {
      for (let x = 0; x < GRID_W; x += 1) {
        const i = flowCellIndex(x, y);
        if (!isWalkable(x, y)) {
          expect(flow.dist[i]).toBe(Infinity);
          expect(flow.next[i]).toBe(-1);
          expect(nextCell(flow, x, y)).toBeNull();
          continue;
        }
        const expected = bfs.get(`${x},${y}`);
        expect(expected, `${x},${y} reachable from breach`).toBeDefined();
        expect(flow.dist[i]).toBeCloseTo(expected!, 9);

        if (isBreachCell(x, y)) {
          expect(flow.next[i]).toBe(-1);
          expect(flow.dist[i]).toBe(0);
          continue;
        }
        const n = nextCell(flow, x, y);
        expect(n, `walkable non-breach cell ${x},${y} has a next step`).not.toBeNull();
        // next is a 4-neighbor that is strictly closer to the breach
        expect(Math.abs(n!.x - x) + Math.abs(n!.y - y)).toBe(1);
        expect(isWalkable(n!.x, n!.y)).toBe(true);
        expect(flow.dist[i]).toBeCloseTo(flow.dist[flowCellIndex(n!.x, n!.y)] + 1, 9);
      }
    }

    // Every entrance reaches a breach cell along the flow and matches BFS.
    for (const entrance of MAP_ENTRANCES) {
      const route = followRoute(flow, entrance.entry);
      const entryIndex = flowCellIndex(entrance.entry.x, entrance.entry.y);
      expect(isBreachCell(route[route.length - 1].x, route[route.length - 1].y)).toBe(true);
      expect(route).toHaveLength(Math.round(flow.dist[entryIndex]) + 1);
      expect(shortestToBreach(entrance.entry)).toBe(Math.round(flow.dist[entryIndex]));
    }

    // nextCell guards
    expect(nextCell(flow, -1, 0)).toBeNull();
    expect(nextCell(flow, GRID_W, 0)).toBeNull();
    expect(nextCell(flow, 0, GRID_H)).toBeNull();
  });

  it('makes walkers detour around a tier-1 barricade on a chokepoint (shorter alternate route)', () => {
    // (2,6) is a buildable chokepoint on the left-lower entrance lane.
    const chokepoint = cell(2, 6);
    expect(isBarricadeBuildableCell(chokepoint.x, chokepoint.y)).toBe(true);
    const entry = LEFT_LOWER.entry;
    const entryIndex = flowCellIndex(entry.x, entry.y);

    const baseline = computeFlowField([], 0, STANDARD_FLOW_PROFILE);
    const baseDist = baseline.dist[entryIndex];
    const baseRoute = followRoute(baseline, entry);
    expect(baseDist).toBe(15);
    expect(containsCell(baseRoute, chokepoint)).toBe(true);

    const barricade = tier1Barricade(2, 6);
    const detour = computeFlowField([barricade], 0, STANDARD_FLOW_PROFILE);
    const detourDist = detour.dist[entryIndex];

    // The walker avoids the barricade and walks the alternate route instead.
    const detourRoute = followRoute(detour, entry);
    expect(containsCell(detourRoute, chokepoint)).toBe(false);
    expect(isBreachCell(detourRoute[detourRoute.length - 1].x, detourRoute[detourRoute.length - 1].y)).toBe(true);

    // The detour cost equals an independent BFS that treats (2,6) as impassable (+6 moves).
    const avoidDist = shortestToBreach(entry, chokepoint);
    expect(avoidDist).toBe(21);
    expect(detourDist).toBeCloseTo(avoidDist, 9);
    expect(detourDist - baseDist).toBeCloseTo(6, 9);

    // Smashing through would cost more than the detour for a standard walker.
    const smashCost = baseDist + expectedBreakCost(barricade.hp, WALKER);
    expect(detourDist).toBeLessThan(smashCost);
    expect(detourDist).toBeCloseTo(baseDist + 6, 9);
  });

  it('lets the brute smash through the chokepoint while the runner detours', () => {
    const chokepoint = cell(2, 6);
    const entry = LEFT_LOWER.entry;
    const entryIndex = flowCellIndex(entry.x, entry.y);
    const barricade = tier1Barricade(2, 6); // 110 hp
    const hp = getBarricadeMaxHp(1, 0);
    expect(hp).toBe(110);

    const baseline = computeFlowField([], 0, STANDARD_FLOW_PROFILE);
    const baseDist = baseline.dist[entryIndex];

    // Brute: cheap break time (breakFactor 0.35) -> through the barricade.
    const bruteFlow = computeFlowField([barricade], 0, BRUTE);
    expect(containsCell(followRoute(bruteFlow, entry), chokepoint)).toBe(true);
    const bruteCost = expectedBreakCost(hp, BRUTE);
    expect(bruteCost).toBeLessThan(6);
    expect(bruteFlow.dist[entryIndex]).toBeCloseTo(baseDist + bruteCost, 9);

    // Runner: expensive break time (breakFactor 1.7) -> takes the +6 detour.
    const runnerFlow = computeFlowField([barricade], 0, RUNNER);
    expect(containsCell(followRoute(runnerFlow, entry), chokepoint)).toBe(false);
    const runnerCost = expectedBreakCost(hp, RUNNER);
    expect(baseDist + 6).toBeLessThan(baseDist + runnerCost);
    expect(runnerFlow.dist[entryIndex]).toBeCloseTo(baseDist + 6, 9);
    expect(runnerFlow.dist[entryIndex]).toBeCloseTo(shortestToBreach(entry, chokepoint), 9);
  });

  it('smashes a full tier-1 barricade with walkers where the detour is long, but detours when fortified', () => {
    // (6,1): top entrance chokepoint. Avoiding it costs 22 moves vs 14 baseline (+8).
    const chokepoint = cell(6, 1);
    expect(isBarricadeBuildableCell(chokepoint.x, chokepoint.y)).toBe(true);
    const entry = TOP.entry;
    const entryIndex = flowCellIndex(entry.x, entry.y);

    const baseline = computeFlowField([], 0, STANDARD_FLOW_PROFILE);
    const baseDist = baseline.dist[entryIndex];
    expect(baseDist).toBe(14);
    expect(containsCell(followRoute(baseline, entry), chokepoint)).toBe(true);
    const detourDist = shortestToBreach(entry, chokepoint);
    expect(detourDist).toBe(22);

    // Full-health tier-1 (110 hp, fortify 0): break cost 7.425 < +8 detour -> smashed through.
    const tier1 = tier1Barricade(6, 1);
    expect(tier1.hp).toBe(110);
    const walkerTier1 = computeFlowField([tier1], 0, STANDARD_FLOW_PROFILE);
    expect(containsCell(followRoute(walkerTier1, entry), chokepoint)).toBe(true);
    expect(walkerTier1.dist[entryIndex]).toBeCloseTo(baseDist + expectedBreakCost(110, WALKER), 9);
    expect(walkerTier1.dist[entryIndex]).toBeLessThan(detourDist);

    // High-tier fortified barricade (tier 4, fortify 3 -> 1350 hp): walker detours.
    const fortifiedHp = getBarricadeMaxHp(4, 3);
    expect(fortifiedHp).toBe(1350);
    const fortified = makeBarricade(6, 1, fortifiedHp, 4, 3);
    const walkerFortified = computeFlowField([fortified], 3, STANDARD_FLOW_PROFILE);
    expect(containsCell(followRoute(walkerFortified, entry), chokepoint)).toBe(false);
    expect(walkerFortified.dist[entryIndex]).toBeCloseTo(detourDist, 9);
    expect(expectedBreakCost(fortifiedHp, WALKER)).toBeGreaterThan(detourDist - baseDist);

    // Low-hp barricade (20 hp -> break cost 1.35): walker smashes through.
    const weak = makeBarricade(6, 1, 20, 1, 0);
    const walkerWeak = computeFlowField([weak], 0, STANDARD_FLOW_PROFILE);
    expect(containsCell(followRoute(walkerWeak, entry), chokepoint)).toBe(true);
    expect(walkerWeak.dist[entryIndex]).toBeCloseTo(baseDist + expectedBreakCost(20, WALKER), 9);

    // Runner with the same full tier-1 barricade prefers the detour.
    const runnerFlow = computeFlowField([tier1], 0, RUNNER);
    expect(containsCell(followRoute(runnerFlow, entry), chokepoint)).toBe(false);
    expect(runnerFlow.dist[entryIndex]).toBeCloseTo(detourDist, 9);

    // Brute still smashes the full tier-1 barricade at the same spot.
    const bruteFlow = computeFlowField([tier1], 0, BRUTE);
    expect(containsCell(followRoute(bruteFlow, entry), chokepoint)).toBe(true);
    expect(bruteFlow.dist[entryIndex]).toBeCloseTo(baseDist + expectedBreakCost(110, BRUTE), 9);
  });

  it('caps the break cost with epsilon for zero attack damage', () => {
    const zeroDamage: FlowProfile = { breakFactor: 1, speed: 1, attackDamage: 0, attackInterval: 1 };
    const chokepoint = cell(2, 7);
    const entry = LEFT_LOWER.entry;
    const entryIndex = flowCellIndex(entry.x, entry.y);
    const baseline = computeFlowField([], 0, STANDARD_FLOW_PROFILE);
    const baseDist = baseline.dist[entryIndex];

    // Even with 0 attack damage the effective damage is max(1e-6, damage), so breaking is enormously expensive.
    const flow = computeFlowField([tier1Barricade(2, 7)], 0, zeroDamage);
    expect(containsCell(followRoute(flow, entry), chokepoint)).toBe(false);
    expect(flow.dist[entryIndex]).toBeCloseTo(baseDist + 2, 9);
    expect(expectedBreakCost(110, zeroDamage)).toBeGreaterThan(1e8);
  });

  it('changes the next step when barricade hp or tier/fortify changes', () => {
    // LEFT_LOWER at (2,7): the only detour is +2 through (1,6) -> (1,7) -> (1,8).
    const entry = LEFT_LOWER.entry;
    const entryIndex = flowCellIndex(entry.x, entry.y);
    const baseline = computeFlowField([], 0, STANDARD_FLOW_PROFILE);
    expect(containsCell(followRoute(baseline, entry), cell(2, 7))).toBe(true);

    const weak = computeFlowField([makeBarricade(2, 7, 20)], 0, STANDARD_FLOW_PROFILE);
    expect(nextCell(weak, 2, 6)).toEqual(cell(2, 7));
    expect(nextCell(weak, 2, 7)).toEqual(cell(2, 8));
    expect(containsCell(followRoute(weak, entry), cell(2, 7))).toBe(true);
    expect(weak.dist[entryIndex]).toBeCloseTo(15 + expectedBreakCost(20, WALKER), 9);

    const full = computeFlowField([tier1Barricade(2, 7)], 0, STANDARD_FLOW_PROFILE);
    expect(nextCell(full, 2, 6)).toEqual(cell(1, 6));
    const detourRoute = followRoute(full, entry);
    expect(containsCell(detourRoute, cell(2, 7))).toBe(false);
    expect(containsCell(detourRoute, cell(1, 6))).toBe(true);
    expect(containsCell(detourRoute, cell(1, 7))).toBe(true);
    expect(containsCell(detourRoute, cell(1, 8))).toBe(true);
    expect(full.dist[entryIndex]).toBeCloseTo(17, 9);
    expect(full.dist[entryIndex]).toBeCloseTo(shortestToBreach(entry, cell(2, 7)), 9);

    const fortified = computeFlowField([makeBarricade(2, 7, getBarricadeMaxHp(4, 3), 4, 3)], 3, STANDARD_FLOW_PROFILE);
    expect(nextCell(fortified, 2, 6)).toEqual(cell(1, 6));
    expect(fortified.dist[entryIndex]).toBeCloseTo(17, 9);

    // TOP at (6,1): hp 20 breaks through; tier-1 fortify 1 (127 hp -> cost 8.5725 > +8 detour) detours.
    const topEntry = TOP.entry;
    const topIndex = flowCellIndex(topEntry.x, topEntry.y);
    expect(getBarricadeMaxHp(1, 1)).toBe(127);
    expect(expectedBreakCost(getBarricadeMaxHp(1, 1), WALKER)).toBeGreaterThan(8);

    const topWeak = computeFlowField([makeBarricade(6, 1, 20)], 0, STANDARD_FLOW_PROFILE);
    expect(nextCell(topWeak, 5, 1)).toEqual(cell(6, 1));

    const topTier1 = computeFlowField([tier1Barricade(6, 1)], 0, STANDARD_FLOW_PROFILE);
    expect(nextCell(topTier1, 5, 1)).toEqual(cell(6, 1));
    expect(topTier1.dist[topIndex]).toBeCloseTo(14 + expectedBreakCost(110, WALKER), 9);

    const topFort1 = computeFlowField([tier1Barricade(6, 1, 1)], 1, STANDARD_FLOW_PROFILE);
    expect(nextCell(topFort1, 5, 1)).toEqual(cell(4, 1));
    const topDetour = followRoute(topFort1, topEntry);
    expect(containsCell(topDetour, cell(6, 1))).toBe(false);
    expect(topFort1.dist[topIndex]).toBeCloseTo(22, 9);

    const topFort3 = computeFlowField([tier1Barricade(6, 1, 3)], 3, STANDARD_FLOW_PROFILE);
    expect(nextCell(topFort3, 5, 1)).toEqual(cell(4, 1));
    expect(topFort3.dist[topIndex]).toBeCloseTo(22, 9);

    // Damage to a barricade lowers its hp and therefore its expected break cost.
    const damaged = computeFlowField([makeBarricade(2, 7, 5)], 0, STANDARD_FLOW_PROFILE);
    expect(damaged.dist[entryIndex]).toBeCloseTo(15 + expectedBreakCost(5, WALKER), 9);
    expect(damaged.dist[entryIndex]).toBeLessThan(weak.dist[entryIndex]);
  });

  it('recomputes the original route when a barricade is destroyed (removed from the list)', () => {
    const entry = TOP.entry;
    const entryIndex = flowCellIndex(entry.x, entry.y);
    const baseline = computeFlowField([], 0, STANDARD_FLOW_PROFILE);
    const baseRoute = followRoute(baseline, entry);

    const alive = computeFlowField([tier1Barricade(6, 1)], 0, STANDARD_FLOW_PROFILE);
    expect(containsCell(followRoute(alive, entry), cell(6, 1))).toBe(true);
    expect(alive.dist[entryIndex]).toBeGreaterThan(baseline.dist[entryIndex]);

    // Destroyed barricade disappears from the list -> flow falls back to the baseline route.
    const destroyed: Barricade[] = [];
    const after = computeFlowField(destroyed, 0, STANDARD_FLOW_PROFILE);
    expectSameFlow(after, baseline);
    expect(followRoute(after, entry)).toEqual(baseRoute);
    expect(after.dist[entryIndex]).toBeCloseTo(14, 9);
  });

  it('ignores extra barricades on non-buildable, out-of-grid, or already occupied cells', () => {
    const entry = LEFT_LOWER.entry;
    const baseline = computeFlowField([], 0, STANDARD_FLOW_PROFILE);

    // Protected lane, pad, base, blocked, and outside cells are not valid extra placements.
    const invalidCells: CellCoord[] = [
      cell(1, 1),
      cell(11, 8),
      cell(2, 2),
      cell(9, 7),
      cell(12, 8),
      cell(0, 0),
      cell(13, 1),
      cell(-1, 0),
      cell(14, 4),
      cell(2, 10),
    ];
    for (const invalid of invalidCells) {
      const flow = computeFlowField([], 0, STANDARD_FLOW_PROFILE, { cell: invalid, hp: 110 });
      expectSameFlow(flow, baseline);
    }

    // Occupied cell: the incoming extra barricade is ignored and the existing hp is kept.
    const existing = tier1Barricade(2, 6);
    const withExisting = computeFlowField([existing], 0, STANDARD_FLOW_PROFILE);
    const withExtraOnOccupied = computeFlowField([existing], 0, STANDARD_FLOW_PROFILE, {
      cell: cell(2, 6),
      hp: 99999,
    });
    expectSameFlow(withExtraOnOccupied, withExisting);

    // Empty buildable cell: a virtual extra barricade behaves exactly like a real one with the same hp.
    const virtual = computeFlowField([], 0, STANDARD_FLOW_PROFILE, { cell: cell(2, 6), hp: 110 });
    expectSameFlow(virtual, withExisting);

    // Sanity: the existing barricade actually changed the route.
    expect(virtual.dist[flowCellIndex(entry.x, entry.y)]).toBeCloseTo(21, 9);
  });
});

/* ------------------------------------------------------------------ */
/* buildPathPreview                                                    */
/* ------------------------------------------------------------------ */

describe('buildPathPreview', () => {
  it('returns continuous-center routes for every reachable entrance', () => {
    const preview = buildPathPreview([], 0);
    expect(preview.routes).toHaveLength(MAP_ENTRANCES.length);
    expect(preview.routes.length).toBeGreaterThanOrEqual(1);
    expect(preview.routes.length).toBeLessThanOrEqual(3);
    expect(preview.breachCells).toEqual([]);
    expect(preview.routeLength).toBe(preview.routes[0].length);

    preview.routes.forEach((route, i) => {
      checkRouteShape(route, MAP_ENTRANCES[i]);
    });

    // Routes mirror the baseline walker flow field exactly.
    const flow = computeFlowField([], 0, STANDARD_FLOW_PROFILE);
    MAP_ENTRANCES.forEach((entrance, i) => {
      const expected = followRoute(flow, entrance.entry).map((c) => ({ x: c.x + 0.5, y: c.y + 0.5 }));
      expect(preview.routes[i]).toEqual(expected);
      expect(preview.routes[i]).toHaveLength(Math.round(flow.dist[flowCellIndex(entrance.entry.x, entrance.entry.y)]) + 1);
    });

    // Primary route starts at the first entrance (top edge) and has 15 cells (14 moves).
    expect(preview.routeLength).toBe(15);
    expect(preview.routes[0][0]).toEqual(MAP_ENTRANCES[0].entryCenter);
  });

  it('includes a virtual extra barricade that walkers smash through in breachCells', () => {
    const base = buildPathPreview([], 0);
    const extraCell = cell(6, 1); // top entrance chokepoint; walker smash cost 7.425 < +8 detour
    const preview = buildPathPreview([], 0, extraCell);

    expect(preview.routes).toHaveLength(3);
    expect(preview.breachCells).toEqual([extraCell]);
    expect(preview.routeLength).toBe(preview.routes[0].length);
    expect(preview.routeLength).toBe(15);

    // Top entrance keeps its cells but now smashes through the barricade cell.
    const topCells = routeCells(preview.routes[0]);
    expect(containsCell(topCells, extraCell)).toBe(true);
    expect(preview.routes[0]).toEqual(base.routes[0]);

    // Left-upper entrance (routes[1]) switches from the north lane to the southern detour.
    const leftUpperCells = routeCells(preview.routes[1]);
    expect(containsCell(leftUpperCells, extraCell)).toBe(false);
    expect(leftUpperCells).toHaveLength(19);
    expect(preview.routes[1]).not.toEqual(base.routes[1]);
    checkRouteShape(preview.routes[0], MAP_ENTRANCES[0]);
    checkRouteShape(preview.routes[1], MAP_ENTRANCES[1]);
    checkRouteShape(preview.routes[2], MAP_ENTRANCES[2]);
  });

  it('treats a virtual extra barricade like an existing tier-1 barricade of the same hp', () => {
    const previewExtra = buildPathPreview([], 0, cell(6, 1));
    const previewExisting = buildPathPreview([tier1Barricade(6, 1)], 0);
    expect(previewExisting).toEqual(previewExtra);
    expect(previewExisting.breachCells).toEqual([cell(6, 1)]);

    // The virtual barricade uses tier-1 hp scaled by fortifyLevel.
    const fort1 = buildPathPreview([], 1, cell(6, 1));
    const realFort1 = buildPathPreview([tier1Barricade(6, 1, 1)], 1);
    expect(fort1).toEqual(realFort1);
    expect(tier1Barricade(6, 1, 1).hp).toBe(getBarricadeMaxHp(1, 1));
    expect(tier1Barricade(6, 1, 1).hp).not.toBe(tier1Barricade(6, 1, 0).hp);

    const fort2 = buildPathPreview([], 2, cell(6, 1));
    const realFort2 = buildPathPreview([makeBarricade(6, 1, getBarricadeMaxHp(1, 2), 1, 2)], 0);
    expect(fort2).toEqual(realFort2);
  });

  it('fortifying changes a virtual barricade from smashed-through to detoured', () => {
    const base = buildPathPreview([], 0);
    const extraCell = cell(6, 1);

    // Fortify 1 raises tier-1 hp from 110 to 127: break cost 8.5725 > +8 detour -> walkers detour.
    const fortifiedPreview = buildPathPreview([], 1, extraCell);
    expect(fortifiedPreview.breachCells).toEqual([]);
    expect(fortifiedPreview.routes).toHaveLength(3);
    expect(fortifiedPreview.routeLength).toBe(fortifiedPreview.routes[0].length);
    expect(fortifiedPreview.routeLength).toBe(23); // 22 moves avoiding the chokepoint + entry cell

    const topCells = routeCells(fortifiedPreview.routes[0]);
    expect(containsCell(topCells, extraCell)).toBe(false);
    expect(containsCell(routeCells(base.routes[0]), extraCell)).toBe(true);
    expect(fortifiedPreview.routes[0]).not.toEqual(base.routes[0]);
    checkRouteShape(fortifiedPreview.routes[0], MAP_ENTRANCES[0]);
    checkRouteShape(fortifiedPreview.routes[1], MAP_ENTRANCES[1]);
    checkRouteShape(fortifiedPreview.routes[2], MAP_ENTRANCES[2]);
    // Both the top and the left-upper entrance now funnel into the southern lane.
    expect(containsCell(routeCells(fortifiedPreview.routes[1]), cell(6, 1))).toBe(false);
    expect(fortifiedPreview.routes[1]).toHaveLength(19);
  });

  it('detours walkers around an extra barricade when the detour is short (no breachCells)', () => {
    const base = buildPathPreview([], 0);
    const extraCell = cell(2, 6); // left-lower chokepoint; detour +6 < 7.425 break cost
    const preview = buildPathPreview([], 0, extraCell);

    expect(preview.routes).toHaveLength(3);
    expect(preview.breachCells).toEqual([]);
    // Top and left-upper routes are untouched.
    expect(preview.routes[0]).toEqual(base.routes[0]);
    expect(preview.routes[1]).toEqual(base.routes[1]);
    // Left-lower entrance detours along the northern lane.
    expect(preview.routes[2]).not.toEqual(base.routes[2]);
    expect(containsCell(routeCells(preview.routes[2]), extraCell)).toBe(false);
    expect(preview.routes[2]).toHaveLength(22); // 21 moves + entry cell
    expect(preview.routeLength).toBe(15);
    checkRouteShape(preview.routes[2], MAP_ENTRANCES[2]);
  });

  it('reports existing barricades that the walker flow smashes through in that order along the route', () => {
    // A weakened barricade on the left-lower lane (20 hp -> break cost 1.35 < +2 detour) is smashed.
    const weak = makeBarricade(2, 7, 20);
    const previewWeak = buildPathPreview([weak], 0);
    expect(previewWeak.routes).toHaveLength(3);
    expect(previewWeak.breachCells).toEqual([cell(2, 7)]);
    expect(containsCell(routeCells(previewWeak.routes[2]), cell(2, 7))).toBe(true);
    expect(previewWeak.routes[2]).toHaveLength(16);

    // A full-health barricade at the same cell (110 hp) is avoided via the (1,6)-(1,7)-(1,8) loop.
    const full = tier1Barricade(2, 7);
    const previewFull = buildPathPreview([full], 0);
    expect(previewFull.breachCells).toEqual([]);
    const detour = routeCells(previewFull.routes[2]);
    expect(containsCell(detour, cell(2, 7))).toBe(false);
    expect(containsCell(detour, cell(1, 6))).toBe(true);
    expect(containsCell(detour, cell(1, 7))).toBe(true);
    expect(containsCell(detour, cell(1, 8))).toBe(true);
    expect(previewFull.routes[2]).toHaveLength(18);

    // With both a smashed barricade and a virtual extra barricade, both cells are reported once.
    const previewBoth = buildPathPreview([weak], 0, cell(6, 1));
    expect(previewBoth.breachCells).toHaveLength(2);
    expect(containsCell(previewBoth.breachCells, cell(2, 7))).toBe(true);
    expect(containsCell(previewBoth.breachCells, cell(6, 1))).toBe(true);

    // Existing barricade + virtual one on the same cell: only the existing one is used (no duplicate).
    const previewOccupied = buildPathPreview([full], 0, cell(2, 7));
    expect(previewOccupied).toEqual(previewFull);
  });

  it('ignores extra barricades on non-buildable, out-of-grid, or occupied cells', () => {
    const base = buildPathPreview([], 0);
    const invalidCells: CellCoord[] = [
      cell(1, 1), // protected spawn lane
      cell(11, 8), // protected apron
      cell(2, 2), // pad
      cell(12, 8), // base
      cell(0, 0), // blocked
      cell(-1, 0),
      cell(14, 4),
      cell(5, -1),
    ];
    for (const invalid of invalidCells) {
      expect(buildPathPreview([], 0, invalid)).toEqual(base);
    }

    // Occupied by an existing barricade: the existing one wins.
    const existing = tier1Barricade(6, 1);
    const withExisting = buildPathPreview([existing], 0);
    expect(buildPathPreview([existing], 0, cell(6, 1))).toEqual(withExisting);
    expect(withExisting.breachCells).toEqual([cell(6, 1)]);

    // Occupied by a barricade that walkers detour around: the ignored extra does not force a smash.
    const detourBarricade = tier1Barricade(2, 6);
    const withDetour = buildPathPreview([detourBarricade], 0);
    expect(withDetour.breachCells).toEqual([]);
    expect(buildPathPreview([detourBarricade], 0, cell(2, 6))).toEqual(withDetour);
  });

  it('falls back to the original preview once a barricade is destroyed', () => {
    const baseline = buildPathPreview([], 0);
    const baseFlow = computeFlowField([], 0, STANDARD_FLOW_PROFILE);

    const alive: Barricade[] = [tier1Barricade(6, 1)];
    const previewAlive = buildPathPreview(alive, 0);
    const flowAlive = computeFlowField(alive, 0, STANDARD_FLOW_PROFILE);

    // While alive: top entrance smashes through it, left-upper detours.
    expect(previewAlive.breachCells).toEqual([cell(6, 1)]);
    expect(containsCell(followRoute(flowAlive, TOP.entry), cell(6, 1))).toBe(true);
    expect(containsCell(routeCells(previewAlive.routes[1]), cell(6, 1))).toBe(false);
    expect(previewAlive.routes[1]).not.toEqual(baseline.routes[1]);
    expect(previewAlive.routes[1]).toHaveLength(19);
    expect(previewAlive.routeLength).toBe(15);

    // Barricade destroyed -> removed from state.barricades -> preview recomputes to the original route.
    const barricadesAfter: Barricade[] = [];
    const after = buildPathPreview(barricadesAfter, 0);
    const flowAfter = computeFlowField(barricadesAfter, 0, STANDARD_FLOW_PROFILE);

    expect(after).toEqual(baseline);
    expect(after.breachCells).toEqual([]);
    expect(followRoute(flowAfter, TOP.entry)).toEqual(followRoute(baseFlow, TOP.entry));
    expect(followRoute(flowAfter, LEFT_UPPER.entry)).toEqual(followRoute(baseFlow, LEFT_UPPER.entry));
    expect(followRoute(flowAfter, LEFT_LOWER.entry)).toEqual(followRoute(baseFlow, LEFT_LOWER.entry));
    expect(after.routes[0]).toEqual(baseline.routes[0]);
    expect(after.routes[1]).toEqual(baseline.routes[1]);
    expect(after.routes[2]).toEqual(baseline.routes[2]);
  });
});
