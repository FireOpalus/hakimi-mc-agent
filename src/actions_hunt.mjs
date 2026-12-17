import vec3 from "vec3";
import pathfinderPkg from "mineflayer-pathfinder";
import { normalizeCanonicalItemId } from "./protocol.mjs";
import { REPLACEABLE_BLOCKS, sleepAbortable } from "./block_rules.mjs";
import { isPlayerBuildSignatureBlock } from "./navigation.mjs";
import {
  equipBestWeapon,
  extractCanonicalItemName,
  getInventoryItems,
  getWeaponAttackCooldownMs,
} from "./survival.mjs";
import {
  classifyCombatEntity,
  distanceBetween,
  isEndermanProvoked,
  isEntityOccludedForThreat,
} from "./combat.mjs";

const { goals } = pathfinderPkg;
const { GoalFollow, GoalNear } = goals;

export const MIN_HUNT_COUNT = 1;
export const MAX_HUNT_COUNT = 5;
export const HUNT_SEARCH_RADIUS = 24;

const HUNT_EXPECTED_DROPS = Object.freeze({
  cow: new Set(["beef", "leather"]),
  mooshroom: new Set(["beef", "leather"]),
  pig: new Set(["porkchop"]),
  sheep: new Set([
    "mutton",
    "white_wool",
    "brown_wool",
    "black_wool",
    "gray_wool",
    "light_gray_wool",
    "pink_wool",
  ]),
  chicken: new Set(["chicken", "feather"]),
  rabbit: new Set(["rabbit", "rabbit_hide", "rabbit_foot"]),
});

export const HUNTABLE_PASSIVE_MOBS = new Set([
  "cow",
  "pig",
  "sheep",
  "chicken",
  "rabbit",
  "mooshroom",
]);

export const PROTECTED_MOBS = new Set([
  "player",
  "villager",
  "wandering_trader",
  "wolf",
  "cat",
  "ocelot",
  "horse",
  "donkey",
  "mule",
  "llama",
  "trader_llama",
  "camel",
  "fox",
  "axolotl",
  "iron_golem",
  "snow_golem",
  "allay",
  "parrot",
  "dolphin",
  "panda",
  "bee",
  "sniffer",
  "armadillo",
]);

export function parseHuntParams(params) {
  let targetMob = "";
  const rawMob = params?.target_mob ?? params?.mob ?? "";
  if (rawMob !== undefined && rawMob !== null && rawMob !== "") {
    if (typeof rawMob !== "string") return { error: "invalid_target_mob" };
    const clean = normalizeCanonicalItemId(rawMob);
    if (!clean || !HUNTABLE_PASSIVE_MOBS.has(clean)) {
      return { error: "mob_not_huntable" };
    }
    targetMob = clean;
  }

  const rawCount = params?.count === undefined ? 1 : params.count;
  if (
    typeof rawCount !== "number" ||
    !Number.isInteger(rawCount) ||
    rawCount < MIN_HUNT_COUNT ||
    rawCount > MAX_HUNT_COUNT
  ) {
    return { error: "invalid_hunt_count" };
  }
  return { targetMob, count: rawCount };
}

function hasCustomEntityName(entity) {
  if (!entity || typeof entity !== "object") return false;
  if (typeof entity.customName === "string" && entity.customName.trim().length > 0) return true;
  if (entity.customName && typeof entity.customName === "object") {
    const text = String(entity.customName.text ?? entity.customName.extra?.[0]?.text ?? "").trim();
    if (text.length > 0) return true;
  }
  if (Array.isArray(entity.metadata) && entity.metadata[2]) {
    const raw = entity.metadata[2];
    if (typeof raw === "string" && raw.trim().length > 0 && raw !== '""') return true;
  }
  return false;
}

function isEntityAlive(bot, entity) {
  if (!entity || entity.isValid === false) return false;
  if (typeof entity.health === "number" && entity.health <= 0) return false;
  if (bot?.entities && entity.id !== undefined && !bot.entities[entity.id]) return false;
  return true;
}

function isPenBarrierBlock(name) {
  if (!name) return false;
  return (
    name.endsWith("_fence") ||
    name.endsWith("_fence_gate") ||
    name.endsWith("_wall") ||
    name === "iron_bars" ||
    name.endsWith("_door")
  );
}

/**
 * Anti-grief livestock pen detector: returns true when a passive animal is
 * inside or touching a player-built pen (adjacent fence/gate/wall within 2m,
 * or enclosed by fences/gates/walls/player build walls on >= 2 cardinal sides).
 */
