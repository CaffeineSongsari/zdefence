import type { GameState } from '../game/types';
import { must, setAriaNow, setAttr, setClass, setHidden, setText, setWidthPct } from './dom';
import {
  formatBestWave,
  formatInt,
  formatMaimed,
  formatWaveNumber,
  isCriticalHp,
  phaseLabel,
  ratio,
  type WaveChipView,
} from './format';
import { icon } from './icons';
import type { UIAction, UiState } from './types';
import { getWaveSummaryForState } from './waveInfo';

type TopbarMode = 'prep' | 'combat' | 'end';

function modeForPhase(phase: GameState['phase']): TopbarMode {
  if (phase === 'prep') return 'prep';
  if (phase === 'combat') return 'combat';
  return 'end';
}

/**
 * Top bar (`#topbar`) — wave/phase indicator, next-wave composition or live
 * combat progress, scrap, shelter core integrity, best record and menu buttons.
 * Static skeleton is built once; `update` only mutates changed values.
 */
export class TopBar {
  readonly el: HTMLElement;
  private readonly onAction: (action: UIAction) => void;

  private readonly hudWave: HTMLElement;
  private readonly hudPhase: HTMLElement;
  private readonly hudPaused: HTMLElement;
  private readonly waveInfoPrep: HTMLElement;
  private readonly waveInfoCombat: HTMLElement;
  private readonly nextWaveName: HTMLElement;
  private readonly nextWaveBoss: HTMLElement;
  private readonly waveChips: HTMLElement;
  private readonly waveTotal: HTMLElement;
  private readonly waveMaimed: HTMLElement;
  private readonly combatWaveName: HTMLElement;
  private readonly combatBossTag: HTMLElement;
  private readonly combatProgressBar: HTMLElement;
  private readonly combatProgressFill: HTMLElement;
  private readonly combatProgressText: HTMLElement;
  private readonly combatBreached: HTMLElement;
  private readonly hudScrap: HTMLElement;
  private readonly coreStat: HTMLElement;
  private readonly coreWarning: HTMLElement;
  private readonly coreBar: HTMLElement;
  private readonly coreBarFill: HTMLElement;
  private readonly coreText: HTMLElement;
  private readonly hudBest: HTMLElement;
  private readonly btnPause: HTMLButtonElement;
  private readonly btnSettings: HTMLButtonElement;

  private chipsSignature = '';

