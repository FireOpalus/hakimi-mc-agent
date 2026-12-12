import vec3 from "vec3";
import pathfinderPkg from "mineflayer-pathfinder";
import { normalizeCanonicalItemId, sanitizeMcText } from "./protocol.mjs";
import { isReplaceableBlock, isSafeSolidGround } from "./block_rules.mjs";
import { extractCanonicalItemName, getInventoryItems } from "./survival.mjs";
import * as navigation from "./navigation.mjs";
import { isNearPlayerBuildSafe } from "./goal_runner.mjs";

const { goals } = pathfinderPkg;
const { GoalNear } = goals;

export const LAVA_NAMES = new Set(["lava", "flowing_lava"]);
export const WATER_NAMES = new Set(["water", "flowing_water", "bubble_column"]);
const GRAVITY_FALLING_BLOCKS = new Set([
  "gravel",
  "sand",
  "red_sand",
  "suspicious_sand",
  "suspicious_gravel",
  "pointed_dripstone",
]);
export const CHASE_BLOCK_PREFERENCE = Object.freeze([
  "dirt",
  "cobblestone",
  "cobbled_deepslate",
  "netherrack",
  "coarse_dirt",
  "rooted_dirt",
]);

export function isGravityFallingBlockName(rawName) {
  const name = normalizeCanonicalItemId(rawName);
  if (!name) return false;
  return GRAVITY_FALLING_BLOCKS.has(name) || name.endsWith("_concrete_powder");
}

const CROP_RIPE_AGE = Object.freeze({
  wheat: 7,
  carrots: 7,
  potatoes: 7,
  beetroots: 3,
  nether_wart: 3,
});

export const ORE_BLOCK_SET = new Set([
  "coal_ore",
  "deepslate_coal_ore",
  "iron_ore",
  "deepslate_iron_ore",
  "copper_ore",
  "deepslate_copper_ore",
  "gold_ore",
  "deepslate_gold_ore",
  "redstone_ore",
  "deepslate_redstone_ore",
  "lapis_ore",
  "deepslate_lapis_ore",
  "diamond_ore",
  "deepslate_diamond_ore",
  "emerald_ore",
  "deepslate_emerald_ore",
  "ancient_debris",
  "nether_quartz_ore",
  "nether_gold_ore",
]);

export const CARDINAL_6 = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
];

export const CARDINAL_4 = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

export function isDroppedItemEntity(ent, bot = null) {
  if (!ent || (bot && ent === bot.entity) || !ent.position) return false;
  const entName = String(ent.name || "").toLowerCase();
  const entDisplay = String(ent.displayName || "").toLowerCase();
  return (
    entName === "item" ||
    entDisplay === "item" ||
    (ent.type === "object" && (entName === "item" || ent.objectType === "Item"))
  );
}

export function expectedDropsForBlock(blockName) {
  const clean = sanitizeMcText(String(blockName || ""), 48)
    .toLowerCase()
    .replace(/^minecraft:/, "")
    .replace(/[^a-z0-9_]/g, "");
  if (!clean) return new Set();
  const map = {
    stone: ["cobblestone", "stone"],
    deepslate: ["cobbled_deepslate", "deepslate"],
    coal_ore: ["coal", "coal_ore"],
    deepslate_coal_ore: ["coal", "deepslate_coal_ore"],
    iron_ore: ["raw_iron", "iron_ore"],
    deepslate_iron_ore: ["raw_iron", "deepslate_iron_ore"],
    copper_ore: ["raw_copper", "copper_ore"],
    deepslate_copper_ore: ["raw_copper", "deepslate_copper_ore"],
    gold_ore: ["raw_gold", "gold_ore"],
    deepslate_gold_ore: ["raw_gold", "deepslate_gold_ore"],
    diamond_ore: ["diamond", "diamond_ore"],
    deepslate_diamond_ore: ["diamond", "deepslate_diamond_ore"],
    emerald_ore: ["emerald", "emerald_ore"],
    deepslate_emerald_ore: ["emerald", "deepslate_emerald_ore"],
    lapis_ore: ["lapis_lazuli", "lapis_ore"],
    deepslate_lapis_ore: ["lapis_lazuli", "deepslate_lapis_ore"],
    redstone_ore: ["redstone", "redstone_ore"],
    deepslate_redstone_ore: ["redstone", "deepslate_redstone_ore"],
    nether_quartz_ore: ["quartz"],
    nether_gold_ore: ["gold_nugget"],
    grass_block: ["dirt", "grass_block"],
    podzol: ["dirt", "podzol"],
    mycelium: ["dirt", "mycelium"],
    clay: ["clay_ball", "clay"],
    gravel: ["gravel", "flint"],
    glowstone: ["glowstone_dust", "glowstone"],
    snow_block: ["snowball", "snow_block"],
    wheat: ["wheat", "wheat_seeds"],
    carrots: ["carrot"],
    potatoes: ["potato"],
    beetroots: ["beetroot", "beetroot_seeds"],
  };
  return new Set(map[clean] || [clean]);
}

