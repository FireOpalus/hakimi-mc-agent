import vec3 from "vec3";
import { normalizeCanonicalItemId } from "./protocol.mjs";
import {
  collectInventorySnapshot,
  extractCanonicalItemName,
  getArmorInfo,
  getInventoryItems,
  getWeaponScore,
  isPriorityInventoryItem,
} from "./survival_inventory.mjs";
import { isSafeFoodItem } from "./survival_food.mjs";
import { TORCH_AIR_BLOCKS } from "./survival_torch_water.mjs";

export const AUTO_DROP_JUNK_COOLDOWN_MS = 45_000;
export const MIN_DROP_JUNK_MAX_STACKS = 1;
export const MAX_DROP_JUNK_MAX_STACKS = 12;
export const DEFAULT_DROP_JUNK_MAX_STACKS = 6;

const PROTECTED_DROP_JUNK_EXACT = new Set([
  "turtle_helmet",
  "elytra",
  "totem_of_undying",
  "spyglass",
  "lead",
  "name_tag",
  "saddle",
  "flint",
  "bone",
  "bone_meal",
  "feather",
  "gunpowder",
  "ender_pearl",
  "ender_eye",
  "eye_of_ender",
  "blaze_rod",
  "blaze_powder",
  "glowstone_dust",
  "quartz",
  "amethyst_shard",
  "raw_copper",
  "copper_ingot",
  "book",
  "paper",
  "sugar_cane",
  "hay_block",
  "tipped_arrow",
  "trapped_chest",
  "ender_chest",
  "shulker_box",
  "anvil",
  "chipped_anvil",
  "damaged_anvil",
  "enchanting_table",
  "brewing_stand",
  "ladder",
  "bamboo_block",
  "stripped_bamboo_block",
]);

export const JUNK_DROP_KEEP_ZERO = new Set([
  "leaf_litter",
  "rotten_flesh",
  "poisonous_potato",
  "spider_eye",
  "pufferfish",
  "dead_bush",
  "short_grass",
  "grass",
  "tall_grass",
  "short_dry_grass",
  "tall_dry_grass",
  "fern",
  "large_fern",
  "bush",
  "vine",
  "glow_lichen",
  "lily_pad",
  "seagrass",
  "kelp",
  "pitcher_pod",
  "dandelion",
  "poppy",
  "blue_orchid",
  "allium",
  "azure_bluet",
  "red_tulip",
  "orange_tulip",
  "white_tulip",
  "pink_tulip",
  "oxeye_daisy",
  "cornflower",
  "lily_of_the_valley",
  "sunflower",
  "lilac",
  "rose_bush",
  "peony",
  "pink_petals",
  "wildflowers",
  "cactus_flower",
  "brown_mushroom",
  "red_mushroom",
  "moss_carpet",
  "snowball",
]);

export const JUNK_DROP_FILLER_STONE = new Set([
  "granite",
  "diorite",
  "andesite",
  "tuff",
  "gravel",
  "cobbled_deepslate",
  "deepslate",
  "calcite",
  "dripstone_block",
  "netherrack",
  "basalt",
  "blackstone",
  "coarse_dirt",
  "rooted_dirt",
  "mud",
  "podzol",
]);

const SHELTER_USABLE_FILLERS = new Set([
  "granite",
  "diorite",
  "andesite",
  "tuff",
  "cobbled_deepslate",
  "netherrack",
  "coarse_dirt",
  "rooted_dirt",
  "mud",
]);

export const JUNK_DROP_SAPLING_KEEP = 8;

export const JUNK_DROP_QUOTAS = Object.freeze({
  dirt: 64,
  cobblestone: 128,
  sand: 32,
  red_sand: 32,
  wheat_seeds: 16,
  beetroot_seeds: 16,
  pumpkin_seeds: 16,
  melon_seeds: 16,
  torchflower_seeds: 16,
});