export function isAnimalFencedOrEnclosed(bot, entity) {
  if (!entity || !entity.position) return false;
  if (hasCustomEntityName(entity)) return true;
  if (!bot || typeof bot.blockAt !== "function") return false;

  const ex = Math.floor(entity.position.x ?? 0);
  const ey = Math.floor(entity.position.y ?? 0);
  const ez = Math.floor(entity.position.z ?? 0);
  if (![ex, ey, ez].every(Number.isFinite)) return false;

  // Immediate ring check (radius <= 2): touching a fence, fence_gate, wall, or door
  for (let dx = -2; dx <= 2; dx += 1) {
    for (let dz = -2; dz <= 2; dz += 1) {
      if (dx === 0 && dz === 0) continue;
      for (const dy of [0, 1]) {
        try {
          const blk = bot.blockAt(vec3(ex + dx, ey + dy, ez + dz));
          const bName = normalizeCanonicalItemId(blk?.name);
          if (isPenBarrierBlock(bName)) {
            return true;
          }
        } catch {
          // Ignore unloaded chunk / partial mock lookup errors
        }
      }
    }
  }

  // Cardinal ray enclosure check (radius 1..5): fenced/walled on >= 2 sides or player-walled on all 4 sides
  let fenceSides = 0;
  let buildWallSides = 0;
  for (const [dx, dz] of [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ]) {
    let hitFence = false;
    let hitBuild = false;
    for (let step = 1; step <= 5; step += 1) {
      for (const dy of [0, 1]) {
        try {
          const blk = bot.blockAt(vec3(ex + dx * step, ey + dy, ez + dz * step));
          const bName = normalizeCanonicalItemId(blk?.name);
          if (!bName || REPLACEABLE_BLOCKS.has(bName)) continue;
          if (isPenBarrierBlock(bName)) {
            hitFence = true;
          }
          if (isPlayerBuildSignatureBlock(bName)) {
            hitBuild = true;
          }
        } catch {
          // Ignore lookup errors
        }
      }
      if (hitFence) break;
    }
    if (hitFence) fenceSides += 1;
    if (hitBuild) buildWallSides += 1;
  }

  return fenceSides >= 2 || buildWallSides >= 4;
}

function findNearestHuntableMob(
  bot,
  targetMob,
  maxDistance = HUNT_SEARCH_RADIUS,
  { skippedEntityIds = null } = {},
) {
  const origin = bot?.entity?.position;
  if (!origin || !bot?.entities) return null;
  let best = null;
  let bestDist = Infinity;

  for (const ent of Object.values(bot.entities)) {
    if (!ent || ent === bot.entity || !ent.position) continue;
    if (ent.type === "player" || ent.username) continue;
    if (skippedEntityIds && ent.id !== undefined && skippedEntityIds.has(ent.id)) continue;
    const mobName = normalizeCanonicalItemId(ent.name);
    if (!mobName || PROTECTED_MOBS.has(mobName) || !HUNTABLE_PASSIVE_MOBS.has(mobName)) {
      continue;
    }
    if (targetMob && mobName !== targetMob) continue;
    if (hasCustomEntityName(ent)) continue;
    if (isAnimalFencedOrEnclosed(bot, ent)) continue;

    const dist = Math.hypot(
      (ent.position.x ?? 0) - origin.x,
      (ent.position.y ?? 0) - origin.y,
      (ent.position.z ?? 0) - origin.z,
    );
    if (Number.isFinite(dist) && dist <= maxDistance && dist < bestDist) {
      bestDist = dist;
      best = { entity: ent, name: mobName, dist };
    }
  }
  return best;
}

function hasCreeperNearby(bot, safeDist = 6, { ignoreOccluded = false } = {}) {
  const origin = bot?.entity?.position;
  if (!origin || !bot?.entities) return false;
  for (const ent of Object.values(bot.entities)) {
    if (!ent || ent === bot.entity || !ent.position) continue;
    if (normalizeCanonicalItemId(ent.name) !== "creeper") continue;
    const dist = Math.hypot(
      (ent.position.x ?? 0) - origin.x,
      (ent.position.y ?? 0) - origin.y,
      (ent.position.z ?? 0) - origin.z,
    );
    if (!Number.isFinite(dist) || dist > safeDist) continue;
    if (ignoreOccluded && isEntityOccludedForThreat(bot, ent, dist)) continue;
    return true;
  }
  return false;
}

