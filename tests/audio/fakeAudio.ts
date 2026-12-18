/**
 * Shared fake WebAudio harness for audio tests (manager-owned; do not edit in
 * teammate tasks). Install with `installFakeAudio()` before creating an
 * AudioEngine / AudioCore, and always call `uninstallFakeAudio()` in cleanup.
 */

export type FakeParamEventType =
  | 'setValueAtTime'
  | 'linearRampToValueAtTime'
  | 'exponentialRampToValueAtTime'
  | 'setTargetAtTime'
  | 'cancelScheduledValues'
  | 'cancelAndHoldAtTime';

export interface FakeParamEvent {
  type: FakeParamEventType;
  value: number;
  time: number;
  timeConstant?: number;
}

export class FakeAudioParam {
  value: number;
  events: FakeParamEvent[] = [];

  constructor(value = 0) {
    this.value = value;
  }

  setValueAtTime(value: number, startTime: number): this {
    this.value = value;
    this.events.push({ type: 'setValueAtTime', value, time: startTime });
    return this;
  }

  linearRampToValueAtTime(value: number, endTime: number): this {
    this.value = value;
    this.events.push({ type: 'linearRampToValueAtTime', value, time: endTime });
    return this;
  }

  exponentialRampToValueAtTime(value: number, endTime: number): this {
    this.value = value;
    this.events.push({ type: 'exponentialRampToValueAtTime', value, time: endTime });
    return this;
  }

  setTargetAtTime(target: number, startTime: number, timeConstant: number): this {
    this.value = target;
    this.events.push({ type: 'setTargetAtTime', value: target, time: startTime, timeConstant });
    return this;
  }

  cancelScheduledValues(cancelTime: number): this {
    this.events.push({ type: 'cancelScheduledValues', value: Number.NaN, time: cancelTime });
    return this;
  }

  cancelAndHoldAtTime(cancelTime: number): this {
    this.events.push({ type: 'cancelAndHoldAtTime', value: Number.NaN, time: cancelTime });
    return this;
  }

  /** Last value the param was driven to (set/ramp/target), or its initial value. */
  get lastValue(): number {
    for (let i = this.events.length - 1; i >= 0; i--) {
      const e = this.events[i];
      if (e.type === 'cancelScheduledValues' || e.type === 'cancelAndHoldAtTime') continue;
      return e.value;
    }
    return this.value;
  }

  /** Target of the most recent setTargetAtTime / ramp, or null. */
  get lastTarget(): number | null {
    for (let i = this.events.length - 1; i >= 0; i--) {
      const e = this.events[i];
      if (e.type === 'cancelScheduledValues' || e.type === 'cancelAndHoldAtTime') continue;
      return e.value;
    }
    return null;
  }

  resetEvents(): void {
    this.events.length = 0;
  }
}

export class FakeAudioNode {
  readonly id: number;
  readonly kind: string;
  readonly ctx: FakeAudioContext;
  outputs: FakeAudioNode[] = [];
  inputs: FakeAudioNode[] = [];
  disconnected = false;

  constructor(ctx: FakeAudioContext, kind: string) {
    this.ctx = ctx;
    this.kind = kind;
    this.id = ctx.nextNodeId++;
  }

  connect<T extends FakeAudioNode>(destination: T): T {
    if (!destination || typeof destination !== 'object') {
      throw new TypeError('connect: invalid destination');
    }
    if (!this.outputs.includes(destination)) this.outputs.push(destination);
    if (!destination.inputs.includes(this)) destination.inputs.push(this);
    return destination;
  }

  disconnect(): void {
    for (const out of this.outputs) {
      const i = out.inputs.indexOf(this);
      if (i >= 0) out.inputs.splice(i, 1);
    }
    this.outputs.length = 0;
    this.disconnected = true;
  }
}

export class FakeScheduledSource extends FakeAudioNode {
  started = false;
  startTime: number | null = null;
  stopped = false;
  stopTime: number | null = null;
  ended = false;
  onended: ((ev?: unknown) => void) | null = null;

  constructor(ctx: FakeAudioContext, kind: string) {
    super(ctx, kind);
  }

  start(when = 0): void {
    if (this.started) throw new Error('InvalidStateError: source already started');
    this.started = true;
    this.startTime = when;
  }

  stop(when = 0): void {
    this.stopped = true;
    this.stopTime = when;
  }

  fireEnded(): void {
    if (this.ended) return;
    this.ended = true;
    const handler = this.onended;
    this.onended = null;
    if (typeof handler === 'function') handler.call(this, { type: 'ended' });
  }
}

export class FakeOscillatorNode extends FakeScheduledSource {
  frequency = new FakeAudioParam(440);
  detune = new FakeAudioParam(0);
  type: OscillatorType = 'sine';

  constructor(ctx: FakeAudioContext) {
    super(ctx, 'oscillator');
  }

  setPeriodicWave(): void {
    /* no-op */
  }
}

