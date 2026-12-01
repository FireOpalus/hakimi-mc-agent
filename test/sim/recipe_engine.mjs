/**
 * Real minecraft-data("26.1") registry, vanilla 887-item recipe compiler,
 * smelting table, food table, and tool-tier-enforced block loot table.
 */
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const mcDataLoader = require("minecraft-data");
const PrismarineBlock = require("prismarine-block");

export const SIM_MC_VERSION = "26.1";

let cachedRegistry = null;
let cachedBlockClass = null;
let cachedRecipesByItemId = null;

export function getSimRegistry() {
  if (!cachedRegistry) {
    cachedRegistry = mcDataLoader(SIM_MC_VERSION);
  }
  return cachedRegistry;
}

export function getSimBlockClass() {
  if (!cachedBlockClass) {
    cachedBlockClass = PrismarineBlock(getSimRegistry());
  }
  return cachedBlockClass;
}

function compileSingleRawRecipe(raw) {
  if (!raw || !raw.result || !Number.isInteger(raw.result.id)) return null;
  const counts = new Map();
  let requiresTable = false;

  if (Array.isArray(raw.inShape)) {
    const rows = raw.inShape.length;
    let maxCols = 0;
    for (const row of raw.inShape) {
      if (!Array.isArray(row)) continue;
      if (row.length > maxCols) maxCols = row.length;
      for (const cell of row) {
        if (Number.isInteger(cell)) {
          counts.set(cell, (counts.get(cell) || 0) + 1);
        }
      }
    }
    requiresTable = rows > 2 || maxCols > 2;
  } else if (Array.isArray(raw.ingredients)) {
    let totalIng = 0;
    for (const cell of raw.ingredients) {
      if (Number.isInteger(cell)) {
        counts.set(cell, (counts.get(cell) || 0) + 1);
        totalIng += 1;
      }
    }
    requiresTable = totalIng > 4;
  } else {
    return null;
  }

  const resultId = raw.result.id;
  const resultCount = Math.max(1, Number(raw.result.count) || 1);
  const delta = [];
  for (const [id, qty] of counts.entries()) {
    delta.push({ id, metadata: null, count: -qty });
  }
  delta.push({ id: resultId, metadata: null, count: resultCount });

  return {
    result: { id: resultId, metadata: null, count: resultCount },
    inShape: raw.inShape ?? null,
    ingredients: raw.ingredients ?? null,
    delta,
    requiresTable,
  };
}

export function getCompiledRecipesByItemId() {
  if (cachedRecipesByItemId) return cachedRecipesByItemId;
  const registry = getSimRegistry();
  const map = new Map();
  for (const [rawId, list] of Object.entries(registry.recipes || {})) {
    const id = Number(rawId);
    if (!Number.isInteger(id) || !Array.isArray(list)) continue;
    const compiled = [];
    for (const raw of list) {
      const rec = compileSingleRawRecipe(raw);
      if (rec) compiled.push(rec);
    }
    if (compiled.length > 0) {
      map.set(id, compiled);
    }
  }
  cachedRecipesByItemId = map;
  return map;
}

export function recipesAllFor(itemId, craftingTable = null) {
  const all = getCompiledRecipesByItemId().get(Number(itemId)) || [];
  if (craftingTable) return all.slice();
  return all.filter((r) => !r.requiresTable);
}

export function recipesForInventory(itemId, minResultCount, craftingTable, countByIdFn) {
  const candidates = recipesAllFor(itemId, craftingTable);
  const want = Math.max(1, Number(minResultCount) || 1);
  return candidates.filter((recipe) => {
    const batches = Math.max(1, Math.ceil(want / recipe.result.count));
    for (const d of recipe.delta) {
      if (d.count < 0 && countByIdFn(d.id) < -d.count * batches) {
        return false;
      }
    }
    return true;
  });
}

export const SMELT_OUTPUT_MAP = Object.freeze({
  raw_iron: "iron_ingot",
  iron_ore: "iron_ingot",
  deepslate_iron_ore: "iron_ingot",
  raw_gold: "gold_ingot",
  gold_ore: "gold_ingot",
  deepslate_gold_ore: "gold_ingot",
  raw_copper: "copper_ingot",
  copper_ore: "copper_ingot",
  cobblestone: "stone",
  sand: "glass",
  oak_log: "charcoal",
  birch_log: "charcoal",
  spruce_log: "charcoal",
  jungle_log: "charcoal",
  acacia_log: "charcoal",
  dark_oak_log: "charcoal",
  cherry_log: "charcoal",
  mangrove_log: "charcoal",
  pale_oak_log: "charcoal",
  beef: "cooked_beef",
  porkchop: "cooked_porkchop",
  mutton: "cooked_mutton",
  chicken: "cooked_chicken",
  rabbit: "cooked_rabbit",
  cod: "cooked_cod",
  salmon: "cooked_salmon",
  potato: "baked_potato",
  kelp: "dried_kelp",
  netherrack: "nether_brick",
  ancient_debris: "netherite_scrap",
});

