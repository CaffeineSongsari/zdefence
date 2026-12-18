#!/usr/bin/env node
/**
 * R4 independent real-browser E2E (CDP, zero npm deps) — round 2 (FB-05..10).
 *
 * Verifies:
 *  - production dist/ served under /zdefence/: no __afterheatApp/__afterheatDebug
 *    for plain URL, ?e2e=0, ?e2e, ?e2e=true, ?e2e=1
 *  - explicit E2E-mode bundle (`vite build --mode e2e` into a temp dir): debug API
 *    exists only for exact ?e2e=1, never __afterheatApp, snapshots are detached
 *  - DEV server: same exact ?e2e=1 gate, no __afterheatApp
 *  - full gameplay journey + pause/modal input freeze (FB-07) + unlock retry (FB-09)
 * Screenshots are written to %TEMP%/afterheat-r4 (or --out).
 *
 * Usage:
 *   npm.cmd run build
 *   node tests/qa/r4/run-r4-e2e.mjs [--out <dir>]
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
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
} from '../../e2e/cdp.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..', '..');
const distDir = path.join(repoRoot, 'dist');
const PREFIX = '/zdefence/';

function parseArgs(argv) {
  const out = { outDir: path.join(os.tmpdir(), 'afterheat-r4') };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out' && argv[i + 1]) {
      out.outDir = path.resolve(argv[i + 1]);
      i += 1;
    } else if (argv[i] === '--help' || argv[i] === '-h') {
      console.log('Usage: node tests/qa/r4/run-r4-e2e.mjs [--out <dir>]');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${argv[i]}`);
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Bookkeeping                                                         */
/* ------------------------------------------------------------------ */

let passed = 0;
let failed = 0;
let sectionName = 'setup';
const failures = [];
const probes = [];

function section(name) {
  sectionName = name;
  console.log(`\n== ${name} ==`);
}

function check(name, cond, detail) {
  if (cond) {
    passed += 1;
    console.log(`  ok   ${name}`);
    return true;
  }
  failed += 1;
  failures.push({ section: sectionName, name, detail });
  console.log(`  FAIL ${name}${detail !== undefined ? ` :: ${safeJson(detail, 600)}` : ''}`);
  return false;
}

function probe(name, detail) {
  probes.push({ section: sectionName, name, detail });
  console.log(`  probe ${name} :: ${safeJson(detail, 700)}`);
}

/* ------------------------------------------------------------------ */
/* Subpath static server (mirrors GitHub Pages /<repo>/)               */
/* ------------------------------------------------------------------ */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
};

async function startSubpathServer(dir) {
  const rootDir = path.resolve(dir);
  const requests = [];
  const server = http.createServer((req, res) => {
    const rawPath = (req.url || '/').split('?')[0];
    let urlPath;
    try {
      urlPath = decodeURIComponent(rawPath);
    } catch {
      urlPath = rawPath;
    }
    const send = (status, body, type = 'text/plain; charset=utf-8') => {
      requests.push({ method: req.method, path: urlPath, status });
      res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
      res.end(body);
    };
    if (!urlPath.startsWith(PREFIX)) return send(404, 'not found');
    let rel = urlPath.slice(PREFIX.length);
    if (rel === '' || rel.endsWith('/')) rel += 'index.html';
    const full = path.resolve(rootDir, rel);
    if (!full.startsWith(rootDir) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      return send(404, 'not found');
    }
    const ext = path.extname(full).toLowerCase();
    const body = fs.readFileSync(full);
    requests.push({ method: req.method, path: urlPath, status: 200 });
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
    });
    res.end(body);
  });
  const port = await getFreePort();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return {
    server,
    port,
    url: `http://127.0.0.1:${port}${PREFIX}`,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/* ------------------------------------------------------------------ */
/* E2E-mode bundle + DEV server                                        */
/* ------------------------------------------------------------------ */

function resolveViteBin() {
  const viteBin = path.join(repoRoot, 'node_modules', 'vite', 'bin', 'vite.js');
  if (!fs.existsSync(viteBin)) throw new Error(`Vite not installed at ${viteBin}`);
  return viteBin;
}

async function buildE2eBundle(outDir) {
  const viteBin = resolveViteBin();
  await new Promise((resolve, reject) => {
    const proc = spawn(
      process.execPath,
      [viteBin, 'build', '--mode', 'e2e', '--outDir', outDir, '--emptyOutDir', '--logLevel', 'warn'],
      { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );
    let output = '';
    const onData = (c) => { output = (output + String(c)).slice(-4000); };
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

async function startViteDev() {
  const viteBin = resolveViteBin();
  const port = await getFreePort();
  const proc = spawn(
    process.execPath,
    [viteBin, '--host', '127.0.0.1', '--port', String(port), '--strictPort', '--logLevel', 'error'],
    { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  let output = '';
  const onData = (c) => { output = (output + String(c)).slice(-3000); };
  proc.stdout?.on('data', onData);
  proc.stderr?.on('data', onData);
  let exited = false;
  proc.on('exit', () => { exited = true; });
  const url = `http://127.0.0.1:${port}/`;
  const deadline = Date.now() + 25000;
  for (;;) {
    if (exited) throw new Error(`vite dev exited early.\n${output}`);
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (res.status === 200) {
        await res.arrayBuffer().catch(() => {});
        return { proc, port, url, output: () => output };
      }
    } catch { /* not ready */ }
    if (Date.now() >= deadline) {
      killProcessTree(proc);
      throw new Error(`vite dev did not become ready at ${url}\n${output}`);
    }
    await delay(150);
  }
}

function snapshotDist() {
  const out = [];
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) walk(full);
      else {
        const st = fs.statSync(full);
        out.push(`${path.relative(distDir, full).replace(/\\/g, '/')}:${st.size}:${st.mtimeMs}`);
      }
    }
  };
  walk(distDir);
  return out.sort();
}

function scanBundleStrings(dir) {
  const jsFiles = [];
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.name.endsWith('.js')) jsFiles.push(full);
    }
  };
  walk(dir);
  const text = jsFiles.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  return {
    files: jsFiles.length,
    hasDebug: /__afterheatDebug/.test(text),
    hasApp: /__afterheatApp/.test(text),
  };
}

/* ------------------------------------------------------------------ */
/* Page helpers                                                        */
/* ------------------------------------------------------------------ */

const SNAP_EXPR = `(() => {
  const d = window.__afterheatDebug;
  if (!d) return null;
  const raw = (k) => localStorage.getItem(k);
  const ls = (k) => { try { const r = raw(k); return r == null ? null : JSON.parse(r); } catch { return { __parseError: true }; } };
  return {
    screen: d.getScreen(),
    ui: d.getUi(),
    state: d.getState(),
    save: d.getSave(),
    rawSave: raw('zdefence.save.v1'),
    lsSave: ls('zdefence.save.v1'),
    lsMeta: ls('zdefence.meta.v1'),
    lsSettings: ls('zdefence.settings.v1'),
  };
})()`;

const snap = (p) => p.evaluate(SNAP_EXPR);

/** JSON snapshot of state/UI fields relevant to pause/modal input blocking. */
const STABLE_EXPR = `(() => {
  const d = window.__afterheatDebug;
  const st = d.getState();
  const ui = d.getUi();
  return JSON.stringify({
    phase: st.phase, wave: st.wave, scrap: st.scrap, totalTime: st.totalTime,
    baseHp: st.base.hp, baseLevels: st.base.levels,
    barricades: st.barricades, towers: st.towers, abilities: st.abilities,
    speed: ui.speed, activeTool: ui.activeTool, activeAbility: ui.activeAbility,
    selected: ui.selected, basePanelOpen: ui.basePanelOpen, modal: ui.modal, paused: ui.paused,
  });
})()`;
const stableState = (p) => p.evaluate(STABLE_EXPR);

async function waitForBoot(p) {
  await p.waitFor(
    `!!(window.__afterheatDebug && typeof window.__afterheatDebug.getState === 'function')`,
    20000,
    'debug API ready',
  );
  await p.waitFor(`window.__afterheatDebug.getScreen() === 'title'`, 10000, "screen 'title'");
  await p.waitVisible('#title-screen', 6000);
  await p.nextFrames(3);
}

async function cellPoint(p, cell) {
  const pt = await p.evaluate(
    `window.__afterheatDebug.findCellClient({ x: ${Number(cell.x)}, y: ${Number(cell.y)} })`,
  );
  if (!pt) return null;
  const hit = await p.evaluateFn(
    (x, y) => {
      const el = document.elementFromPoint(x, y);
      return el ? el.id || el.tagName : null;
    },
    pt.x,
    pt.y,
  );
  return { ...pt, hit };
}

async function clickCell(p, cell, button = 'left') {
  const pt = await cellPoint(p, cell);
  if (!pt) throw new Error(`no client point for cell ${safeJson(cell)}`);
  await p.clickPoint(pt.x, pt.y, button);
  return pt;
}

async function canvasStats(p) {
  return p.evaluateFn(() => {
    const c = document.querySelector('#game-canvas');
    const ctx = c.getContext('2d');
    const w = c.width;
    const h = c.height;
    const data = ctx.getImageData(0, 0, w, h).data;
    const stepX = Math.max(1, Math.floor(w / 160));
    const stepY = Math.max(1, Math.floor(h / 90));
    const colors = new Set();
    let n = 0;
    let opaque = 0;
    let sum = 0;
    let sumSq = 0;
    for (let y = 0; y < h; y += stepY) {
      for (let x = 0; x < w; x += stepX) {
        const i = (y * w + x) * 4;
        const r = data[i], g = data[i + 1], b = data[i + 2], a = data[i + 3];
        const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        n += 1;
        if (a > 250) opaque += 1;
        sum += lum;
        sumSq += lum * lum;
        colors.add(((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3));
      }
    }
    const mean = sum / n;
    return {
      width: w, height: h, cssWidth: c.clientWidth, cssHeight: c.clientHeight,
      dpr: window.devicePixelRatio || 1,
      innerWidth: window.innerWidth, innerHeight: window.innerHeight,
      alphaRatio: +(opaque / n).toFixed(4),
      variance: +(sumSq / n - mean * mean).toFixed(2),
      distinct: colors.size,
    };
  });
}

async function overflow(p) {
  return p.evaluateFn(() => {
    const de = document.documentElement;
    return {
      ok: de.scrollWidth <= window.innerWidth + 1 && de.scrollHeight <= window.innerHeight + 1,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      scrollWidth: de.scrollWidth,
      scrollHeight: de.scrollHeight,
    };
  });
}

async function setRangeValue(p, selector, value) {
  const r = await p.evaluateFn(
    (sel, val) => {
      const el = document.querySelector(sel);
      if (!el) return { ok: false };
      el.focus();
      el.value = String(val);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return { ok: true, value: el.value };
    },
    selector,
    value,
  );
  if (!r?.ok) throw new Error(`setRangeValue(${selector}) failed`);
  await p.nextFrames(2);
}

async function setCheckbox(p, selector, checked) {
  const r = await p.evaluateFn(
    (sel, val) => {
      const el = document.querySelector(sel);
      if (!el) return { ok: false };
      el.checked = Boolean(val);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true };
    },
    selector,
    checked,
  );
  if (!r?.ok) throw new Error(`setCheckbox(${selector}) failed`);
  await p.nextFrames(2);
}

