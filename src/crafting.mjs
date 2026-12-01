import vec3 from "vec3";
import pathfinderPkg from "mineflayer-pathfinder";
import { normalizeCanonicalItemId, normalizeDimension } from "./protocol.mjs";
import {
  autoEquipBestGear,
  collectInventorySnapshot,
  equipBestWeapon,
  executeDropJunkAction,
  extractCanonicalItemName,
  getInventoryItems,
  getWeaponScore,
} from "./survival.mjs";

const { goals } = pathfinderPkg;
const { GoalNear } = goals;

export const MIN_CRAFT_COUNT = 1;
export const MAX_CRAFT_COUNT = 16;
export const CRAFTING_TABLE_SEARCH_RADIUS = 16;
export const CRAFTING_TABLE_PLACE_RADIUS = 3;
export const MAX_WOOD_PREPROCESS_DEPTH = 2;

const WOOD_SPECIES = [
  "oak",
  "spruce",
  "birch",
  "jungle",
  "acacia",
  "dark_oak",
  "mangrove",
  "cherry",
  "pale_oak",
];

const LOG_TO_PLANKS = new Map();
for (const species of WOOD_SPECIES) {
  LOG_TO_PLANKS.set(`${species}_log`, `${species}_planks`);
  LOG_TO_PLANKS.set(`stripped_${species}_log`, `${species}_planks`);
  LOG_TO_PLANKS.set(`${species}_wood`, `${species}_planks`);
  LOG_TO_PLANKS.set(`stripped_${species}_wood`, `${species}_planks`);
}
LOG_TO_PLANKS.set("crimson_stem", "crimson_planks");
LOG_TO_PLANKS.set("stripped_crimson_stem", "crimson_planks");
LOG_TO_PLANKS.set("crimson_hyphae", "crimson_planks");
LOG_TO_PLANKS.set("stripped_crimson_hyphae", "crimson_planks");
LOG_TO_PLANKS.set("warped_stem", "warped_planks");
LOG_TO_PLANKS.set("stripped_warped_stem", "warped_planks");
LOG_TO_PLANKS.set("warped_hyphae", "warped_planks");
LOG_TO_PLANKS.set("stripped_warped_hyphae", "warped_planks");
LOG_TO_PLANKS.set("bamboo_block", "bamboo_planks");
LOG_TO_PLANKS.set("stripped_bamboo_block", "bamboo_planks");

const REPLACEABLE_BLOCKS = new Set([
  "air",
  "cave_air",
  "void_air",
  "short_grass",
  "grass",
  "tall_grass",
  "short_dry_grass",
  "tall_dry_grass",
  "fern",
  "large_fern",
  "dead_bush",
  "bush",
  "leaf_litter",
  "wildflowers",
  "pink_petals",
  "snow",
  "vine",
  "glow_lichen",
  "dandelion",
  "poppy",
  "blue_orchid",
  "allium",
  "azure_bluet",
  "red_tulip",
  "orange_tulip",
  "white_tulip",
  "pink_tulip",
  "oxeye_daisy",
  "cornflower",
  "lily_of_the_valley",
  "sunflower",
  "lilac",
  "rose_bush",
  "peony",
  "brown_mushroom",
  "red_mushroom",
]);

const UNSAFE_GROUND_BLOCKS = new Set([
  "air",
  "cave_air",
  "void_air",
  "water",
  "lava",
  "fire",
  "soul_fire",
  "cactus",
  "magma_block",
  "sweet_berry_bush",
  "campfire",
  "soul_campfire",
  "powder_snow",
  "lily_pad",
  "scaffolding",
  "short_grass",
  "grass",
  "tall_grass",
  "fern",
  "dead_bush",
  "snow",
]);

const PLACE_OFFSETS_XZ = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
  [1, 1],
  [1, -1],
  [-1, 1],
  [-1, -1],
  [2, 0],
  [-2, 0],
  [0, 2],
  [0, -2],
  [2, 1],
  [2, -1],
  [-2, 1],
  [-2, -1],
  [1, 2],
  [-1, 2],
  [1, -2],
  [-1, -2],
  [3, 0],
  [-3, 0],
  [0, 3],
  [0, -3],
];

export function parseCraftParams(params) {
  const rawItem = params?.item_name ?? params?.item;
  if (typeof rawItem !== "string") {
    return { error: "invalid_item_name" };
  }
  const itemName = normalizeCanonicalItemId(rawItem);
  if (!itemName) {
    return { error: "invalid_item_name" };
  }

  const rawCount = params?.count === undefined ? 1 : params.count;
  if (
    typeof rawCount !== "number" ||
    !Number.isInteger(rawCount) ||
    rawCount < MIN_CRAFT_COUNT ||
    rawCount > MAX_CRAFT_COUNT
  ) {
    return { error: "invalid_craft_count" };
  }
  return { itemName, count: rawCount };
}

export function getPlanksForLog(logName) {
  return LOG_TO_PLANKS.get(normalizeCanonicalItemId(logName)) ?? "";
}

export function isPlanksName(itemName) {
  return normalizeCanonicalItemId(itemName).endsWith("_planks");
}

export function countInventoryByName(bot) {
  const counts = new Map();
  for (const item of getInventoryItems(bot)) {
    const name = extractCanonicalItemName(item);
    if (!name) continue;
    const c = Number(item.count ?? 1);
    if (!Number.isFinite(c) || c <= 0) continue;
    counts.set(name, (counts.get(name) ?? 0) + Math.floor(c));
  }
  return counts;
}

function countAllPlanks(countsMap) {
  let total = 0;
  for (const [name, count] of countsMap.entries()) {
    if (name.endsWith("_planks")) total += count;
  }
  return total;
}

function resolveItemNameById(bot, id) {
  if (id === null || id === undefined) return "";
  if (typeof id === "string") return normalizeCanonicalItemId(id);
  const entry = bot?.registry?.items?.[id];
  if (entry && typeof entry.name === "string") {
    return normalizeCanonicalItemId(entry.name);
  }
  return "";
}

export function getRecipeResultCount(recipe) {
  if (recipe?.result && Number.isInteger(recipe.result.count) && recipe.result.count > 0) {
    return recipe.result.count;
  }
  if (Array.isArray(recipe?.delta)) {
    for (const d of recipe.delta) {
      if (d && typeof d.count === "number" && d.count > 0) {
        return Math.floor(d.count);
      }
    }
  }
  return 1;
}

export function extractRecipeIngredients(recipe, bot) {
  const reqs = new Map();
  if (!recipe || typeof recipe !== "object") return reqs;

  const add = (name, qty) => {
    const clean = normalizeCanonicalItemId(name);
    if (!clean || !Number.isFinite(qty) || qty <= 0) return;
    reqs.set(clean, (reqs.get(clean) ?? 0) + Math.ceil(qty));
  };

  if (Array.isArray(recipe.delta)) {
    for (const d of recipe.delta) {
      if (!d || typeof d.count !== "number" || d.count >= 0) continue;
      const name = d.name ? normalizeCanonicalItemId(d.name) : resolveItemNameById(bot, d.id);
      add(name, -d.count);
    }
    if (reqs.size > 0) return reqs;
  }

  if (Array.isArray(recipe.ingredients)) {
    for (const ing of recipe.ingredients) {
      if (ing === null || ing === undefined) continue;
      if (typeof ing === "number") {
        add(resolveItemNameById(bot, ing), 1);
      } else if (typeof ing === "object") {
        const name = ing.name ? normalizeCanonicalItemId(ing.name) : resolveItemNameById(bot, ing.id);
        const qty = Math.abs(Number(ing.count ?? 1));
        add(name, qty || 1);
      }
    }
    if (reqs.size > 0) return reqs;
  }

  if (Array.isArray(recipe.inShape)) {
    for (const row of recipe.inShape) {
      if (!Array.isArray(row)) continue;
      for (const cell of row) {
        if (cell === null || cell === undefined) continue;
        if (typeof cell === "number") {
          add(resolveItemNameById(bot, cell), 1);
        } else if (typeof cell === "object") {
          const name = cell.name
            ? normalizeCanonicalItemId(cell.name)
            : resolveItemNameById(bot, cell.id);
          add(name, 1);
        }
      }
    }
  }

  return reqs;
}

