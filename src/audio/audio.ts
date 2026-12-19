/**
 * 잔열: AFTERHEAT — audio facade.
 *
 * `AudioEngine` owns a single `AudioCore` (context + buses + ambience + voice
 * cap) and translates simulation `GameEvent`s into throttled procedural
 * one-shots from `sfx.ts`. Every public method is safe to call at any time:
 * before unlock, without WebAudio support, with malformed input or after
 * dispose. It never throws and never rejects.
 */
import type { GameEvent, GamePhase, Settings } from '../game/types';
import { AudioCore } from './core';
import { spatialFromPosition } from './gunPlan';
import { Sfx, type SfxUiKind } from './sfx';

export type UiSound = 'click' | 'select' | 'error' | 'confirm';

/** Upper bound on events processed per handleEvents() call (frame protection). */
export const MAX_EVENTS_PER_CALL = 96;

/** Master volume assumed when settings are missing or invalid. */
export const DEFAULT_VOLUME = 0.7;

/**
 * Per-key throttle windows in seconds (measured on the AudioContext clock).
 * High-frequency combat events are global across all emitters of that type.
 */
export const THROTTLE_WINDOWS = {
  pistolShot: 0.035,
  mgShot: 0.05,
  grenadeShot: 0.08,
  defenderShot: 0.06,
  damage: 0.06,
  barricadeHit: 0.09,
  enemyKilled: 0.05,
  limbSevered: 0.045,
  explosion: 0.04,
  scream: 0.4,
  enemyBreached: 0.15,
  bossPhase: 0.25,
  uiPointer: 0.025,
  uiError: 0.03,
  uiConfirm: 0.03,
} as const;

/** Floating-point slack so advancing by exactly the window passes. */
const THROTTLE_EPS = 1e-4;

/**
 * Transient "swarm activity" boosts fed to the ambience bed per dispatched
 * event (internal; amount accumulates / decays inside AudioCore). Only events
 * that actually pass their throttle check contribute; unlisted types add 0.
 */
const SWARM_BOOSTS = {
  waveStart: 0.06,
  waveStartBoss: 0.14,
  bossPhase: 0.12,
  scream: 0.08,
  enemyKilled: 0.05,
  enemyBreached: 0.08,
  limbSevered: 0.03,
  explosion: 0.04,
  shot: 0.015,
  defenderShot: 0.01,
  damage: 0.015,
  barricadeBroken: 0.04,
} as const;

/** Optional swarm hooks on AudioCore (feature-detected so dispatch stays safe). */
type SwarmCapableCore = AudioCore & {
  boostSwarm?: (amount: number) => void;
};

/** Throttled high-frequency event types (dispatched in pass 2). */
const BUSY_EVENT_TYPES: ReadonlySet<string> = new Set<string>([
  'shot',
  'defenderShot',
  'explosion',
  'damage',
  'limbSevered',
  'enemyKilled',
  'enemyBreached',
  'bossPhase',
  'scream',
  'barricadeHit',
]);

/** Rare / unthrottled event types (dispatched first, in pass 1). */
const RARE_EVENT_TYPES: ReadonlySet<string> = new Set<string>([
  'grenadeLaunched',
  'barricadeBuilt',
  'barricadeUpgraded',
  'barricadeBroken',
  'barricadeSold',
  'towerBuilt',
  'towerUpgraded',
  'towerSold',
  'baseUpgraded',
  'repairAll',
  'waveStart',
  'waveClear',
  'abilityFlare',
  'abilityOverdrive',
  'victory',
  'defeat',
]);

/** True for throttled high-frequency event types handled in pass 2. */
export function isBusyEventType(type: unknown): boolean {
  return typeof type === 'string' && BUSY_EVENT_TYPES.has(type);
}

function isRareEventType(type: unknown): boolean {
  return typeof type === 'string' && RARE_EVENT_TYPES.has(type);
}

/** Cheap event-field hash used as a variation input for the SFX recipes. */
function fieldSeed(a: unknown, b: unknown, c: unknown): number {
  const x = typeof a === 'number' && Number.isFinite(a) ? a : 0;
  const y = typeof b === 'number' && Number.isFinite(b) ? b : 0;
  const z = typeof c === 'number' && Number.isFinite(c) ? c : 0;
  return x * 12.9898 + y * 78.233 + z * 37.719;
}

