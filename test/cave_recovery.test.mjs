import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vec3 from "vec3";
import { escapeStep, planEscape } from "../src/escape_stairs.mjs";
import { finishStoneGather } from "../src/acquire_quarry.mjs";
import { findOakSite, growEmergencyOak } from "../src/acquire_wood.mjs";
import { craftSettled } from "../src/crafting_wood.mjs";
import { recordOwnPlacedPos, deleteOwnPlacedPos } from "../src/lifecycle.mjs";
import { verifiedTorches } from "../src/recovery_torches.mjs";
import { normalizeGoalParams } from "../src/protocol.mjs";
import { computeSkyTelemetry } from "../src/perception_terrain.mjs";
import { collectNearbyResources } from "../src/perception.mjs";
import { canSpendPickOnTravel, remainingPickaxeUses, executeDropJunkAction } from "../src/survival.mjs";

const origin = [0, 25, 0];
const hint = [10, 33, 0];
function cave(mcRecoveryDir = "") {
  const blocks = new Map([["0,25,0", "torch"], ["0,26,0", "air"], ["0,24,0", "dirt"]]);
  const dug = [];
  const bot = {
    username: "tester", players: {}, health: 20, food: 20, inventory: { items: () => [] },
    entity: { position: vec3(0.5, 25, 0.5), onGround: true },
    blockAt(position) {
      const k = position.toArray().join(",");
      if (blocks.get(k) === null) return null;
      const name = blocks.get(k) ?? (position.y >= 33 ? "air" : "stone");
      return { position, name, skyLight: position.y >= 33 ? 15 : 0,
        boundingBox: ["air", "torch"].includes(name) ? "empty" : "block" };
    },
    async dig(b) {
      assert.equal(b.name, "stone");
      dug.push(b.position);
      blocks.set(b.position.toArray().join(","), "air");
    },
  };
  const rt = {
    bot, connected: true, dimension: "overworld", combatMode: "evade", nowFn: () => 100000,
    config: { mcAutoEquip: false, mcRecoveryDir, mcHost: "test", mcPort: 25565, mcUsername: "tester" },
    _shelterState: {}, _combatState: {}, _hazardState: {}, _eatingLock: {},
    async _gotoGoal(goal, _signal, opts) {
      assert.equal(opts.startProfile, "combat_nodig");
      assert.equal(opts.escalate, false);
      bot.entity.position = vec3(goal.x + 0.5, goal.y, goal.z + 0.5);
    },
  };
  const progress = { blocksDug: 0, stepsCompleted: 0, dropNames: new Set() };
  const controller = new AbortController();
  const up = () => escapeStep(rt, bot, hint, controller.signal, progress);
  return { rt, bot, blocks, dug, progress, up, controller };
}

test("only an explicitly confirmed torch survives reconnect, scoped by identity, floor and age", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mc-journal-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const first = cave(dir);
  recordOwnPlacedPos(first.rt, origin);
  recordOwnPlacedPos(first.rt, origin, "soul_torch");
  assert.deepEqual(planEscape(first.rt, first.bot, hint), []);
  recordOwnPlacedPos(first.rt, origin, "torch");
  const again = cave(dir);
  assert.equal(verifiedTorches(again.rt, again.bot).size, 1);
  const other = cave(dir);
  other.rt.config.mcUsername = "someone_else";
  assert.equal(verifiedTorches(other.rt, other.bot).size, 0);
  again.blocks.set("0,24,0", "stone");
  assert.equal(verifiedTorches(again.rt, again.bot).size, 0);
  again.blocks.set("0,24,0", "dirt");
  assert.equal(verifiedTorches(again.rt, again.bot).size, 0);
  recordOwnPlacedPos(again.rt, origin, "torch");
  deleteOwnPlacedPos(again.rt, origin);
  assert.equal(verifiedTorches(again.rt, again.bot).size, 0);
  recordOwnPlacedPos(again.rt, origin, "torch");
  again.rt.nowFn = () => 100000 + 86400000;
  assert.equal(verifiedTorches(again.rt, again.bot).size, 0);
});

