import test from "node:test";
import assert from "node:assert/strict";
import EventEmitter from "node:events";
import vec3 from "vec3";

import { McRuntime } from "../src/behaviors.mjs";
import { loadConfig } from "../src/protocol.mjs";
import { CRAFTING_TABLE_SEARCH_RADIUS } from "../src/crafting.mjs";
import { FURNACE_SEARCH_RADIUS } from "../src/smelting.mjs";
import {
  AERIAL_EVADE_RADIUS,
  PHANTOM_SHIELD_RADIUS,
  createCombatState,
  findCriticalGoalInterruptThreat,
  updateEvadeShieldDefense,
} from "../src/combat.mjs";
import { executeEvadeModeSwitch, findEvadeThreats } from "../src/defense.mjs";
import { findSafePlacementSpots, placeInventoryItemSafely } from "../src/block_rules.mjs";
import {
  CHEST_SEARCH_RADIUS,
  MAX_HUNT_COUNT,
  createShelterState,
  executeChestAction,
  executeFarmAction,
  executeHuntAction,
  executeShelterAction,
  executeSleepAction,
  selectAutoDepositCandidates,
} from "../src/world_actions.mjs";

function makeConfig(overrides = {}) {
  return loadConfig({
    MC_BRIDGE_TOKEN: "test-token-for-phase2-fixes-12345678",
    MC_ENABLED: "true",
    MC_HOST: "127.0.0.1",
    MC_PORT: "25565",
    MC_USERNAME: "HakimiBot",
    MC_ALLOWED_PLAYERS: "BOISER",
    MC_ALLOW_CHAT: "true",
    ...overrides,
  });
}

function makeBot({
  pos = vec3(0, 64, 0),
  items = [],
  blocks = new Map(),
  entities = {},
  health = 20,
  food = 20,
  timeOfDay = 14000,
  isRaining = false,
  thunderState = 0,
  defaultGround = "stone",
} = {}) {
  const bot = new EventEmitter();
  bot.username = "HakimiBot";
  bot.health = health;
  bot.food = food;
  bot.game = { dimension: "overworld", gameMode: "survival" };
  bot.time = { timeOfDay };
  bot.isRaining = isRaining;
  bot.thunderState = thunderState;
  bot.isSleeping = false;
  bot.entity = {
    id: 0,
    position: pos.clone ? pos.clone() : vec3(pos.x, pos.y, pos.z),
    yaw: 0,
    pitch: 0,
    onGround: true,
    isInWater: false,
  };
  bot.entities = { 0: bot.entity, ...entities };
  bot.players = {};
  bot.heldItem = items[0] ?? null;
  bot.inventory = {
    items: () => items.slice(),
    emptySlotCount: () => Math.max(0, 36 - items.length),
    slots: new Array(46).fill(null),
  };
  bot._placed = [];
  bot._dug = [];
  bot._tossed = [];
  bot._controls = [];
  bot._equipped = [];

  bot.equip = async (item, dest) => {
    bot._equipped.push({ name: item.name, dest });
    if (dest === "hand") bot.heldItem = item;
  };
  bot.setControlState = (ctrl, val) => {
    bot._controls.push({ ctrl, val });
  };
  bot.clearControlStates = () => {
    bot._controls.push({ ctrl: "ALL", val: false });
  };
  bot.look = async (yaw, pitch) => {
    bot.entity.yaw = yaw;
    bot.entity.pitch = pitch;
  };
  bot.lookAt = async (pt) => {
    const dx = pt.x - bot.entity.position.x;
    const dz = pt.z - bot.entity.position.z;
    bot.entity.yaw = Math.atan2(-dx, -dz);
  };
  bot.toss = async (type, metadata, count) => {
    bot._tossed.push({ type, metadata, count });
    const idx = items.findIndex((it) => it.type === type);
    if (idx >= 0) {
      items[idx].count -= count;
      if (items[idx].count <= 0) items.splice(idx, 1);
    }
  };
  bot.blockAt = (p) => {
    const x = Math.floor(p.x);
    const y = Math.floor(p.y);
    const z = Math.floor(p.z);
    const key = `${x},${y},${z}`;
    if (blocks.has(key)) return blocks.get(key);
    if (y <= 63 && defaultGround) {
      return { name: defaultGround, position: vec3(x, y, z), boundingBox: "block" };
    }
    return { name: "air", position: vec3(x, y, z), boundingBox: "empty" };
  };
  bot.findBlocks = ({ matching, point, maxDistance = 16, count = 48 }) => {
    const origin = point || bot.entity.position;
    const matches = [];
    for (const blk of blocks.values()) {
      if (!matching(blk)) continue;
      const dist = Math.hypot(
        (blk.position.x ?? 0) - origin.x,
        (blk.position.y ?? 0) - origin.y,
        (blk.position.z ?? 0) - origin.z,
      );
      if (dist <= maxDistance) {
        matches.push({ pos: blk.position, dist });
      }
    }
    matches.sort((a, b) => a.dist - b.dist);
    return matches.slice(0, count).map((m) => m.pos);
  };
  bot.dig = async (blk) => {
    const bx = Math.floor(blk.position.x);
    const by = Math.floor(blk.position.y);
    const bz = Math.floor(blk.position.z);
    bot._dug.push({ name: blk.name, pos: [bx, by, bz] });
    const key = `${bx},${by},${bz}`;
    if (by <= 63) blocks.set(key, { name: "air", boundingBox: "empty", position: blk.position });
    else blocks.delete(key);
    // Simulate gravity when digging directly underfoot in shelter shaft tests
    if (
      bot.entity?.position &&
      Math.floor(bot.entity.position.x) === bx &&
      Math.floor(bot.entity.position.z) === bz &&
      by === Math.floor(bot.entity.position.y) - 1
    ) {
      bot.entity.position = vec3(bot.entity.position.x, by, bot.entity.position.z);
    }
  };
  bot.placeBlock = async (refBlock, faceVec) => {
    const px = Math.floor(refBlock.position.x + faceVec.x);
    const py = Math.floor(refBlock.position.y + faceVec.y);
    const pz = Math.floor(refBlock.position.z + faceVec.z);
    const name = bot.heldItem?.name || "block";
    bot._placed.push({ name, pos: [px, py, pz] });
    const placed = name === "wheat_seeds" && refBlock.name === "farmland" ? "wheat" : name;
    blocks.set(`${px},${py},${pz}`, { name: placed, position: vec3(px, py, pz), boundingBox: "block" });
  };
  bot.pathfinder = {
    setMovements: () => {},
    setGoal: () => {},
    stop: () => {},
    isMoving: () => false,
    goto: async () => {},
  };
  return bot;
}

