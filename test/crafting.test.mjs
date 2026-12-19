import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import vec3 from "vec3";
import { WebSocket } from "ws";
import { createMcBridgeServer } from "../src/index.mjs";
import { executeCraftAction, parseCraftParams, pickBestRecipeAnalysis } from "../src/crafting.mjs";

const VALID_TOKEN = "c".repeat(40);

const ITEMS_TABLE = {
  1: { id: 1, name: "oak_log" },
  2: { id: 2, name: "oak_planks" },
  3: { id: 3, name: "stick" },
  4: { id: 4, name: "coal" },
  5: { id: 5, name: "torch" },
  6: { id: 6, name: "crafting_table" },
  7: { id: 7, name: "iron_ingot" },
  8: { id: 8, name: "iron_pickaxe" },
  9: { id: 9, name: "iron_sword" },
  10: { id: 10, name: "iron_chestplate" },
  11: { id: 11, name: "diamond" },
  12: { id: 12, name: "diamond_pickaxe" },
  13: { id: 13, name: "bedrock" },
};

const ITEMS_BY_NAME = Object.fromEntries(
  Object.values(ITEMS_TABLE).map((it) => [it.name, it]),
);

function makeRecipe(resultName, resultCount, ingredientsObj, requiresTable = false) {
  const delta = [];
  for (const [ingName, qty] of Object.entries(ingredientsObj)) {
    delta.push({ id: ITEMS_BY_NAME[ingName].id, count: -qty });
  }
  delta.push({ id: ITEMS_BY_NAME[resultName].id, count: resultCount });
  return {
    result: { id: ITEMS_BY_NAME[resultName].id, count: resultCount },
    delta,
    requiresTable,
  };
}

const ALL_RECIPES = {
  oak_planks: [makeRecipe("oak_planks", 4, { oak_log: 1 }, false)],
  stick: [makeRecipe("stick", 4, { oak_planks: 2 }, false)],
  torch: [makeRecipe("torch", 4, { coal: 1, stick: 1 }, false)],
  crafting_table: [makeRecipe("crafting_table", 1, { oak_planks: 4 }, false)],
  iron_pickaxe: [makeRecipe("iron_pickaxe", 1, { iron_ingot: 3, stick: 2 }, true)],
  iron_sword: [makeRecipe("iron_sword", 1, { iron_ingot: 2, stick: 1 }, true)],
  iron_chestplate: [makeRecipe("iron_chestplate", 1, { iron_ingot: 8 }, true)],
  diamond_pickaxe: [makeRecipe("diamond_pickaxe", 1, { diamond: 3, stick: 2 }, true)],
};

