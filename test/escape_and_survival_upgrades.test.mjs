import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import vec3 from "vec3";

import { McRuntime } from "../src/behaviors.mjs";
import {
  CREEPER_EVADE_RADIUS,
  CREEPER_SHIELD_CORNERED_DISTANCE,
  createCombatState,
  findCriticalGoalInterruptThreat,
  isEntityLineOfSightBlocked,
  isEntityOccludedForThreat,
} from "../src/combat.mjs";
import { executeEvadeModeSwitch, findEvadeThreats, runSurvivalDefenseStep } from "../src/defense.mjs";
import { executeStructuredMine } from "../src/gathering.mjs";
import { collectNearbyEntities } from "../src/perception.mjs";
import { loadConfig } from "../src/protocol.mjs";
import {
  hasHighValueReadyFood,
  performAutoEat,
  shouldTriggerAutoEat,
} from "../src/survival.mjs";
import { executeAcquireAction } from "../src/acquire.mjs";
import { FAST_RUNTIME_TIMINGS } from "./sim/sim_clock.mjs";
import { SimWorldHarness } from "./sim/sim_bot.mjs";

const TEST_TOKEN = "escape_survival_upgrade_token_0123456789";

function makeConfig(overrides = {}) {
  return loadConfig({
    MC_BRIDGE_TOKEN: TEST_TOKEN,
    MC_ENABLED: "true",
    MC_HOST: "mock.mc.internal",
    MC_PORT: "25565",
    MC_USERNAME: "HakimiBot",
    MC_ALLOWED_PLAYERS: "BOISER",
    MC_AUTO_CONNECT: "false",
    MC_AUTO_EAT: "true",
    MC_AUTO_EQUIP: "true",
    MC_COMBAT_MODE: "evade",
    MC_COMPANION_MODE: "false",
    ...overrides,
  });
}

function makeMockBot({
  pos = vec3(0.5, 64, 0.5),
  health = 20,
  food = 20,
  items = [],
  blocks = null,
  entities = {},
  withBlockAt = true,
} = {}) {
  const bot = new EventEmitter();
  const inv = items.map((it) => ({ ...it }));
  bot.username = "HakimiBot";
  bot.entity = { position: pos.clone(), onGround: true, yaw: 0, pitch: 0, equipment: [] };
  bot.health = health;
  bot.food = food;
  bot.time = { timeOfDay: 4000, isDay: true };
  bot.game = { dimension: "overworld" };
  bot.players = {};
  bot.entities = entities;
  bot.heldItem = inv[0] || null;
  bot.quickBarSlot = 0;
  bot.inventory = {
    items: () => inv.filter((i) => i.count > 0),
    emptySlotCount: () => Math.max(0, 36 - inv.filter((i) => i.count > 0).length),
    slots: new Array(46).fill(null),
  };
  bot._inv = inv;
  bot.equip = async (item) => {
    bot.heldItem = item;
  };
  bot.consume = async () => {
    const held = bot.heldItem;
    if (held && held.count > 0) {
      held.count -= 1;
      bot.food = Math.min(20, (bot.food ?? 0) + 6);
    }
  };
  bot.setQuickBarSlot = (slot) => {
    bot.quickBarSlot = slot;
  };
  bot.activateItem = () => {};
  bot.deactivateItem = () => {};
  bot.setSprinting = () => {};
  bot.setControlState = () => {};
  bot.clearControlStates = () => {};
  bot.lookAt = async () => {};
  bot.look = async () => {};
  bot.stopDigging = () => {};
  bot.quit = () => {};
  bot.pathfinder = {
    setMovements: () => {},
    setGoal: () => {},
    stop: () => {},
    goto: async (goal) => {
      if (goal && Number.isFinite(goal.x) && Number.isFinite(goal.z)) {
        bot.entity.position = vec3(
          goal.x + 0.5,
          Number.isFinite(goal.y) ? goal.y : bot.entity.position.y,
          goal.z + 0.5,
        );
      }
    },
  };
  if (withBlockAt) {
    const map = blocks instanceof Map ? blocks : new Map();
    bot._blocks = map;
    bot.blockAt = (p) => {
      const x = Math.floor(p.x);
      const y = Math.floor(p.y);
      const z = Math.floor(p.z);
      const raw = map.get(`${x},${y},${z}`);
      if (raw) {
        return {
          name: raw.name,
          position: vec3(x, y, z),
          boundingBox: raw.boundingBox ?? (raw.name === "air" ? "empty" : "block"),
          ...(raw.skyLight !== undefined ? { skyLight: raw.skyLight } : {}),
        };
      }
      return {
        name: "air",
        position: vec3(x, y, z),
        boundingBox: "empty",
      };
    };
    bot.findBlocks = ({ matching }) => {
      const out = [];
      for (const [k, raw] of map.entries()) {
        const [x, y, z] = k.split(",").map(Number);
        const blk = {
          name: raw.name,
          position: vec3(x, y, z),
          boundingBox: raw.boundingBox ?? "block",
        };
        if (matching(blk)) out.push(blk.position);
      }
      return out;
    };
  }
  return bot;
}

function makeRuntime(bot, opts = {}) {
  let fakeNow = opts.initialNowMs ?? 1_000_000;
  const events = [];
  const rt = new McRuntime({
    config: makeConfig(opts.configOverrides),
    createBotFn: () => bot,
    onEvent: (ev, payload) => events.push({ ev, payload }),
    nowFn: () => fakeNow,
    snapshotIntervalMs: 60_000,
    survivalTickMs: 60_000,
    companionTickMs: 60_000,
    pickupSettleMs: 0,
    stuckCheckIntervalMs: 0,
    milestoneCooldownMs: 0,
    lowFoodCooldownMs: opts.lowFoodCooldownMs ?? 180_000,
    ...opts.runtimeOverrides,
  });
  rt.connectBot();
  bot.emit("spawn");
  return {
    rt,
    events,
    getNow: () => fakeNow,
    advanceMs: (ms) => {
      fakeNow += ms;
    },
  };
}