function getAllRecipesSafe(bot, itemId, tableHint) {
  if (typeof bot?.recipesAll === "function") {
    const res = bot.recipesAll(itemId, null, tableHint);
    return Array.isArray(res) ? res : [];
  }
  if (typeof bot?.recipesFor === "function") {
    const res = bot.recipesFor(itemId, null, 1, tableHint);
    return Array.isArray(res) ? res : [];
  }
  return [];
}

function getCraftableRecipesSafe(bot, itemId, tableBlock) {
  if (typeof bot?.recipesFor !== "function") return [];
  const res = bot.recipesFor(itemId, null, 1, tableBlock);
  return Array.isArray(res) ? res : [];
}

function estimateVirtualCountsWithWood(countsMap) {
  const virtual = new Map(countsMap);
  let totalAddedPlanks = 0;
  for (const [name, count] of countsMap.entries()) {
    const plankName = LOG_TO_PLANKS.get(name);
    if (!plankName || count <= 0) continue;
    const yieldPerLog = name.includes("bamboo_block") ? 2 : 4;
    const added = count * yieldPerLog;
    virtual.set(plankName, (virtual.get(plankName) ?? 0) + added);
    totalAddedPlanks += added;
  }
  const totalPlanksAvailable = countAllPlanks(virtual);
  if (totalPlanksAvailable >= 2) {
    const possibleSticks = Math.floor(totalPlanksAvailable / 2) * 4;
    virtual.set("stick", (virtual.get("stick") ?? 0) + possibleSticks);
  }
  virtual._totalAddedPlanks = totalAddedPlanks;
  return virtual;
}

function evaluateRecipeShortfall(recipe, bot, remainingCount, countsMap) {
  const perBatch = getRecipeResultCount(recipe);
  const batches = Math.max(1, Math.ceil(remainingCount / perBatch));
  const reqs = extractRecipeIngredients(recipe, bot);
  const missing = [];
  let totalShortfall = 0;
  for (const [item, qtyPerBatch] of reqs.entries()) {
    const need = qtyPerBatch * batches;
    const have = countsMap.get(item) ?? 0;
    const shortfall = Math.max(0, need - have);
    if (shortfall > 0) {
      missing.push({ item, need, have, shortfall });
      totalShortfall += shortfall;
    }
  }
  missing.sort((a, b) => a.item.localeCompare(b.item));
  return { recipe, batches, reqs, missing, totalShortfall };
}

function computeRecipePreferenceRank(analysis, bot) {
  const dim = normalizeDimension(bot?.game?.dimension || "");
  const botY = Number(bot?.entity?.position?.y);
  const inNether = dim === "the_nether";
  const belowZeroOverworld =
    !inNether && dim !== "the_end" && Number.isFinite(botY) && botY < 0;

  let rank = 0;
  const reqItems = analysis?.reqs ? Array.from(analysis.reqs.keys()) : [];
  for (const item of reqItems) {
    if (item === "cobblestone") {
      rank += inNether ? 10 : belowZeroOverworld ? 5 : 0;
    } else if (item === "cobbled_deepslate") {
      rank += inNether ? 20 : belowZeroOverworld ? 0 : 10;
    } else if (item === "blackstone") {
      rank += inNether ? 0 : 20;
    } else if (isPlanksName(item)) {
      if (inNether) {
        rank += item === "crimson_planks" || item === "warped_planks" ? 0 : 10;
      } else {
        rank +=
          item === "oak_planks"
            ? 0
            : item === "spruce_planks" || item === "birch_planks"
              ? 2
              : item === "crimson_planks" || item === "warped_planks"
                ? 15
                : 5;
      }
    }
  }
  return rank;
}

export function pickBestRecipeAnalysis(recipes, bot, remainingCount, countsMap) {
  let best = null;
  let bestPrefRank = Infinity;
  for (const recipe of recipes) {
    const analysis = evaluateRecipeShortfall(recipe, bot, remainingCount, countsMap);
    const prefRank = computeRecipePreferenceRank(analysis, bot);
    if (!best) {
      best = analysis;
      bestPrefRank = prefRank;
      continue;
    }
    if (analysis.totalShortfall < best.totalShortfall) {
      best = analysis;
      bestPrefRank = prefRank;
    } else if (
      analysis.totalShortfall === best.totalShortfall &&
      analysis.missing.length < best.missing.length
    ) {
      best = analysis;
      bestPrefRank = prefRank;
    } else if (
      analysis.totalShortfall === best.totalShortfall &&
      analysis.missing.length === best.missing.length &&
      Boolean(best.recipe.requiresTable) &&
      !analysis.recipe.requiresTable
    ) {
      best = analysis;
      bestPrefRank = prefRank;
    } else if (
      analysis.totalShortfall === best.totalShortfall &&
      analysis.missing.length === best.missing.length &&
      Boolean(best.recipe.requiresTable) === Boolean(analysis.recipe.requiresTable) &&
      prefRank < bestPrefRank
    ) {
      best = analysis;
      bestPrefRank = prefRank;
    }
  }
  return best;
}

