import vec3 from "vec3";
import { normalizeCanonicalItemId, normalizeDimension } from "./protocol.mjs";
import {
  REPLACEABLE_BLOCKS,
  UNSAFE_GROUND_BLOCKS,
  checkHarvestToolTier,
  sleepAbortable,
} from "./block_rules.mjs";
import { isNearPlayerStructure, isPlayerBuildSignatureBlock } from "./navigation.mjs";
import { extractCanonicalItemName, getInventoryItems } from "./survival.mjs";

export const SHELTER_CAP_BLOCKS = new Set([
  "dirt",
  "coarse_dirt",
  "rooted_dirt",
  "mud",
  "moss_block",
  "granite",
  "diorite",
  "andesite",
  "tuff",
  "sandstone",
  "netherrack",
  "stone",
  "cobblestone",
  "cobbled_deepslate",
  "oak_planks",
  "spruce_planks",
  "birch_planks",
  "jungle_planks",
  "acacia_planks",
  "dark_oak_planks",
  "mangrove_planks",
  "cherry_planks",
]);

export const SHELTER_CAP_PRIORITY = new Map([
  ["dirt", 1],
  ["coarse_dirt", 2],
  ["rooted_dirt", 2],
  ["mud", 2],
  ["moss_block", 2],
  ["granite", 3],
  ["diorite", 3],
  ["andesite", 3],
  ["tuff", 3],
  ["sandstone", 3],
  ["netherrack", 3],
  ["stone", 4],
  ["cobblestone", 5],
  ["cobbled_deepslate", 5],
]);

export const SHELTER_DIGGABLE_TERRAIN = new Set([
  "dirt",
  "grass_block",
  "coarse_dirt",
  "podzol",
  "rooted_dirt",
  "mud",
  "packed_mud",
  "moss_block",
  "mycelium",
  "stone",
  "cobblestone",
  "andesite",
  "diorite",
  "granite",
  "tuff",
  "calcite",
  "dripstone_block",
  "deepslate",
  "cobbled_deepslate",
  "gravel",
  "sand",
  "red_sand",
  "sandstone",
  "red_sandstone",
  "terracotta",
  "red_terracotta",
  "clay",
  "snow_block",
  "netherrack",
  "soul_sand",
  "soul_soil",
  "basalt",
  "blackstone",
  "coal_ore",
  "copper_ore",
  "deepslate_coal_ore",
  "deepslate_copper_ore",
]);

export const SHELTER_FIRE_LAVA_HAZARDS = new Set([
  "lava",
  "flowing_lava",
  "fire",
  "soul_fire",
  "magma_block",
  "cactus",
]);

export const SHELTER_HAZARD_BLOCKS = new Set([
  "water",
  "flowing_water",
  "lava",
  "flowing_lava",
  "fire",
  "soul_fire",
  "magma_block",
  "cactus",
  "powder_snow",
  "bubble_column",
]);

export const SHELTER_CARDINAL_OFFSETS = Object.freeze([
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
]);

export function createShelterState() {
  return {
    active: false,
    exitPending: false,
    exitAttempts: 0,
    nextExitMs: 0,
    dimension: "",
    owned: new Map(),
    capPos: null,
    holePos: null,
    surfaceY: null,
    aboveGround: false,
    placedBlocks: [],
  };
}

export function shelterDimension(bot) {
  return normalizeDimension(bot.game?.dimension || "overworld");
}

