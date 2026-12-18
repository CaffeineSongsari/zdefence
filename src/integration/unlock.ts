/**
 * Gesture-driven unlock retry (FB-09/R4-05).
 *
 * `AudioEngine.unlock()` never rejects and reports no success value, so the App
 * cannot tell whether the context actually started. `AudioCore.unlock()` is
 * idempotent and retryable (it drops its in-flight promise once settled and
 * retries `resume()` on the next call), therefore we simply call it again on
 * later user gestures. To avoid piling up calls, concurrent triggers are
 * coalesced while a previous unlock attempt is still in flight; repeated calls
 * after it settles are cheap no-ops when the context is already running.
 */
export type UnlockFn = () => Promise<void> | void;

export class GestureUnlocker {
  private readonly unlockFn: UnlockFn;
  private inFlight = false;
  private calls = 0;

  constructor(unlockFn: UnlockFn) {
    this.unlockFn = unlockFn;
  }

  /**
   * Call from every user gesture (pointerdown / non-repeat keydown).
   * Never throws; a failed attempt can be retried by the next trigger.
   */
  trigger(): void {
    if (this.inFlight) return;
    this.inFlight = true;
    this.calls += 1;
    let result: Promise<void> | void;
    try {
      result = this.unlockFn();
    } catch {
      this.inFlight = false;
      return;
    }
    Promise.resolve(result).then(
      () => {
        this.inFlight = false;
      },
      () => {
        this.inFlight = false;
      },
    );
  }

  /** True while an unlock attempt is still pending. */
  get pending(): boolean {
    return this.inFlight;
  }

  /** Number of unlock attempts started (diagnostics / tests). */
  get attempts(): number {
    return this.calls;
  }
}
