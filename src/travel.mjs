import pathfinderPkg from "mineflayer-pathfinder";
import { MAX_GOTO_DISTANCE, normalizePlayerId, sanitizeMcText } from "./protocol.mjs";
import { MOVEMENT_PROFILES } from "./navigation.mjs";
import { checkColumnDryness, isBotInWater, roundCoord, vecToTuple } from "./perception.mjs";
import {
  buildInterruptedGoalResponse,
  restoreActivityAfterGoal,
  tryNaturalUnstick,
} from "./goal_runner.mjs";

export * from "./travel_explore.mjs";

const { goals } = pathfinderPkg;
const { GoalFollow, GoalNear, GoalNearXZ } = goals;

const ARRIVAL_RANGE = 4.5;
const RELAY_SEGMENT_DIST = 44;

export function extractCoords(params) {
  const src =
    params.x !== undefined || params.y !== undefined || params.z !== undefined
      ? params
      : params.args && typeof params.args === "object"
        ? params.args
        : params.payload && typeof params.payload === "object"
          ? params.payload
          : params;
  const x = Number(src.x);
  const y = Number(src.y);
  const z = Number(src.z);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
    return null;
  }
  return { x, y, z };
}

function pickDryRelayWaypoint(bot, curPos, destCoords, segLen) {
  const dx = destCoords.x - curPos[0];
  const dz = destCoords.z - curPos[2];
  const hDist = Math.hypot(dx, dz);
  if (hDist < 0.1) return { x: Math.round(destCoords.x), z: Math.round(destCoords.z) };
  const ux = dx / hDist;
  const uz = dz / hDist;
  const step = Math.min(segLen, hDist);

  if (typeof bot?.blockAt === "function") {
    for (const deg of [0, 15, -15, 30, -30]) {
      const rad = (deg * Math.PI) / 180;
      const rx = ux * Math.cos(rad) - uz * Math.sin(rad);
      const rz = ux * Math.sin(rad) + uz * Math.cos(rad);
      const wx = Math.round(curPos[0] + rx * step);
      const wz = Math.round(curPos[2] + rz * step);
      const col = checkColumnDryness(bot, wx, wz, curPos[1]);
      if (col.dry && !col.liquid) {
        return { x: wx, z: wz };
      }
    }
  }
  return {
    x: Math.round(curPos[0] + ux * step),
    z: Math.round(curPos[2] + uz * step),
  };
}

/**
 * P0 #7: Honest convergence + 0-Token segmented long-distance relay (`dist > 52m` up to 2048m)
 * + underground cave-entry breadcrumb routing.
 */