export function isProtectedFromDropJunk(name, item = null, bot = null) {
  const clean = normalizeCanonicalItemId(name);
  if (!clean) return true;
  // Quota-managed items (e.g. wheat_seeds: keep 16) are protected up to their quota
  // by getJunkRule rather than unconditionally blocking excess trimming.
  if (Object.hasOwn(JUNK_DROP_QUOTAS, clean)) {
    return false;
  }
  if (
    isPriorityInventoryItem(clean) ||
    PROTECTED_DROP_JUNK_EXACT.has(clean) ||
    (item && isSafeFoodItem(item, bot))
  ) {
    return true;
  }
  return (
    clean.endsWith("_wood") ||
    clean.endsWith("_stem") ||
    clean.endsWith("_hyphae") ||
    clean.endsWith("_ore") ||
    clean.endsWith("_ingot") ||
    clean.endsWith("_nugget") ||
    clean.endsWith("_boat") ||
    clean.endsWith("_raft") ||
    clean.endsWith("_door") ||
    clean.endsWith("_shulker_box") ||
    clean.endsWith("_helmet") ||
    clean.endsWith("_chestplate") ||
    clean.endsWith("_leggings") ||
    clean.endsWith("_boots") ||
    clean.endsWith("_pickaxe") ||
    clean.endsWith("_axe") ||
    clean.endsWith("_shovel") ||
    clean.endsWith("_sword") ||
    clean.endsWith("_hoe") ||
    clean.endsWith("_bed") ||
    clean.endsWith("_wool") ||
    clean.endsWith("_log") ||
    clean.endsWith("_planks")
  );
}

function getJunkRule(name, { preserveFillerName = "" } = {}) {
  if (
    JUNK_DROP_KEEP_ZERO.has(name) ||
    name.endsWith("_leaves") ||
    name.endsWith("_button") ||
    name.endsWith("_pressure_plate")
  ) {
    return { tier: 1, keep: 0 };
  }
  if (JUNK_DROP_FILLER_STONE.has(name)) {
    return { tier: 2, keep: preserveFillerName && name === preserveFillerName ? 16 : 0 };
  }
  if (name.endsWith("_sapling")) {
    return { tier: 3, keep: JUNK_DROP_SAPLING_KEEP };
  }
  if (Object.hasOwn(JUNK_DROP_QUOTAS, name)) {
    return { tier: 3, keep: JUNK_DROP_QUOTAS[name] };
  }
  return null;
}

export function parseDropJunkParams(params) {
  const rawMax = params?.max_stacks;
  if (rawMax === undefined || rawMax === null) {
    return { maxStacks: DEFAULT_DROP_JUNK_MAX_STACKS };
  }
  if (
    typeof rawMax !== "number" ||
    !Number.isInteger(rawMax) ||
    rawMax < MIN_DROP_JUNK_MAX_STACKS ||
    rawMax > MAX_DROP_JUNK_MAX_STACKS
  ) {
    return { error: "invalid_max_stacks" };
  }
  return { maxStacks: rawMax };
}

/**
 * Compute an ordered, safe plan of junk stacks to toss (never touching protected
 * tools/weapons/armor/food/wood/wool/ores/ingots/beds/stations/shields/buckets/arrows).
 */
