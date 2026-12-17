import vec3 from "vec3";
import { normalizeCanonicalItemId } from "./protocol.mjs";
import { PICKAXE_HARVEST_TIER, REPLACEABLE_BLOCKS, isBedName } from "./block_rules.mjs";
import {
  JUNK_DROP_KEEP_ZERO,
  executeDropJunkAction,
  extractCanonicalItemName,
  getArmorInfo,
  getInventoryItems,
  getWeaponScore,
  isSafeFoodItem,
} from "./survival.mjs";
import { countInventoryByName, getPlanksForLog, isPlanksName } from "./crafting.mjs";

export const MIN_TRANSFER_COUNT = 1;
export const MAX_TRANSFER_COUNT = 64;
export const CHEST_SEARCH_RADIUS = 28;

const BULK_TERRAIN_AUTO_DEPOSIT_ITEMS = new Set([
  "dirt",
  "coarse_dirt",
  "rooted_dirt",
  "mud",
  "podzol",
  "cobblestone",
  "cobbled_deepslate",
  "deepslate",
  "stone",
  "granite",
  "diorite",
  "andesite",
  "tuff",
  "gravel",
  "netherrack",
  "basalt",
  "blackstone",
  "sand",
  "red_sand",
  "calcite",
  "dripstone_block",
]);
const BULK_TERRAIN_MAX_PER_CHEST = 64;

export const CHEST_BLOCK_NAMES = new Set(["chest", "trapped_chest", "barrel"]);

const DEPOSIT_PROTECTED_ITEMS = new Set([
  "shield",
  "totem_of_undying",
  "elytra",
  "bow",
  "crossbow",
  "arrow",
  "spectral_arrow",
  "tipped_arrow",
  "torch",
  "soul_torch",
  "crafting_table",
  "furnace",
  "water_bucket",
  "bucket",
  "flint_and_steel",
  "shears",
  "compass",
  "clock",
  "diamond",
  "iron_ingot",
  "gold_ingot",
  "netherite_ingot",
  "netherite_scrap",
  "ender_pearl",
  "blaze_rod",
  "blaze_powder",
  "ender_eye",
  "eye_of_ender",
  "obsidian",
  "golden_apple",
  "enchanted_golden_apple",
]);

const TRANSPARENT_CHEST_LID_BLOCKS = new Set([
  "glass",
  "tinted_glass",
  "chest",
  "trapped_chest",
  "ender_chest",
  "water",
  "flowing_water",
  "torch",
  "wall_torch",
  "soul_torch",
  "soul_wall_torch",
  "lantern",
  "soul_lantern",
  "rail",
  "powered_rail",
  "detector_rail",
  "activator_rail",
  "ladder",
  "scaffolding",
  "iron_bars",
  "chain",
  "hopper",
  "enchanting_table",
  "farmland",
  "dirt_path",
]);

const CHEST_CRAFT_SACRIFICE_TIER1 = new Set([
  "dirt",
  "coarse_dirt",
  "rooted_dirt",
  "cobblestone",
  "cobbled_deepslate",
  "netherrack",
  "gravel",
  "sand",
  "red_sand",
  "andesite",
  "diorite",
  "granite",
  "tuff",
  "deepslate",
  "stone",
  "calcite",
  "mud",
  "clay_ball",
  "rotten_flesh",
  "poisonous_potato",
  "spider_eye",
  "string",
  "feather",
  "bone",
  "gunpowder",
  "flint",
  "wheat_seeds",
  "beetroot_seeds",
  "melon_seeds",
  "pumpkin_seeds",
  "stick",
  "snowball",
  "egg",
  "leaf_litter",
]);

const CHEST_CRAFT_NEVER_SACRIFICE = new Set([
  "shield",
  "totem_of_undying",
  "elytra",
  "diamond",
  "netherite_ingot",
  "netherite_scrap",
  "ender_pearl",
  "ender_eye",
  "eye_of_ender",
  "blaze_rod",
  "blaze_powder",
  "obsidian",
  "flint_and_steel",
  "water_bucket",
  "golden_apple",
  "enchanted_golden_apple",
]);

