/**
 * 잔열: AFTERHEAT — application shell (통합/QA팀).
 *
 * Connects the simulation (`Game`), renderer (`GameRenderer`), DOM HUD (`Hud`),
 * procedural audio (`AudioEngine`) and persistence (`save.ts`).
 *
 * Frame pipeline (see docs/CONTRACTS.md 7):
 *   rAF -> clamp dt <= 0.05 -> fixed 1/60 steps * speed while playing/unpaused/no modal
 *       -> drainEvents() exactly once
 *       -> renderer.handleEvents -> audio.handleEvents -> hud.handleEvents
 *       -> transition side effects (meta / saves / wave cleanup)
 *       -> audio.update -> hud.update -> renderer.render
 */
import { AudioEngine } from './audio/audio';
import { Game } from './game/game';
import { getTileKind } from './game/map';
import {
  clearRunSave,
  loadMeta,
  loadRunSave,
  loadSettings,
  writeMeta,
  writeRunSave,
  writeSettings,
} from './game/save';
import type {
  CellCoord,
  GameEvent,
  GamePhase,
  GameState,
  MetaData,
  RenderOverlay,
  RunSaveV1,
  ToolId,
  Vec2,
} from './game/types';
import {
  FLARE_INVALID_TARGET_MESSAGE,
  isFlareTargetInBounds,
  planAbilitySelect,
  selectionAfterResult,
  toolLockReason,
  toolLockToast,
  tryPlaceTool,
  tryRepairAll,
  trySellSelected,
  tryStartWave,
  tryUpgradeBase,
  tryUpgradeSelected,
  tryUseAbility,
} from './integration/actions';
import { isEndPhase, shouldBlockAction } from './integration/actionGuard';
import {
  isHotkeyAllowedWhilePaused,
  isInputBlocked,
  mapHotkey,
  planEscape,
  shouldIgnoreCanvasInput,
  shouldYieldHotkeyToTarget,
} from './integration/input';
import { GestureUnlocker } from './integration/unlock';
import {
  closeModal,
  dismissModals,
  openModal,
  type ModalState,
} from './integration/modal';
import {
  OverlayModel,
  nextToolSelection,
  pruneSelection,
  type OverlaySelection,
} from './integration/overlay';
import {
  coreRatio,
  createDefaultUi,
  effectsFromSettings,
  isBossActive,
  killsDeltaSince,
  mergeSettings,
  metaAfterDefeat,
  metaAfterVictory,
  metaAfterWaveClear,
  withTutorialSeen,
} from './integration/state';
import { GameRenderer } from './render/renderer';
import { Hud } from './ui/hud';
import type { UIAction, UiState } from './ui/types';

const FIXED_STEP = 1 / 60;
const MAX_FRAME_DT = 0.05;
const MAX_STEPS_PER_FRAME = 8;
const MAX_ACCUMULATOR = 0.25;

/** Deep snapshot for the read-only debug API (mutating it never touches live state). */
function cloneSnapshot<T>(value: T): T {
  try {
    return JSON.parse(JSON.stringify(value)) as T;
  } catch {
    return value;
  }
}

type Screen = UiState['screen'];

export interface AfterheatDebugApi {
  getState(): GameState;
  getUi(): UiState;
  getOverlay(): RenderOverlay | null;
  getScreen(): Screen;
  getValidCells(tool: ToolId): CellCoord[];
  findCellClient(cell: CellCoord): { x: number; y: number } | null;
  skipCombatWave(): boolean;
  setBaseHp(hp: number): boolean;
  setPrepWave(wave: number): boolean;
  getSave(): RunSaveV1 | null;
}

export class App {
  private readonly canvas: HTMLCanvasElement;
  private readonly uiRoot: HTMLElement;
  private readonly renderer: GameRenderer;
  private readonly hud: Hud;
  private readonly audio: AudioEngine;
  private readonly overlayModel: OverlayModel;

  /** Active run while playing; a fresh preview instance while on the title. */
  private game: Game;
  private ui: UiState;
  private modalState: ModalState = { modal: null, returnModal: null, paused: false };

  private hoverCell: CellCoord | null = null;
  private pointerWorld: Vec2 | null = null;
  /** Last overlay handed to the renderer (read-only snapshot exposed to the E2E debug hook). */
  private lastOverlay: RenderOverlay | null = null;
  private accumulator = 0;
  private lastFrame = 0;
  private rafId = 0;
  private timeSec = 0;
  private running = false;
  private destroyed = false;
  /** One idempotent unlock call per settled gesture; retries until audio starts. */
  private readonly unlocker = new GestureUnlocker(() => this.audio.unlock());
  /** Run kills already folded into meta.totalKills. */
  private runKillsCounted = 0;

