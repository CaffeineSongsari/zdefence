import { describe, expect, it } from 'vitest';
import {
  CAMPAIGN_WAVES,
  DEFAULT_META,
  DEFAULT_SETTINGS,
  ENEMIES,
} from '../../src/game/config';
import { Game } from '../../src/game/game';
import { TOWER_PADS } from '../../src/game/map';
import {
  clearRunSave,
  loadMeta,
  loadRunSave,
  writeMeta,
  writeRunSave,
  type StorageLike,
} from '../../src/game/save';
import type { Enemy, GameState, MetaData, Settings } from '../../src/game/types';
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
  sanitizeSettingsPatch,
  withTutorialSeen,
} from '../../src/integration/state';

class MemoryStorage implements StorageLike {
  readonly data = new Map<string, string>();

  getItem(key: string): string | null {
    return this.data.has(key) ? (this.data.get(key) as string) : null;
  }

  setItem(key: string, value: string): void {
    this.data.set(key, String(value));
  }

  removeItem(key: string): void {
    this.data.delete(key);
  }
}

function makeEnemy(type: Enemy['type'], overrides: Partial<Enemy> = {}): Enemy {
  return {
    id: 1,
    type,
    variant: 'normal',
    x: 1,
    y: 1,
    hp: ENEMIES[type].hp,
    maxHp: ENEMIES[type].hp,
    speed: ENEMIES[type].speed,
    radius: ENEMIES[type].radius,
    moveState: 'moving',
    attackBarricadeId: null,
    attackTimer: 0,
    stunTimer: 0,
    slowTimer: 0,
    slowFactor: 0,
    hasteTimer: 0,
    hasteFactor: 0,
    enraged: false,
    bossPhase: 1,
    limbs: { leftArm: true, rightArm: true, leftLeg: true, rightLeg: true },
    limbIntegrity: { leftArm: 1, rightArm: 1, leftLeg: 1, rightLeg: 1 },
    hitFlash: 0,
    burning: false,
    ...overrides,
  };
}

function makeState(overrides: Partial<GameState> = {}): GameState {
  return {
    phase: 'prep',
    endless: false,
    wave: 1,
    scrap: 100,
    base: { hp: 100, maxHp: 100, levels: { fortify: 0, armory: 0, survivors: 0 } },
    barricades: [],
    towers: [],
    enemies: [],
    projectiles: [],
    heatZones: [],
    abilities: { cooldown: { flare: 0, overdrive: 0 }, overdriveTimer: 0 },
    waveRuntime: null,
    stats: { kills: 0, scrapEarned: 0, barricadesLost: 0, enemiesBreached: 0, timePlayed: 0 },
    seed: 1,
    rngState: 1,
    nextId: 1,
    totalTime: 0,
    ...overrides,
  };
}

const META: MetaData = { bestWave: 2, clears: 1, totalKills: 10, tutorialSeen: true };

describe('createDefaultUi', () => {
  it('fills every default field', () => {
    const ui = createDefaultUi(DEFAULT_META, DEFAULT_SETTINGS);
    expect(ui).toEqual({
      screen: 'title',
      paused: false,
      speed: 1,
      activeTool: null,
      activeAbility: null,
      selected: null,
      basePanelOpen: false,
      modal: null,
      hasSave: false,
      settings: DEFAULT_SETTINGS,
      meta: DEFAULT_META,
      tutorialVisible: false,
    });
  });

  it('keeps references to the supplied meta and settings', () => {
    const meta: MetaData = { ...DEFAULT_META };
    const settings: Settings = { ...DEFAULT_SETTINGS };
    const ui = createDefaultUi(meta, settings);
    expect(ui.meta).toBe(meta);
    expect(ui.settings).toBe(settings);
  });

  it('shallow-merges overrides last without mutating inputs', () => {
    const meta: MetaData = { ...DEFAULT_META };
    const settings: Settings = { ...DEFAULT_SETTINGS };
    const overrides = {
      screen: 'playing' as const,
      paused: true,
      speed: 2 as const,
      activeTool: 'pistol' as const,
      activeAbility: 'flare' as const,
      selected: { kind: 'tower' as const, id: 7 },
      basePanelOpen: true,
      modal: 'pause' as const,
      hasSave: true,
      tutorialVisible: true,
    };
    const snapshot = JSON.parse(JSON.stringify(overrides));
    const ui = createDefaultUi(meta, settings, overrides);
    expect(ui).toEqual({
      screen: 'playing',
      paused: true,
      speed: 2,
      activeTool: 'pistol',
      activeAbility: 'flare',
      selected: { kind: 'tower', id: 7 },
      basePanelOpen: true,
      modal: 'pause',
      hasSave: true,
      settings,
      meta,
      tutorialVisible: true,
    });
    expect(overrides).toEqual(snapshot);
  });

  it('applies partial overrides and leaves other defaults intact', () => {
    const ui = createDefaultUi(DEFAULT_META, DEFAULT_SETTINGS, { speed: 2 });
    expect(ui.speed).toBe(2);
    expect(ui.screen).toBe('title');
    expect(ui.paused).toBe(false);
    expect(ui.settings).toBe(DEFAULT_SETTINGS);
    expect(createDefaultUi(DEFAULT_META, DEFAULT_SETTINGS, {})).toEqual(
      createDefaultUi(DEFAULT_META, DEFAULT_SETTINGS),
    );
  });
});

