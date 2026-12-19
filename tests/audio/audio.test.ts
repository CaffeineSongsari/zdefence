import { afterEach, describe, expect, it } from 'vitest';
import {
  AudioEngine,
  isBusyEventType,
  MAX_EVENTS_PER_CALL,
  type UiSound,
} from '../../src/audio/audio';
import { AMBIENCE_LAYER_NAMES, MAX_VOICES, type AudioCore } from '../../src/audio/core';
import {
  buildDefenderPlan,
  buildExplosionPlan,
  buildGrenadeLaunchPlan,
  buildMechanicPlan,
  buildMgPlan,
  buildPistolPlan,
  GUN_DURATION_CAPS,
  gunVariant,
  spatialFromPosition,
  type GunSpatial,
  type GunVariant,
} from '../../src/audio/gunPlan';
import { planLayersEnd, type GunPlan } from '../../src/audio/plan';
import type { GameEvent, GamePhase, Settings } from '../../src/game/types';
import {
  FakeAudioContext,
  FakeGainNode,
  FakeOscillatorNode,
  FakeStereoPannerNode,
  type FakeAudioNode,
  type FakeScheduledSource,
  findInput,
  installBrokenAudio,
  installFakeAudio,
  installNoAudio,
  lastFakeContext,
  uninstallFakeAudio,
} from './fakeAudio';

afterEach(() => {
  uninstallFakeAudio();
});

/* ------------------------------------------------------------------ */
/* Fixtures                                                            */
/* ------------------------------------------------------------------ */

/** Typed samples covering all 26 GameEvent types (plus a few variants). */
const ALL_EVENTS: GameEvent[] = [
  { type: 'shot', towerId: 1, towerType: 'pistol', level: 1, fromX: 3, fromY: 2, toX: 5, toY: 4 },
  { type: 'shot', towerId: 2, towerType: 'mg', level: 2, fromX: 4, fromY: 3, toX: 6, toY: 4 },
  { type: 'shot', towerId: 3, towerType: 'grenade', level: 3, fromX: 5, fromY: 2, toX: 7, toY: 5 },
  { type: 'defenderShot', slot: 0, fromX: 12, fromY: 1, toX: 9, toY: 2 },
  {
    type: 'grenadeLaunched',
    projectileId: 1,
    fromX: 5,
    fromY: 2,
    toX: 7,
    toY: 5,
    duration: 0.8,
    level: 3,
  },
  { type: 'explosion', x: 7, y: 5, radius: 1.4, kind: 'grenade', level: 3 },
  { type: 'explosion', x: 8, y: 5, radius: 1.0, kind: 'chain', level: 4 },
  { type: 'damage', enemyId: 10, enemyType: 'walker', x: 6, y: 4, damage: 12, kind: 'pistol' },
  {
    type: 'limbSevered',
    enemyId: 10,
    enemyType: 'walker',
    limb: 'leftArm',
    x: 6,
    y: 4,
    kind: 'grenade',
  },
  {
    type: 'enemyKilled',
    enemyId: 10,
    enemyType: 'brute',
    x: 6,
    y: 4,
    kind: 'grenade',
    reward: 15,
    limbs: { leftArm: true, rightArm: true, leftLeg: false, rightLeg: true },
  },
  { type: 'enemyBreached', enemyId: 11, enemyType: 'runner', x: 12, y: 2, damage: 8, coreHp: 72 },
  { type: 'bossPhase', enemyId: 20, phase: 2, x: 7, y: 4 },
  { type: 'scream', enemyId: 12, x: 5, y: 5, radius: 2.5 },
  { type: 'barricadeBuilt', id: 1, tier: 1, x: 4, y: 4 },
  { type: 'barricadeUpgraded', id: 1, tier: 2, x: 4, y: 4 },
  { type: 'barricadeHit', id: 1, tier: 2, x: 4, y: 4 },
  { type: 'barricadeBroken', id: 1, tier: 2, x: 4, y: 4 },
  { type: 'barricadeSold', id: 1, x: 4, y: 4, refund: 20 },
  { type: 'towerBuilt', id: 2, towerType: 'mg', level: 1, padIndex: 0, x: 3, y: 3 },
  { type: 'towerUpgraded', id: 2, towerType: 'mg', level: 2, x: 3, y: 3 },
  { type: 'towerSold', id: 2, towerType: 'mg', x: 3, y: 3, refund: 40 },
  { type: 'baseUpgraded', track: 'fortify', level: 1, cost: 50 },
  { type: 'repairAll', cost: 12, repaired: 5 },
  { type: 'waveStart', wave: 3, total: 20, isBoss: false, name: 'Test' },
  { type: 'waveClear', wave: 3, reward: 70, nextWave: 4 },
  { type: 'abilityFlare', x: 6, y: 4, radius: 2.3, stunDuration: 2.5 },
  { type: 'abilityOverdrive', duration: 6 },
  { type: 'victory', wave: 12 },
  { type: 'defeat', wave: 5, kills: 42 },
  // Variants
  { type: 'bossPhase', enemyId: 21, phase: 3, x: 7, y: 4 },
  { type: 'waveStart', wave: 12, total: 30, isBoss: true, name: 'Boss' },
];

function makeSettings(volume: number, muted: boolean): Settings {
  return { volume, muted, grain: true, shake: true, reducedMotion: false };
}

/* ------------------------------------------------------------------ */
/* Harness / graph helpers                                             */
/* ------------------------------------------------------------------ */

/** Reach the engine's private AudioCore (TS `private` is compile-time only). */
function coreOf(engine: AudioEngine): AudioCore {
  return (engine as unknown as { core: AudioCore }).core;
}

function snapSources(ctx: FakeAudioContext): Set<FakeScheduledSource> {
  return new Set(ctx.sources());
}

function newSources(
  ctx: FakeAudioContext,
  before: Set<FakeScheduledSource>,
): FakeScheduledSource[] {
  return ctx.sources().filter((s) => !before.has(s));
}

/** Send `events` and return how many new sources were created. */
function countPlayed(
  engine: AudioEngine,
  ctx: FakeAudioContext,
  events: readonly GameEvent[],
): number {
  const before = snapSources(ctx);
  engine.handleEvents(events);
  return newSources(ctx, before).length;
}

/** Master gain = the gain node feeding the compressor (compressor -> destination). */
function masterGain(ctx: FakeAudioContext): FakeGainNode {
  const comp = findInput(ctx.destination, (n) => n.kind === 'compressor');
  if (!comp) throw new Error('compressor not found upstream of destination');
  const master = comp.inputs.find((n) => n.kind === 'gain');
  if (!master) throw new Error('master gain not found feeding the compressor');
  return master as FakeGainNode;
}

/**
 * Ambience layers in documented order (AMBIENCE_LAYER_NAMES from core.ts).
 * Must be called before SFX voices pile gain nodes into the SFX bus.
 */
function ambienceLayers(ctx: FakeAudioContext): FakeGainNode[] {
  const master = masterGain(ctx);
  const expected = AMBIENCE_LAYER_NAMES.length;
  for (const input of master.inputs) {
    if (input.kind !== 'gain') continue;
    if (input.inputs.length === expected && input.inputs.every((n) => n.kind === 'gain')) {
      return input.inputs as FakeGainNode[];
    }
  }
  throw new Error(`ambience bus with ${expected} layer gains not found`);
}

/** Named ambience layer lookup (throws if the core layer list changed unexpectedly). */
function ambienceLayer(
  layers: FakeGainNode[],
  name: (typeof AMBIENCE_LAYER_NAMES)[number],
): FakeGainNode {
  const idx = AMBIENCE_LAYER_NAMES.indexOf(name);
  const layer = layers[idx];
  if (!layer) throw new Error(`ambience layer ${name} missing`);
  return layer;
}

/**
 * Peak value scheduled on the envelope GainNode downstream of a created source
 * (source -> [filter] -> gain -> [panner] -> sfx bus).
 */
function peakGainOf(src: FakeScheduledSource): number {
  const first = src.outputs[0];
  const out = first && first.kind === 'gain' ? first : first?.outputs[0];
  if (!out || out.kind !== 'gain') return 0;
  const events = (out as FakeGainNode).gain.events;
  let peak = 0;
  for (const e of events) {
    if (Number.isFinite(e.value) && e.value > peak && e.value <= 2) peak = e.value;
  }
  return peak;
}

function reachesDestination(source: FakeAudioNode, destination: FakeAudioNode): boolean {
  const queue: FakeAudioNode[] = [...source.outputs];
  const seen = new Set<FakeAudioNode>();
  while (queue.length > 0) {
    const cur = queue.shift() as FakeAudioNode;
    if (cur === destination) return true;
    if (seen.has(cur)) continue;
    seen.add(cur);
    for (const out of cur.outputs) queue.push(out);
  }
  return false;
}

async function boot(): Promise<{
  engine: AudioEngine;
  ctx: FakeAudioContext;
  core: AudioCore;
}> {
  installFakeAudio();
  const engine = new AudioEngine();
  await engine.unlock();
  const ctx = lastFakeContext();
  if (!ctx) throw new Error('fake AudioContext was not created');
  return { engine, ctx, core: coreOf(engine) };
}

/* ------------------------------------------------------------------ */
/* Environment guards                                                  */
/* ------------------------------------------------------------------ */

describe('AudioEngine — hostile environments', () => {
  it('is harmless without AudioContext globals', async () => {
    installNoAudio();
    const engine = new AudioEngine();
    await expect(engine.unlock()).resolves.toBeUndefined();
    expect(() => engine.setSettings(makeSettings(0.5, false))).not.toThrow();
    expect(() => engine.handleEvents(ALL_EVENTS)).not.toThrow();
    expect(() => engine.update('combat', 0.5, true, 0.016)).not.toThrow();
    expect(() => engine.update('victory', 1, false, 0.016)).not.toThrow();
    expect(() => engine.playUi('click')).not.toThrow();
    expect(() => engine.playUi('confirm')).not.toThrow();
    expect(() => engine.dispose()).not.toThrow();
    expect(() => engine.dispose()).not.toThrow();
    await expect(engine.unlock()).resolves.toBeUndefined();
    expect(() => engine.handleEvents(ALL_EVENTS)).not.toThrow();
  });

  it('survives an AudioContext constructor that throws', async () => {
    installBrokenAudio();
    const engine = new AudioEngine();
    await expect(engine.unlock()).resolves.toBeUndefined();
    expect(() => engine.handleEvents(ALL_EVENTS)).not.toThrow();
    expect(() => engine.playUi('error')).not.toThrow();
    expect(() => engine.update('combat', 1, false, 0.016)).not.toThrow();
    expect(() => engine.setSettings(makeSettings(0.3, true))).not.toThrow();
    await expect(engine.unlock()).resolves.toBeUndefined();
    expect(() => engine.dispose()).not.toThrow();
  });

  it('survives resume() rejection or a context that stays suspended', async () => {
    for (const resume of ['reject', 'stay-suspended'] as const) {
      installFakeAudio({ resume });
      const engine = new AudioEngine();
      await expect(engine.unlock()).resolves.toBeUndefined();
      const ctx = lastFakeContext();
      expect(ctx).toBeTruthy();
      expect(ctx?.state).not.toBe('running');
      expect(ctx?.resumeCalls ?? 0).toBeGreaterThanOrEqual(1);

      const before = ctx?.sources().length ?? 0;
      const nodesBefore = ctx?.nodes.length ?? 0;
      expect(() => engine.handleEvents(ALL_EVENTS)).not.toThrow();
      expect(() => engine.playUi('click')).not.toThrow();
      expect(() => engine.update('combat', 0.2, true, 0.016)).not.toThrow();
      // Suspended context: no SFX sources/nodes are created and no voices are held.
      expect(ctx?.sources().length).toBe(before);
      expect(ctx?.nodes.length).toBe(nodesBefore);
      expect(coreOf(engine).activeVoiceCount()).toBe(0);
      expect(() => engine.dispose()).not.toThrow();
    }
  });
});

