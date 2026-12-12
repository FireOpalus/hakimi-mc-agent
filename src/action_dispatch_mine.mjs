import { sanitizeMcText } from "./protocol.mjs";
import * as worldActions from "./world_actions.mjs";
import { DEFAULT_GATHER_BLOCKS, DEFAULT_MINE_BLOCKS, vecToTuple } from "./perception.mjs";
import { buildInterruptedGoalResponse, restoreActivityAfterGoal } from "./goal_runner.mjs";
import { executeStructuredMine, gatherBlocksInternal } from "./gathering.mjs";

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

const DEFAULT_MINE_ORE_TARGETS = new Set(
  DEFAULT_MINE_BLOCKS.filter((name) => name !== "stone" && name !== "deepslate"),
);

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
    const direction = mode === "staircase" ? (isAscending ? "up" : "down") : "flat";
    rt.activity =
      mode === "staircase"
        ? isAscending
          ? `阶梯上挖出地表(Y=${effectiveTargetY})`
          : `阶梯下挖(Y=${effectiveTargetY})`
        : "分支采矿";
    rt._emitSnapshot();
    const mineProgress = {
      stepsCompleted: 0,
      blocksDug: 0,
      oresFound: 0,
      currentY: startY,
      direction,
      reachedSurface: false,
    };
    const outcome = await rt._runBoundedGoal("mine", timeoutMs, async (signal) =>
      executeStructuredMine(rt, bot, { mode, targetY, maxSteps, signal, progress: mineProgress }),
    );
    rt._refreshFromBot();
    restoreActivityAfterGoal(rt, outcome);
    if (rt.connected) rt._emitSnapshot();
    const curPos = vecToTuple(bot.entity?.position);
    const curY = curPos ? Math.floor(curPos[1]) : mineProgress.currentY;
    const stepsCompleted = Math.max(outcome?.steps_completed ?? 0, mineProgress.stepsCompleted);
    const collectedCount = Math.max(outcome?.collected_count ?? 0, mineProgress.blocksDug);
    const oresFound = Math.max(outcome?.ores_found ?? 0, mineProgress.oresFound);
    const reachedSurface = Boolean(outcome?.reached_surface || mineProgress.reachedSurface);
    const finalDirection = outcome?.direction || mineProgress.direction || direction;
    const partialExtras = {
      mode,
      direction: finalDirection,
      reached_surface: reachedSurface,
      steps_completed: stepsCompleted,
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
    if (outcome?.timedOut && (stepsCompleted > 0 || collectedCount > 0)) {
      const modeLabel =
        mode === "staircase" ? (isAscending ? "阶梯上挖" : "阶梯下挖") : "分支采矿";
      const summary = `${modeLabel}已推进${stepsCompleted}步(Y=${curY} 挖矿${collectedCount}格)(时间上限)`;
      rt._emitMilestone("mc_goal_completed", "normal", {
        action_type: "mine",
        mode,
        direction: finalDirection,
        summary,
        collected_count: collectedCount,
      });
      return {
        ok: true,
        accepted: true,
        bridge_ready: true,
        paused: false,
        partial: !reachedSurface,
        reached_target_y:
          mode === "staircase"
            ? isAscending
              ? curY >= effectiveTargetY || reachedSurface
              : curY <= effectiveTargetY
            : false,
        ...partialExtras,
        summary,
        snapshot: rt.getSnapshot(),
      };
    }
    if (outcome?.timedOut || outcome?.aborted) {
      return makeTimeoutOrCancel(rt, outcome, "采矿", partialExtras);
    }
    const modeLabel =
      mode === "staircase" ? (isAscending ? "阶梯上挖" : "阶梯下挖") : "分支采矿";
    const summary = outcome?.ok
      ? isAscending && outcome?.reached_surface
        ? `阶梯上挖已脱困回到地表(推进${outcome.steps_completed}步, Y=${outcome.current_y})`
        : `${modeLabel}推进${outcome.steps_completed}步(Y=${outcome.current_y} 挖矿${outcome.collected_count}格)`
      : `结构化采矿受阻:${outcome?.reason || "mine_failed"}`;
    if (outcome?.ok) {
      rt._emitMilestone("mc_goal_completed", "normal", {
        action_type: "mine",
        mode,
        direction: finalDirection,
        reached_surface: reachedSurface,
        summary,
        collected_count: outcome.collected_count,
      });
    }
    return {
      ok: Boolean(outcome?.ok),
      accepted: true,
      bridge_ready: true,
      paused: false,
      ...outcome,
      summary,
      snapshot: rt.getSnapshot(),
    };
  }

  const rawBlock = sanitizeMcText(params.block_type || params.block || params.topic || "", 48)
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, "");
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

  const findCount = Math.max(8, requestedCount * 3);
  let initialPositions = [];
  if (typeof bot.findBlocks === "function") {
    if (!rawBlock && actionType === "mine") {
      // Ore-first scan when mining generically so nearby stone/deepslate never starves visible iron/coal ores.
      const orePositions =
        bot.findBlocks({
          matching: (b) => Boolean(b && DEFAULT_MINE_ORE_TARGETS.has(b.name)),
          point: bot.entity?.position,
          maxDistance: 32,
          count: findCount,
        }) || [];
      if (orePositions.length > 0) {
        initialPositions = orePositions;
      }
    }
    if (initialPositions.length === 0) {
      initialPositions =
        bot.findBlocks({
          matching: (b) => Boolean(b && targets.has(b.name)),
          point: bot.entity?.position,
          maxDistance: 32,
          count: findCount,
        }) || [];
    }
  }
  if (initialPositions.length === 0) {
    rt._refreshFromBot();
    rt.activity = rt.paused ? "已暂停" : "原地待命";
    rt._emitSnapshot();
    return {
      ok: false,
      accepted: true,
      bridge_ready: true,
      paused: false,
      reason: "block_not_found",
      summary: `附近未找到${rawBlock || "目标方块"}`,
      snapshot: rt.getSnapshot(),
    };
  }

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
      signal,
      autoTorchAfterMine: actionType === "mine",
      initialPositions,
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

  if (outcome?.interrupted) {
    return buildInterruptedGoalResponse(rt, outcome, "采集", {
      block: lastBlockName,
      collected_count: collectedCount,
      requested_count: requestedCount,
      partial: collectedCount > 0,
    });
  }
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
  if ((outcome?.stuck || outcome?.timedOut || outcome?.aborted) && collectedCount === 0) {
    return {
      ok: false,
      accepted: true,
      bridge_ready: true,
      paused: false,
      reason: outcome.stuck
        ? "path_stuck"
        : outcome.timedOut
          ? "mc_goal_timeout"
          : "mc_goal_cancelled",
      summary: outcome.stuck ? "采集寻路卡住" : outcome.timedOut ? "采集超时" : "采集已取消",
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
  rt._emitMilestone("mc_goal_completed", "normal", {
    action_type: actionType,
    summary,
    block: lastBlockName,
    collected_count: collectedCount,
  });
  return {
    ok: true,
    accepted: true,
    bridge_ready: true,
    paused: false,
    summary,
    block: lastBlockName,
    pos: lastCoords,
    collected_count: collectedCount,
    requested_count: requestedCount,
    partial: collectedCount < requestedCount,
    snapshot: rt.getSnapshot(),
  };
}