export function countInventoryMatching(bot, nameSet) {
  if (!bot?.inventory || typeof bot.inventory.items !== "function" || !nameSet || nameSet.size === 0) {
    return null;
  }
  let total = 0;
  for (const item of bot.inventory.items() || []) {
    const name = String(item?.name || "")
      .trim()
      .toLowerCase()
      .replace(/^minecraft:/, "");
    if (name && nameSet.has(name)) {
      const cnt = Number(item.count ?? 1);
      if (Number.isFinite(cnt) && cnt > 0) total += cnt;
    }
  }
  return total;
}

export function isUnripeCropBlock(blk) {
  if (!blk) return false;
  const name = normalizeCanonicalItemId(blk.name);
  if (!name || !Object.hasOwn(CROP_RIPE_AGE, name)) return false;
  const ripeAge = CROP_RIPE_AGE[name];
  const rawAge =
    blk._properties?.age !== undefined
      ? blk._properties.age
      : blk.properties?.age !== undefined
        ? blk.properties.age
        : typeof blk.getProperties === "function"
          ? blk.getProperties()?.age
          : Number.isInteger(blk.metadata)
            ? blk.metadata
            : null;
  if (rawAge === null || rawAge === undefined || rawAge === "") return false;
  const propAge = Number(rawAge);
  if (!Number.isFinite(propAge)) return false;
  return propAge < ripeAge;
}

/**
 * Check 6 cardinal neighbors of `(cx, cy, cz)` for immediate digging hazards
 * (adjacent lava, underground ceiling water, or falling gravel directly overhead of bot).
 */
export function detectDigBlockHazard(bot, coords, { underground = false } = {}) {
  if (!bot || typeof bot.blockAt !== "function" || !coords) return "";
  const cx = Math.floor(Array.isArray(coords) ? coords[0] : coords.x);
  const cy = Math.floor(Array.isArray(coords) ? coords[1] : coords.y);
  const cz = Math.floor(Array.isArray(coords) ? coords[2] : coords.z);
  if (![cx, cy, cz].every(Number.isFinite)) return "";

  for (const [dx, dy, dz] of CARDINAL_6) {
    try {
      const nb = bot.blockAt(vec3(cx + dx, cy + dy, cz + dz));
      const nbName = normalizeCanonicalItemId(nb?.name);
      if (LAVA_NAMES.has(nbName)) {
        return "lava_adjacent";
      }
      if (dy === 1 && underground && WATER_NAMES.has(nbName)) {
        return "water_overhead";
      }
    } catch {
      // Ignore unloaded lookup
    }
  }

  // Avoid collapsing sand/gravel directly onto bot's own position
  const origin = bot.entity?.position;
  if (origin) {
    const bx = Math.floor(origin.x ?? 0);
    const bz = Math.floor(origin.z ?? 0);
    if (cx === bx && cz === bz) {
      try {
        const above = bot.blockAt(vec3(cx, cy + 1, cz));
        if (above && isGravityFallingBlockName(above.name)) {
          return "falling_block_overhead";
        }
      } catch {
        // Ignore
      }
    }
  }
  return "";
}

