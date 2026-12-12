import { normalizeCanonicalItemId } from "./protocol.mjs";
import { isBedName } from "./block_rules.mjs";
import { collectEquipmentSnapshot } from "./survival.mjs";
import { countInventoryByName, getPlanksForLog, isPlanksName } from "./crafting.mjs";

export const MIN_ACQUIRE_COUNT = 1;
export const MAX_ACQUIRE_COUNT = 16;
export const MAX_ACQUIRE_DEPTH = 6;
export const MAX_ACQUIRE_STEPS = 12;

export const OVERWORLD_LOG_BLOCKS = Object.freeze([
  "oak_log",
  "birch_log",
  "spruce_log",
  "jungle_log",
  "acacia_log",
  "dark_oak_log",
  "mangrove_log",
  "cherry_log",
  "pale_oak_log",
]);

export const NETHER_STEM_BLOCKS = Object.freeze([
  "crimson_stem",
  "warped_stem",
]);

export const OVERWORLD_LOG_SET = new Set(OVERWORLD_LOG_BLOCKS);
export const LOG_SPECIES_SET = new Set([...OVERWORLD_LOG_BLOCKS, ...NETHER_STEM_BLOCKS]);

export const PLANKS_TO_SOURCE_LOGS = Object.freeze({
  crimson_planks: Object.freeze(["crimson_stem", "stripped_crimson_stem", "crimson_hyphae"]),
  warped_planks: Object.freeze(["warped_stem", "stripped_warped_stem", "warped_hyphae"]),
});

export const WOOL_COLORS = Object.freeze([
  "white",
  "light_gray",
  "gray",
  "black",
  "brown",
  "red",
  "orange",
  "yellow",
  "lime",
  "green",
  "cyan",
  "light_blue",
  "blue",
  "purple",
  "magenta",
  "pink",
]);

export const BED_NAMES = new Set(WOOL_COLORS.map((c) => `${c}_bed`));