  constructor(onAction: (action: UIAction) => void) {
    this.onAction = onAction;

    const el = document.createElement('header');
    el.id = 'topbar';
    el.className = 'topbar';
    el.dataset.mode = 'prep';
    el.dataset.phase = 'prep';
    el.innerHTML = `
  <div class="topbar__wave">
    <span class="micro-label">WAVE</span>
    <strong id="hud-wave" class="topbar__wave-num tabular">01</strong>
    <span id="hud-phase" class="phase-chip" data-phase="prep">정비</span>
    <span id="hud-paused" class="pause-chip" hidden>일시정지</span>
  </div>
  <div class="topbar__info">
    <div id="wave-info-prep" class="wave-info wave-info--prep">
      <span id="next-wave-name" class="wave-info__name">첫 접촉</span>
      <span id="next-wave-boss" class="tag tag--boss" hidden>보스</span>
      <div id="wave-chips" class="wave-chips"></div>
      <span id="wave-total" class="wave-info__meta tabular"></span>
      <span id="wave-maimed" class="wave-info__meta wave-info__meta--maimed tabular" hidden></span>
    </div>
    <div id="wave-info-combat" class="wave-info wave-info--combat" hidden>
      <span id="combat-wave-name" class="wave-info__name"></span>
      <span id="combat-boss-tag" class="tag tag--boss" hidden>보스</span>
      <div class="wave-progress">
        <div id="combat-progress-bar" class="bar bar--wave" role="progressbar" aria-label="웨이브 처치 진행" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
          <div id="combat-progress-fill" class="bar__fill"></div>
        </div>
        <span id="combat-progress-text" class="bar__text tabular">처치 0 / 0</span>
      </div>
      <span id="combat-breached" class="wave-info__meta wave-info__meta--danger tabular">침입 0</span>
    </div>
  </div>
  <div class="topbar__stats">
    <div class="stat stat--scrap" title="보유 잔해">
      <span class="micro-label">잔해</span>
      <strong id="hud-scrap" class="tabular">0</strong>
    </div>
    <div class="stat stat--core" id="core-stat">
      <div class="stat__row">
        <span class="micro-label">방호선</span>
        <span id="core-warning" class="core-warning" hidden>위기</span>
      </div>
      <div class="stat__row">
        <div id="core-bar" class="bar bar--core" role="progressbar" aria-label="방호선 내구도" aria-valuemin="0" aria-valuemax="100" aria-valuenow="100">
          <div id="core-bar-fill" class="bar__fill"></div>
        </div>
        <strong id="core-text" class="tabular">0 / 0</strong>
      </div>
    </div>
    <div class="stat stat--best" title="최고 기록">
      <span class="micro-label">최고 기록</span>
      <strong id="hud-best" class="tabular">—</strong>
    </div>
    <div class="topbar__buttons">
      <button id="btn-pause" type="button" class="icon-btn" data-action="pause-menu" aria-label="일시정지 메뉴">${icon('pause')}</button>
      <button id="btn-settings" type="button" class="icon-btn" data-action="settings" aria-label="설정">${icon('settings')}</button>
    </div>
  </div>`;

    this.el = el;
    this.hudWave = must(el, '#hud-wave');
    this.hudPhase = must(el, '#hud-phase');
    this.hudPaused = must(el, '#hud-paused');
    this.waveInfoPrep = must(el, '#wave-info-prep');
    this.waveInfoCombat = must(el, '#wave-info-combat');
    this.nextWaveName = must(el, '#next-wave-name');
    this.nextWaveBoss = must(el, '#next-wave-boss');
    this.waveChips = must(el, '#wave-chips');
    this.waveTotal = must(el, '#wave-total');
    this.waveMaimed = must(el, '#wave-maimed');
    this.combatWaveName = must(el, '#combat-wave-name');
    this.combatBossTag = must(el, '#combat-boss-tag');
    this.combatProgressBar = must(el, '#combat-progress-bar');
    this.combatProgressFill = must(el, '#combat-progress-fill');
    this.combatProgressText = must(el, '#combat-progress-text');
    this.combatBreached = must(el, '#combat-breached');
    this.hudScrap = must(el, '#hud-scrap');
    this.coreStat = must(el, '#core-stat');
    this.coreWarning = must(el, '#core-warning');
    this.coreBar = must(el, '#core-bar');
    this.coreBarFill = must(el, '#core-bar-fill');
    this.coreText = must(el, '#core-text');
    this.hudBest = must(el, '#hud-best');
    this.btnPause = must<HTMLButtonElement>(el, '#btn-pause');
    this.btnSettings = must<HTMLButtonElement>(el, '#btn-settings');

    el.addEventListener('click', this.onClick);
  }