export class AudioEngine {
  private readonly core: AudioCore;
  private readonly sfx: Sfx;
  /** key -> last AudioContext time a sound for that key was played. */
  private readonly lastPlayed = new Map<string, number>();
  /** Monotonic counter mixed into sound seeds so consecutive events vary. */
  private eventSeq = 0;
  private disposed = false;

  constructor() {
    this.core = new AudioCore();
    this.sfx = new Sfx(this.core);
    try {
      // Default master volume 0.7 until setSettings() overrides it.
      this.core.setVolume(DEFAULT_VOLUME, false);
    } catch {
      /* ignore */
    }
  }

  /** Call from the first user gesture. Never rejects; no-op after dispose. */
  unlock(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    try {
      const pending = this.core.unlock();
      if (pending && typeof pending.then === 'function') {
        return Promise.resolve(pending).then(
          () => undefined,
          () => undefined,
        );
      }
    } catch {
      /* ignore */
    }
    return Promise.resolve();
  }

  /** Apply volume (0..1) and mute immediately & smoothly. Tolerates bad input. */
  setSettings(settings: Readonly<Settings>): void {
    if (this.disposed) return;
    try {
      if (!settings || typeof settings !== 'object') return;
      const raw = (settings as { volume?: unknown }).volume;
      const volume =
        typeof raw === 'number' && Number.isFinite(raw)
          ? Math.min(1, Math.max(0, raw))
          : DEFAULT_VOLUME;
      const muted = !!(settings as { muted?: unknown }).muted;
      this.core.setVolume(volume, muted);
    } catch {
      /* ignore */
    }
  }

  /**
   * Trigger SFX for simulation events. Dropped before unlock, when disposed,
   * or without a running context. Unknown types are ignored and one failing
   * sound never blocks the rest.
   *
   * Two passes keep rare/critical cues (wave horn, victory/defeat stingers,
   * builds, abilities) from being starved by a huge burst of busy combat
   * events drained in the same frame:
   *   1. rare (non-throttled) events, in order, at most MAX_EVENTS_PER_CALL dispatched;
   *   2. busy (throttled) events, in order, at most MAX_EVENTS_PER_CALL dispatched.
   */
  handleEvents(events: readonly GameEvent[]): void {
    if (this.disposed) return;
    try {
      if (!Array.isArray(events) || events.length === 0) return;
      if (!this.core.context()) return;
      this.runPass(events, false);
      this.runPass(events, true);
    } catch {
      /* ignore */
    }
  }

  /** Forward phase / core ratio / boss flag to the ambience bed (safe pre-unlock). */
  update(phase: GamePhase, coreRatio: number, bossActive: boolean, dt: number): void {
    if (this.disposed) return;
    try {
      const ratio =
        typeof coreRatio === 'number' && Number.isFinite(coreRatio)
          ? Math.min(1, Math.max(0, coreRatio))
          : 1;
      const step = typeof dt === 'number' && Number.isFinite(dt) ? Math.max(0, dt) : 0;
      this.core.updateAmbience(phase, ratio, !!bossActive, step);
    } catch {
      /* ignore */
    }
  }

  /** Short UI feedback sounds, lightly throttled; unknown kinds are ignored. */
  playUi(kind: UiSound): void {
    if (this.disposed) return;
    try {
      let key: string;
      let sound: SfxUiKind;
      let windowSec: number;
      if (kind === 'click') {
        key = 'ui:pointer';
        sound = 'click';
        windowSec = THROTTLE_WINDOWS.uiPointer;
      } else if (kind === 'select') {
        key = 'ui:pointer';
        sound = 'select';
        windowSec = THROTTLE_WINDOWS.uiPointer;
      } else if (kind === 'error') {
        key = 'ui:error';
        sound = 'error';
        windowSec = THROTTLE_WINDOWS.uiError;
      } else if (kind === 'confirm') {
        key = 'ui:confirm';
        sound = 'confirm';
        windowSec = THROTTLE_WINDOWS.uiConfirm;
      } else {
        return;
      }
      if (!this.allow(key, this.now(), windowSec)) return;
      this.sfx.ui(sound);
    } catch {
      /* ignore */
    }
  }

