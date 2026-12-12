import vec3 from "vec3";
import { normalizeCanonicalItemId } from "./protocol.mjs";
import { MOVEMENT_PROFILES, applyMovementProfile } from "./navigation.mjs";
import { collectEquipmentSnapshot } from "./survival.mjs";
import {
  AERIAL_HOSTILE_MOBS,
  CREEPER_EVADE_RADIUS,
  CREEPER_SAFE_DISTANCE,
  CREEPER_SHIELD_CORNERED_DISTANCE,
  PHANTOM_SHIELD_RADIUS,
  RANGED_EVADE_RADIUS,
  RETREAT_HAZARD_BLOCKS,
  SHIELD_BLOCK_CYCLE_MS,
  SHIELD_BLOCK_WINDOW_MS,
  SHIELD_CLOSE_MELEE_ABORT_DIST,
  SHIELD_POST_HIT_WINDOW_MS,
  WATER_BLOCK_NAMES,
  distanceBetween,
} from "./combat_constants.mjs";
import {
  isAerialHostileEntity,
  isCreeperFusing,
  isDrownedHoldingTrident,
  isEntityInWater,
  isRangedShieldEntity,
} from "./combat_entities.mjs";
import { findNearestAnyHostile, findNearestCreeper } from "./combat_threats.mjs";

export function applyNoDigMovements(bot) {
  return applyMovementProfile(bot, MOVEMENT_PROFILES.COMBAT_NODIG);
}

export function hasShieldEquipped(bot) {
  return collectEquipmentSnapshot(bot).off_hand === "shield";
}

export function raiseShield(bot, combatState) {
  if (!bot || !combatState || combatState.shieldRaised) return false;
  if (!hasShieldEquipped(bot) || typeof bot.activateItem !== "function") return false;
  try {
    bot.activateItem(true);
    combatState.shieldRaised = true;
    return true;
  } catch {
    return false;
  }
}

export function lowerShield(bot, combatState) {
  if (!combatState || !combatState.shieldRaised) return false;
  combatState.shieldRaised = false;
  try {
    bot?.deactivateItem?.();
  } catch {
    // Ignore deactivate errors
  }
  return true;
}


export function findNearestRangedShieldMob(
  bot,
  maxDist = RANGED_EVADE_RADIUS,
  combatState = null,
  nowMs = Date.now(),
) {
  const origin = bot?.entity?.position;
  if (!origin) return null;
  let best = null;
  for (const ent of Object.values(bot.entities || {})) {
    if (!ent || ent === bot.entity || !ent.position) continue;
    const dist = distanceBetween(origin, ent.position);
    if (dist > maxDist) continue;
    if (!isRangedShieldEntity(ent, bot, dist, combatState, nowMs)) continue;
    const name = normalizeCanonicalItemId(String(ent.name || ""));
    if (!best || dist < best.dist) {
      best = { entity: ent, name, dist };
    }
  }
  return best;
}

/**
 * Pulse-raise the off-hand shield during evade/retreat when ranged arrow/crossbow/trident
 * mobs are nearby, or hold shield raised facing a cornered/fusing creeper (`< 5m` or fusing).
 * Avoids fighting pathfinder yaw with `lookAtEntityFn` while actively fleeing.
 */
