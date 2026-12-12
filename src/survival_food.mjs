import {
  SAFE_FOOD_SCORES,
  TOXIC_FOODS,
  extractCanonicalItemName,
  getInventoryItems,
} from "./survival_inventory.mjs";

export const DEFAULT_EAT_TIMEOUT_MS = 4000;
export const LOW_FOOD_THRESHOLD = 2;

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
