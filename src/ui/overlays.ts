import { DEFAULT_SETTINGS } from '../game/config';
import type { GameState, MetaData, RunStats, Settings } from '../game/types';
import { must, setAttr, setClass, setHidden, setText } from './dom';
import { clamp, formatBestWave, formatDuration, formatInt } from './format';
import { icon } from './icons';
import { isTutorialPanelVisible, planTabTrap } from './uiLogic';
import type { ModalId, UIAction, UiState } from './types';

type ModalKey = Exclude<ModalId, null>;
type EndResult = 'victory' | 'defeat';
type Screen = 'title' | 'playing';

const MODAL_KEYS: readonly ModalKey[] = ['settings', 'help', 'pause', 'confirmNew', 'confirmQuit'];

const MODAL_SELECTORS: Record<ModalKey, string> = {
  settings: '#modal-settings',
  help: '#modal-help',
  pause: '#modal-pause',
  confirmNew: '#modal-confirm-new',
  confirmQuit: '#modal-confirm-quit',
};

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), input:not([disabled]), [href], select, textarea, [tabindex]:not([tabindex="-1"])';

/** Elements inside a dialog that keep their native focus/click behavior. */
const DIALOG_INTERACTIVE_SELECTOR =
  'button, input, select, textarea, label, a[href], [role="button"], [contenteditable="true"], [tabindex]:not([tabindex="-1"])';

const END_COPY: Record<
  EndResult,
  { eyebrow: string; title: string; subtitle: string; note: string }
> = {
  victory: {
    eyebrow: 'CAMPAIGN COMPLETE',
    title: '방호선 사수',
    subtitle: '마지막 거대체가 쓰러졌다. 잔열은 아직 꺼지지 않았다.',
    note: '잔존 모드에서는 웨이브가 무한히 이어지고 감염자가 점점 강해집니다.',
  },
  defeat: {
    eyebrow: 'SHELTER LOST',
    title: '방호선 붕괴',
    subtitle: '기지의 열기가 꺼졌다. 그러나 기록은 남는다.',
    note: '다시 시작하면 웨이브 1부터 새로 출발합니다.',
  },
};

const CLOSE_ICON = icon('close');