/* ------------------------------------------------------------------ */
/* Lazy unlock                                                         */
/* ------------------------------------------------------------------ */

describe('AudioEngine — unlock', () => {
  it('does not create a context before unlock and lazily creates exactly one', async () => {
    installFakeAudio();
    const engine = new AudioEngine();

    // Constructor + pre-unlock calls are all AudioContext-free.
    engine.setSettings(makeSettings(0.6, false));
    expect(() => engine.update('prep', 1, false, 0.016)).not.toThrow();
    expect(() => engine.update('combat', 0.5, true, 0.016)).not.toThrow();
    expect(() => engine.playUi('click')).not.toThrow();
    expect(() => engine.handleEvents(ALL_EVENTS)).not.toThrow();
    expect(FakeAudioContext.instances.length).toBe(0);

    // Concurrent + repeated unlock still creates a single context.
    const p1 = engine.unlock();
    const p2 = engine.unlock();
    await Promise.all([p1, p2]);
    await engine.unlock();
    expect(FakeAudioContext.instances.length).toBe(1);
    const ctx = lastFakeContext() as FakeAudioContext;
    expect(ctx.state).toBe('running');

    // Events sent before unlock were dropped, not queued.
    expect(coreOf(engine).activeVoiceCount()).toBe(0);
    expect(coreOf(engine).context()).toBe(ctx);
  });
});

/* ------------------------------------------------------------------ */
/* Event coverage                                                      */
/* ------------------------------------------------------------------ */

describe('AudioEngine — events', () => {
  it('plays a sound for every GameEvent type; every source is started, stopped and routed', async () => {
    const { engine, ctx } = await boot();
    expect(ALL_EVENTS.length).toBeGreaterThanOrEqual(26);

    for (const ev of ALL_EVENTS) {
      // Step clear of every throttle window and release previous voices.
      ctx.advance(1);
      ctx.flushEnded();
      const before = snapSources(ctx);
      expect(() => engine.handleEvents([ev])).not.toThrow();
      const created = newSources(ctx, before);
      expect(created.length, `no sound attempted for ${ev.type}`).toBeGreaterThanOrEqual(1);
      // Plan-based sounds have up to 8 layers (grenade explosion); boss waveStart
      // (horn + drone pair + two-tone siren + partial) has 9; all others ≤ 4.
      expect(created.length, `too many sources for ${ev.type}`).toBeLessThanOrEqual(10);
      for (const s of created) {
        expect(s.started, `${ev.type}: source not started`).toBe(true);
        expect(s.stopped, `${ev.type}: source not stopped`).toBe(true);
        expect(s.startTime).not.toBeNull();
        expect(s.stopTime).not.toBeNull();
        expect(s.stopTime as number).toBeGreaterThanOrEqual(s.startTime as number);
      }
      expect(
        created.some((s) => reachesDestination(s, ctx.destination)),
        `${ev.type}: no source reaches the destination`,
      ).toBe(true);
    }
  });

  it('ignores unknown event types and malformed events without throwing', async () => {
    const { engine, ctx, core } = await boot();
    const before = snapSources(ctx);
    const weird = [
      { type: 'totallyUnknown', foo: 1 },
      { type: 'shot', towerId: 9, towerType: 'laser', level: 1, fromX: 0, fromY: 0, toX: 1, toY: 1 },
      {},
      null,
      undefined,
      42,
      'shot',
    ] as unknown as GameEvent[];
    expect(() => engine.handleEvents(weird)).not.toThrow();
    expect(() => engine.handleEvents(null as unknown as GameEvent[])).not.toThrow();
    expect(() => engine.handleEvents(undefined as unknown as GameEvent[])).not.toThrow();
    expect(() => engine.handleEvents('nope' as unknown as GameEvent[])).not.toThrow();
    expect(() => engine.handleEvents([])).not.toThrow();
    expect(newSources(ctx, before).length).toBe(0);
    expect(core.activeVoiceCount()).toBe(0);

    // Event classification helper: busy (throttled) vs rare/unknown.
    for (const t of [
      'shot',
      'defenderShot',
      'explosion',
      'damage',
      'limbSevered',
      'enemyKilled',
      'enemyBreached',
      'bossPhase',
      'scream',
      'barricadeHit',
    ]) {
      expect(isBusyEventType(t), `${t} should be busy`).toBe(true);
    }
    for (const t of ['waveClear', 'victory', 'defeat', 'towerBuilt', 'barricadeBuilt', 'bogus', '', null, 5]) {
      expect(isBusyEventType(t), `${String(t)} should not be busy`).toBe(false);
    }
  });

  it('releases the voice slot and disconnects nodes when the longest source ends', async () => {
    const { engine, ctx, core } = await boot();
    const before = snapSources(ctx);
    engine.handleEvents([{ type: 'barricadeBuilt', id: 1, tier: 1, x: 4, y: 4 }]);
    const created = newSources(ctx, before);
    expect(created.length).toBeGreaterThan(0);
    expect(core.activeVoiceCount()).toBe(1);

    // Only the longest source owns onended cleanup.
    const withHandler = created.filter((s) => typeof s.onended === 'function');
    expect(withHandler.length).toBe(1);

    const ended = ctx.flushEnded();
    expect(ended).toBeGreaterThanOrEqual(1);
    expect(core.activeVoiceCount()).toBe(0);
    for (const s of created) {
      expect(s.disconnected).toBe(true);
    }
    // Flushing again must not double-release or throw.
    expect(() => ctx.flushEnded()).not.toThrow();
    expect(core.activeVoiceCount()).toBe(0);
  });

  it('makes chain explosions shorter and higher-pitched than grenade explosions', async () => {
    const { engine, ctx } = await boot();
    let before = snapSources(ctx);
    engine.handleEvents([{ type: 'explosion', x: 5, y: 5, radius: 1.4, kind: 'grenade', level: 2 }]);
    const grenade = newSources(ctx, before);
    expect(grenade.length).toBeGreaterThan(0);

    ctx.advance(0.1);
    before = snapSources(ctx);
    engine.handleEvents([{ type: 'explosion', x: 6, y: 5, radius: 1.2, kind: 'chain', level: 4 }]);
    const chain = newSources(ctx, before);
    expect(chain.length).toBeGreaterThan(0);

    const span = (srcs: FakeScheduledSource[]): number =>
      Math.max(...srcs.map((s) => (s.stopTime ?? 0) - (s.startTime ?? 0)));
    expect(span(chain)).toBeLessThan(span(grenade));

    const lowestOsc = (srcs: FakeScheduledSource[]): number => {
      const oscs = srcs.filter((s): s is FakeOscillatorNode => s instanceof FakeOscillatorNode);
      return Math.min(...oscs.map((o) => o.frequency.events[0]?.value ?? Infinity));
    };
    expect(chain.some((s) => s instanceof FakeOscillatorNode)).toBe(true);
    expect(lowestOsc(chain)).toBeGreaterThan(lowestOsc(grenade));
  });
});

/* ------------------------------------------------------------------ */
/* Throttling                                                          */
/* ------------------------------------------------------------------ */

