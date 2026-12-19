import { executeCraftAction, parseCraftParams } from "./crafting.mjs";
import { executeSmeltAction, parseSmeltParams, SMELTABLE_ITEMS } from "./smelting.mjs";
import { pendingBatch } from "./smelting_batches.mjs";
import { finishStoneGather } from "./acquire_quarry.mjs";
import { growEmergencyOak } from "./acquire_wood.mjs";
import { countOwnedItem } from "./acquire_recipes.mjs";
import { executeAcquireAction, parseAcquireParams } from "./acquire.mjs";
import { buildInterruptedGoalResponse, restoreActivityAfterGoal } from "./goal_runner.mjs";
import { collectNearbyDrops, gatherBlocksInternal } from "./gathering.mjs";
import {
  makeReject,
  makeTimeoutOrCancel,
  recordPlacedPositionsFromOutcome,
} from "./action_dispatch_mine.mjs";

export async function handleCraft(rt, bot, params, timeoutMs) {
  const parsed = parseCraftParams(params);
  if (parsed.error) {
    return makeReject(
      rt,
      parsed.error,
      parsed.error === "invalid_item_name" ? "合成物品ID无效" : "合成数量需为1到16的整数",
    );
  }
  rt.activity = `合成:${parsed.itemName}`;
  rt._emitSnapshot();
  const outcome = await rt._runBoundedGoal("craft", timeoutMs, async (signal) =>
    executeCraftAction(bot, params, {
      verifyCraftSync: true,
      gotoFn: (goal, sig) => rt._gotoGoal(goal, sig),
      autoEquip: rt.config.mcAutoEquip !== false,
      signal,
      isUnreachableFn: (pos) => rt._unreachableBlocks.has(pos, rt.nowFn()),
      markUnreachableFn: (pos) => rt._unreachableBlocks.mark(pos, { nowMs: rt.nowFn() }),
      inShelter: Boolean(rt._shelterState.active),
      onPlacedPos: (p) => rt._recordOwnPlacedPos(p),
      onPlacedStation: (p) => rt._recordOwnPlacedPos(p),
    }),
  );
  recordPlacedPositionsFromOutcome(rt, outcome);
  rt._refreshFromBot();
  restoreActivityAfterGoal(rt, outcome);
  if (rt.connected) rt._emitSnapshot();
  if (outcome?.interrupted) {
    return buildInterruptedGoalResponse(rt, outcome, "合成", {
      item_name: parsed.itemName,
      requested_count: parsed.count,
      crafted_count: 0,
      missing_materials: [],
    });
  }
  if (outcome?.timedOut || outcome?.aborted) {
    return makeTimeoutOrCancel(rt, outcome, "合成", {
      item_name: parsed.itemName,
      requested_count: parsed.count,
      crafted_count: 0,
      missing_materials: [],
    });
  }
  if (outcome?.ok) {
    return {
      ok: true,
      accepted: true,
      bridge_ready: true,
      paused: false,
      ...outcome,
      snapshot: rt.getSnapshot(),
    };
  }
  return {
    ...outcome,
    ok: false,
    accepted: outcome?.accepted ?? true,
    bridge_ready: true,
    paused: false,
    reason: outcome?.reason || "craft_failed",
    summary: outcome?.summary || `合成${parsed.itemName}失败`,
    item_name: outcome?.item_name ?? parsed.itemName,
    requested_count: outcome?.requested_count ?? parsed.count,
    crafted_count: outcome?.crafted_count ?? 0,
    missing_materials: Array.isArray(outcome?.missing_materials) ? outcome.missing_materials : [],
    ...(outcome?.station_pos ? { station_pos: outcome.station_pos } : {}),
    ...(outcome?.placed_table ? { placed_table: true } : {}),
    ...(typeof outcome?.wood_shortfall_planks === "number" && outcome.wood_shortfall_planks > 0
      ? { wood_shortfall_planks: outcome.wood_shortfall_planks }
      : {}),
    ...(typeof outcome?.wood_shortfall_logs === "number" && outcome.wood_shortfall_logs > 0
      ? { wood_shortfall_logs: outcome.wood_shortfall_logs }
      : {}),
    ...(outcome?.reason === "sheltered_no_space" || rt._shelterState.active
      ? { in_shelter: true }
      : {}),
    snapshot: rt.getSnapshot(),
  };
}

