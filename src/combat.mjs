import vec3 from "vec3";
import pathfinderPkg from "mineflayer-pathfinder";
import { normalizeCanonicalItemId } from "./protocol.mjs";
import { MOVEMENT_PROFILES, applyMovementProfile } from "./navigation.mjs";
import {
  collectEquipmentSnapshot,
  equipBestWeapon,
  extractCanonicalItemName,
  getInventoryItems,
  getWeaponAttackCooldownMs,
  isWearingGoldArmor,
} from "./survival.mjs";

const { goals } = pathfinderPkg;
const { GoalFollow, GoalNearXZ } = goals;

export const HOSTILE_MOBS = new Set([
  "zombie",
  "zombie_villager",
  "skeleton",
  "wither_skeleton",
  "creeper",
  "spider",
  "cave_spider",
  "enderman",
  "witch",
  "pillager",
  "drowned",
  "husk",
  "stray",
  "slime",
  "magma_cube",
  "phantom",
  "bogged",
  "breeze",
  "blaze",
  "ghast",
  "hoglin",
  "zoglin",
  "piglin",
  "piglin_brute",
  "vindicator",
  "evoker",
  "ravager",
  "warden",
  "creaking",
  "shulker",
  "ender_dragon",
  "wither",
  "silverfish",
  "endermite",
  "guardian",
  "elder_guardian",
  "vex",
  "zombified_piglin",
]);

export const PROTECTED_ENTITIES = new Set([
  "player",
  "iron_golem",
  "snow_golem",
  "villager",
  "wandering_trader",
  "wolf",
  "cat",
  "parrot",
  "horse",
  "donkey",
  "mule",
  "llama",
  "trader_llama",
  "camel",
  "allay",
  "axolotl",
  "fox",
  "bee",
  "dolphin",
  "panda",
  "polar_bear",
  "ocelot",
  "sniffer",
  "armadillo",
  "cow",
  "pig",
  "sheep",
  "chicken",
  "rabbit",
  "turtle",
  "frog",
  "goat",
  "strider",
  "squid",
  "glow_squid",
  "bat",
  "cod",
  "salmon",
  "tropical_fish",
  "pufferfish",
  "mooshroom",
  "armor_stand",
  "item_frame",
  "glow_item_frame",
]);

export const AVOID_ALWAYS_MOBS = new Set(["warden", "ravager", "piglin_brute"]);
export const AERIAL_HOSTILE_MOBS = new Set(["phantom"]);
export const RANGED_SHIELD_MOBS = new Set([
  "skeleton",
  "stray",
  "bogged",
  "pillager",
  "drowned",
  "blaze",
  "ghast",
  "breeze",
  "shulker",
  "piglin",
]);
export const RANGED_HOSTILE_MOBS = new Set([
  "pillager",
  "skeleton",
  "stray",
  "bogged",
  "witch",
  "evoker",
  "blaze",
  "breeze",
  "ghast",
  "shulker",
  "guardian",
  "elder_guardian",
  "wither",
  "ender_dragon",
  "piglin",
]);
export const PROJECTILE_ENTITY_NAMES = new Set([
  "arrow",
  "spectral_arrow",
  "trident",
  "thrown_trident",
  "small_fireball",
  "fireball",
  "dragon_fireball",
  "wither_skull",
  "shulker_bullet",
  "llama_spit",
  "potion",
  "wind_charge",
]);
export const RANGED_PREFERRED_TARGETS = new Set([
  "phantom",
  "blaze",
  "ghast",
  "creeper",
  "shulker",
  "ender_dragon",
  "wither",
  "guardian",
  "elder_guardian",
]);
export const RANGED_WEAPON_NAMES = new Set(["bow", "crossbow"]);
export const ARROW_ITEM_NAMES = new Set(["arrow", "spectral_arrow", "tipped_arrow"]);
export const WATER_BLOCK_NAMES = new Set(["water", "flowing_water", "bubble_column"]);

const RETREAT_HAZARD_BLOCKS = new Set([
  "lava",
  "flowing_lava",
  "fire",
  "soul_fire",
  "campfire",
  "soul_campfire",
  "magma_block",
  "cactus",
  "sweet_berry_bush",
  "powder_snow",
  "wither_rose",
]);

