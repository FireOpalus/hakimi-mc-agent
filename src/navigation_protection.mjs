import vec3 from "vec3";
import { normalizeCanonicalItemId } from "./protocol.mjs";
import { extractCanonicalItemName, getInventoryItems } from "./survival.mjs";

export const MOVEMENT_PROFILES = Object.freeze({
  COMBAT_NODIG: "combat_nodig",
  CRUISE_WALK: "cruise_walk",
  NATURAL_TRAVERSE: "natural_traverse",
  ESCAPE_ROCK: "escape_rock",
});

export const NATURAL_FOLIAGE_BLOCKS = new Set([
  "vine",
  "glow_lichen",
  "short_grass",
  "grass",
  "tall_grass",
  "fern",
  "large_fern",
  "bush",
  "dead_bush",
  "snow",
  "snow_block",
  "leaf_litter",
  "pink_petals",
  "wildflowers",
  "hanging_roots",
  "moss_carpet",
  "azalea",
  "flowering_azalea",
]);

export const NATURAL_SOFT_TERRAIN_BLOCKS = new Set([
  "dirt",
  "grass_block",
  "coarse_dirt",
  "podzol",
  "rooted_dirt",
  "mud",
  "muddy_mangrove_roots",
  "sand",
  "red_sand",
  "gravel",
  "clay",
  "mycelium",
  "moss_block",
  "soul_sand",
  "soul_soil",
]);

// Intentionally excludes cobblestone & cobbled_deepslate (commonly player-placed).
export const NATURAL_ROCK_TERRAIN_BLOCKS = new Set([
  "stone",
  "deepslate",
  "granite",
  "diorite",
  "andesite",
  "tuff",
  "calcite",
  "dripstone_block",
  "sandstone",
  "red_sandstone",
  "netherrack",
  "basalt",
  "blackstone",
  "end_stone",
]);

// Pure natural scaffold blocks (never trigger player-build 3x3x3 aura and never burn crafting planks).
export const NATURAL_SCAFFOLD_BLOCKS = new Set([
  "dirt",
  "coarse_dirt",
  "granite",
  "diorite",
  "andesite",
  "tuff",
  "sandstone",
  "netherrack",
]);

export const FALLBACK_SCAFFOLD_BLOCKS = new Set(["cobblestone", "cobbled_deepslate"]);

export const SAFE_SCAFFOLD_BLOCKS = new Set([
  ...NATURAL_SCAFFOLD_BLOCKS,
  ...FALLBACK_SCAFFOLD_BLOCKS,
]);

export const HAZARD_AVOID_BLOCKS = new Set([
  "lava",
  "flowing_lava",
  "fire",
  "soul_fire",
  "campfire",
  "soul_campfire",
  "magma_block",
  "cactus",
  "sweet_berry_bush",
  "wither_rose",
  "powder_snow",
  "cobweb",
  "web",
  "pointed_dripstone",
]);

const PLAYER_BUILD_EXACT_BLOCKS = new Set([
  "chest",
  "trapped_chest",
  "ender_chest",
  "barrel",
  "shulker_box",
  "crafting_table",
  "furnace",
  "blast_furnace",
  "smoker",
  "anvil",
  "chipped_anvil",
  "damaged_anvil",
  "enchanting_table",
  "brewing_stand",
  "beacon",
  "respawn_anchor",
  "lodestone",
  "bell",
  "lectern",
  "composter",
  "smithing_table",
  "fletching_table",
  "cartography_table",
  "grindstone",
  "loom",
  "stonecutter",
  "jukebox",
  "note_block",
  "bookshelf",
  "chiseled_bookshelf",
  "farmland",
  "cobblestone",
  "mossy_cobblestone",
  "cobbled_deepslate",
  "glass",
  "tinted_glass",
  "glass_pane",
  "torch",
  "wall_torch",
  "soul_torch",
  "soul_wall_torch",
  "lantern",
  "soul_lantern",
  "glowstone",
  "sea_lantern",
  "redstone_lamp",
  "ladder",
  "scaffolding",
  "iron_bars",
  "chain",
  "rail",
  "powered_rail",
  "detector_rail",
  "activator_rail",
  "hopper",
  "dropper",
  "dispenser",
  "observer",
  "piston",
  "sticky_piston",
  "redstone_wire",
  "repeater",
  "comparator",
  "lever",
  "hay_block",
  "target",
  "cake",
  "flower_pot",
  "spawner",
  "wheat",
  "carrots",
  "potatoes",
  "beetroots",
  "nether_wart",
  "melon_stem",
  "pumpkin_stem",
  "attached_melon_stem",
  "attached_pumpkin_stem",
  "torchflower_crop",
  "pitcher_crop",
]);

