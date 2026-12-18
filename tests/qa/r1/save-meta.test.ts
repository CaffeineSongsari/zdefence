import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_META,
  DEFAULT_SETTINGS,
  GRID_H,
  GRID_W,
} from '../../../src/game/config';
import { Game } from '../../../src/game/game';
import {
  META_KEY,
  SAVE_KEY,
  SETTINGS_KEY,
  clearRunSave,
  isValidRunSave,
  loadMeta,
  loadRunSave,
  loadSettings,
  sanitizeMeta,
  sanitizeSettings,
  writeMeta,
  writeRunSave,
  writeSettings,
  type StorageLike,
} from '../../../src/game/save';
import { TOWER_PADS, getTileKind } from '../../../src/game/map';
import { BREACH_CELLS } from '../../../src/game/map';
import {
  coreRatio,
  effectsFromSettings,
  isBossActive,
  killsDeltaSince,
  mergeSettings,
  metaAfterDefeat,
  metaAfterVictory,
  metaAfterWaveClear,
  sanitizeSettingsPatch,
  withTutorialSeen,
} from '../../../src/integration/state';
import {
  planAbilitySelect,
  selectionAfterResult,
  toolLockReason,
} from '../../../src/integration/actions';
import type { MetaData, RunSaveV1, Settings } from '../../../src/game/types';
import {
  MemoryStorage,
  beginSandbox,
  buildTowerTo,
  eventsOfType,
  makeEnemy,
  prepGame,
  upgradeBaseTo,
} from './helpers';

function cloneSave<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function storeRaw(store: MemoryStorage, key: string, value: unknown): void {
  store.data.set(key, typeof value === 'string' ? value : JSON.stringify(value));
}

