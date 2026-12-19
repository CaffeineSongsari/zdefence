#!/usr/bin/env node
/**
 * AFTERHEAT — production-build global gate check (FB-06 / R4-02)
 * plus concept-redesign title UI / showcase canvas checks.
 *
 * Usage (from repo root, after `npm.cmd run build`):
 *   node tests/e2e/check-prod-globals.mjs
 *
 * Serves the production `dist/` with `vite preview` and verifies in a real
 * headless browser that NEITHER `window.__afterheatApp` NOR
 * `window.__afterheatDebug` exists for:
 *   plain URL, ?e2e=0, ?e2e (no value), ?e2e=true and ?e2e=1.
 * The debug hook is only available in DEV servers or dedicated `--mode e2e`
 * builds (see tests/e2e/run-e2e.mjs); production always boots the normal app.
 * Without using any debug API, the plain-URL production title must also show
 * the new pod-feed UI (.feed-frame/.feed-fx/.telemetry, concept heading/menu)
 * and paint a non-blank showcase canvas with luminance variance + bright
 * coverage across the frame.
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
const distDir = path.join(repoRoot, 'dist');

let passed = 0;
let failed = 0;
const failures = [];
function check(name, condition, detail) {
  if (condition) {
    passed += 1;
    console.log(`  ok   ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  FAIL ${name}${detail !== undefined ? ` :: ${safeJson(detail, 500)}` : ''}`);
  }
}

async function startPreview(cwd, outDir) {
  if (!fs.existsSync(path.join(outDir, 'index.html'))) {
    throw new Error('dist/index.html is missing. Run "npm.cmd run build" first.');
  }
  const viteBin = path.join(cwd, 'node_modules', 'vite', 'bin', 'vite.js');
  if (!fs.existsSync(viteBin)) {
    throw new Error(`Vite is not installed at ${viteBin}. Run "npm.cmd install" first.`);
  }
  const port = await getFreePort();
  const proc = spawn(
    process.execPath,
    [viteBin, 'preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort', '--outDir', outDir],
    { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  let output = '';
  const onData = (chunk) => {
    output = (output + String(chunk)).slice(-3000);
  };
  proc.stdout?.on('data', onData);
  proc.stderr?.on('data', onData);
  const url = `http://127.0.0.1:${port}/`;
  const deadline = Date.now() + 20000;
  for (;;) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1500) });
      if (res.status === 200) {
        await res.arrayBuffer().catch(() => {});
        return { proc, url };
      }
    } catch {
      // not ready
    }
    if (Date.now() >= deadline) {
      killProcessTree(proc);
      throw new Error(`vite preview did not become ready at ${url}\n${output}`);
    }
    await delay(150);
  }
}

const resources = { cdp: null, browser: null, profileDir: null, preview: null };
let cleaned = false;
async function cleanup() {
  if (cleaned) return;
  cleaned = true;
  try { resources.cdp?.close(); } catch { /* ignore */ }
  try { if (resources.browser?.proc) killProcessTree(resources.browser.proc); } catch { /* ignore */ }
  try { if (resources.preview?.proc) killProcessTree(resources.preview.proc); } catch { /* ignore */ }
  if (resources.profileDir) {
    await delay(250);
    await removeDirBestEffort(resources.profileDir);
  }
}
process.on('SIGINT', () => cleanup().finally(() => process.exit(130)));
process.on('SIGTERM', () => cleanup().finally(() => process.exit(143)));