function sleepCraftAbortable(ms, signal) {
  if (signal?.aborted) return Promise.resolve(false);
  const delay = Math.max(1, Number(ms) || 1);
  return new Promise((resolve) => {
    let done = false;
    const finish = (completed) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (signal && onAbort) {
        try {
          signal.removeEventListener("abort", onAbort);
        } catch {
          // Ignore listener removal errors
        }
      }
      resolve(completed);
    };
    const onAbort = () => finish(false);
    const timer = setTimeout(() => finish(true), delay);
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

function distance3D(a, b) {
  if (!a || !b) return Infinity;
  const ax = Number(Array.isArray(a) ? a[0] : a.x);
  const ay = Number(Array.isArray(a) ? a[1] : a.y);
  const az = Number(Array.isArray(a) ? a[2] : a.z);
  const bx = Number(Array.isArray(b) ? b[0] : b.x);
  const by = Number(Array.isArray(b) ? b[1] : b.y);
  const bz = Number(Array.isArray(b) ? b[2] : b.z);
  if (![ax, ay, az, bx, by, bz].every(Number.isFinite)) return Infinity;
  return Math.hypot(ax - bx, ay - by, az - bz);
}

function toStationPos(pos) {
  if (!pos) return null;
  const x = Math.floor(Number(Array.isArray(pos) ? pos[0] : pos.x));
  const y = Math.floor(Number(Array.isArray(pos) ? pos[1] : pos.y));
  const z = Math.floor(Number(Array.isArray(pos) ? pos[2] : pos.z));
  if (![x, y, z].every(Number.isFinite)) return null;
  return { x, y, z };
}

/**
 * Wait briefly for Paper/Vanilla post-close_window inventory sync packets after `bot.craft()`.
 * Resolves immediately once the crafted item delta reaches `expectedGain`; on live servers,
 * waits for full multi-batch delivery instead of returning on the first partial packet and
 * detects silent server-side window_click rollbacks instead of reporting phantom crafting success.
 */
async function waitForCraftInventoryConfirm(
  bot,
  itemName,
  prevCount,
  { expectedGain = 1, signal = null, verifySync = false, timeoutMs = 450, pollMs = 25 } = {},
) {
  const minExpected = Math.max(1, Math.floor(Number(expectedGain) || 1));
  const initialNow = countInventoryByName(bot).get(itemName) ?? 0;
  const initialGained = Math.max(0, initialNow - prevCount);
  if (initialGained >= minExpected) {
    return { confirmed: true, gained: initialGained, full: true };
  }
  if (!verifySync) {
    return {
      confirmed: true,
      gained: initialGained,
      full: initialGained >= minExpected,
      skipped: true,
    };
  }
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (Date.now() < deadline) {
    if (signal?.aborted) {
      const abortCnt = countInventoryByName(bot).get(itemName) ?? 0;
      return { confirmed: false, gained: Math.max(0, abortCnt - prevCount), full: false, aborted: true };
    }
    const remainingMs = Math.max(1, deadline - Date.now());
    const okWait = await sleepCraftAbortable(Math.min(Math.max(10, pollMs), remainingMs), signal);
    if (!okWait || signal?.aborted) {
      const abortCnt = countInventoryByName(bot).get(itemName) ?? 0;
      return { confirmed: false, gained: Math.max(0, abortCnt - prevCount), full: false, aborted: true };
    }
    const cur = countInventoryByName(bot).get(itemName) ?? 0;
    const gained = Math.max(0, cur - prevCount);
    if (gained >= minExpected) {
      return { confirmed: true, gained, full: true };
    }
  }
  const finalCnt = countInventoryByName(bot).get(itemName) ?? 0;
  const finalGained = Math.max(0, finalCnt - prevCount);
  return {
    confirmed: finalGained > 0,
    gained: finalGained,
    full: finalGained >= minExpected,
  };
}

async function craftPlanksFromLogs(
  bot,
  { preferredPlankName = "", planksNeeded = 0, signal = null, verifySync = false, syncTimeoutMs = 450 },
) {
  if (planksNeeded <= 0 || signal?.aborted || typeof bot.craft !== "function") return 0;
  let craftedPlanks = 0;

  const counts = countInventoryByName(bot);
  const candidates = [];
  for (const [logName, count] of counts.entries()) {
    const plankName = LOG_TO_PLANKS.get(logName);
    if (!plankName || count <= 0) continue;
    candidates.push({
      logName,
      plankName,
      logCount: count,
      priority: preferredPlankName && plankName === preferredPlankName ? 0 : 1,
    });
  }
  candidates.sort((a, b) => a.priority - b.priority || b.logCount - a.logCount || a.logName.localeCompare(b.logName));

  for (const cand of candidates) {
    if (craftedPlanks >= planksNeeded || signal?.aborted) break;
    if (preferredPlankName && cand.plankName !== preferredPlankName && candidates.some((c) => c.plankName === preferredPlankName && c.logCount > 0)) {
      continue;
    }
    const plankItem = bot.registry?.itemsByName?.[cand.plankName];
    if (!plankItem) continue;
    const recipes = getCraftableRecipesSafe(bot, plankItem.id, null);
    if (recipes.length === 0) continue;
    const recipe = recipes[0];
    const perBatch = getRecipeResultCount(recipe);
    const remainingPlanks = planksNeeded - craftedPlanks;
    const batchesNeeded = Math.ceil(remainingPlanks / perBatch);
    const batches = Math.min(batchesNeeded, cand.logCount);
    if (batches <= 0) continue;
    try {
      const beforePlanks = countInventoryByName(bot).get(cand.plankName) ?? 0;
      await bot.craft(recipe, batches, null);
      const sync = await waitForCraftInventoryConfirm(bot, cand.plankName, beforePlanks, {
        expectedGain: batches * perBatch,
        signal,
        verifySync,
        timeoutMs: syncTimeoutMs,
      });
      if (sync.aborted) break;
      if (!verifySync || sync.confirmed) {
        craftedPlanks += sync.gained > 0 ? sync.gained : batches * perBatch;
      }
    } catch {
      // Try next wood species if this batch failed
    }
  }
  return craftedPlanks;
}

async function craftSticksFromPlanks(
  bot,
  { sticksNeeded = 0, signal = null, verifySync = false, syncTimeoutMs = 450 },
) {
  if (sticksNeeded <= 0 || signal?.aborted || typeof bot.craft !== "function") return 0;
  const stickItem = bot.registry?.itemsByName?.stick;
  if (!stickItem) return 0;

  let craftedSticks = 0;
  while (craftedSticks < sticksNeeded && !signal?.aborted) {
    const recipes = getCraftableRecipesSafe(bot, stickItem.id, null);
    if (recipes.length === 0) break;
    const recipe = recipes[0];
    const perBatch = getRecipeResultCount(recipe);
    const remaining = sticksNeeded - craftedSticks;
    const counts = countInventoryByName(bot);
    const reqs = extractRecipeIngredients(recipe, bot);
    let maxBatches = Math.ceil(remaining / perBatch);
    for (const [ingName, qty] of reqs.entries()) {
      const have = counts.get(ingName) ?? 0;
      maxBatches = Math.min(maxBatches, Math.floor(have / qty));
    }
    if (maxBatches <= 0) break;
    try {
      const beforeSticks = counts.get("stick") ?? 0;
      await bot.craft(recipe, maxBatches, null);
      const sync = await waitForCraftInventoryConfirm(bot, "stick", beforeSticks, {
        expectedGain: maxBatches * perBatch,
        signal,
        verifySync,
        timeoutMs: syncTimeoutMs,
      });
      if (sync.aborted || (verifySync && !sync.confirmed)) break;
      craftedSticks += sync.gained > 0 ? sync.gained : maxBatches * perBatch;
    } catch {
      break;
    }
  }
  return craftedSticks;
}

/**
 * Preprocess wood ingredients up to 2 levels:
 *   Level 1: *_log -> *_planks
 *   Level 2: *_planks -> stick
 */
async function preprocessWoodMaterials(
  bot,
  {
    targetItemName,
    candidateRecipes,
    targetCount,
    needsTableCraft,
    signal,
    verifySync = false,
    syncTimeoutMs = 450,
  },
) {
  if (signal?.aborted || candidateRecipes.length === 0) return;

  const countsBefore = countInventoryByName(bot);
  const virtualCounts = estimateVirtualCountsWithWood(countsBefore);
  const bestPlanned = pickBestRecipeAnalysis(candidateRecipes, bot, targetCount, virtualCounts);
  if (!bestPlanned) return;

  const { reqs, batches } = bestPlanned;
  const needSticks = targetItemName === "stick" ? 0 : (reqs.get("stick") ?? 0) * batches;
  const haveSticks = countsBefore.get("stick") ?? 0;
  const stickShortfall = Math.max(0, needSticks - haveSticks);
  const planksForSticks = stickShortfall > 0 ? Math.ceil(stickShortfall / 4) * 2 : 0;

  let specificPlankName = "";
  let specificPlankShortfall = 0;
  for (const [ingName, qtyPerBatch] of reqs.entries()) {
    if (isPlanksName(ingName)) {
      specificPlankName = ingName;
      const need = qtyPerBatch * batches;
      const have = countsBefore.get(ingName) ?? 0;
      specificPlankShortfall = Math.max(0, need - have);
      break;
    }
  }

  const planksForTable = needsTableCraft ? 4 : 0;
  const singleBatchPlanks = specificPlankName ? (reqs.get(specificPlankName) ?? 0) : 0;
  const singleBatchStickPlanks =
    targetItemName !== "stick" && (reqs.get("stick") ?? 0) > haveSticks ? 2 : 0;
  const minPlanksForOneWithTable = singleBatchPlanks + singleBatchStickPlanks + planksForTable;
  const totalPlanksNeed =
    (specificPlankName ? (reqs.get(specificPlankName) ?? 0) * batches : 0) +
    planksForSticks +
    planksForTable;
  const maxPossiblePlanks = countAllPlanks(countsBefore) + countPotentialPlanksFromLogs(countsBefore);
  // Avoid burning the last planks into sticks when total wood cannot even fund a crafting table + 1 item.
  if (needsTableCraft && maxPossiblePlanks < minPlanksForOneWithTable) {
    return;
  }

  // Level 1: log -> planks (skip if target itself is a planks item)
  if (!isPlanksName(targetItemName)) {
    if (specificPlankShortfall > 0) {
      await craftPlanksFromLogs(bot, {
        preferredPlankName: specificPlankName,
        planksNeeded: specificPlankShortfall,
        signal,
        verifySync,
        syncTimeoutMs,
      });
    }
    const countsAfterSpecific = countInventoryByName(bot);
    const remainingGenericShortfall = Math.max(
      0,
      totalPlanksNeed - countAllPlanks(countsAfterSpecific),
    );
    if (remainingGenericShortfall > 0) {
      await craftPlanksFromLogs(bot, {
        preferredPlankName: "",
        planksNeeded: remainingGenericShortfall,
        signal,
        verifySync,
        syncTimeoutMs,
      });
    }
  }

  // Level 2: planks -> stick (skip if target itself is stick)
  if (stickShortfall > 0 && targetItemName !== "stick") {
    await craftSticksFromPlanks(bot, {
      sticksNeeded: stickShortfall,
      signal,
      verifySync,
      syncTimeoutMs,
    });
  }
}

export function findNearbyCraftingTable(
  bot,
  maxDistance = CRAFTING_TABLE_SEARCH_RADIUS,
  { isUnreachableFn = null } = {},
) {
  const origin = bot?.entity?.position;
  if (!origin) return null;

  const distOf = (p) => {
    if (typeof origin.distanceTo === "function") return origin.distanceTo(p);
    return Math.hypot((p.x ?? 0) - (origin.x ?? 0), (p.y ?? 0) - (origin.y ?? 0), (p.z ?? 0) - (origin.z ?? 0));
  };

  if (typeof bot.findBlocks === "function") {
    const positions =
      bot.findBlocks({
        matching: (b) => Boolean(b && b.name === "crafting_table"),
        point: origin,
        maxDistance,
        count: 6,
      }) || [];
    let best = null;
    for (const p of positions) {
      const block = typeof bot.blockAt === "function" ? bot.blockAt(p) : null;
      if (!block || block.name !== "crafting_table") continue;
      const pos = block.position ?? p;
      if (typeof isUnreachableFn === "function" && isUnreachableFn(pos)) continue;
      const dist = distOf(pos);
      if (Number.isFinite(dist) && dist <= maxDistance && (!best || dist < best.dist)) {
        best = { block, pos, dist };
      }
    }
    if (best) return best;
  }

  if (typeof bot.findBlock === "function") {
    const block = bot.findBlock({
      matching: (b) => Boolean(b && b.name === "crafting_table"),
      maxDistance,
    });
    if (block && block.name === "crafting_table" && block.position) {
      if (typeof isUnreachableFn === "function" && isUnreachableFn(block.position)) {
        return null;
      }
      const dist = distOf(block.position);
      if (Number.isFinite(dist) && dist <= maxDistance) {
        return { block, pos: block.position, dist };
      }
    }
  }

  return null;
}

function isReplaceableBlock(block) {
  if (!block) return false;
  const name = normalizeCanonicalItemId(block.name);
  return REPLACEABLE_BLOCKS.has(name);
}

const INTERACTIVE_GROUND_BLOCKS = new Set([
  "crafting_table",
  "furnace",
  "blast_furnace",
  "smoker",
  "chest",
  "trapped_chest",
  "barrel",
  "ender_chest",
  "anvil",
  "chipped_anvil",
  "damaged_anvil",
  "enchanting_table",
  "brewing_stand",
  "loom",
  "cartography_table",
  "smithing_table",
  "stonecutter",
  "grindstone",
  "composter",
  "lectern",
  "bell",
  "lever",
  "beacon",
  "dropper",
  "dispenser",
  "hopper",
  "shulker_box",
]);

function isSafeSolidGround(block) {
  if (!block) return false;
  const name = normalizeCanonicalItemId(block.name);
  if (!name || UNSAFE_GROUND_BLOCKS.has(name) || INTERACTIVE_GROUND_BLOCKS.has(name)) return false;
  if (
    name.endsWith("_door") ||
    name.endsWith("_trapdoor") ||
    name.endsWith("_fence_gate") ||
    name.endsWith("_button") ||
    name.endsWith("_bed") ||
    name.endsWith("_shulker_box") ||
    name.endsWith("_sign")
  ) {
    return false;
  }
  if (block.boundingBox && block.boundingBox !== "block") return false;
  return true;
}

/**
 * Detect whether the bot is currently boxed inside an emergency 1x1x2 shelter
 * (explicit shelter flag or surrounded on all 4 cardinal sides with roof/head enclosure),
 * where walking to external tables/trees or placing a 3x3 crafting table cannot succeed.
 */
export function isCrampedEnclosedSpace(bot, { inShelter = false } = {}) {
  if (inShelter === true) return true;
  const origin = bot?.entity?.position;
  if (!origin || typeof bot.blockAt !== "function") return false;
  const bx = Math.floor(origin.x ?? 0);
  const by = Math.floor(origin.y ?? 0);
  const bz = Math.floor(origin.z ?? 0);

  const isBlockingSolid = (blk) => {
    if (!blk) return false;
    const name = normalizeCanonicalItemId(blk.name);
    if (!name || REPLACEABLE_BLOCKS.has(name)) return false;
    if (blk.boundingBox === "empty") return false;
    return true;
  };

  let feetBlocked = 0;
  let headBlocked = 0;
  for (const [dx, dz] of [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ]) {
    try {
      if (isBlockingSolid(bot.blockAt(vec3(bx + dx, by, bz + dz)))) feetBlocked += 1;
      if (isBlockingSolid(bot.blockAt(vec3(bx + dx, by + 1, bz + dz)))) headBlocked += 1;
    } catch {
      // Ignore partial mock lookup errors
    }
  }
  let ceilingBlocked = false;
  try {
    ceilingBlocked = isBlockingSolid(bot.blockAt(vec3(bx, by + 2, bz)));
  } catch {
    ceilingBlocked = false;
  }
  return (feetBlocked >= 4 && ceilingBlocked) || (feetBlocked >= 4 && headBlocked >= 4);
}

async function waitForPlacedBlockConfirm(
  bot,
  targetPos,
  expectedName,
  { signal = null, timeoutMs = 200, pollMs = 30 } = {},
) {
  const check = () => {
    const blk = typeof bot.blockAt === "function" ? bot.blockAt(targetPos) : null;
    if (blk && normalizeCanonicalItemId(blk.name) === expectedName) {
      return blk;
    }
    return null;
  };
  const immediate = check();
  if (immediate) return immediate;
  if (timeoutMs <= 0 || signal?.aborted) return null;

  const deadline = Date.now() + timeoutMs;
  const stepMs = Math.max(10, Math.min(50, pollMs));
  while (!signal?.aborted && Date.now() < deadline) {
    const okWait = await sleepCraftAbortable(
      Math.min(stepMs, Math.max(1, deadline - Date.now())),
      signal,
    );
    if (!okWait || signal?.aborted) return null;
    const confirmed = check();
    if (confirmed) return confirmed;
  }
  return check();
}

export async function placeCraftingTableSafely(
  bot,
  { signal = null, verifyTimeoutMs = 200, verifyPollMs = 30 } = {},
) {
  const origin = bot?.entity?.position;
  if (
    !origin ||
    typeof bot.blockAt !== "function" ||
    typeof bot.placeBlock !== "function" ||
    typeof bot.equip !== "function"
  ) {
    return { ok: false, reason: "table_placement_failed" };
  }

  const findTableInvItem = () =>
    getInventoryItems(bot).find((it) => extractCanonicalItemName(it) === "crafting_table");

  if (!findTableInvItem()) {
    return { ok: false, reason: "no_crafting_table" };
  }

  const bx = Math.floor(origin.x ?? 0);
  const by = Math.floor(origin.y ?? 0);
  const bz = Math.floor(origin.z ?? 0);

  let spotAttempts = 0;
  for (const [dx, dz] of PLACE_OFFSETS_XZ) {
    if (signal?.aborted) return { ok: false, reason: "mc_goal_cancelled" };
    if (Math.hypot(dx, dz) > CRAFTING_TABLE_PLACE_RADIUS) continue;
    for (const dy of [0, -1, 1]) {
      if (signal?.aborted) return { ok: false, reason: "mc_goal_cancelled" };
      const tx = bx + dx;
      const ty = by + dy;
      const tz = bz + dz;
      // Never place inside bot's feet or head
      if (tx === bx && tz === bz && (ty === by || ty === by + 1)) continue;

      const targetPos = vec3(tx, ty, tz);
      const groundPos = vec3(tx, ty - 1, tz);
      const targetBlock = bot.blockAt(targetPos);
      const groundBlock = bot.blockAt(groundPos);
      if (!isReplaceableBlock(targetBlock) || !isSafeSolidGround(groundBlock)) {
        continue;
      }

      const tableInvItem = findTableInvItem();
      if (!tableInvItem) {
        return { ok: false, reason: "table_placement_failed" };
      }

      spotAttempts += 1;
      if (spotAttempts > 6) {
        return { ok: false, reason: "table_placement_failed" };
      }

      try {
        await bot.equip(tableInvItem, "hand");
        if (typeof bot.lookAt === "function") {
          try {
            await bot.lookAt(vec3(tx + 0.5, ty, tz + 0.5), true);
          } catch {
            // Ignore lookAt errors
          }
        }
        try {
          await bot.placeBlock(groundBlock, vec3(0, 1, 0));
        } catch (firstErr) {
          const targetName = normalizeCanonicalItemId(targetBlock?.name);
          if (
            targetName &&
            targetName !== "air" &&
            targetName !== "cave_air" &&
            targetName !== "void_air" &&
            typeof bot.dig === "function"
          ) {
            await bot.dig(targetBlock);
            await bot.equip(tableInvItem, "hand");
            if (typeof bot.lookAt === "function") {
              try {
                await bot.lookAt(vec3(tx + 0.5, ty, tz + 0.5), true);
              } catch {
                // Ignore lookAt errors
              }
            }
            await bot.placeBlock(groundBlock, vec3(0, 1, 0));
          } else {
            throw firstErr;
          }
        }
        // Verify Paper actually committed the crafting_table block (never fabricate a fake block!)
        let placedBlock = await waitForPlacedBlockConfirm(bot, targetPos, "crafting_table", {
          signal,
          timeoutMs: verifyTimeoutMs,
          pollMs: verifyPollMs,
        });
        // Short single retry on same spot if item is still in inventory and target is still replaceable
        if (!placedBlock && !signal?.aborted) {
          const retryItem = findTableInvItem();
          const curTarget = bot.blockAt(targetPos);
          if (retryItem && isReplaceableBlock(curTarget)) {
            try {
              await bot.equip(retryItem, "hand");
              await bot.placeBlock(groundBlock, vec3(0, 1, 0));
              placedBlock = await waitForPlacedBlockConfirm(bot, targetPos, "crafting_table", {
                signal,
                timeoutMs: verifyTimeoutMs,
                pollMs: verifyPollMs,
              });
            } catch {
              placedBlock = null;
            }
          }
        }
        if (placedBlock) {
          return {
            ok: true,
            tableBlock: placedBlock,
            placed: true,
            station_pos: { x: tx, y: ty, z: tz },
          };
        }
      } catch {
        // Try next candidate spot
      }
    }
  }

  return { ok: false, reason: "table_placement_failed" };
}

function countPotentialPlanksFromLogs(countsMap) {
  let total = 0;
  for (const [name, count] of countsMap.entries()) {
    if (!LOG_TO_PLANKS.has(name) || count <= 0) continue;
    const yieldPerLog = name.includes("bamboo_block") ? 2 : 4;
    total += count * yieldPerLog;
  }
  return total;
}

/**
 * Compute upstream wood shortfall (planks & logs) when crafting fails due to
 * missing planks, sticks, or crafting_table wood so the planner knows to chop
 * logs instead of trying to craft sticks out of thin air.
 */
export function computeWoodShortfall(
  missing,
  countsMap,
  { needsTableCraft = false, recipePlanksForOne = 0, recipeStickPlanksForOne = 0 } = {},
) {
  let extraPlanksNeed = 0;
  for (const entry of missing || []) {
    if (!entry || typeof entry.shortfall !== "number" || entry.shortfall <= 0) continue;
    if (isPlanksName(entry.item)) {
      extraPlanksNeed += entry.shortfall;
    } else if (entry.item === "stick") {
      extraPlanksNeed += Math.ceil(entry.shortfall / 4) * 2;
    } else if (entry.item === "crafting_table") {
      const tablePlanksGap = Math.max(
        0,
        entry.shortfall * 4 +
          Math.max(0, recipePlanksForOne) +
          Math.max(0, recipeStickPlanksForOne) -
          countAllPlanks(countsMap),
      );
      extraPlanksNeed += tablePlanksGap;
    }
  }
  if (needsTableCraft && (countsMap.get("crafting_table") ?? 0) === 0) {
    const havePlanksNow = countAllPlanks(countsMap);
    const tableAndRecipeNeed =
      4 + Math.max(0, recipePlanksForOne) + Math.max(0, recipeStickPlanksForOne);
    const tableGap = Math.max(0, tableAndRecipeNeed - havePlanksNow);
    extraPlanksNeed = Math.max(extraPlanksNeed, tableGap);
  }
  const logPlanksAvailable = countPotentialPlanksFromLogs(countsMap);
  const netPlanksShortfall = Math.max(0, extraPlanksNeed - logPlanksAvailable);
  return {
    wood_shortfall_planks: netPlanksShortfall,
    wood_shortfall_logs: netPlanksShortfall > 0 ? Math.ceil(netPlanksShortfall / 4) : 0,
  };
}

function pickTableRecipePreservingPlanks(tableRecipes, bot, curCounts, recipePlanksForOne) {
  if (!Array.isArray(tableRecipes) || tableRecipes.length === 0) return null;
  if (recipePlanksForOne <= 0) return tableRecipes[0];

  const leavesEnoughSingleSpecies = (recipe) => {
    const sim = new Map(curCounts);
    const reqs = extractRecipeIngredients(recipe, bot);
    for (const [ingName, qty] of reqs.entries()) {
      const rem = (sim.get(ingName) ?? 0) - qty;
      if (rem < 0) return false;
      sim.set(ingName, rem);
    }
    for (const [name, cnt] of sim.entries()) {
      if (isPlanksName(name) && cnt >= recipePlanksForOne) {
        return true;
      }
    }
    return false;
  };

  for (const recipe of tableRecipes) {
    if (leavesEnoughSingleSpecies(recipe)) {
      return recipe;
    }
  }
  return null;
}

function formatMissingSummary(missing, woodInfo = null) {
  const base =
    !missing || missing.length === 0
      ? "缺少合成材料"
      : `缺少合成材料: ${missing
          .slice(0, 4)
          .map((m) => `${m.item} x${m.shortfall}`)
          .join(", ")}`;
  if (woodInfo && woodInfo.wood_shortfall_logs > 0) {
    return `${base}（还需约 ${woodInfo.wood_shortfall_logs} 根原木）`;
  }
  return base;
}

function isNonStackableItemName(itemName) {
  const clean = normalizeCanonicalItemId(itemName);
  if (!clean) return false;
  return (
    clean.endsWith("_bed") ||
    clean.endsWith("_pickaxe") ||
    clean.endsWith("_axe") ||
    clean.endsWith("_shovel") ||
    clean.endsWith("_sword") ||
    clean.endsWith("_hoe") ||
    clean.endsWith("_helmet") ||
    clean.endsWith("_chestplate") ||
    clean.endsWith("_leggings") ||
    clean.endsWith("_boots") ||
    clean === "shield" ||
    clean === "bow" ||
    clean === "crossbow" ||
    clean === "shears" ||
    clean === "flint_and_steel" ||
    clean === "fishing_rod" ||
    clean === "water_bucket" ||
    clean === "lava_bucket" ||
    clean === "milk_bucket" ||
    clean.endsWith("_boat") ||
    clean.endsWith("_raft")
  );
}

function needsFreeSlotForCraft(bot, itemName, targetItem = null, perBatch = 1) {
  const freeSlots = collectInventorySnapshot(bot).free_slots;
  if (freeSlots === null || freeSlots > 0) return false;
  const maxStack =
    typeof targetItem?.stackSize === "number" && targetItem.stackSize >= 1
      ? targetItem.stackSize
      : isNonStackableItemName(itemName)
        ? 1
        : 64;
  if (maxStack <= 1) return true;
  for (const item of getInventoryItems(bot)) {
    if (extractCanonicalItemName(item) !== itemName) continue;
    const cnt = Math.floor(Number(item.count ?? 1));
    if (Number.isFinite(cnt) && cnt + perBatch <= maxStack) {
      return false;
    }
  }
  return true;
}

async function ensureCraftFreeSlot(bot, itemName, targetItem, perBatch, { signal, inShelter } = {}) {
  if (!needsFreeSlotForCraft(bot, itemName, targetItem, perBatch)) {
    return true;
  }
  if (isCrampedEnclosedSpace(bot, { inShelter })) {
    return false;
  }
  await executeDropJunkAction(
    bot,
    { max_stacks: 2 },
    {
      signal,
      inShelter,
      isCramped: false,
      targetFreeSlots: 1,
      tossDelayMs: 0,
    },
  );
  return !needsFreeSlotForCraft(bot, itemName, targetItem, perBatch);
}

export const MAX_TABLE_INTERACT_DISTANCE = 4.5;

export async function executeCraftAction(
  bot,
  params,
  {
    gotoFn = null,
    autoEquip = true,
    signal = null,
    isUnreachableFn = null,
    markUnreachableFn = null,
    verifyCraftSync = null,
    craftSyncTimeoutMs = 450,
    placeVerifyTimeoutMs = 200,
    placeVerifyPollMs = 30,
    inShelter = false,
    onPlacedPos = null,
  } = {},
) {
  const parsed = parseCraftParams(params);
  if (parsed.error) {
    return {
      ok: false,
      accepted: false,
      reason: parsed.error,
      summary: parsed.error === "invalid_item_name" ? "合成物品ID无效" : "合成数量需为1到16的整数",
    };
  }

  const { itemName, count: requestedCount } = parsed;
  const targetItem = bot?.registry?.itemsByName?.[itemName];
  if (!targetItem) {
    return {
      ok: false,
      accepted: true,
      reason: "unknown_item",
      item_name: itemName,
      requested_count: requestedCount,
      crafted_count: 0,
      missing_materials: [],
      summary: `未知物品: ${itemName}`,
    };
  }

  if (typeof bot.craft !== "function" || typeof bot.recipesFor !== "function") {
    return {
      ok: false,
      accepted: true,
      reason: "craft_failed",
      item_name: itemName,
      requested_count: requestedCount,
      crafted_count: 0,
      missing_materials: [],
      summary: "当前连接不支持合成",
    };
  }

  const tableBlockId = bot.registry?.blocksByName?.crafting_table?.id ?? 58;
  const dummyTableHint = { name: "crafting_table", type: tableBlockId };

  const handAllRecipes = getAllRecipesSafe(bot, targetItem.id, null);
  const allRecipesWithTable = getAllRecipesSafe(bot, targetItem.id, dummyTableHint);
  const allKnownRecipes = allRecipesWithTable.length > 0 ? allRecipesWithTable : handAllRecipes;

  if (allKnownRecipes.length === 0) {
    return {
      ok: false,
      accepted: true,
      reason: "no_recipe",
      item_name: itemName,
      requested_count: requestedCount,
      crafted_count: 0,
      missing_materials: [],
      summary: `无可用合成配方: ${itemName}`,
    };
  }

  const has2x2Recipe = handAllRecipes.length > 0;
  const tableOnlyRecipes = allRecipesWithTable.filter((r) => Boolean(r?.requiresTable));
  const has3x3Recipe =
    tableOnlyRecipes.length > 0 || allRecipesWithTable.length > handAllRecipes.length;
  const countsInitial = countInventoryByName(bot);
  const directHandNow = getCraftableRecipesSafe(bot, targetItem.id, null);

  let likelyNeedsTable = false;
  if (has3x3Recipe) {
    if (!has2x2Recipe) {
      likelyNeedsTable = true;
    } else if (directHandNow.length === 0) {
      const virtualInitial = estimateVirtualCountsWithWood(countsInitial);
      const bestHandVirtual = pickBestRecipeAnalysis(
        handAllRecipes,
        bot,
        requestedCount,
        virtualInitial,
      );
      likelyNeedsTable = !bestHandVirtual || bestHandVirtual.totalShortfall > 0;
    }
  }

  const nearbyTableBefore = likelyNeedsTable
    ? findNearbyCraftingTable(bot, CRAFTING_TABLE_SEARCH_RADIUS, { isUnreachableFn })
    : null;
  const hasTableInInventory = (countsInitial.get("crafting_table") ?? 0) > 0;
  const needsTableCraft = likelyNeedsTable && !nearbyTableBefore && !hasTableInInventory;

  const shouldVerifySync =
    typeof verifyCraftSync === "boolean" ? verifyCraftSync : Boolean(bot?._client);

  // Step 1: Preprocess wood (<= 2 levels: log -> planks -> stick) if needed
  if (directHandNow.length === 0 || (requestedCount > 1 && has2x2Recipe) || likelyNeedsTable) {
    if (
      collectInventorySnapshot(bot).free_slots === 0 &&
      !isCrampedEnclosedSpace(bot, { inShelter })
    ) {
      await executeDropJunkAction(
        bot,
        { max_stacks: 2 },
        { signal, inShelter, isCramped: false, targetFreeSlots: 1, tossDelayMs: 0 },
      );
    }
    await preprocessWoodMaterials(bot, {
      targetItemName: itemName,
      candidateRecipes: allKnownRecipes,
      targetCount: requestedCount,
      needsTableCraft,
      signal,
      verifySync: shouldVerifySync,
      syncTimeoutMs: craftSyncTimeoutMs,
    });
  }
  if (signal?.aborted) {
    return { aborted: true };
  }

  // Step 2: Try 2x2 hand craft first, otherwise prepare 3x3 crafting table
  let craftingTableBlock = null;
  let usedTable = false;
  let placedTable = false;
  let stationPos = null;

  const craftableHand = getCraftableRecipesSafe(bot, targetItem.id, null);
  if (craftableHand.length === 0 && has3x3Recipe) {
    // Check if 3x3 recipe would even be craftable with a table before placing one
    const hypothetical3x3 = getCraftableRecipesSafe(bot, targetItem.id, dummyTableHint);
    if (hypothetical3x3.length === 0) {
      const countsNow = countInventoryByName(bot);
      const hasAnyHandIngredient = handAllRecipes.some((r) => {
        const reqs = extractRecipeIngredients(r, bot);
        for (const ing of reqs.keys()) {
          if ((countsNow.get(ing) ?? 0) > 0) return true;
        }
        return false;
      });
      const missCandidates =
        tableOnlyRecipes.length > 0 && !hasAnyHandIngredient
          ? tableOnlyRecipes
          : allKnownRecipes;
      const bestMiss = pickBestRecipeAnalysis(missCandidates, bot, requestedCount, countsNow);
      const missing = bestMiss?.missing ?? [];
      let recipePlanksForOne = 0;
      let recipeStickPlanksForOne = 0;
      if (bestMiss) {
        for (const [ingName, qty] of bestMiss.reqs.entries()) {
          if (isPlanksName(ingName)) recipePlanksForOne += qty;
        }
        const sticksForOne = bestMiss.reqs.get("stick") ?? 0;
        const haveSticks = countsNow.get("stick") ?? 0;
        if (itemName !== "stick" && sticksForOne > haveSticks) {
          recipeStickPlanksForOne = Math.ceil((sticksForOne - haveSticks) / 4) * 2;
        }
      }
      const needsTableForMiss =
        Boolean(bestMiss?.recipe?.requiresTable || !has2x2Recipe) &&
        !nearbyTableBefore &&
        (countsNow.get("crafting_table") ?? 0) === 0;
      const woodInfo = computeWoodShortfall(missing, countsNow, {
        needsTableCraft: needsTableForMiss,
        recipePlanksForOne,
        recipeStickPlanksForOne,
      });
      return {
        ok: false,
        accepted: true,
        reason: "missing_materials",
        item_name: itemName,
        requested_count: requestedCount,
        crafted_count: 0,
        missing_materials: missing,
        ...(woodInfo.wood_shortfall_logs > 0 ? woodInfo : {}),
        summary: formatMissingSummary(missing, woodInfo),
      };
    }

    const crampedShelter = isCrampedEnclosedSpace(bot, { inShelter });

    // Locate existing reachable crafting_table within 16 blocks (or <=3.5 inside shelter),
    // re-verifying actual distance (<= 4.5) after walking before trusting it.
    const triedTables = new Set();
    const isTableExcluded = (p) => {
      if (typeof isUnreachableFn === "function" && isUnreachableFn(p)) return true;
      const sp = toStationPos(p);
      return Boolean(sp && triedTables.has(`${sp.x},${sp.y},${sp.z}`));
    };
    for (let attempt = 0; attempt < 3 && !usedTable && !signal?.aborted; attempt += 1) {
      const nearby = findNearbyCraftingTable(
        bot,
        crampedShelter ? 3.5 : CRAFTING_TABLE_SEARCH_RADIUS,
        { isUnreachableFn: isTableExcluded },
      );
      if (!nearby) break;
      const sp = toStationPos(nearby.pos);
      if (sp) triedTables.add(`${sp.x},${sp.y},${sp.z}`);

      let reachedNearby = true;
      if (nearby.dist > 3.5 && typeof gotoFn === "function") {
        try {
          await gotoFn(new GoalNear(nearby.pos.x, nearby.pos.y, nearby.pos.z, 2), signal);
          if (signal?.aborted) return { aborted: true };
        } catch {
          if (signal?.aborted) return { aborted: true };
          reachedNearby = false;
          if (typeof markUnreachableFn === "function") {
            markUnreachableFn(nearby.pos);
          }
        }
      }
      if (reachedNearby) {
        const postDist = distance3D(bot?.entity?.position, nearby.pos);
        if (!Number.isFinite(postDist) || postDist > MAX_TABLE_INTERACT_DISTANCE) {
          reachedNearby = false;
          if (typeof markUnreachableFn === "function") {
            markUnreachableFn(nearby.pos);
          }
        }
      }
      if (reachedNearby && typeof bot.blockAt === "function") {
        const freshTable = bot.blockAt(nearby.pos);
        if (!freshTable || normalizeCanonicalItemId(freshTable.name) !== "crafting_table") {
          reachedNearby = false;
        } else {
          craftingTableBlock = freshTable;
        }
      }
      if (reachedNearby) {
        craftingTableBlock = craftingTableBlock || nearby.block;
        stationPos = toStationPos(craftingTableBlock?.position ?? nearby.pos);
        usedTable = true;
      }
    }
    if (!usedTable) {
      if (crampedShelter) {
        return {
          ok: false,
          accepted: true,
          reason: "sheltered_no_space",
          item_name: itemName,
          requested_count: requestedCount,
          crafted_count: 0,
          missing_materials: [],
          summary: "当前在封闭掩体内空间不足，无法放置工作台完成3x3合成",
        };
      }
      const tableRecipesForPlan =
        tableOnlyRecipes.length > 0 ? tableOnlyRecipes : allKnownRecipes;
      // Use crafting_table from inventory or craft one from >= 4 planks
      let curCounts = countInventoryByName(bot);
      if ((curCounts.get("crafting_table") ?? 0) === 0) {
        const tableItem = bot.registry?.itemsByName?.crafting_table;
        const tableRecipes = tableItem ? getCraftableRecipesSafe(bot, tableItem.id, null) : [];
        const bestTarget3x3 = pickBestRecipeAnalysis(
          hypothetical3x3.length > 0 ? hypothetical3x3 : tableRecipesForPlan,
          bot,
          1,
          curCounts,
        );
        let recipePlanksForOne = 0;
        if (bestTarget3x3) {
          for (const [ingName, qty] of bestTarget3x3.reqs.entries()) {
            if (isPlanksName(ingName)) recipePlanksForOne += qty;
          }
        }
        const totalPlanksNow = countAllPlanks(curCounts);
        const chosenTableRecipe = pickTableRecipePreservingPlanks(
          tableRecipes,
          bot,
          curCounts,
          recipePlanksForOne,
        );
        if (chosenTableRecipe && totalPlanksNow >= 4 + recipePlanksForOne) {
          await ensureCraftFreeSlot(bot, "crafting_table", tableItem, 1, {
            signal,
            inShelter,
          });
          for (let tableTry = 0; tableTry < 2 && !signal?.aborted; tableTry += 1) {
            try {
              const beforeTables = countInventoryByName(bot).get("crafting_table") ?? 0;
              await bot.craft(chosenTableRecipe, 1, null);
              const sync = await waitForCraftInventoryConfirm(bot, "crafting_table", beforeTables, {
                expectedGain: 1,
                signal,
                verifySync: shouldVerifySync,
                timeoutMs: craftSyncTimeoutMs,
              });
              if (sync.aborted || !shouldVerifySync || sync.confirmed) {
                break;
              }
            } catch {
              break;
            }
          }
        }
        curCounts = countInventoryByName(bot);
      }

      if ((curCounts.get("crafting_table") ?? 0) === 0) {
        const havePlanks = countAllPlanks(curCounts);
        const bestTarget3x3 = pickBestRecipeAnalysis(tableRecipesForPlan, bot, 1, curCounts);
        let recipePlanksForOne = 0;
        let recipeStickPlanksForOne = 0;
        if (bestTarget3x3) {
          for (const [ingName, qty] of bestTarget3x3.reqs.entries()) {
            if (isPlanksName(ingName)) recipePlanksForOne += qty;
          }
          const sticksForOne = bestTarget3x3.reqs.get("stick") ?? 0;
          const haveSticks = curCounts.get("stick") ?? 0;
          if (itemName !== "stick" && sticksForOne > haveSticks) {
            recipeStickPlanksForOne = Math.ceil((sticksForOne - haveSticks) / 4) * 2;
          }
        }
        const needPlanks = 4 + recipePlanksForOne + recipeStickPlanksForOne;
        const missing =
          havePlanks < needPlanks
            ? [
                {
                  item: "oak_planks",
                  need: needPlanks,
                  have: havePlanks,
                  shortfall: needPlanks - havePlanks,
                },
              ]
            : [{ item: "crafting_table", need: 1, have: 0, shortfall: 1 }];
        const woodInfo = computeWoodShortfall(missing, curCounts, {
          needsTableCraft: true,
          recipePlanksForOne,
          recipeStickPlanksForOne,
        });
        return {
          ok: false,
          accepted: true,
          reason: "no_crafting_table",
          item_name: itemName,
          requested_count: requestedCount,
          crafted_count: 0,
          missing_materials: missing,
          ...(woodInfo.wood_shortfall_logs > 0 ? woodInfo : {}),
          summary:
            woodInfo.wood_shortfall_logs > 0
              ? `附近16格内无工作台且木料不足（还需约 ${woodInfo.wood_shortfall_logs} 根原木）`
              : "附近16格内无工作台且材料不足以制作工作台",
        };
      }

      const placed = await placeCraftingTableSafely(bot, {
        signal,
        verifyTimeoutMs: placeVerifyTimeoutMs,
        verifyPollMs: placeVerifyPollMs,
      });
      if (!placed.ok) {
        if (placed.reason === "mc_goal_cancelled" || signal?.aborted) {
          return { aborted: true };
        }
        const isEnclosed = isCrampedEnclosedSpace(bot, { inShelter });
        return {
          ok: false,
          accepted: true,
          reason: isEnclosed ? "sheltered_no_space" : placed.reason,
          item_name: itemName,
          requested_count: requestedCount,
          crafted_count: 0,
          missing_materials: [],
          summary: isEnclosed
            ? "当前在封闭掩体内空间不足，无法放置工作台完成3x3合成"
            : "周围3格内未找到安全实心地面放置工作台",
        };
      }
      craftingTableBlock = placed.tableBlock;
      stationPos = placed.station_pos || toStationPos(placed.tableBlock?.position);
      placedTable = true;
      usedTable = true;
      if (stationPos && typeof onPlacedPos === "function") {
        try {
          onPlacedPos(stationPos);
        } catch {
          // Ignore placed-station callback errors
        }
      }
    }
  }

  // Step 3: Craft batches up to requestedCount
  let craftedCount = 0;
  let craftError = false;
  let craftUnconfirmed = false;
  let tableTooFar = false;
  let unconfirmedRetries = 0;
  while (craftedCount < requestedCount && !signal?.aborted) {
    const activeTable = usedTable ? craftingTableBlock : null;
    if (usedTable && activeTable?.position) {
      const tableDist = distance3D(bot?.entity?.position, activeTable.position);
      if (!Number.isFinite(tableDist) || tableDist > MAX_TABLE_INTERACT_DISTANCE) {
        tableTooFar = true;
        craftError = true;
        break;
      }
    }
    const availableRecipes = getCraftableRecipesSafe(bot, targetItem.id, activeTable);
    if (availableRecipes.length === 0) break;

    const recipe = availableRecipes[0];
    const perBatch = getRecipeResultCount(recipe);
    const remaining = requestedCount - craftedCount;
    const batchesDesired = Math.ceil(remaining / perBatch);
    const curCounts = countInventoryByName(bot);
    const reqs = extractRecipeIngredients(recipe, bot);

    let maxBatches = batchesDesired;
    if (reqs.size > 0) {
      for (const [ingName, qty] of reqs.entries()) {
        const have = curCounts.get(ingName) ?? 0;
        maxBatches = Math.min(maxBatches, Math.floor(have / qty));
      }
    }
    if (maxBatches <= 0) {
      // Fallback: try 1 batch if recipe didn't expose delta/ingredients
      if (reqs.size === 0) {
        maxBatches = 1;
      } else {
        break;
      }
    }

    // Before crafting a non-stacking / non-merging output at 0 free slots, clear junk best-effort
    // so Mineflayer/Paper does not silently fail or reject the craft due to a full inventory.
    await ensureCraftFreeSlot(bot, itemName, targetItem, perBatch, { signal, inShelter });
    if (signal?.aborted) break;

    try {
      const beforeTargetCount = countInventoryByName(bot).get(itemName) ?? 0;
      const expectedGain = maxBatches * perBatch;
      await bot.craft(recipe, maxBatches, activeTable);
      const sync = await waitForCraftInventoryConfirm(bot, itemName, beforeTargetCount, {
        expectedGain,
        signal,
        verifySync: shouldVerifySync,
        timeoutMs: craftSyncTimeoutMs,
      });
      if (sync.aborted) break;
      if (shouldVerifySync && !sync.confirmed) {
        if (unconfirmedRetries < 1) {
          unconfirmedRetries += 1;
          continue;
        }
        craftUnconfirmed = true;
        craftError = true;
        break;
      }
      craftedCount += sync.gained > 0 ? sync.gained : expectedGain;
    } catch {
      craftError = true;
      break;
    }
  }

  if (signal?.aborted) {
    return { aborted: true };
  }

  const stationMeta = {
    ...(stationPos ? { station_pos: stationPos } : {}),
    ...(placedTable ? { placed_table: true } : {}),
    ...(placedTable && stationPos ? { placed_stations: [stationPos] } : {}),
  };

  if (craftedCount === 0) {
    if (craftUnconfirmed) {
      return {
        ok: false,
        accepted: true,
        reason: "craft_not_confirmed",
        item_name: itemName,
        requested_count: requestedCount,
        crafted_count: 0,
        ...stationMeta,
        missing_materials: [],
        summary: `合成${itemName}未获服务端确认（背包同步异常）`,
      };
    }
    if (tableTooFar) {
      return {
        ok: false,
        accepted: true,
        reason: "table_too_far",
        item_name: itemName,
        requested_count: requestedCount,
        crafted_count: 0,
        ...stationMeta,
        missing_materials: [],
        summary: `工作台距离过远，无法完成合成${itemName}`,
      };
    }
    const countsAfter = countInventoryByName(bot);
    const hasAnyHandIngredientAfter = handAllRecipes.some((r) => {
      const reqs = extractRecipeIngredients(r, bot);
      for (const ing of reqs.keys()) {
        if ((countsAfter.get(ing) ?? 0) > 0) return true;
      }
      return false;
    });
    const missCandidatesAfter =
      tableOnlyRecipes.length > 0 && !hasAnyHandIngredientAfter
        ? tableOnlyRecipes
        : allKnownRecipes;
    const bestMiss = pickBestRecipeAnalysis(missCandidatesAfter, bot, requestedCount, countsAfter);
    const missing = bestMiss?.missing ?? [];
    if (missing.length > 0) {
      const woodInfo = computeWoodShortfall(missing, countsAfter, {
        needsTableCraft: !usedTable && needsTableCraft,
      });
      return {
        ok: false,
        accepted: true,
        reason: "missing_materials",
        item_name: itemName,
        requested_count: requestedCount,
        crafted_count: 0,
        ...stationMeta,
        missing_materials: missing,
        ...(woodInfo.wood_shortfall_logs > 0 ? woodInfo : {}),
        summary: formatMissingSummary(missing, woodInfo),
      };
    }
    if (needsFreeSlotForCraft(bot, itemName, targetItem, 1)) {
      return {
        ok: false,
        accepted: true,
        reason: "inventory_full",
        item_name: itemName,
        requested_count: requestedCount,
        crafted_count: 0,
        ...stationMeta,
        missing_materials: [],
        summary: `背包已满(无空位)，无法完成合成${itemName}`,
      };
    }
    return {
      ok: false,
      accepted: true,
      reason: craftError ? "craft_failed" : "missing_materials",
      item_name: itemName,
      requested_count: requestedCount,
      crafted_count: 0,
      ...stationMeta,
      missing_materials: [],
      summary: craftError ? `合成${itemName}失败` : `缺少合成${itemName}的材料`,
    };
  }

  // Step 4: Post-craft auto-equip check
  const equippedItems = [];
  if (autoEquip) {
    const eqGear = await autoEquipBestGear(bot, { includeShield: true });
    equippedItems.push(...eqGear);
    if (getWeaponScore(itemName) > 0) {
      const prevHeld = extractCanonicalItemName(bot.heldItem);
      const bestWeapon = await equipBestWeapon(bot);
      if (bestWeapon && bestWeapon !== prevHeld && !equippedItems.includes(bestWeapon)) {
        equippedItems.push(bestWeapon);
      }
    }
  }

  const partial = craftedCount < requestedCount;
  let remainingMissing = [];
  if (partial) {
    const countsEnd = countInventoryByName(bot);
    const bestRem = pickBestRecipeAnalysis(
      allKnownRecipes,
      bot,
      requestedCount - craftedCount,
      countsEnd,
    );
    remainingMissing = bestRem?.missing ?? [];
  }

  const summary = partial
    ? `已部分合成 ${itemName} x${craftedCount}/${requestedCount}，${formatMissingSummary(remainingMissing)}`
    : `已合成 ${itemName} x${craftedCount}`;

  return {
    ok: true,
    accepted: true,
    item_name: itemName,
    requested_count: requestedCount,
    crafted_count: craftedCount,
    partial,
    used_table: usedTable,
    ...stationMeta,
    equipped_items: equippedItems,
    missing_materials: remainingMissing,
    summary,
  };
}
