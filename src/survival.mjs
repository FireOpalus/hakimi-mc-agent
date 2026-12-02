import vec3 from "vec3";
import { normalizeCanonicalItemId } from "./protocol.mjs";

export const EQUIPMENT_SLOTS = Object.freeze([
  "main_hand",
  "off_hand",
  "head",
  "chest",
  "legs",
  "feet",
]);

export const TOXIC_FOODS = new Set([
  "rotten_flesh",
  "spider_eye",
  "pufferfish",
  "poisonous_potato",
  "chorus_fruit",
  "suspicious_stew",
]);

export const SAFE_FOOD_SCORES = Object.freeze({
  golden_carrot: 20,
  cooked_beef: 19,
  cooked_porkchop: 19,
  cooked_mutton: 17,
  cooked_salmon: 17,
  rabbit_stew: 16,
  cooked_chicken: 15,
  cooked_rabbit: 15,
  cooked_cod: 14,
  baked_potato: 14,
  bread: 13,
  pumpkin_pie: 13,
  mushroom_stew: 13,
  beetroot_soup: 12,
  golden_apple: 11,
  enchanted_golden_apple: 10,
  honey_bottle: 10,
  apple: 9,
  carrot: 8,
  melon_slice: 6,
  sweet_berries: 6,
  glow_berries: 6,
  cookie: 5,
  dried_kelp: 5,
  beetroot: 4,
  potato: 4,
  beef: 4,
  porkchop: 4,
  mutton: 4,
  rabbit: 4,
  cod: 3,
  salmon: 3,
  tropical_fish: 2,
});

export const ARMOR_TIER_RANK = Object.freeze({
  leather: 1,
  golden: 2,
  chainmail: 3,
  iron: 4,
  diamond: 5,
  netherite: 6,
});

const ARMOR_SUFFIX_MAP = Object.freeze({
  helmet: { slotKey: "head", dest: "head" },
  chestplate: { slotKey: "chest", dest: "torso" },
  leggings: { slotKey: "legs", dest: "legs" },
  boots: { slotKey: "feet", dest: "feet" },
});

const ARMOR_RE = /^(leather|golden|chainmail|iron|diamond|netherite)_(helmet|chestplate|leggings|boots)$/;

const TOOL_TIER_RANK = Object.freeze({
  wooden: 1,
  golden: 2,
  stone: 3,
  iron: 4,
  diamond: 5,
  netherite: 6,
});

export const WEAPON_SCORES = Object.freeze({
  netherite_sword: 120,
  diamond_sword: 110,
  netherite_axe: 105,
  iron_sword: 95,
  diamond_axe: 90,
  stone_sword: 80,
  iron_axe: 75,
  golden_sword: 65,
  stone_axe: 60,
  wooden_sword: 50,
  golden_axe: 45,
  wooden_axe: 40,
});

export const SWORD_COOLDOWN_MS = 625;
export const AXE_COOLDOWN_MS = 1000;
export const DEFAULT_ATTACK_COOLDOWN_MS = 625;
export const DEFAULT_EAT_TIMEOUT_MS = 4000;
export const LOW_FOOD_THRESHOLD = 2;
export const UNREACHABLE_BLOCK_TTL_MS = 180_000;
export const UNREACHABLE_BLOCK_MAX_ENTRIES = 256;
export const AUTO_TORCH_COOLDOWN_MS = 8_000;
export const AUTO_TORCH_MIN_SPACING = 7;
export const AUTO_TORCH_LIGHT_THRESHOLD = 5;
export const AUTO_DROP_JUNK_COOLDOWN_MS = 45_000;
export const MIN_DROP_JUNK_MAX_STACKS = 1;
export const MAX_DROP_JUNK_MAX_STACKS = 12;
export const DEFAULT_DROP_JUNK_MAX_STACKS = 6;

const LIGHT_SOURCE_BLOCKS = new Set([
  "torch",
  "wall_torch",
  "soul_torch",
  "soul_wall_torch",
  "lantern",
  "soul_lantern",
  "campfire",
  "soul_campfire",
  "glowstone",
  "sea_lantern",
  "shroomlight",
  "jack_o_lantern",
]);

const TORCH_UNSAFE_GROUND_BLOCKS = new Set([
  "air",
  "cave_air",
  "void_air",
  "water",
  "flowing_water",
  "lava",
  "flowing_lava",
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
  "crafting_table",
  "furnace",
  "blast_furnace",
  "smoker",
  "chest",
  "trapped_chest",
  "barrel",
  "anvil",
  "enchanting_table",
  "glass",
  "ice",
  "packed_ice",
  "blue_ice",
]);

const HAZARD_FIRE_BLOCKS = new Set([
  "lava",
  "flowing_lava",
  "fire",
  "soul_fire",
  "magma_block",
  "campfire",
  "soul_campfire",
]);

const TORCH_AIR_BLOCKS = new Set(["air", "cave_air", "void_air"]);

export function createEmptyEquipment() {
  return {
    main_hand: "",
    off_hand: "",
    head: "",
    chest: "",
    legs: "",
    feet: "",
  };
}

/**
 * Extract ONLY the canonical English Minecraft item ID (e.g. "iron_sword").
 * Never reads custom displayName, anvil rename NBT, or components.
 */
export function extractCanonicalItemName(item) {
  if (!item || typeof item !== "object") return "";
  return normalizeCanonicalItemId(item.name);
}

export function getInventoryItems(bot) {
  if (!bot || !bot.inventory || typeof bot.inventory !== "object") return [];
  if (typeof bot.inventory.items === "function") {
    const raw = bot.inventory.items();
    return Array.isArray(raw) ? raw.filter(Boolean) : [];
  }
  if (Array.isArray(bot.inventory.slots)) {
    const start = Number.isInteger(bot.inventory.inventoryStart) ? bot.inventory.inventoryStart : 9;
    const end = Number.isInteger(bot.inventory.inventoryEnd) ? bot.inventory.inventoryEnd : 45;
    const out = [];
    for (let i = start; i < Math.min(end, bot.inventory.slots.length); i += 1) {
      const item = bot.inventory.slots[i];
      if (item) out.push(item);
    }
    return out;
  }
  return [];
}

function getDestSlotIndex(bot, destName, fallbackIndex) {
  if (typeof bot?.getEquipmentDestSlot === "function") {
    try {
      const idx = bot.getEquipmentDestSlot(destName);
      if (Number.isInteger(idx) && idx >= 0) return idx;
    } catch {
      // Fallback to standard player inventory slot index
    }
  }
  return fallbackIndex;
}

function getSlotItem(bot, destName, fallbackSlotIdx, entityEquipIdx) {
  const slots = bot?.inventory?.slots;
  if (Array.isArray(slots)) {
    const idx = getDestSlotIndex(bot, destName, fallbackSlotIdx);
    if (slots[idx]) return slots[idx];
  }
  const entEq = bot?.entity?.equipment;
  if (Array.isArray(entEq) && entEq[entityEquipIdx]) {
    return entEq[entityEquipIdx];
  }
  return null;
}

export function collectEquipmentSnapshot(bot) {
  const eq = createEmptyEquipment();
  if (!bot) return eq;

  let mainItem = bot.heldItem ?? null;
  if (!mainItem && Array.isArray(bot.inventory?.slots)) {
    const hotbarSlot = Number.isInteger(bot.quickBarSlot) ? bot.quickBarSlot : 0;
    const hotbarStart = Number.isInteger(bot.inventory.hotbarStart) ? bot.inventory.hotbarStart : 36;
    mainItem = bot.inventory.slots[hotbarStart + hotbarSlot] ?? null;
  }
  if (!mainItem && Array.isArray(bot.entity?.equipment)) {
    mainItem = bot.entity.equipment[0] ?? null;
  }

  eq.main_hand = extractCanonicalItemName(mainItem);
  eq.off_hand = extractCanonicalItemName(getSlotItem(bot, "off-hand", 45, 1));
  eq.head = extractCanonicalItemName(getSlotItem(bot, "head", 5, 5));
  eq.chest = extractCanonicalItemName(getSlotItem(bot, "torso", 6, 4));
  eq.legs = extractCanonicalItemName(getSlotItem(bot, "legs", 7, 3));
  eq.feet = extractCanonicalItemName(getSlotItem(bot, "feet", 8, 2));
  return eq;
}