describe('sanitizeSettingsPatch', () => {
  it('returns an empty object for null/undefined/empty patches', () => {
    expect(sanitizeSettingsPatch(null)).toEqual({});
    expect(sanitizeSettingsPatch(undefined)).toEqual({});
    expect(sanitizeSettingsPatch({})).toEqual({});
  });

  it('keeps valid known keys', () => {
    const patch: Partial<Settings> = {
      volume: 0.25,
      muted: true,
      grain: false,
      shake: true,
      reducedMotion: true,
    };
    expect(sanitizeSettingsPatch(patch)).toEqual(patch);
    expect(sanitizeSettingsPatch({ volume: 0, muted: false, grain: true, shake: false, reducedMotion: false })).toEqual({
      volume: 0,
      muted: false,
      grain: true,
      shake: false,
      reducedMotion: false,
    });
  });

  it('clamps volume to 0..1', () => {
    expect(sanitizeSettingsPatch({ volume: -1 })).toEqual({ volume: 0 });
    expect(sanitizeSettingsPatch({ volume: 2 })).toEqual({ volume: 1 });
    expect(sanitizeSettingsPatch({ volume: 0.0001 })).toEqual({ volume: 0.0001 });
    expect(sanitizeSettingsPatch({ volume: 1 })).toEqual({ volume: 1 });
    expect(sanitizeSettingsPatch({ volume: 0 })).toEqual({ volume: 0 });
  });

  it('ignores non-finite and non-number volume values', () => {
    expect(sanitizeSettingsPatch({ volume: Number.NaN })).toEqual({});
    expect(sanitizeSettingsPatch({ volume: Number.POSITIVE_INFINITY })).toEqual({});
    expect(sanitizeSettingsPatch({ volume: Number.NEGATIVE_INFINITY })).toEqual({});
    expect(sanitizeSettingsPatch({ volume: '0.5' as unknown as number })).toEqual({});
    expect(sanitizeSettingsPatch({ volume: null as unknown as number })).toEqual({});
    expect(sanitizeSettingsPatch({ volume: true as unknown as number })).toEqual({});
  });

  it('keeps booleans only when typeof boolean', () => {
    const bad = {
      muted: 1,
      grain: 0,
      shake: 'true',
      reducedMotion: null,
    } as unknown as Partial<Settings>;
    expect(sanitizeSettingsPatch(bad)).toEqual({});
    const withUndefined = {
      muted: undefined,
      grain: undefined,
      shake: undefined,
      reducedMotion: undefined,
    } as Partial<Settings>;
    expect(sanitizeSettingsPatch(withUndefined)).toEqual({});
  });

  it('drops unknown keys and mixed invalid values', () => {
    const patch = {
      volume: 5,
      muted: 'yes',
      grain: true,
      shake: 0,
      reducedMotion: false,
      extra: 'nope',
      another: 123,
    } as unknown as Partial<Settings>;
    expect(sanitizeSettingsPatch(patch)).toEqual({ volume: 1, grain: true, reducedMotion: false });
  });

  it('does not mutate the input patch', () => {
    const patch = { volume: 4, grain: false, bogus: true } as unknown as Partial<Settings>;
    const snapshot = { ...patch };
    const out = sanitizeSettingsPatch(patch);
    expect(out).not.toBe(patch);
    expect(patch).toEqual(snapshot);
  });
});

