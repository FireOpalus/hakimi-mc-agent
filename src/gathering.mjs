import vec3 from "vec3";
import pathfinderPkg from "mineflayer-pathfinder";
import { normalizeCanonicalItemId, sanitizeMcText } from "./protocol.mjs";
import {
  collectInventorySnapshot,
  equipBestHarvestTool,
  tryAutoPlaceTorch,
} from "./survival.mjs";
import * as navigation from "./navigation.mjs";
import {
  checkHarvestToolTier,
  hasExposedFace,
  isDirectlyUnderfoot,
  waitForStableGround,
} from "./world_actions.mjs";
import { RARE_BLOCKS, isBotInWater, scanRareBlocks, vecToTuple } from "./perception.mjs";
import {
  ORE_BLOCK_SET,
  WATER_NAMES,
  collectNearbyDrops,
  countInventoryMatching,
  detectDigBlockHazard,
  expectedDropsForBlock,
  isBlockProtectedForGather,
  isDroppedItemEntity,
  isUnripeCropBlock,
} from "./gather_drops.mjs";

export {
  collectNearbyDrops,
  countInventoryMatching,
  detectDigBlockHazard,
  expectedDropsForBlock,
  isBlockProtectedForGather,
  isDroppedItemEntity,
  isUnripeCropBlock,
} from "./gather_drops.mjs";

export { executeStructuredMine } from "./mine_structured.mjs";

const { goals } = pathfinderPkg;
const { GoalNear } = goals;

