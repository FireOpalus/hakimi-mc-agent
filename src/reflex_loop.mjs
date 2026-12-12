import vec3 from "vec3";
import pathfinderPkg from "mineflayer-pathfinder";
import { normalizeCanonicalItemId, normalizePlayerId, sanitizeMcText } from "./protocol.mjs";
import {
  LOW_FOOD_THRESHOLD,
  autoEquipBestGear,
  collectInventorySnapshot,
  computeSafeHazardEscape,
  countSafeFood,
  detectEnvironmentHazards,
  equipBestHarvestTool,
  executeDropJunkAction,
  performAutoEat,
  shouldTriggerAutoEat,
  tryAutoPlaceTorch,
  tryWaterBucketExtinguish,
  updateWaterFloatControl,
} from "./survival.mjs";
import { isCrampedEnclosedSpace } from "./crafting.mjs";
import { executeShelterAction } from "./world_actions.mjs";
import {
  advanceNavEpoch,
  hasPickaxeInInventory,
  isNaturalRockBlock,
  isNaturalSoftBlock,
} from "./navigation.mjs";
import * as combat from "./combat.mjs";
import {
  checkColumnDryness,
  computeTimeOfDay,
  findNearestDryLand,
  hasOtherPlayer,
  isBotInWater,
  readNonNegativeFinite,
} from "./perception.mjs";
import {
  checkActiveGoalThreatInterrupt,
  findEvadeThreats,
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

function findSafeHazardEscapeTarget(bot, hazard, dimension = "overworld") {
  const preferWater =
    (hazard?.detail === "on_fire" || hazard?.detail === "fire_block") &&
    dimension !== "the_nether";
  const computed = computeSafeHazardEscape(bot, hazard, {
    maxRadius: 8,
    minRadius: 1,
    preferWater,
  });
  if (computed && Number.isFinite(computed.x) && Number.isFinite(computed.z)) {
    return computed;
  }
  const origin = bot?.entity?.position;
  if (!origin) return null;
  const ox = Math.floor(origin.x ?? 0);
  const oy = Math.floor(origin.y ?? 64);
  const oz = Math.floor(origin.z ?? 0);

  // If on fire (not inside lava) in non-Nether and water is close, step into water to extinguish.
  if (preferWater && typeof bot.findBlocks === "function") {
    try {
      const waterHits =
        bot.findBlocks({
          matching: (b) => Boolean(b && (b.name === "water" || b.name === "flowing_water")),
          point: origin,
          maxDistance: 8,
          count: 4,
        }) || [];
      if (waterHits.length > 0) {
        return { x: Math.floor(waterHits[0].x), z: Math.floor(waterHits[0].z) };
      }
    } catch {
      // Ignore findBlocks errors
    }
  }

  // Multi-direction scan for nearest safe dry non-hazard column (avoiding hardcoded SE walk).
  const dry = findNearestDryLand(bot, 12);
  if (dry) {
    return { x: dry.x, z: dry.z };
  }
  const dirs = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
    [1, 1],
    [1, -1],
    [-1, 1],
    [-1, -1],
  ];
  for (const dist of [3, 5, 8]) {
    for (const [dx, dz] of dirs) {
      const tx = ox + dx * dist;
      const tz = oz + dz * dist;
      const col = checkColumnDryness(bot, tx, tz, oy);
      if (col.dry && !col.liquid) {
        return { x: tx, z: tz };
      }
    }
  }
  return null;
}

export function startSnapshotTimer(rt) {
  stopSnapshotTimer(rt);
  if (!rt.connected) return;
  rt._snapshotTimer = setInterval(() => {
    if (!rt.connected || rt._stopped) {
      stopSnapshotTimer(rt);
      return;
    }
    rt._refreshFromBot();
    if (
      rt.connected &&
      rt.soloMaxSessionMs > 0 &&
      !hasOtherPlayer(rt.bot) &&
      rt._soloSinceMs !== null &&
      rt.nowFn() - rt._soloSinceMs >= rt.soloMaxSessionMs
    ) {
      rt._cancelActiveGoal();
      rt._desiredConnected = false;
      rt._manualDisconnect = true;
      rt._clearReconnectTimer();
      rt._teardownBot(true);
      rt.activity = "待机";
      rt._emitMilestone("mc_idle_disconnected", "normal", { reason: "solo_session_limit" });
      rt._emitSnapshot();
      return;
    }
    if (
      rt.connected &&
      !rt._activeGoalCancel &&
      rt.idleDisconnectMs > 0 &&
      !hasOtherPlayer(rt.bot) &&
      rt.nowFn() - rt._lastActivityOrHumanAtMs >= rt.idleDisconnectMs
    ) {
      rt._desiredConnected = false;
      rt._manualDisconnect = true;
      rt._clearReconnectTimer();
      rt._teardownBot(true);
      rt.activity = "待机";
      rt._emitMilestone("mc_idle_disconnected", "normal", { reason: "idle_alone" });
      rt._emitSnapshot();
      return;
    }
    rt._emitSnapshot();
  }, rt.snapshotIntervalMs);
  if (typeof rt._snapshotTimer.unref === "function") {
    rt._snapshotTimer.unref();
  }
}