test("bounded solo escape cuts natural headroom only and credits a confirmed landing", async () => {
  const { rt, bot, progress, up, blocks, dug } = cave();
  assert.equal((await up()).reason, "no_safe_ascent");
  recordOwnPlacedPos(rt, origin, "torch");
  const plan = planEscape(rt, bot, hint);
  // The last landing has an open sky and a one-block jump onto the flat rim.
  assert.equal(plan.at(-1).y, 32);
  assert.equal(bot.blockAt(plan.at(-1).offset(1, 1, 0)).name, "air");
  const result = await up();
  assert.equal(result.steps_completed, 1);
  assert.equal(progress.currentY, 26);
  assert.equal(progress.blocksDug, 3);
  assert.ok(progress.dropNames.has("cobblestone"));
  assert.equal(result.reached_surface, false);
  assert.ok(dug.every(p => p.y > 25));
  assert.equal(blocks.get("0,25,0"), "torch");
  assert.equal(blocks.get("0,24,0"), "dirt");
});

test("strong side light below an opaque roof does not end an exit", () => {
  const { rt, bot } = cave();
  const blockAt = bot.blockAt;
  bot.blockAt = p => ({ ...blockAt(p), skyLight: 12 });
  assert.deepEqual(computeSkyTelemetry(rt, bot), { skyExposed: false, skyLight: 12 });
  bot.entity.position = vec3(4.5, 33, 0.5);
  assert.equal(computeSkyTelemetry(rt, bot).skyExposed, true);
});

test("a stale dark light array needs a fully open and loaded column to confirm sky", () => {
  const { rt, bot, blocks } = cave();
  bot.entity.position = vec3(0.5, 64, 0.5);
  bot.game = { minY: -64, height: 384 };
  const blockAt = bot.blockAt;
  bot.blockAt = p => {
    const b = blockAt(p);
    return b && { ...b, skyLight: 0 };
  };
  assert.deepEqual(computeSkyTelemetry(rt, bot), { skyExposed: true, skyLight: 0 });
  for (const name of ["stone", "water", null]) {
    blocks.set("0,319,0", name);
    assert.equal(computeSkyTelemetry(rt, bot).skyExposed, false);
  }
});

test("a full vein in the first search layer cannot hide the camp across a chunk boundary", () => {
  const { rt, bot } = cave();
  rt._unreachableBlocks = { has: p => p.x === 19 };
  bot.entity.position = vec3(13.5, 64, 11.5);
  const ore = Array.from({ length: 54 }, (_, i) => vec3(9 + i % 6, 60, 4 + Math.floor(i / 6)));
  const sites = [vec3(19, 63, 9), vec3(21, 63, 9), vec3(23, 63, 9)];
  bot.blockAt = p => ({ name: p.x < 16 ? "coal_ore" : p.x === 23 ? "chest" : "crafting_table" });
  bot.findBlocks = ({ matching, count }) => [...ore, ...sites]
    .filter(p => matching(bot.blockAt(p))).slice(0, count);
  assert.deepEqual(collectNearbyResources(rt, bot), ["crafting_table", "chest", "coal_ore"]);
});

test("unloaded chunks, overhead gravel, neighbouring builds and liquids veto a cut", async () => {
  for (const name of [null, "gravel", "sand", "water", "lava", "chest", "torch", "oak_planks"]) {
    const { rt, bot, up, blocks, dug } = cave();
    recordOwnPlacedPos(rt, origin, "torch");
    blocks.set("0,28,0", name);
    assert.equal((await up()).ok, false, String(name));
    assert.equal(dug.length, 0);
    assert.ok(bot.entity.onGround);
  }
});

test("even a verified standing torch cannot lose its support to an escape cut", async () => {
  const { rt, bot, up, blocks, dug } = cave();
  recordOwnPlacedPos(rt, origin, "torch");
  blocks.set("0,28,0", "torch");
  recordOwnPlacedPos(rt, [0, 28, 0], "torch");
  assert.equal(verifiedTorches(rt, bot).size, 2);
  assert.equal((await up()).reason, "no_safe_ascent");
  assert.equal(dug.length, 0);
});

