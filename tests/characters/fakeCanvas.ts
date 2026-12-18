/**
 * Lightweight fake CanvasRenderingContext2D for character drawing tests.
 * Tracks save/restore balance, call counts and property mutation restoration
 * without needing a DOM canvas.
 */

export interface FakeCanvasStats {
  save: number;
  restore: number;
  calls: number;
  strokes: number;
  fills: number;
  paths: number;
  drawDepth: number;
  /** Number of non-finite numeric arguments passed to canvas methods. */
  nonFinite: number;
}

type AnyFn = (...args: any[]) => any;

class FakeGradient {
  addColorStop(_offset: number, _color: string): void {}
}

export class FakeCanvasContext {
  private stack: Array<Record<string, unknown>> = [];
  private props: Record<string, unknown> = {
    fillStyle: '#000000',
    strokeStyle: '#000000',
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    miterLimit: 10,
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    filter: 'none',
    shadowBlur: 0,
    shadowColor: 'rgba(0,0,0,0)',
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    font: '10px sans-serif',
    textAlign: 'start',
    textBaseline: 'alphabetic',
    lineDashOffset: 0,
  };
  private lineDash: number[] = [];
  stats: FakeCanvasStats = {
    save: 0,
    restore: 0,
    calls: 0,
    strokes: 0,
    fills: 0,
    paths: 0,
    drawDepth: 0,
    nonFinite: 0,
  };
  /** Method names invoked, capped to keep memory bounded in stress tests. */
  methods: string[] = [];
  firstNonFinite: string | null = null;
  private methodCap = 4000;

  get saveDepth(): number {
    return this.stack.length;
  }

  get balanced(): boolean {
    return this.stack.length === 0;
  }

  get fillStyle(): unknown {
    return this.props.fillStyle;
  }
  set fillStyle(v: unknown) {
    this.props.fillStyle = v;
  }
  get strokeStyle(): unknown {
    return this.props.strokeStyle;
  }
  set strokeStyle(v: unknown) {
    this.props.strokeStyle = v;
  }
  get lineWidth(): number {
    return this.props.lineWidth as number;
  }
  set lineWidth(v: number) {
    this.props.lineWidth = v;
  }
  get lineCap(): string {
    return this.props.lineCap as string;
  }
  set lineCap(v: string) {
    this.props.lineCap = v;
  }
  get lineJoin(): string {
    return this.props.lineJoin as string;
  }
  set lineJoin(v: string) {
    this.props.lineJoin = v;
  }
  get miterLimit(): number {
    return this.props.miterLimit as number;
  }
  set miterLimit(v: number) {
    this.props.miterLimit = v;
  }
  get globalAlpha(): number {
    return this.props.globalAlpha as number;
  }
  set globalAlpha(v: number) {
    this.props.globalAlpha = v;
  }
  get globalCompositeOperation(): string {
    return this.props.globalCompositeOperation as string;
  }
  set globalCompositeOperation(v: string) {
    this.props.globalCompositeOperation = v;
  }
  get filter(): string {
    return this.props.filter as string;
  }
  set filter(v: string) {
    this.props.filter = v;
  }
  get shadowBlur(): number {
    return this.props.shadowBlur as number;
  }
  set shadowBlur(v: number) {
    this.props.shadowBlur = v;
  }
  get shadowColor(): string {
    return this.props.shadowColor as string;
  }
  set shadowColor(v: string) {
    this.props.shadowColor = v;
  }
  get font(): string {
    return this.props.font as string;
  }
  set font(v: string) {
    this.props.font = v;
  }
  get textAlign(): string {
    return this.props.textAlign as string;
  }
  set textAlign(v: string) {
    this.props.textAlign = v;
  }
  get textBaseline(): string {
    return this.props.textBaseline as string;
  }
  set textBaseline(v: string) {
    this.props.textBaseline = v;
  }

