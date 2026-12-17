import vec3 from "vec3";
import { normalizeCanonicalItemId } from "./protocol.mjs";
import { extractCanonicalItemName, isWearingGoldArmor } from "./survival.mjs";
import {
  AERIAL_HOSTILE_MOBS,
  AVOID_ALWAYS_MOBS,
  DROWNED_CONSERVATIVE_RANGED_RADIUS,
  ENDERMAN_AGGRO_TTL_MS,
  ENDERMAN_HURT_AGGRO_RADIUS,
  ENDERMAN_RUSH_SPEED_THRESHOLD,
  HOSTILE_MOBS,
  NEUTRAL_MOB_AGGRO_TTL_MS,
  PROTECTED_ENTITIES,
  RANGED_HOSTILE_MOBS,
  RANGED_SHIELD_MOBS,
  WATER_BLOCK_NAMES,
  distanceBetween,
  getEntityTrackingKey,
  isTamedOrOwnedEntity,
} from "./combat_constants.mjs";

export function isAerialHostileEntity(entity) {
  if (!entity || typeof entity !== "object") return false;
  const name = normalizeCanonicalItemId(String(entity.name || ""));
  return Boolean(name && AERIAL_HOSTILE_MOBS.has(name));
}

function pruneAggroEndermen(combatState, nowMs = Date.now()) {
  if (!(combatState?.aggroEndermen instanceof Map)) return;
  for (const [key, expiresAt] of combatState.aggroEndermen.entries()) {
    if (!Number.isFinite(expiresAt) || expiresAt <= nowMs) {
      combatState.aggroEndermen.delete(key);
    }
  }
}

export function markEndermanAggro(
  combatState,
  entityOrId,
  { nowMs = Date.now(), ttlMs = ENDERMAN_AGGRO_TTL_MS } = {},
) {
  if (!combatState) return false;
  if (!(combatState.aggroEndermen instanceof Map)) {
    combatState.aggroEndermen = new Map();
  }
  const key =
    typeof entityOrId === "string" || typeof entityOrId === "number"
      ? String(entityOrId)
      : getEntityTrackingKey(entityOrId);
  if (!key) return false;
  pruneAggroEndermen(combatState, nowMs);
  const dur = Math.max(1_000, Number.isFinite(ttlMs) ? ttlMs : ENDERMAN_AGGRO_TTL_MS);
  combatState.aggroEndermen.set(key, nowMs + dur);
  return true;
}

export function isEndermanTrackedAggro(entity, combatState = null, nowMs = Date.now()) {
  if (!combatState || !(combatState.aggroEndermen instanceof Map)) return false;
  const key = getEntityTrackingKey(entity);
  if (!key) return false;
  const expiresAt = combatState.aggroEndermen.get(key);
  if (expiresAt === undefined) return false;
  if (!Number.isFinite(expiresAt) || expiresAt <= nowMs) {
    combatState.aggroEndermen.delete(key);
    return false;
  }
  return true;
}

/**
 * Mark nearby endermen as aggro when the bot takes damage (handles Paper 26.1.2
 * metadata index drift and instant hit-then-teleport enderman attacks).
 */
export function recordBotHurtEndermanAggro(
  bot,
  combatState,
  { nowMs = Date.now(), attacker = null, radius = ENDERMAN_HURT_AGGRO_RADIUS } = {},
) {
  if (!bot || !combatState) return 0;
  let marked = 0;
  if (attacker) {
    const atkName = normalizeCanonicalItemId(String(attacker.name || ""));
    if (atkName === "enderman") {
      if (markEndermanAggro(combatState, attacker, { nowMs })) {
        marked += 1;
      }
    } else if (atkName === "zombified_piglin") {
      markZombifiedPiglinAggro(combatState, attacker, { nowMs });
    } else if (atkName === "piglin") {
      markPiglinAggro(combatState, attacker, { nowMs });
    }
  }
  const origin = bot.entity?.position;
  if (!origin) return marked;

  let hasCloseNonEndermanHostile = false;
  const candidateEndermen = [];
  for (const ent of Object.values(bot.entities || {})) {
    if (!ent || ent === bot.entity || !ent.position) continue;
    const name = normalizeCanonicalItemId(String(ent.name || ""));
    if (!name || !HOSTILE_MOBS.has(name)) continue;
    const dist = distanceBetween(origin, ent.position);
    if (name === "enderman") {
      if (dist <= radius) {
        candidateEndermen.push({ ent, dist });
      }
    } else if (dist <= 6) {
      hasCloseNonEndermanHostile = true;
    }
  }

  for (const { ent, dist } of candidateEndermen) {
    // Always mark endermen right next to the bot (<= 6m), or within radius (12m)
    // when no other melee mob is directly on top of the bot.
    if (dist <= 6 || !hasCloseNonEndermanHostile) {
      if (markEndermanAggro(combatState, ent, { nowMs })) {
        marked += 1;
      }
    }
  }
  return marked;
}