export const FUEL_CAPACITY_ITEMS = Object.freeze({
  coal_block: 80,
  blaze_rod: 12,
  coal: 8,
  charcoal: 8,
  oak_planks: 1.5,
  birch_planks: 1.5,
  spruce_planks: 1.5,
  jungle_planks: 1.5,
  acacia_planks: 1.5,
  dark_oak_planks: 1.5,
  cherry_planks: 1.5,
  mangrove_planks: 1.5,
  pale_oak_planks: 1.5,
  oak_log: 1.5,
  birch_log: 1.5,
  spruce_log: 1.5,
  stick: 0.5,
});

export const TOXIC_FOOD_NAMES = new Set([
  "rotten_flesh",
  "spider_eye",
  "pufferfish",
  "poisonous_potato",
  "chorus_fruit",
  "suspicious_stew",
]);

export const FOOD_STATS = Object.freeze({
  cooked_beef: { food: 8, saturation: 12.8 },
  cooked_porkchop: { food: 8, saturation: 12.8 },
  cooked_mutton: { food: 6, saturation: 9.6 },
  cooked_chicken: { food: 6, saturation: 7.2 },
  cooked_rabbit: { food: 5, saturation: 6.0 },
  cooked_cod: { food: 5, saturation: 6.0 },
  cooked_salmon: { food: 6, saturation: 9.6 },
  baked_potato: { food: 5, saturation: 6.0 },
  bread: { food: 5, saturation: 6.0 },
  golden_carrot: { food: 6, saturation: 14.4 },
  golden_apple: { food: 4, saturation: 9.6 },
  apple: { food: 4, saturation: 2.4 },
  carrot: { food: 3, saturation: 3.6 },
  melon_slice: { food: 2, saturation: 1.2 },
  sweet_berries: { food: 2, saturation: 0.4 },
  glow_berries: { food: 2, saturation: 0.4 },
  pumpkin_pie: { food: 8, saturation: 4.8 },
  cookie: { food: 2, saturation: 0.4 },
  dried_kelp: { food: 1, saturation: 0.6 },
  beef: { food: 3, saturation: 1.8 },
  porkchop: { food: 3, saturation: 1.8 },
  mutton: { food: 2, saturation: 1.2 },
  chicken: { food: 2, saturation: 1.2 },
  rabbit: { food: 3, saturation: 1.8 },
  potato: { food: 1, saturation: 0.6 },
  rotten_flesh: { food: 4, saturation: 0.8, toxic: true },
  spider_eye: { food: 2, saturation: 3.2, toxic: true },
  pufferfish: { food: 1, saturation: 0.2, toxic: true },
  poisonous_potato: { food: 2, saturation: 1.2, toxic: true },
});

const PICKAXE_TIER = Object.freeze({
  wooden_pickaxe: 1,
  golden_pickaxe: 1,
  stone_pickaxe: 2,
  iron_pickaxe: 3,
  diamond_pickaxe: 4,
  netherite_pickaxe: 5,
});

const BLOCK_MIN_PICKAXE_TIER = Object.freeze({
  stone: 1,
  cobblestone: 1,
  deepslate: 1,
  cobbled_deepslate: 1,
  netherrack: 1,
  nether_bricks: 1,
  end_stone: 1,
  granite: 1,
  diorite: 1,
  andesite: 1,
  furnace: 1,
  smoker: 1,
  blast_furnace: 1,
  coal_ore: 1,
  deepslate_coal_ore: 1,
  copper_ore: 2,
  deepslate_copper_ore: 2,
  iron_ore: 2,
  deepslate_iron_ore: 2,
  lapis_ore: 2,
  deepslate_lapis_ore: 2,
  gold_ore: 3,
  deepslate_gold_ore: 3,
  redstone_ore: 3,
  deepslate_redstone_ore: 3,
  diamond_ore: 3,
  deepslate_diamond_ore: 3,
  emerald_ore: 3,
  deepslate_emerald_ore: 3,
  obsidian: 4,
  crying_obsidian: 4,
  ancient_debris: 4,
});

