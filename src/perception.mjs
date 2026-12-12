import vec3 from "vec3";
import {
  normalizeCanonicalItemId,
  normalizeDimension,
  normalizePlayerId,
  sanitizeMcText,
} from "./protocol.mjs";
import {
  collectInventorySnapshot,
  countSafeFood,
  createAutoTorchState,
  createEmptyEquipment,
  extractCanonicalItemName,
  getInventoryItems,
  hasTorchInInventory,
  isWearingGoldArmor,
} from "./survival.mjs";
import { HAZARD_AVOID_BLOCKS } from "./navigation.mjs";
import { isBedName } from "./block_rules.mjs";
import {
  WATER_BLOCK_NAMES,
  isEndermanProvoked,
  isEntityLineOfSightBlocked,
  observeEndermanBehavior,
} from "./combat.mjs";

export const LIQUID_OR_AIR_GROUND = new Set([
  "water",
  "flowing_water",
  "bubble_column",
  "lava",
  "flowing_lava",
  "air",
  "cave_air",
  "void_air",
]);

export const DRY_AIR_PASSABLE = new Set([
  "air",
  "cave_air",
  "void_air",
  "short_grass",
  "grass",
  "tall_grass",
  "short_dry_grass",
  "tall_dry_grass",
  "fern",
  "large_fern",
  "snow",
  "leaf_litter",
  "pink_petals",
  "wildflowers",
  "dandelion",
  "poppy",
]);

export const SKY_TRANSPARENT_BLOCKS = new Set([
  "air",
  "cave_air",
  "void_air",
  "water",
  "flowing_water",
  "bubble_column",
  "glass",
  "tinted_glass",
  "ice",
  "snow",
  "vine",
  "glow_lichen",
  "short_grass",
  "grass",
  "tall_grass",
  "torch",
  "wall_torch",
  "soul_torch",
  "soul_wall_torch",
]);

export const NEARBY_RESOURCE_BLOCKS = new Set([
  "oak_log",
  "spruce_log",
  "birch_log",
  "jungle_log",
  "acacia_log",
  "dark_oak_log",
  "mangrove_log",
  "cherry_log",
  "pale_oak_log",
  "crimson_stem",
  "warped_stem",
  "stone",
  "cobblestone",
  "deepslate",
  "coal_ore",
  "deepslate_coal_ore",
  "iron_ore",
  "deepslate_iron_ore",
  "copper_ore",
  "deepslate_copper_ore",
  "gold_ore",
  "deepslate_gold_ore",
  "redstone_ore",
  "deepslate_redstone_ore",
  "lapis_ore",
  "deepslate_lapis_ore",
  "diamond_ore",
  "deepslate_diamond_ore",
  "emerald_ore",
  "deepslate_emerald_ore",
  "ancient_debris",
  "nether_quartz_ore",
  "nether_gold_ore",
  "obsidian",
  "nether_portal",
  "end_portal_frame",
  "glowstone",
  "soul_sand",
  "nether_wart",
  "crafting_table",
  "furnace",
  "smoker",
  "blast_furnace",
  "chest",
  "trapped_chest",
  "barrel",
  "hay_block",
  "wheat",
  "pumpkin",
  "melon",
  "sugar_cane",
]);

export const HIGH_PRIORITY_RESOURCE_BLOCKS = new Set([
  "coal_ore",
  "deepslate_coal_ore",
  "iron_ore",
  "deepslate_iron_ore",
  "copper_ore",
  "deepslate_copper_ore",
  "gold_ore",
  "deepslate_gold_ore",
  "redstone_ore",
  "deepslate_redstone_ore",
  "lapis_ore",
  "deepslate_lapis_ore",
  "diamond_ore",
  "deepslate_diamond_ore",
  "emerald_ore",
  "deepslate_emerald_ore",
  "ancient_debris",
  "nether_quartz_ore",
  "nether_gold_ore",
  "obsidian",
  "nether_portal",
  "end_portal_frame",
  "glowstone",
  "nether_wart",
  "crafting_table",
  "furnace",
  "smoker",
  "blast_furnace",
  "chest",
  "trapped_chest",
  "barrel",
  "hay_block",
  "wheat",
  "pumpkin",
  "melon",
  "sugar_cane",
]);