export function selectDropJunkPlan(bot, { maxStacks = DEFAULT_DROP_JUNK_MAX_STACKS } = {}) {
  const items = getInventoryItems(bot);
  if (items.length === 0) return [];

  const totals = new Map();
  const stacksByName = new Map();
  for (const item of items) {
    const name = extractCanonicalItemName(item);
    if (!name) continue;
    const count = Math.floor(Number(item.count ?? 1));
    if (!Number.isFinite(count) || count <= 0) continue;
    totals.set(name, (totals.get(name) ?? 0) + count);
    let list = stacksByName.get(name);
    if (!list) {
      list = [];
      stacksByName.set(name, list);
    }
    list.push({ item, name, count });
  }

  // If the bot carries almost no dirt/cobblestone, preserve up to 16 of one shelter-usable
  // filler block so emergency night shelters never run out of cap blocks.
  const dirtAndCobble = (totals.get("dirt") ?? 0) + (totals.get("cobblestone") ?? 0);
  let preserveFillerName = "";
  if (dirtAndCobble < 16) {
    let bestCnt = 0;
    for (const [name, cnt] of totals.entries()) {
      if (SHELTER_USABLE_FILLERS.has(name) && cnt > bestCnt) {
        bestCnt = cnt;
        preserveFillerName = name;
      }
    }
  }

  const groupPlans = [];
  for (const [name, stacks] of stacksByName.entries()) {
    const firstItem = stacks[0]?.item ?? null;
    if (isProtectedFromDropJunk(name, firstItem, bot)) continue;
    const rule = getJunkRule(name, { preserveFillerName });
    if (!rule) continue;
    const total = totals.get(name) ?? 0;
    let excess = total - rule.keep;
    if (excess <= 0) continue;

    // Toss smaller partial stacks first so freeing an entire inventory slot takes priority.
    const orderedStacks = [...stacks].sort((a, b) => a.count - b.count);
    const entries = [];
    for (const st of orderedStacks) {
      if (excess <= 0) break;
      const qty = Math.min(st.count, excess);
      if (qty > 0) {
        entries.push({ item: st.item, name, count: qty, tier: rule.tier });
        excess -= qty;
      }
    }
    if (entries.length > 0) {
      groupPlans.push({ tier: rule.tier, totalExcess: total - rule.keep, name, entries });
    }
  }

  groupPlans.sort(
    (a, b) => a.tier - b.tier || b.totalExcess - a.totalExcess || a.name.localeCompare(b.name),
  );

  const boundedMax = Math.max(1, Math.min(MAX_DROP_JUNK_MAX_STACKS, Math.floor(maxStacks)));
  const plan = [];
  for (const grp of groupPlans) {
    for (const entry of grp.entries) {
      if (plan.length >= boundedMax) break;
      plan.push(entry);
    }
    if (plan.length >= boundedMax) break;
  }
  return plan;
}

