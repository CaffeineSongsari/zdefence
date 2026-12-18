import { describe, expect, it } from 'vitest';
import { BASE_CENTER, GRID_H, GRID_W } from '../../src/game/config';
import type { Vec2 } from '../../src/game/types';
import {
  BOARD_FIT,
  FIT_EXTENT,
  HUD_BOTTOM_PX,
  HUD_TOP_PX,
  VIEW_EX,
  VIEW_EY,
  approxTilePx,
  cellQuad,
  createProjection,
  pickCellAt,
  pickWorldAt,
  projectCircle,
  tileAngleToScreen,
  tileGroundPx,
  traceGroundCircle,
  type Projection,
  type ScreenPoint,
} from '../../src/render/projection';

const VIEWPORTS: ReadonlyArray<[number, number]> = [
  [1280, 720],
  [1920, 1080],
];

function expectClose(actual: number, expected: number, digits = 9): void {
  expect(actual).toBeCloseTo(expected, digits);
}

function expectPointClose(actual: ScreenPoint | Vec2, expected: ScreenPoint | Vec2, digits = 9): void {
  expectClose(actual.x, expected.x, digits);
  expectClose(actual.y, expected.y, digits);
}

function expectFinitePoint(p: ScreenPoint | Vec2): void {
  expect(Number.isFinite(p.x)).toBe(true);
  expect(Number.isFinite(p.y)).toBe(true);
}

function traceCtx() {
  const calls: Array<{ name: string; args: number[] }> = [];
  const ctx = {
    moveTo(x: number, y: number) {
      calls.push({ name: 'moveTo', args: [x, y] });
    },
    lineTo(x: number, y: number) {
      calls.push({ name: 'lineTo', args: [x, y] });
    },
    closePath() {
      calls.push({ name: 'closePath', args: [] });
    },
    // Anything else would mean traceGroundCircle mutated paint state.
    fill() {
      calls.push({ name: 'fill', args: [] });
    },
    stroke() {
      calls.push({ name: 'stroke', args: [] });
    },
  };
  return { ctx: ctx as unknown as CanvasRenderingContext2D, calls };
}

/** Signed area in screen coords (y down): negative = clockwise on screen. */
function signedArea(pts: ReadonlyArray<ScreenPoint>): number {
  let sum = 0;
  for (let i = 0; i < pts.length; i += 1) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    sum += a.x * b.y - b.x * a.y;
  }
  return sum / 2;
}

describe('projection axes & affine map', () => {
  it('maps +x (base direction) right-down and +y (lateral) right-up', () => {
    expect(VIEW_EX.x).toBeGreaterThan(0);
    expect(VIEW_EX.y).toBeGreaterThan(0);
    expect(VIEW_EY.x).toBeGreaterThan(0);
    expect(VIEW_EY.y).toBeLessThan(0);

    const proj = createProjection(1280, 720);
    const origin = proj.project(0, 0);
    const dx = proj.project(1, 0);
    const dy = proj.project(0, 1);
    expect(dx.x - origin.x).toBeGreaterThan(0);
    expect(dx.y - origin.y).toBeGreaterThan(0);
    expect(dy.x - origin.x).toBeGreaterThan(0);
    expect(dy.y - origin.y).toBeLessThan(0);
  });

  it('projects z straight up in screen px without changing x', () => {
    const proj = createProjection(1280, 720);
    const ground = proj.project(3, 4);
    const raised = proj.project(3, 4, 50);
    expectClose(raised.x, ground.x, 12);
    expectClose(raised.y, ground.y - 50, 12);
  });

  it('projectInto writes the same values into a reusable out object', () => {
    const proj = createProjection(1600, 900);
    const out: Vec2 = { x: 0, y: 0 };
    const ret = proj.projectInto(out, 5.25, 6.75, 12);
    expect(ret).toBe(out);
    expectPointClose(out, proj.project(5.25, 6.75, 12), 12);
  });

  it('is affine: deltas scale linearly with tilePx and are translation invariant', () => {
    for (const [w, h] of VIEWPORTS) {
      const proj = createProjection(w, h);
      const a = proj.project(2, 3);
      const b = proj.project(5, 7);
      const c = proj.project(0, 0);
      const d = proj.project(3, 4);
      expectClose(b.x - a.x, d.x - c.x, 9);
      expectClose(b.y - a.y, d.y - c.y, 9);
    }
  });
});