test("route bends around a lake and rechecks terrain between individual digs", async () => {
  const { rt, bot, up, blocks, dug } = cave();
  recordOwnPlacedPos(rt, origin, "torch");
  blocks.set("2,28,0", "water");
  const route = planEscape(rt, bot, hint);
  assert.ok(route.length);
  assert.notEqual(route[0].x, 1);
  const dig = bot.dig;
  bot.dig = async b => {
    await dig(b);
    blocks.set("0,28,0", "lava");
  };
  const r = await up();
  assert.equal(r.reason, "escape_changed");
  assert.equal(dug.length, 1);
});

test("abort, hold, injured, other player or corrected landing never count as a step", async () => {
  for (const problem of ["abort", "hold", "health", "player", "landing", "guard"]) {
    const { rt, bot, controller, up, dug, progress } = cave();
    recordOwnPlacedPos(rt, origin, "torch");
    if (problem === "abort") controller.abort();
    if (problem === "hold") rt._manualHold = true;
    if (problem === "health") bot.health = 10;
    if (problem === "player") bot.players.friend = { username: "friend" };
    if (problem === "guard") rt.combatMode = "guard";
    if (problem === "landing") rt._gotoGoal = async () => {};
    const r = await up();
    assert.equal(r.ok, false);
    assert.equal(progress.stepsCompleted, 0);
    assert.equal(dug.length, problem === "landing" ? 3 : 0);
  }
});

test("unknown durability is distinct from no pick and travel preserves a way back", () => {
  const { bot } = cave();
  assert.equal(remainingPickaxeUses(bot), 0);
  const items = [{ name: "stone_pickaxe", maxDurability: 131, durabilityUsed: 73 }];
  bot.inventory.items = () => items;
  assert.equal(remainingPickaxeUses(bot), 58);
  assert.equal(canSpendPickOnTravel(bot, 61), false);
  items.push({ name: "iron_pickaxe", maxDurability: 250, durabilityUsed: 4 });
  assert.equal(remainingPickaxeUses(bot), 304);
  assert.equal(canSpendPickOnTravel(bot, 61), true);
  delete items[0].durabilityUsed;
  assert.equal(remainingPickaxeUses(bot), null);
});

test("escape options require an explicit staircase, valid hint and boolean flags", () => {
  assert.ok(normalizeGoalParams("mine", { mode: "branch", escape_only: true }).error);
  assert.ok(normalizeGoalParams("mine", { mode: "staircase", escape_only: "1" }).error);
  assert.ok(normalizeGoalParams("goto", { walk_only: "false" }).error);
  assert.deepEqual(normalizeGoalParams("farm", { walk_only: "yes" }), { error: "invalid_walk_only" });
  const validFarm = normalizeGoalParams("farm", { walk_only: true });
  assert.equal(validFarm.error, undefined);
  assert.equal(validFarm.params.walk_only, true);
  for (const exit_hint of [[0, 321, 0], ["1", 0, 0], [0, 5], [Infinity, 0, 0]]) {
    assert.ok(normalizeGoalParams("mine", { mode: "staircase", escape_only: true, exit_hint }).error);
  }
});