function createCraftingMockBot({
  items = {},
  blocks = new Map(),
  pos = vec3(10, 64, 10),
  heldItem = null,
} = {}) {
  const bot = new EventEmitter();
  bot.username = "HakimiBot";
  bot.game = { dimension: "overworld" };
  bot.health = 20;
  bot.food = 20;
  bot.entity = { position: pos.clone() };
  bot.entities = {};
  bot.players = {};
  bot.heldItem = heldItem;
  bot.registry = {
    items: ITEMS_TABLE,
    itemsByName: ITEMS_BY_NAME,
    blocksByName: { crafting_table: { id: 58, name: "crafting_table" } },
  };
  bot.craftCalls = [];
  bot.placeCalls = [];
  bot.equipCalls = [];
  bot.gotoCalls = [];

  const slots = new Array(46).fill(null);
  let slotCursor = 9;
  for (const [name, count] of Object.entries(items)) {
    if (count > 0) {
      slots[slotCursor] = { id: ITEMS_BY_NAME[name]?.id ?? 999, name, count };
      slotCursor += 1;
    }
  }

  function getCount(name) {
    let total = 0;
    for (let i = 9; i < 45; i += 1) {
      if (slots[i]?.name === name) total += slots[i].count;
    }
    return total;
  }

  function consumeItem(name, qty) {
    let rem = qty;
    for (let i = 9; i < 45 && rem > 0; i += 1) {
      if (slots[i]?.name === name) {
        const take = Math.min(slots[i].count, rem);
        slots[i].count -= take;
        rem -= take;
        if (slots[i].count <= 0) slots[i] = null;
      }
    }
    if (rem > 0) throw new Error(`missing_${name}`);
  }

  function addItem(name, qty) {
    for (let i = 9; i < 45; i += 1) {
      if (slots[i]?.name === name) {
        slots[i].count += qty;
        return;
      }
    }
    for (let i = 9; i < 45; i += 1) {
      if (!slots[i]) {
        slots[i] = { id: ITEMS_BY_NAME[name]?.id ?? 999, name, count: qty };
        return;
      }
    }
  }

  bot.inventory = {
    inventoryStart: 9,
    inventoryEnd: 45,
    hotbarStart: 36,
    slots,
    items: () => slots.slice(9, 45).filter(Boolean),
    emptySlotCount: () => slots.slice(9, 45).filter((x) => !x).length,
  };

  bot.recipesAll = (itemId, _meta, craftingTable) => {
    const name = ITEMS_TABLE[itemId]?.name;
    const list = ALL_RECIPES[name] || [];
    return craftingTable ? list : list.filter((r) => !r.requiresTable);
  };

  bot.recipesFor = (itemId, _meta, minResultCount, craftingTable) => {
    const candidates = bot.recipesAll(itemId, null, craftingTable);
    return candidates.filter((recipe) => {
      const batches = Math.ceil((minResultCount || 1) / recipe.result.count);
      for (const d of recipe.delta) {
        if (d.count < 0) {
          const ingName = ITEMS_TABLE[d.id].name;
          if (getCount(ingName) < -d.count * batches) return false;
        }
      }
      return true;
    });
  };

  bot.craft = async (recipe, batches = 1, craftingTable = null) => {
    if (recipe.requiresTable && !craftingTable) {
      throw new Error("requires_crafting_table");
    }
    for (const d of recipe.delta) {
      if (d.count < 0) consumeItem(ITEMS_TABLE[d.id].name, -d.count * batches);
    }
    const resName = ITEMS_TABLE[recipe.result.id].name;
    addItem(resName, recipe.result.count * batches);
    bot.craftCalls.push({ item: resName, batches, usedTable: Boolean(craftingTable) });
  };

  bot.equip = async (item, dest) => {
    bot.equipCalls.push({ name: item?.name, dest });
    const slotMap = { head: 5, torso: 6, legs: 7, feet: 8, "off-hand": 45 };
    if (dest === "hand") {
      bot.heldItem = item;
    } else if (slotMap[dest] !== undefined) {
      slots[slotMap[dest]] = item;
    }
  };

  bot.findBlocks = ({ matching, point, maxDistance }) => {
    const origin = point ?? bot.entity.position;
    const hits = [];
    for (const b of blocks.values()) {
      if (matching(b) && origin.distanceTo(b.position) <= maxDistance) {
        hits.push(b.position);
      }
    }
    return hits;
  };

  bot.blockAt = (p) => {
    const key = `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
    return blocks.get(key) ?? null;
  };

  bot.placeBlock = async (refBlock, faceVec) => {
    const placedPos = vec3(
      Math.floor(refBlock.position.x + faceVec.x),
      Math.floor(refBlock.position.y + faceVec.y),
      Math.floor(refBlock.position.z + faceVec.z),
    );
    const heldName = bot.heldItem?.name || "";
    consumeItem(heldName, 1);
    const placed = { name: heldName, position: placedPos, boundingBox: "block" };
    blocks.set(`${placedPos.x},${placedPos.y},${placedPos.z}`, placed);
    bot.placeCalls.push({ item: heldName, pos: [placedPos.x, placedPos.y, placedPos.z], on: refBlock.name });
  };

  bot.pathfinder = {
    goto: async (goal) => {
      bot.gotoCalls.push(goal);
      if (goal && typeof goal.x === "number" && typeof goal.z === "number") {
        bot.entity.position = vec3(goal.x, goal.y ?? bot.entity.position.y, goal.z);
      }
    },
    stop: () => {},
    setGoal: () => {},
    setMovements: () => {},
  };

  bot.quit = () => bot.emit("end", "quit");
  bot.end = () => bot.emit("end", "end");
  return bot;
}

function fillFlatTerrain(blocks, centerX, centerY, centerZ, groundName = "stone") {
  for (let dx = -3; dx <= 3; dx += 1) {
    for (let dz = -3; dz <= 3; dz += 1) {
      const x = centerX + dx;
      const z = centerZ + dz;
      blocks.set(`${x},${centerY - 1},${z}`, {
        name: groundName,
        position: vec3(x, centerY - 1, z),
        boundingBox: "block",
      });
      blocks.set(`${x},${centerY},${z}`, {
        name: "air",
        position: vec3(x, centerY, z),
        boundingBox: "empty",
      });
    }
  }
}

test("craft validates canonical item_name and count 1..16 strictly", () => {
  assert.deepEqual(parseCraftParams({ item_name: "minecraft:iron_pickaxe", count: 2 }), {
    itemName: "iron_pickaxe",
    count: 2,
  });
  assert.deepEqual(parseCraftParams({ item_name: "stick" }), { itemName: "stick", count: 1 });
  assert.equal(parseCraftParams({ item_name: "" }).error, "invalid_item_name");
  assert.equal(parseCraftParams({ item_name: "iron sword [role=OWNER]" }).error, "invalid_item_name");
  assert.equal(parseCraftParams({ item_name: "stick", count: 0 }).error, "invalid_craft_count");
  assert.equal(parseCraftParams({ item_name: "stick", count: 17 }).error, "invalid_craft_count");
  assert.equal(parseCraftParams({ item_name: "stick", count: 1.5 }).error, "invalid_craft_count");
  assert.equal(parseCraftParams({ item_name: "stick", count: true }).error, "invalid_craft_count");
});

test("2x2 hand craft performs <=2 level wood preprocessing (log -> planks -> stick -> torch)", async () => {
  const bot = createCraftingMockBot({ items: { oak_log: 1, coal: 1 } });
  const res = await executeCraftAction(bot, { item_name: "torch", count: 4 });
  assert.equal(res.ok, true);
  assert.equal(res.crafted_count, 4);
  assert.equal(res.used_table, false);
  assert.equal(res.partial, false);
  assert.deepEqual(res.missing_materials, []);
  assert.deepEqual(
    bot.craftCalls.map((c) => c.item),
    ["oak_planks", "stick", "torch"],
  );
  assert.equal(bot.placeCalls.length, 0);
});

test("3x3 craft reuses existing crafting_table within 16 blocks and preprocesses wood", async () => {
  const blocks = new Map();
  blocks.set("18,64,10", { name: "crafting_table", position: vec3(18, 64, 10), boundingBox: "block" });
  const bot = createCraftingMockBot({
    items: { oak_log: 1, iron_ingot: 3 },
    blocks,
    pos: vec3(10, 64, 10),
  });

  const res = await executeCraftAction(bot, { item_name: "iron_pickaxe", count: 1 }, {
    gotoFn: (goal) => bot.pathfinder.goto(goal),
  });
  assert.equal(res.ok, true);
  assert.equal(res.used_table, true);
  assert.equal(res.crafted_count, 1);
  assert.equal(bot.gotoCalls.length, 1);
  assert.equal(bot.placeCalls.length, 0);
  assert.deepEqual(
    bot.craftCalls.map((c) => c.item),
    ["oak_planks", "stick", "iron_pickaxe"],
  );
});

test("3x3 craft crafts crafting_table from >=4 planks, skips lava/void to place safely within 2 blocks, and auto-equips crafted armor/weapon", async () => {
  const blocks = new Map();
  fillFlatTerrain(blocks, 10, 64, 10, "lava"); // surround with lava
  // Put ONE safe solid stone ground block at (11, 63, 11) (within 2 blocks!)
  blocks.set("11,63,11", { name: "stone", position: vec3(11, 63, 11), boundingBox: "block" });

  const bot = createCraftingMockBot({
    items: { oak_planks: 4, iron_ingot: 8 },
    blocks,
    pos: vec3(10, 64, 10),
  });

  const res = await executeCraftAction(bot, { item_name: "iron_chestplate", count: 1 });
  assert.equal(res.ok, true);
  assert.equal(res.used_table, true);
  assert.equal(res.crafted_count, 1);
  assert.deepEqual(bot.placeCalls, [{ item: "crafting_table", pos: [11, 64, 11], on: "stone" }]);
  assert.ok(res.equipped_items.includes("iron_chestplate"));
  assert.equal(bot.inventory.slots[6].name, "iron_chestplate");
});

test("3x3 craft fails cleanly when no safe solid ground within 2 blocks or table >16 blocks with <4 planks", async () => {
  const blocks = new Map();
  fillFlatTerrain(blocks, 10, 64, 10, "lava");
  const bot = createCraftingMockBot({
    items: { crafting_table: 1, iron_ingot: 8 },
    blocks,
    pos: vec3(10, 64, 10),
  });

  const res = await executeCraftAction(bot, { item_name: "iron_chestplate", count: 1 });
  assert.equal(res.ok, false);
  assert.equal(res.reason, "table_placement_failed");
  assert.equal(bot.placeCalls.length, 0);

  // Existing table at distance 20 (>16) must NOT be reused; <4 planks -> no_crafting_table
  const farBlocks = new Map();
  fillFlatTerrain(farBlocks, 10, 64, 10, "stone");
  farBlocks.set("30,64,10", { name: "crafting_table", position: vec3(30, 64, 10), boundingBox: "block" });
  const botFar = createCraftingMockBot({
    items: { oak_planks: 2, iron_ingot: 8 },
    blocks: farBlocks,
    pos: vec3(10, 64, 10),
  });
  const resNoTable = await executeCraftAction(botFar, { item_name: "iron_chestplate", count: 1 });
  assert.equal(resNoTable.ok, false);
  assert.equal(resNoTable.reason, "no_crafting_table");
  assert.equal(botFar.gotoCalls.length, 0);
  assert.deepEqual(resNoTable.missing_materials, [
    { item: "oak_planks", need: 4, have: 2, shortfall: 2 },
  ]);
});

test("craft reports exact missing_materials without wasting/placing crafting_table, and handles partial crafts", async () => {
  const blocks = new Map();
  fillFlatTerrain(blocks, 10, 64, 10, "stone");
  const bot = createCraftingMockBot({
    items: { diamond: 1, stick: 1, crafting_table: 1 },
    blocks,
    pos: vec3(10, 64, 10),
  });

  const miss = await executeCraftAction(bot, { item_name: "diamond_pickaxe", count: 1 });
  assert.equal(miss.ok, false);
  assert.equal(miss.reason, "missing_materials");
  assert.equal(bot.placeCalls.length, 0);
  assert.deepEqual(miss.missing_materials, [
    { item: "diamond", need: 3, have: 1, shortfall: 2 },
    { item: "stick", need: 2, have: 1, shortfall: 1 },
  ]);

  // Partial craft: enough for 1 iron_sword, requested 3
  const bot2 = createCraftingMockBot({
    items: { iron_ingot: 2, stick: 2, crafting_table: 1 },
    blocks,
    pos: vec3(10, 64, 10),
  });
  const partial = await executeCraftAction(bot2, { item_name: "iron_sword", count: 3 });
  assert.equal(partial.ok, true);
  assert.equal(partial.partial, true);
  assert.equal(partial.crafted_count, 1);
  assert.equal(partial.requested_count, 3);
  assert.ok(partial.equipped_items.includes("iron_sword"));
  assert.deepEqual(partial.missing_materials, [
    { item: "iron_ingot", need: 4, have: 0, shortfall: 4 },
    { item: "stick", need: 2, have: 1, shortfall: 1 },
  ]);
});

test("WS integration: craft RPC dispatches end-to-end and returns snapshot + missing_materials", async () => {
  const blocks = new Map();
  fillFlatTerrain(blocks, 10, 64, 10, "stone");
  const server = createMcBridgeServer({
    env: {
      MC_BRIDGE_HOST: "127.0.0.1",
      MC_BRIDGE_PORT: "0",
      MC_BRIDGE_TOKEN: VALID_TOKEN,
      MC_ENABLED: "true",
      MC_HOST: "mock.mc.internal",
      MC_AUTO_CONNECT: "true",
    },
    createBotFn: () => {
      const bot = createCraftingMockBot({
        items: { oak_log: 2, iron_ingot: 2 },
        blocks,
        pos: vec3(10, 64, 10),
      });
      queueMicrotask(() => bot.emit("spawn"));
      return bot;
    },
    snapshotIntervalMs: 5000,
    survivalTickMs: 5000,
  });

  const addr = await server.start();
  const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws`, {
    headers: { Authorization: `Bearer ${VALID_TOKEN}` },
  });
  const queue = [];
  const waiters = [];
  ws.on("message", (raw) => {
    const msg = JSON.parse(raw.toString("utf8"));
    const idx = waiters.findIndex((w) => !w.pred || w.pred(msg));
    if (idx !== -1) {
      const w = waiters.splice(idx, 1)[0];
      clearTimeout(w.t);
      w.res(msg);
      return;
    }
    queue.push(msg);
  });
  const next = (pred) => {
    const idx = queue.findIndex((m) => !pred || pred(m));
    if (idx !== -1) return Promise.resolve(queue.splice(idx, 1)[0]);
    return new Promise((res, rej) => {
      const w = { pred, res, t: setTimeout(() => rej(new Error("timeout")), 3000) };
      waiters.push(w);
    });
  };
  const rpc = (id, action, params) => {
    ws.send(JSON.stringify({ type: "rpc_request", id, action, params }));
    return next((m) => m.type === "rpc_response" && m.id === id);
  };
  await new Promise((r) => ws.once("open", r));

  try {
    await next((m) => m.event === "mc.hello");
    await next((m) => m.event === "mc.snapshot" && m.payload.connected === true);

    const bad = await rpc("c-bad", "mc.dispatch_goal", {
      action_type: "craft",
      item_name: "iron_sword",
      count: 20,
    });
    assert.equal(bad.data.ok, false);
    assert.equal(bad.data.accepted, false);
    assert.equal(bad.data.reason, "invalid_craft_count");

    const ok = await rpc("c-ok", "mc.dispatch_goal", {
      action_type: "craft",
      item_name: "iron_sword",
      count: 1,
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.data.ok, true);
    assert.equal(ok.data.crafted_count, 1);
    assert.equal(ok.data.used_table, true);
    assert.equal(ok.data.snapshot.equipment.main_hand, "iron_sword");

    const noRecipe = await rpc("c-norec", "mc.dispatch_goal", {
      action_type: "craft",
      item_name: "bedrock",
      count: 1,
    });
    assert.equal(noRecipe.data.ok, false);
    assert.equal(noRecipe.data.reason, "no_recipe");

    ws.close();
  } finally {
    await server.close();
  }
});