export function updateEvadeShieldDefense({
  bot,
  combatState,
  threats = null,
  nowMs = Date.now(),
  eating = false,
  lookAtEntityFn = null,
  isFleeing = null,
} = {}) {
  if (!bot || !combatState) return { raised: false, reason: "no_bot" };
  if (eating || !hasShieldEquipped(bot)) {
    lowerShield(bot, combatState);
    return { raised: false, reason: eating ? "eating" : "no_shield" };
  }

  let nearestRanged = null;
  let nearestAerial = null;
  let corneredCreeper = null;
  let hasCloseMeleeOrCreeper = false;

  if (Array.isArray(threats) && threats.length > 0) {
    for (const t of threats) {
      if (!t) continue;
      const ent = t.entity || { name: t.name };
      const name = normalizeCanonicalItemId(String(t.name || t.entity?.name || ""));
      const dist = Number(t.dist ?? Infinity);
      const isAerial = AERIAL_HOSTILE_MOBS.has(name);
      const isRangedShield = isRangedShieldEntity(ent, bot, dist, combatState, nowMs);
      const isTridentOrWaterDrowned =
        name === "drowned" &&
        (isDrownedHoldingTrident(ent, bot) ||
          isEntityInWater(ent, bot) ||
          isEntityInWater(bot?.entity, bot));
      if (name === "creeper" && dist <= CREEPER_EVADE_RADIUS) {
        if (dist < CREEPER_SHIELD_CORNERED_DISTANCE || isCreeperFusing(ent)) {
          if (!corneredCreeper || dist < corneredCreeper.dist) {
            corneredCreeper = { entity: ent, name: "creeper", dist };
          }
        } else {
          hasCloseMeleeOrCreeper = true;
        }
      } else if (isAerial && dist <= PHANTOM_SHIELD_RADIUS) {
        // Diving phantoms swoop straight through <= 5m; keep shield RAISED (never abort shield!).
        if (!nearestAerial || dist < nearestAerial.dist) {
          nearestAerial = { entity: ent, name, dist };
        }
      } else if (
        dist <= SHIELD_CLOSE_MELEE_ABORT_DIST &&
        !isAerial &&
        (!isRangedShield || (name === "drowned" && !isTridentOrWaterDrowned))
      ) {
        hasCloseMeleeOrCreeper = true;
      }
      if (isRangedShield && dist <= RANGED_EVADE_RADIUS) {
        if (!nearestRanged || dist < nearestRanged.dist) {
          nearestRanged = { entity: t.entity, name, dist };
        }
      }
    }
  } else {
    nearestRanged = findNearestRangedShieldMob(bot, RANGED_EVADE_RADIUS, combatState, nowMs);
    const origin = bot.entity?.position;
    if (origin) {
      for (const ent of Object.values(bot.entities || {})) {
        if (!ent || ent === bot.entity || !ent.position) continue;
        if (!isAerialHostileEntity(ent)) continue;
        const d = distanceBetween(origin, ent.position);
        if (d <= PHANTOM_SHIELD_RADIUS && (!nearestAerial || d < nearestAerial.dist)) {
          nearestAerial = { entity: ent, name: normalizeCanonicalItemId(String(ent.name || "")), dist: d };
        }
      }
    }
    const creeper = findNearestCreeper(bot, CREEPER_EVADE_RADIUS);
    if (creeper) {
      if (creeper.dist < CREEPER_SHIELD_CORNERED_DISTANCE || isCreeperFusing(creeper.entity)) {
        corneredCreeper = creeper;
      } else {
        hasCloseMeleeOrCreeper = true;
      }
    } else {
      const anyClose = findNearestAnyHostile(bot, SHIELD_CLOSE_MELEE_ABORT_DIST, combatState, nowMs);
      if (anyClose) {
        const closeAerial = AERIAL_HOSTILE_MOBS.has(anyClose.name);
        const closeRangedShield = isRangedShieldEntity(
          anyClose.entity,
          bot,
          anyClose.dist,
          combatState,
          nowMs,
        );
        const closeTridentOrWaterDrowned =
          anyClose.name === "drowned" &&
          (isDrownedHoldingTrident(anyClose.entity, bot) ||
            isEntityInWater(anyClose.entity, bot) ||
            isEntityInWater(bot?.entity, bot));
        if (!closeAerial && (!closeRangedShield || (anyClose.name === "drowned" && !closeTridentOrWaterDrowned))) {
          hasCloseMeleeOrCreeper = true;
        }
      }
    }
  }

  // Cornered (<5m) or fusing creeper: KEEP shield raised facing the creeper to block blast!
  if (corneredCreeper) {
    if (typeof lookAtEntityFn === "function" && corneredCreeper.entity) {
      lookAtEntityFn(bot, corneredCreeper.entity);
    }
    const ok = combatState.shieldRaised || raiseShield(bot, combatState);
    return {
      raised: ok,
      reason: "creeper_blast_block",
      target: corneredCreeper,
      lookedAtThreat: Boolean(typeof lookAtEntityFn === "function" && corneredCreeper.entity),
    };
  }

  // Diving aerial phantom within <= 14m (no ground melee forcing sprint): hold shield raised!
  if (nearestAerial && !hasCloseMeleeOrCreeper) {
    const activelyFleeing =
      typeof isFleeing === "boolean"
        ? isFleeing
        : Boolean(bot.pathfinder?.isMoving?.());
    let lookedAtThreat = false;
    if ((!activelyFleeing || nearestAerial.dist <= 8) && typeof lookAtEntityFn === "function" && nearestAerial.entity) {
      lookAtEntityFn(bot, nearestAerial.entity);
      lookedAtThreat = true;
    }
    const ok = combatState.shieldRaised || raiseShield(bot, combatState);
    return {
      raised: ok,
      reason: "aerial_dive_block",
      target: nearestAerial,
      lookedAtThreat,
    };
  }

  if (!nearestRanged || hasCloseMeleeOrCreeper) {
    lowerShield(bot, combatState);
    combatState.shieldWindowStartMs = -Infinity;
    return {
      raised: false,
      reason: hasCloseMeleeOrCreeper ? "close_melee_sprint" : "no_ranged_threat",
    };
  }

  const recentlyHit =
    Number.isFinite(combatState.lastDamageAtMs) &&
    nowMs - combatState.lastDamageAtMs >= 0 &&
    nowMs - combatState.lastDamageAtMs <= SHIELD_POST_HIT_WINDOW_MS;

  if (!Number.isFinite(combatState.shieldWindowStartMs)) {
    combatState.shieldWindowStartMs = nowMs;
  }
  const cycleElapsed = Math.max(0, nowMs - combatState.shieldWindowStartMs) % SHIELD_BLOCK_CYCLE_MS;
  const inBlockWindow = recentlyHit || cycleElapsed < SHIELD_BLOCK_WINDOW_MS;

  if (inBlockWindow) {
    const activelyFleeing =
      typeof isFleeing === "boolean"
        ? isFleeing
        : Boolean(bot.pathfinder?.isMoving?.());
    let lookedAtThreat = false;
    // Avoid fighting pathfinder yaw every tick while actively fleeing along a path;
    // only force-look toward ranged threat when not actively steered by pathfinder.
    if (!activelyFleeing && typeof lookAtEntityFn === "function" && nearestRanged.entity) {
      lookAtEntityFn(bot, nearestRanged.entity);
      lookedAtThreat = true;
    }
    const ok = combatState.shieldRaised || raiseShield(bot, combatState);
    return {
      raised: ok,
      reason: recentlyHit ? "post_hit_block" : "ranged_cycle_block",
      target: nearestRanged,
      lookedAtThreat,
    };
  }

  lowerShield(bot, combatState);
  return { raised: false, reason: "sprint_window", target: nearestRanged };
}

