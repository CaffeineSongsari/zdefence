# AFTERHEAT E2E harness (real browser over CDP, zero npm dependencies)

`tests/e2e/` contains dependency-free end-to-end tests that drive a real headless
Chrome/Edge over the Chrome DevTools Protocol (CDP). They use only Node built-ins
(`fetch`, `WebSocket`, `node:child_process`, ...) — nothing is added to `package.json`.

All files here are plain `.mjs` / `.md`; Vitest (`tests/**/*.test.ts`) does not pick
them up, so `npm.cmd test` never needs a browser.

## Debug hook gate (FB-06 / R4-02)

The app never attaches `window.__afterheatApp`. `window.__afterheatDebug` exists **only**
when both conditions hold:

1. the build is a DEV server (`npm.cmd run dev`) or an explicit E2E-mode bundle
   (`vite build --mode e2e`), **and**
2. the query string contains exactly `e2e=1` (`?e2e=1`; `?e2e=0`, `?e2e`, `?e2e=true`
   do not match).

The production build (`npm.cmd run build` → `dist/`) never exposes either global —
not for a plain URL, not for `?e2e=0`, and not for `?e2e=1`. Debug `getState()`/`getUi()`
return detached snapshots, never live state references.

## Files

| File | Purpose |
|---|---|
| `run-e2e.mjs` | Main E2E entry. Builds an E2E-mode bundle into a temp dir, serves it with `vite preview --outDir <tmp>` (or uses `--url`), launches the browser, runs the scenario, prints the summary, exits `0`/`1`. |
| `run-keyboard-e2e.mjs` | Keyboard/focus/overlay E2E (FB-20..23 / R3-02..05): real CDP keys without blurring focus — Tab traversal, native Enter/Space activation on focused buttons (tutorial, tools 5, base panel, wave start, abilities, speed, pause, modal/overlay buttons), background actions blocked behind modals, victory/defeat overlay hotkey lockdown, flare outside-board toast + targeting kept, Space pause regression, and FB-26 aria-disabled cooldown ability click. |
| `check-prod-globals.mjs` | Production-build gate check: serves the existing `dist/` and verifies that neither `window.__afterheatApp` nor `window.__afterheatDebug` exists for plain URL, `?e2e=0`, `?e2e`, `?e2e=true`, `?e2e=1`. |
| `cdp.mjs` | Helpers: free port, browser discovery/launch, temp profile cleanup, CDP WebSocket client, `E2EPage` (`evaluate`, `waitFor`, `clickSelector`, `clickPoint`, `pressKey`, `screenshot`, console-error collection). |
| `README.md` | This file. |

## Prerequisites

- Node 22.12+ (global `fetch` and `WebSocket` are required; verified on Node 24).
- Windows with Chrome (`C:\Program Files\Google\Chrome\Application\chrome.exe`) or
  Edge (`C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`), or any
  Chromium-based browser pointed to by `CHROME_PATH`.
- Dependencies installed (`npm.cmd install`). No separate build is needed for
  `run-e2e.mjs`; a production build is only needed for `check-prod-globals.mjs`.

## How to run

From the repository root:

```powershell
node tests/e2e/run-e2e.mjs           # main flow (154 checks)
node tests/e2e/run-keyboard-e2e.mjs  # keyboard/focus/overlay regressions (FB-20..23)
```

Both scripts accept the same `--url <url>` and `--out <dir>` options.

Without `--url`, the script:

1. runs `node node_modules/vite/bin/vite.js build --mode e2e --outDir <tmp> --emptyOutDir`
   into a fresh temp directory outside the repo (`dist/` is never modified),
2. starts `vite preview --host 127.0.0.1 --port <freePort> --strictPort --outDir <tmp>`,
3. opens `http://127.0.0.1:<port>/?e2e=1`, runs the scenario, then stops the preview
   server, removes the temp bundle and browser profile.

Test an already-running E2E-mode / DEV server instead:

```powershell
npm.cmd run dev -- --port 4173
node tests/e2e/run-e2e.mjs --url http://127.0.0.1:4173/
```

`?e2e=1` is appended automatically when missing. Production `vite preview` (on `dist/`)
does **not** expose the debug hook and cannot be used with `run-e2e.mjs`.

Production global check (after a normal production build):

```powershell
npm.cmd run build
node tests/e2e/check-prod-globals.mjs
```

### Options