describe('mergeSettings', () => {
  it('returns a new object even for empty patches', () => {
    const current: Settings = { ...DEFAULT_SETTINGS };
    const mergedNull = mergeSettings(current, null);
    const mergedUndefined = mergeSettings(current, undefined);
    const mergedEmpty = mergeSettings(current, {});
    expect(mergedNull).not.toBe(current);
    expect(mergedUndefined).not.toBe(current);
    expect(mergedEmpty).not.toBe(current);
    expect(mergedNull).toEqual(current);
    expect(mergedUndefined).toEqual(current);
    expect(mergedEmpty).toEqual(current);
  });

  it('applies sanitized patches and leaves current untouched', () => {
    const current: Settings = { ...DEFAULT_SETTINGS };
    const snapshot = { ...current };
    const merged = mergeSettings(current, {
      volume: 5,
      grain: false,
      muted: 'nope' as unknown as boolean,
      bogus: 1,
    } as unknown as Partial<Settings>);
    expect(merged).toEqual({
      volume: 1,
      muted: false,
      grain: false,
      shake: true,
      reducedMotion: false,
    });
    expect(current).toEqual(snapshot);
  });

  it('can turn flags off and volume down without losing other fields', () => {
    const current: Settings = { volume: 0.7, muted: false, grain: true, shake: true, reducedMotion: false };
    const merged = mergeSettings(current, { volume: -3, shake: false, reducedMotion: true });
    expect(merged).toEqual({ volume: 0, muted: false, grain: true, shake: false, reducedMotion: true });
  });
});

describe('effectsFromSettings', () => {
  it('copies the three effect flags as booleans', () => {
    const src = { grain: true, shake: false, reducedMotion: true };
    const fx = effectsFromSettings(src);
    expect(fx).toEqual({ grain: true, shake: false, reducedMotion: true });
    expect(fx).not.toBe(src);
  });

  it('coerces truthy/falsy values to booleans', () => {
    const fx = effectsFromSettings({
      grain: 1,
      shake: 0,
      reducedMotion: undefined,
    } as unknown as Pick<Settings, 'grain' | 'shake' | 'reducedMotion'>);
    expect(fx).toEqual({ grain: true, shake: false, reducedMotion: false });
    expect(typeof fx.grain).toBe('boolean');
    expect(typeof fx.shake).toBe('boolean');
    expect(typeof fx.reducedMotion).toBe('boolean');
  });
});

