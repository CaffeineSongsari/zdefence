# R3 independent QA — UI/UX · accessibility · controls (Rounds 1–4)

Read-only verification of the product code (nothing in `src/`, `index.html`, `package.json` is modified).
Zero new dependencies: scripts use Node built-ins and the existing dependency-free `tests/e2e/cdp.mjs` helpers.

## Scripts

| File | Purpose |
|---|---|
| `harness.mjs` | Starts the current sources through a QA-only Vite config (`vite.qa.config.mjs`, HMR/watch disabled so concurrent team edits cannot reload the page mid-audit), launches headless Chrome via CDP, and adds real key/Tab/touch helpers (`keyDown` with text for Enter, no forced blur) on top of `E2EPage`. |
| `audit.mjs` | **Round 4 independent audit (FB-19..26 retained + FB-27/R3-09 re-verification) + regressions.** Verifies: tutorial right-placement/auto-collapse/restore and 6-viewport rectangle checks; real focused-Enter/Space native activation without blur (tutorial buttons, tools, base, start wave, abilities, Esc); all 5 modals + victory/defeat focus traps, container focus, `inert`, background focus/click attempts, opener restore, actionGuard boundaries; victory/defeat hotkey isolation and overlay activation; flare invalid-target toast/bounds; contrast of `--text-faint`; `aria-disabled` click-to-toast + state invariants; **FB-27 formal checks (6)**: 800×600 wave 4–12 chips (wave12 389/389, 5/5), 701/720/768/800/900/1000/1023 × waves 1–12 boundary sweep, 640×480 combat default + stress (scrap 9,999 / best W12) row fit, 640×480 base-open dedicated toast band for 1 toast / accumulated 1→4 toasts / rich 3-track Lv1 panel (stack & every toast ↔ base panel and all topbar info/controls overlap 0; all `.toast__text` `scrollWidth≤clientWidth` with no ellipsis/clip; 5 base buttons 40px, inside panel, hit-testable and actually clickable; `.track-card__line` clamp none & no clipping; canvas click passes through band; topbar pause/settings clickable); **640 regression checks**: board safe area between 64px topbar and 111px dock, Q/E/Esc/Space-pause gate, pause-modal click-anchor/Tab trap/opener restore; existing regressions (Esc priority, FB-07 gate, slider DOM identity, settings/reduced-motion, save/continue/confirm, first-wave tutorial persistence, pointer-events, focus ring, DOM stability, touch). The old Round-3 `withinTopbar` positive expectation and R3-09 occlusion regression were removed with the new layout. |
| `truth-table.mjs` | In-browser truth table importing the real UI modules (`Hud`, `Feedback`, `format`, `Game`, `waves`) in a synthetic container. **171 checks** (Round 2 replaced the 18 old `button.disabled === true` expectations for FB-26 with stricter `aria-disabled="true"` + native enabled + focusable + matching `UIAction` emission + 1 no-native-disabled sweep; unchanged in Rounds 3–4). |
| `vite.qa.config.mjs` | QA-only Vite config (root=repo, HMR/watch off). |

## Run

```powershell
node tests/qa/r3/audit.mjs
node tests/qa/r3/truth-table.mjs

# asset run (writes PNGs + r3-audit-summary.json; report assets are JPEG conversions)
node tests/qa/r3/audit.mjs --out <dir> --keep
```

`audit.mjs` prints `R3_AUDIT checks=<passed>/<total> regressions_observed=<n>/<total>`.
- `checks` are acceptance/regression checks expected to pass (Round 4: **77/77** — 70 retained from Round 2 + 7 Round 3/4 FB-27/640 checks).
- `regressions` are observed defects kept as evidence. **Round 4: 0/0** — the Round 3 R3-09 topbar-occlusion regression is fixed by the dedicated toast band and the regression was removed; FB-27 is `VERIFIED`.
- Exit code is 0 only when every check passes and every listed regression is still observed; it is 1 if a check fails or a listed regression is no longer reproduced (then update the script/report).

## Notes / limits

- `audit.mjs` uses `window.__afterheatDebug` (DEV/`?e2e=1`) only for read snapshots and the explicit scenario hooks `setBaseHp`, `setPrepWave`, `skipCombatWave`; valid-save fixtures are created with the real `Game`/`toSave` API and loaded via `계속하기` (no live debug state mutation). Scenarios that combine keyboard/mouse use real CDP events.
- Headless Chrome only; no real screen reader (NVDA/VoiceOver), no physical touch device, no audio output (R4 covers audio/build/E2E). 800×600/640×480 remain auxiliary widths below the primary 1280×720+ target; all currently verified items pass at these widths.
- **Round 4 snapshot**: 2026-12-18 21:48–22:07 KST. Only `src/styles.css` changed for FB-27 (2026-12-18 21:48:26, dedicated 640 base-open toast band + compact no-clamp base panel); `src/ui/dock.ts` kept the Round 3 `data-panel` change (21:15:32), other product files kept their earlier mtimes. R3 did not modify product code.
- Independent test runs (Round 4): `node tests/qa/r3/truth-table.mjs` 171/171; `npx.cmd vitest run tests/ui tests/integration --reporter=dot` 11 files 314/314; `npm.cmd run typecheck` passed.
- Browser matrix (Round 4): 1920×1080, 1366×768, 1280×720, 1024×768, 800×600, 640×480 plus 701/720/768/800/900/1000/1023 widths × waves 1–12; 640 base+toast 1/4/rich real clicks; real keyboard/Tab. Screenshots and full check details in `docs/reviews/round-1/assets/r3-r4-audit-summary.json` and `r3-r4-fb27-*.jpg`.
- Earlier rounds: Round 2 executed against 2026-12-18 20:40–21:07 KST; sample tests then included `tests/game/economy.test.ts` + `tests/audio/{core,mixHeadroom}.test.ts` 61/61 passed. Round 3 (21:15–21:41 KST) re-verified 800/640 combat/panel and found the relocated toast covering topbar info, leading to `REOPENED`; see `docs/reviews/round-1/R3.md` and `r3-r3-audit-summary.json`.