export const GUARD_PLAYER_RADIUS = 10;
export const SELF_DEFENSE_RADIUS = 7;
export const MAX_LEASH_FROM_PLAYER = 14;
export const CREEPER_SAFE_DISTANCE = 7.5;
export const CREEPER_EVADE_RADIUS = CREEPER_SAFE_DISTANCE + 1;
export const CREEPER_SHIELD_CORNERED_DISTANCE = 5.0;
export const AVOID_HIGH_DANGER_RADIUS = 12;
export const MELEE_EVADE_RADIUS = 8;
export const MELEE_CRITICAL_INTERRUPT_RADIUS = 7;
export const RANGED_EVADE_RADIUS = 18;
export const AERIAL_EVADE_RADIUS = 20;
export const PHANTOM_SHIELD_RADIUS = 14;
export const DROWNED_CONSERVATIVE_RANGED_RADIUS = 12;
export const MELEE_FLEE_DISTANCE = 14;
export const RANGED_FLEE_DISTANCE = 26;
export const RETREAT_HEALTH_THRESHOLD = 7;
export const RESUME_HEALTH_THRESHOLD = 12;
export const MELEE_REACH = 3.2;
export const SHIELD_BLOCK_CYCLE_MS = 2_400;
export const SHIELD_BLOCK_WINDOW_MS = 1_000;
export const SHIELD_APPROACH_CYCLE_MS = 2_000;
export const SHIELD_APPROACH_BLOCK_MS = 750;
export const SHIELD_POST_HIT_WINDOW_MS = 1_800;
export const SHIELD_CLOSE_MELEE_ABORT_DIST = 5.0;
export const ENDERMAN_AGGRO_TTL_MS = 45_000;
export const ENDERMAN_HURT_AGGRO_RADIUS = 12;
export const ENDERMAN_RUSH_SPEED_THRESHOLD = 4.8;
export const NEUTRAL_MOB_AGGRO_TTL_MS = 45_000;

export function createCombatState() {
  return {
    retreating: false,
    shieldRaised: false,
    shieldWindowStartMs: -Infinity,
    approachShieldStartMs: -Infinity,
    lastDamageAtMs: -Infinity,
    lastAttackAtMs: -Infinity,
    activeTargetId: null,
    aggroEndermen: new Map(),
    endermanTracker: new Map(),
    aggroZombifiedPiglins: new Map(),
    aggroPiglins: new Map(),
  };
}

export function distanceBetween(a, b) {
  if (!a || !b) return Infinity;
  if (typeof a.distanceTo === "function") {
    const d = a.distanceTo(b);
    return Number.isFinite(d) ? d : Infinity;
  }
  return Math.hypot((b.x ?? 0) - (a.x ?? 0), (b.y ?? 0) - (a.y ?? 0), (b.z ?? 0) - (a.z ?? 0));
}

export function isTamedOrOwnedEntity(entity) {
  if (!entity || typeof entity !== "object") return false;
  if (entity.tamed === true || entity.isTamed === true) return true;
  if (typeof entity.owner === "string" && entity.owner.length > 0) return true;
  if (typeof entity.ownerUUID === "string" && entity.ownerUUID.length > 0) return true;
  if (Array.isArray(entity.metadata)) {
    for (const meta of entity.metadata) {
      if (meta && typeof meta === "object" && (meta.tamed === true || meta.owner)) {
        return true;
      }
    }
  }
  return false;
}