describe('AudioEngine — throttling', () => {
  const mg = (towerId: number): GameEvent => ({
    type: 'shot',
    towerId,
    towerType: 'mg',
    level: 1,
    fromX: 2,
    fromY: 2,
    toX: 5,
    toY: 3,
  });

  it('throttles MG shots globally (~50ms) regardless of tower count', async () => {
    const { engine, ctx } = await boot();
    const first = countPlayed(engine, ctx, [mg(1)]);
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThanOrEqual(8);

    // Same instant, other towers: suppressed.
    expect(countPlayed(engine, ctx, [mg(2), mg(3), mg(4)])).toBe(0);

    // Inside the 50ms window: suppressed.
    ctx.advance(0.03);
    expect(countPlayed(engine, ctx, [mg(1)])).toBe(0);

    // Other event keys are unaffected at the same instant.
    ctx.flushEnded();
    expect(
      countPlayed(engine, ctx, [{ type: 'barricadeBuilt', id: 1, tier: 1, x: 3, y: 3 }]),
    ).toBeGreaterThan(0);

    // Past the window (t = 0.06): plays again.
    ctx.advance(0.03);
    expect(countPlayed(engine, ctx, [mg(1)])).toBe(first);

    // Burst of 40 simultaneous MG shots from many towers → still a single sound.
    ctx.advance(0.2);
    const burst: GameEvent[] = Array.from({ length: 40 }, (_, i) => mg(100 + i));
    expect(countPlayed(engine, ctx, burst)).toBe(first);
  });

  it('caps sustained MG fire near 20 shots/second', async () => {
    const { engine, ctx } = await boot();
    let played = 0;
    // 200ms of 10ms frames, 8 MG shots per frame (simulates many towers at 2x speed).
    for (let frame = 0; frame <= 20; frame++) {
      if (frame > 0) ctx.advance(0.01);
      const shots = Array.from({ length: 8 }, (_, i) => mg(i));
      if (countPlayed(engine, ctx, shots) > 0) played++;
    }
    // t = 0, 0.05, 0.10, 0.15, 0.20 → 5 sounds (tolerate float boundaries).
    expect(played).toBeGreaterThanOrEqual(4);
    expect(played).toBeLessThanOrEqual(5);
  });

  it('throttles defenderShot (~60ms), damage (~60ms) and barricadeHit (~90ms) independently', async () => {
    const { engine, ctx } = await boot();
    const def: GameEvent = {
      type: 'defenderShot',
      slot: 0,
      fromX: 12,
      fromY: 1,
      toX: 9,
      toY: 2,
    };
    const dmg: GameEvent = {
      type: 'damage',
      enemyId: 1,
      enemyType: 'walker',
      x: 5,
      y: 5,
      damage: 5,
      kind: 'pistol',
    };
    const hit: GameEvent = { type: 'barricadeHit', id: 1, tier: 1, x: 4, y: 4 };

    // Distinct keys: all three play once at t = 0.
    expect(countPlayed(engine, ctx, [def])).toBeGreaterThan(0);
    expect(countPlayed(engine, ctx, [dmg])).toBeGreaterThan(0);
    expect(countPlayed(engine, ctx, [hit])).toBeGreaterThan(0);

    // Same instant → all suppressed.
    expect(countPlayed(engine, ctx, [def, dmg, hit])).toBe(0);

    // t = 0.05: still inside every window.
    ctx.advance(0.05);
    expect(countPlayed(engine, ctx, [def])).toBe(0);
    expect(countPlayed(engine, ctx, [dmg])).toBe(0);
    expect(countPlayed(engine, ctx, [hit])).toBe(0);

    // t = 0.07: defender + damage allowed, barricadeHit still inside 90ms.
    ctx.advance(0.02);
    expect(countPlayed(engine, ctx, [def])).toBeGreaterThan(0);
    expect(countPlayed(engine, ctx, [dmg])).toBeGreaterThan(0);
    expect(countPlayed(engine, ctx, [hit])).toBe(0);

    // t = 0.10: barricadeHit allowed; defender (last at 0.07) still throttled.
    ctx.advance(0.03);
    expect(countPlayed(engine, ctx, [hit])).toBeGreaterThan(0);
    expect(countPlayed(engine, ctx, [def])).toBe(0);
  });

  it('applies the documented windows to the remaining throttled events', async () => {
    const { engine, ctx } = await boot();
    const cases: Array<{ ev: GameEvent; window: number }> = [
      {
        ev: { type: 'shot', towerId: 1, towerType: 'pistol', level: 1, fromX: 1, fromY: 1, toX: 3, toY: 2 },
        window: 0.035,
      },
      {
        ev: { type: 'shot', towerId: 2, towerType: 'grenade', level: 1, fromX: 1, fromY: 1, toX: 3, toY: 2 },
        window: 0.08,
      },
      {
        ev: { type: 'explosion', x: 5, y: 5, radius: 1.4, kind: 'grenade', level: 1 },
        window: 0.04,
      },
      {
        ev: {
          type: 'enemyKilled',
          enemyId: 1,
          enemyType: 'walker',
          x: 5,
          y: 5,
          kind: 'pistol',
          reward: 5,
          limbs: { leftArm: true, rightArm: true, leftLeg: true, rightLeg: true },
        },
        window: 0.05,
      },
      {
        ev: {
          type: 'limbSevered',
          enemyId: 1,
          enemyType: 'walker',
          limb: 'leftArm',
          x: 5,
          y: 5,
          kind: 'pistol',
        },
        window: 0.045,
      },
      {
        ev: { type: 'enemyBreached', enemyId: 1, enemyType: 'walker', x: 12, y: 2, damage: 5, coreHp: 50 },
        window: 0.15,
      },
      { ev: { type: 'bossPhase', enemyId: 9, phase: 2, x: 5, y: 5 }, window: 0.25 },
      { ev: { type: 'scream', enemyId: 3, x: 5, y: 5, radius: 2 }, window: 0.4 },
    ];

    for (const { ev, window } of cases) {
      ctx.advance(1);
      ctx.flushEnded();
      expect(countPlayed(engine, ctx, [ev]), `${ev.type}: first play`).toBeGreaterThan(0);
      expect(countPlayed(engine, ctx, [ev]), `${ev.type}: same-time replay`).toBe(0);
      ctx.advance(window - 0.015);
      expect(countPlayed(engine, ctx, [ev]), `${ev.type}: inside window`).toBe(0);
      ctx.advance(0.025);
      expect(countPlayed(engine, ctx, [ev]), `${ev.type}: after window`).toBeGreaterThan(0);
    }
  });

  it('does not throttle rare events', async () => {
    const { engine, ctx } = await boot();
    const single = countPlayed(engine, ctx, [{ type: 'barricadeBuilt', id: 1, tier: 1, x: 4, y: 4 }]);
    expect(single).toBeGreaterThan(0);

    // Two identical-type rare events at the same instant both play.
    const both = countPlayed(engine, ctx, [
      { type: 'barricadeBuilt', id: 2, tier: 2, x: 5, y: 4 },
      { type: 'barricadeBuilt', id: 3, tier: 3, x: 6, y: 4 },
    ]);
    expect(both).toBe(single * 2);

    // Repeated rare stingers both play.
    const v1 = countPlayed(engine, ctx, [{ type: 'victory', wave: 12 }]);
    const v2 = countPlayed(engine, ctx, [{ type: 'victory', wave: 12 }]);
    expect(v1).toBeGreaterThan(0);
    expect(v2).toBe(v1);
  });
});

/* ------------------------------------------------------------------ */
/* Voice cap + batch cap                                               */
/* ------------------------------------------------------------------ */

describe('AudioEngine — workload caps', () => {
  it('never exceeds MAX_VOICES under floods, including over-time bursts', async () => {
    const { engine, ctx, core } = await boot();

    // 40 unthrottled rare events in one call at the same instant.
    const before = snapSources(ctx);
    const flood: GameEvent[] = Array.from(
      { length: 40 },
      (_, i): GameEvent => ({
        type: 'towerBuilt',
        id: i,
        towerType: 'pistol',
        level: 1,
        padIndex: i % 10,
        x: 2,
        y: 2,
      }),
    );
    expect(() => engine.handleEvents(flood)).not.toThrow();
    expect(core.activeVoiceCount()).toBe(MAX_VOICES);
    expect(newSources(ctx, before).length).toBeLessThanOrEqual(MAX_VOICES * 10);

    // Over-time bursts: advance a little each batch so throttles reopen, but not
    // enough for earlier voices to expire. Extra sounds must be skipped silently.
    const mixed: GameEvent[] = [
      { type: 'explosion', x: 5, y: 5, radius: 1.4, kind: 'grenade', level: 4 },
      { type: 'barricadeBuilt', id: 1, tier: 4, x: 4, y: 4 },
      { type: 'towerUpgraded', id: 1, towerType: 'grenade', level: 4, x: 2, y: 2 },
      { type: 'shot', towerId: 1, towerType: 'mg', level: 4, fromX: 1, fromY: 1, toX: 3, toY: 3 },
      { type: 'waveStart', wave: 12, total: 30, isBoss: true, name: 'Boss' },
      { type: 'scream', enemyId: 1, x: 5, y: 5, radius: 2 },
    ];
    for (let i = 0; i < 40; i++) {
      ctx.advance(0.015);
      expect(() => engine.handleEvents(mixed)).not.toThrow();
      expect(core.activeVoiceCount()).toBeLessThanOrEqual(MAX_VOICES);
    }

    // Once the clock passes every sound's maximum duration, slots free up again.
    ctx.advance(2);
    ctx.flushEnded();
    expect(core.activeVoiceCount()).toBe(0);
    expect(
      countPlayed(engine, ctx, [{ type: 'barricadeBuilt', id: 9, tier: 1, x: 4, y: 4 }]),
    ).toBeGreaterThan(0);
  });

  it('uses two-pass dispatch: rare events are never starved by busy bursts, and each pass is capped', async () => {
    const { engine, ctx, core } = await boot();
    const mg: GameEvent = {
      type: 'shot',
      towerId: 1,
      towerType: 'mg',
      level: 1,
      fromX: 1,
      fromY: 1,
      toX: 2,
      toY: 2,
    };

    // (a) MAX_EVENTS_PER_CALL MG shots followed by 5 barricadeBuilt events.
    // Pass 1 lets every rare event through even though they sit past the old slice.
    const cappedBatch: GameEvent[] = [
      ...Array.from({ length: MAX_EVENTS_PER_CALL }, () => mg),
      ...Array.from(
        { length: 5 },
        (_, i): GameEvent => ({ type: 'barricadeBuilt', id: i + 1, tier: 1, x: 3, y: 3 }),
      ),
    ];
    let before = snapSources(ctx);
    expect(() => engine.handleEvents(cappedBatch)).not.toThrow();
    let created = newSources(ctx, before);
    expect(core.activeVoiceCount()).toBe(6); // 1 MG voice + 5 barricade voices
    expect(created.length).toBeGreaterThan(5 * 4); // all 5 barricades + the single MG sound
    expect(created.every((s) => s.started && s.stopped)).toBe(true);
    ctx.advance(2);
    ctx.flushEnded();
    expect(core.activeVoiceCount()).toBe(0);

    // Baseline: how many sources a single MG sound creates.
    const mgSources = countPlayed(engine, ctx, [mg]);
    expect(mgSources).toBeGreaterThan(0);
    expect(mgSources).toBeLessThanOrEqual(8);

    // (b) 200 MG shots followed by waveClear → waveClear still plays on top of 1 MG sound.
    ctx.advance(2);
    ctx.flushEnded();
    before = snapSources(ctx);
    engine.handleEvents([
      ...Array.from({ length: 200 }, () => mg),
      { type: 'waveClear', wave: 3, reward: 70, nextWave: 4 },
    ]);
    created = newSources(ctx, before);
    expect(core.activeVoiceCount()).toBe(2); // 1 MG voice + waveClear voice
    expect(created.length).toBeGreaterThan(mgSources);
    expect(created.length).toBeLessThanOrEqual(mgSources + 4);

    // (b') 200 MG shots followed by victory → the victory stinger still plays.
    ctx.advance(2);
    ctx.flushEnded();
    before = snapSources(ctx);
    engine.handleEvents([...Array.from({ length: 200 }, () => mg), { type: 'victory', wave: 12 }]);
    created = newSources(ctx, before);
    expect(core.activeVoiceCount()).toBe(2); // 1 MG voice + victory voice
    expect(created.length).toBeGreaterThan(mgSources);
    expect(created.length).toBeLessThanOrEqual(mgSources + 4);
    ctx.advance(2);
    ctx.flushEnded();

    // (c) 500 mixed events in one call: no throw, bounded sources, voices capped.
    const big: GameEvent[] = Array.from({ length: 500 }, (_, i) => ALL_EVENTS[i % ALL_EVENTS.length]);
    before = snapSources(ctx);
    expect(() => engine.handleEvents(big)).not.toThrow();
    created = newSources(ctx, before);
    expect(created.length).toBeGreaterThan(0);
    expect(created.length).toBeLessThanOrEqual(MAX_VOICES * 10);
    expect(core.activeVoiceCount()).toBeLessThanOrEqual(MAX_VOICES);
    expect(created.every((s) => s.started && s.stopped)).toBe(true);
    ctx.advance(3);
    ctx.flushEnded();

    // (d) Rare-pass + voice cap: 150 rare towerBuilt events → at most MAX_VOICES voices.
    const towerBatch: GameEvent[] = Array.from(
      { length: 150 },
      (_, i): GameEvent => ({
        type: 'towerBuilt',
        id: i,
        towerType: 'pistol',
        level: 1,
        padIndex: i % 10,
        x: 2,
        y: 2,
      }),
    );
    expect(() => engine.handleEvents(towerBatch)).not.toThrow();
    expect(core.activeVoiceCount()).toBe(MAX_VOICES);
    ctx.advance(3);
    ctx.flushEnded();
    expect(core.activeVoiceCount()).toBe(0);

    // (d') Busy-pass cap: MAX_EVENTS_PER_CALL MG entries + 50 screams at the end.
    // The screams sit past the busy cap, so they must not be dispatched at all.
    before = snapSources(ctx);
    engine.handleEvents([
      ...Array.from({ length: MAX_EVENTS_PER_CALL }, () => mg),
      ...Array.from(
        { length: 50 },
        (_, i): GameEvent => ({ type: 'scream', enemyId: i, x: 5, y: 5, radius: 2 }),
      ),
    ]);
    created = newSources(ctx, before);
    expect(core.activeVoiceCount()).toBe(1); // MG only; no scream voice
    expect(created.length).toBe(mgSources);
  });
});

