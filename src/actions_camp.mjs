import vec3 from "vec3";
import pathfinderPkg from "mineflayer-pathfinder";
import { normalizeCanonicalItemId, normalizeDimension } from "./protocol.mjs";
import {
  REPLACEABLE_BLOCKS,
  UNSAFE_GROUND_BLOCKS,
  isBedName,
  isInteractiveGroundBlock,
  placeInventoryItemSafely,
  sleepAbortable,
} from "./block_rules.mjs";
import {
  clearBotControlStates,
  isNearPlayerStructure,
  isPlayerBuildSignatureBlock,
  isProtectedFromModification,
} from "./navigation.mjs";
import {
  equipBestWeapon,
  extractCanonicalItemName,
  getInventoryItems,
  getWeaponAttackCooldownMs,
} from "./survival.mjs";
import { isCrampedEnclosedSpace } from "./crafting.mjs";
import {
  classifyCombatEntity,
  distanceBetween,
  findNearestAnyHostile,
  isEndermanProvoked,
  isEntityOccludedForThreat,
} from "./combat.mjs";

const { goals } = pathfinderPkg;
const { GoalFollow, GoalNear } = goals;

export const MIN_HUNT_COUNT = 1;
export const MAX_HUNT_COUNT = 5;
export const HUNT_SEARCH_RADIUS = 24;
export const BED_SEARCH_RADIUS = 16;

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

export const SAFE_PLACEABLE_BLOCKS = new Set([
  "torch",
  "soul_torch",
  "lantern",
  "soul_lantern",
  "campfire",
  "soul_campfire",
  "crafting_table",
  "furnace",
  "smoker",
  "blast_furnace",
  "chest",
  "barrel",
  "anvil",
  "chipped_anvil",
  "damaged_anvil",
  "enchanting_table",
  "brewing_stand",
  "composter",
  "smithing_table",
  "stonecutter",
  "grindstone",
  "loom",
  "cartography_table",
  "lectern",
  "bell",
  "bookshelf",
  "obsidian",
  "crying_obsidian",
  "cobblestone",
  "cobbled_deepslate",
  "deepslate",
  "stone",
  "dirt",
  "coarse_dirt",
  "netherrack",
  "glass",
  "oak_planks",
  "spruce_planks",
  "birch_planks",
  "jungle_planks",
  "acacia_planks",
  "dark_oak_planks",
  "mangrove_planks",
  "cherry_planks",
  "pale_oak_planks",
  "bamboo_planks",
  "crimson_planks",
  "warped_planks",
  "oak_door",
  "spruce_door",
  "birch_door",
  "jungle_door",
  "acacia_door",
  "dark_oak_door",
  "crimson_door",
  "warped_door",
  "oak_fence",
  "oak_fence_gate",
  "ladder",
  "scaffolding",
  "hay_block",
]);

export function isSafePlaceableBlock(itemName) {
  const clean = normalizeCanonicalItemId(itemName);
  if (!clean) return false;
  return SAFE_PLACEABLE_BLOCKS.has(clean) || isBedName(clean);
}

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

export function parsePlaceParams(params) {
  const rawItem = params?.item_name ?? params?.block_type ?? "";
  if (typeof rawItem !== "string") return { error: "invalid_item_name" };
  const itemName = normalizeCanonicalItemId(rawItem);
  if (!itemName) return { error: "invalid_item_name" };
  if (!isSafePlaceableBlock(itemName)) return { error: "block_not_placeable" };

  const hasAnyCoord =
    params?.x !== undefined || params?.y !== undefined || params?.z !== undefined;
  if (hasAnyCoord) {
    const x = Number(params?.x);
    const y = Number(params?.y);
    const z = Number(params?.z);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      return { error: "invalid_coordinates" };
    }
    return { itemName, targetPos: { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) } };
  }
  return { itemName };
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

