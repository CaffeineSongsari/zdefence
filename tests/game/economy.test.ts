import { describe, expect, it } from 'vitest';
import {
  getBarricadeBuildCost,
  getBarricadeMaxHpAt,
  getBarricadeRepairCost,
  getBarricadeSellRefund,
  getBarricadeUpgradeCost,
  getBaseUpgradeCost,
  getCoreMaxHpAt,
  getTowerBuildCost,
  getTowerSellRefund,
  getTowerUpgradeCost,
  isTowerUnlocked,
  isValidTrack,
} from '../../src/game/economy';
import {
  BASE_UPGRADES,
  BARRICADE_REPAIR_COST_PER_HP,
  BARRICADE_TIERS,
  SELL_REFUND_RATE,
  TOWERS,
  getBarricadeMaxHp,
  getCoreMaxHp,
} from '../../src/game/config';
import type { Barricade, BarricadeTier, BaseTrack, TowerLevel, TowerType } from '../../src/game/types';

function barricade(id: number, hp: number, maxHp: number): Barricade {
  return {
    id,
    tier: 1,
    cell: { x: id, y: 0 },
    x: id + 0.5,
    y: 0.5,
    hp,
    maxHp,
    totalInvested: 20,
  };
}

describe('economy: tracks', () => {
  it('recognises the three base tracks and rejects anything else', () => {
    expect(isValidTrack('fortify')).toBe(true);
    expect(isValidTrack('armory')).toBe(true);
    expect(isValidTrack('survivors')).toBe(true);
    expect(isValidTrack('Fortify')).toBe(false);
    expect(isValidTrack('fortify ')).toBe(false);
    expect(isValidTrack('')).toBe(false);
    expect(isValidTrack('unknown')).toBe(false);
    expect(isValidTrack('__proto__')).toBe(false);
    expect(isValidTrack('toString')).toBe(false);
  });
});

describe('economy: barricades', () => {
  it('build cost is 20 (matches config tier 1 cost)', () => {
    expect(getBarricadeBuildCost()).toBe(20);
    expect(getBarricadeBuildCost()).toBe(BARRICADE_TIERS[1].cost);
  });

  it('upgrade costs are 35 / 70 / 130 and null at tier 4', () => {
    expect(getBarricadeUpgradeCost(1)).toBe(35);
    expect(getBarricadeUpgradeCost(2)).toBe(70);
    expect(getBarricadeUpgradeCost(3)).toBe(130);
    expect(getBarricadeUpgradeCost(4)).toBeNull();
    // Tiers come from config.
    expect(getBarricadeUpgradeCost(1)).toBe(BARRICADE_TIERS[2].cost);
    expect(getBarricadeUpgradeCost(2)).toBe(BARRICADE_TIERS[3].cost);
    expect(getBarricadeUpgradeCost(3)).toBe(BARRICADE_TIERS[4].cost);
  });

  it('upgrade cost guards against invalid runtime tiers', () => {
    expect(getBarricadeUpgradeCost(0 as BarricadeTier)).toBeNull();
    expect(getBarricadeUpgradeCost(5 as BarricadeTier)).toBeNull();
    expect(getBarricadeUpgradeCost(1.5 as BarricadeTier)).toBeNull();
    expect(getBarricadeUpgradeCost(-1 as BarricadeTier)).toBeNull();
  });

  it('sell refund is floor(totalInvested * 0.5)', () => {
    expect(SELL_REFUND_RATE).toBe(0.5);
    expect(getBarricadeSellRefund(0)).toBe(0);
    expect(getBarricadeSellRefund(20)).toBe(10);
    expect(getBarricadeSellRefund(55)).toBe(27); // 27.5 -> 27
    expect(getBarricadeSellRefund(120)).toBe(60);
    expect(getBarricadeSellRefund(155)).toBe(77); // 77.5 -> 77
    expect(getBarricadeSellRefund(255)).toBe(127); // 127.5 -> 127
    expect(getBarricadeSellRefund(1)).toBe(0); // 0.5 -> 0
  });

  it('sell refund guards against negative/non-finite input', () => {
    expect(getBarricadeSellRefund(-100)).toBe(0);
    expect(getBarricadeSellRefund(Number.NaN)).toBe(0);
    expect(getBarricadeSellRefund(Number.POSITIVE_INFINITY)).toBe(0);
  });
});