| Option | Description |
|---|---|
| `--url <url>` | Use an already-running E2E-mode / DEV server instead of building and previewing an E2E bundle. |
| `--out <dir>` | Screenshot output directory (default `<os.tmpdir()>/afterheat-e2e`). |
| `-h`, `--help` | Show usage. |

### Environment variables

| Variable | Description |
|---|---|
| `CHROME_PATH` | Full path to a Chromium-based browser executable. Overrides auto-detection (must exist, otherwise the run fails fast). |
| `E2E_OUT_DIR` | Default screenshot output directory (overridden by `--out`). |

## What `run-e2e.mjs` verifies

The scenario runs at 1280×720 first and then 1920×1080, using real CDP mouse clicks and
key presses for every user flow, and the debug API only for state inspection plus the
explicit `skipCombatWave`, `setBaseHp`, and `setPrepWave` injections:

0. **Debug gate (E2E-mode bundle)**: plain URL, `?e2e=0`, `?e2e`, `?e2e=true` have
   neither `window.__afterheatDebug` nor `window.__afterheatApp`; exact `?e2e=1` has
   `__afterheatDebug` and still no `__afterheatApp`; mutating objects returned by
   `getState()`/`getUi()` does not change live state (detached snapshots).
1. Fresh-profile title screen (`#title-screen`, hidden `#btn-title-continue`, visible
   `#btn-title-new`), non-blank canvas, default meta/settings, no run save.
2. Settings from title: volume slider + checkbox changes update `zdefence.settings.v1`
   and `ui.settings`; close via footer button; reopen (controls reflect stored values),
   restore volume 70 + grain on, keep mute on.
3. New game + tutorial panel (`#tutorial-panel`), dismiss updates `meta.tutorialSeen`,
   autosave exists.
4. Prep build with real clicks: barricade card + canvas cell (scrap 220 → 200, autosave),
   `2` key + pistol pad (tower built, scrap 200 → 140, autosave), screenshot 02.
   Negative path: invalid-cell click shows an error toast without spending scrap; right
   click cancels the active tool.
5. Wave 1 real combat (Enter), wave-start banner, `F` toggles speed 2x and back to 1x,
   real kills happen via simulation, `waveRuntime` present, screenshot 03.
6. Space pause/unpause freezes and resumes `totalTime`; **while Space-paused**, `E`, `Q`,
   `F`, `1`, `5`, `Esc`, ability-card click and left/right canvas clicks are ignored
   (`abilities`/cooldowns, defenses, scrap, selection, speed unchanged, still paused),
   then Space resumes. `E` overdrive, `Q` + canvas click flare; pause modal via
   `#btn-pause`, settings opened from pause, Escape returns to pause, second Escape
   closes and resumes.
7. `skipCombatWave()` → prep wave 2, `meta.bestWave >= 1`, autosave wave 2, clear reward
   added to scrap, interaction state cleared, screenshot 04. **In prep**, Space pause
   blocks tool hotkey/card, canvas build click, base tile click and tower selection; no
   build/base panel/selection happens and Space resumes with state unchanged.
8. Reload → title with `#btn-title-continue`, save/meta/settings persisted, continue
   restores defenses and scrap.
9. Wave 2 combat → `setBaseHp(0)` → defeat overlay (`방호선 붕괴`), save cleared, meta
   persisted, screenshot 05; restart → fresh run wave 1, autosave recreated, meta kept,
   tutorial hidden.
10. `setPrepWave(12)` → wave 12 combat → `skipCombatWave()` → victory overlay
    (`방호선 사수`, clears 1, bestWave ≥ 12, save cleared), screenshot 06; continue
    endless → prep wave 13, `endless: true`, save wave 13, screenshot 07.
11. Pause → confirm quit → title, save retained (wave 13 endless), clears 1, screenshot 08.
12. 1920×1080 reload: title, prep wave 13, wave 13 combat screenshots 09–11; then fresh
    1280×720 reload → screenshot 12; all stages checked for page overflow
    (`scrollWidth/scrollHeight <= innerWidth/innerHeight + 1`).
13. Final assertions: zero console errors / exceptions / browser error logs, and every
    screenshot exists, is > 10 KB and has the expected PNG dimensions.

`check-prod-globals.mjs` separately verifies the production `dist/`: plain URL,
`?e2e=0`, `?e2e`, `?e2e=true` and `?e2e=1` all have
`window.__afterheatApp === undefined` and `window.__afterheatDebug === undefined`
while the app still boots normally, with zero console errors.