export function parseChestParams(params) {
  const rawMode = params?.mode === undefined || params?.mode === "" ? "deposit" : params.mode;
  if (typeof rawMode !== "string") return { error: "invalid_chest_mode" };
  const mode = rawMode.trim().toLowerCase();
  if (mode !== "deposit" && mode !== "withdraw" && mode !== "inspect") {
    return { error: "invalid_chest_mode" };
  }

  let itemName = "";
  if (params?.item_name !== undefined && params?.item_name !== null && params?.item_name !== "") {
    if (typeof params.item_name !== "string") return { error: "invalid_item_name" };
    const clean = normalizeCanonicalItemId(params.item_name);
    if (!clean) return { error: "invalid_item_name" };
    itemName = clean;
  }
  if (mode === "withdraw" && !itemName) {
    return { error: "item_name_required" };
  }

  const explicitCount = params?.count !== undefined && params?.count !== null;
  const rawCount = explicitCount ? params.count : 16;
  if (
    typeof rawCount !== "number" ||
    !Number.isInteger(rawCount) ||
    rawCount < MIN_TRANSFER_COUNT ||
    rawCount > MAX_TRANSFER_COUNT
  ) {
    return { error: "invalid_chest_count" };
  }
  const chestPos = params?.chest_pos;
  if (chestPos !== undefined && (!Array.isArray(chestPos) || chestPos.length !== 3 ||
      !chestPos.every(Number.isInteger) || Math.abs(chestPos[0]) > 30000000 ||
      chestPos[1] < -64 || chestPos[1] > 320 || Math.abs(chestPos[2]) > 30000000)) {
    return { error: "invalid_chest_pos" };
  }
  return { mode, itemName, count: rawCount, explicitCount, chestPos };
}

export function summarizeContainerItems(container) {
  const raw =
    typeof container?.containerItems === "function"
      ? container.containerItems()
      : Array.isArray(container?.slots)
        ? container.slots.slice(0, container.inventoryStart ?? 27).filter(Boolean)
        : [];
  const counts = new Map();
  for (const item of raw) {
    const name = extractCanonicalItemName(item);
    if (!name) continue;
    const qty = Math.floor(Number(item.count ?? 1));
    if (qty > 0) {
      counts.set(name, (counts.get(name) ?? 0) + qty);
    }
  }
  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 12)
    .map(([name, qty]) => `${name}:${qty}`);
}

export function isChestLidBlocked(bot, chestBlock) {
  if (!bot || typeof bot.blockAt !== "function" || !chestBlock?.position) return false;
  const chestName = normalizeCanonicalItemId(chestBlock.name);
  if (chestName === "barrel") return false;
  const cx = Math.floor(chestBlock.position.x);
  const cy = Math.floor(chestBlock.position.y);
  const cz = Math.floor(chestBlock.position.z);
  let above = null;
  try {
    above = bot.blockAt(vec3(cx, cy + 1, cz));
  } catch {
    return false;
  }
  if (!above) return false;
  const aboveName = normalizeCanonicalItemId(above.name);
  if (!aboveName || REPLACEABLE_BLOCKS.has(aboveName) || TRANSPARENT_CHEST_LID_BLOCKS.has(aboveName)) {
    return false;
  }
  if (above.boundingBox === "empty") return false;
  if (
    aboveName.endsWith("_glass") ||
    aboveName.endsWith("_glass_pane") ||
    aboveName.endsWith("_slab") ||
    aboveName.endsWith("_stairs") ||
    aboveName.endsWith("_carpet") ||
    aboveName.endsWith("_trapdoor") ||
    aboveName.endsWith("_fence") ||
    aboveName.endsWith("_wall") ||
    aboveName.endsWith("_sign") ||
    aboveName.endsWith("_banner") ||
    aboveName.endsWith("_bed") ||
    aboveName.endsWith("_leaves")
  ) {
    return false;
  }
  return true;
}

export function countContainerItemsByName(container) {
  const counts = new Map();
  if (!container) return counts;
  const rawItems =
    typeof container.containerItems === "function"
      ? container.containerItems()
      : Array.isArray(container.slots)
        ? container.slots.slice(0, container.inventoryStart ?? 27).filter(Boolean)
        : [];
  for (const it of rawItems) {
    const name = extractCanonicalItemName(it);
    const cnt = Math.floor(Number(it?.count ?? 0));
    if (!name || cnt <= 0) continue;
    counts.set(name, (counts.get(name) ?? 0) + cnt);
  }
  return counts;
}

