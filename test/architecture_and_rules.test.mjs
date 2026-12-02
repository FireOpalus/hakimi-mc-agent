import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vec3 from "vec3";

import * as blockRules from "../src/block_rules.mjs";
import * as worldActions from "../src/world_actions.mjs";
import * as actionsInteract from "../src/actions_interact.mjs";
import { isWearingGoldArmor as survivalGoldCheck } from "../src/survival.mjs";
import { isWearingGoldArmor as combatGoldCheck } from "../src/combat.mjs";
import { isWearingGoldArmor as perceptionGoldCheck, syncBotTelemetry } from "../src/perception.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(__dirname, "../src");

test("isWearingGoldArmor is a single consistent canonical helper across survival, combat, and perception", () => {
  // Same canonical function reference re-exported cleanly
  assert.equal(survivalGoldCheck, combatGoldCheck);
  assert.equal(survivalGoldCheck, perceptionGoldCheck);

  // Null / empty / invalid inputs
  assert.equal(survivalGoldCheck(null), false);
  assert.equal(survivalGoldCheck(undefined), false);
  assert.equal(survivalGoldCheck({}), false);

  // Equipment snapshot objects (including minecraft: prefix and non-gold armor)
  assert.equal(
    perceptionGoldCheck({ head: "", chest: "", legs: "", feet: "golden_boots" }),
    true,
  );
  assert.equal(
    combatGoldCheck({ head: "minecraft:golden_helmet", chest: "", legs: "", feet: "" }),
    true,
  );
  assert.equal(
    survivalGoldCheck({ head: "iron_helmet", chest: "diamond_chestplate", legs: "", feet: "" }),
    false,
  );
  // Non-armor golden item must NOT count as gold armor
  assert.equal(
    survivalGoldCheck({ head: "golden_apple", chest: "", legs: "", feet: "" }),
    false,
  );

  // Mineflayer bot objects (inventory armor slots & entity.equipment array)
  const bareBot = {
    inventory: { slots: new Array(46).fill(null) },
    entity: { equipment: [] },
  };
  assert.equal(combatGoldCheck(bareBot), false);
  assert.equal(perceptionGoldCheck(bareBot), false);

  const slotGoldBot = {
    inventory: {
      slots: Object.assign(new Array(46).fill(null), {
        6: { name: "golden_chestplate", count: 1 },
      }),
    },
    entity: { equipment: [] },
  };
  assert.equal(combatGoldCheck(slotGoldBot), true);
  assert.equal(perceptionGoldCheck(slotGoldBot), true);

  const entityEquipGoldBot = {
    inventory: { slots: new Array(46).fill(null) },
    entity: {
      equipment: [null, null, null, { name: "minecraft:golden_leggings", count: 1 }],
    },
  };
  assert.equal(combatGoldCheck(entityEquipGoldBot), true);
  assert.equal(perceptionGoldCheck(entityEquipGoldBot), true);
});

