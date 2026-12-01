import vec3 from "vec3";
import pathfinderPkg from "mineflayer-pathfinder";
import { normalizeCanonicalItemId } from "./protocol.mjs";
import { extractCanonicalItemName, getInventoryItems } from "./survival.mjs";

const { Movements } = pathfinderPkg;

/**
 * Navigation profiles inspired by Baritone / Mindcraft / Voyager:
 * - combat_nodig:      pure physical flee/combat (zero digging, zero placing)
 * - cruise_walk:       default zero-terrain-change navigation (walk/sprint/parkour/open gates)
 * - natural_traverse:  default-deny 3D A* allowing ONLY pure natural soft terrain & foliage
 *                      at high cost (digCost=4, placeCost=5) with a 1-block player-build aura
 * - escape_rock:       bounded cave/pit escalation adding raw natural rock ONLY when carrying
 *                      a valid pickaxe, still enforcing the player-build aura and no-flow rules
 */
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

const ROCK_STEP_SCAFFOLD_BLOCKS = new Set([
  ...SAFE_SCAFFOLD_BLOCKS,
  "stone",
  "deepslate",
]);

function collectScaffoldItemIds(bot, { allowRockStep = false } = {}) {
  const ids = [];
  const itemsByName = bot?.registry?.itemsByName;
  if (!itemsByName) return ids;
  const hasNaturalInInv = getInventoryItems(bot).some((it) =>
    NATURAL_SCAFFOLD_BLOCKS.has(extractCanonicalItemName(it)),
  );
  // Prefer pure natural blocks exclusively whenever carried, because mineflayer-pathfinder's
  // getScaffoldingItem() scans inventory slots in order and would otherwise grab slot-0 cobblestone
  // ahead of dirt, planting player-build aura blocks inside the bot's own escape tunnel.
  // When `allowRockStep` is explicitly enabled for rock-pocket ore pickup, include stone/cobblestone
  // as fallback step-out blocks when natural blocks are absent.
  const fallbackSet = allowRockStep ? ROCK_STEP_SCAFFOLD_BLOCKS : SAFE_SCAFFOLD_BLOCKS;
  const allowedSet = hasNaturalInInv ? NATURAL_SCAFFOLD_BLOCKS : fallbackSet;
  const seen = new Set();
  for (const name of allowedSet) {
    const def = itemsByName[name];
    if (def && typeof def.id === "number" && !seen.has(def.id)) {
      seen.add(def.id);
      ids.push(def.id);
    }
  }
  return ids;
}

const NON_SOLID_PLACE_ITEMS = new Set(["torch", "soul_torch", "redstone_torch"]);

// Java Edition EntityDimensions.scalable(0.6f, 1.8f) has float32 half-width 0.30000001192092896,
// strictly larger than JS float64 0.3 by 1.19e-8; without this margin Paper 26.1.2 rubberbands
// any wall contact via silent S->C position teleports.
export const PAPER_SAFE_PLAYER_HALF_WIDTH = 0.3005;

export function applyPaperPhysicsMargin(bot) {
  if (!bot?.physics || typeof bot.physics !== "object") return false;
  const cur = Number(bot.physics.playerHalfWidth);
  if (!Number.isFinite(cur) || cur < PAPER_SAFE_PLAYER_HALF_WIDTH) {
    bot.physics.playerHalfWidth = PAPER_SAFE_PLAYER_HALF_WIDTH;
    return true;
  }
  return false;
}

/**
 * Guard upward underfoot `placeBlock(refBlock, (0, 1, 0))` calls (mineflayer-pathfinder 1x1 towering
 * and pit-escape pillaring) against Paper/Vanilla entity-hitbox rejection.
 * Only triggers when placing strictly beneath the bot's feet (`dx <= 0.55 && dz <= 0.55` and
 * `refY < footY` with `footY` overlapping `[ty, ty + 1.0)`), never on horizontal adjacent blocks.
 * Wraps the jump control in `try/finally` so `jump` is ALWAYS released on success or error.
 */