const PLAYER_BUILD_SUFFIXES = [
  "_planks",
  "_bed",
  "_door",
  "_trapdoor",
  "_fence",
  "_fence_gate",
  "_stairs",
  "_slab",
  "_wall",
  "_bricks",
  "_brick",
  "_glass",
  "_glass_pane",
  "_wool",
  "_carpet",
  "_concrete",
  "_concrete_powder",
  "_glazed_terracotta",
  "_banner",
  "_sign",
  "_hanging_sign",
  "_button",
  "_pressure_plate",
  "_shulker_box",
  "_candle",
  "_copper_bulb",
  "_copper_grate",
];

const PLAYER_BUILD_PREFIXES = ["polished_", "cut_", "chiseled_", "smooth_", "stripped_"];

const PICKAXE_ITEM_NAMES = new Set([
  "wooden_pickaxe",
  "golden_pickaxe",
  "stone_pickaxe",
  "iron_pickaxe",
  "diamond_pickaxe",
  "netherite_pickaxe",
]);

const CONTROL_KEYS = ["forward", "back", "left", "right", "jump", "sprint", "sneak"];

export function isNaturalFoliageBlock(name) {
  const clean = normalizeCanonicalItemId(name);
  if (!clean) return false;
  return clean.endsWith("_leaves") || NATURAL_FOLIAGE_BLOCKS.has(clean);
}

export function isNaturalSoftBlock(name) {
  const clean = normalizeCanonicalItemId(name);
  if (!clean) return false;
  return isNaturalFoliageBlock(clean) || NATURAL_SOFT_TERRAIN_BLOCKS.has(clean);
}

export function isNaturalRockBlock(name) {
  const clean = normalizeCanonicalItemId(name);
  if (!clean) return false;
  return NATURAL_ROCK_TERRAIN_BLOCKS.has(clean);
}

function normalizePositionKey(pos) {
  if (!pos) return "";
  if (typeof pos === "string") return pos;
  if (Array.isArray(pos) && pos.length >= 3) {
    const x = Math.floor(Number(pos[0]));
    const y = Math.floor(Number(pos[1]));
    const z = Math.floor(Number(pos[2]));
    return Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)
      ? `${x},${y},${z}`
      : "";
  }
  if (typeof pos === "object") {
    const x = Math.floor(Number(pos.x));
    const y = Math.floor(Number(pos.y));
    const z = Math.floor(Number(pos.z));
    return Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)
      ? `${x},${y},${z}`
      : "";
  }
  return "";
}

export function isPlayerBuildSignatureBlock(name, posOrOpts = null, ignorePositions = null) {
  let pos = posOrOpts;
  let ignoreSet = ignorePositions;
  if (
    posOrOpts &&
    typeof posOrOpts === "object" &&
    !Array.isArray(posOrOpts) &&
    ("ignorePositions" in posOrOpts || "pos" in posOrOpts)
  ) {
    pos = posOrOpts.pos ?? null;
    ignoreSet = posOrOpts.ignorePositions ?? ignorePositions;
  }
  if (ignoreSet && typeof ignoreSet.has === "function" && pos) {
    const key = normalizePositionKey(pos);
    if (key && ignoreSet.has(key)) {
      return false;
    }
  }
  const clean = normalizeCanonicalItemId(name);
  if (!clean) return false;
  if (PLAYER_BUILD_EXACT_BLOCKS.has(clean)) return true;
  for (const suffix of PLAYER_BUILD_SUFFIXES) {
    if (clean.endsWith(suffix)) return true;
  }
  for (const prefix of PLAYER_BUILD_PREFIXES) {
    if (clean.startsWith(prefix)) return true;
  }
  return false;
}