// Cramped space is a crafting constraint, never proof of safety or ownership.
// Missing chunks, an open roof, a single gap or a displaced bot invalidate cover.
export function checkShelter(bot, state, { discover = false } = {}) {
  const p = bot?.entity?.position;
  if (!state || (!discover && !state.active && !state.exitPending)) return false;
  if (!p || !bot.blockAt) return (state.active = false);
  const pos = [Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)];
  const [x, y, z] = pos;
  const dim = shelterDimension(bot);
  if ((state.dimension && state.dimension !== dim) ||
      (state.holePos && state.holePos.some((v, i) => v !== pos[i]))) {
    Object.assign(state, createShelterState());
    return false;
  }
  if (state.exitPending) return false;
  let sealed = false;
  try {
    const at = (dx, dy, dz) => bot.blockAt(vec3(x + dx, y + dy, z + dz));
    const clear = (block) => block && !isHazardousBlock(block) &&
      (REPLACEABLE_BLOCKS.has(block.name) || block.boundingBox === "empty");
    sealed = !bot.entity.isInWater && clear(at(0, 0, 0)) && clear(at(0, 1, 0)) &&
      isSolidNonHazardWall(at(0, -1, 0)) && isSolidNonHazardWall(at(0, 2, 0)) &&
      SHELTER_CARDINAL_OFFSETS.every(([dx, dz]) =>
        isSolidNonHazardWall(at(dx, 0, dz)) && isSolidNonHazardWall(at(dx, 1, dz)));
    if (discover && sealed) {
      // A naturally sealed shaft can be recovered after reconnect. A room in
      // someone's build must never activate dawn excavation.
      sealed = ![0, 1, 2].some(dy =>
        isPlayerBuildSignatureBlock(at(0, dy, 0)?.name) ||
        isNearPlayerStructure(bot, [x, y + dy, z]));
    }
  } catch {
    // An unloaded cell cannot establish cover.
  }
  if (sealed) {
    state.dimension = dim;
    state.holePos = pos;
    state.capPos = [x, y + 2, z];
    state.surfaceY ??= y + 3;
  } else if (state.active && state.holePos) {
    state.exitPending = true;
  }
  state.active = sealed;
  return sealed;
}

// A coordinate in the generic own-position cache is insufficient authority to
// remove a build block. Only a confirmed placement in this shelter qualifies.
export async function placeShelterBlock(bot, state, ref, face, pos, item, signal) {
  const dim = shelterDimension(bot);
  const name = extractCanonicalItemName(item);
  const before = bot.blockAt(vec3(...pos));
  if (signal?.aborted || !before || !REPLACEABLE_BLOCKS.has(before.name) ||
      !SHELTER_CAP_BLOCKS.has(name) || (state.dimension && state.dimension !== dim)) {
    throw new Error("shelter_placement_unsafe");
  }
  await bot.placeBlock(ref, face);
  const placed = bot.blockAt(vec3(...pos));
  if (signal?.aborted || dim !== shelterDimension(bot) || placed?.name !== name) {
    throw new Error("shelter_placement_unconfirmed");
  }
  state.dimension = dim;
  state.owned.set(pos.join(","), name);
}

export function parseShelterParams(params) {
  const rawMode = params?.mode === undefined || params?.mode === "" ? "auto" : params.mode;
  if (typeof rawMode !== "string") return { error: "invalid_shelter_mode" };
  const mode = rawMode.trim().toLowerCase();
  if (mode !== "enter" && mode !== "exit" && mode !== "auto") {
    return { error: "invalid_shelter_mode" };
  }
  return { mode };
}

export function isHazardousBlock(blk) {
  if (!blk) return false;
  return SHELTER_HAZARD_BLOCKS.has(normalizeCanonicalItemId(blk.name));
}

export function isSolidNonHazardWall(blk) {
  if (!blk) return false;
  const name = normalizeCanonicalItemId(blk.name);
  if (!name || UNSAFE_GROUND_BLOCKS.has(name) || SHELTER_HAZARD_BLOCKS.has(name)) return false;
  return !REPLACEABLE_BLOCKS.has(name) && blk.boundingBox !== "empty";
}

/**
 * Wait briefly for gravity settlement (`onGround === true`) before calling `bot.dig()`
 * so Mineflayer does not compute and lock a 5x airborne digging penalty when a pathfinder
 * goal resolves mid-fall or mid-jump.
 */
export async function waitForStableGround(
  bot,
  { signal = null, timeoutMs = 650, pollMs = 35 } = {},
) {
  if (!bot?.entity || typeof bot.entity.onGround !== "boolean") return true;
  if (bot.entity.isInWater) return false;
  if (bot.entity.onGround === true) return true;
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (Date.now() < deadline) {
    if (signal?.aborted) return false;
    if (bot.entity.isInWater) return false;
    if (bot.entity.onGround === true) {
      return true;
    }
    const okWait = await sleepAbortable(Math.max(10, pollMs), signal);
    if (!okWait) return false;
  }
  return bot.entity.onGround === true;
}