export const RARE_BLOCKS = new Set([
  "diamond_ore",
  "deepslate_diamond_ore",
  "ancient_debris",
  "emerald_ore",
  "deepslate_emerald_ore",
  "spawner",
  "end_portal_frame",
]);

export const DEFAULT_MINE_BLOCKS = [
  "diamond_ore",
  "deepslate_diamond_ore",
  "ancient_debris",
  "iron_ore",
  "deepslate_iron_ore",
  "gold_ore",
  "deepslate_gold_ore",
  "coal_ore",
  "deepslate_coal_ore",
  "nether_quartz_ore",
  "stone",
  "deepslate",
];

export const DEFAULT_GATHER_BLOCKS = [
  "oak_log",
  "birch_log",
  "spruce_log",
  "jungle_log",
  "acacia_log",
  "dark_oak_log",
  "mangrove_log",
  "cherry_log",
  "pale_oak_log",
  "crimson_stem",
  "warped_stem",
  "coal_ore",
  "stone",
];

export function roundCoord(v) {
  const num = Number(v);
  if (!Number.isFinite(num)) return 0;
  return Math.round(num * 10) / 10;
}

export function readNonNegativeFinite(v) {
  if (typeof v !== "number" || !Number.isFinite(v)) return null;
  return Math.max(0, Math.round(v * 10) / 10);
}

export function vecToTuple(vec) {
  if (!vec || typeof vec !== "object") return null;
  const x = Number(vec.x);
  const y = Number(vec.y);
  const z = Number(vec.z);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
    return null;
  }
  return [roundCoord(x), roundCoord(y), roundCoord(z)];
}

export function distanceBetween(a, b) {
  if (!a || !b) return Infinity;
  if (typeof a.distanceTo === "function") {
    const d = a.distanceTo(b);
    return Number.isFinite(d) ? d : Infinity;
  }
  return Math.hypot((b.x ?? 0) - (a.x ?? 0), (b.y ?? 0) - (a.y ?? 0), (b.z ?? 0) - (a.z ?? 0));
}

export { isWearingGoldArmor };

export function hasWaterBucket(bot, equipment = null) {
  if (equipment?.main_hand === "water_bucket" || equipment?.off_hand === "water_bucket") {
    return true;
  }
  if (!bot) return false;
  if (extractCanonicalItemName(bot.heldItem) === "water_bucket") return true;
  for (const item of getInventoryItems(bot)) {
    if (extractCanonicalItemName(item) === "water_bucket") return true;
  }
  return false;
}

export function hasOtherPlayer(bot) {
  if (!bot || !bot.players || typeof bot.players !== "object") return false;
  for (const p of Object.values(bot.players)) {
    if (p && typeof p.username === "string" && p.username && p.username !== bot.username) {
      return true;
    }
  }
  return false;
}

export function syncSoloClock(rt, bot = rt.bot) {
  if (!bot || !rt.connected) {
    rt._soloSinceMs = null;
    return;
  }
  if (hasOtherPlayer(bot)) {
    rt._soloSinceMs = null;
  } else if (rt._soloSinceMs === null) {
    rt._soloSinceMs = rt.nowFn();
  }
}

export function resolveGuardTargetName(rt) {
  if (rt.combatMode !== "guard" || !rt.connected) return "";
  if (rt.guardTarget) {
    return normalizePlayerId(rt.guardTarget);
  }
  const nearest = rt.bot ? rt._findNearestAllowedPlayer(rt.bot) : null;
  return nearest ? normalizePlayerId(nearest.player.username) : "";
}

