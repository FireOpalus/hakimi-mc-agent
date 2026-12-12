import vec3 from "vec3";
import { normalizeCanonicalItemId } from "./protocol.mjs";
import {
  PLACE_OFFSETS_XZ,
  REPLACEABLE_BLOCKS,
  distance3D,
  isReplaceableBlock,
  isSafeSolidGround,
  toStationPos,
} from "./block_rules.mjs";
import {
  collectInventorySnapshot,
  executeDropJunkAction,
  extractCanonicalItemName,
  getInventoryItems,
} from "./survival.mjs";
import {
  CRAFTING_TABLE_PLACE_RADIUS,
  CRAFTING_TABLE_SEARCH_RADIUS,
  countAllPlanks,
  countPotentialPlanksFromLogs,
  extractRecipeIngredients,
  getPlanksForLog,
  isPlanksName,
  sleepCraftAbortable,
} from "./crafting_wood.mjs";

export function findNearbyCraftingTable(
  bot,
  maxDistance = CRAFTING_TABLE_SEARCH_RADIUS,
  { isUnreachableFn = null } = {},
) {
  const origin = bot?.entity?.position;
  if (!origin) return null;

  const distOf = (p) => {
    if (typeof origin.distanceTo === "function") return origin.distanceTo(p);
    return Math.hypot((p.x ?? 0) - (origin.x ?? 0), (p.y ?? 0) - (origin.y ?? 0), (p.z ?? 0) - (origin.z ?? 0));
  };

  if (typeof bot.findBlocks === "function") {
    const positions =
      bot.findBlocks({
        matching: (b) => Boolean(b && b.name === "crafting_table"),
        point: origin,
        maxDistance,
        count: 6,
      }) || [];
    let best = null;
    for (const p of positions) {
      const block = typeof bot.blockAt === "function" ? bot.blockAt(p) : null;
      if (!block || block.name !== "crafting_table") continue;
      const pos = block.position ?? p;
      if (typeof isUnreachableFn === "function" && isUnreachableFn(pos)) continue;
      const dist = distOf(pos);
      if (Number.isFinite(dist) && dist <= maxDistance && (!best || dist < best.dist)) {
        best = { block, pos, dist };
      }
    }
    if (best) return best;
  }

  if (typeof bot.findBlock === "function") {
    const block = bot.findBlock({
      matching: (b) => Boolean(b && b.name === "crafting_table"),
      maxDistance,
    });
    if (block && block.name === "crafting_table" && block.position) {
      if (typeof isUnreachableFn === "function" && isUnreachableFn(block.position)) {
        return null;
      }
      const dist = distOf(block.position);
      if (Number.isFinite(dist) && dist <= maxDistance) {
        return { block, pos: block.position, dist };
      }
    }
  }

  return null;
}

/**
 * Detect whether the bot is currently boxed inside an emergency 1x1x2 shelter
 * (explicit shelter flag or surrounded on all 4 cardinal sides with roof/head enclosure),
 * where walking to external tables/trees or placing a 3x3 crafting table cannot succeed.
 */
export function isCrampedEnclosedSpace(bot, { inShelter = false } = {}) {
  if (inShelter === true) return true;
  const origin = bot?.entity?.position;
  if (!origin || typeof bot.blockAt !== "function") return false;
  const bx = Math.floor(origin.x ?? 0);
  const by = Math.floor(origin.y ?? 0);
  const bz = Math.floor(origin.z ?? 0);

  const isBlockingSolid = (blk) => {
    if (!blk) return false;
    const name = normalizeCanonicalItemId(blk.name);
    if (!name || REPLACEABLE_BLOCKS.has(name)) return false;
    if (blk.boundingBox === "empty") return false;
    return true;
  };

  let feetBlocked = 0;
  let headBlocked = 0;
  for (const [dx, dz] of [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ]) {
    try {
      if (isBlockingSolid(bot.blockAt(vec3(bx + dx, by, bz + dz)))) feetBlocked += 1;
      if (isBlockingSolid(bot.blockAt(vec3(bx + dx, by + 1, bz + dz)))) headBlocked += 1;
    } catch {
      // Ignore partial mock lookup errors
    }
  }
  let ceilingBlocked = false;
  try {
    ceilingBlocked = isBlockingSolid(bot.blockAt(vec3(bx, by + 2, bz)));
  } catch {
    ceilingBlocked = false;
  }
  return (feetBlocked >= 4 && ceilingBlocked) || (feetBlocked >= 4 && headBlocked >= 4);
}