export function hasPickaxeInInventory(bot) {
  if (!bot) return false;
  const held = extractCanonicalItemName(bot.heldItem);
  if (PICKAXE_ITEM_NAMES.has(held)) return true;
  for (const it of getInventoryItems(bot)) {
    if (PICKAXE_ITEM_NAMES.has(extractCanonicalItemName(it))) {
      return true;
    }
  }
  return false;
}

/**
 * Returns true if any block in the neighborhood around `pos` (excluding `pos` itself)
 * matches a player-built / base / farm signature block. Protects even dirt/grass/stone
 * blocks that form walls, roofs, or borders of a player's build, while optionally
 * ignoring the bot's own auto-placed torches/scaffolds via `ignorePositions`.
 */
export function isNearPlayerStructure(bot, pos, cacheOrOpts = null, extraOpts = null) {
  if (!bot || typeof bot.blockAt !== "function" || !pos) return false;
  const bx = Math.floor(pos.x ?? pos[0] ?? 0);
  const by = Math.floor(pos.y ?? pos[1] ?? 0);
  const bz = Math.floor(pos.z ?? pos[2] ?? 0);
  if (!Number.isFinite(bx) || !Number.isFinite(by) || !Number.isFinite(bz)) return false;

  let cache = null;
  let ignorePositions = null;
  let radius = 1;
  if (cacheOrOpts instanceof Map) {
    cache = cacheOrOpts;
  } else if (cacheOrOpts && typeof cacheOrOpts === "object") {
    cache = cacheOrOpts.cache instanceof Map ? cacheOrOpts.cache : null;
    ignorePositions = cacheOrOpts.ignorePositions ?? null;
    if (Number.isInteger(cacheOrOpts.radius) && cacheOrOpts.radius >= 1) {
      radius = Math.min(3, cacheOrOpts.radius);
    }
  }
  if (extraOpts && typeof extraOpts === "object") {
    if (extraOpts.cache instanceof Map) cache = extraOpts.cache;
    if (extraOpts.ignorePositions !== undefined) ignorePositions = extraOpts.ignorePositions;
    if (Number.isInteger(extraOpts.radius) && extraOpts.radius >= 1) {
      radius = Math.min(3, extraOpts.radius);
    }
  }

  const key = `${bx},${by},${bz}`;
  if (cache && cache.has(key)) {
    return cache.get(key);
  }

  let near = false;
  outer: for (let dx = -radius; dx <= radius; dx += 1) {
    for (let dy = -radius; dy <= radius; dy += 1) {
      for (let dz = -radius; dz <= radius; dz += 1) {
        if (dx === 0 && dy === 0 && dz === 0) continue;
        const nx = bx + dx;
        const ny = by + dy;
        const nz = bz + dz;
        if (
          ignorePositions &&
          typeof ignorePositions.has === "function" &&
          ignorePositions.has(`${nx},${ny},${nz}`)
        ) {
          continue;
        }
        try {
          const blk = bot.blockAt(vec3(nx, ny, nz), false);
          if (blk && isPlayerBuildSignatureBlock(blk.name, [nx, ny, nz], ignorePositions)) {
            near = true;
            break outer;
          }
        } catch {
          // Ignore unloaded chunk / partial mock lookup errors
        }
      }
    }
  }

  if (cache) {
    cache.set(key, near);
  }
  return near;
}

/**
 * Anti-grief guard for gathering, shelter digging, and livestock hunting:
 * returns true if `pos` itself is a player-build signature block (unless listed
 * in `ignorePositions`) OR if any block within `radius` is part of a player build.
 */
