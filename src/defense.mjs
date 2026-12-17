import pathfinderPkg from "mineflayer-pathfinder";
import { normalizeCanonicalItemId, sanitizeMcText } from "./protocol.mjs";
import { detectEnvironmentalHazard } from "./survival.mjs";
import { advanceNavEpoch } from "./navigation.mjs";
import * as combat from "./combat.mjs";
import {
  checkColumnDryness,
  distanceBetween,
  findNearestDryLand,
  isBotInWater,
  roundCoord,
  vecToTuple,
} from "./perception.mjs";

const { goals } = pathfinderPkg;
const { GoalNearXZ } = goals;

export function lookAtEntity(rt, bot, entity) {
  if (!bot || typeof bot.lookAt !== "function" || !entity?.position) return;
  const nowMs = rt.nowFn();
  if (
    normalizeCanonicalItemId(String(entity.name || "")) === "enderman" &&
    !combat.isEndermanProvoked(entity, rt._combatState, nowMs)
  ) {
    return;
  }
  const pos = entity.position;
  const eyeTarget =
    typeof pos.offset === "function"
      ? pos.offset(0, 1.62, 0)
      : { x: pos.x ?? 0, y: (pos.y ?? 0) + 1.62, z: pos.z ?? 0 };
  if (combat.isLookTargetNearNeutralEnderman(bot, eyeTarget, { combatState: rt._combatState, nowMs })) {
    return;
  }
  try {
    const res = bot.lookAt(eyeTarget, true);
    if (res && typeof res.catch === "function") {
      res.catch(() => {});
    }
  } catch {
    // Ignore lookAt errors
  }
}

export function findNearestAllowedPlayer(rt, bot) {
  if (!bot?.entity?.position || rt.config.mcAllowedPlayers.size === 0) return null;
  const origin = bot.entity.position;
  let best = null;
  for (const p of Object.values(bot.players || {})) {
    if (!p || !p.username || p.username === bot.username || !p.entity?.position) continue;
    if (!rt.config.mcAllowedPlayers.has(p.username.toLowerCase())) continue;
    const dist = distanceBetween(origin, p.entity.position);
    if (!best || dist < best.dist) {
      best = { player: p, dist };
    }
  }
  return best;
}

export function findGuardedPlayer(rt, bot) {
  if (!bot?.entity?.position || rt.config.mcAllowedPlayers.size === 0) return null;
  if (rt.guardTarget) {
    const targetLower = rt.guardTarget.toLowerCase();
    if (rt.config.mcAllowedPlayers.has(targetLower)) {
      for (const p of Object.values(bot.players || {})) {
        if (
          p &&
          typeof p.username === "string" &&
          p.username.toLowerCase() === targetLower &&
          p.username !== bot.username &&
          p.entity?.position
        ) {
          return { player: p, dist: distanceBetween(bot.entity.position, p.entity.position) };
        }
      }
    }
  }
  return findNearestAllowedPlayer(rt, bot);
}

function isThreatEntity(ent, bot, combatState, nowMs) {
  if (!ent || ent === bot.entity || !ent.position) return false;
  const name = normalizeCanonicalItemId(String(ent.name || ""));
  if (!name) return false;
  if (name === "enderman" && !combat.isEndermanProvoked(ent, combatState, nowMs)) return false;
  if (typeof combat.classifyCombatEntity === "function") {
    const cls = combat.classifyCombatEntity(ent, bot, combatState, nowMs);
    if (cls === "engageable" || cls === "creeper" || cls === "avoid") {
      return true;
    }
    return false;
  }
  return combat.HOSTILE_MOBS.has(name);
}

