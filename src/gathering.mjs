import vec3 from "vec3";
import pathfinderPkg from "mineflayer-pathfinder";
import { normalizeCanonicalItemId, sanitizeMcText } from "./protocol.mjs";
import {
  collectInventorySnapshot,
  equipBestHarvestTool,
  tryAutoPlaceTorch,
} from "./survival.mjs";
import * as navigation from "./navigation.mjs";
import {
  checkHarvestToolTier,
  hasExposedFace,
  isDirectlyUnderfoot,
  waitForStableGround,
} from "./world_actions.mjs";
import { RARE_BLOCKS, isBotInWater, scanRareBlocks, vecToTuple } from "./perception.mjs";
import { isNearPlayerBuildSafe } from "./goal_runner.mjs";

const { goals } = pathfinderPkg;
const { GoalNear } = goals;

const LAVA_NAMES = new Set(["lava", "flowing_lava"]);
const WATER_NAMES = new Set(["water", "flowing_water", "bubble_column"]);
const GRAVITY_FALLING_BLOCKS = new Set(["gravel", "sand", "red_sand"]);

const CROP_RIPE_AGE = Object.freeze({
  wheat: 7,
  carrots: 7,
  potatoes: 7,
  beetroots: 3,
  nether_wart: 3,
});

const ORE_BLOCK_SET = new Set([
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

const CARDINAL_6 = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
];

const CARDINAL_4 = [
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
        if (above && GRAVITY_FALLING_BLOCKS.has(normalizeCanonicalItemId(above.name))) {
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

function findTrackedDroppedItem(bot, trackedDropIds, centerCoords, maxDist = 10) {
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

function findNearestDroppedItem(bot, centerCoords, maxDist = 10) {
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

export async function gatherBlocksInternal(
  rt,
  bot,
  {
    targets,
    rawBlock = "",
    requestedCount = 1,
    signal = null,
    autoTorchAfterMine = false,
    initialPositions = null,
    progress = null,
    isMine = false,
  },
) {
  const findCandidatePositions = () =>
    typeof bot.findBlocks === "function"
      ? bot.findBlocks({
          matching: (b) => Boolean(b && targets.has(b.name)),
          point: bot.entity?.position,
          maxDistance: 32,
          count: Math.max(8, requestedCount * 3),
        }) || []
      : [];

  const firstPositions = initialPositions ?? findCandidatePositions();
  if (firstPositions.length === 0) {
    return {
      ok: false,
      reason: "block_not_found",
      collected_count: 0,
      block: rawBlock || "block",
      pos: [0, 0, 0],
    };
  }

  let collectedCount = 0;
  let dugCount = 0;
  let uncollectedCount = 0;
  let lastBlockName = rawBlock || "block";
  let lastCoords = [0, 0, 0];
  let blockedTierInfo = null;
  let skippedUnderfoot = false;
  let skippedProtected = 0;
  let skippedHazard = 0;
  let blacklistedSkipped = 0;
  let stuckSkips = 0;
  const visitedKeys = new Set();

  for (let step = 0; step < requestedCount; step += 1) {
    if (signal?.aborted) {
      return {
        ok: collectedCount > 0,
        aborted: true,
        collected_count: collectedCount,
        block: lastBlockName,
        pos: lastCoords,
      };
    }
    if (
      collectedCount > 0 &&
      rt.combatMode === "evade" &&
      typeof bot.health === "number" &&
      bot.health <= 6
    ) {
      break;
    }
    const nowMs = rt.nowFn();
    const positions = step === 0 && stuckSkips === 0 ? firstPositions : findCandidatePositions();
    const exposedCandidates = [];
    const buriedCandidates = [];
    for (const p of positions) {
      const c = vecToTuple(p) || [0, 0, 0];
      const key = `${Math.floor(c[0])},${Math.floor(c[1])},${Math.floor(c[2])}`;
      if (visitedKeys.has(key)) continue;
      if (rt._unreachableBlocks.has(c, nowMs)) {
        blacklistedSkipped += 1;
        continue;
      }
      if (isDirectlyUnderfoot(bot, c)) {
        skippedUnderfoot = true;
        continue;
      }
      const blk = typeof bot.blockAt === "function" ? bot.blockAt(p) : null;
      if (blk && !targets.has(blk.name)) continue;

      // P0 #8: Anti-grief filter (never chop player base logs/cobble or unripe crops)
      if (isBlockProtectedForGather(bot, blk, c, rt._ownPlacedPositions)) {
        skippedProtected += 1;
        continue;
      }

      // P0 #12: Never dig blocks adjacent to lava or overhead cave water/falling gravel
      const digHazard = detectDigBlockHazard(bot, c, { underground: rt.skyExposed === false });
      if (digHazard) {
        skippedHazard += 1;
        continue;
      }

      const candName = blk?.name || rawBlock;
      if (candName) {
        const candTier = checkHarvestToolTier(bot, candName);
        if (!candTier.ok) {
          if (!blockedTierInfo) {
            blockedTierInfo = { block: candName, ...candTier };
          }
          continue;
        }
      }
      const entry = { blk, coords: c, key };
      if (hasExposedFace(bot, c)) {
        exposedCandidates.push(entry);
      } else {
        buriedCandidates.push(entry);
      }
    }

    const candidatePool = exposedCandidates.length > 0 ? exposedCandidates : buriedCandidates;
    if (candidatePool.length > 1 && bot.entity?.position && typeof bot.blockAt === "function") {
      const originPos = bot.entity.position;
      const botY = Math.floor(originPos.y ?? 0);
      const scoreCandidate = (entry) => {
        const [cx, cy, cz] = entry.coords;
        const dist3d = Math.hypot(
          cx + 0.5 - (originPos.x ?? 0),
          cy + 0.5 - (originPos.y ?? 0),
          cz + 0.5 - (originPos.z ?? 0),
        );
        let penalty = 0;
        try {
          const above = bot.blockAt(vec3(Math.floor(cx), Math.floor(cy) + 1, Math.floor(cz)));
          if (above && WATER_NAMES.has(above.name)) {
            penalty += 8.0;
          }
        } catch {
          // Ignore
        }
        const name = String(entry.blk?.name || rawBlock);
        if (name.endsWith("_log")) {
          let below = null;
          try {
            below = bot.blockAt(vec3(Math.floor(cx), Math.floor(cy) - 1, Math.floor(cz)));
          } catch {
            below = null;
          }
          const hasLogBelow = Boolean(
            below && typeof below.name === "string" && below.name.endsWith("_log"),
          );
          const canopyPenalty = Math.floor(cy) > botY + 2 ? 3.0 : 0;
          penalty += (hasLogBelow ? 4.5 : 0) + canopyPenalty;
        }
        return dist3d + penalty;
      };
      candidatePool.sort((a, b) => scoreCandidate(a) - scoreCandidate(b));
    }

    const chosen = candidatePool[0] || null;
    if (!chosen) {
      if (collectedCount === 0 && stuckSkips > 0) {
        return {
          ok: false,
          stuck: true,
          reason: "path_stuck",
          collected_count: 0,
          block: lastBlockName,
          pos: lastCoords,
          blacklisted_skipped: blacklistedSkipped,
        };
      }
      break;
    }

    const chosenBlock = chosen.blk;
    const chosenCoords = chosen.coords;
    visitedKeys.add(chosen.key);

    const blockName = sanitizeMcText(chosenBlock?.name || rawBlock || "block", 48);
    lastBlockName = blockName;
    lastCoords = chosenCoords;

    if (RARE_BLOCKS.has(blockName)) {
      rt._emitMilestone("mc_rare_find", "high", {
        block: blockName,
        pos: chosenCoords,
        dimension: rt.dimension || "overworld",
      });
    }

    if (bot.pathfinder?.goto) {
      try {
        await rt._gotoGoal(
          new GoalNear(chosenCoords[0], chosenCoords[1], chosenCoords[2], 3),
          signal,
          { escalateOnStuck: false },
        );
      } catch {
        if (signal?.aborted) {
          return {
            ok: collectedCount > 0,
            aborted: true,
            collected_count: collectedCount,
            block: lastBlockName,
            pos: lastCoords,
          };
        }
        stuckSkips += 1;
        rt._unreachableBlocks.markColumn(chosenCoords, { nowMs: rt.nowFn() });
        const cx = Math.floor(chosenCoords[0]);
        const cy = Math.floor(chosenCoords[1]);
        const cz = Math.floor(chosenCoords[2]);
        for (let dy = -2; dy <= 3; dy += 1) {
          visitedKeys.add(`${cx},${cy + dy},${cz}`);
        }
        if (stuckSkips < 3) {
          step -= 1;
          continue;
        }
        if (collectedCount === 0) {
          return {
            ok: false,
            stuck: true,
            reason: "path_stuck",
            collected_count: 0,
            block: lastBlockName,
            pos: lastCoords,
            blacklisted_skipped: blacklistedSkipped,
          };
        }
        break;
      }
    }
    if (signal?.aborted) {
      return {
        ok: collectedCount > 0,
        aborted: true,
        collected_count: collectedCount,
        block: lastBlockName,
        pos: lastCoords,
      };
    }

    if (!isBotInWater(rt, bot)) {
      navigation.clearBotControlStates(bot);
      await waitForStableGround(bot, { signal });
    }
    if (signal?.aborted) {
      return {
        ok: collectedCount > 0,
        aborted: true,
        collected_count: collectedCount,
        block: lastBlockName,
        pos: lastCoords,
      };
    }

    const curBotPos = bot.entity?.position;
    if (curBotPos) {
      const reachDist = Math.hypot(
        Math.floor(chosenCoords[0]) + 0.5 - (curBotPos.x ?? 0),
        Math.floor(chosenCoords[1]) + 0.5 - ((curBotPos.y ?? 0) + 1.62),
        Math.floor(chosenCoords[2]) + 0.5 - (curBotPos.z ?? 0),
      );
      if (Number.isFinite(reachDist) && reachDist > 5.8) {
        stuckSkips += 1;
        rt._unreachableBlocks.markColumn(chosenCoords, { nowMs: rt.nowFn() });
        const cx = Math.floor(chosenCoords[0]);
        const cy = Math.floor(chosenCoords[1]);
        const cz = Math.floor(chosenCoords[2]);
        for (let dy = -2; dy <= 3; dy += 1) {
          visitedKeys.add(`${cx},${cy + dy},${cz}`);
        }
        if (stuckSkips < 3) {
          step -= 1;
          continue;
        }
        if (collectedCount === 0) {
          return {
            ok: false,
            stuck: true,
            reason: "path_stuck",
            collected_count: 0,
            block: lastBlockName,
            pos: lastCoords,
            blacklisted_skipped: blacklistedSkipped,
          };
        }
        break;
      }
    }

    if (chosenBlock && rt.config.mcAutoEquip !== false && !rt._eatingLock.eating) {
      await equipBestHarvestTool(bot, chosenBlock);
    }
    if (signal?.aborted) {
      return {
        ok: collectedCount > 0,
        aborted: true,
        collected_count: collectedCount,
        block: lastBlockName,
        pos: lastCoords,
      };
    }

    const expectedDropSet = expectedDropsForBlock(chosenBlock?.name || lastBlockName);
    const beforeExpectedInv = countInventoryMatching(bot, expectedDropSet);
    const existingDropIds = new Set();
    for (const ent of Object.values(bot.entities || {})) {
      if (isDroppedItemEntity(ent, bot) && ent.id !== undefined) {
        existingDropIds.add(ent.id);
      }
    }
    const trackedDropIds = new Set();
    const onDropSpawn = (ent) => {
      if (!isDroppedItemEntity(ent, bot) || ent.id === undefined) return;
      const d = Math.hypot(
        (ent.position.x ?? 0) - chosenCoords[0],
        (ent.position.y ?? 0) - chosenCoords[1],
        (ent.position.z ?? 0) - chosenCoords[2],
      );
      if (Number.isFinite(d) && d <= 10.0) {
        trackedDropIds.add(ent.id);
      }
    };
    const attachedDropListener = typeof bot.on === "function";
    if (attachedDropListener) {
      bot.on("entitySpawn", onDropSpawn);
    }

    if (chosenBlock && typeof bot.dig === "function") {
      try {
        await bot.dig(chosenBlock);
      } catch {
        if (attachedDropListener) {
          bot.removeListener?.("entitySpawn", onDropSpawn);
        }
        if (signal?.aborted) {
          return {
            ok: collectedCount > 0,
            aborted: true,
            collected_count: collectedCount,
            block: lastBlockName,
            pos: lastCoords,
          };
        }
        stuckSkips += 1;
        rt._unreachableBlocks.mark(chosenCoords, { nowMs: rt.nowFn() });
        if (stuckSkips < 3) {
          step -= 1;
          continue;
        }
        if (collectedCount === 0) {
          return {
            ok: false,
            reason: "dig_failed",
            collected_count: 0,
            block: lastBlockName,
            pos: lastCoords,
            blacklisted_skipped: blacklistedSkipped,
          };
        }
        break;
      }
    }
    dugCount += 1;

    for (const ent of Object.values(bot.entities || {})) {
      if (
        isDroppedItemEntity(ent, bot) &&
        ent.id !== undefined &&
        !existingDropIds.has(ent.id)
      ) {
        const d = Math.hypot(
          (ent.position.x ?? 0) - chosenCoords[0],
          (ent.position.y ?? 0) - chosenCoords[1],
          (ent.position.z ?? 0) - chosenCoords[2],
        );
        if (Number.isFinite(d) && d <= 10.0) {
          trackedDropIds.add(ent.id);
        }
      }
    }

    try {
      await collectNearbyDrops(rt, bot, chosenCoords, signal, {
        trackedDropIds,
        expectedDropSet,
        beforeExpectedInv,
        isMine: isMine || ORE_BLOCK_SET.has(blockName),
      });
    } finally {
      if (attachedDropListener) {
        bot.removeListener?.("entitySpawn", onDropSpawn);
      }
    }

    for (const ent of Object.values(bot.entities || {})) {
      if (
        isDroppedItemEntity(ent, bot) &&
        ent.id !== undefined &&
        !existingDropIds.has(ent.id)
      ) {
        const d = Math.hypot(
          (ent.position.x ?? 0) - chosenCoords[0],
          (ent.position.y ?? 0) - chosenCoords[1],
          (ent.position.z ?? 0) - chosenCoords[2],
        );
        if (Number.isFinite(d) && d <= 10.0) {
          trackedDropIds.add(ent.id);
        }
      }
    }

    const afterExpectedInv = countInventoryMatching(bot, expectedDropSet);
    const gainedExpected =
      beforeExpectedInv !== null &&
      afterExpectedInv !== null &&
      afterExpectedInv > beforeExpectedInv;
    let remainingTracked = 0;
    for (const ent of Object.values(bot.entities || {})) {
      if (isDroppedItemEntity(ent, bot) && trackedDropIds.has(ent.id)) {
        remainingTracked += 1;
      }
    }
    const dropLeftUncollected =
      !gainedExpected &&
      (remainingTracked > 0 ||
        (trackedDropIds.size > 0 &&
          beforeExpectedInv !== null &&
          afterExpectedInv !== null &&
          afterExpectedInv <= beforeExpectedInv));

    if (dropLeftUncollected) {
      uncollectedCount += 1;
      rt._unreachableBlocks.mark(chosenCoords, { nowMs: rt.nowFn() });
    } else {
      collectedCount += 1;
      if (progress) {
        progress.collectedCount = collectedCount;
        progress.lastBlockName = lastBlockName;
        progress.lastCoords = lastCoords;
      }
    }
    if (autoTorchAfterMine && !signal?.aborted && !rt._eatingLock.eating) {
      const torchRes = await tryAutoPlaceTorch(bot, rt._autoTorchState, {
        nowMs: rt.nowFn(),
        timeOfDay: rt.timeOfDay,
        sheltered: rt._shelterState.active,
        eating: rt._eatingLock.eating,
        cooldownMs: rt.autoTorchCooldownMs,
      });
      if (torchRes.placed && Array.isArray(torchRes.pos)) {
        rt._recordOwnPlacedPos(torchRes.pos);
      }
    }
  }

  if (collectedCount === 0) {
    if (uncollectedCount > 0) {
      const freeNow = collectInventorySnapshot(bot).free_slots;
      return {
        ok: false,
        reason: freeNow === 0 ? "inventory_full" : "drops_uncollected",
        collected_count: 0,
        dug_count: dugCount,
        uncollected_count: uncollectedCount,
        block: lastBlockName,
        pos: lastCoords,
        blacklisted_skipped: blacklistedSkipped,
      };
    }
    if (blockedTierInfo) {
      return {
        ok: false,
        reason: "tool_tier_too_low",
        collected_count: 0,
        blockedTierInfo,
        block: blockedTierInfo.block,
        pos: lastCoords,
      };
    }
    if (skippedHazard > 0 && skippedProtected === 0 && !skippedUnderfoot && blacklistedSkipped === 0) {
      return {
        ok: false,
        reason: "unsafe_lava_hazard",
        collected_count: 0,
        block: rawBlock || lastBlockName,
        pos: lastCoords,
      };
    }
    if (skippedProtected > 0 && !skippedUnderfoot && blacklistedSkipped === 0) {
      return {
        ok: false,
        reason: "protected_player_structure",
        collected_count: 0,
        block: rawBlock || lastBlockName,
        pos: lastCoords,
      };
    }
    if (skippedUnderfoot) {
      return {
        ok: false,
        reason: "unsafe_underfoot_block",
        collected_count: 0,
        block: rawBlock || lastBlockName,
        pos: lastCoords,
      };
    }
    if (blacklistedSkipped > 0) {
      return {
        ok: false,
        reason: "all_candidates_unreachable",
        collected_count: 0,
        block: rawBlock || lastBlockName,
        pos: lastCoords,
        blacklisted_skipped: blacklistedSkipped,
      };
    }
    return {
      ok: false,
      reason: "block_not_found",
      collected_count: 0,
      block: rawBlock || lastBlockName,
      pos: lastCoords,
    };
  }

  return {
    ok: true,
    collected_count: collectedCount,
    block: lastBlockName,
    pos: lastCoords,
    blacklisted_skipped: blacklistedSkipped,
  };
}

/**
 * P1 #1: Safe Underground Staircase & Branch Mining with 3-high stair lookahead,
 * lava/void/gravel abort, auto-torch every 7 blocks, and surface cave_entry_pos breadcrumbs.
 */
export async function executeStructuredMine(
  rt,
  bot,
  { mode = "staircase", targetY = null, maxSteps = 6, signal = null, progress = null } = {},
) {
  const origin = bot?.entity?.position;
  if (!origin || typeof bot.blockAt !== "function" || typeof bot.dig !== "function") {
    return { ok: false, reason: "mine_unavailable", steps_completed: 0, collected_count: 0 };
  }
  const tierCheck = checkHarvestToolTier(bot, "stone");
  if (!tierCheck.ok) {
    return {
      ok: false,
      reason: "tool_tier_too_low",
      required_tool: tierCheck.requiredTool,
      best_tool: tierCheck.bestTool,
      steps_completed: 0,
      collected_count: 0,
    };
  }

  // Record cave entry breadcrumb when starting underground descent from sky-exposed surface.
  if (rt.dimension === "overworld" && rt.skyExposed === true && !rt._caveEntryPos) {
    const startTuple = vecToTuple(origin);
    if (startTuple) {
      rt._caveEntryPos = [...startTuple];
    }
  }

  const effectiveTargetY =
    mode === "staircase"
      ? typeof targetY === "number" && Number.isFinite(targetY)
        ? Math.max(-59, Math.min(200, Math.floor(targetY)))
        : 16
      : Math.floor(origin.y ?? 0);

  const pickSafeHeading = () => {
    const bx = Math.floor(origin.x ?? 0);
    const by = Math.floor(origin.y ?? 0);
    const bz = Math.floor(origin.z ?? 0);
    for (const [dx, dz] of CARDINAL_4) {
      const checkYs = mode === "staircase" ? [1, 0, -1] : [1, 0];
      let safe = true;
      for (const dy of checkYs) {
        const pos = [bx + dx, by + dy, bz + dz];
        const blk = bot.blockAt(vec3(...pos));
        if (isBlockProtectedForGather(bot, blk, pos, rt._ownPlacedPositions)) {
          safe = false;
          break;
        }
        if (detectDigBlockHazard(bot, pos, { underground: true })) {
          safe = false;
          break;
        }
      }
      const floorY = mode === "staircase" ? by - 2 : by - 1;
      const floorBlk = bot.blockAt(vec3(bx + dx, floorY, bz + dz));
      const floorName = normalizeCanonicalItemId(floorBlk?.name);
      if (!floorBlk || floorBlk.boundingBox === "empty" || !floorName || LAVA_NAMES.has(floorName) || WATER_NAMES.has(floorName)) {
        safe = false;
      }
      if (safe) return [dx, dz];
    }
    return null;
  };

  const heading = pickSafeHeading();
  if (!heading) {
    return {
      ok: false,
      reason: "unsafe_mining_direction",
      mode,
      steps_completed: 0,
      collected_count: 0,
      current_y: Math.floor(origin.y ?? 0),
      target_y: effectiveTargetY,
    };
  }

  const [dx, dz] = heading;
  let stepsCompleted = 0;
  let blocksDug = 0;
  let oresFound = 0;
  let stopReason = "";
  const boundedSteps = Math.max(1, Math.min(16, maxSteps));

  const digCell = async (x, y, z) => {
    const blk = bot.blockAt(vec3(x, y, z));
    if (!blk || blk.boundingBox === "empty") return { ok: true, dug: false };
    const name = normalizeCanonicalItemId(blk.name);
    if (!name || name === "air" || name === "cave_air" || name === "void_air") {
      return { ok: true, dug: false };
    }
    if (name === "bedrock") return { ok: false, reason: "bedrock_reached" };
    if (LAVA_NAMES.has(name) || WATER_NAMES.has(name)) {
      return { ok: false, reason: LAVA_NAMES.has(name) ? "lava_ahead" : "water_ahead" };
    }
    if (isBlockProtectedForGather(bot, blk, [x, y, z], rt._ownPlacedPositions)) {
      return { ok: false, reason: "protected_player_structure" };
    }
    const haz = detectDigBlockHazard(bot, [x, y, z], { underground: true });
    if (haz) return { ok: false, reason: haz };
    const blkTier = checkHarvestToolTier(bot, name);
    if (!blkTier.ok) return { ok: false, reason: "tool_tier_too_low", required_tool: blkTier.requiredTool };
    if (rt.config.mcAutoEquip !== false && !rt._eatingLock.eating) {
      await equipBestHarvestTool(bot, blk);
    }
    if (!isBotInWater(rt, bot)) {
      navigation.clearBotControlStates(bot);
      await waitForStableGround(bot, { signal, timeoutMs: 400 });
    }
    if (signal?.aborted) return { ok: false, reason: "mc_goal_cancelled" };
    await bot.dig(blk);
    blocksDug += 1;
    if (progress) progress.blocksDug = blocksDug;
    if (ORE_BLOCK_SET.has(name)) {
      oresFound += 1;
      if (progress) progress.oresFound = oresFound;
    }
    return { ok: true, dug: true, name };
  };

  for (let s = 0; s < boundedSteps; s += 1) {
    if (signal?.aborted) {
      stopReason = "mc_goal_cancelled";
      break;
    }
    const cur = bot.entity?.position;
    if (!cur) break;
    const cx = Math.floor(cur.x ?? 0);
    const cy = Math.floor(cur.y ?? 0);
    const cz = Math.floor(cur.z ?? 0);

    if (mode === "staircase" && cy <= effectiveTargetY) {
      break;
    }

    const nx = cx + dx;
    const nz = cz + dz;
    const ny = mode === "staircase" ? cy - 1 : cy;

    // Void/lava floor safety check before stepping forward
    if (ny < -60) {
      stopReason = "bedrock_depth_limit";
      break;
    }
    const floorBlk = bot.blockAt(vec3(nx, ny - 1, nz));
    const floorName = normalizeCanonicalItemId(floorBlk?.name);
    if (!floorBlk || floorBlk.boundingBox === "empty" || !floorName || LAVA_NAMES.has(floorName)) {
      stopReason = LAVA_NAMES.has(floorName) ? "lava_ahead" : "void_ahead";
      break;
    }

    // Overhead gravel/sand check on staircase ceiling
    const ceilingY = mode === "staircase" ? cy + 2 : cy + 2;
    const ceilBlk = bot.blockAt(vec3(nx, ceilingY, nz));
    if (ceilBlk && GRAVITY_FALLING_BLOCKS.has(normalizeCanonicalItemId(ceilBlk.name))) {
      stopReason = "falling_block_overhead";
      break;
    }

    // 3-high stair clearance: head+1 (stair headroom), body, foot step; 2-high for branch tunnel.
    const cellsToClear =
      mode === "staircase"
        ? [
            [nx, cy + 1, nz],
            [nx, cy, nz],
            [nx, cy - 1, nz],
          ]
        : [
            [nx, cy + 1, nz],
            [nx, cy, nz],
          ];

    let stepFailed = false;
    for (const [tx, ty, tz] of cellsToClear) {
      const r = await digCell(tx, ty, tz);
      if (!r.ok) {
        stopReason = r.reason;
        stepFailed = true;
        break;
      }
    }
    if (stepFailed) break;

    // Step forward into the newly carved cell
    if (bot.pathfinder?.goto) {
      try {
        await rt._gotoGoal(new GoalNear(nx, ny, nz, 0), signal, {
          startProfile: navigation.MOVEMENT_PROFILES.CRUISE_WALK,
          escalate: false,
          profileOpts: { thinkTimeout: 1_000, searchRadius: 12 },
        });
      } catch {
        if (signal?.aborted) {
          stopReason = "mc_goal_cancelled";
          break;
        }
      }
    }

    stepsCompleted += 1;
    if (progress) {
      progress.stepsCompleted = stepsCompleted;
      const pAfter = bot.entity?.position;
      if (pAfter && Number.isFinite(pAfter.y)) {
        progress.currentY = Math.floor(pAfter.y);
      }
    }

    // Branch mode: opportunistically mine adjacent exposed ores on walls
    if (mode === "branch" && !signal?.aborted) {
      const sideDirs = [
        [-dz, dx],
        [dz, -dx],
      ];
      for (const [sdx, sdz] of sideDirs) {
        for (const sdy of [0, 1]) {
          const sx = nx + sdx;
          const sy = ny + sdy;
          const sz = nz + sdz;
          const sideBlk = bot.blockAt(vec3(sx, sy, sz));
          if (sideBlk && ORE_BLOCK_SET.has(normalizeCanonicalItemId(sideBlk.name))) {
            const oreRes = await digCell(sx, sy, sz);
            if (oreRes.ok && oreRes.dug) {
              await collectNearbyDrops(rt, bot, [sx, sy, sz], signal, { isMine: true, maxAttempts: 1 });
            }
          }
        }
      }
    }

    // Auto-torch every 7 blocks (or via standard dark check)
    if (!signal?.aborted && !rt._eatingLock.eating && stepsCompleted % 7 === 0) {
      const torchRes = await tryAutoPlaceTorch(bot, rt._autoTorchState, {
        nowMs: rt.nowFn(),
        timeOfDay: rt.timeOfDay,
        sheltered: false,
        eating: false,
        cooldownMs: 0,
      });
      if (torchRes.placed && Array.isArray(torchRes.pos)) {
        rt._recordOwnPlacedPos(torchRes.pos);
      }
    }
  }

  const finalPos = vecToTuple(bot.entity?.position) || [0, 0, 0];
  const curY = Math.floor(finalPos[1]);
  const reachedTargetY = mode === "staircase" ? curY <= effectiveTargetY : true;
  const rare = scanRareBlocks(rt, bot, 16);

  if (stepsCompleted === 0 && stopReason) {
    return {
      ok: false,
      reason: stopReason,
      mode,
      steps_completed: 0,
      collected_count: 0,
      current_y: curY,
      target_y: effectiveTargetY,
      reached_target_y: false,
      cave_entry_pos: rt._caveEntryPos ? [...rt._caveEntryPos] : null,
      rare_blocks: rare,
    };
  }

  return {
    ok: stepsCompleted > 0 || reachedTargetY,
    partial: mode === "staircase" ? !reachedTargetY : stepsCompleted < boundedSteps,
    ...(stopReason ? { stop_reason: stopReason } : {}),
    mode,
    steps_completed: stepsCompleted,
    collected_count: blocksDug,
    ores_found: oresFound,
    current_y: curY,
    target_y: effectiveTargetY,
    reached_target_y: reachedTargetY,
    pos: finalPos,
    cave_entry_pos: rt._caveEntryPos ? [...rt._caveEntryPos] : null,
    rare_blocks: rare,
  };
}