/** Static, trusted skeleton. Dynamic values are never written through innerHTML. */
const MARKUP = `
<section id="title-screen" class="title-screen" aria-labelledby="title-heading">
  <div class="title-screen__deco" aria-hidden="true">
    <span class="title-screen__deco-mark title-screen__deco-mark--a">POD FEED // CAM-02 // IR</span>
    <span class="title-screen__deco-mark title-screen__deco-mark--b">SECTOR 07 // AFTERHEAT PROTOCOL</span>
    <span class="title-screen__deco-mark title-screen__deco-mark--c">TGT LOCK // STANDBY</span>
  </div>
  <div class="title-screen__inner">
    <p class="micro-label title-screen__eyebrow"><span class="title-screen__rec" aria-hidden="true"></span>THERMAL FEED // CAM-02 // 잔존 열원 감지</p>
    <h1 id="title-heading" class="title-screen__logo">
      <span class="title-screen__ko" data-text="잔열">잔열</span>
      <span class="title-screen__en" data-text="AFTERHEAT">AFTERHEAT</span>
    </h1>
    <p class="title-screen__tagline">도시는 식었고, 방호선에는 아직 열기가 남아 있다.</p>
    <p class="title-screen__desc">꺼져가는 열영상 피드. 감염자 무리를 막아 기지를 지켜라.</p>
    <nav class="title-menu" aria-label="메인 메뉴">
      <button id="btn-title-continue" type="button" class="btn btn--title btn--primary" data-action="continue" hidden>
        <span class="btn__label">계속하기</span><span class="btn__sub">저장된 정비 기록에서 재개</span>
      </button>
      <button id="btn-title-new" type="button" class="btn btn--title" data-action="new-game">
        <span class="btn__label">새 게임</span><span class="btn__sub">웨이브 1부터 캠페인 시작</span>
      </button>
      <div class="title-menu__row">
        <button id="btn-title-settings" type="button" class="btn btn--title btn--ghost" data-action="settings">설정</button>
        <button id="btn-title-help" type="button" class="btn btn--title btn--ghost" data-action="help">조작법</button>
      </div>
    </nav>
    <dl class="title-meta" aria-label="기록">
      <div class="title-meta__item"><dt class="micro-label">최고 기록</dt><dd id="meta-best" class="tabular">—</dd></div>
      <div class="title-meta__item"><dt class="micro-label">캠페인 클리어</dt><dd id="meta-clears" class="tabular">0</dd></div>
      <div class="title-meta__item"><dt class="micro-label">누적 처치</dt><dd id="meta-kills" class="tabular">0</dd></div>
    </dl>
    <p class="title-screen__foot micro-label">12 WAVES // ENDLESS AFTERMATH // CAM-02 // BUILD 1.0</p>
  </div>
</section>

<aside id="tutorial-panel" class="tutorial-panel panel" aria-label="첫 실행 안내" hidden>
  <header class="tutorial-panel__head">
    <span class="micro-label">FIELD MANUAL // 01</span>
    <h3 class="tutorial-panel__title">방호선 요원 첫 안내</h3>
  </header>
  <ol class="tutorial-steps">
    <li>정비 단계에서 도구(<kbd>1</kbd>~<kbd>4</kbd>)를 고르고 전장을 클릭해 바리게이트·포탑을 설치하세요.</li>
    <li>바리게이트를 길목에 놓아 감염자의 동선을 늘리세요. 포탑은 빈 패드에만 세울 수 있습니다.</li>
    <li>선택한 방어물은 강화·철거할 수 있고, 기지 강화(<kbd>5</kbd>)로 방호선·무기고·생존자 조직을 올리세요.</li>
    <li>전투에서는 <kbd>Q</kbd> 섬광탄, <kbd>E</kbd> 집중 포화, <kbd>F</kbd> 배속, <kbd>Space</kbd> 일시정지를 쓸 수 있습니다.</li>
  </ol>
  <div class="tutorial-panel__actions">
    <button type="button" class="btn btn--primary btn--sm" data-action="dismiss-tutorial">닫기</button>
    <button type="button" class="btn btn--quiet btn--sm" data-action="dismiss-tutorial">다시 보지 않기</button>
  </div>
</aside>

<section id="end-overlay" class="end-overlay" role="dialog" aria-modal="true" aria-labelledby="end-title" tabindex="-1" hidden data-result="victory">
  <div class="end-card panel">
    <span id="end-eyebrow" class="micro-label">CAMPAIGN COMPLETE // WAVE 12</span>
    <h2 id="end-title" class="end-card__title">방호선 사수</h2>
    <p id="end-subtitle" class="end-card__subtitle"></p>
    <dl class="end-stats">
      <div class="end-stats__item"><dt>도달 웨이브</dt><dd id="end-wave" class="tabular">0</dd></div>
      <div class="end-stats__item"><dt>처치</dt><dd id="end-kills" class="tabular">0</dd></div>
      <div class="end-stats__item"><dt>획득 잔해</dt><dd id="end-scrap" class="tabular">0</dd></div>
      <div class="end-stats__item"><dt>플레이 시간</dt><dd id="end-time" class="tabular">00:00</dd></div>
      <div class="end-stats__item"><dt>잃은 바리게이트</dt><dd id="end-barricades" class="tabular">0</dd></div>
      <div class="end-stats__item"><dt>기지 침입</dt><dd id="end-breaches" class="tabular">0</dd></div>
    </dl>
    <div class="end-actions">
      <button id="btn-end-continue" type="button" class="btn btn--primary" data-action="continue-endless">잔존 모드 계속</button>
      <button id="btn-end-restart" type="button" class="btn btn--primary" data-action="restart-run" hidden>다시 시작</button>
      <button type="button" class="btn btn--quiet" data-action="to-title">타이틀</button>
    </div>
    <p id="end-note" class="end-card__note micro-label"></p>
  </div>
</section>

<div id="modal-layer" class="modal-layer" hidden>
  <div class="modal-backdrop" data-backdrop="true"></div>
  <div class="modal-stack">
    <section id="modal-settings" class="modal modal--settings" role="dialog" aria-modal="true" aria-labelledby="modal-settings-title" tabindex="-1" hidden>
      <header class="modal__head">
        <div class="modal__heading">
          <span class="micro-label">SYSTEM // SETTINGS</span>
          <h2 id="modal-settings-title" class="modal__title">설정</h2>
        </div>
        <button type="button" class="icon-btn" data-action="close-modal" aria-label="설정 닫기">${CLOSE_ICON}</button>
      </header>
      <div class="modal__body">
        <div class="settings-list">
          <div class="setting-row">
            <label for="setting-volume" class="setting-row__label">음량</label>
            <input id="setting-volume" type="range" min="0" max="100" step="1" value="70" data-setting="volume" aria-label="음량" />
            <output id="setting-volume-value" for="setting-volume" class="setting-row__value tabular">70</output>
          </div>
          <label class="setting-row setting-row--toggle">
            <span class="setting-row__label">음소거</span>
            <span class="switch">
              <input id="setting-muted" type="checkbox" data-setting="muted" />
              <span class="switch__track" aria-hidden="true"><span class="switch__thumb"></span></span>
            </span>
          </label>
          <label class="setting-row setting-row--toggle">
            <span class="setting-row__label">그레인</span>
            <span class="switch">
              <input id="setting-grain" type="checkbox" data-setting="grain" />
              <span class="switch__track" aria-hidden="true"><span class="switch__thumb"></span></span>
            </span>
          </label>
          <label class="setting-row setting-row--toggle">
            <span class="setting-row__label">화면 흔들림</span>
            <span class="switch">
              <input id="setting-shake" type="checkbox" data-setting="shake" />
              <span class="switch__track" aria-hidden="true"><span class="switch__thumb"></span></span>
            </span>
          </label>
          <label class="setting-row setting-row--toggle">
            <span class="setting-row__label">모션 감소</span>
            <span class="switch">
              <input id="setting-reduced-motion" type="checkbox" data-setting="reducedMotion" />
              <span class="switch__track" aria-hidden="true"><span class="switch__thumb"></span></span>
            </span>
          </label>
        </div>
      </div>
      <footer class="modal__foot">
        <button type="button" class="btn btn--primary" data-action="close-modal">닫기</button>
      </footer>
    </section>

    <section id="modal-help" class="modal modal--help" role="dialog" aria-modal="true" aria-labelledby="modal-help-title" tabindex="-1" hidden>
      <header class="modal__head">
        <div class="modal__heading">
          <span class="micro-label">FIELD MANUAL // CONTROLS</span>
          <h2 id="modal-help-title" class="modal__title">조작법</h2>
        </div>
        <button type="button" class="icon-btn" data-action="close-modal" aria-label="조작법 닫기">${CLOSE_ICON}</button>
      </header>
      <div class="modal__body">
        <table class="help-table">
          <tbody>
            <tr><th scope="row">마우스 좌클릭</th><td>설치 · 선택 · 능력 대상 지정</td></tr>
            <tr><th scope="row">마우스 우클릭</th><td>도구 · 대상 지정 · 선택 취소</td></tr>
            <tr><th scope="row"><kbd>Enter</kbd></th><td>웨이브 시작 (정비 단계)</td></tr>
            <tr><th scope="row"><kbd>Space</kbd></th><td>일시정지</td></tr>
            <tr><th scope="row"><kbd>F</kbd></th><td>배속 전환 (1x / 2x)</td></tr>
            <tr><th scope="row"><kbd>Q</kbd></th><td>섬광탄 (대상 지정 후 클릭)</td></tr>
            <tr><th scope="row"><kbd>E</kbd></th><td>집중 포화</td></tr>
            <tr><th scope="row"><kbd>1</kbd>~<kbd>4</kbd></th><td>건설 도구 선택</td></tr>
            <tr><th scope="row"><kbd>5</kbd></th><td>기지 강화</td></tr>
            <tr><th scope="row"><kbd>Esc</kbd></th><td>취소 · 모달 닫기</td></tr>
          </tbody>
        </table>
        <ul class="help-tips">
          <li>건설 · 강화 · 철거 · 전체 보수는 정비 단계에서만 할 수 있습니다.</li>
          <li>설치 · 강화 · 철거 · 보수 같은 거래가 끝나면 자동으로 저장됩니다.</li>
          <li>전투 중에 새로고침하면 마지막 정비 상태로 돌아갑니다.</li>
          <li>웨이브 12를 클리어하면 잔존 모드에서 끝없이 이어서 싸울 수 있습니다.</li>
        </ul>
      </div>
      <footer class="modal__foot">
        <button type="button" class="btn btn--primary" data-action="close-modal">닫기</button>
      </footer>
    </section>

    <section id="modal-pause" class="modal modal--pause" role="dialog" aria-modal="true" aria-labelledby="modal-pause-title" tabindex="-1" hidden>
      <header class="modal__head">
        <div class="modal__heading">
          <span class="micro-label">SYSTEM HOLD // PAUSED</span>
          <h2 id="modal-pause-title" class="modal__title">일시정지</h2>
        </div>
        <button type="button" class="icon-btn" data-action="close-modal" aria-label="일시정지 닫기">${CLOSE_ICON}</button>
      </header>
      <div class="modal__body">
        <button type="button" class="btn btn--primary" data-action="close-modal">계속하기</button>
        <button type="button" class="btn" data-action="open-confirm-new">새 게임</button>
        <button type="button" class="btn" data-action="settings">설정</button>
        <button type="button" class="btn btn--quiet" data-action="open-confirm-quit">타이틀로</button>
      </div>
      <footer class="modal__foot">
        <span class="micro-label">ESC // 계속하기</span>
      </footer>
    </section>

    <section id="modal-confirm-new" class="modal modal--confirm" role="dialog" aria-modal="true" aria-labelledby="modal-confirm-new-title" tabindex="-1" hidden>
      <header class="modal__head">
        <div class="modal__heading">
          <span class="micro-label">CONFIRM // NEW GAME</span>
          <h2 id="modal-confirm-new-title" class="modal__title">새 게임을 시작할까요?</h2>
        </div>
        <button type="button" class="icon-btn" data-action="close-modal" aria-label="새 게임 확인 닫기">${CLOSE_ICON}</button>
      </header>
      <div class="modal__body">
        <p class="modal__text">현재 진행 상황과 저장된 정비 기록이 삭제됩니다.</p>
      </div>
      <footer class="modal__foot">
        <button type="button" class="btn" data-action="close-modal">취소</button>
        <button type="button" class="btn btn--primary" data-action="confirm-new-game">새 게임 시작</button>
      </footer>
    </section>

    <section id="modal-confirm-quit" class="modal modal--confirm" role="dialog" aria-modal="true" aria-labelledby="modal-confirm-quit-title" tabindex="-1" hidden>
      <header class="modal__head">
        <div class="modal__heading">
          <span class="micro-label">CONFIRM // TO TITLE</span>
          <h2 id="modal-confirm-quit-title" class="modal__title">타이틀로 돌아갈까요?</h2>
        </div>
        <button type="button" class="icon-btn" data-action="close-modal" aria-label="타이틀 복귀 확인 닫기">${CLOSE_ICON}</button>
      </header>
      <div class="modal__body">
        <p class="modal__text">현재 웨이브 진행 상황은 저장되지 않습니다.</p>
      </div>
      <footer class="modal__foot">
        <button type="button" class="btn" data-action="close-modal">취소</button>
        <button type="button" class="btn btn--primary" data-action="to-title">타이틀로</button>
      </footer>
    </section>
  </div>
</div>
`;

