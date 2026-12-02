import vec3 from "vec3";
import pathfinderPkg from "mineflayer-pathfinder";
import { MAX_GOTO_DISTANCE, normalizeCanonicalItemId, sanitizeMcText } from "./protocol.mjs";
import { HAZARD_AVOID_BLOCKS, MOVEMENT_PROFILES } from "./navigation.mjs";
import {
  checkColumnDryness,
  findDryLandCandidates,
  isBotInWater,
  roundCoord,
  scanRareBlocks,
  scanSigns,
  vecToTuple,
} from "./perception.mjs";
import {
  buildInterruptedGoalResponse,
  restoreActivityAfterGoal,
  tryNaturalUnstick,
} from "./goal_runner.mjs";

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

export function findNearbySurfaceEscape(bot, radius = 8) {
  if (!bot?.entity?.position || typeof bot.blockAt !== "function") return null;
  const bx = Math.floor(bot.entity.position.x);
  const by = Math.floor(bot.entity.position.y);
  const bz = Math.floor(bot.entity.position.z);
  let wallSides = 0;
  for (const [dx, dz] of [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ]) {
    const f = bot.blockAt(vec3(bx + dx, by, bz + dz));
    const h = bot.blockAt(vec3(bx + dx, by + 1, bz + dz));
    const fSolid = Boolean(f && f.boundingBox !== "empty" && f.name !== "air");
    const hSolid = Boolean(h && h.boundingBox !== "empty" && h.name !== "air");
    if (fSolid || hSolid) wallSides += 1;
  }
  if (wallSides < 2) return null;

  const isAirLike = (blk) =>
    !blk ||
    blk.boundingBox === "empty" ||
    blk.name === "air" ||
    blk.name === "cave_air" ||
    blk.name === "void_air";
  const isSolidSafe = (blk) => {
    if (!blk || blk.boundingBox === "empty" || blk.name === "air") return false;
    const n = normalizeCanonicalItemId(blk.name);
    return Boolean(n && !HAZARD_AVOID_BLOCKS.has(n) && n !== "water" && n !== "flowing_water");
  };

  let best = null;
  for (let r = 2; r <= radius; r += 1) {
    for (let dx = -r; dx <= r; dx += 1) {
      for (let dz = -r; dz <= r; dz += 1) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
        for (let sy = by + 2; sy <= by + 10; sy += 1) {
          const ground = bot.blockAt(vec3(bx + dx, sy - 1, bz + dz));
          if (!isSolidSafe(ground)) continue;
          const feet = bot.blockAt(vec3(bx + dx, sy, bz + dz));
          const head = bot.blockAt(vec3(bx + dx, sy + 1, bz + dz));
          const sky1 = bot.blockAt(vec3(bx + dx, sy + 2, bz + dz));
          const sky2 = bot.blockAt(vec3(bx + dx, sy + 3, bz + dz));
          if (!isAirLike(feet) || !isAirLike(head) || !isAirLike(sky1) || !isAirLike(sky2)) {
            continue;
          }
          const dist = Math.hypot(dx, sy - by, dz);
          if (!best || dist < best.dist) {
            best = { x: bx + dx, y: sy, z: bz + dz, dist };
          }
          break;
        }
      }
    }
    if (best) return best;
  }
  return null;
}

export function selectExploreBaseAngle(rt, nowMs = rt.nowFn()) {
  const stale =
    rt._exploreHeadingRad === null ||
    !Number.isFinite(rt._exploreHeadingRad) ||
    nowMs - rt._exploreLastAtMs > 10 * 60_000;
  if (stale) {
    return Math.random() * Math.PI * 2;
  }
  if (rt._lastExploreSucceeded) {
    const jitter = (Math.random() * 2 - 1) * (Math.PI / 4.5);
    return rt._exploreHeadingRad + jitter;
  }
  const turn = Math.PI * 0.64 + (Math.random() * 2 - 1) * (Math.PI / 9);
  return rt._exploreHeadingRad + turn;
}