describe('economy: towers', () => {
  it('build costs match config (pistol 60 / mg 140 / grenade 260)', () => {
    expect(getTowerBuildCost('pistol')).toBe(60);
    expect(getTowerBuildCost('mg')).toBe(140);
    expect(getTowerBuildCost('grenade')).toBe(260);
    for (const type of ['pistol', 'mg', 'grenade'] as TowerType[]) {
      expect(getTowerBuildCost(type)).toBe(TOWERS[type].levels[0].cost);
    }
  });

  it('upgrade costs match config per type, null at Lv4', () => {
    expect(getTowerUpgradeCost('pistol', 1)).toBe(50);
    expect(getTowerUpgradeCost('pistol', 2)).toBe(100);
    expect(getTowerUpgradeCost('pistol', 3)).toBe(180);
    expect(getTowerUpgradeCost('pistol', 4)).toBeNull();

    expect(getTowerUpgradeCost('mg', 1)).toBe(110);
    expect(getTowerUpgradeCost('mg', 2)).toBe(200);
    expect(getTowerUpgradeCost('mg', 3)).toBe(340);
    expect(getTowerUpgradeCost('mg', 4)).toBeNull();

    expect(getTowerUpgradeCost('grenade', 1)).toBe(190);
    expect(getTowerUpgradeCost('grenade', 2)).toBe(340);
    expect(getTowerUpgradeCost('grenade', 3)).toBe(560);
    expect(getTowerUpgradeCost('grenade', 4)).toBeNull();

    for (const type of ['pistol', 'mg', 'grenade'] as TowerType[]) {
      for (const level of [1, 2, 3] as const) {
        expect(getTowerUpgradeCost(type, level)).toBe(TOWERS[type].levels[level].cost);
      }
    }
  });

  it('upgrade cost guards against invalid runtime levels/types', () => {
    expect(getTowerUpgradeCost('pistol', 0 as TowerLevel)).toBeNull();
    expect(getTowerUpgradeCost('pistol', 5 as TowerLevel)).toBeNull();
    expect(getTowerUpgradeCost('pistol', 1.5 as TowerLevel)).toBeNull();
    expect(getTowerUpgradeCost('laser' as TowerType, 1)).toBeNull();
  });

  it('sell refund is floor(totalInvested * 0.5)', () => {
    expect(getTowerSellRefund(0)).toBe(0);
    expect(getTowerSellRefund(60)).toBe(30);
    expect(getTowerSellRefund(110)).toBe(55);
    expect(getTowerSellRefund(165)).toBe(82); // 82.5 -> 82
    expect(getTowerSellRefund(260)).toBe(130);
    expect(getTowerSellRefund(395)).toBe(197); // 197.5 -> 197
    expect(getTowerSellRefund(1105)).toBe(552); // 552.5 -> 552
    expect(getTowerSellRefund(-5)).toBe(0);
    expect(getTowerSellRefund(Number.NaN)).toBe(0);
    expect(getTowerSellRefund(Number.POSITIVE_INFINITY)).toBe(0);
  });

  it('unlock thresholds: pistol armory 0, mg armory 1, grenade armory 2', () => {
    expect(isTowerUnlocked('pistol', 0)).toBe(true);
    expect(isTowerUnlocked('pistol', 3)).toBe(true);

    expect(isTowerUnlocked('mg', 0)).toBe(false);
    expect(isTowerUnlocked('mg', 1)).toBe(true);
    expect(isTowerUnlocked('mg', 2)).toBe(true);
    expect(isTowerUnlocked('mg', 3)).toBe(true);

    expect(isTowerUnlocked('grenade', 0)).toBe(false);
    expect(isTowerUnlocked('grenade', 1)).toBe(false);
    expect(isTowerUnlocked('grenade', 2)).toBe(true);
    expect(isTowerUnlocked('grenade', 3)).toBe(true);

    expect(isTowerUnlocked('mg', Number.NaN)).toBe(false);
    expect(isTowerUnlocked('mg', -1)).toBe(false);
  });
});

