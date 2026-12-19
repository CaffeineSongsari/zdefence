import { describe, expect, it } from 'vitest';
import { BASE_CENTER, GRID_H, GRID_W } from '../../src/game/config';
import { MAP_ENTRANCES, TILE_MAP, TOWER_PADS, getTileKind } from '../../src/game/map';
import { createProjection, type Projection } from '../../src/render/projection';
import {
  AMBIENT_MAX,
  TerrainRenderer,
  ambientAnchors,
  boardPolygon,
  countTileKinds,
  entryEdgeCells,
  entryMarkers,
  rectPolygon,
  terrainBaseAnchor,
  tilePolygon,
} from '../../src/render/terrain';

/* ------------------------------------------------------------------ */
/* Minimal DOM-free fake 2D context + canvas                            */
/* ------------------------------------------------------------------ */

class FakeGradient {
  stops: Array<[number, string]> = [];
  addColorStop(offset: number, color: string): void {
    this.stops.push([offset, color]);
  }
}

class FakeCtx {
  private stack: Array<{ props: Record<string, unknown>; dash: number[] }> = [];
  private props: Record<string, unknown> = {
    fillStyle: '#000000',
    strokeStyle: '#000000',
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    font: '10px sans-serif',
    textAlign: 'start',
    textBaseline: 'alphabetic',
  };
  private dash: number[] = [];

  calls = 0;
  fills = 0;
  strokes = 0;
  textCalls = 0;
  rectCalls = 0;
  fillRectCalls = 0;
  fillRectSizes: Array<[number, number]> = [];
  radialGradientCalls = 0;
  linearGradientCalls = 0;
  ellipseCalls = 0;
  drawImageCalls: unknown[][] = [];
  nonFinite = 0;
  hash = 0x811c9dc5;
  filterWrites = 0;
  shadowBlurWrites = 0;
  log: string[] | null = null;
  maxSaveDepth = 0;
  firstNonFinite: string | null = null;

  get saveDepth(): number {
    return this.stack.length;
  }
  get balanced(): boolean {
    return this.stack.length === 0;
  }
  get alpha(): number {
    return this.props.globalAlpha as number;
  }

  /** Reset accumulated counters/hash (keeps current props/dash). */
  resetStats(): void {
    this.calls = 0;
    this.fills = 0;
    this.strokes = 0;
    this.textCalls = 0;
    this.rectCalls = 0;
    this.fillRectCalls = 0;
    this.fillRectSizes = [];
    this.radialGradientCalls = 0;
    this.linearGradientCalls = 0;
    this.ellipseCalls = 0;
    this.nonFinite = 0;
    this.firstNonFinite = null;
    this.hash = 0x811c9dc5;
  }

  startLog(): void {
    this.log = [];
  }
  stopLog(): string[] {
    const out = this.log ?? [];
    this.log = null;
    return out;
  }

  private mixNum(v: number): void {
    const n = Number.isFinite(v) ? Math.round(v * 64) | 0 : 0x7fffffff;
    this.hash = Math.imul(this.hash ^ n, 0x01000193) >>> 0;
  }
  private mixStr(s: string): void {
    let h = this.hash;
    for (let i = 0; i < s.length; i += 1) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
    this.hash = h;
  }
  private rec(name: string, args?: readonly unknown[], text?: string): void {
    this.calls += 1;
    this.mixStr(name);
    if (args) {
      for (let i = 0; i < args.length; i += 1) {
        const a = args[i];
        if (typeof a === 'number') {
          if (!Number.isFinite(a)) {
            this.nonFinite += 1;
            if (!this.firstNonFinite) this.firstNonFinite = `${name}(${args.join(',')})`;
            this.mixNum(0x7fffffff);
          } else {
            this.mixNum(a);
          }
        } else if (typeof a === 'string') {
          this.mixStr(a);
        } else {
          this.mixStr(typeof a);
        }
      }
    }
    if (text !== undefined) this.mixStr(text);
    if (this.log) this.log.push(text !== undefined ? `${name}|${text}|${(args ?? []).map(String).join(',')}` : `${name}|${(args ?? []).map(String).join(',')}`);
  }

