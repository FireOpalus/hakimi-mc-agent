import vec3 from "vec3";
import * as combat from "./combat.mjs";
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
  checkShelter,
  createShelterState,
  placeShelterBlock,
  shelterDimension,
  findNearbyShelterSpots,
  findNearestDryShelterStandSpot,
  isHazardousBlock,
  isSolidNonHazardWall,
  parseShelterParams,
  pickBestCapItem,
  planAboveGroundBunker,
  tryBuildAboveGroundBunker,
  validateDeepShaft,
  validateShallowShaft,
  waitForShaftLanding,
  waitForStableGround,
} from "./shelter_planning.mjs";

export { createShelterState, parseShelterParams, waitForStableGround } from "./shelter_planning.mjs";

const { goals } = pathfinderPkg;
const { GoalBlock, GoalNear } = goals;

// The roof itself hides threats from normal line-of-sight checks. Only ignore
// enemies below the shaft floor, so a cave mob cannot trap us here all day.
export function shelterExitThreat(bot, combatState = null, nowMs = Date.now()) {
  const origin = bot.entity?.position;
  if (!origin) return "";
  for (const ent of Object.values(bot.entities || {})) {
    if (!ent?.position || ent === bot.entity || ent.position.y < origin.y - 1.5) continue;
    const cls = combat.classifyCombatEntity(ent, bot, combatState, nowMs);
    if (!["engageable", "creeper", "avoid"].includes(cls)) continue;
    const name = normalizeCanonicalItemId(String(ent.name || ""));
    if (name === "enderman" && !combat.isEndermanProvoked(ent, combatState, nowMs)) continue;
    const radius = cls === "creeper" ? Math.max(6, combat.CREEPER_EVADE_RADIUS) : 6;
    if (combat.distanceBetween(origin, ent.position) <= radius) return name || cls;
  }
  return "";
}

