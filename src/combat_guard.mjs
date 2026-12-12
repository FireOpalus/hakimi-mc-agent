import vec3 from "vec3";
import pathfinderPkg from "mineflayer-pathfinder";
import { normalizeCanonicalItemId } from "./protocol.mjs";
import {
  equipBestWeapon,
  extractCanonicalItemName,
  getWeaponAttackCooldownMs,
} from "./survival.mjs";
import {
  AVOID_HIGH_DANGER_RADIUS,
  CREEPER_EVADE_RADIUS,
  CREEPER_SAFE_DISTANCE,
  CREEPER_SHIELD_CORNERED_DISTANCE,
  MAX_LEASH_FROM_PLAYER,
  MELEE_FLEE_DISTANCE,
  MELEE_REACH,
  RANGED_FLEE_DISTANCE,
  RESUME_HEALTH_THRESHOLD,
  RETREAT_HEALTH_THRESHOLD,
  SHIELD_APPROACH_BLOCK_MS,
  SHIELD_APPROACH_CYCLE_MS,
  SHIELD_POST_HIT_WINDOW_MS,
  distanceBetween,
} from "./combat_constants.mjs";
import {
  classifyCombatEntity,
  isCreeperFusing,
  isRangedHostileEntity,
  isRangedShieldEntity,
} from "./combat_entities.mjs";
import {
  findGuardTargetHostile,
  findNearestAnyHostile,
  findNearestAvoidMob,
  findNearestCreeper,
} from "./combat_threats.mjs";
import {
  applyNoDigMovements,
  computeRetreatTarget,
  hasShieldEquipped,
  lowerShield,
  raiseShield,
  updateEvadeShieldDefense,
} from "./combat_defense.mjs";

const { goals } = pathfinderPkg;
const { GoalFollow, GoalNearXZ } = goals;