const sameSettings = (a, b) =>
  !!a && !!b &&
  Math.abs(a.volume - b.volume) < 1e-9 &&
  a.muted === b.muted && a.grain === b.grain && a.shake === b.shake && a.reducedMotion === b.reducedMotion;

function sameSave(a, b) {
  if (!a || !b) return false;
  return (
    a.version === b.version && a.wave === b.wave && a.endless === b.endless && a.scrap === b.scrap &&
    a.seed === b.seed && a.nextId === b.nextId &&
    a.base.hp === b.base.hp && a.base.maxHp === b.base.maxHp &&
    JSON.stringify(a.base.levels) === JSON.stringify(b.base.levels) &&
    JSON.stringify(a.barricades) === JSON.stringify(b.barricades) &&
    JSON.stringify(a.towers) === JSON.stringify(b.towers) &&
    JSON.stringify(a.stats) === JSON.stringify(b.stats)
  );
}

/* ------------------------------------------------------------------ */
/* Scenario                                                            */
/* ------------------------------------------------------------------ */

async function runScenario(page, cdp, net, env, outDir) {
  const { prodSub, e2eSub, dev, prodBundle, e2eBundle } = env;
  await page.setViewport(1280, 720);

  /* 0a. Production dist/ under subpath + global gate */
  section('0a. Production dist/: /zdefence/ subpath + no debug globals (FB-06)');
  const htmlRes = await fetch(prodSub.url);
  const htmlText = await htmlRes.text();
  check('GET /zdefence/ (production dist) -> 200 HTML', htmlRes.status === 200 && /<div id="app">/.test(htmlText), htmlRes.status);
  const refs = [...htmlText.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]);
  const assetRefs = refs.filter((u) => !u.startsWith('data:'));
  check(
    'HTML asset refs are relative ./assets/... (no absolute /assets)',
    assetRefs.length >= 2 && assetRefs.every((u) => u.startsWith('./assets/')),
    assetRefs,
  );
  const assetStatuses = [];
  for (const ref of assetRefs) {
    const u = new URL(ref, prodSub.url).toString();
    const r = await fetch(u);
    assetStatuses.push({ ref, url: u, status: r.status, bytes: (await r.arrayBuffer()).byteLength });
  }
  check(
    'every JS/CSS asset referenced by HTML loads 200 under /zdefence/assets/',
    assetStatuses.length >= 2 && assetStatuses.every((a) => a.status === 200 && a.bytes > 500 && a.url.includes('/zdefence/assets/')),
    assetStatuses,
  );
  const nojekyll = await fetch(new URL('.nojekyll', prodSub.url));
  check('GET /zdefence/.nojekyll -> 200', nojekyll.status === 200, nojekyll.status);
  check('Node fetch saw no 4xx/5xx requests', prodSub.requests.every((r) => r.status === 200), prodSub.requests);
  check('production JS bundle contains no __afterheatApp / __afterheatDebug (DCE)', !prodBundle.hasApp && !prodBundle.hasDebug, prodBundle);
  check('E2E-mode JS bundle contains __afterheatDebug but no __afterheatApp', e2eBundle.hasDebug && !e2eBundle.hasApp, { files: e2eBundle.files, hasDebug: e2eBundle.hasDebug, hasApp: e2eBundle.hasApp });
  check('E2E-mode build into temp dir did not modify production dist/ files', env.distUnchanged === true, { distUnchanged: env.distUnchanged });

  const prodVariants = [
    ['plain URL', ''],
    ['?e2e=0', '?e2e=0'],
    ['?e2e (no value)', '?e2e'],
    ['?e2e=true', '?e2e=true'],
    ['?e2e=1', '?e2e=1'],
  ];
  let prodPlainScript = null;
  for (const [label, search] of prodVariants) {
    await page.navigate(`${prodSub.url}${search}`);
    await page.waitVisible('#title-screen', 9000);
    await page.nextFrames(2);
    const g = await page.evaluate(`({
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
      `${label}: production has neither __afterheatApp nor __afterheatDebug`,
      g.debugType === 'undefined' && g.appType === 'undefined' && !g.debugOwn && !g.appOwn,
      g,
    );
    check(`${label}: production app still boots (title/new/canvas)`, g.titleVisible && g.newVisible && g.canvasOk, g);
    if (search === '') {
      prodPlainScript = g.scriptSrc;
      await page.screenshot('r4-00-prod-title-1280x720', 1280, 720);
    }
  }
  check('production script asset uses relative ./assets/ path', typeof prodPlainScript === 'string' && prodPlainScript.startsWith('./assets/'), prodPlainScript);

  /* 0b. E2E-mode bundle gate */
  section('0b. E2E-mode bundle: exact ?e2e=1 only + detached debug snapshots (FB-06)');
  for (const [label, search] of [
    ['plain URL', ''],
    ['?e2e=0', '?e2e=0'],
    ['?e2e (no value)', '?e2e'],
    ['?e2e=true', '?e2e=true'],
  ]) {
    await page.navigate(`${e2eSub.url}${search}`);
    await page.waitVisible('#title-screen', 9000);
    await page.nextFrames(2);
    const g = await page.evaluate(`({
      debugType: typeof window.__afterheatDebug,
      appType: typeof window.__afterheatApp,
      debugOwn: Object.prototype.hasOwnProperty.call(window, '__afterheatDebug'),
      appOwn: Object.prototype.hasOwnProperty.call(window, '__afterheatApp'),
      titleVisible: !!document.querySelector('#title-screen') && !document.querySelector('#title-screen').hidden,
    })`);
    check(
      `E2E build ${label}: no __afterheatDebug / __afterheatApp`,
      g.debugType === 'undefined' && g.appType === 'undefined' && !g.debugOwn && !g.appOwn && g.titleVisible,
      g,
    );
  }
  await page.navigate(`${e2eSub.url}?e2e=1`);
  await waitForBoot(page);
  const exact = await page.evaluate(`({
    debugType: typeof window.__afterheatDebug,
    appType: typeof window.__afterheatApp,
    appOwn: Object.prototype.hasOwnProperty.call(window, '__afterheatApp'),
  })`);
  check(
    'E2E build exact ?e2e=1: __afterheatDebug present, __afterheatApp absent',
    exact.debugType === 'object' && exact.appType === 'undefined' && !exact.appOwn,
    exact,
  );
  const snapIsoTitle = await page.evaluate(`(() => {
    const d = window.__afterheatDebug;
    const a = d.getState(); const b = d.getState(); const sameStateRef = a === b;
    a.scrap = 999999; a.wave = 999; a.base.hp = -5; a.barricades.length = 0; a.towers.length = 0;
    const ua = d.getUi(); const ub = d.getUi(); const sameUiRef = ua === ub;
    ua.screen = 'hacked'; ua.settings.volume = 0.01; ua.meta.clears = 999; ua.hasSave = true;
    const s2 = d.getState(); const u2 = d.getUi();
    return {
      sameStateRef, sameUiRef,
      scrap: s2.scrap, wave: s2.wave, baseHp: s2.base.hp, barricades: s2.barricades.length, towers: s2.towers.length,
      screen: u2.screen, volume: u2.settings.volume, clears: u2.meta.clears, hasSave: u2.hasSave,
    };
  })()`);
  check(
    'debug getState/getUi return detached snapshots (mutating copies never touches live state)',
    !snapIsoTitle.sameStateRef && !snapIsoTitle.sameUiRef &&
      snapIsoTitle.scrap === 220 && snapIsoTitle.wave === 1 && snapIsoTitle.baseHp === 100 &&
      snapIsoTitle.barricades === 0 && snapIsoTitle.towers === 0 &&
      snapIsoTitle.screen === 'title' && Math.abs(snapIsoTitle.volume - 0.7) < 1e-6 &&
      snapIsoTitle.clears === 0 && snapIsoTitle.hasSave === false,
    snapIsoTitle,
  );

  /* 0c. DEV server gate */
  section('0c. DEV server gate: exact ?e2e=1 only, no __afterheatApp (FB-06)');
  for (const [label, search] of [['plain URL', ''], ['?e2e=0', '?e2e=0']]) {
    await page.navigate(`${dev.url}${search}`);
    await page.waitVisible('#title-screen', 15000);
    await page.nextFrames(2);
    const g = await page.evaluate(`({
      debugType: typeof window.__afterheatDebug,
      appType: typeof window.__afterheatApp,
      titleVisible: !!document.querySelector('#title-screen') && !document.querySelector('#title-screen').hidden,
    })`);
    check(`DEV ${label}: no __afterheatDebug / __afterheatApp`, g.debugType === 'undefined' && g.appType === 'undefined' && g.titleVisible, g);
  }
  await page.navigate(`${dev.url}?e2e=1`);
  await waitForBoot(page);
  const devExact = await page.evaluate(`(() => {
    const d = window.__afterheatDebug;
    const g = { debugType: typeof d, appType: typeof window.__afterheatApp, appOwn: Object.prototype.hasOwnProperty.call(window, '__afterheatApp') };
    if (d) {
      const a = d.getState(); a.scrap = 123456;
      const b = d.getState();
      g.liveScrapAfterCopyMutation = b.scrap;
    }
    return g;
  })()`);
  check(
    'DEV exact ?e2e=1: __afterheatDebug present, __afterheatApp absent, snapshots detached',
    devExact.debugType === 'object' && devExact.appType === 'undefined' && !devExact.appOwn && devExact.liveScrapAfterCopyMutation === 220,
    devExact,
  );

  /* 1. Fresh title on E2E-mode bundle for the main journey */
  section('1. Fresh title (E2E-mode bundle ?e2e=1) + 1280x720');
  await page.navigate(`${e2eSub.url}?e2e=1`);
  await waitForBoot(page);
  let s = await snap(page);
  const titleDom = await page.dom('#title-screen');
  const contDom = await page.dom('#btn-title-continue');
  const newDom = await page.dom('#btn-title-new');
  check('fresh profile: title visible, continue hidden, new visible', s.screen === 'title' && titleDom.visible && !contDom.visible && contDom.hidden && newDom.visible, { screen: s.screen, cont: contDom.visible, new: newDom.visible });
  check('fresh profile: no save, default meta/settings', s.save === null && s.rawSave === null && s.ui.hasSave === false && s.ui.meta.bestWave === 0 && s.ui.meta.clears === 0 && s.ui.meta.totalKills === 0 && s.ui.meta.tutorialSeen === false && sameSettings(s.ui.settings, { volume: 0.7, muted: false, grain: true, shake: true, reducedMotion: false }), { meta: s.ui.meta, settings: s.ui.settings });
  const cs1 = await canvasStats(page);
  const expW1 = Math.round(cs1.cssWidth * Math.min(cs1.dpr, 2));
  const expH1 = Math.round(cs1.cssHeight * Math.min(cs1.dpr, 2));
  check('1280x720 canvas backing store + non-blank title battlefield', cs1.cssWidth === 1280 && cs1.cssHeight === 720 && cs1.width === expW1 && cs1.height === expH1 && cs1.alphaRatio > 0.98 && cs1.variance > 25 && cs1.distinct > 20, cs1);
  check('no page overflow at 1280x720 title', (await overflow(page)).ok, await overflow(page));
  await page.screenshot('r4-01-title-1280x720', 1280, 720);

  /* 2. New game, tutorial, prep builds, HUD/canvas interactions */
  section('2. New game, tutorial, canvas build/select/upgrade, HUD panel');
  await page.clickSelector('#btn-title-new');
  await page.waitFor("(() => { const d = window.__afterheatDebug; return d.getScreen() === 'playing' && d.getState().phase === 'prep' && d.getState().wave === 1; })()", 5000, 'new game enters prep wave 1');
  await page.waitFor('window.__afterheatDebug.getUi().tutorialVisible === true', 2500, 'tutorial visible');
  await page.waitVisible('#tutorial-panel');
  await page.nextFrames(2);
  s = await snap(page);
  check('new game: prep wave 1, scrap 220, tutorial visible, autosave wave 1 created', s.state.phase === 'prep' && s.state.wave === 1 && s.state.scrap === 220 && s.ui.tutorialVisible === true && !!s.lsSave && s.lsSave.wave === 1 && s.lsSave.scrap === 220, { wave: s.state.wave, scrap: s.state.scrap, save: s.lsSave && { wave: s.lsSave.wave, scrap: s.lsSave.scrap } });
  await page.clickSelector('#tutorial-panel [data-action="dismiss-tutorial"]');
  await page.waitFor('window.__afterheatDebug.getUi().tutorialVisible === false', 2500, 'tutorial dismissed');
  await page.nextFrames(2);
  s = await snap(page);
  check('dismissing tutorial sets meta.tutorialSeen (ui + localStorage), panel hidden', s.ui.meta.tutorialSeen === true && s.lsMeta?.tutorialSeen === true && !(await page.dom('#tutorial-panel')).visible, { meta: s.ui.meta });

  // Barricade: real click on tool button + canvas cell.
  const barCells = await page.evaluate("window.__afterheatDebug.getValidCells('barricade')");
  const bCell = barCells[0];
  await page.clickSelector('[data-tool="barricade"]');
  await page.waitFor("window.__afterheatDebug.getUi().activeTool === 'barricade'", 2000, 'barricade tool selected');
  const bPt = await clickCell(page, bCell);
  check('barricade cell hit target is canvas', bPt.hit === 'game-canvas', bPt);
  await page.waitFor('window.__afterheatDebug.getState().barricades.length === 1', 3000, 'barricade placed');
  await page.nextFrames(2);
  s = await snap(page);
  check('barricade placed: scrap 220->200, autosave updated', s.state.scrap === 200 && s.lsSave?.scrap === 200 && s.lsSave?.barricades.length === 1 && s.state.barricades[0].cell.x === bCell.x && s.state.barricades[0].cell.y === bCell.y, { scrap: s.state.scrap, save: s.lsSave && { scrap: s.lsSave.scrap, b: s.lsSave.barricades.length } });

  // Right click cancels active tool.
  await page.clickPoint(bPt.x, bPt.y, 'right');
  await page.waitFor("window.__afterheatDebug.getUi().activeTool === null", 2000, 'right click cancels tool');
  check('right click cancels active tool', (await page.evaluate('window.__afterheatDebug.getUi().activeTool')) === null);

  // Two pistol towers via key '2' + canvas clicks.
  const pads = await page.evaluate("window.__afterheatDebug.getValidCells('pistol')");
  check('getValidCells("pistol") returns pads', Array.isArray(pads) && pads.length >= 2, pads);
  const pCell1 = pads[0];
  const pCell2 = pads[1];
  await page.pressKey('2', 'Digit2', 50);
  await page.waitFor("window.__afterheatDebug.getUi().activeTool === 'pistol'", 2000, 'pistol tool via key 2');
  await clickCell(page, pCell1);
  await page.waitFor('window.__afterheatDebug.getState().towers.length === 1', 3000, 'first pistol built');
  await clickCell(page, pCell2);
  await page.waitFor('window.__afterheatDebug.getState().towers.length === 2', 3000, 'second pistol built');
  await page.nextFrames(2);
  s = await snap(page);
  check('two pistol towers built: scrap 200->80, both Lv1 on chosen pads, autosaved', s.state.towers.length === 2 && s.state.towers.every((t) => t.type === 'pistol' && t.level === 1) && s.state.scrap === 80 && s.lsSave?.scrap === 80 && s.lsSave?.towers.length === 2, { scrap: s.state.scrap, towers: s.state.towers.map((t) => ({ type: t.type, level: t.level, cell: t.cell })) });
  await page.pressKey('Escape', 'Escape', 27);
  await page.waitFor("window.__afterheatDebug.getUi().activeTool === null", 2000, 'Escape cancels tool');
  check('Escape cancels active tool', (await page.evaluate('window.__afterheatDebug.getUi().activeTool')) === null);

  // Canvas click on tower selects it, management card appears; upgrade via card.
  await clickCell(page, pCell1);
  await page.waitFor("window.__afterheatDebug.getUi().selected && window.__afterheatDebug.getUi().selected.kind === 'tower'", 2000, 'tower selected via canvas click');
  await page.waitVisible('#selection-card');
  const selCard = await page.dom('#selection-card');
  check('selection card visible with tower name', selCard.visible && /권총감시탑/.test(selCard.text), { text: selCard.text.slice(0, 80) });
  await page.clickSelector('#btn-sel-upgrade');
  await page.waitFor('window.__afterheatDebug.getState().towers[0].level === 2', 3000, 'tower upgraded to Lv2 via selection card');
  await page.nextFrames(2);
  s = await snap(page);
  check('tower upgrade: scrap 80->30, Lv2, autosave updated', s.state.towers[0].level === 2 && s.state.scrap === 30 && s.lsSave?.scrap === 30 && s.lsSave?.towers[0].level === 2, { scrap: s.state.scrap, lvl: s.state.towers[0].level, saveScrap: s.lsSave?.scrap });

  // Canvas click barricade -> selection kind barricade, right click deselects.
  await clickCell(page, bCell);
  await page.waitFor("window.__afterheatDebug.getUi().selected && window.__afterheatDebug.getUi().selected.kind === 'barricade'", 2000, 'barricade selected');
  await page.clickPoint(bPt.x, bPt.y, 'right');
  await page.waitFor('window.__afterheatDebug.getUi().selected === null', 2000, 'right click deselects');
  check('canvas selection/deselection works', !(await page.dom('#selection-card')).visible);

  // Base panel via key 5.
  await page.pressKey('5', 'Digit5', 53);
  await page.waitFor('window.__afterheatDebug.getUi().basePanelOpen === true', 2000, 'key 5 opens base panel');
  await page.waitVisible('#base-panel');
  const baseTracks = await page.evaluate("document.querySelectorAll('#base-panel .track-card').length");
  check('base panel visible with 3 upgrade tracks + repair button', baseTracks === 3 && (await page.dom('#btn-repair-all')).visible, { baseTracks });
  await page.pressKey('Escape', 'Escape', 27);
  await page.waitFor('window.__afterheatDebug.getUi().basePanelOpen === false', 2000, 'Escape closes base panel');
  check('Escape closes base panel', !(await page.dom('#base-panel')).visible);

  /* 2b. FB-07: Space pause freezes keyboard, HUD and canvas input in prep */
  section('2b. FB-07 Space pause input freeze (prep): keys/HUD/canvas ignored, Space resumes');
  await page.pressKey(' ', 'Space', 32);
  await page.waitFor('window.__afterheatDebug.getUi().paused === true', 2000, 'Space pauses prep');
  await page.nextFrames(2);
  const prepPauseBase = await stableState(page);
  const prepPauseTime = await page.evaluate('window.__afterheatDebug.getState().totalTime');
  const extraBarCell = barCells.find((c) => !(c.x === bCell.x && c.y === bCell.y)) ?? barCells[barCells.length - 1];
  await page.pressKey('1', 'Digit1', 49);
  await page.pressKey('2', 'Digit2', 50);
  await page.pressKey('3', 'Digit3', 51);
  await page.pressKey('4', 'Digit4', 52);
  await page.pressKey('5', 'Digit5', 53);
  await page.pressKey('Enter', 'Enter', 13);
  await page.pressKey('Escape', 'Escape', 27);
  await page.clickSelector('[data-tool="barricade"]');
  await page.clickSelector('.tool-card--base');
  await page.clickSelector('#btn-start-wave');
  const extraPt = await cellPoint(page, extraBarCell);
  if (extraPt && extraPt.hit === 'game-canvas') await page.clickPoint(extraPt.x, extraPt.y);
  const towerPt = await cellPoint(page, pCell1);
  if (towerPt) await page.clickPoint(towerPt.x, towerPt.y);
  let basePt = null;
  for (const bc of [{ x: 12, y: 8 }, { x: 13, y: 8 }, { x: 12, y: 9 }, { x: 13, y: 9 }]) {
    const pt = await cellPoint(page, bc);
    if (pt && pt.hit === 'game-canvas') { basePt = pt; break; }
  }
  if (basePt) await page.clickPoint(basePt.x, basePt.y);
  await page.nextFrames(2);
  const prepPauseAfter = await stableState(page);
  const prepPauseTimeAfter = await page.evaluate('window.__afterheatDebug.getState().totalTime');
  check(
    'prep Space pause: E/Q/F/1-5/Enter/Esc + tool/base/wave buttons + build/select/base canvas clicks leave state unchanged',
    prepPauseAfter === prepPauseBase && prepPauseTimeAfter === prepPauseTime && (await page.evaluate('window.__afterheatDebug.getUi().paused')) === true,
    { base: JSON.parse(prepPauseBase).paused, changed: prepPauseAfter !== prepPauseBase, dt: prepPauseTimeAfter - prepPauseTime },
  );
  await page.pressKey(' ', 'Space', 32);
  await page.waitFor('window.__afterheatDebug.getUi().paused === false', 2000, 'Space resumes prep');
  await page.nextFrames(2);
  const prepAfterResume = JSON.parse(await stableState(page));
  check('after Space resume in prep: gameplay state unchanged, paused false', prepAfterResume.paused === false && prepAfterResume.phase === 'prep' && prepAfterResume.wave === 1 && prepAfterResume.barricades.length === 1 && prepAfterResume.towers.length === 2 && prepAfterResume.scrap === 30 && prepAfterResume.activeTool === null && prepAfterResume.basePanelOpen === false && prepAfterResume.selected === null, prepAfterResume);
  await page.pressKey('1', 'Digit1', 49);
  await page.waitFor("window.__afterheatDebug.getUi().activeTool === 'barricade'", 2000, 'after resume: key 1 selects tool');
  await page.pressKey('Escape', 'Escape', 27);
  await page.waitFor('window.__afterheatDebug.getUi().activeTool === null', 2000, 'after resume: Esc cancels tool');
  await page.pressKey('5', 'Digit5', 53);
  await page.waitFor('window.__afterheatDebug.getUi().basePanelOpen === true', 2000, 'after resume: key 5 opens base panel');
  await page.pressKey('Escape', 'Escape', 27);
  await page.waitFor('window.__afterheatDebug.getUi().basePanelOpen === false', 2000, 'after resume: Esc closes base panel');
  check('normal keyboard input restored after prep Space resume', true);

  /* 3. Natural wave 1 combat without skip */
  section('3. Natural wave 1 (no skip): combat -> kills -> reward -> prep wave 2 -> autosave');
  const prepSaveRaw = await page.evaluate("localStorage.getItem('zdefence.save.v1')");
  const prepSnap = (await snap(page)).lsSave;
  await page.pressKey('Enter', 'Enter', 13);
  await page.waitFor("(() => { const st = window.__afterheatDebug.getState(); return st.phase === 'combat' && st.wave === 1 && !!st.waveRuntime; })()", 3000, 'Enter starts wave 1 combat');
  await page.nextFrames(2);
  await page.pressKey('f', 'KeyF', 70);
  await page.waitFor("window.__afterheatDebug.getUi().speed === 2 && document.querySelector('#speed-label').textContent.trim() === '2x'", 2000, 'F sets 2x speed');
  check('wave 1 combat started at 2x via real keys', true);
  await page.waitFor('(() => { const st = window.__afterheatDebug.getState(); return st.stats.kills > 0 || st.stats.enemiesBreached > 0; })()', 30000, 'first real casualty in wave 1');
  await delay(300);
  const midSaveRaw = await page.evaluate("localStorage.getItem('zdefence.save.v1')");
  check('no run-save writes during combat (localStorage save unchanged)', midSaveRaw === prepSaveRaw, { same: midSaveRaw === prepSaveRaw });
  const midCombat = await page.evaluateFn(() => {
    const st = window.__afterheatDebug.getState();
    return { phase: st.phase, wave: st.wave, kills: st.stats.kills, breached: st.stats.enemiesBreached, enemies: st.enemies.length, elapsed: +(st.waveRuntime?.elapsed ?? 0).toFixed(2) };
  });
  check('mid-combat state is genuinely combat with sim progress', midCombat.phase === 'combat' && midCombat.wave === 1 && (midCombat.kills > 0 || midCombat.breached > 0), midCombat);

  const t0 = Date.now();
  await page.waitFor("(() => { const d = window.__afterheatDebug; const st = d.getState(); return d.getScreen() === 'playing' && st.phase === 'prep' && st.wave === 2; })()", 120000, 'natural wave 1 clear -> prep wave 2');
  const clearWallMs = Date.now() - t0;
  await page.waitFor("(() => { const sv = window.__afterheatDebug.getSave(); return !!sv && sv.wave === 2; })()", 4000, 'wave 2 autosave');
  await page.nextFrames(3);
  s = await snap(page);
  check('natural wave 1 cleared without skip (speed 2)', s.state.phase === 'prep' && s.state.wave === 2 && s.state.enemies.length === 0 && s.state.stats.kills > 0, { clearWallMs, kills: s.state.stats.kills, breaches: s.state.stats.enemiesBreached, baseHp: s.state.base.hp });
  check('wave clear reward added (+50 minimum; kill rewards also counted)', s.state.scrap >= 30 + 50 && s.lsSave?.scrap === s.state.scrap, { scrap: s.state.scrap, saveScrap: s.lsSave?.scrap });
  check('autosave wave 2 matches live scrap and retained defenses (1 barricade, 2 towers, Lv2)', s.lsSave?.wave === 2 && s.lsSave?.scrap === s.state.scrap && s.lsSave?.barricades.length === 1 && s.lsSave?.towers.length === 2 && s.lsSave?.towers[0].level === 2, { save: s.lsSave && { wave: s.lsSave.wave, scrap: s.lsSave.scrap, b: s.lsSave.barricades.length, t: s.lsSave.towers.length, lvl: s.lsSave.towers[0].level } });
  check('meta after wave clear: bestWave >= 1 and totalKills equals run kills', s.ui.meta.bestWave >= 1 && s.ui.meta.totalKills === s.state.stats.kills && s.lsMeta?.bestWave >= 1 && s.lsMeta?.totalKills === s.state.stats.kills, { meta: s.ui.meta, kills: s.state.stats.kills });
  check('wave clear cleared interaction state and shows prep dock', s.ui.activeTool === null && s.ui.activeAbility === null && s.ui.selected === null && s.ui.basePanelOpen === false && (await page.dom('#prep-dock')).visible, { ui: { tool: s.ui.activeTool, ab: s.ui.activeAbility, sel: s.ui.selected, base: s.ui.basePanelOpen } });
  check('HUD shows wave 02 / phase prep after clear', (await page.dom('#hud-wave')).text === '02' && (await page.dom('#hud-phase')).text === '정비', { wave: (await page.dom('#hud-wave')).text, phase: (await page.dom('#hud-phase')).text });
  await page.screenshot('r4-02-prep-wave2-1280x720', 1280, 720);
  const wave2PrepRaw = await page.evaluate("localStorage.getItem('zdefence.save.v1')");
  const wave2PrepSave = s.lsSave;

  /* 4. Reload during combat -> rollback to last prep save */
  section('4. Mid-combat reload rollback to last prep save');
  await page.pressKey('Enter', 'Enter', 13);
  await page.waitFor("(() => { const st = window.__afterheatDebug.getState(); return st.phase === 'combat' && st.wave === 2; })()", 3000, 'wave 2 combat started');
  await page.waitFor('window.__afterheatDebug.getState().enemies.length > 0', 10000, 'wave 2 enemies spawned');
  await delay(600);
  const wave2CombatRaw = await page.evaluate("localStorage.getItem('zdefence.save.v1')");
  check('wave 2 combat does not overwrite save', wave2CombatRaw === wave2PrepRaw);
  await page.reload();
  await waitForBoot(page);
  await page.nextFrames(2);
  s = await snap(page);
  const cont4 = await page.dom('#btn-title-continue');
  check('after mid-combat reload: title, continue visible, save still prep wave 2', s.screen === 'title' && cont4.visible && sameSave(s.lsSave, wave2PrepSave), { save: s.lsSave && { wave: s.lsSave.wave, scrap: s.lsSave.scrap } });
  await page.clickSelector('#btn-title-continue');
  await page.waitFor("(() => { const d = window.__afterheatDebug; const st = d.getState(); return d.getScreen() === 'playing' && st.phase === 'prep' && st.wave === 2; })()", 5000, 'continue restores prep wave 2');
  await page.nextFrames(2);
  s = await snap(page);
  check('continue after combat reload restores exact prep snapshot (scrap, defenses, base)', s.state.phase === 'prep' && s.state.wave === 2 && s.state.scrap === wave2PrepSave.scrap && s.state.barricades.length === 1 && s.state.towers.length === 2 && s.state.towers[0].level === 2 && s.state.base.hp === wave2PrepSave.base.hp, { scrap: s.state.scrap, b: s.state.barricades.length, t: s.state.towers.length, lvl: s.state.towers[0].level, baseHp: s.state.base.hp });

  /* 5. Title return keeps save; new game confirm/cancel/confirm */
  section('5. Pause -> title keeps save; new game confirm / cancel / confirm');
  const beforeQuitRaw = await page.evaluate("localStorage.getItem('zdefence.save.v1')");
  await page.clickSelector('#btn-pause');
  await page.waitFor("(() => { const ui = window.__afterheatDebug.getUi(); return ui.modal === 'pause' && ui.paused === true; })()", 3000, 'pause modal');
  await page.waitVisible('#modal-pause');
  await page.nextFrames(2);
  const prepModalBase = await stableState(page);
  for (const [k, code, vk] of [['e', 'KeyE', 69], ['q', 'KeyQ', 81], ['f', 'KeyF', 70], ['1', 'Digit1', 49], ['5', 'Digit5', 53], ['Enter', 'Enter', 13], [' ', 'Space', 32]]) {
    await page.pressKey(k, code, vk);
  }
  await page.evaluate(`(() => {
    for (const sel of ['[data-tool="barricade"]', '.tool-card--base', '#btn-start-wave', '#btn-speed', '[data-ability="overdrive"]']) {
      const el = document.querySelector(sel);
      if (el) el.click();
    }
    const c = document.querySelector('#game-canvas');
    const r = c.getBoundingClientRect();
    c.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0, pointerType: 'mouse' }));
    return true;
  })()`);
  await page.nextFrames(2);
  const prepModalAfter = await stableState(page);
  check(
    'prep pause modal open: E/Q/F/1/5/Enter + tool/base/wave/speed/ability DOM actions + canvas pointerdown ignored',
    prepModalAfter === prepModalBase && (await page.evaluate('window.__afterheatDebug.getUi().modal')) === 'pause',
    { changed: prepModalAfter !== prepModalBase, before: JSON.parse(prepModalBase).modal, after: JSON.parse(prepModalAfter).modal },
  );
  await page.clickSelector('#modal-pause [data-action="open-confirm-new"]');
  await page.waitFor("window.__afterheatDebug.getUi().modal === 'confirmNew'", 2000, 'pause -> new game opens confirmNew');
  await page.clickSelector('#modal-confirm-new [data-action="close-modal"]');
  await page.waitFor("(() => { const ui = window.__afterheatDebug.getUi(); return ui.modal === 'pause' && ui.paused === true; })()", 2000, 'cancel confirmNew from pause returns to pause');
  await page.waitVisible('#modal-pause');
  await page.nextFrames(2);
  check('pause -> new game -> cancel returns to pause modal, save untouched', !!(await page.dom('#modal-pause')).visible && !(await page.dom('#modal-confirm-new')).visible && (await page.evaluate("localStorage.getItem('zdefence.save.v1')")) === beforeQuitRaw);
  await page.clickSelector('#modal-pause [data-action="open-confirm-quit"]');
  await page.waitFor("window.__afterheatDebug.getUi().modal === 'confirmQuit'", 2000, 'confirm quit modal');
  await page.clickSelector('#modal-confirm-quit [data-action="close-modal"]');
  await page.waitFor("(() => { const ui = window.__afterheatDebug.getUi(); return ui.modal === 'pause' && ui.paused === true; })()", 2000, 'cancel confirm quit returns to pause');
  check('cancelling confirmQuit returns to pause modal (still paused)', true);
  await page.clickSelector('#modal-pause [data-action="open-confirm-quit"]');
  await page.waitFor("window.__afterheatDebug.getUi().modal === 'confirmQuit'", 2000, 'confirm quit modal again');
  await page.clickSelector('#modal-confirm-quit [data-action="to-title"]');
  await page.waitFor("window.__afterheatDebug.getScreen() === 'title'", 4000, 'returns to title');
  await page.waitVisible('#title-screen');
  await page.nextFrames(2);
  s = await snap(page);
  check('title return: save retained unchanged, continue visible, modal/HUD hidden', s.screen === 'title' && (await page.evaluate("localStorage.getItem('zdefence.save.v1')")) === beforeQuitRaw && s.ui.hasSave === true && (await page.dom('#btn-title-continue')).visible && (await page.dom('#hud-layer')).hidden === true && s.ui.modal === null, { hasSave: s.ui.hasSave, wave: s.lsSave?.wave });
  const saveBeforeNew = await page.evaluate("localStorage.getItem('zdefence.save.v1')");
  await page.clickSelector('#btn-title-new');
  await page.waitFor("window.__afterheatDebug.getUi().modal === 'confirmNew'", 2500, 'new game with save asks confirmNew');
  await page.waitVisible('#modal-confirm-new');
  check('new game with existing save opens confirm modal (no silent overwrite)', (await snap(page)).screen === 'title' && (await page.evaluate("localStorage.getItem('zdefence.save.v1')")) === saveBeforeNew);
  await page.clickSelector('#modal-confirm-new [data-action="close-modal"]');
  await page.waitFor('window.__afterheatDebug.getUi().modal === null', 2000, 'cancel confirmNew');
  s = await snap(page);
  check('cancelling confirmNew stays on title and keeps save', s.screen === 'title' && (await page.evaluate("localStorage.getItem('zdefence.save.v1')")) === saveBeforeNew, { screen: s.screen });
  const metaBeforeFresh = s.ui.meta;
  await page.clickSelector('#btn-title-new');
  await page.waitFor("window.__afterheatDebug.getUi().modal === 'confirmNew'", 2500, 'confirmNew reopened');
  await page.clickSelector('#modal-confirm-new [data-action="confirm-new-game"]');
  await page.waitFor("(() => { const d = window.__afterheatDebug; const st = d.getState(); return d.getScreen() === 'playing' && st.phase === 'prep' && st.wave === 1; })()", 5000, 'confirmNewGame starts fresh prep wave 1');
  await page.waitFor("(() => { const sv = window.__afterheatDebug.getSave(); return !!sv && sv.wave === 1 && sv.scrap === 220; })()", 3000, 'fresh run autosave wave 1');
  await page.nextFrames(2);
  s = await snap(page);
  check('confirm new game: fresh prep wave 1 (220 scrap, 0 defenses), save overwritten, overlay/tutorial hidden', s.state.phase === 'prep' && s.state.wave === 1 && s.state.scrap === 220 && s.state.barricades.length === 0 && s.state.towers.length === 0 && s.lsSave?.wave === 1 && s.lsSave?.scrap === 220 && s.ui.tutorialVisible === false && !(await page.dom('#end-overlay')).visible, { scrap: s.state.scrap, save: s.lsSave && { wave: s.lsSave.wave, scrap: s.lsSave.scrap } });
  check('confirm new game preserves meta (bestWave/totalKills/tutorialSeen) and clears=', s.ui.meta.bestWave === metaBeforeFresh.bestWave && s.ui.meta.totalKills === metaBeforeFresh.totalKills && s.ui.meta.tutorialSeen === true && s.ui.meta.clears === 0, { before: metaBeforeFresh, after: s.ui.meta });

  /* 6. Pause semantics probes, settings, title return in combat, settings reload */
  section('6. Pause, settings persistence, title return from combat');
  const barCells2 = await page.evaluate("window.__afterheatDebug.getValidCells('barricade')");
  const bCell2 = barCells2[0];
  await page.clickSelector('[data-tool="barricade"]');
  await page.waitFor("window.__afterheatDebug.getUi().activeTool === 'barricade'", 2000, 'barricade tool');
  await clickCell(page, bCell2);
  await page.waitFor('window.__afterheatDebug.getState().barricades.length === 1', 3000, 'barricade placed for fresh run');
  await page.pressKey('Escape', 'Escape', 27);
  await page.waitFor("window.__afterheatDebug.getUi().activeTool === null", 2000, 'tool cleared');
  await page.waitFor("(() => { const sv = window.__afterheatDebug.getSave(); return !!sv && sv.wave === 1 && sv.scrap === 200 && sv.barricades.length === 1; })()", 3000, 'prep autosave after barricade');
  const prepRunRaw = await page.evaluate("localStorage.getItem('zdefence.save.v1')");
  await page.pressKey('Enter', 'Enter', 13);
  await page.waitFor("(() => { const st = window.__afterheatDebug.getState(); return st.phase === 'combat' && st.wave === 1; })()", 3000, 'wave 1 combat for pause test');
  await page.waitFor('window.__afterheatDebug.getState().enemies.length > 0', 10000, 'enemies present');
  // Arm flare (normal control), then Space-pause: every gameplay input must be frozen.
  await page.pressKey('q', 'KeyQ', 81);
  await page.waitFor("window.__afterheatDebug.getUi().activeAbility === 'flare'", 2000, 'Q arms flare before pause');
  await page.pressKey(' ', 'Space', 32);
  await page.waitFor('window.__afterheatDebug.getUi().paused === true', 2000, 'Space pauses');
  const pausedDom = await page.dom('#hud-paused');
  check('Space pause: ui.paused true and #hud-paused visible', pausedDom.visible, { visible: pausedDom.visible });
  const tPause0 = await page.evaluate('window.__afterheatDebug.getState().totalTime');
  await delay(350);
  const tPause1 = await page.evaluate('window.__afterheatDebug.getState().totalTime');
  check('paused simulation frozen (totalTime unchanged)', tPause1 === tPause0, { t0: tPause0, t1: tPause1 });
  const combatPauseBase = await stableState(page);
  for (const [k, code, vk] of [
    ['e', 'KeyE', 69], ['q', 'KeyQ', 81], ['f', 'KeyF', 70], ['1', 'Digit1', 49], ['2', 'Digit2', 50],
    ['3', 'Digit3', 51], ['4', 'Digit4', 52], ['5', 'Digit5', 53], ['Enter', 'Enter', 13], ['Escape', 'Escape', 27],
  ]) {
    await page.pressKey(k, code, vk);
  }
  await page.clickSelector('[data-ability="overdrive"]');
  await page.clickSelector('[data-ability="flare"]');
  await page.clickSelector('#btn-speed');
  const cPt = await cellPoint(page, { x: 7, y: 5 });
  if (cPt) {
    await page.clickPoint(cPt.x, cPt.y, 'left');
    await page.clickPoint(cPt.x, cPt.y, 'right');
  }
  await page.nextFrames(2);
  const combatPauseAfter = await stableState(page);
  const combatPauseAfterObj = JSON.parse(combatPauseAfter);
  check(
    'combat Space pause: E/Q/F/1-5/Enter/Esc + ability/speed buttons + canvas left/right clicks ignored',
    combatPauseAfter === combatPauseBase && combatPauseAfterObj.paused === true && combatPauseAfterObj.activeAbility === 'flare',
    { changed: combatPauseAfter !== combatPauseBase, paused: combatPauseAfterObj.paused, activeAbility: combatPauseAfterObj.activeAbility, cooldown: combatPauseAfterObj.abilities.cooldown, timer: combatPauseAfterObj.abilities.overdriveTimer, speed: combatPauseAfterObj.speed },
  );
  await page.pressKey(' ', 'Space', 32);
  await page.waitFor('window.__afterheatDebug.getUi().paused === false', 2000, 'Space resumes');
  await delay(250);
  const tResume = await page.evaluate('window.__afterheatDebug.getState().totalTime');
  check('resume advances totalTime again', tResume > tPause1, { before: tPause1, after: tResume });
  await page.pressKey('Escape', 'Escape', 27);
  await page.waitFor("window.__afterheatDebug.getUi().activeAbility === null", 2000, 'after resume: Esc cancels armed flare');
  await page.pressKey('e', 'KeyE', 69);
  await page.waitFor("(() => { const a = window.__afterheatDebug.getState().abilities; return a.cooldown.overdrive > 0 && a.overdriveTimer > 0; })()", 2000, 'after resume: E activates overdrive');
  await page.pressKey('f', 'KeyF', 70);
  await page.waitFor('window.__afterheatDebug.getUi().speed === 2', 2000, 'after resume: F sets 2x');
  await page.pressKey('f', 'KeyF', 70);
  await page.waitFor('window.__afterheatDebug.getUi().speed === 1', 2000, 'after resume: F back to 1x');
  check('normal combat input restored after Space resume (Esc cancel, E overdrive, F speed toggle)', true);

  // Long main-thread stall (~0.7s busy loop, like a hidden tab / GC pause): dt is clamped per frame.
  const tStall0 = await page.evaluate('window.__afterheatDebug.getState().totalTime');
  const tStall1 = await page.evaluate(`new Promise((resolve) => {
    const t = performance.now();
    while (performance.now() - t < 700) {}
    requestAnimationFrame(() => {
      requestAnimationFrame(() => resolve(window.__afterheatDebug.getState().totalTime));
    });
  })`);
  check('0.7s main-thread stall does not burst simulation time (<= 2 clamped frames, delta <= 0.2s at 1x)', tStall1 - tStall0 > 0 && tStall1 - tStall0 <= 0.2, { before: tStall0, after: tStall1, delta: +(tStall1 - tStall0).toFixed(3) });

  // Pause modal -> input freeze -> settings -> input freeze -> Esc back -> Esc resume.
  await page.clickSelector('#btn-pause');
  await page.waitFor("(() => { const ui = window.__afterheatDebug.getUi(); return ui.modal === 'pause' && ui.paused === true; })()", 3000, 'pause modal open');
  await page.waitVisible('#modal-pause');
  await page.nextFrames(2);
  const combatModalBase = await stableState(page);
  for (const [k, code, vk] of [['e', 'KeyE', 69], ['q', 'KeyQ', 81], ['f', 'KeyF', 70], ['1', 'Digit1', 49], ['5', 'Digit5', 53], ['Enter', 'Enter', 13], [' ', 'Space', 32]]) {
    await page.pressKey(k, code, vk);
  }
  await page.evaluate(`(() => {
    for (const sel of ['[data-ability="overdrive"]', '[data-ability="flare"]', '#btn-speed', '[data-tool="barricade"]', '.tool-card--base', '#btn-start-wave']) {
      const el = document.querySelector(sel);
      if (el) el.click();
    }
    const c = document.querySelector('#game-canvas');
    const r = c.getBoundingClientRect();
    c.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0, pointerType: 'mouse' }));
    return true;
  })()`);
  await page.nextFrames(2);
  const combatModalAfter = await stableState(page);
  check(
    'combat pause modal open: keys + ability/tool/wave/speed DOM actions + canvas pointerdown ignored',
    combatModalAfter === combatModalBase && (await page.evaluate('window.__afterheatDebug.getUi().modal')) === 'pause',
    { changed: combatModalAfter !== combatModalBase },
  );
  await page.clickSelector('#modal-pause [data-action="settings"]');
  await page.waitFor("window.__afterheatDebug.getUi().modal === 'settings'", 3000, 'settings from pause');
  await page.waitVisible('#modal-settings');
  await page.nextFrames(2);
  const settingsModalBase = await stableState(page);
  for (const [k, code, vk] of [['e', 'KeyE', 69], ['1', 'Digit1', 49], ['5', 'Digit5', 53], ['Enter', 'Enter', 13], [' ', 'Space', 32]]) {
    await page.pressKey(k, code, vk);
  }
  await page.evaluate(`(() => {
    for (const sel of ['[data-ability="overdrive"]', '[data-tool="barricade"]', '.tool-card--base', '#btn-start-wave', '#btn-speed']) {
      const el = document.querySelector(sel);
      if (el) el.click();
    }
    const c = document.querySelector('#game-canvas');
    const r = c.getBoundingClientRect();
    c.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0, pointerType: 'mouse' }));
    return true;
  })()`);
  await page.nextFrames(2);
  const settingsModalAfter = await stableState(page);
  check(
    'settings modal open: gameplay keys/buttons/canvas ignored, settings modal stays open',
    settingsModalAfter === settingsModalBase && (await page.evaluate('window.__afterheatDebug.getUi().modal')) === 'settings',
    { changed: settingsModalAfter !== settingsModalBase },
  );
  await setRangeValue(page, '#setting-volume', 35);
  await setCheckbox(page, '#setting-muted', true);
  await setCheckbox(page, '#setting-grain', false);
  await setCheckbox(page, '#setting-shake', false);
  await setCheckbox(page, '#setting-reduced-motion', true);
  const wantedSettings = { volume: 0.35, muted: true, grain: false, shake: false, reducedMotion: true };
  await page.waitFor("Math.abs(window.__afterheatDebug.getUi().settings.volume - 0.35) < 1e-9 && window.__afterheatDebug.getUi().settings.reducedMotion === true", 3000, 'ui settings updated');
  await page.nextFrames(2);
  s = await snap(page);
  check('settings updates persist immediately to localStorage zdefence.settings.v1', sameSettings(s.ui.settings, wantedSettings) && sameSettings(s.lsSettings, wantedSettings), { ui: s.ui.settings, ls: s.lsSettings });
  const volText = await page.evaluate("document.querySelector('#setting-volume-value').textContent.trim()");
  check('volume output text shows 35', volText === '35', volText);
  await page.pressKey('Escape', 'Escape', 27);
  await page.waitFor("(() => { const ui = window.__afterheatDebug.getUi(); return ui.modal === 'pause' && ui.paused === true; })()", 3000, 'Esc returns settings -> pause');
  check('Esc from settings returns to pause modal, still paused', true);
  await page.pressKey('Escape', 'Escape', 27);
  await page.waitFor("(() => { const ui = window.__afterheatDebug.getUi(); return ui.modal === null && ui.paused === false; })()", 3000, 'Esc closes pause modal and resumes');
  check('Esc closes pause modal and resumes (modal null, paused false)', true);

  // Pause -> confirm quit -> title: save retained (prep state, not combat).
  await page.clickSelector('#btn-pause');
  await page.waitFor("window.__afterheatDebug.getUi().modal === 'pause'", 3000, 'pause modal again');
  await page.clickSelector('#modal-pause [data-action="open-confirm-quit"]');
  await page.waitFor("window.__afterheatDebug.getUi().modal === 'confirmQuit'", 2000, 'confirmQuit');
  await page.clickSelector('#modal-confirm-quit [data-action="to-title"]');
  await page.waitFor("window.__afterheatDebug.getScreen() === 'title'", 4000, 'title after combat quit');
  await page.nextFrames(2);
  s = await snap(page);
  check('quit from combat to title keeps previous prep save unchanged', (await page.evaluate("localStorage.getItem('zdefence.save.v1')")) === prepRunRaw && s.ui.hasSave === true && (await page.dom('#btn-title-continue')).visible, { wave: s.lsSave?.wave, scrap: s.lsSave?.scrap });
  await page.clickSelector('#btn-title-continue');
  await page.waitFor("(() => { const d = window.__afterheatDebug; const st = d.getState(); return d.getScreen() === 'playing' && st.phase === 'prep' && st.wave === 1; })()", 5000, 'continue after combat quit restores prep wave 1');
  await page.nextFrames(2);
  s = await snap(page);
  check('continue restores prep wave 1 (scrap 200, 1 barricade) and settings', s.state.phase === 'prep' && s.state.scrap === 200 && s.state.barricades.length === 1 && sameSettings(s.ui.settings, wantedSettings), { scrap: s.state.scrap, b: s.state.barricades.length, settings: s.ui.settings });

  // Settings survive reload; title settings controls reflect stored values.
  await page.reload();
  await waitForBoot(page);
  await page.nextFrames(2);
  s = await snap(page);
  check('after reload: settings persisted (ui + localStorage) on title', sameSettings(s.ui.settings, wantedSettings) && sameSettings(s.lsSettings, wantedSettings), { ui: s.ui.settings, ls: s.lsSettings });
  await page.clickSelector('#btn-title-settings');
  await page.waitFor("window.__afterheatDebug.getUi().modal === 'settings'", 3000, 'title settings open');
  await page.waitVisible('#modal-settings');
  await page.nextFrames(2);
  const controls = await page.evaluateFn(() => ({
    volume: document.querySelector('#setting-volume')?.value,
    volumeText: document.querySelector('#setting-volume-value')?.textContent.trim(),
    muted: document.querySelector('#setting-muted')?.checked,
    grain: document.querySelector('#setting-grain')?.checked,
    shake: document.querySelector('#setting-shake')?.checked,
    reduced: document.querySelector('#setting-reduced-motion')?.checked,
  }));
  check('reloaded settings modal controls show stored values (35 / muted / no grain / no shake / reduced)', controls.volume === '35' && controls.volumeText === '35' && controls.muted === true && controls.grain === false && controls.shake === false && controls.reduced === true, controls);
  await page.pressKey('Escape', 'Escape', 27);
  await page.waitFor('window.__afterheatDebug.getUi().modal === null', 2000, 'Escape closes title settings');
  check('title settings close keeps title screen and run save', (await snap(page)).screen === 'title' && (await page.dom('#btn-title-continue')).visible);
  await page.clickSelector('#btn-title-continue');
  await page.waitFor("(() => { const d = window.__afterheatDebug; const st = d.getState(); return d.getScreen() === 'playing' && st.phase === 'prep' && st.wave === 1; })()", 5000, 'continue after settings reload');
  await page.nextFrames(2);
  const reducedAttr = await page.evaluate("document.querySelector('.ui-shell')?.dataset.reducedMotion");
  check('reducedMotion setting reaches renderer/UI overlay state (.ui-shell[data-reduced-motion=true])', reducedAttr === 'true', reducedAttr);

  /* 7. Defeat -> restart */
  section('7. Defeat -> restart (meta kept, save cleared/recreated)');
  const metaBeforeDefeat = (await snap(page)).ui.meta;
  await page.pressKey('Enter', 'Enter', 13);
  await page.waitFor("(() => { const st = window.__afterheatDebug.getState(); return st.phase === 'combat' && st.wave === 1; })()", 3000, 'wave 1 combat for defeat');
  await page.waitFor('window.__afterheatDebug.getState().enemies.length > 0', 10000, 'enemies for defeat');
  const hpSet = await page.evaluate('window.__afterheatDebug.setBaseHp(0)');
  check('debug setBaseHp(0) accepted in combat', hpSet === true);
  await page.waitFor("window.__afterheatDebug.getState().phase === 'defeat'", 4000, 'phase defeat');
  await page.waitVisible('#end-overlay');
  await page.nextFrames(3);
  s = await snap(page);
  const endDef = await page.dom('#end-overlay');
  check('defeat overlay: title 방호선 붕괴, wave 1, data-result defeat', endDef.visible && endDef.dataResult === 'defeat' && (await page.dom('#end-title')).text === '방호선 붕괴' && (await page.dom('#end-wave')).text === '1', { result: endDef.dataResult, title: (await page.dom('#end-title')).text });
  check('defeat clears run save and updates meta (bestWave>=1, totalKills non-decreasing)', s.save === null && s.rawSave === null && s.ui.hasSave === false && s.ui.meta.bestWave >= 1 && s.ui.meta.totalKills >= metaBeforeDefeat.totalKills && (await page.dom('#btn-end-restart')).visible, { meta: s.ui.meta, before: metaBeforeDefeat });
  await page.screenshot('r4-03-defeat-1280x720', 1280, 720);
  await page.clickSelector('#btn-end-restart');
  await page.waitFor("(() => { const d = window.__afterheatDebug; const st = d.getState(); return d.getScreen() === 'playing' && st.phase === 'prep' && st.wave === 1; })()", 5000, 'restart to prep wave 1');
  await page.waitFor("(() => { const sv = window.__afterheatDebug.getSave(); return !!sv && sv.wave === 1 && sv.scrap === 220; })()", 3000, 'restart autosave');
  await page.nextFrames(2);
  s = await snap(page);
  check('restart creates fresh run (220 scrap, 0 defenses), autosave, hides overlay/tutorial', s.state.scrap === 220 && s.state.barricades.length === 0 && s.state.towers.length === 0 && s.ui.tutorialVisible === false && !(await page.dom('#end-overlay')).visible && s.lsSave?.scrap === 220, { scrap: s.state.scrap, save: s.lsSave && { wave: s.lsSave.wave, scrap: s.lsSave.scrap } });
  check('restart keeps meta (bestWave, totalKills, tutorialSeen)', s.ui.meta.bestWave >= 1 && s.ui.meta.totalKills >= metaBeforeDefeat.totalKills && s.ui.meta.tutorialSeen === true, s.ui.meta);

  /* 8. Victory -> endless continue -> save -> reload continue -> 1920x1080 */
  section('8. Victory -> endless continue (wave 13) -> save -> reload -> 1920x1080');
  const setW12 = await page.evaluate('window.__afterheatDebug.setPrepWave(12)');
  check('debug setPrepWave(12) accepted in prep', setW12 === true);
  await page.waitFor("window.__afterheatDebug.getState().wave === 12 && window.__afterheatDebug.getState().phase === 'prep'", 2500, 'prep wave 12');
  await page.pressKey('Enter', 'Enter', 13);
  await page.waitFor("(() => { const st = window.__afterheatDebug.getState(); return st.phase === 'combat' && st.wave === 12 && !!st.waveRuntime && st.waveRuntime.isBoss === true; })()", 3000, 'wave 12 boss combat');
  await page.waitFor('window.__afterheatDebug.getState().enemies.length > 0', 8000, 'wave 12 enemies');
  const skip = await page.evaluate('window.__afterheatDebug.skipCombatWave()');
  check('debug skipCombatWave accepted (wave 12 boss expedited)', skip === true);
  await page.waitFor("window.__afterheatDebug.getState().phase === 'victory'", 5000, 'phase victory');
  await page.waitVisible('#end-overlay');
  await page.nextFrames(3);
  s = await snap(page);
  const endVic = await page.dom('#end-overlay');
  check('victory overlay: 방호선 사수, data-result victory', endVic.visible && endVic.dataResult === 'victory' && (await page.dom('#end-title')).text === '방호선 사수' && (await page.dom('#end-wave')).text === '12', { result: endVic.dataResult, title: (await page.dom('#end-title')).text });
  check('victory meta: clears 1, bestWave>=12, run save cleared', s.ui.meta.clears === 1 && s.lsMeta?.clears === 1 && s.ui.meta.bestWave >= 12 && s.save === null && s.rawSave === null && s.ui.hasSave === false, { meta: s.ui.meta, save: s.save });
  await page.screenshot('r4-04-victory-1280x720', 1280, 720);
  await page.clickSelector('#btn-end-continue');
  await page.waitFor("(() => { const d = window.__afterheatDebug; const st = d.getState(); return d.getScreen() === 'playing' && st.phase === 'prep' && st.wave === 13 && st.endless === true; })()", 5000, 'endless prep wave 13');
  await page.waitFor("(() => { const sv = window.__afterheatDebug.getSave(); return !!sv && sv.wave === 13 && sv.endless === true; })()", 3000, 'endless autosave wave 13');
  await page.nextFrames(2);
  s = await snap(page);
  check('continueEndless: prep wave 13 endless, save wave 13 endless matches scrap, HUD 13', s.state.phase === 'prep' && s.state.wave === 13 && s.state.endless === true && s.lsSave?.wave === 13 && s.lsSave?.endless === true && s.lsSave?.scrap === s.state.scrap && s.ui.hasSave === true && (await page.dom('#hud-wave')).text === '13', { wave: s.state.wave, endless: s.state.endless, save: s.lsSave && { wave: s.lsSave.wave, endless: s.lsSave.endless, scrap: s.lsSave.scrap }, hud: (await page.dom('#hud-wave')).text });
  check('endless prep keeps meta clears 1 / bestWave>=12 and hides end overlay', s.ui.meta.clears === 1 && s.ui.meta.bestWave >= 12 && !(await page.dom('#end-overlay')).visible && (await page.dom('#prep-dock')).visible, s.ui.meta);
  await page.screenshot('r4-05-endless-prep-1280x720', 1280, 720);
  await page.reload();
  await waitForBoot(page);
  await page.nextFrames(2);
  s = await snap(page);
  check('after reload: title, continue visible, save wave 13 endless, clears 1, settings persisted', s.screen === 'title' && (await page.dom('#btn-title-continue')).visible && s.lsSave?.wave === 13 && s.lsSave?.endless === true && s.ui.meta.clears === 1 && sameSettings(s.ui.settings, wantedSettings), { save: s.lsSave && { wave: s.lsSave.wave, endless: s.lsSave.endless }, meta: s.ui.meta });
  await page.clickSelector('#btn-title-continue');
  await page.waitFor("(() => { const d = window.__afterheatDebug; const st = d.getState(); return d.getScreen() === 'playing' && st.phase === 'prep' && st.wave === 13 && st.endless === true; })()", 5000, 'continue endless after reload');
  await page.nextFrames(2);
  check('continue after reload restores endless wave 13', (await page.evaluate('window.__afterheatDebug.getState().endless')) === true && (await page.evaluate('window.__afterheatDebug.getState().wave')) === 13);

  await page.setViewport(1920, 1080);
  await page.reload();
  await waitForBoot(page);
  await page.nextFrames(3);
  const cs19 = await canvasStats(page);
  const expW19 = Math.round(cs19.cssWidth * Math.min(cs19.dpr, 2));
  const expH19 = Math.round(cs19.cssHeight * Math.min(cs19.dpr, 2));
  check('1920x1080 title: canvas backing matches, non-blank, no overflow', cs19.cssWidth === 1920 && cs19.cssHeight === 1080 && cs19.width === expW19 && cs19.height === expH19 && cs19.alphaRatio > 0.98 && cs19.variance > 25 && (await overflow(page)).ok, cs19);
  await page.screenshot('r4-06-title-1920x1080', 1920, 1080);
  await page.clickSelector('#btn-title-continue');
  await page.waitFor("(() => { const d = window.__afterheatDebug; const st = d.getState(); return d.getScreen() === 'playing' && st.phase === 'prep' && st.wave === 13 && st.endless === true; })()", 5000, 'endless prep at 1920');
  await page.nextFrames(3);
  check('1920x1080 prep wave 13 endless: no page overflow, prep dock visible', (await overflow(page)).ok && (await page.dom('#prep-dock')).visible && (await page.dom('#hud-wave')).text === '13', { overflow: await overflow(page) });
  await page.screenshot('r4-07-prep-endless-1920x1080', 1920, 1080);

  /* 8b. Responsive layout with base panel + toast at 640/800/1280/1920 (FB-24/27 regression) */
  section('8b. Layouts 640x480 / 800x600 / 1280x720 / 1920x1080 with base panel + toast');
  for (const [w, h, tag, shotName] of [
    [640, 480, '640x480', 'r4-08-base-toast-640x480'],
    [800, 600, '800x600', 'r4-09-base-toast-800x600'],
    [1280, 720, '1280x720', 'r4-10-base-toast-1280x720'],
    [1920, 1080, '1920x1080', 'r4-11-base-toast-1920x1080'],
  ]) {
    await page.setViewport(w, h);
    await page.nextFrames(2);
    const openNow = await page.evaluate('window.__afterheatDebug.getUi().basePanelOpen');
    if (!openNow) {
      await page.pressKey('5', 'Digit5', 53);
      await page.waitFor('window.__afterheatDebug.getUi().basePanelOpen === true', 2500, `base panel open at ${tag}`);
    }
    await page.pressKey('e', 'KeyE', 69);
    await page.waitFor(
      "(() => { const el = document.querySelector('#toast-stack .toast'); if (!el) return false; const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity) > 0.01; })()",
      2500,
      `error toast visible at ${tag}`,
    );
    await page.nextFrames(2);
    const layout = await page.evaluateFn(() => {
      const rectOf = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return {
          left: +r.left.toFixed(2), top: +r.top.toFixed(2), right: +r.right.toFixed(2), bottom: +r.bottom.toFixed(2),
          width: +r.width.toFixed(2), height: +r.height.toFixed(2),
          visible: !el.hidden && cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity) > 0.01 && r.width > 0.5 && r.height > 0.5,
        };
      };
      const overlap = (a, b) => !!a && !!b && a.visible && b.visible && a.left < b.right - 1 && a.right > b.left + 1 && a.top < b.bottom - 1 && a.bottom > b.top + 1;
      const topbar = rectOf(document.querySelector('#topbar'));
      const panel = rectOf(document.querySelector('#base-panel'));
      const toast = rectOf(document.querySelector('#toast-stack .toast'));
      const buyBtns = [...document.querySelectorAll('#base-panel [data-role="buy"], #base-panel #btn-repair-all')].map(rectOf);
      const inViewport = (r) => !!r && r.visible && r.left >= -1 && r.top >= -1 && r.right <= window.innerWidth + 1 && r.bottom <= window.innerHeight + 1;
      return {
        iw: window.innerWidth, ih: window.innerHeight,
        panelMode: document.querySelector('.ui-shell')?.dataset.panel ?? null,
        overflow: document.documentElement.scrollWidth <= window.innerWidth + 1 && document.documentElement.scrollHeight <= window.innerHeight + 1,
        topbar, panel, toast, buyBtns,
        panelInViewport: inViewport(panel), toastInViewport: inViewport(toast),
        toastPanelOverlap: overlap(toast, panel), toastTopbarOverlap: overlap(toast, topbar), panelTopbarOverlap: overlap(panel, topbar),
        buyBtnsOk: buyBtns.length === 4 && buyBtns.every((b) => inViewport(b) && b.height >= 36 && b.width >= 20),
      };
    });
    check(
      `${tag}: base panel + toast in viewport, no overflow, no toast/panel/topbar overlap, 4 action buttons >=36px`,
      layout.iw === w && layout.ih === h && layout.panelMode === 'base' && layout.overflow && layout.panelInViewport && layout.toastInViewport &&
        !layout.toastPanelOverlap && !layout.toastTopbarOverlap && !layout.panelTopbarOverlap && layout.buyBtnsOk,
      layout,
    );
    await page.screenshot(shotName, w, h);
  }

  /* 9. FB-06 detached snapshots + FB-09 unlock retry */
  section('9. FB-06 detached snapshots (live) + FB-09 unlock retry after injected failure');
  const liveIso = await page.evaluate(`(() => {
    const d = window.__afterheatDebug;
    const before = d.getState();
    const a = d.getState(); const b = d.getState(); const sameStateRef = a === b;
    const ua = d.getUi(); const ub = d.getUi(); const sameUiRef = ua === ub;
    const scrap0 = before.scrap; const hp0 = before.base.hp; const barriers0 = before.barricades.length;
    a.scrap = 999999; a.base.hp = 0; a.barricades.length = 0; a.abilities.cooldown.flare = 999;
    ua.settings.volume = 0; ua.screen = 'title'; ua.activeTool = 'barricade'; ua.hasSave = false;
    const afterState = d.getState(); const afterUi = d.getUi();
    return {
      sameStateRef, sameUiRef, scrap0, hp0, barriers0, scrapAfter: afterState.scrap, hpAfter: afterState.base.hp,
      barriersAfter: afterState.barricades.length, cdAfter: afterState.abilities.cooldown.flare,
      volAfter: afterUi.settings.volume, screenAfter: afterUi.screen, toolAfter: afterUi.activeTool, hasSaveAfter: afterUi.hasSave,
    };
  })()`);
  await page.nextFrames(2);
  const hudScrap = await page.evaluate("document.querySelector('#hud-scrap').textContent.trim()");
  const hudScrapDigits = hudScrap.replace(/[^0-9]/g, '');
  check(
    'debug getState/getUi are detached snapshots on live playing screen (mutation leaves state/HUD untouched)',
    !liveIso.sameStateRef && !liveIso.sameUiRef &&
      liveIso.scrapAfter === liveIso.scrap0 && liveIso.hpAfter === liveIso.hp0 && liveIso.barriersAfter === liveIso.barriers0 &&
      liveIso.cdAfter !== 999 && liveIso.volAfter !== 0 && liveIso.screenAfter === 'playing' && liveIso.toolAfter === null &&
      hudScrapDigits === String(liveIso.scrap0),
    { ...liveIso, hudScrapDigits },
  );

  // FB-09: inject a one-time AudioContext constructor failure; first gesture fails, next gesture retries.
  const initScript = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      const Real = window.AudioContext || window.webkitAudioContext;
      if (!Real) return;
      const probe = { calls: 0, created: 0, failed: 0, failFirst: true, ctx: null };
      window.__r4AudioProbe = probe;
      function Wrapped() {
        probe.calls += 1;
        if (probe.failFirst && probe.failed === 0) {
          probe.failed += 1;
          throw new Error('R4 injected first AudioContext failure');
        }
        const ctx = new Real();
        probe.created += 1;
        probe.ctx = ctx;
        return ctx;
      }
      Wrapped.prototype = Real.prototype;
      Object.defineProperty(window, 'AudioContext', { value: Wrapped, configurable: true, writable: true });
    })();`,
  });
  try {
    await page.navigate(`${e2eSub.url}?e2e=1`);
    await waitForBoot(page);
    const probe0 = await page.evaluate('window.__r4AudioProbe ? { calls: window.__r4AudioProbe.calls, created: window.__r4AudioProbe.created, failed: window.__r4AudioProbe.failed } : null');
    check('unlock probe installed: lazy AudioContext (no constructor call before first gesture)', !!probe0 && probe0.calls === 0 && probe0.created === 0 && probe0.failed === 0, probe0);
    await page.clickSelector('#btn-title-settings');
    await page.waitFor("window.__afterheatDebug.getUi().modal === 'settings'", 2500, 'first gesture opens settings');
    await delay(150);
    const probe1 = await page.evaluate('window.__r4AudioProbe ? { calls: window.__r4AudioProbe.calls, created: window.__r4AudioProbe.created, failed: window.__r4AudioProbe.failed, state: window.__r4AudioProbe.ctx ? window.__r4AudioProbe.ctx.state : null } : null');
    check('first gesture: unlock tried once, injected failure swallowed (no context yet, no crash)', !!probe1 && probe1.calls === 1 && probe1.failed === 1 && probe1.created === 0, probe1);
    await page.clickSelector('#modal-settings [data-action="close-modal"]');
    await page.waitFor("window.__afterheatDebug.getUi().modal === null", 2500, 'second gesture closes settings');
    let probe2 = null;
    let retryOk = false;
    try {
      await page.waitFor("!!(window.__r4AudioProbe && window.__r4AudioProbe.ctx && window.__r4AudioProbe.ctx.state === 'running')", 5000, 'AudioContext running after second gesture retry');
      probe2 = await page.evaluate('({ calls: window.__r4AudioProbe.calls, created: window.__r4AudioProbe.created, failed: window.__r4AudioProbe.failed, state: window.__r4AudioProbe.ctx.state })');
      retryOk = probe2.calls >= 2 && probe2.created === 1 && probe2.failed === 1 && probe2.state === 'running';
    } catch (err) {
      probe2 = await page.evaluate('({ calls: window.__r4AudioProbe.calls, created: window.__r4AudioProbe.created, failed: window.__r4AudioProbe.failed, hasCtx: !!(window.__r4AudioProbe && window.__r4AudioProbe.ctx), state: window.__r4AudioProbe && window.__r4AudioProbe.ctx ? window.__r4AudioProbe.ctx.state : null })').catch(() => null);
      probe2 = { ...(probe2 || {}), error: err.message };
    }
    check('second gesture retries unlock and reaches AudioContext running', retryOk, probe2);
  } finally {
    await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: initScript.identifier }).catch(() => {});
  }

  /* 10. Network + console + screenshots */
  section('10. Network / console / screenshot final assertions');
  const responses = net.responses;
  const badStatus = responses.filter((r) => r.status >= 400);
  const external = responses.filter((r) => !/^(?:http|ws):\/\/127\.0\.0\.1:/.test(r.url));
  check('zero console errors / uncaught exceptions collected across all navigations', page.errors.length === 0, page.errors.slice(0, 5));
  check('zero failed network requests', net.failures.length === 0, net.failures.slice(0, 5));
  check('zero HTTP 4xx/5xx responses in browser', badStatus.length === 0, badStatus.slice(0, 5));
  check('zero external network requests (all local 127.0.0.1)', external.length === 0, external.slice(0, 5));
  const jsCss = responses.filter((r) => /\/zdefence\/assets\/.+\.(js|css)$/.test(r.url) && r.status === 200);
  check('JS and CSS assets loaded with 200 from /zdefence/assets/ in the browser', jsCss.length >= 2, jsCss.slice(0, 4));
  const badServerProd = prodSub.requests.filter((r) => r.status >= 400);
  const badServerE2e = e2eSub.requests.filter((r) => r.status >= 400);
  check('prod + e2e subpath servers returned only 200', badServerProd.length === 0 && badServerE2e.length === 0 && prodSub.requests.length > 0 && e2eSub.requests.length > 0, { badServerProd, badServerE2e });
  const shots = page.screenshots;
  const wantedShots = [
    'r4-00-prod-title-1280x720.png',
    'r4-01-title-1280x720.png',
    'r4-02-prep-wave2-1280x720.png',
    'r4-03-defeat-1280x720.png',
    'r4-04-victory-1280x720.png',
    'r4-05-endless-prep-1280x720.png',
    'r4-06-title-1920x1080.png',
    'r4-07-prep-endless-1920x1080.png',
    'r4-08-base-toast-640x480.png',
    'r4-09-base-toast-800x600.png',
    'r4-10-base-toast-1280x720.png',
    'r4-11-base-toast-1920x1080.png',
  ];
  const byName = new Map(shots.map((x) => [x.name, x]));
  for (const name of wantedShots) {
    const shot = byName.get(name);
    const dim = /-(\d+)x(\d+)\.png$/.exec(name);
    const ok = !!shot && fs.existsSync(shot.file) && shot.bytes > 10000 && shot.width === Number(dim[1]) && shot.height === Number(dim[2]);
    check(`screenshot ${name} captured (>10KB, ${dim[1]}x${dim[2]})`, ok, shot && { bytes: shot.bytes, w: shot.width, h: shot.height });
  }
  console.log(`  screenshots dir: ${outDir}`);
}