/* ------------------------------------------------------------------ */
/* Settings                                                            */
/* ------------------------------------------------------------------ */

describe('AudioEngine — setSettings', () => {
  it('defaults to a moderate master volume and drives the master gain to 0 for volume 0 / muted', async () => {
    const { engine, ctx } = await boot();
    const master = masterGain(ctx);
    expect(master.gain.lastValue).toBeGreaterThan(0);
    expect(master.gain.lastValue).toBeLessThan(1);

    // volume 0 → silent.
    engine.setSettings(makeSettings(0, false));
    expect(master.gain.lastValue).toBe(0);

    // muted → silent regardless of volume.
    engine.setSettings(makeSettings(1, true));
    expect(master.gain.lastValue).toBe(0);

    // unmuted → audible again, within (0, 1].
    engine.setSettings(makeSettings(0.8, false));
    const normal = master.gain.lastValue;
    expect(normal).toBeGreaterThan(0);
    expect(normal).toBeLessThanOrEqual(1);

    // Clamp > 1.
    engine.setSettings(makeSettings(5, false));
    expect(master.gain.lastValue).toBeLessThanOrEqual(1);
    expect(master.gain.lastValue).toBeGreaterThanOrEqual(normal);
    expect(master.gain.lastValue).toBeGreaterThan(0);

    // Clamp negative → 0.
    engine.setSettings(makeSettings(-3, false));
    expect(master.gain.lastValue).toBe(0);

    // NaN / Infinity / partial / garbage never throw and stay finite in range.
    const badInputs: unknown[] = [
      { volume: NaN, muted: false },
      { volume: Infinity, muted: false },
      { volume: -Infinity, muted: true },
      { muted: false },
      {},
      { volume: 'loud', muted: 0 },
      { volume: null, muted: undefined },
      null,
      undefined,
    ];
    for (const bad of badInputs) {
      expect(() => engine.setSettings(bad as Settings)).not.toThrow();
      const v = master.gain.lastValue;
      expect(Number.isFinite(v)).toBe(true);
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(1);
    }
  });

  it('remembers settings applied before unlock and applies them when the graph is built', async () => {
    installFakeAudio();
    const engine = new AudioEngine();
    engine.setSettings(makeSettings(0, true));
    await engine.unlock();
    const ctx = lastFakeContext() as FakeAudioContext;
    const master = masterGain(ctx);
    // Built muted + volume 0 → silent from the very first sample.
    expect(master.gain.lastValue).toBe(0);

    engine.setSettings(makeSettings(0.8, false));
    const audible = master.gain.lastValue;
    expect(audible).toBeGreaterThan(0);
    expect(audible).toBeLessThanOrEqual(1);

    engine.setSettings(makeSettings(0, false));
    expect(master.gain.lastValue).toBe(0);
  });
});

/* ------------------------------------------------------------------ */
/* Ambience / update                                                   */
/* ------------------------------------------------------------------ */

describe('AudioEngine — update / ambience', () => {
  it('remembers pre-unlock update() state and applies it once the graph is built', async () => {
    installFakeAudio();
    const engine = new AudioEngine();
    engine.update('combat', 1, true, 0.016);
    await engine.unlock();
    const ctx = lastFakeContext() as FakeAudioContext;
    const layers = ambienceLayers(ctx);
    expect(layers.length).toBe(AMBIENCE_LAYER_NAMES.length);
    // Boss layer is live immediately because bossActive was remembered.
    expect(ambienceLayer(layers, 'boss').gain.value).toBeGreaterThan(0.01);
    // Drone layer is present at combat level; feed-soundscape layers are seeded too.
    expect(ambienceLayer(layers, 'drone').gain.value).toBeGreaterThan(0.01);
    expect(ambienceLayer(layers, 'buzz').gain.value).toBeGreaterThan(0);
    expect(ambienceLayer(layers, 'static').gain.value).toBeGreaterThan(0);
    expect(ambienceLayer(layers, 'motor').gain.value).toBeGreaterThan(0);
  });

  it('moves ambience layers through prep → combat → boss → low core → victory/defeat → prep', async () => {
    const { engine, ctx } = await boot();
    const layers = ambienceLayers(ctx);
    expect(layers.length).toBe(AMBIENCE_LAYER_NAMES.length);
    const drone = ambienceLayer(layers, 'drone');
    const wind = ambienceLayer(layers, 'wind');
    const hum = ambienceLayer(layers, 'hum');
    const boss = ambienceLayer(layers, 'boss');
    const heartbeat = ambienceLayer(layers, 'heartbeat');
    const tinnitus = ambienceLayer(layers, 'tinnitus');
    const alarm = ambienceLayer(layers, 'alarm');
    const swarm = ambienceLayer(layers, 'swarm');

    // Initial remembered state is prep: boss/heartbeat silent, drone audible.
    // (Swarm density starts at 0 and ramps up once updateAmbience() runs.)
    expect(boss.gain.lastValue).toBe(0);
    expect(drone.gain.lastValue).toBeGreaterThan(0);
    expect(swarm.gain.lastValue).toBe(0);

    // combat, healthy core, no boss.
    engine.update('combat', 1, false, 0.016);
    expect(drone.gain.lastValue).toBeGreaterThan(0);
    expect(wind.gain.lastValue).toBeGreaterThan(0);
    expect(hum.gain.lastValue).toBeGreaterThan(0);
    expect(boss.gain.lastValue).toBe(0);
    expect(heartbeat.gain.lastValue).toBe(0);
    const combatDrone = drone.gain.lastValue;

    // boss fight: boss tension layer wakes up.
    engine.update('combat', 1, true, 0.016);
    expect(boss.gain.lastValue).toBeGreaterThan(0.01);
    expect(drone.gain.lastValue).toBeGreaterThanOrEqual(combatDrone);

    // low core, back to normal enemy wave: boss layer drops, pulse layers wake.
    engine.update('combat', 0.1, false, 0.016);
    expect(boss.gain.lastValue).toBe(0);
    expect(heartbeat.gain.lastValue).toBeGreaterThan(0);
    expect(alarm.gain.lastValue).toBeGreaterThan(0);
    expect(tinnitus.gain.lastValue).toBeGreaterThan(0);

    // Repeated low-core frames (heartbeat / alarm scheduling) never throw.
    for (let i = 0; i < 30; i++) {
      expect(() => engine.update('combat', 0.05, true, 0.1)).not.toThrow();
    }

    // A dispatched combat event raises the swarm layer target.
    engine.update('combat', 1, false, 0.016);
    const swarmBefore = swarm.gain.lastValue;
    engine.handleEvents([{ type: 'scream', enemyId: 1, x: 5, y: 5, radius: 2 }]);
    expect(swarm.gain.lastValue).toBeGreaterThan(swarmBefore);
    ctx.flushEnded();

    // victory → ambience fades to silence (all layers, including feed layers).
    engine.update('victory', 1, false, 0.016);
    for (const layer of layers) expect(layer.gain.lastValue).toBe(0);

    // defeat → stays silent.
    engine.update('defeat', 1, false, 0.016);
    for (const layer of layers) expect(layer.gain.lastValue).toBe(0);

    // back to prep → bed returns, pulse/boss layers silent.
    engine.update('prep', 1, false, 0.016);
    expect(drone.gain.lastValue).toBeGreaterThan(0);
    expect(boss.gain.lastValue).toBe(0);
    expect(heartbeat.gain.lastValue).toBe(0);
    expect(alarm.gain.lastValue).toBe(0);
  });

  it('tolerates weird update() arguments before and after unlock', async () => {
    installFakeAudio();
    const engine = new AudioEngine();
    expect(() => engine.update('bogus' as GamePhase, NaN, true, NaN)).not.toThrow();
    expect(() => engine.update('prep', -5, false, -1)).not.toThrow();
    await engine.unlock();
    expect(() => engine.update('combat', NaN, true, NaN)).not.toThrow();
    expect(() => engine.update('combat', 99, false, Infinity)).not.toThrow();
    expect(() => engine.update(null as unknown as GamePhase, 0.5, false, 0.016)).not.toThrow();
  });
});

/* ------------------------------------------------------------------ */
/* Swarm activity wiring (events -> core.boostSwarm)                   */
/* ------------------------------------------------------------------ */