export function installPillarPlaceGuard(bot, { maxWaitMs = 700, pollIntervalMs = 25 } = {}) {
  if (!bot || typeof bot.placeBlock !== "function" || bot._hakimiPillarGuardInstalled) {
    return bot;
  }
  const rawPlaceBlock = bot.placeBlock.bind(bot);
  bot._hakimiPillarGuardInstalled = true;
  bot.placeBlock = async function guardedPlaceBlock(refBlock, faceVec, ...rest) {
    const isUpwardFace =
      faceVec &&
      Math.round(Number(faceVec.x ?? 0)) === 0 &&
      Math.round(Number(faceVec.y ?? 0)) === 1 &&
      Math.round(Number(faceVec.z ?? 0)) === 0;
    const heldName = extractCanonicalItemName(bot.heldItem);
    const refPos = refBlock?.position;
    const entityPos = bot.entity?.position;
    let shouldGuardPillar = false;
    let tx = 0;
    let ty = 0;
    let tz = 0;

    if (isUpwardFace && !NON_SOLID_PLACE_ITEMS.has(heldName) && refPos && entityPos) {
      tx = Math.floor(refPos.x);
      const refY = Math.floor(refPos.y);
      ty = refY + 1;
      tz = Math.floor(refPos.z);
      const dx = Math.abs(entityPos.x - (tx + 0.5));
      const dz = Math.abs(entityPos.z - (tz + 0.5));
      const footY = Number(entityPos.y);
      const strictlyUnderfoot = dx <= 0.55 && dz <= 0.55 && refY < footY && footY >= ty && footY < ty + 1.0;
      if (strictlyUnderfoot) {
        shouldGuardPillar = true;
      }
    }

    let didJump = false;
    try {
      if (shouldGuardPillar) {
        didJump = true;
        try {
          bot.setControlState?.("jump", true);
        } catch {
          // Ignore jump control errors
        }
        const cleared = await new Promise((resolve) => {
          let settled = false;
          let timer = null;
          let poll = null;
          const done = (ok) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            if (poll) clearInterval(poll);
            bot.removeListener?.("physicsTick", check);
            resolve(ok);
          };
          const check = () => {
            const p = bot.entity?.position;
            if (!p) {
              done(false);
              return;
            }
            const stillHoriz =
              Math.abs(p.x - (tx + 0.5)) <= 0.55 && Math.abs(p.z - (tz + 0.5)) <= 0.55;
            if (!stillHoriz || p.y >= ty + 1.0 || p.y < ty - 0.5) {
              done(true);
            }
          };
          bot.on?.("physicsTick", check);
          if (pollIntervalMs > 0) {
            poll = setInterval(check, pollIntervalMs);
          }
          timer = setTimeout(() => done(false), Math.max(50, maxWaitMs));
          check();
        });
        if (!cleared) {
          throw new Error("pillar_jump_blocked");
        }
      }
      return await rawPlaceBlock(refBlock, faceVec, ...rest);
    } finally {
      if (didJump) {
        try {
          bot.setControlState?.("jump", false);
        } catch {
          // Ignore jump release errors
        }
      }
    }
  };
  return bot;
}

// High liquidCost on dry land prevents A* from taking river/pond shortcuts;
// when already submerged, a moderate penalty still strongly pulls toward dry shore
// without turning in-water escape into an unfocused BFS timeout.
export const DRY_LAND_LIQUID_COST = 20;
export const IN_WATER_LIQUID_COST = 6;

const LIQUID_WATER_NAMES = new Set(["water", "flowing_water", "bubble_column"]);

export function isBotCurrentlyInWater(bot) {
  if (!bot) return false;
  const p = bot.entity?.position;
  if (p && typeof bot.blockAt === "function") {
    try {
      const bx = Math.floor(p.x ?? 0);
      const by = Math.floor(p.y ?? 0);
      const bz = Math.floor(p.z ?? 0);
      const feet = bot.blockAt(vec3(bx, by, bz));
      const feetName = normalizeCanonicalItemId(feet?.name);
      if (LIQUID_WATER_NAMES.has(feetName)) return true;
      const below = bot.blockAt(vec3(bx, by - 1, bz));
      const belowName = normalizeCanonicalItemId(below?.name);
      if (
        feet &&
        (feetName === "air" || feetName === "cave_air" || feetName === "void_air" || feet.boundingBox === "empty") &&
        below &&
        below.boundingBox !== "empty" &&
        belowName &&
        !LIQUID_WATER_NAMES.has(belowName) &&
        belowName !== "air"
      ) {
        return false;
      }
    } catch {
      // Ignore partial mock lookup errors
    }
  }
  return Boolean(bot.entity?.isInWater);
}

