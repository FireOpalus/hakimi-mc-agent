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

const INVENTORY_PRIORITY_EXACT = new Set([
  "shield",
  "bow",
  "crossbow",
  "trident",
  "mace",
  "arrow",
  "spectral_arrow",
  "shears",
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
  "chicken",
  "wheat",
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

export function pickBestSafeFood(bot, { health = null } = {}) {
  let best = null;
  let bestScore = -Infinity;
  for (const item of getInventoryItems(bot)) {
    if (!isSafeFoodItem(item, bot)) continue;
    const name = extractCanonicalItemName(item);
    let score = Object.hasOwn(SAFE_FOOD_SCORES, name)
      ? SAFE_FOOD_SCORES[name]
      : Number(bot?.registry?.foodsByName?.[name]?.effectiveQuality ?? 3);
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

export function shouldTriggerAutoEat(health, food) {
  if (typeof food !== "number" || !Number.isFinite(food)) return false;
  if (food <= 14) return true;
  if (typeof health === "number" && Number.isFinite(health) && health <= 14 && food < 20) {
    return true;
  }
  return false;
}

export async function performAutoEat(
  bot,
  lockState,
  { health = null, eatTimeoutMs = DEFAULT_EAT_TIMEOUT_MS, onBeforeEat = null } = {},
) {
  if (!bot || !lockState) return { ate: false, reason: "no_bot" };
  if (lockState.eating) return { ate: false, reason: "already_eating" };

  const foodItem = pickBestSafeFood(bot, { health });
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
    const boundedTimeout = Math.max(20, Number.isFinite(eatTimeoutMs) ? eatTimeoutMs : DEFAULT_EAT_TIMEOUT_MS);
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

export async function autoEquipBestGear(bot, { includeShield = true } = {}) {
  if (!bot || !bot.inventory || typeof bot.equip !== "function") return [];

  const equipped = [];
  const current = collectEquipmentSnapshot(bot);
  const items = getInventoryItems(bot);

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
    const candidate = bestBySlot.get(slotKey);
    if (!candidate) continue;
    const curRank = getArmorInfo(current[slotKey])?.rank ?? 0;
    if (candidate.rank > curRank) {
      try {
        await bot.equip(candidate.item, candidate.dest);
        equipped.push(candidate.name);
      } catch {
        // Ignore individual armor equip failures
      }
    }
  }

  if (includeShield && current.off_hand !== "shield") {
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
    if (!floatState.floating) {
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

/**
 * Inspect immediate life-threatening environmental hazards (lava/fire/magma or
 * drowning/low oxygen) for the Layer 0 self-preservation priority stack.
 */
export function detectEnvironmentalHazard(bot) {
  if (!bot) return { hazard: "", severity: 0 };
  const origin = bot.entity?.position;
  let feetName = "";
  let headName = "";
  let belowName = "";

  if (origin && typeof bot.blockAt === "function") {
    try {
      const bx = Math.floor(origin.x ?? 0);
      const by = Math.floor(origin.y ?? 0);
      const bz = Math.floor(origin.z ?? 0);
      feetName = normalizeCanonicalItemId(bot.blockAt(vec3(bx, by, bz))?.name);
      headName = normalizeCanonicalItemId(bot.blockAt(vec3(bx, by + 1, bz))?.name);
      belowName = normalizeCanonicalItemId(bot.blockAt(vec3(bx, by - 1, bz))?.name);
    } catch {
      // Ignore blockAt failures on partial mocks
    }
  }

  const inLava =
    feetName === "lava" ||
    feetName === "flowing_lava" ||
    headName === "lava" ||
    headName === "flowing_lava" ||
    Boolean(bot.entity?.isInLava);
  if (inLava) {
    return { hazard: "hazard_fire", detail: "in_lava", severity: 3 };
  }

  const onFireMeta =
    Array.isArray(bot.entity?.metadata) &&
    typeof bot.entity.metadata[0] === "number" &&
    (bot.entity.metadata[0] & 0x01) !== 0;
  const inFireBlock =
    HAZARD_FIRE_BLOCKS.has(feetName) ||
    HAZARD_FIRE_BLOCKS.has(headName) ||
    belowName === "magma_block";
  if (bot.entity?.isOnFire === true || onFireMeta || inFireBlock) {
    return { hazard: "hazard_fire", detail: inFireBlock ? "fire_block" : "on_fire", severity: 2 };
  }

  const feetInWater =
    feetName === "water" || feetName === "flowing_water" || feetName === "bubble_column";
  const headInWater =
    headName === "water" || headName === "flowing_water" || headName === "bubble_column";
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
  "wheat_seeds",
  "beetroot_seeds",
  "pumpkin_seeds",
  "melon_seeds",
  "torchflower_seeds",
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

export const JUNK_DROP_QUOTAS = Object.freeze({
  dirt: 64,
  cobblestone: 128,
  sand: 32,
  red_sand: 32,
});

export function isProtectedFromDropJunk(name, item = null, bot = null) {
  const clean = normalizeCanonicalItemId(name);
  if (!clean) return true;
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
    name.endsWith("_sapling") ||
    name.endsWith("_leaves") ||
    name.endsWith("_button") ||
    name.endsWith("_pressure_plate")
  ) {
    return { tier: 1, keep: 0 };
  }
  if (JUNK_DROP_FILLER_STONE.has(name)) {
    return { tier: 2, keep: preserveFillerName && name === preserveFillerName ? 16 : 0 };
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
