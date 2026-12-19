import { normalizeCanonicalItemId } from "./protocol.mjs";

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

export const EQUIPMENT_SLOTS = Object.freeze([
  "main_hand",
  "off_hand",
  "head",
  "chest",
  "legs",
  "feet",
]);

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

// Mineflayer mirrors the container's player slots back to bot.inventory on
// close. Inspect those live slots while the window is still open.
export function countPlayerWindowItems(bot, window = null) {
  const items = Array.isArray(window?.slots) && Number.isInteger(window.inventoryStart) &&
      Number.isInteger(window.inventoryEnd)
    ? window.slots.slice(window.inventoryStart, window.inventoryEnd)
    : getInventoryItems(bot);
  const counts = new Map();
  for (const it of items) {
    const name = it && extractCanonicalItemName(it);
    if (name) counts.set(name, (counts.get(name) || 0) + (Number(it.count) || 0));
  }
  return counts;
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

// Remaining, unenchanted uses. A held stack is already in inventory.items().
// Older registries can omit or throw on damage; unknown is not a broken tool.
export function remainingPickaxeUses(bot) {
  if (!bot?.inventory || (typeof bot.inventory.items !== "function" &&
      !Array.isArray(bot.inventory.slots))) return null;
  let total = 0;
  for (const item of getInventoryItems(bot)) {
    if (!extractCanonicalItemName(item).endsWith("_pickaxe")) continue;
    try {
      const max = item.maxDurability ?? bot.registry?.items?.[item.type]?.maxDurability;
      const used = item.durabilityUsed;
      if (!Number.isSafeInteger(max) || max < 1 || !Number.isSafeInteger(used) || used < 0) return null;
      total += Math.max(0, max - used);
    } catch {
      return null;
    }
  }
  return Math.min(total, 100000);
}

export function canSpendPickOnTravel(bot, entryY) {
  const uses = remainingPickaxeUses(bot);
  if (uses === null) return true;
  const y = Math.floor(bot.entity?.position?.y ?? 63);
  const depth = (Number.isFinite(entryY) ? entryY : 63) - y;
  return uses > Math.max(24, 3 * depth + 6);
}

export function collectInventorySnapshot(bot) {
  const equipment = collectEquipmentSnapshot(bot);
  if (!bot || !bot.inventory || typeof bot.inventory !== "object") {
    return {
      equipment,
      inventory_summary: [],
      inventory_counts: null,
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
    // A full survival inventory has at most 36 distinct stacks. The display
    // summary may omit a crucial one-count tool in an otherwise full pack.
    inventory_counts: counts.size <= 36 ? Object.fromEntries(counts) : null,
    free_slots: freeSlots,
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
