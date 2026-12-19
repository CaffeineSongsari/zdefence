import type { Enemy, GameEvent, GameState, Vec2 } from '../game/types';
import { drawDefenderFigure } from './characterDefenders';
import { drawEnemyFigure } from './characterEnemies';
import type {
  CharacterDrawContext as BaseCharacterDrawContext,
  EnemyVisualState,
} from './characterTypes';
import { RigAnimator, decideRigPlan } from './rig';
import type { RigPlan } from './rigTypes';

/** Contracted draw context for CharacterRenderer. */
export interface CharacterDrawContext extends BaseCharacterDrawContext {
  /** Optional global character scale multiplier (default 1; world passes ~1.3). */
  actorScale?: number;
}

const DEFENDER_SLOTS = 16;
const MAX_PENDING = 96;
const MAX_DT = 0.05;

function clampNumber(value: number, lo: number, hi: number): number {
  if (!Number.isFinite(value)) return lo;
  return value < lo ? lo : value > hi ? hi : value;
}

function decayFactor(dt: number, rate: number): number {
  return Math.exp(-Math.max(0, dt) * rate);
}

/**
 * Owns all procedural character animation state and draws infected + defenders.
 * Pure rig/pose decisions live in rig.ts; figure drawing lives in
 * characterEnemies.ts / characterDefenders.ts.
 */
export class CharacterRenderer {
  private readonly enemies = new Map<number, EnemyVisualState>();
  private generation = 0;

  private readonly pendingScream = new Map<number, number>();
  private readonly pendingRoar = new Map<number, number>();
  private readonly pendingHit = new Map<number, number>();
  private readonly pendingStagger = new Map<number, number>();

  private readonly defenderAim: Array<Vec2 | null> = new Array(DEFENDER_SLOTS).fill(null);
  private readonly defenderAimTimer = new Float64Array(DEFENDER_SLOTS);
  private readonly defenderFlash = new Float64Array(DEFENDER_SLOTS);

  constructor() {
    // All state is preallocated; reset() clears any run-specific values.
  }

  reset(): void {
    this.enemies.clear();
    this.pendingScream.clear();
    this.pendingRoar.clear();
    this.pendingHit.clear();
    this.pendingStagger.clear();
    this.generation = 0;
    for (let i = 0; i < DEFENDER_SLOTS; i++) {
      this.defenderAim[i] = null;
      this.defenderAimTimer[i] = 0;
      this.defenderFlash[i] = 0;
    }
  }

