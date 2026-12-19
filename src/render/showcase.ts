/**
 * 잔열: AFTERHEAT — title-screen showcase horde (CONCEPT-REDESIGN §5.2).
 * Owned by: World/Thermal render team (manager).
 *
 * Synthetic Enemy records rendered through the real CharacterRenderer while
 * `overlay.attractMode === true`. Completely independent of game state / saves:
 * positions live in normalized viewport space and drift/crawl slowly, wrapping
 * off-screen so the title feed is filled with 38 varied infected (all 5 types,
 * quadruped runners, crawlers, limbless torsos, two bosses in phases 2/3).
 */

import { ENEMIES } from '../game/config';
import type {
  Enemy,
  EnemyMoveState,
  EnemyType,
  EnemyVariant,
  GameState,
  LimbSet,
} from '../game/types';
import type { Projection } from './projection';
import { clamp, makeRng } from './palette';

export const SHOWCASE_COUNT = 38;
/** Character scale passed via CharacterDrawContext.actorScale (concept §3·§4). */
export const ACTOR_SCALE = 1.3;

const ALL_LIMBS: LimbSet = { leftArm: true, rightArm: true, leftLeg: true, rightLeg: true };
const U_MARGIN = 0.14;
const V_MARGIN = 0.16;

export interface ShowcaseActor {
  /** Synthetic Enemy record kept in sync with normalized screen position. */
  enemy: Enemy;
  /** Normalized viewport coordinates: 0..1 spans the full canvas. */
  u: number;
  v: number;
  vx: number;
  vy: number;
  phase: number;
  wobbleFreq: number;
  wobbleAmp: number;
  crawler: boolean;
  boss: boolean;
}

export interface ShowcaseHorde {
  readonly actors: ShowcaseActor[];
  readonly enemies: Enemy[];
  readonly state: GameState;
}

interface RosterEntry {
  type: EnemyType;
  variant: EnemyVariant;
  limbs: LimbSet;
  bossPhase: 1 | 2 | 3;
  enraged: boolean;
  burning: boolean;
  /** True → title showcase uses the lunge / arm-reach attack pose. */
  attacking: boolean;
}

function withLimbs(missing: Partial<LimbSet>): LimbSet {
  return { ...ALL_LIMBS, ...missing };
}

function buildRosterPlan(): RosterEntry[] {
  const plan: RosterEntry[] = [];
  /* 16 walkers: at most 9 upright, 7 crawlers/one-leg/limbless + 3 lunge/reach. */
  for (let i = 0; i < 16; i += 1) {
    let missing: Partial<LimbSet> = {};
    if (i === 9) missing = { leftArm: false, rightArm: false, leftLeg: false, rightLeg: false };
    else if (i === 2 || i === 14) missing = { leftLeg: false, rightLeg: false };
    else if (i === 4) missing = { leftLeg: false, rightLeg: false, leftArm: false };
    else if (i === 1 || i === 6 || i === 11) missing = { leftLeg: false };
    else if (i === 3) missing = { rightArm: false };
    const limbs = withLimbs(missing);
    plan.push({
      type: 'walker',
      variant: Object.keys(missing).length > 0 ? 'maimed' : 'normal',
      limbs,
      bossPhase: 1,
      enraged: i % 8 === 5 && limbs.leftLeg,
      burning: i % 9 === 6,
      attacking: i === 3 || i === 8 || i === 12,
    });
  }
  /* 9 runners: quadruped sprinters with 2 maimed crawlers + lunge pack. */
  for (let i = 0; i < 9; i += 1) {
    let missing: Partial<LimbSet> = {};
    if (i === 2 || i === 6) missing = { leftLeg: false, rightLeg: false };
    else if (i === 4) missing = { rightLeg: false, leftArm: false };
    const limbs = withLimbs(missing);
    plan.push({
      type: 'runner',
      variant: Object.keys(missing).length > 0 ? 'maimed' : 'normal',
      limbs,
      bossPhase: 1,
      enraged: !limbs.leftLeg && !limbs.rightLeg ? false : i % 4 === 1,
      burning: false,
      attacking: (i === 1 || i === 7) && limbs.leftLeg && limbs.rightLeg,
    });
  }
  /* 6 brutes: asymmetric heavies, several mid-lunge. */
  for (let i = 0; i < 6; i += 1) {
    let missing: Partial<LimbSet> = {};
    if (i === 1) missing = { rightArm: false };
    else if (i === 3) missing = { leftLeg: false };
    else if (i === 5) missing = { leftArm: false, leftLeg: false };
    const limbs = withLimbs(missing);
    plan.push({
      type: 'brute',
      variant: Object.keys(missing).length > 0 ? 'maimed' : 'normal',
      limbs,
      bossPhase: 1,
      enraged: limbs.leftLeg || limbs.rightLeg,
      burning: false,
      attacking: (i === 0 || i === 2 || i === 4) && limbs.leftLeg && limbs.rightLeg,
    });
  }
  /* 5 screamers: long-necked reach pack, one crawling torso. */
  for (let i = 0; i < 5; i += 1) {
    let missing: Partial<LimbSet> = {};
    if (i === 2) missing = { leftArm: false };
    else if (i === 4) missing = { leftLeg: false, rightLeg: false };
    const limbs = withLimbs(missing);
    plan.push({
      type: 'screamer',
      variant: Object.keys(missing).length > 0 ? 'maimed' : 'normal',
      limbs,
      bossPhase: 1,
      enraged: false,
      burning: i % 2 === 1 && !!limbs.leftLeg,
      attacking: i === 1 || i === 3,
    });
  }
  /* 2 colossus bosses: phase 2 (exposed core) and phase 3 (torn sprint). */
  plan.push({ type: 'colossus', variant: 'normal', limbs: withLimbs({}), bossPhase: 2, enraged: true, burning: false, attacking: false });
  plan.push({ type: 'colossus', variant: 'normal', limbs: withLimbs({}), bossPhase: 3, enraged: true, burning: false, attacking: false });
  return plan;
}