const GOLD_ARMOR_ITEMS = new Set([
  "golden_helmet",
  "golden_chestplate",
  "golden_leggings",
  "golden_boots",
]);

function isEquipmentSnapshotObject(value) {
  return Boolean(
    value &&
      typeof value === "object" &&
      (typeof value.head === "string" ||
        typeof value.chest === "string" ||
        typeof value.legs === "string" ||
        typeof value.feet === "string"),
  );
}

/**
 * Single canonical gold-armor check: accepts either an equipment snapshot
 * (`{ head, chest, legs, feet }`) or a Mineflayer `bot` object.
 */
export function isWearingGoldArmor(botOrEquipment) {
  if (!botOrEquipment || typeof botOrEquipment !== "object") return false;
  const eq = isEquipmentSnapshotObject(botOrEquipment)
    ? botOrEquipment
    : collectEquipmentSnapshot(botOrEquipment);
  return (
    GOLD_ARMOR_ITEMS.has(normalizeCanonicalItemId(eq.head)) ||
    GOLD_ARMOR_ITEMS.has(normalizeCanonicalItemId(eq.chest)) ||
    GOLD_ARMOR_ITEMS.has(normalizeCanonicalItemId(eq.legs)) ||
    GOLD_ARMOR_ITEMS.has(normalizeCanonicalItemId(eq.feet))
  );
}

export const INVENTORY_PRIORITY_EXACT = new Set([
  "shield",
  "bow",
  "crossbow",
  "trident",
  "mace",
  "arrow",
  "spectral_arrow",
  "shears",
  "flint",
  "flint_and_steel",
  "fishing_rod",
  "crafting_table",
  "furnace",
  "smoker",
  "blast_furnace",
  "chest",
  "barrel",
  "torch",
  "soul_torch",
  "lantern",
  "soul_lantern",
  "bucket",
  "water_bucket",
  "lava_bucket",
  "milk_bucket",
  "stick",
  "coal",
  "charcoal",
  "raw_iron",
  "iron_ingot",
  "raw_gold",
  "gold_ingot",
  "diamond",
  "emerald",
  "netherite_ingot",
  "netherite_scrap",
  "lapis_lazuli",
  "redstone",
  "obsidian",
  "ender_pearl",
  "blaze_rod",
  "blaze_powder",
  "ender_eye",
  "eye_of_ender",
  "totem_of_undying",
  "elytra",
  "bone",
  "chicken",
  "wheat",
  "wheat_seeds",
  "wool",
  "white_wool",
  "string",
  "leather",
  "compass",
  "clock",
]);

export function isPriorityInventoryItem(name) {
  if (!name) return false;
  if (
    INVENTORY_PRIORITY_EXACT.has(name) ||
    Object.hasOwn(SAFE_FOOD_SCORES, name) ||
    Object.hasOwn(WEAPON_SCORES, name) ||
    ARMOR_RE.test(name)
  ) {
    return true;
  }
  return (
    name.endsWith("_pickaxe") ||
    name.endsWith("_axe") ||
    name.endsWith("_shovel") ||
    name.endsWith("_sword") ||
    name.endsWith("_hoe") ||
    name.endsWith("_bed") ||
    name.endsWith("_wool") ||
    name.endsWith("_log") ||
    name.endsWith("_planks")
  );
}

export function collectInventorySnapshot(bot) {
  const equipment = collectEquipmentSnapshot(bot);
  if (!bot || !bot.inventory || typeof bot.inventory !== "object") {
    return {
      equipment,
      inventory_summary: [],
      free_slots: null,
    };
  }

  const counts = new Map();
  const items = getInventoryItems(bot);
  for (const item of items) {
    const name = extractCanonicalItemName(item);
    if (!name) continue;
    const rawCount = Number(item.count ?? 1);
    if (!Number.isFinite(rawCount) || rawCount <= 0) continue;
    const add = Math.floor(rawCount);
    if (add <= 0) continue;
    counts.set(name, Math.min(99999, (counts.get(name) ?? 0) + add));
  }

  // Select Top 16 with survival-critical items (tools/weapons/armor/food/stations/key mats)
  // never evicted by 1-count flowers/seeds/buttons, then display sorted by count descending.
  const selected = Array.from(counts.entries())
    .sort((a, b) => {
      const pa = isPriorityInventoryItem(a[0]) ? 0 : 1;
      const pb = isPriorityInventoryItem(b[0]) ? 0 : 1;
      return pa - pb || b[1] - a[1] || a[0].localeCompare(b[0]);
    })
    .slice(0, 16);

  const sorted = selected
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([name, count]) => `${name}:${count}`);

  let freeSlots = null;
  if (typeof bot.inventory.emptySlotCount === "function") {
    const rawFree = Number(bot.inventory.emptySlotCount());
    if (Number.isFinite(rawFree)) {
      freeSlots = Math.max(0, Math.min(36, Math.floor(rawFree)));
    }
  } else if (Array.isArray(bot.inventory.slots)) {
    const start = Number.isInteger(bot.inventory.inventoryStart) ? bot.inventory.inventoryStart : 9;
    const end = Number.isInteger(bot.inventory.inventoryEnd) ? bot.inventory.inventoryEnd : 45;
    let empty = 0;
    for (let i = start; i < end; i += 1) {
      if (!bot.inventory.slots[i]) empty += 1;
    }
    freeSlots = Math.max(0, Math.min(36, empty));
  } else if (typeof bot.inventory.items === "function") {
    freeSlots = Math.max(0, Math.min(36, 36 - items.length));
  }

  return {
    equipment,
    inventory_summary: sorted,
    free_slots: freeSlots,
  };
}

export function isSafeFoodItem(item, bot = null) {
  const name = extractCanonicalItemName(item);
  if (!name || TOXIC_FOODS.has(name)) return false;
  if (Object.hasOwn(SAFE_FOOD_SCORES, name)) return true;
  if (name !== "chicken" && bot?.registry?.foodsByName && Object.hasOwn(bot.registry.foodsByName, name)) {
    return true;
  }
  return false;
}

export function countSafeFood(bot) {
  if (!bot || !bot.inventory) return 0;
  let total = 0;
  for (const item of getInventoryItems(bot)) {
    if (!isSafeFoodItem(item, bot)) continue;
    const c = Number(item.count ?? 1);
    if (Number.isFinite(c) && c > 0) {
      total += Math.floor(c);
    }
  }
  return total;
}

export const IDLE_HEAL_MIN_FOOD_SCORE = 10;
const IDLE_HEAL_EXCLUDED_FOODS = new Set(["golden_apple", "enchanted_golden_apple"]);

export function hasHighValueReadyFood(bot) {
  if (!bot || !bot.inventory) return false;
  for (const item of getInventoryItems(bot)) {
    if (!isSafeFoodItem(item, bot)) continue;
    const name = extractCanonicalItemName(item);
    if (!name || IDLE_HEAL_EXCLUDED_FOODS.has(name)) continue;
    if (Object.hasOwn(SAFE_FOOD_SCORES, name) && SAFE_FOOD_SCORES[name] >= IDLE_HEAL_MIN_FOOD_SCORE) {
      const cnt = Number(item.count ?? 1);
      if (Number.isFinite(cnt) && cnt > 0) return true;
    }
  }
  return false;
}

