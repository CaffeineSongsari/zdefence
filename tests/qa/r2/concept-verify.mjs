#!/usr/bin/env node
/**
 * R2 concept-round verification: fresh headless Chromium over CDP + real harness.
 * Captures title/prep/combat W1/W8/W12 (1280,1920,1024,DPR2), DOM/canvas telemetry
 * exclusivity, overlay.attractMode, showcase visibility, reticle/performance,
 * character/structure contact sheets, grain-off/reducedMotion, console errors.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CdpClient, E2EPage, delay, findPageTarget, getFreePort, killProcessTree, launchBrowser, removeDirBestEffort, safeJson } from '../../e2e/cdp.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..', '..');
const outDir = process.env.R2_OUT ? path.resolve(process.env.R2_OUT) : path.join(os.tmpdir(), 'afterheat-r2-concept');
fs.mkdirSync(outDir, { recursive: true });
const results = { startedAt: new Date().toISOString(), outDir, checks: [], bench: [], rafBench: [], shots: [], telemetry: {}, states: {}, raf: {}, showcase: {}, rects: {}, contract: null, consoleErrors: [] };
const check = (name, ok, detail) => { results.checks.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail !== undefined ? ' :: ' + safeJson(detail, 320) : ''}`); };
let vite = null, browser = null, cdp = null, page = null, exitCode = 1;
const DEFAULT_SETTINGS = { volume: 0.7, muted: false, grain: true, shake: true, reducedMotion: false };

const probeTelemetry = () => `(() => {
  const out = {};
  const rect = (el) => { const r = el.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)]; };
  const state = (el) => { if (!el) return null; const cs = getComputedStyle(el); const r = el.getBoundingClientRect(); return { hidden: el.hidden, display: cs.display, visibility: cs.visibility, opacity: +(+cs.opacity).toFixed(2), pe: cs.pointerEvents, rect: rect(el) }; };
  const tm = document.querySelector('.telemetry');
  const tmState = state(tm);
  const tmVisible = !!tm && tmState.display !== 'none' && tmState.visibility !== 'hidden' && tmState.opacity > 0.01 && tmState.rect[2] > 1 && tmState.rect[3] > 1;
  out.telemetry = { ...tmState, visible: tmVisible, text: tm ? tm.innerText.replace(/\\s+/g, ' ').trim() : '', blocks: Array.from(document.querySelectorAll('.telemetry__block')).map((b) => ({ cls: b.className.replace('telemetry__block ', ''), rect: rect(b) })) };
  out.shell = (() => { const s = document.querySelector('.ui-shell'); return s ? { dataScreen: s.dataset.screen, dataPhase: s.dataset.phase, dataGrain: s.dataset.grain, dataReduced: s.dataset.reducedMotion } : null; })();
  out.hudLayer = state(document.querySelector('#hud-layer'));
  out.title = state(document.querySelector('#title-screen'));
  out.topbar = state(document.querySelector('#topbar'));
  out.dock = state(document.querySelector('#dock'));
  out.feedFrameTop = state(document.querySelector('.feed-frame__bar--top'));
  out.feedFrameBottom = state(document.querySelector('.feed-frame__bar--bottom'));
  out.titleButtons = Array.from(document.querySelectorAll('#title-screen .btn')).map((b) => ({ id: b.id, text: (b.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 20), visible: !b.hidden && getComputedStyle(b).display !== 'none' && b.getBoundingClientRect().width > 1, rect: rect(b) }));
  out.overflow = { sw: document.documentElement.scrollWidth, sh: document.documentElement.scrollHeight, iw: innerWidth, ih: innerHeight };
  out.dbg = window.__afterheatDebug ? { screen: window.__afterheatDebug.getScreen(), phase: window.__afterheatDebug.getState().phase, overlayAttract: window.__afterheatDebug.getOverlay() ? window.__afterheatDebug.getOverlay().attractMode : null, effects: window.__afterheatDebug.getOverlay() ? window.__afterheatDebug.getOverlay().effects : null } : null;
  return out;
})()`;

const probeShowcase = () => `(async () => {
  const mod = await import('/src/render/showcase.ts');
  const horde = mod.createShowcaseHorde();
  const W = innerWidth, H = innerHeight;
  const cards = [];
  const uiRects = [];
  for (const sel of ['#title-screen h1', '#title-screen p', '#title-screen dl', '#title-screen .btn', '#title-screen .title-screen__inner', '#title-heading', '.title-screen__logo']) {
    for (const el of document.querySelectorAll(sel)) {
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || el.hidden) continue;
      const r = el.getBoundingClientRect();
      if (r.width > 4 && r.height > 4) { cards.push(r); uiRects.push({ sel, rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)] }); }
    }
  }
  const covered = (x, y) => cards.some((r) => x >= r.left - 4 && x <= r.right + 4 && y >= r.top - 4 && y <= r.bottom + 4);
  let inView = 0, edgeClipped = 0, coveredByText = 0, visibleClear = 0;
  const types = {};
  const quadrants = { tl: 0, tr: 0, bl: 0, br: 0 };
  const corners = { tl: 0, tr: 0, bl: 0, br: 0 };
  let bottomBand = 0;
  let dynamicPose = 0, crawlers = 0, runners = 0, limbless = 0, attacking = 0, uprightWalkers = 0, uprightWalkersIdle = 0;
  const bosses = [];
  for (const a of horde.actors) {
    const e = a.enemy;
    types[e.type] = (types[e.type] || 0) + 1;
    const x = a.u * W, y = a.v * H;
    const inside = a.u >= 0 && a.u <= 1 && a.v >= 0 && a.v <= 1;
    const edge = !inside && a.u >= -0.12 && a.u <= 1.12 && a.v >= -0.12 && a.v <= 1.12;
    if (inside) inView++;
    if (edge) edgeClipped++;
    if (inside && covered(x, y)) coveredByText++;
    if (inside && !covered(x, y)) visibleClear++;
    if (inside) {
      quadrants[(a.v < 0.5 ? 't' : 'b') + (a.u < 0.5 ? 'l' : 'r')]++;
      if (a.u < 1 / 3 && a.v < 1 / 3) corners.tl++;
      if (a.u > 2 / 3 && a.v < 1 / 3) corners.tr++;
      if (a.u < 1 / 3 && a.v > 2 / 3) corners.bl++;
      if (a.u > 2 / 3 && a.v > 2 / 3) corners.br++;
      if (a.v > 0.78) bottomBand++;
    }
    const noLegs = !e.limbs.leftLeg && !e.limbs.rightLeg;
    const lunge = e.moveState === 'attacking';
    if (noLegs) crawlers++;
    if (!e.limbs.leftArm && !e.limbs.rightArm && noLegs) limbless++;
    if (e.type === 'runner') runners++;
    if (lunge) attacking++;
    if (noLegs || e.type === 'runner' || lunge) dynamicPose++;
    if (e.type === 'walker' && e.limbs.leftLeg && e.limbs.rightLeg) { uprightWalkers++; if (!lunge) uprightWalkersIdle++; }
    if (e.type === 'colossus') bosses.push({ phase: e.bossPhase, u: +a.u.toFixed(3), v: +a.v.toFixed(3), inside, covered: inside && covered(x, y), uiClear: a.u >= 0.44 });
  }
  return { count: mod.SHOWCASE_COUNT, actors: horde.actors.length, types, inView, edgeClipped, coveredByText, visibleClear, quadrants, corners, bottomBand, pose: { dynamicPose, dynamicPct: +(100 * dynamicPose / horde.actors.length).toFixed(1), crawlers, runners, limbless, attacking, uprightWalkers, uprightWalkersIdle }, bosses, cards: cards.length, uiRects, W, H };
})()`;

const rafSample = (ms) => `new Promise((resolve) => {
  const dts = []; let last = 0; const t0 = performance.now();
  function tick(now) { if (last > 0) dts.push(now - last); last = now; if (now - t0 < ${ms}) requestAnimationFrame(tick); else {
    dts.shift(); const s = dts.slice().sort((a, b) => a - b); const avg = dts.reduce((a, b) => a + b, 0) / Math.max(1, dts.length);
    resolve({ frames: dts.length, avgMs: +avg.toFixed(2), p50Ms: +s[Math.floor(s.length * 0.5)].toFixed(2), p95Ms: +s[Math.floor(s.length * 0.95)].toFixed(2), maxMs: +s[s.length - 1].toFixed(2), over25: dts.filter((v) => v > 25).length });
  } }
  requestAnimationFrame(tick);
})`;

try {
  const port = await getFreePort();
  const viteBin = path.join(repoRoot, 'node_modules', 'vite', 'bin', 'vite.js');
  vite = spawn(process.execPath, [viteBin, '--host', '127.0.0.1', '--port', String(port), '--strictPort', '--logLevel', 'error'], { cwd: repoRoot, stdio: 'ignore', windowsHide: true });
  const deadline = Date.now() + 30000;
  let ready = false;
  while (Date.now() < deadline) {
    try { const r = await fetch(`http://127.0.0.1:${port}/?e2e=1`, { signal: AbortSignal.timeout(1500) }); if (r.ok) { ready = true; break; } } catch { /* retry */ }
    await delay(150);
  }
  if (!ready) throw new Error('vite not ready');
  const base = `http://127.0.0.1:${port}`;
  browser = await launchBrowser({ width: 1440, height: 1432 });
  const target = await findPageTarget(browser.port);
  cdp = await CdpClient.connect(target.webSocketDebuggerUrl);
  page = new E2EPage(cdp, { outDir });
  await page.init();

  const goHarness = async (query, w = 1280, h = 720, dsf = 1) => {
    await page.setViewport(w, h, { deviceScaleFactor: dsf });
    await page.navigate(`${base}/tests/qa/r2/harness.html${query}`);
    await page.waitFor('window.__r2 && window.__r2Result && window.__r2Result.ok === true', 30000, `harness ${query}`);
    return page.evaluate('window.__r2Result');
  };

  /* ============ A. Harness contact sheets / regression / perf ============ */
  const detail = await goHarness('?mode=detail', 1440, 1432);
  await page.screenshot('n01-character-contact-1440', 1440, 1432);
  check('character contact sheet (new organic rig, actorScale 1.3)', detail && detail.ok, detail);
  const contract = await page.evaluate('window.__r2.contractCheck()');
  results.contract = contract;
  check('drawEnemy/drawDefender preserve ctx state (null/non-null glow, NaN)', contract && contract.ok, contract && contract.ok);

  await goHarness('?mode=scale', 1280, 720);
  await page.screenshot('n02-character-scale-1280', 1280, 720);
  const structs = await goHarness('?mode=structures', 1600, 1520);
  await page.screenshot('n03-structures-sheet-1600', 1600, 1520);
  check('structures sheet rendered', structs && structs.ok, structs && structs.mode);
  const deaths = await goHarness('?mode=deaths&frames=17', 1280, 720);
  await page.screenshot('n04-death-convulse-1280', 1280, 720);
  check('death pose regression sheet', deaths && deaths.ok && deaths.frames === 17, deaths);
  const crowd = await goHarness('?mode=crowd69', 1280, 720);
  await page.screenshot('n05-crowd69-1280', 1280, 720);
  check('crowd69 scene rendered by real GameRenderer', crowd && crowd.ok && crowd.enemies === 69, crowd);
  const crawl = await goHarness('?mode=crawl', 1280, 720);
  await page.screenshot('n06-crawl-1280', 1280, 720);
  check('crawl scene rendered', crawl && crawl.ok, crawl);
  await goHarness('?mode=ready', 1280, 720);
  console.log('  harness ready for showcase/bench');
  let showcaseInfo = null;
  try { showcaseInfo = await page.evaluate(probeShowcase()); } catch (err) { console.log('  showcase probe failed:', err.message); showcaseInfo = { error: err.message }; }
  results.showcase = showcaseInfo;

  await page.navigate(`${base}/tests/qa/r2/harness.html?mode=ready`);
  await page.waitFor('!!window.__r2', 15000, 'bench ready');
  console.log('  running render-call bench');
  const benchCases = [
    { label: '1280x720 dpr1 grain=on 80', width: 1280, height: 720, dsf: 1, grain: true, enemies: 80 },
    { label: '1280x720 dpr1 grain=off 80', width: 1280, height: 720, dsf: 1, grain: false, enemies: 80 },
    { label: '1280x720 dpr1 grain=on 0', width: 1280, height: 720, dsf: 1, grain: true, enemies: 0 },
    { label: '1920x1080 dpr1 grain=on 80', width: 1920, height: 1080, dsf: 1, grain: true, enemies: 80 },
    { label: '1280x720 dpr2 grain=on 80', width: 1280, height: 720, dsf: 2, grain: true, enemies: 80 },
  ];
  for (const bc of benchCases) {
    await page.setViewport(bc.width, bc.height, { deviceScaleFactor: bc.dsf });
    await page.nextFrames(2);
    const r = await page.evaluateFn((opts) => window.__r2.runBench(opts), { width: bc.width, height: bc.height, frames: 150, grain: bc.grain, enemies: bc.enemies });
    r.label = bc.label;
    results.bench.push(r);
  }
  const rafCases = [
    { label: 'raf80 1280 dpr1 grain=on', width: 1280, height: 720, dsf: 1, grain: true, rm: false },
    { label: 'raf80 1280 dpr1 grain=off', width: 1280, height: 720, dsf: 1, grain: false, rm: false },
    { label: 'raf80 1280 dpr1 reducedMotion', width: 1280, height: 720, dsf: 1, grain: true, rm: true },
    { label: 'raf80 1920 dpr1 grain=on', width: 1920, height: 1080, dsf: 1, grain: true, rm: false },
    { label: 'raf80 1280 dpr2 grain=on', width: 1280, height: 720, dsf: 2, grain: true, rm: false },
  ];
  for (const rc of rafCases) {
    await page.setViewport(rc.width, rc.height, { deviceScaleFactor: rc.dsf });
    await page.nextFrames(2);
    const r = await page.evaluateFn((opts) => window.__r2.runRafBench(opts), { width: rc.width, height: rc.height, grain: rc.grain, reducedMotion: rc.rm, frames: 210, enemies: 80 });
    r.label = rc.label;
    results.rafBench.push(r);
  }
  for (const b of results.bench) console.log(`  bench ${b.label}: avg=${b.avgMs} p50=${b.p50Ms} p95=${b.p95Ms}`);
  for (const b of results.rafBench) console.log(`  ${b.label}: rAF avg=${b.rafAvgMs} p95=${b.rafP95Ms} over25=${b.over25} | render avg=${b.renderAvgMs} p95=${b.renderP95Ms}`);

  /* ============ B. Real app (fresh profile): title -> prep -> combat ============ */
  await page.setViewport(1280, 720, { deviceScaleFactor: 1 });
  await page.navigate(`${base}/?e2e=1`);
  await page.waitFor('!!window.__afterheatDebug', 15000, 'debug');
  await page.evaluate("localStorage.clear(); true");
  await page.reload();
  await page.waitFor('!!window.__afterheatDebug', 15000, 'debug2');
  await delay(900);
  await page.screenshot('n07-title-1280x720', 1280, 720);
  results.telemetry.title1280 = await page.evaluate(probeTelemetry());
  results.showcase.title1280 = await page.evaluate(probeShowcase());
  results.raf.title = await page.evaluate(rafSample(3500));
  check('title: debug overlay.attractMode=true, title visible, hud hidden', results.telemetry.title1280.dbg && results.telemetry.title1280.dbg.overlayAttract === true && results.telemetry.title1280.title.hidden === false && results.telemetry.title1280.hudLayer.hidden === true, results.telemetry.title1280.dbg);
  check('title: DOM .telemetry hidden (canvas telemetry owns title)', results.telemetry.title1280.telemetry.visible === false && results.telemetry.title1280.shell.dataScreen === 'title', results.telemetry.title1280.telemetry.display);
  check('title: showcase has 38 actors (>=30 required)', results.showcase.title1280.count === 38 && results.showcase.title1280.actors === 38, results.showcase.title1280);
  results.rects.title1280 = { title: results.telemetry.title1280.title, topbar: results.telemetry.title1280.topbar, dock: results.telemetry.title1280.dock, overflow: results.telemetry.title1280.overflow, buttons: results.telemetry.title1280.titleButtons };
  // 1920 title
  await page.screenshot('n08-title-1920x1080', 1920, 1080);
  results.telemetry.title1920 = await page.evaluate(probeTelemetry());
  results.showcase.title1920 = await page.evaluate(probeShowcase());
  const sc1280 = results.showcase.title1280, sc1920 = results.showcase.title1920;
  check('FB-32 title showcase: 38 actors, >=30 clear of UI, 5 edge-clipped at 1280 & 1920', sc1280.actors === 38 && sc1920.actors === 38 && sc1280.visibleClear >= 30 && sc1920.visibleClear >= 30 && sc1280.edgeClipped >= 4 && sc1280.edgeClipped <= 8 && sc1920.edgeClipped >= 4 && sc1920.edgeClipped <= 8, { v1280: { inView: sc1280.inView, edge: sc1280.edgeClipped, covered: sc1280.coveredByText, clear: sc1280.visibleClear }, v1920: { inView: sc1920.inView, edge: sc1920.edgeClipped, covered: sc1920.coveredByText, clear: sc1920.visibleClear } });
  const bossesOk = (s) => s.bosses.length === 2 && s.bosses.map((b) => b.phase).sort().join(',') === '2,3' && s.bosses.every((b) => b.inside && !b.covered && b.uiClear);
  check('FB-32 both bosses (phase 2 & 3) inside frame, clear of title UI at 1280 & 1920', bossesOk(sc1280) && bossesOk(sc1920), { v1280: sc1280.bosses, v1920: sc1920.bosses });
  const cornersOk = (s) => s.quadrants.tl > 0 && s.quadrants.tr > 0 && s.quadrants.bl > 0 && s.quadrants.br > 0 && s.corners.tl >= 2 && s.corners.tr >= 2 && s.corners.bl >= 2 && s.corners.br >= 2 && s.bottomBand >= 4;
  check('FB-32 four corners/quadrants/bottom coverage populated (no empty quadrant)', cornersOk(sc1280) && cornersOk(sc1920), { v1280: { quadrants: sc1280.quadrants, corners: sc1280.corners, bottomBand: sc1280.bottomBand }, v1920: { quadrants: sc1920.quadrants, corners: sc1920.corners, bottomBand: sc1920.bottomBand } });
  const poseOk = (s) => s.pose.uprightWalkers <= 10 && s.pose.dynamicPct >= 40 && s.pose.attacking >= 3 && s.pose.crawlers >= 4;
  check('FB-32/33 showcase pose mix: upright walkers <=10, dynamic/crawler/quadruped/lunge >=40%', poseOk(sc1280) && poseOk(sc1920), sc1280.pose);
  const titleButtonsOk = (t) => ['btn-title-new', 'btn-title-settings', 'btn-title-help'].every((id) => t.titleButtons.some((b) => b.id === id && b.visible));
  check('FB-32 title UI: primary/settings/help buttons visible at 1280 & 1920', titleButtonsOk(results.telemetry.title1280) && titleButtonsOk(results.telemetry.title1920), { v1280: results.telemetry.title1280.titleButtons.map((b) => [b.id, b.visible]), v1920: results.telemetry.title1920.titleButtons.map((b) => [b.id, b.visible]) });
  check('FB-32 title UI cards present & compact (<= 12 text/card boxes)', sc1280.cards > 0 && sc1280.cards <= 12 && sc1920.cards > 0 && sc1920.cards <= 12, { cards1280: sc1280.cards, cards1920: sc1920.cards, uiRects1280: sc1280.uiRects });
  results.rects.title1920 = { title: results.telemetry.title1920.title, overflow: results.telemetry.title1920.overflow, buttons: results.telemetry.title1920.titleButtons };
  await delay(150);
  // 1024 title
  await page.screenshot('n09-title-1024x768', 1024, 768);
  results.telemetry.title1024 = await page.evaluate(probeTelemetry());
  check('1024x768 title: no overflow, new game button visible', results.telemetry.title1024.overflow.sw <= 1025 && results.telemetry.title1024.overflow.sh <= 769 && results.telemetry.title1024.titleButtons.some((b) => b.id === 'btn-title-new' && b.visible), { overflow: results.telemetry.title1024.overflow, buttons: results.telemetry.title1024.titleButtons });
  await page.setViewport(1280, 720, { deviceScaleFactor: 1 });
  await page.nextFrames(4);
  await delay(250);

  // New game -> prep
  await page.clickSelector('#btn-title-new');
  await page.waitFor("window.__afterheatDebug.getScreen() === 'playing' && window.__afterheatDebug.getState().phase === 'prep'", 6000, 'prep');
  await page.waitVisible('#tutorial-panel');
  await delay(250);
  await page.screenshot('n10-prep-tutorial-1280x720', 1280, 720);
  await page.clickSelector('#tutorial-panel [data-action="dismiss-tutorial"]');
  await page.waitFor("window.__afterheatDebug.getUi().tutorialVisible === false", 3000, 'tut');
  await delay(400);
  await page.screenshot('n11-prep-1280x720', 1280, 720);
  results.telemetry.prep = await page.evaluate(probeTelemetry());
  check('prep: attractMode=false, DOM .telemetry visible & pointer-events:none', results.telemetry.prep.dbg.overlayAttract === false && results.telemetry.prep.telemetry.visible === true && results.telemetry.prep.telemetry.pe === 'none', { attract: results.telemetry.prep.dbg.overlayAttract, vis: results.telemetry.prep.telemetry.visible, pe: results.telemetry.prep.telemetry.pe });
  const prepText = results.telemetry.prep.telemetry.text;
  check('prep: DOM telemetry values derive from state', /WG-01/.test(prepText) && /\[RNG --\.-\]/.test(prepText) && /ALT 220/.test(prepText) && /PREP/.test(prepText) && /DP 100\/100/.test(prepText) && /0\/0/.test(prepText), prepText);
  results.rects.prep = { topbar: results.telemetry.prep.topbar, dock: results.telemetry.prep.dock, blocks: results.telemetry.prep.telemetry.blocks, feedTop: results.telemetry.prep.feedFrameTop, feedBottom: results.telemetry.prep.feedFrameBottom, overflow: results.telemetry.prep.overflow };

  // Sensor markers + base panel
  await page.pressKey('1', 'Digit1', 49);
  const hover = await page.evaluate("(() => { const d = window.__afterheatDebug; const vs = d.getValidCells('barricade'); const c = vs.find((v) => v.x === 6 && v.y === 2) || vs[0]; return d.findCellClient(c); })()");
  if (hover) {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: hover.x, y: hover.y, button: 'none', buttons: 0 });
    await delay(350); await page.nextFrames(4);
    await page.screenshot('n12-prep-sensor-markers-1280x720', 1280, 720);
  }
  await page.pressKey('Escape', 'Escape', 27);
  await page.pressKey('5', 'Digit5', 53);
  await page.waitFor('window.__afterheatDebug.getUi().basePanelOpen === true', 2500, 'base panel');
  await delay(300); await page.nextFrames(3);
  await page.screenshot('n13-prep-basepanel-1280x720', 1280, 720);
  results.telemetry.basePanel = await page.evaluate(probeTelemetry());
  await page.pressKey('Escape', 'Escape', 27);
  await page.waitFor('window.__afterheatDebug.getUi().basePanelOpen === false', 2000, 'panel closed');
  await delay(150);
  await page.screenshot('n14-prep-1920x1080', 1920, 1080);
  await page.setViewport(1280, 720, { deviceScaleFactor: 1 });
  await page.nextFrames(4);

  // Wave 1
  await page.pressKey('Enter', 'Enter', 13);
  await page.waitFor("window.__afterheatDebug.getState().phase === 'combat'", 4000, 'combat1');
  await delay(1500);
  await page.screenshot('n15-wave1-start-1280x720', 1280, 720);
  await delay(3500);
  await page.screenshot('n16-wave1-mid-1280x720', 1280, 720);
  results.telemetry.combat = await page.evaluate(probeTelemetry());
  const combatText = results.telemetry.combat.telemetry.text;
  check('combat: DOM telemetry reflects live combat state', /WG-01/.test(combatText) && /TRACK/.test(combatText) && /CMBT/.test(combatText) && /LIVE/.test(combatText) && /DEST \d+T/.test(combatText) && /RNG [0-9]/.test(combatText), combatText);
  results.states.wave1 = await page.evaluate("(() => { const st = window.__afterheatDebug.getState(); return { wave: st.wave, enemies: st.enemies.length, phase: st.phase, baseHp: st.base.hp, total: st.waveRuntime && st.waveRuntime.total }; })()");
  results.raf.combatW1 = await page.evaluate(rafSample(2500));
  // flare targeting overlay (live, hotkeys blocked while paused)
  await page.pressKey('q', 'KeyQ', 81);
  await page.waitFor("window.__afterheatDebug.getUi().activeAbility === 'flare'", 2000, 'flare active');
  const fp = await page.evaluate('window.__afterheatDebug.findCellClient({ x: 5, y: 4 })');
  if (fp) {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: fp.x, y: fp.y, button: 'none', buttons: 0 });
    await delay(120); await page.nextFrames(3);
    await page.screenshot('n17-flare-targeting-1280x720', 1280, 720);
  }
  await page.pressKey('Escape', 'Escape', 27);
  await page.waitFor("window.__afterheatDebug.getUi().activeAbility === null", 2000, 'flare cancel');
  // Wave 8
  await page.evaluate('window.__afterheatDebug.skipCombatWave()');
  await page.waitFor("window.__afterheatDebug.getState().phase === 'prep'", 4000, 'prep2');
  await delay(250);
  await page.evaluate('window.__afterheatDebug.setPrepWave(8)');
  await delay(250);
  await page.pressKey('Enter', 'Enter', 13);
  await page.waitFor("window.__afterheatDebug.getState().phase === 'combat'", 4000, 'combat8');
  await delay(4500);
  await page.screenshot('n18-wave8-1280x720', 1280, 720);
  results.states.wave8 = await page.evaluate("(() => { const st = window.__afterheatDebug.getState(); return { wave: st.wave, enemies: st.enemies.length, phase: st.phase, baseHp: st.base.hp, total: st.waveRuntime && st.waveRuntime.total }; })()");
  // Wave 12
  await page.evaluate('window.__afterheatDebug.skipCombatWave()');
  await page.waitFor("window.__afterheatDebug.getState().phase === 'prep'", 4000, 'prep3');
  await delay(250);
  await page.evaluate('window.__afterheatDebug.setPrepWave(12)');
  await delay(250);
  await page.pressKey('Enter', 'Enter', 13);
  await page.waitFor("window.__afterheatDebug.getState().phase === 'combat'", 4000, 'combat12');
  await delay(4500);
  await page.screenshot('n19-wave12-early-1280x720', 1280, 720);
  results.states.wave12a = await page.evaluate("(() => { const st = window.__afterheatDebug.getState(); return { wave: st.wave, enemies: st.enemies.length, phase: st.phase, baseHp: st.base.hp, total: st.waveRuntime && st.waveRuntime.total, bosses: st.enemies.filter(e => e.type === 'colossus').map(e => [e.bossPhase, Math.round(e.hp), Math.round(e.x*10)/10, Math.round(e.y*10)/10]) }; })()");
  if (results.states.wave12a.phase === 'combat') results.raf.combatW12 = await page.evaluate(rafSample(3000));
  await delay(2500);
  await page.screenshot('n20-wave12-mid-1280x720', 1280, 720);
  results.states.wave12b = await page.evaluate("(() => { const st = window.__afterheatDebug.getState(); return { wave: st.wave, enemies: st.enemies.length, phase: st.phase, baseHp: st.base.hp, bosses: st.enemies.filter(e => e.type === 'colossus').map(e => [e.bossPhase, Math.round(e.hp), Math.round(e.x*10)/10, Math.round(e.y*10)/10]) }; })()");
  if (results.states.wave12b.phase === 'combat') {
    await page.screenshot('n21-wave12-1920x1080', 1920, 1080);
    const backing = await page.evaluate('(() => { const c = document.getElementById("game-canvas"); return { cw: c.width, ch: c.height, dpr: devicePixelRatio, iw: innerWidth, ih: innerHeight }; })()');
    check('1920x1080 backing store', backing.cw === 1920 && backing.ch === 1080 && backing.iw === 1920 && backing.ih === 1080, backing);
    await page.setViewport(1280, 720, { deviceScaleFactor: 2 });
    await page.nextFrames(5);
    const dpr2 = await page.evaluate('(() => { const c = document.getElementById("game-canvas"); return { cw: c.width, ch: c.height, dpr: devicePixelRatio, iw: innerWidth, ih: innerHeight }; })()');
    check('DPR2 backing store clamped 2560x1440', dpr2.cw === 2560 && dpr2.ch === 1440 && dpr2.dpr === 2, dpr2);
    await page.screenshot('n22-wave12-dpr2-1280', 1280, 720);
    await page.setViewport(1280, 720, { deviceScaleFactor: 1 });
    await page.nextFrames(3);
  } else {
    check('wave12 still in combat for 1920/DPR2 captures', false, results.states.wave12b.phase);
  }

  // Settings: grain off + reducedMotion via real modal switches (end of run)
  const clickSettingSwitch = async (index) => {
    const pt = await page.evaluateFn((idx) => {
      const rows = document.querySelectorAll('#modal-settings .setting-row--toggle');
      const r = rows[idx].getBoundingClientRect();
      return { x: r.left + r.width - 44, y: r.top + r.height / 2 };
    }, index);
    await page.clickPoint(pt.x, pt.y);
  };
  await page.clickSelector('#btn-settings');
  await page.waitVisible('#modal-settings');
  await clickSettingSwitch(1); // grain
  await clickSettingSwitch(3); // reducedMotion
  await page.clickSelector('#modal-settings .modal__foot [data-action="close-modal"]');
  await delay(350);
  const settings = await page.evaluate("JSON.parse(localStorage.getItem('zdefence.settings.v1') || '{}')");
  check('settings modal toggled grain=false & reducedMotion=true', settings.grain === false && settings.reducedMotion === true, settings);
  results.telemetry.reduced = await page.evaluate(probeTelemetry());
  check('reducedMotion/grain flags reach shell & overlay', results.telemetry.reduced.shell.dataReduced === 'true' && results.telemetry.reduced.shell.dataGrain === 'false' && results.telemetry.reduced.dbg.effects.grain === false && results.telemetry.reduced.dbg.effects.reducedMotion === true, { shell: results.telemetry.reduced.shell, effects: results.telemetry.reduced.dbg.effects });
  await page.nextFrames(4);
  await page.screenshot('n23-settings-reduced-grainoff-state-1280', 1280, 720);
  // reload -> title under grain=off + reducedMotion
  await page.reload();
  await page.waitFor('!!window.__afterheatDebug', 15000, 'debug reload');
  await delay(900);
  await page.screenshot('n24-title-grainoff-reduced-1280', 1280, 720);
  results.telemetry.titleReduced = await page.evaluate(probeTelemetry());
  await delay(900);
  await page.screenshot('n25-title-grainoff-reduced-later-1280', 1280, 720);
  // reload -> title normal again for a second grain-on frame pair (frame-to-frame difference baseline)
  await page.evaluate("localStorage.setItem('zdefence.settings.v1', JSON.stringify({volume:0.7,muted:false,grain:true,shake:true,reducedMotion:false})); true");
  await page.reload();
  await page.waitFor('!!window.__afterheatDebug', 15000, 'debug reload2');
  await delay(900);
  await page.screenshot('n26-title-normal-pair-a-1280', 1280, 720);
  await delay(900);
  await page.screenshot('n27-title-normal-pair-b-1280', 1280, 720);

  results.consoleErrors = page.errors.slice();
  check('zero console errors / exceptions during concept verification run', page.errors.length === 0, page.errors.slice(0, 5));
  results.shots = page.screenshots.map((s) => ({ name: s.name, bytes: s.bytes, width: s.width, height: s.height }));
  results.finishedAt = new Date().toISOString();
  fs.writeFileSync(path.join(outDir, 'concept-verify.json'), JSON.stringify(results, null, 2));
  console.log('states', safeJson(results.states));
  console.log('raf', safeJson(results.raf));
  console.log('showcase', safeJson(results.showcase));
  console.log('shots', results.shots.length, 'failed', results.checks.filter((c) => !c.ok).length);
  exitCode = results.checks.some((c) => !c.ok) ? 1 : 0;
} catch (err) {
  console.error('concept-verify FAILED:', err && err.stack ? err.stack : err);
  if (page && page.errors && page.errors.length) console.error('console errors:', safeJson(page.errors.slice(0, 6), 1200));
  try { fs.writeFileSync(path.join(outDir, 'concept-verify.json'), JSON.stringify({ ...results, error: String(err), consoleErrors: page ? page.errors : [] }, null, 2)); } catch { /* ignore */ }
  exitCode = 1;
} finally {
  try { cdp?.close(); } catch { /* ignore */ }
  try { if (browser) { killProcessTree(browser.proc); await removeDirBestEffort(browser.profileDir); } } catch { /* ignore */ }
  try { if (vite) killProcessTree(vite.proc); } catch { /* ignore */ }
  process.exit(exitCode);
}