function mutateSave(save: RunSaveV1, mutate: (s: any) => void): unknown {
  const clone = cloneSave(save) as any;
  mutate(clone);
  return clone;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('R1 save round-trip and validation', () => {
  it('exposes contract keys and round-trips every prep field through storage', () => {
    expect(SAVE_KEY).toBe('zdefence.save.v1');
    expect(META_KEY).toBe('zdefence.meta.v1');
    expect(SETTINGS_KEY).toBe('zdefence.settings.v1');

    const game = prepGame(701, 5000);
    expect(game.placeBarricade({ x: 10, y: 8 }).ok).toBe(true);
    expect(game.placeBarricade({ x: 12, y: 6 }).ok).toBe(true);
    const b0 = game.state.barricades[0];
    expect(game.upgradeBarricade(b0.id).ok).toBe(true);
    buildTowerTo(game, 8, 'pistol', 2);
    buildTowerTo(game, 5, 'mg', 1);
    expect(game.upgradeBase('survivors').ok).toBe(true);
    game.drainEvents();

    const save = game.toSave();
    expect(save).not.toBeNull();
    if (!save) return;
    expect(save.version).toBe(1);
    expect(save.wave).toBe(1);
    expect(save.endless).toBe(false);
    expect(save.seed).toBe(701);
    expect(isValidRunSave(save)).toBe(true);

    // toSave is a deep copy detached from live state
    save.base.levels.fortify = 3;
    save.barricades[0].hp = 1;
    save.towers[0].cell.x = 0;
    expect(game.state.base.levels.fortify).toBe(0);
    expect(game.state.barricades[0].hp).toBeGreaterThan(1);
    expect(game.state.towers[0].cell.x).not.toBe(0);

    const fresh = game.toSave()!;
    const store = new MemoryStorage();
    expect(writeRunSave(fresh, store)).toBe(true);
    const storedRaw = JSON.parse(store.data.get(SAVE_KEY) as string) as RunSaveV1;
    expect(storedRaw).toEqual(fresh);
    const loaded = loadRunSave(store);
    expect(loaded).toEqual(fresh);
    expect(loaded).not.toBe(fresh);
    expect(loaded!.base).not.toBe(fresh.base);
    expect(loaded!.base.levels).not.toBe(fresh.base.levels);
    expect(loaded!.barricades[0]).not.toBe(fresh.barricades[0]);
    expect(loaded!.barricades[0].cell).not.toBe(fresh.barricades[0].cell);
    expect(loaded!.towers[0]).not.toBe(fresh.towers[0]);
    expect(loaded!.towers[0].cell).not.toBe(fresh.towers[0].cell);
    expect(loaded!.stats).not.toBe(fresh.stats);
    if (!loaded) return;

    // mutation of loaded data does not alias storage
    loaded.scrap = 0;
    loaded.barricades[0].hp = 1;
    loaded.base.levels.fortify = 3;
    expect(loadRunSave(store)).toEqual(fresh);

    const restored = Game.fromSave(loadRunSave(store)!);
    expect(restored.state.phase).toBe('prep');
    expect(restored.state.wave).toBe(fresh.wave);
    expect(restored.state.endless).toBe(fresh.endless);
    expect(restored.state.scrap).toBe(fresh.scrap);
    expect(restored.state.base).toEqual(fresh.base);
    expect(restored.state.barricades).toEqual(fresh.barricades);
    expect(restored.state.towers).toEqual(fresh.towers);
    expect(restored.state.stats).toEqual(fresh.stats);
    expect(restored.state.nextId).toBe(fresh.nextId);
    expect(restored.state.totalTime).toBe(fresh.totalTime);
    expect(restored.state.seed).toBe(fresh.seed);
    expect(restored.state.rngState).toBe(fresh.rngState);
    expect(restored.state.enemies).toEqual([]);
    expect(restored.state.projectiles).toEqual([]);
    expect(restored.state.heatZones).toEqual([]);
    expect(restored.state.waveRuntime).toBeNull();
    expect(restored.state.abilities).toEqual({ cooldown: { flare: 0, overdrive: 0 }, overdriveTimer: 0 });
    expect(restored.startWave().ok).toBe(true);
    expect(restored.toSave()).toBeNull();
  });

  it('writeRunSave forces version 1 and clearRunSave only removes the run save key', () => {
    const store = new MemoryStorage();
    const save = Game.newGame(702).toSave()!;
    const weird = { ...cloneSave(save), version: 2 } as unknown as RunSaveV1;
    expect(writeRunSave(weird, store)).toBe(true);
    expect((JSON.parse(store.data.get(SAVE_KEY) as string) as RunSaveV1).version).toBe(1);
    expect(loadRunSave(store)?.version).toBe(1);

    store.data.set(META_KEY, '{"bestWave":3}');
    store.data.set(SETTINGS_KEY, '{"volume":0.2}');
    clearRunSave(store);
    expect(store.data.has(SAVE_KEY)).toBe(false);
    expect(store.data.get(META_KEY)).toBe('{"bestWave":3}');
    expect(store.data.get(SETTINGS_KEY)).toBe('{"volume":0.2}');
    clearRunSave(store); // idempotent
    expect(loadRunSave(store)).toBeNull();
  });

  it('rejects structurally invalid saves (types/ranges/duplicates/dangling ids)', () => {
    const base = prepGame(703, 5000).toSave()!;
    // add a couple of real structures for mutation coverage
    const g = prepGame(704, 5000);
    g.placeBarricade({ x: 10, y: 8 });
    g.placeBarricade({ x: 12, y: 6 });
    buildTowerTo(g, 8, 'pistol', 1);
    buildTowerTo(g, 5, 'pistol', 1);
    const save = g.toSave()!;
    expect(isValidRunSave(save)).toBe(true);
    expect(isValidRunSave(base)).toBe(true);

    const cases: Array<[string, (s: any) => void]> = [
      ['version 2', (s) => { s.version = 2; }],
      ['version string', (s) => { s.version = '1'; }],
      ['missing version', (s) => { delete s.version; }],
      ['savedAt NaN', (s) => { s.savedAt = Number.NaN; }],
      ['savedAt string', (s) => { s.savedAt = '123'; }],
      ['savedAt missing', (s) => { delete s.savedAt; }],
      ['seed string', (s) => { s.seed = '1'; }],
      ['seed NaN', (s) => { s.seed = Number.NaN; }],
      ['rngState Infinity', (s) => { s.rngState = Number.POSITIVE_INFINITY; }],
      ['wave 0', (s) => { s.wave = 0; }],
      ['wave 1.5', (s) => { s.wave = 1.5; }],
      ['wave 100001', (s) => { s.wave = 100001; }],
      ['wave string', (s) => { s.wave = '5'; }],
      ['endless string', (s) => { s.endless = 'true'; }],
      ['endless 1', (s) => { s.endless = 1; }],
      ['endless true at wave 12', (s) => { s.endless = true; s.wave = 12; }],
      ['endless false at wave 13', (s) => { s.endless = false; s.wave = 13; }],
      ['scrap negative', (s) => { s.scrap = -0.01; }],
      ['scrap NaN', (s) => { s.scrap = Number.NaN; }],
      ['nextId 0', (s) => { s.nextId = 0; }],
      ['nextId float', (s) => { s.nextId = 1.5; }],
      ['nextId <= max id', (s) => { s.nextId = 4; }],
      ['totalTime negative', (s) => { s.totalTime = -1; }],
      ['totalTime NaN', (s) => { s.totalTime = Number.NaN; }],
      ['base null', (s) => { s.base = null; }],
      ['base hp negative', (s) => { s.base.hp = -1; }],
      ['base hp above max', (s) => { s.base.hp = s.base.maxHp + 0.01; }],
      ['base maxHp 0', (s) => { s.base.maxHp = 0; }],
      ['base levels missing fortify', (s) => { delete s.base.levels.fortify; }],
      ['base levels fortify 4', (s) => { s.base.levels.fortify = 4; }],
      ['base levels armory -1', (s) => { s.base.levels.armory = -1; }],
      ['base levels float', (s) => { s.base.levels.survivors = 1.5; }],
      ['barricades missing', (s) => { delete s.barricades; }],
      ['barricades object', (s) => { s.barricades = {}; }],
      ['barricade null entry', (s) => { s.barricades.push(null); }],
      ['barricade id negative', (s) => { s.barricades[0].id = -1; }],
      ['barricade id duplicate', (s) => { s.barricades[1].id = s.barricades[0].id; }],
      ['barricade cell duplicate', (s) => { s.barricades[1].cell = { ...s.barricades[0].cell }; }],
      ['barricade id collides with tower', (s) => { s.barricades[0].id = s.towers[0].id; }],
      ['barricade tier 0', (s) => { s.barricades[0].tier = 0; }],
      ['barricade tier 5', (s) => { s.barricades[0].tier = 5; }],
      ['barricade cell out of grid', (s) => { s.barricades[0].cell = { x: GRID_W, y: 0 }; }],
      ['barricade cell float', (s) => { s.barricades[0].cell = { x: 1.5, y: 2 }; }],
      ['barricade x string', (s) => { s.barricades[0].x = '1'; }],
      ['barricade hp negative', (s) => { s.barricades[0].hp = -0.1; }],
      ['barricade hp above max', (s) => { s.barricades[0].hp = s.barricades[0].maxHp + 0.01; }],
      ['barricade maxHp 0', (s) => { s.barricades[0].maxHp = 0; }],
      ['barricade totalInvested negative', (s) => { s.barricades[0].totalInvested = -1; }],
      ['towers missing', (s) => { delete s.towers; }],
      ['tower null entry', (s) => { s.towers.push(null); }],
      ['tower invalid type', (s) => { s.towers[0].type = 'laser'; }],
      ['tower level 0', (s) => { s.towers[0].level = 0; }],
      ['tower level 5', (s) => { s.towers[0].level = 5; }],
      ['tower padIndex 10', (s) => { s.towers[0].padIndex = 10; }],
      ['tower padIndex float', (s) => { s.towers[0].padIndex = 1.5; }],
      ['tower duplicate padIndex', (s) => { s.towers[1].padIndex = s.towers[0].padIndex; }],
      ['tower cell duplicate with tower', (s) => { s.towers[1].cell = { ...s.towers[0].cell }; }],
      ['tower cell duplicate with barricade', (s) => { s.towers[0].cell = { ...s.barricades[0].cell }; }],
      ['tower cell out of grid', (s) => { s.towers[0].cell = { x: 0, y: GRID_H }; }],
      ['tower x Infinity', (s) => { s.towers[0].x = Number.POSITIVE_INFINITY; }],
      ['tower cooldown negative', (s) => { s.towers[0].cooldown = -0.1; }],
      ['tower targetId string', (s) => { s.towers[0].targetId = '1'; }],
      ['tower targetId NaN', (s) => { s.towers[0].targetId = Number.NaN; }],
      ['tower angle NaN', (s) => { s.towers[0].angle = Number.NaN; }],
      ['tower ramp 1.1', (s) => { s.towers[0].ramp = 1.1; }],
      ['tower ramp -0.1', (s) => { s.towers[0].ramp = -0.1; }],
      ['tower totalInvested negative', (s) => { s.towers[0].totalInvested = -1; }],
      ['stats missing', (s) => { delete s.stats; }],
      ['stats kills negative', (s) => { s.stats.kills = -1; }],
      ['stats kills NaN', (s) => { s.stats.kills = Number.NaN; }],
      ['stats scrapEarned missing', (s) => { delete s.stats.scrapEarned; }],
      ['stats barricadesLost negative', (s) => { s.stats.barricadesLost = -1; }],
      ['stats enemiesBreached string', (s) => { s.stats.enemiesBreached = '3'; }],
      ['stats timePlayed negative', (s) => { s.stats.timePlayed = -0.5; }],
    ];
    for (const [label, mutate] of cases) {
      expect(isValidRunSave(mutateSave(save, mutate)), label).toBe(false);
    }
    for (const bad of [null, undefined, 0, 1, 'save', true, [], [save], () => undefined, new Date()]) {
      expect(isValidRunSave(bad)).toBe(false);
    }
    // unknown top-level extra field is tolerated
    expect(isValidRunSave({ ...save, futureField: true })).toBe(true);

    // NaN targetId is invalid in-memory; through JSON it becomes null (legal "no target")
    const nanTarget = cloneSave(save) as any;
    nanTarget.towers[0].targetId = Number.NaN;
    expect(isValidRunSave(nanTarget)).toBe(false);
    const jsonStore = new MemoryStorage();
    jsonStore.data.set(SAVE_KEY, JSON.stringify(nanTarget));
    const loaded = loadRunSave(jsonStore);
    expect(loaded).not.toBeNull();
    expect(loaded!.towers[0].targetId).toBeNull();
  });

  it('loadRunSave returns null for corrupt/missing/wrong-version data and enforces endless/wave consistency', () => {
    const store = new MemoryStorage();
    expect(loadRunSave(store)).toBeNull();
    for (const raw of ['', '{bad', 'not json', 'null', '[]', '"text"', '42', 'true', '{}']) {
      storeRaw(store, SAVE_KEY, raw);
      expect(loadRunSave(store), `raw=${raw}`).toBeNull();
    }
    const save = Game.newGame(705).toSave()!;
    for (const version of [2, 0, '1', undefined]) {
      const tampered = cloneSave(save) as any;
      if (version === undefined) delete tampered.version;
      else tampered.version = version;
      storeRaw(store, SAVE_KEY, tampered);
      expect(loadRunSave(store)).toBeNull();
    }
    // legitimate save at wave 12 / endless wave 13
    const g12 = prepGame(706, 100);
    g12.state.wave = 12;
    expect(isValidRunSave(g12.toSave())).toBe(true);
    const g13 = Game.newGame(707);
    g13.state.wave = 12;
    g13.startWave();
    g13.state.waveRuntime!.entries = [];
    g13.state.waveRuntime!.total = 0;
    g13.update(1 / 60);
    expect(g13.continueEndless().ok).toBe(true);
    const save13 = g13.toSave()!;
    expect(save13).toMatchObject({ endless: true, wave: 13 });
    expect(isValidRunSave(save13)).toBe(true);
    expect(isValidRunSave({ ...save13, wave: 100000 })).toBe(true);
  });
});

describe('R1 storage failure safety', () => {
  it('injected StorageLike exceptions/quota never throw and preserve previous data', () => {
    const store = new MemoryStorage();
    const save = Game.newGame(711).toSave()!;
    expect(writeRunSave(save, store)).toBe(true);
    const before = store.data.get(SAVE_KEY);

    store.failSet = true;
    expect(() => writeRunSave({ ...save, wave: 2 }, store)).not.toThrow();
    expect(writeRunSave({ ...save, wave: 2 }, store)).toBe(false);
    expect(store.data.get(SAVE_KEY)).toBe(before);
    expect(() => writeMeta(DEFAULT_META, store)).not.toThrow();
    expect(writeMeta(DEFAULT_META, store)).toBe(false);
    expect(writeSettings(DEFAULT_SETTINGS, store)).toBe(false);
    store.failSet = false;

    store.failGet = true;
    expect(() => loadRunSave(store)).not.toThrow();
    expect(loadRunSave(store)).toBeNull();
    expect(loadMeta(store)).toEqual(DEFAULT_META);
    expect(loadSettings(store)).toEqual(DEFAULT_SETTINGS);
    store.failGet = false;

    store.failRemove = true;
    expect(() => clearRunSave(store)).not.toThrow();
    expect(store.data.has(SAVE_KEY)).toBe(true);
    store.failRemove = false;

    const broken: StorageLike = {
      getItem() { throw new Error('blocked'); },
      setItem() { throw new Error('quota'); },
      removeItem() { throw new Error('blocked'); },
    };
    expect(loadRunSave(broken)).toBeNull();
    expect(writeRunSave(save, broken)).toBe(false);
    expect(() => clearRunSave(broken)).not.toThrow();
    expect(loadMeta(broken)).toEqual(DEFAULT_META);
    expect(writeMeta(DEFAULT_META, broken)).toBe(false);
    expect(loadSettings(broken)).toEqual(DEFAULT_SETTINGS);
    expect(writeSettings(DEFAULT_SETTINGS, broken)).toBe(false);
  });

  it('handles absent/hostile window.localStorage safely and uses it when available', () => {
    expect(typeof window).toBe('undefined');
    expect(loadRunSave()).toBeNull();
    expect(loadMeta()).toEqual(DEFAULT_META);
    expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
    expect(writeRunSave(Game.newGame(712).toSave()!)).toBe(false);
    expect(writeMeta(DEFAULT_META)).toBe(false);
    expect(writeSettings(DEFAULT_SETTINGS)).toBe(false);
    expect(() => clearRunSave()).not.toThrow();

    const fake = new MemoryStorage();
    vi.stubGlobal('window', { localStorage: fake });
    const save = Game.newGame(713).toSave()!;
    expect(writeRunSave(save)).toBe(true);
    expect(loadRunSave()).toEqual(save);
    expect(writeMeta({ bestWave: 7, clears: 2, totalKills: 30, tutorialSeen: true })).toBe(true);
    expect(loadMeta()).toEqual({ bestWave: 7, clears: 2, totalKills: 30, tutorialSeen: true });
    expect(writeSettings({ ...DEFAULT_SETTINGS, volume: 0.3, muted: true })).toBe(true);
    expect(loadSettings()).toEqual({ ...DEFAULT_SETTINGS, volume: 0.3, muted: true });
    clearRunSave();
    expect(loadRunSave()).toBeNull();
    expect(loadMeta().bestWave).toBe(7);

    const hostile: Record<string, unknown> = {};
    Object.defineProperty(hostile, 'localStorage', {
      get() { throw new Error('SecurityError'); },
    });
    vi.stubGlobal('window', hostile);
    expect(loadRunSave()).toBeNull();
    expect(loadMeta()).toEqual(DEFAULT_META);
    expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
    expect(writeRunSave(save)).toBe(false);
    expect(writeMeta(DEFAULT_META)).toBe(false);
    expect(writeSettings(DEFAULT_SETTINGS)).toBe(false);
    expect(() => clearRunSave()).not.toThrow();

    vi.stubGlobal('window', {});
    expect(loadRunSave()).toBeNull();
    expect(loadMeta()).toEqual(DEFAULT_META);
    expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
    expect(writeRunSave(save)).toBe(false);
  });
});

describe('R1 meta and settings persistence', () => {
  it('sanitizes/merges meta and settings, clamps volume, strips extra keys', () => {
    const store = new MemoryStorage();
    const meta = loadMeta(store);
    expect(meta).toEqual(DEFAULT_META);
    expect(meta).not.toBe(DEFAULT_META);
    meta.bestWave = 99;
    expect(loadMeta(store)).toEqual(DEFAULT_META);

    storeRaw(store, META_KEY, { bestWave: 7 });
    expect(loadMeta(store)).toEqual({ bestWave: 7, clears: 0, totalKills: 0, tutorialSeen: false });
    storeRaw(store, META_KEY, { bestWave: 13.9, clears: 2.9, totalKills: 50.5, tutorialSeen: true });
    expect(loadMeta(store)).toEqual({ bestWave: 13, clears: 2, totalKills: 50, tutorialSeen: true });
    storeRaw(store, META_KEY, { bestWave: -3, clears: '5', totalKills: null, tutorialSeen: 'yes' });
    expect(loadMeta(store)).toEqual(DEFAULT_META);
    for (const raw of ['{bad', '', 'null', '[]', '"x"', '5', 'true']) {
      storeRaw(store, META_KEY, raw);
      expect(loadMeta(store)).toEqual(DEFAULT_META);
    }
    const sloppyMeta = { bestWave: 4.9, clears: -2, totalKills: 77.8, tutorialSeen: true, extra: 'x' } as unknown as MetaData;
    expect(writeMeta(sloppyMeta, store)).toBe(true);
    expect(JSON.parse(store.data.get(META_KEY) as string)).toEqual({
      bestWave: 4, clears: 0, totalKills: 77, tutorialSeen: true,
    });
    expect(sanitizeMeta(null)).toEqual(DEFAULT_META);

    const settings = loadSettings(store);
    expect(settings).toEqual(DEFAULT_SETTINGS);
    expect(settings).not.toBe(DEFAULT_SETTINGS);
    storeRaw(store, SETTINGS_KEY, { volume: 0.3 });
    expect(loadSettings(store)).toEqual({ ...DEFAULT_SETTINGS, volume: 0.3 });
    storeRaw(store, SETTINGS_KEY, { muted: true, reducedMotion: true });
    expect(loadSettings(store)).toEqual({ ...DEFAULT_SETTINGS, muted: true, reducedMotion: true });
    storeRaw(store, SETTINGS_KEY, { volume: -1 });
    expect(loadSettings(store).volume).toBe(0);
    storeRaw(store, SETTINGS_KEY, { volume: 2 });
    expect(loadSettings(store).volume).toBe(1);
    for (const bad of ['0.5', null, true, {}, [], undefined]) {
      storeRaw(store, SETTINGS_KEY, { volume: bad });
      expect(loadSettings(store).volume).toBe(DEFAULT_SETTINGS.volume);
    }
    storeRaw(store, SETTINGS_KEY, {
      volume: 0.4, muted: 'yes', grain: 0, shake: null, reducedMotion: 1,
    });
    expect(loadSettings(store)).toEqual({ ...DEFAULT_SETTINGS, volume: 0.4 });
    for (const raw of ['{bad', '', 'null', '[]', '"x"', '5', 'false']) {
      storeRaw(store, SETTINGS_KEY, raw);
      expect(loadSettings(store)).toEqual(DEFAULT_SETTINGS);
    }
    const sloppy = { volume: 5, muted: true, grain: false, shake: false, reducedMotion: true, extra: 1 } as unknown as Settings;
    expect(writeSettings(sloppy, store)).toBe(true);
    expect(JSON.parse(store.data.get(SETTINGS_KEY) as string)).toEqual({
      volume: 1, muted: true, grain: false, shake: false, reducedMotion: true,
    });
    expect(sanitizeSettings({ volume: Number.NaN }).volume).toBe(DEFAULT_SETTINGS.volume);
    expect(sanitizeSettings({ volume: Number.POSITIVE_INFINITY }).volume).toBe(DEFAULT_SETTINGS.volume);
  });

  it('run saves are prep-only and a mid-combat refresh rolls back to the last prep save', () => {
    const store = new MemoryStorage();
    const game = prepGame(721, 1000);
    expect(game.placeBarricade({ x: 10, y: 8 }).ok).toBe(true);
    buildTowerTo(game, 8, 'pistol', 1);
    expect(game.upgradeBase('survivors').ok).toBe(true);
    game.drainEvents();
    const prepSave = game.toSave()!;
    const prepSnapshot = cloneSave(prepSave);
    expect(writeRunSave(prepSave, store)).toBe(true);

    expect(game.startWave().ok).toBe(true);
    game.drainEvents();
    game.update(1);
    game.state.scrap = 4321;
    game.state.stats.kills = 9;
    expect(game.toSave()).toBeNull();
    // Storage still holds the prep snapshot, not combat state
    expect(loadRunSave(store)).toEqual(prepSnapshot);

    const refreshed = Game.fromSave(loadRunSave(store)!);
    expect(refreshed.state.phase).toBe('prep');
    expect(refreshed.state.wave).toBe(1);
    expect(refreshed.state.scrap).toBe(prepSnapshot.scrap);
    expect(refreshed.state.stats.kills).toBe(0);
    expect(refreshed.state.barricades).toEqual(prepSnapshot.barricades);
    expect(refreshed.state.towers).toEqual(prepSnapshot.towers);
    expect(refreshed.state.base).toEqual(prepSnapshot.base);

    // victory and defeat phases never serialize
    const gv = prepGame(722, 100);
    gv.state.wave = 12;
    gv.startWave();
    gv.drainEvents();
    const rtv = gv.state.waveRuntime!;
    rtv.entries = [];
    rtv.nextIndex = 0;
    rtv.total = 0;
    gv.update(1 / 60);
    expect(gv.state.phase).toBe('victory');
    expect(gv.toSave()).toBeNull();
    expect(gv.continueEndless().ok).toBe(true);
    const endlessSave = gv.toSave();
    expect(endlessSave).toMatchObject({ wave: 13, endless: true });
    expect(isValidRunSave(endlessSave)).toBe(true);

    const gd = prepGame(723, 100);
    gd.startWave();
    gd.drainEvents();
    gd.state.base.hp = 1;
    const cell = BREACH_CELLS[0];
    gd.state.enemies.push(makeEnemy('walker', { id: 9801, x: cell.x + 0.5, y: cell.y + 0.5, speed: 0 }));
    gd.update(1 / 60);
    expect(gd.state.phase).toBe('defeat');
    expect(gd.toSave()).toBeNull();
  });

  it('integration meta transitions and save/meta session flow follow SPEC 10/11', () => {
    const meta: MetaData = { bestWave: 2, clears: 1, totalKills: 10, tutorialSeen: true };
    const snap = { ...meta };
    expect(metaAfterWaveClear(meta, 5, 7)).toEqual({ bestWave: 5, clears: 1, totalKills: 17, tutorialSeen: true });
    expect(metaAfterWaveClear(meta, 1, -3)).toEqual({ bestWave: 2, clears: 1, totalKills: 10, tutorialSeen: true });
    expect(metaAfterWaveClear(meta, Number.NaN, Number.NaN)).toEqual(meta);
    expect(meta).toEqual(snap);

    expect(metaAfterVictory({ bestWave: 11, clears: 0, totalKills: 100, tutorialSeen: false }, 12, 55))
      .toEqual({ bestWave: 12, clears: 1, totalKills: 155, tutorialSeen: false });
    expect(metaAfterVictory({ bestWave: 20, clears: 2, totalKills: 0, tutorialSeen: true }, 12, 0))
      .toEqual({ bestWave: 20, clears: 3, totalKills: 0, tutorialSeen: true });
    expect(metaAfterDefeat({ bestWave: 4, clears: 2, totalKills: 50, tutorialSeen: false }, 9, 15))
      .toEqual({ bestWave: 9, clears: 2, totalKills: 65, tutorialSeen: false });
    expect(withTutorialSeen({ ...DEFAULT_META })).toEqual({ ...DEFAULT_META, tutorialSeen: true });
    expect(killsDeltaSince({ stats: { kills: 12, scrapEarned: 0, barricadesLost: 0, enemiesBreached: 0, timePlayed: 0 } }, 5)).toBe(7);
    expect(killsDeltaSince({ stats: { kills: 12, scrapEarned: 0, barricadesLost: 0, enemiesBreached: 0, timePlayed: 0 } }, 20)).toBe(0);
    expect(coreRatio({ base: { hp: 50, maxHp: 100, levels: { fortify: 0, armory: 0, survivors: 0 } } })).toBe(0.5);
    expect(coreRatio({ base: { hp: 150, maxHp: 100, levels: { fortify: 0, armory: 0, survivors: 0 } } })).toBe(1);
    expect(isBossActive({ enemies: [makeEnemy('walker')] })).toBe(false);
    expect(isBossActive({ enemies: [makeEnemy('colossus')] })).toBe(true);

    // settings patch helpers
    expect(sanitizeSettingsPatch({ volume: 5, grain: false, bogus: 1 } as never)).toEqual({ volume: 1, grain: false });
    expect(mergeSettings(DEFAULT_SETTINGS, { volume: -2, reducedMotion: true })).toEqual({
      ...DEFAULT_SETTINGS, volume: 0, reducedMotion: true,
    });
    expect(effectsFromSettings({ grain: false, shake: true, reducedMotion: false })).toEqual({
      grain: false, shake: true, reducedMotion: false,
    });
    // action helpers used by integration for selection/ability planning
    expect(selectionAfterResult({ kind: 'tower', id: 1 }, 'sell', { ok: true, refund: 10 })).toBeNull();
    expect(selectionAfterResult({ kind: 'tower', id: 1 }, 'upgrade', { ok: false, reason: 'max_level', message: 'x' }))
      .toEqual({ kind: 'tower', id: 1 });
    expect(selectionAfterResult({ kind: 'tower', id: 1 }, 'upgrade', { ok: false, reason: 'not_found', message: 'x' })).toBeNull();
    expect(toolLockReason('mg', { base: { hp: 100, maxHp: 100, levels: { fortify: 0, armory: 0, survivors: 0 } } }))
      .toBe('무기고 Lv1 필요');
    const prepState = {
      phase: 'prep' as const,
      abilities: { cooldown: { flare: 0, overdrive: 0 }, overdriveTimer: 0 },
    };
    expect(planAbilitySelect(prepState, null, 'flare').kind).toBe('error');
    expect(planAbilitySelect({ ...prepState, phase: 'combat' }, null, 'flare')).toEqual({ kind: 'target', ability: 'flare' });
    expect(planAbilitySelect({ ...prepState, phase: 'combat' }, null, 'overdrive')).toEqual({ kind: 'use', ability: 'overdrive' });

    // storage-backed session: wave clear -> victory -> endless save -> defeat
    const store = new MemoryStorage();
    expect(writeMeta(DEFAULT_META, store)).toBe(true);
    const g = prepGame(731, 1000);
    buildTowerTo(g, 8, 'pistol', 2);
    expect(writeRunSave(g.toSave()!, store)).toBe(true);

    let m = metaAfterWaveClear(loadMeta(store), 1, 10);
    expect(writeMeta(m, store)).toBe(true);
    expect(loadMeta(store)).toEqual({ bestWave: 1, clears: 0, totalKills: 10, tutorialSeen: false });
    expect(writeRunSave({ ...g.toSave()!, wave: 2 }, store)).toBe(true);
    expect(loadRunSave(store)?.wave).toBe(2);

    // victory: clears+1, bestWave>=12, run save deleted
    m = metaAfterVictory(loadMeta(store), 12, 50);
    expect(writeMeta(m, store)).toBe(true);
    clearRunSave(store);
    expect(loadRunSave(store)).toBeNull();
    expect(loadMeta(store)).toEqual({ bestWave: 12, clears: 1, totalKills: 60, tutorialSeen: false });

    // endless continuation writes a new wave 13 save, meta retained
    const gEnd = prepGame(732, 100);
    gEnd.state.wave = 12;
    gEnd.startWave();
    gEnd.state.waveRuntime!.entries = [];
    gEnd.state.waveRuntime!.total = 0;
    gEnd.update(1 / 60);
    expect(gEnd.continueEndless().ok).toBe(true);
    expect(writeRunSave(gEnd.toSave()!, store)).toBe(true);
    expect(loadRunSave(store)).toMatchObject({ wave: 13, endless: true });
    expect(loadMeta(store).clears).toBe(1);

    // defeat on wave 14 updates bestWave/totalKills, clears preserved, save deleted
    m = metaAfterDefeat(loadMeta(store), 14, 5);
    expect(writeMeta(m, store)).toBe(true);
    clearRunSave(store);
    expect(loadRunSave(store)).toBeNull();
    expect(loadMeta(store)).toEqual({ bestWave: 14, clears: 1, totalKills: 65, tutorialSeen: false });
    expect(writeSettings({ ...DEFAULT_SETTINGS, volume: 0.25, muted: true }, store)).toBe(true);
    expect(loadSettings(store)).toEqual({ ...DEFAULT_SETTINGS, volume: 0.25, muted: true });
  });
});

describe('R1 findings regression', () => {
  function expectRejectedAndFreshFallback(tampered: RunSaveV1, label: string): void {
    expect(isValidRunSave(tampered), `${label} isValidRunSave`).toBe(false);
    const store = new MemoryStorage();
    storeRaw(store, SAVE_KEY, tampered);
    expect(loadRunSave(store), `${label} loadRunSave`).toBeNull();
    // writeRunSave must also refuse and keep any previous valid save
    const good = Game.newGame(740).toSave()!;
    expect(writeRunSave(good, store)).toBe(true);
    const before = store.data.get(SAVE_KEY);
    expect(writeRunSave(tampered, store), `${label} writeRunSave`).toBe(false);
    expect(store.data.get(SAVE_KEY)).toBe(before);

    const restored = Game.fromSave(tampered);
    expect(restored.state.phase, `${label} fallback phase`).toBe('prep');
    expect(restored.state.wave, `${label} fallback wave`).toBe(1);
    expect(restored.state.endless).toBe(false);
    expect(restored.state.scrap).toBe(220);
    expect(restored.state.base).toEqual({
      hp: 100, maxHp: 100, levels: { fortify: 0, armory: 0, survivors: 0 },
    });
    expect(restored.state.barricades).toEqual([]);
    expect(restored.state.towers).toEqual([]);
    expect(restored.state.stats.kills).toBe(0);
    expect(isValidRunSave(restored.toSave())).toBe(true);
  }

  it('R1-01a: rejects saves whose base maxHp contradicts fortify level; fortify can never reduce base HP to negative', () => {
    const save = cloneSave(Game.newGame(741).toSave()!) as RunSaveV1;
    const tampered: RunSaveV1 = {
      ...save,
      base: { hp: 50, maxHp: 200, levels: { fortify: 0, armory: 0, survivors: 0 } },
    };
    expectRejectedAndFreshFallback(tampered, 'base maxHp mismatch');
  });

  it('R1-01b: rejects saves whose barricade maxHp contradicts tier/fortify and whose HP is 0/inconsistent', () => {
    const g = prepGame(742, 1000);
    g.placeBarricade({ x: 10, y: 8 });
    const save = cloneSave(g.toSave()!) as RunSaveV1;
    expect(isValidRunSave(save)).toBe(true);
    const tampered = cloneSave(save) as RunSaveV1;
    tampered.barricades[0].maxHp = 900;
    tampered.barricades[0].hp = 500;
    expectRejectedAndFreshFallback(tampered, 'barricade maxHp mismatch');

    const zeroHp = cloneSave(save) as RunSaveV1;
    zeroHp.barricades[0].hp = 0;
    expectRejectedAndFreshFallback(zeroHp, 'barricade hp 0');

    const zeroBase = cloneSave(save) as RunSaveV1;
    zeroBase.base.hp = 0;
    expectRejectedAndFreshFallback(zeroBase, 'base hp 0');
  });

  it('R1-01c: rejects structures placed on invalid cells or with inconsistent padIndex/coordinates', () => {
    const g = prepGame(743, 1000);
    g.placeBarricade({ x: 10, y: 8 });
    buildTowerTo(g, 8, 'pistol', 1);
    const save = cloneSave(g.toSave()!) as RunSaveV1;
    expect(getTileKind(TOWER_PADS[8].cell.x, TOWER_PADS[8].cell.y)).toBe('pad');
    expect(isValidRunSave(save)).toBe(true);

    const badBarricade = cloneSave(save) as RunSaveV1;
    badBarricade.barricades[0].cell = { x: 11, y: 8 }; // protected base apron
    badBarricade.barricades[0].x = 11.5;
    badBarricade.barricades[0].y = 8.5;
    expectRejectedAndFreshFallback(badBarricade, 'barricade protected cell');

    const badTowerCell = cloneSave(save) as RunSaveV1;
    badTowerCell.towers[0].cell = { x: 12, y: 8 }; // base tile, not a pad
    badTowerCell.towers[0].x = 100;
    badTowerCell.towers[0].y = 100;
    expectRejectedAndFreshFallback(badTowerCell, 'tower non-pad cell');

    const badPadIndex = cloneSave(save) as RunSaveV1;
    badPadIndex.towers[0].padIndex = 0; // does not match cell of pad 8
    expectRejectedAndFreshFallback(badPadIndex, 'tower padIndex mismatch');

    // boundary: road cell but coordinates are not the cell center
    const offCenterBarricade = cloneSave(save) as RunSaveV1;
    expect(getTileKind(10, 8)).toBe('road');
    offCenterBarricade.barricades[0].x = 10.4;
    expectRejectedAndFreshFallback(offCenterBarricade, 'barricade off-center coords');

    // boundary: pad cell/padIndex correct but tower coordinates off the pad center
    const offCenterTower = cloneSave(save) as RunSaveV1;
    offCenterTower.towers[0].x = TOWER_PADS[8].x + 0.1;
    expectRejectedAndFreshFallback(offCenterTower, 'tower off-center coords');

    // boundary: duplicate id across a barricade and a tower
    const dupId = cloneSave(save) as RunSaveV1;
    dupId.barricades[0].id = dupId.towers[0].id;
    expectRejectedAndFreshFallback(dupId, 'duplicate structure id');
  });

  it('R1-01d: upgradeBase(fortify) on a loaded valid save raises or preserves HP and the result remains saveable', () => {
    const g = prepGame(745, 1000);
    g.placeBarricade({ x: 10, y: 8 });
    const b = g.state.barricades[0];
    g.state.base.hp = 80; // damage 20
    b.hp = 50; // damage 60
    const save = g.toSave()!;
    expect(isValidRunSave(save)).toBe(true);
    const restored = Game.fromSave(cloneSave(save));
    expect(restored.state.base.hp).toBe(80);
    expect(restored.state.barricades[0].hp).toBe(50);

    const res = restored.upgradeBase('fortify');
    expect(res).toEqual({ ok: true, cost: 80 });
    expect(restored.state.base).toMatchObject({ hp: 100, maxHp: 120 });
    expect(restored.state.base.hp).toBeGreaterThanOrEqual(80);
    expect(restored.state.base.maxHp - restored.state.base.hp).toBe(20);
    const upgraded = restored.state.barricades[0];
    expect(upgraded).toMatchObject({ hp: 67, maxHp: 127 });
    expect(upgraded.hp).toBeGreaterThanOrEqual(50);
    expect(upgraded.maxHp - upgraded.hp).toBe(60);

    const upgradedSave = restored.toSave();
    expect(upgradedSave).not.toBeNull();
    expect(isValidRunSave(upgradedSave)).toBe(true);
    const store = new MemoryStorage();
    expect(writeRunSave(upgradedSave!, store)).toBe(true);
    expect(loadRunSave(store)).toEqual(upgradedSave);
    const roundTrip = Game.fromSave(loadRunSave(store)!);
    expect(roundTrip.state.base).toEqual(restored.state.base);
    expect(roundTrip.state.barricades).toEqual(restored.state.barricades);
  });
});