test("P0-1: creeper 8.0-8.5m deadzone is eliminated across interrupt, evade threats, evade switch, and defense step", async () => {
  assert.equal(CREEPER_EVADE_RADIUS, 8.5);
  assert.equal(CREEPER_SHIELD_CORNERED_DISTANCE, 5.0);

  // Unblocked creeper at 8.3m (> 8.0 MELEE_EVADE_RADIUS, <= 8.5 CREEPER_EVADE_RADIUS)
  const bot = makeMockBot({
    pos: vec3(0, 64, 0),
    entities: {
      c1: { id: 1, name: "creeper", type: "mob", position: vec3(8.3, 64, 0) },
    },
  });
  const { rt } = makeRuntime(bot);
  try {
    const intr = findCriticalGoalInterruptThreat(bot, { combatState: rt._combatState, nowMs: 1_000 });
    assert.equal(intr?.name, "creeper");
    assert.equal(intr?.category, "creeper");

    const evadeThreats = findEvadeThreats(rt, bot, 1_000);
    assert.ok(evadeThreats !== null, "findEvadeThreats must detect unblocked creeper at 8.3m");
    assert.equal(evadeThreats.nearest.name, "creeper");

    const switchRes = executeEvadeModeSwitch(rt, bot);
    assert.equal(switchRes.ok, true);
    assert.equal(switchRes.threats_nearby, true);
    assert.ok(Array.isArray(switchRes.fled_to) && switchRes.fled_to.length === 2);

    rt._evadePlan = null;
    const defRes = await runSurvivalDefenseStep(rt, bot, 2_000);
    assert.equal(defRes.handled, true);
    assert.equal(rt.activity, "远离苦力怕");

    // Beyond 8.5m (e.g. 9.0m): neither interrupts nor triggers evade
    bot.entities.c1.position = vec3(9.0, 64, 0);
    assert.equal(findCriticalGoalInterruptThreat(bot, { combatState: rt._combatState, nowMs: 3_000 }), null);
    assert.equal(findEvadeThreats(rt, bot, 3_000), null);
  } finally {
    rt.stop();
  }
});

test("P0-1: solid-block LOS occlusion & vertical separation suppress distant blocked threats while preserving close/fusing/fallback safety invariants", () => {
  const wallBlocks = new Map();
  // 2-high stone wall at x=3, z=-2..2
  for (let z = -2; z <= 2; z += 1) {
    wallBlocks.set(`3,64,${z}`, { name: "stone", boundingBox: "block" });
    wallBlocks.set(`3,65,${z}`, { name: "stone", boundingBox: "block" });
  }
  const bot = makeMockBot({
    pos: vec3(0.5, 64, 0.5),
    blocks: wallBlocks,
    entities: {
      c1: { id: 1, name: "creeper", position: vec3(6.5, 64, 0.5) },
      z1: { id: 2, name: "zombie", position: vec3(6.0, 64, 0.5) },
    },
  });
  const combatState = createCombatState();

  // Blocked non-fusing creeper (6m) & zombie (5.5m) behind 2-high wall do NOT interrupt
  assert.equal(isEntityLineOfSightBlocked(bot, bot.entities.c1), true);
  assert.equal(isEntityOccludedForThreat(bot, bot.entities.c1), true);
  assert.equal(findCriticalGoalInterruptThreat(bot, { combatState, nowMs: 1_000 }), null);

  // Close creeper (< 5.0m) ALWAYS interrupts even behind wall!
  bot.entities.c1.position = vec3(4.5, 64, 0.5);
  assert.equal(isEntityLineOfSightBlocked(bot, bot.entities.c1), true);
  assert.equal(isEntityOccludedForThreat(bot, bot.entities.c1), false);
  assert.equal(findCriticalGoalInterruptThreat(bot, { combatState, nowMs: 1_000 })?.name, "creeper");

  // Fusing creeper at 7.0m ALWAYS interrupts even behind wall!
  bot.entities.c1.position = vec3(7.5, 64, 0.5);
  bot.entities.c1.isFusing = true;
  assert.equal(isEntityOccludedForThreat(bot, bot.entities.c1), false);
  assert.equal(findCriticalGoalInterruptThreat(bot, { combatState, nowMs: 1_000 })?.name, "creeper");

  // Avoid-always mob (warden) & provoked enderman ALWAYS interrupt even behind wall!
  bot.entities.c1.isFusing = false;
  bot.entities.w1 = { id: 3, name: "warden", position: vec3(8.5, 64, 0.5) };
  assert.equal(findCriticalGoalInterruptThreat(bot, { combatState, nowMs: 1_000 })?.name, "warden");
  delete bot.entities.w1;
  bot.entities.e1 = { id: 4, name: "enderman", position: vec3(8.5, 64, 0.5), isScreaming: true };
  assert.equal(findCriticalGoalInterruptThreat(bot, { combatState, nowMs: 1_000 })?.name, "enderman");

  // Vertical separation |dy| >= 4 WITH solid cave ceiling -> blocked (no interrupt)
  const caveBlocks = new Map();
  for (let x = -2; x <= 8; x += 1) {
    caveBlocks.set(`${x},66,0`, { name: "stone", boundingBox: "block" });
  }
  const caveBot = makeMockBot({
    pos: vec3(0.5, 64, 0.5),
    blocks: caveBlocks,
    entities: {
      cTop: { id: 10, name: "creeper", position: vec3(4.5, 68, 0.5) }, // dy=+4, dist=5.66
    },
  });
  assert.equal(isEntityLineOfSightBlocked(caveBot, caveBot.entities.cTop), true);
  assert.equal(findCriticalGoalInterruptThreat(caveBot, { combatState, nowMs: 1_000 }), null);

  // Open cliff ledge |dy| >= 4 WITHOUT solid barrier -> NOT blocked (still interrupts!)
  const cliffBot = makeMockBot({
    pos: vec3(0.5, 64, 0.5),
    blocks: new Map([["4,67,0", { name: "stone", boundingBox: "block" }]]),
    entities: {
      cLedge: { id: 11, name: "creeper", position: vec3(4.5, 68, 0.5) },
    },
  });
  assert.equal(isEntityLineOfSightBlocked(cliffBot, cliffBot.entities.cLedge), false);
  assert.equal(findCriticalGoalInterruptThreat(cliffBot, { combatState, nowMs: 1_000 })?.name, "creeper");

  // Conservative fallback when bot.blockAt is absent (lightweight mock)
  const noBlockBot = makeMockBot({
    pos: vec3(0.5, 64, 0.5),
    withBlockAt: false,
    entities: {
      c2: { id: 12, name: "creeper", position: vec3(7.5, 64, 0.5) },
    },
  });
  assert.equal(isEntityLineOfSightBlocked(noBlockBot, noBlockBot.entities.c2), false);
  assert.equal(findCriticalGoalInterruptThreat(noBlockBot, { combatState, nowMs: 1_000 })?.name, "creeper");
});