export function getEntityTrackingKey(entity) {
  if (!entity || typeof entity !== "object") return "";
  if (entity.id !== undefined && entity.id !== null && String(entity.id).length > 0) {
    return String(entity.id);
  }
  if (typeof entity.uuid === "string" && entity.uuid.length > 0) {
    return entity.uuid;
  }
  return "";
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
        const deltaDist = prev.dist - dist;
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
      dist,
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

function itemMatchesCanonical(item, targetName, bot = null) {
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

export { isWearingGoldArmor };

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

export function isAerialHostileEntity(entity) {
  if (!entity || typeof entity !== "object") return false;
  const name = normalizeCanonicalItemId(String(entity.name || ""));
  return Boolean(name && AERIAL_HOSTILE_MOBS.has(name));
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

function sleepAbortableMs(ms, isCancelled = null, signal = null) {
  if (ms <= 0 || signal?.aborted || isCancelled?.()) {
    return Promise.resolve(!(signal?.aborted || isCancelled?.()));
  }
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (signal && onAbort) {
        try {
          signal.removeEventListener("abort", onAbort);
        } catch {
          // Ignore listener removal errors
        }
      }
      resolve(ok);
    };
    const onAbort = () => finish(false);
    const timer = setTimeout(() => finish(!isCancelled?.()), ms);
    if (typeof timer.unref === "function") timer.unref();
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

/**
 * Find an available bow/crossbow + arrows in the bot's inventory (or main/off hand).
 */
export function findRangedWeaponAndAmmo(bot) {
  if (!bot) return null;
  let weapon = null;
  let weaponName = "";
  let arrow = null;
  let arrowCount = 0;

  const heldName = extractCanonicalItemName(bot.heldItem);
  if (RANGED_WEAPON_NAMES.has(heldName)) {
    weapon = bot.heldItem;
    weaponName = heldName;
  }

  const allItems = getInventoryItems(bot);
  const offHandSlot = Array.isArray(bot.inventory?.slots) ? bot.inventory.slots[45] : null;
  if (offHandSlot) {
    const offName = extractCanonicalItemName(offHandSlot);
    if (ARROW_ITEM_NAMES.has(offName)) {
      arrow = offHandSlot;
      arrowCount += Math.max(1, Math.floor(Number(offHandSlot.count ?? 1)));
    }
  }

  for (const item of allItems) {
    const name = extractCanonicalItemName(item);
    if (!name) continue;
    if (RANGED_WEAPON_NAMES.has(name)) {
      // Prefer bow over crossbow if both exist (faster repeated firing)
      if (!weapon || (weaponName === "crossbow" && name === "bow")) {
        weapon = item;
        weaponName = name;
      }
    } else if (ARROW_ITEM_NAMES.has(name)) {
      if (!arrow) arrow = item;
      const cnt = Math.floor(Number(item.count ?? 1));
      if (Number.isFinite(cnt) && cnt > 0) arrowCount += cnt;
    }
  }

  if (!weapon || !arrow || arrowCount <= 0) return null;
  return { weapon, weaponName, arrow, arrowCount };
}

/**
 * Perform a single bow/crossbow ranged shot against an allowed hostile target
 * (e.g., phantom, blaze, ghast, creeper). Strictly forbids shooting players/pets/protected mobs.
 */
export async function performRangedAttack(
  bot,
  target,
  {
    combatState = null,
    nowFn = Date.now,
    lookAtEntityFn = null,
    chargeMs = 950,
    signal = null,
    isCancelled = null,
    maxRange = 32,
    allowCreeper = true,
  } = {},
) {
  if (!bot?.entity?.position || !target?.position) {
    return { shot: false, reason: "invalid_target" };
  }
  const nowMs = nowFn();
  const cls = classifyCombatEntity(target, bot, combatState, nowMs);
  if (cls !== "engageable" && !(allowCreeper && cls === "creeper")) {
    return { shot: false, reason: "forbidden_target", classification: cls };
  }
  const ranged = findRangedWeaponAndAmmo(bot);
  if (!ranged) {
    return { shot: false, reason: "no_ranged_weapon_or_ammo" };
  }
  const dist = distanceBetween(bot.entity.position, target.position);
  if (!Number.isFinite(dist) || dist > maxRange) {
    return { shot: false, reason: "out_of_range", dist };
  }
  if (typeof bot.equip !== "function" || typeof bot.activateItem !== "function") {
    return { shot: false, reason: "ranged_unavailable" };
  }

  lowerShield(bot, combatState);

  const aimAtTarget = async () => {
    const pos = target.position;
    if (!pos) return;
    const ballisticLift = Math.min(2.6, dist * 0.045);
    const aimPoint = vec3(pos.x ?? 0, (pos.y ?? 0) + 1.1 + ballisticLift, pos.z ?? 0);
    if (typeof bot.lookAt === "function") {
      try {
        await bot.lookAt(aimPoint, true);
        return;
      } catch {
        // Fallback to lookAtEntityFn
      }
    }
    if (typeof lookAtEntityFn === "function") {
      lookAtEntityFn(bot, target);
    }
  };

  let activated = false;
  try {
    await bot.equip(ranged.weapon, "hand");
    await aimAtTarget();
    bot.activateItem(false);
    activated = true;
    const waitMs =
      ranged.weaponName === "crossbow"
        ? Math.max(0, Math.round(chargeMs * 1.25))
        : Math.max(0, Math.round(chargeMs));
    const okWait = await sleepAbortableMs(waitMs, isCancelled, signal);
    if (!okWait) {
      return { shot: false, aborted: true, reason: "mc_goal_cancelled", weapon: ranged.weaponName };
    }
    await aimAtTarget();
    bot.deactivateItem?.();
    activated = false;

    // Crossbow requires a second brief right-click to fire after loading
    if (ranged.weaponName === "crossbow") {
      if (waitMs > 0) {
        await sleepAbortableMs(Math.min(40, waitMs), isCancelled, signal);
      }
      if (!signal?.aborted && !isCancelled?.()) {
        bot.activateItem(false);
        bot.deactivateItem?.();
      }
    }

    if (combatState) {
      combatState.lastAttackAtMs = nowFn();
    }
    return { shot: true, weapon: ranged.weaponName, dist };
  } catch {
    return { shot: false, reason: "ranged_attack_failed", weapon: ranged.weaponName };
  } finally {
    if (activated) {
      try {
        bot.deactivateItem?.();
      } catch {
        // Ignore deactivate errors
      }
    }
  }
}

function isEntityStillPresent(bot, entity) {
  if (!bot?.entities || !entity) return false;
  if (entity.isValid === false || entity.dead === true) return false;
  if (typeof entity.health === "number" && entity.health <= 0) return false;
  const key = getEntityTrackingKey(entity);
  for (const ent of Object.values(bot.entities)) {
    if (!ent) continue;
    if (ent === entity) return true;
    if (key && getEntityTrackingKey(ent) === key) return true;
  }
  return false;
}

/**
 * Intentional hostile-mob hunting action (`mc.attack`).
 * - Strictly forbids PvP (players), tamed pets, protected mobs, and unprovoked zombified piglins.
 * - Uses bow/crossbow ranged attacks when available (especially for phantom/blaze/ghast/creeper).
 * - Never melees creepers; retreats immediately on low HP (`<= retreatHealth`).
 */
export async function executeAttackAction(bot, paramsOrOptions = {}, extraOptions = null) {
  const opts =
    extraOptions && typeof extraOptions === "object"
      ? { ...paramsOrOptions, ...extraOptions }
      : paramsOrOptions && typeof paramsOrOptions === "object"
        ? paramsOrOptions
        : {};

  const targetMob = normalizeCanonicalItemId(
    String(opts.targetMob ?? opts.target_mob ?? opts.mob ?? ""),
  );
  const rawMaxCount = Number(opts.maxCount ?? opts.max_count ?? opts.count ?? 1);
  const maxCount = Number.isFinite(rawMaxCount)
    ? Math.max(1, Math.min(10, Math.floor(rawMaxCount)))
    : 1;
  const rawMaxDist = Number(opts.maxDistance ?? opts.max_distance ?? opts.radius ?? 24);
  const maxDistance = Number.isFinite(rawMaxDist)
    ? Math.max(4, Math.min(48, rawMaxDist))
    : 24;
  const gotoGoal =
    typeof opts.gotoGoal === "function"
      ? opts.gotoGoal
      : typeof opts.gotoFn === "function"
        ? opts.gotoFn
        : null;
  const collectDrops = typeof opts.collectDrops === "function" ? opts.collectDrops : null;
  const autoEquip = opts.autoEquip !== false;
  const signal = opts.signal ?? null;
  const isCancelled =
    typeof opts.isCancelled === "function"
      ? () => Boolean(opts.isCancelled() || signal?.aborted)
      : () => Boolean(signal?.aborted);
  const nowFn = typeof opts.nowFn === "function" ? opts.nowFn : Date.now;
  const combatState = opts.combatState ?? createCombatState();
  const lookAtEntityFn = typeof opts.lookAtEntityFn === "function" ? opts.lookAtEntityFn : null;
  const scoreSpotFn = typeof opts.scoreSpotFn === "function" ? opts.scoreSpotFn : null;
  const checkColumnDryness =
    typeof opts.checkColumnDryness === "function" ? opts.checkColumnDryness : null;
  const retreatHealth =
    typeof opts.retreatHealth === "number" && Number.isFinite(opts.retreatHealth)
      ? opts.retreatHealth
      : RETREAT_HEALTH_THRESHOLD;
  const stepDelayMs =
    typeof opts.stepDelayMs === "number" && Number.isFinite(opts.stepDelayMs)
      ? Math.max(0, opts.stepDelayMs)
      : 120;
  const bowChargeMs =
    typeof opts.bowChargeMs === "number" && Number.isFinite(opts.bowChargeMs)
      ? Math.max(0, opts.bowChargeMs)
      : 900;
  const maxTicks =
    typeof opts.maxTicks === "number" && Number.isFinite(opts.maxTicks)
      ? Math.max(4, Math.floor(opts.maxTicks))
      : 60;
  const deadlineMs =
    typeof opts.deadlineMs === "number" && Number.isFinite(opts.deadlineMs)
      ? Math.max(200, opts.deadlineMs)
      : 25_000;

  if (!bot?.entity?.position) {
    return {
      ok: false,
      accepted: true,
      reason: "bot_not_ready",
      target_mob: targetMob,
      killed: 0,
      hits: 0,
      summary: "角色尚未就绪",
    };
  }

  // Zero PvP & Protected mob iron law at parameter boundary
  if (targetMob) {
    if (targetMob === "player" || PROTECTED_ENTITIES.has(targetMob)) {
      return {
        ok: false,
        accepted: false,
        reason: "forbidden_protected_target",
        target_mob: targetMob,
        killed: 0,
        hits: 0,
        summary: `禁止攻击受保护目标(${targetMob})`,
      };
    }
    if (!HOSTILE_MOBS.has(targetMob)) {
      return {
        ok: false,
        accepted: false,
        reason: "invalid_hostile_mob",
        target_mob: targetMob,
        killed: 0,
        hits: 0,
        summary: `目标(${targetMob})不是可攻击的敌对生物`,
      };
    }
  }

  const readHealth = () => {
    if (typeof opts.getHealth === "function") {
      const h = opts.getHealth();
      if (typeof h === "number" && Number.isFinite(h)) return h;
    }
    if (typeof bot.health === "number" && Number.isFinite(bot.health)) return bot.health;
    if (typeof opts.health === "number" && Number.isFinite(opts.health)) return opts.health;
    return 20;
  };

  const findNextTarget = (nowMs) => {
    const origin = bot.entity?.position;
    if (!origin) return null;
    const hasRanged = Boolean(findRangedWeaponAndAmmo(bot));
    let best = null;
    for (const ent of Object.values(bot.entities || {})) {
      if (!ent || ent === bot.entity || !ent.position) continue;
      if (ent.isValid === false || ent.dead === true) continue;
      if (
        ent.type === "player" ||
        (typeof ent.username === "string" && ent.username.trim().length > 0) ||
        isTamedOrOwnedEntity(ent)
      ) {
        continue;
      }
      const name = normalizeCanonicalItemId(String(ent.name || ""));
      if (!name || PROTECTED_ENTITIES.has(name) || !HOSTILE_MOBS.has(name)) continue;
      if (targetMob && name !== targetMob) continue;

      // NEVER attack unprovoked zombified piglins (even if requested by name!)
      if (name === "zombified_piglin" && !isZombifiedPiglinProvoked(ent, combatState, nowMs)) {
        continue;
      }
      // Do not provoke neutral piglins / neutral endermen / avoid-always bosses during untargeted clear
      if (!targetMob) {
        if (AVOID_ALWAYS_MOBS.has(name)) continue;
        if (name === "enderman" && !isEndermanProvoked(ent, combatState, nowMs)) continue;
        if (name === "piglin" && !isPiglinHostile(ent, bot, combatState, nowMs)) continue;
        if (name === "creeper" && !hasRanged) continue;
      }

      const dist = distanceBetween(origin, ent.position);
      if (!Number.isFinite(dist) || dist > maxDistance) continue;
      if (!best || dist < best.dist) {
        best = { entity: ent, name, dist };
      }
    }
    return best;
  };

  const toDropCoords = (pos) => {
    if (!pos) return null;
    if (Array.isArray(pos) && pos.length >= 3) {
      const x = Number(pos[0]);
      const y = Number(pos[1]);
      const z = Number(pos[2]);
      return Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z) ? [x, y, z] : null;
    }
    const x = Number(pos.x);
    const y = Number(pos.y);
    const z = Number(pos.z);
    return Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z) ? [x, y, z] : null;
  };

  const combatGotoOpts = Object.freeze({
    profile: MOVEMENT_PROFILES.COMBAT_NODIG,
    startProfile: MOVEMENT_PROFILES.COMBAT_NODIG,
    escalate: false,
    escalateOnStuck: false,
    allowRockEscape: false,
  });

  const triggerRetreat = (threatPos) => {
    lowerShield(bot, combatState);
    combatState.retreating = true;
    const origin = bot.entity?.position;
    if (origin && threatPos) {
      const dest = computeRetreatTarget(origin, threatPos, 12, null, {
        bot,
        scoreSpotFn,
        checkColumnDryness,
      });
      applyNoDigMovements(bot);
      try {
        bot.pathfinder?.setGoal?.(new GoalNearXZ(dest.x, dest.z, 2), true);
      } catch {
        // Ignore pathfinder errors
      }
      return [Math.round(dest.x), Math.round(dest.z)];
    }
    return null;
  };

  const startMs = nowFn();
  let killed = 0;
  let hits = 0;
  let rangedShots = 0;
  let lastMobName = targetMob;
  let currentTarget = null;
  let hitCurrentTarget = false;

  try {
    for (let tick = 0; tick < maxTicks; tick += 1) {
      const nowMs = nowFn();
      if (isCancelled()) {
        return {
          ok: killed > 0,
          accepted: true,
          aborted: true,
          reason: "mc_goal_cancelled",
          target_mob: targetMob || lastMobName,
          killed,
          hits,
          ranged_shots: rangedShots,
          summary: killed > 0 ? `已击杀${killed}只${lastMobName || "敌对生物"}（随后取消）` : "战斗已取消",
        };
      }
      if (nowMs - startMs >= deadlineMs) {
        break;
      }

      // Low-HP safety retreat check
      const hp = readHealth();
      if (hp <= retreatHealth) {
        const threat = currentTarget?.entity?.position || findNearestAnyHostile(bot, 16, combatState, nowMs)?.entity?.position;
        const fledTo = triggerRetreat(threat);
        return {
          ok: false,
          accepted: true,
          retreated: true,
          reason: "low_health_retreat",
          target_mob: targetMob || lastMobName,
          killed,
          hits,
          ranged_shots: rangedShots,
          fled_to: fledTo,
          summary: `生命值过低(${Math.round(hp)})，停止攻击并撤退`,
        };
      }

      // Check whether the previous active target died / despawned after taking hits
      if (currentTarget) {
        if (!isEntityStillPresent(bot, currentTarget.entity)) {
          if (hitCurrentTarget) {
            killed += 1;
            const dropCoords = toDropCoords(currentTarget.entity?.position);
            if (collectDrops && dropCoords && !isCancelled()) {
              try {
                await collectDrops(bot, dropCoords, signal);
              } catch {
                // Best-effort drop collection
              }
            }
          }
          currentTarget = null;
          hitCurrentTarget = false;
          if (killed >= maxCount) break;
        }
      }

      if (!currentTarget) {
        currentTarget = findNextTarget(nowMs);
        hitCurrentTarget = false;
        if (!currentTarget) {
          if (killed > 0) break;
          // Explain clearly if unprovoked zombified_piglin was skipped
          if (targetMob === "zombified_piglin") {
            return {
              ok: false,
              accepted: true,
              reason: "refused_unprovoked_zombified_piglin",
              target_mob: targetMob,
              killed: 0,
              hits,
              ranged_shots: rangedShots,
              summary: "禁止主动攻击未激怒的僵尸猪灵",
            };
          }
          return {
            ok: false,
            accepted: true,
            reason: "mob_not_found",
            target_mob: targetMob,
            killed: 0,
            hits,
            ranged_shots: rangedShots,
            summary: targetMob ? `附近未找到可攻击的${targetMob}` : "附近没有可攻击的敌对生物",
          };
        }
        lastMobName = currentTarget.name;
      }

      // Refresh distance & guard against surprise close creeper
      const origin = bot.entity.position;
      const targetEnt = currentTarget.entity;
      const targetName = currentTarget.name;
      const dist = distanceBetween(origin, targetEnt.position);
      const dy = (targetEnt.position.y ?? 0) - (origin.y ?? 0);

      if (targetName !== "creeper") {
        const sneakyCreeper = findNearestCreeper(bot, CREEPER_SAFE_DISTANCE);
        if (sneakyCreeper) {
          const fledTo = triggerRetreat(sneakyCreeper.entity.position);
          return {
            ok: killed > 0,
            accepted: true,
            retreated: true,
            reason: "creeper_standoff",
            target_mob: targetMob || lastMobName,
            killed,
            hits,
            ranged_shots: rangedShots,
            fled_to: fledTo,
            summary: "发现近距离苦力怕，优先撤离避爆",
          };
        }
      }

      const ranged = findRangedWeaponAndAmmo(bot);
      const wantsRanged =
        Boolean(ranged) &&
        (RANGED_PREFERRED_TARGETS.has(targetName) || dist > MELEE_REACH + 2 || dy > 2.5);

      if (targetName === "creeper" && !ranged) {
        return {
          ok: killed > 0,
          accepted: true,
          reason: "creeper_requires_ranged",
          target_mob: "creeper",
          killed,
          hits,
          ranged_shots: rangedShots,
          summary: "禁止近战攻击苦力怕，需要弓箭远程击杀",
        };
      }

      if (wantsRanged) {
        // Keep safe standoff against creepers before shooting
        if (targetName === "creeper" && dist < CREEPER_SAFE_DISTANCE) {
          const dest = computeRetreatTarget(origin, targetEnt.position, 10, null, {
            bot,
            scoreSpotFn,
            checkColumnDryness,
          });
          applyNoDigMovements(bot);
          if (gotoGoal) {
            try {
              await gotoGoal(new GoalNearXZ(dest.x, dest.z, 2), signal, combatGotoOpts);
            } catch {
              // Best-effort kite step
            }
          } else {
            try {
              bot.pathfinder?.setGoal?.(new GoalNearXZ(dest.x, dest.z, 2), true);
            } catch {
              // Ignore
            }
          }
          if (stepDelayMs > 0) {
            await sleepAbortableMs(stepDelayMs, isCancelled, signal);
          }
          continue;
        }

        const shotRes = await performRangedAttack(bot, targetEnt, {
          combatState,
          nowFn,
          lookAtEntityFn,
          chargeMs: bowChargeMs,
          signal,
          isCancelled,
          allowCreeper: true,
        });
        if (shotRes.shot) {
          hits += 1;
          rangedShots += 1;
          hitCurrentTarget = true;
          if (!isEntityStillPresent(bot, targetEnt)) {
            killed += 1;
            const dropCoords = toDropCoords(targetEnt.position);
            currentTarget = null;
            hitCurrentTarget = false;
            if (collectDrops && dropCoords && !isCancelled()) {
              try {
                await collectDrops(bot, dropCoords, signal);
              } catch {
                // Best-effort drop collection
              }
            }
            if (killed >= maxCount) break;
          }
        }
        if (stepDelayMs > 0) {
          await sleepAbortableMs(stepDelayMs, isCancelled, signal);
        }
        continue;
      }

      // Airborne mobs unreachable in melee without ranged gear
      if ((targetName === "phantom" || targetName === "ghast") && dy > 3.5) {
        return {
          ok: killed > 0,
          accepted: true,
          reason: "target_airborne_no_ranged",
          target_mob: targetName,
          killed,
          killed_count: killed,
          hits,
          ranged_shots: rangedShots,
          summary: `${targetName}位于高空且无弓箭，无法近战击杀`,
        };
      }

      // Melee engagement
      const weaponName = autoEquip
        ? await equipBestWeapon(bot)
        : extractCanonicalItemName(bot.heldItem);
      const cooldownMs = getWeaponAttackCooldownMs(weaponName);

      if (dist > MELEE_REACH) {
        applyNoDigMovements(bot);
        if (gotoGoal) {
          try {
            await gotoGoal(new GoalFollow(targetEnt, 2), signal, combatGotoOpts);
          } catch {
            // Check updated position anyway
          }
        } else {
          try {
            bot.pathfinder?.setGoal?.(new GoalFollow(targetEnt, 2), true);
          } catch {
            // Ignore
          }
        }
      }

      const freshDist = distanceBetween(bot.entity.position, targetEnt.position);
      if (freshDist <= MELEE_REACH) {
        // Re-verify safety immediately before swinging
        if (
          targetEnt.type === "player" ||
          (typeof targetEnt.username === "string" && targetEnt.username.trim().length > 0) ||
          isTamedOrOwnedEntity(targetEnt) ||
          PROTECTED_ENTITIES.has(targetName)
        ) {
          return {
            ok: false,
            accepted: false,
            reason: "forbidden_protected_target",
            target_mob: targetName,
            killed,
            killed_count: killed,
            hits,
            ranged_shots: rangedShots,
            summary: `禁止攻击受保护目标(${targetName})`,
          };
        }
        const elapsed = nowFn() - combatState.lastAttackAtMs;
        if (elapsed >= cooldownMs) {
          lowerShield(bot, combatState);
          if (typeof lookAtEntityFn === "function") {
            lookAtEntityFn(bot, targetEnt);
          }
          if (typeof bot.attack === "function") {
            try {
              bot.attack(targetEnt);
              combatState.lastAttackAtMs = nowFn();
              hits += 1;
              hitCurrentTarget = true;
            } catch {
              // Ignore attack error
            }
          }
          if (!isEntityStillPresent(bot, targetEnt)) {
            killed += 1;
            const dropCoords = toDropCoords(targetEnt.position);
            currentTarget = null;
            hitCurrentTarget = false;
            if (collectDrops && dropCoords && !isCancelled()) {
              try {
                await collectDrops(bot, dropCoords, signal);
              } catch {
                // Best-effort drop collection
              }
            }
            if (killed >= maxCount) break;
          }
        }
      }

      if (stepDelayMs > 0) {
        await sleepAbortableMs(stepDelayMs, isCancelled, signal);
      }
    }

    // Final check in case last hit killed the entity right before loop exit
    if (currentTarget && hitCurrentTarget && !isEntityStillPresent(bot, currentTarget.entity)) {
      killed += 1;
      const dropCoords = toDropCoords(currentTarget.entity?.position);
      if (collectDrops && dropCoords && !isCancelled()) {
        try {
          await collectDrops(bot, dropCoords, signal);
        } catch {
          // Best-effort drop collection
        }
      }
    }

    const ok = killed > 0;
    return {
      ok,
      accepted: true,
      reason: ok ? "ok" : hits > 0 ? "target_survived" : "attack_timeout",
      target_mob: targetMob || lastMobName,
      killed,
      killed_count: killed,
      hits,
      ranged_shots: rangedShots,
      summary: ok
        ? `已击杀${killed}只${lastMobName || "敌对生物"}（命中${hits}次${rangedShots > 0 ? `，远程${rangedShots}箭` : ""}）`
        : hits > 0
          ? `攻击${lastMobName || "目标"}命中${hits}次但尚未击杀`
          : `未能击杀${targetMob || lastMobName || "目标"}`,
    };
  } finally {
    lowerShield(bot, combatState);
  }
}
