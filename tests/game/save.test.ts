import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_META, DEFAULT_SETTINGS, GRID_H, GRID_W } from '../../src/game/config';
import {
  META_KEY,
  SAVE_KEY,
  SETTINGS_KEY,
  clearRunSave,
  cloneRunSave,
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
} from '../../src/game/save';
import type { Barricade, MetaData, RunSaveV1, Settings, Tower } from '../../src/game/types';

class MemoryStorage implements StorageLike {
  readonly data = new Map<string, string>();
  failGet = false;
  failSet = false;
  failRemove = false;
  setCalls = 0;

  getItem(key: string): string | null {
    if (this.failGet) throw new Error('getItem blocked');
    return this.data.has(key) ? (this.data.get(key) as string) : null;
  }

  setItem(key: string, value: string): void {
    this.setCalls += 1;
    if (this.failSet) throw new Error('QuotaExceededError');
    this.data.set(key, String(value));
  }

  removeItem(key: string): void {
    if (this.failRemove) throw new Error('removeItem blocked');
    this.data.delete(key);
  }
}

function makeBarricade(overrides: Partial<Barricade> = {}): Barricade {
  // Tier 2 on a road cell at fortify Lv1 (makeSave's base): maxHp = round(240 × 1.15) = 276.
  return {
    id: 1,
    tier: 2,
    cell: { x: 6, y: 1 },
    x: 6.5,
    y: 1.5,
    hp: 200,
    maxHp: 276,
    totalInvested: 55,
    ...overrides,
  };
}

function makeTower(overrides: Partial<Tower> = {}): Tower {
  // Pad index 1 = TOWER_PADS[1] = cell (5, 2), center (5.5, 2.5).
  return {
    id: 2,
    type: 'pistol',
    level: 2,
    padIndex: 1,
    cell: { x: 5, y: 2 },
    x: 5.5,
    y: 2.5,
    cooldown: 0.25,
    targetId: 7,
    angle: -0.5,
    ramp: 0,
    totalInvested: 110,
    ...overrides,
  };
}

function makeSave(): RunSaveV1 {
  return {
    version: 1,
    savedAt: 1766000000000,
    seed: 123456789,
    rngState: 987654321,
    wave: 5,
    endless: false,
    scrap: 123.5,
    base: { hp: 86, maxHp: 120, levels: { fortify: 1, armory: 1, survivors: 0 } },
    barricades: [
      makeBarricade(),
      makeBarricade({
        id: 3,
        tier: 4,
        cell: { x: 2, y: 6 },
        x: 2.5,
        y: 6.5,
        hp: 900,
        maxHp: 1035, // round(900 × 1.15)
        totalInvested: 255,
      }),
    ],
    towers: [
      makeTower(),
      makeTower({
        id: 4,
        type: 'mg',
        level: 3,
        padIndex: 5,
        cell: { x: 8, y: 4 },
        x: 8.5,
        y: 4.5,
        cooldown: 0,
        targetId: null,
        angle: 3.14,
        ramp: 0.75,
        totalInvested: 450,
      }),
    ],
    stats: { kills: 42, scrapEarned: 610, barricadesLost: 2, enemiesBreached: 3, timePlayed: 312.5 },
    nextId: 5,
    totalTime: 333.25,
  };
}

function jsonClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function storeRaw(store: MemoryStorage, key: string, value: unknown): void {
  store.data.set(key, typeof value === 'string' ? value : JSON.stringify(value));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('save: constants', () => {
  it('uses the contract storage keys', () => {
    expect(SAVE_KEY).toBe('zdefence.save.v1');
    expect(META_KEY).toBe('zdefence.meta.v1');
    expect(SETTINGS_KEY).toBe('zdefence.settings.v1');
  });
});

describe('save: run save roundtrip', () => {
  it('writeRunSave / loadRunSave roundtrip preserves every field', () => {
    const store = new MemoryStorage();
    const save = makeSave();
    expect(writeRunSave(save, store)).toBe(true);
    expect(store.data.has(SAVE_KEY)).toBe(true);
    expect(store.data.size).toBe(1);
    const stored = JSON.parse(store.data.get(SAVE_KEY) as string) as RunSaveV1;
    expect(stored.version).toBe(1);
    expect(stored).toEqual(save);

    const loaded = loadRunSave(store);
    expect(loaded).toEqual(save);
    expect(loaded).not.toBe(save);
    expect(loaded!.base).not.toBe(save.base);
    expect(loaded!.base.levels).not.toBe(save.base.levels);
    expect(loaded!.barricades).not.toBe(save.barricades);
    expect(loaded!.barricades[0]).not.toBe(save.barricades[0]);
    expect(loaded!.barricades[0].cell).not.toBe(save.barricades[0].cell);
    expect(loaded!.towers[0]).not.toBe(save.towers[0]);
    expect(loaded!.towers[0].cell).not.toBe(save.towers[0].cell);
    expect(loaded!.stats).not.toBe(save.stats);
    // Deep values intact.
    expect(loaded!.version).toBe(1);
    expect(loaded!.wave).toBe(5);
    expect(loaded!.base.levels).toEqual({ fortify: 1, armory: 1, survivors: 0 });
    expect(loaded!.barricades[1].cell).toEqual({ x: 2, y: 6 });
    expect(loaded!.barricades[0].maxHp).toBe(276);
    expect(loaded!.barricades[1].maxHp).toBe(1035);
    expect(loaded!.towers[1].type).toBe('mg');
    expect(loaded!.towers[1].cell).toEqual({ x: 8, y: 4 });
    expect(loaded!.towers[1].targetId).toBeNull();
    expect(loaded!.towers[0].targetId).toBe(7);
    expect(loaded!.stats.timePlayed).toBe(312.5);
    expect(loaded!.nextId).toBe(5);
    expect(loaded!.totalTime).toBe(333.25);
  });

  it('returned save is detached from later storage mutation and from its own mutation', () => {
    const store = new MemoryStorage();
    const save = makeSave();
    expect(writeRunSave(save, store)).toBe(true);
    const first = loadRunSave(store)!;
    first.scrap = 0;
    first.barricades[0].hp = 1;
    first.towers[0].cell.x = 0;
    first.base.levels.fortify = 3;
    expect(loadRunSave(store)).toEqual(save);
  });

  it('writeRunSave always writes version 1', () => {
    const store = new MemoryStorage();
    const weird = { ...makeSave(), version: 2 } as unknown as RunSaveV1;
    expect(writeRunSave(weird, store)).toBe(true);
    const stored = JSON.parse(store.data.get(SAVE_KEY) as string) as RunSaveV1;
    expect(stored.version).toBe(1);
    expect(loadRunSave(store)?.version).toBe(1);
  });

  it('writeRunSave refuses invalid saves without throwing or overwriting valid data', () => {
    const store = new MemoryStorage();
    const save = makeSave();
    expect(writeRunSave(save, store)).toBe(true);
    const before = store.data.get(SAVE_KEY);
    const bad = { ...makeSave(), wave: 0 };
    expect(writeRunSave(bad, store)).toBe(false);
    expect(store.data.get(SAVE_KEY)).toBe(before);
    expect(writeRunSave(null as unknown as RunSaveV1, store)).toBe(false);
    expect(writeRunSave(undefined as unknown as RunSaveV1, store)).toBe(false);
    expect(store.data.get(SAVE_KEY)).toBe(before);
  });

  it('clearRunSave removes only the run save key', () => {
    const store = new MemoryStorage();
    store.data.set(META_KEY, 'meta');
    store.data.set(SETTINGS_KEY, 'settings');
    expect(writeRunSave(makeSave(), store)).toBe(true);
    expect(store.data.has(SAVE_KEY)).toBe(true);
    expect(() => clearRunSave(store)).not.toThrow();
    expect(store.data.has(SAVE_KEY)).toBe(false);
    expect(store.data.get(META_KEY)).toBe('meta');
    expect(store.data.get(SETTINGS_KEY)).toBe('settings');
    expect(loadRunSave(store)).toBeNull();
    // Clearing again when absent is a harmless no-op.
    expect(() => clearRunSave(store)).not.toThrow();
  });

  it('loadRunSave returns null for missing, corrupt or non-save data', () => {
    const store = new MemoryStorage();
    expect(loadRunSave(store)).toBeNull();
    for (const raw of ['', '{oops', 'not json', 'null', '[]', '"text"', '42', 'true', '{}']) {
      storeRaw(store, SAVE_KEY, raw);
      expect(loadRunSave(store), `raw=${raw}`).toBeNull();
    }
  });

  it('rejects cross-inconsistent endless/wave combinations', () => {
    const base = makeSave();
    expect(isValidRunSave({ ...base, wave: 12, endless: false })).toBe(true);
    expect(isValidRunSave({ ...base, wave: 13, endless: false })).toBe(false);
    expect(isValidRunSave({ ...base, wave: 12, endless: true })).toBe(false);
    expect(isValidRunSave({ ...base, wave: 13, endless: true })).toBe(true);
    expect(isValidRunSave({ ...base, wave: 20, endless: true })).toBe(true);
  });

  it('loadRunSave rejects a structurally valid save with the wrong version', () => {
    const store = new MemoryStorage();
    storeRaw(store, SAVE_KEY, { ...makeSave(), version: 2 });
    expect(loadRunSave(store)).toBeNull();
    storeRaw(store, SAVE_KEY, { ...makeSave(), version: 0 });
    expect(loadRunSave(store)).toBeNull();
    storeRaw(store, SAVE_KEY, { ...makeSave(), version: '1' });
    expect(loadRunSave(store)).toBeNull();
    storeRaw(store, SAVE_KEY, (() => {
      const copy: Record<string, unknown> = { ...makeSave() };
      delete copy.version;
      return copy;
    })());
    expect(loadRunSave(store)).toBeNull();
  });
});

describe('save: isValidRunSave validation', () => {
  it('accepts a well-formed save and valid edge cases', () => {
    expect(isValidRunSave(makeSave())).toBe(true);

    // Minimal save: full base, no structures, nextId 1.
    const minimal: RunSaveV1 = {
      version: 1,
      savedAt: 0,
      seed: 0,
      rngState: 0,
      wave: 1,
      endless: false,
      scrap: 0,
      base: { hp: 100, maxHp: 100, levels: { fortify: 0, armory: 0, survivors: 0 } },
      barricades: [],
      towers: [],
      stats: { kills: 0, scrapEarned: 0, barricadesLost: 0, enemiesBreached: 0, timePlayed: 0 },
      nextId: 1,
      totalTime: 0,
    };
    expect(isValidRunSave(minimal)).toBe(true);

    // Endless high wave, max levels, hp tolerance, edge pad indices 0 and 9.
    const edge = makeSave();
    edge.wave = 100000;
    edge.endless = true;
    edge.base = { hp: 160 + 5e-7, maxHp: 160, levels: { fortify: 3, armory: 3, survivors: 3 } };
    edge.barricades = [
      makeBarricade({
        id: 0,
        tier: 1,
        cell: { x: 8, y: 1 },
        x: 8.5,
        y: 1.5,
        hp: 165 + 5e-7, // tier-1 fortify 3 = 110 × 1.5 = 165
        maxHp: 165,
        totalInvested: 0,
      }),
    ];
    edge.towers = [
      makeTower({
        id: 1,
        type: 'grenade',
        level: 4,
        padIndex: 0,
        cell: { x: 2, y: 2 },
        x: 2.5,
        y: 2.5,
        ramp: 1,
        targetId: 0,
        cooldown: 0,
      }),
      makeTower({
        id: 5,
        type: 'mg',
        level: 1,
        padIndex: 9,
        cell: { x: 4, y: 9 },
        x: 4.5,
        y: 9.5,
        ramp: 0,
        targetId: null,
        cooldown: 0,
      }),
    ];
    edge.nextId = 6;
    expect(isValidRunSave(edge)).toBe(true);

    // Unknown extra top-level keys are tolerated (forward compatible).
    expect(isValidRunSave({ ...makeSave(), futureField: { anything: true } })).toBe(true);
  });

  it('rejects null, primitives and arrays', () => {
    for (const bad of [null, undefined, 0, 1, 'save', true, [], [makeSave()], () => undefined, new Date()]) {
      expect(isValidRunSave(bad)).toBe(false);
    }
  });

  it('isolates every field via cloneRunSave', () => {
    const save = makeSave();
    const copy = cloneRunSave(save);
    expect(copy).toEqual(save);
    copy.barricades[0].cell.x = 9;
    copy.towers[1].targetId = 1;
    copy.stats.kills = 0;
    copy.base.levels.armory = 0;
    expect(save.barricades[0].cell.x).toBe(6);
    expect(save.towers[1].targetId).toBeNull();
    expect(save.stats.kills).toBe(42);
    expect(save.base.levels.armory).toBe(1);
  });

  type Mutator = (save: any) => void;
  const invalidCases: Array<[string, Mutator]> = [
    // top-level scalars
    ['version 2', (s) => { s.version = 2; }],
    ['version "1"', (s) => { s.version = '1'; }],
    ['missing version', (s) => { delete s.version; }],
    ['savedAt NaN', (s) => { s.savedAt = Number.NaN; }],
    ['savedAt Infinity', (s) => { s.savedAt = Number.POSITIVE_INFINITY; }],
    ['savedAt string', (s) => { s.savedAt = '123'; }],
    ['savedAt missing', (s) => { delete s.savedAt; }],
    ['seed string', (s) => { s.seed = '1'; }],
    ['seed null', (s) => { s.seed = null; }],
    ['seed NaN', (s) => { s.seed = Number.NaN; }],
    ['rngState Infinity', (s) => { s.rngState = Number.POSITIVE_INFINITY; }],
    ['rngState missing', (s) => { delete s.rngState; }],
    ['wave 0', (s) => { s.wave = 0; }],
    ['wave -1', (s) => { s.wave = -1; }],
    ['wave 1.5', (s) => { s.wave = 1.5; }],
    ['wave 100001', (s) => { s.wave = 100001; }],
    ['wave string', (s) => { s.wave = '5'; }],
    ['wave null', (s) => { s.wave = null; }],
    ['endless "true"', (s) => { s.endless = 'true'; }],
    ['endless 1', (s) => { s.endless = 1; }],
    ['endless missing', (s) => { delete s.endless; }],
    ['scrap negative', (s) => { s.scrap = -0.01; }],
    ['scrap NaN', (s) => { s.scrap = Number.NaN; }],
    ['scrap string', (s) => { s.scrap = '100'; }],
    ['scrap Infinity', (s) => { s.scrap = Number.POSITIVE_INFINITY; }],
    ['nextId 0', (s) => { s.nextId = 0; }],
    ['nextId -1', (s) => { s.nextId = -1; }],
    ['nextId float', (s) => { s.nextId = 1.5; }],
    ['nextId string', (s) => { s.nextId = '5'; }],
    ['nextId not greater than max id', (s) => { s.nextId = 4; }],
    ['nextId smaller than a barricade id', (s) => { s.nextId = 3; }],
    ['totalTime negative', (s) => { s.totalTime = -1; }],
    ['totalTime NaN', (s) => { s.totalTime = Number.NaN; }],
    ['totalTime string', (s) => { s.totalTime = '0'; }],
    ['totalTime missing', (s) => { delete s.totalTime; }],

    // base
    ['base null', (s) => { s.base = null; }],
    ['base missing', (s) => { delete s.base; }],
    ['base hp negative', (s) => { s.base.hp = -1; }],
    ['base hp zero (defeat cannot be saved)', (s) => { s.base.hp = 0; }],
    ['base hp above maxHp', (s) => { s.base.hp = 120.001; }],
    ['base maxHp 0', (s) => { s.base.maxHp = 0; }],
    ['base maxHp contradicts fortify level', (s) => { s.base.maxHp = 100; s.base.hp = 80; }],
    ['base hp string', (s) => { s.base.hp = '86'; }],
    ['base hp NaN', (s) => { s.base.hp = Number.NaN; }],
    ['base levels missing object', (s) => { s.base.levels = null; }],
    ['base levels missing fortify', (s) => { delete s.base.levels.fortify; }],
    ['base levels missing armory', (s) => { delete s.base.levels.armory; }],
    ['base levels missing survivors', (s) => { delete s.base.levels.survivors; }],
    ['base levels fortify 4', (s) => { s.base.levels.fortify = 4; }],
    ['base levels armory -1', (s) => { s.base.levels.armory = -1; }],
    ['base levels survivors 1.5', (s) => { s.base.levels.survivors = 1.5; }],
    ['base levels string value', (s) => { s.base.levels.fortify = '1'; }],

    // barricades
    ['barricades missing', (s) => { delete s.barricades; }],
    ['barricades object', (s) => { s.barricades = {}; }],
    ['barricades null', (s) => { s.barricades = null; }],
    ['barricade null entry', (s) => { s.barricades.push(null); }],
    ['barricade id negative', (s) => { s.barricades[0].id = -1; }],
    ['barricade id float', (s) => { s.barricades[0].id = 1.5; }],
    ['barricade id string', (s) => { s.barricades[0].id = '1'; }],
    ['barricade duplicate id with barricade', (s) => { s.barricades[1].id = 1; }],
    ['barricade duplicate id with tower', (s) => { s.barricades[0].id = 2; }],
    ['barricade duplicate cell', (s) => { s.barricades[1].cell = { x: 6, y: 1 }; s.barricades[1].x = 6.5; s.barricades[1].y = 1.5; }],
    ['barricade tier 0', (s) => { s.barricades[0].tier = 0; }],
    ['barricade tier 5', (s) => { s.barricades[0].tier = 5; }],
    ['barricade tier 1.5', (s) => { s.barricades[0].tier = 1.5; }],
    ['barricade tier string', (s) => { s.barricades[0].tier = '2'; }],
    ['barricade cell null', (s) => { s.barricades[0].cell = null; }],
    ['barricade cell x out of grid', (s) => { s.barricades[0].cell = { x: GRID_W, y: 0 }; }],
    ['barricade cell y out of grid', (s) => { s.barricades[0].cell = { x: 0, y: GRID_H }; }],
    ['barricade cell negative', (s) => { s.barricades[0].cell = { x: -1, y: 0 }; }],
    ['barricade cell float', (s) => { s.barricades[0].cell = { x: 1.5, y: 2 }; }],
    ['barricade cell missing y', (s) => { s.barricades[0].cell = { x: 1 }; }],
    ['barricade x string', (s) => { s.barricades[0].x = '3.5'; }],
    ['barricade y NaN', (s) => { s.barricades[0].y = Number.NaN; }],
    ['barricade hp negative', (s) => { s.barricades[0].hp = -0.1; }],
    ['barricade hp zero (destroyed cannot be saved)', (s) => { s.barricades[0].hp = 0; }],
    ['barricade hp NaN', (s) => { s.barricades[0].hp = Number.NaN; }],
    ['barricade hp above maxHp', (s) => { s.barricades[0].hp = s.barricades[0].maxHp + 0.01; }],
    ['barricade maxHp 0', (s) => { s.barricades[0].maxHp = 0; }],
    ['barricade maxHp negative', (s) => { s.barricades[0].maxHp = -10; }],
    ['barricade maxHp contradicts tier×fortify', (s) => { s.barricades[0].maxHp = 240; s.barricades[0].hp = 200; }],
    ['barricade on protected cell', (s) => { s.barricades[0].cell = { x: 11, y: 8 }; s.barricades[0].x = 11.5; s.barricades[0].y = 8.5; }],
    ['barricade on blocked cell', (s) => { s.barricades[0].cell = { x: 0, y: 0 }; s.barricades[0].x = 0.5; s.barricades[0].y = 0.5; }],
    ['barricade on pad cell', (s) => { s.barricades[0].cell = { x: 5, y: 2 }; s.barricades[0].x = 5.5; s.barricades[0].y = 2.5; }],
    ['barricade coords not cell center', (s) => { s.barricades[0].x = 7.5; }],
    ['barricade totalInvested negative', (s) => { s.barricades[0].totalInvested = -1; }],
    ['barricade totalInvested string', (s) => { s.barricades[0].totalInvested = '55'; }],
    ['barricade missing hp', (s) => { delete s.barricades[0].hp; }],

    // towers
    ['towers missing', (s) => { delete s.towers; }],
    ['towers object', (s) => { s.towers = {}; }],
    ['tower null entry', (s) => { s.towers.push(null); }],
    ['tower id negative', (s) => { s.towers[0].id = -1; }],
    ['tower id float', (s) => { s.towers[0].id = 2.2; }],
    ['tower duplicate id with tower', (s) => { s.towers[1].id = 2; }],
    ['tower duplicate id with barricade', (s) => { s.towers[0].id = 1; }],
    ['tower invalid type', (s) => { s.towers[0].type = 'laser'; }],
    ['tower type not string', (s) => { s.towers[0].type = 1; }],
    ['tower level 0', (s) => { s.towers[0].level = 0; }],
    ['tower level 5', (s) => { s.towers[0].level = 5; }],
    ['tower level 2.5', (s) => { s.towers[0].level = 2.5; }],
    ['tower padIndex 10', (s) => { s.towers[0].padIndex = 10; }],
    ['tower padIndex -1', (s) => { s.towers[0].padIndex = -1; }],
    ['tower padIndex float', (s) => { s.towers[0].padIndex = 1.5; }],
    ['tower padIndex contradicts cell', (s) => { s.towers[0].padIndex = 0; }],
    ['tower cell contradicts padIndex', (s) => { s.towers[0].cell = { x: 12, y: 8 }; }],
    ['tower coords not pad center', (s) => { s.towers[0].x = 100; }],
    ['tower duplicate padIndex', (s) => { s.towers[1].padIndex = 1; s.towers[1].cell = { x: 5, y: 2 }; s.towers[1].x = 5.5; s.towers[1].y = 2.5; }],
    ['tower cell out of grid', (s) => { s.towers[0].cell = { x: GRID_W, y: 1 }; }],
    ['tower cell negative y', (s) => { s.towers[0].cell = { x: 6, y: -1 }; }],
    ['tower cell duplicate with tower', (s) => { s.towers[1].padIndex = 1; s.towers[1].cell = { x: 5, y: 2 }; s.towers[1].x = 5.5; s.towers[1].y = 2.5; }],
    ['tower cell duplicate with barricade', (s) => { s.towers[0].padIndex = 0; s.towers[0].cell = { x: 2, y: 2 }; s.towers[0].x = 2.5; s.towers[0].y = 2.5; s.barricades[0].cell = { x: 2, y: 2 }; s.barricades[0].x = 2.5; s.barricades[0].y = 2.5; }],
    ['tower cell null', (s) => { s.towers[0].cell = null; }],
    ['tower x string', (s) => { s.towers[0].x = '6.5'; }],
    ['tower y Infinity', (s) => { s.towers[0].y = Number.POSITIVE_INFINITY; }],
    ['tower cooldown negative', (s) => { s.towers[0].cooldown = -0.1; }],
    ['tower cooldown string', (s) => { s.towers[0].cooldown = '0'; }],
    ['tower targetId string', (s) => { s.towers[0].targetId = '7'; }],
    ['tower targetId NaN', (s) => { s.towers[0].targetId = Number.NaN; }],
    ['tower targetId undefined', (s) => { delete s.towers[0].targetId; }],
    ['tower angle string', (s) => { s.towers[0].angle = '0'; }],
    ['tower angle NaN', (s) => { s.towers[0].angle = Number.NaN; }],
    ['tower ramp 1.1', (s) => { s.towers[0].ramp = 1.1; }],
    ['tower ramp -0.1', (s) => { s.towers[0].ramp = -0.1; }],
    ['tower ramp string', (s) => { s.towers[0].ramp = '0'; }],
    ['tower totalInvested negative', (s) => { s.towers[0].totalInvested = -5; }],
    ['tower totalInvested string', (s) => { s.towers[0].totalInvested = '110'; }],
    ['tower missing targetId', (s) => { delete s.towers[1].targetId; }],

    // stats
    ['stats missing', (s) => { delete s.stats; }],
    ['stats null', (s) => { s.stats = null; }],
    ['stats kills negative', (s) => { s.stats.kills = -1; }],
    ['stats kills NaN', (s) => { s.stats.kills = Number.NaN; }],
    ['stats kills string', (s) => { s.stats.kills = '42'; }],
    ['stats scrapEarned negative', (s) => { s.stats.scrapEarned = -1; }],
    ['stats scrapEarned missing', (s) => { delete s.stats.scrapEarned; }],
    ['stats barricadesLost negative', (s) => { s.stats.barricadesLost = -1; }],
    ['stats enemiesBreached string', (s) => { s.stats.enemiesBreached = '3'; }],
    ['stats enemiesBreached Infinity', (s) => { s.stats.enemiesBreached = Number.POSITIVE_INFINITY; }],
    ['stats timePlayed negative', (s) => { s.stats.timePlayed = -0.5; }],
    ['stats timePlayed missing', (s) => { delete s.stats.timePlayed; }],
  ];

  it('accepts semantically consistent fortify/tier/HP variations', () => {
    const s = makeSave();
    s.base.levels.fortify = 2;
    s.base.maxHp = 140;
    s.base.hp = 120;
    s.barricades[0].maxHp = 312; // tier 2 × 1.3
    s.barricades[1].maxHp = 1170; // tier 4 × 1.3
    expect(isValidRunSave(s)).toBe(true);
  });

  it('rejects each invalid save structurally (isValidRunSave)', () => {
    for (const [label, mutate] of invalidCases) {
      const save = jsonClone(makeSave()) as any;
      mutate(save);
      expect(isValidRunSave(save), label).toBe(false);
    }
  });

  it('rejects each invalid save when loaded from storage (loadRunSave → null)', () => {
    for (const [label, mutate] of invalidCases) {
      // JSON has no NaN: it serializes to null, which is a legal targetId ("no target").
      if (label === 'tower targetId NaN') continue;
      const store = new MemoryStorage();
      const save = jsonClone(makeSave()) as any;
      mutate(save);
      store.data.set(SAVE_KEY, JSON.stringify(save));
      expect(loadRunSave(store), label).toBeNull();
    }
  });

  it('JSON serialization turns a NaN targetId into null (legal "no target"), while NaN itself is rejected', () => {
    const save = jsonClone(makeSave()) as any;
    save.towers[0].targetId = Number.NaN;
    expect(isValidRunSave(save)).toBe(false);
    const store = new MemoryStorage();
    store.data.set(SAVE_KEY, JSON.stringify(save));
    const loaded = loadRunSave(store);
    expect(loaded).not.toBeNull();
    expect(loaded!.towers[0].targetId).toBeNull();
  });

  it('hp tolerance allows tiny float overshoot but rejects real overshoot', () => {
    const almost = makeSave();
    almost.base.hp = almost.base.maxHp + 5e-7;
    almost.barricades[0].hp = almost.barricades[0].maxHp + 5e-7;
    expect(isValidRunSave(almost)).toBe(true);

    const over = makeSave();
    over.base.hp = over.base.maxHp + 1e-4;
    expect(isValidRunSave(over)).toBe(false);

    const overBarricade = makeSave();
    overBarricade.barricades[0].hp = overBarricade.barricades[0].maxHp + 1e-4;
    expect(isValidRunSave(overBarricade)).toBe(false);

    const exactlyMax = makeSave();
    exactlyMax.base.hp = exactlyMax.base.maxHp;
    exactlyMax.barricades[0].hp = exactlyMax.barricades[0].maxHp;
    expect(isValidRunSave(exactlyMax)).toBe(true);
  });
});

describe('save: failure handling', () => {
  it('writeRunSave returns false (no throw) when setItem throws', () => {
    const store = new MemoryStorage();
    store.failSet = true;
    expect(() => writeRunSave(makeSave(), store)).not.toThrow();
    expect(writeRunSave(makeSave(), store)).toBe(false);
    expect(store.data.has(SAVE_KEY)).toBe(false);
  });

  it('loadRunSave returns null when getItem throws', () => {
    const store = new MemoryStorage();
    expect(writeRunSave(makeSave(), store)).toBe(true);
    store.failGet = true;
    expect(() => loadRunSave(store)).not.toThrow();
    expect(loadRunSave(store)).toBeNull();
  });

  it('clearRunSave never throws when removeItem throws', () => {
    const store = new MemoryStorage();
    store.failRemove = true;
    expect(writeRunSave(makeSave(), store)).toBe(true);
    expect(() => clearRunSave(store)).not.toThrow();
    expect(store.data.has(SAVE_KEY)).toBe(true);
  });

  it('meta/settings loaders fall back to defaults when getItem throws', () => {
    const store = new MemoryStorage();
    expect(writeMeta({ bestWave: 9, clears: 1, totalKills: 10, tutorialSeen: true }, store)).toBe(true);
    expect(writeSettings({ ...DEFAULT_SETTINGS, volume: 0.1 }, store)).toBe(true);
    store.failGet = true;
    expect(loadMeta(store)).toEqual(DEFAULT_META);
    expect(loadSettings(store)).toEqual(DEFAULT_SETTINGS);
  });

  it('meta/settings writers return false (no throw) when setItem throws', () => {
    const store = new MemoryStorage();
    store.failSet = true;
    expect(() => writeMeta(DEFAULT_META, store)).not.toThrow();
    expect(writeMeta(DEFAULT_META, store)).toBe(false);
    expect(() => writeSettings(DEFAULT_SETTINGS, store)).not.toThrow();
    expect(writeSettings(DEFAULT_SETTINGS, store)).toBe(false);
    expect(store.data.size).toBe(0);
  });

  it('tolerates injected storage objects whose methods throw synchronously', () => {
    const broken: StorageLike = {
      getItem() { throw new Error('boom'); },
      setItem() { throw new Error('boom'); },
      removeItem() { throw new Error('boom'); },
    };
    expect(loadRunSave(broken)).toBeNull();
    expect(writeRunSave(makeSave(), broken)).toBe(false);
    expect(() => clearRunSave(broken)).not.toThrow();
    expect(loadMeta(broken)).toEqual(DEFAULT_META);
    expect(writeMeta(DEFAULT_META, broken)).toBe(false);
    expect(loadSettings(broken)).toEqual(DEFAULT_SETTINGS);
    expect(writeSettings(DEFAULT_SETTINGS, broken)).toBe(false);
  });

  it('works safely with no storage passed and no window (Node environment)', () => {
    expect(typeof window).toBe('undefined');
    expect(loadRunSave()).toBeNull();
    expect(loadMeta()).toEqual(DEFAULT_META);
    expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
    expect(writeRunSave(makeSave())).toBe(false);
    expect(writeMeta(DEFAULT_META)).toBe(false);
    expect(writeSettings(DEFAULT_SETTINGS)).toBe(false);
    expect(() => clearRunSave()).not.toThrow();
  });

  it('uses window.localStorage when storage is omitted', () => {
    const fake = new MemoryStorage();
    vi.stubGlobal('window', { localStorage: fake });
    const save = makeSave();
    expect(writeRunSave(save)).toBe(true);
    expect(loadRunSave()).toEqual(save);
    expect(writeMeta({ bestWave: 9, clears: 2, totalKills: 40, tutorialSeen: true })).toBe(true);
    expect(loadMeta()).toEqual({ bestWave: 9, clears: 2, totalKills: 40, tutorialSeen: true });
    expect(writeSettings({ ...DEFAULT_SETTINGS, volume: 0.25, muted: true })).toBe(true);
    expect(loadSettings()).toEqual({ ...DEFAULT_SETTINGS, volume: 0.25, muted: true });
    clearRunSave();
    expect(loadRunSave()).toBeNull();
    expect(loadMeta().bestWave).toBe(9);
  });

  it('falls back safely when window.localStorage getter throws (sandboxed/private mode)', () => {
    const hostileWindow: Record<string, unknown> = {};
    Object.defineProperty(hostileWindow, 'localStorage', {
      get() {
        throw new Error('SecurityError');
      },
    });
    vi.stubGlobal('window', hostileWindow);
    expect(loadRunSave()).toBeNull();
    expect(loadMeta()).toEqual(DEFAULT_META);
    expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
    expect(writeRunSave(makeSave())).toBe(false);
    expect(writeMeta(DEFAULT_META)).toBe(false);
    expect(writeSettings(DEFAULT_SETTINGS)).toBe(false);
    expect(() => clearRunSave()).not.toThrow();
  });

  it('falls back safely when window.localStorage methods throw', () => {
    const fake = new MemoryStorage();
    vi.stubGlobal('window', { localStorage: fake });
    expect(writeRunSave(makeSave())).toBe(true);
    expect(writeSettings({ ...DEFAULT_SETTINGS, volume: 0.3 })).toBe(true);
    fake.failSet = true;
    fake.failGet = true;
    fake.failRemove = true;
    expect(writeRunSave(makeSave())).toBe(false);
    expect(loadRunSave()).toBeNull();
    expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
    expect(writeSettings(DEFAULT_SETTINGS)).toBe(false);
    expect(() => clearRunSave()).not.toThrow();
  });

  it('falls back when window exists without localStorage', () => {
    vi.stubGlobal('window', {});
    expect(loadRunSave()).toBeNull();
    expect(loadMeta()).toEqual(DEFAULT_META);
    expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
    expect(writeRunSave(makeSave())).toBe(false);
    expect(writeMeta(DEFAULT_META)).toBe(false);
    expect(writeSettings(DEFAULT_SETTINGS)).toBe(false);
    expect(() => clearRunSave()).not.toThrow();
  });
});

describe('save: meta', () => {
  it('returns default meta clones when missing or corrupt', () => {
    const store = new MemoryStorage();
    const first = loadMeta(store);
    expect(first).toEqual(DEFAULT_META);
    expect(first).not.toBe(DEFAULT_META);
    first.bestWave = 99;
    first.tutorialSeen = true;
    expect(loadMeta(store)).toEqual(DEFAULT_META);
    expect(DEFAULT_META).toEqual({ bestWave: 0, clears: 0, totalKills: 0, tutorialSeen: false });

    for (const raw of ['{bad', '', 'null', '[]', '"x"', '5', 'true']) {
      storeRaw(store, META_KEY, raw);
      expect(loadMeta(store), `raw=${raw}`).toEqual(DEFAULT_META);
    }
  });

  it('merges partial meta with defaults and sanitizes invalid fields', () => {
    const store = new MemoryStorage();
    storeRaw(store, META_KEY, { bestWave: 7 });
    expect(loadMeta(store)).toEqual({ bestWave: 7, clears: 0, totalKills: 0, tutorialSeen: false });

    storeRaw(store, META_KEY, { bestWave: 12, clears: 1, totalKills: 345, tutorialSeen: true });
    expect(loadMeta(store)).toEqual({ bestWave: 12, clears: 1, totalKills: 345, tutorialSeen: true });

    storeRaw(store, META_KEY, {
      bestWave: 13.9, // floor → 13
      clears: 2.999, // floor → 2
      totalKills: 50.5, // floor → 50
      tutorialSeen: true,
    });
    expect(loadMeta(store)).toEqual({ bestWave: 13, clears: 2, totalKills: 50, tutorialSeen: true });

    storeRaw(store, META_KEY, {
      bestWave: -3,
      clears: '5',
      totalKills: null,
      tutorialSeen: 'yes',
    });
    expect(loadMeta(store)).toEqual(DEFAULT_META);

    storeRaw(store, META_KEY, { bestWave: 5, clears: 0, totalKills: 0, tutorialSeen: 1 });
    expect(loadMeta(store).tutorialSeen).toBe(false);
  });

  it('writeMeta sanitizes to the MetaData shape and roundtrips', () => {
    const store = new MemoryStorage();
    const sloppy = {
      bestWave: 4.9,
      clears: -2,
      totalKills: 77.8,
      tutorialSeen: true,
      extra: 'dropped',
    } as unknown as MetaData;
    expect(writeMeta(sloppy, store)).toBe(true);
    const stored = JSON.parse(store.data.get(META_KEY) as string) as Record<string, unknown>;
    expect(stored).toEqual({ bestWave: 4, clears: 0, totalKills: 77, tutorialSeen: true });
    expect(Object.keys(stored).sort()).toEqual(['bestWave', 'clears', 'totalKills', 'tutorialSeen']);
    expect(loadMeta(store)).toEqual({ bestWave: 4, clears: 0, totalKills: 77, tutorialSeen: true });

    const meta: MetaData = { bestWave: 16, clears: 3, totalKills: 1200, tutorialSeen: true };
    expect(writeMeta(meta, store)).toBe(true);
    expect(loadMeta(store)).toEqual(meta);

    // Non-boolean tutorialSeen falls back to default.
    const nonBoolean = { bestWave: 1, clears: 1, totalKills: 1, tutorialSeen: 'yes' } as unknown as MetaData;
    expect(writeMeta(nonBoolean, store)).toBe(true);
    expect(loadMeta(store).tutorialSeen).toBe(false);
    expect(sanitizeMeta(null)).toEqual(DEFAULT_META);
  });
});

describe('save: settings', () => {
  it('returns default settings clones when missing or corrupt', () => {
    const store = new MemoryStorage();
    const first = loadSettings(store);
    expect(first).toEqual(DEFAULT_SETTINGS);
    expect(first).not.toBe(DEFAULT_SETTINGS);
    first.volume = 0;
    first.muted = true;
    expect(loadSettings(store)).toEqual(DEFAULT_SETTINGS);
    expect(DEFAULT_SETTINGS).toEqual({
      volume: 0.7,
      muted: false,
      grain: true,
      shake: true,
      reducedMotion: false,
    });
    for (const raw of ['{bad', '', 'null', '[]', '"x"', '5', 'false']) {
      storeRaw(store, SETTINGS_KEY, raw);
      expect(loadSettings(store), `raw=${raw}`).toEqual(DEFAULT_SETTINGS);
    }
  });

  it('merges partial settings with defaults', () => {
    const store = new MemoryStorage();
    storeRaw(store, SETTINGS_KEY, { volume: 0.3 });
    expect(loadSettings(store)).toEqual({ ...DEFAULT_SETTINGS, volume: 0.3 });

    storeRaw(store, SETTINGS_KEY, { muted: true, reducedMotion: true });
    expect(loadSettings(store)).toEqual({ ...DEFAULT_SETTINGS, muted: true, reducedMotion: true });

    storeRaw(store, SETTINGS_KEY, { grain: false, shake: false });
    expect(loadSettings(store)).toEqual({ ...DEFAULT_SETTINGS, grain: false, shake: false });
  });

  it('clamps volume to 0..1 and falls back for non-number volume', () => {
    const store = new MemoryStorage();
    storeRaw(store, SETTINGS_KEY, { volume: -1 });
    expect(loadSettings(store).volume).toBe(0);
    storeRaw(store, SETTINGS_KEY, { volume: -0.0001 });
    expect(loadSettings(store).volume).toBe(0);
    storeRaw(store, SETTINGS_KEY, { volume: 2 });
    expect(loadSettings(store).volume).toBe(1);
    storeRaw(store, SETTINGS_KEY, { volume: 1.5 });
    expect(loadSettings(store).volume).toBe(1);
    storeRaw(store, SETTINGS_KEY, { volume: 0 });
    expect(loadSettings(store).volume).toBe(0);
    storeRaw(store, SETTINGS_KEY, { volume: 1 });
    expect(loadSettings(store).volume).toBe(1);
    storeRaw(store, SETTINGS_KEY, { volume: 0.85 });
    expect(loadSettings(store).volume).toBe(0.85);

    for (const bad of ['0.5', null, true, {}, [], undefined]) {
      storeRaw(store, SETTINGS_KEY, { volume: bad });
      expect(loadSettings(store).volume, `volume=${String(bad)}`).toBe(DEFAULT_SETTINGS.volume);
    }
    // JSON cannot encode NaN/Infinity; they load as null and fall back to default.
    storeRaw(store, SETTINGS_KEY, '{"volume": NaN}');
    expect(loadSettings(store)).toEqual(DEFAULT_SETTINGS);
    expect(sanitizeSettings({ volume: Number.NaN }).volume).toBe(DEFAULT_SETTINGS.volume);
    expect(sanitizeSettings({ volume: Number.POSITIVE_INFINITY }).volume).toBe(DEFAULT_SETTINGS.volume);
  });

  it('non-boolean boolean fields fall back to defaults individually', () => {
    const store = new MemoryStorage();
    storeRaw(store, SETTINGS_KEY, {
      volume: 0.4,
      muted: 'yes',
      grain: 0,
      shake: null,
      reducedMotion: 1,
    });
    expect(loadSettings(store)).toEqual({ ...DEFAULT_SETTINGS, volume: 0.4 });

    storeRaw(store, SETTINGS_KEY, { muted: true, grain: 'nope', shake: true, reducedMotion: 'no' });
    expect(loadSettings(store)).toEqual({ ...DEFAULT_SETTINGS, muted: true, shake: true });
  });

  it('writeSettings clamps volume, ensures booleans and roundtrips', () => {
    const store = new MemoryStorage();
    const loud = { volume: 5, muted: true, grain: false, shake: false, reducedMotion: true } as Settings;
    expect(writeSettings(loud, store)).toBe(true);
    expect(JSON.parse(store.data.get(SETTINGS_KEY) as string)).toEqual({
      volume: 1,
      muted: true,
      grain: false,
      shake: false,
      reducedMotion: true,
    });

    const quiet = { ...DEFAULT_SETTINGS, volume: -3 };
    expect(writeSettings(quiet, store)).toBe(true);
    expect(loadSettings(store).volume).toBe(0);

    const sloppy = { volume: 0.5, muted: 'yes', grain: 0, shake: null, reducedMotion: undefined, extra: 1 } as unknown as Settings;
    expect(writeSettings(sloppy, store)).toBe(true);
    const stored = JSON.parse(store.data.get(SETTINGS_KEY) as string) as Record<string, unknown>;
    expect(stored).toEqual({ ...DEFAULT_SETTINGS, volume: 0.5 });
    expect(Object.keys(stored).sort()).toEqual(['grain', 'muted', 'reducedMotion', 'shake', 'volume']);

    expect(writeSettings({ ...DEFAULT_SETTINGS, volume: Number.NaN }, store)).toBe(true);
    expect(loadSettings(store).volume).toBe(DEFAULT_SETTINGS.volume);

    const good: Settings = { volume: 0.42, muted: true, grain: false, shake: true, reducedMotion: false };
    expect(writeSettings(good, store)).toBe(true);
    expect(loadSettings(store)).toEqual(good);
  });
});
