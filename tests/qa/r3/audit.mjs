/**
 * R3 independent audit — Concept redesign round (thermal pod-feed HUD/title/telemetry/frame)
 * on top of Round 1–4 (FB-19..27 / R3-01..09) + regressions.
 *
 * Run:  node tests/qa/r3/audit.mjs [--out <dir>] [--keep]
 *
 * Current sources are served through the QA-only Vite config (HMR/watch disabled) and
 * driven in headless Chrome via CDP. Product code is never modified. Real key events
 * (Enter/Space/Tab, no blur) are used for focus/keyboard checks.
 *
 * Output: checks=n/n (acceptance + regressions expected to pass),
 *         regressions=[...] (known/new defects observed as evidence).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { closeR3, launchR3, startDevServer } from './harness.mjs';
import { delay, safeJson } from '../../e2e/cdp.mjs';

const argv = process.argv.slice(2);
const outIdx = argv.indexOf('--out');
const outDir = outIdx >= 0 ? path.resolve(argv[outIdx + 1]) : path.join(os.tmpdir(), 'afterheat-r3-audit');
fs.mkdirSync(outDir, { recursive: true });
const server = await startDevServer();
const url = `${server.url}?e2e=1`;
let br = null;

const checks = [];
const regressions = [];
const check = (name, cond, detail) => checks.push({ name, pass: !!cond, detail });
const regression = (id, name, observed, detail) => regressions.push({ id, name, pass: !!observed, detail });

async function snap(page) {
  return page.evaluate(`(() => {
    const d = window.__afterheatDebug; const s = d.getState(); const ui = d.getUi(); const ls = (k) => { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch { return null; } };
    return { screen: ui.screen, phase: s.phase, wave: s.wave, endless: s.endless, paused: ui.paused, modal: ui.modal,
      activeTool: ui.activeTool, activeAbility: ui.activeAbility, basePanelOpen: ui.basePanelOpen, selected: ui.selected,
      speed: ui.speed, scrap: s.scrap, tutorialVisible: ui.tutorialVisible, barricades: s.barricades.length, towers: s.towers.length,
      buildings: { barricades: s.barricades.map((b) => ({ id: b.id, tier: b.tier, hp: b.hp, maxHp: b.maxHp, totalInvested: b.totalInvested })), towers: s.towers.map((t) => ({ id: t.id, type: t.type, level: t.level, totalInvested: t.totalInvested })) },
      base: { hp: s.base.hp, maxHp: s.base.maxHp, levels: { ...s.base.levels } }, meta: { ...ui.meta },
      settings: { ...ui.settings }, hasSave: ui.hasSave,
      od: +s.abilities.overdriveTimer.toFixed(3), cd: { flare: +s.abilities.cooldown.flare.toFixed(3), overdrive: +s.abilities.cooldown.overdrive.toFixed(3) },
      totalTime: +s.totalTime.toFixed(3), lsSave: ls('zdefence.save.v1'), lsMeta: ls('zdefence.meta.v1'), lsSettings: ls('zdefence.settings.v1'),
      toasts: Array.from(document.querySelectorAll('#toast-stack .toast__text')).map(e => e.textContent),
      tutorialDomVisible: (() => { const el = document.querySelector('#tutorial-panel'); if (!el) return false; const cs = getComputedStyle(el); return !el.hidden && cs.display !== 'none' && cs.visibility !== 'hidden'; })(),
      hasFocus: document.hasFocus() };
  })()`);
}
async function fresh(page) {
  await page.evaluate(`localStorage.clear(); true`);
  await page.navigate(url);
  await page.waitForBoot();
  await page.nextFrames(2);
}
async function startNew(page, { dismiss = true } = {}) {
  await page.clickSelector('#btn-title-new');
  await page.waitFor(`window.__afterheatDebug.getScreen() === 'playing'`);
  await page.nextFrames(3);
  if (dismiss) {
    await page.clickSelector('#tutorial-panel [data-action="dismiss-tutorial"]');
    await page.nextFrames(3);
  }
}
async function blur(page) {
  await page.evaluate(`(() => { const a = document.activeElement; if (a && a !== document.body && a.blur) a.blur(); return true; })()`);
}
async function activeInfo(page) {
  return page.evaluate(`(() => {
    const a = document.activeElement;
    if (!a) return null;
    const modal = a.closest('.modal'); const end = a.closest('#end-overlay');
    const dialog = modal || end;
    return { tag: a.tagName, id: a.id || '', cls: typeof a.className === 'string' ? a.className : '',
      role: a.getAttribute('role') || '', text: (a.getAttribute('aria-label') || a.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 70),
      isDialogContainer: !!dialog && a === dialog, inModal: !!modal, inEnd: !!end, inDialog: !!dialog, dialogId: dialog ? dialog.id : null };
  })()`);
}
const descOf = (a) => a ? `${a.tag}#${a.id || ''}.${String(a.cls || '').split(/\s+/)[0] || ''}[${String(a.text || '').slice(0, 22)}]` : 'null';
async function cellPoint(page, tool, predicateExpr = 'true') {
  return page.evaluateFn((t, predSrc) => {
    const d = window.__afterheatDebug;
    const cells = d.getValidCells(t);
    const pred = new Function('c', 'pt', `return (${predSrc});`);
    for (const c of cells) {
      const pt = d.findCellClient(c);
      if (pt && pred(c, pt)) return { cell: c, pt };
    }
    return null;
  }, tool, predicateExpr);
}
async function clickOrDom(page, selector) {
  try { return await page.clickSelector(selector); } catch (err) {
    const ok = await page.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.click(); return true; })()`);
    if (!ok) throw err;
    await page.nextFrames(3);
    return { fallbackDomClick: true, why: String(err.message).slice(0, 200) };
  }
}
const rect = (page, selector) => page.evaluateFn((s) => {
  const el = document.querySelector(s); if (!el) return null; const cs = getComputedStyle(el); const r = el.getBoundingClientRect();
  return { x: +r.x.toFixed(1), y: +r.y.toFixed(1), right: +r.right.toFixed(1), bottom: +r.bottom.toFixed(1), w: +r.width.toFixed(1), h: +r.height.toFixed(1), display: cs.display, visibility: cs.visibility, hidden: el.hidden === true };
}, selector);
const intersect = (a, b) => { if (!a || !b) return null; const w = Math.min(a.right, b.right) - Math.max(a.x, b.x); const h = Math.min(a.bottom, b.bottom) - Math.max(a.y, b.y); return w > 0.5 && h > 0.5 ? { w: +w.toFixed(1), h: +h.toFixed(1) } : null; };
async function toastTexts(page) { return page.evaluate(`Array.from(document.querySelectorAll('#toast-stack .toast__text')).map(e => e.textContent)`); }

/* In-page Helpers (injected as source, must be self-contained) */
const focusablesInPage = (dialogSel) => {
  const dialog = document.querySelector(dialogSel);
  if (!dialog) return [];
  const selector = 'button:not([disabled]), input:not([disabled]), [href], select, textarea, [tabindex]:not([tabindex="-1"])';
  const vis = (n) => { if (n.hidden || n.closest('[hidden]') || n.getAttribute('aria-hidden') === 'true' || n.tabIndex < 0) return false; const cs = getComputedStyle(n); const r = n.getBoundingClientRect(); return cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0.5 && r.height > 0.5; };
  return Array.from(dialog.querySelectorAll(selector)).filter(vis).map((n) => ({ tag: n.tagName, id: n.id || '', cls: typeof n.className === 'string' ? n.className : '', text: (n.getAttribute('aria-label') || n.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 70), role: n.getAttribute('role') || '' }));
};
const inertInPage = () => {
  const get = (sel) => { const el = document.querySelector(sel); return el ? { inert: el.inert === true, attr: el.hasAttribute('inert') } : null; };
  return { title: get('#title-screen'), hud: get('#hud-layer'), tutorial: get('#tutorial-panel'), end: get('#end-overlay'), modalLayer: get('#modal-layer') };
};
const layoutProbeInPage = () => {
  const vis = (el) => { if (!el) return false; const cs = getComputedStyle(el); const r = el.getBoundingClientRect(); return !el.closest('[hidden]') && cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity) > 0.01 && r.width > 0.5 && r.height > 0.5; };
  const R = (el) => { const r = el.getBoundingClientRect(); return { x: +r.x.toFixed(1), y: +r.y.toFixed(1), r: +r.right.toFixed(1), b: +r.bottom.toFixed(1), w: +r.width.toFixed(1), h: +r.height.toFixed(1) }; };
  const vw = innerWidth, vh = innerHeight;
  const out = { vw, vh, doc: { sw: document.documentElement.scrollWidth, sh: document.documentElement.scrollHeight, ok: document.documentElement.scrollWidth <= vw + 1 && document.documentElement.scrollHeight <= vh + 1 } };
  out.layers = {};
  for (const [k, sel] of Object.entries({ topbar: '#topbar', tutorial: '#tutorial-panel', prepDock: '#prep-dock', combatDock: '#combat-dock', basePanel: '#base-panel', selection: '#selection-card', hint: '#hint-strip', waveBanner: '#wave-banner.is-visible', alertBanner: '#alert-banner.is-visible', endOverlay: '#end-overlay', modal: '.modal-stack .modal:not([hidden])', title: '#title-screen' })) { const el = document.querySelector(sel); out.layers[k] = vis(el) ? R(el) : null; }
  // independent visible overlay layers that must not intersect at rest (toasts/banners are transient non-blocking and checked separately)
  const layerPairs = [['tutorial', 'basePanel'], ['tutorial', 'selection'], ['tutorial', 'prepDock'], ['tutorial', 'combatDock'], ['tutorial', 'topbar'], ['basePanel', 'selection'], ['basePanel', 'prepDock'], ['selection', 'prepDock'], ['basePanel', 'hint'], ['selection', 'hint']];
  out.overlaps = [];
  for (const [ka, kb] of layerPairs) { const it = (() => { const a = out.layers[ka], b = out.layers[kb]; if (!a || !b) return null; const w = Math.min(a.r, b.r) - Math.max(a.x, b.x); const h = Math.min(a.b, b.b) - Math.max(a.y, b.y); return w > 0.5 && h > 0.5 ? { a: ka, b: kb, w: +w.toFixed(1), h: +h.toFixed(1) } : null; })(); if (it) out.overlaps.push(it); }
  out.offscreen = [];
  for (const el of document.querySelectorAll('#ui-root button, #ui-root .panel, #ui-root .modal, #ui-root .end-card, #ui-root .stat, #ui-root .wave-info, #ui-root .tool-card, #ui-root .combat-progress')) {
    if (!vis(el) || el.closest('[hidden]')) continue; const r = R(el);
    if (r.x < -0.5 || r.y < -0.5 || r.r > vw + 0.5 || r.b > vh + 0.5) { out.offscreen.push({ tag: el.tagName, id: el.id, cls: String(el.className).slice(0, 36), text: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 20), rect: r }); if (out.offscreen.length >= 12) break; }
  }
  out.clipped = [];
  for (const el of document.querySelectorAll('#ui-root *')) {
    if (!vis(el) || el.children.length > 0) continue; const cs = getComputedStyle(el);
    if (cs.overflow === 'visible' && cs.overflowX === 'visible' && cs.overflowY === 'visible') continue;
    if (el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1) { const txt = (el.textContent || '').trim(); if (!txt) continue; out.clipped.push({ id: el.id, cls: String(el.className).slice(0, 32), text: txt.slice(0, 36), sw: el.scrollWidth, cw: el.clientWidth, sh: el.scrollHeight, ch: el.clientHeight }); if (out.clipped.length >= 16) break; }
  }
  out.clippedContainers = [];
  for (const el of document.querySelectorAll('#wave-chips, .wave-info, .topbar__info, #prep-dock .dock-tools, #combat-dock .dock-tools')) {
    if (!vis(el)) continue;
    if (el.scrollWidth > el.clientWidth + 1) out.clippedContainers.push({ id: el.id || String(el.className).slice(0, 24), sw: el.scrollWidth, cw: el.clientWidth, text: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60) });
  }
  out.smallTargets = [];
  for (const el of document.querySelectorAll('#ui-root button, #ui-root input')) {
    if (!vis(el) || el.closest('[hidden]')) continue; const eff = el.closest('label.setting-row--toggle') || el; const er = R(eff);
    if (er.w < 40 || er.h < 40) out.smallTargets.push({ tag: el.tagName, id: el.id, type: el.type || '', eff: er });
  }
  return out;
};
const topbarSweepInPage = () => {
  const vis = (el) => { if (!el) return false; const cs = getComputedStyle(el); const r = el.getBoundingClientRect(); return !el.closest('[hidden]') && cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity) > 0.01 && r.width > 0.5 && r.height > 0.5; };
  const R = (el) => { const r = el.getBoundingClientRect(); return { x: +r.x.toFixed(1), y: +r.y.toFixed(1), r: +r.right.toFixed(1), b: +r.bottom.toFixed(1), w: +r.width.toFixed(1), h: +r.height.toFixed(1) }; };
  const vw = innerWidth;
  const info = document.querySelector('.topbar__info'); const ir = R(info); const prep = document.querySelector('#wave-info-prep'); const combat = document.querySelector('#wave-info-combat'); const activeInfo = vis(prep) ? prep : vis(combat) ? combat : null;
  const infoR = activeInfo ? R(activeInfo) : ir;
  // All visible leaf spans/text elements inside the active wave info must stay inside its box (tolerance 1px for subpixel layout).
  const badInfo = [];
  if (activeInfo) {
    for (const el of activeInfo.querySelectorAll('*')) {
      if (!vis(el) || el.children.length > 0) continue;
      const b = el.getBoundingClientRect(); const txt = (el.textContent || '').trim(); if (!txt) continue;
      if (b.left < infoR.x - 1 || b.right > infoR.r + 1 || b.top < infoR.y - 1.2 || b.bottom > infoR.b + 1.2 || el.scrollWidth > el.clientWidth + 1) {
        badInfo.push({ id: el.id, cls: String(el.className).slice(0, 24), text: txt.slice(0, 24), rect: R(el), sw: el.scrollWidth, cw: el.clientWidth });
      }
    }
  }
  const chips = document.querySelector('#wave-chips'); const chipsVis = vis(chips); const chipsR = chipsVis ? R(chips) : null;
  const chipChildren = chipsVis ? Array.from(chips.children).filter((el) => vis(el)).map((el) => { const b = R(el); return { text: el.textContent.trim(), rect: b, insideChips: b.x >= chipsR.x - 0.5 && b.r <= chipsR.r + 0.5, insideInfo: b.r <= infoR.r + 0.5 }; }) : [];
  const topbarEl = document.querySelector('#topbar'); const topbar = R(topbarEl);
  const topOverflow = Array.from(document.querySelectorAll('#topbar > *, .topbar__stats > *, .topbar__buttons > *, .topbar__wave > *')).filter(vis).filter((el) => { const b = R(el); return b.x < -0.5 || b.r > vw + 0.5 || b.b > topbar.b + 1; }).map((el) => ({ id: el.id || String(el.className).slice(0, 20), rect: R(el) }));
  let maxContentBottom = 0;
  for (const el of topbarEl.querySelectorAll('*')) { if (!vis(el)) continue; const b = el.getBoundingClientRect(); if (b.bottom > maxContentBottom) maxContentBottom = b.bottom; }
  const infoChildren = activeInfo ? Array.from(activeInfo.querySelectorAll('#wave-chips, #wave-total, #wave-maimed, #next-wave-boss, #next-wave-name, #combat-wave-name, .wave-progress, #combat-boss-tag, #combat-breached')).filter(vis).map((el) => ({ id: el.id || String(el.className).slice(0, 20), rect: R(el), insideInfo: (() => { const b = R(el); return b.x >= infoR.x - 1 && b.r <= infoR.r + 1; })(), clipSelf: el.scrollWidth > el.clientWidth + 1 })) : [];
  return {
    info: infoR, activeInfo: activeInfo ? activeInfo.id : null, badInfo, topOverflow, infoChildren,
    topbar, maxContentBottom: +maxContentBottom.toFixed(1),
    chips: { visible: chipsVis, display: getComputedStyle(chips).display, rect: chipsR, sw: chips.scrollWidth, cw: chips.clientWidth, clipped: chipsVis && chips.scrollWidth > chips.clientWidth + 1, children: chipChildren },
    name: (() => { const el = vis(document.querySelector('#next-wave-name')) ? document.querySelector('#next-wave-name') : document.querySelector('#combat-wave-name'); const cs = el ? getComputedStyle(el) : null; return el && cs && cs.display !== 'none' ? { id: el.id, text: el.textContent, rect: R(el), clipped: el.scrollWidth > el.clientWidth + 1 } : null; })(),
    best: (() => { const el = document.querySelector('.stat--best'); const cs = el ? getComputedStyle(el) : null; return el ? { display: cs.display, rect: R(el), text: document.querySelector('#hud-best').textContent } : null; })(),
    maimed: (() => { const el = document.querySelector('#wave-maimed'); const cs = getComputedStyle(el); return { text: el.textContent, hidden: el.hidden, display: cs.display, rect: R(el), insideInfo: el.hidden || cs.display === 'none' ? true : (() => { const b = R(el); return b.x >= infoR.x - 1 && b.r <= infoR.r + 1; })() }; })(),
    boss: (() => { const el = document.querySelector('#next-wave-boss'); const cs = getComputedStyle(el); return { hidden: el.hidden, display: cs.display, rect: R(el) }; })(),
  };
};
const basePanelProbeInPage = () => {
  const vis = (el) => { if (!el) return false; const cs = getComputedStyle(el); const r = el.getBoundingClientRect(); return !el.closest('[hidden]') && cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity) > 0.01 && r.width > 0.5 && r.height > 0.5; };
  const R = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { x: +r.x.toFixed(2), y: +r.y.toFixed(2), r: +r.right.toFixed(2), b: +r.bottom.toFixed(2), w: +r.width.toFixed(2), h: +r.height.toFixed(2) }; };
  const inter = (a, b) => { if (!a || !b) return null; const w = Math.min(a.r, b.r) - Math.max(a.x, b.x), h = Math.min(a.b, b.b) - Math.max(a.y, b.y); return w > 0.5 && h > 0.5 ? { w: +w.toFixed(2), h: +h.toFixed(2) } : null; };
  const stackEl = document.querySelector('#toast-stack'); const baseEl = document.querySelector('#base-panel'); const topEl = document.querySelector('#topbar');
  const stack = R(stackEl), topbar = R(topEl), baseVis = vis(baseEl), base = baseVis ? R(baseEl) : null;
  const toastEls = Array.from(stackEl.children);
  const toasts = toastEls.map((el) => {
    const tr = R(el); const t = el.querySelector('.toast__text'); const cs = t ? getComputedStyle(t) : null; const txt = t ? t.getBoundingClientRect() : null;
    return {
      rect: tr, insideStack: tr.x >= stack.x - 0.5 && tr.r <= stack.r + 0.5 && tr.y >= stack.y - 0.5 && tr.b <= stack.b + 0.5,
      text: t ? t.textContent : '', sw: t ? t.scrollWidth : null, cw: t ? t.clientWidth : null,
      overflow: cs ? cs.overflow : null, textOverflow: cs ? cs.textOverflow : null, whiteSpace: cs ? cs.whiteSpace : null,
      fits: !!t && t.scrollWidth <= t.clientWidth + 1, notEllipsis: !!cs && cs.textOverflow !== 'ellipsis', overflowVisible: !!cs && cs.overflow === 'visible',
      textInsideToast: !!txt && txt.left >= tr.x - 0.5 && txt.right <= tr.r + 0.5 && txt.top >= tr.y - 0.5 && txt.bottom <= tr.b + 0.5,
      baseOverlap: baseVis ? inter(tr, base) : null,
    };
  });
  const topbarContainers = {};
  for (const sel of ['.topbar__wave', '.topbar__info', '.topbar__stats', '.topbar__buttons']) topbarContainers[sel] = { rect: R(document.querySelector(sel)), overlap: inter(stack, R(document.querySelector(sel))) };
  const topbarLeaves = Array.from(topEl.querySelectorAll('*')).filter(vis).map((el) => ({ label: el.id || String(el.className).slice(0, 24), rect: R(el) }));
  const topbarOverlaps = [];
  for (const [sel, c] of Object.entries(topbarContainers)) { const ov = inter(stack, c.rect); if (ov) topbarOverlaps.push({ from: 'stack', to: sel, ...ov }); }
  for (const leaf of topbarLeaves) { const ov = inter(stack, leaf.rect); if (ov) topbarOverlaps.push({ from: 'stack', to: leaf.label, ...ov }); }
  toasts.forEach((t, i) => {
    for (const [sel, c] of Object.entries(topbarContainers)) { const ov = inter(t.rect, c.rect); if (ov) topbarOverlaps.push({ from: `toast${i + 1}`, to: sel, ...ov }); }
    for (const leaf of topbarLeaves) { const ov = inter(t.rect, leaf.rect); if (ov) topbarOverlaps.push({ from: `toast${i + 1}`, to: leaf.label, ...ov }); }
  });
  const btnDefs = [
    ['close', '#btn-base-close'], ['fortify', '.track-card[data-track="fortify"] [data-role="buy"]'], ['armory', '.track-card[data-track="armory"] [data-role="buy"]'],
    ['survivors', '.track-card[data-track="survivors"] [data-role="buy"]'], ['repairAll', '#btn-repair-all'],
  ];
  const buttons = btnDefs.map(([key, sel]) => {
    const el = document.querySelector(sel); const r = R(el); if (!el || !r || !vis(el)) return { key, sel, missing: true };
    const hit = document.elementFromPoint(r.x + r.w / 2, r.y + r.h / 2);
    return {
      key, sel, rect: r, w: r.w, h: r.h, text: (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 44),
      insidePanel: baseVis && r.x >= base.x - 0.5 && r.r <= base.r + 0.5 && r.y >= base.y - 0.5 && r.b <= base.b + 0.5,
      insideViewport: r.x >= 0 && r.y >= 0 && r.r <= innerWidth + 0.5 && r.b <= innerHeight + 0.5,
      hitSelf: !!hit && (hit === el || el.contains(hit)), hitTag: hit ? hit.tagName + (hit.id ? '#' + hit.id : '') : null,
      scroll: [el.scrollWidth, el.clientWidth, el.scrollHeight, el.clientHeight],
      noClip: el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1,
      ariaDisabled: el.getAttribute('aria-disabled'), disabled: el.disabled === true,
    };
  });
  const lines = Array.from(document.querySelectorAll('#base-panel .track-card__line')).map((el) => {
    const cs = getComputedStyle(el); const r = R(el); const card = R(el.closest('.track-card'));
    return {
      text: el.textContent.trim().replace(/\s+/g, ' '), rect: r, sw: el.scrollWidth, cw: el.clientWidth, sh: el.scrollHeight, ch: el.clientHeight,
      lineClamp: cs.webkitLineClamp || cs.lineClamp || 'none', display: cs.display, overflow: cs.overflow, fontSize: cs.fontSize, lineHeight: cs.lineHeight,
      clipped: el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1,
      insideCard: !!card && r.x >= card.x - 0.5 && r.r <= card.r + 0.5 && r.y >= card.y - 0.5 && r.b <= card.b + 0.5,
    };
  });
  const cards = Array.from(document.querySelectorAll('#base-panel .track-card')).map((el) => { const r = R(el); return { track: el.dataset.track, rect: r, insidePanel: baseVis && r.x >= base.x - 0.5 && r.r <= base.r + 0.5 && r.y >= base.y - 0.5 && r.b <= base.b + 0.5 }; });
  const hitAt = (x, y) => { const h = document.elementFromPoint(x, y); return h ? { tag: h.tagName, id: h.id || '', closestPause: !!h.closest('#btn-pause'), closestSettings: !!h.closest('#btn-settings'), underToast: !!h.closest('#toast-stack') } : null; };
  const pr = R(document.querySelector('#btn-pause')), sr = R(document.querySelector('#btn-settings')), tr0 = toastEls[0] ? R(toastEls[0]) : null;
  return {
    vw: innerWidth, vh: innerHeight, dataPanel: document.querySelector('.ui-shell').dataset.panel, basePanelOpen: window.__afterheatDebug.getUi().basePanelOpen,
    topbar, stack, base, toastCount: toastEls.length, toasts, topbarContainers, topbarOverlaps,
    stackBaseOverlap: baseVis ? inter(stack, base) : null, stackTopOverlap: inter(stack, topbar),
    withinBand: !!stack && !!topbar && stack.y >= topbar.b && (!baseVis || stack.b <= base.y), baseFitsViewport: !!base && base.x >= 0 && base.y >= 0 && base.r <= innerWidth + 0.5 && base.b <= innerHeight + 0.5,
    pe: { stack: getComputedStyle(stackEl).pointerEvents, toast: toastEls[0] ? getComputedStyle(toastEls[0]).pointerEvents : null, anim: toastEls[0] ? getComputedStyle(toastEls[0]).animationName : null },
    stackDisplay: getComputedStyle(stackEl).display, gridCols: getComputedStyle(stackEl).gridTemplateColumns,
    buttons, lines, cards, scrap: window.__afterheatDebug.getState().scrap, baseLevels: { ...window.__afterheatDebug.getState().base.levels },
    hitToastCenter: tr0 ? hitAt(tr0.x + tr0.w / 2, tr0.y + tr0.h / 2) : null,
    hitPause: pr ? hitAt(pr.x + pr.w / 2, pr.y + pr.h / 2) : null, hitSettings: sr ? hitAt(sr.x + sr.w / 2, sr.y + sr.h / 2) : null,
  };
};

const conceptLayoutInPage = () => {
  const vis = (el) => { if (!el) return false; const cs = getComputedStyle(el); const r = el.getBoundingClientRect(); return !el.closest('[hidden]') && cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity) > 0.01 && r.width > 0.5 && r.height > 0.5; };
  const R = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return { x: +r.x.toFixed(1), y: +r.y.toFixed(1), r: +r.right.toFixed(1), b: +r.bottom.toFixed(1), w: +r.width.toFixed(1), h: +r.height.toFixed(1), display: cs.display, pe: cs.pointerEvents }; };
  const inter = (a, b) => { if (!a || !b) return null; const w = Math.min(a.r, b.r) - Math.max(a.x, b.x), h = Math.min(a.b, b.b) - Math.max(a.y, b.y); return w > 0.5 && h > 0.5 ? { w: +w.toFixed(1), h: +h.toFixed(1) } : null; };
  const q = (sel) => document.querySelector(sel);
  const buttons = Array.from(document.querySelectorAll('#ui-root button')).filter(vis).map((el) => {
    const r = R(el); const hit = document.elementFromPoint(r.x + r.w / 2, r.y + r.h / 2);
    return { id: el.id || (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 22), rect: r, hitSelf: !!hit && (hit === el || el.contains(hit)), hitTag: hit ? hit.tagName + (hit.id ? '#' + hit.id : '') : null };
  });
  const frame = q('.feed-frame'), fx = q('.feed-fx');
  const bars = Array.from(document.querySelectorAll('.feed-frame__bar')).map((el) => ({ cls: String(el.className).split(' ').pop(), rect: R(el), pe: getComputedStyle(el).pointerEvents }));
  const corners = Array.from(document.querySelectorAll('.feed-frame__corner')).map((el) => ({ cls: String(el.className).split(' ').pop(), rect: R(el), pe: getComputedStyle(el).pointerEvents }));
  const cornerHits = [], barHits = [];
  for (const c of corners) for (const b of buttons) { const o = inter(c.rect, b.rect); if (o) cornerHits.push({ corner: c.cls, btn: b.id, ...o }); }
  for (const c of bars) for (const b of buttons) { const o = inter(c.rect, b.rect); if (o) barHits.push({ bar: c.cls, btn: b.id, ...o }); }
  const title = q('#title-screen'); const titleVisible = vis(title);
  const titleSels = ['.title-screen__inner', '.title-screen__eyebrow', '.title-screen__logo', '.title-screen__ko', '.title-screen__en', '.title-screen__tagline', '.title-screen__desc', '.title-menu', '#btn-title-new', '#btn-title-settings', '#btn-title-help', '.title-meta', '.title-screen__foot'];
  const titleEls = {};
  if (titleVisible) for (const sel of titleSels) { const el = q(sel); titleEls[sel] = vis(el) ? R(el) : null; }
  const titleOff = [];
  for (const [sel, r] of Object.entries(titleEls)) { if (r && (r.x < -0.5 || r.y < -0.5 || r.r > innerWidth + 0.5 || r.b > innerHeight + 0.5)) titleOff.push({ sel, r }); }
  const titleButtons = ['#btn-title-new', '#btn-title-settings', '#btn-title-help'].map((sel) => { const b = buttons.find((x) => x.id === sel.slice(1)); return b ? { sel, ...b } : { sel, missing: true }; });
  const telemetry = q('.telemetry'); const telemetryDisplay = telemetry ? getComputedStyle(telemetry).display : null;
  const blocks = Array.from(document.querySelectorAll('.telemetry__block')).filter(vis).map((el) => ({ cls: String(el.className).replace('telemetry__block ', ''), rect: R(el) }));
  const targets = {};
  for (const [k, sel] of Object.entries({ tutorial: '#tutorial-panel', hint: '#hint-strip', base: '#base-panel', selection: '#selection-card', topbar: '#topbar', dock: '#dock' })) { const el = q(sel); if (vis(el)) targets[k] = R(el); }
  const telemetryOverlaps = [];
  for (const b of blocks) for (const [k, rect] of Object.entries(targets)) { const o = inter(b.rect, rect); if (o) telemetryOverlaps.push({ block: b.cls, target: k, ...o }); }
  return {
    vw: innerWidth, vh: innerHeight, doc: { sw: document.documentElement.scrollWidth, sh: document.documentElement.scrollHeight, ok: document.documentElement.scrollWidth <= innerWidth + 1 && document.documentElement.scrollHeight <= innerHeight + 1 },
    screen: window.__afterheatDebug.getScreen(), phase: window.__afterheatDebug.getState().phase, attractMode: window.__afterheatDebug.getOverlay()?.attractMode === true,
    titleVisible, titleEls, titleOff, titleButtons,
    telemetryDisplay, telemetryHidden: telemetry ? telemetry.hidden : null, telemetryAria: telemetry ? telemetry.getAttribute('aria-hidden') : null, telemetryPE: telemetry ? getComputedStyle(telemetry).pointerEvents : null,
    telemetryBlocks: blocks, telemetryOverlaps, targets,
    telemetryBlocksAll: Array.from(document.querySelectorAll('.telemetry__block')).map((el) => ({ cls: String(el.className).replace('telemetry__block ', ''), display: getComputedStyle(el).display, opacity: getComputedStyle(el).opacity })),
    frame: { exists: !!frame, fxExists: !!fx, pe: frame ? getComputedStyle(frame).pointerEvents : null, fxPe: fx ? getComputedStyle(fx).pointerEvents : null, aria: frame ? frame.getAttribute('aria-hidden') : null, fxAria: fx ? fx.getAttribute('aria-hidden') : null, rect: R(frame), fxRect: R(fx), bars, corners, cornerHits, barHits },
    buttons,
  };
};

