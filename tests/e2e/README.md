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
not for a plain URL, not for `?e2e=0`, not for `?e2e`, not for `?e2e=true`, and not
for `?e2e=1`. Debug `getState()`, `getUi()` and `getOverlay()` return detached
snapshots, never live state references. `getOverlay()` includes the renderer
`attractMode` flag (`true` on the title feed, `false` while playing).

## Files

| File | Purpose |
|---|---|
| `run-e2e.mjs` | Main E2E entry (full user-flow + concept-redesign scenario, 228 checks, ~40 s typical). Builds an E2E-mode bundle into a temp dir, serves it with `vite preview --outDir <tmp>` (or uses `--url`), launches the browser, runs the scenario at 1280×720 then 1920×1080 with real input, `getOverlay().attractMode` transitions, title showcase canvas stats/animation, telemetry/feed-frame DOM and non-blocking checks, new wave counts, a natural (non-skipped) wave 1 clear, mid-combat reload rollback, and screenshots, prints the summary, exits `0`/`1`. |
| `run-keyboard-e2e.mjs` | Keyboard/focus/overlay E2E (FB-20..23 / R3-02..05) + concept-redesign integration (109 checks): real CDP keys without blurring focus — Tab traversal, native Enter/Space activation on focused buttons (title new/settings/help, tutorial, tools 5, base panel fortify purchase/close, wave start, abilities, speed, pause, modal/confirm-quit buttons, victory/defeat buttons), background actions blocked behind modals, victory/defeat overlay hotkey lockdown, flare outside-board toast + targeting kept, Space pause regression, FB-26 aria-disabled cooldown ability click, `getOverlay().attractMode` gate (title true/empty fields → playing & paused/resumed false → confirm-quit→title true again), and decorative `.telemetry`/`.feed-frame`/`.feed-fx` checks (aria-hidden, pointer-events:none, not focusable, not in Tab order, `elementFromPoint`/real-click pass-through to `#game-canvas`, live telemetry readouts). |
| `check-prod-globals.mjs` | Production-build gate check (17 checks): serves the existing `dist/` (requires `npm.cmd run build` first) and verifies that neither `window.__afterheatApp` nor `window.__afterheatDebug` exists for plain URL, `?e2e=0`, `?e2e`, `?e2e=true`, `?e2e=1`, app still boots, relative `./assets/` script, zero console errors — plus (without any debug API) the concept title UI (`#title-screen`, `#btn-title-new`, `.feed-frame`/`.feed-fx`/`.telemetry`, 잔열/AFTERHEAT heading, decorative layers aria-hidden/pointer-events:none) and a non-blank showcase canvas (pixel variance, bright coverage across a grid, distinct tones). |
| `cdp.mjs` | Helpers: free port, browser discovery/launch, temp profile cleanup, CDP WebSocket client, `E2EPage` (`evaluate`, `waitFor`, `dom`/`waitVisible`, `clickSelector`, `clickPoint`, `pressKey`, `pressKeyFocused`, `screenshot`, console-error collection). |
| `README.md` | This file. |

## Prerequisites

- Node 22.12+ (global `fetch` and `WebSocket` are required; verified on Node 24).
- Windows with Chrome (`C:\Program Files\Google\Chrome\Application\chrome.exe`) or
  Edge (`C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`), or any
  Chromium-based browser pointed to by `CHROME_PATH`.
- Dependencies installed (`npm.cmd install`). No separate build is needed for the
  E2E-mode scripts (`run-e2e.mjs`, `run-keyboard-e2e.mjs`); a production build
  (`npm.cmd run build`) is only needed before `check-prod-globals.mjs`.

## How to run

From the repository root:

```powershell
node tests/e2e/run-e2e.mjs           # full user flow + concept integration (228 checks, ~40 s typical)
node tests/e2e/run-keyboard-e2e.mjs  # keyboard/focus/overlay + concept integration (109 checks)
```

Both E2E scripts (`run-e2e.mjs`, `run-keyboard-e2e.mjs`) accept the same `--url <url>`
and `--out <dir>` options.

Without `--url`, each script:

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

