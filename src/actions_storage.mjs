import vec3 from "vec3";
import pathfinderPkg from "mineflayer-pathfinder";
import { normalizeCanonicalItemId } from "./protocol.mjs";
import { REPLACEABLE_BLOCKS, placeInventoryItemSafely } from "./block_rules.mjs";
import { countPlayerWindowItems, extractCanonicalItemName, getInventoryItems } from "./survival.mjs";
import {
  CRAFTING_TABLE_SEARCH_RADIUS,
  executeCraftAction,
  findNearbyCraftingTable,
  isCrampedEnclosedSpace,
} from "./crafting.mjs";
import {
  CHEST_BLOCK_NAMES,
  CHEST_SEARCH_RADIUS,
  MAX_TRANSFER_COUNT,
  MIN_TRANSFER_COUNT,
  countContainerItemsByName,
  countPotentialPlanksForChest,
  freeOneSlotForChestCraft,
  isChestLidBlocked,
  parseChestParams,
  selectAutoDepositCandidates,
  summarizeContainerItems,
} from "./storage_candidates.mjs";

export {
  CHEST_SEARCH_RADIUS,
  MAX_TRANSFER_COUNT,
  MIN_TRANSFER_COUNT,
  parseChestParams,
  selectAutoDepositCandidates,
} from "./storage_candidates.mjs";

export { GIVE_MAX_DISTANCE, executeGiveAction, parseGiveParams } from "./actions_give.mjs";

const { goals } = pathfinderPkg;
const { GoalNear } = goals;