  update(state: Readonly<GameState>, ui: Readonly<UiState>): void {
    const phase = state.phase;
    const mode = modeForPhase(phase);
    const paused = Boolean(ui.paused) || ui.modal === 'pause';

    setAttr(this.el, 'data-mode', mode);
    setAttr(this.el, 'data-phase', phase);
    setClass(this.el, 'is-paused', paused);

    setText(this.hudWave, formatWaveNumber(state.wave));
    setText(this.hudPhase, phaseLabel(phase));
    setAttr(this.hudPhase, 'data-phase', phase);
    setHidden(this.hudPaused, !paused);

    setHidden(this.waveInfoPrep, mode !== 'prep');
    setHidden(this.waveInfoCombat, mode !== 'combat');

    const rt = state.waveRuntime;
    // In combat the live WaveRuntime already carries name/total; avoid re-summarizing
    // its full spawn list on every frame. Prep (and end fallback) use the cached preview.
    const summary = mode === 'prep' || !rt ? getWaveSummaryForState(state) : null;
    const wave = Number.isFinite(state.wave) ? Math.max(0, Math.trunc(state.wave)) : 0;
    const liveName = mode === 'combat' && rt?.name?.trim() ? rt.name : null;
    const waveName = liveName ?? summary?.name ?? `웨이브 ${wave}`;

    /* ---------------------------- prep info ---------------------------- */
    setText(this.nextWaveName, waveName);
    const boss = summary?.isBoss ?? false;
    setHidden(this.nextWaveBoss, !boss);

    const maimed = Number.isFinite(summary?.maimed ?? 0) ? Math.max(0, Math.trunc(summary?.maimed ?? 0)) : 0;
    setHidden(this.waveMaimed, !(maimed > 0));
    if (maimed > 0) setText(this.waveMaimed, formatMaimed(maimed));

    const chips = summary?.chips ?? [];
    const summaryTotal = summary && mode === 'prep'
      ? (Number.isFinite(summary.total) ? Math.max(0, Math.trunc(summary.total)) : 0)
      : 0;
    setText(this.waveTotal, `총 ${summaryTotal}`);

    const chipSig = chips.map((c) => `${c.type}:${c.count}:${c.label}`).join(',');
    const signature = `${wave}|${summary?.wave ?? ''}|${state.endless ? 1 : 0}|${waveName}|${chipSig}|${maimed}`;
    if (signature !== this.chipsSignature) {
      this.chipsSignature = signature;
      this.rebuildChips(chips);
    }

    /* --------------------------- combat info --------------------------- */
    setText(this.combatWaveName, waveName);
    const combatBoss = rt ? Boolean(rt.isBoss) : (summary?.isBoss ?? false);
    setHidden(this.combatBossTag, !combatBoss);

    const rawTotal = rt?.total ?? summary?.total ?? 0;
    const total = Number.isFinite(rawTotal) ? Math.max(0, Math.trunc(rawTotal)) : 0;
    const rawKilled = rt?.killed ?? 0;
    const killed = Number.isFinite(rawKilled)
      ? Math.min(total, Math.max(0, Math.trunc(rawKilled)))
      : 0;
    const progress = ratio(killed, total);
    setWidthPct(this.combatProgressFill, progress);
    setAriaNow(this.combatProgressBar, progress * 100);
    setText(this.combatProgressText, `처치 ${killed} / ${total}`);

    const rawBreached = rt?.breached ?? 0;
    const breached = Number.isFinite(rawBreached) ? Math.max(0, Math.trunc(rawBreached)) : 0;
    setText(this.combatBreached, `침입 ${breached}`);
    setClass(this.combatBreached, 'is-alert', breached > 0);

    /* ------------------------------ stats ------------------------------ */
    setText(this.hudScrap, formatInt(state.scrap ?? 0));

    const coreHp = state.base?.hp ?? 0;
    const coreMaxHp = state.base?.maxHp ?? 0;
    const coreRatio = ratio(coreHp, coreMaxHp);
    const critical = isCriticalHp(coreHp, coreMaxHp);
    setClass(this.coreStat, 'is-warning', critical);
    setHidden(this.coreWarning, !critical);
    setWidthPct(this.coreBarFill, coreRatio);
    setAriaNow(this.coreBar, coreRatio * 100);
    setText(
      this.coreText,
      `${formatInt(Math.max(0, coreHp))} / ${formatInt(Math.max(0, coreMaxHp))}`,
    );

    setText(this.hudBest, formatBestWave(ui.meta?.bestWave ?? 0));

    /* ----------------------------- buttons ----------------------------- */
    setAttr(this.btnPause, 'aria-pressed', paused ? 'true' : 'false');
  }

  destroy(): void {
    this.el.removeEventListener('click', this.onClick);
  }

  private rebuildChips(chips: readonly WaveChipView[]): void {
    const frag = document.createDocumentFragment();
    for (const chip of chips) {
      const span = document.createElement('span');
      span.className = 'chip';
      span.dataset.enemy = chip.type;
      const count = document.createElement('span');
      count.className = 'chip__count tabular';
      count.textContent = String(chip.count);
      span.append(count, document.createTextNode(` ${chip.label}`));
      frag.append(span);
    }
    this.waveChips.replaceChildren(frag);
  }

  private readonly onClick = (event: Event): void => {
    const target = event.target as Element | null;
    const btn = target?.closest?.<HTMLElement>('[data-action]') ?? null;
    if (!btn || !this.el.contains(btn)) return;

    switch (btn.dataset.action) {
      case 'pause-menu':
        this.onAction({ type: 'openModal', modal: 'pause' });
        break;
      case 'settings':
        this.onAction({ type: 'openModal', modal: 'settings' });
        break;
      default:
        break;
    }
  };
}