function limbIntegrityFor(limbs: LimbSet): Record<'leftArm' | 'rightArm' | 'leftLeg' | 'rightLeg', number> {
  return {
    leftArm: limbs.leftArm ? 1 : 0,
    rightArm: limbs.rightArm ? 1 : 0,
    leftLeg: limbs.leftLeg ? 1 : 0,
    rightLeg: limbs.rightLeg ? 1 : 0,
  };
}

function frac(v: number): number {
  return v - Math.floor(v);
}

function wrap(v: number, lo: number, hi: number): number {
  const span = hi - lo;
  let x = v;
  while (x < lo) x += span;
  while (x > hi) x -= span;
  return x;
}

/** Pure wrap helper (exported for tests). */
export function wrapShowcaseCoord(v: number, margin = U_MARGIN): number {
  return wrap(v, -margin, 1 + margin);
}

function createSyntheticState(enemies: Enemy[]): GameState {
  return {
    phase: 'combat',
    endless: false,
    wave: 1,
    scrap: 0,
    base: { hp: 100, maxHp: 100, levels: { fortify: 0, armory: 0, survivors: 0 } },
    barricades: [],
    towers: [],
    enemies,
    projectiles: [],
    heatZones: [],
    abilities: { cooldown: { flare: 0, overdrive: 0 }, overdriveTimer: 0 },
    waveRuntime: null,
    stats: { kills: 0, scrapEarned: 0, barricadesLost: 0, enemiesBreached: 0, timePlayed: 0 },
    seed: 0x5eed,
    rngState: 0,
    nextId: 100000,
    totalTime: 0,
  };
}

/* Showcase composition (probeShowcase counts actor centres u,v in 0..1):
 *  - 5 centres sit just off-frame (edge-clipped 4–8 target).
 *  - The left title block (≈ u 0.07..0.36, v 0.2..0.78 at 1280/1920) is kept
 *    clear: in-view centres live in the right/centre packs (u ≥ 0.44) or in
 *    the left-edge column (u ≤ 0.055), top-left strip (v ≤ 0.10) and
 *    bottom-left strip (v ≥ 0.885). Both bosses sit right of the title UI.
 *  - 33 in-view + 5 edge-clipped = 38 total. */
const EDGE_SLOTS = [0, 5, 11, 17, 29] as const;
const LEFT_COL_SLOTS = [1, 6, 12, 18] as const;
const TOP_LEFT_SLOTS = [2, 7, 13] as const;
const BOTTOM_LEFT_SLOTS = [3, 8, 14, 19] as const;

