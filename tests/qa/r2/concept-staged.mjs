#!/usr/bin/env node
/** R2 concept staged defense probe: full Lv4 towers + T4 barricades loaded through a valid crafted save (real app). */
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
const results = { shots: [], checks: [], raf: {}, consoleErrors: [] };
let vite = null, browser = null, cdp = null, page = null, exitCode = 1;
const probeBlocks = `(() => {
  const rect = (el) => { const r = el.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)]; };
  const blocks = Array.from(document.querySelectorAll('.telemetry__block')).map((b) => { const cs = getComputedStyle(b); return { cls: b.className.replace('telemetry__block ', ''), display: cs.display, pe: cs.pointerEvents, rect: rect(b), visible: cs.display !== 'none' && cs.visibility !== 'hidden' && +cs.opacity > 0.01 && b.getBoundingClientRect().width > 1 }; });
  const top = document.querySelector('#topbar'), dock = document.querySelector('#dock'), tm = document.querySelector('.telemetry');
  const base = window.__afterheatDebug && window.__afterheatDebug.findCellClient ? window.__afterheatDebug.findCellClient({ x: 13, y: 9 }) : null;
  return { blocks, topbar: top ? rect(top) : null, dock: dock ? rect(dock) : null, telemetryPe: tm ? getComputedStyle(tm).pointerEvents : null, base, iw: innerWidth, ih: innerHeight };
})()`;
const rafSample = (ms) => `new Promise((resolve) => { const dts = []; let last = 0; const t0 = performance.now(); function tick(now) { if (last > 0) dts.push(now - last); last = now; if (now - t0 < ${ms}) requestAnimationFrame(tick); else { dts.shift(); const s = dts.slice().sort((a,b)=>a-b); const avg = dts.reduce((a,b)=>a+b,0)/dts.length; resolve({ frames: dts.length, avgMs: +avg.toFixed(2), p95Ms: +s[Math.floor(s.length*0.95)].toFixed(2), maxMs: +s[s.length-1].toFixed(2), over25: dts.filter(v=>v>25).length }); } } requestAnimationFrame(tick); })`;
try {
  const port = await getFreePort();
  const viteBin = path.join(repoRoot, 'node_modules', 'vite', 'bin', 'vite.js');
  vite = spawn(process.execPath, [viteBin, '--host', '127.0.0.1', '--port', String(port), '--strictPort', '--logLevel', 'error'], { cwd: repoRoot, stdio: 'ignore', windowsHide: true });
  const deadline = Date.now() + 30000;
  let ready = false;
  while (Date.now() < deadline) { try { const r = await fetch(`http://127.0.0.1:${port}/?e2e=1`, { signal: AbortSignal.timeout(1500) }); if (r.ok) { ready = true; break; } } catch { /* retry */ } await delay(150); }
  if (!ready) throw new Error('vite not ready');
  const base = `http://127.0.0.1:${port}`;
  browser = await launchBrowser({ width: 1280, height: 720 });
  const target = await findPageTarget(browser.port);
  cdp = await CdpClient.connect(target.webSocketDebuggerUrl);
  page = new E2EPage(cdp, { outDir });
  await page.init();
  await page.setViewport(1280, 720, { deviceScaleFactor: 1 });
  await page.navigate(`${base}/tests/qa/r2/harness.html?mode=ready`);
  await page.waitFor('!!(window.__r2 && window.__r2.makeSave)', 15000, 'harness ready');
  const spec = {
    levels: { fortify: 3, armory: 3, survivors: 3 }, hp: 42, wave: 12, scrap: 220,
    towers: [['pistol',0,4],['pistol',1,4],['pistol',2,4],['pistol',3,4],['mg',4,4],['mg',5,4],['mg',6,4],['mg',7,4],['grenade',8,4],['grenade',9,4]],
    barricades: [[6,1,4,1],[7,1,4,1],[8,1,4,1],[9,1,4,1],[7,3,4,1],[8,3,4,1],[9,3,4,1],[10,5,4,1]],
  };
  const save = await page.evaluateFn((s) => window.__r2.makeSave(s), spec);
  await page.navigate(`${base}/?e2e=1`);
  await page.waitFor('!!window.__afterheatDebug', 15000, 'debug');
  await page.evaluateFn((payload) => {
    localStorage.clear();
    localStorage.setItem('zdefence.save.v1', JSON.stringify(payload.save));
    localStorage.setItem('zdefence.meta.v1', JSON.stringify({ bestWave: 0, clears: 0, totalKills: 0, tutorialSeen: true }));
    localStorage.setItem('zdefence.settings.v1', JSON.stringify({ volume: 0.7, muted: false, grain: true, shake: true, reducedMotion: false }));
    return true;
  }, { save });
  await page.reload();
  await page.waitFor('!!window.__afterheatDebug', 15000, 'debug2');
  await page.waitFor("window.__afterheatDebug.getScreen() === 'title'", 5000, 'title');
  await page.clickSelector('#btn-title-continue');
  await page.waitFor("window.__afterheatDebug.getScreen() === 'playing' && window.__afterheatDebug.getState().phase === 'prep'", 6000, 'prep');
  await delay(450);
  await page.screenshot('p01-staged-prep-1280x720', 1280, 720);
  const tm1280 = await page.evaluate(probeBlocks);
  results.telemetry1280 = tm1280;
  results.checks.push({ name: 'FB-34 1280 prep: all 6 telemetry blocks visible (regression)', ok: tm1280.blocks.filter((b) => b.visible).length === 6, detail: tm1280.blocks.map((b) => [b.cls, b.visible]) });
  await page.screenshot('p02-staged-prep-1920x1080', 1920, 1080);
  await page.screenshot('p03-staged-prep-1024x768', 1024, 768);
  const tm1024 = await page.evaluate(probeBlocks);
  results.telemetry1024 = tm1024;
  const hiddenMid = tm1024.blocks.filter((b) => b.cls === 'telemetry__block--lm' || b.cls === 'telemetry__block--rm').every((b) => b.display === 'none');
  const visBlocks = tm1024.blocks.filter((b) => b.visible);
  const hitsBase = (b) => tm1024.base && b.rect[0] <= tm1024.base.x && tm1024.base.x <= b.rect[0] + b.rect[2] && b.rect[1] <= tm1024.base.y && tm1024.base.y <= b.rect[1] + b.rect[3];
  const intersects = (a, b) => a[0] < b[0] + b[2] && a[0] + a[2] > b[0] && a[1] < b[1] + b[3] && a[1] + a[3] > b[1];
  const hitsHud = (b) => (tm1024.topbar && intersects(b.rect, tm1024.topbar)) || (tm1024.dock && intersects(b.rect, tm1024.dock));
  results.checks.push({ name: 'FB-34 1024x768 prep: lm/rm hidden, telemetry pointer-events none, no base/HUD overlap', ok: hiddenMid && tm1024.telemetryPe === 'none' && visBlocks.every((b) => b.pe === 'none' && !hitsBase(b) && !hitsHud(b)), detail: { hiddenMid, vis: visBlocks.map((b) => [b.cls, b.rect]), base: tm1024.base, telemetryPe: tm1024.telemetryPe } });
  await page.setViewport(1280, 720, { deviceScaleFactor: 1 });
  await page.nextFrames(3);
  // real click select a tower (pad 0 at 2,2) and a barricade (6,1)
  const clickCell = async (cell) => { const p = await page.evaluateFn((c) => window.__afterheatDebug.findCellClient(c), cell); if (!p) return null; await page.clickPoint(p.x, p.y); await delay(250); return page.evaluate('window.__afterheatDebug.getUi().selected'); };
  const selT = await clickCell({ x: 2, y: 2 });
  results.checks.push({ name: 'tower click selected', ok: !!selT && selT.kind === 'tower', detail: selT });
  await page.nextFrames(4);
  await page.screenshot('p04-staged-selection-card-1280x720', 1280, 720);
  await page.pressKey('Escape', 'Escape', 27);
  const selB = await clickCell({ x: 6, y: 1 });
  results.checks.push({ name: 'barricade click selected', ok: !!selB && selB.kind === 'barricade', detail: selB });
  await page.pressKey('Escape', 'Escape', 27);
  await delay(150);
  // combat wave 12 with full defense
  await page.pressKey('Enter', 'Enter', 13);
  await page.waitFor("window.__afterheatDebug.getState().phase === 'combat'", 4000, 'combat');
  await delay(4500);
  await page.screenshot('p05-staged-wave12-1280x720', 1280, 720);
  const st1 = await page.evaluate("(() => { const st = window.__afterheatDebug.getState(); return { enemies: st.enemies.length, phase: st.phase, baseHp: st.base.hp, total: st.waveRuntime && st.waveRuntime.total }; })()");
  results.raf.wave12Full = await page.evaluate(rafSample(3000));
  await delay(2500);
  await page.screenshot('p06-staged-wave12-mid-1280x720', 1280, 720);
  const st2 = await page.evaluate("(() => { const st = window.__afterheatDebug.getState(); return { enemies: st.enemies.length, phase: st.phase, baseHp: st.base.hp }; })()");
  if (st2.phase === 'combat') {
    await page.screenshot('p07-staged-wave12-1024x768', 1024, 768);
    const tmC1024 = await page.evaluate(probeBlocks);
    results.telemetryCombat1024 = tmC1024;
    const visC = tmC1024.blocks.filter((b) => b.visible);
    const hiddenMidC = tmC1024.blocks.filter((b) => b.cls === 'telemetry__block--lm' || b.cls === 'telemetry__block--rm').every((b) => b.display === 'none');
    const hitsBaseC = (b) => tmC1024.base && b.rect[0] <= tmC1024.base.x && tmC1024.base.x <= b.rect[0] + b.rect[2] && b.rect[1] <= tmC1024.base.y && tmC1024.base.y <= b.rect[1] + b.rect[3];
    results.checks.push({ name: 'FB-34 1024x768 combat: lm/rm hidden, no telemetry over base', ok: hiddenMidC && visC.every((b) => !hitsBaseC(b)), detail: { vis: visC.map((b) => [b.cls, b.rect]), base: tmC1024.base } });
    await page.screenshot('p08-staged-wave12-1920x1080', 1920, 1080);
  }
  results.states = { st1, st2 };
  results.consoleErrors = page.errors.slice();
  results.shots = page.screenshots.map((s) => ({ name: s.name, bytes: s.bytes, width: s.width, height: s.height }));
  fs.writeFileSync(path.join(outDir, 'concept-staged.json'), JSON.stringify(results, null, 2));
  console.log('states', safeJson(results.states), 'raf', safeJson(results.raf), 'checks', safeJson(results.checks), 'errors', page.errors.length, 'shots', results.shots.length);
  exitCode = page.errors.length || results.checks.some((c) => !c.ok) ? 1 : 0;
} catch (err) {
  console.error('concept-staged failed:', err && err.stack ? err.stack : err);
  if (page && page.errors.length) console.error('console errors:', safeJson(page.errors.slice(0, 5), 800));
} finally {
  try { cdp?.close(); } catch { /* ignore */ }
  try { if (browser) { killProcessTree(browser.proc); await removeDirBestEffort(browser.profileDir); } } catch { /* ignore */ }
  try { if (vite) killProcessTree(vite.proc); } catch { /* ignore */ }
  process.exit(exitCode);
}
