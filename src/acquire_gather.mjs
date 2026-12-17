import { pendingBatch } from "./smelting_batches.mjs";
import { checkHarvestToolTier, isBedName } from "./block_rules.mjs";
import { collectInventorySnapshot, executeDropJunkAction } from "./survival.mjs";
import {
  CRAFTING_TABLE_SEARCH_RADIUS,
  countInventoryByName,
  executeCraftAction,
  findNearbyCraftingTable,
  getPlanksForLog,
  isPlanksName,
} from "./crafting.mjs";
import {
  FURNACE_SEARCH_RADIUS,
  executeSmeltAction,
  findNearbyFurnace,
  pickBestFuel,
} from "./smelting.mjs";
import { executeHuntAction } from "./world_actions.mjs";
import {
  ACQUIRE_SMELT_SOURCES,
  OVERWORLD_LOG_BLOCKS,
  PLANKS_TO_SOURCE_LOGS,
  computeWoodInventory,
  countOwnedItem,
  findAnyLogInInventory,
  findAvailableLogBlockOrder,
  getSourceLogNameForPlanks,
  hasAnyNearbyBlock,
  pickBestBedColor,
} from "./acquire_recipes.mjs";

export function createAcquireSubstepRunners(env) {
  const {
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
    getEnsureItem,
  } = env;
  const ensureItem = (...args) => getEnsureItem()(...args);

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

  const ensureDirectGatherTarget = async (target, desiredCount, need, depth) => {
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

    return null;
  };

  // A real furnace may take several RPC windows. Reopen only our own pending
  // batch before attempting to gather, hunt or craft any additional inputs.
  const smeltBatch = async (input, target, count, batch = null) => {
    const intr = checkInterrupt();
    if (intr) return { ok: false, reason: intr.reason };
    ctx.stepCount += 1;
    let res;
    try {
      res = await executeSmeltAction(bot, { item_name: input, count: Math.min(16, count) }, {
        gotoFn, signal, isUnreachableFn, markUnreachableFn,
        pollIntervalMs: smeltPollIntervalMs,
        maxSmeltWaitMs: Math.max(500, ctx.deadlineMs - nowFn() - 1_000),
        onPlacedPos: notifyPlacedStation,
        resumeBatch: batch,
        autoAcquire: true,
      });
    } catch {
      res = { ok: false, reason: "smelt_failed" };
    }
    recordStationFromResult(res, "furnace");
    if (res?.smelted_count > 0) ctx.steps.push(`smelt:${target}x${res.smelted_count}`);
    const pending = pendingBatch(bot, target);
    ctx.remainingInFurnace = pending?.count ?? res?.remaining_in_furnace ?? 0;
    ctx.pendingFurnace = pending;
    if (!batch && pending && !res.smelted_count) {
      ctx.steps.push(`load:${input}x${pending.count}`);
    }
    return res;
  };

  const ensureSmeltTarget = async (target, desiredCount, need, depth) => {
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

        const previous = pendingBatch(bot, target);
        if (previous && !isInCrampedShelter()) {
          let resumed = await smeltBatch(previous.input, target, previous.count, previous);
          if (resumed?.fuel_exhausted && pendingBatch(bot, target) && !signal?.aborted) {
            const fuel = await ensureFuelForSmelt(previous.count, depth + 1, {
              inputItemName: previous.input, avoidCoal: target === "charcoal",
            });
            if (!fuel.ok) return fuel;
            resumed = await smeltBatch(previous.input, target, previous.count, previous);
          }
          if (resumed?.aborted || signal?.aborted) {
            return { ok: false, reason: "mc_goal_cancelled", item: target };
          }
          const have = countOwnedItem(bot, target);
          if (have >= desiredCount) return { ok: true };
          if (pendingBatch(bot, target) || ["furnace_changed", "furnace_busy"].includes(resumed?.reason)) {
            const reason = resumed?.partial ? "time_budget_reached" : resumed?.reason || "smelt_failed";
            recordBlocker(reason, target);
            return { ok: false, reason, item: target };
          }
          need = desiredCount - have;
        }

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

        const smeltRes = await smeltBatch(smeltInput, target, need);
        if (smeltRes?.aborted) return { ok: false, reason: "mc_goal_cancelled", item: target };
        if (smeltRes?.ok) {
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
    return null;
  };

  const ensureBedTarget = async (target, isGenericBedRequest, depth) => {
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
    return null;
  };

  return {
    ensureWoodPlanks,
    ensureFuelForSmelt,
    ensureDirectGatherTarget,
    ensureSmeltTarget,
    ensureBedTarget,
  };
}