test("Phase 2.1: bed placement preserves yaw via _placeBlockWithOptions(forceLook:'ignore'), checks headroom, and clears head foliage", async () => {
  // 1. Real Mineflayer exposes _placeBlockWithOptions; placeInventoryItemSafely must pass forceLook:'ignore'
  const blocks = new Map([
    ["2,64,0", { name: "stone", position: vec3(2, 64, 0), boundingBox: "block" }],
    ["1,64,-1", { name: "stone", position: vec3(1, 64, -1), boundingBox: "block" }],
    ["-1,64,0", { name: "stone", position: vec3(-1, 64, 0), boundingBox: "block" }],
    ["0,64,1", { name: "stone", position: vec3(0, 64, 1), boundingBox: "block" }],
    ["0,64,-1", { name: "stone", position: vec3(0, 64, -1), boundingBox: "block" }],
  ]);
  const bot = makeBot({
    pos: vec3(0, 64, 0),
    items: [{ name: "brown_bed", type: 355, count: 1 }],
    blocks,
  });
  let placedWithOpts = null;
  let yawAtPlace = null;
  bot._placeBlockWithOptions = async (ref, face, opts) => {
    placedWithOpts = opts;
    yawAtPlace = bot.entity.yaw;
    await bot.placeBlock(ref, face);
  };
  // If placeBlock were called directly, it would clobber yaw via lookAt!
  const origPlace = bot.placeBlock.bind(bot);
  bot.placeBlock = async (ref, face) => {
    await origPlace(ref, face);
  };

  const placed = await placeInventoryItemSafely(bot, { name: "brown_bed", type: 355, count: 1 }, { requireDouble: true });
  assert.equal(placed.ok, true);
  assert.equal(placedWithOpts?.forceLook, "ignore");
  assert.equal(placedWithOpts?.swingArm, "right");
  // South (+Z) is only open head direction -> atan2(0, -1) = Math.PI
  assert.ok(Math.abs(Math.abs(yawAtPlace) - Math.PI) < 0.01);

  // 2. Headroom check skips low-ceiling bed spot (ty+1 blocked by stone)
  const lowCeilBlocks = new Map([
    ["1,65,0", { name: "stone", position: vec3(1, 65, 0), boundingBox: "block" }],
  ]);
  const ceilBot = makeBot({ pos: vec3(0, 64, 0), blocks: lowCeilBlocks });
  const spots = findSafePlacementSpots(ceilBot, { requireDouble: true });
  assert.equal(
    spots.some((s) => s.pos[0] === 1 && s.pos[1] === 64 && s.pos[2] === 0),
    false,
    "bed placement must reject spots with solid ceiling at ty+1",
  );

  // 3. Clears leaf_litter on BOTH foot and head positions on firstErr retry
  const foliageBlocks = new Map([
    ["1,64,0", { name: "leaf_litter", position: vec3(1, 64, 0), boundingBox: "empty" }],
    ["2,64,0", { name: "short_grass", position: vec3(2, 64, 0), boundingBox: "empty" }],
    ["-1,64,0", { name: "stone", position: vec3(-1, 64, 0), boundingBox: "block" }],
    ["0,64,1", { name: "stone", position: vec3(0, 64, 1), boundingBox: "block" }],
    ["0,64,-1", { name: "stone", position: vec3(0, 64, -1), boundingBox: "block" }],
    ["1,64,1", { name: "stone", position: vec3(1, 64, 1), boundingBox: "block" }],
    ["1,64,-1", { name: "stone", position: vec3(1, 64, -1), boundingBox: "block" }],
  ]);
  const folBot = makeBot({
    pos: vec3(0, 64, 0),
    items: [{ name: "brown_bed", type: 355, count: 1 }],
    blocks: foliageBlocks,
  });
  let placeTries = 0;
  const origFolPlace = folBot.placeBlock.bind(folBot);
  folBot.placeBlock = async (ref, face) => {
    placeTries += 1;
    if (placeTries === 1) throw new Error("block obstructed by foliage");
    await origFolPlace(ref, face);
  };
  const folRes = await placeInventoryItemSafely(
    folBot,
    { name: "brown_bed", type: 355, count: 1 },
    { requireDouble: true },
  );
  assert.equal(folRes.ok, true);
  const dugNames = folBot._dug.map((d) => d.name);
  assert.ok(dugNames.includes("leaf_litter"));
  assert.ok(dugNames.includes("short_grass"));
});

