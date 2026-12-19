import { countInventoryByName } from "./crafting_wood.mjs";
import { sanitizeMcText } from "./protocol.mjs";
import * as worldActions from "./world_actions.mjs";
import { DEFAULT_GATHER_BLOCKS, DEFAULT_MINE_BLOCKS, vecToTuple } from "./perception.mjs";
import { buildInterruptedGoalResponse, restoreActivityAfterGoal } from "./goal_runner.mjs";
import { executeStructuredMine, gatherBlocksInternal } from "./gathering.mjs";
import { escapeStep } from "./escape_stairs.mjs";

const ORE_VARIANT_EXPANSION = Object.freeze({
  coal_ore: ["coal_ore", "deepslate_coal_ore"],
  deepslate_coal_ore: ["deepslate_coal_ore", "coal_ore"],
  iron_ore: ["iron_ore", "deepslate_iron_ore"],
  deepslate_iron_ore: ["deepslate_iron_ore", "iron_ore"],
  copper_ore: ["copper_ore", "deepslate_copper_ore"],
  deepslate_copper_ore: ["deepslate_copper_ore", "copper_ore"],
  gold_ore: ["gold_ore", "deepslate_gold_ore"],
  deepslate_gold_ore: ["deepslate_gold_ore", "gold_ore"],
  diamond_ore: ["diamond_ore", "deepslate_diamond_ore"],
  deepslate_diamond_ore: ["deepslate_diamond_ore", "diamond_ore"],
  redstone_ore: ["redstone_ore", "deepslate_redstone_ore"],
  deepslate_redstone_ore: ["deepslate_redstone_ore", "redstone_ore"],
  lapis_ore: ["lapis_ore", "deepslate_lapis_ore"],
  deepslate_lapis_ore: ["deepslate_lapis_ore", "lapis_ore"],
  emerald_ore: ["emerald_ore", "deepslate_emerald_ore"],
  deepslate_emerald_ore: ["deepslate_emerald_ore", "emerald_ore"],
});

export function extractBuildTopic(params) {
  let raw = "";
  if (typeof params.topic === "string" && params.topic.trim()) {
    raw = params.topic;
  } else if (
    params.intent_note &&
    typeof params.intent_note === "object" &&
    typeof params.intent_note.note === "string"
  ) {
    raw = params.intent_note.note;
  } else if (typeof params.intent_note === "string") {
    raw = params.intent_note;
  }
  return sanitizeMcText(raw, 48) || "自由建造";
}

export function makeReject(rt, reason, summary, extra = {}) {
  return {
    ok: false,
    accepted: false,
    bridge_ready: true,
    paused: false,
    reason,
    summary,
    ...extra,
    snapshot: rt.getSnapshot(),
  };
}

export function makeTimeoutOrCancel(rt, outcome, label, extra = {}) {
  return {
    ok: false,
    accepted: true,
    bridge_ready: true,
    paused: false,
    reason: outcome.timedOut ? "mc_goal_timeout" : "mc_goal_cancelled",
    summary: outcome.timedOut ? `${label}超时` : `${label}已取消`,
    ...extra,
    snapshot: rt.getSnapshot(),
  };
}

export function recordPlacedPositionsFromOutcome(rt, outcome) {
  if (!outcome || typeof outcome !== "object") return;
  if (Array.isArray(outcome.placed_stations)) {
    for (const pos of outcome.placed_stations) {
      rt._recordOwnPlacedPos(pos);
    }
  }
  if (Array.isArray(outcome.placed_positions)) {
    for (const pos of outcome.placed_positions) {
      rt._recordOwnPlacedPos(pos);
    }
  }
  if (outcome.placed_table && outcome.station_pos) {
    rt._recordOwnPlacedPos(outcome.station_pos);
  }
  if (outcome.placed_furnace && (outcome.station_pos || outcome.furnace_pos)) {
    rt._recordOwnPlacedPos(outcome.station_pos || outcome.furnace_pos);
  }
  if (outcome.placed_bed) {
    if (outcome.bed_pos) rt._recordOwnPlacedPos(outcome.bed_pos);
    if (outcome.bed_head_pos) rt._recordOwnPlacedPos(outcome.bed_head_pos);
  }
  if (outcome.placed_chest && outcome.chest_pos) {
    rt._recordOwnPlacedPos(outcome.chest_pos);
  }
}