test("src/*.mjs module dependency graph is a zero-cycle DAG and preserves all world_actions exports", () => {
  const files = fs
    .readdirSync(SRC_DIR)
    .filter((f) => f.endsWith(".mjs"))
    .sort();
  assert.ok(files.length >= 20, "expected full src/*.mjs module set");

  const graph = new Map();
  const importRe = /(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?["']\.\/([^"']+\.mjs)["']/g;
  for (const file of files) {
    const content = fs.readFileSync(path.join(SRC_DIR, file), "utf8");
    const deps = new Set();
    for (const match of content.matchAll(importRe)) {
      deps.add(match[1]);
    }
    graph.set(file, [...deps].sort());
  }

  // DFS 3-color cycle detection
  const state = new Map(); // 0=unvisited, 1=visiting, 2=visited
  const cycles = [];
  function dfs(node, trail) {
    state.set(node, 1);
    for (const dep of graph.get(node) || []) {
      assert.ok(graph.has(dep), `missing local import target ${dep} referenced by ${node}`);
      if (state.get(dep) === 1) {
        cycles.push([...trail.slice(trail.indexOf(dep)), dep]);
      } else if (!state.get(dep)) {
        dfs(dep, [...trail, dep]);
      }
    }
    state.set(node, 2);
  }
  for (const file of files) {
    if (!state.get(file)) dfs(file, [file]);
  }
  assert.deepEqual(cycles, [], `expected 0 circular imports in src/*.mjs, found: ${JSON.stringify(cycles)}`);

  // Verify every previously exported public symbol from world_actions.mjs remains intact
  const requiredWorldActionExports = [
    "MIN_HUNT_COUNT",
    "MAX_HUNT_COUNT",
    "MIN_TRANSFER_COUNT",
    "MAX_TRANSFER_COUNT",
    "HUNT_SEARCH_RADIUS",
    "CHEST_SEARCH_RADIUS",
    "BED_SEARCH_RADIUS",
    "GIVE_MAX_DISTANCE",
    "HUNTABLE_PASSIVE_MOBS",
    "PROTECTED_MOBS",
    "SAFE_PLACEABLE_BLOCKS",
    "PICKAXE_HARVEST_TIER",
    "isBedName",
    "isSafePlaceableBlock",
    "SAFE_UNSTICK_SCAFFOLD_BLOCKS",
    "applySafeMovements",
    "checkHarvestToolTier",
    "hasExposedFace",
    "parseHuntParams",
    "parseChestParams",
    "parsePlaceParams",
    "parseGiveParams",
    "isAnimalFencedOrEnclosed",
    "executeHuntAction",
    "executeSleepAction",
    "selectAutoDepositCandidates",
    "executeChestAction",
    "executePlaceAction",
    "isDirectlyUnderfoot",
    "createShelterState",
    "parseShelterParams",
    "waitForStableGround",
    "executeShelterAction",
    "executeGiveAction",
    "FARM_CROP_SPECS",
    "parseFarmParams",
    "executeFarmAction",
    "INTERACT_MODES",
    "parseInteractParams",
    "executeInteractAction",
  ];
  for (const name of requiredWorldActionExports) {
    assert.ok(
      Object.hasOwn(worldActions, name) && worldActions[name] !== undefined,
      `world_actions.mjs missing required public export: ${name}`,
    );
  }

  // Verify actions_interact.mjs exposes all 7 decomposed mode helpers
  for (const fnName of [
    "interactWaterBucket",
    "interactPlaceWater",
    "interactLightPortal",
    "interactEnterPortal",
    "interactThrowEye",
    "interactReclaimBed",
    "interactReclaimStation",
  ]) {
    assert.equal(typeof actionsInteract[fnName], "function", `missing interact helper ${fnName}`);
  }

  // Verify block_rules.mjs contains full 1.21.5+ foliage & shared placement utilities
  for (const block of ["leaf_litter", "short_dry_grass", "tall_dry_grass", "wildflowers", "bush", "large_fern"]) {
    assert.equal(blockRules.REPLACEABLE_BLOCKS.has(block), true, `REPLACEABLE_BLOCKS missing ${block}`);
    assert.equal(blockRules.isReplaceableBlock({ name: block }), true);
    assert.equal(blockRules.isSafeSolidGround({ name: block }), false);
  }
  assert.equal(blockRules.PLACE_OFFSETS_XZ.length, 24);
});

test("syncBotTelemetry refreshes vitals, inventory, gold armor, and preserves missing vitals when requested", () => {
  const rt = {
    pos: [10, 64, 10],
    health: 18,
    food: 19,
    dimension: "overworld",
    _shelterState: { active: false },
    _combatState: {},
    nowFn: () => 1_000,
    config: { mcAllowedPlayers: [] },
  };
  const bot = {
    username: "HakimiBot",
    entity: { position: vec3(4, 70, -2), isInWater: false },
    health: 15,
    food: 17,
    inventory: {
      slots: Object.assign(new Array(46).fill(null), {
        8: { name: "golden_boots", count: 1 },
        36: { name: "cooked_beef", count: 5 },
      }),
      items: () => [{ name: "cooked_beef", count: 5 }],
      emptySlotCount: () => 35,
    },
    time: { timeOfDay: 1000 },
    entities: {},
    blockAt: () => ({ name: "air" }),
    findBlocks: () => [],
  };

  syncBotTelemetry(rt, bot, { preserveMissingVitals: false });
  assert.deepEqual(rt.pos, [4, 70, -2]);
  assert.equal(rt.health, 15);
  assert.equal(rt.food, 17);
  assert.equal(rt.wearingGoldArmor, true);
  assert.equal(rt.safeFoodCount, 5);
  assert.equal(rt.inShelter, false);

  // When preserveMissingVitals: true, missing bot vitals do not clobber existing rt vitals
  const partialBot = { ...bot, entity: {}, health: undefined, food: undefined };
  syncBotTelemetry(rt, partialBot, { preserveMissingVitals: true });
  assert.deepEqual(rt.pos, [4, 70, -2]);
  assert.equal(rt.health, 15);
  assert.equal(rt.food, 17);
});