const HARVESTABLE_CROP_BLOCKS = new Set([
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

/**
 * Anti-grief filter for generic gather/mine:
 * - Always skips unripe crops (age < ripeAge).
 * - Allows ripe crops (and hay_block) sitting on farmland / beside farm blocks, while still
 *   skipping crops enclosed inside/adjacent to actual player walls, doors, chests, fences, or beds.
 * - For all other blocks (logs, stone, ores, etc.), delegates to `isProtectedFromModification`
 *   ignoring bot's own auto-placed torches/scaffolds (`ownPlacedPositions`).
 */
export function isBlockProtectedForGather(bot, blk, coords, ownPlacedPositions = null) {
  if (!bot || !coords) return false;
  if (blk && isUnripeCropBlock(blk)) return true;
  const name = normalizeCanonicalItemId(blk?.name);

  if (name && (HARVESTABLE_CROP_BLOCKS.has(name) || name === "hay_block")) {
    if (typeof bot.blockAt !== "function") return false;
    const bx = Math.floor(Array.isArray(coords) ? coords[0] : (coords.x ?? 0));
    const by = Math.floor(Array.isArray(coords) ? coords[1] : (coords.y ?? 0));
    const bz = Math.floor(Array.isArray(coords) ? coords[2] : (coords.z ?? 0));
    if (![bx, by, bz].every(Number.isFinite)) return false;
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
            if (navigation.isPlayerBuildSignatureBlock(nbName, [nx, ny, nz], ownPlacedPositions)) {
              return true;
            }
          } catch {
            // Ignore unloaded chunk lookup
          }
        }
      }
    }
    return false;
  }

  return isNearPlayerBuildSafe(bot, coords, ownPlacedPositions);
}

function normalizeCoordsTuple(coords) {
  if (!coords) return null;
  if (Array.isArray(coords) && coords.length >= 3) {
    const x = Number(coords[0]);
    const y = Number(coords[1]);
    const z = Number(coords[2]);
    return Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z) ? [x, y, z] : null;
  }
  if (typeof coords === "object") {
    const x = Number(coords.x);
    const y = Number(coords.y);
    const z = Number(coords.z);
    return Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z) ? [x, y, z] : null;
  }
  return null;
}

export function findTrackedDroppedItem(bot, trackedDropIds, centerCoords, maxDist = 10) {
  if (!bot || !trackedDropIds || trackedDropIds.size === 0) return null;
  const [cx, cy, cz] = normalizeCoordsTuple(centerCoords) || [0, 0, 0];
  let best = null;
  for (const ent of Object.values(bot.entities || {})) {
    if (!isDroppedItemEntity(ent, bot)) continue;
    if (!trackedDropIds.has(ent.id)) continue;
    const dist = Math.hypot(
      (ent.position.x ?? 0) - cx,
      (ent.position.y ?? 0) - cy,
      (ent.position.z ?? 0) - cz,
    );
    if (Number.isFinite(dist) && dist <= maxDist && (!best || dist < best.dist)) {
      best = { entity: ent, pos: ent.position, dist };
    }
  }
  return best;
}

export function findNearestDroppedItem(bot, centerCoords, maxDist = 10) {
  const tuple = normalizeCoordsTuple(centerCoords);
  if (!bot || !tuple) return null;
  const [cx, cy, cz] = tuple;
  let best = null;
  for (const ent of Object.values(bot.entities || {})) {
    if (!isDroppedItemEntity(ent, bot)) continue;
    const dist = Math.hypot(
      (ent.position.x ?? 0) - cx,
      (ent.position.y ?? 0) - cy,
      (ent.position.z ?? 0) - cz,
    );
    if (Number.isFinite(dist) && dist <= maxDist && (!best || dist < best.dist)) {
      best = { entity: ent, pos: ent.position, dist };
    }
  }
  return best;
}