export function selectAutoDepositCandidates(bot, { existingContainerCounts = null } = {}) {
  const items = getInventoryItems(bot);
  const bestToolBySuffix = new Map();
  let bestWeaponName = "";
  let bestWeaponScore = 0;
  const bestArmorBySlot = new Map();

  for (const item of items) {
    const name = extractCanonicalItemName(item);
    if (!name) continue;
    const wScore = getWeaponScore(name);
    if (wScore > bestWeaponScore) {
      bestWeaponScore = wScore;
      bestWeaponName = name;
    }
    const armor = getArmorInfo(name);
    if (armor) {
      const prev = bestArmorBySlot.get(armor.slotKey);
      if (!prev || armor.rank > prev.rank) {
        bestArmorBySlot.set(armor.slotKey, { name, rank: armor.rank });
      }
    }
    for (const suffix of ["_pickaxe", "_axe", "_shovel", "_hoe"]) {
      if (name.endsWith(suffix)) {
        const tier = PICKAXE_HARVEST_TIER[name.slice(0, -suffix.length)] ?? 0;
        const prev = bestToolBySuffix.get(suffix);
        if (!prev || tier > prev.tier) {
          bestToolBySuffix.set(suffix, { name, tier });
        }
      }
    }
  }

  const protectedNames = new Set(DEPOSIT_PROTECTED_ITEMS);
  if (bestWeaponName) protectedNames.add(bestWeaponName);
  for (const entry of bestArmorBySlot.values()) protectedNames.add(entry.name);
  for (const entry of bestToolBySuffix.values()) protectedNames.add(entry.name);

  let safeFoodKept = 0;
  let coalKept = 0;
  let planksKept = 0;
  const bulkQueuedByName = new Map();
  const candidates = [];
  for (const item of items) {
    const name = extractCanonicalItemName(item);
    if (!name || isBedName(name) || protectedNames.has(name)) continue;
    // Never stuff zero-value junk (leaf_litter, rotten_flesh, spider_eye, flowers) into chests
    if (JUNK_DROP_KEEP_ZERO.has(name)) continue;
    const count = Math.floor(Number(item.count ?? 1));
    if (count <= 0) continue;
    if (isSafeFoodItem(item, bot)) {
      if (safeFoodKept < 16) {
        safeFoodKept += count;
        continue;
      }
    }
    if (name === "coal" || name === "charcoal") {
      if (coalKept < 32) {
        coalKept += count;
        continue;
      }
    }
    if (isPlanksName(name)) {
      if (planksKept < 32) {
        planksKept += count;
        continue;
      }
    }
    const isBulkTerrain = BULK_TERRAIN_AUTO_DEPOSIT_ITEMS.has(name);
    if (isBulkTerrain) {
      const alreadyInChest =
        existingContainerCounts instanceof Map ? existingContainerCounts.get(name) ?? 0 : 0;
      const alreadyQueued = bulkQueuedByName.get(name) ?? 0;
      if (alreadyInChest + alreadyQueued >= BULK_TERRAIN_MAX_PER_CHEST) {
        continue;
      }
      const allowedQty = Math.min(count, BULK_TERRAIN_MAX_PER_CHEST - (alreadyInChest + alreadyQueued));
      if (allowedQty <= 0) continue;
      bulkQueuedByName.set(name, alreadyQueued + allowedQty);
      candidates.push({ item, name, count: allowedQty, rawCount: count, isBulkTerrain: true });
      continue;
    }
    candidates.push({ item, name, count, rawCount: count, isBulkTerrain: false });
  }
  // Prioritize useful surplus items (ores/ingots/wood/food/mats) ahead of bulk terrain fillers
  candidates.sort((a, b) => {
    if (a.isBulkTerrain !== b.isBulkTerrain) {
      return a.isBulkTerrain ? 1 : -1;
    }
    return (b.rawCount ?? b.count) - (a.rawCount ?? a.count);
  });
  const freeSlots =
    typeof bot?.inventory?.emptySlotCount === "function" ? bot.inventory.emptySlotCount() : null;
  // Remove 4-stack cap when inventory is crowded so surplus stacks actually clear
  if (typeof freeSlots === "number" && Number.isFinite(freeSlots) && freeSlots <= 8) {
    return candidates;
  }
  return candidates.slice(0, 8);
}

export function countPotentialPlanksForChest(bot) {
  const counts = countInventoryByName(bot);
  let total = 0;
  for (const [name, cnt] of counts.entries()) {
    if (cnt <= 0) continue;
    if (isPlanksName(name)) {
      total += cnt;
    } else if (getPlanksForLog(name)) {
      const yieldPerLog = name.includes("bamboo_block") ? 2 : 4;
      total += cnt * yieldPerLog;
    }
  }
  return { counts, totalPotentialPlanks: total };
}

