import vec3 from "vec3";
import pathfinderPkg from "mineflayer-pathfinder";
import { normalizeCanonicalItemId } from "./protocol.mjs";
import { waitForPlacedBlockConfirm } from "./crafting_station.mjs";
import {
  REPLACEABLE_BLOCKS,
  UNSAFE_GROUND_BLOCKS,
  isBedName,
  isInteractiveGroundBlock,
  placeInventoryItemSafely,
} from "./block_rules.mjs";
import {
  isNearPlayerStructure,
  isPlayerBuildSignatureBlock,
  isProtectedFromModification,
} from "./navigation.mjs";
import { extractCanonicalItemName, getInventoryItems } from "./survival.mjs";

export {
  MIN_HUNT_COUNT,
  MAX_HUNT_COUNT,
  HUNT_SEARCH_RADIUS,
  HUNTABLE_PASSIVE_MOBS,
  PROTECTED_MOBS,
  parseHuntParams,
  isAnimalFencedOrEnclosed,
  executeHuntAction,
} from "./actions_hunt.mjs";

export { BED_SEARCH_RADIUS, executeSleepAction } from "./actions_sleep.mjs";

const { goals } = pathfinderPkg;
const { GoalNear } = goals;

export const SAFE_PLACEABLE_BLOCKS = new Set([
  "torch",
  "soul_torch",
  "lantern",
  "soul_lantern",
  "campfire",
  "soul_campfire",
  "crafting_table",
  "furnace",
  "smoker",
  "blast_furnace",
  "chest",
  "barrel",
  "anvil",
  "chipped_anvil",
  "damaged_anvil",
  "enchanting_table",
  "brewing_stand",
  "composter",
  "smithing_table",
  "stonecutter",
  "grindstone",
  "loom",
  "cartography_table",
  "lectern",
  "bell",
  "bookshelf",
  "obsidian",
  "crying_obsidian",
  "cobblestone",
  "cobbled_deepslate",
  "deepslate",
  "stone",
  "dirt",
  "coarse_dirt",
  "netherrack",
  "glass",
  "oak_planks",
  "spruce_planks",
  "birch_planks",
  "jungle_planks",
  "acacia_planks",
  "dark_oak_planks",
  "mangrove_planks",
  "cherry_planks",
  "pale_oak_planks",
  "bamboo_planks",
  "crimson_planks",
  "warped_planks",
  "oak_door",
  "spruce_door",
  "birch_door",
  "jungle_door",
  "acacia_door",
  "dark_oak_door",
  "crimson_door",
  "warped_door",
  "oak_fence",
  "oak_fence_gate",
  "ladder",
  "scaffolding",
  "hay_block",
]);

export function isSafePlaceableBlock(itemName) {
  const clean = normalizeCanonicalItemId(itemName);
  if (!clean) return false;
  return SAFE_PLACEABLE_BLOCKS.has(clean) || isBedName(clean);
}

export function parsePlaceParams(params) {
  const rawItem = params?.item_name ?? params?.block_type ?? "";
  if (typeof rawItem !== "string") return { error: "invalid_item_name" };
  const itemName = normalizeCanonicalItemId(rawItem);
  if (!itemName) return { error: "invalid_item_name" };
  if (!isSafePlaceableBlock(itemName)) return { error: "block_not_placeable" };

  const hasAnyCoord =
    params?.x !== undefined || params?.y !== undefined || params?.z !== undefined;
  if (hasAnyCoord) {
    const x = Number(params?.x);
    const y = Number(params?.y);
    const z = Number(params?.z);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      return { error: "invalid_coordinates" };
    }
    return { itemName, targetPos: { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) } };
  }
  return { itemName };
}