test("Phase 2.2: sleep pre-checks, control clearing, retry on cant_click/timeout, error detail mapping, stale isSleeping recovery, and auto-reclaim", async () => {
  // 1. Daytime pre-check refuses BEFORE placing inventory bed
  const dayBot = makeBot({
    items: [{ name: "brown_bed", type: 355, count: 1 }],
    timeOfDay: 4000,
  });
  dayBot.sleep = async () => {};
  const dayRes = await executeSleepAction(dayBot, {});
  assert.equal(dayRes.ok, false);
  assert.equal(dayRes.reason, "not_night_or_thunder");
  assert.equal(dayRes.sleep_error_detail, "not_night_yet");
  assert.equal(dayRes.placed_bed, false);
  assert.equal(dayBot._placed.length, 0);

  // Thunderstorm allows daytime sleep!
  dayBot.isRaining = true;
  dayBot.thunderState = 1;
  const thunderRes = await executeSleepAction(dayBot, {}, { bedSyncTimeoutMs: 20, bedSyncPollMs: 10 });
  assert.equal(thunderRes.ok, true);
  assert.equal(thunderRes.placed_bed, true);

  // 2. Monster-box pre-check refuses BEFORE placing inventory bed
  const monsterBot = makeBot({
    items: [{ name: "brown_bed", type: 355, count: 1 }],
    timeOfDay: 15000,
    entities: {
      10: { id: 10, name: "zombie", position: vec3(6, 64, 0) },
    },
  });
  monsterBot.sleep = async () => {};
  const monRes = await executeSleepAction(monsterBot, {});
  assert.equal(monRes.ok, false);
  assert.equal(monRes.reason, "monsters_nearby");
  assert.equal(monRes.sleep_error_detail, "monsters_nearby");
  assert.equal(monRes.placed_bed, false);
  assert.equal(monsterBot._placed.length, 0);

  // 3. inShelter pre-check refuses BEFORE placing inventory bed
  const shelterSleepBot = makeBot({
    items: [{ name: "brown_bed", type: 355, count: 1 }],
    timeOfDay: 15000,
  });
  shelterSleepBot.sleep = async () => {};
  const shRes = await executeSleepAction(shelterSleepBot, {}, { inShelter: true });
  assert.equal(shRes.ok, false);
  assert.equal(shRes.reason, "in_shelter_too_cramped");
  assert.equal(shRes.sleep_error_detail, "in_shelter_too_cramped");
  assert.equal(shelterSleepBot._placed.length, 0);

  // 4. Stale bot.isSleeping=true far from bed is reset automatically, and retry recovers from cant click / timeout
  const retryBlocks = new Map([
    ["5,64,0", { name: "brown_bed", position: vec3(5, 64, 0), boundingBox: "block" }],
    ["6,64,0", { name: "brown_bed", position: vec3(6, 64, 0), boundingBox: "block" }],
  ]);
  const retryBot = makeBot({ pos: vec3(0, 64, 0), blocks: retryBlocks, timeOfDay: 15000 });
  retryBot.isSleeping = true; // stale flag from prior death while sleeping!
  let sleepCalls = 0;
  const clickedXs = [];
  retryBot.sleep = async (blk) => {
    sleepCalls += 1;
    clickedXs.push(blk.position.x);
    if (sleepCalls === 1) throw new Error("cant click the bed");
    if (sleepCalls === 2) throw new Error("bot is not sleeping");
  };
  const retryRes = await executeSleepAction(retryBot, {}, { gotoGoal: async () => {} });
  assert.equal(retryRes.ok, true);
  assert.equal(retryBot.isSleeping, false);
  assert.equal(sleepCalls, 3);
  assert.ok(clickedXs.includes(6), "retry should try clicking the adjacent bed half (headPos)");
  assert.ok(retryBot._controls.some((c) => c.ctrl === "ALL" && c.val === false));

  // 5. Auto-reclaim newly placed bed when sleep fails safely -> bed_reclaimed: true & detail mapped
  const reclaimBlocks = new Map();
  const reclaimBot = makeBot({
    items: [{ name: "brown_bed", type: 355, count: 1 }],
    blocks: reclaimBlocks,
    timeOfDay: 15000,
  });
  const origRPlace = reclaimBot.placeBlock.bind(reclaimBot);
  reclaimBot.placeBlock = async (ref, face) => {
    await origRPlace(ref, face);
    const px = Math.floor(ref.position.x + face.x);
    const py = Math.floor(ref.position.y + face.y);
    const pz = Math.floor(ref.position.z + face.z);
    reclaimBlocks.set(`${px + 1},${py},${pz}`, { name: "brown_bed", position: vec3(px + 1, py, pz), boundingBox: "block" });
  };
  reclaimBot.sleep = async () => {
    throw new Error("bot is not sleeping");
  };
  const reclaimedPositions = [];
  const reclaimRes = await executeSleepAction(
    reclaimBot,
    {},
    {
      gotoGoal: async () => {},
      bedSyncTimeoutMs: 20,
      bedSyncPollMs: 10,
      onReclaimedPos: (p) => reclaimedPositions.push(p),
    },
  );
  assert.equal(reclaimRes.ok, false);
  assert.equal(reclaimRes.reason, "sleep_timeout");
  assert.equal(reclaimRes.sleep_error_detail, "sleep_timeout");
  assert.equal(reclaimRes.placed_bed, true);
  assert.equal(reclaimRes.bed_reclaimed, true);
  assert.equal(reclaimBot._dug.length, 1);
  assert.ok(reclaimedPositions.length >= 1);

  // 6. When immediate danger blocks reclaim, honestly returns placed_bed:true, bed_reclaimed:false, bed_pos
  const dangerBlocks = new Map();
  const dangerBot = makeBot({
    items: [{ name: "brown_bed", type: 355, count: 1 }],
    blocks: dangerBlocks,
    timeOfDay: 15000,
  });
  dangerBot.sleep = async () => {
    // Hostile arrives right as sleep fails
    dangerBot.entities[99] = { id: 99, name: "skeleton", position: vec3(3, 64, 0) };
    throw new Error("cant click the bed");
  };
  const dangerRes = await executeSleepAction(
    dangerBot,
    {},
    { gotoGoal: async () => {}, bedSyncTimeoutMs: 20, bedSyncPollMs: 10 },
  );
  assert.equal(dangerRes.ok, false);
  assert.equal(dangerRes.reason, "cant_click_bed");
  assert.equal(dangerRes.sleep_error_detail, "cant_click_bed");
  assert.equal(dangerRes.placed_bed, true);
  assert.equal(dangerRes.bed_reclaimed, false);
  assert.ok(Array.isArray(dangerRes.bed_pos) && dangerRes.bed_pos.length === 3);
  assert.equal(dangerBot._dug.length, 0);
});

test("Phase 2.3: lifecycle resets bot.isSleeping on death/respawn, two-pass nearby_resources prioritizes beds/stations/ores, snapshot exposes is_sleeping & nearby_bed_pos", async () => {
  const blocks = new Map();
  // Flood 65 closer stone blocks around bot (distance 1..4)
  for (let x = -3; x <= 3; x += 1) {
    for (let z = -3; z <= 3; z += 1) {
      blocks.set(`${x},62,${z}`, { name: "stone", position: vec3(x, 62, z), boundingBox: "block" });
    }
  }
  for (let x = -2; x <= 2; x += 1) {
    for (let z = -2; z <= 2; z += 1) {
      blocks.set(`${x},61,${z}`, { name: "deepslate", position: vec3(x, 61, z), boundingBox: "block" });
    }
  }
  // Place bed, crafting_table, iron_ore further out at distance 8..10
  blocks.set("8,64,0", { name: "brown_bed", position: vec3(8, 64, 0), boundingBox: "block" });
  blocks.set("9,64,0", { name: "crafting_table", position: vec3(9, 64, 0), boundingBox: "block" });
  blocks.set("10,64,0", { name: "iron_ore", position: vec3(10, 64, 0), boundingBox: "block" });

  const bot = makeBot({ pos: vec3(0, 64, 0), blocks });
  bot.isSleeping = true;
  const rt = new McRuntime({
    config: makeConfig(),
    createBotFn: () => bot,
    snapshotIntervalMs: 60_000,
    survivalTickMs: 60_000,
    companionTickMs: 60_000,
  });
  try {
    rt.connectBot();
    bot.emit("spawn");
    const snap1 = rt.getSnapshot();
    assert.equal(snap1.is_sleeping, true);
    assert.deepEqual(snap1.nearby_bed_pos, [8, 64, 0]);
    assert.ok(snap1.nearby_resources.includes("brown_bed"), `expected brown_bed in ${JSON.stringify(snap1.nearby_resources)}`);
    assert.ok(snap1.nearby_resources.includes("crafting_table"));
    assert.ok(snap1.nearby_resources.includes("iron_ore"));

    // Death resets stale Mineflayer bot.isSleeping = false
    bot.emit("death");
    assert.equal(bot.isSleeping, false);
    assert.equal(rt.getSnapshot().is_sleeping, false);

    // Respawn also resets stale bot.isSleeping = false
    bot.isSleeping = true;
    bot.emit("respawn");
    assert.equal(bot.isSleeping, false);
    assert.equal(rt.getSnapshot().is_sleeping, false);
  } finally {
    rt.stop();
  }
});

