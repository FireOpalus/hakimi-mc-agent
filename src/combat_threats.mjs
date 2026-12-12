import vec3 from "vec3";
import { normalizeCanonicalItemId } from "./protocol.mjs";
import {
  AERIAL_EVADE_RADIUS,
  AVOID_ALWAYS_MOBS,
  AVOID_HIGH_DANGER_RADIUS,
  CREEPER_EVADE_RADIUS,
  CREEPER_SAFE_DISTANCE,
  CREEPER_SHIELD_CORNERED_DISTANCE,
  GUARD_PLAYER_RADIUS,
  MAX_LEASH_FROM_PLAYER,
  MELEE_CRITICAL_INTERRUPT_RADIUS,
  PROJECTILE_ENTITY_NAMES,
  RANGED_EVADE_RADIUS,
  RETREAT_HEALTH_THRESHOLD,
  SELF_DEFENSE_RADIUS,
  distanceBetween,
} from "./combat_constants.mjs";
import {
  classifyCombatEntity,
  isAerialHostileEntity,
  isCreeperFusing,
  isEndermanProvoked,
  isRangedHostileEntity,
} from "./combat_entities.mjs";

const NON_OCCLUDING_LOS_BLOCKS = new Set([
  "air",
  "cave_air",
  "void_air",
  "water",
  "flowing_water",
  "bubble_column",
  "short_grass",
  "grass",
  "tall_grass",
  "short_dry_grass",
  "tall_dry_grass",
  "fern",
  "large_fern",
  "dead_bush",
  "bush",
  "snow",
  "leaf_litter",
  "pink_petals",
  "wildflowers",
  "dandelion",
  "poppy",
  "torch",
  "wall_torch",
  "soul_torch",
  "soul_wall_torch",
  "vine",
  "glow_lichen",
  "cobweb",
  "sugar_cane",
  "rail",
  "powered_rail",
  "detector_rail",
  "activator_rail",
]);

const SHORT_ENTITY_NAMES = new Set([
  "spider",
  "cave_spider",
  "silverfish",
  "endermite",
  "slime",
  "magma_cube",
  "chicken",
  "rabbit",
  "wolf",
  "cat",
  "pig",
  "bee",
  "bat",
]);

function isSolidOcclusionBlock(blk) {
  if (!blk || typeof blk !== "object") return false;
  if (blk.boundingBox === "empty") return false;
  const name = normalizeCanonicalItemId(blk.name);
  if (!name || NON_OCCLUDING_LOS_BLOCKS.has(name)) return false;
  if (
    name.endsWith("_leaves") ||
    name.endsWith("_sapling") ||
    name.endsWith("_carpet") ||
    name.endsWith("_sign")
  ) {
    return false;
  }
  return true;
}

function rayHitsSolidOcclusionBlock(bot, ax, ay, az, bx, by, bz, excludeKeys, steps) {
  const checked = new Set();
  for (let i = 1; i < steps; i += 1) {
    const t = i / steps;
    const sx = Math.floor(ax + (bx - ax) * t);
    const sy = Math.floor(ay + (by - ay) * t);
    const sz = Math.floor(az + (bz - az) * t);
    const key = `${sx},${sy},${sz}`;
    if (excludeKeys.has(key) || checked.has(key)) continue;
    checked.add(key);
    try {
      const blk = bot.blockAt(vec3(sx, sy, sz));
      if (isSolidOcclusionBlock(blk)) {
        return true;
      }
    } catch {
      // Ignore unloaded chunk lookup errors
    }
  }
  return false;
}

/**
 * Lightweight line-of-sight solid-block occlusion check between bot and target entity.
 * Preserves conservative fallback (`false`) when `bot.blockAt` is unavailable.
 */
