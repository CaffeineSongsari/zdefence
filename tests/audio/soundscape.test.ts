import { afterEach, describe, expect, it } from 'vitest';
import {
  AMBIENCE_LAYER_NAMES,
  AudioCore,
  SWARM_LAYER_MAX,
  type AmbienceLayerName,
} from '../../src/audio/core';
import type { GamePhase } from '../../src/game/types';
import {
  FakeAudioBufferSourceNode,
  FakeAudioContext,
  FakeAudioNode,
  FakeAudioParam,
  FakeBiquadFilterNode,
  FakeGainNode,
  FakeOscillatorNode,
  FakeScheduledSource,
  findInput,
  installFakeAudio,
  installNoAudio,
  lastFakeContext,
  uninstallFakeAudio,
} from './fakeAudio';

afterEach(() => {
  uninstallFakeAudio();
});

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

const LAYER_NAMES = AMBIENCE_LAYER_NAMES;
type LayerName = AmbienceLayerName;
const SPEC_SR = 48000;

function drivenTarget(param: FakeAudioParam): number | null {
  for (let i = param.events.length - 1; i >= 0; i--) {
    const e = param.events[i];
    if (e.type === 'cancelScheduledValues' || e.type === 'cancelAndHoldAtTime') continue;
    return e.value;
  }
  return null;
}

function currentTarget(param: FakeAudioParam): number {
  return drivenTarget(param) ?? param.value;
}

interface Inspected {
  ctx: FakeAudioContext;
  master: FakeGainNode;
  sfx: FakeGainNode;
  ambience: FakeGainNode;
  layerList: FakeGainNode[];
  layers: Record<LayerName, FakeGainNode>;
}

function inspect(core: AudioCore): Inspected {
  const ctx = lastFakeContext();
  if (!ctx) throw new Error('expected a FakeAudioContext');
  const sfx = core.sfxBus() as unknown as FakeGainNode;
  expect(sfx).toBeInstanceOf(FakeGainNode);
  const compressor = findInput(ctx.destination, (n) => n.kind === 'compressor');
  if (!compressor) throw new Error('compressor not found');
  const master = compressor.inputs.find((n): n is FakeGainNode => n instanceof FakeGainNode);
  if (!master) throw new Error('master gain not found');
  const ambience = master.inputs.find((n): n is FakeGainNode => n instanceof FakeGainNode && n !== sfx);
  if (!ambience) throw new Error('ambience gain not found');
  const layerList = ambience.inputs.filter((n): n is FakeGainNode => n instanceof FakeGainNode);
  const layers = {} as Record<LayerName, FakeGainNode>;
  LAYER_NAMES.forEach((name, index) => {
    layers[name] = layerList[index];
  });
  return { ctx, master, sfx, ambience, layerList, layers };
}

function layerTargets(layers: Record<LayerName, FakeGainNode>): Record<LayerName, number> {
  const out = {} as Record<LayerName, number>;
  for (const name of LAYER_NAMES) out[name] = currentTarget(layers[name].gain);
  return out;
}

async function unlockedCore(): Promise<AudioCore> {
  const core = new AudioCore();
  await core.unlock();
  return core;
}

/** Advance timers with fixed dt chunks, then flush targets with one dt=0 call. */
function run(core: AudioCore, phase: GamePhase, ratio: number, boss: boolean, calls: number, dt = 0.25): void {
  for (let i = 0; i < calls; i++) core.updateAmbience(phase, ratio, boss, dt);
}

function settle(core: AudioCore, phase: GamePhase, ratio: number, boss: boolean, seconds: number): void {
  let remaining = seconds;
  while (remaining > 1e-9) {
    const dt = Math.min(0.25, remaining);
    core.updateAmbience(phase, ratio, boss, dt);
    remaining -= dt;
  }
  core.updateAmbience(phase, ratio, boss, 0);
}

function upstreamAll(node: FakeAudioNode): FakeAudioNode[] {
  const out: FakeAudioNode[] = [];
  const queue = [...node.inputs];
  const seen = new Set<FakeAudioNode>([node]);
  while (queue.length > 0) {
    const cur = queue.shift() as FakeAudioNode;
    if (seen.has(cur)) continue;
    seen.add(cur);
    out.push(cur);
    for (const inp of cur.inputs) queue.push(inp);
  }
  return out;
}

function newNodes(ctx: FakeAudioContext, startIndex: number): FakeAudioNode[] {
  return ctx.nodes.slice(startIndex);
}

/** Child envelopes (created after build) feeding a layer gain. */
function envelopesInto(nodes: FakeAudioNode[], layer: FakeGainNode): FakeGainNode[] {
  return nodes.filter((n): n is FakeGainNode => n instanceof FakeGainNode && n.outputs.includes(layer));
}

/** Envelope peak (linearRampToValueAtTime) and attack/hold/decay timings. */
function envInfo(env: FakeGainNode): { peak: number; attack: number; hold: number; decay: number; start: number } {
  const ev = env.gain.events;
  const set0 = ev.find((e) => e.type === 'setValueAtTime' && e.value === 0);
  const ramp = ev.find((e) => e.type === 'linearRampToValueAtTime');
  const exp = ev.filter((e) => e.type === 'exponentialRampToValueAtTime');
  if (!set0 || !ramp) throw new Error('unexpected child envelope shape');
  const start = set0.time;
  const attack = ramp.time - start;
  const decayStartEvents = ev.filter((e) => e.type === 'setValueAtTime' && e.value === ramp.value && e.time > start);
  const decayStart = decayStartEvents.length > 0 ? decayStartEvents[decayStartEvents.length - 1].time : ramp.time;
  const hold = decayStart - ramp.time;
  const last = ev[ev.length - 1];
  const decay = last.time - decayStart;
  if (exp.length > 0) {
    for (const e of exp) expect(e.value).toBeGreaterThan(0); // never exponential-ramp to 0
  }
  return { peak: ramp.value, attack, hold, decay, start };
}

function oscillatorsIn(nodes: FakeAudioNode[]): FakeOscillatorNode[] {
  return nodes.filter((n): n is FakeOscillatorNode => n instanceof FakeOscillatorNode);
}

function sourcesIn(nodes: FakeAudioNode[]): FakeScheduledSource[] {
  return nodes.filter((n): n is FakeScheduledSource => n instanceof FakeScheduledSource);
}

function isSweepMain(n: FakeAudioNode): n is FakeOscillatorNode {
  return (
    n instanceof FakeOscillatorNode &&
    n.frequency.events.length >= 2 &&
    n.frequency.events[0].type === 'setValueAtTime' &&
    n.frequency.events[0].value === 1560
  );
}

function isStaticCrackleSource(n: FakeAudioNode): boolean {
  if (!(n instanceof FakeAudioBufferSourceNode)) return false;
  const first = n.outputs[0];
  return (
    first instanceof FakeBiquadFilterNode &&
    first.type === 'bandpass' &&
    first.frequency.events.length >= 2 &&
    first.frequency.events[0].value === 3800
  );
}

function isSirenMain(n: FakeAudioNode): n is FakeOscillatorNode {
  return (
    n instanceof FakeOscillatorNode &&
    n.type === 'sawtooth' &&
    n.frequency.events.length >= 3 &&
    n.frequency.events[0].type === 'setValueAtTime' &&
    n.frequency.events[0].value === 98
  );
}

/* ------------------------------------------------------------------ */
/* Graph                                                               */
/* ------------------------------------------------------------------ */