test("Phase 2.4: shelter expanded terrain, water escape, slope wall patch, above-ground phantom bunker fallback, and dawn creeper deferral", async () => {
  // 1. Expanded diggable terrain (gravel + tuff + coal_ore) enters underground shaft cleanly
  const gravelBlocks = new Map();
  for (let x = -2; x <= 2; x += 1) {
    for (let z = -2; z <= 2; z += 1) {
      gravelBlocks.set(`${x},63,${z}`, { name: "gravel", position: vec3(x, 63, z), boundingBox: "block" });
      gravelBlocks.set(`${x},62,${z}`, { name: "tuff", position: vec3(x, 62, z), boundingBox: "block" });
      gravelBlocks.set(`${x},61,${z}`, { name: "coal_ore", position: vec3(x, 61, z), boundingBox: "block" });
      gravelBlocks.set(`${x},60,${z}`, { name: "stone", position: vec3(x, 60, z), boundingBox: "block" });
    }
  }
  const gravelBot = makeBot({
    pos: vec3(0, 64, 0),
    items: [
      { name: "dirt", type: 3, count: 6 },
      { name: "stone_pickaxe", type: 274, count: 1 },
    ],
    blocks: gravelBlocks,
  });
  const gravelRes = await executeShelterAction(
    gravelBot,
    { mode: "enter" },
    { settleTimeoutMs: 20, settlePollMs: 0 },
  );
  assert.equal(gravelRes.ok, true, JSON.stringify(gravelRes));
  assert.equal(gravelRes.sheltered, true);

  // 1b. Slope shallow-shaft (2-deep) patches 1 open cardinal head-level wall at sy-1 instead of failing!
  const slopeBlocks = new Map();
  for (let x = -2; x <= 2; x += 1) {
    for (let z = -2; z <= 2; z += 1) {
      slopeBlocks.set(`${x},63,${z}`, { name: "dirt", position: vec3(x, 63, z), boundingBox: "block" });
      slopeBlocks.set(`${x},62,${z}`, { name: "dirt", position: vec3(x, 62, z), boundingBox: "block" });
      slopeBlocks.set(`${x},61,${z}`, { name: "bedrock", position: vec3(x, 61, z), boundingBox: "block" });
    }
  }
  // Open head-level slope drop on +X at (1, 63, 0), with solid support below at (1, 62, 0)
  slopeBlocks.set("1,63,0", { name: "air", position: vec3(1, 63, 0), boundingBox: "empty" });
  const slopeBot = makeBot({
    pos: vec3(0, 64, 0),
    items: [{ name: "dirt", type: 3, count: 6 }],
    blocks: slopeBlocks,
    defaultGround: "bedrock",
  });
  const slopeRes = await executeShelterAction(
    slopeBot,
    { mode: "enter" },
    { settleTimeoutMs: 20, settlePollMs: 0 },
  );
  assert.equal(slopeRes.ok, true, `expected slope shallow-shaft with wall patch to succeed, got ${JSON.stringify(slopeRes)}`);
  assert.equal(slopeRes.shallow, true);
  assert.equal(slopeBlocks.get("1,63,0")?.name, "dirt", "open head-level slope wall must be patched");

  // 2. Water escape: bot standing in water walks to nearby dry spot and builds shelter
  const waterBlocks = new Map();
  for (let x = -3; x <= 5; x += 1) {
    for (let z = -3; z <= 3; z += 1) {
      for (let y = 60; y <= 63; y += 1) {
        waterBlocks.set(`${x},${y},${z}`, { name: "dirt", position: vec3(x, y, z), boundingBox: "block" });
      }
    }
  }
  waterBlocks.set("0,64,0", { name: "water", position: vec3(0, 64, 0), boundingBox: "empty" });
  const waterBot = makeBot({
    pos: vec3(0, 64, 0),
    items: [{ name: "dirt", type: 3, count: 6 }],
    blocks: waterBlocks,
  });
  waterBot.entity.isInWater = true;
  const waterRes = await executeShelterAction(
    waterBot,
    { mode: "enter" },
    {
      settleTimeoutMs: 20,
      settlePollMs: 0,
      gotoGoal: async (goal) => {
        waterBot.entity.position = vec3(goal.x, goal.y, goal.z);
        waterBot.entity.isInWater = false;
      },
    },
  );
  assert.equal(waterRes.ok, true, `expected dry-land escape shelter to succeed, got ${JSON.stringify(waterRes)}`);
  assert.equal(waterRes.sheltered, true);

  // 3. Above-ground emergency phantom roof/bunker fallback when ground is un-diggable bedrock!
  const bedrockBlocks = new Map();
  for (let x = -2; x <= 2; x += 1) {
    for (let z = -2; z <= 2; z += 1) {
      bedrockBlocks.set(`${x},63,${z}`, { name: "bedrock", position: vec3(x, 63, z), boundingBox: "block" });
    }
  }
  const bunkerBot = makeBot({
    pos: vec3(0, 64, 0),
    items: [{ name: "dirt", type: 3, count: 12 }],
    blocks: bedrockBlocks,
    defaultGround: "bedrock",
  });
  const bunkerState = createShelterState();
  const bunkerEnter = await executeShelterAction(
    bunkerBot,
    { mode: "enter" },
    { shelterState: bunkerState, settleTimeoutMs: 20, settlePollMs: 0 },
  );
  assert.equal(bunkerEnter.ok, true, `expected above-ground phantom bunker on bedrock, got ${JSON.stringify(bunkerEnter)}`);
  assert.equal(bunkerEnter.above_ground, true);
  assert.deepEqual(bunkerEnter.cap_pos, [0, 66, 0]);
  assert.equal(bunkerState.active, true);
  assert.equal(bunkerState.aboveGround, true);
  assert.equal(bedrockBlocks.get("0,66,0")?.name, "dirt", "overhead phantom roof must exist at by+2");

  const bunkerExit = await executeShelterAction(
    bunkerBot,
    { mode: "exit" },
    { shelterState: bunkerState, settleTimeoutMs: 20, settlePollMs: 0 },
  );
  assert.equal(bunkerExit.ok, true);
  assert.equal(bunkerExit.sheltered, false);
  assert.equal(bunkerState.active, false);
  assert.equal(bedrockBlocks.has("0,66,0"), false);

  // 4. Dawn auto-exit defers when a creeper is camped directly above the shelter cap!
  const dawnBlocks = new Map();
  for (let x = -2; x <= 2; x += 1) {
    for (let z = -2; z <= 2; z += 1) {
      for (let y = 60; y <= 63; y += 1) {
        dawnBlocks.set(`${x},${y},${z}`, { name: "dirt", position: vec3(x, y, z), boundingBox: "block" });
      }
    }
  }
  // Hollow out the 1x1x2 shelter interior (0,61,0) & (0,62,0), leaving cap at (0,63,0)
  dawnBlocks.set("0,61,0", { name: "air", position: vec3(0, 61, 0), boundingBox: "empty" });
  dawnBlocks.set("0,62,0", { name: "air", position: vec3(0, 62, 0), boundingBox: "empty" });
  const dawnBot = makeBot({
    pos: vec3(0, 61, 0),
    items: [{ name: "dirt", type: 3, count: 6 }],
    blocks: dawnBlocks,
    timeOfDay: 1000, // day!
    entities: {
      77: { id: 77, name: "creeper", position: vec3(0, 64, 0) }, // camped right on top of cap!
    },
  });
  dawnBot.pathfinder.goto = async (goal) => {
    dawnBot.entity.position = vec3(goal.x, 64, goal.z);
  };
  const dawnRt = new McRuntime({
    config: makeConfig(),
    createBotFn: () => dawnBot,
    snapshotIntervalMs: 60_000,
    survivalTickMs: 60_000,
    companionTickMs: 60_000,
  });
  try {
    dawnRt.connectBot();
    dawnBot.emit("spawn");
    dawnRt._shelterState.active = true;
    dawnRt._shelterState.capPos = [0, 63, 0];
    dawnRt._shelterState.holePos = [0, 61, 0];
    dawnRt._shelterState.surfaceY = 64;
    await dawnRt._survivalTick();
    assert.equal(dawnRt._shelterState.active, true, "must NOT unseal shelter at dawn with creeper on cap!");
    assert.equal(dawnBot._dug.length, 0);

    const forcedExit = await dawnRt.dispatchGoal({ action_type: "shelter", mode: "exit" });
    assert.equal(forcedExit.reason, "shelter_exit_unsafe");
    assert.equal(forcedExit.outcome, "blocked");
    assert.equal(dawnRt._shelterState.active, true);
    assert.equal(dawnBot._dug.length, 0);

    // Once creeper moves away, dawn auto-exit safely unseals and exits
    delete dawnBot.entities[77];
    await dawnRt._survivalTick();
    assert.equal(dawnRt._shelterState.active, false, "must auto-exit shelter at dawn once creeper leaves");
    assert.ok(dawnBot._dug.length >= 1);
  } finally {
    dawnRt.stop();
  }
});