/**
 * Behavioral aggro detector: tracks enderman closing speed and teleport ambushes
 * so Paper 26.1.2 rushing endermen are caught even if metadata flags drift.
 */
export function observeEndermanBehavior(bot, combatState, { nowMs = Date.now() } = {}) {
  if (!bot?.entity?.position || !combatState) return 0;
  if (!(combatState.endermanTracker instanceof Map)) {
    combatState.endermanTracker = new Map();
  }
  pruneAggroEndermen(combatState, nowMs);

  const origin = bot.entity.position;
  const seenKeys = new Set();
  let newlyMarked = 0;

  for (const ent of Object.values(bot.entities || {})) {
    if (!ent || ent === bot.entity || !ent.position) continue;
    if (normalizeCanonicalItemId(String(ent.name || "")) !== "enderman") continue;
    const key = getEntityTrackingKey(ent);
    if (!key) continue;
    seenKeys.add(key);

    const dist = distanceBetween(origin, ent.position);
    const prev = combatState.endermanTracker.get(key);
    let rapidApproaches = prev ? prev.rapidApproaches : 0;

    // Velocity-based radial rush toward bot (~0.28 blocks/tick ≈ 5.6 m/s)
    if (ent.velocity && dist > 0.25 && dist <= 12) {
      const toBotX = ((origin.x ?? 0) - (ent.position.x ?? 0)) / dist;
      const toBotZ = ((origin.z ?? 0) - (ent.position.z ?? 0)) / dist;
      const radialSpeedPerTick = (ent.velocity.x ?? 0) * toBotX + (ent.velocity.z ?? 0) * toBotZ;
      if (radialSpeedPerTick >= 0.26) {
        if (markEndermanAggro(combatState, ent, { nowMs })) {
          newlyMarked += 1;
        }
      }
    }

    if (prev) {
      const dtSec = (nowMs - prev.atMs) / 1000;
      if (dtSec >= 0.05 && dtSec <= 4.0) {
        // Measure the mob's displacement against the same origin; a sprinting
        // player approaching a stationary neutral enderman is not under attack.
        const deltaDist = distanceBetween(origin, prev.position) - dist;
        const closingSpeed = deltaDist / dtSec;
        // Teleport ambush straight onto the bot
        if (deltaDist >= 4.5 && dist <= 5.5) {
          if (markEndermanAggro(combatState, ent, { nowMs })) {
            newlyMarked += 1;
          }
          rapidApproaches += 2;
        } else if (dist <= 12 && closingSpeed >= ENDERMAN_RUSH_SPEED_THRESHOLD) {
          rapidApproaches += 1;
          if (dist <= 7 || rapidApproaches >= 2) {
            if (markEndermanAggro(combatState, ent, { nowMs })) {
              newlyMarked += 1;
            }
          }
        } else if (deltaDist <= 0.2) {
          rapidApproaches = 0;
        }
      } else if (dtSec > 4.0) {
        rapidApproaches = 0;
      }
    }

    combatState.endermanTracker.set(key, {
      position: { x: ent.position.x, y: ent.position.y, z: ent.position.z },
      atMs: nowMs,
      rapidApproaches,
    });
  }

  for (const [key, sample] of combatState.endermanTracker.entries()) {
    if (!seenKeys.has(key) || nowMs - sample.atMs > 15_000) {
      combatState.endermanTracker.delete(key);
    }
  }
  return newlyMarked;
}

