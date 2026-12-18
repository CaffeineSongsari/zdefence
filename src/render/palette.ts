/**
 * 잔열: AFTERHEAT — thermal palette & shared color/random helpers.
 * Owned by: World/Thermal render team (manager foundation).
 *
 * Visual law (SPEC §2):
 *  - The whole feed is a cold, dark, monochrome thermal camera.
 *  - Survivors / infected are white to white-hot.
 *  - Terrain, wrecks, barricades, towers, base are cold dark neutral tones.
 *  - Saturation exists ONLY in blood (low-saturation red-brown) and a very
 *    restrained reuse of the same rust tone for base crisis warnings.
 */

export interface Rgb {
  r: number;
  g: number;
  b: number;
}

export const THERMAL = {
  /* deep background / void */
  void: '#04060a',
  bgFar: '#070b10',
  bgMid: '#0b1016',
  bgNear: '#10161d',

  /* asphalt & roads */
  asphaltDeep: '#0d1319',
  asphalt: '#151d25',
  asphaltLight: '#1e2831',
  asphaltSpec: '#2a3641',

  /* concrete / pads / base slab */
  concreteDark: '#131a21',
  concrete: '#1e2831',
  concreteLight: '#2d3944',
  concreteEdge: '#44535f',
  pad: '#1b242c',
  padLight: '#3a4854',
  padMark: '#7d8d99',

  /* protected zones (aprons / entry lanes) */
  protectedDark: '#0c1218',
  protectedLine: '#384652',

  /* blocked tiles: ruins, wrecks, rubble */
  ruinDark: '#080c11',
  ruin: '#121920',
  ruinLight: '#1d2730',
  rubble: '#2b3742',

  /* steel / structures */
  steelDark: '#0a0f14',
  steel: '#222c35',
  steelMid: '#36434e',
  steelLight: '#556673',
  steelHi: '#8495a1',

  /* neutral hot/cold accents (UI, overlays) */
  white: '#ffffff',
  hot: '#f4f8fb',
  hotSoft: '#dfe8ee',
  coolWhite: '#b9c7d1',
  coolGray: '#8494a0',
  midGray: '#566571',
  dimGray: '#35424d',
  faintGray: '#222c35',
  ink: '#020406',

  /* blood — low saturation red-brown (only saturation allowed) */
  bloodInk: '#2a1210',
  bloodDark: '#3d1a15',
  bloodMid: '#5c2a22',
  blood: '#6e352b',
  bloodLight: '#844537',

  /* base crisis warning — same restrained rust family */
  warningDark: '#4a1e17',
  warning: '#7e3528',
  warningBright: '#a14a37',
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

/** '#rrggbb' + alpha → 'rgba(r,g,b,a)' (alpha clamped 0..1). */
export function rgba(hex: string, alpha: number): string {
  const c = hexToRgb(hex);
  return `rgba(${c.r},${c.g},${c.b},${clamp01(alpha)})`;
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

/** Build a fill style from a thermal brightness 0..1 (cold gray → hot white). */
export function heatColor(intensity: number, alpha = 1): string {
  const t = clamp01(intensity);
  // cold #8494a0-ish → hot #f4f8fb → white
  const cold = hexToRgb('#9fb0bc');
  const hot = hexToRgb('#ffffff');
  const r = Math.round(lerp(cold.r, hot.r, t));
  const g = Math.round(lerp(cold.g, hot.g, t));
  const b = Math.round(lerp(cold.b, hot.b, t));
  return `rgba(${r},${g},${b},${clamp01(alpha)})`;
}
