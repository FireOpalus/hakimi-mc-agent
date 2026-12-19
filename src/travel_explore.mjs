import vec3 from "vec3";
import pathfinderPkg from "mineflayer-pathfinder";
import { isReplaceableBlock, isSafeSolidGround } from "./block_rules.mjs";
import { HAZARD_AVOID_BLOCKS, MOVEMENT_PROFILES } from "./navigation.mjs";
import {
  checkColumnDryness,
  findDryLandCandidates,
  isBotInWater,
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
const { GoalNear, GoalNearXZ } = goals;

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

  let best = null;
  for (let r = 2; r <= radius; r += 1) {
    for (let dx = -r; dx <= r; dx += 1) {
      for (let dz = -r; dz <= r; dz += 1) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
        for (let sy = by + 2; sy <= by + 10; sy += 1) {
          const ground = bot.blockAt(vec3(bx + dx, sy - 1, bz + dz));
          if (!isSafeSolidGround(ground) || HAZARD_AVOID_BLOCKS.has(ground.name)) continue;
          const feet = bot.blockAt(vec3(bx + dx, sy, bz + dz));
          const head = bot.blockAt(vec3(bx + dx, sy + 1, bz + dz));
          const sky1 = bot.blockAt(vec3(bx + dx, sy + 2, bz + dz));
          const sky2 = bot.blockAt(vec3(bx + dx, sy + 3, bz + dz));
          if (![feet, head, sky1, sky2].every(isReplaceableBlock)) {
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

export async function executeExploreAction(rt, bot, timeoutMs, walkOnly = false) {
  const startPos = vecToTuple(bot.entity?.position) || rt.pos || [0, 64, 0];
  const startedInWater = isBotInWater(rt, bot);
  const exploreNowMs = rt.nowFn();
  const baseAngle = selectExploreBaseAngle(rt, exploreNowMs);
  // Limit injured foraging and night shelter relocation to short walks.
  const cautious = walkOnly || !startedInWater && ((Number.isFinite(bot.health) && bot.health <= 10) ||
    (rt.combatMode === "evade" && (rt.timeOfDay === "night" || rt.timeOfDay === "sunset")));
  const radii = cautious ? [8, 7, 6] : [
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
      const rProbes = cautious ? [baseR, 5] : [baseR, Math.max(8, baseR - 4), baseR + 4];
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
  if (!cautious && candidates.length === 0) {
    candidates.push(...fallbackDirectional);
  }
  const surfaceEsc = findNearbySurfaceEscape(bot, 8);
  // A close, dry ledge is still worth trying at night. The cautious
  // profile below remains walk-only and cannot escalate to digging.
  if (surfaceEsc && (!cautious || surfaceEsc.dist <= 8)) {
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
      const navOpts = cautious
        ? { startProfile: MOVEMENT_PROFILES.COMBAT_NODIG, escalate: false, allowRockEscape: false }
        : attempt >= 1 || cand.forceNatural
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
        if (!cautious && !unstickTried) {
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
        if (!cautious && !unstickTried) {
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
  return {
    ok: true,
    accepted: true,
    bridge_ready: true,
    paused: false,
    summary,
    partial: Boolean(outcome?.partial),
    moved_blocks: movedBlocks,
    rare_blocks: rare,
    signs,
    snapshot: rt.getSnapshot(),
  };
}