export async function waitForPlacedBlockConfirm(
  bot,
  targetPos,
  expectedName,
  { signal = null, timeoutMs = 200, pollMs = 30 } = {},
) {
  const check = () => {
    const blk = typeof bot.blockAt === "function" ? bot.blockAt(targetPos) : null;
    if (blk && normalizeCanonicalItemId(blk.name) === expectedName) {
      return blk;
    }
    return null;
  };
  const immediate = check();
  if (immediate) return immediate;
  if (timeoutMs <= 0 || signal?.aborted) return null;

  const deadline = Date.now() + timeoutMs;
  const stepMs = Math.max(10, Math.min(50, pollMs));
  while (!signal?.aborted && Date.now() < deadline) {
    const okWait = await sleepCraftAbortable(
      Math.min(stepMs, Math.max(1, deadline - Date.now())),
      signal,
    );
    if (!okWait || signal?.aborted) return null;
    const confirmed = check();
    if (confirmed) return confirmed;
  }
  return check();
}

export async function placeCraftingTableSafely(
  bot,
  { signal = null, verifyTimeoutMs = 200, verifyPollMs = 30 } = {},
) {
  const origin = bot?.entity?.position;
  if (
    !origin ||
    typeof bot.blockAt !== "function" ||
    typeof bot.placeBlock !== "function" ||
    typeof bot.equip !== "function"
  ) {
    return { ok: false, reason: "table_placement_failed" };
  }

  const findTableInvItem = () =>
    getInventoryItems(bot).find((it) => extractCanonicalItemName(it) === "crafting_table");

  if (!findTableInvItem()) {
    return { ok: false, reason: "no_crafting_table" };
  }

  const bx = Math.floor(origin.x ?? 0);
  const by = Math.floor(origin.y ?? 0);
  const bz = Math.floor(origin.z ?? 0);

  let spotAttempts = 0;
  for (const [dx, dz] of PLACE_OFFSETS_XZ) {
    if (signal?.aborted) return { ok: false, reason: "mc_goal_cancelled" };
    if (Math.hypot(dx, dz) > CRAFTING_TABLE_PLACE_RADIUS) continue;
    for (const dy of [0, -1, 1]) {
      if (signal?.aborted) return { ok: false, reason: "mc_goal_cancelled" };
      const tx = bx + dx;
      const ty = by + dy;
      const tz = bz + dz;
      // Never place inside bot's feet or head
      if (tx === bx && tz === bz && (ty === by || ty === by + 1)) continue;

      const targetPos = vec3(tx, ty, tz);
      const groundPos = vec3(tx, ty - 1, tz);
      const targetBlock = bot.blockAt(targetPos);
      const groundBlock = bot.blockAt(groundPos);
      if (!isReplaceableBlock(targetBlock) || !isSafeSolidGround(groundBlock)) {
        continue;
      }

      const tableInvItem = findTableInvItem();
      if (!tableInvItem) {
        return { ok: false, reason: "table_placement_failed" };
      }

      spotAttempts += 1;
      if (spotAttempts > 6) {
        return { ok: false, reason: "table_placement_failed" };
      }

      try {
        await bot.equip(tableInvItem, "hand");
        if (typeof bot.lookAt === "function") {
          try {
            await bot.lookAt(vec3(tx + 0.5, ty, tz + 0.5), true);
          } catch {
            // Ignore lookAt errors
          }
        }
        try {
          await bot.placeBlock(groundBlock, vec3(0, 1, 0));
        } catch (firstErr) {
          const targetName = normalizeCanonicalItemId(targetBlock?.name);
          if (
            targetName &&
            targetName !== "air" &&
            targetName !== "cave_air" &&
            targetName !== "void_air" &&
            typeof bot.dig === "function"
          ) {
            await bot.dig(targetBlock);
            await bot.equip(tableInvItem, "hand");
            if (typeof bot.lookAt === "function") {
              try {
                await bot.lookAt(vec3(tx + 0.5, ty, tz + 0.5), true);
              } catch {
                // Ignore lookAt errors
              }
            }
            await bot.placeBlock(groundBlock, vec3(0, 1, 0));
          } else {
            throw firstErr;
          }
        }
        // Verify Paper actually committed the crafting_table block (never fabricate a fake block!)
        let placedBlock = await waitForPlacedBlockConfirm(bot, targetPos, "crafting_table", {
          signal,
          timeoutMs: verifyTimeoutMs,
          pollMs: verifyPollMs,
        });
        // Short single retry on same spot if item is still in inventory and target is still replaceable
        if (!placedBlock && !signal?.aborted) {
          const retryItem = findTableInvItem();
          const curTarget = bot.blockAt(targetPos);
          if (retryItem && isReplaceableBlock(curTarget)) {
            try {
              await bot.equip(retryItem, "hand");
              await bot.placeBlock(groundBlock, vec3(0, 1, 0));
              placedBlock = await waitForPlacedBlockConfirm(bot, targetPos, "crafting_table", {
                signal,
                timeoutMs: verifyTimeoutMs,
                pollMs: verifyPollMs,
              });
            } catch {
              placedBlock = null;
            }
          }
        }
        if (placedBlock) {
          return {
            ok: true,
            tableBlock: placedBlock,
            placed: true,
            station_pos: { x: tx, y: ty, z: tz },
          };
        }
      } catch {
        // Try next candidate spot
      }
    }
  }

  return { ok: false, reason: "table_placement_failed" };
}