  save(): void {
    this.stack.push({ props: { ...this.props }, dash: [...this.dash] });
    if (this.stack.length > this.maxSaveDepth) this.maxSaveDepth = this.stack.length;
    this.rec('save');
  }
  restore(): void {
    const top = this.stack.pop();
    if (top) {
      this.props = top.props;
      this.dash = top.dash;
    }
    this.rec('restore');
  }
  translate(x: number, y: number): void {
    this.rec('translate', [x, y]);
  }
  rotate(a: number): void {
    this.rec('rotate', [a]);
  }
  scale(x: number, y: number): void {
    this.rec('scale', [x, y]);
  }
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void {
    this.rec('setTransform', [a, b, c, d, e, f]);
  }
  transform(a: number, b: number, c: number, d: number, e: number, f: number): void {
    this.rec('transform', [a, b, c, d, e, f]);
  }
  resetTransform(): void {
    this.rec('resetTransform');
  }
  beginPath(): void {
    this.rec('beginPath');
  }
  closePath(): void {
    this.rec('closePath');
  }
  moveTo(x: number, y: number): void {
    this.rec('moveTo', [x, y]);
  }
  lineTo(x: number, y: number): void {
    this.rec('lineTo', [x, y]);
  }
  quadraticCurveTo(a: number, b: number, c: number, d: number): void {
    this.rec('quadraticCurveTo', [a, b, c, d]);
  }
  bezierCurveTo(a: number, b: number, c: number, d: number, e: number, f: number): void {
    this.rec('bezierCurveTo', [a, b, c, d, e, f]);
  }
  arc(x: number, y: number, r: number, s: number, e: number, ccw?: boolean): void {
    this.rec('arc', [x, y, r, s, e, ccw]);
  }
  ellipse(x: number, y: number, rx: number, ry: number, rot: number, s: number, e: number, ccw?: boolean): void {
    this.ellipseCalls += 1;
    this.rec('ellipse', [x, y, rx, ry, rot, s, e, ccw]);
  }
  rect(x: number, y: number, w: number, h: number): void {
    this.rectCalls += 1;
    this.rec('rect', [x, y, w, h]);
  }
  fill(): void {
    this.fills += 1;
    this.rec('fill');
  }
  stroke(): void {
    this.strokes += 1;
    this.rec('stroke');
  }
  fillRect(x: number, y: number, w: number, h: number): void {
    this.fillRectCalls += 1;
    this.fillRectSizes.push([w, h]);
    this.rec('fillRect', [x, y, w, h]);
  }
  strokeRect(x: number, y: number, w: number, h: number): void {
    this.rec('strokeRect', [x, y, w, h]);
  }
  clearRect(x: number, y: number, w: number, h: number): void {
    this.rec('clearRect', [x, y, w, h]);
  }
  clip(): void {
    this.rec('clip');
  }
  setLineDash(segments: number[]): void {
    this.dash = [...segments];
    this.rec('setLineDash', segments);
  }
  getLineDash(): number[] {
    return [...this.dash];
  }
  fillText(text: string, x: number, y: number): void {
    this.textCalls += 1;
    this.rec('fillText', [x, y], text);
  }
  strokeText(text: string, x: number, y: number): void {
    this.rec('strokeText', [x, y], text);
  }
  measureText(text: string): { width: number } {
    return { width: text.length * 6 };
  }
  createLinearGradient(x0: number, y0: number, x1: number, y1: number): FakeGradient {
    this.linearGradientCalls += 1;
    this.rec('createLinearGradient', [x0, y0, x1, y1]);
    return new FakeGradient();
  }
  createRadialGradient(x0: number, y0: number, r0: number, x1: number, y1: number, r1: number): FakeGradient {
    this.radialGradientCalls += 1;
    this.rec('createRadialGradient', [x0, y0, r0, x1, y1, r1]);
    return new FakeGradient();
  }
  drawImage(...args: unknown[]): void {
    this.drawImageCalls.push(args);
    this.rec('drawImage');
  }