export function isEndermanProvoked(entity, combatState = null, nowMs = Date.now()) {
  if (!entity || typeof entity !== "object") return false;
  if (
    entity.isScreaming === true ||
    entity.angry === true ||
    entity.aggro === true ||
    entity.provoked === true ||
    entity.isStaring === true
  ) {
    return true;
  }
  if (Array.isArray(entity.metadata)) {
    // Defensive range 16..20 covers MC 1.20-1.21 (17/18) and Paper 26.1.2 metadata index drift
    for (let i = 16; i <= 20 && i < entity.metadata.length; i += 1) {
      const val = entity.metadata[i];
      if (val === true) {
        return true;
      }
      if (
        val &&
        typeof val === "object" &&
        (val.creepy === true || val.staredAt === true || val.angry === true)
      ) {
        return true;
      }
    }
  }
  if (combatState && isEndermanTrackedAggro(entity, combatState, nowMs)) {
    return true;
  }
  return false;
}

const ENDERMAN_STARE_SAFE_DOT = 0.96;

function isLookVectorNearNeutralEnderman(
  bot,
  lx,
  ly,
  lz,
  { combatState = null, nowMs = Date.now(), maxDist = 48 } = {},
) {
  const origin = bot?.entity?.position;
  if (!origin || !bot?.entities) return false;
  const eyeX = origin.x ?? 0;
  const eyeY = (origin.y ?? 0) + 1.62;
  const eyeZ = origin.z ?? 0;

  for (const ent of Object.values(bot.entities)) {
    if (!ent || ent === bot.entity || !ent.position) continue;
    if (normalizeCanonicalItemId(String(ent.name || "")) !== "enderman") continue;
    if (isEndermanProvoked(ent, combatState, nowMs)) continue;
    const dx = (ent.position.x ?? 0) - eyeX;
    const dy = (ent.position.y ?? 0) + 2.55 - eyeY;
    const dz = (ent.position.z ?? 0) - eyeZ;
    const dist = Math.hypot(dx, dy, dz);
    if (!Number.isFinite(dist) || dist <= 0.1 || dist > maxDist) continue;
    const dot = (lx * dx + ly * dy + lz * dz) / dist;
    if (dot >= ENDERMAN_STARE_SAFE_DOT) {
      return true;
    }
  }
  return false;
}

/**
 * Return true if looking at `targetPos` would point near a neutral Enderman's eyes.
 */
export function isLookTargetNearNeutralEnderman(
  bot,
  targetPos,
  { combatState = null, nowMs = Date.now(), maxDist = 48 } = {},
) {
  const origin = bot?.entity?.position;
  if (!origin || !targetPos) return false;
  const vx = (targetPos.x ?? 0) - (origin.x ?? 0);
  const vy = (targetPos.y ?? 0) - ((origin.y ?? 0) + 1.62);
  const vz = (targetPos.z ?? 0) - (origin.z ?? 0);
  const len = Math.hypot(vx, vy, vz);
  if (!Number.isFinite(len) || len <= 0.05) return false;
  return isLookVectorNearNeutralEnderman(bot, vx / len, vy / len, vz / len, {
    combatState,
    nowMs,
    maxDist,
  });
}

/**
 * Return true if the bot's current (yaw, pitch) gaze vector points into a neutral
 * Enderman's stare cone (Mineflayer convention: yaw=0 -> -Z, pitch>0 -> up).
 */
export function isBotLookingAtNeutralEnderman(
  bot,
  { combatState = null, nowMs = Date.now(), maxDist = 32 } = {},
) {
  const yaw = bot?.entity?.yaw;
  const pitch = bot?.entity?.pitch;
  if (
    typeof yaw !== "number" ||
    !Number.isFinite(yaw) ||
    typeof pitch !== "number" ||
    !Number.isFinite(pitch)
  ) {
    return false;
  }
  const cosP = Math.cos(pitch);
  const lx = -Math.sin(yaw) * cosP;
  const ly = Math.sin(pitch);
  const lz = -Math.cos(yaw) * cosP;
  return isLookVectorNearNeutralEnderman(bot, lx, ly, lz, { combatState, nowMs, maxDist });
}

/**
 * Tilt pitch slightly downward (-0.45 rad) if the bot is accidentally staring at a
 * neutral Enderman so pathfinder/idle horizontal glances never provoke one.
 */