/**
 * Compute upstream wood shortfall (planks & logs) when crafting fails due to
 * missing planks, sticks, or crafting_table wood so the planner knows to chop
 * logs instead of trying to craft sticks out of thin air.
 */
export function computeWoodShortfall(
  missing,
  countsMap,
  { needsTableCraft = false, recipePlanksForOne = 0, recipeStickPlanksForOne = 0 } = {},
) {
  let extraPlanksNeed = 0;
  for (const entry of missing || []) {
    if (!entry || typeof entry.shortfall !== "number" || entry.shortfall <= 0) continue;
    if (isPlanksName(entry.item)) {
      extraPlanksNeed += entry.shortfall;
    } else if (entry.item === "stick") {
      extraPlanksNeed += Math.ceil(entry.shortfall / 4) * 2;
    } else if (entry.item === "crafting_table") {
      const tablePlanksGap = Math.max(
        0,
        entry.shortfall * 4 +
          Math.max(0, recipePlanksForOne) +
          Math.max(0, recipeStickPlanksForOne) -
          countAllPlanks(countsMap),
      );
      extraPlanksNeed += tablePlanksGap;
    }
  }
  if (needsTableCraft && (countsMap.get("crafting_table") ?? 0) === 0) {
    const havePlanksNow = countAllPlanks(countsMap);
    const tableAndRecipeNeed =
      4 + Math.max(0, recipePlanksForOne) + Math.max(0, recipeStickPlanksForOne);
    const tableGap = Math.max(0, tableAndRecipeNeed - havePlanksNow);
    extraPlanksNeed = Math.max(extraPlanksNeed, tableGap);
  }
  const logPlanksAvailable = countPotentialPlanksFromLogs(countsMap);
  const netPlanksShortfall = Math.max(0, extraPlanksNeed - logPlanksAvailable);
  return {
    wood_shortfall_planks: netPlanksShortfall,
    wood_shortfall_logs: netPlanksShortfall > 0 ? Math.ceil(netPlanksShortfall / 4) : 0,
  };
}