function isModalKey(value: unknown): value is ModalKey {
  return (
    value === 'settings' ||
    value === 'help' ||
    value === 'pause' ||
    value === 'confirmNew' ||
    value === 'confirmQuit'
  );
}

function finiteNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function boolValue(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

/**
 * Title screen, tutorial panel, end-of-run overlay and the modal layer
 * (settings / help / pause / confirm new / confirm quit).
 *
 * Static markup is created once; `update()` is cheap enough to run every frame
 * and only writes to the DOM when a value or state actually changed.
 */
export class Overlays {
  readonly el: HTMLElement;

  private readonly onAction: (action: UIAction) => void;

  private readonly titleScreen: HTMLElement;
  private readonly titleContinueBtn: HTMLButtonElement;
  private readonly titleNewBtn: HTMLButtonElement;
  private readonly metaBest: HTMLElement;
  private readonly metaClears: HTMLElement;
  private readonly metaKills: HTMLElement;

  private readonly tutorialPanel: HTMLElement;

  private readonly endOverlay: HTMLElement;
  private readonly endActions: HTMLElement;
  private readonly endEyebrow: HTMLElement;
  private readonly endTitle: HTMLElement;
  private readonly endSubtitle: HTMLElement;
  private readonly endWave: HTMLElement;
  private readonly endKills: HTMLElement;
  private readonly endScrap: HTMLElement;
  private readonly endTime: HTMLElement;
  private readonly endBarricades: HTMLElement;
  private readonly endBreaches: HTMLElement;
  private readonly endNote: HTMLElement;
  private readonly endContinueBtn: HTMLButtonElement;
  private readonly endRestartBtn: HTMLButtonElement;
  private readonly endTitleBtn: HTMLButtonElement;

  private readonly modalLayer: HTMLElement;
  private readonly modalEls: Record<ModalKey, HTMLElement>;
  private readonly volumeEl: HTMLInputElement;
  private readonly volumeValueEl: HTMLElement;
  private readonly mutedEl: HTMLInputElement;
  private readonly grainEl: HTMLInputElement;
  private readonly shakeEl: HTMLInputElement;
  private readonly reducedMotionEl: HTMLInputElement;

  private destroyed = false;
  private prevModal: ModalId = null;
  private prevEndVisible = false;
  private prevScreen: Screen | null = null;
  private activeModal: ModalId = null;
  private endVisibleNow = false;
  private settingsFromPause = false;
  private focusReturn: HTMLElement | null = null;
  private hudLayer: HTMLElement | null = null;
  private inertFlags = '';

  constructor(onAction: (action: UIAction) => void) {
    this.onAction = onAction;

    this.el = document.createElement('div');
    this.el.className = 'overlays';
    this.el.innerHTML = MARKUP;

    this.titleScreen = must(this.el, '#title-screen');
    this.titleContinueBtn = must<HTMLButtonElement>(this.el, '#btn-title-continue');
    this.titleNewBtn = must<HTMLButtonElement>(this.el, '#btn-title-new');
    this.metaBest = must(this.el, '#meta-best');
    this.metaClears = must(this.el, '#meta-clears');
    this.metaKills = must(this.el, '#meta-kills');

    this.tutorialPanel = must(this.el, '#tutorial-panel');

    this.endOverlay = must(this.el, '#end-overlay');
    this.endActions = must(this.endOverlay, '.end-actions');
    this.endEyebrow = must(this.endOverlay, '#end-eyebrow');
    this.endTitle = must(this.endOverlay, '#end-title');
    this.endSubtitle = must(this.endOverlay, '#end-subtitle');
    this.endWave = must(this.endOverlay, '#end-wave');
    this.endKills = must(this.endOverlay, '#end-kills');
    this.endScrap = must(this.endOverlay, '#end-scrap');
    this.endTime = must(this.endOverlay, '#end-time');
    this.endBarricades = must(this.endOverlay, '#end-barricades');
    this.endBreaches = must(this.endOverlay, '#end-breaches');
    this.endNote = must(this.endOverlay, '#end-note');
    this.endContinueBtn = must<HTMLButtonElement>(this.endOverlay, '#btn-end-continue');
    this.endRestartBtn = must<HTMLButtonElement>(this.endOverlay, '#btn-end-restart');
    this.endTitleBtn = must<HTMLButtonElement>(this.endOverlay, '[data-action="to-title"]');

    this.modalLayer = must(this.el, '#modal-layer');
    this.modalEls = {
      settings: must(this.modalLayer, MODAL_SELECTORS.settings),
      help: must(this.modalLayer, MODAL_SELECTORS.help),
      pause: must(this.modalLayer, MODAL_SELECTORS.pause),
      confirmNew: must(this.modalLayer, MODAL_SELECTORS.confirmNew),
      confirmQuit: must(this.modalLayer, MODAL_SELECTORS.confirmQuit),
    };

    this.volumeEl = must<HTMLInputElement>(this.modalEls.settings, '#setting-volume');
    this.volumeValueEl = must(this.modalEls.settings, '#setting-volume-value');
    this.mutedEl = must<HTMLInputElement>(this.modalEls.settings, '#setting-muted');
    this.grainEl = must<HTMLInputElement>(this.modalEls.settings, '#setting-grain');
    this.shakeEl = must<HTMLInputElement>(this.modalEls.settings, '#setting-shake');
    this.reducedMotionEl = must<HTMLInputElement>(this.modalEls.settings, '#setting-reduced-motion');

    this.el.addEventListener('click', this.onRootClick);
    this.el.addEventListener('mousedown', this.onRootMouseDown);
    this.modalLayer.addEventListener('click', this.onModalClick);
    this.modalLayer.addEventListener('input', this.onSettingsInput);
    this.modalLayer.addEventListener('change', this.onSettingsChange);
    // Document-level capture keeps Tab/Shift+Tab trapped even when focus has
    // fallen back to BODY (e.g. after clicking non-focusable dialog content).
    document.addEventListener('keydown', this.onDocumentKeydown, true);
    document.addEventListener('focusin', this.onDocumentFocusIn, true);
  }

  /* ------------------------------------------------------------------ */
  /* Per-frame sync                                                      */
  /* ------------------------------------------------------------------ */

  update(state: Readonly<GameState>, ui: Readonly<UiState>): void {
    if (this.destroyed || !state || !ui) return;

    const screen: Screen = ui.screen === 'playing' ? 'playing' : 'title';
    const phase = state.phase;
    const titleVisible = screen === 'title';
    const tutorialVisible = isTutorialPanelVisible(state, ui);
    const endVisible = screen === 'playing' && (phase === 'victory' || phase === 'defeat');
    const endResult: EndResult | null = endVisible
      ? phase === 'victory'
        ? 'victory'
        : 'defeat'
      : null;
    const activeModal: ModalId = isModalKey(ui.modal) ? ui.modal : null;

    // 1) Visibility first: focus logic below depends on the final hidden states.
    setHidden(this.titleScreen, !titleVisible);
    setHidden(this.tutorialPanel, !tutorialVisible);
    setHidden(this.endOverlay, !endVisible);
    setHidden(this.modalLayer, activeModal === null);
    for (const key of MODAL_KEYS) {
      setHidden(this.modalEls[key], key !== activeModal);
    }

    // 2) Title content.
    const meta = ui.meta as Partial<MetaData> | undefined;
    setHidden(this.titleContinueBtn, !ui.hasSave);
    setText(this.metaBest, formatBestWave(finiteNumber(meta?.bestWave, 0)));
    setText(this.metaClears, formatInt(finiteNumber(meta?.clears, 0)));
    setText(this.metaKills, formatInt(finiteNumber(meta?.totalKills, 0)));

    // 3) Settings controls.
    this.syncSettings(ui.settings);

    // 4) End overlay content.
    if (endResult !== null) this.syncEnd(state, ui, endResult);

    // 5) Focus management + modal bookkeeping.
    const prevModal = this.prevModal;
    const prevScreen = this.prevScreen;
    const previousFocus = this.activeElement();
    const modalChanged = activeModal !== prevModal;
    const modalOpened = modalChanged && activeModal !== null;
    const modalClosed = modalChanged && activeModal === null && prevModal !== null;
    const endAppeared = endVisible && !this.prevEndVisible;
    const endDisappeared = !endVisible && this.prevEndVisible;
    const screenChanged = prevScreen !== null && prevScreen !== screen;
    const screenToTitle = screenChanged && screen === 'title';
    const screenToPlaying = screenChanged && screen === 'playing';

    if (prevModal === 'pause' && activeModal === 'settings') {
      this.settingsFromPause = true;
    } else if (activeModal === null) {
      this.settingsFromPause = false;
    } else if (prevModal === null) {
      this.settingsFromPause = false;
    }

    this.activeModal = activeModal;
    this.endVisibleNow = endVisible;
    this.syncBackgroundInert(activeModal !== null, endVisible);
    this.prevModal = activeModal;
    this.prevEndVisible = endVisible;
    this.prevScreen = screen;

    if (modalOpened && activeModal !== null) {
      if (prevModal === null) this.focusReturn = this.restoreCandidate(previousFocus);
      this.focusModal(activeModal);
    } else if (screenToTitle && activeModal === null) {
      this.focusReturn = null;
      this.focusTitlePrimary();
    } else if (modalClosed) {
      if (endVisible) {
        this.focusReturn = null;
        this.focusEndPrimary();
      } else {
        this.restoreFocus();
      }
    } else if (endAppeared && activeModal === null) {
      this.focusEndPrimary();
    } else if (endDisappeared) {
      const active = this.activeElement();
      if (active && this.endOverlay.contains(active)) active.blur?.();
    } else if (screenToPlaying && activeModal === null) {
      const active = this.activeElement();
      if (active && (this.titleScreen.contains(active) || this.endOverlay.contains(active))) {
        active.blur?.();
      }
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.focusReturn = null;
    this.el.removeEventListener('click', this.onRootClick);
    this.el.removeEventListener('mousedown', this.onRootMouseDown);
    this.modalLayer.removeEventListener('click', this.onModalClick);
    this.modalLayer.removeEventListener('input', this.onSettingsInput);
    this.modalLayer.removeEventListener('change', this.onSettingsChange);
    document.removeEventListener('keydown', this.onDocumentKeydown, true);
    document.removeEventListener('focusin', this.onDocumentFocusIn, true);
    this.syncBackgroundInert(false, false);
  }

  /* ------------------------------------------------------------------ */
  /* DOM sync helpers                                                    */
  /* ------------------------------------------------------------------ */

  private syncSettings(settings: Partial<Settings> | undefined | null): void {
    const s = settings ?? {};
    const rawVolume =
      typeof s.volume === 'number' && Number.isFinite(s.volume) ? s.volume : DEFAULT_SETTINGS.volume;
    const volume = clamp(rawVolume, 0, 1);
    const pctText = String(Math.round(volume * 100));

    // Never clobber the slider while the user is interacting with it.
    if (document.activeElement !== this.volumeEl && this.volumeEl.value !== pctText) {
      this.volumeEl.value = pctText;
    }
    setText(this.volumeValueEl, pctText);

    this.syncChecked(this.mutedEl, boolValue(s.muted, DEFAULT_SETTINGS.muted));
    this.syncChecked(this.grainEl, boolValue(s.grain, DEFAULT_SETTINGS.grain));
    this.syncChecked(this.shakeEl, boolValue(s.shake, DEFAULT_SETTINGS.shake));
    this.syncChecked(
      this.reducedMotionEl,
      boolValue(s.reducedMotion, DEFAULT_SETTINGS.reducedMotion),
    );
  }

  private syncChecked(el: HTMLInputElement, checked: boolean): void {
    if (el.checked !== checked) el.checked = checked;
  }

  private syncEnd(state: Readonly<GameState>, ui: Readonly<UiState>, result: EndResult): void {
    const isVictory = result === 'victory';
    const copy = END_COPY[result];

    setAttr(this.endOverlay, 'data-result', result);
    setClass(this.endOverlay, 'is-victory', isVictory);
    setClass(this.endOverlay, 'is-defeat', !isVictory);
    setClass(this.endActions, 'is-victory', isVictory);
    setClass(this.endActions, 'is-defeat', !isVictory);

    const stats = state.stats as Partial<RunStats> | undefined;
    let wave = Math.max(0, Math.trunc(finiteNumber(state.wave, 0)));
    if (wave === 0) wave = Math.max(0, Math.trunc(finiteNumber(state.waveRuntime?.wave, 0)));
    const kills = finiteNumber(stats?.kills, 0);
    const scrap = finiteNumber(stats?.scrapEarned, 0);
    const barricadesLost = finiteNumber(stats?.barricadesLost, 0);
    const breaches = finiteNumber(stats?.enemiesBreached, 0);
    const totalTime = finiteNumber(state.totalTime, 0);
    const timePlayed = finiteNumber(stats?.timePlayed, 0);
    const seconds = totalTime > 0 ? totalTime : timePlayed;
    const meta = ui.meta as Partial<MetaData> | undefined;
    const bestWave = Math.round(finiteNumber(meta?.bestWave, 0));

    setText(this.endEyebrow, `${copy.eyebrow} // WAVE ${wave}`);
    setText(this.endTitle, copy.title);
    setText(this.endSubtitle, copy.subtitle);
    setText(
      this.endNote,
      bestWave > 0 ? `${copy.note} · 최고 기록 ${formatBestWave(bestWave)}` : copy.note,
    );
    setText(this.endWave, formatInt(wave));
    setText(this.endKills, formatInt(kills));
    setText(this.endScrap, formatInt(scrap));
    setText(this.endTime, formatDuration(seconds));
    setText(this.endBarricades, formatInt(barricadesLost));
    setText(this.endBreaches, formatInt(breaches));
    setHidden(this.endContinueBtn, !isVictory);
    setHidden(this.endRestartBtn, isVictory);
  }

  /* ------------------------------------------------------------------ */
  /* Click handling                                                      */
  /* ------------------------------------------------------------------ */

  private readonly onRootClick = (ev: MouseEvent): void => {
    if (this.destroyed) return;
    const target = ev.target as Element | null;
    if (!target || typeof target.closest !== 'function') return;
    const btn = target.closest<HTMLElement>('[data-action]');
    if (!btn || btn.tagName !== 'BUTTON') return;
    if (!this.el.contains(btn) || this.modalLayer.contains(btn)) return;

    switch (btn.getAttribute('data-action')) {
      case 'continue':
        this.emit({ type: 'continue' });
        break;
      case 'new-game':
        this.emit({ type: 'newGame' });
        break;
      case 'settings':
        this.emit({ type: 'openModal', modal: 'settings' });
        break;
      case 'help':
        this.emit({ type: 'openModal', modal: 'help' });
        break;
      case 'dismiss-tutorial':
        this.emit({ type: 'dismissTutorial' });
        break;
      case 'continue-endless':
        this.emit({ type: 'continueEndless' });
        break;
      case 'restart-run':
        this.emit({ type: 'restartRun' });
        break;
      case 'to-title':
        this.emit({ type: 'toTitle' });
        break;
      default:
        break;
    }
  };

  private readonly onModalClick = (ev: MouseEvent): void => {
    if (this.destroyed) return;
    const target = ev.target as Element | null;
    if (!target || typeof target.closest !== 'function') return;

    const btn = target.closest<HTMLElement>('[data-action]');
    if (btn && btn.tagName === 'BUTTON' && this.modalLayer.contains(btn)) {
      this.handleModalAction(btn.getAttribute('data-action') ?? '');
      return;
    }

    if (this.activeModal === null) return;
    const backdrop = target.closest<HTMLElement>('[data-backdrop]');
    if (backdrop && this.modalLayer.contains(backdrop)) {
      this.requestClose();
    }
  };

  private handleModalAction(action: string): void {
    switch (action) {
      case 'close-modal':
        this.requestClose();
        break;
      case 'open-confirm-new':
        this.emit({ type: 'openModal', modal: 'confirmNew' });
        break;
      case 'settings':
        this.emit({ type: 'openModal', modal: 'settings' });
        break;
      case 'open-confirm-quit':
        this.emit({ type: 'openModal', modal: 'confirmQuit' });
        break;
      case 'confirm-new-game':
        this.emit({ type: 'confirmNewGame' });
        break;
      case 'to-title':
        this.emit({ type: 'toTitle' });
        break;
      default:
        break;
    }
  }

  /** Close button / backdrop: settings opened from pause returns to pause. */
  private requestClose(): void {
    if (this.activeModal === 'settings' && this.settingsFromPause) {
      this.emit({ type: 'openModal', modal: 'pause' });
    } else {
      this.emit({ type: 'closeModal' });
    }
  }

  /* ------------------------------------------------------------------ */
  /* Settings inputs                                                     */
  /* ------------------------------------------------------------------ */

  private readonly onSettingsInput = (ev: Event): void => {
    if (this.destroyed) return;
    const target = ev.target as HTMLInputElement | null;
    if (!target || target.tagName !== 'INPUT') return;
    if (target.type !== 'range' || target.dataset.setting !== 'volume') return;

    const volume = clamp(Number(target.value) / 100, 0, 1);
    setText(this.volumeValueEl, String(Math.round(volume * 100)));
    this.emit({ type: 'updateSetting', patch: { volume } });
  };

  private readonly onSettingsChange = (ev: Event): void => {
    if (this.destroyed) return;
    const target = ev.target as HTMLInputElement | null;
    if (!target || target.tagName !== 'INPUT' || target.type !== 'checkbox') return;

    const checked = Boolean(target.checked);
    switch (target.dataset.setting) {
      case 'muted':
        this.emit({ type: 'updateSetting', patch: { muted: checked } });
        break;
      case 'grain':
        this.emit({ type: 'updateSetting', patch: { grain: checked } });
        break;
      case 'shake':
        this.emit({ type: 'updateSetting', patch: { shake: checked } });
        break;
      case 'reducedMotion':
        this.emit({ type: 'updateSetting', patch: { reducedMotion: checked } });
        break;
      default:
        break;
    }
  };

  /* ------------------------------------------------------------------ */
  /* Focus management                                                    */
  /* ------------------------------------------------------------------ */

  private activeElement(): HTMLElement | null {
    const active = document.activeElement;
    return active instanceof HTMLElement ? active : null;
  }

  private restoreCandidate(el: HTMLElement | null): HTMLElement | null {
    if (!el) return null;
    if (el === document.body || el === document.documentElement) return null;
    return el;
  }

  private blurActive(): void {
    const active = this.activeElement();
    if (active && typeof active.blur === 'function') active.blur();
  }

  private isRestorable(el: HTMLElement | null): el is HTMLElement {
    if (!el || !el.isConnected) return false;
    if (el.hidden) return false;
    if (el.closest('[hidden]')) return false;
    return typeof el.focus === 'function';
  }

  private restoreFocus(): void {
    const target = this.focusReturn;
    this.focusReturn = null;
    if (this.isRestorable(target)) {
      target.focus();
      if (document.activeElement === target) return;
    }
    this.blurActive();
  }

  private focusableIn(root: HTMLElement): HTMLElement[] {
    const nodes = root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
    const out: HTMLElement[] = [];
    nodes.forEach((node) => {
      if (node.hidden) return;
      if (node.closest('[hidden]')) return;
      if (node.getAttribute('aria-hidden') === 'true') return;
      if (node.hasAttribute('disabled')) return;
      if (node.tabIndex < 0) return;
      out.push(node);
    });
    return out;
  }

  private focusModal(modal: ModalKey): void {
    const dialog = this.modalEls[modal];
    if (!dialog || dialog.hidden) return;
    const items = this.focusableIn(dialog);
    if (items.length > 0) {
      items[0]?.focus();
      return;
    }
    this.focusDialogContainer(dialog);
  }

  /** Moves focus onto the dialog container itself (tabindex="-1") as a safe anchor. */
  private focusDialogContainer(dialog: HTMLElement): void {
    if (!dialog.hasAttribute('tabindex')) dialog.setAttribute('tabindex', '-1');
    dialog.focus({ preventScroll: true });
  }

  private focusDialogFallback(dialog: HTMLElement): void {
    const items = this.focusableIn(dialog);
    if (items.length > 0) {
      items[0]?.focus();
      return;
    }
    this.focusDialogContainer(dialog);
  }

  private focusTitlePrimary(): void {
    if (this.titleScreen.hidden) return;
    const target = !this.titleContinueBtn.hidden ? this.titleContinueBtn : this.titleNewBtn;
    target.focus();
  }

  private focusEndPrimary(): void {
    if (this.endOverlay.hidden) return;
    const target = !this.endContinueBtn.hidden
      ? this.endContinueBtn
      : !this.endRestartBtn.hidden
        ? this.endRestartBtn
        : this.endTitleBtn;
    target.focus();
  }

  /** Active aria-modal dialog (modal takes precedence over the end overlay). */
  private activeDialog(): HTMLElement | null {
    if (this.activeModal !== null) return this.modalEls[this.activeModal] ?? null;
    if (this.endVisibleNow) return this.endOverlay;
    return null;
  }

  private setInert(el: HTMLElement | null, value: boolean): void {
    if (!el) return;
    if (el.inert !== value) el.inert = value;
  }

  /**
   * Background layers become inert while a modal or the victory/defeat overlay is open,
   * so focus, pointer activation and assistive tech cannot reach the HUD/title behind it.
   */
  private syncBackgroundInert(modalOpen: boolean, endOpen: boolean): void {
    const flag = `${modalOpen ? 1 : 0}${endOpen ? 1 : 0}`;
    if (flag === this.inertFlags) return;
    this.inertFlags = flag;
    if (!this.hudLayer) {
      const shell = this.el.closest('.ui-shell');
      this.hudLayer =
        (shell ? shell.querySelector<HTMLElement>('#hud-layer') : null) ??
        document.getElementById('hud-layer');
    }
    const dialogOpen = modalOpen || endOpen;
    this.setInert(this.hudLayer, dialogOpen);
    this.setInert(this.titleScreen, dialogOpen);
    this.setInert(this.tutorialPanel, dialogOpen);
    // The end overlay itself is the active dialog when no modal is open; a modal makes it inert.
    this.setInert(this.endOverlay, modalOpen);
  }

  /**
   * Clicking non-focusable dialog content (titles, paragraphs, padding) must not drop
   * focus to BODY. Keep focus anchored on the dialog container instead.
   */
  private readonly onRootMouseDown = (ev: MouseEvent): void => {
    if (this.destroyed || ev.button !== 0) return;
    const dialog = this.activeDialog();
    if (!dialog) return;
    const target = ev.target as Element | null;
    if (!target || typeof target.closest !== 'function') return;
    if (!dialog.contains(target)) return;
    const interactive = target.closest(DIALOG_INTERACTIVE_SELECTOR);
    if (interactive && dialog.contains(interactive)) return;
    const rect = dialog.getBoundingClientRect();
    const onScrollbar =
      ev.clientX >= rect.left + dialog.clientWidth || ev.clientY >= rect.top + dialog.clientHeight;
    if (onScrollbar) return;
    ev.preventDefault();
    this.focusDialogContainer(dialog);
  };

  private readonly onDocumentKeydown = (ev: KeyboardEvent): void => {
    if (this.destroyed) return;
    const dialog = this.activeDialog();
    if (!dialog) return;
    const active = this.activeElement();
    if (ev.key !== 'Tab') {
      // Enter/Space on the focused dialog container (not a control) must not reach
      // global gameplay hotkeys such as Enter = start wave / Space = pause.
      if ((ev.key === 'Enter' || ev.key === ' ' || ev.key === 'Spacebar') && active === dialog) {
        ev.preventDefault();
        ev.stopPropagation();
      }
      return;
    }
    const items = this.focusableIn(dialog);
    const index = active ? items.indexOf(active) : -1;
    const plan = planTabTrap(items.length, index, ev.shiftKey);
    if (plan.preventDefault) ev.preventDefault();
    if (plan.focusIndex !== null) {
      const next = items[plan.focusIndex];
      if (next) next.focus();
      else this.focusDialogContainer(dialog);
      return;
    }
    if (items.length === 0) this.focusDialogContainer(dialog);
  };

  private readonly onDocumentFocusIn = (ev: FocusEvent): void => {
    if (this.destroyed) return;
    const dialog = this.activeDialog();
    if (!dialog) return;
    const target = ev.target as Node | null;
    if (target && (target === dialog || dialog.contains(target))) return;
    const active = this.activeElement();
    if (active && (active === dialog || dialog.contains(active))) return;
    this.focusDialogFallback(dialog);
  };

  private emit(action: UIAction): void {
    if (!this.destroyed) this.onAction(action);
  }
}