const BLOCK_DROP_OVERRIDES = Object.freeze({
  stone: [{ name: "cobblestone", count: 1 }],
  deepslate: [{ name: "cobbled_deepslate", count: 1 }],
  grass_block: [{ name: "dirt", count: 1 }],
  coal_ore: [{ name: "coal", count: 1 }],
  deepslate_coal_ore: [{ name: "coal", count: 1 }],
  iron_ore: [{ name: "raw_iron", count: 1 }],
  deepslate_iron_ore: [{ name: "raw_iron", count: 1 }],
  copper_ore: [{ name: "raw_copper", count: 2 }],
  deepslate_copper_ore: [{ name: "raw_copper", count: 2 }],
  gold_ore: [{ name: "raw_gold", count: 1 }],
  deepslate_gold_ore: [{ name: "raw_gold", count: 1 }],
  diamond_ore: [{ name: "diamond", count: 1 }],
  deepslate_diamond_ore: [{ name: "diamond", count: 1 }],
  emerald_ore: [{ name: "emerald", count: 1 }],
  deepslate_emerald_ore: [{ name: "emerald", count: 1 }],
  redstone_ore: [{ name: "redstone", count: 4 }],
  deepslate_redstone_ore: [{ name: "redstone", count: 4 }],
  nether_quartz_ore: [{ name: "quartz", count: 1 }],
  nether_gold_ore: [{ name: "gold_nugget", count: 4 }],
  ancient_debris: [{ name: "ancient_debris", count: 1 }],
  glass: [],
  short_grass: [{ name: "wheat_seeds", count: 1 }],
  tall_grass: [{ name: "wheat_seeds", count: 1 }],
});

export function getPickaxeTier(itemName) {
  return PICKAXE_TIER[String(itemName || "")] || 0;
}

export function getRequiredPickaxeTier(blockName) {
  return BLOCK_MIN_PICKAXE_TIER[String(blockName || "")] || 0;
}

/**
 * Compute real vanilla block drops given block name, properties, held tool, and seeded RNG.
 * Enforces real tool-tier requirements: wrong pickaxe breaks block and drops NOTHING.
 */
export function resolveBlockDrops(blockName, heldToolName = "", { properties = {}, rng = Math.random } = {}) {
  const name = String(blockName || "");
  if (!name || name === "air" || name === "cave_air" || name === "void_air" || name === "bedrock" || name === "water" || name === "lava" || name === "nether_portal") {
    return [];
  }
  const reqTier = getRequiredPickaxeTier(name);
  if (reqTier > 0 && getPickaxeTier(heldToolName) < reqTier) {
    return [];
  }
  if (name === "wheat") {
    const age = Number(properties.age ?? 7);
    if (age >= 7) {
      return [
        { name: "wheat", count: 1 },
        { name: "wheat_seeds", count: 2 },
      ];
    }
    return [{ name: "wheat_seeds", count: 1 }];
  }
  if (name === "carrots") {
    const age = Number(properties.age ?? 7);
    return [{ name: "carrot", count: age >= 7 ? 3 : 1 }];
  }
  if (name === "potatoes") {
    const age = Number(properties.age ?? 7);
    return [{ name: "potato", count: age >= 7 ? 3 : 1 }];
  }
  if (name === "beetroots") {
    const age = Number(properties.age ?? 3);
    return age >= 3
      ? [
          { name: "beetroot", count: 1 },
          { name: "beetroot_seeds", count: 2 },
        ]
      : [{ name: "beetroot_seeds", count: 1 }];
  }
  if (name === "gravel") {
    return rng() < 0.25 ? [{ name: "flint", count: 1 }] : [{ name: "gravel", count: 1 }];
  }
  if (name.endsWith("_leaves")) {
    if (name === "oak_leaves" && rng() < 0.12) {
      return [{ name: "apple", count: 1 }];
    }
    return rng() < 0.15 ? [{ name: "oak_sapling", count: 1 }] : [];
  }
  if (name === "wall_torch" || name === "torch") {
    return [{ name: "torch", count: 1 }];
  }
  if (Object.hasOwn(BLOCK_DROP_OVERRIDES, name)) {
    return BLOCK_DROP_OVERRIDES[name].map((d) => ({ ...d }));
  }
  const registry = getSimRegistry();
  if (registry.itemsByName[name]) {
    return [{ name, count: 1 }];
  }
  return [];
}