test("P0-1: escape-direction awareness avoids self-interrupting ascending mine or goto/explore moving away from >=6m non-fusing creeper", () => {
  const bot = makeMockBot({
    pos: vec3(0.5, 64, 0.5),
    entities: {
      c1: { id: 1, name: "creeper", position: vec3(7.5, 64, 0.5) }, // 7.0m east (+X)
    },
  });
  const combatState = createCombatState();

  // Ascending staircase heading WEST (-X, away from east creeper) -> NOT self-interrupted
  assert.equal(
    findCriticalGoalInterruptThreat(bot, {
      combatState,
      nowMs: 1_000,
      activeGoal: { actionType: "mine", ascending: true, heading: [-1, 0] },
    }),
    null,
  );

  // Ascending staircase heading EAST (+X, toward creeper) -> STILL interrupted
  assert.equal(
    findCriticalGoalInterruptThreat(bot, {
      combatState,
      nowMs: 1_000,
      activeGoal: { actionType: "mine", ascending: true, heading: [1, 0] },
    })?.name,
    "creeper",
  );

  // Active goto heading WEST (-20, 64, 0.5) away from east creeper -> NOT self-interrupted
  assert.equal(
    findCriticalGoalInterruptThreat(bot, {
      combatState,
      nowMs: 1_000,
      activeGoal: { actionType: "goto", targetPos: { x: -20, y: 64, z: 0.5 } },
    }),
    null,
  );

  // Active goto heading EAST (+20, 64, 0.5) toward east creeper -> STILL interrupted
  assert.equal(
    findCriticalGoalInterruptThreat(bot, {
      combatState,
      nowMs: 1_000,
      activeGoal: { actionType: "goto", targetPos: { x: 20, y: 64, z: 0.5 } },
    })?.name,
    "creeper",
  );

  // Close creeper (< 6.0m) or fusing creeper ALWAYS interrupts even when moving away!
  bot.entities.c1.position = vec3(5.5, 64, 0.5);
  assert.equal(
    findCriticalGoalInterruptThreat(bot, {
      combatState,
      nowMs: 1_000,
      activeGoal: { actionType: "mine", ascending: true, heading: [-1, 0] },
    })?.name,
    "creeper",
  );
  bot.entities.c1.position = vec3(7.5, 64, 0.5);
  bot.entities.c1.isFusing = true;
  assert.equal(
    findCriticalGoalInterruptThreat(bot, {
      combatState,
      nowMs: 1_000,
      activeGoal: { actionType: "goto", targetPos: { x: -20, y: 64, z: 0.5 } },
    })?.name,
    "creeper",
  );
});

