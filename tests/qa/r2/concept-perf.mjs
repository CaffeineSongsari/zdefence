#!/usr/bin/env node
/**
 * R2 round-2 focused performance probe (FB-37): repeated rAF / render-call
 * benchmarks of the real GameRenderer in the harness at 1280 DPR1 (grain on/off,
 * reducedMotion), 1920 DPR1 and 1280 DPR2 with 80 enemies. Records 3 passes per
 * case and writes raw + median/best summaries to <outDir>/concept-perf.json.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CdpClient, E2EPage, delay, findPageTarget, getFreePort, killProcessTree, launchBrowser, removeDirBestEffort } from '../../e2e/cdp.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..', '..');
const outDir = process.env.R2_OUT ? path.resolve(process.env.R2_OUT) : path.join(os.tmpdir(), 'afterheat-r2-concept-r2b');
fs.mkdirSync(outDir, { recursive: true });
const PASSES = Number(process.env.R2_PERF_PASSES || 3);
const results = { generatedAt: new Date().toISOString(), passes: PASSES, cases: [], runs: [] };
let vite = null, browser = null, cdp = null, page = null, exitCode = 1;
const median = (arr) => { const s = arr.slice().sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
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
  await page.navigate(`${base}/tests/qa/r2/harness.html?mode=ready`);
  await page.waitFor('!!(window.__r2 && window.__r2.runRafBench)', 15000, 'harness ready');
  const cases = [
    { label: 'raf80 1280 dpr1 grain=on', width: 1280, height: 720, dsf: 1, grain: true, rm: false },
    { label: 'raf80 1280 dpr1 grain=off', width: 1280, height: 720, dsf: 1, grain: false, rm: false },
    { label: 'raf80 1280 dpr1 reducedMotion', width: 1280, height: 720, dsf: 1, grain: true, rm: true },
    { label: 'raf80 1920 dpr1 grain=on', width: 1920, height: 1080, dsf: 1, grain: true, rm: false },
    { label: 'raf80 1280 dpr2 grain=on', width: 1280, height: 720, dsf: 2, grain: true, rm: false },
  ];
  for (const c of cases) {
    await page.setViewport(c.width, c.height, { deviceScaleFactor: c.dsf });
    await page.nextFrames(2);
    const runs = [];
    for (let p = 0; p < PASSES; p++) {
      const r = await page.evaluateFn((opts) => window.__r2.runRafBench(opts), { width: c.width, height: c.height, grain: c.grain, reducedMotion: c.rm, frames: 210, enemies: 80 });
      runs.push(r);
      results.runs.push({ label: c.label, pass: p + 1, ...r });
      console.log(`${c.label} #${p + 1}: rAF avg=${r.rafAvgMs} p95=${r.rafP95Ms} over25=${r.over25}/${r.frames} | render avg=${r.renderAvgMs} p95=${r.renderP95Ms} canvas=${r.canvasPx.join('x')}`);
    }
    results.cases.push({
      label: c.label,
      runs: runs.length,
      rafAvgMsMedian: median(runs.map((r) => r.rafAvgMs)),
      rafP95MsMedian: median(runs.map((r) => r.rafP95Ms)),
      rafP95MsBest: Math.min(...runs.map((r) => r.rafP95Ms)),
      over25Total: runs.reduce((s, r) => s + r.over25, 0),
      framesTotal: runs.reduce((s, r) => s + r.frames, 0),
      over25PctWorst: +Math.max(...runs.map((r) => (100 * r.over25) / Math.max(1, r.frames))).toFixed(2),
      renderAvgMsMedian: median(runs.map((r) => r.renderAvgMs)),
      renderP95MsMedian: median(runs.map((r) => r.renderP95Ms)),
    });
  }
  results.consoleErrors = page.errors.slice();
  fs.writeFileSync(path.join(outDir, 'concept-perf.json'), JSON.stringify(results, null, 2));
  console.log('summary', JSON.stringify(results.cases.map((c) => [c.label, c.rafAvgMsMedian, c.rafP95MsMedian, c.over25PctWorst, c.renderAvgMsMedian, c.renderP95MsMedian])));
  exitCode = page.errors.length ? 1 : 0;
} catch (err) {
  console.error('concept-perf failed:', err && err.stack ? err.stack : err);
  process.exitCode = 1;
} finally {
  try { cdp?.close(); } catch { /* ignore */ }
  try { if (browser) { killProcessTree(browser.proc); await removeDirBestEffort(browser.profileDir); } } catch { /* ignore */ }
  try { if (vite) killProcessTree(vite.proc); } catch { /* ignore */ }
  process.exit(exitCode);
}