The debug hook is requested automatically via `?e2e=1` on the test URL
(`run-e2e.mjs` appends it when missing; `run-keyboard-e2e.mjs` sets it). Production
`vite preview` (on `dist/`) does **not** expose the debug hook and cannot be used with
the E2E scripts above.

Production global + concept-title gate (after a normal production build; serves
`dist/`, so `npm.cmd run build` is required first and `dist/` must be current):

```powershell
npm.cmd run build
node tests/e2e/check-prod-globals.mjs  # 17 checks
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

## What `run-e2e.mjs` verifies (228 checks)

The scenario runs at 1280×720 first and then 1920×1080, using real CDP mouse clicks and
key presses for every user flow, and the debug API only for read-only inspection
(`getState`/`getUi`/`getOverlay`/`getScreen`/`getSave`/`getValidCells`/`findCellClient`) plus
the explicit `skipCombatWave`, `setBaseHp`, and `setPrepWave` injections. It also covers
the concept redesign: title showcase canvas richness/animation, `getOverlay().attractMode`
and empty gameplay fields on title → new game → title/continue, live telemetry readouts,
decorative `.telemetry`/`.feed-frame` non-blocking DOM/hit tests, new wave densities
(W1 13, W2 17, W12 64, endless W13 ~60), and natural wave 1 clear/pacing:

0. **Debug gate (E2E-mode bundle)**: plain URL, `?e2e=0`, `?e2e`, `?e2e=true` have
   neither `window.__afterheatDebug` nor `window.__afterheatApp`; exact `?e2e=1` has
   `__afterheatDebug` and still no `__afterheatApp`; mutating objects returned by
   `getState()`/`getUi()` does not change live state (detached snapshots).
1. Fresh-profile title: `#title-screen`, concept `#title-heading` (`잔열`/`AFTERHEAT`),
   hidden `#btn-title-continue`, visible `#btn-title-new` and not-covered
   `#btn-title-new`/`#btn-title-settings`/`#btn-title-help`; `getOverlay().attractMode === true`
   with empty gameplay overlay fields; preview `getState()` (wave 1, scrap 220, no
   buildings/enemies/runtime); default meta/settings, no run save; canvas backing
   matches 1280×720; rich title showcase pixels (opaque, high luminance variance/distinct
   tones, bright coverage) and animation over ~300 ms; `.telemetry` present with
   `aria-hidden`, `pointer-events:none` on self+children and live `#tm-nav`/`#tm-rng`/
   `#tm-time`; `.feed-frame` pointer-events:none full-viewport; telemetry corner +
   feed-frame top bar `elementFromPoint` hit the canvas; no page overflow; screenshot 01.
2. Settings from title: volume slider + checkbox changes update `zdefence.settings.v1`
   and `ui.settings`; close via footer button; reopen (controls reflect stored values),
   restore volume 70 + grain on, keep mute on; help modal open/close stays on title with
   no run save.
3. New game + tutorial: title overlay still `attractMode` before click; click new game →
   overlay `attractMode: false`, path preview on, no tool/valid cells; title DOM hidden;
   canvas changes from title showcase to rendered world; tutorial panel
   (`#tutorial-panel`) + HUD wave 01/scrap 220 + prep wave 1 preview total 13; autosave;
   dismiss updates `meta.tutorialSeen`; prep telemetry visible (HOLD / WG-01 / WG-01C /
   PREP) and its top-left block hit-tests to the canvas.
4. Prep build with real clicks: barricade card + canvas cell (scrap 220 → 200, autosave)
   and selected-tool overlay (attractMode false, `activeTool: 'barricade'`, valid cells,
   path preview), `2` key + pistol pad (tower built, scrap 200 → 140, autosave),
   screenshot 02. Negative path: invalid-cell click shows an error toast without
   spending scrap; right click cancels the active tool.
5. Wave 1 real combat (Enter) with 13 scheduled enemies/runtime, combat dock swap,
   wave-start banner (`WAVE 01`, 13개체), `F` toggles speed 2x and back to 1x, real kills
   happen via simulation, screenshot 03.