test("P0-2: auto_eat safe idle heal threshold eats cooked food at health<=17 & food<18 when idle, never raw meat, and tiers mc_low_food cooldowns", async () => {
  const cookedBot = makeMockBot({
    health: 16.7,
    food: 16,
    items: [{ name: "cooked_beef", count: 2 }],
  });
  const rawBot = makeMockBot({
    health: 16.7,
    food: 16,
    items: [{ name: "beef", count: 3 }],
  });
  const gappleBot = makeMockBot({
    health: 16.7,
    food: 16,
    items: [{ name: "golden_apple", count: 1 }],
  });

  // 1. Legacy 2-arg shouldTriggerAutoEat stays 100% backward-compatible
  assert.equal(shouldTriggerAutoEat(16.7, 16), false);
  assert.equal(shouldTriggerAutoEat(20, 14), true);
  assert.equal(shouldTriggerAutoEat(14, 19), true);
  assert.equal(shouldTriggerAutoEat(14, 20), false);

  // 2. Idle safe heal triggers for high-value ready/cooked food (score >= 10), not raw meat or golden_apple
  assert.equal(hasHighValueReadyFood(cookedBot), true);
  assert.equal(hasHighValueReadyFood(rawBot), false);
  assert.equal(hasHighValueReadyFood(gappleBot), false);
  assert.equal(shouldTriggerAutoEat(16.7, 16, { idleSafeHeal: true, bot: cookedBot }), true);
  assert.equal(shouldTriggerAutoEat(16.7, 16, { idleSafeHeal: true, bot: rawBot }), false);
  assert.equal(shouldTriggerAutoEat(16.7, 16, { idleSafeHeal: true, bot: gappleBot }), false);
  assert.equal(shouldTriggerAutoEat(16.7, 18, { idleSafeHeal: true, bot: cookedBot }), false);
  assert.equal(shouldTriggerAutoEat(17.5, 16, { idleSafeHeal: true, bot: cookedBot }), false);

  // performAutoEat with idleSafeHeal refuses raw meat even if invoked directly
  const rawEatRes = await performAutoEat(rawBot, { eating: false }, {
    health: 16.7,
    food: 16,
    hasActiveGoal: false,
    idleSafeHeal: true,
  });
  assert.equal(rawEatRes.ate, false);

  // 3. Survival tick: active goal defers idle safe heal; idle/sheltered triggers eat and tops food >= 18
  const { rt, events, advanceMs } = makeRuntime(cookedBot, { lowFoodCooldownMs: 180_000 });
  try {
    rt._activeGoalCancel = () => {};
    await rt._survivalTick();
    assert.equal(cookedBot._inv[0].count, 2, "must NOT idle-heal eat while an active goal is running");
    rt._activeGoalCancel = null;

    await rt._survivalTick();
    assert.equal(cookedBot._inv[0].count, 1, "must eat 1 cooked_beef when idle at hp=16.7/food=16");
    assert.ok(cookedBot.food >= 18, `expected food >= 18 after eating cooked_beef, got ${cookedBot.food}`);
  } finally {
    rt.stop();
  }

  // 4. mc_low_food cooldown tiers:
  //    - safeFoodCount >= 1 && food >= 15 (health=19 so no idle eat), unchanged reserve -> 20m cooldown
  //    - reserve drop (2 -> 1) OR food <= 14 OR safeFoodCount === 0 -> 180s short cooldown
  const tierBot = makeMockBot({
    health: 19,
    food: 16,
    items: [{ name: "cooked_beef", count: 2 }],
  });
  const tierRun = makeRuntime(tierBot, { lowFoodCooldownMs: 180_000 });
  const lowFoodCount = () =>
    tierRun.events.filter((e) => e.ev === "mc.milestone" && e.payload?.event_type === "mc_low_food").length;
  try {
    // First emit at t=0
    await tierRun.rt._survivalTick();
    assert.equal(lowFoodCount(), 1);

    // +4 minutes, still 2 cooked_beef and food=16 -> 20m cooldown suppresses spam!
    tierRun.advanceMs(4 * 60_000);
    await tierRun.rt._survivalTick();
    assert.equal(lowFoodCount(), 1, "must NOT spam mc_low_food every 3m when safeFoodCount>=1 & food>=15");

    // +17 more minutes (total 21m) -> long cooldown elapsed -> emits
    tierRun.advanceMs(17 * 60_000);
    await tierRun.rt._survivalTick();
    assert.equal(lowFoodCount(), 2);

    // +4 minutes later, reserve drops from 2 -> 1 -> short 180s cooldown applies -> emits immediately!
    tierRun.advanceMs(4 * 60_000);
    tierBot._inv[0].count = 1;
    await tierRun.rt._survivalTick();
    assert.equal(lowFoodCount(), 3, "reserve drop must re-enable short 180s cooldown");

    // +4 minutes later, food drops to 14 (actually hungry; disable consume by clearing food) -> short cooldown!
    tierRun.advanceMs(4 * 60_000);
    tierBot._inv[0].count = 0; // safeFoodCount === 0
    tierBot.food = 16;
    await tierRun.rt._survivalTick();
    assert.equal(lowFoodCount(), 4, "safeFoodCount === 0 must use short 180s cooldown");

    // +4 minutes later with safeFoodCount=2 but food=14 -> short cooldown (after disabling auto-eat so food stays 14)
    tierRun.advanceMs(4 * 60_000);
    tierBot._inv[0].count = 2;
    tierBot.food = 14;
    tierRun.rt._eatingLock.eating = true; // hold eat lock so food stays 14 during check
    await tierRun.rt._survivalTick();
    tierRun.rt._eatingLock.eating = false;
    assert.equal(lowFoodCount(), 5, "food <= 14 must use short 180s cooldown");
  } finally {
    tierRun.rt.stop();
  }
});