describe('soundscape graph (12 ambience layers)', () => {
  it('exports the 12 layer names in fixed order and wires 12 layer gains into ambienceGain', async () => {
    expect(LAYER_NAMES).toEqual([
      'drone',
      'wind',
      'hum',
      'boss',
      'heartbeat',
      'tinnitus',
      'alarm',
      'buzz',
      'static',
      'motor',
      'sweep',
      'swarm',
    ]);
    expect(SWARM_LAYER_MAX).toBe(0.075);

    installFakeAudio();
    const core = await unlockedCore();
    const g = inspect(core);
    expect(g.ambience.inputs).toHaveLength(12);
    expect(g.ambience.inputs.every((n) => n instanceof FakeGainNode)).toBe(true);
    expect(g.layerList).toHaveLength(12);
    for (const name of LAYER_NAMES) {
      expect(g.layers[name]).toBeInstanceOf(FakeGainNode);
      expect(g.layers[name].outputs).toEqual([g.ambience]);
    }
  });

  it('wires buzz/static/motor/sweep/swarm subgraphs and starts all persistent sources', async () => {
    installFakeAudio();
    const core = await unlockedCore();
    const g = inspect(core);

    // buzz: sawtooth ~124 Hz + triangle ~249 Hz → highpass ~480 → bandpass ~760.
    const buzzUp = upstreamAll(g.layers.buzz);
    const buzzOscs = buzzUp.filter((n): n is FakeOscillatorNode => n instanceof FakeOscillatorNode);
    expect(buzzOscs.some((o) => o.type === 'sawtooth' && o.frequency.value === 124)).toBe(true);
    expect(buzzOscs.some((o) => o.type === 'triangle' && o.frequency.value === 249)).toBe(true);
    const buzzFilters = buzzUp.filter((n): n is FakeBiquadFilterNode => n instanceof FakeBiquadFilterNode);
    expect(buzzFilters.some((f) => f.type === 'highpass' && f.frequency.value === 480)).toBe(true);
    expect(buzzFilters.some((f) => f.type === 'bandpass' && f.frequency.value === 760)).toBe(true);

    // static: looping noise → bandpass ~2900 (Q .7) → lowpass ~6500.
    const staticUp = upstreamAll(g.layers.static);
    const staticSrc = staticUp.find((n): n is FakeAudioBufferSourceNode => n instanceof FakeAudioBufferSourceNode);
    expect(staticSrc).toBeDefined();
    expect(staticSrc?.loop).toBe(true);
    expect(staticSrc?.buffer).not.toBeNull();
    const staticFilters = staticUp.filter((n): n is FakeBiquadFilterNode => n instanceof FakeBiquadFilterNode);
    expect(staticFilters.some((f) => f.type === 'bandpass' && f.frequency.value === 2900 && f.Q.value === 0.7)).toBe(true);
    expect(staticFilters.some((f) => f.type === 'lowpass' && f.frequency.value === 6500)).toBe(true);

    // motor: triangle 86 Hz + sawtooth 172.5 Hz → lowpass 420 Hz.
    const motorUp = upstreamAll(g.layers.motor);
    const motorOscs = motorUp.filter((n): n is FakeOscillatorNode => n instanceof FakeOscillatorNode);
    expect(motorOscs.some((o) => o.type === 'triangle' && o.frequency.value === 86)).toBe(true);
    expect(motorOscs.some((o) => o.type === 'sawtooth' && o.frequency.value === 172.5)).toBe(true);
    const motorFilters = motorUp.filter((n): n is FakeBiquadFilterNode => n instanceof FakeBiquadFilterNode);
    expect(motorFilters.some((f) => f.type === 'lowpass' && f.frequency.value === 420)).toBe(true);

    // sweep: no persistent inputs (only timer-driven pings).
    expect(g.layers.sweep.inputs).toHaveLength(0);

    // swarm: looping noise → parallel bandpass formants (330/1.6, 820/2.2) + growl 58 Hz → LP 240.
    const swarmUp = upstreamAll(g.layers.swarm);
    const swarmSrc = swarmUp.find((n): n is FakeAudioBufferSourceNode => n instanceof FakeAudioBufferSourceNode);
    expect(swarmSrc).toBeDefined();
    expect(swarmSrc?.loop).toBe(true);
    const swarmOscs = swarmUp.filter((n): n is FakeOscillatorNode => n instanceof FakeOscillatorNode);
    expect(swarmOscs.some((o) => o.frequency.value === 58)).toBe(true);
    const swarmFilters = swarmUp.filter((n): n is FakeBiquadFilterNode => n instanceof FakeBiquadFilterNode);
    expect(swarmFilters.some((f) => f.type === 'bandpass' && f.frequency.value === 330 && f.Q.value === 1.6)).toBe(true);
    expect(swarmFilters.some((f) => f.type === 'bandpass' && f.frequency.value === 820 && f.Q.value === 2.2)).toBe(true);
    expect(swarmFilters.some((f) => f.type === 'lowpass' && f.frequency.value === 240)).toBe(true);

    // All persistent sources started and still running; loop sources are the noise beds.
    const started = g.ctx.startedSources();
    expect(started).toHaveLength(16);
    expect(started.every((s) => !s.stopped)).toBe(true);
    expect(started.filter((s) => s instanceof FakeAudioBufferSourceNode && s.loop)).toHaveLength(3);
    expect(g.ctx.nodes.length).toBeGreaterThanOrEqual(50);
    expect(g.ctx.nodes.length).toBeLessThanOrEqual(75);
  });
});

/* ------------------------------------------------------------------ */
/* Mix targets                                                         */
/* ------------------------------------------------------------------ */

