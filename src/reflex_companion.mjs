import pathfinderPkg from "mineflayer-pathfinder";
import { normalizePlayerId, sanitizeMcText } from "./protocol.mjs";
import * as combat from "./combat.mjs";
import {
  checkColumnDryness,
  findNearestDryLand,
  isBotInWater,
  readNonNegativeFinite,
} from "./perception.mjs";
import {
  checkActiveGoalThreatInterrupt,
  findGuardedPlayer,
  findNearestAllowedPlayer,
  findNearestHostile,
  lookAtEntity,
  runSurvivalDefenseStep,
} from "./defense.mjs";

const { goals } = pathfinderPkg;
const { GoalFollow, GoalNearXZ } = goals;

const STAY_CMD_RE = /停下|别动|原地|等我|待着|\bstay\b|\bstop\b/i;
const FOLLOW_CMD_RE = /跟上|过来|跟我走|跟我来|陪我|走吧|\bfollow\b|\bcome\b/i;
const GUARD_CMD_RE = /护卫|保护我|打怪|帮我打|警戒|战斗模式|\bguard\b/i;
const EVADE_CMD_RE = /躲避|别打|撤退|避战|躲怪|逃跑模式|\bevade\b/i;
const GREET_CMD_RE = /宝宝|哈基米|猫猫|geminy|吉米奈|大小姐|在吗|你好|\bhi\b|\bhello\b/i;

export function clearCombatMicroTimer(rt) {
  if (rt._combatMicroTimer) {
    clearTimeout(rt._combatMicroTimer);
    rt._combatMicroTimer = null;
  }
}

export function scheduleCombatMicroTick(rt, cooldownMs = 625) {
  if (rt._combatMicroTimer || !rt.connected || rt._stopped || rt.paused) return;
  const delayMs = Math.max(80, Math.min(350, Math.floor((cooldownMs || 625) / 2)));
  rt._combatMicroTimer = setTimeout(() => {
    rt._combatMicroTimer = null;
    if (rt.connected && !rt._stopped && !rt.paused && rt.combatMode === "guard") {
      void runCompanionTick(rt);
    }
  }, delayMs);
  if (typeof rt._combatMicroTimer.unref === "function") {
    rt._combatMicroTimer.unref();
  }
}

export function startCompanionLoop(rt) {
  stopCompanionLoop(rt);
  if (!rt.connected) return;
  if (!rt.config.mcCompanionMode && rt.combatMode !== "guard") return;
  rt._lastSoloWanderAtMs = rt.nowFn() - Math.floor(rt.soloWanderIntervalMs * 0.6);
  rt._companionTimer = setInterval(() => {
    if (!rt.connected || rt._stopped) {
      stopCompanionLoop(rt);
      return;
    }
    void runCompanionTick(rt);
  }, rt.companionTickMs);
  if (typeof rt._companionTimer.unref === "function") {
    rt._companionTimer.unref();
  }
}

export function stopCompanionLoop(rt) {
  clearCombatMicroTimer(rt);
  if (rt._companionTimer) {
    clearInterval(rt._companionTimer);
    rt._companionTimer = null;
  }
}

export function tryCompanionChat(rt, rawMsg) {
  const bot = rt.bot;
  if (
    rt.config.mcCompanionLocalChatReply === false ||
    !rt.config.mcAllowChat ||
    !rt.connected ||
    !bot ||
    typeof bot.chat !== "function"
  ) {
    return false;
  }
  const clean = sanitizeMcText(rawMsg, 100);
  if (!clean || clean.startsWith("/")) return false;
  const nowMs = rt.nowFn();
  if (rt.chatCooldownMs > 0 && nowMs - rt._lastChatAtMs < rt.chatCooldownMs) {
    return false;
  }
  if (
    rt.companionReplyCooldownMs > 0 &&
    nowMs - rt._lastAutoReplyAtMs < rt.companionReplyCooldownMs
  ) {
    return false;
  }
  try {
    bot.chat(clean);
    rt._lastChatAtMs = nowMs;
    rt._lastAutoReplyAtMs = nowMs;
    return true;
  } catch {
    return false;
  }
}

