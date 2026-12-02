import { normalizeCanonicalItemId } from "./protocol.mjs";
import {
  collectEquipmentSnapshot,
  collectInventorySnapshot,
  detectEnvironmentalHazard,
  executeDropJunkAction,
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
import {
  FURNACE_SEARCH_RADIUS,
  executeSmeltAction,
  findNearbyFurnace,
  pickBestFuel,
} from "./smelting.mjs";
import {
  checkHarvestToolTier,
  executeHuntAction,
  isBedName,
} from "./world_actions.mjs";
import {
  CREEPER_SAFE_DISTANCE,
  findCriticalGoalInterruptThreat,
  findNearestAnyHostile,
  findNearestCreeper,
} from "./combat.mjs";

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

const OVERWORLD_LOG_SET = new Set(OVERWORLD_LOG_BLOCKS);
const LOG_SPECIES_SET = new Set([...OVERWORLD_LOG_BLOCKS, ...NETHER_STEM_BLOCKS]);

const PLANKS_TO_SOURCE_LOGS = Object.freeze({
  crimson_planks: Object.freeze(["crimson_stem", "stripped_crimson_stem", "crimson_hyphae"]),
  warped_planks: Object.freeze(["warped_stem", "stripped_warped_stem", "warped_hyphae"]),
});

const WOOL_COLORS = Object.freeze([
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

const BED_NAMES = new Set(WOOL_COLORS.map((c) => `${c}_bed`));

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

function countOwnedItem(bot, itemName) {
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

function pickBestBedColor(bot) {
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

function resolveBedTarget(bot, requested) {
  if (requested !== "bed") return requested;
  return pickBestBedColor(bot).bedName;
}

function getSourceLogNameForPlanks(plankName) {
  if (Object.hasOwn(PLANKS_TO_SOURCE_LOGS, plankName)) {
    return PLANKS_TO_SOURCE_LOGS[plankName][0];
  }
  if (plankName.endsWith("_planks")) {
    return `${plankName.slice(0, -"_planks".length)}_log`;
  }
  return "";
}

function computeWoodInventory(counts) {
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

function findAvailableLogBlockOrder(bot, preferredLogName = "") {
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

function hasAnyNearbyBlock(bot, blockNames, maxDistance = 32) {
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

function findAnyLogInInventory(counts, { onlyOverworld = false } = {}) {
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
export async function executeAcquireAction(
  bot,
  params,
  {
    gatherBlocksFn,
    gotoFn = null,
    collectDropsFn = null,
    autoEquip = true,
    combatMode = "evade",
    signal = null,
    nowFn = () => Date.now(),
    deadlineMs = null,
    maxSteps = MAX_ACQUIRE_STEPS,
    maxDepth = MAX_ACQUIRE_DEPTH,
    smeltPollIntervalMs = 350,
    huntAttackCooldownMs = null,
    isUnreachableFn = null,
    markUnreachableFn = null,
    inShelter = false,
    combatState = null,
    verifyCraftSync = null,
    craftSyncTimeoutMs = 450,
    onPlacedStation = null,
    onPlacedPos = null,
  } = {},
) {
  const parsed = parseAcquireParams(params);
  if (parsed.error) {
    return {
      ok: false,
      accepted: false,
      reason: parsed.error,
      item_name: parsed.itemName || "",
      summary:
        parsed.error === "acquire_item_not_supported"
          ? `暂不支持自动筹料合成: ${parsed.itemName}`
          : parsed.error === "invalid_item_name"
            ? "目标物品ID无效"
            : "筹料数量需为1到16的整数",
    };
  }

  const requestedItem = parsed.itemName;
  const requestedCount = parsed.count;
  const effectiveTarget = resolveBedTarget(bot, requestedItem);
  const initialHave = countOwnedItem(bot, requestedItem);

  if (initialHave >= requestedCount) {
    return {
      ok: true,
      accepted: true,
      item_name: effectiveTarget,
      requested_count: requestedCount,
      acquired_count: 0,
      owned_count: initialHave,
      already_owned: true,
      steps_completed: [],
      summary: `背包已有 ${effectiveTarget} x${initialHave}，无需重复筹料`,
    };
  }

  const ctx = {
    steps: [],
    stepCount: 0,
    maxSteps: Math.max(1, Math.min(20, maxSteps)),
    maxDepth: Math.max(1, Math.min(8, maxDepth)),
    deadlineMs:
      typeof deadlineMs === "number" && Number.isFinite(deadlineMs)
        ? deadlineMs
        : nowFn() + 28_000,
    visiting: new Set(),
    blockerReason: "",
    blockerItem: "",
    threatMob: "",
    woodShortfallLogs: 0,
    woodShortfallPlanks: 0,
    stationPos: null,
    stationType: "",
    placedTable: false,
    placedFurnace: false,
    placedStations: [],
    placedStationKeys: new Set(),
    remainingInFurnace: 0,
    resolvedTarget: effectiveTarget,
  };

  const toNormStationPos = (pos) => {
    if (!pos) return null;
    const x = Math.floor(Number(Array.isArray(pos) ? pos[0] : pos.x));
    const y = Math.floor(Number(Array.isArray(pos) ? pos[1] : pos.y));
    const z = Math.floor(Number(Array.isArray(pos) ? pos[2] : pos.z));
    if (![x, y, z].every(Number.isFinite)) return null;
    return { x, y, z };
  };

  const notifyPlacedStation = (pos) => {
    const norm = toNormStationPos(pos);
    if (!norm) return;
    const key = `${norm.x},${norm.y},${norm.z}`;
    const isNew = !ctx.placedStationKeys.has(key);
    if (isNew) {
      ctx.placedStationKeys.add(key);
      ctx.placedStations.push(norm);
    }
    if (isNew) {
      if (typeof onPlacedStation === "function") {
        try {
          onPlacedStation(norm);
        } catch {
          // Ignore placed-station callback errors
        }
      }
      if (typeof onPlacedPos === "function" && onPlacedPos !== onPlacedStation) {
        try {
          onPlacedPos(norm);
        } catch {
          // Ignore placed-pos callback errors
        }
      }
    }
  };

  const recordStationFromResult = (res, defaultType) => {
    if (!res) return;
    if (res.placed_table) ctx.placedTable = true;
    if (res.placed_furnace) ctx.placedFurnace = true;
    if (Array.isArray(res.placed_stations)) {
      for (const p of res.placed_stations) notifyPlacedStation(p);
    }
    if (Array.isArray(res.placed_positions)) {
      for (const p of res.placed_positions) notifyPlacedStation(p);
    }
    const primaryPos = res.station_pos || res.furnace_pos || res.chest_pos || null;
    if (res.placed_table || res.placed_furnace || res.placed_chest) {
      if (primaryPos) notifyPlacedStation(primaryPos);
    }
    if (!primaryPos) return;
    const normPrimary = toNormStationPos(primaryPos) || primaryPos;
    if (res.placed_table || res.placed_furnace || res.placed_chest || !ctx.stationPos) {
      ctx.stationPos = normPrimary;
      ctx.stationType = res.placed_furnace
        ? "furnace"
        : res.placed_table
          ? "crafting_table"
          : res.placed_chest
            ? "chest"
            : defaultType || ctx.stationType;
    }
  };

  const isInCrampedShelter = () => isCrampedEnclosedSpace(bot, { inShelter });

  const checkInterrupt = () => {
    if (signal?.aborted) {
      return { stopped: true, reason: "mc_goal_cancelled" };
    }
    if (nowFn() >= ctx.deadlineMs) {
      return { stopped: true, reason: "time_budget_reached" };
    }
    if (ctx.stepCount >= ctx.maxSteps) {
      return { stopped: true, reason: "step_limit_reached" };
    }
    const hazard = detectEnvironmentalHazard(bot);
    if (hazard.severity >= 2) {
      return { stopped: true, reason: "interrupted_by_hazard" };
    }
    if (!isInCrampedShelter() && findNearestCreeper(bot, CREEPER_SAFE_DISTANCE, { ignoreOccluded: true })) {
      ctx.threatMob = "creeper";
      return { stopped: true, reason: "interrupted_by_threat", threatMob: "creeper" };
    }
    if (
      !isInCrampedShelter() &&
      combatMode === "evade" &&
      typeof bot.health === "number" &&
      bot.health <= 7
    ) {
      const hostile = findNearestAnyHostile(bot, 12, combatState, nowFn());
      if (hostile) {
        ctx.threatMob = hostile.name || "";
        return { stopped: true, reason: "interrupted_by_low_health", threatMob: hostile.name || "" };
      }
    }
    if (!isInCrampedShelter()) {
      const threat = findCriticalGoalInterruptThreat(bot, {
        combatState,
        nowMs: nowFn(),
      });
      if (threat) {
        ctx.threatMob = threat.name || "";
        return { stopped: true, reason: "interrupted_by_threat", threatMob: threat.name || "" };
      }
    }
    return null;
  };

  const recordBlocker = (reason, item) => {
    if (!ctx.blockerReason) {
      ctx.blockerReason = reason;
      ctx.blockerItem = item || "";
    }
  };

  const runGather = async (blockNames, count, labelItem) => {
    const intr = checkInterrupt();
    if (intr) return { ok: false, reason: intr.reason, item: labelItem };
    if (isInCrampedShelter()) {
      const itemLabel = labelItem || blockNames[0] || "";
      recordBlocker("sheltered_no_space", itemLabel);
      return { ok: false, reason: "sheltered_no_space", item: itemLabel };
    }
    if (typeof gatherBlocksFn !== "function") {
      return { ok: false, reason: "gather_unavailable", item: labelItem };
    }
    if (collectInventorySnapshot(bot).free_slots === 0) {
      await executeDropJunkAction(
        bot,
        { max_stacks: 2 },
        { signal, inShelter, isCramped: false, targetFreeSlots: 1, tossDelayMs: 0 },
      );
      if (signal?.aborted) return { ok: false, reason: "mc_goal_cancelled", item: labelItem };
    }
    ctx.stepCount += 1;
    const boundedCount = Math.max(1, Math.min(8, Math.ceil(count)));
    let res;
    try {
      res = await gatherBlocksFn(blockNames, boundedCount, signal);
    } catch {
      return { ok: false, reason: "gather_failed", item: labelItem || blockNames[0] || "" };
    }
    if (res?.aborted) return { ok: false, reason: "mc_goal_cancelled", item: labelItem };
    if (res?.ok && (res.collected_count ?? 0) > 0) {
      const blk = res.block || blockNames[0] || labelItem;
      ctx.steps.push(`gather:${blk}x${res.collected_count}`);
      return { ok: true, collected: res.collected_count, block: blk };
    }
    return {
      ok: false,
      reason: res?.reason || "block_not_found",
      item: labelItem || blockNames[0] || "",
    };
  };

  const ensureWoodPlanks = async (
    totalPlanksRequired,
    { sameSpeciesMin = 0, preferredSpeciesPlanks = "", requiredSpeciesPlanks = "" } = {},
    depth = 0,
  ) => {
    const intr = checkInterrupt();
    if (intr) return { ok: false, reason: intr.reason, item: "log" };
    const counts = countInventoryByName(bot);
    const wood = computeWoodInventory(counts);
    const reqSpeciesInfo = requiredSpeciesPlanks
      ? wood.bySpecies.get(requiredSpeciesPlanks) || { planks: 0, logs: 0 }
      : null;
    const reqSpeciesPot = reqSpeciesInfo ? reqSpeciesInfo.planks + reqSpeciesInfo.logs * 4 : 0;

    const totalShortfall = Math.max(0, totalPlanksRequired - wood.totalPotentialPlanks);
    const speciesShortfall = requiredSpeciesPlanks
      ? Math.max(0, Math.max(sameSpeciesMin, totalPlanksRequired) - reqSpeciesPot)
      : sameSpeciesMin > 0
        ? Math.max(0, sameSpeciesMin - wood.bestSpeciesPotential)
        : 0;
    const planksNeeded = Math.max(totalShortfall, speciesShortfall);
    if (planksNeeded <= 0) {
      return { ok: true };
    }
    const logsNeeded = Math.max(1, Math.min(6, Math.ceil(planksNeeded / 4)));
    const fallbackLogLabel = requiredSpeciesPlanks
      ? getSourceLogNameForPlanks(requiredSpeciesPlanks) || "oak_log"
      : "oak_log";

    if (isInCrampedShelter()) {
      ctx.woodShortfallPlanks = Math.max(ctx.woodShortfallPlanks, planksNeeded);
      ctx.woodShortfallLogs = Math.max(ctx.woodShortfallLogs, Math.ceil(planksNeeded / 4));
      recordBlocker("sheltered_no_space", fallbackLogLabel);
      return { ok: false, reason: "sheltered_no_space", item: fallbackLogLabel };
    }

    if (requiredSpeciesPlanks) {
      const targetLogs = Object.hasOwn(PLANKS_TO_SOURCE_LOGS, requiredSpeciesPlanks)
        ? [...PLANKS_TO_SOURCE_LOGS[requiredSpeciesPlanks]]
        : [getSourceLogNameForPlanks(requiredSpeciesPlanks)].filter(Boolean);
      const g = await runGather(targetLogs, logsNeeded, targetLogs[0] || fallbackLogLabel);
      if (!g.ok) {
        recordBlocker(g.reason, g.item || fallbackLogLabel);
        return g;
      }
      const afterWood = computeWoodInventory(countInventoryByName(bot));
      const afterInfo = afterWood.bySpecies.get(requiredSpeciesPlanks) || { planks: 0, logs: 0 };
      const afterPot = afterInfo.planks + afterInfo.logs * 4;
      if (afterPot >= Math.max(sameSpeciesMin, totalPlanksRequired)) {
        return { ok: true };
      }
      recordBlocker("missing_materials", targetLogs[0] || fallbackLogLabel);
      return { ok: false, reason: "missing_materials", item: targetLogs[0] || fallbackLogLabel };
    }

    let preferredLog = "";
    if (preferredSpeciesPlanks && preferredSpeciesPlanks.endsWith("_planks")) {
      preferredLog = getSourceLogNameForPlanks(preferredSpeciesPlanks);
    } else if (wood.bestSpeciesLogName) {
      preferredLog = wood.bestSpeciesLogName;
    }
    const logOrder = findAvailableLogBlockOrder(bot, preferredLog);
    // Try gathering a single consistent species first to avoid split-species planks.
    for (const singleLog of logOrder.slice(0, 3)) {
      if (!hasAnyNearbyBlock(bot, [singleLog], 32)) continue;
      const beforePotential = computeWoodInventory(countInventoryByName(bot)).totalPotentialPlanks;
      const g = await runGather([singleLog], logsNeeded, singleLog);
      if (g.ok) {
        const afterWood = computeWoodInventory(countInventoryByName(bot));
        if (
          afterWood.totalPotentialPlanks >= totalPlanksRequired &&
          (sameSpeciesMin <= 0 || afterWood.bestSpeciesPotential >= sameSpeciesMin)
        ) {
          return { ok: true };
        }
        if (afterWood.totalPotentialPlanks <= beforePotential) {
          continue;
        }
        if (depth < ctx.maxDepth - 1) {
          return await ensureWoodPlanks(
            totalPlanksRequired,
            { sameSpeciesMin, preferredSpeciesPlanks },
            depth + 1,
          );
        }
        continue;
      }
      const gReason = typeof g.reason === "string" ? g.reason : "";
      if (gReason === "mc_goal_cancelled" || gReason.startsWith("interrupted_")) {
        return g;
      }
    }
    // Fallback: gather any overworld log
    const fallback = await runGather(OVERWORLD_LOG_BLOCKS, logsNeeded, "oak_log");
    if (!fallback.ok) {
      recordBlocker(fallback.reason, fallback.item || "oak_log");
      return fallback;
    }
    const afterWood = computeWoodInventory(countInventoryByName(bot));
    if (
      afterWood.totalPotentialPlanks >= totalPlanksRequired &&
      (sameSpeciesMin <= 0 || afterWood.bestSpeciesPotential >= sameSpeciesMin)
    ) {
      return { ok: true };
    }
    recordBlocker("missing_materials", "oak_log");
    return { ok: false, reason: "missing_materials", item: "oak_log" };
  };

  const ensureFuelForSmelt = async (
    smeltCount,
    depth,
    { inputItemName = "", avoidCoal = false } = {},
  ) => {
    const counts = countInventoryByName(bot);
    const existingFuel = pickBestFuel(counts, { inputItemName, targetCount: smeltCount });
    if (existingFuel && existingFuel.have * existingFuel.capacity >= smeltCount) {
      return { ok: true };
    }
    if (
      !avoidCoal &&
      !ctx.visiting.has("coal") &&
      hasAnyNearbyBlock(bot, ["coal_ore", "deepslate_coal_ore"], 32)
    ) {
      const coalRes = await ensureItem("coal", 1, depth + 1);
      if (coalRes.ok) return { ok: true };
    }
    // Fall back to logs -> planks as fuel; reserve input logs if smelting logs into charcoal.
    const fuelPlanksNeed = Math.max(4, Math.ceil(smeltCount / 1.5));
    const reservedInputPlanks =
      inputItemName && getPlanksForLog(inputItemName) ? smeltCount * 4 : 0;
    const woodRes = await ensureWoodPlanks(
      fuelPlanksNeed + reservedInputPlanks,
      {},
      depth + 1,
    );
    if (!woodRes.ok) {
      const fallbackFuel = pickBestFuel(countInventoryByName(bot), {
        inputItemName,
        targetCount: smeltCount,
      });
      if (fallbackFuel && fallbackFuel.have * fallbackFuel.capacity >= 1) {
        return { ok: true };
      }
      return woodRes;
    }
    return { ok: true };
  };

  const ensureItem = async (rawTarget, desiredCount, depth = 0) => {
    const intr = checkInterrupt();
    if (intr) return { ok: false, reason: intr.reason, item: rawTarget };
    if (depth > ctx.maxDepth) {
      recordBlocker("max_depth_reached", rawTarget);
      return { ok: false, reason: "max_depth_reached", item: rawTarget };
    }

    const isGenericBedRequest = rawTarget === "bed";
    const target = isGenericBedRequest ? pickBestBedColor(bot).bedName : rawTarget;
    const visitKey = isGenericBedRequest ? "bed" : target;
    const haveNow = countOwnedItem(bot, isGenericBedRequest ? "bed" : target);
    if (haveNow >= desiredCount) {
      return { ok: true };
    }
    const need = desiredCount - haveNow;

    if (ctx.visiting.has(visitKey)) {
      recordBlocker("dependency_cycle", visitKey);
      return { ok: false, reason: "dependency_cycle", item: visitKey };
    }
    ctx.visiting.add(visitKey);

    try {
      // 1. Direct gatherable materials
      if (target === "cobblestone" || target === "cobbled_deepslate") {
        const belowZero = (bot?.entity?.position?.y ?? 64) < 0;
        if (target === "cobblestone" && depth > 0) {
          const curStoneTotal =
            countOwnedItem(bot, "cobblestone") + countOwnedItem(bot, "cobbled_deepslate");
          if (curStoneTotal >= desiredCount) {
            return { ok: true };
          }
        }
        const tier = checkHarvestToolTier(bot, target === "cobbled_deepslate" || belowZero ? "deepslate" : "stone");
        if (!tier.ok) {
          const pickRes = await ensureItem(tier.requiredTool || "wooden_pickaxe", 1, depth + 1);
          if (!pickRes.ok) return pickRes;
        }
        let stoneBlocks;
        if (target === "cobbled_deepslate") {
          stoneBlocks = ["deepslate", "cobbled_deepslate"];
        } else if (
          belowZero ||
          (!hasAnyNearbyBlock(bot, ["stone", "cobblestone"], 32) &&
            hasAnyNearbyBlock(bot, ["deepslate", "cobbled_deepslate"], 32))
        ) {
          stoneBlocks = ["deepslate", "cobbled_deepslate", "stone", "cobblestone"];
        } else {
          stoneBlocks = ["stone", "cobblestone", "deepslate", "cobbled_deepslate"];
        }
        const stoneNeed =
          target === "cobblestone" && depth > 0
            ? Math.max(
                1,
                desiredCount -
                  (countOwnedItem(bot, "cobblestone") + countOwnedItem(bot, "cobbled_deepslate")),
              )
            : need;
        const g = await runGather(stoneBlocks, stoneNeed, target);
        if (!g.ok) {
          recordBlocker(g.reason, stoneBlocks[0]);
          return g;
        }
        const afterCobble = countOwnedItem(bot, "cobblestone");
        const afterDeepslate = countOwnedItem(bot, "cobbled_deepslate");
        if (target === "cobbled_deepslate") {
          if (afterDeepslate >= desiredCount) return { ok: true };
        } else {
          if (afterCobble >= desiredCount) return { ok: true };
          if (depth > 0 && afterCobble + afterDeepslate >= desiredCount) {
            return { ok: true };
          }
          if (depth === 0 && (belowZero || afterCobble === 0) && afterDeepslate >= desiredCount) {
            ctx.resolvedTarget = "cobbled_deepslate";
            return { ok: true };
          }
        }
        recordBlocker("partial_gather", stoneBlocks[0]);
        return { ok: false, reason: "partial_gather", item: stoneBlocks[0] };
      }

      if (target === "coal") {
        const counts = countInventoryByName(bot);
        if ((counts.get("coal") ?? 0) + (counts.get("charcoal") ?? 0) >= desiredCount) {
          return { ok: true };
        }
        if (hasAnyNearbyBlock(bot, ["coal_ore", "deepslate_coal_ore"], 32)) {
          const tier = checkHarvestToolTier(bot, "coal_ore");
          if (!tier.ok) {
            const pickRes = await ensureItem(tier.requiredTool || "wooden_pickaxe", 1, depth + 1);
            if (!pickRes.ok) return pickRes;
          }
          const g = await runGather(["coal_ore", "deepslate_coal_ore"], need, "coal_ore");
          if (g.ok) {
            const afterCoalCounts = countInventoryByName(bot);
            if ((afterCoalCounts.get("coal") ?? 0) + (afterCoalCounts.get("charcoal") ?? 0) >= desiredCount) {
              return { ok: true };
            }
          }
        }
        // Fallback: smelt charcoal from overworld logs (reusing depth since coal is in visiting)
        const curCounts = countInventoryByName(bot);
        const charcoalTarget = Math.max(1, desiredCount - (curCounts.get("coal") ?? 0));
        const charRes = await ensureItem("charcoal", charcoalTarget, depth);
        if (charRes.ok && depth === 0) {
          ctx.resolvedTarget = "charcoal";
        }
        return charRes;
      }

      if (target === "raw_iron") {
        const tier = checkHarvestToolTier(bot, "iron_ore");
        if (!tier.ok) {
          const pickRes = await ensureItem(tier.requiredTool || "stone_pickaxe", 1, depth + 1);
          if (!pickRes.ok) return pickRes;
        }
        const g = await runGather(["iron_ore", "deepslate_iron_ore"], need, "iron_ore");
        if (!g.ok) {
          recordBlocker(g.reason, "iron_ore");
          return g;
        }
        const after = countOwnedItem(bot, "raw_iron");
        if (after >= desiredCount) return { ok: true };
        recordBlocker("partial_gather", "iron_ore");
        return { ok: false, reason: "partial_gather", item: "iron_ore" };
      }

      if (target === "raw_gold") {
        const tier = checkHarvestToolTier(bot, "gold_ore");
        if (!tier.ok) {
          const pickRes = await ensureItem(tier.requiredTool || "iron_pickaxe", 1, depth + 1);
          if (!pickRes.ok) return pickRes;
        }
        const g = await runGather(["gold_ore", "deepslate_gold_ore"], need, "gold_ore");
        if (!g.ok) {
          recordBlocker(g.reason, "gold_ore");
          return g;
        }
        const after = countOwnedItem(bot, "raw_gold");
        if (after >= desiredCount) return { ok: true };
        recordBlocker("partial_gather", "gold_ore");
        return { ok: false, reason: "partial_gather", item: "gold_ore" };
      }

      if (target === "diamond") {
        const tier = checkHarvestToolTier(bot, "diamond_ore");
        if (!tier.ok) {
          const pickRes = await ensureItem(tier.requiredTool || "iron_pickaxe", 1, depth + 1);
          if (!pickRes.ok) return pickRes;
        }
        const g = await runGather(["diamond_ore", "deepslate_diamond_ore"], need, "diamond_ore");
        if (!g.ok) {
          recordBlocker(g.reason, "diamond_ore");
          return g;
        }
        const after = countOwnedItem(bot, "diamond");
        if (after >= desiredCount) return { ok: true };
        recordBlocker("partial_gather", "diamond_ore");
        return { ok: false, reason: "partial_gather", item: "diamond_ore" };
      }

      if (target === "obsidian") {
        const tier = checkHarvestToolTier(bot, "obsidian");
        if (!tier.ok) {
          const pickRes = await ensureItem(tier.requiredTool || "diamond_pickaxe", 1, depth + 1);
          if (!pickRes.ok) return pickRes;
        }
        const g = await runGather(["obsidian"], need, "obsidian");
        if (!g.ok) {
          recordBlocker(g.reason, "obsidian");
          return g;
        }
        const after = countOwnedItem(bot, "obsidian");
        if (after >= desiredCount) return { ok: true };
        recordBlocker("partial_gather", "obsidian");
        return { ok: false, reason: "partial_gather", item: "obsidian" };
      }

      if (target === "flint") {
        const g = await runGather(["gravel"], Math.min(8, Math.max(3, need * 3)), "gravel");
        if (!g.ok) {
          recordBlocker(g.reason, "gravel");
          return g;
        }
        if (countOwnedItem(bot, "flint") >= desiredCount) return { ok: true };
        recordBlocker("missing_materials", "flint");
        return { ok: false, reason: "missing_materials", item: "flint" };
      }

      if (target === "wheat") {
        const counts = countInventoryByName(bot);
        if ((counts.get("hay_block") ?? 0) > 0) {
          ctx.stepCount += 1;
          const unpack = await executeCraftAction(
            bot,
            { item_name: "wheat", count: Math.min(16, need) },
            { gotoFn, autoEquip: false, signal, onPlacedPos: notifyPlacedStation },
          );
          recordStationFromResult(unpack, "crafting_table");
          if (unpack?.aborted) return { ok: false, reason: "mc_goal_cancelled", item: "wheat" };
          if (unpack?.ok) {
            ctx.steps.push(`craft:wheatx${unpack.crafted_count}`);
            if (countOwnedItem(bot, "wheat") >= desiredCount) return { ok: true };
          }
        }
        const g = await runGather(["hay_block", "wheat"], Math.min(4, need), "wheat");
        if (!g.ok) {
          recordBlocker(g.reason, "wheat");
          return g;
        }
        const afterCounts = countInventoryByName(bot);
        if ((afterCounts.get("hay_block") ?? 0) > 0 && countOwnedItem(bot, "wheat") < desiredCount) {
          ctx.stepCount += 1;
          const unpack = await executeCraftAction(
            bot,
            { item_name: "wheat", count: Math.min(16, desiredCount - countOwnedItem(bot, "wheat")) },
            { gotoFn, autoEquip: false, signal, onPlacedPos: notifyPlacedStation },
          );
          recordStationFromResult(unpack, "crafting_table");
          if (unpack?.ok) ctx.steps.push(`craft:wheatx${unpack.crafted_count}`);
        }
        if (countOwnedItem(bot, "wheat") >= desiredCount) return { ok: true };
        recordBlocker("missing_materials", "wheat");
        return { ok: false, reason: "missing_materials", item: "wheat" };
      }

      if (isPlanksName(target)) {
        const isRequiredSpecies = Object.hasOwn(PLANKS_TO_SOURCE_LOGS, target);
        const w = await ensureWoodPlanks(
          desiredCount,
          {
            sameSpeciesMin: desiredCount,
            preferredSpeciesPlanks: target,
            requiredSpeciesPlanks: isRequiredSpecies ? target : "",
          },
          depth + 1,
        );
        if (!w.ok) return w;
        ctx.stepCount += 1;
        const c = await executeCraftAction(
          bot,
          { item_name: target, count: Math.min(16, need) },
          { gotoFn, autoEquip: false, signal, onPlacedPos: notifyPlacedStation },
        );
        recordStationFromResult(c, "crafting_table");
        if (c?.aborted) return { ok: false, reason: "mc_goal_cancelled", item: target };
        if (c?.ok) {
          ctx.steps.push(`craft:${target}x${c.crafted_count}`);
          return { ok: true };
        }
        recordBlocker(c?.reason || "craft_failed", target);
        return { ok: false, reason: c?.reason || "craft_failed", item: target };
      }

      // 2. Smelted targets (iron_ingot, gold_ingot, charcoal, cooked meats)
      if (Object.hasOwn(ACQUIRE_SMELT_SOURCES, target)) {
        const spec = ACQUIRE_SMELT_SOURCES[target];
        const furnaceCategory =
          target === "iron_ingot" || target === "gold_ingot"
            ? "ore"
            : target === "charcoal"
              ? "wood"
              : "food";
        const ensureFurnaceReady = async () => {
          const nearbyFurnace = findNearbyFurnace(bot, furnaceCategory, FURNACE_SEARCH_RADIUS, {
            isUnreachableFn,
          });
          if (!nearbyFurnace && countOwnedItem(bot, "furnace") === 0) {
            return await ensureItem("furnace", 1, depth + 1);
          }
          return { ok: true };
        };

        let smeltInput = spec.input;
        if (smeltInput === "any_log") {
          // Ensure furnace BEFORE checking log inventory so crafting a crafting_table for
          // the furnace does not consume our smelting input logs behind our back.
          const furnRes = await ensureFurnaceReady();
          if (!furnRes.ok) return furnRes;

          const countsBeforeLogs = countInventoryByName(bot);
          const logCheck = findAnyLogInInventory(countsBeforeLogs, { onlyOverworld: true });
          const existingFuel = logCheck.logName
            ? pickBestFuel(countsBeforeLogs, { inputItemName: logCheck.logName, targetCount: need })
            : null;
          const hasEnoughSeparateFuel = Boolean(
            existingFuel && existingFuel.have * existingFuel.capacity >= need,
          );
          const logsRequired = hasEnoughSeparateFuel ? need : need + 1;
          if (logCheck.count < logsRequired) {
            const g = await runGather(
              OVERWORLD_LOG_BLOCKS,
              Math.max(1, logsRequired - logCheck.count),
              "oak_log",
            );
            const afterGatherLog = findAnyLogInInventory(countInventoryByName(bot), {
              onlyOverworld: true,
            });
            if (!g.ok && afterGatherLog.count < need) {
              recordBlocker(g.reason, "oak_log");
              return g;
            }
          }
          const afterLog = findAnyLogInInventory(countInventoryByName(bot), {
            onlyOverworld: true,
          });
          if (!afterLog.logName || afterLog.count < 1) {
            recordBlocker("missing_materials", "oak_log");
            return { ok: false, reason: "missing_materials", item: "oak_log" };
          }
          smeltInput = afterLog.logName;
        } else {
          if (smeltInput === "raw_iron" || smeltInput === "raw_gold") {
            const rawRes = await ensureItem(smeltInput, need, depth + 1);
            if (!rawRes.ok) return rawRes;
          } else if (spec.huntMob) {
            const curRaw = countOwnedItem(bot, smeltInput);
            if (curRaw < need) {
              const intrHunt = checkInterrupt();
              if (intrHunt) return { ok: false, reason: intrHunt.reason, item: smeltInput };
              if (isInCrampedShelter()) {
                recordBlocker("sheltered_no_space", spec.huntMob);
                return { ok: false, reason: "sheltered_no_space", item: spec.huntMob };
              }
              if (collectInventorySnapshot(bot).free_slots === 0) {
                await executeDropJunkAction(
                  bot,
                  { max_stacks: 2 },
                  { signal, inShelter, isCramped: false, targetFreeSlots: 1, tossDelayMs: 0 },
                );
                if (signal?.aborted) return { ok: false, reason: "mc_goal_cancelled", item: smeltInput };
              }
              ctx.stepCount += 1;
              const huntRes = await executeHuntAction(
                bot,
                { target_mob: spec.huntMob, count: Math.min(3, need - curRaw) },
                {
                  signal,
                  gotoGoal: gotoFn,
                  collectDrops: collectDropsFn,
                  attackCooldownOverrideMs: huntAttackCooldownMs,
                  combatState,
                  nowFn,
                },
              );
              if (huntRes?.aborted) return { ok: false, reason: "mc_goal_cancelled", item: smeltInput };
              if (huntRes?.ok) {
                ctx.steps.push(`hunt:${spec.huntMob}x${huntRes.hunted_count ?? 1}`);
              }
              if (countOwnedItem(bot, smeltInput) <= 0) {
                recordBlocker(huntRes?.reason || "mob_not_found", spec.huntMob);
                return { ok: false, reason: huntRes?.reason || "mob_not_found", item: spec.huntMob };
              }
            }
          }

          // Ensure furnace exists nearby or in inventory
          const furnRes = await ensureFurnaceReady();
          if (!furnRes.ok) return furnRes;
        }

        // Ensure fuel exists (pass smeltInput so smelting logs doesn't count input logs as fuel)
        const fuelRes = await ensureFuelForSmelt(need, depth + 1, {
          inputItemName: smeltInput,
          avoidCoal: target === "charcoal",
        });
        if (!fuelRes.ok) return fuelRes;

        // Re-resolve overworld log species right before smelting in case fuel prep changed log stacks
        if (spec.input === "any_log") {
          const freshLog = findAnyLogInInventory(countInventoryByName(bot), {
            onlyOverworld: true,
          });
          if (!freshLog.logName || freshLog.count < 1) {
            recordBlocker("missing_materials", "oak_log");
            return { ok: false, reason: "missing_materials", item: "oak_log" };
          }
          smeltInput = freshLog.logName;
        }

        const intrSmelt = checkInterrupt();
        if (intrSmelt) return { ok: false, reason: intrSmelt.reason, item: target };

        const remainingMs = Math.max(500, ctx.deadlineMs - nowFn() - 1_000);
        ctx.stepCount += 1;
        let smeltRes;
        try {
          smeltRes = await executeSmeltAction(
            bot,
            { item_name: smeltInput, count: Math.min(16, need) },
            {
              gotoFn,
              signal,
              pollIntervalMs: smeltPollIntervalMs,
              maxSmeltWaitMs: remainingMs,
              isUnreachableFn,
              markUnreachableFn,
              onPlacedPos: notifyPlacedStation,
            },
          );
        } catch {
          smeltRes = { ok: false, reason: "smelt_failed" };
        }
        recordStationFromResult(smeltRes, "furnace");
        if (typeof smeltRes?.remaining_in_furnace === "number" && smeltRes.remaining_in_furnace > 0) {
          ctx.remainingInFurnace = smeltRes.remaining_in_furnace;
        }
        if (smeltRes?.aborted) return { ok: false, reason: "mc_goal_cancelled", item: target };
        if (smeltRes?.ok) {
          ctx.steps.push(`smelt:${target}x${smeltRes.smelted_count ?? 1}`);
          if (countOwnedItem(bot, target) >= desiredCount) {
            return { ok: true };
          }
          if (smeltRes.partial) {
            recordBlocker("time_budget_reached", target);
            return { ok: false, reason: "time_budget_reached", item: target };
          }
        }
        recordBlocker(smeltRes?.reason || "smelt_failed", target);
        return { ok: false, reason: smeltRes?.reason || "smelt_failed", item: target };
      }

      // 3. Bed crafting (3 matching wool + 3 planks + table)
      if (isBedName(target)) {
        let bedTarget = isGenericBedRequest ? pickBestBedColor(bot).bedName : target;
        let color = bedTarget.slice(0, -"_bed".length);
        let woolName = `${color}_wool`;
        if (isGenericBedRequest) {
          ctx.resolvedTarget = bedTarget;
        }

        const crampedShelterNow = isInCrampedShelter();
        const reachableTableNow = findNearbyCraftingTable(
          bot,
          crampedShelterNow ? 3.5 : CRAFTING_TABLE_SEARCH_RADIUS,
          { isUnreachableFn },
        );
        const needTable = !reachableTableNow && countOwnedItem(bot, "crafting_table") === 0;

        if (crampedShelterNow) {
          const curWood = computeWoodInventory(countInventoryByName(bot));
          const planksGap = Math.max(
            3 + (needTable ? 4 : 0) - curWood.totalPotentialPlanks,
            3 - curWood.bestSpeciesPotential,
            0,
          );
          if (planksGap > 0) {
            ctx.woodShortfallPlanks = Math.max(ctx.woodShortfallPlanks, planksGap);
            ctx.woodShortfallLogs = Math.max(ctx.woodShortfallLogs, Math.ceil(planksGap / 4));
          }
          if (countOwnedItem(bot, woolName) < 3) {
            recordBlocker("sheltered_no_space", woolName);
            return { ok: false, reason: "sheltered_no_space", item: woolName };
          }
          if (!reachableTableNow) {
            recordBlocker("sheltered_no_space", "crafting_table");
            return { ok: false, reason: "sheltered_no_space", item: "crafting_table" };
          }
        }

        if (countOwnedItem(bot, woolName) < 3) {
          const intrWool = checkInterrupt();
          if (intrWool) return { ok: false, reason: intrWool.reason, item: woolName };
          if (collectInventorySnapshot(bot).free_slots === 0) {
            await executeDropJunkAction(
              bot,
              { max_stacks: 2 },
              { signal, inShelter, isCramped: false, targetFreeSlots: 1, tossDelayMs: 0 },
            );
            if (signal?.aborted) return { ok: false, reason: "mc_goal_cancelled", item: woolName };
          }
          ctx.stepCount += 1;
          const huntCount = Math.max(1, Math.min(3, 3 - countOwnedItem(bot, woolName)));
          const huntRes = await executeHuntAction(
            bot,
            { target_mob: "sheep", count: huntCount },
            {
              signal,
              gotoGoal: gotoFn,
              collectDrops: collectDropsFn,
              attackCooldownOverrideMs: huntAttackCooldownMs,
              combatState,
              nowFn,
            },
          );
          if (huntRes?.aborted) return { ok: false, reason: "mc_goal_cancelled", item: woolName };
          if (huntRes?.ok) {
            ctx.steps.push(`hunt:sheepx${huntRes.hunted_count ?? 1}`);
          }
          // Re-evaluate wool color AFTER hunting sheep so owning ANY color >= 3 (e.g. white_wool:3
          // despite carrying gray_wool:1) ALWAYS unlocks bed crafting instead of color-lock trapping!
          if (isGenericBedRequest) {
            const bestAfter = pickBestBedColor(bot);
            bedTarget = bestAfter.bedName;
            color = bestAfter.color;
            woolName = bestAfter.woolName;
            ctx.resolvedTarget = bedTarget;
          }
          if (countOwnedItem(bot, woolName) < 3) {
            recordBlocker("missing_materials", woolName);
            return { ok: false, reason: "missing_materials", item: woolName };
          }
        }
        const woodRes = await ensureWoodPlanks(
          3 + (needTable ? 4 : 0),
          { sameSpeciesMin: 3 },
          depth + 1,
        );
        if (!woodRes.ok) return woodRes;

        const attemptCraftBed = async () => {
          ctx.stepCount += 1;
          try {
            return await executeCraftAction(
              bot,
              { item_name: bedTarget, count: 1 },
              {
                gotoFn,
                autoEquip: false,
                signal,
                isUnreachableFn,
                markUnreachableFn,
                verifyCraftSync,
                craftSyncTimeoutMs,
                inShelter,
                onPlacedPos: notifyPlacedStation,
              },
            );
          } catch {
            return { ok: false, reason: "craft_failed" };
          }
        };

        let craftBed = await attemptCraftBed();
        recordStationFromResult(craftBed, "crafting_table");
        if (craftBed?.aborted) return { ok: false, reason: "mc_goal_cancelled", item: bedTarget };
        if (
          !craftBed?.ok &&
          craftBed?.reason === "no_crafting_table" &&
          (craftBed.wood_shortfall_logs ?? 0) === 0 &&
          depth < ctx.maxDepth - 1 &&
          !checkInterrupt()
        ) {
          const tableRes = await ensureItem("crafting_table", 1, depth + 1);
          if (tableRes.ok && !checkInterrupt()) {
            craftBed = await attemptCraftBed();
            recordStationFromResult(craftBed, "crafting_table");
            if (craftBed?.aborted) return { ok: false, reason: "mc_goal_cancelled", item: bedTarget };
          } else if (tableRes?.reason && tableRes.reason !== "no_crafting_table") {
            recordBlocker(tableRes.reason, tableRes.item || "crafting_table");
            return { ok: false, reason: tableRes.reason, item: tableRes.item || "crafting_table" };
          }
        }
        if (craftBed?.ok) {
          ctx.steps.push(`craft:${bedTarget}x${craftBed.crafted_count}`);
          return { ok: true, crafted_count: craftBed.crafted_count };
        }
        if ((craftBed?.wood_shortfall_logs ?? 0) > 0) {
          ctx.woodShortfallLogs = Math.max(ctx.woodShortfallLogs, Number(craftBed.wood_shortfall_logs) || 0);
          ctx.woodShortfallPlanks = Math.max(
            ctx.woodShortfallPlanks,
            Number(craftBed.wood_shortfall_planks) || 0,
          );
        }
        recordBlocker(craftBed?.reason || "craft_failed", bedTarget);
        return { ok: false, reason: craftBed?.reason || "craft_failed", item: bedTarget };
      }

      // 4. Standard crafting recipe targets
      const recipe = Object.hasOwn(ACQUIRE_CRAFT_RECIPES, target)
        ? ACQUIRE_CRAFT_RECIPES[target]
        : null;
      if (!recipe) {
        recordBlocker("acquire_item_not_supported", target);
        return { ok: false, reason: "acquire_item_not_supported", item: target };
      }

      const batches = Math.max(1, Math.ceil(need / (recipe.yield || 1)));

      // Check non-auto-gatherable exotic inventory ingredients early (fail fast without wasting steps)
      for (const exotic of ["apple", "string", "blaze_rod", "ender_pearl"]) {
        if (recipe[exotic] && countOwnedItem(bot, exotic) < recipe[exotic] * batches) {
          recordBlocker("missing_materials", exotic);
          return { ok: false, reason: "missing_materials", item: exotic };
        }
      }

      // Resolve non-wood dependencies first
      if (recipe.cobblestone) {
        const cobRes = await ensureItem("cobblestone", recipe.cobblestone * batches, depth + 1);
        if (!cobRes.ok) return cobRes;
      }
      if (recipe.iron_ingot) {
        const ironRes = await ensureItem("iron_ingot", recipe.iron_ingot * batches, depth + 1);
        if (!ironRes.ok) return ironRes;
      }
      if (recipe.gold_ingot) {
        const goldRes = await ensureItem("gold_ingot", recipe.gold_ingot * batches, depth + 1);
        if (!goldRes.ok) return goldRes;
      }
      if (recipe.diamond) {
        const diaRes = await ensureItem("diamond", recipe.diamond * batches, depth + 1);
        if (!diaRes.ok) return diaRes;
      }
      if (recipe.flint) {
        const flintRes = await ensureItem("flint", recipe.flint * batches, depth + 1);
        if (!flintRes.ok) return flintRes;
      }
      if (recipe.blaze_powder) {
        const bpRes = await ensureItem("blaze_powder", recipe.blaze_powder * batches, depth + 1);
        if (!bpRes.ok) return bpRes;
      }
      if (recipe.feather) {
        const needFeathers = recipe.feather * batches;
        if (countOwnedItem(bot, "feather") < needFeathers) {
          if (isInCrampedShelter()) {
            recordBlocker("sheltered_no_space", "feather");
            return { ok: false, reason: "sheltered_no_space", item: "feather" };
          }
          const intrFeather = checkInterrupt();
          if (intrFeather) return { ok: false, reason: intrFeather.reason, item: "feather" };
          ctx.stepCount += 1;
          const huntRes = await executeHuntAction(
            bot,
            { target_mob: "chicken", count: Math.min(3, needFeathers - countOwnedItem(bot, "feather")) },
            {
              signal,
              gotoGoal: gotoFn,
              collectDrops: collectDropsFn,
              attackCooldownOverrideMs: huntAttackCooldownMs,
              combatState,
              nowFn,
            },
          );
          if (huntRes?.aborted) return { ok: false, reason: "mc_goal_cancelled", item: "feather" };
          if (huntRes?.ok) {
            ctx.steps.push(`hunt:chickenx${huntRes.hunted_count ?? 1}`);
          }
          if (countOwnedItem(bot, "feather") < needFeathers) {
            recordBlocker("missing_materials", "feather");
            return { ok: false, reason: "missing_materials", item: "feather" };
          }
        }
      }
      if (recipe.wheat) {
        const wheatRes = await ensureItem("wheat", recipe.wheat * batches, depth + 1);
        if (!wheatRes.ok) return wheatRes;
      }
      if (recipe.fuel_coal) {
        const counts = countInventoryByName(bot);
        const haveCoalLike = (counts.get("coal") ?? 0) + (counts.get("charcoal") ?? 0);
        if (haveCoalLike < recipe.fuel_coal * batches) {
          const coalRes = await ensureItem("coal", recipe.fuel_coal * batches, depth + 1);
          if (!coalRes.ok) return coalRes;
        }
      }

      // Resolve wood (planks + sticks + optional crafting_table planks) in a single pass
      const countsBeforeWood = countInventoryByName(bot);
      const haveSticks = countsBeforeWood.get("stick") ?? 0;
      const needSticks = (recipe.stick ?? 0) * batches;
      const stickGap = Math.max(0, needSticks - haveSticks);
      const planksForSticks = stickGap > 0 ? Math.ceil(stickGap / 4) * 2 : 0;
      const recipePlanks = (recipe.planks ?? 0) * batches;
      const crampedForRecipe = isInCrampedShelter();
      const reachableTableForRecipe = recipe.needsTable
        ? findNearbyCraftingTable(
            bot,
            crampedForRecipe ? 3.5 : CRAFTING_TABLE_SEARCH_RADIUS,
            { isUnreachableFn },
          )
        : null;
      if (recipe.needsTable && crampedForRecipe && !reachableTableForRecipe) {
        const curWood = computeWoodInventory(countsBeforeWood);
        const remPlanks = Math.max(0, recipePlanks + planksForSticks + 4 - curWood.totalPotentialPlanks);
        if (remPlanks > 0) {
          ctx.woodShortfallPlanks = Math.max(ctx.woodShortfallPlanks, remPlanks);
          ctx.woodShortfallLogs = Math.max(ctx.woodShortfallLogs, Math.ceil(remPlanks / 4));
        }
        recordBlocker("sheltered_no_space", "crafting_table");
        return { ok: false, reason: "sheltered_no_space", item: "crafting_table" };
      }
      const needTableWood =
        Boolean(recipe.needsTable) &&
        !reachableTableForRecipe &&
        (countsBeforeWood.get("crafting_table") ?? 0) === 0
          ? 4
          : 0;
      const totalPlanksNeed = recipePlanks + planksForSticks + needTableWood;
      if (totalPlanksNeed > 0) {
        const woodRes = await ensureWoodPlanks(
          totalPlanksNeed,
          {
            sameSpeciesMin: recipe.sameSpeciesPlanks ? recipePlanks : 0,
            preferredSpeciesPlanks: recipe.specificPlanks || "",
            requiredSpeciesPlanks: recipe.specificPlanks || "",
          },
          depth + 1,
        );
        if (!woodRes.ok) {
          const curWood = computeWoodInventory(countInventoryByName(bot));
          const remPlanks = Math.max(0, totalPlanksNeed - curWood.totalPotentialPlanks);
          if (remPlanks > 0) {
            ctx.woodShortfallPlanks = Math.max(ctx.woodShortfallPlanks, remPlanks);
            ctx.woodShortfallLogs = Math.max(ctx.woodShortfallLogs, Math.ceil(remPlanks / 4));
          }
          return woodRes;
        }
      }

      const intrCraft = checkInterrupt();
      if (intrCraft) return { ok: false, reason: intrCraft.reason, item: target };

      const attemptCraft = async () => {
        ctx.stepCount += 1;
        try {
          return await executeCraftAction(
            bot,
            { item_name: target, count: Math.min(16, need) },
            {
              gotoFn,
              autoEquip: autoEquip && depth === 0,
              signal,
              isUnreachableFn,
              markUnreachableFn,
              verifyCraftSync,
              craftSyncTimeoutMs,
              inShelter,
              onPlacedPos: notifyPlacedStation,
            },
          );
        } catch {
          return { ok: false, reason: "craft_failed" };
        }
      };

      let craftRes = await attemptCraft();
      recordStationFromResult(craftRes, "crafting_table");
      if (craftRes?.aborted) return { ok: false, reason: "mc_goal_cancelled", item: target };
      // If a remote crafting table within 16 blocks proved unreachable, executeCraftAction falls back
      // to local table crafting and may report wood_shortfall_logs > 0. Try gathering logs once before giving up.
      if (
        !craftRes?.ok &&
        craftRes?.reason === "no_crafting_table" &&
        (craftRes.wood_shortfall_logs ?? 0) > 0
      ) {
        ctx.woodShortfallLogs = Math.max(ctx.woodShortfallLogs, Number(craftRes.wood_shortfall_logs) || 0);
        ctx.woodShortfallPlanks = Math.max(
          ctx.woodShortfallPlanks,
          Number(craftRes.wood_shortfall_planks) || 0,
        );
        if (depth < ctx.maxDepth - 1 && !checkInterrupt()) {
          const tableWoodNeed = 4 + recipePlanks + planksForSticks;
          const retryWood = await ensureWoodPlanks(
            tableWoodNeed,
            {
              sameSpeciesMin: recipe.sameSpeciesPlanks ? recipePlanks : 0,
              preferredSpeciesPlanks: recipe.specificPlanks || "",
              requiredSpeciesPlanks: recipe.specificPlanks || "",
            },
            depth + 1,
          );
          if (retryWood.ok && !checkInterrupt()) {
            ctx.woodShortfallLogs = 0;
            ctx.woodShortfallPlanks = 0;
            craftRes = await attemptCraft();
            recordStationFromResult(craftRes, "crafting_table");
            if (craftRes?.aborted) return { ok: false, reason: "mc_goal_cancelled", item: target };
          }
        }
      }
      // If a 3x3 craft still failed with no_crafting_table while wood_shortfall_logs == 0
      // (materials already available, e.g. inline crafting_table 450ms sync miss),
      // explicitly invoke ensureItem("crafting_table", 1) and retry before failing.
      if (
        !craftRes?.ok &&
        craftRes?.reason === "no_crafting_table" &&
        (craftRes.wood_shortfall_logs ?? 0) === 0 &&
        target !== "crafting_table" &&
        depth < ctx.maxDepth - 1 &&
        !checkInterrupt()
      ) {
        const tableRes = await ensureItem("crafting_table", 1, depth + 1);
        if (tableRes.ok && !checkInterrupt()) {
          craftRes = await attemptCraft();
          recordStationFromResult(craftRes, "crafting_table");
          if (craftRes?.aborted) return { ok: false, reason: "mc_goal_cancelled", item: target };
        } else if (tableRes?.reason && tableRes.reason !== "no_crafting_table") {
          recordBlocker(tableRes.reason, tableRes.item || "crafting_table");
          return { ok: false, reason: tableRes.reason, item: tableRes.item || "crafting_table" };
        }
      }
      if (craftRes?.ok) {
        ctx.steps.push(`craft:${target}x${craftRes.crafted_count}`);
        return {
          ok: true,
          crafted_count: craftRes.crafted_count,
          equipped_items: craftRes.equipped_items || [],
        };
      }
      if ((craftRes?.wood_shortfall_logs ?? 0) > 0) {
        ctx.woodShortfallLogs = Math.max(ctx.woodShortfallLogs, Number(craftRes.wood_shortfall_logs) || 0);
        ctx.woodShortfallPlanks = Math.max(
          ctx.woodShortfallPlanks,
          Number(craftRes.wood_shortfall_planks) || 0,
        );
      }
      recordBlocker(craftRes?.reason || "craft_failed", target);
      return { ok: false, reason: craftRes?.reason || "craft_failed", item: target };
    } finally {
      ctx.visiting.delete(visitKey);
    }
  };

  const finalRes = await ensureItem(requestedItem, requestedCount, 0);
  const finalItemName = ctx.resolvedTarget || effectiveTarget;
  const finalOwned = countOwnedItem(bot, requestedItem === "bed" ? "bed" : finalItemName);
  const acquiredCount = Math.max(0, finalOwned - initialHave);
  const stationMeta = {
    ...(ctx.stationPos ? { station_pos: ctx.stationPos } : {}),
    ...(ctx.stationType ? { station_type: ctx.stationType } : {}),
    ...(ctx.placedTable ? { placed_table: true } : {}),
    ...(ctx.placedFurnace ? { placed_furnace: true } : {}),
    ...(ctx.placedStations.length > 0 ? { placed_stations: ctx.placedStations.slice() } : {}),
    ...(ctx.remainingInFurnace > 0 ? { remaining_in_furnace: ctx.remainingInFurnace } : {}),
  };

  // Truthful ownership check: only report full success when inventory actually holds >= requestedCount
  if (finalOwned >= requestedCount) {
    const stepSummary = ctx.steps.length > 0 ? `（经 ${ctx.steps.slice(-4).join(" -> ")}）` : "";
    return {
      ok: true,
      accepted: true,
      item_name: finalItemName,
      requested_count: requestedCount,
      acquired_count: acquiredCount,
      owned_count: finalOwned,
      already_owned: false,
      steps_completed: ctx.steps.slice(0, 12),
      equipped_items: finalRes.equipped_items || [],
      ...stationMeta,
      summary: `已自动筹料并获得 ${finalItemName} x${acquiredCount}${stepSummary}`,
    };
  }

  const rawBlockerReason = ctx.blockerReason || finalRes.reason || "acquire_failed";
  const blockerItem = ctx.blockerItem || finalRes.item || finalItemName;
  const madeProgress = ctx.steps.length > 0 || acquiredCount > 0;
  const isBudgetBound =
    rawBlockerReason === "time_budget_reached" || rawBlockerReason === "step_limit_reached";

  // Return clean partial progress without misleading hard-failure codes when progress was made before deadline
  if (madeProgress && isBudgetBound) {
    const progressTrail = ctx.steps.slice(-4).join(" -> ");
    return {
      ok: false,
      accepted: true,
      partial: true,
      progress_made: true,
      reason: "partial_progress",
      item_name: finalItemName,
      requested_count: requestedCount,
      acquired_count: acquiredCount,
      owned_count: finalOwned,
      steps_completed: ctx.steps.slice(0, 12),
      next_step: blockerItem,
      ...stationMeta,
      summary: `自动筹料${finalItemName}已完成阶段进度（${progressTrail}），下步继续处理 ${blockerItem}`,
    };
  }

  const partialNote =
    ctx.steps.length > 0 ? `；已完成: ${ctx.steps.slice(-4).join(" -> ")}` : "";
  const woodHint =
    ctx.woodShortfallLogs > 0 ? `，还需约${ctx.woodShortfallLogs}根原木` : "";
  return {
    ok: false,
    accepted: true,
    reason: rawBlockerReason,
    item_name: finalItemName,
    requested_count: requestedCount,
    acquired_count: acquiredCount,
    owned_count: finalOwned,
    partial: madeProgress,
    steps_completed: ctx.steps.slice(0, 12),
    blocker_item: blockerItem,
    ...stationMeta,
    ...(ctx.threatMob ? { threat_mob: ctx.threatMob } : {}),
    ...(rawBlockerReason.startsWith("interrupted_") ? { interrupted: true } : {}),
    ...(rawBlockerReason === "sheltered_no_space" ? { in_shelter: true } : {}),
    ...(ctx.woodShortfallLogs > 0
      ? {
          wood_shortfall_logs: ctx.woodShortfallLogs,
          wood_shortfall_planks: ctx.woodShortfallPlanks,
        }
      : {}),
    summary: `自动筹料${finalItemName}在 ${blockerItem} 受阻(${rawBlockerReason}${woodHint})${partialNote}`,
  };
}
