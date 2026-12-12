import {
  MOVEMENT_PROFILES,
  clearBotControlStates,
  hasPickaxeInInventory,
} from "./navigation_protection.mjs";
import {
  applyMovementProfile,
  applyPaperPhysicsMargin,
  installPillarPlaceGuard,
  isBotCurrentlyInWater,
} from "./navigation_profiles.mjs";

export * from "./navigation_protection.mjs";
export * from "./navigation_profiles.mjs";

function posTuple(pos) {
  if (!pos || typeof pos !== "object") return null;
  const x = Number(pos.x);
  const y = Number(pos.y);
  const z = Number(pos.z);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  return [x, y, z];
}

function dist3d(a, b) {
  if (!a || !b) return 0;
  return Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
}

function isAlreadyAtGoal(bot, goal) {
  const cur = bot?.entity?.position;
  if (!cur || typeof goal?.isEnd !== "function") return false;
  try {
    return Boolean(
      goal.isEnd({
        x: Math.floor(cur.x ?? 0),
        y: Math.floor(cur.y ?? 0),
        z: Math.floor(cur.z ?? 0),
      }),
    );
  } catch {
    return false;
  }
}

const NAV_EPOCHS = new WeakMap();

/**
 * Return the current monotonic navigation epoch for `bot`.
 * Used to guard asynchronous cleanup of an aborted goal from wiping out
 * a newer flee/defense goal installed after `advanceNavEpoch(bot)`.
 */
export function getNavEpoch(bot) {
  if (!bot || typeof bot !== "object") return 0;
  return NAV_EPOCHS.get(bot) ?? 0;
}

/**
 * Monotonically advance `bot`'s navigation epoch so any in-flight `navigateToGoal`
 * or `runSingleNavigation` cleanup sees a stale epoch and skips stopping pathfinder,
 * clearing controls, or resetting the movement profile.
 */
export function advanceNavEpoch(bot) {
  if (!bot || typeof bot !== "object") return 0;
  const next = (NAV_EPOCHS.get(bot) ?? 0) + 1;
  NAV_EPOCHS.set(bot, next);
  return next;
}

function stopPathfinderSafe(bot) {
  try {
    bot?.pathfinder?.stop?.();
  } catch {
    // Ignore stop errors
  }
  try {
    bot?.pathfinder?.setGoal?.(null);
  } catch {
    // Ignore setGoal clear errors
  }
}

function isBotActivelyModifyingTerrain(bot) {
  if (!bot) return false;
  try {
    if (bot.pathfinder?.isMining?.()) return true;
  } catch {
    // Ignore custom mock errors
  }
  try {
    if (bot.pathfinder?.isBuilding?.()) return true;
  } catch {
    // Ignore custom mock errors
  }
  return Boolean(bot.targetDigBlock);
}

function estimateGoalDistance(bot, goal) {
  const cur = bot?.entity?.position;
  if (!cur || !goal) return null;
  if (
    typeof goal.x === "number" &&
    Number.isFinite(goal.x) &&
    typeof goal.z === "number" &&
    Number.isFinite(goal.z)
  ) {
    const dx = goal.x - (cur.x ?? 0);
    const dz = goal.z - (cur.z ?? 0);
    const dy =
      typeof goal.y === "number" && Number.isFinite(goal.y) ? goal.y - (cur.y ?? 0) : 0;
    return Math.hypot(dx, dy, dz);
  }
  if (typeof goal.heuristic === "function") {
    try {
      const h = Number(
        goal.heuristic({
          x: Math.floor(cur.x ?? 0),
          y: Math.floor(cur.y ?? 0),
          z: Math.floor(cur.z ?? 0),
        }),
      );
      if (Number.isFinite(h) && h >= 0) return h;
    } catch {
      // Ignore heuristic errors
    }
  }
  return null;
}