export function isEntityLineOfSightBlocked(bot, entity, { samples = null } = {}) {
  const origin = bot?.entity?.position;
  const targetPos = entity?.position ?? entity;
  if (!bot || typeof bot.blockAt !== "function" || !origin || !targetPos) {
    return false;
  }
  const ox = Number(origin.x ?? 0);
  const oy = Number(origin.y ?? 0);
  const oz = Number(origin.z ?? 0);
  const ex = Number(targetPos.x ?? 0);
  const ey = Number(targetPos.y ?? 0);
  const ez = Number(targetPos.z ?? 0);
  if (![ox, oy, oz, ex, ey, ez].every(Number.isFinite)) {
    return false;
  }

  const entName = normalizeCanonicalItemId(String(entity?.name || ""));
  const entEyeOffset =
    entName === "enderman" ? 2.5 : SHORT_ENTITY_NAMES.has(entName) ? 0.7 : 1.4;
  const ax = ox;
  const ay = oy + 1.5;
  const az = oz;
  const bx = ex;
  const by = ey + entEyeOffset;
  const bz = ez;

  const rayDist = Math.hypot(bx - ax, by - ay, bz - az);
  if (!Number.isFinite(rayDist) || rayDist < 0.5) {
    return false;
  }

  const botFx = Math.floor(ox);
  const botFy = Math.floor(oy);
  const botFz = Math.floor(oz);
  const entFx = Math.floor(ex);
  const entFy = Math.floor(ey);
  const entFz = Math.floor(ez);
  const excludeKeys = new Set([
    `${botFx},${botFy},${botFz}`,
    `${botFx},${botFy + 1},${botFz}`,
    `${entFx},${entFy},${entFz}`,
    `${entFx},${entFy + 1},${entFz}`,
  ]);

  const steps =
    typeof samples === "number" && Number.isFinite(samples) && samples >= 4
      ? Math.min(30, Math.floor(samples))
      : Math.max(5, Math.min(30, Math.ceil(rayDist / 0.8)));

  // Require solid occlusion on BOTH eye-level ray and waist-level ray so lone floating blocks
  // (e.g. chopped tree upper log) or 1-high step-over curbs/window openings do not falsely
  // hide reachable threats, while 2-high walls, cave partitions, and ceiling/floor slabs do.
  const eyeBlocked = rayHitsSolidOcclusionBlock(bot, ax, ay, az, bx, by, bz, excludeKeys, steps);
  if (!eyeBlocked) {
    return false;
  }
  const entWaistOffset = SHORT_ENTITY_NAMES.has(entName) ? 0.4 : 0.6;
  const waistBlocked = rayHitsSolidOcclusionBlock(
    bot,
    ox,
    oy + 0.6,
    oz,
    ex,
    ey + entWaistOffset,
    ez,
    excludeKeys,
    steps,
  );
  if (waistBlocked) {
    return true;
  }

  // Vertical separation barrier check: when |dy| >= 4, a solid ceiling/floor slab between
  // the two Y levels is sufficient even if the oblique waist ray clips near an edge.
  const dy = ey - oy;
  if (Math.abs(dy) >= 4) {
    const lowerX = dy > 0 ? botFx : entFx;
    const lowerY = dy > 0 ? botFy : entFy;
    const lowerZ = dy > 0 ? botFz : entFz;
    const maxCeilOffset = Math.min(6, Math.floor(Math.abs(dy)));
    for (let off = 2; off <= maxCeilOffset; off += 1) {
      try {
        if (isSolidOcclusionBlock(bot.blockAt(vec3(lowerX, lowerY + off, lowerZ)))) {
          return true;
        }
      } catch {
        // Ignore unloaded chunk lookup
      }
    }
  }

  return false;
}

/**
 * Determine whether a hostile entity is safely occluded for goal-interrupt/evade suppression.
 * NEVER suppresses fusing creepers, close threats (< 5.0m), or when `bot.blockAt` is absent.
 */
export function isEntityOccludedForThreat(bot, entity, dist = null) {
  if (!bot || !entity || typeof bot.blockAt !== "function") return false;
  if (isCreeperFusing(entity)) return false;
  const effectiveDist =
    typeof dist === "number" && Number.isFinite(dist)
      ? dist
      : bot.entity?.position && entity.position
        ? distanceBetween(bot.entity.position, entity.position)
        : Infinity;
  if (!Number.isFinite(effectiveDist) || effectiveDist < CREEPER_SHIELD_CORNERED_DISTANCE) {
    return false;
  }
  return isEntityLineOfSightBlocked(bot, entity);
}

/**
 * Check whether an active escape-capable goal (`mine` ascending or `goto`/`explore`)
 * is already moving safely away from a non-fusing distant creeper/melee threat (>= 6.0m).
 */
