/**
 * 잔열: AFTERHEAT — entry bootstrap (통합/QA팀).
 *
 * Creates the App once `#game-canvas` / `#ui-root` exist and starts the rAF loop.
 *
 * Production hygiene (FB-06 / R4-02):
 *  - No App internals are ever attached to `window` in any build.
 *  - Duplicate-boot / HMR guard uses module-scope state plus `import.meta.hot.dispose`.
 *  - `window.__afterheatDebug` is attached ONLY when both:
 *      (a) this is a DEV server or an explicit E2E build (`vite build --mode e2e`), AND
 *      (b) the query parameter is exactly `e2e=1` (`?e2e=1`; `?e2e=0`/`?e2e` do not match).
 *    A normal production build (`npm run build`) never exposes it, even for `?e2e=1`.
 */
import { App, type AfterheatDebugApi } from './app';

declare global {
  interface Window {
    /** Test-only handle (DEV or `--mode e2e` build, exact `?e2e=1`). Never set in production. */
    __afterheatDebug?: AfterheatDebugApi;
  }
}

/** Current App instance for duplicate-boot protection / HMR teardown (module scope only). */
let currentApp: App | null = null;
let booted = false;

/** DEV server or explicit E2E-mode bundle (`vite build --mode e2e`); false in `npm run build`. */
function isDebugCapableBuild(): boolean {
  return import.meta.env.DEV || import.meta.env.MODE === 'e2e';
}

/** True only for the exact `e2e=1` value (`?e2e=0`, `?e2e`, `?e2e=true` are rejected). */
function hasExactE2eQuery(): boolean {
  try {
    return new URLSearchParams(window.location.search).get('e2e') === '1';
  } catch {
    return false;
  }
}

function shouldExposeDebug(): boolean {
  return isDebugCapableBuild() && hasExactE2eQuery();
}

function clearDebugGlobal(): void {
  try {
    delete window.__afterheatDebug;
  } catch {
    try {
      window.__afterheatDebug = undefined;
    } catch {
      /* ignore */
    }
  }
}

function teardown(): void {
  if (currentApp) {
    try {
      currentApp.destroy();
    } catch {
      /* ignore */
    }
    currentApp = null;
  }
  clearDebugGlobal();
  booted = false;
}

function boot(): void {
  const canvas = document.getElementById('game-canvas');
  const uiRoot = document.getElementById('ui-root');
  if (!(canvas instanceof HTMLCanvasElement) || !uiRoot) return;

  // Duplicate-boot guard (e.g. a second boot call races the first one).
  if (currentApp) {
    try {
      currentApp.destroy();
    } catch {
      /* ignore */
    }
    currentApp = null;
  }

  const app = new App(canvas, uiRoot);
  currentApp = app;
  app.start();

  if (shouldExposeDebug()) {
    window.__afterheatDebug = app.createDebugApi();
  } else if (isDebugCapableBuild()) {
    // Drop any stale handle from a previous boot with a different query string.
    clearDebugGlobal();
  }

  booted = true;
}

if (document.readyState === 'loading') {
  document.addEventListener(
    'DOMContentLoaded',
    () => {
      if (!booted) boot();
    },
    { once: true },
  );
} else if (!booted) {
  boot();
}

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    teardown();
  });
}