test("craft sync verification waits for delayed post-close_window inventory sync and rejects silent server rollback", async () => {
  // 1. Delayed async sync: server delivers crafted item 40ms after bot.craft resolves
  const delayedBot = createCraftingMockBot({ items: { oak_log: 1, coal: 1 } });
  const origDelayedCraft = delayedBot.craft.bind(delayedBot);
  delayedBot.craft = async (recipe, batches = 1, table = null) => {
    const resName = ITEMS_TABLE[recipe.result.id].name;
    if (resName === "torch") {
      // Delay inventory mutation by 40ms to simulate Paper async post-close_window sync
      setTimeout(() => {
        void origDelayedCraft(recipe, batches, table);
      }, 40);
      return;
    }
    await origDelayedCraft(recipe, batches, table);
  };
  const okRes = await executeCraftAction(
    delayedBot,
    { item_name: "torch", count: 4 },
    { verifyCraftSync: true, craftSyncTimeoutMs: 200 },
  );
  assert.equal(okRes.ok, true);
  assert.equal(okRes.crafted_count, 4);
  assert.equal(
    delayedBot.inventory.items().find((i) => i.name === "torch")?.count,
    4,
  );

  // 2. Silent rollback: server drops window_click on attempt 1, succeeds on retry attempt 2
  const retryBot = createCraftingMockBot({ items: { oak_planks: 4 } });
  const origRetryCraft = retryBot.craft.bind(retryBot);
  let tableAttempts = 0;
  retryBot.craft = async (recipe, batches = 1, table = null) => {
    tableAttempts += 1;
    if (tableAttempts === 1) {
      // Simulate silent Paper rollback (no error thrown, inventory unchanged)
      return;
    }
    await origRetryCraft(recipe, batches, table);
  };
  const retryRes = await executeCraftAction(
    retryBot,
    { item_name: "crafting_table", count: 1 },
    { verifyCraftSync: true, craftSyncTimeoutMs: 60 },
  );
  assert.equal(retryRes.ok, true);
  assert.equal(retryRes.crafted_count, 1);
  assert.equal(tableAttempts, 2);

  // 3. Persistent silent rollback: never confirms -> must report craft_not_confirmed instead of phantom ok=true
  const ghostBot = createCraftingMockBot({ items: { oak_planks: 4 } });
  ghostBot.craft = async () => {
    // Always silently ignored by server
  };
  const failRes = await executeCraftAction(
    ghostBot,
    { item_name: "crafting_table", count: 1 },
    { verifyCraftSync: true, craftSyncTimeoutMs: 60 },
  );
  assert.equal(failRes.ok, false);
  assert.equal(failRes.reason, "craft_not_confirmed");
  assert.equal(failRes.crafted_count, 0);
});