export function collectReflexModes(rt) {
  if (!rt.connected) return [];
  const modes = [];
  if (rt.config.mcAutoEat !== false) modes.push("auto_eat");
  if (rt.equipment.off_hand === "shield") modes.push("shield_ready");
  if (rt._combatState.shieldRaised) modes.push("shield_raised");
  if (rt.bot && hasTorchInInventory(rt.bot)) modes.push("auto_torch");
  if (rt._shelterState.active) modes.push("sheltered");
  if (rt._combatState.retreating) modes.push("combat_retreat");
  if (rt._evadePlan) modes.push("evade_active");
  if (rt._hazardState.activeHazard) modes.push(rt._hazardState.activeHazard);
  if (rt._unreachableBlocks.size(rt.nowFn()) > 0) modes.push("unstuck_blacklist");
  return modes.slice(0, 8);
}

export function collectNearbyPlayers(rt) {
  const bot = rt.bot;
  if (!rt.connected || !bot || !bot.players || typeof bot.players !== "object") {
    return [];
  }
  const selfName = typeof bot.username === "string" ? bot.username.toLowerCase() : "";
  const names = new Set();
  for (const p of Object.values(bot.players)) {
    if (!p || typeof p.username !== "string" || !p.username) continue;
    if (selfName && p.username.toLowerCase() === selfName) continue;
    const cleanName = sanitizeMcText(p.username, 24);
    if (cleanName) {
      names.add(cleanName);
    }
  }
  return Array.from(names).sort().slice(0, 6);
}

export function collectNearbyEntities(rt, bot) {
  const origin = bot.entity?.position;
  const rawEntities = Object.values(bot.entities || {});
  const withDist = [];
  for (const ent of rawEntities) {
    if (!ent || ent === bot.entity) continue;
    let dist = 0;
    let hasFinitePos = false;
    if (origin && ent.position) {
      dist = distanceBetween(origin, ent.position);
      if (!Number.isFinite(dist) || dist > 24) continue;
      hasFinitePos = true;
    }
    const entNameLower = String(ent.name || "").toLowerCase();
    const isNeutralEnderman =
      entNameLower === "enderman" && !isEndermanProvoked(ent, rt._combatState, rt.nowFn());
    const baseRawName =
      ent.type === "player" && ent.username
        ? ent.username
        : ent.name || ent.displayName || ent.type || "";
    const cleanBase = sanitizeMcText(baseRawName, 24);
    if (!cleanBase) continue;

    const tags = [];
    if (isNeutralEnderman) {
      tags.push("neutral");
    }
    if (hasFinitePos) {
      tags.push(`${Math.round(dist)}m`);
      const dy = (ent.position.y ?? 0) - (origin.y ?? 0);
      if (Number.isFinite(dy) && Math.abs(dy) >= 3) {
        const roundedDy = Math.round(dy);
        if (roundedDy >= 3) {
          tags.push(`up+${roundedDy}`);
        } else if (roundedDy <= -3) {
          tags.push(`down${roundedDy}`);
        }
      }
      if (isEntityLineOfSightBlocked(bot, ent)) {
        tags.push("blocked");
      }
    }
    const rawLabel = tags.length > 0 ? `${cleanBase}(${tags.join(",")})` : cleanBase;
    const cleanLabel = sanitizeMcText(rawLabel, 48);
    if (cleanLabel) {
      withDist.push({ dist, label: cleanLabel });
    }
  }
  withDist.sort((a, b) => a.dist - b.dist);
  return withDist.slice(0, 5).map((item) => item.label);
}

export function computeTimeOfDay(rt, bot) {
  if (!bot || !rt.connected) return "";
  const dim = normalizeDimension(rt.dimension || bot.game?.dimension || "");
  if (dim && dim !== "overworld") return "";
  const rawTod = bot.time?.timeOfDay;
  if (typeof rawTod !== "number" || !Number.isFinite(rawTod)) return "";
  const tod = ((Math.floor(rawTod) % 24000) + 24000) % 24000;
  if (tod < 12000) return "day";
  if (tod < 13000) return "sunset";
  if (tod < 23000) return "night";
  return "sunrise";
}