export const ACQUIRE_CRAFT_RECIPES = Object.freeze({
  crafting_table: Object.freeze({ planks: 4, needsTable: false, yield: 1 }),
  stick: Object.freeze({ planks: 2, needsTable: false, yield: 4 }),
  chest: Object.freeze({ planks: 8, needsTable: true, yield: 1, sameSpeciesPlanks: true }),
  wooden_pickaxe: Object.freeze({ planks: 3, stick: 2, needsTable: true, yield: 1, sameSpeciesPlanks: true }),
  wooden_sword: Object.freeze({ planks: 2, stick: 1, needsTable: true, yield: 1, sameSpeciesPlanks: true }),
  wooden_axe: Object.freeze({ planks: 3, stick: 2, needsTable: true, yield: 1, sameSpeciesPlanks: true }),
  wooden_shovel: Object.freeze({ planks: 1, stick: 2, needsTable: true, yield: 1, sameSpeciesPlanks: true }),
  wooden_hoe: Object.freeze({ planks: 2, stick: 2, needsTable: true, yield: 1, sameSpeciesPlanks: true }),
  stone_pickaxe: Object.freeze({ cobblestone: 3, stick: 2, needsTable: true, yield: 1 }),
  stone_sword: Object.freeze({ cobblestone: 2, stick: 1, needsTable: true, yield: 1 }),
  stone_axe: Object.freeze({ cobblestone: 3, stick: 2, needsTable: true, yield: 1 }),
  stone_shovel: Object.freeze({ cobblestone: 1, stick: 2, needsTable: true, yield: 1 }),
  stone_hoe: Object.freeze({ cobblestone: 2, stick: 2, needsTable: true, yield: 1 }),
  furnace: Object.freeze({ cobblestone: 8, needsTable: true, yield: 1 }),
  torch: Object.freeze({ fuel_coal: 1, stick: 1, needsTable: false, yield: 4 }),
  shield: Object.freeze({ planks: 6, iron_ingot: 1, needsTable: true, yield: 1, sameSpeciesPlanks: true }),
  iron_pickaxe: Object.freeze({ iron_ingot: 3, stick: 2, needsTable: true, yield: 1 }),
  iron_sword: Object.freeze({ iron_ingot: 2, stick: 1, needsTable: true, yield: 1 }),
  iron_axe: Object.freeze({ iron_ingot: 3, stick: 2, needsTable: true, yield: 1 }),
  iron_shovel: Object.freeze({ iron_ingot: 1, stick: 2, needsTable: true, yield: 1 }),
  iron_hoe: Object.freeze({ iron_ingot: 2, stick: 2, needsTable: true, yield: 1 }),
  iron_helmet: Object.freeze({ iron_ingot: 5, needsTable: true, yield: 1 }),
  iron_chestplate: Object.freeze({ iron_ingot: 8, needsTable: true, yield: 1 }),
  iron_leggings: Object.freeze({ iron_ingot: 7, needsTable: true, yield: 1 }),
  iron_boots: Object.freeze({ iron_ingot: 4, needsTable: true, yield: 1 }),
  diamond_pickaxe: Object.freeze({ diamond: 3, stick: 2, needsTable: true, yield: 1 }),
  diamond_sword: Object.freeze({ diamond: 2, stick: 1, needsTable: true, yield: 1 }),
  diamond_axe: Object.freeze({ diamond: 3, stick: 2, needsTable: true, yield: 1 }),
  diamond_shovel: Object.freeze({ diamond: 1, stick: 2, needsTable: true, yield: 1 }),
  diamond_helmet: Object.freeze({ diamond: 5, needsTable: true, yield: 1 }),
  diamond_chestplate: Object.freeze({ diamond: 8, needsTable: true, yield: 1 }),
  diamond_leggings: Object.freeze({ diamond: 7, needsTable: true, yield: 1 }),
  diamond_boots: Object.freeze({ diamond: 4, needsTable: true, yield: 1 }),
  golden_helmet: Object.freeze({ gold_ingot: 5, needsTable: true, yield: 1 }),
  golden_chestplate: Object.freeze({ gold_ingot: 8, needsTable: true, yield: 1 }),
  golden_leggings: Object.freeze({ gold_ingot: 7, needsTable: true, yield: 1 }),
  golden_boots: Object.freeze({ gold_ingot: 4, needsTable: true, yield: 1 }),
  golden_apple: Object.freeze({ gold_ingot: 8, apple: 1, needsTable: true, yield: 1 }),
  shears: Object.freeze({ iron_ingot: 2, needsTable: false, yield: 1 }),
  bucket: Object.freeze({ iron_ingot: 3, needsTable: true, yield: 1 }),
  flint_and_steel: Object.freeze({ iron_ingot: 1, flint: 1, needsTable: false, yield: 1 }),
  bow: Object.freeze({ stick: 3, string: 3, needsTable: true, yield: 1 }),
  arrow: Object.freeze({ flint: 1, stick: 1, feather: 1, needsTable: true, yield: 4 }),
  oak_boat: Object.freeze({ planks: 5, specificPlanks: "oak_planks", needsTable: true, yield: 1, sameSpeciesPlanks: true }),
  ladder: Object.freeze({ stick: 7, needsTable: true, yield: 3 }),
  bread: Object.freeze({ wheat: 3, needsTable: true, yield: 1 }),
  blaze_powder: Object.freeze({ blaze_rod: 1, needsTable: false, yield: 2 }),
  ender_eye: Object.freeze({ blaze_powder: 1, ender_pearl: 1, needsTable: false, yield: 1 }),
});

export const ACQUIRE_ITEM_ALIASES = Object.freeze({
  eye_of_ender: "ender_eye",
});

export const ACQUIRE_SMELT_SOURCES = Object.freeze({
  iron_ingot: Object.freeze({ input: "raw_iron", gatherBlocks: ["iron_ore", "deepslate_iron_ore"], minPickaxe: "stone_pickaxe" }),
  gold_ingot: Object.freeze({ input: "raw_gold", gatherBlocks: ["gold_ore", "deepslate_gold_ore"], minPickaxe: "iron_pickaxe" }),
  charcoal: Object.freeze({ input: "any_log", gatherBlocks: OVERWORLD_LOG_BLOCKS, minPickaxe: "" }),
  cooked_beef: Object.freeze({ input: "beef", huntMob: "cow" }),
  cooked_porkchop: Object.freeze({ input: "porkchop", huntMob: "pig" }),
  cooked_mutton: Object.freeze({ input: "mutton", huntMob: "sheep" }),
  cooked_chicken: Object.freeze({ input: "chicken", huntMob: "chicken" }),
  cooked_rabbit: Object.freeze({ input: "rabbit", huntMob: "rabbit" }),
});

