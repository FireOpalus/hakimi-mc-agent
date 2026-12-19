import vec3 from "vec3";
import pathfinderPkg from "mineflayer-pathfinder";
import { isReplaceableBlock, isSafeSolidGround } from "./block_rules.mjs";
import { computeSkyTelemetry, isBotInWater } from "./perception_terrain.mjs";
import { isProtectedFromModification, MOVEMENT_PROFILES } from "./navigation.mjs";
import { CARDINAL_4, CARDINAL_6, WATER_NAMES, LAVA_NAMES, countInventoryMatching,
  isGravityFallingBlockName } from "./gather_drops.mjs";
import { executeStructuredMine } from "./mine_structured.mjs";

const COBBLE = new Set(["cobblestone", "cobbled_deepslate"]);
const TERRAIN = new Set(["grass_block", "dirt", "coarse_dirt", "stone", "granite", "andesite", "diorite"]);
const QUARRY_FALLBACK_REASONS = new Set([
  "no_exposed_target",
  "block_not_found",
  "path_stuck",
  "all_candidates_unreachable",
  "protected_player_structure",
]);

// Only for cobble recipe shortfalls after exhausting exposed faces. Preflight
// the whole shallow staircase, including the floor and headroom for the way back.
// Never tunnel toward a buried ore, through structures or into unknown chunks.
function planQuarry(bot, start, need) {
  let best = null;
  for (const [dx, dz] of CARDINAL_4) {
    let stone = 0;
    for (let step = 1; step <= 8; step++) {
      const foot = start.offset(dx * step, -step, dz * step);
      const floor = bot.blockAt(foot.offset(0, -1, 0));
      if (!isSafeSolidGround(floor) || !TERRAIN.has(floor.name) ||
          isGravityFallingBlockName(bot.blockAt(foot.offset(0, 3, 0))?.name)) break;
      let safe = true;
      for (const dy of [0, 1, 2]) {
        const pos = foot.offset(0, dy, 0);
        const block = bot.blockAt(pos);
        if (!block || !(TERRAIN.has(block.name) || isReplaceableBlock(block)) ||
            isProtectedFromModification(bot, pos) ||
            CARDINAL_6.some(d => {
              const neighbor = bot.blockAt(pos.offset(...d));
              return !neighbor || WATER_NAMES.has(neighbor.name) || LAVA_NAMES.has(neighbor.name);
            })) {
          safe = false;
          break;
        }
        if (block.name === "stone") stone++;
      }
      if (!safe) break;
      if (stone >= need) {
        if (!best || step < best.depth) best = { heading: [dx, dz], depth: step };
        break;
      }
    }
  }
  return best;
}

export async function finishStoneGather(rt, bot, result, count, signal, deadlineMs) {
  const have = result.collected_count || 0;
  if (have >= count || (!result.ok && !QUARRY_FALLBACK_REASONS.has(result.reason)) ||
      signal.aborted || !bot.entity?.position || rt.dimension !== "overworld" ||
      rt.timeOfDay !== "day" || rt._shelterState.active || rt._shelterState.exitPending ||
      !(bot.health >= 14 && bot.food >= 16) || deadlineMs - rt.nowFn() < 5_000 ||
      isBotInWater(rt, bot) || computeSkyTelemetry(rt, bot).skyExposed !== true) return result;
  const origin = bot.entity.position;
  const start = vec3(Math.floor(origin.x), Math.floor(origin.y), Math.floor(origin.z));
  const plan = planQuarry(bot, start, count - have);
  if (!plan) return result;
  const before = countInventoryMatching(bot, COBBLE);
  const cut = await executeStructuredMine(rt, bot, {
    targetY: start.y - plan.depth, maxSteps: plan.depth, signal,
    quarry: { heading: plan.heading, returnAt: deadlineMs - 3500 },
  });
  if (signal.aborted) return { ...result, aborted: true };
  const measured = () => {
    const after = countInventoryMatching(bot, COBBLE);
    const gain = before === null || after === null ? 0 : Math.max(0, after - before);
    const byBlock = { ...(result.collected_by_block ?? {}) };
    if (gain) byBlock.stone = (byBlock.stone ?? 0) + gain;
    return { collected_count: have + gain, collected_by_block: byBlock };
  };
  if (cut.steps_completed > 0) {
    try {
      await rt._gotoGoal(new pathfinderPkg.goals.GoalNear(start.x, start.y, start.z, 1), signal, {
        startProfile: MOVEMENT_PROFILES.CRUISE_WALK, escalate: false,
      });
    } catch {
      // Evaluate the actual landing below, including a late goal_reached.
    }
    if (signal.aborted) return { ...result, aborted: true };
    const end = bot.entity?.position;
    if (!end || end.y < start.y - 0.5 || Math.hypot(end.x - start.x, end.z - start.z) > 2.5) {
      return { ok: false, reason: "quarry_return_blocked", block: "stone", ...measured() };
    }
    rt._returnSteps?.clear();
  }
  const progress = measured();
  if (progress.collected_count <= have) return result;
  return { ok: true, block: "stone", ...progress };
}