6. Space pause/unpause freezes and resumes `totalTime`; **while Space-paused**, `E`, `Q`,
   `F`, `1`, `5`, `Esc`, ability-card click and left/right canvas clicks are ignored
   (`abilities`/cooldowns, defenses, scrap, selection, speed unchanged, still paused),
   then Space resumes. `E` overdrive, `Q` + canvas click flare; pause modal via
   `#btn-pause` hides telemetry while open, settings opened from pause, Escape returns
   to pause, second Escape closes and resumes with telemetry visible again.
7. **Natural wave 1 clear** (no `skipCombatWave`): plays real wave 1 at 2x speed (up to
   85 s wait) until prep wave 2; clear banner (`WAVE 01 CLEAR`, reward +50, next wave 2,
   tone success); all 13 enemies accounted for via kills/breaches; `meta.bestWave` /
   `meta.totalKills` persisted; autosave wave 2; scrap includes +50 clear reward;
   interaction state cleared; defenses retained; HUD preview total 17; prep wave 2
   telemetry (HOLD / WG-02 / WG-02C / PREP); screenshot 04. **In prep**, Space pause
   blocks tool hotkey/card, canvas build click, base tile click and tower selection; no
   build/base panel/selection happens and Space resumes with state unchanged.
8. Reload → title with `#btn-title-continue`/`#btn-title-new`; title overlay
   `attractMode` empty; preview `getState()` while save holds wave 2; save/meta/settings
   persisted; title meta DOM reflects record; title canvas rich showcase; telemetry/feed
   DOM non-blocking; continue → prep wave 2 with overlay path preview/no tool, defenses/
   scrap/tutorial/HUD restored, telemetry visible.
8b. **Mid-combat reload rollback (wave 2)**: prep wave 2 save matches live state; Enter
   starts wave 2 combat with 17 enemies/runtime while `getSave()` remains the prep wave 2
   snapshot; failed attempt progresses (real kill/breach/base damage, 2x speed) while
   save stays put; reload → title with continue visible, overlay `attractMode` empty,
   preview state and only the wave 2 prep save (failed kills not persisted), rich
   showcase canvas; continue → exact prep wave 2 restoration (scrap/base/defenses, no
   runtime/enemies/projectiles/heat zones), stats remain at save snapshot, overlay
   `attractMode: false` with path preview, telemetry visible (WG-02).
9. Wave 2 combat (17 enemies) → `setBaseHp(0)` → defeat overlay (`방호선 붕괴`), save
   cleared, meta persisted, telemetry hidden on defeat overlay, screenshot 05; restart →
   fresh wave 1, autosave recreated, meta kept, tutorial/overlay hidden, prep overlay
   path preview/no tool, telemetry visible again (HOLD / WG-01 / WG-01C / PREP).
10. `setPrepWave(12)` → prep wave 12 preview total 64 + telemetry WG-12/WG-12C; Enter →
    wave 12 boss combat with 64 runtime entries and live combat telemetry (TRACK /
    WG-12 / WG-12C / CMBT / LIVE / numeric RNG) → `skipCombatWave()` → victory overlay
    (`방호선 사수`, clears 1, bestWave ≥ 12, save cleared), telemetry hidden, screenshot
    06; continue endless → prep wave 13, `endless: true`, overlay `attractMode: false`
    with path preview, save wave 13, telemetry WG-13/WG-13E/HOLD/PREP, scaled HUD
    horde preview count 60–70, screenshot 07.
11. Pause → confirm quit → title: modal swap, title visible / HUD+modal hidden, overlay
    `attractMode` true with empty gameplay fields, preview `getState()` while endless
    save is retained (wave 13), continue button visible, clears 1, rich showcase canvas
    again, screenshot 08.