export function isProtectedFromModification(
  bot,
  pos,
  { ignorePositions = null, cache = null, radius = 1, checkSelf = true, allowSelfBlock = false } = {},
) {
  if (!bot || typeof bot.blockAt !== "function" || !pos) return false;
  const bx = Math.floor(pos.x ?? pos[0] ?? 0);
  const by = Math.floor(pos.y ?? pos[1] ?? 0);
  const bz = Math.floor(pos.z ?? pos[2] ?? 0);
  if (!Number.isFinite(bx) || !Number.isFinite(by) || !Number.isFinite(bz)) return false;

  const selfKey = `${bx},${by},${bz}`;
  const isOwnPlaced =
    Boolean(ignorePositions && typeof ignorePositions.has === "function" && ignorePositions.has(selfKey));

  if (checkSelf && !allowSelfBlock && !isOwnPlaced) {
    try {
      const selfBlk = bot.blockAt(vec3(bx, by, bz), false);
      if (selfBlk && isPlayerBuildSignatureBlock(selfBlk.name, [bx, by, bz], ignorePositions)) {
        return true;
      }
    } catch {
      // Ignore unloaded chunk / partial mock lookup errors
    }
  }

  return isNearPlayerStructure(bot, [bx, by, bz], cache, { ignorePositions, radius });
}

export function clearBotControlStates(bot) {
  if (!bot) return;
  try {
    if (typeof bot.clearControlStates === "function") {
      bot.clearControlStates();
    }
  } catch {
    // Ignore control clear errors
  }
  if (typeof bot.setControlState === "function") {
    for (const ctrl of CONTROL_KEYS) {
      try {
        bot.setControlState(ctrl, false);
      } catch {
        // Ignore individual control reset errors
      }
    }
  }
  try {
    bot.setSprinting?.(false);
  } catch {
    // Ignore sprint reset errors
  }
}

export const HARVESTABLE_CROP_BLOCKS = new Set([
  "wheat",
  "carrots",
  "potatoes",
  "beetroots",
  "nether_wart",
]);

const CROP_BENIGN_FARM_NEIGHBORS = new Set([
  ...HARVESTABLE_CROP_BLOCKS,
  "farmland",
  "hay_block",
  "composter",
  "soul_sand",
  "water",
  "flowing_water",
  "melon_stem",
  "pumpkin_stem",
  "attached_melon_stem",
  "attached_pumpkin_stem",
]);

// Check the target crop, not the soil below. Both farm and gather use this
// filter before walking and again just before modifying a crop.
export function isProtectedFarmSite(bot, coords, ownPlacedPositions = null) {
  if (typeof bot.blockAt !== "function") return true;
  const bx = Math.floor(Array.isArray(coords) ? coords[0] : (coords.x ?? 0));
  const by = Math.floor(Array.isArray(coords) ? coords[1] : (coords.y ?? 0));
  const bz = Math.floor(Array.isArray(coords) ? coords[2] : (coords.z ?? 0));
  if (![bx, by, bz].every(Number.isFinite)) return true;
  for (let dx = -1; dx <= 1; dx += 1) {
    for (let dy = -1; dy <= 1; dy += 1) {
      for (let dz = -1; dz <= 1; dz += 1) {
        if (dx === 0 && dy === 0 && dz === 0) continue;
        const nx = bx + dx;
        const ny = by + dy;
        const nz = bz + dz;
        if (ownPlacedPositions?.has?.(`${nx},${ny},${nz}`)) continue;
        try {
          const nb = bot.blockAt(vec3(nx, ny, nz), false);
          const nbName = normalizeCanonicalItemId(nb?.name);
          if (!nbName || CROP_BENIGN_FARM_NEIGHBORS.has(nbName)) continue;
          if (isPlayerBuildSignatureBlock(nbName, [nx, ny, nz], ownPlacedPositions)) {
            return true;
          }
        } catch {
          return true;
        }
      }
    }
  }
  // Interior rows can be several blocks from the nearest fence. Treat an
  // opposing pair of built boundaries as an enclosure, even with an open gate.
  const boundary = (dx, dz) => {
    for (let r = 2; r <= 8; r++) {
      const x = bx + r * dx, z = bz + r * dz;
      if (ownPlacedPositions?.has?.(`${x},${by},${z}`)) continue;
      try {
        const name = bot.blockAt(vec3(x, by, z), false)?.name;
        if (name && /_(fence|fence_gate|wall)$/.test(name)) return true;
      } catch {
        return true;
      }
    }
    return false;
  };
  return (boundary(1, 0) && boundary(-1, 0)) || (boundary(0, 1) && boundary(0, -1));
}
