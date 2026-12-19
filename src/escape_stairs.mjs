// Solo emergency egress. Each request advances at most one level. This is
// separate from resource mining: bare hands earn neither ore nor stone drops.
import pathfinderPkg from "mineflayer-pathfinder";
import { isSafeSolidGround, sleepAbortable } from "./block_rules.mjs";
import { CARDINAL_4, expectedDropsForBlock, isGravityFallingBlockName } from "./gather_drops.mjs";
import { isPlayerBuildSignatureBlock, MOVEMENT_PROFILES, HAZARD_AVOID_BLOCKS } from "./navigation.mjs";
import { computeSkyTelemetry, DRY_AIR_PASSABLE, hasOtherPlayer, isBotInWater } from "./perception.mjs";
import { verifiedTorches } from "./recovery_torches.mjs";
import { waitForStableGround } from "./shelter_planning.mjs";
import { equipBestHarvestTool } from "./survival.mjs";

const NATURAL = new Set(["stone", "granite", "diorite", "andesite", "tuff", "calcite",
  "dirt", "coarse_dirt", "grass_block", "rooted_dirt"]);
const AIR = new Set(["air", "cave_air", "void_air"]);
const SOIL = new Set(["grass_block", "dirt", "coarse_dirt", "rooted_dirt"]);
const WET = new Set(["water", "flowing_water", "bubble_column", "kelp", "kelp_plant",
  "seagrass", "tall_seagrass", "lava", "flowing_lava"]);
const wet = b => WET.has(b.name) || b.getProperties?.()?.waterlogged === true;
const key = p => [p.x, p.y, p.z].join(",");
const feet = bot => bot.entity.position.floored();

function allowed(rt, bot) {
  return rt.connected && rt.bot === bot && !rt.paused && !rt._manualHold && !rt._stopped &&
    rt.dimension === "overworld" && rt.combatMode === "evade" &&
    !rt._shelterState.active && !rt._shelterState.exitPending &&
    !rt._evadePlan && !rt._combatState.retreating && !rt._hazardState.activeHazard &&
    bot.health > 10 && bot.food > 8 && !bot.isSleeping && !hasOtherPlayer(bot) &&
    !isBotInWater(rt, bot);
}

// Fail closed for unloaded cells, flowing liquids (including side leaks),
// gravity blocks, stations, lighting of unknown origin and player builds.
function survey(rt, bot) {
  const owned = verifiedTorches(rt, bot);
  const blocks = new Map();
  const costs = new Map();
  function at(p) {
    const k = key(p);
    if (!blocks.has(k)) blocks.set(k, bot.blockAt(p, false));
    return blocks.get(k);
  }
  function cost(p) {
    const k = key(p);
    if (costs.has(k)) return costs.get(k);
    costs.set(k, Infinity);
    const block = at(p);
    if (!block) return Infinity;
    if (AIR.has(block.name)) return 0;
    if (!NATURAL.has(block.name) || block.boundingBox !== "block" || wet(block) ||
        rt._returnSteps?.has(k)) return Infinity;
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        for (let dy = -1; dy <= 1; dy++) {
          const pos = p.offset(dx, dy, dz);
          const b = at(pos);
          if (!b || !b.name || wet(b) || HAZARD_AVOID_BLOCKS.has(b.name) ||
              isPlayerBuildSignatureBlock(b.name, pos, owned) ||
              (!dx && !dz && dy === 1 &&
                (isGravityFallingBlockName(b.name) || owned.has(key(pos))))) return Infinity;
        }
      }
    }
    const value = block.name.includes("dirt") || block.name === "grass_block" ? 0.2 : 1;
    costs.set(k, value);
    return value;
  }
  function step(from, to) {
    const support = at(to.offset(0, -1, 0));
    if (!support || !NATURAL.has(support.name) || !isSafeSolidGround(support)) return null;
    // The landing needs two cells of headroom. Its third cell is checked
    // again on the next request, only if a further jump is necessary.
    const cells = [from.offset(0, 2, 0), to, to.offset(0, 1, 0)];
    const effort = cells.reduce((total, p) => total + cost(p), 0);
    return Number.isFinite(effort) ? { cells, effort } : null;
  }
  function outside(p) {
    const head = at(p.offset(0, 1, 0));
    if (!head || !AIR.has(head.name)) return false;
    for (let dy = 2; dy <= 20 && p.y + dy < 320; dy++) {
      const roof = at(p.offset(0, dy, 0));
      if (!roof || !(DRY_AIR_PASSABLE.has(roof.name) || roof.name.endsWith("_leaves"))) return false;
    }
    return CARDINAL_4.some(([dx, dz]) => {
      return [0, 1].some(dy => {
        const next = p.offset(dx, dy, dz);
        const floor = at(next.offset(0, -1, 0));
        return isSafeSolidGround(floor) && !wet(floor) && !HAZARD_AVOID_BLOCKS.has(floor.name) &&
          DRY_AIR_PASSABLE.has(at(next)?.name) && DRY_AIR_PASSABLE.has(at(next.offset(0, 1, 0))?.name);
      });
    });
  }
  return { step, at, outside };
}