export const ACQUIRE_ALLOWED_ITEMS = new Set([
  ...Object.keys(ACQUIRE_CRAFT_RECIPES),
  ...Object.keys(ACQUIRE_ITEM_ALIASES),
  ...Object.keys(ACQUIRE_SMELT_SOURCES),
  "bed",
  ...BED_NAMES,
  "cobblestone",
  "cobbled_deepslate",
  "coal",
  "raw_iron",
  "raw_gold",
  "diamond",
  "flint",
  "obsidian",
  "wheat",
  "oak_planks",
  "birch_planks",
  "spruce_planks",
  "jungle_planks",
  "acacia_planks",
  "dark_oak_planks",
  "mangrove_planks",
  "cherry_planks",
  "pale_oak_planks",
  "crimson_planks",
  "warped_planks",
]);

export function parseAcquireParams(params) {
  const rawItem = params?.item_name ?? params?.item;
  if (typeof rawItem !== "string") {
    return { error: "invalid_item_name" };
  }
  const normalizedItem = normalizeCanonicalItemId(rawItem);
  if (!normalizedItem) {
    return { error: "invalid_item_name" };
  }
  const itemName = ACQUIRE_ITEM_ALIASES[normalizedItem] ?? normalizedItem;
  if (!ACQUIRE_ALLOWED_ITEMS.has(itemName)) {
    return { error: "acquire_item_not_supported", itemName };
  }
  const rawCount = params?.count === undefined ? 1 : params.count;
  if (
    typeof rawCount !== "number" ||
    !Number.isInteger(rawCount) ||
    rawCount < MIN_ACQUIRE_COUNT ||
    rawCount > MAX_ACQUIRE_COUNT
  ) {
    return { error: "invalid_acquire_count" };
  }
  return { itemName, count: rawCount };
}

export function countOwnedItem(bot, itemName) {
  const counts = countInventoryByName(bot);
  if (itemName === "bed") {
    let total = 0;
    for (const [name, cnt] of counts.entries()) {
      if (isBedName(name)) total += cnt;
    }
    return total;
  }
  let have = counts.get(itemName) ?? 0;
  if (itemName === "ender_eye") {
    have += counts.get("eye_of_ender") ?? 0;
  }
  // Equipment slots (e.g. off-hand shield or worn armor) may not be in inventory.items() on some mocks
  const eq = collectEquipmentSnapshot(bot);
  const eqCount = Object.values(eq).filter((n) => n === itemName).length;
  if (have === 0 && eqCount > 0) {
    have = eqCount;
  }
  return have;
}

export function pickBestBedColor(bot) {
  const counts = countInventoryByName(bot);
  let bestReadyColor = "";
  let bestReadyQty = 0;
  let bestAnyColor = "white";
  let bestAnyQty = 0;
  for (const color of WOOL_COLORS) {
    const qty = counts.get(`${color}_wool`) ?? 0;
    if (qty >= 3 && qty > bestReadyQty) {
      bestReadyQty = qty;
      bestReadyColor = color;
    }
    if (qty > bestAnyQty) {
      bestAnyQty = qty;
      bestAnyColor = color;
    }
  }
  const chosenColor = bestReadyColor || bestAnyColor;
  const chosenQty = bestReadyColor ? bestReadyQty : bestAnyQty;
  return {
    color: chosenColor,
    woolName: `${chosenColor}_wool`,
    bedName: `${chosenColor}_bed`,
    count: chosenQty,
  };
}

export function resolveBedTarget(bot, requested) {
  if (requested !== "bed") return requested;
  return pickBestBedColor(bot).bedName;
}