export function collectNearbyResources(rt, bot, maxDistance = 16) {
  if (!bot || !rt.connected || typeof bot.findBlocks !== "function" || !bot.entity?.position) {
    return [];
  }
  try {
    const nowMs = rt.nowFn();
    const seen = new Set();
    const ordered = [];
    const appendFromPositions = (positions) => {
      for (const p of positions) {
        if (ordered.length >= 12) break;
        if (rt._unreachableBlocks.has(p, nowMs)) continue;
        const blk = typeof bot.blockAt === "function" ? bot.blockAt(p) : null;
        const name = blk?.name;
        if (!name || (!NEARBY_RESOURCE_BLOCKS.has(name) && !isBedName(name)) || seen.has(name)) {
          continue;
        }
        seen.add(name);
        ordered.push(name);
      }
    };

    // Pass 1: high-priority beds, stations, ores, portals, crops so nearby stone/deepslate never starves them.
    const priorityPositions =
      bot.findBlocks({
        matching: (b) => Boolean(b && (HIGH_PRIORITY_RESOURCE_BLOCKS.has(b.name) || isBedName(b.name))),
        point: bot.entity.position,
        maxDistance,
        count: 48,
      }) || [];
    appendFromPositions(priorityPositions);

    // Pass 2: fill remaining slots with logs, stone, cobblestone, deepslate.
    if (ordered.length < 12) {
      const commonPositions =
        bot.findBlocks({
          matching: (b) =>
            Boolean(b && NEARBY_RESOURCE_BLOCKS.has(b.name) && !HIGH_PRIORITY_RESOURCE_BLOCKS.has(b.name)),
          point: bot.entity.position,
          maxDistance,
          count: 48,
        }) || [];
      appendFromPositions(commonPositions);
    }
    return ordered;
  } catch {
    return [];
  }
}

export function findNearestBedPos(rt, bot, maxDistance = 16) {
  if (!bot || !rt.connected || typeof bot.findBlocks !== "function" || !bot.entity?.position) {
    return null;
  }
  try {
    const positions =
      bot.findBlocks({
        matching: (b) => Boolean(b && isBedName(b.name)),
        point: bot.entity.position,
        maxDistance,
        count: 8,
      }) || [];
    const nowMs = rt.nowFn();
    const origin = bot.entity.position;
    let bestPos = null;
    let bestDist = Infinity;
    for (const p of positions) {
      if (rt._unreachableBlocks.has(p, nowMs)) continue;
      const blk = typeof bot.blockAt === "function" ? bot.blockAt(p) : null;
      const bp = blk?.position ?? p;
      const name = blk?.name;
      if (blk && name && !isBedName(name)) continue;
      const dist = Math.hypot((bp.x ?? 0) - origin.x, (bp.y ?? 0) - origin.y, (bp.z ?? 0) - origin.z);
      if (Number.isFinite(dist) && dist < bestDist) {
        bestDist = dist;
        bestPos = [Math.floor(bp.x), Math.floor(bp.y), Math.floor(bp.z)];
      }
    }
    return bestPos;
  } catch {
    return null;
  }
}

