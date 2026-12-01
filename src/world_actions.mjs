import vec3 from "vec3";
import pathfinderPkg from "mineflayer-pathfinder";
import { normalizeCanonicalItemId, normalizeDimension, normalizePlayerId } from "./protocol.mjs";
import * as navigation from "./navigation.mjs";
import {
  MOVEMENT_PROFILES,
  SAFE_SCAFFOLD_BLOCKS,
  applyMovementProfile,
  clearBotControlStates,
  isNearPlayerStructure,
  isPlayerBuildSignatureBlock,
} from "./navigation.mjs";
import {
  executeDropJunkAction,
  extractCanonicalItemName,
  equipBestHarvestTool,
  equipBestWeapon,
  getArmorInfo,
  getInventoryItems,
  getWeaponAttackCooldownMs,
  getWeaponScore,
  isSafeFoodItem,
} from "./survival.mjs";
import { findNearestAnyHostile } from "./combat.mjs";
import {
  CRAFTING_TABLE_SEARCH_RADIUS,
  countInventoryByName,
  executeCraftAction,
  findNearbyCraftingTable,
  getPlanksForLog,
  isCrampedEnclosedSpace,
  isPlanksName,
} from "./crafting.mjs";

const { goals } = pathfinderPkg;
const { GoalBlock, GoalFollow, GoalNear } = goals;

export const MIN_HUNT_COUNT = 1;
export const MAX_HUNT_COUNT = 3;
export const MIN_TRANSFER_COUNT = 1;
export const MAX_TRANSFER_COUNT = 64;
export const HUNT_SEARCH_RADIUS = 24;
export const CHEST_SEARCH_RADIUS = 16;
export const BED_SEARCH_RADIUS = 16;
export const GIVE_MAX_DISTANCE = 24;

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

export const PICKAXE_HARVEST_TIER = Object.freeze({
  wooden: 1,
  golden: 1,
  stone: 2,
  iron: 3,
  diamond: 4,
  netherite: 5,
});

const TIER_TO_PICKAXE_NAME = Object.freeze({
  1: "wooden_pickaxe",
  2: "stone_pickaxe",
  3: "iron_pickaxe",
  4: "diamond_pickaxe",
});

const BLOCK_MIN_PICKAXE_TIER = Object.freeze({
  stone: 1,
  cobblestone: 1,
  deepslate: 1,
  cobbled_deepslate: 1,
  andesite: 1,
  diorite: 1,
  granite: 1,
  sandstone: 1,
  red_sandstone: 1,
  netherrack: 1,
  basalt: 1,
  blackstone: 1,
  coal_ore: 1,
  deepslate_coal_ore: 1,
  nether_quartz_ore: 1,
  nether_gold_ore: 1,
  furnace: 1,
  blast_furnace: 1,
  smoker: 1,
  anvil: 1,
  chipped_anvil: 1,
  damaged_anvil: 1,
  enchanting_table: 1,
  brewing_stand: 1,
  stone_bricks: 1,
  iron_ore: 2,
  deepslate_iron_ore: 2,
  copper_ore: 2,
  deepslate_copper_ore: 2,
  lapis_ore: 2,
  deepslate_lapis_ore: 2,
  raw_iron_block: 2,
  iron_block: 2,
  gold_ore: 3,
  deepslate_gold_ore: 3,
  diamond_ore: 3,
  deepslate_diamond_ore: 3,
  emerald_ore: 3,
  deepslate_emerald_ore: 3,
  redstone_ore: 3,
  deepslate_redstone_ore: 3,
  obsidian: 4,
  crying_obsidian: 4,
  ancient_debris: 4,
});

const REPLACEABLE_BLOCKS = new Set([
  "air",
  "cave_air",
  "void_air",
  "short_grass",
  "grass",
  "tall_grass",
  "short_dry_grass",
  "tall_dry_grass",
  "fern",
  "large_fern",
  "dead_bush",
  "bush",
  "leaf_litter",
  "wildflowers",
  "pink_petals",
  "snow",
  "vine",
  "glow_lichen",
  "dandelion",
  "poppy",
  "blue_orchid",
  "allium",
  "azure_bluet",
  "red_tulip",
  "orange_tulip",
  "white_tulip",
  "pink_tulip",
  "oxeye_daisy",
  "cornflower",
  "lily_of_the_valley",
  "sunflower",
  "lilac",
  "rose_bush",
  "peony",
  "brown_mushroom",
  "red_mushroom",
]);

const EXPOSED_NEIGHBOR_BLOCKS = new Set([
  ...REPLACEABLE_BLOCKS,
  "water",
  "torch",
  "wall_torch",
  "soul_torch",
  "lantern",
  "rail",
  "vine",
  "oak_leaves",
  "birch_leaves",
  "spruce_leaves",
  "jungle_leaves",
  "acacia_leaves",
  "dark_oak_leaves",
  "cherry_leaves",
]);

const UNSAFE_GROUND_BLOCKS = new Set([
  "air",
  "cave_air",
  "void_air",
  "water",
  "lava",
  "fire",
  "soul_fire",
  "cactus",
  "magma_block",
  "sweet_berry_bush",
  "campfire",
  "soul_campfire",
  "powder_snow",
  "lily_pad",
  "scaffolding",
  "short_grass",
  "grass",
  "tall_grass",
  "fern",
  "dead_bush",
  "snow",
]);

const PLACE_OFFSETS_XZ = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
  [1, 1],
  [1, -1],
  [-1, 1],
  [-1, -1],
  [2, 0],
  [-2, 0],
  [0, 2],
  [0, -2],
];

const CHEST_BLOCK_NAMES = new Set(["chest", "trapped_chest", "barrel"]);

const DEPOSIT_PROTECTED_ITEMS = new Set([
  "shield",
  "totem_of_undying",
  "elytra",
  "bow",
  "crossbow",
  "arrow",
  "spectral_arrow",
  "tipped_arrow",
  "torch",
  "soul_torch",
  "crafting_table",
  "furnace",
  "water_bucket",
  "bucket",
  "flint_and_steel",
  "shears",
  "compass",
  "clock",
  "diamond",
  "iron_ingot",
  "gold_ingot",
  "netherite_ingot",
  "netherite_scrap",
  "ender_pearl",
  "blaze_rod",
  "blaze_powder",
  "ender_eye",
  "eye_of_ender",
  "obsidian",
  "golden_apple",
  "enchanted_golden_apple",
]);

export function isBedName(name) {
  const clean = normalizeCanonicalItemId(name);
  return Boolean(clean && clean.endsWith("_bed"));
}

export function isSafePlaceableBlock(itemName) {
  const clean = normalizeCanonicalItemId(itemName);
  if (!clean) return false;
  return SAFE_PLACEABLE_BLOCKS.has(clean) || isBedName(clean);
}

export const SAFE_UNSTICK_SCAFFOLD_BLOCKS = SAFE_SCAFFOLD_BLOCKS;

/**
 * Configure pathfinder Movements safely. Delegates to `navigation.mjs` profiles:
 * - Default (`cruise_walk`): `canDig=false`, `allow1by1towers=false`, empty scaffolding.
 * - Explicit `profile` or `{ allowDig, maxDropDown, allowStepScaffold }` forwards cleanly.
 */
export function applySafeMovements(
  bot,
  { profile = null, allowDig = false, maxDropDown = 3, allowStepScaffold = false, health = null } = {},
) {
  const chosenProfile = profile || MOVEMENT_PROFILES.CRUISE_WALK;
  return applyMovementProfile(bot, chosenProfile, {
    allowDig,
    maxDropDown,
    allowStepScaffold,
    health,
  });
}

/**
 * Verify that the bot holds or carries a high enough pickaxe tier to obtain
 * drops from `blockName`. Prevents 35s timeouts or 0-drop mining with wood/hand.
 */
export function checkHarvestToolTier(bot, blockName) {
  const clean = normalizeCanonicalItemId(blockName);
  if (!clean || !Object.hasOwn(BLOCK_MIN_PICKAXE_TIER, clean)) {
    return { ok: true, minTier: 0, haveTier: 0, bestTool: "" };
  }
  if (!bot?.inventory || typeof bot.inventory !== "object") {
    return { ok: true, skipped: true, minTier: 0, haveTier: 0, bestTool: "" };
  }
  const minTier = BLOCK_MIN_PICKAXE_TIER[clean];
  const requiredTool = TIER_TO_PICKAXE_NAME[minTier] || "wooden_pickaxe";

  let haveTier = 0;
  let bestTool = "";
  const candidates = [];
  if (bot?.heldItem) candidates.push(bot.heldItem);
  for (const it of getInventoryItems(bot)) {
    candidates.push(it);
  }

  for (const item of candidates) {
    const name = extractCanonicalItemName(item);
    if (!name.endsWith("_pickaxe")) continue;
    const prefix = name.slice(0, -"_pickaxe".length);
    const tier = PICKAXE_HARVEST_TIER[prefix] ?? 0;
    if (tier > haveTier) {
      haveTier = tier;
      bestTool = name;
    }
  }

  if (haveTier < minTier) {
    return {
      ok: false,
      reason: "tool_tier_too_low",
      requiredTool,
      bestTool,
      minTier,
      haveTier,
    };
  }
  return { ok: true, minTier, haveTier, bestTool };
}

/**
 * Return true when at least one of the 6 cardinal neighbors of `pos` is air or
 * non-solid so `mine`/`gather` prefers reachable surface/cave-wall blocks over
 * deeply buried stone/ore that causes pathfinder timeouts.
 */
