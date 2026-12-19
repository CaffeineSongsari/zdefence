import '../styles.css';
import './concept-base.css';
import './concept-overlays.css';
import './concept-hud.css';
import type { GameEvent, GameState } from '../game/types';
import { Dock } from './dock';
import { Feedback, type ToastTone } from './feedback';
import { createFeedFrame, createFeedFx } from './frame';
import { Overlays } from './overlays';
import { Telemetry } from './telemetry';
import { TopBar } from './topbar';
import type { UIAction, UiState } from './types';

export interface HudCallbacks {
  onAction(action: UIAction): void;
}

/**
 * DOM HUD mounted into `#ui-root`.
 *
 * The skeleton is built once in the constructor; `update(state, ui)` is safe to
 * call every frame and only touches the DOM when a displayed value/state changed.
 */
export class Hud {
  private readonly root: HTMLElement;
  private readonly shell: HTMLElement;
  private readonly hudLayer: HTMLElement;
  private readonly topbar: TopBar;
  private readonly dock: Dock;
  private readonly overlays: Overlays;
  private readonly feedback: Feedback;
  private readonly telemetry: Telemetry;
  private readonly feedFx: HTMLElement;
  private readonly feedFrame: HTMLElement;
  private lastScreen: string | null = null;
  private lastPhase: string | null = null;
  private lastReduced: string | null = null;
  private lastGrain: string | null = null;
  private destroyed = false;

  constructor(root: HTMLElement, callbacks: HudCallbacks) {
    this.root = root;
    const onAction = (action: UIAction): void => {
      if (!this.destroyed) callbacks.onAction(action);
    };

    this.feedback = new Feedback();
    this.telemetry = new Telemetry();
    this.feedFx = createFeedFx();
    this.feedFrame = createFeedFrame();
    this.shell = document.createElement('div');
    this.shell.className = 'ui-shell';

    this.topbar = new TopBar(onAction);
    this.dock = new Dock(onAction, (message, tone) => this.feedback.showToast(message, tone));

    this.overlays = new Overlays(onAction);

    this.hudLayer = document.createElement('div');
    this.hudLayer.id = 'hud-layer';
    this.hudLayer.className = 'hud-layer';
    this.hudLayer.hidden = true;
    this.hudLayer.append(this.topbar.el, this.dock.el);

    this.shell.append(
      this.feedFx,
      this.overlays.el,
      this.telemetry.el,
      this.hudLayer,
      this.feedFrame,
      this.feedback.waveBanner,
      this.feedback.alertBanner,
      this.feedback.toastStack,
    );

    root.replaceChildren(this.shell);
  }

  update(state: Readonly<GameState>, ui: Readonly<UiState>): void {
    if (this.destroyed) return;

    const screen = ui.screen === 'playing' ? 'playing' : 'title';
    const phase = state.phase;
    const phaseStr = phase === 'prep' || phase === 'combat' || phase === 'victory' || phase === 'defeat'
      ? phase
      : 'prep';
    const reduced = Boolean(ui.settings?.reducedMotion) ? 'true' : 'false';
    const grain = Boolean(ui.settings?.grain ?? true) ? 'true' : 'false';

    if (this.lastScreen !== screen) {
      this.shell.dataset.screen = screen;
      this.hudLayer.hidden = screen !== 'playing';
      this.lastScreen = screen;
      // Leaving play (title/new run) should not keep stale banners or toasts on screen.
      if (screen === 'title') this.feedback.clear();
    }
    if (this.lastPhase !== phaseStr) {
      if (phaseStr === 'prep' && (this.lastPhase === 'victory' || this.lastPhase === 'defeat')) {
        this.feedback.clear();
      }
      this.shell.dataset.phase = phaseStr;
      this.lastPhase = phaseStr;
    }
    if (this.lastReduced !== reduced) {
      this.shell.dataset.reducedMotion = reduced;
      this.lastReduced = reduced;
    }
    if (this.lastGrain !== grain) {
      this.shell.dataset.grain = grain;
      this.lastGrain = grain;
    }

    this.topbar.update(state, ui);
    this.dock.update(state, ui);
    this.overlays.update(state, ui);
    this.telemetry.update(state, ui);
  }

  handleEvents(events: readonly GameEvent[]): void {
    if (this.destroyed || !events || events.length === 0) return;
    this.feedback.handleEvents(events);
  }

  showToast(message: string, tone: 'info' | 'error' | 'success' = 'info'): void {
    if (this.destroyed) return;
    this.feedback.showToast(message, tone as ToastTone);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.topbar.destroy();
    this.dock.destroy();
    this.overlays.destroy();
    this.feedback.destroy();
    this.telemetry.destroy();
    this.shell.remove();
    if (this.root.childElementCount === 0) this.root.replaceChildren();
  }
}
