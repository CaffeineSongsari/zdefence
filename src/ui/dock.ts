import {
  BARRICADE_TIERS,
  getDefenderCount,
  getTowerLevelDef,
} from '../game/config';
import type {
  AbilityId,
  Barricade,
  BaseTrack,
  GameState,
  ToolId,
  Tower,
} from '../game/types';
import { must, setAriaNow, setAttr, setClass, setHidden, setPips, setText, setWidthPct } from './dom';
import type { ToastTone } from './feedback';
import {
  formatInt,
  formatStat,
  formatWaveNumber,
  getAbilityViews,
  getBarricadeUpgradeView,
  getBaseTrackViews,
  getToolInfos,
  getTowerUpgradeView,
  isCriticalHp,
  ratio,
  repairAllCost,
  TOOL_ORDER,
} from './format';
import { icon } from './icons';
import type { UIAction, UiState } from './types';
import { getWaveSummaryForState } from './waveInfo';

const ABILITY_IDS: readonly AbilityId[] = ['flare', 'overdrive'];

const HINT_DEFAULT =
  '바리게이트를 놓아 감염자의 동선을 늘리세요 · 숫자키 1~4 도구, 5 기지 강화';
const HINT_BARRICADE = '설치할 도로 칸을 클릭하세요 · 우클릭/Esc 취소';
const HINT_TOWER = '빈 포탑 패드를 클릭하세요 · 우클릭/Esc 취소';

interface ToolCardRefs {
  btn: HTMLButtonElement;
  name: HTMLElement;
  cost: HTMLElement;
  hotkey: HTMLElement;
  lock: HTMLElement;
}

interface AbilityCardRefs {
  btn: HTMLButtonElement;
  name: HTMLElement;
  status: HTMLElement;
  timer: HTMLElement;
  hotkey: HTMLElement;
}

interface TrackCardRefs {
  card: HTMLElement;
  name: HTMLElement;
  pips: Element[];
  level: HTMLElement;
  current: HTMLElement;
  next: HTMLElement;
  buy: HTMLButtonElement;
}

function safeLevels(state: Readonly<GameState>): Record<BaseTrack, number> {
  const raw = state.base?.levels;
  return {
    fortify: raw?.fortify ?? 0,
    armory: raw?.armory ?? 0,
    survivors: raw?.survivors ?? 0,
  };
}

function isToolId(value: string | undefined): value is ToolId {
  return value === 'barricade' || value === 'pistol' || value === 'mg' || value === 'grenade';
}

function isAbilityId(value: string | undefined): value is AbilityId {
  return value === 'flare' || value === 'overdrive';
}

function isBaseTrack(value: string | undefined): value is BaseTrack {
  return value === 'fortify' || value === 'armory' || value === 'survivors';
}

function toolButtonHtml(
  tool: ToolId,
  name: string,
  cost: number,
  hotkey: string,
): string {
  return `
      <button type="button" class="tool-card" data-action="tool" data-tool="${tool}" aria-pressed="false">
        <span class="tool-card__icon">${icon(tool)}</span>
        <span class="tool-card__text">
          <span class="tool-card__name">${name}</span>
          <span class="tool-card__meta"><span class="tool-card__cost tabular">${cost}</span><span class="tool-card__unit"> 잔해</span></span>
        </span>
        <span class="tool-card__lock" hidden></span>
        <kbd class="key-hint">${hotkey}</kbd>
      </button>`;
}

function abilityButtonHtml(
  id: AbilityId,
  name: string,
  hotkey: string,
): string {
  return `
      <button type="button" class="tool-card ability-card" data-action="ability" data-ability="${id}" aria-pressed="false">
        <span class="tool-card__icon">${icon(id)}</span>
        <span class="tool-card__text">
          <span class="tool-card__name">${name}</span>
          <span class="tool-card__meta"><span class="ability-card__status" data-role="status">준비됨</span></span>
        </span>
        <span class="ability-card__timer tabular" data-role="timer"></span>
        <kbd class="key-hint">${hotkey}</kbd>
      </button>`;
}

