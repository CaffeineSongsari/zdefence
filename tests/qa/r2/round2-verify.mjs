#!/usr/bin/env node
/**
 * R2 round-2 independent verification driver.
 * Uses the snapshot-only debug API for reads and real UI clicks / crafted valid saves
 * (built through the real Game API in harness.html) for staging.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CdpClient, E2EPage, delay, findPageTarget, getFreePort, killProcessTree, launchBrowser, removeDirBestEffort, safeJson,
} from '../../e2e/cdp.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..', '..');
const outDir = process.env.R2_OUT ? path.resolve(process.env.R2_OUT) : path.join(os.tmpdir(), 'afterheat-r2');
fs.mkdirSync(outDir, { recursive: true });
const results = { startedAt: new Date().toISOString(), checks: [], bench: [], rafBench: [], contract: null, shots: [], notes: {} };
const check = (name, ok, detail) => {
  results.checks.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail !== undefined ? ' :: ' + safeJson(detail, 320) : ''}`);
};

let vite = null, browser = null, cdp = null, page = null, exitCode = 1;
const DEFAULT_SETTINGS = { volume: 0.7, muted: false, grain: true, shake: true, reducedMotion: false };

async function startVite(port) {
  const viteBin = path.join(repoRoot, 'node_modules', 'vite', 'bin', 'vite.js');
  const proc = spawn(process.execPath, [viteBin, '--host', '127.0.0.1', '--port', String(port), '--strictPort', '--logLevel', 'error'], {
    cwd: repoRoot, stdio: 'ignore', windowsHide: true,
  });
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) throw new Error('vite exited early');
    try {
      const r = await fetch(`http://127.0.0.1:${port}/tests/qa/r2/harness.html`, { signal: AbortSignal.timeout(1500) });
      if (r.ok) return proc;
    } catch { /* retry */ }
    await delay(150);
  }
  killProcessTree(proc);
  throw new Error('vite not ready');
}

