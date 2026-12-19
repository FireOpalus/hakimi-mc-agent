import { forgetBatchesAt, recordFurnaceLoad, recordFuelState } from "./smelting_batches.mjs";
import { normalizeDimension } from "./protocol.mjs";
import { distance3D, sleepAbortable, toStationPos } from "./block_rules.mjs";
import { countPlayerWindowItems, extractCanonicalItemName, getInventoryItems } from "./survival.mjs";
import {
  countInventoryByName,
  craftSettled,
  executeCraftAction,
  getPlanksForLog,
} from "./crafting.mjs";
import {
  FURNACE_SEARCH_RADIUS,
  MAX_FURNACE_INTERACT_DISTANCE,
  SMELTABLE_ITEMS,
  getFuelCapacity,
  locateReachableFurnace,
  parseSmeltParams,
  pickBestFuel,
  placeFurnaceSafely,
  readFurnaceFuelState,
  resolveItemTypeId,
  takeFurnaceOutputCount,
  toPosArray,
} from "./smelting_station.mjs";

export * from "./smelting_station.mjs";

export async function executeSmeltAction(
  bot,
  params,
  {
    gotoFn = null,
    signal = null,
    pollIntervalMs = 350,
    maxSmeltWaitMs = 24_000,
    isUnreachableFn = null,
    markUnreachableFn = null,
    placeVerifyTimeoutMs = 200,
    placeVerifyPollMs = 30,
    onPlacedPos = null,
    resumeBatch = null,
    autoAcquire = false,
  } = {},
) {
  const parsed = parseSmeltParams(params);
  if (parsed.error) {
    return {
      ok: false,
      accepted: false,
      reason: parsed.error,
      summary:
        parsed.error === "invalid_smelt_mode"
          ? "熔炼模式无效(仅支持smelt/collect/status)"
          : parsed.error === "invalid_item_name"
            ? "熔炼物品ID无效"
            : parsed.error === "invalid_fuel_name"
              ? "燃料物品ID无效"
              : "熔炼数量需为1到16的整数",
    };
  }

  const mode = parsed.mode || "smelt";
  const { itemName, count: requestedCount, fuelName: preferredFuel } = parsed;
  const spec = itemName && Object.hasOwn(SMELTABLE_ITEMS, itemName) ? SMELTABLE_ITEMS[itemName] : null;

  if (mode === "smelt" && !spec) {
    return {
      ok: false,
      accepted: true,
      reason: "not_smeltable",
      item_name: itemName,
      output_item: "",
      requested_count: requestedCount,
      smelted_count: 0,
      missing_materials: [],
      summary: `该物品不可熔炼: ${itemName}`,
    };
  }

  if (typeof bot?.openFurnace !== "function") {
    return {
      ok: false,
      accepted: true,
      reason: "smelt_unavailable",
      mode,
      item_name: itemName,
      output_item: spec?.output || "",
      requested_count: requestedCount,
      smelted_count: 0,
      missing_materials: [],
      summary: "当前连接不支持打开熔炉",
    };
  }

  // Mode: "status" or "collect" — inspect or withdraw outputs from an existing nearby furnace
  if (mode === "status" || mode === "collect") {
    const located = await locateReachableFurnace(bot, spec?.category || "any", {
      gotoFn,
      signal,
      isUnreachableFn,
      markUnreachableFn,
    });
    if (located?.aborted || signal?.aborted) return { aborted: true };
    if (!located) {
      return {
        ok: false,
        accepted: true,
        mode,
        reason: "no_furnace",
        item_name: itemName,
        output_item: spec?.output || "",
        smelted_count: 0,
        collected_count: 0,
        remaining_in_furnace: 0,
        missing_materials: [],
        summary: "附近16格内无可用熔炉",
      };
    }

    let furnace = null;
    try {
      furnace = await bot.openFurnace(located.furnaceBlock);
      if (signal?.aborted) return { aborted: true };

      const outItem = typeof furnace.outputItem === "function" ? furnace.outputItem() : null;
      const outName = outItem ? extractCanonicalItemName(outItem) : "";
      const outCount = outItem ? Math.max(0, Math.floor(Number(outItem.count ?? 0))) : 0;
      const inItem = typeof furnace.inputItem === "function" ? furnace.inputItem() : null;
      const inName = inItem ? extractCanonicalItemName(inItem) : "";
      const inCount = inItem ? Math.max(0, Math.floor(Number(inItem.count ?? 0))) : 0;
      const fuelInfo = readFurnaceFuelState(furnace);
      const progress =
        typeof furnace.progress === "number" && Number.isFinite(furnace.progress)
          ? furnace.progress
          : null;

      if (mode === "status") {
        const fuelExhausted = inCount > 0 && fuelInfo.exhausted;
        return {
          ok: true,
          accepted: true,
          mode: "status",
          item_name: itemName || inName,
          output_item: outName || spec?.output || "",
          smelted_count: 0,
          ready_output_count: outCount,
          remaining_in_furnace: inCount,
          ...(fuelExhausted ? { fuel_exhausted: true } : {}),
          used_furnace: true,
          ...(located.stationPos ? { station_pos: located.stationPos } : {}),
          ...(located.furnacePos ? { furnace_pos: located.furnacePos } : {}),
          furnace_status: {
            input_item: inName,
            input_count: inCount,
            fuel_item: fuelInfo.fuelSlotName,
            fuel_count: fuelInfo.fuelSlotCount,
            output_item: outName,
            output_count: outCount,
            fuel_burn_remaining: fuelInfo.burnRemaining,
            progress,
          },
          summary:
            outCount > 0 || inCount > 0
              ? `熔炉状态: 成品${outName || "物品"}x${outCount}，剩余原料${inName || "物品"}x${inCount}${fuelExhausted ? "（燃料耗尽）" : ""}`
              : "熔炉目前为空",
        };
      }

      // mode === "collect"
      let collectedCount = 0;
      let collectedItem = outName || spec?.output || "";
      if (outCount > 0) {
        collectedCount = await takeFurnaceOutputCount(
          bot, furnace, located.stationPos, outItem, spec?.output || outName,
        );
        if (collectedCount === 0) {
          return { ok: false, accepted: true, mode, reason: "transfer_unconfirmed",
            output_item: outName, smelted_count: 0, collected_count: 0,
            summary: "未确认目标熔炉产物入包" };
        }
      }
      const fuelExhausted = inCount > 0 && fuelInfo.exhausted;

      if (collectedCount > 0) {
        const partial = inCount > 0;
        return {
          ok: true,
          accepted: true,
          mode: "collect",
          item_name: itemName || inName,
          output_item: collectedItem,
          smelted_count: collectedCount,
          collected_count: collectedCount,
          remaining_in_furnace: inCount,
          partial,
          ...(fuelExhausted ? { fuel_exhausted: true } : {}),
          used_furnace: true,
          ...(located.stationPos ? { station_pos: located.stationPos } : {}),
          ...(located.furnacePos ? { furnace_pos: located.furnacePos } : {}),
          missing_materials: [],
          summary: partial
            ? `已从熔炉收取 ${collectedItem || "成品"} x${collectedCount}（炉内剩余原料x${inCount}）`
            : `已从熔炉收取 ${collectedItem || "成品"} x${collectedCount}`,
        };
      }

      if (inCount > 0) {
        return {
          ok: false,
          accepted: true,
          mode: "collect",
          reason: fuelExhausted ? "fuel_exhausted" : "still_smelting",
          item_name: itemName || inName,
          output_item: spec?.output || "",
          smelted_count: 0,
          collected_count: 0,
          remaining_in_furnace: inCount,
          ...(fuelExhausted ? { fuel_exhausted: true } : {}),
          used_furnace: true,
          ...(located.stationPos ? { station_pos: located.stationPos } : {}),
          ...(located.furnacePos ? { furnace_pos: located.furnacePos } : {}),
          missing_materials: fuelExhausted
            ? [{ item: preferredFuel || "coal", need: 1, have: 0, shortfall: 1 }]
            : [],
          summary: fuelExhausted
            ? `熔炉燃料已耗尽，炉内仍有 ${inName || itemName} x${inCount}`
            : `熔炉仍在烧制中，暂未产出成品（炉内剩余x${inCount}）`,
        };
      }

      return {
        ok: false,
        accepted: true,
        mode: "collect",
        reason: "furnace_empty",
        item_name: itemName,
        output_item: spec?.output || "",
        smelted_count: 0,
        collected_count: 0,
        remaining_in_furnace: 0,
        used_furnace: true,
        ...(located.stationPos ? { station_pos: located.stationPos } : {}),
        ...(located.furnacePos ? { furnace_pos: located.furnacePos } : {}),
        missing_materials: [],
        summary: "熔炉目前为空，没有可收取的成品",
      };
    } catch {
      return {
        ok: false,
        accepted: true,
        mode,
        reason: "smelt_failed",
        item_name: itemName,
        output_item: spec?.output || "",
        smelted_count: 0,
        collected_count: 0,
        ...(located.stationPos ? { station_pos: located.stationPos } : {}),
        ...(located.furnacePos ? { furnace_pos: located.furnacePos } : {}),
        summary: "打开或操作熔炉失败",
      };
    } finally {
      if (furnace && typeof furnace.close === "function") {
        try {
          furnace.close();
        } catch {
          // Ignore furnace close errors
        }
      }
    }
  }

  // Mode: "smelt"
  const countsInitial = countInventoryByName(bot);
  const haveInput = resumeBatch ? 0 : countsInitial.get(itemName) ?? 0;

  let preLocatedFurnace = null;
  let furnaceBlock = null;
  let stationPos = null;
  let furnacePos = undefined;
  let placedFurnace = false;
  let placedTable = false;
  const placedStations = [];
  const placedStationKeys = new Set();
  const recordPlacedStation = (pos) => {
    const norm = toStationPos(pos);
    if (!norm) return;
    const key = `${norm.x},${norm.y},${norm.z}`;
    if (!placedStationKeys.has(key)) {
      placedStationKeys.add(key);
      placedStations.push(norm);
    }
    if (typeof onPlacedPos === "function") {
      try {
        onPlacedPos(norm);
      } catch {
        // Ignore placed-station callback errors
      }
    }
  };

  // Before rejecting with missing_materials when inventory input is 0, check nearby furnace
  // for already-finished outputs or in-flight matching inputs left from an earlier partial run.
  if (haveInput <= 0) {
    preLocatedFurnace = await locateReachableFurnace(bot, spec.category, {
      exact: resumeBatch?.pos,
      gotoFn,
      signal,
      isUnreachableFn,
      markUnreachableFn,
    });
    if (preLocatedFurnace?.aborted || signal?.aborted) return { aborted: true };
    if (!preLocatedFurnace) {
      return {
        ok: false,
        accepted: true,
        reason: "missing_materials",
        item_name: itemName,
        output_item: spec.output,
        requested_count: requestedCount,
        smelted_count: 0,
        missing_materials: [{ item: itemName, need: requestedCount, have: 0, shortfall: requestedCount }],
        summary: `缺少待熔炼原料: ${itemName} x${requestedCount}`,
      };
    }
    furnaceBlock = preLocatedFurnace.furnaceBlock;
    stationPos = preLocatedFurnace.stationPos;
    furnacePos = preLocatedFurnace.furnacePos;
  }

  const targetCountFromInv = Math.min(requestedCount, haveInput);

  // Convert 1 spare log into 4 planks when no direct fuel or only raw log/wood fuel is available
  // (4 planks smelt 6 items vs 1.5 for 1 raw log, preserving spare planks for sticks/torches).
  let counts = countInventoryByName(bot);
  let fuel = pickBestFuel(counts, {
    preferredFuel,
    inputItemName: itemName,
    targetCount: targetCountFromInv,
  });
  const shouldConvertSpareLogToPlanks =
    !resumeBatch && !preferredFuel &&
    (!fuel || fuel.fuelName.endsWith("_log") || fuel.fuelName.endsWith("_wood")) &&
    typeof bot.craft === "function" &&
    typeof bot.recipesFor === "function";
  if (shouldConvertSpareLogToPlanks) {
    const spareLogs = [];
    for (const [name, qty] of counts.entries()) {
      const plankName = getPlanksForLog(name);
      if (!plankName) continue;
      if (plankName.startsWith("crimson_") || plankName.startsWith("warped_")) continue;
      const spare = name === itemName ? qty - targetCountFromInv : qty;
      if (spare <= 0) continue;
      spareLogs.push({ name, plankName, isInput: name === itemName });
    }
    // Prefer converting a non-input log species first
    spareLogs.sort((a, b) => Number(a.isInput) - Number(b.isInput));
    for (const cand of spareLogs) {
      const plankItem = bot.registry?.itemsByName?.[cand.plankName];
      if (!plankItem) continue;
      const recipes = bot.recipesFor(plankItem.id, null, 1, null) || [];
      if (recipes.length > 0) {
        try {
          await craftSettled(bot, recipes[0], 1, null, signal);
          break;
        } catch {
          // Try next log species
        }
      }
    }
    counts = countInventoryByName(bot);
    fuel = pickBestFuel(counts, {
      preferredFuel,
      inputItemName: itemName,
      targetCount: targetCountFromInv,
    });
  }

  if (signal?.aborted) return { aborted: true };

  // Locate existing reachable furnace within 16 blocks or craft/place one safely within 2 blocks
  if (!furnaceBlock) {
    const located = await locateReachableFurnace(bot, spec.category, {
      gotoFn,
      signal,
      isUnreachableFn,
      markUnreachableFn,
    });
    if (located?.aborted || signal?.aborted) return { aborted: true };
    if (located) {
      furnaceBlock = located.furnaceBlock;
      stationPos = located.stationPos;
      furnacePos = located.furnacePos;
    }
  }

  // If no fuel in inventory AND no existing furnace (where fuel or finished output might already exist),
  // fail fast with missing_materials before crafting/placing a brand new furnace.
  if (!fuel && !furnaceBlock) {
    const missingFuel = preferredFuel || "coal";
    return {
      ok: false,
      accepted: true,
      reason: "missing_materials",
      item_name: itemName,
      output_item: spec.output,
      requested_count: requestedCount,
      smelted_count: 0,
      missing_materials: [{ item: missingFuel, need: 1, have: 0, shortfall: 1 }],
      summary: `缺少熔炉燃料: ${missingFuel} x1`,
    };
  }

  if (!furnaceBlock) {
    let curCounts = countInventoryByName(bot);
    if ((curCounts.get("furnace") ?? 0) === 0) {
      const craftRes = await executeCraftAction(
        bot,
        { item_name: "furnace", count: 1 },
        {
          gotoFn,
          autoEquip: false,
          signal,
          isUnreachableFn,
          markUnreachableFn,
          placeVerifyTimeoutMs,
          placeVerifyPollMs,
          onPlacedPos: recordPlacedStation,
        },
      );
      if (craftRes?.placed_table) {
        placedTable = true;
        if (craftRes.station_pos) recordPlacedStation(craftRes.station_pos);
      }
      if (craftRes?.aborted || signal?.aborted) return { aborted: true };
      curCounts = countInventoryByName(bot);
      if ((curCounts.get("furnace") ?? 0) === 0) {
        const dim = normalizeDimension(bot?.game?.dimension || "");
        const botY = Number(bot?.entity?.position?.y);
        const preferredStone =
          dim === "the_nether"
            ? "blackstone"
            : dim !== "the_end" && Number.isFinite(botY) && botY < 0
              ? "cobbled_deepslate"
              : "cobblestone";
        const havePreferredStone = curCounts.get(preferredStone) ?? 0;
        const missing =
          Array.isArray(craftRes?.missing_materials) && craftRes.missing_materials.length > 0
            ? craftRes.missing_materials
            : havePreferredStone < 8
              ? [{ item: preferredStone, need: 8, have: havePreferredStone, shortfall: 8 - havePreferredStone }]
              : [{ item: "furnace", need: 1, have: 0, shortfall: 1 }];
        return {
          ok: false,
          accepted: true,
          reason: "no_furnace",
          item_name: itemName,
          output_item: spec.output,
          requested_count: requestedCount,
          smelted_count: 0,
          ...(placedTable ? { placed_table: true } : {}),
          ...(placedStations.length > 0 ? { placed_stations: placedStations.slice() } : {}),
          missing_materials: missing,
          summary: "附近16格内无熔炉且材料不足以制作熔炉",
        };
      }
    }

    const placed = await placeFurnaceSafely(bot, {
      signal,
      verifyTimeoutMs: placeVerifyTimeoutMs,
      verifyPollMs: placeVerifyPollMs,
    });
    if (!placed.ok) {
      if (placed.reason === "mc_goal_cancelled" || signal?.aborted) {
        return { aborted: true };
      }
      return {
        ok: false,
        accepted: true,
        reason: placed.reason,
        item_name: itemName,
        output_item: spec.output,
        requested_count: requestedCount,
        smelted_count: 0,
        ...(placedTable ? { placed_table: true } : {}),
        ...(placedStations.length > 0 ? { placed_stations: placedStations.slice() } : {}),
        missing_materials: [],
        summary: "周围2格内未找到安全实心地面放置熔炉",
      };
    }
    furnaceBlock = placed.furnaceBlock;
    stationPos = placed.station_pos || toStationPos(placed.furnaceBlock?.position);
    furnacePos = toPosArray(stationPos);
    placedFurnace = true;
    if (stationPos) {
      recordPlacedStation(stationPos);
    }
  }

  const inputTypeId = haveInput > 0 ? resolveItemTypeId(bot, itemName) : null;
  let fuelTypeId = fuel ? resolveItemTypeId(bot, fuel.fuelName) : null;
  if (haveInput > 0 && inputTypeId === null) {
    return {
      ok: false,
      accepted: true,
      reason: "smelt_failed",
      item_name: itemName,
      output_item: spec.output,
      requested_count: requestedCount,
      smelted_count: 0,
      ...(stationPos ? { station_pos: stationPos } : {}),
      ...(furnacePos ? { furnace_pos: furnacePos } : {}),
      ...(placedFurnace ? { placed_furnace: true } : {}),
      missing_materials: [],
      summary: `无法解析熔炼物品ID: ${itemName}`,
    };
  }

  let smeltedCount = 0;
  let remainingInFurnace = 0;
  let usedFuelName = fuel?.fuelName || "";
  let fuelExhausted = false;
  let furnace = null;
  let missingInvMaterialAbort = false;
  let missingFuelAbort = false;

  try {
    furnace = await bot.openFurnace(furnaceBlock);
    if (signal?.aborted) return { aborted: true };

    // Collect any pre-existing output before loading new items — never discard matching outputs!
    const existingOut = typeof furnace.outputItem === "function" ? furnace.outputItem() : null;
    const existingOutCount = existingOut ? Math.max(0, Math.floor(Number(existingOut.count ?? 0))) : 0;
    const existingOutName = existingOut ? extractCanonicalItemName(existingOut) : "";
    if (existingOutCount > 0 && existingOutName !== spec.output) {
      forgetBatchesAt(bot, stationPos);
      return { ok: false, accepted: true, reason: "furnace_busy", smelted_count: 0,
        summary: "熔炉已有其他产物，未取走" };
    }

    // Inspect pre-existing input only when reusing an existing furnace (avoid ticking fresh mock)
    let existingInCount = 0;
    let existingInMatches = false;
    if (!placedFurnace) {
      const existingIn = typeof furnace.inputItem === "function" ? furnace.inputItem() : null;
      const existingInName = existingIn ? extractCanonicalItemName(existingIn) : "";
      const rawInCnt = existingIn ? Math.max(0, Math.floor(Number(existingIn.count ?? 0))) : 0;
      if (rawInCnt > 0 && existingInName !== itemName) {
        forgetBatchesAt(bot, stationPos);
        return { ok: false, accepted: true, reason: "furnace_busy", smelted_count: 0,
          summary: "熔炉正在处理其他原料，保留炉内物品" };
      }
      if (rawInCnt > 0) {
        existingInCount = rawInCnt;
        existingInMatches = true;
      }
    }
    remainingInFurnace = existingInCount;
    if (autoAcquire && !resumeBatch && (existingOutCount > 0 || existingInCount > 0)) {
      return { ok: false, accepted: true, reason: "furnace_busy", smelted_count: 0,
        summary: "自动筹料不接管已有原料或成品的熔炉" };
    }
    if (resumeBatch && existingOutCount + existingInCount > resumeBatch.count) {
      forgetBatchesAt(bot, stationPos);
      return { ok: false, accepted: true, reason: "furnace_changed", smelted_count: 0,
        summary: "原炉的物品数量已经改变，暂停收取" };
    }
    if (existingOutCount > 0) {
      smeltedCount = await takeFurnaceOutputCount(bot, furnace, stationPos, existingOut, spec.output);
      if (smeltedCount <= 0) {
        return { ok: false, accepted: true, reason: "transfer_unconfirmed", smelted_count: 0,
          summary: "无法确认熔炉产物入包" };
      }
    }
    if (signal?.aborted) return { aborted: true };

    // If inventory had 0 input AND furnace had neither finished output nor matching in-flight input
    if (haveInput <= 0 && smeltedCount <= 0 && !existingInMatches) {
      missingInvMaterialAbort = true;
    } else if (smeltedCount < requestedCount) {
      const stillNeeded = requestedCount - smeltedCount;
      const toLoadInput = haveInput > 0 ? Math.min(haveInput, Math.max(0, stillNeeded - existingInCount)) : 0;
      const totalToSmelt = Math.min(requestedCount, smeltedCount + existingInCount + toLoadInput);

      const preFuelInfo = readFurnaceFuelState(furnace);
      const furnaceAlreadyHasFuel =
        (preFuelInfo.hasBurn && preFuelInfo.burnRemaining > 0) || preFuelInfo.fuelSlotCount > 0;

      if (!fuel && !furnaceAlreadyHasFuel && (toLoadInput > 0 || existingInCount > 0)) {
        if (smeltedCount === 0 && haveInput > 0) {
          missingFuelAbort = true;
        } else if (existingInCount > 0) {
          fuelExhausted = true;
        }
      } else if (toLoadInput > 0 || existingInCount > 0) {
        let pollsSincePutFuel = 0;
        if (fuel && fuelTypeId !== null && typeof furnace.putFuel === "function") {
          const itemsNeedingFuel = Math.max(1, existingInCount + toLoadInput);
          const fuelNeeded = Math.min(fuel.have, Math.max(1, Math.ceil(itemsNeedingFuel / fuel.capacity)));
          if (!furnaceAlreadyHasFuel || toLoadInput > 0) {
            await furnace.putFuel(fuelTypeId, null, fuelNeeded);
            usedFuelName = fuel.fuelName;
            pollsSincePutFuel = 0;
          }
        }
        if (toLoadInput > 0 && inputTypeId !== null && typeof furnace.putInput === "function") {
          if (signal?.aborted) return { aborted: true };
          const before = (countPlayerWindowItems(bot, furnace).get(itemName) || 0);
          await furnace.putInput(inputTypeId, null, toLoadInput);
          const loaded = Math.max(0, before - (countPlayerWindowItems(bot, furnace).get(itemName) || 0));
          remainingInFurnace = existingInCount + loaded;
          if (loaded > 0) recordFurnaceLoad(bot, stationPos, itemName, spec.output, remainingInFurnace, autoAcquire);
        }

        const deadlineAt = Date.now() + Math.max(200, maxSmeltWaitMs);
        while (smeltedCount < totalToSmelt && !signal?.aborted && Date.now() < deadlineAt) {
          const outItem = typeof furnace.outputItem === "function" ? furnace.outputItem() : null;
          const outCount = Number(outItem?.count ?? 0);
          const inItem = typeof furnace.inputItem === "function" ? furnace.inputItem() : null;
          const inCount = Number(inItem?.count ?? 0);
          remainingInFurnace = Math.max(0, Math.floor(Number.isFinite(inCount) ? inCount : 0));

          if (outCount > 0 && (outCount + smeltedCount >= totalToSmelt || inCount <= 0)) {
            smeltedCount += await takeFurnaceOutputCount(bot, furnace, stationPos, outItem, spec.output);
            if (smeltedCount >= totalToSmelt || inCount <= 0) break;
          }

          // Detect fuel exhaustion while input remains: try topping up from inventory or exit cleanly
          if (remainingInFurnace > 0) {
            const liveFuel = readFurnaceFuelState(furnace);
            if (liveFuel.exhausted && pollsSincePutFuel >= 1) {
              const curInv = countPlayerWindowItems(bot, furnace);
              const topUp = pickBestFuel(curInv, {
                preferredFuel,
                inputItemName: itemName,
                targetCount: 0,
              });
              const topUpId = topUp ? resolveItemTypeId(bot, topUp.fuelName) : null;
              if (topUp && topUpId !== null && typeof furnace.putFuel === "function") {
                const topUpQty = Math.min(
                  topUp.have,
                  Math.max(1, Math.ceil(remainingInFurnace / topUp.capacity)),
                );
                await furnace.putFuel(topUpId, null, topUpQty);
                usedFuelName = topUp.fuelName;
                pollsSincePutFuel = 0;
              } else {
                fuelExhausted = true;
                break;
              }
            }
          }

          pollsSincePutFuel += 1;
          const waited = await sleepAbortable(pollIntervalMs, signal);
          if (!waited) break;
        }

        // Respect interruptions. A future acquire can collect our unfinished batch.
        if (signal?.aborted) return { aborted: true };
        const finalOut = typeof furnace.outputItem === "function" ? furnace.outputItem() : null;
        const finalOutCount = Number(finalOut?.count ?? 0);
        if (finalOutCount > 0 && typeof furnace.takeOutput === "function") {
          try {
            smeltedCount += await takeFurnaceOutputCount(bot, furnace, stationPos, finalOut, spec.output);
          } catch {
            // Ignore best-effort drain errors
          }
        }
      }
    }
  } catch {
    if (smeltedCount === 0) {
      return {
        ok: false,
        accepted: true,
        reason: "smelt_failed",
        item_name: itemName,
        output_item: spec.output,
        requested_count: requestedCount,
        smelted_count: 0,
        remaining_in_furnace: remainingInFurnace,
        ...(placedFurnace ? { placed_furnace: true } : {}),
        ...(stationPos ? { station_pos: stationPos } : {}),
        ...(furnacePos ? { furnace_pos: furnacePos } : {}),
        missing_materials: [],
        summary: `熔炼${itemName}失败`,
      };
    }
  } finally {
    if (furnace && typeof furnace.close === "function") {
      try {
        furnace.close();
      } catch {
        // Ignore furnace close errors
      }
    }
  }

  const stationMeta = {
    ...(placedTable ? { placed_table: true } : {}),
    ...(placedFurnace ? { placed_furnace: true } : {}),
    ...(placedStations.length > 0 ? { placed_stations: placedStations.slice() } : {}),
    ...(stationPos ? { station_pos: stationPos } : {}),
    ...(furnacePos ? { furnace_pos: furnacePos } : {}),
  };

  recordFuelState(bot, stationPos, spec.output, fuelExhausted);
  if (missingInvMaterialAbort) {
    if (resumeBatch) forgetBatchesAt(bot, stationPos);
    return {
      ok: false,
      accepted: true,
      reason: "missing_materials",
      item_name: itemName,
      output_item: spec.output,
      requested_count: requestedCount,
      smelted_count: 0,
      remaining_in_furnace: 0,
      ...stationMeta,
      missing_materials: [{ item: itemName, need: requestedCount, have: 0, shortfall: requestedCount }],
      summary: `缺少待熔炼原料: ${itemName} x${requestedCount}`,
    };
  }

  if (missingFuelAbort) {
    const missingFuel = preferredFuel || "coal";
    return {
      ok: false,
      accepted: true,
      reason: "missing_materials",
      item_name: itemName,
      output_item: spec.output,
      requested_count: requestedCount,
      smelted_count: 0,
      remaining_in_furnace: remainingInFurnace,
      ...stationMeta,
      missing_materials: [{ item: missingFuel, need: 1, have: 0, shortfall: 1 }],
      summary: `缺少熔炉燃料: ${missingFuel} x1`,
    };
  }

  if (smeltedCount <= 0) {
    if (signal?.aborted) return { aborted: true };
    if (fuelExhausted) {
      return {
        ok: false,
        accepted: true,
        reason: "fuel_exhausted",
        item_name: itemName,
        output_item: spec.output,
        requested_count: requestedCount,
        smelted_count: 0,
        remaining_in_furnace: remainingInFurnace,
        fuel_exhausted: true,
        used_fuel: usedFuelName,
        used_furnace: true,
        ...stationMeta,
        missing_materials: [{ item: preferredFuel || "coal", need: 1, have: 0, shortfall: 1 }],
        summary: `熔炉燃料耗尽，炉内仍有 ${itemName} x${remainingInFurnace}`,
      };
    }
    return {
      ok: false,
      accepted: true,
      reason: "smelt_timeout",
      item_name: itemName,
      output_item: spec.output,
      requested_count: requestedCount,
      smelted_count: 0,
      remaining_in_furnace: remainingInFurnace,
      used_fuel: usedFuelName,
      used_furnace: true,
      ...stationMeta,
      missing_materials: [],
      summary:
        remainingInFurnace > 0
          ? `熔炼${itemName}等待超时，炉内仍有x${remainingInFurnace}在烧制，稍后可用collect收取`
          : `熔炼${itemName}等待超时，暂未产出${spec.output}`,
    };
  }

  const partial = smeltedCount < requestedCount || remainingInFurnace > 0;
  const fuelTag = usedFuelName ? `（燃料:${usedFuelName}）` : "";
  const remTag = remainingInFurnace > 0 ? `，炉内剩余x${remainingInFurnace}` : "";
  const summary = partial
    ? `已部分熔炼出 ${spec.output} x${smeltedCount}/${requestedCount}${fuelTag}${remTag}`
    : `已熔炼出 ${spec.output} x${smeltedCount}${fuelTag}`;

  return {
    ok: true,
    accepted: true,
    item_name: itemName,
    output_item: spec.output,
    requested_count: requestedCount,
    smelted_count: smeltedCount,
    remaining_in_furnace: remainingInFurnace,
    partial,
    ...(fuelExhausted ? { fuel_exhausted: true, reason: "fuel_exhausted" } : {}),
    used_fuel: usedFuelName,
    used_furnace: true,
    ...stationMeta,
    missing_materials: [],
    summary,
  };
}