/** Pure layout helper: normalized centre positions for all 38 actors (index = roster slot). */
export function showcaseLayout(): Array<{ u: number; v: number }> {
  const n = buildRosterPlan().length;
  const positions: Array<{ u: number; v: number }> = new Array(n);
  const placed: boolean[] = new Array<boolean>(n).fill(false);
  const rng = makeRng(0x5eed ^ 0x51a7c3);
  const put = (i: number, u: number, v: number): void => {
    if (i < 0 || i >= n || placed[i]) return;
    positions[i] = { u: clamp(u, -0.12, 1.12), v: clamp(v, -0.12, 1.12) };
    placed[i] = true;
  };
  /* Dense overlapping packs on the centre-right side of the frame. */
  const clusters: ReadonlyArray<{ u: number; v: number; su: number; sv: number }> = [
    { u: 0.58, v: 0.15, su: 0.09, sv: 0.09 },
    { u: 0.84, v: 0.21, su: 0.085, sv: 0.09 },
    { u: 0.56, v: 0.67, su: 0.08, sv: 0.12 },
    { u: 0.8, v: 0.86, su: 0.1, sv: 0.08 },
    { u: 0.93, v: 0.55, su: 0.065, sv: 0.15 },
    { u: 0.69, v: 0.42, su: 0.07, sv: 0.07 },
  ];
  /* Bosses (slots 36 = phase 2, 37 = phase 3): both clearly right of title UI. */
  put(36, 0.6, 0.37);
  put(37, 0.77, 0.68);
  /* Five edge-clipped intruders (centres just outside the 0..1 frame while
   * staying inside the projection's tile-coordinate bounds at 1024–1920). */
  put(EDGE_SLOTS[0], -0.015 + rng() * 0.01, 0.27 + rng() * 0.07);
  put(EDGE_SLOTS[1], -0.015 + rng() * 0.01, 0.6 + rng() * 0.06);
  put(EDGE_SLOTS[2], 1.022 + rng() * 0.02, 0.38 + rng() * 0.08);
  put(EDGE_SLOTS[3], 0.56 + rng() * 0.06, -0.035 + rng() * 0.02);
  put(EDGE_SLOTS[4], 0.6 + rng() * 0.08, 1.026 + rng() * 0.028);
  /* Left-edge column (left of title cards: cards start ≈ x=65–90px). */
  const leftV = [0.22, 0.38, 0.54, 0.68];
  for (let k = 0; k < LEFT_COL_SLOTS.length; k += 1) {
    put(LEFT_COL_SLOTS[k], 0.01 + rng() * 0.018, leftV[k] + (rng() - 0.5) * 0.05);
  }
  const topU = [0.08, 0.2, 0.33];
  for (let k = 0; k < TOP_LEFT_SLOTS.length; k += 1) {
    put(TOP_LEFT_SLOTS[k], topU[k] + (rng() - 0.5) * 0.04, 0.095 + rng() * 0.028);
  }
  const botU = [0.23, 0.3, 0.37, 0.43];
  for (let k = 0; k < BOTTOM_LEFT_SLOTS.length; k += 1) {
    put(BOTTOM_LEFT_SLOTS[k], botU[k] + (rng() - 0.5) * 0.028, 0.885 + rng() * 0.06);
  }
  /* Remaining 20 actors fill the mid/right packs with overlapping radial scatter. */
  let ci = 0;
  for (let i = 0; i < n; i += 1) {
    if (placed[i]) continue;
    const c = clusters[ci % clusters.length];
    ci += 1;
    const ang = rng() * Math.PI * 2;
    const rad = (rng() + rng()) * 0.62;
    const u = c.u + Math.cos(ang) * c.su * rad * 1.6;
    const v = c.v + Math.sin(ang) * c.sv * rad * 1.6;
    put(i, clamp(u, 0.44, 1.07), clamp(v, 0.035, 1.05));
  }
  /* Safety net: any unplaced slot lands in the centre-right pack. */
  for (let i = 0; i < n; i += 1) {
    if (!positions[i]) put(i, 0.62 + rng() * 0.3, 0.3 + rng() * 0.45);
  }
  return positions;
}

