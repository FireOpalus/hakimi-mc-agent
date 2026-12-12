import { normalizeCanonicalItemId } from "./protocol.mjs";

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

export const RETREAT_HAZARD_BLOCKS = new Set([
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