export async function waitForShaftLanding(
  bot,
  targetFootY,
  { signal = null, timeoutMs = 1400, pollMs = 40 } = {},
) {
  // Only poll gravity settlement when the runtime exposes real physics onGround state.
  if (typeof bot.entity?.onGround !== "boolean") return true;
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (Date.now() < deadline) {
    if (signal?.aborted) return false;
    const curY = Number(bot.entity?.position?.y);
    if (Number.isFinite(curY) && curY <= targetFootY + 0.15 && bot.entity.onGround === true) {
      if (pollMs > 0) {
        await sleepAbortable(Math.min(120, pollMs * 3), signal);
      }
      return true;
    }
    const okWait = await sleepAbortable(Math.max(10, pollMs), signal);
    if (!okWait) return false;
  }
  const finalY = Number(bot.entity?.position?.y);
  return Number.isFinite(finalY) && finalY <= targetFootY + 0.25;
}

export function pickBestCapItem(bot) {
  const items = getInventoryItems(bot).filter((it) =>
    SHELTER_CAP_BLOCKS.has(extractCanonicalItemName(it)),
  );
  if (items.length === 0) return null;
  // Prefer harvestable pure natural blocks (dirt/granite) over cobblestone/planks so sealing
  // never burns crafting planks or plants player-build aura blocks inside the bot's own pit.
  const capRank = (it) => {
    const name = extractCanonicalItemName(it);
    const harvestPenalty = checkHarvestToolTier(bot, name).ok ? 0 : 100;
    const baseRank = SHELTER_CAP_PRIORITY.get(name) ?? (name.endsWith("_planks") ? 20 : 10);
    return harvestPenalty + baseRank;
  };
  items.sort((a, b) => capRank(a) - capRank(b));
  return items[0];
}

export function countCapBlocks(bot) {
  let total = 0;
  for (const it of getInventoryItems(bot)) {
    if (SHELTER_CAP_BLOCKS.has(extractCanonicalItemName(it))) {
      total += Math.max(0, Math.floor(Number(it.count ?? 1)));
    }
  }
  return total;
}

export function canStandAtShelterSpot(bot, cx, cy, cz) {
  const f = bot.blockAt(vec3(cx, cy, cz));
  const h = bot.blockAt(vec3(cx, cy + 1, cz));
  const g = bot.blockAt(vec3(cx, cy - 1, cz));
  const fOk = !f || REPLACEABLE_BLOCKS.has(normalizeCanonicalItemId(f.name));
  const hOk = !h || REPLACEABLE_BLOCKS.has(normalizeCanonicalItemId(h.name));
  return fOk && hOk && !isHazardousBlock(f) && !isHazardousBlock(h) && isSolidNonHazardWall(g);
}

export function isProtectedShelterDigTarget(bot, blk, posTuple, ownPlacedPositions = null) {
  const name = normalizeCanonicalItemId(blk?.name);
  if (!name) return false;
  const pos = blk?.position || posTuple;
  if (name === "cobblestone" || name === "cobbled_deepslate") {
    if (
      isPlayerBuildSignatureBlock(name, pos, ownPlacedPositions) ||
      isNearPlayerStructure(bot, pos, { ignorePositions: ownPlacedPositions })
    ) {
      return true;
    }
  }
  return isNearPlayerStructure(bot, pos, { ignorePositions: ownPlacedPositions });
}

