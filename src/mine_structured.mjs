import vec3 from "vec3";
import pathfinderPkg from "mineflayer-pathfinder";
import { normalizeCanonicalItemId } from "./protocol.mjs";
import { isReplaceableBlock, isSafeSolidGround } from "./block_rules.mjs";
import {
  equipBestHarvestTool,
  extractCanonicalItemName,
  getInventoryItems,
  tryAutoPlaceTorch,
} from "./survival.mjs";
import * as navigation from "./navigation.mjs";
import { checkHarvestToolTier, waitForStableGround } from "./world_actions.mjs";
import { classifyCombatEntity, distanceBetween, isEndermanProvoked } from "./combat.mjs";
import { computeSkyTelemetry, isBotInWater, scanRareBlocks, vecToTuple } from "./perception.mjs";
import { isNearPlayerBuildSafe } from "./goal_runner.mjs";
import {
  CARDINAL_4,
  CHASE_BLOCK_PREFERENCE,
  LAVA_NAMES,
  ORE_BLOCK_SET,
  WATER_NAMES,
  collectNearbyDrops,
  detectDigBlockHazard,
  expectedDropsForBlock,
  isBlockProtectedForGather,
  isGravityFallingBlockName,
  isUnripeCropBlock,
} from "./gather_drops.mjs";

const { goals } = pathfinderPkg;
const { GoalNear } = goals;