export async function handleMineOrGather(rt, bot, actionType, params, timeoutMs) {
  const mode = actionType === "mine" ? String(params.mode || "vein").toLowerCase() : "vein";
  if (actionType === "mine" && (mode === "staircase" || mode === "branch")) {
    const maxSteps =
      Number.isInteger(Number(params.count)) && Number(params.count) >= 1
        ? Math.min(16, Number(params.count))
        : 6;
    const targetY =
      typeof params.target_y === "number" && Number.isFinite(params.target_y)
        ? params.target_y
        : null;
    const startY = Math.floor(bot.entity?.position?.y ?? 0);
    const effectiveTargetY =
      mode === "staircase"
        ? targetY !== null
          ? Math.max(-59, Math.min(320, Math.floor(targetY)))
          : 16
        : startY;
    const isAscending = mode === "staircase" && targetY !== null && effectiveTargetY > startY;
    const emergency = params.escape_only === true;
    if (emergency && !isAscending) return makeReject(rt, "invalid_escape", "脱困只能向上");
    const direction = mode === "staircase" ? (isAscending ? "up" : "down") : "flat";
    rt.activity =
      mode === "staircase"
        ? isAscending
          ? `阶梯上挖出地表(Y=${effectiveTargetY})`
          : `阶梯下挖(Y=${effectiveTargetY})`
        : "分支采矿";
    rt._emitSnapshot();
    const before = countInventoryByName(bot);
    const entryBefore = isAscending && rt._caveEntryPos ? [...rt._caveEntryPos] : null;
    const dimensionBefore = rt.dimension;
    const mineProgress = {
      dropNames: new Set(),
      stepsCompleted: 0,
      blocksDug: 0,
      oresFound: 0,
      currentY: startY,
      direction,
      reachedSurface: false,
    };
    const outcome = await rt._runBoundedGoal("mine", timeoutMs, async (signal) =>
      emergency
        ? escapeStep(rt, bot, params.exit_hint, signal, mineProgress)
        : executeStructuredMine(rt, bot, { mode, targetY, maxSteps, signal, progress: mineProgress }),
    );
    rt._refreshFromBot();
    restoreActivityAfterGoal(rt, outcome);
    const curPos = vecToTuple(bot.entity?.position);
    const curY = Math.floor(bot.entity?.position?.y ?? mineProgress.currentY);
    // The server may correct a provisional landing between path completion
    // and the final snapshot. Only credit levels still gained at this boundary.
    const recorded = Math.max(outcome?.steps_completed ?? 0, mineProgress.stepsCompleted);
    const advance = isAscending ? curY - startY : startY - curY;
    const stepsCompleted = mode === "staircase"
      ? Math.min(recorded, Math.max(0, advance)) : recorded;
    const dugCount = mineProgress.blocksDug;
    // The tunnel may have been cut even if no drop made it into the bag.
    const after = countInventoryByName(bot);
    let collectedCount = 0;
    for (const name of mineProgress.dropNames) {
      collectedCount += Math.max(0, (after.get(name) || 0) - (before.get(name) || 0));
    }
    const oresFound = Math.max(outcome?.ores_found ?? 0, mineProgress.oresFound);
    const reachedSurface = isAscending && rt.skyExposed === true &&
      Boolean(outcome?.reached_surface || mineProgress.reachedSurface);
    const reachedTarget = mode === "staircase" && Boolean(curPos) &&
      (isAscending ? curY >= effectiveTargetY || reachedSurface : curY <= effectiveTargetY);
    if (entryBefore && !rt._caveEntryPos && !reachedSurface && rt.skyExposed === false &&
        rt.connected && rt.dimension === dimensionBefore && !outcome?.interrupted && !outcome?.aborted) {
      rt._caveEntryPos = entryBefore;
    }
    if (rt.connected) rt._emitSnapshot();
    const finalDirection = outcome?.direction || mineProgress.direction || direction;
    const partialExtras = {
      mode,
      direction: finalDirection,
      reached_surface: reachedSurface,
      reached_target_y: reachedTarget,
      steps_completed: stepsCompleted,
      dug_count: dugCount,
      collected_count: collectedCount,
      ores_found: oresFound,
      current_y: curY,
      target_y: mode === "staircase" ? effectiveTargetY : curY,
      ...(curPos ? { pos: curPos } : {}),
      cave_entry_pos: rt._caveEntryPos ? [...rt._caveEntryPos] : null,
    };
    if (outcome?.interrupted) {
      return buildInterruptedGoalResponse(rt, outcome, "采矿", partialExtras);
    }
    if (outcome?.aborted) return makeTimeoutOrCancel(rt, outcome, "采矿", partialExtras);
    const completed = outcome?.ok === true && (mode !== "staircase" || reachedTarget);
    const modeLabel = mode === "staircase" ? (isAscending ? "阶梯上挖" : "阶梯下挖") : "分支采矿";
    const reason = outcome?.timedOut ? "mc_goal_timeout" :
      recorded > stepsCompleted ? "landing_corrected" : outcome?.reason || (stepsCompleted ? "partial_progress" : "mine_failed");
    const label = reachedSurface ? "已回到地表" : completed ? "已完成" : "未完成";
    const summary = `${modeLabel}${label}，推进${stepsCompleted}步(Y=${curY} 挖掘${dugCount}格)${completed ? "" : " " + reason}`;
    return {
      accepted: true,
      bridge_ready: true,
      paused: false,
      ...outcome,
      ...partialExtras,
      ok: completed,
      partial: !completed && stepsCompleted > 0,
      ...(!completed ? { reason } : {}),
      summary,
      snapshot: rt.getSnapshot(),
    };
  }

  const rawBlock = sanitizeMcText(params.block_type || params.block || params.topic || "", 48)
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, "");
  const maxDistance = params.max_distance ?? 32;
  if (!Number.isInteger(maxDistance) || maxDistance < 1 || maxDistance > 32) {
    return makeReject(rt, "invalid_max_distance", "采集半径应在 1 到 32 格之间");
  }
  const rawCount = params.count === undefined ? 1 : Number(params.count);
  const requestedCount =
    Number.isInteger(rawCount) && rawCount >= 1 ? Math.min(8, rawCount) : 1;

  if (rawBlock) {
    const tierCheck = worldActions.checkHarvestToolTier(bot, rawBlock);
    if (!tierCheck.ok) {
      rt._refreshFromBot();
      rt.activity = rt.paused ? "已暂停" : "原地待命";
      rt._emitSnapshot();
      return {
        ok: false,
        accepted: true,
        bridge_ready: true,
        paused: false,
        reason: "tool_tier_too_low",
        block: rawBlock,
        required_tool: tierCheck.requiredTool,
        best_tool: tierCheck.bestTool,
        summary: `挖掘${rawBlock}需要至少${tierCheck.requiredTool}`,
        snapshot: rt.getSnapshot(),
      };
    }
  }

  const expandedRawTargets = rawBlock
    ? ORE_VARIANT_EXPANSION[rawBlock] || [rawBlock]
    : actionType === "gather"
      ? DEFAULT_GATHER_BLOCKS
      : DEFAULT_MINE_BLOCKS;
  const targets = new Set(expandedRawTargets);
  rt.activity = rawBlock ? `采集:${rawBlock}` : actionType === "gather" ? "采集资源" : "采矿中";
  rt._emitSnapshot();

  const gatherProgress = {
    collectedCount: 0,
    lastBlockName: rawBlock || "block",
    lastCoords: [0, 0, 0],
  };
  const outcome = await rt._runBoundedGoal(actionType, timeoutMs, async (signal) =>
    gatherBlocksInternal(rt, bot, {
      targets,
      rawBlock,
      requestedCount,
      maxDistance,
      signal,
      autoTorchAfterMine: actionType === "mine",
      progress: gatherProgress,
      isMine: actionType === "mine",
    }),
  );

  rt._refreshFromBot();
  restoreActivityAfterGoal(rt, outcome);
  if (rt.connected) rt._emitSnapshot();

  const outcomeCount = outcome?.collected_count ?? 0;
  const collectedCount = Math.max(outcomeCount, gatherProgress.collectedCount);
  const lastBlockName =
    outcomeCount >= gatherProgress.collectedCount
      ? outcome?.block || gatherProgress.lastBlockName || rawBlock || "block"
      : gatherProgress.lastBlockName || rawBlock || "block";
  const lastCoords =
    outcomeCount >= gatherProgress.collectedCount
      ? outcome?.pos || gatherProgress.lastCoords
      : gatherProgress.lastCoords;

  const evidence = {
    block: lastBlockName,
    collected_count: collectedCount,
    requested_count: requestedCount,
    dug_count: gatherProgress.dugCount ?? outcome?.dug_count ?? 0,
    collected_by_block: gatherProgress.collectedByBlock ?? outcome?.collected_by_block ?? {},
    partial: collectedCount > 0 && collectedCount < requestedCount,
  };
  if (outcome?.interrupted) {
    return buildInterruptedGoalResponse(rt, outcome, "采集", evidence);
  }
  if (outcome?.aborted) return makeTimeoutOrCancel(rt, outcome, "采集", evidence);
  if (
    collectedCount === 0 &&
    outcome?.blockedTierInfo &&
    !outcome?.stuck &&
    !outcome?.timedOut &&
    !outcome?.aborted
  ) {
    return {
      ok: false,
      accepted: true,
      bridge_ready: true,
      paused: false,
      reason: "tool_tier_too_low",
      block: outcome.blockedTierInfo.block,
      required_tool: outcome.blockedTierInfo.requiredTool,
      best_tool: outcome.blockedTierInfo.bestTool,
      summary: `挖掘${outcome.blockedTierInfo.block}需要至少${outcome.blockedTierInfo.requiredTool}`,
      snapshot: rt.getSnapshot(),
    };
  }
  if (
    collectedCount === 0 &&
    outcome?.reason === "unsafe_underfoot_block" &&
    !outcome?.stuck &&
    !outcome?.timedOut &&
    !outcome?.aborted
  ) {
    return {
      ok: false,
      accepted: true,
      bridge_ready: true,
      paused: false,
      reason: "unsafe_underfoot_block",
      block: lastBlockName,
      summary: "跳过脚下正下方方块以防坠落",
      snapshot: rt.getSnapshot(),
    };
  }
  if (
    collectedCount === 0 &&
    outcome?.reason === "all_candidates_unreachable" &&
    !outcome?.timedOut &&
    !outcome?.aborted
  ) {
    return {
      ok: false,
      accepted: true,
      bridge_ready: true,
      paused: false,
      reason: "all_candidates_unreachable",
      block: lastBlockName,
      blacklisted_skipped: outcome.blacklisted_skipped ?? 0,
      summary: `附近${lastBlockName}均在不可达黑名单中，建议先探索换个方向`,
      snapshot: rt.getSnapshot(),
    };
  }
  if (outcome?.timedOut && !collectedCount) return makeTimeoutOrCancel(rt, outcome, "采集", evidence);
  if (outcome?.stuck && !collectedCount) {
    return {
      ...evidence,
      ok: false,
      accepted: true,
      bridge_ready: true,
      paused: false,
      reason: "path_stuck",
      summary: "采集寻路卡住",
      snapshot: rt.getSnapshot(),
    };
  }
  if (collectedCount === 0) {
    const reason = outcome?.reason || "block_not_found";
    let failSummary = `附近未找到可采集的${lastBlockName}`;
    if (reason === "dig_failed") {
      failSummary = `挖掘${lastBlockName}失败（可能被遮挡或距离过远）`;
    } else if (reason === "inventory_full") {
      failSummary = `已挖开${lastBlockName}但背包已满无法拾取掉落物`;
    } else if (reason === "drops_uncollected") {
      failSummary = `已挖开${lastBlockName}但掉落物无法走近拾取`;
    } else if (reason === "unsafe_lava_hazard") {
      failSummary = `附近${lastBlockName}紧邻岩浆或坠落方块，已安全跳过`;
    } else if (reason === "protected_player_structure") {
      failSummary = `附近${lastBlockName}属于玩家建筑或未成熟农田，已安全跳过`;
    }
    return {
      ok: false,
      accepted: true,
      bridge_ready: true,
      paused: false,
      reason,
      block: lastBlockName,
      collected_count: 0,
      requested_count: requestedCount,
      ...(outcome?.dug_count ? { dug_count: outcome.dug_count } : {}),
      ...(outcome?.uncollected_count ? { uncollected_count: outcome.uncollected_count } : {}),
      summary: failSummary,
      snapshot: rt.getSnapshot(),
    };
  }

  const timeoutSuffix = outcome?.timedOut ? "(时间上限)" : "";
  const summary =
    collectedCount > 1
      ? `已采集${lastBlockName} x${collectedCount}(${lastCoords.join(",")})${timeoutSuffix}`
      : `已采集${lastBlockName}(${lastCoords.join(",")})${timeoutSuffix}`;
  return {
    ok: true,
    accepted: true,
    bridge_ready: true,
    paused: false,
    summary,
    pos: lastCoords,
    ...evidence,
    snapshot: rt.getSnapshot(),
  };
}