test("Phase 2.5: phantom aerial threat detected at 20m, interrupts sky-exposed goals, triggers evade, and keeps shield raised on close dive", async () => {
  assert.equal(AERIAL_EVADE_RADIUS, 20);
  assert.equal(PHANTOM_SHIELD_RADIUS, 14);

  // 1. Overhead phantom at 16m (dy = +14) in open sky
  const phantom = { id: 50, name: "phantom", position: vec3(4, 78, 4) };
  const bot = makeBot({
    pos: vec3(0, 64, 0),
    entities: { 50: phantom },
  });
  bot.inventory.slots[45] = { name: "shield", type: 442, count: 1 };
  bot.activateItem = () => {};
  bot.deactivateItem = () => {};

  const rt = new McRuntime({
    config: makeConfig(),
    createBotFn: () => bot,
    snapshotIntervalMs: 60_000,
    survivalTickMs: 60_000,
    companionTickMs: 60_000,
  });
  try {
    rt.connectBot();
    bot.emit("spawn");

    const evadeInfo = findEvadeThreats(rt, bot, 1_000);
    assert.ok(evadeInfo, "overhead phantom at ~15m must be detected by findEvadeThreats");
    assert.equal(evadeInfo.hasAerial, true);
    assert.equal(evadeInfo.nearest.name, "phantom");

    const evadeSwitch = executeEvadeModeSwitch(rt, bot);
    assert.equal(evadeSwitch.ok, true);
    assert.equal(evadeSwitch.threats_nearby, true);

    const interrupt = findCriticalGoalInterruptThreat(bot, { combatState: rt._combatState, nowMs: 1_000 });
    assert.ok(interrupt);
    assert.equal(interrupt.category, "aerial");
    assert.equal(interrupt.name, "phantom");

    // Under solid roof at y=67 -> phantom overhead is occluded and does NOT interrupt indoor goals
    const roofBlocks = new Map([["0,67,0", { name: "stone", position: vec3(0, 67, 0), boundingBox: "block" }]]);
    const indoorBot = makeBot({ pos: vec3(0, 64, 0), blocks: roofBlocks, entities: { 50: phantom } });
    const indoorInterrupt = findCriticalGoalInterruptThreat(indoorBot, { nowMs: 1_000 });
    assert.equal(indoorInterrupt, null, "overhead phantom must be occluded when bot has solid roof");

    // 2. Diving phantom at 3.5m keeps shield RAISED (does NOT abort shield as close melee!)
    const divingPhantom = { id: 51, name: "phantom", position: vec3(2, 66, 2) };
    bot.entities = { 0: bot.entity, 51: divingPhantom };
    const combatState = createCombatState();
    const shieldRes = updateEvadeShieldDefense({
      bot,
      combatState,
      threats: [{ entity: divingPhantom, name: "phantom", dist: 3.5, isAerial: true }],
      nowMs: 2_000,
      lookAtEntityFn: () => {},
    });
    assert.equal(shieldRes.raised, true);
    assert.equal(shieldRes.reason, "aerial_dive_block");
  } finally {
    rt.stop();
  }
});

test("Phase 2.6: farm water-first scan, auto missing_hoe, foliage clearing, and farm_pos", async () => {
  // 1. Water-first scan finds water-adjacent dirt at (10,63,0) despite 60 closer dry dirt blocks
  const blocks = new Map();
  for (let x = -4; x <= 4; x += 1) {
    for (let z = -3; z <= 3; z += 1) {
      blocks.set(`${x},63,${z}`, { name: "dirt", position: vec3(x, 63, z), boundingBox: "block" });
    }
  }
  blocks.set("10,63,0", { name: "water", position: vec3(10, 63, 0), boundingBox: "empty" });
  blocks.set("9,63,0", { name: "grass_block", position: vec3(9, 63, 0), boundingBox: "block" });
  blocks.set("9,64,0", { name: "leaf_litter", position: vec3(9, 64, 0), boundingBox: "empty" });

  const farmBot = makeBot({
    pos: vec3(0, 64, 0),
    items: [
      { name: "stone_hoe", type: 291, count: 1 },
      { name: "wheat_seeds", type: 295, count: 4 },
    ],
    blocks,
    defaultGround: "",
  });
  farmBot.activateBlock = async (blk) => {
    const key = `${Math.floor(blk.position.x)},${Math.floor(blk.position.y)},${Math.floor(blk.position.z)}`;
    blocks.set(key, { name: "farmland", position: blk.position, boundingBox: "block" });
  };

  const farmRes = await executeFarmAction(farmBot, {
    mode: "auto",
    radius: 12,
    maxCount: 1,
    gotoGoal: async (g) => {
      farmBot.entity.position = vec3(g.x - 1, g.y + 1, g.z);
    },
  });
  assert.equal(farmRes.ok, true, JSON.stringify(farmRes));
  assert.equal(farmRes.tilled_count, 1);
  assert.equal(farmRes.planted_count, 1);
  assert.deepEqual(farmRes.farm_pos, [9, 63, 0]);
  assert.ok(farmBot._dug.some((d) => d.name === "leaf_litter"), "must clear leaf_litter before hoeing");

  // 2. auto mode carrying wheat_seeds without a hoe returns missing_hoe instead of nothing_to_farm
  const noHoeBot = makeBot({
    pos: vec3(0, 64, 0),
    items: [{ name: "wheat_seeds", type: 295, count: 8 }],
    blocks: new Map(),
  });
  const noHoeRes = await executeFarmAction(noHoeBot, { mode: "auto" });
  assert.equal(noHoeRes.ok, false);
  assert.equal(noHoeRes.reason, "missing_hoe");
});

