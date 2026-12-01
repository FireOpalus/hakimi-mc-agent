import vec3 from "vec3";
import { sanitizeMcText } from "./protocol.mjs";
import { extractCanonicalItemName, getInventoryItems } from "./survival.mjs";
import {
  MOVEMENT_PROFILES,
  NATURAL_SCAFFOLD_BLOCKS,
  advanceNavEpoch,
  clearBotControlStates,
  getNavEpoch,
  isNaturalFoliageBlock,
  isNaturalSoftBlock,
  isProtectedFromModification,
  navigateToGoal,
} from "./navigation.mjs";
import { SAFE_UNSTICK_SCAFFOLD_BLOCKS } from "./world_actions.mjs";
import { lowerShield } from "./combat.mjs";
import { isDefenseActivityActive } from "./defense.mjs";

export const SURVIVAL_INTERRUPTIBLE_GOALS = new Set([
  "goto",
  "explore",
  "gather",
  "mine",
  "craft",
  "smelt",
  "hunt",
  "acquire",
  "follow",
  "sleep",
  "chest",
  "place",
  "give",
  "drop_junk",
  "farm",
  "interact",
]);

export function sleepAbortable(ms, signal, { unref = false } = {}) {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve(true);
    }, ms);
    if (unref && typeof timer.unref === "function") {
      timer.unref();
    }
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

export function stopBackgroundMotion(rt, bot = rt.bot, { clearFollowing = true } = {}) {
  rt._evadePlan = null;
  if (clearFollowing) {
    rt._followingPlayer = null;
  }
  rt._clearCombatMicroTimer();
  if (bot) {
    if (rt._combatState?.shieldRaised) {
      lowerShield(bot, rt._combatState);
    }
    try {
      bot.pathfinder?.stop?.();
      bot.pathfinder?.setGoal?.(null);
    } catch {
      // Ignore pathfinder stop errors
    }
    clearBotControlStates(bot);
  }
}

export function restoreActivityAfterGoal(rt, outcome) {
  if (rt.paused) {
    rt.activity = "已暂停";
    return;
  }
  if (!rt.connected) {
    rt.activity = "待机";
    return;
  }
  if (outcome?.interrupted && isDefenseActivityActive(rt)) {
    return;
  }
  rt.activity = rt._shelterState.active ? "掩体避险" : "原地待命";
}

export function buildInterruptedGoalResponse(rt, outcome, actionLabel, extraFields = {}) {
  const reason = outcome?.interruptReason || outcome?.reason || "interrupted_by_threat";
  const mob = outcome?.threatMob || outcome?.threat_mob || "";
  const summary =
    reason === "interrupted_by_damage"
      ? mob
        ? `${actionLabel}因受到${mob}伤害中断，已切入躲避/防卫`
        : `${actionLabel}因受伤中断，已切入躲避/防卫`
      : reason === "interrupted_by_hazard"
        ? `${actionLabel}因环境危险中断，已停止作业`
        : reason === "interrupted_by_low_health"
          ? mob
            ? `${actionLabel}因残血遇险(${mob})中断，已切入躲避/回血`
            : `${actionLabel}因残血遇险中断，已切入躲避/回血`
          : mob
            ? `${actionLabel}因附近威胁(${mob})中断，已切入躲避/防卫`
            : `${actionLabel}因敌对威胁中断，已切入躲避/防卫`;
  return {
    ok: false,
    accepted: true,
    bridge_ready: true,
    paused: false,
    interrupted: true,
    reason,
    ...(mob ? { threat_mob: mob } : {}),
    ...extraFields,
    summary,
    snapshot: rt.getSnapshot(),
  };
}