function trackCardHtml(track: BaseTrack, name: string): string {
  return `
      <article class="track-card" data-track="${track}">
        <header class="track-card__head">
          <h4 class="track-card__name">${name}</h4>
          <span class="pips" data-role="pips" aria-hidden="true"><i></i><i></i><i></i></span>
          <span class="micro-label tabular" data-role="level">LV 0 / 3</span>
        </header>
        <p class="track-card__line"><span class="micro-label">현재</span> <span data-role="current">미적용</span></p>
        <p class="track-card__line track-card__line--next"><span class="micro-label">다음</span> <span data-role="next"></span></p>
        <button type="button" class="btn btn--track" data-action="base-track" data-track="${track}" data-role="buy">강화</button>
      </article>`;
}

/**
 * Bottom dock (`#dock`) — prep tools (barricade / towers / base), combat
 * abilities, speed and pause controls, hint strip, selection card and the
 * base upgrade panel. Static skeleton built once; `update` is frame-safe.
 */
export class Dock {
  readonly el: HTMLElement;
  private readonly onAction: (action: UIAction) => void;
  private readonly showToast: (message: string, tone?: ToastTone) => void;

  private readonly prepDock: HTMLElement;
  private readonly combatDock: HTMLElement;
  private readonly hintStrip: HTMLElement;
  private readonly hintText: HTMLElement;
  private readonly selectionCard: HTMLElement;
  private readonly basePanel: HTMLElement;

  private readonly toolRefs: Map<ToolId, ToolCardRefs>;
  private readonly baseBtn: HTMLButtonElement;

  private readonly abilityRefs: Map<AbilityId, AbilityCardRefs>;
  private readonly speedBtn: HTMLButtonElement;
  private readonly speedLabel: HTMLElement;
  private readonly pauseDockBtn: HTMLButtonElement;
  private readonly combatDockWave: HTMLElement;
  private readonly combatDockProgress: HTMLElement;

  private readonly selKind: HTMLElement;
  private readonly selName: HTMLElement;
  private readonly selTierText: HTMLElement;
  private readonly selPips: Element[];
  private readonly hpRow: HTMLElement;
  private readonly selHpBar: HTMLElement;
  private readonly selHpFill: HTMLElement;
  private readonly selHpText: HTMLElement;
  private readonly selNextLabel: HTMLElement;
  private readonly selNextName: HTMLElement;
  private readonly selNextCost: HTMLElement;
  private readonly selNextDesc: HTMLElement;
  private readonly selUpgradeBtn: HTMLButtonElement;
  private readonly selUpgradeLabel: HTMLElement;
  private readonly selUpgradeCost: HTMLElement;
  private readonly selSellBtn: HTMLButtonElement;
  private readonly selRefund: HTMLElement;

  private readonly baseCoreText: HTMLElement;
  private readonly baseDefenders: HTMLElement;
  private readonly trackRefs: Map<BaseTrack, TrackCardRefs>;
  private readonly repairCost: HTMLElement;
  private readonly repairBtn: HTMLButtonElement;
  private readonly repairBtnCost: HTMLElement;

  private lastState: Readonly<GameState> | null = null;
  private lastUi: Readonly<UiState> | null = null;
  private shell: HTMLElement | null = null;

