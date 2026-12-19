#!/usr/bin/env node
/**
 * AFTERHEAT real-browser E2E harness (dependency-free, driven over CDP).
 *
 * Usage (from repo root):
 *   node tests/e2e/run-e2e.mjs                 # builds an E2E-mode bundle (vite build --mode e2e)
 *                                              # into a temp dir and starts `vite preview` on it
 *   node tests/e2e/run-e2e.mjs --url <url>     # test an already-running E2E-mode / DEV server
 *
 * The production bundle (`npm run build`, dist/) never exposes window.__afterheatDebug;
 * the harness therefore builds a dedicated E2E-mode bundle outside the repo.
 * See tests/e2e/README.md for prerequisites, env vars and outputs.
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

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..', '..');

/* ------------------------------------------------------------------ */
/* CLI / configuration                                                 */
/* ------------------------------------------------------------------ */

function printHelp() {
  console.log(`AFTERHEAT E2E harness (real Chromium via CDP, zero npm dependencies)

Usage:
  node tests/e2e/run-e2e.mjs [options]

Options:
  --url <url>   Test an already-running E2E-mode build or DEV server instead of building one.
                "?e2e=1" is appended automatically when missing.
  --out <dir>   Screenshot output directory (default: <os.tmpdir()>/afterheat-e2e, or $E2E_OUT_DIR).
  -h, --help    Show this help.

Without --url the harness runs "vite build --mode e2e" into a temporary directory outside
the repo (never touching dist/) and serves it with "vite preview --outDir <tmp>".
The debug API only exists in DEV or E2E-mode builds with the exact ?e2e=1 query.

Environment:
  CHROME_PATH   Full path to a Chromium-based browser executable (overrides Chrome/Edge auto-detection).
  E2E_OUT_DIR   Default screenshot output directory (overridden by --out).
`);
}