export async function executePlaceAction(
  bot,
  params,
  { signal = null, gotoGoal = null, ownPlacedPositions = null, onPlacedPos = null } = {},
) {
  const parsed = parsePlaceParams(params);
  if (parsed.error) {
    return { ok: false, reason: parsed.error, summary: `放置参数无效:${parsed.error}` };
  }
  const { itemName, targetPos } = parsed;
  if (!bot || !bot.entity?.position) {
    return { ok: false, reason: "bot_not_ready", summary: "角色尚未就绪" };
  }

  const item = getInventoryItems(bot).find((it) => extractCanonicalItemName(it) === itemName);
  if (!item) {
    return {
      ok: false,
      item_name: itemName,
      reason: "missing_item",
      summary: `背包里没有${itemName}`,
    };
  }

  // Explicit { x, y, z } placement with reach & anti-grief validation
  if (targetPos) {
    if (
      typeof bot.blockAt !== "function" ||
      typeof bot.equip !== "function" ||
      typeof bot.placeBlock !== "function"
    ) {
      return { ok: false, item_name: itemName, reason: "place_unavailable", summary: "当前客户端不支持放置方块" };
    }
    const { x: tx, y: ty, z: tz } = targetPos;
    const distToTarget = () => {
      const o = bot.entity?.position;
      if (!o) return Infinity;
      return Math.hypot(tx + 0.5 - o.x, ty + 0.5 - o.y, tz + 0.5 - o.z);
    };
    if (distToTarget() > 4.5 && typeof gotoGoal === "function") {
      try {
        await gotoGoal(new GoalNear(tx, ty, tz, 2), signal);
      } catch {
        return {
          ok: false,
          item_name: itemName,
          reason: signal?.aborted ? "mc_goal_cancelled" : "target_out_of_reach",
          summary: `无法走到目标放置点(${tx},${ty},${tz})附近`,
        };
      }
    }
    if (signal?.aborted) {
      return { ok: false, item_name: itemName, reason: "mc_goal_cancelled", summary: "放置已取消" };
    }
    if (distToTarget() > 4.5) {
      return {
        ok: false,
        item_name: itemName,
        reason: "target_out_of_reach",
        summary: `目标坐标(${tx},${ty},${tz})超出交互距离`,
      };
    }

    const origin = bot.entity.position;
    const bx = Math.floor(origin.x);
    const by = Math.floor(origin.y);
    const bz = Math.floor(origin.z);
    if (tx === bx && tz === bz && (ty === by || ty === by + 1)) {
      return {
        ok: false,
        item_name: itemName,
        reason: "target_occupied_by_bot",
        summary: "不能在自身碰撞箱位置放置方块",
      };
    }

    const targetBlk = bot.blockAt(vec3(tx, ty, tz));
    const targetName = normalizeCanonicalItemId(targetBlk?.name);
    if (targetBlk && targetName && !REPLACEABLE_BLOCKS.has(targetName)) {
      const isProtected =
        isPlayerBuildSignatureBlock(targetName) ||
        isNearPlayerStructure(bot, [tx, ty, tz], { ignorePositions: ownPlacedPositions });
      return {
        ok: false,
        item_name: itemName,
        reason: isProtected ? "protected_player_structure" : "target_not_replaceable",
        summary: isProtected
          ? `目标坐标(${tx},${ty},${tz})属于已有建筑，禁止覆盖`
          : `目标坐标(${tx},${ty},${tz})已被${targetName}占用`,
      };
    }

    // Anti-grief: reject placing blocks inside/touching player structures unless own-placed
    const isProtectedSpot = isProtectedFromModification(bot, [tx, ty, tz], {
      ignorePositions: ownPlacedPositions,
      checkSelf: true,
    });
    if (isProtectedSpot && params?.allow_near_structure !== true) {
      // Allow safe utility stations/lighting (torch/bed/crafting_table/furnace/chest/obsidian) on empty air if ref is non-interactive,
      // but reject replacing non-air foliage or placing bulk terrain/grief blocks onto player structures.
      const isSafeUtility =
        itemName === "torch" ||
        itemName === "soul_torch" ||
        itemName === "lantern" ||
        itemName === "obsidian" ||
        itemName === "crafting_table" ||
        itemName === "furnace" ||
        itemName === "chest" ||
        isBedName(itemName);
      if (!isSafeUtility || (targetName && targetName !== "air" && targetName !== "cave_air" && targetName !== "void_air")) {
        return {
          ok: false,
          item_name: itemName,
          reason: "protected_player_structure",
          summary: `目标坐标(${tx},${ty},${tz})紧邻玩家建筑，已安全拒绝放置`,
        };
      }
    }

    // Find a valid solid non-interactive reference face among all 6 neighbors (prefer ground below first)
    const refDirs = [
      [0, -1, 0],
      [1, 0, 0],
      [-1, 0, 0],
      [0, 0, 1],
      [0, 0, -1],
      [0, 1, 0],
    ];
    let refBlock = null;
    let faceVec = null;
    for (const [dx, dy, dz] of refDirs) {
      const nb = bot.blockAt(vec3(tx + dx, ty + dy, tz + dz));
      if (!nb) continue;
      const nbName = normalizeCanonicalItemId(nb.name);
      if (!nbName || UNSAFE_GROUND_BLOCKS.has(nbName) || isInteractiveGroundBlock(nbName)) continue;
      if (nb.boundingBox && nb.boundingBox !== "block") continue;
      refBlock = nb;
      faceVec = vec3(-dx, -dy, -dz);
      break;
    }
    if (!refBlock || !faceVec) {
      return {
        ok: false,
        item_name: itemName,
        reason: "no_adjacent_support_block",
        summary: `目标坐标(${tx},${ty},${tz})周围没有可附着的实体方块`,
      };
    }

    try {
      await bot.equip(item, "hand");
      if (typeof bot.lookAt === "function") {
        try {
          await bot.lookAt(vec3(tx + 0.5, ty + 0.5, tz + 0.5), true);
        } catch {
          // Ignore lookAt errors
        }
      }
      await bot.placeBlock(refBlock, faceVec);
      const placedPosTuple = [tx, ty, tz];
      const expected = itemName === "torch" && faceVec.y === 0 ? "wall_torch" : itemName;
      if (!await waitForPlacedBlockConfirm(bot, vec3(...placedPosTuple), expected, { signal, timeoutMs: 450 })) {
        return { ok: false, item_name: itemName, reason: "place_unconfirmed", summary: "未确认目标方块已放置" };
      }
      let explicitHeadPos = null;
      if (isBedName(itemName) && typeof bot.blockAt === "function") {
        for (const [dx, dz] of [
          [1, 0],
          [-1, 0],
          [0, 1],
          [0, -1],
        ]) {
          const nb = bot.blockAt(vec3(tx + dx, ty, tz + dz));
          if (nb && normalizeCanonicalItemId(nb.name) === itemName) {
            explicitHeadPos = [tx + dx, ty, tz + dz];
            break;
          }
        }
      }
      if (isBedName(itemName) && !explicitHeadPos) {
        return { ok: false, item_name: itemName, reason: "incomplete_bed", summary: "未确认完整床位" };
      }
      const placedPositions = explicitHeadPos ? [placedPosTuple, explicitHeadPos] : [placedPosTuple];
      if (typeof onPlacedPos === "function") {
        for (const p of placedPositions) {
          try {
            onPlacedPos(p);
          } catch {
            // Ignore placed-pos callback errors
          }
        }
      }
      return {
        ok: true,
        item_name: itemName,
        placed_pos: placedPosTuple,
        ...(explicitHeadPos ? { bed_head_pos: explicitHeadPos } : {}),
        placed_positions: placedPositions,
        station_pos: { x: tx, y: ty, z: tz },
        summary: `已放置${itemName}(${tx},${ty},${tz})`,
      };
    } catch {
      return {
        ok: false,
        item_name: itemName,
        reason: "place_failed",
        summary: `在(${tx},${ty},${tz})放置${itemName}失败`,
      };
    }
  }

  const placed = await placeInventoryItemSafely(bot, item, {
    requireDouble: isBedName(itemName),
    signal,
  });
  if (!placed.ok) {
    return {
      ok: false,
      item_name: itemName,
      reason: placed.reason,
      summary: `放置${itemName}失败:${placed.reason}`,
    };
  }
  const headPos =
    Array.isArray(placed.headPos) && placed.headPos.length >= 3
      ? [Math.floor(placed.headPos[0]), Math.floor(placed.headPos[1]), Math.floor(placed.headPos[2])]
      : null;
  for (const p of headPos ? [placed.pos, headPos] : [placed.pos]) {
    if (!await waitForPlacedBlockConfirm(bot, vec3(...p), itemName, { signal, timeoutMs: 450 })) {
      return { ok: false, item_name: itemName, reason: "place_unconfirmed", summary: "未确认目标方块已放置" };
    }
  }
  const placedPositions = headPos ? [placed.pos, headPos] : [placed.pos];
  if (typeof onPlacedPos === "function") {
    for (const p of placedPositions) {
      try {
        onPlacedPos(p);
      } catch {
        // Ignore placed-pos callback errors
      }
    }
  }
  return {
    ok: true,
    item_name: itemName,
    placed_pos: placed.pos,
    ...(headPos ? { bed_head_pos: headPos } : {}),
    placed_positions: placedPositions,
    station_pos: { x: placed.pos[0], y: placed.pos[1], z: placed.pos[2] },
    summary: `已放置${itemName}(${placed.pos.join(",")})`,
  };
}