  constructor(
    onAction: (action: UIAction) => void,
    showToast: (message: string, tone?: ToastTone) => void,
  ) {
    this.onAction = onAction;
    this.showToast = showToast;

    const el = document.createElement('footer');
    el.id = 'dock';
    el.className = 'dock';
    el.innerHTML = `
  <div id="prep-dock" class="dock-panel prep-dock">
    <div class="dock-tools" role="toolbar" aria-label="건설 도구">${toolButtonHtml('barricade', '바리게이트', 20, '1')}${toolButtonHtml('pistol', '권총감시탑', 60, '2')}${toolButtonHtml('mg', '기관총포탑', 140, '3')}${toolButtonHtml('grenade', '유탄발사기', 260, '4')}
      <button type="button" class="tool-card tool-card--base" data-action="base" aria-pressed="false">
        <span class="tool-card__icon">${icon('base')}</span>
        <span class="tool-card__text">
          <span class="tool-card__name">기지 강화</span>
          <span class="tool-card__meta"><span class="tool-card__cost tool-card__cost--text">3개 트랙</span></span>
        </span>
        <kbd class="key-hint">5</kbd>
      </button>
    </div>
    <div class="dock-actions">
      <button id="btn-start-wave" type="button" class="btn btn--primary btn--start" data-action="start-wave" aria-label="웨이브 시작">
        <span class="btn__label">웨이브 시작</span>
        <kbd class="key-hint key-hint--inline">Enter</kbd>
      </button>
    </div>
  </div>

  <div id="combat-dock" class="dock-panel combat-dock" hidden>
    <div class="dock-tools" role="toolbar" aria-label="전투 능력">${abilityButtonHtml('flare', '섬광탄', 'Q')}${abilityButtonHtml('overdrive', '집중 포화', 'E')}
    </div>
    <div class="dock-actions">
      <button id="btn-speed" type="button" class="btn btn--toggle" data-action="speed" aria-label="배속 전환, 현재 1배속">
        <span class="btn__icon">${icon('speed')}</span><span id="speed-label" class="tabular">1x</span>
        <kbd class="key-hint key-hint--inline">F</kbd>
      </button>
      <button id="btn-pause-dock" type="button" class="btn btn--toggle" data-action="pause-menu" aria-label="일시정지 메뉴">
        <span class="btn__icon">${icon('pause')}</span><span class="btn__label">일시정지</span>
        <kbd class="key-hint key-hint--inline">Space</kbd>
      </button>
      <div class="combat-progress">
        <span class="micro-label">WAVE <span id="combat-dock-wave" class="tabular">01</span></span>
        <strong id="combat-dock-progress" class="tabular">처치 0 / 0</strong>
      </div>
    </div>
  </div>

  <section id="hint-strip" class="hint-strip" hidden>
    <span class="hint-strip__key">TIP</span><span id="hint-text"></span>
  </section>

  <section id="selection-card" class="panel selection-card" aria-label="선택한 방어물 관리" hidden>
    <header class="selection-card__head">
      <div>
        <span id="sel-kind" class="micro-label">SELECTED // BARRICADE</span>
        <h3 id="sel-name" class="selection-card__name"></h3>
      </div>
      <div class="selection-card__tier">
        <span id="sel-tier-text" class="micro-label tabular">TIER 1 / 4</span>
        <span id="sel-pips" class="pips" aria-hidden="true"><i></i><i></i><i></i><i></i></span>
      </div>
    </header>
    <div class="hp-row">
      <div id="sel-hp-bar" class="bar bar--hp" role="progressbar" aria-label="선택 대상 내구도" aria-valuemin="0" aria-valuemax="100" aria-valuenow="100"><div id="sel-hp-fill" class="bar__fill"></div></div>
      <strong id="sel-hp-text" class="tabular">0 / 0</strong>
    </div>
    <div class="selection-card__next">
      <div class="selection-card__next-head">
        <span id="sel-next-label" class="micro-label">다음 강화</span>
        <strong id="sel-next-name"></strong>
        <span id="sel-next-cost" class="cost-tag tabular"></span>
      </div>
      <p id="sel-next-desc" class="selection-card__desc"></p>
    </div>
    <div class="selection-card__actions">
      <button id="btn-sel-upgrade" type="button" class="btn btn--primary" data-action="upgrade-selected"><span id="sel-upgrade-label">강화</span> <span id="sel-upgrade-cost" class="tabular"></span></button>
      <button id="btn-sel-sell" type="button" class="btn btn--danger-ghost" data-action="sell-selected">철거 <span id="sel-refund" class="tabular"></span></button>
    </div>
  </section>

  <section id="base-panel" class="panel base-panel" aria-label="기지 강화" hidden>
    <header class="base-panel__head">
      <div>
        <span class="micro-label">SHELTER // BASE</span>
        <h3 class="base-panel__title">기지 강화</h3>
      </div>
      <div class="base-panel__core">
        <span class="micro-label">방호선</span>
        <strong id="base-core-text" class="tabular">0 / 0</strong>
        <span id="base-defenders" class="micro-label">방어 인원 0명</span>
      </div>
      <button id="btn-base-close" type="button" class="icon-btn icon-btn--sm" data-action="base-close" aria-label="기지 강화 패널 닫기">${icon('close')}</button>
    </header>
    <div class="base-tracks">${trackCardHtml('fortify', '방호 공사')}${trackCardHtml('armory', '무기고')}${trackCardHtml('survivors', '생존자 조직')}
    </div>
    <footer class="base-panel__foot">
      <div class="repair-info">
        <span class="micro-label">전체 보수</span>
        <strong id="repair-cost" class="tabular">0</strong>
        <span class="micro-label">잔해</span>
      </div>
      <button id="btn-repair-all" type="button" class="btn btn--primary" data-action="repair-all" aria-describedby="repair-btn-cost">전체 보수 <span id="repair-btn-cost" class="tabular"></span></button>
    </footer>
  </section>`;

    this.el = el;

    this.prepDock = must(el, '#prep-dock');
    this.combatDock = must(el, '#combat-dock');
    this.hintStrip = must(el, '#hint-strip');
    this.hintText = must(el, '#hint-text');
    this.selectionCard = must(el, '#selection-card');
    this.basePanel = must(el, '#base-panel');

    const toolRefs = new Map<ToolId, ToolCardRefs>();
    for (const tool of TOOL_ORDER) {
      const btn = must<HTMLButtonElement>(el, `.tool-card[data-tool="${tool}"]`);
      toolRefs.set(tool, {
        btn,
        name: must(btn, '.tool-card__name'),
        cost: must(btn, '.tool-card__cost'),
        hotkey: must(btn, '.key-hint'),
        lock: must(btn, '.tool-card__lock'),
      });
    }
    this.toolRefs = toolRefs;
    this.baseBtn = must<HTMLButtonElement>(el, '.tool-card--base');

    const abilityRefs = new Map<AbilityId, AbilityCardRefs>();
    for (const id of ABILITY_IDS) {
      const btn = must<HTMLButtonElement>(el, `.ability-card[data-ability="${id}"]`);
      abilityRefs.set(id, {
        btn,
        name: must(btn, '.tool-card__name'),
        status: must(btn, '[data-role="status"]'),
        timer: must(btn, '[data-role="timer"]'),
        hotkey: must(btn, '.key-hint'),
      });
    }
    this.abilityRefs = abilityRefs;
    this.speedBtn = must<HTMLButtonElement>(el, '#btn-speed');
    this.speedLabel = must(el, '#speed-label');
    this.pauseDockBtn = must<HTMLButtonElement>(el, '#btn-pause-dock');
    this.combatDockWave = must(el, '#combat-dock-wave');
    this.combatDockProgress = must(el, '#combat-dock-progress');

    this.selKind = must(el, '#sel-kind');
    this.selName = must(el, '#sel-name');
    this.selTierText = must(el, '#sel-tier-text');
    this.selPips = Array.from(must(el, '#sel-pips').children);
    this.hpRow = must(el, '#selection-card .hp-row');
    this.selHpBar = must(el, '#sel-hp-bar');
    this.selHpFill = must(el, '#sel-hp-fill');
    this.selHpText = must(el, '#sel-hp-text');
    this.selNextLabel = must(el, '#sel-next-label');
    this.selNextName = must(el, '#sel-next-name');
    this.selNextCost = must(el, '#sel-next-cost');
    this.selNextDesc = must(el, '#sel-next-desc');
    this.selUpgradeBtn = must<HTMLButtonElement>(el, '#btn-sel-upgrade');
    this.selUpgradeLabel = must(el, '#sel-upgrade-label');
    this.selUpgradeCost = must(el, '#sel-upgrade-cost');
    this.selSellBtn = must<HTMLButtonElement>(el, '#btn-sel-sell');
    this.selRefund = must(el, '#sel-refund');

    this.baseCoreText = must(el, '#base-core-text');
    this.baseDefenders = must(el, '#base-defenders');
    const trackRefs = new Map<BaseTrack, TrackCardRefs>();
    for (const card of Array.from(el.querySelectorAll<HTMLElement>('.track-card'))) {
      const track = card.dataset.track;
      if (!isBaseTrack(track) || trackRefs.has(track)) continue;
      const pipsEl = must(card, '[data-role="pips"]');
      trackRefs.set(track, {
        card,
        name: must(card, '.track-card__name'),
        pips: Array.from(pipsEl.children),
        level: must(card, '[data-role="level"]'),
        current: must(card, '[data-role="current"]'),
        next: must(card, '[data-role="next"]'),
        buy: must<HTMLButtonElement>(card, 'button[data-role="buy"]'),
      });
    }
    this.trackRefs = trackRefs;
    this.repairCost = must(el, '#repair-cost');
    this.repairBtn = must<HTMLButtonElement>(el, '#btn-repair-all');
    this.repairBtnCost = must(el, '#repair-btn-cost');

    el.addEventListener('click', this.onClick);
  }