describe('meta transitions', () => {
  it('metaAfterWaveClear returns a new object and updates bestWave (floored) and totalKills', () => {
    const meta: MetaData = { bestWave: 2, clears: 1, totalKills: 10, tutorialSeen: true };
    const snapshot = { ...meta };
    const next = metaAfterWaveClear(meta, 4.9, 7.8);
    expect(next).not.toBe(meta);
    expect(next).toEqual({ bestWave: 4, clears: 1, totalKills: 17, tutorialSeen: true });
    expect(meta).toEqual(snapshot);
  });

  it('metaAfterWaveClear keeps the higher bestWave and guards invalid wave/kills', () => {
    expect(metaAfterWaveClear(META, 1, 0)).toEqual({ ...META, bestWave: 2, totalKills: 10 });
    expect(metaAfterWaveClear(META, -5, 0).bestWave).toBe(2);
    expect(metaAfterWaveClear(META, Number.NaN, 0).bestWave).toBe(2);
    expect(metaAfterWaveClear(META, Number.POSITIVE_INFINITY, 0).bestWave).toBe(2);
    expect(metaAfterWaveClear(META, 3, -9).totalKills).toBe(10);
    expect(metaAfterWaveClear(META, 3, Number.NaN).totalKills).toBe(10);
    expect(metaAfterWaveClear(META, 3, Number.POSITIVE_INFINITY).totalKills).toBe(10);
    expect(metaAfterWaveClear(META, 3, 2.9).totalKills).toBe(12);
    expect(metaAfterWaveClear(META, 3, 2.9).bestWave).toBe(3);
  });

  it('metaAfterVictory bumps bestWave to at least CAMPAIGN_WAVES, increments clears and adds kills', () => {
    const meta: MetaData = { bestWave: 11, clears: 0, totalKills: 100, tutorialSeen: false };
    const snapshot = { ...meta };
    const next = metaAfterVictory(meta, 12, 55);
    expect(next).not.toBe(meta);
    expect(next).toEqual({ bestWave: CAMPAIGN_WAVES, clears: 1, totalKills: 155, tutorialSeen: false });
    expect(meta).toEqual(snapshot);
    expect(CAMPAIGN_WAVES).toBe(12);
  });

  it('metaAfterVictory handles low wave, higher existing bestWave, endless waves and invalid deltas', () => {
    expect(metaAfterVictory({ bestWave: 0, clears: 2, totalKills: 0, tutorialSeen: true }, 3, 4)).toEqual({
      bestWave: CAMPAIGN_WAVES,
      clears: 3,
      totalKills: 4,
      tutorialSeen: true,
    });
    expect(metaAfterVictory({ bestWave: 20, clears: 1, totalKills: 5, tutorialSeen: false }, 5, 0).bestWave).toBe(20);
    expect(metaAfterVictory({ bestWave: 0, clears: 0, totalKills: 5, tutorialSeen: false }, 15, 0).bestWave).toBe(15);
    expect(metaAfterVictory({ bestWave: 0, clears: 0, totalKills: 5, tutorialSeen: false }, Number.NaN, -3)).toEqual({
      bestWave: CAMPAIGN_WAVES,
      clears: 1,
      totalKills: 5,
      tutorialSeen: false,
    });
  });

  it('metaAfterDefeat updates bestWave and totalKills only', () => {
    const meta: MetaData = { bestWave: 2, clears: 3, totalKills: 100, tutorialSeen: true };
    const snapshot = { ...meta };
    const next = metaAfterDefeat(meta, 6.8, 9.9);
    expect(next).not.toBe(meta);
    expect(next).toEqual({ bestWave: 6, clears: 3, totalKills: 109, tutorialSeen: true });
    expect(meta).toEqual(snapshot);
    expect(metaAfterDefeat(meta, 1, 0)).toEqual(meta);
    expect(metaAfterDefeat(meta, -2, 0).bestWave).toBe(2);
    expect(metaAfterDefeat(meta, Number.NaN, Number.NaN)).toEqual(meta);
    expect(metaAfterDefeat(meta, 4, -5)).toEqual({ ...meta, bestWave: 4 });
    expect(metaAfterDefeat({ bestWave: 0, clears: 0, totalKills: 0, tutorialSeen: false }, 3, 0)).toEqual({
      bestWave: 3,
      clears: 0,
      totalKills: 0,
      tutorialSeen: false,
    });
  });

  it('withTutorialSeen returns a new object with tutorialSeen true', () => {
    const meta: MetaData = { bestWave: 5, clears: 2, totalKills: 42, tutorialSeen: false };
    const next = withTutorialSeen(meta);
    expect(next).not.toBe(meta);
    expect(next).toEqual({ bestWave: 5, clears: 2, totalKills: 42, tutorialSeen: true });
    expect(meta.tutorialSeen).toBe(false);

    const already: MetaData = { ...meta, tutorialSeen: true };
    const again = withTutorialSeen(already);
    expect(again).not.toBe(already);
    expect(again).toEqual(already);
  });
});

describe('killsDeltaSince', () => {
  const stateWith = (kills: number): Pick<GameState, 'stats'> => ({
    stats: { kills, scrapEarned: 0, barricadesLost: 0, enemiesBreached: 0, timePlayed: 0 },
  });

  it('returns kills gained since the counted value', () => {
    expect(killsDeltaSince(stateWith(12), 5)).toBe(7);
    expect(killsDeltaSince(stateWith(12), 0)).toBe(12);
    expect(killsDeltaSince(stateWith(12), 12)).toBe(0);
    expect(killsDeltaSince(stateWith(12), 20)).toBe(0);
  });

  it('floors fractional values and clamps negative inputs', () => {
    expect(killsDeltaSince(stateWith(5.9), 2.1)).toBe(3);
    expect(killsDeltaSince(stateWith(5.9), 0)).toBe(5);
    expect(killsDeltaSince(stateWith(5), -3)).toBe(5);
    expect(killsDeltaSince(stateWith(5), 1.9)).toBe(4);
    expect(killsDeltaSince(stateWith(-4), 0)).toBe(0);
  });

  it('guards non-finite values by returning 0', () => {
    expect(killsDeltaSince(stateWith(Number.NaN), 0)).toBe(0);
    expect(killsDeltaSince(stateWith(Number.POSITIVE_INFINITY), 0)).toBe(0);
    expect(killsDeltaSince(stateWith(10), Number.NaN)).toBe(0);
    expect(killsDeltaSince(stateWith(10), Number.POSITIVE_INFINITY)).toBe(0);
  });
});