  constructor(canvas: HTMLCanvasElement, uiRoot: HTMLElement) {
    this.canvas = canvas;
    this.uiRoot = uiRoot;

    const settings = loadSettings();
    const meta = loadMeta();
    const hasSave = loadRunSave() !== null;
    this.ui = createDefaultUi(meta, settings, {
      screen: 'title',
      hasSave,
      tutorialVisible: false,
    });

    this.renderer = new GameRenderer(canvas);
    this.audio = new AudioEngine();
    this.audio.setSettings(this.ui.settings);
    this.hud = new Hud(uiRoot, { onAction: (action) => this.handleAction(action) });
    this.overlayModel = new OverlayModel(() => this.game);

    this.game = Game.newGame();
    this.renderer.reset(this.game.state);
    this.overlayModel.invalidate();
  }

  /* ------------------------------------------------------------------ */
  /* Lifecycle                                                           */
  /* ------------------------------------------------------------------ */

  start(): void {
    if (this.running || this.destroyed) return;
    this.running = true;

    this.canvas.addEventListener('pointerdown', this.onCanvasPointerDown);
    this.canvas.addEventListener('pointermove', this.onCanvasPointerMove);
    this.canvas.addEventListener('pointerleave', this.onCanvasPointerLeave);
    this.canvas.addEventListener('contextmenu', this.onCanvasContextMenu);
    window.addEventListener('keydown', this.onWindowKeyDown);
    window.addEventListener('pointerdown', this.onFirstPointerDown, true);

    this.lastFrame = performance.now();
    this.rafId = requestAnimationFrame(this.frame);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.running = false;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    this.canvas.removeEventListener('pointerdown', this.onCanvasPointerDown);
    this.canvas.removeEventListener('pointermove', this.onCanvasPointerMove);
    this.canvas.removeEventListener('pointerleave', this.onCanvasPointerLeave);
    this.canvas.removeEventListener('contextmenu', this.onCanvasContextMenu);
    window.removeEventListener('keydown', this.onWindowKeyDown);
    window.removeEventListener('pointerdown', this.onFirstPointerDown, true);
    try {
      this.hud.destroy();
    } catch {
      /* ignore */
    }
    try {
      this.renderer.dispose();
    } catch {
      /* ignore */
    }
    try {
      this.audio.dispose();
    } catch {
      /* ignore */
    }
  }

  /* ------------------------------------------------------------------ */
  /* Frame loop                                                          */
  /* ------------------------------------------------------------------ */

  private readonly frame = (timestamp: number): void => {
    if (!this.running || this.destroyed) return;
    this.rafId = requestAnimationFrame(this.frame);

    const now = Number.isFinite(timestamp) ? timestamp : performance.now();
    let dt = (now - this.lastFrame) / 1000;
    this.lastFrame = now;
    if (!Number.isFinite(dt) || dt < 0) dt = 0;
    if (dt > MAX_FRAME_DT) dt = MAX_FRAME_DT;
    this.timeSec += dt;

    this.tick(dt);
  };

  private tick(dt: number): void {
    const playing = this.ui.screen === 'playing';
    const modalOpen = this.modalState.modal !== null;
    const stopped = this.modalState.paused || modalOpen;

    /* Fixed-step simulation: only in combat while playing, unpaused, no modal. */
    if (playing && !stopped && this.game.state.phase === 'combat') {
      const speed = this.ui.speed === 2 ? 2 : 1;
      this.accumulator += dt * speed;
      let steps = 0;
      while (this.accumulator >= FIXED_STEP && steps < MAX_STEPS_PER_FRAME) {
        if (this.game.state.phase !== 'combat') break;
        this.game.update(FIXED_STEP);
        this.accumulator -= FIXED_STEP;
        steps += 1;
      }
      if (this.accumulator > MAX_ACCUMULATOR || this.game.state.phase !== 'combat') {
        this.accumulator = 0;
      }
    } else {
      this.accumulator = 0;
    }

    /* Events are drained exactly once per frame. */
    const events = this.game.drainEvents();
    if (events.length > 0) {
      this.renderer.handleEvents(events);
      this.audio.handleEvents(events);
      this.hud.handleEvents(events);
      this.overlayModel.invalidate();
      this.handleGameEvents(events);
    }

    this.pruneStaleSelection();
    this.updateAudio(dt);

    const overlay = this.buildOverlay();
    this.hud.update(this.game.state, this.ui);
    this.renderer.render(this.game.state, overlay, this.timeSec, dt);
  }