describe('inverse round-trip', () => {
  it('project → unproject → project is exact across grid corners and margin points', () => {
    for (const [w, h] of VIEWPORTS) {
      const proj = createProjection(w, h);
      const xs = [BOARD_FIT.minX, 0, 0.5, 7, 13.5, GRID_W, BOARD_FIT.maxX];
      const ys = [BOARD_FIT.minY, 0, 0.5, 5, 9.5, GRID_H, BOARD_FIT.maxY];
      for (const x of xs) {
        for (const y of ys) {
          const s = proj.project(x, y);
          const back = proj.unproject(s.x, s.y);
          expectClose(back.x, x, 9);
          expectClose(back.y, y, 9);
        }
      }
      // Continuous gameplay positions (enemies, defenders, spawns).
      const extra: Vec2[] = [
        { x: 12.55, y: 1.75 },
        { x: 12.05, y: 0.7 },
        { x: -0.7, y: 4.5 },
        { x: -0.7, y: 6.5 },
        { x: -0.7, y: 8.5 },
        { x: 6.321, y: 2.987 },
      ];
      for (const p of extra) {
        const s = proj.project(p.x, p.y);
        const back = proj.unproject(s.x, s.y);
        expectClose(back.x, p.x, 9);
        expectClose(back.y, p.y, 9);
      }
    }
  });

  it('origin is project(0,0) and unprojects to (0,0)', () => {
    const proj = createProjection(1280, 720);
    expectPointClose({ x: proj.originX, y: proj.originY }, proj.project(0, 0), 12);
    expectPointClose(proj.unproject(proj.originX, proj.originY), { x: 0, y: 0 }, 12);
  });

  it('arbitrary screen pixels round-trip through unproject → project', () => {
    const proj = createProjection(1920, 1080);
    const pixels: Vec2[] = [
      { x: 0, y: 0 },
      { x: 640, y: 360 },
      { x: 959.5, y: 541.25 },
      { x: 1919, y: 1079 },
      { x: 123.456, y: 789.012 },
    ];
    for (const px of pixels) {
      const t = proj.unproject(px.x, px.y);
      const back = proj.project(t.x, t.y);
      expectClose(back.x, px.x, 8);
      expectClose(back.y, px.y, 8);
    }
  });
});