export function isActiveGoalEscapingThreat(bot, entity, dist, activeGoal = null) {
  if (!bot?.entity?.position || !entity?.position || !activeGoal) return false;
  if (isCreeperFusing(entity)) return false;
  if (!Number.isFinite(dist) || dist < 6.0) return false;
  if (typeof bot.health === "number" && Number.isFinite(bot.health) && bot.health <= RETREAT_HEALTH_THRESHOLD) {
    return false;
  }

  const origin = bot.entity.position;
  const ex = Number(entity.position.x ?? 0);
  const ey = Number(entity.position.y ?? 0);
  const ez = Number(entity.position.z ?? 0);
  const ox = Number(origin.x ?? 0);
  const oy = Number(origin.y ?? 0);
  const oz = Number(origin.z ?? 0);

  const awayX = ox - ex;
  const awayZ = oz - ez;
  const awayLen = Math.hypot(awayX, awayZ);

  if (activeGoal.actionType === "mine" && activeGoal.ascending === true) {
    const heading = Array.isArray(activeGoal.heading) ? activeGoal.heading : null;
    if (heading && heading.length >= 2 && awayLen >= 0.25) {
      const hLen = Math.hypot(heading[0], heading[1]);
      if (hLen > 0.1) {
        const dot = (heading[0] / hLen) * (awayX / awayLen) + (heading[1] / hLen) * (awayZ / awayLen);
        if (dot >= 0.35) return true;
        if (oy - ey >= 1.5 && dot >= 0) return true;
      }
    } else if (oy - ey >= 2.0) {
      return true;
    }
    return false;
  }

  if (
    (activeGoal.actionType === "goto" || activeGoal.actionType === "explore") &&
    activeGoal.targetPos &&
    awayLen >= 0.25
  ) {
    const tx = Number(activeGoal.targetPos.x);
    const tz = Number(activeGoal.targetPos.z);
    if (!Number.isFinite(tx) || !Number.isFinite(tz)) return false;
    const moveX = tx - ox;
    const moveZ = tz - oz;
    const moveLen = Math.hypot(moveX, moveZ);
    if (moveLen < 1.0) return false;
    const dot = (moveX / moveLen) * (awayX / awayLen) + (moveZ / moveLen) * (awayZ / awayLen);
    const destDistFromThreat = Math.hypot(tx - ex, tz - ez);
    if (dot >= 0.5 && destDistFromThreat >= awayLen + 2.0) {
      return true;
    }
  }

  return false;
}

export function findNearestCreeper(
  bot,
  maxDist = CREEPER_SAFE_DISTANCE,
  { ignoreOccluded = false } = {},
) {
  const origin = bot?.entity?.position;
  if (!origin) return null;
  let best = null;
  for (const ent of Object.values(bot.entities || {})) {
    if (classifyCombatEntity(ent, bot) !== "creeper") continue;
    const dist = distanceBetween(origin, ent.position);
    if (ignoreOccluded && isEntityOccludedForThreat(bot, ent, dist)) continue;
    if (dist <= maxDist && (!best || dist < best.dist)) {
      best = { entity: ent, name: "creeper", dist };
    }
  }
  return best;
}

export function findNearestAvoidMob(
  bot,
  maxDist = AVOID_HIGH_DANGER_RADIUS,
  combatState = null,
  nowMs = Date.now(),
) {
  const origin = bot?.entity?.position;
  if (!origin) return null;
  let best = null;
  for (const ent of Object.values(bot.entities || {})) {
    const name = normalizeCanonicalItemId(String(ent?.name || ""));
    if (!AVOID_ALWAYS_MOBS.has(name) && name !== "zombified_piglin") continue;
    if (classifyCombatEntity(ent, bot, combatState, nowMs) !== "avoid") continue;
    const dist = distanceBetween(origin, ent.position);
    if (dist <= maxDist && (!best || dist < best.dist)) {
      best = { entity: ent, name, dist };
    }
  }
  return best;
}

export function findNearestAnyHostile(bot, maxDist = 12, combatState = null, nowMs = Date.now()) {
  const origin = bot?.entity?.position;
  if (!origin) return null;
  let best = null;
  for (const ent of Object.values(bot.entities || {})) {
    const cls = classifyCombatEntity(ent, bot, combatState, nowMs);
    if (cls !== "engageable" && cls !== "creeper" && cls !== "avoid") continue;
    const name = normalizeCanonicalItemId(String(ent.name || ""));
    if (name === "enderman" && !isEndermanProvoked(ent, combatState, nowMs)) continue;
    const dist = distanceBetween(origin, ent.position);
    if (dist <= maxDist && (!best || dist < best.dist)) {
      best = { entity: ent, name, cls, dist };
    }
  }
  return best;
}

/**
 * Identify immediate critical hostile threats that must interrupt a long-running
 * bounded goal (creeper, avoid-always / provoked zombified_piglin, ranged/trident mob,
 * aggro enderman, close melee).
 */