export function stopSnapshotTimer(rt) {
  if (rt._snapshotTimer) {
    clearInterval(rt._snapshotTimer);
    rt._snapshotTimer = null;
  }
}

export function startSurvivalLoop(rt) {
  stopSurvivalLoop(rt);
  if (!rt.connected) return;
  rt._survivalTimer = setInterval(() => {
    if (!rt.connected || rt._stopped) {
      stopSurvivalLoop(rt);
      return;
    }
    void runSurvivalTick(rt);
  }, rt.survivalTickMs);
  if (typeof rt._survivalTimer.unref === "function") {
    rt._survivalTimer.unref();
  }
}

export function stopSurvivalLoop(rt) {
  if (rt._survivalTimer) {
    clearInterval(rt._survivalTimer);
    rt._survivalTimer = null;
  }
}

export async function runSurvivalTick(rt) {
  const bot = rt.bot;
  if (!rt.connected || !bot || rt.paused || rt._stopped || rt._survivalTickRunning) {
    return;
  }
  rt._survivalTickRunning = true;
  try {
    const nextHealth = readNonNegativeFinite(bot.health);
    if (nextHealth !== null) rt.health = nextHealth;
    const nextFood = readNonNegativeFinite(bot.food);
    if (nextFood !== null) rt.food = nextFood;
    rt.timeOfDay = computeTimeOfDay(rt, bot);

    // Priority 0: Immediate environmental self-preservation (lava/fire/suffocation/freeze/contact/low oxygen)
    const hazard = detectEnvironmentHazards(bot);
    rt._hazardState.activeHazard = hazard.hazard || "";

    if (hazard.hazard === "hazard_water") {
      try {
        bot.setControlState?.("jump", true);
        rt._waterFloatState.floating = true;
        rt._hazardState.jumpHeld = true;
      } catch {
        // Ignore jump errors
      }
    } else if (hazard.hazard === "hazard_suffocation" || hazard.hazard === "suffocation") {
      if (rt._activeGoalCancel && rt.activeTask !== "shelter") {
        rt._navEpoch = advanceNavEpoch(bot) || (rt._navEpoch || 0) + 1;
        rt._cancelActiveGoal();
      }
      const origin = bot.entity?.position;
      if (origin && typeof bot.blockAt === "function" && typeof bot.dig === "function") {
        const bx = Math.floor(origin.x ?? 0);
        const by = Math.floor(origin.y ?? 0);
        const bz = Math.floor(origin.z ?? 0);
        const headBlk = bot.blockAt(vec3(bx, by + 1, bz));
        const headName = normalizeCanonicalItemId(headBlk?.name);
        if (
          headBlk &&
          headName &&
          (isNaturalSoftBlock(headName) ||
            (isNaturalRockBlock(headName) && hasPickaxeInInventory(bot)))
        ) {
          try {
            await equipBestHarvestTool(bot, headBlk);
            await bot.dig(headBlk);
          } catch {
            // Fall through to movement escape
          }
        }
      }
      rt.activity = "脱离窒息";
    } else if (hazard.hazard === "hazard_fire") {
      // Cancel active goals on severity >= 2 (fire, magma_block, lava), not just severity >= 3.
      if (hazard.severity >= 2 && rt._activeGoalCancel && rt.activeTask !== "shelter") {
        rt._navEpoch = advanceNavEpoch(bot) || (rt._navEpoch || 0) + 1;
        rt._cancelActiveGoal();
      }
      const nowHazardMs = rt.nowFn();
      if (rt.dimension !== "the_nether" && !rt._eatingLock.eating) {
        try {
          await tryWaterBucketExtinguish(bot, {
            dimension: rt.dimension,
            allowInNether: false,
            pickupAfterMs: 250,
          });
        } catch {
          // Best-effort water extinguish
        }
      }
      if (hazard.detail === "in_lava") {
        try {
          bot.setControlState?.("jump", true);
          rt._hazardState.jumpHeld = true;
        } catch {
          // Ignore jump errors
        }
      }
      if (
        !rt._activeGoalCancel &&
        bot.entity?.position &&
        nowHazardMs - rt._hazardState.lastEscapeAtMs >= 2_000
      ) {
        rt._hazardState.lastEscapeAtMs = nowHazardMs;
        const safeTarget = findSafeHazardEscapeTarget(bot, hazard, rt.dimension);
        if (safeTarget) {
          rt._navEpoch = advanceNavEpoch(bot) || (rt._navEpoch || 0) + 1;
          combat.applyNoDigMovements(bot);
          try {
            bot.setSprinting?.(true);
            bot.pathfinder?.setGoal?.(new GoalNearXZ(safeTarget.x, safeTarget.z, 1), true);
          } catch {
            // Ignore pathfinder errors
          }
        }
        rt.activity = "脱离岩浆火焰";
      }
    } else if (
      hazard.severity >= 2 &&
      (hazard.hazard === "hazard_freeze" ||
        hazard.hazard === "hazard_contact" ||
        hazard.hazard === "hazard_void")
    ) {
      if (rt._activeGoalCancel && rt.activeTask !== "shelter") {
        rt._navEpoch = advanceNavEpoch(bot) || (rt._navEpoch || 0) + 1;
        rt._cancelActiveGoal();
      }
      const nowHazardMs = rt.nowFn();
      if (
        !rt._activeGoalCancel &&
        bot.entity?.position &&
        nowHazardMs - rt._hazardState.lastEscapeAtMs >= 2_000
      ) {
        rt._hazardState.lastEscapeAtMs = nowHazardMs;
        const safeTarget = findSafeHazardEscapeTarget(bot, hazard, rt.dimension);
        if (safeTarget) {
          rt._navEpoch = advanceNavEpoch(bot) || (rt._navEpoch || 0) + 1;
          combat.applyNoDigMovements(bot);
          try {
            bot.setSprinting?.(true);
            bot.pathfinder?.setGoal?.(new GoalNearXZ(safeTarget.x, safeTarget.z, 1), true);
          } catch {
            // Ignore pathfinder errors
          }
        }
        rt.activity =
          hazard.hazard === "hazard_freeze"
            ? "脱离细雪"
            : hazard.hazard === "hazard_void"
              ? "远离虚空"
              : "远离危险方块";
      }
    } else if (rt._hazardState.jumpHeld) {
      rt._hazardState.jumpHeld = false;
      if (!rt._waterFloatState.floating) {
        try {
          bot.setControlState?.("jump", false);
        } catch {
          // Ignore jump release errors
        }
      }
    }

    updateWaterFloatControl(bot, rt._waterFloatState);
    const nowTickMs = rt.nowFn();
    combat.observeEndermanBehavior(bot, rt._combatState, { nowMs: nowTickMs });
    if (!rt._eatingLock.eating && !rt._shelterState.active) {
      combat.avertGazeFromNeutralEnderman(bot, { combatState: rt._combatState, nowMs: nowTickMs });
    }
    if (rt._activeGoalMeta?.interruptable) {
      checkActiveGoalThreatInterrupt(rt, bot, nowTickMs);
    } else if (
      !rt._activeGoalCancel &&
      !rt.config.mcCompanionMode &&
      rt.combatMode !== "guard" &&
      !rt._shelterState.active
    ) {
      // P0 #2: Even with MC_COMPANION_MODE=false (default) and _evadePlan=null,
      // proactively defend/flee when any hostile or creeper approaches an idle solo bot!
      const hasImmediateThreat = Boolean(
        rt._evadePlan ||
          rt._combatState.shieldRaised ||
          combat.findNearestCreeper(bot, combat.CREEPER_EVADE_RADIUS, { ignoreOccluded: true }) ||
          findEvadeThreats(rt, bot, nowTickMs),
      );
      if (hasImmediateThreat) {
        await runSurvivalDefenseStep(rt, bot, nowTickMs);
      }
    }

    if (
      rt._shelterState.active &&
      rt.timeOfDay === "day" &&
      !rt._activeGoalCancel &&
      !rt._eatingLock.eating
    ) {
      // Do NOT blindly unseal shelter at dawn if a creeper (<= 8m) or close hostile (<= 6m)
      // is camped directly above/outside the shelter cap! Ignore underground cave mobs trapped
      // below the shelter floor (dy < -1.5) so they never lock the bot underground all day.
      let exitBlockedByCampedMob = false;
      const origin = bot.entity?.position;
      if (origin && bot.entities) {
        const botY = Number(origin.y ?? 0);
        for (const ent of Object.values(bot.entities)) {
          if (!ent || ent === bot.entity || !ent.position) continue;
          const dy = Number(ent.position.y ?? botY) - botY;
          if (dy < -1.5) continue;
          const cls = combat.classifyCombatEntity(ent, bot, rt._combatState, nowTickMs);
          if (cls !== "engageable" && cls !== "creeper" && cls !== "avoid") continue;
          const name = normalizeCanonicalItemId(String(ent.name || ""));
          if (name === "enderman" && !combat.isEndermanProvoked(ent, rt._combatState, nowTickMs)) continue;
          const dist = combat.distanceBetween(origin, ent.position);
          if (
            (cls === "creeper" && dist <= combat.CREEPER_EVADE_RADIUS) ||
            dist <= 6
          ) {
            exitBlockedByCampedMob = true;
            break;
          }
        }
      }
      if (!exitBlockedByCampedMob) {
        await executeShelterAction(
          bot,
          { mode: "exit" },
          {
            shelterState: rt._shelterState,
            timeOfDay: rt.timeOfDay,
            gotoGoal: (goal, sig) =>
              rt._gotoGoal(goal, sig, {
                allowRockEscape: false,
                profileOpts: { thinkTimeout: 1_200, searchRadius: 20 },
              }),
            autoEquip: rt.config.mcAutoEquip !== false,
            ownPlacedPositions: rt._ownPlacedPositions,
          },
        );
        rt._refreshFromBot();
        rt.activity = rt.paused
          ? "已暂停"
          : rt._shelterState.active
            ? "掩体避险"
            : "原地待命";
        rt._emitSnapshot();
      }
    }

    if (rt.config.mcAutoEat !== false) {
      let ateInTick = false;
      const hasActiveGoal = Boolean(rt._activeGoalCancel);
      const emergencyEat =
        (rt.health !== null && rt.health <= 8) || (rt.food !== null && rt.food <= 6);
      const windowOpen = Boolean(bot.currentWindow);
      const idleSafeHeal =
        !hasActiveGoal &&
        !rt._combatState.shieldRaised &&
        (!rt._evadePlan || Boolean(rt._shelterState.active));
      if (
        !rt._eatingLock.eating &&
        !windowOpen &&
        (!hasActiveGoal || emergencyEat) &&
        shouldTriggerAutoEat(rt.health, rt.food, { idleSafeHeal, bot })
      ) {
        const eatRes = await performAutoEat(bot, rt._eatingLock, {
          health: rt.health,
          food: rt.food,
          eatTimeoutMs: rt.eatTimeoutMs,
          hasActiveGoal,
          emergency: emergencyEat,
          idleSafeHeal,
          onBeforeEat: () => combat.lowerShield(bot, rt._combatState),
        });
        ateInTick = Boolean(eatRes?.ate);
        rt._refreshFromBot();
      }
      if (bot.inventory) {
        const safeFoodCount = countSafeFood(bot);
        const fullySatiatedWithReserve =
          safeFoodCount >= 1 &&
          !ateInTick &&
          rt.food !== null &&
          rt.food >= 20 &&
          (rt.health === null || rt.health >= 20);
        if (safeFoodCount <= LOW_FOOD_THRESHOLD && !fullySatiatedWithReserve) {
          const nowMs = rt.nowFn();
          const prevLowFoodSafeCount =
            typeof rt._lastLowFoodSafeCount === "number" && Number.isFinite(rt._lastLowFoodSafeCount)
              ? rt._lastLowFoodSafeCount
              : null;
          const reserveDropped =
            prevLowFoodSafeCount !== null && safeFoodCount < prevLowFoodSafeCount;
          const wellFed = rt.food !== null && rt.food >= 18;
          const wellFedAndHealthy = wellFed && (rt.health === null || rt.health >= 18);
          const hasReserveNotHungry =
            safeFoodCount >= 1 && rt.food !== null && rt.food >= 15 && !reserveDropped;
          const useLongCooldown =
            rt._lastLowFoodAtMs > -Infinity &&
            (wellFedAndHealthy || (!reserveDropped && (wellFed || hasReserveNotHungry)));
          const effectiveCooldownMs = useLongCooldown
            ? Math.max(rt.lowFoodCooldownMs, 20 * 60_000)
            : rt.lowFoodCooldownMs;
          if (nowMs - rt._lastLowFoodAtMs >= effectiveCooldownMs) {
            const imp =
              safeFoodCount === 0 && rt.food !== null && rt.food <= 10 ? "high" : "normal";
            const emitted = rt._emitMilestone("mc_low_food", imp, {
              food: rt.food,
              health: rt.health,
              safe_food_count: safeFoodCount,
              dimension: rt.dimension || "overworld",
            });
            if (emitted) {
              rt._lastLowFoodAtMs = nowMs;
              rt._lastLowFoodSafeCount = safeFoodCount;
            }
          }
        }
      }
    }

    if (
      rt.config.mcAutoEquip !== false &&
      !rt._eatingLock.eating &&
      !rt._activeGoalCancel &&
      !bot.currentWindow &&
      bot.inventory
    ) {
      const equipped = await autoEquipBestGear(bot, {
        includeShield: true,
        dimension: rt.dimension,
      });
      if (equipped.length > 0) {
        rt._refreshFromBot();
        rt._emitSnapshot();
      }
    }

    if (
      !rt._activeGoalCancel &&
      !rt._eatingLock.eating &&
      !rt._shelterState.active &&
      !rt._hazardState.activeHazard &&
      !rt._evadePlan &&
      !rt._combatState.retreating
    ) {
      const torchRes = await tryAutoPlaceTorch(bot, rt._autoTorchState, {
        nowMs: rt.nowFn(),
        timeOfDay: rt.timeOfDay,
        sheltered: rt._shelterState.active,
        eating: rt._eatingLock.eating,
        cooldownMs: rt.autoTorchCooldownMs,
      });
      if (torchRes.placed) {
        if (Array.isArray(torchRes.pos)) {
          rt._recordOwnPlacedPos(torchRes.pos);
        }
        rt._refreshFromBot();
      }
    }

    if (
      !rt._activeGoalCancel &&
      !rt._eatingLock.eating &&
      !rt._shelterState.active &&
      !rt._hazardState.activeHazard &&
      !rt._evadePlan &&
      !rt._combatState.retreating &&
      bot.inventory &&
      (typeof bot.toss === "function" || typeof bot.tossStack === "function")
    ) {
      const nowDropMs = rt.nowFn();
      const curFreeSlots = collectInventorySnapshot(bot).free_slots;
      if (
        curFreeSlots !== null &&
        curFreeSlots <= 3 &&
        nowDropMs - rt._lastAutoDropJunkAtMs >= rt.autoDropJunkCooldownMs &&
        !isCrampedEnclosedSpace(bot, { inShelter: false })
      ) {
        rt._lastAutoDropJunkAtMs = nowDropMs;
        const dropRes = await executeDropJunkAction(
          bot,
          { max_stacks: 3 },
          {
            inShelter: false,
            isCramped: false,
            targetFreeSlots: 4,
            tossDelayMs: rt.dropJunkTossDelayMs,
          },
        );
        if (dropRes.ok) {
          rt._refreshFromBot();
          rt._emitSnapshot();
        }
      }
    }
  } catch {
    // Never crash survival reflex tick
  } finally {
    rt._survivalTickRunning = false;
  }
}

export function triggerUrgentEat(rt) {
  const bot = rt.bot;
  if (
    rt.config.mcAutoEat === false ||
    rt._eatingLock.eating ||
    !rt.connected ||
    !bot ||
    bot.currentWindow ||
    rt.paused ||
    rt._stopped
  ) {
    return;
  }
  void performAutoEat(bot, rt._eatingLock, {
    health: rt.health,
    food: rt.food,
    eatTimeoutMs: rt.eatTimeoutMs,
    hasActiveGoal: Boolean(rt._activeGoalCancel),
    emergency: true,
    onBeforeEat: () => combat.lowerShield(bot, rt._combatState),
  })
    .then(() => {
      if (rt.connected && rt.bot === bot) {
        rt._refreshFromBot();
      }
    })
    .catch(() => {});
}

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