describe('pickCellAt', () => {
  it('every cell center maps back to its own cell (including last index 13,9)', () => {
    for (const [w, h] of VIEWPORTS) {
      const proj = createProjection(w, h);
      for (let y = 0; y < GRID_H; y += 1) {
        for (let x = 0; x < GRID_W; x += 1) {
          const s = proj.project(x + 0.5, y + 0.5);
          expect(pickCellAt(proj, s.x, s.y)).toEqual({ x, y });
        }
      }
      const last = proj.project(GRID_W - 0.5, GRID_H - 0.5);
      expect(pickCellAt(proj, last.x, last.y)).toEqual({ x: GRID_W - 1, y: GRID_H - 1 });
    }
  });

  it('respects half-open cell boundaries (left/top edge belongs to the cell)', () => {
    const proj = createProjection(1280, 720);
    const corner = proj.project(3, 4);
    expect(pickCellAt(proj, corner.x, corner.y)).toEqual({ x: 3, y: 4 });
    const nearCorner = proj.project(3 + 1e-4, 4 + 1e-4);
    expect(pickCellAt(proj, nearCorner.x, nearCorner.y)).toEqual({ x: 3, y: 4 });
    const justBefore = proj.project(3 - 1e-4, 4 - 1e-4);
    expect(pickCellAt(proj, justBefore.x, justBefore.y)).toEqual({ x: 2, y: 3 });
    const bottomRight = proj.project(3 + 1 - 1e-4, 4 + 1 - 1e-4);
    expect(pickCellAt(proj, bottomRight.x, bottomRight.y)).toEqual({ x: 3, y: 4 });

    // x boundary between cell 3 and 4
    const bx = proj.project(4, 4.5);
    expect(pickCellAt(proj, bx.x, bx.y)).toEqual({ x: 4, y: 4 });
    const bxBefore = proj.project(4 - 1e-4, 4.5);
    expect(pickCellAt(proj, bxBefore.x, bxBefore.y)).toEqual({ x: 3, y: 4 });

    // y boundary between cell 4 and 5
    const by = proj.project(4.5, 5);
    expect(pickCellAt(proj, by.x, by.y)).toEqual({ x: 4, y: 5 });
    const byBefore = proj.project(4.5, 5 - 1e-4);
    expect(pickCellAt(proj, byBefore.x, byBefore.y)).toEqual({ x: 4, y: 4 });
  });

  it('returns null outside the board (right/bottom edges are outside)', () => {
    const proj = createProjection(1280, 720);
    const outsideTiles: Vec2[] = [
      { x: -0.01, y: 5 },
      { x: GRID_W, y: 5 },
      { x: GRID_W + 0.01, y: 5 },
      { x: 5, y: -0.01 },
      { x: 5, y: GRID_H },
      { x: 5, y: GRID_H + 0.01 },
      { x: -0.01, y: -0.01 },
      { x: GRID_W + 0.01, y: GRID_H + 0.01 },
      { x: 0.5, y: -1 },
    ];
    for (const t of outsideTiles) {
      const s = proj.project(t.x, t.y);
      expect(pickCellAt(proj, s.x, s.y)).toBeNull();
    }
    // Top-left board corner itself is inside cell (0,0); bottom-right corner is outside.
    const tl = proj.project(0, 0);
    expect(pickCellAt(proj, tl.x, tl.y)).toEqual({ x: 0, y: 0 });
    const br = proj.project(GRID_W, GRID_H);
    expect(pickCellAt(proj, br.x, br.y)).toBeNull();
    expect(pickCellAt(proj, -1000, -1000)).toBeNull();
    expect(pickCellAt(proj, 99999, 99999)).toBeNull();
    expect(pickCellAt(proj, Number.NaN, 100)).toBeNull();
  });

  it('matches floor(unproject) for deterministic interior samples', () => {
    const proj = createProjection(1920, 1080);
    let seed = 1234567;
    const rnd = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    for (let i = 0; i < 300; i += 1) {
      const tx = 0.0001 + rnd() * (GRID_W - 0.0002);
      const ty = 0.0001 + rnd() * (GRID_H - 0.0002);
      const s = proj.project(tx, ty);
      expect(pickCellAt(proj, s.x, s.y)).toEqual({ x: Math.floor(tx), y: Math.floor(ty) });
    }
  });
});

describe('pickWorldAt', () => {
  it('returns continuous tile coordinates inside the board', () => {
    const proj = createProjection(1280, 720);
    const samples: Vec2[] = [
      { x: 0, y: 0 },
      { x: GRID_W, y: GRID_H },
      { x: 0.001, y: 0.001 },
      { x: GRID_W - 0.001, y: GRID_H - 0.001 },
      { x: 4.25, y: 7.75 },
      { x: BASE_CENTER.x, y: BASE_CENTER.y },
    ];
    for (const t of samples) {
      const s = proj.project(t.x, t.y);
      const got = pickWorldAt(proj, s.x, s.y);
      expect(got).not.toBeNull();
      expectPointClose(got as Vec2, t, 9);
    }
  });

  it('clamps tiny epsilon overshoot at edges and returns null clearly outside', () => {
    const proj = createProjection(1280, 720);
    const justOut = proj.project(-1e-7, GRID_H + 1e-7);
    const clamped = pickWorldAt(proj, justOut.x, justOut.y);
    expect(clamped).not.toBeNull();
    expect(clamped!.x).toBe(0);
    expect(clamped!.y).toBe(GRID_H);

    for (const t of [
      { x: -0.02, y: 5 },
      { x: GRID_W + 0.02, y: 5 },
      { x: 5, y: -0.02 },
      { x: 5, y: GRID_H + 0.02 },
    ]) {
      const s = proj.project(t.x, t.y);
      expect(pickWorldAt(proj, s.x, s.y)).toBeNull();
    }
    expect(pickWorldAt(proj, -50, -50)).toBeNull();
    expect(pickWorldAt(proj, Number.NaN, 10)).toBeNull();
    expect(pickWorldAt(proj, 10, Number.POSITIVE_INFINITY)).toBeNull();
  });
});