export class FakeGainNode extends FakeAudioNode {
  gain = new FakeAudioParam(1);

  constructor(ctx: FakeAudioContext) {
    super(ctx, 'gain');
  }
}

export class FakeBiquadFilterNode extends FakeAudioNode {
  frequency = new FakeAudioParam(350);
  detune = new FakeAudioParam(0);
  Q = new FakeAudioParam(1);
  gain = new FakeAudioParam(0);
  type: BiquadFilterType = 'lowpass';

  constructor(ctx: FakeAudioContext) {
    super(ctx, 'filter');
  }
}

export class FakeAudioBufferSourceNode extends FakeScheduledSource {
  buffer: FakeAudioBuffer | null = null;
  playbackRate = new FakeAudioParam(1);
  detune = new FakeAudioParam(0);
  loop = false;
  loopStart = 0;
  loopEnd = 0;

  constructor(ctx: FakeAudioContext) {
    super(ctx, 'bufferSource');
  }
}

export class FakeConstantSourceNode extends FakeScheduledSource {
  offset = new FakeAudioParam(1);

  constructor(ctx: FakeAudioContext) {
    super(ctx, 'constantSource');
  }
}

export class FakeStereoPannerNode extends FakeAudioNode {
  pan = new FakeAudioParam(0);

  constructor(ctx: FakeAudioContext) {
    super(ctx, 'panner');
  }
}

export class FakeDynamicsCompressorNode extends FakeAudioNode {
  threshold = new FakeAudioParam(-24);
  knee = new FakeAudioParam(30);
  ratio = new FakeAudioParam(12);
  attack = new FakeAudioParam(0.003);
  release = new FakeAudioParam(0.25);
  reduction = 0;

  constructor(ctx: FakeAudioContext) {
    super(ctx, 'compressor');
  }
}

export class FakeAudioBuffer {
  readonly numberOfChannels: number;
  readonly length: number;
  readonly sampleRate: number;
  private readonly channels: Float32Array[];

  constructor(numberOfChannels: number, length: number, sampleRate: number) {
    this.numberOfChannels = Math.max(1, Math.floor(numberOfChannels));
    this.length = Math.max(1, Math.floor(length));
    this.sampleRate = sampleRate;
    this.channels = [];
    for (let c = 0; c < this.numberOfChannels; c++) {
      this.channels.push(new Float32Array(this.length));
    }
  }

  get duration(): number {
    return this.length / this.sampleRate;
  }

  getChannelData(channel: number): Float32Array {
    const ch = this.channels[channel];
    if (!ch) throw new Error(`Invalid channel ${channel}`);
    return ch;
  }

  copyToChannel(source: Float32Array, channel: number, offset = 0): void {
    this.getChannelData(channel).set(source.subarray(0, Math.max(0, this.length - offset)), offset);
  }

  copyFromChannel(destination: Float32Array, channel: number, offset = 0): void {
    const data = this.getChannelData(channel);
    destination.set(data.subarray(offset, offset + destination.length));
  }
}

export type FakeResumeMode = 'resolve' | 'reject' | 'stay-suspended';

export interface FakeAudioOptions {
  initialState?: AudioContextState;
  resume?: FakeResumeMode;
  sampleRate?: number;
}

export class FakeAudioContext {
  static instances: FakeAudioContext[] = [];
  static nextOptions: FakeAudioOptions = {};

  readonly sampleRate: number;
  currentTime = 0;
  state: AudioContextState;
  readonly destination: FakeAudioNode;
  readonly nodes: FakeAudioNode[] = [];
  resumeMode: FakeResumeMode;
  resumeCalls = 0;
  suspendCalls = 0;
  closeCalls = 0;
  nextNodeId = 1;

  constructor(options?: FakeAudioOptions) {
    const opts = options ?? FakeAudioContext.nextOptions;
    this.sampleRate = opts.sampleRate ?? 48000;
    this.state = opts.initialState ?? 'suspended';
    this.resumeMode = opts.resume ?? 'resolve';
    this.destination = new FakeAudioNode(this, 'destination');
    FakeAudioContext.instances.push(this);
  }

  private register<T extends FakeAudioNode>(node: T): T {
    this.nodes.push(node);
    return node;
  }

  createGain(): FakeGainNode {
    return this.register(new FakeGainNode(this));
  }

  createOscillator(): FakeOscillatorNode {
    return this.register(new FakeOscillatorNode(this));
  }

  createBiquadFilter(): FakeBiquadFilterNode {
    return this.register(new FakeBiquadFilterNode(this));
  }

  createBufferSource(): FakeAudioBufferSourceNode {
    return this.register(new FakeAudioBufferSourceNode(this));
  }

  createConstantSource(): FakeConstantSourceNode {
    return this.register(new FakeConstantSourceNode(this));
  }

  createStereoPanner(): FakeStereoPannerNode {
    return this.register(new FakeStereoPannerNode(this));
  }

  createDynamicsCompressor(): FakeDynamicsCompressorNode {
    return this.register(new FakeDynamicsCompressorNode(this));
  }

