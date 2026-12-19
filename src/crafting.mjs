import vec3 from "vec3";
import pathfinderPkg from "mineflayer-pathfinder";
import { normalizeCanonicalItemId, normalizeDimension } from "./protocol.mjs";
import { distance3D, toStationPos } from "./block_rules.mjs";
import {
  autoEquipBestGear,
  collectInventorySnapshot,
  equipBestWeapon,
  executeDropJunkAction,
  extractCanonicalItemName,
  getWeaponScore,
} from "./survival.mjs";
import {
  CRAFTING_TABLE_SEARCH_RADIUS,
  countAllPlanks,
  countInventoryByName,
  craftSettled,
  estimateVirtualCountsWithWood,
  extractRecipeIngredients,
  getAllRecipesSafe,
  getCraftableRecipesSafe,
  getPlanksForLog,
  getRecipeResultCount,
  isPlanksName,
  parseCraftParams,
  pickBestRecipeAnalysis,
  preprocessWoodMaterials,
  waitForCraftInventoryConfirm,
} from "./crafting_wood.mjs";
import {
  MAX_TABLE_INTERACT_DISTANCE,
  computeWoodShortfall,
  ensureCraftFreeSlot,
  findNearbyCraftingTable,
  formatMissingSummary,
  isCrampedEnclosedSpace,
  needsFreeSlotForCraft,
  pickTableRecipePreservingPlanks,
  placeCraftingTableSafely,
} from "./crafting_station.mjs";

export * from "./crafting_wood.mjs";
export * from "./crafting_station.mjs";

const { goals } = pathfinderPkg;
const { GoalNear } = goals;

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
              await craftSettled(bot, chosenTableRecipe, 1, null, signal);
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
      await craftSettled(bot, recipe, maxBatches, activeTable, signal);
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
