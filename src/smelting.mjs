import vec3 from "vec3";
import pathfinderPkg from "mineflayer-pathfinder";
import { normalizeCanonicalItemId, normalizeDimension } from "./protocol.mjs";
import { extractCanonicalItemName, getInventoryItems } from "./survival.mjs";
import { countInventoryByName, executeCraftAction, getPlanksForLog } from "./crafting.mjs";

const { goals } = pathfinderPkg;
const { GoalNear } = goals;

export const MIN_SMELT_COUNT = 1;
export const MAX_SMELT_COUNT = 16;
export const FURNACE_SEARCH_RADIUS = 16;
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

const REPLACEABLE_BLOCKS = new Set([
  "air",
  "cave_air",
  "void_air",
  "short_grass",
  "grass",
  "tall_grass",
  "fern",
  "dead_bush",
  "snow",
]);

const UNSAFE_GROUND_BLOCKS = new Set([
  "air",
  "cave_air",
  "void_air",
  "water",
  "lava",
  "fire",
  "soul_fire",
  "cactus",
  "magma_block",
  "sweet_berry_bush",
  "campfire",
  "soul_campfire",
  "powder_snow",
  "lily_pad",
  "scaffolding",
  "short_grass",
  "grass",
  "tall_grass",
  "fern",
  "dead_bush",
  "snow",
]);

const PLACE_OFFSETS_XZ = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
  [1, 1],
  [1, -1],
  [-1, 1],
  [-1, -1],
  [2, 0],
  [-2, 0],
  [0, 2],
  [0, -2],
];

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

