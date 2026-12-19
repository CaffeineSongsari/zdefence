import { describe, expect, it } from 'vitest';
import { ENEMIES, ENEMY_TYPES } from '../../src/game/config';
import { ALL_LIMBS } from '../../src/game/types';
import type {
  Barricade,
  Enemy,
  EnemyMoveState,
  EnemyType,
  GameEvent,
  GameState,
  LimbId,
  LimbSet,
} from '../../src/game/types';
import { CharacterRenderer } from '../../src/render/characters';
import type { CharacterDrawContext } from '../../src/render/characters';
import { FakeCanvasContext, createFakeCanvasPair, testProject } from './fakeCanvas';

function makeLimbs(overrides: Partial<LimbSet> = {}): LimbSet {
  return { ...ALL_LIMBS, ...overrides };
}

function makeIntegrity(limbs: LimbSet): Record<LimbId, number> {
  return {
    leftArm: limbs.leftArm ? 1 : 0,
    rightArm: limbs.rightArm ? 1 : 0,
    leftLeg: limbs.leftLeg ? 1 : 0,
    rightLeg: limbs.rightLeg ? 1 : 0,
  };
}

function makeEnemy(id: number, type: EnemyType, overrides: Partial<Enemy> = {}): Enemy {
  const def = ENEMIES[type];
  const limbs = makeLimbs(overrides.limbs ?? {});
  const enemy: Enemy = {
    id,
    type,
    variant: 'normal',
    x: 2 + (id % 7) * 0.35,
    y: 1.2 + (id % 5) * 0.5,
    hp: def.hp,
    maxHp: def.hp,
    speed: def.speed,
    radius: def.radius,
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
    limbs,
    limbIntegrity: overrides.limbIntegrity ?? makeIntegrity(limbs),
    hitFlash: 0,
    burning: false,
    ...overrides,
  };
  // Overrides may carry a fresh limbs object; normalise it after spreading.
  if (overrides.limbs) {
    enemy.limbs = makeLimbs(overrides.limbs);
    if (!overrides.limbIntegrity) enemy.limbIntegrity = makeIntegrity(enemy.limbs);
  }
  return enemy;
}

function makeState(enemies: Enemy[], barricades: Barricade[] = []): GameState {
  return {
    phase: 'combat',
    endless: false,
    wave: 3,
    scrap: 100,
    base: { hp: 100, maxHp: 100, levels: { fortify: 0, armory: 0, survivors: 0 } },
    barricades,
    towers: [],
    enemies,
    projectiles: [],
    heatZones: [],
    abilities: { cooldown: { flare: 0, overdrive: 0 }, overdriveTimer: 0 },
    waveRuntime: null,
    stats: { kills: 0, scrapEarned: 0, barricadesLost: 0, enemiesBreached: 0, timePlayed: 0 },
    seed: 1,
    rngState: 1,
    nextId: 1000,
    totalTime: 0,
  };
}

function makeCmd(
  pair = createFakeCanvasPair(),
  overrides: Partial<CharacterDrawContext> = {},
): { cmd: CharacterDrawContext; pair: ReturnType<typeof createFakeCanvasPair> } {
  return {
    pair,
    cmd: {
      ctx: pair.ctx,
      glowCtx: pair.glowCtx,
      time: 1,
      dt: 0.016,
      project: testProject,
      tilePx: 72,
      reducedMotion: false,
      ...overrides,
    },
  };
}

function allLimbCombos(): LimbSet[] {
  const out: LimbSet[] = [];
  for (let m = 0; m < 16; m++) {
    out.push({
      leftArm: !!(m & 1),
      rightArm: !!(m & 2),
      leftLeg: !!(m & 4),
      rightLeg: !!(m & 8),
    });
  }
  return out;
}

