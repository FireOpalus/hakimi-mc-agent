import fs from "node:fs";
import { normalizeDimension, sanitizeMcText } from "./protocol.mjs";
import {
  collectInventorySnapshot,
  countSafeFood,
  createAutoTorchState,
  createEmptyEquipment,
  createHazardState,
  createWaterFloatState,
  updateWaterFloatControl,
} from "./survival.mjs";
import { isCrampedEnclosedSpace } from "./crafting.mjs";
import { createShelterState } from "./world_actions.mjs";
import {
  avertGazeFromNeutralEnderman,
  createCombatState,
  lowerShield,
  observeEndermanBehavior,
} from "./combat.mjs";
import {
  collectNearbyEntities,
  collectNearbyResources,
  computeSkyTelemetry,
  computeTimeOfDay,
  hasOtherPlayer,
  hasWaterBucket,
  isBotInWater,
  isWearingGoldArmor,
  readNonNegativeFinite,
  syncSoloClock,
  vecToTuple,
} from "./perception.mjs";
import { checkActiveGoalThreatInterrupt, handleDamageInterrupt } from "./defense.mjs";
import { handleCompanionChat } from "./reflex_loop.mjs";

const MAX_OWN_PLACED_POSITIONS = 256;

export function toOwnPlacedPosKey(coords) {
  if (!coords) return "";
  const rawX = Array.isArray(coords) ? coords[0] : coords.x;
  const rawY = Array.isArray(coords) ? coords[1] : coords.y;
  const rawZ = Array.isArray(coords) ? coords[2] : coords.z;
  if (
    typeof rawX !== "number" ||
    typeof rawY !== "number" ||
    typeof rawZ !== "number" ||
    !Number.isFinite(rawX) ||
    !Number.isFinite(rawY) ||
    !Number.isFinite(rawZ)
  ) {
    return "";
  }
  return `${Math.floor(rawX)},${Math.floor(rawY)},${Math.floor(rawZ)}`;
}

export function recordOwnPlacedPos(rt, coords) {
  const key = toOwnPlacedPosKey(coords);
  if (!key) return;
  if (!(rt._ownPlacedPositions instanceof Set)) {
    rt._ownPlacedPositions = new Set();
  }
  rt._ownPlacedPositions.delete(key);
  rt._ownPlacedPositions.add(key);
  while (rt._ownPlacedPositions.size > MAX_OWN_PLACED_POSITIONS) {
    const oldest = rt._ownPlacedPositions.values().next().value;
    if (oldest === undefined) break;
    rt._ownPlacedPositions.delete(oldest);
  }
}

export function deleteOwnPlacedPos(rt, coords) {
  const key = toOwnPlacedPosKey(coords);
  if (!key) return;
  rt._ownPlacedPositions?.delete?.(key);
}

export function clearReconnectTimer(rt) {
  if (rt._reconnectTimer) {
    clearTimeout(rt._reconnectTimer);
    rt._reconnectTimer = null;
  }
}

export function powerdHeaders(rt, hasJsonBody = false) {
  const headers = {};
  if (rt.config.mcPowerdToken) {
    headers.Authorization = `Bearer ${rt.config.mcPowerdToken}`;
  }
  if (hasJsonBody) {
    headers["Content-Type"] = "application/json";
  }
  return headers;
}

export function cancelWakePoll(rt) {
  if (rt._wakeController) {
    const ctrl = rt._wakeController;
    rt._wakeController = null;
    if (!ctrl.signal.aborted) {
      ctrl.abort();
    }
  }
}