test("MC 26.1 bed mixed 2x2 re-dye + 3x3 wool/planks recipes craft via table, preprocess logs, and clear junk at 0 free slots", async () => {
  const bedItems = {
    1: { id: 1, name: "oak_log", stackSize: 64 },
    2: { id: 2, name: "oak_planks", stackSize: 64 },
    6: { id: 6, name: "crafting_table", stackSize: 64 },
    20: { id: 20, name: "white_wool", stackSize: 64 },
    21: { id: 21, name: "white_bed", stackSize: 1 },
    22: { id: 22, name: "black_bed", stackSize: 1 },
    23: { id: 23, name: "white_dye", stackSize: 64 },
    24: { id: 24, name: "leaf_litter", stackSize: 64 },
    25: { id: 25, name: "diamond_sword", stackSize: 1 },
  };
  const bedByName = Object.fromEntries(Object.values(bedItems).map((it) => [it.name, it]));
  const mk = (resName, resCnt, ings, reqTable) => ({
    result: { id: bedByName[resName].id, count: resCnt },
    delta: [
      ...Object.entries(ings).map(([k, v]) => ({ id: bedByName[k].id, count: -v })),
      { id: bedByName[resName].id, count: resCnt },
    ],
    requiresTable: reqTable,
  });
  const bedRecipeBook = {
    oak_planks: [mk("oak_planks", 4, { oak_log: 1 }, false)],
    crafting_table: [mk("crafting_table", 1, { oak_planks: 4 }, false)],
    // Exact MC 26.1 prismarine-recipe shape: 1 2x2 re-dye recipe + 3x3 wool+planks recipe
    white_bed: [
      mk("white_bed", 1, { black_bed: 1, white_dye: 1 }, false),
      mk("white_bed", 1, { white_wool: 3, oak_planks: 3 }, true),
    ],
  };

  function makeBedBot({ slotSpecs = [], blocks = new Map(), rejectFullCraft = false } = {}) {
    const bot = new EventEmitter();
    bot.username = "HakimiBot";
    bot.health = 20;
    bot.food = 20;
    bot.entity = { position: vec3(10, 64, 10), yaw: 0, pitch: 0 };
    bot.entities = {};
    bot.players = {};
    bot.heldItem = null;
    bot.registry = {
      items: bedItems,
      itemsByName: bedByName,
      blocksByName: { crafting_table: { id: 58, name: "crafting_table" } },
    };
    bot.craftCalls = [];
    bot.placeCalls = [];
    bot.tossCalls = [];

    const slots = new Array(46).fill(null);
    let cursor = 9;
    for (const spec of slotSpecs) {
      if (cursor >= 45) break;
      const meta = bedByName[spec.name];
      slots[cursor] = { id: meta.id, type: meta.id, name: spec.name, count: spec.count };
      cursor += 1;
    }

    const getCount = (name) =>
      slots.slice(9, 45).reduce((acc, s) => acc + (s?.name === name ? s.count : 0), 0);
    const consume = (name, qty) => {
      let rem = qty;
      for (let i = 9; i < 45 && rem > 0; i += 1) {
        if (slots[i]?.name === name) {
          const take = Math.min(slots[i].count, rem);
          slots[i].count -= take;
          rem -= take;
          if (slots[i].count <= 0) slots[i] = null;
        }
      }
      if (rem > 0) throw new Error(`missing_${name}`);
    };
    const add = (name, qty) => {
      const maxStack = bedByName[name]?.stackSize ?? 64;
      if (maxStack > 1) {
        for (let i = 9; i < 45; i += 1) {
          if (slots[i]?.name === name && slots[i].count + qty <= maxStack) {
            slots[i].count += qty;
            return true;
          }
        }
      }
      for (let i = 9; i < 45; i += 1) {
        if (!slots[i]) {
          slots[i] = { id: bedByName[name].id, type: bedByName[name].id, name, count: qty };
          return true;
        }
      }
      return false;
    };

    bot.inventory = {
      inventoryStart: 9,
      inventoryEnd: 45,
      hotbarStart: 36,
      slots,
      items: () => slots.slice(9, 45).filter(Boolean),
      emptySlotCount: () => slots.slice(9, 45).filter((x) => !x).length,
    };
    bot.recipesAll = (id, _m, table) => {
      const list = bedRecipeBook[bedItems[id]?.name] || [];
      return table ? list : list.filter((r) => !r.requiresTable);
    };
    bot.recipesFor = (id, _m, minCnt, table) =>
      bot.recipesAll(id, null, table).filter((r) => {
        const batches = Math.ceil((minCnt || 1) / r.result.count);
        return r.delta.every((d) => d.count >= 0 || getCount(bedItems[d.id].name) >= -d.count * batches);
      });
    bot.craft = async (recipe, batches = 1, table = null) => {
      if (recipe.requiresTable && !table) throw new Error("requires_crafting_table");
      const resName = bedItems[recipe.result.id].name;
      if (rejectFullCraft && bot.inventory.emptySlotCount() === 0 && (bedByName[resName]?.stackSize ?? 64) === 1) {
        throw new Error("inventory_full");
      }
      for (const d of recipe.delta) {
        if (d.count < 0) consume(bedItems[d.id].name, -d.count * batches);
      }
      if (!add(resName, recipe.result.count * batches)) {
        throw new Error("inventory_full");
      }
      bot.craftCalls.push({ item: resName, batches, usedTable: Boolean(table) });
    };
    bot.equip = async (item) => {
      bot.heldItem = item;
    };
    bot.look = async () => {};
    bot.lookAt = async () => {};
    bot.toss = async (type, _meta, count) => {
      const name = bedItems[type]?.name;
      consume(name, count);
      bot.tossCalls.push({ name, count });
    };
    bot.findBlocks = ({ matching, point, maxDistance }) => {
      const origin = point ?? bot.entity.position;
      const out = [];
      for (const b of blocks.values()) {
        if (matching(b) && origin.distanceTo(b.position) <= maxDistance) out.push(b.position);
      }
      return out;
    };
    bot.blockAt = (p) => blocks.get(`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`) ?? null;
    bot.placeBlock = async (ref, face) => {
      const pos = vec3(Math.floor(ref.position.x + face.x), Math.floor(ref.position.y + face.y), Math.floor(ref.position.z + face.z));
      const held = bot.heldItem?.name || "";
      consume(held, 1);
      blocks.set(`${pos.x},${pos.y},${pos.z}`, { name: held, position: pos, boundingBox: "block" });
      bot.placeCalls.push({ item: held, pos: [pos.x, pos.y, pos.z] });
    };
    return bot;
  }

  const flatGround = () => {
    const m = new Map();
    for (let dx = -3; dx <= 3; dx += 1) {
      for (let dz = -3; dz <= 3; dz += 1) {
        m.set(`${10 + dx},63,${10 + dz}`, { name: "grass_block", position: vec3(10 + dx, 63, 10 + dz), boundingBox: "block" });
        // The full-pack preflight checks the toss arc above head height.
        for (const y of [64, 65, 66]) {
          m.set(`${10 + dx},${y},${10 + dz}`, { name: "air", position: vec3(10 + dx, y, 10 + dz), boundingBox: "empty" });
        }
      }
    }
    return m;
  };

  // 1a. Live prod exact case: white_wool:3 + oak_planks:8 + oak_log:4 + crafting_table:1
  const bot1 = makeBedBot({
    slotSpecs: [
      { name: "white_wool", count: 3 },
      { name: "oak_planks", count: 8 },
      { name: "oak_log", count: 4 },
      { name: "crafting_table", count: 1 },
    ],
    blocks: flatGround(),
  });
  const res1 = await executeCraftAction(bot1, { item_name: "white_bed", count: 1 });
  assert.equal(res1.ok, true);
  assert.equal(res1.used_table, true);
  assert.equal(res1.crafted_count, 1);
  assert.equal(bot1.placeCalls.length, 1);

  // 1b. Wood preprocessing from oak_log:2 (no planks, no crafting_table) -> planks -> table -> white_bed
  const bot2 = makeBedBot({
    slotSpecs: [
      { name: "white_wool", count: 3 },
      { name: "oak_log", count: 2 },
    ],
    blocks: flatGround(),
  });
  const res2 = await executeCraftAction(bot2, { item_name: "white_bed", count: 1 });
  assert.equal(res2.ok, true);
  assert.equal(res2.used_table, true);
  assert.equal(res2.crafted_count, 1);
  assert.ok(bot2.craftCalls.some((c) => c.item === "oak_planks"));
  assert.ok(bot2.craftCalls.some((c) => c.item === "crafting_table"));
  assert.ok(bot2.craftCalls.some((c) => c.item === "white_bed" && c.usedTable));

  // 1c. Missing 1 log for table+bed reports wood_shortfall_logs (NOT black_bed + white_dye)
  const bot3 = makeBedBot({
    slotSpecs: [
      { name: "white_wool", count: 3 },
      { name: "oak_log", count: 1 },
    ],
    blocks: flatGround(),
  });
  const res3 = await executeCraftAction(bot3, { item_name: "white_bed", count: 1 });
  assert.equal(res3.ok, false);
  assert.equal(res3.reason, "missing_materials");
  assert.equal(res3.wood_shortfall_logs, 1);
  assert.ok(res3.missing_materials.some((m) => m.item === "oak_planks"));
  assert.ok(!res3.missing_materials.some((m) => m.item === "white_dye"));

  // 1d. free_slots === 0 with nearby crafting_table and junk clears junk before crafting non-stacking white_bed
  const groundWithTable = flatGround();
  groundWithTable.set("11,64,10", { name: "crafting_table", position: vec3(11, 64, 10), boundingBox: "block" });
  const fullJunkSlots = [
    { name: "white_wool", count: 4 },
    { name: "oak_planks", count: 8 },
    ...Array.from({ length: 34 }, () => ({ name: "leaf_litter", count: 64 })),
  ];
  const bot4 = makeBedBot({ slotSpecs: fullJunkSlots, blocks: groundWithTable, rejectFullCraft: true });
  assert.equal(bot4.inventory.emptySlotCount(), 0);
  const res4 = await executeCraftAction(bot4, { item_name: "white_bed", count: 1 });
  assert.equal(res4.ok, true);
  assert.equal(res4.crafted_count, 1);
  assert.ok(bot4.tossCalls.some((t) => t.name === "leaf_litter"));

  // 1e. free_slots === 0 with NO droppable junk reports inventory_full cleanly
  const fullValuableSlots = [
    { name: "white_wool", count: 4 },
    { name: "oak_planks", count: 8 },
    ...Array.from({ length: 34 }, () => ({ name: "diamond_sword", count: 1 })),
  ];
  const bot5 = makeBedBot({ slotSpecs: fullValuableSlots, blocks: groundWithTable, rejectFullCraft: true });
  const res5 = await executeCraftAction(bot5, { item_name: "white_bed", count: 1 });
  assert.equal(res5.ok, false);
  assert.equal(res5.reason, "inventory_full");
  assert.equal(bot5.tossCalls.length, 0);
});

