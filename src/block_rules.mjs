import vec3 from "vec3";
import { normalizeCanonicalItemId } from "./protocol.mjs";
import { extractCanonicalItemName, getInventoryItems } from "./survival.mjs";

// ---------------------------------------------------------------------------
// Shared Block, Ground, Placement, Harvest-Tier, and Timing Rules
// Single source of truth across crafting, smelting, goal_runner, and world actions.
// ---------------------------------------------------------------------------

/**
 * Full Minecraft 1.21.5+ / 26.1 replaceable non-solid blocks (including Pale Garden
 * & Forest foliage such as leaf_litter, short_dry_grass, tall_dry_grass, wildflowers,
 * bush, and large_fern) that stations/blocks may safely replace.
 */
export const REPLACEABLE_BLOCKS = new Set([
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

export const EXPOSED_NEIGHBOR_BLOCKS = new Set([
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

export const UNSAFE_GROUND_BLOCKS = new Set([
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
]);

export const INTERACTIVE_GROUND_BLOCKS = new Set([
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

export const PLACE_OFFSETS_XZ = [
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
  [2, 1],
  [2, -1],
  [-2, 1],
  [-2, -1],
  [1, 2],
  [-1, 2],
  [1, -2],
  [-1, -2],
  [3, 0],
  [-3, 0],
  [0, 3],
  [0, -3],
];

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

export function isBedName(name) {
  const clean = normalizeCanonicalItemId(name);
  return Boolean(clean && clean.endsWith("_bed"));
}

export function isInteractiveGroundBlock(name) {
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

export function isReplaceableBlock(block) {
  if (!block) return false;
  const name = normalizeCanonicalItemId(block.name);
  return Boolean(name && REPLACEABLE_BLOCKS.has(name));
}

export function isSafeSolidGround(block) {
  if (!block) return false;
  const name = normalizeCanonicalItemId(block.name);
  if (!name || UNSAFE_GROUND_BLOCKS.has(name) || isInteractiveGroundBlock(name)) return false;
  if (block.boundingBox && block.boundingBox !== "block") return false;
  return true;
}

export function distance3D(a, b) {
  if (!a || !b) return Infinity;
  const ax = Number(Array.isArray(a) ? a[0] : a.x);
  const ay = Number(Array.isArray(a) ? a[1] : a.y);
  const az = Number(Array.isArray(a) ? a[2] : a.z);
  const bx = Number(Array.isArray(b) ? b[0] : b.x);
  const by = Number(Array.isArray(b) ? b[1] : b.y);
  const bz = Number(Array.isArray(b) ? b[2] : b.z);
  if (![ax, ay, az, bx, by, bz].every(Number.isFinite)) return Infinity;
  return Math.hypot(ax - bx, ay - by, az - bz);
}

export function toStationPos(pos) {
  if (!pos) return null;
  const x = Math.floor(Number(Array.isArray(pos) ? pos[0] : pos.x));
  const y = Math.floor(Number(Array.isArray(pos) ? pos[1] : pos.y));
  const z = Math.floor(Number(Array.isArray(pos) ? pos[2] : pos.z));
  if (![x, y, z].every(Number.isFinite)) return null;
  return { x, y, z };
}

export function sleepAbortable(ms, signal, { unref = false } = {}) {
  if (signal?.aborted) return Promise.resolve(false);
  const raw = Number(ms);
  const delay = Number.isFinite(raw) ? Math.max(0, raw) : 1;
  return new Promise((resolve) => {
    let done = false;
    const finish = (completed) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (signal && onAbort) {
        try {
          signal.removeEventListener?.("abort", onAbort);
        } catch {
          // Ignore listener removal errors
        }
      }
      resolve(completed);
    };
    const onAbort = () => finish(false);
    const timer = setTimeout(() => finish(true), delay);
    if (unref && typeof timer.unref === "function") {
      timer.unref();
    }
    if (signal) {
      signal.addEventListener?.("abort", onAbort, { once: true });
    }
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

export function findSafePlacementSpots(bot, { requireDouble = false, maxRadius = 2 } = {}) {
  if (!bot || !bot.entity?.position || typeof bot.blockAt !== "function") return [];
  const bx = Math.floor(bot.entity.position.x);
  const by = Math.floor(bot.entity.position.y);
  const bz = Math.floor(bot.entity.position.z);

  const isSpotFreeAndSupported = (tx, ty, tz, { checkHeadroom = false } = {}) => {
    if (tx === bx && tz === bz && (ty === by || ty === by + 1)) return false;
    const targetBlk = bot.blockAt(vec3(tx, ty, tz));
    const groundBlk = bot.blockAt(vec3(tx, ty - 1, tz));
    if (!targetBlk || !groundBlk) return false;
    if (!isReplaceableBlock(targetBlk)) return false;
    if (!isSafeSolidGround(groundBlk)) return false;
    if (checkHeadroom) {
      const aboveBlk = bot.blockAt(vec3(tx, ty + 1, tz));
      if (aboveBlk && !isReplaceableBlock(aboveBlk)) return false;
    }
    return { targetBlk, groundBlk, pos: [tx, ty, tz] };
  };

  const spots = [];
  for (const [dx, dz] of PLACE_OFFSETS_XZ) {
    if (Number.isFinite(maxRadius) && Math.hypot(dx, dz) > maxRadius) continue;
    for (const dy of [0, -1, 1]) {
      const tx = bx + dx;
      const ty = by + dy;
      const tz = bz + dz;
      const primary = isSpotFreeAndSupported(tx, ty, tz, { checkHeadroom: requireDouble });
      if (!primary) continue;
      if (!requireDouble) {
        spots.push(primary);
        continue;
      }
      // Beds require a second adjacent horizontal block (head of bed) with headroom above both halves.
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
        if (isSpotFreeAndSupported(tx + hx, ty, tz + hz, { checkHeadroom: true })) {
          spots.push({ ...primary, headDir: [hx, hz], headPos: [tx + hx, ty, tz + hz] });
          break;
        }
      }
    }
  }
  return spots;
}

export async function alignYawForBedHead(bot, headDir) {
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

export async function placeInventoryItemSafely(
  bot,
  item,
  { requireDouble = false, signal = null } = {},
) {
  if (!bot || !item || typeof bot.equip !== "function" || typeof bot.placeBlock !== "function") {
    return { ok: false, reason: "place_unavailable" };
  }
  if (signal?.aborted) return { ok: false, reason: "mc_goal_cancelled" };
  const spots = findSafePlacementSpots(bot, { requireDouble });
  if (spots.length === 0) return { ok: false, reason: "no_safe_placement_spot" };

  const placeWithOptionalYawPreservation = async (groundBlk, faceVec, preserveYaw) => {
    if (preserveYaw && typeof bot._placeBlockWithOptions === "function") {
      await bot._placeBlockWithOptions(groundBlk, faceVec, {
        swingArm: "right",
        forceLook: "ignore",
      });
      return;
    }
    await bot.placeBlock(groundBlk, faceVec);
  };

  const isNonAirReplaceableName = (name) =>
    Boolean(name && name !== "air" && name !== "cave_air" && name !== "void_air" && REPLACEABLE_BLOCKS.has(name));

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
        await placeWithOptionalYawPreservation(
          spot.groundBlk,
          vec3(0, 1, 0),
          Boolean(requireDouble && spot.headDir),
        );
      } catch (firstErr) {
        const targetName = normalizeCanonicalItemId(spot.targetBlk?.name);
        const headBlk =
          requireDouble && Array.isArray(spot.headPos) && typeof bot.blockAt === "function"
            ? bot.blockAt(vec3(...spot.headPos))
            : null;
        const headName = normalizeCanonicalItemId(headBlk?.name);
        const needClearTarget = isNonAirReplaceableName(targetName);
        const needClearHead = isNonAirReplaceableName(headName);
        if ((needClearTarget || needClearHead) && typeof bot.dig === "function") {
          if (needClearTarget) {
            await bot.dig(spot.targetBlk);
          }
          if (needClearHead && headBlk) {
            await bot.dig(headBlk);
          }
          await bot.equip(item, "hand");
          if (requireDouble && spot.headDir) {
            await alignYawForBedHead(bot, spot.headDir);
          }
          await placeWithOptionalYawPreservation(
            spot.groundBlk,
            vec3(0, 1, 0),
            Boolean(requireDouble && spot.headDir),
          );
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

export function getCropBlockAge(block) {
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
  if (block.properties?.age !== undefined && Number.isFinite(Number(block.properties.age))) {
    return Number(block.properties.age);
  }
  if (typeof block.metadata === "number" && Number.isFinite(block.metadata)) {
    return block.metadata;
  }
  return -1;
}
