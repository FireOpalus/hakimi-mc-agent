import vec3 from "vec3";
import pathfinderPkg from "mineflayer-pathfinder";
import { normalizeCanonicalItemId, normalizePlayerId } from "./protocol.mjs";
import { countPlayerWindowItems, extractCanonicalItemName, getInventoryItems } from "./survival.mjs";
import { MAX_TRANSFER_COUNT, MIN_TRANSFER_COUNT } from "./storage_candidates.mjs";

const { goals } = pathfinderPkg;
const { GoalNear } = goals;

export const GIVE_MAX_DISTANCE = 24;

export function parseGiveParams(params) {
  const targetPlayer = normalizePlayerId(params?.target_player ?? params?.player ?? "");
  if (!targetPlayer) return { error: "invalid_target_player" };

  const rawItem = params?.item_name ?? "";
  if (typeof rawItem !== "string") return { error: "invalid_item_name" };
  const itemName = normalizeCanonicalItemId(rawItem);
  if (!itemName) return { error: "invalid_item_name" };

  const rawCount = params?.count === undefined ? 1 : params.count;
  if (
    typeof rawCount !== "number" ||
    !Number.isInteger(rawCount) ||
    rawCount < MIN_TRANSFER_COUNT ||
    rawCount > MAX_TRANSFER_COUNT
  ) {
    return { error: "invalid_give_count" };
  }
  return { targetPlayer, itemName, count: rawCount };
}

export async function executeGiveAction(
  bot,
  params,
  { signal = null, gotoGoal = null, allowedPlayers = null } = {},
) {
  const parsed = parseGiveParams(params);
  if (parsed.error) {
    return { ok: false, reason: parsed.error, summary: `递物参数无效:${parsed.error}` };
  }
  const { targetPlayer, itemName, count } = parsed;
  if (!bot || !bot.entity?.position) {
    return { ok: false, reason: "bot_not_ready", summary: "角色尚未就绪" };
  }
  if (
    allowedPlayers &&
    allowedPlayers.size > 0 &&
    !allowedPlayers.has(targetPlayer.toLowerCase())
  ) {
    return {
      ok: false,
      target_player: targetPlayer,
      item_name: itemName,
      reason: "player_not_allowed",
      summary: `目标玩家${targetPlayer}不在允许列表`,
    };
  }

  const playerEntry =
    bot.players?.[targetPlayer] ||
    Object.values(bot.players || {}).find(
      (p) =>
        p &&
        typeof p.username === "string" &&
        p.username.toLowerCase() === targetPlayer.toLowerCase(),
    );
  const resolvedPlayerName = normalizePlayerId(playerEntry?.username || targetPlayer) || targetPlayer;
  const targetEntity = playerEntry?.entity;
  if (!targetEntity?.position) {
    return {
      ok: false,
      target_player: targetPlayer,
      item_name: itemName,
      reason: "player_not_found",
      summary: `附近未找到玩家${targetPlayer}`,
    };
  }

  const origin = bot.entity.position;
  const initDist = Math.hypot(
    targetEntity.position.x - origin.x,
    targetEntity.position.y - origin.y,
    targetEntity.position.z - origin.z,
  );
  if (!Number.isFinite(initDist) || initDist > GIVE_MAX_DISTANCE) {
    return {
      ok: false,
      target_player: targetPlayer,
      item_name: itemName,
      reason: "player_too_far",
      summary: `玩家${targetPlayer}距离过远`,
    };
  }

  const totalHave = countPlayerWindowItems(bot).get(itemName) || 0;
  if (totalHave <= 0) {
    return {
      ok: false,
      target_player: targetPlayer,
      item_name: itemName,
      reason: "item_not_in_inventory",
      summary: `背包里没有${itemName}`,
    };
  }

  if (typeof bot.toss !== "function") {
    return { ok: false, reason: "toss_unavailable", summary: "当前客户端不支持丢出物品" };
  }

  if (initDist > 3.0 && typeof gotoGoal === "function") {
    try {
      await gotoGoal(
        new GoalNear(targetEntity.position.x, targetEntity.position.y, targetEntity.position.z, 2),
        signal,
      );
    } catch {
      return {
        ok: false,
        target_player: targetPlayer,
        item_name: itemName,
        reason: signal?.aborted ? "mc_goal_cancelled" : "player_unreachable",
        summary: `无法走到${targetPlayer}身边`,
      };
    }
  }
  if (signal?.aborted) {
    return { ok: false, reason: "mc_goal_cancelled", summary: "递物已取消" };
  }

  // Re-verify actual distance to target player (<= 5m) after gotoGoal before tossing items
  const curOrigin = bot.entity?.position;
  const curTargetPos = targetEntity?.position;
  const postDist =
    curOrigin && curTargetPos
      ? Math.hypot(
          curTargetPos.x - curOrigin.x,
          curTargetPos.y - curOrigin.y,
          curTargetPos.z - curOrigin.z,
        )
      : Infinity;
  if (!Number.isFinite(postDist) || postDist > 5.0) {
    return {
      ok: false,
      target_player: resolvedPlayerName,
      item_name: itemName,
      reason: "player_too_far",
      summary: `未能走近玩家${resolvedPlayerName}（距离${Number.isFinite(postDist) ? postDist.toFixed(1) : "?"}m），已取消丢出物品`,
    };
  }

  if (typeof bot.lookAt === "function" && targetEntity.position) {
    try {
      await bot.lookAt(
        vec3(targetEntity.position.x, targetEntity.position.y + 1.4, targetEntity.position.z),
        true,
      );
    } catch {
      // Ignore lookAt errors
    }
  }

  if (signal?.aborted) return { ok: false, reason: "mc_goal_cancelled", summary: "递物已取消" };
  const currentPlayer = Object.values(bot.players || {}).find(p => p?.entity === targetEntity);
  const target = currentPlayer?.entity?.position;
  const here = bot.entity?.position;
  if (!target || !here || targetEntity.isValid === false ||
      !(Math.hypot(target.x - here.x, target.y - here.y, target.z - here.z) <= 5)) {
    return { ok: false, reason: "player_too_far", summary: "目标玩家已经离开，已取消递物" };
  }
  const before = countPlayerWindowItems(bot).get(itemName) || 0;
  const first = getInventoryItems(bot).find(it => extractCanonicalItemName(it) === itemName);
  if (!first || !before) {
    return { ok: false, reason: "item_not_in_inventory", summary: "递物前背包已变化" };
  }
  const requested = Math.min(before, count);
  try {
    await bot.toss(first.type, first.metadata ?? null, requested);
  } catch {
    return {
      ok: false,
      target_player: targetPlayer,
      item_name: itemName,
      reason: "toss_failed",
      summary: `递出${itemName}失败`,
    };
  }

  const remaining = countPlayerWindowItems(bot).get(itemName) || 0;
  const actualCount = Math.min(requested, Math.max(0, before - remaining));
  if (!actualCount) {
    return { ok: false, reason: "transfer_unconfirmed", given_count: 0, summary: "未确认物品离开背包" };
  }
  return {
    ok: true,
    partial: actualCount < count,
    requested_count: count,
    target_player: resolvedPlayerName,
    item_name: itemName,
    given_count: actualCount,
    summary: `已向${resolvedPlayerName}丢出 ${itemName}x${actualCount}，未确认拾取`,
  };
}