test("no clearance and delayed re-pickup cannot produce a successful cleanup", async () => {
  const { bot } = cave();
  const items = Array.from({ length: 4 }, () => ({ name: "cobblestone", count: 64, type: 1 }));
  bot.inventory.items = () => items;
  let calls = 0;
  bot.toss = async () => { calls++; };
  const drop = () => executeDropJunkAction(bot, {}, { tossDelayMs: 0, settleMs: 5 });
  assert.equal((await drop()).reason, "no_clear_toss");
  assert.equal(calls, 0);
  bot.blockAt = () => ({ name: "air", boundingBox: "empty" });
  bot.toss = async () => {
    calls++;
    const item = items.pop();
    setTimeout(() => items.push(item), 1);
  };
  const res = await drop();
  assert.equal(res.reason, "junk_recollected");
  assert.equal(res.tossed_count, 0);
  const attempts = calls;
  assert.ok(attempts > 0);
  assert.equal((await drop()).ok, false);
  assert.equal(calls, attempts);
  bot.entity.position = bot.entity.position.offset(10, 0, 0);
  bot.toss = async () => { items.pop(); };
  const moved = await drop();
  assert.ok(moved.ok);
  assert.equal(moved.tossed_count, (4 - items.length) * 64);
  while (items.length < 4) items.push({ name: "cobblestone", count: 64, type: 1 });
  assert.equal((await drop()).reason, "junk_recollected");
  assert.equal(items.length, 4);
});

test("emergency oak needs dry, clear soil away from builds and an uninjured bot", async () => {
  const { rt, bot, controller } = cave();
  rt.timeOfDay = "day";
  bot.entity.position = vec3(0.5, 64, 0.5);
  let obstacle = "air";
  bot.blockAt = p => {
    const name = p.y < 64 ? "grass_block" : p.y === 64 && p.x % 2 === 0 ? obstacle : "air";
    return { position: p, name, skyLight: 15, boundingBox: name === "air" ? "empty" : "block" };
  };
  assert.ok(findOakSite(bot));
  for (obstacle of ["water", "chest", "wheat", "oak_sapling", "lava"]) {
    assert.equal(findOakSite(bot), null, obstacle);
  }
  obstacle = "air";
  bot.health = 12;
  bot.inventory.items = () => [{ name: "bone", count: 1 }, { name: "oak_sapling", count: 1 }];
  let equips = 0;
  bot.equip = async () => { equips++; };
  assert.equal(await growEmergencyOak(rt, bot, controller.signal, rt.nowFn() + 19000), false);
  assert.equal(equips, 0);
});

test("a resync while turning cannot discard the replacement in a junk slot", async () => {
  const { bot } = cave();
  const slots = Array(46).fill(null);
  slots[10] = { name: "rotten_flesh", slot: 10, count: 4, type: 1 };
  bot.inventory = { slots, items: () => slots.filter(Boolean) };
  bot.blockAt = () => ({ name: "air", boundingBox: "empty" });
  bot._client = {};
  let attempts = 0;
  bot.look = async yaw => { bot.entity.yaw = yaw; };
  bot.waitForTicks = async n => {
    assert.equal(n, 1);
    slots[10] = { name: "bread", slot: 10, count: 4, type: 2 };
  };
  bot.tossStack = async () => { attempts++; };
  const res = await executeDropJunkAction(bot, {}, { settleMs: 0 });
  assert.equal(res.ok, false);
  assert.equal(attempts, 0);
  assert.equal(slots[10].name, "bread");
});

test("craft pacing is scoped to one live recipe and restores clicks after failure or stop", async () => {
  const controller = new AbortController();
  let clicks = 0;
  const clickWindow = async () => { clicks++; };
  const bot = {
    clickWindow, _client: {}, supportFeature: name => name === "stateIdUsed",
    async craft() {
      assert.notEqual(this.clickWindow, clickWindow);
      await assert.rejects(craftSettled(this, {}, 1), /craft_busy/);
      await this.clickWindow();
      throw new Error("rejected");
    },
  };
  await assert.rejects(craftSettled(bot, {}, 1), /rejected/);
  assert.equal(bot.clickWindow, clickWindow);
  bot.craft = async () => {
    controller.abort();
    await bot.clickWindow();
  };
  await assert.rejects(craftSettled(bot, {}, 1, null, controller.signal), /mc_goal_cancelled/);
  assert.equal(clicks, 1);
  assert.equal(bot.clickWindow, clickWindow);
  bot._client = null;
  bot.craft = async () => assert.equal(bot.clickWindow, clickWindow);
  await craftSettled(bot, {}, 1);
});