describe('soundscape mix targets', () => {
  it('prep < combat < boss for buzz/static/motor/swarm; low core adds buzz/static and raises swarm', async () => {
    installFakeAudio();
    const prepCore = await unlockedCore();
    settle(prepCore, 'prep', 1, false, 3);
    const prep = layerTargets(inspect(prepCore).layers);

    const combatCore = await unlockedCore();
    settle(combatCore, 'combat', 1, false, 5);
    const combat = layerTargets(inspect(combatCore).layers);

    const bossCore = await unlockedCore();
    settle(bossCore, 'combat', 1, true, 6);
    const boss = layerTargets(inspect(bossCore).layers);

    const lowCore = await unlockedCore();
    settle(lowCore, 'combat', 0.05, false, 6);
    const low = layerTargets(inspect(lowCore).layers);

    // Base targets.
    expect(prep.buzz).toBeCloseTo(0.016, 4);
    expect(prep.static).toBeCloseTo(0.024, 4);
    expect(prep.motor).toBeCloseTo(0.018, 4);
    expect(prep.sweep).toBeCloseTo(0.8, 4);
    expect(prep.swarm).toBeCloseTo(0.35 * SWARM_LAYER_MAX, 2);

    expect(combat.buzz).toBeCloseTo(0.024, 4);
    expect(combat.static).toBeCloseTo(0.032, 4);
    expect(combat.motor).toBeCloseTo(0.026, 4);
    expect(combat.sweep).toBeCloseTo(1.0, 4);
    expect(combat.swarm).toBeCloseTo(0.7 * SWARM_LAYER_MAX, 2);

    expect(boss.buzz).toBeCloseTo(0.03, 4);
    expect(boss.static).toBeCloseTo(0.038, 4);
    expect(boss.motor).toBeCloseTo(0.032, 4);
    expect(boss.sweep).toBeCloseTo(1.0, 4);
    expect(boss.swarm).toBeCloseTo(0.9 * SWARM_LAYER_MAX, 2);

    // Original layers keep their v1 targets.
    expect(prep.drone).toBeCloseTo(0.16, 6);
    expect(combat.drone).toBeCloseTo(0.21, 6);
    expect(boss.drone).toBeCloseTo(0.28, 6);
    expect(boss.boss).toBeCloseTo(0.16, 6);

    // Monotonic growth prep < combat < boss.
    for (const key of ['buzz', 'static', 'motor', 'swarm'] as const) {
      expect(prep[key]).toBeLessThan(combat[key]);
      expect(combat[key]).toBeLessThan(boss[key]);
    }
    expect(prep.sweep).toBeLessThan(combat.sweep);
    expect(boss.sweep).toBeGreaterThanOrEqual(combat.sweep);

    // Low core (ratio 0.05 -> intensity 6/7, density target 0.7 + 0.1*6/7) raises bed layers.
    const intensity = (0.35 - 0.05) / 0.35;
    const lowDensity = 0.7 + 0.1 * intensity;
    expect(low.buzz).toBeCloseTo(0.024 + 0.006 * intensity, 4);
    expect(low.static).toBeCloseTo(0.032 + 0.006 * intensity, 4);
    expect(low.swarm).toBeCloseTo(lowDensity * SWARM_LAYER_MAX, 2);
    expect(low.motor).toBeCloseTo(0.026, 4);
    expect(low.sweep).toBeCloseTo(1.0, 4);
    expect(low.buzz).toBeGreaterThan(combat.buzz);
    expect(low.static).toBeGreaterThan(combat.static);
    expect(low.swarm).toBeGreaterThan(combat.swarm);

    // Headroom budget (healthy core, no boost): boss <= 0.17, combat <= 0.15.
    const bossBed = boss.buzz + boss.static + boss.motor + boss.swarm;
    const combatBed = combat.buzz + combat.static + combat.motor + combat.swarm;
    expect(bossBed).toBeLessThanOrEqual(0.17 + 0.002);
    expect(combatBed).toBeLessThanOrEqual(0.15 + 0.002);
  });

  it('fades all 12 layer targets to 0 on victory/defeat and recovers cleanly', async () => {
    installFakeAudio();
    const core = await unlockedCore();
    const g = inspect(core);
    settle(core, 'combat', 0.05, true, 6);

    const before = layerTargets(g.layers);
    for (const name of LAYER_NAMES) expect(before[name], `${name} active before victory`).toBeGreaterThan(0);
    const nodesBeforeVictory = g.ctx.nodes.length;

    core.updateAmbience('victory', 0.05, true, 0);
    const faded = layerTargets(g.layers);
    for (const name of LAYER_NAMES) {
      expect(faded[name], `${name} target on victory`).toBe(0);
      expect(g.layers[name].gain.value, `${name} value on victory`).toBe(0);
    }
    // Fade ramps for the new layers.
    for (const name of ['buzz', 'static', 'motor', 'sweep', 'swarm'] as const) {
      const last = g.layers[name].gain.events[g.layers[name].gain.events.length - 1];
      expect(last.type).toBe('setTargetAtTime');
      expect(last.value).toBe(0);
      expect(last.timeConstant).toBeCloseTo(0.22, 6);
    }

    // No ping/burst/crackle/siren/pulse/thump nodes while ended.
    run(core, 'victory', 0.05, true, 12);
    expect(g.ctx.nodes.length).toBe(nodesBeforeVictory);
    for (const name of LAYER_NAMES) expect(layerTargets(g.layers)[name]).toBe(0);

    core.updateAmbience('defeat', 0.05, true, 0);
    for (const name of LAYER_NAMES) expect(layerTargets(g.layers)[name]).toBe(0);
    run(core, 'defeat', 0.05, true, 12);
    expect(g.ctx.nodes.length).toBe(nodesBeforeVictory);

    // Recovery to prep: bed returns immediately, timers run again.
    core.updateAmbience('prep', 1, false, 0);
    const recovered = layerTargets(g.layers);
    expect(recovered.drone).toBeCloseTo(0.16, 6);
    expect(recovered.buzz).toBeCloseTo(0.016, 4);
    expect(recovered.static).toBeCloseTo(0.024, 4);
    expect(recovered.motor).toBeCloseTo(0.018, 4);
    expect(recovered.sweep).toBeCloseTo(0.8, 4);
    expect(recovered.boss).toBe(0);
    expect(recovered.heartbeat).toBe(0);
    expect(recovered.alarm).toBe(0);
    expect(recovered.swarm).toBe(0); // density decayed to 0 during end phases
    const nodesAtRecovery = g.ctx.nodes.length;
    run(core, 'prep', 1, false, 16); // 4 s: swarm burst, sweep ping and crackle all return
    expect(g.ctx.nodes.length).toBeGreaterThan(nodesAtRecovery);
    expect(layerTargets(g.layers).swarm).toBeGreaterThan(0);

    // Defeat from an active combat+boss+low-core state also fades everything.
    settle(core, 'combat', 0.05, true, 6);
    core.updateAmbience('defeat', 0.05, true, 0);
    for (const name of LAYER_NAMES) expect(layerTargets(g.layers)[name]).toBe(0);
    const nodesAtDefeat = g.ctx.nodes.length;
    run(core, 'defeat', 0.05, true, 12);
    expect(g.ctx.nodes.length).toBe(nodesAtDefeat);
  });

  it('does not re-schedule new layer params every frame when targets are unchanged', async () => {
    installFakeAudio();
    const core = await unlockedCore();
    const g = inspect(core);
    // Settle healthy combat so density and all layer targets are steady.
    settle(core, 'combat', 1, false, 5);
    const events = (): number => {
      let total = 0;
      for (const name of LAYER_NAMES) total += g.layers[name].gain.events.length;
      return total;
    };
    const before = events();
    core.updateAmbience('combat', 1, false, 0.016);
    core.updateAmbience('combat', 1, false, 0.016);
    core.updateAmbience('combat', 1, false, 0.016);
    expect(events()).toBe(before);
  });
});

/* ------------------------------------------------------------------ */
/* Swarm intensity state                                               */
/* ------------------------------------------------------------------ */