function findAdjacentStandingCellForPocket(bot, targetCoords) {
  if (!bot || typeof bot.blockAt !== "function" || !targetCoords) return null;
  const tx = Math.floor(targetCoords[0]);
  const ty = Math.floor(targetCoords[1]);
  const tz = Math.floor(targetCoords[2]);
  const origin = bot.entity?.position;

  const isPassable = (blk) => {
    if (!blk || blk.boundingBox === "empty") return true;
    const n = normalizeCanonicalItemId(blk.name);
    return n === "air" || n === "cave_air" || n === "void_air" || navigation.isNaturalFoliageBlock(n);
  };
  const isSolidSafeFloor = (blk) => {
    if (!blk || blk.boundingBox === "empty") return false;
    const n = normalizeCanonicalItemId(blk.name);
    return Boolean(n && n !== "air" && !LAVA_NAMES.has(n) && !navigation.HAZARD_AVOID_BLOCKS.has(n));
  };

  let best = null;
  for (const [dx, dz] of CARDINAL_4) {
    for (const dy of [0, -1]) {
      const sx = tx + dx;
      const sy = ty + dy;
      const sz = tz + dz;
      const floor = bot.blockAt(vec3(sx, sy - 1, sz));
      const feet = bot.blockAt(vec3(sx, sy, sz));
      const head = bot.blockAt(vec3(sx, sy + 1, sz));
      if (!isSolidSafeFloor(floor) || !isPassable(feet) || !isPassable(head)) continue;
      const dist = origin
        ? Math.hypot(sx + 0.5 - (origin.x ?? 0), sy - (origin.y ?? 0), sz + 0.5 - (origin.z ?? 0))
        : 0;
      if (!best || dist < best.dist) {
        best = { pos: [sx, sy, sz], dist };
      }
    }
  }
  return best ? best.pos : null;
}