export async function runCompanionTick(rt) {
  const bot = rt.bot;
  if (
    (!rt.config.mcCompanionMode && rt.combatMode !== "guard") ||
    !rt.connected ||
    !bot ||
    rt.paused ||
    rt._stopped ||
    rt._companionTickRunning
  ) {
    return;
  }
  const origin = bot.entity?.position;
  if (!origin) return;

  rt._companionTickRunning = true;
  try {
    const nowMs = rt.nowFn();
    const nextHealth = readNonNegativeFinite(bot.health);
    if (nextHealth !== null) rt.health = nextHealth;
    const nextFood = readNonNegativeFinite(bot.food);
    if (nextFood !== null) rt.food = nextFood;

    if (rt._activeGoalCancel) {
      if (!rt._activeGoalMeta?.interruptable) {
        return;
      }
      const interrupted = checkActiveGoalThreatInterrupt(rt, bot, nowMs, { runDefense: false });
      if (!interrupted) {
        return;
      }
    }

    const defenseRes = await runSurvivalDefenseStep(rt, bot, nowMs);
    if (defenseRes.handled) {
      return;
    }
    const allowed =
      defenseRes.allowed !== undefined
        ? defenseRes.allowed
        : rt.combatMode === "guard"
          ? findGuardedPlayer(rt, bot)
          : findNearestAllowedPlayer(rt, bot);

    if (allowed) {
      const uname = sanitizeMcText(allowed.player.username, 20);
      const key = allowed.player.username.toLowerCase();
      lookAtEntity(rt, bot, allowed.player.entity);
      if (!rt._greetedPlayers.has(key)) {
        rt._greetedPlayers.add(key);
        try {
          bot.swingArm?.("right");
        } catch {
          // Ignore swing errors
        }
        tryCompanionChat(rt, "来啦！看到你上线了喵~");
      }
      const allowAutoFollow =
        rt.combatMode === "guard" ||
        rt.config.mcCompanionLocalChatReply !== false ||
        (typeof rt._explicitFollowPlayer === "string" &&
          rt._explicitFollowPlayer.toLowerCase() === key);
      if (allowAutoFollow && !rt._stayPut && allowed.dist > 4.2) {
        if (rt.combatMode === "guard") {
          combat.applyNoDigMovements(bot);
        } else {
          rt._ensurePathfinder(bot);
        }
        try {
          bot.pathfinder?.setGoal?.(new GoalFollow(allowed.player.entity, 3), true);
          rt._followingPlayer = allowed.player.username;
          rt.activity = rt.combatMode === "guard" ? `护卫:${uname}` : `陪伴:${uname}`;
        } catch {
          // Ignore pathfinder errors
        }
      } else if (allowAutoFollow && allowed.dist <= 3.6 && rt._followingPlayer) {
        try {
          bot.pathfinder?.setGoal?.(null);
        } catch {
          // Ignore stop errors
        }
        rt._followingPlayer = null;
        rt.activity = rt._stayPut
          ? `原地等${uname}`
          : rt.combatMode === "guard"
            ? `守护${uname}`
            : `陪在${uname}身边`;
      }
      return;
    }

    if (
      rt.config.mcCompanionMode &&
      rt.config.mcCompanionLocalChatReply !== false &&
      !rt._stayPut &&
      nowMs - rt._lastSoloWanderAtMs >= rt.soloWanderIntervalMs
    ) {
      rt._lastSoloWanderAtMs = nowMs;
      let chosen = null;
      if (isBotInWater(rt, bot)) {
        const dryShore = findNearestDryLand(bot, 27);
        if (dryShore) {
          chosen = { wx: dryShore.x, wz: dryShore.z };
        }
      } else {
        for (let i = 0; i < 8; i += 1) {
          const dx = (Math.random() < 0.5 ? -1 : 1) * (6 + Math.floor(Math.random() * 6));
          const dz = (Math.random() < 0.5 ? -1 : 1) * (6 + Math.floor(Math.random() * 6));
          const wx = Math.round((origin.x ?? 0) + dx);
          const wz = Math.round((origin.z ?? 0) + dz);
          const col = checkColumnDryness(bot, wx, wz, origin.y ?? 64);
          if (col.dry && !col.liquid) {
            chosen = { wx, wz };
            break;
          }
        }
      }
      if (chosen) {
        rt._ensurePathfinder(bot);
        try {
          bot.pathfinder?.setGoal?.(new GoalNearXZ(chosen.wx, chosen.wz, 2), false);
          rt.activity = "四周闲逛";
        } catch {
          // Ignore wander errors
        }
      }
    }
  } catch {
    // Never crash companion/combat loop
  } finally {
    rt._companionTickRunning = false;
  }
}