describe('swarm intensity state', () => {
  it('swarmLevel ramps toward phase targets, rises with boss/low core and decays on prep/victory', async () => {
    installFakeAudio();
    const core = await unlockedCore();
    const g = inspect(core);
    const swarmTarget = (): number => currentTarget(g.layers.swarm.gain);
    const expectSynced = (): void => {
      expect(Math.abs(swarmTarget() - core.swarmLevel() * SWARM_LAYER_MAX)).toBeLessThan(0.0011);
    };

    expect(core.swarmLevel()).toBe(0);
    expect(swarmTarget()).toBe(0);

    // Combat healthy: +0.18/s toward 0.7.
    run(core, 'combat', 1, false, 4); // 1.0 s
    expect(core.swarmLevel()).toBeCloseTo(0.18, 2);
    run(core, 'combat', 1, false, 8); // 3.0 s total
    expect(core.swarmLevel()).toBeCloseTo(0.54, 2);
    expect(core.swarmLevel()).toBeGreaterThanOrEqual(0.5);
    core.updateAmbience('combat', 1, false, 0); // flush target at steady density? not yet
    expectSynced();
    run(core, 'combat', 1, false, 4); // 4.0 s total -> cap 0.7
    expect(core.swarmLevel()).toBeCloseTo(0.7, 3);
    core.updateAmbience('combat', 1, false, 0);
    expectSynced();
    expect(swarmTarget()).toBeCloseTo(0.7 * SWARM_LAYER_MAX, 3);
    run(core, 'combat', 1, false, 4); // stays at cap
    expect(core.swarmLevel()).toBeCloseTo(0.7, 3);

    // Boss combat (healthy): target 0.9 > 0.7.
    run(core, 'combat', 1, true, 8); // +2 s
    core.updateAmbience('combat', 1, true, 0);
    expect(core.swarmLevel()).toBeCloseTo(0.9, 3);
    expect(core.swarmLevel()).toBeGreaterThan(0.7);
    expectSynced();
    expect(swarmTarget()).toBeCloseTo(0.9 * SWARM_LAYER_MAX, 3);

    // Low core adds +0.1 * intensity (capped at 1.0).
    run(core, 'combat', 0, true, 4); // +1 s -> target 1.0
    core.updateAmbience('combat', 0, true, 0);
    expect(core.swarmLevel()).toBeCloseTo(1.0, 3);
    expectSynced();
    // Dedupe may leave the last scheduled target up to GAIN_EPSILON (0.001) below.
    expect(Math.abs(swarmTarget() - SWARM_LAYER_MAX)).toBeLessThan(0.0011);

    // Downward ramp (-0.25/s) back toward prep 0.35: 1 s at 1.0 -> 0.75.
    run(core, 'prep', 1, false, 4);
    core.updateAmbience('prep', 1, false, 0);
    expect(core.swarmLevel()).toBeCloseTo(0.75, 3);
    expectSynced();

    // Victory target 0: layer fades to 0 even while density decays.
    core.updateAmbience('victory', 1, false, 0);
    expect(swarmTarget()).toBe(0);
    run(core, 'victory', 1, false, 4); // 1 s: density 0.75 -> 0.5
    expect(core.swarmLevel()).toBeCloseTo(0.5, 2);
    expect(swarmTarget()).toBe(0);
    run(core, 'victory', 1, false, 8); // 3 s total: density reaches 0
    expect(core.swarmLevel()).toBe(0);
  });

  it('boostSwarm adds boost (clamped), updates the layer immediately and decays exponentially', async () => {
    installFakeAudio();
    const core = await unlockedCore();
    const g = inspect(core);
    settle(core, 'combat', 1, false, 5);
    expect(core.swarmLevel()).toBeCloseTo(0.7, 3);

    core.boostSwarm(0.2);
    expect(core.swarmLevel()).toBeCloseTo(0.9, 4);
    // Boost is reflected in the swarm layer immediately.
    expect(currentTarget(g.layers.swarm.gain)).toBeCloseTo(0.9 * SWARM_LAYER_MAX, 3);

    // Decays with updateAmbience: boost *= exp(-dt / 1.8).
    core.updateAmbience('combat', 1, false, 0.25);
    const after1 = 0.7 + 0.2 * Math.exp(-0.25 / 1.8);
    expect(core.swarmLevel()).toBeCloseTo(after1, 4);
    expect(core.swarmLevel()).toBeLessThan(0.9);
    core.updateAmbience('combat', 1, false, 0);
    expect(Math.abs(currentTarget(g.layers.swarm.gain) - after1 * SWARM_LAYER_MAX)).toBeLessThan(0.0011);

    let prev = core.swarmLevel();
    for (let i = 0; i < 15; i++) {
      core.updateAmbience('combat', 1, false, 0.25); // total 4.0 s of decay
      const level = core.swarmLevel();
      expect(level).toBeLessThanOrEqual(prev + 1e-9);
      expect(level).toBeGreaterThanOrEqual(0.7);
      prev = level;
    }
    expect(core.swarmLevel()).toBeCloseTo(0.7 + 0.2 * Math.exp(-4 / 1.8), 3);
    expect(core.swarmLevel()).toBeLessThan(0.73);

    // Clamp: each call adds <= 0.35, total boost <= 0.4.
    const clampCore = await unlockedCore();
    settle(clampCore, 'prep', 1, false, 3); // density 0.35
    expect(clampCore.swarmLevel()).toBeCloseTo(0.35, 3);
    clampCore.boostSwarm(1);
    expect(clampCore.swarmLevel()).toBeCloseTo(0.7, 4); // +0.35
    clampCore.boostSwarm(1);
    expect(clampCore.swarmLevel()).toBeCloseTo(0.75, 4); // boost clamped to 0.4
    clampCore.boostSwarm(0.35);
    expect(clampCore.swarmLevel()).toBeCloseTo(0.75, 4);

    // Level always clamped to 1 even at boss low-core density 1.0 + boost.
    const fullCore = await unlockedCore();
    settle(fullCore, 'combat', 0, true, 8);
    expect(fullCore.swarmLevel()).toBe(1);
    fullCore.boostSwarm(0.35);
    expect(fullCore.swarmLevel()).toBe(1);
    expect(fullCore.swarmLevel()).toBeLessThanOrEqual(1);

    // Invalid amounts are ignored without throwing.
    const invalidCore = await unlockedCore();
    for (const bad of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -1,
      -0.2,
      0,
      undefined,
      null,
      'loud',
      {},
    ]) {
      expect(() => invalidCore.boostSwarm(bad as number)).not.toThrow();
      expect(invalidCore.swarmLevel()).toBe(0);
    }
    invalidCore.boostSwarm(1e9);
    expect(invalidCore.swarmLevel()).toBeCloseTo(0.35, 4);
    invalidCore.boostSwarm(1e9);
    expect(invalidCore.swarmLevel()).toBeCloseTo(0.4, 4);
  });

  it('advances swarm density/boost before unlock and applies the remembered state on build', async () => {
    installFakeAudio();
    const core = new AudioCore();
    expect(core.swarmLevel()).toBe(0);
    run(core, 'combat', 1, false, 12); // 3 s: density 0.54
    expect(core.swarmLevel()).toBeCloseTo(0.54, 3);
    core.boostSwarm(0.1);
    expect(core.swarmLevel()).toBeCloseTo(0.64, 3);
    core.updateAmbience('combat', 1, false, 0.25); // density 0.585, boost decayed
    const expected = 0.585 + 0.1 * Math.exp(-0.25 / 1.8);
    expect(core.swarmLevel()).toBeCloseTo(expected, 3);
    expect(FakeAudioContext.instances).toHaveLength(0);

    await core.unlock();
    const g = inspect(core);
    // Remembered combat state + swarm level applied directly on build.
    expect(g.layers.drone.gain.value).toBeCloseTo(0.21, 6);
    expect(g.layers.buzz.gain.value).toBeCloseTo(0.024, 6);
    expect(g.layers.static.gain.value).toBeCloseTo(0.032, 6);
    expect(g.layers.motor.gain.value).toBeCloseTo(0.026, 6);
    expect(g.layers.sweep.gain.value).toBeCloseTo(1.0, 6);
    expect(g.layers.swarm.gain.value).toBeCloseTo(expected * SWARM_LAYER_MAX, 6);
    expect(g.layers.swarm.gain.events).toHaveLength(0);
    expect(g.layers.buzz.gain.events).toHaveLength(0);

    // A dt=0 update keeps the level and does not schedule needless ramps.
    const eventsBefore = g.layers.swarm.gain.events.length;
    core.updateAmbience('combat', 1, false, 0);
    expect(core.swarmLevel()).toBeCloseTo(expected, 6);
    expect(g.layers.swarm.gain.events).toHaveLength(eventsBefore);
  });

  it('swarmLevel is 0 after dispose; boostSwarm/updateAmbience are harmless no-ops', async () => {
    installFakeAudio();
    const core = await unlockedCore();
    const g = inspect(core);
    settle(core, 'combat', 1, false, 4);
    core.boostSwarm(0.2);
    expect(core.swarmLevel()).toBeGreaterThan(0.8);

    core.dispose();
    expect(core.swarmLevel()).toBe(0);
    const nodeCount = g.ctx.nodes.length;
    expect(() => {
      core.boostSwarm(0.2);
      core.updateAmbience('combat', 0, true, 0.25);
      core.updateAmbience('prep', 1, false, 0.25);
    }).not.toThrow();
    expect(core.swarmLevel()).toBe(0);
    expect(g.ctx.nodes.length).toBe(nodeCount);
  });
});

/* ------------------------------------------------------------------ */
/* Timers: sensor sweep                                                */
/* ------------------------------------------------------------------ */