export function computeSkyTelemetry(rt, bot) {
  if (!bot || !rt.connected || !bot.entity?.position) {
    return { skyExposed: null, skyLight: null };
  }
  const dim = normalizeDimension(rt.dimension || bot.game?.dimension || "");
  if (dim && dim !== "overworld") {
    return { skyExposed: null, skyLight: null };
  }
  const p = bot.entity.position;
  const bx = Math.floor(p.x ?? 0);
  const by = Math.floor(p.y ?? 0);
  const bz = Math.floor(p.z ?? 0);
  let skyLight = null;

  if (typeof bot.blockAt === "function") {
    try {
      const headBlk = bot.blockAt(vec3(bx, by + 1, bz));
      const feetBlk = bot.blockAt(vec3(bx, by, bz));
      const rawSky =
        typeof headBlk?.skyLight === "number" && Number.isFinite(headBlk.skyLight)
          ? headBlk.skyLight
          : typeof feetBlk?.skyLight === "number" && Number.isFinite(feetBlk.skyLight)
            ? feetBlk.skyLight
            : null;
      if (rawSky !== null) {
        skyLight = Math.max(0, Math.min(15, Math.floor(rawSky)));
      }
    } catch {
      // Ignore partial mock errors
    }
  }

  if (rt._shelterState.active) {
    return { skyExposed: false, skyLight };
  }

  const isSkyTransparent = (blk) => {
    if (!blk) return true;
    if (blk.boundingBox === "empty") return true;
    const name = normalizeCanonicalItemId(blk.name);
    if (!name || SKY_TRANSPARENT_BLOCKS.has(name)) return true;
    return (
      name.endsWith("_leaves") ||
      name.endsWith("_glass") ||
      name.endsWith("_glass_pane") ||
      name.endsWith("_sapling")
    );
  };

  const raycastHasOpaqueCeiling = () => {
    if (typeof bot.blockAt !== "function") return null;
    let sawBlock = false;
    const maxY = Math.min(320, by + 20);
    for (let y = by + 2; y <= maxY; y += 1) {
      try {
        const blk = bot.blockAt(vec3(bx, y, bz));
        if (!blk) continue;
        sawBlock = true;
        if (!isSkyTransparent(blk)) {
          return true;
        }
      } catch {
        // Ignore unloaded chunk lookup
      }
    }
    return sawBlock ? false : null;
  };

  if (skyLight !== null) {
    if (skyLight >= 12) return { skyExposed: true, skyLight };
    if (skyLight <= 4) return { skyExposed: false, skyLight };
    const roofed = raycastHasOpaqueCeiling();
    return { skyExposed: roofed === null ? true : !roofed, skyLight };
  }

  const roofed = raycastHasOpaqueCeiling();
  return { skyExposed: roofed === null ? null : !roofed, skyLight: null };
}

export function isBotInWater(rt, bot) {
  if (!bot) return false;
  const p = bot.entity?.position;
  if (p && typeof bot.blockAt === "function") {
    try {
      const bx = Math.floor(p.x ?? 0);
      const by = Math.floor(p.y ?? 0);
      const bz = Math.floor(p.z ?? 0);
      const feet = bot.blockAt(vec3(bx, by, bz));
      const feetName = normalizeCanonicalItemId(feet?.name);
      if (WATER_BLOCK_NAMES.has(feetName)) {
        return true;
      }
      const below = bot.blockAt(vec3(bx, by - 1, bz));
      const belowName = normalizeCanonicalItemId(below?.name);
      if (
        feet &&
        (DRY_AIR_PASSABLE.has(feetName) || feet.boundingBox === "empty") &&
        below &&
        below.boundingBox !== "empty" &&
        belowName &&
        !LIQUID_OR_AIR_GROUND.has(belowName)
      ) {
        return false;
      }
    } catch {
      // Ignore partial mock errors
    }
  }
  return Boolean(rt._waterFloatState?.floating || bot.entity?.isInWater);
}