  update(state: Readonly<GameState>, ui: Readonly<UiState>): void {
    this.lastState = state;
    this.lastUi = ui;

    const phase = state.phase;
    const playing = ui.screen === 'playing';
    const inPrep = playing && phase === 'prep';
    const inCombat = playing && phase === 'combat';
    const scrap = Number.isFinite(state.scrap) ? state.scrap : 0;
    const paused = Boolean(ui.paused) || ui.modal === 'pause';

    setHidden(this.prepDock, !inPrep);
    setHidden(this.combatDock, !inCombat);

    /* ------------------------------ tools ------------------------------ */
    const infos = getToolInfos(state);
    for (const info of infos) {
      const ref = this.toolRefs.get(info.tool);
      if (!ref) continue;
      const selected = ui.activeTool === info.tool;
      const locked = info.locked;
      const lockReason = info.lockReason ?? '';
      const costText = formatInt(info.cost);

      setText(ref.name, info.label);
      setText(ref.cost, costText);
      setText(ref.hotkey, info.hotkey);
      setClass(ref.btn, 'is-selected', selected);
      setAttr(ref.btn, 'aria-pressed', selected ? 'true' : 'false');
      setClass(ref.btn, 'is-locked', locked);
      setAttr(ref.btn, 'aria-disabled', locked ? 'true' : null);
      setHidden(ref.lock, !locked);
      if (locked) setText(ref.lock, lockReason);
      setClass(ref.btn, 'is-unaffordable', !locked && !info.affordable);
      setAttr(
        ref.btn,
        'aria-label',
        `${info.label}, ${costText} 잔해${locked ? `, ${lockReason}` : info.affordable ? '' : ', 잔해 부족'}`,
      );
    }

    setClass(this.baseBtn, 'is-selected', ui.basePanelOpen);
    setAttr(this.baseBtn, 'aria-pressed', ui.basePanelOpen ? 'true' : 'false');

    /* ---------------------------- abilities ---------------------------- */
    const abilityViews = getAbilityViews(state, ui);
    for (const view of abilityViews) {
      const ref = this.abilityRefs.get(view.id);
      if (!ref) continue;
      setText(ref.name, view.label);
      setText(ref.hotkey, view.hotkey);
      setClass(ref.btn, 'is-selected', view.kind === 'targeting');
      setClass(ref.btn, 'is-active', view.kind === 'active');
      setClass(ref.btn, 'is-cooldown', view.kind === 'cooldown');
      setClass(ref.btn, 'is-unavailable', view.kind === 'unavailable');
      // FB-26: keep unavailable abilities focusable/clickable; clicking reports the
      // same failure toast as the keyboard shortcut through the normal UIAction path.
      setAttr(ref.btn, 'aria-disabled', view.canUse ? null : 'true');
      setAttr(ref.btn, 'aria-pressed', view.pressed ? 'true' : 'false');
      setText(ref.status, view.statusText);
      setText(ref.timer, view.timerText);
      setHidden(ref.timer, view.timerText === '');
      setAttr(ref.btn, 'aria-label', `${view.label} (${view.hotkey}), ${view.statusText}`);
    }

    /* ------------------------- speed / pause dock ---------------------- */
    const speed = ui.speed === 2 ? 2 : 1;
    setClass(this.speedBtn, 'is-active', speed === 2);
    setText(this.speedLabel, speed === 2 ? '2x' : '1x');
    setAttr(this.speedBtn, 'aria-pressed', speed === 2 ? 'true' : 'false');
    setAttr(this.speedBtn, 'aria-label', `배속 전환, 현재 ${speed}배속`);
    setAttr(this.pauseDockBtn, 'aria-pressed', paused ? 'true' : 'false');

    /* -------------------------- combat progress ------------------------ */
    const rt = state.waveRuntime;
    let aliveTotal = 0;
    if (!rt) {
      const summary = getWaveSummaryForState(state);
      aliveTotal = summary?.total ?? 0;
    }
    const rawTotal = rt?.total ?? aliveTotal;
    const total = Number.isFinite(rawTotal) ? Math.max(0, Math.trunc(rawTotal)) : 0;
    const rawKilled = rt?.killed ?? 0;
    const killed = Number.isFinite(rawKilled)
      ? Math.min(total, Math.max(0, Math.trunc(rawKilled)))
      : 0;
    setText(this.combatDockWave, formatWaveNumber(state.wave));
    setText(this.combatDockProgress, `처치 ${killed} / ${total}`);

    /* --------------------- selection / hint / base --------------------- */
    let selectedBarricade: Barricade | null = null;
    let selectedTower: Tower | null = null;
    if (inPrep && ui.selected) {
      const sel = ui.selected;
      if (sel.kind === 'barricade') {
        selectedBarricade = (state.barricades ?? []).find((b) => b.id === sel.id) ?? null;
      } else if (sel.kind === 'tower') {
        selectedTower = (state.towers ?? []).find((t) => t.id === sel.id) ?? null;
      }
    }
    const hasSelection = inPrep && (selectedBarricade !== null || selectedTower !== null);
    const showBase = inPrep && Boolean(ui.basePanelOpen) && !hasSelection;
    // Lets CSS relocate transient toasts away from the tall base panel on narrow screens.
    if (!this.shell) this.shell = this.el.closest('.ui-shell');
    if (this.shell) setAttr(this.shell, 'data-panel', showBase ? 'base' : hasSelection ? 'selection' : 'none');

    setHidden(this.selectionCard, !hasSelection);
    if (selectedBarricade) {
      this.updateBarricadeSelection(selectedBarricade, state, scrap);
    } else if (selectedTower) {
      this.updateTowerSelection(selectedTower, scrap);
    }

    let hint: string | null = null;
    if (inPrep && !hasSelection && !ui.basePanelOpen) {
      const tool = ui.activeTool;
      if (tool == null) hint = HINT_DEFAULT;
      else if (tool === 'barricade') hint = HINT_BARRICADE;
      else if (tool === 'pistol' || tool === 'mg' || tool === 'grenade') hint = HINT_TOWER;
    }
    setHidden(this.hintStrip, hint === null);
    if (hint !== null) setText(this.hintText, hint);

    setHidden(this.basePanel, !showBase);
    if (showBase) this.updateBasePanel(state, scrap);
  }