export function pickBestSafeFood(
  bot,
  { health = null, minScore = -Infinity, excludeGoldenApples = false } = {},
) {
  let best = null;
  let bestScore = -Infinity;
  for (const item of getInventoryItems(bot)) {
    if (!isSafeFoodItem(item, bot)) continue;
    const name = extractCanonicalItemName(item);
    if (excludeGoldenApples && IDLE_HEAL_EXCLUDED_FOODS.has(name)) continue;
    const baseScore = Object.hasOwn(SAFE_FOOD_SCORES, name)
      ? SAFE_FOOD_SCORES[name]
      : Number(bot?.registry?.foodsByName?.[name]?.effectiveQuality ?? 3);
    if (baseScore < minScore) continue;
    let score = baseScore;
    if (health !== null && health <= 8) {
      if (name === "golden_apple") score += 15;
      else if (name === "enchanted_golden_apple") score += 12;
    }
    if (score > bestScore) {
      bestScore = score;
      best = item;
    }
  }
  return best;
}

export function shouldTriggerAutoEat(health, food, options = null) {
  if (typeof food !== "number" || !Number.isFinite(food)) return false;
  if (food <= 14) return true;
  if (typeof health === "number" && Number.isFinite(health) && health <= 14 && food < 20) {
    return true;
  }
  if (
    options &&
    typeof options === "object" &&
    options.idleSafeHeal === true &&
    typeof health === "number" &&
    Number.isFinite(health) &&
    health <= 17 &&
    food < 18
  ) {
    if (options.hasHighValueFood === true) return true;
    if (options.bot && hasHighValueReadyFood(options.bot)) return true;
  }
  return false;
}

export async function performAutoEat(
  bot,
  lockState,
  {
    health = null,
    food = null,
    hasActiveGoal = false,
    emergency = null,
    idleSafeHeal = false,
    eatTimeoutMs = DEFAULT_EAT_TIMEOUT_MS,
    onBeforeEat = null,
  } = {},
) {
  if (!bot || !lockState) return { ate: false, reason: "no_bot" };
  if (lockState.eating) return { ate: false, reason: "already_eating" };

  // Never swap hotbar or right-click consume while an inventory/chest/furnace window is open
  if (bot.currentWindow) {
    return { ate: false, reason: "window_open", safeFoodCount: countSafeFood(bot) };
  }

  const effHealth =
    typeof health === "number" && Number.isFinite(health)
      ? health
      : typeof bot.health === "number" && Number.isFinite(bot.health)
        ? bot.health
        : null;
  const effFood =
    typeof food === "number" && Number.isFinite(food)
      ? food
      : typeof bot.food === "number" && Number.isFinite(bot.food)
        ? bot.food
        : null;
  const isEmergency =
    typeof emergency === "boolean"
      ? emergency
      : (effHealth !== null && effHealth <= 8) || (effFood !== null && effFood <= 6);

  // Do not hijack main-hand tool/block mid-goal unless facing an emergency low HP/food threshold
  if (hasActiveGoal && !isEmergency) {
    return { ate: false, reason: "deferred_active_goal", safeFoodCount: countSafeFood(bot) };
  }

  const isIdleHealOnly =
    idleSafeHeal && !isEmergency && !shouldTriggerAutoEat(effHealth, effFood);
  const foodItem = pickBestSafeFood(bot, {
    health: effHealth,
    ...(isIdleHealOnly
      ? { minScore: IDLE_HEAL_MIN_FOOD_SCORE, excludeGoldenApples: true }
      : {}),
  });
  if (!foodItem) {
    return { ate: false, reason: "no_safe_food", safeFoodCount: 0 };
  }
  if (typeof bot.equip !== "function" || typeof bot.consume !== "function") {
    return { ate: false, reason: "consume_unavailable", safeFoodCount: countSafeFood(bot) };
  }

  const foodName = extractCanonicalItemName(foodItem);
  const prevHeldName = extractCanonicalItemName(bot.heldItem);
  const prevQuickBarSlot = Number.isInteger(bot.quickBarSlot) ? bot.quickBarSlot : null;

  lockState.eating = true;
  let timer = null;
  let timedOut = false;
  let failed = false;

  try {
    if (typeof onBeforeEat === "function") {
      onBeforeEat();
    }
    await bot.equip(foodItem, "hand");
    const boundedTimeout = Math.max(
      20,
      Number.isFinite(eatTimeoutMs) ? eatTimeoutMs : DEFAULT_EAT_TIMEOUT_MS,
    );
    await Promise.race([
      Promise.resolve(bot.consume()),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          try {
            bot.deactivateItem?.();
          } catch {
            // Ignore deactivate errors
          }
          reject(new Error("eat_timeout"));
        }, boundedTimeout);
      }),
    ]);
  } catch {
    failed = true;
  } finally {
    if (timer) clearTimeout(timer);
    try {
      if (prevHeldName && prevHeldName !== foodName) {
        const hotbarStart = Number.isInteger(bot.inventory?.hotbarStart)
          ? bot.inventory.hotbarStart
          : 36;
        const prevSlotItem =
          prevQuickBarSlot !== null && Array.isArray(bot.inventory?.slots)
            ? bot.inventory.slots[hotbarStart + prevQuickBarSlot]
            : null;
        if (
          prevQuickBarSlot !== null &&
          typeof bot.setQuickBarSlot === "function" &&
          extractCanonicalItemName(prevSlotItem) === prevHeldName
        ) {
          bot.setQuickBarSlot(prevQuickBarSlot);
          if (
            extractCanonicalItemName(bot.heldItem) !== prevHeldName &&
            typeof bot.equip === "function"
          ) {
            await bot.equip(prevSlotItem, "hand");
          }
        } else {
          const restorable = getInventoryItems(bot).find(
            (it) => extractCanonicalItemName(it) === prevHeldName,
          );
          if (restorable) {
            await bot.equip(restorable, "hand");
          } else if (prevQuickBarSlot !== null && typeof bot.setQuickBarSlot === "function") {
            bot.setQuickBarSlot(prevQuickBarSlot);
          }
        }
      } else if (prevQuickBarSlot !== null && typeof bot.setQuickBarSlot === "function") {
        bot.setQuickBarSlot(prevQuickBarSlot);
      }
    } catch {
      // Best-effort main-hand restoration
    }
    lockState.eating = false;
  }

  return {
    ate: !timedOut && !failed,
    timedOut,
    foodItem: foodName,
    safeFoodCount: countSafeFood(bot),
  };
}

export function getArmorInfo(itemName) {
  const clean = normalizeCanonicalItemId(itemName);
  if (!clean) return null;
  if (clean === "turtle_helmet") {
    return { slotKey: "head", dest: "head", rank: 3.5 };
  }
  const match = ARMOR_RE.exec(clean);
  if (!match) return null;
  const [, tier, piece] = match;
  const rank = ARMOR_TIER_RANK[tier] ?? 0;
  const slotMeta = ARMOR_SUFFIX_MAP[piece];
  if (!rank || !slotMeta) return null;
  return { slotKey: slotMeta.slotKey, dest: slotMeta.dest, rank };
}

const NETHER_GOLD_SLOT_PREFERENCE = Object.freeze(["feet", "head", "legs", "chest"]);