  private handleGameEvents(events: readonly GameEvent[]): void {
    const playing = this.ui.screen === 'playing';
    for (const ev of events) {
      if (!ev || typeof ev !== 'object') continue;
      switch (ev.type) {
        case 'waveStart': {
          if (!this.ui.meta.tutorialSeen) {
            this.ui.meta = withTutorialSeen(this.ui.meta);
            writeMeta(this.ui.meta);
          }
          this.ui.tutorialVisible = false;
          this.clearInteraction();
          this.accumulator = 0;
          break;
        }
        case 'waveClear': {
          if (!playing) break;
          if (this.game.state.phase === 'prep') {
            const delta = killsDeltaSince(this.game.state, this.runKillsCounted);
            this.runKillsCounted += delta;
            this.commitMeta(metaAfterWaveClear(this.ui.meta, ev.wave, delta));
            this.clearInteraction();
            this.accumulator = 0;
            this.autosave();
          }
          break;
        }
        case 'victory': {
          if (!playing) break;
          const delta = killsDeltaSince(this.game.state, this.runKillsCounted);
          this.runKillsCounted += delta;
          this.commitMeta(metaAfterVictory(this.ui.meta, ev.wave, delta));
          clearRunSave();
          this.ui.hasSave = false;
          if (this.modalState.paused || this.modalState.modal !== null) {
            this.applyModal(dismissModals());
          }
          this.clearInteraction();
          this.accumulator = 0;
          break;
        }
        case 'defeat': {
          if (!playing) break;
          const delta = killsDeltaSince(this.game.state, this.runKillsCounted);
          this.runKillsCounted += delta;
          this.commitMeta(metaAfterDefeat(this.ui.meta, ev.wave, delta));
          clearRunSave();
          this.ui.hasSave = false;
          if (this.modalState.paused || this.modalState.modal !== null) {
            this.applyModal(dismissModals());
          }
          this.clearInteraction();
          this.accumulator = 0;
          break;
        }
        default:
          break;
      }
    }
  }

  private updateAudio(dt: number): void {
    const st = this.game.state;
    const playing = this.ui.screen === 'playing';
    const phase: GamePhase = playing ? st.phase : 'prep';
    const ratio = playing ? coreRatio(st) : 1;
    const boss = playing ? isBossActive(st) : false;
    this.audio.update(phase, ratio, boss, dt);
  }

  private buildOverlay(): RenderOverlay {
    const title = this.ui.screen === 'title';
    const overlay = this.overlayModel.build({
      interactive: this.ui.screen === 'playing',
      attractMode: title,
      activeTool: this.ui.activeTool,
      activeAbility: this.ui.activeAbility,
      hoverCell: this.hoverCell,
      pointerWorld: this.pointerWorld,
      selected: this.ui.selected,
      effects: effectsFromSettings(this.ui.settings),
    });
    this.lastOverlay = overlay;
    return overlay;
  }

  private pruneStaleSelection(): void {
    if (!this.ui.selected) return;
    const next = pruneSelection(this.game.state, this.ui.selected);
    if (!next) {
      this.ui.selected = null;
      return;
    }
    if (next.kind !== this.ui.selected.kind || next.id !== this.ui.selected.id) {
      this.ui.selected = next;
    }
  }

  /* ------------------------------------------------------------------ */
  /* Persistence helpers                                                 */
  /* ------------------------------------------------------------------ */

  private commitMeta(meta: MetaData): void {
    this.ui.meta = meta;
    writeMeta(meta);
  }

  private autosave(): void {
    if (this.ui.screen !== 'playing') return;
    const save = this.game.toSave();
    if (!save) return;
    if (writeRunSave(save)) this.ui.hasSave = true;
  }

  private applyModal(next: ModalState): void {
    this.modalState = { ...next };
    this.ui.modal = this.modalState.modal;
    this.ui.paused = this.modalState.paused;
    this.accumulator = 0;
  }

  private clearInteraction(): void {
    this.ui.activeTool = null;
    this.ui.activeAbility = null;
    this.ui.selected = null;
    this.ui.basePanelOpen = false;
    this.hoverCell = null;
    this.pointerWorld = null;
  }

  private fail(message: string): void {
    this.hud.showToast(message, 'error');
    this.audio.playUi('error');
  }

  /* ------------------------------------------------------------------ */
  /* Screen transitions                                                  */
  /* ------------------------------------------------------------------ */