export function findNearestHostile(rt, bot, maxDist = combat.MELEE_EVADE_RADIUS, nowMs = rt.nowFn()) {
  if (!bot?.entity?.position) return null;
  const origin = bot.entity.position;
  let best = null;
  for (const ent of Object.values(bot.entities || {})) {
    if (!isThreatEntity(ent, bot, rt._combatState, nowMs)) continue;
    const name = normalizeCanonicalItemId(String(ent.name || ""));
    const dist = distanceBetween(origin, ent.position);
    if (dist <= maxDist && (!best || dist < best.dist)) {
      best = { entity: ent, name, dist };
    }
  }
  return best;
}

export function findEvadeThreats(rt, bot, nowMs = rt.nowFn()) {
  if (!bot?.entity?.position) return null;
  const origin = bot.entity.position;
  const threats = [];
  let nearest = null;
  let hasRanged = false;
  let hasAerial = false;
  // At night or when badly hurt, react before an unobstructed melee
  // hostile can close the gap while we collect food or dig a shelter.
  const earlyRetreat = rt.combatMode === "evade" &&
    (rt.timeOfDay === "night" || rt.timeOfDay === "sunset" ||
     (Number.isFinite(bot.health) && bot.health <= 10));

  for (const ent of Object.values(bot.entities || {})) {
    if (!isThreatEntity(ent, bot, rt._combatState, nowMs)) continue;
    const name = normalizeCanonicalItemId(String(ent.name || ""));
    const dist = distanceBetween(origin, ent.position);
    const isRanged = combat.isRangedHostileEntity(ent, bot, dist);
    const isAerial = combat.isAerialHostileEntity(ent);
    const radius =
      name === "creeper"
        ? combat.CREEPER_EVADE_RADIUS
        : isAerial
          ? combat.AERIAL_EVADE_RADIUS
          : isRanged
            ? combat.RANGED_EVADE_RADIUS
            : combat.MELEE_EVADE_RADIUS;
    if (dist <= (earlyRetreat ? Math.max(14, radius) : radius)) {
      if (
        name !== "enderman" &&
        !combat.AVOID_ALWAYS_MOBS.has(name) &&
        combat.isEntityOccludedForThreat(bot, ent, dist)
      ) {
        continue;
      }
      const entry = { entity: ent, name, dist, isRanged, isAerial };
      threats.push(entry);
      if (isRanged) hasRanged = true;
      if (isAerial) hasAerial = true;
      if (!nearest || dist < nearest.dist) {
        nearest = entry;
      }
    }
  }
  if (threats.length === 0) return null;

  let sumX = 0;
  let sumZ = 0;
  for (const t of threats) {
    sumX += t.entity.position.x ?? 0;
    sumZ += t.entity.position.z ?? 0;
  }
  return {
    threats,
    nearest,
    hasRanged,
    hasAerial,
    centroid: { x: sumX / threats.length, z: sumZ / threats.length },
  };
}