export function avertGazeFromNeutralEnderman(
  bot,
  { combatState = null, nowMs = Date.now(), maxDist = 32 } = {},
) {
  if (!bot || typeof bot.look !== "function") return false;
  if (!isBotLookingAtNeutralEnderman(bot, { combatState, nowMs, maxDist })) {
    return false;
  }
  try {
    const res = bot.look(bot.entity.yaw, -0.45, true);
    if (res && typeof res.catch === "function") {
      res.catch(() => {});
    }
    return true;
  } catch {
    return false;
  }
}

export function itemMatchesCanonical(item, targetName, bot = null) {
  if (!item) return false;
  if (typeof item === "string") {
    return normalizeCanonicalItemId(item) === targetName;
  }
  if (typeof item !== "object") return false;
  if (extractCanonicalItemName(item) === targetName) return true;
  const rawId = Number.isInteger(item.type)
    ? item.type
    : Number.isInteger(item.itemId)
      ? item.itemId
      : Number.isInteger(item.id)
        ? item.id
        : null;
  if (rawId !== null && bot?.registry) {
    const targetDef = bot.registry.itemsByName?.[targetName];
    if (targetDef && targetDef.id === rawId) return true;
    const byId = bot.registry.items?.[rawId];
    if (byId && normalizeCanonicalItemId(byId.name) === targetName) return true;
  }
  if (
    typeof item.displayName === "string" &&
    normalizeCanonicalItemId(item.displayName) === targetName
  ) {
    return true;
  }
  return false;
}

export function isEntityInWater(entity, bot = null) {
  if (!entity || typeof entity !== "object") return false;
  const p = entity.position;
  if (p && bot && typeof bot.blockAt === "function") {
    try {
      const bx = Math.floor(p.x ?? 0);
      const by = Math.floor(p.y ?? 0);
      const bz = Math.floor(p.z ?? 0);
      const feet = bot.blockAt(vec3(bx, by, bz));
      const feetName = normalizeCanonicalItemId(feet?.name);
      if (WATER_BLOCK_NAMES.has(feetName)) return true;
      const head = bot.blockAt(vec3(bx, by + 1, bz));
      const headName = normalizeCanonicalItemId(head?.name);
      if (WATER_BLOCK_NAMES.has(headName)) return true;
      const below = bot.blockAt(vec3(bx, by - 1, bz));
      const belowName = normalizeCanonicalItemId(below?.name);
      if (
        feet &&
        (feetName === "air" || feetName === "cave_air" || feetName === "void_air" || feet.boundingBox === "empty") &&
        below &&
        below.boundingBox !== "empty" &&
        belowName &&
        !WATER_BLOCK_NAMES.has(belowName) &&
        belowName !== "air"
      ) {
        return false;
      }
    } catch {
      // Ignore partial mock lookup errors
    }
  }
  return Boolean(entity.isInWater);
}

/**
 * Detect whether a drowned entity is armed with a trident across Mineflayer & Paper 26.1.2
 * entity equipment representations (heldItem, mainHand, offHand, array/object equipment, numeric item IDs).
 */
export function isDrownedHoldingTrident(entity, bot = null) {
  if (!entity || typeof entity !== "object") return false;
  if (entity.hasTrident === true) return true;
  if (itemMatchesCanonical(entity.heldItem, "trident", bot)) return true;
  if (itemMatchesCanonical(entity.mainHand, "trident", bot)) return true;
  if (itemMatchesCanonical(entity.offHand, "trident", bot)) return true;
  if (Array.isArray(entity.equipment)) {
    for (const slotItem of entity.equipment) {
      if (itemMatchesCanonical(slotItem, "trident", bot)) return true;
    }
  } else if (entity.equipment && typeof entity.equipment === "object") {
    for (const slotItem of Object.values(entity.equipment)) {
      if (itemMatchesCanonical(slotItem, "trident", bot)) return true;
    }
  }
  return false;
}

/**
 * Treat trident-armed drowned at full ranged radius, and conservatively treat
 * in-water or close drowned (<= 12 blocks) as ranged/shield high threats so the
 * bot shields and flees instead of getting impaled when equipment sync lags.
 */