export function getSourceLogNameForPlanks(plankName) {
  if (Object.hasOwn(PLANKS_TO_SOURCE_LOGS, plankName)) {
    return PLANKS_TO_SOURCE_LOGS[plankName][0];
  }
  if (plankName.endsWith("_planks")) {
    return `${plankName.slice(0, -"_planks".length)}_log`;
  }
  return "";
}

export function computeWoodInventory(counts) {
  let totalPlanks = 0;
  let totalLogPlanks = 0;
  const bySpecies = new Map();

  for (const [name, cnt] of counts.entries()) {
    if (cnt <= 0) continue;
    if (isPlanksName(name)) {
      totalPlanks += cnt;
      const cur = bySpecies.get(name) || { planks: 0, logs: 0, logName: "" };
      cur.planks += cnt;
      bySpecies.set(name, cur);
    } else {
      const plankName = getPlanksForLog(name);
      if (plankName) {
        const yieldPerLog = name.includes("bamboo_block") ? 2 : 4;
        totalLogPlanks += cnt * yieldPerLog;
        const cur = bySpecies.get(plankName) || { planks: 0, logs: 0, logName: "" };
        cur.logs += cnt;
        if (!cur.logName && LOG_SPECIES_SET.has(name)) {
          cur.logName = name;
        }
        bySpecies.set(plankName, cur);
      }
    }
  }

  let bestSpeciesPlankName = "";
  let bestSpeciesPotential = 0;
  let bestSpeciesLogName = "";
  for (const [plankName, info] of bySpecies.entries()) {
    const pot = info.planks + info.logs * 4;
    if (pot > bestSpeciesPotential) {
      bestSpeciesPotential = pot;
      bestSpeciesPlankName = plankName;
      bestSpeciesLogName = info.logName || getSourceLogNameForPlanks(plankName);
    }
  }

  return {
    totalPlanks,
    totalLogPlanks,
    totalPotentialPlanks: totalPlanks + totalLogPlanks,
    bestSpeciesPlankName,
    bestSpeciesPotential,
    bestSpeciesLogName,
    bySpecies,
  };
}

export function findAvailableLogBlockOrder(bot, preferredLogName = "") {
  const ordered = [];
  if (preferredLogName && LOG_SPECIES_SET.has(preferredLogName)) {
    ordered.push(preferredLogName);
  }
  if (typeof bot?.findBlocks === "function" && bot.entity?.position) {
    try {
      const positions =
        bot.findBlocks({
          matching: (b) => Boolean(b && LOG_SPECIES_SET.has(b.name)),
          point: bot.entity.position,
          maxDistance: 32,
          count: 16,
        }) || [];
      for (const p of positions) {
        const blk = typeof bot.blockAt === "function" ? bot.blockAt(p) : null;
        if (blk && LOG_SPECIES_SET.has(blk.name) && !ordered.includes(blk.name)) {
          ordered.push(blk.name);
        }
      }
    } catch {
      // Fall back to default log list
    }
  }
  for (const logName of OVERWORLD_LOG_BLOCKS) {
    if (!ordered.includes(logName)) ordered.push(logName);
  }
  return ordered;
}

export function hasAnyNearbyBlock(bot, blockNames, maxDistance = 32) {
  if (!bot?.entity?.position || typeof bot.findBlocks !== "function") return false;
  const set = new Set(blockNames);
  try {
    const hits =
      bot.findBlocks({
        matching: (b) => Boolean(b && set.has(b.name)),
        point: bot.entity.position,
        maxDistance,
        count: 1,
      }) || [];
    return hits.length > 0;
  } catch {
    return false;
  }
}

export function findAnyLogInInventory(counts, { onlyOverworld = false } = {}) {
  const allowed = onlyOverworld ? OVERWORLD_LOG_SET : LOG_SPECIES_SET;
  let best = "";
  let bestCount = 0;
  for (const [name, cnt] of counts.entries()) {
    if (allowed.has(name) && cnt > bestCount) {
      best = name;
      bestCount = cnt;
    }
  }
  return { logName: best, count: bestCount };
}

/**
 * AltoClef-inspired 0-Token bounded recursive resource & crafting solver.
 * Ensures the bot owns at least `count` of `item_name` by decomposing missing
 * wood, stone, coal, raw iron, furnace, smelting, and crafting steps locally.
 */