/** Build the deterministic 38-actor title showcase horde (no game state/save dependency). */
export function createShowcaseHorde(seed = 0x5eed): ShowcaseHorde {
  const plan = buildRosterPlan();
  const actors: ShowcaseActor[] = [];
  const enemies: Enemy[] = [];
  const rng = makeRng((seed ^ 0x9e3779b9) >>> 0);
  const basePositions = showcaseLayout();
  /* Seed-dependent small jitter (kept inside the layout's safe strips). */
  const jrng = makeRng((seed ^ 0x2f6e2b1) >>> 0);
  for (let i = 0; i < plan.length; i += 1) {
    const entry = plan[i];
    const def = ENEMIES[entry.type];
    const id = 900000 + i;
    const boss = def.isBoss;
    const crawler = !entry.limbs.leftLeg && !entry.limbs.rightLeg;
    const speedScale = boss ? 0.42 : crawler ? 0.48 : entry.type === 'runner' ? 1.1 : 0.72;
    const pos = basePositions[i];
    const jx = (jrng() - 0.5) * 0.012;
    const jy = (jrng() - 0.5) * 0.01;
    const u = clamp(pos.u + (boss ? 0 : jx), -0.12, 1.12);
    const v = clamp(pos.v + (boss ? 0 : jy), -0.12, 1.12);

    /* Foreground (lower on the feed) figures are larger; deep figures smaller. */
    const depth = clamp((v - 0.06) / 0.98, 0, 1);
    const typeSize = entry.type === 'brute' ? 1.06 : entry.type === 'screamer' ? 0.94 : 1;
    const variance = 0.88 + rng() * 0.24;
    let sizeScale = (0.8 + 0.42 * depth) * typeSize * variance * (crawler ? 0.86 : 1);
    if (boss) sizeScale = 0.96 + rng() * 0.12;

    /* Slow drift; edge intruders lean inward so the frame stays populated.
     * Attack-pose actors drift slowly so their lunge reads cleanly. */
    const ang = rng() * Math.PI * 2;
    const drift = (0.0055 + rng() * 0.0075) * speedScale * (entry.attacking ? 0.35 : 1);
    const inwardU = u < 0.02 ? 0.0035 : u > 0.98 ? -0.0035 : 0;
    const inwardV = v < 0.06 ? 0.0015 : v > 1.0 ? -0.0015 : 0;
    const facingLeft = rng() < 0.5;
    const hpRatio = boss
      ? entry.bossPhase === 3
        ? 0.2
        : 0.44
      : entry.enraged
        ? 0.24
        : 0.65 + rng() * 0.35;
    const hp = Math.max(1, Math.round(def.hp * hpRatio));

    const enemy: Enemy = {
      id,
      type: entry.type,
      variant: entry.variant,
      x: 0,
      y: 0,
      hp,
      maxHp: def.hp,
      speed: def.speed,
      radius: def.radius * sizeScale,
      moveState: entry.attacking ? 'attacking' : 'moving',
      attackBarricadeId: null,
      attackTimer: 0,
      stunTimer: 0,
      slowTimer: 0,
      slowFactor: 0,
      hasteTimer: 0,
      hasteFactor: 0,
      enraged: entry.enraged,
      bossPhase: entry.bossPhase,
      limbs: entry.limbs,
      limbIntegrity: limbIntegrityFor(entry.limbs),
      hitFlash: 0,
      burning: entry.burning,
    };
    enemies.push(enemy);
    actors.push({
      enemy,
      u,
      v,
      vx: Math.cos(ang) * drift + (0.5 - u) * 0.0012 + inwardU + (facingLeft ? -0.0015 : 0.0015),
      vy: Math.sin(ang) * drift * 0.6 + (0.55 - v) * 0.001 + inwardV,
      phase: rng() * Math.PI * 2,
      wobbleFreq: 0.45 + rng() * 0.75,
      wobbleAmp: boss ? 0.0022 : crawler ? 0.0042 : 0.003,
      crawler,
      boss,
    });
  }
  return { actors, enemies, state: createSyntheticState(enemies) };
}

/** Reset actor positions/phases from the deterministic seed (fresh title entry). */
export function resetShowcaseHorde(horde: ShowcaseHorde, seed = 0x5eed): void {
  const fresh = createShowcaseHorde(seed);
  for (let i = 0; i < horde.actors.length && i < fresh.actors.length; i += 1) {
    const a = horde.actors[i];
    const b = fresh.actors[i];
    a.u = b.u;
    a.v = b.v;
    a.vx = b.vx;
    a.vy = b.vy;
    a.phase = b.phase;
    a.wobbleFreq = b.wobbleFreq;
    a.wobbleAmp = b.wobbleAmp;
    a.crawler = b.crawler;
    a.boss = b.boss;
    a.enemy.radius = b.enemy.radius;
  }
}

/**
 * Advance the horde slowly and map normalized viewport positions onto the
 * current ground projection so CharacterRenderer can draw them each frame.
 * Allocation-light (no new Enemy records / arrays).
 */
export function syncShowcaseHorde(
  horde: ShowcaseHorde,
  viewW: number,
  viewH: number,
  proj: Projection,
  timeSec: number,
  dtSec: number,
  reducedMotion = false,
): void {
  /* reducedMotion: freeze drift/wobble completely (FB-35); only re-project
   * the current normalized positions so the title horde stays still. */
  const dt = reducedMotion ? 0 : clamp(Number.isFinite(dtSec) ? dtSec : 0, 0, 0.05);
  const t = Number.isFinite(timeSec) ? timeSec : 0;
  const w = viewW > 0 ? viewW : 1280;
  const h = viewH > 0 ? viewH : 720;
  const actors = horde.actors;
  for (let i = 0; i < actors.length; i += 1) {
    const a = actors[i];
    if (dt > 0) {
      const wob = Math.sin(t * a.wobbleFreq + a.phase) * a.wobbleAmp;
      const wob2 = Math.cos(t * a.wobbleFreq * 0.77 + a.phase * 1.61) * a.wobbleAmp * 0.7;
      a.u = wrap(a.u + (a.vx + wob) * dt, -U_MARGIN, 1 + U_MARGIN);
      a.v = wrap(a.v + (a.vy + wob2) * dt, -V_MARGIN, 1 + V_MARGIN);
    }
    const sx = a.u * w;
    const sy = a.v * h;
    const world = proj.unproject(sx, sy);
    const e = a.enemy;
    e.x = world.x;
    e.y = world.y;
    e.hitFlash = 0;
  }
}
