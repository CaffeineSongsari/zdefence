/**
 * R3 truth table — run inside real Chrome against current sources via Vite dev.
 * Checks displayed values (HUD/Dock/Overlays/Feedback) against config/state/waves:
 * tool costs/locks/affordability, barricade/tower upgrade cards & refunds, base tracks,
 * repair costs, ability states, core warning threshold, combat progress, end overlays,
 * title meta, preview-vs-runtime wave composition, and feedback banner/toast text.
 *
 * Run: node tests/qa/r3/truth-table.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { closeR3, launchR3, startDevServer } from './harness.mjs';

const outDir = path.join(os.tmpdir(), 'afterheat-r3-truth');
fs.mkdirSync(outDir, { recursive: true });
const server = await startDevServer();
const url = `${server.url}?e2e=1`;
let br = null;

async function inPageTruth() {
  const results = [];
  const problems = [];
  const ok = (name, cond, detail) => {
    results.push({ name, pass: !!cond });
    if (!cond) problems.push({ name, detail });
  };
  const eq = (name, actual, expected) => ok(name, JSON.stringify(actual) === JSON.stringify(expected), { actual, expected });
  const txt = (el) => (el?.textContent || '').replace(/\s+/g, ' ').trim();

  const format = await import('/src/ui/format.ts');
  const wavesMod = await import('/src/game/waves.ts');
  const config = await import('/src/game/config.ts');
  const { Game } = await import('/src/game/game.ts');
  const stateMod = await import('/src/integration/state.ts');
  const { Hud } = await import('/src/ui/hud.ts');
  const { Feedback } = await import('/src/ui/feedback.ts');

  /* ---------- 1. Wave preview vs actual runtime composition ---------- */
  const waveRows = [];
  for (const endless of [false, true]) {
    const arr = endless ? [13, 14, 15, 16, 17, 18] : [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
    for (const w of arr) {
      const preview = wavesMod.getWavePreview(w, endless);
      const built = wavesMod.buildWave(w, endless);
      const ps = format.summarizeWavePreview(preview);
      const entries = built.entries || [];
      const rt = { wave: w, name: built.name, isBoss: built.isBoss, entries, nextIndex: 0, elapsed: 0, total: entries.length, killed: 0, breached: 0 };
      const rs = format.summarizeWaveRuntime(rt);
      const same = JSON.stringify(ps.chips) === JSON.stringify(rs.chips) && ps.total === rs.total && ps.name === rs.name && ps.isBoss === rs.isBoss && ps.maimed === rs.maimed;
      if (!same) waveRows.push({ endless, w, ps, rs });
    }
  }
  ok('wave preview summary == built runtime summary for campaign 1-12 and endless 13-18', waveRows.length === 0, waveRows.slice(0, 3));
  // Concept density redesign: explicit wave totals (W1 13 -> W12 64; endless 13 = 60).
  const expectedCampaignTotals = { 1: 13, 2: 17, 3: 22, 4: 27, 5: 36, 6: 43, 7: 50, 8: 54, 9: 58, 10: 60, 11: 62, 12: 64 };
  const campaignTotals = {};
  for (const w of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]) campaignTotals[w] = wavesMod.buildWave(w, false).entries.length;
  ok('campaign wave totals match concept table (W1 13, W4 27, W8 54, W12 64)', JSON.stringify(campaignTotals) === JSON.stringify(expectedCampaignTotals), { actual: campaignTotals, expected: expectedCampaignTotals });
  const expectedEndlessTotals = { 13: 60, 14: 63, 15: 66, 16: 69, 17: 70, 18: 70 };
  const endlessTotals = {};
  for (const w of [13, 14, 15, 16, 17, 18]) endlessTotals[w] = wavesMod.buildWave(w, true).entries.length;
  ok('endless wave totals match concept table (13=60, 16=69, 18=70)', JSON.stringify(endlessTotals) === JSON.stringify(expectedEndlessTotals), { actual: endlessTotals, expected: expectedEndlessTotals });
  // Wave 12 known: boss true, colossus count 1, maimed >0, total 64
  const w12 = wavesMod.getWavePreview(12, false);
  const w12s = format.summarizeWavePreview(w12);
  ok('wave 12 preview has total 64 + boss flag + colossus chip + maimed 16', w12s.total === 64 && w12s.isBoss === true && w12s.chips.some((c) => c.type === 'colossus' && c.count === 1) && w12s.maimed === 16, w12s);
  for (const w of [4, 8, 12]) {
    ok(`wave ${w} isBoss + colossus entry present`, wavesMod.buildWave(w, false).isBoss === true && wavesMod.buildWave(w, false).entries.some((e) => e.type === 'colossus'));
  }

  /* ---------- 2. Create synthetic HUD ---------- */
  const host = document.createElement('div');
  host.id = 'r3-synth-host';
  host.style.cssText = 'position:fixed;inset:0;z-index:99999;pointer-events:none;';
  document.body.append(host);
  const actions = [];
  const hud = new Hud(host, { onAction: (a) => actions.push(a) });
  const q = (sel) => host.querySelector(sel);
  // FB-26 (R3-08): unavailable action buttons must stay natively enabled & focusable,
  // expose aria-disabled="true", and still emit their normal UIAction on click so the
  // App can show the same failure toast as the keyboard path.
  const upState = (btn) => `${btn.disabled ? 'native-disabled' : 'native-enabled'}/${btn.getAttribute('aria-disabled') === 'true' ? 'aria-disabled' : 'aria-enabled'}/tab${btn.tabIndex}`;
  const clickEmits = (btn, expected) => {
    actions.length = 0;
    btn.click();
    const got = actions.slice();
    let same = got.length === 1;
    if (same) for (const k of Object.keys(expected)) if (got[0]?.[k] !== expected[k]) same = false;
    return { ok: same, got };
  };
  let game = Game.newGame(4242);
  let st = game.state;
  const baseUi = () => ({
    screen: 'playing', paused: false, speed: 1, activeTool: null, activeAbility: null, selected: null,
    basePanelOpen: false, modal: null, hasSave: true, settings: { ...config.DEFAULT_SETTINGS },
    meta: { ...config.DEFAULT_META }, tutorialVisible: false,
  });
  let ui = baseUi();
  const render = (patchUi = {}, patchState = null) => {
    ui = { ...ui, ...patchUi };
    if (patchState) Object.assign(st, patchState);
    hud.update(st, ui);
  };
  const freshGame = () => {
    game = Game.newGame(4242);
    st = game.state;
    ui = baseUi();
    actions.length = 0;
    hud.update(st, ui);
    return game;
  };

  /* 2a. fresh prep */
  game = freshGame();
  eq('prep topbar wave', txt(q('#hud-wave')), '01');
  eq('prep phase label', txt(q('#hud-phase')), '정비');
  ok('prep wave info visible / combat hidden', !q('#wave-info-prep').hidden && q('#wave-info-combat').hidden);
  eq('prep wave name', txt(q('#next-wave-name')), '첫 접촉');
  eq('prep wave total', txt(q('#wave-total')), '총 13');
  eq('prep wave chips', Array.from(q('#wave-chips').children).map(txt), ['13 배회자']);
  ok('prep wave1 no boss/maimed', q('#next-wave-boss').hidden && q('#wave-maimed').hidden);
  eq('prep scrap', txt(q('#hud-scrap')), '220');
  eq('prep core', txt(q('#core-text')), '100 / 100');
  eq('prep core aria-valuenow', q('#core-bar').getAttribute('aria-valuenow'), '100');
  ok('prep core not warning', !q('#core-stat').classList.contains('is-warning') && q('#core-warning').hidden);
  eq('prep best no record', txt(q('#hud-best')), '—');
  eq('prep tools labels/costs', Array.from(host.querySelectorAll('.tool-card[data-tool]')).map((b) => [b.dataset.tool, txt(b.querySelector('.tool-card__name')), txt(b.querySelector('.tool-card__cost')), b.querySelector('.tool-card__meta').textContent.replace(/\s+/g, ' ').trim()]), [
    ['barricade', '바리게이트', '20', '20 잔해'],
    ['pistol', '권총감시탑', '60', '60 잔해'],
    ['mg', '기관총포탑', '140', '140 잔해'],
    ['grenade', '유탄발사기', '260', '260 잔해'],
  ]);
  const mgBtn = q('.tool-card[data-tool="mg"]');
  const grBtn = q('.tool-card[data-tool="grenade"]');
  ok('mg locked at armory 0 with reason text + aria', mgBtn.classList.contains('is-locked') && mgBtn.getAttribute('aria-disabled') === 'true' && !q('.tool-card[data-tool="mg"] .tool-card__lock').hidden && txt(q('.tool-card[data-tool="mg"] .tool-card__lock')) === '무기고 Lv1 필요' && (mgBtn.getAttribute('aria-label') || '').includes('무기고 Lv1 필요'), mgBtn.getAttribute('aria-label'));
  ok('grenade locked at armory 0 with Lv2 reason', grBtn.classList.contains('is-locked') && txt(q('.tool-card[data-tool="grenade"] .tool-card__lock')) === '무기고 Lv2 필요');
  ok('prep dock visible / combat dock hidden', !q('#prep-dock').hidden && q('#combat-dock').hidden);
  ok('fresh prep hint default visible', !q('#hint-strip').hidden && txt(q('#hint-text')).includes('바리게이트를 놓아'), txt(q('#hint-text')));
  ok('fresh prep selection/base hidden', q('#selection-card').hidden && q('#base-panel').hidden);
  ok('fresh prep topbar pause aria-pressed false', q('#btn-pause').getAttribute('aria-pressed') === 'false');

  /* 2b. tool afford/lock states with scrap 30 */
  st.scrap = 30; render();
  const barBtn = q('.tool-card[data-tool="barricade"]');
  const pisBtn = q('.tool-card[data-tool="pistol"]');
  ok('scrap30: barricade affordable, pistol unaffordable w/ class+aria', !barBtn.classList.contains('is-unaffordable') && pisBtn.classList.contains('is-unaffordable') && !pisBtn.classList.contains('is-locked') && (pisBtn.getAttribute('aria-label') || '').includes('잔해 부족'), { bar: barBtn.className, pis: pisBtn.className, pisAria: pisBtn.getAttribute('aria-label') });
  ok('scrap30: locked mg has no unaffordable class and aria lock', mgBtn.classList.contains('is-locked') && !mgBtn.classList.contains('is-unaffordable'));
  st.scrap = 140; render();
  ok('mg unlocks at armory Lv1 (not locked, no lock text)', (() => { st.base.levels.armory = 1; hud.update(st, ui); const m = host.querySelector('.tool-card[data-tool="mg"]'); return !m.classList.contains('is-locked') && !m.classList.contains('is-unaffordable') && m.getAttribute('aria-disabled') === null && m.querySelector('.tool-card__lock').hidden; })());
  st.base.levels.armory = 2; st.scrap = 260; hud.update(st, ui);
  ok('armory Lv2: mg affordable at 140 & grenade affordable at 260', !q('.tool-card[data-tool="mg"]').classList.contains('is-unaffordable') && !q('.tool-card[data-tool="grenade"]').classList.contains('is-unaffordable') && !q('.tool-card[data-tool="grenade"]').classList.contains('is-locked'));

  /* 2c. barricade selection card */
  game = freshGame();
  const cell = game.getValidCells('barricade')[0];
  const placed = game.placeBarricade(cell);
  ok('setup barricade placed', placed.ok);
  const bid = st.barricades[0].id;
  const checkSelectionHidden = () => q('#selection-card').hidden;
  render({ selected: { kind: 'barricade', id: bid } });
  ok('barricade selection card shown, hint hidden', !q('#selection-card').hidden && q('#hint-strip').hidden && q('#base-panel').hidden);
  eq('sel kind barricade', txt(q('#sel-kind')), 'SELECTED // BARRICADE');
  eq('sel name tier1', txt(q('#sel-name')), '허름한 바리게이트');
  eq('sel tier text', txt(q('#sel-tier-text')), 'TIER 1 / 4');
  eq('sel pips tier1', Array.from(q('#sel-pips').children).map((i) => i.classList.contains('is-on')), [true, false, false, false]);
  eq('sel hp text', txt(q('#sel-hp-text')), '110 / 110');
  eq('sel hp bar aria', q('#sel-hp-bar').getAttribute('aria-valuenow'), '100');
  eq('sel next label', txt(q('#sel-next-label')), '다음 강화');
  eq('sel next name', txt(q('#sel-next-name')), '보수된 바리게이트');
  eq('sel next cost', txt(q('#sel-next-cost')), '35 잔해');
  ok('sel next desc exact (tier2,240,full heal)', txt(q('#sel-next-desc')) === `${config.BARRICADE_TIERS[2].description} 최대 내구도 240 (강화 시 전량 회복).`, txt(q('#sel-next-desc')));
  eq('sel upgrade label/cost enabled', [txt(q('#sel-upgrade-label')), txt(q('#sel-upgrade-cost')), upState(q('#btn-sel-upgrade'))], ['강화', '35', 'native-enabled/aria-enabled/tab0']);
  eq('sel upgrade aria', q('#btn-sel-upgrade').getAttribute('aria-label'), '강화, 35 잔해');
  eq('sel refund button', [txt(q('#sel-refund')), q('#btn-sel-sell').getAttribute('aria-label')], ['+10', '철거, 10 잔해 환급']);

  // damage HP -> bar aria and warning at <=30%
  st.barricades[0].hp = 33; render();
  eq('sel hp text damaged', txt(q('#sel-hp-text')), '33 / 110');
  eq('sel hp aria damaged', q('#sel-hp-bar').getAttribute('aria-valuenow'), '30');
  ok('sel hp warning at 30%', q('#sel-hp-bar').classList.contains('is-warning'));
  st.barricades[0].hp = 40; render();
  ok('sel hp no warning at 36%', !q('#sel-hp-bar').classList.contains('is-warning'));
  st.barricades[0].hp = 110; render();

  // upgrade through real game -> tier2, scrap 165
  const up1 = game.upgradeBarricade(bid); hud.update(st, ui);
  ok('game upgrade tier2 ok; hud tier2', up1.ok && txt(q('#sel-name')) === '보수된 바리게이트' && txt(q('#sel-tier-text')) === 'TIER 2 / 4' && txt(q('#sel-hp-text')) === '240 / 240' && txt(q('#sel-next-cost')) === '70 잔해' && txt(q('#sel-refund')) === '+27' && txt(q('#sel-next-desc')).includes('최대 내구도 480'), txt(q('#sel-next-desc')));
  // insufficient scrap for next upgrade (FB-26: aria-disabled + focusable + click still emits upgradeSelected)
  st.scrap = 20; render();
  const insUpBtn = q('#btn-sel-upgrade');
  const insUpClick = clickEmits(insUpBtn, { type: 'upgradeSelected' });
  ok('insufficient scrap: aria-disabled (natively enabled/focusable) + label/aria/cost tag unaffordable + click emits upgradeSelected', upState(insUpBtn) === 'native-enabled/aria-disabled/tab0' && txt(q('#sel-upgrade-label')) === '강화' && txt(q('#sel-upgrade-cost')) === '· 잔해 부족' && insUpBtn.getAttribute('aria-label') === '강화 불가, 잔해 부족' && q('#sel-next-cost').classList.contains('is-unaffordable') && txt(q('#sel-next-cost')) === '70 잔해' && insUpClick.ok, { state: upState(insUpBtn), label: txt(q('#sel-upgrade-label')), aria: insUpBtn.getAttribute('aria-label'), click: insUpClick });
  // max tier
  st.scrap = 500; render();
  game.upgradeBarricade(bid); game.upgradeBarricade(bid); hud.update(st, ui);
  eq('tier4 barricade via real game', [st.barricades[0].tier, st.barricades[0].hp, st.barricades[0].totalInvested], [4, 900, 255]);
  eq('sel max: name/tier/pips', [txt(q('#sel-name')), txt(q('#sel-tier-text')), Array.from(q('#sel-pips').children).map((i) => i.classList.contains('is-on'))], ['완성된 바리게이트', 'TIER 4 / 4', [true, true, true, true]]);
  const maxBarBtn = q('#btn-sel-upgrade');
  const maxBarClick = clickEmits(maxBarBtn, { type: 'upgradeSelected' });
  ok('sel max: label 최대 단계/name 강화 완료/cost empty/desc tier4/upgrade aria-disabled+focusable/costs unchanged/click emits upgradeSelected', txt(q('#sel-next-label')) === '최대 단계' && txt(q('#sel-next-name')) === '강화 완료' && txt(q('#sel-next-cost')) === '' && txt(q('#sel-next-desc')) === config.BARRICADE_TIERS[4].description && upState(maxBarBtn) === 'native-enabled/aria-disabled/tab0' && txt(q('#sel-upgrade-label')) === '최대' && txt(q('#sel-upgrade-cost')) === '' && maxBarBtn.getAttribute('aria-label') === '강화 불가, 최대 단계' && maxBarClick.ok && st.scrap === 300 && st.barricades[0].tier === 4, { l: txt(q('#sel-next-label')), n: txt(q('#sel-next-name')), c: txt(q('#sel-next-cost')), d: txt(q('#sel-next-desc')), state: upState(maxBarBtn), click: maxBarClick, scrap: st.scrap });
  eq('sel max: refund 127', [txt(q('#sel-refund')), q('#btn-sel-sell').getAttribute('aria-label')], ['+127', '철거, 127 잔해 환급']);
  // max level even with plenty of scrap stays aria-disabled (not native) and clickable
  st.scrap = 9999; render();
  const maxBarClick2 = clickEmits(q('#btn-sel-upgrade'), { type: 'upgradeSelected' });
  ok('sel max stays aria-disabled/focusable with 9999 scrap + aria + click emits upgradeSelected', upState(q('#btn-sel-upgrade')) === 'native-enabled/aria-disabled/tab0' && q('#btn-sel-upgrade').getAttribute('aria-label') === '강화 불가, 최대 단계' && maxBarClick2.ok, { state: upState(q('#btn-sel-upgrade')), click: maxBarClick2 });

  // sell -> stale selection hidden
  game.sellBarricade(bid); hud.update(st, ui);
  ok('sold barricade (stale selected id) hides selection card', checkSelectionHidden());

  // fortify affects next maxHp
  game = freshGame();
  st.scrap = 500; game.upgradeBase('fortify'); // lv1, multiplier 1.15
  const cell2 = game.getValidCells('barricade')[0];
  game.placeBarricade(cell2);
  render({ selected: { kind: 'barricade', id: st.barricades[0].id } });
  ok('fortify Lv1 reflected in next barricade maxHp (240*1.15=276)', txt(q('#sel-next-desc')).includes('최대 내구도 276'), txt(q('#sel-next-desc')));
  st.base.levels.fortify = 3; hud.update(st, ui);
  ok('fortify Lv3 reflected in next barricade maxHp (240*1.5=360)', txt(q('#sel-next-desc')).includes('최대 내구도 360'), txt(q('#sel-next-desc')));

  /* 2d. Tower selection all types/levels */
  game = freshGame();
  st.scrap = 5000; st.base.levels.armory = 2; st.base.maxHp = 100; st.base.hp = 100;
  const pads = game.getValidCells('pistol').slice(0, 3);
  for (const type of ['pistol', 'mg', 'grenade']) {
    const pad = pads.shift();
    const bres = game.buildTower(pad, type);
    ok(`setup build ${type}`, bres.ok, bres);
    const tid = st.towers.find((t) => t.type === type).id;
    for (let lvl = 1; lvl <= 4; lvl++) {
      if (lvl > 1) {
        const ures = game.upgradeTower(tid);
        ok(`setup upgrade ${type}->${lvl}`, ures.ok, ures);
      }
      render({ selected: { kind: 'tower', id: tid } });
      const def = config.TOWERS[type].levels[lvl - 1];
      const nextDef = lvl < 4 ? config.TOWERS[type].levels[lvl] : null;
      const inv = st.towers.find((t) => t.id === tid).totalInvested;
      eq(`${type} L${lvl}: kind/name/tier/pips/hpStat`, [txt(q('#sel-kind')), txt(q('#sel-name')), txt(q('#sel-tier-text')), Array.from(q('#sel-pips').children).filter((i) => i.classList.contains('is-on')).length, txt(q('#sel-hp-text')), q('#sel-hp-bar').hidden, q('#selection-card .hp-row').classList.contains('hp-row--stat')], ['SELECTED // TOWER', def.name, `LV ${lvl} / 4`, lvl, `피해 ${format.formatStat(def.damage)} · 사거리 ${format.formatStat(def.range)}`, true, true]);
      eq(`${type} L${lvl}: refund`, [txt(q('#sel-refund')), q('#btn-sel-sell').getAttribute('aria-label')], [`+${Math.floor(inv * 0.5)}`, `철거, ${Math.floor(inv * 0.5)} 잔해 환급`]);
      if (nextDef) {
        const expDesc = `${format.towerStatLine(def, nextDef)} — ${nextDef.special}`;
        eq(`${type} L${lvl}: next`, [txt(q('#sel-next-label')), txt(q('#sel-next-name')), txt(q('#sel-next-cost')), txt(q('#sel-next-desc')), upState(q('#btn-sel-upgrade')), txt(q('#sel-upgrade-label')), txt(q('#sel-upgrade-cost'))], ['다음 강화', nextDef.name, `${nextDef.cost} 잔해`, expDesc, 'native-enabled/aria-enabled/tab0', '강화', String(nextDef.cost)]);
      } else {
        const maxClick = clickEmits(q('#btn-sel-upgrade'), { type: 'upgradeSelected' });
        eq(`${type} L${lvl}: max (aria-disabled/focusable, click emits upgradeSelected)`, [txt(q('#sel-next-label')), txt(q('#sel-next-name')), txt(q('#sel-next-cost')), txt(q('#sel-next-desc')), upState(q('#btn-sel-upgrade')), txt(q('#sel-upgrade-label')), q('#btn-sel-upgrade').getAttribute('aria-label'), maxClick.ok], ['최대 단계', '강화 완료', '', def.special, 'native-enabled/aria-disabled/tab0', '최대', '강화 불가, 최대 단계', true]);
      }
    }
  }

  /* 2e. Base panel: tracks at levels 0..3, repair states */
  game = freshGame();
  const inspectTracks = (label) => {
    for (const track of config.BASE_TRACKS) {
      const def = config.BASE_UPGRADES[track];
      const lvl = st.base.levels[track];
      const card = host.querySelector(`.track-card[data-track="${track}"]`);
      const view = format.getBaseTrackView(track, st);
      const expCurrent = lvl > 0 ? def.effects[lvl - 1] : '미적용';
      const expNext = view.maxed ? '최대 레벨 달성' : `${def.effects[lvl]} · ${def.costs[lvl]} 잔해`;
      const btn = card.querySelector('[data-role="buy"]');
      ok(`${label}/${track} L${lvl}: pips/level/current/next`, Array.from(card.querySelectorAll('.pips i')).filter((i) => i.classList.contains('is-on')).length === lvl && txt(card.querySelector('[data-role="level"]')) === `LV ${lvl} / 3` && txt(card.querySelector('[data-role="current"]')) === expCurrent && txt(card.querySelector('[data-role="next"]')) === expNext, { pips: card.querySelectorAll('.pips i.is-on').length, level: txt(card.querySelector('[data-role="level"]')), cur: txt(card.querySelector('[data-role="current"]')), next: txt(card.querySelector('[data-role="next"]')), expCurrent, expNext });
      const expLabel = view.maxed ? '최대' : view.affordable ? `강화 · ${def.costs[lvl]}` : '강화 · 잔해 부족';
      const expState = view.canUpgrade ? 'native-enabled/aria-enabled/tab0' : 'native-enabled/aria-disabled/tab0';
      const btnClick = view.canUpgrade ? { ok: true, got: [] } : clickEmits(btn, { type: 'upgradeBase', track });
      ok(`${label}/${track} L${lvl}: btn aria state/label/classes/click-emits`, upState(btn) === expState && txt(btn) === expLabel && card.classList.contains('is-maxed') === view.maxed && card.classList.contains('is-unaffordable') === (!view.maxed && !view.affordable) && btnClick.ok, { state: upState(btn), text: txt(btn), expLabel, cls: card.className, canUpgrade: view.canUpgrade, click: btnClick });
    }
  };
  render({ basePanelOpen: true });
  ok('base panel visible; hint hidden; title/core/defenders', !q('#base-panel').hidden && q('#hint-strip').hidden && txt(q('#base-core-text')) === '100 / 100' && txt(q('#base-defenders')) === '방어 인원 2명', { core: txt(q('#base-core-text')), def: txt(q('#base-defenders')) });
  inspectTracks('scrap220');
  // repair none (FB-26: aria-disabled + focusable + click still emits repairAll)
  const noneRepairClick = clickEmits(q('#btn-repair-all'), { type: 'repairAll' });
  ok('repair none: cost 0, aria-disabled/focusable, 보수 불필요, click emits repairAll', txt(q('#repair-cost')) === '0' && upState(q('#btn-repair-all')) === 'native-enabled/aria-disabled/tab0' && txt(q('#repair-btn-cost')) === '보수 불필요' && q('#btn-repair-all').getAttribute('aria-label') === '전체 보수, 0 잔해' && noneRepairClick.ok, { cost: txt(q('#repair-cost')), state: upState(q('#btn-repair-all')), btn: txt(q('#btn-repair-all')), aria: q('#btn-repair-all').getAttribute('aria-label'), click: noneRepairClick });
  // buy all tracks to level 3 with plenty scrap (also verify costs charged)
  st.scrap = 5000; hud.update(st, ui);
  // fortify costs 80/160/260; armory 90/180/300; survivors 70/140/240 = total 1520
  for (const track of ['fortify', 'armory', 'survivors']) for (let i = 0; i < 3; i++) { const r = game.upgradeBase(track); ok(`setup upgradeBase ${track} #${i + 1}`, r.ok, r); }
  hud.update(st, ui);
  eq('base upgrades total cost deducted 5000->3480', st.scrap, 3480);
  eq('base core max/current +60 & defenders 5', [st.base.maxHp, st.base.hp, txt(q('#base-core-text')), txt(q('#base-defenders'))], [160, 160, '160 / 160', '방어 인원 5명']);
  inspectTracks('allMax');
  st.base.levels.armory = 0; st.base.levels.fortify = 0; st.base.levels.survivors = 0; st.base.maxHp = 100; st.base.hp = 100; st.scrap = 50; hud.update(st, ui);
  inspectTracks('scrap50');
  // repair states: damaged barricades
  game = freshGame();
  const c1 = game.getValidCells('barricade')[0];
  game.placeBarricade(c1);
  const c2 = game.getValidCells('barricade')[1];
  game.placeBarricade(c2);
  st.barricades[0].hp = 98; // deficit 12
  st.barricades[1].hp = 98; // deficit 12 => total 24 * .05 = 1.2 => ceil 2
  render({ basePanelOpen: true });
  eq('repair cost fractional sum ceil(24*0.05)=2 equals game.getRepairCost', [txt(q('#repair-cost')), game.getRepairCost()], ['2', 2]);
  ok('repair affordable label -2 잔해 enabled (aria-disabled absent)', upState(q('#btn-repair-all')) === 'native-enabled/aria-enabled/tab0' && txt(q('#repair-btn-cost')) === '-2 잔해' && q('#btn-repair-all').getAttribute('aria-label') === '전체 보수, 2 잔해', { state: upState(q('#btn-repair-all')), text: txt(q('#repair-btn-cost')) });
  st.scrap = 1; hud.update(st, ui);
  const unaffRepairClick = clickEmits(q('#btn-repair-all'), { type: 'repairAll' });
  ok('repair unaffordable: aria-disabled/focusable + 잔해 부족 · 2 + scrap still shown cost 2 + click emits repairAll', upState(q('#btn-repair-all')) === 'native-enabled/aria-disabled/tab0' && txt(q('#repair-btn-cost')) === '잔해 부족 · 2' && txt(q('#repair-cost')) === '2' && unaffRepairClick.ok, { state: upState(q('#btn-repair-all')), label: txt(q('#repair-btn-cost')), click: unaffRepairClick });
  st.scrap = 200; hud.update(st, ui);
  // selection + basePanelOpen both set -> selection wins, base hidden
  render({ basePanelOpen: true, selected: { kind: 'barricade', id: st.barricades[0].id } });
  ok('selection takes precedence over basePanelOpen', !q('#selection-card').hidden && q('#base-panel').hidden);
  render({ basePanelOpen: false, selected: null });
  // hints per tool
  render({ activeTool: 'barricade' }); ok('hint barricade', !q('#hint-strip').hidden && txt(q('#hint-text')) === '설치할 도로 칸을 클릭하세요 · 우클릭/Esc 취소', txt(q('#hint-text')));
  render({ activeTool: 'mg' }); ok('hint tower', txt(q('#hint-text')) === '빈 포탑 패드를 클릭하세요 · 우클릭/Esc 취소', txt(q('#hint-text')));
  render({ activeTool: null, basePanelOpen: true }); ok('hint hidden while base open', q('#hint-strip').hidden && !q('#base-panel').hidden);
  render({ basePanelOpen: false });

  /* 2f. Core warning threshold + best record */
  game = freshGame();
  st.base.hp = 30; ui.meta = { ...ui.meta, bestWave: 12 }; render();
  ok('core 30% warning: class, label 위기 visible, width 30, aria 30, text', q('#core-stat').classList.contains('is-warning') && !q('#core-warning').hidden && txt(q('#core-warning')) === '위기' && Number.parseFloat(q('#core-bar-fill').style.width) === 30 && q('#core-bar').getAttribute('aria-valuenow') === '30' && txt(q('#core-text')) === '30 / 100', { cls: q('#core-stat').className, w: q('#core-bar-fill').style.width, aria: q('#core-bar').getAttribute('aria-valuenow') });
  eq('best record W12', txt(q('#hud-best')), 'W12');
  st.base.hp = 31; render();
  ok('core 31% no warning', !q('#core-stat').classList.contains('is-warning') && q('#core-warning').hidden);

  /* 2g. Combat HUD + abilities */
  game = freshGame();
  st.scrap = 100; game.startWave(); hud.update(st, ui);
  eq('combat phase/topbar', [txt(q('#hud-phase')), q('#wave-info-prep').hidden, q('#wave-info-combat').hidden, q('#prep-dock').hidden, q('#combat-dock').hidden, txt(q('#speed-label'))], ['전투', true, false, true, false, '1x']);
  eq('combat initial progress', [txt(q('#combat-progress-text')), q('#combat-progress-bar').getAttribute('aria-valuenow'), Number.parseFloat(q('#combat-progress-fill').style.width), txt(q('#combat-dock-progress')), txt(q('#combat-dock-wave')), txt(q('#combat-breached')), q('#combat-breached').classList.contains('is-alert')], ['처치 0 / 13', '0', 0, '처치 0 / 13', '01', '침입 0', false]);
  st.waveRuntime.killed = 3; st.waveRuntime.breached = 1; render();
  eq('combat progress 3/13 + breached', [txt(q('#combat-progress-text')), q('#combat-progress-bar').getAttribute('aria-valuenow'), Number.parseFloat(q('#combat-progress-fill').style.width), txt(q('#combat-dock-progress')), txt(q('#combat-breached')), q('#combat-breached').classList.contains('is-alert')], ['처치 3 / 13', '23', 23.1, '처치 3 / 13', '침입 1', true]);
  const ability = (id) => host.querySelector(`.ability-card[data-ability="${id}"]`);
  const abilityView = (id) => {
    const b = ability(id); const stEl = b.querySelector('[data-role="status"]'); const tm = b.querySelector('[data-role="timer"]');
    return { cls: b.className, state: upState(b), nativeDisabled: b.disabled, ariaDisabled: b.getAttribute('aria-disabled'), pressed: b.getAttribute('aria-pressed'), aria: b.getAttribute('aria-label'), status: txt(stEl), timer: txt(tm), timerHidden: tm.hidden };
  };
  const readyFlare = abilityView('flare'), readyOd = abilityView('overdrive');
  eq('abilities ready in combat: native-enabled, no aria-disabled, focusable', [readyFlare.status, readyFlare.state, readyFlare.pressed, readyOd.status, readyOd.state, readyOd.ariaDisabled], ['준비됨', 'native-enabled/aria-enabled/tab0', 'false', '준비됨', 'native-enabled/aria-enabled/tab0', null]);
  st.abilities.cooldown.flare = 34.24; render();
  const fcd = abilityView('flare');
  const fcdClick = clickEmits(ability('flare'), { type: 'selectAbility', ability: 'flare' });
  eq('flare cooldown 34.24: 34.2 text/timer, aria-disabled+focusable, is-cooldown, aria, click emits selectAbility(flare)', [fcd.status, fcd.timer, fcd.timerHidden, fcd.state, fcd.cls.includes('is-cooldown'), fcd.aria, fcdClick.ok], ['쿨다운 34.2초', '34.2s', false, 'native-enabled/aria-disabled/tab0', true, '섬광탄 (Q), 쿨다운 34.2초', true]);
  st.abilities.cooldown.flare = 0; render({ activeAbility: 'flare' });
  const ftg = abilityView('flare');
  const ftgClick = clickEmits(ability('flare'), { type: 'selectAbility', ability: null });
  eq('flare targeting: aria-pressed true, enabled/focusable no aria-disabled, status, no timer, click emits cancel(null)', [ftg.pressed, ftg.state, ftg.ariaDisabled, ftg.status, ftg.timerHidden, ftg.cls.includes('is-selected'), ftgClick.ok], ['true', 'native-enabled/aria-enabled/tab0', null, '대상 지정 중 · 클릭', true, true, true]);
  st.abilities.cooldown.flare = 5; hud.update(st, ui); // targeting while cooldown (getAbilityViews prioritizes cooldown)
  const ftgcd = abilityView('flare');
  const ftgcdClick = clickEmits(ability('flare'), { type: 'selectAbility', ability: 'flare' });
  eq('flare targeting+cooldown -> cooldown state wins, aria-disabled/focusable, click emits selectAbility(flare)', [ftgcd.status, ftgcd.state, ftgcd.pressed, ftgcd.cls.includes('is-cooldown'), ftgcdClick.ok], ['쿨다운 5.0초', 'native-enabled/aria-disabled/tab0', 'false', true, true]);
  render({ activeAbility: null });
  // overdrive active + cooldown
  const odRes = game.useAbility('overdrive');
  ok('game overdrive use ok', odRes.ok);
  st.abilities.overdriveTimer = 5.45; st.abilities.cooldown.overdrive = 44.9; hud.update(st, ui);
  const oda = abilityView('overdrive');
  const odaClick = clickEmits(ability('overdrive'), { type: 'selectAbility', ability: 'overdrive' });
  eq('overdrive active: 지속 중 5.5초/timer 5.5s, aria-disabled+focusable, is-active, click emits selectAbility(overdrive)', [oda.status, oda.timer, oda.timerHidden, oda.state, oda.cls.includes('is-active'), oda.pressed, oda.aria, odaClick.ok], ['지속 중 5.5초', '5.5s', false, 'native-enabled/aria-disabled/tab0', true, 'false', '집중 포화 (E), 지속 중 5.5초', true]);
  st.abilities.overdriveTimer = 0; render();
  const odc = abilityView('overdrive');
  const odcClick = clickEmits(ability('overdrive'), { type: 'selectAbility', ability: 'overdrive' });
  eq('overdrive cooldown: 쿨다운 44.9초/timer 44.9s, aria-disabled+focusable, is-cooldown, click emits selectAbility(overdrive)', [odc.status, odc.timer, odc.state, odc.cls.includes('is-cooldown'), odcClick.ok], ['쿨다운 44.9초', '44.9s', 'native-enabled/aria-disabled/tab0', true, true]);
  ok('FB-26 sweep: no native-disabled attribute on abilities/selection/base/repair buttons after updates', Array.from(host.querySelectorAll('.ability-card, #selection-card button, #base-panel button')).every((b) => b.disabled === false && (b.getAttribute('aria-disabled') === null || b.getAttribute('aria-disabled') === 'true')), { nativeDisabled: Array.from(host.querySelectorAll('.ability-card, #selection-card button, #base-panel button')).filter((b) => b.disabled).length });
  // speed toggle HUD
  render({ speed: 2 });
  ok('speed 2x: label 2x, aria pressed true, label text', txt(q('#speed-label')) === '2x' && q('#btn-speed').getAttribute('aria-pressed') === 'true' && q('#btn-speed').getAttribute('aria-label') === '배속 전환, 현재 2배속');
  render({ speed: 1, paused: true });
  ok('paused: chip visible, topbar/dock aria-pressed true', !q('#hud-paused').hidden && q('#topbar').classList.contains('is-paused') && q('#btn-pause').getAttribute('aria-pressed') === 'true' && q('#btn-pause-dock').getAttribute('aria-pressed') === 'true');
  render({ paused: false });
  ok('unpaused hides chip', q('#hud-paused').hidden && q('#btn-pause').getAttribute('aria-pressed') === 'false');

  /* 2h. Victory/defeat dock hidden, end overlay content + buttons (focus separately tested) */
  st.phase = 'defeat'; st.base.hp = 0; st.stats = { kills: 7, scrapEarned: 245, barricadesLost: 1, enemiesBreached: 3, timePlayed: 65 }; st.wave = 4; st.totalTime = 0; hud.update(st, ui);
  ok('defeat: both docks hidden, end overlay visible/result, title/eyebrow/stats', q('#prep-dock').hidden && q('#combat-dock').hidden && !q('#end-overlay').hidden && q('#end-overlay').dataset.result === 'defeat' && txt(q('#end-title')) === '방호선 붕괴' && txt(q('#end-eyebrow')) === 'SHELTER LOST // WAVE 4' && txt(q('#end-kills')) === '7' && txt(q('#end-scrap')) === '245' && txt(q('#end-time')) === '01:05' && txt(q('#end-wave')) === '4' && txt(q('#end-barricades')) === '1' && txt(q('#end-breaches')) === '3' && q('#btn-end-continue').hidden && !q('#btn-end-restart').hidden, { eye: txt(q('#end-eyebrow')), kills: txt(q('#end-kills')), scrap: txt(q('#end-scrap')), time: txt(q('#end-time')) });
  st.phase = 'victory'; st.wave = 12; st.endless = false; ui.meta = { ...ui.meta, bestWave: 12 };
  st.stats = { kills: 400, scrapEarned: 5000, barricadesLost: 2, enemiesBreached: 0, timePlayed: 3725 }; st.totalTime = 3725; hud.update(st, ui);
  ok('victory: title/eyebrow/note/buttons/continue hidden/restart visible', txt(q('#end-title')) === '방호선 사수' && txt(q('#end-eyebrow')) === 'CAMPAIGN COMPLETE // WAVE 12' && txt(q('#end-time')) === '1:02:05' && txt(q('#end-note')).includes('최고 기록 W12') && q('#btn-end-continue').hidden === false && q('#btn-end-restart').hidden === true, { eye: txt(q('#end-eyebrow')), time: txt(q('#end-time')), note: txt(q('#end-note')) });

  /* 2i. Title screen + hasSave */
  ui = baseUi(); ui.screen = 'title'; ui.hasSave = false; ui.meta = { bestWave: 8, clears: 2, totalKills: 1234, tutorialSeen: true }; ui.tutorialVisible = false; hud.update(st, ui);
  ok('title: title visible, hud hidden, continue hidden, meta best/clears/kills', !q('#title-screen').hidden && q('#hud-layer').hidden && q('#btn-title-continue').hidden && txt(q('#meta-best')) === 'W8' && txt(q('#meta-clears')) === '2' && txt(q('#meta-kills')) === '1,234');
  ui.hasSave = true; hud.update(st, ui);
  ok('title hasSave true shows continue', !q('#btn-title-continue').hidden);

  /* 2j. Feedback events (separate instance, detached) */
  const fbHost = document.createElement('div');
  fbHost.style.cssText = 'position:fixed;left:-9999px;top:0;width:800px;';
  document.body.append(fbHost);
  const fb = new Feedback();
  fbHost.append(fb.waveBanner, fb.alertBanner, fb.toastStack);
  fb.handleEvents([
    { type: 'waveStart', wave: 3, total: 21, isBoss: false, name: '부서지는 방벽' },
    { type: 'enemyBreached', enemyId: 1, enemyType: 'walker', x: 0, y: 0, damage: 4, coreHp: 90 },
    { type: 'enemyBreached', enemyId: 2, enemyType: 'brute', x: 0, y: 0, damage: 12, coreHp: 78 },
    { type: 'bossPhase', enemyId: 9, phase: 2, x: 0, y: 0 },
    { type: 'barricadeBroken', id: 1, tier: 2, x: 0, y: 0 },
    { type: 'barricadeBroken', id: 2, tier: 3, x: 0, y: 0 },
    { type: 'abilityFlare', x: 1, y: 1, radius: 2.3, stunDuration: 2.5 },
    { type: 'abilityOverdrive', duration: 6 },
    { type: 'baseUpgraded', track: 'fortify', level: 2, cost: 160 },
    { type: 'repairAll', cost: 5, repaired: 2 },
    { type: 'unknownEvent', foo: 1 },
  ]);
  eq('feedback waveStart banner', [fb.waveBanner.classList.contains('is-visible'), txt(fb.waveBanner.querySelector('#wave-banner-kicker')), txt(fb.waveBanner.querySelector('#wave-banner-title')), txt(fb.waveBanner.querySelector('#wave-banner-sub')), fb.waveBanner.dataset.tone], [true, 'WAVE 03', '부서지는 방벽', '21개체 출현', 'info']);
  eq('feedback combined breach+bossPhase alert', [fb.alertBanner.classList.contains('is-visible'), txt(fb.alertBanner.querySelector('.alert-banner__text'))], [true, '거대체 2단계 — 광기 돌입 · 기지 침입! 방호선 -16']);
  eq('feedback toasts batch content (max 4 evicts oldest barricadeBroken)', Array.from(fb.toastStack.children).map((el) => [txt(el.querySelector('.toast__text')), el.dataset.tone]), [
    ['섬광탄 발동 — 범위 내 감염자 기절', 'info'],
    ['집중 포화 발동 — 6초간 연사 +40%', 'success'],
    ['방호 공사 Lv2 강화 완료', 'success'],
    ['전체 보수 완료 — 5 잔해', 'success'],
  ]);
  // max 4 toasts: adding repair 3 then 7 evicts oldest two; duplicate repair 3 and 7 suppressed while visible
  fb.handleEvents([{ type: 'repairAll', cost: 0, repaired: 0 }, { type: 'repairAll', cost: 3, repaired: 1 }, { type: 'repairAll', cost: 3, repaired: 1 }, { type: 'repairAll', cost: 7, repaired: 2 }, { type: 'repairAll', cost: 7, repaired: 2 }]);
  eq('feedback toast cap 4 + duplicate suppression', Array.from(fb.toastStack.children).map((el) => txt(el.querySelector('.toast__text'))), ['방호 공사 Lv2 강화 완료', '전체 보수 완료 — 5 잔해', '전체 보수 완료 — 3 잔해', '전체 보수 완료 — 7 잔해']);
  // separate batch: barricadeBroken toast works when not crowded out
  const fb2 = new Feedback();
  fb2.handleEvents([{ type: 'barricadeBroken', id: 1, tier: 2, x: 0, y: 0 }, { type: 'barricadeBroken', id: 2, tier: 3, x: 0, y: 0 }]);
  eq('feedback barricadeBroken once per batch with tier name', Array.from(fb2.toastStack.children).map((el) => [txt(el.querySelector('.toast__text')), el.dataset.tone]), [['바리게이트 파괴됨 (보수된 바리게이트)', 'error']]);
  fb2.destroy();
  // waveClear banner separate batch after clearing is-visible? showBanner replaces
  fb.handleEvents([{ type: 'waveClear', wave: 5, reward: 90, nextWave: 6 }]);
  eq('feedback waveClear banner', [txt(fb.waveBanner.querySelector('#wave-banner-kicker')), txt(fb.waveBanner.querySelector('#wave-banner-title')), txt(fb.waveBanner.querySelector('#wave-banner-sub')), fb.waveBanner.dataset.tone], ['WAVE 05 CLEAR', '웨이브 5 정리 완료', '보상 +90 잔해 · 다음 웨이브 6 · 바리게이트 20% 자동 회복', 'success']);
  // boss waveStart tone
  fb.handleEvents([{ type: 'waveStart', wave: 4, total: 26, isBoss: true, name: '첫 거대체' }]);
  eq('feedback boss waveStart tone/sub', [fb.waveBanner.dataset.tone, txt(fb.waveBanner.querySelector('#wave-banner-sub'))], ['danger', '26개체 출현 · 거대체 출현']);
  fb.destroy(); fbHost.remove();

  /* 3. Cleanup synthetic HUD */
  hud.destroy(); host.remove();
  return { total: results.length, passed: results.filter((r) => r.pass).length, failed: results.filter((r) => !r.pass).length, problems, waveRows };
}

let summary = null;
try {
  br = await launchR3({ width: 1280, height: 720, outDir });
  const { page } = br;
  await page.navigate(url);
  await page.waitForBoot();
  summary = await page.evaluate(`(${inPageTruth.toString()})()`);
  console.log('TRUTH', JSON.stringify({ total: summary.total, passed: summary.passed, failed: summary.failed, problems: summary.problems, waveRows: summary.waveRows }));
  if (summary.failed > 0) process.exitCode = 1;
} catch (err) {
  console.error('PROBE4 ERROR', err && err.stack || err);
  process.exitCode = 1;
} finally {
  await closeR3({ ...(br || {}), server, outDir });
}