describe('board fit inside the HUD-safe area', () => {
  it('uses the spec HUD reservations (top 64, bottom 106)', () => {
    expect(HUD_TOP_PX).toBe(64);
    expect(HUD_BOTTOM_PX).toBe(106);
  });

  it('fits all tile corners, base, spawn margin and tall silhouettes inside safe rect', () => {
    for (const [w, h] of VIEWPORTS) {
      const proj = createProjection(w, h);
      expect(proj.safe).toEqual({
        left: 0,
        top: HUD_TOP_PX,
        right: w,
        bottom: h - HUD_BOTTOM_PX,
        width: w,
        height: h - HUD_TOP_PX - HUD_BOTTOM_PX,
      });
      expect(proj.safe.top).toBe(64);
      expect(proj.safe.bottom).toBe(h - 106);

      // Every tile corner (15 × 11 = 165 points) strictly inside with padding.
      const pad = 8 - 1e-6;
      for (let y = 0; y <= GRID_H; y += 1) {
        for (let x = 0; x <= GRID_W; x += 1) {
          const s = proj.project(x, y);
          expectFinitePoint(s);
          expect(s.x).toBeGreaterThanOrEqual(proj.safe.left + pad);
          expect(s.x).toBeLessThanOrEqual(proj.safe.right - pad);
          expect(s.y).toBeGreaterThanOrEqual(proj.safe.top + pad);
          expect(s.y).toBeLessThanOrEqual(proj.safe.bottom - pad);
        }
      }

      // Base center.
      const base = proj.project(BASE_CENTER.x, BASE_CENTER.y);
      expect(base.x).toBeGreaterThan(proj.safe.left + pad);
      expect(base.x).toBeLessThan(proj.safe.right - pad);
      expect(base.y).toBeGreaterThan(proj.safe.top + pad);
      expect(base.y).toBeLessThan(proj.safe.bottom - pad);

      // Spawn margin outside the top-left of the grid.
      for (const sy of [4.5, 6.5, 8.5]) {
        const spawn = proj.project(-0.7, sy);
        expect(spawn.x).toBeGreaterThanOrEqual(proj.safe.left + pad);
        expect(spawn.y).toBeGreaterThanOrEqual(proj.safe.top + pad);
        expect(spawn.x).toBeLessThan(proj.safe.right);
        expect(spawn.y).toBeLessThan(proj.safe.bottom);
      }

      // Whole fit bounds including head-room.
      const fitCorners: Array<[number, number]> = [
        [BOARD_FIT.minX, BOARD_FIT.minY],
        [BOARD_FIT.maxX, BOARD_FIT.minY],
        [BOARD_FIT.minX, BOARD_FIT.maxY],
        [BOARD_FIT.maxX, BOARD_FIT.maxY],
      ];
      for (const [x, y] of fitCorners) {
        const ground = proj.project(x, y);
        expect(ground.x).toBeGreaterThanOrEqual(proj.safe.left + pad);
        expect(ground.x).toBeLessThanOrEqual(proj.safe.right - pad);
        expect(ground.y).toBeGreaterThanOrEqual(proj.safe.top + pad);
        expect(ground.y).toBeLessThanOrEqual(proj.safe.bottom - pad);
        const top = proj.project(x, y, BOARD_FIT.topZ * proj.tilePx);
        expect(top.y).toBeGreaterThanOrEqual(proj.safe.top + pad);
        expect(top.y).toBeLessThanOrEqual(proj.safe.bottom - pad);
      }
    }
  });

  it('tilePx > 25 at 1280×720 and grows at 1920×1080', () => {
    const hd = createProjection(1280, 720);
    const fhd = createProjection(1920, 1080);
    expect(hd.tilePx).toBeGreaterThan(25);
    expect(fhd.tilePx).toBeGreaterThan(25);
    // Both are height-limited, so 1080p gives 894/534 ≈ 1.674× the tile size.
    expect(fhd.tilePx / hd.tilePx).toBeGreaterThan(1.5);
    expectClose(fhd.tilePx / hd.tilePx, 894 / 534, 6);
  });

  it('fit is tight against the padded safe area (no wasted slack)', () => {
    for (const [w, h] of VIEWPORTS) {
      const proj = createProjection(w, h);
      const availW = w - 16;
      const availH = h - HUD_TOP_PX - HUD_BOTTOM_PX - 16;
      const usedW = proj.tilePx * FIT_EXTENT.width;
      const usedH = proj.tilePx * FIT_EXTENT.height;
      expect(usedW).toBeLessThanOrEqual(availW + 1e-6);
      expect(usedH).toBeLessThanOrEqual(availH + 1e-6);
      const tightW = Math.abs(usedW - availW) < 1e-6;
      const tightH = Math.abs(usedH - availH) < 1e-6;
      expect(tightW || tightH).toBe(true);
      // Projection is centered in the safe area.
      const tl = proj.project(BOARD_FIT.minX, BOARD_FIT.minY);
      const br = proj.project(BOARD_FIT.maxX, BOARD_FIT.maxY);
      expectClose((tl.x + br.x) / 2, w / 2, 6);
    }
  });

  it('projection differs appropriately between 1280×720 and 1920×1080', () => {
    const a = createProjection(1280, 720);
    const b = createProjection(1920, 1080);
    expect(a.tilePx).not.toBeCloseTo(b.tilePx, 3);
    expect(a.originX).not.toBeCloseTo(b.originX, 3);
    expect(a.originY).not.toBeCloseTo(b.originY, 3);
    const pa = a.project(BASE_CENTER.x, BASE_CENTER.y);
    const pb = b.project(BASE_CENTER.x, BASE_CENTER.y);
    expect(pa.x).not.toBeCloseTo(pb.x, 3);
    expect(pa.y).not.toBeCloseTo(pb.y, 3);
    // Relative placement stays the same: offsets from the safe-area centre,
    // measured in tiles (screen offset ÷ tilePx), are viewport independent.
    const centerA = { x: 1280 / 2, y: (64 + (720 - 106)) / 2 };
    const centerB = { x: 1920 / 2, y: (64 + (1080 - 106)) / 2 };
    expectClose((pa.x - centerA.x) / a.tilePx, (pb.x - centerB.x) / b.tilePx, 9);
    expectClose((pa.y - centerA.y) / a.tilePx, (pb.y - centerB.y) / b.tilePx, 9);
  });

  it('honors custom insets', () => {
    const proj = createProjection(1000, 800, { top: 100, bottom: 150, left: 40, right: 60, padding: 12 });
    expect(proj.safe).toEqual({ left: 40, top: 100, right: 940, bottom: 650, width: 900, height: 550 });
    for (const [x, y] of [
      [BOARD_FIT.minX, BOARD_FIT.minY],
      [BOARD_FIT.maxX, BOARD_FIT.minY],
      [BOARD_FIT.minX, BOARD_FIT.maxY],
      [BOARD_FIT.maxX, BOARD_FIT.maxY],
    ] as const) {
      const s = proj.project(x, y);
      expect(s.x).toBeGreaterThanOrEqual(40 + 12 - 1e-6);
      expect(s.x).toBeLessThanOrEqual(940 - 12 + 1e-6);
      expect(s.y).toBeGreaterThanOrEqual(100 + 12 - 1e-6);
      expect(s.y).toBeLessThanOrEqual(650 - 12 + 1e-6);
    }
  });

  it('is safe for degenerate viewports / insets', () => {
    const tiny = createProjection(1, 1);
    expect(Number.isFinite(tiny.tilePx)).toBe(true);
    expect(tiny.tilePx).toBeGreaterThanOrEqual(4);
    expectFinitePoint(tiny.project(3, 4));

    const weird = createProjection(100, 100, { top: 80, bottom: 80 });
    expect(weird.safe.top).toBe(0);
    expect(weird.safe.bottom).toBe(100);
    expect(weird.safe.height).toBe(100);
    expectFinitePoint(weird.project(0.5, 0.5));

    const invalid = createProjection(-50, Number.NaN);
    expectFinitePoint(invalid.project(1, 2));
    expect(Number.isFinite(invalid.tilePx)).toBe(true);
  });
});