test("crafting reliability: no fake table on silent Paper rejection, post-goto distance check, multi-batch sync, and station_pos", async () => {
  // 1. Silent Paper rejection on crafting_table placement must NOT fabricate a fake block object
  const silentBlocks = new Map();
  fillFlatTerrain(silentBlocks, 10, 64, 10, "stone");
  const silentBot = createCraftingMockBot({
    items: { crafting_table: 1, iron_ingot: 8 },
    blocks: silentBlocks,
    pos: vec3(10, 64, 10),
  });
  silentBot.placeBlock = async () => {
    // Paper silently drops placement without throwing or creating a crafting_table block
  };
  const silentRes = await executeCraftAction(
    silentBot,
    { item_name: "iron_chestplate", count: 1 },
    { placeVerifyTimeoutMs: 20, placeVerifyPollMs: 10 },
  );
  assert.equal(silentRes.ok, false);
  assert.equal(silentRes.reason, "table_placement_failed");
  assert.equal(silentBot.craftCalls.length, 0);

  // 1b. Delayed block_update within verify window confirms real placement and returns station_pos
  const delayedPlaceBlocks = new Map();
  fillFlatTerrain(delayedPlaceBlocks, 10, 64, 10, "lava");
  delayedPlaceBlocks.set("11,63,10", { name: "stone", position: vec3(11, 63, 10), boundingBox: "block" });
  const delayedPlaceBot = createCraftingMockBot({
    items: { crafting_table: 1, iron_ingot: 8 },
    blocks: delayedPlaceBlocks,
    pos: vec3(10, 64, 10),
  });
  const origDelayedPlace = delayedPlaceBot.placeBlock.bind(delayedPlaceBot);
  delayedPlaceBot.placeBlock = async (ref, face) => {
    setTimeout(() => {
      void origDelayedPlace(ref, face);
    }, 25);
  };
  const delayedPlaceRes = await executeCraftAction(
    delayedPlaceBot,
    { item_name: "iron_chestplate", count: 1 },
    { placeVerifyTimeoutMs: 150, placeVerifyPollMs: 10 },
  );
  assert.equal(delayedPlaceRes.ok, true);
  assert.equal(delayedPlaceRes.placed_table, true);
  assert.deepEqual(delayedPlaceRes.station_pos, { x: 11, y: 64, z: 10 });

  // 2. Post-gotoFn distance check: if gotoFn stops > 4.5m from remote table, mark unreachable and fall back locally
  const farTableBlocks = new Map();
  fillFlatTerrain(farTableBlocks, 10, 64, 10, "stone");
  farTableBlocks.set("20,64,10", { name: "crafting_table", position: vec3(20, 64, 10), boundingBox: "block" });
  const shortGotoBot = createCraftingMockBot({
    items: { oak_planks: 4, iron_ingot: 8 },
    blocks: farTableBlocks,
    pos: vec3(10, 64, 10),
  });
  const markedUnreachable = [];
  const shortGotoRes = await executeCraftAction(
    shortGotoBot,
    { item_name: "iron_chestplate", count: 1 },
    {
      gotoFn: async () => {
        // Stops 8 blocks away (> 4.5m reach)
        shortGotoBot.entity.position = vec3(12, 64, 10);
      },
      markUnreachableFn: (pos) => markedUnreachable.push([pos.x, pos.y, pos.z]),
      placeVerifyTimeoutMs: 40,
      placeVerifyPollMs: 10,
    },
  );
  assert.equal(shortGotoRes.ok, true);
  assert.equal(shortGotoRes.placed_table, true);
  assert.deepEqual(markedUnreachable, [[20, 64, 10]]);
  assert.ok(shortGotoRes.station_pos && typeof shortGotoRes.station_pos.x === "number");

  // 3. Multi-batch craft sync confirmation waits for full expected delta (>= 8) without over-crafting
  const streamBot = createCraftingMockBot({
    items: { coal: 4, stick: 4 },
    pos: vec3(10, 64, 10),
  });
  const origStreamCraft = streamBot.craft.bind(streamBot);
  let torchCraftCalls = 0;
  streamBot.craft = async (recipe, batches = 1, table = null) => {
    const resName = ITEMS_TABLE[recipe.result.id].name;
    if (resName === "torch") {
      torchCraftCalls += 1;
      // Deliver 2 batches incrementally: +4 at 15ms, +4 at 45ms
      setTimeout(() => {
        void origStreamCraft(recipe, 1, table);
      }, 15);
      setTimeout(() => {
        void origStreamCraft(recipe, batches - 1, table);
      }, 45);
      return;
    }
    await origStreamCraft(recipe, batches, table);
  };
  const streamRes = await executeCraftAction(
    streamBot,
    { item_name: "torch", count: 8 },
    { verifyCraftSync: true, craftSyncTimeoutMs: 200 },
  );
  assert.equal(streamRes.ok, true);
  assert.equal(streamRes.crafted_count, 8);
  assert.equal(torchCraftCalls, 1);
  assert.equal(
    streamBot.inventory.items().find((i) => i.name === "torch")?.count,
    8,
  );
});