describe('AudioEngine — swarm activity wiring', () => {
  /** Advance ambience in ≤0.25 s steps (core clamps dt to 0.25 s). */
  function runUpdate(engine: AudioEngine, phase: GamePhase, seconds: number, boss = false): void {
    let left = seconds;
    while (left > 1e-9) {
      const step = Math.min(0.25, left);
      engine.update(phase, 1, boss, step);
      left -= step;
    }
  }

  it('raises swarmLevel on a scream, decays over update frames, and ignores neutral events', async () => {
    const { engine, ctx, core } = await boot();
    const swarmLayer = ambienceLayer(ambienceLayers(ctx), 'swarm');

    // Settle into steady combat ambience (density ramps 0.35 → 0.7, boost 0).
    runUpdate(engine, 'combat', 6);
    const baseline = core.swarmLevel();
    expect(baseline).toBeGreaterThan(0.5);
    expect(baseline).toBeLessThanOrEqual(0.9);
    expect(swarmLayer.gain.lastValue).toBeGreaterThan(0);

    // Neutral event (no mapped boost): swarm level and layer target unchanged.
    const layerBeforeNeutral = swarmLayer.gain.lastValue;
    engine.handleEvents([{ type: 'baseUpgraded', track: 'fortify', level: 1, cost: 50 }]);
    expect(core.swarmLevel()).toBeCloseTo(baseline, 6);
    expect(swarmLayer.gain.lastValue).toBe(layerBeforeNeutral);
    ctx.flushEnded();

    // Scream: +0.08, visible immediately in swarmLevel() and in the swarm layer target.
    const layerBeforeScream = swarmLayer.gain.lastValue;
    engine.handleEvents([{ type: 'scream', enemyId: 1, x: 5, y: 5, radius: 2 }]);
    const afterScream = core.swarmLevel();
    expect(afterScream - baseline).toBeCloseTo(0.08, 5);
    expect(swarmLayer.gain.lastValue).toBeGreaterThan(layerBeforeScream);

    // Throttled-out second scream at the same instant adds nothing.
    engine.handleEvents([{ type: 'scream', enemyId: 2, x: 6, y: 6, radius: 2 }]);
    expect(core.swarmLevel() - baseline).toBeCloseTo(0.08, 5);

    // Decays across update frames without events (τ = 1.8 s → ×0.33 after 2 s).
    runUpdate(engine, 'combat', 2);
    const afterDecay = core.swarmLevel();
    expect(afterDecay).toBeLessThan(afterScream - 0.02);
    expect(afterDecay).toBeGreaterThan(baseline);
    expect(afterDecay).toBeLessThan(baseline + 0.08 * 0.6);

    // Long quiet stretch settles back to the combat baseline.
    runUpdate(engine, 'combat', 12);
    expect(Math.abs(core.swarmLevel() - baseline)).toBeLessThan(0.005);

    // Malformed / unknown events stay safe and do not boost.
    const beforeJunk = core.swarmLevel();
    const junk = [null, undefined, 42, { type: 'nope' }, {}, 'scream'] as unknown as GameEvent[];
    expect(() => engine.handleEvents(junk)).not.toThrow();
    expect(core.swarmLevel()).toBeCloseTo(beforeJunk, 6);
  });

  it('applies the documented swarm boost per dispatched event type and none for unlisted types', async () => {
    const { engine, ctx, core } = await boot();
    // Settle into combat (density reaches the 0.7 target well within 6 s).
    runUpdate(engine, 'combat', 6);

    const allLimbs = { leftArm: true, rightArm: true, leftLeg: true, rightLeg: true };
    const cases: Array<{ name: string; ev: GameEvent; boost: number }> = [
      {
        name: 'waveStart',
        ev: { type: 'waveStart', wave: 3, total: 20, isBoss: false, name: 'Normal' },
        boost: 0.06,
      },
      {
        name: 'waveStart boss',
        ev: { type: 'waveStart', wave: 12, total: 30, isBoss: true, name: 'Boss' },
        boost: 0.14,
      },
      { name: 'bossPhase', ev: { type: 'bossPhase', enemyId: 1, phase: 2, x: 5, y: 5 }, boost: 0.12 },
      { name: 'scream', ev: { type: 'scream', enemyId: 1, x: 5, y: 5, radius: 2 }, boost: 0.08 },
      {
        name: 'enemyKilled',
        ev: {
          type: 'enemyKilled',
          enemyId: 1,
          enemyType: 'walker',
          x: 5,
          y: 5,
          kind: 'pistol',
          reward: 5,
          limbs: allLimbs,
        },
        boost: 0.05,
      },
      {
        name: 'enemyBreached',
        ev: { type: 'enemyBreached', enemyId: 1, enemyType: 'walker', x: 12, y: 2, damage: 5, coreHp: 50 },
        boost: 0.08,
      },
      {
        name: 'limbSevered',
        ev: {
          type: 'limbSevered',
          enemyId: 1,
          enemyType: 'walker',
          limb: 'leftArm',
          x: 5,
          y: 5,
          kind: 'pistol',
        },
        boost: 0.03,
      },
      {
        name: 'explosion',
        ev: { type: 'explosion', x: 5, y: 5, radius: 1.4, kind: 'grenade', level: 2 },
        boost: 0.04,
      },
      {
        name: 'shot pistol',
        ev: { type: 'shot', towerId: 1, towerType: 'pistol', level: 1, fromX: 5, fromY: 5, toX: 4, toY: 4 },
        boost: 0.015,
      },
      {
        name: 'shot mg',
        ev: { type: 'shot', towerId: 2, towerType: 'mg', level: 1, fromX: 5, fromY: 5, toX: 4, toY: 4 },
        boost: 0.015,
      },
      {
        name: 'shot grenade',
        ev: { type: 'shot', towerId: 3, towerType: 'grenade', level: 1, fromX: 5, fromY: 5, toX: 4, toY: 4 },
        boost: 0.015,
      },
      {
        name: 'defenderShot',
        ev: { type: 'defenderShot', slot: 0, fromX: 12, fromY: 1, toX: 9, toY: 2 },
        boost: 0.01,
      },
      {
        name: 'damage',
        ev: { type: 'damage', enemyId: 1, enemyType: 'walker', x: 5, y: 5, damage: 5, kind: 'pistol' },
        boost: 0.015,
      },
      {
        name: 'barricadeBroken',
        ev: { type: 'barricadeBroken', id: 1, tier: 1, x: 4, y: 4 },
        boost: 0.04,
      },
    ];

    for (const c of cases) {
      // Let the previous boost decay (τ = 1.8 s; 8 s → < 1 % left) so no clamp occurs.
      runUpdate(engine, 'combat', 8);
      const before = core.swarmLevel();
      expect(() => engine.handleEvents([c.ev])).not.toThrow();
      const delta = core.swarmLevel() - before;
      expect(delta, `${c.name} swarm boost`).toBeCloseTo(c.boost, 5);
      ctx.flushEnded();
    }

    // Neutral / unlisted event types never boost.
    runUpdate(engine, 'combat', 10);
    const beforeNeutral = core.swarmLevel();
    const neutral: GameEvent[] = [
      { type: 'barricadeBuilt', id: 1, tier: 1, x: 4, y: 4 },
      { type: 'barricadeUpgraded', id: 1, tier: 2, x: 4, y: 4 },
      { type: 'barricadeHit', id: 1, tier: 2, x: 4, y: 4 },
      { type: 'barricadeSold', id: 1, x: 4, y: 4, refund: 10 },
      { type: 'towerBuilt', id: 1, towerType: 'pistol', level: 1, padIndex: 0, x: 3, y: 3 },
      { type: 'towerUpgraded', id: 1, towerType: 'pistol', level: 2, x: 3, y: 3 },
      { type: 'towerSold', id: 1, towerType: 'pistol', x: 3, y: 3, refund: 10 },
      {
        type: 'grenadeLaunched',
        projectileId: 1,
        fromX: 4,
        fromY: 4,
        toX: 8,
        toY: 5,
        duration: 0.8,
        level: 1,
      },
      { type: 'baseUpgraded', track: 'fortify', level: 1, cost: 50 },
      { type: 'repairAll', cost: 10, repaired: 3 },
      { type: 'waveClear', wave: 3, reward: 60, nextWave: 4 },
      { type: 'abilityFlare', x: 6, y: 4, radius: 2.3, stunDuration: 2 },
      { type: 'abilityOverdrive', duration: 6 },
      { type: 'victory', wave: 12 },
    ];
    expect(() => engine.handleEvents(neutral)).not.toThrow();
    expect(core.swarmLevel()).toBeCloseTo(beforeNeutral, 6);
  });
});

/* ------------------------------------------------------------------ */
/* UI sounds                                                           */
/* ------------------------------------------------------------------ */

describe('AudioEngine — playUi', () => {
  it('plays all four kinds, throttles click lightly, ignores unknown kinds', async () => {
    const { engine, ctx } = await boot();
    const kinds: UiSound[] = ['click', 'select', 'error', 'confirm'];
    const counts: number[] = [];

    for (const kind of kinds) {
      ctx.advance(0.05);
      ctx.flushEnded();
      const before = snapSources(ctx);
      expect(() => engine.playUi(kind)).not.toThrow();
      const created = newSources(ctx, before);
      expect(created.length, `ui ${kind} produced no sound`).toBeGreaterThan(0);
      expect(created.every((s) => s.started && s.stopped)).toBe(true);
      counts.push(created.length);
    }

    // Unknown kinds → silent no-op.
    ctx.advance(0.05);
    const beforeUnknown = snapSources(ctx);
    expect(() => engine.playUi('bogus' as UiSound)).not.toThrow();
    expect(() => engine.playUi(undefined as unknown as UiSound)).not.toThrow();
    expect(() => engine.playUi(42 as unknown as UiSound)).not.toThrow();
    expect(newSources(ctx, beforeUnknown).length).toBe(0);

    // Light throttle: two clicks at the same instant → one sound.
    ctx.advance(0.05);
    ctx.flushEnded();
    const beforeClicks = snapSources(ctx);
    engine.playUi('click');
    expect(newSources(ctx, beforeClicks).length).toBe(counts[0]);
    engine.playUi('click');
    expect(newSources(ctx, beforeClicks).length).toBe(counts[0]);

    // Past ~25ms the next click plays again.
    ctx.advance(0.03);
    engine.playUi('click');
    expect(newSources(ctx, beforeClicks).length).toBe(counts[0] * 2);
  });

  it('is harmless before unlock and silent after dispose', async () => {
    installFakeAudio();
    const engine = new AudioEngine();
    expect(() => engine.playUi('click')).not.toThrow();
    expect(FakeAudioContext.instances.length).toBe(0);
    await engine.unlock();
    const ctx = lastFakeContext() as FakeAudioContext;

    engine.dispose();
    const nodesBefore = ctx.nodes.length;
    for (const kind of ['click', 'select', 'error', 'confirm'] as UiSound[]) {
      ctx.advance(1);
      expect(() => engine.playUi(kind)).not.toThrow();
    }
    expect(ctx.nodes.length).toBe(nodesBefore);
  });

  it('plays the sensor-feed palette: four distinct quiet cues that release their voice slot', async () => {
    const { engine, ctx, core } = await boot();
    const kinds: UiSound[] = ['click', 'select', 'error', 'confirm'];
    const sourceCounts: number[] = [];
    const spans: number[] = [];
    const spanOf = (srcs: FakeScheduledSource[]): number =>
      Math.max(...srcs.map((s) => s.stopTime ?? 0)) - Math.min(...srcs.map((s) => s.startTime ?? 0));

    for (const kind of kinds) {
      ctx.advance(0.2);
      ctx.flushEnded();
      const before = snapSources(ctx);
      expect(() => engine.playUi(kind)).not.toThrow();
      const created = newSources(ctx, before);
      expect(created.length, `ui ${kind}`).toBeGreaterThanOrEqual(2);
      expect(created.every((s) => s.started && s.stopped)).toBe(true);
      expect(created.some((s) => reachesDestination(s, ctx.destination))).toBe(true);
      expect(core.activeVoiceCount(), `ui ${kind} holds one voice`).toBe(1);

      for (const s of created) {
        const peak = peakGainOf(s);
        expect(peak, `ui ${kind} layer peak`).toBeGreaterThan(0);
        expect(peak, `ui ${kind} layer peak too loud`).toBeLessThan(0.25);
        if (s instanceof FakeOscillatorNode) {
          // No tin-can ring: no UI tone starts inside the 2–4 kHz band.
          const f = s.frequency.events[0]?.value ?? 0;
          expect(f >= 2000 && f <= 4000, `ui ${kind} tone ${f} Hz in 2–4 kHz band`).toBe(false);
        }
      }

      sourceCounts.push(created.length);
      spans.push(spanOf(created));

      // Finishes cleanly and releases its voice slot.
      ctx.advance(0.5);
      ctx.flushEnded();
      expect(core.activeVoiceCount(), `ui ${kind} released its voice`).toBe(0);
    }

    // Duration budgets (span includes the renderer's 20 ms stop tail).
    expect(spans[0], 'click too long').toBeLessThanOrEqual(0.07); // ≤ 0.05 s + tail
    expect(spans[1], 'select too long').toBeLessThanOrEqual(0.14); // ≤ 0.12 s + tail
    expect(spans[2], 'error too long').toBeLessThanOrEqual(0.3); // ≤ 0.25 s + tail
    expect(spans[3], 'confirm too long').toBeLessThanOrEqual(0.35); // ≤ 0.3 s + tail
    expect(spans[0]).toBeLessThan(spans[1]);
    expect(spans[1]).toBeLessThan(spans[2]);
    expect(spans[2]).toBeLessThan(spans[3]);
    // Clearly distinguishable palettes (layer counts differ across kinds).
    expect(new Set(sourceCounts).size).toBeGreaterThanOrEqual(3);
  });
});

