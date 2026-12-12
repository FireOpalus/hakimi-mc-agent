import {
  ALLOWED_GOAL_ACTIONS,
  ProtocolError,
  hasForbiddenTargetOverride,
  normalizeGoalParams,
  normalizePlayerId,
  sanitizeMcText,
} from "./protocol.mjs";
import { executeDropJunkAction, parseDropJunkParams } from "./survival.mjs";
import { executeCraftAction, isCrampedEnclosedSpace, parseCraftParams } from "./crafting.mjs";
import { executeSmeltAction, parseSmeltParams } from "./smelting.mjs";
import { executeAcquireAction, parseAcquireParams } from "./acquire.mjs";
import * as worldActions from "./world_actions.mjs";
import * as combat from "./combat.mjs";
import {
  DEFAULT_GATHER_BLOCKS,
  DEFAULT_MINE_BLOCKS,
  checkColumnDryness,
  scanRareBlocks,
  scanSigns,
  vecToTuple,
} from "./perception.mjs";
import { executeEvadeModeSwitch, lookAtEntity } from "./defense.mjs";
import {
  clearReconnectTimer,
  connectBot,
  deleteOwnPlacedPos,
  teardownBot,
  tryEmitPlayerSpotted,
} from "./lifecycle.mjs";
import {
  buildInterruptedGoalResponse,
  restoreActivityAfterGoal,
} from "./goal_runner.mjs";
import {
  collectNearbyDrops,
  executeStructuredMine,
  gatherBlocksInternal,
} from "./gathering.mjs";
import {
  executeExploreAction,
  executeFollowAction,
  executeGotoAction,
} from "./travel.mjs";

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