function isBlockPassableForRetreat(blk) {
  if (!blk) return true;
  const name = normalizeCanonicalItemId(blk.name);
  if (!name || name === "air" || name === "cave_air" || name === "void_air") return true;
  if (blk.boundingBox === "empty") return true;
  return false;
}

function scoreRetreatColumnTerrain(bot, x, z, refY, checkColumnDryness = null) {
  let score = 0;
  let safe = true;

  if (typeof checkColumnDryness === "function") {
    try {
      let col = bot ? checkColumnDryness(bot, x, z, refY) : checkColumnDryness(x, z, refY);
      if (bot && col && typeof col === "object" && col.known === false) {
        const alt = checkColumnDryness(x, z, refY);
        if (alt && typeof alt === "object" && alt.known !== false) {
          col = alt;
        }
      }
      if (col && typeof col === "object" && col.dry === false) {
        score -= 55;
        safe = false;
      } else if (col === false) {
        score -= 55;
        safe = false;
      }
    } catch {
      // Ignore custom dryness probe errors
    }
  }

  if (bot && typeof bot.blockAt === "function") {
    try {
      const baseY = Math.floor(refY);
      let foundGroundY = null;
      let hitHazard = false;
      let hitWater = false;

      for (let sy = baseY + 2; sy >= baseY - 4; sy -= 1) {
        const below = bot.blockAt(vec3(x, sy - 1, z));
        const feet = bot.blockAt(vec3(x, sy, z));
        const head = bot.blockAt(vec3(x, sy + 1, z));
        const belowName = normalizeCanonicalItemId(below?.name);
        const feetName = normalizeCanonicalItemId(feet?.name);
        const headName = normalizeCanonicalItemId(head?.name);

        if (
          RETREAT_HAZARD_BLOCKS.has(belowName) ||
          RETREAT_HAZARD_BLOCKS.has(feetName) ||
          RETREAT_HAZARD_BLOCKS.has(headName)
        ) {
          hitHazard = true;
          break;
        }
        if (WATER_BLOCK_NAMES.has(feetName) || WATER_BLOCK_NAMES.has(belowName)) {
          hitWater = true;
          continue;
        }
        if (
          below &&
          !isBlockPassableForRetreat(below) &&
          isBlockPassableForRetreat(feet) &&
          isBlockPassableForRetreat(head)
        ) {
          foundGroundY = sy;
          break;
        }
      }

      if (hitHazard) {
        return { score: -220, safe: false };
      }
      if (foundGroundY === null) {
        if (hitWater) {
          return { score: score - 60, safe: false };
        }
        // Check whether this column is a cliff/drop or a solid wall
        const atFeet = bot.blockAt(vec3(x, baseY, z));
        const atBelow = bot.blockAt(vec3(x, baseY - 1, z));
        if (isBlockPassableForRetreat(atFeet) && isBlockPassableForRetreat(atBelow)) {
          // Deep cliff / void drop!
          return { score: -180, safe: false };
        }
        // Solid wall / obstructed column
        return { score: -80, safe: false };
      }
      score += 25 - Math.abs(foundGroundY - baseY) * 2;
      if (hitWater) {
        score -= 20;
      }
    } catch {
      // Ignore partial mock lookup errors
    }
  }

  return { score, safe };
}

