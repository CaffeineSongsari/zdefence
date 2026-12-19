#!/usr/bin/env node
/**
 * AFTERHEAT — keyboard/focus/overlay regression E2E (FB-20..23 / R3-02..05)
 * plus concept-redesign integration checks (attractMode gate, decorative
 * telemetry/feed overlays, title/prep Tab traversal).
 *
 * Uses real CDP key events WITHOUT blurring the focused element to verify that
 * focused buttons activate natively with Enter/Space, background actions are
 * blocked while modals/overlays own the screen, victory/defeat hotkeys are
 * ignored, and invalid flare targets show a toast while keeping targeting.
 *
 * Usage (from repo root):
 *   node tests/e2e/run-keyboard-e2e.mjs
 *   node tests/e2e/run-keyboard-e2e.mjs --url http://127.0.0.1:<port>/
 *
 * Without --url it builds an E2E-mode bundle (`vite build --mode e2e`) into a
 * temp directory and serves it with `vite preview --outDir <tmp>` (never touches
 * the production `dist/`). See tests/e2e/README.md.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CdpClient,
  E2EPage,
  delay,
  findPageTarget,
  getFreePort,
  killProcessTree,
  launchBrowser,
  removeDirBestEffort,
  safeJson,
} from './cdp.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const D = 'window.__afterheatDebug';

/* ------------------------------------------------------------------ */
/* Bookkeeping                                                         */
/* ------------------------------------------------------------------ */

let passed = 0;
let failed = 0;
let sectionName = 'setup';
const failures = [];

function section(title) {
  sectionName = title;
  console.log(`\n== ${title} ==`);
}
function check(name, condition, detail) {
  if (condition) {
    passed += 1;
    console.log(`  ok   ${name}`);
    return true;
  }
  failed += 1;
  failures.push({ section: sectionName, name, detail });
  console.log(`  FAIL ${name}${detail !== undefined ? ` :: ${safeJson(detail, 600)}` : ''}`);
  return false;
}

/* ------------------------------------------------------------------ */
/* E2E-mode build + preview server (same gate as run-e2e.mjs)          */
/* ------------------------------------------------------------------ */

function resolveViteBin(cwd) {
  const viteBin = path.join(cwd, 'node_modules', 'vite', 'bin', 'vite.js');
  if (!fs.existsSync(viteBin)) throw new Error(`Vite is not installed at ${viteBin}`);
  return viteBin;
}

async function buildE2eBundle(cwd, outDir) {
  const viteBin = resolveViteBin(cwd);
  await new Promise((resolve, reject) => {
    const proc = spawn(
      process.execPath,
      [viteBin, 'build', '--mode', 'e2e', '--outDir', outDir, '--emptyOutDir', '--logLevel', 'warn'],
      { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );
    let output = '';
    const onData = (chunk) => { output = (output + String(chunk)).slice(-4000); };
    proc.stdout?.on('data', onData);
    proc.stderr?.on('data', onData);
    proc.on('error', (err) => reject(new Error(`vite build --mode e2e failed to start: ${err.message}`)));
    proc.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`vite build --mode e2e failed (exit ${code}).\n${output}`));
    });
  });
  if (!fs.existsSync(path.join(outDir, 'index.html'))) {
    throw new Error(`vite build --mode e2e produced no index.html in ${outDir}`);
  }
}

