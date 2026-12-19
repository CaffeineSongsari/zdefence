import { describe, expect, it } from 'vitest';
import { BASE_CENTER } from '../../src/game/config';
import type { Enemy } from '../../src/game/types';
import { createProjection } from '../../src/render/projection';
import {
  advanceReticleInto,
  computeReticleLayout,
  computeTargetLock,
  desiredReticleCenter,
  drawReticle,
  drawTargetLock,
  selectPriorityTarget,
} from '../../src/render/reticle';

function enemy(id: number, over: Partial<Enemy> = {}): Enemy {
  return {
    id,
    type: 'walker',
    variant: 'normal',
    x: 5,
    y: 5,
    hp: 40,
    maxHp: 46,
    speed: 1,
    radius: 0.24,
    moveState: 'moving',
    attackBarricadeId: null,
    attackTimer: 0,
    stunTimer: 0,
    slowTimer: 0,
    slowFactor: 0,
    hasteTimer: 0,
    hasteFactor: 0,
    enraged: false,
    bossPhase: 1,
    limbs: { leftArm: true, rightArm: true, leftLeg: true, rightLeg: true },
    limbIntegrity: { leftArm: 1, rightArm: 1, leftLeg: 1, rightLeg: 1 },
    hitFlash: 0,
    burning: false,
    ...over,
  };
}

class FakeCtx {
  arcs = 0;
  strokes = 0;
  fills = 0;
  texts: string[] = [];
  saved = 0;
  restored = 0;
  strokeStyles: string[] = [];
  fillStyles: string[] = [];
  lineDashSets = 0;
  save(): void {
    this.saved += 1;
  }
  restore(): void {
    this.restored += 1;
  }
  beginPath(): void {}
  closePath(): void {}
  arc(): void {
    this.arcs += 1;
  }
  moveTo(): void {}
  lineTo(): void {}
  stroke(): void {
    this.strokes += 1;
    if (this.strokeStyle) this.strokeStyles.push(String(this.strokeStyle));
  }
  fill(): void {
    this.fills += 1;
    if (this.fillStyle) this.fillStyles.push(String(this.fillStyle));
  }
  fillRect(): void {
    this.fills += 1;
    if (this.fillStyle) this.fillStyles.push(String(this.fillStyle));
  }
  strokeRect(): void {}
  fillText(text: string): void {
    this.texts.push(String(text));
  }
  measureText(text: string): { width: number } {
    return { width: String(text).length * 5.5 };
  }
  setLineDash(): void {
    this.lineDashSets += 1;
  }
  strokeStyle: unknown = '';
  fillStyle: unknown = '';
  lineWidth = 1;
  lineCap = 'butt';
  lineJoin = 'miter';
  font = '';
  textAlign = 'left';
  textBaseline = 'alphabetic';
}

describe('reticle layout (CONCEPT-REDESIGN)', () => {
  it('sizes a large circle to 60–70% of feed height and clamps to width', () => {
    for (const [w, h] of [[1280, 720], [1920, 1080], [1024, 640]] as const) {
      const L = computeReticleLayout(w, h);
      expect(L.diameter / h).toBeGreaterThanOrEqual(0.6);
      expect(L.diameter / h).toBeLessThanOrEqual(0.7);
      expect(L.radius).toBeCloseTo(L.diameter / 2, 6);
      expect(L.cx).toBe(w / 2);
      expect(L.cy).toBe(h / 2);
      expect(L.bracketHalf).toBeGreaterThan(L.radius);
      expect(L.bracketLen).toBeGreaterThan(8);
    }
    expect(computeReticleLayout(1280, 720).diameter).toBeCloseTo(460.8, 1);
    const narrow = computeReticleLayout(700, 720);
    expect(narrow.diameter).toBeLessThanOrEqual(700 * 0.56 + 1e-6);
    /* invalid inputs fall back safely */
    expect(computeReticleLayout(NaN, -5).diameter).toBeGreaterThan(0);
  });
});