  private setProp(name: string, v: unknown): void {
    this.props[name] = v;
    this.rec(`set:${name}`, [typeof v === 'number' ? v : 0]);
    if (typeof v === 'string') this.mixStr(v);
    if (this.log) this.log.push(`set:${name}=${String(v)}`);
    if (name === 'fillStyle' || name === 'strokeStyle') {
      if (v && typeof v === 'object') this.mixStr('gradient');
    }
  }
  get fillStyle(): unknown {
    return this.props.fillStyle;
  }
  set fillStyle(v: unknown) {
    this.setProp('fillStyle', v);
  }
  get strokeStyle(): unknown {
    return this.props.strokeStyle;
  }
  set strokeStyle(v: unknown) {
    this.setProp('strokeStyle', v);
  }
  get lineWidth(): number {
    return this.props.lineWidth as number;
  }
  set lineWidth(v: number) {
    this.setProp('lineWidth', v);
  }
  get lineCap(): unknown {
    return this.props.lineCap;
  }
  set lineCap(v: unknown) {
    this.setProp('lineCap', v);
  }
  get lineJoin(): unknown {
    return this.props.lineJoin;
  }
  set lineJoin(v: unknown) {
    this.setProp('lineJoin', v);
  }
  get globalAlpha(): number {
    return this.props.globalAlpha as number;
  }
  set globalAlpha(v: number) {
    this.setProp('globalAlpha', v);
  }
  get globalCompositeOperation(): unknown {
    return this.props.globalCompositeOperation;
  }
  set globalCompositeOperation(v: unknown) {
    this.setProp('globalCompositeOperation', v);
  }
  get font(): unknown {
    return this.props.font;
  }
  set font(v: unknown) {
    this.setProp('font', v);
  }
  get textAlign(): unknown {
    return this.props.textAlign;
  }
  set textAlign(v: unknown) {
    this.setProp('textAlign', v);
  }
  get textBaseline(): unknown {
    return this.props.textBaseline;
  }
  set textBaseline(v: unknown) {
    this.setProp('textBaseline', v);
  }
  get filter(): unknown {
    return 'none';
  }
  set filter(_v: unknown) {
    this.filterWrites += 1;
  }
  get shadowBlur(): number {
    return 0;
  }
  set shadowBlur(_v: number) {
    this.shadowBlurWrites += 1;
  }
}

function asCtx(fake: FakeCtx): CanvasRenderingContext2D {
  return fake as unknown as CanvasRenderingContext2D;
}

function makeFakeCanvas(fakeCtx: FakeCtx | null): HTMLCanvasElement {
  const canvas = {
    width: 0,
    height: 0,
    getContext: (kind: string) => (kind === '2d' && fakeCtx ? asCtx(fakeCtx) : null),
  };
  return canvas as unknown as HTMLCanvasElement;
}

function polygonArea(pts: ReadonlyArray<{ x: number; y: number }>): number {
  let a = 0;
  for (let i = 0; i < pts.length; i += 1) {
    const p = pts[i];
    const q = pts[(i + 1) % pts.length];
    a += p.x * q.y - q.x * p.y;
  }
  return Math.abs(a) / 2;
}

function insideRect(
  p: { x: number; y: number },
  r: { left: number; top: number; right: number; bottom: number },
): boolean {
  return p.x >= r.left - 1e-6 && p.x <= r.right + 1e-6 && p.y >= r.top - 1e-6 && p.y <= r.bottom + 1e-6;
}

const proj1280 = createProjection(1280, 720);
const proj1920 = createProjection(1920, 1080);

/* ------------------------------------------------------------------ */
/* Map-derived helper contracts                                         */
/* ------------------------------------------------------------------ */