/* ------------------------------------------------------------------ */
/* Main                                                                */
/* ------------------------------------------------------------------ */

const resources = { browser: null, cdp: null, prodSub: null, e2eSub: null, dev: null, profileDir: null, e2eBuildDir: null };
let cleaned = false;
async function cleanup() {
  if (cleaned) return;
  cleaned = true;
  try { resources.cdp?.close(); } catch { /* ignore */ }
  try { if (resources.browser?.proc) killProcessTree(resources.browser.proc); } catch { /* ignore */ }
  try { if (resources.dev?.proc) killProcessTree(resources.dev.proc); } catch { /* ignore */ }
  try { if (resources.prodSub) await resources.prodSub.close(); } catch { /* ignore */ }
  try { if (resources.e2eSub) await resources.e2eSub.close(); } catch { /* ignore */ }
  if (resources.profileDir) {
    await delay(300);
    await removeDirBestEffort(resources.profileDir);
  }
  if (resources.e2eBuildDir) {
    await delay(150);
    await removeDirBestEffort(resources.e2eBuildDir);
  }
}
process.on('SIGINT', () => {
  cleanup().finally(() => process.exit(130));
});

let exitCode = 1;
try {
  if (!fs.existsSync(path.join(distDir, 'index.html'))) {
    throw new Error('dist/index.html missing — run "npm.cmd run build" first.');
  }
  const args = parseArgs(process.argv.slice(2));
  const outDir = args.outDir;
  fs.mkdirSync(outDir, { recursive: true });
  for (const ent of fs.readdirSync(outDir)) {
    if (/^r4-.*\.png$/i.test(ent)) fs.rmSync(path.join(outDir, ent), { force: true });
  }
  console.log(`[r4-e2e] repo: ${repoRoot}`);
  console.log(`[r4-e2e] screenshots: ${outDir}`);

  const e2eBuildDir = path.join(os.tmpdir(), `afterheat-r4-e2e-bundle-${process.pid}-${Date.now()}`);
  resources.e2eBuildDir = e2eBuildDir;
  const distBefore = JSON.stringify(snapshotDist());
  await buildE2eBundle(e2eBuildDir);
  const distUnchanged = JSON.stringify(snapshotDist()) === distBefore;
  console.log(`[r4-e2e] e2e-mode bundle: ${e2eBuildDir} (dist untouched=${distUnchanged})`);
  const prodBundle = scanBundleStrings(distDir);
  const e2eBundle = scanBundleStrings(e2eBuildDir);

  const prodSub = await startSubpathServer(distDir);
  resources.prodSub = prodSub;
  const e2eSub = await startSubpathServer(e2eBuildDir);
  resources.e2eSub = e2eSub;
  console.log(`[r4-e2e] prod subpath server: ${prodSub.url}; e2e subpath server: ${e2eSub.url}`);

  const dev = await startViteDev();
  resources.dev = dev;
  console.log(`[r4-e2e] dev server: ${dev.url}`);

  const browser = await launchBrowser({ width: 1280, height: 720 });
  resources.browser = browser;
  resources.profileDir = browser.profileDir;
  console.log(`[r4-e2e] browser: ${browser.browser.path} (${browser.browser.source})`);

  const target = await findPageTarget(browser.port);
  const cdp = await CdpClient.connect(target.webSocketDebuggerUrl);
  resources.cdp = cdp;
  const net = { responses: [], failures: [] };
  cdp.on('Network.responseReceived', (params) => {
    const r = params?.response || {};
    net.responses.push({ url: String(r.url || ''), status: Number(r.status || 0), type: params?.type || '' });
  });
  cdp.on('Network.loadingFailed', (params) => {
    net.failures.push({
      errorText: params?.errorText,
      type: params?.type,
      canceled: params?.canceled,
    });
  });
  const page = new E2EPage(cdp, { outDir });
  await page.init();
  await runScenario(page, cdp, net, { prodSub, e2eSub, dev, prodBundle, e2eBundle, distUnchanged }, outDir);
  exitCode = failed === 0 ? 0 : 1;
} catch (err) {
  console.error('\n[R4 E2E ABORTED]', err && err.stack ? err.stack : String(err));
  check(`aborted during "${sectionName}"`, false, err && err.message ? err.message : String(err));
  exitCode = 1;
} finally {
  await cleanup();
}

console.log('\n============================================================');
console.log(`R4 E2E SUMMARY: checks ${passed + failed}, passed ${passed}, failed ${failed}; probes ${probes.length}`);
if (failures.length) {
  console.log('failed checks:');
  for (const f of failures) console.log(`  - [${f.section}] ${f.name} :: ${safeJson(f.detail, 300)}`);
}
console.log('probes:');
for (const p of probes) console.log(`  - [${p.section}] ${p.name} :: ${safeJson(p.detail, 400)}`);
console.log(`result: ${exitCode === 0 ? 'PASS' : 'FAIL'}`);
console.log('============================================================');
process.exit(exitCode);