describe('reticle target selection + tracking helpers', () => {
  it('prefers the strongest living boss (higher phase, then closer) and otherwise the infected closest to base', () => {
    expect(selectPriorityTarget(null)).toBeNull();
    expect(selectPriorityTarget([])).toBeNull();
    expect(selectPriorityTarget([enemy(1, { hp: 0 }), enemy(2, { hp: 0 })])).toBeNull();

    const nearWalker = enemy(10, { x: BASE_CENTER.x - 0.3, y: BASE_CENTER.y });
    const farWalker = enemy(11, { x: BASE_CENTER.x - 3, y: BASE_CENTER.y });
    expect(selectPriorityTarget([farWalker, nearWalker])?.id).toBe(10);

    const boss2 = enemy(20, {
      type: 'colossus',
      radius: 0.62,
      bossPhase: 2,
      hp: 600,
      maxHp: 1300,
      x: BASE_CENTER.x - 2.5,
      y: BASE_CENTER.y,
    });
    const boss3 = enemy(21, {
      type: 'colossus',
      radius: 0.62,
      bossPhase: 3,
      hp: 200,
      maxHp: 1300,
      x: BASE_CENTER.x - 3.2,
      y: BASE_CENTER.y,
    });
    expect(selectPriorityTarget([nearWalker, boss2, boss3])?.id).toBe(21);
    expect(selectPriorityTarget([nearWalker, boss2])?.id).toBe(20);

    const bossA = enemy(30, { type: 'colossus', bossPhase: 2, hp: 500, maxHp: 1300, x: BASE_CENTER.x - 1, y: BASE_CENTER.y });
    const bossB = enemy(31, { type: 'colossus', bossPhase: 2, hp: 500, maxHp: 1300, x: BASE_CENTER.x - 2, y: BASE_CENTER.y });
    expect(selectPriorityTarget([bossB, bossA])?.id).toBe(30);
    /* dead boss ignored */
    expect(selectPriorityTarget([nearWalker, enemy(32, { type: 'colossus', hp: 0 })])?.id).toBe(10);
  });

  it('advanceReticleInto eases frame-rate independently and snaps when asked', () => {
    const out = { x: 0, y: 0 };
    advanceReticleInto(out, 100, 50, 0, 5, false);
    expect(out).toEqual({ x: 0, y: 0 });
    advanceReticleInto(out, 100, 50, 1, 3, true);
    expect(out).toEqual({ x: 100, y: 50 });

    const a = { x: 0, y: 0 };
    advanceReticleInto(a, 200, 100, 1 / 30, 4, false);
    advanceReticleInto(a, 200, 100, 1 / 30, 4, false);
    const b = { x: 0, y: 0 };
    advanceReticleInto(b, 200, 100, 1 / 15, 4, false);
    expect(a.x).toBeCloseTo(b.x, 6);
    expect(a.y).toBeCloseTo(b.y, 6);
    expect(a.x).toBeGreaterThan(0);
    expect(a.x).toBeLessThan(200);
    /* never overshoots */
    for (let i = 0; i < 200; i += 1) advanceReticleInto(a, 200, 100, 1 / 60, 6, false);
    expect(a.x).toBeLessThanOrEqual(200);
    expect(a.x).toBeGreaterThan(199);
  });

  it('desiredReticleCenter stays centered without a focus and clamps gentle offsets otherwise', () => {
    expect(desiredReticleCenter(1280, 720, null, null, 100, 50)).toEqual({ x: 640, y: 360 });
    expect(desiredReticleCenter(1280, 720, NaN, 100, 100, 50)).toEqual({ x: 640, y: 360 });
    const offset = desiredReticleCenter(1280, 720, 1280, 0, 100, 50);
    expect(offset.x).toBe(740);
    expect(offset.y).toBe(310);
    const clamped = desiredReticleCenter(1280, 720, 1280, 720, 30, 20);
    expect(clamped.x).toBe(670);
    expect(clamped.y).toBe(380);
  });

  it('computeTargetLock projects the enemy, scales with tilePx/actorScale and clamps hp ratio', () => {
    const proj = createProjection(1280, 720);
    const e = enemy(1, { x: 6, y: 5, radius: 0.24, hp: 23, maxHp: 46 });
    const lock = computeTargetLock(e, proj, 1.3);
    const p = proj.project(6, 5, 0);
    expect(lock.x).toBeCloseTo(p.x, 6);
    expect(lock.y).toBeCloseTo(p.y, 6);
    expect(lock.hpRatio).toBeCloseTo(0.5, 6);
    expect(lock.label).toBe('WALKER');
    expect(lock.radiusPx).toBeCloseTo(0.24 * proj.tilePx * 3.1 * 1.3, 5);
    const boss = computeTargetLock(enemy(2, { type: 'colossus', radius: 0.62, hp: 5000, maxHp: 100 }), proj, 1.3);
    expect(boss.radiusPx).toBeGreaterThan(lock.radiusPx * 2);
    expect(boss.hpRatio).toBe(1);
    expect(boss.label).toBe('COLOSSUS');
  });
});