export async function autoEquipBestGear(
  bot,
  { includeShield = true, dimension = null } = {},
) {
  if (!bot || !bot.inventory || typeof bot.equip !== "function") return [];

  const equipped = [];
  const current = collectEquipmentSnapshot(bot);
  const items = getInventoryItems(bot);

  const rawDim = dimension ?? bot?.game?.dimension ?? "";
  const normDim = normalizeCanonicalItemId(String(rawDim));
  const inNether = normDim === "the_nether" || normDim === "nether";

  // In the Nether, reserve at least 1 gold armor piece (preferring boots > helmet > legs > chest)
  // to maintain Piglin neutrality, while never overwriting an equipped Elytra.
  let reservedGoldSlot = null;
  if (inNether) {
    const goldCandidates = new Map();
    for (const slotKey of NETHER_GOLD_SLOT_PREFERENCE) {
      if (slotKey === "chest" && current.chest === "elytra") continue;
      const curName = current[slotKey];
      if (curName && curName.startsWith("golden_")) {
        const info = getArmorInfo(curName);
        if (info) {
          goldCandidates.set(slotKey, { equipped: true, item: null, name: curName, dest: info.dest });
        }
      }
    }
    for (const item of items) {
      const name = extractCanonicalItemName(item);
      if (!name.startsWith("golden_")) continue;
      const info = getArmorInfo(name);
      if (!info) continue;
      if (info.slotKey === "chest" && current.chest === "elytra") continue;
      if (!goldCandidates.has(info.slotKey)) {
        goldCandidates.set(info.slotKey, { equipped: false, item, name, dest: info.dest });
      }
    }
    for (const slotKey of NETHER_GOLD_SLOT_PREFERENCE) {
      if (goldCandidates.has(slotKey)) {
        reservedGoldSlot = slotKey;
        break;
      }
    }
    if (reservedGoldSlot) {
      const chosen = goldCandidates.get(reservedGoldSlot);
      if (!chosen.equipped && chosen.item) {
        try {
          await bot.equip(chosen.item, chosen.dest);
          equipped.push(chosen.name);
          current[reservedGoldSlot] = chosen.name;
        } catch {
          reservedGoldSlot =
            NETHER_GOLD_SLOT_PREFERENCE.find((s) => current[s]?.startsWith("golden_")) ?? null;
        }
      }
    }
  }

  const bestBySlot = new Map();
  for (const item of items) {
    const name = extractCanonicalItemName(item);
    const info = getArmorInfo(name);
    if (!info) continue;
    const prev = bestBySlot.get(info.slotKey);
    if (!prev || info.rank > prev.rank) {
      bestBySlot.set(info.slotKey, { item, name, ...info });
    }
  }

  for (const slotKey of ["head", "chest", "legs", "feet"]) {
    // NEVER replace an equipped Elytra in chest slot
    if (slotKey === "chest" && current.chest === "elytra") continue;
    // In the Nether, preserve the reserved gold armor slot for Piglin neutrality
    if (inNether && slotKey === reservedGoldSlot) continue;
    const candidate = bestBySlot.get(slotKey);
    if (!candidate) continue;
    const curRank = getArmorInfo(current[slotKey])?.rank ?? 0;
    if (candidate.rank > curRank) {
      try {
        await bot.equip(candidate.item, candidate.dest);
        equipped.push(candidate.name);
        current[slotKey] = candidate.name;
      } catch {
        // Ignore individual armor equip failures
      }
    }
  }

  // NEVER replace totem_of_undying in offhand
  if (includeShield && current.off_hand !== "shield" && current.off_hand !== "totem_of_undying") {
    const shield = items.find((it) => extractCanonicalItemName(it) === "shield");
    if (shield) {
      try {
        await bot.equip(shield, "off-hand");
        equipped.push("shield");
      } catch {
        // Ignore shield equip failure
      }
    }
  }

  return equipped;
}

function inferPreferredToolSuffix(blockName) {
  const clean = normalizeCanonicalItemId(blockName);
  if (!clean) return null;
  if (
    clean.endsWith("_ore") ||
    clean === "ancient_debris" ||
    clean === "stone" ||
    clean === "cobblestone" ||
    clean === "deepslate" ||
    clean === "obsidian" ||
    clean === "netherrack" ||
    clean.includes("stone") ||
    clean.includes("deepslate") ||
    clean.includes("bricks") ||
    clean.includes("terracotta") ||
    clean.includes("concrete") ||
    clean === "furnace" ||
    clean === "anvil" ||
    clean === "basalt" ||
    clean === "andesite" ||
    clean === "diorite" ||
    clean === "granite"
  ) {
    return "pickaxe";
  }
  if (
    clean.endsWith("_log") ||
    clean.endsWith("_wood") ||
    clean.endsWith("_planks") ||
    clean.endsWith("_stem") ||
    clean === "crafting_table" ||
    clean === "chest" ||
    clean === "barrel" ||
    clean.includes("sign") ||
    clean.includes("fence") ||
    clean.includes("door") ||
    clean === "bookshelf"
  ) {
    return "axe";
  }
  if (
    clean === "dirt" ||
    clean === "grass_block" ||
    clean === "sand" ||
    clean === "red_sand" ||
    clean === "gravel" ||
    clean === "clay" ||
    clean === "soul_sand" ||
    clean === "soul_soil" ||
    clean === "snow" ||
    clean === "snow_block" ||
    clean === "mud" ||
    clean === "mycelium" ||
    clean === "podzol"
  ) {
    return "shovel";
  }
  if (
    clean.endsWith("_leaves") ||
    clean === "hay_block" ||
    clean === "moss_block" ||
    clean === "sponge" ||
    clean === "sculk"
  ) {
    return "hoe";
  }
  return null;
}

export async function equipBestHarvestTool(bot, block) {
  if (!bot || !block || typeof bot.equip !== "function") return null;
  const heldName = extractCanonicalItemName(bot.heldItem);

  if (typeof bot.pathfinder?.bestHarvestTool === "function") {
    try {
      const tool = bot.pathfinder.bestHarvestTool(block);
      if (tool) {
        const toolName = extractCanonicalItemName(tool);
        if (toolName && toolName !== heldName) {
          await bot.equip(tool, "hand");
        }
        return toolName || null;
      }
    } catch {
      // Fall through to heuristic tool selection
    }
  }

  const suffix = inferPreferredToolSuffix(block.name);
  if (!suffix) return null;

  let best = null;
  let bestRank = 0;
  for (const item of getInventoryItems(bot)) {
    const name = extractCanonicalItemName(item);
    if (!name.endsWith(`_${suffix}`)) continue;
    const tier = name.slice(0, -(suffix.length + 1));
    const rank = TOOL_TIER_RANK[tier] ?? 0;
    if (rank > bestRank) {
      bestRank = rank;
      best = { item, name };
    }
  }

  if (!best) return null;
  if (best.name !== heldName) {
    try {
      await bot.equip(best.item, "hand");
    } catch {
      return null;
    }
  }
  return best.name;
}

export function getWeaponScore(itemName) {
  const clean = normalizeCanonicalItemId(itemName);
  return Object.hasOwn(WEAPON_SCORES, clean) ? WEAPON_SCORES[clean] : 0;
}

export function getWeaponAttackCooldownMs(itemName) {
  const clean = normalizeCanonicalItemId(itemName);
  if (clean.endsWith("_sword")) return SWORD_COOLDOWN_MS;
  if (clean.endsWith("_axe")) return AXE_COOLDOWN_MS;
  return DEFAULT_ATTACK_COOLDOWN_MS;
}

export function createWaterFloatState() {
  return {
    floating: false,
    lastCheckMs: 0,
  };
}

/**
 * Keep the bot floating whenever submerged in water without interfering with
 * normal dry-land jumping or pathfinder control.
 */
export function updateWaterFloatControl(bot, floatState) {
  if (!bot || !floatState) return false;
  let inWater = Boolean(bot.entity?.isInWater);
  if (!inWater && bot.entity?.position && typeof bot.blockAt === "function") {
    try {
      const p = bot.entity.position;
      const feetBlk = bot.blockAt({
        x: Math.floor(p.x),
        y: Math.floor(p.y),
        z: Math.floor(p.z),
      });
      const feetName = normalizeCanonicalItemId(feetBlk?.name);
      if (feetName === "water" || feetName === "flowing_water" || feetName === "bubble_column") {
        inWater = true;
      }
    } catch {
      // Ignore blockAt errors on partial mocks
    }
  }

  if (inWater) {
    const jumpAlreadyActive = bot.controlState?.jump === true;
    if (!floatState.floating || !jumpAlreadyActive) {
      try {
        bot.setControlState?.("jump", true);
        floatState.floating = true;
      } catch {
        // Ignore control errors
      }
    }
    return true;
  }

  if (floatState.floating) {
    try {
      bot.setControlState?.("jump", false);
    } catch {
      // Ignore control errors
    }
    floatState.floating = false;
  }
  return false;
}