export async function runBoundedGoal(rt, actionType, timeoutMs, fn) {
  rt._cancelActiveGoal();
  stopBackgroundMotion(rt, rt.bot, { clearFollowing: actionType !== "follow" });
  const boundedMs = Math.min(35_000, Math.max(100, timeoutMs ?? rt.actionTimeoutMs));
  const controller = new AbortController();
  let timer = null;
  let timedOut = false;
  let interruptInfo = null;
  let resolveAbort = null;

  rt._navEpoch = advanceNavEpoch(rt.bot) || (rt._navEpoch || 0) + 1;

  const cancel = () => {
    if (rt._activeGoalCancel === cancel) {
      rt._activeGoalCancel = null;
    }
    if (rt._activeGoalMeta?.cancel === cancel) {
      rt._activeGoalMeta = null;
    }
    if (!controller.signal.aborted) {
      controller.abort(interruptInfo?.reason || "mc_goal_cancelled");
    }
    try {
      rt.bot?.stopDigging?.();
    } catch {
      // Ignore stopDigging errors
    }
    try {
      rt.bot?.pathfinder?.stop?.();
      rt.bot?.pathfinder?.setGoal?.(null);
    } catch {
      // Ignore pathfinder stop errors
    }
    clearBotControlStates(rt.bot);
    if (resolveAbort) {
      const cb = resolveAbort;
      resolveAbort = null;
      cb();
    }
  };

  const meta = {
    actionType,
    cancel,
    interruptable: SURVIVAL_INTERRUPTIBLE_GOALS.has(actionType),
    interrupt: (reason, details = {}) => {
      if (interruptInfo || timedOut || controller.signal.aborted) return false;
      interruptInfo = {
        reason: reason || "interrupted_by_threat",
        threatMob: sanitizeMcText(details?.threatMob || "", 32),
      };
      cancel();
      return true;
    },
  };

  rt.activeTask = actionType;
  rt._activeGoalCancel = cancel;
  rt._activeGoalMeta = meta;
  rt._emitSnapshot();

  const abortPromise = new Promise((resolve) => {
    resolveAbort = () => {
      if (timedOut) {
        resolve({ timedOut: true });
      } else if (interruptInfo) {
        resolve({
          aborted: true,
          interrupted: true,
          interruptReason: interruptInfo.reason,
          threatMob: interruptInfo.threatMob,
        });
      } else {
        resolve({ aborted: true });
      }
    };
  });

  try {
    const fnPromise = Promise.resolve().then(() => fn(controller.signal));
    fnPromise.catch(() => {});
    const timeoutPromise = new Promise((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        cancel();
        resolve({ timedOut: true });
      }, boundedMs);
    });
    const res = await Promise.race([fnPromise, timeoutPromise, abortPromise]);
    if (timedOut) return { timedOut: true };
    if (interruptInfo) {
      return {
        aborted: true,
        interrupted: true,
        interruptReason: interruptInfo.reason,
        threatMob: interruptInfo.threatMob,
      };
    }
    if (controller.signal.aborted) return { aborted: true };
    return res;
  } catch (err) {
    if (timedOut) {
      return { timedOut: true };
    }
    if (interruptInfo) {
      return {
        aborted: true,
        interrupted: true,
        interruptReason: interruptInfo.reason,
        threatMob: interruptInfo.threatMob,
      };
    }
    if (controller.signal.aborted) {
      return { aborted: true };
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
    resolveAbort = null;
    rt._lastActivityOrHumanAtMs = rt.nowFn();
    const cleared = rt._activeGoalCancel === cancel || rt._activeGoalMeta === meta;
    if (rt._activeGoalCancel === cancel) {
      rt._activeGoalCancel = null;
    }
    if (rt._activeGoalMeta === meta) {
      rt._activeGoalMeta = null;
    }
    if (cleared) {
      rt._emitSnapshot();
    }
  }
}

export function isNearPlayerBuildSafe(bot, pos, ownPlacedPositions = null) {
  if (!bot || !pos) return false;
  return isProtectedFromModification(bot, pos, {
    ignorePositions: ownPlacedPositions,
  });
}