export function startWakePoll(rt) {
  cancelWakePoll(rt);
  const controller = new AbortController();
  rt._wakeController = controller;
  const signal = controller.signal;
  const wallStart = Date.now();
  const logicalStart = rt.nowFn();

  (async () => {
    try {
      while (!signal.aborted && !rt._stopped && rt._desiredConnected && !rt.paused) {
        const waited = await rt._sleepAbortable(rt.powerPollIntervalMs, signal, { unref: true });
        if (!waited || signal.aborted || rt._stopped || !rt._desiredConnected || rt.paused) {
          return;
        }
        if (rt.connected || rt.bot) {
          return;
        }
        try {
          const reqSignal =
            typeof AbortSignal.any === "function"
              ? AbortSignal.any([signal, AbortSignal.timeout(4_000)])
              : AbortSignal.timeout(4_000);
          const resp = await rt.fetchFn(`${rt.config.mcPowerdUrl}/status`, {
            method: "GET",
            headers: powerdHeaders(rt, false),
            signal: reqSignal,
          });
          if (signal.aborted || rt._stopped || !rt._desiredConnected || rt.paused) {
            return;
          }
          if (resp && resp.ok) {
            const body = await resp.json().catch(() => ({}));
            if (body && body.ready === true) {
              if (rt._wakeController === controller) {
                rt._wakeController = null;
              }
              if (!signal.aborted && !rt._stopped && rt._desiredConnected && !rt.paused) {
                connectBot(rt);
              }
              return;
            }
            if (body && body.state === "stopped") {
              break;
            }
          }
        } catch {
          // Transient poll error; keep retrying until timeout or cancellation
        }
        const elapsed = Math.max(Date.now() - wallStart, rt.nowFn() - logicalStart);
        if (elapsed >= rt.powerWakeTimeoutMs) {
          break;
        }
      }
      if (
        rt._wakeController === controller &&
        !signal.aborted &&
        !rt._stopped &&
        !rt.connected
      ) {
        rt._wakeController = null;
        rt._desiredConnected = false;
        if (!rt.activity.startsWith("筹备建造:")) {
          rt.activity = rt.paused ? "已暂停" : "待机";
        }
        rt._emitSnapshot();
      }
    } finally {
      if (rt._wakeController === controller) {
        rt._wakeController = null;
      }
    }
  })();
}

export function scheduleReconnect(rt) {
  clearReconnectTimer(rt);
  if (
    rt._stopped ||
    rt._manualDisconnect ||
    !rt._desiredConnected ||
    rt.paused ||
    !rt.config.mcEnabled ||
    !rt.config.mcConfigured
  ) {
    return;
  }
  rt._consecutiveReconnectFails += 1;
  if (rt.config.mcAutoConnect === false && rt._consecutiveReconnectFails >= 3) {
    rt._desiredConnected = false;
    rt._reconnectAttempts = 0;
    if (!rt.activity.startsWith("筹备建造:")) {
      rt.activity = "待机";
    }
    rt._emitSnapshot();
    return;
  }
  const baseMs = Math.min(60_000, 5000 * 2 ** Math.min(rt._reconnectAttempts, 4));
  rt._reconnectAttempts += 1;
  rt._reconnectTimer = setTimeout(() => {
    rt._reconnectTimer = null;
    if (!rt._stopped && !rt._manualDisconnect && rt._desiredConnected && !rt.paused) {
      connectBot(rt);
    }
  }, baseMs);
  if (typeof rt._reconnectTimer.unref === "function") {
    rt._reconnectTimer.unref();
  }
}

export function tryEmitPlayerSpotted(rt, cleanName, pos) {
  if (!cleanName) return false;
  const key = cleanName.toLowerCase();
  const nowMs = rt.nowFn();
  const rec = rt._playerPresence.get(key) || {
    lastSpottedAtMs: -Infinity,
    leftAtMs: null,
    rejoinEligible: false,
    online: true,
  };
  const isFirstSighting = !Number.isFinite(rec.lastSpottedAtMs);
  const leftLongEnough =
    Boolean(rec.rejoinEligible) ||
    (rec.leftAtMs !== null &&
      Number.isFinite(rec.leftAtMs) &&
      nowMs - rec.leftAtMs >= rt.playerRejoinSpottedMinAwayMs);
  const cooldownElapsed =
    Number.isFinite(rec.lastSpottedAtMs) &&
    nowMs - rec.lastSpottedAtMs >= rt.playerSpottedCooldownMs;

  if (!isFirstSighting && !leftLongEnough && !cooldownElapsed) {
    rec.leftAtMs = null;
    rec.rejoinEligible = false;
    rec.online = true;
    rt._playerPresence.set(key, rec);
    return false;
  }

  const emitted = rt._emitMilestone("mc_player_spotted", "normal", {
    player: cleanName,
    pos,
  });
  if (emitted) {
    rec.lastSpottedAtMs = nowMs;
    rec.leftAtMs = null;
    rec.rejoinEligible = false;
    rec.online = true;
    rt._playerPresence.set(key, rec);
  }
  return emitted;
}