function daylightQuarryRig() {
  const blocks = new Map();
  const dug = [];
  const inv = [{ name: "wooden_pickaxe", count: 1 }];
  let cobble = 0;
  const bot = {
    username: "tester",
    players: {},
    entities: {},
    health: 20,
    food: 20,
    pathfinder: {},
    clearControlStates() {},
    inventory: {
      items: () => (cobble > 0 ? [...inv, { name: "cobblestone", count: cobble }] : [...inv]),
    },
    entity: { position: vec3(0.5, 64, 0.5), onGround: true, isInWater: false },
    blockAt(position) {
      const k = `${Math.floor(position.x)},${Math.floor(position.y)},${Math.floor(position.z)}`;
      if (blocks.has(k)) {
        const entry = blocks.get(k);
        if (entry === null) return null;
        if (typeof entry === "object") return { position, ...entry };
        return {
          position,
          name: entry,
          skyLight: entry === "air" ? 15 : 0,
          boundingBox: entry === "air" || entry === "water" || entry === "lava" ? "empty" : "block",
        };
      }
      const name = position.y >= 64 ? "air" : position.y === 63 ? "grass_block" : "stone";
      return {
        position,
        name,
        skyLight: position.y >= 64 ? 15 : 0,
        boundingBox: name === "air" ? "empty" : "block",
      };
    },
    async dig(blk) {
      dug.push(blk.position.clone());
      if (blk.name === "stone") cobble += 1;
      blocks.set(`${blk.position.x},${blk.position.y},${blk.position.z}`, "air");
    },
  };
  const rt = {
    bot,
    connected: true,
    dimension: "overworld",
    timeOfDay: "day",
    nowFn: () => 100_000,
    config: { mcAutoEquip: false },
    _shelterState: { active: false, exitPending: false },
    _combatState: {},
    _hazardState: {},
    _eatingLock: { eating: false },
    _ownPlacedPositions: new Set(),
    _returnSteps: new Set(),
    async _gotoGoal(goal) {
      bot.entity.position = vec3(goal.x + 0.5, goal.y, goal.z + 0.5);
    },
  };
  const controller = new AbortController();
  return { rt, bot, blocks, dug, controller };
}

test("finishStoneGather falls back to shallow daylight quarry on path_stuck and all_candidates_unreachable while enforcing terrain guards", async () => {
  for (const reason of ["path_stuck", "all_candidates_unreachable"]) {
    const { rt, bot, dug, controller } = daylightQuarryRig();
    const initial = { ok: false, reason, collected_count: 0 };
    const res = await finishStoneGather(rt, bot, initial, 3, controller.signal, rt.nowFn() + 30_000);
    assert.equal(res.ok, true, reason);
    assert.ok(res.collected_count >= 3, reason);
    assert.ok(dug.length > 0, reason);
    assert.equal(Math.floor(bot.entity.position.y), 64, reason);
  }

  // Non-fallback failure reasons must not quarry.
  {
    const { rt, bot, dug, controller } = daylightQuarryRig();
    const initial = { ok: false, reason: "tool_tier_too_low", collected_count: 0 };
    const res = await finishStoneGather(rt, bot, initial, 3, controller.signal, rt.nowFn() + 30_000);
    assert.equal(res, initial);
    assert.equal(dug.length, 0);
  }

  // Roofed terrain (not sky-exposed) must refuse quarry.
  {
    const { rt, bot, blocks, dug, controller } = daylightQuarryRig();
    blocks.set("0,64,0", { name: "air", skyLight: 0, boundingBox: "empty" });
    blocks.set("0,65,0", { name: "air", skyLight: 0, boundingBox: "empty" });
    blocks.set("0,66,0", { name: "stone", skyLight: 0, boundingBox: "block" });
    const initial = { ok: false, reason: "path_stuck", collected_count: 0 };
    const res = await finishStoneGather(rt, bot, initial, 3, controller.signal, rt.nowFn() + 30_000);
    assert.equal(res, initial);
    assert.equal(dug.length, 0);
  }

  // Unsafe liquid-adjacent terrain must refuse quarry.
  {
    const { rt, bot, blocks, dug, controller } = daylightQuarryRig();
    blocks.set("1,63,1", "lava");
    blocks.set("-1,63,-1", "water");
    const initial = { ok: false, reason: "all_candidates_unreachable", collected_count: 0 };
    const res = await finishStoneGather(rt, bot, initial, 3, controller.signal, rt.nowFn() + 30_000);
    assert.equal(res, initial);
    assert.equal(dug.length, 0);
  }

  // Protected player structure adjacent to quarry start must refuse quarry.
  {
    const { rt, bot, blocks, dug, controller } = daylightQuarryRig();
    blocks.set("0,63,0", "chest");
    const initial = { ok: false, reason: "path_stuck", collected_count: 0 };
    const res = await finishStoneGather(rt, bot, initial, 3, controller.signal, rt.nowFn() + 30_000);
    assert.equal(res, initial);
    assert.equal(dug.length, 0);
  }
});