function extractBuildTopic(params) {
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

function makeReject(rt, reason, summary, extra = {}) {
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

function makeTimeoutOrCancel(rt, outcome, label, extra = {}) {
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

function recordPlacedPositionsFromOutcome(rt, outcome) {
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

async function handleMineOrGather(rt, bot, actionType, params, timeoutMs) {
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

async function handleLookSignsOrObserve(rt, bot, actionType) {
  rt.activity = actionType === "look_signs" ? "查看告示牌" : "观察周围";
  const signs = scanSigns(rt, bot, 24);
  const rare = scanRareBlocks(rt, bot, 24);
  rt._refreshFromBot();
  for (const p of Object.values(bot.players || {})) {
    if (p?.entity && p.username && p.username !== bot.username) {
      tryEmitPlayerSpotted(
        rt,
        sanitizeMcText(p.username, 24),
        vecToTuple(p.entity.position),
      );
    }
  }
  rt.activity = rt.paused ? "已暂停" : "原地待命";
  rt._emitSnapshot();
  const summary =
    signs.length > 0
      ? `查看${signs.length}块告示牌: ${signs[0].slice(0, 40)}`
      : `观察周围 发现实体${rt.nearbyEntities.length}个 稀有矿${rare.length}处`;
  return {
    ok: true,
    accepted: true,
    bridge_ready: true,
    paused: false,
    summary,
    signs,
    rare_blocks: rare,
    snapshot: rt.getSnapshot(),
  };
}

async function handleChat(rt, bot, params) {
  if (!rt.config.mcAllowChat) {
    return makeReject(rt, "mc_chat_disabled", "MC公屏聊天未开启");
  }
  const rawText = String(params.message ?? params.text ?? params.topic ?? "");
  if (rawText.trim().startsWith("/")) {
    return makeReject(rt, "mc_command_forbidden", "禁止在公屏发送斜杠指令");
  }
  const cleanMsg = sanitizeMcText(rawText, 120);
  if (!cleanMsg) {
    return makeReject(rt, "empty_chat_message", "公屏消息为空");
  }
  if (cleanMsg.startsWith("/")) {
    return makeReject(rt, "mc_command_forbidden", "禁止在公屏发送斜杠指令");
  }
  const nowMs = rt.nowFn();
  if (rt.chatCooldownMs > 0 && nowMs - rt._lastChatAtMs < rt.chatCooldownMs) {
    return makeReject(rt, "mc_chat_rate_limited", "公屏发言冷却中");
  }
  if (typeof bot.chat !== "function") {
    return makeReject(rt, "mc_chat_unavailable", "当前连接不支持公屏发言");
  }
  bot.chat(cleanMsg);
  rt._lastChatAtMs = nowMs;
  rt._refreshFromBot();
  rt.activity = rt.paused ? "已暂停" : "原地待命";
  rt._emitSnapshot();
  return {
    ok: true,
    accepted: true,
    bridge_ready: true,
    paused: false,
    summary: "公屏发言: " + cleanMsg.slice(0, 40),
    message: cleanMsg,
    snapshot: rt.getSnapshot(),
  };
}

async function handleCraft(rt, bot, params, timeoutMs) {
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
    rt._emitMilestone("mc_goal_completed", "normal", {
      action_type: "craft",
      summary: outcome.summary,
      item_name: outcome.item_name,
      crafted_count: outcome.crafted_count,
    });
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

async function handleSmelt(rt, bot, params, timeoutMs) {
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
    if (mode !== "status") {
      rt._emitMilestone("mc_goal_completed", "normal", {
        action_type: "smelt",
        summary: outcome.summary,
        item_name: outcome.item_name,
        output_item: outcome.output_item,
        smelted_count: outcome.smelted_count,
      });
    }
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

async function handleAcquire(rt, bot, params, timeoutMs) {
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
  const outcome = await rt._runBoundedGoal("acquire", acquireTimeoutMs, async (signal) =>
    executeAcquireAction(bot, params, {
      gatherBlocksFn: (blockNames, count, sig) =>
        gatherBlocksInternal(rt, bot, {
          targets: new Set(blockNames),
          rawBlock: blockNames[0] || "",
          requestedCount: count,
          signal: sig,
          autoTorchAfterMine: blockNames.some((n) => n.endsWith("_ore") || n === "stone" || n === "deepslate"),
          isMine: blockNames.some((n) => n.endsWith("_ore") || n === "stone" || n === "deepslate" || n === "obsidian"),
        }),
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
  if (outcome?.interrupted) {
    return buildInterruptedGoalResponse(rt, outcome, "自动筹料", {
      item_name: outcome?.item_name ?? parsed.itemName,
      requested_count: outcome?.requested_count ?? parsed.count,
      acquired_count: outcome?.acquired_count ?? 0,
      owned_count: outcome?.owned_count ?? 0,
      partial: Boolean(outcome?.partial),
      steps_completed: Array.isArray(outcome?.steps_completed) ? outcome.steps_completed : [],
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
    return makeTimeoutOrCancel(rt, outcome, "自动筹料", {
      item_name: parsed.itemName,
      requested_count: parsed.count,
      acquired_count: 0,
      steps_completed: [],
    });
  }
  if (outcome?.ok) {
    if (!outcome.already_owned) {
      rt._emitMilestone("mc_goal_completed", "normal", {
        action_type: "acquire",
        summary: outcome.summary,
        item_name: outcome.item_name,
        acquired_count: outcome.acquired_count,
      });
    }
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

async function handleGuard(rt, bot, params) {
  const rawTarget =
    params.target_player !== undefined
      ? params.target_player
      : params.player !== undefined
        ? params.player
        : "";
  const trimmedTarget = typeof rawTarget === "string" ? rawTarget.trim() : "";
  let resolvedTarget = "";
  if (trimmedTarget) {
    const cleanTarget = normalizePlayerId(trimmedTarget);
    if (
      !cleanTarget ||
      rt.config.mcAllowedPlayers.size === 0 ||
      !rt.config.mcAllowedPlayers.has(cleanTarget.toLowerCase())
    ) {
      return makeReject(rt, "player_not_allowed", "目标玩家不在允许列表");
    }
    const matchedOnline = Object.values(bot.players || {}).find(
      (p) =>
        p &&
        typeof p.username === "string" &&
        p.username.toLowerCase() === cleanTarget.toLowerCase(),
    );
    const matchedAllowed = rt.config.mcAllowedPlayerList.find(
      (u) => u.toLowerCase() === cleanTarget.toLowerCase(),
    );
    resolvedTarget = normalizePlayerId(matchedOnline?.username || matchedAllowed || cleanTarget);
  }

  rt.combatMode = "guard";
  rt.guardTarget = resolvedTarget;
  rt._stayPut = false;
  if (!rt._companionTimer) {
    rt._startCompanionLoop();
  }
  rt._refreshFromBot();
  const effectiveTarget = rt._resolveGuardTargetName();
  rt.activity = effectiveTarget ? `护卫:${effectiveTarget}` : "护卫警戒";
  rt._emitSnapshot();
  return {
    ok: true,
    accepted: true,
    bridge_ready: true,
    paused: false,
    combat_mode: "guard",
    guard_target: effectiveTarget,
    summary: effectiveTarget ? `已切换护卫模式(守护${effectiveTarget})` : "已切换护卫模式",
    snapshot: rt.getSnapshot(),
  };
}

async function handleAttack(rt, bot, params, timeoutMs) {
  const targetMob = params.target_mob || "";
  rt.activity = targetMob ? `迎击:${targetMob}` : "清除周边敌怪";
  rt._emitSnapshot();
  const outcome = await rt._runBoundedGoal("attack", timeoutMs, async (signal) =>
    combat.executeAttackAction(bot, {
      targetMob,
      maxCount: params.count ?? 1,
      maxDistance: params.max_distance ?? 16,
      gotoGoal: (goal, sig, navOpts) =>
        rt._gotoGoal(goal, sig, navOpts || { profile: "combat_nodig", escalate: false }),
      collectDrops: (b, c, sig) => collectNearbyDrops(rt, b, c, sig),
      isCancelled: () => Boolean(signal?.aborted),
      signal,
      nowFn: () => rt.nowFn(),
      combatState: rt._combatState,
      lookAtEntityFn: (b, e) => lookAtEntity(rt, b, e),
      checkColumnDryness: (x, z, y) => checkColumnDryness(bot, x, z, y),
      autoEquip: rt.config.mcAutoEquip !== false,
    }),
  );
  rt._refreshFromBot();
  restoreActivityAfterGoal(rt, outcome);
  if (rt.connected) rt._emitSnapshot();
  if (outcome?.interrupted) {
    return buildInterruptedGoalResponse(rt, outcome, "迎击");
  }
  if (outcome?.timedOut || outcome?.aborted) {
    return makeTimeoutOrCancel(rt, outcome, "迎击");
  }
  const killedCount = outcome?.killed_count ?? outcome?.killed ?? 0;
  if (outcome?.ok) {
    rt._emitMilestone("mc_goal_completed", "normal", {
      action_type: "attack",
      summary: outcome.summary || `已击败${outcome.target_mob || targetMob || "敌怪"}`,
      target_mob: outcome.target_mob || targetMob,
      killed_count: killedCount || 1,
    });
  }
  return {
    ok: Boolean(outcome?.ok),
    accepted: outcome?.accepted !== false,
    bridge_ready: true,
    paused: false,
    ...outcome,
    killed_count: killedCount,
    snapshot: rt.getSnapshot(),
  };
}

async function handleFarm(rt, bot, params, timeoutMs) {
  if (typeof worldActions.executeFarmAction !== "function") {
    return makeReject(rt, "farm_unavailable", "当前版本尚未启用农耕动作");
  }
  const parsed = worldActions.parseFarmParams(params);
  if (parsed.error) return makeReject(rt, parsed.error, `农耕参数无效:${parsed.error}`);
  rt.activity = `农耕:${parsed.mode || "auto"}`;
  rt._emitSnapshot();
  const outcome = await rt._runBoundedGoal("farm", timeoutMs, async (signal) =>
    worldActions.executeFarmAction(bot, params, {
      signal,
      gotoGoal: (goal, sig) => rt._gotoGoal(goal, sig),
      collectDrops: (b, c, sig) => collectNearbyDrops(rt, b, c, sig),
      nowFn: () => rt.nowFn(),
      autoEquip: rt.config.mcAutoEquip !== false,
      ownPlacedPositions: rt._ownPlacedPositions,
    }),
  );
  rt._refreshFromBot();
  restoreActivityAfterGoal(rt, outcome);
  if (rt.connected) rt._emitSnapshot();
  if (outcome?.interrupted) {
    return buildInterruptedGoalResponse(rt, outcome, "农耕");
  }
  if (outcome?.timedOut || outcome?.aborted) {
    return makeTimeoutOrCancel(rt, outcome, "农耕");
  }
  if (outcome?.ok) {
    rt._emitMilestone("mc_goal_completed", "normal", {
      action_type: "farm",
      mode: outcome.mode || parsed.mode,
      summary: outcome.summary,
    });
  }
  return {
    ok: Boolean(outcome?.ok),
    accepted: outcome?.accepted !== false,
    bridge_ready: true,
    paused: false,
    ...outcome,
    snapshot: rt.getSnapshot(),
  };
}

async function handleInteract(rt, bot, params, timeoutMs) {
  if (typeof worldActions.executeInteractAction !== "function") {
    return makeReject(rt, "interact_unavailable", "当前版本尚未启用世界交互动作");
  }
  const parsed = worldActions.parseInteractParams(params);
  if (parsed.error) return makeReject(rt, parsed.error, `交互参数无效:${parsed.error}`);
  rt.activity = `世界交互:${parsed.mode}`;
  rt._emitSnapshot();
  const outcome = await rt._runBoundedGoal("interact", timeoutMs, async (signal) =>
    worldActions.executeInteractAction(bot, params, {
      signal,
      gotoGoal: (goal, sig) => rt._gotoGoal(goal, sig),
      collectDrops: (b, c, sig) => collectNearbyDrops(rt, b, c, sig),
      dimension: rt.dimension,
      nowFn: () => rt.nowFn(),
      autoEquip: rt.config.mcAutoEquip !== false,
      ownPlacedPositions: rt._ownPlacedPositions,
    }),
  );
  if (outcome?.placed_pos) {
    rt._recordOwnPlacedPos(outcome.placed_pos);
  }
  recordPlacedPositionsFromOutcome(rt, outcome);
  if (outcome?.ok) {
    if (outcome?.reclaimed_pos) deleteOwnPlacedPos(rt, outcome.reclaimed_pos);
    if (outcome?.bed_head_pos) deleteOwnPlacedPos(rt, outcome.bed_head_pos);
    if (Array.isArray(outcome?.reclaimed_positions)) {
      for (const pos of outcome.reclaimed_positions) {
        deleteOwnPlacedPos(rt, pos);
      }
    }
  }
  rt._refreshFromBot();
  restoreActivityAfterGoal(rt, outcome);
  if (rt.connected) rt._emitSnapshot();
  if (outcome?.interrupted) {
    return buildInterruptedGoalResponse(rt, outcome, "世界交互");
  }
  if (outcome?.timedOut || outcome?.aborted) {
    return makeTimeoutOrCancel(rt, outcome, "世界交互");
  }
  if (outcome?.ok) {
    rt._emitMilestone("mc_goal_completed", "normal", {
      action_type: "interact",
      mode: outcome.mode || parsed.mode,
      summary: outcome.summary,
    });
  }
  return {
    ok: Boolean(outcome?.ok),
    accepted: outcome?.accepted !== false,
    bridge_ready: true,
    paused: false,
    ...outcome,
    snapshot: rt.getSnapshot(),
  };
}

async function handleWorldWrappedAction(rt, bot, actionType, params, timeoutMs) {
  if (actionType === "hunt") {
    const parsed = worldActions.parseHuntParams(params);
    if (parsed.error) return makeReject(rt, parsed.error, `狩猎参数无效:${parsed.error}`);
    rt.activity = parsed.targetMob ? `狩猎:${parsed.targetMob}` : "狩猎觅食";
    rt._emitSnapshot();
    const outcome = await rt._runBoundedGoal("hunt", timeoutMs, async (signal) =>
      worldActions.executeHuntAction(bot, params, {
        signal,
        gotoGoal: (goal, sig) => rt._gotoGoal(goal, sig),
        collectDrops: (b, c, sig, opts) => collectNearbyDrops(rt, b, c, sig, opts),
        attackCooldownOverrideMs: rt.huntAttackCooldownMs,
        combatState: rt._combatState,
        nowFn: () => rt.nowFn(),
      }),
    );
    rt._refreshFromBot();
    restoreActivityAfterGoal(rt, outcome);
    if (rt.connected) rt._emitSnapshot();
    if (outcome?.interrupted) return buildInterruptedGoalResponse(rt, outcome, "狩猎");
    if (outcome?.timedOut || outcome?.aborted) return makeTimeoutOrCancel(rt, outcome, "狩猎");
    if (outcome?.ok) {
      rt._emitMilestone("mc_goal_completed", "normal", {
        action_type: "hunt",
        summary: outcome.summary,
        target_mob: outcome.target_mob,
        hunted_count: outcome.hunted_count,
      });
    }
    return { ok: Boolean(outcome?.ok), accepted: true, bridge_ready: true, paused: false, ...outcome, snapshot: rt.getSnapshot() };
  }

  if (actionType === "sleep") {
    rt.activity = "找床睡觉";
    rt._emitSnapshot();
    const outcome = await rt._runBoundedGoal("sleep", timeoutMs, async (signal) =>
      worldActions.executeSleepAction(bot, params, {
        signal,
        gotoGoal: (goal, sig) => rt._gotoGoal(goal, sig),
        dimension: rt.dimension,
        isUnreachableFn: (pos) => rt._unreachableBlocks.has(pos, rt.nowFn()),
        markUnreachableFn: (pos) => rt._unreachableBlocks.mark(pos, { nowMs: rt.nowFn() }),
        onPlacedPos: (p) => rt._recordOwnPlacedPos(p),
        onPlacedStation: (p) => rt._recordOwnPlacedPos(p),
        onReclaimedPos: (p) => deleteOwnPlacedPos(rt, p),
        inShelter: Boolean(rt._shelterState.active),
        collectDrops: (b, c, sig, opts) =>
          collectNearbyDrops(rt, b, c, sig, { maxAttempts: 2, ...(opts || {}) }),
        combatState: rt._combatState,
        nowFn: () => rt.nowFn(),
      }),
    );
    if (!outcome?.bed_reclaimed) {
      recordPlacedPositionsFromOutcome(rt, outcome);
    }
    rt._refreshFromBot();
    restoreActivityAfterGoal(rt, outcome);
    if (rt.connected) rt._emitSnapshot();
    if (outcome?.interrupted) return buildInterruptedGoalResponse(rt, outcome, "睡觉");
    if (outcome?.timedOut || outcome?.aborted) return makeTimeoutOrCancel(rt, outcome, "睡觉");
    if (outcome?.ok) {
      rt._emitMilestone("mc_goal_completed", "normal", {
        action_type: "sleep",
        summary: outcome.summary,
        bed_pos: outcome.bed_pos,
      });
    }
    return { ok: Boolean(outcome?.ok), accepted: true, bridge_ready: true, paused: false, ...outcome, snapshot: rt.getSnapshot() };
  }

  if (actionType === "chest") {
    const parsed = worldActions.parseChestParams(params);
    if (parsed.error) return makeReject(rt, parsed.error, `箱子参数无效:${parsed.error}`);
    rt.activity = parsed.mode === "withdraw" ? "箱子取物" : parsed.mode === "inspect" ? "查看箱子" : "箱子存物";
    rt._emitSnapshot();
    const outcome = await rt._runBoundedGoal("chest", timeoutMs, async (signal) =>
      worldActions.executeChestAction(bot, params, {
        signal,
        gotoGoal: (goal, sig) => rt._gotoGoal(goal, sig),
        inShelter: Boolean(rt._shelterState.active),
        isUnreachableFn: (pos) => rt._unreachableBlocks.has(pos, rt.nowFn()),
        markUnreachableFn: (pos) => rt._unreachableBlocks.mark(pos, { nowMs: rt.nowFn() }),
        onPlacedPos: (p) => rt._recordOwnPlacedPos(p),
        onPlacedStation: (p) => rt._recordOwnPlacedPos(p),
      }),
    );
    recordPlacedPositionsFromOutcome(rt, outcome);
    rt._refreshFromBot();
    restoreActivityAfterGoal(rt, outcome);
    if (rt.connected) rt._emitSnapshot();
    if (outcome?.interrupted) return buildInterruptedGoalResponse(rt, outcome, "箱子交互");
    if (outcome?.timedOut || outcome?.aborted) return makeTimeoutOrCancel(rt, outcome, "箱子交互");
    return { ok: Boolean(outcome?.ok), accepted: true, bridge_ready: true, paused: false, ...outcome, snapshot: rt.getSnapshot() };
  }

  if (actionType === "place") {
    const parsed = worldActions.parsePlaceParams(params);
    if (parsed.error) return makeReject(rt, parsed.error, `放置参数无效:${parsed.error}`);
    rt.activity = `放置:${parsed.itemName}`;
    rt._emitSnapshot();
    const outcome = await rt._runBoundedGoal("place", timeoutMs, async (signal) =>
      worldActions.executePlaceAction(bot, params, {
        signal,
        gotoGoal: (goal, sig) => rt._gotoGoal(goal, sig),
        ownPlacedPositions: rt._ownPlacedPositions,
        onPlacedPos: (p) => rt._recordOwnPlacedPos(p),
        onPlacedStation: (p) => rt._recordOwnPlacedPos(p),
      }),
    );
    if (outcome?.ok) {
      if (outcome?.placed_pos) rt._recordOwnPlacedPos(outcome.placed_pos);
      if (outcome?.bed_head_pos) rt._recordOwnPlacedPos(outcome.bed_head_pos);
    }
    recordPlacedPositionsFromOutcome(rt, outcome);
    rt._refreshFromBot();
    restoreActivityAfterGoal(rt, outcome);
    if (rt.connected) rt._emitSnapshot();
    if (outcome?.interrupted) return buildInterruptedGoalResponse(rt, outcome, "放置");
    if (outcome?.timedOut || outcome?.aborted) return makeTimeoutOrCancel(rt, outcome, "放置");
    if (outcome?.ok) {
      rt._emitMilestone("mc_goal_completed", "normal", {
        action_type: "place",
        item_name: outcome.item_name,
        placed_pos: outcome.placed_pos,
        summary: outcome.summary,
      });
    }
    const fallbackStationPos =
      !outcome?.station_pos && Array.isArray(outcome?.placed_pos) && outcome.placed_pos.length >= 3
        ? { x: outcome.placed_pos[0], y: outcome.placed_pos[1], z: outcome.placed_pos[2] }
        : null;
    return {
      ok: Boolean(outcome?.ok),
      accepted: true,
      bridge_ready: true,
      paused: false,
      ...outcome,
      ...(fallbackStationPos ? { station_pos: fallbackStationPos } : {}),
      snapshot: rt.getSnapshot(),
    };
  }

  if (actionType === "give") {
    const parsed = worldActions.parseGiveParams(params);
    if (parsed.error) return makeReject(rt, parsed.error, `递物参数无效:${parsed.error}`);
    rt.activity = `递物:${parsed.targetPlayer}`;
    rt._emitSnapshot();
    const outcome = await rt._runBoundedGoal("give", timeoutMs, async (signal) =>
      worldActions.executeGiveAction(bot, params, {
        signal,
        gotoGoal: (goal, sig) => rt._gotoGoal(goal, sig),
        allowedPlayers: rt.config.mcAllowedPlayers,
      }),
    );
    rt._refreshFromBot();
    restoreActivityAfterGoal(rt, outcome);
    if (rt.connected) rt._emitSnapshot();
    if (outcome?.interrupted) return buildInterruptedGoalResponse(rt, outcome, "递物");
    if (outcome?.timedOut || outcome?.aborted) return makeTimeoutOrCancel(rt, outcome, "递物");
    if (outcome?.ok) {
      rt._emitMilestone("mc_goal_completed", "normal", {
        action_type: "give",
        target_player: outcome.target_player,
        item_name: outcome.item_name,
        given_count: outcome.given_count,
        summary: outcome.summary,
      });
    }
    return { ok: Boolean(outcome?.ok), accepted: true, bridge_ready: true, paused: false, ...outcome, snapshot: rt.getSnapshot() };
  }

  if (actionType === "shelter") {
    const parsed = worldActions.parseShelterParams(params);
    if (parsed.error) return makeReject(rt, parsed.error, `掩体参数无效:${parsed.error}`);
    rt.activity = parsed.mode === "exit" ? "离开掩体" : "挖建夜间掩体";
    rt._emitSnapshot();
    const shelterGotoOpts =
      parsed.mode === "exit"
        ? { allowRockEscape: false, profileOpts: { thinkTimeout: 1_200, searchRadius: 20 } }
        : { escalate: false, profileOpts: { thinkTimeout: 1_000, searchRadius: 16 } };
    const outcome = await rt._runBoundedGoal("shelter", timeoutMs, async (signal) =>
      worldActions.executeShelterAction(bot, params, {
        signal,
        shelterState: rt._shelterState,
        timeOfDay: rt.timeOfDay,
        gotoGoal: (goal, sig) => rt._gotoGoal(goal, sig, shelterGotoOpts),
        autoEquip: rt.config.mcAutoEquip !== false,
        ownPlacedPositions: rt._ownPlacedPositions,
        onPlacedPos: (p) => rt._recordOwnPlacedPos(p),
      }),
    );
    recordPlacedPositionsFromOutcome(rt, outcome);
    rt._refreshFromBot();
    rt.activity = rt.paused
      ? "已暂停"
      : rt._shelterState.active
        ? "掩体避险"
        : rt.connected
          ? "原地待命"
          : "待机";
    if (rt.connected) rt._emitSnapshot();
    if (outcome?.timedOut || outcome?.aborted) return makeTimeoutOrCancel(rt, outcome, "掩体操作");
    return { ok: Boolean(outcome?.ok), accepted: true, bridge_ready: true, paused: false, ...outcome, snapshot: rt.getSnapshot() };
  }

  if (actionType === "drop_junk") {
    const parsed = parseDropJunkParams(params);
    if (parsed.error) {
      const snap = rt.getSnapshot();
      return makeReject(rt, parsed.error, "清理杂物参数无效", {
        tossed_count: 0,
        tossed_items: [],
        free_slots: snap.free_slots,
      });
    }
    rt.activity = "清理背包杂物";
    rt._emitSnapshot();
    const dropTimeoutMs = Math.min(12_000, timeoutMs);
    const outcome = await rt._runBoundedGoal("drop_junk", dropTimeoutMs, async (signal) => {
      const cramped = isCrampedEnclosedSpace(bot, { inShelter: Boolean(rt._shelterState.active) });
      return executeDropJunkAction(bot, params, {
        signal,
        inShelter: Boolean(rt._shelterState.active),
        isCramped: cramped,
        tossDelayMs: rt.dropJunkTossDelayMs,
      });
    });
    rt._refreshFromBot();
    restoreActivityAfterGoal(rt, outcome);
    const snap = rt.getSnapshot();
    if (rt.connected) rt._emitSnapshot();
    if (outcome?.interrupted) {
      return buildInterruptedGoalResponse(rt, outcome, "清理杂物", {
        tossed_count: outcome?.tossed_count ?? 0,
        tossed_items: Array.isArray(outcome?.tossed_items) ? outcome.tossed_items : [],
        free_slots: snap.free_slots,
      });
    }
    if (outcome?.timedOut || outcome?.aborted) {
      return makeTimeoutOrCancel(rt, outcome, "清理杂物", {
        tossed_count: outcome?.tossed_count ?? 0,
        tossed_items: Array.isArray(outcome?.tossed_items) ? outcome.tossed_items : [],
        free_slots: snap.free_slots,
      });
    }
    if (outcome?.ok) {
      rt._lastAutoDropJunkAtMs = rt.nowFn();
      rt._emitMilestone("mc_goal_completed", "normal", {
        action_type: "drop_junk",
        tossed_count: outcome.tossed_count,
        tossed_items: outcome.tossed_items,
        free_slots: snap.free_slots,
        summary: outcome.summary,
      });
    }
    return {
      ok: Boolean(outcome?.ok),
      accepted: outcome?.accepted ?? true,
      bridge_ready: true,
      paused: false,
      ...(outcome?.reason ? { reason: outcome.reason } : {}),
      tossed_count: outcome?.tossed_count ?? 0,
      tossed_items: Array.isArray(outcome?.tossed_items) ? outcome.tossed_items : [],
      free_slots: snap.free_slots,
      summary: outcome?.summary || "背包里没有可安全清理的多余杂物",
      snapshot: snap,
    };
  }

  throw new ProtocolError("unsupported_mc_action");
}

const IN_GAME_HANDLERS = {
  goto: (rt, bot, params, timeoutMs) => executeGotoAction(rt, bot, params, timeoutMs),
  explore: (rt, bot, _params, timeoutMs) => executeExploreAction(rt, bot, timeoutMs),
  mine: (rt, bot, params, timeoutMs) => handleMineOrGather(rt, bot, "mine", params, timeoutMs),
  gather: (rt, bot, params, timeoutMs) => handleMineOrGather(rt, bot, "gather", params, timeoutMs),
  follow: (rt, bot, params, timeoutMs) => executeFollowAction(rt, bot, params, timeoutMs),
  look_signs: (rt, bot) => handleLookSignsOrObserve(rt, bot, "look_signs"),
  observe: (rt, bot) => handleLookSignsOrObserve(rt, bot, "observe"),
  chat: (rt, bot, params) => handleChat(rt, bot, params),
  craft: (rt, bot, params, timeoutMs) => handleCraft(rt, bot, params, timeoutMs),
  smelt: (rt, bot, params, timeoutMs) => handleSmelt(rt, bot, params, timeoutMs),
  acquire: (rt, bot, params, timeoutMs) => handleAcquire(rt, bot, params, timeoutMs),
  guard: (rt, bot, params) => handleGuard(rt, bot, params),
  evade: (rt, bot) => executeEvadeModeSwitch(rt, bot),
  attack: (rt, bot, params, timeoutMs) => handleAttack(rt, bot, params, timeoutMs),
  farm: (rt, bot, params, timeoutMs) => handleFarm(rt, bot, params, timeoutMs),
  interact: (rt, bot, params, timeoutMs) => handleInteract(rt, bot, params, timeoutMs),
  hunt: (rt, bot, params, timeoutMs) => handleWorldWrappedAction(rt, bot, "hunt", params, timeoutMs),
  sleep: (rt, bot, params, timeoutMs) => handleWorldWrappedAction(rt, bot, "sleep", params, timeoutMs),
  chest: (rt, bot, params, timeoutMs) => handleWorldWrappedAction(rt, bot, "chest", params, timeoutMs),
  place: (rt, bot, params, timeoutMs) => handleWorldWrappedAction(rt, bot, "place", params, timeoutMs),
  give: (rt, bot, params, timeoutMs) => handleWorldWrappedAction(rt, bot, "give", params, timeoutMs),
  shelter: (rt, bot, params, timeoutMs) => handleWorldWrappedAction(rt, bot, "shelter", params, timeoutMs),
  drop_junk: (rt, bot, params, timeoutMs) => handleWorldWrappedAction(rt, bot, "drop_junk", params, timeoutMs),
};

export async function handleRpc(rt, action, params) {
  const safeParams = params ?? {};
  if (typeof safeParams !== "object" || Array.isArray(safeParams)) {
    throw new ProtocolError("invalid_params");
  }

  if (action === "mc.status") {
    rt._refreshFromBot();
    return rt.getStatusData();
  }
  if (action === "mc.pause") {
    return await rt.pause();
  }
  if (action === "mc.resume") {
    return await rt.resume();
  }
  if (action === "mc.dispatch_goal") {
    return await dispatchGoal(rt, safeParams);
  }
  throw new ProtocolError("unsupported_rpc_action");
}

export async function dispatchGoal(rt, params) {
  if (hasForbiddenTargetOverride(params)) {
    throw new ProtocolError("mc_target_override_forbidden");
  }

  const rawAction = params.action_type ?? params.goal ?? "status";
  const actionType = typeof rawAction === "string" ? rawAction.trim().toLowerCase() : "";
  if (!ALLOWED_GOAL_ACTIONS.has(actionType)) {
    throw new ProtocolError("unsupported_mc_action");
  }

  if (
    rt.paused &&
    actionType !== "status" &&
    actionType !== "stop" &&
    actionType !== "idle" &&
    actionType !== "disconnect"
  ) {
    return {
      ok: false,
      accepted: false,
      bridge_ready: true,
      paused: true,
      reason: "mc_paused",
      summary: "MC躯干已暂停",
      snapshot: rt.getSnapshot(),
    };
  }

  if (actionType === "status") {
    rt._refreshFromBot();
    return { ok: true, accepted: true, ...rt.getStatusData() };
  }

  if (actionType === "build_plan") {
    const topic = extractBuildTopic(params);
    rt.activity = `筹备建造:${topic}`;
    rt._emitSnapshot();
    return {
      ok: true,
      accepted: true,
      bridge_ready: true,
      paused: false,
      summary: rt.activity,
      snapshot: rt.getSnapshot(),
    };
  }

  if (actionType === "idle" || actionType === "stop") {
    rt._stayPut = true;
    rt._explicitFollowPlayer = null;
    rt._followingPlayer = null;
    rt._cancelActiveGoal();
    rt._stopBackgroundMotion(rt.bot);
    combat.lowerShield(rt.bot, rt._combatState);
    rt.activity = rt.connected ? "原地待命" : "待机";
    rt._emitSnapshot();
    return {
      ok: true,
      accepted: true,
      bridge_ready: true,
      paused: rt.paused,
      summary: rt.activity,
      snapshot: rt.getSnapshot(),
    };
  }

  if (actionType === "connect") {
    if (!rt.config.mcEnabled || !rt.config.mcConfigured) {
      return makeReject(
        rt,
        !rt.config.mcEnabled ? "mc_disabled" : "mc_host_not_configured",
        "MC服务端未启用或未配置",
      );
    }
    if (rt.connected) {
      rt._lastActivityOrHumanAtMs = rt.nowFn();
      return {
        ok: true,
        accepted: true,
        bridge_ready: true,
        paused: false,
        summary: "MC已连接",
        snapshot: rt.getSnapshot(),
      };
    }
    rt._desiredConnected = true;
    rt._manualDisconnect = false;
    rt._consecutiveReconnectFails = 0;
    rt._reconnectAttempts = 0;
    rt._lastActivityOrHumanAtMs = rt.nowFn();

    connectBot(rt);
    return {
      ok: true,
      accepted: true,
      bridge_ready: true,
      paused: false,
      summary: "正在连接MC服务端",
      snapshot: rt.getSnapshot(),
    };
  }

  if (actionType === "disconnect") {
    rt._desiredConnected = false;
    rt._manualDisconnect = true;
    rt._stayPut = false;
    rt._explicitFollowPlayer = null;
    rt._followingPlayer = null;
    rt._soloSinceMs = null;
    clearReconnectTimer(rt);
    teardownBot(rt, true);
    rt.activity = "待机";
    rt._emitSnapshot();
    return {
      ok: true,
      accepted: true,
      bridge_ready: true,
      paused: rt.paused,
      summary: "已断开MC服务端",
      snapshot: rt.getSnapshot(),
    };
  }

  if (!rt.connected || !rt.bot) {
    return makeReject(rt, "mc_server_not_connected", "MC躯干就绪（当前未连接游戏服）");
  }

  const normalized = normalizeGoalParams(actionType, params);
  if (normalized.error) {
    return makeReject(rt, normalized.error, `动作参数无效:${normalized.error}`);
  }
  const cleanParams = normalized.params;

  rt._lastActivityOrHumanAtMs = rt.nowFn();
  if (
    actionType !== "follow" &&
    actionType !== "chat" &&
    actionType !== "look_signs" &&
    actionType !== "observe" &&
    actionType !== "guard"
  ) {
    rt._explicitFollowPlayer = null;
  }

  const timeoutMs =
    typeof cleanParams.timeout_ms === "number" && Number.isFinite(cleanParams.timeout_ms)
      ? Math.min(35_000, Math.max(100, cleanParams.timeout_ms))
      : rt.actionTimeoutMs;

  const handler = IN_GAME_HANDLERS[actionType];
  if (!handler) {
    throw new ProtocolError("unsupported_mc_action");
  }
  return await handler(rt, rt.bot, cleanParams, timeoutMs);
}