export function recordExploreOutcome(rt, startPos, endPos, baseAngle, succeeded, nowMs = rt.nowFn()) {
  rt._exploreLastAtMs = nowMs;
  rt._lastExploreSucceeded = Boolean(succeeded);
  if (succeeded && startPos && endPos) {
    const dx = endPos[0] - startPos[0];
    const dz = endPos[2] - startPos[2];
    if (Math.hypot(dx, dz) >= 2.0) {
      rt._exploreHeadingRad = Math.atan2(dz, dx);
    } else {
      rt._exploreHeadingRad = baseAngle;
    }
    rt._exploreRecentPositions.push([Math.round(endPos[0]), Math.round(endPos[2])]);
    while (rt._exploreRecentPositions.length > 6) {
      rt._exploreRecentPositions.shift();
    }
  } else {
    rt._exploreHeadingRad = baseAngle + Math.PI * 0.65;
  }
}

export function isRecentlyExploredSpot(rt, x, z, minSep = 10) {
  for (const [rx, rz] of rt._exploreRecentPositions) {
    if (Math.hypot(x - rx, z - rz) < minSep) {
      return true;
    }
  }
  return false;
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
      await rt._gotoGoal(goal, signal);
      return { ok: true };
    } catch {
      if (signal.aborted) return { aborted: true };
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
      rt.skyExposed === false &&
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
    return !finalCur || distToCoords(finalCur) <= ARRIVAL_RANGE
      ? { ok: true }
      : { relayBudgetReached: true };
  });

  rt._refreshFromBot();
  const endPosGoto = vecToTuple(bot.entity?.position) || rt.pos;
  const actualMovedGoto =
    startPos && endPosGoto
      ? Math.hypot(
          endPosGoto[0] - startPos[0],
          endPosGoto[1] - startPos[1],
          endPosGoto[2] - startPos[2],
        )
      : 0;
  const startDistGoto = startPos ? distToCoords(startPos) : Infinity;
  const endDistGoto = endPosGoto ? distToCoords(endPosGoto) : 0;
  const movedBlocksGoto = Math.round(actualMovedGoto);
  const remainingDist = Number.isFinite(endDistGoto) ? roundCoord(endDistGoto) : 0;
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