describe('terrain map-derived helpers', () => {
  it('tile kinds sum to GRID_W*GRID_H and counts match the live map', () => {
    const counts = countTileKinds();
    const manual = { road: 0, protected: 0, pad: 0, base: 0, blocked: 0 };
    for (let y = 0; y < GRID_H; y += 1) {
      for (let x = 0; x < GRID_W; x += 1) manual[getTileKind(x, y)] += 1;
    }
    expect(counts).toEqual(manual);
    expect(counts.road + counts.protected + counts.pad + counts.base + counts.blocked).toBe(GRID_W * GRID_H);
    expect(TILE_MAP).toHaveLength(GRID_H);
    for (const row of TILE_MAP) expect(row.length).toBe(GRID_W);
  });

  it('TOWER_PADS has 10 entries derived from pad cells with matching indexes and centres', () => {
    const counts = countTileKinds();
    expect(TOWER_PADS).toHaveLength(10);
    expect(counts.pad).toBe(TOWER_PADS.length);
    TOWER_PADS.forEach((pad, i) => {
      expect(pad.index).toBe(i);
      expect(getTileKind(pad.cell.x, pad.cell.y)).toBe('pad');
      expect(pad.x).toBe(pad.cell.x + 0.5);
      expect(pad.y).toBe(pad.cell.y + 0.5);
    });
  });

  it('entryEdgeCells / entryMarkers return exactly the 3 MAP_ENTRANCES (unchanged contract)', () => {
    const cells = entryEdgeCells();
    expect(cells).toEqual([
      { x: 5, y: 0 },
      { x: 0, y: 1 },
      { x: 0, y: 4 },
    ]);
    expect(cells).toEqual(MAP_ENTRANCES.map((e) => ({ x: e.entry.x, y: e.entry.y })));
    const markers = entryMarkers();
    expect(markers).toHaveLength(3);
    expect(markers.map((m) => m.entry)).toEqual(cells);
    const board = boardPolygon(proj1280);
    for (const m of markers) {
      expect(getTileKind(m.entry.x, m.entry.y) === 'road' || getTileKind(m.entry.x, m.entry.y) === 'protected').toBe(true);
      // center clamped inside the entry cell (visible board edge)
      expect(m.center.x).toBeGreaterThanOrEqual(m.entry.x);
      expect(m.center.x).toBeLessThanOrEqual(m.entry.x + 1);
      expect(m.center.y).toBeGreaterThanOrEqual(m.entry.y);
      expect(m.center.y).toBeLessThanOrEqual(m.entry.y + 1);
      // unit direction from spawn toward the entry cell centre (points into the board)
      expect(Math.hypot(m.dir.x, m.dir.y)).toBeCloseTo(1, 6);
      const ec = { x: m.entry.x + 0.5, y: m.entry.y + 0.5 };
      expect(m.center.x).toBeCloseTo(ec.x - m.dir.x * 0.42, 6);
      expect(m.center.y).toBeCloseTo(ec.y - m.dir.y * 0.42, 6);
      const tx = ec.x - m.spawn.x;
      const ty = ec.y - m.spawn.y;
      expect((tx * m.dir.x + ty * m.dir.y) / Math.hypot(tx, ty)).toBeGreaterThan(0.999);
      for (const proj of [proj1280, proj1920]) {
        const p = proj.project(m.center.x, m.center.y, 0);
        expect(insideRect(p, proj.safe)).toBe(true);
      }
      expect(polygonArea(board)).toBeGreaterThan(0);
    }
    expect(markers[0].dir.x).toBeCloseTo(0, 6);
    expect(markers[0].dir.y).toBeCloseTo(1, 6);
  });

  it('boardPolygon projects the full board inside the safe rect at 720p & 1080p', () => {
    for (const proj of [proj1280, proj1920]) {
      const board = boardPolygon(proj);
      expect(board).toHaveLength(4);
      expect(board[0]).toEqual(proj.project(0, 0));
      expect(board[1]).toEqual(proj.project(GRID_W, 0));
      expect(board[2]).toEqual(proj.project(GRID_W, GRID_H));
      expect(board[3]).toEqual(proj.project(0, GRID_H));
      for (const c of board) expect(insideRect(c, proj.safe)).toBe(true);
      // the whole convex quad lies inside the safe rect (all corners inside => hull inside)
      const safe = proj.safe;
      expect(Math.min(...board.map((p) => p.x))).toBeGreaterThanOrEqual(safe.left);
      expect(Math.max(...board.map((p) => p.x))).toBeLessThanOrEqual(safe.right);
      expect(Math.min(...board.map((p) => p.y))).toBeGreaterThanOrEqual(safe.top);
      expect(Math.max(...board.map((p) => p.y))).toBeLessThanOrEqual(safe.bottom);
    }
  });

  it('rectPolygon / tilePolygon / terrainBaseAnchor keep their helper math', () => {
    const quad = tilePolygon(proj1280, 3, 4, 0);
    expect(quad).toHaveLength(4);
    expect(quad[0]).toEqual(proj1280.project(3, 4));
    expect(quad[2]).toEqual(proj1280.project(4, 4 + 1));
    const inset = tilePolygon(proj1280, 3, 4, 0.1);
    expect(polygonArea(inset)).toBeLessThan(polygonArea(quad));
    expect(polygonArea(inset)).toBeGreaterThan(0);
    const rect = rectPolygon(proj1280, -1, -1, 2, 3);
    expect(rect[0]).toEqual(proj1280.project(-1, -1));
    expect(rect[2]).toEqual(proj1280.project(2, 3));
    const a = terrainBaseAnchor(proj1280);
    const expected = proj1280.project(BASE_CENTER.x, BASE_CENTER.y, 0);
    expect(a.x).toBeCloseTo(expected.x, 6);
    expect(a.y).toBeCloseTo(expected.y, 6);
  });
});