  private startRun(game: Game, fresh: boolean): void {
    this.game = game;
    this.accumulator = 0;
    this.hoverCell = null;
    this.pointerWorld = null;
    this.ui.screen = 'playing';
    this.ui.speed = 1;
    this.ui.activeTool = null;
    this.ui.activeAbility = null;
    this.ui.selected = null;
    this.ui.basePanelOpen = false;
    this.ui.tutorialVisible = !this.ui.meta.tutorialSeen;
    this.applyModal(dismissModals());
    this.runKillsCounted = fresh ? 0 : Math.max(0, Math.floor(game.state.stats.kills) || 0);
    this.renderer.reset(game.state);
    this.overlayModel.invalidate();
    this.pruneStaleSelection();
    if (fresh) {
      clearRunSave();
      this.ui.hasSave = false;
      this.autosave();
    } else {
      this.ui.hasSave = true;
    }
  }

  private enterTitle(): void {
    this.game = Game.newGame();
    this.accumulator = 0;
    this.hoverCell = null;
    this.pointerWorld = null;
    this.runKillsCounted = 0;
    this.ui.screen = 'title';
    this.ui.speed = 1;
    this.ui.tutorialVisible = false;
    this.clearInteraction();
    this.applyModal(dismissModals());
    this.ui.hasSave = loadRunSave() !== null;
    this.renderer.reset(this.game.state);
    this.overlayModel.invalidate();
  }

  private handleContinue(): void {
    if (this.ui.screen !== 'title') return;
    const save = loadRunSave();
    if (!save) {
      this.ui.hasSave = false;
      this.fail('저장된 정비 기록을 불러올 수 없습니다.');
      return;
    }
    this.startRun(Game.fromSave(save), false);
    this.audio.playUi('confirm');
  }

  /* ------------------------------------------------------------------ */
  /* UI actions                                                          */
  /* ------------------------------------------------------------------ */