test("Phase 2.7: hunt count=5, ignores occluded cave zombie, skips stuck animal to hunt next wild animal", async () => {
  assert.equal(MAX_HUNT_COUNT, 5);

  // Underground zombie at (0, 57, 0) separated by solid stone floor y=60..63 -> occluded!
  const blocks = new Map();
  for (let y = 58; y <= 63; y += 1) {
    blocks.set(`0,${y},0`, { name: "stone", position: vec3(0, y, 0), boundingBox: "block" });
  }
  const stuckCow = { id: 301, name: "cow", type: "mob", health: 999, position: vec3(2, 64, 0) };
  const killableCow = { id: 302, name: "cow", type: "mob", health: 4, position: vec3(3, 64, 0) };
  const caveZombie = { id: 303, name: "zombie", type: "mob", health: 20, position: vec3(0, 57, 0) };

  const bot = makeBot({
    pos: vec3(0, 64, 0),
    items: [{ name: "iron_sword", type: 267, count: 1 }],
    blocks,
    entities: { 301: stuckCow, 302: killableCow, 303: caveZombie },
  });
  const attacked = [];
  bot.attack = (ent) => {
    attacked.push(ent.id);
    if (ent.id === 302) {
      ent.health -= 10;
      delete bot.entities[302];
    }
  };

  const res = await executeHuntAction(
    bot,
    { target_mob: "cow", count: 5 },
    {
      gotoGoal: async (g) => {
        bot.entity.position = vec3(g.x, g.y ?? 64, g.z);
      },
      maxSwingsPerMob: 2,
      attackCooldownOverrideMs: 1,
    },
  );
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.hunted_count, 1);
  assert.ok(attacked.includes(301), "tried closer cow first");
  assert.ok(attacked.includes(302), "skipped stuck cow after maxSwingsPerMob and killed second cow");
});

test("Phase 2.8: storage excludes junk, prioritizes useful surplus over dirt, caps bulk terrain at 64/chest, and stations search radius is 28", async () => {
  assert.equal(CRAFTING_TABLE_SEARCH_RADIUS, 28);
  assert.equal(FURNACE_SEARCH_RADIUS, 28);
  assert.equal(CHEST_SEARCH_RADIUS, 28);

  const invItems = [
    { name: "leaf_litter", type: 901, count: 64 },
    { name: "rotten_flesh", type: 367, count: 32 },
    { name: "dandelion", type: 37, count: 12 },
    { name: "dirt", type: 3, count: 64 },
    { name: "dirt", type: 3, count: 64 },
    { name: "raw_iron", type: 700, count: 12 },
    { name: "wheat", type: 296, count: 18 },
  ];
  const bot = makeBot({
    items: invItems,
    blocks: new Map([["2,64,0", { name: "chest", position: vec3(2, 64, 0), boundingBox: "block" }]]),
  });
  const cands = selectAutoDepositCandidates(bot, { existingContainerCounts: new Map([["dirt", 64]]) });
  const names = cands.map((c) => c.name);
  assert.equal(names.includes("leaf_litter"), false, "leaf_litter must never be auto-deposited");
  assert.equal(names.includes("rotten_flesh"), false, "rotten_flesh must never be auto-deposited");
  assert.equal(names.includes("dandelion"), false, "dandelion must never be auto-deposited");
  assert.equal(names.includes("dirt"), false, "dirt must be skipped when chest already holds 64 dirt");
  assert.deepEqual(names, ["wheat", "raw_iron"]);

  // Without pre-existing chest dirt, useful items come BEFORE dirt and dirt is capped to 1 stack (64)
  const freshCands = selectAutoDepositCandidates(bot);
  assert.equal(freshCands[0].name, "wheat");
  assert.equal(freshCands[1].name, "raw_iron");
  assert.equal(freshCands.filter((c) => c.name === "dirt").reduce((s, c) => s + c.count, 0), 64);

  // End-to-end chest deposit skips junk and respects existing 64 dirt in chest
  const chestContents = [{ name: "dirt", type: 3, count: 64 }];
  bot.openContainer = async () => ({
    containerItems: () => chestContents.slice(),
    deposit: async (type, _meta, qty) => {
      const idx = invItems.findIndex((i) => i.type === type);
      assert.ok(idx >= 0);
      chestContents.push({ name: invItems[idx].name, type, count: qty });
      invItems[idx].count -= qty;
      if (invItems[idx].count <= 0) invItems.splice(idx, 1);
    },
    close: () => {},
  });
  const depRes = await executeChestAction(bot, { mode: "deposit" }, { gotoGoal: async () => {} });
  assert.equal(depRes.ok, true);
  assert.deepEqual(depRes.deposited_items, ["wheat:18", "raw_iron:12"]);
});

