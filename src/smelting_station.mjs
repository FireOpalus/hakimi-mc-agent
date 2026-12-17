import vec3 from "vec3";
import { pendingAutonomousBatch, recordFurnacePickup } from "./smelting_batches.mjs";
import pathfinderPkg from "mineflayer-pathfinder";
import { normalizeCanonicalItemId } from "./protocol.mjs";
import {
  PLACE_OFFSETS_XZ,
  distance3D,
  isReplaceableBlock,
  isSafeSolidGround,
  sleepAbortable,
  toStationPos,
} from "./block_rules.mjs";
import { countPlayerWindowItems, extractCanonicalItemName, getInventoryItems } from "./survival.mjs";

const { goals } = pathfinderPkg;
const { GoalNear } = goals;

export const MIN_SMELT_COUNT = 1;
export const MAX_SMELT_COUNT = 16;
export const FURNACE_SEARCH_RADIUS = 28;
export const FURNACE_PLACE_RADIUS = 2;
export const MAX_FURNACE_INTERACT_DISTANCE = 4.5;

export const SMELTABLE_ITEMS = Object.freeze({
  raw_iron: Object.freeze({ output: "iron_ingot", category: "ore" }),
  raw_gold: Object.freeze({ output: "gold_ingot", category: "ore" }),
  raw_copper: Object.freeze({ output: "copper_ingot", category: "ore" }),
  iron_ore: Object.freeze({ output: "iron_ingot", category: "ore" }),
  deepslate_iron_ore: Object.freeze({ output: "iron_ingot", category: "ore" }),
  gold_ore: Object.freeze({ output: "gold_ingot", category: "ore" }),
  deepslate_gold_ore: Object.freeze({ output: "gold_ingot", category: "ore" }),
  copper_ore: Object.freeze({ output: "copper_ingot", category: "ore" }),
  deepslate_copper_ore: Object.freeze({ output: "copper_ingot", category: "ore" }),
  ancient_debris: Object.freeze({ output: "netherite_scrap", category: "ore" }),
  beef: Object.freeze({ output: "cooked_beef", category: "food" }),
  porkchop: Object.freeze({ output: "cooked_porkchop", category: "food" }),
  mutton: Object.freeze({ output: "cooked_mutton", category: "food" }),
  chicken: Object.freeze({ output: "cooked_chicken", category: "food" }),
  rabbit: Object.freeze({ output: "cooked_rabbit", category: "food" }),
  cod: Object.freeze({ output: "cooked_cod", category: "food" }),
  salmon: Object.freeze({ output: "cooked_salmon", category: "food" }),
  potato: Object.freeze({ output: "baked_potato", category: "food" }),
  kelp: Object.freeze({ output: "dried_kelp", category: "food" }),
  cobblestone: Object.freeze({ output: "stone", category: "block" }),
  cobbled_deepslate: Object.freeze({ output: "deepslate", category: "block" }),
  sand: Object.freeze({ output: "glass", category: "block" }),
  red_sand: Object.freeze({ output: "glass", category: "block" }),
  netherrack: Object.freeze({ output: "nether_brick", category: "block" }),
  clay_ball: Object.freeze({ output: "brick", category: "block" }),
  oak_log: Object.freeze({ output: "charcoal", category: "wood" }),
  spruce_log: Object.freeze({ output: "charcoal", category: "wood" }),
  birch_log: Object.freeze({ output: "charcoal", category: "wood" }),
  jungle_log: Object.freeze({ output: "charcoal", category: "wood" }),
  acacia_log: Object.freeze({ output: "charcoal", category: "wood" }),
  dark_oak_log: Object.freeze({ output: "charcoal", category: "wood" }),
  mangrove_log: Object.freeze({ output: "charcoal", category: "wood" }),
  cherry_log: Object.freeze({ output: "charcoal", category: "wood" }),
  pale_oak_log: Object.freeze({ output: "charcoal", category: "wood" }),
});

const FUEL_CAPACITY_TABLE = Object.freeze({
  coal: 8,
  charcoal: 8,
  coal_block: 80,
  blaze_rod: 12,
  dried_kelp_block: 20,
  stick: 0.5,
  bamboo: 0.25,
});

const SMELT_MODES = new Set(["smelt", "collect", "status"]);

