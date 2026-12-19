import assert from "node:assert/strict";
import test from "node:test";
import vec3 from "vec3";
import { executeShelterAction, createShelterState } from "../src/actions_shelter.mjs";
import { checkShelter } from "../src/shelter_planning.mjs";
import { leaveShelterLedge } from "../src/escape_stairs.mjs";
import { rememberTorch } from "../src/recovery_torches.mjs";

// Bare hands on a stone bank. Every placement consumes a real unit of the
// fixture inventory and requires a solid support at the time of placement.
function bank(count = 10) {
  const state = createShelterState();
  const ground = new Map();
  const placed = [];
  const dug = [];
  const dirt = { name: "dirt", count, type: 3 };
  const bot = {
    entity: { position: vec3(0.5, 64, 0.5), onGround: true },
    game: { dimension: "overworld" },
    inventory: { items: () => dirt.count ? [dirt] : [] },
    blockAt(p) {
      const key = p.toArray().join(",");
      if (ground.get(key) === null) return null;
      const name = ground.get(key) ?? (p.y < 64 ? "stone" : "air");
      const passable = ["air", "torch", "water", "lava"].includes(name);
      return { name, position: p, boundingBox: passable ? "empty" : "block" };
    },
    async equip(item) { bot.heldItem = item; },
    async dig(block) {
      const key = block.position.toArray().join(",");
      dug.push(key);
      ground.set(key, "air");
    },
    async placeBlock(ref, face) {
      const target = ref.position.plus(face);
      if (bot.blockAt(ref.position)?.boundingBox !== "block" ||
          bot.blockAt(target)?.name !== "air" || !dirt.count) throw Error("invalid placement");
      const key = target.toArray().join(",");
      placed.push(key);
      ground.set(key, bot.heldItem.name);
      dirt.count--;
    },
  };
  const act = (mode = "enter", opts = {}) =>
    executeShelterAction(bot, { mode }, { shelterState: state, ...opts });
  return { bot, state, ground, placed, dug, dirt, act };
}

test("a ledge with no footing for its walls is rejected before placing a roof", async () => {
  const { ground, state, placed, dug, act } = bank();
  ground.set("1,66,0", "grass_block");
  for (const key of ["0,63,-1", "0,63,1", "-1,63,0"]) ground.set(key, "air");
  const result = await act();
  assert.equal(result.ok, false);
  assert.deepEqual(placed, []);
  assert.deepEqual(dug, []);
  assert.equal(state.exitPending, false);
  assert.equal(state.active, false);
});

test("a slope with one open side relocates to solid ground and dismantles only its own cover", async () => {
  const { bot, state, ground, placed, dug, act } = bank();
  ground.set("0,63,1", "air");
  ground.set("0,63,2", "water");
  const walk = [];
  const result = await act("enter", { gotoGoal: async g => {
    walk.push([g.x, g.y, g.z]);
    bot.entity.position = vec3(g.x + 0.5, g.y, g.z + 0.5);
  } });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(walk.length, 1);
  assert.deepEqual(result.shelter_pos, walk[0]);
  assert.notDeepEqual(result.shelter_pos, [0, 64, 0]);
  assert.equal(checkShelter(bot, state), true);
  assert.equal(placed.length, 10);
  assert.equal(placed.at(-1), result.cap_pos.join(","));
  assert.equal(ground.get("0,63,1"), "air");
  assert.equal(ground.get("0,63,2"), "water");
  assert.equal((await act("exit")).ok, true);
  assert.deepEqual(new Set(dug), new Set(placed));
  assert.equal(state.active, false);
});

test("a partial walk never grants placement authority at the requested coordinates", async () => {
  const { state, ground, placed, act } = bank();
  ground.set("0,63,1", "air");
  let attempts = 0;
  const result = await act("enter", { gotoGoal: async () => { attempts++; } });
  assert.ok(attempts >= 1 && attempts <= 3);
  assert.equal(result.ok, false);
  assert.deepEqual(placed, []);
  assert.equal(state.exitPending, false);
});

test("budget the entire enclosure, including the roof anchor and blocks usable without a pick", async () => {
  const { bot, state, placed, dirt, act } = bank(9);
  bot.inventory.items = () => [dirt, { name: "cobblestone", count: 64 }];
  assert.equal((await act()).ok, false);
  assert.equal(dirt.count, 9);
  assert.deepEqual(placed, []);
  assert.equal(state.exitPending, false);
});

test("unknown, hazardous or protected sides cause no partial construction", async () => {
  for (const name of [null, "water", "lava", "crafting_table", "torch"]) {
    const { ground, placed, act } = bank();
    ground.set("0,65,1", name);
    assert.equal((await act()).ok, false);
    assert.deepEqual(placed, []);
    assert.equal(ground.get("0,65,1"), name);
  }
});

test("changed support or a displaced bot during equip cancels before committing a block", async () => {
  for (const change of ["support", "displaced", "water", "new_build"]) {
    const { bot, state, ground, placed, act } = bank();
    bot.equip = async item => {
      bot.heldItem = item;
      if (change === "support") ground.set("1,63,0", "air");
      if (change === "displaced") bot.entity.position = vec3(2.5, 64, 0.5);
      if (change === "water") bot.entity.isInWater = true;
      if (change === "new_build") ground.set("0,65,1", "chest");
    };
    assert.equal((await act()).ok, false, change);
    assert.deepEqual(placed, [], change);
    assert.equal(state.active, false);
    assert.equal(state.exitPending, false);
  }
});

