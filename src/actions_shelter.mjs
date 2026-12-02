import vec3 from "vec3";
import pathfinderPkg from "mineflayer-pathfinder";
import { normalizeCanonicalItemId } from "./protocol.mjs";
import {
  REPLACEABLE_BLOCKS,
  UNSAFE_GROUND_BLOCKS,
  checkHarvestToolTier,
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

const { goals } = pathfinderPkg;
const { GoalBlock, GoalNear } = goals;

const SHELTER_CAP_BLOCKS = new Set([
  "dirt",
  "coarse_dirt",
  "rooted_dirt",
  "mud",
  "moss_block",
  "granite",
  "diorite",
  "andesite",
  "tuff",
  "sandstone",
  "netherrack",
  "stone",
  "cobblestone",
  "cobbled_deepslate",
  "oak_planks",
  "spruce_planks",
  "birch_planks",
  "jungle_planks",
  "acacia_planks",
  "dark_oak_planks",
  "mangrove_planks",
  "cherry_planks",
]);

const SHELTER_CAP_PRIORITY = new Map([
  ["dirt", 1],
  ["coarse_dirt", 2],
  ["rooted_dirt", 2],
  ["mud", 2],
  ["moss_block", 2],
  ["granite", 3],
  ["diorite", 3],
  ["andesite", 3],
  ["tuff", 3],
  ["sandstone", 3],
  ["netherrack", 3],
  ["stone", 4],
  ["cobblestone", 5],
  ["cobbled_deepslate", 5],
]);

const SHELTER_DIGGABLE_TERRAIN = new Set([
  "dirt",
  "grass_block",
  "coarse_dirt",
  "podzol",
  "rooted_dirt",
  "mud",
  "stone",
  "cobblestone",
  "andesite",
  "diorite",
  "granite",
  "deepslate",
  "cobbled_deepslate",
  "sandstone",
  "red_sandstone",
  "clay",
  "snow_block",
  "netherrack",
]);

const SHELTER_HAZARD_BLOCKS = new Set([
  "water",
  "flowing_water",
  "lava",
  "flowing_lava",
  "fire",
  "soul_fire",
  "magma_block",
  "cactus",
  "powder_snow",
  "bubble_column",
]);

export function createShelterState() {
  return {
    active: false,
    capPos: null,
    holePos: null,
    surfaceY: null,
  };
}

export function parseShelterParams(params) {
  const rawMode = params?.mode === undefined || params?.mode === "" ? "auto" : params.mode;
  if (typeof rawMode !== "string") return { error: "invalid_shelter_mode" };
  const mode = rawMode.trim().toLowerCase();
  if (mode !== "enter" && mode !== "exit" && mode !== "auto") {
    return { error: "invalid_shelter_mode" };
  }
  return { mode };
}

function isHazardousBlock(blk) {
  if (!blk) return false;
  return SHELTER_HAZARD_BLOCKS.has(normalizeCanonicalItemId(blk.name));
}

function isSolidNonHazardWall(blk) {
  if (!blk) return false;
  const name = normalizeCanonicalItemId(blk.name);
  if (!name || UNSAFE_GROUND_BLOCKS.has(name) || SHELTER_HAZARD_BLOCKS.has(name)) return false;
  return blk.boundingBox !== "empty";
}

/**
 * Wait briefly for gravity settlement (`onGround === true`) before calling `bot.dig()`
 * so Mineflayer does not compute and lock a 5x airborne digging penalty when a pathfinder
 * goal resolves mid-fall or mid-jump.
 */
export async function waitForStableGround(
  bot,
  { signal = null, timeoutMs = 650, pollMs = 35 } = {},
) {
  if (!bot?.entity || typeof bot.entity.onGround !== "boolean") return true;
  if (bot.entity.isInWater) return false;
  if (bot.entity.onGround === true) return true;
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (Date.now() < deadline) {
    if (signal?.aborted) return false;
    if (bot.entity.isInWater) return false;
    if (bot.entity.onGround === true) {
      return true;
    }
    const okWait = await sleepAbortable(Math.max(10, pollMs), signal);
    if (!okWait) return false;
  }
  return bot.entity.onGround === true;
}

async function waitForShaftLanding(
  bot,
  targetFootY,
  { signal = null, timeoutMs = 1400, pollMs = 40 } = {},
) {
  // Only poll gravity settlement when the runtime exposes real physics onGround state.
  if (typeof bot.entity?.onGround !== "boolean") return true;
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (Date.now() < deadline) {
    if (signal?.aborted) return false;
    const curY = Number(bot.entity?.position?.y);
    if (Number.isFinite(curY) && curY <= targetFootY + 0.15 && bot.entity.onGround === true) {
      if (pollMs > 0) {
        await sleepAbortable(Math.min(120, pollMs * 3), signal);
      }
      return true;
    }
    const okWait = await sleepAbortable(Math.max(10, pollMs), signal);
    if (!okWait) return false;
  }
  const finalY = Number(bot.entity?.position?.y);
  return Number.isFinite(finalY) && finalY <= targetFootY + 0.25;
}

export async function executeShelterAction(
  bot,
  params,
  {
    signal = null,
    shelterState = null,
    timeOfDay = "",
    gotoGoal = null,
    autoEquip = true,
    settleTimeoutMs = 1400,
    settlePollMs = 40,
    ownPlacedPositions = null,
  } = {},
) {
  const parsed = parseShelterParams(params);
  if (parsed.error) {
    return { ok: false, reason: parsed.error, summary: `掩体参数无效:${parsed.error}` };
  }
  if (!bot || !bot.entity?.position || typeof bot.blockAt !== "function") {
    return { ok: false, reason: "bot_not_ready", summary: "角色尚未就绪" };
  }

  const state = shelterState || createShelterState();
  let effectiveMode = parsed.mode;
  if (effectiveMode === "auto") {
    effectiveMode =
      state.active && (timeOfDay === "day" || timeOfDay === "sunrise") ? "exit" : "enter";
  }

  const origin = bot.entity.position;
  const bx = Math.floor(origin.x);
  const by = Math.floor(origin.y);
  const bz = Math.floor(origin.z);

  const digBlockSafe = async (x, y, z, { allowProtected = false, allowNearBuildNatural = false } = {}) => {
    if (signal?.aborted || typeof bot.dig !== "function") return;
    const blk = bot.blockAt(vec3(x, y, z));
    if (!blk) return;
    const name = normalizeCanonicalItemId(blk.name);
    if (!name || REPLACEABLE_BLOCKS.has(name) || isHazardousBlock(blk)) return;
    if (!SHELTER_DIGGABLE_TERRAIN.has(name) && !SHELTER_CAP_BLOCKS.has(name)) return;
    if (
      !allowProtected &&
      (isPlayerBuildSignatureBlock(name, [x, y, z], ownPlacedPositions) ||
        (!allowNearBuildNatural &&
          isNearPlayerStructure(bot, [x, y, z], { ignorePositions: ownPlacedPositions })))
    ) {
      return;
    }
    if (!checkHarvestToolTier(bot, name).ok) return;
    if (autoEquip) {
      await equipBestHarvestTool(bot, blk);
    }
    if (!bot.entity?.isInWater) {
      clearBotControlStates(bot);
      await waitForStableGround(bot, {
        signal,
        timeoutMs: settleTimeoutMs > 0 ? Math.min(650, settleTimeoutMs) : 0,
        pollMs: Math.max(10, settlePollMs),
      });
    }
    if (signal?.aborted) return;
    try {
      await bot.dig(blk);
    } catch {
      // Best-effort exit dig
    }
  };

  const carveStaircaseOut = async (shaftX, footY, shaftZ, surfaceY) => {
    const dirs = [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ];
    const isOpenAir = (blk) => {
      if (!blk) return true;
      const name = normalizeCanonicalItemId(blk.name);
      return !name || REPLACEABLE_BLOCKS.has(name);
    };
    const isProtectedOrBlocked = (blk) => {
      if (!blk) return false;
      const name = normalizeCanonicalItemId(blk.name);
      if (!name || REPLACEABLE_BLOCKS.has(name)) return false;
      if (
        isHazardousBlock(blk) ||
        isPlayerBuildSignatureBlock(name, blk.position, ownPlacedPositions)
      ) {
        return true;
      }
      if (!SHELTER_DIGGABLE_TERRAIN.has(name) && !SHELTER_CAP_BLOCKS.has(name)) return true;
      return !checkHarvestToolTier(bot, name).ok;
    };
    const isAdjacentToBuild = (blk) => {
      if (!blk || isOpenAir(blk)) return false;
      return isNearPlayerStructure(bot, blk.position, { ignorePositions: ownPlacedPositions });
    };
    let chosenDir = null;
    let bestScore = -Infinity;
    for (const [dx, dz] of dirs) {
      const s1a = bot.blockAt(vec3(shaftX + dx, footY + 1, shaftZ + dz));
      const s1b = bot.blockAt(vec3(shaftX + dx, footY + 2, shaftZ + dz));
      const s1c = bot.blockAt(vec3(shaftX + dx, footY + 3, shaftZ + dz));
      const s2a = bot.blockAt(vec3(shaftX + dx * 2, footY + 2, shaftZ + dz * 2));
      const s2b = bot.blockAt(vec3(shaftX + dx * 2, footY + 3, shaftZ + dz * 2));
      const s2Floor = bot.blockAt(vec3(shaftX + dx * 2, footY + 1, shaftZ + dz * 2));
      const s3a = bot.blockAt(vec3(shaftX + dx * 3, footY + 2, shaftZ + dz * 3));
      const s3b = bot.blockAt(vec3(shaftX + dx * 3, footY + 3, shaftZ + dz * 3));
      if (
        isHazardousBlock(s1a) ||
        isHazardousBlock(s1b) ||
        isHazardousBlock(s1c) ||
        isHazardousBlock(s2a) ||
        isHazardousBlock(s2b)
      ) {
        continue;
      }
      let score = 0;
      if (isProtectedOrBlocked(s1a) || isProtectedOrBlocked(s1b)) {
        score -= 10;
      } else {
        score += 3;
        if (isOpenAir(s1a) && isOpenAir(s1b)) score += 2;
        if (isAdjacentToBuild(s1a) || isAdjacentToBuild(s1b)) score -= 1;
      }
      if (isProtectedOrBlocked(s1c)) score -= 4;
      if (isProtectedOrBlocked(s2a) || isProtectedOrBlocked(s2b)) {
        score -= 8;
      } else {
        score += 3;
        if (isOpenAir(s2a) && isOpenAir(s2b)) score += 5;
        if (isAdjacentToBuild(s2a) || isAdjacentToBuild(s2b)) score -= 1;
      }
      if (isSolidNonHazardWall(s2Floor)) score += 2;
      if (isOpenAir(s3a) && isOpenAir(s3b)) score += 3;
      if (score > bestScore) {
        bestScore = score;
        chosenDir = [dx, dz];
      }
    }
    let exitTarget = [shaftX, surfaceY, shaftZ];
    if (chosenDir) {
      const [dx, dz] = chosenDir;
      await digBlockSafe(shaftX + dx, footY + 1, shaftZ + dz, { allowNearBuildNatural: true });
      await digBlockSafe(shaftX + dx, footY + 2, shaftZ + dz, { allowNearBuildNatural: true });
      await digBlockSafe(shaftX + dx, footY + 3, shaftZ + dz, { allowNearBuildNatural: true });
      await digBlockSafe(shaftX + dx * 2, footY + 2, shaftZ + dz * 2, { allowNearBuildNatural: true });
      await digBlockSafe(shaftX + dx * 2, footY + 3, shaftZ + dz * 2, { allowNearBuildNatural: true });
      await digBlockSafe(shaftX + dx * 2, footY + 4, shaftZ + dz * 2, { allowNearBuildNatural: true });
      exitTarget = [shaftX + dx * 2, footY + 2, shaftZ + dz * 2];
    }
    let gotoFailed = false;
    if (typeof gotoGoal === "function" && !signal?.aborted) {
      try {
        await gotoGoal(new GoalNear(exitTarget[0], exitTarget[1], exitTarget[2], 1), signal);
      } catch {
        gotoFailed = true;
      }
    }
    const afterY = Number(bot.entity?.position?.y);
    const reachedSurface = !gotoFailed || (Number.isFinite(afterY) && afterY >= surfaceY - 0.5);
    return { ok: reachedSurface, gotoFailed, exitTarget };
  };

  if (effectiveMode === "exit") {
    const cap = Array.isArray(state.capPos) ? state.capPos : [bx, by + 2, bz];
    const exitSurfaceY = cap[1] + 1;
    // 1. Open roof cap above head (allow digging own roof cap even if sealed with cobble/planks)
    await digBlockSafe(cap[0], cap[1], cap[2], { allowProtected: true });
    await digBlockSafe(cap[0], cap[1] + 1, cap[2]);
    // Clear sheltered flag immediately once roof is opened so a slow walk-out never leaves it stuck active.
    state.active = false;
    state.capPos = null;
    state.holePos = null;
    state.surfaceY = null;
    // 2. Carve a safe 2-step staircase out toward the clearest, hazard/build-free cardinal direction
    const exitRes = await carveStaircaseOut(bx, by, bz, exitSurfaceY);
    if (signal?.aborted) {
      return {
        ok: false,
        mode: "exit",
        sheltered: false,
        reason: "mc_goal_cancelled",
        summary: "离开掩体已取消",
      };
    }
    if (!exitRes.ok) {
      return {
        ok: false,
        mode: "exit",
        sheltered: false,
        reason: "shelter_exit_failed",
        summary: "已挖开封顶但未能走出掩体",
      };
    }

    return {
      ok: true,
      mode: "exit",
      sheltered: false,
      summary: "已挖开封顶并离开夜间应急掩体",
    };
  }

  // effectiveMode === "enter"
  if (state.active) {
    return {
      ok: true,
      mode: "enter",
      sheltered: true,
      shelter_pos: state.holePos || [bx, by, bz],
      summary: "当前已在应急掩体内安全躲避",
    };
  }

  const feetBlk = bot.blockAt(vec3(bx, by, bz));
  if (bot.entity?.isInWater || isHazardousBlock(feetBlk)) {
    return {
      ok: false,
      mode: "enter",
      sheltered: false,
      reason: "unsafe_shelter_ground",
      summary: "当前位于水域或危险方块上，无法就地建掩体",
    };
  }

  const pickBestCapItem = () => {
    const items = getInventoryItems(bot).filter((it) =>
      SHELTER_CAP_BLOCKS.has(extractCanonicalItemName(it)),
    );
    if (items.length === 0) return null;
    // Prefer harvestable pure natural blocks (dirt/granite) over cobblestone/planks so sealing
    // never burns crafting planks or plants player-build aura blocks inside the bot's own pit.
    const capRank = (it) => {
      const name = extractCanonicalItemName(it);
      const harvestPenalty = checkHarvestToolTier(bot, name).ok ? 0 : 100;
      const baseRank = SHELTER_CAP_PRIORITY.get(name) ?? (name.endsWith("_planks") ? 20 : 10);
      return harvestPenalty + baseRank;
    };
    items.sort((a, b) => capRank(a) - capRank(b));
    return items[0];
  };

  const countCapBlocks = () => {
    let total = 0;
    for (const it of getInventoryItems(bot)) {
      if (SHELTER_CAP_BLOCKS.has(extractCanonicalItemName(it))) {
        total += Math.max(0, Math.floor(Number(it.count ?? 1)));
      }
    }
    return total;
  };

  const capItem = pickBestCapItem();
  if (!capItem) {
    return {
      ok: false,
      mode: "enter",
      sheltered: false,
      reason: "no_shelter_blocks",
      summary: "背包缺少泥土/圆石/木板等非重力封顶方块",
    };
  }

  if (
    typeof bot.dig !== "function" ||
    typeof bot.equip !== "function" ||
    typeof bot.placeBlock !== "function"
  ) {
    return {
      ok: false,
      mode: "enter",
      sheltered: false,
      reason: "shelter_unavailable",
      summary: "当前客户端不支持挖建掩体",
    };
  }

  const cardinalOffsets = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ];

  const isProtectedShelterDigTarget = (blk, posTuple) => {
    const name = normalizeCanonicalItemId(blk?.name);
    if (!name) return false;
    const pos = blk?.position || posTuple;
    if (name === "cobblestone" || name === "cobbled_deepslate") {
      if (
        isPlayerBuildSignatureBlock(name, pos, ownPlacedPositions) ||
        isNearPlayerStructure(bot, pos, { ignorePositions: ownPlacedPositions })
      ) {
        return true;
      }
    }
    return isNearPlayerStructure(bot, pos, { ignorePositions: ownPlacedPositions });
  };

  const validateDeepShaft = (sx, sy, sz) => {
    const b1 = bot.blockAt(vec3(sx, sy - 1, sz));
    const b2 = bot.blockAt(vec3(sx, sy - 2, sz));
    const b3 = bot.blockAt(vec3(sx, sy - 3, sz));
    const floor4 = bot.blockAt(vec3(sx, sy - 4, sz));
    const digTargets = [b1, b2, b3];
    for (let i = 0; i < digTargets.length; i += 1) {
      const blk = digTargets[i];
      const name = normalizeCanonicalItemId(blk?.name);
      if (!name || !SHELTER_DIGGABLE_TERRAIN.has(name)) {
        return {
          ok: false,
          reason: "unsafe_shelter_ground",
          summary: "脚下非自然泥土/石质地面，跳过挖坑以防破坏建筑",
        };
      }
      if (isProtectedShelterDigTarget(blk, [sx, sy - 1 - i, sz])) {
        return {
          ok: false,
          reason: "protected_player_structure",
          summary: "脚下临近或属于玩家建筑，禁止挖掩体破坏建筑",
        };
      }
      const tierCheck = checkHarvestToolTier(bot, name);
      if (!tierCheck.ok) {
        return {
          ok: false,
          reason: "tool_tier_too_low",
          required_tool: tierCheck.requiredTool,
          summary: `脚下是${name}，需要至少${tierCheck.requiredTool}才能挖掩体`,
        };
      }
    }
    if (!isSolidNonHazardWall(floor4)) {
      return {
        ok: false,
        reason: "unsafe_shelter_ground",
        summary: "脚下可能中空或临近危险方块，放弃挖掩体",
      };
    }
    for (const dy of [-1, -2, -3]) {
      for (const [dx, dz] of cardinalOffsets) {
        const sideBlk = bot.blockAt(vec3(sx + dx, sy + dy, sz + dz));
        if (isHazardousBlock(sideBlk)) {
          return {
            ok: false,
            reason: "unsafe_shelter_ground",
            summary: "周边存在水域或岩浆，放弃挖掩体",
          };
        }
      }
    }
    const anchorCandidates = [];
    for (const [dx, dz] of cardinalOffsets) {
      const wall = bot.blockAt(vec3(sx + dx, sy - 1, sz + dz));
      if (isSolidNonHazardWall(wall)) {
        anchorCandidates.push({ dx, dz, face: vec3(-dx, 0, -dz) });
      }
    }
    if (anchorCandidates.length === 0) {
      return {
        ok: false,
        reason: "no_shelter_wall_anchor",
        summary: "周围缺少可封顶的实体侧壁",
      };
    }
    return {
      ok: true,
      depth: 3,
      digTargets,
      anchorCandidates,
      rimCandidates: [],
      capY: sy - 1,
      footY: sy - 3,
    };
  };

  const validateShallowShaft = (sx, sy, sz) => {
    const b1 = bot.blockAt(vec3(sx, sy - 1, sz));
    const b2 = bot.blockAt(vec3(sx, sy - 2, sz));
    const floor3 = bot.blockAt(vec3(sx, sy - 3, sz));
    const digTargets = [b1, b2];
    for (let i = 0; i < digTargets.length; i += 1) {
      const blk = digTargets[i];
      const name = normalizeCanonicalItemId(blk?.name);
      if (!name || !SHELTER_DIGGABLE_TERRAIN.has(name)) {
        return { ok: false, reason: "unsafe_shelter_ground" };
      }
      if (isProtectedShelterDigTarget(blk, [sx, sy - 1 - i, sz])) {
        return { ok: false, reason: "protected_player_structure" };
      }
      const tierCheck = checkHarvestToolTier(bot, name);
      if (!tierCheck.ok) {
        return {
          ok: false,
          reason: "tool_tier_too_low",
          required_tool: tierCheck.requiredTool,
        };
      }
    }
    if (!isSolidNonHazardWall(floor3)) {
      return { ok: false, reason: "unsafe_shelter_ground" };
    }
    for (const dy of [-1, -2]) {
      for (const [dx, dz] of cardinalOffsets) {
        const sideBlk = bot.blockAt(vec3(sx + dx, sy + dy, sz + dz));
        if (isHazardousBlock(sideBlk) || !isSolidNonHazardWall(sideBlk)) {
          return { ok: false, reason: "unsafe_shelter_ground" };
        }
      }
    }
    // Roof cap sits at (sx, sy, sz). Either attach directly to an existing solid wall at sy,
    // or place 1 rim anchor block at (sx+dx, sy, sz+dz) on top of solid ground (sx+dx, sy-1, sz+dz).
    const anchorCandidates = [];
    const rimCandidates = [];
    for (const [dx, dz] of cardinalOffsets) {
      const wallAtSurface = bot.blockAt(vec3(sx + dx, sy, sz + dz));
      if (isSolidNonHazardWall(wallAtSurface)) {
        anchorCandidates.push({ dx, dz, face: vec3(-dx, 0, -dz) });
      } else {
        const wallName = normalizeCanonicalItemId(wallAtSurface?.name);
        const rimGround = bot.blockAt(vec3(sx + dx, sy - 1, sz + dz));
        if (
          (!wallAtSurface || !wallName || REPLACEABLE_BLOCKS.has(wallName)) &&
          isSolidNonHazardWall(rimGround)
        ) {
          rimCandidates.push({ dx, dz, face: vec3(-dx, 0, -dz) });
        }
      }
    }
    if (anchorCandidates.length === 0 && (rimCandidates.length === 0 || countCapBlocks() < 2)) {
      return { ok: false, reason: "no_shelter_wall_anchor" };
    }
    return {
      ok: true,
      depth: 2,
      digTargets,
      anchorCandidates,
      rimCandidates,
      capY: sy,
      footY: sy - 2,
    };
  };

  const canStandAt = (cx, cy, cz) => {
    const f = bot.blockAt(vec3(cx, cy, cz));
    const h = bot.blockAt(vec3(cx, cy + 1, cz));
    const g = bot.blockAt(vec3(cx, cy - 1, cz));
    const fOk = !f || REPLACEABLE_BLOCKS.has(normalizeCanonicalItemId(f.name));
    const hOk = !h || REPLACEABLE_BLOCKS.has(normalizeCanonicalItemId(h.name));
    return fOk && hOk && !isHazardousBlock(f) && isSolidNonHazardWall(g);
  };

  const findNearbySpot = (validator) => {
    let best = null;
    for (let r = 1; r <= 4; r += 1) {
      for (let dx = -r; dx <= r; dx += 1) {
        for (let dz = -r; dz <= r; dz += 1) {
          if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
          for (const dy of [0, -1, 1]) {
            const cx = bx + dx;
            const cy = by + dy;
            const cz = bz + dz;
            if (!canStandAt(cx, cy, cz)) continue;
            const check = validator(cx, cy, cz);
            if (check.ok) {
              const dist = Math.hypot(dx, dy, dz);
              if (!best || dist < best.dist) {
                best = { x: cx, y: cy, z: cz, dist, plan: check };
              }
            }
          }
        }
      }
      if (best) return best;
    }
    return null;
  };

  const walkToNearbyShelterSpot = async (spot) => {
    const spotGoal =
      typeof GoalBlock === "function"
        ? new GoalBlock(spot.x, spot.y, spot.z)
        : new GoalNear(spot.x, spot.y, spot.z, 0);
    const subCtrl = new AbortController();
    const onParentAbort = () => subCtrl.abort();
    signal?.addEventListener?.("abort", onParentAbort, { once: true });
    let subTimer = null;
    try {
      await Promise.race([
        gotoGoal(spotGoal, subCtrl.signal),
        new Promise((_, reject) => {
          subTimer = setTimeout(() => {
            subCtrl.abort();
            reject(new Error("shelter_spot_walk_timeout"));
          }, 4_000);
        }),
      ]);
    } finally {
      if (subTimer) clearTimeout(subTimer);
      signal?.removeEventListener?.("abort", onParentAbort);
    }
  };

  let sx = bx;
  let sy = by;
  let sz = bz;
  let plan = validateDeepShaft(sx, sy, sz);
  const initialFailure = plan;

  if (!plan.ok && typeof gotoGoal === "function" && !signal?.aborted) {
    const nearbyDeep = findNearbySpot(validateDeepShaft);
    if (nearbyDeep) {
      try {
        await walkToNearbyShelterSpot(nearbyDeep);
      } catch {
        // Check landed position even on partial walk before falling through to shallow fallback
      }
      const movedPos = bot.entity?.position;
      if (movedPos && !signal?.aborted) {
        const nx = Math.floor(movedPos.x);
        const ny = Math.floor(movedPos.y);
        const nz = Math.floor(movedPos.z);
        const recheck = validateDeepShaft(nx, ny, nz);
        if (recheck.ok) {
          sx = nx;
          sy = ny;
          sz = nz;
          plan = recheck;
        }
      }
    }
  }

  if (!plan.ok) {
    const curPos = bot.entity?.position || origin;
    sx = Math.floor(curPos.x);
    sy = Math.floor(curPos.y);
    sz = Math.floor(curPos.z);
    const shallowHere = validateShallowShaft(sx, sy, sz);
    if (shallowHere.ok) {
      plan = shallowHere;
    } else if (typeof gotoGoal === "function" && !signal?.aborted) {
      const nearbyShallow = findNearbySpot(validateShallowShaft);
      if (nearbyShallow) {
        try {
          await walkToNearbyShelterSpot(nearbyShallow);
        } catch {
          // Check landed position even on partial walk
        }
        const movedPos = bot.entity?.position;
        if (movedPos && !signal?.aborted) {
          const nx = Math.floor(movedPos.x);
          const ny = Math.floor(movedPos.y);
          const nz = Math.floor(movedPos.z);
          const recheck = validateShallowShaft(nx, ny, nz);
          if (recheck.ok) {
            sx = nx;
            sy = ny;
            sz = nz;
            plan = recheck;
          }
        }
      }
    }
  }

  if (!plan.ok) {
    return {
      ok: false,
      mode: "enter",
      sheltered: false,
      reason: initialFailure.reason || "unsafe_shelter_ground",
      ...(initialFailure.required_tool ? { required_tool: initialFailure.required_tool } : {}),
      summary: initialFailure.summary || "当前地面不适合挖建掩体",
    };
  }

  // Dig vertical shaft (3-deep standard or 2-deep shallow fallback; zero fall damage)
  let dugCount = 0;
  for (const blk of plan.digTargets) {
    if (signal?.aborted) {
      return { ok: false, mode: "enter", sheltered: false, reason: "mc_goal_cancelled", summary: "掩体已取消" };
    }
    if (!bot.entity?.isInWater) {
      clearBotControlStates(bot);
      await waitForStableGround(bot, {
        signal,
        timeoutMs: settleTimeoutMs > 0 ? Math.min(650, settleTimeoutMs) : 0,
        pollMs: Math.max(10, settlePollMs),
      });
    }
    if (signal?.aborted) {
      return { ok: false, mode: "enter", sheltered: false, reason: "mc_goal_cancelled", summary: "掩体已取消" };
    }
    if (autoEquip) {
      await equipBestHarvestTool(bot, blk);
    }
    try {
      await bot.dig(blk);
      dugCount += 1;
    } catch {
      if (dugCount >= 2) {
        const curFootY = Math.min(sy - dugCount, Math.floor(Number(bot.entity?.position?.y ?? sy - dugCount)));
        await carveStaircaseOut(sx, curFootY, sz, sy);
      }
      return {
        ok: false,
        mode: "enter",
        sheltered: false,
        reason: "shelter_dig_failed",
        summary: "挖掘应急掩体失败",
      };
    }
  }

  if (signal?.aborted) {
    return { ok: false, mode: "enter", sheltered: false, reason: "mc_goal_cancelled", summary: "掩体已取消" };
  }

  // Wait for gravity settlement to the bottom of the shaft before placing roof cap,
  // otherwise the player's own head hitbox still overlaps the cap cell and rejects placeBlock.
  const landed = await waitForShaftLanding(bot, plan.footY, {
    signal,
    timeoutMs: settleTimeoutMs,
    pollMs: settlePollMs,
  });

  if (signal?.aborted) {
    return { ok: false, mode: "enter", sheltered: false, reason: "mc_goal_cancelled", summary: "掩体已取消" };
  }
  if (!landed) {
    const curFootY = Math.min(plan.footY, Math.floor(Number(bot.entity?.position?.y ?? plan.footY)));
    if (curFootY < sy - 1) {
      await carveStaircaseOut(sx, curFootY, sz, sy);
    }
    return {
      ok: false,
      mode: "enter",
      sheltered: false,
      reason: "shelter_landing_failed",
      summary: "未能稳定落入掩体底部，已放弃封顶",
    };
  }

  // Seal roof cap at (sx, plan.capY, sz) — try existing solid side wall anchors first,
  // and for shallow 2-deep shafts place 1 rim anchor block at surface height if needed.
  const freshCapItem = pickBestCapItem() || capItem;
  let sealed = false;
  try {
    await bot.equip(freshCapItem, "hand");
    for (const { dx, dz, face } of plan.anchorCandidates) {
      const liveWall = bot.blockAt(vec3(sx + dx, plan.capY, sz + dz));
      if (!isSolidNonHazardWall(liveWall)) continue;
      if (typeof bot.lookAt === "function" && liveWall.position) {
        try {
          await bot.lookAt(
            vec3(
              liveWall.position.x + 0.5 + face.x * 0.5,
              liveWall.position.y + 0.5,
              liveWall.position.z + 0.5 + face.z * 0.5,
            ),
            true,
          );
        } catch {
          // Ignore lookAt errors
        }
      }
      try {
        await bot.placeBlock(liveWall, face);
        sealed = true;
        break;
      } catch {
        // Try next solid side wall anchor
      }
    }

    if (!sealed && plan.depth === 2 && plan.rimCandidates.length > 0) {
      for (const { dx, dz, face } of plan.rimCandidates) {
        const rimGround = bot.blockAt(vec3(sx + dx, sy - 1, sz + dz));
        if (!isSolidNonHazardWall(rimGround)) continue;
        try {
          const rimItem = pickBestCapItem() || freshCapItem;
          await bot.equip(rimItem, "hand");
          if (typeof bot.lookAt === "function") {
            try {
              await bot.lookAt(vec3(sx + dx + 0.5, sy, sz + dz + 0.5), true);
            } catch {
              // Ignore lookAt errors
            }
          }
          await bot.placeBlock(rimGround, vec3(0, 1, 0));
          const liveRim = bot.blockAt(vec3(sx + dx, sy, sz + dz)) || {
            name: extractCanonicalItemName(rimItem) || "dirt",
            position: vec3(sx + dx, sy, sz + dz),
            boundingBox: "block",
          };
          const capItem2 = pickBestCapItem() || freshCapItem;
          await bot.equip(capItem2, "hand");
          if (typeof bot.lookAt === "function") {
            try {
              await bot.lookAt(
                vec3(sx + dx + 0.5 + face.x * 0.5, sy + 0.5, sz + dz + 0.5 + face.z * 0.5),
                true,
              );
            } catch {
              // Ignore lookAt errors
            }
          }
          await bot.placeBlock(liveRim, face);
          sealed = true;
          break;
        } catch {
          // Try next rim anchor candidate
        }
      }
    }
  } catch {
    sealed = false;
  }

  if (!sealed) {
    // Never leave the bot trapped in an unsealed open shaft: carve staircase out to surface.
    const curFootY = Math.min(plan.footY, Math.floor(Number(bot.entity?.position?.y ?? plan.footY)));
    await carveStaircaseOut(sx, curFootY, sz, sy);
    return {
      ok: false,
      mode: "enter",
      sheltered: false,
      escaped: true,
      reason: "shelter_seal_failed",
      summary: "掩体封顶失败，已自动挖出逃生台阶返回地面",
    };
  }

  state.active = true;
  state.capPos = [sx, plan.capY, sz];
  state.holePos = [sx, plan.footY, sz];
  state.surfaceY = sy;
  return {
    ok: true,
    mode: "enter",
    sheltered: true,
    shallow: plan.depth === 2,
    shelter_pos: state.holePos,
    cap_pos: state.capPos,
    summary: `已就地挖好1x1x2应急掩体并封顶(${state.holePos.join(",")})，安全苟到天亮`,
  };
}
