/**
 * Dependency-free Chrome DevTools Protocol (CDP) helpers for the AFTERHEAT E2E harness.
 *
 * Uses only Node 24 built-ins: global fetch, global WebSocket and node:* modules.
 * No npm packages are required.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function safeJson(value, max = 700) {
  let text;
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value);
  } catch {
    text = String(value);
  }
  if (text === undefined) text = String(value);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** Ask the OS for a currently free TCP port on 127.0.0.1. */
export function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

/** Resolve the browser executable (CHROME_PATH override, then Chrome, then Edge). */
export function resolveBrowserPath() {
  const override = process.env.CHROME_PATH;
  if (override && override.trim()) {
    const p = override.trim().replace(/^"|"$/g, '');
    if (!fs.existsSync(p)) {
      throw new Error(`CHROME_PATH is set but does not exist: ${p}`);
    }
    return { path: p, source: 'CHROME_PATH' };
  }
  const candidates = [
    ['Chrome', 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'],
    ['Chrome (x86)', 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'],
    ['Edge', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'],
    ['Edge', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'],
  ];
  for (const [source, p] of candidates) {
    if (fs.existsSync(p)) return { path: p, source };
  }
  throw new Error(
    'No Chromium browser found. Install Chrome/Edge or set CHROME_PATH to a Chromium-based executable.',
  );
}

export function killProcessTree(proc) {
  if (!proc || !proc.pid) return;
  if (proc.exitCode !== null) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch {
      // best effort
    }
  }
  try {
    proc.kill();
  } catch {
    // best effort
  }
}

export async function removeDirBestEffort(dir) {
  for (let attempt = 0; attempt < 15; attempt += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
      return !fs.existsSync(dir);
    } catch {
      await delay(200);
    }
  }
  return !fs.existsSync(dir);
}

async function fetchJson(url, timeoutMs = 1500) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

/**
 * Launch a headless Chromium browser with remote debugging on a free port.
 * Returns a handle; call killProcessTree(handle.proc) + removeDirBestEffort(handle.profileDir) on exit.
 */
export async function launchBrowser({ width = 1280, height = 720 } = {}) {
  const browser = resolveBrowserPath();
  const port = await getFreePort();
  const profileDir = path.join(
    os.tmpdir(),
    `afterheat-e2e-profile-${Date.now()}-${process.pid}-${Math.floor(Math.random() * 1e6)}`,
  );
  fs.mkdirSync(profileDir, { recursive: true });

  const args = [
    '--headless=new',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    '--hide-scrollbars',
    `--window-size=${width},${height}`,
    '--remote-allow-origins=*',
    '--mute-audio',
    '--disable-component-update',
    '--disable-sync',
    '--disable-default-apps',
    '--disable-popup-blocking',
    '--disable-features=Translate,MediaRouter',
    'about:blank',
  ];

  const proc = spawn(browser.path, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  let stderrTail = '';
  let exitInfo = null;
  proc.stderr?.on('data', (chunk) => {
    stderrTail = (stderrTail + String(chunk)).slice(-6000);
  });
  proc.on('error', (err) => {
    stderrTail += `\n[spawn error] ${err.message}`;
  });
  proc.on('exit', (code, signal) => {
    exitInfo = { code, signal };
  });

  const handle = {
    proc,
    port,
    profileDir,
    browser,
    width,
    height,
    stderrTail: () => stderrTail,
  };

  const deadline = Date.now() + 20000;
  let version = null;
  while (Date.now() < deadline) {
    if (exitInfo) {
      throw new Error(
        `Browser exited before DevTools was ready (${safeJson(exitInfo)}). stderr: ${stderrTail.slice(-1500)}`,
      );
    }
    version = await fetchJson(`http://127.0.0.1:${port}/json/version`, 1500);
    if (version && version.webSocketDebuggerUrl) break;
    await delay(120);
  }
  if (!version || !version.webSocketDebuggerUrl) {
    killProcessTree(proc);
    await removeDirBestEffort(profileDir);
    throw new Error(
      `Timed out waiting for browser DevTools on port ${port}. stderr: ${stderrTail.slice(-1500)}`,
    );
  }
  handle.version = version;
  return handle;
}

/** Locate the initial page target in /json/list (creates one if the browser has none). */
export async function findPageTarget(port, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let triedCreate = false;
  for (;;) {
    const list = await fetchJson(`http://127.0.0.1:${port}/json/list`, 1500);
    if (Array.isArray(list)) {
      const page = list.find((t) => t && t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) return page;
    }
    if (!triedCreate && Date.now() > deadline - timeoutMs / 2) {
      triedCreate = true;
      try {
        const res = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, {
          method: 'PUT',
          signal: AbortSignal.timeout(1500),
        });
        if (res.ok) {
          const target = await res.json();
          if (target && target.webSocketDebuggerUrl) return target;
        }
      } catch {
        // retry below
      }
    }
    if (Date.now() >= deadline) break;
    await delay(120);
  }
  throw new Error(`No page target found on DevTools port ${port}`);
}

/** Minimal CDP client over the global WebSocket. */
export class CdpClient {
  constructor(wsUrl) {
    this._nextId = 1;
    this._pending = new Map();
    this._listeners = new Map();
    this._closed = false;
    this._ws = new WebSocket(wsUrl);
    this._opened = new Promise((resolve, reject) => {
      this._ws.addEventListener('open', () => resolve(), { once: true });
      this._ws.addEventListener(
        'error',
        () => reject(new Error(`CDP WebSocket connection failed: ${wsUrl}`)),
        { once: true },
      );
    });
    this._ws.addEventListener('message', (event) => this._onMessage(event.data));
    this._ws.addEventListener('close', () => {
      this._closed = true;
      for (const pending of this._pending.values()) {
        pending.reject(new Error(`CDP connection closed while waiting for ${pending.method}`));
      }
      this._pending.clear();
    });
  }

  static async connect(wsUrl) {
    const client = new CdpClient(wsUrl);
    await client._opened;
    return client;
  }

  send(method, params = {}, timeoutMs = 30000) {
    if (this._closed) {
      return Promise.reject(new Error(`CDP connection closed; cannot send ${method}`));
    }
    const id = this._nextId;
    this._nextId += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this._pending.delete(id)) {
          reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
      this._pending.set(id, {
        method,
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      try {
        this._ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this._pending.delete(id);
        reject(err);
      }
    });
  }

  on(method, listener) {
    let set = this._listeners.get(method);
    if (!set) {
      set = new Set();
      this._listeners.set(method, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
    };
  }

  _onMessage(data) {
    let msg;
    try {
      const text = typeof data === 'string' ? data : Buffer.from(data).toString('utf8');
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (msg.id !== undefined && msg.id !== null) {
      const pending = this._pending.get(msg.id);
      if (!pending) return;
      this._pending.delete(msg.id);
      if (msg.error) {
        pending.reject(
          new Error(`CDP ${pending.method} failed: ${msg.error.message || JSON.stringify(msg.error)}`),
        );
      } else {
        pending.resolve(msg.result ?? {});
      }
      return;
    }
    if (msg.method) {
      const set = this._listeners.get(msg.method);
      if (set) {
        for (const listener of [...set]) {
          try {
            listener(msg.params ?? {});
          } catch (err) {
            console.error(`[cdp] listener for ${msg.method} failed:`, err);
          }
        }
      }
    }
  }

  close() {
    this._closed = true;
    try {
      this._ws.close();
    } catch {
      // ignore
    }
  }
}

function formatRemoteObject(arg) {
  if (!arg || typeof arg !== 'object') return String(arg ?? '');
  if (arg.type === 'string') return String(arg.value);
  if ('value' in arg && arg.value !== undefined) {
    try {
      return typeof arg.value === 'object' ? JSON.stringify(arg.value) : String(arg.value);
    } catch {
      return String(arg.value);
    }
  }
  if (arg.unserializableValue !== undefined) return String(arg.unserializableValue);
  if (arg.description !== undefined) return String(arg.description);
  return arg.type || '';
}

function pngDimensions(buf) {
  const signature = '89504e470d0a1a0a';
  if (buf.length >= 24 && buf.subarray(0, 8).toString('hex') === signature) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  return { width: 0, height: 0 };
}

const FAVICON_RE = /favicon\.ico/i;

/**
 * High level page driver: evaluate, waitFor, real CDP mouse/keyboard input,
 * viewport emulation and PNG screenshots, plus console-error collection.
 */
export class E2EPage {
  constructor(cdp, { outDir }) {
    this.cdp = cdp;
    this.outDir = outDir;
    this.errors = [];
    this.ignoredLogs = [];
    this.screenshots = [];
    this.viewport = { width: 0, height: 0 };
    this._attachCollectors();
  }

  _attachCollectors() {
    // 1) console.error(...) calls
    this.cdp.on('Runtime.consoleAPICalled', (params) => {
      if (params.type !== 'error') return;
      const text = (params.args || []).map(formatRemoteObject).join(' ').trim();
      const frame = params.stackTrace?.callFrames?.[0];
      this.errors.push({
        kind: 'console.error',
        text: text || '(empty console.error)',
        detail: frame ? `${frame.url}:${frame.lineNumber + 1}:${frame.columnNumber + 1}` : undefined,
      });
    });
    // 2) uncaught exceptions / unhandled rejections
    this.cdp.on('Runtime.exceptionThrown', (params) => {
      const details = params.exceptionDetails || {};
      const description =
        details.exception?.description ?? details.exception?.value ?? details.text ?? 'Unknown exception';
      const frames = (details.stackTrace?.callFrames || [])
        .slice(0, 4)
        .map((f) => `${f.functionName || '<anonymous>'}@${f.url}:${f.lineNumber + 1}:${f.columnNumber + 1}`);
      this.errors.push({
        kind: 'exception',
        text: String(description),
        detail: `${details.url || '?'}:${(details.lineNumber ?? 0) + 1}:${(details.columnNumber ?? 0) + 1}${
          frames.length ? ` | ${frames.join(' <- ')}` : ''
        }`,
      });
    });
    // 3) browser log entries at level 'error' (includes failed resource loads)
    this.cdp.on('Log.entryAdded', (params) => {
      const entry = params.entry || {};
      if (entry.level !== 'error') return;
      const url = entry.url || '';
      if (FAVICON_RE.test(url) || FAVICON_RE.test(entry.text || '')) {
        this.ignoredLogs.push({ reason: 'favicon.ico', text: entry.text || '', url });
        return;
      }
      this.errors.push({
        kind: 'log.error',
        text: entry.text || '(no text)',
        detail: [entry.source, url, entry.lineNumber].filter((v) => v !== undefined && v !== '').join(' | '),
      });
    });
  }

  async init() {
    await this.cdp.send('Page.enable');
    await this.cdp.send('Runtime.enable');
    await this.cdp.send('Log.enable');
    await this.cdp.send('Network.enable');
    await this.cdp.send('Page.bringToFront').catch(() => {});
  }

  waitForEvent(method, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      let off = () => {};
      const timer = setTimeout(() => {
        off();
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for CDP event ${method}`));
      }, timeoutMs);
      off = this.cdp.on(method, (params) => {
        clearTimeout(timer);
        off();
        resolve(params);
      });
    });
  }

  async setViewport(width, height, { deviceScaleFactor = 1 } = {}) {
    await this.cdp.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor,
      mobile: false,
      screenWidth: width,
      screenHeight: height,
      positionX: 0,
      positionY: 0,
    });
    this.viewport = { width, height };
    await this.nextFrames(2);
  }

  async navigate(url) {
    const loaded = this.waitForEvent('Page.loadEventFired', 20000);
    const result = await this.cdp.send('Page.navigate', { url });
    if (result.errorText) {
      loaded.catch(() => {});
      throw new Error(`Page.navigate(${url}) failed: ${result.errorText}`);
    }
    await loaded;
  }

  async reload() {
    const loaded = this.waitForEvent('Page.loadEventFired', 20000);
    await this.cdp.send('Page.reload', { ignoreCache: false });
    await loaded;
  }

  /** Evaluate an expression in the page; awaits promises, returns by value, throws on page exceptions. */
  async evaluate(expression) {
    const response = await this.cdp.send(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true, userGesture: true },
      20000,
    );
    if (response.exceptionDetails) {
      const d = response.exceptionDetails;
      const desc = d.exception?.description ?? d.exception?.value ?? d.text ?? 'evaluation failed';
      throw new Error(`Page evaluate threw: ${desc}`);
    }
    const result = response.result || {};
    if (result.type === 'undefined') return undefined;
    if ('value' in result) return result.value;
    if (result.unserializableValue !== undefined) return result.unserializableValue;
    return undefined;
  }

  /** Evaluate a self-contained function with JSON-serializable arguments. */
  evaluateFn(fn, ...args) {
    const list = args.map((a) => JSON.stringify(a === undefined ? null : a)).join(', ');
    return this.evaluate(`(${fn.toString()})(${list})`);
  }

  /** Poll an expression until it is truthy. Returns the truthy value or throws with diagnostics. */
  async waitFor(expression, timeoutMs = 5000, label = expression) {
    const deadline = Date.now() + timeoutMs;
    let lastValue;
    let lastError = null;
    let attempts = 0;
    for (;;) {
      attempts += 1;
      try {
        const value = await this.evaluate(expression);
        lastValue = value;
        lastError = null;
        if (value) return value;
      } catch (err) {
        lastError = err;
      }
      if (Date.now() >= deadline) break;
      await delay(80);
    }
    throw new Error(
      `waitFor timed out after ${timeoutMs}ms (${attempts} attempts): ${label} | last value: ${safeJson(
        lastValue,
        300,
      )}${lastError ? ` | last error: ${lastError.message}` : ''}`,
    );
  }

  /** Wait for N animation frames inside the page. */
  async nextFrames(count = 2) {
    const n = Math.max(1, Math.floor(count));
    await this.evaluate(`new Promise((resolve) => {
      let remaining = ${n};
      const tick = () => {
        remaining -= 1;
        if (remaining <= 0) resolve(true);
        else requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    })`);
  }

  /** DOM snapshot of a single element (visibility, classes, data-*, aria-*, text, value, rect). */
  async dom(selector) {
    return this.evaluateFn((sel) => {
      const el = document.querySelector(sel);
      if (!el) return { exists: false, visible: false };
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
        classes: typeof el.className === 'string' ? el.className.split(/\s+/).filter(Boolean) : [],
        ariaPressed: el.getAttribute('aria-pressed'),
        ariaDisabled: el.getAttribute('aria-disabled'),
        disabled: el.disabled === true,
        dataResult: el.dataset ? (el.dataset.result ?? null) : null,
        dataTone: el.dataset ? (el.dataset.tone ?? null) : null,
        text: (el.textContent || '').replace(/\s+/g, ' ').trim(),
        value: 'value' in el ? String(el.value) : undefined,
        checked: 'checked' in el ? Boolean(el.checked) : undefined,
        rect: {
          x: +r.left.toFixed(1),
          y: +r.top.toFixed(1),
          w: +r.width.toFixed(1),
          h: +r.height.toFixed(1),
        },
      };
    }, selector);
  }

  async visible(selector) {
    const info = await this.dom(selector);
    return info.exists ? info : { exists: false, visible: false };
  }

  async waitVisible(selector, timeoutMs = 4000) {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    for (;;) {
      try {
        last = await this.visible(selector);
        if (last.visible) return last;
      } catch (err) {
        last = { error: err.message };
      }
      if (Date.now() >= deadline) break;
      await delay(80);
    }
    throw new Error(`waitVisible(${selector}) timed out after ${timeoutMs}ms | last: ${safeJson(last, 300)}`);
  }

  async waitHidden(selector, timeoutMs = 4000) {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    for (;;) {
      try {
        last = await this.visible(selector);
        if (last.exists && !last.visible) return last;
      } catch (err) {
        last = { error: err.message };
      }
      if (Date.now() >= deadline) break;
      await delay(80);
    }
    throw new Error(`waitHidden(${selector}) timed out after ${timeoutMs}ms | last: ${safeJson(last, 300)}`);
  }

  /** Real CDP mouse click at (x, y) in viewport CSS pixels. */
  async clickPoint(x, y, button = 'left') {
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new Error(`clickPoint: invalid coordinates (${safeJson(x)}, ${safeJson(y)})`);
    }
    const buttons = button === 'right' ? 2 : button === 'middle' ? 4 : 1;
    await this.cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y,
      button: 'none',
      buttons: 0,
    });
    await delay(25);
    await this.cdp.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button,
      buttons,
      clickCount: 1,
    });
    await delay(25);
    await this.cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x,
      y,
      button,
      buttons: 0,
      clickCount: 1,
    });
    await this.nextFrames(2);
  }

  /**
   * Real CDP mouse click at the center of the first visible element matching `selector`.
   * Asserts the element exists, is visible, enabled and is the top-most hit target at its center.
   */
  async clickSelector(selector, { timeoutMs = 4000, button = 'left' } = {}) {
    const deadline = Date.now() + timeoutMs;
    let info = null;
    for (;;) {
      info = await this.evaluateFn(
        (sel) => {
          const els = Array.from(document.querySelectorAll(sel));
          if (els.length === 0) return { ok: false, reason: 'no element matches selector' };
          const isShown = (el) => {
            const cs = getComputedStyle(el);
            const r = el.getBoundingClientRect();
            return (
              !el.hidden &&
              cs.display !== 'none' &&
              cs.visibility !== 'hidden' &&
              cs.visibility !== 'collapse' &&
              parseFloat(cs.opacity) > 0.01 &&
              r.width > 0.5 &&
              r.height > 0.5
            );
          };
          const el = els.find(isShown);
          if (!el) return { ok: false, reason: 'element not visible', matches: els.length };
          const r = el.getBoundingClientRect();
          const cx = r.left + r.width / 2;
          const cy = r.top + r.height / 2;
          const vw = window.innerWidth;
          const vh = window.innerHeight;
          const desc = {
            tag: el.tagName,
            id: el.id || undefined,
            text: (el.textContent || '').trim().slice(0, 50),
            rect: {
              x: +r.left.toFixed(1),
              y: +r.top.toFixed(1),
              w: +r.width.toFixed(1),
              h: +r.height.toFixed(1),
            },
          };
          if (cx < 1 || cy < 1 || cx > vw - 1 || cy > vh - 1) {
            return { ok: false, reason: 'center outside viewport', cx, cy, vw, vh, ...desc };
          }
          const disabled =
            el.disabled === true ||
            el.getAttribute('aria-disabled') === 'true' ||
            (typeof el.matches === 'function' && el.matches(':disabled'));
          if (disabled) {
            return { ok: false, reason: 'element is disabled', cx, cy, ...desc };
          }
          const hit = document.elementFromPoint(cx, cy);
          if (!hit) {
            return { ok: false, reason: 'elementFromPoint returned null', cx, cy, ...desc };
          }
          if (!(hit === el || el.contains(hit))) {
            const hitDesc = hit.id
              ? `#${hit.id}`
              : `${hit.tagName}${
                  typeof hit.className === 'string' && hit.className
                    ? `.${hit.className.split(/\s+/).join('.')}`
                    : ''
                }`;
            return { ok: false, reason: `element center is covered by ${hitDesc}`, cx, cy, ...desc };
          }
          return { ok: true, x: cx, y: cy, ...desc };
        },
        selector,
      );
      if (info.ok) break;
      if (Date.now() >= deadline) {
        throw new Error(`clickSelector(${selector}) failed: ${safeJson(info)}`);
      }
      await delay(80);
    }
    await this.clickPoint(info.x, info.y, button);
    return info;
  }

  /**
   * Real CDP key press: rawKeyDown + keyUp with key/code/windowsVirtualKeyCode.
   * Any focused element is blurred first so Enter/Space do not trigger accidental button activation.
   */
  async pressKey(key, code, windowsVirtualKeyCode) {
    await this.evaluate(`(() => {
      const el = document.activeElement;
      if (el && el !== document.body && typeof el.blur === 'function') el.blur();
      return true;
    })()`);
    const base = { key, code, windowsVirtualKeyCode, nativeVirtualKeyCode: windowsVirtualKeyCode };
    await this.cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
    await delay(25);
    await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    await this.nextFrames(2);
  }

  /**
   * Real CDP key press WITHOUT blurring the focused element (FB-20/R3-02).
   * Used to verify native Enter/Space activation on focused buttons, Tab/Shift+Tab
   * traversal and global hotkeys when focus is on body/canvas.
   * `modifiers`: CDP bitmask (Alt=1, Ctrl=2, Meta=4, Shift=8).
   */
  async pressKeyFocused(key, code, windowsVirtualKeyCode, modifiers = 0) {
    const base = {
      key,
      code,
      windowsVirtualKeyCode,
      nativeVirtualKeyCode: windowsVirtualKeyCode,
      modifiers,
    };
    // Enter needs keyDown + text '\r' for native button activation (default click).
    const text = key === 'Enter' ? '\r' : undefined;
    const down = text
      ? { type: 'keyDown', ...base, text, unmodifiedText: text }
      : { type: 'rawKeyDown', ...base };
    await this.cdp.send('Input.dispatchKeyEvent', down);
    await delay(25);
    await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    await this.nextFrames(2);
  }

  /** Capture a PNG screenshot into outDir/<name>.png, switching device metrics if needed. */
  async screenshot(name, width, height) {
    if (width && height && (this.viewport.width !== width || this.viewport.height !== height)) {
      await this.setViewport(width, height);
    }
    await this.nextFrames(3);
    await delay(80);
    const { data } = await this.cdp.send(
      'Page.captureScreenshot',
      { format: 'png', fromSurface: true, captureBeyondViewport: false },
      20000,
    );
    if (!data) throw new Error(`captureScreenshot returned no data for ${name}`);
    const buffer = Buffer.from(data, 'base64');
    fs.mkdirSync(this.outDir, { recursive: true });
    const file = path.join(this.outDir, `${name}.png`);
    fs.writeFileSync(file, buffer);
    const dims = pngDimensions(buffer);
    const record = { name: `${name}.png`, file, bytes: buffer.length, width: dims.width, height: dims.height };
    this.screenshots.push(record);
    return record;
  }
}
