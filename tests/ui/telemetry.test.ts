import { describe, expect, it } from 'vitest';
import { BASE_CENTER } from '../../src/game/config';
import type { Enemy, GameState, HeatZone, WaveRuntime } from '../../src/game/types';
import { formatInt } from '../../src/ui/format';
import { deriveTelemetry, formatTelemetryTime, nearestEnemyRange } from '../../src/ui/telemetryModel';
import type { UiState } from '../../src/ui/types';

/* ------------------------------------------------------------------ */
/* Fixtures                                                            */
/* ------------------------------------------------------------------ */

function makeEnemy(overrides: Partial<Enemy> = {}): Enemy {
  return {
    id: 1,
    type: 'walker',
    variant: 'normal',
    x: 0,
    y: 0,
    hp: 30,
    maxHp: 30,
    speed: 1,
    radius: 0.4,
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

function makeHeatZone(overrides: Partial<HeatZone> = {}): HeatZone {
  return {
    id: 1,
    x: 6,
    y: 6,
    radius: 1,
    remaining: 5,
    totalDuration: 5,
    dps: 4,
    sourceLevel: 3,
    ...overrides,
  };
}

function makeRuntime(overrides: Partial<WaveRuntime> = {}): WaveRuntime {
  return {
    wave: 5,
    name: '테스트 파동',
    isBoss: false,
    entries: [],
    nextIndex: 0,
    elapsed: 0,
    total: 0,
    killed: 0,
    breached: 0,
    ...overrides,
  };
}

function makeState(overrides: Partial<GameState> = {}): GameState {
  return {
    phase: 'prep',
    endless: false,
    wave: 5,
    scrap: 0,
    base: {
      hp: 100,
      maxHp: 100,
      levels: { fortify: 0, armory: 0, survivors: 0 },
    },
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

function makeUi(speed: 1 | 2 = 1): Pick<UiState, 'speed' | 'screen'> {
  return { speed, screen: 'playing' };
}

const NOW = new Date(2026, 11, 19, 3, 4, 5); // local 03:04:05

/* ------------------------------------------------------------------ */
/* formatTelemetryTime                                                 */
/* ------------------------------------------------------------------ */

describe('formatTelemetryTime', () => {
  it('zero-pads hours, minutes and seconds', () => {
    expect(formatTelemetryTime(new Date(2026, 11, 19, 3, 4, 5))).toBe('03:04:05');
    expect(formatTelemetryTime(new Date(2026, 11, 19, 9, 8, 7))).toBe('09:08:07');
  });

  it('formats late-evening timestamps', () => {
    expect(formatTelemetryTime(new Date(2026, 11, 19, 23, 56, 44))).toBe('23:56:44');
  });

  it('formats midnight and noon boundaries', () => {
    expect(formatTelemetryTime(new Date(2026, 11, 19, 0, 0, 0))).toBe('00:00:00');
    expect(formatTelemetryTime(new Date(2026, 11, 19, 12, 30, 9))).toBe('12:30:09');
  });
});

/* ------------------------------------------------------------------ */
/* nearestEnemyRange                                                   */
/* ------------------------------------------------------------------ */

describe('nearestEnemyRange', () => {
  it('returns null for an empty or missing enemy list', () => {
    expect(nearestEnemyRange({ enemies: [] })).toBeNull();
    expect(nearestEnemyRange({} as unknown as Pick<GameState, 'enemies'>)).toBeNull();
  });

  it('ignores enemies with non-finite coordinates', () => {
    expect(
      nearestEnemyRange({
        enemies: [
          makeEnemy({ x: Number.NaN, y: BASE_CENTER.y }),
          makeEnemy({ x: BASE_CENTER.x, y: Number.POSITIVE_INFINITY }),
          makeEnemy({ x: Number.NEGATIVE_INFINITY, y: BASE_CENTER.y }),
        ],
      }),
    ).toBeNull();
  });

  it('returns the minimum tile distance from BASE_CENTER', () => {
    const range = nearestEnemyRange({
      enemies: [
        makeEnemy({ x: BASE_CENTER.x + 6, y: BASE_CENTER.y }),
        makeEnemy({ x: Number.NaN, y: BASE_CENTER.y }),
        makeEnemy({ x: BASE_CENTER.x, y: BASE_CENTER.y + 2 }),
        makeEnemy({ x: BASE_CENTER.x, y: BASE_CENTER.y + 4 }),
        makeEnemy({ x: BASE_CENTER.x, y: Number.NaN }),
      ],
    });
    expect(range).toBeCloseTo(2, 10);
  });

  it('measures against the configured shelter core rather than the origin', () => {
    const range = nearestEnemyRange({ enemies: [makeEnemy({ x: 0, y: 0 })] });
    expect(range).not.toBeNull();
    expect(range as number).toBeCloseTo(Math.hypot(BASE_CENTER.x, BASE_CENTER.y), 10);
  });
});

/* ------------------------------------------------------------------ */
/* deriveTelemetry                                                     */
/* ------------------------------------------------------------------ */

describe('deriveTelemetry', () => {
  it('derives the default prep readout from live game state', () => {
    const telemetry = deriveTelemetry(makeState(), makeUi(1), NOW);
    expect(telemetry).toEqual({
      nav: 'HOLD',
      pt: 'WG-05',
      fov: '56.0°',
      rng: '[RNG --.-]',
      time: '03:04:05',
      temp: '18.0°C',
      cam: '02 // STBY',
      navPct: '[100]',
      navLevel: 1,
      spd: '1.0X',
      alt: '0',
      dest: '0T',
      ctrl: 'PREP',
      stab: '100%',
      lat: 'WG-05C',
      lon: '0/0',
      dp: '100/100',
    });
  });

  it('reflects speed mode, scrap via formatInt, wave padding and endless suffix', () => {
    const state = makeState({ scrap: 1234567, wave: 3, endless: true });
    const telemetry = deriveTelemetry(state, makeUi(2), NOW);
    expect(telemetry.spd).toBe('2.0X');
    expect(telemetry.alt).toBe('1,234,567');
    expect(telemetry.alt).toBe(formatInt(1234567));
    expect(telemetry.pt).toBe('WG-03');
    expect(telemetry.lat).toBe('WG-03E');
    expect(telemetry.lat.endsWith('E')).toBe(true);

    const nonEndless = deriveTelemetry(makeState({ scrap: 1000 }), makeUi(1), NOW);
    expect(nonEndless.spd).toBe('1.0X');
    expect(nonEndless.alt).toBe('1,000');
    expect(nonEndless.lat).toBe('WG-05C');
    expect(nonEndless.lat.endsWith('C')).toBe(true);
  });

  it('locks onto enemies in combat and increases fov/temp versus baseline', () => {
    const baseline = deriveTelemetry(makeState(), makeUi(1), NOW);
    const state = makeState({
      phase: 'combat',
      enemies: [
        makeEnemy({ id: 1, x: BASE_CENTER.x, y: BASE_CENTER.y + 1.5 }),
        makeEnemy({ id: 2, x: BASE_CENTER.x - 4, y: BASE_CENTER.y }),
      ],
    });
    const telemetry = deriveTelemetry(state, makeUi(1), NOW);

    expect(telemetry.nav).toBe('TRACK');
    expect(telemetry.dest).toBe('2T');
    expect(telemetry.rng).toBe('[RNG 1.5]');
    expect(telemetry.ctrl).toBe('CMBT');
    expect(telemetry.cam).toBe('02 // LIVE');
    expect(telemetry.fov).toBe('56.3°');
    expect(telemetry.temp).toBe('18.5°C');
    expect(Number.parseFloat(telemetry.fov)).toBeGreaterThan(Number.parseFloat(baseline.fov));
    expect(Number.parseFloat(telemetry.temp)).toBeGreaterThan(Number.parseFloat(baseline.temp));
    expect(telemetry.fov.endsWith('°')).toBe(true);
    expect(telemetry.temp.endsWith('°C')).toBe(true);
  });

  it('reports 0.0 range when an enemy sits on the shelter core', () => {
    const state = makeState({
      phase: 'combat',
      enemies: [makeEnemy({ x: BASE_CENTER.x, y: BASE_CENTER.y })],
    });
    expect(deriveTelemetry(state, makeUi(1), NOW).rng).toBe('[RNG 0.0]');
  });

  it('formats lon as clamped killed/total from waveRuntime', () => {
    const lonFor = (total: number, killed: number): string =>
      deriveTelemetry(
        makeState({ waveRuntime: makeRuntime({ total, killed }) }),
        makeUi(1),
        NOW,
      ).lon;

    expect(lonFor(12, 4)).toBe('4/12');
    expect(lonFor(12, 0)).toBe('0/12');
    expect(lonFor(12, 20)).toBe('12/12');
    expect(lonFor(12, -3)).toBe('0/12');
    expect(lonFor(0, 0)).toBe('0/0');
    expect(lonFor(Number.NaN, Number.NaN)).toBe('0/0');
    expect(lonFor(15.9, 4.9)).toBe('4/15');
  });

  it('maps victory, defeat and prep phases to console control/camera codes', () => {
    const victory = deriveTelemetry(makeState({ phase: 'victory' }), makeUi(1), NOW);
    expect(victory.ctrl).toBe('VICT');
    expect(victory.cam).toBe('02 // HOLD');
    expect(victory.nav).toBe('HOLD');

    const defeat = deriveTelemetry(makeState({ phase: 'defeat' }), makeUi(1), NOW);
    expect(defeat.ctrl).toBe('DEFT');
    expect(defeat.cam).toBe('02 // HOLD');
    expect(defeat.nav).toBe('HOLD');

    const prep = deriveTelemetry(makeState({ phase: 'prep' }), makeUi(1), NOW);
    expect(prep.ctrl).toBe('PREP');
    expect(prep.cam).toBe('02 // STBY');
  });

  it('drops stab/nav meters and raises temp/fov when the shelter core is in crisis', () => {
    const healthy = deriveTelemetry(makeState(), makeUi(1), NOW);
    const low = deriveTelemetry(
      makeState({ base: { hp: 20, maxHp: 100, levels: { fortify: 0, armory: 0, survivors: 0 } } }),
      makeUi(1),
      NOW,
    );
    expect(low.stab).toBe('20%');
    expect(low.navPct).toBe('[20]');
    expect(low.navLevel).toBeCloseTo(0.2, 10);
    expect(low.dp).toBe('20/100');
    expect(low.temp).toBe('24.4°C');
    expect(low.fov).toBe('65.6°');
    expect(low.stab).not.toBe(healthy.stab);
    expect(low.navPct).not.toBe(healthy.navPct);
    expect(low.navLevel).toBeLessThan(healthy.navLevel);
    expect(Number.parseFloat(low.temp)).toBeGreaterThan(Number.parseFloat(healthy.temp));
    expect(Number.parseFloat(low.fov)).toBeGreaterThan(Number.parseFloat(healthy.fov));

    const critical = deriveTelemetry(
      makeState({
        base: { hp: 5, maxHp: 100, levels: { fortify: 0, armory: 0, survivors: 0 } },
      }),
      makeUi(1),
      NOW,
    );
    expect(critical.stab).toBe('5%');
    expect(critical.navPct).toBe('[05]');
    expect(critical.navLevel).toBeCloseTo(0.05, 10);
    expect(critical.dp).toBe('5/100');
  });

  it('raises temperature with residual heat zones (capped)', () => {
    const baseline = deriveTelemetry(makeState(), makeUi(1), NOW);
    const warmed = deriveTelemetry(
      makeState({ heatZones: [makeHeatZone({ id: 1 }), makeHeatZone({ id: 2 })] }),
      makeUi(1),
      NOW,
    );
    expect(warmed.temp).toBe('21.0°C');
    expect(Number.parseFloat(warmed.temp)).toBeGreaterThan(Number.parseFloat(baseline.temp));

    const heatZones = Array.from({ length: 10 }, (_, index) => makeHeatZone({ id: index + 1 }));
    const capped = deriveTelemetry(makeState({ heatZones }), makeUi(1), NOW);
    expect(capped.temp).toBe('26.0°C');
  });

  it('caps enemy-driven temperature and fov bonuses', () => {
    const enemies = Array.from({ length: 50 }, (_, index) => makeEnemy({ id: index + 1 }));
    const telemetry = deriveTelemetry(makeState({ enemies }), makeUi(1), NOW);
    expect(telemetry.nav).toBe('TRACK');
    expect(telemetry.dest).toBe('50T');
    expect(telemetry.temp).toBe('28.0°C');
    expect(telemetry.fov).toBe('60.0°');
  });

  it('stays safe with missing or non-finite fields', () => {
    const empty = deriveTelemetry({} as unknown as GameState, makeUi(1), NOW);
    expect(empty).toEqual({
      nav: 'HOLD',
      pt: 'WG-00',
      fov: '68.0°',
      rng: '[RNG --.-]',
      time: '03:04:05',
      temp: '26.0°C',
      cam: '02 // STBY',
      navPct: '[00]',
      navLevel: 0,
      spd: '1.0X',
      alt: '0',
      dest: '0T',
      ctrl: 'PREP',
      stab: '0%',
      lat: 'WG-00C',
      lon: '0/0',
      dp: '0/100',
    });

    const broken = deriveTelemetry(
      makeState({
        phase: 'combat',
        wave: Number.NaN,
        scrap: Number.POSITIVE_INFINITY,
        base: { hp: Number.NaN, maxHp: Number.NaN, levels: { fortify: 0, armory: 0, survivors: 0 } },
        enemies: [makeEnemy({ x: Number.NaN, y: Number.POSITIVE_INFINITY })],
        waveRuntime: makeRuntime({ total: Number.NaN, killed: Number.NaN }),
      }),
      makeUi(1),
      NOW,
    );
    expect(broken.nav).toBe('TRACK');
    expect(broken.dest).toBe('1T');
    expect(broken.rng).toBe('[RNG --.-]');
    expect(broken.pt).toBe('WG-00');
    expect(broken.lat).toBe('WG-00C');
    expect(broken.lon).toBe('0/0');
    expect(broken.alt).toBe('0');
    expect(broken.dp).toBe('0/100');
    expect(broken.stab).toBe('0%');
    expect(broken.navPct).toBe('[00]');
    expect(broken.navLevel).toBe(0);
    expect(broken.fov).toMatch(/^\d+\.\d°$/);
    expect(broken.temp).toMatch(/^\d+\.\d°C$/);
    for (const value of Object.values(broken)) {
      expect(String(value)).not.toMatch(/NaN|Infinity|undefined/);
    }
  });
});