export async function gatherBlocksInternal(
  rt,
  bot,
  {
    targets,
    rawBlock = "",
    requestedCount = 1,
    signal = null,
    autoTorchAfterMine = false,
    initialPositions = null,
    progress = null,
    isMine = false,
  },
) {
  const findCandidatePositions = () => {
    if (typeof bot.findBlocks !== "function") return [];
    const findCount = Math.max(8, requestedCount * 3);
    if (isMine && !rawBlock) {
      const orePositions =
        bot.findBlocks({
          matching: (b) => Boolean(b && targets.has(b.name) && b.name !== "stone" && b.name !== "deepslate"),
          point: bot.entity?.position,
          maxDistance: 32,
          count: findCount,
        }) || [];
      if (orePositions.length > 0) return orePositions;
    }
    return (
      bot.findBlocks({
        matching: (b) => Boolean(b && targets.has(b.name)),
        point: bot.entity?.position,
        maxDistance: 32,
        count: findCount,
      }) || []
    );
  };

  const firstPositions = initialPositions ?? findCandidatePositions();
  if (firstPositions.length === 0) {
    return {
      ok: false,
      reason: "block_not_found",
      collected_count: 0,
      block: rawBlock || "block",
      pos: [0, 0, 0],
    };
  }

  let collectedCount = 0;
  let dugCount = 0;
  let uncollectedCount = 0;
  let lastBlockName = rawBlock || "block";
  let lastCoords = [0, 0, 0];
  let blockedTierInfo = null;
  let skippedUnderfoot = false;
  let skippedProtected = 0;
  let skippedHazard = 0;
  let blacklistedSkipped = 0;
  let stuckSkips = 0;
  const visitedKeys = new Set();

  for (let step = 0; step < requestedCount; step += 1) {
    if (signal?.aborted) {
      return {
        ok: collectedCount > 0,
        aborted: true,
        collected_count: collectedCount,
        block: lastBlockName,
        pos: lastCoords,
      };
    }
    if (
      collectedCount > 0 &&
      rt.combatMode === "evade" &&
      typeof bot.health === "number" &&
      bot.health <= 6
    ) {
      break;
    }
    const nowMs = rt.nowFn();
    const positions = step === 0 && stuckSkips === 0 ? firstPositions : findCandidatePositions();
    const exposedCandidates = [];
    const buriedCandidates = [];
    for (const p of positions) {
      const c = vecToTuple(p) || [0, 0, 0];
      const key = `${Math.floor(c[0])},${Math.floor(c[1])},${Math.floor(c[2])}`;
      if (visitedKeys.has(key)) continue;
      if (rt._unreachableBlocks.has(c, nowMs)) {
        blacklistedSkipped += 1;
        continue;
      }
      if (isDirectlyUnderfoot(bot, c)) {
        skippedUnderfoot = true;
        continue;
      }
      const blk = typeof bot.blockAt === "function" ? bot.blockAt(p) : null;
      if (blk && !targets.has(blk.name)) continue;

      // P0 #8: Anti-grief filter (never chop player base logs/cobble or unripe crops)
      if (isBlockProtectedForGather(bot, blk, c, rt._ownPlacedPositions)) {
        skippedProtected += 1;
        continue;
      }

      // P0 #12: Never dig blocks adjacent to lava or overhead cave water/falling gravel
      const digHazard = detectDigBlockHazard(bot, c, { underground: rt.skyExposed === false });
      if (digHazard) {
        skippedHazard += 1;
        continue;
      }

      const candName = blk?.name || rawBlock;
      if (candName) {
        const candTier = checkHarvestToolTier(bot, candName);
        if (!candTier.ok) {
          if (!blockedTierInfo) {
            blockedTierInfo = { block: candName, ...candTier };
          }
          continue;
        }
      }
      const entry = { blk, coords: c, key };
      if (hasExposedFace(bot, c)) {
        exposedCandidates.push(entry);
      } else {
        buriedCandidates.push(entry);
      }
    }

    const candidatePool = exposedCandidates.length > 0 ? exposedCandidates : buriedCandidates;
    if (candidatePool.length > 1 && bot.entity?.position && typeof bot.blockAt === "function") {
      const originPos = bot.entity.position;
      const botY = Math.floor(originPos.y ?? 0);
      const scoreCandidate = (entry) => {
        const [cx, cy, cz] = entry.coords;
        const dist3d = Math.hypot(
          cx + 0.5 - (originPos.x ?? 0),
          cy + 0.5 - (originPos.y ?? 0),
          cz + 0.5 - (originPos.z ?? 0),
        );
        let penalty = 0;
        try {
          const above = bot.blockAt(vec3(Math.floor(cx), Math.floor(cy) + 1, Math.floor(cz)));
          if (above && WATER_NAMES.has(above.name)) {
            penalty += 8.0;
          }
        } catch {
          // Ignore
        }
        const name = String(entry.blk?.name || rawBlock);
        if (name.endsWith("_log")) {
          let below = null;
          try {
            below = bot.blockAt(vec3(Math.floor(cx), Math.floor(cy) - 1, Math.floor(cz)));
          } catch {
            below = null;
          }
          const hasLogBelow = Boolean(
            below && typeof below.name === "string" && below.name.endsWith("_log"),
          );
          const canopyPenalty = Math.floor(cy) > botY + 2 ? 3.0 : 0;
          penalty += (hasLogBelow ? 4.5 : 0) + canopyPenalty;
        }
        return dist3d + penalty;
      };
      candidatePool.sort((a, b) => scoreCandidate(a) - scoreCandidate(b));
    }

    const chosen = candidatePool[0] || null;
    if (!chosen) {
      if (collectedCount === 0 && stuckSkips > 0) {
        return {
          ok: false,
          stuck: true,
          reason: "path_stuck",
          collected_count: 0,
          block: lastBlockName,
          pos: lastCoords,
          blacklisted_skipped: blacklistedSkipped,
        };
      }
      break;
    }

    const chosenBlock = chosen.blk;
    const chosenCoords = chosen.coords;
    visitedKeys.add(chosen.key);

    const blockName = sanitizeMcText(chosenBlock?.name || rawBlock || "block", 48);
    lastBlockName = blockName;
    lastCoords = chosenCoords;

    if (RARE_BLOCKS.has(blockName)) {
      rt._emitMilestone("mc_rare_find", "high", {
        block: blockName,
        pos: chosenCoords,
        dimension: rt.dimension || "overworld",
      });
    }

    if (bot.pathfinder?.goto) {
      try {
        await rt._gotoGoal(
          new GoalNear(chosenCoords[0], chosenCoords[1], chosenCoords[2], 3),
          signal,
          { escalateOnStuck: false },
        );
      } catch {
        if (signal?.aborted) {
          return {
            ok: collectedCount > 0,
            aborted: true,
            collected_count: collectedCount,
            block: lastBlockName,
            pos: lastCoords,
          };
        }
        stuckSkips += 1;
        rt._unreachableBlocks.markColumn(chosenCoords, { nowMs: rt.nowFn() });
        const cx = Math.floor(chosenCoords[0]);
        const cy = Math.floor(chosenCoords[1]);
        const cz = Math.floor(chosenCoords[2]);
        for (let dy = -2; dy <= 3; dy += 1) {
          visitedKeys.add(`${cx},${cy + dy},${cz}`);
        }
        if (stuckSkips < 3) {
          step -= 1;
          continue;
        }
        if (collectedCount === 0) {
          return {
            ok: false,
            stuck: true,
            reason: "path_stuck",
            collected_count: 0,
            block: lastBlockName,
            pos: lastCoords,
            blacklisted_skipped: blacklistedSkipped,
          };
        }
        break;
      }
    }
    if (signal?.aborted) {
      return {
        ok: collectedCount > 0,
        aborted: true,
        collected_count: collectedCount,
        block: lastBlockName,
        pos: lastCoords,
      };
    }

    if (!isBotInWater(rt, bot)) {
      navigation.clearBotControlStates(bot);
      await waitForStableGround(bot, { signal });
    }
    if (signal?.aborted) {
      return {
        ok: collectedCount > 0,
        aborted: true,
        collected_count: collectedCount,
        block: lastBlockName,
        pos: lastCoords,
      };
    }

    const curBotPos = bot.entity?.position;
    if (curBotPos) {
      const reachDist = Math.hypot(
        Math.floor(chosenCoords[0]) + 0.5 - (curBotPos.x ?? 0),
        Math.floor(chosenCoords[1]) + 0.5 - ((curBotPos.y ?? 0) + 1.62),
        Math.floor(chosenCoords[2]) + 0.5 - (curBotPos.z ?? 0),
      );
      if (Number.isFinite(reachDist) && reachDist > 5.8) {
        stuckSkips += 1;
        rt._unreachableBlocks.markColumn(chosenCoords, { nowMs: rt.nowFn() });
        const cx = Math.floor(chosenCoords[0]);
        const cy = Math.floor(chosenCoords[1]);
        const cz = Math.floor(chosenCoords[2]);
        for (let dy = -2; dy <= 3; dy += 1) {
          visitedKeys.add(`${cx},${cy + dy},${cz}`);
        }
        if (stuckSkips < 3) {
          step -= 1;
          continue;
        }
        if (collectedCount === 0) {
          return {
            ok: false,
            stuck: true,
            reason: "path_stuck",
            collected_count: 0,
            block: lastBlockName,
            pos: lastCoords,
            blacklisted_skipped: blacklistedSkipped,
          };
        }
        break;
      }
    }

    if (chosenBlock && rt.config.mcAutoEquip !== false && !rt._eatingLock.eating) {
      await equipBestHarvestTool(bot, chosenBlock);
    }
    if (signal?.aborted) {
      return {
        ok: collectedCount > 0,
        aborted: true,
        collected_count: collectedCount,
        block: lastBlockName,
        pos: lastCoords,
      };
    }

    const expectedDropSet = expectedDropsForBlock(chosenBlock?.name || lastBlockName);
    const beforeExpectedInv = countInventoryMatching(bot, expectedDropSet);
    const existingDropIds = new Set();
    for (const ent of Object.values(bot.entities || {})) {
      if (isDroppedItemEntity(ent, bot) && ent.id !== undefined) {
        existingDropIds.add(ent.id);
      }
    }
    const trackedDropIds = new Set();
    const onDropSpawn = (ent) => {
      if (!isDroppedItemEntity(ent, bot) || ent.id === undefined) return;
      const d = Math.hypot(
        (ent.position.x ?? 0) - chosenCoords[0],
        (ent.position.y ?? 0) - chosenCoords[1],
        (ent.position.z ?? 0) - chosenCoords[2],
      );
      if (Number.isFinite(d) && d <= 10.0) {
        trackedDropIds.add(ent.id);
      }
    };
    const attachedDropListener = typeof bot.on === "function";
    if (attachedDropListener) {
      bot.on("entitySpawn", onDropSpawn);
    }

    if (chosenBlock && typeof bot.dig === "function") {
      try {
        await bot.dig(chosenBlock);
      } catch {
        if (attachedDropListener) {
          bot.removeListener?.("entitySpawn", onDropSpawn);
        }
        if (signal?.aborted) {
          return {
            ok: collectedCount > 0,
            aborted: true,
            collected_count: collectedCount,
            block: lastBlockName,
            pos: lastCoords,
          };
        }
        stuckSkips += 1;
        rt._unreachableBlocks.mark(chosenCoords, { nowMs: rt.nowFn() });
        if (stuckSkips < 3) {
          step -= 1;
          continue;
        }
        if (collectedCount === 0) {
          return {
            ok: false,
            reason: "dig_failed",
            collected_count: 0,
            block: lastBlockName,
            pos: lastCoords,
            blacklisted_skipped: blacklistedSkipped,
          };
        }
        break;
      }
    }
    dugCount += 1;

    for (const ent of Object.values(bot.entities || {})) {
      if (
        isDroppedItemEntity(ent, bot) &&
        ent.id !== undefined &&
        !existingDropIds.has(ent.id)
      ) {
        const d = Math.hypot(
          (ent.position.x ?? 0) - chosenCoords[0],
          (ent.position.y ?? 0) - chosenCoords[1],
          (ent.position.z ?? 0) - chosenCoords[2],
        );
        if (Number.isFinite(d) && d <= 10.0) {
          trackedDropIds.add(ent.id);
        }
      }
    }

    try {
      await collectNearbyDrops(rt, bot, chosenCoords, signal, {
        trackedDropIds,
        expectedDropSet,
        beforeExpectedInv,
        isMine: isMine || ORE_BLOCK_SET.has(blockName),
      });
    } finally {
      if (attachedDropListener) {
        bot.removeListener?.("entitySpawn", onDropSpawn);
      }
    }

    for (const ent of Object.values(bot.entities || {})) {
      if (
        isDroppedItemEntity(ent, bot) &&
        ent.id !== undefined &&
        !existingDropIds.has(ent.id)
      ) {
        const d = Math.hypot(
          (ent.position.x ?? 0) - chosenCoords[0],
          (ent.position.y ?? 0) - chosenCoords[1],
          (ent.position.z ?? 0) - chosenCoords[2],
        );
        if (Number.isFinite(d) && d <= 10.0) {
          trackedDropIds.add(ent.id);
        }
      }
    }

    const afterExpectedInv = countInventoryMatching(bot, expectedDropSet);
    const gainedExpected =
      beforeExpectedInv !== null &&
      afterExpectedInv !== null &&
      afterExpectedInv > beforeExpectedInv;
    let remainingTracked = 0;
    for (const ent of Object.values(bot.entities || {})) {
      if (isDroppedItemEntity(ent, bot) && trackedDropIds.has(ent.id)) {
        remainingTracked += 1;
      }
    }
    const dropLeftUncollected =
      !gainedExpected &&
      (remainingTracked > 0 ||
        (trackedDropIds.size > 0 &&
          beforeExpectedInv !== null &&
          afterExpectedInv !== null &&
          afterExpectedInv <= beforeExpectedInv));

    if (dropLeftUncollected) {
      uncollectedCount += 1;
      rt._unreachableBlocks.mark(chosenCoords, { nowMs: rt.nowFn() });
    } else {
      collectedCount += 1;
      if (progress) {
        progress.collectedCount = collectedCount;
        progress.lastBlockName = lastBlockName;
        progress.lastCoords = lastCoords;
      }
    }
    if (autoTorchAfterMine && !signal?.aborted && !rt._eatingLock.eating) {
      const torchRes = await tryAutoPlaceTorch(bot, rt._autoTorchState, {
        nowMs: rt.nowFn(),
        timeOfDay: rt.timeOfDay,
        sheltered: rt._shelterState.active,
        eating: rt._eatingLock.eating,
        cooldownMs: rt.autoTorchCooldownMs,
      });
      if (torchRes.placed && Array.isArray(torchRes.pos)) {
        rt._recordOwnPlacedPos(torchRes.pos);
      }
    }
  }

  if (collectedCount === 0) {
    if (uncollectedCount > 0) {
      const freeNow = collectInventorySnapshot(bot).free_slots;
      return {
        ok: false,
        reason: freeNow === 0 ? "inventory_full" : "drops_uncollected",
        collected_count: 0,
        dug_count: dugCount,
        uncollected_count: uncollectedCount,
        block: lastBlockName,
        pos: lastCoords,
        blacklisted_skipped: blacklistedSkipped,
      };
    }
    if (blockedTierInfo) {
      return {
        ok: false,
        reason: "tool_tier_too_low",
        collected_count: 0,
        blockedTierInfo,
        block: blockedTierInfo.block,
        pos: lastCoords,
      };
    }
    if (skippedHazard > 0 && skippedProtected === 0 && !skippedUnderfoot && blacklistedSkipped === 0) {
      return {
        ok: false,
        reason: "unsafe_lava_hazard",
        collected_count: 0,
        block: rawBlock || lastBlockName,
        pos: lastCoords,
      };
    }
    if (skippedProtected > 0 && !skippedUnderfoot && blacklistedSkipped === 0) {
      return {
        ok: false,
        reason: "protected_player_structure",
        collected_count: 0,
        block: rawBlock || lastBlockName,
        pos: lastCoords,
      };
    }
    if (skippedUnderfoot) {
      return {
        ok: false,
        reason: "unsafe_underfoot_block",
        collected_count: 0,
        block: rawBlock || lastBlockName,
        pos: lastCoords,
      };
    }
    if (blacklistedSkipped > 0) {
      return {
        ok: false,
        reason: "all_candidates_unreachable",
        collected_count: 0,
        block: rawBlock || lastBlockName,
        pos: lastCoords,
        blacklisted_skipped: blacklistedSkipped,
      };
    }
    return {
      ok: false,
      reason: "block_not_found",
      collected_count: 0,
      block: rawBlock || lastBlockName,
      pos: lastCoords,
    };
  }

  return {
    ok: true,
    collected_count: collectedCount,
    block: lastBlockName,
    pos: lastCoords,
    blacklisted_skipped: blacklistedSkipped,
  };
}