## What `run-keyboard-e2e.mjs` verifies (FB-20..23 / R3-02..05)

Uses `pressKeyFocused` (real CDP `Input.dispatchKeyEvent` without blurring the focused
element; Enter is sent as `keyDown` with text `\r` so buttons activate natively):

- **FB-20 / R3-02**: Tab reaches title settings/new-game, tutorial dismiss, all 5 prep
  tool cards (barricade, pistol, locked mg, locked grenade, base), base panel close,
  wave start, combat ability cards (overdrive, flare), speed, pause button, pause modal
  buttons and overlay buttons. Enter/Space activate the focused button natively without
  being consumed as wave-start/pause/tool/ability hotkeys; locked tool cards show their
  lock toast; focus stays on the button; global hotkeys still work when focus is on
  body/canvas; Escape cancels tools/targeting even when a button is focused.
- **FB-21 / R3-03 (App guard)**: with the title settings modal open, clicking the modal
  title then 10×Tab + 10×Shift+Tab keeps focus inside the dialog; background
  `newGame`/`help` clicks and a background focus+Enter attempt do not start a run or
  switch modals; modal close/restore focus, pause modal → settings → Escape → pause →
  continue flows work; background tool/start-wave/base clicks behind a prep pause modal
  are ignored.
- **FB-22 / R3-04**: on defeat and victory overlays, Space/Q/E/F/1/5/Enter on body focus
  leave state, abilities (cooldowns/timer), toasts and `paused=false` unchanged, no
  "전투 중에만" toast appears, `#hud-paused` stays hidden; Enter on the focused
  restart/continue-endless overlay button still works (defeat → fresh wave 1; victory →
  endless prep wave 13 with autosave).
- **FB-23 / R3-05**: while flare targeting is armed, clicking an empty top-bar area that
  passes through to the canvas shows the error toast
  `"섬광탄을 터뜨릴 지점을 지정하세요."`, keeps targeting active and does not consume
  cooldown; a valid board click fires flare and clears targeting.
- **FB-07/FB-26 regression**: Space pause on body ignores E/Q/F/1/Esc and resumes with
  Space; clicking an `aria-disabled` cooldown flare card shows the cooldown toast without
  resetting/consuming cooldowns or changing scrap/defenses (or is a no-op when the card
  is still natively disabled).

## Output

- Default screenshot directory: `<os.tmpdir()>/afterheat-e2e` (on Windows usually
  `C:\Users\<user>\AppData\Local\Temp\afterheat-e2e`). Existing `*.png` files in that
  directory are removed at the start of a run.
- Screenshots (PNG):
  - `01-title-1280x720.png`
  - `02-prep-built-1280x720.png`
  - `03-combat-1280x720.png`
  - `04-prep-wave2-1280x720.png`
  - `05-defeat-1280x720.png`
  - `06-victory-1280x720.png`
  - `07-endless-prep-1280x720.png`
  - `08-title-after-endless-1280x720.png`
  - `09-title-1920x1080.png`
  - `10-prep-1920x1080.png`
  - `11-combat-1920x1080.png`
  - `12-title-1280x720-reload.png`
- Every check is logged as `ok` or `FAIL` with a running count. The final summary lists
  total/passed/failed checks, console error count, screenshot paths with KB sizes, and
  any failed checks or console error texts.
- Exit code is `0` only when no check failed and no console error/exception was
  collected; otherwise `1`.
- If the scenario aborts on a timeout/exception, the script prints the current debug
  state (`screen`, `ui`, condensed `state`, save/meta) and collected console errors
  before exiting `1`.

## Notes

- The browser runs headless (`--headless=new`) with a throwaway profile under
  `<os.tmpdir()>/afterheat-e2e-profile-*`, so localStorage state is isolated per run and
  deleted on exit (best effort). The preview server, browser processes and temp E2E
  bundle directory are removed on exit, including Ctrl+C.
- Console errors are collected from `Runtime.consoleAPICalled` (`type === 'error'`),
  `Runtime.exceptionThrown`, and `Log.entryAdded` (`level === 'error'`). Any
  `favicon.ico` 404 log entry is filtered and reported separately as ignored noise
  (the built app serves a data-URI favicon, so none is expected).
- All user interactions are real CDP mouse/keyboard events (`Input.dispatchMouseEvent`,
  `Input.dispatchKeyEvent`). Before a key press the harness blurs any focused element so
  `Enter`/`Space` cannot accidentally activate a previously clicked button.
