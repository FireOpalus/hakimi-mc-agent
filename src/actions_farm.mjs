import vec3 from "vec3";
import { waitForPlacedBlockConfirm } from "./crafting_station.mjs";
import pathfinderPkg from "mineflayer-pathfinder";
import { normalizeCanonicalItemId } from "./protocol.mjs";
import { PICKAXE_HARVEST_TIER, REPLACEABLE_BLOCKS, getCropBlockAge } from "./block_rules.mjs";
import { clearBotControlStates, isNearPlayerStructure, isProtectedFarmSite } from "./navigation.mjs";
import { extractCanonicalItemName, getInventoryItems } from "./survival.mjs";

const { goals } = pathfinderPkg;
const { GoalBlock, GoalNear } = goals;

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

function hasWaterNearbyForTill(bot, x, y, z, maxHorizontal = 4, sameLevel = false) {
  if (!bot || typeof bot.blockAt !== "function") return false;
  for (let dx = -maxHorizontal; dx <= maxHorizontal; dx += 1) {
    for (let dz = -maxHorizontal; dz <= maxHorizontal; dz += 1) {
      if (dx === 0 && dz === 0) continue;
      for (const dy of (sameLevel ? [0] : [0, -1])) {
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
  const sowingWheat = mode === "auto" && crop === "wheat" && rawParams.walk_only === true;
  const allowedCropBlockNames = new Set(allowedCropKeys.map((k) => FARM_CROP_SPECS[k].cropBlock));

  const dimension = bot.game?.dimension;
  const safeSite = (pos) => !signal?.aborted && bot.game?.dimension === dimension &&
    !isProtectedFarmSite(bot, pos, ownPlacedPositions);
  const canSowWheat = (x, y, z) => !sowingWheat || (!bot.entity.isInWater &&
    hasWaterNearbyForTill(bot, x, y, z, 4, true) && Boolean(findMatchingSeedItem(bot, allowedCropKeys)));
  const plant = async (item, spec, x, y, z, { replant = false } = {}) => {
    const pos = vec3(x, y + 1, z);
    if (!safeSite(pos)) return false;
    await bot.equip(item, "hand");
    const soil = bot.blockAt(vec3(x, y, z));
    if (!safeSite(pos) || (!replant && !canSowWheat(x, y, z)) || soil?.name !== spec.soil ||
        !["air", "cave_air"].includes(bot.blockAt(pos)?.name)) return false;
    await bot.placeBlock(soil, vec3(0, 1, 0));
    return Boolean(await waitForPlacedBlockConfirm(bot, pos, spec.cropBlock, { signal }));
  };

  const findAdjacentStandTile = (x, y, z) => {
    const candidates = [];
    for (const [dx, dz] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ]) {
      const ax = x + dx;
      const az = z + dz;
      const g = bot.blockAt(vec3(ax, y, az));
      const f = bot.blockAt(vec3(ax, y + 1, az));
      const h = bot.blockAt(vec3(ax, y + 2, az));
      const gName = normalizeCanonicalItemId(g?.name);
      const fName = normalizeCanonicalItemId(f?.name);
      const hName = normalizeCanonicalItemId(h?.name);
      if (!g || g.boundingBox === "empty" || !gName || REPLACEABLE_BLOCKS.has(gName)) continue;
      if (gName === "water" || gName === "flowing_water" || gName === "lava" || gName === "flowing_lava") continue;
      const fOk = !f || !fName || REPLACEABLE_BLOCKS.has(fName);
      const hOk = !h || !hName || REPLACEABLE_BLOCKS.has(hName);
      if (!fOk || !hOk) continue;
      // Prefer standing on non-farmland solid ground so we don't trample neighboring farmland
      candidates.push({ x: ax, y: y + 1, z: az, isFarmland: gName === "farmland" ? 1 : 0 });
    }
    candidates.sort((a, b) => a.isFarmland - b.isFarmland);
    return candidates[0] || null;
  };

  const walkWithinReach = async (x, y, z, { avoidStandingOn = false } = {}) => {
    const dist = () => {
      const o = bot.entity?.position;
      return o ? Math.hypot(x + 0.5 - o.x, y + 0.5 - o.y, z + 0.5 - o.z) : Infinity;
    };
    const isStandingDirectlyOn = () => {
      const o = bot.entity?.position;
      return Boolean(o && Math.floor(o.x) === x && Math.floor(o.z) === z && Math.abs(o.y - (y + 1)) <= 1.2);
    };
    clearBotControlStates(bot);
    if (dist() > 3.8 && typeof gotoGoal === "function") {
      try {
        await gotoGoal(new GoalNear(x, y, z, 2), signal);
      } catch {
        return false;
      }
      clearBotControlStates(bot);
    }
    if (signal?.aborted) return false;
    if (avoidStandingOn && isStandingDirectlyOn()) {
      const sideTile = findAdjacentStandTile(x, y, z);
      if (sideTile && typeof gotoGoal === "function") {
        try {
          const stepGoal =
            typeof GoalBlock === "function"
              ? new GoalBlock(sideTile.x, sideTile.y, sideTile.z)
              : new GoalNear(sideTile.x, sideTile.y, sideTile.z, 0);
          await gotoGoal(stepGoal, signal);
        } catch {
          return false;
        }
        clearBotControlStates(bot);
      }
      if (signal?.aborted || isStandingDirectlyOn()) {
        return false;
      }
    }
    return dist() <= 4.5;
  };

  let harvestedCount = 0;
  let replantedCount = 0;
  let plantedCount = 0;
  let tilledCount = 0;
  let totalOps = 0;
  let firstFarmPos = null;
  const recordFarmPos = (posTuple) => {
    if (!firstFarmPos && Array.isArray(posTuple) && posTuple.length >= 3) {
      firstFarmPos = [Math.floor(posTuple[0]), Math.floor(posTuple[1]), Math.floor(posTuple[2])];
    }
  };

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
      if (!safeSite(bp)) continue;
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
      if (getCropBlockAge(liveBlk) !== target.spec.ripeAge || !safeSite(target.pos)) continue;
      if (typeof bot.dig !== "function") break;

      try {
        await bot.dig(liveBlk);
        const after = bot.blockAt(vec3(cx, cy, cz));
        if (!after || after.name === target.spec.cropBlock || bot.game?.dimension !== dimension) continue;
        harvestedCount += 1;
        totalOps += 1;
        recordFarmPos([cx, cy, cz]);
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
            if (await plant(seedItem, target.spec, cx, cy - 1, cz, { replant: true })) replantedCount += 1;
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
        if (safeSite([sx, sy + 1, sz])) emptySoils.push({ pos: [sx, sy, sz], dist });
      }
      emptySoils.sort((a, b) => a.dist - b.dist);

      for (const entry of emptySoils) {
        if (signal?.aborted || totalOps >= maxCount) break;
        const curSeed = findMatchingSeedItem(bot, allowedCropKeys);
        if (!curSeed || curSeed.spec.soil !== soilName) break;
        const [sx, sy, sz] = entry.pos;
        if (!(await walkWithinReach(sx, sy, sz))) continue;
        try {
          if (!await plant(curSeed.item, curSeed.spec, sx, sy, sz)) continue;
          plantedCount += 1;
          totalOps += 1;
          recordFarmPos([sx, sy, sz]);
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
      const hasFarmlandSeeds =
        mode === "auto" &&
        totalOps === 0 &&
        (() => {
          const seed = findMatchingSeedItem(bot, allowedCropKeys);
          return Boolean(seed && seed.spec.soil === "farmland");
        })();
      if (mode === "till" || hasFarmlandSeeds) {
        return {
          ok: false,
          mode,
          harvested_count: 0,
          replanted_count: 0,
          planted_count: 0,
          tilled_count: 0,
          reason: "missing_hoe",
          summary: hasFarmlandSeeds
            ? "背包里有种子但缺少锄头，请先合成锄头再开垦耕地"
            : "背包里没有锄头，无法耕地",
        };
      }
    } else if (typeof bot.findBlocks === "function" && typeof bot.equip === "function") {
      const origin = bot.entity.position;
      const tillTargets = [];
      const seenTillKeys = new Map();
      const tryAddTillCandidate = (tx, ty, tz, waterDy = 0) => {
        const key = `${tx},${ty},${tz}`;
        const prev = seenTillKeys.get(key);
        if (prev) {
          if (waterDy < prev.waterDy) prev.waterDy = waterDy;
          return;
        }
        const dist = Math.hypot(tx - origin.x, ty - origin.y, tz - origin.z);
        if (!Number.isFinite(dist) || dist > radius) return;
        const blk = bot.blockAt(vec3(tx, ty, tz));
        if (!blk || !TILLABLE_BLOCKS.has(normalizeCanonicalItemId(blk.name))) return;
        const above = bot.blockAt(vec3(tx, ty + 1, tz));
        const aboveName = normalizeCanonicalItemId(above?.name);
        if (above && aboveName && !REPLACEABLE_BLOCKS.has(aboveName)) return;
        // Strict anti-grief: never till soil inside/adjacent to player buildings
        if (isNearPlayerStructure(bot, [tx, ty, tz], { ignorePositions: ownPlacedPositions })) {
          return;
        }
        const entry = { blk, pos: [tx, ty, tz], dist, waterDy };
        seenTillKeys.set(key, entry);
        tillTargets.push(entry);
      };

      // Water-first scan: find water sources first so abundant dry dirt/grass never starves count limits!
      const waterPositions =
        bot.findBlocks({
          matching: (b) => {
            const n = normalizeCanonicalItemId(b?.name);
            return n === "water" || n === "flowing_water";
          },
          point: origin,
          maxDistance: radius + 4,
          count: 24,
        }) || [];
      for (const wp of waterPositions) {
        const wx = Math.floor(wp.x);
        const wy = Math.floor(wp.y);
        const wz = Math.floor(wp.z);
        for (const dy of (sowingWheat ? [0] : [0, 1])) {
          for (let dx = -4; dx <= 4; dx += 1) {
            for (let dz = -4; dz <= 4; dz += 1) {
              if (dx === 0 && dz === 0) continue;
              tryAddTillCandidate(wx + dx, wy + dy, wz + dz, dy);
            }
          }
        }
      }

      // Fallback scan (e.g. mocks where water exists only in blockAt and not findBlocks)
      if (tillTargets.length === 0) {
        const dirtPositions =
          bot.findBlocks({
            matching: (b) => Boolean(b && TILLABLE_BLOCKS.has(normalizeCanonicalItemId(b.name))),
            point: origin,
            maxDistance: radius,
            count: 128,
          }) || [];
        for (const p of dirtPositions) {
          const blk = bot.blockAt(p);
          if (!blk || !TILLABLE_BLOCKS.has(normalizeCanonicalItemId(blk.name))) continue;
          const bp = blk.position ?? p;
          const tx = Math.floor(bp.x);
          const ty = Math.floor(bp.y);
          const tz = Math.floor(bp.z);
          if (!hasWaterNearbyForTill(bot, tx, ty, tz, 4, sowingWheat)) continue;
          tryAddTillCandidate(tx, ty, tz, 0);
        }
      }
      // Prefer same-Y (dy=0) hydrated soil ahead of elevated (dy=1) soil, then nearest distance
      tillTargets.sort((a, b) => a.waterDy - b.waterDy || a.dist - b.dist);

      // Recheck for new structures before each use of the hoe. Adjacent cells
      // we just confirmed are exempt only while the same block is still there.
      const placedHere = new Map();
      const tillExclusions = {
        has(key) {
          if (ownPlacedPositions?.has?.(key)) return true;
          const cell = placedHere.get(key);
          return Boolean(cell && bot.blockAt(cell.pos)?.name === cell.name);
        },
      };
      const remember = (x, y, z, name) => placedHere.set(`${x},${y},${z}`, { pos: vec3(x, y, z), name });
      for (const entry of tillTargets) {
        if (signal?.aborted || totalOps >= maxCount) break;
        if (sowingWheat && !findMatchingSeedItem(bot, allowedCropKeys)) break;
        const [tx, ty, tz] = entry.pos;
        if (!(await walkWithinReach(tx, ty, tz, { avoidStandingOn: true }))) continue;
        if (!canSowWheat(tx, ty, tz)) continue;
        if (!safeSite([tx, ty + 1, tz]) ||
            isNearPlayerStructure(bot, [tx, ty, tz], { ignorePositions: tillExclusions })) continue;
        const curHoe = findBestHoeInInventory(bot);
        if (!curHoe) break;
        try {
          // Clear replaceable non-air foliage (short_grass, leaf_litter, fern, etc.) before hoeing
          const aboveBlk = bot.blockAt(vec3(tx, ty + 1, tz));
          const aboveName = normalizeCanonicalItemId(aboveBlk?.name);
          if (
            aboveBlk &&
            aboveName &&
            aboveName !== "air" &&
            aboveName !== "cave_air" &&
            aboveName !== "void_air" &&
            REPLACEABLE_BLOCKS.has(aboveName) &&
            typeof bot.dig === "function"
          ) {
            try {
              await bot.dig(aboveBlk);
            } catch {
              continue;
            }
          }

          await bot.equip(curHoe, "hand");
          clearBotControlStates(bot);
          if (typeof bot.lookAt === "function") {
            try {
              await bot.lookAt(vec3(tx + 0.5, ty + 1, tz + 0.5), true);
            } catch {
              // Ignore lookAt errors
            }
          }
          const liveSoil = bot.blockAt(vec3(tx, ty, tz));
          if (!canSowWheat(tx, ty, tz)) continue;
          if (!safeSite([tx, ty + 1, tz]) || !TILLABLE_BLOCKS.has(liveSoil?.name) ||
              isNearPlayerStructure(bot, [tx, ty, tz], { ignorePositions: tillExclusions })) continue;
          if (typeof bot.activateBlock === "function") {
            await bot.activateBlock(liveSoil);
          } else if (typeof bot.placeBlock === "function") {
            await bot.placeBlock(liveSoil, vec3(0, 1, 0));
          } else {
            break;
          }
          if (!await waitForPlacedBlockConfirm(bot, vec3(tx, ty, tz), "farmland", { signal })) continue;
          remember(tx, ty, tz, "farmland");
          tilledCount += 1;
          totalOps += 1;
          recordFarmPos([tx, ty, tz]);

          // In auto mode, immediately plant matching seed on newly tilled farmland if available
          if (mode === "auto" && typeof bot.placeBlock === "function") {
            const seedChoice = findMatchingSeedItem(bot, allowedCropKeys);
            if (seedChoice && seedChoice.spec.soil === "farmland") {
              try {
                if (await plant(seedChoice.item, seedChoice.spec, tx, ty, tz)) {
                  remember(tx, ty + 1, tz, seedChoice.spec.cropBlock);
                  plantedCount += 1;
                }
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
    ...(firstFarmPos ? { farm_pos: firstFarmPos } : {}),
    summary: `农耕完成: ${parts.join("，")}`,
  };
}