export async function handleSmelt(rt, bot, params, timeoutMs) {
  const parsed = parseSmeltParams(params);
  if (parsed.error) {
    return makeReject(
      rt,
      parsed.error,
      parsed.error === "invalid_smelt_mode"
        ? "熔炼模式无效(仅支持smelt/collect/status)"
        : parsed.error === "invalid_item_name"
          ? "熔炼物品ID无效"
          : parsed.error === "invalid_fuel_name"
            ? "燃料物品ID无效"
            : "熔炼数量需为1到16的整数",
    );
  }
  const mode = parsed.mode || "smelt";
  let resumeBatch = null;
  if (params.resume_only === true) {
    resumeBatch = pendingBatch(bot, SMELTABLE_ITEMS[parsed.itemName]?.output);
    if (mode !== "smelt" || !resumeBatch?.autonomous || resumeBatch.input !== parsed.itemName ||
        resumeBatch.count !== parsed.count) {
      return makeReject(rt, "no_pending_batch", "没有匹配的待收炉料，未装填新原料");
    }
  }
  rt.activity = mode === "collect" ? "收取熔炉产物" : mode === "status" ? "查看熔炉状态" : `熔炼:${parsed.itemName}`;
  rt._emitSnapshot();
  const smeltTimeoutMs =
    typeof params.timeout_ms === "number" && Number.isFinite(params.timeout_ms)
      ? Math.min(35_000, Math.max(100, params.timeout_ms))
      : Math.min(32_000, Math.max(timeoutMs, 28_000));
  const maxSmeltWaitMs = Math.max(200, smeltTimeoutMs - 3_000);
  const outcome = await rt._runBoundedGoal("smelt", smeltTimeoutMs, async (signal) =>
    executeSmeltAction(bot, params, {
      gotoFn: (goal, sig) => rt._gotoGoal(goal, sig),
      signal,
      pollIntervalMs: rt.smeltPollIntervalMs,
      maxSmeltWaitMs,
      resumeBatch,
      isUnreachableFn: (pos) => rt._unreachableBlocks.has(pos, rt.nowFn()),
      markUnreachableFn: (pos) => rt._unreachableBlocks.mark(pos, { nowMs: rt.nowFn() }),
      onPlacedPos: (p) => rt._recordOwnPlacedPos(p),
      onPlacedStation: (p) => rt._recordOwnPlacedPos(p),
    }),
  );
  const stationPos = outcome?.station_pos || outcome?.furnace_pos;
  recordPlacedPositionsFromOutcome(rt, outcome);
  rt._refreshFromBot();
  restoreActivityAfterGoal(rt, outcome);
  if (rt.connected) rt._emitSnapshot();
  if (outcome?.interrupted) {
    return buildInterruptedGoalResponse(rt, outcome, "熔炼", {
      item_name: parsed.itemName,
      output_item: "",
      requested_count: parsed.count,
      smelted_count: 0,
      missing_materials: [],
    });
  }
  if (outcome?.timedOut || outcome?.aborted) {
    return makeTimeoutOrCancel(rt, outcome, "熔炼", {
      item_name: parsed.itemName,
      output_item: "",
      requested_count: parsed.count,
      smelted_count: 0,
      missing_materials: [],
    });
  }
  if (outcome?.ok) {
    return {
      ok: true,
      accepted: true,
      bridge_ready: true,
      paused: false,
      ...outcome,
      ...(stationPos && !outcome.station_pos ? { station_pos: stationPos } : {}),
      snapshot: rt.getSnapshot(),
    };
  }
  return {
    ...outcome,
    ok: false,
    accepted: outcome?.accepted ?? true,
    bridge_ready: true,
    paused: false,
    reason: outcome?.reason || "smelt_failed",
    summary: outcome?.summary || `熔炼${parsed.itemName}失败`,
    item_name: outcome?.item_name ?? parsed.itemName,
    output_item: outcome?.output_item ?? "",
    requested_count: outcome?.requested_count ?? parsed.count,
    smelted_count: outcome?.smelted_count ?? 0,
    missing_materials: Array.isArray(outcome?.missing_materials) ? outcome.missing_materials : [],
    ...(stationPos ? { station_pos: stationPos } : {}),
    snapshot: rt.getSnapshot(),
  };
}