test("Phase 2.9: mine expands iron_ore->deepslate_iron_ore, generic mine scans ores before stone, and downward staircase mines adjacent wall ore", async () => {
  // 1. mine(block_type:"iron_ore") finds and mines deepslate_iron_ore
  const oreBlocks = new Map([
    ["1,64,0", { name: "deepslate_iron_ore", position: vec3(1, 64, 0), boundingBox: "block" }],
  ]);
  const oreBot = makeBot({
    pos: vec3(0, 64, 0),
    items: [{ name: "stone_pickaxe", type: 274, count: 1 }],
    blocks: oreBlocks,
  });
  const origOreDig = oreBot.dig.bind(oreBot);
  oreBot.dig = async (blk) => {
    await origOreDig(blk);
    oreBot.inventory.items = () => [
      { name: "stone_pickaxe", type: 274, count: 1 },
      { name: "raw_iron", type: 700, count: 1 },
    ];
  };
  const oreRt = new McRuntime({
    config: makeConfig(),
    createBotFn: () => oreBot,
    pickupSettleMs: 0,
    snapshotIntervalMs: 60_000,
    survivalTickMs: 60_000,
    companionTickMs: 60_000,
  });
  try {
    oreRt.connectBot();
    oreBot.emit("spawn");
    const res = await oreRt.dispatchGoal({ action_type: "mine", block_type: "iron_ore", count: 1 });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.ok(oreBot._dug.some((d) => d.name === "deepslate_iron_ore"));
  } finally {
    oreRt.stop();
  }

  // 2. Generic mine (no block_type) mines iron_ore ahead of closer stone blocks
  const mixedBlocks = new Map([
    ["1,64,0", { name: "stone", position: vec3(1, 64, 0), boundingBox: "block" }],
    ["-1,64,0", { name: "stone", position: vec3(-1, 64, 0), boundingBox: "block" }],
    ["2,64,0", { name: "iron_ore", position: vec3(2, 64, 0), boundingBox: "block" }],
  ]);
  const mixedBot = makeBot({
    pos: vec3(0, 64, 0),
    items: [{ name: "stone_pickaxe", type: 274, count: 1 }],
    blocks: mixedBlocks,
  });
  const origMixedDig = mixedBot.dig.bind(mixedBot);
  mixedBot.dig = async (blk) => {
    await origMixedDig(blk);
    mixedBot.inventory.items = () => [
      { name: "stone_pickaxe", type: 274, count: 1 },
      { name: "raw_iron", type: 700, count: 1 },
    ];
  };
  const mixedRt = new McRuntime({
    config: makeConfig(),
    createBotFn: () => mixedBot,
    pickupSettleMs: 0,
    snapshotIntervalMs: 60_000,
    survivalTickMs: 60_000,
    companionTickMs: 60_000,
  });
  try {
    mixedRt.connectBot();
    mixedBot.emit("spawn");
    const res = await mixedRt.dispatchGoal({ action_type: "mine", count: 1 });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(mixedBot._dug[0]?.name, "iron_ore", "generic mine must prioritize ore over closer stone");
  } finally {
    mixedRt.stop();
  }

  // 3. Downward staircase opportunistically mines exposed iron_ore on side wall
  const stairBlocks = new Map();
  for (let x = -1; x <= 4; x += 1) {
    for (let z = -2; z <= 2; z += 1) {
      for (let y = 58; y <= 67; y += 1) {
        stairBlocks.set(`${x},${y},${z}`, { name: "stone", position: vec3(x, y, z), boundingBox: "block" });
      }
    }
  }
  stairBlocks.delete("0,64,0");
  stairBlocks.delete("0,65,0");
  // Place exposed iron_ore on the side wall (+Z) of step 1 (1, 63, 1)
  stairBlocks.set("1,63,1", { name: "iron_ore", position: vec3(1, 63, 1), boundingBox: "block" });

  const stairBot = makeBot({
    pos: vec3(0, 64, 0),
    items: [{ name: "stone_pickaxe", type: 274, count: 1 }],
    blocks: stairBlocks,
  });
  stairBot.pathfinder.goto = async (goal) => {
    stairBot.entity.position = vec3(goal.x, goal.y, goal.z);
  };
  const stairRt = new McRuntime({
    config: makeConfig(),
    createBotFn: () => stairBot,
    pickupSettleMs: 0,
    snapshotIntervalMs: 60_000,
    survivalTickMs: 60_000,
    companionTickMs: 60_000,
  });
  try {
    stairRt.connectBot();
    stairBot.emit("spawn");
    const res = await stairRt.dispatchGoal({
      action_type: "mine",
      mode: "staircase",
      direction: "east",
      target_y: 63,
      steps: 1,
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.ok(
      stairBot._dug.some((d) => d.name === "iron_ore"),
      "downward staircase must opportunistically mine adjacent exposed wall ore",
    );
  } finally {
    stairRt.stop();
  }
});

test("Phase 2.10: mc_low_food keeps 20m cooldown at food>=18 & health>=18 even on reserve drop, and auto drop_junk triggers at free_slots<=3", async () => {
  let virtualNow = 1_000_000;
  const items = [
    { name: "cooked_beef", type: 364, count: 1 },
    { name: "leaf_litter", type: 901, count: 64 },
  ];
  const bot = makeBot({
    pos: vec3(0, 64, 0),
    health: 19,
    food: 19,
    items,
  });
  // Simulate 3 free slots left
  bot.inventory.emptySlotCount = () => (items.some((i) => i.name === "leaf_litter") ? 3 : 4);

  const events = [];
  const rt = new McRuntime({
    config: makeConfig(),
    createBotFn: () => bot,
    onEvent: (ev, payload) => events.push({ ev, payload }),
    nowFn: () => virtualNow,
    lowFoodCooldownMs: 180_000,
    autoDropJunkCooldownMs: 1_000,
    dropJunkTossDelayMs: 0,
    snapshotIntervalMs: 60_000,
    survivalTickMs: 60_000,
    companionTickMs: 60_000,
  });
  try {
    rt.connectBot();
    bot.emit("spawn");

    // Tick 1: emits first mc_low_food AND triggers auto drop_junk at free_slots === 3!
    await rt._survivalTick();
    assert.equal(
      events.filter((e) => e.ev === "mc.milestone" && e.payload?.event_type === "mc_low_food").length,
      1,
    );
    assert.ok(bot._tossed.length >= 1, "auto drop_junk must trigger when free_slots <= 3");

    // +4m later: safeFoodCount drops 1 -> 0 while food=19 & health=19 -> MUST stay on 20m cooldown!
    virtualNow += 4 * 60_000;
    items[0].count = 0;
    await rt._survivalTick();
    assert.equal(
      events.filter((e) => e.ev === "mc.milestone" && e.payload?.event_type === "mc_low_food").length,
      1,
      "must NOT re-emit mc_low_food after 4m on 1->0 reserve drop when food>=18 & health>=18",
    );

    // +17m later (total 21m) -> long cooldown elapsed -> emits
    virtualNow += 17 * 60_000;
    await rt._survivalTick();
    assert.equal(
      events.filter((e) => e.ev === "mc.milestone" && e.payload?.event_type === "mc_low_food").length,
      2,
    );
  } finally {
    rt.stop();
  }
});

test("Phase 2.11: verifier fixes — slugified sleep_error_detail, close-bed already_sleeping wake/retry, farm step-off & dy=0 priority, 2-block bunker, dy=2 lava guard, and underground mob dawn-exit", async () => {
  // 1. Unknown Mineflayer sleep error slugifies to ^[a-z0-9_]{1,48}$ for Python mc_common contract
  const slugBlocks = new Map([
    ["2,64,0", { name: "brown_bed", position: vec3(2, 64, 0), boundingBox: "block" }],
    ["3,64,0", { name: "brown_bed", position: vec3(3, 64, 0), boundingBox: "block" }],
  ]);
  const slugBot = makeBot({ pos: vec3(0, 64, 0), blocks: slugBlocks, timeOfDay: 15000 });
  slugBot.sleep = async () => {
    throw new Error("Unexpected Server Rejection: Bed State Mismatch At Chunk Border 99999!");
  };
  const slugRes = await executeSleepAction(slugBot, {}, { gotoGoal: async () => {} });
  assert.equal(slugRes.ok, false);
  assert.equal(slugRes.reason, "sleep_failed");
  assert.match(slugRes.sleep_error_detail, /^[a-z0-9_]{1,48}$/);

  // 2. Stale bot.isSleeping=true when standing <=2.5m beside a bed wakes, resets flag, and retries once
  const closeBedBlocks = new Map([
    ["1,64,0", { name: "brown_bed", position: vec3(1, 64, 0), boundingBox: "block" }],
    ["2,64,0", { name: "brown_bed", position: vec3(2, 64, 0), boundingBox: "block" }],
  ]);
  const closeBedBot = makeBot({ pos: vec3(0, 64, 0), blocks: closeBedBlocks, timeOfDay: 15000 });
  closeBedBot.isSleeping = true;
  let wokeCalls = 0;
  let closeSleepCalls = 0;
  closeBedBot.wake = async () => {
    wokeCalls += 1;
  };
  closeBedBot.sleep = async () => {
    closeSleepCalls += 1;
    if (closeBedBot.isSleeping) throw new Error("already sleeping");
  };
  const closeBedRes = await executeSleepAction(closeBedBot, {}, { gotoGoal: async () => {} });
  assert.equal(closeBedRes.ok, true, JSON.stringify(closeBedRes));
  assert.equal(wokeCalls, 1);
  assert.equal(closeSleepCalls, 2);
  assert.equal(closeBedBot.isSleeping, false);

  // 3. Farm steps off target dirt block via adjacent GoalBlock AND prefers dy=0 hydrated soil over dy=1
  const farmBlocks = new Map([
    ["2,63,0", { name: "water", position: vec3(2, 63, 0), boundingBox: "empty" }],
    // Closer elevated (dy=1) dirt at (1, 64, 0) vs same-Y (dy=0) dirt at (3, 63, 0) that bot stands on!
    ["1,64,0", { name: "dirt", position: vec3(1, 64, 0), boundingBox: "block" }],
    ["3,63,0", { name: "dirt", position: vec3(3, 63, 0), boundingBox: "block" }],
    ["4,63,0", { name: "stone", position: vec3(4, 63, 0), boundingBox: "block" }],
  ]);
  const farmBot = makeBot({
    pos: vec3(3.5, 64, 0.5), // standing directly on (3, 63, 0)!
    items: [{ name: "stone_hoe", type: 291, count: 1 }],
    blocks: farmBlocks,
    defaultGround: "",
  });
  const steppedGoals = [];
  const tilledPositions = [];
  farmBot.activateBlock = async (blk) => {
    // Verify bot is NOT standing on the block being tilled!
    assert.notEqual(
      `${Math.floor(farmBot.entity.position.x)},${Math.floor(farmBot.entity.position.z)}`,
      `${Math.floor(blk.position.x)},${Math.floor(blk.position.z)}`,
      "bot must step off target tile before tilling",
    );
    tilledPositions.push([Math.floor(blk.position.x), Math.floor(blk.position.y), Math.floor(blk.position.z)]);
    farmBlocks.set(`${Math.floor(blk.position.x)},${Math.floor(blk.position.y)},${Math.floor(blk.position.z)}`, {
      name: "farmland",
      position: blk.position,
      boundingBox: "block",
    });
  };
  const farmStepRes = await executeFarmAction(farmBot, {
    mode: "till",
    radius: 10,
    maxCount: 1,
    gotoGoal: async (g) => {
      steppedGoals.push([g.x, g.y, g.z]);
      farmBot.entity.position = vec3(g.x + 0.5, g.y, g.z + 0.5);
    },
  });
  assert.equal(farmStepRes.ok, true, JSON.stringify(farmStepRes));
  assert.deepEqual(tilledPositions, [[3, 63, 0]], "must prefer dy=0 hydrated tile over closer dy=1 tile");
  assert.ok(steppedGoals.some(([gx, gy, gz]) => gx === 4 && gy === 64 && gz === 0));

  // 4. Two blocks suffice for the rim and cap when all four walls already exist.
  const twoBlockWorld = new Map([
    ["0,63,0", { name: "bedrock", position: vec3(0, 63, 0), boundingBox: "block" }],
    ["1,63,0", { name: "bedrock", position: vec3(1, 63, 0), boundingBox: "block" }],
    ["1,64,0", { name: "stone", position: vec3(1, 64, 0), boundingBox: "block" }],
    ["1,65,0", { name: "stone", position: vec3(1, 65, 0), boundingBox: "block" }],
  ]);
  // This fixture does not consume inventory on placeBlock. Supply the walls
  // explicitly so a two-block budget cannot stand in for eight placements.
  for (const [dx, dz] of [[0, 1], [0, -1], [-1, 0]]) {
    for (const y of [64, 65]) {
      twoBlockWorld.set(`${dx},${y},${dz}`, { name: "stone", position: vec3(dx, y, dz), boundingBox: "block" });
    }
  }
  const twoBlockBot = makeBot({
    pos: vec3(0, 64, 0),
    items: [{ name: "dirt", type: 3, count: 2 }],
    blocks: twoBlockWorld,
    defaultGround: "bedrock",
  });
  const twoBlockRes = await executeShelterAction(
    twoBlockBot,
    { mode: "enter" },
    { settleTimeoutMs: 20, settlePollMs: 0 },
  );
  assert.equal(twoBlockRes.ok, true, `expected 2-block Option B bunker to succeed, got ${JSON.stringify(twoBlockRes)}`);
  assert.equal(twoBlockRes.above_ground, true);
  assert.equal(twoBlockWorld.get("0,66,0")?.name, "dirt");

  // Reject overhead lava even when it is two blocks above the ground.
  const overheadLavaWorld = new Map([
    ["0,63,0", { name: "bedrock", position: vec3(0, 63, 0), boundingBox: "block" }],
    ["1,66,0", { name: "lava", position: vec3(1, 66, 0), boundingBox: "empty" }], // dy = +2 hazard!
  ]);
  const overheadLavaBot = makeBot({
    pos: vec3(0, 64, 0),
    items: [{ name: "dirt", type: 3, count: 8 }],
    blocks: overheadLavaWorld,
    defaultGround: "bedrock",
  });
  const overheadLavaRes = await executeShelterAction(
    overheadLavaBot,
    { mode: "enter" },
    { settleTimeoutMs: 20, settlePollMs: 0 },
  );
  assert.equal(overheadLavaRes.ok, false);
  assert.equal(overheadLavaRes.reason, "unsafe_shelter_ground");

  // 5. Dawn shelter auto-exit ignores underground cave zombie below floor (dy = -3 < -1.5)
  const caveMobBlocks = new Map();
  for (let x = -2; x <= 2; x += 1) {
    for (let z = -2; z <= 2; z += 1) {
      for (let y = 60; y <= 63; y += 1) {
        caveMobBlocks.set(`${x},${y},${z}`, { name: "dirt", position: vec3(x, y, z), boundingBox: "block" });
      }
    }
  }
  caveMobBlocks.set("0,61,0", { name: "air", position: vec3(0, 61, 0), boundingBox: "empty" });
  caveMobBlocks.set("0,62,0", { name: "air", position: vec3(0, 62, 0), boundingBox: "empty" });
  const caveMobBot = makeBot({
    pos: vec3(0, 61, 0),
    items: [{ name: "dirt", type: 3, count: 6 }],
    blocks: caveMobBlocks,
    timeOfDay: 1000, // day
    entities: {
      88: { id: 88, name: "zombie", position: vec3(0, 58, 0) }, // dy = -3 trapped underground!
    },
  });
  caveMobBot.pathfinder.goto = async (goal) => {
    caveMobBot.entity.position = vec3(goal.x, 64, goal.z);
  };
  const caveMobRt = new McRuntime({
    config: makeConfig(),
    createBotFn: () => caveMobBot,
    snapshotIntervalMs: 60_000,
    survivalTickMs: 60_000,
    companionTickMs: 60_000,
  });
  try {
    caveMobRt.connectBot();
    caveMobBot.emit("spawn");
    caveMobRt._shelterState.active = true;
    caveMobRt._shelterState.capPos = [0, 63, 0];
    caveMobRt._shelterState.holePos = [0, 61, 0];
    caveMobRt._shelterState.surfaceY = 64;
    await caveMobRt._survivalTick();
    assert.equal(caveMobRt._shelterState.active, false, "underground mob below shelter floor must NOT block dawn exit");
  } finally {
    caveMobRt.stop();
  }
});