function resolveProfileSpec(bot, profileName, opts = {}) {
  const health =
    typeof opts.health === "number" && Number.isFinite(opts.health)
      ? opts.health
      : typeof bot?.health === "number" && Number.isFinite(bot.health)
        ? bot.health
        : null;
  const requestedDrop =
    typeof opts.maxDropDown === "number" && Number.isFinite(opts.maxDropDown)
      ? Math.max(3, Math.min(4, Math.floor(opts.maxDropDown)))
      : null;
  const requestedThinkMs =
    typeof opts.thinkTimeout === "number" && Number.isFinite(opts.thinkTimeout)
      ? Math.max(200, Math.min(5_000, Math.floor(opts.thinkTimeout)))
      : null;
  const requestedSearchRadius =
    typeof opts.searchRadius === "number" && Number.isFinite(opts.searchRadius)
      ? Math.max(8, Math.min(96, Math.floor(opts.searchRadius)))
      : null;
  const requestedLiquidCost =
    typeof opts.liquidCost === "number" && Number.isFinite(opts.liquidCost)
      ? Math.max(1, Math.min(64, Math.floor(opts.liquidCost)))
      : null;
  const inWater = typeof opts.inWater === "boolean" ? opts.inWater : isBotCurrentlyInWater(bot);
  const effectiveLiquidCost =
    requestedLiquidCost ?? (inWater ? IN_WATER_LIQUID_COST : DRY_LAND_LIQUID_COST);
  const allowRockStep =
    Boolean(opts.allowRockStep) && profileName !== MOVEMENT_PROFILES.COMBAT_NODIG;

  if (profileName === MOVEMENT_PROFILES.COMBAT_NODIG) {
    return {
      profile: MOVEMENT_PROFILES.COMBAT_NODIG,
      canDig: false,
      allowRockDig: false,
      allowRockStep: false,
      allowScaffold: false,
      digCost: 8,
      placeCost: 6,
      liquidCost: effectiveLiquidCost,
      entityCost: 2,
      maxDropDown: 3,
      canOpenDoors: false,
      allowParkour: true,
      allowSprinting: true,
      thinkTimeout: requestedThinkMs ?? 1_200,
      searchRadius: requestedSearchRadius ?? 32,
    };
  }

  if (profileName === MOVEMENT_PROFILES.NATURAL_TRAVERSE) {
    const safeDrop = requestedDrop ?? (health === null || health >= 8 ? 4 : 3);
    const canRockStep = allowRockStep && hasPickaxeInInventory(bot);
    return {
      profile: MOVEMENT_PROFILES.NATURAL_TRAVERSE,
      canDig: true,
      allowRockDig: canRockStep,
      allowRockStep,
      allowScaffold: opts.allowStepScaffold !== false,
      digCost: 4,
      placeCost: 5,
      liquidCost: effectiveLiquidCost,
      entityCost: 2,
      maxDropDown: safeDrop,
      canOpenDoors: true,
      allowParkour: true,
      allowSprinting: true,
      thinkTimeout: requestedThinkMs ?? 2_200,
      searchRadius: requestedSearchRadius ?? 48,
    };
  }

  if (profileName === MOVEMENT_PROFILES.ESCAPE_ROCK) {
    const safeDrop = requestedDrop ?? (health === null || health >= 8 ? 4 : 3);
    const canRock = hasPickaxeInInventory(bot);
    return {
      profile: MOVEMENT_PROFILES.ESCAPE_ROCK,
      canDig: true,
      allowRockDig: canRock,
      allowRockStep,
      allowScaffold: opts.allowStepScaffold !== false,
      digCost: 5,
      placeCost: 5,
      liquidCost: effectiveLiquidCost,
      entityCost: 2,
      maxDropDown: safeDrop,
      canOpenDoors: true,
      allowParkour: true,
      allowSprinting: true,
      thinkTimeout: requestedThinkMs ?? 2_500,
      searchRadius: requestedSearchRadius ?? 40,
    };
  }

  // Default: cruise_walk (backward compatible with applySafeMovements(bot))
  const allowDig = Boolean(opts.allowDig) || allowRockStep;
  const allowScaffold = Boolean(opts.allowStepScaffold) || allowRockStep;
  return {
    profile: MOVEMENT_PROFILES.CRUISE_WALK,
    canDig: allowDig,
    allowRockDig: allowRockStep && hasPickaxeInInventory(bot),
    allowRockStep,
    allowScaffold,
    digCost: 4,
    placeCost: 5,
    liquidCost: effectiveLiquidCost,
    entityCost: 2,
    maxDropDown: requestedDrop ?? 3,
    canOpenDoors: true,
    allowParkour: true,
    allowSprinting: true,
    thinkTimeout: requestedThinkMs ?? 1_500,
    searchRadius: requestedSearchRadius ?? 48,
  };
}

/**
 * Build a `mineflayer-pathfinder` Movements instance for the requested profile.
 * Enforces strict Default-Deny block breaking + 1-block player-build aura so A*
 * can solve arbitrary natural terrain while remaining zero-griefing near bases.
 */