  private handleAction(action: UIAction): void {
    if (this.destroyed || !action || typeof action !== 'object') return;
    if (!this.ui || !this.modalState) return;
    const playing = this.ui.screen === 'playing';
    const phase = this.game.state.phase;
    // FB-21/FB-22/FB-07: while a modal is open only modal-owned actions run;
    // in victory/defeat only overlay buttons run; while paused only meta/modal
    // actions run (gameplay actions are ignored).
    if (
      shouldBlockAction(action, {
        screen: this.ui.screen,
        phase,
        modal: this.modalState.modal,
        returnModal: this.modalState.returnModal,
        paused: this.modalState.paused,
      })
    ) {
      return;
    }

    switch (action.type) {
      case 'continue':
        this.handleContinue();
        break;

      case 'newGame': {
        if (playing) break;
        this.audio.playUi('click');
        if (this.ui.hasSave) {
          this.applyModal(
            openModal(this.modalState, 'confirmNew', { screen: this.ui.screen, phase }),
          );
        } else {
          this.startRun(Game.newGame(), true);
        }
        break;
      }

      case 'confirmNewGame': {
        if (this.modalState.modal !== 'confirmNew') break;
        this.startRun(Game.newGame(), true);
        this.audio.playUi('confirm');
        break;
      }

      case 'toTitle': {
        this.enterTitle();
        this.audio.playUi('click');
        break;
      }

      case 'startWave': {
        if (!playing || phase !== 'prep' || this.isInputBlockedNow()) break;
        const res = tryStartWave(this.game);
        if (res.ok) {
          this.clearInteraction();
          this.accumulator = 0;
          this.overlayModel.invalidate();
          this.audio.playUi('confirm');
        } else {
          this.fail(res.message);
        }
        break;
      }

      case 'setSpeed': {
        if (!playing) break;
        this.ui.speed = action.speed === 2 ? 2 : 1;
        this.audio.playUi('click');
        break;
      }

      case 'selectTool': {
        if (!playing || phase !== 'prep') break;
        if (action.tool === null) {
          if (this.ui.activeTool !== null) {
            this.ui.activeTool = null;
            this.audio.playUi('click');
          }
          break;
        }
        const lock = toolLockReason(action.tool, this.game.state);
        if (lock) {
          this.fail(toolLockToast(lock));
          break;
        }
        const next = nextToolSelection(this.ui.activeTool, action.tool);
        this.ui.activeTool = next;
        this.ui.selected = null;
        this.ui.basePanelOpen = false;
        this.ui.activeAbility = null;
        this.audio.playUi(next ? 'select' : 'click');
        break;
      }

      case 'selectBase': {
        if (!playing || phase !== 'prep') break;
        if (this.ui.basePanelOpen) {
          this.ui.basePanelOpen = false;
          this.audio.playUi('click');
        } else {
          this.openBasePanel();
        }
        break;
      }

      case 'selectAbility': {
        if (!playing) break;
        const plan = planAbilitySelect(
          this.game.state,
          this.ui.activeAbility,
          action.ability,
        );
        if (plan.kind === 'cancel') {
          if (this.ui.activeAbility !== null) {
            this.ui.activeAbility = null;
            this.audio.playUi('click');
          }
        } else if (plan.kind === 'target') {
          this.ui.activeAbility = plan.ability;
          this.ui.activeTool = null;
          this.ui.basePanelOpen = false;
          this.ui.selected = null;
          this.audio.playUi('select');
        } else if (plan.kind === 'use') {
          // FB-26: attempt first; a failed ability (cooldown/not combat) must
          // not change selection/tool/base-panel state — only the error toast.
          const res = tryUseAbility(this.game, plan.ability);
          if (res.ok) {
            this.ui.activeAbility = null;
            this.ui.activeTool = null;
            this.ui.basePanelOpen = false;
            this.ui.selected = null;
            this.overlayModel.invalidate();
            this.audio.playUi('confirm');
          } else {
            this.fail(res.message);
          }
        } else {
          this.fail(plan.message);
        }
        break;
      }

      case 'upgradeSelected': {
        if (!playing) break;
        const res = tryUpgradeSelected(this.game, this.ui.selected);
        this.ui.selected = selectionAfterResult(this.ui.selected, 'upgrade', res);
        if (res.ok) {
          this.overlayModel.invalidate();
          this.autosave();
          this.audio.playUi('confirm');
        } else {
          this.fail(res.message);
        }
        break;
      }

      case 'sellSelected': {
        if (!playing) break;
        const res = trySellSelected(this.game, this.ui.selected);
        this.ui.selected = selectionAfterResult(this.ui.selected, 'sell', res);
        if (res.ok) {
          this.overlayModel.invalidate();
          this.autosave();
          this.audio.playUi('confirm');
        } else {
          this.fail(res.message);
        }
        break;
      }

      case 'repairAll': {
        if (!playing) break;
        const res = tryRepairAll(this.game);
        if (res.ok) {
          this.overlayModel.invalidate();
          this.autosave();
          this.audio.playUi('confirm');
        } else {
          this.fail(res.message);
        }
        break;
      }

      case 'upgradeBase': {
        if (!playing) break;
        const res = tryUpgradeBase(this.game, action.track);
        if (res.ok) {
          this.overlayModel.invalidate();
          this.autosave();
          this.audio.playUi('confirm');
        } else {
          this.fail(res.message);
        }
        break;
      }

      case 'openModal': {
        const next = openModal(this.modalState, action.modal, {
          screen: this.ui.screen,
          phase,
        });
        if (
          next.modal !== this.modalState.modal ||
          next.paused !== this.modalState.paused ||
          next.returnModal !== this.modalState.returnModal
        ) {
          this.applyModal(next);
          this.audio.playUi('click');
        }
        break;
      }

      case 'closeModal': {
        const next = closeModal(this.modalState, { screen: this.ui.screen, phase });
        if (next.modal !== this.modalState.modal || next.paused !== this.modalState.paused) {
          this.applyModal(next);
          this.audio.playUi('click');
        } else {
          this.modalState = { ...next };
        }
        break;
      }

      case 'updateSetting': {
        const merged = mergeSettings(this.ui.settings, action.patch);
        this.ui.settings = merged;
        writeSettings(merged);
        this.audio.setSettings(merged);
        break;
      }

      case 'restartRun': {
        if (!playing || phase !== 'defeat') break;
        this.startRun(Game.newGame(), true);
        this.audio.playUi('confirm');
        break;
      }

      case 'continueEndless': {
        if (!playing || phase !== 'victory') break;
        const res = this.game.continueEndless();
        if (res.ok) {
          this.clearInteraction();
          this.renderer.reset(this.game.state);
          this.overlayModel.invalidate();
          this.autosave();
          this.audio.playUi('confirm');
        } else {
          this.fail(res.message);
        }
        break;
      }

      case 'dismissTutorial': {
        if (!this.ui.meta.tutorialSeen) {
          this.commitMeta(withTutorialSeen(this.ui.meta));
        }
        this.ui.tutorialVisible = false;
        this.audio.playUi('click');
        break;
      }

      default:
        break;
    }
  }