export async function executeGotoAction(rt, bot, params, timeoutMs) {
  const xzOnly = Boolean(params.xz_only);
  let coords = extractCoords(params);
  if (!coords && xzOnly) {
    const fallbackY = Number.isFinite(Number(bot.entity?.position?.y))
      ? Math.floor(bot.entity.position.y)
      : 64;
    coords = extractCoords({ ...params, y: params.y ?? fallbackY });
  }
  if (!coords) {
    return {
      ok: false,
      accepted: false,
      bridge_ready: true,
      paused: false,
      reason: "invalid_coordinates",
      summary: "坐标参数无效",
      snapshot: rt.getSnapshot(),
    };
  }

  const maxDistance =
    typeof params.max_distance === "number" && Number.isFinite(params.max_distance)
      ? Math.min(MAX_GOTO_DISTANCE, Math.max(1, params.max_distance))
      : MAX_GOTO_DISTANCE;

  const distToCoords = (p) => {
    if (!p) return 0;
    if (xzOnly) return Math.hypot(p[0] - coords.x, p[2] - coords.z);
    return Math.hypot(p[0] - coords.x, p[1] - coords.y, p[2] - coords.z);
  };

  const startPos = vecToTuple(bot.entity?.position);
  const startDist = startPos ? distToCoords(startPos) : 0;

  if (startPos && startDist > maxDistance) {
    return {
      ok: false,
      accepted: false,
      bridge_ready: true,
      paused: false,
      reason: "distance_exceeds_limit",
      remaining_distance: roundCoord(startDist),
      summary: `目标距离(${Math.round(startDist)}格)超过上限(${maxDistance}格)`,
      snapshot: rt.getSnapshot(),
    };
  }

  const isLongRelay = startPos !== null && startDist > RELAY_SEGMENT_DIST;
  rt.activity = xzOnly
    ? `前往XZ(${Math.round(coords.x)},${Math.round(coords.z)})`
    : `前往(${Math.round(coords.x)},${Math.round(coords.y)},${Math.round(coords.z)})`;
  rt._emitSnapshot();

  let segmentsCompleted = 0;
  let usedCaveBreadcrumb = false;
  const softDeadlineMs =
    timeoutMs >= 3_000 ? rt.nowFn() + Math.max(1_000, timeoutMs - 1_500) : Infinity;

  const runSingleHop = async (goal, signal) => {
    try {
      await rt._gotoGoal(goal, signal, params.walk_only
        ? { startProfile: MOVEMENT_PROFILES.COMBAT_NODIG, escalate: false }
        : {});
      return { ok: true };
    } catch {
      if (signal.aborted) return { aborted: true };
      if (params.walk_only) return { stuck: true };
    }
    await tryNaturalUnstick(rt, bot, signal).catch(() => false);
    if (signal.aborted) return { aborted: true };
    try {
      await rt._gotoGoal(goal, signal, {
        startProfile: MOVEMENT_PROFILES.NATURAL_TRAVERSE,
      });
      return { ok: true };
    } catch {
      if (signal.aborted) return { aborted: true };
      return { stuck: true };
    }
  };

  const outcome = await rt._runBoundedGoal("goto", timeoutMs, async (signal) => {
    if (rt._activeGoalMeta) {
      rt._activeGoalMeta.targetPos = { x: coords.x, y: coords.y, z: coords.z };
    }
    // 1. If underground with a recorded cave_entry_pos and destination is on the surface/far,
    // route through the cave exit breadcrumb first!
    if (
      !params.walk_only && rt.skyExposed === false &&
      Array.isArray(rt._caveEntryPos) &&
      rt._caveEntryPos.length === 3 &&
      startPos &&
      (coords.y >= startPos[1] + 8 || startDist > 36)
    ) {
      const [cx, cy, cz] = rt._caveEntryPos;
      const distToEntry = Math.hypot(startPos[0] - cx, startPos[1] - cy, startPos[2] - cz);
      if (distToEntry > 5 && distToEntry <= RELAY_SEGMENT_DIST * 2) {
        usedCaveBreadcrumb = true;
        if (rt._activeGoalMeta) {
          rt._activeGoalMeta.targetPos = { x: cx, y: cy, z: cz };
        }
        const entryRes = await runSingleHop(new GoalNear(cx, cy, cz, 2), signal);
        if (entryRes.aborted || signal.aborted) return { aborted: true };
        if (entryRes.ok) {
          segmentsCompleted += 1;
        }
        if (rt._activeGoalMeta) {
          rt._activeGoalMeta.targetPos = { x: coords.x, y: coords.y, z: coords.z };
        }
      }
    }

    // 2. Short-range direct goto (<= 44m)
    if (!isLongRelay) {
      const goal = xzOnly
        ? new GoalNearXZ(coords.x, coords.z, 2)
        : new GoalNear(coords.x, coords.y, coords.z, 1);
      const hopRes = await runSingleHop(goal, signal);
      if (hopRes.aborted || signal.aborted) return { aborted: true };
      const curPos = vecToTuple(bot.entity?.position);
      if (!curPos || distToCoords(curPos) <= ARRIVAL_RANGE) {
        return { ok: true };
      }
      return { stuck: true };
    }

    // 3. Long-distance 0-Token segmented relay (> 44m): step 44m horizontal waypoints
    const maxSegments = Math.min(48, Math.ceil(startDist / RELAY_SEGMENT_DIST) + 4);
    for (let seg = 0; seg < maxSegments; seg += 1) {
      if (signal.aborted) return { aborted: true };
      const curPos = vecToTuple(bot.entity?.position);
      if (!curPos) return { ok: true };
      const remDist = distToCoords(curPos);
      if (remDist <= ARRIVAL_RANGE) {
        return { ok: true };
      }
      if (seg > 0 && rt.nowFn() >= softDeadlineMs) {
        return { relayBudgetReached: true };
      }

      const prevRem = remDist;
      const isFinalLeg = remDist <= RELAY_SEGMENT_DIST;
      let segGoal;
      if (isFinalLeg) {
        segGoal = xzOnly
          ? new GoalNearXZ(coords.x, coords.z, 2)
          : new GoalNear(coords.x, coords.y, coords.z, 1);
      } else {
        const wp = pickDryRelayWaypoint(bot, curPos, coords, RELAY_SEGMENT_DIST);
        rt.activity = `分段前往(${wp.x},${wp.z})→(${Math.round(coords.x)},${Math.round(coords.z)})`;
        segGoal = new GoalNearXZ(wp.x, wp.z, 3);
      }

      const hopRes = await runSingleHop(segGoal, signal);
      if (hopRes.aborted || signal.aborted) return { aborted: true };
      const afterPos = vecToTuple(bot.entity?.position) || curPos;
      const afterRem = distToCoords(afterPos);
      if (afterRem <= ARRIVAL_RANGE) {
        segmentsCompleted += 1;
        return { ok: true };
      }
      if (prevRem - afterRem >= 3.0) {
        segmentsCompleted += 1;
        if (!hopRes.ok && isFinalLeg) {
          return { stuck: true };
        }
        continue;
      }
      return { stuck: true };
    }

    const finalCur = vecToTuple(bot.entity?.position);
    return finalCur && distToCoords(finalCur) <= ARRIVAL_RANGE
      ? { ok: true }
      : { relayBudgetReached: true };
  });

  rt._refreshFromBot();
  const endPosGoto = vecToTuple(bot.entity?.position);
  const actualMovedGoto =
    startPos && endPosGoto
      ? Math.hypot(
          endPosGoto[0] - startPos[0],
          endPosGoto[1] - startPos[1],
          endPosGoto[2] - startPos[2],
        )
      : 0;
  const startDistGoto = startPos ? distToCoords(startPos) : Infinity;
  const endDistGoto = endPosGoto ? distToCoords(endPosGoto) : Infinity;
  const movedBlocksGoto = Math.round(actualMovedGoto);
  const remainingDist = Number.isFinite(endDistGoto) ? roundCoord(endDistGoto) : null;
  const madeForwardProgress =
    actualMovedGoto >= 4.0 && Number.isFinite(startDistGoto) && endDistGoto < startDistGoto - 3.0;

  if (outcome?.interrupted) {
    restoreActivityAfterGoal(rt, outcome);
    if (rt.connected) rt._emitSnapshot();
    return buildInterruptedGoalResponse(rt, outcome, "寻路", {
      moved_blocks: movedBlocksGoto,
      remaining_distance: remainingDist,
      ...(endPosGoto ? { pos: endPosGoto } : {}),
    });
  }

  // Case A: Truly arrived within arrival range
  if (!outcome?.aborted && endDistGoto <= ARRIVAL_RANGE) {
    const summary = `已到达(${Math.round(coords.x)},${Math.round(coords.y)},${Math.round(coords.z)})附近`;
    rt.activity = rt.paused ? "已暂停" : "原地待命";
    if (rt.connected) rt._emitSnapshot();
    return {
      ok: true,
      accepted: true,
      bridge_ready: true,
      paused: false,
      partial: false,
      moved_blocks: movedBlocksGoto,
      remaining_distance: remainingDist,
      ...(endPosGoto ? { pos: endPosGoto } : {}),
      ...(isLongRelay || segmentsCompleted > 0 ? { segments_completed: segmentsCompleted } : {}),
      ...(usedCaveBreadcrumb ? { used_cave_breadcrumb: true } : {}),
      summary,
      snapshot: rt.getSnapshot(),
    };
  }

  // Case B: Long-distance segmented relay stopped before final arrival -> honest partial result (NEVER fake ok:true)
  if (isLongRelay && madeForwardProgress && !outcome?.aborted) {
    rt.activity = rt.paused ? "已暂停" : "原地待命";
    if (rt.connected) rt._emitSnapshot();
    return {
      ok: false,
      accepted: true,
      bridge_ready: true,
      paused: false,
      partial: true,
      reason: "goto_partial_progress",
      moved_blocks: movedBlocksGoto,
      remaining_distance: remainingDist,
      ...(endPosGoto ? { pos: endPosGoto } : {}),
      segments_completed: segmentsCompleted,
      ...(usedCaveBreadcrumb ? { used_cave_breadcrumb: true } : {}),
      summary: `已向(${Math.round(coords.x)},${Math.round(coords.y)},${Math.round(coords.z)})分段推进${movedBlocksGoto}格，剩余约${Math.round(remainingDist)}格`,
      snapshot: rt.getSnapshot(),
    };
  }

  // Case C: Short-hop timeout with verified forward progress (preserves v2.10.1 contract)
  if (!isLongRelay && outcome?.timedOut && madeForwardProgress) {
    const summary = `已向(${Math.round(coords.x)},${Math.round(coords.y)},${Math.round(coords.z)})推进${movedBlocksGoto}格(时间上限)`;
    rt.activity = rt.paused ? "已暂停" : "原地待命";
    if (rt.connected) rt._emitSnapshot();
    return {
      ok: true,
      accepted: true,
      bridge_ready: true,
      paused: false,
      partial: true,
      moved_blocks: movedBlocksGoto,
      remaining_distance: remainingDist,
      ...(endPosGoto ? { pos: endPosGoto } : {}),
      summary,
      snapshot: rt.getSnapshot(),
    };
  }

  // Case D: Non-converged stuck / partial / timeout / cancelled (NO phantom ok:true!)
  restoreActivityAfterGoal(rt, outcome);
  if (rt.connected) rt._emitSnapshot();

  if (outcome?.stuck && madeForwardProgress) {
    return {
      ok: false,
      accepted: true,
      bridge_ready: true,
      paused: false,
      partial: true,
      reason: "goto_partial_progress",
      moved_blocks: movedBlocksGoto,
      remaining_distance: remainingDist,
      ...(endPosGoto ? { pos: endPosGoto } : {}),
      ...(segmentsCompleted > 0 ? { segments_completed: segmentsCompleted } : {}),
      summary: `向(${Math.round(coords.x)},${Math.round(coords.y)},${Math.round(coords.z)})推进${movedBlocksGoto}格后受阻，剩余约${Math.round(remainingDist)}格`,
      snapshot: rt.getSnapshot(),
    };
  }

  const reason = outcome?.stuck
    ? "path_stuck"
    : outcome?.timedOut || outcome?.relayBudgetReached
      ? "mc_goal_timeout"
      : outcome?.aborted
        ? "mc_goal_cancelled"
        : "goto_incomplete";
  const summary =
    reason === "path_stuck"
      ? "寻路卡住已中止"
      : reason === "mc_goal_timeout"
        ? "寻路超时"
        : reason === "mc_goal_cancelled"
          ? "寻路已取消"
          : `未能抵达(${Math.round(coords.x)},${Math.round(coords.y)},${Math.round(coords.z)})附近`;
  return {
    ok: false,
    accepted: true,
    bridge_ready: true,
    paused: false,
    reason,
    moved_blocks: movedBlocksGoto,
    remaining_distance: remainingDist,
    ...(endPosGoto ? { pos: endPosGoto } : {}),
    summary,
    snapshot: rt.getSnapshot(),
  };
}