export function isDrownedHighThreat(entity, bot = null, dist = null) {
  if (!entity || typeof entity !== "object") return false;
  if (normalizeCanonicalItemId(String(entity.name || "")) !== "drowned") return false;
  if (isDrownedHoldingTrident(entity, bot)) return true;
  if (isEntityInWater(entity, bot) || isEntityInWater(bot?.entity, bot)) return true;
  const effectiveDist =
    typeof dist === "number" && Number.isFinite(dist)
      ? dist
      : bot?.entity?.position && entity.position
        ? distanceBetween(bot.entity.position, entity.position)
        : null;
  if (effectiveDist !== null && effectiveDist <= DROWNED_CONSERVATIVE_RANGED_RADIUS) {
    return true;
  }
  return false;
}


function pruneTimedEntityMap(map, nowMs = Date.now()) {
  if (!(map instanceof Map)) return;
  for (const [key, expiresAt] of map.entries()) {
    if (!Number.isFinite(expiresAt) || expiresAt <= nowMs) {
      map.delete(key);
    }
  }
}

export function markZombifiedPiglinAggro(
  combatState,
  entityOrId,
  { nowMs = Date.now(), ttlMs = NEUTRAL_MOB_AGGRO_TTL_MS } = {},
) {
  if (!combatState) return false;
  if (!(combatState.aggroZombifiedPiglins instanceof Map)) {
    combatState.aggroZombifiedPiglins = new Map();
  }
  const key =
    typeof entityOrId === "string" || typeof entityOrId === "number"
      ? String(entityOrId)
      : getEntityTrackingKey(entityOrId);
  if (!key) return false;
  pruneTimedEntityMap(combatState.aggroZombifiedPiglins, nowMs);
  const dur = Math.max(1_000, Number.isFinite(ttlMs) ? ttlMs : NEUTRAL_MOB_AGGRO_TTL_MS);
  combatState.aggroZombifiedPiglins.set(key, nowMs + dur);
  return true;
}

export function isZombifiedPiglinProvoked(entity, combatState = null, nowMs = Date.now()) {
  if (!entity || typeof entity !== "object") return false;
  if (
    entity.angry === true ||
    entity.aggro === true ||
    entity.provoked === true ||
    entity.isAggressive === true ||
    (typeof entity.angerTime === "number" && entity.angerTime > 0)
  ) {
    return true;
  }
  if (Array.isArray(entity.metadata)) {
    for (const val of entity.metadata) {
      if (val && typeof val === "object" && (val.angry === true || val.aggressive === true)) {
        return true;
      }
    }
  }
  if (combatState?.aggroZombifiedPiglins instanceof Map) {
    const key = getEntityTrackingKey(entity);
    if (key) {
      const expiresAt = combatState.aggroZombifiedPiglins.get(key);
      if (expiresAt !== undefined) {
        if (!Number.isFinite(expiresAt) || expiresAt <= nowMs) {
          combatState.aggroZombifiedPiglins.delete(key);
        } else {
          return true;
        }
      }
    }
  }
  return false;
}

export function markPiglinAggro(
  combatState,
  entityOrId,
  { nowMs = Date.now(), ttlMs = NEUTRAL_MOB_AGGRO_TTL_MS } = {},
) {
  if (!combatState) return false;
  if (!(combatState.aggroPiglins instanceof Map)) {
    combatState.aggroPiglins = new Map();
  }
  const key =
    typeof entityOrId === "string" || typeof entityOrId === "number"
      ? String(entityOrId)
      : getEntityTrackingKey(entityOrId);
  if (!key) return false;
  pruneTimedEntityMap(combatState.aggroPiglins, nowMs);
  const dur = Math.max(1_000, Number.isFinite(ttlMs) ? ttlMs : NEUTRAL_MOB_AGGRO_TTL_MS);
  combatState.aggroPiglins.set(key, nowMs + dur);
  return true;
}

export function isPiglinProvoked(entity, combatState = null, nowMs = Date.now()) {
  if (!entity || typeof entity !== "object") return false;
  if (
    entity.angry === true ||
    entity.aggro === true ||
    entity.provoked === true ||
    entity.isChargingCrossbow === true ||
    entity.isAggressive === true
  ) {
    return true;
  }
  if (Array.isArray(entity.metadata)) {
    for (const val of entity.metadata) {
      if (val && typeof val === "object" && (val.angry === true || val.aggressive === true)) {
        return true;
      }
    }
  }
  if (combatState?.aggroPiglins instanceof Map) {
    const key = getEntityTrackingKey(entity);
    if (key) {
      const expiresAt = combatState.aggroPiglins.get(key);
      if (expiresAt !== undefined) {
        if (!Number.isFinite(expiresAt) || expiresAt <= nowMs) {
          combatState.aggroPiglins.delete(key);
        } else {
          return true;
        }
      }
    }
  }
  return false;
}