describe('isBossActive', () => {
  it('is false with no enemies or only non-boss enemies', () => {
    expect(isBossActive({ enemies: [] })).toBe(false);
    expect(
      isBossActive({
        enemies: [makeEnemy('walker'), makeEnemy('runner'), makeEnemy('brute'), makeEnemy('screamer')],
      }),
    ).toBe(false);
  });

  it('is true when any colossus is present', () => {
    expect(isBossActive({ enemies: [makeEnemy('colossus')] })).toBe(true);
    expect(isBossActive({ enemies: [makeEnemy('walker'), makeEnemy('colossus'), makeEnemy('runner')] })).toBe(true);
    expect(ENEMIES.colossus.isBoss).toBe(true);
  });
});

describe('coreRatio', () => {
  const base = (hp: number, maxHp: number) => ({
    base: { hp, maxHp, levels: { fortify: 0, armory: 0, survivors: 0 } },
  });

  it('returns hp / maxHp clamped to 0..1', () => {
    expect(coreRatio(base(50, 100))).toBe(0.5);
    expect(coreRatio(base(100, 100))).toBe(1);
    expect(coreRatio(base(0, 100))).toBe(0);
    expect(coreRatio(base(150, 100))).toBe(1);
    expect(coreRatio(base(-10, 100))).toBe(0);
    expect(coreRatio(base(120, 120))).toBe(1);
    expect(coreRatio(base(30, 120))).toBeCloseTo(0.25, 10);
  });

  it('returns 0 for invalid or non-positive maxHp / non-finite values', () => {
    expect(coreRatio(base(50, 0))).toBe(0);
    expect(coreRatio(base(50, -10))).toBe(0);
    expect(coreRatio(base(Number.NaN, 100))).toBe(0);
    expect(coreRatio(base(50, Number.NaN))).toBe(0);
    expect(coreRatio(base(Number.POSITIVE_INFINITY, 100))).toBe(0);
    expect(coreRatio(base(50, Number.POSITIVE_INFINITY))).toBe(0);
    expect(coreRatio(makeState({ base: { hp: 40, maxHp: 80, levels: { fortify: 0, armory: 0, survivors: 0 } } }))).toBe(0.5);
  });
});