  handleEvents(events: readonly GameEvent[]): void {
    if (!events || events.length === 0) return;
    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      if (!ev || typeof ev.type !== 'string') continue;
      switch (ev.type) {
        case 'damage': {
          const strength = clampNumber(0.4 + (Number.isFinite(ev.damage) ? ev.damage : 10) / 55, 0.4, 1.05);
          this.applyHit(ev.enemyId, strength, 0.18);
          break;
        }
        case 'limbSevered': {
          this.applyHit(ev.enemyId, 1.25, 0.9);
          break;
        }
        case 'enemyKilled':
        case 'enemyBreached': {
          this.forgetEnemy(ev.enemyId);
          break;
        }
        case 'bossPhase': {
          const vis = this.enemies.get(ev.enemyId);
          if (vis) {
            vis.roarTimer = Math.max(vis.roarTimer, 1.1);
            vis.bossFlash = 1;
            vis.stagger = Math.max(vis.stagger, 0.85);
            vis.animator.triggerHit(0.85);
          } else {
            this.setPending(this.pendingRoar, ev.enemyId, 1.1);
            this.setPending(this.pendingStagger, ev.enemyId, 0.85);
            this.setPending(this.pendingHit, ev.enemyId, 0.85);
          }
          break;
        }
        case 'scream': {
          const vis = this.enemies.get(ev.enemyId);
          if (vis) {
            vis.screamTimer = Math.max(vis.screamTimer, 1.25);
            vis.animator.triggerScream(1.25);
          } else {
            this.setPending(this.pendingScream, ev.enemyId, 1.25);
          }
          break;
        }
        case 'defenderShot': {
          const slot = ev.slot | 0;
          if (slot < 0 || slot >= DEFENDER_SLOTS) break;
          let aim = this.defenderAim[slot];
          if (!aim) {
            aim = { x: ev.toX, y: ev.toY };
            this.defenderAim[slot] = aim;
          } else {
            aim.x = ev.toX;
            aim.y = ev.toY;
          }
          this.defenderAimTimer[slot] = 0.22;
          this.defenderFlash[slot] = 1;
          break;
        }
        case 'abilityFlare': {
          const radius = (Number.isFinite(ev.radius) ? ev.radius : 2.3) + 0.25;
          const r2 = radius * radius;
          for (const vis of this.enemies.values()) {
            const dx = vis.lastX - ev.x;
            const dy = vis.lastY - ev.y;
            if (dx * dx + dy * dy <= r2) {
              vis.stagger = Math.max(vis.stagger, 0.55);
              vis.animator.triggerHit(0.35);
            }
          }
          break;
        }
        case 'explosion': {
          const radius = (Number.isFinite(ev.radius) ? ev.radius : 1.4) + 0.3;
          const r2 = radius * radius;
          for (const vis of this.enemies.values()) {
            const dx = vis.lastX - ev.x;
            const dy = vis.lastY - ev.y;
            if (dx * dx + dy * dy <= r2) {
              vis.stagger = Math.max(vis.stagger, 0.4);
              vis.hitKick = Math.max(vis.hitKick, 0.75);
              vis.animator.triggerHit(0.7);
            }
          }
          break;
        }
        default:
          // Unknown / irrelevant events are intentionally ignored.
          break;
      }
    }
  }

  sync(state: Readonly<GameState>, time: number, dt: number): void {
    const safeDt = clampNumber(dt, 0, MAX_DT);
    this.generation++;
    const gen = this.generation;
    const enemies = state && state.enemies ? state.enemies : [];
    const barricades = state && state.barricades ? state.barricades : [];

    for (let i = 0; i < enemies.length; i++) {
      const enemy = enemies[i];
      if (!enemy) continue;
      let vis = this.enemies.get(enemy.id);
      if (!vis) {
        vis = this.createVisual(enemy, gen);
        this.enemies.set(enemy.id, vis);
      }
      vis.seenGen = gen;
      vis.age += safeDt;

      const dx = enemy.x - vis.lastX;
      const dy = enemy.y - vis.lastY;
      const dist = Math.sqrt(dx * dx + dy * dy);
      const hasMotion = Number.isFinite(dist) && dist > 1e-5;

      if (safeDt > 1e-5) {
        const speedTiles = hasMotion ? dist / safeDt : 0;
        const baseSpeed = Math.max(0.25, enemy.speed || 0.6);
        const targetSpeed = clampNumber(speedTiles / baseSpeed, 0, 1.6);
        const speedAlpha = 1 - decayFactor(safeDt, 9);
        vis.speedNorm += (targetSpeed - vis.speedNorm) * speedAlpha;
        const isMoving = enemy.moveState === 'moving' && hasMotion;
        const targetMove = isMoving ? 1 : 0;
        vis.moveBlend += (targetMove - vis.moveBlend) * (1 - decayFactor(safeDt, 12));

        if (isMoving) {
          if (Math.abs(dx) > 0.002) vis.facing = dx > 0 ? 1 : -1;
        }
      }

      // Resolve attacked barricade and face it.
      let target: Vec2 | null = null;
      if (enemy.attackBarricadeId !== null && enemy.attackBarricadeId !== undefined) {
        for (let b = 0; b < barricades.length; b++) {
          const bar = barricades[b];
          if (bar && bar.id === enemy.attackBarricadeId) {
            target = vis.attackTarget;
            if (!target) {
              target = { x: bar.x, y: bar.y };
              vis.attackTarget = target;
            } else {
              target.x = bar.x;
              target.y = bar.y;
            }
            break;
          }
        }
        if (target) {
          const tdx = target.x - enemy.x;
          const tdy = target.y - enemy.y;
          if (Math.abs(tdx) > 0.02) vis.facing = tdx > 0 ? 1 : -1;
          else if (Math.abs(tdy) > 0.02) vis.facing = 1;
        }
      }
      if (!target) vis.attackTarget = null;

      // Decay event-driven timers.
      if (safeDt > 0) {
        vis.screamTimer = Math.max(0, vis.screamTimer - safeDt);
        vis.roarTimer = Math.max(0, vis.roarTimer - safeDt);
        vis.bossFlash *= decayFactor(safeDt, 3.2);
        vis.stagger *= decayFactor(safeDt, 5.5);
        vis.hitKick *= decayFactor(safeDt, 9);
      }

      // Refresh plan every sync so limb loss / stun / boss phase changes ease in.
      const plan = decideRigPlan(enemy, vis.screamTimer > 0);
      vis.plan = plan;
      vis.planTime = Number.isFinite(time) ? time : Number.NaN;

      vis.lastX = enemy.x;
      vis.lastY = enemy.y;
    }

    // Local crowd density (0..1): attenuates ground halos / bloom in tight packs.
    // O(n^2) over <= ~100 enemies is a few thousand cheap distance checks.
    if (enemies.length > 0) {
      const crowdR2 = 0.9 * 0.9;
      const crowdAlpha = safeDt > 0 ? 1 - decayFactor(safeDt, 7) : 0;
      for (let i = 0; i < enemies.length; i++) {
        const a = enemies[i];
        const vis = this.enemies.get(a.id);
        if (!vis) continue;
        let neighbors = 0;
        for (let j = 0; j < enemies.length; j++) {
          if (i === j) continue;
          const b = enemies[j];
          const ddx = a.x - b.x;
          const ddy = a.y - b.y;
          if (ddx * ddx + ddy * ddy <= crowdR2) neighbors++;
        }
        const target = clampNumber(neighbors / 3, 0, 1);
        const current = typeof vis.crowd === 'number' && Number.isFinite(vis.crowd) ? vis.crowd : target;
        vis.crowd = safeDt > 0 ? current + (target - current) * crowdAlpha : current;
      }
    }

    // Cleanup enemies that disappeared from simulation state.
    for (const [id, vis] of this.enemies) {
      if (vis.seenGen !== gen) {
        this.enemies.delete(id);
      }
    }
    if (this.pendingScream.size > MAX_PENDING) this.pendingScream.clear();
    if (this.pendingRoar.size > MAX_PENDING) this.pendingRoar.clear();
    if (this.pendingHit.size > MAX_PENDING) this.pendingHit.clear();
    if (this.pendingStagger.size > MAX_PENDING) this.pendingStagger.clear();

    if (safeDt > 0) {
      const flashDecay = decayFactor(safeDt, 20);
      for (let i = 0; i < DEFENDER_SLOTS; i++) {
        if (this.defenderAimTimer[i] > 0) {
          this.defenderAimTimer[i] = Math.max(0, this.defenderAimTimer[i] - safeDt);
        }
        if (this.defenderFlash[i] > 0.001) this.defenderFlash[i] *= flashDecay;
        else this.defenderFlash[i] = 0;
      }
    }
  }

  drawEnemy(cmd: CharacterDrawContext, enemy: Enemy, state: Readonly<GameState>): void {
    if (!cmd || !cmd.ctx || !enemy) return;
    let vis = this.enemies.get(enemy.id);
    if (!vis) {
      vis = this.createVisual(enemy, this.generation);
      this.enemies.set(enemy.id, vis);
    }

    // Resolve attacked barricade lazily (direct draw calls without sync()).
    if (enemy.attackBarricadeId !== null && enemy.attackBarricadeId !== undefined) {
      const bars = state && state.barricades ? state.barricades : [];
      let found = false;
      for (let i = 0; i < bars.length; i++) {
        const bar = bars[i];
        if (bar && bar.id === enemy.attackBarricadeId) {
          found = true;
          if (!vis.attackTarget) vis.attackTarget = { x: bar.x, y: bar.y };
          else {
            vis.attackTarget.x = bar.x;
            vis.attackTarget.y = bar.y;
          }
          const base = cmd.project(enemy.x, enemy.y, 0);
          const ts = cmd.project(bar.x, bar.y, 0);
          if (Number.isFinite(base.x) && Number.isFinite(ts.x) && Math.abs(ts.x - base.x) > 1.5) {
            vis.facing = ts.x > base.x ? 1 : -1;
          } else if (Math.abs(bar.x - enemy.x) > 0.02) {
            vis.facing = bar.x > enemy.x ? 1 : -1;
          }
          break;
        }
      }
      if (!found) vis.attackTarget = null;
    } else {
      vis.attackTarget = null;
    }

    if (!vis.animInited || vis.animTime !== cmd.time) {
      const scream = vis.screamTimer > 0;
      // Reuse the plan computed by sync() for this exact time when still valid.
      const plan: RigPlan =
        vis.planTime === cmd.time && vis.plan && vis.plan.screaming === scream
          ? vis.plan
          : decideRigPlan(enemy, scream);
      vis.plan = plan;
      const animDt = clampNumber(cmd.dt, 0, MAX_DT);
      const moving =
        enemy.moveState === 'moving' && (vis.moveBlend > 0.08 || vis.age < 0.001);
      vis.animator.update({
        time: Number.isFinite(cmd.time) ? cmd.time : 0,
        dt: animDt,
        plan,
        reducedMotion: !!cmd.reducedMotion,
        moving,
        speedScale: clampNumber(vis.speedNorm, 0.35, 1.6),
        facing: vis.facing,
        hitFlash: clampNumber(enemy.hitFlash, 0, 1),
      });
      vis.animTime = cmd.time;
      vis.animInited = true;
    }

    const ctx = cmd.ctx;
    const glow = cmd.glowCtx;
    ctx.save();
    try {
      if (glow) glow.save();
      try {
        drawEnemyFigure(cmd, enemy, vis);
      } finally {
        if (glow) glow.restore();
      }
    } finally {
      ctx.restore();
    }
  }

  drawDefender(
    cmd: CharacterDrawContext,
    slot: number,
    anchor: Vec2,
    aimPoint: Vec2 | null,
    fireFlash: number,
  ): void {
    if (!cmd || !cmd.ctx || !anchor) return;
    const idx = clampNumber(Math.floor(Number.isFinite(slot) ? slot : 0), 0, DEFENDER_SLOTS - 1);
    let aim = aimPoint;
    if (aim && Number.isFinite(aim.x) && Number.isFinite(aim.y)) {
      let stored = this.defenderAim[idx];
      if (!stored) {
        stored = { x: aim.x, y: aim.y };
        this.defenderAim[idx] = stored;
      } else {
        stored.x = aim.x;
        stored.y = aim.y;
      }
    } else if (this.defenderAimTimer[idx] > 0) {
      // Keep tracking the last shot target briefly if the caller omitted aimPoint.
      const stored = this.defenderAim[idx];
      if (stored) aim = stored;
      else aim = null;
    } else {
      aim = null;
    }

    let flash = clampNumber(fireFlash, 0, 1);
    if (this.defenderFlash[idx] > flash) flash = clampNumber(this.defenderFlash[idx], 0, 1);

    const ctx = cmd.ctx;
    const glow = cmd.glowCtx;
    ctx.save();
    try {
      if (glow) glow.save();
      try {
        drawDefenderFigure(cmd, idx, anchor, aim, flash);
      } finally {
        if (glow) glow.restore();
      }
    } finally {
      ctx.restore();
    }
  }

  /* ------------------------------------------------------------------ */

  private createVisual(enemy: Enemy, gen: number): EnemyVisualState {
    const animator = new RigAnimator(enemy.id, enemy.type, enemy.variant);
    const plan = decideRigPlan(enemy, this.pendingScream.has(enemy.id));
    const moving = enemy.moveState === 'moving';
    const vis: EnemyVisualState = {
      id: enemy.id,
      type: enemy.type,
      variant: enemy.variant,
      animator,
      facing: 1,
      age: 0,
      moveBlend: moving ? 1 : 0,
      screamTimer: 0,
      roarTimer: 0,
      bossFlash: 0,
      stagger: 0,
      speedNorm: moving ? 0.75 : 0,
      hitKick: 0,
      attackTarget: null,
      lastX: enemy.x,
      lastY: enemy.y,
      seenGen: gen,
      animTime: -1,
      animInited: false,
      plan,
      crowd: 0,
    };

    const scream = this.pendingScream.get(enemy.id);
    if (scream !== undefined) {
      vis.screamTimer = scream;
      animator.triggerScream(scream);
      this.pendingScream.delete(enemy.id);
    }
    const roar = this.pendingRoar.get(enemy.id);
    if (roar !== undefined) {
      vis.roarTimer = roar;
      vis.bossFlash = 1;
      this.pendingRoar.delete(enemy.id);
    }
    const hit = this.pendingHit.get(enemy.id);
    if (hit !== undefined) {
      vis.hitKick = hit;
      animator.triggerHit(hit);
      this.pendingHit.delete(enemy.id);
    }
    const stagger = this.pendingStagger.get(enemy.id);
    if (stagger !== undefined) {
      vis.stagger = stagger;
      this.pendingStagger.delete(enemy.id);
    }

    return vis;
  }

  private applyHit(id: number, strength: number, stagger: number): void {
    const vis = this.enemies.get(id);
    if (vis) {
      vis.hitKick = Math.max(vis.hitKick, strength);
      vis.stagger = Math.max(vis.stagger, stagger);
      vis.animator.triggerHit(strength);
    } else {
      this.setPending(this.pendingHit, id, strength);
      this.setPending(this.pendingStagger, id, stagger);
    }
  }

  private forgetEnemy(id: number): void {
    this.enemies.delete(id);
    this.pendingScream.delete(id);
    this.pendingRoar.delete(id);
    this.pendingHit.delete(id);
    this.pendingStagger.delete(id);
  }

  private setPending(map: Map<number, number>, id: number, value: number): void {
    const prev = map.get(id);
    if (prev === undefined || value > prev) map.set(id, value);
  }
}