export function findCriticalGoalInterruptThreat(
  bot,
  { combatState = null, nowMs = Date.now(), activeGoal = null } = {},
) {
  const origin = bot?.entity?.position;
  if (!origin) return null;
  let best = null;
  const rankOf = { creeper: 0, avoid: 1, enderman: 2, ranged: 3, aerial: 3, melee: 4 };

  for (const ent of Object.values(bot.entities || {})) {
    if (!ent || ent === bot.entity || !ent.position) continue;
    const cls = classifyCombatEntity(ent, bot, combatState, nowMs);
    if (cls !== "engageable" && cls !== "creeper" && cls !== "avoid") continue;
    const name = normalizeCanonicalItemId(String(ent.name || ""));
    if (!name) continue;
    if (name === "enderman" && !isEndermanProvoked(ent, combatState, nowMs)) continue;
    const dist = distanceBetween(origin, ent.position);

    let category = "";
    if (name === "creeper" && dist <= CREEPER_EVADE_RADIUS) {
      category = "creeper";
    } else if (
      (AVOID_ALWAYS_MOBS.has(name) || (name === "zombified_piglin" && cls === "avoid")) &&
      dist <= AVOID_HIGH_DANGER_RADIUS
    ) {
      category = "avoid";
    } else if (name === "enderman" && dist <= AVOID_HIGH_DANGER_RADIUS) {
      category = "enderman";
    } else if (isRangedHostileEntity(ent, bot, dist, combatState, nowMs) && dist <= RANGED_EVADE_RADIUS) {
      category = "ranged";
    } else if (isAerialHostileEntity(ent) && dist <= AERIAL_EVADE_RADIUS) {
      category = "aerial";
    } else if (dist <= MELEE_CRITICAL_INTERRUPT_RADIUS) {
      category = "melee";
    }
    if (!category) continue;

    // Occlusion filtering: skip non-fusing creeper/melee/ranged/aerial behind solid cover at >= 5.0m.
    // Never suppresses avoid-always (warden) / teleporting enderman / fusing creeper / < 5.0m.
    if (
      (category === "creeper" || category === "melee" || category === "ranged" || category === "aerial") &&
      isEntityOccludedForThreat(bot, ent, dist)
    ) {
      continue;
    }

    // Escape-direction awareness: do not self-interrupt an active ascending staircase or
    // goto/explore already moving away from a distant (>= 6.0m) non-fusing creeper/melee mob.
    if (
      (category === "creeper" || category === "melee") &&
      activeGoal &&
      isActiveGoalEscapingThreat(bot, ent, dist, activeGoal)
    ) {
      continue;
    }

    const candidate = { entity: ent, name, cls, dist, category, rank: rankOf[category] ?? 9 };
    if (
      !best ||
      candidate.rank < best.rank ||
      (candidate.rank === best.rank && candidate.dist < best.dist)
    ) {
      best = candidate;
    }
  }
  return best;
}

export function hasNearbyHostileOrProjectile(
  bot,
  {
    combatState = null,
    nowMs = Date.now(),
    maxHostileDist = RANGED_EVADE_RADIUS + 4,
    maxProjectileDist = 8,
  } = {},
) {
  const origin = bot?.entity?.position;
  if (!origin) return null;
  let best = null;
  for (const ent of Object.values(bot.entities || {})) {
    if (!ent || ent === bot.entity || !ent.position) continue;
    const name = normalizeCanonicalItemId(String(ent.name || ""));
    if (!name) continue;
    const dist = distanceBetween(origin, ent.position);
    if (PROJECTILE_ENTITY_NAMES.has(name) && dist <= maxProjectileDist) {
      if (!best || dist < best.dist) {
        best = { entity: ent, name, dist, kind: "projectile" };
      }
      continue;
    }
    const cls = classifyCombatEntity(ent, bot, combatState, nowMs);
    if (cls !== "engageable" && cls !== "creeper" && cls !== "avoid") continue;
    if (name === "enderman" && !isEndermanProvoked(ent, combatState, nowMs)) continue;
    if (dist <= maxHostileDist && (!best || dist < best.dist)) {
      best = { entity: ent, name, dist, kind: "hostile" };
    }
  }
  return best;
}

export function findGuardTargetHostile(
  bot,
  guardedPlayer = null,
  combatState = null,
  nowMs = Date.now(),
) {
  const origin = bot?.entity?.position;
  if (!origin) return null;
  const playerPos = guardedPlayer?.entity?.position ?? null;

  let best = null;
  for (const ent of Object.values(bot.entities || {})) {
    if (classifyCombatEntity(ent, bot, combatState, nowMs) !== "engageable") continue;
    const distToBot = distanceBetween(origin, ent.position);
    const distToPlayer = playerPos ? distanceBetween(playerPos, ent.position) : Infinity;

    if (playerPos) {
      // Never chase a mob beyond MAX_LEASH_FROM_PLAYER (14 blocks) from guarded player
      if (distToPlayer > MAX_LEASH_FROM_PLAYER) continue;
      // Only engage if within <= 10 blocks of guarded player OR <= 7 blocks of bot (self-defense)
      if (distToPlayer > GUARD_PLAYER_RADIUS && distToBot > SELF_DEFENSE_RADIUS) continue;
    } else if (distToBot > SELF_DEFENSE_RADIUS) {
      continue;
    }

    const name = normalizeCanonicalItemId(String(ent.name || ""));
    const priorityScore = playerPos ? Math.min(distToPlayer, distToBot + 1.5) : distToBot;
    if (!best || priorityScore < best.priorityScore) {
      best = { entity: ent, name, dist: distToBot, distToPlayer, priorityScore };
    }
  }
  return best;
}