export function pickTableRecipePreservingPlanks(tableRecipes, bot, curCounts, recipePlanksForOne) {
  if (!Array.isArray(tableRecipes) || tableRecipes.length === 0) return null;
  if (recipePlanksForOne <= 0) return tableRecipes[0];

  const leavesEnoughSingleSpecies = (recipe) => {
    const sim = new Map(curCounts);
    const reqs = extractRecipeIngredients(recipe, bot);
    for (const [ingName, qty] of reqs.entries()) {
      const rem = (sim.get(ingName) ?? 0) - qty;
      if (rem < 0) return false;
      sim.set(ingName, rem);
    }
    for (const [name, cnt] of sim.entries()) {
      if (isPlanksName(name) && cnt >= recipePlanksForOne) {
        return true;
      }
    }
    return false;
  };

  for (const recipe of tableRecipes) {
    if (leavesEnoughSingleSpecies(recipe)) {
      return recipe;
    }
  }
  return null;
}

export function formatMissingSummary(missing, woodInfo = null) {
  const base =
    !missing || missing.length === 0
      ? "缺少合成材料"
      : `缺少合成材料: ${missing
          .slice(0, 4)
          .map((m) => `${m.item} x${m.shortfall}`)
          .join(", ")}`;
  if (woodInfo && woodInfo.wood_shortfall_logs > 0) {
    return `${base}（还需约 ${woodInfo.wood_shortfall_logs} 根原木）`;
  }
  return base;
}

function isNonStackableItemName(itemName) {
  const clean = normalizeCanonicalItemId(itemName);
  if (!clean) return false;
  return (
    clean.endsWith("_bed") ||
    clean.endsWith("_pickaxe") ||
    clean.endsWith("_axe") ||
    clean.endsWith("_shovel") ||
    clean.endsWith("_sword") ||
    clean.endsWith("_hoe") ||
    clean.endsWith("_helmet") ||
    clean.endsWith("_chestplate") ||
    clean.endsWith("_leggings") ||
    clean.endsWith("_boots") ||
    clean === "shield" ||
    clean === "bow" ||
    clean === "crossbow" ||
    clean === "shears" ||
    clean === "flint_and_steel" ||
    clean === "fishing_rod" ||
    clean === "water_bucket" ||
    clean === "lava_bucket" ||
    clean === "milk_bucket" ||
    clean.endsWith("_boat") ||
    clean.endsWith("_raft")
  );
}

export function needsFreeSlotForCraft(bot, itemName, targetItem = null, perBatch = 1) {
  const freeSlots = collectInventorySnapshot(bot).free_slots;
  if (freeSlots === null || freeSlots > 0) return false;
  const maxStack =
    typeof targetItem?.stackSize === "number" && targetItem.stackSize >= 1
      ? targetItem.stackSize
      : isNonStackableItemName(itemName)
        ? 1
        : 64;
  if (maxStack <= 1) return true;
  for (const item of getInventoryItems(bot)) {
    if (extractCanonicalItemName(item) !== itemName) continue;
    const cnt = Math.floor(Number(item.count ?? 1));
    if (Number.isFinite(cnt) && cnt + perBatch <= maxStack) {
      return false;
    }
  }
  return true;
}

export async function ensureCraftFreeSlot(bot, itemName, targetItem, perBatch, { signal, inShelter } = {}) {
  if (!needsFreeSlotForCraft(bot, itemName, targetItem, perBatch)) {
    return true;
  }
  if (isCrampedEnclosedSpace(bot, { inShelter })) {
    return false;
  }
  await executeDropJunkAction(
    bot,
    { max_stacks: 2 },
    {
      signal,
      inShelter,
      isCramped: false,
      targetFreeSlots: 1,
      tossDelayMs: 0,
    },
  );
  return !needsFreeSlotForCraft(bot, itemName, targetItem, perBatch);
}

export const MAX_TABLE_INTERACT_DISTANCE = 4.5;