export async function executeStructuredMine(
  rt,
  bot,
  {
    mode = "staircase", targetY = null, maxSteps = 6, signal = null, progress = null,
    quarry = null,
  } = {},
) {
  const origin = bot?.entity?.position;
  if (!origin || typeof bot.blockAt !== "function" || typeof bot.dig !== "function") {
    return { ok: false, reason: "mine_unavailable", steps_completed: 0, collected_count: 0 };
  }
  const tierCheck = checkHarvestToolTier(bot, "stone");
  if (!tierCheck.ok) {
    return {
      ok: false,
      reason: "tool_tier_too_low",
      required_tool: tierCheck.requiredTool,
      best_tool: tierCheck.bestTool,
      steps_completed: 0,
      collected_count: 0,
    };
  }

  const startY = Math.floor(origin.y ?? 0);
  const hasExplicitTargetY = typeof targetY === "number" && Number.isFinite(targetY);
  const effectiveTargetY =
    mode === "staircase"
      ? hasExplicitTargetY
        ? Math.max(-59, Math.min(320, Math.floor(targetY)))
        : 16
      : startY;
  const isAscending = mode === "staircase" && hasExplicitTargetY && effectiveTargetY > startY;
  const direction = mode === "staircase" ? (isAscending ? "up" : "down") : "flat";

  // Record cave entry breadcrumb when starting underground descent from sky-exposed surface.
  if (!isAscending && rt.dimension === "overworld" && rt.skyExposed === true && !rt._caveEntryPos) {
    const startTuple = vecToTuple(origin);
    if (startTuple) {
      rt._caveEntryPos = [...startTuple];
    }
  }

  const isPassableExitCell = (x, y, z) => {
    try {
      const blk = bot.blockAt(vec3(x, y, z));
      if (!blk) return false;
      const name = normalizeCanonicalItemId(blk.name);
      if (
        LAVA_NAMES.has(name) ||
        WATER_NAMES.has(name) ||
        navigation.HAZARD_AVOID_BLOCKS.has(name)
      ) {
        return false;
      }
      if (blk.boundingBox === "empty") return true;
      if (!name || name === "air" || name === "cave_air" || name === "void_air") return true;
      return isReplaceableBlock(blk);
    } catch {
      return false;
    }
  };

  // True only when sky is exposed AND the bot is no longer boxed inside a >=2-deep vertical shaft
  // (at least one non-backtrack cardinal side is walkable at cy or 1-block jump cy+1).
  const isEmergedAtSurface = (cx, cy, cz, excludeBackDir = null) => {
    if (computeSkyTelemetry(rt, bot).skyExposed !== true) return false;
    for (const [sdx, sdz] of CARDINAL_4) {
      if (excludeBackDir && sdx === excludeBackDir[0] && sdz === excludeBackDir[1]) {
        continue;
      }
      if (
        isPassableExitCell(cx + sdx, cy + 1, cz + sdz) &&
        isPassableExitCell(cx + sdx, cy + 2, cz + sdz)
      ) {
        return true;
      }
    }
    return false;
  };

  // Upward escape early exit if already emerged on sky-exposed surface
  if (
    isAscending &&
    isEmergedAtSurface(
      Math.floor(origin.x ?? 0),
      startY,
      Math.floor(origin.z ?? 0),
      null,
    )
  ) {
    rt._caveEntryPos = null;
    if (progress) {
      progress.direction = "up";
      progress.reachedSurface = true;
      progress.currentY = startY;
    }
    const curTuple = vecToTuple(origin) || [0, startY, 0];
    return {
      ok: true,
      partial: false,
      mode,
      direction: "up",
      reached_surface: true,
      reached_target_y: true,
      steps_completed: 0,
      collected_count: 0,
      ores_found: 0,
      current_y: startY,
      target_y: effectiveTargetY,
      pos: curTuple,
      cave_entry_pos: null,
      rare_blocks: scanRareBlocks(rt, bot, 16),
    };
  }

  const collectNearbyHostiles = () => {
    const list = [];
    const nowMs = rt.nowFn();
    for (const ent of Object.values(bot.entities || {})) {
      if (!ent || ent === bot.entity || !ent.position) continue;
      const cls = classifyCombatEntity(ent, bot, rt._combatState, nowMs);
      if (cls !== "creeper" && cls !== "avoid" && cls !== "engageable") continue;
      const name = normalizeCanonicalItemId(String(ent.name || ""));
      if (name === "enderman" && !isEndermanProvoked(ent, rt._combatState, nowMs)) continue;
      const dist = distanceBetween(origin, ent.position);
      if (Number.isFinite(dist) && dist <= 16) {
        list.push({
          pos: ent.position,
          dist,
          cls,
          weight: cls === "creeper" ? 3.0 : cls === "avoid" ? 2.0 : 1.2,
        });
      }
    }
    return list;
  };

  const nearbyThreats = isAscending ? collectNearbyHostiles() : [];
  const hadNearbyThreatAtStart = nearbyThreats.some((t) => t.dist <= 12);

  const isOverheadHazardous = (x, y, z) => {
    try {
      const blk = bot.blockAt(vec3(x, y, z));
      if (!blk) return "";
      const name = normalizeCanonicalItemId(blk.name);
      if (!name || name === "air" || name === "cave_air" || name === "void_air") return "";
      if (LAVA_NAMES.has(name)) return "lava_ahead";
      if (WATER_NAMES.has(name)) return "water_overhead";
      if (blk.boundingBox === "empty") return "";
      if (isGravityFallingBlockName(name)) return "falling_block_overhead";
    } catch {
      // Ignore unloaded lookup
    }
    return "";
  };

  const pickSafeHeading = () => {
    const bx = Math.floor(origin.x ?? 0);
    const by = Math.floor(origin.y ?? 0);
    const bz = Math.floor(origin.z ?? 0);

    if (isAscending) {
      // Check shared corner headroom [bx, by+2, bz] for liquids (which have boundingBox:"empty") or solid hazards
      const cornerPos = [bx, by + 2, bz];
      const cornerBlk = bot.blockAt(vec3(...cornerPos));
      const cornerName = normalizeCanonicalItemId(cornerBlk?.name);
      if (LAVA_NAMES.has(cornerName) || WATER_NAMES.has(cornerName)) {
        return null;
      }
      const cornerSolid = Boolean(
        cornerBlk &&
          cornerBlk.boundingBox !== "empty" &&
          cornerName &&
          cornerName !== "air" &&
          cornerName !== "cave_air" &&
          cornerName !== "void_air",
      );
      if (cornerSolid) {
        if (
          cornerName === "bedrock" ||
          isBlockProtectedForGather(bot, cornerBlk, cornerPos, rt._ownPlacedPositions) ||
          detectDigBlockHazard(bot, cornerPos, { underground: true }) ||
          !checkHarvestToolTier(bot, cornerName).ok ||
          isOverheadHazardous(bx, by + 3, bz)
        ) {
          return null;
        }
      }

      let bestDir = null;
      let bestScore = -Infinity;
      for (const [dx, dz] of CARDINAL_4) {
        const floorBlk = bot.blockAt(vec3(bx + dx, by, bz + dz));
        const floorName = normalizeCanonicalItemId(floorBlk?.name);
        if (
          !floorBlk ||
          floorBlk.boundingBox === "empty" ||
          !floorName ||
          LAVA_NAMES.has(floorName) ||
          WATER_NAMES.has(floorName)
        ) {
          continue;
        }
        if (isOverheadHazardous(bx + dx, by + 4, bz + dz)) {
          continue;
        }

        let safe = true;
        let openAirCount = 0;
        for (const dy of [1, 2, 3]) {
          const pos = [bx + dx, by + dy, bz + dz];
          const blk = bot.blockAt(vec3(...pos));
          const blkName = normalizeCanonicalItemId(blk?.name);
          // Check liquids BEFORE boundingBox==="empty" (Mineflayer water/lava have empty boundingBox)
          if (LAVA_NAMES.has(blkName) || WATER_NAMES.has(blkName)) {
            safe = false;
            break;
          }
          const isEmpty =
            !blk ||
            blk.boundingBox === "empty" ||
            !blkName ||
            blkName === "air" ||
            blkName === "cave_air" ||
            blkName === "void_air";
          if (isEmpty) {
            openAirCount += 1;
            continue;
          }
          if (
            blkName === "bedrock" ||
            isBlockProtectedForGather(bot, blk, pos, rt._ownPlacedPositions) ||
            detectDigBlockHazard(bot, pos, { underground: true }) ||
            !checkHarvestToolTier(bot, blkName).ok
          ) {
            safe = false;
            break;
          }
        }
        if (!safe) continue;

        let score = openAirCount * 0.4;
        for (const threat of nearbyThreats) {
          const awayX = (origin.x ?? bx) - (threat.pos.x ?? 0);
          const awayZ = (origin.z ?? bz) - (threat.pos.z ?? 0);
          const awayLen = Math.hypot(awayX, awayZ);
          if (awayLen > 0.1) {
            const dot = dx * (awayX / awayLen) + dz * (awayZ / awayLen);
            score += threat.weight * dot * (16 / Math.max(2, threat.dist));
          }
        }

        // Small lookahead bonus when step 2 overhead is also hazard-free
        if (!isOverheadHazardous(bx + dx * 2, by + 5, bz + dz * 2)) {
          score += 1.0;
        }

        if (score > bestScore) {
          bestScore = score;
          bestDir = [dx, dz];
        }
      }
      return bestDir;
    }

    for (const [dx, dz] of CARDINAL_4) {
      const checkYs = mode === "staircase" ? [1, 0, -1] : [1, 0];
      let safe = true;
      for (const dy of checkYs) {
        const pos = [bx + dx, by + dy, bz + dz];
        const blk = bot.blockAt(vec3(...pos));
        if (isBlockProtectedForGather(bot, blk, pos, rt._ownPlacedPositions)) {
          safe = false;
          break;
        }
        if (detectDigBlockHazard(bot, pos, { underground: true })) {
          safe = false;
          break;
        }
      }
      const floorY = mode === "staircase" ? by - 2 : by - 1;
      const floorBlk = bot.blockAt(vec3(bx + dx, floorY, bz + dz));
      const floorName = normalizeCanonicalItemId(floorBlk?.name);
      if (!floorBlk || floorBlk.boundingBox === "empty" || !floorName || LAVA_NAMES.has(floorName) || WATER_NAMES.has(floorName)) {
        safe = false;
      }
      if (safe) return [dx, dz];
    }
    return null;
  };

  const heading = quarry?.heading || pickSafeHeading();
  if (!heading) {
    return {
      ok: false,
      reason: "unsafe_mining_direction",
      mode,
      direction,
      reached_surface: false,
      steps_completed: 0,
      collected_count: 0,
      current_y: startY,
      target_y: effectiveTargetY,
    };
  }

  const [dx, dz] = heading;
  if (isAscending && rt._activeGoalMeta) {
    rt._activeGoalMeta.ascending = true;
    rt._activeGoalMeta.heading = [dx, dz];
  }
  if (progress) {
    progress.direction = direction;
  }

  let stepsCompleted = 0;
  let blocksDug = 0;
  let oresFound = 0;
  let stopReason = "";
  let reachedSurface = false;
  let chaseBlocked = false;
  let chaseBlockPos = null;
  const boundedSteps = Math.max(1, Math.min(16, maxSteps));

  const tryPlaceChaseBlock = async (prevX, prevY, prevZ, botX, botY, botZ) => {
    if (
      signal?.aborted ||
      typeof bot.placeBlock !== "function" ||
      typeof bot.equip !== "function"
    ) {
      return false;
    }
    const invItems = getInventoryItems(bot);
    let capItem = null;
    for (const prefName of CHASE_BLOCK_PREFERENCE) {
      const found = invItems.find((it) => extractCanonicalItemName(it) === prefName);
      if (found) {
        capItem = found;
        break;
      }
    }
    if (!capItem) return false;

    const candidates = [
      // Preferred: mid-height seal [prevX, prevY+1, prevZ] blocks 2-tall mobs completely
      [prevX, prevY + 1, prevZ, prevX - dz, prevY + 1, prevZ + dx, dz, 0, -dx],
      [prevX, prevY + 1, prevZ, prevX + dz, prevY + 1, prevZ - dx, -dz, 0, dx],
      [prevX, prevY + 1, prevZ, prevX, prevY + 2, prevZ, 0, -1, 0],
      // Fallback: floor entry block [prevX, prevY, prevZ] placed on tunnel floor
      [prevX, prevY, prevZ, prevX, prevY - 1, prevZ, 0, 1, 0],
    ];

    for (const [px, py, pz, rx, ry, rz, fx, fy, fz] of candidates) {
      if (px === botX && pz === botZ && (py === botY || py === botY + 1)) continue;
      if (isNearPlayerBuildSafe(bot, [px, py, pz], rt._ownPlacedPositions)) continue;
      const targetBlk = bot.blockAt(vec3(px, py, pz));
      const refBlk = bot.blockAt(vec3(rx, ry, rz));
      if (!isReplaceableBlock(targetBlk) || !isSafeSolidGround(refBlk)) continue;
      try {
        await bot.equip(capItem, "hand");
        if (signal?.aborted) return false;
        await bot.placeBlock(refBlk, vec3(fx, fy, fz));
        rt._recordOwnPlacedPos([px, py, pz]);
        chaseBlocked = true;
        chaseBlockPos = [px, py, pz];
        return true;
      } catch {
        // Best-effort chase-block: try next candidate reference face
      }
    }
    return false;
  };

  const digCell = async (x, y, z) => {
    const blk = bot.blockAt(vec3(x, y, z));
    if (!blk) return { ok: false, reason: "chunk_unloaded" };
    const name = normalizeCanonicalItemId(blk.name);
    // Always reject liquids BEFORE boundingBox==="empty" (Mineflayer water/lava have empty boundingBox)
    if (LAVA_NAMES.has(name) || WATER_NAMES.has(name)) {
      return { ok: false, reason: LAVA_NAMES.has(name) ? "lava_ahead" : "water_ahead" };
    }
    if (
      blk.boundingBox === "empty" ||
      !name ||
      name === "air" ||
      name === "cave_air" ||
      name === "void_air"
    ) {
      return { ok: true, dug: false };
    }
    if (name === "bedrock") return { ok: false, reason: "bedrock_reached" };
    if (isBlockProtectedForGather(bot, blk, [x, y, z], rt._ownPlacedPositions)) {
      return { ok: false, reason: "protected_player_structure" };
    }
    const haz = detectDigBlockHazard(bot, [x, y, z], { underground: true });
    if (haz) return { ok: false, reason: haz };
    const blkTier = checkHarvestToolTier(bot, name);
    if (!blkTier.ok) return { ok: false, reason: "tool_tier_too_low", required_tool: blkTier.requiredTool };
    if (rt.config.mcAutoEquip !== false && !rt._eatingLock.eating) {
      await equipBestHarvestTool(bot, blk);
    }
    if (!isBotInWater(rt, bot)) {
      navigation.clearBotControlStates(bot);
      await waitForStableGround(bot, { signal, timeoutMs: 400 });
    }
    if (signal?.aborted) return { ok: false, reason: "mc_goal_cancelled" };
    const fresh = bot.blockAt(vec3(x, y, z));
    if (fresh?.name !== name || isBlockProtectedForGather(bot, fresh, [x, y, z], rt._ownPlacedPositions)) {
      return { ok: false, reason: "mining_target_changed" };
    }
    try {
      await bot.dig(fresh);
    } catch {
      return { ok: false, reason: signal?.aborted ? "mc_goal_cancelled" : "dig_failed" };
    }
    const after = bot.blockAt(vec3(x, y, z));
    if (!after || after.name === name) return { ok: false, reason: "dig_unconfirmed" };
    if (progress?.dropNames) {
      for (const drop of expectedDropsForBlock(name)) progress.dropNames.add(drop);
    }
    blocksDug += 1;
    if (progress) progress.blocksDug = blocksDug;
    if (ORE_BLOCK_SET.has(name)) {
      oresFound += 1;
      if (progress) progress.oresFound = oresFound;
    }
    return { ok: true, dug: true, name };
  };

  for (let s = 0; s < boundedSteps; s += 1) {
    if (signal?.aborted) {
      stopReason = "mc_goal_cancelled";
      break;
    }
    if (quarry && (rt.nowFn() >= quarry.returnAt || bot.health < 12 || bot.food < 14)) {
      stopReason = "return_to_surface";
      break;
    }
    const cur = bot.entity?.position;
    if (!cur) break;
    const cx = Math.floor(cur.x ?? 0);
    const cy = Math.floor(cur.y ?? 0);
    const cz = Math.floor(cur.z ?? 0);

    if (isAscending) {
      if (isEmergedAtSurface(cx, cy, cz, [-dx, -dz])) {
        reachedSurface = true;
        break;
      }
      if (cy >= effectiveTargetY) {
        break;
      }
      if (cy + 1 > 320) {
        stopReason = "build_height_limit";
        break;
      }
    } else if (mode === "staircase" && cy <= effectiveTargetY) {
      break;
    }

    const nx = cx + dx;
    const nz = cz + dz;
    const ny = isAscending ? cy + 1 : mode === "staircase" ? cy - 1 : cy;

    // Void/lava floor safety check before stepping forward
    if (ny < -60) {
      stopReason = "bedrock_depth_limit";
      break;
    }
    const floorBlk = bot.blockAt(vec3(nx, ny - 1, nz));
    const floorName = normalizeCanonicalItemId(floorBlk?.name);
    if (
      !floorBlk ||
      floorBlk.boundingBox === "empty" ||
      !floorName ||
      LAVA_NAMES.has(floorName) ||
      (isAscending && WATER_NAMES.has(floorName))
    ) {
      stopReason = LAVA_NAMES.has(floorName)
        ? "lava_ahead"
        : WATER_NAMES.has(floorName)
          ? "water_ahead"
          : "void_ahead";
      break;
    }

    if (isAscending) {
      // Check corner headroom [cx, cy+2, cz] for liquids (empty boundingBox) or overhead hazards
      const cornerBlk = bot.blockAt(vec3(cx, cy + 2, cz));
      const cornerName = normalizeCanonicalItemId(cornerBlk?.name);
      if (LAVA_NAMES.has(cornerName) || WATER_NAMES.has(cornerName)) {
        stopReason = LAVA_NAMES.has(cornerName) ? "lava_ahead" : "water_ahead";
        break;
      }
      if (
        cornerBlk &&
        cornerBlk.boundingBox !== "empty" &&
        cornerName &&
        cornerName !== "air" &&
        cornerName !== "cave_air" &&
        cornerName !== "void_air"
      ) {
        const cornerOverHaz = isOverheadHazardous(cx, cy + 3, cz);
        if (cornerOverHaz) {
          stopReason = cornerOverHaz;
          break;
        }
      }
      const fwdOverHaz = isOverheadHazardous(nx, cy + 4, nz);
      if (fwdOverHaz) {
        stopReason = fwdOverHaz;
        break;
      }
    } else {
      // Overhead gravel/sand/concrete_powder check on downward staircase / branch ceiling
      const ceilingY = cy + 2;
      const ceilBlk = bot.blockAt(vec3(nx, ceilingY, nz));
      if (ceilBlk && isGravityFallingBlockName(ceilBlk.name)) {
        stopReason = "falling_block_overhead";
        break;
      }
    }

    // Cell clearance:
    // - Upward staircase: corner headroom [cx, cy+2, cz] + forward 3-high [nx, cy+1..3, nz]
    // - Downward staircase: 3-high [nx, cy+1, nz], [nx, cy, nz], [nx, cy-1, nz]
    // - Branch tunnel: 2-high [nx, cy+1, nz], [nx, cy, nz]
    const cellsToClear = isAscending
      ? [
          [cx, cy + 2, cz],
          [nx, cy + 1, nz],
          [nx, cy + 2, nz],
          [nx, cy + 3, nz],
        ]
      : mode === "staircase"
        ? [
            [nx, cy + 1, nz],
            [nx, cy, nz],
            [nx, cy - 1, nz],
          ]
        : [
            [nx, cy + 1, nz],
            [nx, cy, nz],
          ];

    let stepFailed = false;
    let dugOreInStepPos = null;
    for (const [tx, ty, tz] of cellsToClear) {
      const preBlk = bot.blockAt(vec3(tx, ty, tz));
      const wasOre = Boolean(preBlk && ORE_BLOCK_SET.has(normalizeCanonicalItemId(preBlk.name)));
      const r = await digCell(tx, ty, tz);
      if (!r.ok) {
        stopReason = r.reason;
        stepFailed = true;
        break;
      }
      if (wasOre && r.dug) {
        dugOreInStepPos = [tx, ty, tz];
      }
    }
    if (stepFailed) break;

    // A solved path, a dig and a confirmed step are different pieces of
    // evidence. Never try the next step against a stale origin.
    if (!bot.pathfinder || signal?.aborted) {
      stopReason = signal?.aborted ? "mc_goal_cancelled" : "navigation_unavailable";
      break;
    }
    try {
      const moved = await rt._gotoGoal(new GoalNear(nx, ny, nz, 0), signal, {
        startProfile: navigation.MOVEMENT_PROFILES.CRUISE_WALK,
        escalate: false,
        profileOpts: { thinkTimeout: 1_000, searchRadius: 12 },
      });
      if (signal?.aborted || moved?.aborted) {
        stopReason = "mc_goal_cancelled";
        break;
      }
    } catch (err) {
      stopReason = signal?.aborted ? "mc_goal_cancelled" : (err?.navReason || "path_stuck");
      break;
    }
    const pAfter = bot.entity?.position;
    const afterX = Math.floor(pAfter?.x);
    const afterY = Math.floor(pAfter?.y);
    const afterZ = Math.floor(pAfter?.z);
    if (afterX !== nx || afterY !== ny || afterZ !== nz) {
      stopReason = "no_movement_progress";
      break;
    }
    stepsCompleted += 1;
    if (mode === "staircase" && !isAscending) {
      // Do not harvest the previous step out from under our return route.
      const floors = rt._returnSteps ??= new Set();
      floors.add([cx, cy - 1, cz].join(","));
      if (floors.size > 128) floors.delete(floors.values().next().value);
    }
    if (progress) {
      progress.stepsCompleted = stepsCompleted;
      if (pAfter && Number.isFinite(pAfter.y)) {
        progress.currentY = afterY;
      }
    }

    // Optional chase-blocking on upward escape after step 1 (or 2) when a threat was nearby
    if (
      isAscending &&
      hadNearbyThreatAtStart &&
      !chaseBlocked &&
      (stepsCompleted === 1 || stepsCompleted === 2) &&
      !signal?.aborted &&
      (afterY >= cy + 1 || (afterX === nx && afterZ === nz))
    ) {
      await tryPlaceChaseBlock(cx, cy, cz, afterX, afterY, afterZ);
    }

    // Upward early stop as soon as emerged onto walkable sky-exposed surface or targetY is reached
    if (isAscending) {
      if (isEmergedAtSurface(afterX, afterY, afterZ, [-dx, -dz])) {
        reachedSurface = true;
        if (progress) progress.reachedSurface = true;
        break;
      }
      if (afterY >= effectiveTargetY) {
        break;
      }
    }

    if (dugOreInStepPos && !signal?.aborted) {
      await collectNearbyDrops(rt, bot, dugOreInStepPos, signal, { isMine: true, maxAttempts: 2 });
    }

    // Branch & downward staircase modes: opportunistically mine adjacent exposed ores on walls
    if (!quarry && (mode === "branch" || (mode === "staircase" && !isAscending)) && !signal?.aborted) {
      const sideDirs = [
        [-dz, dx],
        [dz, -dx],
      ];
      for (const [sdx, sdz] of sideDirs) {
        for (const sdy of [0, 1]) {
          const sx = nx + sdx;
          const sy = ny + sdy;
          const sz = nz + sdz;
          const sideBlk = bot.blockAt(vec3(sx, sy, sz));
          if (sideBlk && ORE_BLOCK_SET.has(normalizeCanonicalItemId(sideBlk.name))) {
            const oreRes = await digCell(sx, sy, sz);
            if (oreRes.ok && oreRes.dug) {
              await collectNearbyDrops(rt, bot, [sx, sy, sz], signal, { isMine: true, maxAttempts: 2 });
            }
          }
        }
      }
    }

    // Auto-torch every 7 blocks (or via standard dark check)
    if (!signal?.aborted && !rt._eatingLock.eating && stepsCompleted % 7 === 0) {
      const torchRes = await tryAutoPlaceTorch(bot, rt._autoTorchState, {
        nowMs: rt.nowFn(),
        timeOfDay: rt.timeOfDay,
        sheltered: false,
        eating: false,
        cooldownMs: 0,
      });
      if (torchRes.placed && Array.isArray(torchRes.pos)) {
        rt._recordOwnPlacedPos(torchRes.pos, torchRes.item);
      }
    }
  }

  const finalPos = vecToTuple(bot.entity?.position) || [0, 0, 0];
  const curY = Math.floor(bot.entity?.position?.y ?? startY);
  if (
    isAscending &&
    !reachedSurface &&
    isEmergedAtSurface(Math.floor(finalPos[0]), curY, Math.floor(finalPos[2]), [-dx, -dz])
  ) {
    reachedSurface = true;
    if (progress) progress.reachedSurface = true;
  }
  if (isAscending && reachedSurface) {
    rt._caveEntryPos = null;
  }
  if (mode === "staircase") {
    const advance = isAscending ? curY - startY : startY - curY;
    stepsCompleted = Math.min(stepsCompleted, Math.max(0, advance));
    if (progress) progress.stepsCompleted = stepsCompleted;
  }
  const reachedTargetY = mode === "staircase" &&
    (isAscending ? curY >= effectiveTargetY || reachedSurface : curY <= effectiveTargetY);
  const complete = mode === "staircase" ? reachedTargetY : stepsCompleted >= boundedSteps;
  const partial = !complete && stepsCompleted > 0;
  const rare = scanRareBlocks(rt, bot, 16);

  return {
    ok: complete,
    partial,
    ...(!complete ? { reason: stopReason || (partial ? "partial_progress" : "no_movement_progress") } : {}),
    ...(stopReason ? { stop_reason: stopReason } : {}),
    mode,
    direction,
    reached_surface: Boolean(reachedSurface),
    ...(chaseBlocked
      ? { chase_blocked: true, ...(chaseBlockPos ? { chase_block_pos: chaseBlockPos } : {}) }
      : {}),
    steps_completed: stepsCompleted,
    dug_count: blocksDug,
    ores_found: oresFound,
    current_y: curY,
    target_y: effectiveTargetY,
    reached_target_y: reachedTargetY,
    pos: finalPos,
    cave_entry_pos: rt._caveEntryPos ? [...rt._caveEntryPos] : null,
    rare_blocks: rare,
  };
}