12. 1920×1080 layout + fresh reloads: title visible/continue/save/clears, overlay
    `attractMode` empty, preview state, continue/new/settings/help visible and not
    covered, telemetry/feed DOM non-blocking with full-viewport frame, rich 1920
    showcase canvas, no overflow, screenshot 09. Continue → prep wave 13 endless
    (overlay path preview/no tool, title hidden, telemetry WG-13/WG-13E/HOLD/PREP,
    scaled count 60–70), screenshot 10; Enter → wave 13 endless combat (enemies/dock,
    runtime total matches preview and entries === total, combat telemetry TRACK /
    WG-13 / WG-13E / CMBT / LIVE / numeric RNG), screenshot 11. Fresh reload at
    1280×720: title visible/continue, overlay `attractMode` empty, preview state while
    save retains wave 13 endless, save/clears/no overflow, rich showcase canvas,
    telemetry/feed non-blocking, screenshot 12; all stages checked for page overflow
    (`scrollWidth/scrollHeight <= innerWidth/innerHeight + 1`).
13. Final assertions: zero console errors / exceptions / browser error logs, and every
    screenshot exists, is > 10 KB and has the expected PNG dimensions.

## What `check-prod-globals.mjs` verifies (17 checks)

Serves the existing production `dist/` (`npm.cmd run build` first) and checks:

- **Debug/dev global gate**: plain URL, `?e2e=0`, `?e2e`, `?e2e=true` and `?e2e=1` all
  have `window.__afterheatApp === undefined` and `window.__afterheatDebug === undefined`
  (including no own properties) while the production app still boots the title screen,
  shows `#btn-title-new` and has a sized `#game-canvas`.
- **Relative asset base**: the production module script `src` starts with `./assets/`.
- **Concept title UI (no debug API)**: on the plain URL, `#title-screen`,
  `#btn-title-new`, `#btn-title-settings` and `#btn-title-help` are visible;
  `.feed-frame` and `.feed-fx` exist; `.telemetry` exists in the DOM (CSS-hidden on the
  title screen as designed); all three decorative layers are `aria-hidden="true"` with
  computed `pointer-events:none`; `#title-heading` contains `잔열` and `AFTERHEAT`;
  `#btn-title-new` is also confirmed via a DOM snapshot.
- **Showcase canvas**: samples `#game-canvas` pixels without any debug hook — opaque
  alpha coverage, 1280×720 CSS size, luminance variance > 150, bright coverage
  (luminance ≥ 120) > 3% spread across ≥ 20 of 48 grid cells, and > 40 distinct tones.
- **Console health**: zero console errors / exceptions / browser error logs across all
  navigations. The final summary prints `PROD GATE RESULT: N passed, M failed` and
  `result: PASS|FAIL`; exit code 0 only when all checks pass and console errors = 0.

## What `run-keyboard-e2e.mjs` verifies (109 checks: FB-20..23 / R3-02..05 + concept integration)

Uses `pressKeyFocused` (real CDP `Input.dispatchKeyEvent` without blurring the focused
element; Enter is sent as `keyDown` with text `\r` so buttons activate natively). Focus
targets use the stable redesign ids plus `data-action`/`data-tool`/`data-ability` and
ARIA attributes:

- **Concept attract gate (`getOverlay`)**: on title, `attractMode === true` with empty
  gameplay overlay fields (`activeTool`, `activeAbility`, `hoverCell`, `pointerWorld`,
  `selected`, `pathPreview` null; `validCells` empty; `showPathPreview === false`; boolean
  effects); after starting a run it is `false`; while the pause modal is open and after
  resuming it stays `false`; after pause → confirm-quit → title it returns to `true` with
  empty gameplay fields (endless wave 13 save retained, focus back on
  `#btn-title-continue`).
- **Decorative telemetry / feed layers**: `.telemetry`, `.feed-frame`, `.feed-fx` exist,
  have `aria-hidden="true"`, computed `pointer-events:none` on root and every descendant,
  zero focusable/tabindex descendants, `.focus()` is a no-op, and `.telemetry` is
  `display:none` on title. During prep `.telemetry` is visible with live readouts
  (`PT WG-01`, `CTRL PREP`, `CAM 02 // STBY`, `ALT 220`, `DP 100/100`, `LON 0/0`, `TIME
  hh:mm:ss`); `elementFromPoint` at all 6 telemetry block centers returns
  `#game-canvas`; a real CDP click on the telemetry corner delivers
  pointerdown/mousedown/click to `#game-canvas`, never focuses decoration and leaves prep
  state unchanged.