test("P1-1: bidirectional mine(mode=staircase) carves safe upward staircase away from creeper, chase-blocks, stops at skyExposed, and preserves downward/anti-grief invariants", async () => {
  // 1. Underground cave at Y=72 with surface at Y=75 (stone up to Y=74, air at Y>=75)
  //    Creeper sits east (+X) at (6, 72, 0). Bot holds stone_pickaxe + dirt + cobblestone.
  const blocks = new Map();
  for (let x = -12; x <= 10; x += 1) {
    for (let z = -3; z <= 3; z += 1) {
      for (let y = 70; y <= 75; y += 1) {
        blocks.set(`${x},${y},${z}`, { name: "stone", boundingBox: "block" });
      }
    }
  }
  // Carve small underground starting pocket at (0, 72..73, 0) and east corridor toward creeper
  for (let x = 0; x <= 6; x += 1) {
    blocks.delete(`${x},72,0`);
    blocks.delete(`${x},73,0`);
  }
  // Put player house chest at (0,73,-2) (protects north step [0,73..74,-1] via radius=1 anti-grief aura!)
  // and falling gravel overhead to the south (z=+1)
  // so ONLY west (-X, away from creeper!) is clean & highest-scoring!
  blocks.set("0,73,-2", { name: "chest", boundingBox: "block" });
  blocks.set("0,76,1", { name: "gravel", boundingBox: "block" });

  const dugCoords = [];
  const placedCalls = [];
  const bot = makeMockBot({
    pos: vec3(0.5, 72, 0.5),
    items: [
      { name: "stone_pickaxe", count: 1 },
      { name: "cobblestone", count: 8 },
      { name: "dirt", count: 4 },
    ],
    blocks,
    entities: {
      c1: { id: 1, name: "creeper", type: "mob", position: vec3(6.5, 72, 0.5) },
    },
  });
  bot.dig = async (blk) => {
    const key = `${blk.position.x},${blk.position.y},${blk.position.z}`;
    dugCoords.push([blk.position.x, blk.position.y, blk.position.z]);
    blocks.delete(key);
  };
  bot.placeBlock = async (refBlk, faceVec) => {
    const px = refBlk.position.x + faceVec.x;
    const py = refBlk.position.y + faceVec.y;
    const pz = refBlk.position.z + faceVec.z;
    placedCalls.push({
      item: bot.heldItem?.name,
      pos: [px, py, pz],
    });
    blocks.set(`${px},${py},${pz}`, { name: bot.heldItem?.name || "dirt", boundingBox: "block" });
  };

  const { rt } = makeRuntime(bot);
  rt._caveEntryPos = [12, 80, 0];
  try {
    const res = await rt.dispatchGoal({
      action_type: "mine",
      mode: "staircase",
      target_y: 260, // verifies > 200 clamping works up to 320!
      count: 10,
    });
    assert.equal(res.ok, true, `expected upward staircase ok:true, got ${JSON.stringify(res)}`);
    assert.equal(res.direction, "up");
    assert.equal(res.reached_surface, true);
    assert.equal(res.target_y, 260);
    assert.ok(res.steps_completed >= 1 && res.steps_completed <= 6, "should stop early on reaching surface");
    assert.ok(bot.entity.position.x < 0, `expected heading WEST away from east creeper, got x=${bot.entity.position.x}`);
    assert.ok(bot.entity.position.y >= 74, `expected ascending Y >= 74, got ${bot.entity.position.y}`);
    assert.equal(rt._caveEntryPos, null, "reaching surface via upward staircase must clear stale _caveEntryPos");
    assert.equal(res.chase_blocked, true, "expected optional chase-block placement when creeper nearby");
    assert.equal(placedCalls.length, 1);
    assert.equal(placedCalls[0].item, "dirt", "chase-block should prefer dirt over cobblestone");
    assert.ok(
      rt._ownPlacedPositions.has(placedCalls[0].pos.join(",")),
      "chase-block position must be recorded in rt._ownPlacedPositions",
    );
    // Verify corner headroom [0, 74, 0] was cleared on step 1
    assert.ok(
      dugCoords.some(([x, y, z]) => x === 0 && y === 74 && z === 0),
      "expected corner headroom [0,74,0] to be cleared on upward step",
    );
    // Verify protected chest at (0, 73, -2) and its radius-1 protected stone at (0, 73, -1) were NEVER dug
    assert.equal(
      dugCoords.some(([x, y, z]) => x === 0 && y === 73 && (z === -2 || z === -1)),
      false,
    );
  } finally {
    rt.stop();
  }

  // 1b. Anti-grief: when player chest directly borders bot's corner headroom [0,74,0], upward staircase refuses safely
  {
    const griefBlocks = new Map();
    for (let x = -2; x <= 2; x += 1) {
      for (let z = -2; z <= 2; z += 1) {
        for (let y = 71; y <= 75; y += 1) {
          griefBlocks.set(`${x},${y},${z}`, { name: "stone", boundingBox: "block" });
        }
      }
    }
    griefBlocks.delete("0,72,0");
    griefBlocks.delete("0,73,0");
    griefBlocks.set("0,73,-1", { name: "chest", boundingBox: "block" });
    const griefBot = makeMockBot({
      pos: vec3(0.5, 72, 0.5),
      items: [{ name: "stone_pickaxe", count: 1 }],
      blocks: griefBlocks,
    });
    let dugAny = 0;
    griefBot.dig = async () => {
      dugAny += 1;
    };
    const griefRun = makeRuntime(griefBot);
    try {
      const blockedRes = await executeStructuredMine(griefRun.rt, griefBot, {
        mode: "staircase",
        targetY: 85,
        maxSteps: 4,
      });
      assert.equal(blockedRes.ok, false);
      assert.equal(blockedRes.reason, "unsafe_mining_direction");
      assert.equal(blockedRes.direction, "up");
      assert.equal(dugAny, 0, "must never dig into player-protected ceiling");
    } finally {
      griefRun.rt.stop();
    }
  }

  // 1c. Gravity-falling overhead check: sand/gravel/concrete_powder overhead blocks all 4 upward headings safely
  {
    const fallBlocks = new Map();
    for (let x = -2; x <= 2; x += 1) {
      for (let z = -2; z <= 2; z += 1) {
        for (let y = 71; y <= 75; y += 1) {
          fallBlocks.set(`${x},${y},${z}`, { name: "stone", boundingBox: "block" });
        }
      }
    }
    fallBlocks.delete("0,72,0");
    fallBlocks.delete("0,73,0");
    fallBlocks.set("1,76,0", { name: "sand", boundingBox: "block" });
    fallBlocks.set("-1,76,0", { name: "gravel", boundingBox: "block" });
    fallBlocks.set("0,76,1", { name: "white_concrete_powder", boundingBox: "block" });
    fallBlocks.set("0,76,-1", { name: "water", boundingBox: "empty" });
    const fallBot = makeMockBot({
      pos: vec3(0.5, 72, 0.5),
      items: [{ name: "stone_pickaxe", count: 1 }],
      blocks: fallBlocks,
    });
    fallBot.dig = async () => {};
    const fallRun = makeRuntime(fallBot);
    try {
      const fallRes = await executeStructuredMine(fallRun.rt, fallBot, {
        mode: "staircase",
        targetY: 85,
        maxSteps: 4,
      });
      assert.equal(fallRes.ok, false);
      assert.equal(fallRes.reason, "unsafe_mining_direction");
      assert.equal(fallRes.direction, "up");
    } finally {
      fallRun.rt.stop();
    }
  }

  // 1d. Real Mineflayer liquids have boundingBox:"empty" — verify zero bypasses in
  //     pickSafeHeading (forward, corner, overhead-above-air), digCell, and isPassableExitCell
  {
    const makeCaveStone = (minY = 71, maxY = 76) => {
      const m = new Map();
      for (let x = -4; x <= 4; x += 1) {
        for (let z = -4; z <= 4; z += 1) {
          for (let y = minY; y <= maxY; y += 1) {
            m.set(`${x},${y},${z}`, { name: "stone", boundingBox: "block" });
          }
        }
      }
      m.delete("0,72,0");
      m.delete("0,73,0");
      return m;
    };

    // Case A: lava (boundingBox:"empty") directly ahead in [nx, cy+1, nz] on 3 sides, water on 4th
    //         -> MUST reject all 4 headings (never give openAirCount bonus to lava/water!)
    {
      const m = makeCaveStone();
      m.set("1,73,0", { name: "lava", boundingBox: "empty" });
      m.set("-1,73,0", { name: "flowing_lava", boundingBox: "empty" });
      m.set("0,73,1", { name: "water", boundingBox: "empty" });
      m.set("0,73,-1", { name: "flowing_water", boundingBox: "empty" });
      const b = makeMockBot({ pos: vec3(0.5, 72, 0.5), items: [{ name: "stone_pickaxe", count: 1 }], blocks: m });
      b.dig = async () => {};
      const run = makeRuntime(b);
      try {
        const res = await executeStructuredMine(run.rt, b, { mode: "staircase", targetY: 85, maxSteps: 4 });
        assert.equal(res.ok, false);
        assert.equal(res.reason, "unsafe_mining_direction");
        assert.equal(res.steps_completed, 0);
      } finally {
        run.rt.stop();
      }
    }

    // Case B: water/lava (boundingBox:"empty") at corner [cx, cy+2, cz] -> MUST return unsafe_mining_direction
    for (const liquid of ["water", "lava"]) {
      const m = makeCaveStone();
      m.set("0,74,0", { name: liquid, boundingBox: "empty" });
      const b = makeMockBot({ pos: vec3(0.5, 72, 0.5), items: [{ name: "stone_pickaxe", count: 1 }], blocks: m });
      let digs = 0;
      b.dig = async () => {
        digs += 1;
      };
      const run = makeRuntime(b);
      try {
        const res = await executeStructuredMine(run.rt, b, { mode: "staircase", targetY: 85, maxSteps: 4 });
        assert.equal(res.ok, false, `expected corner ${liquid} to block upward staircase`);
        assert.equal(res.reason, "unsafe_mining_direction");
        assert.equal(digs, 0);
      } finally {
        run.rt.stop();
      }
    }

    // Case C: water/lava (boundingBox:"empty") overhead at [nx, cy+4, nz] above an AIR cell [nx, cy+3, nz]
    //         -> MUST be caught by isOverheadHazardous even when [nx, cy+3, nz] is air!
    {
      const m = makeCaveStone(71, 74);
      // [nx, 75, nz] is air on all 4 sides, while [nx, 76, nz] is water or lava (boundingBox:"empty")!
      m.set("1,76,0", { name: "water", boundingBox: "empty" });
      m.set("-1,76,0", { name: "lava", boundingBox: "empty" });
      m.set("0,76,1", { name: "flowing_water", boundingBox: "empty" });
      m.set("0,76,-1", { name: "flowing_lava", boundingBox: "empty" });
      const b = makeMockBot({ pos: vec3(0.5, 72, 0.5), items: [{ name: "stone_pickaxe", count: 1 }], blocks: m });
      b.dig = async () => {};
      const run = makeRuntime(b);
      try {
        const res = await executeStructuredMine(run.rt, b, { mode: "staircase", targetY: 85, maxSteps: 4 });
        assert.equal(res.ok, false, "overhead empty-boundingBox liquid above air cell must block heading");
        assert.equal(res.reason, "unsafe_mining_direction");
      } finally {
        run.rt.stop();
      }
    }

    // Case D: digCell mid-climb aborts on lava (boundingBox:"empty") at step 3 [3, 75, 0] instead of walking into it!
    {
      const m = makeCaveStone(71, 78);
      // Block -X, +Z, -Z so pickSafeHeading deterministically chooses +X (1, 0)
      m.set("-1,76,0", { name: "gravel", boundingBox: "block" });
      m.set("0,76,1", { name: "gravel", boundingBox: "block" });
      m.set("0,76,-1", { name: "gravel", boundingBox: "block" });
      // Step 2 cells [2, 74..76, 0] are open air (keeping floor [2, 73, 0] solid) so step 2 walks cleanly,
      // and step 3 forward foot cell [3, 75, 0] is lava (boundingBox:"empty") directly tested by digCell!
      m.delete("2,74,0");
      m.delete("2,75,0");
      m.delete("2,76,0");
      m.set("3,75,0", { name: "lava", boundingBox: "empty" });
      const b = makeMockBot({ pos: vec3(0.5, 72, 0.5), items: [{ name: "stone_pickaxe", count: 1 }], blocks: m });
      b.dig = async (blk) => {
        m.delete(`${blk.position.x},${blk.position.y},${blk.position.z}`);
      };
      const run = makeRuntime(b);
      try {
        const res = await executeStructuredMine(run.rt, b, { mode: "staircase", targetY: 85, maxSteps: 5 });
        assert.equal(res.steps_completed, 2, "must complete steps 1-2 and stop BEFORE stepping into step 3 lava");
        assert.equal(res.stop_reason, "lava_ahead");
        assert.equal(Math.floor(b.entity.position.x), 2, "bot must NOT step into x=3 lava cell");
      } finally {
        run.rt.stop();
      }
    }

    // Case E: isPassableExitCell rejects lava/water (boundingBox:"empty") -> skylight pit surrounded by lava at cy+1
    //         must NOT falsely return reached_surface:true at step 0!
    {
      const m = new Map();
      m.set("0,71,0", { name: "stone", boundingBox: "block" });
      for (const [dx, dz] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ]) {
        m.set(`${dx},72,${dz}`, { name: "stone", boundingBox: "block" });
        m.set(`${dx},73,${dz}`, { name: "lava", boundingBox: "empty" });
      }
      const b = makeMockBot({ pos: vec3(0.5, 72, 0.5), items: [{ name: "stone_pickaxe", count: 1 }], blocks: m });
      b.dig = async () => {};
      const run = makeRuntime(b);
      try {
        const res = await executeStructuredMine(run.rt, b, { mode: "staircase", targetY: 85, maxSteps: 4 });
        assert.equal(res.reached_surface, false, "lava-ringed skylight pit must NOT count as emerged surface");
        assert.equal(res.ok, false);
        assert.equal(res.reason, "unsafe_mining_direction");
      } finally {
        run.rt.stop();
      }
    }
  }

  // 2. Omitted target_y at Y=10 stays downward (backward-compatible, does NOT dig upward!)
  const deepBot = makeMockBot({
    pos: vec3(0.5, 10, 0.5),
    items: [{ name: "iron_pickaxe", count: 1 }],
    blocks: new Map([
      ["1,8,0", { name: "stone", boundingBox: "block" }],
      ["1,9,0", { name: "stone", boundingBox: "block" }],
      ["1,10,0", { name: "stone", boundingBox: "block" }],
      ["1,11,0", { name: "stone", boundingBox: "block" }],
    ]),
  });
  deepBot.dig = async () => {};
  const deepRun = makeRuntime(deepBot);
  try {
    const downRes = await executeStructuredMine(deepRun.rt, deepBot, {
      mode: "staircase",
      targetY: null,
      maxSteps: 4,
    });
    assert.equal(downRes.ok, true);
    assert.equal(downRes.direction, "down");
    assert.equal(downRes.steps_completed, 0, "already <= default targetY=16 -> stops without digging up");
    assert.equal(downRes.reached_target_y, true);
  } finally {
    deepRun.rt.stop();
  }
});