export async function runGuardCombatStep({
  bot,
  combatState,
  guardedPlayer = null,
  health = null,
  food = null,
  nowMs,
  autoEquip = true,
  eating = false,
  lookAtEntityFn = null,
  scoreSpotFn = null,
  checkColumnDryness = null,
  onNeedHealEat = null,
  onCreeperAlert = null,
  onRetreatAlert = null,
}) {
  const origin = bot?.entity?.position;
  if (!origin) return { handled: false, inCombat: false };

  const playerPos = guardedPlayer?.entity?.position ?? null;
  const retreatOpts = { bot, scoreSpotFn, checkColumnDryness };

  // 0. Low-health retreat & heal hysteresis (<= 7 retreat, >= 12 resume)
  if (typeof health === "number" && Number.isFinite(health)) {
    if (health <= RETREAT_HEALTH_THRESHOLD) {
      combatState.retreating = true;
    } else if (combatState.retreating && health >= RESUME_HEALTH_THRESHOLD) {
      combatState.retreating = false;
    }
  }

  if (combatState.retreating) {
    combatState.activeTargetId = null;
    combatState.approachShieldStartMs = -Infinity;
    const nearestThreat = findNearestAnyHostile(bot, 12, combatState, nowMs);
    const shieldRes = updateEvadeShieldDefense({
      bot,
      combatState,
      nowMs,
      eating,
      lookAtEntityFn,
      isFleeing: Boolean(nearestThreat),
    });
    if (nearestThreat) {
      const dest = computeRetreatTarget(
        origin,
        nearestThreat.entity.position,
        10,
        playerPos,
        retreatOpts,
      );
      applyNoDigMovements(bot);
      try {
        bot.pathfinder?.setGoal?.(new GoalNearXZ(dest.x, dest.z, 2), true);
      } catch {
        // Ignore pathfinder errors
      }
    }
    if (typeof onRetreatAlert === "function") {
      onRetreatAlert({ health, food });
    }
    if (typeof onNeedHealEat === "function" && (food === null || food < 20)) {
      onNeedHealEat();
    }
    return {
      handled: true,
      inCombat: false,
      action: "retreat_heal",
      shieldRaised: shieldRes.raised,
      activity: shieldRes.raised ? "举盾撤退回血" : "残血撤退回血",
    };
  }

  // 1. Creeper safe standoff (>= 7.5 blocks, NEVER melee! Keep shield raised if < 5m or fusing!)
  const creeper = findNearestCreeper(bot, CREEPER_SAFE_DISTANCE);
  if (creeper) {
    combatState.activeTargetId = null;
    combatState.approachShieldStartMs = -Infinity;
    const corneredOrFusing =
      creeper.dist < CREEPER_SHIELD_CORNERED_DISTANCE || isCreeperFusing(creeper.entity);
    if (corneredOrFusing && hasShieldEquipped(bot) && !eating) {
      if (typeof lookAtEntityFn === "function") {
        lookAtEntityFn(bot, creeper.entity);
      }
      raiseShield(bot, combatState);
    } else {
      lowerShield(bot, combatState);
    }
    const dest = computeRetreatTarget(
      origin,
      creeper.entity.position,
      12,
      playerPos,
      retreatOpts,
    );
    applyNoDigMovements(bot);
    try {
      bot.pathfinder?.setGoal?.(new GoalNearXZ(dest.x, dest.z, 2), true);
    } catch {
      // Ignore pathfinder errors
    }
    if (typeof onCreeperAlert === "function") {
      onCreeperAlert(creeper);
    }
    return {
      handled: true,
      inCombat: false,
      action: "creeper_standoff",
      creeper,
      shieldRaised: combatState.shieldRaised,
      activity: combatState.shieldRaised ? "举盾防苦力怕" : "远离苦力怕",
    };
  }

  // 2. Avoid high-danger mobs (warden, ravager, piglin_brute, provoked zombified_piglin)
  const avoidMob = findNearestAvoidMob(bot, AVOID_HIGH_DANGER_RADIUS, combatState, nowMs);
  if (avoidMob) {
    lowerShield(bot, combatState);
    combatState.activeTargetId = null;
    combatState.approachShieldStartMs = -Infinity;
    const dest = computeRetreatTarget(
      origin,
      avoidMob.entity.position,
      14,
      playerPos,
      retreatOpts,
    );
    applyNoDigMovements(bot);
    try {
      bot.pathfinder?.setGoal?.(new GoalNearXZ(dest.x, dest.z, 2), true);
    } catch {
      // Ignore pathfinder errors
    }
    return {
      handled: true,
      inCombat: false,
      action: "avoid_danger",
      avoidMob,
      activity: "避开高危怪物",
    };
  }

  // 3. Enforce max leash distance (<= 14 blocks from guarded player)
  if (playerPos && distanceBetween(origin, playerPos) > MAX_LEASH_FROM_PLAYER) {
    lowerShield(bot, combatState);
    combatState.activeTargetId = null;
    combatState.approachShieldStartMs = -Infinity;
    applyNoDigMovements(bot);
    try {
      bot.pathfinder?.setGoal?.(new GoalFollow(guardedPlayer.entity, 3), true);
    } catch {
      // Ignore pathfinder errors
    }
    return {
      handled: true,
      inCombat: false,
      action: "leash_return",
      activity: `归队护卫:${guardedPlayer.username}`,
    };
  }

  // 4. Engage valid hostile within guard (<=10) / self-defense (<=7) & leash (<=14)
  const target = findGuardTargetHostile(bot, guardedPlayer, combatState, nowMs);
  if (!target) {
    lowerShield(bot, combatState);
    combatState.activeTargetId = null;
    combatState.approachShieldStartMs = -Infinity;
    return { handled: false, inCombat: false };
  }

  // Re-verify safety classification immediately before any engagement
  if (classifyCombatEntity(target.entity, bot, combatState, nowMs) !== "engageable") {
    lowerShield(bot, combatState);
    combatState.activeTargetId = null;
    combatState.approachShieldStartMs = -Infinity;
    return { handled: false, inCombat: false };
  }

  const nextTargetId = target.entity.id ?? target.name;
  if (combatState.activeTargetId !== nextTargetId) {
    combatState.approachShieldStartMs = -Infinity;
  }
  combatState.activeTargetId = nextTargetId;
  let weaponName = extractCanonicalItemName(bot.heldItem);
  if (autoEquip && !eating) {
    weaponName = await equipBestWeapon(bot);
  }
  const cooldownMs = getWeaponAttackCooldownMs(weaponName);
  const isRangedSkeleton = isRangedShieldEntity(target.entity, bot, target.dist, combatState, nowMs);
  const shieldReady = hasShieldEquipped(bot);

  if (target.dist > MELEE_REACH) {
    if (isRangedSkeleton && shieldReady && !eating) {
      // Pulsed shield approach: block incoming shot windows, sprint/walk normally between shots
      // instead of permanently crawling at 30% shield-sneak speed!
      if (!Number.isFinite(combatState.approachShieldStartMs)) {
        combatState.approachShieldStartMs = nowMs;
      }
      const recentlyHit =
        Number.isFinite(combatState.lastDamageAtMs) &&
        nowMs - combatState.lastDamageAtMs >= 0 &&
        nowMs - combatState.lastDamageAtMs <= SHIELD_POST_HIT_WINDOW_MS;
      const cycleElapsed =
        Math.max(0, nowMs - combatState.approachShieldStartMs) % SHIELD_APPROACH_CYCLE_MS;
      const shouldBlockShot = recentlyHit || cycleElapsed < SHIELD_APPROACH_BLOCK_MS;
      if (shouldBlockShot) {
        if (typeof lookAtEntityFn === "function") {
          lookAtEntityFn(bot, target.entity);
        }
        raiseShield(bot, combatState);
      } else {
        lowerShield(bot, combatState);
        try {
          bot.setSprinting?.(true);
        } catch {
          // Ignore sprint errors
        }
      }
    } else {
      lowerShield(bot, combatState);
      if (typeof lookAtEntityFn === "function") {
        lookAtEntityFn(bot, target.entity);
      }
    }
    applyNoDigMovements(bot);
    try {
      bot.pathfinder?.setGoal?.(new GoalFollow(target.entity, 2), true);
    } catch {
      // Ignore pathfinder errors
    }
    return {
      handled: true,
      inCombat: true,
      action: "approach_hostile",
      attacked: false,
      shieldRaised: combatState.shieldRaised,
      target,
      cooldownMs,
      activity: `护卫迎击:${target.name}`,
    };
  }

  combatState.approachShieldStartMs = -Infinity;
  if (typeof lookAtEntityFn === "function") {
    lookAtEntityFn(bot, target.entity);
  }

  // Within melee reach: enforce 1.9+ attack speed cooldown (sword ~625ms, axe ~1000ms)
  const elapsed = nowMs - combatState.lastAttackAtMs;
  if (elapsed >= cooldownMs && !eating) {
    if (classifyCombatEntity(target.entity, bot, combatState, nowMs) !== "engageable") {
      lowerShield(bot, combatState);
      return { handled: false, inCombat: false };
    }
    lowerShield(bot, combatState);
    if (typeof bot.attack === "function") {
      try {
        bot.attack(target.entity);
        combatState.lastAttackAtMs = nowMs;
      } catch {
        // Ignore attack errors
      }
    }
    return {
      handled: true,
      inCombat: true,
      action: "attack_hostile",
      attacked: true,
      target,
      cooldownMs,
      activity: `护卫迎击:${target.name}`,
    };
  }

  if (isRangedSkeleton && shieldReady && !eating) {
    raiseShield(bot, combatState);
  }
  return {
    handled: true,
    inCombat: true,
    action: "combat_cooldown",
    attacked: false,
    target,
    cooldownMs,
    activity: `护卫迎击:${target.name}`,
  };
}