  private openBasePanel(): void {
    this.ui.basePanelOpen = true;
    this.ui.selected = null;
    this.ui.activeTool = null;
    this.ui.activeAbility = null;
    this.audio.playUi('click');
  }

  private selectObject(selection: NonNullable<OverlaySelection>): void {
    this.ui.selected = { kind: selection.kind, id: selection.id };
    this.ui.activeTool = null;
    this.ui.activeAbility = null;
    this.ui.basePanelOpen = false;
    this.audio.playUi('select');
  }

  /* ------------------------------------------------------------------ */
  /* Pointer input                                                       */
  /* ------------------------------------------------------------------ */

  private readonly onFirstPointerDown = (): void => {
    this.unlockAudio();
  };

  /** Retryable/idempotent: `GestureUnlocker` calls `audio.unlock()` on each settled gesture. */
  private unlockAudio(): void {
    this.unlocker.trigger();
  }

  /** True while Space-paused or any modal is open (gameplay input frozen). */
  private isInputBlockedNow(): boolean {
    return isInputBlocked({ paused: this.modalState.paused, modal: this.modalState.modal });
  }

  private updatePointer(clientX: number, clientY: number): void {
    this.hoverCell = this.renderer.pickCell(clientX, clientY);
    this.pointerWorld = this.renderer.pickWorld(clientX, clientY);
  }

  private readonly onCanvasPointerDown = (ev: PointerEvent): void => {
    if (this.destroyed) return;
    // FB-07: Space pause and modals block ability targeting, building, selection and base toggle.
    if (
      shouldIgnoreCanvasInput(this.ui.screen, {
        paused: this.modalState.paused,
        modal: this.modalState.modal,
      })
    ) {
      return;
    }
    const phase = this.game.state.phase;
    if (phase === 'victory' || phase === 'defeat') return;

    if (ev.pointerType === 'mouse' && ev.button === 2) {
      ev.preventDefault();
      this.updatePointer(ev.clientX, ev.clientY);
      this.cancelByRightClick();
      return;
    }
    if (ev.button !== 0) return;

    this.updatePointer(ev.clientX, ev.clientY);
    this.handleCanvasPrimaryClick(ev.clientX, ev.clientY);
  };

  private readonly onCanvasPointerMove = (ev: PointerEvent): void => {
    if (this.destroyed) return;
    if (
      shouldIgnoreCanvasInput(this.ui.screen, {
        paused: this.modalState.paused,
        modal: this.modalState.modal,
      })
    ) {
      this.hoverCell = null;
      this.pointerWorld = null;
      return;
    }
    this.updatePointer(ev.clientX, ev.clientY);
  };

  private readonly onCanvasPointerLeave = (): void => {
    this.hoverCell = null;
    this.pointerWorld = null;
  };

  private readonly onCanvasContextMenu = (ev: Event): void => {
    ev.preventDefault();
  };

  private cancelByRightClick(): void {
    if (this.ui.activeAbility !== null) {
      this.ui.activeAbility = null;
      this.audio.playUi('select');
      return;
    }
    if (this.ui.activeTool !== null) {
      this.ui.activeTool = null;
      this.audio.playUi('select');
      return;
    }
    if (this.ui.selected !== null) {
      this.ui.selected = null;
      this.audio.playUi('select');
      return;
    }
    if (this.ui.basePanelOpen) {
      this.ui.basePanelOpen = false;
      this.audio.playUi('select');
    }
  }

  private handleCanvasPrimaryClick(clientX: number, clientY: number): void {
    if (this.isInputBlockedNow()) return;
    const st = this.game.state;
    const phase = st.phase;

    /* Flare targeting: pick a continuous world point and fire immediately. */
    if (phase === 'combat' && this.ui.activeAbility === 'flare') {
      const world = this.renderer.pickWorld(clientX, clientY);
      // FB-23: an outside-board / invalid target shows an error toast and keeps
      // targeting active so the player can click a valid tile; valid clicks fire.
      if (!isFlareTargetInBounds(world)) {
        this.fail(FLARE_INVALID_TARGET_MESSAGE);
        return;
      }
      const res = tryUseAbility(this.game, 'flare', world);
      if (res.ok) {
        this.ui.activeAbility = null;
        this.overlayModel.invalidate();
        this.audio.playUi('confirm');
      } else if (res.reason === 'invalid_target') {
        this.fail(res.message || FLARE_INVALID_TARGET_MESSAGE);
      } else {
        this.ui.activeAbility = null;
        this.fail(res.message);
      }
      return;
    }

    if (phase !== 'prep') return;

    const cell = this.renderer.pickCell(clientX, clientY);
    if (!cell) {
      this.ui.selected = null;
      this.ui.basePanelOpen = false;
      return;
    }

    const barricade = this.game.getBarricadeAt(cell);
    if (barricade) {
      this.selectObject({ kind: 'barricade', id: barricade.id });
      return;
    }
    const tower = this.game.getTowerAt(cell);
    if (tower) {
      this.selectObject({ kind: 'tower', id: tower.id });
      return;
    }

    const tool = this.ui.activeTool;
    if (tool) {
      const res = tryPlaceTool(this.game, tool, cell);
      if (res.ok) {
        this.overlayModel.invalidate();
        this.autosave();
        this.audio.playUi('confirm');
      } else {
        this.fail(res.message);
      }
      return;
    }

    if (getTileKind(cell.x, cell.y) === 'base') {
      this.openBasePanel();
      return;
    }

    this.ui.selected = null;
    this.ui.basePanelOpen = false;
  }