export function parseSmeltParams(params) {
  let explicitMode = "";
  if (params?.mode !== undefined && params.mode !== null && params.mode !== "") {
    if (typeof params.mode !== "string") {
      return { error: "invalid_smelt_mode" };
    }
    const cleanMode = params.mode.trim().toLowerCase();
    if (!SMELT_MODES.has(cleanMode)) {
      return { error: "invalid_smelt_mode" };
    }
    explicitMode = cleanMode;
  }
  const effectiveMode = explicitMode || "smelt";

  const rawItem = params?.item_name ?? params?.item;
  let itemName = "";
  if (effectiveMode === "collect" || effectiveMode === "status") {
    if (rawItem !== undefined && rawItem !== null && rawItem !== "") {
      if (typeof rawItem !== "string") {
        return { error: "invalid_item_name" };
      }
      const cleanItem = normalizeCanonicalItemId(rawItem);
      if (!cleanItem) {
        return { error: "invalid_item_name" };
      }
      itemName = cleanItem;
    }
  } else {
    if (typeof rawItem !== "string") {
      return { error: "invalid_item_name" };
    }
    itemName = normalizeCanonicalItemId(rawItem);
    if (!itemName) {
      return { error: "invalid_item_name" };
    }
  }

  const rawCount = params?.count === undefined ? 1 : params.count;
  if (
    typeof rawCount !== "number" ||
    !Number.isInteger(rawCount) ||
    rawCount < MIN_SMELT_COUNT ||
    rawCount > MAX_SMELT_COUNT
  ) {
    return { error: "invalid_smelt_count" };
  }

  let fuelName = "";
  const rawFuel = params?.fuel_name ?? params?.fuelName;
  if (rawFuel !== undefined && rawFuel !== null && rawFuel !== "") {
    if (typeof rawFuel !== "string") {
      return { error: "invalid_fuel_name" };
    }
    const cleanFuel = normalizeCanonicalItemId(rawFuel);
    if (!cleanFuel) {
      return { error: "invalid_fuel_name" };
    }
    fuelName = cleanFuel;
  }

  if (explicitMode) {
    return { mode: explicitMode, itemName, count: rawCount, fuelName };
  }
  return { itemName, count: rawCount, fuelName };
}

export function getFuelCapacity(itemName) {
  const clean = normalizeCanonicalItemId(itemName);
  if (!clean) return 0;
  if (Object.hasOwn(FUEL_CAPACITY_TABLE, clean)) {
    return FUEL_CAPACITY_TABLE[clean];
  }
  if (clean.endsWith("_planks") && !clean.startsWith("crimson_") && !clean.startsWith("warped_")) {
    return 1.5;
  }
  if (clean.endsWith("_log") || clean.endsWith("_wood")) {
    return 1.5;
  }
  return 0;
}

export function pickBestFuel(
  countsMap,
  { preferredFuel = "", fuelName = "", inputItemName = "", targetCount = 1 } = {},
) {
  const availableForFuel = (name) => {
    const raw = countsMap.get(name) ?? 0;
    if (name === inputItemName) {
      return Math.max(0, raw - targetCount);
    }
    return raw;
  };

  const explicitFuel = normalizeCanonicalItemId(preferredFuel || fuelName);
  if (explicitFuel) {
    const cap = getFuelCapacity(explicitFuel);
    const have = availableForFuel(explicitFuel);
    if (cap > 0 && have > 0) {
      return { fuelName: explicitFuel, capacity: cap, have };
    }
    return null;
  }

  // Never automatically burn blaze_rod unless explicitly requested via fuelName/preferredFuel.
  const priorityRank = (name) => {
    if (name === "coal") return 1;
    if (name === "charcoal") return 2;
    if (name === "coal_block") return 3;
    if (name === "dried_kelp_block") return 4;
    if (name.endsWith("_planks")) return 5;
    if (name.endsWith("_log") || name.endsWith("_wood")) return 6;
    if (name === "stick") return 7;
    return 8;
  };

  let best = null;
  for (const [name] of countsMap.entries()) {
    if (name === "blaze_rod") continue;
    const cap = getFuelCapacity(name);
    if (cap <= 0) continue;
    const have = availableForFuel(name);
    if (have <= 0) continue;
    const rank = priorityRank(name);
    if (!best || rank < best.rank || (rank === best.rank && have > best.have)) {
      best = { fuelName: name, capacity: cap, have, rank };
    }
  }
  if (!best) return null;
  return { fuelName: best.fuelName, capacity: best.capacity, have: best.have };
}

export function pendingSmeltSnapshot(bot, inventory) {
  const batch = pendingAutonomousBatch(bot);
  if (!batch) return null;
  const { pos, input, count } = batch;
  const needsFuel = batch.exhausted && !pickBestFuel(new Map(Object.entries(inventory || {})));
  return {
    pos: [pos.x, pos.y, pos.z], item_name: input, count,
    ...(needsFuel ? { needs_fuel: true } : {}),
  };
}

export function allowedFurnaceNames(category) {
  if (category === "any") return new Set(["furnace", "blast_furnace", "smoker"]);
  if (category === "ore") return new Set(["blast_furnace", "furnace"]);
  if (category === "food") return new Set(["smoker", "furnace"]);
  return new Set(["furnace"]);
}

