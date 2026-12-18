import { BARRICADE_TIERS, BASE_UPGRADES } from '../game/config';
import type { GameEvent } from '../game/types';
import { must, setAttr, setClass, setText } from './dom';
import { formatWaveNumber } from './format';

export type ToastTone = 'info' | 'error' | 'success';

export interface BannerOptions {
  kicker: string;
  title: string;
  sub?: string;
  tone?: 'info' | 'danger' | 'success';
  durationMs?: number;
}

type BannerTone = 'info' | 'danger' | 'success';
type AlertTone = 'danger' | 'warning';

const WAVE_BANNER_MS = 3200;
const ALERT_BANNER_MS = 2400;
const TOAST_MS = 2800;
const TOAST_LEAVE_MS = 2600;
const MAX_TOASTS = 4;

const BANNER_TONES: readonly BannerTone[] = ['info', 'danger', 'success'];
const ALERT_TONES: readonly AlertTone[] = ['danger', 'warning'];
const TOAST_TONES: readonly ToastTone[] = ['info', 'error', 'success'];

const TOAST_SKELETON =
  '<span class="toast__mark" aria-hidden="true"></span><span class="toast__text"></span>';

interface ToastEntry {
  el: HTMLDivElement;
  message: string;
  tone: ToastTone;
  leaveTimer: number | null;
  removeTimer: number | null;
}

interface PendingToast {
  message: string;
  tone: ToastTone;
}

function createRoot(
  id: string,
  className: string,
  attrs: Record<string, string>,
  html: string,
): HTMLDivElement {
  const el = document.createElement('div');
  el.id = id;
  el.className = className;
  for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, value);
  el.innerHTML = html;
  return el;
}

function finiteNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function textValue(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/**
 * Owns transient feedback layers: wave banner, alert banner and toast stack.
 *
 * The three root elements are created detached; `Hud` appends them into the
 * `.ui-shell` once. Every piece of dynamic text is written with `textContent`.
 */
export class Feedback {
  readonly waveBanner: HTMLElement;
  readonly alertBanner: HTMLElement;
  readonly toastStack: HTMLElement;

  private readonly waveKicker: HTMLElement;
  private readonly waveTitle: HTMLElement;
  private readonly waveSub: HTMLElement;
  private readonly alertText: HTMLElement;

  private readonly toasts: ToastEntry[] = [];
  private waveTimer: number | null = null;
  private waveToken = 0;
  private alertTimer: number | null = null;
  private alertToken = 0;
  private destroyed = false;

  constructor() {
    this.waveBanner = createRoot(
      'wave-banner',
      'wave-banner',
      { 'aria-live': 'polite', 'data-tone': 'info' },
      '<span id="wave-banner-kicker" class="micro-label wave-banner__kicker"></span>' +
        '<strong id="wave-banner-title" class="wave-banner__title"></strong>' +
        '<span id="wave-banner-sub" class="wave-banner__sub"></span>',
    );

    this.alertBanner = createRoot(
      'alert-banner',
      'alert-banner',
      { role: 'alert', 'data-tone': 'danger' },
      '<span class="alert-banner__mark">!</span>' +
        '<span id="alert-banner-text" class="alert-banner__text"></span>',
    );

    this.toastStack = createRoot('toast-stack', 'toast-stack', {
      role: 'status',
      'aria-live': 'polite',
    }, '');

    this.waveKicker = must(this.waveBanner, '#wave-banner-kicker');
    this.waveTitle = must(this.waveBanner, '#wave-banner-title');
    this.waveSub = must(this.waveBanner, '#wave-banner-sub');
    this.alertText = must(this.alertBanner, '#alert-banner-text');
  }

  /* ------------------------------------------------------------------ */
  /* Events                                                              */
  /* ------------------------------------------------------------------ */

  handleEvents(events: readonly GameEvent[]): void {
    if (this.destroyed || !Array.isArray(events) || events.length === 0) return;

    // A victory/defeat in this batch takes over via the phase-driven end overlay.
    let hasEnd = false;
    for (const raw of events) {
      if (!raw || typeof raw !== 'object') continue;
      const type = (raw as { type?: unknown }).type;
      if (type === 'victory' || type === 'defeat') {
        hasEnd = true;
        break;
      }
    }

    let banner: BannerOptions | null = null;
    let breachSum = 0;
    let hasBreach = false;
    let bossPhase = 0;
    let hasBroken = false;
    const pendingToasts: PendingToast[] = [];

    for (const raw of events) {
      if (!raw || typeof raw !== 'object') continue;
      const ev = raw as Record<string, unknown>;
      switch (ev.type) {
        case 'waveStart': {
          const wave = Math.max(0, Math.trunc(finiteNumber(ev.wave)));
          const total = Math.max(0, Math.trunc(finiteNumber(ev.total)));
          const isBoss = Boolean(ev.isBoss);
          const name = textValue(ev.name).trim();
          banner = {
            kicker: `WAVE ${formatWaveNumber(wave)}`,
            title: name || `웨이브 ${wave}`,
            sub: `${total}개체 출현${isBoss ? ' · 거대체 출현' : ''}`,
            tone: isBoss ? 'danger' : 'info',
          };
          break;
        }
        case 'waveClear': {
          if (hasEnd) break;
          const wave = Math.max(0, Math.trunc(finiteNumber(ev.wave)));
          const reward = finiteNumber(ev.reward);
          const nextWave = finiteNumber(ev.nextWave, Number.NaN);
          const nextPart = Number.isFinite(nextWave) ? ` · 다음 웨이브 ${nextWave}` : '';
          banner = {
            kicker: `WAVE ${formatWaveNumber(wave)} CLEAR`,
            title: `웨이브 ${wave} 정리 완료`,
            sub: `보상 +${reward} 잔해${nextPart} · 바리게이트 20% 자동 회복`,
            tone: 'success',
          };
          break;
        }
        case 'victory':
        case 'defeat':
          // Phase-driven end overlay handles these.
          break;
        case 'enemyBreached': {
          hasBreach = true;
          breachSum += finiteNumber(ev.damage);
          break;
        }
        case 'bossPhase': {
          const phase = finiteNumber(ev.phase);
          if (phase === 3) bossPhase = 3;
          else if (phase === 2 && bossPhase < 2) bossPhase = 2;
          break;
        }
        case 'barricadeBroken': {
          if (hasBroken) break;
          hasBroken = true;
          const tier = finiteNumber(ev.tier);
          const def = (BARRICADE_TIERS as Partial<Record<number, { name: string }>>)[tier];
          pendingToasts.push({
            message: `바리게이트 파괴됨 (${def?.name ?? '바리게이트'})`,
            tone: 'error',
          });
          break;
        }
        case 'abilityFlare':
          pendingToasts.push({
            message: '섬광탄 발동 — 범위 내 감염자 기절',
            tone: 'info',
          });
          break;
        case 'abilityOverdrive':
          pendingToasts.push({
            message: '집중 포화 발동 — 6초간 연사 +40%',
            tone: 'success',
          });
          break;
        case 'baseUpgraded': {
          const track = textValue(ev.track);
          const def = (BASE_UPGRADES as Partial<Record<string, { label?: string }>>)[track];
          if (!def?.label) break;
          const level = finiteNumber(ev.level);
          pendingToasts.push({
            message: `${def.label} Lv${level} 강화 완료`,
            tone: 'success',
          });
          break;
        }
        case 'repairAll': {
          const cost = finiteNumber(ev.cost);
          if (cost > 0) {
            pendingToasts.push({
              message: `전체 보수 완료 — ${cost} 잔해`,
              tone: 'success',
            });
          }
          break;
        }
        default:
          // Ignore unknown / non-feedback events defensively.
          break;
      }
    }

    if (banner) this.showBanner(banner);

    const breachText = hasBreach && breachSum > 0 ? `기지 침입! 방호선 -${breachSum}` : '';
    const bossText = bossPhase === 3
      ? '거대체 3단계 — 사족 돌진'
      : bossPhase === 2
        ? '거대체 2단계 — 광기 돌입'
        : '';
    if (breachText && bossText) {
      this.showAlert(`${bossText} · ${breachText}`, 'danger');
    } else if (breachText) {
      this.showAlert(breachText, 'danger');
    } else if (bossText) {
      this.showAlert(bossText, 'danger');
    }

    for (const toast of pendingToasts) {
      this.showToast(toast.message, toast.tone);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Public feedback API                                                 */
  /* ------------------------------------------------------------------ */

  showToast(message: string, tone: ToastTone = 'info'): void {
    if (this.destroyed) return;
    const text = textValue(message).trim();
    if (!text) return;

    const safeTone: ToastTone = TOAST_TONES.includes(tone) ? tone : 'info';
    if (this.toasts.some((entry) => entry.message === text && entry.tone === safeTone)) return;

    while (this.toasts.length >= MAX_TOASTS) {
      const oldest = this.toasts[0];
      if (!oldest) break;
      this.removeToast(oldest);
    }

    const el = document.createElement('div');
    el.className = `toast toast--${safeTone}`;
    el.setAttribute('data-tone', safeTone);
    el.innerHTML = TOAST_SKELETON;
    setText(must(el, '.toast__text'), text);

    const entry: ToastEntry = {
      el,
      message: text,
      tone: safeTone,
      leaveTimer: null,
      removeTimer: null,
    };
    this.toasts.push(entry);
    this.toastStack.append(el);

    entry.leaveTimer = window.setTimeout(() => {
      entry.leaveTimer = null;
      if (this.destroyed) return;
      setClass(entry.el, 'is-leaving', true);
    }, TOAST_LEAVE_MS);
    entry.removeTimer = window.setTimeout(() => {
      entry.removeTimer = null;
      this.removeToast(entry);
    }, TOAST_MS);
  }

  showBanner(options: BannerOptions): void {
    if (this.destroyed || !options || typeof options !== 'object') return;

    const tone: BannerTone = BANNER_TONES.includes(options.tone as BannerTone)
      ? (options.tone as BannerTone)
      : 'info';
    const duration = finiteNumber(options.durationMs, WAVE_BANNER_MS);
    const ms = duration > 0 ? duration : WAVE_BANNER_MS;

    setText(this.waveKicker, textValue(options.kicker));
    setText(this.waveTitle, textValue(options.title));
    setText(this.waveSub, textValue(options.sub));
    setAttr(this.waveBanner, 'data-tone', tone);
    setClass(this.waveBanner, 'is-visible', true);

    const token = ++this.waveToken;
    this.cancelWaveTimer();
    this.waveTimer = window.setTimeout(() => {
      if (this.waveToken !== token) return;
      this.waveTimer = null;
      setClass(this.waveBanner, 'is-visible', false);
    }, ms);
  }

  showAlert(message: string, tone: 'danger' | 'warning' = 'danger', durationMs?: number): void {
    if (this.destroyed) return;
    const text = textValue(message).trim();
    if (!text) return;

    const safeTone: AlertTone = ALERT_TONES.includes(tone) ? tone : 'danger';
    const candidate = finiteNumber(durationMs, ALERT_BANNER_MS);
    const ms = candidate > 0 ? candidate : ALERT_BANNER_MS;

    setText(this.alertText, text);
    setAttr(this.alertBanner, 'data-tone', safeTone);
    setClass(this.alertBanner, 'is-visible', true);

    const token = ++this.alertToken;
    this.cancelAlertTimer();
    this.alertTimer = window.setTimeout(() => {
      if (this.alertToken !== token) return;
      this.alertTimer = null;
      setClass(this.alertBanner, 'is-visible', false);
    }, ms);
  }

  /** Hide banners, cancel their timers and drop every visible toast. */
  clear(): void {
    this.waveToken += 1;
    this.alertToken += 1;
    this.cancelWaveTimer();
    this.cancelAlertTimer();
    setClass(this.waveBanner, 'is-visible', false);
    setClass(this.alertBanner, 'is-visible', false);
    for (const entry of [...this.toasts]) this.removeToast(entry);
    this.toasts.length = 0;
  }

  /** Cancel every timer and detach from any pending work. */
  destroy(): void {
    if (this.destroyed) return;
    this.clear();
    this.destroyed = true;
    this.toasts.length = 0;
  }

  /* ------------------------------------------------------------------ */
  /* Internals                                                           */
  /* ------------------------------------------------------------------ */

  private cancelWaveTimer(): void {
    if (this.waveTimer !== null) {
      window.clearTimeout(this.waveTimer);
      this.waveTimer = null;
    }
  }

  private cancelAlertTimer(): void {
    if (this.alertTimer !== null) {
      window.clearTimeout(this.alertTimer);
      this.alertTimer = null;
    }
  }

  private removeToast(entry: ToastEntry): void {
    const index = this.toasts.indexOf(entry);
    if (index !== -1) this.toasts.splice(index, 1);
    if (entry.leaveTimer !== null) {
      window.clearTimeout(entry.leaveTimer);
      entry.leaveTimer = null;
    }
    if (entry.removeTimer !== null) {
      window.clearTimeout(entry.removeTimer);
      entry.removeTimer = null;
    }
    entry.el.remove();
  }
}