export function createMovementProfile(
  bot,
  profileName = MOVEMENT_PROFILES.CRUISE_WALK,
  opts = {},
) {
  if (!bot) return null;
  const spec = resolveProfileSpec(bot, profileName, opts);
  const scaffoldIds = spec.allowScaffold
    ? collectScaffoldItemIds(bot, { allowRockStep: spec.allowRockStep })
    : [];
  const ignorePositions = opts.ignorePositions ?? null;
  const auraCache = new Map();
  const rockAnchorRaw = opts.rockStepAnchor || bot.entity?.position || null;
  const rockAnchor = rockAnchorRaw
    ? {
        x: Number(rockAnchorRaw.x ?? rockAnchorRaw[0] ?? 0),
        y: Number(rockAnchorRaw.y ?? rockAnchorRaw[1] ?? 0),
        z: Number(rockAnchorRaw.z ?? rockAnchorRaw[2] ?? 0),
      }
    : null;
  const rockStepMaxDist =
    typeof opts.rockStepMaxDist === "number" && Number.isFinite(opts.rockStepMaxDist)
      ? Math.max(1.5, Math.min(5, opts.rockStepMaxDist))
      : 3.5;

  const auraExclusionBreak = (block) => {
    if (!block?.position) return 0;
    if (isNearPlayerStructure(bot, block.position, auraCache, { ignorePositions })) {
      return 100;
    }
    // Under allowRockStep (outside full escape_rock), restrict raw-rock digging to a
    // tight 1-block pocket step around the bot/anchor so A* never tunnels through cliffs.
    if (
      spec.allowRockStep &&
      spec.profile !== MOVEMENT_PROFILES.ESCAPE_ROCK &&
      isNaturalRockBlock(block.name) &&
      rockAnchor
    ) {
      const dist = Math.hypot(
        block.position.x + 0.5 - rockAnchor.x,
        block.position.y - rockAnchor.y,
        block.position.z + 0.5 - rockAnchor.z,
      );
      if (dist > rockStepMaxDist) {
        return 100;
      }
    }
    return 0;
  };

  const auraExclusionPlace = (block) => {
    if (!block?.position) return 0;
    if (isNearPlayerStructure(bot, block.position, auraCache, { ignorePositions })) {
      return 100;
    }
    if (
      spec.allowRockStep &&
      spec.profile !== MOVEMENT_PROFILES.ESCAPE_ROCK &&
      rockAnchor
    ) {
      const dist = Math.hypot(
        block.position.x + 0.5 - rockAnchor.x,
        block.position.y - rockAnchor.y,
        block.position.z + 0.5 - rockAnchor.z,
      );
      if (dist > rockStepMaxDist) {
        return 100;
      }
    }
    return 0;
  };

  if (bot.registry?.blocksByName) {
    try {
      const movements = new Movements(bot);
      movements.profileName = spec.profile;
      movements.canDig = spec.canDig;
      movements.allowRockStep = spec.allowRockStep;
      movements.digCost = spec.digCost;
      movements.placeCost = spec.placeCost;
      movements.liquidCost = spec.liquidCost;
      movements.entityCost = spec.entityCost;
      movements.dontCreateFlow = true;
      movements.dontMineUnderFallingBlock = true;
      movements.allow1by1towers = spec.allowScaffold;
      movements.canPlaceOn = Boolean(spec.canDig || spec.allowScaffold);
      if ("allowSprinting" in movements) movements.allowSprinting = spec.allowSprinting;
      if ("allowParkour" in movements) movements.allowParkour = spec.allowParkour;
      if ("maxDropDown" in movements) movements.maxDropDown = spec.maxDropDown;
      if ("canOpenDoors" in movements) movements.canOpenDoors = spec.canOpenDoors;

      // Default-Deny break whitelist: forbid EVERY block except pure natural terrain
      if (spec.canDig && Array.isArray(bot.registry.blocksArray)) {
        movements.blocksCantBreak = new Set();
        for (const blk of bot.registry.blocksArray) {
          if (!blk || typeof blk.id !== "number") continue;
          const allowedSoft = isNaturalSoftBlock(blk.name);
          const allowedRock = spec.allowRockDig && isNaturalRockBlock(blk.name);
          if (!blk.diggable || (!allowedSoft && !allowedRock)) {
            movements.blocksCantBreak.add(blk.id);
          }
        }
        if (Array.isArray(movements.exclusionAreasBreak)) {
          movements.exclusionAreasBreak.push(auraExclusionBreak);
        }
      }
      if (spec.allowRockStep && Array.isArray(movements.exclusionAreasPlace)) {
        movements.exclusionAreasPlace.push(auraExclusionPlace);
      }

      // Avoid all environmental hazard blocks
      if (movements.blocksToAvoid instanceof Set) {
        for (const hazardName of HAZARD_AVOID_BLOCKS) {
          const def = bot.registry.blocksByName[hazardName];
          if (def && typeof def.id === "number") {
            movements.blocksToAvoid.add(def.id);
          }
        }
      }

      if (Array.isArray(movements.scafoldingBlocks)) {
        movements.scafoldingBlocks = spec.allowScaffold ? scaffoldIds : [];
      }
      movements.thinkTimeout = spec.thinkTimeout;
      movements.searchRadius = spec.searchRadius;

      return movements;
    } catch {
      // Fall through to lightweight safe movements object on partial test registries
    }
  }

  return {
    profileName: spec.profile,
    canDig: spec.canDig,
    allowRockDig: spec.allowRockDig,
    allowRockStep: spec.allowRockStep,
    digCost: spec.digCost,
    placeCost: spec.placeCost,
    liquidCost: spec.liquidCost,
    entityCost: spec.entityCost,
    dontCreateFlow: true,
    dontMineUnderFallingBlock: true,
    allow1by1towers: spec.allowScaffold,
    canPlaceOn: Boolean(spec.canDig || spec.allowScaffold),
    allowSprinting: spec.allowSprinting,
    allowParkour: spec.allowParkour,
    maxDropDown: spec.maxDropDown,
    canOpenDoors: spec.canOpenDoors,
    thinkTimeout: spec.thinkTimeout,
    searchRadius: spec.searchRadius,
    scafoldingBlocks: spec.allowScaffold
      ? scaffoldIds.length > 0
        ? scaffoldIds
        : spec.allowRockStep
          ? ["dirt", "cobblestone", "stone"]
          : ["dirt", "cobblestone"]
      : [],
    exclusionAreasBreak: spec.canDig ? [auraExclusionBreak] : [],
    exclusionAreasPlace: spec.allowRockStep ? [auraExclusionPlace] : [],
  };
}