export function handleCompanionChat(rt, username, rawMessage) {
  if (
    (!rt.config.mcCompanionMode && rt.combatMode !== "guard") ||
    rt.paused ||
    !rt.connected ||
    !rt.bot
  ) {
    return;
  }
  if (!username || !rt.config.mcAllowedPlayers.has(username.toLowerCase())) return;
  const trimmed = String(rawMessage || "").trim();
  if (!trimmed || trimmed.startsWith("/")) return;
  const cleanUser = sanitizeMcText(username, 20);
  const cleanMsg = sanitizeMcText(trimmed, 80);
  if (!cleanMsg) return;
  rt._lastActivityOrHumanAtMs = rt.nowFn();
  rt._emitMilestone("mc_player_chat", "normal", {
    player: cleanUser,
    message: cleanMsg,
  });
  const matched = Object.values(rt.bot.players || {}).find(
    (p) =>
      p &&
      typeof p.username === "string" &&
      p.username.toLowerCase() === username.toLowerCase(),
  );
  if (matched?.entity) {
    lookAtEntity(rt, rt.bot, matched.entity);
  }
  if (rt.config.mcCompanionLocalChatReply === false) {
    return;
  }
  if (EVADE_CMD_RE.test(cleanMsg)) {
    rt.combatMode = "evade";
    rt.guardTarget = "";
    clearCombatMicroTimer(rt);
    combat.lowerShield(rt.bot, rt._combatState);
    rt._combatState.retreating = false;
    rt._combatState.activeTargetId = null;
    rt.activity = "躲避模式";
    tryCompanionChat(rt, "好哒，切回躲避模式，遇到怪我会先躲开喵~");
    rt._emitSnapshot();
    return;
  }
  if (GUARD_CMD_RE.test(cleanMsg)) {
    rt.combatMode = "guard";
    rt.guardTarget = normalizePlayerId(matched?.username || cleanUser);
    rt._stayPut = false;
    rt._manualHold = false;
    rt.activity = rt.guardTarget ? `护卫:${rt.guardTarget}` : "护卫警戒";
    if (!rt._companionTimer) {
      startCompanionLoop(rt);
    }
    tryCompanionChat(rt, "收到！进入护卫模式，猫猫来保护你喵~");
    rt._emitSnapshot();
    return;
  }
  if (STAY_CMD_RE.test(cleanMsg)) {
    rt._stayPut = true;
    rt._manualHold = true;
    rt._explicitFollowPlayer = null;
    rt._cancelActiveGoal();
    rt._followingPlayer = null;
    try {
      rt.bot.pathfinder?.stop?.();
      rt.bot.pathfinder?.setGoal?.(null);
    } catch {
      // Ignore stop errors
    }
    rt.activity = `原地等${cleanUser}`;
    tryCompanionChat(rt, "好哒，我乖乖站在这里等你喵~");
    rt._emitSnapshot();
    return;
  }
  if (FOLLOW_CMD_RE.test(cleanMsg)) {
    rt._stayPut = false;
    rt._manualHold = false;
    if (matched?.entity) {
      rt._ensurePathfinder(rt.bot);
      try {
        rt.bot.pathfinder?.setGoal?.(new GoalFollow(matched.entity, 3), true);
        rt._followingPlayer = matched.username;
      } catch {
        // Ignore follow errors
      }
    }
    rt.activity = `陪伴:${cleanUser}`;
    tryCompanionChat(rt, "来啦来啦！这就跟上你喵~");
    rt._emitSnapshot();
    return;
  }
  if (GREET_CMD_RE.test(cleanMsg)) {
    try {
      rt.bot.swingArm?.("right");
    } catch {
      // Ignore swing errors
    }
    const hostile = findNearestHostile(rt, rt.bot, 12);
    const reply =
      hostile || (rt.health !== null && rt.health <= 16)
        ? "在呢在呢！刚才旁边有怪欺负我，快保护猫猫喵~"
        : "在呢！我看到你啦，这就陪着你一起玩喵~";
    tryCompanionChat(rt, reply);
    rt._emitSnapshot();
  }
}