/* ------------------------------------------------------------------ */
/* Boss cues (metallic drone / siren)                                  */
/* ------------------------------------------------------------------ */

describe('AudioEngine — boss cues', () => {
  const spanOf = (srcs: FakeScheduledSource[]): number =>
    Math.max(...srcs.map((s) => s.stopTime ?? 0)) - Math.min(...srcs.map((s) => s.startTime ?? 0));
  const sumPeaks = (srcs: FakeScheduledSource[]): number =>
    srcs.reduce((acc, s) => acc + peakGainOf(s), 0);
  const oscsOf = (srcs: FakeScheduledSource[]): FakeOscillatorNode[] =>
    srcs.filter((s): s is FakeOscillatorNode => s instanceof FakeOscillatorNode);
  const lowestFreq = (srcs: FakeScheduledSource[]): number =>
    Math.min(...oscsOf(srcs).map((o) => o.frequency.events[0]?.value ?? Infinity));
  const sortedFreqs = (srcs: FakeScheduledSource[]): number[] =>
    oscsOf(srcs)
      .map((o) => o.frequency.events[0]?.value ?? 0)
      .sort((a, b) => a - b);

  it('boss waveStart adds beat-drone and metal-siren layers and runs ~2.4 s vs ~1.15 s for a normal wave', async () => {
    const { engine, ctx, core } = await boot();

    let before = snapSources(ctx);
    engine.handleEvents([{ type: 'waveStart', wave: 3, total: 20, isBoss: false, name: 'Normal' }]);
    const normal = newSources(ctx, before);
    expect(normal.length).toBe(4); // horn saw pair + sub sine + breath noise
    expect(normal.every((s) => s.started && s.stopped)).toBe(true);
    const normalSpan = spanOf(normal);
    const normalPeaks = sumPeaks(normal);
    expect(normalSpan).toBeGreaterThan(0.6);
    expect(normalSpan).toBeLessThan(1.2);
    ctx.advance(3);
    ctx.flushEnded();

    before = snapSources(ctx);
    expect(() =>
      engine.handleEvents([{ type: 'waveStart', wave: 12, total: 30, isBoss: true, name: 'Boss' }]),
    ).not.toThrow();
    const boss = newSources(ctx, before);
    // 4 horn layers + 2 beat-drone saws + 2 siren swells + 1 metallic partial
    expect(boss.length).toBe(9);
    expect(boss.every((s) => s.started && s.stopped)).toBe(true);
    expect(boss.some((s) => reachesDestination(s, ctx.destination))).toBe(true);
    const bossSpan = spanOf(boss);
    expect(bossSpan).toBeGreaterThan(2.15);
    expect(bossSpan).toBeLessThanOrEqual(2.6);
    expect(bossSpan).toBeGreaterThan(normalSpan * 2.5);
    const bossPeaks = sumPeaks(boss);
    expect(bossPeaks).toBeGreaterThan(normalPeaks);
    expect(bossPeaks).toBeLessThanOrEqual(1.2); // conservative layer-gain budget

    // Beat-frequency drone pair: two low sawtooths around 55–62 Hz (plus the 73.4 Hz horn).
    const lowSaws = oscsOf(boss).filter(
      (o) => o.type === 'sawtooth' && (o.frequency.events[0]?.value ?? 999) < 85,
    );
    const droneFreqs = new Set(
      lowSaws.map((o) => Number((o.frequency.events[0]?.value ?? 0).toFixed(2))),
    );
    expect(droneFreqs.has(55)).toBe(true);
    expect(droneFreqs.has(60.2)).toBe(true);
    // Low two-tone metal siren swell around 147 Hz and 196 Hz.
    const sirenFreqs = new Set(
      oscsOf(boss)
        .map((o) => Number((o.frequency.events[0]?.value ?? 0).toFixed(1)))
        .filter((f) => f >= 140 && f <= 200),
    );
    expect(sirenFreqs.has(147)).toBe(true);
    expect(sirenFreqs.has(196)).toBe(true);
    // Brief inharmonic metallic partial (~233 Hz, active ≤ 0.3 s).
    const partial = oscsOf(boss).find(
      (o) => Math.abs((o.frequency.events[0]?.value ?? 0) - 233) < 0.5,
    );
    expect(partial).toBeTruthy();
    expect((partial?.stopTime ?? 0) - (partial?.startTime ?? 0)).toBeLessThanOrEqual(0.32);
    expect(core.activeVoiceCount()).toBe(1);
  });

  it('bossPhase keeps the roar and adds a metallic ring pair + falling siren; phase 3 is lower and longer', async () => {
    const { engine, ctx, core } = await boot();

    // Reference short hit for the "richer / longer than a short SFX" comparison.
    let before = snapSources(ctx);
    engine.handleEvents([
      { type: 'damage', enemyId: 1, enemyType: 'walker', x: 5, y: 5, damage: 5, kind: 'pistol' },
    ]);
    const shortHit = newSources(ctx, before);
    const shortSpan = spanOf(shortHit);
    ctx.advance(1);
    ctx.flushEnded();

    before = snapSources(ctx);
    expect(() =>
      engine.handleEvents([{ type: 'bossPhase', enemyId: 9, phase: 2, x: 6, y: 5 }]),
    ).not.toThrow();
    const p2 = newSources(ctx, before);
    const p2Reaches = p2.some((s) => reachesDestination(s, ctx.destination));
    expect(core.activeVoiceCount()).toBe(1);
    ctx.advance(2);
    ctx.flushEnded();

    before = snapSources(ctx);
    expect(() =>
      engine.handleEvents([{ type: 'bossPhase', enemyId: 9, phase: 3, x: 6, y: 5 }]),
    ).not.toThrow();
    const p3 = newSources(ctx, before);
    const p3Reaches = p3.some((s) => reachesDestination(s, ctx.destination));

    for (const [group, routed] of [
      [p2, p2Reaches],
      [p3, p3Reaches],
    ] as const) {
      // 4 roar layers + 2 inharmonic ring tones + 1 falling siren.
      expect(group.length).toBe(7);
      expect(group.every((s) => s.started && s.stopped)).toBe(true);
      expect(routed).toBe(true);
      for (const s of group) {
        const active = (s.stopTime ?? 0) - (s.startTime ?? 0);
        expect(active).toBeGreaterThan(0);
        expect(active).toBeLessThanOrEqual(2.1);
      }
      expect(spanOf(group)).toBeLessThanOrEqual(2.1);
      // Conservative raw layer-gain budget (envelope overlap peak stays ≈1.1).
      expect(sumPeaks(group)).toBeLessThanOrEqual(1.35);
    }

    const span2 = spanOf(p2);
    const span3 = spanOf(p3);
    expect(span2).toBeGreaterThan(shortSpan * 5);
    expect(span2).toBeGreaterThan(1.0);
    expect(span3).toBeGreaterThan(span2); // phase 3 slightly longer
    expect(span3).toBeLessThanOrEqual(2.1);

    // Phase 3 is lower: every oscillator start frequency (sub, roar saws, ring
    // pair, falling siren) is below its phase-2 counterpart.
    expect(lowestFreq(p3)).toBeLessThan(lowestFreq(p2));
    const f2 = sortedFreqs(p2);
    const f3 = sortedFreqs(p3);
    expect(f2.length).toBe(6); // sub + 2 roar saws + ring pair + siren
    expect(f3.length).toBe(6);
    for (let i = 0; i < f2.length; i++) expect(f3[i]).toBeLessThan(f2[i]);

    // No sustained 2–4 kHz "tin-can" tone rings among the added layers.
    for (const o of [...oscsOf(p2), ...oscsOf(p3)]) {
      const f = o.frequency.events[0]?.value ?? 0;
      expect(f >= 2000 && f <= 4000).toBe(false);
    }
  });
});

/* ------------------------------------------------------------------ */
/* Dispose                                                             */
/* ------------------------------------------------------------------ */

