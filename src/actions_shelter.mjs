import vec3 from "vec3";
import pathfinderPkg from "mineflayer-pathfinder";
import { normalizeCanonicalItemId } from "./protocol.mjs";
import { REPLACEABLE_BLOCKS, checkHarvestToolTier } from "./block_rules.mjs";
import {
  clearBotControlStates,
  isNearPlayerStructure,
  isPlayerBuildSignatureBlock,
} from "./navigation.mjs";
import { equipBestHarvestTool, extractCanonicalItemName } from "./survival.mjs";
import {
  SHELTER_CAP_BLOCKS,
  SHELTER_DIGGABLE_TERRAIN,
  createShelterState,
  findNearbyShelterSpots,
  findNearestDryShelterStandSpot,
  isHazardousBlock,
  isSolidNonHazardWall,
  parseShelterParams,
  pickBestCapItem,
  tryBuildAboveGroundBunker,
  validateDeepShaft,
  validateShallowShaft,
  waitForShaftLanding,
  waitForStableGround,
} from "./shelter_planning.mjs";

export { createShelterState, parseShelterParams, waitForStableGround } from "./shelter_planning.mjs";

const { goals } = pathfinderPkg;
const { GoalBlock, GoalNear } = goals;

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
      const drySpot = findNearestDryShelterStandSpot(bot, curBx, curBy, curBz, 8);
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

  const capItem = pickBestCapItem(bot);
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

  const checkDeep = (x, y, z) => validateDeepShaft(bot, x, y, z, ownPlacedPositions);
  const checkShallow = (x, y, z) => validateShallowShaft(bot, x, y, z, ownPlacedPositions);

  let sx = curBx;
  let sy = curBy;
  let sz = curBz;
  let plan = checkDeep(sx, sy, sz);
  const initialFailure = plan;

  if (!plan.ok && typeof gotoGoal === "function" && !signal?.aborted) {
    const nearbyDeeps = findNearbyShelterSpots(bot, curBx, curBy, curBz, checkDeep, {
      maxRadius: 6,
      maxCandidates: 3,
    });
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
        const recheck = checkDeep(nx, ny, nz);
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
    const shallowHere = checkShallow(sx, sy, sz);
    if (shallowHere.ok) {
      plan = shallowHere;
    } else if (typeof gotoGoal === "function" && !signal?.aborted) {
      const nearbyShallows = findNearbyShelterSpots(bot, curBx, curBy, curBz, checkShallow, {
        maxRadius: 6,
        maxCandidates: 3,
      });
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
          const recheck = checkShallow(nx, ny, nz);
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
    const bunkerRes = await tryBuildAboveGroundBunker(bot, ax, ay, az, {
      state,
      signal,
      ownPlacedPositions,
      onPlacedPos,
    });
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
      const patchItem = pickBestCapItem(bot) || capItem;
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
  const freshCapItem = pickBestCapItem(bot) || capItem;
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
          const rimItem = pickBestCapItem(bot) || freshCapItem;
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
          const capItem2 = pickBestCapItem(bot) || freshCapItem;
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