test("P1-2: collectNearbyEntities emits compact spatial tags matching shared L0<->L2 contract", () => {
  const blocks = new Map();
  // 2-high solid wall at x=4, y=64..65, z=0
  blocks.set("4,64,0", { name: "stone", boundingBox: "block" });
  blocks.set("4,65,0", { name: "stone", boundingBox: "block" });
  // Solid floor slab at y=62 separating bot from mob below at y=60
  for (let x = -2; x <= 10; x += 1) {
    blocks.set(`${x},62,-8`, { name: "stone", boundingBox: "block" });
    blocks.set(`${x},62,-4`, { name: "stone", boundingBox: "block" });
    blocks.set(`${x},62,0`, { name: "stone", boundingBox: "block" });
  }
  const bot = makeMockBot({
    pos: vec3(0.5, 64, 0.5),
    blocks,
    entities: {
      e1: { id: 1, name: "creeper", position: vec3(0.5, 64, 6.5) }, // 6m open -> creeper(6m)
      e2: { id: 2, name: "enderman", position: vec3(-7.5, 64, 0.5), isScreaming: false }, // 8m neutral -> enderman(neutral,8m)
      e3: { id: 3, name: "creeper", position: vec3(9.5, 64, 0.5) }, // 9m behind x=4 wall -> creeper(9m,blocked)
      e4: { id: 4, name: "creeper", position: vec3(8.5, 60, 0.5) }, // dist=8.94->9m, dy=-4, behind floor -> creeper(9m,down-4,blocked)
      e5: { id: 5, name: "creeper", position: vec3(0.5, 67, 11.1) }, // dist=11.02->11m, dy=+3, open -> creeper(11m,up+3)
      e6: { id: 6, name: "zombie", position: vec3(0.5, 64, 18.5) }, // 6th closest -> trimmed by max 5
    },
  });
  const { rt } = makeRuntime(bot);
  try {
    const labels = collectNearbyEntities(rt, bot);
    assert.deepEqual(labels, [
      "creeper(6m)",
      "enderman(neutral,8m)",
      "creeper(9m,down-4,blocked)",
      "creeper(9m,blocked)",
      "creeper(11m,up+3)",
    ]);

    // Missing entity position keeps plain/neutral format without distance tag
    const noPosBot = makeMockBot({
      pos: vec3(0.5, 64, 0.5),
      entities: {
        a: { id: 20, name: "enderman", isScreaming: false },
        b: { id: 21, name: "zombie" },
      },
    });
    const noPosLabels = collectNearbyEntities(rt, noPosBot);
    assert.deepEqual(noPosLabels, ["enderman(neutral)", "zombie"]);
  } finally {
    rt.stop();
  }
});