describe('AudioEngine — dispose', () => {
  it('is idempotent; every method afterwards is a harmless no-op creating nothing', async () => {
    const { engine, ctx, core } = await boot();
    engine.handleEvents([{ type: 'barricadeBuilt', id: 1, tier: 1, x: 3, y: 3 }]);
    ctx.flushEnded();

    const instancesBefore = FakeAudioContext.instances.length;
    const nodesBefore = ctx.nodes.length;

    expect(() => engine.dispose()).not.toThrow();
    expect(() => engine.dispose()).not.toThrow();
    expect(ctx.closeCalls).toBeGreaterThanOrEqual(1);
    expect(ctx.state).toBe('closed');

    expect(() => engine.setSettings(makeSettings(0.4, false))).not.toThrow();
    expect(() => engine.update('combat', 0.2, true, 0.016)).not.toThrow();
    expect(() => engine.handleEvents(ALL_EVENTS)).not.toThrow();
    expect(() => engine.playUi('click')).not.toThrow();
    expect(() => engine.playUi('confirm')).not.toThrow();
    await expect(engine.unlock()).resolves.toBeUndefined();

    expect(FakeAudioContext.instances.length).toBe(instancesBefore);
    expect(ctx.nodes.length).toBe(nodesBefore);
    expect(core.activeVoiceCount()).toBe(0);
    expect(core.context()).toBeNull();
  });

  it('dispose() before unlock never creates a context, even if unlock() follows', async () => {
    installFakeAudio();
    const engine = new AudioEngine();
    engine.dispose();
    await expect(engine.unlock()).resolves.toBeUndefined();
    expect(FakeAudioContext.instances.length).toBe(0);
    expect(() => engine.handleEvents(ALL_EVENTS)).not.toThrow();
    expect(() => engine.playUi('click')).not.toThrow();
    expect(() => engine.update('combat', 0.5, true, 0.016)).not.toThrow();
    expect(() => engine.setSettings(makeSettings(0.5, false))).not.toThrow();
    expect(() => engine.dispose()).not.toThrow();
    expect(FakeAudioContext.instances.length).toBe(0);
  });
});

/* ------------------------------------------------------------------ */
/* Gun plan integration (spatialization, variation, durations)         */
/* ------------------------------------------------------------------ */

describe('AudioEngine — gun plan integration', () => {
  it('shapes gun shots by position: distance dims bright layers and pan drives the stereo panner', async () => {
    const { engine, ctx } = await boot();
    const shotAt = (fromX: number, fromY: number): GameEvent => ({
      type: 'shot',
      towerId: 1,
      towerType: 'pistol',
      level: 1,
      fromX,
      fromY,
      toX: 5,
      toY: 5,
    });

    // Near shot at the listener (BASE_CENTER 12.55, 8.25): pan ≈ 0 → no panner created.
    let before = snapSources(ctx);
    engine.handleEvents([shotAt(12.55, 8.25)]);
    const near = newSources(ctx, before);
    expect(near.length).toBe(6); // 6-layer pistol plan
    expect(ctx.nodes.filter((n) => n instanceof FakeStereoPannerNode).length).toBe(0);
    const nearCrack = peakGainOf(near[0]); // (a) bright crack
    const nearSine = peakGainOf(near[3]); // (d) low body sine
    expect(nearCrack).toBeGreaterThan(0);
    expect(nearSine).toBeGreaterThan(0);

    // Slightly left of the listener (dx = -3 → pan = -0.5): panner is inserted.
    ctx.advance(0.5);
    ctx.flushEnded();
    before = snapSources(ctx);
    engine.handleEvents([shotAt(9.55, 8.25)]);
    const mid = newSources(ctx, before);
    let panners = ctx.nodes.filter((n): n is FakeStereoPannerNode => n instanceof FakeStereoPannerNode);
    expect(panners.length).toBe(1);
    expect(panners[0].pan.value).toBeCloseTo(-0.5, 5);
    // every layer gain of this shot routes through the panner
    expect(mid.length).toBe(6);
    expect(panners[0].inputs.length).toBe(6);
    expect(mid.every((s) => reachesDestination(s, ctx.destination))).toBe(true);

    // Far shot at the left edge (dx = -10.55, dy = -6.25): pan saturates at -1 and
    // bright layers are dimmed much more than body layers.
    ctx.advance(0.5);
    ctx.flushEnded();
    before = snapSources(ctx);
    engine.handleEvents([shotAt(2, 2)]);
    const far = newSources(ctx, before);
    panners = ctx.nodes.filter((n): n is FakeStereoPannerNode => n instanceof FakeStereoPannerNode);
    expect(panners.length).toBe(2);
    expect(panners[1].pan.value).toBeCloseTo(-1, 5);
    const farCrack = peakGainOf(far[0]);
    const farSine = peakGainOf(far[3]);
    expect(farCrack).toBeGreaterThan(0);
    const crackRatio = farCrack / nearCrack; // ≈ distanceGain * brightScale (~0.29)
    const sineRatio = farSine / nearSine; // ≈ distanceGain only (~0.59)
    expect(crackRatio).toBeLessThan(sineRatio);
    expect(crackRatio).toBeLessThan(0.45);
    expect(sineRatio).toBeGreaterThan(0.42);
    expect(sineRatio).toBeLessThan(0.85);
    expect(far.every((s) => reachesDestination(s, ctx.destination))).toBe(true);
  });

  it('varies pitch and gain across repeated identical pistol shots', async () => {
    const { engine, ctx } = await boot();
    const freqs: number[] = [];
    const gains: number[] = [];
    for (let i = 0; i < 6; i++) {
      ctx.advance(0.12);
      ctx.flushEnded();
      const before = snapSources(ctx);
      engine.handleEvents([
        {
          type: 'shot',
          towerId: 7,
          towerType: 'pistol',
          level: 2,
          fromX: 12.55,
          fromY: 8.25,
          toX: 5,
          toY: 5,
        },
      ]);
      const created = newSources(ctx, before);
      const osc = created.find((s): s is FakeOscillatorNode => s instanceof FakeOscillatorNode);
      expect(osc).toBeTruthy();
      const f = osc?.frequency.events[0]?.value ?? NaN;
      expect(Number.isFinite(f)).toBe(true);
      expect(f).toBeGreaterThan(80); // Lv2 low body sine ≈ 92 × 0.98 Hz
      expect(f).toBeLessThan(100);
      freqs.push(Number(f.toFixed(4)));
      gains.push(Number(peakGainOf(osc as FakeOscillatorNode).toFixed(4)));
    }
    // Identical events at different times must not sound identical.
    expect(new Set(freqs).size).toBeGreaterThanOrEqual(5);
    expect(new Set(gains).size).toBeGreaterThanOrEqual(4);
    const spread = Math.max(...freqs) / Math.min(...freqs);
    expect(spread).toBeGreaterThan(1.04); // audible ±4.5% variant pitch range
    expect(spread).toBeLessThan(1.2);
  });

  it('keeps the grenade launch long and chesty (>0.7s) while MG stays short (<0.2s)', async () => {
    const { engine, ctx, core } = await boot();
    // Whole-sound span from the first scheduled source start to the last stop.
    const spanOf = (srcs: FakeScheduledSource[]): number =>
      Math.max(...srcs.map((s) => s.stopTime ?? 0)) -
      Math.min(...srcs.map((s) => s.startTime ?? 0));
    const sumPeaks = (srcs: FakeScheduledSource[]): number =>
      srcs.reduce((acc, s) => acc + peakGainOf(s), 0);

    // grenadeLaunched from mid-field: 6-layer chesty launch, >0.7s.
    let before = snapSources(ctx);
    engine.handleEvents([
      {
        type: 'grenadeLaunched',
        projectileId: 1,
        fromX: 4,
        fromY: 4,
        toX: 8,
        toY: 5,
        duration: 0.8,
        level: 2,
      },
    ]);
    const launch = newSources(ctx, before);
    expect(core.activeVoiceCount()).toBe(1);
    expect(launch.length).toBe(6);
    expect(spanOf(launch)).toBeGreaterThan(0.7);
    expect(spanOf(launch)).toBeLessThan(0.9);

    // Chesty main puff: sine ~360 Hz sweeping exponentially down toward ~95 Hz.
    const launchOscs = launch.filter((s): s is FakeOscillatorNode => s instanceof FakeOscillatorNode);
    expect(launchOscs.length).toBe(2); // main puff + low pressure tail
    const mainPuff = launchOscs[0];
    const f0 = mainPuff.frequency.events[0]?.value ?? 0;
    expect(f0).toBeGreaterThan(300);
    expect(f0).toBeLessThan(400);
    const sweep = mainPuff.frequency.events[1];
    expect(sweep?.type).toBe('exponentialRampToValueAtTime');
    expect(sweep?.value ?? 0).toBeLessThan(120);
    // Long low pressure tail sine starts ~0.14s in and runs >0.55s.
    const tail = launchOscs[1];
    expect((tail.stopTime ?? 0) - (tail.startTime ?? 0)).toBeGreaterThan(0.55);
    // Sum layer peak gains now: flushEnded() later disconnects these nodes.
    const launchPeakSum = sumPeaks(launch);
    expect(launchPeakSum).toBeGreaterThan(0.5);

    // shot with towerType 'grenade' reuses the same launch plan.
    ctx.advance(1);
    ctx.flushEnded();
    before = snapSources(ctx);
    engine.handleEvents([
      { type: 'shot', towerId: 5, towerType: 'grenade', level: 2, fromX: 4, fromY: 4, toX: 8, toY: 5 },
    ]);
    const gshot = newSources(ctx, before);
    expect(gshot.length).toBe(6);
    expect(spanOf(gshot)).toBeGreaterThan(0.7);

    // MG shot at the same position: 4 layers, tight (<0.2s) and noticeably lighter.
    ctx.advance(1);
    ctx.flushEnded();
    before = snapSources(ctx);
    engine.handleEvents([
      { type: 'shot', towerId: 6, towerType: 'mg', level: 2, fromX: 4, fromY: 4, toX: 8, toY: 5 },
    ]);
    const mgShot = newSources(ctx, before);
    expect(mgShot.length).toBe(4);
    expect(spanOf(mgShot)).toBeLessThan(0.2);
    expect(spanOf(mgShot)).toBeGreaterThan(0.08);
    expect(sumPeaks(mgShot)).toBeLessThan(launchPeakSum * 0.6);
  });

  it('renders towerBuilt/towerUpgraded as compact two-clack mechanic plans with optional pan', async () => {
    const { engine, ctx, core } = await boot();
    let before = snapSources(ctx);
    engine.handleEvents([
      { type: 'towerBuilt', id: 3, towerType: 'mg', level: 1, padIndex: 2, x: 3, y: 8.25 },
    ]);
    const build = newSources(ctx, before);
    expect(build.length).toBe(6); // 6-layer build plan
    const totalSpan = (srcs: FakeScheduledSource[]): number =>
      Math.max(...srcs.map((s) => s.stopTime ?? 0)) -
      Math.min(...srcs.map((s) => s.startTime ?? 0));
    expect(totalSpan(build)).toBeLessThan(0.42);
    // x = 3 vs listener 12.55 → pan -1 → panner present
    const panners = ctx.nodes.filter((n): n is FakeStereoPannerNode => n instanceof FakeStereoPannerNode);
    expect(panners.length).toBe(1);
    expect(panners[0].pan.value).toBe(-1);

    ctx.advance(1);
    ctx.flushEnded();
    before = snapSources(ctx);
    engine.handleEvents([
      { type: 'towerUpgraded', id: 3, towerType: 'pistol', level: 2, x: 12.55, y: 8.25 },
    ]);
    const upgrade = newSources(ctx, before);
    expect(upgrade.length).toBe(7); // build plan + rising confirm blip
    expect(totalSpan(upgrade)).toBeLessThan(0.46);
    expect(totalSpan(upgrade)).toBeGreaterThan(totalSpan(build));
    expect(core.activeVoiceCount()).toBe(1); // previous build voice was released
  });
});