describe('soundscape timers — sensor sweep pings', () => {
  it('schedules sweep pings (main 0.05, echo 0.012, tick 0.02) on phase timing and auto-disconnects', async () => {
    installFakeAudio();
    const core = await unlockedCore();
    const g = inspect(core);
    const buildCount = g.ctx.nodes.length;
    const pings = (): FakeOscillatorNode[] => newNodes(g.ctx, buildCount).filter(isSweepMain);

    // Prep interval 3.6 s: no ping at 3.5 s, first ping at 3.75 s.
    run(core, 'prep', 1, false, 14);
    expect(pings()).toHaveLength(0);
    run(core, 'prep', 1, false, 1);
    expect(pings()).toHaveLength(1);

    const created = newNodes(g.ctx, buildCount);
    const main = pings()[0];
    expect(main.type).toBe('sine');
    expect(main.frequency.events.map((e) => e.value)).toEqual([1560, 1180]);
    expect(main.started && main.stopped).toBe(true);
    const mainEnv = main.outputs[0] as FakeGainNode;
    expect(mainEnv).toBeInstanceOf(FakeGainNode);
    expect(mainEnv.outputs).toContain(g.layers.sweep);
    const mainInfo = envInfo(mainEnv);
    expect(mainInfo.peak).toBeCloseTo(0.05, 6);
    expect(mainInfo.attack).toBeCloseTo(0.004, 6);
    expect(mainInfo.decay).toBeCloseTo(0.2, 6);

    // Echo blip at +0.16 s: sine 1240→940, peak 0.012, 0.146 s decay.
    const echo = oscillatorsIn(created).find(
      (o) => o.type === 'sine' && o.frequency.events[0]?.value === 1240,
    );
    expect(echo).toBeDefined();
    expect(echo?.frequency.events.map((e) => e.value)).toEqual([1240, 940]);
    expect(echo?.startTime).toBeCloseTo((main.startTime ?? 0) + 0.16, 6);
    const echoEnv = echo?.outputs[0] as FakeGainNode;
    expect(echoEnv.outputs).toContain(g.layers.sweep);
    expect(envInfo(echoEnv).peak).toBeCloseTo(0.012, 6);

    // Tick: tiny bandpass noise burst at 3200 Hz, peak 0.02.
    const tickSrc = created.find((n): n is FakeAudioBufferSourceNode => n instanceof FakeAudioBufferSourceNode && n.outputs[0] instanceof FakeBiquadFilterNode && (n.outputs[0] as FakeBiquadFilterNode).frequency.value === 3200);
    expect(tickSrc).toBeDefined();
    expect(tickSrc?.loop).toBe(true);
    const tickEnv = tickSrc?.outputs[0].outputs[0] as FakeGainNode;
    expect(tickEnv.outputs).toContain(g.layers.sweep);
    expect(envInfo(tickEnv).peak).toBeCloseTo(0.02, 6);

    // Effective child peaks (peak × current sweep layer target) stay <= 0.05.
    const sweepGainTarget = currentTarget(g.layers.sweep.gain);
    expect(sweepGainTarget).toBeCloseTo(0.8, 4);
    for (const env of envelopesInto(created, g.layers.sweep)) {
      expect(envInfo(env).peak * sweepGainTarget).toBeLessThanOrEqual(0.05 + 1e-9);
    }
    // All timer sources are started and stopped.
    for (const s of sourcesIn(created)) {
      expect(s.started).toBe(true);
      expect(s.stopped).toBe(true);
    }

    // Ending the sources auto-disconnects every timer-created node; persistent ones stay.
    g.ctx.flushEnded();
    expect(created.length).toBeGreaterThan(0);
    for (const n of created) expect(n.disconnected).toBe(true);
    for (const src of sourcesIn(created)) expect(src.ended).toBe(true);
    expect(g.layers.drone.disconnected).toBe(false);
  });

  it('uses faster intervals in combat (2.4 s), boss (1.6 s) and with low-core intensity', async () => {
    installFakeAudio();
    const combatCore = await unlockedCore();
    const g1 = inspect(combatCore);
    const start1 = g1.ctx.nodes.length;
    run(combatCore, 'combat', 1, false, 9); // 2.25 s
    expect(newNodes(g1.ctx, start1).filter(isSweepMain)).toHaveLength(0);
    run(combatCore, 'combat', 1, false, 1); // 2.5 s >= 2.4
    expect(newNodes(g1.ctx, start1).filter(isSweepMain)).toHaveLength(1);

    const bossCore = await unlockedCore();
    const g2 = inspect(bossCore);
    const start2 = g2.ctx.nodes.length;
    run(bossCore, 'combat', 1, true, 6); // 1.5 s
    expect(newNodes(g2.ctx, start2).filter(isSweepMain)).toHaveLength(0);
    run(bossCore, 'combat', 1, true, 1); // 1.75 s >= 1.6
    expect(newNodes(g2.ctx, start2).filter(isSweepMain)).toHaveLength(1);

    // Low core (intensity 1) speeds prep up by ×0.8: 3.6 -> 2.88 s.
    const lowCore = await unlockedCore();
    const g3 = inspect(lowCore);
    const start3 = g3.ctx.nodes.length;
    run(lowCore, 'prep', 0, false, 11); // 2.75 s
    expect(newNodes(g3.ctx, start3).filter(isSweepMain)).toHaveLength(0);
    run(lowCore, 'prep', 0, false, 1); // 3.0 s >= 2.88
    expect(newNodes(g3.ctx, start3).filter(isSweepMain)).toHaveLength(1);
  });

  it('stops sweep pings on victory/defeat, resets the timer and resumes after recovery', async () => {
    installFakeAudio();
    const core = await unlockedCore();
    const g = inspect(core);
    const start = g.ctx.nodes.length;
    const pings = (): FakeOscillatorNode[] => newNodes(g.ctx, start).filter(isSweepMain);
    run(core, 'combat', 1, true, 7); // 1.75 s -> 1 ping
    expect(pings()).toHaveLength(1);

    core.updateAmbience('victory', 1, true, 0.25);
    const afterVictory = g.ctx.nodes.length;
    run(core, 'victory', 0, true, 20);
    expect(g.ctx.nodes.length).toBe(afterVictory);
    expect(pings()).toHaveLength(1);

    core.updateAmbience('defeat', 1, true, 0.25);
    run(core, 'defeat', 0, true, 20);
    expect(g.ctx.nodes.length).toBe(afterVictory);

    // Recovery to prep: timer restarts from 0 (3.6 s interval).
    run(core, 'prep', 1, false, 13); // 3.25 s
    expect(pings()).toHaveLength(1);
    run(core, 'prep', 1, false, 2); // 3.75 s
    expect(pings()).toHaveLength(2);
  });
});

/* ------------------------------------------------------------------ */
/* Timers: static crackles                                             */
/* ------------------------------------------------------------------ */

describe('soundscape timers — static crackles', () => {
  it('schedules short bandpass crackle bursts into staticGain on phase timing', async () => {
    installFakeAudio();
    const core = await unlockedCore();
    const g = inspect(core);
    const start = g.ctx.nodes.length;
    const crackles = (): FakeAudioBufferSourceNode[] =>
      newNodes(g.ctx, start).filter(
        (n): n is FakeAudioBufferSourceNode => isStaticCrackleSource(n),
      );

    // Prep: 4.0 s.
    run(core, 'prep', 1, false, 15); // 3.75 s
    expect(crackles()).toHaveLength(0);
    run(core, 'prep', 1, false, 1); // 4.0 s
    expect(crackles()).toHaveLength(1);

    const src = crackles()[0];
    expect(src.loop).toBe(true);
    const filter = src.outputs[0] as FakeBiquadFilterNode;
    expect(filter.type).toBe('bandpass');
    expect(filter.Q.value).toBeCloseTo(1.4, 6);
    expect(filter.frequency.events[0].value).toBe(3800);
    expect(filter.frequency.events[1].value).toBe(2400);
    const duration = filter.frequency.events[1].time - filter.frequency.events[0].time;
    expect(duration).toBeGreaterThanOrEqual(0.05 - 1e-9);
    expect(duration).toBeLessThanOrEqual(0.075 + 1e-9);

    const env = filter.outputs[0] as FakeGainNode;
    expect(env).toBeInstanceOf(FakeGainNode);
    expect(env.outputs).toEqual([g.layers.static]);
    const info = envInfo(env);
    expect(info.peak).toBeGreaterThanOrEqual(0.38 - 1e-9);
    expect(info.peak).toBeLessThanOrEqual(0.46 + 1e-9);
    // Burst length ~0.05–0.075 s total envelope.
    expect(info.attack + info.hold + info.decay).toBeCloseTo(duration, 2);
    // Effective child peak stays well under 0.05.
    expect(info.peak * currentTarget(g.layers.static.gain)).toBeLessThanOrEqual(0.05);
    expect(src.started && src.stopped).toBe(true);
  });

  it('uses faster intervals in combat (2.6 s) and boss (1.7 s), and resets on victory', async () => {
    installFakeAudio();
    const combatCore = await unlockedCore();
    const g1 = inspect(combatCore);
    const s1 = g1.ctx.nodes.length;
    run(combatCore, 'combat', 1, false, 10); // 2.5 s
    expect(newNodes(g1.ctx, s1).filter(isStaticCrackleSource)).toHaveLength(0);
    run(combatCore, 'combat', 1, false, 1); // 2.75 s >= 2.6
    expect(newNodes(g1.ctx, s1).filter(isStaticCrackleSource)).toHaveLength(1);

    const bossCore = await unlockedCore();
    const g2 = inspect(bossCore);
    const s2 = g2.ctx.nodes.length;
    run(bossCore, 'combat', 1, true, 6); // 1.5 s
    expect(newNodes(g2.ctx, s2).filter(isStaticCrackleSource)).toHaveLength(0);
    run(bossCore, 'combat', 1, true, 1); // 1.75 s >= 1.7
    expect(newNodes(g2.ctx, s2).filter(isStaticCrackleSource)).toHaveLength(1);

    // Victory resets; recovery resumes after a full boss interval.
    bossCore.updateAmbience('victory', 1, true, 0.25);
    const afterVictory = g2.ctx.nodes.length;
    run(bossCore, 'victory', 0, true, 20);
    expect(g2.ctx.nodes.length).toBe(afterVictory);

    run(bossCore, 'combat', 1, true, 6); // 1.5 s after reset
    expect(newNodes(g2.ctx, s2).filter(isStaticCrackleSource)).toHaveLength(1);
    run(bossCore, 'combat', 1, true, 1); // 1.75 s -> second crackle
    expect(newNodes(g2.ctx, s2).filter(isStaticCrackleSource)).toHaveLength(2);
  });
});