describe('CharacterRenderer integration', () => {
  it('draws every enemy type in every limb combination without errors and balances state', () => {
    const renderer = new CharacterRenderer();
    const combos = allLimbCombos();
    for (const type of ENEMY_TYPES) {
      for (let c = 0; c < combos.length; c++) {
        const pair = createFakeCanvasPair();
        const { cmd } = makeCmd(pair, { time: 1 + c * 0.1 });
        const enemy = makeEnemy(100 + c, type, {
          variant: 'maimed',
          limbs: combos[c],
          x: 2.2 + c * 0.2,
          y: 1.5 + (c % 4) * 0.4,
        });
        const state = makeState([enemy]);
        renderer.sync(state, cmd.time, cmd.dt);
        expect(() => renderer.drawEnemy(cmd, enemy, state)).not.toThrow();
        expect(pair.raw.balanced).toBe(true);
        expect(pair.rawGlow.balanced).toBe(true);
        expect(pair.raw.stats.calls).toBeGreaterThan(5);
        expect(pair.rawGlow.stats.calls).toBeGreaterThan(3);
        expect(pair.raw.stats.nonFinite, `${type} combo ${c}: ${pair.raw.firstNonFinite}`).toBe(0);
        expect(pair.rawGlow.stats.nonFinite, `${type} combo ${c} glow`).toBe(0);
      }
    }
  });

  it('draws all types in moving, attacking, stunned, enraged, burning and hit-flash states', () => {
    const renderer = new CharacterRenderer();
    const barricade: Barricade = {
      id: 7,
      tier: 2,
      cell: { x: 4, y: 2 },
      x: 4.5,
      y: 2.5,
      hp: 200,
      maxHp: 240,
      totalInvested: 55,
    };
    const modes: Array<Partial<Enemy>> = [
      { moveState: 'moving' },
      { moveState: 'attacking', attackBarricadeId: 7 },
      { moveState: 'stunned', stunTimer: 1.5 },
      { enraged: true, hp: 10 },
      { burning: true, slowTimer: 1, slowFactor: 0.3, hasteTimer: 1, hasteFactor: 0.3 },
      { hitFlash: 0.9 },
      { variant: 'maimed', limbs: { leftArm: false, rightArm: true, leftLeg: false, rightLeg: false } },
    ];
    for (const type of ENEMY_TYPES) {
      for (let m = 0; m < modes.length; m++) {
        const pair = createFakeCanvasPair();
        const { cmd } = makeCmd(pair, { time: 2 + m * 0.2 });
        const enemy = makeEnemy(200 + m, type, {
          ...modes[m],
          x: 3.6,
          y: 2.3,
        });
        const state = makeState([enemy], [barricade]);
        renderer.sync(state, cmd.time, cmd.dt);
        renderer.drawEnemy(cmd, enemy, state);
        expect(pair.raw.balanced).toBe(true);
        expect(pair.rawGlow.balanced).toBe(true);
        expect(pair.raw.stats.nonFinite).toBe(0);
        expect(pair.rawGlow.stats.nonFinite).toBe(0);
        expect(pair.raw.stats.calls + pair.rawGlow.stats.calls).toBeGreaterThan(10);
      }
    }
  });

  it('handles all boss phases and boss events', () => {
    const renderer = new CharacterRenderer();
    const state = makeState([makeEnemy(300, 'colossus')]);
    const enemy = state.enemies[0];
    const pair = createFakeCanvasPair();
    const { cmd } = makeCmd(pair);
    renderer.sync(state, 1, 0.016);
    renderer.handleEvents([
      { type: 'bossPhase', enemyId: 300, phase: 2, x: enemy.x, y: enemy.y },
      { type: 'scream', enemyId: 300, x: enemy.x, y: enemy.y, radius: 2.6 },
    ] as GameEvent[]);
    for (let i = 0; i < 3; i++) {
      enemy.bossPhase = (i + 1) as 1 | 2 | 3;
      enemy.hp = enemy.maxHp * (i === 0 ? 0.8 : i === 1 ? 0.4 : 0.2);
      cmd.time = 1.2 + i * 0.25;
      renderer.sync(state, cmd.time, cmd.dt);
      expect(() => renderer.drawEnemy(cmd, enemy, state)).not.toThrow();
    }
    expect(pair.raw.balanced).toBe(true);
    expect(pair.rawGlow.balanced).toBe(true);
    expect(pair.raw.stats.nonFinite).toBe(0);
  });

  it('cleans up internal state for disappeared enemies on sync, reset and kill events', () => {
    const renderer = new CharacterRenderer();
    const internal = renderer as unknown as { enemies: Map<number, unknown> };
    const enemies = [makeEnemy(1, 'walker'), makeEnemy(2, 'runner'), makeEnemy(3, 'brute')];
    const state = makeState(enemies);
    const pair = createFakeCanvasPair();
    const { cmd } = makeCmd(pair);
    renderer.sync(state, 1, 0.016);
    for (const e of enemies) renderer.drawEnemy(cmd, e, state);
    expect(internal.enemies.size).toBe(3);

    renderer.handleEvents([{ type: 'enemyKilled', enemyId: 2, enemyType: 'runner', x: 2, y: 2, kind: 'pistol', reward: 5, limbs: makeLimbs() }]);
    expect(internal.enemies.size).toBe(2);

    state.enemies = [enemies[2]];
    renderer.sync(state, 1.02, 0.016);
    expect(internal.enemies.size).toBe(1);
    expect(internal.enemies.has(3)).toBe(true);

    state.enemies = [];
    renderer.sync(state, 1.04, 0.016);
    expect(internal.enemies.size).toBe(0);

    // Re-add then reset
    state.enemies = [enemies[0]];
    renderer.sync(state, 1.06, 0.016);
    renderer.drawEnemy(cmd, enemies[0], state);
    expect(internal.enemies.size).toBe(1);
    renderer.reset();
    expect(internal.enemies.size).toBe(0);
  });

  it('handles unknown and relevant events safely, including events for missing enemies', () => {
    const renderer = new CharacterRenderer();
    const enemy = makeEnemy(10, 'walker', { x: 3, y: 3 });
    const state = makeState([enemy]);
    renderer.sync(state, 1, 0.016);
    const events: GameEvent[] = [
      { type: 'waveStart', wave: 1, total: 10, isBoss: false, name: 'test' },
      { type: 'defenderShot', slot: 0, fromX: 12, fromY: 0.7, toX: 3, toY: 3 },
      { type: 'defenderShot', slot: 99, fromX: 0, fromY: 0, toX: 1, toY: 1 },
      { type: 'defenderShot', slot: -2, fromX: 0, fromY: 0, toX: 1, toY: 1 },
      { type: 'damage', enemyId: 10, enemyType: 'walker', x: 3, y: 3, damage: 12, kind: 'mg' },
      { type: 'damage', enemyId: 999, enemyType: 'walker', x: 3, y: 3, damage: 12, kind: 'mg' },
      { type: 'limbSevered', enemyId: 10, enemyType: 'walker', limb: 'leftLeg', x: 3, y: 3, kind: 'grenade' },
      { type: 'scream', enemyId: 10, x: 3, y: 3, radius: 2.6 },
      { type: 'scream', enemyId: 998, x: 3, y: 3, radius: 2.6 },
      { type: 'bossPhase', enemyId: 10, phase: 2, x: 3, y: 3 },
      { type: 'abilityFlare', x: 3, y: 3, radius: 2.3, stunDuration: 2.5 },
      { type: 'explosion', x: 3, y: 3, radius: 1.5, kind: 'grenade', level: 2 },
      { type: 'enemyBreached', enemyId: 997, enemyType: 'runner', x: 12, y: 2, damage: 4, coreHp: 96 },
      { type: 'totallyUnknownEvent' } as unknown as GameEvent,
      null as unknown as GameEvent,
    ];
    expect(() => renderer.handleEvents(events)).not.toThrow();
    const pair = createFakeCanvasPair();
    const { cmd } = makeCmd(pair, { time: 1.1 });
    renderer.sync(state, 1.1, 0.016);
    expect(() => renderer.drawEnemy(cmd, enemy, state)).not.toThrow();
    expect(pair.raw.balanced).toBe(true);
    expect(pair.raw.stats.nonFinite).toBe(0);
  });

  it('applies optional actorScale to enemy and defender figure stages, halos and line work', () => {
    interface Rec {
      name: string;
      args: readonly unknown[];
    }
    const track = (raw: FakeCanvasContext): { ctx: CanvasRenderingContext2D; calls: Rec[] } => {
      const calls: Rec[] = [];
      const ctx = new Proxy(raw, {
        get(target, prop) {
          const value = Reflect.get(target, prop, target);
          if (typeof value === 'function') {
            return (...args: unknown[]) => {
              calls.push({ name: String(prop), args });
              return (value as (...a: unknown[]) => unknown).apply(target, args);
            };
          }
          return value;
        },
        set(target, prop, value) {
          Reflect.set(target, prop, value, target);
          return true;
        },
      }) as unknown as CanvasRenderingContext2D;
      return { ctx, calls };
    };
    const drawAt = (actorScale: number | undefined, kind: 'enemy' | 'defender', time: number) => {
      const pair = createFakeCanvasPair();
      const main = track(pair.raw);
      const glow = track(pair.rawGlow);
      const cmd: CharacterDrawContext = {
        ctx: main.ctx,
        glowCtx: glow.ctx,
        time,
        dt: 0.016,
        project: testProject,
        tilePx: 64,
        reducedMotion: false,
        ...(actorScale === undefined ? {} : { actorScale }),
      };
      const renderer = new CharacterRenderer();
      if (kind === 'enemy') {
        const enemy = makeEnemy(501, 'brute', { x: 4, y: 4 });
        const state = makeState([enemy]);
        renderer.sync(state, time, 0.016);
        renderer.drawEnemy(cmd, enemy, state);
      } else {
        renderer.drawDefender(cmd, 2, { x: 11.78, y: 1.8 }, { x: 5, y: 4 }, 0.6);
      }
      const scales = main.calls
        .filter((c) => c.name === 'scale')
        .map((c) => Math.abs(Number(c.args[0])));
      const ellipses = main.calls
        .filter((c) => c.name === 'ellipse')
        .map((c) => Number(c.args[2]));
      const widths = main.calls
        .filter((c) => c.name === 'lineTo' || c.name === 'arc' || c.name === 'moveTo')
        .length;
      expect(pair.raw.balanced).toBe(true);
      expect(pair.rawGlow.balanced).toBe(true);
      expect(pair.raw.stats.nonFinite, pair.raw.firstNonFinite ?? '').toBe(0);
      expect(pair.rawGlow.stats.nonFinite, pair.rawGlow.firstNonFinite ?? '').toBe(0);
      return {
        maxScale: scales.length ? Math.max(...scales) : 0,
        maxEllipse: ellipses.length ? Math.max(...ellipses) : 0,
        widths,
      };
    };

    for (const kind of ['enemy', 'defender'] as const) {
      const base = drawAt(undefined, kind, 2.0);
      const one = drawAt(1, kind, 2.01);
      const scaled = drawAt(1.3, kind, 2.02);
      const bad = drawAt(Number.NaN, kind, 2.03);
      const zero = drawAt(0, kind, 2.04);
      expect(base.maxScale, `${kind} default scale stage`).toBeGreaterThan(5);
      expect(scaled.maxScale, `${kind} actorScale 1.3`).toBeCloseTo(base.maxScale * 1.3, 2);
      expect(scaled.maxEllipse, `${kind} actorScale 1.3 halo`).toBeGreaterThan(
        base.maxEllipse * 1.18,
      );
      expect(one.maxScale).toBeCloseTo(base.maxScale, 4);
      expect(bad.maxScale).toBeCloseTo(base.maxScale, 4);
      expect(zero.maxScale).toBeCloseTo(base.maxScale, 4);
    }
  });

  it('invalidates the synced plan when a scream event arrives between sync and draw', () => {
    const renderer = new CharacterRenderer();
    const internal = renderer as unknown as {
      enemies: Map<number, { animator: { plan: { action: string; screaming: boolean }; scream: number } }>;
    };
    const enemy = makeEnemy(55, 'screamer', { x: 4, y: 4 });
    const state = makeState([enemy]);
    const pair = createFakeCanvasPair();
    const { cmd } = makeCmd(pair, { time: 7, dt: 0.016 });
    renderer.sync(state, 7, 0.016);
    renderer.handleEvents([{ type: 'scream', enemyId: 55, x: 4, y: 4, radius: 2.6 }]);
    renderer.drawEnemy(cmd, enemy, state);
    const vis = internal.enemies.get(55);
    expect(vis).toBeTruthy();
    expect(vis!.animator.plan.action).toBe('scream');
    expect(vis!.animator.plan.screaming).toBe(true);
    expect(pair.raw.balanced).toBe(true);
    expect(pair.raw.stats.nonFinite).toBe(0);
  });

  it('preserves caller canvas state and supports null glowCtx', () => {
    const renderer = new CharacterRenderer();
    const pair = createFakeCanvasPair();
    const { cmd } = makeCmd(pair);
    pair.ctx.fillStyle = '#123456';
    pair.ctx.lineWidth = 7;
    pair.ctx.globalAlpha = 0.42;
    pair.ctx.lineCap = 'square';
    pair.glowCtx.fillStyle = '#abcdef';
    pair.glowCtx.globalAlpha = 0.77;

    const enemy = makeEnemy(42, 'screamer');
    const state = makeState([enemy]);
    renderer.sync(state, cmd.time, cmd.dt);
    renderer.drawEnemy(cmd, enemy, state);
    renderer.drawDefender(cmd, 1, { x: 11.85, y: 1.25 }, { x: 5, y: 4 }, 0.5);

    expect(pair.ctx.fillStyle).toBe('#123456');
    expect(pair.ctx.lineWidth).toBe(7);
    expect(pair.ctx.globalAlpha).toBe(0.42);
    expect(pair.ctx.lineCap).toBe('square');
    expect(pair.glowCtx.fillStyle).toBe('#abcdef');
    expect(pair.glowCtx.globalAlpha).toBe(0.77);
    expect(pair.raw.balanced).toBe(true);
    expect(pair.rawGlow.balanced).toBe(true);

    // glowCtx null must work for both enemy and defender.
    const nullPair = createFakeCanvasPair();
    const nullCmd: CharacterDrawContext = {
      ctx: nullPair.ctx,
      glowCtx: null,
      time: 1.2,
      dt: 0.016,
      project: testProject,
      tilePx: 64,
      reducedMotion: true,
    };
    const enemy2 = makeEnemy(43, 'brute', { moveState: 'attacking', attackBarricadeId: 3 });
    const state2 = makeState([enemy2]);
    renderer.sync(state2, 1.2, 0.016);
    expect(() => renderer.drawEnemy(nullCmd, enemy2, state2)).not.toThrow();
    expect(() => renderer.drawDefender(nullCmd, 0, { x: 12.05, y: 0.7 }, null, 0)).not.toThrow();
    expect(nullPair.raw.balanced).toBe(true);
    expect(nullPair.raw.stats.calls).toBeGreaterThan(10);
  });

  it('draws defenders for all slots, aims, flashes and fallback defenderShot aim', () => {
    const renderer = new CharacterRenderer();
    const state = makeState([]);
    renderer.sync(state, 1, 0.016);
    const aims = [null, { x: 4, y: 3 }, { x: 13.5, y: 6 }, { x: 12, y: 0.5 }];
    for (let slot = 0; slot < 5; slot++) {
      for (const aim of aims) {
        for (const flash of [0, 0.35, 1, Number.NaN]) {
          const pair = createFakeCanvasPair();
          const { cmd } = makeCmd(pair, { time: 2 + slot * 0.13, reducedMotion: slot % 2 === 0 });
          expect(() =>
            renderer.drawDefender(cmd, slot, { x: 11.8 + slot * 0.08, y: 0.7 + slot * 0.55 }, aim, flash),
          ).not.toThrow();
          expect(pair.raw.balanced).toBe(true);
          expect(pair.rawGlow.balanced).toBe(true);
          expect(pair.raw.stats.nonFinite, `slot ${slot} aim ${JSON.stringify(aim)} flash ${flash}`).toBe(0);
          expect(pair.rawGlow.stats.nonFinite).toBe(0);
          expect(pair.raw.stats.calls + pair.rawGlow.stats.calls).toBeGreaterThan(5);
        }
      }
    }

    // defenderShot fallback aim + flash, then decays after sync
    const pair = createFakeCanvasPair();
    const { cmd } = makeCmd(pair, { time: 3 });
    renderer.handleEvents([
      { type: 'defenderShot', slot: 2, fromX: 11.78, fromY: 1.8, toX: 5.5, toY: 4.5 },
    ]);
    renderer.drawDefender(cmd, 2, { x: 11.78, y: 1.8 }, null, 0);
    expect(pair.raw.balanced).toBe(true);
    expect(pair.rawGlow.stats.calls).toBeGreaterThan(2);

    // extreme slot values should not throw
    const extreme = createFakeCanvasPair();
    const { cmd: cmd2 } = makeCmd(extreme);
    expect(() => renderer.drawDefender(cmd2, -5, { x: 12, y: 2 }, null, 0)).not.toThrow();
    expect(() => renderer.drawDefender(cmd2, 999, { x: 12, y: 2 }, null, 0)).not.toThrow();
    expect(() => renderer.drawDefender(cmd2, Number.NaN, { x: 12, y: 2 }, null, Number.NaN)).not.toThrow();
    expect(extreme.raw.balanced).toBe(true);
  });

  it('handles direct drawEnemy without sync, paused dt=0 and malformed inputs', () => {
    const renderer = new CharacterRenderer();
    const enemy = makeEnemy(77, 'runner', { radius: 0 });
    const state = makeState([enemy]);
    const pair = createFakeCanvasPair();
    const { cmd } = makeCmd(pair, { time: 5, dt: 0 });
    expect(() => renderer.drawEnemy(cmd, enemy, state)).not.toThrow();
    expect(() => renderer.drawEnemy(cmd, enemy, state)).not.toThrow();
    renderer.sync(state, 5, 0);
    expect(() => renderer.drawEnemy(cmd, enemy, state)).not.toThrow();
    renderer.sync(state, Number.NaN, Number.NaN);
    expect(() => renderer.drawEnemy({ ...cmd, time: Number.NaN, dt: Number.NaN }, enemy, state)).not.toThrow();
    expect(pair.raw.balanced).toBe(true);
    expect(pair.raw.stats.nonFinite, pair.raw.firstNonFinite ?? '').toBe(0);
  });

  it('handles moving and attacking enemies over many frames with state transitions', () => {
    const renderer = new CharacterRenderer();
    const barricade: Barricade = {
      id: 1,
      tier: 1,
      cell: { x: 5, y: 3 },
      x: 5.5,
      y: 3.5,
      hp: 110,
      maxHp: 110,
      totalInvested: 20,
    };
    const enemies = [
      makeEnemy(1, 'walker', { x: 1, y: 1 }),
      makeEnemy(2, 'runner', { x: 1.2, y: 1.5 }),
      makeEnemy(3, 'brute', { x: 1.4, y: 2 }),
      makeEnemy(4, 'screamer', { x: 1.6, y: 2.5 }),
      makeEnemy(5, 'colossus', { x: 1.8, y: 3 }),
    ];
    const state = makeState(enemies, [barricade]);
    const pair = createFakeCanvasPair();
    const { cmd } = makeCmd(pair);
    for (let frame = 0; frame < 90; frame++) {
      const t = frame / 60;
      cmd.time = t;
      cmd.dt = 1 / 60;
      for (const e of enemies) {
        if (e.moveState === 'moving') {
          e.x = Math.min(4.9, e.x + e.speed / 60);
        }
      }
      if (frame === 20) {
        enemies[0].moveState = 'attacking';
        enemies[0].attackBarricadeId = 1;
      }
      if (frame === 35) {
        enemies[1].limbs.leftLeg = false;
        enemies[1].limbIntegrity.leftLeg = 0;
        enemies[1].limbs.rightLeg = false;
        enemies[1].limbIntegrity.rightLeg = 0;
        renderer.handleEvents([
          { type: 'limbSevered', enemyId: 2, enemyType: 'runner', limb: 'leftLeg', x: 2, y: 1.5, kind: 'grenade' },
        ]);
      }
      if (frame === 50) {
        enemies[3].moveState = 'stunned';
        enemies[3].stunTimer = 1.2;
        enemies[4].bossPhase = 2;
        enemies[4].enraged = true;
        enemies[4].hp = enemies[4].maxHp * 0.4;
        renderer.handleEvents([{ type: 'bossPhase', enemyId: 5, phase: 2, x: 2.5, y: 3 }]);
      }
      if (frame === 70) {
        enemies[4].bossPhase = 3;
        enemies[4].hp = enemies[4].maxHp * 0.2;
      }
      renderer.sync(state, t, cmd.dt);
      for (const e of enemies) renderer.drawEnemy(cmd, e, state);
      for (let slot = 0; slot < 5; slot++) {
        renderer.drawDefender(cmd, slot, { x: 12, y: 0.7 + slot * 0.5 }, enemies[slot], frame % 30 === 0 ? 1 : 0);
      }
    }
    expect(pair.raw.balanced).toBe(true);
    expect(pair.rawGlow.balanced).toBe(true);
    expect(pair.raw.stats.nonFinite, pair.raw.firstNonFinite ?? '').toBe(0);
    expect(pair.rawGlow.stats.nonFinite, pair.rawGlow.firstNonFinite ?? '').toBe(0);
  });

  it('draws 80 simultaneous enemies for 10 frames within a light budget', () => {
    const renderer = new CharacterRenderer();
    const types: EnemyType[] = ['walker', 'runner', 'brute', 'screamer', 'colossus'];
    const combos = allLimbCombos();
    const enemies: Enemy[] = [];
    for (let i = 0; i < 80; i++) {
      const type = types[i % types.length];
      const limbs = combos[i % combos.length];
      enemies.push(
        makeEnemy(i + 1, type, {
          limbs,
          moveState: (i % 9 === 0 ? 'attacking' : i % 13 === 0 ? 'stunned' : 'moving') as EnemyMoveState,
          attackBarricadeId: i % 9 === 0 ? 1 : null,
          x: 1.5 + (i % 10) * 0.4,
          y: 0.8 + Math.floor(i / 10) * 0.5,
          burning: i % 7 === 0,
          hitFlash: i % 11 === 0 ? 0.8 : 0,
        }),
      );
    }
    const barricade: Barricade = {
      id: 1,
      tier: 3,
      cell: { x: 3, y: 3 },
      x: 3.5,
      y: 3.5,
      hp: 400,
      maxHp: 480,
      totalInvested: 125,
    };
    const state = makeState(enemies, [barricade]);
    const pair = createFakeCanvasPair();
    const { cmd } = makeCmd(pair);
    const start = performance.now();
    for (let frame = 0; frame < 10; frame++) {
      cmd.time = frame / 60;
      cmd.dt = 1 / 60;
      for (const e of enemies) {
        if (e.moveState === 'moving') e.x += e.speed / 60;
      }
      renderer.sync(state, cmd.time, cmd.dt);
      for (const e of enemies) renderer.drawEnemy(cmd, e, state);
      for (let slot = 0; slot < 5; slot++) {
        renderer.drawDefender(cmd, slot, { x: 11.8, y: 0.7 + slot * 0.5 }, enemies[slot], 0.2);
      }
    }
    const elapsed = performance.now() - start;
    expect(pair.raw.balanced).toBe(true);
    expect(pair.rawGlow.balanced).toBe(true);
    expect(pair.raw.stats.nonFinite).toBe(0);
    expect(pair.raw.stats.calls).toBeGreaterThan(1000);
    // Fake canvas overhead is large; this is a smoke budget against pathological loops.
    expect(elapsed).toBeLessThan(4000);
  });
});