/* ------------------------------------------------------------------ */
/* TerrainRenderer cache + ambient                                      */
/* ------------------------------------------------------------------ */

describe('TerrainRenderer', () => {
  it('rebuilds a full static cache (dpr clamped ≤ 2) with balanced saves and no filter/shadowBlur', () => {
    const cacheCtx = new FakeCtx();
    const canvas = makeFakeCanvas(cacheCtx);
    const terrain = new TerrainRenderer(() => canvas);
    terrain.rebuild(proj1920, 1920, 1080, 3);
    expect(terrain.cacheSize).toMatchObject({ width: 3840, height: 2160, cssW: 1920, cssH: 1080, ready: true });
    expect(canvas.width).toBe(3840);
    expect(canvas.height).toBe(2160);
    expect(cacheCtx.balanced).toBe(true);
    expect(cacheCtx.nonFinite).toBe(0);
    // filled with terrain detail (polygons + soft blobs + particles)
    expect(cacheCtx.calls).toBeGreaterThan(1500);
    expect(cacheCtx.fills).toBeGreaterThan(400);
    expect(cacheCtx.strokes).toBeGreaterThan(120);
    expect(cacheCtx.radialGradientCalls).toBeGreaterThan(20);
    // per-pad micro-stencil 'P0'..'P9' only — no big numbered pads
    expect(cacheCtx.textCalls).toBe(TOWER_PADS.length);
    // no ctx.filter / shadowBlur usage
    expect(cacheCtx.filterWrites).toBe(0);
    expect(cacheCtx.shadowBlurWrites).toBe(0);
    // globalAlpha restored after paint
    expect(cacheCtx.alpha).toBe(1);
  });

  it('bakes no film grain and no full-screen vignette pass (FB-18 persists)', () => {
    for (const [proj, w, h] of [
      [proj1280, 1280, 720],
      [proj1920, 1920, 1080],
    ] as const) {
      const cacheCtx = new FakeCtx();
      const terrain = new TerrainRenderer(() => makeFakeCanvas(cacheCtx));
      terrain.rebuild(proj, w, h, 1);
      // old grain was a batched path of ctx.rect() speckles → must be zero
      expect(cacheCtx.rectCalls).toBe(0);
      // full-screen fillRect passes only (backdrop gradients); no tiny grain rects
      expect(cacheCtx.fillRectCalls).toBeGreaterThanOrEqual(1);
      expect(cacheCtx.fillRectCalls).toBeLessThanOrEqual(4);
      for (const [fw, fh] of cacheCtx.fillRectSizes) {
        expect(fw).toBeGreaterThanOrEqual(w * 0.999);
        expect(fh).toBeGreaterThanOrEqual(h * 0.999);
      }
      // soft radial blooms (scorch/soot/smoke puffs) are allowed but bounded — no per-pixel pass
      expect(cacheCtx.radialGradientCalls).toBeGreaterThan(20);
      expect(cacheCtx.radialGradientCalls).toBeLessThan(700);
    }
  });

  it('is deterministic (seeded cache, never calls Math.random)', () => {
    const origRandom = Math.random;
    Math.random = () => {
      throw new Error('Math.random must not be used by terrain');
    };
    try {
      const a = new FakeCtx();
      const b = new FakeCtx();
      const t1 = new TerrainRenderer(() => makeFakeCanvas(a));
      const t2 = new TerrainRenderer(() => makeFakeCanvas(b));
      expect(() => t1.rebuild(proj1280, 1280, 720, 1)).not.toThrow();
      expect(() => t2.rebuild(proj1280, 1280, 720, 1)).not.toThrow();
      expect(a.calls).toBe(b.calls);
      expect(a.calls).toBeGreaterThan(1500);
      expect(a.hash).toBe(b.hash);
      expect(a.fills).toBe(b.fills);
      expect(a.strokes).toBe(b.strokes);
      expect(a.radialGradientCalls).toBe(b.radialGradientCalls);
      // rebuilding again on the same instance reproduces the same cache
      const beforeHash = a.hash;
      const beforeCalls = a.calls;
      a.resetStats();
      t1.rebuild(proj1280, 1280, 720, 1);
      expect(a.hash).toBe(beforeHash);
      expect(a.calls).toBe(beforeCalls);
    } finally {
      Math.random = origRandom;
    }
  });

  it('draw() blits the cache with a single drawImage and is a no-op before rebuild / after dispose', () => {
    const cacheCtx = new FakeCtx();
    const canvas = makeFakeCanvas(cacheCtx);
    const terrain = new TerrainRenderer(() => canvas);
    const out = new FakeCtx();
    terrain.draw(asCtx(out));
    expect(out.drawImageCalls).toHaveLength(0);

    terrain.rebuild(proj1280, 1280, 720, 2);
    expect(terrain.cacheSize).toMatchObject({ width: 2560, height: 1440, ready: true });
    terrain.draw(asCtx(out));
    expect(out.drawImageCalls).toHaveLength(1);
    expect(out.drawImageCalls[0]).toEqual([canvas, 0, 0, 1280, 720]);

    terrain.reset();
    const out2 = new FakeCtx();
    terrain.draw(asCtx(out2));
    expect(out2.drawImageCalls).toHaveLength(0);

    terrain.rebuild(proj1280, 1280, 720, 1);
    terrain.dispose();
    const out3 = new FakeCtx();
    terrain.draw(asCtx(out3));
    expect(out3.drawImageCalls).toHaveLength(0);
  });

  it('rejects invalid viewports / missing canvas without throwing', () => {
    const cacheCtx = new FakeCtx();
    const terrain = new TerrainRenderer(() => makeFakeCanvas(cacheCtx));
    terrain.rebuild(proj1280, 0, 720, 1);
    expect(terrain.cacheSize.ready).toBe(false);
    terrain.rebuild(proj1280, 1280, 720, 1);
    expect(terrain.cacheSize.ready).toBe(true);
    terrain.rebuild(proj1280, Number.NaN, 720, 1);
    expect(terrain.cacheSize.ready).toBe(false);

    // No canvas available (non-DOM) → rebuild no-ops, draw/dispose are safe.
    const terrainNoCanvas = new TerrainRenderer(() => null);
    expect(() => terrainNoCanvas.rebuild(proj1280, 1280, 720, 1)).not.toThrow();
    expect(terrainNoCanvas.cacheSize.ready).toBe(false);
    expect(() => terrainNoCanvas.draw(asCtx(new FakeCtx()))).not.toThrow();
    expect(() => terrainNoCanvas.dispose()).not.toThrow();
    // getContext returning null is tolerated.
    const terrainNullCtx = new TerrainRenderer(() => makeFakeCanvas(null));
    expect(() => terrainNullCtx.rebuild(proj1280, 1280, 720, 1)).not.toThrow();
    expect(terrainNullCtx.cacheSize.ready).toBe(false);
  });
});