export async function tryNaturalUnstick(rt, bot, signal) {
  if (!bot?.entity?.position || typeof bot.blockAt !== "function") {
    return false;
  }
  if (signal?.aborted) return false;
  const pos = bot.entity.position;
  const bx = Math.floor(pos.x);
  const by = Math.floor(pos.y);
  const bz = Math.floor(pos.z);

  const safePillarBlocks = SAFE_UNSTICK_SCAFFOLD_BLOCKS;
  const ownPlaced = rt._ownPlacedPositions;

  const cardinal = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ];

  // 1. Clear overhanging natural leaves/foliage blocking head movement (zero griefing).
  let dug = 0;
  if (typeof bot.dig === "function") {
    const foliageCoords = [
      [bx, by + 2, bz],
      ...cardinal.map(([dx, dz]) => [bx + dx, by + 1, bz + dz]),
      ...cardinal.map(([dx, dz]) => [bx + dx, by, bz + dz]),
    ];
    for (const [fx, fy, fz] of foliageCoords) {
      if (dug >= 2 || signal?.aborted) break;
      const blk = bot.blockAt(vec3(fx, fy, fz));
      if (blk && isNaturalFoliageBlock(blk.name) && !isNearPlayerBuildSafe(bot, blk.position, ownPlaced)) {
        try {
          await bot.dig(blk);
          dug += 1;
        } catch {
          // Best-effort foliage clear
        }
      }
    }
  }
  if (dug > 0) return true;

  // 2. Inspect surrounding geometry: 2-deep pits, 1-high low-ceiling crawlspaces, or cliff pockets.
  const isSolidBlock = (blk) => Boolean(blk && blk.boundingBox !== "empty" && blk.name !== "air");
  const canDigNatural = (blk) =>
    Boolean(blk && isNaturalSoftBlock(blk.name) && !isNearPlayerBuildSafe(bot, blk.position, ownPlaced));
  let enclosedSides = 0;
  let headBlockedSides = 0;
  let steepDropSides = 0;
  let escapeStep = null;
  let lowCeilingStep = null;
  for (const [dx, dz] of cardinal) {
    const footSide = bot.blockAt(vec3(bx + dx, by, bz + dz));
    const headSide = bot.blockAt(vec3(bx + dx, by + 1, bz + dz));
    const aboveHead = bot.blockAt(vec3(bx + dx, by + 2, bz + dz));
    const footSolid = isSolidBlock(footSide);
    const headSolid = isSolidBlock(headSide);
    if (headSolid) {
      headBlockedSides += 1;
    }
    if (footSolid && headSolid) {
      enclosedSides += 1;
      const aboveClear =
        !aboveHead ||
        aboveHead.boundingBox === "empty" ||
        aboveHead.name === "air" ||
        isNaturalFoliageBlock(aboveHead.name);
      if (!escapeStep && canDigNatural(headSide) && aboveClear) {
        escapeStep = { headSide, aboveHead };
      }
    } else if (!footSolid && headSolid) {
      if (!lowCeilingStep && canDigNatural(headSide)) {
        lowCeilingStep = headSide;
      }
    } else if (!footSolid && !headSolid) {
      let hasSafeLanding = false;
      for (let drop = 1; drop <= 4; drop += 1) {
        const below = bot.blockAt(vec3(bx + dx, by - drop, bz + dz));
        if (isSolidBlock(below)) {
          hasSafeLanding = true;
          break;
        }
      }
      if (!hasSafeLanding) {
        steepDropSides += 1;
      }
    }
  }

  // 2a. 1-high natural dirt/grass crawlspace
  if (headBlockedSides >= 4 && typeof bot.dig === "function" && !signal?.aborted) {
    if (lowCeilingStep) {
      try {
        await bot.dig(lowCeilingStep);
        return true;
      } catch {
        // Fall through to skylight check
      }
    }
    const ceilingBlk = bot.blockAt(vec3(bx, by + 2, bz));
    const skyAbove = bot.blockAt(vec3(bx, by + 3, bz));
    const skyClear =
      !skyAbove ||
      skyAbove.boundingBox === "empty" ||
      skyAbove.name === "air" ||
      isNaturalFoliageBlock(skyAbove.name);
    if (canDigNatural(ceilingBlk) && skyClear) {
      try {
        await bot.dig(ceilingBlk);
        return true;
      } catch {
        // Best-effort skylight clear
      }
    }
  }

  const blockedSides = enclosedSides + steepDropSides;
  if (
    (enclosedSides >= 3 || (blockedSides >= 3 && enclosedSides >= 1)) &&
    escapeStep &&
    typeof bot.dig === "function" &&
    !signal?.aborted
  ) {
    try {
      if (
        escapeStep.aboveHead &&
        isNaturalFoliageBlock(escapeStep.aboveHead.name) &&
        !isNearPlayerBuildSafe(bot, escapeStep.aboveHead.position, ownPlaced)
      ) {
        await bot.dig(escapeStep.aboveHead);
      }
      await bot.dig(escapeStep.headSide);
      return true;
    } catch {
      // Best-effort natural pit unstick
    }
  }

  // 3. Stone/hard pit or cliff-backed crevice: jump and place 1 filler block underfoot.
  if (
    (enclosedSides >= 3 || (blockedSides >= 3 && enclosedSides >= 2)) &&
    !signal?.aborted &&
    typeof bot.placeBlock === "function" &&
    typeof bot.equip === "function"
  ) {
    const headroom = bot.blockAt(vec3(bx, by + 2, bz));
    const headroomClear =
      !headroom ||
      headroom.boundingBox === "empty" ||
      headroom.name === "air" ||
      headroom.name === "cave_air" ||
      headroom.name === "void_air";
    const underfoot = bot.blockAt(vec3(bx, by - 1, bz));
    const underfootSolid = Boolean(
      underfoot && underfoot.boundingBox !== "empty" && underfoot.name !== "air",
    );
    if (headroomClear && underfootSolid) {
      const invItems = getInventoryItems(bot);
      const pillarItem =
        invItems.find((it) => NATURAL_SCAFFOLD_BLOCKS.has(extractCanonicalItemName(it))) ||
        invItems.find((it) => safePillarBlocks.has(extractCanonicalItemName(it)));
      if (pillarItem) {
        try {
          await bot.equip(pillarItem, "hand");
          if (signal?.aborted) return false;
          bot.setControlState?.("jump", true);
          const jumpWaitMs = rt.stuckCheckIntervalMs >= 200 ? 160 : 10;
          const waited = await sleepAbortable(jumpWaitMs, signal);
          if (!waited || signal?.aborted) return false;
          await bot.placeBlock(underfoot, vec3(0, 1, 0));
          rt._recordOwnPlacedPos([bx, by, bz]);
          return true;
        } catch {
          // Best-effort pillar-up unstick
        } finally {
          try {
            bot.setControlState?.("jump", false);
          } catch {
            // Ignore control reset errors
          }
        }
      }
    }
  }
  return false;
}