  destroy(): void {
    this.el.removeEventListener('click', this.onClick);
  }

  private updateBarricadeSelection(
    barricade: Barricade,
    state: Readonly<GameState>,
    scrap: number,
  ): void {
    const levels = safeLevels(state);
    const view = getBarricadeUpgradeView(barricade, levels.fortify);
    const hp = barricade.hp ?? 0;
    const maxHp = barricade.maxHp ?? 0;
    const hpRatio = ratio(hp, maxHp);
    const critical = isCriticalHp(hp, maxHp);

    setText(this.selKind, 'SELECTED // BARRICADE');
    setText(this.selName, view.currentName);
    setText(this.selTierText, `TIER ${view.tier} / ${view.maxTier}`);
    setPips(this.selPips, view.tier);

    setClass(this.hpRow, 'hp-row--stat', false);
    setHidden(this.selHpBar, false);
    setClass(this.selHpBar, 'is-warning', critical);
    setWidthPct(this.selHpFill, hpRatio);
    setAriaNow(this.selHpBar, hpRatio * 100);
    setText(
      this.selHpText,
      `${formatInt(Math.max(0, hp))} / ${formatInt(Math.max(0, maxHp))}`,
    );

    const next = view.next;
    if (next) {
      setText(this.selNextLabel, '다음 강화');
      setText(this.selNextName, next.name);
      setText(this.selNextCost, `${formatInt(next.cost)} 잔해`);
      setClass(this.selNextCost, 'is-unaffordable', scrap < next.cost);
      setText(
        this.selNextDesc,
        `${next.description} 최대 내구도 ${formatInt(next.maxHp)} (강화 시 전량 회복).`,
      );
    } else {
      setText(this.selNextLabel, '최대 단계');
      setText(this.selNextName, '강화 완료');
      setText(this.selNextCost, '');
      setClass(this.selNextCost, 'is-unaffordable', false);
      setText(this.selNextDesc, BARRICADE_TIERS[view.tier]?.description ?? '');
    }

    this.updateSelectionUpgrade(next ? next.cost : null, scrap);
    setText(this.selRefund, `+${formatInt(view.refund)}`);
    setAttr(this.selSellBtn, 'aria-label', `철거, ${formatInt(view.refund)} 잔해 환급`);
  }