/**
 * Single-profile navigation driver that replaces upstream `mineflayer-pathfinder/lib/goto.js`.
 * - Uses direct event-driven `setGoal(goal)` on live `mineflayer-pathfinder` bots
 *   (immune to `lib/goto.js:23` resolving silently on `noPath` with `path.length === 0`).
 * - Falls back seamlessly to `bot.pathfinder.goto(goal)` (with `path_update` `noPath`
 *   interception) on lightweight unit-test mocks that only mock `goto`.
 * - Guards goal/control cleanup behind `getNavEpoch(bot) === myEpoch` so an aborted
 *   goal never wipes out a newer flee/defense goal.
 */
export async function runSingleNavigation(
  bot,
  goal,
  {
    profile = MOVEMENT_PROFILES.CRUISE_WALK,
    profileOpts = {},
    signal = null,
    stuckCheckIntervalMs = 2_500,
    onStuckStrike = null,
    useEventDriver = null,
    maxResetThrash = 6,
    maxPartialStall = 8,
    navEpoch = null,
    nowFn = Date.now,
  } = {},
) {
  if (!bot?.pathfinder) {
    throw new Error("pathfinder_unavailable");
  }
  if (signal?.aborted) {
    return { ok: false, aborted: true, reason: "mc_goal_cancelled", movedBlocks: 0, profile };
  }

  const myEpoch = Number.isInteger(navEpoch) ? navEpoch : getNavEpoch(bot);
  const startPos = posTuple(bot.entity?.position);
  applyMovementProfile(bot, profile, profileOpts);

  const hasLiveEventDriver =
    useEventDriver === true ||
    (useEventDriver !== false &&
      typeof bot.pathfinder.getPathTo === "function" &&
      typeof bot.pathfinder.setGoal === "function" &&
      typeof bot.on === "function");

  if (!hasLiveEventDriver && typeof bot.pathfinder.goto !== "function") {
    throw new Error("pathfinder_unavailable");
  }

  let settled = false;
  let stuckTimer = null;
  let nudgeTimer = null;
  let lastPos = startPos;
  let lastPartialPos = startPos;
  let lastPartialProgressAtMs = nowFn();
  let stuckStrikes = 0;
  let unsticking = false;
  let resetThrashCount = 0;
  let partialStallCount = 0;
  let noPathDetected = false;
  let noPathReason = "";

  const computeMoved = () => {
    const endPos = posTuple(bot.entity?.position);
    return startPos && endPos ? dist3d(startPos, endPos) : 0;
  };

  let resolveRun;
  const runPromise = new Promise((resolve) => {
    resolveRun = resolve;
  });

  const finish = (result, { clearGoal = true } = {}) => {
    if (settled) return;
    settled = true;
    cleanup({ clearGoal });
    resolveRun({
      movedBlocks: computeMoved(),
      profile,
      ...result,
    });
  };

  const triggerMicroNudge = () => {
    if (getNavEpoch(bot) !== myEpoch) return;
    try {
      bot.setControlState?.("jump", true);
      if (nudgeTimer) clearTimeout(nudgeTimer);
      nudgeTimer = setTimeout(() => {
        nudgeTimer = null;
        if (getNavEpoch(bot) !== myEpoch) return;
        try {
          bot.setControlState?.("jump", false);
        } catch {
          // Ignore jump release errors
        }
      }, 220);
      if (typeof nudgeTimer.unref === "function") nudgeTimer.unref();
    } catch {
      // Ignore micro-nudge errors
    }
  };

  const onAbort = () => {
    finish({ ok: false, aborted: true, reason: "mc_goal_cancelled" });
  };

  const onGoalReached = () => {
    finish({ ok: true, reason: "goal_reached" }, { clearGoal: false });
  };

  const onPathStop = () => {
    if (signal?.aborted) {
      finish({ ok: false, aborted: true, reason: "mc_goal_cancelled" }, { clearGoal: false });
    } else {
      finish({ ok: false, reason: "path_stopped" }, { clearGoal: false });
    }
  };

  const onGoalUpdated = (newGoal) => {
    if (newGoal !== goal) {
      finish(
        {
          ok: false,
          aborted: Boolean(signal?.aborted),
          reason: signal?.aborted ? "mc_goal_cancelled" : "goal_changed",
        },
        { clearGoal: false },
      );
    }
  };

  const onPathReset = (reason) => {
    if (settled) return;
    const r = String(reason || "");
    if (r === "dig_error" || r === "place_error" || r === "no_scaffolding_blocks") {
      resetThrashCount += 1;
      if (resetThrashCount >= maxResetThrash) {
        finish({ ok: false, reason: "path_thrashing" });
      }
    }
  };

  const onPathUpdate = (results) => {
    if (settled || !results || typeof results !== "object") return;
    const status = String(results.status || "");
    const len = Array.isArray(results.path) ? results.path.length : -1;

    if (status === "noPath" || status === "timeout") {
      if (isAlreadyAtGoal(bot, goal)) {
        if (hasLiveEventDriver) {
          finish({ ok: true, reason: "goal_reached" });
        }
        return;
      }
      const errReason = status === "timeout" ? "path_timeout" : "no_path";
      noPathDetected = true;
      noPathReason = errReason;
      if (hasLiveEventDriver) {
        finish({ ok: false, reason: errReason });
      }
      return;
    }

    if (status === "success" && len === 0 && hasLiveEventDriver && isAlreadyAtGoal(bot, goal)) {
      finish({ ok: true, reason: "goal_reached" });
      return;
    }

    if (status === "partial") {
      const cur = posTuple(bot.entity?.position);
      const now = nowFn();
      if (isBotActivelyModifyingTerrain(bot)) {
        if (cur) lastPartialPos = cur;
        lastPartialProgressAtMs = now;
        partialStallCount = 0;
        return;
      }
      const moved = lastPartialPos && cur ? dist3d(lastPartialPos, cur) : 0;
      if (moved >= 0.25) {
        partialStallCount = 0;
        lastPartialPos = cur;
        lastPartialProgressAtMs = now;
      } else {
        if (!lastPartialPos && cur) {
          lastPartialPos = cur;
          lastPartialProgressAtMs = now;
        }
        const goalDist = estimateGoalDistance(bot, goal);
        const isLongPathStream = goalDist !== null && goalDist > 48 && len >= 4;
        if (isLongPathStream) {
          // Normal >48m partial path streaming emits frequent updates while walking;
          // only count a stall sample after >= 500ms without >= 0.25m displacement.
          if (now - lastPartialProgressAtMs >= 500) {
            partialStallCount += 1;
            lastPartialProgressAtMs = now;
            if (hasLiveEventDriver && partialStallCount >= maxPartialStall) {
              finish({ ok: false, reason: "path_partial_stall" });
            }
          }
        } else {
          partialStallCount += 1;
          if (hasLiveEventDriver && partialStallCount >= maxPartialStall) {
            finish({ ok: false, reason: "path_partial_stall" });
          }
        }
      }
    } else if (status === "success") {
      partialStallCount = 0;
      const cur = posTuple(bot.entity?.position);
      if (cur) lastPartialPos = cur;
      lastPartialProgressAtMs = nowFn();
    }
  };

  const cleanup = ({ clearGoal = true } = {}) => {
    signal?.removeEventListener?.("abort", onAbort);
    bot.removeListener?.("path_update", onPathUpdate);
    if (hasLiveEventDriver) {
      bot.removeListener?.("goal_reached", onGoalReached);
      bot.removeListener?.("path_stop", onPathStop);
      bot.removeListener?.("goal_updated", onGoalUpdated);
      bot.removeListener?.("path_reset", onPathReset);
    }
    if (stuckTimer) {
      clearInterval(stuckTimer);
      stuckTimer = null;
    }
    if (nudgeTimer) {
      clearTimeout(nudgeTimer);
      nudgeTimer = null;
    }
    if (getNavEpoch(bot) === myEpoch) {
      if (clearGoal) {
        stopPathfinderSafe(bot);
      }
      clearBotControlStates(bot);
    }
  };

  signal?.addEventListener?.("abort", onAbort, { once: true });
  bot.on?.("path_update", onPathUpdate);

  if (stuckCheckIntervalMs > 0 && startPos) {
    stuckTimer = setInterval(() => {
      if (settled || signal?.aborted || unsticking) return;
      if (getNavEpoch(bot) !== myEpoch) {
        finish({ ok: false, aborted: true, reason: "mc_goal_cancelled" }, { clearGoal: false });
        return;
      }
      const curPos = posTuple(bot.entity?.position);
      if (!curPos) return;
      // Never nudge or count stuck strikes while pathfinder/bot is actively digging or building
      if (isBotActivelyModifyingTerrain(bot)) {
        lastPos = curPos;
        stuckStrikes = 0;
        return;
      }
      const moved = lastPos ? dist3d(lastPos, curPos) : 0;
      lastPos = curPos;
      if (moved >= 0.35) {
        stuckStrikes = 0;
        return;
      }
      stuckStrikes += 1;
      if (stuckStrikes === 1) {
        triggerMicroNudge();
        return;
      }
      if (stuckStrikes === 2 && typeof onStuckStrike === "function") {
        unsticking = true;
        void Promise.resolve(onStuckStrike(bot, signal))
          .catch(() => false)
          .finally(() => {
            unsticking = false;
            if (!settled && !signal?.aborted && getNavEpoch(bot) === myEpoch) {
              triggerMicroNudge();
            }
          });
        return;
      }
      finish({ ok: false, reason: "path_stuck" });
    }, stuckCheckIntervalMs);
    if (typeof stuckTimer.unref === "function") stuckTimer.unref();
  }

  if (hasLiveEventDriver) {
    bot.on("goal_reached", onGoalReached);
    bot.on("path_stop", onPathStop);
    bot.on("goal_updated", onGoalUpdated);
    bot.on("path_reset", onPathReset);
    try {
      bot.pathfinder.setGoal(goal, false);
    } catch (err) {
      finish({ ok: false, reason: "path_error", error: err });
    }
    return await runPromise;
  }

  // Mock/compatibility driver when `bot.pathfinder.goto` is provided without live `getPathTo`.
  Promise.resolve()
    .then(() => bot.pathfinder.goto(goal))
    .then(
      () => {
        if (settled) return;
        if (signal?.aborted) {
          finish({ ok: false, aborted: true, reason: "mc_goal_cancelled" }, { clearGoal: false });
          return;
        }
        if (noPathDetected) {
          finish({ ok: false, reason: noPathReason || "no_path" }, { clearGoal: false });
          return;
        }
        finish({ ok: true, reason: "goal_reached" }, { clearGoal: false });
      },
      (err) => {
        if (settled) return;
        if (signal?.aborted) {
          finish({ ok: false, aborted: true, reason: "mc_goal_cancelled" }, { clearGoal: false });
          return;
        }
        const reason =
          err?.code === "path_stuck"
            ? "path_stuck"
            : /timeout/i.test(String(err?.name || err?.message || ""))
              ? "path_timeout"
              : "no_path";
        finish({ ok: false, reason, error: err }, { clearGoal: false });
      },
    );

  return await runPromise;
}