export function applyMovementProfile(
  bot,
  profileName = MOVEMENT_PROFILES.CRUISE_WALK,
  opts = {},
) {
  if (!bot) return null;
  if (!bot.pathfinder && typeof bot.loadPlugin === "function" && bot.registry?.blocksByName) {
    bot.loadPlugin(pathfinderPkg.pathfinder);
  }
  if (bot.physics && typeof bot.physics === "object") {
    applyPaperPhysicsMargin(bot);
    if (typeof bot.placeBlock === "function") {
      installPillarPlaceGuard(bot);
    }
  }
  if (!bot.pathfinder || typeof bot.pathfinder.setMovements !== "function") return null;
  const movements = createMovementProfile(bot, profileName, opts);
  if (movements) {
    if (typeof movements.thinkTimeout === "number") {
      bot.pathfinder.thinkTimeout = movements.thinkTimeout;
    }
    if (typeof movements.searchRadius === "number") {
      bot.pathfinder.searchRadius = movements.searchRadius;
    }
    bot.pathfinder.setMovements(movements);
  }
  return movements;
}

function posTuple(pos) {
  if (!pos || typeof pos !== "object") return null;
  const x = Number(pos.x);
  const y = Number(pos.y);
  const z = Number(pos.z);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  return [x, y, z];
}

function dist3d(a, b) {
  if (!a || !b) return 0;
  return Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
}

function isAlreadyAtGoal(bot, goal) {
  const cur = bot?.entity?.position;
  if (!cur || typeof goal?.isEnd !== "function") return false;
  try {
    return Boolean(
      goal.isEnd({
        x: Math.floor(cur.x ?? 0),
        y: Math.floor(cur.y ?? 0),
        z: Math.floor(cur.z ?? 0),
      }),
    );
  } catch {
    return false;
  }
}

const NAV_EPOCHS = new WeakMap();

/**
 * Return the current monotonic navigation epoch for `bot`.
 * Used to guard asynchronous cleanup of an aborted goal from wiping out
 * a newer flee/defense goal installed after `advanceNavEpoch(bot)`.
 */
export function getNavEpoch(bot) {
  if (!bot || typeof bot !== "object") return 0;
  return NAV_EPOCHS.get(bot) ?? 0;
}

/**
 * Monotonically advance `bot`'s navigation epoch so any in-flight `navigateToGoal`
 * or `runSingleNavigation` cleanup sees a stale epoch and skips stopping pathfinder,
 * clearing controls, or resetting the movement profile.
 */
export function advanceNavEpoch(bot) {
  if (!bot || typeof bot !== "object") return 0;
  const next = (NAV_EPOCHS.get(bot) ?? 0) + 1;
  NAV_EPOCHS.set(bot, next);
  return next;
}

function stopPathfinderSafe(bot) {
  try {
    bot?.pathfinder?.stop?.();
  } catch {
    // Ignore stop errors
  }
  try {
    bot?.pathfinder?.setGoal?.(null);
  } catch {
    // Ignore setGoal clear errors
  }
}

function isBotActivelyModifyingTerrain(bot) {
  if (!bot) return false;
  try {
    if (bot.pathfinder?.isMining?.()) return true;
  } catch {
    // Ignore custom mock errors
  }
  try {
    if (bot.pathfinder?.isBuilding?.()) return true;
  } catch {
    // Ignore custom mock errors
  }
  return Boolean(bot.targetDigBlock);
}

function estimateGoalDistance(bot, goal) {
  const cur = bot?.entity?.position;
  if (!cur || !goal) return null;
  if (
    typeof goal.x === "number" &&
    Number.isFinite(goal.x) &&
    typeof goal.z === "number" &&
    Number.isFinite(goal.z)
  ) {
    const dx = goal.x - (cur.x ?? 0);
    const dz = goal.z - (cur.z ?? 0);
    const dy =
      typeof goal.y === "number" && Number.isFinite(goal.y) ? goal.y - (cur.y ?? 0) : 0;
    return Math.hypot(dx, dy, dz);
  }
  if (typeof goal.heuristic === "function") {
    try {
      const h = Number(
        goal.heuristic({
          x: Math.floor(cur.x ?? 0),
          y: Math.floor(cur.y ?? 0),
          z: Math.floor(cur.z ?? 0),
        }),
      );
      if (Number.isFinite(h) && h >= 0) return h;
    } catch {
      // Ignore heuristic errors
    }
  }
  return null;
}

/**
 * Single-profile navigation driver that replaces upstream `mineflayer-pathfinder/lib/goto.js`.
 * - Uses direct event-driven `setGoal(goal)` on live `mineflayer-pathfinder` bots
 *   (immune to `lib/goto.js:23` resolving silently on `noPath` with `path.length === 0`).
 * - Falls back seamlessly to `bot.pathfinder.goto(goal)` (with `path_update` `noPath`
 *   interception) on lightweight unit-test mocks that only mock `goto`.
 * - Guards goal/control cleanup behind `getNavEpoch(bot) === myEpoch` so an aborted
 *   goal never wipes out a newer flee/defense goal.
 */
