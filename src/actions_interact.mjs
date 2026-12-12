import vec3 from "vec3";
import pathfinderPkg from "mineflayer-pathfinder";
import { normalizeCanonicalItemId, normalizeDimension } from "./protocol.mjs";
import { REPLACEABLE_BLOCKS, findSafePlacementSpots, sleepAbortable } from "./block_rules.mjs";
import { clearBotControlStates, isNearPlayerStructure } from "./navigation.mjs";
import { extractCanonicalItemName, getInventoryItems } from "./survival.mjs";
import { countInventoryByName } from "./crafting.mjs";
import {
  RECLAIMABLE_STATIONS,
  interactEnterPortal,
  interactLightPortal,
  interactReclaimBed,
  interactReclaimStation,
  interactThrowEye,
} from "./interact_portal_reclaim.mjs";

export {
  interactEnterPortal,
  interactLightPortal,
  interactReclaimBed,
  interactReclaimStation,
  interactThrowEye,
} from "./interact_portal_reclaim.mjs";

const { goals } = pathfinderPkg;
const { GoalNear } = goals;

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

function createWalkWithinReach(bot, gotoGoal, signal) {
  return async (x, y, z, maxReach = 4.5) => {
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
}

// --- 1. fill_water / pickup_water ---
export async function interactWaterBucket({ bot, mode, targetPos, walkWithinReach }) {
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
    const hadWaterBucketBefore = countInventoryByName(bot).get("water_bucket") ?? 0;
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
export async function interactPlaceWater({
  bot,
  mode,
  targetPos,
  dimension,
  ownPlacedPositions,
  walkWithinReach,
}) {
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
    nowFn = Date.now,
  } = opts;

  const parsed = parseInteractParams(rawParams);
  if (parsed.error) {
    return { ok: false, reason: parsed.error, summary: `世界交互参数无效:${parsed.error}` };
  }
  const { mode, targetPos, stationType } = parsed;

  if (!bot || !bot.entity?.position) {
    return { ok: false, mode, reason: "bot_not_ready", summary: "角色尚未就绪" };
  }

  const walkWithinReach = createWalkWithinReach(bot, gotoGoal, signal);
  const ctx = {
    bot,
    mode,
    targetPos,
    stationType,
    signal,
    gotoGoal,
    collectDrops,
    dimension,
    autoEquip,
    ownPlacedPositions,
    portalWaitMs,
    portalPollMs,
    eyeTrackMs,
    eyePollMs,
    nowFn,
    walkWithinReach,
  };

  if (mode === "fill_water" || mode === "pickup_water") {
    return interactWaterBucket(ctx);
  }
  if (mode === "place_water") {
    return interactPlaceWater(ctx);
  }
  if (mode === "light_portal") {
    return interactLightPortal(ctx);
  }
  if (mode === "enter_portal") {
    return interactEnterPortal(ctx);
  }
  if (mode === "throw_eye") {
    return interactThrowEye(ctx);
  }
  if (mode === "reclaim_bed") {
    return interactReclaimBed(ctx);
  }
  if (mode === "reclaim_station") {
    return interactReclaimStation(ctx);
  }

  return { ok: false, mode, reason: "invalid_interact_mode", summary: `未知交互模式:${mode}` };
}
