import vec3 from "vec3";
import pathfinderPkg from "mineflayer-pathfinder";
import { normalizeCanonicalItemId } from "./protocol.mjs";
import { PICKAXE_HARVEST_TIER, REPLACEABLE_BLOCKS } from "./block_rules.mjs";
import { isNearPlayerStructure } from "./navigation.mjs";
import { extractCanonicalItemName, getInventoryItems } from "./survival.mjs";

const { goals } = pathfinderPkg;
const { GoalNear } = goals;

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