export async function runSingleNavigation(
  bot,
  goal,
  {
    profile = MOVEMENT_PROFILES.CRUISE_WALK,
    profileOpts = {},
    signal = null,
    stuckCheckIntervalMs = 2_500,
    onStuckStrike = null,
    useEventDriver = null,
    maxResetThrash = 6,
    maxPartialStall = 8,
    navEpoch = null,
    nowFn = Date.now,
  } = {},
) {
  if (!bot?.pathfinder) {
    throw new Error("pathfinder_unavailable");
  }
  if (signal?.aborted) {
    return { ok: false, aborted: true, reason: "mc_goal_cancelled", movedBlocks: 0, profile };
  }

  const myEpoch = Number.isInteger(navEpoch) ? navEpoch : getNavEpoch(bot);
  const startPos = posTuple(bot.entity?.position);
  applyMovementProfile(bot, profile, profileOpts);

  const hasLiveEventDriver =
    useEventDriver === true ||
    (useEventDriver !== false &&
      typeof bot.pathfinder.getPathTo === "function" &&
      typeof bot.pathfinder.setGoal === "function" &&
      typeof bot.on === "function");

  if (!hasLiveEventDriver && typeof bot.pathfinder.goto !== "function") {
    throw new Error("pathfinder_unavailable");
  }

  let settled = false;
  let stuckTimer = null;
  let nudgeTimer = null;
  let lastPos = startPos;
  let lastPartialPos = startPos;
  let lastPartialProgressAtMs = nowFn();
  let stuckStrikes = 0;
  let unsticking = false;
  let resetThrashCount = 0;
  let partialStallCount = 0;
  let noPathDetected = false;
  let noPathReason = "";

  const computeMoved = () => {
    const endPos = posTuple(bot.entity?.position);
    return startPos && endPos ? dist3d(startPos, endPos) : 0;
  };

  let resolveRun;
  const runPromise = new Promise((resolve) => {
    resolveRun = resolve;
  });

  const finish = (result, { clearGoal = true } = {}) => {
    if (settled) return;
    settled = true;
    cleanup({ clearGoal });
    resolveRun({
      movedBlocks: computeMoved(),
      profile,
      ...result,
    });
  };

  const triggerMicroNudge = () => {
    if (getNavEpoch(bot) !== myEpoch) return;
    try {
      bot.setControlState?.("jump", true);
      if (nudgeTimer) clearTimeout(nudgeTimer);
      nudgeTimer = setTimeout(() => {
        nudgeTimer = null;
        if (getNavEpoch(bot) !== myEpoch) return;
        try {
          bot.setControlState?.("jump", false);
        } catch {
          // Ignore jump release errors
        }
      }, 220);
      if (typeof nudgeTimer.unref === "function") nudgeTimer.unref();
    } catch {
      // Ignore micro-nudge errors
    }
  };

  const onAbort = () => {
    finish({ ok: false, aborted: true, reason: "mc_goal_cancelled" });
  };

  const onGoalReached = () => {
    finish({ ok: true, reason: "goal_reached" }, { clearGoal: false });
  };

  const onPathStop = () => {
    if (signal?.aborted) {
      finish({ ok: false, aborted: true, reason: "mc_goal_cancelled" }, { clearGoal: false });
    } else {
      finish({ ok: false, reason: "path_stopped" }, { clearGoal: false });
    }
  };

  const onGoalUpdated = (newGoal) => {
    if (newGoal !== goal) {
      finish(
        {
          ok: false,
          aborted: Boolean(signal?.aborted),
          reason: signal?.aborted ? "mc_goal_cancelled" : "goal_changed",
        },
        { clearGoal: false },
      );
    }
  };

  const onPathReset = (reason) => {
    if (settled) return;
    const r = String(reason || "");
    if (r === "dig_error" || r === "place_error" || r === "no_scaffolding_blocks") {
      resetThrashCount += 1;
      if (resetThrashCount >= maxResetThrash) {
        finish({ ok: false, reason: "path_thrashing" });
      }
    }
  };

  const onPathUpdate = (results) => {
    if (settled || !results || typeof results !== "object") return;
    const status = String(results.status || "");
    const len = Array.isArray(results.path) ? results.path.length : -1;

    if (status === "noPath" || status === "timeout") {
      if (isAlreadyAtGoal(bot, goal)) {
        if (hasLiveEventDriver) {
          finish({ ok: true, reason: "goal_reached" });
        }
        return;
      }
      const errReason = status === "timeout" ? "path_timeout" : "no_path";
      noPathDetected = true;
      noPathReason = errReason;
      if (hasLiveEventDriver) {
        finish({ ok: false, reason: errReason });
      }
      return;
    }

    if (status === "success" && len === 0 && hasLiveEventDriver && isAlreadyAtGoal(bot, goal)) {
      finish({ ok: true, reason: "goal_reached" });
      return;
    }

    if (status === "partial") {
      const cur = posTuple(bot.entity?.position);
      const now = nowFn();
      if (isBotActivelyModifyingTerrain(bot)) {
        if (cur) lastPartialPos = cur;
        lastPartialProgressAtMs = now;
        partialStallCount = 0;
        return;
      }
      const moved = lastPartialPos && cur ? dist3d(lastPartialPos, cur) : 0;
      if (moved >= 0.25) {
        partialStallCount = 0;
        lastPartialPos = cur;
        lastPartialProgressAtMs = now;
      } else {
        if (!lastPartialPos && cur) {
          lastPartialPos = cur;
          lastPartialProgressAtMs = now;
        }
        const goalDist = estimateGoalDistance(bot, goal);
        const isLongPathStream = goalDist !== null && goalDist > 48 && len >= 4;
        if (isLongPathStream) {
          // Normal >48m partial path streaming emits frequent updates while walking;
          // only count a stall sample after >= 500ms without >= 0.25m displacement.
          if (now - lastPartialProgressAtMs >= 500) {
            partialStallCount += 1;
            lastPartialProgressAtMs = now;
            if (hasLiveEventDriver && partialStallCount >= maxPartialStall) {
              finish({ ok: false, reason: "path_partial_stall" });
            }
          }
        } else {
          partialStallCount += 1;
          if (hasLiveEventDriver && partialStallCount >= maxPartialStall) {
            finish({ ok: false, reason: "path_partial_stall" });
          }
        }
      }
    } else if (status === "success") {
      partialStallCount = 0;
      const cur = posTuple(bot.entity?.position);
      if (cur) lastPartialPos = cur;
      lastPartialProgressAtMs = nowFn();
    }
  };

  const cleanup = ({ clearGoal = true } = {}) => {
    signal?.removeEventListener?.("abort", onAbort);
    bot.removeListener?.("path_update", onPathUpdate);
    if (hasLiveEventDriver) {
      bot.removeListener?.("goal_reached", onGoalReached);
      bot.removeListener?.("path_stop", onPathStop);
      bot.removeListener?.("goal_updated", onGoalUpdated);
      bot.removeListener?.("path_reset", onPathReset);
    }
    if (stuckTimer) {
      clearInterval(stuckTimer);
      stuckTimer = null;
    }
    if (nudgeTimer) {
      clearTimeout(nudgeTimer);
      nudgeTimer = null;
    }
    if (getNavEpoch(bot) === myEpoch) {
      if (clearGoal) {
        stopPathfinderSafe(bot);
      }
      clearBotControlStates(bot);
    }
  };

  signal?.addEventListener?.("abort", onAbort, { once: true });
  bot.on?.("path_update", onPathUpdate);

  if (stuckCheckIntervalMs > 0 && startPos) {
    stuckTimer = setInterval(() => {
      if (settled || signal?.aborted || unsticking) return;
      if (getNavEpoch(bot) !== myEpoch) {
        finish({ ok: false, aborted: true, reason: "mc_goal_cancelled" }, { clearGoal: false });
        return;
      }
      const curPos = posTuple(bot.entity?.position);
      if (!curPos) return;
      // Never nudge or count stuck strikes while pathfinder/bot is actively digging or building
      if (isBotActivelyModifyingTerrain(bot)) {
        lastPos = curPos;
        stuckStrikes = 0;
        return;
      }
      const moved = lastPos ? dist3d(lastPos, curPos) : 0;
      lastPos = curPos;
      if (moved >= 0.35) {
        stuckStrikes = 0;
        return;
      }
      stuckStrikes += 1;
      if (stuckStrikes === 1) {
        triggerMicroNudge();
        return;
      }
      if (stuckStrikes === 2 && typeof onStuckStrike === "function") {
        unsticking = true;
        void Promise.resolve(onStuckStrike(bot, signal))
          .catch(() => false)
          .finally(() => {
            unsticking = false;
            if (!settled && !signal?.aborted && getNavEpoch(bot) === myEpoch) {
              triggerMicroNudge();
            }
          });
        return;
      }
      finish({ ok: false, reason: "path_stuck" });
    }, stuckCheckIntervalMs);
    if (typeof stuckTimer.unref === "function") stuckTimer.unref();
  }

  if (hasLiveEventDriver) {
    bot.on("goal_reached", onGoalReached);
    bot.on("path_stop", onPathStop);
    bot.on("goal_updated", onGoalUpdated);
    bot.on("path_reset", onPathReset);
    try {
      bot.pathfinder.setGoal(goal, false);
    } catch (err) {
      finish({ ok: false, reason: "path_error", error: err });
    }
    return await runPromise;
  }

  // Mock/compatibility driver when `bot.pathfinder.goto` is provided without live `getPathTo`.
  Promise.resolve()
    .then(() => bot.pathfinder.goto(goal))
    .then(
      () => {
        if (settled) return;
        if (signal?.aborted) {
          finish({ ok: false, aborted: true, reason: "mc_goal_cancelled" }, { clearGoal: false });
          return;
        }
        if (noPathDetected) {
          finish({ ok: false, reason: noPathReason || "no_path" }, { clearGoal: false });
          return;
        }
        finish({ ok: true, reason: "goal_reached" }, { clearGoal: false });
      },
      (err) => {
        if (settled) return;
        if (signal?.aborted) {
          finish({ ok: false, aborted: true, reason: "mc_goal_cancelled" }, { clearGoal: false });
          return;
        }
        const reason =
          err?.code === "path_stuck"
            ? "path_stuck"
            : /timeout/i.test(String(err?.name || err?.message || ""))
              ? "path_timeout"
              : "no_path";
        finish({ ok: false, reason, error: err }, { clearGoal: false });
      },
    );

  return await runPromise;
}