describe('economy: barricade repair cost', () => {
  it('is 0 when there are no barricades or nothing is damaged', () => {
    expect(getBarricadeRepairCost([])).toBe(0);
    expect(getBarricadeRepairCost([barricade(1, 110, 110), barricade(2, 240, 240)])).toBe(0);
  });

  it('treats deficits <= 1e-9 as zero (floating point tolerance)', () => {
    expect(getBarricadeRepairCost([barricade(1, 110 - 5e-10, 110)])).toBe(0);
    expect(getBarricadeRepairCost([barricade(1, 110 - 1e-9, 110)])).toBe(0);
    expect(getBarricadeRepairCost([barricade(1, 110 - 1e-7, 110)])).toBe(1);
  });

  it('rounds the cost up: ceil(deficit * 0.05)', () => {
    expect(BARRICADE_REPAIR_COST_PER_HP).toBe(0.05);
    // deficit 1 -> 0.05 -> 1
    expect(getBarricadeRepairCost([barricade(1, 109, 110)])).toBe(1);
    // deficit 0.2 -> 0.01 -> 1
    expect(getBarricadeRepairCost([barricade(1, 109.8, 110)])).toBe(1);
    // deficit 20 -> 1.0 -> 1 (exact, must not round up to 2 from float error)
    expect(getBarricadeRepairCost([barricade(1, 90, 110)])).toBe(1);
    // deficit 20.2 -> 1.01 -> 2
    expect(getBarricadeRepairCost([barricade(1, 89.8, 110)])).toBe(2);
    // deficit 60 -> 3.0 -> 3
    expect(getBarricadeRepairCost([barricade(1, 50, 110)])).toBe(3);
    // deficit 100 -> 5.0 -> 5
    expect(getBarricadeRepairCost([barricade(1, 0, 100)])).toBe(5);
    // deficit 110 -> 5.5 -> 6
    expect(getBarricadeRepairCost([barricade(1, 0, 110)])).toBe(6);
    // deficit 240 -> 12
    expect(getBarricadeRepairCost([barricade(1, 0, 240)])).toBe(12);
    // deficit 900 -> 45
    expect(getBarricadeRepairCost([barricade(1, 0, 900)])).toBe(45);
  });

  it('sums deficits across multiple barricades before ceiling', () => {
    // 10 + 15 = 25 -> 1.25 -> 2
    expect(getBarricadeRepairCost([barricade(1, 100, 110), barricade(2, 225, 240)])).toBe(2);
    // 20 + 20 = 40 -> 2.0 -> 2
    expect(getBarricadeRepairCost([barricade(1, 90, 110), barricade(2, 220, 240)])).toBe(2);
    // 0.1 + 0.1 = 0.2 -> 0.01 -> 1
    expect(getBarricadeRepairCost([barricade(1, 109.9, 110), barricade(2, 109.9, 110)])).toBe(1);
    // intact barricades contribute nothing
    expect(getBarricadeRepairCost([barricade(1, 110, 110), barricade(2, 100, 240)])).toBe(7);
  });

  it('clamps over-healed barricades (hp > maxHp) to zero deficit', () => {
    expect(getBarricadeRepairCost([barricade(1, 150, 110)])).toBe(0);
    expect(getBarricadeRepairCost([barricade(1, 150, 110), barricade(2, 100, 110)])).toBe(1);
  });
});

