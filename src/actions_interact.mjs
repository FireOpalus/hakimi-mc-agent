import vec3 from "vec3";
import pathfinderPkg from "mineflayer-pathfinder";
import { normalizeCanonicalItemId, normalizeDimension } from "./protocol.mjs";
import {
  REPLACEABLE_BLOCKS,
  checkHarvestToolTier,
  findSafePlacementSpots,
  isBedName,
  sleepAbortable,
} from "./block_rules.mjs";
import {
  clearBotControlStates,
  isNearPlayerStructure,
  isPlayerBuildSignatureBlock,
} from "./navigation.mjs";
import {
  equipBestHarvestTool,
  extractCanonicalItemName,
  getInventoryItems,
} from "./survival.mjs";
import { countInventoryByName } from "./crafting.mjs";

const { goals } = pathfinderPkg;
const { GoalBlock, GoalNear } = goals;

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

// --- 3. light_portal ---
export async function interactLightPortal({ bot, mode, targetPos, walkWithinReach }) {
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
export async function interactEnterPortal({
  bot,
  mode,
  targetPos,
  dimension,
  signal,
  gotoGoal,
  portalWaitMs = 8_000,
  portalPollMs = 100,
  nowFn = Date.now,
}) {
  if (typeof bot.blockAt !== "function") {
    return { ok: false, mode, reason: "interact_unavailable", summary: "当前客户端不支持传送门交互" };
  }
  const now = typeof nowFn === "function" ? nowFn : Date.now;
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
    const deadline = now() + Math.max(50, portalWaitMs);
    while (!signal?.aborted && now() < deadline) {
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
      const waitMs = Math.min(Math.max(15, portalPollMs), Math.max(1, deadline - now()));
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
export async function interactThrowEye({
  bot,
  mode,
  signal,
  eyeTrackMs = 800,
  eyePollMs = 40,
  nowFn = Date.now,
}) {
  const now = typeof nowFn === "function" ? nowFn : Date.now;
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

    const deadline = now() + Math.max(40, eyeTrackMs);
    while (!signal?.aborted && now() < deadline) {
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
        Math.min(Math.max(15, eyePollMs), Math.max(1, deadline - now())),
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
export async function interactReclaimBed({
  bot,
  mode,
  targetPos,
  signal,
  collectDrops,
  ownPlacedPositions,
  walkWithinReach,
}) {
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
export async function interactReclaimStation({
  bot,
  mode,
  targetPos,
  stationType,
  signal,
  collectDrops,
  autoEquip,
  ownPlacedPositions,
  walkWithinReach,
}) {
  if (typeof bot.blockAt !== "function" || typeof bot.dig !== "function") {
    return { ok: false, mode, reason: "interact_unavailable", summary: "当前客户端不支持回收工作站" };
  }
  const targetStations = stationType
    ? new Set([stationType])
    : new Set(["crafting_table", "furnace"]);
  const allowedAtTarget = stationType ? targetStations : RECLAIMABLE_STATIONS;

  let stationBlk = null;
  if (targetPos) {
    const cand = bot.blockAt(vec3(targetPos.x, targetPos.y, targetPos.z));
    if (cand && allowedAtTarget.has(normalizeCanonicalItemId(cand.name))) {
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