export async function executeExploreAction(rt, bot, timeoutMs) {
  const startPos = vecToTuple(bot.entity?.position) || rt.pos || [0, 64, 0];
  const startedInWater = isBotInWater(rt, bot);
  const exploreNowMs = rt.nowFn();
  const baseAngle = selectExploreBaseAngle(rt, exploreNowMs);
  const radii = [
    18 + Math.floor(Math.random() * 8),
    13 + Math.floor(Math.random() * 6),
    8 + Math.floor(Math.random() * 5),
  ];
  const angleOffsets = [0, (Math.PI * 65) / 180, -(Math.PI * 65) / 180];
  const candidates = [];
  if (startedInWater) {
    const dryShores = findDryLandCandidates(bot, 27, 3);
    for (const shore of dryShores) {
      candidates.push({ tx: shore.x, tz: shore.z, label: "上岸探索" });
    }
  }
  const fallbackDirectional = [];
  for (let i = 0; i < angleOffsets.length; i += 1) {
    const baseA = baseAngle + angleOffsets[i];
    const baseR = radii[i];
    let pickedDry = null;
    let pickedDryVisited = null;
    if (typeof bot.blockAt === "function") {
      const degShifts = [0, 20, -20, 45, -45, 75, -75];
      const rProbes = [baseR, Math.max(8, baseR - 4), baseR + 4];
      outerDir: for (const rp of rProbes) {
        for (const deg of degShifts) {
          const a = baseA + (deg * Math.PI) / 180;
          const cx = Math.round(startPos[0] + Math.cos(a) * rp);
          const cz = Math.round(startPos[2] + Math.sin(a) * rp);
          const col = checkColumnDryness(bot, cx, cz, startPos[1]);
          if (col.dry && !col.liquid) {
            if (!isRecentlyExploredSpot(rt, cx, cz, 10)) {
              pickedDry = { tx: cx, tz: cz, label: "探索" };
              break outerDir;
            }
            if (!pickedDryVisited) {
              pickedDryVisited = { tx: cx, tz: cz, label: "探索" };
            }
          }
        }
      }
      if (!pickedDry && pickedDryVisited) {
        pickedDry = pickedDryVisited;
      }
    } else {
      pickedDry = { angle: baseA, r: baseR, label: "探索" };
    }
    if (pickedDry) {
      candidates.push(pickedDry);
    } else {
      fallbackDirectional.push({ angle: baseA, r: baseR, label: "探索" });
    }
  }
  if (candidates.length === 0) {
    candidates.push(...fallbackDirectional);
  }
  const surfaceEsc = findNearbySurfaceEscape(bot, 8);
  if (surfaceEsc) {
    candidates.push({
      tx: surfaceEsc.x,
      ty: surfaceEsc.y,
      tz: surfaceEsc.z,
      label: "脱坑上地面",
      forceNatural: true,
    });
  }
  let targetX =
    candidates[0]?.tx ?? Math.round(startPos[0] + Math.cos(baseAngle) * radii[0]);
  let targetZ =
    candidates[0]?.tz ?? Math.round(startPos[2] + Math.sin(baseAngle) * radii[0]);
  rt.activity = `${candidates[0]?.label || "探索"}(${targetX},${targetZ})`;
  rt._emitSnapshot();

  let unstickTried = false;
  const computeExploreProgress = (fromPos, toPos) => {
    if (!fromPos || !toPos) return 0;
    const dx = toPos[0] - fromPos[0];
    const dy = toPos[1] - fromPos[1];
    const dz = toPos[2] - fromPos[2];
    const effectiveDy = dy >= 1.5 ? dy : 0;
    return Math.hypot(dx, effectiveDy, dz);
  };

  const outcome = await rt._runBoundedGoal("explore", timeoutMs, async (signal) => {
    let lastMoved = 0;
    let sawStuck = false;
    for (let attempt = 0; attempt < candidates.length; attempt += 1) {
      if (signal.aborted) return { aborted: true };
      const curNow = vecToTuple(bot.entity?.position) || startPos;
      const cand = candidates[attempt];
      targetX =
        cand.tx !== undefined ? cand.tx : Math.round(curNow[0] + Math.cos(cand.angle) * cand.r);
      targetZ =
        cand.tz !== undefined ? cand.tz : Math.round(curNow[2] + Math.sin(cand.angle) * cand.r);
      if (rt._activeGoalMeta) {
        rt._activeGoalMeta.targetPos = { x: targetX, y: cand.ty ?? curNow[1], z: targetZ };
      }
      rt.activity = `${cand.label}(${targetX},${targetZ})`;
      const navOpts =
        attempt >= 1 || cand.forceNatural
          ? { startProfile: MOVEMENT_PROFILES.NATURAL_TRAVERSE }
          : {};
      const stepGoal =
        cand.ty !== undefined
          ? new GoalNear(targetX, cand.ty, targetZ, 1)
          : new GoalNearXZ(targetX, targetZ, 2);
      try {
        await rt._gotoGoal(stepGoal, signal, navOpts);
        if (signal.aborted) return { aborted: true };
        const endNow = vecToTuple(bot.entity?.position) || curNow;
        const movedTotal = computeExploreProgress(startPos, endNow);
        lastMoved = Math.max(lastMoved, movedTotal);
        const stillInWater = isBotInWater(rt, bot);
        if (!stillInWater && (movedTotal >= 2.5 || (startedInWater && movedTotal >= 1.5))) {
          targetX = Math.round(endNow[0]);
          targetZ = Math.round(endNow[2]);
          return { ok: true, movedBlocks: Math.round(movedTotal) };
        }
        if (!unstickTried) {
          unstickTried = true;
          await tryNaturalUnstick(rt, bot, signal).catch(() => false);
        }
      } catch (err) {
        if (signal.aborted) return { aborted: true };
        const endNow = vecToTuple(bot.entity?.position) || curNow;
        const movedTotal = computeExploreProgress(startPos, endNow);
        lastMoved = Math.max(lastMoved, movedTotal);
        const stillInWater = isBotInWater(rt, bot);
        if (!stillInWater && (movedTotal >= 2.5 || (startedInWater && movedTotal >= 1.5))) {
          targetX = Math.round(endNow[0]);
          targetZ = Math.round(endNow[2]);
          return { ok: true, partial: true, movedBlocks: Math.round(movedTotal) };
        }
        if (err?.code === "path_stuck") {
          sawStuck = true;
        }
        if (!unstickTried) {
          unstickTried = true;
          await tryNaturalUnstick(rt, bot, signal).catch(() => false);
        }
      }
    }
    if (isBotInWater(rt, bot)) {
      return { stillInWater: true, movedBlocks: Math.round(lastMoved) };
    }
    return sawStuck
      ? { stuck: true, movedBlocks: Math.round(lastMoved) }
      : { noProgress: true, movedBlocks: Math.round(lastMoved) };
  });

  rt._refreshFromBot();
  const rare = rt.connected ? scanRareBlocks(rt, bot, 24) : [];
  const signs = rt.connected ? scanSigns(rt, bot, 24) : [];
  restoreActivityAfterGoal(rt, outcome);
  if (rt.connected) rt._emitSnapshot();
  const endPosExp = vecToTuple(bot.entity?.position) || rt.pos || startPos;
  const actualMovedExp = computeExploreProgress(startPos, endPosExp);
  const movedBlocks = Math.max(
    typeof outcome?.movedBlocks === "number" ? outcome.movedBlocks : 0,
    Math.round(actualMovedExp),
  );
  if (outcome?.interrupted) {
    return buildInterruptedGoalResponse(rt, outcome, "探索", {
      moved_blocks: movedBlocks,
    });
  }
  const endedInWater = rt.connected && isBotInWater(rt, bot);
  if (outcome?.timedOut && actualMovedExp >= 2.5 && !endedInWater) {
    recordExploreOutcome(rt, startPos, endPosExp, baseAngle, true);
    targetX = Math.round(endPosExp[0]);
    targetZ = Math.round(endPosExp[2]);
    const summary = `探索推进至(${targetX},${targetZ}) 移动${movedBlocks}格(时间上限) 发现稀有矿${rare.length}处 告示牌${signs.length}块`;
    if (rare.length > 0 || signs.length > 0) {
      rt._emitMilestone("mc_goal_completed", "normal", { action_type: "explore", summary });
    }
    return {
      ok: true,
      accepted: true,
      bridge_ready: true,
      paused: false,
      partial: true,
      summary,
      moved_blocks: movedBlocks,
      rare_blocks: rare,
      signs,
      snapshot: rt.getSnapshot(),
    };
  }
  if ((outcome?.stillInWater || endedInWater) && !outcome?.aborted) {
    recordExploreOutcome(rt, startPos, endPosExp, baseAngle, false);
    return {
      ok: false,
      accepted: true,
      bridge_ready: true,
      paused: false,
      reason: "still_in_water",
      moved_blocks: movedBlocks,
      summary: `探索后仍在水中(移动${movedBlocks}格)，尚未成功上岸`,
      snapshot: rt.getSnapshot(),
    };
  }
  if (outcome?.noProgress || outcome?.stuck || outcome?.timedOut || outcome?.aborted) {
    recordExploreOutcome(rt, startPos, endPosExp, baseAngle, false);
    return {
      ok: false,
      accepted: true,
      bridge_ready: true,
      paused: false,
      reason: outcome.noProgress
        ? "no_movement_progress"
        : outcome.stuck
          ? "path_stuck"
          : outcome.timedOut
            ? "mc_goal_timeout"
            : "mc_goal_cancelled",
      moved_blocks: movedBlocks,
      summary: outcome.noProgress
        ? "探索未能产生有效位移（可能被地形阻挡）"
        : outcome.stuck
          ? "探索寻路卡住"
          : outcome.timedOut
            ? "探索超时"
            : "探索已取消",
      snapshot: rt.getSnapshot(),
    };
  }
  recordExploreOutcome(rt, startPos, endPosExp, baseAngle, true);
  const summary = `探索至(${targetX},${targetZ}) 移动${movedBlocks}格 发现稀有矿${rare.length}处 告示牌${signs.length}块`;
  if (rare.length > 0 || signs.length > 0) {
    rt._emitMilestone("mc_goal_completed", "normal", { action_type: "explore", summary });
  }
  return {
    ok: true,
    accepted: true,
    bridge_ready: true,
    paused: false,
    summary,
    moved_blocks: movedBlocks,
    rare_blocks: rare,
    signs,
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