- **Tab traversal**: title Tab stops (3) are limited to `#btn-title-new`,
  `#btn-title-settings`, `#btn-title-help`; prep Tab stops (8) are limited to
  `#btn-pause`, `#btn-settings`, the 5 tool cards (barricade, pistol, mg, grenade, base)
  and `#btn-start-wave` — never decorative telemetry/feed elements or non-interactive
  nodes.
- **FB-20 / R3-02**: Tab reaches title new/settings/help, tutorial dismiss, all 5 prep
  tool cards (barricade, pistol, locked mg, locked grenade, base), base panel fortify
  upgrade + close, wave start, combat ability cards (overdrive, flare), speed, pause
  button, pause modal buttons (settings, quit-to-title, continue), confirm-quit buttons
  and victory/defeat overlay buttons. Enter/Space activate the focused button natively
  without being consumed as wave-start/pause/tool/ability hotkeys; locked tool cards show
  their lock toast; base fortify Lv1 purchase via Enter changes scrap 220 → 140 and core
  max HP 100 → 120 with no other side effects; focus stays on the button; global hotkeys
  still work when focus is on body/canvas; Escape cancels tools/targeting even when a
  button is focused.
- **FB-21 / R3-03 (App guard)**: with the title settings modal open, clicking the modal
  title then 10×Tab + 10×Shift+Tab keeps focus inside the dialog; background
  `newGame`/`help` clicks and a background focus+Enter attempt do not start a run or
  switch modals; modal close restores focus to `#btn-title-settings`; Space reopens
  settings and Escape closes it; pause modal → settings → Escape → pause → continue flows
  work; background tool/start-wave/base clicks behind a prep pause modal are ignored.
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
- **Console health**: zero console errors / exceptions / browser error logs collected.

## Output

- `run-e2e.mjs` writes PNG screenshots to `<os.tmpdir()>/afterheat-e2e` (on Windows
  usually `C:\Users\<user>\AppData\Local\Temp\afterheat-e2e`). Existing `*.png` files in
  that directory are removed at the start of a `run-e2e.mjs` run. The keyboard and
  production-gate scripts do not capture screenshots.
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
- Every check is logged as `ok` or `FAIL` with a running count. Final summaries:
  - `run-e2e.mjs`: `E2E SUMMARY` (checks total/passed/failed, console errors / exceptions,
    screenshot list with KB sizes and dimensions, failed checks and console error texts).
  - `run-keyboard-e2e.mjs`: `E2E-KB RESULT: N passed, M failed` plus failure details.
  - `check-prod-globals.mjs`: `PROD GATE RESULT: N passed, M failed` and
    `result: PASS|FAIL`.
- Exit code is `0` only when no check failed and no console error/exception was
  collected; otherwise `1`.
- If `run-e2e.mjs` aborts on a timeout/exception, it prints the current debug state
  (`screen`, `ui`, condensed `state`, save/meta) and collected console errors before
  exiting `1`; `run-keyboard-e2e.mjs` prints a shorter `[E2E-KB DIAG]` (href, active
  element, modal, paused, screen, phase, wave, hasDebug).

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
  `Input.dispatchKeyEvent`). In `run-e2e.mjs`, `pressKey()` blurs any focused element
  before a key press so `Enter`/`Space` cannot accidentally activate a previously
  clicked button; `run-keyboard-e2e.mjs` deliberately uses `pressKeyFocused()` (no blur)
  to verify native keyboard activation and focus behavior.
- Concept-redesign coverage is split across all three harnesses: `run-e2e.mjs` verifies
  the full title showcase/animation, `getOverlay().attractMode` transitions, live
  telemetry readouts, feed-frame/telemetry non-blocking behavior, new wave counts/pacing,
  natural wave 1 clear, and mid-combat reload rollback; `run-keyboard-e2e.mjs` verifies
  overlay/focus/hit-test integration; and `check-prod-globals.mjs` verifies the production
  title UI/showcase without any debug hook. Lower-level rendering coverage (attract horde
  density, reticle, grain) lives in the team-owned render/ui suites.