/* ------------------------------------------------------------------ */
/* Timers: swarm bursts                                                */
/* ------------------------------------------------------------------ */

describe('soundscape timers — swarm bursts', () => {
  it('only bursts above level 0.05, routes variants into swarmGain with bounded peaks', async () => {
    installFakeAudio();
    const core = await unlockedCore();
    const g = inspect(core);
    const start = g.ctx.nodes.length;
    const burstEnvelopes = (): FakeGainNode[] => envelopesInto(newNodes(g.ctx, start), g.layers.swarm);

    // Level gate: with timer only starting once level > 0.05 (after call 1),
    // the first prep burst lands on call 13 (3.25 s), not earlier.
    run(core, 'prep', 1, false, 12); // 3.0 s
    expect(burstEnvelopes()).toHaveLength(0);
    run(core, 'prep', 1, false, 1); // 3.25 s
    const envs = burstEnvelopes();
    expect(envs.length).toBeGreaterThanOrEqual(1);
    expect(envs.length).toBeLessThanOrEqual(2);

    const created = newNodes(g.ctx, start);
    const swarmTarget = currentTarget(g.layers.swarm.gain);
    expect(swarmTarget).toBeGreaterThan(0);
    for (const env of envs) {
      expect(env.outputs).toEqual([g.layers.swarm]);
      const info = envInfo(env);
      if (env.inputs.length === 2) {
        // (a) low formant groan: one sawtooth 84→64 Hz through two bandpass formants.
        expect(info.peak).toBeGreaterThanOrEqual(0.5 - 1e-9);
        expect(info.peak).toBeLessThanOrEqual(0.65 + 1e-9);
        expect(info.attack).toBeGreaterThanOrEqual(0.06 - 1e-9);
        expect(info.attack).toBeLessThanOrEqual(0.1 + 1e-9);
        expect(info.hold).toBeCloseTo(0.08, 6);
        expect(info.decay).toBeGreaterThanOrEqual(0.3 - 1e-9);
        expect(info.decay).toBeLessThanOrEqual(0.4 + 1e-9);
        const filters = env.inputs.map((gain) => (gain as FakeGainNode).inputs[0] as FakeBiquadFilterNode);
        expect(filters.every((f) => f.type === 'bandpass')).toBe(true);
        const f1 = filters.find((f) => f.frequency.events[0].value === 350);
        const f2 = filters.find((f) => f.frequency.events[0].value === 760);
        expect(f1).toBeDefined();
        expect(f2).toBeDefined();
        expect(f1?.Q.value).toBeCloseTo(3.5, 6);
        expect(f2?.Q.value).toBeCloseTo(4, 6);
        expect(f1?.frequency.events[1].value).toBe(300);
        expect(f2?.frequency.events[1].value).toBe(520);
        const osc = upstreamAll(f1 as FakeAudioNode).find(
          (n): n is FakeOscillatorNode => n instanceof FakeOscillatorNode,
        );
        expect(osc?.type).toBe('sawtooth');
        expect(osc?.frequency.events[0].value).toBe(84);
        expect(osc?.frequency.events[1].value).toBe(64);
      } else if (env.inputs[0] instanceof FakeBiquadFilterNode) {
        // (b) scrape/footstep: BP noise 1700→900 Hz Q 1.6.
        const filter = env.inputs[0];
        expect(filter.type).toBe('bandpass');
        expect(filter.Q.value).toBeCloseTo(1.6, 6);
        expect(filter.frequency.events[0].value).toBe(1700);
        expect(filter.frequency.events[1].value).toBe(900);
        expect(info.peak).toBeGreaterThanOrEqual(0.35 - 1e-9);
        expect(info.peak).toBeLessThanOrEqual(0.5 + 1e-9);
        expect(info.attack).toBeCloseTo(0.012, 6);
        const active = info.attack + info.hold + info.decay;
        expect(active).toBeGreaterThanOrEqual(0.06 - 1e-6);
        expect(active).toBeLessThanOrEqual(0.12 + 1e-6);
      } else {
        // (b) tiny footstep thud: sine 70→50 Hz, peak 0.15.
        const thud = env.inputs[0];
        expect(thud).toBeInstanceOf(FakeOscillatorNode);
        const osc = thud as FakeOscillatorNode;
        expect(osc.type).toBe('sine');
        expect(osc.frequency.events[0].value).toBe(70);
        expect(osc.frequency.events[1].value).toBe(50);
        expect(info.peak).toBeCloseTo(0.15, 6);
      }
      // Effective peak into the ambience bus <= 0.05.
      expect(info.peak * swarmTarget).toBeLessThanOrEqual(0.05 + 1e-9);
    }
    for (const s of sourcesIn(created)) {
      expect(s.started).toBe(true);
      expect(s.stopped).toBe(true);
    }

    // Combat (1.2 s base) bursts within 2.5 s; boss (0.9 s base) bursts within 1.5 s.
    const combatCore = await unlockedCore();
    const gc = inspect(combatCore);
    const combatStart = gc.ctx.nodes.length;
    run(combatCore, 'combat', 1, false, 10); // 2.5 s
    expect(envelopesInto(newNodes(gc.ctx, combatStart), gc.layers.swarm).length).toBeGreaterThanOrEqual(1);

    const bossCore = await unlockedCore();
    const gb = inspect(bossCore);
    const bossStart = gb.ctx.nodes.length;
    run(bossCore, 'combat', 1, true, 6); // 1.5 s
    expect(envelopesInto(newNodes(gb.ctx, bossStart), gb.layers.swarm).length).toBeGreaterThanOrEqual(1);

    // Victory stops bursts and further updates create nothing.
    core.updateAmbience('victory', 1, false, 0.25);
    const afterVictory = g.ctx.nodes.length;
    run(core, 'victory', 0, false, 20);
    expect(g.ctx.nodes.length).toBe(afterVictory);
  });

  it('produces both groan and scrape variants over time with all children under the headroom cap', async () => {
    installFakeAudio();
    const core = await unlockedCore();
    const g = inspect(core);
    const start = g.ctx.nodes.length;
    run(core, 'combat', 0, true, 80); // 20 s of boss + low core -> many bursts
    const envs = envelopesInto(newNodes(g.ctx, start), g.layers.swarm);
    const groan = envs.filter((e) => e.inputs.length === 2);
    const scrape = envs.filter((e) => e.inputs.length === 1 && e.inputs[0] instanceof FakeBiquadFilterNode);
    const thuds = envs.filter((e) => e.inputs.length === 1 && e.inputs[0] instanceof FakeOscillatorNode);
    expect(groan.length).toBeGreaterThan(0);
    expect(scrape.length).toBeGreaterThan(0);
    expect(thuds.length).toBe(scrape.length); // every scrape has its tiny thud
    expect(envs.length).toBeGreaterThan(15);

    const swarmTarget = currentTarget(g.layers.swarm.gain);
    expect(Math.abs(swarmTarget - SWARM_LAYER_MAX)).toBeLessThan(0.0011);
    for (const env of envs) {
      const info = envInfo(env);
      expect(info.peak).toBeLessThanOrEqual(0.65 + 1e-9);
      expect(info.peak * swarmTarget).toBeLessThanOrEqual(0.05 + 1e-9);
    }

    // Merge of all child envelopes: flushEnded disconnects every timer-created node.
    g.ctx.flushEnded();
    for (const n of newNodes(g.ctx, start)) expect(n.disconnected).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* Timers: boss siren                                                  */
/* ------------------------------------------------------------------ */

describe('soundscape timers — boss siren swells', () => {
  it('schedules low siren swells only in boss combat (every 4.2–4.6 s)', async () => {
    installFakeAudio();
    // Healthy combat without boss: no siren even after 5 s.
    const plain = await unlockedCore();
    const gp = inspect(plain);
    const plainStart = gp.ctx.nodes.length;
    run(plain, 'combat', 1, false, 20);
    expect(newNodes(gp.ctx, plainStart).filter(isSirenMain)).toHaveLength(0);

    // Boss combat: first siren after ~4.4 s.
    const core = await unlockedCore();
    const g = inspect(core);
    const start = g.ctx.nodes.length;
    const sirens = (): FakeOscillatorNode[] => newNodes(g.ctx, start).filter(isSirenMain);
    run(core, 'combat', 1, true, 17); // 4.25 s
    expect(sirens()).toHaveLength(0);
    run(core, 'combat', 1, true, 1); // 4.5 s
    expect(sirens()).toHaveLength(1);

    const created = newNodes(g.ctx, start);
    const main = sirens()[0];
    expect(main.type).toBe('sawtooth');
    expect(main.frequency.events.map((e) => e.value)).toEqual([98, 147, 98]);
    expect(main.frequency.events[1].time - main.frequency.events[0].time).toBeCloseTo(0.3, 6);
    expect(main.frequency.events[2].time - main.frequency.events[0].time).toBeCloseTo(0.65, 6);
    expect(main.started && main.stopped).toBe(true);

    const filter = main.outputs[0] as FakeBiquadFilterNode;
    expect(filter).toBeInstanceOf(FakeBiquadFilterNode);
    expect(filter.type).toBe('lowpass');
    expect(filter.frequency.value).toBe(520);
    expect(filter.Q.value).toBeCloseTo(1.8, 6);
    const env = filter.outputs[0] as FakeGainNode;
    expect(env.outputs).toEqual([g.layers.boss]);
    const info = envInfo(env);
    expect(info.peak).toBeGreaterThanOrEqual(0.22 - 1e-9);
    expect(info.peak).toBeLessThanOrEqual(0.28 + 1e-9);
    expect(info.attack).toBeCloseTo(0.15, 6);
    expect(info.hold).toBeCloseTo(0.25, 6);
    expect(info.decay).toBeCloseTo(0.5, 6);
    expect(info.peak * currentTarget(g.layers.boss.gain)).toBeLessThanOrEqual(0.05 + 1e-9);

    // Inharmonic metallic partial: 174.6 or 246.9 Hz triangle, 0.2 s, peak 0.07.
    const partial = oscillatorsIn(created).find(
      (o) => o.type === 'triangle' && (o.frequency.value === 174.6 || o.frequency.value === 246.9),
    );
    expect(partial).toBeDefined();
    expect(partial?.startTime).toBeCloseTo((main.startTime ?? 0) + 0.05, 6);
    const partialEnv = partial?.outputs[0] as FakeGainNode;
    expect(partialEnv.outputs).toEqual([g.layers.boss]);
    const pInfo = envInfo(partialEnv);
    expect(pInfo.peak).toBeCloseTo(0.07, 6);
    expect(pInfo.attack + pInfo.hold + pInfo.decay).toBeCloseTo(0.2, 6);
    for (const s of sourcesIn(created)) {
      expect(s.started && s.stopped).toBe(true);
    }

    // Next siren follows 4.2–4.6 s later (+ leftover 0.1 s from the 4.5 s tick).
    run(core, 'combat', 1, true, 16); // +4.0 s
    expect(sirens()).toHaveLength(1);
    run(core, 'combat', 1, true, 2); // +4.5 s
    expect(sirens()).toHaveLength(2);
  });

  it('resets its timer when boss combat ends, on victory, and recovers after', async () => {
    installFakeAudio();
    const core = await unlockedCore();
    const g = inspect(core);
    const start = g.ctx.nodes.length;
    const sirens = (): FakeOscillatorNode[] => newNodes(g.ctx, start).filter(isSirenMain);

    run(core, 'combat', 1, true, 16); // 4.0 s boss, no siren yet
    expect(sirens()).toHaveLength(0);
    core.updateAmbience('combat', 1, false, 0.25); // boss ends -> timer reset
    run(core, 'combat', 1, true, 17); // 4.25 s boss again
    expect(sirens()).toHaveLength(0);
    run(core, 'combat', 1, true, 1); // 4.5 s
    expect(sirens()).toHaveLength(1);

    // Victory resets timer and stops scheduling.
    core.updateAmbience('victory', 1, true, 0.25);
    const afterVictory = g.ctx.nodes.length;
    run(core, 'victory', 0, true, 20);
    expect(g.ctx.nodes.length).toBe(afterVictory);
    expect(sirens()).toHaveLength(1);

    // Recovery: another full boss interval is needed.
    run(core, 'combat', 1, true, 17); // 4.25 s
    expect(sirens()).toHaveLength(1);
    run(core, 'combat', 1, true, 1); // 4.5 s
    expect(sirens()).toHaveLength(2);
  });
});

/* ------------------------------------------------------------------ */
/* Timers: low-core alert pulse                                        */
/* ------------------------------------------------------------------ */

describe('soundscape timers — low-core alert pulse', () => {
  it('beeps 466 Hz then 392 Hz (+233 Hz support) into alarmGain on the low-core timer', async () => {
    installFakeAudio();
    const core = await unlockedCore();
    const g = inspect(core);
    const start = g.ctx.nodes.length;
    const alertEnvelopes = (): FakeGainNode[] => envelopesInto(newNodes(g.ctx, start), g.layers.alarm);

    // Healthy core: never any alert pulse (alarm layer stays silent at intensity 0).
    const healthy = await unlockedCore();
    const gh = inspect(healthy);
    const hs = gh.ctx.nodes.length;
    run(healthy, 'combat', 1, false, 24); // 6 s
    expect(envelopesInto(newNodes(gh.ctx, hs), gh.layers.alarm)).toHaveLength(0);

    // coreRatio 0.1 -> intensity 0.7143 -> alert interval ~1.286 s.
    run(core, 'combat', 0.1, false, 5); // 1.25 s
    expect(alertEnvelopes()).toHaveLength(0);
    run(core, 'combat', 0.1, false, 1); // 1.5 s -> pulse
    const envs = alertEnvelopes();
    expect(envs).toHaveLength(3);
    const created = newNodes(g.ctx, start);
    const alertOscs = oscillatorsIn(created).filter(
      (o) =>
        o.frequency.events.length === 1 &&
        [466.16, 392, 233.08].includes(o.frequency.events[0].value) &&
        o.frequency.events[0].type === 'setValueAtTime',
    );
    expect(alertOscs.map((o) => o.frequency.events[0].value).sort((a, b) => a - b)).toEqual([233.08, 392, 466.16]);
    const first = alertOscs.find((o) => o.frequency.events[0].value === 466.16) as FakeOscillatorNode;
    const second = alertOscs.find((o) => o.frequency.events[0].value === 392) as FakeOscillatorNode;
    const support = alertOscs.find((o) => o.frequency.events[0].value === 233.08) as FakeOscillatorNode;
    expect(first.type).toBe('triangle'); // muted, not a harsh square
    expect(second.type).toBe('sine');
    expect(support.type).toBe('sine');
    expect((second.startTime ?? 0) - (first.startTime ?? 0)).toBeCloseTo(0.2, 6);

    const target = currentTarget(g.layers.alarm.gain);
    expect(target).toBeCloseTo(0.06 * ((0.35 - 0.1) / 0.35), 6);
    const byFreq = new Map<number, FakeGainNode>();
    for (const osc of alertOscs) {
      const env = osc.outputs[0] as FakeGainNode;
      expect(env).toBeInstanceOf(FakeGainNode);
      expect(env.outputs).toEqual([g.layers.alarm]);
      byFreq.set(osc.frequency.events[0].value, env);
    }
    const a = envInfo(byFreq.get(466.16) as FakeGainNode);
    expect(a.peak).toBeCloseTo(0.36, 6);
    expect(a.attack).toBeCloseTo(0.006, 6);
    expect(a.hold).toBeCloseTo(0.05, 6);
    expect(a.decay).toBeCloseTo(0.13, 6);
    const b = envInfo(byFreq.get(392) as FakeGainNode);
    expect(b.peak).toBeCloseTo(0.34, 6);
    expect(b.attack).toBeCloseTo(0.006, 6);
    expect(b.hold).toBeCloseTo(0.05, 6);
    expect(b.decay).toBeCloseTo(0.15, 6);
    const c = envInfo(byFreq.get(233.08) as FakeGainNode);
    expect(c.peak).toBeCloseTo(0.16, 6);
    expect(c.attack).toBeCloseTo(0.01, 6);
    expect(c.hold).toBeCloseTo(0.06, 6);
    expect(c.decay).toBeCloseTo(0.18, 6);

    // Effective raw pulse peak ≈ 0.06 layer × 0.36 child ≈ 0.022, capped at <= 0.05.
    for (const info of [a, b, c]) {
      expect(info.peak * target).toBeLessThanOrEqual(0.05 + 1e-9);
      expect(info.peak * target).toBeLessThanOrEqual(0.025);
    }
    for (const s of sourcesIn(created)) {
      expect(s.started && s.stopped).toBe(true);
    }
  });

  it('speeds up at deeper low core, resets when healthy/victory, and recovers', async () => {
    installFakeAudio();
    // Intensity 1 -> interval 1.2 s.
    const deep = await unlockedCore();
    const gd = inspect(deep);
    const ds = gd.ctx.nodes.length;
    const deepEnvs = (): FakeGainNode[] => envelopesInto(newNodes(gd.ctx, ds), gd.layers.alarm);
    run(deep, 'combat', 0, false, 4); // 1.0 s
    expect(deepEnvs()).toHaveLength(0);
    run(deep, 'combat', 0, false, 1); // 1.25 s >= 1.2
    expect(deepEnvs()).toHaveLength(3);

    // Healthy frame resets the alert timer (no alert while healthy).
    deep.updateAmbience('combat', 1, false, 0.25);
    run(deep, 'combat', 0, false, 4); // 1.0 s after reset
    expect(deepEnvs()).toHaveLength(3);
    run(deep, 'combat', 0, false, 1); // 1.25 s -> next pulse
    expect(deepEnvs()).toHaveLength(6);

    // Victory resets + stops; recovery resumes.
    deep.updateAmbience('victory', 0, false, 0.25);
    const countAtVictory = deepEnvs().length;
    const nodesAtVictory = gd.ctx.nodes.length;
    run(deep, 'victory', 0, false, 20);
    expect(gd.ctx.nodes.length).toBe(nodesAtVictory);
    expect(deepEnvs()).toHaveLength(countAtVictory);

    run(deep, 'combat', 0, false, 4); // 1.0 s
    expect(deepEnvs().length).toBe(countAtVictory);
    run(deep, 'combat', 0, false, 1); // 1.25 s -> alert resumes
    expect(deepEnvs().length).toBe(countAtVictory + 3);

    // Auto-disconnect after sources end.
    gd.ctx.flushEnded();
    for (const n of newNodes(gd.ctx, ds)) expect(n.disconnected).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* Dispose + robustness                                                */
/* ------------------------------------------------------------------ */

describe('soundscape dispose and robustness', () => {
  it('dispose stops/disconnects pending timer one-shots and schedules nothing afterwards', async () => {
    installFakeAudio();
    const core = await unlockedCore();
    const g = inspect(core);
    const start = g.ctx.nodes.length;

    run(core, 'combat', 0, true, 30); // 7.5 s of boss + low core: every timer fires
    const created = newNodes(g.ctx, start);
    expect(envelopesInto(created, g.layers.sweep).length).toBeGreaterThan(0); // sensor ping
    expect(envelopesInto(created, g.layers.static).length).toBeGreaterThan(0); // crackle
    expect(envelopesInto(created, g.layers.swarm).length).toBeGreaterThan(0); // swarm burst
    expect(envelopesInto(created, g.layers.boss).length).toBeGreaterThan(0); // boss siren (+partial)
    expect(envelopesInto(created, g.layers.alarm).length).toBeGreaterThan(0); // alert pulse
    expect(envelopesInto(created, g.layers.heartbeat).length).toBeGreaterThan(0); // heartbeat
    expect(sourcesIn(created).length).toBeGreaterThan(10);
    expect(sourcesIn(created).some((s) => s.started && s.stopped && !s.ended)).toBe(true);

    expect(() => core.dispose()).not.toThrow();
    // Every node in the fake context (including pending one-shots) is disconnected and stopped.
    for (const node of g.ctx.nodes) expect(node.disconnected).toBe(true);
    for (const source of g.ctx.sources()) expect(source.stopped).toBe(true);
    expect(g.ctx.closeCalls).toBe(1);

    const nodeCountAtDispose = g.ctx.nodes.length;
    expect(() => {
      run(core, 'combat', 0, true, 20);
      core.boostSwarm(0.2);
      core.updateAmbience('victory', 0, false, 0.25);
    }).not.toThrow();
    expect(core.swarmLevel()).toBe(0);
    expect(g.ctx.nodes.length).toBe(nodeCountAtDispose);
    expect(() => g.ctx.flushEnded()).not.toThrow();
  });

  it('never throws on wild dt / ratio / bossActive / boost amounts and without AudioContext', async () => {
    installNoAudio();
    const offline = new AudioCore();
    expect(() => {
      offline.updateAmbience('combat', 0.01, true, 0.25);
      offline.updateAmbience('victory', Number.NaN, false, Number.NaN);
      offline.updateAmbience(undefined as unknown as GamePhase, undefined as unknown as number, true, 1e9);
      offline.boostSwarm(0.2);
      offline.boostSwarm(Number.NaN);
    }).not.toThrow();
    expect(Number.isFinite(offline.swarmLevel())).toBe(true);
    expect(offline.swarmLevel()).toBeGreaterThanOrEqual(0);
    expect(offline.swarmLevel()).toBeLessThanOrEqual(1);
    offline.dispose();
    expect(offline.swarmLevel()).toBe(0);
    expect(() => {
      offline.updateAmbience('combat', 0.1, true, 0.25);
      offline.boostSwarm(0.3);
    }).not.toThrow();

    // Updates before unlock create no AudioContext and are remembered on build.
    uninstallFakeAudio();
    installFakeAudio();
    const pre = new AudioCore();
    for (let i = 0; i < 40; i++) pre.updateAmbience('combat', 0.05, true, 0.25);
    pre.boostSwarm(0); // invalid/no-op
    expect(FakeAudioContext.instances).toHaveLength(0);
    const intensity = (0.35 - 0.05) / 0.35;
    const expectedLevel = 0.9 + 0.1 * intensity;
    expect(pre.swarmLevel()).toBeCloseTo(expectedLevel, 4);
    await pre.unlock();
    const gp = inspect(pre);
    expect(gp.layers.drone.gain.value).toBeCloseTo(0.28, 6);
    expect(gp.layers.boss.gain.value).toBeCloseTo(0.16, 6);
    expect(gp.layers.buzz.gain.value).toBeCloseTo(0.03 + 0.006 * intensity, 6);
    expect(gp.layers.static.gain.value).toBeCloseTo(0.038 + 0.006 * intensity, 6);
    expect(gp.layers.motor.gain.value).toBeCloseTo(0.032, 6);
    expect(gp.layers.sweep.gain.value).toBeCloseTo(1.0, 6);
    expect(gp.layers.swarm.gain.value).toBeCloseTo(expectedLevel * SWARM_LAYER_MAX, 6);
    expect(gp.layers.heartbeat.gain.value).toBeCloseTo(0.9 * intensity, 6);

    // Wild arguments on a live graph never throw and keep all targets finite/non-negative.
    const core = await unlockedCore();
    const g = inspect(core);
    const phases: unknown[] = ['prep', 'combat', 'victory', 'defeat', 'bogus', undefined, null, 42];
    const ratios: unknown[] = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, 0.2, 1, 5, -5];
    const bosses: unknown[] = [true, false, 0, 1, 'yes', undefined, null];
    const dts: unknown[] = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -5, 0, 0.016, 1e9];
    for (let i = 0; i < 60; i++) {
      const phase = phases[i % phases.length] as GamePhase;
      const ratio = ratios[(i * 3) % ratios.length] as number;
      const boss = bosses[(i * 5) % bosses.length];
      const dt = dts[(i * 4) % dts.length] as number;
      expect(() => core.updateAmbience(phase, ratio, boss as boolean, dt)).not.toThrow();
      const level = core.swarmLevel();
      expect(Number.isFinite(level)).toBe(true);
      expect(level).toBeGreaterThanOrEqual(0);
      expect(level).toBeLessThanOrEqual(1);
      for (const name of LAYER_NAMES) {
        const t = currentTarget(g.layers[name].gain);
        expect(Number.isFinite(t), `${name} target finite`).toBe(true);
        expect(t).toBeGreaterThanOrEqual(0);
      }
    }

    // Random boost amounts keep the level bounded.
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -3, 0, 1e9, -1e9]) {
      expect(() => core.boostSwarm(bad)).not.toThrow();
      const level = core.swarmLevel();
      expect(Number.isFinite(level)).toBe(true);
      expect(level).toBeGreaterThanOrEqual(0);
      expect(level).toBeLessThanOrEqual(1);
    }
  });
});
