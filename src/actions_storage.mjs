import vec3 from "vec3";
import pathfinderPkg from "mineflayer-pathfinder";
import { normalizeCanonicalItemId, normalizePlayerId } from "./protocol.mjs";
import {
  PICKAXE_HARVEST_TIER,
  REPLACEABLE_BLOCKS,
  isBedName,
  placeInventoryItemSafely,
} from "./block_rules.mjs";
import {
  JUNK_DROP_KEEP_ZERO,
  executeDropJunkAction,
  extractCanonicalItemName,
  getArmorInfo,
  getInventoryItems,
  getWeaponScore,
  isSafeFoodItem,
} from "./survival.mjs";
import {
  CRAFTING_TABLE_SEARCH_RADIUS,
  countInventoryByName,
  executeCraftAction,
  findNearbyCraftingTable,
  getPlanksForLog,
  isCrampedEnclosedSpace,
  isPlanksName,
} from "./crafting.mjs";

const { goals } = pathfinderPkg;
const { GoalNear } = goals;

export const MIN_TRANSFER_COUNT = 1;
export const MAX_TRANSFER_COUNT = 64;
export const CHEST_SEARCH_RADIUS = 28;
export const GIVE_MAX_DISTANCE = 24;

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

const CHEST_BLOCK_NAMES = new Set(["chest", "trapped_chest", "barrel"]);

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
  return { mode, itemName, count: rawCount, explicitCount };
}

export function parseGiveParams(params) {
  const targetPlayer = normalizePlayerId(params?.target_player ?? params?.player ?? "");
  if (!targetPlayer) return { error: "invalid_target_player" };

  const rawItem = params?.item_name ?? "";
  if (typeof rawItem !== "string") return { error: "invalid_item_name" };
  const itemName = normalizeCanonicalItemId(rawItem);
  if (!itemName) return { error: "invalid_item_name" };

  const rawCount = params?.count === undefined ? 1 : params.count;
  if (
    typeof rawCount !== "number" ||
    !Number.isInteger(rawCount) ||
    rawCount < MIN_TRANSFER_COUNT ||
    rawCount > MAX_TRANSFER_COUNT
  ) {
    return { error: "invalid_give_count" };
  }
  return { targetPlayer, itemName, count: rawCount };
}

