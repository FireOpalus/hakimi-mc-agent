import { ProtocolError, normalizePlayerId } from "./protocol.mjs";
import { executeDropJunkAction, parseDropJunkParams } from "./survival.mjs";
import { isCrampedEnclosedSpace } from "./crafting.mjs";
import * as worldActions from "./world_actions.mjs";
import * as combat from "./combat.mjs";
import { checkColumnDryness } from "./perception.mjs";
import { lookAtEntity } from "./defense.mjs";
import { deleteOwnPlacedPos } from "./lifecycle.mjs";
import { buildInterruptedGoalResponse, restoreActivityAfterGoal } from "./goal_runner.mjs";
import { collectNearbyDrops } from "./gathering.mjs";
import {
  makeReject,
  makeTimeoutOrCancel,
  recordPlacedPositionsFromOutcome,
} from "./action_dispatch_mine.mjs";

export async function handleGuard(rt, bot, params) {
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

export async function handleAttack(rt, bot, params, timeoutMs) {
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

export async function handleFarm(rt, bot, params, timeoutMs) {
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

export async function handleInteract(rt, bot, params, timeoutMs) {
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

export async function handleWorldWrappedAction(rt, bot, actionType, params, timeoutMs) {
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