export function sleepDropAbortable(ms, signal) {
  if (signal?.aborted || ms <= 0) return Promise.resolve(!signal?.aborted);
  return new Promise((resolve) => {
    let done = false;
    const finish = (completed) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (signal && onAbort) {
        try {
          signal.removeEventListener("abort", onAbort);
        } catch {
          // Ignore listener removal errors
        }
      }
      resolve(completed);
    };
    const onAbort = () => finish(false);
    const timer = setTimeout(() => finish(true), ms);
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

function normalizeAngleDelta(a, b) {
  let diff = (a - b) % (Math.PI * 2);
  if (diff > Math.PI) diff -= Math.PI * 2;
  if (diff < -Math.PI) diff += Math.PI * 2;
  return Math.abs(diff);
}

const CAMP_STATION_BLOCKS = new Set([
  "chest",
  "trapped_chest",
  "barrel",
  "furnace",
  "blast_furnace",
  "smoker",
  "crafting_table",
  "anvil",
  "chipped_anvil",
  "damaged_anvil",
  "enchanting_table",
  "brewing_stand",
  "smithing_table",
]);

function isCampStationBlockName(name) {
  const clean = normalizeCanonicalItemId(name);
  if (!clean) return false;
  return CAMP_STATION_BLOCKS.has(clean) || clean.endsWith("_bed");
}

function measureTossRayClearance(bot, origin, yaw) {
  if (!origin || typeof bot?.blockAt !== "function") return 4;
  const footY = Math.floor(origin.y ?? 0);
  let clearSteps = 0;
  // A +0.30 rad toss also hits low ceilings and the inside edge of
  // diagonal corners. Sample along the ray rather than just its end.
  for (let d = 0.5; d <= 4; d += 0.5) {
    const bx = Math.floor((origin.x ?? 0) - Math.sin(yaw) * d);
    const bz = Math.floor((origin.z ?? 0) - Math.cos(yaw) * d);
    for (const dy of [1, 2]) {
      const blk = bot.blockAt(vec3(bx, footY + dy, bz));
      if (!blk || (blk.boundingBox !== "empty" && !TORCH_AIR_BLOCKS.has(blk.name)) ||
          ["water", "flowing_water", "bubble_column"].includes(blk.name)) return clearSteps;
    }
    clearSteps = d;
  }
  return clearSteps;
}

export function chooseSafeTossYaw(bot) {
  const origin = bot?.entity?.position;
  const curYaw = Number.isFinite(bot?.entity?.yaw) ? bot.entity.yaw : 0;
  const candidates = [
    curYaw + Math.PI,
    curYaw + Math.PI * 0.75,
    curYaw - Math.PI * 0.75,
    curYaw + Math.PI * 0.5,
    curYaw - Math.PI * 0.5,
    curYaw + Math.PI * 0.25,
    curYaw - Math.PI * 0.25,
    curYaw,
  ];
  if (!origin) return candidates[0];

  const hardAvoidYaws = [];
  if (bot?.entities) {
    for (const ent of Object.values(bot.entities)) {
      if (!ent || ent === bot.entity || !ent.position) continue;
      const isPlayer = ent.type === "player" || Boolean(ent.username);
      const isEnderman = normalizeCanonicalItemId(ent.name) === "enderman";
      if (!isPlayer && !isEnderman) continue;
      const dx = (ent.position.x ?? 0) - (origin.x ?? 0);
      const dz = (ent.position.z ?? 0) - (origin.z ?? 0);
      const dist = Math.hypot(dx, dz);
      if (dist > 0.2 && dist <= (isEnderman ? 32 : 12)) {
        hardAvoidYaws.push(Math.atan2(-dx, -dz));
      }
    }
  }

  const stationYaws = [];
  if (typeof bot?.findBlocks === "function") {
    try {
      const found =
        bot.findBlocks({
          matching: (b) => Boolean(b && isCampStationBlockName(b.name)),
          point: origin,
          maxDistance: 10,
          count: 12,
        }) || [];
      for (const pt of found) {
        const dx = (pt.x ?? 0) + 0.5 - (origin.x ?? 0);
        const dz = (pt.z ?? 0) + 0.5 - (origin.z ?? 0);
        if (Math.hypot(dx, dz) > 0.3) {
          stationYaws.push(Math.atan2(-dx, -dz));
        }
      }
    } catch {
      // Ignore findBlocks errors on lightweight mocks
    }
  }

  let bestYaw = candidates[0];
  let bestScore = -Infinity;
  for (let idx = 0; idx < candidates.length; idx += 1) {
    const cand = candidates[idx];
    let hardMinSep = Math.PI;
    for (const ay of hardAvoidYaws) {
      hardMinSep = Math.min(hardMinSep, normalizeAngleDelta(cand, ay));
    }
    let stationMinSep = Math.PI;
    for (const sy of stationYaws) {
      stationMinSep = Math.min(stationMinSep, normalizeAngleDelta(cand, sy));
    }
    const clearance = measureTossRayClearance(bot, origin, cand);
    if (clearance < 3) continue;

    // Strictly avoid players/endermen first, then prefer open clearance and directions
    // away from camp chests/furnaces/beds so tossed junk isn't walked over right away.
    let score = 0;
    if (hardAvoidYaws.length > 0) {
      score += hardMinSep >= 0.65 ? 100 : hardMinSep * 80;
    }
    if (stationYaws.length > 0) {
      score += Math.min(stationMinSep, Math.PI * 0.75) * 14;
    }
    score += clearance * 6;
    // Small tie-breaker favoring backward tosses (index 0) over forward tosses.
    score -= idx * 0.25;

    if (score > bestScore) {
      bestScore = score;
      bestYaw = cand;
    }
  }
  return bestScore === -Infinity ? null : bestYaw;
}

const lastDrop = new WeakMap();

function recentlyRecovered(bot, counts, nowMs = Date.now()) {
  const last = lastDrop.get(bot);
  const p = bot.entity?.position;
  if (!last || !p || Math.hypot(p.x - last.x, p.y - last.y, p.z - last.z) >= 6) return false;
  const elapsed = nowMs - last.at;
  if (elapsed < 0 || elapsed > (last.failed ? 300_000 : 20_000)) return false;
  return last.failed || (last.items.length > 0 &&
    last.items.every(([name, before]) => (counts[name] || 0) >= before));
}

/**
 * Safely discard excess low-value junk stacks by looking away slightly upward so
 * tossed items arc clear of immediate re-pickup, and return structured telemetry.
 */
export async function executeDropJunkAction(
  bot,
  params = {},
  {
    signal = null,
    inShelter = false,
    isCramped = false,
    targetFreeSlots = null,
    tossDelayMs = 50,
    settleMs = 2400,
    nowFn = Date.now,
  } = {},
) {
  const parsed = parseDropJunkParams(params);
  if (parsed.error) {
    return {
      ok: false,
      accepted: false,
      reason: parsed.error,
      tossed_count: 0,
      tossed_items: [],
      free_slots: collectInventorySnapshot(bot).free_slots,
      summary: "清理杂物参数无效",
    };
  }
  if (!bot || !bot.inventory) {
    return {
      ok: false,
      accepted: true,
      reason: "bot_not_ready",
      tossed_count: 0,
      tossed_items: [],
      free_slots: null,
      summary: "角色尚未就绪",
    };
  }
  const initial = collectInventorySnapshot(bot);
  const initialFree = initial.free_slots;
  if (inShelter || isCramped) {
    return {
      ok: false,
      accepted: true,
      reason: "in_shelter",
      tossed_count: 0,
      tossed_items: [],
      free_slots: initialFree,
      summary: "当前在封闭掩体内，暂不丢弃物品以免弹回背包",
    };
  }
  if (typeof bot.toss !== "function" && typeof bot.tossStack !== "function") {
    return {
      ok: false,
      accepted: true,
      reason: "toss_unavailable",
      tossed_count: 0,
      tossed_items: [],
      free_slots: initialFree,
      summary: "当前连接不支持丢弃物品",
    };
  }

  const plan = selectDropJunkPlan(bot, { maxStacks: parsed.maxStacks });
  if (plan.length === 0) {
    return {
      ok: false,
      accepted: true,
      reason: "no_junk_to_drop",
      tossed_count: 0,
      tossed_items: [],
      free_slots: initialFree,
      summary: "背包里没有可安全清理的多余杂物",
    };
  }

  // Look away from players, endermen, walls, and camp stations with a gentle upward
  // pitch (+0.30 rad) so tossed items arc ~4-5 blocks clear instead of landing underfoot
  // or along the camp walkway.
  const skipToss = reason => ({
    ok: false, accepted: true, reason,
    tossed_count: 0, tossed_items: [], free_slots: initialFree,
    summary: "附近没有可靠的丢弃位置，先换地点或存箱",
  });
  const awayYaw = chooseSafeTossYaw(bot);
  if (awayYaw === null) return skipToss("no_clear_toss");
  if (recentlyRecovered(bot, initial.inventory_counts || {}, nowFn())) return skipToss("junk_recollected");
  const tossPitch = 0.30;
  if (typeof bot.look === "function") {
    try {
      await bot.look(awayYaw, tossPitch, true);
      // Forced look only changes local angles until the next physics update.
      // Sending a toss earlier lets the first stack fly in the old direction.
      if (bot._client && bot.waitForTicks) await bot.waitForTicks(1);
    } catch {
      return skipToss("no_clear_toss");
    }
  } else if (typeof bot.lookAt === "function" && bot.entity?.position) {
    const origin = bot.entity.position;
    const lookTarget = vec3(
      (origin.x ?? 0) - Math.sin(awayYaw) * 4,
      (origin.y ?? 0) + 1.62 + Math.sin(tossPitch) * 4,
      (origin.z ?? 0) - Math.cos(awayYaw) * 4,
    );
    try {
      await bot.lookAt(lookTarget, true);
    } catch {
      return skipToss("no_clear_toss");
    }
  }

  const tossedByName = new Map();
  let tossedTotal = 0;
  let tossFailed = false;

  for (let i = 0; i < plan.length; i += 1) {
    if (signal?.aborted) break;
    if (bot.currentWindow || (bot._client && (!Number.isFinite(bot.entity?.yaw) ||
        normalizeAngleDelta(bot.entity.yaw, awayYaw) > 0.05 ||
        measureTossRayClearance(bot, bot.entity.position, bot.entity.yaw) < 3))) {
      if (!tossedTotal) return skipToss("no_clear_toss");
      break;
    }
    if (i > 0 && typeof targetFreeSlots === "number" && Number.isFinite(targetFreeSlots)) {
      const curFree = collectInventorySnapshot(bot).free_slots;
      if (curFree !== null && curFree >= targetFreeSlots) {
        break;
      }
    }
    const entry = plan[i];
    // Paper may resynchronise the inventory between tosses. An old slot
    // number must never authorize dropping whatever now occupies that slot.
    if (Number.isInteger(entry.item?.slot) && Array.isArray(bot.inventory.slots)) {
      const live = bot.inventory.slots[entry.item.slot];
      if (extractCanonicalItemName(live) !== entry.name || live.count !== entry.item.count ||
          live.count < entry.count) {
        tossFailed = true;
        break;
      }
    }
    const itemType =
      entry.item?.type ?? entry.item?.id ?? bot.registry?.itemsByName?.[entry.name]?.id;
    const stackCount = Math.floor(Number(entry.item?.count ?? entry.count));
    const isFullStack = entry.count === stackCount;
    const hasSlotTossStack =
      typeof bot.tossStack === "function" &&
      typeof entry.item?.slot === "number" &&
      Number.isInteger(entry.item.slot);
    try {
      if (isFullStack && hasSlotTossStack) {
        await bot.tossStack(entry.item);
      } else if (typeof bot.toss === "function" && itemType !== undefined && itemType !== null) {
        await bot.toss(itemType, entry.item?.metadata ?? null, entry.count);
      } else if (isFullStack && typeof bot.tossStack === "function") {
        await bot.tossStack(entry.item);
      } else {
        tossFailed = true;
        continue;
      }
      tossedTotal += entry.count;
      tossedByName.set(entry.name, (tossedByName.get(entry.name) ?? 0) + entry.count);
      if (i + 1 < plan.length && tossDelayMs > 0) {
        const okWait = await sleepDropAbortable(tossDelayMs, signal);
        if (!okWait) break;
      }
    } catch {
      tossFailed = true;
    }
  }

  // Wait through the server's pickup delay. A successful toss packet
  // alone says nothing about how much space the bot actually gained.
  if (tossedTotal && !await sleepDropAbortable(settleMs, signal)) {
    return { ok: false, accepted: true, reason: "mc_goal_cancelled", tossed_count: 0,
      tossed_items: [], free_slots: collectInventorySnapshot(bot).free_slots };
  }
  const after = collectInventorySnapshot(bot);
  const finalFree = after.free_slots;
  if (tossedTotal > 0) {
    const items = [];
    tossedTotal = 0;
    for (const [name, attempted] of tossedByName) {
      const before = initial.inventory_counts?.[name] ?? 0;
      const remaining = after.inventory_counts ? after.inventory_counts[name] || 0 : before;
      const net = Math.min(attempted, Math.max(0, before - remaining));
      items.push([name, before]);
      if (net) tossedByName.set(name, net);
      else tossedByName.delete(name);
      tossedTotal += net;
    }
    const p = bot.entity?.position;
    if (p) lastDrop.set(bot, { x: p.x, y: p.y, z: p.z, at: nowFn(), items, failed: !tossedTotal });
    if (!tossedTotal) {
      return { ok: false, accepted: true, reason: "junk_recollected", tossed_count: 0,
        tossed_items: [], free_slots: finalFree, summary: "丢弃后背包数量没有减少，需换地点或存箱" };
    }
  }
  const tossedItems = Array.from(tossedByName.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([name, cnt]) => `${name}:${cnt}`);

  if (tossedTotal > 0) {
    return {
      ok: true,
      accepted: true,
      tossed_count: tossedTotal,
      tossed_items: tossedItems,
      free_slots: finalFree,
      summary: `已清理多余杂物 ${tossedItems.slice(0, 4).join(", ")}（共${tossedTotal}个，空位${finalFree ?? "?"}）`,
    };
  }
  if (signal?.aborted) {
    return {
      ok: false,
      accepted: true,
      reason: "mc_goal_cancelled",
      tossed_count: 0,
      tossed_items: [],
      free_slots: finalFree,
      summary: "清理杂物已取消",
    };
  }
  return {
    ok: false,
    accepted: true,
    reason: tossFailed ? "drop_junk_failed" : "no_junk_to_drop",
    tossed_count: 0,
    tossed_items: [],
    free_slots: finalFree,
    summary: tossFailed ? "丢弃多余杂物失败" : "背包里没有可安全清理的多余杂物",
  };
}
