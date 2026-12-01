/**
 * Deterministic seeded PRNG (Mulberry32) and virtual Minecraft clock for Tier-1 L0 simulation.
 */

export const TICKS_PER_DAY = 24_000;
export const MS_PER_TICK = 50;

export function createSeededRng(seed = 1337) {
  let state = (Number(seed) >>> 0) || 1;
  return function nextFloat() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function normalizeTimeOfDay(ticks) {
  const n = Math.floor(Number(ticks) || 0);
  return ((n % TICKS_PER_DAY) + TICKS_PER_DAY) % TICKS_PER_DAY;
}

export function classifyTimeOfDay(timeOfDay) {
  const t = normalizeTimeOfDay(timeOfDay);
  if (t >= 23_000 || t < 500) return "sunrise";
  if (t < 12_000) return "day";
  if (t < 13_000) return "sunset";
  return "night";
}

export class SimClock {
  constructor({
    startMs = 1_700_000_000_000,
    timeOfDay = 1000,
    seed = 1337,
  } = {}) {
    this._nowMs = Number(startMs);
    this._wallStartMs = Date.now();
    this._worldTicks = 0;
    this._timeOfDay = normalizeTimeOfDay(timeOfDay);
    this._day = 0;
    this._seed = seed;
    this.rng = createSeededRng(seed);
  }

  get nowMs() {
    return this._nowMs + Math.max(0, Date.now() - this._wallStartMs);
  }

  get worldTicks() {
    return this._worldTicks;
  }

  get timeOfDay() {
    return this._timeOfDay;
  }

  get day() {
    return this._day;
  }

  get phase() {
    return classifyTimeOfDay(this._timeOfDay);
  }

  nowFn() {
    return () => this._nowMs;
  }

  advanceTicks(ticks = 1) {
    const count = Math.max(0, Math.floor(Number(ticks) || 0));
    if (count === 0) return;
    this._worldTicks += count;
    this._nowMs += count * MS_PER_TICK;
    const raw = this._timeOfDay + count;
    this._day += Math.floor(raw / TICKS_PER_DAY);
    this._timeOfDay = normalizeTimeOfDay(raw);
  }

  advanceMs(ms = 50) {
    const delta = Math.max(0, Math.floor(Number(ms) || 0));
    if (delta === 0) return;
    this._nowMs += delta;
    const ticks = Math.floor(delta / MS_PER_TICK);
    if (ticks > 0) {
      this._worldTicks += ticks;
      const raw = this._timeOfDay + ticks;
      this._day += Math.floor(raw / TICKS_PER_DAY);
      this._timeOfDay = normalizeTimeOfDay(raw);
    }
  }

  setTimeOfDay(ticks) {
    this._timeOfDay = normalizeTimeOfDay(ticks);
  }

  sleepToMorning() {
    this._day += 1;
    this._timeOfDay = 0;
    this._worldTicks += 100;
    this._nowMs += 100 * MS_PER_TICK;
  }
}

/**
 * Fast, deterministic McRuntime timer defaults for Tier-1 & Tier-2 simulation.
 * Keeps CPU low on MacBook Air while preserving real survival/combat/smelt semantics.
 */
export const FAST_RUNTIME_TIMINGS = Object.freeze({
  snapshotIntervalMs: 40,
  survivalTickMs: 25,
  companionTickMs: 30,
  pickupSettleMs: 15,
  smeltPollIntervalMs: 15,
  stuckCheckIntervalMs: 140,
  huntAttackCooldownMs: 25,
  eatTimeoutMs: 400,
  actionTimeoutMs: 3_500,
  milestoneCooldownMs: 0,
  chatCooldownMs: 0,
  lowFoodCooldownMs: 250,
  hostileAlertCooldownMs: 250,
  autoDropJunkCooldownMs: 250,
  dropJunkTossDelayMs: 5,
  playerSpottedCooldownMs: 250,
  playerRejoinSpottedMinAwayMs: 250,
  idleDisconnectMs: 0,
  soloMaxSessionMs: 0,
});