export async function collectNearbyDrops(rt, bot, coords, signal, opts = {}) {
  const centerCoords = normalizeCoordsTuple(coords);
  if (!bot || !centerCoords || signal?.aborted) {
    return { pickedUp: false, remainingTracked: 0 };
  }
  const trackedDropIds = opts.trackedDropIds instanceof Set ? opts.trackedDropIds : null;
  const expectedDropSet = opts.expectedDropSet instanceof Set ? opts.expectedDropSet : null;
  const beforeExpectedInv =
    typeof opts.beforeExpectedInv === "number" ? opts.beforeExpectedInv : null;
  const maxAttempts =
    typeof opts.maxAttempts === "number" && opts.maxAttempts >= 1 ? opts.maxAttempts : 2;
  const isMine = Boolean(opts.isMine);

  const hasPickedExpected = () => {
    if (beforeExpectedInv === null || !expectedDropSet) return false;
    const nowCnt = countInventoryMatching(bot, expectedDropSet);
    return nowCnt !== null && nowCnt > beforeExpectedInv;
  };

  if (rt.pickupSettleMs > 0) {
    const waitBudget = Math.min(220, rt.pickupSettleMs);
    const stepMs = Math.min(55, waitBudget);
    let waited = 0;
    while (waited < waitBudget && !signal?.aborted) {
      if (hasPickedExpected()) break;
      if (
        findTrackedDroppedItem(bot, trackedDropIds, centerCoords, 10) ||
        findNearestDroppedItem(bot, centerCoords, 10)
      ) {
        break;
      }
      const chunk = Math.min(stepMs, waitBudget - waited);
      await rt._sleepAbortable(chunk, signal);
      waited += chunk;
    }
    if (signal?.aborted) return { pickedUp: hasPickedExpected(), remainingTracked: 0 };
  }

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (signal?.aborted) break;
    const trackedDrop = findTrackedDroppedItem(bot, trackedDropIds, centerCoords, 10);
    if (hasPickedExpected() && !trackedDrop) {
      break;
    }

    const drop = trackedDrop || findNearestDroppedItem(bot, centerCoords, 10);
    const origin = bot.entity?.position;
    const distToBlock = origin
      ? Math.hypot(
          centerCoords[0] - (origin.x ?? 0),
          centerCoords[1] - (origin.y ?? 0),
          centerCoords[2] - (origin.z ?? 0),
        )
      : 0;

    let target = null;
    if (drop?.pos) {
      target = [
        drop.pos.x ?? centerCoords[0],
        drop.pos.y ?? centerCoords[1],
        drop.pos.z ?? centerCoords[2],
      ];
    } else if (attempt === 0 && distToBlock > 1.3 && !hasPickedExpected()) {
      target = centerCoords;
    }
    if (!target || !bot.pathfinder?.goto) break;

    const subCtrl = new AbortController();
    const onParentAbort = () => subCtrl.abort();
    signal?.addEventListener?.("abort", onParentAbort, { once: true });
    let subTimer = null;
    try {
      let pickupRange = 1;
      let startProfile = navigation.MOVEMENT_PROFILES.CRUISE_WALK;
      let subTimeoutMs = 2_400;
      let allowRockEscape = false;
      let allowRockStep = false;
      let goalTarget = target;

      if (attempt >= 1) {
        startProfile = navigation.MOVEMENT_PROFILES.NATURAL_TRAVERSE;
        subTimeoutMs = 4_000;
        const ceilBlk =
          typeof bot.blockAt === "function"
            ? bot.blockAt(vec3(Math.floor(target[0]), Math.floor(target[1]) + 1, Math.floor(target[2])))
            : null;
        const ceilName = String(ceilBlk?.name || "").toLowerCase();
        const hasSolidRockCeiling =
          ceilBlk &&
          ceilBlk.boundingBox === "block" &&
          ceilName &&
          ceilName !== "air" &&
          ceilName !== "dirt" &&
          ceilName !== "grass_block" &&
          !ceilName.endsWith("_leaves");
        if (hasSolidRockCeiling) {
          // 1-high recessed ore pocket: move to best adjacent 2-high standing cell and allow safe 1-block rock step.
          const adjStand = findAdjacentStandingCellForPocket(bot, target);
          if (adjStand) {
            goalTarget = adjStand;
            pickupRange = 0;
          } else {
            pickupRange = 1;
          }
          if (isMine && !isNearPlayerBuildSafe(bot, target, rt._ownPlacedPositions)) {
            allowRockEscape = true;
            allowRockStep = true;
          }
        } else {
          pickupRange = 0;
        }
      }

      await Promise.race([
        rt._gotoGoal(new GoalNear(goalTarget[0], goalTarget[1], goalTarget[2], pickupRange), subCtrl.signal, {
          startProfile,
          escalate: true,
          allowRockEscape,
          profileOpts: {
            thinkTimeout: 1_200,
            searchRadius: 16,
            ...(allowRockStep ? { allowRockStep: true } : {}),
          },
        }),
        new Promise((resolve) => {
          subTimer = setTimeout(() => {
            subCtrl.abort();
            try {
              bot.pathfinder?.stop?.();
              bot.pathfinder?.setGoal?.(null);
            } catch {
              // Ignore stop errors
            }
            resolve();
          }, subTimeoutMs);
          if (typeof subTimer.unref === "function") subTimer.unref();
        }),
      ]);

      // Gentle forward nudge into 1-high recessed pocket if drop is within 2.2m horizontally
      if (attempt >= 1 && !signal?.aborted && !hasPickedExpected() && drop?.pos && bot.entity?.position) {
        const curPos = bot.entity.position;
        const hDist = Math.hypot((drop.pos.x ?? 0) - (curPos.x ?? 0), (drop.pos.z ?? 0) - (curPos.z ?? 0));
        if (hDist > 0.6 && hDist <= 2.3 && typeof bot.lookAt === "function" && typeof bot.setControlState === "function") {
          try {
            await bot.lookAt(vec3(drop.pos.x, drop.pos.y, drop.pos.z), true);
            bot.setControlState("forward", true);
            await rt._sleepAbortable(180, signal);
          } catch {
            // Ignore nudge errors
          } finally {
            try {
              bot.setControlState("forward", false);
            } catch {
              // Ignore
            }
          }
        }
      }
    } catch {
      // Best-effort pickup attempt
    } finally {
      if (subTimer) clearTimeout(subTimer);
      signal?.removeEventListener?.("abort", onParentAbort);
    }

    if (!signal?.aborted && rt.pickupSettleMs > 0) {
      await rt._sleepAbortable(Math.min(250, rt.pickupSettleMs), signal);
    }
    const stillTracked = findTrackedDroppedItem(bot, trackedDropIds, coords, 10);
    if (hasPickedExpected() && !stillTracked) {
      break;
    }
    if (!stillTracked && !findNearestDroppedItem(bot, coords, 10)) {
      break;
    }
  }

  let remainingTracked = 0;
  if (trackedDropIds && trackedDropIds.size > 0) {
    for (const ent of Object.values(bot.entities || {})) {
      if (isDroppedItemEntity(ent, bot) && trackedDropIds.has(ent.id)) {
        remainingTracked += 1;
      }
    }
  }
  return {
    pickedUp: hasPickedExpected(),
    remainingTracked,
  };
}