describe('economy: base upgrades and effect wrappers', () => {
  it('upgrade costs per track: fortify 80/160/260, armory 90/180/300, survivors 70/140/240', () => {
    expect(getBaseUpgradeCost('fortify', 0)).toBe(80);
    expect(getBaseUpgradeCost('fortify', 1)).toBe(160);
    expect(getBaseUpgradeCost('fortify', 2)).toBe(260);
    expect(getBaseUpgradeCost('fortify', 3)).toBeNull();

    expect(getBaseUpgradeCost('armory', 0)).toBe(90);
    expect(getBaseUpgradeCost('armory', 1)).toBe(180);
    expect(getBaseUpgradeCost('armory', 2)).toBe(300);
    expect(getBaseUpgradeCost('armory', 3)).toBeNull();

    expect(getBaseUpgradeCost('survivors', 0)).toBe(70);
    expect(getBaseUpgradeCost('survivors', 1)).toBe(140);
    expect(getBaseUpgradeCost('survivors', 2)).toBe(240);
    expect(getBaseUpgradeCost('survivors', 3)).toBeNull();

    for (const track of ['fortify', 'armory', 'survivors'] as BaseTrack[]) {
      for (const level of [0, 1, 2]) {
        expect(getBaseUpgradeCost(track, level)).toBe(BASE_UPGRADES[track].costs[level]);
      }
    }
  });

  it('base upgrade cost returns null for out-of-range / invalid input', () => {
    expect(getBaseUpgradeCost('fortify', -1)).toBeNull();
    expect(getBaseUpgradeCost('fortify', 4)).toBeNull();
    expect(getBaseUpgradeCost('fortify', 1.5)).toBeNull();
    expect(getBaseUpgradeCost('fortify', Number.NaN)).toBeNull();
    expect(getBaseUpgradeCost('bogus' as BaseTrack, 0)).toBeNull();
  });

  it('barricade max hp wrapper matches config for every tier and fortify level', () => {
    for (const tier of [1, 2, 3, 4] as BarricadeTier[]) {
      for (const fortify of [0, 1, 2, 3]) {
        expect(getBarricadeMaxHpAt(tier, fortify)).toBe(getBarricadeMaxHp(tier, fortify));
      }
    }
    expect(getBarricadeMaxHpAt(1, 0)).toBe(110);
    expect(getBarricadeMaxHpAt(1, 1)).toBe(127); // 110 × 1.15 = 126.5 → half-up 127 (SPEC 5/7)
    expect(getBarricadeMaxHpAt(1, 2)).toBe(143);
    expect(getBarricadeMaxHpAt(1, 3)).toBe(165);
    expect(getBarricadeMaxHpAt(4, 3)).toBe(1350);
    // Full decimal-safe rounding matrix: tier base [110, 240, 480, 900] × [1, 1.15, 1.3, 1.5].
    const expected: Record<BarricadeTier, [number, number, number, number]> = {
      1: [110, 127, 143, 165],
      2: [240, 276, 312, 360],
      3: [480, 552, 624, 720],
      4: [900, 1035, 1170, 1350],
    };
    for (const tier of [1, 2, 3, 4] as BarricadeTier[]) {
      expect([0, 1, 2, 3].map((fortify) => getBarricadeMaxHp(tier, fortify))).toEqual(expected[tier]);
    }
    // Fortify level is clamped to 0..3.
    expect(getBarricadeMaxHp(1, -1)).toBe(110);
    expect(getBarricadeMaxHp(1, 9)).toBe(165);
  });

  it('core max hp wrapper matches config and fortify bonuses 0/20/40/60', () => {
    const make = (fortify: number) => ({ fortify, armory: 0, survivors: 0 });
    expect(getCoreMaxHpAt(make(0))).toBe(100);
    expect(getCoreMaxHpAt(make(1))).toBe(120);
    expect(getCoreMaxHpAt(make(2))).toBe(140);
    expect(getCoreMaxHpAt(make(3))).toBe(160);
    for (const fortify of [0, 1, 2, 3]) {
      const levels = { fortify, armory: 2, survivors: 3 };
      expect(getCoreMaxHpAt(levels)).toBe(getCoreMaxHp(levels));
    }
  });
});
