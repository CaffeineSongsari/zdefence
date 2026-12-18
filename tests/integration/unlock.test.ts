import { describe, expect, it, vi } from 'vitest';
import { GestureUnlocker } from '../../src/integration/unlock';

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function deferred() {
  let resolve!: () => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('GestureUnlocker (FB-09 / R4-05)', () => {
  it('calls unlock on the first gesture and coalesces triggers while an attempt is in flight', async () => {
    const d = deferred();
    const unlock = vi.fn(() => d.promise);
    const u = new GestureUnlocker(unlock);

    u.trigger();
    expect(unlock).toHaveBeenCalledTimes(1);
    expect(u.pending).toBe(true);
    u.trigger();
    u.trigger();
    expect(unlock).toHaveBeenCalledTimes(1);
    expect(u.attempts).toBe(1);

    d.resolve();
    await flush();
    expect(u.pending).toBe(false);

    // Next gesture after settle calls again (idempotent no-op when audio already runs).
    const unlock2 = vi.fn(async () => {});
    const u2 = new GestureUnlocker(unlock2);
    u2.trigger();
    await flush();
    u2.trigger();
    await flush();
    expect(unlock2).toHaveBeenCalledTimes(2);
  });

  it('retries on the next gesture after a failed attempt and succeeds', async () => {
    let calls = 0;
    const unlock = vi.fn(() => {
      calls += 1;
      if (calls === 1) return Promise.reject(new Error('resume blocked'));
      return Promise.resolve();
    });
    const u = new GestureUnlocker(unlock);

    u.trigger(); // first gesture fails
    expect(unlock).toHaveBeenCalledTimes(1);
    await flush(); // rejection is swallowed, in-flight flag cleared
    expect(u.pending).toBe(false);

    u.trigger(); // next gesture retries
    expect(unlock).toHaveBeenCalledTimes(2);
    await flush();
    expect(u.pending).toBe(false);
    expect(calls).toBe(2);
  });

  it('resets the in-flight flag on synchronous throws so a later gesture can retry', async () => {
    let calls = 0;
    const unlock = vi.fn(() => {
      calls += 1;
      if (calls === 1) throw new Error('AudioContext constructor blocked');
      return Promise.resolve();
    });
    const u = new GestureUnlocker(unlock);

    expect(() => u.trigger()).not.toThrow();
    expect(unlock).toHaveBeenCalledTimes(1);
    expect(u.pending).toBe(false);

    u.trigger();
    expect(unlock).toHaveBeenCalledTimes(2);
    await flush();
    expect(u.pending).toBe(false);
  });

  it('keeps calling on later gestures even when AudioEngine.unlock resolves without a result (cannot observe success)', async () => {
    const unlock = vi.fn(async () => undefined);
    const u = new GestureUnlocker(unlock);

    u.trigger();
    await flush();
    u.trigger();
    await flush();
    u.trigger();
    await flush();

    expect(unlock).toHaveBeenCalledTimes(3);
    expect(u.pending).toBe(false);
  });
});