  /** Idempotent teardown. Every method afterwards is a harmless no-op. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    try {
      this.lastPlayed.clear();
    } catch {
      /* ignore */
    }
    try {
      this.core.dispose();
    } catch {
      /* ignore */
    }
  }

  /* ---------------------------------------------------------------- */
  /* Internals                                                         */
  /* ---------------------------------------------------------------- */

  private now(): number {
    try {
      const t = this.core.now();
      return typeof t === 'number' && Number.isFinite(t) && t >= 0 ? t : 0;
    } catch {
      return 0;
    }
  }

  /**
   * Dispatch one class of events (rare or busy) in original relative order.
   * Skips malformed entries and unknown types; at most MAX_EVENTS_PER_CALL
   * matching events are dispatched per call.
   */
  private runPass(events: readonly GameEvent[], busy: boolean): void {
    let dispatched = 0;
    for (let i = 0; i < events.length && dispatched < MAX_EVENTS_PER_CALL; i++) {
      if (this.disposed) return;
      const ev = events[i];
      if (!ev || typeof ev !== 'object') continue;
      const type = (ev as { type?: unknown }).type;
      const matches = busy ? isBusyEventType(type) : isRareEventType(type);
      if (!matches) continue;
      dispatched++;
      try {
        this.dispatch(ev);
      } catch {
        /* one bad event never blocks the rest */
      }
    }
  }

  /**
   * Seed for one sound: event fields plus a per-event counter (golden-ratio
   * step) so identical consecutive events still get different pitch/gain.
   */
  private nextSeed(a: unknown, b: unknown, c: unknown): number {
    this.eventSeq = (this.eventSeq + 1) % 100003;
    return fieldSeed(a, b, c) + this.eventSeq * 0.6180339887;
  }

  /**
   * Feed a transient swarm-activity boost to the ambience bed. Never throws
   * and never breaks sound dispatch (e.g. on a core without the hook).
   */
  private boostSwarm(amount: number): void {
    try {
      if (!(amount > 0)) return;
      const core = this.core as SwarmCapableCore;
      if (typeof core.boostSwarm === 'function') core.boostSwarm(amount);
    } catch {
      /* swarm feedback must never break sound dispatch */
    }
  }

  /**
   * Returns true when the key may play now (and records the time).
   * A clock that jumps backwards is treated as "allow and resync".
   */
  private allow(key: string, now: number, windowSec: number): boolean {
    const last = this.lastPlayed.get(key);
    if (last !== undefined && now >= last && now - last + THROTTLE_EPS < windowSec) {
      return false;
    }
    this.lastPlayed.set(key, now);
    return true;
  }

  private dispatch(ev: GameEvent): void {
    if (!ev || typeof ev !== 'object') return;
    const now = this.now();
    switch (ev.type) {
      case 'shot': {
        const tt = ev.towerType;
        const spatial = spatialFromPosition(ev.fromX, ev.fromY);
        if (tt === 'mg') {
          if (!this.allow('shot:mg', now, THROTTLE_WINDOWS.mgShot)) return;
          this.boostSwarm(SWARM_BOOSTS.shot);
          this.sfx.mgShot(ev.level, this.nextSeed(ev.towerId, ev.fromX, ev.fromY), spatial);
        } else if (tt === 'grenade') {
          if (!this.allow('shot:grenade', now, THROTTLE_WINDOWS.grenadeShot)) return;
          this.boostSwarm(SWARM_BOOSTS.shot);
          this.sfx.grenadeShot(ev.level, this.nextSeed(ev.towerId, ev.fromX, ev.fromY), spatial);
        } else if (tt === 'pistol') {
          if (!this.allow('shot:pistol', now, THROTTLE_WINDOWS.pistolShot)) return;
          this.boostSwarm(SWARM_BOOSTS.shot);
          this.sfx.pistolShot(ev.level, this.nextSeed(ev.towerId, ev.fromX, ev.fromY), spatial);
        }
        return;
      }
      case 'defenderShot':
        if (!this.allow('defenderShot', now, THROTTLE_WINDOWS.defenderShot)) return;
        this.boostSwarm(SWARM_BOOSTS.defenderShot);
        this.sfx.defenderShot(
          ev.slot,
          this.nextSeed(ev.slot, ev.fromX, ev.fromY),
          spatialFromPosition(ev.fromX, ev.fromY),
        );
        return;
      case 'grenadeLaunched':
        this.sfx.grenadeLaunched(
          ev.level,
          this.nextSeed(ev.fromX, ev.fromY, ev.level),
          spatialFromPosition(ev.fromX, ev.fromY),
        );
        return;
      case 'explosion':
        if (!this.allow('explosion', now, THROTTLE_WINDOWS.explosion)) return;
        this.boostSwarm(SWARM_BOOSTS.explosion);
        this.sfx.explosion(
          ev.kind === 'chain' ? 'chain' : 'grenade',
          ev.level,
          this.nextSeed(ev.x, ev.y, ev.level),
          spatialFromPosition(ev.x, ev.y),
        );
        return;
      case 'damage':
        if (!this.allow('damage', now, THROTTLE_WINDOWS.damage)) return;
        this.boostSwarm(SWARM_BOOSTS.damage);
        this.sfx.damage(ev.kind, ev.enemyType, ev.damage, fieldSeed(ev.enemyId, ev.x, ev.y));
        return;
      case 'limbSevered':
        if (!this.allow('limbSevered', now, THROTTLE_WINDOWS.limbSevered)) return;
        this.boostSwarm(SWARM_BOOSTS.limbSevered);
        this.sfx.limbSevered(ev.kind, ev.enemyType, fieldSeed(ev.enemyId, ev.x, ev.y));
        return;
      case 'enemyKilled':
        if (!this.allow('enemyKilled', now, THROTTLE_WINDOWS.enemyKilled)) return;
        this.boostSwarm(SWARM_BOOSTS.enemyKilled);
        this.sfx.enemyKilled(ev.enemyType, fieldSeed(ev.enemyId, ev.x, ev.y));
        return;
      case 'enemyBreached':
        if (!this.allow('enemyBreached', now, THROTTLE_WINDOWS.enemyBreached)) return;
        this.boostSwarm(SWARM_BOOSTS.enemyBreached);
        this.sfx.enemyBreached(ev.coreHp, ev.damage, fieldSeed(ev.enemyId, ev.x, ev.y));
        return;
      case 'bossPhase':
        if (!this.allow('bossPhase', now, THROTTLE_WINDOWS.bossPhase)) return;
        this.boostSwarm(SWARM_BOOSTS.bossPhase);
        this.sfx.bossPhase(ev.phase, fieldSeed(ev.enemyId, ev.x, ev.y));
        return;
      case 'scream':
        if (!this.allow('scream', now, THROTTLE_WINDOWS.scream)) return;
        this.boostSwarm(SWARM_BOOSTS.scream);
        this.sfx.scream(fieldSeed(ev.enemyId, ev.x, ev.y));
        return;
      case 'barricadeBuilt':
        this.sfx.barricadeBuilt(ev.tier);
        return;
      case 'barricadeUpgraded':
        this.sfx.barricadeUpgraded(ev.tier);
        return;
      case 'barricadeHit':
        if (!this.allow('barricadeHit', now, THROTTLE_WINDOWS.barricadeHit)) return;
        this.sfx.barricadeHit(ev.tier, fieldSeed(ev.id, ev.x, ev.y));
        return;
      case 'barricadeBroken':
        this.boostSwarm(SWARM_BOOSTS.barricadeBroken);
        this.sfx.barricadeBroken(ev.tier);
        return;
      case 'barricadeSold':
        this.sfx.barricadeSold(ev.refund);
        return;
      case 'towerBuilt':
        this.sfx.towerBuilt(
          ev.towerType,
          this.nextSeed(ev.id, ev.x, ev.y),
          spatialFromPosition(ev.x, ev.y),
        );
        return;
      case 'towerUpgraded':
        this.sfx.towerUpgraded(
          ev.towerType,
          ev.level,
          this.nextSeed(ev.id, ev.x, ev.y),
          spatialFromPosition(ev.x, ev.y),
        );
        return;
      case 'towerSold':
        this.sfx.towerSold(ev.towerType);
        return;
      case 'baseUpgraded':
        this.sfx.baseUpgraded(ev.track, ev.level);
        return;
      case 'repairAll':
        this.sfx.repairAll(ev.repaired);
        return;
      case 'waveStart':
        this.boostSwarm(ev.isBoss === true ? SWARM_BOOSTS.waveStartBoss : SWARM_BOOSTS.waveStart);
        this.sfx.waveStart(ev.isBoss, ev.wave);
        return;
      case 'waveClear':
        this.sfx.waveClear(ev.wave);
        return;
      case 'abilityFlare':
        this.sfx.abilityFlare(ev.stunDuration);
        return;
      case 'abilityOverdrive':
        this.sfx.abilityOverdrive(ev.duration);
        return;
      case 'victory':
        this.sfx.victory(ev.wave);
        return;
      case 'defeat':
        this.sfx.defeat(ev.wave);
        return;
      default:
        // Unknown event types are ignored on purpose.
        return;
    }
  }
}