export async function executeChestAction(
  bot,
  params,
  {
    signal = null,
    gotoGoal = null,
    inShelter = false,
    isUnreachableFn = null,
    markUnreachableFn = null,
    verifyCraftSync = null,
    craftSyncTimeoutMs = 450,
    onPlacedPos = null,
  } = {},
) {
  const parsed = parseChestParams(params);
  if (parsed.error) {
    return { ok: false, reason: parsed.error, summary: `箱子参数无效:${parsed.error}` };
  }
  const { mode, itemName, count, explicitCount, chestPos } = parsed;
  if (!bot || !bot.entity?.position) {
    return { ok: false, reason: "bot_not_ready", summary: "角色尚未就绪" };
  }

  const openFn =
    typeof bot.openContainer === "function"
      ? (blk) => bot.openContainer(blk)
      : typeof bot.openChest === "function"
        ? (blk) => bot.openChest(blk)
        : null;
  if (!openFn) {
    return { ok: false, reason: "chest_unavailable", summary: "当前客户端不支持箱子交互" };
  }

  // Gather ALL nearby chests/barrels, sorted by distance, filtering blacklisted & blocked-lid chests
  const chestCandidates = [];
  let hadBlockedChest = false;
  if (typeof bot.findBlocks === "function" && typeof bot.blockAt === "function") {
    const found =
      bot.findBlocks({
        matching: (b) => Boolean(b && CHEST_BLOCK_NAMES.has(normalizeCanonicalItemId(b.name))),
        point: bot.entity.position,
        maxDistance: CHEST_SEARCH_RADIUS,
        count: 12,
      }) || [];
    const origin = bot.entity.position;
    const seen = new Set();
    for (const p of found) {
      const blk = bot.blockAt(p);
      if (!blk || !CHEST_BLOCK_NAMES.has(normalizeCanonicalItemId(blk.name))) continue;
      const bp = blk.position ?? p;
      const cpos = [Math.floor(bp.x), Math.floor(bp.y), Math.floor(bp.z)];
      // A known camp chest must never overflow into a neighbour's container.
      if (chestPos && cpos.some((n, i) => n !== chestPos[i])) continue;
      const key = cpos.join(",");
      if (seen.has(key)) continue;
      seen.add(key);
      if (typeof isUnreachableFn === "function" && isUnreachableFn(bp)) continue;
      if (isChestLidBlocked(bot, blk)) {
        hadBlockedChest = true;
        continue;
      }
      const dist = Math.hypot(bp.x - origin.x, bp.y - origin.y, bp.z - origin.z);
      chestCandidates.push({ block: blk, cpos, dist, placed: false, crafted: false });
    }
    chestCandidates.sort((a, b) => a.dist - b.dist);
  }

  const placedPositions = [];
  const placedPosKeys = new Set();
  const recordChestPlacedPos = (pos) => {
    if (!pos) return;
    const x = Math.floor(Number(Array.isArray(pos) ? pos[0] : pos.x));
    const y = Math.floor(Number(Array.isArray(pos) ? pos[1] : pos.y));
    const z = Math.floor(Number(Array.isArray(pos) ? pos[2] : pos.z));
    if (![x, y, z].every(Number.isFinite)) return;
    const key = `${x},${y},${z}`;
    if (!placedPosKeys.has(key)) {
      placedPosKeys.add(key);
      placedPositions.push([x, y, z]);
      if (typeof onPlacedPos === "function") {
        try {
          onPlacedPos([x, y, z]);
        } catch {
          // Ignore placed-pos callback errors
        }
      }
    }
  };

  const tryPlaceNewChestForDeposit = async () => {
    if (mode !== "deposit") return null;
    let craftedChest = false;
    let chestItem = getInventoryItems(bot).find((it) =>
      CHEST_BLOCK_NAMES.has(extractCanonicalItemName(it)),
    );
    if (
      !chestItem &&
      !isCrampedEnclosedSpace(bot, { inShelter }) &&
      typeof bot.craft === "function" &&
      typeof bot.recipesFor === "function"
    ) {
      const { counts, totalPotentialPlanks } = countPotentialPlanksForChest(bot);
      const hasTable =
        (counts.get("crafting_table") ?? 0) > 0 ||
        Boolean(findNearbyCraftingTable(bot, CRAFTING_TABLE_SEARCH_RADIUS, { isUnreachableFn }));
      const neededPlanks = hasTable ? 8 : 12;
      if (totalPotentialPlanks >= neededPlanks) {
        const emptyBeforeCraft =
          typeof bot?.inventory?.emptySlotCount === "function"
            ? bot.inventory.emptySlotCount()
            : null;
        if (emptyBeforeCraft === 0) {
          await freeOneSlotForChestCraft(bot, {
            signal,
            inShelter,
            neededPlanks,
            needTable: !hasTable,
          });
          if (signal?.aborted) return { aborted: true };
        }
        const craftOpts = {
          gotoFn: gotoGoal,
          autoEquip: false,
          signal,
          isUnreachableFn,
          markUnreachableFn,
          verifyCraftSync,
          craftSyncTimeoutMs,
          inShelter,
          onPlacedPos: recordChestPlacedPos,
        };
        let craftRes = await executeCraftAction(bot, { item_name: "chest", count: 1 }, craftOpts);
        if (craftRes?.placed_table && craftRes.station_pos) {
          recordChestPlacedPos(craftRes.station_pos);
        }
        if (craftRes?.aborted) {
          return { aborted: true };
        }
        // Multi-step log -> planks -> crafting_table -> chest can still consume the 1 freed slot;
        // if inventory_full persists, safely free 1 additional slot and retry once.
        if (!craftRes?.ok && craftRes?.reason === "inventory_full") {
          const freedMore = await freeOneSlotForChestCraft(bot, {
            signal,
            inShelter,
            neededPlanks,
            needTable: !hasTable,
          });
          if (signal?.aborted) return { aborted: true };
          if (freedMore) {
            craftRes = await executeCraftAction(bot, { item_name: "chest", count: 1 }, craftOpts);
            if (craftRes?.placed_table && craftRes.station_pos) {
              recordChestPlacedPos(craftRes.station_pos);
            }
            if (craftRes?.aborted) {
              return { aborted: true };
            }
          }
        }
        if (craftRes?.ok) {
          craftedChest = true;
          chestItem = getInventoryItems(bot).find((it) =>
            CHEST_BLOCK_NAMES.has(extractCanonicalItemName(it)),
          );
        }
      }
    }
    if (chestItem) {
      const placed = await placeInventoryItemSafely(bot, chestItem, { signal });
      if (placed.ok) {
        recordChestPlacedPos(placed.pos);
        return {
          block: placed.block,
          cpos: placed.pos,
          dist: 1,
          placed: true,
          crafted: craftedChest,
        };
      }
    }
    return null;
  };

  if (!chestPos && chestCandidates.length === 0 && mode === "deposit") {
    const newChest = await tryPlaceNewChestForDeposit();
    if (newChest?.aborted) {
      return { ok: false, mode, reason: "mc_goal_cancelled", summary: "箱子交互已取消" };
    }
    if (newChest) chestCandidates.push(newChest);
  }

  if (chestCandidates.length === 0) {
    return {
      ok: false,
      mode,
      reason: hadBlockedChest ? "chest_lid_blocked" : "no_chest_nearby",
      summary: hadBlockedChest ? "附近箱子顶部被实心方块遮挡无法打开" : "附近未找到箱子或木桶",
    };
  }

  // Helper to walk to & verify reach (<= 4.5) for a candidate chest
  const walkToChest = async (cpos) => {
    if (typeof gotoGoal === "function") {
      try {
        await gotoGoal(new GoalNear(cpos[0], cpos[1], cpos[2], 3), signal);
      } catch {
        if (signal?.aborted) return { ok: false, aborted: true };
        if (typeof markUnreachableFn === "function") {
          markUnreachableFn(vec3(cpos[0], cpos[1], cpos[2]));
        }
        return { ok: false, reason: "chest_unreachable" };
      }
    }
    if (signal?.aborted) return { ok: false, aborted: true };
    const origin = bot.entity?.position;
    if (origin) {
      const dist = Math.hypot(cpos[0] - origin.x, cpos[1] - origin.y, cpos[2] - origin.z);
      if (Number.isFinite(dist) && dist > 4.5) {
        if (typeof markUnreachableFn === "function") {
          markUnreachableFn(vec3(cpos[0], cpos[1], cpos[2]));
        }
        return { ok: false, reason: "chest_unreachable" };
      }
    }
    return { ok: true };
  };

  const toChestPosObj = (cpos) => ({ x: cpos[0], y: cpos[1], z: cpos[2] });

  // Track cumulative progress across candidate chests (supports overflowing full chests to next chest!)
  let totalMoved = 0;
  let movedName = itemName;
  const depositedByName = new Map();
  let lastUsedCpos = chestCandidates[0].cpos;
  let lastChestSummary = [];
  let lastPlaced = false;
  let lastCrafted = false;
  let lastFailReason = "";
  let hadChestFullError = false;
  let remainingSpecific = count;

  for (const cand of chestCandidates) {
    if (signal?.aborted) {
      return { ok: false, mode, reason: "mc_goal_cancelled", summary: "箱子交互已取消" };
    }
    const cpos = cand.cpos;
    const walk = await walkToChest(cpos);
    if (walk.aborted) {
      return { ok: false, mode, reason: "mc_goal_cancelled", summary: "箱子交互已取消" };
    }
    if (!walk.ok) {
      lastFailReason = walk.reason;
      continue;
    }

    let container = null;
    try {
      const current = bot.blockAt(vec3(...cpos));
      if (!current || current.name !== cand.block.name || isChestLidBlocked(bot, current)) {
        lastFailReason = "chest_changed";
        continue;
      }
      container = await openFn(current);
      if (!container) {
        lastFailReason = "chest_open_failed";
        continue;
      }

      const transfer = async (item, name, qty) => {
        const before = countContainerItemsByName(container).get(name) ?? 0;
        const carried = countPlayerWindowItems(bot, container).get(name) ?? 0;
        await container[mode](item.type, item.metadata ?? null, qty);
        const after = countContainerItemsByName(container).get(name) ?? 0;
        const remaining = countPlayerWindowItems(bot, container).get(name) ?? 0;
        const sign = mode === "deposit" ? 1 : -1;
        // A second player moving a stack can change the container while
        // nothing changes on our side. Require both sides of the transfer.
        return Math.max(0, Math.min(qty, sign * (after - before), sign * (carried - remaining)));
      };

      if (mode === "inspect") {
        const chestSummary = summarizeContainerItems(container);
        return {
          ok: true,
          mode,
          chest_pos: cpos,
          station_pos: toChestPosObj(cpos),
          chest_summary: chestSummary,
          summary:
            chestSummary.length > 0
              ? `箱子内容:${chestSummary.slice(0, 6).join(",")}`
              : "箱子目前是空的",
        };
      }

      if (mode === "deposit") {
        if (typeof container.deposit !== "function") {
          lastFailReason = "chest_deposit_unavailable";
          continue;
        }
        let movedHere = 0;
        let chestHitFull = false;
        if (itemName) {
          for (const it of getInventoryItems(bot)) {
            if (remainingSpecific <= 0 || signal?.aborted) break;
            if (extractCanonicalItemName(it) !== itemName) continue;
            const qty = Math.min(remainingSpecific, Math.floor(Number(it.count ?? 1)));
            if (qty <= 0) continue;
            try {
              const confirmed = await transfer(it, itemName, qty);
              if (!confirmed) { lastFailReason = "transfer_unconfirmed"; break; }
              movedHere += confirmed;
              totalMoved += confirmed;
              depositedByName.set(itemName, (depositedByName.get(itemName) ?? 0) + confirmed);
              remainingSpecific -= confirmed;
            } catch {
              chestHitFull = true;
              hadChestFullError = true;
              break;
            }
          }
        } else {
          const existingContainerCounts = countContainerItemsByName(container);
          const autoCandidates = selectAutoDepositCandidates(bot, { existingContainerCounts });
          for (const entry of autoCandidates) {
            if (signal?.aborted) break;
            const qty = explicitCount ? Math.min(count, entry.count) : entry.count;
            if (qty <= 0) continue;
            try {
              const confirmed = await transfer(entry.item, entry.name, qty);
              if (!confirmed) { lastFailReason = "transfer_unconfirmed"; break; }
              movedHere += confirmed;
              totalMoved += confirmed;
              depositedByName.set(entry.name, (depositedByName.get(entry.name) ?? 0) + confirmed);
              if (!movedName) movedName = entry.name;
            } catch {
              chestHitFull = true;
              hadChestFullError = true;
              break;
            }
          }
        }

        lastUsedCpos = cpos;
        lastChestSummary = summarizeContainerItems(container);
        if (cand.placed) lastPlaced = true;
        if (cand.crafted) lastCrafted = true;

        // If chest hit full and we still have items left to deposit, try overflowing into next nearby chest!
        if (chestHitFull) {
          const moreToDeposit = itemName
            ? remainingSpecific > 0 &&
              getInventoryItems(bot).some((it) => extractCanonicalItemName(it) === itemName)
            : selectAutoDepositCandidates(bot).length > 0;
          if (moreToDeposit) {
            lastFailReason = "chest_full";
            continue;
          }
        }

        // Done depositing into this chest
        break;
      }

      // mode === "withdraw"
      if (typeof container.withdraw !== "function") {
        lastFailReason = "chest_withdraw_unavailable";
        continue;
      }
      const rawItems =
        typeof container.containerItems === "function"
          ? container.containerItems()
          : Array.isArray(container.slots)
            ? container.slots.slice(0, container.inventoryStart ?? 27).filter(Boolean)
            : [];
      let movedHere = 0;
      for (const it of rawItems) {
        if (remainingSpecific <= 0 || signal?.aborted) break;
        if (extractCanonicalItemName(it) !== itemName) continue;
        const qty = Math.min(remainingSpecific, Math.floor(Number(it.count ?? 1)));
        if (qty <= 0) continue;
        const confirmed = await transfer(it, itemName, qty);
        if (!confirmed) { lastFailReason = "transfer_unconfirmed"; break; }
        movedHere += confirmed;
        totalMoved += confirmed;
        remainingSpecific -= confirmed;
      }
      lastUsedCpos = cpos;
      lastChestSummary = summarizeContainerItems(container);
      if (remainingSpecific <= 0) {
        break;
      }
      if (movedHere === 0 && !lastFailReason) {
        lastFailReason = "item_not_in_chest";
      }
    } catch {
      lastFailReason = "chest_interaction_failed";
    } finally {
      if (container && typeof container.close === "function") {
        try {
          container.close();
        } catch {
          // Ignore close errors
        }
      }
    }
  }

  if (mode === "deposit") {
    if (totalMoved <= 0) {
      const reason = hadChestFullError
        ? "chest_full"
        : lastFailReason === "chest_unreachable" ||
            lastFailReason === "chest_open_failed" ||
            lastFailReason === "chest_interaction_failed" ||
            lastFailReason === "chest_changed" ||
            lastFailReason === "transfer_unconfirmed" ||
            lastFailReason === "chest_deposit_unavailable"
          ? lastFailReason
          : itemName
            ? "item_not_in_inventory"
            : "nothing_to_deposit";
      return {
        ok: false,
        mode,
        item_name: itemName,
        ...(lastPlaced ? { placed_chest: true } : {}),
        ...(placedPositions.length > 0 ? { placed_positions: placedPositions.slice() } : {}),
        chest_pos: lastUsedCpos,
        station_pos: toChestPosObj(lastUsedCpos),
        chest_summary: lastChestSummary,
        reason,
        summary:
          reason === "chest_full"
            ? "附近箱子已满，无法存入更多物资"
            : reason === "chest_unreachable"
              ? "无法走到箱子旁"
              : reason === "transfer_unconfirmed" || reason === "chest_changed"
                ? "无法确认箱子和背包的物品变化"
              : itemName
                ? `背包里没有${itemName}可存入`
                : "背包里没有多余物资可存入",
      };
    }
    const depositedEntries = Array.from(depositedByName.entries());
    const firstMovedName = depositedEntries[0]?.[0] || movedName;
    const depositSummary =
      depositedEntries.length > 1
        ? `已存入箱子:${depositedEntries.map(([n, q]) => `${n}:${q}`).join(",")}（共${totalMoved}）`
        : `已存入箱子${firstMovedName ? `:${firstMovedName}` : ""}x${totalMoved}`;
    return {
      ok: true,
      mode,
      item_name: firstMovedName,
      moved_count: totalMoved,
      ...(itemName && explicitCount && totalMoved < count ? { partial: true, requested_count: count } : {}),
      deposited_items: depositedEntries.map(([n, q]) => `${n}:${q}`),
      placed_chest: lastPlaced,
      ...(lastCrafted ? { crafted_chest: true } : {}),
      ...(placedPositions.length > 0 ? { placed_positions: placedPositions.slice() } : {}),
      chest_pos: lastUsedCpos,
      station_pos: toChestPosObj(lastUsedCpos),
      chest_summary: lastChestSummary,
      summary: depositSummary,
    };
  }

  if (mode === "withdraw") {
    if (totalMoved <= 0) {
      const reason = lastFailReason || "item_not_in_chest";
      return {
        ok: false,
        mode,
        item_name: itemName,
        chest_pos: lastUsedCpos,
        station_pos: toChestPosObj(lastUsedCpos),
        chest_summary: lastChestSummary,
        reason,
        summary:
          reason === "chest_unreachable"
            ? "无法走到箱子旁"
            : reason === "transfer_unconfirmed" || reason === "chest_changed"
              ? "无法确认箱子和背包的物品变化"
              : `箱子里没有${itemName}`,
      };
    }
    return {
      ok: true,
      mode,
      item_name: itemName,
      moved_count: totalMoved,
      ...(itemName && explicitCount && totalMoved < count ? { partial: true, requested_count: count } : {}),
      chest_pos: lastUsedCpos,
      station_pos: toChestPosObj(lastUsedCpos),
      chest_summary: lastChestSummary,
      summary: `已从箱子取出${itemName}x${totalMoved}`,
    };
  }

  return {
    ok: false,
    mode,
    chest_pos: lastUsedCpos,
    station_pos: toChestPosObj(lastUsedCpos),
    reason: lastFailReason || "chest_interaction_failed",
    summary: "箱子交互失败",
  };
}