async function startPreviewServer(cwd, outDir) {
  if (!fs.existsSync(path.join(outDir, 'index.html'))) {
    throw new Error(`E2E bundle index.html is missing at ${outDir}`);
  }
  const viteBin = resolveViteBin(cwd);
  const port = await getFreePort();
  const proc = spawn(
    process.execPath,
    [viteBin, 'preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort', '--outDir', outDir],
    { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  let output = '';
  const onData = (chunk) => { output = (output + String(chunk)).slice(-4000); };
  proc.stdout?.on('data', onData);
  proc.stderr?.on('data', onData);
  let exited = false;
  proc.on('exit', () => { exited = true; });
  const url = `http://127.0.0.1:${port}/`;
  const deadline = Date.now() + 25000;
  for (;;) {
    if (exited) throw new Error(`vite preview exited early.\n${output}`);
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (res.status === 200) {
        await res.arrayBuffer().catch(() => {});
        return { proc, url };
      }
    } catch {
      // not ready yet
    }
    if (Date.now() >= deadline) {
      killProcessTree(proc);
      throw new Error(`vite preview did not become ready at ${url} within 25s.\n${output}`);
    }
    await delay(150);
  }
}

function parseArgs(argv) {
  const args = { url: null, outDir: process.env.E2E_OUT_DIR ? path.resolve(process.env.E2E_OUT_DIR) : path.join(os.tmpdir(), 'afterheat-e2e') };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--url') { args.url = argv[i + 1]; i += 1; if (!args.url) throw new Error('--url requires a value'); }
    else if (arg.startsWith('--url=')) { args.url = arg.slice('--url='.length); if (!args.url) throw new Error('--url requires a value'); }
    else if (arg === '--out') { args.outDir = path.resolve(argv[i + 1] || ''); i += 1; }
    else if (arg.startsWith('--out=')) { args.outDir = path.resolve(arg.slice('--out='.length)); }
    else if (arg === '-h' || arg === '--help') { console.log('Usage: node tests/e2e/run-keyboard-e2e.mjs [--url <url>] [--out <dir>]'); process.exit(0); }
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return args;
}

/* ------------------------------------------------------------------ */
/* Page helpers                                                        */
/* ------------------------------------------------------------------ */

const KEY = {
  Enter: ['Enter', 'Enter', 13],
  Space: [' ', 'Space', 32],
  Escape: ['Escape', 'Escape', 27],
  E: ['e', 'KeyE', 69],
  Q: ['q', 'KeyQ', 81],
  F: ['f', 'KeyF', 70],
  Digit1: ['1', 'Digit1', 49],
  Digit5: ['5', 'Digit5', 53],
};
const press = (p, name) => p.pressKeyFocused(...KEY[name]);

const matches = (p, selector) =>
  p.evaluate(`(() => { const el = document.activeElement; return !!el && typeof el.matches === 'function' && el.matches(${JSON.stringify(selector)}); })()`);

const activeInfo = (p) =>
  p.evaluate(`(() => {
    const el = document.activeElement;
    if (!el) return { tag: null, id: null, text: '' };
    const attr = (n) => (el.getAttribute ? el.getAttribute(n) : null);
    return {
      tag: el.tagName || null,
      id: el.id || null,
      action: attr('data-action'),
      tool: attr('data-tool'),
      ability: attr('data-ability'),
      cls: typeof el.className === 'string' ? el.className : '',
      text: ((el.textContent || '').trim().replace(/\\s+/g, ' ')).slice(0, 70),
      inModal: !!(el.closest && el.closest('#modal-layer')),
      inEnd: !!(el.closest && el.closest('#end-overlay')),
      inTitle: !!(el.closest && el.closest('#title-screen')),
      inDeco: !!(el.closest && el.closest('.telemetry, .feed-frame, .feed-fx')),
    };
  })()`);

async function blurActive(p) {
  await p.evaluate(`(() => { const el = document.activeElement; if (el && el !== document.body && typeof el.blur === 'function') el.blur(); return true; })()`);
}

/**
 * Tab from the current focus (or from body when reset=true) until `selector`
 * is the active element. Falls back to programmatic focus only if Tab cannot
 * reach the element (reported via viaTab=false).
 */
async function focusByTab(p, selector, { reset = true, max = 90, shift = false } = {}) {
  if (reset) await blurActive(p);
  for (let i = 0; i <= max; i += 1) {
    if (await matches(p, selector)) return { ok: true, viaTab: true, tabs: i };
    if (i === max) break;
    await p.pressKeyFocused('Tab', 'Tab', 9, shift ? 8 : 0);
  }
  const focused = await p.evaluateFn((sel) => {
    const el = document.querySelector(sel);
    if (!el || typeof el.focus !== 'function') return false;
    el.focus();
    return document.activeElement === el;
  }, selector);
  return { ok: focused && (await matches(p, selector)), viaTab: false, tabs: max };
}

const uiOf = (p) => p.evaluate(`(() => { const u = ${D}.getUi(); return { screen: u.screen, paused: u.paused, speed: u.speed, activeTool: u.activeTool, activeAbility: u.activeAbility, selected: u.selected, basePanelOpen: u.basePanelOpen, modal: u.modal, hasSave: u.hasSave, meta: u.meta, tutorialVisible: u.tutorialVisible }; })()`);
const stateOf = (p) => p.evaluate(`${D}.getState()`);
const toastTexts = (p) => p.evaluate(`Array.from(document.querySelectorAll('#toast-stack .toast')).map((el) => (el.querySelector('.toast__text') || el).textContent.trim())`);
const overlayOf = (p) => p.evaluate(`${D}.getOverlay()`);

/** Attract/title overlay must be true with no gameplay overlay fields; playing must be false. */
function overlayMatches(ov, attract) {
  if (!ov || ov.attractMode !== attract) return false;
  const fx = ov.effects;
  if (!fx || typeof fx.grain !== 'boolean' || typeof fx.shake !== 'boolean' || typeof fx.reducedMotion !== 'boolean') {
    return false;
  }
  if (!attract) return true;
  return (
    ov.activeTool === null &&
    ov.activeAbility === null &&
    ov.hoverCell === null &&
    ov.pointerWorld === null &&
    ov.selected === null &&
    Array.isArray(ov.validCells) &&
    ov.validCells.length === 0 &&
    ov.pathPreview === null &&
    ov.showPathPreview === false
  );
}

/**
 * Tab from body for `steps` presses, collecting the active element each time.
 * Verifies decorative telemetry/feed layers do not appear in the tab order.
 */
async function tabWalk(p, steps) {
  await blurActive(p);
  const stops = [];
  for (let i = 0; i < steps; i += 1) {
    await p.pressKeyFocused('Tab', 'Tab', 9, 0);
    stops.push(await activeInfo(p));
  }
  return stops;
}

/** Audit the decorative pod-feed layers (.telemetry, .feed-frame, .feed-fx). */
const decoAudit = (p) =>
  p.evaluate(`(() => {
    const canvas = document.querySelector('#game-canvas');
    const root = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return { exists: false };
      const cs = getComputedStyle(el);
      const all = [el, ...Array.from(el.querySelectorAll('*'))];
      const badPe = all.filter((node) => getComputedStyle(node).pointerEvents !== 'none').length;
      const focusables = el.querySelectorAll('button, a[href], input, select, textarea, [tabindex], [contenteditable="true"]').length;
      const before = document.activeElement;
      if (typeof el.focus === 'function') el.focus();
      const tookFocus = document.activeElement === el;
      if (tookFocus && typeof el.blur === 'function') el.blur();
      else if (before !== document.activeElement && typeof before.focus === 'function') before.focus();
      return {
        exists: true,
        ariaHidden: el.getAttribute('aria-hidden'),
        display: cs.display,
        visibility: cs.visibility,
        pointerNoneAll: badPe === 0,
        badPe,
        elements: all.length,
        focusables,
        tabIndex: el.tabIndex,
        tookFocus,
      };
    };
    const out = {
      telemetry: root('.telemetry'),
      'feed-frame': root('.feed-frame'),
      'feed-fx': root('.feed-fx'),
    };
    const telemetry = document.querySelector('.telemetry');
    out.values = {};
    out.points = [];
    if (telemetry) {
      const val = (sel) => {
        const el = telemetry.querySelector(sel);
        return el ? (el.textContent || '').trim() : null;
      };
      out.values = {
        nav: val('#tm-nav'),
        pt: val('#tm-pt'),
        ctrl: val('#tm-ctrl'),
        cam: val('#tm-cam'),
        lon: val('#tm-lon'),
        dp: val('#tm-dp'),
        alt: val('#tm-alt'),
        time: val('#tm-time'),
        rng: val('#tm-rng'),
      };
      out.points = Array.from(telemetry.querySelectorAll('.telemetry__block')).map((block) => {
        const r = block.getBoundingClientRect();
        const x = Math.round(r.left + r.width / 2);
        const y = Math.round(r.top + r.height / 2);
        const hit = document.elementFromPoint(x, y);
        const m = /telemetry__block--([a-z]+)/.exec(block.className);
        return {
          block: m ? m[1] : '?',
          pt: { x, y },
          rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
          insideViewport: r.width > 0 && r.height > 0 && x > 0 && y > 0 && x < window.innerWidth && y < window.innerHeight,
          hitId: hit ? hit.id || null : null,
          hitTag: hit ? hit.tagName || null : null,
          hitCanvas: hit === canvas,
        };
      });
    }
    return out;
  })()`);

/* ------------------------------------------------------------------ */
/* Scenario                                                            */
/* ------------------------------------------------------------------ */

async function runScenario(p) {
  /* ---------------------------- boot ---------------------------- */
  section('K0. Boot (E2E-mode bundle) + title attract overlay');
  await p.waitFor(`!!${D} && ${D}.getScreen() === 'title'`, 10000, 'debug API + title');
  await p.waitVisible('#title-screen', 6000);
  await p.nextFrames(3);

  // Concept redesign: title renders the attract/showcase overlay, not gameplay overlays.
  const titleOverlay = await overlayOf(p);
  check('title: debug getOverlay() has attractMode === true and empty gameplay overlay fields', overlayMatches(titleOverlay, true), titleOverlay);

  const titleDeco = await decoAudit(p);
  const decoKeys = ['telemetry', 'feed-frame', 'feed-fx'];
  check(
    'title: decorative .telemetry/.feed-frame/.feed-fx exist with aria-hidden="true" and pointer-events:none on root + descendants',
    decoKeys.every((k) => titleDeco[k].exists && titleDeco[k].ariaHidden === 'true' && titleDeco[k].pointerNoneAll),
    titleDeco,
  );
  check(
    'title: decorative overlays have no focusable/tabindex descendants, .focus() is a no-op, and .telemetry is CSS-hidden on title',
    decoKeys.every((k) => titleDeco[k].focusables === 0 && titleDeco[k].tabIndex < 0 && titleDeco[k].tookFocus === false) &&
      titleDeco.telemetry.display === 'none',
    { telemetry: titleDeco.telemetry, feedFrame: titleDeco['feed-frame'], feedFx: titleDeco['feed-fx'] },
  );

  /* ---------------------- FB-20 + FB-21 title ---------------------- */
  section('K1. Title: focused button activation (Enter/Space) + modal background guard');
  const titleTabs = await tabWalk(p, 3);
  check(
    'title: Tab order reaches new/settings/help buttons only (never decorative telemetry/feed elements)',
    titleTabs.length === 3 &&
      titleTabs.every((s) => s.tag === 'BUTTON' && s.inTitle && !s.inDeco) &&
      ['btn-title-new', 'btn-title-settings', 'btn-title-help'].every((id) => titleTabs.some((s) => s.id === id)),
    titleTabs,
  );
  let f = await focusByTab(p, '#btn-title-settings');
  check('Tab reaches title settings button', f.ok && f.viaTab, f);
  await press(p, 'Enter');
  check('Enter on focused settings button opens settings modal natively', await p.waitFor(`${D}.getUi().modal === 'settings'`, 2000, 'settings modal').then(() => true, () => false));
  check('focus moves inside the settings dialog', await p.evaluate(`(() => { const el = document.activeElement; return !!el && !!el.closest('#modal-settings'); })()`));
  await p.evaluate(`document.querySelector('#btn-title-new').blur?.()`);

  // Click a non-focusable modal part (title): focus must stay trapped inside the dialog (UI focus trap/inert)
  // or at minimum never reach background controls for Tab/Shift+Tab.
  const modalTitlePt = await p.evaluate(`(() => { const el = document.querySelector('#modal-settings-title'); const r = el.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
  await p.clickPoint(modalTitlePt.x, modalTitlePt.y);
  const escapedFocus = [];
  for (let i = 0; i < 10; i += 1) {
    await p.pressKeyFocused('Tab', 'Tab', 9, 0);
    const info = await activeInfo(p);
    if (!info.inModal) escapedFocus.push({ dir: 'Tab', i, info });
  }
  for (let i = 0; i < 10; i += 1) {
    await p.pressKeyFocused('Tab', 'Tab', 9, 8);
    const info = await activeInfo(p);
    if (!info.inModal) escapedFocus.push({ dir: 'Shift+Tab', i, info });
  }
  check('after clicking modal title, 10x Tab + 10x Shift+Tab keep focus inside the settings dialog (no background escape)', escapedFocus.length === 0, escapedFocus.slice(0, 6));

  // Background actions must be ignored while the settings modal is open (App-level double defense).
  const bgModalBefore = await p.evaluate(`({ screen: ${D}.getScreen(), modal: ${D}.getUi().modal, hasSave: ${D}.getUi().hasSave })`);
  await p.evaluate(`document.querySelector('#btn-title-new').click()`);
  await p.nextFrames(3);
  const afterBgNew = await p.evaluate(`({ screen: ${D}.getScreen(), modal: ${D}.getUi().modal, hasSave: ${D}.getUi().hasSave, titleHidden: document.querySelector('#title-screen').hidden })`);
  check('background newGame click is ignored while title settings modal is open', afterBgNew.screen === 'title' && afterBgNew.modal === 'settings' && afterBgNew.titleHidden === false, { before: bgModalBefore, after: afterBgNew });

  await p.evaluate(`document.querySelector('#btn-title-help').click()`);
  await p.nextFrames(3);
  const afterBgHelp = await p.evaluate(`({ screen: ${D}.getScreen(), modal: ${D}.getUi().modal })`);
  check('background help/openModal action is ignored while settings modal is open', afterBgHelp.screen === 'title' && afterBgHelp.modal === 'settings', afterBgHelp);

  const bgFocusable = await p.evaluate(`(() => { const el = document.querySelector('#btn-title-new'); if (!el || !el.focus) return false; if (el.closest('[inert]')) return false; el.focus(); return document.activeElement === el; })()`);
  if (bgFocusable) {
    await press(p, 'Enter');
    await p.nextFrames(3);
  }
  const afterBgKey = await p.evaluate(`({ screen: ${D}.getScreen(), modal: ${D}.getUi().modal, hasSave: ${D}.getUi().hasSave })`);
  check('background newGame (focus+Enter if focusable, otherwise inert-blocked) cannot start a run behind the modal', afterBgKey.screen === 'title' && afterBgKey.modal === 'settings' && afterBgKey.hasSave === false, { bgFocusable, afterBgKey });

  // Close via native Enter on the modal footer close button (Tab-focused, no blur before activation).
  f = await focusByTab(p, '#modal-settings .modal__foot [data-action="close-modal"]', { reset: false, max: 40 });
  check('Tab reaches settings modal footer close button', f.ok, f);
  await press(p, 'Enter');
  check('Enter on focused modal close button closes the modal natively', await p.waitFor(`${D}.getUi().modal === null`, 2500, 'settings closed').then(() => true, () => false));
  const restored = await activeInfo(p);
  check('focus restored to title settings button after modal close', restored.id === 'btn-title-settings', restored);

  // Space on the focused title settings button re-opens settings; Escape closes it.
  if (await focusByTab(p, '#btn-title-settings', { max: 12 }).then((r) => r.ok)) {
    await press(p, 'Space');
    const opened = await p.waitFor(`${D}.getUi().modal === 'settings'`, 2000, 'settings reopened via Space').then(() => true, () => false);
    check('Space on focused title settings button opens modal natively', opened);
    await press(p, 'Escape');
    check('Escape closes the settings modal with focus on a button', await p.waitFor(`${D}.getUi().modal === null`, 2000, 'settings closed via Escape').then(() => true, () => false));
  } else {
    check('Space on focused title settings button opens modal natively', false, 'could not focus title settings button');
    check('Escape closes the settings modal with focus on a button', false, 'skipped');
  }

  /* ---------------------- FB-20 new game + tutorial ---------------------- */
  section('K2. New game + tutorial via focused Enter/Space');
  f = await focusByTab(p, '#btn-title-new');
  check('Tab reaches title new-game button', f.ok && f.viaTab, f);
  await press(p, 'Enter');
  check('Enter on focused new-game button starts prep wave 1 (no accidental wave start)', await p.waitFor(`(() => { const d = ${D}; const st = d.getState(); const ui = d.getUi(); return d.getScreen() === 'playing' && ui.screen === 'playing' && st.phase === 'prep' && st.wave === 1 && ui.paused === false; })()`, 5000, 'playing prep wave 1').then(() => true, () => false));
  await p.nextFrames(2);
  const ovAfterStart = await overlayOf(p);
  check('overlay.attractMode becomes false after starting a run (playing prep)', overlayMatches(ovAfterStart, false), ovAfterStart);
  let u = await uiOf(p);
  check('tutorial visible on first play', u.tutorialVisible === true);

  f = await focusByTab(p, '#tutorial-panel [data-action="dismiss-tutorial"]');
  check('Tab reaches tutorial dismiss button', f.ok && f.viaTab, f);
  await press(p, 'Space');
  check('Space on focused tutorial button dismisses tutorial natively (not pause)', await p.waitFor(`(() => { const ui = ${D}.getUi(); return ui.tutorialVisible === false && ui.meta.tutorialSeen === true && ui.paused === false; })()`, 2500, 'tutorial dismissed').then(() => true, () => false));
  u = await uiOf(p);
  check('dismissed tutorial stores tutorialSeen and keeps prep wave 1 unpaused', u.meta.tutorialSeen === true && u.paused === false && (await stateOf(p)).phase === 'prep', u);

  /* ---------------------- concept feed decorative overlays ---------------------- */
  section('K2b. Concept feed: decorative overlays, telemetry pass-through, prep Tab traversal');
  const prepDeco = await decoAudit(p);
  check(
    'playing prep: .telemetry/.feed-frame/.feed-fx keep aria-hidden, pointer-events:none (all descendants), and no focusable/tabindex descendants',
    decoKeys.every((k) => prepDeco[k].exists && prepDeco[k].ariaHidden === 'true' && prepDeco[k].pointerNoneAll && prepDeco[k].focusables === 0 && prepDeco[k].tabIndex < 0 && prepDeco[k].tookFocus === false),
    { telemetry: prepDeco.telemetry, feedFrame: prepDeco['feed-frame'], feedFx: prepDeco['feed-fx'] },
  );
  check(
    'playing prep: .telemetry is visible and shows live state readouts (PT WG-01, CTRL PREP, CAM 02 // STBY, ALT 220, DP 100/100, time hh:mm:ss)',
    prepDeco.telemetry.display !== 'none' &&
      prepDeco.telemetry.visibility === 'visible' &&
      prepDeco.values.pt === 'WG-01' &&
      prepDeco.values.ctrl === 'PREP' &&
      prepDeco.values.cam === '02 // STBY' &&
      prepDeco.values.alt === '220' &&
      prepDeco.values.dp === '100/100' &&
      prepDeco.values.lon === '0/0' &&
      /^\d\d:\d\d:\d\d$/.test(prepDeco.values.time || ''),
    prepDeco.values,
  );
  check(
    'telemetry blocks do not intercept hit-testing: elementFromPoint over all 6 blocks hits #game-canvas',
    prepDeco.points.length === 6 && prepDeco.points.every((pt) => pt.insideViewport && pt.hitCanvas),
    prepDeco.points,
  );

  const corner = prepDeco.points.find((pt) => pt.block === 'tl') || null;
  if (corner) {
    await p.evaluate(`(() => {
      window.__kbDecoHits = [];
      window.__kbDecoHandler = (ev) => {
        const t = ev.target;
        window.__kbDecoHits.push({
          type: ev.type,
          id: t && t.id ? t.id : null,
          tag: t && t.tagName ? t.tagName : null,
          inDeco: !!(t && t.closest && t.closest('.telemetry, .feed-frame, .feed-fx')),
        });
      };
      for (const type of ['pointerdown', 'mousedown', 'click']) window.addEventListener(type, window.__kbDecoHandler, true);
      return true;
    })()`);
    const prepClickSnap = `({ scrap: ${D}.getState().scrap, phase: ${D}.getState().phase, wave: ${D}.getState().wave, barricades: ${D}.getState().barricades.length, towers: ${D}.getState().towers.length, activeTool: ${D}.getUi().activeTool, basePanelOpen: ${D}.getUi().basePanelOpen, selected: ${D}.getUi().selected, paused: ${D}.getUi().paused })`;
    const prepBeforeClick = await p.evaluate(prepClickSnap);
    await p.clickPoint(corner.pt.x, corner.pt.y);
    const clickProbe = await p.evaluate(`(() => {
      for (const type of ['pointerdown', 'mousedown', 'click']) window.removeEventListener(type, window.__kbDecoHandler, true);
      const hits = window.__kbDecoHits || [];
      delete window.__kbDecoHandler;
      delete window.__kbDecoHits;
      const el = document.activeElement;
      return {
        hits,
        activeInDeco: !!(el && el.closest && el.closest('.telemetry, .feed-frame, .feed-fx')),
      };
    })()`);
    const prepAfterClick = await p.evaluate(prepClickSnap);
    check(
      'real click on the telemetry corner reaches #game-canvas (pointerdown/mousedown/click), never focuses decoration, and changes no prep state',
      clickProbe.hits.some((h) => h.type === 'pointerdown') &&
        clickProbe.hits.some((h) => h.type === 'click') &&
        clickProbe.hits.every((h) => h.id === 'game-canvas' && h.tag === 'CANVAS' && h.inDeco === false) &&
        clickProbe.activeInDeco === false &&
        JSON.stringify(prepBeforeClick) === JSON.stringify(prepAfterClick),
      { corner, hits: clickProbe.hits, activeInDeco: clickProbe.activeInDeco, before: prepBeforeClick, after: prepAfterClick },
    );
  } else {
    check(
      'real click on the telemetry corner reaches #game-canvas (pointerdown/mousedown/click), never focuses decoration, and changes no prep state',
      false,
      'no telemetry corner point found',
    );
  }

  const prepTabs = await tabWalk(p, 8);
  check(
    'prep: Tab traversal stops only on intended controls (pause/settings -> 5 tool cards -> start wave), never telemetry/feed elements',
    prepTabs.length === 8 &&
      prepTabs.every((s) => s.tag === 'BUTTON' && !s.inDeco) &&
      ['btn-pause', 'btn-settings', 'btn-start-wave'].every((id) => prepTabs.some((s) => s.id === id)) &&
      ['barricade', 'pistol', 'mg', 'grenade'].every((tool) => prepTabs.some((s) => s.tool === tool)) &&
      prepTabs.some((s) => s.action === 'base'),
    prepTabs,
  );
  await blurActive(p);

  /* ---------------------- FB-20 prep tools 5 + base ---------------------- */
  section('K3. Prep: tool cards (5) + base panel + start wave via focused Enter/Space');
  // Barricade tool: Enter selects, Enter toggles off, Space selects, Escape cancels while focused.
  f = await focusByTab(p, '.tool-card[data-tool="barricade"]');
  check('Tab reaches barricade tool card', f.ok && f.viaTab, f);
  await press(p, 'Enter');
  check('Enter on focused barricade card selects tool (not start wave)', await p.waitFor(`${D}.getUi().activeTool === 'barricade' && ${D}.getUi().paused === false && ${D}.getState().phase === 'prep'`, 2000, 'barricade tool via Enter').then(() => true, () => false));
  check('focus stays on barricade card after native activation', await matches(p, '.tool-card[data-tool="barricade"]'));
  await press(p, 'Enter');
  check('Enter again on focused barricade card toggles tool off', await p.waitFor(`${D}.getUi().activeTool === null`, 2000, 'barricade toggled off').then(() => true, () => false));
  await press(p, 'Space');
  check('Space on focused barricade card selects tool (not pause)', await p.waitFor(`${D}.getUi().activeTool === 'barricade' && ${D}.getUi().paused === false`, 2000, 'barricade tool via Space').then(() => true, () => false));
  await press(p, 'Escape');
  check('Escape while focused on tool card cancels the tool', await p.waitFor(`${D}.getUi().activeTool === null`, 2000, 'tool cancelled via Escape').then(() => true, () => false));

  // Pistol tool via Enter.
  f = await focusByTab(p, '.tool-card[data-tool="pistol"]');
  check('Tab reaches pistol tool card', f.ok && f.viaTab, f);
  await press(p, 'Enter');
  check('Enter on focused pistol card selects pistol tool', await p.waitFor(`${D}.getUi().activeTool === 'pistol' && ${D}.getState().phase === 'prep'`, 2000, 'pistol tool via Enter').then(() => true, () => false));
  await press(p, 'Escape');
  await p.waitFor(`${D}.getUi().activeTool === null`, 2000, 'pistol cancelled').catch(() => {});

  // MG tool (locked): native Enter fires the locked toast; nothing is selected/built.
  f = await focusByTab(p, '.tool-card[data-tool="mg"]');
  check('Tab reaches mg tool card', f.ok, f);
  const beforeMg = await p.evaluate(`({ scrap: ${D}.getState().scrap, activeTool: ${D}.getUi().activeTool, phase: ${D}.getState().phase })`);
  await press(p, 'Enter');
  await delay(120);
  const afterMg = await p.evaluate(`({ scrap: ${D}.getState().scrap, activeTool: ${D}.getUi().activeTool, phase: ${D}.getState().phase, toasts: Array.from(document.querySelectorAll('#toast-stack .toast')).map((e) => e.textContent.trim()) })`);
  check('Enter on focused locked mg card shows lock toast and changes nothing', afterMg.scrap === beforeMg.scrap && afterMg.activeTool === null && afterMg.phase === 'prep' && afterMg.toasts.some((t) => t.includes('무기고') && t.includes('Lv1')), { before: beforeMg, after: afterMg });

  // Grenade tool (locked): native Space fires the locked toast; nothing changes.
  f = await focusByTab(p, '.tool-card[data-tool="grenade"]');
  check('Tab reaches grenade tool card', f.ok, f);
  await press(p, 'Space');
  await delay(120);
  const afterGr = await p.evaluate(`({ scrap: ${D}.getState().scrap, activeTool: ${D}.getUi().activeTool, phase: ${D}.getState().phase, toasts: Array.from(document.querySelectorAll('#toast-stack .toast')).map((e) => e.textContent.trim()) })`);
  check('Space on focused locked grenade card shows lock toast and changes nothing', afterGr.scrap === 220 && afterGr.activeTool === null && afterGr.phase === 'prep' && afterGr.toasts.some((t) => t.includes('Lv2')), afterGr);

  // Base panel via Enter on base tool, close via Enter on focused base-close button.
  f = await focusByTab(p, '.tool-card--base');
  check('Tab reaches base-upgrade tool card', f.ok && f.viaTab, f);
  await press(p, 'Enter');
  check('Enter on focused base card opens base panel (not pause/wave)', await p.waitFor(`${D}.getUi().basePanelOpen === true && ${D}.getUi().paused === false && ${D}.getState().phase === 'prep'`, 2000, 'base panel open via Enter').then(() => true, () => false));
  check('focus stays on base card after opening panel', await matches(p, '.tool-card--base'));
  f = await focusByTab(p, '#base-panel .track-card[data-track="fortify"] [data-role="buy"]', { reset: false, max: 30 });
  check('Tab reaches fortify upgrade button in base panel', f.ok && f.viaTab, f);
  await press(p, 'Enter');
  check('Enter on focused fortify upgrade button buys Lv1 natively (scrap 220 -> 140, core 120/120)', await p.waitFor(`(() => { const st = ${D}.getState(); return st.base.levels.fortify === 1 && st.scrap === 140 && st.base.maxHp === 120 && st.base.hp === 120 && ${D}.getUi().basePanelOpen === true; })()`, 2000, 'fortify purchase').then(() => true, () => false));
  check('focus stays on fortify upgrade button after purchase', await matches(p, '#base-panel .track-card[data-track="fortify"] [data-role="buy"]'));
  f = await focusByTab(p, '#btn-base-close', { reset: false, max: 40 });
  check('Tab reaches base panel close button', f.ok, f);
  await press(p, 'Enter');
  check('Enter on focused base panel close button closes panel', await p.waitFor(`${D}.getUi().basePanelOpen === false`, 2000, 'base panel closed').then(() => true, () => false));

  const prepBeforeWave = await p.evaluate(`({ scrap: ${D}.getState().scrap, barr: ${D}.getState().barricades.length, towers: ${D}.getState().towers.length, phase: ${D}.getState().phase, wave: ${D}.getState().wave, paused: ${D}.getUi().paused, activeTool: ${D}.getUi().activeTool, fortify: ${D}.getState().base.levels.fortify, baseHp: ${D}.getState().base.hp, baseMaxHp: ${D}.getState().base.maxHp })`);
  check('keyboard exploration: only the intended fortify Lv1 purchase happened (scrap 140, core 120/120, no builds, prep wave 1, unpaused)', prepBeforeWave.scrap === 140 && prepBeforeWave.fortify === 1 && prepBeforeWave.baseHp === 120 && prepBeforeWave.baseMaxHp === 120 && prepBeforeWave.barr === 0 && prepBeforeWave.towers === 0 && prepBeforeWave.phase === 'prep' && prepBeforeWave.wave === 1 && prepBeforeWave.paused === false && prepBeforeWave.activeTool === null, prepBeforeWave);

  // Start wave via native Enter on the focused start button.
  f = await focusByTab(p, '#btn-start-wave');
  check('Tab reaches wave-start button', f.ok && f.viaTab, f);
  await press(p, 'Enter');
  check('Enter on focused wave-start button starts wave 1 combat', await p.waitFor(`(() => { const st = ${D}.getState(); return st.phase === 'combat' && st.wave === 1 && !!st.waveRuntime && st.waveRuntime.total > 0 && ${D}.getUi().paused === false; })()`, 3000, 'combat wave 1').then(() => true, () => false));

  /* ---------------------- FB-20 + FB-23 combat ---------------------- */
  section('K4. Combat: ability cards, speed, pause modal via focused keys; flare outside-board toast (FB-23)');
  f = await focusByTab(p, '[data-ability="overdrive"]');
  check('Tab reaches overdrive ability card in combat', f.ok && f.viaTab, f);
  await press(p, 'Enter');
  check('Enter on focused overdrive card activates overdrive natively', await p.waitFor(`(() => { const a = ${D}.getState().abilities; return a.overdriveTimer > 0 && a.cooldown.overdrive > 0; })()`, 2000, 'overdrive via Enter').then(() => true, () => false));
  check('focus stays on overdrive card and game stays unpaused', (await matches(p, '[data-ability="overdrive"]')) && (await uiOf(p)).paused === false);

  f = await focusByTab(p, '[data-ability="flare"]');
  check('Tab reaches flare ability card in combat', f.ok && f.viaTab, f);
  await press(p, 'Space');
  check('Space on focused flare card enters targeting natively (not pause)', await p.waitFor(`${D}.getUi().activeAbility === 'flare' && ${D}.getUi().paused === false`, 2000, 'flare targeting via Space').then(() => true, () => false));
  check('focus stays on flare card while targeting', await matches(p, '[data-ability="flare"]'));

  await press(p, 'Escape');
  check('Escape while focused on flare card cancels targeting', await p.waitFor(`${D}.getUi().activeAbility === null`, 2000, 'flare targeting cancelled via Escape').then(() => true, () => false));
  await press(p, 'Space');
  await p.waitFor(`${D}.getUi().activeAbility === 'flare'`, 2000, 'flare targeting re-armed');

  // FB-23: click an empty top-bar area (pointer passes through to the canvas, outside the board).
  const outsidePt = await p.evaluate(`(() => {
    for (let y = 18; y <= 62; y += 4) for (let x = 300; x <= 1080; x += 8) {
      const el = document.elementFromPoint(x, y);
      if (el && el.id === 'game-canvas') return { x, y };
    }
    return null;
  })()`);
  check('found an empty top-bar point that hits the canvas (outside board)', !!outsidePt, outsidePt);
  if (outsidePt) {
    await p.clickPoint(outsidePt.x, outsidePt.y);
    const toastShown = await p.waitFor(`Array.from(document.querySelectorAll('#toast-stack .toast')).some((el) => el.textContent.includes('섬광탄을 터뜨릴 지점을 지정하세요.'))`, 2500, 'invalid flare target toast').then(() => true, () => false);
    const afterOutside = await p.evaluate(`({ activeAbility: ${D}.getUi().activeAbility, flareCd: ${D}.getState().abilities.cooldown.flare, paused: ${D}.getUi().paused, toasts: Array.from(document.querySelectorAll('#toast-stack .toast')).map((e) => ({ text: e.textContent.trim(), tone: e.getAttribute('data-tone') })) })`);
    check('clicking outside the board during flare targeting shows the invalid-target error toast', toastShown && afterOutside.toasts.some((t) => t.text.includes('섬광탄을 터뜨릴 지점을 지정하세요.') && t.tone === 'error'), afterOutside.toasts);
    check('invalid flare click keeps targeting active and does not consume cooldown', afterOutside.activeAbility === 'flare' && afterOutside.flareCd === 0 && afterOutside.paused === false, afterOutside);
  } else {
    check('clicking outside the board during flare targeting shows the invalid-target error toast', false, 'no outside point');
    check('invalid flare click keeps targeting active and does not consume cooldown', false, 'no outside point');
  }
  // Valid board click fires and clears targeting.
  const flareTarget = await p.evaluate(`(() => {
    const d = ${D}; const st = d.getState(); const cells = [];
    for (const e of st.enemies) cells.push({ x: Math.floor(e.x), y: Math.floor(e.y) });
    cells.push({ x: 7, y: 5 }, { x: 6, y: 5 }, { x: 7, y: 4 });
    for (const c of cells) {
      const pt = d.findCellClient(c);
      if (pt && document.elementFromPoint(pt.x, pt.y)?.id === 'game-canvas') return { c, pt };
    }
    return null;
  })()`);
  check('found a valid board point for flare target', !!flareTarget, flareTarget);
  if (flareTarget) await p.clickPoint(flareTarget.pt.x, flareTarget.pt.y);
  const flareFired = await p.waitFor(`(() => { const ui = ${D}.getUi(); const st = ${D}.getState(); return st.abilities.cooldown.flare > 0 && ui.activeAbility === null; })()`, 3000, 'flare fired').then(() => true, () => false);
  check('valid board click fires flare and clears targeting', flareFired);

  // FB-26 cooperation probe: cooldown flare card clicked again. If the UI exposes it as
  // aria-disabled (instead of native disabled), the App must show a failure toast with no
  // state/cooldown/scrap changes; if still natively disabled, clicking must also change nothing.
  const flareCard = await p.dom('[data-ability="flare"]');
  const beforeCooldownClick = await p.evaluate(`({ cd: { ...${D}.getState().abilities.cooldown }, timer: ${D}.getState().abilities.overdriveTimer, scrap: ${D}.getState().scrap, towers: ${D}.getState().towers.length, barricades: ${D}.getState().barricades.length, toasts: Array.from(document.querySelectorAll('#toast-stack .toast')).map((e) => e.textContent.trim()) })`);
  await p.evaluate(`document.querySelector('[data-ability="flare"]').click()`);
  await p.nextFrames(3);
  const afterCooldownClick = await p.evaluate(`({ cd: { ...${D}.getState().abilities.cooldown }, timer: ${D}.getState().abilities.overdriveTimer, scrap: ${D}.getState().scrap, towers: ${D}.getState().towers.length, barricades: ${D}.getState().barricades.length, toasts: Array.from(document.querySelectorAll('#toast-stack .toast')).map((e) => e.textContent.trim()) })`);
  // The simulation keeps ticking during the click (cooldowns/overdrive timer only decay);
  // a failed ability must never consume/reset them or change scrap/defenses.
  const decayedOnly = (after, before) => after <= before + 1e-6 && before - after <= 0.6;
  const sameAfterClick =
    afterCooldownClick.scrap === beforeCooldownClick.scrap &&
    afterCooldownClick.towers === beforeCooldownClick.towers &&
    afterCooldownClick.barricades === beforeCooldownClick.barricades &&
    decayedOnly(afterCooldownClick.cd.flare, beforeCooldownClick.cd.flare) &&
    decayedOnly(afterCooldownClick.cd.overdrive, beforeCooldownClick.cd.overdrive) &&
    decayedOnly(afterCooldownClick.timer, beforeCooldownClick.timer) &&
    afterCooldownClick.cd.flare > 0 &&
    afterCooldownClick.cd.overdrive > 0;
  const newCooldownToasts = afterCooldownClick.toasts.filter((t) => !beforeCooldownClick.toasts.includes(t));
  const ariaClickable = flareCard.ariaDisabled === 'true' && flareCard.disabled === false;
  if (ariaClickable) {
    check('FB-26: aria-disabled cooldown flare card click shows cooldown toast and changes no cooldown/scrap/state', sameAfterClick && newCooldownToasts.some((t) => t.includes('쿨다운')), { flareCard: { ariaDisabled: flareCard.ariaDisabled, disabled: flareCard.disabled }, before: beforeCooldownClick, after: afterCooldownClick, newToasts: newCooldownToasts });
  } else {
    check('cooldown flare card click leaves cooldown/scrap/state unchanged (UI native disabled; FB-26 UI pending)', sameAfterClick, { flareCard: { ariaDisabled: flareCard.ariaDisabled, disabled: flareCard.disabled }, before: beforeCooldownClick, after: afterCooldownClick });
  }

  // Speed button: Enter -> 2x, Space -> 1x while focused.
  f = await focusByTab(p, '#btn-speed');
  check('Tab reaches speed button', f.ok && f.viaTab, f);
  await press(p, 'Enter');
  check('Enter on focused speed button toggles to 2x', await p.waitFor(`${D}.getUi().speed === 2`, 2000, 'speed 2').then(() => true, () => false));
  await press(p, 'Space');
  check('Space on focused speed button toggles back to 1x', await p.waitFor(`${D}.getUi().speed === 1 && ${D}.getUi().paused === false`, 2000, 'speed 1').then(() => true, () => false));
  check('focus stays on speed button after Enter/Space', await matches(p, '#btn-speed'));

  // Pause button -> pause modal via native Space, modal navigation via focused Enter/Escape.
  f = await focusByTab(p, '#btn-pause-dock');
  check('Tab reaches combat pause button', f.ok && f.viaTab, f);
  await press(p, 'Space');
  check('Space on focused pause button opens pause modal', await p.waitFor(`${D}.getUi().modal === 'pause' && ${D}.getUi().paused === true`, 2500, 'pause modal').then(() => true, () => false));
  check('pause modal visible with focus inside it', await p.evaluate(`(() => { const el = document.activeElement; const m = document.querySelector('#modal-pause'); return !!m && !m.hidden && !!el && !!el.closest('#modal-pause'); })()`));
  await p.nextFrames(2);
  const ovPaused = await overlayOf(p);
  check('overlay.attractMode stays false while pause modal is open', overlayMatches(ovPaused, false), ovPaused);
  f = await focusByTab(p, '#modal-pause [data-action="settings"]', { reset: false, max: 25 });
  check('Tab reaches pause modal settings button', f.ok, f);
  await press(p, 'Enter');
  check('Enter on focused pause settings button opens settings modal (still paused)', await p.waitFor(`${D}.getUi().modal === 'settings' && ${D}.getUi().paused === true`, 2500, 'settings from pause').then(() => true, () => false));
  await press(p, 'Escape');
  check('Escape returns settings -> pause modal', await p.waitFor(`${D}.getUi().modal === 'pause' && ${D}.getUi().paused === true`, 2500, 'back to pause').then(() => true, () => false));
  f = await focusByTab(p, '#modal-pause .modal__body [data-action="close-modal"]', { reset: false, max: 25 });
  check('Tab reaches pause modal continue button', f.ok, f);
  await press(p, 'Enter');
  check('Enter on focused continue button closes pause modal and resumes', await p.waitFor(`${D}.getUi().modal === null && ${D}.getUi().paused === false`, 2500, 'resumed').then(() => true, () => false));
  await p.nextFrames(2);
  const ovResumed = await overlayOf(p);
  check('overlay.attractMode stays false after pause/resume (still playing)', overlayMatches(ovResumed, false), ovResumed);

  // Regression FB-07: Space pause on body still freezes and ignores E/Q/F, Space resumes.
  await blurActive(p);
  await press(p, 'Space');
  const pausedNow = await p.waitFor(`${D}.getUi().paused === true && ${D}.getUi().modal === null`, 1500, 'Space pause').then(() => true, () => false);
  const beforePausedKeys = await p.evaluate(`({ abilities: ${D}.getState().abilities, speed: ${D}.getUi().speed, activeTool: ${D}.getUi().activeTool, activeAbility: ${D}.getUi().activeAbility, selected: ${D}.getUi().selected })`);
  await press(p, 'E'); await press(p, 'Q'); await press(p, 'F'); await press(p, 'Digit1'); await press(p, 'Escape');
  const afterPausedKeys = await p.evaluate(`({ abilities: ${D}.getState().abilities, speed: ${D}.getUi().speed, activeTool: ${D}.getUi().activeTool, activeAbility: ${D}.getUi().activeAbility, selected: ${D}.getUi().selected, paused: ${D}.getUi().paused })`);
  check('Space-paused still ignores E/Q/F/1/Esc and remains paused', pausedNow && afterPausedKeys.paused === true && JSON.stringify({ a: beforePausedKeys.abilities, s: beforePausedKeys.speed, t: beforePausedKeys.activeTool, ab: beforePausedKeys.activeAbility, sel: beforePausedKeys.selected }) === JSON.stringify({ a: afterPausedKeys.abilities, s: afterPausedKeys.speed, t: afterPausedKeys.activeTool, ab: afterPausedKeys.activeAbility, sel: afterPausedKeys.selected }), { before: beforePausedKeys, after: afterPausedKeys });
  await press(p, 'Space');
  check('Space resumes from Space pause', await p.waitFor(`${D}.getUi().paused === false`, 1500, 'Space resume').then(() => true, () => false));

  /* ---------------------- FB-22 defeat overlay ---------------------- */
  section('K5. Defeat overlay: hotkeys ignored/paused stays false; focused restart works');
  await p.evaluate(`${D}.setBaseHp(0)`);
  check('defeat phase reached', await p.waitFor(`${D}.getState().phase === 'defeat' && ${D}.getUi().paused === false && ${D}.getUi().modal === null`, 4000, 'defeat').then(() => true, () => false));
  await p.waitVisible('#end-overlay', 2500);
  await delay(200);
  const endSnapExpr = `(() => {
    const d = ${D}; const st = d.getState(); const ui = d.getUi();
    return {
      phase: st.phase, scrap: st.scrap, towers: st.towers.length, barricades: st.barricades.length, baseHp: st.base.hp,
      abilities: st.abilities, activeTool: ui.activeTool, activeAbility: ui.activeAbility, selected: ui.selected,
      basePanelOpen: ui.basePanelOpen, speed: ui.speed, paused: ui.paused, modal: ui.modal,
      toasts: Array.from(document.querySelectorAll('#toast-stack .toast')).map((e) => e.textContent.trim()),
      endVisible: (() => { const el = document.querySelector('#end-overlay'); return !!el && !el.hidden; })(),
    };
  })()`;
  const endBefore = await p.evaluate(endSnapExpr);
  await blurActive(p);
  for (const k of ['Space', 'Q', 'E', 'F', 'Digit1', 'Digit5', 'Enter']) await press(p, k);
  await delay(250);
  const endAfter = await p.evaluate(endSnapExpr);
  // Toasts from earlier steps may expire over time; no NEW toast may appear and the
  // remaining toast list must be a subset of the earlier one.
  const noNewEndToasts = (before, after) => after.toasts.every((t) => before.toasts.includes(t)) && after.toasts.length <= before.toasts.length;
  const stripToasts = (o) => { const { toasts, ...rest } = o; return rest; };
  check('defeat overlay: Space/Q/E/F/1/5/Enter leave state, abilities, paused=false, modal=null and add no toasts', JSON.stringify(stripToasts(endAfter)) === JSON.stringify(stripToasts(endBefore)) && noNewEndToasts(endBefore, endAfter) && endAfter.paused === false && endAfter.modal === null && endAfter.phase === 'defeat' && endAfter.endVisible === true, { before: stripToasts(endBefore), after: stripToasts(endAfter), newToasts: endAfter.toasts.filter((t) => !endBefore.toasts.includes(t)) });
  check('defeat overlay: no combat-only toast ("전투 중에만") appears', !endAfter.toasts.some((t) => t.includes('전투 중에만')), endAfter.toasts);
  check('defeat overlay: #hud-paused chip is not visible', (await p.dom('#hud-paused')).visible === false);

  f = await focusByTab(p, '#btn-end-restart');
  check('Tab reaches defeat overlay restart button', f.ok && f.viaTab, f);
  await press(p, 'Enter');
  check('Enter on focused restart button starts a fresh prep wave 1 run', await p.waitFor(`(() => { const st = ${D}.getState(); const ui = ${D}.getUi(); return ui.screen === 'playing' && st.phase === 'prep' && st.wave === 1 && st.scrap === 220 && st.barricades.length === 0 && st.towers.length === 0 && ui.paused === false && ui.modal === null; })()`, 3000, 'restart').then(() => true, () => false));
  check('end overlay hidden after restart', (await p.dom('#end-overlay')).visible === false);

  /* ---------------------- FB-21 pause modal background + FB-22 victory ---------------------- */
  section('K6. Prep pause modal background guard + victory overlay hotkeys/continue');
  // Background actions behind a pause modal in prep (title-like guard for playing screen).
  await blurActive(p);
  await p.evaluate(`document.querySelector('#btn-pause').click()`);
  check('pause modal opens in prep', await p.waitFor(`${D}.getUi().modal === 'pause' && ${D}.getUi().paused === true`, 2000, 'prep pause modal').then(() => true, () => false));
  const prepBgBefore = await p.evaluate(`({ phase: ${D}.getState().phase, wave: ${D}.getState().wave, scrap: ${D}.getState().scrap, activeTool: ${D}.getUi().activeTool, basePanelOpen: ${D}.getUi().basePanelOpen, modal: ${D}.getUi().modal, paused: ${D}.getUi().paused })`);
  await p.evaluate(`document.querySelector('.tool-card[data-tool="barricade"]').click()`);
  await p.evaluate(`document.querySelector('#btn-start-wave').click()`);
  await p.evaluate(`document.querySelector('.tool-card--base').click()`);
  await p.nextFrames(3);
  const prepBgAfter = await p.evaluate(`({ phase: ${D}.getState().phase, wave: ${D}.getState().wave, scrap: ${D}.getState().scrap, activeTool: ${D}.getUi().activeTool, basePanelOpen: ${D}.getUi().basePanelOpen, modal: ${D}.getUi().modal, paused: ${D}.getUi().paused })`);
  check('pause modal in prep: background tool/start-wave/base actions are ignored', JSON.stringify(prepBgAfter) === JSON.stringify(prepBgBefore) && prepBgAfter.modal === 'pause' && prepBgAfter.paused === true && prepBgAfter.phase === 'prep' && prepBgAfter.wave === 1, { before: prepBgBefore, after: prepBgAfter });
  await press(p, 'Escape');
  check('Escape closes prep pause modal and resumes', await p.waitFor(`${D}.getUi().modal === null && ${D}.getUi().paused === false`, 2000, 'resume prep').then(() => true, () => false));

  // Jump to wave 12, clear, verify victory overlay hotkey lockdown.
  check('setPrepWave(12) accepted in prep', (await p.evaluate(`${D}.setPrepWave(12)`)) === true);
  await blurActive(p);
  await press(p, 'Enter');
  check('wave 12 combat starts from body Enter', await p.waitFor(`${D}.getState().phase === 'combat' && ${D}.getState().wave === 12`, 3000, 'wave 12 combat').then(() => true, () => false));
  await delay(700);
  check('skipCombatWave accepted', (await p.evaluate(`${D}.skipCombatWave()`)) === true);
  check('victory phase reached', await p.waitFor(`${D}.getState().phase === 'victory' && ${D}.getUi().paused === false && ${D}.getUi().modal === null`, 5000, 'victory').then(() => true, () => false));
  await p.waitVisible('#end-overlay', 2500);
  await delay(250);
  const vicBefore = await p.evaluate(endSnapExpr);
  check('victory overlay shows result=victory', await p.evaluate(`document.querySelector('#end-overlay').dataset.result === 'victory'`));
  await blurActive(p);
  for (const k of ['Space', 'Q', 'E', 'F', 'Digit1', 'Digit5', 'Enter']) await press(p, k);
  await delay(250);
  const vicAfter = await p.evaluate(endSnapExpr);
  check('victory overlay: Space/Q/E/F/1/5/Enter leave state, abilities, paused=false, modal=null and add no toasts', JSON.stringify(stripToasts(vicAfter)) === JSON.stringify(stripToasts(vicBefore)) && noNewEndToasts(vicBefore, vicAfter) && vicAfter.paused === false && vicAfter.modal === null && vicAfter.phase === 'victory' && vicAfter.endVisible === true, { before: stripToasts(vicBefore), after: stripToasts(vicAfter), newToasts: vicAfter.toasts.filter((t) => !vicBefore.toasts.includes(t)) });
  check('victory overlay: no combat-only toast ("전투 중에만") appears', !vicAfter.toasts.some((t) => t.includes('전투 중에만')), vicAfter.toasts);
  check('victory overlay: #hud-paused chip is not visible', (await p.dom('#hud-paused')).visible === false);

  f = await focusByTab(p, '#btn-end-continue');
  check('Tab reaches victory overlay continue-endless button', f.ok && f.viaTab, f);
  await press(p, 'Enter');
  check('Enter on focused continue-endless starts prep wave 13 endless', await p.waitFor(`(() => { const st = ${D}.getState(); const ui = ${D}.getUi(); return ui.screen === 'playing' && st.phase === 'prep' && st.wave === 13 && st.endless === true && ui.paused === false && ui.modal === null; })()`, 3000, 'endless prep').then(() => true, () => false));
  check('endless run autosaved (wave 13 endless) and overlay hidden', (await p.evaluate(`(() => { const sv = ${D}.getSave(); const el = document.querySelector('#end-overlay'); return !!sv && sv.wave === 13 && sv.endless === true && !!el && el.hidden; })()`)) === true);

  /* ---------------------- confirm-quit -> title (attractMode restored) ---------------------- */
  await blurActive(p);
  await p.clickSelector('#btn-pause');
  check('pause modal opens in endless prep', await p.waitFor(`${D}.getUi().modal === 'pause'`, 2000, 'endless pause modal').then(() => true, () => false));
  f = await focusByTab(p, '#modal-pause [data-action="open-confirm-quit"]');
  check('Tab reaches pause modal quit-to-title button', f.ok && f.viaTab, f);
  await press(p, 'Enter');
  check('Enter on focused quit-to-title opens confirm-quit modal (still paused)', await p.waitFor(`${D}.getUi().modal === 'confirmQuit' && ${D}.getUi().paused === true`, 2000, 'confirm quit modal').then(() => true, () => false));
  f = await focusByTab(p, '#modal-confirm-quit .modal__foot [data-action="to-title"]');
  check('Tab reaches confirm-quit to-title button', f.ok && f.viaTab, f);
  await press(p, 'Enter');
  check('Enter on focused confirm-to-title returns to title with endless save retained', await p.waitFor(`(() => { const d = ${D}; const sv = d.getSave(); const ui = d.getUi(); return d.getScreen() === 'title' && ui.screen === 'title' && ui.modal === null && ui.paused === false && ui.hasSave === true && !!sv && sv.wave === 13 && sv.endless === true; })()`, 3000, 'title via confirm quit').then(() => true, () => false));
  await p.waitVisible('#title-screen', 2500);
  await p.nextFrames(3);
  const restoredFocus = await activeInfo(p);
  check('confirm-quit returns focus to title continue button', restoredFocus.id === 'btn-title-continue', restoredFocus);
  const ovBackTitle = await overlayOf(p);
  check('overlay.attractMode returns to true with empty gameplay overlay fields on title after confirm-quit', overlayMatches(ovBackTitle, true), ovBackTitle);

  section('K7. Console health');
  check('zero console errors / exceptions / browser error logs collected', p.errors.length === 0, p.errors.slice(0, 6));
}

/* ------------------------------------------------------------------ */
/* Main                                                                */
/* ------------------------------------------------------------------ */

const resources = { browser: null, cdp: null, preview: null, profileDir: null, e2eDist: null };
let cleanedUp = false;
async function cleanup() {
  if (cleanedUp) return;
  cleanedUp = true;
  try { resources.cdp?.close(); } catch { /* ignore */ }
  try { if (resources.browser?.proc) killProcessTree(resources.browser.proc); } catch { /* ignore */ }
  try { if (resources.preview?.proc) killProcessTree(resources.preview.proc); } catch { /* ignore */ }
  if (resources.profileDir) {
    await delay(300);
    const removed = await removeDirBestEffort(resources.profileDir);
    if (!removed) console.warn(`[e2e-kb] warning: could not fully remove temp browser profile: ${resources.profileDir}`);
  }
  if (resources.e2eDist) {
    const removed = await removeDirBestEffort(resources.e2eDist);
    if (!removed) console.warn(`[e2e-kb] warning: could not fully remove temp E2E bundle dir: ${resources.e2eDist}`);
  }
}
process.on('SIGINT', () => { cleanup().finally(() => process.exit(130)); });
process.on('SIGTERM', () => { cleanup().finally(() => process.exit(143)); });

let exitCode = 1;
let page = null;
try {
  const args = parseArgs(process.argv.slice(2));
  let baseUrl;
  if (args.url) {
    baseUrl = args.url;
  } else {
    const e2eDist = fs.mkdtempSync(path.join(os.tmpdir(), 'afterheat-e2e-dist-'));
    resources.e2eDist = e2eDist;
    console.log('[e2e-kb] building E2E-mode bundle (vite build --mode e2e) into temp dir ...');
    await buildE2eBundle(repoRoot, e2eDist);
    const preview = await startPreviewServer(repoRoot, e2eDist);
    resources.preview = preview;
    baseUrl = preview.url;
    console.log(`[e2e-kb] started vite preview (E2E-mode bundle) on ${preview.url}`);
  }
  const testUrl = (() => {
    const u = new URL(baseUrl);
    u.searchParams.set('e2e', '1');
    return u.toString();
  })();
  fs.mkdirSync(args.outDir, { recursive: true });

  const browser = await launchBrowser({ width: 1280, height: 720 });
  resources.browser = browser;
  resources.profileDir = browser.profileDir;
  console.log(`[e2e-kb] browser: ${browser.browser.path} (${browser.browser.source}); url: ${testUrl}`);
  const target = await findPageTarget(browser.port);
  const cdp = await CdpClient.connect(target.webSocketDebuggerUrl);
  resources.cdp = cdp;
  page = new E2EPage(cdp, { outDir: args.outDir });
  await page.init();
  await page.setViewport(1280, 720);
  await page.navigate(testUrl);
  await runScenario(page);
  exitCode = failed === 0 && page.errors.length === 0 ? 0 : 1;
} catch (err) {
  failed += 1;
  failures.push({ section: sectionName, name: 'aborted', detail: err && err.message ? err.message : String(err) });
  console.error('\n[E2E-KB ABORTED]', err && err.stack ? err.stack : String(err));
  if (page) {
    try {
      const diag = await page.evaluate(`(() => { const d = window.__afterheatDebug; const u = d ? d.getUi() : null; const s = d ? d.getState() : null; return { href: location.href, active: document.activeElement ? { tag: document.activeElement.tagName, id: document.activeElement.id } : null, modal: u && u.modal, paused: u && u.paused, screen: u && u.screen, phase: s && s.phase, wave: s && s.wave, hasDebug: !!d }; })()`);
      console.error('[E2E-KB DIAG]', safeJson(diag, 1200));
    } catch { /* ignore */ }
  }
  exitCode = 1;
} finally {
  await cleanup();
}

console.log('\n============================================================');
console.log(`E2E-KB RESULT: ${passed} passed, ${failed} failed`);
if (failures.length) {
  console.log('Failures:');
  for (const f of failures) console.log(`  - [${f.section}] ${f.name}${f.detail !== undefined ? ` :: ${safeJson(f.detail, 400)}` : ''}`);
}
console.log('============================================================');
process.exit(exitCode);