export async function equipBestWeapon(bot) {
  if (!bot) return "";
  const heldName = extractCanonicalItemName(bot.heldItem);
  let bestScore = getWeaponScore(heldName);
  let bestItem = null;
  let bestName = heldName;

  for (const item of getInventoryItems(bot)) {
    const name = extractCanonicalItemName(item);
    const score = getWeaponScore(name);
    if (score > bestScore) {
      bestScore = score;
      bestItem = item;
      bestName = name;
    }
  }

  if (bestItem && typeof bot.equip === "function") {
    try {
      await bot.equip(bestItem, "hand");
    } catch {
      return heldName;
    }
  }
  return bestName;
}

/**
 * TTL-bounded memory of unreachable block coordinates so gather/mine/acquire
 * skip stubborn cliff/wall-blocked trees and ore veins across turns.
 */
export class UnreachableBlockBlacklist {
  constructor({
    ttlMs = UNREACHABLE_BLOCK_TTL_MS,
    maxEntries = UNREACHABLE_BLOCK_MAX_ENTRIES,
  } = {}) {
    this.ttlMs = Math.max(1_000, Number.isFinite(ttlMs) ? ttlMs : UNREACHABLE_BLOCK_TTL_MS);
    this.maxEntries = Math.max(16, Number.isFinite(maxEntries) ? Math.floor(maxEntries) : UNREACHABLE_BLOCK_MAX_ENTRIES);
    this._entries = new Map();
  }

  static keyOf(coords) {
    if (!coords) return "";
    if (Array.isArray(coords) && coords.length >= 3) {
      const x = Math.floor(Number(coords[0]));
      const y = Math.floor(Number(coords[1]));
      const z = Math.floor(Number(coords[2]));
      if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
        return `${x},${y},${z}`;
      }
      return "";
    }
    if (typeof coords === "object") {
      const x = Math.floor(Number(coords.x));
      const y = Math.floor(Number(coords.y));
      const z = Math.floor(Number(coords.z));
      if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
        return `${x},${y},${z}`;
      }
    }
    return "";
  }

  prune(nowMs = Date.now()) {
    for (const [key, expiresAt] of this._entries.entries()) {
      if (expiresAt <= nowMs) {
        this._entries.delete(key);
      }
    }
    while (this._entries.size > this.maxEntries) {
      const oldestKey = this._entries.keys().next().value;
      if (oldestKey === undefined) break;
      this._entries.delete(oldestKey);
    }
  }

  mark(coords, { nowMs = Date.now(), ttlMs = this.ttlMs } = {}) {
    const key = UnreachableBlockBlacklist.keyOf(coords);
    if (!key) return false;
    const dur = Math.max(1_000, Number.isFinite(ttlMs) ? ttlMs : this.ttlMs);
    this._entries.delete(key);
    this._entries.set(key, nowMs + dur);
    if (this._entries.size > this.maxEntries) {
      this.prune(nowMs);
    }
    return true;
  }

  markColumn(coords, { nowMs = Date.now(), ttlMs = this.ttlMs, yMin = -2, yMax = 3 } = {}) {
    const key = UnreachableBlockBlacklist.keyOf(coords);
    if (!key) return 0;
    const [cx, cy, cz] = key.split(",").map(Number);
    let added = 0;
    for (let dy = yMin; dy <= yMax; dy += 1) {
      if (this.mark([cx, cy + dy, cz], { nowMs, ttlMs })) {
        added += 1;
      }
    }
    return added;
  }

  has(coords, nowMs = Date.now()) {
    const key = UnreachableBlockBlacklist.keyOf(coords);
    if (!key) return false;
    const expiresAt = this._entries.get(key);
    if (expiresAt === undefined) return false;
    if (expiresAt <= nowMs) {
      this._entries.delete(key);
      return false;
    }
    return true;
  }

  size(nowMs = Date.now()) {
    this.prune(nowMs);
    return this._entries.size;
  }

  clear() {
    this._entries.clear();
  }
}

export function createAutoTorchState() {
  return {
    lastPlacedAtMs: -Infinity,
    lastPlacedPos: null,
  };
}

export function hasTorchInInventory(bot) {
  for (const item of getInventoryItems(bot)) {
    const name = extractCanonicalItemName(item);
    if (name === "torch" || name === "soul_torch") {
      return true;
    }
  }
  return false;
}