// Bounded lookahead can turn under lakes instead of blindly opening the
// next ceiling. Never step back over a just-dug floor. The route is advisory:
// every actual dig uses a NEW survey, including after an asynchronous equip.
export function planEscape(rt, bot, hint) {
  const view = survey(rt, bot);
  const start = feet(bot);
  const dest = hint || start.toArray();
  let frontier = [{ pos: start, effort: 0, path: [] }];
  for (let i = 0; i < 48 && start.y + i < 318; i++) {
    const next = new Map();
    for (const node of frontier) {
      for (const [dx, dz] of CARDINAL_4) {
        const to = node.pos.offset(dx, 1, dz);
        if (node.prev && to.x === node.prev.x && to.z === node.prev.z) continue;
        const stage = view.step(node.pos, to);
        if (!stage) continue;
        const turn = node.prev && (node.prev.x + dx !== node.pos.x || node.prev.z + dz !== node.pos.z);
        const effort = node.effort + stage.effort + (turn ? 0.25 : 0);
        const score = effort + 0.85 * Math.hypot(to.x - dest[0], to.z - dest[2]);
        const k = key(to);
        if (!next.has(k) || next.get(k).score > score) {
          next.set(k, { pos: to, prev: node.pos, score, effort, path: [...node.path, to] });
        }
      }
    }
    if (!next.size) break;
    frontier = [...next.values()].sort((a, b) => a.score - b.score).slice(0, 12);
    const exit = frontier.find(n => view.outside(n.pos));
    if (exit) return exit.path;
  }
  return frontier[0].path.length >= 3 ? frontier[0].path : [];
}

export async function escapeStep(rt, bot, hint, signal, progress) {
  const blocked = reason => ({ ok: false, reason, direction: "up", steps_completed: 0 });
  if (!allowed(rt, bot) || computeSkyTelemetry(rt, bot).skyExposed !== false ||
      !await waitForStableGround(bot, { signal })) return blocked("escape_unsafe");
  const start = feet(bot);
  const [to] = planEscape(rt, bot, hint);
  if (!to) return blocked("no_safe_ascent");
  return takeStep(rt, bot, start, to, signal, progress);
}

