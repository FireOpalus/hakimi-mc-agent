import { normalizeCanonicalItemId, normalizeDimension } from "./protocol.mjs";
import { extractCanonicalItemName, getInventoryItems } from "./survival.mjs";

export const MIN_CRAFT_COUNT = 1;
export const MAX_CRAFT_COUNT = 16;
export const CRAFTING_TABLE_SEARCH_RADIUS = 28;
export const CRAFTING_TABLE_PLACE_RADIUS = 3;
export const MAX_WOOD_PREPROCESS_DEPTH = 2;

export const WOOD_SPECIES = [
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

export const LOG_TO_PLANKS = new Map();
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

export function countAllPlanks(countsMap) {
  let total = 0;
  for (const [name, count] of countsMap.entries()) {
    if (name.endsWith("_planks")) total += count;
  }
  return total;
}

export function resolveItemNameById(bot, id) {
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

export function getAllRecipesSafe(bot, itemId, tableHint) {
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

export function getCraftableRecipesSafe(bot, itemId, tableBlock) {
  if (typeof bot?.recipesFor !== "function") return [];
  const res = bot.recipesFor(itemId, null, 1, tableBlock);
  return Array.isArray(res) ? res : [];
}

export function countPotentialPlanksFromLogs(countsMap) {
  let planksFromLogs = 0;
  for (const [name, cnt] of countsMap.entries()) {
    if (cnt <= 0) continue;
    if (LOG_TO_PLANKS.has(name)) {
      const yieldPerLog = name.includes("bamboo_block") ? 2 : 4;
      planksFromLogs += cnt * yieldPerLog;
    }
  }
  return planksFromLogs;
}

export function estimateVirtualCountsWithWood(countsMap) {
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

export function sleepCraftAbortable(ms, signal) {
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

const crafting = new WeakSet();

// Paper can send the previous grid's result while Mineflayer is already
// placing the next ingredient. A one-plank button is a valid intermediate
// recipe for sticks. Pace the recipe clicks, then re-read the settled bag.
// Mineflayer captures the bot in craft(), so scope the hook to this call.
export async function craftSettled(bot, recipe, batches, table, signal) {
  if (signal?.aborted) throw new Error("mc_goal_cancelled");
  if (!bot._client || typeof bot.clickWindow !== "function" || !bot.supportFeature?.("stateIdUsed")) {
    return bot.craft(recipe, batches, table);
  }
  if (crafting.has(bot)) throw new Error("craft_busy");
  const click = bot.clickWindow;
  const paced = async (...args) => {
    if (signal?.aborted) throw new Error("mc_goal_cancelled");
    const result = await click.apply(bot, args);
    await sleepCraftAbortable(60, signal);
    return result;
  };
  crafting.add(bot);
  bot.clickWindow = paced;
  try {
    await bot.craft(recipe, batches, table);
    await sleepCraftAbortable(145, signal);
  } finally {
    if (bot.clickWindow === paced) bot.clickWindow = click;
    crafting.delete(bot);
  }
}

/**
 * Wait briefly for Paper/Vanilla post-close_window inventory sync packets after `bot.craft()`.
 * Resolves immediately once the crafted item delta reaches `expectedGain`; on live servers,
 * waits for full multi-batch delivery instead of returning on the first partial packet and
 * detects silent server-side window_click rollbacks instead of reporting phantom crafting success.
 */
export async function waitForCraftInventoryConfirm(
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
      await craftSettled(bot, recipe, batches, null, signal);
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
      await craftSettled(bot, recipe, maxBatches, null, signal);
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
export async function preprocessWoodMaterials(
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