function resetDisconnectedTelemetry(rt) {
  rt.connected = false;
  rt.dimension = "";
  rt.pos = null;
  rt.health = null;
  rt.food = null;
  rt.equipment = createEmptyEquipment();
  rt.inventorySummary = [];
  rt.freeSlots = null;
  rt.safeFoodCount = null;
  rt.wearingGoldArmor = false;
  rt.hasWaterBucket = false;
  rt.inWater = false;
  rt.inShelter = false;
  rt.skyExposed = null;
  rt.skyLight = null;
  rt.guardTarget = "";
  rt.timeOfDay = "";
  rt.nearbyResources = [];
  rt.nearbyEntities = [];
  rt._prevHealth = null;
  rt._caveEntryPos = null;
  rt._lastSurfacePos = null;
}

export function handleBotEnd(rt, bot) {
  if (rt.bot !== bot) return;
  const wasConnected = rt.connected;
  rt._stopSurvivalLoop();
  rt._stopCompanionLoop();
  rt._stopSnapshotTimer();
  rt._cancelActiveGoal();
  lowerShield(bot, rt._combatState);
  rt._combatState = createCombatState();
  rt._waterFloatState = createWaterFloatState();
  rt._shelterState = createShelterState();
  rt._unreachableBlocks.clear();
  rt._ownPlacedPositions?.clear?.();
  rt._autoTorchState = createAutoTorchState();
  rt._hazardState = createHazardState();
  rt._eatingLock.eating = false;
  rt._followingPlayer = null;
  rt._explicitFollowPlayer = null;
  rt._greetedPlayers.clear();
  rt._playerPresence.clear();
  rt._exploreHeadingRad = null;
  rt._lastExploreSucceeded = false;
  rt._exploreLastAtMs = -Infinity;
  rt._exploreRecentPositions = [];
  rt._lastAutoDropJunkAtMs = -Infinity;
  rt.bot = null;
  rt._soloSinceMs = null;
  resetDisconnectedTelemetry(rt);
  if (!rt.activity.startsWith("筹备建造:")) {
    rt.activity = rt._manualDisconnect ? "待机" : "连接已断开";
  }
  if (wasConnected || rt._manualDisconnect) {
    rt._emitSnapshot();
  }
  scheduleReconnect(rt);
}

export function teardownBot(rt, intentional) {
  const bot = rt.bot;
  rt._soloSinceMs = null;
  if (!bot) return;
  rt.bot = null;
  rt._stopSurvivalLoop();
  rt._stopCompanionLoop();
  rt._stopSnapshotTimer();
  rt._cancelActiveGoal();
  lowerShield(bot, rt._combatState);
  rt._combatState = createCombatState();
  rt._waterFloatState = createWaterFloatState();
  rt._shelterState = createShelterState();
  rt._unreachableBlocks.clear();
  rt._ownPlacedPositions?.clear?.();
  rt._autoTorchState = createAutoTorchState();
  rt._hazardState = createHazardState();
  rt._eatingLock.eating = false;
  rt._followingPlayer = null;
  rt._greetedPlayers.clear();
  const wasConnected = rt.connected;
  resetDisconnectedTelemetry(rt);
  if (intentional && !rt.activity.startsWith("筹备建造:")) {
    rt.activity = "待机";
  }
  try {
    if (typeof bot.quit === "function") {
      bot.quit();
    } else if (typeof bot.end === "function") {
      bot.end();
    }
  } catch {
    // Ignore socket teardown errors
  }
  if (wasConnected) {
    rt._emitSnapshot();
  }
}

export async function pauseRuntime(rt) {
  cancelWakePoll(rt);
  rt._cancelActiveGoal();
  rt._stopBackgroundMotion(rt.bot);
  lowerShield(rt.bot, rt._combatState);
  rt.paused = true;
  rt.activity = "已暂停";
  rt._emitSnapshot();
  const snap = rt.getSnapshot();
  return {
    ok: true,
    connected: snap.connected,
    paused: true,
    bridge_ready: true,
    snapshot: snap,
  };
}

export async function resumeRuntime(rt) {
  rt.paused = false;
  if (rt.activity === "已暂停") {
    rt.activity = rt.connected ? "原地待命" : "待机";
  }
  rt._emitSnapshot();
  const snap = rt.getSnapshot();
  return {
    ok: true,
    connected: snap.connected,
    paused: false,
    bridge_ready: true,
    snapshot: snap,
  };
}

