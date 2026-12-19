/**
 * 잔열: AFTERHEAT — thermal pod-feed palette & shared color/random helpers.
 * Owned by: World/Thermal render team (manager foundation).
 *
 * Visual law (CONCEPT-REDESIGN §1·§3 — replaces the old cold blue-gray law):
 *  - The whole feed is a rough neutral monochrome IR pod camera: warm grays,
 *    deep near-black shadows, soft warm whites. NO blue/teal/purple/green tint.
 *  - Saturation is reserved for the crimson/rose-red family ONLY: infected
 *    heat spots & rings, target locks, threats, warnings, critical actions,
 *    blood. Everything else stays neutral grayscale.
 */

export interface Rgb {
  r: number;
  g: number;
  b: number;
}

export const THERMAL = {
  /* deep background / void (neutral warm blacks; lifted so the feed reads smoky, not pure black) */
  void: '#0f0e0d',
  bgFar: '#161513',
  bgMid: '#1f1d1a',
  bgNear: '#2b2824',

  /* scorched ground / asphalt */
  asphaltDeep: '#22201d',
  asphalt: '#34312d',
  asphaltLight: '#47423c',
  asphaltSpec: '#6e685f',

  /* concrete / slabs / apron */
  concreteDark: '#33302c',
  concrete: '#4d4842',
  concreteLight: '#69635b',
  concreteEdge: '#958e83',
  pad: '#3a3632',
  padLight: '#8c857c',
  padMark: '#d8d2c8',

  /* protected / breach aprons */
  protectedDark: '#262320',
  protectedLine: '#9a948a',

  /* blocked tiles: ruins, wrecks, rubble */
  ruinDark: '#221f1c',
  ruin: '#443f39',
  ruinLight: '#6e675e',
  rubble: '#69635a',

  /* steel / military hardware */
  steelDark: '#252320',
  steel: '#403c37',
  steelMid: '#5c5750',
  steelLight: '#8a867e',
  steelHi: '#b3ada3',

  /* neutral warm-white accents (feed text, reticle, defects) */
  white: '#f6f4ef',
  hot: '#ffffff',
  hotSoft: '#e9e6df',
  coolWhite: '#e8e5dd',
  coolGray: '#b7b2a9',
  midGray: '#8a857e',
  dimGray: '#44413c',
  faintGray: '#292724',
  ink: '#050505',

  /* crimson / rose-red family — the ONLY saturation allowed */
  crimson: '#e23a52',
  crimsonBright: '#ff5c72',
  crimsonDim: '#8f2437',
  crimsonDeep: '#3a0f18',
  bloodInk: '#26090f',
  bloodDark: '#4a0f1b',
  bloodMid: '#781a2c',
  blood: '#a8233b',
  bloodLight: '#d2324a',

  /* warnings / alarms (same crimson family) */
  warningDark: '#5a1320',
  warning: '#b32a3d',
  warningBright: '#e23a52',
} as const;

/** Parse '#rrggbb' (or '#rgb') into 0..255 channels. */
export function hexToRgb(hex: string): Rgb {
  const h = hex.replace('#', '').trim();
  if (h.length === 3) {
    return {
      r: parseInt(h[0] + h[0], 16),
      g: parseInt(h[1] + h[1], 16),
      b: parseInt(h[2] + h[2], 16),
    };
  }
  const n = parseInt(h.slice(0, 6), 16);
  if (Number.isNaN(n)) return { r: 0, g: 0, b: 0 };
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/**
 * '#rrggbb' + alpha → 'rgba(r,g,b,a)' (alpha clamped 0..1, quantized to 1/200).
 * Results are memoized per color + alpha step so hot draw loops allocate zero
 * strings per frame (the 0.0025 alpha step is visually indistinguishable).
 */
const RGBA_CACHE = new Map<string, Array<string | undefined>>();
const RGBA_STEPS = 200;

export function rgba(hex: string, alpha: number): string {
  const idx = Math.round(clamp01(alpha) * RGBA_STEPS);
  let table = RGBA_CACHE.get(hex);
  if (!table) {
    table = new Array<string | undefined>(RGBA_STEPS + 1);
    RGBA_CACHE.set(hex, table);
  }
  let out = table[idx];
  if (out === undefined) {
    const c = hexToRgb(hex);
    out = `rgba(${c.r},${c.g},${c.b},${idx / RGBA_STEPS})`;
    table[idx] = out;
  }
  return out;
}

/** Mix cache: colorA → colorB → exact mix t → cached '#rrggbb' (avoids per-call strings in draw loops). */
const MIX_CACHE = new Map<string, Map<string, Map<number, string>>>();
const MIX_CACHE_LIMIT = 512;

/** Mix two '#rrggbb' colors → '#rrggbb'. Memoized (pure). */
export function mixHex(a: string, b: string, t: number): string {
  const k = clamp01(t);
  let byB = MIX_CACHE.get(a);
  if (byB) {
    const byT = byB.get(b);
    if (byT) {
      const hit = byT.get(k);
      if (hit !== undefined) return hit;
    }
  }
  const ca = hexToRgb(a);
  const cb = hexToRgb(b);
  const r = Math.round(lerp(ca.r, cb.r, k));
  const g = Math.round(lerp(ca.g, cb.g, k));
  const bl = Math.round(lerp(ca.b, cb.b, k));
  const out = `#${((1 << 24) | (r << 16) | (g << 8) | bl).toString(16).slice(1)}`;
  if (!byB) {
    byB = new Map();
    MIX_CACHE.set(a, byB);
  }
  let byT = byB.get(b);
  if (!byT) {
    byT = new Map();
    byB.set(b, byT);
  }
  if (byT.size < MIX_CACHE_LIMIT) byT.set(k, out);
  return out;
}

/** Deterministic 32-bit PRNG (mulberry32). Returns floats in [0, 1). */
export function makeRng(seed: number): () => number {
  let s = (seed >>> 0) || 0x9e3779b9;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Stable pseudo-random 0..1 from an integer coordinate pair. */
export function hash01(x: number, y: number, salt = 0): number {
  let h = Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263) ^ Math.imul(salt | 0, 2147483647);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/** Build a warm-neutral fill style from a thermal brightness 0..1. */
export function heatColor(intensity: number, alpha = 1): string {
  const t = clamp01(intensity);
  const cold = hexToRgb('#8f8a82');
  const hot = hexToRgb('#ffffff');
  const r = Math.round(lerp(cold.r, hot.r, t));
  const g = Math.round(lerp(cold.g, hot.g, t));
  const b = Math.round(lerp(cold.b, hot.b, t));
  return `rgba(${r},${g},${b},${clamp01(alpha)})`;
}
