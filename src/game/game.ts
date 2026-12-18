import {
  ABILITY_DEFS,
  AUTO_REPAIR_FRACTION,
  BARRICADE_TIERS,
  CAMPAIGN_WAVES,
  DEFENDER_BASE_INTERVAL,
  DEFENDER_BASE_DAMAGE,
  DEFENDER_RANGE,
  ENEMIES,
  GRID_H,
  GRID_W,
  START_CORE_HP,
  START_SCRAP,
  TOWERS,
  TOWER_TYPES,
  getBarricadeMaxHp,
  getCoreMaxHp,
  getDefenderCount,
  getTowerLevelDef,
  getWaveClearReward,
} from './config';
import {
  cellCenter,
  getTileKind,
  isBarricadeBuildableCell,
  isInsideGrid,
  TOWER_PADS,
} from './map';
import { buildPathPreview } from './pathfinding';
import { Rng } from './rng';
import { createCombatRuntime, stepCombat, type CombatRuntime } from './combat';
import { buildWave, getWavePreview } from './waves';
import {
  getBarricadeBuildCost,
  getBarricadeRepairCost,
  getBarricadeSellRefund,
  getBarricadeUpgradeCost,
  getBaseUpgradeCost,
  getTowerBuildCost,
  getTowerSellRefund,
  getTowerUpgradeCost,
  isTowerUnlocked,
  isValidTrack,
} from './economy';
import { isValidRunSave } from './save';
import type {
  AbilityId,
  ActionError,
  ActionResult,
  Barricade,
  BarricadeTier,
  BaseState,
  BaseTrack,
  CellCoord,
  GameEvent,
  GameState,
  PathPreview,
  RunSaveV1,
  ToolId,
  Tower,
  TowerLevel,
  TowerType,
  Vec2,
  WavePreview,
  WaveRuntime,
} from './types';

const MAX_SUBSTEP = 1 / 60;
/** Above this many sub-steps (~27 minutes of simulation) switch to fixed 1/60 steps until the wave ends. */
const MAX_SPLIT_STEPS = 100_000;
const REMAINDER_EPSILON = 1e-12;

