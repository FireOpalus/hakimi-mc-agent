import vec3 from "vec3";
import pathfinderPkg from "mineflayer-pathfinder";
import { normalizeCanonicalItemId, normalizeDimension } from "./protocol.mjs";
import { isBedName, placeInventoryItemSafely, sleepAbortable } from "./block_rules.mjs";
import { clearBotControlStates } from "./navigation.mjs";
import { extractCanonicalItemName, getInventoryItems } from "./survival.mjs";
import { isCrampedEnclosedSpace } from "./crafting.mjs";
import { classifyCombatEntity, isEndermanProvoked } from "./combat.mjs";
import { countInventoryMatchingSet, findNearestUnoccludedHostile } from "./actions_hunt.mjs";

const { goals } = pathfinderPkg;
const { GoalNear } = goals;

export const BED_SEARCH_RADIUS = 16;

function hasCompleteBedAt(bot, pos) {
  if (!bot || typeof bot.blockAt !== "function" || !Array.isArray(pos) || pos.length < 3) {
    return false;
  }
  const [x, y, z] = pos;
  const primary = bot.blockAt(vec3(x, y, z));
  if (!primary || !isBedName(normalizeCanonicalItemId(primary.name))) return false;
  for (const [dx, dz] of [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ]) {
    const neighbor = bot.blockAt(vec3(x + dx, y, z + dz));
    if (neighbor && isBedName(normalizeCanonicalItemId(neighbor.name))) {
      return true;
    }
  }
  return false;
}

async function waitForCompleteBed(
  bot,
  pos,
  { signal = null, maxWaitMs = 450, pollMs = 40 } = {},
) {
  if (!bot || typeof bot.blockAt !== "function" || !Array.isArray(pos) || pos.length < 3) {
    return null;
  }
  if (hasCompleteBedAt(bot, pos)) {
    return bot.blockAt(vec3(pos[0], pos[1], pos[2]));
  }
  const deadline = Date.now() + Math.max(0, maxWaitMs);
  const stepMs = Math.max(10, Math.min(80, pollMs));
  while (!signal?.aborted && Date.now() < deadline) {
    const ok = await sleepAbortable(Math.min(stepMs, Math.max(1, deadline - Date.now())), signal);
    if (!ok) break;
    if (hasCompleteBedAt(bot, pos)) {
      return bot.blockAt(vec3(pos[0], pos[1], pos[2]));
    }
  }
  return bot.blockAt(vec3(pos[0], pos[1], pos[2]));
}

function isSleepTimeAllowed(bot) {
  const thunderstorm = Boolean(bot?.isRaining && Number(bot?.thunderState) > 0);
  if (thunderstorm) return true;
  const rawTod = bot?.time?.timeOfDay;
  if (typeof rawTod !== "number" || !Number.isFinite(rawTod)) return true;
  const tod = ((Math.floor(rawTod) % 24000) + 24000) % 24000;
  if (bot?.isRaining) {
    return tod >= 12010 && tod <= 23991;
  }
  return tod >= 12541 && tod <= 23458;
}

function hasMonstersInSleepBox(bot, centerPos, { combatState = null, nowMs = Date.now() } = {}) {
  if (!bot?.entities || !centerPos) return false;
  const cx = Number(Array.isArray(centerPos) ? centerPos[0] : centerPos.x);
  const cy = Number(Array.isArray(centerPos) ? centerPos[1] : centerPos.y);
  const cz = Number(Array.isArray(centerPos) ? centerPos[2] : centerPos.z);
  if (![cx, cy, cz].every(Number.isFinite)) return false;
  for (const ent of Object.values(bot.entities)) {
    if (!ent || ent === bot.entity || !ent.position) continue;
    const cls = classifyCombatEntity(ent, bot, combatState, nowMs);
    if (cls !== "engageable" && cls !== "creeper" && cls !== "avoid") continue;
    const name = normalizeCanonicalItemId(String(ent.name || ""));
    if (name === "enderman" && !isEndermanProvoked(ent, combatState, nowMs)) continue;
    const dx = Math.abs((ent.position.x ?? 0) - cx);
    const dy = (ent.position.y ?? 0) - cy;
    const dz = Math.abs((ent.position.z ?? 0) - cz);
    if (dx <= 8 && dz <= 8 && dy >= -6 && dy <= 5) {
      return true;
    }
  }
  return false;
}