export function findNearbyFurnace(
  bot,
  category = "block",
  maxDistance = FURNACE_SEARCH_RADIUS,
  { isUnreachableFn = null } = {},
) {
  const origin = bot?.entity?.position;
  if (!origin) return null;
  const allowed = allowedFurnaceNames(category);

  const distOf = (p) => {
    if (typeof origin.distanceTo === "function") return origin.distanceTo(p);
    return Math.hypot((p.x ?? 0) - (origin.x ?? 0), (p.y ?? 0) - (origin.y ?? 0), (p.z ?? 0) - (origin.z ?? 0));
  };

  if (typeof bot.findBlocks === "function") {
    const positions =
      bot.findBlocks({
        matching: (b) => Boolean(b && allowed.has(b.name)),
        point: origin,
        maxDistance,
        count: 6,
      }) || [];
    let best = null;
    for (const p of positions) {
      const block = typeof bot.blockAt === "function" ? bot.blockAt(p) : null;
      if (!block || !allowed.has(block.name)) continue;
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
      matching: (b) => Boolean(b && allowed.has(b.name)),
      maxDistance,
    });
    if (block && allowed.has(block.name) && block.position) {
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

export function toPosArray(stationPos) {
  if (!stationPos) return undefined;
  return [stationPos.x, stationPos.y, stationPos.z];
}

export async function waitForFurnaceBlockConfirm(
  bot,
  targetPos,
  { signal = null, timeoutMs = 200, pollMs = 30 } = {},
) {
  const check = () => {
    const blk = typeof bot.blockAt === "function" ? bot.blockAt(targetPos) : null;
    if (blk && normalizeCanonicalItemId(blk.name) === "furnace") {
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
    const okWait = await sleepAbortable(
      Math.min(stepMs, Math.max(1, deadline - Date.now())),
      signal,
    );
    if (!okWait || signal?.aborted) return null;
    const confirmed = check();
    if (confirmed) return confirmed;
  }
  return check();
}

export async function placeFurnaceSafely(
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
    return { ok: false, reason: "furnace_placement_failed" };
  }

  const findFurnaceInvItem = () =>
    getInventoryItems(bot).find((it) => extractCanonicalItemName(it) === "furnace");

  if (!findFurnaceInvItem()) {
    return { ok: false, reason: "no_furnace" };
  }

  const bx = Math.floor(origin.x ?? 0);
  const by = Math.floor(origin.y ?? 0);
  const bz = Math.floor(origin.z ?? 0);

  let spotAttempts = 0;
  for (const [dx, dz] of PLACE_OFFSETS_XZ) {
    if (signal?.aborted) return { ok: false, reason: "mc_goal_cancelled" };
    if (Math.hypot(dx, dz) > FURNACE_PLACE_RADIUS) continue;
    for (const dy of [0, -1, 1]) {
      if (signal?.aborted) return { ok: false, reason: "mc_goal_cancelled" };
      const tx = bx + dx;
      const ty = by + dy;
      const tz = bz + dz;
      if (tx === bx && tz === bz && (ty === by || ty === by + 1)) continue;

      const targetPos = vec3(tx, ty, tz);
      const groundPos = vec3(tx, ty - 1, tz);
      const targetBlock = bot.blockAt(targetPos);
      const groundBlock = bot.blockAt(groundPos);
      if (!isReplaceableBlock(targetBlock) || !isSafeSolidGround(groundBlock)) {
        continue;
      }

      const furnaceInvItem = findFurnaceInvItem();
      if (!furnaceInvItem) {
        return { ok: false, reason: "furnace_placement_failed" };
      }

      spotAttempts += 1;
      if (spotAttempts > 6) {
        return { ok: false, reason: "furnace_placement_failed" };
      }

      try {
        await bot.equip(furnaceInvItem, "hand");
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
            await bot.equip(furnaceInvItem, "hand");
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
        // Never fabricate a fake furnace block on silent Paper rejection
        let placedBlock = await waitForFurnaceBlockConfirm(bot, targetPos, {
          signal,
          timeoutMs: verifyTimeoutMs,
          pollMs: verifyPollMs,
        });
        if (!placedBlock && !signal?.aborted) {
          const retryItem = findFurnaceInvItem();
          const curTarget = bot.blockAt(targetPos);
          if (retryItem && isReplaceableBlock(curTarget)) {
            try {
              await bot.equip(retryItem, "hand");
              await bot.placeBlock(groundBlock, vec3(0, 1, 0));
              placedBlock = await waitForFurnaceBlockConfirm(bot, targetPos, {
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
            furnaceBlock: placedBlock,
            placed: true,
            station_pos: { x: tx, y: ty, z: tz },
          };
        }
      } catch {
        // Try next candidate spot
      }
    }
  }

  return { ok: false, reason: "furnace_placement_failed" };
}

export function resolveItemTypeId(bot, itemName) {
  const fromReg = bot?.registry?.itemsByName?.[itemName]?.id;
  if (Number.isInteger(fromReg)) return fromReg;
  const invItem = getInventoryItems(bot).find((it) => extractCanonicalItemName(it) === itemName);
  if (invItem && Number.isInteger(invItem.type)) return invItem.type;
  return null;
}

export async function locateReachableFurnace(
  bot,
  category,
  { gotoFn = null, signal = null, isUnreachableFn = null, markUnreachableFn = null, exact = null } = {},
) {
  const allowed = allowedFurnaceNames(category);
  const tried = new Set();
  const isExcluded = (p) => {
    if (typeof isUnreachableFn === "function" && isUnreachableFn(p)) return true;
    const sp = toStationPos(p);
    return Boolean(sp && tried.has(`${sp.x},${sp.y},${sp.z}`));
  };

  for (let attempt = 0; attempt < 3 && !signal?.aborted; attempt += 1) {
    let nearby;
    if (exact) {
      const pos = vec3(exact.x, exact.y, exact.z);
      const block = bot.blockAt(pos);
      const dist = distance3D(bot.entity.position, pos);
      if (!block || !allowed.has(block.name) || dist > FURNACE_SEARCH_RADIUS || isExcluded(pos)) break;
      nearby = { block, pos, dist };
    } else {
      nearby = findNearbyFurnace(bot, category, FURNACE_SEARCH_RADIUS, {
        isUnreachableFn: isExcluded,
      });
    }
    if (!nearby) break;
    const sp = toStationPos(nearby.pos);
    if (sp) tried.add(`${sp.x},${sp.y},${sp.z}`);

    let reached = true;
    if (nearby.dist > 3.5 && typeof gotoFn === "function") {
      try {
        await gotoFn(new GoalNear(nearby.pos.x, nearby.pos.y, nearby.pos.z, 2), signal);
        if (signal?.aborted) return { aborted: true };
      } catch {
        if (signal?.aborted) return { aborted: true };
        reached = false;
        if (typeof markUnreachableFn === "function") {
          markUnreachableFn(nearby.pos);
        }
      }
    }
    if (reached) {
      const postDist = distance3D(bot?.entity?.position, nearby.pos);
      if (!Number.isFinite(postDist) || postDist > MAX_FURNACE_INTERACT_DISTANCE) {
        reached = false;
        if (typeof markUnreachableFn === "function") {
          markUnreachableFn(nearby.pos);
        }
      }
    }
    let verifiedBlock = nearby.block;
    if (reached && typeof bot.blockAt === "function") {
      const fresh = bot.blockAt(nearby.pos);
      if (!fresh || !allowed.has(normalizeCanonicalItemId(fresh.name))) {
        reached = false;
      } else {
        verifiedBlock = fresh;
      }
    }
    if (reached) {
      const stationPos = toStationPos(verifiedBlock?.position ?? nearby.pos);
      return {
        furnaceBlock: verifiedBlock,
        stationPos,
        furnacePos: toPosArray(stationPos),
      };
    }
  }
  return null;
}

export function readFurnaceFuelState(furnace) {
  const hasBurn = typeof furnace?.fuel === "number" && Number.isFinite(furnace.fuel);
  const burnRemaining = hasBurn ? furnace.fuel : null;
  const fuelSlotItem = typeof furnace?.fuelItem === "function" ? furnace.fuelItem() : undefined;
  const fuelSlotName = fuelSlotItem ? extractCanonicalItemName(fuelSlotItem) : "";
  const fuelSlotCount = fuelSlotItem ? Math.max(0, Math.floor(Number(fuelSlotItem.count ?? 0))) : 0;
  const fuelSlotEmpty = fuelSlotItem === null || (fuelSlotItem !== undefined && fuelSlotCount <= 0);
  const exhausted = hasBurn && burnRemaining <= 0 && (fuelSlotItem === undefined || fuelSlotEmpty);
  return {
    hasBurn,
    burnRemaining,
    fuelSlotName,
    fuelSlotCount,
    fuelSlotEmpty,
    exhausted,
  };
}

export async function takeFurnaceOutputCount(bot, furnace, pos, outputItem, expectedName) {
  const name = outputItem && extractCanonicalItemName(outputItem);
  if (!name || name !== expectedName || typeof furnace?.takeOutput !== "function") return 0;
  const before = (countPlayerWindowItems(bot, furnace).get(name) || 0);
  await furnace.takeOutput();
  const gained = Math.max(0, (countPlayerWindowItems(bot, furnace).get(name) || 0) - before);
  if (gained > 0) recordFurnacePickup(bot, pos, name, gained);
  return gained;
}