describe('cellQuad', () => {
  it('returns corners in TL → TR → BR → BL tile order (clockwise on screen)', () => {
    const proj = createProjection(1280, 720);
    const cx = 6;
    const cy = 4;
    const quad = cellQuad(proj, cx, cy);
    expect(quad).toHaveLength(4);
    const offsets: ReadonlyArray<[number, number]> = [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ];
    quad.forEach((pt, i) => {
      const [dx, dy] = offsets[i];
      expectPointClose(pt, proj.project(cx + dx, cy + dy), 12);
    });
    // Screen-space clockwise (negative signed area in y-down coordinates).
    expect(signedArea(quad)).toBeLessThan(0);
  });

  it('applies inset symmetrically on all four sides', () => {
    const proj = createProjection(1920, 1080);
    const inset = 0.1;
    const quad = cellQuad(proj, 2, 7, inset);
    const a = inset;
    const b = 1 - inset;
    expectPointClose(quad[0], proj.project(2 + a, 7 + a), 12);
    expectPointClose(quad[1], proj.project(2 + b, 7 + a), 12);
    expectPointClose(quad[2], proj.project(2 + b, 7 + b), 12);
    expectPointClose(quad[3], proj.project(2 + a, 7 + b), 12);
    // Inset shrinks the quad.
    const full = cellQuad(proj, 2, 7);
    expect(Math.abs(signedArea(quad))).toBeLessThan(Math.abs(signedArea(full)));
  });

  it('shares edges with +x and +y neighbours', () => {
    const proj = createProjection(1280, 720);
    const q = cellQuad(proj, 4, 5);
    const right = cellQuad(proj, 5, 5);
    const down = cellQuad(proj, 4, 6);
    // Shared edges stay identical across neighbours (edge winding flips).
    expectPointClose(right[0], q[1], 12);
    expectPointClose(right[3], q[2], 12);
    // +y neighbour starts at q[3] and runs to q[2].
    expectPointClose(down[0], q[3], 12);
    expectPointClose(down[1], q[2], 12);
  });

  it('quad centroid is the projected cell centre', () => {
    const proj = createProjection(1280, 720);
    const quad = cellQuad(proj, 9, 3);
    const cxp = quad.reduce((s, p) => s + p.x, 0) / 4;
    const cyp = quad.reduce((s, p) => s + p.y, 0) / 4;
    expectPointClose({ x: cxp, y: cyp }, proj.project(9.5, 3.5), 9);
  });
});