export function validateDeepShaft(bot, sx, sy, sz, ownPlacedPositions = null) {
  const b1 = bot.blockAt(vec3(sx, sy - 1, sz));
  const b2 = bot.blockAt(vec3(sx, sy - 2, sz));
  const b3 = bot.blockAt(vec3(sx, sy - 3, sz));
  const floor4 = bot.blockAt(vec3(sx, sy - 4, sz));
  const digTargets = [b1, b2, b3];
  for (let i = 0; i < digTargets.length; i += 1) {
    const blk = digTargets[i];
    const name = normalizeCanonicalItemId(blk?.name);
    if (!name || !SHELTER_DIGGABLE_TERRAIN.has(name)) {
      return {
        ok: false,
        reason: "unsafe_shelter_ground",
        summary: "脚下非自然泥土/石质地面，跳过挖坑以防破坏建筑",
      };
    }
    if (isProtectedShelterDigTarget(bot, blk, [sx, sy - 1 - i, sz], ownPlacedPositions)) {
      return {
        ok: false,
        reason: "protected_player_structure",
        summary: "脚下临近或属于玩家建筑，禁止挖掩体破坏建筑",
      };
    }
    const tierCheck = checkHarvestToolTier(bot, name);
    if (!tierCheck.ok) {
      return {
        ok: false,
        reason: "tool_tier_too_low",
        required_tool: tierCheck.requiredTool,
        summary: `脚下是${name}，需要至少${tierCheck.requiredTool}才能挖掩体`,
      };
    }
  }
  if (!isSolidNonHazardWall(floor4)) {
    return {
      ok: false,
      reason: "unsafe_shelter_ground",
      summary: "脚下可能中空或临近危险方块，放弃挖掩体",
    };
  }
  for (const dy of [-1, -2, -3]) {
    for (const [dx, dz] of SHELTER_CARDINAL_OFFSETS) {
      const sideBlk = bot.blockAt(vec3(sx + dx, sy + dy, sz + dz));
      if (isHazardousBlock(sideBlk) || (dy < -1 && !isSolidNonHazardWall(sideBlk))) {
        return {
          ok: false,
          reason: "unsafe_shelter_ground",
          summary: "周边存在水域或岩浆，放弃挖掩体",
        };
      }
    }
  }
  const anchorCandidates = [];
  for (const [dx, dz] of SHELTER_CARDINAL_OFFSETS) {
    const wall = bot.blockAt(vec3(sx + dx, sy - 1, sz + dz));
    if (isSolidNonHazardWall(wall)) {
      anchorCandidates.push({ dx, dz, face: vec3(-dx, 0, -dz) });
    }
  }
  if (anchorCandidates.length === 0) {
    return {
      ok: false,
      reason: "no_shelter_wall_anchor",
      summary: "周围缺少可封顶的实体侧壁",
    };
  }
  return {
    ok: true,
    depth: 3,
    digTargets,
    anchorCandidates,
    rimCandidates: [],
    capY: sy - 1,
    footY: sy - 3,
  };
}