function allowedFurnaceNames(category) {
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

function isReplaceableBlock(block) {
  if (!block) return false;
  return REPLACEABLE_BLOCKS.has(normalizeCanonicalItemId(block.name));
}

const INTERACTIVE_GROUND_BLOCKS = new Set([
  "crafting_table",
  "furnace",
  "blast_furnace",
  "smoker",
  "chest",
  "trapped_chest",
  "barrel",
  "ender_chest",
  "anvil",
  "chipped_anvil",
  "damaged_anvil",
  "enchanting_table",
  "brewing_stand",
  "loom",
  "cartography_table",
  "smithing_table",
  "stonecutter",
  "grindstone",
  "composter",
  "lectern",
  "bell",
  "lever",
  "beacon",
  "dropper",
  "dispenser",
  "hopper",
  "shulker_box",
]);

function isSafeSolidGround(block) {
  if (!block) return false;
  const name = normalizeCanonicalItemId(block.name);
  if (!name || UNSAFE_GROUND_BLOCKS.has(name) || INTERACTIVE_GROUND_BLOCKS.has(name)) return false;
  if (
    name.endsWith("_door") ||
    name.endsWith("_trapdoor") ||
    name.endsWith("_fence_gate") ||
    name.endsWith("_button") ||
    name.endsWith("_bed") ||
    name.endsWith("_shulker_box") ||
    name.endsWith("_sign")
  ) {
    return false;
  }
  if (block.boundingBox && block.boundingBox !== "block") return false;
  return true;
}

function distance3D(a, b) {
  if (!a || !b) return Infinity;
  const ax = Number(Array.isArray(a) ? a[0] : a.x);
  const ay = Number(Array.isArray(a) ? a[1] : a.y);
  const az = Number(Array.isArray(a) ? a[2] : a.z);
  const bx = Number(Array.isArray(b) ? b[0] : b.x);
  const by = Number(Array.isArray(b) ? b[1] : b.y);
  const bz = Number(Array.isArray(b) ? b[2] : b.z);
  if (![ax, ay, az, bx, by, bz].every(Number.isFinite)) return Infinity;
  return Math.hypot(ax - bx, ay - by, az - bz);
}

function toStationPos(pos) {
  if (!pos) return null;
  const x = Math.floor(Number(Array.isArray(pos) ? pos[0] : pos.x));
  const y = Math.floor(Number(Array.isArray(pos) ? pos[1] : pos.y));
  const z = Math.floor(Number(Array.isArray(pos) ? pos[2] : pos.z));
  if (![x, y, z].every(Number.isFinite)) return null;
  return { x, y, z };
}

function toPosArray(stationPos) {
  if (!stationPos) return undefined;
  return [stationPos.x, stationPos.y, stationPos.z];
}

async function waitForFurnaceBlockConfirm(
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
        await bot.placeBlock(groundBlock, vec3(0, 1, 0));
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

function sleepAbortable(ms, signal) {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve(true);
    }, Math.max(5, ms));
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

function resolveItemTypeId(bot, itemName) {
  const fromReg = bot?.registry?.itemsByName?.[itemName]?.id;
  if (Number.isInteger(fromReg)) return fromReg;
  const invItem = getInventoryItems(bot).find((it) => extractCanonicalItemName(it) === itemName);
  if (invItem && Number.isInteger(invItem.type)) return invItem.type;
  return null;
}

async function locateReachableFurnace(
  bot,
  category,
  { gotoFn = null, signal = null, isUnreachableFn = null, markUnreachableFn = null } = {},
) {
  const allowed = allowedFurnaceNames(category);
  const tried = new Set();
  const isExcluded = (p) => {
    if (typeof isUnreachableFn === "function" && isUnreachableFn(p)) return true;
    const sp = toStationPos(p);
    return Boolean(sp && tried.has(`${sp.x},${sp.y},${sp.z}`));
  };

  for (let attempt = 0; attempt < 3 && !signal?.aborted; attempt += 1) {
    const nearby = findNearbyFurnace(bot, category, FURNACE_SEARCH_RADIUS, {
      isUnreachableFn: isExcluded,
    });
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

function readFurnaceFuelState(furnace) {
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

async function takeFurnaceOutputCount(furnace, fallbackCount = 0) {
  if (!furnace || typeof furnace.takeOutput !== "function") {
    return Math.max(0, Math.floor(Number(fallbackCount) || 0));
  }
  const taken = await furnace.takeOutput();
  const takenCnt = Number(taken?.count ?? fallbackCount);
  if (Number.isFinite(takenCnt) && takenCnt > 0) {
    return Math.floor(takenCnt);
  }
  return Math.max(0, Math.floor(Number(fallbackCount) || 0));
}

export async function executeSmeltAction(
  bot,
  params,
  {
    gotoFn = null,
    signal = null,
    pollIntervalMs = 350,
    maxSmeltWaitMs = 24_000,
    isUnreachableFn = null,
    markUnreachableFn = null,
    placeVerifyTimeoutMs = 200,
    placeVerifyPollMs = 30,
    onPlacedPos = null,
  } = {},
) {
  const parsed = parseSmeltParams(params);
  if (parsed.error) {
    return {
      ok: false,
      accepted: false,
      reason: parsed.error,
      summary:
        parsed.error === "invalid_smelt_mode"
          ? "熔炼模式无效(仅支持smelt/collect/status)"
          : parsed.error === "invalid_item_name"
            ? "熔炼物品ID无效"
            : parsed.error === "invalid_fuel_name"
              ? "燃料物品ID无效"
              : "熔炼数量需为1到16的整数",
    };
  }

  const mode = parsed.mode || "smelt";
  const { itemName, count: requestedCount, fuelName: preferredFuel } = parsed;
  const spec = itemName && Object.hasOwn(SMELTABLE_ITEMS, itemName) ? SMELTABLE_ITEMS[itemName] : null;

  if (mode === "smelt" && !spec) {
    return {
      ok: false,
      accepted: true,
      reason: "not_smeltable",
      item_name: itemName,
      output_item: "",
      requested_count: requestedCount,
      smelted_count: 0,
      missing_materials: [],
      summary: `该物品不可熔炼: ${itemName}`,
    };
  }

  if (typeof bot?.openFurnace !== "function") {
    return {
      ok: false,
      accepted: true,
      reason: "smelt_unavailable",
      mode,
      item_name: itemName,
      output_item: spec?.output || "",
      requested_count: requestedCount,
      smelted_count: 0,
      missing_materials: [],
      summary: "当前连接不支持打开熔炉",
    };
  }

  // Mode: "status" or "collect" — inspect or withdraw outputs from an existing nearby furnace
  if (mode === "status" || mode === "collect") {
    const located = await locateReachableFurnace(bot, spec?.category || "any", {
      gotoFn,
      signal,
      isUnreachableFn,
      markUnreachableFn,
    });
    if (located?.aborted || signal?.aborted) return { aborted: true };
    if (!located) {
      return {
        ok: false,
        accepted: true,
        mode,
        reason: "no_furnace",
        item_name: itemName,
        output_item: spec?.output || "",
        smelted_count: 0,
        collected_count: 0,
        remaining_in_furnace: 0,
        missing_materials: [],
        summary: "附近16格内无可用熔炉",
      };
    }

    let furnace = null;
    try {
      furnace = await bot.openFurnace(located.furnaceBlock);
      if (signal?.aborted) return { aborted: true };

      const outItem = typeof furnace.outputItem === "function" ? furnace.outputItem() : null;
      const outName = outItem ? extractCanonicalItemName(outItem) : "";
      const outCount = outItem ? Math.max(0, Math.floor(Number(outItem.count ?? 0))) : 0;
      const inItem = typeof furnace.inputItem === "function" ? furnace.inputItem() : null;
      const inName = inItem ? extractCanonicalItemName(inItem) : "";
      const inCount = inItem ? Math.max(0, Math.floor(Number(inItem.count ?? 0))) : 0;
      const fuelInfo = readFurnaceFuelState(furnace);
      const progress =
        typeof furnace.progress === "number" && Number.isFinite(furnace.progress)
          ? furnace.progress
          : null;

      if (mode === "status") {
        const fuelExhausted = inCount > 0 && fuelInfo.exhausted;
        return {
          ok: true,
          accepted: true,
          mode: "status",
          item_name: itemName || inName,
          output_item: outName || spec?.output || "",
          smelted_count: 0,
          ready_output_count: outCount,
          remaining_in_furnace: inCount,
          ...(fuelExhausted ? { fuel_exhausted: true } : {}),
          used_furnace: true,
          ...(located.stationPos ? { station_pos: located.stationPos } : {}),
          ...(located.furnacePos ? { furnace_pos: located.furnacePos } : {}),
          furnace_status: {
            input_item: inName,
            input_count: inCount,
            fuel_item: fuelInfo.fuelSlotName,
            fuel_count: fuelInfo.fuelSlotCount,
            output_item: outName,
            output_count: outCount,
            fuel_burn_remaining: fuelInfo.burnRemaining,
            progress,
          },
          summary:
            outCount > 0 || inCount > 0
              ? `熔炉状态: 成品${outName || "物品"}x${outCount}，剩余原料${inName || "物品"}x${inCount}${fuelExhausted ? "（燃料耗尽）" : ""}`
              : "熔炉目前为空",
        };
      }

      // mode === "collect"
      let collectedCount = 0;
      let collectedItem = outName || spec?.output || "";
      if (outCount > 0) {
        collectedCount = await takeFurnaceOutputCount(furnace, outCount);
      }
      const fuelExhausted = inCount > 0 && fuelInfo.exhausted;

      if (collectedCount > 0) {
        const partial = inCount > 0;
        return {
          ok: true,
          accepted: true,
          mode: "collect",
          item_name: itemName || inName,
          output_item: collectedItem,
          smelted_count: collectedCount,
          collected_count: collectedCount,
          remaining_in_furnace: inCount,
          partial,
          ...(fuelExhausted ? { fuel_exhausted: true } : {}),
          used_furnace: true,
          ...(located.stationPos ? { station_pos: located.stationPos } : {}),
          ...(located.furnacePos ? { furnace_pos: located.furnacePos } : {}),
          missing_materials: [],
          summary: partial
            ? `已从熔炉收取 ${collectedItem || "成品"} x${collectedCount}（炉内剩余原料x${inCount}）`
            : `已从熔炉收取 ${collectedItem || "成品"} x${collectedCount}`,
        };
      }

      if (inCount > 0) {
        return {
          ok: false,
          accepted: true,
          mode: "collect",
          reason: fuelExhausted ? "fuel_exhausted" : "still_smelting",
          item_name: itemName || inName,
          output_item: spec?.output || "",
          smelted_count: 0,
          collected_count: 0,
          remaining_in_furnace: inCount,
          ...(fuelExhausted ? { fuel_exhausted: true } : {}),
          used_furnace: true,
          ...(located.stationPos ? { station_pos: located.stationPos } : {}),
          ...(located.furnacePos ? { furnace_pos: located.furnacePos } : {}),
          missing_materials: fuelExhausted
            ? [{ item: preferredFuel || "coal", need: 1, have: 0, shortfall: 1 }]
            : [],
          summary: fuelExhausted
            ? `熔炉燃料已耗尽，炉内仍有 ${inName || itemName} x${inCount}`
            : `熔炉仍在烧制中，暂未产出成品（炉内剩余x${inCount}）`,
        };
      }

      return {
        ok: false,
        accepted: true,
        mode: "collect",
        reason: "furnace_empty",
        item_name: itemName,
        output_item: spec?.output || "",
        smelted_count: 0,
        collected_count: 0,
        remaining_in_furnace: 0,
        used_furnace: true,
        ...(located.stationPos ? { station_pos: located.stationPos } : {}),
        ...(located.furnacePos ? { furnace_pos: located.furnacePos } : {}),
        missing_materials: [],
        summary: "熔炉目前为空，没有可收取的成品",
      };
    } catch {
      return {
        ok: false,
        accepted: true,
        mode,
        reason: "smelt_failed",
        item_name: itemName,
        output_item: spec?.output || "",
        smelted_count: 0,
        collected_count: 0,
        ...(located.stationPos ? { station_pos: located.stationPos } : {}),
        ...(located.furnacePos ? { furnace_pos: located.furnacePos } : {}),
        summary: "打开或操作熔炉失败",
      };
    } finally {
      if (furnace && typeof furnace.close === "function") {
        try {
          furnace.close();
        } catch {
          // Ignore furnace close errors
        }
      }
    }
  }

  // Mode: "smelt"
  const countsInitial = countInventoryByName(bot);
  const haveInput = countsInitial.get(itemName) ?? 0;

  let preLocatedFurnace = null;
  let furnaceBlock = null;
  let stationPos = null;
  let furnacePos = undefined;
  let placedFurnace = false;
  let placedTable = false;
  const placedStations = [];
  const placedStationKeys = new Set();
  const recordPlacedStation = (pos) => {
    const norm = toStationPos(pos);
    if (!norm) return;
    const key = `${norm.x},${norm.y},${norm.z}`;
    if (!placedStationKeys.has(key)) {
      placedStationKeys.add(key);
      placedStations.push(norm);
    }
    if (typeof onPlacedPos === "function") {
      try {
        onPlacedPos(norm);
      } catch {
        // Ignore placed-station callback errors
      }
    }
  };

  // Before rejecting with missing_materials when inventory input is 0, check nearby furnace
  // for already-finished outputs or in-flight matching inputs left from an earlier partial run.
  if (haveInput <= 0) {
    preLocatedFurnace = await locateReachableFurnace(bot, spec.category, {
      gotoFn,
      signal,
      isUnreachableFn,
      markUnreachableFn,
    });
    if (preLocatedFurnace?.aborted || signal?.aborted) return { aborted: true };
    if (!preLocatedFurnace) {
      return {
        ok: false,
        accepted: true,
        reason: "missing_materials",
        item_name: itemName,
        output_item: spec.output,
        requested_count: requestedCount,
        smelted_count: 0,
        missing_materials: [{ item: itemName, need: requestedCount, have: 0, shortfall: requestedCount }],
        summary: `缺少待熔炼原料: ${itemName} x${requestedCount}`,
      };
    }
    furnaceBlock = preLocatedFurnace.furnaceBlock;
    stationPos = preLocatedFurnace.stationPos;
    furnacePos = preLocatedFurnace.furnacePos;
  }

  const targetCountFromInv = Math.min(requestedCount, haveInput);

  // Convert 1 spare log into planks if no direct fuel is available and no explicit fuel was requested
  let counts = countInventoryByName(bot);
  let fuel = pickBestFuel(counts, {
    preferredFuel,
    inputItemName: itemName,
    targetCount: targetCountFromInv,
  });
  if (!fuel && !preferredFuel && typeof bot.craft === "function" && typeof bot.recipesFor === "function") {
    for (const [name, qty] of counts.entries()) {
      const plankName = getPlanksForLog(name);
      if (!plankName) continue;
      const spare = name === itemName ? qty - targetCountFromInv : qty;
      if (spare <= 0) continue;
      const plankItem = bot.registry?.itemsByName?.[plankName];
      if (!plankItem) continue;
      const recipes = bot.recipesFor(plankItem.id, null, 1, null) || [];
      if (recipes.length > 0) {
        try {
          await bot.craft(recipes[0], 1, null);
          break;
        } catch {
          // Try next log species
        }
      }
    }
    counts = countInventoryByName(bot);
    fuel = pickBestFuel(counts, {
      preferredFuel,
      inputItemName: itemName,
      targetCount: targetCountFromInv,
    });
  }

  if (signal?.aborted) return { aborted: true };

  // Locate existing reachable furnace within 16 blocks or craft/place one safely within 2 blocks
  if (!furnaceBlock) {
    const located = await locateReachableFurnace(bot, spec.category, {
      gotoFn,
      signal,
      isUnreachableFn,
      markUnreachableFn,
    });
    if (located?.aborted || signal?.aborted) return { aborted: true };
    if (located) {
      furnaceBlock = located.furnaceBlock;
      stationPos = located.stationPos;
      furnacePos = located.furnacePos;
    }
  }

  // If no fuel in inventory AND no existing furnace (where fuel or finished output might already exist),
  // fail fast with missing_materials before crafting/placing a brand new furnace.
  if (!fuel && !furnaceBlock) {
    const missingFuel = preferredFuel || "coal";
    return {
      ok: false,
      accepted: true,
      reason: "missing_materials",
      item_name: itemName,
      output_item: spec.output,
      requested_count: requestedCount,
      smelted_count: 0,
      missing_materials: [{ item: missingFuel, need: 1, have: 0, shortfall: 1 }],
      summary: `缺少熔炉燃料: ${missingFuel} x1`,
    };
  }

  if (!furnaceBlock) {
    let curCounts = countInventoryByName(bot);
    if ((curCounts.get("furnace") ?? 0) === 0) {
      const craftRes = await executeCraftAction(
        bot,
        { item_name: "furnace", count: 1 },
        {
          gotoFn,
          autoEquip: false,
          signal,
          isUnreachableFn,
          markUnreachableFn,
          placeVerifyTimeoutMs,
          placeVerifyPollMs,
          onPlacedPos: recordPlacedStation,
        },
      );
      if (craftRes?.placed_table) {
        placedTable = true;
        if (craftRes.station_pos) recordPlacedStation(craftRes.station_pos);
      }
      if (craftRes?.aborted || signal?.aborted) return { aborted: true };
      curCounts = countInventoryByName(bot);
      if ((curCounts.get("furnace") ?? 0) === 0) {
        const dim = normalizeDimension(bot?.game?.dimension || "");
        const botY = Number(bot?.entity?.position?.y);
        const preferredStone =
          dim === "the_nether"
            ? "blackstone"
            : dim !== "the_end" && Number.isFinite(botY) && botY < 0
              ? "cobbled_deepslate"
              : "cobblestone";
        const havePreferredStone = curCounts.get(preferredStone) ?? 0;
        const missing =
          Array.isArray(craftRes?.missing_materials) && craftRes.missing_materials.length > 0
            ? craftRes.missing_materials
            : havePreferredStone < 8
              ? [{ item: preferredStone, need: 8, have: havePreferredStone, shortfall: 8 - havePreferredStone }]
              : [{ item: "furnace", need: 1, have: 0, shortfall: 1 }];
        return {
          ok: false,
          accepted: true,
          reason: "no_furnace",
          item_name: itemName,
          output_item: spec.output,
          requested_count: requestedCount,
          smelted_count: 0,
          ...(placedTable ? { placed_table: true } : {}),
          ...(placedStations.length > 0 ? { placed_stations: placedStations.slice() } : {}),
          missing_materials: missing,
          summary: "附近16格内无熔炉且材料不足以制作熔炉",
        };
      }
    }

    const placed = await placeFurnaceSafely(bot, {
      signal,
      verifyTimeoutMs: placeVerifyTimeoutMs,
      verifyPollMs: placeVerifyPollMs,
    });
    if (!placed.ok) {
      if (placed.reason === "mc_goal_cancelled" || signal?.aborted) {
        return { aborted: true };
      }
      return {
        ok: false,
        accepted: true,
        reason: placed.reason,
        item_name: itemName,
        output_item: spec.output,
        requested_count: requestedCount,
        smelted_count: 0,
        ...(placedTable ? { placed_table: true } : {}),
        ...(placedStations.length > 0 ? { placed_stations: placedStations.slice() } : {}),
        missing_materials: [],
        summary: "周围2格内未找到安全实心地面放置熔炉",
      };
    }
    furnaceBlock = placed.furnaceBlock;
    stationPos = placed.station_pos || toStationPos(placed.furnaceBlock?.position);
    furnacePos = toPosArray(stationPos);
    placedFurnace = true;
    if (stationPos) {
      recordPlacedStation(stationPos);
    }
  }

  const inputTypeId = haveInput > 0 ? resolveItemTypeId(bot, itemName) : null;
  let fuelTypeId = fuel ? resolveItemTypeId(bot, fuel.fuelName) : null;
  if (haveInput > 0 && inputTypeId === null) {
    return {
      ok: false,
      accepted: true,
      reason: "smelt_failed",
      item_name: itemName,
      output_item: spec.output,
      requested_count: requestedCount,
      smelted_count: 0,
      ...(stationPos ? { station_pos: stationPos } : {}),
      ...(furnacePos ? { furnace_pos: furnacePos } : {}),
      ...(placedFurnace ? { placed_furnace: true } : {}),
      missing_materials: [],
      summary: `无法解析熔炼物品ID: ${itemName}`,
    };
  }

  let smeltedCount = 0;
  let remainingInFurnace = 0;
  let usedFuelName = fuel?.fuelName || "";
  let fuelExhausted = false;
  let furnace = null;
  let missingInvMaterialAbort = false;
  let missingFuelAbort = false;

  try {
    furnace = await bot.openFurnace(furnaceBlock);
    if (signal?.aborted) return { aborted: true };

    // Collect any pre-existing output before loading new items — never discard matching outputs!
    const existingOut = typeof furnace.outputItem === "function" ? furnace.outputItem() : null;
    const existingOutCount = existingOut ? Math.max(0, Math.floor(Number(existingOut.count ?? 0))) : 0;
    const existingOutName = existingOut ? extractCanonicalItemName(existingOut) : "";
    if (existingOutCount > 0 && typeof furnace.takeOutput === "function") {
      try {
        const takenCnt = await takeFurnaceOutputCount(furnace, existingOutCount);
        if (!existingOutName || existingOutName === spec.output) {
          smeltedCount += takenCnt;
        }
      } catch {
        // Ignore stale output collection errors
      }
    }

    // Inspect pre-existing input only when reusing an existing furnace (avoid ticking fresh mock)
    let existingInCount = 0;
    let existingInMatches = false;
    if (!placedFurnace) {
      const existingIn = typeof furnace.inputItem === "function" ? furnace.inputItem() : null;
      const existingInName = existingIn ? extractCanonicalItemName(existingIn) : "";
      const rawInCnt = existingIn ? Math.max(0, Math.floor(Number(existingIn.count ?? 0))) : 0;
      if (rawInCnt > 0 && (!existingInName || existingInName === itemName)) {
        existingInCount = rawInCnt;
        existingInMatches = true;
      }
    }
    remainingInFurnace = existingInCount;

    // If inventory had 0 input AND furnace had neither finished output nor matching in-flight input
    if (haveInput <= 0 && smeltedCount <= 0 && !existingInMatches) {
      missingInvMaterialAbort = true;
    } else if (smeltedCount < requestedCount) {
      const stillNeeded = requestedCount - smeltedCount;
      const toLoadInput = haveInput > 0 ? Math.min(haveInput, Math.max(0, stillNeeded - existingInCount)) : 0;
      const totalToSmelt = Math.min(requestedCount, smeltedCount + existingInCount + toLoadInput);

      const preFuelInfo = readFurnaceFuelState(furnace);
      const furnaceAlreadyHasFuel =
        (preFuelInfo.hasBurn && preFuelInfo.burnRemaining > 0) || preFuelInfo.fuelSlotCount > 0;

      if (!fuel && !furnaceAlreadyHasFuel && (toLoadInput > 0 || existingInCount > 0)) {
        if (smeltedCount === 0 && haveInput > 0) {
          missingFuelAbort = true;
        } else if (existingInCount > 0) {
          fuelExhausted = true;
        }
      } else if (toLoadInput > 0 || existingInCount > 0) {
        let pollsSincePutFuel = 0;
        if (fuel && fuelTypeId !== null && typeof furnace.putFuel === "function") {
          const itemsNeedingFuel = Math.max(1, existingInCount + toLoadInput);
          const fuelNeeded = Math.min(fuel.have, Math.max(1, Math.ceil(itemsNeedingFuel / fuel.capacity)));
          if (!furnaceAlreadyHasFuel || toLoadInput > 0) {
            await furnace.putFuel(fuelTypeId, null, fuelNeeded);
            usedFuelName = fuel.fuelName;
            pollsSincePutFuel = 0;
          }
        }
        if (toLoadInput > 0 && inputTypeId !== null && typeof furnace.putInput === "function") {
          await furnace.putInput(inputTypeId, null, toLoadInput);
          remainingInFurnace = existingInCount + toLoadInput;
        }

        const deadlineAt = Date.now() + Math.max(200, maxSmeltWaitMs);
        while (smeltedCount < totalToSmelt && !signal?.aborted && Date.now() < deadlineAt) {
          const outItem = typeof furnace.outputItem === "function" ? furnace.outputItem() : null;
          const outCount = Number(outItem?.count ?? 0);
          const inItem = typeof furnace.inputItem === "function" ? furnace.inputItem() : null;
          const inCount = Number(inItem?.count ?? 0);
          remainingInFurnace = Math.max(0, Math.floor(Number.isFinite(inCount) ? inCount : 0));

          if (outCount > 0 && (outCount + smeltedCount >= totalToSmelt || inCount <= 0)) {
            smeltedCount += await takeFurnaceOutputCount(furnace, outCount);
            if (smeltedCount >= totalToSmelt || inCount <= 0) break;
          }

          // Detect fuel exhaustion while input remains: try topping up from inventory or exit cleanly
          if (remainingInFurnace > 0) {
            const liveFuel = readFurnaceFuelState(furnace);
            if (liveFuel.exhausted && pollsSincePutFuel >= 1) {
              const curInv = countInventoryByName(bot);
              const topUp = pickBestFuel(curInv, {
                preferredFuel,
                inputItemName: itemName,
                targetCount: 0,
              });
              const topUpId = topUp ? resolveItemTypeId(bot, topUp.fuelName) : null;
              if (topUp && topUpId !== null && typeof furnace.putFuel === "function") {
                const topUpQty = Math.min(
                  topUp.have,
                  Math.max(1, Math.ceil(remainingInFurnace / topUp.capacity)),
                );
                await furnace.putFuel(topUpId, null, topUpQty);
                usedFuelName = topUp.fuelName;
                pollsSincePutFuel = 0;
              } else {
                fuelExhausted = true;
                break;
              }
            }
          }

          pollsSincePutFuel += 1;
          const waited = await sleepAbortable(pollIntervalMs, signal);
          if (!waited) break;
        }

        // Drain any ready output immediately on completion, partial timeout, fuel exhaustion, or abort
        const finalOut = typeof furnace.outputItem === "function" ? furnace.outputItem() : null;
        const finalOutCount = Number(finalOut?.count ?? 0);
        if (finalOutCount > 0 && typeof furnace.takeOutput === "function") {
          try {
            smeltedCount += await takeFurnaceOutputCount(furnace, finalOutCount);
          } catch {
            // Ignore best-effort drain errors
          }
        }
      }
    }
  } catch {
    if (smeltedCount === 0) {
      return {
        ok: false,
        accepted: true,
        reason: "smelt_failed",
        item_name: itemName,
        output_item: spec.output,
        requested_count: requestedCount,
        smelted_count: 0,
        remaining_in_furnace: remainingInFurnace,
        ...(placedFurnace ? { placed_furnace: true } : {}),
        ...(stationPos ? { station_pos: stationPos } : {}),
        ...(furnacePos ? { furnace_pos: furnacePos } : {}),
        missing_materials: [],
        summary: `熔炼${itemName}失败`,
      };
    }
  } finally {
    if (furnace && typeof furnace.close === "function") {
      try {
        furnace.close();
      } catch {
        // Ignore furnace close errors
      }
    }
  }

  const stationMeta = {
    ...(placedTable ? { placed_table: true } : {}),
    ...(placedFurnace ? { placed_furnace: true } : {}),
    ...(placedStations.length > 0 ? { placed_stations: placedStations.slice() } : {}),
    ...(stationPos ? { station_pos: stationPos } : {}),
    ...(furnacePos ? { furnace_pos: furnacePos } : {}),
  };

  if (missingInvMaterialAbort) {
    return {
      ok: false,
      accepted: true,
      reason: "missing_materials",
      item_name: itemName,
      output_item: spec.output,
      requested_count: requestedCount,
      smelted_count: 0,
      remaining_in_furnace: 0,
      ...stationMeta,
      missing_materials: [{ item: itemName, need: requestedCount, have: 0, shortfall: requestedCount }],
      summary: `缺少待熔炼原料: ${itemName} x${requestedCount}`,
    };
  }

  if (missingFuelAbort) {
    const missingFuel = preferredFuel || "coal";
    return {
      ok: false,
      accepted: true,
      reason: "missing_materials",
      item_name: itemName,
      output_item: spec.output,
      requested_count: requestedCount,
      smelted_count: 0,
      remaining_in_furnace: remainingInFurnace,
      ...stationMeta,
      missing_materials: [{ item: missingFuel, need: 1, have: 0, shortfall: 1 }],
      summary: `缺少熔炉燃料: ${missingFuel} x1`,
    };
  }

  if (smeltedCount <= 0) {
    if (signal?.aborted) return { aborted: true };
    if (fuelExhausted) {
      return {
        ok: false,
        accepted: true,
        reason: "fuel_exhausted",
        item_name: itemName,
        output_item: spec.output,
        requested_count: requestedCount,
        smelted_count: 0,
        remaining_in_furnace: remainingInFurnace,
        fuel_exhausted: true,
        used_fuel: usedFuelName,
        used_furnace: true,
        ...stationMeta,
        missing_materials: [{ item: preferredFuel || "coal", need: 1, have: 0, shortfall: 1 }],
        summary: `熔炉燃料耗尽，炉内仍有 ${itemName} x${remainingInFurnace}`,
      };
    }
    return {
      ok: false,
      accepted: true,
      reason: "smelt_timeout",
      item_name: itemName,
      output_item: spec.output,
      requested_count: requestedCount,
      smelted_count: 0,
      remaining_in_furnace: remainingInFurnace,
      used_fuel: usedFuelName,
      used_furnace: true,
      ...stationMeta,
      missing_materials: [],
      summary:
        remainingInFurnace > 0
          ? `熔炼${itemName}等待超时，炉内仍有x${remainingInFurnace}在烧制，稍后可用collect收取`
          : `熔炼${itemName}等待超时，暂未产出${spec.output}`,
    };
  }

  const partial = smeltedCount < requestedCount || remainingInFurnace > 0;
  const fuelTag = usedFuelName ? `（燃料:${usedFuelName}）` : "";
  const remTag = remainingInFurnace > 0 ? `，炉内剩余x${remainingInFurnace}` : "";
  const summary = partial
    ? `已部分熔炼出 ${spec.output} x${smeltedCount}/${requestedCount}${fuelTag}${remTag}`
    : `已熔炼出 ${spec.output} x${smeltedCount}${fuelTag}`;

  return {
    ok: true,
    accepted: true,
    item_name: itemName,
    output_item: spec.output,
    requested_count: requestedCount,
    smelted_count: smeltedCount,
    remaining_in_furnace: remainingInFurnace,
    partial,
    ...(fuelExhausted ? { fuel_exhausted: true, reason: "fuel_exhausted" } : {}),
    used_fuel: usedFuelName,
    used_furnace: true,
    ...stationMeta,
    missing_materials: [],
    summary,
  };
}