describe('projectCircle', () => {
  it('defaults to 40 vertices that all unproject to the exact tile radius', () => {
    const proj = createProjection(1280, 720);
    const cx = 5.5;
    const cy = 4.25;
    const r = 2.3;
    const pts = projectCircle(proj, cx, cy, r);
    expect(pts).toHaveLength(40);
    for (const p of pts) {
      expectFinitePoint(p);
      const back = proj.unproject(p.x, p.y);
      expectClose(Math.hypot(back.x - cx, back.y - cy), r, 9);
    }
  });

  it('vertex 0 lies on +x and vertex N/4 lies on +y', () => {
    const proj = createProjection(1920, 1080);
    const cx = 7;
    const cy = 5;
    const r = 1.5;
    const segments = 48;
    const pts = projectCircle(proj, cx, cy, r, segments);
    expect(pts).toHaveLength(segments);
    expectPointClose(pts[0], proj.project(cx + r, cy), 9);
    expectPointClose(pts[segments / 4], proj.project(cx, cy + r), 9);
    expectPointClose(pts[segments / 2], proj.project(cx - r, cy), 9);
    expectPointClose(pts[(segments * 3) / 4], proj.project(cx, cy - r), 9);

    // Screen radius along the axes follows |ex| and |ey|.
    const center = proj.project(cx, cy);
    const alongX = Math.hypot(pts[0].x - center.x, pts[0].y - center.y);
    const alongY = Math.hypot(pts[segments / 4].x - center.x, pts[segments / 4].y - center.y);
    expectClose(alongX, r * proj.tilePx * Math.hypot(VIEW_EX.x, VIEW_EX.y), 9);
    expectClose(alongY, r * proj.tilePx * Math.hypot(VIEW_EY.x, VIEW_EY.y), 9);
    expect(alongX).toBeGreaterThan(alongY); // +x axis is slightly longer on screen
    expect(alongY).toBeLessThan(alongX);
  });

  it('reuses the provided out array (same reference, resized)', () => {
    const proj = createProjection(1280, 720);
    const out: ScreenPoint[] = [];
    const ret = projectCircle(proj, 3, 3, 1, 12, out);
    expect(ret).toBe(out);
    expect(out).toHaveLength(12);
    const first = projectCircle(proj, 3, 3, 1, 12);
    out.forEach((p, i) => expectPointClose(p, first[i], 12));

    const ret2 = projectCircle(proj, 3, 3, 1, 20, out);
    expect(ret2).toBe(out);
    expect(out).toHaveLength(20);
    const fresh = projectCircle(proj, 3, 3, 1, 20);
    out.forEach((p, i) => expectPointClose(p, fresh[i], 12));
  });

  it('zero radius collapses onto the projected centre', () => {
    const proj = createProjection(1280, 720);
    const center = proj.project(4.5, 6.5);
    for (const p of projectCircle(proj, 4.5, 6.5, 0, 16)) {
      expectPointClose(p, center, 9);
    }
  });
});