test("P2: acquire torch smelts charcoal from overworld logs (with nearby or craftable furnace, ignoring smoker/nether stems) + Tier-1 Sim end-to-end", async () => {
  // 1. Real Tier-1 Sim (real minecraft-data 26.1 recipes + furnace smelting):
  //    Underground/no-coal scenario with oak_log:3 + cobblestone:8 (NO furnace, NO crafting_table, NO coal, NO trees!)
  {
    const harness = new SimWorldHarness({
      preset: "flat_plains",
      botPos: [0.5, 64, 0.5],
      items: [
        { name: "oak_log", count: 3 },
        { name: "cobblestone", count: 8 },
      ],
    });
    const runtime = new McRuntime({
      config: makeConfig(),
      createBotFn: harness.createBotFactory({ autoSpawn: true }),
      nowFn: () => harness.clock.nowMs,
      ...FAST_RUNTIME_TIMINGS,
    });
    runtime.start();
    runtime.connectBot();
    await new Promise((r) => setImmediate(r));
    try {
      const res = await runtime.dispatchGoal({
        action_type: "acquire",
        item_name: "torch",
        count: 4,
      });
      assert.equal(res.ok, true, `expected acquire torch via charcoal+crafted furnace to succeed, got ${JSON.stringify(res)}`);
      assert.ok(res.owned_count >= 4, `expected >= 4 torches, got ${res.owned_count}`);
      assert.ok(
        res.steps_completed.some((s) => s.startsWith("smelt:charcoal")),
        `expected charcoal smelt step, got ${JSON.stringify(res.steps_completed)}`,
      );
      assert.equal(harness.invariants.hasErrors(), false, JSON.stringify(harness.invariants.summary()));
    } finally {
      runtime.stop();
    }
  }

  // 2. Real Tier-1 Sim: just 2 oak_log + existing nearby furnace (no coal, no planks, no sticks, no trees!)
  //    smelting converts 1 spare log -> 4 planks (uses 1 as fuel, keeps 3 -> sticks) and smelts 1 log -> charcoal -> 4 torches!
  {
    const harness = new SimWorldHarness({
      preset: "flat_plains",
      botPos: [0.5, 64, 0.5],
      blocks: [{ x: 2, y: 64, z: 0, name: "furnace" }],
      items: [{ name: "oak_log", count: 2 }],
    });
    const runtime = new McRuntime({
      config: makeConfig(),
      createBotFn: harness.createBotFactory({ autoSpawn: true }),
      nowFn: () => harness.clock.nowMs,
      ...FAST_RUNTIME_TIMINGS,
    });
    runtime.start();
    runtime.connectBot();
    await new Promise((r) => setImmediate(r));
    try {
      const res = await runtime.dispatchGoal({
        action_type: "acquire",
        item_name: "torch",
        count: 4,
      });
      assert.equal(res.ok, true, `expected 2-log + nearby furnace torch acquire to succeed, got ${JSON.stringify(res)}`);
      assert.ok(res.owned_count >= 4);
      assert.equal(harness.invariants.hasErrors(), false, JSON.stringify(harness.invariants.summary()));
    } finally {
      runtime.stop();
    }
  }

  // 3. Real Tier-1 Sim: 1 oak_log + 3 oak_planks + crimson_stem:6 + nearby smoker (cannot smelt wood!) + cobblestone:8
  //    Must NOT pick crimson_stem (unsmeltable), must NOT rely on smoker (crafts real furnace instead!), and succeeds with 0 trees!
  {
    const harness = new SimWorldHarness({
      preset: "flat_plains",
      botPos: [0.5, 64, 0.5],
      blocks: [
        { x: 2, y: 64, z: 0, name: "smoker" },
        { x: -2, y: 64, z: 0, name: "crafting_table" },
      ],
      items: [
        { name: "crimson_stem", count: 6 },
        { name: "oak_log", count: 1 },
        { name: "oak_planks", count: 3 },
        { name: "cobblestone", count: 8 },
      ],
    });
    const runtime = new McRuntime({
      config: makeConfig(),
      createBotFn: harness.createBotFactory({ autoSpawn: true }),
      nowFn: () => harness.clock.nowMs,
      ...FAST_RUNTIME_TIMINGS,
    });
    runtime.start();
    runtime.connectBot();
    await new Promise((r) => setImmediate(r));
    try {
      const res = await runtime.dispatchGoal({
        action_type: "acquire",
        item_name: "torch",
        count: 4,
      });
      assert.equal(
        res.ok,
        true,
        `expected torch acquire ignoring smoker/crimson_stem to succeed, got ${JSON.stringify(res)}`,
      );
      assert.ok(res.owned_count >= 4);
      assert.equal(res.placed_furnace, true, "must craft/place real furnace instead of smoker");
      assert.equal(harness.invariants.hasErrors(), false, JSON.stringify(harness.invariants.summary()));
    } finally {
      runtime.stop();
    }
  }
});

