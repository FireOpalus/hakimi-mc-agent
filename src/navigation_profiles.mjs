import vec3 from "vec3";
import pathfinderPkg from "mineflayer-pathfinder";
import { normalizeCanonicalItemId } from "./protocol.mjs";
import { extractCanonicalItemName, getInventoryItems } from "./survival.mjs";
import {
  FALLBACK_SCAFFOLD_BLOCKS,
  HAZARD_AVOID_BLOCKS,
  MOVEMENT_PROFILES,
  NATURAL_FOLIAGE_BLOCKS,
  NATURAL_ROCK_TERRAIN_BLOCKS,
  NATURAL_SCAFFOLD_BLOCKS,
  NATURAL_SOFT_TERRAIN_BLOCKS,
  SAFE_SCAFFOLD_BLOCKS,
  hasPickaxeInInventory,
  isNaturalFoliageBlock,
  isNaturalRockBlock,
  isNaturalSoftBlock,
  isNearPlayerStructure,
  isPlayerBuildSignatureBlock,
  isProtectedFromModification,
} from "./navigation_protection.mjs";

const { Movements } = pathfinderPkg;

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