  createBuffer(numberOfChannels: number, length: number, sampleRate: number): FakeAudioBuffer {
    return new FakeAudioBuffer(numberOfChannels, length, sampleRate);
  }

  resume(): Promise<void> {
    this.resumeCalls++;
    if (this.resumeMode === 'reject') return Promise.reject(new Error('resume blocked'));
    if (this.resumeMode === 'stay-suspended') return Promise.resolve();
    if (this.state !== 'closed') this.state = 'running';
    return Promise.resolve();
  }

  suspend(): Promise<void> {
    this.suspendCalls++;
    if (this.state !== 'closed') this.state = 'suspended';
    return Promise.resolve();
  }

  close(): Promise<void> {
    this.closeCalls++;
    this.state = 'closed';
    return Promise.resolve();
  }

  /** Advance the fake audio clock. */
  advance(seconds: number): void {
    this.currentTime += seconds;
  }

  /** Fire `onended` for every started+stopped source that has not ended yet. */
  flushEnded(): number {
    let count = 0;
    for (const node of this.nodes) {
      if (node instanceof FakeScheduledSource && node.started && node.stopped && !node.ended) {
        node.fireEnded();
        count++;
      }
    }
    return count;
  }

  sources(): FakeScheduledSource[] {
    return this.nodes.filter((n): n is FakeScheduledSource => n instanceof FakeScheduledSource);
  }

  startedSources(): FakeScheduledSource[] {
    return this.sources().filter((n) => n.started);
  }
}

type AudioGlobals = {
  AudioContext?: unknown;
  webkitAudioContext?: unknown;
};

let savedAudioContext: unknown;
let savedWebkitAudioContext: unknown;
let savedHadAudioContext = false;
let savedHadWebkitAudioContext = false;

export function installFakeAudio(options: FakeAudioOptions = {}): void {
  const g = globalThis as unknown as AudioGlobals;
  if (!savedHadAudioContext) {
    savedAudioContext = g.AudioContext;
    savedHadAudioContext = true;
  }
  if (!savedHadWebkitAudioContext) {
    savedWebkitAudioContext = g.webkitAudioContext;
    savedHadWebkitAudioContext = true;
  }
  FakeAudioContext.instances = [];
  FakeAudioContext.nextOptions = { ...options };
  g.AudioContext = FakeAudioContext;
  g.webkitAudioContext = FakeAudioContext;
}

/** Install an AudioContext constructor that always throws. */
export function installBrokenAudio(): void {
  const g = globalThis as unknown as AudioGlobals;
  if (!savedHadAudioContext) {
    savedAudioContext = g.AudioContext;
    savedHadAudioContext = true;
  }
  if (!savedHadWebkitAudioContext) {
    savedWebkitAudioContext = g.webkitAudioContext;
    savedHadWebkitAudioContext = true;
  }
  const Broken = function BrokenAudioContext(): never {
    throw new Error('AudioContext unavailable');
  };
  g.AudioContext = Broken;
  g.webkitAudioContext = Broken;
}

/** Remove AudioContext globals entirely (unsupported environment simulation). */
export function installNoAudio(): void {
  const g = globalThis as unknown as AudioGlobals;
  if (!savedHadAudioContext) {
    savedAudioContext = g.AudioContext;
    savedHadAudioContext = true;
  }
  if (!savedHadWebkitAudioContext) {
    savedWebkitAudioContext = g.webkitAudioContext;
    savedHadWebkitAudioContext = true;
  }
  delete g.AudioContext;
  delete g.webkitAudioContext;
}

export function uninstallFakeAudio(): void {
  const g = globalThis as unknown as AudioGlobals;
  if (savedHadAudioContext) {
    if (savedAudioContext === undefined) delete g.AudioContext;
    else g.AudioContext = savedAudioContext;
    savedHadAudioContext = false;
  }
  if (savedHadWebkitAudioContext) {
    if (savedWebkitAudioContext === undefined) delete g.webkitAudioContext;
    else g.webkitAudioContext = savedWebkitAudioContext;
    savedHadWebkitAudioContext = false;
  }
  FakeAudioContext.instances = [];
  FakeAudioContext.nextOptions = {};
}

export function lastFakeContext(): FakeAudioContext | undefined {
  return FakeAudioContext.instances[FakeAudioContext.instances.length - 1];
}

/** Walk upstream from `node` (BFS) looking for the first node matching `pred`. */
export function findInput(
  node: FakeAudioNode,
  pred: (n: FakeAudioNode) => boolean,
): FakeAudioNode | null {
  const queue: FakeAudioNode[] = [...node.inputs];
  const seen = new Set<FakeAudioNode>();
  while (queue.length > 0) {
    const cur = queue.shift() as FakeAudioNode;
    if (seen.has(cur)) continue;
    seen.add(cur);
    if (pred(cur)) return cur;
    for (const inp of cur.inputs) queue.push(inp);
  }
  return null;
}