export async function handleAcquire(rt, bot, params, timeoutMs) {
  const parsed = parseAcquireParams(params);
  if (parsed.error) {
    return makeReject(
      rt,
      parsed.error,
      parsed.error === "acquire_item_not_supported"
        ? `暂不支持自动筹料合成: ${parsed.itemName}`
        : parsed.error === "invalid_item_name"
          ? "目标物品ID无效"
          : "筹料数量需为1到16的整数",
      { item_name: parsed.itemName || "" },
    );
  }
  rt.activity = `筹料合成:${parsed.itemName}`;
  rt._emitSnapshot();
  const acquireTimeoutMs =
    typeof params.timeout_ms === "number" && Number.isFinite(params.timeout_ms)
      ? Math.min(35_000, Math.max(100, params.timeout_ms))
      : Math.min(32_000, Math.max(timeoutMs, 30_000));
  const deadlineMs = rt.nowFn() + Math.max(200, acquireTimeoutMs - 2_000);
  const steps = [];
  const initialOwned = countOwnedItem(bot, parsed.itemName);
  const outcome = await rt._runBoundedGoal("acquire", acquireTimeoutMs, async (signal) =>
    executeAcquireAction(bot, params, {
      completedSteps: steps,
      verifyCraftSync: true,
      gatherBlocksFn: async (blockNames, count, sig) => {
        const gathered = await gatherBlocksInternal(rt, bot, {
          targets: new Set(blockNames),
          rawBlock: blockNames[0] || "",
          requestedCount: count,
          signal: sig,
          autoTorchAfterMine: blockNames.some((n) => n.endsWith("_ore") || n === "stone" || n === "deepslate"),
          isMine: blockNames.some((n) => n.endsWith("_ore") || n === "stone" || n === "deepslate" || n === "obsidian"),
        });
        if (params.grow_wood === true && parsed.itemName === "stone_pickaxe" &&
            blockNames.length > 1 && blockNames.includes("oak_log") &&
            ["block_not_found", "path_stuck", "protected_player_structure",
              "all_candidates_unreachable"].includes(gathered.reason) &&
            !gathered.collected_count && await growEmergencyOak(rt, bot, sig, deadlineMs)) {
          steps.push("grow:oak_sapling");
          return gatherBlocksInternal(rt, bot, {
            targets: new Set(["oak_log"]), rawBlock: "oak_log", requestedCount: count,
            maxDistance: 6, signal: sig,
          });
        }
        return blockNames[0] === "stone"
          ? finishStoneGather(rt, bot, gathered, count, sig, deadlineMs)
          : gathered;
      },
      gotoFn: (goal, sig) => rt._gotoGoal(goal, sig),
      collectDropsFn: (b, c, sig) => collectNearbyDrops(rt, b, c, sig),
      autoEquip: rt.config.mcAutoEquip !== false,
      combatMode: rt.combatMode,
      signal,
      nowFn: () => rt.nowFn(),
      deadlineMs,
      smeltPollIntervalMs: rt.smeltPollIntervalMs,
      huntAttackCooldownMs: rt.huntAttackCooldownMs,
      isUnreachableFn: (pos) => rt._unreachableBlocks.has(pos, rt.nowFn()),
      markUnreachableFn: (pos) => rt._unreachableBlocks.mark(pos, { nowMs: rt.nowFn() }),
      inShelter: Boolean(rt._shelterState.active),
      combatState: rt._combatState,
      onPlacedPos: (p) => rt._recordOwnPlacedPos(p),
      onPlacedStation: (p) => rt._recordOwnPlacedPos(p),
    }),
  );
  recordPlacedPositionsFromOutcome(rt, outcome);
  if (
    outcome?.interrupted &&
    !outcome?.interruptReason &&
    (outcome?.reason === "interrupted_by_threat" || outcome?.reason === "interrupted_by_low_health")
  ) {
    await rt._runImmediateSurvivalDefense(rt.nowFn());
  }
  rt._refreshFromBot();
  restoreActivityAfterGoal(rt, outcome);
  if (rt.connected) rt._emitSnapshot();
  const owned = countOwnedItem(bot, parsed.itemName);
  const acquired = Math.max(0, owned - initialOwned);
  const checkpoint = {
    item_name: parsed.itemName,
    requested_count: parsed.count,
    acquired_count: acquired,
    owned_count: owned,
    steps_completed: steps.slice(-12),
    partial: acquired > 0 || steps.length > 0,
  };
  if (outcome?.interrupted) {
    return buildInterruptedGoalResponse(rt, outcome, "自动筹料", {
      ...checkpoint,
      ...(outcome?.blocker_item ? { blocker_item: outcome.blocker_item } : {}),
      ...(outcome?.station_pos ? { station_pos: outcome.station_pos } : {}),
      ...(outcome?.station_type ? { station_type: outcome.station_type } : {}),
      ...(typeof outcome?.remaining_in_furnace === "number" && outcome.remaining_in_furnace > 0
        ? { remaining_in_furnace: outcome.remaining_in_furnace }
        : {}),
      ...(typeof outcome?.wood_shortfall_planks === "number" && outcome.wood_shortfall_planks > 0
        ? { wood_shortfall_planks: outcome.wood_shortfall_planks }
        : {}),
      ...(typeof outcome?.wood_shortfall_logs === "number" && outcome.wood_shortfall_logs > 0
        ? { wood_shortfall_logs: outcome.wood_shortfall_logs }
        : {}),
    });
  }
  if (outcome?.timedOut || outcome?.aborted) {
    return makeTimeoutOrCancel(rt, outcome, "自动筹料", checkpoint);
  }
  if (outcome?.ok) {
    return {
      ok: true,
      accepted: true,
      bridge_ready: true,
      paused: false,
      ...outcome,
      snapshot: rt.getSnapshot(),
    };
  }
  return {
    ...outcome,
    ok: false,
    accepted: outcome?.accepted ?? true,
    bridge_ready: true,
    paused: false,
    reason: outcome?.reason || "acquire_failed",
    summary: outcome?.summary || `自动筹料${parsed.itemName}失败`,
    item_name: outcome?.item_name ?? parsed.itemName,
    requested_count: outcome?.requested_count ?? parsed.count,
    acquired_count: outcome?.acquired_count ?? 0,
    owned_count: outcome?.owned_count ?? 0,
    partial: Boolean(outcome?.partial),
    steps_completed: Array.isArray(outcome?.steps_completed) ? outcome.steps_completed : [],
    ...(outcome?.progress_made ? { progress_made: true } : {}),
    ...(outcome?.next_step ? { next_step: outcome.next_step } : {}),
    ...(outcome?.blocker_item ? { blocker_item: outcome.blocker_item } : {}),
    ...(outcome?.station_pos ? { station_pos: outcome.station_pos } : {}),
    ...(outcome?.station_type ? { station_type: outcome.station_type } : {}),
    ...(typeof outcome?.remaining_in_furnace === "number" && outcome.remaining_in_furnace > 0
      ? { remaining_in_furnace: outcome.remaining_in_furnace }
      : {}),
    ...(typeof outcome?.wood_shortfall_planks === "number" && outcome.wood_shortfall_planks > 0
      ? { wood_shortfall_planks: outcome.wood_shortfall_planks }
      : {}),
    ...(typeof outcome?.wood_shortfall_logs === "number" && outcome.wood_shortfall_logs > 0
      ? { wood_shortfall_logs: outcome.wood_shortfall_logs }
      : {}),
    ...(outcome?.reason === "sheltered_no_space" || rt._shelterState.active
      ? { in_shelter: true }
      : {}),
    snapshot: rt.getSnapshot(),
  };
}
