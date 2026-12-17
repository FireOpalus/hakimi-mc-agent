import { isBedName } from "./block_rules.mjs";
import {
  autoEquipBestGear,
  collectInventorySnapshot,
  detectEnvironmentalHazard,
  executeDropJunkAction,
} from "./survival.mjs";
import {
  CRAFTING_TABLE_SEARCH_RADIUS,
  countInventoryByName,
  executeCraftAction,
  findNearbyCraftingTable,
  isCrampedEnclosedSpace,
} from "./crafting.mjs";
import {
  CREEPER_SAFE_DISTANCE,
  findCriticalGoalInterruptThreat,
  findNearestAnyHostile,
  findNearestCreeper,
  hasNearbyHostileOrProjectile,
} from "./combat.mjs";
import { executeHuntAction } from "./world_actions.mjs";
import {
  ACQUIRE_CRAFT_RECIPES,
  MAX_ACQUIRE_DEPTH,
  MAX_ACQUIRE_STEPS,
  computeWoodInventory,
  countOwnedItem,
  parseAcquireParams,
  pickBestBedColor,
  resolveBedTarget,
} from "./acquire_recipes.mjs";
import { createAcquireSubstepRunners } from "./acquire_gather.mjs";

export {
  ACQUIRE_ALLOWED_ITEMS,
  ACQUIRE_CRAFT_RECIPES,
  ACQUIRE_ITEM_ALIASES,
  ACQUIRE_SMELT_SOURCES,
  MAX_ACQUIRE_COUNT,
  MAX_ACQUIRE_DEPTH,
  MAX_ACQUIRE_STEPS,
  MIN_ACQUIRE_COUNT,
  NETHER_STEM_BLOCKS,
  OVERWORLD_LOG_BLOCKS,
  parseAcquireParams,
} from "./acquire_recipes.mjs";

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
    completedSteps = [],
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
    steps: completedSteps,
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
    pendingFurnace: null,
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
    if (!inShelter && findNearestCreeper(bot, CREEPER_SAFE_DISTANCE, { ignoreOccluded: true })) {
      ctx.threatMob = "creeper";
      return { stopped: true, reason: "interrupted_by_threat", threatMob: "creeper" };
    }
    if (
      !inShelter &&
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
    if (!inShelter) {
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
    if ((res?.collected_count ?? 0) > 0) {
      const blk = res.block || blockNames[0] || labelItem;
      const entries = res.collected_by_block || { [blk]: res.collected_count };
      for (const [name, quantity] of Object.entries(entries)) {
        if (quantity > 0) ctx.steps.push(`gather:${name}x${quantity}`);
      }
      if (res.ok) return { ok: true, collected: res.collected_count, block: blk };
    }
    return {
      ok: false,
      reason: res?.reason || "block_not_found",
      item: labelItem || blockNames[0] || "",
    };
  };

  let ensureItem = null;
  const {
    ensureWoodPlanks,
    ensureDirectGatherTarget,
    ensureSmeltTarget,
    ensureBedTarget,
  } = createAcquireSubstepRunners({
    bot,
    ctx,
    signal,
    gotoFn,
    collectDropsFn,
    smeltPollIntervalMs,
    huntAttackCooldownMs,
    isUnreachableFn,
    markUnreachableFn,
    inShelter,
    combatState,
    nowFn,
    verifyCraftSync,
    craftSyncTimeoutMs,
    notifyPlacedStation,
    recordStationFromResult,
    isInCrampedShelter,
    checkInterrupt,
    recordBlocker,
    runGather,
    getEnsureItem: () => ensureItem,
  });

  ensureItem = async (rawTarget, desiredCount, depth = 0) => {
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
      const directRes = await ensureDirectGatherTarget(target, desiredCount, need, depth);
      if (directRes) return directRes;

      // 2. Smelted targets (iron_ingot, gold_ingot, charcoal, cooked meats)
      const smeltRes = await ensureSmeltTarget(target, desiredCount, need, depth);
      if (smeltRes) return smeltRes;

      // 3. Bed crafting (3 matching wool + 3 planks + table)
      const bedRes = await ensureBedTarget(target, isGenericBedRequest, depth);
      if (bedRes) return bedRes;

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
        // A missing fourth loaf must not prevent the bot from eating the
        // first three. The outer inventory check still enforces the full goal.
        if (!wheatRes.ok && (countOwnedItem(bot, "wheat") < recipe.wheat || checkInterrupt())) {
          return wheatRes;
        }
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
    ...(ctx.pendingFurnace ? {
      furnace_pos: [ctx.pendingFurnace.pos.x, ctx.pendingFurnace.pos.y, ctx.pendingFurnace.pos.z],
      furnace_input: ctx.pendingFurnace.input,
      furnace_output: ctx.pendingFurnace.output,
    } : {}),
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

  const rawBlockerReason = finalRes.reason?.startsWith("interrupted_") || finalRes.reason === "mc_goal_cancelled"
    ? finalRes.reason : ctx.blockerReason || finalRes.reason || "acquire_failed";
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
