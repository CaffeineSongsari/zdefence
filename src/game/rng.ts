/**
 * Deterministic seeded RNG (mulberry32).
 *
 * The generator is a single uint32 state, so it can be mirrored into
 * `GameState.rngState` / `RunSaveV1.rngState` and restored later:
 *
 *   const rng = new Rng(savedState); // continues the exact same sequence
 */
export class Rng {
  /** uint32 internal state. */
  state: number;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  /** Returns the next float in [0, 1) and advances the state. */
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** Uniform integer in [min, max], both endpoints inclusive. */
  int(min: number, max: number): number {
    const lo = Math.ceil(Math.min(min, max));
    const hi = Math.floor(Math.max(min, max));
    if (hi < lo) return lo;
    return lo + Math.floor(this.next() * (hi - lo + 1));
  }

  /** Uniform float in [min, max). */
  range(min: number, max: number): number {
    return min + (max - min) * this.next();
  }

  /** Returns true with probability `p` (p <= 0 is never, p >= 1 is always). */
  chance(p: number): boolean {
    return this.next() < p;
  }

  /** Picks a uniformly random element. Throws when `items` is empty. */
  pick<T>(items: readonly T[]): T {
    if (items.length === 0) {
      throw new Error('Rng.pick: cannot pick from an empty array');
    }
    return items[this.int(0, items.length - 1)];
  }
}