function summarizeContainerItems(container) {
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

function isChestLidBlocked(bot, chestBlock) {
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

function countContainerItemsByName(container) {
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

function countPotentialPlanksForChest(bot) {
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

async function freeOneSlotForChestCraft(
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

export async function executeChestAction(
  bot,
  params,
  {
    signal = null,
    gotoGoal = null,
    inShelter = false,
    isUnreachableFn = null,
    markUnreachableFn = null,
    verifyCraftSync = null,
    craftSyncTimeoutMs = 450,
    onPlacedPos = null,
  } = {},
) {
  const parsed = parseChestParams(params);
  if (parsed.error) {
    return { ok: false, reason: parsed.error, summary: `箱子参数无效:${parsed.error}` };
  }
  const { mode, itemName, count, explicitCount } = parsed;
  if (!bot || !bot.entity?.position) {
    return { ok: false, reason: "bot_not_ready", summary: "角色尚未就绪" };
  }

  const openFn =
    typeof bot.openContainer === "function"
      ? (blk) => bot.openContainer(blk)
      : typeof bot.openChest === "function"
        ? (blk) => bot.openChest(blk)
        : null;
  if (!openFn) {
    return { ok: false, reason: "chest_unavailable", summary: "当前客户端不支持箱子交互" };
  }

  // Gather ALL nearby chests/barrels, sorted by distance, filtering blacklisted & blocked-lid chests
  const chestCandidates = [];
  let hadBlockedChest = false;
  if (typeof bot.findBlocks === "function" && typeof bot.blockAt === "function") {
    const found =
      bot.findBlocks({
        matching: (b) => Boolean(b && CHEST_BLOCK_NAMES.has(normalizeCanonicalItemId(b.name))),
        point: bot.entity.position,
        maxDistance: CHEST_SEARCH_RADIUS,
        count: 12,
      }) || [];
    const origin = bot.entity.position;
    const seen = new Set();
    for (const p of found) {
      const blk = bot.blockAt(p);
      if (!blk || !CHEST_BLOCK_NAMES.has(normalizeCanonicalItemId(blk.name))) continue;
      const bp = blk.position ?? p;
      const cpos = [Math.floor(bp.x), Math.floor(bp.y), Math.floor(bp.z)];
      const key = cpos.join(",");
      if (seen.has(key)) continue;
      seen.add(key);
      if (typeof isUnreachableFn === "function" && isUnreachableFn(bp)) continue;
      if (isChestLidBlocked(bot, blk)) {
        hadBlockedChest = true;
        continue;
      }
      const dist = Math.hypot(bp.x - origin.x, bp.y - origin.y, bp.z - origin.z);
      chestCandidates.push({ block: blk, cpos, dist, placed: false, crafted: false });
    }
    chestCandidates.sort((a, b) => a.dist - b.dist);
  }

  const placedPositions = [];
  const placedPosKeys = new Set();
  const recordChestPlacedPos = (pos) => {
    if (!pos) return;
    const x = Math.floor(Number(Array.isArray(pos) ? pos[0] : pos.x));
    const y = Math.floor(Number(Array.isArray(pos) ? pos[1] : pos.y));
    const z = Math.floor(Number(Array.isArray(pos) ? pos[2] : pos.z));
    if (![x, y, z].every(Number.isFinite)) return;
    const key = `${x},${y},${z}`;
    if (!placedPosKeys.has(key)) {
      placedPosKeys.add(key);
      placedPositions.push([x, y, z]);
      if (typeof onPlacedPos === "function") {
        try {
          onPlacedPos([x, y, z]);
        } catch {
          // Ignore placed-pos callback errors
        }
      }
    }
  };

  const tryPlaceNewChestForDeposit = async () => {
    if (mode !== "deposit") return null;
    let craftedChest = false;
    let chestItem = getInventoryItems(bot).find((it) =>
      CHEST_BLOCK_NAMES.has(extractCanonicalItemName(it)),
    );
    if (
      !chestItem &&
      !isCrampedEnclosedSpace(bot, { inShelter }) &&
      typeof bot.craft === "function" &&
      typeof bot.recipesFor === "function"
    ) {
      const { counts, totalPotentialPlanks } = countPotentialPlanksForChest(bot);
      const hasTable =
        (counts.get("crafting_table") ?? 0) > 0 ||
        Boolean(findNearbyCraftingTable(bot, CRAFTING_TABLE_SEARCH_RADIUS, { isUnreachableFn }));
      const neededPlanks = hasTable ? 8 : 12;
      if (totalPotentialPlanks >= neededPlanks) {
        const emptyBeforeCraft =
          typeof bot?.inventory?.emptySlotCount === "function"
            ? bot.inventory.emptySlotCount()
            : null;
        if (emptyBeforeCraft === 0) {
          await freeOneSlotForChestCraft(bot, {
            signal,
            inShelter,
            neededPlanks,
            needTable: !hasTable,
          });
          if (signal?.aborted) return { aborted: true };
        }
        const craftOpts = {
          gotoFn: gotoGoal,
          autoEquip: false,
          signal,
          isUnreachableFn,
          markUnreachableFn,
          verifyCraftSync,
          craftSyncTimeoutMs,
          inShelter,
          onPlacedPos: recordChestPlacedPos,
        };
        let craftRes = await executeCraftAction(bot, { item_name: "chest", count: 1 }, craftOpts);
        if (craftRes?.placed_table && craftRes.station_pos) {
          recordChestPlacedPos(craftRes.station_pos);
        }
        if (craftRes?.aborted) {
          return { aborted: true };
        }
        // Multi-step log -> planks -> crafting_table -> chest can still consume the 1 freed slot;
        // if inventory_full persists, safely free 1 additional slot and retry once.
        if (!craftRes?.ok && craftRes?.reason === "inventory_full") {
          const freedMore = await freeOneSlotForChestCraft(bot, {
            signal,
            inShelter,
            neededPlanks,
            needTable: !hasTable,
          });
          if (signal?.aborted) return { aborted: true };
          if (freedMore) {
            craftRes = await executeCraftAction(bot, { item_name: "chest", count: 1 }, craftOpts);
            if (craftRes?.placed_table && craftRes.station_pos) {
              recordChestPlacedPos(craftRes.station_pos);
            }
            if (craftRes?.aborted) {
              return { aborted: true };
            }
          }
        }
        if (craftRes?.ok) {
          craftedChest = true;
          chestItem = getInventoryItems(bot).find((it) =>
            CHEST_BLOCK_NAMES.has(extractCanonicalItemName(it)),
          );
        }
      }
    }
    if (chestItem) {
      const placed = await placeInventoryItemSafely(bot, chestItem, { signal });
      if (placed.ok) {
        recordChestPlacedPos(placed.pos);
        return {
          block: placed.block,
          cpos: placed.pos,
          dist: 1,
          placed: true,
          crafted: craftedChest,
        };
      }
    }
    return null;
  };

  if (chestCandidates.length === 0 && mode === "deposit") {
    const newChest = await tryPlaceNewChestForDeposit();
    if (newChest?.aborted) {
      return { ok: false, mode, reason: "mc_goal_cancelled", summary: "箱子交互已取消" };
    }
    if (newChest) chestCandidates.push(newChest);
  }

  if (chestCandidates.length === 0) {
    return {
      ok: false,
      mode,
      reason: hadBlockedChest ? "chest_lid_blocked" : "no_chest_nearby",
      summary: hadBlockedChest ? "附近箱子顶部被实心方块遮挡无法打开" : "附近未找到箱子或木桶",
    };
  }

  // Helper to walk to & verify reach (<= 4.5) for a candidate chest
  const walkToChest = async (cpos) => {
    if (typeof gotoGoal === "function") {
      try {
        await gotoGoal(new GoalNear(cpos[0], cpos[1], cpos[2], 3), signal);
      } catch {
        if (signal?.aborted) return { ok: false, aborted: true };
        if (typeof markUnreachableFn === "function") {
          markUnreachableFn(vec3(cpos[0], cpos[1], cpos[2]));
        }
        return { ok: false, reason: "chest_unreachable" };
      }
    }
    if (signal?.aborted) return { ok: false, aborted: true };
    const origin = bot.entity?.position;
    if (origin) {
      const dist = Math.hypot(cpos[0] - origin.x, cpos[1] - origin.y, cpos[2] - origin.z);
      if (Number.isFinite(dist) && dist > 4.5) {
        if (typeof markUnreachableFn === "function") {
          markUnreachableFn(vec3(cpos[0], cpos[1], cpos[2]));
        }
        return { ok: false, reason: "chest_unreachable" };
      }
    }
    return { ok: true };
  };

  const toChestPosObj = (cpos) => ({ x: cpos[0], y: cpos[1], z: cpos[2] });

  // Track cumulative progress across candidate chests (supports overflowing full chests to next chest!)
  let totalMoved = 0;
  let movedName = itemName;
  const depositedByName = new Map();
  let lastUsedCpos = chestCandidates[0].cpos;
  let lastChestSummary = [];
  let lastPlaced = false;
  let lastCrafted = false;
  let lastFailReason = "";
  let hadChestFullError = false;
  let remainingSpecific = count;

  for (const cand of chestCandidates) {
    if (signal?.aborted) {
      return { ok: false, mode, reason: "mc_goal_cancelled", summary: "箱子交互已取消" };
    }
    const cpos = cand.cpos;
    const walk = await walkToChest(cpos);
    if (walk.aborted) {
      return { ok: false, mode, reason: "mc_goal_cancelled", summary: "箱子交互已取消" };
    }
    if (!walk.ok) {
      lastFailReason = walk.reason;
      continue;
    }

    let container = null;
    try {
      container = await openFn(cand.block);
      if (!container) {
        lastFailReason = "chest_open_failed";
        continue;
      }

      if (mode === "inspect") {
        const chestSummary = summarizeContainerItems(container);
        return {
          ok: true,
          mode,
          chest_pos: cpos,
          station_pos: toChestPosObj(cpos),
          chest_summary: chestSummary,
          summary:
            chestSummary.length > 0
              ? `箱子内容:${chestSummary.slice(0, 6).join(",")}`
              : "箱子目前是空的",
        };
      }

      if (mode === "deposit") {
        if (typeof container.deposit !== "function") {
          lastFailReason = "chest_deposit_unavailable";
          continue;
        }
        let movedHere = 0;
        let chestHitFull = false;
        if (itemName) {
          for (const it of getInventoryItems(bot)) {
            if (remainingSpecific <= 0 || signal?.aborted) break;
            if (extractCanonicalItemName(it) !== itemName) continue;
            const qty = Math.min(remainingSpecific, Math.floor(Number(it.count ?? 1)));
            if (qty <= 0) continue;
            try {
              await container.deposit(it.type, it.metadata ?? null, qty);
              movedHere += qty;
              totalMoved += qty;
              depositedByName.set(itemName, (depositedByName.get(itemName) ?? 0) + qty);
              remainingSpecific -= qty;
            } catch {
              chestHitFull = true;
              hadChestFullError = true;
              break;
            }
          }
        } else {
          const existingContainerCounts = countContainerItemsByName(container);
          const autoCandidates = selectAutoDepositCandidates(bot, { existingContainerCounts });
          for (const entry of autoCandidates) {
            if (signal?.aborted) break;
            const qty = explicitCount ? Math.min(count, entry.count) : entry.count;
            if (qty <= 0) continue;
            try {
              await container.deposit(entry.item.type, entry.item.metadata ?? null, qty);
              movedHere += qty;
              totalMoved += qty;
              depositedByName.set(entry.name, (depositedByName.get(entry.name) ?? 0) + qty);
              if (!movedName) movedName = entry.name;
            } catch {
              chestHitFull = true;
              hadChestFullError = true;
              break;
            }
          }
        }

        lastUsedCpos = cpos;
        lastChestSummary = summarizeContainerItems(container);
        if (cand.placed) lastPlaced = true;
        if (cand.crafted) lastCrafted = true;

        // If chest hit full and we still have items left to deposit, try overflowing into next nearby chest!
        if (chestHitFull) {
          const moreToDeposit = itemName
            ? remainingSpecific > 0 &&
              getInventoryItems(bot).some((it) => extractCanonicalItemName(it) === itemName)
            : selectAutoDepositCandidates(bot).length > 0;
          if (moreToDeposit) {
            lastFailReason = "chest_full";
            continue;
          }
        }

        // Done depositing into this chest
        break;
      }

      // mode === "withdraw"
      if (typeof container.withdraw !== "function") {
        lastFailReason = "chest_withdraw_unavailable";
        continue;
      }
      const rawItems =
        typeof container.containerItems === "function"
          ? container.containerItems()
          : Array.isArray(container.slots)
            ? container.slots.slice(0, container.inventoryStart ?? 27).filter(Boolean)
            : [];
      let movedHere = 0;
      for (const it of rawItems) {
        if (remainingSpecific <= 0 || signal?.aborted) break;
        if (extractCanonicalItemName(it) !== itemName) continue;
        const qty = Math.min(remainingSpecific, Math.floor(Number(it.count ?? 1)));
        if (qty <= 0) continue;
        await container.withdraw(it.type, it.metadata ?? null, qty);
        movedHere += qty;
        totalMoved += qty;
        remainingSpecific -= qty;
      }
      lastUsedCpos = cpos;
      lastChestSummary = summarizeContainerItems(container);
      if (remainingSpecific <= 0) {
        break;
      }
      if (movedHere === 0) {
        lastFailReason = "item_not_in_chest";
      }
    } catch {
      lastFailReason = "chest_interaction_failed";
    } finally {
      if (container && typeof container.close === "function") {
        try {
          container.close();
        } catch {
          // Ignore close errors
        }
      }
    }
  }

  if (mode === "deposit") {
    if (totalMoved <= 0) {
      const reason = hadChestFullError
        ? "chest_full"
        : lastFailReason === "chest_unreachable" ||
            lastFailReason === "chest_open_failed" ||
            lastFailReason === "chest_interaction_failed" ||
            lastFailReason === "chest_deposit_unavailable"
          ? lastFailReason
          : itemName
            ? "item_not_in_inventory"
            : "nothing_to_deposit";
      return {
        ok: false,
        mode,
        item_name: itemName,
        ...(lastPlaced ? { placed_chest: true } : {}),
        ...(placedPositions.length > 0 ? { placed_positions: placedPositions.slice() } : {}),
        chest_pos: lastUsedCpos,
        station_pos: toChestPosObj(lastUsedCpos),
        chest_summary: lastChestSummary,
        reason,
        summary:
          reason === "chest_full"
            ? "附近箱子已满，无法存入更多物资"
            : reason === "chest_unreachable"
              ? "无法走到箱子旁"
              : itemName
                ? `背包里没有${itemName}可存入`
                : "背包里没有多余物资可存入",
      };
    }
    const depositedEntries = Array.from(depositedByName.entries());
    const firstMovedName = depositedEntries[0]?.[0] || movedName;
    const depositSummary =
      depositedEntries.length > 1
        ? `已存入箱子:${depositedEntries.map(([n, q]) => `${n}:${q}`).join(",")}（共${totalMoved}）`
        : `已存入箱子${firstMovedName ? `:${firstMovedName}` : ""}x${totalMoved}`;
    return {
      ok: true,
      mode,
      item_name: firstMovedName,
      moved_count: totalMoved,
      deposited_items: depositedEntries.map(([n, q]) => `${n}:${q}`),
      placed_chest: lastPlaced,
      ...(lastCrafted ? { crafted_chest: true } : {}),
      ...(placedPositions.length > 0 ? { placed_positions: placedPositions.slice() } : {}),
      chest_pos: lastUsedCpos,
      station_pos: toChestPosObj(lastUsedCpos),
      chest_summary: lastChestSummary,
      summary: depositSummary,
    };
  }

  if (mode === "withdraw") {
    if (totalMoved <= 0) {
      const reason = lastFailReason || "item_not_in_chest";
      return {
        ok: false,
        mode,
        item_name: itemName,
        chest_pos: lastUsedCpos,
        station_pos: toChestPosObj(lastUsedCpos),
        chest_summary: lastChestSummary,
        reason,
        summary:
          reason === "chest_unreachable"
            ? "无法走到箱子旁"
            : `箱子里没有${itemName}`,
      };
    }
    return {
      ok: true,
      mode,
      item_name: itemName,
      moved_count: totalMoved,
      chest_pos: lastUsedCpos,
      station_pos: toChestPosObj(lastUsedCpos),
      chest_summary: lastChestSummary,
      summary: `已从箱子取出${itemName}x${totalMoved}`,
    };
  }

  return {
    ok: false,
    mode,
    chest_pos: lastUsedCpos,
    station_pos: toChestPosObj(lastUsedCpos),
    reason: lastFailReason || "chest_interaction_failed",
    summary: "箱子交互失败",
  };
}

export async function executeGiveAction(
  bot,
  params,
  { signal = null, gotoGoal = null, allowedPlayers = null } = {},
) {
  const parsed = parseGiveParams(params);
  if (parsed.error) {
    return { ok: false, reason: parsed.error, summary: `递物参数无效:${parsed.error}` };
  }
  const { targetPlayer, itemName, count } = parsed;
  if (!bot || !bot.entity?.position) {
    return { ok: false, reason: "bot_not_ready", summary: "角色尚未就绪" };
  }
  if (
    allowedPlayers &&
    allowedPlayers.size > 0 &&
    !allowedPlayers.has(targetPlayer.toLowerCase())
  ) {
    return {
      ok: false,
      target_player: targetPlayer,
      item_name: itemName,
      reason: "player_not_allowed",
      summary: `目标玩家${targetPlayer}不在允许列表`,
    };
  }

  const playerEntry =
    bot.players?.[targetPlayer] ||
    Object.values(bot.players || {}).find(
      (p) =>
        p &&
        typeof p.username === "string" &&
        p.username.toLowerCase() === targetPlayer.toLowerCase(),
    );
  const resolvedPlayerName = normalizePlayerId(playerEntry?.username || targetPlayer) || targetPlayer;
  const targetEntity = playerEntry?.entity;
  if (!targetEntity?.position) {
    return {
      ok: false,
      target_player: targetPlayer,
      item_name: itemName,
      reason: "player_not_found",
      summary: `附近未找到玩家${targetPlayer}`,
    };
  }

  const origin = bot.entity.position;
  const initDist = Math.hypot(
    targetEntity.position.x - origin.x,
    targetEntity.position.y - origin.y,
    targetEntity.position.z - origin.z,
  );
  if (!Number.isFinite(initDist) || initDist > GIVE_MAX_DISTANCE) {
    return {
      ok: false,
      target_player: targetPlayer,
      item_name: itemName,
      reason: "player_too_far",
      summary: `玩家${targetPlayer}距离过远`,
    };
  }

  const matching = getInventoryItems(bot).filter((it) => extractCanonicalItemName(it) === itemName);
  const totalHave = matching.reduce((acc, it) => acc + Math.max(0, Math.floor(Number(it.count ?? 1))), 0);
  if (totalHave <= 0) {
    return {
      ok: false,
      target_player: targetPlayer,
      item_name: itemName,
      reason: "item_not_in_inventory",
      summary: `背包里没有${itemName}`,
    };
  }

  if (typeof bot.toss !== "function") {
    return { ok: false, reason: "toss_unavailable", summary: "当前客户端不支持丢出物品" };
  }

  if (initDist > 3.0 && typeof gotoGoal === "function") {
    try {
      await gotoGoal(
        new GoalNear(targetEntity.position.x, targetEntity.position.y, targetEntity.position.z, 2),
        signal,
      );
    } catch {
      return {
        ok: false,
        target_player: targetPlayer,
        item_name: itemName,
        reason: signal?.aborted ? "mc_goal_cancelled" : "player_unreachable",
        summary: `无法走到${targetPlayer}身边`,
      };
    }
  }
  if (signal?.aborted) {
    return { ok: false, reason: "mc_goal_cancelled", summary: "递物已取消" };
  }

  // Re-verify actual distance to target player (<= 5m) after gotoGoal before tossing items
  const curOrigin = bot.entity?.position;
  const curTargetPos = targetEntity?.position;
  const postDist =
    curOrigin && curTargetPos
      ? Math.hypot(
          curTargetPos.x - curOrigin.x,
          curTargetPos.y - curOrigin.y,
          curTargetPos.z - curOrigin.z,
        )
      : Infinity;
  if (!Number.isFinite(postDist) || postDist > 5.0) {
    return {
      ok: false,
      target_player: resolvedPlayerName,
      item_name: itemName,
      reason: "player_too_far",
      summary: `未能走近玩家${resolvedPlayerName}（距离${Number.isFinite(postDist) ? postDist.toFixed(1) : "?"}m），已取消丢出物品`,
    };
  }

  if (typeof bot.lookAt === "function" && targetEntity.position) {
    try {
      await bot.lookAt(
        vec3(targetEntity.position.x, targetEntity.position.y + 1.4, targetEntity.position.z),
        true,
      );
    } catch {
      // Ignore lookAt errors
    }
  }

  const actualCount = Math.min(totalHave, count);
  try {
    const first = matching[0];
    await bot.toss(first.type, first.metadata ?? null, actualCount);
  } catch {
    return {
      ok: false,
      target_player: targetPlayer,
      item_name: itemName,
      reason: "toss_failed",
      summary: `递出${itemName}失败`,
    };
  }

  return {
    ok: true,
    target_player: resolvedPlayerName,
    item_name: itemName,
    given_count: actualCount,
    summary: `已递给${resolvedPlayerName} ${itemName}x${actualCount}`,
  };
}