function hasBedNearPosition(bot, pos, maxDist = 2.5) {
  if (!bot || !pos) return false;
  if (typeof bot.blockAt === "function") {
    const bx = Math.floor(pos.x ?? 0);
    const by = Math.floor(pos.y ?? 0);
    const bz = Math.floor(pos.z ?? 0);
    for (let dx = -2; dx <= 2; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dz = -2; dz <= 2; dz += 1) {
          try {
            const blk = bot.blockAt(vec3(bx + dx, by + dy, bz + dz));
            if (blk && isBedName(normalizeCanonicalItemId(blk.name))) {
              if (Math.hypot(dx, dy, dz) <= maxDist) return true;
            }
          } catch {
            // Ignore lookup errors
          }
        }
      }
    }
  }
  return false;
}

function mapSleepError(err) {
  const raw = String(err?.message || "").trim();
  const msg = raw.toLowerCase();
  if (msg.includes("night") || msg.includes("thunder") || msg.includes("day")) {
    return { reason: "not_night_or_thunder", detail: "not_night_yet" };
  }
  if (msg.includes("monster")) {
    return { reason: "monsters_nearby", detail: "monsters_nearby" };
  }
  if (msg.includes("occupied")) {
    return { reason: "bed_occupied", detail: "bed_occupied" };
  }
  if (msg.includes("far")) {
    return { reason: "bed_too_far", detail: "bed_too_far" };
  }
  if (msg.includes("half bed") || msg.includes("not a bed")) {
    return { reason: "bed_sync_incomplete", detail: "bed_sync_incomplete" };
  }
  if (msg.includes("cant click") || msg.includes("cannot click")) {
    return { reason: "cant_click_bed", detail: "cant_click_bed" };
  }
  if (msg.includes("already sleeping")) {
    return { reason: "already_sleeping", detail: "already_sleeping" };
  }
  if (msg.includes("not sleeping")) {
    return { reason: "sleep_timeout", detail: "sleep_timeout" };
  }
  if (msg.includes("obstruct") || msg.includes("blocked")) {
    return { reason: "bed_blocked", detail: "bed_blocked" };
  }
  const slug = msg
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  return { reason: "sleep_failed", detail: slug || "sleep_failed" };
}