export function checkColumnDryness(bot, tx, tz, refY = 64) {
  const baseY = Math.floor(Number.isFinite(refY) ? refY : 64);
  if (!bot || typeof bot.blockAt !== "function") {
    return { known: false, dry: true, liquid: false, y: baseY };
  }
  let sawLiquid = false;
  let sawAnyBlock = false;
  for (let dy = 4; dy >= -4; dy -= 1) {
    const ty = baseY + dy;
    let ground;
    let feet;
    let head;
    try {
      ground = bot.blockAt(vec3(tx, ty - 1, tz));
      feet = bot.blockAt(vec3(tx, ty, tz));
      head = bot.blockAt(vec3(tx, ty + 1, tz));
    } catch {
      continue;
    }
    if (!ground && !feet && !head) continue;
    sawAnyBlock = true;
    const gName = normalizeCanonicalItemId(ground?.name);
    const fName = normalizeCanonicalItemId(feet?.name);
    const hName = normalizeCanonicalItemId(head?.name);
    if (
      WATER_BLOCK_NAMES.has(fName) ||
      WATER_BLOCK_NAMES.has(hName) ||
      WATER_BLOCK_NAMES.has(gName) ||
      fName === "lava" ||
      fName === "flowing_lava" ||
      gName === "lava" ||
      gName === "flowing_lava"
    ) {
      sawLiquid = true;
    }
    if (
      gName &&
      !LIQUID_OR_AIR_GROUND.has(gName) &&
      !HAZARD_AVOID_BLOCKS.has(gName) &&
      ground?.boundingBox !== "empty" &&
      (!feet || DRY_AIR_PASSABLE.has(fName)) &&
      (!head || DRY_AIR_PASSABLE.has(hName))
    ) {
      return { known: true, dry: true, liquid: false, y: ty };
    }
  }
  if (sawLiquid) {
    return { known: true, dry: false, liquid: true, y: null };
  }
  if (sawAnyBlock) {
    return { known: true, dry: false, liquid: false, y: null };
  }
  return { known: false, dry: true, liquid: false, y: baseY };
}

export function findDryLandCandidates(bot, maxRadius = 27, maxCandidates = 3) {
  const origin = bot?.entity?.position;
  if (!origin || typeof bot.blockAt !== "function") return [];
  const ox = Math.floor(origin.x ?? 0);
  const oy = Math.floor(origin.y ?? 64);
  const oz = Math.floor(origin.z ?? 0);
  const chosen = [];
  for (let r = 3; r <= maxRadius && chosen.length < maxCandidates; r += 3) {
    const ringHits = [];
    for (let step = 0; step < 12; step += 1) {
      const angle = (step * Math.PI * 2) / 12;
      const tx = Math.round(ox + Math.cos(angle) * r);
      const tz = Math.round(oz + Math.sin(angle) * r);
      for (let dy = 3; dy >= -2; dy -= 1) {
        const ty = oy + dy;
        const ground = bot.blockAt(vec3(tx, ty - 1, tz));
        const feet = bot.blockAt(vec3(tx, ty, tz));
        const head = bot.blockAt(vec3(tx, ty + 1, tz));
        const gName = normalizeCanonicalItemId(ground?.name);
        const fName = normalizeCanonicalItemId(feet?.name);
        const hName = normalizeCanonicalItemId(head?.name);
        if (
          gName &&
          !LIQUID_OR_AIR_GROUND.has(gName) &&
          !HAZARD_AVOID_BLOCKS.has(gName) &&
          ground?.boundingBox !== "empty" &&
          DRY_AIR_PASSABLE.has(fName) &&
          DRY_AIR_PASSABLE.has(hName)
        ) {
          const dist = Math.hypot(tx - ox, tz - oz);
          ringHits.push({ x: tx, y: ty, z: tz, dist });
          break;
        }
      }
    }
    ringHits.sort((a, b) => a.dist - b.dist);
    for (const hit of ringHits) {
      if (chosen.length >= maxCandidates) break;
      const tooClose = chosen.some((c) => Math.hypot(c.x - hit.x, c.z - hit.z) < 4);
      if (!tooClose) {
        chosen.push(hit);
      }
    }
  }
  return chosen;
}

export function findNearestDryLand(bot, maxRadius = 27) {
  return findDryLandCandidates(bot, maxRadius, 1)[0] || null;
}