export function connectBot(rt) {
  if (rt.bot || rt._stopped) return;
  if (!rt.config.mcEnabled || !rt.config.mcConfigured) return;

  rt._manualDisconnect = false;
  clearReconnectTimer(rt);
  if (!rt.activity.startsWith("筹备建造:")) {
    rt.activity = "连接中";
  }

  if (rt.config.mcAuth === "microsoft") {
    fs.mkdirSync(rt.profilesFolder, { recursive: true, mode: 0o700 });
  }

  const opts = {
    host: rt.config.mcHost,
    port: rt.config.mcPort,
    username: rt.config.mcUsername,
    auth: rt.config.mcAuth,
    viewDistance: rt.config.mcViewDistance,
    hideErrors: true,
    logErrors: false,
    profilesFolder: rt.config.mcAuth === "microsoft" ? rt.profilesFolder : false,
  };
  if (rt.config.mcVersion) {
    opts.version = rt.config.mcVersion;
  }

  let bot;
  try {
    bot = rt.createBotFn(opts);
  } catch {
    scheduleReconnect(rt);
    return;
  }
  rt.bot = bot;

  bot.on("inject_allowed", () => {
    if (rt.bot !== bot) return;
    rt._ensurePathfinder(bot);
  });

  bot.on("spawn", () => {
    if (rt.bot !== bot) return;
    rt._ensurePathfinder(bot);
    rt.connected = true;
    rt._reconnectAttempts = 0;
    rt._consecutiveReconnectFails = 0;
    rt._lastActivityOrHumanAtMs = rt.nowFn();
    syncSoloClock(rt, bot);
    rt.dimension = normalizeDimension(bot.game?.dimension || "overworld") || "overworld";
    rt.pos = vecToTuple(bot.entity?.position);
    rt.health = readNonNegativeFinite(bot.health);
    rt.food = readNonNegativeFinite(bot.food);
    rt._prevHealth = rt.health;
    const invSnap = collectInventorySnapshot(bot);
    rt.equipment = invSnap.equipment;
    rt.inventorySummary = invSnap.inventory_summary;
    rt.freeSlots = invSnap.free_slots;
    rt.safeFoodCount = bot.inventory ? countSafeFood(bot) : null;
    rt.wearingGoldArmor = isWearingGoldArmor(rt.equipment);
    rt.hasWaterBucket = hasWaterBucket(bot, rt.equipment);
    rt.inWater = isBotInWater(rt, bot);

    // Auto-detect buried 1x1x2 shelter on reconnect/spawn so dawn exit & survival know we're enclosed.
    if (!rt._shelterState.active && bot.entity?.position && isCrampedEnclosedSpace(bot, { inShelter: false })) {
      const bx = Math.floor(bot.entity.position.x ?? 0);
      const by = Math.floor(bot.entity.position.y ?? 0);
      const bz = Math.floor(bot.entity.position.z ?? 0);
      rt._shelterState.active = true;
      rt._shelterState.holePos = [bx, by, bz];
      rt._shelterState.capPos = [bx, by + 2, bz];
      rt._shelterState.surfaceY = by + 3;
    }

    rt.inShelter = Boolean(rt._shelterState.active);
    const sky = computeSkyTelemetry(rt, bot);
    rt.skyExposed = sky.skyExposed;
    rt.skyLight = sky.skyLight;
    if (rt.dimension === "overworld" && rt.skyExposed === true && rt.pos && !rt.inWater) {
      rt._lastSurfacePos = [...rt.pos];
    }
    rt.timeOfDay = computeTimeOfDay(rt, bot);
    rt.nearbyResources = collectNearbyResources(rt, bot, 16);
    rt.nearbyEntities = collectNearbyEntities(rt, bot);
    if (
      !rt.activity ||
      rt.activity === "待机" ||
      rt.activity === "连接中" ||
      rt.activity === "唤醒MC服务端中" ||
      rt.activity === "连接已断开" ||
      rt.activity === "等待复活"
    ) {
      rt.activity = rt.paused ? "已暂停" : rt._shelterState.active ? "掩体避险" : "原地待命";
    }
    rt._startSnapshotTimer();
    rt._startSurvivalLoop();
    rt._startCompanionLoop();
    rt._emitSnapshot();
  });

  bot.on("physicsTick", () => {
    if (rt.bot !== bot || !rt.connected || rt.paused || rt._stopped) return;
    const nowMs = rt.nowFn();
    if (nowMs - rt._waterFloatState.lastCheckMs < 250) return;
    rt._waterFloatState.lastCheckMs = nowMs;
    updateWaterFloatControl(bot, rt._waterFloatState);
    observeEndermanBehavior(bot, rt._combatState, { nowMs });
    if (!rt._eatingLock.eating && !rt._shelterState.active) {
      avertGazeFromNeutralEnderman(bot, { combatState: rt._combatState, nowMs });
    }
    if (rt._activeGoalMeta?.interruptable) {
      checkActiveGoalThreatInterrupt(rt, bot, nowMs);
    }
  });

  bot.on("respawn", () => {
    if (rt.bot !== bot) return;
    rt._waterFloatState.floating = false;
    rt._shelterState.active = false;
    rt._shelterState.capPos = null;
    rt._shelterState.holePos = null;
    rt._shelterState.surfaceY = null;
    rt._unreachableBlocks.clear();
    rt._caveEntryPos = null;
    rt._lastSurfacePos = null;
    rt._autoTorchState = createAutoTorchState();
    rt._hazardState = createHazardState();
    const newDim = normalizeDimension(bot.game?.dimension || "");
    const changed = Boolean(newDim && newDim !== rt.dimension);
    if (newDim) rt.dimension = newDim;
    rt.pos = vecToTuple(bot.entity?.position);
    rt.health = readNonNegativeFinite(bot.health);
    rt.food = readNonNegativeFinite(bot.food);
    rt._prevHealth = rt.health;
    rt._combatState.retreating = false;
    rt._combatState.aggroEndermen?.clear?.();
    rt._combatState.endermanTracker?.clear?.();
    lowerShield(bot, rt._combatState);
    const invSnap = collectInventorySnapshot(bot);
    rt.equipment = invSnap.equipment;
    rt.inventorySummary = invSnap.inventory_summary;
    rt.freeSlots = invSnap.free_slots;
    rt.safeFoodCount = bot.inventory ? countSafeFood(bot) : null;
    rt.wearingGoldArmor = isWearingGoldArmor(rt.equipment);
    rt.hasWaterBucket = hasWaterBucket(bot, rt.equipment);
    rt.inWater = isBotInWater(rt, bot);
    rt.inShelter = false;
    const sky = computeSkyTelemetry(rt, bot);
    rt.skyExposed = sky.skyExposed;
    rt.skyLight = sky.skyLight;
    rt.timeOfDay = computeTimeOfDay(rt, bot);
    rt.nearbyResources = collectNearbyResources(rt, bot, 16);
    rt.nearbyEntities = collectNearbyEntities(rt, bot);
    if (rt.activity === "等待复活") {
      rt.activity = rt.paused ? "已暂停" : "原地待命";
    }
    if (changed || rt.connected) {
      rt._emitSnapshot();
    }
  });

  bot.on("health", () => {
    if (rt.bot !== bot || !rt.connected) return;
    const newHealth = readNonNegativeFinite(bot.health);
    const prev = rt._prevHealth;
    if (newHealth !== null && prev !== null && newHealth < prev) {
      handleDamageInterrupt(rt, bot, {
        damage: prev - newHealth,
        newHealth,
      });
    }
    rt._refreshFromBot();
    if (
      newHealth !== null &&
      prev !== null &&
      newHealth > 0 &&
      newHealth <= 6 &&
      newHealth < prev
    ) {
      rt._emitMilestone("mc_health_alert", "high", {
        health: newHealth,
        dimension: rt.dimension || "overworld",
        pos: rt.pos,
      });
      rt._emitSnapshot();
    }
    rt._prevHealth = newHealth;
  });

  bot.on("entityHurt", (entity) => {
    if (rt.bot !== bot || !rt.connected) return;
    if (entity && entity === bot.entity) {
      handleDamageInterrupt(rt, bot, {
        newHealth: readNonNegativeFinite(bot.health),
        fromHurtEvent: true,
      });
    }
  });

  bot.on("hurt", (attacker) => {
    if (rt.bot !== bot || !rt.connected) return;
    handleDamageInterrupt(rt, bot, {
      newHealth: readNonNegativeFinite(bot.health),
      attacker: attacker && typeof attacker === "object" ? attacker : null,
      fromHurtEvent: true,
    });
  });

  bot.on("death", () => {
    if (rt.bot !== bot) return;
    rt._cancelActiveGoal();
    rt._clearCombatMicroTimer();
    lowerShield(bot, rt._combatState);
    rt._combatState.retreating = false;
    rt._combatState.activeTargetId = null;
    rt._combatState.shieldWindowStartMs = -Infinity;
    rt._combatState.aggroEndermen?.clear?.();
    rt._combatState.endermanTracker?.clear?.();
    rt._evadePlan = null;
    rt._waterFloatState.floating = false;
    rt._shelterState.active = false;
    rt._shelterState.capPos = null;
    rt._shelterState.holePos = null;
    rt._shelterState.surfaceY = null;
    rt.inShelter = false;
    rt._unreachableBlocks.clear();
    rt._caveEntryPos = null;
    rt._lastSurfacePos = null;
    rt._autoTorchState = createAutoTorchState();
    rt._hazardState = createHazardState();
    const prevActivity = sanitizeMcText(rt.activity, 48) || "探索";
    rt._refreshFromBot();
    rt._lastDeathPos = rt.pos ? [...rt.pos] : null;
    rt._lastDeathDimension = rt.dimension || "overworld";
    rt._lastDeathAt = rt.nowFn() / 1000;
    rt.health = 0;
    rt._prevHealth = 0;
    rt.activity = "等待复活";
    rt._emitMilestone("mc_death", "high", {
      dimension: rt.dimension || "overworld",
      pos: rt.pos,
      activity: prevActivity,
    });
    rt._emitSnapshot();
  });

  bot.on("playerJoined", (player) => {
    if (rt.bot !== bot || !rt.connected) return;
    if (
      player &&
      typeof player.username === "string" &&
      player.username &&
      player.username !== bot.username
    ) {
      const key = player.username.toLowerCase();
      const nowMs = rt.nowFn();
      const prev = rt._playerPresence.get(key);
      if (prev) {
        prev.rejoinEligible =
          prev.leftAtMs !== null &&
          Number.isFinite(prev.leftAtMs) &&
          nowMs - prev.leftAtMs >= rt.playerRejoinSpottedMinAwayMs;
        prev.leftAtMs = null;
        prev.online = true;
      } else {
        rt._playerPresence.set(key, {
          lastSpottedAtMs: -Infinity,
          leftAtMs: null,
          rejoinEligible: false,
          online: true,
        });
      }
      rt._soloSinceMs = null;
    } else if (hasOtherPlayer(rt.bot)) {
      rt._soloSinceMs = null;
    }
  });

  bot.on("playerLeft", (player) => {
    if (rt.bot !== bot || !rt.connected) return;
    if (
      player &&
      typeof player.username === "string" &&
      player.username &&
      player.username !== bot.username
    ) {
      const key = player.username.toLowerCase();
      const prev = rt._playerPresence.get(key) || {
        lastSpottedAtMs: -Infinity,
        leftAtMs: null,
        rejoinEligible: false,
        online: false,
      };
      prev.online = false;
      prev.leftAtMs = rt.nowFn();
      prev.rejoinEligible = false;
      rt._playerPresence.set(key, prev);
    }
    syncSoloClock(rt, bot);
  });

  bot.on("chat", (username, message) => {
    if (rt.bot !== bot) return;
    if (username === bot.username) return;
    if (hasOtherPlayer(rt.bot)) {
      rt._soloSinceMs = null;
    }
    const cleanUser = sanitizeMcText(username, 40);
    const cleanMsg = sanitizeMcText(message, 80);
    if (!cleanUser && !cleanMsg) return;
    rt.chatBuffer.push(cleanUser ? `${cleanUser}: ${cleanMsg}` : cleanMsg);
    handleCompanionChat(rt, username, message);
  });

  bot.on("entitySpawn", (entity) => {
    if (rt.bot !== bot || !rt.connected) return;
    if (
      !entity ||
      entity === bot.entity ||
      entity.type !== "player" ||
      !entity.username ||
      entity.username === bot.username
    ) {
      return;
    }
    const cleanName = sanitizeMcText(entity.username, 40);
    if (!cleanName) return;
    tryEmitPlayerSpotted(rt, cleanName, vecToTuple(entity.position));
  });

  bot.on("kicked", () => {
    if (rt.bot !== bot) return;
    handleBotEnd(rt, bot);
  });

  bot.on("error", () => {
    if (rt.bot !== bot) return;
    if (!rt.connected) {
      handleBotEnd(rt, bot);
    }
  });

  bot.on("end", () => {
    if (rt.bot !== bot) return;
    handleBotEnd(rt, bot);
  });
}