test("drop_junk recollection window suppresses immediate re-pickup for 20s after success and 300s after failed toss", async () => {
  const { bot } = cave();
  bot.entity.position = vec3(0.5, 64, 0.5);
  bot.blockAt = () => ({ name: "air", boundingBox: "empty" });
  let now = 100_000;
  const nowFn = () => now;

  // Keep 64 cobblestone (under quota, >= 16 shelter reserve) so granite is dropped cleanly.
  const items = [
    { name: "cobblestone", count: 64, type: 1 },
    { name: "granite", count: 64, type: 2 },
  ];
  bot.inventory.items = () => items;

  let tossCalls = 0;
  let bounceBack = false;
  bot.toss = async () => {
    tossCalls += 1;
    if (!bounceBack) {
      const idx = items.findIndex((it) => it.name === "granite");
      if (idx >= 0) items.splice(idx, 1);
    }
  };
  const drop = () => executeDropJunkAction(bot, {}, { tossDelayMs: 0, settleMs: 0, nowFn });

  // 1) Succeeded toss drops granite cleanly.
  const first = await drop();
  assert.equal(first.ok, true);
  assert.equal(first.tossed_count, 64);
  assert.equal(tossCalls, 1);

  // 2) Immediate re-pickup within < 20_000 ms is suppressed without tossing again.
  now += 10_000;
  items.push({ name: "granite", count: 64, type: 2 });
  const immediate = await drop();
  assert.equal(immediate.ok, false);
  assert.equal(immediate.reason, "junk_recollected");
  assert.equal(tossCalls, 1);

  // 3) After 21_000 ms from the succeeded toss, newly mined junk at the same spot drops cleanly.
  now = 100_000 + 21_000;
  const afterWindow = await drop();
  assert.equal(afterWindow.ok, true);
  assert.equal(afterWindow.tossed_count, 64);
  assert.equal(tossCalls, 2);

  // 4) A failed toss (recollected immediately during settle) stays suppressed within 300_000 ms.
  now += 25_000;
  const failedAt = now;
  items.push({ name: "granite", count: 64, type: 2 });
  bounceBack = true;
  const failed = await drop();
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, "junk_recollected");
  assert.equal(tossCalls, 3);

  bounceBack = false;
  now = failedAt + 25_000;
  const stillSuppressedShort = await drop();
  assert.equal(stillSuppressedShort.ok, false);
  assert.equal(stillSuppressedShort.reason, "junk_recollected");
  assert.equal(tossCalls, 3);

  now = failedAt + 299_000;
  const stillSuppressedLong = await drop();
  assert.equal(stillSuppressedLong.ok, false);
  assert.equal(stillSuppressedLong.reason, "junk_recollected");
  assert.equal(tossCalls, 3);

  now = failedAt + 301_000;
  const recoveredAfterFailedWindow = await drop();
  assert.equal(recoveredAfterFailedWindow.ok, true);
  assert.equal(recoveredAfterFailedWindow.tossed_count, 64);
  assert.equal(tossCalls, 4);
});