/**
 * High-level tiered navigation engine:
 * Starts with `startProfile` (default `cruise_walk` for zero terrain change),
 * automatically escalates on `no_path`/`path_stuck` to `natural_traverse`
 * (Default-Deny natural soft terrain + player-build aura + safe scaffolding),
 * and optionally to `escape_rock` when carrying a pickaxe.
 */
export async function navigateToGoal(
  bot,
  goal,
  {
    signal = null,
    startProfile = MOVEMENT_PROFILES.CRUISE_WALK,
    escalate = true,
    escalateOnStuck = true,
    allowRockEscape = true,
    allowRockStep = false,
    profileOpts = {},
    stuckCheckIntervalMs = 2_500,
    onStuckStrike = null,
    onBeforeEscalate = null,
    useEventDriver = null,
    restoreDefaultAfter = true,
    nowFn = Date.now,
  } = {},
) {
  if (!bot?.pathfinder) {
    throw new Error("pathfinder_unavailable");
  }
  const myEpoch = getNavEpoch(bot);
  const ladder = [startProfile];
  if (escalate) {
    if (startProfile === MOVEMENT_PROFILES.CRUISE_WALK) {
      ladder.push(MOVEMENT_PROFILES.NATURAL_TRAVERSE);
    }
    if (
      allowRockEscape &&
      (startProfile === MOVEMENT_PROFILES.CRUISE_WALK ||
        startProfile === MOVEMENT_PROFILES.NATURAL_TRAVERSE) &&
      hasPickaxeInInventory(bot)
    ) {
      ladder.push(MOVEMENT_PROFILES.ESCAPE_ROCK);
    }
  }

  let lastResult = { ok: false, reason: "no_path", movedBlocks: 0, profile: startProfile };
  let totalMoved = 0;
  const startPos = posTuple(bot.entity?.position);

  try {
    for (let idx = 0; idx < ladder.length; idx += 1) {
      if (signal?.aborted || getNavEpoch(bot) !== myEpoch) {
        return {
          ok: false,
          aborted: true,
          reason: "mc_goal_cancelled",
          movedBlocks: totalMoved,
          profileUsed: ladder[idx],
          attempts: idx,
        };
      }
      const profile = ladder[idx];
      const useRockStepThisAttempt =
        Boolean(allowRockStep) &&
        (profile !== MOVEMENT_PROFILES.CRUISE_WALK || ladder.length === 1);
      const effectiveProfileOpts = useRockStepThisAttempt
        ? { ...profileOpts, allowRockStep: true }
        : profileOpts;
      const res = await runSingleNavigation(bot, goal, {
        profile,
        profileOpts: effectiveProfileOpts,
        signal,
        stuckCheckIntervalMs,
        onStuckStrike,
        useEventDriver,
        navEpoch: myEpoch,
        nowFn,
      });
      const curPos = posTuple(bot.entity?.position);
      totalMoved = startPos && curPos ? dist3d(startPos, curPos) : Math.max(totalMoved, res.movedBlocks ?? 0);
      lastResult = res;

      if (res.ok || res.aborted || signal?.aborted || getNavEpoch(bot) !== myEpoch) {
        return {
          ...res,
          aborted: Boolean(res.aborted || signal?.aborted || getNavEpoch(bot) !== myEpoch),
          movedBlocks: totalMoved,
          profileUsed: profile,
          attempts: idx + 1,
        };
      }

      const canEscalate =
        idx < ladder.length - 1 &&
        (res.reason === "no_path" ||
          res.reason === "path_timeout" ||
          res.reason === "path_partial_stall" ||
          res.reason === "path_thrashing" ||
          (escalateOnStuck && res.reason === "path_stuck"));
      if (!canEscalate) {
        break;
      }
      if (typeof onBeforeEscalate === "function") {
        try {
          await onBeforeEscalate({ fromProfile: profile, toProfile: ladder[idx + 1], result: res });
        } catch {
          // Best-effort escalation hook
        }
      }
    }

    return {
      ...lastResult,
      movedBlocks: totalMoved,
      profileUsed: lastResult.profile || startProfile,
      attempts: ladder.length,
    };
  } finally {
    const hasCustomBudget =
      profileOpts &&
      (profileOpts.thinkTimeout !== undefined || profileOpts.searchRadius !== undefined);
    if (
      getNavEpoch(bot) === myEpoch &&
      restoreDefaultAfter &&
      (ladder.length > 1 ||
        startProfile !== MOVEMENT_PROFILES.CRUISE_WALK ||
        hasCustomBudget ||
        Boolean(allowRockStep))
    ) {
      applyMovementProfile(bot, MOVEMENT_PROFILES.CRUISE_WALK);
    }
  }
}