test("a rejected placement stops before sealing and the next request can finish the same walls", async () => {
  const { bot, state, act, placed, dug, dirt } = bank();
  const place = bot.placeBlock;
  bot.placeBlock = async (...args) => {
    if (placed.length === 3) throw Error("server rejected wall");
    await place(...args);
  };
  assert.equal((await act()).reason, "shelter_incomplete");
  assert.equal(state.exitPending, true);
  assert.equal(state.active, false);
  assert.equal(placed.includes("0,66,0"), false);
  bot.placeBlock = place;
  assert.equal((await act()).ok, true);
  assert.equal(state.active, true);
  assert.equal(state.exitPending, false);
  assert.equal(placed.length, 10);
  assert.equal(dirt.count, 0);
  assert.deepEqual(dug, []);
  assert.equal((await act("exit")).ok, true);
  assert.deepEqual(new Set(dug), new Set(placed));
});

test("a server-replaced roof cannot be claimed or excavated on exit", async () => {
  const { bot, ground, state, act, dug } = bank();
  const place = bot.placeBlock;
  bot.placeBlock = async (ref, face) => {
    if (ref.position.plus(face).equals(vec3(0, 66, 0))) ground.set("0,66,0", "oak_planks");
    else await place(ref, face);
  };
  assert.equal((await act()).ok, false);
  assert.equal(state.active, false);
  assert.equal(state.owned.has("0,66,0"), false);
  assert.equal((await act("exit")).reason, "protected_player_structure");
  assert.deepEqual(dug, []);
});

function pocket(verified = true) {
  const b = bank();
  const { bot, ground, state } = b;
  Object.assign(bot, { health: 20, food: 20, players: {} });
  ground.set("0,63,0", "grass_block");
  ground.set("0,64,0", "torch");
  ground.set("0,66,0", "grass_block");
  for (const [x, z] of [[1, 0], [-1, 0], [0, -1]]) {
    for (const y of [64, 65]) ground.set([x, y, z].join(","), "dirt");
  }
  for (const y of [61, 62, 63]) ground.set([0, y, 1].join(","), "air");
  ground.set("-1,65,-1", "grass_block");
  const rt = {
    bot, connected: true, dimension: "overworld", combatMode: "evade", timeOfDay: "night",
    _shelterState: state, _combatState: {}, _hazardState: {}, _eatingLock: {},
    config: { mcAutoEquip: false }, nowFn: () => 10000,
    async _gotoGoal(g, signal, opts) {
      assert.equal(opts.startProfile, "combat_nodig");
      assert.equal(opts.escalate, false);
      bot.entity.position = vec3(g.x + 0.5, g.y, g.z + 0.5);
    },
  };
  if (verified) rememberTorch(rt, [0, 64, 0], "torch");
  return { ...b, rt, climb: () => leaveShelterLedge(rt, bot, new AbortController().signal) };
}

test("a torch-lit cliff pocket climbs just one soil step to a dry uphill route", async () => {
  const { bot, ground, dug, climb } = pocket();
  assert.equal(await climb(), true);
  assert.deepEqual(bot.entity.position.toArray(), [-0.5, 65, 0.5]);
  assert.deepEqual(dug, ["0,66,0", "-1,65,0"]);
  assert.equal(ground.get("0,64,0"), "torch");
  assert.equal(ground.get("0,63,0"), "grass_block");
  assert.equal(await climb(), false);
});

test("no ledge digging without verified ownership, solo safety, an actual drop and a dry route", async () => {
  for (const reason of ["unknown", "other", "day", "hold", "water", "normal", "blocked", "rock", "build"]) {
    const { bot, rt, ground, dug, climb } = pocket(reason !== "unknown");
    if (reason === "other") bot.players.guest = { username: "guest" };
    if (reason === "day") rt.timeOfDay = "day";
    if (reason === "hold") rt._manualHold = true;
    if (reason === "water") ground.set("-1,66,-1", "water");
    if (reason === "normal") ground.set("0,63,1", "grass_block");
    if (reason === "blocked") ground.set("-1,65,-1", "air");
    if (reason === "rock") ground.set("0,66,0", "stone");
    if (reason === "build") ground.set("1,66,0", "crafting_table");
    assert.equal(await climb(), false, reason);
    assert.deepEqual(dug, [], reason);
  }
});

test("dawn exit on a descending bank requires an actual dry landing, not the nominal shaft height", async () => {
  for (const situation of ["landed", "stuck", "water", "unsupported", "roof", "mid_jump"]) {
    const { bot, ground, state, act } = bank();
    ground.set("0,66,0", "dirt");
    for (const [x, z] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      ground.set([x, 64, z].join(","), "dirt");
      ground.set([x, 65, z].join(","), z === 1 ? "dirt" : "stone");
    }
    ground.set("0,64,2", "grass_block");
    Object.assign(state, {
      active: true, holePos: [0, 64, 0], capPos: [0, 66, 0], surfaceY: 67, dimension: "overworld",
    });
    state.owned.set("0,66,0", "dirt");
    let target;
    const result = await act("exit", { gotoGoal: async g => {
      target = [g.x, g.y, g.z];
      if (situation === "stuck") return;
      bot.entity.position = vec3(0.5, 65, 2.5);
      if (situation === "water") ground.set("0,65,2", "water");
      if (situation === "unsupported") ground.set("0,64,2", "air");
      if (situation === "roof") ground.set("0,69,2", "stone");
      if (situation === "mid_jump") bot.entity.onGround = false;
    }, settleTimeoutMs: 0 });
    assert.deepEqual(target, [0, 65, 2]);
    assert.equal(result.ok, situation === "landed", situation);
  }
});