export function scanRareBlocks(rt, bot, maxDistance = 24) {
  if (typeof bot.findBlocks !== "function") return [];
  const positions =
    bot.findBlocks({
      matching: (b) => Boolean(b && RARE_BLOCKS.has(b.name)),
      point: bot.entity?.position,
      maxDistance,
      count: 4,
    }) || [];
  const found = [];
  for (const p of positions) {
    const block = typeof bot.blockAt === "function" ? bot.blockAt(p) : null;
    if (!block || !RARE_BLOCKS.has(block.name)) continue;
    const coords = vecToTuple(p) || [0, 0, 0];
    found.push({ block: block.name, pos: coords });
    rt._emitMilestone("mc_rare_find", "high", {
      block: block.name,
      pos: coords,
      dimension: rt.dimension || "overworld",
    });
  }
  return found;
}

export function scanSigns(rt, bot, maxDistance = 24) {
  if (typeof bot.findBlocks !== "function") return [];
  const positions =
    bot.findBlocks({
      matching: (b) => Boolean(b && typeof b.name === "string" && b.name.includes("sign")),
      point: bot.entity?.position,
      maxDistance,
      count: 8,
    }) || [];
  const signs = [];
  for (const p of positions) {
    const block = typeof bot.blockAt === "function" ? bot.blockAt(p) : null;
    if (!block) continue;
    let rawLines = [];
    if (typeof block.getSignText === "function") {
      const res = block.getSignText();
      rawLines = Array.isArray(res) ? res : [res];
    } else if (typeof block.signText === "string") {
      rawLines = [block.signText];
    }
    const clean = sanitizeMcText(rawLines.filter(Boolean).join(" "), 80);
    if (clean) {
      signs.push(clean);
      rt.chatBuffer.push(`告示牌:${clean}`);
    }
  }
  return signs;
}

export function syncBotTelemetry(rt, bot, { preserveMissingVitals = false } = {}) {
  if (!rt || !bot) return { pos: null };
  const nextPos = vecToTuple(bot.entity?.position);
  if (!preserveMissingVitals || nextPos) {
    rt.pos = nextPos;
  }
  const nextHealth = readNonNegativeFinite(bot.health);
  if (!preserveMissingVitals || nextHealth !== null) {
    rt.health = nextHealth;
  }
  const nextFood = readNonNegativeFinite(bot.food);
  if (!preserveMissingVitals || nextFood !== null) {
    rt.food = nextFood;
  }
  const invSnap = collectInventorySnapshot(bot);
  rt.equipment = invSnap.equipment;
  rt.inventorySummary = invSnap.inventory_summary;
  rt.freeSlots = invSnap.free_slots;
  rt.safeFoodCount = bot.inventory ? countSafeFood(bot) : null;
  rt.wearingGoldArmor = isWearingGoldArmor(rt.equipment);
  rt.hasWaterBucket = hasWaterBucket(bot, rt.equipment);
  rt.inWater = isBotInWater(rt, bot);
  rt.inShelter = Boolean(rt._shelterState.active);
  rt.isSleeping = Boolean(bot.isSleeping);
  const sky = computeSkyTelemetry(rt, bot);
  rt.skyExposed = sky.skyExposed;
  rt.skyLight = sky.skyLight;
  rt.timeOfDay = computeTimeOfDay(rt, bot);
  rt.nearbyResources = collectNearbyResources(rt, bot, 16);
  rt.nearbyBedPos = findNearestBedPos(rt, bot, 16);
  rt.nearbyEntities = collectNearbyEntities(rt, bot);
  return { pos: nextPos };
}