export function isPiglinHostile(entity, bot = null, combatState = null, nowMs = Date.now()) {
  if (isPiglinProvoked(entity, combatState, nowMs)) return true;
  if (bot && isWearingGoldArmor(bot)) return false;
  return true;
}

export function isCreeperFusing(entity) {
  if (!entity || typeof entity !== "object") return false;
  if (
    entity.isFusing === true ||
    entity.ignited === true ||
    entity.swelling === true ||
    entity.creeperState === 1 ||
    (typeof entity.fuse === "number" && entity.fuse > 0)
  ) {
    return true;
  }
  if (Array.isArray(entity.metadata)) {
    if (entity.metadata[16] === 1 || entity.metadata[18] === true) {
      return true;
    }
    for (let i = 15; i <= 19 && i < entity.metadata.length; i += 1) {
      const val = entity.metadata[i];
      if (val && typeof val === "object" && (val.ignited === true || val.state === 1)) {
        return true;
      }
    }
  }
  return false;
}

export function isRangedHostileEntity(entity, bot = null, dist = null, combatState = null, nowMs = Date.now()) {
  if (!entity || typeof entity !== "object") return false;
  const name = normalizeCanonicalItemId(String(entity.name || ""));
  if (name === "piglin") {
    return isPiglinHostile(entity, bot, combatState, nowMs);
  }
  if (RANGED_HOSTILE_MOBS.has(name)) return true;
  if (name === "drowned") {
    return isDrownedHighThreat(entity, bot, dist);
  }
  return false;
}

export function isRangedShieldEntity(entity, bot = null, dist = null, combatState = null, nowMs = Date.now()) {
  if (!entity || typeof entity !== "object") return false;
  const name = normalizeCanonicalItemId(String(entity.name || ""));
  if (name === "piglin") {
    return isPiglinHostile(entity, bot, combatState, nowMs);
  }
  if (name === "drowned") {
    return isDrownedHighThreat(entity, bot, dist);
  }
  return RANGED_SHIELD_MOBS.has(name);
}

/**
 * Classify an entity under strict zero-PvP, neutral/pet protection,
 * creeper standoff, neutral-unless-provoked Nether mobs, and high-danger avoidance rules.
 *
 * Returns one of: "ignore" | "protected" | "neutral" | "creeper" | "avoid" | "engageable"
 */
export function classifyCombatEntity(entity, bot = null, combatState = null, nowMs = Date.now()) {
  if (!entity || typeof entity !== "object" || entity === bot?.entity || !entity.position) {
    return "ignore";
  }
  // Zero PvP iron law
  if (
    entity.type === "player" ||
    (typeof entity.username === "string" && entity.username.trim().length > 0)
  ) {
    return "protected";
  }
  // Tamed pet protection
  if (isTamedOrOwnedEntity(entity)) {
    return "protected";
  }

  const name = normalizeCanonicalItemId(String(entity.name || ""));
  if (!name || PROTECTED_ENTITIES.has(name)) {
    return "protected";
  }
  if (name === "creeper") {
    return "creeper";
  }
  if (AVOID_ALWAYS_MOBS.has(name)) {
    return "avoid";
  }
  if (name === "enderman") {
    return isEndermanProvoked(entity, combatState, nowMs) ? "engageable" : "avoid";
  }
  if (name === "zombified_piglin") {
    // NEVER attack unprovoked zombified piglins; treat provoked ones as high-threat avoid/defend
    return isZombifiedPiglinProvoked(entity, combatState, nowMs) ? "avoid" : "neutral";
  }
  if (name === "piglin") {
    return isPiglinHostile(entity, bot, combatState, nowMs) ? "engageable" : "neutral";
  }
  if (HOSTILE_MOBS.has(name)) {
    return "engageable";
  }
  return "protected";
}