describe('save + meta transitions (real Game and save module)', () => {
  it('round-trips a prep run save through storage and Game.fromSave', () => {
    const storage = new MemoryStorage();
    const game = Game.newGame(4242);
    const cell = game.getValidCells('barricade')[0];
    expect(game.placeBarricade(cell).ok).toBe(true);
    const pad = TOWER_PADS[0].cell;
    expect(game.buildTower(pad, 'pistol').ok).toBe(true);
    expect(game.upgradeBase('armory').ok).toBe(true);

    const before = {
      wave: game.state.wave,
      scrap: game.state.scrap,
      base: JSON.parse(JSON.stringify(game.state.base)) as GameState['base'],
      barricades: JSON.parse(JSON.stringify(game.state.barricades)) as GameState['barricades'],
      towers: JSON.parse(JSON.stringify(game.state.towers)) as GameState['towers'],
    };
    expect(before.scrap).toBeLessThan(220);

    const save = game.toSave();
    expect(save).not.toBeNull();
    if (!save) return;
    expect(writeRunSave(save, storage)).toBe(true);

    const loaded = loadRunSave(storage);
    expect(loaded).not.toBeNull();
    if (!loaded) return;
    const restored = Game.fromSave(loaded);
    expect(restored.state.phase).toBe('prep');
    expect(restored.state.wave).toBe(before.wave);
    expect(restored.state.scrap).toBe(before.scrap);
    expect(restored.state.base).toEqual(before.base);
    expect(restored.state.barricades).toEqual(before.barricades);
    expect(restored.state.towers).toEqual(before.towers);
    expect(restored.state.barricades[0].cell).toEqual(cell);
    expect(restored.state.towers[0].type).toBe('pistol');

    // toSave() is null outside prep, while the original game is untouched.
    expect(restored.startWave().ok).toBe(true);
    expect(restored.toSave()).toBeNull();
    expect(game.state.phase).toBe('prep');
    expect(game.toSave()).not.toBeNull();
  });

  it('simulates a real wave 1 clear, persists the meta transition, and saves the next prep', () => {
    const storage = new MemoryStorage();
    expect(writeMeta(DEFAULT_META, storage)).toBe(true);

    const game = Game.newGame(777);
    for (const cell of [{ x: 5, y: 2 }, { x: 8, y: 4 }, { x: 9, y: 7 }]) {
      expect(game.buildTower(cell, 'pistol').ok).toBe(true);
    }
    expect(game.startWave().ok).toBe(true);
    let guard = 0;
    while (game.state.phase === 'combat' && guard < 4000) {
      game.update(0.1);
      guard += 1;
    }
    expect(game.state.phase).toBe('prep');
    expect(game.state.wave).toBe(2);

    const kills = game.state.stats.kills;
    expect(kills).toBeGreaterThan(0);
    const delta = killsDeltaSince(game.state, 0);
    expect(delta).toBe(Math.floor(kills));
    expect(loadMeta(storage)).toEqual(DEFAULT_META);

    const savedMeta = metaAfterWaveClear(loadMeta(storage), 1, delta);
    expect(writeMeta(savedMeta, storage)).toBe(true);
    const loadedMeta = loadMeta(storage);
    expect(loadedMeta).toEqual({
      bestWave: 1,
      clears: 0,
      totalKills: delta,
      tutorialSeen: false,
    });
    expect(killsDeltaSince(game.state, kills)).toBe(0);

    const save = game.toSave();
    expect(save).not.toBeNull();
    if (!save) return;
    expect(save.wave).toBe(2);
    expect(writeRunSave(save, storage)).toBe(true);
    expect(loadRunSave(storage)?.wave).toBe(2);
    expect(Game.fromSave(loadRunSave(storage) as NonNullable<ReturnType<typeof loadRunSave>>).state.wave).toBe(2);
  });

  it('victory simulation: clears+1, bestWave>=CAMPAIGN_WAVES, meta persisted, run save deleted', () => {
    const storage = new MemoryStorage();
    const game = Game.newGame(99);
    const save = game.toSave();
    expect(save).not.toBeNull();
    if (!save) return;
    expect(writeRunSave(save, storage)).toBe(true);
    expect(
      writeMeta({ bestWave: 3, clears: 0, totalKills: 10, tutorialSeen: true }, storage),
    ).toBe(true);
    expect(loadRunSave(storage)).not.toBeNull();

    const next = metaAfterVictory(loadMeta(storage), 12, 120);
    expect(writeMeta(next, storage)).toBe(true);
    clearRunSave(storage);

    expect(loadRunSave(storage)).toBeNull();
    expect(loadMeta(storage)).toEqual({
      bestWave: 12,
      clears: 1,
      totalKills: 130,
      tutorialSeen: true,
    });

    // A second victory increments clears again.
    expect(writeMeta(metaAfterVictory(loadMeta(storage), 12, 0), storage)).toBe(true);
    expect(loadMeta(storage).clears).toBe(2);
    expect(loadMeta(storage).bestWave).toBe(12);
  });

  it('defeat simulation: bestWave/totalKills updated, clears preserved, run save deleted', () => {
    const storage = new MemoryStorage();
    const game = Game.newGame(5);
    const save = game.toSave();
    expect(save).not.toBeNull();
    if (!save) return;
    expect(writeRunSave(save, storage)).toBe(true);
    expect(loadRunSave(storage)).not.toBeNull();
    expect(
      writeMeta({ bestWave: 4, clears: 2, totalKills: 50, tutorialSeen: false }, storage),
    ).toBe(true);

    // Defeat on wave 4 keeps the existing bestWave of 4.
    const next = metaAfterDefeat(loadMeta(storage), 4, 15);
    expect(writeMeta(next, storage)).toBe(true);
    clearRunSave(storage);

    expect(loadRunSave(storage)).toBeNull();
    expect(loadMeta(storage)).toEqual({
      bestWave: 4,
      clears: 2,
      totalKills: 65,
      tutorialSeen: false,
    });

    // Dying on a new highest wave raises bestWave; tutorialSeen is persisted via withTutorialSeen.
    const higher = metaAfterDefeat(loadMeta(storage), 9, 3);
    expect(writeMeta(withTutorialSeen(higher), storage)).toBe(true);
    expect(loadMeta(storage)).toEqual({
      bestWave: 9,
      clears: 2,
      totalKills: 68,
      tutorialSeen: true,
    });
  });
});