export async function executeFollowAction(rt, bot, params, timeoutMs) {
  const targetPlayer = sanitizeMcText(
    params.target_player || params.player || params.topic || "",
    32,
  );
  if (
    !targetPlayer ||
    rt.config.mcAllowedPlayers.size === 0 ||
    !rt.config.mcAllowedPlayers.has(targetPlayer.toLowerCase())
  ) {
    return {
      ok: false,
      accepted: false,
      bridge_ready: true,
      paused: false,
      reason: "player_not_allowed",
      summary: "目标玩家不在允许列表",
      snapshot: rt.getSnapshot(),
    };
  }
  const players = Object.values(bot.players || {});
  const matched = players.find(
    (p) =>
      p &&
      typeof p.username === "string" &&
      p.username.toLowerCase() === targetPlayer.toLowerCase(),
  );
  if (!matched?.entity) {
    return {
      ok: false,
      accepted: true,
      bridge_ready: true,
      paused: false,
      reason: "player_not_visible",
      summary: `未在视野内发现${targetPlayer}`,
      snapshot: rt.getSnapshot(),
    };
  }
  rt._stayPut = false;
  rt._manualHold = false;
  rt._followingPlayer = matched.username;
  rt._explicitFollowPlayer = matched.username;
  rt.activity = `跟随:${sanitizeMcText(matched.username, 24)}`;
  rt._emitSnapshot();
  const followTimeout = Math.min(15_000, timeoutMs);
  const outcome = await rt._runBoundedGoal("follow", followTimeout, async (signal) => {
    try {
      await rt._gotoGoal(new GoalFollow(matched.entity, 2), signal);
      return { ok: true };
    } catch {
      if (signal.aborted) return { aborted: true };
      return { stuck: true };
    }
  });
  rt._refreshFromBot();
  restoreActivityAfterGoal(rt, outcome);
  if (rt.connected) rt._emitSnapshot();
  if (outcome?.interrupted) {
    return buildInterruptedGoalResponse(rt, outcome, "跟随");
  }
  if (outcome?.aborted && !outcome?.timedOut) {
    return {
      ok: false,
      accepted: true,
      bridge_ready: true,
      paused: false,
      reason: "mc_goal_cancelled",
      summary: "跟随已取消",
      snapshot: rt.getSnapshot(),
    };
  }
  if (outcome?.stuck) {
    return {
      ok: false,
      accepted: true,
      bridge_ready: true,
      paused: false,
      reason: "path_stuck",
      summary: "跟随寻路卡住",
      snapshot: rt.getSnapshot(),
    };
  }
  const summary = `已跟随${sanitizeMcText(matched.username, 24)}`;
  return {
    ok: true,
    accepted: true,
    bridge_ready: true,
    paused: false,
    summary,
    snapshot: rt.getSnapshot(),
  };
}