export function computeRetreatTarget(
  origin,
  threatPos,
  stepDist = 10,
  safeAnchorPos = null,
  options = null,
) {
  const ox = origin?.x ?? 0;
  const oy = origin?.y ?? 64;
  const oz = origin?.z ?? 0;
  const tx0 = threatPos?.x ?? 0;
  const tz0 = threatPos?.z ?? 0;
  let dx = ox - tx0;
  let dz = oz - tz0;
  let len = Math.hypot(dx, dz);

  // Handle exact overlap (dx === 0 && dz === 0) with a deterministic non-zero heading
  if (!Number.isFinite(len) || len < 1e-6) {
    if (safeAnchorPos) {
      const adx = (safeAnchorPos.x ?? ox) - ox;
      const adz = (safeAnchorPos.z ?? oz) - oz;
      const alen = Math.hypot(adx, adz);
      if (Number.isFinite(alen) && alen >= 0.25) {
        dx = adx;
        dz = adz;
        len = alen;
      }
    }
    if (!Number.isFinite(len) || len < 1e-6) {
      const yaw =
        typeof options?.fallbackYaw === "number" && Number.isFinite(options.fallbackYaw)
          ? options.fallbackYaw
          : typeof options?.bot?.entity?.yaw === "number" && Number.isFinite(options.bot.entity.yaw)
            ? options.bot.entity.yaw
            : null;
      if (yaw !== null) {
        dx = -Math.sin(yaw);
        dz = -Math.cos(yaw);
        len = Math.hypot(dx, dz) || 1;
      } else {
        dx = 1;
        dz = 0;
        len = 1;
      }
    }
  }

  const baseAngle = Math.atan2(dz, dx);
  const scoreSpotFn = typeof options?.scoreSpotFn === "function" ? options.scoreSpotFn : null;
  const checkColumnDryness =
    typeof options?.checkColumnDryness === "function" ? options.checkColumnDryness : null;
  const probeBot = options?.bot && typeof options.bot.blockAt === "function" ? options.bot : null;

  let anchorCandidate = null;
  if (safeAnchorPos) {
    const threatToBot = distanceBetween(origin, threatPos);
    const threatToAnchor = distanceBetween(safeAnchorPos, threatPos);
    const botToAnchor = distanceBetween(origin, safeAnchorPos);
    if (
      botToAnchor <= 24 &&
      threatToAnchor > threatToBot + 2 &&
      threatToAnchor > CREEPER_SAFE_DISTANCE + 2
    ) {
      anchorCandidate = {
        x: Math.round(safeAnchorPos.x ?? ox),
        z: Math.round(safeAnchorPos.z ?? oz),
        deg: 0,
        isAnchor: true,
      };
    }
  }

  // Fast path when no terrain/spot scorer is supplied (preserves exact legacy behavior)
  if (!scoreSpotFn && !checkColumnDryness && !probeBot) {
    if (anchorCandidate) {
      return { x: anchorCandidate.x, z: anchorCandidate.z };
    }
    return {
      x: Math.round(ox + (dx / len) * stepDist),
      z: Math.round(oz + (dz / len) * stepDist),
    };
  }

  const candidates = [];
  if (anchorCandidate) {
    candidates.push(anchorCandidate);
  }
  const angleOffsetsDeg = [0, 30, -30, 60, -60, 90, -90, 120, -120, 150, -150, 180];
  for (const deg of angleOffsetsDeg) {
    const rad = baseAngle + (deg * Math.PI) / 180;
    const rx = Math.round(ox + Math.cos(rad) * stepDist);
    const rz = Math.round(oz + Math.sin(rad) * stepDist);
    candidates.push({ x: rx, z: rz, deg, isAnchor: false });
  }

  let best = candidates[0];
  let bestScore = -Infinity;
  for (const cand of candidates) {
    const distFromThreat = Math.hypot(cand.x - tx0, cand.z - tz0);
    let score = distFromThreat * 2.0 - Math.abs(cand.deg) * 0.25 + (cand.isAnchor ? 12 : 0);

    if (scoreSpotFn) {
      try {
        const res = scoreSpotFn(cand.x, cand.z, {
          bot: probeBot,
          origin,
          threatPos,
          refY: oy,
        });
        if (typeof res === "number" && Number.isFinite(res)) {
          score += res;
        } else if (typeof res === "boolean") {
          score += res ? 40 : -200;
        } else if (res && typeof res === "object") {
          if (typeof res.score === "number" && Number.isFinite(res.score)) {
            score += res.score;
          }
          if (res.safe === false) {
            score -= 200;
          }
        }
      } catch {
        // Ignore custom scorer errors
      }
    }

    if (checkColumnDryness || probeBot) {
      const terrain = scoreRetreatColumnTerrain(probeBot, cand.x, cand.z, oy, checkColumnDryness);
      score += terrain.score;
    }

    if (score > bestScore) {
      bestScore = score;
      best = cand;
    }
  }

  return { x: best.x, z: best.z };
}
