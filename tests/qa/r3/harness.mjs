/**
 * R3 independent QA harness — starts the current source through Vite dev server
 * (read-only for product code) and drives headless Chrome over CDP.
 * Reuses the dependency-free helpers in tests/e2e/cdp.mjs.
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
} from '../../e2e/cdp.mjs';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

export async function startDevServer({ root = REPO_ROOT } = {}) {
  const port = await getFreePort();
  const viteBin = path.join(root, 'node_modules', 'vite', 'bin', 'vite.js');
  if (!fs.existsSync(viteBin)) throw new Error(`Vite not found: ${viteBin}`);
  const configFile = path.join(root, 'tests', 'qa', 'r3', 'vite.qa.config.mjs');
  const proc = spawn(
    process.execPath,
    [viteBin, '--config', configFile, '--host', '127.0.0.1', '--port', String(port), '--strictPort', '--clearScreen', 'false'],
    { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  let output = '';
  proc.stdout.on('data', (c) => { output = (output + String(c)).slice(-6000); });
  proc.stderr.on('data', (c) => { output = (output + String(c)).slice(-6000); });
  const url = `http://127.0.0.1:${port}/`;
  const deadline = Date.now() + 25000;
  let ready = false;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) throw new Error(`vite dev exited early (${proc.exitCode})\n${output}`);
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1500) });
      if (res.ok) { ready = true; break; }
    } catch { /* retry */ }
    await delay(120);
  }
  if (!ready) {
    killProcessTree(proc);
    throw new Error(`vite dev not ready at ${url}\n${output}`);
  }
  return { proc, url, port, output: () => output };
}

/** Thin wrapper around E2EPage adding R3-specific input/DOM helpers. */
export class R3Page extends E2EPage {
  constructor(cdp, opts) {
    super(cdp, opts);
    this.rawKeyLog = [];
  }

  /** Dispatch a real key event without blurring the focused element first. */
  async key(key, code, vk, { shift = false, ctrl = false, meta = false, alt = false, repeat = false, hold = 25 } = {}) {
    let modifiers = 0;
    if (alt) modifiers |= 1;
    if (ctrl) modifiers |= 2;
    if (meta) modifiers |= 4;
    if (shift) modifiers |= 8;
    const base = {
      key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers, autoRepeat: repeat,
    };
    const before = await this.evaluate(`(() => {
      const a = document.activeElement;
      return a ? { id: a.id || '', tag: a.tagName, cls: typeof a.className === 'string' ? a.className : '' } : null;
    })()`);
    const text = key === 'Enter' ? '\r' : undefined;
    const down = text
      ? { type: 'keyDown', ...base, text, unmodifiedText: text }
      : { type: 'rawKeyDown', ...base };
    await this.cdp.send('Input.dispatchKeyEvent', down);
    await delay(hold);
    await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    await this.nextFrames(2);
    return before;
  }

  async tab({ shift = false } = {}) {
    return this.key('Tab', 'Tab', 9, { shift });
  }

  async enter(opts = {}) { return this.key('Enter', 'Enter', 13, opts); }
  async space(opts = {}) { return this.key(' ', 'Space', 32, opts); }
  async esc(opts = {}) { return this.key('Escape', 'Escape', 27, opts); }
  async fkey(opts = {}) { return this.key('f', 'KeyF', 70, opts); }
  async qkey(opts = {}) { return this.key('q', 'KeyQ', 81, opts); }
  async ekey(opts = {}) { return this.key('e', 'KeyE', 69, opts); }
  async digit(n, opts = {}) { return this.key(String(n), `Digit${n}`, 48 + n, opts); }

  async active() {
    return this.evaluate(`(() => {
      const a = document.activeElement;
      if (!a) return null;
      const r = a.getBoundingClientRect();
      const dialog = a.closest('.modal, .end-overlay');
      return {
        tag: a.tagName, id: a.id || '', cls: typeof a.className === 'string' ? a.className : '',
        text: (a.getAttribute('aria-label') || a.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 70),
        inModal: !!a.closest('#modal-layer'), inModalDialog: !!a.closest('.modal'), inEnd: !!a.closest('#end-overlay'),
        visible: r.width > 0 && r.height > 0 && getComputedStyle(a).visibility !== 'hidden',
      };
    })()`);
  }

  async rect(selector) {
    return this.evaluateFn((sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return {
        x: +r.left.toFixed(1), y: +r.top.toFixed(1), w: +r.width.toFixed(1), h: +r.height.toFixed(1),
        right: +r.right.toFixed(1), bottom: +r.bottom.toFixed(1),
        display: cs.display, visibility: cs.visibility, opacity: +cs.opacity,
      };
    }, selector);
  }

  async clickCenter(selector, button = 'left', offsetX = 0, offsetY = 0) {
    const r = await this.rect(selector);
    if (!r || r.w <= 0 || r.h <= 0) throw new Error(`clickCenter: not visible ${selector} ${safeJson(r)}`);
    await this.clickPoint(r.x + r.w / 2 + offsetX, r.y + r.h / 2 + offsetY, button);
  }

  async hoverPoint(x, y) {
    await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
    await delay(40);
    await this.nextFrames(2);
  }

  async touchTap(x, y) {
    const touch = { x, y, radiusX: 8, radiusY: 8, force: 1, id: 1 };
    await this.cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [touch] });
    await delay(35);
    await this.cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await this.nextFrames(3);
  }

  async waitForBoot() {
    await this.waitFor(
      `!!(window.__afterheatDebug && window.__afterheatDebug.getState && window.__afterheatDebug.getUi)`,
      25000,
      'debug API',
    );
    await this.waitFor(`window.__afterheatDebug.getScreen() === 'title'`, 10000, 'title screen');
    await this.waitVisible('#title-screen', 6000);
    await this.nextFrames(3);
  }
}

export async function launchR3({ width = 1280, height = 720, outDir } = {}) {
  const browser = await launchBrowser({ width, height });
  let cdp = null;
  let page = null;
  try {
    const target = await findPageTarget(browser.port);
    cdp = await CdpClient.connect(target.webSocketDebuggerUrl);
    page = new R3Page(cdp, { outDir });
    await page.init();
    await page.setViewport(width, height);
    return { browser, cdp, page };
  } catch (err) {
    if (cdp) cdp.close();
    killProcessTree(browser.proc);
    await removeDirBestEffort(browser.profileDir);
    throw err;
  }
}

export async function closeR3({ browser, cdp, page, server, outDir, keepOut = false } = {}) {
  try { cdp?.close(); } catch { /* ignore */ }
  if (browser) {
    killProcessTree(browser.proc);
    await removeDirBestEffort(browser.profileDir);
  }
  if (server) killProcessTree(server.proc);
  if (outDir && !keepOut && outDir.startsWith(os.tmpdir())) await removeDirBestEffort(outDir);
}

export async function freshPage(browser, { width = 1280, height = 720, outDir, url }) {
  const target = await findPageTarget(browser.port);
  const cdp = await CdpClient.connect(target.webSocketDebuggerUrl);
  const page = new R3Page(cdp, { outDir });
  await page.init();
  await page.setViewport(width, height);
  await page.navigate(url);
  await page.waitForBoot();
  return { cdp, page };
}