/**
 * High-level tiered navigation engine:
 * Starts with `startProfile` (default `cruise_walk` for zero terrain change),
 * automatically escalates on `no_path`/`path_stuck` to `natural_traverse`
 * (Default-Deny natural soft terrain + player-build aura + safe scaffolding),
 * and optionally to `escape_rock` when carrying a pickaxe.
 */
export async function navigateToGoal(
  bot,
  goal,
  {
    signal = null,
    startProfile = MOVEMENT_PROFILES.CRUISE_WALK,
    escalate = true,
    escalateOnStuck = true,
    allowRockEscape = true,
    allowRockStep = false,
    profileOpts = {},
    stuckCheckIntervalMs = 2_500,
    onStuckStrike = null,
    onBeforeEscalate = null,
    useEventDriver = null,
    restoreDefaultAfter = true,
    nowFn = Date.now,
  } = {},
) {
  if (!bot?.pathfinder) {
    throw new Error("pathfinder_unavailable");
  }
  const myEpoch = getNavEpoch(bot);
  const ladder = [startProfile];
  if (escalate) {
    if (startProfile === MOVEMENT_PROFILES.CRUISE_WALK) {
      ladder.push(MOVEMENT_PROFILES.NATURAL_TRAVERSE);
    }
    if (
      allowRockEscape &&
      (startProfile === MOVEMENT_PROFILES.CRUISE_WALK ||
        startProfile === MOVEMENT_PROFILES.NATURAL_TRAVERSE) &&
      hasPickaxeInInventory(bot)
    ) {
      ladder.push(MOVEMENT_PROFILES.ESCAPE_ROCK);
    }
  }

  let lastResult = { ok: false, reason: "no_path", movedBlocks: 0, profile: startProfile };
  let totalMoved = 0;
  const startPos = posTuple(bot.entity?.position);

  try {
    for (let idx = 0; idx < ladder.length; idx += 1) {
      if (signal?.aborted || getNavEpoch(bot) !== myEpoch) {
        return {
          ok: false,
          aborted: true,
          reason: "mc_goal_cancelled",
          movedBlocks: totalMoved,
          profileUsed: ladder[idx],
          attempts: idx,
        };
      }
      const profile = ladder[idx];
      const useRockStepThisAttempt =
        Boolean(allowRockStep) &&
        (profile !== MOVEMENT_PROFILES.CRUISE_WALK || ladder.length === 1);
      const effectiveProfileOpts = useRockStepThisAttempt
        ? { ...profileOpts, allowRockStep: true }
        : profileOpts;
      const res = await runSingleNavigation(bot, goal, {
        profile,
        profileOpts: effectiveProfileOpts,
        signal,
        stuckCheckIntervalMs,
        onStuckStrike,
        useEventDriver,
        navEpoch: myEpoch,
        nowFn,
      });
      const curPos = posTuple(bot.entity?.position);
      totalMoved = startPos && curPos ? dist3d(startPos, curPos) : Math.max(totalMoved, res.movedBlocks ?? 0);
      lastResult = res;

      if (res.ok || res.aborted || signal?.aborted || getNavEpoch(bot) !== myEpoch) {
        return {
          ...res,
          aborted: Boolean(res.aborted || signal?.aborted || getNavEpoch(bot) !== myEpoch),
          movedBlocks: totalMoved,
          profileUsed: profile,
          attempts: idx + 1,
        };
      }

      const canEscalate =
        idx < ladder.length - 1 &&
        (res.reason === "no_path" ||
          res.reason === "path_timeout" ||
          res.reason === "path_partial_stall" ||
          res.reason === "path_thrashing" ||
          (escalateOnStuck && res.reason === "path_stuck"));
      if (!canEscalate) {
        break;
      }
      if (typeof onBeforeEscalate === "function") {
        try {
          await onBeforeEscalate({ fromProfile: profile, toProfile: ladder[idx + 1], result: res });
        } catch {
          // Best-effort escalation hook
        }
      }
    }

    return {
      ...lastResult,
      movedBlocks: totalMoved,
      profileUsed: lastResult.profile || startProfile,
      attempts: ladder.length,
    };
  } finally {
    const hasCustomBudget =
      profileOpts &&
      (profileOpts.thinkTimeout !== undefined || profileOpts.searchRadius !== undefined);
    if (
      getNavEpoch(bot) === myEpoch &&
      restoreDefaultAfter &&
      (ladder.length > 1 ||
        startProfile !== MOVEMENT_PROFILES.CRUISE_WALK ||
        hasCustomBudget ||
        Boolean(allowRockStep))
    ) {
      applyMovementProfile(bot, MOVEMENT_PROFILES.CRUISE_WALK);
    }
  }
}