try {
  br = await launchR3({ width: 1280, height: 720, outDir });
  const { page } = br;
  await page.navigate(url);
  await page.waitForBoot();

  /* ================================================================
   * 0. Static a11y + pointer-events / hit-testing
   * ================================================================ */
  const a11y = await page.evaluateFn(() => {
    const isVisible = (el) => { const cs = getComputedStyle(el); const r = el.getBoundingClientRect(); return !el.closest('[hidden]') && cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0.5 && r.height > 0.5; };
    const ids = Array.from(document.querySelectorAll('[id]')).map((e) => e.id);
    const dupIds = [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))];
    const visibleButtons = Array.from(document.querySelectorAll('button')).filter(isVisible);
    const unnamedButtons = visibleButtons.filter((b) => !(b.getAttribute('aria-label') || b.textContent.replace(/\s+/g, '') || b.getAttribute('title'))).length;
    const nonTypeButtons = Array.from(document.querySelectorAll('button')).filter((b) => b.getAttribute('type') !== 'button').length;
    const unlabeledInputs = Array.from(document.querySelectorAll('input')).filter((el) => !(el.getAttribute('aria-label') || (el.labels && el.labels.length))).map((el) => el.id);
    const badLabelledby = Array.from(document.querySelectorAll('[aria-labelledby]')).filter((el) => !el.getAttribute('aria-labelledby').split(/\s+/).every((id) => document.getElementById(id))).length;
    const badIcons = Array.from(document.querySelectorAll('svg.icon')).filter((s) => s.getAttribute('aria-hidden') !== 'true' || s.getAttribute('focusable') === 'true').length;
    return { dupIds, unnamedButtons, nonTypeButtons, unlabeledInputs, badLabelledby, badIcons, lang: document.documentElement.lang, title: document.title };
  });
  check('a11y-static: unique ids, labelled buttons/inputs/dialogs, button[type=button], hidden SVGs, lang/title', a11y.dupIds.length === 0 && a11y.unnamedButtons === 0 && a11y.nonTypeButtons === 0 && a11y.unlabeledInputs.length === 0 && a11y.badLabelledby === 0 && a11y.badIcons === 0 && a11y.lang === 'ko' && a11y.title === '잔열: AFTERHEAT', a11y);

  // Pointer-events: title blank passes to canvas, title settings hits button, modal backdrop/inside hit
  const peTitle = await page.evaluateFn(() => {
    const hitEl = (el) => { const r = el.getBoundingClientRect(); const x = r.left + r.width / 2, y = r.top + r.height / 2; const h = document.elementFromPoint(x, y); return { ok: !!h && (h === el || el.contains(h)), hit: h ? `${h.tagName}#${h.id}` : null }; };
    const btn = document.querySelector('#btn-title-settings'); const blank = document.elementFromPoint(1120, 520);
    return { titlePE: getComputedStyle(document.querySelector('#title-screen')).pointerEvents, blankIsCanvas: !!blank && blank.id === 'game-canvas', settingsHit: hitEl(btn) };
  });
  await page.clickSelector('#btn-title-settings'); await page.nextFrames(4);
  const peModal = await page.evaluateFn(() => {
    const corner = document.elementFromPoint(20, 20); const inner = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
    return { layerPE: getComputedStyle(document.querySelector('#modal-layer')).pointerEvents, stackPE: getComputedStyle(document.querySelector('.modal-stack')).pointerEvents, modalPE: getComputedStyle(document.querySelector('#modal-settings')).pointerEvents, cornerBackdrop: !!corner && corner.classList.contains('modal-backdrop'), innerInModal: !!inner && !!inner.closest('#modal-settings') };
  });
  await page.esc(); await page.nextFrames(3);
  check('pointer-events (title/modal): blank title passes to canvas, title button hits itself; modal backdrop catches corners, modal content hits modal',
    peTitle.titlePE === 'none' && peTitle.blankIsCanvas && peTitle.settingsHit.ok && peModal.layerPE === 'auto' && peModal.stackPE === 'none' && peModal.modalPE === 'auto' && peModal.cornerBackdrop && peModal.innerInModal,
    { peTitle, peModal });

  /* ================================================================
   * 1. FB-19 (R3-01): tutorial right placement / auto-collapse / restore
   * ================================================================ */
  await fresh(page); await startNew(page, { dismiss: false });
  await page.screenshot('r3-r2-fb19-tutorial-1280x720');
  const fb19 = {};
  fb19.initial = { snap: await snap(page), rect: await rect(page, '#tutorial-panel'), topbar: await rect(page, '#topbar'), dock: await rect(page, '#prep-dock') };
  fb19.initial.hit = await page.evaluateFn(() => { const b = document.querySelector('#tutorial-panel [data-action="dismiss-tutorial"]'); const r = b.getBoundingClientRect(); const h = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return { inside: !!h && (h === b || b.contains(h)) }; });
  await blur(page); await page.digit(5); await page.nextFrames(4);
  fb19.baseOpen = { snap: await snap(page), tut: await rect(page, '#tutorial-panel'), base: await rect(page, '#base-panel') };
  await page.screenshot('r3-r2-fb19-base-open-tutorial-hidden');
  await page.esc(); await page.nextFrames(4);
  fb19.baseClosed = { snap: await snap(page), tut: await rect(page, '#tutorial-panel') };
  const s19 = await cellPoint(page, 'barricade', 'pt.x > 360 && pt.x < 900 && pt.y > 120');
  await page.digit(1); await page.clickPoint(s19.pt.x, s19.pt.y); await page.nextFrames(3); await page.clickPoint(s19.pt.x, s19.pt.y); await page.nextFrames(4);
  fb19.selected = { snap: await snap(page), tut: await rect(page, '#tutorial-panel'), card: await rect(page, '#selection-card') };
  await page.screenshot('r3-r2-fb19-selection-tutorial-hidden');
  await page.esc(); await page.nextFrames(4);
  fb19.deselected = { snap: await snap(page), tut: await rect(page, '#tutorial-panel') };
  await page.clickSelector('#tutorial-panel [data-action="dismiss-tutorial"]'); await page.nextFrames(4);
  fb19.dismissed = { snap: await snap(page) };
  await blur(page); await page.digit(5); await page.nextFrames(3);
  fb19.dismissedBaseOpen = { snap: await snap(page), tut: await rect(page, '#tutorial-panel') };
  await page.esc(); await page.nextFrames(3);
  fb19.dismissedBaseClosed = { snap: await snap(page), tut: await rect(page, '#tutorial-panel') };
  const tRect = fb19.initial.rect;
  check('FB-19: 1280×720 first-run tutorial is visible right-aligned, inside viewport, no overlap with topbar/prep dock; tutorial button is hit-testable', fb19.initial.snap.tutorialVisible && fb19.initial.snap.tutorialDomVisible && tRect.x > 640 && tRect.right <= 1280 && tRect.y >= 64 && tRect.bottom <= 720 - 112 && !intersect(tRect, fb19.initial.topbar) && !intersect(tRect, fb19.initial.dock) && fb19.initial.hit.inside, { tut: tRect, topbar: fb19.initial.topbar, dock: fb19.initial.dock, hit: fb19.initial.hit });
  check('FB-19: opening base panel suppresses tutorial (DOM hidden, ui.tutorialVisible stays true, zero overlap with base panel); closing restores it', fb19.baseOpen.snap.tutorialVisible === true && !fb19.baseOpen.snap.tutorialDomVisible && fb19.baseOpen.tut.display === 'none' && fb19.baseOpen.snap.basePanelOpen === true && !intersect(fb19.baseOpen.tut, fb19.baseOpen.base) && fb19.baseClosed.snap.tutorialVisible === true && fb19.baseClosed.snap.tutorialDomVisible === true, { baseOpen: fb19.baseOpen, baseClosed: fb19.baseClosed });
  check('FB-19: selecting a barricade suppresses tutorial (zero overlap with selection card); Esc restores it', fb19.selected.snap.tutorialVisible === true && !fb19.selected.snap.tutorialDomVisible && fb19.selected.snap.selected?.kind === 'barricade' && !intersect(fb19.selected.tut, fb19.selected.card) && fb19.deselected.snap.tutorialVisible === true && fb19.deselected.snap.tutorialDomVisible === true, { selected: { tut: fb19.selected.tut, card: fb19.selected.card, visible: fb19.selected.snap.tutorialDomVisible, uiTut: fb19.selected.snap.tutorialVisible }, deselected: fb19.deselected.snap.tutorialDomVisible });
  check('FB-19: dismissing tutorial persists seen and it never returns after base panel close', fb19.dismissed.snap.tutorialVisible === false && fb19.dismissed.snap.meta.tutorialSeen === true && fb19.dismissed.snap.lsMeta?.tutorialSeen === true && fb19.dismissedBaseOpen.snap.tutorialDomVisible === false && fb19.dismissedBaseClosed.snap.tutorialDomVisible === false, { meta: fb19.dismissed.snap.lsMeta, afterClose: fb19.dismissedBaseClosed.snap.tutorialDomVisible });

  /* ================================================================
   * 2. FB-20 (R3-02): focused interactive keys yield to native activation
   * ================================================================ */
  // Pure helper boundary checks against real DOM elements (in dev server module graph)
  const helper20 = await page.evaluate(`(async () => {
    const mod = await import('/src/integration/input.ts');
    const box = document.createElement('div'); box.style.cssText = 'position:fixed;left:-9999px;top:0;';
    box.innerHTML = '<button id="b">x</button><input id="i"><a id="a1" href="#x">a</a><a id="a2">a</a><div id="r" role="button">r</div><div id="t0" tabindex="0">t</div><div id="tm" tabindex="-1">t</div><div id="ce" contenteditable="true">c</div><div id="p">p</div><select id="s"><option>o</option></select><textarea id="ta"></textarea><summary id="sm">s</summary>';
    document.body.append(box);
    const tests = [
      ['BUTTON', 'b', true], ['INPUT', 'i', true], ['A[href]', 'a1', true], ['A(no href, default tabIndex 0)', 'a2', true], ['role=button', 'r', true], ['tabindex=0', 't0', true], ['tabindex=-1', 'tm', true], ['contenteditable', 'ce', true], ['plain div', 'p', false], ['SELECT', 's', true], ['TEXTAREA', 'ta', true], ['SUMMARY', 'sm', true],
    ];
    const results = tests.map(([name, id, expected]) => { const el = document.getElementById(id); const enterYield = mod.shouldYieldHotkeyToTarget(el, 'startWave'); const spaceYield = mod.shouldYieldHotkeyToTarget(el, 'togglePause'); const qYield = mod.shouldYieldHotkeyToTarget(el, 'flare'); const escYield = mod.shouldYieldHotkeyToTarget(el, 'escape'); return { name, expected, enterYield, spaceYield, qYield, escYield, ok: enterYield === expected && spaceYield === expected && qYield === expected && escYield === false }; });
    const bodyYield = mod.shouldYieldHotkeyToTarget(document.body, 'startWave');
    const canvas = document.querySelector('#game-canvas');
    const canvasYield = mod.shouldYieldHotkeyToTarget(canvas, 'startWave');
    box.remove();
    return { results, bodyYield, canvasYield, bad: results.filter((r) => !r.ok), allOk: results.every((r) => r.ok) && bodyYield === false && canvasYield === false };
  })()`);
  check('FB-20 helper: interactive tags/roles/[tabindex]/contenteditable yield Enter/Space/Q (never Escape); body & canvas do not yield', helper20.allOk, helper20);

  // Tutorial button Enter without blur: native dismiss (not wave start)
  await fresh(page); await startNew(page, { dismiss: false });
  await blur(page); await page.tab();
  const tutBtnFocus = await activeInfo(page);
  await page.enter(); await page.nextFrames(4);
  const afterTutEnter = await snap(page);
  check('FB-20: focused tutorial 닫기 button + Enter (no blur) dismisses tutorial natively; no wave start/pause', tutBtnFocus.tag === 'BUTTON' && tutBtnFocus.text === '닫기' && afterTutEnter.tutorialVisible === false && afterTutEnter.phase === 'prep' && afterTutEnter.paused === false && afterTutEnter.meta.tutorialSeen === true, { tutBtnFocus, after: { tutorialVisible: afterTutEnter.tutorialVisible, phase: afterTutEnter.phase, paused: afterTutEnter.paused, seen: afterTutEnter.meta.tutorialSeen } });
  // Tutorial button Space without blur: native dismiss as well
  await fresh(page); await startNew(page, { dismiss: false });
  await blur(page); await page.tab(); await page.tab(); // 닫기 -> 다시 보지 않기
  const tutBtn2Focus = await activeInfo(page);
  await page.space(); await page.nextFrames(4);
  const afterTutSpace = await snap(page);
  check('FB-20: focused tutorial 다시 보지 않기 button + Space (no blur) dismisses tutorial natively; not pause', tutBtn2Focus.tag === 'BUTTON' && tutBtn2Focus.text === '다시 보지 않기' && afterTutSpace.tutorialVisible === false && afterTutSpace.phase === 'prep' && afterTutSpace.paused === false, { tutBtn2Focus, after: { tutorialVisible: afterTutSpace.tutorialVisible, phase: afterTutSpace.phase, paused: afterTutSpace.paused } });

  // helper to Tab until predicate on activeInfo (real Tab)
  const tabUntil = async (page, pred, max = 16) => {
    const seq = [];
    for (let i = 0; i < max; i++) { await page.tab(); const a = await activeInfo(page); seq.push(descOf(a)); if (pred(a)) return { found: a, seq }; }
    return { found: null, seq };
  };

  // Base tool Enter: opens base panel (prep preserved) and doesn't start wave; then Enter toggles closed, Esc closes with focused button
  await fresh(page); await startNew(page);
  await blur(page);
  const baseTab = await tabUntil(page, (a) => a.cls.includes('tool-card--base'));
  await page.enter(); await page.nextFrames(4);
  const afterBaseEnter = await snap(page);
  const baseFocusAfterEnter = await activeInfo(page);
  await page.enter(); await page.nextFrames(4);
  const afterBaseEnter2 = await snap(page);
  await page.enter(); await page.nextFrames(3); // open again, then test Esc while focused button
  await page.esc(); await page.nextFrames(3);
  const afterBaseEsc = await snap(page);
  check('FB-20: focused 기지 강화 + Enter opens base panel (phase prep, no wave); second Enter toggles closed; Esc closes panel while focus stays on button',
    baseTab.found && afterBaseEnter.basePanelOpen === true && afterBaseEnter.phase === 'prep' && afterBaseEnter.paused === false && baseFocusAfterEnter.cls.includes('tool-card--base') && afterBaseEnter2.basePanelOpen === false && afterBaseEsc.basePanelOpen === false && afterBaseEsc.phase === 'prep',
    { tab: baseTab, afterEnter: { basePanelOpen: afterBaseEnter.basePanelOpen, phase: afterBaseEnter.phase, paused: afterBaseEnter.paused }, afterEnter2: { basePanelOpen: afterBaseEnter2.basePanelOpen }, afterEsc: { basePanelOpen: afterBaseEsc.basePanelOpen } });

  // Barricade tool Space toggles tool on/off natively
  await fresh(page); await startNew(page); await blur(page);
  const barTab = await tabUntil(page, (a) => a.cls.includes('tool-card') && !a.cls.includes('tool-card--base') && a.text.startsWith('바리게이트'));
  await page.space(); await page.nextFrames(3);
  const afterBarSpace = await snap(page);
  const barAria = await page.evaluate(`document.activeElement.getAttribute('aria-pressed')`);
  await page.space(); await page.nextFrames(3);
  const afterBarSpace2 = await snap(page);
  check('FB-20: focused 바리게이트 card + Space selects tool natively (paused=false, aria-pressed=true); second Space toggles off',
    barTab.found && afterBarSpace.activeTool === 'barricade' && afterBarSpace.paused === false && afterBarSpace.phase === 'prep' && barAria === 'true' && afterBarSpace2.activeTool === null && afterBarSpace2.paused === false,
    { tab: barTab, after: { activeTool: afterBarSpace.activeTool, paused: afterBarSpace.paused, ariaPressed: barAria }, after2: { activeTool: afterBarSpace2.activeTool, paused: afterBarSpace2.paused } });

  // Start wave button Enter starts wave natively
  await fresh(page); await startNew(page); await blur(page);
  const startTab = await tabUntil(page, (a) => a.id === 'btn-start-wave');
  await page.enter(); await page.nextFrames(5);
  const afterStartEnter = await snap(page);
  check('FB-20: focused 웨이브 시작 button + Enter starts wave 1 combat; focus drops to body once prep dock hides', startTab.found && afterStartEnter.phase === 'combat' && afterStartEnter.wave === 1, { tab: startTab, after: { phase: afterStartEnter.phase, wave: afterStartEnter.wave } });

  // Combat ability focused Enter/Space + Esc
  await fresh(page); await startNew(page); await blur(page); await page.enter();
  await page.waitFor(`window.__afterheatDebug.getState().phase === 'combat'`); await page.nextFrames(4); await blur(page);
  const flareTab = await tabUntil(page, (a) => a.cls.includes('ability-card') && a.text.startsWith('섬광탄'));
  await page.enter(); await page.nextFrames(3);
  const afterFlareEnter = await snap(page);
  const flarePressed = await page.evaluate(`document.activeElement.getAttribute('aria-pressed')`);
  await page.esc(); await page.nextFrames(3);
  const afterFlareEsc = await snap(page);
  await page.enter(); await page.nextFrames(3);
  const beforeFlareSpace = await snap(page);
  await page.space(); await page.nextFrames(4);
  const afterFlareSpace = await snap(page);
  check('FB-20: focused 섬광탄 card: Enter arms targeting (aria-pressed=true), Esc cancels via global Esc on focused button, Enter re-arms, Space activates button (cancel targeting) without pausing',
    flareTab.found && afterFlareEnter.activeAbility === 'flare' && afterFlareEnter.paused === false && flarePressed === 'true' && afterFlareEsc.activeAbility === null && beforeFlareSpace.activeAbility === 'flare' && afterFlareSpace.activeAbility === null && afterFlareSpace.paused === false, { tab: flareTab, afterEnter: { activeAbility: afterFlareEnter.activeAbility, paused: afterFlareEnter.paused, pressed: flarePressed }, afterEsc: { activeAbility: afterFlareEsc.activeAbility }, beforeSpace: { activeAbility: beforeFlareSpace.activeAbility }, afterSpace: { activeAbility: afterFlareSpace.activeAbility, paused: afterFlareSpace.paused } });
  // Overdrive focused Enter activates; Space on focused active card emits failure toast via native click (no pause)
  await blur(page); await page.enter(); await page.waitFor(`window.__afterheatDebug.getState().phase === 'combat'`);
  await blur(page);
  const odTab = await tabUntil(page, (a) => a.cls.includes('ability-card') && a.text.startsWith('집중 포화'));
  await page.enter(); await page.nextFrames(3);
  const afterOdEnter = await snap(page);
  const afterOdSpace = await (async () => { await page.space(); await page.nextFrames(3); return snap(page); })();
  check('FB-20: focused 집중 포화 card: Enter activates overdrive; Space activates button natively (cooldown toast, paused stays false, overdrive not reset)',
    odTab.found && afterOdEnter.od > 0 && afterOdEnter.cd.overdrive > 40 && afterOdEnter.paused === false && afterOdSpace.paused === false && afterOdSpace.od > 0 && afterOdSpace.od <= afterOdEnter.od && afterOdSpace.cd.overdrive <= afterOdEnter.cd.overdrive && afterOdSpace.toasts.some((t) => t.startsWith('집중 포화 쿨다운 중입니다')), { tab: odTab, afterEnter: { od: afterOdEnter.od, cd: afterOdEnter.cd, paused: afterOdEnter.paused }, afterSpace: { od: afterOdSpace.od, cd: afterOdSpace.cd, paused: afterOdSpace.paused, toasts: afterOdSpace.toasts } });

  // Pointer flow: click tool card -> click canvas cell places & blurs card -> Enter starts wave (global hotkey from body)
  await fresh(page); await startNew(page);
  const toolCenter = await page.evaluateFn(() => { const r = document.querySelector('.tool-card[data-tool="barricade"]').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
  await page.clickPoint(toolCenter.x, toolCenter.y); await page.nextFrames(2);
  const afterToolClick = await snap(page);
  const cellPtr = await cellPoint(page, 'barricade', 'pt.x > 360 && pt.x < 900 && pt.y > 120');
  await page.clickPoint(cellPtr.pt.x, cellPtr.pt.y); await page.nextFrames(3);
  const afterCanvasClick = { state: await snap(page), focus: await activeInfo(page) };
  await page.enter(); await page.nextFrames(4);
  const afterEnterPostPointer = await snap(page);
  check('FB-20 flow: pointer tool click -> canvas click places barricade, focus returns to body, Enter then starts wave via global shortcut', afterToolClick.activeTool === 'barricade' && afterCanvasClick.state.barricades === 1 && afterCanvasClick.state.scrap === 200 && afterCanvasClick.focus.tag === 'BODY' && afterEnterPostPointer.phase === 'combat', { tool: afterToolClick.activeTool, canvas: { barricades: afterCanvasClick.state.barricades, focus: afterCanvasClick.focus.tag }, afterEnter: afterEnterPostPointer.phase });

  // Body/canvas global shortcuts regression (Space pause/resume, F speed, digits, Q/Esc, 5)
  await fresh(page); await startNew(page); await blur(page);
  await page.key('f', 'KeyF', 70); await page.nextFrames(2); // prep: F ignored
  const fPrep = (await snap(page)).speed;
  await page.space(); await page.nextFrames(2); const pausedBySpace = await snap(page);
  await page.space(); await page.nextFrames(2); const resumedBySpace = await snap(page);
  await page.digit(1); const d1 = (await snap(page)).activeTool;
  await page.digit(1); const d1b = (await snap(page)).activeTool;
  await page.digit(2); const d2 = (await snap(page)).activeTool;
  await page.esc(); const d2b = (await snap(page)).activeTool;
  await page.digit(5); const d5 = (await snap(page)).basePanelOpen;
  await page.esc(); const d5b = (await snap(page)).basePanelOpen;
  await page.enter(); await page.waitFor(`window.__afterheatDebug.getState().phase === 'combat'`); await page.nextFrames(3); await blur(page);
  await page.key('f', 'KeyF', 70); await page.nextFrames(2); const fCombat = (await snap(page)).speed;
  await page.qkey(); await page.nextFrames(2); const qBody = (await snap(page)).activeAbility;
  await page.esc(); await page.nextFrames(2); const qEsc = (await snap(page)).activeAbility;
  await page.ekey(); await page.nextFrames(2); const eBody = await snap(page);
  check('regression hotkeys (body focus): prep F ignored; Space pause/resume; 1/2 tool toggle; Esc cancel; 5 base toggle; combat F=2x, Q arm/Esc cancel, E overdrive active',
    fPrep === 1 && pausedBySpace.paused === true && resumedBySpace.paused === false && d1 === 'barricade' && d1b === null && d2 === 'pistol' && d2b === null && d5 === true && d5b === false && fCombat === 2 && qBody === 'flare' && qEsc === null && eBody.od > 0 && eBody.cd.overdrive > 40,
    { fPrep, paused: pausedBySpace.paused, resumed: resumedBySpace.paused, d1, d1b, d2, d2b, d5, d5b, fCombat, qBody, qEsc, od: eBody.od });

  /* ================================================================
   * 3. FB-21 (R3-03): modal + end overlay focus trap, inert, restore, action guard
   * ================================================================ */
  const dialogCycle = async (dialogSel, titleSel, { label, openerSel, backgroundFocusSel, onContainerKeysCheck } = {}) => {
    // Click non-focusable heading: focus must move to the dialog container (never BODY).
    await page.clickCenter(titleSel);
    await page.nextFrames(2);
    const onContainer = await activeInfo(page);
    const inertWhile = await page.evaluate(`(${inertInPage.toString()})()`);
    const items = await page.evaluateFn(focusablesInPage, dialogSel);
    const itemsDesc = items.map(descOf);
    // Tab from container -> first; cycle forward N -> wraps to first, all inside dialog
    const forward = [];
    for (let i = 0; i <= items.length; i++) { await page.tab(); const a = await activeInfo(page); forward.push(a); }
    const forwardOk = forward.every((a) => a.inDialog && a.dialogId === dialogSel.replace(/^#/, '')) && descOf(forward[0]) === itemsDesc[0] && descOf(forward[items.length]) === itemsDesc[0];
    // click heading again to anchor container, Shift+Tab -> last; Tab -> first
    await page.clickCenter(titleSel); await page.nextFrames(2);
    const shiftContainer = [];
    await page.tab({ shift: true }); shiftContainer.push(await activeInfo(page));
    await page.tab(); shiftContainer.push(await activeInfo(page));
    const shiftOk = shiftContainer.every((a) => a.inDialog && a.dialogId === dialogSel.replace(/^#/, '')) && descOf(shiftContainer[0]) === itemsDesc[itemsDesc.length - 1] && descOf(shiftContainer[1]) === itemsDesc[0];
    // Shift+Tab from container cycles backward through every item and wraps to last
    await page.clickCenter(titleSel); await page.nextFrames(2);
    const backward = [];
    for (let i = 0; i <= items.length; i++) { await page.tab({ shift: true }); const a = await activeInfo(page); backward.push(a); }
    const backwardOk = backward.every((a) => a.inDialog && a.dialogId === dialogSel.replace(/^#/, '')) && descOf(backward[0]) === itemsDesc[itemsDesc.length - 1] && descOf(backward[items.length]) === itemsDesc[itemsDesc.length - 1];
    // Background focus attempt must not escape
    const bgAttempt = backgroundFocusSel ? await page.evaluateFn((sel) => {
      const el = document.querySelector(sel); const dialog = document.querySelector('.modal:not([hidden])') || document.querySelector('#end-overlay');
      let threw = false; try { el.focus(); } catch { threw = true; }
      const a = document.activeElement; return { threw, activeInsideDialog: !!a && (a === dialog || dialog.contains(a)), activeTag: a ? a.tagName : null, activeId: a ? a.id : '', inert: !!el.closest('[inert]') || el.inert === true };
    }, backgroundFocusSel) : null;
    // Enter/Space on focused dialog container must not trigger gameplay/overlay actions or close dialog
    await page.clickCenter(titleSel); await page.nextFrames(2);
    const beforeKeys = await snap(page);
    await page.enter(); await page.space(); await page.nextFrames(3);
    const afterKeys = await snap(page);
    const keysUnchanged = beforeKeys.phase === afterKeys.phase && beforeKeys.paused === afterKeys.paused && beforeKeys.modal === afterKeys.modal && beforeKeys.wave === afterKeys.wave && beforeKeys.activeTool === afterKeys.activeTool && beforeKeys.activeAbility === afterKeys.activeAbility && beforeKeys.screen === afterKeys.screen && afterKeys.totalTime === beforeKeys.totalTime && afterKeys.toasts.length === beforeKeys.toasts.length;
    // focusin containment: try focusing background then Tab
    await page.clickCenter(titleSel); await page.nextFrames(2);
    await page.tab(); const afterTry = await activeInfo(page);
    return { label, onContainer, inertWhile, items, forward: forward.map(descOf), forwardOk, shiftContainer: shiftContainer.map(descOf), shiftOk, backward: backward.map(descOf), backwardOk, bgAttempt, keysUnchanged, afterTry, pass: onContainer.isDialogContainer && onContainer.inDialog && forwardOk && shiftOk && backwardOk && (!bgAttempt || bgAttempt.activeInsideDialog) && keysUnchanged && afterTry.inDialog };
  };

  // --- Title settings modal (open keyboard-only, verify opener restore) ---
  await fresh(page); await blur(page);
  const titleSetTab = await tabUntil(page, (a) => a.id === 'btn-title-settings', 8);
  await page.enter(); await page.nextFrames(4);
  const tSettingsCycle = await dialogCycle('#modal-settings', '#modal-settings .modal__title', { label: 'title-settings', backgroundFocusSel: '#btn-title-new' });
  // Click background element programmatically (second layer: action guard) - should not start a game or close modal
  const bgClickProbe = await page.evaluate(`(() => { const el = document.querySelector('#btn-title-new'); el.click(); return true; })()`);
  await page.nextFrames(3);
  const afterBgClick = await snap(page);
  await page.esc(); await page.nextFrames(4);
  const afterSetEsc = { state: await snap(page), focus: await activeInfo(page), inert: await page.evaluate(`(${inertInPage.toString()})()`) };
  check('FB-21 title settings: heading click keeps focus on dialog container; forward/backward Tab cycles inside; background inert; Enter/Space on container no-op; background .click() cannot start game; Esc closes and restores opener/inert',
    tSettingsCycle.pass && bgClickProbe && afterBgClick.screen === 'title' && afterBgClick.modal === 'settings' && afterBgClick.tutorialDomVisible === false && afterSetEsc.state.screen === 'title' && afterSetEsc.state.modal === null && afterSetEsc.focus.id === 'btn-title-settings' && afterSetEsc.inert.title.inert === false && afterSetEsc.inert.hud.inert === false, { cycle: { pass: tSettingsCycle.pass, onContainer: descOf(tSettingsCycle.onContainer), items: tSettingsCycle.items.map((i) => i.id || i.cls), forwardOk: tSettingsCycle.forwardOk, shiftOk: tSettingsCycle.shiftOk, backwardOk: tSettingsCycle.backwardOk, bgAttempt: tSettingsCycle.bgAttempt, keysUnchanged: tSettingsCycle.keysUnchanged, inertWhile: tSettingsCycle.inertWhile }, afterBgClick: { screen: afterBgClick.screen, modal: afterBgClick.modal }, afterSetEsc: { modal: afterSetEsc.state.modal, focus: descOf(afterSetEsc.focus), inert: afterSetEsc.inert } });

  // --- Title help modal ---
  await page.clickSelector('#btn-title-help'); await page.nextFrames(4);
  const helpCycle = await dialogCycle('#modal-help', '#modal-help .modal__title', { label: 'title-help', backgroundFocusSel: '#btn-title-new' });
  await page.esc(); await page.nextFrames(4);
  const helpClosed = { state: await snap(page), focus: await activeInfo(page), inert: await page.evaluate(`(${inertInPage.toString()})()`) };
  check('FB-21 title help: trap/inert/container focus pass; Esc closes and restores opener #btn-title-help, inert cleared',
    helpCycle.pass && helpClosed.state.modal === null && helpClosed.focus.id === 'btn-title-help' && helpClosed.inert.title.inert === false && helpCycle.inertWhile.title.inert === true && helpCycle.inertWhile.hud.inert === true && helpCycle.inertWhile.tutorial.inert === true,
    { cycle: { pass: helpCycle.pass, onContainer: descOf(helpCycle.onContainer), inertWhile: helpCycle.inertWhile, bgAttempt: helpCycle.bgAttempt, keysUnchanged: helpCycle.keysUnchanged }, closed: { focus: descOf(helpClosed.focus), modal: helpClosed.state.modal } });

  // --- Playing pause modal ---
  await fresh(page); await startNew(page);
  await page.clickSelector('#btn-pause'); await page.nextFrames(4);
  const pauseOpened = { snap: await snap(page), focus: await activeInfo(page) };
  const pauseCycle = await dialogCycle('#modal-pause', '#modal-pause .modal__title', { label: 'pause', backgroundFocusSel: '#btn-start-wave' });
  await page.esc(); await page.nextFrames(4);
  const pauseClosed = { state: await snap(page), focus: await activeInfo(page), inert: await page.evaluate(`(${inertInPage.toString()})()`) };
  check('FB-21 pause modal: opens paused with focus inside; heading→container; trap cycles; background inert; Esc resumes, clears inert, restores opener #btn-pause',
    pauseOpened.snap.modal === 'pause' && pauseOpened.snap.paused === true && pauseOpened.focus.inModal && pauseCycle.pass && pauseClosed.state.modal === null && pauseClosed.state.paused === false && pauseClosed.focus.id === 'btn-pause' && pauseClosed.inert.hud.inert === false && pauseClosed.inert.title.inert === false,
    { opened: { modal: pauseOpened.snap.modal, paused: pauseOpened.snap.paused, focus: descOf(pauseOpened.focus) }, cycle: { pass: pauseCycle.pass, inertWhile: pauseCycle.inertWhile, bgAttempt: pauseCycle.bgAttempt, keysUnchanged: pauseCycle.keysUnchanged }, closed: { modal: pauseClosed.state.modal, paused: pauseClosed.state.paused, focus: descOf(pauseClosed.focus), inert: pauseClosed.inert } });

  // --- Pause -> settings modal (from pause) and return ---
  await page.clickSelector('#btn-pause'); await page.nextFrames(4);
  await page.clickSelector('#modal-pause [data-action="settings"]'); await page.nextFrames(4);
  const settingsFromPause = await dialogCycle('#modal-settings', '#modal-settings .modal__title', { label: 'settings-from-pause', backgroundFocusSel: '#btn-start-wave' });
  await page.esc(); await page.nextFrames(4);
  const backToPause = { state: await snap(page), pauseVisible: (await page.dom('#modal-pause')).visible, settingsVisible: (await page.dom('#modal-settings')).visible, focus: await activeInfo(page) };
  await page.esc(); await page.nextFrames(4);
  const resumedAfterPause = await snap(page);
  check('FB-21 pause→settings: trap/inert in settings; Esc returns to pause modal (still paused, visible); Esc resumes; no background activation', settingsFromPause.pass && backToPause.state.modal === 'pause' && backToPause.state.paused === true && backToPause.pauseVisible && !backToPause.settingsVisible && backToPause.focus.inModal && resumedAfterPause.modal === null && resumedAfterPause.paused === false, { cyclePass: settingsFromPause.pass, inertWhile: settingsFromPause.inertWhile, backToPause: { modal: backToPause.state.modal, paused: backToPause.state.paused, focus: descOf(backToPause.focus), pauseVisible: backToPause.pauseVisible }, resumed: { modal: resumedAfterPause.modal, paused: resumedAfterPause.paused } });

  // --- Pause -> confirmNew modal, cancel, then confirm label/actions remain modal-owned ---
  await page.clickSelector('#btn-pause'); await page.nextFrames(3);
  await page.clickSelector('#modal-pause [data-action="open-confirm-new"]'); await page.nextFrames(4);
  const confirmNewCycle = await dialogCycle('#modal-confirm-new', '#modal-confirm-new .modal__title', { label: 'confirmNew', backgroundFocusSel: '#btn-start-wave' });
  // click 취소 button (interactive) inside confirm -> returns pause
  const cnCancel = await page.evaluateFn(() => { const b = document.querySelector('#modal-confirm-new .modal__foot [data-action="close-modal"]'); const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, text: b.textContent.trim() }; });
  await page.clickPoint(cnCancel.x, cnCancel.y); await page.nextFrames(4);
  const afterCnCancel = { state: await snap(page), pauseVisible: (await page.dom('#modal-pause')).visible, focus: await activeInfo(page) };
  check('FB-21 confirmNew (from pause): trap/inert/container focus pass; 취소 click returns to pause modal (paused, no new game)', confirmNewCycle.pass && afterCnCancel.state.phase === 'prep' && afterCnCancel.state.modal === 'pause' && afterCnCancel.state.paused === true && afterCnCancel.pauseVisible && afterCnCancel.focus.inModal, { cycle: { pass: confirmNewCycle.pass, inertWhile: confirmNewCycle.inertWhile, bgAttempt: confirmNewCycle.bgAttempt, keysUnchanged: confirmNewCycle.keysUnchanged }, after: { modal: afterCnCancel.state.modal, paused: afterCnCancel.state.paused, focus: descOf(afterCnCancel.focus) } });

  // --- Pause -> confirmQuit modal trap + cancel ---
  await page.clickSelector('#modal-pause [data-action="open-confirm-quit"]'); await page.nextFrames(4);
  const confirmQuitCycle = await dialogCycle('#modal-confirm-quit', '#modal-confirm-quit .modal__title', { label: 'confirmQuit', backgroundFocusSel: '#btn-start-wave' });
  await page.esc(); await page.nextFrames(4);
  const afterCqCancel = { state: await snap(page), pauseVisible: (await page.dom('#modal-pause')).visible, focus: await activeInfo(page) };
  await page.esc(); await page.nextFrames(3);
  check('FB-21 confirmQuit (from pause): trap/inert/container focus pass; Esc cancel returns to pause modal; Esc resumes', confirmQuitCycle.pass && afterCqCancel.state.modal === 'pause' && afterCqCancel.state.paused === true && afterCqCancel.pauseVisible && afterCqCancel.focus.inModal, { cycle: { pass: confirmQuitCycle.pass, inertWhile: confirmQuitCycle.inertWhile, bgAttempt: confirmQuitCycle.bgAttempt, keysUnchanged: confirmQuitCycle.keysUnchanged }, after: { modal: afterCqCancel.state.modal, paused: afterCqCancel.state.paused, focus: descOf(afterCqCancel.focus) } });

  // --- End overlay (defeat): focus trap/inert/container; background focus & click blocked ---
  await fresh(page); await startNew(page); await blur(page); await page.enter();
  await page.waitFor(`window.__afterheatDebug.getState().phase === 'combat'`); await page.nextFrames(3);
  await page.evaluate(`window.__afterheatDebug.setBaseHp(0)`);
  await page.waitFor(`window.__afterheatDebug.getState().phase === 'defeat'`); await page.nextFrames(5);
  const defeatStart = { snap: await snap(page), focus: await activeInfo(page), inert: await page.evaluate(`(${inertInPage.toString()})()`) };
  const defeatCycle = await dialogCycle('#end-overlay', '.end-card__title', { label: 'defeat', backgroundFocusSel: '#btn-pause' });
  await page.clickCenter('.end-card__title'); await page.nextFrames(2);
  const bgClickDefeat = await page.evaluate(`(() => { const el = document.querySelector('#btn-pause'); el.click(); return true; })()`);
  await page.nextFrames(3);
  const afterBgDefeat = await snap(page);
  check('FB-21 defeat overlay: initial focus 다시 시작, HUD/title/tutorial inert; heading click→container; Tab/Shift+Tab cycles inside; background focus/.click() cannot pause/escape; Enter/Space on container no-op',
    defeatStart.snap.phase === 'defeat' && defeatStart.focus.id === 'btn-end-restart' && defeatStart.inert.hud.inert === true && defeatStart.inert.title.inert === true && defeatStart.inert.tutorial.inert === true && defeatStart.inert.end.inert === false && defeatCycle.pass && defeatCycle.inertWhile.hud.inert === true && bgClickDefeat && afterBgDefeat.paused === false && afterBgDefeat.modal === null && afterBgDefeat.phase === 'defeat' && afterBgDefeat.toasts.length === 0,
    { start: { focus: descOf(defeatStart.focus), inert: defeatStart.inert }, cycle: { pass: defeatCycle.pass, items: defeatCycle.items.map((i) => i.text), onContainer: descOf(defeatCycle.onContainer), forwardOk: defeatCycle.forwardOk, shiftOk: defeatCycle.shiftOk, backwardOk: defeatCycle.backwardOk, bgAttempt: defeatCycle.bgAttempt, keysUnchanged: defeatCycle.keysUnchanged }, afterBg: { paused: afterBgDefeat.paused, modal: afterBgDefeat.modal, toasts: afterBgDefeat.toasts } });

  // Pure actionGuard boundaries (FB-21/FB-22)
  const guardPure = await page.evaluate(`(async () => {
    const g = await import('/src/integration/actionGuard.ts');
    const base = { screen: 'playing', phase: 'prep', modal: null, returnModal: null, paused: false };
    const victory = { ...base, phase: 'victory' }; const defeat = { ...base, phase: 'defeat' };
    const endVictoryActions = [
      { type: 'continueEndless', exp: false }, { type: 'toTitle', exp: false }, { type: 'restartRun', exp: true },
      { type: 'openModal', exp: true }, { type: 'newGame', exp: true }, { type: 'selectTool', exp: true },
    ].map((x) => ({ type: x.type, blocked: g.shouldBlockAction({ type: x.type, modal: 'pause' }, victory), exp: x.exp }));
    const endDefeatActions = [
      { type: 'continueEndless', exp: true }, { type: 'toTitle', exp: false }, { type: 'restartRun', exp: false },
      { type: 'openModal', exp: true }, { type: 'startWave', exp: true }, { type: 'updateSetting', exp: true },
    ].map((x) => ({ type: x.type, blocked: g.shouldBlockAction({ type: x.type }, defeat), exp: x.exp }));
    const blockedModal = ['newGame','continue','startWave','selectTool','selectBase','selectAbility','restartRun','continueEndless','openModal'].map((type) => ({ type, blocked: g.shouldBlockAction({ type, modal: 'help' }, { ...base, modal: 'settings' }) }));
    const allowedModal = [
      { type: 'closeModal', blocked: g.shouldBlockAction({ type: 'closeModal' }, { ...base, modal: 'settings' }) },
      { type: 'updateSetting', blocked: g.shouldBlockAction({ type: 'updateSetting' }, { ...base, modal: 'settings' }) },
      { type: 'confirmNewGame', blocked: g.shouldBlockAction({ type: 'confirmNewGame' }, { ...base, modal: 'confirmNew' }) },
      { type: 'toTitle', blocked: g.shouldBlockAction({ type: 'toTitle' }, { ...base, modal: 'confirmQuit' }) },
      { type: 'openModal', modal: 'pause', blocked: g.shouldBlockAction({ type: 'openModal', modal: 'pause' }, { ...base, modal: 'settings', returnModal: 'pause' }) },
    ];
    return { endVictoryActions, endDefeatActions, blockedModal, allowedModal, ok: endVictoryActions.every((x) => x.blocked === x.exp) && endDefeatActions.every((x) => x.blocked === x.exp) && blockedModal.every((x) => x.blocked) && allowedModal.every((x) => !x.blocked) };
  })()`);
  check('FB-21/22 helper actionGuard: modal only allows modal-owned actions; victory/defeat only overlay actions; background newGame/continue/gameplay blocked', guardPure.ok, guardPure);

  /* ================================================================
   * 4. FB-22 (R3-04): victory/defeat keyboard isolation + overlay button activation
   * ================================================================ */
  // Defeat state currently open (focus is container after dialogCycle). Blur -> BODY, press keys
  await blur(page);
  const preKeys22 = await snap(page);
  for (const k of ['space', 'qkey', 'ekey', 'fkey', 'enter', 'esc']) { await page[k](); await page.nextFrames(1); }
  await page.digit(1); await page.nextFrames(1); await page.digit(5); await page.nextFrames(1);
  const postKeys22 = await snap(page);
  const activeAfterDefeatKeys = await activeInfo(page);
  check('FB-22: defeat overlay with body focus ignores Space/Q/E/F/Enter/Esc/digits (paused=false, modal=null, no toast, speed unchanged, phase defeat)',
    postKeys22.phase === 'defeat' && postKeys22.paused === false && postKeys22.modal === null && postKeys22.speed === preKeys22.speed && postKeys22.totalTime === preKeys22.totalTime && postKeys22.toasts.length === 0 && postKeys22.activeTool === null && postKeys22.activeAbility === null,
    { before: { speed: preKeys22.speed, totalTime: preKeys22.totalTime }, after: { paused: postKeys22.paused, modal: postKeys22.modal, speed: postKeys22.speed, totalTime: postKeys22.totalTime, toasts: postKeys22.toasts, activeTool: postKeys22.activeTool, activeAbility: postKeys22.activeAbility } });
  // Tab from BODY should get pulled back into overlay
  await page.tab(); await page.nextFrames(2);
  const tabFromBody = await activeInfo(page);
  check('FB-21: Tab from BODY while defeat overlay open is pulled back inside overlay (first focusable)', tabFromBody.inEnd && tabFromBody.id === 'btn-end-restart', { tabFromBody });
  // Space on focused 다시 시작 button activates restartRun natively
  await page.space(); await page.waitFor(`window.__afterheatDebug.getState().phase === 'prep'`); await page.nextFrames(4);
  const restarted = await snap(page);
  check('FB-22: focused 다시 시작 button + Space activates restartRun natively (fresh prep wave1, save recreated, meta kept, overlay hidden)', restarted.phase === 'prep' && restarted.wave === 1 && restarted.scrap === 220 && restarted.barricades === 0 && restarted.lsSave?.wave === 1 && restarted.meta.bestWave >= 1 && restarted.tutorialVisible === false, { phase: restarted.phase, wave: restarted.wave, scrap: restarted.scrap, saveWave: restarted.lsSave?.wave, meta: restarted.meta });

  // Defeat again -> Tab to 타이틀 -> Enter activates toTitle natively
  await blur(page); await page.enter(); await page.waitFor(`window.__afterheatDebug.getState().phase === 'combat'`); await page.nextFrames(2);
  await page.evaluate(`window.__afterheatDebug.setBaseHp(0)`); await page.waitFor(`window.__afterheatDebug.getState().phase === 'defeat'`); await page.nextFrames(5);
  const defFocus2 = await activeInfo(page);
  await page.tab(); const titleBtnFocus = await activeInfo(page);
  await page.enter(); await page.nextFrames(5);
  const titleAfterDefeat = { snap: await snap(page), focus: await activeInfo(page), continueVisible: !(await page.dom('#btn-title-continue')).hidden };
  check('FB-22: defeat overlay Tab→타이틀 button, Enter activates toTitle natively → title screen, save cleared (계속하기 hidden), focus on title primary', defFocus2.id === 'btn-end-restart' && titleBtnFocus.text === '타이틀' && titleAfterDefeat.snap.screen === 'title' && titleAfterDefeat.snap.hasSave === false && titleAfterDefeat.continueVisible === false && titleAfterDefeat.focus.id === 'btn-title-new', { defFocus2: descOf(defFocus2), titleBtnFocus: descOf(titleBtnFocus), titleAfterDefeat: { screen: titleAfterDefeat.snap.screen, hasSave: titleAfterDefeat.snap.hasSave, continueVisible: titleAfterDefeat.continueVisible, focus: descOf(titleAfterDefeat.focus) } });

  // Victory overlay keyboard isolation + Enter on continueEndless
  await fresh(page); await startNew(page); await page.evaluate(`window.__afterheatDebug.setPrepWave(12)`); await blur(page); await page.enter();
  await page.waitFor(`window.__afterheatDebug.getState().phase === 'combat'`); await page.nextFrames(3);
  await page.evaluate(`window.__afterheatDebug.skipCombatWave()`); await page.waitFor(`window.__afterheatDebug.getState().phase === 'victory'`); await page.nextFrames(5);
  const vicStart = { snap: await snap(page), focus: await activeInfo(page), inert: await page.evaluate(`(${inertInPage.toString()})()`) };
  await blur(page);
  const preVicKeys = await snap(page);
  for (const k of ['space', 'qkey', 'ekey', 'fkey', 'enter', 'esc']) { await page[k](); await page.nextFrames(1); }
  await page.digit(1); await page.nextFrames(1); await page.digit(5); await page.nextFrames(1);
  const postVicKeys = await snap(page);
  await page.tab(); const vicTabFromBody = await activeInfo(page);
  await page.enter(); await page.nextFrames(5);
  const endless = await snap(page);
  check('FB-22 victory overlay: initial focus 잔존 모드 계속 + background inert; body-focus keys ignored (paused false/no toast/no modal); Tab pulled in; Enter activates continueEndless → prep wave13 endless + autosave',
    vicStart.snap.phase === 'victory' && vicStart.focus.id === 'btn-end-continue' && vicStart.inert.hud.inert === true && vicStart.inert.title.inert === true && vicStart.inert.tutorial.inert === true && postVicKeys.phase === 'victory' && postVicKeys.paused === false && postVicKeys.modal === null && postVicKeys.speed === preVicKeys.speed && postVicKeys.toasts.length === 0 && vicTabFromBody.id === 'btn-end-continue' && endless.phase === 'prep' && endless.wave === 13 && endless.endless === true && endless.lsSave?.wave === 13 && endless.lsSave?.endless === true && endless.hasSave === true && endless.tutorialDomVisible === false,
    { start: { phase: vicStart.snap.phase, focus: descOf(vicStart.focus), inert: vicStart.inert }, afterKeys: { phase: postVicKeys.phase, paused: postVicKeys.paused, modal: postVicKeys.modal, speed: postVicKeys.speed, toasts: postVicKeys.toasts }, tabFromBody: descOf(vicTabFromBody), endless: { phase: endless.phase, wave: endless.wave, endless: endless.endless, save: endless.lsSave && { wave: endless.lsSave.wave, endless: endless.lsSave.endless } } });

  // Victory overlay cancel-free: Tab cycle buttons, click title focuses overlay container and buttons remain clickable? (we already consumed victory via continueEndless; test fresh later maybe not needed—defeat covered trap; but accept Tab/버튼 정상 on victory: check Tab from body reached continue; Enter continued; also test title button by fresh victory? Let's add quick victory -> title button via click or Space)
  await fresh(page); await startNew(page); await page.evaluate(`window.__afterheatDebug.setPrepWave(12)`); await blur(page); await page.enter();
  await page.waitFor(`window.__afterheatDebug.getState().phase === 'combat'`); await page.nextFrames(3); await page.evaluate(`window.__afterheatDebug.skipCombatWave()`);
  await page.waitFor(`window.__afterheatDebug.getState().phase === 'victory'`); await page.nextFrames(5);
  await page.clickCenter('.end-card__title'); await page.nextFrames(2);
  const vicContainer = await activeInfo(page);
  await page.tab(); const vicFirst = await activeInfo(page);
  await page.tab(); const vicSecond = await activeInfo(page);
  const vicBtns = [vicFirst, vicSecond].map((a) => a.text);
  await page.space(); await page.nextFrames(5); // focused 타이틀 -> activates toTitle
  const titleAfterVic = { snap: await snap(page), focus: await activeInfo(page) };
  check('FB-21/22 victory overlay: heading click→container focus; Tab cycles [잔존 모드 계속, 타이틀]; Space on focused 타이틀 activates toTitle → title (save cleared, continue hidden)',
    vicContainer.isDialogContainer && vicContainer.inDialog && vicFirst.id === 'btn-end-continue' && vicSecond.text === '타이틀' && titleAfterVic.snap.screen === 'title' && titleAfterVic.snap.hasSave === false && (await page.dom('#btn-title-continue')).hidden === true && titleAfterVic.focus.id === 'btn-title-new',
    { container: descOf(vicContainer), buttons: vicBtns, titleAfter: { screen: titleAfterVic.snap.screen, hasSave: titleAfterVic.snap.hasSave, focus: descOf(titleAfterVic.focus) } });

  /* ================================================================
   * 5. FB-23 (R3-05): flare invalid target feedback
   * ================================================================ */
  const flareHelper = await page.evaluate(`(async () => {
    const a = await import('/src/integration/actions.ts');
    const cases = [null, undefined, { x: NaN, y: 1 }, { x: Infinity, y: 1 }, { x: -0.01, y: 1 }, { x: 14.01, y: 1 }, { x: 1, y: -0.01 }, { x: 1, y: 10.01 }].map((t) => a.isFlareTargetInBounds(t));
    const valid = [{ x: 0, y: 0 }, { x: 14, y: 10 }, { x: 7.25, y: 5.5 }, { x: 2.3, y: 4.2 }].map((t) => a.isFlareTargetInBounds(t));
    return { message: a.FLARE_INVALID_TARGET_MESSAGE, invalidAllFalse: cases.every((v) => v === false), validAllTrue: valid.every((v) => v === true) };
  })()`);
  check('FB-23 helper: isFlareTargetInBounds rejects null/NaN/Infinity/out-of-grid and accepts edges 0..14/0..10 + message constant', flareHelper.invalidAllFalse && flareHelper.validAllTrue && flareHelper.message === '섬광탄을 터뜨릴 지점을 지정하세요.', flareHelper);

  await fresh(page); await startNew(page); await blur(page); await page.enter();
  await page.waitFor(`window.__afterheatDebug.getState().phase === 'combat'`); await page.nextFrames(3); await blur(page);
  await page.qkey(); await page.nextFrames(3);
  const fArm = await snap(page);
  const armCard = await page.evaluate(`({ pressed: document.querySelector('.ability-card[data-ability="flare"]').getAttribute('aria-pressed'), cls: document.querySelector('.ability-card[data-ability="flare"]').className })`);
  await page.clickPoint(520, 32); await page.nextFrames(3);
  const fBad = await snap(page);
  const fBadToast = await page.evaluateFn(() => { const t = document.querySelector('#toast-stack .toast'); return t ? { text: t.querySelector('.toast__text').textContent, tone: t.dataset.tone, cls: t.className } : null; });
  // Escape cancel keeps no cooldown
  await page.esc(); await page.nextFrames(3);
  const fCancel = await snap(page);
  check('FB-23: Q arm → click outside board shows error toast "섬광탄을 터뜨릴 지점을 지정하세요." (targeting stays armed, flare cooldown remains 0, no overdrive consumed); Esc cancel works',
    fArm.activeAbility === 'flare' && armCard.pressed === 'true' && fBad.activeAbility === 'flare' && fBad.cd.flare === 0 && fBad.od === 0 && fBadToast && fBadToast.text === '섬광탄을 터뜨릴 지점을 지정하세요.' && fBadToast.tone === 'error' && fCancel.activeAbility === null && fCancel.cd.flare === 0,
    { arm: { activeAbility: fArm.activeAbility, pressed: armCard.pressed }, afterBad: { activeAbility: fBad.activeAbility, cd: fBad.cd, od: fBad.od, toast: fBadToast }, afterCancel: { activeAbility: fCancel.activeAbility, cd: fCancel.cd.flare } });
  // Re-arm and fire valid click
  await page.qkey(); await page.nextFrames(3);
  const firePt = await page.evaluateFn(() => { const r = document.querySelector('#game-canvas').getBoundingClientRect(); return { x: r.left + r.width * 0.55, y: r.top + r.height * 0.52 }; });
  await page.clickPoint(firePt.x, firePt.y); await page.nextFrames(4);
  const fGood = await snap(page);
  check('FB-23: valid board click fires flare (targeting cleared, cooldown set ~35, success toast visible)', fGood.activeAbility === null && fGood.cd.flare > 30 && fGood.toasts.includes('섬광탄 발동 — 범위 내 감염자 기절'), { activeAbility: fGood.activeAbility, cd: fGood.cd, toasts: fGood.toasts });
  // Right-click cancel keeps cooldown 0
  await fresh(page); await startNew(page); await blur(page); await page.enter(); await page.waitFor(`window.__afterheatDebug.getState().phase === 'combat'`); await page.nextFrames(3); await blur(page);
  await page.qkey(); await page.nextFrames(2);
  const armR = (await snap(page)).activeAbility;
  await page.clickPoint(firePt.x, firePt.y, 'right'); await page.nextFrames(3);
  const afterR = await snap(page);
  check('FB-23 regression: right-click on canvas cancels flare targeting without consuming cooldown', armR === 'flare' && afterR.activeAbility === null && afterR.cd.flare === 0, { arm: armR, after: { activeAbility: afterR.activeAbility, cd: afterR.cd.flare } });

  /* ================================================================
   * 6. FB-25 (R3-07): contrast + computed token
   * ================================================================ */
  // Concept theme: neutral warm-gray + crimson tokens; verify AA contrast of faint/dim/red tokens and actual info labels.
  await fresh(page); await startNew(page); await blur(page); await page.digit(5); await page.nextFrames(4);
  const contrastInfo = await page.evaluateFn(() => {
    const item = (sel) => { const el = document.querySelector(sel); if (!el) return null; const cs = getComputedStyle(el); return { sel, color: cs.color, fontSize: cs.fontSize, text: (el.textContent || '').trim().slice(0, 24) }; };
    const root = getComputedStyle(document.documentElement);
    const hexToRgb = (hex) => { const h = hex.trim().replace('#', ''); const n = parseInt(h.length === 3 ? h.split('').map((c) => c + c).join('') : h, 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; };
    const parseColor = (s) => { if (s.startsWith('#')) return hexToRgb(s); const m = s.match(/\d+/g); return m ? m.slice(0, 3).map(Number) : [0, 0, 0]; };
    const lum = ([r, g, b]) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
    const ratio = (fg, bg) => { const l1 = lum(fg), l2 = lum(bg); return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05); };
    const tokens = { faint: root.getPropertyValue('--faint').trim(), textFaint: root.getPropertyValue('--text-faint').trim(), dim: root.getPropertyValue('--dim').trim(), ink: root.getPropertyValue('--ink').trim(), inkStrong: root.getPropertyValue('--ink-strong').trim(), red: root.getPropertyValue('--red').trim(), redBright: root.getPropertyValue('--red-bright').trim(), redInk: root.getPropertyValue('--red-ink').trim(), focus: root.getPropertyValue('--focus').trim() };
    const surfaces = { panel: [5, 5, 5], panelStrong: [11, 11, 12], trackTop: [18, 18, 19], raised: [26, 26, 26], high: [33, 33, 33] };
    const ratiosFor = (rgb) => Object.fromEntries(Object.entries(surfaces).map(([k, v]) => [k, +ratio(rgb, v).toFixed(2)]));
    const faintRgb = hexToRgb(tokens.faint);
    const ratios = ratiosFor(faintRgb);
    const redRatios = ratiosFor(hexToRgb(tokens.redBright));
    const redInkRatios = ratiosFor(hexToRgb(tokens.redInk));
    const dimRatios = ratiosFor(hexToRgb(tokens.dim));
    const baseLabel = item('.track-card__line .micro-label'); const toolUnit = item('.dock .tool-card__unit');
    const selectionEl = document.querySelector('#sel-next-label'); const selectionLabel = selectionEl ? { color: getComputedStyle(selectionEl).color, fontSize: getComputedStyle(selectionEl).fontSize } : null;
    const labelRgb = parseColor(baseLabel.color); const labelRatios = ratiosFor(labelRgb);
    return { tokens, faintRgb, ratios, minRatio: Math.min(...Object.values(ratios)), labelRgb, labelRatios, minLabelRatio: Math.min(...Object.values(labelRatios)), redRatios, minRed: Math.min(...Object.values(redRatios)), redInkRatios, minRedInk: Math.min(...Object.values(redInkRatios)), dimRatios, minDim: Math.min(...Object.values(dimRatios)), items: { baseLabel, toolUnit, selectionLabel } };
  });
  check('FB-25 concept theme contrast: --faint #98938d / rgb(152,147,141) ≥4.5:1 on all dark surfaces (min 5.29), info micro labels use faint/dim tokens at new 9/10px sizes; red-bright/red-ink accents ≥4.5:1',
    contrastInfo.tokens.faint.toLowerCase() === '#98938d' && contrastInfo.faintRgb.join(',') === '152,147,141' && contrastInfo.tokens.focus.toLowerCase() === '#f2f0ec' && contrastInfo.minRatio >= 4.5 && contrastInfo.minLabelRatio >= 4.5 && contrastInfo.minRed >= 4.5 && contrastInfo.minRedInk >= 7 && contrastInfo.minDim >= 4.5 && contrastInfo.items.baseLabel.color === 'rgb(152, 147, 141)' && contrastInfo.items.baseLabel.fontSize === '9px' && contrastInfo.items.toolUnit.color === 'rgb(184, 179, 173)' && contrastInfo.items.toolUnit.fontSize === '10px' && contrastInfo.items.selectionLabel && contrastInfo.items.selectionLabel.color === 'rgb(184, 179, 173)' && contrastInfo.items.selectionLabel.fontSize === '9px', contrastInfo);

  /* ================================================================
   * 7. FB-26 (R3-08): aria-disabled buttons + mouse/keyboard failure toast + state unchanged
   * ================================================================ */
  const toastHas = async (page, sub) => (await toastTexts(page)).some((t) => t.includes(sub));
  const waitToastGone = async (page, sub, timeout = 3600) => { const end = Date.now() + timeout; while (Date.now() < end) { if (!(await toastHas(page, sub))) return true; await delay(100); } return false; };

  // 7a. Barricade unaffordable upgrade (scrap 95 < cost 130)
  await fresh(page); await startNew(page);
  const b26 = await cellPoint(page, 'barricade', 'pt.x > 360 && pt.x < 1000 && pt.y > 100');
  await blur(page); await page.digit(1); await page.clickPoint(b26.pt.x, b26.pt.y); await page.nextFrames(3); await page.clickPoint(b26.pt.x, b26.pt.y); await page.nextFrames(4);
  await page.clickSelector('#btn-sel-upgrade'); await page.nextFrames(3);
  await page.clickSelector('#btn-sel-upgrade'); await page.nextFrames(3); // tier 1->2->3, scrap 95
  const pre26a = await snap(page);
  const btnInfo26a = await page.evaluate(`(() => { const b = document.querySelector('#btn-sel-upgrade'); const cs = getComputedStyle(b); return { aria: b.getAttribute('aria-disabled'), disabled: b.disabled, tabIndex: b.tabIndex, label: b.textContent.replace(/\\s+/g, ' ').trim(), ariaLabel: b.getAttribute('aria-label'), cursor: cs.cursor, opacity: cs.opacity }; })()`);
  await page.clickCenter('#btn-sel-upgrade'); await page.nextFrames(3);
  const post26a = await snap(page);
  const focus26a = await activeInfo(page);
  const toast26a = await page.evaluate(`Array.from(document.querySelectorAll('#toast-stack .toast')).slice(-1).map((el) => ({ text: el.querySelector('.toast__text').textContent, tone: el.dataset.tone }))[0]`);
  check('FB-26 barricade upgrade (insufficient scrap): aria-disabled=true, native disabled=false, focusable, label "강화 · 잔해 부족"; mouse click shows 잔해 부족 error toast and leaves scrap/tier/hp/investment unchanged',
    pre26a.scrap === 95 && pre26a.buildings.barricades[0].tier === 3 && btnInfo26a.aria === 'true' && btnInfo26a.disabled === false && btnInfo26a.tabIndex >= 0 && btnInfo26a.label === '강화 · 잔해 부족' && post26a.scrap === 95 && post26a.buildings.barricades[0].tier === 3 && post26a.buildings.barricades[0].hp === 480 && post26a.buildings.barricades[0].maxHp === 480 && post26a.buildings.barricades[0].totalInvested === 125 && toast26a?.text === '잔해가 부족합니다.' && toast26a?.tone === 'error' && focus26a.id === 'btn-sel-upgrade',
    { pre: { scrap: pre26a.scrap, tier: pre26a.buildings.barricades[0] }, btn: btnInfo26a, post: { scrap: post26a.scrap, tier: post26a.buildings.barricades[0] }, toast: toast26a, focus: descOf(focus26a) });

  // 7b. Base panel unaffordable tracks + repair none (fresh prep, scrap 60 after armory Lv1 + survivors Lv1)
  await fresh(page); await startNew(page); await blur(page); await page.digit(5); await page.nextFrames(4);
  await page.clickSelector('.track-card[data-track="armory"] [data-role="buy"]'); await page.nextFrames(3);
  await page.clickSelector('.track-card[data-track="survivors"] [data-role="buy"]'); await page.nextFrames(3);
  const pre26b = await snap(page);
  const baseBtns26 = await page.evaluate(`Array.from(document.querySelectorAll('.track-card [data-role="buy"]')).map((b) => ({ track: b.closest('.track-card').dataset.track, aria: b.getAttribute('aria-disabled'), disabled: b.disabled, tabIndex: b.tabIndex, text: b.textContent.replace(/\\s+/g, ' ').trim(), ariaLabel: b.getAttribute('aria-label') }))`);
  const repInfo26 = await page.evaluate(`(() => { const b = document.querySelector('#btn-repair-all'); return { aria: b.getAttribute('aria-disabled'), disabled: b.disabled, tabIndex: b.tabIndex, text: b.textContent.replace(/\\s+/g, ' ').trim(), ariaLabel: b.getAttribute('aria-label'), describedBy: b.getAttribute('aria-describedby') }; })()`);
  // click fortify (unaffordable)
  await page.clickCenter('.track-card[data-track="fortify"] [data-role="buy"]'); await page.nextFrames(3);
  const afterFortify26 = { snap: await snap(page), toast: await page.evaluate(`Array.from(document.querySelectorAll('#toast-stack .toast')).slice(-1).map((el) => ({ text: el.querySelector('.toast__text').textContent, tone: el.dataset.tone }))[0]`), focus: await activeInfo(page) };
  // click repair-all (nothing to repair)
  await page.clickCenter('#btn-repair-all'); await page.nextFrames(3);
  const afterRepair26 = { snap: await snap(page), toasts: await toastTexts(page) };
  check('FB-26 base tracks (scrap 60): fortify/armory/survivors buttons aria-disabled=true, native disabled=false, focusable, labels show 잔해 부족; fortify click shows 잔해 부족 toast, levels/scrap/core unchanged',
    pre26b.scrap === 60 && baseBtns26.length === 3 && baseBtns26.every((b) => b.aria === 'true' && b.disabled === false && b.tabIndex >= 0 && b.text === '강화 · 잔해 부족') && afterFortify26.toast?.text === '잔해가 부족합니다.' && afterFortify26.toast?.tone === 'error' && afterFortify26.snap.scrap === 60 && afterFortify26.snap.base.levels.fortify === 0 && afterFortify26.snap.base.levels.armory === 1 && afterFortify26.snap.base.levels.survivors === 1 && afterFortify26.snap.base.maxHp === 100 && afterFortify26.focus.cls.includes('btn--track'),
    { pre: { scrap: pre26b.scrap, levels: pre26b.base.levels }, btns: baseBtns26, afterFortify: { toast: afterFortify26.toast, scrap: afterFortify26.snap.scrap, levels: afterFortify26.snap.base.levels }, focus: descOf(afterFortify26.focus) });
  check('FB-26 repair (nothing damaged): aria-disabled=true/focusable label 보수 불필요 + click shows "보수할 바리게이트가 없습니다." toast, state unchanged',
    repInfo26.aria === 'true' && repInfo26.disabled === false && repInfo26.tabIndex >= 0 && repInfo26.text.includes('보수 불필요') && repInfo26.describedBy === 'repair-btn-cost' && afterRepair26.toasts.includes('보수할 바리게이트가 없습니다.') && afterRepair26.snap.scrap === 60,
    { btn: repInfo26, toasts: afterRepair26.toasts, scrap: afterRepair26.snap.scrap });

  // 7c. Repair unaffordable with damaged barricade + scrap 0 via valid save (Game API)
  await page.evaluate(`(async () => {
    const { Game } = await import('/src/game/game.ts');
    const g = Game.newGame(777); const cell = g.getValidCells('barricade')[0]; g.placeBarricade(cell);
    const s = g.toSave(); s.barricades[0].hp = 90; s.scrap = 0;
    localStorage.setItem('zdefence.save.v1', JSON.stringify(s)); return true;
  })()`);
  await page.navigate(url); await page.waitForBoot();
  await page.clickSelector('#btn-title-continue'); await page.waitFor(`window.__afterheatDebug.getScreen() === 'playing'`); await page.nextFrames(4);
  // tutorial likely visible (meta fresh); dismiss via keyboard path or click
  if ((await page.dom('#tutorial-panel')).visible) { await page.clickSelector('#tutorial-panel [data-action="dismiss-tutorial"]'); await page.nextFrames(3); }
  await blur(page); await page.digit(5); await page.nextFrames(4);
  const preRepairDam = await snap(page);
  const repDamInfo = await page.evaluate(`(() => { const b = document.querySelector('#btn-repair-all'); return { aria: b.getAttribute('aria-disabled'), disabled: b.disabled, tabIndex: b.tabIndex, label: document.querySelector('#repair-btn-cost').textContent, ariaLabel: b.getAttribute('aria-label'), cost: document.querySelector('#repair-cost').textContent }; })()`);
  await page.clickCenter('#btn-repair-all'); await page.nextFrames(3);
  const afterRepairDam = { snap: await snap(page), toast: await page.evaluate(`Array.from(document.querySelectorAll('#toast-stack .toast')).slice(-1).map((el) => ({ text: el.querySelector('.toast__text').textContent, tone: el.dataset.tone }))[0]`) };
  check('FB-26 repair (damaged barricade hp 90/110, cost 1, scrap 0): aria-disabled=true/focusable, label 잔해 부족 · 1; click shows 잔해 부족 toast, hp/scrap unchanged',
    preRepairDam.scrap === 0 && preRepairDam.buildings.barricades[0].hp === 90 && repDamInfo.aria === 'true' && repDamInfo.disabled === false && repDamInfo.tabIndex >= 0 && repDamInfo.label === '잔해 부족 · 1' && repDamInfo.cost === '1' && afterRepairDam.snap.scrap === 0 && afterRepairDam.snap.buildings.barricades[0].hp === 90 && afterRepairDam.toast?.text === '잔해가 부족합니다.' && afterRepairDam.toast?.tone === 'error',
    { pre: { scrap: preRepairDam.scrap, b: preRepairDam.buildings.barricades[0] }, btn: repDamInfo, after: { scrap: afterRepairDam.snap.scrap, hp: afterRepairDam.snap.buildings.barricades[0].hp, toast: afterRepairDam.toast } });

  // 7d. Max states with valid save scrap 5000: base max, barricade tier4 max, tower Lv4 max
  await page.evaluate(`(async () => {
    const { Game } = await import('/src/game/game.ts');
    const g = Game.newGame(888); const s = g.toSave(); s.scrap = 5000;
    localStorage.setItem('zdefence.save.v1', JSON.stringify(s));
    localStorage.setItem('zdefence.meta.v1', JSON.stringify({ bestWave: 0, clears: 0, totalKills: 0, tutorialSeen: true }));
    return true;
  })()`);
  await page.navigate(url); await page.waitForBoot();
  await page.clickSelector('#btn-title-continue'); await page.waitFor(`window.__afterheatDebug.getScreen() === 'playing'`); await page.nextFrames(4);
  await blur(page); await page.digit(5); await page.nextFrames(4);
  // buy fortify 3x -> max
  for (let i = 0; i < 3; i++) { await page.clickSelector('.track-card[data-track="fortify"] [data-role="buy"]'); await page.nextFrames(2); }
  const preBaseMax = await snap(page);
  const baseMaxBtn = await page.evaluate(`(() => { const b = document.querySelector('.track-card[data-track="fortify"] [data-role="buy"]'); return { aria: b.getAttribute('aria-disabled'), disabled: b.disabled, tabIndex: b.tabIndex, text: b.textContent.trim(), ariaLabel: b.getAttribute('aria-label') }; })()`);
  await page.clickCenter('.track-card[data-track="fortify"] [data-role="buy"]'); await page.nextFrames(3);
  const postBaseMax = { snap: await snap(page), toast: await page.evaluate(`Array.from(document.querySelectorAll('#toast-stack .toast')).slice(-1).map((el) => ({ text: el.querySelector('.toast__text').textContent, tone: el.dataset.tone }))[0]`) };
  check('FB-26 base track maxed (fortify Lv3): aria-disabled=true/focusable, label 최대; click shows "이미 최대 레벨입니다." toast, levels/scrap/base unchanged',
    preBaseMax.base.levels.fortify === 3 && baseMaxBtn.aria === 'true' && baseMaxBtn.disabled === false && baseMaxBtn.tabIndex >= 0 && baseMaxBtn.text === '최대' && postBaseMax.toast?.text === '이미 최대 레벨입니다.' && postBaseMax.toast?.tone === 'error' && postBaseMax.snap.base.levels.fortify === 3 && postBaseMax.snap.scrap === preBaseMax.scrap && postBaseMax.snap.base.maxHp === preBaseMax.base.maxHp,
    { btn: baseMaxBtn, pre: { scrap: preBaseMax.scrap, levels: preBaseMax.base.levels, maxHp: preBaseMax.base.maxHp }, post: { toast: postBaseMax.toast, scrap: postBaseMax.snap.scrap, levels: postBaseMax.snap.base.levels } });
  await page.esc(); await page.nextFrames(3);

  // Barricade to tier4 max (cost 20+35+70+130=255); click max -> toast; focusable; wait toast expire; Enter on focused button -> same toast
  const b26m = await cellPoint(page, 'barricade', 'pt.x > 360 && pt.x < 1000 && pt.y > 100');
  await blur(page); await page.digit(1); await page.clickPoint(b26m.pt.x, b26m.pt.y); await page.nextFrames(3); await page.clickPoint(b26m.pt.x, b26m.pt.y); await page.nextFrames(4);
  for (let i = 0; i < 3; i++) { await page.clickSelector('#btn-sel-upgrade'); await page.nextFrames(3); }
  const preBarMax = await snap(page);
  const barMaxInfo = await page.evaluate(`(() => { const b = document.querySelector('#btn-sel-upgrade'); return { aria: b.getAttribute('aria-disabled'), disabled: b.disabled, tabIndex: b.tabIndex, text: b.textContent.replace(/\\s+/g, ' ').trim(), ariaLabel: b.getAttribute('aria-label') }; })()`);
  await page.clickCenter('#btn-sel-upgrade'); await page.nextFrames(3);
  const postBarMax = { snap: await snap(page), toast: await page.evaluate(`Array.from(document.querySelectorAll('#toast-stack .toast')).slice(-1).map((el) => ({ text: el.querySelector('.toast__text').textContent, tone: el.dataset.tone }))[0]`), focus: await activeInfo(page) };
  const barToastGone = await waitToastGone(page, '이미 최대 단계입니다.');
  await page.enter(); await page.nextFrames(3);
  const postBarMaxEnter = { snap: await snap(page), toast: await page.evaluate(`Array.from(document.querySelectorAll('#toast-stack .toast')).slice(-1).map((el) => ({ text: el.querySelector('.toast__text').textContent, tone: el.dataset.tone }))[0]`), focus: await activeInfo(page) };
  check('FB-26 barricade maxed (tier4): aria-disabled=true/focusable label 최대; mouse click shows "이미 최대 단계입니다." toast, state unchanged; after toast expires Enter on still-focused button shows the same toast with unchanged state',
    preBarMax.buildings.barricades[0].tier === 4 && barMaxInfo.aria === 'true' && barMaxInfo.disabled === false && barMaxInfo.tabIndex >= 0 && barMaxInfo.text === '최대' && postBarMax.toast?.text === '이미 최대 단계입니다.' && postBarMax.toast?.tone === 'error' && postBarMax.focus.id === 'btn-sel-upgrade' && postBarMax.snap.scrap === preBarMax.scrap && postBarMax.snap.buildings.barricades[0].tier === 4 && postBarMax.snap.buildings.barricades[0].hp === preBarMax.buildings.barricades[0].hp && postBarMax.snap.buildings.barricades[0].maxHp === preBarMax.buildings.barricades[0].maxHp && barToastGone && postBarMaxEnter.toast?.text === '이미 최대 단계입니다.' && postBarMaxEnter.snap.scrap === preBarMax.scrap && postBarMaxEnter.snap.buildings.barricades[0].tier === 4 && postBarMaxEnter.snap.buildings.barricades[0].hp === preBarMax.buildings.barricades[0].hp,
    { btn: barMaxInfo, pre: { scrap: preBarMax.scrap, b: preBarMax.buildings.barricades[0] }, afterClick: { toast: postBarMax.toast, scrap: postBarMax.snap.scrap, b: postBarMax.snap.buildings.barricades[0], focus: descOf(postBarMax.focus) }, toastGone: barToastGone, afterEnter: { toast: postBarMaxEnter.toast, scrap: postBarMaxEnter.snap.scrap, b: postBarMaxEnter.snap.buildings.barricades[0], focus: descOf(postBarMaxEnter.focus) } });
  await page.esc(); await page.nextFrames(3);

  // Tower pistol Lv4 max; click max -> toast; state unchanged
  const pad26 = await cellPoint(page, 'pistol', 'pt.x > 360 && pt.x < 1100 && pt.y > 100');
  await blur(page); await page.digit(2); await page.clickPoint(pad26.pt.x, pad26.pt.y); await page.nextFrames(3); await page.clickPoint(pad26.pt.x, pad26.pt.y); await page.nextFrames(4);
  for (let i = 0; i < 3; i++) { await page.clickSelector('#btn-sel-upgrade'); await page.nextFrames(3); }
  const preTowerMax = await snap(page);
  // wait until previous "이미 최대 레벨입니다." (base max) toast is gone so tower's toast is attributable
  const baseLevelToastGone = await waitToastGone(page, '이미 최대 레벨입니다.', 3200);
  const towerMaxInfo = await page.evaluate(`(() => { const b = document.querySelector('#btn-sel-upgrade'); return { aria: b.getAttribute('aria-disabled'), disabled: b.disabled, tabIndex: b.tabIndex, text: b.textContent.replace(/\\s+/g, ' ').trim(), ariaLabel: b.getAttribute('aria-label') }; })()`);
  const twBefore = await page.evaluate(`document.querySelectorAll('#toast-stack .toast').length`);
  await page.clickCenter('#btn-sel-upgrade'); await page.nextFrames(3);
  const postTowerMax = { snap: await snap(page), toast: await page.evaluate(`Array.from(document.querySelectorAll('#toast-stack .toast')).slice(-1).map((el) => ({ text: el.querySelector('.toast__text').textContent, tone: el.dataset.tone }))[0]`), toastCount: await page.evaluate(`document.querySelectorAll('#toast-stack .toast').length`) };
  check('FB-26 tower Lv4 maxed: aria-disabled=true/focusable label 최대; click shows "이미 최대 레벨입니다." error toast, level/scrap/investment unchanged',
    preTowerMax.buildings.towers[0].level === 4 && towerMaxInfo.aria === 'true' && towerMaxInfo.disabled === false && towerMaxInfo.tabIndex >= 0 && towerMaxInfo.text === '최대' && towerMaxInfo.ariaLabel === '강화 불가, 최대 단계' && baseLevelToastGone && postTowerMax.toast?.text === '이미 최대 레벨입니다.' && postTowerMax.toast?.tone === 'error' && postTowerMax.toastCount >= twBefore + 1 && postTowerMax.snap.scrap === preTowerMax.scrap && postTowerMax.snap.buildings.towers[0].level === 4 && postTowerMax.snap.buildings.towers[0].totalInvested === preTowerMax.buildings.towers[0].totalInvested,
    { btn: towerMaxInfo, pre: { scrap: preTowerMax.scrap, tower: preTowerMax.buildings.towers[0] }, baseToastGone: baseLevelToastGone, beforeCount: twBefore, after: { toast: postTowerMax.toast, count: postTowerMax.toastCount, scrap: postTowerMax.snap.scrap, tower: postTowerMax.snap.buildings.towers[0] } });
  await page.esc(); await page.nextFrames(3);

  // 7e. Combat abilities: flare on cooldown (mouse click + Enter on focused button), overdrive active/cooldown mouse click
  await fresh(page); await startNew(page); await page.evaluate(`window.__afterheatDebug.setPrepWave(12)`); await blur(page); await page.enter();
  await page.waitFor(`window.__afterheatDebug.getState().phase === 'combat'`); await page.waitFor(`window.__afterheatDebug.getState().enemies.length > 0`, 8000);
  await blur(page); await page.qkey(); await page.nextFrames(3);
  // ensure a valid board click via find point (canvas center-ish) fires flare
  const c26 = await page.evaluateFn(() => { const r = document.querySelector('#game-canvas').getBoundingClientRect(); return { x: r.left + r.width * 0.55, y: r.top + r.height * 0.52 }; });
  await page.clickPoint(c26.x, c26.y); await page.nextFrames(3);
  const fFire26 = await snap(page);
  const flareBtnInfo = await page.evaluate(`(() => { const b = document.querySelector('.ability-card[data-ability="flare"]'); return { aria: b.getAttribute('aria-disabled'), disabled: b.disabled, tabIndex: b.tabIndex, cls: b.className, status: b.querySelector('[data-role="status"]').textContent }; })()`);
  const fPre = await snap(page);
  await page.clickCenter('.ability-card[data-ability="flare"]'); await page.nextFrames(2);
  const fPost = await snap(page);
  const fToast = await page.evaluate(`Array.from(document.querySelectorAll('#toast-stack .toast')).slice(-1).map((el) => ({ text: el.querySelector('.toast__text').textContent, tone: el.dataset.tone }))[0]`);
  const fFocus = await activeInfo(page);
  const fToastGone = await waitToastGone(page, '섬광탄 쿨다운 중입니다');
  await page.enter(); await page.nextFrames(2);
  const fPostEnter = await snap(page);
  const fToastEnter = await page.evaluate(`Array.from(document.querySelectorAll('#toast-stack .toast')).slice(-1).map((el) => ({ text: el.querySelector('.toast__text').textContent, tone: el.dataset.tone }))[0]`);
  // cooldown message numeric check: ceil at click time near fPre.cd
  const fMsgOk = /^섬광탄 쿨다운 중입니다 \(\d+초\)\.$/.test(fToast?.text || '');
  const fEnterMsgOk = /^섬광탄 쿨다운 중입니다 \(\d+초\)\.$/.test(fToastEnter?.text || '');
  check('FB-26 flare cooldown: card aria-disabled=true/native disabled=false/focusable + is-cooldown; mouse click shows cooldown toast (not resetting cooldown); after toast expires Enter on focused card shows same cooldown toast; state stays unchanged',
    fFire26.cd.flare > 30 && flareBtnInfo.aria === 'true' && flareBtnInfo.disabled === false && flareBtnInfo.tabIndex >= 0 && flareBtnInfo.cls.includes('is-cooldown') && fPost.activeAbility === null && fPost.od === 0 && fPost.cd.flare <= fPre.cd.flare && fPre.cd.flare - fPost.cd.flare < 1.2 && fMsgOk && fToast.tone === 'error' && fFocus.cls.includes('ability-card') && fToastGone && fPostEnter.activeAbility === null && fPostEnter.od === 0 && fPostEnter.cd.flare <= fPost.cd.flare && fPostEnter.cd.flare > 20 && fEnterMsgOk && fToastEnter.tone === 'error' && fPostEnter.cd.overdrive === 0,
    { fire: { cd: fFire26.cd.flare }, card: flareBtnInfo, pre: { cd: fPre.cd.flare }, afterClick: { cd: fPost.cd.flare, activeAbility: fPost.activeAbility, toast: fToast, focus: descOf(fFocus) }, toastGone: fToastGone, afterEnter: { cd: fPostEnter.cd.flare, activeAbility: fPostEnter.activeAbility, toast: fToastEnter } });

  // Overdrive active click: activate with body E
  await blur(page); await page.ekey(); await page.nextFrames(2);
  const odPre = await snap(page);
  const odBtnInfo = await page.evaluate(`(() => { const b = document.querySelector('.ability-card[data-ability="overdrive"]'); return { aria: b.getAttribute('aria-disabled'), disabled: b.disabled, tabIndex: b.tabIndex, cls: b.className, status: b.querySelector('[data-role="status"]').textContent }; })()`);
  const odPrevToastCount = await page.evaluate(`document.querySelectorAll('#toast-stack .toast').length`);
  await page.clickCenter('.ability-card[data-ability="overdrive"]'); await page.nextFrames(2);
  const odPostClick = await snap(page);
  const odToast = await page.evaluate(`Array.from(document.querySelectorAll('#toast-stack .toast')).slice(-1).map((el) => ({ text: el.querySelector('.toast__text').textContent, tone: el.dataset.tone }))[0]`);
  const odToastCount = await page.evaluate(`document.querySelectorAll('#toast-stack .toast').length`);
  check('FB-26 overdrive active: card aria-disabled=true/native enabled/focusable + is-active; mouse click shows cooldown error toast (not resetting timers), remains active with unchanged targets',
    odPre.od > 4 && odPre.cd.overdrive > 40 && odBtnInfo.aria === 'true' && odBtnInfo.disabled === false && odBtnInfo.tabIndex >= 0 && odBtnInfo.cls.includes('is-active') && odPostClick.activeAbility === null && odPostClick.od > 0 && odPostClick.od <= odPre.od && odPostClick.cd.overdrive <= odPre.cd.overdrive && odPre.cd.overdrive - odPostClick.cd.overdrive < 1.2 && /^집중 포화 쿨다운 중입니다 \(\d+초\)\.$/.test(odToast?.text || '') && odToast.tone === 'error' && odToastCount >= odPrevToastCount,
    { card: odBtnInfo, pre: { od: odPre.od, cd: odPre.cd.overdrive }, after: { od: odPostClick.od, cd: odPostClick.cd.overdrive, activeAbility: odPostClick.activeAbility, toast: odToast } });

  // Overdrive cooldown click: speed up via body F and wait od<=0, then click
  await blur(page); await page.key('f', 'KeyF', 70); await page.nextFrames(2);
  await page.waitFor(`window.__afterheatDebug.getState().abilities.overdriveTimer <= 0 && window.__afterheatDebug.getState().phase === 'combat'`, 6000);
  const odCdPre = await snap(page);
  const odCdBtn = await page.evaluate(`(() => { const b = document.querySelector('.ability-card[data-ability="overdrive"]'); return { aria: b.getAttribute('aria-disabled'), disabled: b.disabled, tabIndex: b.tabIndex, cls: b.className, status: b.querySelector('[data-role="status"]').textContent }; })()`);
  // ensure any cooldown toast expired before click (duplicate suppression would hide new toast)
  const odOldToastGone = await waitToastGone(page, '집중 포화 쿨다운 중입니다', 3200);
  await page.clickCenter('.ability-card[data-ability="overdrive"]'); await page.nextFrames(2);
  const odCdPost = await snap(page);
  const odCdToast = await page.evaluate(`Array.from(document.querySelectorAll('#toast-stack .toast')).slice(-1).map((el) => ({ text: el.querySelector('.toast__text').textContent, tone: el.dataset.tone }))[0]`);
  check('FB-26 overdrive cooldown: after active ends card is-cooldown + aria-disabled=true/native enabled/focusable; mouse click shows cooldown error toast without resetting cooldown; activeAbility stays null',
    odCdPre.od === 0 && odCdPre.cd.overdrive > 20 && odCdBtn.aria === 'true' && odCdBtn.disabled === false && odCdBtn.tabIndex >= 0 && odCdBtn.cls.includes('is-cooldown') && odOldToastGone && odCdPost.activeAbility === null && odCdPost.cd.overdrive <= odCdPre.cd.overdrive && odCdPre.cd.overdrive - odCdPost.cd.overdrive < 1.5 && /^집중 포화 쿨다운 중입니다 \(\d+초\)\.$/.test(odCdToast?.text || '') && odCdToast.tone === 'error',
    { card: odCdBtn, pre: { cd: odCdPre.cd.overdrive, od: odCdPre.od }, oldToastGone: odOldToastGone, after: { cd: odCdPost.cd.overdrive, activeAbility: odCdPost.activeAbility, toast: odCdToast } });

  // Flare targeting button re-click cancels (canUse true target state, no failure toast)
  await fresh(page); await startNew(page); await blur(page); await page.enter(); await page.waitFor(`window.__afterheatDebug.getState().phase === 'combat'`); await page.nextFrames(3); await blur(page);
  await page.qkey(); await page.nextFrames(3);
  const ftgPre = await snap(page);
  const ftgBtn = await page.evaluate(`(() => { const b = document.querySelector('.ability-card[data-ability="flare"]'); return { aria: b.getAttribute('aria-disabled'), disabled: b.disabled, cls: b.className, pressed: b.getAttribute('aria-pressed') }; })()`);
  await page.clickCenter('.ability-card[data-ability="flare"]'); await page.nextFrames(3);
  const ftgPost = await snap(page);
  check('FB-26 regression: flare targeting card (aria-enabled, aria-pressed=true, is-selected) click cancels targeting without cooldown/toast', ftgPre.activeAbility === 'flare' && ftgBtn.aria === null && ftgBtn.disabled === false && ftgBtn.pressed === 'true' && ftgBtn.cls.includes('is-selected') && ftgPost.activeAbility === null && ftgPost.cd.flare === 0 && ftgPost.toasts.length === ftgPre.toasts.length, { before: { activeAbility: ftgPre.activeAbility, btn: ftgBtn }, after: { activeAbility: ftgPost.activeAbility, cd: ftgPost.cd.flare, toasts: ftgPost.toasts } });

  // Locked tool regression: aria-disabled + native enabled + toast
  await fresh(page); await startNew(page); await blur(page);
  const mg26 = await page.evaluateFn(() => { const b = document.querySelector('.tool-card[data-tool="mg"]'); const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, aria: b.getAttribute('aria-disabled'), disabled: b.disabled, tabIndex: b.tabIndex }; });
  await page.clickPoint(mg26.x, mg26.y); await page.nextFrames(3);
  const lockedSnap = await snap(page);
  check('regression locked tool: mg card aria-disabled=true/native enabled/focusable; click shows local lock toast and does not select tool', mg26.aria === 'true' && mg26.disabled === false && mg26.tabIndex >= 0 && lockedSnap.activeTool === null && lockedSnap.toasts.includes('무기고 Lv1 필요 — 무기고를 강화하세요'), { btn: mg26, toasts: lockedSnap.toasts, activeTool: lockedSnap.activeTool });

  /* ================================================================
   * 8. FB-24 (R3-06): responsive layout sweep (1920/1366/1280/1024/800/640)
   * ================================================================ */
  const layoutReport = {};
  for (const [vw, vh] of [[1920, 1080], [1366, 768], [1280, 720], [1024, 768], [800, 600], [640, 480]]) {
    await page.setViewport(vw, vh);
    await fresh(page);
    await page.nextFrames(3);
    const row = { title: await page.evaluate(`(${layoutProbeInPage.toString()})()`) };
    // settings/help fit
    await page.clickSelector('#btn-title-settings'); await page.nextFrames(3);
    row.settingsFit = await page.evaluateFn(() => { const r = document.querySelector('#modal-settings').getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth; });
    await page.esc(); await page.nextFrames(2);
    await page.clickSelector('#btn-title-help'); await page.nextFrames(3);
    row.helpFit = await page.evaluateFn(() => { const r = document.querySelector('#modal-help').getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth; });
    await page.esc(); await page.nextFrames(2);
    await page.clickSelector('#btn-title-new'); await page.waitFor(`window.__afterheatDebug.getScreen() === 'playing'`); await page.nextFrames(4);
    // tutorial bounds first-run
    const tutRect = await rect(page, '#tutorial-panel');
    const topR = await rect(page, '#topbar'); const dockR = await rect(page, '#prep-dock');
    const tutHit = await page.evaluateFn(() => { const b = document.querySelector('#tutorial-panel [data-action="dismiss-tutorial"]'); const r = b.getBoundingClientRect(); const h = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return { inside: !!h && (h === b || b.contains(h)), rect: { x: +r.x.toFixed(1), y: +r.y.toFixed(1), right: +r.right.toFixed(1), bottom: +r.bottom.toFixed(1) } }; });
    const tutInitial = { rect: tutRect, visible: (await snap(page)).tutorialDomVisible, inViewport: tutRect.x >= 0 && tutRect.right <= vw + 0.5 && tutRect.y >= 63.5 && tutRect.bottom <= vh + 0.5, overTop: intersect(tutRect, topR), overDock: intersect(tutRect, dockR), hit: tutHit };
    // auto-collapse with base panel at each viewport
    await blur(page); await page.digit(5); await page.nextFrames(4);
    const baseCollapsed = { tut: await rect(page, '#tutorial-panel'), base: await rect(page, '#base-panel'), snap: await snap(page), overlap: null };
    baseCollapsed.overlap = intersect(baseCollapsed.tut, baseCollapsed.base);
    await page.esc(); await page.nextFrames(3);
    const tutRestored = await page.dom('#tutorial-panel');
    const tutRestoredSnap = await snap(page);
    // dismiss tutorial
    await page.clickSelector('#tutorial-panel [data-action="dismiss-tutorial"]'); await page.nextFrames(3);
    // prep sweep waves 1..12
    const waveRows = [];
    for (let w = 1; w <= 12; w++) {
      await page.evaluate(`window.__afterheatDebug.setPrepWave(${w})`); await page.nextFrames(2);
      const m = await page.evaluate(`(${topbarSweepInPage.toString()})()`);
      waveRows.push({ w, ...m });
      if (vw === 800 && w === 12) await page.screenshot('r3-r4-fb27-800-prep12');
    }
    // restore wave5 for layout metrics/screenshot
    await page.evaluate(`window.__afterheatDebug.setPrepWave(5)`); await page.nextFrames(3);
    row.prep = await page.evaluate(`(${layoutProbeInPage.toString()})()`);
    row.prepSweep = waveRows;
    row.tutInitial = tutInitial;
    row.baseCollapsed = { tutDisplay: baseCollapsed.tut.display, tutHidden: baseCollapsed.tut.hidden, tutVisible: baseCollapsed.snap.tutorialDomVisible, uiTut: baseCollapsed.snap.tutorialVisible, overlap: baseCollapsed.overlap, baseVisible: !baseCollapsed.base.hidden && baseCollapsed.base.display !== 'none' };
    row.tutRestored = { visible: tutRestored.visible, snapVisible: tutRestoredSnap.tutorialVisible };
    // prep dock audit at wave5: buttons must not overlap each other / clip labels / fail center hit-test
    const dockAudit = await page.evaluateFn(() => {
      const els = Array.from(document.querySelectorAll('#prep-dock button')).filter((b) => b.offsetParent !== null);
      const boxes = els.map((b) => { const r = b.getBoundingClientRect(); return { txt: b.id || b.textContent.replace(/\s+/g, ' ').trim().slice(0, 16), x: +r.x.toFixed(1), y: +r.y.toFixed(1), r: +r.right.toFixed(1), b: +r.bottom.toFixed(1) }; });
      const overlaps = [];
      for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) { const a = boxes[i], b = boxes[j]; const w = Math.min(a.r, b.r) - Math.max(a.x, b.x), h = Math.min(a.b, b.b) - Math.max(a.y, b.y); if (w > 1 && h > 1) overlaps.push({ a: a.txt, b: b.txt, w: +w.toFixed(1), h: +h.toFixed(1) }); }
      const clipped = [];
      for (const el of document.querySelectorAll('#prep-dock *')) { if (el.children.length > 0) continue; const cs = getComputedStyle(el); if (cs.display === 'none' || el.closest('[hidden]')) continue; const txt = (el.textContent || '').trim(); if (!txt) continue; if ((el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1) && (cs.overflow !== 'visible' || cs.overflowX !== 'visible')) clipped.push({ cls: String(el.className).slice(0, 24), text: txt.slice(0, 24), sw: el.scrollWidth, cw: el.clientWidth }); }
      const hitsBad = boxes.filter((b) => { const el = document.elementFromPoint((b.x + b.r) / 2, (b.y + b.b) / 2); return !el || !el.closest('#prep-dock button'); }).map((b) => b.txt);
      return { boxes, overlaps, clipped, hitsBad };
    });
    row.dockOverlapPrep = dockAudit.overlaps; row.dockClipPrep = dockAudit.clipped; row.dockHitBadPrep = dockAudit.hitsBad; row.dockAudit = dockAudit;
    if (vw === 1024) await page.screenshot('r3-r2-fb24-prep-1024x768');
    if (vw === 640) await page.screenshot('r3-r2-fb24-prep-640x480');
    // base panel rich clamp check (fresh valid save with 5000, continue, buy tracks)
    await page.evaluate(`(async () => { const { Game } = await import('/src/game/game.ts'); const g = Game.newGame(2468); const s = g.toSave(); s.scrap = 5000; localStorage.setItem('zdefence.save.v1', JSON.stringify(s)); return true; })()`);
    await page.navigate(url); await page.waitForBoot();
    await page.clickSelector('#btn-title-continue'); await page.waitFor(`window.__afterheatDebug.getScreen() === 'playing'`); await page.nextFrames(4);
    // tutorialSeen persisted from earlier dismiss? fresh cleared then metadata set by dismiss yes; ensure tutorial hidden
    if ((await page.dom('#tutorial-panel')).visible) { await page.clickSelector('#tutorial-panel [data-action="dismiss-tutorial"]'); await page.nextFrames(2); }
    await blur(page); await page.digit(5); await page.nextFrames(3);
    for (const [tr, n] of [['fortify', 1], ['armory', 2], ['survivors', 2]]) for (let i = 0; i < n; i++) { await clickOrDom(page, `.track-card[data-track="${tr}"] [data-role="buy"]`); await page.nextFrames(2); }
    row.baseRich = await page.evaluateFn(() => ({
      panel: (() => { const r = document.querySelector('#base-panel').getBoundingClientRect(); return { x: +r.x.toFixed(1), y: +r.y.toFixed(1), w: +r.width.toFixed(1), h: +r.height.toFixed(1), fits: r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth }; })(),
      clampedLines: Array.from(document.querySelectorAll('.track-card__line')).filter((el) => el.scrollHeight > el.clientHeight + 0.5).map((el) => el.textContent.trim()),
      clippedButtons: Array.from(document.querySelectorAll('.track-card button')).filter((b) => b.scrollWidth > b.clientWidth + 1).length,
    }));
    row.prepRich = await page.evaluate(`(${layoutProbeInPage.toString()})()`);
    await page.esc(); await page.nextFrames(3);
    // combat wave12 topbar + combat dock overlap/clipping
    await page.evaluate(`window.__afterheatDebug.setPrepWave(12)`); await blur(page); await page.enter();
    await page.waitFor(`window.__afterheatDebug.getState().phase === 'combat'`); await page.nextFrames(4);
    row.combatTop12 = await page.evaluate(`(${topbarSweepInPage.toString()})()`);
    row.combat = await page.evaluate(`(${layoutProbeInPage.toString()})()`);
    row.combatDock = await page.evaluateFn(() => {
      const els = Array.from(document.querySelectorAll('#combat-dock button')).filter((b) => b.offsetParent !== null);
      const boxes = els.map((b) => { const r = b.getBoundingClientRect(); return { txt: b.id || b.textContent.replace(/\s+/g, ' ').trim().slice(0, 14), x: +r.x.toFixed(1), y: +r.y.toFixed(1), r: +r.right.toFixed(1), b: +r.bottom.toFixed(1) }; });
      const overlaps = [];
      for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) { const a = boxes[i], b = boxes[j]; const w = Math.min(a.r, b.r) - Math.max(a.x, b.x), h = Math.min(a.b, b.b) - Math.max(a.y, b.y); if (w > 1 && h > 1) overlaps.push({ a: a.txt, b: b.txt, w: +w.toFixed(1), h: +h.toFixed(1) }); }
      const clipped = [];
      for (const el of document.querySelectorAll('#combat-dock *')) { if (el.children.length > 0) continue; const cs = getComputedStyle(el); if (cs.display === 'none' || el.closest('[hidden]')) continue; const txt = (el.textContent || '').trim(); if (!txt) continue; if ((el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1) && (cs.overflow !== 'visible' || cs.overflowX !== 'visible')) clipped.push({ cls: String(el.className).slice(0, 24), text: txt.slice(0, 24), sw: el.scrollWidth, cw: el.clientWidth }); }
      const hitsBad = boxes.filter((b) => { const el = document.elementFromPoint((b.x + b.r) / 2, (b.y + b.b) / 2); return !el || !el.closest('#combat-dock button'); }).map((b) => b.txt);
      return { boxes, overlaps, clipped, hitsBad };
    });
    await page.evaluate(`window.__afterheatDebug.setBaseHp(0)`); await page.waitFor(`window.__afterheatDebug.getState().phase === 'defeat'`); await page.nextFrames(5);
    row.defeat = await page.evaluate(`(${layoutProbeInPage.toString()})()`);
    row.defeatCard = await page.evaluateFn(() => { const c = document.querySelector('.end-card'); const r = c.getBoundingClientRect(); return { fits: r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth, clippedStats: Array.from(c.querySelectorAll('dt')).filter((dt) => dt.scrollWidth > dt.clientWidth + 1).length, buttons: Array.from(c.querySelectorAll('.end-actions button')).filter((b) => !b.hidden).map((b) => b.textContent.trim()) }; });
    layoutReport[`${vw}x${vh}`] = row;
  }
  // 8a. Per-viewport assertions
  for (const vp of ['1920x1080', '1366x768', '1280x720', '1024x768', '800x600', '640x480']) {
    const r = layoutReport[vp];
    const vw = r.prep.vw;
    const strictChips = vw === 800 || vw === 1024 || vw >= 1280; // required widths incl. 800 (FB-27) + 1024 + primary 1280/1366/1920
    const sweepBad = r.prepSweep.filter((m) => {
      const leafInfoBad = m.badInfo.length > 0;
      const badTop = m.topOverflow.length > 0;
      const topbarBoundsBad = m.topbar.b > 64.5 || m.maxContentBottom > 64.5;
      const chipsBad = strictChips && (!m.chips.visible || m.chips.clipped || m.chips.children.some((c) => !c.insideChips || !c.insideInfo));
      const bestBad = !m.best || m.best.display === 'none' || m.best.rect.r > vw + 0.5;
      const maimedBad = m.maimed.hidden === false && (m.maimed.display === 'none' || !m.maimed.insideInfo);
      const nameBad = !m.name || m.name.clipped;
      const infoChildrenBad = m.infoChildren.some((c) => !c.insideInfo || c.clipSelf);
      return leafInfoBad || badTop || topbarBoundsBad || chipsBad || bestBad || maimedBad || nameBad || infoChildrenBad;
    });
    const baseOk = r.baseRich.panel.fits && r.baseRich.clippedButtons === 0 && !r.prepRich.offscreen.length && !r.prepRich.overlaps.length && !r.prep.offscreen.length && !r.prep.overlaps.length && r.defeatCard.fits && r.defeatCard.clippedStats === 0 && r.settingsFit && r.helpFit && r.title.doc.ok;
    const combatTopOk = r.combatTop12.badInfo.length === 0 && r.combatTop12.topOverflow.length === 0 && r.combatTop12.topbar.b <= 64.5 && r.combatTop12.maxContentBottom <= 64.5 && r.combatTop12.infoChildren.every((c) => c.insideInfo && !c.clipSelf);
    check(`FB-24/27 layout ${vp}: prep waves 1–12 keep name/best/maimed/chips inside topbar without clipping (chips visible at 800/1024/1280/1366/1920; compact hidden at 640), two-row topbar stays within 64px; prep/combat dock no overlap/clip/hit-test failure; wave12 combat topbar + settings/help/end cards fit; no layer overlap`,
      sweepBad.length === 0 && r.dockOverlapPrep.length === 0 && r.dockClipPrep.length === 0 && r.dockHitBadPrep.length === 0 && r.combatDock.overlaps.length === 0 && r.combatDock.clipped.length === 0 && r.combatDock.hitsBad.length === 0 && combatTopOk && baseOk,
      { sweepBad: sweepBad.slice(0, 4).map((m) => ({ w: m.w, badInfo: m.badInfo.slice(0, 2), topOverflow: m.topOverflow.slice(0, 2), chips: { visible: m.chips.visible, sw: m.chips.sw, cw: m.chips.cw, clipped: m.chips.clipped, hidden: m.chips.children.filter((c) => !c.insideChips).map((c) => c.text) }, best: m.best, maimed: m.maimed, name: m.name, infoChildren: m.infoChildren.filter((c) => !c.insideInfo || c.clipSelf) })), dockOverlapPrep: r.dockOverlapPrep, dockClipPrep: r.dockClipPrep, dockHitBadPrep: r.dockHitBadPrep, combatDock: { overlaps: r.combatDock.overlaps, clipped: r.combatDock.clipped, hitsBad: r.combatDock.hitsBad }, combatTop12: { badInfo: r.combatTop12.badInfo.slice(0, 3), topOverflow: r.combatTop12.topOverflow.slice(0, 3), infoChildren: r.combatTop12.infoChildren.filter((c) => !c.insideInfo || c.clipSelf), name: r.combatTop12.name, chips: r.combatTop12.chips }, baseOk, baseRich: r.baseRich, defeatCard: r.defeatCard });
  }

  // Test tutorial viewport bounds & base suppression per viewport
  for (const [vp] of [['1920x1080'], ['1366x768'], ['1280x720'], ['1024x768'], ['800x600'], ['640x480']]) {
    const r = layoutReport[vp];
    check(`FB-19 layout ${vp}: first-run tutorial in viewport, no topbar/prep-dock overlap, button hit-test; base-open suppresses tutorial (no overlap) and close restores it`,
      r.tutInitial.visible && r.tutInitial.inViewport && !r.tutInitial.overTop && !r.tutInitial.overDock && r.tutInitial.hit.inside && r.baseCollapsed.tutVisible === false && r.baseCollapsed.tutDisplay === 'none' && r.baseCollapsed.uiTut === true && r.baseCollapsed.baseVisible === true && r.baseCollapsed.overlap === null && r.tutRestored.visible === true && r.tutRestored.snapVisible === true,
      { tutInitial: r.tutInitial, baseCollapsed: r.baseCollapsed, tutRestored: r.tutRestored });
  }
  // 1024 requirement: best + maimed explicitly visible at wave 5 & 12
  const r1024 = layoutReport['1024x768'];
  const w1024_5 = r1024.prepSweep.find((m) => m.w === 5), w1024_12 = r1024.prepSweep.find((m) => m.w === 12);
  check('FB-24 1024×768: 최고 기록 and 기형 N remain visible at wave 5 & 12 (compact topbar, not hidden) and all 5 chips of wave 12 fit', w1024_5.best.display !== 'none' && w1024_5.maimed.display !== 'none' && /^기형 \d+$/.test(w1024_5.maimed.text) && w1024_12.best.display !== 'none' && w1024_12.maimed.display !== 'none' && /^기형 \d+$/.test(w1024_12.maimed.text) && w1024_12.chips.visible && !w1024_12.chips.clipped && w1024_12.chips.children.length === 5 && w1024_12.chips.children.every((c) => c.insideChips && c.insideInfo), { w5: { best: w1024_5.best, maimed: w1024_5.maimed }, w12: { best: w1024_12.best, maimed: w1024_12.maimed, chips: w1024_12.chips } });
  // 640: no wave name clipping, best+maimed visible, dock no overlap, within viewport
  const r640 = layoutReport['640x480'];
  check('FB-24 640×480: wave names un-clipped for waves 1–12, best+maimed visible, no dock overlap, tutorial/dock/topbar within viewport', r640.prepSweep.every((m) => m.name && !m.name.clipped) && r640.prepSweep.every((m) => m.best && m.best.display !== 'none') && r640.prepSweep.filter((m) => m.w >= 5).every((m) => m.maimed.display !== 'none' && m.maimed.insideInfo) && r640.tutInitial.inViewport && !r640.tutInitial.overTop && !r640.tutInitial.overDock, { badNames: r640.prepSweep.filter((m) => !m.name || m.name.clipped).map((m) => m.w), best: r640.prepSweep.map((m) => m.best && m.best.display), maimed: r640.prepSweep.filter((m) => m.w >= 5).map((m) => ({ w: m.w, d: m.maimed.display, inside: m.maimed.insideInfo })), tut: r640.tutInitial });

  /* ================================================================
   * 8b. FB-27 (R3-09) Round 4 re-verification: narrow-width fixes + dedicated 640 toast band,
   *     formal checks for panel/topbar overlap, 1→4 toast readability, rich panel, click-through & safe area.
   * ================================================================ */
  const r800 = layoutReport['800x600'];
  const r800w12 = r800.prepSweep.find((m) => m.w === 12);
  const waves4to12_800 = r800.prepSweep.filter((m) => m.w >= 4);
  const chipsOk800 = waves4to12_800.every((m) => m.chips.visible && !m.chips.clipped && m.chips.children.length >= 1 && m.chips.children.every((c) => c.insideChips && c.insideInfo));
  check('FB-27 800×600 prep waves 4–12: all present composition chips visible/un-clipped (wave12 5/5 chips, #wave-chips scrollWidth=clientWidth), row1 name/boss/total/maimed + row2 chips, topbar content ≤64px',
    chipsOk800 && r800w12.chips.sw === r800w12.chips.cw && r800w12.chips.children.length === 5 && r800w12.topbar.b <= 64.5 && r800w12.maxContentBottom <= 64.5,
    { wave12: { chips: r800w12.chips, name: r800w12.name, best: r800w12.best, maimed: r800w12.maimed, info: r800w12.info, topbar: r800w12.topbar, maxContentBottom: r800w12.maxContentBottom }, waveChipCounts: waves4to12_800.map((m) => ({ w: m.w, count: m.chips.children.length, sw: m.chips.sw, cw: m.chips.cw })), waves4to12Bad: waves4to12_800.filter((m) => !(m.chips.visible && !m.chips.clipped && m.chips.children.length >= 1 && m.chips.children.every((c) => c.insideChips && c.insideInfo))).map((m) => ({ w: m.w, chips: { sw: m.chips.sw, cw: m.chips.cw, children: m.chips.children } })) });

  // 701..1023px boundary sweep × waves 1..12 (fresh prep session)
  await page.setViewport(1023, 900);
  await fresh(page); await startNew(page);
  const boundaryRows = [];
  for (const vw of [701, 720, 768, 800, 900, 1000, 1023]) {
    await page.setViewport(vw, 900); await page.nextFrames(2);
    const badWaves = [];
    let w12 = null;
    for (let w = 1; w <= 12; w++) {
      await page.evaluate(`window.__afterheatDebug.setPrepWave(${w})`); await page.nextFrames(2);
      const m = await page.evaluate(`(${topbarSweepInPage.toString()})()`);
      if (w === 12) w12 = m;
      const bad = m.badInfo.length > 0 || m.topOverflow.length > 0 || m.topbar.b > 64.5 || m.maxContentBottom > 64.5 || !m.chips.visible || m.chips.clipped || m.chips.children.length < 1 || m.chips.children.some((c) => !c.insideChips || !c.insideInfo) || m.infoChildren.some((c) => !c.insideInfo || c.clipSelf) || !m.name || m.name.clipped || !m.best || m.best.display === 'none' || (m.maimed.hidden === false && (m.maimed.display === 'none' || !m.maimed.insideInfo));
      if (bad) badWaves.push({ w, chips: { sw: m.chips.sw, cw: m.chips.cw, clipped: m.chips.clipped, missing: m.chips.children.filter((c) => !c.insideChips || !c.insideInfo).map((c) => c.text) }, badInfo: m.badInfo.slice(0, 2), topOverflow: m.topOverflow.slice(0, 2), name: m.name, best: m.best, maimed: m.maimed, infoChildren: m.infoChildren.filter((c) => !c.insideInfo || c.clipSelf) });
    }
    boundaryRows.push({ vw, badWaves, w12: w12 ? { chips: { sw: w12.chips.sw, cw: w12.chips.cw, count: w12.chips.children.length }, info: w12.info, topbar: w12.topbar, maxContentBottom: w12.maxContentBottom } : null });
  }
  check('FB-27 701–1023px sweep (701/720/768/800/900/1000/1023) × waves 1–12: every present chip visible/inside (wave12 5/5), no leaf clipping or topbar overflow, two-row topbar ≤64px',
    boundaryRows.every((b) => b.badWaves.length === 0 && b.w12 && b.w12.chips.sw === b.w12.chips.cw && b.w12.chips.count === 5),
    { boundaryRows });

  /* FB-27 640×480 base panel + 1 toast (new dedicated band below topbar / above base panel) */
  await page.setViewport(640, 480);
  await fresh(page); await startNew(page); await blur(page); await page.digit(5); await page.nextFrames(4);
  await page.evaluateFn(() => { window.__r3CanvasPointer = 0; const cv = document.querySelector('#game-canvas'); cv.addEventListener('pointerdown', () => { window.__r3CanvasPointer++; }, true); return true; });
  await page.clickCenter('#btn-repair-all'); await page.nextFrames(2);
  const toastBase640 = await page.evaluate(`(${basePanelProbeInPage.toString()})()`);
  await page.screenshot('r3-r4-fb27-640-base-toast1');
  const bandToastRect = toastBase640.toasts[0] && toastBase640.toasts[0].rect;
  const cvBeforeBandClick = await page.evaluate(`window.__r3CanvasPointer`);
  if (bandToastRect) await page.clickPoint(bandToastRect.x + bandToastRect.w / 2, bandToastRect.y + bandToastRect.h / 2);
  await page.nextFrames(2);
  const bandClickResult = await page.evaluate(`({ pointerEvents: window.__r3CanvasPointer, toastCount: document.querySelectorAll('#toast-stack .toast').length, basePanelOpen: window.__afterheatDebug.getUi().basePanelOpen, scrap: window.__afterheatDebug.getState().scrap, baseLevels: { ...window.__afterheatDebug.getState().base.levels } })`);
  const pauseHitThrough = toastBase640.hitPause; const settingsHitThrough = toastBase640.hitSettings;
  await page.clickCenter('#btn-pause'); await page.nextFrames(4);
  const pauseThrough640 = await snap(page);
  await page.esc(); await page.nextFrames(3);
  await page.clickCenter('#btn-settings'); await page.nextFrames(4);
  const settingsThrough640 = await snap(page);
  await page.esc(); await page.nextFrames(3);

  const baseBtnOk640 = (probe) => probe.buttons.length === 5 && probe.buttons.every((b) => !b.missing && b.insidePanel && b.insideViewport && b.hitSelf && b.w >= 39.5 && b.h >= 39.5 && b.noClip);
  const lineOk640 = (probe) => probe.lines.length === 6 && probe.lines.every((l) => l.lineClamp === 'none' && l.overflow === 'visible' && l.display === 'block' && !l.clipped && l.insideCard);
  const toastOk640 = (t) => !!t && t.fits && t.notEllipsis && t.overflowVisible && t.textInsideToast && t.insideStack && t.baseOverlap === null;
  const singleToast640 = toastBase640.toasts[0];
  check('FB-27 640×480 base panel + 1 toast: dedicated band below 64px topbar and above base panel; stack/toast↔base panel & all topbar info/controls overlap 0; text sw≤cw no ellipsis; pointer-events none, canvas click passes through toast, topbar pause/settings clickable; 5 panel buttons 40px hit-testable & no clamp',
    toastBase640.dataPanel === 'base' && toastBase640.basePanelOpen === true && toastBase640.toastCount === 1 &&
    toastBase640.stackBaseOverlap === null && toastBase640.stackTopOverlap === null && toastBase640.topbarOverlaps.length === 0 && toastBase640.withinBand === true &&
    toastBase640.topbar.b <= 64.5 && toastBase640.stack.y >= toastBase640.topbar.b && toastBase640.stack.b <= toastBase640.base.y && toastBase640.stack.b < toastBase640.base.y && toastBase640.baseFitsViewport === true &&
    singleToast640 && singleToast640.text === '보수할 바리게이트가 없습니다.' && toastOk640(singleToast640) &&
    toastBase640.pe.stack === 'none' && toastBase640.pe.toast === 'none' && toastBase640.pe.anim === 'none' &&
    toastBase640.hitToastCenter && toastBase640.hitToastCenter.tag === 'CANVAS' && toastBase640.hitToastCenter.id === 'game-canvas' && bandClickResult.pointerEvents === cvBeforeBandClick + 1 && bandClickResult.scrap === 220 && bandClickResult.baseLevels.fortify === 0 && bandClickResult.baseLevels.armory === 0 && bandClickResult.baseLevels.survivors === 0 &&
    pauseHitThrough && pauseHitThrough.closestPause && settingsHitThrough && settingsHitThrough.closestSettings && pauseThrough640.modal === 'pause' && pauseThrough640.paused === true && settingsThrough640.modal === 'settings' &&
    baseBtnOk640(toastBase640) && lineOk640(toastBase640) && toastBase640.cards.length === 3 && toastBase640.cards.every((c) => c.insidePanel),
    { toastBase640, bandClick: { before: cvBeforeBandClick, after: bandClickResult }, pauseHitThrough, settingsHitThrough, pauseThrough: { modal: pauseThrough640.modal, paused: pauseThrough640.paused }, settingsThrough: { modal: settingsThrough640.modal } });

  /* FB-27 640×480 base panel + concurrent toasts 1→4 (accumulated in one session) */
  await fresh(page); await startNew(page); await blur(page); await page.digit(5); await page.nextFrames(4);
  const toastSteps = [];
  const stepDefs = [
    ['repair', '#btn-repair-all', '보수할 바리게이트가 없습니다.'],
    ['fortify', '.track-card[data-track="fortify"] [data-role="buy"]', '방호 공사 Lv1 강화 완료'],
    ['armory', '.track-card[data-track="armory"] [data-role="buy"]', '무기고 Lv1 강화 완료'],
    ['survivors', '.track-card[data-track="survivors"] [data-role="buy"]', '잔해가 부족합니다.'],
  ];
  for (let i = 0; i < stepDefs.length; i++) {
    const [key, sel, expected] = stepDefs[i];
    const r = await page.rect(sel); await page.clickPoint(r.x + r.w / 2, r.y + r.h / 2); await page.nextFrames(2);
    const probe = await page.evaluate(`(${basePanelProbeInPage.toString()})()`);
    toastSteps.push({ step: i + 1, key, expected, probe });
  }
  const multiToast640 = toastSteps[3].probe;
  await page.screenshot('r3-r4-fb27-640-base-toast4');
  await page.clickCenter('#btn-base-close'); await page.nextFrames(4);
  const closeAfter4 = await page.evaluate(`({ basePanelOpen: window.__afterheatDebug.getUi().basePanelOpen, dataPanel: document.querySelector('.ui-shell').dataset.panel, baseHidden: document.querySelector('#base-panel').hidden })`);
  const stepsOk4 = toastSteps.every(({ step, expected, probe }) => {
    const texts = probe.toasts.map((t) => t.text);
    return probe.dataPanel === 'base' && probe.basePanelOpen === true && probe.toastCount === step && probe.toasts.length === step && texts.includes(expected) &&
      probe.stackBaseOverlap === null && probe.stackTopOverlap === null && probe.topbarOverlaps.length === 0 && probe.withinBand === true && probe.baseFitsViewport === true &&
      probe.stack.y >= probe.topbar.b && probe.stack.b <= probe.base.y && probe.stack.b < probe.base.y &&
      probe.toasts.every((t) => toastOk640(t)) && baseBtnOk640(probe) && lineOk640(probe) && probe.cards.length === 3 && probe.cards.every((c) => c.insidePanel);
  });
  const step4 = toastSteps[3].probe;
  check('FB-27 640×480 base panel + concurrent toasts 1→4: every count stays in dedicated band with 0 overlap vs base panel & topbar; all toast texts sw≤cw with no ellipsis/clip; 5 panel buttons remain 40px/visible/hit-testable & clickable, close button closes panel',
    stepsOk4 && multiToast640.toastCount === 4 && step4.scrap === 50 && step4.baseLevels.fortify === 1 && step4.baseLevels.armory === 1 && step4.baseLevels.survivors === 0 &&
    closeAfter4.basePanelOpen === false && closeAfter4.dataPanel === 'none' && closeAfter4.baseHidden === true &&
    toastSteps[0].probe.scrap === 220 && toastSteps[1].probe.scrap === 140 && toastSteps[1].probe.baseLevels.fortify === 1 && toastSteps[2].probe.scrap === 50 && toastSteps[2].probe.baseLevels.armory === 1,
    { steps: toastSteps.map(({ step, key, expected, probe }) => ({ step, key, expected, toastCount: probe.toastCount, stack: probe.stack, base: probe.base, stackBaseOverlap: probe.stackBaseOverlap, stackTopOverlap: probe.stackTopOverlap, topbarOverlaps: probe.topbarOverlaps, withinBand: probe.withinBand, toasts: probe.toasts.map((t) => ({ text: t.text, sw: t.sw, cw: t.cw, fits: t.fits, notEllipsis: t.notEllipsis, overflowVisible: t.overflowVisible, textInsideToast: t.textInsideToast, insideStack: t.insideStack, baseOverlap: t.baseOverlap, rect: t.rect })), buttons: probe.buttons.map((b) => ({ key: b.key, w: b.w, h: b.h, hitSelf: b.hitSelf, insidePanel: b.insidePanel, noClip: b.noClip, text: b.text })), linesClamped: probe.lines.filter((l) => l.clipped || l.lineClamp !== 'none' || !l.insideCard).length, scrap: probe.scrap, levels: probe.baseLevels })), closeAfter4 });

  /* FB-27 640×480 rich base panel (3 tracks Lv1, scrap 5000→4760, 4 toasts) */
  await page.evaluate(`(async () => { const { Game } = await import('/src/game/game.ts'); const g = Game.newGame(2468); const s = g.toSave(); s.scrap = 5000; localStorage.setItem('zdefence.save.v1', JSON.stringify(s)); localStorage.setItem('zdefence.meta.v1', JSON.stringify({ bestWave: 1, clears: 0, totalKills: 0, tutorialSeen: true })); return true; })()`);
  await page.navigate(url); await page.waitForBoot();
  await page.clickSelector('#btn-title-continue'); await page.waitFor(`window.__afterheatDebug.getScreen() === 'playing'`); await page.nextFrames(4);
  await blur(page); await page.digit(5); await page.nextFrames(4);
  const richPre = await page.evaluate(`(${basePanelProbeInPage.toString()})()`);
  for (const sel of ['.track-card[data-track="fortify"] [data-role="buy"]', '.track-card[data-track="armory"] [data-role="buy"]', '.track-card[data-track="survivors"] [data-role="buy"]', '#btn-repair-all']) { const r = await page.rect(sel); await page.clickPoint(r.x + r.w / 2, r.y + r.h / 2); await page.nextFrames(2); }
  await delay(80); await page.nextFrames(2);
  const richBase = await page.evaluate(`(${basePanelProbeInPage.toString()})()`);
  await page.screenshot('r3-r4-fb27-640-base-rich');
  check('FB-27 640×480 rich base panel (3 tracks Lv1, scrap 5000→4760): all 6 track lines visible with line-clamp none & no clipping, 5 buttons 40px/inside panel/hit-testable, 4 concurrent toasts fit dedicated band with 0 overlap vs panel & topbar and all texts sw≤cw',
    richPre.scrap === 5000 && richPre.dataPanel === 'base' && richBase.dataPanel === 'base' && richBase.basePanelOpen === true && richBase.scrap === 4760 && richBase.baseLevels.fortify === 1 && richBase.baseLevels.armory === 1 && richBase.baseLevels.survivors === 1 &&
    richBase.toastCount === 4 && richBase.stackBaseOverlap === null && richBase.stackTopOverlap === null && richBase.topbarOverlaps.length === 0 && richBase.withinBand === true && richBase.baseFitsViewport === true && richBase.stack.b < richBase.base.y &&
    richBase.toasts.every((t) => toastOk640(t)) && richBase.toasts.every((t) => t.sw <= t.cw) &&
    baseBtnOk640(richBase) && lineOk640(richBase) && richBase.lines.every((l) => l.fontSize === '9.5px') && richBase.lines.some((l) => l.rect.h > 20) && richBase.cards.length === 3 && richBase.cards.every((c) => c.insidePanel) &&
    richBase.buttons.find((b) => b.key === 'fortify').text.includes('160') && richBase.buttons.find((b) => b.key === 'armory').text.includes('180') && richBase.buttons.find((b) => b.key === 'survivors').text.includes('140'),
    { richPre: { dataPanel: richPre.dataPanel, scrap: richPre.scrap, levels: richPre.baseLevels, base: richPre.base, buttons: richPre.buttons.map((b) => ({ key: b.key, w: b.w, h: b.h, hitSelf: b.hitSelf })) }, richBase: { dataPanel: richBase.dataPanel, basePanelOpen: richBase.basePanelOpen, scrap: richBase.scrap, levels: richBase.baseLevels, topbar: richBase.topbar, stack: richBase.stack, base: richBase.base, withinBand: richBase.withinBand, stackBaseOverlap: richBase.stackBaseOverlap, stackTopOverlap: richBase.stackTopOverlap, topbarOverlaps: richBase.topbarOverlaps, toastCount: richBase.toastCount, toasts: richBase.toasts.map((t) => ({ text: t.text, sw: t.sw, cw: t.cw, fits: t.fits, notEllipsis: t.notEllipsis, overflowVisible: t.overflowVisible, textInsideToast: t.textInsideToast, insideStack: t.insideStack, baseOverlap: t.baseOverlap, rect: t.rect })), buttons: richBase.buttons.map((b) => ({ key: b.key, w: b.w, h: b.h, hitSelf: b.hitSelf, insidePanel: b.insidePanel, noClip: b.noClip, text: b.text })), lines: richBase.lines, cards: richBase.cards } });

  // 640×480 wave 12 combat stress: scrap 9,999, best W12
  await page.evaluate(`(async () => {
    const { Game } = await import('/src/game/game.ts');
    const g = Game.newGame(555); const s = g.toSave(); s.scrap = 9999; s.wave = 12;
    localStorage.setItem('zdefence.save.v1', JSON.stringify(s));
    localStorage.setItem('zdefence.meta.v1', JSON.stringify({ bestWave: 12, clears: 9, totalKills: 12345, tutorialSeen: true }));
    return true;
  })()`);
  await page.navigate(url); await page.waitForBoot();
  await page.clickSelector('#btn-title-continue'); await page.waitFor(`window.__afterheatDebug.getScreen() === 'playing'`); await page.nextFrames(4);
  const stressPre640 = await page.evaluate(`({ scrap: window.__afterheatDebug.getState().scrap, wave: window.__afterheatDebug.getState().wave, phase: window.__afterheatDebug.getState().phase, bestWave: window.__afterheatDebug.getUi().meta.bestWave, scrapText: document.querySelector('#hud-scrap').textContent, bestText: document.querySelector('#hud-best').textContent })`);
  await blur(page); await page.enter(); await page.waitFor(`window.__afterheatDebug.getState().phase === 'combat'`); await page.nextFrames(4);
  const stress640 = await page.evaluate(`(${topbarSweepInPage.toString()})()`);
  const stress640Extra = await page.evaluateFn(() => {
    const R = (sel) => { const el = document.querySelector(sel); if (!el) return null; const r = el.getBoundingClientRect(); return { x: +r.x.toFixed(1), y: +r.y.toFixed(1), r: +r.right.toFixed(1), b: +r.bottom.toFixed(1), w: +r.width.toFixed(1), h: +r.height.toFixed(1) }; };
    const wp = document.querySelector('.wave-progress'); const info = document.querySelector('.topbar__info'); const breach = document.querySelector('#combat-breached');
    return { info: R('.topbar__info'), combatInfo: R('#wave-info-combat'), waveProgress: { ...R('.wave-progress'), sw: wp.scrollWidth, cw: wp.clientWidth }, bar: R('#combat-progress-bar'), progressText: R('#combat-progress-text'), breached: R('#combat-breached'), topbar: R('#topbar'), combatDock: R('#combat-dock'), scrapText: document.querySelector('#hud-scrap').textContent, bestText: document.querySelector('#hud-best').textContent, waveName: document.querySelector('#combat-wave-name').textContent, breachInside: breach.getBoundingClientRect().right <= info.getBoundingClientRect().right + 0.5 };
  });
  await page.screenshot('r3-r4-fb27-640-combat12-stress');
  const fit640 = (m) => m.badInfo.length === 0 && m.topOverflow.length === 0 && m.topbar.b <= 64.5 && m.maxContentBottom <= 64.5 && m.infoChildren.length >= 3 && m.infoChildren.every((c) => c.insideInfo && !c.clipSelf);
  const wpDefault = r640.combatTop12.infoChildren.find((c) => c.id === 'wave-progress');
  check('FB-27 640×480 wave12 combat (default + stress scrap 9,999/best W12): two-row info keeps .wave-progress/bar and 침입 inside .topbar__info with clipSelf=false, badInfo 0/topOverflow 0, topbar content ≤64px',
    fit640(r640.combatTop12) && fit640(stress640) && stressPre640.scrap === 9999 && stressPre640.bestWave === 12 && stressPre640.wave === 12 && stressPre640.phase === 'prep' && stressPre640.scrapText.replace(/[^0-9]/g, '') === '9999' && stressPre640.bestText.includes('12') && stress640Extra.waveProgress && stress640Extra.waveProgress.sw <= stress640Extra.waveProgress.cw + 1 && stress640Extra.waveProgress.cw >= 200 && stress640Extra.breachInside && stress640Extra.breached.r <= stress640Extra.info.r + 0.5 && wpDefault && !wpDefault.clipSelf,
    { default640: { infoChildren: r640.combatTop12.infoChildren, badInfo: r640.combatTop12.badInfo, topOverflow: r640.combatTop12.topOverflow, topbar: r640.combatTop12.topbar, maxContentBottom: r640.combatTop12.maxContentBottom }, stressPre640, stress640: { infoChildren: stress640.infoChildren, badInfo: stress640.badInfo, topOverflow: stress640.topOverflow, topbar: stress640.topbar, maxContentBottom: stress640.maxContentBottom, name: stress640.name, best: stress640.best }, extra: stress640Extra });

  // 640×480 safe area + combat controls/abilities/keyboard + FB-07 Space-pause gate + FB-21 focus trap
  await page.setViewport(640, 480);
  await fresh(page); await startNew(page);
  const safeFn640 = () => {
    const rectOf = (sel) => { const el = document.querySelector(sel); if (!el || el.hidden || el.closest('[hidden]')) return null; const cs = getComputedStyle(el); if (cs.display === 'none' || cs.visibility === 'hidden') return null; const r = el.getBoundingClientRect(); return { x: +r.x.toFixed(1), y: +r.y.toFixed(1), r: +r.right.toFixed(1), b: +r.bottom.toFixed(1), w: +r.width.toFixed(1), h: +r.height.toFixed(1) }; };
    const d = window.__afterheatDebug; const pts = [];
    for (const tool of ['barricade', 'tower', 'mg', 'flamethrower']) { try { for (const c of d.getValidCells(tool)) { const pt = d.findCellClient(c); if (pt) pts.push(pt); } } catch {} }
    const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
    return { vw: innerWidth, vh: innerHeight, topbar: rectOf('#topbar'), prepDock: rectOf('#prep-dock'), combatDock: rectOf('#combat-dock'), cells: pts.length ? { n: pts.length, minX: +Math.min(...xs).toFixed(1), maxX: +Math.max(...xs).toFixed(1), minY: +Math.min(...ys).toFixed(1), maxY: +Math.max(...ys).toFixed(1) } : null };
  };
  const safePrep640 = await page.evaluate(`(${safeFn640.toString()})()`);
  await blur(page); await page.enter(); await page.waitFor(`window.__afterheatDebug.getState().phase === 'combat'`); await page.nextFrames(4);
  const safeCombat640 = await page.evaluate(`(${safeFn640.toString()})()`);
  const k640 = {};
  await blur(page); await page.qkey(); await page.nextFrames(2); k640.arm = await snap(page);
  await page.esc(); await page.nextFrames(2); k640.cancel = await snap(page);
  await page.ekey(); await page.nextFrames(2); k640.overdrive = await snap(page);
  await page.space(); await page.nextFrames(3); k640.paused = await snap(page);
  await page.qkey(); await page.ekey(); await page.esc();
  const cv640 = await page.evaluateFn(() => { const r = document.querySelector('#game-canvas').getBoundingClientRect(); return { x: r.left + r.width * 0.55, y: r.top + r.height * 0.52 }; });
  await page.clickPoint(cv640.x, cv640.y); await page.nextFrames(3);
  k640.pausedInputs = await snap(page);
  await page.space(); await delay(170); await page.nextFrames(2); k640.resumed = await snap(page);
  await page.clickCenter('#btn-pause'); await page.nextFrames(4); k640.modal = await snap(page);
  const heading640 = await page.rect('#modal-pause h2'); await page.clickPoint(heading640.x + heading640.w / 2, heading640.y + heading640.h / 2); await page.nextFrames(3);
  k640.containerFocus = await activeInfo(page);
  const tabs640 = []; for (let i = 0; i < 4; i++) { await page.tab(); tabs640.push(await activeInfo(page)); }
  const tabsBack640 = []; for (let i = 0; i < 3; i++) { await page.tab({ shift: true }); tabsBack640.push(await activeInfo(page)); }
  await page.esc(); await page.nextFrames(4); k640.afterClose = await snap(page); k640.restoredFocus = await activeInfo(page);
  const safePrepOk = safePrep640.topbar && safePrep640.topbar.b <= 64.5 && safePrep640.prepDock && safePrep640.cells && safePrep640.cells.minX >= 0 && safePrep640.cells.maxX <= safePrep640.vw && safePrep640.cells.minY > safePrep640.topbar.b && safePrep640.cells.maxY < safePrep640.prepDock.y;
  const safeCombatOk = safeCombat640.topbar && safeCombat640.topbar.b <= 64.5 && safeCombat640.combatDock && safeCombat640.cells && safeCombat640.cells.minX >= 0 && safeCombat640.cells.maxX <= safeCombat640.vw && safeCombat640.cells.minY > safeCombat640.topbar.b && safeCombat640.cells.maxY < safeCombat640.combatDock.y;
  check('regression 640×480 safe area + combat controls: valid board cells stay between 64px topbar and 111px dock; Q/E/Esc/Space-pause gate (inputs ignored while paused, resume advances time); pause modal click-to-container focus anchor, Tab/Shift+Tab trap, Esc closes/restores opener',
    safePrepOk && safeCombatOk && k640.arm.activeAbility === 'flare' && k640.arm.paused === false && k640.cancel.activeAbility === null && k640.cancel.paused === false && k640.cancel.phase === 'combat' && k640.overdrive.od > 0 && k640.overdrive.cd.overdrive > 0 && k640.paused.paused === true && k640.paused.modal === null && k640.pausedInputs.paused === true && k640.pausedInputs.modal === null && k640.pausedInputs.activeAbility === null && k640.pausedInputs.od === k640.paused.od && k640.pausedInputs.cd.flare === k640.paused.cd.flare && k640.pausedInputs.cd.overdrive === k640.paused.cd.overdrive && k640.pausedInputs.totalTime === k640.paused.totalTime && k640.resumed.paused === false && k640.resumed.totalTime > k640.pausedInputs.totalTime && k640.modal.modal === 'pause' && k640.modal.paused === true && k640.containerFocus && k640.containerFocus.id === 'modal-pause' && k640.containerFocus.tag === 'SECTION' && k640.containerFocus.isDialogContainer === true && tabs640.every((a) => a && a.inDialog && a.dialogId === 'modal-pause') && tabsBack640.every((a) => a && a.inDialog && a.dialogId === 'modal-pause') && k640.afterClose.modal === null && k640.afterClose.paused === false && k640.restoredFocus && k640.restoredFocus.id === 'btn-pause',
    { safePrep640, safeCombat640, arm: { activeAbility: k640.arm.activeAbility, paused: k640.arm.paused }, cancel: { activeAbility: k640.cancel.activeAbility, paused: k640.cancel.paused }, overdrive: { od: k640.overdrive.od, cd: k640.overdrive.cd }, paused: { paused: k640.paused.paused, modal: k640.paused.modal, od: k640.paused.od, cd: k640.paused.cd, totalTime: k640.paused.totalTime }, pausedInputs: { paused: k640.pausedInputs.paused, modal: k640.pausedInputs.modal, activeAbility: k640.pausedInputs.activeAbility, od: k640.pausedInputs.od, cd: k640.pausedInputs.cd, totalTime: k640.pausedInputs.totalTime, toasts: k640.pausedInputs.toasts }, resumed: { paused: k640.resumed.paused, totalTime: k640.resumed.totalTime }, modal: { modal: k640.modal.modal, paused: k640.modal.paused }, containerFocus: descOf(k640.containerFocus), tabs: tabs640.map(descOf), tabsBack: tabsBack640.map(descOf), afterClose: { modal: k640.afterClose.modal, paused: k640.afterClose.paused }, restoredFocus: descOf(k640.restoredFocus) });

  /* ================================================================
   * 9. Regression flows: Escape priority (prep), Space pause gate, settings, save/continue/confirm, pointer/touch, DOM stability
   * ================================================================ */
  // Escape priority / pause-settings etc at 1280 (some covered by FB-21; test prep Esc ordering & Space pause gate)
  await page.setViewport(1280, 720);
  await fresh(page); await startNew(page); await blur(page);
  const escFlow = {};
  await page.digit(1); escFlow.toolOn = (await snap(page)).activeTool;
  await page.esc(); escFlow.toolEsc = await snap(page);
  const ecell = await cellPoint(page, 'barricade', 'pt.x > 360 && pt.x < 1000 && pt.y > 100');
  await page.digit(1); await page.clickPoint(ecell.pt.x, ecell.pt.y); await page.nextFrames(2); await page.clickPoint(ecell.pt.x, ecell.pt.y); await page.nextFrames(3);
  escFlow.selected = await snap(page);
  await page.esc(); escFlow.selEsc = await snap(page);
  await page.digit(5); escFlow.baseOpen = (await snap(page)).basePanelOpen;
  await page.esc(); escFlow.baseEsc = await snap(page);
  await page.esc(); escFlow.pauseModal = await snap(page);
  await page.esc(); escFlow.resume = await snap(page);
  check('regression Esc priority (body): tool → selection → base panel → pause modal → resume; no accidental paused state after cancels', escFlow.toolOn === 'barricade' && escFlow.toolEsc.activeTool === null && escFlow.toolEsc.paused === false && escFlow.selected.selected?.kind === 'barricade' && escFlow.selEsc.selected === null && escFlow.selEsc.paused === false && escFlow.baseOpen === true && escFlow.baseEsc.basePanelOpen === false && escFlow.pauseModal.modal === 'pause' && escFlow.pauseModal.paused === true && escFlow.resume.modal === null && escFlow.resume.paused === false, { toolEsc: { tool: escFlow.toolEsc.activeTool, paused: escFlow.toolEsc.paused }, selEsc: { sel: escFlow.selEsc.selected, paused: escFlow.selEsc.paused }, base: [escFlow.baseOpen, escFlow.baseEsc.basePanelOpen], pause: { modal: escFlow.pauseModal.modal, paused: escFlow.pauseModal.paused }, resume: { modal: escFlow.resume.modal, paused: escFlow.resume.paused } });

  // Space pause gate regression (FB-07) + Space resumes
  await fresh(page); await startNew(page); await blur(page); await page.enter();
  await page.waitFor(`window.__afterheatDebug.getState().phase === 'combat'`); await page.waitFor(`window.__afterheatDebug.getState().enemies.length > 0`, 8000);
  await blur(page); await page.space(); await page.nextFrames(3);
  const g0 = await snap(page);
  await page.ekey(); await page.qkey(); await page.esc();
  const gClick = await page.evaluateFn(() => { const r = document.querySelector('#game-canvas').getBoundingClientRect(); return { x: r.left + r.width * 0.55, y: r.top + r.height * 0.52 }; });
  await page.clickPoint(gClick.x, gClick.y); await page.nextFrames(3);
  const g1 = await snap(page);
  await page.space(); await page.nextFrames(3); await delay(160);
  const g2 = await snap(page);
  check('regression FB-07 Space-pause gate: E/Q/Esc/canvas ignored while paused (paused true, no cooldown/targeting, totalTime frozen); second Space resumes and time advances', g0.paused === true && g0.modal === null && g1.paused === true && g1.od === 0 && g1.cd.flare === 0 && g1.cd.overdrive === 0 && g1.activeAbility === null && g1.totalTime === g0.totalTime && g1.toasts.length === 0 && g2.paused === false && g2.totalTime > g1.totalTime, { paused: g1.paused, od: g1.od, cd: g1.cd, activeAbility: g1.activeAbility, totalTime: [g0.totalTime, g1.totalTime, g2.totalTime], toasts: g1.toasts });

  // Settings: slider drag identity/focus, toggle reducedMotion row, persistence, reduced motion CSS, close/reopen
  await fresh(page); await page.clickSelector('#btn-title-settings'); await page.nextFrames(4);
  const slider = await page.evaluateFn(() => { const el = document.querySelector('#setting-volume'); const r = el.getBoundingClientRect(); window.__r3slider = el; return { x: r.left, y: r.top, w: r.width, h: r.height, value: el.value }; });
  const thumbX = slider.x + 10 + (slider.w - 20) * (Number(slider.value) / 100), sy = slider.y + slider.h / 2;
  await page.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: thumbX, y: sy, button: 'none', buttons: 0 });
  await page.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: thumbX, y: sy, button: 'left', buttons: 1, clickCount: 1 });
  for (let i = 1; i <= 4; i++) { await page.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: thumbX - i * 22, y: sy, button: 'left', buttons: 1 }); await delay(30); }
  const dragMid = await page.evaluate(`({ active: document.activeElement && document.activeElement.id, same: document.querySelector('#setting-volume') === window.__r3slider, val: document.querySelector('#setting-volume').value, out: document.querySelector('#setting-volume-value').textContent, uiVol: window.__afterheatDebug.getUi().settings.volume })`);
  await page.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: thumbX - 88, y: sy, button: 'left', buttons: 0, clickCount: 1 }); await page.nextFrames(2);
  // click toggles muted/grain/shake/reducedMotion labels
  for (const s of ['muted', 'grain', 'shake', 'reducedMotion']) {
    const pt = await page.evaluateFn((name) => { const input = document.querySelector(`input[data-setting="${name}"]`); const row = input.closest('label.setting-row--toggle'); const rr = row.getBoundingClientRect(); return { x: rr.left + rr.width * 0.35, y: rr.top + rr.height / 2 }; }, s);
    await page.clickPoint(pt.x, pt.y); await page.nextFrames(3);
  }
  const setAfter = await snap(page);
  const reducedInfo = await page.evaluate(`(() => { const shell = document.querySelector('.ui-shell'); return { data: shell.dataset.reducedMotion, dur: getComputedStyle(document.querySelector('#modal-settings')).animationDuration }; })()`);
  await page.esc(); await page.nextFrames(4);
  await page.clickSelector('#btn-title-settings'); await page.nextFrames(3);
  const reopened = await page.evaluate(`({ vol: document.querySelector('#setting-volume').value, out: document.querySelector('#setting-volume-value').textContent, muted: document.querySelector('#setting-muted').checked, grain: document.querySelector('#setting-grain').checked, shake: document.querySelector('#setting-shake').checked, rm: document.querySelector('#setting-reduced-motion').checked })`);
  await page.esc(); await page.nextFrames(3);
  check('regression settings: slider drag keeps same DOM node & slider focus, updates UI/output/localStorage; row clicks toggle 4 flags, persist, data-reduced-motion + CSS suppression apply, reopen reflects stored values',
    dragMid.active === 'setting-volume' && dragMid.same && dragMid.out === dragMid.val && Math.abs(dragMid.uiVol - Number(dragMid.val) / 100) < 1e-9 && setAfter.settings.muted === true && setAfter.settings.grain === false && setAfter.settings.shake === false && setAfter.settings.reducedMotion === true && setAfter.lsSettings?.reducedMotion === true && setAfter.lsSettings?.grain === false && reducedInfo.data === 'true' && parseFloat(reducedInfo.dur) <= 0.001 + 1e-6 && reopened.muted === true && reopened.grain === false && reopened.shake === false && reopened.rm === true && reopened.vol === reopened.out,
    { dragMid, settings: setAfter.settings, ls: setAfter.lsSettings && { muted: setAfter.lsSettings.muted, grain: setAfter.lsSettings.grain, reducedMotion: setAfter.lsSettings.reducedMotion }, reducedInfo, reopened });

  // Save/continue + title confirmNew cancel/confirm + pause quit cancel/confirm
  await fresh(page); await startNew(page);
  const scell = await cellPoint(page, 'barricade', 'pt.x > 360 && pt.x < 1000 && pt.y > 100');
  await blur(page); await page.digit(1); await page.clickPoint(scell.pt.x, scell.pt.y); await page.nextFrames(3);
  // clear tool selection with Esc before opening pause (Esc with tool active would cancel tool)
  await page.esc(); await page.nextFrames(2);
  await page.clickSelector('#btn-pause'); await page.nextFrames(3);
  await page.clickSelector('#modal-pause [data-action="open-confirm-quit"]'); await page.nextFrames(3);
  await page.esc(); await page.nextFrames(3);
  const quitCancel = await snap(page);
  await page.clickSelector('#modal-pause [data-action="open-confirm-quit"]'); await page.nextFrames(3);
  await page.clickSelector('#modal-confirm-quit [data-action="to-title"]'); await page.nextFrames(5);
  const titleAfterQuit = { snap: await snap(page), continueVisible: !(await page.dom('#btn-title-continue')).hidden, focus: await activeInfo(page) };
  await page.clickSelector('#btn-title-continue'); await page.waitFor(`window.__afterheatDebug.getScreen() === 'playing'`); await page.nextFrames(4);
  const continued = await snap(page);
  await page.clickSelector('#btn-pause'); await page.nextFrames(3);
  await page.clickSelector('#modal-pause [data-action="open-confirm-quit"]'); await page.nextFrames(2);
  await page.clickSelector('#modal-confirm-quit [data-action="to-title"]'); await page.nextFrames(5);
  const titleBeforeNew = await snap(page);
  const contVisBeforeNew = !(await page.dom('#btn-title-continue')).hidden;
  await page.clickSelector('#btn-title-new'); await page.nextFrames(3);
  const confirmNewShown = { modal: (await snap(page)).modal, visible: (await page.dom('#modal-confirm-new')).visible };
  await page.esc(); await page.nextFrames(3);
  const cancelNew = await snap(page);
  const contVisAfterCancel = !(await page.dom('#btn-title-continue')).hidden;
  await page.clickSelector('#btn-title-new'); await page.nextFrames(3);
  await page.clickSelector('#modal-confirm-new [data-action="confirm-new-game"]'); await page.waitFor(`window.__afterheatDebug.getScreen() === 'playing'`); await page.nextFrames(4);
  const confirmedNew = await snap(page);
  check('regression title/continue/confirm: pause quit cancel→pause; confirm→title hasSave+계속하기; continue restores barricade/scrap; title 새 게임 shows confirm, Esc cancels keeping save, confirm starts fresh wave1 while meta kept',
    quitCancel.modal === 'pause' && quitCancel.paused === true && titleAfterQuit.snap.screen === 'title' && titleAfterQuit.continueVisible && titleAfterQuit.focus.id === 'btn-title-continue' && titleAfterQuit.snap.lsSave?.barricades?.length === 1 && continued.screen === 'playing' && continued.phase === 'prep' && continued.barricades === 1 && continued.scrap === 200 && titleBeforeNew.hasSave === true && contVisBeforeNew && confirmNewShown.modal === 'confirmNew' && confirmNewShown.visible && cancelNew.screen === 'title' && cancelNew.lsSave?.barricades?.length === 1 && contVisAfterCancel && confirmedNew.screen === 'playing' && confirmedNew.phase === 'prep' && confirmedNew.scrap === 220 && confirmedNew.barricades === 0 && confirmedNew.lsSave?.scrap === 220 && confirmedNew.tutorialDomVisible === false && confirmedNew.meta.tutorialSeen === true,
    { quitCancel: { modal: quitCancel.modal, paused: quitCancel.paused }, titleAfterQuit: { screen: titleAfterQuit.snap.screen, focus: descOf(titleAfterQuit.focus), save: titleAfterQuit.snap.lsSave && { barricades: titleAfterQuit.snap.lsSave.barricades.length } }, continued: { barricades: continued.barricades, scrap: continued.scrap }, confirmNewShown, cancelNew: { saveBarricades: cancelNew.lsSave?.barricades?.length }, confirmedNew: { scrap: confirmedNew.scrap, barricades: confirmedNew.barricades, saveScrap: confirmedNew.lsSave?.scrap, tutorial: confirmedNew.tutorialDomVisible, seen: confirmedNew.meta.tutorialSeen } });

  // Tutorial first wave start: auto-dismiss, persist meta, banner; pointer-events HUD pass-through + focus ring + DOM stability + touch
  await fresh(page); await startNew(page, { dismiss: false });
  await blur(page); await page.enter(); await page.nextFrames(4);
  const tutStart = await snap(page);
  const bannerBool = await page.dom('#wave-banner.is-visible');
  check('regression tutorial on first wave start: hides, persists tutorialSeen, shows waveStart banner (wave1 now 13)', tutStart.phase === 'combat' && tutStart.tutorialDomVisible === false && tutStart.meta.tutorialSeen === true && tutStart.lsMeta?.tutorialSeen === true && bannerBool.visible && bannerBool.text.includes('첫 접촉') && bannerBool.text.includes('13개체 출현'), { phase: tutStart.phase, visible: tutStart.tutorialDomVisible, meta: tutStart.lsMeta, banner: bannerBool.text });

  // pointer-events HUD pass-through with tutorial visible
  await fresh(page); await startNew(page, { dismiss: false });
  const pePlay = await page.evaluateFn(() => {
    const cs = (sel) => getComputedStyle(document.querySelector(sel)).pointerEvents;
    const pt = (x, y) => { const el = document.elementFromPoint(x, y); return el ? `${el.tagName}#${el.id}.${String(el.className).slice(0, 24)}` : null; };
    const tutR = document.querySelector('#tutorial-panel').getBoundingClientRect(); const hintC = (() => { const r = document.querySelector('#hint-strip').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })();
    const toolR = document.querySelector('.tool-card[data-tool="barricade"]').getBoundingClientRect(); const startR = document.querySelector('#btn-start-wave').getBoundingClientRect();
    const stackR = document.querySelector('#toast-stack').getBoundingClientRect();
    return { pe: { hud: cs('#hud-layer'), topbar: cs('#topbar'), dock: cs('#dock'), tutorial: cs('#tutorial-panel'), hint: cs('#hint-strip'), tool: cs('.tool-card'), btn: cs('#btn-start-wave'), toastStack: cs('#toast-stack') }, hits: { topbarBlank: pt(520, 32), tutorialBody: pt(tutR.left + 20, tutR.top + 22), hint: pt(hintC.x, hintC.y), tool: pt(toolR.left + toolR.width / 2, toolR.top + toolR.height / 2), start: pt(startR.left + startR.width / 2, startR.top + startR.height / 2) } };
  });
  const isCanvasHit = (s) => typeof s === 'string' && s.startsWith('CANVAS#game-canvas');
  check('regression pointer-events/HUD: blank topbar, tutorial body, hint pass to canvas; tool/start buttons hit their controls; toast stack/HUD layers pointer-events none', pePlay.pe.hud === 'none' && pePlay.pe.topbar === 'none' && pePlay.pe.dock === 'none' && pePlay.pe.tutorial === 'none' && pePlay.pe.hint === 'none' && pePlay.pe.tool === 'auto' && pePlay.pe.btn === 'auto' && pePlay.pe.toastStack === 'none' && isCanvasHit(pePlay.hits.topbarBlank) && isCanvasHit(pePlay.hits.tutorialBody) && isCanvasHit(pePlay.hits.hint) && /^(SPAN|BUTTON)/.test(pePlay.hits.tool) && /^(SPAN|BUTTON)/.test(pePlay.hits.start), pePlay);

  // Focus ring on tool card via keyboard Tab
  await fresh(page); await startNew(page); await blur(page);
  const ringTab = await tabUntil(page, (a) => a.cls.includes('tool-card') && a.text.startsWith('바리게이트'));
  const ringInfo = await page.evaluate(`(() => { const a = document.activeElement; const cs = getComputedStyle(a); return { focusVisible: a.matches(':focus-visible'), outlineStyle: cs.outlineStyle, outlineWidth: cs.outlineWidth, outlineColor: cs.outlineColor, outlineOffset: cs.outlineOffset }; })()`);
  check('regression focus ring on focused tool card: :focus-visible, 2px solid #f2f0ec (--focus), offset 2px', ringTab.found && ringInfo.focusVisible && ringInfo.outlineStyle === 'solid' && ringInfo.outlineWidth === '2px' && ringInfo.outlineColor === 'rgb(242, 240, 236)' && ringInfo.outlineOffset === '2px', { tab: ringTab.seq.slice(-2), ringInfo });

  // DOM stability / idle mutations (concept: live telemetry clock #tm-time is the only allowed idle mutation)
  await fresh(page); await startNew(page);
  await page.evaluate(`(() => { window.__r3refs = {}; for (const sel of ['#topbar','#dock','#prep-dock','#combat-dock','#hint-strip','#selection-card','#base-panel','#modal-layer','#modal-settings','#end-overlay','#toast-stack','.tool-card[data-tool="barricade"]','#btn-start-wave','#core-bar-fill','.telemetry','.feed-frame','.feed-fx']) window.__r3refs[sel] = document.querySelector(sel); window.__r3Mut = []; window.__r3ResetMut = () => { window.__r3Mut = []; }; window.__r3mo = new MutationObserver((list) => { for (const m of list) { const t = m.target; const el = t.nodeType === 1 ? t : t.parentElement; window.__r3Mut.push({ type: m.type, targetId: el ? (el.id || String(el.className) || el.tagName) : String(t.nodeName), inTelemetry: !!(el && el.closest && el.closest('.telemetry')) }); } }); window.__r3mo.observe(document.querySelector('.ui-shell'), { subtree: true, childList: true, attributes: true, characterData: true }); return true; })()`);
  const mutSummary = async () => page.evaluate(`(() => { const recs = window.__r3Mut; const non = recs.filter((r) => !r.inTelemetry); const tm = recs.filter((r) => r.inTelemetry); return { total: recs.length, nonTelemetry: non.length, nonTargets: non.slice(0, 6), telemetryCount: tm.length, telemetryTargets: [...new Set(tm.map((r) => r.targetId))] }; })()`);
  await delay(520); await page.nextFrames(2);
  const idlePrepMut = await mutSummary();
  const rcell = await cellPoint(page, 'barricade', 'pt.x > 360 && pt.x < 1000 && pt.y > 100');
  await blur(page); await page.digit(1); await page.clickPoint(rcell.pt.x, rcell.pt.y); await page.nextFrames(2); await page.clickPoint(rcell.pt.x, rcell.pt.y); await page.nextFrames(3);
  await page.evaluate(`window.__r3ResetMut(); true`); await delay(520); await page.nextFrames(2);
  const idleSelMut = await mutSummary();
  await page.esc(); await page.nextFrames(2); await page.digit(5); await page.nextFrames(3);
  await page.evaluate(`window.__r3ResetMut(); true`); await delay(520); await page.nextFrames(2);
  const idleBaseMut = await mutSummary();
  await page.esc(); await page.nextFrames(2); await blur(page); await page.enter(); await page.waitFor(`window.__afterheatDebug.getState().phase === 'combat'`); await page.nextFrames(3); await blur(page); await page.space(); await page.nextFrames(3);
  await page.evaluate(`window.__r3ResetMut(); true`); await delay(520); await page.nextFrames(2);
  const idleCombatPausedMut = await mutSummary();
  const refsSame = await page.evaluate(`(() => { const out = {}; for (const [sel, el] of Object.entries(window.__r3refs)) out[sel] = document.querySelector(sel) === el; return out; })()`);
  const mutOk = (m) => m.nonTelemetry === 0 && m.telemetryTargets.every((t) => t === 'tm-time') && m.telemetryCount <= 2;
  check('regression DOM stability/perf: static skeleton node identity retained (incl. telemetry/frame) across prep/selection/base/combat; idle mutations outside live telemetry clock = 0; telemetry idle mutations only #tm-time',
    Object.values(refsSame).every(Boolean) && mutOk(idlePrepMut) && mutOk(idleSelMut) && mutOk(idleBaseMut) && mutOk(idleCombatPausedMut), { idlePrepMut, idleSelMut, idleBaseMut, idleCombatPausedMut, refsSame });

  // Touch tap at 1024×768
  await fresh(page);
  await page.cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  await page.setViewport(1024, 768); await page.navigate(url); await page.waitForBoot(); await page.nextFrames(3);
  const centerOf = async (sel) => { const r = await page.rect(sel); return { x: r.x + r.w / 2, y: r.y + r.h / 2 }; };
  let c = await centerOf('#btn-title-new'); await page.touchTap(c.x, c.y); await page.nextFrames(5);
  const t1 = await snap(page);
  c = await centerOf('#tutorial-panel [data-action="dismiss-tutorial"]'); await page.touchTap(c.x, c.y); await page.nextFrames(4);
  const tTut = (await page.dom('#tutorial-panel')).visible;
  c = await centerOf('.tool-card[data-tool="barricade"]'); await page.touchTap(c.x, c.y); await page.nextFrames(4);
  const t2 = await snap(page);
  const tcell = await cellPoint(page, 'barricade', 'pt.x > 330 && pt.y > 120 && pt.x < 1000');
  await page.touchTap(tcell.pt.x, tcell.pt.y); await page.nextFrames(4);
  const t3 = await snap(page);
  check('regression touch (CDP touch tap at 1024×768): title 새 게임, tutorial 닫기, barricade card, canvas placement all work', t1.screen === 'playing' && t1.tutorialDomVisible === true && tTut === false && t2.activeTool === 'barricade' && t3.barricades === 1 && t3.scrap === 200, { t1: { screen: t1.screen, tutorial: t1.tutorialDomVisible }, tTut, t2: { activeTool: t2.activeTool }, t3: { barricades: t3.barricades, scrap: t3.scrap } });
  await page.cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false, maxTouchPoints: 1 });
  await page.setViewport(1280, 720);

  /* ================================================================
   * 10. Concept redesign — title, feed frame/letterbox, telemetry DOM, new color cues, wave 13/64
   * ================================================================ */
  const conceptSweep = {};
  for (const [vw, vh] of [[1920, 1080], [1366, 768], [1280, 720], [1024, 768], [800, 600], [640, 480]]) {
    const key = `${vw}x${vh}`;
    await page.setViewport(vw, vh); await fresh(page); await page.nextFrames(3);
    const title = await page.evaluate(`(${conceptLayoutInPage.toString()})()`);
    if (vw === 1280 || vw === 1920 || vw === 1024 || vw === 640) await page.screenshot(`concept-title-${key}`);
    await page.clickSelector('#btn-title-new'); await page.waitFor(`window.__afterheatDebug.getScreen() === 'playing'`); await page.nextFrames(4);
    const prepTut = await page.evaluate(`(${conceptLayoutInPage.toString()})()`);
    if (vw === 1024) await page.screenshot('concept-tutorial-1024x768');
    await page.clickSelector('#tutorial-panel [data-action="dismiss-tutorial"]'); await page.nextFrames(3);
    const prep = await page.evaluate(`(${conceptLayoutInPage.toString()})()`);
    if (vw === 1280 || vw === 1920 || vw === 1024 || vw === 640) await page.screenshot(`concept-prep-${key}`);
    conceptSweep[key] = { vw, vh, title, prepTut, prep };
  }
  const csKeys = Object.keys(conceptSweep);
  const cornersInBars = (frame, vh) => frame.corners.length === 4 && frame.corners.every((c) => c.pe === 'none' && Math.abs(c.rect.w - 20) <= 0.5 && Math.abs(c.rect.h - 12) <= 0.5 && (c.cls.includes('--t') ? (c.rect.y >= 0 && c.rect.b <= 14) : (c.rect.y >= vh - 14 && c.rect.b <= vh)));
  const titleSweepOk = csKeys.every((k) => {
    const { vh, title } = conceptSweep[k];
    return title.doc.ok && title.titleVisible === true && title.attractMode === true && title.titleOff.length === 0 && title.telemetryDisplay === 'none' && title.telemetryAria === 'true' &&
      title.titleButtons.length === 3 && title.titleButtons.every((b) => !b.missing && b.hitSelf) &&
      title.frame.exists && title.frame.fxExists && title.frame.pe === 'none' && title.frame.fxPe === 'none' && title.frame.aria === 'true' && title.frame.fxAria === 'true' &&
      title.frame.bars.length === 2 && title.frame.bars.every((b) => b.pe === 'none' && Math.abs(b.rect.h - 14) <= 0.5) && title.frame.bars[0].rect.y === 0 && title.frame.bars[1].rect.b === vh &&
      title.frame.barHits.length === 0 && title.frame.cornerHits.length === 0 && cornersInBars(title.frame, vh);
  });
  check('concept title (6 viewports): rough title UI/buttons within viewport & hit-testable, telemetry hidden, overlay.attractMode true, feed frame/fx aria-hidden + pointer-events none, 14px letterbox bars with corners inside bars, no title button overlap',
    titleSweepOk, { perViewport: Object.fromEntries(csKeys.map((k) => { const { title } = conceptSweep[k]; return [k, { doc: title.doc, attractMode: title.attractMode, titleOff: title.titleOff, titleButtons: title.titleButtons, telemetryDisplay: title.telemetryDisplay, frame: { exists: title.frame.exists, pe: title.frame.pe, bars: title.frame.bars, corners: title.frame.corners, cornerHits: title.frame.cornerHits, barHits: title.frame.barHits } }]; })) });
  const prepSweepOk = csKeys.every((k) => {
    const { vw, vh, prepTut, prep } = conceptSweep[k];
    const wantTm = vw <= 900 ? 'none' : 'block';
    const baseOk = (p) => p.doc.ok && p.titleVisible === false && p.telemetryDisplay === wantTm && p.telemetryAria === 'true' && p.telemetryPE === 'none' &&
      p.frame.exists && p.frame.pe === 'none' && p.frame.bars.length === 2 && p.frame.bars.every((b) => Math.abs(b.rect.h - 14) <= 0.5) && p.frame.barHits.length === 0 && p.frame.cornerHits.length === 0 && cornersInBars(p.frame, vh) &&
      p.buttons.length > 0 && p.buttons.every((b) => b.hitSelf);
    return baseOk(prepTut) && baseOk(prep);
  });
  check('concept prep/tutorial (6 viewports): HUD & frame buttons hit-testable through frame (pointer-events none), telemetry display block at ≥1024 / none at ≤900, no doc overflow, letterbox bars/corners never overlap buttons',
    prepSweepOk, { perViewport: Object.fromEntries(csKeys.map((k) => { const { prepTut, prep } = conceptSweep[k]; return [k, { prepTut: { doc: prepTut.doc, telemetryDisplay: prepTut.telemetryDisplay, telemetryBlocks: prepTut.telemetryBlocks, telemetryOverlaps: prepTut.telemetryOverlaps, badButtons: prepTut.buttons.filter((b) => !b.hitSelf), barHits: prepTut.frame.barHits, cornerHits: prepTut.frame.cornerHits }, prep: { telemetryDisplay: prep.telemetryDisplay, telemetryBlocks: prep.telemetryBlocks, telemetryOverlaps: prep.telemetryOverlaps, badButtons: prep.buttons.filter((b) => !b.hitSelf), cornerHits: prep.frame.cornerHits } }]; })) });

  const telemetryOverlapRows = [];
  for (const k of csKeys) { const { prepTut, prep } = conceptSweep[k]; for (const [phase, p] of [['tutorial', prepTut], ['prep', prep]]) for (const o of p.telemetryOverlaps) telemetryOverlapRows.push({ vp: k, phase, ...o }); }
  check('FB-28 telemetry↔HUD overlap at 6 viewports (tutorial + prep): zero overlaps across 1920/1366/1280/1024/800/640 (telemetry hidden ≤900; 1024 mid blocks hidden)',
    telemetryOverlapRows.length === 0, { telemetryOverlapRows });

  // FB-28 / FB-34: 901–1200px telemetry rules + 1024 staged base/defender bbox
  const tmWidths = {};
  for (const w of [1024, 1040, 1100, 1200]) {
    await page.setViewport(w, 768); await fresh(page);
    await page.clickSelector('#btn-title-new'); await page.waitFor(`window.__afterheatDebug.getScreen() === 'playing'`); await page.nextFrames(4);
    const tut = await page.evaluate(`(${conceptLayoutInPage.toString()})()`);
    await page.clickSelector('#tutorial-panel [data-action="dismiss-tutorial"]'); await page.nextFrames(3);
    const prep = await page.evaluate(`(${conceptLayoutInPage.toString()})()`);
    let base = null;
    if (w === 1024) {
      await page.evaluate('document.activeElement && document.activeElement.blur(); true'); await page.digit(5); await page.nextFrames(4);
      base = await page.evaluate(`(${conceptLayoutInPage.toString()})()`);
      await page.esc(); await page.nextFrames(3);
      await page.evaluate(`window.__afterheatDebug.setPrepWave(12)`); await page.nextFrames(3);
      await page.screenshot('concept-prep-1024-wave12');
    }
    tmWidths[w] = { tut, prep, base };
  }
  const interRect = (a, b) => { if (!a || !b) return null; const w = Math.min(a.r, b.r) - Math.max(a.x, b.x), h = Math.min(a.b, b.b) - Math.max(a.y, b.y); return w > 0.5 && h > 0.5 ? { w: +w.toFixed(1), h: +h.toFixed(1) } : null; };
  const blocksAll = (p) => Object.fromEntries(p.telemetryBlocksAll.map((b) => [b.cls, b]));
  const stagedBaseBBox = { x: 828, y: 359, r: 987, b: 514 };
  const widthCheck = (w) => {
    const { tut, prep, base } = tmWidths[w];
    const all = blocksAll(prep);
    const bl = prep.telemetryBlocks.find((b) => b.cls === 'telemetry__block--bl');
    const hint = prep.targets.hint;
    const baseBboxOverlaps = prep.telemetryBlocks.map((b) => ({ cls: b.cls, overlap: interRect(b.rect, stagedBaseBBox) })).filter((x) => x.overlap);
    return tut.telemetryOverlaps.length === 0 && prep.telemetryOverlaps.length === 0 && prep.telemetryBlocks.length === 4 &&
      all['telemetry__block--lm'] && all['telemetry__block--lm'].display === 'none' && all['telemetry__block--rm'] && all['telemetry__block--rm'].display === 'none' &&
      ['tl', 'tr', 'bl', 'br'].every((k) => all['telemetry__block--' + k] && all['telemetry__block--' + k].display === 'flex') &&
      bl && hint && bl.rect.y >= 600 && bl.rect.b <= 616.5 && hint.y >= 622 && bl.rect.b < hint.y && baseBboxOverlaps.length === 0 &&
      (w !== 1024 || (base && base.telemetryOverlaps.length === 0 && base.telemetryBlocks.length === 2 && blocksAll(base)['telemetry__block--bl'].opacity === '0' && blocksAll(base)['telemetry__block--br'].opacity === '0'));
  };
  const sixAtLarge = ['1920x1080', '1366x768', '1280x720'].every((k) => conceptSweep[k].prep.telemetryBlocks.length === 6 && conceptSweep[k].prep.telemetryOverlaps.length === 0);
  const hiddenSmall = ['800x600', '640x480'].every((k) => conceptSweep[k].prep.telemetryDisplay === 'none' && conceptSweep[k].prep.telemetryBlocks.length === 0);
  check('FB-28/FB-34 901–1200px telemetry: 1024/1040/1100/1200 show only 4 blocks (tl/tr/bl/br; lm/rm display none), bl y607–616 clear of hint y622–653, tutorial/hint/topbar/dock/base overlaps 0, 1024 staged base bbox x828..987,y359..514 overlap 0; 1280/1366/1920 keep 6 blocks; 800/640 hidden',
    [1024, 1040, 1100, 1200].every(widthCheck) && sixAtLarge && hiddenSmall,
    { widths: Object.fromEntries([1024, 1040, 1100, 1200].map((w) => { const { tut, prep, base } = tmWidths[w]; const all = blocksAll(prep); return [w, { tutOverlaps: tut.telemetryOverlaps, prepOverlaps: prep.telemetryOverlaps, visibleBlocks: prep.telemetryBlocks, allDisplays: Object.fromEntries(Object.entries(all).map(([k, v]) => [k, v.display])), hint: prep.targets.hint, tutorial: prep.targets.tutorial || tut.targets.tutorial, baseOverlaps: base ? base.telemetryOverlaps : null, baseVisibleBlocks: base ? base.telemetryBlocks : null }]; })), sixAtLarge, hiddenSmall, stagedBaseBBox });

  // FB-29: feed-frame corners stay inside 14px letterbox bars, zero overlap vs HUD controls
  const frameCornerRows = csKeys.map((k) => {
    const { vh, title, prepTut, prep } = conceptSweep[k];
    const states = { title, tutorial: prepTut, prep };
    const hits = []; const badCorners = [];
    for (const [phase, p] of Object.entries(states)) {
      for (const h of p.frame.cornerHits) hits.push({ phase, ...h });
      if (!cornersInBars(p.frame, vh)) badCorners.push({ phase, corners: p.frame.corners });
    }
    return { vp: k, hits, badCorners };
  });
  check('FB-29 feed-frame corners (20×12, inset 1px) stay inside 14px letterbox bars with zero overlap vs HUD buttons across 6 viewports in title/tutorial/prep; pointer-events none, aria-hidden, bars↔buttons 0, all buttons hit-testable',
    frameCornerRows.every((r) => r.hits.length === 0 && r.badCorners.length === 0) && csKeys.every((k) => { const { title, prepTut, prep } = conceptSweep[k]; return [title, prepTut, prep].every((p) => p.frame.pe === 'none' && p.frame.aria === 'true' && p.frame.bars.length === 2 && p.frame.barHits.length === 0); }),
    { frameCornerRows });

  // FB-32 UI part: compact title block / bounded scrim / button size / focus order / overflow
  const titleUiSweep = {};
  for (const [vw, vh] of [[1920, 1080], [1280, 720], [1024, 768], [640, 480]]) {
    await page.setViewport(vw, vh); await fresh(page); await page.nextFrames(3);
    const m = await page.evaluateFn(() => {
      const R = (sel) => { const el = document.querySelector(sel); if (!el) return null; const cs = getComputedStyle(el); if (cs.display === 'none') return null; const r = el.getBoundingClientRect(); return { x: +r.x.toFixed(1), y: +r.y.toFixed(1), r: +r.right.toFixed(1), b: +r.bottom.toFixed(1), w: +r.width.toFixed(1), h: +r.height.toFixed(1), fs: parseFloat(cs.fontSize), color: cs.color, display: cs.display }; };
      const inner = R('.title-screen__inner'), menu = R('.title-menu'), meta = R('.title-meta'), ko = R('.title-screen__ko'), eyebrow = R('.title-screen__eyebrow'), logo = R('.title-screen__logo'), tag = R('.title-screen__tagline'), desc = R('.title-screen__desc'), foot = R('.title-screen__foot');
      const btns = ['#btn-title-new', '#btn-title-settings', '#btn-title-help'].map((s) => { const el = document.querySelector(s); const r = el.getBoundingClientRect(); const h = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); const cs = getComputedStyle(el); return { s, w: +r.width.toFixed(1), h: +r.height.toFixed(1), hit: !!h && (h === el || el.contains(h)), fs: parseFloat(cs.fontSize), color: cs.color }; });
      const bg = getComputedStyle(document.querySelector('#title-screen')).backgroundImage;
      const stack = [eyebrow, logo, tag, desc, menu, meta, foot].filter(Boolean);
      return { vw: innerWidth, vh: innerHeight, doc: { sw: document.documentElement.scrollWidth, sh: document.documentElement.scrollHeight }, inner, menu, meta, ko, eyebrow, logo, tag, desc, foot, btns, bg: bg.slice(0, 240), scrim520: bg.includes('520px'), orderOk: stack.every((r, i) => i === 0 || r.y >= stack[i - 1].b - 0.5), telemetry: getComputedStyle(document.querySelector('.telemetry')).display, attract: window.__afterheatDebug.getOverlay()?.attractMode === true };
    });
    titleUiSweep[`${vw}x${vh}`] = m;
  }
  await page.setViewport(1280, 720); await fresh(page); await blur(page);
  const titleTabOrder = []; for (let i = 0; i < 3; i++) { await page.tab(); titleTabOrder.push((await activeInfo(page)).id); }
  await page.evaluate(`(async () => { const { Game } = await import('/src/game/game.ts'); const g = Game.newGame(123); const s = g.toSave(); localStorage.setItem('zdefence.save.v1', JSON.stringify(s)); localStorage.setItem('zdefence.meta.v1', JSON.stringify({ bestWave: 0, clears: 0, totalKills: 0, tutorialSeen: true })); return true; })()`);
  await page.navigate(url); await page.waitForBoot(); await blur(page);
  const titleTabOrderSave = []; for (let i = 0; i < 4; i++) { await page.tab(); titleTabOrderSave.push((await activeInfo(page)).id); }
  const titleSizes = { '1920x1080': { koMin: 140, koMax: 150, innerMin: 319, innerMax: 320.5 }, '1280x720': { koMin: 95, koMax: 105, innerMin: 319, innerMax: 320.5 }, '1024x768': { koMin: 90, koMax: 100, innerMin: 304, innerMax: 305.5 }, '640x480': { koMin: 58, koMax: 65, innerMin: 299, innerMax: 300.5 } };
  const titleUiOk = Object.entries(titleSizes).every(([k, lim]) => {
    const m = titleUiSweep[k];
    return m.doc.sw <= m.vw + 1 && m.doc.sh <= m.vh + 1 && m.inner && m.inner.w >= lim.innerMin && m.inner.w <= lim.innerMax && m.inner.x >= 0 && m.inner.r <= m.vw && m.inner.y >= 0 && m.inner.b <= m.vh &&
      m.menu && m.menu.w <= 300.5 && m.meta && m.meta.w <= 300.5 && m.ko && m.ko.fs >= lim.koMin && m.ko.fs <= lim.koMax && m.ko.color === 'rgb(255, 255, 255)' &&
      m.btns.length === 3 && m.btns.every((b) => b.hit && b.h >= 39.5 && b.w >= 140) &&
      m.scrim520 === true && m.orderOk === true && m.telemetry === 'none' && m.attract === true &&
      (k === '640x480' ? (m.desc === null && m.foot === null) : (m.tag && m.desc && m.foot));
  });
  check('FB-32 UI title compact/readable: 1920/1280/1024/640 title block ≤320px wide, menu/meta ≤300px, scrim ends at 520px, title font 148/99.84/94.2/60.8px (not collapsed), buttons ≥40px & hit, vertical order no overlap, overflow 0, telemetry hidden/attractMode true, Tab order new→settings→help (with save: continue→new→settings→help)',
    titleUiOk && JSON.stringify(titleTabOrder) === JSON.stringify(['btn-title-new', 'btn-title-settings', 'btn-title-help']) && JSON.stringify(titleTabOrderSave) === JSON.stringify(['btn-title-continue', 'btn-title-new', 'btn-title-settings', 'btn-title-help']),
    { titleUiSweep, titleTabOrder, titleTabOrderSave });

  // Telemetry behavior, click-through, modal/result hide, canvas telemetry duplication, screenshots
  await page.setViewport(1280, 720); await fresh(page); await page.nextFrames(3);
  const titleTm = await page.evaluate(`(() => { const t = document.querySelector('.telemetry'); const o = window.__afterheatDebug.getOverlay(); return { display: getComputedStyle(t).display, aria: t.getAttribute('aria-hidden'), pe: getComputedStyle(t).pointerEvents, attractMode: o?.attractMode === true }; })()`);
  await page.clickSelector('#btn-title-new'); await page.waitFor(`window.__afterheatDebug.getScreen() === 'playing'`); await page.nextFrames(4);
  await page.clickSelector('#tutorial-panel [data-action="dismiss-tutorial"]'); await page.nextFrames(3);
  await page.evaluateFn(() => { window.__r3TMPointer = 0; const cv = document.querySelector('#game-canvas'); cv.addEventListener('pointerdown', () => { window.__r3TMPointer++; }, true); return true; });
  const tmRead = () => page.evaluate(`(() => { const t = document.querySelector('.telemetry'); const g = (id) => document.querySelector('#' + id)?.textContent ?? null; const block = (sel) => { const el = document.querySelector(sel); const cs = el ? getComputedStyle(el) : null; return cs ? { display: cs.display, opacity: cs.opacity } : null; }; return { hidden: t.hidden, display: getComputedStyle(t).display, aria: t.getAttribute('aria-hidden'), pe: getComputedStyle(t).pointerEvents, blocksVisible: Array.from(document.querySelectorAll('.telemetry__block')).filter((el) => { const cs = getComputedStyle(el); const r = el.getBoundingClientRect(); return cs.display !== 'none' && parseFloat(cs.opacity) > 0.01 && r.width > 0.5; }).length, values: { nav: g('tm-nav'), pt: g('tm-pt'), fov: g('tm-fov'), rng: g('tm-rng'), time: g('tm-time'), temp: g('tm-temp'), cam: g('tm-cam'), navpct: g('tm-navpct'), spd: g('tm-spd'), alt: g('tm-alt'), dest: g('tm-dest'), ctrl: g('tm-ctrl'), stab: g('tm-stab'), lat: g('tm-lat'), lon: g('tm-lon'), dp: g('tm-dp') }, lm: block('.telemetry__block--lm'), rm: block('.telemetry__block--rm'), attractMode: window.__afterheatDebug.getOverlay()?.attractMode === true }; })()`);
  const tmPrep = await tmRead();
  await delay(1100);
  const tmTimeLater = await page.evaluate(`document.querySelector('#tm-time').textContent`);
  const tmClickPt = await page.evaluateFn(() => { const el = document.querySelector('.telemetry__block--tl'); const r = el.getBoundingClientRect(); const x = r.x + 8, y = r.y + r.height / 2; const h = document.elementFromPoint(x, y); return { x, y, hit: h ? h.tagName + '#' + h.id : null }; });
  const tmStateBefore = await snap(page);
  await page.clickPoint(tmClickPt.x, tmClickPt.y); await page.nextFrames(2);
  const tmClickAfter = await page.evaluate(`({ pointer: window.__r3TMPointer, scrap: window.__afterheatDebug.getState().scrap, levels: { ...window.__afterheatDebug.getState().base.levels } })`);
  await page.evaluate('document.activeElement && document.activeElement.blur(); true'); await page.enter();
  await page.waitFor(`window.__afterheatDebug.getState().phase === 'combat'`); await page.waitFor(`window.__afterheatDebug.getState().enemies.length > 0`, 8000); await page.nextFrames(4);
  const tmCombat = await tmRead();
  await page.screenshot('concept-combat-1280x720');
  await blur(page); await page.fkey(); await page.nextFrames(3); const tmSpeed = await tmRead();
  await page.evaluate(`window.__afterheatDebug.setBaseHp(20)`); await page.nextFrames(3); const tmLow = await tmRead();
  await page.clickCenter('#btn-pause'); await page.nextFrames(4); const tmModal = await tmRead();
  await page.esc(); await page.nextFrames(3); const tmAfterModal = await tmRead();
  await page.evaluate(`window.__afterheatDebug.setBaseHp(0)`); await page.waitFor(`window.__afterheatDebug.getState().phase === 'defeat'`); await page.nextFrames(5); const tmDefeat = await tmRead();
  const timeRe = /^\d{2}:\d{2}:\d{2}$/;
  check('concept telemetry DOM: title hidden/attractMode true; playing visible 6 blocks, aria-hidden, pointer-events none, canvas click passes through; live time/values (prep → combat → 2x → core 20% → modal/defeat hidden) with no canvas duplicate',
    titleTm.display === 'none' && titleTm.aria === 'true' && titleTm.pe === 'none' && titleTm.attractMode === true &&
    tmPrep.hidden === false && tmPrep.display === 'block' && tmPrep.aria === 'true' && tmPrep.pe === 'none' && tmPrep.blocksVisible === 6 && tmPrep.attractMode === false &&
    tmPrep.values.nav === 'HOLD' && tmPrep.values.pt === 'WG-01' && tmPrep.values.ctrl === 'PREP' && tmPrep.values.cam === '02 // STBY' && tmPrep.values.alt === '220' && tmPrep.values.dest === '0T' && tmPrep.values.lon === '0/0' && tmPrep.values.dp === '100/100' && tmPrep.values.navpct === '[100]' && tmPrep.values.stab === '100%' && tmPrep.values.spd === '1.0X' && tmPrep.values.lat === 'WG-01C' && tmPrep.values.rng === '[RNG --.-]' && timeRe.test(tmPrep.values.time) && tmTimeLater !== tmPrep.values.time &&
    tmClickPt.hit === 'CANVAS#game-canvas' && tmClickAfter.pointer === 1 && tmClickAfter.scrap === tmStateBefore.scrap && tmClickAfter.levels.fortify === 0 && tmClickAfter.levels.armory === 0 && tmClickAfter.levels.survivors === 0 &&
    tmCombat.values.nav === 'TRACK' && tmCombat.values.pt === 'WG-01' && tmCombat.values.ctrl === 'CMBT' && tmCombat.values.cam === '02 // LIVE' && tmCombat.values.lon === '0/13' && /^\d+T$/.test(tmCombat.values.dest) && parseInt(tmCombat.values.dest, 10) > 0 && /^\[RNG \d+\.\d\]$/.test(tmCombat.values.rng) &&
    tmSpeed.values.spd === '2.0X' &&
    tmLow.values.navpct === '[20]' && tmLow.values.stab === '20%' && tmLow.values.dp === '20/100' && parseFloat(tmLow.values.temp) > 18 && parseFloat(tmLow.values.fov) > 56 &&
    tmModal.hidden === true && tmModal.display === 'none' && tmAfterModal.hidden === false && tmAfterModal.display === 'block' && tmDefeat.hidden === true && tmDefeat.display === 'none' && tmDefeat.attractMode === false,
    { titleTm, tmPrep, tmTimeLater, tmClickPt, tmClickAfter, tmCombat, tmSpeed, tmLow, tmModal, tmAfterModal, tmDefeat });

  // README telemetry hide rules: height ≤660 hides mid blocks; base/selection panels hide lower+mid blocks (opacity 0)
  await page.setViewport(1024, 600); await fresh(page);
  await page.clickSelector('#btn-title-new'); await page.waitFor(`window.__afterheatDebug.getScreen() === 'playing'`); await page.nextFrames(4);
  await page.clickSelector('#tutorial-panel [data-action="dismiss-tutorial"]'); await page.nextFrames(3);
  const tmBlockStyles = () => page.evaluate(`(() => { const out = {}; for (const el of document.querySelectorAll('.telemetry__block')) { const cls = el.className.replace('telemetry__block ', ''); const cs = getComputedStyle(el); out[cls] = { display: cs.display, opacity: cs.opacity }; } return { display: getComputedStyle(document.querySelector('.telemetry')).display, blocks: out, dataPanel: document.querySelector('.ui-shell').dataset.panel }; })()`);
  const tmShort = await tmBlockStyles();
  await page.evaluate('document.activeElement && document.activeElement.blur(); true'); await page.digit(5); await page.nextFrames(4);
  const tmBase = await tmBlockStyles();
  await page.esc(); await page.nextFrames(3);
  await page.evaluate('document.activeElement && document.activeElement.blur(); true'); await page.digit(1); await page.nextFrames(2);
  const sCell = await cellPoint(page, 'barricade', 'pt.x > 300 && pt.x < 700 && pt.y > 100');
  await page.clickPoint(sCell.pt.x, sCell.pt.y); await page.nextFrames(3); await page.evaluate('document.activeElement && document.activeElement.blur(); true'); await page.digit(1); await page.nextFrames(2); await page.clickPoint(sCell.pt.x, sCell.pt.y); await page.nextFrames(4);
  const tmSel = await tmBlockStyles();
  check('concept telemetry hide rules (README): at 1024×600 (height≤660) lm/rm are display none; base & selection panels hide bl/br/lm (opacity 0) while top blocks stay visible',
    tmShort.display === 'block' && tmShort.blocks['telemetry__block--lm'].display === 'none' && tmShort.blocks['telemetry__block--rm'].display === 'none' && tmShort.blocks['telemetry__block--tl'].display === 'flex' && tmShort.blocks['telemetry__block--tr'].display === 'flex' && tmShort.blocks['telemetry__block--bl'].display === 'flex' && tmShort.blocks['telemetry__block--br'].display === 'flex' &&
    tmBase.dataPanel === 'base' && tmBase.blocks['telemetry__block--bl'].opacity === '0' && tmBase.blocks['telemetry__block--br'].opacity === '0' && tmBase.blocks['telemetry__block--lm'].opacity === '0' && tmBase.blocks['telemetry__block--tl'].opacity === '0.86' && tmBase.blocks['telemetry__block--tr'].opacity === '0.86' &&
    tmSel.dataPanel === 'selection' && tmSel.blocks['telemetry__block--bl'].opacity === '0' && tmSel.blocks['telemetry__block--br'].opacity === '0' && tmSel.blocks['telemetry__block--lm'].opacity === '0' && tmSel.blocks['telemetry__block--tl'].opacity === '0.86' && tmSel.blocks['telemetry__block--tr'].opacity === '0.86',
    { tmShort, tmBase, tmSel });

  // 1920×1080 combat screenshot for concept visual review
  await page.setViewport(1920, 1080); await fresh(page);
  await page.clickSelector('#btn-title-new'); await page.waitFor(`window.__afterheatDebug.getScreen() === 'playing'`); await page.nextFrames(4);
  await page.clickSelector('#tutorial-panel [data-action="dismiss-tutorial"]'); await page.nextFrames(3);
  await blur(page); await page.enter(); await page.waitFor(`window.__afterheatDebug.getState().phase === 'combat'`); await page.waitFor(`window.__afterheatDebug.getState().enemies.length > 0`, 8000); await page.nextFrames(5);
  await page.screenshot('concept-combat-1920x1080');

  // Wave 12 (64 total) and endless wave 13 (60 total) notation
  await page.setViewport(1280, 720); await fresh(page);
  await page.clickSelector('#btn-title-new'); await page.waitFor(`window.__afterheatDebug.getScreen() === 'playing'`); await page.nextFrames(4);
  await page.clickSelector('#tutorial-panel [data-action="dismiss-tutorial"]'); await page.nextFrames(3);
  await page.evaluate(`window.__afterheatDebug.setPrepWave(12)`); await page.nextFrames(3);
  const w12Dom = await page.evaluate(`({ wave: document.querySelector('#hud-wave').textContent, total: document.querySelector('#wave-total').textContent, chips: Array.from(document.querySelector('#wave-chips').children).map((e) => e.textContent.trim()), name: document.querySelector('#next-wave-name').textContent, maimed: document.querySelector('#wave-maimed').textContent })`);
  await page.evaluate(`(async () => { const { Game } = await import('/src/game/game.ts'); const g = Game.newGame(555); g.state.wave = 13; g.state.endless = true; const s = g.toSave(); localStorage.setItem('zdefence.save.v1', JSON.stringify(s)); localStorage.setItem('zdefence.meta.v1', JSON.stringify({ bestWave: 12, clears: 1, totalKills: 100, tutorialSeen: true })); return true; })()`);
  await page.navigate(url); await page.waitForBoot(); await page.clickSelector('#btn-title-continue'); await page.waitFor(`window.__afterheatDebug.getScreen() === 'playing'`); await page.nextFrames(4);
  const w13Dom = await page.evaluate(`({ wave: document.querySelector('#hud-wave').textContent, total: document.querySelector('#wave-total').textContent, chips: Array.from(document.querySelector('#wave-chips').children).map((e) => e.textContent.trim()), name: document.querySelector('#next-wave-name').textContent, maimed: document.querySelector('#wave-maimed').textContent, lat: document.querySelector('#tm-lat').textContent, stateWave: window.__afterheatDebug.getState().wave, endless: window.__afterheatDebug.getState().endless })`);
  check('concept wave notation: W12 prep shows 12 / 총 64 / 5 chips / 기형 16; endless W13 save-continue shows 13 / 총 60 / 4 chips / 잔존 13 / 기형 16 and telemetry WG-13E',
    w12Dom.wave === '12' && w12Dom.total === '총 64' && JSON.stringify(w12Dom.chips) === JSON.stringify(['13 배회자', '13 질주자', '25 파괴자', '12 비명자', '1 거대체']) && w12Dom.name === '마지막 열기' && w12Dom.maimed === '기형 16' &&
    w13Dom.wave === '13' && w13Dom.total === '총 60' && JSON.stringify(w13Dom.chips) === JSON.stringify(['20 배회자', '24 질주자', '9 파괴자', '7 비명자']) && w13Dom.name === '잔존 13' && w13Dom.maimed === '기형 16' && w13Dom.lat === 'WG-13E' && w13Dom.stateWave === 13 && w13Dom.endless === true,
    { w12Dom, w13Dom });

  // Non-color cues for color-blind support under crimson-heavy concept theme
  await page.setViewport(1280, 720); await fresh(page);
  await page.clickSelector('#btn-title-new'); await page.waitFor(`window.__afterheatDebug.getScreen() === 'playing'`); await page.nextFrames(4);
  await page.clickSelector('#tutorial-panel [data-action="dismiss-tutorial"]'); await page.nextFrames(3);
  const cueLocked = await page.evaluate(`(() => { const b = document.querySelector('.tool-card[data-tool="mg"]'); const lock = b.querySelector('.tool-card__lock'); const cs = getComputedStyle(b); const lcs = getComputedStyle(lock); return { cls: b.className, borderStyle: cs.borderStyle, aria: b.getAttribute('aria-disabled'), lockHidden: lock.hidden, lockText: lock.textContent.trim(), lockDisplay: lcs.display, lockBg: lcs.backgroundImage }; })()`);
  await page.evaluate('document.activeElement && document.activeElement.blur(); true'); const mgR = await page.rect('.tool-card[data-tool="mg"]'); await page.clickPoint(mgR.x + mgR.w / 2, mgR.y + mgR.h / 2); await page.nextFrames(3);
  const cueToast = await page.evaluate(`(() => { const t = document.querySelector('#toast-stack .toast'); if (!t) return null; const cs = getComputedStyle(t); return { cls: t.className, tone: t.dataset.tone, borderLeftStyle: cs.borderLeftStyle, borderLeftWidth: cs.borderLeftWidth, text: t.querySelector('.toast__text').textContent }; })()`);
  await page.evaluate(`(async () => { const { Game } = await import('/src/game/game.ts'); const g = Game.newGame(777); const s = g.toSave(); s.scrap = 30; localStorage.setItem('zdefence.save.v1', JSON.stringify(s)); localStorage.setItem('zdefence.meta.v1', JSON.stringify({ bestWave: 0, clears: 0, totalKills: 0, tutorialSeen: true })); return true; })()`);
  await page.navigate(url); await page.waitForBoot(); await page.clickSelector('#btn-title-continue'); await page.waitFor(`window.__afterheatDebug.getScreen() === 'playing'`); await page.nextFrames(4);
  const cueUnaff = await page.evaluate(`(() => { const b = document.querySelector('.tool-card[data-tool="pistol"]'); const c = b.querySelector('.tool-card__cost'); const cs = getComputedStyle(c); return { cls: b.className, cost: c.textContent.trim(), decoLine: cs.textDecorationLine, decoStyle: cs.textDecorationStyle, color: cs.color, aria: b.getAttribute('aria-disabled') }; })()`);
  await page.evaluate('document.activeElement && document.activeElement.blur(); true'); await page.digit(5); await page.nextFrames(4);
  const cueTrack = await page.evaluate(`(() => { const c = document.querySelector('.track-card[data-track="fortify"]'); const btn = c.querySelector('[data-role="buy"]'); return { cls: c.className, borderStyle: getComputedStyle(c).borderStyle, btnAria: btn.getAttribute('aria-disabled'), btnText: btn.textContent.replace(/\\s+/g, ' ').trim() }; })()`);
  await page.esc(); await page.nextFrames(3); await blur(page); await page.enter(); await page.waitFor(`window.__afterheatDebug.getState().phase === 'combat'`); await page.nextFrames(4);
  await page.evaluate(`window.__afterheatDebug.setBaseHp(20)`); await page.nextFrames(3);
  const cueWarn = await page.evaluate(`(() => { const stat = document.querySelector('#core-stat'); const w = document.querySelector('#core-warning'); const fill = document.querySelector('#core-bar-fill'); return { cls: stat.className, warnHidden: w.hidden, warnText: w.textContent, fillBg: getComputedStyle(fill).backgroundImage, coreAria: document.querySelector('#core-bar').getAttribute('aria-valuenow') }; })()`);
  await page.evaluate(`window.__afterheatDebug.setBaseHp(0)`); await page.waitFor(`window.__afterheatDebug.getState().phase === 'defeat'`); await page.nextFrames(5);
  const cueDefeat = await page.evaluate(`(() => { const c = document.querySelector('.end-card'); return { result: document.querySelector('#end-overlay').dataset.result, borderStyle: getComputedStyle(c).borderStyle, title: document.querySelector('#end-title').textContent }; })()`);
  check('concept non-color cues (color-blind support): locked tool dashed border + lock text/pattern; error toast double left border; unaffordable cost dotted underline; unaffordable base track dashed + label; core warning text 위기 + red bar; defeat card dashed border',
    cueLocked.borderStyle === 'dashed' && cueLocked.aria === 'true' && cueLocked.lockHidden === false && cueLocked.lockText === '무기고 Lv1 필요' && cueLocked.lockDisplay === 'block' && cueLocked.lockBg.includes('repeating-linear-gradient') &&
    cueToast && cueToast.tone === 'error' && cueToast.borderLeftStyle === 'double' &&
    cueUnaff.cls.includes('is-unaffordable') && cueUnaff.decoStyle === 'dotted' && cueUnaff.decoLine.includes('underline') &&
    cueTrack.cls.includes('is-unaffordable') && cueTrack.borderStyle === 'dashed' && cueTrack.btnAria === 'true' && cueTrack.btnText.includes('잔해 부족') &&
    cueWarn.cls.includes('is-warning') && cueWarn.warnHidden === false && cueWarn.warnText === '위기' && cueWarn.coreAria === '20' && cueWarn.fillBg.includes('rgb(226, 58, 82)') &&
    cueDefeat.result === 'defeat' && cueDefeat.borderStyle === 'dashed' && cueDefeat.title === '방호선 붕괴',
    { cueLocked, cueToast, cueUnaff, cueTrack, cueWarn, cueDefeat });

  /* ================================================================
   * Summary
   * ================================================================ */
  const checksPassed = checks.filter((c) => c.pass).length;
  const regsObserved = regressions.filter((r) => r.pass).length;
  const failedChecks = checks.filter((c) => !c.pass);
  const summary = {
    timestamp: new Date().toISOString(), outDir,
    checks: { total: checks.length, passed: checksPassed, failed: failedChecks.length },
    regressions: { total: regressions.length, observed: regsObserved, notObserved: regressions.length - regsObserved },
    failedChecks, regressionsNotObserved: regressions.filter((r) => !r.pass),
    layoutSummary: Object.fromEntries(Object.entries(layoutReport).map(([vp, r]) => [vp, { titleOk: r.title.doc.ok, tutInitial: r.tutInitial, baseCollapsed: r.baseCollapsed, tutRestored: r.tutRestored, settingsFit: r.settingsFit, helpFit: r.helpFit, prepOverlaps: r.prep.overlaps, prepOffscreen: r.prep.offscreen.length, prepClipped: r.prep.clipped, prepRichOverlaps: r.prepRich.overlaps, baseRichClampedLines: r.baseRich.clampedLines, combatTop12: { badInfo: r.combatTop12.badInfo, topOverflow: r.combatTop12.topOverflow, chips: r.combatTop12.chips, name: r.combatTop12.name, best: r.combatTop12.best, maimed: r.combatTop12.maimed }, combatDock: r.combatDock, defeatFits: r.defeatCard.fits, waveBad: r.prepSweep.filter((m) => m.badInfo.length || (m.chips.visible && (m.chips.clipped || m.chips.children.some((c) => !c.insideChips))) || !m.name || (m.best && m.best.display === 'none') || (!m.maimed.hidden && m.maimed.display === 'none')).map((m) => ({ w: m.w, chips: { sw: m.chips.sw, cw: m.chips.cw, missing: m.chips.children.filter((c) => !c.insideChips || !c.insideInfo).map((c) => c.text) }, best: m.best, maimed: m.maimed, badInfo: m.badInfo.slice(0, 2) })) }])),
  };
  fs.writeFileSync(path.join(outDir, 'r3-audit-summary.json'), JSON.stringify({ ...summary, checks, regressions }, null, 2));
  console.log(`R3_AUDIT checks=${checksPassed}/${checks.length} regressions_observed=${regsObserved}/${regressions.length}`);
  for (const r of regressions) console.log(`  [${r.pass ? 'OBSERVED' : 'NOT-OBSERVED'}] ${r.id} ${r.name}`);
  for (const c of failedChecks) console.log(`  [CHECK-FAIL] ${c.name} :: ${safeJson(c.detail, 1200)}`);
  for (const r of regressions.filter((x) => !x.pass)) console.log(`  [REGRESSION-MISS] ${r.id} ${r.name} :: ${safeJson(r.detail, 900)}`);
  console.log('OUT', path.join(outDir, 'r3-audit-summary.json'));
  if (failedChecks.length > 0 || regsObserved !== regressions.length) process.exitCode = 1;
} catch (err) {
  console.error('R3_AUDIT ERROR', err && err.stack || err);
  if (server) console.error('SERVER LOG', server.output().slice(-1500));
  process.exitCode = 1;
} finally {
  await closeR3({ ...(br || {}), server, outDir, keepOut: argv.includes('--keep') || !outDir.startsWith(os.tmpdir()) });
}