export function findNearestUnoccludedHostile(bot, maxDist = 8, combatState = null, nowMs = Date.now()) {
  const origin = bot?.entity?.position;
  if (!origin || !bot?.entities) return null;
  let best = null;
  for (const ent of Object.values(bot.entities)) {
    if (!ent || ent === bot.entity || !ent.position) continue;
    const cls = classifyCombatEntity(ent, bot, combatState, nowMs);
    if (cls !== "engageable" && cls !== "creeper" && cls !== "avoid") continue;
    const name = normalizeCanonicalItemId(String(ent.name || ""));
    if (name === "enderman" && !isEndermanProvoked(ent, combatState, nowMs)) continue;
    const dist = distanceBetween(origin, ent.position);
    if (!Number.isFinite(dist) || dist > maxDist) continue;
    if (isEntityOccludedForThreat(bot, ent, dist)) continue;
    if (!best || dist < best.dist) {
      best = { entity: ent, name, cls, dist };
    }
  }
  return best;
}

export function countInventoryMatchingSet(bot, nameSet) {
  if (!bot || !nameSet || !(nameSet instanceof Set)) return 0;
  let total = 0;
  for (const it of getInventoryItems(bot)) {
    const name = extractCanonicalItemName(it);
    if (name && nameSet.has(name)) {
      total += Math.max(0, Math.floor(Number(it.count ?? 1)));
    }
  }
  return total;
}

const HUNT_CRITICAL_HEALTH_THRESHOLD = 2.5;
const HUNT_HOSTILE_HEALTH_THRESHOLD = 6;
const HUNT_HOSTILE_CHECK_RADIUS = 12;
const HUNT_CLOSE_HOSTILE_ABORT_RADIUS = 8;
const HUNT_MAX_UNREACHABLE_RETRIES = 3;

function shouldAbortHuntForHealth(bot, { combatState = null, nowMs = Date.now() } = {}) {
  if (typeof bot?.health !== "number" || !Number.isFinite(bot.health)) return false;
  if (bot.health <= HUNT_CRITICAL_HEALTH_THRESHOLD) return true;
  if (bot.health <= HUNT_HOSTILE_HEALTH_THRESHOLD) {
    return Boolean(findNearestUnoccludedHostile(bot, HUNT_HOSTILE_CHECK_RADIUS, combatState, nowMs));
  }
  return false;
}

export async function executeHuntAction(bot, params, options) {
  // Mineflayer emits entityGone for unloading, too. Count only a death
  // following an actual swing, or a confirmed pickup from that target.
  const deaths = new WeakSet();
  const onDeath = entity => { if (entity && typeof entity === "object") deaths.add(entity); };
  bot?.on?.("entityDead", onDeath);
  try {
    return await runHunt(bot, params, deaths, options);
  } finally {
    bot?.removeListener?.("entityDead", onDeath);
  }
}