  /* ------------------------------------------------------------------ */
  /* Keyboard input                                                      */
  /* ------------------------------------------------------------------ */

  private readonly onWindowKeyDown = (ev: KeyboardEvent): void => {
    if (this.destroyed) return;
    // FB-09: retry unlock on every settled gesture (repeat events are not gestures).
    if (!ev.repeat) this.unlockAudio();

    const modalOpen = this.modalState.modal !== null;
    const intent = mapHotkey(ev);

    // FB-20: a focused interactive element (button, link, input, ARIA widget,
    // tabindex element, ...) owns Enter/Space/typing keys — return without
    // preventDefault or game action so its native activation/input works.
    // Escape has no native activation conflict and is still routed below.
    if (shouldYieldHotkeyToTarget(ev.target, intent)) return;
    if (intent === null) return;

    if (modalOpen) {
      if (intent === 'escape') {
        ev.preventDefault();
        this.handleEscape();
      }
      return;
    }

    if (this.ui.screen !== 'playing') return;

    // FB-22: victory/defeat overlays own the screen; ignore Enter/Space/Q/E/F/
    // digits/base/Esc so pause/toasts/abilities cannot change overlay state.
    if (isEndPhase(this.game.state.phase)) {
      if (intent === 'escape') ev.preventDefault();
      return;
    }

    // FB-07: while Space-paused (modal null) only Space toggling pause back is honored;
    // abilities (Q/E), tools, F, Enter, digits, Esc and speed shortcuts are ignored.
    if (this.modalState.paused) {
      if (isHotkeyAllowedWhilePaused(intent)) {
        ev.preventDefault();
        this.togglePause();
      }
      return;
    }

    switch (intent) {
      case 'startWave':
        ev.preventDefault();
        if (this.game.state.phase === 'prep') {
          this.handleAction({ type: 'startWave' });
        }
        break;
      case 'togglePause':
        ev.preventDefault();
        this.togglePause();
        break;
      case 'toggleSpeed':
        ev.preventDefault();
        if (this.game.state.phase === 'combat') {
          this.handleAction({ type: 'setSpeed', speed: this.ui.speed === 1 ? 2 : 1 });
        }
        break;
      case 'toolBarricade':
        ev.preventDefault();
        this.hotkeyTool('barricade');
        break;
      case 'toolPistol':
        ev.preventDefault();
        this.hotkeyTool('pistol');
        break;
      case 'toolMg':
        ev.preventDefault();
        this.hotkeyTool('mg');
        break;
      case 'toolGrenade':
        ev.preventDefault();
        this.hotkeyTool('grenade');
        break;
      case 'basePanel':
        ev.preventDefault();
        if (this.game.state.phase === 'prep') {
          this.handleAction({ type: 'selectBase' });
        }
        break;
      case 'flare':
        ev.preventDefault();
        this.handleAction({ type: 'selectAbility', ability: 'flare' });
        break;
      case 'overdrive':
        ev.preventDefault();
        this.handleAction({ type: 'selectAbility', ability: 'overdrive' });
        break;
      case 'escape':
        ev.preventDefault();
        this.handleEscape();
        break;
      default:
        break;
    }
  };

  private togglePause(): void {
    if (this.ui.screen !== 'playing' || this.modalState.modal !== null) return;
    // FB-22: never enter a paused state on top of the victory/defeat overlay.
    if (isEndPhase(this.game.state.phase)) return;
    this.applyModal({ ...this.modalState, paused: !this.modalState.paused });
    this.audio.playUi('click');
  }