  private updateTowerSelection(tower: Tower, scrap: number): void {
    const view = getTowerUpgradeView(tower);
    const current = getTowerLevelDef(tower.type, view.level);

    setText(this.selKind, 'SELECTED // TOWER');
    setText(this.selName, view.currentName);
    setText(this.selTierText, `LV ${view.level} / ${view.maxLevel}`);
    setPips(this.selPips, view.level);

    setClass(this.hpRow, 'hp-row--stat', true);
    setHidden(this.selHpBar, true);
    setClass(this.selHpBar, 'is-warning', false);
    setText(
      this.selHpText,
      `피해 ${formatStat(current.damage)} · 사거리 ${formatStat(current.range)}`,
    );

    const next = view.next;
    if (next) {
      setText(this.selNextLabel, '다음 강화');
      setText(this.selNextName, next.name);
      setText(this.selNextCost, `${formatInt(next.cost)} 잔해`);
      setClass(this.selNextCost, 'is-unaffordable', scrap < next.cost);
      setText(this.selNextDesc, `${next.statLine} — ${next.special}`);
    } else {
      setText(this.selNextLabel, '최대 단계');
      setText(this.selNextName, '강화 완료');
      setText(this.selNextCost, '');
      setClass(this.selNextCost, 'is-unaffordable', false);
      setText(this.selNextDesc, view.currentSpecial);
    }

    this.updateSelectionUpgrade(next ? next.cost : null, scrap);
    setText(this.selRefund, `+${formatInt(view.refund)}`);
    setAttr(this.selSellBtn, 'aria-label', `철거, ${formatInt(view.refund)} 잔해 환급`);
  }