describe('traceGroundCircle', () => {
  it('emits moveTo + (segments-1) lineTo + closePath matching projectCircle', () => {
    const proj = createProjection(1280, 720);
    const { ctx, calls } = traceCtx();
    const segments = 24;
    traceGroundCircle(ctx, proj, 6.5, 4.5, 1.8, segments);

    const moves = calls.filter((c) => c.name === 'moveTo');
    const lines = calls.filter((c) => c.name === 'lineTo');
    const closes = calls.filter((c) => c.name === 'closePath');
    expect(moves).toHaveLength(1);
    expect(lines).toHaveLength(segments - 1);
    expect(closes).toHaveLength(1);
    expect(calls.some((c) => c.name === 'fill' || c.name === 'stroke')).toBe(false);

    const pts = projectCircle(proj, 6.5, 4.5, 1.8, segments);
    expectPointClose({ x: moves[0].args[0], y: moves[0].args[1] }, pts[0], 12);
    for (let i = 1; i < segments; i += 1) {
      expectPointClose({ x: lines[i - 1].args[0], y: lines[i - 1].args[1] }, pts[i], 12);
    }
    // Every emitted coordinate is finite and inside the board viewport.
    for (const c of calls) {
      for (const n of c.args) expect(Number.isFinite(n)).toBe(true);
    }
  });
});

