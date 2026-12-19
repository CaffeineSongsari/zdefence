# R3 independent QA — UI/UX · accessibility · controls (Rounds 1–4 + Concept redesign round)

Read-only verification of the product code (nothing in `src/`, `index.html`, `package.json` is modified).
Zero new dependencies: scripts use Node built-ins and the existing dependency-free `tests/e2e/cdp.mjs` helpers.

## Scripts

| File | Purpose |
|---|---|
| `harness.mjs` | Starts the current sources through a QA-only Vite config (`vite.qa.config.mjs`, HMR/watch disabled so concurrent team edits cannot reload the page mid-audit), launches headless Chrome via CDP, and adds real key/Tab/touch helpers (`keyDown` with text for Enter, no forced blur) on top of `E2EPage`. |
| `audit.mjs` | **Concept redesign audit + Round 2 re-verification (FB-28/FB-29/FB-34/FB-32 UI) + retained FB-19..27 regressions.** 87 checks: all Round 2–4 checks updated to the new theme (FB-25 concept contrast/tokens, 13-entity wave1 banner, `--focus #f2f0ec` ring, telemetry-clock-aware DOM stability); concept checks: title layout/buttons/hit/attractMode/telemetry-hidden at 6 viewports; feed frame/fx `aria-hidden`/`pointer-events:none`, 14px letterbox bars, corners 20×12 inset 1px inside bars, bar/corner↔button overlap 0 across title/tutorial/prep at 6 viewports; telemetry DOM live values, hide rules (title/modal/defeat/≤900, height≤660 mid, base/selection lower+mid), canvas click-through, no canvas duplicate, `#tm-time`-only idle mutations; **FB-28/FB-34**: 1024/1040/1100/1200 show only 4 blocks (lm/rm none), bl y607–616 clear of hint y622–653, tutorial/hint/topbar/dock/base overlaps 0, 1024 staged base bbox overlap 0, 1280/1366/1920 keep 6 blocks, 800/640 hidden; **FB-32 UI**: title block ≤320px, menu/meta ≤300px, scrim 520px, title 148/99.84/94.2/60.8px at 1920/1280/1024/640, buttons ≥40px & hit, overflow 0, Tab order (no save / with save); W12 64 / endless W13 60 notation; non-color cues; 6-viewport layout matrix; FB-19..27/FB-07/FB-21/touch regressions. Round 2 fixed both previous findings → regressions 0/0. |
| `truth-table.mjs` | In-browser truth table importing real UI modules (`Hud`, `Feedback`, `format`, `Game`, `waves`). **173 checks**: concept wave totals added (campaign W1 13, W4 27, W8 54, W12 64; endless 13=60, 16=69, 18=70; W12 maimed 16); UI expectations updated to W1 13 / `처치 0 / 13` / `3/13` (aria 23, width 23.1). FB-26 18 aria-disabled checks + sweep retained. |
| `vite.qa.config.mjs` | QA-only Vite config (root=repo, HMR/watch off). |

## Run

```powershell
node tests/qa/r3/audit.mjs
node tests/qa/r3/truth-table.mjs

# asset run (writes PNGs + r3-audit-summary.json; report assets are JPEG conversions)
node tests/qa/r3/audit.mjs --out <dir> --keep
```

`audit.mjs` prints `R3_AUDIT checks=<passed>/<total> regressions_observed=<n>/<total>`.
- **Concept round 2 (latest)**: `checks=87/87`, `regressions_observed=0/0` (Round 1 was 83/83 with `R3-C01`/`R3-C02` observed; both fixed → FB-28/FB-29 VERIFIED). Exit code is 1 if any check fails or a listed regression is no longer observed.
- **Truth table**: `TRUTH {"total":173,"passed":173,"failed":0}`.
- Round 1–4 results are preserved in `docs/reviews/round-1/R3.md` (Round 4: 77/77, 0/0; FB-27 VERIFIED). The concept round report is `docs/reviews/concept-round/R3.md` (Round 1 findings + Round 2 re-verification section).

## Notes / limits

- `audit.mjs` uses `window.__afterheatDebug` (DEV/`?e2e=1`) only for read snapshots and explicit scenario hooks (`setBaseHp`, `setPrepWave`, `skipCombatWave`); valid-save fixtures are created with the real `Game`/`toSave` API and loaded via `계속하기` (no live debug state mutation). Keyboard/mouse scenarios use real CDP events.
- Concept round snapshots: Round 1 = 2026-12-19 11:14–11:38 KST; Round 2 = 2026-12-19 19:16–19:35 KST (UI fix `concept-base.css` 11:52, `overlays.ts` 11:50, `tests/ui/concept-layout.test.ts` 11:53). R3 modified only `tests/qa/r3/**`, `docs/reviews/concept-round/R3.md`, and `docs/reviews/concept-round/assets/**`; product code and `docs/FEEDBACK.md` untouched.
- Independent test runs (Round 2): `npx.cmd vitest run tests/ui tests/integration --reporter=dot` → 13 files 341/341 (`tests/ui` 170/170 incl. new `concept-layout.test.ts`, `tests/integration` 171/171); `npm.cmd run typecheck` → 0 errors.
- Headless Chrome only; no real screen reader, physical touch device, or audio listening. Canvas reticle/showcase/character visual fidelity & performance and FB-32 final verdict are R2-owned; R3 checks title/HUD/telemetry/frame readability, overlap, hit-testing, accessibility, controls, and 6-viewport layout.
- Evidence: Round 1 `docs/reviews/concept-round/assets/` (`r3-concept-audit-summary.json`, `concept-*.jpg`, `r3-c01-*.jpg`, `r3-c02-*.jpg`); Round 2 `assets/round2/r3-concept-r2-audit-summary.json` and `concept-*.jpg`.