  private updateSelectionUpgrade(nextCost: number | null, scrap: number): void {
    if (nextCost === null) {
      setAttr(this.selUpgradeBtn, 'aria-disabled', 'true');
      setText(this.selUpgradeLabel, '최대');
      setText(this.selUpgradeCost, '');
      setAttr(this.selUpgradeBtn, 'aria-label', '강화 불가, 최대 단계');
      return;
    }
    const affordable = scrap >= nextCost;
    setAttr(this.selUpgradeBtn, 'aria-disabled', affordable ? null : 'true');
    if (affordable) {
      setText(this.selUpgradeLabel, '강화');
      setText(this.selUpgradeCost, formatInt(nextCost));
      setAttr(this.selUpgradeBtn, 'aria-label', `강화, ${formatInt(nextCost)} 잔해`);
    } else {
      setText(this.selUpgradeLabel, '강화');
      setText(this.selUpgradeCost, '· 잔해 부족');
      setAttr(this.selUpgradeBtn, 'aria-label', '강화 불가, 잔해 부족');
    }
  }

  private updateBasePanel(state: Readonly<GameState>, scrap: number): void {
    const base = state.base;
    const hp = base?.hp ?? 0;
    const maxHp = base?.maxHp ?? 0;
    const levels = safeLevels(state);
    setText(
      this.baseCoreText,
      `${formatInt(Math.max(0, hp))} / ${formatInt(Math.max(0, maxHp))}`,
    );
    setText(this.baseDefenders, `방어 인원 ${getDefenderCount(levels)}명`);

    const views = getBaseTrackViews(state);
    for (const view of views) {
      const ref = this.trackRefs.get(view.track);
      if (!ref) continue;
      const cost = view.nextCost ?? 0;
      const costText = formatInt(cost);

      setText(ref.name, view.label);
      setPips(ref.pips, view.level);
      setText(ref.level, `LV ${view.level} / ${view.maxLevel}`);
      setText(ref.current, view.currentEffect ?? '미적용');
      setText(
        ref.next,
        view.maxed ? '최대 레벨 달성' : `${view.nextEffect ?? ''} · ${costText} 잔해`,
      );
      setAttr(ref.buy, 'aria-disabled', view.canUpgrade ? null : 'true');
      setClass(ref.card, 'is-maxed', view.maxed);
      setClass(ref.card, 'is-unaffordable', !view.maxed && !view.affordable);

      let label: string;
      let aria: string;
      if (view.maxed) {
        label = '최대';
        aria = `${view.label} 강화, 최대 레벨 (Lv${view.level} / ${view.maxLevel})`;
      } else if (!view.affordable) {
        label = '강화 · 잔해 부족';
        aria = `${view.label} 강화, 잔해 부족, 비용 ${costText} 잔해 (현재 Lv${view.level} / ${view.maxLevel})`;
      } else {
        label = `강화 · ${costText}`;
        aria = `${view.label} 강화, 비용 ${costText} 잔해 (현재 Lv${view.level} / ${view.maxLevel})`;
      }
      setText(ref.buy, label);
      setAttr(ref.buy, 'aria-label', aria);
    }

    const barricades = state.barricades ?? [];
    const cost = repairAllCost(barricades);
    const costText = formatInt(cost);
    const canRepair = cost > 0 && scrap >= cost;
    setText(this.repairCost, costText);
    setAttr(this.repairBtn, 'aria-disabled', canRepair ? null : 'true');
    let repairLabel: string;
    if (cost <= 0) repairLabel = '보수 불필요';
    else if (scrap < cost) repairLabel = `잔해 부족 · ${costText}`;
    else repairLabel = `-${costText} 잔해`;
    setText(this.repairBtnCost, repairLabel);
    setAttr(this.repairBtn, 'aria-label', `전체 보수, ${costText} 잔해`);
  }