async function runHunt(
  bot,
  params,
  deaths,
  {
    signal = null,
    gotoGoal = null,
    collectDrops = null,
    attackCooldownOverrideMs = null,
    maxSwingsPerMob = 14,
    maxUnreachableSwings = HUNT_MAX_UNREACHABLE_RETRIES,
    combatState = null,
    nowFn = () => Date.now(),
  } = {},
) {
  const parsed = parseHuntParams(params);
  if (parsed.error) {
    return { ok: false, reason: parsed.error, summary: `狩猎参数无效:${parsed.error}` };
  }
  const { targetMob, count } = parsed;
  if (!bot || !bot.entity?.position) {
    return { ok: false, reason: "bot_not_ready", summary: "角色尚未就绪" };
  }

  let huntedCount = 0;
  let lastMobName = targetMob || "";
  let abortedForHealth = false;
  let abortedForCreeper = false;
  let abortedForHostile = "";
  let failedUnreachable = false;
  const skippedEntityIds = new Set();
  const attackState = combatState || { lastAttackAtMs: -Infinity };
  const weaponName = await equipBestWeapon(bot);
  const cooldownMs =
    typeof attackCooldownOverrideMs === "number" && attackCooldownOverrideMs > 0
      ? attackCooldownOverrideMs
      : getWeaponAttackCooldownMs(weaponName);

  const checkHuntThreats = () => {
    const nowMs = nowFn();
    if (shouldAbortHuntForHealth(bot, { combatState, nowMs })) {
      return { abort: "low_health_abort" };
    }
    if (hasCreeperNearby(bot, 7, { ignoreOccluded: true })) {
      return { abort: "creeper_abort", threatMob: "creeper" };
    }
    const closeHostile = findNearestUnoccludedHostile(
      bot,
      HUNT_CLOSE_HOSTILE_ABORT_RADIUS,
      combatState,
      nowMs,
    );
    if (closeHostile) {
      return { abort: "hostile_nearby_abort", threatMob: closeHostile.name || "hostile" };
    }
    return null;
  };

  let attempts = 0;
  const maxMobAttempts = count + 3;
  while (huntedCount < count && attempts < maxMobAttempts) {
    if (signal?.aborted) break;
    const preThreat = checkHuntThreats();
    if (preThreat) {
      if (preThreat.abort === "low_health_abort") {
        return {
          ok: huntedCount > 0,
          hunted_count: huntedCount,
          target_mob: lastMobName,
          reason: huntedCount > 0 ? undefined : "low_health_abort",
          summary: huntedCount > 0 ? `已狩猎${lastMobName}x${huntedCount}（低血撤退）` : "生命偏低暂停狩猎",
        };
      }
      if (preThreat.abort === "creeper_abort") {
        return {
          ok: huntedCount > 0,
          hunted_count: huntedCount,
          target_mob: lastMobName,
          reason: huntedCount > 0 ? undefined : "creeper_abort",
          threat_mob: "creeper",
          summary: huntedCount > 0 ? `已狩猎${lastMobName}x${huntedCount}（避开苦力怕）` : "附近有苦力怕暂停狩猎",
        };
      }
      return {
        ok: huntedCount > 0,
        hunted_count: huntedCount,
        target_mob: lastMobName,
        reason: huntedCount > 0 ? undefined : "hostile_nearby_abort",
        threat_mob: preThreat.threatMob,
        summary:
          huntedCount > 0
            ? `已狩猎${lastMobName}x${huntedCount}（附近出现${preThreat.threatMob}暂停）`
            : `附近出现敌怪(${preThreat.threatMob})暂停狩猎`,
      };
    }

    const found = findNearestHuntableMob(bot, targetMob, HUNT_SEARCH_RADIUS, { skippedEntityIds });
    if (!found) {
      if (huntedCount > 0) break;
      if (failedUnreachable) {
        return {
          ok: false,
          hunted_count: 0,
          target_mob: lastMobName || targetMob,
          reason: "mob_unreachable",
          summary: `无法接近目标动物${lastMobName || targetMob || ""}`,
        };
      }
      return {
        ok: false,
        hunted_count: 0,
        target_mob: targetMob,
        reason: "no_huntable_mob",
        summary: targetMob ? `附近未找到可狩猎的${targetMob}` : "附近未找到可狩猎的食用动物",
      };
    }

    attempts += 1;
    let mob = found.entity;
    const mobId = mob.id;
    lastMobName = found.name;
    let lastPos = [mob.position.x, mob.position.y, mob.position.z];
    let attacked = false;
    let unreachableSwings = 0;
    const expectedDropSet = HUNT_EXPECTED_DROPS[found.name] || null;
    const beforeExpectedInv = expectedDropSet ? countInventoryMatchingSet(bot, expectedDropSet) : null;

    for (let swing = 0; swing < maxSwingsPerMob; swing += 1) {
      if (signal?.aborted) break;
      // A killing swing also consumes cooldown. Share it across targets,
      // consecutive hunts and the fast defensive combat loop.
      const elapsed = nowFn() - (attackState.lastAttackAtMs ?? -Infinity);
      if (elapsed >= 0 && elapsed < cooldownMs &&
          !(await sleepAbortable(cooldownMs - elapsed, signal))) break;
      // Dynamically refresh entity reference from bot.entities
      if (mobId !== undefined && bot.entities?.[mobId]) {
        mob = bot.entities[mobId];
      }
      if (deaths.has(mob) || !isEntityAlive(bot, mob)) break;
      const midThreat = checkHuntThreats();
      if (midThreat) {
        if (midThreat.abort === "low_health_abort") abortedForHealth = true;
        else if (midThreat.abort === "creeper_abort") abortedForCreeper = true;
        else abortedForHostile = midThreat.threatMob || "hostile";
        break;
      }

      const curOrigin = bot.entity?.position;
      const mPos = mob.position;
      if (!curOrigin || !mPos) break;
      lastPos = [mPos.x, mPos.y, mPos.z];

      const dist = Math.hypot(mPos.x - curOrigin.x, mPos.y - curOrigin.y, mPos.z - curOrigin.z);
      if (dist > 3.1 && typeof gotoGoal === "function") {
        try {
          const chaseGoal =
            typeof GoalFollow === "function" && typeof mob.position?.floored === "function"
              ? new GoalFollow(mob, 2)
              : new GoalNear(mPos.x, mPos.y, mPos.z, 2);
          await gotoGoal(chaseGoal, signal);
        } catch {
          // Best-effort chase step; retry attack check if close enough
        }
      }
      if (signal?.aborted) break;
      if (mobId !== undefined && bot.entities?.[mobId]) {
        mob = bot.entities[mobId];
      }
      if (deaths.has(mob) || !isEntityAlive(bot, mob)) break;

      const afterOrigin = bot.entity?.position;
      const afterDist =
        afterOrigin && mob.position
          ? Math.hypot(
              mob.position.x - afterOrigin.x,
              mob.position.y - afterOrigin.y,
              mob.position.z - afterOrigin.z,
            )
          : dist;
      if (afterDist <= 3.5 && typeof bot.attack === "function") {
        unreachableSwings = 0;
        if (typeof bot.lookAt === "function" && mob.position) {
          try {
            await bot.lookAt(vec3(mob.position.x, mob.position.y + 0.6, mob.position.z), true);
          } catch {
            // Ignore lookAt errors
          }
        }
        if (signal?.aborted || !isEntityAlive(bot, mob) || mob !== found.entity ||
            mob.type === "player" || mob.username || normalizeCanonicalItemId(mob.name) !== found.name ||
            hasCustomEntityName(mob) || isAnimalFencedOrEnclosed(bot, mob)) break;
        try {
          attackState.lastAttackAtMs = nowFn();
          bot.attack(mob);
          attacked = true;
        } catch {
          break;
        }
        if (deaths.has(mob) || !isEntityAlive(bot, mob)) break;
        const okWait = await sleepAbortable(cooldownMs, signal);
        if (!okWait) break;
      } else {
        unreachableSwings += 1;
        if (unreachableSwings >= Math.max(1, maxUnreachableSwings)) {
          failedUnreachable = true;
          if (mobId !== undefined) skippedEntityIds.add(mobId);
          break;
        }
        const okWait = await sleepAbortable(Math.min(250, cooldownMs), signal);
        if (!okWait) break;
      }
    }

    if (abortedForHealth || abortedForCreeper || abortedForHostile) {
      break;
    }

    if (attacked && (deaths.has(mob) || !isEntityAlive(bot, mob))) {
      if (typeof collectDrops === "function") {
        await collectDrops(bot, lastPos, signal, {
          ...(expectedDropSet ? { expectedDropSet, beforeExpectedInv } : {}),
          maxAttempts: 2,
        });
      }
      if (deaths.has(mob) || mob.dead === true || (typeof mob.health === "number" && mob.health <= 0) ||
          (expectedDropSet && countInventoryMatchingSet(bot, expectedDropSet) > beforeExpectedInv)) {
        huntedCount += 1;
      }
      if (mobId !== undefined) skippedEntityIds.add(mobId);
    } else if (signal?.aborted) {
      break;
    } else {
      // Mob was unreachable or survived maxSwingsPerMob (stuck/fled): skip it and try next wild animal
      if (mobId !== undefined) skippedEntityIds.add(mobId);
      continue;
    }
  }

  if (huntedCount > 0) {
    return {
      ok: true,
      hunted_count: huntedCount,
      target_mob: lastMobName,
      summary: `已狩猎${lastMobName}x${huntedCount}`,
    };
  }
  if (abortedForHealth) {
    return {
      ok: false,
      hunted_count: 0,
      target_mob: lastMobName || targetMob,
      reason: "low_health_abort",
      summary: "生命偏低暂停狩猎",
    };
  }
  if (abortedForCreeper) {
    return {
      ok: false,
      hunted_count: 0,
      target_mob: lastMobName || targetMob,
      reason: "creeper_abort",
      threat_mob: "creeper",
      summary: "附近有苦力怕暂停狩猎",
    };
  }
  if (abortedForHostile) {
    return {
      ok: false,
      hunted_count: 0,
      target_mob: lastMobName || targetMob,
      reason: "hostile_nearby_abort",
      threat_mob: abortedForHostile,
      summary: `附近出现敌怪(${abortedForHostile})暂停狩猎`,
    };
  }
  if (failedUnreachable) {
    return {
      ok: false,
      hunted_count: 0,
      target_mob: lastMobName || targetMob,
      reason: "mob_unreachable",
      summary: `无法接近目标动物${lastMobName || targetMob || ""}`,
    };
  }
  return {
    ok: false,
    hunted_count: 0,
    target_mob: lastMobName || targetMob,
    reason: signal?.aborted ? "mc_goal_cancelled" : "hunt_failed",
    summary: "狩猎未能完成",
  };
}
