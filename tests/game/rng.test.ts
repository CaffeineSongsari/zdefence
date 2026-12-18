import { describe, expect, it } from 'vitest';
import { Rng } from '../../src/game/rng';

describe('Rng', () => {
  it('normalizes the seed into a uint32 state', () => {
    expect(new Rng(0).state).toBe(0);
    expect(new Rng(-1).state).toBe(0xffffffff);
    expect(new Rng(0x1_0000_0001).state).toBe(1);
    expect(new Rng(123456789).state).toBe(123456789);
  });

  it('produces the same sequence for the same seed and differs across seeds', () => {
    const a = new Rng(2024);
    const b = new Rng(2024);
    const seqA = Array.from({ length: 100 }, () => a.next());
    const seqB = Array.from({ length: 100 }, () => b.next());
    expect(seqA).toEqual(seqB);

    const c = new Rng(2025);
    const seqC = Array.from({ length: 100 }, () => c.next());
    expect(seqC).not.toEqual(seqA);
  });

  it('keeps state as a serializable uint32 while advancing', () => {
    const rng = new Rng(0xdeadbeef);
    for (let i = 0; i < 500; i += 1) {
      rng.next();
      expect(Number.isInteger(rng.state)).toBe(true);
      expect(rng.state).toBeGreaterThanOrEqual(0);
      expect(rng.state).toBeLessThanOrEqual(0xffffffff);
      expect(rng.state >>> 0).toBe(rng.state);
    }
  });

  it('continues the exact sequence when reconstructed from state', () => {
    const original = new Rng(987654321);
    for (let i = 0; i < 7; i += 1) original.next();
    const snapshot = original.state; // mirrors GameState.rngState

    const restored = new Rng(snapshot);
    expect(restored.state).toBe(snapshot);

    const fromOriginal = Array.from({ length: 50 }, () => original.next());
    const fromRestored = Array.from({ length: 50 }, () => restored.next());
    expect(fromRestored).toEqual(fromOriginal);
    expect(restored.state).toBe(original.state);
  });

  it('keeps next() in [0, 1) and spreads values across the range', () => {
    const rng = new Rng(1337);
    let min = Infinity;
    let max = -Infinity;
    let sum = 0;
    const n = 10000;
    for (let i = 0; i < n; i += 1) {
      const v = rng.next();
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
      min = Math.min(min, v);
      max = Math.max(max, v);
      sum += v;
    }
    expect(min).toBeLessThan(0.01);
    expect(max).toBeGreaterThan(0.99);
    expect(sum / n).toBeGreaterThan(0.47);
    expect(sum / n).toBeLessThan(0.53);
  });

  describe('int', () => {
    it('returns integers within inclusive bounds and reaches both endpoints', () => {
      const rng = new Rng(42);
      const seen = new Set<number>();
      for (let i = 0; i < 600; i += 1) {
        const v = rng.int(1, 6);
        expect(Number.isInteger(v)).toBe(true);
        expect(v).toBeGreaterThanOrEqual(1);
        expect(v).toBeLessThanOrEqual(6);
        seen.add(v);
      }
      expect([...seen].sort((x, y) => x - y)).toEqual([1, 2, 3, 4, 5, 6]);
    });

    it('handles single-value ranges and negative bounds', () => {
      const rng = new Rng(7);
      for (let i = 0; i < 20; i += 1) expect(rng.int(5, 5)).toBe(5);

      const seen = new Set<number>();
      for (let i = 0; i < 400; i += 1) {
        const v = rng.int(-2, 1);
        expect(Number.isInteger(v)).toBe(true);
        expect(v).toBeGreaterThanOrEqual(-2);
        expect(v).toBeLessThanOrEqual(1);
        seen.add(v);
      }
      expect([...seen].sort((x, y) => x - y)).toEqual([-2, -1, 0, 1]);
    });
  });

  describe('range', () => {
    it('returns floats in [min, max)', () => {
      const rng = new Rng(99);
      let min = Infinity;
      let max = -Infinity;
      for (let i = 0; i < 3000; i += 1) {
        const v = rng.range(-2, 3);
        expect(v).toBeGreaterThanOrEqual(-2);
        expect(v).toBeLessThan(3);
        min = Math.min(min, v);
        max = Math.max(max, v);
      }
      expect(min).toBeLessThan(-1.9);
      expect(max).toBeGreaterThan(2.9);
      expect(rng.range(3, 3)).toBe(3);
    });
  });

  describe('chance', () => {
    it('is always false for p=0 and always true for p=1', () => {
      const rng = new Rng(5);
      for (let i = 0; i < 200; i += 1) {
        expect(rng.chance(0)).toBe(false);
        expect(rng.chance(1)).toBe(true);
      }
    });

    it('matches the probability for fractional p', () => {
      const rng = new Rng(123456);
      let hits = 0;
      const n = 4000;
      for (let i = 0; i < n; i += 1) {
        if (rng.chance(0.25)) hits += 1;
      }
      expect(hits / n).toBeGreaterThan(0.2);
      expect(hits / n).toBeLessThan(0.3);
    });
  });

  describe('pick', () => {
    it('returns elements of the array deterministically', () => {
      const items = ['a', 'b', 'c', 'd'] as const;
      const a = new Rng(77);
      const b = new Rng(77);
      const seqA = Array.from({ length: 40 }, () => a.pick(items));
      const seqB = Array.from({ length: 40 }, () => b.pick(items));
      expect(seqA).toEqual(seqB);
      for (const v of seqA) expect(items).toContain(v);
    });

    it('can pick every element, including the last one', () => {
      const rng = new Rng(31415);
      const items = ['first', 'middle', 'last'];
      const seen = new Set<string>();
      for (let i = 0; i < 200; i += 1) seen.add(rng.pick(items));
      expect(seen.size).toBe(3);
    });

    it('throws on an empty array', () => {
      const rng = new Rng(1);
      expect(() => rng.pick([])).toThrow();
    });
  });
});