export function validateShallowShaft(bot, sx, sy, sz, ownPlacedPositions = null) {
  const b1 = bot.blockAt(vec3(sx, sy - 1, sz));
  const b2 = bot.blockAt(vec3(sx, sy - 2, sz));
  const floor3 = bot.blockAt(vec3(sx, sy - 3, sz));
  const digTargets = [b1, b2];
  for (let i = 0; i < digTargets.length; i += 1) {
    const blk = digTargets[i];
    const name = normalizeCanonicalItemId(blk?.name);
    if (!name || !SHELTER_DIGGABLE_TERRAIN.has(name)) {
      return { ok: false, reason: "unsafe_shelter_ground" };
    }
    if (isProtectedShelterDigTarget(bot, blk, [sx, sy - 1 - i, sz], ownPlacedPositions)) {
      return { ok: false, reason: "protected_player_structure" };
    }
    const tierCheck = checkHarvestToolTier(bot, name);
    if (!tierCheck.ok) {
      return {
        ok: false,
        reason: "tool_tier_too_low",
        required_tool: tierCheck.requiredTool,
      };
    }
  }
  if (!isSolidNonHazardWall(floor3)) {
    return { ok: false, reason: "unsafe_shelter_ground" };
  }
  // At feet level (sy - 2), require all 4 solid non-hazard walls.
  // At head level (sy - 1), allow up to 2 open replaceable walls on slopes if we can patch them.
  const patchWalls = [];
  for (const [dx, dz] of SHELTER_CARDINAL_OFFSETS) {
    const lowerSide = bot.blockAt(vec3(sx + dx, sy - 2, sz + dz));
    if (isHazardousBlock(lowerSide) || !isSolidNonHazardWall(lowerSide)) {
      return { ok: false, reason: "unsafe_shelter_ground" };
    }
    const upperSide = bot.blockAt(vec3(sx + dx, sy - 1, sz + dz));
    if (isHazardousBlock(upperSide)) {
      return { ok: false, reason: "unsafe_shelter_ground" };
    }
    if (!isSolidNonHazardWall(upperSide)) {
      const upperName = normalizeCanonicalItemId(upperSide?.name);
      if (upperSide && upperName && !REPLACEABLE_BLOCKS.has(upperName)) {
        return { ok: false, reason: "unsafe_shelter_ground" };
      }
      patchWalls.push({ dx, dz });
    }
  }
  if (patchWalls.length > 2) {
    return { ok: false, reason: "unsafe_shelter_ground" };
  }
  // Roof cap sits at (sx, sy, sz). Either attach directly to an existing solid wall at sy,
  // or place 1 rim anchor block at (sx+dx, sy, sz+dz) on top of solid ground (sx+dx, sy-1, sz+dz).
  const anchorCandidates = [];
  const rimCandidates = [];
  for (const [dx, dz] of SHELTER_CARDINAL_OFFSETS) {
    const wallAtSurface = bot.blockAt(vec3(sx + dx, sy, sz + dz));
    if (isSolidNonHazardWall(wallAtSurface)) {
      anchorCandidates.push({ dx, dz, face: vec3(-dx, 0, -dz) });
    } else {
      const wallName = normalizeCanonicalItemId(wallAtSurface?.name);
      const rimGround = bot.blockAt(vec3(sx + dx, sy - 1, sz + dz));
      if (
        (!wallAtSurface || !wallName || REPLACEABLE_BLOCKS.has(wallName)) &&
        isSolidNonHazardWall(rimGround)
      ) {
        rimCandidates.push({ dx, dz, face: vec3(-dx, 0, -dz) });
      }
    }
  }
  const baseCapBlocksNeeded = anchorCandidates.length > 0 ? 1 : 2;
  if (
    (anchorCandidates.length === 0 && rimCandidates.length === 0) ||
    countCapBlocks(bot) < baseCapBlocksNeeded + patchWalls.length
  ) {
    return { ok: false, reason: "no_shelter_wall_anchor" };
  }
  return {
    ok: true,
    depth: 2,
    digTargets,
    anchorCandidates,
    rimCandidates,
    patchWalls,
    capY: sy,
    footY: sy - 2,
  };
}

export function findNearbyShelterSpots(
  bot,
  originX,
  originY,
  originZ,
  validator,
  { maxRadius = 6, maxCandidates = 3 } = {},
) {
  const found = [];
  for (let r = 1; r <= maxRadius; r += 1) {
    for (let dx = -r; dx <= r; dx += 1) {
      for (let dz = -r; dz <= r; dz += 1) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
        for (const dy of [0, -1, 1]) {
          const cx = originX + dx;
          const cy = originY + dy;
          const cz = originZ + dz;
          if (!canStandAtShelterSpot(bot, cx, cy, cz)) continue;
          const check = validator(cx, cy, cz);
          if (check.ok) {
            found.push({ x: cx, y: cy, z: cz, dist: Math.hypot(dx, dy, dz), plan: check });
          }
        }
      }
    }
    if (found.length >= maxCandidates) break;
  }
  found.sort((a, b) => a.dist - b.dist);
  return found.slice(0, maxCandidates);
}

export function findNearestDryShelterStandSpot(bot, originX, originY, originZ, maxRadius = 8) {
  let drySpot = null;
  for (let r = 1; r <= maxRadius && !drySpot; r += 1) {
    for (let dx = -r; dx <= r; dx += 1) {
      for (let dz = -r; dz <= r; dz += 1) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
        for (const dy of [0, 1, -1, 2]) {
          const cx = originX + dx;
          const cy = originY + dy;
          const cz = originZ + dz;
          if (!canStandAtShelterSpot(bot, cx, cy, cz)) continue;
          const dist = Math.hypot(dx, dy, dz);
          if (!drySpot || dist < drySpot.dist) {
            drySpot = { x: cx, y: cy, z: cz, dist };
          }
        }
      }
    }
  }
  return drySpot;
}

