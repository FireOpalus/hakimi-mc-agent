import vec3 from "vec3";
import pathfinderPkg from "mineflayer-pathfinder";
import { normalizeCanonicalItemId } from "./protocol.mjs";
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
import { checkShelter } from "./shelter_planning.mjs";
import { executeShelterAction, shelterExitThreat } from "./world_actions.mjs";
import {
  advanceNavEpoch,
  hasPickaxeInInventory,
  isNaturalRockBlock,
  isNaturalSoftBlock,
  isProtectedFromModification,
} from "./navigation.mjs";
import * as combat from "./combat.mjs";
import { checkColumnDryness, computeTimeOfDay, findNearestDryLand, hasOtherPlayer, isBotInWater, readNonNegativeFinite } from "./perception.mjs";
import {
  checkActiveGoalThreatInterrupt,
  findEvadeThreats,
  runSurvivalDefenseStep,
} from "./defense.mjs";

export * from "./reflex_companion.mjs";

const { goals } = pathfinderPkg;
const { GoalNear, GoalNearXZ } = goals;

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

function tryWalkOutOfHazard(rt, bot, hazard) {
  const now = rt.nowFn();
  if (rt._activeGoalCancel || rt._evadePlan || now - rt._hazardState.lastEscapeAtMs < 2_000) return;
  const target = findSafeHazardEscapeTarget(bot, hazard, rt.dimension);
  if (!target) return;
  rt._hazardState.lastEscapeAtMs = now;
  rt._navEpoch = advanceNavEpoch(bot) || (rt._navEpoch || 0) + 1;
  combat.applyNoDigMovements(bot);
  try {
    bot.pathfinder?.setGoal?.(new GoalNearXZ(target.x, target.z, 0), false);
  } catch {
    // Re-evaluate on the next escape attempt.
  }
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
    checkShelter(bot, rt._shelterState);
    const hazard = detectEnvironmentHazards(bot);
    if (hazard.severity >= 2 && rt._activeGoalMeta?.interruptable) {
      rt._activeGoalMeta.interrupt("interrupted_by_hazard");
    }
    rt._hazardState.activeHazard = hazard.hazard || "";

    if (hazard.hazard === "hazard_water") {
      try {
        bot.setControlState?.("jump", true);
        rt._waterFloatState.floating = true;
        rt._hazardState.jumpHeld = true;
      } catch {
        // Ignore jump errors
      }
      // Floating alone cannot escape a submerged overhang.
      tryWalkOutOfHazard(rt, bot, hazard);
    } else if (hazard.hazard === "hazard_suffocation" || hazard.hazard === "suffocation") {
      if (rt._activeGoalCancel) {
        rt._navEpoch = advanceNavEpoch(bot) || (rt._navEpoch || 0) + 1;
        rt._cancelActiveGoal();
      }
      const origin = bot.entity?.position;
      if (origin && typeof bot.blockAt === "function" && typeof bot.dig === "function") {
        const bx = Math.floor(origin.x ?? 0);
        const by = Math.floor(origin.y ?? 0);
        const bz = Math.floor(origin.z ?? 0);
        const headPos = vec3(bx, by + 1, bz);
        const headBlk = bot.blockAt(headPos);
        const headName = normalizeCanonicalItemId(headBlk?.name);
        const canDigHere = () => !isProtectedFromModification(bot, headPos, {
          ignorePositions: rt._ownPlacedPositions,
        });
        if (headName && canDigHere() && (isNaturalSoftBlock(headName) ||
            (isNaturalRockBlock(headName) && hasPickaxeInInventory(bot)))) {
          try {
            await equipBestHarvestTool(bot, headBlk);
            const fresh = bot.blockAt(headPos);
            const feet = bot.entity?.position;
            if (fresh?.name === headBlk.name && feet && Math.floor(feet.x) === bx &&
                Math.floor(feet.y) === by && Math.floor(feet.z) === bz && canDigHere()) {
              await bot.dig(fresh);
            }
          } catch {
            // Try moving instead if the block is protected or cannot be broken.
          }
        }
        if (detectEnvironmentHazards(bot).hazard === "hazard_suffocation") {
          tryWalkOutOfHazard(rt, bot, hazard);
        }
      }
      rt.activity = "脱离窒息";
    } else if (hazard.hazard === "hazard_fire") {
      // Cancel active goals on severity >= 2 (fire, magma_block, lava), not just severity >= 3.
      if (hazard.severity >= 2 && rt._activeGoalCancel) {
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
      if (rt._activeGoalCancel) {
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
      (rt._shelterState.active || rt._shelterState.exitPending) &&
      rt._shelterState.exitAttempts < 2 &&
      rt._shelterState.nextExitMs <= nowTickMs &&
      rt.timeOfDay === "day" &&
      !rt._activeGoalCancel &&
      !rt._eatingLock.eating
    ) {
      if (!shelterExitThreat(bot, rt._combatState, nowTickMs)) {
        rt._shelterState.exitAttempts++;
        rt._shelterState.nextExitMs = nowTickMs + 10_000;
        await rt._runBoundedGoal("shelter", 12_000, signal => executeShelterAction(
          bot,
          { mode: "exit" },
          {
            signal,
            shelterState: rt._shelterState,
            combatState: rt._combatState,
            nowMs: nowTickMs,
            timeOfDay: rt.timeOfDay,
            gotoGoal: (goal, sig) =>
              rt._gotoGoal(goal, sig, {
                allowRockEscape: false,
                profileOpts: { thinkTimeout: 1_200, searchRadius: 20 },
              }),
            autoEquip: rt.config.mcAutoEquip !== false,
            ownPlacedPositions: rt._ownPlacedPositions,
          },
        ));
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
          rt._recordOwnPlacedPos(torchRes.pos, torchRes.item);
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
