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
  "packed_mud",
  "moss_block",
  "mycelium",
  "stone",
  "cobblestone",
  "andesite",
  "diorite",
  "granite",
  "tuff",
  "calcite",
  "dripstone_block",
  "deepslate",
  "cobbled_deepslate",
  "gravel",
  "sand",
  "red_sand",
  "sandstone",
  "red_sandstone",
  "terracotta",
  "red_terracotta",
  "clay",
  "snow_block",
  "netherrack",
  "soul_sand",
  "soul_soil",
  "basalt",
  "blackstone",
  "coal_ore",
  "copper_ore",
  "deepslate_coal_ore",
  "deepslate_copper_ore",
]);

const SHELTER_FIRE_LAVA_HAZARDS = new Set([
  "lava",
  "flowing_lava",
  "fire",
  "soul_fire",
  "magma_block",
  "cactus",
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
    aboveGround: false,
    placedBlocks: [],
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
    onPlacedPos = null,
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
    if (state.aboveGround) {
      // Above-ground emergency phantom roof / bunker: remove placed roof/walls safely
      const toRemove = [];
      const seenRemove = new Set();
      const pushRemove = (pos) => {
        if (!Array.isArray(pos) || pos.length < 3) return;
        const key = `${pos[0]},${pos[1]},${pos[2]}`;
        if (seenRemove.has(key)) return;
        seenRemove.add(key);
        toRemove.push(pos);
      };
      pushRemove(cap);
      if (Array.isArray(state.placedBlocks)) {
        for (const p of state.placedBlocks) pushRemove(p);
      }
      for (const pos of toRemove) {
        if (signal?.aborted) break;
        await digBlockSafe(pos[0], pos[1], pos[2], { allowProtected: true });
      }
      if (signal?.aborted) {
        return {
          ok: false,
          mode: "exit",
          sheltered: Boolean(state.active),
          reason: "mc_goal_cancelled",
          summary: "离开掩体已取消",
        };
      }
      state.active = false;
      state.capPos = null;
      state.holePos = null;
      state.surfaceY = null;
      state.aboveGround = false;
      state.placedBlocks = [];
      return {
        ok: true,
        mode: "exit",
        sheltered: false,
        above_ground: true,
        summary: "已拆除地面应急掩体并恢复活动",
      };
    }

    const exitSurfaceY = Number.isFinite(state.surfaceY) ? state.surfaceY : cap[1] + 1;
    // 1. Open roof cap above head (allow digging own roof cap even if sealed with cobble/planks)
    await digBlockSafe(cap[0], cap[1], cap[2], { allowProtected: true });
    await digBlockSafe(cap[0], cap[1] + 1, cap[2]);
    // 2. Carve a safe 2-step staircase out toward the clearest, hazard/build-free cardinal direction.
    // Keep state.active intact until the bot actually exits so failed exits do not orphan the bot in a pit.
    const exitRes = await carveStaircaseOut(bx, by, bz, exitSurfaceY);
    if (signal?.aborted) {
      return {
        ok: false,
        mode: "exit",
        sheltered: Boolean(state.active),
        reason: "mc_goal_cancelled",
        summary: "离开掩体已取消",
      };
    }
    if (!exitRes.ok) {
      return {
        ok: false,
        mode: "exit",
        sheltered: true,
        reason: "shelter_exit_failed",
        summary: "已挖开封顶但未能走出掩体，仍留在掩体内",
      };
    }

    state.active = false;
    state.capPos = null;
    state.holePos = null;
    state.surfaceY = null;
    state.aboveGround = false;
    state.placedBlocks = [];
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

  const canStandAt = (cx, cy, cz) => {
    const f = bot.blockAt(vec3(cx, cy, cz));
    const h = bot.blockAt(vec3(cx, cy + 1, cz));
    const g = bot.blockAt(vec3(cx, cy - 1, cz));
    const fOk = !f || REPLACEABLE_BLOCKS.has(normalizeCanonicalItemId(f.name));
    const hOk = !h || REPLACEABLE_BLOCKS.has(normalizeCanonicalItemId(h.name));
    return fOk && hOk && !isHazardousBlock(f) && !isHazardousBlock(h) && isSolidNonHazardWall(g);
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

  let curBx = bx;
  let curBy = by;
  let curBz = bz;
  let feetBlk = bot.blockAt(vec3(curBx, curBy, curBz));
  if (bot.entity?.isInWater || isHazardousBlock(feetBlk)) {
    // Attempt to step onto nearby dry solid land (r = 1..8) before aborting!
    if (typeof gotoGoal === "function" && !signal?.aborted) {
      let drySpot = null;
      for (let r = 1; r <= 8 && !drySpot; r += 1) {
        for (let dx = -r; dx <= r; dx += 1) {
          for (let dz = -r; dz <= r; dz += 1) {
            if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
            for (const dy of [0, 1, -1, 2]) {
              const cx = curBx + dx;
              const cy = curBy + dy;
              const cz = curBz + dz;
              if (!canStandAt(cx, cy, cz)) continue;
              const dist = Math.hypot(dx, dy, dz);
              if (!drySpot || dist < drySpot.dist) {
                drySpot = { x: cx, y: cy, z: cz, dist };
              }
            }
          }
        }
      }
      if (drySpot) {
        try {
          await walkToNearbyShelterSpot(drySpot);
        } catch {
          // Re-check actual landed position below
        }
        const moved = bot.entity?.position;
        if (moved) {
          curBx = Math.floor(moved.x);
          curBy = Math.floor(moved.y);
          curBz = Math.floor(moved.z);
          feetBlk = bot.blockAt(vec3(curBx, curBy, curBz));
        }
      }
    }
    if (bot.entity?.isInWater || isHazardousBlock(feetBlk)) {
      return {
        ok: false,
        mode: "enter",
        sheltered: false,
        reason: "unsafe_shelter_ground",
        summary: "当前位于水域或危险方块上，无法就地建掩体",
      };
    }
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
    // At feet level (sy - 2), require all 4 solid non-hazard walls.
    // At head level (sy - 1), allow up to 2 open replaceable walls on slopes if we can patch them.
    const patchWalls = [];
    for (const [dx, dz] of cardinalOffsets) {
      const lowerSide = bot.blockAt(vec3(sx + dx, sy - 2, sz + dz));
      if (isHazardousBlock(lowerSide) || !isSolidNonHazardWall(lowerSide)) {
        return { ok: false, reason: "unsafe_shelter_ground" };
      }
      const upperSide = bot.blockAt(vec3(sx + dx, sy - 1, sz + dz));
      if (isHazardousBlock(upperSide)) {
        return { ok: false, reason: "unsafe_shelter_ground" };
      }
      if (!isSolidNonHazardWall(upperSide)) {
        const upperName = normalizeCanonicalItemId(upperSide?.name);
        if (upperSide && upperName && !REPLACEABLE_BLOCKS.has(upperName)) {
          return { ok: false, reason: "unsafe_shelter_ground" };
        }
        patchWalls.push({ dx, dz });
      }
    }
    if (patchWalls.length > 2) {
      return { ok: false, reason: "unsafe_shelter_ground" };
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
    const baseCapBlocksNeeded = anchorCandidates.length > 0 ? 1 : 2;
    if (
      (anchorCandidates.length === 0 && rimCandidates.length === 0) ||
      countCapBlocks() < baseCapBlocksNeeded + patchWalls.length
    ) {
      return { ok: false, reason: "no_shelter_wall_anchor" };
    }
    return {
      ok: true,
      depth: 2,
      digTargets,
      anchorCandidates,
      rimCandidates,
      patchWalls,
      capY: sy,
      footY: sy - 2,
    };
  };

  const findNearbySpots = (validator, { maxRadius = 6, maxCandidates = 3 } = {}) => {
    const found = [];
    for (let r = 1; r <= maxRadius; r += 1) {
      for (let dx = -r; dx <= r; dx += 1) {
        for (let dz = -r; dz <= r; dz += 1) {
          if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
          for (const dy of [0, -1, 1]) {
            const cx = curBx + dx;
            const cy = curBy + dy;
            const cz = curBz + dz;
            if (!canStandAt(cx, cy, cz)) continue;
            const check = validator(cx, cy, cz);
            if (check.ok) {
              found.push({ x: cx, y: cy, z: cz, dist: Math.hypot(dx, dy, dz), plan: check });
            }
          }
        }
      }
      if (found.length >= maxCandidates) break;
    }
    found.sort((a, b) => a.dist - b.dist);
    return found.slice(0, maxCandidates);
  };

  const hasImmediateFireOrLavaHazard = (cx, cy, cz) => {
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dz = -1; dz <= 1; dz += 1) {
        for (const dy of [-2, -1, 0, 1, 2]) {
          const blk = bot.blockAt(vec3(cx + dx, cy + dy, cz + dz));
          const name = normalizeCanonicalItemId(blk?.name);
          if (name && SHELTER_FIRE_LAVA_HAZARDS.has(name)) {
            return true;
          }
        }
      }
    }
    return false;
  };

  const tryBuildAboveGroundBunker = async (cx, cy, cz) => {
    if (signal?.aborted) return null;
    if (hasImmediateFireOrLavaHazard(cx, cy, cz)) return null;
    if (isNearPlayerStructure(bot, [cx, cy, cz], { ignorePositions: ownPlacedPositions })) return null;
    const floorBlk = bot.blockAt(vec3(cx, cy - 1, cz));
    if (!isSolidNonHazardWall(floorBlk)) return null;
    const capSpot = bot.blockAt(vec3(cx, cy + 2, cz));
    const capSpotName = normalizeCanonicalItemId(capSpot?.name);
    if (capSpot && capSpotName && !REPLACEABLE_BLOCKS.has(capSpotName)) {
      return null;
    }

    const placedPositions = [];
    const recordPlaced = (pos) => {
      placedPositions.push(pos);
      if (typeof onPlacedPos === "function") {
        try {
          onPlacedPos(pos);
        } catch {
          // Ignore callback errors
        }
      }
    };
    const isReplaceableOrEmpty = (blk) => {
      if (!blk) return true;
      const n = normalizeCanonicalItemId(blk.name);
      return !n || REPLACEABLE_BLOCKS.has(n);
    };

    const placeOneBlock = async (refBlk, faceVec, targetPos) => {
      const item = pickBestCapItem();
      if (!item) return false;
      await bot.equip(item, "hand");
      if (typeof bot.lookAt === "function") {
        try {
          await bot.lookAt(vec3(targetPos[0] + 0.5, targetPos[1] + 0.5, targetPos[2] + 0.5), true);
        } catch {
          // Ignore lookAt errors
        }
      }
      await bot.placeBlock(refBlk, faceVec);
      recordPlaced(targetPos);
      return true;
    };

    // Option A: attach roof cap at (cx, cy+2, cz) directly to an existing solid wall at cy+2
    let roofPlaced = false;
    for (const [dx, dz] of cardinalOffsets) {
      const wall = bot.blockAt(vec3(cx + dx, cy + 2, cz + dz));
      if (!isSolidNonHazardWall(wall)) continue;
      try {
        if (await placeOneBlock(wall, vec3(-dx, 0, -dz), [cx, cy + 2, cz])) {
          roofPlaced = true;
          break;
        }
      } catch {
        // Try next wall
      }
    }

    // Option B: build a side pillar (cy..cy+2) on a solid cardinal floor, then cap (cx, cy+2, cz)
    if (!roofPlaced && countCapBlocks() >= 2) {
      for (const [dx, dz] of cardinalOffsets) {
        const px = cx + dx;
        const pz = cz + dz;
        const pFloor = bot.blockAt(vec3(px, cy - 1, pz));
        if (!isSolidNonHazardWall(pFloor)) continue;
        const b0 = bot.blockAt(vec3(px, cy, pz));
        const b1 = bot.blockAt(vec3(px, cy + 1, pz));
        const b2 = bot.blockAt(vec3(px, cy + 2, pz));
        if (isHazardousBlock(b0) || isHazardousBlock(b1) || isHazardousBlock(b2)) continue;
        const need0 = !isSolidNonHazardWall(b0);
        const need1 = !isSolidNonHazardWall(b1);
        const need2 = !isSolidNonHazardWall(b2);
        if ((need0 && !isReplaceableOrEmpty(b0)) || (need1 && !isReplaceableOrEmpty(b1)) || (need2 && !isReplaceableOrEmpty(b2))) {
          continue;
        }
        const needed = (need0 ? 1 : 0) + (need1 ? 1 : 0) + (need2 ? 1 : 0) + 1;
        if (countCapBlocks() < needed) continue;

        try {
          let support = pFloor;
          if (need0) {
            await placeOneBlock(support, vec3(0, 1, 0), [px, cy, pz]);
            support = bot.blockAt(vec3(px, cy, pz)) || { name: "dirt", position: vec3(px, cy, pz), boundingBox: "block" };
          } else {
            support = b0;
          }
          if (need1) {
            await placeOneBlock(support, vec3(0, 1, 0), [px, cy + 1, pz]);
            support = bot.blockAt(vec3(px, cy + 1, pz)) || { name: "dirt", position: vec3(px, cy + 1, pz), boundingBox: "block" };
          } else {
            support = b1;
          }
          if (need2) {
            await placeOneBlock(support, vec3(0, 1, 0), [px, cy + 2, pz]);
            support = bot.blockAt(vec3(px, cy + 2, pz)) || { name: "dirt", position: vec3(px, cy + 2, pz), boundingBox: "block" };
          } else {
            support = b2;
          }
          await placeOneBlock(support, vec3(-dx, 0, -dz), [cx, cy + 2, cz]);
          roofPlaced = true;
          break;
        } catch {
          // Try next cardinal direction
        }
      }
    }

    if (!roofPlaced) return null;

    // Best-effort side shield walls at cy & cy+1 around bot if spare cap blocks remain
    for (const [dx, dz] of cardinalOffsets) {
      if (signal?.aborted || countCapBlocks() < 1) break;
      const wx = cx + dx;
      const wz = cz + dz;
      const wFloor = bot.blockAt(vec3(wx, cy - 1, wz));
      if (!isSolidNonHazardWall(wFloor)) continue;
      const w0 = bot.blockAt(vec3(wx, cy, wz));
      let baseSupport = w0;
      if (!isSolidNonHazardWall(w0) && isReplaceableOrEmpty(w0) && !isHazardousBlock(w0)) {
        try {
          if (await placeOneBlock(wFloor, vec3(0, 1, 0), [wx, cy, wz])) {
            baseSupport = bot.blockAt(vec3(wx, cy, wz)) || { name: "dirt", position: vec3(wx, cy, wz), boundingBox: "block" };
          }
        } catch {
          continue;
        }
      }
      if (countCapBlocks() >= 1 && isSolidNonHazardWall(baseSupport)) {
        const w1 = bot.blockAt(vec3(wx, cy + 1, wz));
        if (!isSolidNonHazardWall(w1) && isReplaceableOrEmpty(w1) && !isHazardousBlock(w1)) {
          try {
            await placeOneBlock(baseSupport, vec3(0, 1, 0), [wx, cy + 1, wz]);
          } catch {
            // Optional upper wall
          }
        }
      }
    }

    state.active = true;
    state.aboveGround = true;
    state.capPos = [cx, cy + 2, cz];
    state.holePos = [cx, cy, cz];
    state.surfaceY = cy;
    state.placedBlocks = placedPositions;
    return {
      ok: true,
      mode: "enter",
      sheltered: true,
      above_ground: true,
      shelter_pos: state.holePos,
      cap_pos: state.capPos,
      placed_positions: placedPositions,
      summary: `地面不适合深挖，已在(${state.holePos.join(",")})搭好头顶防幻翼应急顶棚与掩体`,
    };
  };

  let sx = curBx;
  let sy = curBy;
  let sz = curBz;
  let plan = validateDeepShaft(sx, sy, sz);
  const initialFailure = plan;

  if (!plan.ok && typeof gotoGoal === "function" && !signal?.aborted) {
    const nearbyDeeps = findNearbySpots(validateDeepShaft, { maxRadius: 6, maxCandidates: 3 });
    for (const spot of nearbyDeeps) {
      if (signal?.aborted) break;
      try {
        await walkToNearbyShelterSpot(spot);
      } catch {
        // Check landed position even on partial walk before trying next candidate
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
          break;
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
      const nearbyShallows = findNearbySpots(validateShallowShaft, { maxRadius: 6, maxCandidates: 3 });
      for (const spot of nearbyShallows) {
        if (signal?.aborted) break;
        try {
          await walkToNearbyShelterSpot(spot);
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
            break;
          }
        }
      }
    }
  }

  // Emergency above-ground phantom roof / bunker fallback when underground shafts fail
  // (strictly skipped on protected player structures or beside lava/fire hazards).
  if (!plan.ok && initialFailure.reason !== "protected_player_structure" && !signal?.aborted) {
    const curPos = bot.entity?.position || origin;
    const ax = Math.floor(curPos.x);
    const ay = Math.floor(curPos.y);
    const az = Math.floor(curPos.z);
    const bunkerRes = await tryBuildAboveGroundBunker(ax, ay, az);
    if (bunkerRes) {
      return bunkerRes;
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

  // Patch any 1-2 open cardinal walls on shallow slope shafts before sealing roof cap
  const placedShaftPositions = [];
  if (Array.isArray(plan.patchWalls) && plan.patchWalls.length > 0) {
    for (const { dx, dz } of plan.patchWalls) {
      const support = bot.blockAt(vec3(sx + dx, sy - 2, sz + dz));
      if (!isSolidNonHazardWall(support)) continue;
      const patchItem = pickBestCapItem() || capItem;
      if (!patchItem) continue;
      try {
        await bot.equip(patchItem, "hand");
        if (typeof bot.lookAt === "function") {
          try {
            await bot.lookAt(vec3(sx + dx + 0.5, sy - 1 + 0.5, sz + dz + 0.5), true);
          } catch {
            // Ignore lookAt errors
          }
        }
        await bot.placeBlock(support, vec3(0, 1, 0));
        const pPos = [sx + dx, sy - 1, sz + dz];
        placedShaftPositions.push(pPos);
        if (typeof onPlacedPos === "function") {
          try {
            onPlacedPos(pPos);
          } catch {
            // Ignore callback errors
          }
        }
      } catch {
        // Best-effort side wall patch
      }
    }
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
  state.aboveGround = false;
  state.capPos = [sx, plan.capY, sz];
  state.holePos = [sx, plan.footY, sz];
  state.surfaceY = sy;
  state.placedBlocks = [...placedShaftPositions, [sx, plan.capY, sz]];
  if (typeof onPlacedPos === "function") {
    try {
      onPlacedPos([sx, plan.capY, sz]);
    } catch {
      // Ignore callback errors
    }
  }
  return {
    ok: true,
    mode: "enter",
    sheltered: true,
    shallow: plan.depth === 2,
    shelter_pos: state.holePos,
    cap_pos: state.capPos,
    placed_positions: state.placedBlocks,
    summary: `已就地挖好1x1x2应急掩体并封顶(${state.holePos.join(",")})，安全苟到天亮`,
  };
}