export function refreshFromBot(rt) {
  const bot = rt.bot;
  if (!bot || !rt.connected) return;
  const newDim = normalizeDimension(bot.game?.dimension || "");
  const dimChanged = Boolean(rt.dimension && newDim && newDim !== rt.dimension);
  if (newDim) {
    rt.dimension = newDim;
  }
  if (dimChanged) {
    rt._unreachableBlocks.clear();
    rt._autoTorchState = createAutoTorchState();
    rt._caveEntryPos = null;
    rt._lastSurfacePos = null;
    rt._ownPlacedPositions?.clear?.();
  }
  const prevSkyExposed = rt.skyExposed;
  const { pos: nextPos } = syncBotTelemetry(rt, bot, { preserveMissingVitals: true });

  // Cave entry breadcrumb tracking: record surface entry when stepping underground in Overworld.
  if (rt.dimension === "overworld" && nextPos && !rt._shelterState.active) {
    if (rt.skyExposed === true && !rt.inWater) {
      rt._lastSurfacePos = [...nextPos];
      if (rt._caveEntryPos && Math.hypot(nextPos[0] - rt._caveEntryPos[0], nextPos[2] - rt._caveEntryPos[2]) > 8) {
        rt._caveEntryPos = null;
      }
    } else if (rt.skyExposed === false && prevSkyExposed === true && !rt._caveEntryPos) {
      rt._caveEntryPos = rt._lastSurfacePos ? [...rt._lastSurfacePos] : [...nextPos];
    }
  }

  observeEndermanBehavior(bot, rt._combatState, { nowMs: rt.nowFn() });
  if (hasOtherPlayer(bot)) {
    rt._lastActivityOrHumanAtMs = rt.nowFn();
  }
  syncSoloClock(rt, bot);
  if (dimChanged) {
    rt._emitSnapshot();
  }
}

export function buildSnapshot(rt) {
  return {
    connected: rt.connected,
    bridge_ready: true,
    mc_enabled: rt.config.mcEnabled,
    mc_configured: rt.config.mcConfigured,
    paused: rt.paused,
    dimension: rt.dimension,
    pos: rt.pos ? [...rt.pos] : null,
    health: rt.health,
    food: rt.food,
    equipment: rt.connected ? { ...rt.equipment } : createEmptyEquipment(),
    inventory_summary: rt.connected ? [...rt.inventorySummary] : [],
    free_slots: rt.connected ? rt.freeSlots : null,
    safe_food_count: rt.connected ? rt.safeFoodCount : null,
    in_water: rt.connected ? Boolean(rt.inWater) : false,
    in_shelter: rt.connected ? Boolean(rt._shelterState.active) : false,
    is_sleeping: rt.connected ? Boolean(rt.isSleeping) : false,
    nearby_bed_pos: rt.connected && Array.isArray(rt.nearbyBedPos) ? [...rt.nearbyBedPos] : null,
    sky_exposed: rt.connected ? rt.skyExposed : null,
    sky_light: rt.connected ? rt.skyLight : null,
    wearing_gold_armor: rt.connected ? Boolean(rt.wearingGoldArmor) : false,
    has_water_bucket: rt.connected ? Boolean(rt.hasWaterBucket) : false,
    cave_entry_pos: rt.connected && rt._caveEntryPos ? [...rt._caveEntryPos] : null,
    last_death_pos: rt._lastDeathPos ? [...rt._lastDeathPos] : null,
    last_death_dimension: rt._lastDeathDimension || "",
    last_death_at: rt._lastDeathAt ?? null,
    combat_mode: rt.combatMode,
    guard_target: resolveGuardTargetName(rt),
    time_of_day: rt.connected ? rt.timeOfDay : "",
    nearby_resources: rt.connected ? [...rt.nearbyResources] : [],
    reflex_modes: rt.connected ? collectReflexModes(rt) : [],
    active_task: rt._activeGoalCancel && rt.connected && !rt.paused ? rt.activeTask : "",
    activity: sanitizeMcText(rt.activity, 64) || (rt.connected ? "原地待命" : "待机"),
    nearby_entities: [...rt.nearbyEntities],
    nearby_players: collectNearbyPlayers(rt),
    recent_chat_or_sign: rt.chatBuffer.format(),
    updated_at: rt.updatedAt,
  };
}

export function buildStatusData(rt) {
  const snap = buildSnapshot(rt);
  return {
    connected: snap.connected,
    paused: snap.paused,
    bridge_ready: true,
    mc_enabled: snap.mc_enabled,
    mc_configured: snap.mc_configured,
    activity: snap.activity,
    phase: "phase4_live",
    updated_at: snap.updated_at,
    snapshot: snap,
  };
}