export async function freeOneSlotForChestCraft(
  bot,
  { signal = null, inShelter = false, neededPlanks = 8, needTable = false } = {},
) {
  const getEmptySlots = () =>
    typeof bot?.inventory?.emptySlotCount === "function"
      ? bot.inventory.emptySlotCount()
      : null;
  const initialEmpty = getEmptySlots();
  if (typeof initialEmpty !== "number" || initialEmpty > 0) {
    return true;
  }

  // 1. Try standard drop_junk first (0 valuable loss when junk exists)
  try {
    await executeDropJunkAction(
      bot,
      { max_stacks: 1 },
      { signal, inShelter, isCramped: false, tossDelayMs: 0 },
    );
  } catch {
    // Fall through to targeted single-slot escape
  }
  if (signal?.aborted) return false;
  const afterJunkEmpty = getEmptySlots();
  if (typeof afterJunkEmpty === "number" && afterJunkEmpty > 0) {
    return true;
  }

  // 2. Bag is 100% full of non-junk stacks (e.g. drop_junk returned no_junk_to_drop).
  // Safely drop 1 lowest-priority filler/surplus stack while preserving chest materials & core gear.
  if (typeof bot?.tossStack !== "function" && typeof bot?.toss !== "function") {
    return false;
  }
  const items = getInventoryItems(bot);
  const { counts, totalPotentialPlanks } = countPotentialPlanksForChest(bot);

  // Identify best weapon / armor / tools so we never sacrifice equipped/best gear
  const protectedEquipment = new Set();
  let bestWeapon = "";
  let bestWeaponScore = 0;
  const bestArmorBySlot = new Map();
  const bestToolBySuffix = new Map();
  for (const it of items) {
    const n = extractCanonicalItemName(it);
    if (!n) continue;
    const ws = getWeaponScore(n);
    if (ws > bestWeaponScore) {
      bestWeaponScore = ws;
      bestWeapon = n;
    }
    const armor = getArmorInfo(n);
    if (armor) {
      const prev = bestArmorBySlot.get(armor.slotKey);
      if (!prev || armor.rank > prev.rank) bestArmorBySlot.set(armor.slotKey, { name: n, rank: armor.rank });
    }
    for (const suffix of ["_pickaxe", "_axe", "_shovel", "_hoe"]) {
      if (n.endsWith(suffix)) {
        const tier = PICKAXE_HARVEST_TIER[n.slice(0, -suffix.length)] ?? 0;
        const prev = bestToolBySuffix.get(suffix);
        if (!prev || tier > prev.tier) bestToolBySuffix.set(suffix, { name: n, tier });
      }
    }
  }
  if (bestWeapon) protectedEquipment.add(bestWeapon);
  for (const e of bestArmorBySlot.values()) protectedEquipment.add(e.name);
  for (const e of bestToolBySuffix.values()) protectedEquipment.add(e.name);

  const depositCandItems = new Set(selectAutoDepositCandidates(bot).map((c) => c.item));
  const eligible = [];
  for (const it of items) {
    const n = extractCanonicalItemName(it);
    if (!n) continue;
    const cnt = Math.max(1, Math.floor(Number(it.count ?? 1)));
    if (CHEST_BLOCK_NAMES.has(n) || isBedName(n) || CHEST_CRAFT_NEVER_SACRIFICE.has(n)) continue;
    if (protectedEquipment.has(n)) continue;
    if (needTable && n === "crafting_table" && (counts.get("crafting_table") ?? 0) <= 1) continue;
    if (isPlanksName(n) && totalPotentialPlanks - cnt < neededPlanks) continue;
    if (getPlanksForLog(n)) {
      const yieldPerLog = n.includes("bamboo_block") ? 2 : 4;
      if (totalPotentialPlanks - cnt * yieldPerLog < neededPlanks) continue;
    }
    let tier = 3;
    if (CHEST_CRAFT_SACRIFICE_TIER1.has(n)) {
      tier = 1;
    } else if (depositCandItems.has(it)) {
      tier = 2;
    }
    eligible.push({ item: it, name: n, count: cnt, tier });
  }
  if (eligible.length === 0) {
    return false;
  }
  // Prefer lowest-value tier, then smallest stack count so freeing 1 slot loses minimum items
  eligible.sort((a, b) => a.tier - b.tier || a.count - b.count);
  const victim = eligible[0];

  if (typeof bot.look === "function") {
    try {
      const yaw = Number.isFinite(Number(bot.entity?.yaw)) ? Number(bot.entity.yaw) : 0;
      await bot.look(yaw, 0.25, true);
    } catch {
      // Ignore look errors
    }
  }
  try {
    if (typeof bot.tossStack === "function") {
      await bot.tossStack(victim.item);
    } else if (typeof bot.toss === "function" && victim.item?.type !== undefined && victim.item?.type !== null) {
      await bot.toss(victim.item.type, victim.item.metadata ?? null, victim.count);
    }
  } catch {
    return false;
  }
  const afterTossEmpty = getEmptySlots();
  return typeof afterTossEmpty !== "number" || afterTossEmpty > 0;
}