  private hotkeyTool(tool: ToolId): void {
    if (this.game.state.phase !== 'prep') return;
    const lock = toolLockReason(tool, this.game.state);
    if (lock) {
      this.fail(toolLockToast(lock));
      return;
    }
    this.handleAction({ type: 'selectTool', tool });
  }

  private handleEscape(): void {
    const plan = planEscape({
      modal: this.modalState.modal,
      activeAbility: this.ui.activeAbility,
      activeTool: this.ui.activeTool,
      selected: this.ui.selected,
      basePanelOpen: this.ui.basePanelOpen,
      paused: this.modalState.paused,
    });
    switch (plan) {
      case 'closeModal':
        this.handleAction({ type: 'closeModal' });
        break;
      case 'cancelAbility':
        this.ui.activeAbility = null;
        this.audio.playUi('select');
        break;
      case 'cancelTool':
        this.ui.activeTool = null;
        this.audio.playUi('select');
        break;
      case 'cancelSelection':
        this.ui.selected = null;
        this.audio.playUi('select');
        break;
      case 'closeBasePanel':
        this.ui.basePanelOpen = false;
        this.audio.playUi('click');
        break;
      case 'resumeOrPause':
        if (this.modalState.paused) {
          this.applyModal({ ...this.modalState, paused: false });
          this.audio.playUi('click');
        } else if (this.ui.screen === 'playing') {
          this.handleAction({ type: 'openModal', modal: 'pause' });
        }
        break;
      default:
        break;
    }
  }

  /* ------------------------------------------------------------------ */
  /* Debug / E2E hook (only exposed when ?e2e=1 or in dev)               */
  /* ------------------------------------------------------------------ */

  createDebugApi(): AfterheatDebugApi {
    return {
      // FB-06: read-only snapshots, never live references into the running game/UI.
      getState: () => cloneSnapshot(this.game.state),
      getUi: () => cloneSnapshot(this.ui),
      getOverlay: () => (this.lastOverlay ? cloneSnapshot(this.lastOverlay) : null),
      getScreen: () => this.ui.screen,
      getValidCells: (tool: ToolId) => this.game.getValidCells(tool),
      findCellClient: (cell: CellCoord) => this.findCellClient(cell),
      skipCombatWave: () => this.debugSkipCombatWave(),
      setBaseHp: (hp: number) => this.debugSetBaseHp(hp),
      setPrepWave: (wave: number) => this.debugSetPrepWave(wave),
      getSave: () => loadRunSave(),
    };
  }

  private findCellClient(cell: CellCoord): { x: number; y: number } | null {
    if (!cell || !Number.isFinite(cell.x) || !Number.isFinite(cell.y)) return null;
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const left = Math.max(0, Math.ceil(rect.left));
    const top = Math.max(0, Math.ceil(rect.top));
    const right = Math.min(window.innerWidth, Math.floor(rect.right));
    const bottom = Math.min(window.innerHeight, Math.floor(rect.bottom));
    const step = 3;
    let fallback: { x: number; y: number } | null = null;
    for (let y = top; y < bottom; y += step) {
      for (let x = left; x < right; x += step) {
        const hit = this.renderer.pickCell(x, y);
        if (!hit || hit.x !== cell.x || hit.y !== cell.y) continue;
        if (!fallback) fallback = { x, y };
        const el = document.elementFromPoint(x, y);
        if (el === this.canvas) return { x, y };
      }
    }
    return fallback;
  }

  private debugSkipCombatWave(): boolean {
    if (this.ui.screen !== 'playing') return false;
    const st = this.game.state;
    if (st.phase !== 'combat' || !st.waveRuntime) return false;
    st.waveRuntime.nextIndex = st.waveRuntime.entries.length;
    st.enemies.length = 0;
    return true;
  }

  private debugSetBaseHp(hp: number): boolean {
    if (this.ui.screen !== 'playing') return false;
    if (typeof hp !== 'number' || !Number.isFinite(hp)) return false;
    const st = this.game.state;
    if (st.phase !== 'combat') return false;
    st.base.hp = Math.max(0, hp);
    this.overlayModel.invalidate();
    return true;
  }

  private debugSetPrepWave(wave: number): boolean {
    if (this.ui.screen !== 'playing') return false;
    if (!Number.isInteger(wave) || wave < 1 || wave > 10000) return false;
    const st = this.game.state;
    if (st.phase !== 'prep') return false;
    if (!st.endless && wave > 12) return false;
    if (st.endless && wave < 13) return false;
    st.wave = wave;
    this.overlayModel.invalidate();
    return true;
  }
}