  private record(name: string, args?: readonly unknown[]): void {
    this.stats.calls++;
    if (args) {
      for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (typeof a === 'number' && !Number.isFinite(a)) {
          this.stats.nonFinite++;
          if (!this.firstNonFinite) this.firstNonFinite = `${name}(${args.join(',')})`;
          break;
        }
      }
    }
    if (this.methods.length < this.methodCap) this.methods.push(name);
  }

  save(): void {
    this.stats.save++;
    this.stack.push({ ...this.props, __dash: [...this.lineDash] });
    this.record('save');
  }
  restore(): void {
    this.stats.restore++;
    const top = this.stack.pop();
    if (top) {
      const { __dash, ...rest } = top;
      this.props = rest;
      this.lineDash = __dash as number[];
    }
    this.record('restore');
  }
  translate(x: number, y: number): void {
    this.record('translate', [x, y]);
  }
  scale(x: number, y: number): void {
    this.record('scale', [x, y]);
  }
  rotate(a: number): void {
    this.record('rotate', [a]);
  }
  transform(a: number, b: number, c: number, d: number, e: number, f: number): void {
    this.record('transform', [a, b, c, d, e, f]);
  }
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void {
    this.record('setTransform', [a, b, c, d, e, f]);
  }
  resetTransform(): void {
    this.record('resetTransform');
  }
  beginPath(): void {
    this.stats.paths++;
    this.record('beginPath');
  }
  closePath(): void {
    this.record('closePath');
  }
  moveTo(x: number, y: number): void {
    this.record('moveTo', [x, y]);
  }
  lineTo(x: number, y: number): void {
    this.record('lineTo', [x, y]);
  }
  quadraticCurveTo(cpx: number, cpy: number, x: number, y: number): void {
    this.record('quadraticCurveTo', [cpx, cpy, x, y]);
  }
  bezierCurveTo(
    cp1x: number,
    cp1y: number,
    cp2x: number,
    cp2y: number,
    x: number,
    y: number,
  ): void {
    this.record('bezierCurveTo', [cp1x, cp1y, cp2x, cp2y, x, y]);
  }
  arc(x: number, y: number, r: number, start: number, end: number, ccw?: boolean): void {
    this.record('arc', [x, y, r, start, end]);
  }
  ellipse(
    x: number,
    y: number,
    rx: number,
    ry: number,
    rot: number,
    start: number,
    end: number,
    ccw?: boolean,
  ): void {
    this.record('ellipse', [x, y, rx, ry, rot, start, end]);
  }
  rect(x: number, y: number, w: number, h: number): void {
    this.record('rect', [x, y, w, h]);
  }
  roundRect(x: number, y: number, w: number, h: number, radii?: number | number[]): void {
    this.record('roundRect', [x, y, w, h]);
  }
  fill(): void {
    this.stats.fills++;
    this.record('fill');
  }
  stroke(): void {
    this.stats.strokes++;
    this.record('stroke');
  }
  fillRect(x: number, y: number, w: number, h: number): void {
    this.stats.fills++;
    this.record('fillRect', [x, y, w, h]);
  }
  strokeRect(x: number, y: number, w: number, h: number): void {
    this.stats.strokes++;
    this.record('strokeRect', [x, y, w, h]);
  }
  clip(): void {
    this.record('clip');
  }
  setLineDash(segments: number[]): void {
    this.lineDash = [...segments];
    this.record('setLineDash');
  }
  getLineDash(): number[] {
    return [...this.lineDash];
  }
  fillText(t: string, x: number, y: number): void {
    this.record('fillText', [x, y]);
  }
  strokeText(t: string, x: number, y: number): void {
    this.record('strokeText', [x, y]);
  }
  measureText(text: string): { width: number } {
    return { width: text.length * 6 };
  }
  createLinearGradient(x0: number, y0: number, x1: number, y1: number): FakeGradient {
    this.record('createLinearGradient', [x0, y0, x1, y1]);
    return new FakeGradient();
  }
  createRadialGradient(
    x0: number,
    y0: number,
    r0: number,
    x1: number,
    y1: number,
    r1: number,
  ): FakeGradient {
    this.record('createRadialGradient', [x0, y0, r0, x1, y1, r1]);
    return new FakeGradient();
  }
  createPattern(): null {
    return null;
  }
  drawImage(..._args: any[]): void {
    this.record('drawImage');
  }
  [key: string]: AnyFn | unknown;
}

export interface FakeCanvasPair {
  ctx: CanvasRenderingContext2D;
  raw: FakeCanvasContext;
  glowCtx: CanvasRenderingContext2D;
  rawGlow: FakeCanvasContext;
}

export function createFakeCanvasPair(): FakeCanvasPair {
  const raw = new FakeCanvasContext();
  const rawGlow = new FakeCanvasContext();
  return {
    ctx: raw as unknown as CanvasRenderingContext2D,
    raw,
    glowCtx: rawGlow as unknown as CanvasRenderingContext2D,
    rawGlow,
  };
}

/** Deterministic 2.5D-ish projection for tests. */
export function testProject(x: number, y: number, z = 0): { x: number; y: number } {
  return { x: 120 + x * 64 + y * 12, y: 110 + y * 42 - z };
}