/* ------------------------------------------------------------------ */
/* Pure gunPlan builders — bounds, guards, determinism                 */
/* ------------------------------------------------------------------ */

describe('gunPlan builders — bounds and guards', () => {
  const CAP_BY_ID: Record<string, number> = {
    pistol: GUN_DURATION_CAPS.pistol,
    defender: GUN_DURATION_CAPS.defender,
    mg: GUN_DURATION_CAPS.mg,
    'grenade-launch': GUN_DURATION_CAPS.grenadeLaunch,
    explosion: GUN_DURATION_CAPS.explosion,
    'explosion-chain': GUN_DURATION_CAPS.explosionChain,
    'mechanic-build': GUN_DURATION_CAPS.mechanic,
    'mechanic-upgrade': GUN_DURATION_CAPS.mechanic,
  };

  it('gunVariant and spatialFromPosition are deterministic and bounded', () => {
    expect(gunVariant(123)).toEqual(gunVariant(123));
    expect(spatialFromPosition(4, 5)).toEqual(spatialFromPosition(4, 5));
    expect(gunVariant(1)).not.toEqual(gunVariant(2));

    for (let seed = -20; seed < 80; seed++) {
      const v = gunVariant(seed);
      expect(v.pitch).toBeGreaterThanOrEqual(0.955);
      expect(v.pitch).toBeLessThanOrEqual(1.045);
      expect(v.gain).toBeGreaterThanOrEqual(0.9);
      expect(v.gain).toBeLessThanOrEqual(1.1);
      expect(v.jitter).toBeGreaterThanOrEqual(0);
      expect(v.jitter).toBeLessThanOrEqual(1);
    }
    // Bad seeds behave like 0.
    expect(gunVariant(NaN)).toEqual(gunVariant(0));
    expect(gunVariant(Infinity)).toEqual(gunVariant(0));

    // Default listener is BASE_CENTER (12.55, 8.25) — read from config.
    const here = spatialFromPosition(12.55, 8.25);
    expect(here.distance).toBeCloseTo(0, 6);
    expect(here.pan).toBeCloseTo(0, 6);
    const far = spatialFromPosition(2, 2);
    expect(far.distance).toBeCloseTo(Math.hypot(12.55 - 2, 8.25 - 2), 6);
    expect(far.pan).toBe(-1);
    const custom = spatialFromPosition(5, 5, { x: 7, y: 5 });
    expect(custom.distance).toBeCloseTo(2, 6);
    expect(custom.pan).toBeCloseTo(-1 / 3, 6);

    // Garbage never throws and stays finite / clamped.
    const junk = spatialFromPosition(NaN, Infinity, { x: NaN, y: 0 });
    expect(Number.isFinite(junk.distance)).toBe(true);
    expect(junk.distance).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(junk.pan)).toBe(true);
    expect(junk.pan).toBeGreaterThanOrEqual(-1);
    expect(junk.pan).toBeLessThanOrEqual(1);
  });

  it('keeps every plan within cap, finite, jitter-safe and free of tin-can rings for extreme inputs', () => {
    const variants: GunVariant[] = [
      { pitch: 1, gain: 1, jitter: 0 },
      { pitch: 0.955, gain: 0.9, jitter: 1 },
      { pitch: 1.045, gain: 1.1, jitter: 1 },
      { pitch: NaN, gain: Infinity, jitter: -3 },
      { pitch: 9, gain: -2, jitter: 5 },
    ];
    const spatials: GunSpatial[] = [
      { distance: 0, pan: 0 },
      { distance: 6, pan: -0.6 },
      { distance: 14.5, pan: 0.9 },
      { distance: -4, pan: 7 },
      { distance: NaN, pan: NaN },
    ];
    const plans: GunPlan[] = [];
    for (const v of variants) {
      for (const sp of spatials) {
        for (const lv of [1, 2, 3, 4, 0, 9, NaN, 2.6]) {
          plans.push(buildPistolPlan(lv, v, sp));
          plans.push(buildMgPlan(lv, v, sp));
          plans.push(buildGrenadeLaunchPlan(lv, v, sp));
          plans.push(buildExplosionPlan('grenade', lv, v, sp));
          plans.push(buildExplosionPlan('chain', lv, v, sp));
          plans.push(buildMechanicPlan('build', v, sp));
          plans.push(buildMechanicPlan('upgrade', v, sp));
        }
      }
    }
    for (let slot = -1; slot <= 6; slot++) {
      for (const v of variants) plans.push(buildDefenderPlan(slot, v, spatials[1]));
    }
    // Null-ish inputs must also be safe (runtime JS callers / casts).
    plans.push(buildPistolPlan(1, null as unknown as GunVariant, null as unknown as GunSpatial));
    plans.push(buildMechanicPlan('build', undefined as unknown as GunVariant, undefined as unknown as GunSpatial));

    const ids = new Set<string>();
    for (const plan of plans) {
      ids.add(plan.id);
      const cap = CAP_BY_ID[plan.id];
      expect(cap, `unknown plan id ${plan.id}`).toBeGreaterThan(0);
      const end = planLayersEnd(plan.layers);
      expect(Number.isFinite(plan.duration)).toBe(true);
      expect(plan.duration).toBeLessThanOrEqual(cap + 1e-9);
      expect(plan.duration).toBeGreaterThanOrEqual(end - 1e-6);
      expect(plan.duration - end).toBeLessThanOrEqual(0.02 + 1e-9);
      expect(plan.pan).toBeGreaterThanOrEqual(-1);
      expect(plan.pan).toBeLessThanOrEqual(1);
      expect(plan.distance).toBeGreaterThanOrEqual(0);
      expect(plan.airCutoff).toBeGreaterThan(0);
      expect(Number.isFinite(plan.airCutoff)).toBe(true);
      expect(plan.layers.length).toBeGreaterThanOrEqual(4);

      for (const layer of plan.layers) {
        for (const key of ['freq', 'freqEnd', 'gain', 'attack', 'hold', 'decay', 'when', 'sweep'] as const) {
          const val = (layer as unknown as Record<string, unknown>)[key];
          if (val !== undefined) expect(Number.isFinite(val), `${plan.id}.${key}`).toBe(true);
        }
        expect(layer.when).toBeGreaterThanOrEqual(0);
        expect(layer.attack).toBeGreaterThan(0);
        expect(layer.attack).toBeLessThanOrEqual(0.02); // only soft tails may go slow, and ≤ 20 ms
        expect(layer.gain).toBeGreaterThan(0);
        expect(layer.decay).toBeGreaterThan(0);
        if (layer.kind === 'tone') {
          expect(layer.freq).toBeGreaterThan(0);
          // Hard guard: no tone living in the 2–4 kHz "tin can" band for > 60 ms.
          const inRingBand = layer.freq >= 2000 && layer.freq <= 4000;
          if (inRingBand) {
            expect(layer.attack + layer.hold + layer.decay, `${plan.id} tin-can ring`).toBeLessThanOrEqual(0.06);
          }
        } else {
          expect(layer.filter.freq).toBeGreaterThan(0);
          if (layer.filter.freqEnd !== undefined) expect(layer.filter.freqEnd).toBeGreaterThan(0);
        }
      }
    }
    // All eight plan ids were produced.
    expect(ids).toEqual(
      new Set([
        'pistol',
        'defender',
        'mg',
        'grenade-launch',
        'explosion',
        'explosion-chain',
        'mechanic-build',
        'mechanic-upgrade',
      ]),
    );

    // First transient stays exactly at when 0; jitter only shifts later layers.
    const nominal: GunVariant = { pitch: 1, gain: 1, jitter: 0 };
    const at0: GunSpatial = { distance: 0, pan: 0 };
    const jittered: GunVariant = { pitch: 1, gain: 1, jitter: 1 };
    const jitterMakers: Array<{ id: string; make: (v: GunVariant) => GunPlan }> = [
      { id: 'pistol', make: (v) => buildPistolPlan(2, v, at0) },
      { id: 'defender', make: (v) => buildDefenderPlan(2, v, at0) },
      { id: 'mg', make: (v) => buildMgPlan(2, v, at0) },
      { id: 'grenade-launch', make: (v) => buildGrenadeLaunchPlan(2, v, at0) },
      { id: 'explosion', make: (v) => buildExplosionPlan('grenade', 2, v, at0) },
      { id: 'explosion-chain', make: (v) => buildExplosionPlan('chain', 2, v, at0) },
    ];
    for (const { id, make } of jitterMakers) {
      const p0 = make(nominal);
      const pJ = make(jittered);
      expect(p0.layers[0].when).toBe(0);
      expect(pJ.layers[0].when).toBe(0);
      expect(p0.layers[0].attack).toBeLessThanOrEqual(0.002);
      // Transients (nominal when = 0) never move; jitter only shifts later layers.
      for (let i = 0; i < p0.layers.length; i++) {
        if (p0.layers[i].when === 0) {
          expect(pJ.layers[i].when, `${id} layer ${i} transient moved`).toBe(0);
        } else {
          expect(pJ.layers[i].when).toBeGreaterThan(0);
        }
      }
      // jitter = 1 shifts at least one non-transient layer deterministically
      // (MG is intentionally fixed-time: no smoke/tail layers to jitter).
      if (id !== 'mg') {
        expect(pJ.layers.some((l, i) => l.when !== p0.layers[i].when)).toBe(true);
      }
      expect(make(jittered)).toEqual(pJ);
    }
    // Mechanic: first clack stays fixed at 0.015 s regardless of jitter.
    const m0 = buildMechanicPlan('build', nominal, at0);
    const mJ = buildMechanicPlan('build', jittered, at0);
    expect(m0.layers[0].when).toBeCloseTo(0.015, 6);
    expect(mJ.layers[0].when).toBeCloseTo(0.015, 6);
    expect(mJ.layers[3].when).not.toBe(m0.layers[3].when);
  });
});