export function computeFleeTarget(rt, origin, threatInfo, allowed = null, angleDeg = 0, bot = rt.bot) {
  const fleeDist =
    threatInfo.hasRanged || threatInfo.hasAerial ? combat.RANGED_FLEE_DISTANCE : combat.MELEE_FLEE_DISTANCE;
  const ox = origin.x ?? 0;
  const oy = origin.y ?? 64;
  const oz = origin.z ?? 0;
  const dx = ox - (threatInfo.centroid.x ?? 0);
  const dz = oz - (threatInfo.centroid.z ?? 0);
  const len = Math.hypot(dx, dz);
  const baseDirX = len > 0.05 ? dx / len : 1;
  const baseDirZ = len > 0.05 ? dz / len : 0;

  const projectDir = (deg, dist) => {
    let dirX = baseDirX;
    let dirZ = baseDirZ;
    if (deg !== 0) {
      const rad = (deg * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      dirX = baseDirX * cos - baseDirZ * sin;
      dirZ = baseDirX * sin + baseDirZ * cos;
    }
    return {
      tx: Math.round(ox + dirX * dist),
      tz: Math.round(oz + dirZ * dist),
    };
  };

  let { tx, tz } = projectDir(angleDeg, fleeDist);
  let pickedAllowed = false;
  if (
    angleDeg === 0 &&
    allowed &&
    allowed.dist <= 24 &&
    distanceBetween(allowed.player.entity.position, threatInfo.nearest.entity.position) >
      threatInfo.nearest.dist + 2
  ) {
    const ax = Math.round(allowed.player.entity.position.x ?? tx);
    const az = Math.round(allowed.player.entity.position.z ?? tz);
    const allowedCol = bot ? checkColumnDryness(bot, ax, az, oy) : { dry: true };
    if (allowedCol.dry) {
      tx = ax;
      tz = az;
      pickedAllowed = true;
    }
  }

  if (!pickedAllowed && bot && typeof bot.blockAt === "function") {
    const primaryCol = checkColumnDryness(bot, tx, tz, oy);
    if (!primaryCol.dry) {
      const probeAngles = [0, 30, -30, 60, -60, 90, -90, 120, -120];
      const probeDists = [
        fleeDist,
        Math.max(8, fleeDist - 6),
        Math.max(6, Math.round(fleeDist * 0.5)),
      ];
      let foundDry = null;
      outer: for (const dist of probeDists) {
        for (const offsetDeg of probeAngles) {
          const cand = projectDir(angleDeg + offsetDeg, dist);
          const col = checkColumnDryness(bot, cand.tx, cand.tz, oy);
          if (col.dry && !col.liquid) {
            foundDry = cand;
            break outer;
          }
        }
      }
      if (foundDry) {
        tx = foundDry.tx;
        tz = foundDry.tz;
      } else if (isBotInWater(rt, bot)) {
        const dryShore = findNearestDryLand(bot, 27);
        if (
          dryShore &&
          (!threatInfo.nearest?.entity?.position ||
            distanceBetween(dryShore, threatInfo.nearest.entity.position) > 4.5)
        ) {
          tx = dryShore.x;
          tz = dryShore.z;
        }
      }
    }
  }

  return { tx, tz, fleeDist };
}

export function isDefenseActivityActive(rt) {
  return Boolean(
    rt._evadePlan ||
      rt._combatState.retreating ||
      rt._combatState.shieldRaised ||
      rt._combatState.activeTargetId !== null ||
      rt.activity === "远离苦力怕" ||
      rt.activity === "躲避怪物" ||
      rt.activity === "举盾躲避",
  );
}

export function handleCreeperAlert(rt, creeper, nearbyPlayer) {
  const nowMs = rt.nowFn();
  rt._emitMilestone("mc_creeper_alert", "high", {
    distance: roundCoord(creeper.dist),
    pos: vecToTuple(creeper.entity?.position),
    dimension: rt.dimension || "overworld",
    combat_mode: rt.combatMode,
    action: "retreat_standoff",
  });
  if (nearbyPlayer && nowMs - rt._lastHostileAlertAtMs >= rt.hostileAlertCooldownMs) {
    if (rt._tryCompanionChat("小心！旁边有苦力怕，我先拉远距离躲开喵~")) {
      rt._lastHostileAlertAtMs = nowMs;
    }
  }
}

export function handleCombatRetreatAlert(rt, { health, food }) {
  rt._emitMilestone("mc_combat_retreat", "high", {
    health,
    food,
    reason: "low_health",
    resume_health: 12,
    dimension: rt.dimension || "overworld",
  });
}

export function interruptActiveGoalForSurvival(
  rt,
  reason,
  { threatMob = "", nowMs = rt.nowFn(), runDefense = true } = {},
) {
  const meta = rt._activeGoalMeta;
  if (
    !meta ||
    !meta.interruptable ||
    !rt.connected ||
    !rt.bot ||
    rt.paused ||
    rt._stopped ||
    rt._shelterState.active
  ) {
    return false;
  }
  // Advance navigation epoch BEFORE aborting the goal so the aborted goal's async cleanup
  // cannot wipe out the new defense/flee goal or overwrite COMBAT_NODIG with CRUISE_WALK.
  rt._navEpoch = advanceNavEpoch(rt.bot) || (rt._navEpoch || 0) + 1;

  const didInterrupt = meta.interrupt(reason, { threatMob });
  if (!didInterrupt) return false;
  if (runDefense) {
    void runImmediateSurvivalDefense(rt, nowMs);
  }
  return true;
}

export async function runImmediateSurvivalDefense(rt, nowMs = rt.nowFn()) {
  const bot = rt.bot;
  if (!rt.connected || !bot || rt.paused || rt._stopped || rt._activeGoalCancel) {
    return;
  }
  if (rt._companionTickRunning) return;
  rt._companionTickRunning = true;
  try {
    await runSurvivalDefenseStep(rt, bot, nowMs);
  } catch {
    // Never crash survival defense response
  } finally {
    rt._companionTickRunning = false;
  }
}

export function checkActiveGoalThreatInterrupt(rt, bot, nowMs = rt.nowFn(), { runDefense = true } = {}) {
  if (
    !bot ||
    !rt.connected ||
    rt.paused ||
    rt._stopped ||
    rt._shelterState.active ||
    !rt._activeGoalMeta?.interruptable
  ) {
    return false;
  }
  combat.observeEndermanBehavior(bot, rt._combatState, { nowMs });
  const threat = combat.findCriticalGoalInterruptThreat(bot, {
    combatState: rt._combatState,
    nowMs,
    activeGoal: rt._activeGoalMeta,
  });
  if (!threat) return false;
  return interruptActiveGoalForSurvival(rt, "interrupted_by_threat", {
    threatMob: threat.name,
    nowMs,
    runDefense,
  });
}

export function handleDamageInterrupt(
  rt,
  bot,
  { damage = 0, newHealth = null, attacker = null, fromHurtEvent = false } = {},
) {
  if (!bot || !rt.connected || rt.paused || rt._stopped) return false;
  const nowMs = rt.nowFn();
  rt._combatState.lastDamageAtMs = nowMs;
  combat.recordBotHurtEndermanAggro(bot, rt._combatState, { nowMs, attacker });
  combat.observeEndermanBehavior(bot, rt._combatState, { nowMs });

  if (rt._shelterState.active && (damage > 0 || fromHurtEvent)) {
    rt._shelterState.active = false;
    rt._shelterState.exitPending = true;
  }
  if (!rt._activeGoalMeta?.interruptable || rt._shelterState.active) {
    return false;
  }
  const nearbyThreat = combat.hasNearbyHostileOrProjectile(bot, {
    combatState: rt._combatState,
    nowMs,
  });
  const hazard = detectEnvironmentalHazard(bot);
  const attackerName = attacker ? normalizeCanonicalItemId(String(attacker.name || "")) : "";
  const isFalling = typeof bot.entity?.velocity?.y === "number" && bot.entity.velocity.y <= -0.45;
  const isStarving = typeof rt.food === "number" && rt.food <= 0;
  const nonEnvSignificantHit =
    hazard.severity === 0 &&
    !isFalling &&
    !isStarving &&
    (fromHurtEvent || damage >= 2 || (newHealth !== null && newHealth <= 10));

  if (!attackerName && !nearbyThreat && !nonEnvSignificantHit) {
    return false;
  }

  return interruptActiveGoalForSurvival(rt, "interrupted_by_damage", {
    threatMob: attackerName || nearbyThreat?.name || "",
    nowMs,
    runDefense: true,
  });
}

export async function runSurvivalDefenseStep(rt, bot, nowMs = rt.nowFn()) {
  const origin = bot?.entity?.position;
  if (!origin) return { handled: false };
  if (rt._shelterState.active) {
    rt.activity = "掩体避险";
    return { handled: true };
  }

  combat.observeEndermanBehavior(bot, rt._combatState, { nowMs });
  const allowed =
    rt.combatMode === "guard"
      ? findGuardedPlayer(rt, bot)
      : findNearestAllowedPlayer(rt, bot);

  if (rt.combatMode === "guard") {
    const combatRes = await combat.runGuardCombatStep({
      bot,
      combatState: rt._combatState,
      guardedPlayer: allowed?.player ?? null,
      health: rt.health,
      food: rt.food,
      nowMs,
      autoEquip: rt.config.mcAutoEquip !== false,
      eating: rt._eatingLock.eating,
      lookAtEntityFn: (b, e) => lookAtEntity(rt, b, e),
      checkColumnDryness: (x, z, y) => checkColumnDryness(bot, x, z, y),
      onNeedHealEat: () => rt._triggerUrgentEat(),
      onCreeperAlert: (creeper) => handleCreeperAlert(rt, creeper, allowed?.player ?? null),
      onRetreatAlert: (info) => handleCombatRetreatAlert(rt, info),
    });
    if (combatRes.handled) {
      rt._followingPlayer = null;
      rt.activity = sanitizeMcText(combatRes.activity, 64) || "护卫警戒";
      if (combatRes.inCombat) {
        rt._scheduleCombatMicroTick(combatRes.cooldownMs);
      } else {
        rt._clearCombatMicroTimer();
      }
      return { handled: true };
    }
    rt._clearCombatMicroTimer();
    return { handled: false, allowed };
  }

  rt._clearCombatMicroTimer();
  const creeper = combat.findNearestCreeper(bot, combat.CREEPER_EVADE_RADIUS, {
    ignoreOccluded: true,
  });
  if (creeper) {
    const cornered =
      creeper.dist < combat.CREEPER_SHIELD_CORNERED_DISTANCE ||
      combat.isCreeperFusing(creeper.entity);
    if (cornered && combat.hasShieldEquipped?.(bot) && !rt._eatingLock.eating) {
      lookAtEntity(rt, bot, creeper.entity);
      combat.raiseShield?.(bot, rt._combatState);
    } else {
      combat.lowerShield(bot, rt._combatState);
    }
    // Reissuing an identical path every reflex tick resets pathfinder before
    // it has a chance to move. Keep a good heading and penalize stalled ones.
    const prior = rt._evadePlan;
    const sameThreat = prior?.creeper && prior.threatId === creeper.entity.id;
    const elapsed = sameThreat ? nowMs - prior.setAtMs : 0;
    const stalled = sameThreat && elapsed >= 750 &&
      Math.hypot(origin.x - prior.lastPos[0], origin.z - prior.lastPos[2]) < 0.5;
    const threat = creeper.entity.position;
    const movingAway = (x, z) => (x - origin.x) * (threat.x - origin.x) +
      (z - origin.z) * (threat.z - origin.z) <= 0;
    if (sameThreat && !stalled && elapsed < 2_000 && movingAway(prior.tx, prior.tz) &&
        Math.hypot(prior.tx - origin.x, prior.tz - origin.z) > 2.5 &&
        checkColumnDryness(bot, prior.tx, prior.tz, origin.y).dry) {
      handleCreeperAlert(rt, creeper, allowed?.player ?? null);
      return { handled: true };
    }
    const failed = stalled ? [...(prior.failed || []), [prior.tx, prior.tz]].slice(-3) : [];
    const rawDest = combat.computeRetreatTarget(
      origin,
      creeper.entity.position,
      10,
      allowed?.player?.entity?.position ?? null,
      {
        bot,
        scoreSpotFn: (x, z) => !movingAway(x, z) ? -500 :
          failed.some(([tx, tz]) => Math.hypot(x - tx, z - tz) < 7) ? -80 : 0,
        checkColumnDryness: (x, z, y) => checkColumnDryness(bot, x, z, y),
      },
    );
    let destX = rawDest.x;
    let destZ = rawDest.z;
    const creeperCol = checkColumnDryness(bot, destX, destZ, origin.y ?? 64);
    if (!creeperCol.dry) {
      const dryAlt = computeFleeTarget(
        rt,
        origin,
        {
          threats: [creeper],
          nearest: creeper,
          hasRanged: false,
          centroid: { x: creeper.entity.position.x ?? 0, z: creeper.entity.position.z ?? 0 },
        },
        allowed,
        0,
        bot,
      );
      destX = dryAlt.tx;
      destZ = dryAlt.tz;
    }
    rt._navEpoch = advanceNavEpoch(bot) || (rt._navEpoch || 0) + 1;
    combat.applyNoDigMovements(bot);
    try {
      if (!rt._combatState.shieldRaised) {
        bot.setSprinting?.(true);
      }
      bot.pathfinder?.setGoal?.(new GoalNearXZ(destX, destZ, 2), true);
    } catch {
      // Ignore pathfinder errors
    }
    const creeperCurPos = vecToTuple(origin) || [origin.x ?? 0, origin.y ?? 64, origin.z ?? 0];
    rt._evadePlan = {
      tx: destX,
      tz: destZ,
      setAtMs: nowMs,
      lastPos: creeperCurPos,
      angleIdx: 0,
      creeper: true,
      threatId: creeper.entity.id,
      failed,
    };
    rt._followingPlayer = null;
    rt.activity = "远离苦力怕";
    handleCreeperAlert(rt, creeper, allowed?.player ?? null);
    return { handled: true };
  }

  const threatInfo = findEvadeThreats(rt, bot, nowMs);
  if (threatInfo) {
    const shieldRes = combat.updateEvadeShieldDefense({
      bot,
      combatState: rt._combatState,
      threats: threatInfo.threats,
      nowMs,
      eating: rt._eatingLock.eating,
      lookAtEntityFn: (b, e) => lookAtEntity(rt, b, e),
      isFleeing: Boolean(rt._evadePlan),
    });
    const fleeAngles = [0, 60, -60, 120, -120];
    const curPos = vecToTuple(origin) || [origin.x ?? 0, origin.y ?? 64, origin.z ?? 0];
    let plan = rt._evadePlan;
    let needNewGoal = !plan;
    let nextAngleIdx = plan ? plan.angleIdx : 0;
    if (plan) {
      const elapsedMs = nowMs - plan.setAtMs;
      const distToGoal = Math.hypot(curPos[0] - plan.tx, curPos[2] - plan.tz);
      const movedSincePlan = Math.hypot(
        curPos[0] - plan.lastPos[0],
        curPos[1] - plan.lastPos[1],
        curPos[2] - plan.lastPos[2],
      );
      const threatAhead =
        threatInfo.nearest.dist <= 5 &&
        (threatInfo.nearest.entity.position.x - curPos[0]) * (plan.tx - curPos[0]) +
          (threatInfo.nearest.entity.position.z - curPos[2]) * (plan.tz - curPos[2]) >
          0;
      if (plan.fromExplicitEvade) {
        needNewGoal = true;
      } else if (elapsedMs >= 2_500 && movedSincePlan < 0.5 && !shieldRes.raised) {
        nextAngleIdx = (plan.angleIdx + 1) % fleeAngles.length;
        needNewGoal = true;
        try {
          bot.setControlState?.("jump", true);
          setTimeout(() => {
            try {
              bot.setControlState?.("jump", false);
            } catch {
              // Ignore
            }
          }, 220);
        } catch {
          // Ignore
        }
      } else if (distToGoal <= 3 || threatAhead || elapsedMs >= 4_500) {
        nextAngleIdx = threatAhead ? (plan.angleIdx + 1) % fleeAngles.length : 0;
        needNewGoal = true;
      }
    }
    if (needNewGoal) {
      const angleDeg = fleeAngles[nextAngleIdx] ?? 0;
      const { tx, tz } = computeFleeTarget(rt, origin, threatInfo, allowed, angleDeg, bot);
      rt._navEpoch = advanceNavEpoch(bot) || (rt._navEpoch || 0) + 1;
      combat.applyNoDigMovements(bot);
      try {
        if (!shieldRes.raised) {
          bot.setSprinting?.(true);
        }
        bot.pathfinder?.setGoal?.(new GoalNearXZ(tx, tz, 2), true);
      } catch {
        // Ignore pathfinder errors
      }
      rt._evadePlan = {
        tx,
        tz,
        setAtMs: nowMs,
        lastPos: curPos,
        angleIdx: nextAngleIdx,
      };
    } else if (!shieldRes.raised) {
      try {
        bot.setSprinting?.(true);
      } catch {
        // Ignore sprint errors
      }
    }
    rt._followingPlayer = null;
    rt.activity = shieldRes.raised ? "举盾躲避" : "躲避怪物";
    if (allowed && nowMs - rt._lastHostileAlertAtMs >= rt.hostileAlertCooldownMs) {
      if (rt._tryCompanionChat("呀！旁边有怪物靠近我，快救救猫猫喵~")) {
        rt._lastHostileAlertAtMs = nowMs;
      }
    }
    return { handled: true };
  }

  const hadDefense = Boolean(rt._evadePlan || rt._combatState.shieldRaised);
  combat.lowerShield(bot, rt._combatState);
  rt._combatState.shieldWindowStartMs = -Infinity;
  rt._evadePlan = null;
  if (
    hadDefense &&
    !rt.paused &&
    (rt.activity === "远离苦力怕" || rt.activity === "躲避怪物" || rt.activity === "举盾躲避")
  ) {
    rt.activity = "原地待命";
  }
  return { handled: false, allowed };
}

export function executeEvadeModeSwitch(rt, bot) {
  const wasEvading = rt.combatMode === "evade";
  rt._cancelActiveGoal();
  rt.combatMode = "evade";
  rt.guardTarget = "";
  rt._clearCombatMicroTimer();
  combat.lowerShield(bot, rt._combatState);
  rt._combatState.retreating = false;
  rt._combatState.activeTargetId = null;
  rt._evadePlan = null;
  if (!rt.config.mcCompanionMode) {
    rt._stopCompanionLoop();
  }
  let fledTo = null;
  const origin = bot.entity?.position;
  const nowMs = rt.nowFn();
  const threatInfo = origin ? findEvadeThreats(rt, bot, nowMs) : null;
  if (origin && threatInfo) {
    const allowed = findNearestAllowedPlayer(rt, bot);
    const { tx, tz } = computeFleeTarget(rt, origin, threatInfo, allowed, 0, bot);
    rt._navEpoch = advanceNavEpoch(bot) || (rt._navEpoch || 0) + 1;
    combat.applyNoDigMovements(bot);
    try {
      bot.setSprinting?.(true);
      bot.pathfinder?.setGoal?.(new GoalNearXZ(tx, tz, 2), true);
    } catch {
      // Ignore pathfinder errors
    }
    const curPos = vecToTuple(origin) || [origin.x ?? 0, origin.y ?? 64, origin.z ?? 0];
    rt._evadePlan = {
      tx,
      tz,
      setAtMs: nowMs,
      lastPos: curPos,
      angleIdx: 0,
      fromExplicitEvade: true,
    };
    fledTo = [tx, tz];
  }
  rt._refreshFromBot();
  rt.activity = rt.paused ? "已暂停" : fledTo ? "远离威胁" : "原地待命";
  rt._emitSnapshot();
  return {
    ok: true,
    accepted: true,
    bridge_ready: true,
    paused: false,
    combat_mode: "evade",
    guard_target: "",
    already_evading: wasEvading,
    threats_nearby: Boolean(threatInfo),
    ...(fledTo ? { fled_to: fledTo } : {}),
    summary: fledTo ? `已切换躲避模式并向(${fledTo.join(",")})撤离` : "已切换躲避模式",
    snapshot: rt.getSnapshot(),
  };
}