export function hasImmediateFireOrLavaHazard(bot, cx, cy, cz) {
  for (let dx = -1; dx <= 1; dx += 1) {
    for (let dz = -1; dz <= 1; dz += 1) {
      for (const dy of [-2, -1, 0, 1, 2]) {
        const blk = bot.blockAt(vec3(cx + dx, cy + dy, cz + dz));
        const name = normalizeCanonicalItemId(blk?.name);
        if (name && SHELTER_FIRE_LAVA_HAZARDS.has(name)) {
          return true;
        }
      }
    }
  }
  return false;
}

export async function tryBuildAboveGroundBunker(
  bot,
  cx,
  cy,
  cz,
  { state, signal = null, ownPlacedPositions = null, onPlacedPos = null } = {},
) {
  if (signal?.aborted) return null;
  if (hasImmediateFireOrLavaHazard(bot, cx, cy, cz)) return null;
  if (isNearPlayerStructure(bot, [cx, cy, cz], { ignorePositions: ownPlacedPositions })) return null;
  const floorBlk = bot.blockAt(vec3(cx, cy - 1, cz));
  if (!isSolidNonHazardWall(floorBlk)) return null;
  const capSpot = bot.blockAt(vec3(cx, cy + 2, cz));
  const capSpotName = normalizeCanonicalItemId(capSpot?.name);
  if (capSpot && capSpotName && !REPLACEABLE_BLOCKS.has(capSpotName)) {
    return null;
  }

  const placedPositions = [];
  const recordPlaced = (pos) => {
    placedPositions.push(pos);
    if (typeof onPlacedPos === "function") {
      try {
        onPlacedPos(pos);
      } catch {
        // Ignore callback errors
      }
    }
  };
  const isReplaceableOrEmpty = (blk) => {
    if (!blk) return true;
    const n = normalizeCanonicalItemId(blk.name);
    return !n || REPLACEABLE_BLOCKS.has(n);
  };

  const placeOneBlock = async (refBlk, faceVec, targetPos) => {
    const item = pickBestCapItem(bot);
    if (!item || signal?.aborted) return false;
    await bot.equip(item, "hand");
    if (typeof bot.lookAt === "function") {
      try {
        await bot.lookAt(vec3(targetPos[0] + 0.5, targetPos[1] + 0.5, targetPos[2] + 0.5), true);
      } catch {
        // Ignore lookAt errors
      }
    }
    await placeShelterBlock(bot, state, refBlk, faceVec, targetPos, item, signal);
    recordPlaced(targetPos);
    return true;
  };

  // Option A: attach roof cap at (cx, cy+2, cz) directly to an existing solid wall at cy+2
  let roofPlaced = false;
  for (const [dx, dz] of SHELTER_CARDINAL_OFFSETS) {
    const wall = bot.blockAt(vec3(cx + dx, cy + 2, cz + dz));
    if (!isSolidNonHazardWall(wall)) continue;
    try {
      if (await placeOneBlock(wall, vec3(-dx, 0, -dz), [cx, cy + 2, cz])) {
        roofPlaced = true;
        break;
      }
    } catch {
      // Try next wall
    }
  }

  // Option B: build a side pillar (cy..cy+2) on a solid cardinal floor, then cap (cx, cy+2, cz)
  if (!roofPlaced && countCapBlocks(bot) >= 2) {
    for (const [dx, dz] of SHELTER_CARDINAL_OFFSETS) {
      const px = cx + dx;
      const pz = cz + dz;
      const pFloor = bot.blockAt(vec3(px, cy - 1, pz));
      if (!isSolidNonHazardWall(pFloor)) continue;
      const b0 = bot.blockAt(vec3(px, cy, pz));
      const b1 = bot.blockAt(vec3(px, cy + 1, pz));
      const b2 = bot.blockAt(vec3(px, cy + 2, pz));
      if (isHazardousBlock(b0) || isHazardousBlock(b1) || isHazardousBlock(b2)) continue;
      const need0 = !isSolidNonHazardWall(b0);
      const need1 = !isSolidNonHazardWall(b1);
      const need2 = !isSolidNonHazardWall(b2);
      if (
        (need0 && !isReplaceableOrEmpty(b0)) ||
        (need1 && !isReplaceableOrEmpty(b1)) ||
        (need2 && !isReplaceableOrEmpty(b2))
      ) {
        continue;
      }
      const needed = (need0 ? 1 : 0) + (need1 ? 1 : 0) + (need2 ? 1 : 0) + 1;
      if (countCapBlocks(bot) < needed) continue;

      try {
        let support = pFloor;
        if (need0) {
          await placeOneBlock(support, vec3(0, 1, 0), [px, cy, pz]);
          support = bot.blockAt(vec3(px, cy, pz)) || { name: "dirt", position: vec3(px, cy, pz), boundingBox: "block" };
        } else {
          support = b0;
        }
        if (need1) {
          await placeOneBlock(support, vec3(0, 1, 0), [px, cy + 1, pz]);
          support = bot.blockAt(vec3(px, cy + 1, pz)) || { name: "dirt", position: vec3(px, cy + 1, pz), boundingBox: "block" };
        } else {
          support = b1;
        }
        if (need2) {
          await placeOneBlock(support, vec3(0, 1, 0), [px, cy + 2, pz]);
          support = bot.blockAt(vec3(px, cy + 2, pz)) || { name: "dirt", position: vec3(px, cy + 2, pz), boundingBox: "block" };
        } else {
          support = b2;
        }
        if (!await placeOneBlock(support, vec3(-dx, 0, -dz), [cx, cy + 2, cz])) continue;
        roofPlaced = true;
        break;
      } catch {
        // Try next cardinal direction
      }
    }
  }

  if (!roofPlaced) return null;

  // Best-effort side shield walls at cy & cy+1 around bot if spare cap blocks remain
  for (const [dx, dz] of SHELTER_CARDINAL_OFFSETS) {
    if (signal?.aborted || countCapBlocks(bot) < 1) break;
    const wx = cx + dx;
    const wz = cz + dz;
    const wFloor = bot.blockAt(vec3(wx, cy - 1, wz));
    if (!isSolidNonHazardWall(wFloor)) continue;
    const w0 = bot.blockAt(vec3(wx, cy, wz));
    let baseSupport = w0;
    if (!isSolidNonHazardWall(w0) && isReplaceableOrEmpty(w0) && !isHazardousBlock(w0)) {
      try {
        if (await placeOneBlock(wFloor, vec3(0, 1, 0), [wx, cy, wz])) {
          baseSupport = bot.blockAt(vec3(wx, cy, wz)) || { name: "dirt", position: vec3(wx, cy, wz), boundingBox: "block" };
        }
      } catch {
        continue;
      }
    }
    if (countCapBlocks(bot) >= 1 && isSolidNonHazardWall(baseSupport)) {
      const w1 = bot.blockAt(vec3(wx, cy + 1, wz));
      if (!isSolidNonHazardWall(w1) && isReplaceableOrEmpty(w1) && !isHazardousBlock(w1)) {
        try {
          await placeOneBlock(baseSupport, vec3(0, 1, 0), [wx, cy + 1, wz]);
        } catch {
          // Optional upper wall
        }
      }
    }
  }

  state.active = true;
  state.aboveGround = true;
  state.capPos = [cx, cy + 2, cz];
  state.holePos = [cx, cy, cz];
  state.surfaceY = cy;
  state.placedBlocks = placedPositions;
  if (!checkShelter(bot, state)) {
    return { ok: false, mode: "enter", sheltered: false, reason: "shelter_incomplete",
      placed_positions: placedPositions, summary: "顶棚尚未完全围合，保持警戒" };
  }
  return {
    ok: true,
    mode: "enter",
    sheltered: true,
    above_ground: true,
    shelter_pos: state.holePos,
    cap_pos: state.capPos,
    placed_positions: placedPositions,
    summary: `地面不适合深挖，已在(${state.holePos.join(",")})搭好头顶防幻翼应急顶棚与掩体`,
  };
}