export async function executeSleepAction(
  bot,
  _params,
  {
    signal = null,
    gotoGoal = null,
    dimension = "",
    isUnreachableFn = null,
    markUnreachableFn = null,
    bedSyncTimeoutMs = 450,
    bedSyncPollMs = 40,
    onPlacedPos = null,
    onReclaimedPos = null,
    inShelter = false,
    isCramped = null,
    collectDrops = null,
    combatState = null,
    nowFn = () => Date.now(),
    checkSleepTime = true,
  } = {},
) {
  if (!bot || !bot.entity?.position) {
    return { ok: false, reason: "bot_not_ready", summary: "角色尚未就绪" };
  }

  // P0 Nether/End bed explosion guard: beds explode in any non-overworld dimension!
  const rawDim = dimension || bot?.game?.dimension || "overworld";
  const normalizedDim = normalizeDimension(rawDim) || "overworld";
  if (normalizedDim !== "overworld") {
    return {
      ok: false,
      reason: "bed_explodes_in_dimension",
      dimension: normalizedDim,
      summary: `在${normalizedDim}维度使用床会引爆，已安全拒绝`,
    };
  }

  if (typeof bot.sleep !== "function") {
    return { ok: false, reason: "sleep_unavailable", summary: "当前客户端不支持睡觉动作" };
  }

  // Recover from Mineflayer's stale bot.isSleeping=true leak (e.g. after death while sleeping)
  if (bot.isSleeping === true && !hasBedNearPosition(bot, bot.entity.position, 2.5)) {
    try {
      bot.isSleeping = false;
    } catch {
      // Ignore read-only mock properties
    }
  }

  // Pre-check time-of-day/thunder BEFORE walking or placing an inventory bed
  if (checkSleepTime && !isSleepTimeAllowed(bot)) {
    return {
      ok: false,
      reason: "not_night_or_thunder",
      sleep_error_detail: "not_night_yet",
      placed_bed: false,
      summary: "当前是白天且非雷暴天气，暂不能睡觉",
    };
  }

  const findAdjacentBedHalf = (bpos) => {
    if (typeof bot.blockAt !== "function" || !Array.isArray(bpos) || bpos.length < 3) return null;
    for (const [dx, dz] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ]) {
      const nb = bot.blockAt(vec3(bpos[0] + dx, bpos[1], bpos[2] + dz));
      if (nb && isBedName(normalizeCanonicalItemId(nb.name))) {
        return [bpos[0] + dx, bpos[1], bpos[2] + dz];
      }
    }
    return null;
  };

  const attemptSleepOnBed = async (initialBedBlock, bpos, placedBed, headPosHint = null) => {
    if (typeof gotoGoal === "function") {
      try {
        await gotoGoal(new GoalNear(bpos[0], bpos[1], bpos[2], 1), signal);
      } catch {
        if (signal?.aborted) {
          return {
            ok: false,
            reason: "mc_goal_cancelled",
            sleep_error_detail: "mc_goal_cancelled",
            bed_pos: bpos,
            placed_bed: placedBed,
          };
        }
        if (typeof markUnreachableFn === "function") {
          markUnreachableFn(vec3(bpos[0], bpos[1], bpos[2]));
        }
        return {
          ok: false,
          reason: "bed_unreachable",
          sleep_error_detail: "bed_unreachable",
          bed_pos: bpos,
          placed_bed: placedBed,
        };
      }
    }
    if (signal?.aborted) {
      return {
        ok: false,
        reason: "mc_goal_cancelled",
        sleep_error_detail: "mc_goal_cancelled",
        bed_pos: bpos,
        placed_bed: placedBed,
      };
    }

    const refreshBedBlock = (targetTuple = bpos) => {
      if (typeof bot.blockAt === "function" && Array.isArray(targetTuple)) {
        const fresh = bot.blockAt(vec3(targetTuple[0], targetTuple[1], targetTuple[2]));
        if (fresh && isBedName(normalizeCanonicalItemId(fresh.name))) {
          return fresh;
        }
      }
      if (typeof bot.findBlocks === "function" && typeof bot.blockAt === "function") {
        const foundNear =
          bot.findBlocks({
            matching: (b) => Boolean(b && isBedName(b.name)),
            point: bot.entity.position,
            maxDistance: 6,
            count: 2,
          }) || [];
        if (foundNear.length > 0) {
          return bot.blockAt(foundNear[0]) || initialBedBlock;
        }
      }
      return initialBedBlock;
    };

    const otherHalfPos = headPosHint || findAdjacentBedHalf(bpos);
    let bedBlock = refreshBedBlock(bpos);
    let sleepErr = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      clearBotControlStates(bot);
      try {
        await bot.sleep(bedBlock);
        sleepErr = null;
        break;
      } catch (err) {
        sleepErr = err;
        if (signal?.aborted) break;
        const mapped = mapSleepError(err);
        if (attempt === 0 && mapped.reason === "already_sleeping") {
          if (typeof bot.wake === "function") {
            try {
              await bot.wake();
            } catch {
              // Ignore wake errors when recovering from stale sleeping state
            }
          }
          try {
            bot.isSleeping = false;
          } catch {
            // Ignore read-only mock properties
          }
          continue;
        }
        if (attempt === 0 && mapped.reason === "bed_sync_incomplete") {
          const synced = await waitForCompleteBed(bot, bpos, {
            signal,
            maxWaitMs: Math.max(200, bedSyncTimeoutMs),
            pollMs: bedSyncPollMs,
          });
          bedBlock = synced || refreshBedBlock(bpos);
          continue;
        }
        if (
          attempt < 2 &&
          (mapped.reason === "bed_too_far" ||
            mapped.reason === "cant_click_bed" ||
            mapped.reason === "sleep_timeout")
        ) {
          const retryPos = attempt === 0 && otherHalfPos ? otherHalfPos : bpos;
          if (typeof gotoGoal === "function") {
            try {
              await gotoGoal(new GoalNear(retryPos[0], retryPos[1], retryPos[2], 1), signal);
            } catch {
              // Keep trying best-effort click on current position
            }
          }
          if (signal?.aborted) break;
          clearBotControlStates(bot);
          if (typeof bot.lookAt === "function") {
            try {
              await bot.lookAt(vec3(retryPos[0] + 0.5, retryPos[1] + 0.5, retryPos[2] + 0.5), true);
            } catch {
              // Ignore lookAt errors
            }
          }
          bedBlock = refreshBedBlock(retryPos);
          continue;
        }
        break;
      }
    }

    if (sleepErr) {
      const { reason, detail } = mapSleepError(sleepErr);
      return {
        ok: false,
        reason,
        sleep_error_detail: detail,
        bed_pos: bpos,
        placed_bed: placedBed,
      };
    }
    return { ok: true, bed_pos: bpos, placed_bed: placedBed };
  };

  let lastFailure = null;

  // 1. Iterate ALL candidate nearby beds (sorted by distance, skipping blacklisted / already-tried)
  if (typeof bot.findBlocks === "function" && typeof bot.blockAt === "function") {
    const found =
      bot.findBlocks({
        matching: (b) => Boolean(b && isBedName(b.name)),
        point: bot.entity.position,
        maxDistance: BED_SEARCH_RADIUS,
        count: 16,
      }) || [];
    const origin = bot.entity.position;
    const candidates = [];
    const seenKeys = new Set();
    for (const p of found) {
      const blk = bot.blockAt(p);
      if (!blk || !isBedName(normalizeCanonicalItemId(blk.name))) continue;
      const bp = blk.position ?? p;
      const bpos = [Math.floor(bp.x), Math.floor(bp.y), Math.floor(bp.z)];
      const key = bpos.join(",");
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      if (typeof isUnreachableFn === "function" && isUnreachableFn(bp)) continue;
      const dist = Math.hypot(bp.x - origin.x, bp.y - origin.y, bp.z - origin.z);
      candidates.push({ blk, bpos, dist });
    }
    candidates.sort((a, b) => a.dist - b.dist);

    for (const cand of candidates) {
      if (signal?.aborted) {
        return { ok: false, reason: "mc_goal_cancelled", summary: "睡觉已取消" };
      }
      const res = await attemptSleepOnBed(cand.blk, cand.bpos, false);
      if (res.ok) {
        return {
          ok: true,
          slept: true,
          placed_bed: false,
          bed_pos: res.bed_pos,
          summary: `已在(${res.bed_pos.join(",")})入睡`,
        };
      }
      lastFailure = res;
      if (
        res.reason === "mc_goal_cancelled" ||
        res.reason === "not_night_or_thunder" ||
        res.reason === "monsters_nearby" ||
        res.reason === "already_sleeping"
      ) {
        return {
          ok: false,
          reason: res.reason,
          sleep_error_detail: res.sleep_error_detail || res.reason,
          placed_bed: false,
          bed_pos: res.bed_pos,
          summary: res.reason === "mc_goal_cancelled" ? "睡觉已取消" : `无法入睡:${res.reason}`,
        };
      }
      // Existing bed was unreachable/occupied/broken: continue trying remaining nearby beds
    }
  }

  // 2. Fallback: place an inventory bed if no existing bed was found or all existing beds were unreachable/occupied
  const bedItem = getInventoryItems(bot).find((it) => isBedName(extractCanonicalItemName(it)));
  if (bedItem) {
    // Do NOT waste an inventory bed inside a 1x1x2 shelter or cramped box where a 2-block bed cannot be slept in
    const crampedForBed =
      Boolean(inShelter) ||
      (typeof isCramped === "boolean" ? isCramped : false) ||
      (inShelter === true && isCrampedEnclosedSpace(bot, { inShelter: true }));
    if (crampedForBed) {
      return {
        ok: false,
        reason: "in_shelter_too_cramped",
        sleep_error_detail: "in_shelter_too_cramped",
        placed_bed: false,
        summary: "掩体空间过窄，无法放置双格床入睡，请先离开掩体或在安全空地放床",
      };
    }

    // Do NOT drop an inventory bed when hostiles are already inside the vanilla sleep monster box
    if (hasMonstersInSleepBox(bot, bot.entity.position, { combatState, nowMs: nowFn() })) {
      return {
        ok: false,
        reason: "monsters_nearby",
        sleep_error_detail: "monsters_nearby",
        placed_bed: false,
        summary: "附近有怪物游荡，无法放置床并入睡",
      };
    }

    const bedItemName = extractCanonicalItemName(bedItem);
    const placed = await placeInventoryItemSafely(bot, bedItem, { requireDouble: true, signal });
    if (placed.ok) {
      // Wait briefly for Paper to send both foot & head block_update packets before
      // calling bot.sleep(), avoiding the 1-tick "there's only half bed" race.
      const syncedBlock = await waitForCompleteBed(bot, placed.pos, {
        signal,
        maxWaitMs: bedSyncTimeoutMs,
        pollMs: bedSyncPollMs,
      });
      const bedBlock = syncedBlock || placed.block;
      const bpos = bedBlock?.position
        ? [Math.floor(bedBlock.position.x), Math.floor(bedBlock.position.y), Math.floor(bedBlock.position.z)]
        : placed.pos;
      // Locate BOTH bed halves (foot + head) so anti-grief never mistakes either half of our own bed for a player base!
      let headPos = findAdjacentBedHalf(bpos);
      if (!headPos && Array.isArray(placed.headPos) && placed.headPos.length >= 3) {
        headPos = [Math.floor(placed.headPos[0]), Math.floor(placed.headPos[1]), Math.floor(placed.headPos[2])];
      } else if (!headPos && Array.isArray(placed.headDir) && placed.headDir.length >= 2) {
        headPos = [bpos[0] + placed.headDir[0], bpos[1], bpos[2] + placed.headDir[1]];
      }
      const placedPositions = headPos ? [bpos, headPos] : [bpos];
      if (typeof onPlacedPos === "function") {
        for (const p of placedPositions) {
          try {
            onPlacedPos(p);
          } catch {
            // Ignore placed-pos callback errors
          }
        }
      }
      const res = await attemptSleepOnBed(bedBlock, bpos, true, headPos);
      if (res.ok) {
        return {
          ok: true,
          slept: true,
          placed_bed: true,
          bed_reclaimed: false,
          bed_pos: res.bed_pos,
          ...(headPos ? { bed_head_pos: headPos } : {}),
          placed_positions: placedPositions,
          summary: `已放床并入睡(${res.bed_pos.join(",")})`,
        };
      }

      // Sleep failed on a newly placed bed: reclaim it when safe so we don't leak beds in the wild!
      let bedReclaimed = false;
      const closeDanger = findNearestUnoccludedHostile(bot, 6, combatState, nowFn());
      if (
        !signal?.aborted &&
        res.reason !== "mc_goal_cancelled" &&
        !closeDanger &&
        typeof bot.dig === "function" &&
        typeof bot.blockAt === "function"
      ) {
        const liveBed =
          bot.blockAt(vec3(bpos[0], bpos[1], bpos[2])) ||
          (headPos ? bot.blockAt(vec3(headPos[0], headPos[1], headPos[2])) : null);
        if (liveBed && isBedName(normalizeCanonicalItemId(liveBed.name))) {
          const bedDropSet = bedItemName ? new Set([bedItemName]) : null;
          const beforeBedInv = bedDropSet ? countInventoryMatchingSet(bot, bedDropSet) : null;
          try {
            clearBotControlStates(bot);
            await bot.dig(liveBed);
            bedReclaimed = true;
            if (typeof collectDrops === "function") {
              await collectDrops(bot, bpos, signal, {
                ...(bedDropSet ? { expectedDropSet: bedDropSet, beforeExpectedInv: beforeBedInv } : {}),
                maxAttempts: 2,
              });
            }
            if (typeof onReclaimedPos === "function") {
              for (const p of placedPositions) {
                try {
                  onReclaimedPos(p);
                } catch {
                  // Ignore callback errors
                }
              }
            }
          } catch {
            bedReclaimed = false;
          }
        }
      }

      return {
        ok: false,
        reason: res.reason,
        sleep_error_detail: res.sleep_error_detail || res.reason,
        placed_bed: true,
        bed_reclaimed: bedReclaimed,
        bed_pos: res.bed_pos,
        ...(headPos ? { bed_head_pos: headPos } : {}),
        placed_positions: bedReclaimed ? [] : placedPositions,
        summary:
          res.reason === "mc_goal_cancelled"
            ? "睡觉已取消"
            : bedReclaimed
              ? `无法入睡:${res.reason}（已自动收回刚放下的床）`
              : `无法入睡:${res.reason}（床留在${res.bed_pos.join(",")}）`,
      };
    }
    if (placed.reason === "mc_goal_cancelled") {
      return { ok: false, reason: "mc_goal_cancelled", summary: "睡觉已取消" };
    }
    if (!lastFailure) {
      const failReason = placed.reason || "no_safe_placement_spot";
      return {
        ok: false,
        reason: failReason,
        sleep_error_detail: failReason === "no_safe_placement_spot" ? "bed_blocked" : failReason,
        placed_bed: false,
        summary: `无法放置床:${failReason}`,
      };
    }
  }

  if (lastFailure) {
    return {
      ok: false,
      reason: lastFailure.reason,
      sleep_error_detail: lastFailure.sleep_error_detail || lastFailure.reason,
      placed_bed: false,
      bed_pos: lastFailure.bed_pos,
      summary: lastFailure.reason === "bed_unreachable" ? "无法走到床边" : `无法入睡:${lastFailure.reason}`,
    };
  }

  return {
    ok: false,
    reason: "no_bed_nearby",
    sleep_error_detail: "no_bed_nearby",
    placed_bed: false,
    summary: "附近和背包都没有床",
  };
}