export function hasExposedFace(bot, pos) {
  if (!bot || typeof bot.blockAt !== "function" || !pos) return true;
  const x = Math.floor(Array.isArray(pos) ? pos[0] : pos.x);
  const y = Math.floor(Array.isArray(pos) ? pos[1] : pos.y);
  const z = Math.floor(Array.isArray(pos) ? pos[2] : pos.z);
  if (![x, y, z].every(Number.isFinite)) return true;

  const dirs = [
    [1, 0, 0],
    [-1, 0, 0],
    [0, 1, 0],
    [0, -1, 0],
    [0, 0, 1],
    [0, 0, -1],
  ];
  let checkedAny = false;
  for (const [dx, dy, dz] of dirs) {
    let blk = null;
    try {
      blk = bot.blockAt(vec3(x + dx, y + dy, z + dz));
    } catch {
      blk = null;
    }
    if (!blk) continue;
    checkedAny = true;
    const name = normalizeCanonicalItemId(blk.name);
    if (EXPOSED_NEIGHBOR_BLOCKS.has(name) || blk.boundingBox === "empty") {
      return true;
    }
  }
  return !checkedAny;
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

export function parseChestParams(params) {
  const rawMode = params?.mode === undefined || params?.mode === "" ? "deposit" : params.mode;
  if (typeof rawMode !== "string") return { error: "invalid_chest_mode" };
  const mode = rawMode.trim().toLowerCase();
  if (mode !== "deposit" && mode !== "withdraw" && mode !== "inspect") {
    return { error: "invalid_chest_mode" };
  }

  let itemName = "";
  if (params?.item_name !== undefined && params?.item_name !== null && params?.item_name !== "") {
    if (typeof params.item_name !== "string") return { error: "invalid_item_name" };
    const clean = normalizeCanonicalItemId(params.item_name);
    if (!clean) return { error: "invalid_item_name" };
    itemName = clean;
  }
  if (mode === "withdraw" && !itemName) {
    return { error: "item_name_required" };
  }

  const explicitCount = params?.count !== undefined && params?.count !== null;
  const rawCount = explicitCount ? params.count : 16;
  if (
    typeof rawCount !== "number" ||
    !Number.isInteger(rawCount) ||
    rawCount < MIN_TRANSFER_COUNT ||
    rawCount > MAX_TRANSFER_COUNT
  ) {
    return { error: "invalid_chest_count" };
  }
  return { mode, itemName, count: rawCount, explicitCount };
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

export function parseGiveParams(params) {
  const targetPlayer = normalizePlayerId(params?.target_player ?? params?.player ?? "");
  if (!targetPlayer) return { error: "invalid_target_player" };

  const rawItem = params?.item_name ?? "";
  if (typeof rawItem !== "string") return { error: "invalid_item_name" };
  const itemName = normalizeCanonicalItemId(rawItem);
  if (!itemName) return { error: "invalid_item_name" };

  const rawCount = params?.count === undefined ? 1 : params.count;
  if (
    typeof rawCount !== "number" ||
    !Number.isInteger(rawCount) ||
    rawCount < MIN_TRANSFER_COUNT ||
    rawCount > MAX_TRANSFER_COUNT
  ) {
    return { error: "invalid_give_count" };
  }
  return { targetPlayer, itemName, count: rawCount };
}

function sleepAbortable(ms, signal) {
  if (signal?.aborted) return Promise.resolve(false);
  const delay = Math.max(1, Number(ms) || 1);
  return new Promise((resolve) => {
    let done = false;
    const finish = (completed) => {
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
      resolve(completed);
    };
    const onAbort = () => finish(false);
    const timer = setTimeout(() => finish(true), delay);
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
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

function hasCreeperNearby(bot, safeDist = 6) {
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
    if (Number.isFinite(dist) && dist <= safeDist) return true;
  }
  return false;
}

const INTERACTIVE_GROUND_BLOCKS = new Set([
  "crafting_table",
  "furnace",
  "blast_furnace",
  "smoker",
  "chest",
  "trapped_chest",
  "barrel",
  "ender_chest",
  "anvil",
  "chipped_anvil",
  "damaged_anvil",
  "enchanting_table",
  "brewing_stand",
  "loom",
  "cartography_table",
  "smithing_table",
  "stonecutter",
  "grindstone",
  "composter",
  "lectern",
  "bell",
  "lever",
  "beacon",
  "dropper",
  "dispenser",
  "hopper",
  "shulker_box",
]);

function isInteractiveGroundBlock(name) {
  if (!name) return false;
  if (INTERACTIVE_GROUND_BLOCKS.has(name)) return true;
  return (
    name.endsWith("_door") ||
    name.endsWith("_trapdoor") ||
    name.endsWith("_fence_gate") ||
    name.endsWith("_button") ||
    name.endsWith("_bed") ||
    name.endsWith("_shulker_box") ||
    name.endsWith("_sign")
  );
}

function findSafePlacementSpots(bot, { requireDouble = false } = {}) {
  if (!bot || !bot.entity?.position || typeof bot.blockAt !== "function") return [];
  const bx = Math.floor(bot.entity.position.x);
  const by = Math.floor(bot.entity.position.y);
  const bz = Math.floor(bot.entity.position.z);

  const isSpotFreeAndSupported = (tx, ty, tz) => {
    if (tx === bx && tz === bz && (ty === by || ty === by + 1)) return false;
    const targetBlk = bot.blockAt(vec3(tx, ty, tz));
    const groundBlk = bot.blockAt(vec3(tx, ty - 1, tz));
    if (!targetBlk || !groundBlk) return false;
    if (!REPLACEABLE_BLOCKS.has(normalizeCanonicalItemId(targetBlk.name))) return false;
    const groundName = normalizeCanonicalItemId(groundBlk.name);
    if (!groundName || UNSAFE_GROUND_BLOCKS.has(groundName) || isInteractiveGroundBlock(groundName)) {
      return false;
    }
    if (groundBlk.boundingBox && groundBlk.boundingBox !== "block") return false;
    return { targetBlk, groundBlk, pos: [tx, ty, tz] };
  };

  const spots = [];
  for (const [dx, dz] of PLACE_OFFSETS_XZ) {
    for (const dy of [0, -1, 1]) {
      const tx = bx + dx;
      const ty = by + dy;
      const tz = bz + dz;
      const primary = isSpotFreeAndSupported(tx, ty, tz);
      if (!primary) continue;
      if (!requireDouble) {
        spots.push(primary);
        continue;
      }
      // Beds require a second adjacent horizontal block (head of bed).
      // Prefer head directions pointing away from the bot so yaw aligns naturally with placement.
      const cardinals = [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ].sort((a, b) => {
        const dotA = a[0] * dx + a[1] * dz;
        const dotB = b[0] * dx + b[1] * dz;
        return dotB - dotA;
      });
      for (const [hx, hz] of cardinals) {
        if (isSpotFreeAndSupported(tx + hx, ty, tz + hz)) {
          spots.push({ ...primary, headDir: [hx, hz], headPos: [tx + hx, ty, tz + hz] });
          break;
        }
      }
    }
  }
  return spots;
}

async function alignYawForBedHead(bot, headDir) {
  if (!bot || !Array.isArray(headDir) || headDir.length < 2) return;
  const [hx, hz] = headDir;
  // Mineflayer yaw: dx = -sin(yaw), dz = -cos(yaw) => yaw = atan2(-hx, -hz)
  const targetYaw = Math.atan2(-hx, -hz);
  if (typeof bot.look === "function") {
    try {
      await bot.look(targetYaw, 0, true);
    } catch {
      // Ignore look errors
    }
  } else if (typeof bot.lookAt === "function" && bot.entity?.position) {
    try {
      const origin = bot.entity.position;
      await bot.lookAt(vec3(origin.x + hx * 4, origin.y + 1.6, origin.z + hz * 4), true);
    } catch {
      // Ignore lookAt errors
    }
  }
  if (bot.entity && typeof bot.look !== "function") {
    bot.entity.yaw = targetYaw;
  }
}

async function placeInventoryItemSafely(bot, item, { requireDouble = false, signal = null } = {}) {
  if (!bot || !item || typeof bot.equip !== "function" || typeof bot.placeBlock !== "function") {
    return { ok: false, reason: "place_unavailable" };
  }
  if (signal?.aborted) return { ok: false, reason: "mc_goal_cancelled" };
  const spots = findSafePlacementSpots(bot, { requireDouble });
  if (spots.length === 0) return { ok: false, reason: "no_safe_placement_spot" };

  for (const spot of spots.slice(0, 8)) {
    if (signal?.aborted) return { ok: false, reason: "mc_goal_cancelled" };
    try {
      await bot.equip(item, "hand");
      if (requireDouble && spot.headDir) {
        // Align bot yaw toward the validated free head-block direction before placing a bed
        await alignYawForBedHead(bot, spot.headDir);
      } else if (typeof bot.lookAt === "function") {
        try {
          await bot.lookAt(vec3(spot.pos[0] + 0.5, spot.pos[1], spot.pos[2] + 0.5), true);
        } catch {
          // Ignore lookAt errors
        }
      }
      try {
        await bot.placeBlock(spot.groundBlk, vec3(0, 1, 0));
      } catch (firstErr) {
        const targetName = normalizeCanonicalItemId(spot.targetBlk?.name);
        if (
          targetName &&
          targetName !== "air" &&
          targetName !== "cave_air" &&
          targetName !== "void_air" &&
          typeof bot.dig === "function"
        ) {
          await bot.dig(spot.targetBlk);
          await bot.equip(item, "hand");
          if (requireDouble && spot.headDir) {
            await alignYawForBedHead(bot, spot.headDir);
          }
          await bot.placeBlock(spot.groundBlk, vec3(0, 1, 0));
        } else {
          throw firstErr;
        }
      }
      const placedBlock =
        typeof bot.blockAt === "function"
          ? bot.blockAt(vec3(...spot.pos))
          : { position: vec3(...spot.pos) };
      return {
        ok: true,
        pos: spot.pos,
        block: placedBlock,
        ...(spot.headDir ? { headDir: spot.headDir } : {}),
        ...(spot.headPos ? { headPos: spot.headPos } : {}),
      };
    } catch {
      // Try next valid ground spot
    }
  }
  return { ok: false, reason: "place_failed" };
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
    return Boolean(findNearestAnyHostile(bot, HUNT_HOSTILE_CHECK_RADIUS, combatState, nowMs));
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
    if (hasCreeperNearby(bot, 7)) {
      return { abort: "creeper_abort", threatMob: "creeper" };
    }
    const closeHostile = findNearestAnyHostile(bot, HUNT_CLOSE_HOSTILE_ABORT_RADIUS, combatState, nowMs);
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
        await collectDrops(bot, lastPos, signal);
      }
    } else if (mobId !== undefined && skippedEntityIds.has(mobId)) {
      // Unreachable mob skipped; try next wild candidate if available
      continue;
    } else {
      break;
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

function mapSleepErrorReason(err) {
  const msg = String(err?.message || "").toLowerCase();
  if (msg.includes("night") || msg.includes("thunder") || msg.includes("day")) {
    return "not_night_or_thunder";
  }
  if (msg.includes("monster")) return "monsters_nearby";
  if (msg.includes("occupied")) return "bed_occupied";
  if (msg.includes("far")) return "bed_too_far";
  if (msg.includes("half bed") || msg.includes("not a bed")) return "bed_sync_incomplete";
  return "sleep_failed";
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

  const attemptSleepOnBed = async (initialBedBlock, bpos, placedBed) => {
    if (typeof gotoGoal === "function") {
      try {
        await gotoGoal(new GoalNear(bpos[0], bpos[1], bpos[2], 2), signal);
      } catch {
        if (signal?.aborted) {
          return { ok: false, reason: "mc_goal_cancelled", bed_pos: bpos, placed_bed: placedBed };
        }
        if (typeof markUnreachableFn === "function") {
          markUnreachableFn(vec3(bpos[0], bpos[1], bpos[2]));
        }
        return { ok: false, reason: "bed_unreachable", bed_pos: bpos, placed_bed: placedBed };
      }
    }
    if (signal?.aborted) {
      return { ok: false, reason: "mc_goal_cancelled", bed_pos: bpos, placed_bed: placedBed };
    }

    const refreshBedBlock = () => {
      if (typeof bot.blockAt === "function") {
        const fresh = bot.blockAt(vec3(bpos[0], bpos[1], bpos[2]));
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

    let bedBlock = refreshBedBlock();
    let sleepErr = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await bot.sleep(bedBlock);
        sleepErr = null;
        break;
      } catch (err) {
        sleepErr = err;
        const msg = String(err?.message || "").toLowerCase();
        const isHalfBedRace = msg.includes("half bed") || msg.includes("not a bed");
        if (attempt === 0 && isHalfBedRace && !signal?.aborted) {
          const synced = await waitForCompleteBed(bot, bpos, {
            signal,
            maxWaitMs: Math.max(200, bedSyncTimeoutMs),
            pollMs: bedSyncPollMs,
          });
          bedBlock = synced || refreshBedBlock();
          continue;
        }
        break;
      }
    }

    if (sleepErr) {
      const reason = mapSleepErrorReason(sleepErr);
      return { ok: false, reason, bed_pos: bpos, placed_bed: placedBed };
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
        res.reason === "monsters_nearby"
      ) {
        return {
          ok: false,
          reason: res.reason,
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
      let headPos = null;
      if (typeof bot.blockAt === "function") {
        for (const [dx, dz] of [
          [1, 0],
          [-1, 0],
          [0, 1],
          [0, -1],
        ]) {
          const nb = bot.blockAt(vec3(bpos[0] + dx, bpos[1], bpos[2] + dz));
          if (nb && isBedName(normalizeCanonicalItemId(nb.name))) {
            headPos = [bpos[0] + dx, bpos[1], bpos[2] + dz];
            break;
          }
        }
      }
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
      const res = await attemptSleepOnBed(bedBlock, bpos, true);
      if (res.ok) {
        return {
          ok: true,
          slept: true,
          placed_bed: true,
          bed_pos: res.bed_pos,
          ...(headPos ? { bed_head_pos: headPos } : {}),
          placed_positions: placedPositions,
          summary: `已放床并入睡(${res.bed_pos.join(",")})`,
        };
      }
      return {
        ok: false,
        reason: res.reason,
        placed_bed: true,
        bed_pos: res.bed_pos,
        ...(headPos ? { bed_head_pos: headPos } : {}),
        placed_positions: placedPositions,
        summary: res.reason === "mc_goal_cancelled" ? "睡觉已取消" : `无法入睡:${res.reason}`,
      };
    }
    if (placed.reason === "mc_goal_cancelled") {
      return { ok: false, reason: "mc_goal_cancelled", summary: "睡觉已取消" };
    }
    if (!lastFailure) {
      return {
        ok: false,
        reason: placed.reason || "no_safe_placement_spot",
        summary: `无法放置床:${placed.reason || "no_safe_placement_spot"}`,
      };
    }
  }

  if (lastFailure) {
    return {
      ok: false,
      reason: lastFailure.reason,
      placed_bed: false,
      bed_pos: lastFailure.bed_pos,
      summary: lastFailure.reason === "bed_unreachable" ? "无法走到床边" : `无法入睡:${lastFailure.reason}`,
    };
  }

  return {
    ok: false,
    reason: "no_bed_nearby",
    summary: "附近和背包都没有床",
  };
}

function summarizeContainerItems(container) {
  const raw =
    typeof container?.containerItems === "function"
      ? container.containerItems()
      : Array.isArray(container?.slots)
        ? container.slots.slice(0, container.inventoryStart ?? 27).filter(Boolean)
        : [];
  const counts = new Map();
  for (const item of raw) {
    const name = extractCanonicalItemName(item);
    if (!name) continue;
    const qty = Math.floor(Number(item.count ?? 1));
    if (qty > 0) {
      counts.set(name, (counts.get(name) ?? 0) + qty);
    }
  }
  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 12)
    .map(([name, qty]) => `${name}:${qty}`);
}

const TRANSPARENT_CHEST_LID_BLOCKS = new Set([
  "glass",
  "tinted_glass",
  "chest",
  "trapped_chest",
  "ender_chest",
  "water",
  "flowing_water",
  "torch",
  "wall_torch",
  "soul_torch",
  "soul_wall_torch",
  "lantern",
  "soul_lantern",
  "rail",
  "powered_rail",
  "detector_rail",
  "activator_rail",
  "ladder",
  "scaffolding",
  "iron_bars",
  "chain",
  "hopper",
  "enchanting_table",
  "farmland",
  "dirt_path",
]);

function isChestLidBlocked(bot, chestBlock) {
  if (!bot || typeof bot.blockAt !== "function" || !chestBlock?.position) return false;
  const chestName = normalizeCanonicalItemId(chestBlock.name);
  if (chestName === "barrel") return false;
  const cx = Math.floor(chestBlock.position.x);
  const cy = Math.floor(chestBlock.position.y);
  const cz = Math.floor(chestBlock.position.z);
  let above = null;
  try {
    above = bot.blockAt(vec3(cx, cy + 1, cz));
  } catch {
    return false;
  }
  if (!above) return false;
  const aboveName = normalizeCanonicalItemId(above.name);
  if (!aboveName || REPLACEABLE_BLOCKS.has(aboveName) || TRANSPARENT_CHEST_LID_BLOCKS.has(aboveName)) {
    return false;
  }
  if (above.boundingBox === "empty") return false;
  if (
    aboveName.endsWith("_glass") ||
    aboveName.endsWith("_glass_pane") ||
    aboveName.endsWith("_slab") ||
    aboveName.endsWith("_stairs") ||
    aboveName.endsWith("_carpet") ||
    aboveName.endsWith("_trapdoor") ||
    aboveName.endsWith("_fence") ||
    aboveName.endsWith("_wall") ||
    aboveName.endsWith("_sign") ||
    aboveName.endsWith("_banner") ||
    aboveName.endsWith("_bed") ||
    aboveName.endsWith("_leaves")
  ) {
    return false;
  }
  return true;
}

export function selectAutoDepositCandidates(bot) {
  const items = getInventoryItems(bot);
  const bestToolBySuffix = new Map();
  let bestWeaponName = "";
  let bestWeaponScore = 0;
  const bestArmorBySlot = new Map();

  for (const item of items) {
    const name = extractCanonicalItemName(item);
    if (!name) continue;
    const wScore = getWeaponScore(name);
    if (wScore > bestWeaponScore) {
      bestWeaponScore = wScore;
      bestWeaponName = name;
    }
    const armor = getArmorInfo(name);
    if (armor) {
      const prev = bestArmorBySlot.get(armor.slotKey);
      if (!prev || armor.rank > prev.rank) {
        bestArmorBySlot.set(armor.slotKey, { name, rank: armor.rank });
      }
    }
    for (const suffix of ["_pickaxe", "_axe", "_shovel", "_hoe"]) {
      if (name.endsWith(suffix)) {
        const tier = PICKAXE_HARVEST_TIER[name.slice(0, -suffix.length)] ?? 0;
        const prev = bestToolBySuffix.get(suffix);
        if (!prev || tier > prev.tier) {
          bestToolBySuffix.set(suffix, { name, tier });
        }
      }
    }
  }

  const protectedNames = new Set(DEPOSIT_PROTECTED_ITEMS);
  if (bestWeaponName) protectedNames.add(bestWeaponName);
  for (const entry of bestArmorBySlot.values()) protectedNames.add(entry.name);
  for (const entry of bestToolBySuffix.values()) protectedNames.add(entry.name);

  let safeFoodKept = 0;
  let coalKept = 0;
  let planksKept = 0;
  const candidates = [];
  for (const item of items) {
    const name = extractCanonicalItemName(item);
    if (!name || isBedName(name) || protectedNames.has(name)) continue;
    const count = Math.floor(Number(item.count ?? 1));
    if (count <= 0) continue;
    if (isSafeFoodItem(item, bot)) {
      if (safeFoodKept < 16) {
        safeFoodKept += count;
        continue;
      }
    }
    if (name === "coal" || name === "charcoal") {
      if (coalKept < 32) {
        coalKept += count;
        continue;
      }
    }
    if (isPlanksName(name)) {
      if (planksKept < 32) {
        planksKept += count;
        continue;
      }
    }
    candidates.push({ item, name, count });
  }
  candidates.sort((a, b) => b.count - a.count);
  const freeSlots =
    typeof bot?.inventory?.emptySlotCount === "function" ? bot.inventory.emptySlotCount() : null;
  // Remove 4-stack cap when inventory is crowded so bulk stone/dirt/deepslate actually clears
  if (typeof freeSlots === "number" && Number.isFinite(freeSlots) && freeSlots <= 8) {
    return candidates;
  }
  return candidates.slice(0, 8);
}

const CHEST_CRAFT_SACRIFICE_TIER1 = new Set([
  "dirt",
  "coarse_dirt",
  "rooted_dirt",
  "cobblestone",
  "cobbled_deepslate",
  "netherrack",
  "gravel",
  "sand",
  "red_sand",
  "andesite",
  "diorite",
  "granite",
  "tuff",
  "deepslate",
  "stone",
  "calcite",
  "mud",
  "clay_ball",
  "rotten_flesh",
  "poisonous_potato",
  "spider_eye",
  "string",
  "feather",
  "bone",
  "gunpowder",
  "flint",
  "wheat_seeds",
  "beetroot_seeds",
  "melon_seeds",
  "pumpkin_seeds",
  "stick",
  "snowball",
  "egg",
  "leaf_litter",
]);

const CHEST_CRAFT_NEVER_SACRIFICE = new Set([
  "shield",
  "totem_of_undying",
  "elytra",
  "diamond",
  "netherite_ingot",
  "netherite_scrap",
  "ender_pearl",
  "ender_eye",
  "eye_of_ender",
  "blaze_rod",
  "blaze_powder",
  "obsidian",
  "flint_and_steel",
  "water_bucket",
  "golden_apple",
  "enchanted_golden_apple",
]);

async function freeOneSlotForChestCraft(
  bot,
  { signal = null, inShelter = false, neededPlanks = 8, needTable = false } = {},
) {
  const getEmptySlots = () =>
    typeof bot?.inventory?.emptySlotCount === "function"
      ? bot.inventory.emptySlotCount()
      : null;
  const initialEmpty = getEmptySlots();
  if (typeof initialEmpty !== "number" || initialEmpty > 0) {
    return true;
  }

  // 1. Try standard drop_junk first (0 valuable loss when junk exists)
  try {
    await executeDropJunkAction(
      bot,
      { max_stacks: 1 },
      { signal, inShelter, isCramped: false, tossDelayMs: 0 },
    );
  } catch {
    // Fall through to targeted single-slot escape
  }
  if (signal?.aborted) return false;
  const afterJunkEmpty = getEmptySlots();
  if (typeof afterJunkEmpty === "number" && afterJunkEmpty > 0) {
    return true;
  }

  // 2. Bag is 100% full of non-junk stacks (e.g. drop_junk returned no_junk_to_drop).
  // Safely drop 1 lowest-priority filler/surplus stack while preserving chest materials & core gear.
  if (typeof bot?.tossStack !== "function" && typeof bot?.toss !== "function") {
    return false;
  }
  const items = getInventoryItems(bot);
  const { counts, totalPotentialPlanks } = countPotentialPlanksForChest(bot);

  // Identify best weapon / armor / tools so we never sacrifice equipped/best gear
  const protectedEquipment = new Set();
  let bestWeapon = "";
  let bestWeaponScore = 0;
  const bestArmorBySlot = new Map();
  const bestToolBySuffix = new Map();
  for (const it of items) {
    const n = extractCanonicalItemName(it);
    if (!n) continue;
    const ws = getWeaponScore(n);
    if (ws > bestWeaponScore) {
      bestWeaponScore = ws;
      bestWeapon = n;
    }
    const armor = getArmorInfo(n);
    if (armor) {
      const prev = bestArmorBySlot.get(armor.slotKey);
      if (!prev || armor.rank > prev.rank) bestArmorBySlot.set(armor.slotKey, { name: n, rank: armor.rank });
    }
    for (const suffix of ["_pickaxe", "_axe", "_shovel", "_hoe"]) {
      if (n.endsWith(suffix)) {
        const tier = PICKAXE_HARVEST_TIER[n.slice(0, -suffix.length)] ?? 0;
        const prev = bestToolBySuffix.get(suffix);
        if (!prev || tier > prev.tier) bestToolBySuffix.set(suffix, { name: n, tier });
      }
    }
  }
  if (bestWeapon) protectedEquipment.add(bestWeapon);
  for (const e of bestArmorBySlot.values()) protectedEquipment.add(e.name);
  for (const e of bestToolBySuffix.values()) protectedEquipment.add(e.name);

  const depositCandItems = new Set(selectAutoDepositCandidates(bot).map((c) => c.item));
  const eligible = [];
  for (const it of items) {
    const n = extractCanonicalItemName(it);
    if (!n) continue;
    const cnt = Math.max(1, Math.floor(Number(it.count ?? 1)));
    if (CHEST_BLOCK_NAMES.has(n) || isBedName(n) || CHEST_CRAFT_NEVER_SACRIFICE.has(n)) continue;
    if (protectedEquipment.has(n)) continue;
    if (needTable && n === "crafting_table" && (counts.get("crafting_table") ?? 0) <= 1) continue;
    if (isPlanksName(n) && totalPotentialPlanks - cnt < neededPlanks) continue;
    if (getPlanksForLog(n)) {
      const yieldPerLog = n.includes("bamboo_block") ? 2 : 4;
      if (totalPotentialPlanks - cnt * yieldPerLog < neededPlanks) continue;
    }
    let tier = 3;
    if (CHEST_CRAFT_SACRIFICE_TIER1.has(n)) {
      tier = 1;
    } else if (depositCandItems.has(it)) {
      tier = 2;
    }
    eligible.push({ item: it, name: n, count: cnt, tier });
  }
  if (eligible.length === 0) {
    return false;
  }
  // Prefer lowest-value tier, then smallest stack count so freeing 1 slot loses minimum items
  eligible.sort((a, b) => a.tier - b.tier || a.count - b.count);
  const victim = eligible[0];

  if (typeof bot.look === "function") {
    try {
      const yaw = Number.isFinite(Number(bot.entity?.yaw)) ? Number(bot.entity.yaw) : 0;
      await bot.look(yaw, 0.25, true);
    } catch {
      // Ignore look errors
    }
  }
  try {
    if (typeof bot.tossStack === "function") {
      await bot.tossStack(victim.item);
    } else if (typeof bot.toss === "function" && victim.item?.type !== undefined && victim.item?.type !== null) {
      await bot.toss(victim.item.type, victim.item.metadata ?? null, victim.count);
    }
  } catch {
    return false;
  }
  const afterTossEmpty = getEmptySlots();
  return typeof afterTossEmpty !== "number" || afterTossEmpty > 0;
}

function countPotentialPlanksForChest(bot) {
  const counts = countInventoryByName(bot);
  let total = 0;
  for (const [name, cnt] of counts.entries()) {
    if (cnt <= 0) continue;
    if (isPlanksName(name)) {
      total += cnt;
    } else if (getPlanksForLog(name)) {
      const yieldPerLog = name.includes("bamboo_block") ? 2 : 4;
      total += cnt * yieldPerLog;
    }
  }
  return { counts, totalPotentialPlanks: total };
}

export async function executeChestAction(
  bot,
  params,
  {
    signal = null,
    gotoGoal = null,
    inShelter = false,
    isUnreachableFn = null,
    markUnreachableFn = null,
    verifyCraftSync = null,
    craftSyncTimeoutMs = 450,
    onPlacedPos = null,
  } = {},
) {
  const parsed = parseChestParams(params);
  if (parsed.error) {
    return { ok: false, reason: parsed.error, summary: `箱子参数无效:${parsed.error}` };
  }
  const { mode, itemName, count, explicitCount } = parsed;
  if (!bot || !bot.entity?.position) {
    return { ok: false, reason: "bot_not_ready", summary: "角色尚未就绪" };
  }

  const openFn =
    typeof bot.openContainer === "function"
      ? (blk) => bot.openContainer(blk)
      : typeof bot.openChest === "function"
        ? (blk) => bot.openChest(blk)
        : null;
  if (!openFn) {
    return { ok: false, reason: "chest_unavailable", summary: "当前客户端不支持箱子交互" };
  }

  // Gather ALL nearby chests/barrels, sorted by distance, filtering blacklisted & blocked-lid chests
  const chestCandidates = [];
  let hadBlockedChest = false;
  if (typeof bot.findBlocks === "function" && typeof bot.blockAt === "function") {
    const found =
      bot.findBlocks({
        matching: (b) => Boolean(b && CHEST_BLOCK_NAMES.has(normalizeCanonicalItemId(b.name))),
        point: bot.entity.position,
        maxDistance: CHEST_SEARCH_RADIUS,
        count: 12,
      }) || [];
    const origin = bot.entity.position;
    const seen = new Set();
    for (const p of found) {
      const blk = bot.blockAt(p);
      if (!blk || !CHEST_BLOCK_NAMES.has(normalizeCanonicalItemId(blk.name))) continue;
      const bp = blk.position ?? p;
      const cpos = [Math.floor(bp.x), Math.floor(bp.y), Math.floor(bp.z)];
      const key = cpos.join(",");
      if (seen.has(key)) continue;
      seen.add(key);
      if (typeof isUnreachableFn === "function" && isUnreachableFn(bp)) continue;
      if (isChestLidBlocked(bot, blk)) {
        hadBlockedChest = true;
        continue;
      }
      const dist = Math.hypot(bp.x - origin.x, bp.y - origin.y, bp.z - origin.z);
      chestCandidates.push({ block: blk, cpos, dist, placed: false, crafted: false });
    }
    chestCandidates.sort((a, b) => a.dist - b.dist);
  }

  const placedPositions = [];
  const placedPosKeys = new Set();
  const recordChestPlacedPos = (pos) => {
    if (!pos) return;
    const x = Math.floor(Number(Array.isArray(pos) ? pos[0] : pos.x));
    const y = Math.floor(Number(Array.isArray(pos) ? pos[1] : pos.y));
    const z = Math.floor(Number(Array.isArray(pos) ? pos[2] : pos.z));
    if (![x, y, z].every(Number.isFinite)) return;
    const key = `${x},${y},${z}`;
    if (!placedPosKeys.has(key)) {
      placedPosKeys.add(key);
      placedPositions.push([x, y, z]);
      if (typeof onPlacedPos === "function") {
        try {
          onPlacedPos([x, y, z]);
        } catch {
          // Ignore placed-pos callback errors
        }
      }
    }
  };

  const tryPlaceNewChestForDeposit = async () => {
    if (mode !== "deposit") return null;
    let craftedChest = false;
    let chestItem = getInventoryItems(bot).find((it) =>
      CHEST_BLOCK_NAMES.has(extractCanonicalItemName(it)),
    );
    if (
      !chestItem &&
      !isCrampedEnclosedSpace(bot, { inShelter }) &&
      typeof bot.craft === "function" &&
      typeof bot.recipesFor === "function"
    ) {
      const { counts, totalPotentialPlanks } = countPotentialPlanksForChest(bot);
      const hasTable =
        (counts.get("crafting_table") ?? 0) > 0 ||
        Boolean(findNearbyCraftingTable(bot, CRAFTING_TABLE_SEARCH_RADIUS, { isUnreachableFn }));
      const neededPlanks = hasTable ? 8 : 12;
      if (totalPotentialPlanks >= neededPlanks) {
        const emptyBeforeCraft =
          typeof bot?.inventory?.emptySlotCount === "function"
            ? bot.inventory.emptySlotCount()
            : null;
        if (emptyBeforeCraft === 0) {
          await freeOneSlotForChestCraft(bot, {
            signal,
            inShelter,
            neededPlanks,
            needTable: !hasTable,
          });
          if (signal?.aborted) return { aborted: true };
        }
        const craftOpts = {
          gotoFn: gotoGoal,
          autoEquip: false,
          signal,
          isUnreachableFn,
          markUnreachableFn,
          verifyCraftSync,
          craftSyncTimeoutMs,
          inShelter,
          onPlacedPos: recordChestPlacedPos,
        };
        let craftRes = await executeCraftAction(bot, { item_name: "chest", count: 1 }, craftOpts);
        if (craftRes?.placed_table && craftRes.station_pos) {
          recordChestPlacedPos(craftRes.station_pos);
        }
        if (craftRes?.aborted) {
          return { aborted: true };
        }
        // Multi-step log -> planks -> crafting_table -> chest can still consume the 1 freed slot;
        // if inventory_full persists, safely free 1 additional slot and retry once.
        if (!craftRes?.ok && craftRes?.reason === "inventory_full") {
          const freedMore = await freeOneSlotForChestCraft(bot, {
            signal,
            inShelter,
            neededPlanks,
            needTable: !hasTable,
          });
          if (signal?.aborted) return { aborted: true };
          if (freedMore) {
            craftRes = await executeCraftAction(bot, { item_name: "chest", count: 1 }, craftOpts);
            if (craftRes?.placed_table && craftRes.station_pos) {
              recordChestPlacedPos(craftRes.station_pos);
            }
            if (craftRes?.aborted) {
              return { aborted: true };
            }
          }
        }
        if (craftRes?.ok) {
          craftedChest = true;
          chestItem = getInventoryItems(bot).find((it) =>
            CHEST_BLOCK_NAMES.has(extractCanonicalItemName(it)),
          );
        }
      }
    }
    if (chestItem) {
      const placed = await placeInventoryItemSafely(bot, chestItem, { signal });
      if (placed.ok) {
        recordChestPlacedPos(placed.pos);
        return {
          block: placed.block,
          cpos: placed.pos,
          dist: 1,
          placed: true,
          crafted: craftedChest,
        };
      }
    }
    return null;
  };

  if (chestCandidates.length === 0 && mode === "deposit") {
    const newChest = await tryPlaceNewChestForDeposit();
    if (newChest?.aborted) {
      return { ok: false, mode, reason: "mc_goal_cancelled", summary: "箱子交互已取消" };
    }
    if (newChest) chestCandidates.push(newChest);
  }

  if (chestCandidates.length === 0) {
    return {
      ok: false,
      mode,
      reason: hadBlockedChest ? "chest_lid_blocked" : "no_chest_nearby",
      summary: hadBlockedChest ? "附近箱子顶部被实心方块遮挡无法打开" : "附近未找到箱子或木桶",
    };
  }

  // Helper to walk to & verify reach (<= 4.5) for a candidate chest
  const walkToChest = async (cpos) => {
    if (typeof gotoGoal === "function") {
      try {
        await gotoGoal(new GoalNear(cpos[0], cpos[1], cpos[2], 3), signal);
      } catch {
        if (signal?.aborted) return { ok: false, aborted: true };
        if (typeof markUnreachableFn === "function") {
          markUnreachableFn(vec3(cpos[0], cpos[1], cpos[2]));
        }
        return { ok: false, reason: "chest_unreachable" };
      }
    }
    if (signal?.aborted) return { ok: false, aborted: true };
    const origin = bot.entity?.position;
    if (origin) {
      const dist = Math.hypot(cpos[0] - origin.x, cpos[1] - origin.y, cpos[2] - origin.z);
      if (Number.isFinite(dist) && dist > 4.5) {
        if (typeof markUnreachableFn === "function") {
          markUnreachableFn(vec3(cpos[0], cpos[1], cpos[2]));
        }
        return { ok: false, reason: "chest_unreachable" };
      }
    }
    return { ok: true };
  };

  const toChestPosObj = (cpos) => ({ x: cpos[0], y: cpos[1], z: cpos[2] });

  // Track cumulative progress across candidate chests (supports overflowing full chests to next chest!)
  let totalMoved = 0;
  let movedName = itemName;
  const depositedByName = new Map();
  let lastUsedCpos = chestCandidates[0].cpos;
  let lastChestSummary = [];
  let lastPlaced = false;
  let lastCrafted = false;
  let lastFailReason = "";
  let hadChestFullError = false;
  let remainingSpecific = count;

  for (const cand of chestCandidates) {
    if (signal?.aborted) {
      return { ok: false, mode, reason: "mc_goal_cancelled", summary: "箱子交互已取消" };
    }
    const cpos = cand.cpos;
    const walk = await walkToChest(cpos);
    if (walk.aborted) {
      return { ok: false, mode, reason: "mc_goal_cancelled", summary: "箱子交互已取消" };
    }
    if (!walk.ok) {
      lastFailReason = walk.reason;
      continue;
    }

    let container = null;
    try {
      container = await openFn(cand.block);
      if (!container) {
        lastFailReason = "chest_open_failed";
        continue;
      }

      if (mode === "inspect") {
        const chestSummary = summarizeContainerItems(container);
        return {
          ok: true,
          mode,
          chest_pos: cpos,
          station_pos: toChestPosObj(cpos),
          chest_summary: chestSummary,
          summary:
            chestSummary.length > 0
              ? `箱子内容:${chestSummary.slice(0, 6).join(",")}`
              : "箱子目前是空的",
        };
      }

      if (mode === "deposit") {
        if (typeof container.deposit !== "function") {
          lastFailReason = "chest_deposit_unavailable";
          continue;
        }
        let movedHere = 0;
        let chestHitFull = false;
        if (itemName) {
          for (const it of getInventoryItems(bot)) {
            if (remainingSpecific <= 0 || signal?.aborted) break;
            if (extractCanonicalItemName(it) !== itemName) continue;
            const qty = Math.min(remainingSpecific, Math.floor(Number(it.count ?? 1)));
            if (qty <= 0) continue;
            try {
              await container.deposit(it.type, it.metadata ?? null, qty);
              movedHere += qty;
              totalMoved += qty;
              depositedByName.set(itemName, (depositedByName.get(itemName) ?? 0) + qty);
              remainingSpecific -= qty;
            } catch {
              chestHitFull = true;
              hadChestFullError = true;
              break;
            }
          }
        } else {
          const autoCandidates = selectAutoDepositCandidates(bot);
          for (const entry of autoCandidates) {
            if (signal?.aborted) break;
            const qty = explicitCount ? Math.min(count, entry.count) : entry.count;
            if (qty <= 0) continue;
            try {
              await container.deposit(entry.item.type, entry.item.metadata ?? null, qty);
              movedHere += qty;
              totalMoved += qty;
              depositedByName.set(entry.name, (depositedByName.get(entry.name) ?? 0) + qty);
              if (!movedName) movedName = entry.name;
            } catch {
              chestHitFull = true;
              hadChestFullError = true;
              break;
            }
          }
        }

        lastUsedCpos = cpos;
        lastChestSummary = summarizeContainerItems(container);
        if (cand.placed) lastPlaced = true;
        if (cand.crafted) lastCrafted = true;

        // If chest hit full and we still have items left to deposit, try overflowing into next nearby chest!
        if (chestHitFull) {
          const moreToDeposit = itemName
            ? remainingSpecific > 0 &&
              getInventoryItems(bot).some((it) => extractCanonicalItemName(it) === itemName)
            : selectAutoDepositCandidates(bot).length > 0;
          if (moreToDeposit) {
            lastFailReason = "chest_full";
            continue;
          }
        }

        // Done depositing into this chest
        break;
      }

      // mode === "withdraw"
      if (typeof container.withdraw !== "function") {
        lastFailReason = "chest_withdraw_unavailable";
        continue;
      }
      const rawItems =
        typeof container.containerItems === "function"
          ? container.containerItems()
          : Array.isArray(container.slots)
            ? container.slots.slice(0, container.inventoryStart ?? 27).filter(Boolean)
            : [];
      let movedHere = 0;
      for (const it of rawItems) {
        if (remainingSpecific <= 0 || signal?.aborted) break;
        if (extractCanonicalItemName(it) !== itemName) continue;
        const qty = Math.min(remainingSpecific, Math.floor(Number(it.count ?? 1)));
        if (qty <= 0) continue;
        await container.withdraw(it.type, it.metadata ?? null, qty);
        movedHere += qty;
        totalMoved += qty;
        remainingSpecific -= qty;
      }
      lastUsedCpos = cpos;
      lastChestSummary = summarizeContainerItems(container);
      if (remainingSpecific <= 0) {
        break;
      }
      if (movedHere === 0) {
        lastFailReason = "item_not_in_chest";
      }
    } catch {
      lastFailReason = "chest_interaction_failed";
    } finally {
      if (container && typeof container.close === "function") {
        try {
          container.close();
        } catch {
          // Ignore close errors
        }
      }
    }
  }

  if (mode === "deposit") {
    if (totalMoved <= 0) {
      const reason = hadChestFullError
        ? "chest_full"
        : lastFailReason === "chest_unreachable" ||
            lastFailReason === "chest_open_failed" ||
            lastFailReason === "chest_interaction_failed" ||
            lastFailReason === "chest_deposit_unavailable"
          ? lastFailReason
          : itemName
            ? "item_not_in_inventory"
            : "nothing_to_deposit";
      return {
        ok: false,
        mode,
        item_name: itemName,
        ...(lastPlaced ? { placed_chest: true } : {}),
        ...(placedPositions.length > 0 ? { placed_positions: placedPositions.slice() } : {}),
        chest_pos: lastUsedCpos,
        station_pos: toChestPosObj(lastUsedCpos),
        chest_summary: lastChestSummary,
        reason,
        summary:
          reason === "chest_full"
            ? "附近箱子已满，无法存入更多物资"
            : reason === "chest_unreachable"
              ? "无法走到箱子旁"
              : itemName
                ? `背包里没有${itemName}可存入`
                : "背包里没有多余物资可存入",
      };
    }
    const depositedEntries = Array.from(depositedByName.entries());
    const firstMovedName = depositedEntries[0]?.[0] || movedName;
    const depositSummary =
      depositedEntries.length > 1
        ? `已存入箱子:${depositedEntries.map(([n, q]) => `${n}:${q}`).join(",")}（共${totalMoved}）`
        : `已存入箱子${firstMovedName ? `:${firstMovedName}` : ""}x${totalMoved}`;
    return {
      ok: true,
      mode,
      item_name: firstMovedName,
      moved_count: totalMoved,
      deposited_items: depositedEntries.map(([n, q]) => `${n}:${q}`),
      placed_chest: lastPlaced,
      ...(lastCrafted ? { crafted_chest: true } : {}),
      ...(placedPositions.length > 0 ? { placed_positions: placedPositions.slice() } : {}),
      chest_pos: lastUsedCpos,
      station_pos: toChestPosObj(lastUsedCpos),
      chest_summary: lastChestSummary,
      summary: depositSummary,
    };
  }

  if (mode === "withdraw") {
    if (totalMoved <= 0) {
      const reason = lastFailReason || "item_not_in_chest";
      return {
        ok: false,
        mode,
        item_name: itemName,
        chest_pos: lastUsedCpos,
        station_pos: toChestPosObj(lastUsedCpos),
        chest_summary: lastChestSummary,
        reason,
        summary:
          reason === "chest_unreachable"
            ? "无法走到箱子旁"
            : `箱子里没有${itemName}`,
      };
    }
    return {
      ok: true,
      mode,
      item_name: itemName,
      moved_count: totalMoved,
      chest_pos: lastUsedCpos,
      station_pos: toChestPosObj(lastUsedCpos),
      chest_summary: lastChestSummary,
      summary: `已从箱子取出${itemName}x${totalMoved}`,
    };
  }

  return {
    ok: false,
    mode,
    chest_pos: lastUsedCpos,
    station_pos: toChestPosObj(lastUsedCpos),
    reason: lastFailReason || "chest_interaction_failed",
    summary: "箱子交互失败",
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
    const isProtectedSpot =
      typeof navigation.isProtectedFromModification === "function"
        ? navigation.isProtectedFromModification(bot, [tx, ty, tz], {
            ignorePositions: ownPlacedPositions,
            checkSelf: true,
          })
        : isNearPlayerStructure(bot, [tx, ty, tz], { ignorePositions: ownPlacedPositions });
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

export function isDirectlyUnderfoot(bot, pos) {
  const origin = bot?.entity?.position;
  if (!origin || !pos) return false;
  const bx = Math.floor(origin.x);
  const by = Math.floor(origin.y);
  const bz = Math.floor(origin.z);
  const tx = Math.floor(Array.isArray(pos) ? pos[0] : pos.x);
  const ty = Math.floor(Array.isArray(pos) ? pos[1] : pos.y);
  const tz = Math.floor(Array.isArray(pos) ? pos[2] : pos.z);
  if (![bx, by, bz, tx, ty, tz].every(Number.isFinite)) return false;
  return tx === bx && tz === bz && (ty === by - 1 || ty === by - 2);
}

const SHELTER_CAP_BLOCKS = new Set([
  "dirt",
  "coarse_dirt",
  "rooted_dirt",
  "mud",
  "moss_block",
  "granite",
  "diorite",
  "andesite",
  "tuff",
  "sandstone",
  "netherrack",
  "stone",
  "cobblestone",
  "cobbled_deepslate",
  "oak_planks",
  "spruce_planks",
  "birch_planks",
  "jungle_planks",
  "acacia_planks",
  "dark_oak_planks",
  "mangrove_planks",
  "cherry_planks",
]);

const SHELTER_CAP_PRIORITY = new Map([
  ["dirt", 1],
  ["coarse_dirt", 2],
  ["rooted_dirt", 2],
  ["mud", 2],
  ["moss_block", 2],
  ["granite", 3],
  ["diorite", 3],
  ["andesite", 3],
  ["tuff", 3],
  ["sandstone", 3],
  ["netherrack", 3],
  ["stone", 4],
  ["cobblestone", 5],
  ["cobbled_deepslate", 5],
]);

const SHELTER_DIGGABLE_TERRAIN = new Set([
  "dirt",
  "grass_block",
  "coarse_dirt",
  "podzol",
  "rooted_dirt",
  "mud",
  "stone",
  "cobblestone",
  "andesite",
  "diorite",
  "granite",
  "deepslate",
  "cobbled_deepslate",
  "sandstone",
  "red_sandstone",
  "clay",
  "snow_block",
  "netherrack",
]);

const SHELTER_HAZARD_BLOCKS = new Set([
  "water",
  "flowing_water",
  "lava",
  "flowing_lava",
  "fire",
  "soul_fire",
  "magma_block",
  "cactus",
  "powder_snow",
  "bubble_column",
]);

export function createShelterState() {
  return {
    active: false,
    capPos: null,
    holePos: null,
    surfaceY: null,
  };
}

export function parseShelterParams(params) {
  const rawMode = params?.mode === undefined || params?.mode === "" ? "auto" : params.mode;
  if (typeof rawMode !== "string") return { error: "invalid_shelter_mode" };
  const mode = rawMode.trim().toLowerCase();
  if (mode !== "enter" && mode !== "exit" && mode !== "auto") {
    return { error: "invalid_shelter_mode" };
  }
  return { mode };
}

function isHazardousBlock(blk) {
  if (!blk) return false;
  return SHELTER_HAZARD_BLOCKS.has(normalizeCanonicalItemId(blk.name));
}

function isSolidNonHazardWall(blk) {
  if (!blk) return false;
  const name = normalizeCanonicalItemId(blk.name);
  if (!name || UNSAFE_GROUND_BLOCKS.has(name) || SHELTER_HAZARD_BLOCKS.has(name)) return false;
  return blk.boundingBox !== "empty";
}

/**
 * Wait briefly for gravity settlement (`onGround === true`) before calling `bot.dig()`
 * so Mineflayer does not compute and lock a 5x airborne digging penalty when a pathfinder
 * goal resolves mid-fall or mid-jump.
 */
export async function waitForStableGround(
  bot,
  { signal = null, timeoutMs = 650, pollMs = 35 } = {},
) {
  if (!bot?.entity || typeof bot.entity.onGround !== "boolean") return true;
  if (bot.entity.isInWater) return false;
  if (bot.entity.onGround === true) return true;
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (Date.now() < deadline) {
    if (signal?.aborted) return false;
    if (bot.entity.isInWater) return false;
    if (bot.entity.onGround === true) {
      return true;
    }
    const okWait = await sleepAbortable(Math.max(10, pollMs), signal);
    if (!okWait) return false;
  }
  return bot.entity.onGround === true;
}

async function waitForShaftLanding(
  bot,
  targetFootY,
  { signal = null, timeoutMs = 1400, pollMs = 40 } = {},
) {
  // Only poll gravity settlement when the runtime exposes real physics onGround state.
  if (typeof bot.entity?.onGround !== "boolean") return true;
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (Date.now() < deadline) {
    if (signal?.aborted) return false;
    const curY = Number(bot.entity?.position?.y);
    if (Number.isFinite(curY) && curY <= targetFootY + 0.15 && bot.entity.onGround === true) {
      if (pollMs > 0) {
        await sleepAbortable(Math.min(120, pollMs * 3), signal);
      }
      return true;
    }
    const okWait = await sleepAbortable(Math.max(10, pollMs), signal);
    if (!okWait) return false;
  }
  const finalY = Number(bot.entity?.position?.y);
  return Number.isFinite(finalY) && finalY <= targetFootY + 0.25;
}

export async function executeShelterAction(
  bot,
  params,
  {
    signal = null,
    shelterState = null,
    timeOfDay = "",
    gotoGoal = null,
    autoEquip = true,
    settleTimeoutMs = 1400,
    settlePollMs = 40,
    ownPlacedPositions = null,
  } = {},
) {
  const parsed = parseShelterParams(params);
  if (parsed.error) {
    return { ok: false, reason: parsed.error, summary: `掩体参数无效:${parsed.error}` };
  }
  if (!bot || !bot.entity?.position || typeof bot.blockAt !== "function") {
    return { ok: false, reason: "bot_not_ready", summary: "角色尚未就绪" };
  }

  const state = shelterState || createShelterState();
  let effectiveMode = parsed.mode;
  if (effectiveMode === "auto") {
    effectiveMode =
      state.active && (timeOfDay === "day" || timeOfDay === "sunrise") ? "exit" : "enter";
  }

  const origin = bot.entity.position;
  const bx = Math.floor(origin.x);
  const by = Math.floor(origin.y);
  const bz = Math.floor(origin.z);

  const digBlockSafe = async (x, y, z, { allowProtected = false, allowNearBuildNatural = false } = {}) => {
    if (signal?.aborted || typeof bot.dig !== "function") return;
    const blk = bot.blockAt(vec3(x, y, z));
    if (!blk) return;
    const name = normalizeCanonicalItemId(blk.name);
    if (!name || REPLACEABLE_BLOCKS.has(name) || isHazardousBlock(blk)) return;
    if (!SHELTER_DIGGABLE_TERRAIN.has(name) && !SHELTER_CAP_BLOCKS.has(name)) return;
    if (
      !allowProtected &&
      (isPlayerBuildSignatureBlock(name, [x, y, z], ownPlacedPositions) ||
        (!allowNearBuildNatural &&
          isNearPlayerStructure(bot, [x, y, z], { ignorePositions: ownPlacedPositions })))
    ) {
      return;
    }
    if (!checkHarvestToolTier(bot, name).ok) return;
    if (autoEquip) {
      await equipBestHarvestTool(bot, blk);
    }
    if (!bot.entity?.isInWater) {
      clearBotControlStates(bot);
      await waitForStableGround(bot, {
        signal,
        timeoutMs: settleTimeoutMs > 0 ? Math.min(650, settleTimeoutMs) : 0,
        pollMs: Math.max(10, settlePollMs),
      });
    }
    if (signal?.aborted) return;
    try {
      await bot.dig(blk);
    } catch {
      // Best-effort exit dig
    }
  };

  const carveStaircaseOut = async (shaftX, footY, shaftZ, surfaceY) => {
    const dirs = [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ];
    const isOpenAir = (blk) => {
      if (!blk) return true;
      const name = normalizeCanonicalItemId(blk.name);
      return !name || REPLACEABLE_BLOCKS.has(name);
    };
    const isProtectedOrBlocked = (blk) => {
      if (!blk) return false;
      const name = normalizeCanonicalItemId(blk.name);
      if (!name || REPLACEABLE_BLOCKS.has(name)) return false;
      if (
        isHazardousBlock(blk) ||
        isPlayerBuildSignatureBlock(name, blk.position, ownPlacedPositions)
      ) {
        return true;
      }
      if (!SHELTER_DIGGABLE_TERRAIN.has(name) && !SHELTER_CAP_BLOCKS.has(name)) return true;
      return !checkHarvestToolTier(bot, name).ok;
    };
    const isAdjacentToBuild = (blk) => {
      if (!blk || isOpenAir(blk)) return false;
      return isNearPlayerStructure(bot, blk.position, { ignorePositions: ownPlacedPositions });
    };
    let chosenDir = null;
    let bestScore = -Infinity;
    for (const [dx, dz] of dirs) {
      const s1a = bot.blockAt(vec3(shaftX + dx, footY + 1, shaftZ + dz));
      const s1b = bot.blockAt(vec3(shaftX + dx, footY + 2, shaftZ + dz));
      const s1c = bot.blockAt(vec3(shaftX + dx, footY + 3, shaftZ + dz));
      const s2a = bot.blockAt(vec3(shaftX + dx * 2, footY + 2, shaftZ + dz * 2));
      const s2b = bot.blockAt(vec3(shaftX + dx * 2, footY + 3, shaftZ + dz * 2));
      const s2Floor = bot.blockAt(vec3(shaftX + dx * 2, footY + 1, shaftZ + dz * 2));
      const s3a = bot.blockAt(vec3(shaftX + dx * 3, footY + 2, shaftZ + dz * 3));
      const s3b = bot.blockAt(vec3(shaftX + dx * 3, footY + 3, shaftZ + dz * 3));
      if (
        isHazardousBlock(s1a) ||
        isHazardousBlock(s1b) ||
        isHazardousBlock(s1c) ||
        isHazardousBlock(s2a) ||
        isHazardousBlock(s2b)
      ) {
        continue;
      }
      let score = 0;
      if (isProtectedOrBlocked(s1a) || isProtectedOrBlocked(s1b)) {
        score -= 10;
      } else {
        score += 3;
        if (isOpenAir(s1a) && isOpenAir(s1b)) score += 2;
        if (isAdjacentToBuild(s1a) || isAdjacentToBuild(s1b)) score -= 1;
      }
      if (isProtectedOrBlocked(s1c)) score -= 4;
      if (isProtectedOrBlocked(s2a) || isProtectedOrBlocked(s2b)) {
        score -= 8;
      } else {
        score += 3;
        if (isOpenAir(s2a) && isOpenAir(s2b)) score += 5;
        if (isAdjacentToBuild(s2a) || isAdjacentToBuild(s2b)) score -= 1;
      }
      if (isSolidNonHazardWall(s2Floor)) score += 2;
      if (isOpenAir(s3a) && isOpenAir(s3b)) score += 3;
      if (score > bestScore) {
        bestScore = score;
        chosenDir = [dx, dz];
      }
    }
    let exitTarget = [shaftX, surfaceY, shaftZ];
    if (chosenDir) {
      const [dx, dz] = chosenDir;
      await digBlockSafe(shaftX + dx, footY + 1, shaftZ + dz, { allowNearBuildNatural: true });
      await digBlockSafe(shaftX + dx, footY + 2, shaftZ + dz, { allowNearBuildNatural: true });
      await digBlockSafe(shaftX + dx, footY + 3, shaftZ + dz, { allowNearBuildNatural: true });
      await digBlockSafe(shaftX + dx * 2, footY + 2, shaftZ + dz * 2, { allowNearBuildNatural: true });
      await digBlockSafe(shaftX + dx * 2, footY + 3, shaftZ + dz * 2, { allowNearBuildNatural: true });
      await digBlockSafe(shaftX + dx * 2, footY + 4, shaftZ + dz * 2, { allowNearBuildNatural: true });
      exitTarget = [shaftX + dx * 2, footY + 2, shaftZ + dz * 2];
    }
    let gotoFailed = false;
    if (typeof gotoGoal === "function" && !signal?.aborted) {
      try {
        await gotoGoal(new GoalNear(exitTarget[0], exitTarget[1], exitTarget[2], 1), signal);
      } catch {
        gotoFailed = true;
      }
    }
    const afterY = Number(bot.entity?.position?.y);
    const reachedSurface = !gotoFailed || (Number.isFinite(afterY) && afterY >= surfaceY - 0.5);
    return { ok: reachedSurface, gotoFailed, exitTarget };
  };

  if (effectiveMode === "exit") {
    const cap = Array.isArray(state.capPos) ? state.capPos : [bx, by + 2, bz];
    const exitSurfaceY = cap[1] + 1;
    // 1. Open roof cap above head (allow digging own roof cap even if sealed with cobble/planks)
    await digBlockSafe(cap[0], cap[1], cap[2], { allowProtected: true });
    await digBlockSafe(cap[0], cap[1] + 1, cap[2]);
    // Clear sheltered flag immediately once roof is opened so a slow walk-out never leaves it stuck active.
    state.active = false;
    state.capPos = null;
    state.holePos = null;
    state.surfaceY = null;
    // 2. Carve a safe 2-step staircase out toward the clearest, hazard/build-free cardinal direction
    const exitRes = await carveStaircaseOut(bx, by, bz, exitSurfaceY);
    if (signal?.aborted) {
      return {
        ok: false,
        mode: "exit",
        sheltered: false,
        reason: "mc_goal_cancelled",
        summary: "离开掩体已取消",
      };
    }
    if (!exitRes.ok) {
      return {
        ok: false,
        mode: "exit",
        sheltered: false,
        reason: "shelter_exit_failed",
        summary: "已挖开封顶但未能走出掩体",
      };
    }

    return {
      ok: true,
      mode: "exit",
      sheltered: false,
      summary: "已挖开封顶并离开夜间应急掩体",
    };
  }

  // effectiveMode === "enter"
  if (state.active) {
    return {
      ok: true,
      mode: "enter",
      sheltered: true,
      shelter_pos: state.holePos || [bx, by, bz],
      summary: "当前已在应急掩体内安全躲避",
    };
  }

  const feetBlk = bot.blockAt(vec3(bx, by, bz));
  if (bot.entity?.isInWater || isHazardousBlock(feetBlk)) {
    return {
      ok: false,
      mode: "enter",
      sheltered: false,
      reason: "unsafe_shelter_ground",
      summary: "当前位于水域或危险方块上，无法就地建掩体",
    };
  }

  const pickBestCapItem = () => {
    const items = getInventoryItems(bot).filter((it) =>
      SHELTER_CAP_BLOCKS.has(extractCanonicalItemName(it)),
    );
    if (items.length === 0) return null;
    // Prefer harvestable pure natural blocks (dirt/granite) over cobblestone/planks so sealing
    // never burns crafting planks or plants player-build aura blocks inside the bot's own pit.
    const capRank = (it) => {
      const name = extractCanonicalItemName(it);
      const harvestPenalty = checkHarvestToolTier(bot, name).ok ? 0 : 100;
      const baseRank = SHELTER_CAP_PRIORITY.get(name) ?? (name.endsWith("_planks") ? 20 : 10);
      return harvestPenalty + baseRank;
    };
    items.sort((a, b) => capRank(a) - capRank(b));
    return items[0];
  };

  const countCapBlocks = () => {
    let total = 0;
    for (const it of getInventoryItems(bot)) {
      if (SHELTER_CAP_BLOCKS.has(extractCanonicalItemName(it))) {
        total += Math.max(0, Math.floor(Number(it.count ?? 1)));
      }
    }
    return total;
  };

  const capItem = pickBestCapItem();
  if (!capItem) {
    return {
      ok: false,
      mode: "enter",
      sheltered: false,
      reason: "no_shelter_blocks",
      summary: "背包缺少泥土/圆石/木板等非重力封顶方块",
    };
  }

  if (
    typeof bot.dig !== "function" ||
    typeof bot.equip !== "function" ||
    typeof bot.placeBlock !== "function"
  ) {
    return {
      ok: false,
      mode: "enter",
      sheltered: false,
      reason: "shelter_unavailable",
      summary: "当前客户端不支持挖建掩体",
    };
  }

  const cardinalOffsets = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ];

  const isProtectedShelterDigTarget = (blk, posTuple) => {
    const name = normalizeCanonicalItemId(blk?.name);
    if (!name) return false;
    const pos = blk?.position || posTuple;
    if (name === "cobblestone" || name === "cobbled_deepslate") {
      if (
        isPlayerBuildSignatureBlock(name, pos, ownPlacedPositions) ||
        isNearPlayerStructure(bot, pos, { ignorePositions: ownPlacedPositions })
      ) {
        return true;
      }
    }
    return isNearPlayerStructure(bot, pos, { ignorePositions: ownPlacedPositions });
  };

  const validateDeepShaft = (sx, sy, sz) => {
    const b1 = bot.blockAt(vec3(sx, sy - 1, sz));
    const b2 = bot.blockAt(vec3(sx, sy - 2, sz));
    const b3 = bot.blockAt(vec3(sx, sy - 3, sz));
    const floor4 = bot.blockAt(vec3(sx, sy - 4, sz));
    const digTargets = [b1, b2, b3];
    for (let i = 0; i < digTargets.length; i += 1) {
      const blk = digTargets[i];
      const name = normalizeCanonicalItemId(blk?.name);
      if (!name || !SHELTER_DIGGABLE_TERRAIN.has(name)) {
        return {
          ok: false,
          reason: "unsafe_shelter_ground",
          summary: "脚下非自然泥土/石质地面，跳过挖坑以防破坏建筑",
        };
      }
      if (isProtectedShelterDigTarget(blk, [sx, sy - 1 - i, sz])) {
        return {
          ok: false,
          reason: "protected_player_structure",
          summary: "脚下临近或属于玩家建筑，禁止挖掩体破坏建筑",
        };
      }
      const tierCheck = checkHarvestToolTier(bot, name);
      if (!tierCheck.ok) {
        return {
          ok: false,
          reason: "tool_tier_too_low",
          required_tool: tierCheck.requiredTool,
          summary: `脚下是${name}，需要至少${tierCheck.requiredTool}才能挖掩体`,
        };
      }
    }
    if (!isSolidNonHazardWall(floor4)) {
      return {
        ok: false,
        reason: "unsafe_shelter_ground",
        summary: "脚下可能中空或临近危险方块，放弃挖掩体",
      };
    }
    for (const dy of [-1, -2, -3]) {
      for (const [dx, dz] of cardinalOffsets) {
        const sideBlk = bot.blockAt(vec3(sx + dx, sy + dy, sz + dz));
        if (isHazardousBlock(sideBlk)) {
          return {
            ok: false,
            reason: "unsafe_shelter_ground",
            summary: "周边存在水域或岩浆，放弃挖掩体",
          };
        }
      }
    }
    const anchorCandidates = [];
    for (const [dx, dz] of cardinalOffsets) {
      const wall = bot.blockAt(vec3(sx + dx, sy - 1, sz + dz));
      if (isSolidNonHazardWall(wall)) {
        anchorCandidates.push({ dx, dz, face: vec3(-dx, 0, -dz) });
      }
    }
    if (anchorCandidates.length === 0) {
      return {
        ok: false,
        reason: "no_shelter_wall_anchor",
        summary: "周围缺少可封顶的实体侧壁",
      };
    }
    return {
      ok: true,
      depth: 3,
      digTargets,
      anchorCandidates,
      rimCandidates: [],
      capY: sy - 1,
      footY: sy - 3,
    };
  };

  const validateShallowShaft = (sx, sy, sz) => {
    const b1 = bot.blockAt(vec3(sx, sy - 1, sz));
    const b2 = bot.blockAt(vec3(sx, sy - 2, sz));
    const floor3 = bot.blockAt(vec3(sx, sy - 3, sz));
    const digTargets = [b1, b2];
    for (let i = 0; i < digTargets.length; i += 1) {
      const blk = digTargets[i];
      const name = normalizeCanonicalItemId(blk?.name);
      if (!name || !SHELTER_DIGGABLE_TERRAIN.has(name)) {
        return { ok: false, reason: "unsafe_shelter_ground" };
      }
      if (isProtectedShelterDigTarget(blk, [sx, sy - 1 - i, sz])) {
        return { ok: false, reason: "protected_player_structure" };
      }
      const tierCheck = checkHarvestToolTier(bot, name);
      if (!tierCheck.ok) {
        return {
          ok: false,
          reason: "tool_tier_too_low",
          required_tool: tierCheck.requiredTool,
        };
      }
    }
    if (!isSolidNonHazardWall(floor3)) {
      return { ok: false, reason: "unsafe_shelter_ground" };
    }
    for (const dy of [-1, -2]) {
      for (const [dx, dz] of cardinalOffsets) {
        const sideBlk = bot.blockAt(vec3(sx + dx, sy + dy, sz + dz));
        if (isHazardousBlock(sideBlk) || !isSolidNonHazardWall(sideBlk)) {
          return { ok: false, reason: "unsafe_shelter_ground" };
        }
      }
    }
    // Roof cap sits at (sx, sy, sz). Either attach directly to an existing solid wall at sy,
    // or place 1 rim anchor block at (sx+dx, sy, sz+dz) on top of solid ground (sx+dx, sy-1, sz+dz).
    const anchorCandidates = [];
    const rimCandidates = [];
    for (const [dx, dz] of cardinalOffsets) {
      const wallAtSurface = bot.blockAt(vec3(sx + dx, sy, sz + dz));
      if (isSolidNonHazardWall(wallAtSurface)) {
        anchorCandidates.push({ dx, dz, face: vec3(-dx, 0, -dz) });
      } else {
        const wallName = normalizeCanonicalItemId(wallAtSurface?.name);
        const rimGround = bot.blockAt(vec3(sx + dx, sy - 1, sz + dz));
        if (
          (!wallAtSurface || !wallName || REPLACEABLE_BLOCKS.has(wallName)) &&
          isSolidNonHazardWall(rimGround)
        ) {
          rimCandidates.push({ dx, dz, face: vec3(-dx, 0, -dz) });
        }
      }
    }
    if (anchorCandidates.length === 0 && (rimCandidates.length === 0 || countCapBlocks() < 2)) {
      return { ok: false, reason: "no_shelter_wall_anchor" };
    }
    return {
      ok: true,
      depth: 2,
      digTargets,
      anchorCandidates,
      rimCandidates,
      capY: sy,
      footY: sy - 2,
    };
  };

  const canStandAt = (cx, cy, cz) => {
    const f = bot.blockAt(vec3(cx, cy, cz));
    const h = bot.blockAt(vec3(cx, cy + 1, cz));
    const g = bot.blockAt(vec3(cx, cy - 1, cz));
    const fOk = !f || REPLACEABLE_BLOCKS.has(normalizeCanonicalItemId(f.name));
    const hOk = !h || REPLACEABLE_BLOCKS.has(normalizeCanonicalItemId(h.name));
    return fOk && hOk && !isHazardousBlock(f) && isSolidNonHazardWall(g);
  };

  const findNearbySpot = (validator) => {
    let best = null;
    for (let r = 1; r <= 4; r += 1) {
      for (let dx = -r; dx <= r; dx += 1) {
        for (let dz = -r; dz <= r; dz += 1) {
          if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
          for (const dy of [0, -1, 1]) {
            const cx = bx + dx;
            const cy = by + dy;
            const cz = bz + dz;
            if (!canStandAt(cx, cy, cz)) continue;
            const check = validator(cx, cy, cz);
            if (check.ok) {
              const dist = Math.hypot(dx, dy, dz);
              if (!best || dist < best.dist) {
                best = { x: cx, y: cy, z: cz, dist, plan: check };
              }
            }
          }
        }
      }
      if (best) return best;
    }
    return null;
  };

  const walkToNearbyShelterSpot = async (spot) => {
    const spotGoal =
      typeof GoalBlock === "function"
        ? new GoalBlock(spot.x, spot.y, spot.z)
        : new GoalNear(spot.x, spot.y, spot.z, 0);
    const subCtrl = new AbortController();
    const onParentAbort = () => subCtrl.abort();
    signal?.addEventListener?.("abort", onParentAbort, { once: true });
    let subTimer = null;
    try {
      await Promise.race([
        gotoGoal(spotGoal, subCtrl.signal),
        new Promise((_, reject) => {
          subTimer = setTimeout(() => {
            subCtrl.abort();
            reject(new Error("shelter_spot_walk_timeout"));
          }, 4_000);
        }),
      ]);
    } finally {
      if (subTimer) clearTimeout(subTimer);
      signal?.removeEventListener?.("abort", onParentAbort);
    }
  };

  let sx = bx;
  let sy = by;
  let sz = bz;
  let plan = validateDeepShaft(sx, sy, sz);
  const initialFailure = plan;

  if (!plan.ok && typeof gotoGoal === "function" && !signal?.aborted) {
    const nearbyDeep = findNearbySpot(validateDeepShaft);
    if (nearbyDeep) {
      try {
        await walkToNearbyShelterSpot(nearbyDeep);
      } catch {
        // Check landed position even on partial walk before falling through to shallow fallback
      }
      const movedPos = bot.entity?.position;
      if (movedPos && !signal?.aborted) {
        const nx = Math.floor(movedPos.x);
        const ny = Math.floor(movedPos.y);
        const nz = Math.floor(movedPos.z);
        const recheck = validateDeepShaft(nx, ny, nz);
        if (recheck.ok) {
          sx = nx;
          sy = ny;
          sz = nz;
          plan = recheck;
        }
      }
    }
  }

  if (!plan.ok) {
    const curPos = bot.entity?.position || origin;
    sx = Math.floor(curPos.x);
    sy = Math.floor(curPos.y);
    sz = Math.floor(curPos.z);
    const shallowHere = validateShallowShaft(sx, sy, sz);
    if (shallowHere.ok) {
      plan = shallowHere;
    } else if (typeof gotoGoal === "function" && !signal?.aborted) {
      const nearbyShallow = findNearbySpot(validateShallowShaft);
      if (nearbyShallow) {
        try {
          await walkToNearbyShelterSpot(nearbyShallow);
        } catch {
          // Check landed position even on partial walk
        }
        const movedPos = bot.entity?.position;
        if (movedPos && !signal?.aborted) {
          const nx = Math.floor(movedPos.x);
          const ny = Math.floor(movedPos.y);
          const nz = Math.floor(movedPos.z);
          const recheck = validateShallowShaft(nx, ny, nz);
          if (recheck.ok) {
            sx = nx;
            sy = ny;
            sz = nz;
            plan = recheck;
          }
        }
      }
    }
  }

  if (!plan.ok) {
    return {
      ok: false,
      mode: "enter",
      sheltered: false,
      reason: initialFailure.reason || "unsafe_shelter_ground",
      ...(initialFailure.required_tool ? { required_tool: initialFailure.required_tool } : {}),
      summary: initialFailure.summary || "当前地面不适合挖建掩体",
    };
  }

  // Dig vertical shaft (3-deep standard or 2-deep shallow fallback; zero fall damage)
  let dugCount = 0;
  for (const blk of plan.digTargets) {
    if (signal?.aborted) {
      return { ok: false, mode: "enter", sheltered: false, reason: "mc_goal_cancelled", summary: "掩体已取消" };
    }
    if (!bot.entity?.isInWater) {
      clearBotControlStates(bot);
      await waitForStableGround(bot, {
        signal,
        timeoutMs: settleTimeoutMs > 0 ? Math.min(650, settleTimeoutMs) : 0,
        pollMs: Math.max(10, settlePollMs),
      });
    }
    if (signal?.aborted) {
      return { ok: false, mode: "enter", sheltered: false, reason: "mc_goal_cancelled", summary: "掩体已取消" };
    }
    if (autoEquip) {
      await equipBestHarvestTool(bot, blk);
    }
    try {
      await bot.dig(blk);
      dugCount += 1;
    } catch {
      if (dugCount >= 2) {
        const curFootY = Math.min(sy - dugCount, Math.floor(Number(bot.entity?.position?.y ?? sy - dugCount)));
        await carveStaircaseOut(sx, curFootY, sz, sy);
      }
      return {
        ok: false,
        mode: "enter",
        sheltered: false,
        reason: "shelter_dig_failed",
        summary: "挖掘应急掩体失败",
      };
    }
  }

  if (signal?.aborted) {
    return { ok: false, mode: "enter", sheltered: false, reason: "mc_goal_cancelled", summary: "掩体已取消" };
  }

  // Wait for gravity settlement to the bottom of the shaft before placing roof cap,
  // otherwise the player's own head hitbox still overlaps the cap cell and rejects placeBlock.
  const landed = await waitForShaftLanding(bot, plan.footY, {
    signal,
    timeoutMs: settleTimeoutMs,
    pollMs: settlePollMs,
  });

  if (signal?.aborted) {
    return { ok: false, mode: "enter", sheltered: false, reason: "mc_goal_cancelled", summary: "掩体已取消" };
  }
  if (!landed) {
    const curFootY = Math.min(plan.footY, Math.floor(Number(bot.entity?.position?.y ?? plan.footY)));
    if (curFootY < sy - 1) {
      await carveStaircaseOut(sx, curFootY, sz, sy);
    }
    return {
      ok: false,
      mode: "enter",
      sheltered: false,
      reason: "shelter_landing_failed",
      summary: "未能稳定落入掩体底部，已放弃封顶",
    };
  }

  // Seal roof cap at (sx, plan.capY, sz) — try existing solid side wall anchors first,
  // and for shallow 2-deep shafts place 1 rim anchor block at surface height if needed.
  const freshCapItem = pickBestCapItem() || capItem;
  let sealed = false;
  try {
    await bot.equip(freshCapItem, "hand");
    for (const { dx, dz, face } of plan.anchorCandidates) {
      const liveWall = bot.blockAt(vec3(sx + dx, plan.capY, sz + dz));
      if (!isSolidNonHazardWall(liveWall)) continue;
      if (typeof bot.lookAt === "function" && liveWall.position) {
        try {
          await bot.lookAt(
            vec3(
              liveWall.position.x + 0.5 + face.x * 0.5,
              liveWall.position.y + 0.5,
              liveWall.position.z + 0.5 + face.z * 0.5,
            ),
            true,
          );
        } catch {
          // Ignore lookAt errors
        }
      }
      try {
        await bot.placeBlock(liveWall, face);
        sealed = true;
        break;
      } catch {
        // Try next solid side wall anchor
      }
    }

    if (!sealed && plan.depth === 2 && plan.rimCandidates.length > 0) {
      for (const { dx, dz, face } of plan.rimCandidates) {
        const rimGround = bot.blockAt(vec3(sx + dx, sy - 1, sz + dz));
        if (!isSolidNonHazardWall(rimGround)) continue;
        try {
          const rimItem = pickBestCapItem() || freshCapItem;
          await bot.equip(rimItem, "hand");
          if (typeof bot.lookAt === "function") {
            try {
              await bot.lookAt(vec3(sx + dx + 0.5, sy, sz + dz + 0.5), true);
            } catch {
              // Ignore lookAt errors
            }
          }
          await bot.placeBlock(rimGround, vec3(0, 1, 0));
          const liveRim = bot.blockAt(vec3(sx + dx, sy, sz + dz)) || {
            name: extractCanonicalItemName(rimItem) || "dirt",
            position: vec3(sx + dx, sy, sz + dz),
            boundingBox: "block",
          };
          const capItem2 = pickBestCapItem() || freshCapItem;
          await bot.equip(capItem2, "hand");
          if (typeof bot.lookAt === "function") {
            try {
              await bot.lookAt(
                vec3(sx + dx + 0.5 + face.x * 0.5, sy + 0.5, sz + dz + 0.5 + face.z * 0.5),
                true,
              );
            } catch {
              // Ignore lookAt errors
            }
          }
          await bot.placeBlock(liveRim, face);
          sealed = true;
          break;
        } catch {
          // Try next rim anchor candidate
        }
      }
    }
  } catch {
    sealed = false;
  }

  if (!sealed) {
    // Never leave the bot trapped in an unsealed open shaft: carve staircase out to surface.
    const curFootY = Math.min(plan.footY, Math.floor(Number(bot.entity?.position?.y ?? plan.footY)));
    await carveStaircaseOut(sx, curFootY, sz, sy);
    return {
      ok: false,
      mode: "enter",
      sheltered: false,
      escaped: true,
      reason: "shelter_seal_failed",
      summary: "掩体封顶失败，已自动挖出逃生台阶返回地面",
    };
  }

  state.active = true;
  state.capPos = [sx, plan.capY, sz];
  state.holePos = [sx, plan.footY, sz];
  state.surfaceY = sy;
  return {
    ok: true,
    mode: "enter",
    sheltered: true,
    shallow: plan.depth === 2,
    shelter_pos: state.holePos,
    cap_pos: state.capPos,
    summary: `已就地挖好1x1x2应急掩体并封顶(${state.holePos.join(",")})，安全苟到天亮`,
  };
}

export async function executeGiveAction(
  bot,
  params,
  { signal = null, gotoGoal = null, allowedPlayers = null } = {},
) {
  const parsed = parseGiveParams(params);
  if (parsed.error) {
    return { ok: false, reason: parsed.error, summary: `递物参数无效:${parsed.error}` };
  }
  const { targetPlayer, itemName, count } = parsed;
  if (!bot || !bot.entity?.position) {
    return { ok: false, reason: "bot_not_ready", summary: "角色尚未就绪" };
  }
  if (
    allowedPlayers &&
    allowedPlayers.size > 0 &&
    !allowedPlayers.has(targetPlayer.toLowerCase())
  ) {
    return {
      ok: false,
      target_player: targetPlayer,
      item_name: itemName,
      reason: "player_not_allowed",
      summary: `目标玩家${targetPlayer}不在允许列表`,
    };
  }

  const playerEntry =
    bot.players?.[targetPlayer] ||
    Object.values(bot.players || {}).find(
      (p) =>
        p &&
        typeof p.username === "string" &&
        p.username.toLowerCase() === targetPlayer.toLowerCase(),
    );
  const resolvedPlayerName = normalizePlayerId(playerEntry?.username || targetPlayer) || targetPlayer;
  const targetEntity = playerEntry?.entity;
  if (!targetEntity?.position) {
    return {
      ok: false,
      target_player: targetPlayer,
      item_name: itemName,
      reason: "player_not_found",
      summary: `附近未找到玩家${targetPlayer}`,
    };
  }

  const origin = bot.entity.position;
  const initDist = Math.hypot(
    targetEntity.position.x - origin.x,
    targetEntity.position.y - origin.y,
    targetEntity.position.z - origin.z,
  );
  if (!Number.isFinite(initDist) || initDist > GIVE_MAX_DISTANCE) {
    return {
      ok: false,
      target_player: targetPlayer,
      item_name: itemName,
      reason: "player_too_far",
      summary: `玩家${targetPlayer}距离过远`,
    };
  }

  const matching = getInventoryItems(bot).filter((it) => extractCanonicalItemName(it) === itemName);
  const totalHave = matching.reduce((acc, it) => acc + Math.max(0, Math.floor(Number(it.count ?? 1))), 0);
  if (totalHave <= 0) {
    return {
      ok: false,
      target_player: targetPlayer,
      item_name: itemName,
      reason: "item_not_in_inventory",
      summary: `背包里没有${itemName}`,
    };
  }

  if (typeof bot.toss !== "function") {
    return { ok: false, reason: "toss_unavailable", summary: "当前客户端不支持丢出物品" };
  }

  if (initDist > 3.0 && typeof gotoGoal === "function") {
    try {
      await gotoGoal(
        new GoalNear(targetEntity.position.x, targetEntity.position.y, targetEntity.position.z, 2),
        signal,
      );
    } catch {
      return {
        ok: false,
        target_player: targetPlayer,
        item_name: itemName,
        reason: signal?.aborted ? "mc_goal_cancelled" : "player_unreachable",
        summary: `无法走到${targetPlayer}身边`,
      };
    }
  }
  if (signal?.aborted) {
    return { ok: false, reason: "mc_goal_cancelled", summary: "递物已取消" };
  }

  // Re-verify actual distance to target player (<= 5m) after gotoGoal before tossing items
  const curOrigin = bot.entity?.position;
  const curTargetPos = targetEntity?.position;
  const postDist =
    curOrigin && curTargetPos
      ? Math.hypot(
          curTargetPos.x - curOrigin.x,
          curTargetPos.y - curOrigin.y,
          curTargetPos.z - curOrigin.z,
        )
      : Infinity;
  if (!Number.isFinite(postDist) || postDist > 5.0) {
    return {
      ok: false,
      target_player: resolvedPlayerName,
      item_name: itemName,
      reason: "player_too_far",
      summary: `未能走近玩家${resolvedPlayerName}（距离${Number.isFinite(postDist) ? postDist.toFixed(1) : "?"}m），已取消丢出物品`,
    };
  }

  if (typeof bot.lookAt === "function" && targetEntity.position) {
    try {
      await bot.lookAt(
        vec3(targetEntity.position.x, targetEntity.position.y + 1.4, targetEntity.position.z),
        true,
      );
    } catch {
      // Ignore lookAt errors
    }
  }

  const actualCount = Math.min(totalHave, count);
  try {
    const first = matching[0];
    await bot.toss(first.type, first.metadata ?? null, actualCount);
  } catch {
    return {
      ok: false,
      target_player: targetPlayer,
      item_name: itemName,
      reason: "toss_failed",
      summary: `递出${itemName}失败`,
    };
  }

  return {
    ok: true,
    target_player: resolvedPlayerName,
    item_name: itemName,
    given_count: actualCount,
    summary: `已递给${resolvedPlayerName} ${itemName}x${actualCount}`,
  };
}

// ---------------------------------------------------------------------------
// Full-Game Farming Action (`executeFarmAction`)
// ---------------------------------------------------------------------------

export const FARM_CROP_SPECS = Object.freeze({
  wheat: Object.freeze({ cropBlock: "wheat", seed: "wheat_seeds", ripeAge: 7, soil: "farmland" }),
  carrots: Object.freeze({ cropBlock: "carrots", seed: "carrot", ripeAge: 7, soil: "farmland" }),
  potatoes: Object.freeze({ cropBlock: "potatoes", seed: "potato", ripeAge: 7, soil: "farmland" }),
  beetroots: Object.freeze({ cropBlock: "beetroots", seed: "beetroot_seeds", ripeAge: 3, soil: "farmland" }),
  nether_wart: Object.freeze({ cropBlock: "nether_wart", seed: "nether_wart", ripeAge: 3, soil: "soul_sand" }),
});

const FARM_CROP_ALIASES = Object.freeze({
  wheat: "wheat",
  wheat_seeds: "wheat",
  carrot: "carrots",
  carrots: "carrots",
  potato: "potatoes",
  potatoes: "potatoes",
  beetroot: "beetroots",
  beetroots: "beetroots",
  beetroot_seeds: "beetroots",
  nether_wart: "nether_wart",
});

const FARM_MODES = new Set(["harvest", "plant", "till", "auto"]);
const TILLABLE_BLOCKS = new Set(["dirt", "grass_block", "dirt_path"]);

export function parseFarmParams(params = {}) {
  const rawMode = params?.mode === undefined || params?.mode === "" ? "auto" : params.mode;
  if (typeof rawMode !== "string") return { error: "invalid_farm_mode" };
  const mode = rawMode.trim().toLowerCase();
  if (!FARM_MODES.has(mode)) return { error: "invalid_farm_mode" };

  let crop = "";
  if (params?.crop !== undefined && params?.crop !== null && params?.crop !== "") {
    if (typeof params.crop !== "string") return { error: "invalid_crop_name" };
    const clean = normalizeCanonicalItemId(params.crop);
    const mapped = FARM_CROP_ALIASES[clean] || "";
    if (!mapped) return { error: "invalid_crop_name" };
    crop = mapped;
  }

  const rawRadius = params?.radius === undefined || params?.radius === null ? 12 : Number(params.radius);
  if (!Number.isFinite(rawRadius) || rawRadius < 2 || rawRadius > 24) {
    return { error: "invalid_farm_radius" };
  }
  const radius = Math.floor(rawRadius);

  const rawMax =
    params?.maxCount !== undefined && params?.maxCount !== null
      ? Number(params.maxCount)
      : params?.count !== undefined && params?.count !== null
        ? Number(params.count)
        : 8;
  if (!Number.isInteger(rawMax) || rawMax < 1 || rawMax > 16) {
    return { error: "invalid_farm_count" };
  }

  return { mode, crop, radius, maxCount: rawMax };
}

function getCropBlockAge(block) {
  if (!block || typeof block !== "object") return -1;
  if (typeof block.getProperties === "function") {
    try {
      const props = block.getProperties();
      if (props && props.age !== undefined && Number.isFinite(Number(props.age))) {
        return Number(props.age);
      }
    } catch {
      // Fall back to metadata
    }
  }
  if (block._properties && block._properties.age !== undefined && Number.isFinite(Number(block._properties.age))) {
    return Number(block._properties.age);
  }
  if (typeof block.metadata === "number" && Number.isFinite(block.metadata)) {
    return block.metadata;
  }
  return -1;
}

function hasWaterNearbyForTill(bot, x, y, z, maxHorizontal = 4) {
  if (!bot || typeof bot.blockAt !== "function") return false;
  for (let dx = -maxHorizontal; dx <= maxHorizontal; dx += 1) {
    for (let dz = -maxHorizontal; dz <= maxHorizontal; dz += 1) {
      if (dx === 0 && dz === 0) continue;
      for (const dy of [0, -1]) {
        try {
          const blk = bot.blockAt(vec3(x + dx, y + dy, z + dz));
          const name = normalizeCanonicalItemId(blk?.name);
          if (name === "water" || name === "flowing_water") {
            return true;
          }
        } catch {
          // Ignore lookup errors
        }
      }
    }
  }
  return false;
}

function findBestHoeInInventory(bot) {
  const candidates = [];
  if (bot?.heldItem) candidates.push(bot.heldItem);
  for (const it of getInventoryItems(bot)) candidates.push(it);
  let best = null;
  let bestTier = -1;
  for (const item of candidates) {
    const name = extractCanonicalItemName(item);
    if (!name.endsWith("_hoe")) continue;
    const prefix = name.slice(0, -"_hoe".length);
    const tier = PICKAXE_HARVEST_TIER[prefix] ?? 0;
    if (tier > bestTier) {
      bestTier = tier;
      best = item;
    }
  }
  return best;
}

function findMatchingSeedItem(bot, allowedCropKeys) {
  const items = getInventoryItems(bot);
  for (const cropKey of allowedCropKeys) {
    const spec = FARM_CROP_SPECS[cropKey];
    if (!spec) continue;
    const found = items.find((it) => extractCanonicalItemName(it) === spec.seed);
    if (found) return { item: found, spec };
  }
  return null;
}

export async function executeFarmAction(bot, paramsOrOptions = {}, maybeOptions = undefined) {
  const rawParams = paramsOrOptions && typeof paramsOrOptions === "object" ? paramsOrOptions : {};
  const opts = maybeOptions && typeof maybeOptions === "object" ? maybeOptions : rawParams;
  const {
    signal = null,
    gotoGoal = null,
    collectDrops = null,
    ownPlacedPositions = null,
  } = opts;

  const parsed = parseFarmParams(rawParams);
  if (parsed.error) {
    return { ok: false, reason: parsed.error, summary: `农耕参数无效:${parsed.error}` };
  }
  const { mode, crop, radius, maxCount } = parsed;

  if (!bot || !bot.entity?.position || typeof bot.blockAt !== "function") {
    return { ok: false, reason: "bot_not_ready", summary: "角色尚未就绪" };
  }

  const allowedCropKeys = crop ? [crop] : Object.keys(FARM_CROP_SPECS);
  const allowedCropBlockNames = new Set(allowedCropKeys.map((k) => FARM_CROP_SPECS[k].cropBlock));

  const walkWithinReach = async (x, y, z) => {
    const dist = () => {
      const o = bot.entity?.position;
      return o ? Math.hypot(x + 0.5 - o.x, y + 0.5 - o.y, z + 0.5 - o.z) : Infinity;
    };
    if (dist() > 4.2 && typeof gotoGoal === "function") {
      try {
        await gotoGoal(new GoalNear(x, y, z, 2), signal);
      } catch {
        return false;
      }
    }
    if (signal?.aborted) return false;
    return dist() <= 4.5;
  };

  let harvestedCount = 0;
  let replantedCount = 0;
  let plantedCount = 0;
  let tilledCount = 0;
  let totalOps = 0;

  // 1. Harvest ripe crops (ONLY metadata === ripeAge) and immediately replant matching seeds
  if ((mode === "harvest" || mode === "auto") && totalOps < maxCount && typeof bot.findBlocks === "function") {
    const found =
      bot.findBlocks({
        matching: (b) => Boolean(b && allowedCropBlockNames.has(normalizeCanonicalItemId(b.name))),
        point: bot.entity.position,
        maxDistance: radius,
        count: 64,
      }) || [];
    const origin = bot.entity.position;
    const ripeTargets = [];
    for (const p of found) {
      const blk = bot.blockAt(p);
      if (!blk) continue;
      const bName = normalizeCanonicalItemId(blk.name);
      const spec = FARM_CROP_SPECS[bName];
      if (!spec) continue;
      const age = getCropBlockAge(blk);
      if (age !== spec.ripeAge) continue; // Strict anti-grief: NEVER harvest unripe crops!
      const bp = blk.position ?? p;
      const dist = Math.hypot(bp.x - origin.x, bp.y - origin.y, bp.z - origin.z);
      ripeTargets.push({ blk, spec, pos: [Math.floor(bp.x), Math.floor(bp.y), Math.floor(bp.z)], dist });
    }
    ripeTargets.sort((a, b) => a.dist - b.dist);

    for (const target of ripeTargets) {
      if (signal?.aborted || totalOps >= maxCount) break;
      const [cx, cy, cz] = target.pos;
      if (!(await walkWithinReach(cx, cy, cz))) continue;
      const liveBlk = bot.blockAt(vec3(cx, cy, cz));
      if (!liveBlk || normalizeCanonicalItemId(liveBlk.name) !== target.spec.cropBlock) continue;
      if (getCropBlockAge(liveBlk) !== target.spec.ripeAge) continue;
      if (typeof bot.dig !== "function") break;

      try {
        await bot.dig(liveBlk);
        harvestedCount += 1;
        totalOps += 1;
      } catch {
        continue;
      }

      if (typeof collectDrops === "function") {
        await collectDrops(bot, target.pos, signal);
      }
      if (signal?.aborted) break;

      // Immediately replant matching seed on intact farmland / soul_sand
      const soilBlk = bot.blockAt(vec3(cx, cy - 1, cz));
      const soilName = normalizeCanonicalItemId(soilBlk?.name);
      if (soilBlk && soilName === target.spec.soil && typeof bot.equip === "function" && typeof bot.placeBlock === "function") {
        const seedItem = getInventoryItems(bot).find(
          (it) => extractCanonicalItemName(it) === target.spec.seed,
        );
        if (seedItem) {
          try {
            await bot.equip(seedItem, "hand");
            await bot.placeBlock(soilBlk, vec3(0, 1, 0));
            replantedCount += 1;
          } catch {
            // Best-effort replant
          }
        }
      }
    }
  }

  // 2. Plant seeds on empty farmland / soul_sand
  if ((mode === "plant" || mode === "auto") && totalOps < maxCount && typeof bot.findBlocks === "function") {
    const seedChoice = findMatchingSeedItem(bot, allowedCropKeys);
    if (seedChoice && typeof bot.equip === "function" && typeof bot.placeBlock === "function") {
      const soilName = seedChoice.spec.soil;
      const soils =
        bot.findBlocks({
          matching: (b) => Boolean(b && normalizeCanonicalItemId(b.name) === soilName),
          point: bot.entity.position,
          maxDistance: radius,
          count: 48,
        }) || [];
      const origin = bot.entity.position;
      const emptySoils = [];
      for (const p of soils) {
        const soilBlk = bot.blockAt(p);
        if (!soilBlk || normalizeCanonicalItemId(soilBlk.name) !== soilName) continue;
        const bp = soilBlk.position ?? p;
        const sx = Math.floor(bp.x);
        const sy = Math.floor(bp.y);
        const sz = Math.floor(bp.z);
        const above = bot.blockAt(vec3(sx, sy + 1, sz));
        const aboveName = normalizeCanonicalItemId(above?.name);
        if (above && aboveName && aboveName !== "air" && aboveName !== "cave_air" && aboveName !== "void_air") {
          continue;
        }
        const dist = Math.hypot(sx - origin.x, sy - origin.y, sz - origin.z);
        emptySoils.push({ soilBlk, pos: [sx, sy, sz], dist });
      }
      emptySoils.sort((a, b) => a.dist - b.dist);

      for (const entry of emptySoils) {
        if (signal?.aborted || totalOps >= maxCount) break;
        const curSeed = findMatchingSeedItem(bot, allowedCropKeys);
        if (!curSeed || curSeed.spec.soil !== soilName) break;
        const [sx, sy, sz] = entry.pos;
        if (!(await walkWithinReach(sx, sy, sz))) continue;
        try {
          await bot.equip(curSeed.item, "hand");
          await bot.placeBlock(entry.soilBlk, vec3(0, 1, 0));
          plantedCount += 1;
          totalOps += 1;
        } catch {
          // Try next farmland block
        }
      }
    }
  }

  // 3. Till dirt/grass adjacent to water if holding/carrying a hoe (strictly obeying anti-grief)
  if ((mode === "till" || (mode === "auto" && totalOps === 0)) && totalOps < maxCount) {
    const hoeItem = findBestHoeInInventory(bot);
    if (!hoeItem) {
      if (mode === "till") {
        return {
          ok: false,
          mode,
          harvested_count: 0,
          replanted_count: 0,
          planted_count: 0,
          tilled_count: 0,
          reason: "missing_hoe",
          summary: "背包里没有锄头，无法耕地",
        };
      }
    } else if (typeof bot.findBlocks === "function" && typeof bot.equip === "function") {
      const dirtPositions =
        bot.findBlocks({
          matching: (b) => Boolean(b && TILLABLE_BLOCKS.has(normalizeCanonicalItemId(b.name))),
          point: bot.entity.position,
          maxDistance: radius,
          count: 48,
        }) || [];
      const origin = bot.entity.position;
      const tillTargets = [];
      for (const p of dirtPositions) {
        const blk = bot.blockAt(p);
        if (!blk || !TILLABLE_BLOCKS.has(normalizeCanonicalItemId(blk.name))) continue;
        const bp = blk.position ?? p;
        const tx = Math.floor(bp.x);
        const ty = Math.floor(bp.y);
        const tz = Math.floor(bp.z);
        const above = bot.blockAt(vec3(tx, ty + 1, tz));
        const aboveName = normalizeCanonicalItemId(above?.name);
        if (above && aboveName && !REPLACEABLE_BLOCKS.has(aboveName)) continue;
        if (!hasWaterNearbyForTill(bot, tx, ty, tz, 4)) continue;
        // Strict anti-grief: never till soil inside/adjacent to player buildings
        if (isNearPlayerStructure(bot, [tx, ty, tz], { ignorePositions: ownPlacedPositions })) {
          continue;
        }
        const dist = Math.hypot(tx - origin.x, ty - origin.y, tz - origin.z);
        tillTargets.push({ blk, pos: [tx, ty, tz], dist });
      }
      tillTargets.sort((a, b) => a.dist - b.dist);

      for (const entry of tillTargets) {
        if (signal?.aborted || totalOps >= maxCount) break;
        const [tx, ty, tz] = entry.pos;
        if (!(await walkWithinReach(tx, ty, tz))) continue;
        const curHoe = findBestHoeInInventory(bot);
        if (!curHoe) break;
        try {
          await bot.equip(curHoe, "hand");
          if (typeof bot.lookAt === "function") {
            try {
              await bot.lookAt(vec3(tx + 0.5, ty + 1, tz + 0.5), true);
            } catch {
              // Ignore lookAt errors
            }
          }
          if (typeof bot.activateBlock === "function") {
            await bot.activateBlock(entry.blk);
          } else if (typeof bot.placeBlock === "function") {
            await bot.placeBlock(entry.blk, vec3(0, 1, 0));
          } else {
            break;
          }
          tilledCount += 1;
          totalOps += 1;

          // In auto mode, immediately plant matching seed on newly tilled farmland if available
          if (mode === "auto" && typeof bot.placeBlock === "function") {
            const seedChoice = findMatchingSeedItem(bot, allowedCropKeys);
            if (seedChoice && seedChoice.spec.soil === "farmland") {
              const freshSoil = bot.blockAt(vec3(tx, ty, tz)) || entry.blk;
              try {
                await bot.equip(seedChoice.item, "hand");
                await bot.placeBlock(freshSoil, vec3(0, 1, 0));
                plantedCount += 1;
              } catch {
                // Best-effort seed plant
              }
            }
          }
        } catch {
          // Try next till candidate
        }
      }
    }
  }

  if (signal?.aborted && totalOps === 0) {
    return {
      ok: false,
      mode,
      harvested_count: 0,
      replanted_count: 0,
      planted_count: 0,
      tilled_count: 0,
      reason: "mc_goal_cancelled",
      summary: "农耕动作已取消",
    };
  }

  if (totalOps === 0) {
    const reason =
      mode === "harvest"
        ? "no_ripe_crops"
        : mode === "plant"
          ? findMatchingSeedItem(bot, allowedCropKeys)
            ? "no_empty_farmland"
            : "missing_seeds"
          : mode === "till"
            ? "no_tillable_ground_near_water"
            : "nothing_to_farm";
    return {
      ok: false,
      mode,
      harvested_count: 0,
      replanted_count: 0,
      planted_count: 0,
      tilled_count: 0,
      reason,
      summary:
        reason === "no_ripe_crops"
          ? "附近没有已成熟的农作物（未成熟作物已安全跳过）"
          : reason === "missing_seeds"
            ? "背包缺少可播种的种子"
            : reason === "no_empty_farmland"
              ? "附近没有空余耕地可供播种"
              : reason === "no_tillable_ground_near_water"
                ? "水源旁未找到可安全开垦的泥土或草方块"
                : "附近暂无可执行的农耕目标",
    };
  }

  const parts = [];
  if (harvestedCount > 0) parts.push(`收割x${harvestedCount}`);
  if (replantedCount > 0) parts.push(`补种x${replantedCount}`);
  if (plantedCount > 0) parts.push(`播种x${plantedCount}`);
  if (tilledCount > 0) parts.push(`开垦x${tilledCount}`);
  return {
    ok: true,
    mode,
    harvested_count: harvestedCount,
    replanted_count: replantedCount,
    planted_count: plantedCount,
    tilled_count: tilledCount,
    summary: `农耕完成: ${parts.join("，")}`,
  };
}

// ---------------------------------------------------------------------------
// Whitelisted World Interactions (`executeInteractAction`)
// ---------------------------------------------------------------------------

export const INTERACT_MODES = new Set([
  "fill_water",
  "place_water",
  "pickup_water",
  "light_portal",
  "enter_portal",
  "throw_eye",
  "reclaim_bed",
  "reclaim_station",
]);

const RECLAIMABLE_STATIONS = new Set([
  "crafting_table",
  "furnace",
  "smoker",
  "blast_furnace",
  "anvil",
  "chipped_anvil",
  "damaged_anvil",
  "enchanting_table",
  "brewing_stand",
]);

export function parseInteractParams(params = {}) {
  const rawMode = params?.mode ?? params?.action ?? "";
  if (typeof rawMode !== "string") return { error: "invalid_interact_mode" };
  const mode = rawMode.trim().toLowerCase();
  if (!INTERACT_MODES.has(mode)) return { error: "invalid_interact_mode" };

  let targetPos = null;
  const hasAnyCoord = params?.x !== undefined || params?.y !== undefined || params?.z !== undefined;
  if (hasAnyCoord) {
    const x = Number(params.x);
    const y = Number(params.y);
    const z = Number(params.z);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      return { error: "invalid_coordinates" };
    }
    targetPos = { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
  }

  let stationType = "";
  const rawStation = params?.station_type ?? params?.stationType ?? "";
  if (rawStation !== undefined && rawStation !== null && rawStation !== "") {
    if (typeof rawStation !== "string") return { error: "invalid_station_type" };
    const clean = normalizeCanonicalItemId(rawStation);
    if (!clean || !RECLAIMABLE_STATIONS.has(clean)) {
      return { error: "invalid_station_type" };
    }
    stationType = clean;
  }

  return { mode, targetPos, stationType };
}

function isWaterSourceBlock(blk) {
  if (!blk) return false;
  const name = normalizeCanonicalItemId(blk.name);
  if (name !== "water") return false;
  if (typeof blk.metadata === "number" && Number.isFinite(blk.metadata)) {
    return blk.metadata === 0;
  }
  return true;
}

function compassHeadingFromDelta(dx, dz) {
  if (!Number.isFinite(dx) || !Number.isFinite(dz) || Math.hypot(dx, dz) < 0.05) {
    return { heading: "UNKNOWN", bearingDeg: null };
  }
  // Minecraft coordinates: -Z = North (0°), +X = East (90°), +Z = South (180°), -X = West (270°)
  let deg = (Math.atan2(dx, -dz) * 180) / Math.PI;
  if (deg < 0) deg += 360;
  const dirs = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
  const idx = Math.round(deg / 45) % 8;
  return { heading: dirs[idx], bearingDeg: Math.round(deg) % 360 };
}

function isSafeToReclaimBlock(bot, posTuple, { ownPlacedPositions = null, allowNeighborNames = null } = {}) {
  const [bx, by, bz] = posTuple;
  const key = `${bx},${by},${bz}`;
  if (ownPlacedPositions && typeof ownPlacedPositions.has === "function" && ownPlacedPositions.has(key)) {
    return true;
  }
  if (!bot || typeof bot.blockAt !== "function") return true;
  for (let dx = -1; dx <= 1; dx += 1) {
    for (let dy = -1; dy <= 1; dy += 1) {
      for (let dz = -1; dz <= 1; dz += 1) {
        if (dx === 0 && dy === 0 && dz === 0) continue;
        const nx = bx + dx;
        const ny = by + dy;
        const nz = bz + dz;
        if (
          ownPlacedPositions &&
          typeof ownPlacedPositions.has === "function" &&
          ownPlacedPositions.has(`${nx},${ny},${nz}`)
        ) {
          continue;
        }
        try {
          const nb = bot.blockAt(vec3(nx, ny, nz));
          if (!nb) continue;
          const nName = normalizeCanonicalItemId(nb.name);
          if (!nName || REPLACEABLE_BLOCKS.has(nName)) continue;
          if (allowNeighborNames && allowNeighborNames(nName)) continue;
          if (isPlayerBuildSignatureBlock(nName, [nx, ny, nz], ownPlacedPositions)) {
            return false;
          }
        } catch {
          // Ignore lookup errors
        }
      }
    }
  }
  return true;
}

export async function executeInteractAction(bot, paramsOrOptions = {}, maybeOptions = undefined) {
  const rawParams = paramsOrOptions && typeof paramsOrOptions === "object" ? paramsOrOptions : {};
  const opts = maybeOptions && typeof maybeOptions === "object" ? maybeOptions : rawParams;
  const {
    signal = null,
    gotoGoal = null,
    collectDrops = null,
    dimension = "",
    autoEquip = true,
    ownPlacedPositions = null,
    portalWaitMs = 8_000,
    portalPollMs = 100,
    eyeTrackMs = 800,
    eyePollMs = 40,
  } = opts;

  const parsed = parseInteractParams(rawParams);
  if (parsed.error) {
    return { ok: false, reason: parsed.error, summary: `世界交互参数无效:${parsed.error}` };
  }
  const { mode, targetPos, stationType } = parsed;

  if (!bot || !bot.entity?.position) {
    return { ok: false, mode, reason: "bot_not_ready", summary: "角色尚未就绪" };
  }

  const walkWithinReach = async (x, y, z, maxReach = 4.5) => {
    const dist = () => {
      const o = bot.entity?.position;
      return o ? Math.hypot(x + 0.5 - o.x, y + 0.5 - o.y, z + 0.5 - o.z) : Infinity;
    };
    if (dist() > Math.min(4.2, maxReach) && typeof gotoGoal === "function") {
      try {
        await gotoGoal(new GoalNear(x, y, z, 2), signal);
      } catch {
        return false;
      }
    }
    if (signal?.aborted) return false;
    return dist() <= maxReach;
  };

  // --- 1. fill_water / pickup_water ---
  if (mode === "fill_water" || mode === "pickup_water") {
    const bucketItem = getInventoryItems(bot).find((it) => extractCanonicalItemName(it) === "bucket");
    if (!bucketItem) {
      return { ok: false, mode, reason: "missing_bucket", summary: "背包里没有空桶(bucket)" };
    }
    if (typeof bot.blockAt !== "function" || typeof bot.equip !== "function") {
      return { ok: false, mode, reason: "interact_unavailable", summary: "当前客户端不支持取水" };
    }

    let waterBlk = null;
    if (targetPos) {
      const cand = bot.blockAt(vec3(targetPos.x, targetPos.y, targetPos.z));
      if (isWaterSourceBlock(cand)) {
        waterBlk = cand;
      }
    } else if (typeof bot.findBlocks === "function") {
      const radius = mode === "pickup_water" ? 8 : 16;
      const found =
        bot.findBlocks({
          matching: (b) => isWaterSourceBlock(b),
          point: bot.entity.position,
          maxDistance: radius,
          count: 16,
        }) || [];
      const origin = bot.entity.position;
      let bestDist = Infinity;
      for (const p of found) {
        const cand = bot.blockAt(p);
        if (!isWaterSourceBlock(cand)) continue;
        const bp = cand.position ?? p;
        const d = Math.hypot(bp.x - origin.x, bp.y - origin.y, bp.z - origin.z);
        if (d < bestDist) {
          bestDist = d;
          waterBlk = cand;
        }
      }
    }

    if (!waterBlk) {
      return { ok: false, mode, reason: "no_water_source_nearby", summary: "附近未找到水源方块" };
    }
    const wp = waterBlk.position;
    const wpos = [Math.floor(wp.x), Math.floor(wp.y), Math.floor(wp.z)];
    if (!(await walkWithinReach(wpos[0], wpos[1], wpos[2]))) {
      return { ok: false, mode, pos: wpos, reason: "water_unreachable", summary: "无法走到水源旁" };
    }

    try {
      const hadWaterBucketBefore =
        countInventoryByName(bot).get("water_bucket") ?? 0;
      await bot.equip(bucketItem, "hand");
      if (typeof bot.lookAt === "function") {
        try {
          await bot.lookAt(vec3(wpos[0] + 0.5, wpos[1] + 0.5, wpos[2] + 0.5), true);
        } catch {
          // Ignore lookAt errors
        }
      }
      if (typeof bot.activateBlock === "function") {
        await bot.activateBlock(waterBlk);
      } else if (typeof bot.activateItem === "function") {
        bot.activateItem(false);
      } else {
        return { ok: false, mode, reason: "interact_unavailable", summary: "当前客户端不支持取水交互" };
      }
      // If activateBlock didn't scoop water (on real Mineflayer where use_item scoops fluids), also invoke activateItem
      const hasWaterBucketAfter = countInventoryByName(bot).get("water_bucket") ?? 0;
      if (
        hasWaterBucketAfter <= hadWaterBucketBefore &&
        typeof bot.activateBlock === "function" &&
        typeof bot.activateItem === "function"
      ) {
        bot.activateItem(false);
      }
      return {
        ok: true,
        mode,
        pos: wpos,
        summary: mode === "pickup_water" ? `已收回水源(${wpos.join(",")})` : `已装满水桶(${wpos.join(",")})`,
      };
    } catch {
      return { ok: false, mode, pos: wpos, reason: "interact_failed", summary: "取水失败" };
    }
  }

  // --- 2. place_water ---
  if (mode === "place_water") {
    const rawDim = dimension || bot?.game?.dimension || "overworld";
    const normalizedDim = normalizeDimension(rawDim) || "overworld";
    if (normalizedDim === "the_nether") {
      return {
        ok: false,
        mode,
        reason: "water_evaporates_in_nether",
        dimension: normalizedDim,
        summary: "下界无法倒水（水会立刻蒸发）",
      };
    }
    const waterBucket = getInventoryItems(bot).find(
      (it) => extractCanonicalItemName(it) === "water_bucket",
    );
    if (!waterBucket) {
      return { ok: false, mode, reason: "missing_water_bucket", summary: "背包里没有水桶(water_bucket)" };
    }
    if (typeof bot.blockAt !== "function" || typeof bot.equip !== "function") {
      return { ok: false, mode, reason: "interact_unavailable", summary: "当前客户端不支持倒水" };
    }

    let groundBlk = null;
    let placedPos = null;
    if (targetPos) {
      const { x: tx, y: ty, z: tz } = targetPos;
      if (!(await walkWithinReach(tx, ty, tz))) {
        return { ok: false, mode, reason: "target_out_of_reach", summary: "目标倒水点超出交互距离" };
      }
      if (isNearPlayerStructure(bot, [tx, ty, tz], { ignorePositions: ownPlacedPositions })) {
        return { ok: false, mode, reason: "protected_player_structure", summary: "目标点临近玩家建筑，禁止倒水" };
      }
      groundBlk = bot.blockAt(vec3(tx, ty - 1, tz));
      placedPos = [tx, ty, tz];
    } else {
      const spots = findSafePlacementSpots(bot, { requireDouble: false });
      const safeSpot = spots.find(
        (s) => !isNearPlayerStructure(bot, s.pos, { ignorePositions: ownPlacedPositions }),
      );
      if (!safeSpot) {
        return { ok: false, mode, reason: "no_safe_placement_spot", summary: "周围未找到安全倒水点" };
      }
      groundBlk = safeSpot.groundBlk;
      placedPos = safeSpot.pos;
    }

    if (!groundBlk) {
      return { ok: false, mode, reason: "no_safe_placement_spot", summary: "目标下方缺少支撑方块" };
    }

    try {
      await bot.equip(waterBucket, "hand");
      if (typeof bot.lookAt === "function") {
        try {
          await bot.lookAt(vec3(placedPos[0] + 0.5, placedPos[1], placedPos[2] + 0.5), true);
        } catch {
          // Ignore lookAt errors
        }
      }
      if (typeof bot.activateBlock === "function") {
        await bot.activateBlock(groundBlk);
      } else if (typeof bot.activateItem === "function") {
        bot.activateItem(false);
      } else {
        return { ok: false, mode, reason: "interact_unavailable", summary: "当前客户端不支持倒水交互" };
      }
      return {
        ok: true,
        mode,
        placed_pos: placedPos,
        summary: `已在(${placedPos.join(",")})倒水`,
      };
    } catch {
      return { ok: false, mode, reason: "interact_failed", summary: "倒水失败" };
    }
  }

  // --- 3. light_portal ---
  if (mode === "light_portal") {
    const flintSteel = getInventoryItems(bot).find(
      (it) => extractCanonicalItemName(it) === "flint_and_steel",
    );
    if (!flintSteel) {
      return { ok: false, mode, reason: "missing_flint_and_steel", summary: "背包里没有打火石(flint_and_steel)" };
    }
    if (typeof bot.blockAt !== "function" || typeof bot.equip !== "function") {
      return { ok: false, mode, reason: "interact_unavailable", summary: "当前客户端不支持点燃传送门" };
    }

    const scoreObsidianBase = (blk) => {
      if (!blk || normalizeCanonicalItemId(blk.name) !== "obsidian" || !blk.position) return -1;
      const ox = Math.floor(blk.position.x);
      const oy = Math.floor(blk.position.y);
      const oz = Math.floor(blk.position.z);
      const above = bot.blockAt(vec3(ox, oy + 1, oz));
      const aboveName = normalizeCanonicalItemId(above?.name);
      if (above && aboveName && aboveName !== "air" && aboveName !== "cave_air" && aboveName !== "void_air") {
        return -1;
      }
      let score = 1;
      // Reward horizontal adjacent obsidian (portal floor) and vertical obsidian pillars
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const sideFloor = bot.blockAt(vec3(ox + dx, oy, oz + dz));
        if (sideFloor && normalizeCanonicalItemId(sideFloor.name) === "obsidian") score += 2;
        const sidePillar = bot.blockAt(vec3(ox + dx, oy + 1, oz + dz));
        if (sidePillar && normalizeCanonicalItemId(sidePillar.name) === "obsidian") score += 4;
      }
      const above2 = bot.blockAt(vec3(ox, oy + 2, oz));
      if (!above2 || normalizeCanonicalItemId(above2.name) === "air") score += 2;
      return score;
    };

    let baseObsidian = null;
    if (targetPos) {
      const cand = bot.blockAt(vec3(targetPos.x, targetPos.y, targetPos.z));
      if (scoreObsidianBase(cand) >= 0) {
        baseObsidian = cand;
      }
    } else if (typeof bot.findBlocks === "function") {
      const found =
        bot.findBlocks({
          matching: (b) => Boolean(b && normalizeCanonicalItemId(b.name) === "obsidian"),
          point: bot.entity.position,
          maxDistance: 16,
          count: 32,
        }) || [];
      let bestScore = -1;
      let bestDist = Infinity;
      const origin = bot.entity.position;
      for (const p of found) {
        const cand = bot.blockAt(p);
        const sc = scoreObsidianBase(cand);
        if (sc < 0) continue;
        const d = Math.hypot(cand.position.x - origin.x, cand.position.y - origin.y, cand.position.z - origin.z);
        if (sc > bestScore || (sc === bestScore && d < bestDist)) {
          bestScore = sc;
          bestDist = d;
          baseObsidian = cand;
        }
      }
    }

    if (!baseObsidian) {
      return { ok: false, mode, reason: "no_portal_frame", summary: "附近未找到可点燃的黑曜石传送门底座" };
    }
    const op = baseObsidian.position;
    const opos = [Math.floor(op.x), Math.floor(op.y), Math.floor(op.z)];
    if (!(await walkWithinReach(opos[0], opos[1], opos[2]))) {
      return { ok: false, mode, pos: opos, reason: "portal_frame_unreachable", summary: "无法走到传送门底座旁" };
    }

    try {
      await bot.equip(flintSteel, "hand");
      if (typeof bot.lookAt === "function") {
        try {
          await bot.lookAt(vec3(opos[0] + 0.5, opos[1] + 1.0, opos[2] + 0.5), true);
        } catch {
          // Ignore lookAt errors
        }
      }
      if (typeof bot.activateBlock === "function") {
        await bot.activateBlock(baseObsidian);
      } else if (typeof bot.placeBlock === "function") {
        await bot.placeBlock(baseObsidian, vec3(0, 1, 0));
      } else {
        return { ok: false, mode, reason: "interact_unavailable", summary: "当前客户端不支持点火交互" };
      }
      const litBlock = bot.blockAt(vec3(opos[0], opos[1] + 1, opos[2]));
      const litName = normalizeCanonicalItemId(litBlock?.name);
      const portalLit = litName === "nether_portal";
      return {
        ok: true,
        mode,
        pos: [opos[0], opos[1] + 1, opos[2]],
        portal_lit: portalLit,
        summary: portalLit
          ? `已成功点燃下界传送门(${opos[0]},${opos[1] + 1},${opos[2]})`
          : `已在黑曜石底座(${opos.join(",")})使用打火石`,
      };
    } catch {
      return { ok: false, mode, pos: opos, reason: "light_portal_failed", summary: "点燃传送门失败" };
    }
  }

  // --- 4. enter_portal ---
  if (mode === "enter_portal") {
    if (typeof bot.blockAt !== "function") {
      return { ok: false, mode, reason: "interact_unavailable", summary: "当前客户端不支持传送门交互" };
    }
    const portalNames = new Set(["nether_portal", "end_portal"]);
    let portalBlk = null;
    if (targetPos) {
      const cand = bot.blockAt(vec3(targetPos.x, targetPos.y, targetPos.z));
      if (cand && portalNames.has(normalizeCanonicalItemId(cand.name))) {
        portalBlk = cand;
      }
    } else if (typeof bot.findBlocks === "function") {
      const found =
        bot.findBlocks({
          matching: (b) => Boolean(b && portalNames.has(normalizeCanonicalItemId(b.name))),
          point: bot.entity.position,
          maxDistance: 16,
          count: 16,
        }) || [];
      const origin = bot.entity.position;
      let bestDist = Infinity;
      for (const p of found) {
        const cand = bot.blockAt(p);
        if (!cand || !portalNames.has(normalizeCanonicalItemId(cand.name))) continue;
        const bp = cand.position ?? p;
        const d = Math.hypot(bp.x - origin.x, bp.y - origin.y, bp.z - origin.z);
        if (d < bestDist) {
          bestDist = d;
          portalBlk = cand;
        }
      }
    }
    if (!portalBlk) {
      return { ok: false, mode, reason: "no_portal_nearby", summary: "附近未找到已激活的传送门" };
    }
    const pp = portalBlk.position;
    const ppos = [Math.floor(pp.x), Math.floor(pp.y), Math.floor(pp.z)];
    const startDim = normalizeDimension(dimension || bot?.game?.dimension || "overworld") || "overworld";
    const getLiveDim = () => normalizeDimension(bot?.game?.dimension || "") || startDim;

    let respawned = false;
    let wakeRespawnWaiter = null;
    const onRespawn = () => {
      respawned = true;
      if (typeof wakeRespawnWaiter === "function") {
        const fn = wakeRespawnWaiter;
        wakeRespawnWaiter = null;
        fn();
      }
    };
    if (typeof bot.on === "function") {
      bot.on("respawn", onRespawn);
    }

    const stopMotionForPortalDwell = () => {
      try {
        bot.pathfinder?.stop?.();
      } catch {
        // Ignore pathfinder stop errors
      }
      clearBotControlStates(bot);
      if (typeof bot.clearControlStates === "function") {
        try {
          bot.clearControlStates();
        } catch {
          // Ignore clearControlStates errors
        }
      }
    };

    try {
      if (typeof gotoGoal === "function") {
        try {
          const portalGoal =
            typeof GoalBlock === "function"
              ? new GoalBlock(ppos[0], ppos[1], ppos[2])
              : new GoalNear(ppos[0], ppos[1], ppos[2], 0);
          await gotoGoal(portalGoal, signal);
        } catch {
          // On Paper/SimWorld, stepping into the portal teleports immediately and fires
          // `respawn`, aborting pathfinder (`path_stop`) and rejecting `gotoGoal`.
          // If dimension already changed (or respawn fired), treat as teleport in progress!
          if (getLiveDim() === startDim && !respawned) {
            if (signal?.aborted) {
              return { ok: false, mode, reason: "mc_goal_cancelled", summary: "进入传送门已取消" };
            }
            return { ok: false, mode, portal_pos: ppos, reason: "portal_unreachable", summary: "无法走入传送门" };
          }
        }
      }

      // Check immediate dimension transition before checking abort signal
      if (getLiveDim() !== startDim) {
        const newDim = getLiveDim();
        return {
          ok: true,
          mode,
          from_dimension: startDim,
          to_dimension: newDim,
          portal_pos: ppos,
          summary: `已通过传送门从 ${startDim} 进入 ${newDim}`,
        };
      }
      if (signal?.aborted) {
        return { ok: false, mode, reason: "mc_goal_cancelled", summary: "进入传送门已取消" };
      }

      // Real Paper 26.1.2 Survival requires ~4s standing squarely inside the nether_portal block.
      // Explicitly halt pathfinder & movement controls so residual momentum doesn't carry the bot out.
      stopMotionForPortalDwell();

      // Wait for dimension change (checking bot.game.dimension and respawn event; short-circuits immediately)
      const deadline = Date.now() + Math.max(50, portalWaitMs);
      while (!signal?.aborted && Date.now() < deadline) {
        const curDim = getLiveDim();
        if (curDim !== startDim) {
          return {
            ok: true,
            mode,
            from_dimension: startDim,
            to_dimension: curDim,
            portal_pos: ppos,
            summary: `已通过传送门从 ${startDim} 进入 ${curDim}`,
          };
        }
        const waitMs = Math.min(Math.max(15, portalPollMs), Math.max(1, deadline - Date.now()));
        const okWait = await new Promise((resolve) => {
          let settled = false;
          const finish = (val) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            wakeRespawnWaiter = null;
            if (signal && onAbort) {
              try {
                signal.removeEventListener("abort", onAbort);
              } catch {
                // Ignore listener cleanup errors
              }
            }
            resolve(val);
          };
          const onAbort = () => finish(false);
          const timer = setTimeout(() => finish(true), waitMs);
          wakeRespawnWaiter = () => finish(true);
          if (signal) {
            if (signal.aborted) {
              finish(false);
              return;
            }
            signal.addEventListener("abort", onAbort, { once: true });
          }
        });
        if (!okWait) break;
      }
    } finally {
      wakeRespawnWaiter = null;
      if (typeof bot.removeListener === "function") {
        bot.removeListener("respawn", onRespawn);
      }
    }

    const finalDim = getLiveDim();
    if (finalDim !== startDim) {
      return {
        ok: true,
        mode,
        from_dimension: startDim,
        to_dimension: finalDim,
        portal_pos: ppos,
        summary: `已通过传送门从 ${startDim} 进入 ${finalDim}`,
      };
    }
    return {
      ok: false,
      mode,
      from_dimension: startDim,
      portal_pos: ppos,
      reason: signal?.aborted ? "mc_goal_cancelled" : "portal_transition_timeout",
      summary: "已走入传送门但等待维度切换超时",
    };
  }

  // --- 5. throw_eye ---
  if (mode === "throw_eye") {
    const eyeItem = getInventoryItems(bot).find((it) => {
      const n = extractCanonicalItemName(it);
      return n === "eye_of_ender" || n === "ender_eye";
    });
    if (!eyeItem) {
      return { ok: false, mode, reason: "missing_eye_of_ender", summary: "背包里没有末影之眼(eye_of_ender)" };
    }
    if (typeof bot.equip !== "function" || typeof bot.activateItem !== "function") {
      return { ok: false, mode, reason: "interact_unavailable", summary: "当前客户端不支持投掷末影之眼" };
    }

    const origin = bot.entity.position;
    const startX = Number(origin.x ?? 0);
    const startZ = Number(origin.z ?? 0);
    const existingEyeIds = new Set();
    const isEyeEntity = (ent) => {
      const n = normalizeCanonicalItemId(ent?.name || "");
      return n === "eye_of_ender" || n === "ender_eye" || n === "eye_of_ender_signal";
    };
    for (const ent of Object.values(bot.entities || {})) {
      if (ent && ent.id !== undefined && isEyeEntity(ent)) {
        existingEyeIds.add(ent.id);
      }
    }

    let trackedEye = null;
    let firstPos = null;
    let lastPos = null;
    const onSpawn = (ent) => {
      if (!trackedEye && isEyeEntity(ent) && (ent.id === undefined || !existingEyeIds.has(ent.id))) {
        trackedEye = ent;
        if (ent.position) {
          firstPos = { x: ent.position.x, y: ent.position.y, z: ent.position.z };
          lastPos = { ...firstPos };
        }
      }
    };
    if (typeof bot.on === "function") {
      bot.on("entitySpawn", onSpawn);
    }

    try {
      await bot.equip(eyeItem, "hand");
      bot.activateItem(false);

      const deadline = Date.now() + Math.max(40, eyeTrackMs);
      while (!signal?.aborted && Date.now() < deadline) {
        if (!trackedEye) {
          for (const ent of Object.values(bot.entities || {})) {
            if (ent && isEyeEntity(ent) && (ent.id === undefined || !existingEyeIds.has(ent.id))) {
              trackedEye = ent;
              if (ent.position) {
                firstPos = { x: ent.position.x, y: ent.position.y, z: ent.position.z };
                lastPos = { ...firstPos };
              }
              break;
            }
          }
        } else {
          const live = trackedEye.id !== undefined ? bot.entities?.[trackedEye.id] || trackedEye : trackedEye;
          if (live?.position) {
            lastPos = { x: live.position.x, y: live.position.y, z: live.position.z };
            const moved = Math.hypot(lastPos.x - startX, lastPos.z - startZ);
            if (moved >= 1.5) break;
          }
        }
        const okWait = await sleepAbortable(
          Math.min(Math.max(15, eyePollMs), Math.max(1, deadline - Date.now())),
          signal,
        );
        if (!okWait) break;
      }
    } finally {
      if (typeof bot.removeListener === "function") {
        bot.removeListener("entitySpawn", onSpawn);
      }
    }

    let dx = 0;
    let dz = 0;
    if (lastPos) {
      const refX = firstPos && Math.hypot(lastPos.x - firstPos.x, lastPos.z - firstPos.z) >= 0.3 ? firstPos.x : startX;
      const refZ = firstPos && Math.hypot(lastPos.x - firstPos.x, lastPos.z - firstPos.z) >= 0.3 ? firstPos.z : startZ;
      dx = lastPos.x - refX;
      dz = lastPos.z - refZ;
    }
    if (Math.hypot(dx, dz) < 0.05 && trackedEye?.velocity) {
      dx = Number(trackedEye.velocity.x ?? 0);
      dz = Number(trackedEye.velocity.z ?? 0);
    }
    const len = Math.hypot(dx, dz);
    const normDx = len > 0.05 ? Number((dx / len).toFixed(3)) : 0;
    const normDz = len > 0.05 ? Number((dz / len).toFixed(3)) : 0;
    const { heading, bearingDeg } = compassHeadingFromDelta(dx, dz);

    return {
      ok: true,
      mode,
      thrown: true,
      heading,
      bearing_deg: bearingDeg,
      direction: { dx: normDx, dz: normDz },
      ...(lastPos
        ? { eye_pos: [Math.round(lastPos.x), Math.round(lastPos.y), Math.round(lastPos.z)] }
        : {}),
      summary:
        heading !== "UNKNOWN"
          ? `已投掷末影之眼，飞向 ${heading}（方位角${bearingDeg}°）`
          : "已投掷末影之眼（暂未捕捉到飞行轨迹）",
    };
  }

  // --- 6. reclaim_bed ---
  if (mode === "reclaim_bed") {
    if (typeof bot.blockAt !== "function" || typeof bot.dig !== "function") {
      return { ok: false, mode, reason: "interact_unavailable", summary: "当前客户端不支持回收床" };
    }
    let bedBlk = null;
    if (targetPos) {
      const cand = bot.blockAt(vec3(targetPos.x, targetPos.y, targetPos.z));
      if (cand && isBedName(normalizeCanonicalItemId(cand.name))) {
        bedBlk = cand;
      }
    } else if (typeof bot.findBlocks === "function") {
      const found =
        bot.findBlocks({
          matching: (b) => Boolean(b && isBedName(normalizeCanonicalItemId(b.name))),
          point: bot.entity.position,
          maxDistance: 12,
          count: 12,
        }) || [];
      const origin = bot.entity.position;
      const cands = [];
      for (const p of found) {
        const cand = bot.blockAt(p);
        if (!cand || !isBedName(normalizeCanonicalItemId(cand.name))) continue;
        const bp = cand.position ?? p;
        const tuple = [Math.floor(bp.x), Math.floor(bp.y), Math.floor(bp.z)];
        const isOwn = Boolean(ownPlacedPositions?.has?.(tuple.join(",")));
        const d = Math.hypot(bp.x - origin.x, bp.y - origin.y, bp.z - origin.z);
        cands.push({ cand, tuple, isOwn, d });
      }
      cands.sort((a, b) => Number(b.isOwn) - Number(a.isOwn) || a.d - b.d);
      for (const c of cands) {
        if (isSafeToReclaimBlock(bot, c.tuple, { ownPlacedPositions, allowNeighborNames: isBedName })) {
          bedBlk = c.cand;
          break;
        }
      }
      if (!bedBlk && cands.length > 0) {
        return {
          ok: false,
          mode,
          reason: "protected_player_structure",
          summary: "附近的床位于玩家建筑内，禁止回收",
        };
      }
    }
    if (!bedBlk) {
      return { ok: false, mode, reason: "no_bed_nearby", summary: "附近未找到可回收的营地床" };
    }
    const bp = bedBlk.position;
    const bpos = [Math.floor(bp.x), Math.floor(bp.y), Math.floor(bp.z)];
    if (!isSafeToReclaimBlock(bot, bpos, { ownPlacedPositions, allowNeighborNames: isBedName })) {
      return { ok: false, mode, pos: bpos, reason: "protected_player_structure", summary: "该床位于玩家建筑内，禁止回收" };
    }
    if (!(await walkWithinReach(bpos[0], bpos[1], bpos[2]))) {
      return { ok: false, mode, pos: bpos, reason: "bed_unreachable", summary: "无法走到床边回收" };
    }
    const bedName = normalizeCanonicalItemId(bedBlk.name);
    let bedHeadPos = null;
    for (const [dx, dz] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ]) {
      const nb = bot.blockAt(vec3(bpos[0] + dx, bpos[1], bpos[2] + dz));
      if (nb && isBedName(normalizeCanonicalItemId(nb.name))) {
        bedHeadPos = [bpos[0] + dx, bpos[1], bpos[2] + dz];
        break;
      }
    }
    try {
      await bot.dig(bedBlk);
      if (typeof collectDrops === "function") {
        await collectDrops(bot, bpos, signal);
      }
      return {
        ok: true,
        mode,
        item_name: bedName,
        reclaimed_pos: bpos,
        ...(bedHeadPos ? { bed_head_pos: bedHeadPos } : {}),
        reclaimed_positions: bedHeadPos ? [bpos, bedHeadPos] : [bpos],
        summary: `已安全回收营地床(${bedName})`,
      };
    } catch {
      return { ok: false, mode, pos: bpos, reason: "reclaim_failed", summary: "回收床失败" };
    }
  }

  // --- 7. reclaim_station ---
  if (mode === "reclaim_station") {
    if (typeof bot.blockAt !== "function" || typeof bot.dig !== "function") {
      return { ok: false, mode, reason: "interact_unavailable", summary: "当前客户端不支持回收工作站" };
    }
    const targetStations = stationType
      ? new Set([stationType])
      : new Set(["crafting_table", "furnace"]);

    let stationBlk = null;
    if (targetPos) {
      const cand = bot.blockAt(vec3(targetPos.x, targetPos.y, targetPos.z));
      if (cand && RECLAIMABLE_STATIONS.has(normalizeCanonicalItemId(cand.name))) {
        stationBlk = cand;
      }
    } else if (typeof bot.findBlocks === "function") {
      const found =
        bot.findBlocks({
          matching: (b) => Boolean(b && targetStations.has(normalizeCanonicalItemId(b.name))),
          point: bot.entity.position,
          maxDistance: 12,
          count: 12,
        }) || [];
      const origin = bot.entity.position;
      const cands = [];
      for (const p of found) {
        const cand = bot.blockAt(p);
        if (!cand || !targetStations.has(normalizeCanonicalItemId(cand.name))) continue;
        const bp = cand.position ?? p;
        const tuple = [Math.floor(bp.x), Math.floor(bp.y), Math.floor(bp.z)];
        const isOwn = Boolean(ownPlacedPositions?.has?.(tuple.join(",")));
        const d = Math.hypot(bp.x - origin.x, bp.y - origin.y, bp.z - origin.z);
        cands.push({ cand, tuple, isOwn, d });
      }
      cands.sort((a, b) => Number(b.isOwn) - Number(a.isOwn) || a.d - b.d);
      for (const c of cands) {
        if (isSafeToReclaimBlock(bot, c.tuple, { ownPlacedPositions })) {
          stationBlk = c.cand;
          break;
        }
      }
      if (!stationBlk && cands.length > 0) {
        return {
          ok: false,
          mode,
          reason: "protected_player_structure",
          summary: "附近工作站位于玩家建筑内，禁止回收",
        };
      }
    }

    if (!stationBlk) {
      return {
        ok: false,
        mode,
        reason: "no_station_nearby",
        summary: `附近未找到可回收的${stationType || "工作台/熔炉"}`,
      };
    }

    const sp = stationBlk.position;
    const spos = [Math.floor(sp.x), Math.floor(sp.y), Math.floor(sp.z)];
    const stName = normalizeCanonicalItemId(stationBlk.name);
    if (!isSafeToReclaimBlock(bot, spos, { ownPlacedPositions })) {
      return {
        ok: false,
        mode,
        pos: spos,
        station_type: stName,
        reason: "protected_player_structure",
        summary: `该${stName}位于玩家建筑内，禁止回收`,
      };
    }
    const tierCheck = checkHarvestToolTier(bot, stName);
    if (!tierCheck.ok) {
      return {
        ok: false,
        mode,
        pos: spos,
        station_type: stName,
        reason: "tool_tier_too_low",
        required_tool: tierCheck.requiredTool,
        summary: `回收${stName}需要至少${tierCheck.requiredTool}，避免空手挖碎`,
      };
    }
    if (!(await walkWithinReach(spos[0], spos[1], spos[2]))) {
      return { ok: false, mode, pos: spos, station_type: stName, reason: "station_unreachable", summary: `无法走到${stName}旁` };
    }
    if (autoEquip) {
      await equipBestHarvestTool(bot, stationBlk);
    }
    try {
      await bot.dig(stationBlk);
      if (typeof collectDrops === "function") {
        await collectDrops(bot, spos, signal);
      }
      return {
        ok: true,
        mode,
        item_name: stName,
        station_type: stName,
        reclaimed_pos: spos,
        reclaimed_positions: [spos],
        summary: `已安全回收${stName}(${spos.join(",")})`,
      };
    } catch {
      return { ok: false, mode, pos: spos, station_type: stName, reason: "reclaim_failed", summary: `回收${stName}失败` };
    }
  }

  return { ok: false, mode, reason: "invalid_interact_mode", summary: `未知交互模式:${mode}` };
}