function parseArgs(argv) {
  const args = {
    url: null,
    outDir: process.env.E2E_OUT_DIR ? path.resolve(process.env.E2E_OUT_DIR) : path.join(os.tmpdir(), 'afterheat-e2e'),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--url') {
      args.url = argv[i + 1];
      i += 1;
      if (!args.url) throw new Error('--url requires a value');
    } else if (arg.startsWith('--url=')) {
      args.url = arg.slice('--url='.length);
      if (!args.url) throw new Error('--url requires a value');
    } else if (arg === '--out') {
      const value = argv[i + 1];
      i += 1;
      if (!value) throw new Error('--out requires a value');
      args.outDir = path.resolve(value);
    } else if (arg.startsWith('--out=')) {
      args.outDir = path.resolve(arg.slice('--out='.length));
    } else if (arg === '--help' || arg === '-h') {
      printHelp();
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg} (use --help)`);
    }
  }
  return args;
}

function withE2eParam(rawUrl) {
  const url = new URL(rawUrl);
  if (!url.searchParams.has('e2e')) url.searchParams.set('e2e', '1');
  return url.toString();
}

/* ------------------------------------------------------------------ */
/* Check bookkeeping / summary                                         */
/* ------------------------------------------------------------------ */

let passed = 0;
let failed = 0;
let currentStep = 'setup';
const failures = [];

function section(title) {
  currentStep = title;
  console.log(`\n== ${title} ==`);
}

function check(name, condition, detail) {
  if (condition) {
    passed += 1;
    console.log(`  ok   ${name}`);
    return true;
  }
  failed += 1;
  failures.push({ step: currentStep, name, detail });
  console.log(`  FAIL ${name}${detail !== undefined ? ` :: ${safeJson(detail, 700)}` : ''}`);
  return false;
}

let outDir = path.join(os.tmpdir(), 'afterheat-e2e');
let page = null;

function printSummary() {
  const consoleErrors = page ? page.errors.length : 0;
  console.log('\n============================================================');
  console.log('E2E SUMMARY');
  console.log(`  checks: ${passed + failed} total, ${passed} passed, ${failed} failed`);
  console.log(`  console errors / exceptions: ${consoleErrors}`);
  if (page && page.ignoredLogs.length) {
    console.log(`  ignored favicon.ico log entries: ${page.ignoredLogs.length} (filtered as browser network noise)`);
  }
  if (page && page.screenshots.length) {
    console.log(`  screenshots dir: ${outDir}`);
    for (const shot of page.screenshots) {
      console.log(
        `    ${shot.name.padEnd(36)} ${(shot.bytes / 1024).toFixed(1).padStart(8)} KB   ${shot.width}x${shot.height}`,
      );
    }
  }
  if (page && page.errors.length) {
    console.log('  console errors:');
    for (const err of page.errors) {
      console.log(`    [${err.kind}] ${safeJson(err.text, 300)}${err.detail ? ` :: ${safeJson(err.detail, 200)}` : ''}`);
    }
  }
  if (failures.length) {
    console.log('  failed checks:');
    for (const f of failures) {
      console.log(`    - [${f.step}] ${f.name}${f.detail !== undefined ? ` :: ${safeJson(f.detail, 300)}` : ''}`);
    }
  }
  const exitCode = failed > 0 || consoleErrors > 0 ? 1 : 0;
  console.log(`  result: ${exitCode === 0 ? 'PASS' : 'FAIL'}`);
  console.log('============================================================');
  return exitCode;
}

/* ------------------------------------------------------------------ */
/* Small assertion helpers                                             */
/* ------------------------------------------------------------------ */

const approx = (a, b, eps = 1e-6) => typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) <= eps;

function sameSettings(actual, expected) {
  if (!actual || typeof actual !== 'object' || !expected) return false;
  return (
    approx(actual.volume, expected.volume, 1e-6) &&
    actual.muted === expected.muted &&
    actual.grain === expected.grain &&
    actual.shake === expected.shake &&
    actual.reducedMotion === expected.reducedMotion
  );
}

/* ------------------------------------------------------------------ */
/* E2E-mode bundle + preview server                                    */
/* ------------------------------------------------------------------ */

function resolveViteBin(cwd) {
  const viteBin = path.join(cwd, 'node_modules', 'vite', 'bin', 'vite.js');
  if (!fs.existsSync(viteBin)) {
    throw new Error(`Vite is not installed at ${viteBin}. Run "npm.cmd install" first.`);
  }
  return viteBin;
}

/**
 * Build an E2E-only bundle (`vite build --mode e2e`) into `outDir` (outside the repo).
 * Production `dist/` is never touched, and the debug hook stays out of `npm run build`.
 */
async function buildE2eBundle(cwd, outDir) {
  const viteBin = resolveViteBin(cwd);
  await new Promise((resolve, reject) => {
    const proc = spawn(
      process.execPath,
      [viteBin, 'build', '--mode', 'e2e', '--outDir', outDir, '--emptyOutDir', '--logLevel', 'warn'],
      { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );
    let output = '';
    const onData = (chunk) => {
      output = (output + String(chunk)).slice(-4000);
    };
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
    throw new Error(`E2E bundle index.html is missing at ${outDir}.`);
  }
  const viteBin = resolveViteBin(cwd);
  const port = await getFreePort();
  const proc = spawn(
    process.execPath,
    [viteBin, 'preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort', '--outDir', outDir],
    { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  let output = '';
  const onData = (chunk) => {
    output = (output + String(chunk)).slice(-4000);
  };
  proc.stdout?.on('data', onData);
  proc.stderr?.on('data', onData);
  let exited = false;
  proc.on('exit', () => {
    exited = true;
  });
  const url = `http://127.0.0.1:${port}/`;
  const deadline = Date.now() + 25000;
  for (;;) {
    if (exited) {
      throw new Error(`vite preview exited early.\n${output}`);
    }
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (res.status === 200) {
        await res.arrayBuffer().catch(() => {});
        return { proc, port, url, output: () => output };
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

/* ------------------------------------------------------------------ */
/* Page-level inspection helpers                                       */
/* ------------------------------------------------------------------ */

const SNAP_EXPR = `(() => {
  const d = window.__afterheatDebug;
  if (!d) return null;
  const ls = (k) => {
    try {
      const raw = localStorage.getItem(k);
      return raw == null ? null : JSON.parse(raw);
    } catch (e) {
      return { __parseError: String(e) };
    }
  };
  return {
    screen: d.getScreen(),
    ui: d.getUi(),
    state: d.getState(),
    save: d.getSave(),
    lsSave: ls('zdefence.save.v1'),
    rawSave: localStorage.getItem('zdefence.save.v1'),
    lsMeta: ls('zdefence.meta.v1'),
    lsSettings: ls('zdefence.settings.v1'),
  };
})()`;

const snapshot = (p) => p.evaluate(SNAP_EXPR);

async function waitForBoot(p) {
  await p.waitFor(
    `!!(window.__afterheatDebug && typeof window.__afterheatDebug.getState === 'function' && typeof window.__afterheatDebug.getUi === 'function' && typeof window.__afterheatDebug.getScreen === 'function')`,
    25000,
    'window.__afterheatDebug debug API (is the app built with ?e2e=1 support?)',
  );
  await p.waitFor(`window.__afterheatDebug.getScreen() === 'title'`, 10000, "debug screen === 'title'");
  await p.waitVisible('#title-screen', 6000);
  await p.nextFrames(3);
}

/** Find the client point for a cell via the debug API and check what element sits on top of it. */
async function cellPoint(p, cell) {
  const pt = await p.evaluate(
    `window.__afterheatDebug.findCellClient({ x: ${Number(cell.x)}, y: ${Number(cell.y)} })`,
  );
  if (!pt) return { pt: null, hit: null };
  const hit = await p.evaluateFn(
    (x, y) => {
      const el = document.elementFromPoint(x, y);
      return el ? { id: el.id || '', tag: el.tagName } : null;
    },
    pt.x,
    pt.y,
  );
  return { pt, hit };
}

async function canvasStats(p) {
  return p.evaluateFn(() => {
    const c = document.querySelector('#game-canvas');
    if (!c) return { error: 'no #game-canvas' };
    const ctx = c.getContext('2d');
    if (!ctx) return { error: 'no 2d context', width: c.width, height: c.height };
    const w = c.width;
    const h = c.height;
    if (!w || !h) return { error: 'zero backing size', width: w, height: h };
    const data = ctx.getImageData(0, 0, w, h).data;
    const stepX = Math.max(1, Math.floor(w / 240));
    const stepY = Math.max(1, Math.floor(h / 135));
    const colors = new Set();
    const gridSum = new Array(16 * 9).fill(0);
    const gridN = new Array(16 * 9).fill(0);
    let n = 0;
    let opaque = 0;
    let sum = 0;
    let sumSq = 0;
    let bright120 = 0;
    let bright170 = 0;
    let white180 = 0;
    let dark30 = 0;
    let red = 0;
    let hash = 0;
    for (let y = 0; y < h; y += stepY) {
      for (let x = 0; x < w; x += stepX) {
        const i = (y * w + x) * 4;
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        const a = data[i + 3];
        const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        n += 1;
        if (a > 250) opaque += 1;
        sum += lum;
        sumSq += lum * lum;
        if (lum > 120) bright120 += 1;
        if (lum > 170) bright170 += 1;
        if (r > 180 && g > 180 && b > 180) white180 += 1;
        if (lum < 30) dark30 += 1;
        if (r > 150 && r > g * 1.5 && r > b * 1.4) red += 1;
        colors.add(((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3));
        const gx = Math.min(15, Math.floor((x * 16) / w));
        const gy = Math.min(8, Math.floor((y * 9) / h));
        gridSum[gy * 16 + gx] += lum;
        gridN[gy * 16 + gx] += 1;
        hash = (Math.imul(hash, 31) + (((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4))) >>> 0;
      }
    }
    const mean = sum / n;
    const variance = sumSq / n - mean * mean;
    return {
      width: w,
      height: h,
      cssWidth: c.clientWidth,
      cssHeight: c.clientHeight,
      dpr: window.devicePixelRatio || 1,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      sampled: n,
      alphaRatio: +(opaque / n).toFixed(4),
      mean: +mean.toFixed(2),
      variance: +variance.toFixed(2),
      distinct: colors.size,
      bright120: +(bright120 / n).toFixed(4),
      bright170: +(bright170 / n).toFixed(4),
      white180: +(white180 / n).toFixed(4),
      dark30: +(dark30 / n).toFixed(4),
      red: +(red / n).toFixed(4),
      hash,
      grid: gridSum.map((value, index) => +(value / Math.max(1, gridN[index])).toFixed(1)),
    };
  });
}

function gridDiff(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) return Infinity;
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += Math.abs(a[i] - b[i]);
  return sum / a.length;
}

function isShowcaseCanvasRich(stats) {
  // Title showcase horde + reticle + grain produce high variance/distinct colors and
  // a clear pool of bright pixels at both 1280x720 and 1920x1080 (far above the flat prep scene).
  return (
    !!stats &&
    !stats.error &&
    stats.alphaRatio > 0.98 &&
    stats.variance > 500 &&
    stats.distinct > 150 &&
    stats.bright120 > 0.04 &&
    stats.bright170 > 0.004
  );
}

const OVERLAY_SNAP_EXPR = `(() => {
  const d = window.__afterheatDebug;
  if (!d || typeof d.getOverlay !== 'function') return { error: 'getOverlay unavailable' };
  const o = d.getOverlay();
  if (!o) return { error: 'getOverlay returned null' };
  return {
    attractMode: o.attractMode === true,
    attractRaw: o.attractMode === undefined ? '__undefined__' : o.attractMode,
    activeTool: o.activeTool === undefined ? '__undefined__' : o.activeTool,
    activeAbility: o.activeAbility === undefined ? '__undefined__' : o.activeAbility,
    hoverCell: o.hoverCell === undefined ? '__undefined__' : o.hoverCell,
    pointerWorld: o.pointerWorld === undefined ? '__undefined__' : o.pointerWorld,
    selected: o.selected === undefined ? '__undefined__' : o.selected,
    validCellsCount: Array.isArray(o.validCells) ? o.validCells.length : -1,
    pathPreviewNull: o.pathPreview === null,
    pathPreview: o.pathPreview
      ? {
          routes: Array.isArray(o.pathPreview.routes) ? o.pathPreview.routes.length : -1,
          breachCells: Array.isArray(o.pathPreview.breachCells) ? o.pathPreview.breachCells.length : -1,
          routeLength: typeof o.pathPreview.routeLength === 'number' ? o.pathPreview.routeLength : null,
        }
      : null,
    showPathPreview: o.showPathPreview === true,
    effects: o.effects || null,
  };
})()`;
const overlaySnapshot = (p) => p.evaluate(OVERLAY_SNAP_EXPR);

function isAttractOverlayEmpty(ov) {
  return (
    !!ov &&
    !ov.error &&
    ov.attractMode === true &&
    ov.activeTool === null &&
    ov.activeAbility === null &&
    ov.hoverCell === null &&
    ov.pointerWorld === null &&
    ov.selected === null &&
    ov.validCellsCount === 0 &&
    ov.pathPreviewNull === true &&
    ov.showPathPreview === false
  );
}

function isPrepOverlayNoTool(ov) {
  return (
    !!ov &&
    !ov.error &&
    ov.attractMode === false &&
    ov.activeTool === null &&
    ov.activeAbility === null &&
    ov.selected === null &&
    ov.validCellsCount === 0 &&
    ov.pathPreviewNull === false &&
    ov.showPathPreview === true &&
    !!ov.pathPreview &&
    ov.pathPreview.routes > 0 &&
    ov.pathPreview.routeLength > 0
  );
}

function isFreshPreviewState(st) {
  return (
    !!st &&
    st.phase === 'prep' &&
    st.wave === 1 &&
    st.scrap === 220 &&
    st.endless === false &&
    Array.isArray(st.barricades) &&
    st.barricades.length === 0 &&
    Array.isArray(st.towers) &&
    st.towers.length === 0 &&
    Array.isArray(st.enemies) &&
    st.enemies.length === 0 &&
    st.waveRuntime === null &&
    !!st.stats &&
    st.stats.kills === 0 &&
    st.stats.enemiesBreached === 0
  );
}

const TELEMETRY_EXPR = `(() => {
  const root = document.querySelector('#ui-root .telemetry') || document.querySelector('.telemetry');
  if (!root) return { exists: false };
  const cs = getComputedStyle(root);
  const r = root.getBoundingClientRect();
  const text = (id) => { const el = root.querySelector('#' + id); return el ? (el.textContent || '').trim() : null; };
  const allNone = (el) => Array.from(el.querySelectorAll('*')).every((node) => getComputedStyle(node).pointerEvents === 'none');
  const frame = document.querySelector('.feed-frame');
  const frameCs = frame ? getComputedStyle(frame) : null;
  const frameRect = frame ? frame.getBoundingClientRect() : null;
  return {
    exists: true,
    hidden: root.hidden === true,
    ariaHidden: root.getAttribute('aria-hidden'),
    pointerEvents: cs.pointerEvents,
    childPointerEventsNone: allNone(root),
    display: cs.display,
    visibility: cs.visibility,
    opacity: cs.opacity,
    rect: { x: +r.left.toFixed(1), y: +r.top.toFixed(1), w: +r.width.toFixed(1), h: +r.height.toFixed(1) },
    visible: !root.hidden && cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity) > 0.01 && r.width > 0.5 && r.height > 0.5,
    values: {
      nav: text('tm-nav'), pt: text('tm-pt'), fov: text('tm-fov'), rng: text('tm-rng'), time: text('tm-time'),
      temp: text('tm-temp'), cam: text('tm-cam'), navPct: text('tm-navpct'), spd: text('tm-spd'), alt: text('tm-alt'),
      dest: text('tm-dest'), ctrl: text('tm-ctrl'), stab: text('tm-stab'), lat: text('tm-lat'), lon: text('tm-lon'), dp: text('tm-dp'),
    },
    frame: frame
      ? {
          exists: true,
          ariaHidden: frame.getAttribute('aria-hidden'),
          pointerEvents: frameCs.pointerEvents,
          childPointerEventsNone: allNone(frame),
          display: frameCs.display,
          rect: { x: +frameRect.left.toFixed(1), y: +frameRect.top.toFixed(1), w: +frameRect.width.toFixed(1), h: +frameRect.height.toFixed(1) },
        }
      : { exists: false },
  };
})()`;
const telemetryInfo = (p) => p.evaluate(TELEMETRY_EXPR);

function telemetryVisibleOk(tm) {
  return (
    !!tm &&
    tm.exists === true &&
    tm.hidden === false &&
    tm.visible === true &&
    tm.display !== 'none' &&
    tm.ariaHidden === 'true' &&
    tm.pointerEvents === 'none' &&
    tm.childPointerEventsNone === true &&
    tm.rect.w > 0 &&
    tm.rect.h > 0
  );
}

function telemetryHiddenOk(tm) {
  return !!tm && tm.exists === true && tm.hidden === true && tm.visible === false && tm.ariaHidden === 'true';
}

async function hitAtTelemetry(p, fallback = { x: 120, y: 70 }) {
  return p.evaluateFn((fb) => {
    const root = document.querySelector('#ui-root .telemetry') || document.querySelector('.telemetry');
    const block = root ? root.querySelector('.telemetry__block--tl') || root : null;
    let x = fb.x;
    let y = fb.y;
    if (block) {
      const r = block.getBoundingClientRect();
      if (r.width > 0.5 && r.height > 0.5) {
        x = r.left + r.width / 2;
        y = r.top + r.height / 2;
      }
    }
    const el = document.elementFromPoint(x, y);
    return {
      x: +x.toFixed(1),
      y: +y.toFixed(1),
      hitId: el ? el.id || '' : null,
      hitTag: el ? el.tagName : null,
      hitClass: el && typeof el.className === 'string' ? el.className : '',
    };
  }, fallback);
}

async function hitAtPoint(p, x, y) {
  return p.evaluateFn(
    (px, py) => {
      const el = document.elementFromPoint(px, py);
      return {
        x: px,
        y: py,
        hitId: el ? el.id || '' : null,
        hitTag: el ? el.tagName : null,
        hitClass: el && typeof el.className === 'string' ? el.className : '',
      };
    },
    x,
    y,
  );
}

async function titleButtonsInfo(p, selectors) {
  return p.evaluateFn(
    (sels) =>
      sels.map((sel) => {
        const el = document.querySelector(sel);
        if (!el) return { sel, exists: false };
        const cs = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        const shown =
          !el.hidden &&
          cs.display !== 'none' &&
          cs.visibility !== 'hidden' &&
          cs.visibility !== 'collapse' &&
          parseFloat(cs.opacity) > 0.01 &&
          r.width > 0.5 &&
          r.height > 0.5;
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const hit = document.elementFromPoint(cx, cy);
        return {
          sel,
          exists: true,
          shown,
          cx: +cx.toFixed(1),
          cy: +cy.toFixed(1),
          hitSelf: !!hit && (hit === el || el.contains(hit)),
          hitId: hit ? hit.id || '' : null,
          hitTag: hit ? hit.tagName : null,
        };
      }),
    selectors,
  );
}

function titleButtonsOk(rows) {
  return (
    Array.isArray(rows) &&
    rows.length > 0 &&
    rows.every((row) => row && row.exists === true && row.shown === true && row.hitSelf === true)
  );
}

async function overflowInfo(p) {
  return p.evaluateFn(() => {
    const de = document.documentElement;
    const iw = window.innerWidth;
    const ih = window.innerHeight;
    return {
      innerWidth: iw,
      innerHeight: ih,
      scrollWidth: de.scrollWidth,
      scrollHeight: de.scrollHeight,
      ok: de.scrollWidth <= iw + 1 && de.scrollHeight <= ih + 1,
    };
  });
}

/** Set a range input's value and fire a bubbling 'input' event. */
async function setRangeValue(p, selector, value) {
  const result = await p.evaluateFn(
    (sel, val) => {
      const el = document.querySelector(sel);
      if (!el) return { ok: false, reason: 'missing' };
      el.focus();
      el.value = String(val);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return { ok: true, value: el.value };
    },
    selector,
    value,
  );
  if (!result || !result.ok) throw new Error(`setRangeValue(${selector}) failed: ${safeJson(result)}`);
  await p.nextFrames(2);
}

/** Set a checkbox's checked state and fire bubbling 'input' + 'change' events. */
async function setCheckbox(p, selector, checked) {
  const result = await p.evaluateFn(
    (sel, val) => {
      const el = document.querySelector(sel);
      if (!el) return { ok: false, reason: 'missing' };
      el.checked = Boolean(val);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, checked: el.checked };
    },
    selector,
    checked,
  );
  if (!result || !result.ok) throw new Error(`setCheckbox(${selector}) failed: ${safeJson(result)}`);
  await p.nextFrames(2);
}

/* ------------------------------------------------------------------ */
/* Debug-gate checks (E2E-mode bundle)                                 */
/* ------------------------------------------------------------------ */

async function runGateChecks(p, baseUrl) {
  section('0. Debug hook gate (E2E-mode bundle)');
  const gateUrl = (search) => {
    const u = new URL(baseUrl);
    u.search = search;
    return u.toString();
  };

  // The E2E-mode bundle exposes the debug API ONLY for the exact e2e=1 query;
  // window.__afterheatApp is never attached in any build.
  for (const [label, search] of [
    ['plain URL', ''],
    ['?e2e=0', '?e2e=0'],
    ['?e2e (no value)', '?e2e'],
    ['?e2e=true', '?e2e=true'],
  ]) {
    await p.navigate(gateUrl(search));
    await p.waitVisible('#title-screen', 9000);
    await p.nextFrames(2);
    const g = await p.evaluate(`({
      href: location.href,
      debugType: typeof window.__afterheatDebug,
      appType: typeof window.__afterheatApp,
      debugOwn: Object.prototype.hasOwnProperty.call(window, '__afterheatDebug'),
      appOwn: Object.prototype.hasOwnProperty.call(window, '__afterheatApp'),
      titleVisible: !!document.querySelector('#title-screen') && !document.querySelector('#title-screen').hidden,
    })`);
    check(
      `${label}: no __afterheatDebug / __afterheatApp globals`,
      g.debugType === 'undefined' && g.appType === 'undefined' && !g.debugOwn && !g.appOwn && g.titleVisible,
      g,
    );
  }

  await p.navigate(gateUrl('?e2e=1'));
  await waitForBoot(p);
  const exact = await p.evaluate(`({
    debugType: typeof window.__afterheatDebug,
    appType: typeof window.__afterheatApp,
    appOwn: Object.prototype.hasOwnProperty.call(window, '__afterheatApp'),
  })`);
  check(
    'exact ?e2e=1 (E2E-mode bundle): __afterheatDebug present, __afterheatApp absent',
    exact.debugType === 'object' && exact.appType === 'undefined' && !exact.appOwn,
    exact,
  );

  // getState()/getUi() must be detached read-only snapshots, not live references.
  const snapshotCheck = await p.evaluate(`(() => {
    const d = window.__afterheatDebug;
    const s1 = d.getState();
    s1.scrap = 999999; s1.wave = 999; s1.base.hp = -5; s1.barricades.length = 0; s1.towers.length = 0;
    const u1 = d.getUi();
    u1.screen = 'hacked'; u1.settings.volume = 0.01; u1.meta.clears = 999; u1.hasSave = true;
    const s2 = d.getState();
    const u2 = d.getUi();
    return {
      scrap: s2.scrap, wave: s2.wave, baseHp: s2.base.hp, barricades: s2.barricades.length, towers: s2.towers.length,
      screen: u2.screen, volume: u2.settings.volume, clears: u2.meta.clears, hasSave: u2.hasSave,
    };
  })()`);
  check(
    'debug getState/getUi return detached snapshots (mutating them never changes live state)',
    snapshotCheck.scrap === 220 &&
      snapshotCheck.wave === 1 &&
      snapshotCheck.baseHp === 100 &&
      snapshotCheck.barricades === 0 &&
      snapshotCheck.towers === 0 &&
      snapshotCheck.screen === 'title' &&
      Math.abs(snapshotCheck.volume - 0.7) < 1e-6 &&
      snapshotCheck.clears === 0 &&
      snapshotCheck.hasSave === false,
    snapshotCheck,
  );
  await p.nextFrames(2);
}

/* ------------------------------------------------------------------ */
/* Scenario                                                            */
/* ------------------------------------------------------------------ */

const EXPECTED_SETTINGS = { volume: 0.7, muted: true, grain: true, shake: true, reducedMotion: false };
const WAVE_1_CLEAR_REWARD = 50; // WAVE_CLEAR_BASE_REWARD (40) + WAVE_CLEAR_REWARD_PER_WAVE (10) * 1

async function runScenario(p) {
  /* ---------------------------------------------------------------- */
  section('1. Title screen');
  // Wait a few frames so the title showcase horde + reticle are settled before sampling/capturing.
  await p.nextFrames(6);
  await delay(140);
  let s = await snapshot(p);
  const titleDom = await p.dom('#title-screen');
  const contDom = await p.dom('#btn-title-continue');
  const newDom = await p.dom('#btn-title-new');
  const titleHeadDom = await p.dom('#title-heading');
  check(
    'screen is title (debug getScreen/getUi/ui.screen)',
    s.screen === 'title' && s.ui.screen === 'title',
    { screen: s.screen, uiScreen: s.ui.screen },
  );
  check('#title-screen visible', titleDom.visible, titleDom);
  check(
    'redesigned title heading shows 잔열 / AFTERHEAT',
    titleHeadDom.visible && /잔열/.test(titleHeadDom.text) && /AFTERHEAT/.test(titleHeadDom.text),
    titleHeadDom,
  );
  check('#btn-title-continue hidden on fresh profile', !contDom.visible && contDom.hidden === true, contDom);
  check('#btn-title-new visible', newDom.visible, newDom);
  const titleButtons1 = await titleButtonsInfo(p, ['#btn-title-new', '#btn-title-settings', '#btn-title-help']);
  check(
    'title buttons (#btn-title-new / #btn-title-settings / #btn-title-help) visible and not covered',
    titleButtonsOk(titleButtons1),
    titleButtons1,
  );
  const ovTitle1 = await overlaySnapshot(p);
  check(
    'title overlay: attractMode === true and all gameplay overlay fields empty',
    isAttractOverlayEmpty(ovTitle1),
    ovTitle1,
  );
  check(
    'title getState() is preview state (wave 1, scrap 220, no buildings/enemies/runtime)',
    isFreshPreviewState(s.state),
    { phase: s.state.phase, wave: s.state.wave, scrap: s.state.scrap, barricades: s.state.barricades.length, towers: s.state.towers.length, enemies: s.state.enemies.length, waveRuntime: s.state.waveRuntime },
  );
  check(
    'fresh profile: no run save (getSave null, storage empty, hasSave false)',
    s.save === null && s.rawSave === null && s.ui.hasSave === false,
    { save: s.save, rawSave: s.rawSave, hasSave: s.ui.hasSave },
  );
  check(
    'fresh profile: default meta (bestWave 0, clears 0, kills 0, tutorialSeen false)',
    s.ui.meta.bestWave === 0 && s.ui.meta.clears === 0 && s.ui.meta.totalKills === 0 && s.ui.meta.tutorialSeen === false,
    s.ui.meta,
  );
  check(
    'fresh profile: default settings (volume 0.7, muted false, grain true, shake true, reducedMotion false)',
    sameSettings(s.ui.settings, { volume: 0.7, muted: false, grain: true, shake: true, reducedMotion: false }),
    s.ui.settings,
  );
  const metaDom = await p.evaluateFn(() => ({
    best: document.querySelector('#meta-best')?.textContent.trim(),
    clears: document.querySelector('#meta-clears')?.textContent.trim(),
    kills: document.querySelector('#meta-kills')?.textContent.trim(),
  }));
  check("title meta DOM shows no records ('—' / 0 / 0)", metaDom.best === '—' && metaDom.clears === '0' && metaDom.kills === '0', metaDom);
  const win1 = await p.evaluateFn(() => ({ iw: window.innerWidth, ih: window.innerHeight }));
  check('viewport is 1280x720', win1.iw === 1280 && win1.ih === 720, win1);
  const canvas1 = await canvasStats(p);
  const expectedW1 = Math.round(canvas1.cssWidth * Math.min(canvas1.dpr, 2));
  const expectedH1 = Math.round(canvas1.cssHeight * Math.min(canvas1.dpr, 2));
  check(
    'canvas backing store matches 1280x720 viewport (DPR-capped)',
    canvas1.cssWidth === 1280 && canvas1.cssHeight === 720 && canvas1.width === expectedW1 && canvas1.height === expectedH1,
    canvas1,
  );
  check(
    'title canvas rendered non-blank with rich showcase feed (opaque, high variance/distinct, bright coverage)',
    isShowcaseCanvasRich(canvas1),
    canvas1,
  );
  await delay(320);
  const canvas1b = await canvasStats(p);
  const titleAnimDiff = gridDiff(canvas1.grid, canvas1b.grid);
  check(
    'title canvas animates over ~300ms (showcase/grain sample changes)',
    canvas1.hash !== canvas1b.hash || titleAnimDiff > 0.25,
    { hashA: canvas1.hash, hashB: canvas1b.hash, gridDiff: +titleAnimDiff.toFixed(3), brightA: canvas1.bright170, brightB: canvas1b.bright170 },
  );
  const tmTitle = await telemetryInfo(p);
  check(
    'title .telemetry present (aria-hidden, pointer-events:none on self+children, live #tm-nav/#tm-rng/#tm-time)',
    tmTitle.exists === true &&
      tmTitle.hidden === false &&
      tmTitle.ariaHidden === 'true' &&
      tmTitle.pointerEvents === 'none' &&
      tmTitle.childPointerEventsNone === true &&
      /^(HOLD|TRACK)$/.test(tmTitle.values.nav || '') &&
      /^\[RNG .+\]$/.test(tmTitle.values.rng || '') &&
      /^\d{2}:\d{2}:\d{2}$/.test(tmTitle.values.time || ''),
    tmTitle,
  );
  check(
    'title .feed-frame exists with pointer-events:none on self+children and full-viewport coverage',
    tmTitle.frame.exists === true &&
      tmTitle.frame.ariaHidden === 'true' &&
      tmTitle.frame.pointerEvents === 'none' &&
      tmTitle.frame.childPointerEventsNone === true &&
      tmTitle.frame.rect.w >= 1279 &&
      tmTitle.frame.rect.h >= 719,
    tmTitle.frame,
  );
  const telHitTitle = await hitAtTelemetry(p);
  const frameHitTitle = await hitAtPoint(p, 640, 7);
  check(
    'telemetry corner + feed-frame top bar do not block canvas input on title (elementFromPoint === #game-canvas)',
    telHitTitle.hitId === 'game-canvas' && frameHitTitle.hitId === 'game-canvas',
    { telemetry: telHitTitle, feedFrame: frameHitTitle },
  );
  const ov1 = await overflowInfo(p);
  check('no page overflow at 1280x720 (title)', ov1.ok, ov1);
  await p.screenshot('01-title-1280x720', 1280, 720);

  /* ---------------------------------------------------------------- */
  section('2. Settings from title');
  await p.clickSelector('#btn-title-settings');
  await p.waitFor("window.__afterheatDebug.getUi().modal === 'settings'", 3000, "ui.modal === 'settings'");
  await p.waitVisible('#modal-settings');
  const mSet = await p.dom('#modal-settings');
  const mLayer = await p.dom('#modal-layer');
  const mPause = await p.dom('#modal-pause');
  const mHelp = await p.dom('#modal-help');
  check('#modal-layer visible and #modal-settings shown', mLayer.visible && !mLayer.hidden && mSet.visible, { layer: mLayer.visible, settings: mSet.visible });
  check('other modal sections hidden while settings open', !mPause.visible && !mHelp.visible, { pause: mPause.visible, help: mHelp.visible });

  await setRangeValue(p, '#setting-volume', 40);
  await p.waitFor('Math.abs(window.__afterheatDebug.getUi().settings.volume - 0.4) < 1e-9', 3000, 'ui.settings.volume === 0.4 after range input');
  await setCheckbox(p, '#setting-muted', true);
  await p.waitFor('window.__afterheatDebug.getUi().settings.muted === true', 3000, 'ui.settings.muted === true after change');
  await setCheckbox(p, '#setting-grain', false);
  await p.waitFor('window.__afterheatDebug.getUi().settings.grain === false', 3000, 'ui.settings.grain === false after change');
  await p.nextFrames(2);

  s = await snapshot(p);
  const changedSettings = { volume: 0.4, muted: true, grain: false, shake: true, reducedMotion: false };
  check(
    'changing volume/muted/grain updates debug ui.settings',
    sameSettings(s.ui.settings, changedSettings),
    { ui: s.ui.settings },
  );
  check(
    'changing volume/muted/grain persists to localStorage zdefence.settings.v1',
    sameSettings(s.lsSettings, changedSettings),
    { ls: s.lsSettings },
  );
  const controls = await p.evaluateFn(() => ({
    volume: document.querySelector('#setting-volume')?.value,
    volumeText: document.querySelector('#setting-volume-value')?.textContent.trim(),
    muted: document.querySelector('#setting-muted')?.checked,
    grain: document.querySelector('#setting-grain')?.checked,
  }));
  check('settings controls reflect changes (slider 40 / output 40 / muted on / grain off)', controls.volume === '40' && controls.volumeText === '40' && controls.muted === true && controls.grain === false, controls);

  await p.clickSelector('#modal-settings .modal__foot [data-action="close-modal"]');
  await p.waitFor("window.__afterheatDebug.getUi().modal === null", 3000, 'modal closed via footer close button');
  await p.nextFrames(2);
  const layerClosed = await p.dom('#modal-layer');
  const setClosed = await p.dom('#modal-settings');
  check('closing via footer primary button hides modal (#modal-layer + #modal-settings hidden)', layerClosed.hidden && !layerClosed.visible && !setClosed.visible, { layerHidden: layerClosed.hidden, settingsVisible: setClosed.visible });

  // Restore volume 70 and grain true via UI; muted stays toggled on as a persisted non-default setting.
  await p.clickSelector('#btn-title-settings');
  await p.waitFor("window.__afterheatDebug.getUi().modal === 'settings'", 3000, 'settings reopened');
  await p.waitVisible('#modal-settings');
  await p.nextFrames(2);
  const reopened = await p.evaluateFn(() => ({
    volume: document.querySelector('#setting-volume')?.value,
    volumeText: document.querySelector('#setting-volume-value')?.textContent.trim(),
    muted: document.querySelector('#setting-muted')?.checked,
    grain: document.querySelector('#setting-grain')?.checked,
  }));
  check('reopened settings controls show stored values (40 / 40 / muted on / grain off)', reopened.volume === '40' && reopened.volumeText === '40' && reopened.muted === true && reopened.grain === false, reopened);
  await setRangeValue(p, '#setting-volume', 70);
  await setCheckbox(p, '#setting-grain', true);
  await p.waitFor('Math.abs(window.__afterheatDebug.getUi().settings.volume - 0.7) < 1e-9 && window.__afterheatDebug.getUi().settings.grain === true', 3000, 'settings restored (volume 0.7, grain true)');
  s = await snapshot(p);
  check(
    'restored settings (volume 0.7, grain true, muted true) in ui.settings and localStorage',
    sameSettings(s.ui.settings, EXPECTED_SETTINGS) && sameSettings(s.lsSettings, EXPECTED_SETTINGS),
    { ui: s.ui.settings, ls: s.lsSettings, expected: EXPECTED_SETTINGS },
  );
  await p.clickSelector('#modal-settings .modal__foot [data-action="close-modal"]');
  await p.waitFor("window.__afterheatDebug.getUi().modal === null", 3000, 'settings closed again');
  await p.nextFrames(2);
  check('settings interaction created no run save and stayed on title', s.save === null && s.rawSave === null && s.ui.hasSave === false && s.screen === 'title', { save: s.save, hasSave: s.ui.hasSave, screen: s.screen });

  // #btn-title-help still opens the controls modal and closes cleanly.
  await p.clickSelector('#btn-title-help');
  await p.waitFor("window.__afterheatDebug.getUi().modal === 'help'", 3000, "#btn-title-help sets ui.modal === 'help'");
  await p.waitVisible('#modal-help');
  await p.nextFrames(2);
  const helpDom = await p.evaluateFn(() => {
    const shown = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return false;
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return !el.hidden && cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0;
    };
    const help = document.querySelector('#modal-help');
    return {
      modal: window.__afterheatDebug.getUi().modal,
      helpVisible: shown('#modal-help'),
      settingsVisible: shown('#modal-settings'),
      pauseVisible: shown('#modal-pause'),
      rows: help ? help.querySelectorAll('.help-table tbody tr').length : 0,
      title: document.querySelector('#modal-help-title')?.textContent.trim(),
    };
  });
  check(
    '#btn-title-help opens help modal (visible, other modals hidden, controls table present)',
    helpDom.modal === 'help' && helpDom.helpVisible && !helpDom.settingsVisible && !helpDom.pauseVisible && helpDom.rows >= 8 && helpDom.title === '조작법',
    helpDom,
  );
  await p.clickSelector('#modal-help .modal__foot [data-action="close-modal"]');
  await p.waitFor("window.__afterheatDebug.getUi().modal === null", 3000, 'help modal closed via footer button');
  await p.nextFrames(2);
  const helpClosed = await p.dom('#modal-help');
  s = await snapshot(p);
  check(
    'closing help modal hides #modal-help and stays on title with no save',
    !helpClosed.visible && s.screen === 'title' && s.save === null && s.ui.hasSave === false,
    { helpVisible: helpClosed.visible, screen: s.screen, hasSave: s.ui.hasSave },
  );

  /* ---------------------------------------------------------------- */
  section('3. New game + tutorial');
  const beforeNew = await snapshot(p);
  check('tutorial not visible on title before first play', beforeNew.ui.tutorialVisible === false && beforeNew.ui.meta.tutorialSeen === false, { tutorialVisible: beforeNew.ui.tutorialVisible, meta: beforeNew.ui.meta });
  await p.nextFrames(4);
  await delay(120);
  const titleBeforeNew = await canvasStats(p);
  const ovBeforeNew = await overlaySnapshot(p);
  check('title overlay still attractMode before #btn-title-new', isAttractOverlayEmpty(ovBeforeNew), ovBeforeNew);
  await p.clickSelector('#btn-title-new');
  await p.waitFor("(() => { const d = window.__afterheatDebug; return d.getScreen() === 'playing' && d.getUi().screen === 'playing' && d.getState().phase === 'prep'; })()", 5000, "playing + prep after clicking #btn-title-new");
  await p.waitFor('window.__afterheatDebug.getUi().tutorialVisible === true', 2500, 'ui.tutorialVisible === true on first play');
  await p.waitVisible('#tutorial-panel');
  await p.nextFrames(2);

  s = await snapshot(p);
  const ovNewGame = await overlaySnapshot(p);
  check(
    'new game transition: overlay attractMode false, showPathPreview true, pathPreview non-null, no tool/validCells',
    isPrepOverlayNoTool(ovNewGame) && ovNewGame.attractMode === false && ovNewGame.showPathPreview === true && ovNewGame.validCellsCount === 0,
    ovNewGame,
  );
  const titleAfterNew = await p.dom('#title-screen');
  check('new game transition: title DOM hidden (#title-screen hidden + not visible)', titleAfterNew.hidden === true && !titleAfterNew.visible, titleAfterNew);
  const prepCanvasNew = await canvasStats(p);
  const titleToPrepDiff = gridDiff(titleBeforeNew.grid, prepCanvasNew.grid);
  check(
    'new game canvas changed from title showcase to rendered world (real world non-blank)',
    prepCanvasNew.alphaRatio > 0.98 &&
      prepCanvasNew.variance > 80 &&
      prepCanvasNew.distinct > 50 &&
      prepCanvasNew.hash !== titleBeforeNew.hash &&
      titleToPrepDiff > 5 &&
      (titleBeforeNew.variance > prepCanvasNew.variance * 1.3 || titleBeforeNew.bright170 > prepCanvasNew.bright170 * 2),
    {
      title: { variance: titleBeforeNew.variance, distinct: titleBeforeNew.distinct, bright170: titleBeforeNew.bright170, mean: titleBeforeNew.mean },
      prep: { variance: prepCanvasNew.variance, distinct: prepCanvasNew.distinct, bright170: prepCanvasNew.bright170, mean: prepCanvasNew.mean },
      gridDiff: +titleToPrepDiff.toFixed(3),
    },
  );
  check('new game starts in prep phase, wave 1, scrap 220, non-endless', s.state.phase === 'prep' && s.state.wave === 1 && s.state.scrap === 220 && s.state.endless === false, { phase: s.state.phase, wave: s.state.wave, scrap: s.state.scrap, endless: s.state.endless });
  check('fresh run: 0 barricades, 0 towers, full base HP, zero stats', s.state.barricades.length === 0 && s.state.towers.length === 0 && s.state.base.hp === s.state.base.maxHp && s.state.base.hp > 0 && s.state.stats.kills === 0 && s.state.stats.enemiesBreached === 0, { barricades: s.state.barricades.length, towers: s.state.towers.length, base: s.state.base, stats: s.state.stats });
  const hudDom = await p.dom('#hud-layer');
  const prepDock = await p.dom('#prep-dock');
  const tutPanel = await p.dom('#tutorial-panel');
  check('HUD shown, prep dock shown, title hidden', hudDom.visible && !hudDom.hidden && prepDock.visible && !titleAfterNew.visible, { hud: hudDom.visible, prepDock: prepDock.visible, titleVisible: titleAfterNew.visible });
  const hudWave = await p.dom('#hud-wave');
  const hudScrap = await p.dom('#hud-scrap');
  check('HUD wave/scrap text shows 01 / 220', hudWave.text === '01' && hudScrap.text === '220', { wave: hudWave.text, scrap: hudScrap.text });
  const waveTotalPrep1 = await p.dom('#wave-total');
  check('prep wave 1 HUD preview shows wave 1 total 13 (#wave-total "총 13")', waveTotalPrep1.text === '총 13', { waveTotal: waveTotalPrep1.text });
  check('#tutorial-panel visible on first play', tutPanel.visible && s.ui.tutorialVisible === true, { panelVisible: tutPanel.visible, tutorialVisible: s.ui.tutorialVisible });
  check('autosave created at new game (wave 1, scrap 220, version 1) in debug + localStorage', !!s.save && s.save.version === 1 && s.save.wave === 1 && s.save.scrap === 220 && !!s.lsSave && s.lsSave.wave === 1 && s.lsSave.scrap === 220 && s.ui.hasSave === true, { save: s.save && { version: s.save.version, wave: s.save.wave, scrap: s.save.scrap }, lsWave: s.lsSave && s.lsSave.wave, hasSave: s.ui.hasSave });

  await p.clickSelector('#tutorial-panel [data-action="dismiss-tutorial"]');
  await p.waitFor('window.__afterheatDebug.getUi().tutorialVisible === false', 3000, 'tutorial dismissed');
  await p.nextFrames(2);
  s = await snapshot(p);
  const tutAfter = await p.dom('#tutorial-panel');
  check('tutorial panel hidden after dismiss', !tutAfter.visible && s.ui.tutorialVisible === false, { panelVisible: tutAfter.visible, tutorialVisible: s.ui.tutorialVisible });
  check('meta.tutorialSeen true in debug UI and localStorage zdefence.meta.v1', s.ui.meta.tutorialSeen === true && !!s.lsMeta && s.lsMeta.tutorialSeen === true, { uiMeta: s.ui.meta, lsMeta: s.lsMeta });
  check('save still wave 1 after dismissing tutorial', !!s.save && s.save.wave === 1 && !!s.lsSave && s.lsSave.wave === 1, { wave: s.save && s.save.wave });

  // Prep telemetry is visible and reflects live state; its corner hit-tests through to the canvas.
  const tmPrep1 = await telemetryInfo(p);
  check(
    'prep wave 1 telemetry visible with live values (HOLD / WG-01 / WG-01C / PREP / bracket RNG)',
    telemetryVisibleOk(tmPrep1) &&
      tmPrep1.values.nav === 'HOLD' &&
      tmPrep1.values.pt === 'WG-01' &&
      tmPrep1.values.lat === 'WG-01C' &&
      tmPrep1.values.ctrl === 'PREP' &&
      /^\[RNG .+\]$/.test(tmPrep1.values.rng || ''),
    tmPrep1,
  );
  const prepTelHit = await hitAtTelemetry(p);
  check(
    'prep telemetry overlay does not block canvas (top-left telemetry block hit-tests to #game-canvas)',
    prepTelHit.hitId === 'game-canvas',
    { hit: prepTelHit, telemetry: { display: tmPrep1.display, rect: tmPrep1.rect } },
  );

  /* ---------------------------------------------------------------- */
  section('4. Prep build (barricade + pistol via real clicks)');
  const barricadeCells = await p.evaluate("window.__afterheatDebug.getValidCells('barricade')");
  check('getValidCells("barricade") returns buildable cells', Array.isArray(barricadeCells) && barricadeCells.length > 0, { count: Array.isArray(barricadeCells) ? barricadeCells.length : barricadeCells });
  const bCell = barricadeCells[0];

  await p.clickSelector('[data-tool="barricade"]');
  await p.waitFor("window.__afterheatDebug.getUi().activeTool === 'barricade'", 2000, "tool card barricade sets activeTool === 'barricade'");
  await p.nextFrames(2);
  const barCard = await p.dom('[data-tool="barricade"]');
  check('barricade tool card shows selected (aria-pressed=true + .is-selected)', barCard.ariaPressed === 'true' && barCard.classes.includes('is-selected'), { pressed: barCard.ariaPressed, classes: barCard.classes });
  const ovBarTool = await overlaySnapshot(p);
  check(
    'prep overlay reflects selected barricade tool (attractMode false, activeTool barricade, validCells > 0, pathPreview on)',
    ovBarTool.attractMode === false && ovBarTool.activeTool === 'barricade' && ovBarTool.validCellsCount > 0 && ovBarTool.showPathPreview === true && ovBarTool.pathPreviewNull === false,
    ovBarTool,
  );

  const bTarget = await cellPoint(p, bCell);
  check('findCellClient(valid barricade cell) returns a canvas-visible point', !!bTarget.pt && Number.isFinite(bTarget.pt.x) && Number.isFinite(bTarget.pt.y) && !!bTarget.hit && bTarget.hit.id === 'game-canvas', { cell: bCell, pt: bTarget.pt, hit: bTarget.hit });
  await p.clickPoint(bTarget.pt.x, bTarget.pt.y);
  await p.waitFor('window.__afterheatDebug.getState().barricades.length === 1', 3000, 'barricade placed via canvas click');
  await p.nextFrames(2);
  s = await snapshot(p);
  check('barricade placed at chosen cell (tier 1)', s.state.barricades.length === 1 && s.state.barricades[0].cell.x === bCell.x && s.state.barricades[0].cell.y === bCell.y && s.state.barricades[0].tier === 1, { barricades: s.state.barricades.map((b) => ({ cell: b.cell, tier: b.tier })), expected: bCell });
  check('scrap deducted 220 -> 200 after barricade (cost 20)', s.state.scrap === 200, { scrap: s.state.scrap });
  check('autosave updated after barricade (wave 1, scrap 200, 1 barricade) in getSave + localStorage', !!s.save && s.save.wave === 1 && s.save.scrap === 200 && s.save.barricades.length === 1 && !!s.lsSave && s.lsSave.scrap === 200 && s.lsSave.barricades.length === 1, { save: s.save && { wave: s.save.wave, scrap: s.save.scrap, barricades: s.save.barricades.length }, lsSave: s.lsSave && { scrap: s.lsSave.scrap, barricades: s.lsSave.barricades.length } });

  const pistolCells = await p.evaluate("window.__afterheatDebug.getValidCells('pistol')");
  check('getValidCells("pistol") returns vacant pads', Array.isArray(pistolCells) && pistolCells.length > 0, { count: Array.isArray(pistolCells) ? pistolCells.length : pistolCells });
  const pCell = pistolCells[0];
  await p.pressKey('2', 'Digit2', 50);
  await p.waitFor("window.__afterheatDebug.getUi().activeTool === 'pistol'", 2000, "digit key 2 selects pistol tool");
  await p.nextFrames(2);
  const pistolCard = await p.dom('[data-tool="pistol"]');
  check('Digit2 selects pistol tool card (aria-pressed=true + .is-selected)', pistolCard.ariaPressed === 'true' && pistolCard.classes.includes('is-selected'), { pressed: pistolCard.ariaPressed, classes: pistolCard.classes });

  const pTarget = await cellPoint(p, pCell);
  check('findCellClient(valid pistol pad) returns a canvas-visible point', !!pTarget.pt && Number.isFinite(pTarget.pt.x) && Number.isFinite(pTarget.pt.y) && !!pTarget.hit && pTarget.hit.id === 'game-canvas', { cell: pCell, pt: pTarget.pt, hit: pTarget.hit });
  await p.clickPoint(pTarget.pt.x, pTarget.pt.y);
  await p.waitFor('window.__afterheatDebug.getState().towers.length === 1', 3000, 'pistol tower built via canvas click');
  await p.nextFrames(2);
  s = await snapshot(p);
  check('pistol tower built (type pistol, level 1) on chosen pad', s.state.towers.length === 1 && s.state.towers[0].type === 'pistol' && s.state.towers[0].level === 1 && s.state.towers[0].cell.x === pCell.x && s.state.towers[0].cell.y === pCell.y, { towers: s.state.towers.map((t) => ({ type: t.type, level: t.level, cell: t.cell })), expected: pCell });
  check('scrap deducted 200 -> 140 after pistol tower (cost 60)', s.state.scrap === 140, { scrap: s.state.scrap });
  check('autosave updated after pistol (wave 1, scrap 140, 1 barricade, 1 tower) in getSave + localStorage', !!s.save && s.save.wave === 1 && s.save.scrap === 140 && s.save.barricades.length === 1 && s.save.towers.length === 1 && s.save.towers[0].type === 'pistol' && !!s.lsSave && s.lsSave.scrap === 140 && s.lsSave.towers.length === 1, { save: s.save && { wave: s.save.wave, scrap: s.save.scrap, barricades: s.save.barricades.length, towers: s.save.towers.length }, lsSave: s.lsSave && { scrap: s.lsSave.scrap, towers: s.lsSave.towers.length } });
  await p.screenshot('02-prep-built-1280x720', 1280, 720);

  // Optional negative: selecting barricade and clicking an invalid cell shows an error toast; right click cancels the tool.
  await p.clickSelector('[data-tool="barricade"]');
  await p.waitFor("window.__afterheatDebug.getUi().activeTool === 'barricade'", 2000, "barricade tool selected for invalid-click test");
  const invalid = await p.evaluate(`(() => {
    const d = window.__afterheatDebug;
    const valid = d.getValidCells('barricade');
    const validSet = new Set(valid.map((c) => c.x + ',' + c.y));
    for (let y = 0; y < 10; y += 1) {
      for (let x = 0; x < 14; x += 1) {
        if (validSet.has(x + ',' + y)) continue;
        const pt = d.findCellClient({ x, y });
        if (!pt) continue;
        const hit = document.elementFromPoint(pt.x, pt.y);
        if (hit && hit.id === 'game-canvas') return { cell: { x, y }, pt };
      }
    }
    return null;
  })()`);
  check('found a non-buildable in-grid cell clickable on canvas', !!invalid, invalid);
  await p.clickPoint(invalid.pt.x, invalid.pt.y);
  let toastShown = false;
  try {
    await p.waitFor(
      `(() => { const el = document.querySelector('#toast-stack .toast'); if (!el) return false; const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.display !== 'none' && parseFloat(cs.opacity) > 0.01; })()`,
      2000,
      'error toast visible after invalid placement click',
    );
    toastShown = true;
  } catch (err) {
    check('invalid cell click shows an error toast', false, err.message);
  }
  if (toastShown) {
    const toast = await p.evaluateFn(() => {
      const el = document.querySelector('#toast-stack .toast');
      return el
        ? { text: (el.textContent || '').trim(), tone: el.dataset ? el.dataset.tone : null, classes: typeof el.className === 'string' ? el.className : '' }
        : null;
    });
    check(
      'invalid cell click shows error toast and leaves scrap/barricades unchanged',
      !!toast && toast.text.length > 0 && (toast.tone === 'error' || toast.classes.includes('toast--error')),
      toast,
    );
    const afterInvalid = await p.evaluateFn(() => {
      const st = window.__afterheatDebug.getState();
      return { scrap: st.scrap, barricades: st.barricades.length, towers: st.towers.length };
    });
    check('invalid placement did not change scrap or barricades (still 140 / 1)', afterInvalid.scrap === 140 && afterInvalid.barricades === 1 && afterInvalid.towers === 1, afterInvalid);
  }
  await p.clickPoint(invalid.pt.x, invalid.pt.y, 'right');
  await p.waitFor("window.__afterheatDebug.getUi().activeTool === null", 2000, 'right click cancels active tool');
  await p.nextFrames(2);
  const barCardAfter = await p.dom('[data-tool="barricade"]');
  check('right click clears tool selection (activeTool null, card aria-pressed=false)', barCardAfter.ariaPressed === 'false' && !barCardAfter.classes.includes('is-selected'), { pressed: barCardAfter.ariaPressed, classes: barCardAfter.classes });
  const ovAfterCancel = await overlaySnapshot(p);
  check(
    'prep overlay cleared after right click (activeTool null, validCells 0, pathPreview still on)',
    ovAfterCancel.attractMode === false && ovAfterCancel.activeTool === null && ovAfterCancel.validCellsCount === 0 && ovAfterCancel.showPathPreview === true && ovAfterCancel.pathPreviewNull === false,
    ovAfterCancel,
  );

  /* ---------------------------------------------------------------- */
  section('5. Wave 1 combat (real simulation)');
  await p.pressKey('Enter', 'Enter', 13);
  await p.waitFor("(() => { const st = window.__afterheatDebug.getState(); return st.phase === 'combat' && st.wave === 1 && !!st.waveRuntime; })()", 3000, 'Enter starts wave 1 combat');
  await p.nextFrames(2);
  s = await snapshot(p);
  check('Enter starts wave 1 combat (phase combat, wave 1, screen playing)', s.state.phase === 'combat' && s.state.wave === 1 && s.ui.screen === 'playing', { phase: s.state.phase, wave: s.state.wave, screen: s.ui.screen });
  const rt1 = s.state.waveRuntime;
  check('waveStart runtime exists: wave 1 with 13 scheduled enemies (total === 13, entries == total)', !!rt1 && rt1.wave === 1 && rt1.total === 13 && rt1.entries.length === 13 && rt1.total === rt1.entries.length, rt1 && { wave: rt1.wave, total: rt1.total, entries: rt1.entries.length, elapsed: rt1.elapsed });
  const combatDock = await p.dom('#combat-dock');
  const prepDockCombat = await p.dom('#prep-dock');
  check('combat dock shown and prep dock hidden during combat', combatDock.visible && !prepDockCombat.visible, { combatDock: combatDock.visible, prepDock: prepDockCombat.visible });

  let bannerOk = false;
  try {
    await p.waitFor(
      "(() => { const el = document.querySelector('#wave-banner'); if (!el) return false; const cs = getComputedStyle(el); return el.classList.contains('is-visible') && cs.visibility !== 'hidden' && parseFloat(cs.opacity) > 0.01; })()",
      1500,
      'waveStart banner visible',
    );
    bannerOk = true;
  } catch (err) {
    check('waveStart banner appears', false, err.message);
  }
  if (bannerOk) {
    const banner = await p.dom('#wave-banner');
    const bannerKicker = await p.dom('#wave-banner-kicker');
    const bannerTitle = await p.dom('#wave-banner-title');
    const bannerSub = await p.dom('#wave-banner-sub');
    check('waveStart banner shows WAVE 01 with wave name and 13개체 count', /WAVE\s*0?1\b/.test(bannerKicker.text) && bannerTitle.text.length > 0 && /13개체/.test(bannerSub.text), { kicker: bannerKicker.text, title: bannerTitle.text, sub: bannerSub.text, tone: banner.dataTone });
  }

  await p.pressKey('f', 'KeyF', 70);
  await p.waitFor('window.__afterheatDebug.getUi().speed === 2', 2000, 'F key toggles speed to 2');
  await p.nextFrames(2);
  const speed2 = {
    speed: await p.evaluate('window.__afterheatDebug.getUi().speed'),
    label: (await p.dom('#speed-label')).text,
    pressed: (await p.dom('#btn-speed')).ariaPressed,
    classes: (await p.dom('#btn-speed')).classes,
  };
  check('F key sets speed 2 (#speed-label "2x", #btn-speed active)', speed2.speed === 2 && speed2.label === '2x' && (speed2.pressed === 'true' || speed2.classes.includes('is-active')), speed2);

  await p.waitFor('window.__afterheatDebug.getState().enemies.length > 0', 4000, 'wave 1 enemies spawned for combat telemetry');
  await p.nextFrames(2);
  const combatTelemetry1 = await p.evaluateFn(() => {
    const d = window.__afterheatDebug;
    const st = d.getState();
    const o = d.getOverlay();
    const root = document.querySelector('#ui-root .telemetry') || document.querySelector('.telemetry');
    const cs = root ? getComputedStyle(root) : null;
    const txt = (id) => {
      const el = document.querySelector(id);
      return el ? (el.textContent || '').trim() : null;
    };
    return {
      phase: st.phase,
      wave: st.wave,
      enemies: st.enemies.length,
      nav: txt('#tm-nav'),
      pt: txt('#tm-pt'),
      lat: txt('#tm-lat'),
      rng: txt('#tm-rng'),
      ctrl: txt('#tm-ctrl'),
      cam: txt('#tm-cam'),
      spd: txt('#tm-spd'),
      dest: txt('#tm-dest'),
      telemetryHidden: root ? root.hidden === true : null,
      telemetryDisplay: cs ? cs.display : null,
      overlay: o
        ? {
            attractMode: o.attractMode === true,
            activeTool: o.activeTool,
            activeAbility: o.activeAbility,
            selected: o.selected,
            validCellsCount: Array.isArray(o.validCells) ? o.validCells.length : -1,
            pathPreviewNull: o.pathPreview === null,
            showPathPreview: o.showPathPreview === true,
          }
        : null,
    };
  });
  check(
    'wave 1 combat overlay: attractMode false, no tool/validCells, path preview + pathPreview cleared',
    !!combatTelemetry1.overlay &&
      combatTelemetry1.overlay.attractMode === false &&
      combatTelemetry1.overlay.activeTool === null &&
      combatTelemetry1.overlay.selected === null &&
      combatTelemetry1.overlay.validCellsCount === 0 &&
      combatTelemetry1.overlay.pathPreviewNull === true &&
      combatTelemetry1.overlay.showPathPreview === false,
    combatTelemetry1.overlay,
  );
  check(
    'combat telemetry visible and tracks live state (TRACK / WG-01 / WG-01C / CMBT / LIVE / 2.0X / numeric RNG)',
    combatTelemetry1.enemies > 0 &&
      combatTelemetry1.telemetryHidden === false &&
      combatTelemetry1.telemetryDisplay !== 'none' &&
      combatTelemetry1.nav === 'TRACK' &&
      combatTelemetry1.pt === 'WG-01' &&
      combatTelemetry1.lat === 'WG-01C' &&
      combatTelemetry1.ctrl === 'CMBT' &&
      combatTelemetry1.cam === '02 // LIVE' &&
      combatTelemetry1.spd === '2.0X' &&
      /^\[RNG \d+\.\d+\]$/.test(combatTelemetry1.rng || '') &&
      /^\d+T$/.test(combatTelemetry1.dest || ''),
    combatTelemetry1,
  );

  const waitStart = Date.now();
  await p.waitFor('(() => { const st = window.__afterheatDebug.getState(); return st.stats.kills > 0 || st.stats.enemiesBreached > 0; })()', 25000, 'real combat casualty (kills > 0 or breaches > 0)');
  const waitedMs = Date.now() - waitStart;
  const combat1 = await p.evaluateFn(() => {
    const st = window.__afterheatDebug.getState();
    const rt = st.waveRuntime;
    return {
      phase: st.phase,
      wave: st.wave,
      kills: st.stats.kills,
      breaches: st.stats.enemiesBreached,
      scrap: st.scrap,
      enemies: st.enemies.length,
      rt: rt ? { wave: rt.wave, total: rt.total, killed: rt.killed, breached: rt.breached, nextIndex: rt.nextIndex, elapsed: +rt.elapsed.toFixed(2) } : null,
    };
  });
  check('real combat produced kills or breaches at 2x speed (no skip used)', combat1.kills > 0 || combat1.breaches > 0, { ...combat1, waitedMs });
  check('waveRuntime exists during combat with total > 0', !!combat1.rt && combat1.rt.total > 0 && combat1.rt.wave === 1, combat1.rt);
  let killsOk = combat1.kills > 0;
  let killsErr = null;
  if (!killsOk) {
    try {
      await p.waitFor('window.__afterheatDebug.getState().stats.kills > 0', 15000, 'first real kill');
      killsOk = true;
    } catch (err) {
      killsErr = err.message;
    }
  }
  check('real combat recorded at least one kill', killsOk, killsErr || undefined);

  const beforeF2 = await p.evaluateFn(() => {
    const st = window.__afterheatDebug.getState();
    return { phase: st.phase, wave: st.wave };
  });
  await p.pressKey('f', 'KeyF', 70);
  if (beforeF2.phase === 'combat') {
    await p.waitFor('window.__afterheatDebug.getUi().speed === 1', 2000, 'F key toggles speed back to 1');
    await p.nextFrames(2);
    const speed1 = {
      speed: await p.evaluate('window.__afterheatDebug.getUi().speed'),
      label: (await p.dom('#speed-label')).text,
    };
    check('F key toggles speed back to 1 (#speed-label "1x")', speed1.speed === 1 && speed1.label === '1x', speed1);
  } else {
    check('F key toggles speed back to 1 (#speed-label "1x")', false, `wave left combat before speed toggle: ${safeJson(beforeF2)}`);
  }
  await p.nextFrames(2);
  s = await snapshot(p);
  check('wave 1 still in combat with live enemies and runtime before abilities', s.state.phase === 'combat' && s.state.wave === 1 && s.state.enemies.length > 0 && !!s.state.waveRuntime && s.state.waveRuntime.total > 0, { phase: s.state.phase, wave: s.state.wave, enemies: s.state.enemies.length, rt: s.state.waveRuntime && { total: s.state.waveRuntime.total, killed: s.state.waveRuntime.killed, nextIndex: s.state.waveRuntime.nextIndex, elapsed: +s.state.waveRuntime.elapsed.toFixed(2) } });
  await p.screenshot('03-combat-1280x720', 1280, 720);

  /* ---------------------------------------------------------------- */
  section('6. Pause/resume + abilities + pause modal');
  await p.pressKey(' ', 'Space', 32);
  await p.waitFor('window.__afterheatDebug.getUi().paused === true', 2000, 'Space pauses (ui.paused true)');
  await p.nextFrames(2);
  const pausedChip = await p.dom('#hud-paused');
  const topbar = await p.dom('#topbar');
  check('Space pause shown in HUD (#hud-paused visible, #topbar .is-paused)', pausedChip.visible && !pausedChip.hidden && topbar.classes.includes('is-paused'), { chipVisible: pausedChip.visible, topbarClasses: topbar.classes });
  const tPause0 = await p.evaluate('window.__afterheatDebug.getState().totalTime');
  await delay(500);
  const duringPause = await p.evaluateFn(() => ({ totalTime: window.__afterheatDebug.getState().totalTime, paused: window.__afterheatDebug.getUi().paused }));
  check('paused simulation is frozen (totalTime unchanged after 500ms)', duringPause.totalTime === tPause0 && duringPause.paused === true, { t0: tPause0, t1: duringPause.totalTime, paused: duringPause.paused });

  // FB-07 (R4-03): while Space-paused (ui.paused=true, modal null) abilities, shortcuts,
  // ability button clicks and canvas pointer input must all be ignored.
  const PAUSED_SNAP = `(() => {
    const d = window.__afterheatDebug;
    const st = d.getState();
    const ui = d.getUi();
    return {
      abilities: st.abilities,
      scrap: st.scrap,
      towers: st.towers.length,
      barricades: st.barricades.length,
      baseHp: st.base.hp,
      activeTool: ui.activeTool,
      activeAbility: ui.activeAbility,
      selected: ui.selected,
      basePanelOpen: ui.basePanelOpen,
      speed: ui.speed,
      phase: st.phase,
      wave: st.wave,
      paused: ui.paused,
      modal: ui.modal,
    };
  })()`;
  const prePausedInput = await p.evaluate(PAUSED_SNAP);
  await p.pressKey('e', 'KeyE', 69);
  await p.pressKey('q', 'KeyQ', 81);
  await p.pressKey('f', 'KeyF', 70);
  await p.pressKey('1', 'Digit1', 49);
  await p.pressKey('5', 'Digit5', 53);
  await p.pressKey('Escape', 'Escape', 27);
  await p.clickSelector('[data-ability="overdrive"]');
  const pausedCanvasPoint = await p.evaluate(`(() => {
    const c = document.querySelector('#game-canvas');
    const r = c.getBoundingClientRect();
    return { x: Math.round(r.left + r.width * 0.5), y: Math.round(r.top + r.height * 0.45) };
  })()`);
  await p.clickPoint(pausedCanvasPoint.x, pausedCanvasPoint.y);
  await p.clickPoint(pausedCanvasPoint.x + 44, pausedCanvasPoint.y + 22, 'right');
  await p.nextFrames(3);
  const postPausedInput = await p.evaluate(PAUSED_SNAP);
  check(
    'Space-paused: E/Q/F/1/5/Esc, ability button click and canvas clicks are ignored (abilities/defenses/selection/speed unchanged, still paused)',
    JSON.stringify(postPausedInput) === JSON.stringify(prePausedInput) &&
      postPausedInput.paused === true &&
      postPausedInput.modal === null &&
      postPausedInput.abilities.cooldown.flare === 0 &&
      postPausedInput.abilities.cooldown.overdrive === 0 &&
      postPausedInput.abilities.overdriveTimer === 0 &&
      postPausedInput.activeAbility === null &&
      postPausedInput.activeTool === null &&
      postPausedInput.speed === 1,
    { before: prePausedInput, after: postPausedInput },
  );
  const pausedChipStill = await p.dom('#hud-paused');
  check('still paused after ignored inputs (#hud-paused visible)', pausedChipStill.visible && !pausedChipStill.hidden, { visible: pausedChipStill.visible });

  await p.pressKey(' ', 'Space', 32);
  await p.waitFor('window.__afterheatDebug.getUi().paused === false', 2000, 'Space resumes (ui.paused false)');
  await p.nextFrames(2);
  const chipUnpaused = await p.dom('#hud-paused');
  check('#hud-paused hidden after resuming', !chipUnpaused.visible, { visible: chipUnpaused.visible });
  await delay(300);
  const tResume = await p.evaluate('window.__afterheatDebug.getState().totalTime');
  check('simulation resumes and totalTime advances after unpause', tResume > tPause0, { before: tPause0, after: tResume });

  await p.pressKey('e', 'KeyE', 69);
  await p.waitFor('(() => { const a = window.__afterheatDebug.getState().abilities; return a.cooldown.overdrive > 0 || a.overdriveTimer > 0; })()', 2000, 'E activates overdrive');
  await p.nextFrames(2);
  const od = await p.evaluateFn(() => {
    const st = window.__afterheatDebug.getState();
    const btn = document.querySelector('[data-ability="overdrive"]');
    return { cooldown: st.abilities.cooldown.overdrive, timer: st.abilities.overdriveTimer, phase: st.phase, btnClass: btn ? btn.className : null };
  });
  check('E activates overdrive (overdriveTimer > 0; cooldown or timer > 0)', (od.cooldown > 0 || od.timer > 0) && od.timer > 0, od);
  check('overdrive ability card is active (.is-active)', typeof od.btnClass === 'string' && od.btnClass.split(/\s+/).includes('is-active'), od.btnClass);

  await p.pressKey('q', 'KeyQ', 81);
  await p.waitFor("window.__afterheatDebug.getUi().activeAbility === 'flare'", 2000, "Q arms flare targeting (ui.activeAbility === 'flare')");
  await p.nextFrames(2);
  const flareBtn = await p.dom('[data-ability="flare"]');
  check('Q arms flare targeting (card aria-pressed=true + .is-selected)', flareBtn.ariaPressed === 'true' && flareBtn.classes.includes('is-selected'), { pressed: flareBtn.ariaPressed, classes: flareBtn.classes });

  const flareTarget = await p.evaluate(`(() => {
    const d = window.__afterheatDebug;
    const st = d.getState();
    const candidates = [];
    for (const e of st.enemies) candidates.push({ x: Math.floor(e.x), y: Math.floor(e.y), src: 'enemy#' + e.id });
    candidates.push({ x: 7, y: 5, src: 'fallback' }, { x: 6, y: 5, src: 'fallback' }, { x: 7, y: 4, src: 'fallback' });
    for (const c of candidates) {
      if (c.x < 0 || c.y < 0) continue;
      const pt = d.findCellClient({ x: c.x, y: c.y });
      if (!pt) continue;
      const hit = document.elementFromPoint(pt.x, pt.y);
      if (hit && hit.id === 'game-canvas') return { x: c.x, y: c.y, src: c.src, pt };
    }
    return null;
  })()`);
  check('flare target point resolved on canvas (prefers nearest enemy cell)', !!flareTarget, flareTarget);
  if (flareTarget) await p.clickPoint(flareTarget.pt.x, flareTarget.pt.y);
  await p.waitFor("(() => { const d = window.__afterheatDebug; const st = d.getState(); const ui = d.getUi(); return st.abilities.cooldown.flare > 0 && ui.activeAbility === null; })()", 3000, 'flare fired: cooldown > 0 and targeting cleared');
  const flare = await p.evaluateFn(() => {
    const st = window.__afterheatDebug.getState();
    const ui = window.__afterheatDebug.getUi();
    return { cooldown: st.abilities.cooldown.flare, activeAbility: ui.activeAbility, phase: st.phase };
  });
  check('flare click starts cooldown and clears targeting (cooldown.flare > 0, activeAbility null)', flare.cooldown > 0 && flare.activeAbility === null, { ...flare, target: flareTarget && { x: flareTarget.x, y: flareTarget.y, src: flareTarget.src } });

  // Pause modal flow
  await p.clickSelector('#btn-pause');
  await p.waitFor("(() => { const ui = window.__afterheatDebug.getUi(); return ui.modal === 'pause' && ui.paused === true; })()", 3000, '#btn-pause opens pause modal and pauses');
  await p.waitVisible('#modal-pause');
  const pauseDom = await p.dom('#modal-pause');
  const layerPause = await p.dom('#modal-layer');
  check('#modal-pause visible inside #modal-layer, ui.paused true', pauseDom.visible && layerPause.visible && (await p.evaluate('window.__afterheatDebug.getUi().paused')) === true, { pauseVisible: pauseDom.visible, layerVisible: layerPause.visible });
  const tmPauseModal = await telemetryInfo(p);
  check('telemetry hidden while pause modal is open (hidden true, not visible)', telemetryHiddenOk(tmPauseModal), tmPauseModal);

  await p.clickSelector('#modal-pause [data-action="settings"]');
  await p.waitFor("window.__afterheatDebug.getUi().modal === 'settings'", 3000, 'settings opened from pause modal');
  await p.waitVisible('#modal-settings');
  await p.nextFrames(2);
  const setFromPause = await p.evaluateFn(() => {
    const ui = window.__afterheatDebug.getUi();
    const shown = (sel) => { const el = document.querySelector(sel); if (!el) return false; const cs = getComputedStyle(el); const r = el.getBoundingClientRect(); return !el.hidden && cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0; };
    return { modal: ui.modal, paused: ui.paused, settingsVisible: shown('#modal-settings'), pauseVisible: shown('#modal-pause') };
  });
  check('pause -> settings: settings modal shown, pause modal hidden, still paused', setFromPause.modal === 'settings' && setFromPause.paused === true && setFromPause.settingsVisible && !setFromPause.pauseVisible, setFromPause);

  await p.pressKey('Escape', 'Escape', 27);
  await p.waitFor("window.__afterheatDebug.getUi().modal === 'pause'", 3000, 'Escape returns settings -> pause (settingsFromPause)');
  await p.waitVisible('#modal-pause');
  await p.nextFrames(2);
  const backToPause = await p.evaluateFn(() => {
    const ui = window.__afterheatDebug.getUi();
    const shown = (sel) => { const el = document.querySelector(sel); if (!el) return false; const cs = getComputedStyle(el); const r = el.getBoundingClientRect(); return !el.hidden && cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0; };
    return { modal: ui.modal, paused: ui.paused, settingsVisible: shown('#modal-settings'), pauseVisible: shown('#modal-pause') };
  });
  check('Escape in settings returns to pause modal (paused still true)', backToPause.modal === 'pause' && backToPause.paused === true && backToPause.pauseVisible && !backToPause.settingsVisible, backToPause);

  const tBeforeClose = await p.evaluate('window.__afterheatDebug.getState().totalTime');
  await p.pressKey('Escape', 'Escape', 27);
  await p.waitFor("(() => { const ui = window.__afterheatDebug.getUi(); return ui.modal === null && ui.paused === false; })()", 3000, 'Escape closes pause modal and resumes gameplay');
  await p.nextFrames(2);
  const afterPauseModal = await p.evaluateFn(() => {
    const ui = window.__afterheatDebug.getUi();
    const layer = document.querySelector('#modal-layer');
    return { modal: ui.modal, paused: ui.paused, layerHidden: layer ? layer.hidden : null, layerVisible: layer ? !layer.hidden && getComputedStyle(layer).display !== 'none' : null, phase: window.__afterheatDebug.getState().phase };
  });
  check('Escape closes pause modal (#modal-layer hidden) and resumes (modal null, paused false)', afterPauseModal.modal === null && afterPauseModal.paused === false && afterPauseModal.layerHidden === true && afterPauseModal.layerVisible === false, afterPauseModal);
  await delay(350);
  const tAfterClose = await p.evaluate('window.__afterheatDebug.getState().totalTime');
  check('simulation resumed after closing pause modal (totalTime advances)', tAfterClose > tBeforeClose, { before: tBeforeClose, after: tAfterClose });
  const tmAfterPauseModal = await telemetryInfo(p);
  check(
    'telemetry visible again after pause modal closes (live bracket RNG + values)',
    telemetryVisibleOk(tmAfterPauseModal) && /^\[RNG .+\]$/.test(tmAfterPauseModal.values.rng || '') && /^(HOLD|TRACK)$/.test(tmAfterPauseModal.values.nav || ''),
    tmAfterPauseModal,
  );

  /* ---------------------------------------------------------------- */
  section('7. Wave 1 natural clear -> prep wave 2');
  s = await snapshot(p);
  check('still in wave 1 combat right before natural clear (no skipCombatWave)', s.state.phase === 'combat' && s.state.wave === 1 && s.ui.screen === 'playing' && s.state.enemies.length > 0, { phase: s.state.phase, wave: s.state.wave, enemies: s.state.enemies.length });
  check('kills recorded before natural clear', s.state.stats.kills > 0, s.state.stats);
  const scrapBeforeClear = s.state.scrap;
  // Keep playing for real: toggle 2x via F and wait for the wave to clear naturally.
  await p.pressKey('f', 'KeyF', 70);
  await p.waitFor('window.__afterheatDebug.getUi().speed === 2', 2000, 'F key sets speed 2 for natural wave 1 clear');
  await p.nextFrames(2);
  const speedClear = {
    speed: await p.evaluate('window.__afterheatDebug.getUi().speed'),
    label: (await p.dom('#speed-label')).text,
  };
  check('speed set to 2x for natural wave 1 clear (#speed-label "2x")', speedClear.speed === 2 && speedClear.label === '2x', speedClear);
  const naturalClearStart = Date.now();
  let naturalClearErr = null;
  try {
    await p.waitFor(
      "(() => { const st = window.__afterheatDebug.getState(); return st.phase === 'prep' && st.wave === 2 && st.enemies.length === 0 && st.waveRuntime === null; })()",
      85000,
      'wave 1 clears naturally -> prep wave 2 (no skip)',
    );
  } catch (err) {
    naturalClearErr = err.message;
  }
  const naturalClearMs = Date.now() - naturalClearStart;
  if (naturalClearErr) {
    const diag = await snapshot(p);
    check(
      'wave 1 clears naturally without skipCombatWave (prep wave 2, no enemies/waveRuntime)',
      false,
      {
        error: naturalClearErr,
        elapsedMs: naturalClearMs,
        state: { phase: diag.state.phase, wave: diag.state.wave, enemies: diag.state.enemies.length, baseHp: diag.state.base.hp, stats: diag.state.stats, rt: diag.state.waveRuntime && { total: diag.state.waveRuntime.total, killed: diag.state.waveRuntime.killed, breached: diag.state.waveRuntime.breached, nextIndex: diag.state.waveRuntime.nextIndex, elapsed: diag.state.waveRuntime.elapsed } },
      },
    );
    throw new Error(`natural wave 1 clear failed after ${naturalClearMs}ms: ${naturalClearErr}`);
  }
  check('wave 1 clears naturally without skipCombatWave (prep wave 2, no enemies/waveRuntime)', true, { elapsedMs: naturalClearMs });

  let clearBannerVisible = false;
  let clearBannerErr = null;
  try {
    await p.waitFor(
      "(() => { const el = document.querySelector('#wave-banner'); if (!el) return false; const cs = getComputedStyle(el); return el.classList.contains('is-visible') && cs.visibility !== 'hidden' && parseFloat(cs.opacity) > 0.01; })()",
      1500,
      'wave clear banner visible',
    );
    clearBannerVisible = true;
  } catch (err) {
    clearBannerErr = err.message;
  }
  if (clearBannerVisible) {
    const bannerEl = await p.evaluateFn(() => {
      const el = document.querySelector('#wave-banner');
      return {
        kicker: document.querySelector('#wave-banner-kicker')?.textContent.trim(),
        title: document.querySelector('#wave-banner-title')?.textContent.trim(),
        sub: document.querySelector('#wave-banner-sub')?.textContent.trim(),
        tone: el ? el.dataset.tone : null,
      };
    });
    check(
      'natural wave 1 clear banner shows WAVE 01 CLEAR, reward +50 and next wave 2',
      /WAVE\s*0?1\s*CLEAR/.test(bannerEl.kicker || '') &&
        /웨이브\s*1/.test(bannerEl.title || '') &&
        /\+50/.test(bannerEl.sub || '') &&
        /2/.test(bannerEl.sub || '') &&
        bannerEl.tone === 'success',
      bannerEl,
    );
  } else {
    check('natural wave 1 clear banner appears', false, clearBannerErr);
  }

  await p.waitFor("(() => { const sv = window.__afterheatDebug.getSave(); return !!sv && sv.wave === 2; })()", 3000, 'autosave wave 2 after natural wave 1 clear');
  await p.waitFor("(() => { const el = document.querySelector('#hud-wave'); return !!el && el.textContent.trim() === '02' && !document.querySelector('#prep-dock').hidden; })()", 3000, 'HUD updates to prep wave 02');
  await p.nextFrames(2);
  s = await snapshot(p);
  check('natural wave 1 clear transitions to prep wave 2 (playing, prep, wave 2, non-endless, no enemies/waveRuntime)', s.ui.screen === 'playing' && s.state.phase === 'prep' && s.state.wave === 2 && s.state.endless === false && s.state.enemies.length === 0 && s.state.waveRuntime === null, { screen: s.ui.screen, phase: s.state.phase, wave: s.state.wave, endless: s.state.endless, enemies: s.state.enemies.length, waveRuntime: s.state.waveRuntime, elapsedMs: naturalClearMs });
  console.log(
    `  note natural wave 1 clear took ${naturalClearMs}ms real (2x): kills=${s.state.stats.kills}, breaches=${s.state.stats.enemiesBreached}, scrap=${scrapBeforeClear} -> ${s.state.scrap}`,
  );
  check(
    'natural wave 1 clear accounted for all 13 enemies via real kills/breaches (kills > 0, kills + breaches === 13)',
    s.state.stats.kills > 0 && s.state.stats.kills + s.state.stats.enemiesBreached === 13,
    { kills: s.state.stats.kills, breaches: s.state.stats.enemiesBreached, scrap: s.state.scrap, elapsedMs: naturalClearMs },
  );
  check('meta.bestWave >= 1 in debug UI and localStorage', s.ui.meta.bestWave >= 1 && !!s.lsMeta && s.lsMeta.bestWave >= 1, { uiMeta: s.ui.meta, lsMeta: s.lsMeta });
  check('meta.totalKills persisted from real wave 1 kills (ui + localStorage >= stats.kills)', s.ui.meta.totalKills >= s.state.stats.kills && !!s.lsMeta && s.lsMeta.totalKills === s.ui.meta.totalKills, { metaKills: s.ui.meta.totalKills, stateKills: s.state.stats.kills, lsMeta: s.lsMeta });
  check('save exists for wave 2 (getSave + localStorage) and equals current scrap/defenses', !!s.save && s.save.wave === 2 && s.save.scrap === s.state.scrap && s.save.barricades.length === 1 && s.save.towers.length === 1 && !!s.lsSave && s.lsSave.wave === 2 && s.lsSave.scrap === s.state.scrap, { save: s.save && { wave: s.save.wave, scrap: s.save.scrap, barricades: s.save.barricades.length, towers: s.save.towers.length, kills: s.save.stats.kills }, lsSave: s.lsSave && { wave: s.lsSave.wave, scrap: s.lsSave.scrap }, stateScrap: s.state.scrap });
  check(`scrap includes wave 1 clear reward (+${WAVE_1_CLEAR_REWARD}; ${scrapBeforeClear} -> ${s.state.scrap})`, s.state.scrap >= scrapBeforeClear + WAVE_1_CLEAR_REWARD, { before: scrapBeforeClear, after: s.state.scrap, expectedMin: scrapBeforeClear + WAVE_1_CLEAR_REWARD });
  check('interaction state cleared after wave clear (tool/ability/selection/base panel)', s.ui.activeTool === null && s.ui.activeAbility === null && s.ui.selected === null && s.ui.basePanelOpen === false, { activeTool: s.ui.activeTool, activeAbility: s.ui.activeAbility, selected: s.ui.selected, basePanelOpen: s.ui.basePanelOpen });
  check('defenses retained into prep wave 2 (1 barricade, 1 pistol tower)', s.state.barricades.length === 1 && s.state.towers.length === 1 && s.state.towers[0].type === 'pistol' && s.state.barricades[0].cell.x === bCell.x && s.state.barricades[0].cell.y === bCell.y, { barricades: s.state.barricades.map((b) => ({ cell: b.cell, hp: b.hp, maxHp: b.maxHp })), towers: s.state.towers.map((t) => ({ type: t.type, cell: t.cell })) });
  const endAfterClear = await p.dom('#end-overlay');
  const prepDock2 = await p.dom('#prep-dock');
  const combatDock2 = await p.dom('#combat-dock');
  check('prep dock shown, combat dock hidden, end overlay hidden in prep wave 2', prepDock2.visible && !combatDock2.visible && !endAfterClear.visible, { prepDock: prepDock2.visible, combatDock: combatDock2.visible, endOverlay: endAfterClear.visible });
  const tmPrep2 = await telemetryInfo(p);
  check(
    'prep wave 2 telemetry visible with HOLD / WG-02 / WG-02C / PREP',
    telemetryVisibleOk(tmPrep2) &&
      tmPrep2.values.nav === 'HOLD' &&
      tmPrep2.values.pt === 'WG-02' &&
      tmPrep2.values.lat === 'WG-02C' &&
      tmPrep2.values.ctrl === 'PREP' &&
      /^\[RNG .+\]$/.test(tmPrep2.values.rng || ''),
    tmPrep2,
  );
  const waveTotalPrep2 = await p.dom('#wave-total');
  check('prep wave 2 HUD preview shows wave 2 total 17 (#wave-total "총 17")', waveTotalPrep2.text === '총 17', { waveTotal: waveTotalPrep2.text });
  await p.screenshot('04-prep-wave2-1280x720', 1280, 720);

  // FB-07 (R4-03): in prep, Space pause blocks tool hotkeys/buttons, canvas placement/selection/base clicks.
  await p.pressKey(' ', 'Space', 32);
  await p.waitFor('window.__afterheatDebug.getUi().paused === true', 2000, 'Space pauses in prep');
  const PREP_PAUSED_SNAP = `(() => {
    const d = window.__afterheatDebug;
    const st = d.getState();
    const ui = d.getUi();
    return {
      scrap: st.scrap,
      towers: st.towers.length,
      barricades: st.barricades.length,
      activeTool: ui.activeTool,
      activeAbility: ui.activeAbility,
      selected: ui.selected,
      basePanelOpen: ui.basePanelOpen,
      speed: ui.speed,
      paused: ui.paused,
      modal: ui.modal,
    };
  })()`;
  const prepPausedBefore = await p.evaluate(PREP_PAUSED_SNAP);
  const prepPausedTargets = await p.evaluate(`(() => {
    const d = window.__afterheatDebug;
    const cells = d.getValidCells('barricade');
    const cell = cells.length ? cells[0] : null;
    const pt = cell ? d.findCellClient(cell) : null;
    const ptOk = !!pt && document.elementFromPoint(pt.x, pt.y)?.id === 'game-canvas';
    const basePt = d.findCellClient({ x: 12, y: 8 });
    const baseOk = !!basePt && document.elementFromPoint(basePt.x, basePt.y)?.id === 'game-canvas';
    const existing = d.getState();
    const towerCell = existing.towers.length ? existing.towers[0].cell : null;
    const towerClick = towerCell ? d.findCellClient(towerCell) : null;
    const towerOk = !!towerClick && document.elementFromPoint(towerClick.x, towerClick.y)?.id === 'game-canvas';
    return { cell, pt: ptOk ? pt : null, basePt: baseOk ? basePt : null, towerClick: towerOk ? towerClick : null };
  })()`);
  await p.pressKey('1', 'Digit1', 49);
  await p.pressKey('5', 'Digit5', 53);
  await p.clickSelector('.tool-card[data-tool="barricade"]');
  if (prepPausedTargets.pt) await p.clickPoint(prepPausedTargets.pt.x, prepPausedTargets.pt.y);
  if (prepPausedTargets.basePt) await p.clickPoint(prepPausedTargets.basePt.x, prepPausedTargets.basePt.y);
  if (prepPausedTargets.towerClick) await p.clickPoint(prepPausedTargets.towerClick.x, prepPausedTargets.towerClick.y);
  await p.nextFrames(3);
  const prepPausedAfter = await p.evaluate(PREP_PAUSED_SNAP);
  check(
    'Space-paused in prep: tool hotkey/card, canvas build click, base tile click and tower selection are ignored (no build/base panel/selection, still paused)',
    JSON.stringify(prepPausedAfter) === JSON.stringify(prepPausedBefore) &&
      prepPausedAfter.paused === true &&
      prepPausedAfter.scrap === prepPausedBefore.scrap &&
      prepPausedAfter.barricades === prepPausedBefore.barricades &&
      prepPausedAfter.activeTool === null &&
      prepPausedAfter.basePanelOpen === false &&
      prepPausedAfter.selected === null,
    { before: prepPausedBefore, after: prepPausedAfter, targets: { cell: prepPausedTargets.cell, hasCellPt: !!prepPausedTargets.pt, hasBasePt: !!prepPausedTargets.basePt, hasTowerPt: !!prepPausedTargets.towerClick } },
  );
  await p.pressKey(' ', 'Space', 32);
  await p.waitFor('window.__afterheatDebug.getUi().paused === false', 2000, 'Space resumes after prep pause guard');
  await p.nextFrames(2);
  const prepResumed = await p.evaluate(PREP_PAUSED_SNAP);
  check(
    'prep resumed after Space: state still unchanged by the ignored paused inputs',
    JSON.stringify({ ...prepResumed, paused: false }) === JSON.stringify({ ...prepPausedBefore, paused: false }) &&
      prepResumed.paused === false,
    { before: prepPausedBefore, after: prepResumed },
  );

  /* ---------------------------------------------------------------- */
  section('8. Reload + continue (persistence)');
  await p.reload();
  await waitForBoot(p);
  await p.nextFrames(5);
  await delay(120);
  s = await snapshot(p);
  const contAfterReload = await p.dom('#btn-title-continue');
  const newAfterReload = await p.dom('#btn-title-new');
  check('after reload: title screen shown with #btn-title-continue visible and #btn-title-new visible', s.screen === 'title' && contAfterReload.visible && !contAfterReload.hidden && newAfterReload.visible, { screen: s.screen, continueVisible: contAfterReload.visible, continueHidden: contAfterReload.hidden, newVisible: newAfterReload.visible });
  const ovReloadTitle = await overlaySnapshot(p);
  check('after reload at title: overlay attractMode true + gameplay overlay fields empty', isAttractOverlayEmpty(ovReloadTitle), ovReloadTitle);
  check(
    'after reload at title: getState() is fresh preview state while save holds wave 2',
    isFreshPreviewState(s.state) && s.ui.hasSave === true && !!s.save && s.save.wave === 2,
    { preview: { phase: s.state.phase, wave: s.state.wave, scrap: s.state.scrap, barricades: s.state.barricades.length, towers: s.state.towers.length, enemies: s.state.enemies.length, waveRuntime: s.state.waveRuntime }, hasSave: s.ui.hasSave, saveWave: s.save && s.save.wave },
  );
  check('after reload: ui.hasSave true, getSave().wave === 2, localStorage save wave 2', s.ui.hasSave === true && !!s.save && s.save.wave === 2 && !!s.lsSave && s.lsSave.wave === 2, { hasSave: s.ui.hasSave, saveWave: s.save && s.save.wave, lsWave: s.lsSave && s.lsSave.wave });
  check('after reload: meta.tutorialSeen still true (ui + localStorage) and bestWave >= 1', s.ui.meta.tutorialSeen === true && !!s.lsMeta && s.lsMeta.tutorialSeen === true && s.ui.meta.bestWave >= 1 && s.lsMeta.bestWave >= 1, { uiMeta: s.ui.meta, lsMeta: s.lsMeta });
  check(
    'after reload: settings persisted in localStorage and ui.settings (volume 0.7, muted true, grain true)',
    sameSettings(s.lsSettings, EXPECTED_SETTINGS) && sameSettings(s.ui.settings, EXPECTED_SETTINGS),
    { ls: s.lsSettings, ui: s.ui.settings, expected: EXPECTED_SETTINGS },
  );
  const metaBestDom = await p.dom('#meta-best');
  const metaClearsDom = await p.dom('#meta-clears');
  check('title meta DOM reflects persisted record (best W1, clears 0)', metaBestDom.text === `W${s.ui.meta.bestWave}` && metaBestDom.text === 'W1' && metaClearsDom.text === '0', { best: metaBestDom.text, clears: metaClearsDom.text, meta: s.ui.meta });
  const canvasReloadTitle = await canvasStats(p);
  check('after reload at title: canvas renders rich showcase feed (non-blank, variance/distinct/bright coverage)', isShowcaseCanvasRich(canvasReloadTitle), canvasReloadTitle);
  const tmReloadTitle = await telemetryInfo(p);
  check(
    'after reload at title: telemetry DOM present (aria-hidden, pointer-events:none, live values) + feed-frame pointer-events:none',
    tmReloadTitle.exists === true &&
      tmReloadTitle.ariaHidden === 'true' &&
      tmReloadTitle.pointerEvents === 'none' &&
      tmReloadTitle.childPointerEventsNone === true &&
      /^(HOLD|TRACK)$/.test(tmReloadTitle.values.nav || '') &&
      /^\[RNG .+\]$/.test(tmReloadTitle.values.rng || '') &&
      /^\d{2}:\d{2}:\d{2}$/.test(tmReloadTitle.values.time || '') &&
      tmReloadTitle.frame.exists === true &&
      tmReloadTitle.frame.pointerEvents === 'none' &&
      tmReloadTitle.frame.childPointerEventsNone === true,
    tmReloadTitle,
  );

  await p.clickSelector('#btn-title-continue');
  await p.waitFor("(() => { const d = window.__afterheatDebug; const st = d.getState(); return d.getScreen() === 'playing' && st.phase === 'prep' && st.wave === 2; })()", 5000, 'continue resumes playing prep wave 2');
  await p.nextFrames(3);
  s = await snapshot(p);
  const ovContinue1 = await overlaySnapshot(p);
  check('continue resumes playing prep wave 2', s.ui.screen === 'playing' && s.state.phase === 'prep' && s.state.wave === 2, { screen: s.ui.screen, phase: s.state.phase, wave: s.state.wave });
  check(
    'continue from title: overlay attractMode false, showPathPreview true, pathPreview non-null, no tool/validCells',
    isPrepOverlayNoTool(ovContinue1),
    ovContinue1,
  );
  check('restored defenses: 1 barricade at saved cell, 1 pistol tower at saved pad', s.state.barricades.length === 1 && s.state.barricades[0].cell.x === bCell.x && s.state.barricades[0].cell.y === bCell.y && s.state.towers.length === 1 && s.state.towers[0].type === 'pistol' && s.state.towers[0].cell.x === pCell.x && s.state.towers[0].cell.y === pCell.y, { barricades: s.state.barricades.map((b) => b.cell), towers: s.state.towers.map((t) => ({ type: t.type, cell: t.cell })), expected: { bCell, pCell } });
  check('restored scrap equals save scrap and includes clear reward (>= 190)', !!s.save && s.state.scrap === s.save.scrap && s.state.scrap >= 190, { scrap: s.state.scrap, saveScrap: s.save && s.save.scrap });
  const tutAfterContinue = await p.dom('#tutorial-panel');
  check('tutorial stays hidden after continue (tutorialSeen persisted)', !tutAfterContinue.visible && s.ui.tutorialVisible === false, { panelVisible: tutAfterContinue.visible, tutorialVisible: s.ui.tutorialVisible });
  const hudScrapAfterContinue = await p.dom('#hud-scrap');
  check('HUD scrap text matches restored scrap', hudScrapAfterContinue.text === String(s.state.scrap), { hud: hudScrapAfterContinue.text, scrap: s.state.scrap });
  const tmContinue1 = await telemetryInfo(p);
  check(
    'continue prep wave 2 telemetry visible with live WG-02 / WG-02C / HOLD / PREP',
    telemetryVisibleOk(tmContinue1) &&
      tmContinue1.values.nav === 'HOLD' &&
      tmContinue1.values.pt === 'WG-02' &&
      tmContinue1.values.lat === 'WG-02C' &&
      tmContinue1.values.ctrl === 'PREP',
    tmContinue1,
  );

  /* ---------------------------------------------------------------- */
  section('8b. Mid-combat reload rollback (wave 2)');
  const preAttempt = await snapshot(p);
  const savedWave2 = preAttempt.save;
  const preAttemptKills = preAttempt.state.stats.kills;
  const preAttemptBreaches = preAttempt.state.stats.enemiesBreached;
  const preAttemptBarricades = preAttempt.state.barricades;
  const preAttemptTowers = preAttempt.state.towers;
  check(
    'prep wave 2 before failed attempt: save is wave 2 prep matching live scrap/base/defenses/kills',
    preAttempt.state.phase === 'prep' &&
      preAttempt.state.wave === 2 &&
      preAttempt.state.endless === false &&
      !!savedWave2 &&
      savedWave2.wave === 2 &&
      savedWave2.endless === false &&
      savedWave2.scrap === preAttempt.state.scrap &&
      savedWave2.barricades.length === 1 &&
      savedWave2.towers.length === 1 &&
      savedWave2.base.hp === preAttempt.state.base.hp &&
      savedWave2.stats.kills === preAttemptKills &&
      savedWave2.stats.enemiesBreached === preAttemptBreaches,
    {
      state: { phase: preAttempt.state.phase, wave: preAttempt.state.wave, scrap: preAttempt.state.scrap, baseHp: preAttempt.state.base.hp, kills: preAttemptKills, breaches: preAttemptBreaches },
      save: savedWave2 && { wave: savedWave2.wave, endless: savedWave2.endless, scrap: savedWave2.scrap, baseHp: savedWave2.base.hp, kills: savedWave2.stats.kills, breaches: savedWave2.stats.enemiesBreached, barricades: savedWave2.barricades.length, towers: savedWave2.towers.length },
    },
  );

  await p.pressKey('Enter', 'Enter', 13);
  await p.waitFor("(() => { const st = window.__afterheatDebug.getState(); return st.phase === 'combat' && st.wave === 2 && st.endless === false && !!st.waveRuntime && st.waveRuntime.total > 0; })()", 3000, 'Enter starts wave 2 combat (failed attempt before reload)');
  await p.pressKey('f', 'KeyF', 70);
  await p.waitFor('window.__afterheatDebug.getUi().speed === 2', 2000, 'speed 2 during failed wave 2 attempt');
  await p.waitFor('window.__afterheatDebug.getState().enemies.length > 0', 5000, 'wave 2 enemies spawned (failed attempt)');
  await p.nextFrames(2);
  const failedCombat = await p.evaluateFn(() => {
    const d = window.__afterheatDebug;
    const st = d.getState();
    const sv = d.getSave();
    return {
      phase: st.phase,
      wave: st.wave,
      speed: d.getUi().speed,
      enemies: st.enemies.length,
      rt: st.waveRuntime ? { wave: st.waveRuntime.wave, total: st.waveRuntime.total, entries: st.waveRuntime.entries.length } : null,
      save: sv ? { wave: sv.wave, endless: sv.endless, scrap: sv.scrap, kills: sv.stats.kills, breaches: sv.stats.enemiesBreached, barricades: sv.barricades.length, towers: sv.towers.length, baseHp: sv.base.hp } : null,
    };
  });
  check(
    'wave 2 failed attempt: combat with 17 enemies/runtime; getSave() still holds prep wave 2 autosave',
    failedCombat.phase === 'combat' &&
      failedCombat.wave === 2 &&
      failedCombat.enemies > 0 &&
      !!failedCombat.rt &&
      failedCombat.rt.wave === 2 &&
      failedCombat.rt.total === 17 &&
      failedCombat.rt.entries === 17 &&
      failedCombat.save &&
      failedCombat.save.wave === 2 &&
      failedCombat.save.endless === false &&
      failedCombat.save.scrap === savedWave2.scrap &&
      failedCombat.save.kills === savedWave2.stats.kills &&
      failedCombat.save.baseHp === savedWave2.base.hp &&
      failedCombat.save.barricades === 1 &&
      failedCombat.save.towers === 1,
    failedCombat,
  );

  // Let the failed attempt make progress (prefer a real kill) so rollback of kills is observable.
  let failedAttemptKill = false;
  try {
    await p.waitFor(`window.__afterheatDebug.getState().stats.kills > ${preAttemptKills}`, 14000, 'first kill during failed wave 2 attempt');
    failedAttemptKill = true;
  } catch {
    /* best effort: rollback assertions still compare full restored state to save */
  }
  const beforeReload = await p.evaluateFn(() => {
    const d = window.__afterheatDebug;
    const st = d.getState();
    return {
      phase: st.phase,
      wave: st.wave,
      speed: d.getUi().speed,
      enemies: st.enemies.length,
      kills: st.stats.kills,
      breaches: st.stats.enemiesBreached,
      baseHp: st.base.hp,
      scrap: st.scrap,
      waveRuntime: st.waveRuntime !== null,
    };
  });
  check(
    'failed attempt progressed before mid-combat reload (combat wave 2, live kills/breaches/base damage, save not updated)',
    beforeReload.phase === 'combat' &&
      beforeReload.wave === 2 &&
      beforeReload.waveRuntime === true &&
      beforeReload.speed === 2 &&
      beforeReload.enemies > 0 &&
      (failedAttemptKill
        ? beforeReload.kills > savedWave2.stats.kills
        : beforeReload.kills > savedWave2.stats.kills ||
          beforeReload.breaches > savedWave2.stats.enemiesBreached ||
          beforeReload.baseHp < savedWave2.base.hp),
    { beforeReload, savedKills: savedWave2.stats.kills, failedAttemptKill },
  );
  const saveStillPrepBeforeReload = await p.evaluate("window.__afterheatDebug.getSave()");
  check(
    'save recorded during failed wave 2 combat is still the wave 2 prep snapshot',
    !!saveStillPrepBeforeReload &&
      saveStillPrepBeforeReload.wave === 2 &&
      saveStillPrepBeforeReload.scrap === savedWave2.scrap &&
      saveStillPrepBeforeReload.stats.kills === savedWave2.stats.kills &&
      saveStillPrepBeforeReload.stats.enemiesBreached === savedWave2.stats.enemiesBreached &&
      saveStillPrepBeforeReload.barricades.length === 1 &&
      saveStillPrepBeforeReload.towers.length === 1,
    saveStillPrepBeforeReload && { wave: saveStillPrepBeforeReload.wave, scrap: saveStillPrepBeforeReload.scrap, kills: saveStillPrepBeforeReload.stats.kills, breaches: saveStillPrepBeforeReload.stats.enemiesBreached },
  );

  await p.reload();
  await waitForBoot(p);
  await p.nextFrames(5);
  await delay(120);
  s = await snapshot(p);
  const titleAfterCombatReload = await p.dom('#title-screen');
  const contAfterCombatReload = await p.dom('#btn-title-continue');
  const newAfterCombatReload = await p.dom('#btn-title-new');
  check(
    'mid-combat reload: title screen shown with #btn-title-continue visible (and #btn-title-new visible)',
    s.screen === 'title' && titleAfterCombatReload.visible && contAfterCombatReload.visible && !contAfterCombatReload.hidden && newAfterCombatReload.visible,
    { screen: s.screen, titleVisible: titleAfterCombatReload.visible, continueVisible: contAfterCombatReload.visible, continueHidden: contAfterCombatReload.hidden, newVisible: newAfterCombatReload.visible },
  );
  const ovAfterCombatReload = await overlaySnapshot(p);
  check('mid-combat reload title overlay: attractMode true + all gameplay overlay fields empty', isAttractOverlayEmpty(ovAfterCombatReload), ovAfterCombatReload);
  check(
    'mid-combat reload title: getState() preview state; save/meta persist only wave 2 prep (failed kills not saved)',
    isFreshPreviewState(s.state) &&
      s.ui.hasSave === true &&
      !!s.save &&
      s.save.wave === 2 &&
      s.save.endless === false &&
      s.save.scrap === savedWave2.scrap &&
      s.save.stats.kills === savedWave2.stats.kills &&
      s.save.stats.enemiesBreached === savedWave2.stats.enemiesBreached &&
      s.save.barricades.length === 1 &&
      s.save.towers.length === 1 &&
      !!s.lsSave &&
      s.lsSave.wave === 2 &&
      s.lsSave.scrap === savedWave2.scrap &&
      !!s.lsSave.stats &&
      s.lsSave.stats.kills === savedWave2.stats.kills,
    {
      preview: { phase: s.state.phase, wave: s.state.wave, scrap: s.state.scrap, barricades: s.state.barricades.length, towers: s.state.towers.length, enemies: s.state.enemies.length, waveRuntime: s.state.waveRuntime },
      save: s.save && { wave: s.save.wave, scrap: s.save.scrap, kills: s.save.stats.kills, breaches: s.save.stats.enemiesBreached },
      lsSave: s.lsSave && { wave: s.lsSave.wave, scrap: s.lsSave.scrap, kills: s.lsSave.stats && s.lsSave.stats.kills },
      saved: { scrap: savedWave2.scrap, kills: savedWave2.stats.kills, breaches: savedWave2.stats.enemiesBreached },
    },
  );
  const titleAfterCombatReloadStats = await canvasStats(p);
  check('mid-combat reload title canvas renders rich showcase feed (non-blank, variance/distinct/bright coverage)', isShowcaseCanvasRich(titleAfterCombatReloadStats), titleAfterCombatReloadStats);

  await p.clickSelector('#btn-title-continue');
  await p.waitFor("(() => { const d = window.__afterheatDebug; const st = d.getState(); return d.getScreen() === 'playing' && st.phase === 'prep' && st.wave === 2 && st.endless === false; })()", 5000, 'continue after mid-combat reload restores prep wave 2');
  await p.nextFrames(3);
  s = await snapshot(p);
  const ovAfterRollback = await overlaySnapshot(p);
  const barricadeShape = (b) => ({ id: b.id, tier: b.tier, cell: b.cell, hp: b.hp, maxHp: b.maxHp });
  const towerShape = (t) => ({ id: t.id, type: t.type, level: t.level, cell: t.cell });
  const restoredBarricades = s.state.barricades.map(barricadeShape);
  const restoredTowers = s.state.towers.map(towerShape);
  const savedBarricades = savedWave2.barricades.map(barricadeShape);
  const savedTowers = savedWave2.towers.map(towerShape);
  check(
    'mid-combat reload rollback: prep wave 2 restored exactly (scrap/base/defenses, no waveRuntime/enemies, still combat-free)',
    s.ui.screen === 'playing' &&
      s.state.phase === 'prep' &&
      s.state.wave === 2 &&
      s.state.endless === false &&
      s.state.scrap === savedWave2.scrap &&
      s.state.base.hp === savedWave2.base.hp &&
      s.state.base.maxHp === savedWave2.base.maxHp &&
      JSON.stringify(s.state.base.levels) === JSON.stringify(savedWave2.base.levels) &&
      restoredBarricades.length === 1 &&
      JSON.stringify(restoredBarricades) === JSON.stringify(savedBarricades) &&
      restoredTowers.length === 1 &&
      JSON.stringify(restoredTowers) === JSON.stringify(savedTowers) &&
      s.state.waveRuntime === null &&
      s.state.enemies.length === 0 &&
      s.state.projectiles.length === 0 &&
      s.state.heatZones.length === 0,
    {
      phase: s.state.phase,
      wave: s.state.wave,
      endless: s.state.endless,
      scrap: s.state.scrap,
      savedScrap: savedWave2.scrap,
      base: { hp: s.state.base.hp, maxHp: s.state.base.maxHp, savedHp: savedWave2.base.hp, savedMaxHp: savedWave2.base.maxHp },
      barricades: restoredBarricades,
      savedBarricades,
      towers: restoredTowers,
      savedTowers,
      enemies: s.state.enemies.length,
      waveRuntime: s.state.waveRuntime,
    },
  );
  check(
    'mid-combat reload rollback: failed-attempt kills/breaches not persisted (stats match save; kills < failed attempt when it killed)',
    s.state.stats.kills === savedWave2.stats.kills &&
      s.state.stats.enemiesBreached === savedWave2.stats.enemiesBreached &&
      s.state.stats.scrapEarned === savedWave2.stats.scrapEarned &&
      (!failedAttemptKill || beforeReload.kills > s.state.stats.kills),
    {
      restoredKills: s.state.stats.kills,
      savedKills: savedWave2.stats.kills,
      failedAttemptKills: beforeReload.kills,
      failedAttemptKill,
      restoredBreaches: s.state.stats.enemiesBreached,
      savedBreaches: savedWave2.stats.enemiesBreached,
      restoredScrapEarned: s.state.stats.scrapEarned,
      savedScrapEarned: savedWave2.stats.scrapEarned,
    },
  );
  check(
    'mid-combat reload rollback: overlay attractMode false, path preview on, no tool/validCells; title hidden',
    isPrepOverlayNoTool(ovAfterRollback) && !(await p.dom('#title-screen')).visible,
    ovAfterRollback,
  );
  const tmRollback = await telemetryInfo(p);
  check(
    'mid-combat reload rollback: telemetry visible prep wave 2 (HOLD / WG-02 / WG-02C / PREP)',
    telemetryVisibleOk(tmRollback) &&
      tmRollback.values.nav === 'HOLD' &&
      tmRollback.values.pt === 'WG-02' &&
      tmRollback.values.lat === 'WG-02C' &&
      tmRollback.values.ctrl === 'PREP',
    tmRollback,
  );

  /* ---------------------------------------------------------------- */
  section('9. Defeat flow + restart');
  await p.pressKey('Enter', 'Enter', 13);
  await p.waitFor("(() => { const st = window.__afterheatDebug.getState(); return st.phase === 'combat' && st.wave === 2 && !!st.waveRuntime && st.waveRuntime.total > 0; })()", 3000, 'Enter starts wave 2 combat');
  await p.waitFor('window.__afterheatDebug.getState().enemies.length > 0', 8000, 'wave 2 enemies spawned');
  const preDefeat = await p.evaluateFn(() => {
    const st = window.__afterheatDebug.getState();
    return { phase: st.phase, wave: st.wave, enemies: st.enemies.length, baseHp: st.base.hp, rt: st.waveRuntime && { wave: st.waveRuntime.wave, total: st.waveRuntime.total, entries: st.waveRuntime.entries.length } };
  });
  check('wave 2 combat running with enemies on board before defeat injection (17 enemies)', preDefeat.phase === 'combat' && preDefeat.wave === 2 && preDefeat.enemies > 0 && preDefeat.baseHp > 0 && !!preDefeat.rt && preDefeat.rt.total === 17 && preDefeat.rt.entries === 17, preDefeat);
  const setHp = await p.evaluate('window.__afterheatDebug.setBaseHp(0)');
  check('setBaseHp(0) returned true in combat', setHp === true, setHp);
  await p.waitFor("window.__afterheatDebug.getState().phase === 'defeat'", 3000, "phase 'defeat' after base HP reached 0");
  await p.waitVisible('#end-overlay');
  await p.nextFrames(3);
  s = await snapshot(p);
  const endDef = await p.dom('#end-overlay');
  const endTitleDef = await p.dom('#end-title');
  const endWaveDef = await p.dom('#end-wave');
  const btnRestart = await p.dom('#btn-end-restart');
  const btnEndContinue = await p.dom('#btn-end-continue');
  check('defeat: state.phase defeat at wave 2 on playing screen', s.ui.screen === 'playing' && s.state.phase === 'defeat' && s.state.wave === 2, { screen: s.ui.screen, phase: s.state.phase, wave: s.state.wave });
  check('#end-overlay visible with data-result="defeat"', endDef.visible && endDef.dataResult === 'defeat', { visible: endDef.visible, result: endDef.dataResult });
  check("#end-title text is '방호선 붕괴' and end-wave shows 2", endTitleDef.text === '방호선 붕괴' && endWaveDef.text === '2', { title: endTitleDef.text, wave: endWaveDef.text });
  check('#btn-end-restart visible, #btn-end-continue hidden', btnRestart.visible && !btnEndContinue.visible && btnEndContinue.hidden === true, { restartVisible: btnRestart.visible, continueVisible: btnEndContinue.visible, continueHidden: btnEndContinue.hidden });
  check('defeat clears run save (getSave null, localStorage save null, ui.hasSave false)', s.save === null && s.rawSave === null && s.lsSave === null && s.ui.hasSave === false, { save: s.save, rawSave: s.rawSave, hasSave: s.ui.hasSave });
  check('meta persisted on defeat: bestWave >= 2 and totalKills > 0 (ui + localStorage)', s.ui.meta.bestWave >= 2 && !!s.lsMeta && s.lsMeta.bestWave >= 2 && s.ui.meta.totalKills > 0 && s.lsMeta.totalKills > 0, { uiMeta: s.ui.meta, lsMeta: s.lsMeta });
  const tmDefeat = await telemetryInfo(p);
  check('telemetry hidden on defeat end overlay (hidden true, not visible)', telemetryHiddenOk(tmDefeat), tmDefeat);
  const ovDefeat = await overlaySnapshot(p);
  check(
    'defeat overlay: overlay clears gameplay path preview/tool/validCells (attractMode false)',
    ovDefeat.attractMode === false && ovDefeat.activeTool === null && ovDefeat.activeAbility === null && ovDefeat.validCellsCount === 0 && ovDefeat.pathPreviewNull === true && ovDefeat.showPathPreview === false,
    ovDefeat,
  );
  await p.screenshot('05-defeat-1280x720', 1280, 720);

  await p.clickSelector('#btn-end-restart');
  await p.waitFor("(() => { const d = window.__afterheatDebug; const st = d.getState(); return d.getScreen() === 'playing' && st.phase === 'prep' && st.wave === 1; })()", 5000, 'restart begins fresh run at prep wave 1');
  await p.waitFor("(() => { const sv = window.__afterheatDebug.getSave(); return !!sv && sv.wave === 1; })()", 3000, 'autosave recreated at wave 1 after restart');
  await p.nextFrames(3);
  s = await snapshot(p);
  const endAfterRestart = await p.dom('#end-overlay');
  const tutAfterRestart = await p.dom('#tutorial-panel');
  const prepDockRestart = await p.dom('#prep-dock');
  check('restart: playing prep wave 1, fresh run (scrap 220, 0 barricades, 0 towers, 0 kills)', s.ui.screen === 'playing' && s.state.phase === 'prep' && s.state.wave === 1 && s.state.scrap === 220 && s.state.barricades.length === 0 && s.state.towers.length === 0 && s.state.stats.kills === 0 && s.state.endless === false, { phase: s.state.phase, wave: s.state.wave, scrap: s.state.scrap, barricades: s.state.barricades.length, towers: s.state.towers.length, kills: s.state.stats.kills, endless: s.state.endless });
  check('restart recreates autosave wave 1 (scrap 220) in getSave + localStorage, hasSave true', !!s.save && s.save.wave === 1 && s.save.scrap === 220 && s.save.barricades.length === 0 && s.save.towers.length === 0 && !!s.lsSave && s.lsSave.wave === 1 && s.ui.hasSave === true, { save: s.save && { wave: s.save.wave, scrap: s.save.scrap }, lsWave: s.lsSave && s.lsSave.wave, hasSave: s.ui.hasSave });
  check('restart preserves meta (bestWave >= 2, totalKills > 0) in ui + localStorage', s.ui.meta.bestWave >= 2 && s.ui.meta.totalKills > 0 && !!s.lsMeta && s.lsMeta.bestWave >= 2 && s.lsMeta.totalKills > 0, { uiMeta: s.ui.meta, lsMeta: s.lsMeta });
  check('restart hides tutorial and end overlay; prep dock shown', !tutAfterRestart.visible && s.ui.tutorialVisible === false && !endAfterRestart.visible && prepDockRestart.visible, { tutorialVisible: tutAfterRestart.visible, endOverlay: endAfterRestart.visible, prepDock: prepDockRestart.visible });
  const ovRestart = await overlaySnapshot(p);
  check(
    'restart: overlay attractMode false, showPathPreview true, pathPreview non-null, no tool/validCells',
    isPrepOverlayNoTool(ovRestart),
    ovRestart,
  );
  const tmRestart = await telemetryInfo(p);
  check(
    'restart prep wave 1: telemetry visible again (HOLD / WG-01 / WG-01C / PREP)',
    telemetryVisibleOk(tmRestart) &&
      tmRestart.values.nav === 'HOLD' &&
      tmRestart.values.pt === 'WG-01' &&
      tmRestart.values.lat === 'WG-01C' &&
      tmRestart.values.ctrl === 'PREP',
    tmRestart,
  );

  /* ---------------------------------------------------------------- */
  section('10. Victory + endless mode');
  const setWave12 = await p.evaluate('window.__afterheatDebug.setPrepWave(12)');
  check('setPrepWave(12) returned true in prep', setWave12 === true, setWave12);
  await p.waitFor("(() => { const d = window.__afterheatDebug; const st = d.getState(); return d.getScreen() === 'playing' && st.phase === 'prep' && st.wave === 12; })()", 3000, 'prep wave 12 after setPrepWave');
  await p.nextFrames(2);
  const atWave12 = await p.evaluateFn(() => {
    const st = window.__afterheatDebug.getState();
    const txt = (id) => {
      const el = document.querySelector(id);
      return el ? (el.textContent || '').trim() : null;
    };
    const root = document.querySelector('#ui-root .telemetry') || document.querySelector('.telemetry');
    const cs = root ? getComputedStyle(root) : null;
    return {
      wave: st.wave,
      phase: st.phase,
      endless: st.endless,
      screen: window.__afterheatDebug.getScreen(),
      waveTotal: txt('#wave-total'),
      waveName: txt('#next-wave-name'),
      tmPt: txt('#tm-pt'),
      tmLat: txt('#tm-lat'),
      tmNav: txt('#tm-nav'),
      tmCtrl: txt('#tm-ctrl'),
      tmRng: txt('#tm-rng'),
      telemetryVisible: root ? !root.hidden && cs.display !== 'none' && root.getBoundingClientRect().width > 0 : false,
    };
  });
  check('prep wave 12 active on playing screen', atWave12.screen === 'playing' && atWave12.phase === 'prep' && atWave12.wave === 12 && atWave12.endless === false, atWave12);
  check(
    'prep wave 12 preview shows total 64 (#wave-total "총 64", "마지막 열기") and telemetry WG-12/WG-12C',
    atWave12.waveTotal === '총 64' &&
      atWave12.waveName === '마지막 열기' &&
      atWave12.telemetryVisible === true &&
      atWave12.tmPt === 'WG-12' &&
      atWave12.tmLat === 'WG-12C' &&
      atWave12.tmNav === 'HOLD' &&
      atWave12.tmCtrl === 'PREP' &&
      /^\[RNG .+\]$/.test(atWave12.tmRng || ''),
    atWave12,
  );
  await p.pressKey('Enter', 'Enter', 13);
  await p.waitFor("(() => { const st = window.__afterheatDebug.getState(); return st.phase === 'combat' && st.wave === 12 && !!st.waveRuntime && st.waveRuntime.total > 0; })()", 3000, 'Enter starts wave 12 combat');
  await p.waitFor('window.__afterheatDebug.getState().enemies.length > 0', 3000, 'wave 12 enemies present');
  await p.nextFrames(2);
  const wave12Combat = await p.evaluateFn(() => {
    const st = window.__afterheatDebug.getState();
    const txt = (id) => {
      const el = document.querySelector(id);
      return el ? (el.textContent || '').trim() : null;
    };
    const root = document.querySelector('#ui-root .telemetry') || document.querySelector('.telemetry');
    const cs = root ? getComputedStyle(root) : null;
    return {
      phase: st.phase,
      wave: st.wave,
      enemies: st.enemies.length,
      rt: st.waveRuntime && { wave: st.waveRuntime.wave, total: st.waveRuntime.total, entries: st.waveRuntime.entries.length, isBoss: st.waveRuntime.isBoss },
      tmNav: txt('#tm-nav'),
      tmPt: txt('#tm-pt'),
      tmLat: txt('#tm-lat'),
      tmCtrl: txt('#tm-ctrl'),
      tmCam: txt('#tm-cam'),
      tmRng: txt('#tm-rng'),
      telemetryHidden: root ? root.hidden === true : null,
      telemetryDisplay: cs ? cs.display : null,
    };
  });
  check('wave 12 combat started (boss wave) with runtime and enemies', wave12Combat.phase === 'combat' && wave12Combat.wave === 12 && wave12Combat.enemies > 0 && !!wave12Combat.rt && wave12Combat.rt.total > 0 && wave12Combat.rt.isBoss === true, wave12Combat);
  check(
    'wave 12 runtime total is 64 (matches preview) with entries === total and isBoss true',
    !!wave12Combat.rt && wave12Combat.rt.wave === 12 && wave12Combat.rt.total === 64 && wave12Combat.rt.entries === 64 && wave12Combat.rt.total === wave12Combat.rt.entries && wave12Combat.rt.isBoss === true,
    wave12Combat.rt,
  );
  check(
    'wave 12 combat telemetry tracks live enemies (TRACK / WG-12 / WG-12C / CMBT / LIVE / numeric RNG)',
    wave12Combat.telemetryHidden === false &&
      wave12Combat.telemetryDisplay !== 'none' &&
      wave12Combat.tmNav === 'TRACK' &&
      wave12Combat.tmPt === 'WG-12' &&
      wave12Combat.tmLat === 'WG-12C' &&
      wave12Combat.tmCtrl === 'CMBT' &&
      wave12Combat.tmCam === '02 // LIVE' &&
      /^\[RNG \d+\.\d+\]$/.test(wave12Combat.tmRng || ''),
    wave12Combat,
  );
  const skip12 = await p.evaluate('window.__afterheatDebug.skipCombatWave()');
  check('skipCombatWave() returned true in wave 12 combat', skip12 === true, skip12);
  await p.waitFor("window.__afterheatDebug.getState().phase === 'victory'", 5000, "phase 'victory' after wave 12 skip");
  await p.waitVisible('#end-overlay');
  await p.nextFrames(3);
  s = await snapshot(p);
  const endVic = await p.dom('#end-overlay');
  const endTitleVic = await p.dom('#end-title');
  const endWaveVic = await p.dom('#end-wave');
  const btnEndContinueVic = await p.dom('#btn-end-continue');
  const btnEndRestartVic = await p.dom('#btn-end-restart');
  check('victory: playing screen, phase victory, wave 12', s.ui.screen === 'playing' && s.state.phase === 'victory' && s.state.wave === 12, { screen: s.ui.screen, phase: s.state.phase, wave: s.state.wave });
  check('#end-overlay visible with data-result="victory"', endVic.visible && endVic.dataResult === 'victory', { visible: endVic.visible, result: endVic.dataResult });
  check("#end-title text is '방호선 사수' and end-wave shows 12", endTitleVic.text === '방호선 사수' && endWaveVic.text === '12', { title: endTitleVic.text, wave: endWaveVic.text });
  check('#btn-end-continue visible, #btn-end-restart hidden', btnEndContinueVic.visible && !btnEndRestartVic.visible && btnEndRestartVic.hidden === true, { continueVisible: btnEndContinueVic.visible, restartVisible: btnEndRestartVic.visible, restartHidden: btnEndRestartVic.hidden });
  check('meta on victory: clears === 1 and bestWave >= 12 (ui + localStorage)', s.ui.meta.clears === 1 && !!s.lsMeta && s.lsMeta.clears === 1 && s.ui.meta.bestWave >= 12 && s.lsMeta.bestWave >= 12, { uiMeta: s.ui.meta, lsMeta: s.lsMeta });
  check('victory clears run save (getSave null, localStorage save null, ui.hasSave false)', s.save === null && s.rawSave === null && s.lsSave === null && s.ui.hasSave === false, { save: s.save, rawSave: s.rawSave, hasSave: s.ui.hasSave });
  const tmVictory = await telemetryInfo(p);
  check('telemetry hidden on victory end overlay (hidden true, not visible)', telemetryHiddenOk(tmVictory), tmVictory);
  await p.screenshot('06-victory-1280x720', 1280, 720);

  await p.clickSelector('#btn-end-continue');
  await p.waitFor("(() => { const d = window.__afterheatDebug; const st = d.getState(); return d.getScreen() === 'playing' && st.phase === 'prep' && st.wave === 13 && st.endless === true; })()", 5000, 'continue endless enters prep wave 13');
  await p.waitFor("(() => { const sv = window.__afterheatDebug.getSave(); return !!sv && sv.wave === 13 && sv.endless === true; })()", 3000, 'autosave wave 13 endless');
  await p.waitFor("(() => { const el = document.querySelector('#hud-wave'); return !!el && el.textContent.trim() === '13' && !document.querySelector('#prep-dock').hidden; })()", 3000, 'HUD updates to prep wave 13');
  await p.nextFrames(3);
  s = await snapshot(p);
  const endAfterEndless = await p.dom('#end-overlay');
  const prepDockEndless = await p.dom('#prep-dock');
  const tutEndless = await p.dom('#tutorial-panel');
  check('endless continue: playing prep wave 13 with state.endless true', s.ui.screen === 'playing' && s.state.phase === 'prep' && s.state.wave === 13 && s.state.endless === true, { screen: s.ui.screen, phase: s.state.phase, wave: s.state.wave, endless: s.state.endless });
  const ovEndlessPrep = await overlaySnapshot(p);
  check('endless continue: overlay attractMode false, showPathPreview true, pathPreview non-null, no tool/validCells', isPrepOverlayNoTool(ovEndlessPrep), ovEndlessPrep);
  check('endless run saved (getSave + localStorage wave 13, endless true, scrap matches)', !!s.save && s.save.wave === 13 && s.save.endless === true && s.save.scrap === s.state.scrap && !!s.lsSave && s.lsSave.wave === 13 && s.lsSave.endless === true && s.ui.hasSave === true, { save: s.save && { wave: s.save.wave, endless: s.save.endless, scrap: s.save.scrap }, ls: s.lsSave && { wave: s.lsSave.wave, endless: s.lsSave.endless }, stateScrap: s.state.scrap, hasSave: s.ui.hasSave });
  check('endless continue keeps meta: clears 1, bestWave >= 12 (ui + localStorage)', s.ui.meta.clears === 1 && !!s.lsMeta && s.lsMeta.clears === 1 && s.ui.meta.bestWave >= 12 && s.lsMeta.bestWave >= 12, { uiMeta: s.ui.meta, lsMeta: s.lsMeta });
  check('endless prep: end overlay hidden, prep dock shown, tutorial hidden', !endAfterEndless.visible && prepDockEndless.visible && !tutEndless.visible, { endOverlay: endAfterEndless.visible, prepDock: prepDockEndless.visible, tutorial: tutEndless.visible });
  const tmEndlessPrep = await telemetryInfo(p);
  check(
    'endless prep wave 13 telemetry visible (WG-13 / WG-13E / HOLD / PREP / bracket RNG)',
    telemetryVisibleOk(tmEndlessPrep) &&
      tmEndlessPrep.values.nav === 'HOLD' &&
      tmEndlessPrep.values.pt === 'WG-13' &&
      tmEndlessPrep.values.lat === 'WG-13E' &&
      tmEndlessPrep.values.ctrl === 'PREP' &&
      /^\[RNG .+\]$/.test(tmEndlessPrep.values.rng || ''),
    tmEndlessPrep,
  );
  const waveTotalEndless = await p.dom('#wave-total');
  const endlessCountFromPreview = Number(((waveTotalEndless.text || '').match(/\d+/) || [])[0]);
  check(
    'endless prep wave 13 HUD preview shows a scaled horde count (>= 60, no old 34 assumption)',
    waveTotalEndless.text === `총 ${endlessCountFromPreview}` && Number.isFinite(endlessCountFromPreview) && endlessCountFromPreview >= 60 && endlessCountFromPreview <= 70,
    { waveTotal: waveTotalEndless.text, parsed: endlessCountFromPreview },
  );
  await p.screenshot('07-endless-prep-1280x720', 1280, 720);

  /* ---------------------------------------------------------------- */
  section('11. Pause -> confirm quit -> title');
  await p.clickSelector('#btn-pause');
  await p.waitFor("(() => { const ui = window.__afterheatDebug.getUi(); return ui.modal === 'pause' && ui.paused === true; })()", 3000, 'pause modal opened in endless prep');
  await p.waitVisible('#modal-pause');
  await p.clickSelector('#modal-pause [data-action="open-confirm-quit"]');
  await p.waitFor("window.__afterheatDebug.getUi().modal === 'confirmQuit'", 3000, "pause -> confirmQuit modal");
  await p.waitVisible('#modal-confirm-quit');
  await p.nextFrames(2);
  const confirmQuitDom = await p.evaluateFn(() => {
    const shown = (sel) => { const el = document.querySelector(sel); if (!el) return false; const cs = getComputedStyle(el); const r = el.getBoundingClientRect(); return !el.hidden && cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0; };
    return { modal: window.__afterheatDebug.getUi().modal, confirmVisible: shown('#modal-confirm-quit'), pauseVisible: shown('#modal-pause') };
  });
  check('confirmQuit modal shown from pause (pause modal hidden)', confirmQuitDom.modal === 'confirmQuit' && confirmQuitDom.confirmVisible && !confirmQuitDom.pauseVisible, confirmQuitDom);
  await p.clickSelector('#modal-confirm-quit [data-action="to-title"]');
  await p.waitFor("window.__afterheatDebug.getScreen() === 'title'", 4000, 'toTitle returns to title screen');
  await p.waitVisible('#title-screen');
  await p.nextFrames(6);
  await delay(140);
  s = await snapshot(p);
  const titleAfterEndless = await p.dom('#title-screen');
  const contAfterEndless = await p.dom('#btn-title-continue');
  const hudAfterTitle = await p.dom('#hud-layer');
  const layerAfterTitle = await p.dom('#modal-layer');
  const metaClearsTitle = await p.dom('#meta-clears');
  check('toTitle: title screen visible, HUD + modal layer hidden, modal null', s.screen === 'title' && titleAfterEndless.visible && !hudAfterTitle.visible && layerAfterTitle.hidden && s.ui.modal === null, { screen: s.screen, titleVisible: titleAfterEndless.visible, hudVisible: hudAfterTitle.visible, layerHidden: layerAfterTitle.hidden, modal: s.ui.modal });
  const ovTitleReturn = await overlaySnapshot(p);
  check('toTitle: overlay attractMode true + all gameplay overlay fields empty again', isAttractOverlayEmpty(ovTitleReturn), ovTitleReturn);
  check('toTitle: getState() is fresh preview state while endless save retained', isFreshPreviewState(s.state) && s.ui.hasSave === true && !!s.save && s.save.wave === 13, { preview: { phase: s.state.phase, wave: s.state.wave, scrap: s.state.scrap, barricades: s.state.barricades.length, towers: s.state.towers.length, enemies: s.state.enemies.length, waveRuntime: s.state.waveRuntime }, saveWave: s.save && s.save.wave });
  check('#btn-title-continue visible on title after endless run', contAfterEndless.visible && !contAfterEndless.hidden, { visible: contAfterEndless.visible, hidden: contAfterEndless.hidden });
  check('endless save retained on title: getSave().wave === 13 && endless true + ui.hasSave true', s.ui.hasSave === true && !!s.save && s.save.wave === 13 && s.save.endless === true && !!s.lsSave && s.lsSave.wave === 13 && s.lsSave.endless === true, { hasSave: s.ui.hasSave, save: s.save && { wave: s.save.wave, endless: s.save.endless }, ls: s.lsSave && { wave: s.lsSave.wave, endless: s.lsSave.endless } });
  check('title meta shows clears 1 (#meta-clears "1", ui.meta.clears 1)', metaClearsTitle.text === '1' && s.ui.meta.clears === 1, { dom: metaClearsTitle.text, uiClears: s.ui.meta.clears });
  const canvasTitleReturn = await canvasStats(p);
  check('toTitle: title canvas renders rich showcase feed again', isShowcaseCanvasRich(canvasTitleReturn), canvasTitleReturn);
  await p.screenshot('08-title-after-endless-1280x720', 1280, 720);

  /* ---------------------------------------------------------------- */
  section('12. 1920x1080 layout + fresh reloads');
  await p.setViewport(1920, 1080);
  await p.reload();
  await waitForBoot(p);
  await p.nextFrames(6);
  await delay(140);
  const win19 = await p.evaluateFn(() => ({ iw: window.innerWidth, ih: window.innerHeight, dpr: window.devicePixelRatio }));
  check('viewport switched to 1920x1080', win19.iw === 1920 && win19.ih === 1080, win19);
  s = await snapshot(p);
  const title19 = await p.dom('#title-screen');
  const cont19 = await p.dom('#btn-title-continue');
  const clears19 = await p.dom('#meta-clears');
  check('1920 title: title visible, continue visible, save wave 13 endless, clears 1', s.screen === 'title' && title19.visible && cont19.visible && s.ui.hasSave === true && !!s.save && s.save.wave === 13 && s.save.endless === true && clears19.text === '1' && s.ui.meta.clears === 1, { screen: s.screen, titleVisible: title19.visible, continueVisible: cont19.visible, save: s.save && { wave: s.save.wave, endless: s.save.endless }, clears: clears19.text, uiClears: s.ui.meta.clears });
  const ovTitle1920 = await overlaySnapshot(p);
  check('1920 title overlay: attractMode true + all gameplay overlay fields empty', isAttractOverlayEmpty(ovTitle1920), ovTitle1920);
  check(
    '1920 title getState() is fresh preview state while save holds wave 13 endless',
    isFreshPreviewState(s.state) && s.ui.hasSave === true && !!s.save && s.save.wave === 13 && s.save.endless === true,
    { preview: { phase: s.state.phase, wave: s.state.wave, scrap: s.state.scrap, barricades: s.state.barricades.length, towers: s.state.towers.length, enemies: s.state.enemies.length, waveRuntime: s.state.waveRuntime }, saveWave: s.save && s.save.wave },
  );
  const titleButtons19 = await titleButtonsInfo(p, ['#btn-title-continue', '#btn-title-new', '#btn-title-settings', '#btn-title-help']);
  check('1920 title buttons (continue/new/settings/help) visible and not covered', titleButtonsOk(titleButtons19), titleButtons19);
  const tmTitle1920 = await telemetryInfo(p);
  check(
    '1920 title .telemetry/.feed-frame DOM present and non-blocking (aria-hidden, pointer-events:none, live values)',
    tmTitle1920.exists === true &&
      tmTitle1920.ariaHidden === 'true' &&
      tmTitle1920.pointerEvents === 'none' &&
      tmTitle1920.childPointerEventsNone === true &&
      /^(HOLD|TRACK)$/.test(tmTitle1920.values.nav || '') &&
      /^\[RNG .+\]$/.test(tmTitle1920.values.rng || '') &&
      /^\d{2}:\d{2}:\d{2}$/.test(tmTitle1920.values.time || '') &&
      tmTitle1920.frame.exists === true &&
      tmTitle1920.frame.pointerEvents === 'none' &&
      tmTitle1920.frame.childPointerEventsNone === true &&
      tmTitle1920.frame.rect.w >= 1919 &&
      tmTitle1920.frame.rect.h >= 1079,
    tmTitle1920,
  );
  const ovTitle19 = await overflowInfo(p);
  check('no page overflow at 1920x1080 (title)', ovTitle19.ok, ovTitle19);
  const canvas19 = await canvasStats(p);
  const expW19 = Math.round(canvas19.cssWidth * Math.min(canvas19.dpr, 2));
  const expH19 = Math.round(canvas19.cssHeight * Math.min(canvas19.dpr, 2));
  check(
    '1920 canvas: backing store 1920x1080 (DPR-capped) and rich showcase feed rendered',
    canvas19.cssWidth === 1920 && canvas19.cssHeight === 1080 && canvas19.width === expW19 && canvas19.height === expH19 && isShowcaseCanvasRich(canvas19),
    canvas19,
  );
  await p.screenshot('09-title-1920x1080', 1920, 1080);

  await p.clickSelector('#btn-title-continue');
  await p.waitFor("(() => { const d = window.__afterheatDebug; const st = d.getState(); return d.getScreen() === 'playing' && st.phase === 'prep' && st.wave === 13 && st.endless === true; })()", 5000, 'continue at 1920x1080 resumes prep wave 13 endless');
  await p.nextFrames(3);
  s = await snapshot(p);
  const prepDock19 = await p.dom('#prep-dock');
  const hudWave19 = await p.dom('#hud-wave');
  const ovPrep19 = await overflowInfo(p);
  check('1920 prep wave 13 endless restored (playing, prep dock visible, HUD wave 13)', s.ui.screen === 'playing' && s.state.phase === 'prep' && s.state.wave === 13 && s.state.endless === true && prepDock19.visible && hudWave19.text === '13', { screen: s.ui.screen, phase: s.state.phase, wave: s.state.wave, endless: s.state.endless, prepDock: prepDock19.visible, hudWave: hudWave19.text });
  const ovContinue1920 = await overlaySnapshot(p);
  check('1920 continue from title: overlay attractMode false, showPathPreview true, pathPreview non-null, no tool/validCells', isPrepOverlayNoTool(ovContinue1920), ovContinue1920);
  const titleHidden19 = await p.dom('#title-screen');
  check('1920 continue from title: title DOM hidden', titleHidden19.hidden === true && !titleHidden19.visible, titleHidden19);
  const tmPrep1920 = await telemetryInfo(p);
  check(
    '1920 prep wave 13 endless telemetry visible (HOLD / WG-13 / WG-13E / PREP / bracket RNG)',
    telemetryVisibleOk(tmPrep1920) &&
      tmPrep1920.values.nav === 'HOLD' &&
      tmPrep1920.values.pt === 'WG-13' &&
      tmPrep1920.values.lat === 'WG-13E' &&
      tmPrep1920.values.ctrl === 'PREP' &&
      /^\[RNG .+\]$/.test(tmPrep1920.values.rng || ''),
    tmPrep1920,
  );
  const waveTotal1920 = await p.dom('#wave-total');
  const endless13PreviewCount1920 = Number(((waveTotal1920.text || '').match(/\d+/) || [])[0]);
  check(
    '1920 prep wave 13 endless HUD preview shows scaled count (>= 60) derived from page',
    waveTotal1920.text === `총 ${endless13PreviewCount1920}` && Number.isFinite(endless13PreviewCount1920) && endless13PreviewCount1920 >= 60 && endless13PreviewCount1920 <= 70,
    { waveTotal: waveTotal1920.text, parsed: endless13PreviewCount1920 },
  );
  check('no page overflow at 1920x1080 (prep)', ovPrep19.ok, ovPrep19);
  await p.screenshot('10-prep-1920x1080', 1920, 1080);

  await p.pressKey('Enter', 'Enter', 13);
  await p.waitFor("(() => { const st = window.__afterheatDebug.getState(); return st.phase === 'combat' && st.wave === 13 && st.endless === true && !!st.waveRuntime && st.waveRuntime.total > 0; })()", 3000, 'wave 13 endless combat started at 1920x1080');
  await p.waitFor('window.__afterheatDebug.getState().enemies.length > 0', 8000, 'wave 13 enemies spawned on board');
  await delay(250);
  await p.nextFrames(2);
  const combat19 = await p.evaluateFn(() => {
    const st = window.__afterheatDebug.getState();
    const txt = (id) => {
      const el = document.querySelector(id);
      return el ? (el.textContent || '').trim() : null;
    };
    const root = document.querySelector('#ui-root .telemetry') || document.querySelector('.telemetry');
    const cs = root ? getComputedStyle(root) : null;
    return {
      phase: st.phase,
      wave: st.wave,
      endless: st.endless,
      enemies: st.enemies.length,
      rtTotal: st.waveRuntime ? st.waveRuntime.total : null,
      rtEntries: st.waveRuntime ? st.waveRuntime.entries.length : null,
      rtWave: st.waveRuntime ? st.waveRuntime.wave : null,
      combatDockVisible: !document.querySelector('#combat-dock').hidden,
      tmNav: txt('#tm-nav'),
      tmPt: txt('#tm-pt'),
      tmLat: txt('#tm-lat'),
      tmCtrl: txt('#tm-ctrl'),
      tmCam: txt('#tm-cam'),
      tmRng: txt('#tm-rng'),
      telemetryHidden: root ? root.hidden === true : null,
      telemetryDisplay: cs ? cs.display : null,
    };
  });
  const ovCombat19 = await overflowInfo(p);
  check('1920 combat wave 13 endless: enemies on board, combat dock visible, no overflow', combat19.phase === 'combat' && combat19.wave === 13 && combat19.endless === true && combat19.enemies > 0 && combat19.combatDockVisible === true && ovCombat19.ok, { ...combat19, overflow: ovCombat19 });
  check(
    '1920 endless wave 13 runtime total matches prep preview (>0) with entries === total (no hardcoded old 34)',
    combat19.rtWave === 13 &&
      combat19.rtTotal === endless13PreviewCount1920 &&
      combat19.rtTotal > 0 &&
      combat19.rtTotal >= 60 &&
      combat19.rtTotal <= 70 &&
      combat19.rtEntries === combat19.rtTotal,
    { rtTotal: combat19.rtTotal, rtEntries: combat19.rtEntries, preview: endless13PreviewCount1920 },
  );
  check(
    '1920 wave 13 combat telemetry tracks live enemies (TRACK / WG-13 / WG-13E / CMBT / LIVE / numeric RNG)',
    combat19.telemetryHidden === false &&
      combat19.telemetryDisplay !== 'none' &&
      combat19.tmNav === 'TRACK' &&
      combat19.tmPt === 'WG-13' &&
      combat19.tmLat === 'WG-13E' &&
      combat19.tmCtrl === 'CMBT' &&
      combat19.tmCam === '02 // LIVE' &&
      /^\[RNG \d+\.\d+\]$/.test(combat19.tmRng || ''),
    combat19,
  );
  await p.screenshot('11-combat-1920x1080', 1920, 1080);

  // Fresh reload back at 1280x720 (also proves mid-combat reload returns to the last prep save).
  await p.setViewport(1280, 720);
  await p.reload();
  await waitForBoot(p);
  await p.nextFrames(6);
  await delay(140);
  const win12 = await p.evaluateFn(() => ({ iw: window.innerWidth, ih: window.innerHeight, dpr: window.devicePixelRatio }));
  s = await snapshot(p);
  const title12 = await p.dom('#title-screen');
  const cont12 = await p.dom('#btn-title-continue');
  const clears12 = await p.dom('#meta-clears');
  const ovTitle12 = await overflowInfo(p);
  const canvas12 = await canvasStats(p);
  check('fresh reload at 1280x720: viewport 1280x720, title visible, continue visible', win12.iw === 1280 && win12.ih === 720 && s.screen === 'title' && title12.visible && cont12.visible, { win: win12, screen: s.screen, titleVisible: title12.visible, continueVisible: cont12.visible });
  const ovFinalTitle = await overlaySnapshot(p);
  check('after final mid-combat reload title overlay: attractMode true + all gameplay overlay fields empty', isAttractOverlayEmpty(ovFinalTitle), ovFinalTitle);
  check(
    'after final mid-combat reload title: getState() fresh preview state while save retains wave 13 endless',
    isFreshPreviewState(s.state) && s.ui.hasSave === true && !!s.save && s.save.wave === 13 && s.save.endless === true,
    { preview: { phase: s.state.phase, wave: s.state.wave, scrap: s.state.scrap, barricades: s.state.barricades.length, towers: s.state.towers.length, enemies: s.state.enemies.length, waveRuntime: s.state.waveRuntime }, saveWave: s.save && s.save.wave },
  );
  check('after mid-combat reload: save retained at wave 13 endless, clears 1, no overflow, canvas redrawn with rich showcase', s.ui.hasSave === true && !!s.save && s.save.wave === 13 && s.save.endless === true && clears12.text === '1' && s.ui.meta.clears === 1 && ovTitle12.ok && canvas12.cssWidth === 1280 && canvas12.cssHeight === 720 && isShowcaseCanvasRich(canvas12), { hasSave: s.ui.hasSave, save: s.save && { wave: s.save.wave, endless: s.save.endless }, clears: clears12.text, uiClears: s.ui.meta.clears, overflow: ovTitle12, canvas: canvas12 });
  const tmFinalTitle = await telemetryInfo(p);
  check(
    'after final reload title: telemetry/feed DOM non-blocking with live values (aria-hidden, pointer-events:none, #tm-nav/#tm-rng/#tm-time)',
    tmFinalTitle.exists === true &&
      tmFinalTitle.ariaHidden === 'true' &&
      tmFinalTitle.pointerEvents === 'none' &&
      tmFinalTitle.childPointerEventsNone === true &&
      /^(HOLD|TRACK)$/.test(tmFinalTitle.values.nav || '') &&
      /^\[RNG .+\]$/.test(tmFinalTitle.values.rng || '') &&
      /^\d{2}:\d{2}:\d{2}$/.test(tmFinalTitle.values.time || '') &&
      tmFinalTitle.frame.exists === true &&
      tmFinalTitle.frame.pointerEvents === 'none' &&
      tmFinalTitle.frame.childPointerEventsNone === true,
    tmFinalTitle,
  );
  await p.screenshot('12-title-1280x720-reload', 1280, 720);

  /* ---------------------------------------------------------------- */
  section('13. Final assertions');
  check('zero console errors / exceptions / browser error logs collected', p.errors.length === 0, p.errors);
  const expectedShots = [
    '01-title-1280x720.png',
    '02-prep-built-1280x720.png',
    '03-combat-1280x720.png',
    '04-prep-wave2-1280x720.png',
    '05-defeat-1280x720.png',
    '06-victory-1280x720.png',
    '07-endless-prep-1280x720.png',
    '08-title-after-endless-1280x720.png',
    '09-title-1920x1080.png',
    '10-prep-1920x1080.png',
    '11-combat-1920x1080.png',
    '12-title-1280x720-reload.png',
  ];
  const captured = new Map(p.screenshots.map((shot) => [shot.name, shot]));
  for (const name of expectedShots) {
    const shot = captured.get(name);
    if (!shot) {
      check(`screenshot ${name} captured`, false, 'not captured');
      continue;
    }
    const exists = fs.existsSync(shot.file);
    const size = exists ? fs.statSync(shot.file).size : 0;
    const dimMatch = /-(\d+)x(\d+)(?:-reload)?\.png$/.exec(name);
    const dimsOk = !dimMatch || (shot.width === Number(dimMatch[1]) && shot.height === Number(dimMatch[2]));
    check(
      `screenshot ${name} exists, > 10KB, dimensions ${shot.width}x${shot.height}`,
      exists && size > 10240 && size === shot.bytes && dimsOk && shot.width > 0 && shot.height > 0,
      { file: shot.file, size, capturedBytes: shot.bytes, width: shot.width, height: shot.height },
    );
  }
}

/* ------------------------------------------------------------------ */
/* Main                                                                */
/* ------------------------------------------------------------------ */

const resources = { browser: null, cdp: null, preview: null, profileDir: null, e2eDist: null };
let cleanedUp = false;

async function cleanup() {
  if (cleanedUp) return;
  cleanedUp = true;
  try {
    resources.cdp?.close();
  } catch {
    // ignore
  }
  try {
    if (resources.browser?.proc) killProcessTree(resources.browser.proc);
  } catch {
    // ignore
  }
  try {
    if (resources.preview?.proc) killProcessTree(resources.preview.proc);
  } catch {
    // ignore
  }
  if (resources.profileDir) {
    await delay(350);
    const removed = await removeDirBestEffort(resources.profileDir);
    if (!removed) console.warn(`[e2e] warning: could not fully remove temp browser profile: ${resources.profileDir}`);
  }
  if (resources.e2eDist) {
    const removed = await removeDirBestEffort(resources.e2eDist);
    if (!removed) console.warn(`[e2e] warning: could not fully remove temp E2E bundle dir: ${resources.e2eDist}`);
  }
}

process.on('SIGINT', () => {
  cleanup().finally(() => process.exit(130));
});
process.on('SIGTERM', () => {
  cleanup().finally(() => process.exit(143));
});

let exitCode = 1;
try {
  const args = parseArgs(process.argv.slice(2));
  outDir = args.outDir;

  let baseUrl;
  if (args.url) {
    baseUrl = args.url;
    console.log(`[e2e] using existing server ${baseUrl} (must be an E2E-mode build or DEV server for the ?e2e=1 hook)`);
  } else {
    const e2eDist = fs.mkdtempSync(path.join(os.tmpdir(), 'afterheat-e2e-dist-'));
    resources.e2eDist = e2eDist;
    console.log('[e2e] building E2E-mode bundle (vite build --mode e2e) into temp dir ...');
    await buildE2eBundle(repoRoot, e2eDist);
    const preview = await startPreviewServer(repoRoot, e2eDist);
    resources.preview = preview;
    baseUrl = preview.url;
    console.log(`[e2e] started vite preview (E2E-mode bundle) on ${preview.url} (pid ${preview.proc.pid})`);
  }
  const testUrl = withE2eParam(baseUrl);

  fs.mkdirSync(outDir, { recursive: true });
  for (const entry of fs.readdirSync(outDir)) {
    if (/\.png$/i.test(entry)) fs.rmSync(path.join(outDir, entry), { force: true });
  }

  const browser = await launchBrowser({ width: 1280, height: 720 });
  resources.browser = browser;
  resources.profileDir = browser.profileDir;
  console.log(`[e2e] browser: ${browser.browser.path} (${browser.browser.source}), profile: ${browser.profileDir}`);
  console.log(`[e2e] test url: ${testUrl}`);
  console.log(`[e2e] screenshots dir: ${outDir}`);

  const target = await findPageTarget(browser.port);
  const cdp = await CdpClient.connect(target.webSocketDebuggerUrl);
  resources.cdp = cdp;
  page = new E2EPage(cdp, { outDir });
  await page.init();
  await page.setViewport(1280, 720);
  await runGateChecks(page, baseUrl);
  await page.navigate(testUrl);
  await waitForBoot(page);

  await runScenario(page);
  exitCode = printSummary();
} catch (err) {
  console.error('\n[E2E ABORTED]', err && err.stack ? err.stack : String(err));
  check(`aborted during step "${currentStep}"`, false, err && err.message ? err.message : String(err));
  if (page) {
    try {
      const diagnostics = await page.evaluate(`(() => {
        const d = window.__afterheatDebug;
        const ls = (k) => { try { const raw = localStorage.getItem(k); return raw == null ? null : JSON.parse(raw); } catch (e) { return { error: String(e) }; } };
        const out = {
          href: location.href,
          readyState: document.readyState,
          hasDebugApi: !!d,
          meta: ls('zdefence.meta.v1'),
          settings: ls('zdefence.settings.v1'),
          rawSave: localStorage.getItem('zdefence.save.v1') !== null,
        };
        if (d) {
          try { out.screen = d.getScreen(); } catch (e) { out.screen = 'error: ' + e; }
          try { out.ui = d.getUi(); } catch (e) { out.ui = 'error: ' + e; }
          try {
            const st = d.getState();
            out.state = {
              phase: st.phase, wave: st.wave, endless: st.endless, scrap: st.scrap,
              base: st.base, barricades: st.barricades.length, towers: st.towers.length,
              enemies: st.enemies.length, stats: st.stats, abilities: st.abilities, totalTime: st.totalTime,
              waveRuntime: st.waveRuntime ? { wave: st.waveRuntime.wave, total: st.waveRuntime.total, killed: st.waveRuntime.killed, breached: st.waveRuntime.breached, nextIndex: st.waveRuntime.nextIndex, elapsed: st.waveRuntime.elapsed } : null,
            };
          } catch (e) { out.state = 'error: ' + e; }
          try { const sv = d.getSave(); out.save = sv ? { wave: sv.wave, endless: sv.endless, scrap: sv.scrap, barricades: sv.barricades.length, towers: sv.towers.length } : null; } catch (e) { out.save = 'error: ' + e; }
        }
        return out;
      })()`);
      console.error('[E2E DIAGNOSTICS]', safeJson(diagnostics, 2500));
    } catch (diagErr) {
      console.error('[E2E DIAGNOSTICS] unavailable:', diagErr.message);
    }
  }
  exitCode = printSummary();
} finally {
  await cleanup();
}
process.exit(exitCode);