function fail(reason: ActionError, message: string): ActionResult {
  return { ok: false, reason, message };
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function createInitialBaseState(): BaseState {
  const levels: Record<BaseTrack, number> = { fortify: 0, armory: 0, survivors: 0 };
  const maxHp = getCoreMaxHp(levels);
  return { hp: START_CORE_HP, maxHp, levels };
}

export class Game {
  readonly state: GameState;
  private events: GameEvent[] = [];
  private rng: Rng;
  private runtime: CombatRuntime | null = null;

  constructor(init?: { save?: RunSaveV1 | null; seed?: number }) {
    const save = init?.save ?? null;
    if (save && isValidRunSave(save)) {
      this.state = Game.stateFromSave(save);
      this.rng = new Rng(this.state.rngState >>> 0);
      this.state.rngState = this.rng.state >>> 0;
    } else {
      const seed = (init?.seed !== undefined ? init.seed : Math.floor(Math.random() * 0xffffffff)) >>> 0;
      this.rng = new Rng(seed);
      this.state = {
        phase: 'prep',
        endless: false,
        wave: 1,
        scrap: START_SCRAP,
        base: createInitialBaseState(),
        barricades: [],
        towers: [],
        enemies: [],
        projectiles: [],
        heatZones: [],
        abilities: { cooldown: { flare: 0, overdrive: 0 }, overdriveTimer: 0 },
        waveRuntime: null,
        stats: { kills: 0, scrapEarned: 0, barricadesLost: 0, enemiesBreached: 0, timePlayed: 0 },
        seed,
        rngState: this.rng.state >>> 0,
        nextId: 1,
        totalTime: 0,
      };
    }
  }

  private static stateFromSave(save: RunSaveV1): GameState {
    const s = cloneJson(save);
    const levels: Record<BaseTrack, number> = {
      fortify: s.base.levels.fortify,
      armory: s.base.levels.armory,
      survivors: s.base.levels.survivors,
    };
    return {
      phase: 'prep',
      endless: s.endless,
      wave: s.wave,
      scrap: s.scrap,
      base: { hp: s.base.hp, maxHp: s.base.maxHp, levels },
      barricades: s.barricades.map((b) => ({ ...b, cell: { ...b.cell } })),
      towers: s.towers.map((t) => ({ ...t, cell: { ...t.cell } })),
      enemies: [],
      projectiles: [],
      heatZones: [],
      abilities: { cooldown: { flare: 0, overdrive: 0 }, overdriveTimer: 0 },
      waveRuntime: null,
      stats: { ...s.stats },
      seed: s.seed,
      rngState: s.rngState >>> 0,
      nextId: s.nextId,
      totalTime: s.totalTime,
    };
  }

  static newGame(seed?: number): Game {
    return new Game({ seed });
  }

  static fromSave(save: RunSaveV1): Game {
    return new Game({ save });
  }

  /* ---------------------------------------------------------------- */
  /* Events & simulation loop                                          */
  /* ---------------------------------------------------------------- */

  private emit(event: GameEvent): void {
    this.events.push(event);
  }

  private syncRng(): void {
    this.state.rngState = this.rng.state >>> 0;
  }

  /** Returns a copy of queued events and clears the queue. */
  drainEvents(): GameEvent[] {
    const out = this.events.slice();
    this.events.length = 0;
    return out;
  }

  /** Advances combat simulation. No-op unless phase === 'combat'. */
  update(dt: number): void {
    if (this.state.phase !== 'combat') return;
    if (!Number.isFinite(dt) || dt <= 0) return;
    // Split normal dt into equal sub-steps no larger than 1/60s. For enormous
    // finite dt, take fixed 1/60s steps until the wave ends (phase change ends
    // the loop): this keeps every sub-step <= 1/60 and makes update(1e6)
    // identical to repeating update(1/60), without millions of post-wave no-ops.
    const steps = Math.ceil(dt / MAX_SUBSTEP - 1e-9);
    if (Number.isFinite(steps) && steps <= MAX_SPLIT_STEPS) {
      const h = dt / steps;
      for (let i = 0; i < steps; i += 1) {
        if (this.state.phase !== 'combat') break;
        if (this.advanceSubstep(h)) break;
      }
    } else {
      let remaining = dt;
      while (remaining > 0 && this.state.phase === 'combat') {
        if (this.advanceSubstep(MAX_SUBSTEP)) break;
        remaining -= MAX_SUBSTEP;
        if (remaining < REMAINDER_EPSILON) remaining = 0;
      }
    }
  }

  /** Advances one sub-step; returns true when the wave ended (prep/victory/defeat). */
  private advanceSubstep(h: number): boolean {
    if (!this.runtime) this.runtime = createCombatRuntime(this.state);
    this.state.totalTime += h;
    this.state.stats.timePlayed += h;
    stepCombat(this.state, this.runtime, h, (e) => this.emit(e), this.rng);
    this.syncRng();

    if (this.state.base.hp <= 0) {
      this.handleDefeat();
      return true;
    }
    if (this.isWaveCleared()) {
      this.handleWaveClear();
      return true;
    }
    return false;
  }

  private isWaveCleared(): boolean {
    const rt = this.state.waveRuntime;
    if (!rt) return false;
    return rt.nextIndex >= rt.entries.length && this.state.enemies.length === 0;
  }

  private clearField(): void {
    this.state.enemies = [];
    this.state.projectiles = [];
    this.state.heatZones = [];
    this.state.waveRuntime = null;
    this.runtime = null;
    this.state.abilities.overdriveTimer = 0;
    for (const t of this.state.towers) {
      t.cooldown = 0;
      t.targetId = null;
      t.ramp = 0;
    }
  }

  private handleDefeat(): void {
    const wave = this.state.wave;
    this.state.base.hp = 0;
    this.state.phase = 'defeat';
    this.state.abilities.cooldown.flare = Math.max(0, this.state.abilities.cooldown.flare);
    this.clearField();
    this.state.waveRuntime = null;
    this.emit({ type: 'defeat', wave, kills: this.state.stats.kills });
  }

  private handleWaveClear(): void {
    const wave = this.state.wave;
    const reward = getWaveClearReward(wave);
    this.state.scrap += reward;
    this.state.stats.scrapEarned += reward;

    for (const b of this.state.barricades) {
      const heal = Math.ceil(b.maxHp * AUTO_REPAIR_FRACTION);
      b.hp = Math.min(b.maxHp, b.hp + heal);
    }

    const isFinal = !this.state.endless && wave >= CAMPAIGN_WAVES;
    const nextWave: number | null = isFinal ? null : wave + 1;

    this.clearField();
    this.emit({ type: 'waveClear', wave, reward, nextWave });

    if (isFinal) {
      this.state.phase = 'victory';
      this.emit({ type: 'victory', wave });
    } else {
      this.state.phase = 'prep';
      this.state.wave = wave + 1;
    }
  }

  /* ---------------------------------------------------------------- */
  /* Prep actions                                                      */
  /* ---------------------------------------------------------------- */

  private requirePrep(): ActionResult | null {
    if (this.state.phase !== 'prep') {
      const message =
        this.state.phase === 'combat' ? '전투 중에는 건설·강화·철거·보수를 할 수 없습니다.' : '정비 단계에서만 가능합니다.';
      return fail('not_prep', message);
    }
    return null;
  }

  placeBarricade(cell: CellCoord): ActionResult {
    const guard = this.requirePrep();
    if (guard) return guard;
    if (!cell || !isInsideGrid(cell.x, cell.y) || !isBarricadeBuildableCell(cell.x, cell.y)) {
      return fail('invalid_cell', '이곳에는 바리게이트를 세울 수 없습니다.');
    }
    if (this.getBarricadeAt(cell) || this.getTowerAt(cell)) {
      return fail('occupied', '이미 구조물이 있는 칸입니다.');
    }
    const cost = getBarricadeBuildCost();
    if (this.state.scrap < cost) return fail('insufficient_scrap', '잔해가 부족합니다.');
    this.state.scrap -= cost;
    const id = this.nextId();
    const center = cellCenter(cell);
    const maxHp = getBarricadeMaxHp(1, this.state.base.levels.fortify);
    const barricade: Barricade = {
      id,
      tier: 1,
      cell: { x: cell.x, y: cell.y },
      x: center.x,
      y: center.y,
      hp: maxHp,
      maxHp,
      totalInvested: cost,
    };
    this.state.barricades.push(barricade);
    this.emit({ type: 'barricadeBuilt', id, tier: 1, x: barricade.x, y: barricade.y });
    return { ok: true, cost };
  }

  upgradeBarricade(id: number): ActionResult {
    const guard = this.requirePrep();
    if (guard) return guard;
    const b = this.state.barricades.find((item) => item.id === id);
    if (!b) return fail('not_found', '바리게이트를 찾을 수 없습니다.');
    const cost = getBarricadeUpgradeCost(b.tier);
    if (cost === null) return fail('max_level', '이미 최대 단계입니다.');
    if (this.state.scrap < cost) return fail('insufficient_scrap', '잔해가 부족합니다.');
    this.state.scrap -= cost;
    const newTier = (b.tier + 1) as BarricadeTier;
    b.tier = newTier;
    b.totalInvested += cost;
    b.maxHp = getBarricadeMaxHp(newTier, this.state.base.levels.fortify);
    b.hp = b.maxHp;
    this.emit({ type: 'barricadeUpgraded', id: b.id, tier: newTier, x: b.x, y: b.y });
    return { ok: true, cost };
  }

  sellBarricade(id: number): ActionResult {
    const guard = this.requirePrep();
    if (guard) return guard;
    const index = this.state.barricades.findIndex((item) => item.id === id);
    if (index < 0) return fail('not_found', '바리게이트를 찾을 수 없습니다.');
    const b = this.state.barricades[index];
    const refund = getBarricadeSellRefund(b.totalInvested);
    this.state.barricades.splice(index, 1);
    this.state.scrap += refund;
    this.emit({ type: 'barricadeSold', id: b.id, x: b.x, y: b.y, refund });
    return { ok: true, refund };
  }

  buildTower(cell: CellCoord, type: TowerType): ActionResult {
    const guard = this.requirePrep();
    if (guard) return guard;
    if (!cell || !isInsideGrid(cell.x, cell.y) || getTileKind(cell.x, cell.y) !== 'pad') {
      return fail('invalid_cell', '포탑은 지정된 패드에만 세울 수 있습니다.');
    }
    const pad = TOWER_PADS.find((p) => p.cell.x === cell.x && p.cell.y === cell.y);
    if (!pad) return fail('invalid_cell', '포탑은 지정된 패드에만 세울 수 있습니다.');
    if (!TOWER_TYPES.includes(type) || !TOWERS[type]) {
      return fail('invalid_cell', '알 수 없는 포탑 종류입니다.');
    }
    if (this.getTowerAt(cell)) return fail('occupied', '이미 포탑이 있는 패드입니다.');
    if (!isTowerUnlocked(type, this.state.base.levels.armory)) {
      const need = TOWERS[type].unlockArmoryLevel;
      return fail('locked', `${TOWERS[type].label}은(는) 무기고 Lv${need}에서 해금됩니다.`);
    }
    const cost = getTowerBuildCost(type);
    if (this.state.scrap < cost) return fail('insufficient_scrap', '잔해가 부족합니다.');
    this.state.scrap -= cost;
    const id = this.nextId();
    const tower: Tower = {
      id,
      type,
      level: 1,
      padIndex: pad.index,
      cell: { x: cell.x, y: cell.y },
      x: pad.x,
      y: pad.y,
      cooldown: 0,
      targetId: null,
      angle: 0,
      ramp: 0,
      totalInvested: cost,
    };
    this.state.towers.push(tower);
    this.emit({
      type: 'towerBuilt',
      id,
      towerType: type,
      level: 1,
      padIndex: pad.index,
      x: pad.x,
      y: pad.y,
    });
    return { ok: true, cost };
  }

  upgradeTower(id: number): ActionResult {
    const guard = this.requirePrep();
    if (guard) return guard;
    const t = this.state.towers.find((item) => item.id === id);
    if (!t) return fail('not_found', '포탑을 찾을 수 없습니다.');
    const cost = getTowerUpgradeCost(t.type, t.level);
    if (cost === null) return fail('max_level', '이미 최대 레벨입니다.');
    if (this.state.scrap < cost) return fail('insufficient_scrap', '잔해가 부족합니다.');
    this.state.scrap -= cost;
    t.level = (t.level + 1) as TowerLevel;
    t.totalInvested += cost;
    this.emit({ type: 'towerUpgraded', id: t.id, towerType: t.type, level: t.level, x: t.x, y: t.y });
    return { ok: true, cost };
  }

  sellTower(id: number): ActionResult {
    const guard = this.requirePrep();
    if (guard) return guard;
    const index = this.state.towers.findIndex((item) => item.id === id);
    if (index < 0) return fail('not_found', '포탑을 찾을 수 없습니다.');
    const t = this.state.towers[index];
    const refund = getTowerSellRefund(t.totalInvested);
    this.state.towers.splice(index, 1);
    this.state.scrap += refund;
    this.emit({ type: 'towerSold', id: t.id, towerType: t.type, x: t.x, y: t.y, refund });
    return { ok: true, refund };
  }

  repairAllBarricades(): ActionResult {
    const guard = this.requirePrep();
    if (guard) return guard;
    const cost = getBarricadeRepairCost(this.state.barricades);
    if (cost <= 0) return fail('nothing_to_repair', '보수할 바리게이트가 없습니다.');
    if (this.state.scrap < cost) return fail('insufficient_scrap', '잔해가 부족합니다.');
    let repaired = 0;
    for (const b of this.state.barricades) {
      if (b.hp < b.maxHp) repaired += 1;
      b.hp = b.maxHp;
    }
    this.state.scrap -= cost;
    this.emit({ type: 'repairAll', cost, repaired });
    return { ok: true, cost };
  }

  upgradeBase(track: BaseTrack): ActionResult {
    const guard = this.requirePrep();
    if (guard) return guard;
    if (!isValidTrack(track)) return fail('unknown', '알 수 없는 기지 강화입니다.');
    const level = this.state.base.levels[track];
    const cost = getBaseUpgradeCost(track, level);
    if (cost === null) return fail('max_level', '이미 최대 레벨입니다.');
    if (this.state.scrap < cost) return fail('insufficient_scrap', '잔해가 부족합니다.');
    this.state.scrap -= cost;
    const newLevel = level + 1;
    this.state.base.levels[track] = newLevel;

    if (track === 'fortify') {
      const oldMax = this.state.base.maxHp;
      const newMax = getCoreMaxHp(this.state.base.levels);
      const oldHp = this.state.base.hp;
      this.state.base.maxHp = newMax;
      // Raised max HP also raises current HP by the same delta (never lowers it).
      const grownHp = Math.min(newMax, oldHp + Math.max(0, newMax - oldMax));
      this.state.base.hp = Math.max(oldHp, grownHp);
      for (const b of this.state.barricades) {
        const oldBMax = b.maxHp;
        const newBMax = getBarricadeMaxHp(b.tier, this.state.base.levels.fortify);
        const oldBHp = b.hp;
        b.maxHp = newBMax;
        const grownBHp = Math.min(newBMax, oldBHp + Math.max(0, newBMax - oldBMax));
        b.hp = Math.max(oldBHp, grownBHp);
      }
    }

    this.emit({ type: 'baseUpgraded', track, level: newLevel, cost });
    return { ok: true, cost };
  }

  /* ---------------------------------------------------------------- */
  /* Combat phase transitions & abilities                              */
  /* ---------------------------------------------------------------- */

  startWave(): ActionResult {
    if (this.state.phase !== 'prep') {
      return fail('wrong_phase', this.state.phase === 'combat' ? '이미 전투 중입니다.' : '지금은 웨이브를 시작할 수 없습니다.');
    }
    const wave = this.state.wave;
    const def = buildWave(wave, this.state.endless);
    const rt: WaveRuntime = {
      wave,
      name: def.name,
      isBoss: def.isBoss,
      entries: def.entries,
      nextIndex: 0,
      elapsed: 0,
      total: def.entries.length,
      killed: 0,
      breached: 0,
    };
    this.state.waveRuntime = rt;
    this.state.phase = 'combat';
    this.state.enemies = [];
    this.state.projectiles = [];
    this.state.heatZones = [];
    this.state.abilities.cooldown.flare = 0;
    this.state.abilities.cooldown.overdrive = 0;
    this.state.abilities.overdriveTimer = 0;
    for (const t of this.state.towers) {
      t.cooldown = 0;
      t.targetId = null;
      t.ramp = 0;
    }
    this.runtime = createCombatRuntime(this.state);
    this.emit({ type: 'waveStart', wave, total: rt.total, isBoss: def.isBoss, name: def.name });
    return { ok: true };
  }

  continueEndless(): ActionResult {
    if (this.state.phase !== 'victory') {
      return fail('wrong_phase', '승리 후에만 잔존 모드를 시작할 수 있습니다.');
    }
    this.state.endless = true;
    this.state.wave = CAMPAIGN_WAVES + 1;
    this.state.phase = 'prep';
    this.clearField();
    this.state.waveRuntime = null;
    this.state.abilities.cooldown.flare = 0;
    this.state.abilities.cooldown.overdrive = 0;
    return { ok: true };
  }

  useAbility(ability: AbilityId, target?: Vec2): ActionResult {
    if (this.state.phase !== 'combat') {
      return fail('not_combat', '전투 중에만 능력을 사용할 수 있습니다.');
    }
    const def = ABILITY_DEFS[ability];
    if (!def) return fail('unknown', '알 수 없는 능력입니다.');
    if (this.state.abilities.cooldown[ability] > 0) {
      const remaining = Math.ceil(this.state.abilities.cooldown[ability]);
      return fail('cooldown', `${def.label} 쿨다운 중입니다 (${remaining}초).`);
    }

    if (ability === 'flare') {
      if (
        !target ||
        !Number.isFinite(target.x) ||
        !Number.isFinite(target.y) ||
        target.x < 0 ||
        target.x > GRID_W ||
        target.y < 0 ||
        target.y > GRID_H
      ) {
        return fail('invalid_target', '섬광탄을 터뜨릴 지점을 지정하세요.');
      }
      const radius = def.radius ?? 2.3;
      const stunDuration = def.stunDuration ?? 2.5;
      const bossStunDuration = def.bossStunDuration ?? 1;
      for (const enemy of this.state.enemies) {
        const dx = enemy.x - target.x;
        const dy = enemy.y - target.y;
        if (dx * dx + dy * dy > radius * radius) continue;
        const duration = ENEMIES[enemy.type].isBoss ? bossStunDuration : stunDuration;
        if (enemy.stunTimer < duration) {
          enemy.stunTimer = duration;
          enemy.moveState = 'stunned';
          enemy.attackBarricadeId = null;
          enemy.attackTimer = 0;
        }
      }
      this.state.abilities.cooldown.flare = def.cooldown;
      this.emit({
        type: 'abilityFlare',
        x: target.x,
        y: target.y,
        radius,
        stunDuration,
      });
      return { ok: true };
    }

    if (ability === 'overdrive') {
      const duration = def.duration ?? 6;
      this.state.abilities.overdriveTimer = duration;
      this.state.abilities.cooldown.overdrive = def.cooldown;
      this.emit({ type: 'abilityOverdrive', duration });
      return { ok: true };
    }

    return fail('unknown', '알 수 없는 능력입니다.');
  }

  /* ---------------------------------------------------------------- */
  /* Queries                                                           */
  /* ---------------------------------------------------------------- */

  getUpcomingWave(): WavePreview {
    return getWavePreview(this.state.wave, this.state.endless);
  }

  getValidCells(tool: ToolId): CellCoord[] {
    const out: CellCoord[] = [];
    if (tool === 'barricade') {
      for (let y = 0; y < GRID_H; y += 1) {
        for (let x = 0; x < GRID_W; x += 1) {
          if (!isBarricadeBuildableCell(x, y)) continue;
          if (this.getBarricadeAt({ x, y }) || this.getTowerAt({ x, y })) continue;
          out.push({ x, y });
        }
      }
      return out;
    }
    if (!TOWER_TYPES.includes(tool)) return out;
    if (!isTowerUnlocked(tool, this.state.base.levels.armory)) return out;
    for (const pad of TOWER_PADS) {
      if (this.getTowerAt(pad.cell)) continue;
      out.push({ x: pad.cell.x, y: pad.cell.y });
    }
    return out;
  }

  getPathPreview(extraBarricadeCell?: CellCoord | null): PathPreview {
    let extra: CellCoord | null = null;
    if (
      extraBarricadeCell &&
      isInsideGrid(extraBarricadeCell.x, extraBarricadeCell.y) &&
      isBarricadeBuildableCell(extraBarricadeCell.x, extraBarricadeCell.y) &&
      !this.getBarricadeAt(extraBarricadeCell) &&
      !this.getTowerAt(extraBarricadeCell)
    ) {
      extra = { x: extraBarricadeCell.x, y: extraBarricadeCell.y };
    }
    return buildPathPreview(this.state.barricades, this.state.base.levels.fortify, extra);
  }

  getRepairCost(): number {
    return getBarricadeRepairCost(this.state.barricades);
  }

  getBarricadeAt(cell: CellCoord): Barricade | undefined {
    if (!cell) return undefined;
    return this.state.barricades.find((b) => b.cell.x === cell.x && b.cell.y === cell.y);
  }

  getTowerAt(cell: CellCoord): Tower | undefined {
    if (!cell) return undefined;
    return this.state.towers.find((t) => t.cell.x === cell.x && t.cell.y === cell.y);
  }

  toSave(): RunSaveV1 | null {
    if (this.state.phase !== 'prep') return null;
    this.syncRng();
    const save: RunSaveV1 = {
      version: 1,
      savedAt: Date.now(),
      seed: this.state.seed,
      rngState: this.state.rngState,
      wave: this.state.wave,
      endless: this.state.endless,
      scrap: this.state.scrap,
      base: {
        hp: this.state.base.hp,
        maxHp: this.state.base.maxHp,
        levels: { ...this.state.base.levels },
      },
      barricades: this.state.barricades.map((b) => ({ ...b, cell: { ...b.cell } })),
      towers: this.state.towers.map((t) => ({ ...t, cell: { ...t.cell } })),
      stats: { ...this.state.stats },
      nextId: this.state.nextId,
      totalTime: this.state.totalTime,
    };
    return cloneJson(save);
  }

  private nextId(): number {
    const id = this.state.nextId;
    this.state.nextId += 1;
    return id;
  }
}

/* Re-exported helpers for tests/UI convenience (pure references, no extra state). */
export { DEFENDER_BASE_DAMAGE, DEFENDER_BASE_INTERVAL, DEFENDER_RANGE, getDefenderCount, getTowerLevelDef };