describe('TerrainRenderer.drawAmbient', () => {
  it('exposes ≤ AMBIENT_MAX deterministic anchors', () => {
    const a = ambientAnchors();
    const b = ambientAnchors();
    expect(a).toBe(b); // cached
    expect(a.length).toBeGreaterThanOrEqual(3);
    expect(a.length).toBeLessThanOrEqual(AMBIENT_MAX);
    expect(AMBIENT_MAX).toBeLessThanOrEqual(10);
    for (const anchor of a) {
      expect(Number.isFinite(anchor.x) && Number.isFinite(anchor.y)).toBe(true);
      expect(anchor.scale).toBeGreaterThan(0);
      expect(anchor.speed).toBeGreaterThan(0);
      expect(anchor.phase).toBeGreaterThanOrEqual(0);
      expect(anchor.phase).toBeLessThan(1);
    }
  });

  it('draws cheap ellipse-only wisps with balanced saves and no non-finite args', () => {
    const terrain = new TerrainRenderer(() => makeFakeCanvas(new FakeCtx()));
    const raw = new FakeCtx();
    terrain.drawAmbient(asCtx(raw), proj1280, 3.25, false);
    expect(raw.balanced).toBe(true);
    expect(raw.saveDepth).toBe(0);
    expect(raw.maxSaveDepth).toBeGreaterThanOrEqual(1);
    expect(raw.nonFinite).toBe(0);
    expect(raw.calls).toBeGreaterThan(10);
    expect(raw.ellipseCalls).toBeGreaterThan(5);
    expect(raw.ellipseCalls).toBeLessThanOrEqual(AMBIENT_MAX * 6);
    expect(raw.fills).toBe(raw.ellipseCalls);
    expect(raw.strokes).toBe(0);
    expect(raw.drawImageCalls).toHaveLength(0);
    expect(raw.filterWrites).toBe(0);
    expect(raw.shadowBlurWrites).toBe(0);
    // globalAlpha restored
    expect(raw.alpha).toBe(1);
    // works before rebuild too (stateless ambient layer)
    const terrain2 = new TerrainRenderer();
    expect(() => terrain2.drawAmbient(asCtx(new FakeCtx()), proj1920, 12.5, false)).not.toThrow();
  });

  it('animates over time when motion is allowed but is static with reducedMotion', () => {
    const terrain = new TerrainRenderer();
    const mk = (): FakeCtx => new FakeCtx();
    const run = (time: number, reduced: boolean): { log: string[]; ctx: FakeCtx } => {
      const ctx = mk();
      ctx.startLog();
      terrain.drawAmbient(asCtx(ctx), proj1280, time, reduced);
      return { log: ctx.stopLog(), ctx };
    };
    const a1 = run(1.0, false);
    const a2 = run(4.7, false);
    expect(a1.log.length).toBeGreaterThan(10);
    expect(a1.log).not.toEqual(a2.log); // drifting wisps / embers move over time

    const r1 = run(1.0, true);
    const r2 = run(4.7, true);
    expect(r1.log.length).toBeGreaterThan(10);
    expect(r1.log).toEqual(r2.log); // reducedMotion → static
    expect(r1.ctx.nonFinite).toBe(0);
    expect(r2.ctx.nonFinite).toBe(0);
    // reduced-motion output differs from the animated frame at a different time
    expect(r1.log).not.toEqual(a2.log);
  });

  it('handles NaN/negative time, invalid inputs and missing contexts safely', () => {
    const terrain = new TerrainRenderer();
    const raw = new FakeCtx();
    expect(() => terrain.drawAmbient(asCtx(raw), proj1280, Number.NaN, false)).not.toThrow();
    expect(() => terrain.drawAmbient(asCtx(raw), proj1280, -12.4, false)).not.toThrow();
    expect(() => terrain.drawAmbient(asCtx(raw), proj1280, Number.POSITIVE_INFINITY, true)).not.toThrow();
    expect(raw.nonFinite).toBe(0);
    expect(raw.balanced).toBe(true);
    expect(() => terrain.drawAmbient(null as unknown as CanvasRenderingContext2D, proj1280, 1, false)).not.toThrow();
    expect(() => terrain.drawAmbient(asCtx(new FakeCtx()), null as unknown as Projection, 1, false)).not.toThrow();
  });
});
