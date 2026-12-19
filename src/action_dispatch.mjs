import {
  ALLOWED_GOAL_ACTIONS,
  ProtocolError,
  hasForbiddenTargetOverride,
  normalizeGoalParams,
  sanitizeMcText,
} from "./protocol.mjs";
import { finalizeGoal } from "./goal_receipt.mjs";
import * as combat from "./combat.mjs";
import { scanRareBlocks, scanSigns, vecToTuple } from "./perception.mjs";
import { executeEvadeModeSwitch } from "./defense.mjs";
import {
  clearReconnectTimer,
  connectBot,
  teardownBot,
  tryEmitPlayerSpotted,
} from "./lifecycle.mjs";
import { executeExploreAction, executeFollowAction, executeGotoAction } from "./travel.mjs";
import { extractBuildTopic, handleMineOrGather, makeReject } from "./action_dispatch_mine.mjs";
import { handleAcquire, handleCraft, handleSmelt } from "./action_dispatch_craft.mjs";
import {
  handleAttack,
  handleFarm,
  handleGuard,
  handleInteract,
  handleWorldWrappedAction,
} from "./action_dispatch_world.mjs";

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

const IN_GAME_HANDLERS = {
  goto: (rt, bot, params, timeoutMs) => executeGotoAction(rt, bot, params, timeoutMs),
  explore: (rt, bot, params, timeoutMs) => executeExploreAction(rt, bot, timeoutMs, params.walk_only),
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

  const result = await runGoal(rt, actionType, params);
  return finalizeGoal(rt, actionType, params, result);
}

async function runGoal(rt, actionType, params) {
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
    if (actionType === "stop") rt._manualHold = true;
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
    rt._manualHold = false;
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