test("V3: a stalled creeper retreat changes heading without constantly restarting pathfinding", async () => {
  const bot = makeMockBot({
    pos: vec3(0, 64, 0),
    entities: { c1: { id: 1, name: "creeper", type: "mob", position: vec3(4, 64, 0) } },
  });
  for (let x = -15; x <= 15; x++) {
    for (let z = -15; z <= 15; z++) bot._blocks.set(`${x},63,${z}`, { name: "grass_block" });
  }
  const { rt } = makeRuntime(bot);
  const targets = [];
  bot.pathfinder.setGoal = goal => { if (goal) targets.push([goal.x, goal.z]); };
  try {
    for (const now of [1000, 1200, 1600]) await runSurvivalDefenseStep(rt, bot, now);
    assert.equal(targets.length, 1);
    await runSurvivalDefenseStep(rt, bot, 1850);
    assert.equal(targets.length, 2);
    assert.notDeepEqual(targets[1], targets[0]);
    assert.ok(targets.every(([x]) => x <= 0), "never rotate through the creeper");
    bot.entities.c1.position = vec3(-4, 64, 0);
    await runSurvivalDefenseStep(rt, bot, 1900);
    assert.ok(targets.at(-1)[0] > 0, "a threat ahead invalidates the old retreat immediately");
  } finally {
    rt.stop();
  }
});