export async function gotoGoal(rt, goal, signal, navOpts = {}) {
  const bot = rt.bot;
  if (!bot?.pathfinder) {
    throw new Error("pathfinder_unavailable");
  }
  const myBotEpoch = getNavEpoch(bot);
  const startProfile =
    navOpts.startProfile || navOpts.profile || MOVEMENT_PROFILES.CRUISE_WALK;
  const isCombatNoDig = startProfile === MOVEMENT_PROFILES.COMBAT_NODIG;
  const res = await navigateToGoal(bot, goal, {
    signal,
    startProfile,
    escalate: isCombatNoDig ? false : navOpts.escalate !== false,
    escalateOnStuck: isCombatNoDig ? false : navOpts.escalateOnStuck !== false,
    allowRockEscape: isCombatNoDig ? false : navOpts.allowRockEscape !== false,
    profileOpts: {
      health: rt.health,
      ignorePositions: rt._ownPlacedPositions,
      ...(navOpts.profileOpts || {}),
    },
    stuckCheckIntervalMs: rt.stuckCheckIntervalMs,
    onStuckStrike: isCombatNoDig ? null : (b, sig) => tryNaturalUnstick(rt, b, sig),
    restoreDefaultAfter: navOpts.restoreDefaultAfter !== false && getNavEpoch(bot) === myBotEpoch,
  });
  if (res.aborted || signal?.aborted || getNavEpoch(bot) !== myBotEpoch) {
    return { ...res, aborted: true };
  }
  if (!res.ok) {
    const err = new Error(res.reason || "path_stuck");
    err.code = "path_stuck";
    err.navReason = res.reason || "path_stuck";
    throw err;
  }
  return res;
}
