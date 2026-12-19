import assert from "node:assert/strict";
import test from "node:test";
import vec3 from "vec3";
import { executeFarmAction } from "../src/actions_farm.mjs";

function garden(seeds = 3) {
  const cells = new Map([["3,63,1", "water"]]);
  for (const x of [0, 1, 2]) cells.set([x, 63, 1].join(","), "grass_block");
  const stock = { name: "wheat_seeds", count: seeds, type: 295 };
  const hoe = { name: "stone_hoe", count: 1, type: 291 };
  const till = [];
  const bot = {
    game: { dimension: "overworld" },
    entity: { position: vec3(0.5, 64, 0.5), isInWater: false, onGround: true },
    inventory: { items: () => stock.count ? [hoe, stock] : [hoe] },
    blockAt(p) {
      const name = cells.get(p.toArray().join(",")) || "air";
      return { name, position: p, boundingBox: ["air", "water", "wheat"].includes(name) ? "empty" : "block" };
    },
    findBlocks({ matching }) {
      return [...cells.keys()].map(key => vec3(...key.split(",").map(Number)))
        .filter(p => matching(bot.blockAt(p)));
    },
    async equip(item) { bot.heldItem = item; },
    async activateBlock(soil) {
      assert.equal(bot.heldItem, hoe);
      const k = soil.position.toArray().join(",");
      till.push(k);
      cells.set(k, "farmland");
    },
    async placeBlock(soil, face) {
      assert.equal(bot.heldItem, stock);
      assert.equal(soil.name, "farmland");
      cells.set(soil.position.plus(face).toArray().join(","), "wheat");
      stock.count--;
    },
  };
  const farm = () => executeFarmAction(bot, {
    mode: "auto", crop: "wheat", radius: 16, count: 3, walk_only: true,
  });
  return { bot, cells, stock, till, farm };
}

test("reserve sowing confirms seeds on hydrated soil and never tills past the remaining seeds", async () => {
  for (const seeds of [1, 3]) {
    const { farm, cells, stock, till } = garden(seeds);
    const result = await farm();
    assert.equal(result.planted_count, seeds);
    assert.equal(till.length, seeds);
    assert.equal(stock.count, 0);
    assert.equal([...cells.values()].filter(n => n === "wheat").length, seeds);
    assert.ok(result.farm_pos);
  }
});

test("reserve sowing rechecks irrigation, inventory, protected areas and footing", async () => {
  for (const reason of ["dry", "water_below", "water_removed", "lost_seeds", "workbench", "swimming"]) {
    const { bot, cells, stock, till, farm } = garden();
    if (reason === "workbench") cells.set("1,64,2", "crafting_table");
    if (reason === "dry" || reason === "water_below") cells.delete("3,63,1");
    if (reason === "water_below") cells.set("3,62,1", "water");
    bot.equip = async item => {
      bot.heldItem = item;
      if (reason === "water_removed") cells.delete("3,63,1");
      if (reason === "lost_seeds") stock.count = 0;
      if (reason === "swimming") bot.entity.isInWater = true;
    };
    const res = await farm();
    assert.equal(res.ok, false, reason);
    assert.deepEqual(till, [], reason);
  }
});

test("the first planted cell does not exempt a replacement block from protection", async () => {
  const { bot, cells, till, farm } = garden();
  const equip = bot.equip;
  bot.equip = async item => {
    await equip(item);
    if (item.name === "stone_hoe" && till.length === 1) cells.set(till[0], "chest");
  };
  const result = await farm();
  assert.equal(result.planted_count, 2);
  assert.deepEqual(till, ["0,63,1", "2,63,1"]);
  assert.equal(cells.get("0,63,1"), "chest");
});