function findNearbyLightSource(bot, origin, radius = 5) {
  if (!bot || !origin) return false;
  if (typeof bot.findBlock === "function") {
    try {
      const existing = bot.findBlock({
        matching: (b) => Boolean(b && LIGHT_SOURCE_BLOCKS.has(normalizeCanonicalItemId(b.name))),
        maxDistance: radius,
      });
      if (existing) return true;
    } catch {
      // Fall through to blockAt scan
    }
  }
  if (typeof bot.blockAt === "function") {
    const bx = Math.floor(origin.x ?? 0);
    const by = Math.floor(origin.y ?? 0);
    const bz = Math.floor(origin.z ?? 0);
    for (let dx = -2; dx <= 2; dx += 1) {
      for (let dz = -2; dz <= 2; dz += 1) {
        for (let dy = -1; dy <= 2; dy += 1) {
          const blk = bot.blockAt(vec3(bx + dx, by + dy, bz + dz));
          if (blk && LIGHT_SOURCE_BLOCKS.has(normalizeCanonicalItemId(blk.name))) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

function isSafeTorchGround(block) {
  if (!block) return false;
  const name = normalizeCanonicalItemId(block.name);
  if (!name || TORCH_UNSAFE_GROUND_BLOCKS.has(name)) return false;
  if (name.endsWith("_leaves") || name.endsWith("_bed") || name.endsWith("_door")) return false;
  if (block.boundingBox && block.boundingBox !== "block") return false;
  return true;
}

/**
 * Automatically place a torch when exploring caves or walking in dark areas.
 * Requires explicit numeric light readings from the block so bare mocks never
 * accidentally trigger placements, and restores the previously held main-hand item.
 */
export async function tryAutoPlaceTorch(
  bot,
  torchState,
  {
    nowMs = Date.now(),
    timeOfDay = "",
    sheltered = false,
    eating = false,
    cooldownMs = AUTO_TORCH_COOLDOWN_MS,
    minSpacing = AUTO_TORCH_MIN_SPACING,
  } = {},
) {
  if (!bot || !torchState || sheltered || eating) {
    return { placed: false, reason: "skipped" };
  }
  const origin = bot.entity?.position;
  if (
    !origin ||
    typeof bot.blockAt !== "function" ||
    typeof bot.placeBlock !== "function" ||
    typeof bot.equip !== "function"
  ) {
    return { placed: false, reason: "unavailable" };
  }
  if (nowMs - torchState.lastPlacedAtMs < cooldownMs) {
    return { placed: false, reason: "cooldown" };
  }
  const bx = Math.floor(origin.x ?? 0);
  const by = Math.floor(origin.y ?? 0);
  const bz = Math.floor(origin.z ?? 0);
  if (Array.isArray(torchState.lastPlacedPos) && torchState.lastPlacedPos.length === 3) {
    const distFromLast = Math.hypot(
      bx - torchState.lastPlacedPos[0],
      by - torchState.lastPlacedPos[1],
      bz - torchState.lastPlacedPos[2],
    );
    if (distFromLast < minSpacing) {
      return { placed: false, reason: "too_close_to_last" };
    }
  }

  const torchItem = getInventoryItems(bot).find((it) => {
    const name = extractCanonicalItemName(it);
    return name === "torch" || name === "soul_torch";
  });
  if (!torchItem) {
    return { placed: false, reason: "no_torch" };
  }

  const feetBlock = bot.blockAt(vec3(bx, by, bz));
  const blockLight =
    typeof feetBlock?.light === "number" && Number.isFinite(feetBlock.light)
      ? feetBlock.light
      : null;
  const skyLight =
    typeof feetBlock?.skyLight === "number" && Number.isFinite(feetBlock.skyLight)
      ? feetBlock.skyLight
      : null;

  if (blockLight === null) {
    return { placed: false, reason: "light_unknown" };
  }
  const isUndergroundDark =
    skyLight !== null && skyLight <= 4 && blockLight <= AUTO_TORCH_LIGHT_THRESHOLD;
  const isNightDark =
    (timeOfDay === "night" || timeOfDay === "sunset") && blockLight <= AUTO_TORCH_LIGHT_THRESHOLD - 1;
  const isGeneralDark = skyLight === null && blockLight <= AUTO_TORCH_LIGHT_THRESHOLD - 1;
  if (!isUndergroundDark && !isNightDark && !isGeneralDark) {
    return { placed: false, reason: "bright_enough" };
  }

  if (findNearbyLightSource(bot, origin, 5)) {
    return { placed: false, reason: "nearby_light_exists" };
  }

  const offsets = [
    [0, 0],
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ];
  const prevHeldName = extractCanonicalItemName(bot.heldItem);
  const prevQuickBarSlot = Number.isInteger(bot.quickBarSlot) ? bot.quickBarSlot : null;
  const torchName = extractCanonicalItemName(torchItem);

  for (const [dx, dz] of offsets) {
    const tx = bx + dx;
    const ty = by;
    const tz = bz + dz;
    const targetBlk = bot.blockAt(vec3(tx, ty, tz));
    const groundBlk = bot.blockAt(vec3(tx, ty - 1, tz));
    if (!targetBlk || !TORCH_AIR_BLOCKS.has(normalizeCanonicalItemId(targetBlk.name))) continue;
    if (!isSafeTorchGround(groundBlk)) continue;

    try {
      await bot.equip(torchItem, "hand");
      if (typeof bot.lookAt === "function") {
        try {
          await bot.lookAt(vec3(tx + 0.5, ty, tz + 0.5), true);
        } catch {
          // Ignore lookAt errors
        }
      }
      await bot.placeBlock(groundBlk, vec3(0, 1, 0));
      torchState.lastPlacedAtMs = nowMs;
      torchState.lastPlacedPos = [tx, ty, tz];
      return { placed: true, pos: [tx, ty, tz], item: torchName };
    } catch {
      // Try next offset
    } finally {
      try {
        if (prevHeldName && prevHeldName !== torchName) {
          const restorable = getInventoryItems(bot).find(
            (it) => extractCanonicalItemName(it) === prevHeldName,
          );
          if (restorable) {
            await bot.equip(restorable, "hand");
          } else if (prevQuickBarSlot !== null && typeof bot.setQuickBarSlot === "function") {
            bot.setQuickBarSlot(prevQuickBarSlot);
          }
        } else if (prevQuickBarSlot !== null && typeof bot.setQuickBarSlot === "function") {
          bot.setQuickBarSlot(prevQuickBarSlot);
        }
      } catch {
        // Best-effort main-hand restoration
      }
    }
  }
  return { placed: false, reason: "no_valid_spot" };
}

export function createHazardState() {
  return {
    activeHazard: "",
    lastEscapeAtMs: -Infinity,
  };
}

const NON_SUFFOCATING_EXACT_BLOCKS = new Set([
  "air",
  "cave_air",
  "void_air",
  "water",
  "flowing_water",
  "bubble_column",
  "lava",
  "flowing_lava",
  "fire",
  "soul_fire",
  "powder_snow",
  "cobweb",
  "web",
  "glass",
  "tinted_glass",
  "ice",
  "packed_ice",
  "blue_ice",
  "frosted_ice",
  "glowstone",
  "sea_lantern",
  "beacon",
  "slime_block",
  "honey_block",
  "scaffolding",
  "ladder",
  "vine",
  "glow_lichen",
  "short_grass",
  "grass",
  "tall_grass",
  "fern",
  "large_fern",
  "dead_bush",
  "bush",
  "sweet_berry_bush",
  "cactus",
  "snow",
  "torch",
  "wall_torch",
  "soul_torch",
  "soul_wall_torch",
  "redstone_torch",
  "redstone_wall_torch",
  "lantern",
  "soul_lantern",
  "chain",
  "iron_bars",
  "barrier",
  "piston",
  "sticky_piston",
  "piston_head",
  "chest",
  "trapped_chest",
  "ender_chest",
  "enchanting_table",
  "anvil",
  "chipped_anvil",
  "damaged_anvil",
  "brewing_stand",
  "cauldron",
  "hopper",
  "bell",
  "lectern",
  "composter",
  "stonecutter",
  "grindstone",
  "campfire",
  "soul_campfire",
  "farmland",
  "dirt_path",
  "soul_sand",
  "mud",
  "wheat",
  "carrots",
  "potatoes",
  "beetroots",
  "sugar_cane",
  "bamboo",
]);

const NON_SUFFOCATING_SUFFIXES = [
  "_leaves",
  "_glass",
  "_glass_pane",
  "_slab",
  "_stairs",
  "_fence",
  "_fence_gate",
  "_door",
  "_trapdoor",
  "_wall",
  "_carpet",
  "_banner",
  "_sign",
  "_hanging_sign",
  "_button",
  "_pressure_plate",
  "_bed",
  "_sapling",
  "_rail",
  "_candle",
  "_flower",
  "_tulip",
  "_mushroom",
  "_coral",
  "_fan",
  "_amethyst_bud",
  "_shulker_box",
];

function isSolidOpaqueSuffocatingBlock(blk) {
  if (!blk || typeof blk !== "object") return false;
  const name = normalizeCanonicalItemId(blk.name);
  if (!name || NON_SUFFOCATING_EXACT_BLOCKS.has(name)) return false;
  for (const suffix of NON_SUFFOCATING_SUFFIXES) {
    if (name.endsWith(suffix)) return false;
  }
  if (blk.transparent === true) return false;
  if (blk.boundingBox !== undefined && blk.boundingBox !== "block") return false;
  return true;
}

const HAZARD_ESCAPE_UNSAFE_BLOCKS = new Set([
  "lava",
  "flowing_lava",
  "fire",
  "soul_fire",
  "campfire",
  "soul_campfire",
  "magma_block",
  "cactus",
  "sweet_berry_bush",
  "powder_snow",
  "wither_rose",
]);

const WATER_ESCAPE_BLOCKS = new Set(["water", "flowing_water", "bubble_column"]);

function isPassableEscapeBlock(blk) {
  if (!blk) return true;
  const name = normalizeCanonicalItemId(blk.name);
  if (!name || TORCH_AIR_BLOCKS.has(name)) return true;
  if (HAZARD_ESCAPE_UNSAFE_BLOCKS.has(name)) return false;
  if (blk.boundingBox === "empty") return true;
  return false;
}

function isSolidEscapeGround(blk) {
  if (!blk) return false;
  const name = normalizeCanonicalItemId(blk.name);
  if (!name || TORCH_AIR_BLOCKS.has(name)) return false;
  if (HAZARD_ESCAPE_UNSAFE_BLOCKS.has(name) || WATER_ESCAPE_BLOCKS.has(name)) return false;
  if (blk.boundingBox !== undefined && blk.boundingBox !== "block") return false;
  return true;
}

/**
 * Inspect immediate life-threatening environmental hazards (void fall, lava,
 * suffocation, fire/magma, powder snow, cactus/berry bush, or drowning/low oxygen)
 * for the Layer 0 self-preservation priority stack.
 */
export function detectEnvironmentalHazard(bot) {
  if (!bot) return { hazard: "", severity: 0 };
  const origin = bot.entity?.position;
  let feetBlk = null;
  let headBlk = null;
  let belowBlk = null;
  let feetName = "";
  let headName = "";
  let belowName = "";

  // 1. Void fall detection (y < -64 anywhere, or y < 0 in the_end)
  if (origin && typeof origin.y === "number" && Number.isFinite(origin.y)) {
    const dim = normalizeCanonicalItemId(String(bot.game?.dimension || ""));
    if (origin.y < -64 || (dim === "the_end" && origin.y < 0)) {
      return { hazard: "hazard_void", detail: "void_fall", severity: 3 };
    }
  }

  let bx = 0;
  let by = 0;
  let bz = 0;
  if (origin && typeof bot.blockAt === "function") {
    try {
      bx = Math.floor(origin.x ?? 0);
      by = Math.floor(origin.y ?? 0);
      bz = Math.floor(origin.z ?? 0);
      feetBlk = bot.blockAt(vec3(bx, by, bz));
      headBlk = bot.blockAt(vec3(bx, by + 1, bz));
      belowBlk = bot.blockAt(vec3(bx, by - 1, bz));
      feetName = normalizeCanonicalItemId(feetBlk?.name);
      headName = normalizeCanonicalItemId(headBlk?.name);
      belowName = normalizeCanonicalItemId(belowBlk?.name);
    } catch {
      // Ignore blockAt failures on partial mocks
    }
  }

  // 2. Lava (severity 3)
  const inLava =
    feetName === "lava" ||
    feetName === "flowing_lava" ||
    headName === "lava" ||
    headName === "flowing_lava" ||
    Boolean(bot.entity?.isInLava);
  if (inLava) {
    return { hazard: "hazard_fire", detail: "in_lava", severity: 3 };
  }

  // 3. Suffocation inside solid opaque head block (severity 3)
  if (headBlk && isSolidOpaqueSuffocatingBlock(headBlk)) {
    return { hazard: "hazard_suffocation", detail: "suffocation", severity: 3 };
  }

  // 4. Fire / magma_block / burning (severity 2)
  const onFireMeta =
    Array.isArray(bot.entity?.metadata) &&
    typeof bot.entity.metadata[0] === "number" &&
    (bot.entity.metadata[0] & 0x01) !== 0;
  const onMagma = belowName === "magma_block" || feetName === "magma_block";
  const inFireBlock =
    HAZARD_FIRE_BLOCKS.has(feetName) ||
    HAZARD_FIRE_BLOCKS.has(headName) ||
    onMagma;
  if (bot.entity?.isOnFire === true || onFireMeta || inFireBlock) {
    const detail = onMagma ? "magma_block" : inFireBlock ? "fire_block" : "on_fire";
    return { hazard: "hazard_fire", detail, severity: 2 };
  }

  // 5. Powder snow freezing (severity 2)
  if (feetName === "powder_snow" || headName === "powder_snow") {
    return { hazard: "hazard_freeze", detail: "powder_snow", severity: 2 };
  }

  // 6. Contact hazards: cactus (inside or touching hitbox) & sweet_berry_bush (severity 2)
  if (feetName === "cactus" || headName === "cactus") {
    return { hazard: "hazard_contact", detail: "cactus", severity: 2 };
  }
  if (feetName === "sweet_berry_bush" || headName === "sweet_berry_bush") {
    return { hazard: "hazard_contact", detail: "sweet_berry_bush", severity: 2 };
  }
  if (origin && typeof bot.blockAt === "function") {
    const ox = Number(origin.x ?? 0);
    const oz = Number(origin.z ?? 0);
    const cardinals = [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ];
    for (const [dx, dz] of cardinals) {
      const cx = bx + dx;
      const cz = bz + dz;
      // Actual MC player hitbox touch distance to adjacent block is 0.5 + 0.3 = 0.80
      if (Math.abs(ox - (cx + 0.5)) < 0.82 && Math.abs(oz - (cz + 0.5)) < 0.82) {
        try {
          const adjFeet = normalizeCanonicalItemId(bot.blockAt(vec3(cx, by, cz))?.name);
          const adjHead = normalizeCanonicalItemId(bot.blockAt(vec3(cx, by + 1, cz))?.name);
          if (adjFeet === "cactus" || adjHead === "cactus") {
            return { hazard: "hazard_contact", detail: "cactus", severity: 2 };
          }
        } catch {
          // Ignore partial mock errors
        }
      }
    }
  }

  // 7. Drowning / low oxygen while actually in water (severity 2)
  const feetInWater = WATER_ESCAPE_BLOCKS.has(feetName);
  const headInWater = WATER_ESCAPE_BLOCKS.has(headName);
  const isInWater = headInWater || feetInWater || Boolean(bot.entity?.isInWater);
  const oxygen =
    typeof bot.oxygenLevel === "number" && Number.isFinite(bot.oxygenLevel)
      ? bot.oxygenLevel
      : null;
  if (
    isInWater &&
    ((headInWater && oxygen !== null && oxygen <= 10) ||
      (oxygen !== null && oxygen <= 6))
  ) {
    return { hazard: "hazard_water", detail: "low_oxygen", severity: 2 };
  }

  return { hazard: "", severity: 0 };
}

export const detectEnvironmentHazards = detectEnvironmentalHazard;

/**
 * 8-direction terrain-aware hazard escape planner.
 * Avoids lava, cliffs (>3 drop), fire, cactus, powder snow, and solid walls.
 * Prefers safe shallow water for fire/lava extinguishing (when available) or
 * nearest dry solid land otherwise. Returns `{ x, y, z, kind, score, dist }` or `null`.
 */
export function computeSafeHazardEscape(
  bot,
  hazard = null,
  { maxRadius = 6, minRadius = 1, preferWater = null } = {},
) {
  const origin = bot?.entity?.position;
  if (!origin || typeof bot.blockAt !== "function") return null;

  const effHazard = hazard || detectEnvironmentalHazard(bot);
  const isFireHazard =
    effHazard?.hazard === "hazard_fire" ||
    effHazard?.detail === "in_lava" ||
    effHazard?.detail === "on_fire" ||
    effHazard?.detail === "fire_block";
  const wantWater =
    typeof preferWater === "boolean"
      ? preferWater
      : isFireHazard && effHazard?.detail !== "magma_block";
  const isWaterHazard = effHazard?.hazard === "hazard_water";

  const ox = Math.floor(origin.x ?? 0);
  const oy = Math.floor(origin.y ?? 0);
  const oz = Math.floor(origin.z ?? 0);
  const boundedMaxR = Math.max(2, Math.min(10, Math.floor(maxRadius)));
  const boundedMinR = Math.max(1, Math.min(boundedMaxR, Math.floor(minRadius)));

  const dirs = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
    [1, 1],
    [1, -1],
    [-1, 1],
    [-1, -1],
  ];

  const probeCell = (cx, cz, refY) => {
    for (let sy = refY + 2; sy >= refY - 3; sy -= 1) {
      let below;
      let feet;
      let head;
      try {
        below = bot.blockAt(vec3(cx, sy - 1, cz));
        feet = bot.blockAt(vec3(cx, sy, cz));
        head = bot.blockAt(vec3(cx, sy + 1, cz));
      } catch {
        continue;
      }
      const belowName = normalizeCanonicalItemId(below?.name);
      const feetName = normalizeCanonicalItemId(feet?.name);
      const headName = normalizeCanonicalItemId(head?.name);

      if (
        HAZARD_ESCAPE_UNSAFE_BLOCKS.has(belowName) ||
        HAZARD_ESCAPE_UNSAFE_BLOCKS.has(feetName) ||
        HAZARD_ESCAPE_UNSAFE_BLOCKS.has(headName)
      ) {
        return { blocked: true, fatal: true };
      }

      // Safe shallow water cell (head must be open air so bot does not drown)
      if (
        WATER_ESCAPE_BLOCKS.has(feetName) &&
        TORCH_AIR_BLOCKS.has(headName) &&
        !isSolidOpaqueSuffocatingBlock(head)
      ) {
        return { kind: "water", y: sy, blocked: false };
      }
      if (
        WATER_ESCAPE_BLOCKS.has(belowName) &&
        TORCH_AIR_BLOCKS.has(feetName) &&
        TORCH_AIR_BLOCKS.has(headName)
      ) {
        return { kind: "water", y: sy - 1, blocked: false };
      }

      // Safe dry solid land
      if (
        isSolidEscapeGround(below) &&
        isPassableEscapeBlock(feet) &&
        isPassableEscapeBlock(head) &&
        !WATER_ESCAPE_BLOCKS.has(feetName) &&
        !WATER_ESCAPE_BLOCKS.has(headName)
      ) {
        return { kind: "dry_land", y: sy, blocked: false };
      }
    }
    return { blocked: true, fatal: false };
  };

  const countAdjacentHazards = (cx, cy, cz) => {
    let cnt = 0;
    for (const [dx, dz] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ]) {
      try {
        const nFeet = normalizeCanonicalItemId(bot.blockAt(vec3(cx + dx, cy, cz + dz))?.name);
        const nBelow = normalizeCanonicalItemId(bot.blockAt(vec3(cx + dx, cy - 1, cz + dz))?.name);
        if (HAZARD_ESCAPE_UNSAFE_BLOCKS.has(nFeet) || HAZARD_ESCAPE_UNSAFE_BLOCKS.has(nBelow)) {
          cnt += 1;
        }
      } catch {
        // Ignore
      }
    }
    return cnt;
  };

  let best = null;
  for (const [dx, dz] of dirs) {
    let rayY = oy;
    for (let step = 1; step <= boundedMaxR; step += 1) {
      const cx = ox + dx * step;
      const cz = oz + dz * step;
      const probe = probeCell(cx, cz, rayY);
      if (probe.blocked) {
        // Stop walking this ray through walls, cliffs, or lava pools
        break;
      }
      rayY = probe.y;
      if (step < boundedMinR) continue;
      if (isWaterHazard && probe.kind === "water") continue;

      const dist = Math.hypot(cx - ox, probe.y - oy, cz - oz);
      const adjHazards = countAdjacentHazards(cx, probe.y, cz);
      let score = 0;
      if (probe.kind === "water") {
        score += wantWater ? 75 : -25;
      } else {
        score += isWaterHazard ? 65 : 45;
      }
      score -= adjHazards * 22;
      score -= dist * 2.5;
      score -= Math.abs(probe.y - oy) * 2.0;
      if (isWaterHazard) {
        score += (probe.y - oy) * 5;
      }
      if (!best || score > best.score) {
        best = { x: cx, y: probe.y, z: cz, kind: probe.kind, score, dist };
      }
    }
  }

  return best;
}

/**
 * Use an inventory `water_bucket` beneath the bot's feet to extinguish fire/lava
 * (refuses in `the_nether` where water evaporates), then optionally scoops the water
 * back up and restores the previous main-hand item/hotbar slot.
 */
export async function tryWaterBucketExtinguish(
  bot,
  { pickupAfterMs = 250, allowInNether = false, dimension = null, signal = null } = {},
) {
  if (!bot?.entity?.position) {
    return { ok: false, reason: "bot_not_ready" };
  }
  const dim = normalizeCanonicalItemId(String(dimension ?? bot.game?.dimension ?? ""));
  if (!allowInNether && (dim === "the_nether" || dim === "nether")) {
    return { ok: false, reason: "water_evaporates_in_nether" };
  }
  const bucketItem =
    extractCanonicalItemName(bot.heldItem) === "water_bucket"
      ? bot.heldItem
      : getInventoryItems(bot).find((it) => extractCanonicalItemName(it) === "water_bucket");
  if (!bucketItem) {
    return { ok: false, reason: "no_water_bucket" };
  }
  if (typeof bot.equip !== "function" || typeof bot.activateItem !== "function") {
    return { ok: false, reason: "bucket_use_unavailable" };
  }

  const origin = bot.entity.position;
  const prevHeldName = extractCanonicalItemName(bot.heldItem);
  const prevQuickBarSlot = Number.isInteger(bot.quickBarSlot) ? bot.quickBarSlot : null;
  let scooped = false;

  const lookDown = async () => {
    if (typeof bot.look === "function") {
      try {
        await bot.look(Number.isFinite(bot.entity?.yaw) ? bot.entity.yaw : 0, -Math.PI / 2, true);
        return;
      } catch {
        // Fallback to lookAt
      }
    }
    if (typeof bot.lookAt === "function") {
      try {
        await bot.lookAt(vec3(origin.x ?? 0, (origin.y ?? 0) - 1, origin.z ?? 0), true);
      } catch {
        // Ignore look errors
      }
    }
  };

  try {
    await bot.equip(bucketItem, "hand");
    await lookDown();
    bot.activateItem(false);
    bot.deactivateItem?.();

    if (pickupAfterMs > 0 && !signal?.aborted) {
      const completed = await sleepDropAbortable(pickupAfterMs, signal);
      if (completed && !signal?.aborted) {
        const emptyBucket =
          extractCanonicalItemName(bot.heldItem) === "bucket"
            ? bot.heldItem
            : getInventoryItems(bot).find((it) => extractCanonicalItemName(it) === "bucket");
        if (emptyBucket) {
          try {
            if (extractCanonicalItemName(bot.heldItem) !== "bucket") {
              await bot.equip(emptyBucket, "hand");
            }
            await lookDown();
            bot.activateItem(false);
            bot.deactivateItem?.();
            scooped = true;
          } catch {
            // Best-effort water recovery
          }
        }
      }
    }

    return {
      ok: true,
      extinguished: true,
      scooped,
      pos: [Math.floor(origin.x ?? 0), Math.floor(origin.y ?? 0), Math.floor(origin.z ?? 0)],
    };
  } catch {
    return { ok: false, reason: "water_bucket_failed" };
  } finally {
    try {
      if (prevHeldName && prevHeldName !== "water_bucket" && prevHeldName !== "bucket") {
        const restorable = getInventoryItems(bot).find(
          (it) => extractCanonicalItemName(it) === prevHeldName,
        );
        if (restorable) {
          await bot.equip(restorable, "hand");
        } else if (prevQuickBarSlot !== null && typeof bot.setQuickBarSlot === "function") {
          bot.setQuickBarSlot(prevQuickBarSlot);
        }
      } else if (prevQuickBarSlot !== null && typeof bot.setQuickBarSlot === "function") {
        bot.setQuickBarSlot(prevQuickBarSlot);
      }
    } catch {
      // Best-effort main-hand restoration
    }
  }
}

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

function sleepDropAbortable(ms, signal) {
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
  const eyeY = Math.floor((origin.y ?? 0) + 1.5);
  const footY = Math.floor(origin.y ?? 0);
  let clearSteps = 0;
  for (let d = 1; d <= 4; d += 1) {
    const bx = Math.floor((origin.x ?? 0) - Math.sin(yaw) * d);
    const bz = Math.floor((origin.z ?? 0) - Math.cos(yaw) * d);
    const eyeBlk = bot.blockAt(vec3(bx, eyeY, bz));
    const midBlk = bot.blockAt(vec3(bx, footY + 1, bz));
    const eyeBlocked =
      eyeBlk &&
      eyeBlk.boundingBox === "block" &&
      !TORCH_AIR_BLOCKS.has(normalizeCanonicalItemId(eyeBlk.name));
    const midBlocked =
      midBlk &&
      midBlk.boundingBox === "block" &&
      !TORCH_AIR_BLOCKS.has(normalizeCanonicalItemId(midBlk.name));
    if (eyeBlocked || midBlocked) break;
    clearSteps += 1;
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
  return bestYaw;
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
  const initialFree = collectInventorySnapshot(bot).free_slots;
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
  const awayYaw = chooseSafeTossYaw(bot);
  const tossPitch = 0.30;
  if (typeof bot.look === "function") {
    try {
      await bot.look(awayYaw, tossPitch, true);
    } catch {
      // Best-effort look away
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
      // Best-effort lookAt away
    }
  }

  const tossedByName = new Map();
  let tossedTotal = 0;
  let tossFailed = false;

  for (let i = 0; i < plan.length; i += 1) {
    if (signal?.aborted) break;
    if (i > 0 && typeof targetFreeSlots === "number" && Number.isFinite(targetFreeSlots)) {
      const curFree = collectInventorySnapshot(bot).free_slots;
      if (curFree !== null && curFree >= targetFreeSlots) {
        break;
      }
    }
    const entry = plan[i];
    const itemType =
      entry.item?.type ?? entry.item?.id ?? bot.registry?.itemsByName?.[entry.name]?.id;
    const stackCount = Math.floor(Number(entry.item?.count ?? entry.count));
    const isFullStack = entry.count >= stackCount;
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

  const finalFree = collectInventorySnapshot(bot).free_slots;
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
