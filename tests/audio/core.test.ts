import { afterEach, describe, expect, it } from 'vitest';
import { AMBIENCE_LAYER_NAMES, AudioCore, COMPRESSOR_POLICY, MAX_VOICES, SWARM_LAYER_MAX } from '../../src/audio/core';
import type { GamePhase } from '../../src/game/types';
import {
  FakeAudioContext,
  FakeAudioNode,
  FakeAudioParam,
  FakeBiquadFilterNode,
  FakeDynamicsCompressorNode,
  FakeGainNode,
  FakeOscillatorNode,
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
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

const LAYER_NAMES = AMBIENCE_LAYER_NAMES;
type LayerName = (typeof LAYER_NAMES)[number];

/** Last value explicitly driven on a param, or null when never scheduled. */
function drivenTarget(param: FakeAudioParam): number | null {
  for (let i = param.events.length - 1; i >= 0; i--) {
    const e = param.events[i];
    if (e.type === 'cancelScheduledValues' || e.type === 'cancelAndHoldAtTime') continue;
    return e.value;
  }
  return null;
}

/** Current target of a param: last scheduled value, else its direct value. */
function currentTarget(param: FakeAudioParam): number {
  return drivenTarget(param) ?? param.value;
}

interface Inspected {
  ctx: FakeAudioContext;
  destination: FakeAudioNode;
  compressor: FakeDynamicsCompressorNode;
  master: FakeGainNode;
  sfx: FakeGainNode;
  ambience: FakeGainNode;
  layerList: FakeGainNode[];
  layers: Record<LayerName, FakeGainNode>;
  droneFilter: FakeBiquadFilterNode;
  windFilter: FakeBiquadFilterNode;
  filters: FakeBiquadFilterNode[];
}

function inspect(core: AudioCore): Inspected {
  const ctx = lastFakeContext();
  if (!ctx) throw new Error('expected a FakeAudioContext');
  const ctxAsAudio = ctx as unknown as AudioContext;
  const sfx = core.sfxBus() as unknown as FakeGainNode;
  expect(core.context()).toBe(ctxAsAudio);
  expect(sfx).toBeInstanceOf(FakeGainNode);

  const compressor = findInput(ctx.destination, (n) => n.kind === 'compressor') as FakeDynamicsCompressorNode | null;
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

  const filterInto = (layer: FakeGainNode): FakeBiquadFilterNode => {
    const f = layer.inputs.find((n): n is FakeBiquadFilterNode => n instanceof FakeBiquadFilterNode);
    if (!f) throw new Error('filter not found');
    return f;
  };

  return {
    ctx,
    destination: ctx.destination,
    compressor,
    master,
    sfx,
    ambience,
    layerList,
    layers,
    droneFilter: filterInto(layers.drone),
    windFilter: filterInto(layers.wind),
    filters: ctx.nodes.filter((n): n is FakeBiquadFilterNode => n instanceof FakeBiquadFilterNode),
  };
}

function layerTargets(layers: Record<LayerName, FakeGainNode>): Record<LayerName, number> {
  const out = {} as Record<LayerName, number>;
  for (const name of LAYER_NAMES) out[name] = currentTarget(layers[name].gain);
  return out;
}

function layerEventCount(layers: Record<LayerName, FakeGainNode>): number {
  let total = 0;
  for (const name of LAYER_NAMES) total += layers[name].gain.events.length;
  return total;
}

function expectSmoothRamp(param: FakeAudioParam, expectedTarget: number): void {
  const types = param.events.map((e) => e.type);
  const targetIndex = types.lastIndexOf('setTargetAtTime');
  expect(targetIndex).toBeGreaterThan(0);
  expect(types.lastIndexOf('cancelScheduledValues')).toBeGreaterThanOrEqual(0);
  expect(types.lastIndexOf('cancelScheduledValues')).toBeLessThan(targetIndex);
  const targetEvent = param.events[targetIndex];
  expect(targetEvent.value).toBeCloseTo(expectedTarget, 6);
  expect(targetEvent.timeConstant).toBeGreaterThan(0.1);
  expect(targetEvent.timeConstant).toBeLessThan(0.6);
}

async function unlockedCore(): Promise<AudioCore> {
  const core = new AudioCore();
  await core.unlock();
  return core;
}

/* ------------------------------------------------------------------ */
/* Construction / unlock robustness                                    */
/* ------------------------------------------------------------------ */

describe('AudioCore construction and unlock', () => {
  it('imports and constructs without AudioContext; unlock resolves quietly', async () => {
    installNoAudio();
    let core!: AudioCore;
    expect(() => {
      core = new AudioCore();
    }).not.toThrow();

    expect(core.isUnlocked()).toBe(false);
    expect(core.isRunning()).toBe(false);
    expect(core.context()).toBeNull();
    expect(core.sfxBus()).toBeNull();
    expect(core.now()).toBe(0);
    expect(core.acquireVoice(1)).toBeNull();
    expect(core.activeVoiceCount()).toBe(0);
    expect(core.noiseBuffer()).toBeNull();
    expect(MAX_VOICES).toBe(28);

    await expect(core.unlock()).resolves.toBeUndefined();
    expect(core.isUnlocked()).toBe(false);
    expect(core.isRunning()).toBe(false);
    expect(core.context()).toBeNull();

    expect(() => {
      core.updateAmbience('combat', 0.05, true, 0.016);
      core.setVolume(0.5, false);
      core.releaseVoice(null);
      core.releaseVoice(123);
      core.dispose();
      core.dispose();
    }).not.toThrow();
  });

  it('resolves quietly when the AudioContext constructor throws', async () => {
    installBrokenAudio();
    const core = new AudioCore();
    await expect(core.unlock()).resolves.toBeUndefined();
    expect(core.isUnlocked()).toBe(false);
    expect(core.isRunning()).toBe(false);
    expect(core.context()).toBeNull();
    expect(core.sfxBus()).toBeNull();
    expect(core.acquireVoice(1)).toBeNull();
    expect(core.noiseBuffer()).toBeNull();
    expect(() => core.updateAmbience('prep', 1, false, 0.016)).not.toThrow();
  });

  it('resolves quietly when resume rejects, stays retryable, and works once resume succeeds', async () => {
    installFakeAudio({ resume: 'reject' });
    const core = new AudioCore();
    await expect(core.unlock()).resolves.toBeUndefined();

    const ctx = lastFakeContext();
    if (!ctx) throw new Error('expected context');
    expect(ctx.resumeCalls).toBe(1);
    expect(core.isUnlocked()).toBe(true);
    expect(core.isRunning()).toBe(false);
    expect(core.context()).toBeNull();
    expect(core.sfxBus()).toBeNull();
    expect(core.now()).toBe(ctx.currentTime);
    expect(core.acquireVoice(1)).toBeNull();
    // A context exists even while suspended, so the shared noise buffer is available.
    expect(core.noiseBuffer()).not.toBeNull();
    expect(() => core.updateAmbience('prep', 1, false, 0.016)).not.toThrow();

    ctx.resumeMode = 'resolve';
    await expect(core.unlock()).resolves.toBeUndefined();
    expect(ctx.resumeCalls).toBe(2);
    expect(core.isRunning()).toBe(true);
    expect(core.context()).toBe(ctx as unknown as AudioContext);
    expect(core.sfxBus()).not.toBeNull();
    expect(core.acquireVoice(1)).not.toBeNull();
    expect(FakeAudioContext.instances).toHaveLength(1);
  });

  it('treats suspended/interrupted contexts as unusable until resumed', async () => {
    installFakeAudio({ resume: 'stay-suspended' });
    const core = new AudioCore();
    await core.unlock();

    const ctx = lastFakeContext();
    if (!ctx) throw new Error('expected context');
    expect(core.isUnlocked()).toBe(true);
    expect(core.isRunning()).toBe(false);
    expect(core.context()).toBeNull();
    expect(core.sfxBus()).toBeNull();
    expect(core.now()).toBe(0);

    ctx.state = 'interrupted' as AudioContextState;
    expect(core.isRunning()).toBe(false);
    expect(core.context()).toBeNull();

    ctx.resumeMode = 'resolve';
    await core.unlock();
    expect(core.isRunning()).toBe(true);
    expect(core.context()).toBe(ctx as unknown as AudioContext);
    expect(FakeAudioContext.instances).toHaveLength(1);
  });

  it('creates exactly one context lazily; concurrent and repeated unlock share/retry safely', async () => {
    installFakeAudio();
    const core = new AudioCore();
    expect(FakeAudioContext.instances).toHaveLength(0);
    expect(core.isUnlocked()).toBe(false);

    const p1 = core.unlock();
    const p2 = core.unlock();
    expect(p1).toBe(p2);
    await Promise.all([p1, p2]);

    expect(FakeAudioContext.instances).toHaveLength(1);
    const ctx = FakeAudioContext.instances[0];
    expect(ctx.state).toBe('running');
    expect(ctx.resumeCalls).toBe(1);
    expect(core.isUnlocked()).toBe(true);
    expect(core.isRunning()).toBe(true);
    expect(core.context()).toBe(ctx as unknown as AudioContext);

    await core.unlock();
    await core.unlock();
    expect(FakeAudioContext.instances).toHaveLength(1);
    expect(ctx.resumeCalls).toBe(1);
  });

  it('skips resume when the context is already running', async () => {
    installFakeAudio({ initialState: 'running' });
    const core = await unlockedCore();
    const ctx = lastFakeContext();
    if (!ctx) throw new Error('expected context');
    expect(ctx.resumeCalls).toBe(0);
    expect(core.isRunning()).toBe(true);
  });

  it('cleans up and stays harmless when graph construction fails, then can retry', async () => {
    installFakeAudio();
    const original = FakeAudioContext.prototype.createOscillator;
    const core = new AudioCore();
    try {
      FakeAudioContext.prototype.createOscillator = function broken(): FakeOscillatorNode {
        throw new Error('oscillator failure');
      };
      await expect(core.unlock()).resolves.toBeUndefined();
    } finally {
      FakeAudioContext.prototype.createOscillator = original;
    }

    expect(FakeAudioContext.instances).toHaveLength(1);
    const first = FakeAudioContext.instances[0];
    expect(first.state).toBe('closed');
    expect(first.closeCalls).toBe(1);
    expect(core.isUnlocked()).toBe(false);
    expect(core.isRunning()).toBe(false);
    expect(core.context()).toBeNull();
    expect(core.sfxBus()).toBeNull();
    expect(core.noiseBuffer()).toBeNull();
    expect(first.nodes.every((n) => n.disconnected)).toBe(true);

    await core.unlock();
    expect(FakeAudioContext.instances).toHaveLength(2);
    expect(core.isRunning()).toBe(true);
    expect(core.noiseBuffer()).not.toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* Graph wiring                                                        */
/* ------------------------------------------------------------------ */

describe('AudioCore signal graph', () => {
  it('wires sfx bus and ambience bus into masterGain -> compressor -> destination', async () => {
    installFakeAudio();
    const core = await unlockedCore();
    const g = inspect(core);

    // destination <- compressor <- masterGain <- { sfxGain, ambienceGain }
    expect(g.destination.inputs).toContain(g.compressor);
    expect(g.compressor.outputs).toContain(g.destination);
    expect(g.compressor.inputs).toContain(g.master);
    expect(g.master.outputs).toContain(g.compressor);

    expect(findInput(g.destination, (n) => n === (g.sfx as unknown as FakeAudioNode))).toBe(g.sfx);
    expect(g.sfx.outputs).toEqual([g.master]);
    expect(g.master.inputs).toContain(g.sfx);
    expect(g.master.inputs).toContain(g.ambience);
    expect(g.ambience.outputs).toEqual([g.master]);

    // Compressor configured as a safety limiter per COMPRESSOR_POLICY (headroom redesign, R4-04).
    expect(g.compressor.threshold.value).toBe(COMPRESSOR_POLICY.thresholdDb);
    expect(g.compressor.knee.value).toBe(COMPRESSOR_POLICY.kneeDb);
    expect(g.compressor.ratio.value).toBe(COMPRESSOR_POLICY.ratio);
    expect(g.compressor.attack.value).toBe(COMPRESSOR_POLICY.attackSec);
    expect(g.compressor.release.value).toBe(COMPRESSOR_POLICY.releaseSec);
    // Headroom policy values: normal one-shots stay below threshold at default volume.
    expect(g.compressor.threshold.value).toBe(-3);
    expect(g.compressor.knee.value).toBe(4);
    expect(g.compressor.ratio.value).toBe(4);
    expect(g.compressor.attack.value).toBeCloseTo(0.002, 9);
    expect(g.compressor.release.value).toBeCloseTo(0.1, 9);

    // Bus defaults.
    expect(g.master.gain.value).toBe(1);
    expect(g.sfx.gain.value).toBe(1);
    expect(g.ambience.gain.value).toBe(1);

    // Twelve persistent ambience layers in fixed order, each feeding the ambience bus directly.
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
    expect(g.ambience.inputs).toHaveLength(LAYER_NAMES.length);
    expect(g.layerList).toHaveLength(LAYER_NAMES.length);
    for (const name of LAYER_NAMES) {
      const layer = g.layers[name];
      expect(layer).toBeInstanceOf(FakeGainNode);
      expect(layer.outputs).toEqual([g.ambience]);
    }

    // Layer synthesis plumbing.
    expect(g.droneFilter.type).toBe('lowpass');
    expect(g.windFilter.type).toBe('bandpass');
    const windSource = g.windFilter.inputs.find((n) => n.kind === 'bufferSource');
    expect(windSource).toBeDefined();

    // All persistent sources are started and running (16 oscillators/noise loops).
    const started = g.ctx.startedSources();
    expect(started.length).toBe(16);
    expect(started.every((s) => !s.stopped)).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* Volume                                                              */
/* ------------------------------------------------------------------ */

describe('AudioCore.setVolume', () => {
  it('defaults to full volume', async () => {
    installFakeAudio();
    const core = await unlockedCore();
    const g = inspect(core);
    expect(g.master.gain.value).toBe(1);
  });

  it('remembers volume/mute before unlock and applies them directly on build', async () => {
    installFakeAudio();
    const core = new AudioCore();
    core.setVolume(0.5, false);
    await core.unlock();
    const g = inspect(core);
    expect(g.master.gain.value).toBeCloseTo(0.25, 6); // quadratic volume curve
    expect(g.master.gain.events).toHaveLength(0);
  });

  it('applies muted state remembered before unlock', async () => {
    installFakeAudio();
    const core = new AudioCore();
    core.setVolume(0.8, true);
    await core.unlock();
    const g = inspect(core);
    expect(g.master.gain.value).toBe(0);

    core.setVolume(0.8, false);
    expect(currentTarget(g.master.gain)).toBeCloseTo(0.64, 6);
  });

  it('smoothly ramps master gain for volume and mute changes', async () => {
    installFakeAudio();
    const core = await unlockedCore();
    const g = inspect(core);
    const param = g.master.gain;

    g.ctx.advance(0.5);
    param.resetEvents();
    core.setVolume(0.5, false);
    expect(param.events.map((e) => e.type)).toEqual([
      'cancelScheduledValues',
      'setValueAtTime',
      'linearRampToValueAtTime',
    ]);
    expect(param.events[0].time).toBe(0.5);
    expect(param.events[2].value).toBeCloseTo(0.25, 6);
    expect(param.events[2].time).toBeGreaterThan(0.5);
    expect(param.events[2].time).toBeLessThan(0.5 + 0.2);

    g.ctx.advance(0.5);
    param.resetEvents();
    core.setVolume(0.5, true);
    expect(param.events[0].type).toBe('cancelScheduledValues');
    expect(param.events[0].time).toBe(1.0);
    const ramp = param.events[param.events.length - 1];
    expect(ramp.type).toBe('linearRampToValueAtTime');
    expect(ramp.value).toBe(0);
    expect(param.lastValue).toBe(0);

    param.resetEvents();
    core.setVolume(0.5, false);
    expect(currentTarget(param)).toBeCloseTo(0.25, 6);
  });

  it('clamps out-of-range values and treats NaN / infinities safely', async () => {
    installFakeAudio();
    const core = await unlockedCore();
    const g = inspect(core);
    const param = g.master.gain;

    core.setVolume(2, false);
    expect(currentTarget(param)).toBe(1);
    core.setVolume(-3, false);
    expect(currentTarget(param)).toBe(0);
    core.setVolume(Number.NaN, false);
    expect(currentTarget(param)).toBe(0);
    core.setVolume(Number.POSITIVE_INFINITY, false);
    expect(currentTarget(param)).toBe(1);
    core.setVolume(Number.NEGATIVE_INFINITY, false);
    expect(currentTarget(param)).toBe(0);

    core.setVolume(0.7, false);
    expect(currentTarget(param)).toBeCloseTo(0.49, 6);
    core.setVolume(0.7, true);
    expect(currentTarget(param)).toBe(0);
    core.setVolume(0.7, false);
    expect(currentTarget(param)).toBeCloseTo(0.49, 6);
  });

  it('is a no-op after dispose', async () => {
    installFakeAudio();
    const core = await unlockedCore();
    const g = inspect(core);
    core.dispose();
    g.master.gain.resetEvents();
    expect(() => core.setVolume(0.2, false)).not.toThrow();
    expect(g.master.gain.events).toHaveLength(0);
  });
});

/* ------------------------------------------------------------------ */
/* Voice slots                                                         */
/* ------------------------------------------------------------------ */

describe('AudioCore voice slots', () => {
  it('returns null without a running context', async () => {
    installNoAudio();
    const silent = new AudioCore();
    expect(silent.acquireVoice(1)).toBeNull();
    expect(silent.activeVoiceCount()).toBe(0);

    uninstallFakeAudio();
    installFakeAudio({ resume: 'stay-suspended' });
    const suspended = new AudioCore();
    await suspended.unlock();
    expect(suspended.acquireVoice(1)).toBeNull();
    expect(() => {
      suspended.releaseVoice(null);
      suspended.releaseVoice(42);
    }).not.toThrow();
    expect(suspended.activeVoiceCount()).toBe(0);
  });

  it('caps active voices at MAX_VOICES and frees slots on release', async () => {
    installFakeAudio();
    const core = await unlockedCore();
    const tokens: number[] = [];
    for (let i = 0; i < MAX_VOICES; i++) {
      const token = core.acquireVoice(5);
      expect(typeof token).toBe('number');
      expect(token).not.toBeNull();
      tokens.push(token as number);
    }
    expect(new Set(tokens).size).toBe(MAX_VOICES);
    expect(core.activeVoiceCount()).toBe(MAX_VOICES);
    expect(core.acquireVoice(5)).toBeNull();

    core.releaseVoice(tokens[0]);
    core.releaseVoice(tokens[0]); // idempotent
    expect(core.activeVoiceCount()).toBe(MAX_VOICES - 1);

    const replacement = core.acquireVoice(5);
    expect(replacement).not.toBeNull();
    expect(tokens).not.toContain(replacement);
    expect(core.activeVoiceCount()).toBe(MAX_VOICES);
    expect(core.acquireVoice(5)).toBeNull();

    expect(() => {
      core.releaseVoice(null);
      core.releaseVoice(999999);
      core.releaseVoice(-1);
      core.releaseVoice(Number.NaN);
    }).not.toThrow();
    expect(core.activeVoiceCount()).toBe(MAX_VOICES);
  });

  it('expires slots by AudioContext time and allows new voices after expiry', async () => {
    installFakeAudio();
    const core = await unlockedCore();
    const ctx = lastFakeContext();
    if (!ctx) throw new Error('expected context');

    const token = core.acquireVoice(1);
    expect(token).not.toBeNull();
    ctx.advance(0.99);
    expect(core.activeVoiceCount()).toBe(1);
    expect(core.acquireVoice(5)).not.toBeNull();

    ctx.advance(0.01); // first slot expires exactly at currentTime
    expect(core.activeVoiceCount()).toBe(1); // only the second (5s) voice remains
  });

  it('prunes all expired slots directly via activeVoiceCount', async () => {
    installFakeAudio();
    const core = await unlockedCore();
    const ctx = lastFakeContext();
    if (!ctx) throw new Error('expected context');

    for (let i = 0; i < MAX_VOICES; i++) core.acquireVoice(1);
    expect(core.acquireVoice(1)).toBeNull();
    ctx.advance(1.001);
    expect(core.activeVoiceCount()).toBe(0);
    expect(core.acquireVoice(1)).not.toBeNull();
  });

  it('clamps durations to a sane minimum and maximum', async () => {
    installFakeAudio();
    const core = await unlockedCore();
    const ctx = lastFakeContext();
    if (!ctx) throw new Error('expected context');

    expect(core.acquireVoice(0)).not.toBeNull();
    expect(core.acquireVoice(-5)).not.toBeNull();
    expect(core.acquireVoice(Number.NaN)).not.toBeNull();
    ctx.advance(0.019);
    expect(core.activeVoiceCount()).toBe(3);
    ctx.advance(0.001); // 0.02s minimum
    expect(core.activeVoiceCount()).toBe(0);

    expect(core.acquireVoice(1e9)).not.toBeNull();
    ctx.advance(30);
    expect(core.activeVoiceCount()).toBe(0);
  });
});

/* ------------------------------------------------------------------ */
/* Noise buffer                                                        */
/* ------------------------------------------------------------------ */

describe('AudioCore.noiseBuffer', () => {
  it('is null before unlock and after dispose', async () => {
    installFakeAudio();
    const core = new AudioCore();
    expect(core.noiseBuffer()).toBeNull();
    await core.unlock();
    expect(core.noiseBuffer()).not.toBeNull();
    core.dispose();
    expect(core.noiseBuffer()).toBeNull();
  });

  it('caches one mono ~2s white-noise buffer', async () => {
    installFakeAudio({ sampleRate: 48000 });
    const core = await unlockedCore();
    const ctx = lastFakeContext();
    if (!ctx) throw new Error('expected context');

    const a = core.noiseBuffer();
    const b = core.noiseBuffer();
    expect(a).not.toBeNull();
    expect(a).toBe(b);
    if (!a) throw new Error('expected noise buffer');
    expect(a.numberOfChannels).toBe(1);
    expect(a.sampleRate).toBe(48000);
    expect(a.length).toBe(96000);
    expect(a.duration).toBeCloseTo(2, 5);

    const data = a.getChannelData(0);
    let min = Infinity;
    let max = -Infinity;
    let nonZero = 0;
    for (let i = 0; i < data.length; i++) {
      const v = data[i];
      if (v < min) min = v;
      if (v > max) max = v;
      if (v !== 0) nonZero++;
    }
    expect(min).toBeGreaterThanOrEqual(-1);
    expect(max).toBeLessThanOrEqual(1);
    expect(min).toBeLessThan(-0.5);
    expect(max).toBeGreaterThan(0.5);
    expect(nonZero).toBeGreaterThan(data.length * 0.9);
  });

  it('respects the context sample rate', async () => {
    installFakeAudio({ sampleRate: 22050 });
    const core = await unlockedCore();
    const buffer = core.noiseBuffer();
    expect(buffer).not.toBeNull();
    expect(buffer?.sampleRate).toBe(22050);
    expect(buffer?.length).toBe(44100);
  });
});

/* ------------------------------------------------------------------ */
/* Ambience                                                            */
/* ------------------------------------------------------------------ */

describe('AudioCore.updateAmbience', () => {
  it('remembers state before unlock and initializes the graph with it', async () => {
    installFakeAudio();
    const core = new AudioCore();
    core.updateAmbience('combat', 0.1, true, 0.016);
    await core.unlock();

    const g = inspect(core);
    const intensity = (0.35 - 0.1) / 0.35;
    expect(g.layers.drone.gain.value).toBeCloseTo(0.28, 6);
    expect(g.layers.wind.gain.value).toBeCloseTo(0.16, 6);
    expect(g.layers.hum.gain.value).toBeCloseTo(0.07, 6);
    expect(g.layers.boss.gain.value).toBeCloseTo(0.16, 6);
    expect(g.layers.heartbeat.gain.value).toBeCloseTo(0.9 * intensity, 6);
    expect(g.layers.tinnitus.gain.value).toBeCloseTo(0.02 * intensity, 6);
    expect(g.layers.alarm.gain.value).toBeCloseTo(0.06 * intensity, 6);
    expect(g.droneFilter.frequency.value).toBeCloseTo(920, 6);
    expect(g.windFilter.frequency.value).toBeCloseTo(780, 6);

    // Initialized directly: no automation events needed yet.
    expect(layerEventCount(g.layers)).toBe(0);
    expect(g.droneFilter.frequency.events).toHaveLength(0);
    expect(g.windFilter.frequency.events).toHaveLength(0);

    // Repeating the same state does not schedule redundant ramps.
    core.updateAmbience('combat', 0.1, true, 0.016);
    expect(layerEventCount(g.layers)).toBe(0);
    expect(g.droneFilter.frequency.events).toHaveLength(0);
    expect(g.windFilter.frequency.events).toHaveLength(0);
  });

  it('defaults to a dark prep mix after unlock', async () => {
    installFakeAudio();
    const core = await unlockedCore();
    const g = inspect(core);
    core.updateAmbience('prep', 1, false, 0.016);
    expect(layerTargets(g.layers)).toEqual({
      drone: 0.16,
      wind: 0.11,
      hum: 0.025,
      boss: 0,
      heartbeat: 0,
      tinnitus: 0,
      alarm: 0,
      buzz: 0.016,
      static: 0.024,
      motor: 0.018,
      sweep: 0.8,
      swarm: 0,
    });
    expect(g.droneFilter.frequency.value).toBe(340);
    expect(g.windFilter.frequency.value).toBe(480);
  });

  it('shifts mix targets between prep, combat, and boss combat with smooth ramps', async () => {
    installFakeAudio();
    const core = await unlockedCore();
    const g = inspect(core);
    const nodesAfterBuild = g.ctx.nodes.length;

    // prep -> combat
    core.updateAmbience('combat', 1, false, 0.016);
    let targets = layerTargets(g.layers);
    expect(targets.drone).toBeCloseTo(0.21, 6);
    expect(targets.wind).toBeCloseTo(0.14, 6);
    expect(targets.hum).toBeCloseTo(0.06, 6);
    expect(targets.boss).toBe(0);
    expect(targets.heartbeat).toBe(0);
    expect(g.droneFilter.frequency.value).toBeCloseTo(650, 6);
    expect(g.windFilter.frequency.value).toBeCloseTo(640, 6);
    expectSmoothRamp(g.layers.drone.gain, 0.21);
    expectSmoothRamp(g.layers.wind.gain, 0.14);
    expectSmoothRamp(g.layers.hum.gain, 0.06);
    expectSmoothRamp(g.droneFilter.frequency, 650);
    expectSmoothRamp(g.windFilter.frequency, 640);
    expect(g.layers.boss.gain.events).toHaveLength(0); // unchanged at 0

    // Identical update schedules nothing new.
    const eventsBefore = layerEventCount(g.layers);
    const droneFilterEvents = g.droneFilter.frequency.events.length;
    const windFilterEvents = g.windFilter.frequency.events.length;
    core.updateAmbience('combat', 1, false, 0.016);
    core.updateAmbience('combat', 1, false, 0.016);
    expect(layerEventCount(g.layers)).toBe(eventsBefore);
    expect(g.droneFilter.frequency.events).toHaveLength(droneFilterEvents);
    expect(g.windFilter.frequency.events).toHaveLength(windFilterEvents);

    // combat -> combat + boss
    core.updateAmbience('combat', 1, true, 0.016);
    targets = layerTargets(g.layers);
    expect(targets.drone).toBeCloseTo(0.28, 6);
    expect(targets.wind).toBeCloseTo(0.16, 6);
    expect(targets.hum).toBeCloseTo(0.07, 6);
    expect(targets.boss).toBeCloseTo(0.16, 6);
    expect(g.droneFilter.frequency.value).toBeCloseTo(920, 6);
    expect(g.windFilter.frequency.value).toBeCloseTo(780, 6);
    expectSmoothRamp(g.layers.boss.gain, 0.16);
    expectSmoothRamp(g.droneFilter.frequency, 920);

    // bossActive is ignored outside combat (prep stays boss-free).
    core.updateAmbience('prep', 1, true, 0.016);
    targets = layerTargets(g.layers);
    expect(targets.drone).toBeCloseTo(0.16, 6);
    expect(targets.wind).toBeCloseTo(0.11, 6);
    expect(targets.hum).toBeCloseTo(0.025, 6);
    expect(targets.boss).toBe(0);
    expect(g.droneFilter.frequency.value).toBeCloseTo(340, 6);
    expect(g.windFilter.frequency.value).toBeCloseTo(480, 6);
    expectSmoothRamp(g.layers.boss.gain, 0);

    // Persistent nodes are reused, never recreated per update.
    expect(g.ctx.nodes.length).toBe(nodesAfterBuild);
  });

  it('activates low-core layers only below coreRatio 0.35, proportional to intensity', async () => {
    installFakeAudio();
    const core = await unlockedCore();
    const g = inspect(core);

    // Exactly at the threshold: inactive.
    core.updateAmbience('combat', 0.35, false, 0.016);
    let targets = layerTargets(g.layers);
    expect(targets.heartbeat).toBe(0);
    expect(targets.tinnitus).toBe(0);
    expect(targets.alarm).toBe(0);
    expect(targets.drone).toBeCloseTo(0.21, 6);

    // coreRatio 0.2 -> intensity 0.15 / 0.35
    core.updateAmbience('combat', 0.2, false, 0.016);
    const intensity1 = (0.35 - 0.2) / 0.35;
    targets = layerTargets(g.layers);
    expect(targets.heartbeat).toBeCloseTo(0.9 * intensity1, 6);
    expect(targets.tinnitus).toBeCloseTo(0.02 * intensity1, 6);
    expect(targets.alarm).toBeCloseTo(0.06 * intensity1, 6);
    expect(targets.heartbeat).toBeGreaterThan(0);
    expect(targets.heartbeat / targets.tinnitus).toBeCloseTo(0.9 / 0.02, 4);
    expect(targets.alarm / targets.tinnitus).toBeCloseTo(3, 4);
    expect(targets.drone).toBeCloseTo(0.21, 6);
    expectSmoothRamp(g.layers.heartbeat.gain, 0.9 * intensity1);
    expectSmoothRamp(g.layers.tinnitus.gain, 0.02 * intensity1);
    expectSmoothRamp(g.layers.alarm.gain, 0.06 * intensity1);

    // Lower core ratio -> higher intensity (proportional growth).
    core.updateAmbience('combat', 0.05, false, 0.016);
    const intensity2 = (0.35 - 0.05) / 0.35;
    targets = layerTargets(g.layers);
    expect(targets.heartbeat).toBeCloseTo(0.9 * intensity2, 6);
    expect(targets.heartbeat).toBeGreaterThan(0.9 * intensity1);
    expectSmoothRamp(g.layers.heartbeat.gain, 0.9 * intensity2);

    // Full intensity at coreRatio 0 (also active in prep).
    core.updateAmbience('prep', 0, false, 0.016);
    targets = layerTargets(g.layers);
    expect(targets.heartbeat).toBeCloseTo(0.9, 6);
    expect(targets.tinnitus).toBeCloseTo(0.02, 6);
    expect(targets.alarm).toBeCloseTo(0.06, 6);
    expect(targets.drone).toBeCloseTo(0.16, 6);

    // Back at/above threshold: low-core layers fade to 0.
    core.updateAmbience('prep', 0.5, false, 0.016);
    targets = layerTargets(g.layers);
    expect(targets.heartbeat).toBe(0);
    expect(targets.tinnitus).toBe(0);
    expect(targets.alarm).toBe(0);
    expectSmoothRamp(g.layers.heartbeat.gain, 0);
    expectSmoothRamp(g.layers.tinnitus.gain, 0);
    expectSmoothRamp(g.layers.alarm.gain, 0);
  });

  it('fades every layer to 0 on victory/defeat and recovers when play resumes', async () => {
    installFakeAudio();
    const core = await unlockedCore();
    const g = inspect(core);
    const nodesAfterBuild = g.ctx.nodes.length;

    core.updateAmbience('combat', 0.05, true, 0.016);
    let targets = layerTargets(g.layers);
    expect(targets.drone).toBeGreaterThan(0);
    expect(targets.boss).toBeGreaterThan(0);
    expect(targets.heartbeat).toBeGreaterThan(0);

    core.updateAmbience('victory', 0.05, true, 0.016);
    targets = layerTargets(g.layers);
    for (const name of LAYER_NAMES) {
      expect(targets[name]).toBe(0);
    }
    // Ramps to 0 are scheduled for the layers that were audible.
    for (const name of LAYER_NAMES) {
      expect(g.layers[name].gain.value).toBe(0);
    }
    expectSmoothRamp(g.layers.drone.gain, 0);
    expectSmoothRamp(g.layers.boss.gain, 0);
    expectSmoothRamp(g.layers.heartbeat.gain, 0);
    expectSmoothRamp(g.layers.tinnitus.gain, 0);
    expectSmoothRamp(g.layers.alarm.gain, 0);
    expectSmoothRamp(g.layers.buzz.gain, 0);
    expectSmoothRamp(g.layers.static.gain, 0);
    expectSmoothRamp(g.layers.motor.gain, 0);
    expectSmoothRamp(g.layers.sweep.gain, 0);

    // No heartbeat thumps or other nodes are created while silent.
    for (let i = 0; i < 10; i++) core.updateAmbience('victory', 0.05, true, 0.25);
    expect(g.ctx.nodes.length).toBe(nodesAfterBuild);
    expect(layerTargets(g.layers)).toEqual({
      drone: 0,
      wind: 0,
      hum: 0,
      boss: 0,
      heartbeat: 0,
      tinnitus: 0,
      alarm: 0,
      buzz: 0,
      static: 0,
      motor: 0,
      sweep: 0,
      swarm: 0,
    });

    // Recover from victory back to play: mixes return.
    core.updateAmbience('prep', 1, false, 0.016);
    targets = layerTargets(g.layers);
    expect(targets.drone).toBeCloseTo(0.16, 6);
    expect(targets.wind).toBeCloseTo(0.11, 6);
    expect(targets.hum).toBeCloseTo(0.025, 6);
    expect(targets.boss).toBe(0);
    expect(g.droneFilter.frequency.value).toBeCloseTo(340, 6);
    expect(g.windFilter.frequency.value).toBeCloseTo(480, 6);
    expect(g.ctx.nodes.length).toBe(nodesAfterBuild);

    // Low-core layers can wake up again after an end phase.
    core.updateAmbience('combat', 0.2, false, 0.016);
    targets = layerTargets(g.layers);
    expect(targets.heartbeat).toBeCloseTo(0.9 * ((0.35 - 0.2) / 0.35), 6);
    expect(targets.boss).toBe(0);

    // Defeat behaves like victory.
    core.updateAmbience('combat', 0.05, true, 0.016);
    core.updateAmbience('defeat', 0.05, true, 0.016);
    targets = layerTargets(g.layers);
    for (const name of LAYER_NAMES) expect(targets[name]).toBe(0);
    expectSmoothRamp(g.layers.drone.gain, 0);
    expectSmoothRamp(g.layers.boss.gain, 0);
    expectSmoothRamp(g.layers.alarm.gain, 0);
    for (let i = 0; i < 10; i++) core.updateAmbience('defeat', 0.05, true, 0.25);
    expect(g.ctx.nodes.length).toBe(nodesAfterBuild);
  });

  it('sanitizes unknown phases and non-finite arguments without throwing', async () => {
    installFakeAudio();
    const core = await unlockedCore();
    const g = inspect(core);

    // Unknown phase is treated like prep, even with bossActive set.
    core.updateAmbience('bogus' as unknown as GamePhase, 1, true, 0.016);
    let targets = layerTargets(g.layers);
    expect(targets.drone).toBeCloseTo(0.16, 6);
    expect(targets.wind).toBeCloseTo(0.11, 6);
    expect(targets.hum).toBeCloseTo(0.025, 6);
    expect(targets.boss).toBe(0);
    expect(g.droneFilter.frequency.value).toBeCloseTo(340, 6);
    expect(g.windFilter.frequency.value).toBeCloseTo(480, 6);

    expect(() => {
      core.updateAmbience('combat', Number.NaN, false, 0.016);
      core.updateAmbience('combat', Number.POSITIVE_INFINITY, false, 0.016);
      core.updateAmbience('combat', Number.NEGATIVE_INFINITY, false, 0.016);
      core.updateAmbience('prep', 1, false, Number.NaN);
      core.updateAmbience('prep', 1, false, -5);
      core.updateAmbience('prep', 1, false, 1e9);
      core.updateAmbience(undefined as unknown as GamePhase, undefined as unknown as number, false, undefined as unknown as number);
    }).not.toThrow();

    // NaN coreRatio defaults to 1 -> low-core layers stay off.
    core.updateAmbience('combat', 0.05, false, 0.016);
    expect(layerTargets(g.layers).heartbeat).toBeGreaterThan(0);
    core.updateAmbience('combat', Number.NaN, false, 0.016);
    targets = layerTargets(g.layers);
    expect(targets.heartbeat).toBe(0);
    expect(targets.tinnitus).toBe(0);
    expect(targets.alarm).toBe(0);

    // -Infinity clamps to 0 -> full low-core intensity; +Infinity clamps to 1 -> off.
    core.updateAmbience('combat', Number.NEGATIVE_INFINITY, false, 0);
    expect(layerTargets(g.layers).heartbeat).toBeCloseTo(0.9, 6);
    core.updateAmbience('combat', Number.POSITIVE_INFINITY, false, 0);
    expect(layerTargets(g.layers).heartbeat).toBe(0);

    // No context yet / no AudioContext at all: silent no-op.
    uninstallFakeAudio();
    installNoAudio();
    const offline = new AudioCore();
    expect(() => {
      offline.updateAmbience('combat', 0.05, true, 0.25);
      offline.updateAmbience('victory', Number.NaN, false, Number.NaN);
    }).not.toThrow();
  });

  it('schedules lub-dub heartbeat thumps at the fast rate when the core is nearly gone', async () => {
    installFakeAudio();
    const core = await unlockedCore();
    const g = inspect(core);
    // Heartbeat thumps are the envelopes routed directly into the heartbeat layer.
    const heartbeatEnvelopes = (): FakeGainNode[] =>
      g.ctx.nodes.filter(
        (n): n is FakeGainNode => n instanceof FakeGainNode && n.outputs.includes(g.layers.heartbeat),
      );

    // Healthy core: no heartbeat even after many updates (feed soundscape timers may fire,
    // but nothing routes into the heartbeat layer at intensity 0).
    for (let i = 0; i < 12; i++) core.updateAmbience('combat', 1, false, 0.25);
    expect(heartbeatEnvelopes()).toHaveLength(0);

    // coreRatio 0 -> intensity 1 -> interval 0.55s; dt is clamped to 0.25s.
    core.updateAmbience('combat', 0, false, 0.25);
    core.updateAmbience('combat', 0, false, 0.25);
    expect(heartbeatEnvelopes()).toHaveLength(0); // 0.50s elapsed, no beat yet
    core.updateAmbience('combat', 0, false, 0.25); // 0.75s -> beat fires
    const envelopes = heartbeatEnvelopes();
    expect(envelopes).toHaveLength(2);
    expect(core.activeVoiceCount()).toBe(0);

    const thumps = envelopes.map((env) => env.inputs[0]);
    for (const thump of thumps) expect(thump).toBeInstanceOf(FakeOscillatorNode);
    const sorted = (thumps as FakeOscillatorNode[]).slice().sort((a, b) => (a.startTime ?? 0) - (b.startTime ?? 0));
    const [lub, dub] = sorted;
    expect(dub.startTime).toBeCloseTo(0.16, 6);
    expect(dub.startTime).toBeGreaterThan(lub.startTime ?? 0);

    for (const thump of [lub, dub]) {
      expect(thump.type).toBe('sine');
      expect(thump.started).toBe(true);
      expect(thump.stopped).toBe(true);
      expect(thump.ended).toBe(false);
      const types = thump.frequency.events.map((e) => e.type);
      expect(types).toEqual(['setValueAtTime', 'exponentialRampToValueAtTime']);
      expect(thump.frequency.events[0].value).toBeGreaterThan(40);
      expect(thump.frequency.events[1].value).toBeLessThan(40);
      expect(thump.frequency.events[1].value).toBeGreaterThan(0);
      expect(thump.frequency.events[1].time).toBeGreaterThan(thump.frequency.events[0].time);
    }
    expect(lub.outputs).toHaveLength(1);
    expect(dub.outputs).toHaveLength(1);

    // Two auto-disconnecting envelopes connected to the heartbeat layer.
    const fedSources: FakeAudioNode[] = [];
    for (const env of envelopes) {
      expect(env.outputs).toEqual([g.layers.heartbeat]);
      const types = env.gain.events.map((e) => e.type);
      expect(types).toEqual(['setValueAtTime', 'exponentialRampToValueAtTime', 'exponentialRampToValueAtTime']);
      for (const e of env.gain.events) expect(e.value).toBeGreaterThan(0); // never exponential-ramp to 0
      expect(env.inputs).toHaveLength(1);
      fedSources.push(env.inputs[0]);
    }
    expect(fedSources).toContain(lub);
    expect(fedSources).toContain(dub);
    const peaks = envelopes.map((env) => env.gain.events[1].value).sort((a, b) => b - a);
    expect(peaks[0]).toBeGreaterThan(peaks[1]); // lub is louder than dub

    // Thumps do not consume SFX voice slots.
    for (let i = 0; i < MAX_VOICES; i++) expect(core.acquireVoice(1)).not.toBeNull();
    expect(core.acquireVoice(1)).toBeNull();

    // Ending the sources disconnects their envelopes automatically.
    const endedCount = g.ctx.flushEnded();
    expect(endedCount).toBeGreaterThanOrEqual(2);
    expect(lub.disconnected).toBe(true);
    expect(dub.disconnected).toBe(true);
    for (const env of envelopes) expect(env.disconnected).toBe(true);
  });

  it('heartbeat interval slows down near the threshold and stops during victory', async () => {
    installFakeAudio();
    const core = await unlockedCore();
    const g = inspect(core);
    const heartbeatEnvelopes = (): FakeGainNode[] =>
      g.ctx.nodes.filter(
        (n): n is FakeGainNode => n instanceof FakeGainNode && n.outputs.includes(g.layers.heartbeat),
      );

    // coreRatio 0.34 -> intensity ~0.0286 -> interval ~1.084s.
    for (let i = 0; i < 4; i++) core.updateAmbience('combat', 0.34, false, 0.25); // 1.0s
    expect(heartbeatEnvelopes()).toHaveLength(0);
    core.updateAmbience('combat', 0.34, false, 0.25); // 1.25s -> beat
    expect(heartbeatEnvelopes()).toHaveLength(2);

    // Entering victory stops scheduling even with a critical core (no new nodes at all).
    core.updateAmbience('victory', 0.02, false, 0.25);
    const afterVictory = g.ctx.nodes.length;
    for (let i = 0; i < 12; i++) core.updateAmbience('victory', 0.02, false, 0.25);
    expect(g.ctx.nodes.length).toBe(afterVictory);
    expect(heartbeatEnvelopes()).toHaveLength(2);

    // Returning to combat with a critical core resumes scheduling.
    core.updateAmbience('combat', 0.02, false, 0.25);
    core.updateAmbience('combat', 0.02, false, 0.25);
    expect(heartbeatEnvelopes()).toHaveLength(2); // 0.5s elapsed, new 0.58s interval not reached
    core.updateAmbience('combat', 0.02, false, 0.25);
    expect(heartbeatEnvelopes()).toHaveLength(4);
    expect(g.ctx.nodes.length).toBeGreaterThan(afterVictory);
  });

  it('alternates the low-core alarm between two soft tones and stays quiet otherwise', async () => {
    installFakeAudio();
    const core = await unlockedCore();
    const g = inspect(core);
    const alarmOsc = g.ctx.nodes.find(
      (n): n is FakeOscillatorNode => n instanceof FakeOscillatorNode && n.frequency.value === 392,
    );
    if (!alarmOsc) throw new Error('alarm oscillator not found');
    expect(alarmOsc.started).toBe(true);
    expect(alarmOsc.type).toBe('triangle');
    expect(alarmOsc.inputs).toHaveLength(0);
    expect(alarmOsc.outputs.length).toBeGreaterThan(0);

    // Healthy core: no alarm pitch changes.
    for (let i = 0; i < 8; i++) core.updateAmbience('combat', 1, false, 0.25);
    expect(alarmOsc.frequency.events).toHaveLength(0);

    // Low core: toggles every 0.85s of low-core time...
    core.updateAmbience('combat', 0.05, false, 0.25); // 0.25
    core.updateAmbience('combat', 0.05, false, 0.25); // 0.50
    core.updateAmbience('combat', 0.05, false, 0.25); // 0.75
    expect(alarmOsc.frequency.events).toHaveLength(0);
    core.updateAmbience('combat', 0.05, false, 0.25); // 1.00 -> toggle
    expect(alarmOsc.frequency.events.length).toBeGreaterThan(0);
    expect(alarmOsc.frequency.events.map((e) => e.type)).toContain('cancelScheduledValues');
    expect(drivenTarget(alarmOsc.frequency)).toBeCloseTo(466.16, 4);

    // ...and toggles back after another 0.85s.
    core.updateAmbience('combat', 0.05, false, 0.25);
    core.updateAmbience('combat', 0.05, false, 0.25);
    core.updateAmbience('combat', 0.05, false, 0.25);
    core.updateAmbience('combat', 0.05, false, 0.25);
    expect(drivenTarget(alarmOsc.frequency)).toBeCloseTo(392, 4);

    // Victory silences and stops toggling.
    core.updateAmbience('victory', 0.05, false, 0.016);
    const eventsAtVictory = alarmOsc.frequency.events.length;
    for (let i = 0; i < 12; i++) core.updateAmbience('victory', 0.05, false, 0.25);
    expect(alarmOsc.frequency.events).toHaveLength(eventsAtVictory);
    expect(currentTarget(g.layers.alarm.gain)).toBe(0);
  });
});

/* ------------------------------------------------------------------ */
/* Dispose                                                             */
/* ------------------------------------------------------------------ */

describe('AudioCore.dispose', () => {
  it('closes the context once, stops/disconnects everything, and makes later calls harmless', async () => {
    installFakeAudio();
    const core = await unlockedCore();
    const g = inspect(core);

    // Create voices and pending heartbeat thumps.
    for (let i = 0; i < 3; i++) core.acquireVoice(1);
    core.updateAmbience('combat', 0.05, true, 0.25);
    core.updateAmbience('combat', 0.05, true, 0.25);
    core.updateAmbience('combat', 0.05, true, 0.25);
    expect(core.activeVoiceCount()).toBe(3);
    expect(g.ctx.sources().length).toBeGreaterThan(8);
    expect(g.ctx.sources().some((s) => s.stopped)).toBe(true);

    expect(() => core.dispose()).not.toThrow();
    expect(g.ctx.state).toBe('closed');
    expect(g.ctx.closeCalls).toBe(1);
    expect(g.ctx.resumeCalls).toBe(1);

    // Everything we own is stopped and disconnected (destination is not ours).
    for (const source of g.ctx.sources()) expect(source.stopped).toBe(true);
    for (const node of g.ctx.nodes) expect(node.disconnected).toBe(true);

    // State after dispose.
    expect(core.isUnlocked()).toBe(false);
    expect(core.isRunning()).toBe(false);
    expect(core.context()).toBeNull();
    expect(core.sfxBus()).toBeNull();
    expect(core.now()).toBe(0);
    expect(core.noiseBuffer()).toBeNull();
    expect(core.activeVoiceCount()).toBe(0);
    expect(core.acquireVoice(1)).toBeNull();

    // All later calls are harmless no-ops; no second close, no new context.
    expect(() => {
      core.releaseVoice(null);
      core.releaseVoice(1);
      core.setVolume(0.3, false);
      core.updateAmbience('combat', 0.05, true, 0.25);
      core.boostSwarm(0.2);
    }).not.toThrow();
    expect(core.swarmLevel()).toBe(0);
    await expect(core.unlock()).resolves.toBeUndefined();
    expect(() => core.dispose()).not.toThrow();
    expect(() => g.ctx.flushEnded()).not.toThrow();

    expect(FakeAudioContext.instances).toHaveLength(1);
    expect(g.ctx.closeCalls).toBe(1);
    expect(core.isUnlocked()).toBe(false);
    expect(core.isRunning()).toBe(false);
    expect(core.context()).toBeNull();
    expect(core.sfxBus()).toBeNull();
    expect(core.noiseBuffer()).toBeNull();
    expect(core.acquireVoice(1)).toBeNull();
    expect(core.now()).toBe(0);
  });

  it('is safe before unlock and after failed unlocks', async () => {
    installNoAudio();
    const offline = new AudioCore();
    expect(() => offline.dispose()).not.toThrow();
    expect(() => offline.dispose()).not.toThrow();
    await expect(offline.unlock()).resolves.toBeUndefined();
    expect(offline.isUnlocked()).toBe(false);

    uninstallFakeAudio();
    installBrokenAudio();
    const broken = new AudioCore();
    await broken.unlock();
    expect(() => {
      broken.dispose();
      broken.dispose();
      broken.setVolume(0.5, true);
      broken.updateAmbience('victory', 0, false, 1);
    }).not.toThrow();
    expect(broken.isRunning()).toBe(false);
    expect(broken.context()).toBeNull();

    uninstallFakeAudio();
    installFakeAudio({ resume: 'stay-suspended' });
    const suspended = new AudioCore();
    await suspended.unlock();
    const ctx = lastFakeContext();
    if (!ctx) throw new Error('expected context');
    suspended.dispose();
    expect(ctx.closeCalls).toBe(1);
    expect(ctx.state).toBe('closed');
    suspended.dispose();
    expect(ctx.closeCalls).toBe(1);
  });
});