try {
  const port = await getFreePort();
  vite = await startVite(port);
  const base = `http://127.0.0.1:${port}`;
  browser = await launchBrowser({ width: 1440, height: 1432 });
  const target = await findPageTarget(browser.port);
  cdp = await CdpClient.connect(target.webSocketDebuggerUrl);
  page = new E2EPage(cdp, { outDir });
  await page.init();

  const goHarness = async (query) => {
    await page.navigate(`${base}/tests/qa/r2/harness.html${query}`);
    await page.waitFor('window.__r2 && window.__r2Result && window.__r2Result.ok === true', 25000, `harness ${query}`);
    return page.evaluate('window.__r2Result');
  };
  const buildSave = async (spec) => {
    await page.setViewport(1280, 720, { deviceScaleFactor: 1 });
    await page.navigate(`${base}/tests/qa/r2/harness.html?mode=ready`);
    await page.waitFor('!!(window.__r2 && window.__r2.makeSave)', 15000, 'harness ready');
    return page.evaluateFn((s) => window.__r2.makeSave(s), spec);
  };
  const loadSave = async (spec, settings = DEFAULT_SETTINGS) => {
    const save = await buildSave(spec);
    await page.navigate(`${base}/?e2e=1`);
    await page.waitFor('!!window.__afterheatDebug', 15000, 'debug before save');
    await page.evaluateFn((payload) => {
      localStorage.setItem('zdefence.save.v1', JSON.stringify(payload.save));
      localStorage.setItem('zdefence.meta.v1', JSON.stringify({ bestWave: 0, clears: 0, totalKills: 0, tutorialSeen: true }));
      localStorage.setItem('zdefence.settings.v1', JSON.stringify(payload.settings));
      return true;
    }, { save, settings });
    await page.reload();
    await page.waitFor('!!window.__afterheatDebug', 15000, 'debug after reload');
    await page.waitFor("window.__afterheatDebug.getScreen() === 'title'", 5000, 'title');
    await page.clickSelector('#btn-title-continue');
    await page.waitFor("window.__afterheatDebug.getScreen() === 'playing' && window.__afterheatDebug.getState().phase === 'prep'", 6000, 'prep from save');
    await delay(300);
    return save;
  };

  /* ================= A. Harness sheets & benchmarks ================= */
  await page.setViewport(1440, 1432, { deviceScaleFactor: 1 });
  await goHarness('?mode=detail');
  await page.screenshot('g01-contact-detail-1440', 1440, 1432);
  await page.setViewport(1280, 720, { deviceScaleFactor: 1 });
  await goHarness('?mode=scale');
  await page.screenshot('g02-contact-scale-1280', 1280, 720);
  const contract = await page.evaluate('window.__r2.contractCheck()');
  results.contract = contract;
  check('drawEnemy/drawDefender preserve ctx state (glow null + non-null, NaN inputs)', contract && contract.ok, contract && contract.ok);

  await page.setViewport(1600, 1520, { deviceScaleFactor: 1 });
  await goHarness('?mode=structures');
  await page.screenshot('g03-structures-sheet', 1600, 1520);
  await page.setViewport(1280, 720, { deviceScaleFactor: 1 });
  await goHarness('?mode=deaths&frames=17');
  await page.screenshot('g04-death-convulse-1280', 1280, 720);
  await page.evaluate('window.__r2.renderDeathSheet({ frames: 48, rm: false })');
  await page.nextFrames(2);
  await page.screenshot('g05-death-late-1280', 1280, 720);
  await page.evaluate('window.__r2.renderDeathSheet({ frames: 17, rm: true })');
  await page.nextFrames(2);
  await page.screenshot('g06-death-reduced-1280', 1280, 720);

  const crowd = await goHarness('?mode=crowd69');
  await page.screenshot('g07-crowd69-1280', 1280, 720);
  check('crowd69 scene rendered by real GameRenderer', crowd && crowd.ok && crowd.enemies === 69, crowd);
  const crawl = await goHarness('?mode=crawl');
  await page.screenshot('g08-crawl-trails-1280', 1280, 720);
  check('crawl scene rendered with trails', crawl && crawl.ok, crawl);

  // 80-entity render-call bench (headless relative)
  await page.navigate(`${base}/tests/qa/r2/harness.html?mode=ready`);
  await page.waitFor('!!window.__r2', 15000, 'bench ready');
  const benchCases = [
    { label: '1280x720 dpr1 grain=on', width: 1280, height: 720, dsf: 1, grain: true, enemies: 80 },
    { label: '1280x720 dpr1 grain=off', width: 1280, height: 720, dsf: 1, grain: false, enemies: 80 },
    { label: '1280x720 dpr1 grain=on 0 enemies', width: 1280, height: 720, dsf: 1, grain: true, enemies: 0 },
    { label: '1920x1080 dpr1 grain=on', width: 1920, height: 1080, dsf: 1, grain: true, enemies: 80 },
    { label: '1280x720 dpr2 grain=on', width: 1280, height: 720, dsf: 2, grain: true, enemies: 80 },
  ];
  for (const bc of benchCases) {
    await page.setViewport(bc.width, bc.height, { deviceScaleFactor: bc.dsf });
    await page.nextFrames(2);
    const r = await page.evaluateFn((opts) => window.__r2.runBench(opts), { width: bc.width, height: bc.height, frames: 150, grain: bc.grain, enemies: bc.enemies });
    r.label = bc.label;
    results.bench.push(r);
  }
  // real rAF pacing with 80 infected on 1280x720 (grain on/off) + 1920x1080 + DPR2
  for (const rc of [
    { label: 'raf 1280x720 dpr1 grain=on 80', width: 1280, height: 720, dsf: 1, grain: true },
    { label: 'raf 1280x720 dpr1 grain=off 80', width: 1280, height: 720, dsf: 1, grain: false },
    { label: 'raf 1920x1080 dpr1 grain=on 80', width: 1920, height: 1080, dsf: 1, grain: true },
    { label: 'raf 1280x720 dpr2 grain=on 80', width: 1280, height: 720, dsf: 2, grain: true },
  ]) {
    await page.navigate(`${base}/tests/qa/r2/harness.html?mode=ready`);
    await page.waitFor('!!window.__r2', 15000, 'raf ready');
    await page.setViewport(rc.width, rc.height, { deviceScaleFactor: rc.dsf });
    await page.nextFrames(2);
    const r = await page.evaluateFn((opts) => window.__r2.runRafBench(opts), { width: rc.width, height: rc.height, grain: rc.grain, frames: 210, enemies: 80 });
    r.label = rc.label;
    results.rafBench.push(r);
  }
  for (const b of results.rafBench) console.log(`  ${b.label}: rAF avg=${b.rafAvgMs} p50=${b.rafP50Ms} p95=${b.rafP95Ms} max=${b.rafMaxMs} over25=${b.over25} | render avg=${b.renderAvgMs} p95=${b.renderP95Ms} canvas=${b.canvasPx.join('x')}`);

  /* ================= B. Fresh app: title / prep / base panel / grain off ================= */
  await page.setViewport(1280, 720, { deviceScaleFactor: 1 });
  await page.navigate(`${base}/?e2e=1`);
  await page.waitFor('!!window.__afterheatDebug', 15000, 'debug');
  await page.evaluate("localStorage.clear(); true");
  await page.reload();
  await page.waitFor('!!window.__afterheatDebug', 15000, 'debug2');
  await delay(400);
  await page.screenshot('h01-title-1280', 1280, 720);

  await page.clickSelector('#btn-title-new');
  await page.waitFor("window.__afterheatDebug.getScreen() === 'playing' && window.__afterheatDebug.getState().phase === 'prep'", 5000, 'prep');
  await page.waitVisible('#tutorial-panel');
  await page.clickSelector('#tutorial-panel [data-action="dismiss-tutorial"]');
  await page.waitFor("window.__afterheatDebug.getUi().tutorialVisible === false", 3000, 'tut');
  await delay(300);
  await page.screenshot('h02-prep-fresh-1280', 1280, 720);
  await page.pressKey('5', 'Digit5', 53);
  await page.waitFor('window.__afterheatDebug.getUi().basePanelOpen === true', 2500, 'base panel');
  await delay(250);
  await page.screenshot('h03-basepanel-1280', 1280, 720);
  await page.pressKey('Escape', 'Escape', 27);
  await page.waitFor('window.__afterheatDebug.getUi().basePanelOpen === false', 2000, 'panel closed');
  // grain off via real settings modal (click the visible switch track of the 그레인 row)
  const clickGrainSwitch = async () => {
    const pt = await page.evaluate("(() => { const rows = document.querySelectorAll('#modal-settings .setting-row--toggle'); const r = rows[1].getBoundingClientRect(); return { x: r.left + r.width - 44, y: r.top + r.height / 2 }; })()");
    await page.clickPoint(pt.x, pt.y);
  };
  await page.clickSelector('#btn-settings');
  await page.waitVisible('#modal-settings');
  await clickGrainSwitch();
  await page.clickSelector('#modal-settings .modal__foot [data-action="close-modal"]');
  await page.waitVisible('#modal-settings').catch(() => {});
  await delay(350);
  await page.nextFrames(4);
  await page.screenshot('h04-prep-grain-off-1280', 1280, 720);
  const grainState = await page.evaluate("JSON.parse(localStorage.getItem('zdefence.settings.v1') || '{}')");
  check('settings modal toggled grain=false', grainState && grainState.grain === false, grainState);
  // restore grain for 1920 capture
  await page.clickSelector('#btn-settings');
  await page.waitVisible('#modal-settings');
  await clickGrainSwitch();
  await page.clickSelector('#modal-settings .modal__foot [data-action="close-modal"]');
  await delay(250);
  const grainRestored = await page.evaluate("JSON.parse(localStorage.getItem('zdefence.settings.v1') || '{}')");
  check('settings modal restored grain=true', grainRestored && grainRestored.grain === true, grainRestored);
  await page.screenshot('h05-prep-fresh-1920', 1920, 1080);
  await page.setViewport(1280, 720, { deviceScaleFactor: 1 });

  /* ================= C. Staged prep via valid save: crisis, maxed, selection ================= */
  const prepSpec = {
    levels: { fortify: 3, armory: 3, survivors: 3 }, hp: 42, wave: 12, scrap: 220,
    towers: [['pistol',0,4],['pistol',1,4],['pistol',2,4],['pistol',3,4],['mg',4,4],['mg',5,4],['mg',6,4],['mg',7,4],['grenade',8,4],['grenade',9,4]],
    barricades: [[1,2,1,1],[2,1,1,0.42],[2,3,2,1],[1,6,2,0.48],[2,5,3,1],[1,8,3,0.33],[4,1,4,1],[2,7,4,0.14]],
  };
  await loadSave(prepSpec);
  await page.screenshot('h06-prep-staged-crisis-1280', 1280, 720);
  await page.pressKey('5', 'Digit5', 53);
  await page.waitFor('window.__afterheatDebug.getUi().basePanelOpen === true', 2500, 'base panel staged');
  await delay(250);
  await page.screenshot('h07-basepanel-crisis-1280', 1280, 720);
  await page.pressKey('Escape', 'Escape', 27);
  await page.waitFor('window.__afterheatDebug.getUi().basePanelOpen === false', 2000, 'panel closed staged');
  await page.screenshot('h08-prep-staged-crisis-1920', 1920, 1080);
  await page.setViewport(1280, 720, { deviceScaleFactor: 1 });
  await delay(250);
  await page.nextFrames(3);
  // real click selection: barricade at (2,1), tower pad 0 at (2,2)
  const pBar = await page.evaluate('window.__afterheatDebug.findCellClient({ x: 2, y: 1 })');
  if (pBar) {
    await page.clickPoint(pBar.x, pBar.y);
    await delay(200);
    const sel = await page.evaluate('window.__afterheatDebug.getUi().selected');
    check('real click selected barricade', sel && sel.kind === 'barricade', sel);
    await page.nextFrames(4);
    await page.screenshot('h09-selection-barricade-1280', 1280, 720);
    await page.pressKey('Escape', 'Escape', 27);
  }
  const pTower = await page.evaluate('window.__afterheatDebug.findCellClient({ x: 2, y: 2 })');
  if (pTower) {
    await page.clickPoint(pTower.x, pTower.y);
    await delay(200);
    const sel = await page.evaluate('window.__afterheatDebug.getUi().selected');
    check('real click selected tower', sel && sel.kind === 'tower', sel);
    await page.nextFrames(4);
    await page.screenshot('h10-selection-tower-1280', 1280, 720);
    await page.pressKey('Escape', 'Escape', 27);
  }

  /* ================= C2. Forced breach overlay via save ================= */
  await loadSave({ levels: { fortify: 3, armory: 0, survivors: 0 }, hp: 100, wave: 12, scrap: 100,
    barricades: [[10,8,4,1],[11,7,4,1],[12,6,4,1],[13,6,4,1]] });
  await page.pressKey('1', 'Digit1', 49);
  const hover = await page.evaluate("(() => { const d = window.__afterheatDebug; const vs = d.getValidCells('barricade'); const c = vs.find((v) => v.x === 8 && v.y === 4) || vs[0]; return d.findCellClient(c); })()");
  if (hover) {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: hover.x, y: hover.y, button: 'none', buttons: 0 });
    await delay(350);
    await page.nextFrames(5);
    await page.screenshot('h11-breach-preview-1280', 1280, 720);
  } else check('hover cell found for breach preview', false);
  // invalid hover over the base slab (12,8)
  const inv = await page.evaluate('window.__afterheatDebug.findCellClient({ x: 12, y: 8 })');
  if (inv) {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: inv.x, y: inv.y, button: 'none', buttons: 0 });
    await delay(300);
    await page.nextFrames(5);
    await page.screenshot('h12-invalid-hover-base-1280', 1280, 720);
  }
  await page.pressKey('Escape', 'Escape', 27);

  /* ================= D. Real wave 12 (2x) with crafted Lv4 loadout ================= */
  const waveSpec = {
    levels: { fortify: 3, armory: 3, survivors: 3 }, hp: 160, wave: 12, scrap: 220,
    towers: [['pistol',0,4],['pistol',1,4],['pistol',2,4],['pistol',3,4],['mg',4,4],['mg',5,4],['mg',6,4],['mg',7,4],['grenade',8,4],['grenade',9,4]],
    barricades: [[6,1,4,1],[7,1,4,1],[8,1,4,1],[9,1,4,1],[7,3,4,1],[8,3,4,1],[9,3,4,1],[10,5,4,1]],
  };
  await loadSave(waveSpec);
  await page.pressKey('Enter', 'Enter', 13);
  await page.waitFor("window.__afterheatDebug.getState().phase === 'combat'", 4000, 'wave12 combat');
  await page.pressKey('f', 'KeyF', 70);
  await page.waitFor("window.__afterheatDebug.getUi().speed === 2", 2000, '2x');
  await delay(5000);
  await page.nextFrames(3);
  await page.screenshot('i01-real-wave12-t5s-1280', 1280, 720);
  const st1 = await page.evaluate("(() => { const st = window.__afterheatDebug.getState(); return { phase: st.phase, enemies: st.enemies.length, heatZones: st.heatZones.length, proj: st.projectiles.length, baseHp: st.base.hp, wave: st.wave }; })()");
  results.notes.wave12_t5 = st1;
  // flare targeting over live crowd (hotkeys are blocked while paused since R4 FB-03; capture live)
  await page.pressKey('q', 'KeyQ', 81);
  await page.waitFor("window.__afterheatDebug.getUi().activeAbility === 'flare'", 2000, 'flare active');
  const fp = await page.evaluate('window.__afterheatDebug.findCellClient({ x: 5, y: 4 })');
  if (fp) {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: fp.x, y: fp.y, button: 'none', buttons: 0 });
    await delay(90);
    await page.nextFrames(2);
    await page.screenshot('i02-flare-targeting-crowd-1280', 1280, 720);
  }
  await page.pressKey('Escape', 'Escape', 27);
  await page.waitFor("window.__afterheatDebug.getUi().activeAbility === null", 2000, 'flare cancelled');
  await delay(3000);
  await page.nextFrames(3);
  await page.screenshot('i03-real-wave12-t8s-1280', 1280, 720);
  const st2 = await page.evaluate("(() => { const st = window.__afterheatDebug.getState(); return { phase: st.phase, enemies: st.enemies.length, heatZones: st.heatZones.length, baseHp: st.base.hp }; })()");
  results.notes.wave12_t8 = st2;
  await delay(3000);
  await page.nextFrames(3);
  const st3 = await page.evaluate("(() => { const st = window.__afterheatDebug.getState(); return { phase: st.phase, enemies: st.enemies.length, baseHp: st.base.hp }; })()");
  results.notes.wave12_t11 = st3;
  await page.screenshot('i04-real-wave12-t11s-1280', 1280, 720);

  // 1920x1080 wave 12 capture
  const save1920 = await buildSave(waveSpec);
  await page.setViewport(1920, 1080, { deviceScaleFactor: 1 });
  await page.navigate(`${base}/?e2e=1`);
  await page.waitFor('!!window.__afterheatDebug', 15000, 'debug 1080');
  await page.evaluateFn((payload) => {
    localStorage.setItem('zdefence.save.v1', JSON.stringify(payload.save));
    localStorage.setItem('zdefence.meta.v1', JSON.stringify({ bestWave: 0, clears: 0, totalKills: 0, tutorialSeen: true }));
    localStorage.setItem('zdefence.settings.v1', JSON.stringify(payload.settings));
    return true;
  }, { save: save1920, settings: DEFAULT_SETTINGS });
  await page.reload();
  await page.waitFor('!!window.__afterheatDebug', 15000, 'debug 1080b');
  await page.waitFor("window.__afterheatDebug.getScreen() === 'title'", 5000, 'title 1080');
  await page.clickSelector('#btn-title-continue');
  await page.waitFor("window.__afterheatDebug.getScreen() === 'playing' && window.__afterheatDebug.getState().phase === 'prep'", 6000, 'prep 1080');
  await delay(300);
  await page.pressKey('Enter', 'Enter', 13);
  await page.waitFor("window.__afterheatDebug.getState().phase === 'combat'", 4000, 'combat 1080');
  await page.pressKey('f', 'KeyF', 70);
  await delay(5000);
  await page.nextFrames(3);
  await page.screenshot('i05-real-wave12-t5s-1920', 1920, 1080);
  const backing1920 = await page.evaluate('(() => { const c = document.getElementById("game-canvas"); return { cw: c.width, ch: c.height, dpr: devicePixelRatio, iw: innerWidth, ih: innerHeight }; })()');
  check('1920x1080 canvas backing store', backing1920.cw === 1920 && backing1920.ch === 1080 && backing1920.iw === 1920 && backing1920.ih === 1080, backing1920);
  await page.setViewport(1280, 720, { deviceScaleFactor: 2 });
  await page.nextFrames(5);
  await delay(250);
  const dpr2 = await page.evaluate('(() => { const c = document.getElementById("game-canvas"); return { cw: c.width, ch: c.height, dpr: devicePixelRatio, iw: innerWidth, ih: innerHeight }; })()');
  check('DPR2 backing store clamped to 2560x1440', dpr2.cw === 2560 && dpr2.ch === 1440 && dpr2.dpr === 2, dpr2);
  await page.screenshot('i06-wave12-dpr2-1280', 1280, 720);

  results.consoleErrors = page.errors.slice();
  check('zero console errors / exceptions during round-2 browser run', page.errors.length === 0, page.errors.slice(0, 5));
  results.shots = page.screenshots.map((s) => ({ name: s.name, bytes: s.bytes, width: s.width, height: s.height }));
  results.finishedAt = new Date().toISOString();
  fs.writeFileSync(path.join(outDir, 'r2r2-results.json'), JSON.stringify(results, null, 2));
  console.log('wave12 t5:', safeJson(st1), 't8:', safeJson(st2), 't11:', safeJson(st3));
  for (const b of results.bench) console.log(`  bench ${b.label}: avg=${b.avgMs} p50=${b.p50Ms} p95=${b.p95Ms}`);
  console.log(`shots=${results.shots.length} failed=${results.checks.filter((c) => !c.ok).length} out=${outDir}`);
  exitCode = results.checks.some((c) => !c.ok) ? 1 : 0;
} catch (err) {
  console.error('round2 verify FAILED:', err && err.stack ? err.stack : err);
  if (page && page.errors && page.errors.length) console.error('console errors:', safeJson(page.errors.slice(0, 6), 1200));
  try { fs.writeFileSync(path.join(outDir, 'r2r2-results.json'), JSON.stringify({ ...results, error: String(err), consoleErrors: page ? page.errors : [] }, null, 2)); } catch { /* ignore */ }
  exitCode = 1;
} finally {
  try { cdp?.close(); } catch { /* ignore */ }
  try { if (browser) { killProcessTree(browser.proc); await removeDirBestEffort(browser.profileDir); } } catch { /* ignore */ }
  try { if (vite) killProcessTree(vite.proc); } catch { /* ignore */ }
  process.exit(exitCode);
}
