import { describe, it, expect } from 'vitest';
import { Game } from '../../../src/game/game';
import { createProjection } from '../../../src/render/projection';
import { getTileKind, MAP_ENTRANCES, BASE_CELLS } from '../../../src/game/map';
import { BASE_CENTER, DEFENDER_ANCHORS } from '../../../src/game/config';
import {
  getBaseSlab,
  getBaseFootprint,
  getFiringApron,
  pointInApron,
  defenderAnchorsClearOfBase,
  baseSilhouette,
  pointInPolygon,
} from '../../../src/render/structures';
import { entryEdgeCells, entryMarkers } from '../../../src/render/terrain';

const near = (a: number, b: number, eps = 1e-9): boolean => Math.abs(a - b) <= eps;

describe('R2 round-2 visual/map consistency', () => {
  it('forced-breach chokepoint produces breachCells projected onto barricade cells', () => {
    const game = Game.newGame(12345);
    const st = game.state;
    for (const c of [{ x: 10, y: 8 }, { x: 11, y: 7 }, { x: 12, y: 6 }, { x: 13, y: 6 }]) {
      const r = game.placeBarricade(c);
      expect(r.ok, `place at ${c.x},${c.y}`).toBe(true);
    }
    const preview = game.getPathPreview();
    const proj = createProjection(1280, 720);
    console.log('breachCells', JSON.stringify(preview.breachCells), 'routes', preview.routes.length, 'barricades', st.barricades.length);
    expect(preview.breachCells.length).toBeGreaterThan(0);
    for (const bc of preview.breachCells) {
      // Forced-breach cells are live barricade cells and must stay inside the safe area.
      expect(st.barricades.some((b) => b.cell.x === bc.x && b.cell.y === bc.y)).toBe(true);
      const center = proj.project(bc.x + 0.5, bc.y + 0.5, 0);
      expect(center.x).toBeGreaterThan(proj.safe.left);
      expect(center.x).toBeLessThan(proj.safe.right);
    }
  });

  it('FB-11: base slab is scanned from B tiles and the bunker footprint is centred inside it', () => {
    expect(BASE_CELLS.length).toBe(4);
    const slab = getBaseSlab();
    expect([slab.x0, slab.y0, slab.x1, slab.y1]).toEqual([12, 8, 14, 10]);
    expect([slab.cx, slab.cy]).toEqual([13, 9]);
    for (const f of [0, 1, 2, 3]) {
      const fp = getBaseFootprint(f);
      expect(near(fp.x0, 12.28, 1e-9) && near(fp.x1, 13.72, 1e-9)).toBe(true);
      expect(near(fp.y0, 8.28, 1e-9) && near(fp.y1, 9.72, 1e-9)).toBe(true);
      expect(fp.cx).toBe(13);
      expect(fp.cy).toBe(9);
      expect(fp.roofHeightTiles).toBeCloseTo(0.7 + 0.035 * f, 10);
      // Strictly inside the B slab (never spills into row 7 / protected apron or roads).
      expect(fp.x0 > slab.x0 && fp.x1 < slab.x1 && fp.y0 > slab.y0 && fp.y1 < slab.y1).toBe(true);
    }
    console.log('base slab', JSON.stringify({ x0: slab.x0, y0: slab.y0, x1: slab.x1, y1: slab.y1, cx: slab.cx, cy: slab.cy }), 'footprint f0', JSON.stringify(getBaseFootprint(0)));
  });

  it('FB-11: firing apron is the 4 protected cells adjacent to the base, split into 2 strips', () => {
    const apron = getFiringApron();
    const cells = apron.cells.map((c) => `${c.x},${c.y}`).sort();
    expect(cells).toEqual(['11,8', '11,9', '12,7', '13,7']);
    for (const c of apron.cells) expect(getTileKind(c.x, c.y)).toBe('protected');
    expect(apron.strips.length).toBe(2);
    const north = apron.strips[0];
    const west = apron.strips[1];
    expect([north.x0, north.y0, north.x1, north.y1].map((v) => +v.toFixed(6))).toEqual([12.02, 7.02, 13.98, 7.98]);
    expect([west.x0, west.y0, west.x1, west.y1].map((v) => +v.toFixed(6))).toEqual([11.02, 8.02, 11.98, 9.98]);
    // No apron strip paints over road cells or the B slab itself.
    for (const s of apron.strips) {
      const probes = [[s.x0, s.y0], [s.x1, s.y1], [(s.x0 + s.x1) / 2, (s.y0 + s.y1) / 2], [s.x0 + 0.01, s.y1 - 0.01], [s.x1 - 0.01, s.y0 + 0.01]];
      for (const [x, y] of probes) {
        const kind = getTileKind(Math.floor(x), Math.floor(y));
        expect(kind === 'protected' || kind === 'base').toBe(true);
        expect(kind).toBe('protected');
      }
    }
  });

  it('FB-11: all 5 defender anchors sit on the apron and clear the bunker roof/walls at 720p/1080p for fortify 0..3', () => {
    const apron = getFiringApron();
    for (const a of DEFENDER_ANCHORS) {
      expect(pointInApron(a.x, a.y, apron)).toBe(true);
      expect(getTileKind(Math.floor(a.x), Math.floor(a.y))).toBe('protected');
    }
    for (const [w, h] of [[1280, 720], [1920, 1080], [1280, 720]]) {
      const proj = createProjection(w, h);
      for (const f of [0, 1, 2, 3]) {
        const clear = defenderAnchorsClearOfBase(proj, f);
        if (w === 1280 && h === 720 && f === 0) console.log('defenderAnchorsClearOfBase(1280x720, f0):', JSON.stringify(clear));
        expect(clear).toEqual([true, true, true, true, true]);
        const sil = baseSilhouette(proj, f);
        const seen = new Set<string>();
        for (const a of DEFENDER_ANCHORS) {
          const p = proj.project(a.x, a.y, 0);
          expect(pointInPolygon(p, sil.roof)).toBe(false);
          expect(pointInPolygon(p, sil.wallY)).toBe(false);
          expect(pointInPolygon(p, sil.wallX)).toBe(false);
          expect(pointInPolygon(p, sil.footprint)).toBe(false);
          expect(pointInPolygon(p, sil.outline)).toBe(false);
          const key = `${Math.round(p.x)},${Math.round(p.y)}`;
          expect(seen.has(key)).toBe(false);
          seen.add(key);
        }
      }
    }
    // BASE_CENTER and anchor count contract unchanged.
    expect(BASE_CENTER).toEqual({ x: 12.55, y: 8.25 });
    expect(DEFENDER_ANCHORS.length).toBe(5);
  });

  it('FB-15: terrain entry markers cover all 3 MAP_ENTRANCES (incl. top edge (5,0))', () => {
    expect(MAP_ENTRANCES.length).toBe(3);
    const entries = entryEdgeCells().map((c) => `${c.x},${c.y}`);
    expect(entries).toEqual(['5,0', '0,1', '0,4']);
    const markers = entryMarkers();
    expect(markers.length).toBe(3);
    for (let i = 0; i < markers.length; i++) {
      const m = markers[i];
      expect(m.entry.x).toBe(MAP_ENTRANCES[i].entry.x);
      expect(m.entry.y).toBe(MAP_ENTRANCES[i].entry.y);
      expect(Math.hypot(m.dir.x, m.dir.y)).toBeCloseTo(1, 9);
      // direction points from the outside spawn toward the inside entry cell
      const toEntry = { x: m.entry.x + 0.5 - m.spawn.x, y: m.entry.y + 0.5 - m.spawn.y };
      expect(m.dir.x * toEntry.x + m.dir.y * toEntry.y).toBeGreaterThan(0);
      const kind = getTileKind(m.entry.x, m.entry.y);
      expect(kind === 'road' || kind === 'protected').toBe(true);
    }
  });
});
