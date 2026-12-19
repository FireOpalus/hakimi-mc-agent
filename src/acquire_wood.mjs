// Last resort for a missing pick in a cleared area. Only use a sapling we
// actually planted. All lumber still goes through ordinary gather and pickup.
import vec3 from "vec3";
import { waitForPlacedBlockConfirm } from "./crafting_station.mjs";
import {
  countInventoryByName, craftSettled, getCraftableRecipesSafe, waitForCraftInventoryConfirm,
} from "./crafting_wood.mjs";
import { isPlayerBuildSignatureBlock, HAZARD_AVOID_BLOCKS } from "./navigation.mjs";
import { computeSkyTelemetry, hasOtherPlayer, isBotInWater } from "./perception.mjs";
import { getInventoryItems, remainingPickaxeUses } from "./survival.mjs";

const recentlyPlanted = new WeakMap();
const SOIL = new Set(["dirt", "grass_block"]);
const SPACE = new Set(["air", "short_grass", "tall_grass", "fern", "leaf_litter"]);
const findItem = (bot, name) => getInventoryItems(bot).find(item => item.name === name);

function clearSite(bot, p, planted = false) {
  const feet = bot.entity.position;
  const ground = bot.blockAt(p.offset(0, -1, 0));
  const cell = bot.blockAt(p);
  if (!SOIL.has(ground?.name) || cell?.name !== (planted ? "oak_sapling" : "air") ||
      !(cell.skyLight >= 12) || feet.offset(0, 1.6, 0).distanceTo(p.offset(0.5, 0, 0.5)) > 4.25 ||
      Math.hypot(feet.x - p.x - 0.5, feet.z - p.z - 0.5) < 2 ||
      (!planted && bot.canSeeBlock?.(ground) === false)) return false;
  // Allow gently sloping terrain but no buildings, crops, other saplings,
  // low ceilings or unloaded cells in the growing space.
  for (let dx = -2; dx <= 2; dx++) {
    for (let dz = -2; dz <= 2; dz++) {
      // A log from a narrow ledge can roll straight into a lake. Require
      // a dry footing within one step on all sides of the new trunk.
      if (Math.abs(dx) <= 1 && Math.abs(dz) <= 1 &&
          ![0, -1, -2].some(y => SOIL.has(bot.blockAt(p.offset(dx, y, dz), false)?.name))) {
        return false;
      }
      for (let dy = -1; dy < 9; dy++) {
        if (!dx && !dy && !dz) continue;
        const b = bot.blockAt(p.offset(dx, dy, dz), false);
        if (!b?.name || isPlayerBuildSignatureBlock(b.name) || HAZARD_AVOID_BLOCKS.has(b.name) ||
            b.name === "water" || b.name === "flowing_water" || b.getProperties?.()?.waterlogged === true ||
            b.name.endsWith("_sapling") || ["wheat", "carrots", "potatoes", "beetroots"].includes(b.name)) {
          return false;
        }
        if (dy >= (dx || dz ? 2 : 1) && !SPACE.has(b.name)) return false;
      }
    }
  }
  return true;
}

export function findOakSite(bot) {
  const feet = bot.entity.position.floored();
  for (const dy of [0, 1, -1, 2]) {
    for (let dx = -4; dx <= 4; dx++) {
      for (let dz = -4; dz <= 4; dz++) {
        const p = feet.offset(dx, dy, dz);
        if (clearSite(bot, p)) return p;
      }
    }
  }
  return null;
}

export async function growEmergencyOak(rt, bot, signal, deadlineMs) {
  const ready = () => !signal.aborted && rt.connected && rt.bot === bot &&
    rt.dimension === "overworld" && rt.timeOfDay === "day" && rt.combatMode === "evade" &&
    !rt.paused && !rt._manualHold && !rt._stopped && !rt._shelterState.active &&
    !rt._shelterState.exitPending && !rt._evadePlan && !rt._combatState.retreating &&
    !rt._hazardState.activeHazard && !rt._eatingLock.eating && !bot.currentWindow &&
    bot.health >= 14 && bot.food >= 14 && !hasOtherPlayer(bot) && !isBotInWater(rt, bot) &&
    bot.entity?.onGround && rt.nowFn() + 1500 < deadlineMs;
  if (!ready() || remainingPickaxeUses(bot) !== 0 ||
      computeSkyTelemetry(rt, bot).skyExposed !== true || !findItem(bot, "oak_sapling") ||
      !(findItem(bot, "bone") || findItem(bot, "bone_meal")) ||
      rt.nowFn() - (recentlyPlanted.get(bot) ?? -Infinity) < 300_000 ||
      deadlineMs - rt.nowFn() < 7000) return false;
  const site = findOakSite(bot);
  if (!site) return false;
  try {
    await bot.equip(findItem(bot, "oak_sapling"), "hand");
    if (!ready() || !clearSite(bot, site)) return false;
    await bot.placeBlock(bot.blockAt(site.offset(0, -1, 0)), vec3(0, 1, 0));
    if (!await waitForPlacedBlockConfirm(bot, site, "oak_sapling", { signal, timeoutMs: 650 })) return false;
    recentlyPlanted.set(bot, rt.nowFn());
    // Craft a single bone at a time. Stop at the first confirmed trunk and
    // never treat a consumed sapling or fertiliser as acquired wood.
    let bones = 0;
    for (let i = 0; i < 6 && ready(); i++) {
      if (bot.blockAt(site)?.name === "oak_log") return true;
      if (!clearSite(bot, site, true)) break;
      if (!findItem(bot, "bone_meal")) {
        if (bones >= 2 || !findItem(bot, "bone")) break;
        const id = bot.registry?.itemsByName?.bone_meal?.id;
        if (!Number.isInteger(id)) break;
        const [recipe] = getCraftableRecipesSafe(bot, id, null);
        if (!recipe) break;
        const before = countInventoryByName(bot).get("bone_meal") ?? 0;
        await craftSettled(bot, recipe, 1, null, signal);
        bones++;
        const gain = await waitForCraftInventoryConfirm(bot, "bone_meal", before, { signal, verifySync: true });
        if (!ready() || !gain.confirmed) break;
      }
      await bot.equip(findItem(bot, "bone_meal"), "hand");
      if (!ready() || !clearSite(bot, site, true)) break;
      await bot.activateBlock(bot.blockAt(site));
      if (await waitForPlacedBlockConfirm(bot, site, "oak_log", { signal, timeoutMs: 375 })) return ready();
    }
  } catch {
    // Concurrent stops or server-side denials keep the original gather failure.
  }
  return false;
}