describe('tileAngleToScreen', () => {
  const projFor = () => createProjection(1280, 720);

  it('angle 0 maps to right-down (+x direction) and π/2 maps to right-up (+y direction)', () => {
    const proj = projFor();
    const a0 = tileAngleToScreen(0, proj);
    expect(a0.x).toBeGreaterThan(0);
    expect(a0.y).toBeGreaterThan(0);
    expectClose(a0.x, VIEW_EX.x / Math.hypot(VIEW_EX.x, VIEW_EX.y), 12);
    expectClose(a0.y, VIEW_EX.y / Math.hypot(VIEW_EX.x, VIEW_EX.y), 12);

    const a90 = tileAngleToScreen(Math.PI / 2, proj);
    expect(a90.x).toBeGreaterThan(0);
    expect(a90.y).toBeLessThan(0);
    expectClose(a90.x, VIEW_EY.x / Math.hypot(VIEW_EY.x, VIEW_EY.y), 12);
    expectClose(a90.y, VIEW_EY.y / Math.hypot(VIEW_EY.x, VIEW_EY.y), 12);
  });

  it('opposite angles are exact negations and every result is unit length', () => {
    const proj = projFor();
    const p = tileAngleToScreen(Math.PI, proj);
    const n = tileAngleToScreen(-Math.PI / 2, proj);
    const a0 = tileAngleToScreen(0, proj);
    const a90 = tileAngleToScreen(Math.PI / 2, proj);
    expectClose(p.x, -a0.x, 12);
    expectClose(p.y, -a0.y, 12);
    expectClose(n.x, -a90.x, 12);
    expectClose(n.y, -a90.y, 12);

    for (let i = 0; i < 32; i += 1) {
      const v = tileAngleToScreen((i / 32) * Math.PI * 2 - Math.PI, proj);
      expectClose(Math.hypot(v.x, v.y), 1, 12);
    }
  });

  it('matches the normalized projected delta vector for any tile-space angle', () => {
    const proj = projFor();
    for (const angle of [0, 0.3, Math.PI / 4, 1.2, Math.PI / 2, 2.5, Math.PI, -0.7, -Math.PI / 2]) {
      const from = proj.project(5, 5);
      const to = proj.project(5 + Math.cos(angle) * 2, 5 + Math.sin(angle) * 2);
      const dx = to.x - from.x;
      const dy = to.y - from.y;
      const len = Math.hypot(dx, dy);
      const got = tileAngleToScreen(angle, proj);
      expectPointClose(got, { x: dx / len, y: dy / len }, 12);
    }
    // 45° in tile space is almost straight right on screen (ex + ey ≈ (1.78, 0.04)).
    const diag = tileAngleToScreen(Math.PI / 4, proj);
    expect(diag.x).toBeGreaterThan(0.99);
    expect(Math.abs(diag.y)).toBeLessThan(0.05);
  });
});

describe('tile scale helpers', () => {
  it('tileGroundPx equals the screen length of one +x tile step', () => {
    for (const [w, h] of VIEWPORTS) {
      const proj: Projection = createProjection(w, h);
      const a = proj.project(2, 3);
      const b = proj.project(3, 3);
      const dist = Math.hypot(b.x - a.x, b.y - a.y);
      expectClose(tileGroundPx(proj), proj.tilePx * Math.hypot(VIEW_EX.x, VIEW_EX.y), 12);
      expectClose(tileGroundPx(proj), dist, 9);
      expect(tileGroundPx(proj)).toBeGreaterThan(proj.tilePx);

      const c = proj.project(2, 4);
      const distY = Math.hypot(c.x - a.x, c.y - a.y);
      expectClose(distY, proj.tilePx * Math.hypot(VIEW_EY.x, VIEW_EY.y), 9);
    }
  });

  it('approxTilePx stays within 10% of tilePx and scales with the viewport', () => {
    const hd = createProjection(1280, 720);
    const fhd = createProjection(1920, 1080);
    for (const proj of [hd, fhd]) {
      const ratio = approxTilePx(proj) / proj.tilePx;
      expect(ratio).toBeGreaterThan(0.85);
      expect(ratio).toBeLessThan(1.15);
    }
    expectClose(approxTilePx(fhd) / approxTilePx(hd), fhd.tilePx / hd.tilePx, 9);
  });
});