function findNearestUnoccludedHostile(bot, maxDist = 8, combatState = null, nowMs = Date.now()) {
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

function countInventoryMatchingSet(bot, nameSet) {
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

export async function executeHuntAction(
  bot,
  params,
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
    let killed = false;
    let unreachableSwings = 0;
    const expectedDropSet = HUNT_EXPECTED_DROPS[found.name] || null;
    const beforeExpectedInv = expectedDropSet ? countInventoryMatchingSet(bot, expectedDropSet) : null;

    for (let swing = 0; swing < maxSwingsPerMob; swing += 1) {
      if (signal?.aborted) break;
      // Dynamically refresh entity reference from bot.entities
      if (mobId !== undefined && bot.entities?.[mobId]) {
        mob = bot.entities[mobId];
      }
      if (!isEntityAlive(bot, mob)) {
        killed = true;
        break;
      }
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
      if (!isEntityAlive(bot, mob)) {
        killed = true;
        break;
      }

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
        try {
          bot.attack(mob);
        } catch {
          break;
        }
        if (!isEntityAlive(bot, mob)) {
          killed = true;
          break;
        }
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

    if (killed || !isEntityAlive(bot, mob)) {
      huntedCount += 1;
      if (typeof collectDrops === "function") {
        await collectDrops(bot, lastPos, signal, {
          ...(expectedDropSet ? { expectedDropSet, beforeExpectedInv } : {}),
          maxAttempts: 2,
        });
      }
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
      summary: `已狩猎${lastMobName}x${huntedCount}并拾取掉落物`,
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

function hasCompleteBedAt(bot, pos) {
  if (!bot || typeof bot.blockAt !== "function" || !Array.isArray(pos) || pos.length < 3) {
    return false;
  }
  const [x, y, z] = pos;
  const primary = bot.blockAt(vec3(x, y, z));
  if (!primary || !isBedName(normalizeCanonicalItemId(primary.name))) return false;
  for (const [dx, dz] of [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ]) {
    const neighbor = bot.blockAt(vec3(x + dx, y, z + dz));
    if (neighbor && isBedName(normalizeCanonicalItemId(neighbor.name))) {
      return true;
    }
  }
  return false;
}

async function waitForCompleteBed(
  bot,
  pos,
  { signal = null, maxWaitMs = 450, pollMs = 40 } = {},
) {
  if (!bot || typeof bot.blockAt !== "function" || !Array.isArray(pos) || pos.length < 3) {
    return null;
  }
  if (hasCompleteBedAt(bot, pos)) {
    return bot.blockAt(vec3(pos[0], pos[1], pos[2]));
  }
  const deadline = Date.now() + Math.max(0, maxWaitMs);
  const stepMs = Math.max(10, Math.min(80, pollMs));
  while (!signal?.aborted && Date.now() < deadline) {
    const ok = await sleepAbortable(Math.min(stepMs, Math.max(1, deadline - Date.now())), signal);
    if (!ok) break;
    if (hasCompleteBedAt(bot, pos)) {
      return bot.blockAt(vec3(pos[0], pos[1], pos[2]));
    }
  }
  return bot.blockAt(vec3(pos[0], pos[1], pos[2]));
}

function isSleepTimeAllowed(bot) {
  const thunderstorm = Boolean(bot?.isRaining && Number(bot?.thunderState) > 0);
  if (thunderstorm) return true;
  const rawTod = bot?.time?.timeOfDay;
  if (typeof rawTod !== "number" || !Number.isFinite(rawTod)) return true;
  const tod = ((Math.floor(rawTod) % 24000) + 24000) % 24000;
  if (bot?.isRaining) {
    return tod >= 12010 && tod <= 23991;
  }
  return tod >= 12541 && tod <= 23458;
}

function hasMonstersInSleepBox(bot, centerPos, { combatState = null, nowMs = Date.now() } = {}) {
  if (!bot?.entities || !centerPos) return false;
  const cx = Number(Array.isArray(centerPos) ? centerPos[0] : centerPos.x);
  const cy = Number(Array.isArray(centerPos) ? centerPos[1] : centerPos.y);
  const cz = Number(Array.isArray(centerPos) ? centerPos[2] : centerPos.z);
  if (![cx, cy, cz].every(Number.isFinite)) return false;
  for (const ent of Object.values(bot.entities)) {
    if (!ent || ent === bot.entity || !ent.position) continue;
    const cls = classifyCombatEntity(ent, bot, combatState, nowMs);
    if (cls !== "engageable" && cls !== "creeper" && cls !== "avoid") continue;
    const name = normalizeCanonicalItemId(String(ent.name || ""));
    if (name === "enderman" && !isEndermanProvoked(ent, combatState, nowMs)) continue;
    const dx = Math.abs((ent.position.x ?? 0) - cx);
    const dy = (ent.position.y ?? 0) - cy;
    const dz = Math.abs((ent.position.z ?? 0) - cz);
    if (dx <= 8 && dz <= 8 && dy >= -6 && dy <= 5) {
      return true;
    }
  }
  return false;
}

function hasBedNearPosition(bot, pos, maxDist = 2.5) {
  if (!bot || !pos) return false;
  if (typeof bot.blockAt === "function") {
    const bx = Math.floor(pos.x ?? 0);
    const by = Math.floor(pos.y ?? 0);
    const bz = Math.floor(pos.z ?? 0);
    for (let dx = -2; dx <= 2; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dz = -2; dz <= 2; dz += 1) {
          try {
            const blk = bot.blockAt(vec3(bx + dx, by + dy, bz + dz));
            if (blk && isBedName(normalizeCanonicalItemId(blk.name))) {
              if (Math.hypot(dx, dy, dz) <= maxDist) return true;
            }
          } catch {
            // Ignore lookup errors
          }
        }
      }
    }
  }
  return false;
}

function mapSleepError(err) {
  const raw = String(err?.message || "").trim();
  const msg = raw.toLowerCase();
  if (msg.includes("night") || msg.includes("thunder") || msg.includes("day")) {
    return { reason: "not_night_or_thunder", detail: "not_night_yet" };
  }
  if (msg.includes("monster")) {
    return { reason: "monsters_nearby", detail: "monsters_nearby" };
  }
  if (msg.includes("occupied")) {
    return { reason: "bed_occupied", detail: "bed_occupied" };
  }
  if (msg.includes("far")) {
    return { reason: "bed_too_far", detail: "bed_too_far" };
  }
  if (msg.includes("half bed") || msg.includes("not a bed")) {
    return { reason: "bed_sync_incomplete", detail: "bed_sync_incomplete" };
  }
  if (msg.includes("cant click") || msg.includes("cannot click")) {
    return { reason: "cant_click_bed", detail: "cant_click_bed" };
  }
  if (msg.includes("already sleeping")) {
    return { reason: "already_sleeping", detail: "already_sleeping" };
  }
  if (msg.includes("not sleeping")) {
    return { reason: "sleep_timeout", detail: "sleep_timeout" };
  }
  if (msg.includes("obstruct") || msg.includes("blocked")) {
    return { reason: "bed_blocked", detail: "bed_blocked" };
  }
  const slug = msg
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  return { reason: "sleep_failed", detail: slug || "sleep_failed" };
}

export async function executeSleepAction(
  bot,
  _params,
  {
    signal = null,
    gotoGoal = null,
    dimension = "",
    isUnreachableFn = null,
    markUnreachableFn = null,
    bedSyncTimeoutMs = 450,
    bedSyncPollMs = 40,
    onPlacedPos = null,
    onReclaimedPos = null,
    inShelter = false,
    isCramped = null,
    collectDrops = null,
    combatState = null,
    nowFn = () => Date.now(),
    checkSleepTime = true,
  } = {},
) {
  if (!bot || !bot.entity?.position) {
    return { ok: false, reason: "bot_not_ready", summary: "角色尚未就绪" };
  }

  // P0 Nether/End bed explosion guard: beds explode in any non-overworld dimension!
  const rawDim = dimension || bot?.game?.dimension || "overworld";
  const normalizedDim = normalizeDimension(rawDim) || "overworld";
  if (normalizedDim !== "overworld") {
    return {
      ok: false,
      reason: "bed_explodes_in_dimension",
      dimension: normalizedDim,
      summary: `在${normalizedDim}维度使用床会引爆，已安全拒绝`,
    };
  }

  if (typeof bot.sleep !== "function") {
    return { ok: false, reason: "sleep_unavailable", summary: "当前客户端不支持睡觉动作" };
  }

  // Recover from Mineflayer's stale bot.isSleeping=true leak (e.g. after death while sleeping)
  if (bot.isSleeping === true && !hasBedNearPosition(bot, bot.entity.position, 2.5)) {
    try {
      bot.isSleeping = false;
    } catch {
      // Ignore read-only mock properties
    }
  }

  // Pre-check time-of-day/thunder BEFORE walking or placing an inventory bed
  if (checkSleepTime && !isSleepTimeAllowed(bot)) {
    return {
      ok: false,
      reason: "not_night_or_thunder",
      sleep_error_detail: "not_night_yet",
      placed_bed: false,
      summary: "当前是白天且非雷暴天气，暂不能睡觉",
    };
  }

  const findAdjacentBedHalf = (bpos) => {
    if (typeof bot.blockAt !== "function" || !Array.isArray(bpos) || bpos.length < 3) return null;
    for (const [dx, dz] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ]) {
      const nb = bot.blockAt(vec3(bpos[0] + dx, bpos[1], bpos[2] + dz));
      if (nb && isBedName(normalizeCanonicalItemId(nb.name))) {
        return [bpos[0] + dx, bpos[1], bpos[2] + dz];
      }
    }
    return null;
  };

  const attemptSleepOnBed = async (initialBedBlock, bpos, placedBed, headPosHint = null) => {
    if (typeof gotoGoal === "function") {
      try {
        await gotoGoal(new GoalNear(bpos[0], bpos[1], bpos[2], 1), signal);
      } catch {
        if (signal?.aborted) {
          return {
            ok: false,
            reason: "mc_goal_cancelled",
            sleep_error_detail: "mc_goal_cancelled",
            bed_pos: bpos,
            placed_bed: placedBed,
          };
        }
        if (typeof markUnreachableFn === "function") {
          markUnreachableFn(vec3(bpos[0], bpos[1], bpos[2]));
        }
        return {
          ok: false,
          reason: "bed_unreachable",
          sleep_error_detail: "bed_unreachable",
          bed_pos: bpos,
          placed_bed: placedBed,
        };
      }
    }
    if (signal?.aborted) {
      return {
        ok: false,
        reason: "mc_goal_cancelled",
        sleep_error_detail: "mc_goal_cancelled",
        bed_pos: bpos,
        placed_bed: placedBed,
      };
    }

    const refreshBedBlock = (targetTuple = bpos) => {
      if (typeof bot.blockAt === "function" && Array.isArray(targetTuple)) {
        const fresh = bot.blockAt(vec3(targetTuple[0], targetTuple[1], targetTuple[2]));
        if (fresh && isBedName(normalizeCanonicalItemId(fresh.name))) {
          return fresh;
        }
      }
      if (typeof bot.findBlocks === "function" && typeof bot.blockAt === "function") {
        const foundNear =
          bot.findBlocks({
            matching: (b) => Boolean(b && isBedName(b.name)),
            point: bot.entity.position,
            maxDistance: 6,
            count: 2,
          }) || [];
        if (foundNear.length > 0) {
          return bot.blockAt(foundNear[0]) || initialBedBlock;
        }
      }
      return initialBedBlock;
    };

    const otherHalfPos = headPosHint || findAdjacentBedHalf(bpos);
    let bedBlock = refreshBedBlock(bpos);
    let sleepErr = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      clearBotControlStates(bot);
      try {
        await bot.sleep(bedBlock);
        sleepErr = null;
        break;
      } catch (err) {
        sleepErr = err;
        if (signal?.aborted) break;
        const mapped = mapSleepError(err);
        if (attempt === 0 && mapped.reason === "already_sleeping") {
          if (typeof bot.wake === "function") {
            try {
              await bot.wake();
            } catch {
              // Ignore wake errors when recovering from stale sleeping state
            }
          }
          try {
            bot.isSleeping = false;
          } catch {
            // Ignore read-only mock properties
          }
          continue;
        }
        if (attempt === 0 && mapped.reason === "bed_sync_incomplete") {
          const synced = await waitForCompleteBed(bot, bpos, {
            signal,
            maxWaitMs: Math.max(200, bedSyncTimeoutMs),
            pollMs: bedSyncPollMs,
          });
          bedBlock = synced || refreshBedBlock(bpos);
          continue;
        }
        if (
          attempt < 2 &&
          (mapped.reason === "bed_too_far" ||
            mapped.reason === "cant_click_bed" ||
            mapped.reason === "sleep_timeout")
        ) {
          const retryPos = attempt === 0 && otherHalfPos ? otherHalfPos : bpos;
          if (typeof gotoGoal === "function") {
            try {
              await gotoGoal(new GoalNear(retryPos[0], retryPos[1], retryPos[2], 1), signal);
            } catch {
              // Keep trying best-effort click on current position
            }
          }
          if (signal?.aborted) break;
          clearBotControlStates(bot);
          if (typeof bot.lookAt === "function") {
            try {
              await bot.lookAt(vec3(retryPos[0] + 0.5, retryPos[1] + 0.5, retryPos[2] + 0.5), true);
            } catch {
              // Ignore lookAt errors
            }
          }
          bedBlock = refreshBedBlock(retryPos);
          continue;
        }
        break;
      }
    }

    if (sleepErr) {
      const { reason, detail } = mapSleepError(sleepErr);
      return {
        ok: false,
        reason,
        sleep_error_detail: detail,
        bed_pos: bpos,
        placed_bed: placedBed,
      };
    }
    return { ok: true, bed_pos: bpos, placed_bed: placedBed };
  };

  let lastFailure = null;

  // 1. Iterate ALL candidate nearby beds (sorted by distance, skipping blacklisted / already-tried)
  if (typeof bot.findBlocks === "function" && typeof bot.blockAt === "function") {
    const found =
      bot.findBlocks({
        matching: (b) => Boolean(b && isBedName(b.name)),
        point: bot.entity.position,
        maxDistance: BED_SEARCH_RADIUS,
        count: 16,
      }) || [];
    const origin = bot.entity.position;
    const candidates = [];
    const seenKeys = new Set();
    for (const p of found) {
      const blk = bot.blockAt(p);
      if (!blk || !isBedName(normalizeCanonicalItemId(blk.name))) continue;
      const bp = blk.position ?? p;
      const bpos = [Math.floor(bp.x), Math.floor(bp.y), Math.floor(bp.z)];
      const key = bpos.join(",");
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      if (typeof isUnreachableFn === "function" && isUnreachableFn(bp)) continue;
      const dist = Math.hypot(bp.x - origin.x, bp.y - origin.y, bp.z - origin.z);
      candidates.push({ blk, bpos, dist });
    }
    candidates.sort((a, b) => a.dist - b.dist);

    for (const cand of candidates) {
      if (signal?.aborted) {
        return { ok: false, reason: "mc_goal_cancelled", summary: "睡觉已取消" };
      }
      const res = await attemptSleepOnBed(cand.blk, cand.bpos, false);
      if (res.ok) {
        return {
          ok: true,
          slept: true,
          placed_bed: false,
          bed_pos: res.bed_pos,
          summary: `已在(${res.bed_pos.join(",")})入睡`,
        };
      }
      lastFailure = res;
      if (
        res.reason === "mc_goal_cancelled" ||
        res.reason === "not_night_or_thunder" ||
        res.reason === "monsters_nearby" ||
        res.reason === "already_sleeping"
      ) {
        return {
          ok: false,
          reason: res.reason,
          sleep_error_detail: res.sleep_error_detail || res.reason,
          placed_bed: false,
          bed_pos: res.bed_pos,
          summary: res.reason === "mc_goal_cancelled" ? "睡觉已取消" : `无法入睡:${res.reason}`,
        };
      }
      // Existing bed was unreachable/occupied/broken: continue trying remaining nearby beds
    }
  }

  // 2. Fallback: place an inventory bed if no existing bed was found or all existing beds were unreachable/occupied
  const bedItem = getInventoryItems(bot).find((it) => isBedName(extractCanonicalItemName(it)));
  if (bedItem) {
    // Do NOT waste an inventory bed inside a 1x1x2 shelter or cramped box where a 2-block bed cannot be slept in
    const crampedForBed =
      Boolean(inShelter) ||
      (typeof isCramped === "boolean" ? isCramped : false) ||
      (inShelter === true && isCrampedEnclosedSpace(bot, { inShelter: true }));
    if (crampedForBed) {
      return {
        ok: false,
        reason: "in_shelter_too_cramped",
        sleep_error_detail: "in_shelter_too_cramped",
        placed_bed: false,
        summary: "掩体空间过窄，无法放置双格床入睡，请先离开掩体或在安全空地放床",
      };
    }

    // Do NOT drop an inventory bed when hostiles are already inside the vanilla sleep monster box
    if (hasMonstersInSleepBox(bot, bot.entity.position, { combatState, nowMs: nowFn() })) {
      return {
        ok: false,
        reason: "monsters_nearby",
        sleep_error_detail: "monsters_nearby",
        placed_bed: false,
        summary: "附近有怪物游荡，无法放置床并入睡",
      };
    }

    const bedItemName = extractCanonicalItemName(bedItem);
    const placed = await placeInventoryItemSafely(bot, bedItem, { requireDouble: true, signal });
    if (placed.ok) {
      // Wait briefly for Paper to send both foot & head block_update packets before
      // calling bot.sleep(), avoiding the 1-tick "there's only half bed" race.
      const syncedBlock = await waitForCompleteBed(bot, placed.pos, {
        signal,
        maxWaitMs: bedSyncTimeoutMs,
        pollMs: bedSyncPollMs,
      });
      const bedBlock = syncedBlock || placed.block;
      const bpos = bedBlock?.position
        ? [Math.floor(bedBlock.position.x), Math.floor(bedBlock.position.y), Math.floor(bedBlock.position.z)]
        : placed.pos;
      // Locate BOTH bed halves (foot + head) so anti-grief never mistakes either half of our own bed for a player base!
      let headPos = findAdjacentBedHalf(bpos);
      if (!headPos && Array.isArray(placed.headPos) && placed.headPos.length >= 3) {
        headPos = [Math.floor(placed.headPos[0]), Math.floor(placed.headPos[1]), Math.floor(placed.headPos[2])];
      } else if (!headPos && Array.isArray(placed.headDir) && placed.headDir.length >= 2) {
        headPos = [bpos[0] + placed.headDir[0], bpos[1], bpos[2] + placed.headDir[1]];
      }
      const placedPositions = headPos ? [bpos, headPos] : [bpos];
      if (typeof onPlacedPos === "function") {
        for (const p of placedPositions) {
          try {
            onPlacedPos(p);
          } catch {
            // Ignore placed-pos callback errors
          }
        }
      }
      const res = await attemptSleepOnBed(bedBlock, bpos, true, headPos);
      if (res.ok) {
        return {
          ok: true,
          slept: true,
          placed_bed: true,
          bed_reclaimed: false,
          bed_pos: res.bed_pos,
          ...(headPos ? { bed_head_pos: headPos } : {}),
          placed_positions: placedPositions,
          summary: `已放床并入睡(${res.bed_pos.join(",")})`,
        };
      }

      // Sleep failed on a newly placed bed: reclaim it when safe so we don't leak beds in the wild!
      let bedReclaimed = false;
      const closeDanger = findNearestUnoccludedHostile(bot, 6, combatState, nowFn());
      if (
        !signal?.aborted &&
        res.reason !== "mc_goal_cancelled" &&
        !closeDanger &&
        typeof bot.dig === "function" &&
        typeof bot.blockAt === "function"
      ) {
        const liveBed =
          bot.blockAt(vec3(bpos[0], bpos[1], bpos[2])) ||
          (headPos ? bot.blockAt(vec3(headPos[0], headPos[1], headPos[2])) : null);
        if (liveBed && isBedName(normalizeCanonicalItemId(liveBed.name))) {
          const bedDropSet = bedItemName ? new Set([bedItemName]) : null;
          const beforeBedInv = bedDropSet ? countInventoryMatchingSet(bot, bedDropSet) : null;
          try {
            clearBotControlStates(bot);
            await bot.dig(liveBed);
            bedReclaimed = true;
            if (typeof collectDrops === "function") {
              await collectDrops(bot, bpos, signal, {
                ...(bedDropSet ? { expectedDropSet: bedDropSet, beforeExpectedInv: beforeBedInv } : {}),
                maxAttempts: 2,
              });
            }
            if (typeof onReclaimedPos === "function") {
              for (const p of placedPositions) {
                try {
                  onReclaimedPos(p);
                } catch {
                  // Ignore callback errors
                }
              }
            }
          } catch {
            bedReclaimed = false;
          }
        }
      }

      return {
        ok: false,
        reason: res.reason,
        sleep_error_detail: res.sleep_error_detail || res.reason,
        placed_bed: true,
        bed_reclaimed: bedReclaimed,
        bed_pos: res.bed_pos,
        ...(headPos ? { bed_head_pos: headPos } : {}),
        placed_positions: bedReclaimed ? [] : placedPositions,
        summary:
          res.reason === "mc_goal_cancelled"
            ? "睡觉已取消"
            : bedReclaimed
              ? `无法入睡:${res.reason}（已自动收回刚放下的床）`
              : `无法入睡:${res.reason}（床留在${res.bed_pos.join(",")}）`,
      };
    }
    if (placed.reason === "mc_goal_cancelled") {
      return { ok: false, reason: "mc_goal_cancelled", summary: "睡觉已取消" };
    }
    if (!lastFailure) {
      const failReason = placed.reason || "no_safe_placement_spot";
      return {
        ok: false,
        reason: failReason,
        sleep_error_detail: failReason === "no_safe_placement_spot" ? "bed_blocked" : failReason,
        placed_bed: false,
        summary: `无法放置床:${failReason}`,
      };
    }
  }

  if (lastFailure) {
    return {
      ok: false,
      reason: lastFailure.reason,
      sleep_error_detail: lastFailure.sleep_error_detail || lastFailure.reason,
      placed_bed: false,
      bed_pos: lastFailure.bed_pos,
      summary: lastFailure.reason === "bed_unreachable" ? "无法走到床边" : `无法入睡:${lastFailure.reason}`,
    };
  }

  return {
    ok: false,
    reason: "no_bed_nearby",
    sleep_error_detail: "no_bed_nearby",
    placed_bed: false,
    summary: "附近和背包都没有床",
  };
}

export async function executePlaceAction(
  bot,
  params,
  { signal = null, gotoGoal = null, ownPlacedPositions = null, onPlacedPos = null } = {},
) {
  const parsed = parsePlaceParams(params);
  if (parsed.error) {
    return { ok: false, reason: parsed.error, summary: `放置参数无效:${parsed.error}` };
  }
  const { itemName, targetPos } = parsed;
  if (!bot || !bot.entity?.position) {
    return { ok: false, reason: "bot_not_ready", summary: "角色尚未就绪" };
  }

  const item = getInventoryItems(bot).find((it) => extractCanonicalItemName(it) === itemName);
  if (!item) {
    return {
      ok: false,
      item_name: itemName,
      reason: "missing_item",
      summary: `背包里没有${itemName}`,
    };
  }

  // Explicit { x, y, z } placement with reach & anti-grief validation
  if (targetPos) {
    if (
      typeof bot.blockAt !== "function" ||
      typeof bot.equip !== "function" ||
      typeof bot.placeBlock !== "function"
    ) {
      return { ok: false, item_name: itemName, reason: "place_unavailable", summary: "当前客户端不支持放置方块" };
    }
    const { x: tx, y: ty, z: tz } = targetPos;
    const distToTarget = () => {
      const o = bot.entity?.position;
      if (!o) return Infinity;
      return Math.hypot(tx + 0.5 - o.x, ty + 0.5 - o.y, tz + 0.5 - o.z);
    };
    if (distToTarget() > 4.5 && typeof gotoGoal === "function") {
      try {
        await gotoGoal(new GoalNear(tx, ty, tz, 2), signal);
      } catch {
        return {
          ok: false,
          item_name: itemName,
          reason: signal?.aborted ? "mc_goal_cancelled" : "target_out_of_reach",
          summary: `无法走到目标放置点(${tx},${ty},${tz})附近`,
        };
      }
    }
    if (signal?.aborted) {
      return { ok: false, item_name: itemName, reason: "mc_goal_cancelled", summary: "放置已取消" };
    }
    if (distToTarget() > 4.5) {
      return {
        ok: false,
        item_name: itemName,
        reason: "target_out_of_reach",
        summary: `目标坐标(${tx},${ty},${tz})超出交互距离`,
      };
    }

    const origin = bot.entity.position;
    const bx = Math.floor(origin.x);
    const by = Math.floor(origin.y);
    const bz = Math.floor(origin.z);
    if (tx === bx && tz === bz && (ty === by || ty === by + 1)) {
      return {
        ok: false,
        item_name: itemName,
        reason: "target_occupied_by_bot",
        summary: "不能在自身碰撞箱位置放置方块",
      };
    }

    const targetBlk = bot.blockAt(vec3(tx, ty, tz));
    const targetName = normalizeCanonicalItemId(targetBlk?.name);
    if (targetBlk && targetName && !REPLACEABLE_BLOCKS.has(targetName)) {
      const isProtected =
        isPlayerBuildSignatureBlock(targetName) ||
        isNearPlayerStructure(bot, [tx, ty, tz], { ignorePositions: ownPlacedPositions });
      return {
        ok: false,
        item_name: itemName,
        reason: isProtected ? "protected_player_structure" : "target_not_replaceable",
        summary: isProtected
          ? `目标坐标(${tx},${ty},${tz})属于已有建筑，禁止覆盖`
          : `目标坐标(${tx},${ty},${tz})已被${targetName}占用`,
      };
    }

    // Anti-grief: reject placing blocks inside/touching player structures unless own-placed
    const isProtectedSpot = isProtectedFromModification(bot, [tx, ty, tz], {
      ignorePositions: ownPlacedPositions,
      checkSelf: true,
    });
    if (isProtectedSpot && params?.allow_near_structure !== true) {
      // Allow safe utility stations/lighting (torch/bed/crafting_table/furnace/chest/obsidian) on empty air if ref is non-interactive,
      // but reject replacing non-air foliage or placing bulk terrain/grief blocks onto player structures.
      const isSafeUtility =
        itemName === "torch" ||
        itemName === "soul_torch" ||
        itemName === "lantern" ||
        itemName === "obsidian" ||
        itemName === "crafting_table" ||
        itemName === "furnace" ||
        itemName === "chest" ||
        isBedName(itemName);
      if (!isSafeUtility || (targetName && targetName !== "air" && targetName !== "cave_air" && targetName !== "void_air")) {
        return {
          ok: false,
          item_name: itemName,
          reason: "protected_player_structure",
          summary: `目标坐标(${tx},${ty},${tz})紧邻玩家建筑，已安全拒绝放置`,
        };
      }
    }

    // Find a valid solid non-interactive reference face among all 6 neighbors (prefer ground below first)
    const refDirs = [
      [0, -1, 0],
      [1, 0, 0],
      [-1, 0, 0],
      [0, 0, 1],
      [0, 0, -1],
      [0, 1, 0],
    ];
    let refBlock = null;
    let faceVec = null;
    for (const [dx, dy, dz] of refDirs) {
      const nb = bot.blockAt(vec3(tx + dx, ty + dy, tz + dz));
      if (!nb) continue;
      const nbName = normalizeCanonicalItemId(nb.name);
      if (!nbName || UNSAFE_GROUND_BLOCKS.has(nbName) || isInteractiveGroundBlock(nbName)) continue;
      if (nb.boundingBox && nb.boundingBox !== "block") continue;
      refBlock = nb;
      faceVec = vec3(-dx, -dy, -dz);
      break;
    }
    if (!refBlock || !faceVec) {
      return {
        ok: false,
        item_name: itemName,
        reason: "no_adjacent_support_block",
        summary: `目标坐标(${tx},${ty},${tz})周围没有可附着的实体方块`,
      };
    }

    try {
      await bot.equip(item, "hand");
      if (typeof bot.lookAt === "function") {
        try {
          await bot.lookAt(vec3(tx + 0.5, ty + 0.5, tz + 0.5), true);
        } catch {
          // Ignore lookAt errors
        }
      }
      await bot.placeBlock(refBlock, faceVec);
      const placedPosTuple = [tx, ty, tz];
      let explicitHeadPos = null;
      if (isBedName(itemName) && typeof bot.blockAt === "function") {
        for (const [dx, dz] of [
          [1, 0],
          [-1, 0],
          [0, 1],
          [0, -1],
        ]) {
          const nb = bot.blockAt(vec3(tx + dx, ty, tz + dz));
          if (nb && isBedName(normalizeCanonicalItemId(nb.name))) {
            explicitHeadPos = [tx + dx, ty, tz + dz];
            break;
          }
        }
      }
      const placedPositions = explicitHeadPos ? [placedPosTuple, explicitHeadPos] : [placedPosTuple];
      if (typeof onPlacedPos === "function") {
        for (const p of placedPositions) {
          try {
            onPlacedPos(p);
          } catch {
            // Ignore placed-pos callback errors
          }
        }
      }
      return {
        ok: true,
        item_name: itemName,
        placed_pos: placedPosTuple,
        ...(explicitHeadPos ? { bed_head_pos: explicitHeadPos } : {}),
        placed_positions: placedPositions,
        station_pos: { x: tx, y: ty, z: tz },
        summary: `已放置${itemName}(${tx},${ty},${tz})`,
      };
    } catch {
      return {
        ok: false,
        item_name: itemName,
        reason: "place_failed",
        summary: `在(${tx},${ty},${tz})放置${itemName}失败`,
      };
    }
  }

  const placed = await placeInventoryItemSafely(bot, item, {
    requireDouble: isBedName(itemName),
    signal,
  });
  if (!placed.ok) {
    return {
      ok: false,
      item_name: itemName,
      reason: placed.reason,
      summary: `放置${itemName}失败:${placed.reason}`,
    };
  }
  const headPos =
    Array.isArray(placed.headPos) && placed.headPos.length >= 3
      ? [Math.floor(placed.headPos[0]), Math.floor(placed.headPos[1]), Math.floor(placed.headPos[2])]
      : null;
  const placedPositions = headPos ? [placed.pos, headPos] : [placed.pos];
  if (typeof onPlacedPos === "function") {
    for (const p of placedPositions) {
      try {
        onPlacedPos(p);
      } catch {
        // Ignore placed-pos callback errors
      }
    }
  }
  return {
    ok: true,
    item_name: itemName,
    placed_pos: placed.pos,
    ...(headPos ? { bed_head_pos: headPos } : {}),
    placed_positions: placedPositions,
    station_pos: { x: placed.pos[0], y: placed.pos[1], z: placed.pos[2] },
    summary: `已放置${itemName}(${placed.pos.join(",")})`,
  };
}