let exitCode = 1;
let page = null;
try {
  console.log('[prod-gate] serving production dist/ with vite preview ...');
  resources.preview = await startPreview(repoRoot, distDir);
  const baseUrl = resources.preview.url;
  const browser = await launchBrowser({ width: 1280, height: 720 });
  resources.browser = browser;
  resources.profileDir = browser.profileDir;
  const target = await findPageTarget(browser.port);
  const cdp = await CdpClient.connect(target.webSocketDebuggerUrl);
  resources.cdp = cdp;
  page = new E2EPage(cdp, { outDir: path.join(os.tmpdir(), 'afterheat-e2e') });
  await page.init();
  await page.setViewport(1280, 720);

  console.log('\n== Production build: debug/dev globals gate ==');
  const variants = [
    ['plain URL', ''],
    ['?e2e=0', '?e2e=0'],
    ['?e2e (no value)', '?e2e'],
    ['?e2e=true', '?e2e=true'],
    ['?e2e=1', '?e2e=1'],
  ];
  for (const [label, search] of variants) {
    const url = baseUrl + search;
    await page.navigate(url);
    await page.waitVisible('#title-screen', 9000);
    await page.nextFrames(3);
    const g = await page.evaluate(`({
      href: location.href,
      debugType: typeof window.__afterheatDebug,
      appType: typeof window.__afterheatApp,
      debugOwn: Object.prototype.hasOwnProperty.call(window, '__afterheatDebug'),
      appOwn: Object.prototype.hasOwnProperty.call(window, '__afterheatApp'),
      titleVisible: !!document.querySelector('#title-screen') && !document.querySelector('#title-screen').hidden,
      newVisible: !!document.querySelector('#btn-title-new') && !document.querySelector('#btn-title-new').hidden,
      scriptSrc: (document.querySelector('script[src]') || {}).getAttribute ? document.querySelector('script[src]').getAttribute('src') : null,
      canvasOk: (() => { const c = document.querySelector('#game-canvas'); return !!c && c.width > 0 && c.height > 0; })(),
    })`);
    check(
      `${label}: no __afterheatApp / __afterheatDebug globals in production`,
      g.debugType === 'undefined' && g.appType === 'undefined' && !g.debugOwn && !g.appOwn,
      g,
    );
    check(
      `${label}: production app still boots (title/new game/canvas)`,
      g.titleVisible && g.newVisible && g.canvasOk,
      g,
    );
    if (label === 'plain URL') {
      check('production script asset uses relative ./assets path', typeof g.scriptSrc === 'string' && g.scriptSrc.startsWith('./assets/'), g.scriptSrc);
      const title = await page.dom('#btn-title-new');
      check('production title "새 게임" button visible via DOM snapshot', title.visible === true, title);
    }
  }

  console.log('\n== Production build: concept title UI + showcase canvas (no debug API) ==');
  await page.navigate(baseUrl);
  await page.waitVisible('#title-screen', 9000);
  await page.nextFrames(4);
  await delay(200);
  const titleUi = await page.evaluate(`(() => {
    const info = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return { exists: false };
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      const opacity = parseFloat(cs.opacity);
      const visible =
        !el.hidden &&
        cs.display !== 'none' &&
        cs.visibility !== 'hidden' &&
        cs.visibility !== 'collapse' &&
        opacity > 0.01 &&
        r.width > 0.5 &&
        r.height > 0.5;
      return {
        exists: true,
        visible,
        hidden: el.hidden === true,
        ariaHidden: el.getAttribute('aria-hidden'),
        pointerEvents: cs.pointerEvents,
        display: cs.display,
        text: (el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 140),
      };
    };
    return {
      title: info('#title-screen'),
      heading: info('#title-heading'),
      newBtn: info('#btn-title-new'),
      settingsBtn: info('#btn-title-settings'),
      helpBtn: info('#btn-title-help'),
      feedFrame: info('.feed-frame'),
      feedFx: info('.feed-fx'),
      telemetry: info('.telemetry'),
      debugType: typeof window.__afterheatDebug,
      appType: typeof window.__afterheatApp,
    };
  })()`);
  check(
    'production title shows concept feed UI (#title-screen, #btn-title-new/#btn-title-settings/#btn-title-help visible; .feed-frame/.feed-fx/.telemetry exist)',
    titleUi.title.visible &&
      titleUi.newBtn.visible &&
      titleUi.settingsBtn.visible &&
      titleUi.helpBtn.visible &&
      titleUi.feedFrame.exists &&
      titleUi.feedFx.exists &&
      titleUi.telemetry.exists,
    titleUi,
  );
  check(
    'production decorative layers (.feed-frame/.feed-fx/.telemetry) are aria-hidden="true" with pointer-events:none',
    [titleUi.feedFrame, titleUi.feedFx, titleUi.telemetry].every(
      (d) => d.exists && d.ariaHidden === 'true' && d.pointerEvents === 'none',
    ),
    { feedFrame: titleUi.feedFrame, feedFx: titleUi.feedFx, telemetry: titleUi.telemetry },
  );
  check(
    'production title heading shows 잔열 / AFTERHEAT concept logo and plain URL exposes no debug/app globals',
    titleUi.heading.exists &&
      titleUi.heading.text.includes('잔열') &&
      titleUi.heading.text.includes('AFTERHEAT') &&
      titleUi.debugType === 'undefined' &&
      titleUi.appType === 'undefined',
    { heading: titleUi.heading, debugType: titleUi.debugType, appType: titleUi.appType },
  );

  const showcase = await page.evaluate(`(() => {
    const c = document.querySelector('#game-canvas');
    if (!c) return { error: 'no #game-canvas' };
    const ctx = c.getContext('2d');
    if (!ctx) return { error: 'no 2d context' };
    const w = c.width;
    const h = c.height;
    if (!w || !h) return { error: 'zero backing size', width: w, height: h };
    const data = ctx.getImageData(0, 0, w, h).data;
    const stepX = Math.max(1, Math.floor(w / 160));
    const stepY = Math.max(1, Math.floor(h / 90));
    const gridW = 8;
    const gridH = 6;
    const cellN = new Array(gridW * gridH).fill(0);
    const cellBright = new Array(gridW * gridH).fill(0);
    const colors = new Set();
    let n = 0;
    let opaque = 0;
    let sum = 0;
    let sumSq = 0;
    let bright = 0;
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
        if (lum >= 120) bright += 1;
        colors.add(((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3));
        const gx = Math.min(gridW - 1, Math.floor((x / w) * gridW));
        const gy = Math.min(gridH - 1, Math.floor((y / h) * gridH));
        const gi = gy * gridW + gx;
        cellN[gi] += 1;
        if (lum >= 110) cellBright[gi] += 1;
      }
    }
    const mean = sum / n;
    const variance = sumSq / n - mean * mean;
    const brightCells = cellBright.filter((count, i) => count >= Math.max(2, cellN[i] * 0.01)).length;
    return {
      width: w,
      height: h,
      cssWidth: c.clientWidth,
      cssHeight: c.clientHeight,
      sampled: n,
      alphaRatio: +(opaque / n).toFixed(4),
      mean: +mean.toFixed(2),
      variance: +variance.toFixed(2),
      brightRatio: +(bright / n).toFixed(4),
      distinct: colors.size,
      brightCells,
      gridCells: gridW * gridH,
    };
  })()`);
  check(
    'production title canvas is non-blank with rich showcase (1280x720, opaque, luminance variance, bright coverage spread across grid, distinct tones)',
    !showcase.error &&
      showcase.width > 0 &&
      showcase.height > 0 &&
      showcase.cssWidth === 1280 &&
      showcase.cssHeight === 720 &&
      showcase.alphaRatio > 0.98 &&
      showcase.variance > 150 &&
      showcase.brightRatio > 0.03 &&
      showcase.distinct > 40 &&
      showcase.brightCells >= 20,
    showcase,
  );

  check('zero console errors / page exceptions in production run', page.errors.length === 0, page.errors.slice(0, 5));
  exitCode = failed === 0 && page.errors.length === 0 ? 0 : 1;
} catch (err) {
  failed += 1;
  failures.push(String(err && err.message ? err.message : err));
  console.error('[prod-gate] aborted:', err && err.stack ? err.stack : err);
  exitCode = 1;
} finally {
  await cleanup();
}

console.log('\n============================================================');
console.log(`PROD GATE RESULT: ${passed} passed, ${failed} failed`);
if (failures.length) console.log('Failures: ' + failures.join(' | '));
console.log(`result: ${exitCode === 0 ? 'PASS' : 'FAIL'}`);
console.log('============================================================');
process.exit(exitCode);