  private readonly onClick = (event: Event): void => {
    const target = event.target as Element | null;
    const btn = target?.closest?.<HTMLElement>('[data-action]') ?? null;
    if (!btn || !this.el.contains(btn)) return;
    if (btn.tagName === 'BUTTON' && (btn as HTMLButtonElement).disabled) return;

    switch (btn.dataset.action) {
      case 'tool': {
        const tool = btn.dataset.tool;
        if (!isToolId(tool)) return;
        const state = this.lastState;
        if (!state) return;
        const info = getToolInfos(state).find((i) => i.tool === tool);
        if (!info) return;
        if (info.locked) {
          this.showToast(`${info.lockReason ?? ''} — 무기고를 강화하세요`, 'error');
          return;
        }
        this.onAction({ type: 'selectTool', tool: info.tool });
        break;
      }
      case 'base':
      case 'base-close':
        this.onAction({ type: 'selectBase' });
        break;
      case 'start-wave':
        this.onAction({ type: 'startWave' });
        break;
      case 'ability': {
        const id = btn.dataset.ability;
        if (!isAbilityId(id)) return;
        const state = this.lastState;
        const ui = this.lastUi;
        if (!state || !ui) return;
        const view = getAbilityViews(state, ui).find((v) => v.id === id);
        if (!view) return;
        // FB-26: even while on cooldown/active, send selectAbility so the App replies
        // with the same failure toast as the Q/E hotkey. Targeting re-click cancels.
        if (view.id === 'flare' && view.kind === 'targeting') {
          this.onAction({ type: 'selectAbility', ability: null });
        } else {
          this.onAction({ type: 'selectAbility', ability: view.id });
        }
        break;
      }
      case 'speed': {
        const speed = this.lastUi?.speed ?? 1;
        this.onAction({ type: 'setSpeed', speed: speed === 1 ? 2 : 1 });
        break;
      }
      case 'pause-menu':
        this.onAction({ type: 'openModal', modal: 'pause' });
        break;
      case 'upgrade-selected':
        this.onAction({ type: 'upgradeSelected' });
        break;
      case 'sell-selected':
        this.onAction({ type: 'sellSelected' });
        break;
      case 'base-track': {
        const track = btn.dataset.track;
        if (isBaseTrack(track)) this.onAction({ type: 'upgradeBase', track });
        break;
      }
      case 'repair-all':
        this.onAction({ type: 'repairAll' });
        break;
      default:
        break;
    }
  };
}