// A failed night shelter can leave a lit pocket with three dirt walls and
// a cliff as its only opening. Recover only beside our own standing torch,
// with a single soil step leading directly to a dry, walkable surface.
export async function leaveShelterLedge(rt, bot, signal) {
  if (signal.aborted || !allowed(rt, bot) || !bot.entity?.onGround ||
      !["night", "sunset"].includes(rt.timeOfDay)) return false;
  const start = feet(bot);
  if (!verifiedTorches(rt, bot).has(key(start))) return false;
  const view = survey(rt, bot);
  const soil = p => SOIL.has(view.at(p)?.name);
  const clear = p => AIR.has(view.at(p)?.name);
  if (!soil(start.offset(0, -1, 0)) || !soil(start.offset(0, 2, 0)) ||
      !clear(start.offset(0, 3, 0))) return false;
  const sides = CARDINAL_4.map(([dx, dz]) => start.offset(dx, 0, dz));
  const walls = sides.filter(p => soil(p) && soil(p.offset(0, 1, 0)));
  if (walls.length !== 3 ||
      !sides.some(p => [-3, -2, -1, 0, 1].every(dy => clear(p.offset(0, dy, 0))))) return false;
  for (const wall of walls) {
    const to = wall.offset(0, 1, 0);
    if (!view.step(start, to) || !view.outside(to) || !clear(to.offset(0, 2, 0))) continue;
    // Require another uphill landing so we can continue away from the edge.
    if (!CARDINAL_4.some(([dx, dz]) => {
      const next = to.offset(dx, 0, dz);
      return soil(next) && clear(next.offset(0, 1, 0)) && clear(next.offset(0, 2, 0));
    })) continue;
    const result = await takeStep(rt, bot, start, to, signal, { blocksDug: 0 }, true);
    return result.ok;
  }
  return false;
}

async function takeStep(rt, bot, start, to, signal, progress, ledge = false) {
  const blocked = reason => ({ ok: false, reason, direction: "up", steps_completed: 0 });
  if (rt._activeGoalMeta) {
    rt._activeGoalMeta.ascending = true;
    rt._activeGoalMeta.heading = [to.x - start.x, to.z - start.z];
  }
  const stage = survey(rt, bot).step(start, to);
  if (!stage) return blocked("escape_changed");
  const ready = () => !signal.aborted && allowed(rt, bot) && feet(bot).equals(start) &&
    bot.entity.onGround !== false && !rt._eatingLock.eating &&
    (!ledge || verifiedTorches(rt, bot).has(key(start)));
  for (const p of stage.cells) {
    if (!ready()) return blocked("escape_interrupted");
    const b = bot.blockAt(p);
    if (!b) return blocked("escape_changed");
    if (AIR.has(b.name)) continue;
    if (ledge && !SOIL.has(b.name)) return blocked("escape_changed");
    if (rt.config.mcAutoEquip !== false) await equipBestHarvestTool(bot, b);
    if (!ready() || !survey(rt, bot).step(start, to)) return blocked("escape_changed");
    const fresh = bot.blockAt(p);
    if (fresh?.name !== b.name || bot.canDigBlock?.(fresh) === false) return blocked("escape_changed");
    try {
      await bot.dig(fresh);
    } catch {
      return blocked("dig_failed");
    }
    if (signal.aborted || !AIR.has(bot.blockAt(p)?.name)) return blocked("dig_unconfirmed");
    progress.blocksDug++;
    for (const name of expectedDropsForBlock(b.name)) progress.dropNames?.add(name);
  }
  const landing = survey(rt, bot);
  if (!ready() || landing.step(start, to)?.effort !== 0 ||
      (ledge && !landing.outside(to))) return blocked("escape_changed");
  try {
    const goal = new pathfinderPkg.goals.GoalBlock(to.x, to.y, to.z);
    await rt._gotoGoal(goal, signal, {
      startProfile: MOVEMENT_PROFILES.COMBAT_NODIG, escalate: false,
      profileOpts: { searchRadius: 5, thinkTimeout: 750 },
    });
  } catch {
    return blocked("path_stuck");
  }
  if (!await sleepAbortable(200, signal) || !await waitForStableGround(bot, { signal }) ||
      signal.aborted || !feet(bot).equals(to)) return blocked("landing_corrected");
  progress.stepsCompleted = 1;
  progress.currentY = to.y;
  progress.reachedSurface = computeSkyTelemetry(rt, bot).skyExposed === true && survey(rt, bot).outside(to);
  return { ok: true, steps_completed: 1, reached_surface: progress.reachedSurface };
}