export async function executeShelterAction(
  bot,
  params,
  {
    signal = null,
    shelterState = null,
    climbed = false,
    combatState = null,
    nowMs = Date.now(),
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
  checkShelter(bot, state);
  let effectiveMode = parsed.mode;
  if (effectiveMode === "auto") {
    effectiveMode =
      state.exitPending || (state.active && (timeOfDay === "day" || timeOfDay === "sunrise")) ? "exit" : "enter";
  }

  const origin = bot.entity.position;
  const bx = Math.floor(origin.x);
  const by = Math.floor(origin.y);
  const bz = Math.floor(origin.z);

  const dim = shelterDimension(bot);
  const digBlockSafe = async (x, y, z, { onlyOwn = false } = {}) => {
    if (signal?.aborted || typeof bot.dig !== "function") return;
    const key = [x, y, z].join(",");
    const blk = bot.blockAt(vec3(x, y, z));
    const name = normalizeCanonicalItemId(blk?.name);
    if (!name || REPLACEABLE_BLOCKS.has(name) || isHazardousBlock(blk)) return;
    const canDig = () => {
      if (signal?.aborted || shelterDimension(bot) !== dim ||
          bot.blockAt(vec3(x, y, z))?.name !== name) return false;
      if (state.dimension === dim && state.owned.get(key) === name) return true;
      return !onlyOwn && SHELTER_DIGGABLE_TERRAIN.has(name) &&
        !isPlayerBuildSignatureBlock(name) &&
        !isNearPlayerStructure(bot, [x, y, z]);
    };
    if (!canDig()) return;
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
    if (!canDig()) return;
    try {
      await bot.dig(blk);
      state.owned.delete(key);
      ownPlacedPositions?.delete(key);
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
      await digBlockSafe(shaftX + dx, footY + 1, shaftZ + dz);
      await digBlockSafe(shaftX + dx, footY + 2, shaftZ + dz);
      await digBlockSafe(shaftX + dx, footY + 3, shaftZ + dz);
      await digBlockSafe(shaftX + dx * 2, footY + 2, shaftZ + dz * 2);
      await digBlockSafe(shaftX + dx * 2, footY + 3, shaftZ + dz * 2);
      await digBlockSafe(shaftX + dx * 2, footY + 4, shaftZ + dz * 2);
      exitTarget = [shaftX + dx * 2, footY + 2, shaftZ + dz * 2];
    }
    // On a downhill bank the second tread can be level with the first.
    // GoalNear at Y+2 also accepts Y+1, which used to report a failure
    // after the bot had landed on an open, dry surface. Target that exact
    // block only when the lower landing, support and sky are all known.
    const dryLowerExit = () => {
      if (!chosenDir) return false;
      const [x, , z] = exitTarget;
      const ground = bot.blockAt(vec3(x, footY, z));
      if (!isSolidNonHazardWall(ground) || ground.getProperties?.()?.waterlogged === true) return false;
      for (let dy = 1; dy <= 20 && footY + dy < 320; dy++) {
        const b = bot.blockAt(vec3(x, footY + dy, z));
        if (!b || !REPLACEABLE_BLOCKS.has(b.name)) return false;
      }
      return true;
    };
    const lower = dryLowerExit();
    if (lower) exitTarget[1] = footY + 1;
    let gotoFailed = false;
    if (typeof gotoGoal === "function" && !signal?.aborted) {
      try {
        const goal = lower ? new GoalBlock(...exitTarget) : new GoalNear(...exitTarget, 1);
        await gotoGoal(goal, signal);
        if (lower) await waitForStableGround(bot, { signal, timeoutMs: settleTimeoutMs });
      } catch {
        gotoFailed = true;
      }
    }
    const after = bot.entity?.position;
    const reachedSurface = after && (lower
      ? !signal?.aborted && bot.entity.onGround === true && !bot.entity.isInWater &&
        Math.floor(after.x) === exitTarget[0] && Math.floor(after.z) === exitTarget[2] &&
        Math.abs(after.y - exitTarget[1]) < 0.1 && dryLowerExit()
      : after.y >= surfaceY - 0.5 ||
        (after.y >= footY + 1.9 && (Math.floor(after.x) !== shaftX || Math.floor(after.z) !== shaftZ)));
    return { ok: reachedSurface, gotoFailed, exitTarget };
  };

  if (effectiveMode === "exit") {
    const cap = state.capPos;
    if ((!state.active && !state.exitPending) || !cap || state.dimension !== dim ||
        !state.holePos || state.holePos.some((v, i) => v !== [bx, by, bz][i])) {
      return { ok: false, mode: "exit", sheltered: false, reason: "not_in_shelter",
        summary: "当前位置没有已确认的掩体，未挖掘" };
    }
    const threat = shelterExitThreat(bot, combatState, nowMs);
    if (threat) {
      return { ok: false, mode: "exit", sheltered: state.active, reason: "shelter_exit_unsafe",
        threat_mob: threat, summary: `掩体出口附近有${threat}，暂时保留顶盖` };
    }
    const capBlock = bot.blockAt(vec3(...cap));
    if (!capBlock || (!REPLACEABLE_BLOCKS.has(capBlock.name) &&
        state.owned.get(cap.join(",")) !== capBlock.name &&
        (isPlayerBuildSignatureBlock(capBlock.name) || isNearPlayerStructure(bot, cap)))) {
      return { ok: false, mode: "exit", sheltered: state.active, reason: "protected_player_structure",
        summary: "顶盖归属无法确认，保留建筑" };
    }
    state.active = false;
    state.exitPending = true;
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
        await digBlockSafe(...pos, { onlyOwn: true });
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
      if (toRemove.some(pos => {
        const block = bot.blockAt(vec3(...pos));
        return !block || !REPLACEABLE_BLOCKS.has(block.name);
      })) {
        return { ok: false, mode: "exit", sheltered: false, reason: "shelter_exit_failed",
          summary: "应急掩体仍有方块未拆除，需重新确认出口" };
      }
      Object.assign(state, createShelterState());
      return {
        ok: true,
        mode: "exit",
        sheltered: false,
        above_ground: true,
        summary: "已拆除地面应急掩体并恢复活动",
      };
    }

    const exitSurfaceY = Number.isFinite(state.surfaceY) ? state.surfaceY : cap[1] + 1;
    // Recovered natural shafts use normal terrain protection. Only a verified
    // self-placed cap may bypass that protection.
    await digBlockSafe(...cap);
    if (!REPLACEABLE_BLOCKS.has(bot.blockAt(vec3(...cap))?.name)) {
      return { ok: false, mode: "exit", sheltered: false, reason: "shelter_exit_failed",
        summary: "顶盖未打开，无法确认出口" };
    }
    await digBlockSafe(cap[0], cap[1] + 1, cap[2]);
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
        sheltered: false,
        reason: "shelter_exit_failed",
        summary: "顶盖已打开但未能离开，露天受困",
      };
    }

    Object.assign(state, createShelterState());
    return {
      ok: true,
      mode: "exit",
      sheltered: false,
      summary: "已挖开封顶并离开夜间应急掩体",
    };
  }

  // effectiveMode === "enter"
  if (state.exitPending) {
    // A transient rejection may have left some confirmed walls without a
    // roof. Finish only this same enclosure. Never start a second shaft.
    if (state.aboveGround && state.dimension === dim && state.owned.size &&
        state.holePos?.every((v, i) => v === [bx, by, bz][i])) {
      const repair = await tryBuildAboveGroundBunker(bot, bx, by, bz, {
        state, signal, ownPlacedPositions, onPlacedPos,
      });
      if (repair) return repair;
    }
    return { ok: false, mode: "enter", sheltered: false, reason: "shelter_exit_pending",
      summary: "掩体已失效，先安全离开，避免继续向下挖" };
  }
  if (!state.active) Object.assign(state, createShelterState());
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
      climbed,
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
        climbed,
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

  // On a narrow bank, move to a spot that can support ALL four walls.
  // Walking to a candidate is never evidence that the bot reached it.
  if (!plan.ok && !signal?.aborted) {
    const curPos = bot.entity?.position || origin;
    const ax = Math.floor(curPos.x);
    const ay = Math.floor(curPos.y);
    const az = Math.floor(curPos.z);
    const build = (x, y, z) => tryBuildAboveGroundBunker(bot, x, y, z, {
      state, signal, ownPlacedPositions, onPlacedPos,
    });
    if (initialFailure.reason !== "protected_player_structure") {
      const here = await build(ax, ay, az);
      if (here) return here;
    }
    if (typeof gotoGoal === "function" && !signal?.aborted) {
      const nearby = findNearbyShelterSpots(bot, ax, ay, az,
        (x, y, z) => planAboveGroundBunker(bot, x, y, z, ownPlacedPositions) ?? { ok: false },
        { maxRadius: 4, maxCandidates: 2, climbed });
      for (const spot of nearby) {
        if (signal?.aborted || shelterDimension(bot) !== dim) break;
        try {
          await walkToNearbyShelterSpot(spot);
        } catch {
          continue;
        }
        if (shelterDimension(bot) !== dim ||
            !await waitForStableGround(bot, { signal, timeoutMs: settleTimeoutMs })) break;
        const result = await build(spot.x, spot.y, spot.z);
        if (result) return result;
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
    if (signal?.aborted || shelterDimension(bot) !== dim) {
      return { ok: false, mode: "enter", sheltered: false, reason: "mc_goal_cancelled" };
    }
    const current = bot.blockAt(blk.position);
    if (!current || current.name !== blk.name || isPlayerBuildSignatureBlock(current.name) ||
        isNearPlayerStructure(bot, blk.position, { ignorePositions: ownPlacedPositions })) {
      return { ok: false, mode: "enter", sheltered: false, reason: "protected_player_structure" };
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
        const pPos = [sx + dx, sy - 1, sz + dz];
        await placeShelterBlock(bot, state, support, vec3(0, 1, 0), pPos, patchItem, signal);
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
        await placeShelterBlock(bot, state, liveWall, face, [sx, plan.capY, sz], freshCapItem, signal);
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
          const rimPos = [sx + dx, sy, sz + dz];
          await placeShelterBlock(bot, state, rimGround, vec3(0, 1, 0), rimPos, rimItem, signal);
          placedShaftPositions.push(rimPos);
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
          await placeShelterBlock(bot, state, liveRim, face, [sx, plan.capY, sz], capItem2, signal);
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
    const escape = await carveStaircaseOut(sx, curFootY, sz, sy);
    return {
      ok: false,
      mode: "enter",
      sheltered: false,
      escaped: Boolean(escape.ok),
      reason: "shelter_seal_failed",
      summary: escape.ok ? "封顶失败，已从台阶离开" : "封顶失败，尚未脱困",
    };
  }

  state.active = true;
  state.aboveGround = false;
  state.capPos = [sx, plan.capY, sz];
  state.holePos = [sx, plan.footY, sz];
  state.surfaceY = sy;
  state.placedBlocks = [...placedShaftPositions, [sx, plan.capY, sz]];
  if (!checkShelter(bot, state)) {
    return { ok: false, mode: "enter", sheltered: false, reason: "shelter_incomplete",
      summary: "未确认掩体完全封闭，保持警戒" };
  }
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