test("stone recipe tiebreaker prefers cobblestone in Overworld Y>=0, cobbled_deepslate below Y=0, and blackstone in Nether", async () => {
  const furnaceRecipes = [
    { result: { id: 961, count: 1 }, requiresTable: true, delta: [{ id: 901, count: -8 }, { id: 961, count: 1 }] }, // cobbled_deepslate first (MC 26.1 order!)
    { result: { id: 961, count: 1 }, requiresTable: true, delta: [{ id: 902, count: -8 }, { id: 961, count: 1 }] }, // blackstone second
    { result: { id: 961, count: 1 }, requiresTable: true, delta: [{ id: 900, count: -8 }, { id: 961, count: 1 }] }, // cobblestone last
  ];
  const makeStoneBot = ({ y, dim, items = {} }) => {
    const bot = createCraftingMockBot({ items, pos: vec3(0, y, 0) });
    bot.game = { dimension: dim };
    bot.registry.items[961] = { id: 961, name: "furnace" };
    bot.registry.items[900] = { id: 900, name: "cobblestone" };
    bot.registry.items[901] = { id: 901, name: "cobbled_deepslate" };
    bot.registry.items[902] = { id: 902, name: "blackstone" };
    bot.registry.itemsByName.furnace = bot.registry.items[961];
    bot.registry.itemsByName.cobblestone = bot.registry.items[900];
    bot.registry.itemsByName.cobbled_deepslate = bot.registry.items[901];
    bot.registry.itemsByName.blackstone = bot.registry.items[902];
    const origAll = bot.recipesAll.bind(bot);
    bot.recipesAll = (id, meta, table) => (id === 961 ? furnaceRecipes : origAll(id, meta, table));
    return bot;
  };

  // Overworld Y=64 with 0 stone -> reports missing cobblestone (NOT cobbled_deepslate!)
  const owBot = makeStoneBot({ y: 64, dim: "minecraft:overworld" });
  const owBest = pickBestRecipeAnalysis(furnaceRecipes, owBot, 1, new Map());
  assert.deepEqual(owBest.missing, [{ item: "cobblestone", need: 8, have: 0, shortfall: 8 }]);

  // Overworld deep cave Y=-32 with 0 stone -> reports missing cobbled_deepslate
  const deepBot = makeStoneBot({ y: -32, dim: "minecraft:overworld" });
  const deepBest = pickBestRecipeAnalysis(furnaceRecipes, deepBot, 1, new Map());
  assert.deepEqual(deepBest.missing, [{ item: "cobbled_deepslate", need: 8, have: 0, shortfall: 8 }]);

  // Nether with 0 stone -> reports missing blackstone
  const netherBot = makeStoneBot({ y: 40, dim: "minecraft:the_nether" });
  const netherBest = pickBestRecipeAnalysis(furnaceRecipes, netherBot, 1, new Map());
  assert.deepEqual(netherBest.missing, [{ item: "blackstone", need: 8, have: 0, shortfall: 8 }]);

  // Holding partial cobbled_deepslate at Y=64 still picks cobbled_deepslate (lower shortfall wins over tiebreaker!)
  const partialDeepBest = pickBestRecipeAnalysis(furnaceRecipes, owBot, 1, new Map([["cobbled_deepslate", 5]]));
  assert.deepEqual(partialDeepBest.missing, [{ item: "cobbled_deepslate", need: 8, have: 5, shortfall: 3 }]);

  // onPlacedPos fires ONLY when placing a new crafting_table, NOT when borrowing an existing one
  const placedCb = [];
  const placeBlocks = new Map();
  fillFlatTerrain(placeBlocks, 0, 64, 0, "stone");
  const placeBot = createCraftingMockBot({
    items: { crafting_table: 1, iron_ingot: 8 },
    blocks: placeBlocks,
    pos: vec3(0, 64, 0),
  });
  const placeRes = await executeCraftAction(
    placeBot,
    { item_name: "iron_chestplate", count: 1 },
    { onPlacedPos: (p) => placedCb.push(p), placeVerifyTimeoutMs: 40, placeVerifyPollMs: 10 },
  );
  assert.equal(placeRes.ok, true);
  assert.equal(placeRes.placed_table, true);
  assert.equal(placedCb.length, 1);
  assert.deepEqual(placeRes.placed_stations, [placedCb[0]]);

  const borrowCb = [];
  const borrowRes = await executeCraftAction(
    placeBot,
    { item_name: "iron_chestplate", count: 1 },
    { onPlacedPos: (p) => borrowCb.push(p) },
  );
  assert.equal(borrowRes.placed_table, undefined);
  assert.equal(borrowCb.length, 0);
});