describe('reticle drawing (fake ctx)', () => {
  it('draws the large ring, ticks, crosshair, corner brackets and TGT tag while balancing save/restore', () => {
    const ctx = new FakeCtx();
    const layout = computeReticleLayout(1280, 720);
    drawReticle(ctx as unknown as CanvasRenderingContext2D, {
      layout,
      cx: layout.cx,
      cy: layout.cy,
      time: 1.2,
      reduced: false,
      mode: 'attract',
    });
    expect(ctx.saved).toBeGreaterThan(0);
    expect(ctx.saved).toBe(ctx.restored);
    expect(ctx.arcs).toBeGreaterThanOrEqual(3); // main ring + inner guide ring + center ring
    expect(ctx.strokes).toBeGreaterThanOrEqual(10); // ring + ticks + crosshair + center + 4 brackets
    expect(ctx.texts).toContain('TGT');
    expect(ctx.strokeStyles.some((s) => s.includes('233,230,223') || s.includes('255,255,255'))).toBe(true);
    /* neutral/warm strokes only: no blue-dominant channels (B never exceeds R) */
    for (const s of ctx.strokeStyles) {
      const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(s);
      if (m) expect(Number(m[3])).toBeLessThanOrEqual(Number(m[1]));
    }
  });

  it('draws crimson lock ring, brackets and numeric tag, with lower/static intensity in reducedMotion', () => {
    const layout = computeReticleLayout(1280, 720);
    const proj = createProjection(1280, 720);
    const lock = computeTargetLock(enemy(5, { x: 6, y: 4, hp: 30, maxHp: 46 }), proj, 1.3);
    const a = new FakeCtx();
    drawTargetLock(a as unknown as CanvasRenderingContext2D, lock, 0.5, false, 1280, 720);
    expect(a.saved).toBe(a.restored);
    expect(a.strokes).toBeGreaterThanOrEqual(10);
    expect(a.texts[0]).toContain('WALKER');
    expect(a.texts[0]).toContain('65%');
    expect(a.strokeStyles.some((s) => s.includes('255,92,114') || s.includes('226,58,82'))).toBe(true);
    expect(a.fillStyles.some((s) => s.includes('255,92,114'))).toBe(true);

    const b1 = new FakeCtx();
    drawTargetLock(b1 as unknown as CanvasRenderingContext2D, lock, 0.5, true, 1280, 720);
    const b2 = new FakeCtx();
    drawTargetLock(b2 as unknown as CanvasRenderingContext2D, lock, 1.9, true, 1280, 720);
    /* reducedMotion: identical styles at different times (no pulse) */
    expect(b1.strokeStyles).toEqual(b2.strokeStyles);
    expect(b1.strokeStyles.length).toBeGreaterThan(8);
    void layout;
  });
});
