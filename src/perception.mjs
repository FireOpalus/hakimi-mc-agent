import { pendingSmeltSnapshot } from "./smelting_station.mjs";
import vec3 from "vec3";
import { normalizeDimension, normalizePlayerId, sanitizeMcText } from "./protocol.mjs";
import { checkShelter } from "./shelter_planning.mjs";
import { isBedName } from "./block_rules.mjs";
import {
  collectInventorySnapshot,
  countSafeFood,
  createAutoTorchState,
  createEmptyEquipment,
  extractCanonicalItemName,
  getInventoryItems,
  hasTorchInInventory,
  remainingPickaxeUses,
  isWearingGoldArmor,
} from "./survival.mjs";
import {
  HOSTILE_MOBS,
  isEndermanProvoked,
  isEntityLineOfSightBlocked,
  observeEndermanBehavior,
} from "./combat.mjs";
import { computeSkyTelemetry, isBotInWater } from "./perception_terrain.mjs";

export * from "./perception_terrain.mjs";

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
  "carrots",
  "potatoes",
  "beetroots",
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
  "carrots",
  "potatoes",
  "beetroots",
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
  if (rt._manualHold) modes.push("manual_hold");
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

const CAMP_RESOURCES = new Set([
  "crafting_table", "furnace", "smoker", "blast_furnace", "chest", "trapped_chest", "barrel",
]);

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
    // Mineflayer stops at the first section layer with enough matches.
    // A nearby vein can hide an existing table across a section boundary.
    if (priorityPositions.length >= 48) {
      appendFromPositions(bot.findBlocks({
        matching: b => Boolean(b && (CAMP_RESOURCES.has(b.name) || isBedName(b.name))),
        point: bot.entity.position,
        maxDistance,
        count: 16,
      }) || []);
    }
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

// Do not rescan three volumes of blocks at every movement tick. The cache
// lives only on the current travel goal; final receipts and stationary
// telemetry always run a fresh scan. Never cache hazards, mobs or vitals.
function refreshTravelResources(rt, bot, pos) {
  const goal = rt._activeGoalMeta;
  const moving = pos && ["goto", "explore", "follow"].includes(goal?.actionType);
  const prev = moving && goal.resourceScan;
  const now = moving ? rt.nowFn() : 0;
  if (prev && prev.bot === bot && prev.dim === rt.dimension &&
      now >= prev.at && now - prev.at < 1000 &&
      Math.hypot(pos[0] - prev.pos[0], pos[1] - prev.pos[1], pos[2] - prev.pos[2]) < 6) {
    return;
  }
  rt.nearbyResources = collectNearbyResources(rt, bot, 16);
  rt.nearbyBedPos = findNearestBedPos(rt, bot, 16);
  if (moving) goal.resourceScan = { bot, dim: rt.dimension, at: now, pos };
}

// Let the controller retry a blocked exit when the walls actually change.
// No block positions or free-form world metadata leave the sidecar.
function exitTerrain(bot, pos) {
  if (!pos || typeof bot.blockAt !== "function") return null;
  const [x, y, z] = pos.map(Math.floor);
  let hash = 2166136261;
  for (let dx = -1; dx <= 1; dx++) {
    for (let dz = -1; dz <= 1; dz++) {
      for (let dy = -1; dy <= 3; dy++) {
        let name;
        try {
          name = bot.blockAt(vec3(x + dx, y + dy, z + dz), false)?.name;
        } catch {
          return null;
        }
        if (!name) return null;
        for (const ch of name + "/") hash = Math.imul(hash ^ ch.charCodeAt(0), 16777619);
      }
    }
  }
  return hash >>> 0;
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
  rt.inventoryCounts = invSnap.inventory_counts;
  rt.pickaxeUses = remainingPickaxeUses(bot);
  rt.freeSlots = invSnap.free_slots;
  rt.safeFoodCount = bot.inventory ? countSafeFood(bot) : null;
  rt.wearingGoldArmor = isWearingGoldArmor(rt.equipment);
  rt.hasWaterBucket = hasWaterBucket(bot, rt.equipment);
  rt.inWater = isBotInWater(rt, bot);
  rt.inShelter = checkShelter(bot, rt._shelterState);
  rt.isSleeping = Boolean(bot.isSleeping);
  const sky = computeSkyTelemetry(rt, bot);
  rt.skyExposed = sky.skyExposed;
  rt.skyLight = sky.skyLight;
  rt.exitTerrain = sky.skyExposed === false ? exitTerrain(bot, nextPos) : null;
  rt.timeOfDay = computeTimeOfDay(rt, bot);
  refreshTravelResources(rt, bot, nextPos);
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
    rt._returnSteps?.clear();
  }
  const prevSkyExposed = rt.skyExposed;
  const { pos: nextPos } = syncBotTelemetry(rt, bot, { preserveMissingVitals: true });

  // Cave entry breadcrumb tracking: record surface entry when stepping underground in Overworld.
  if (rt.dimension === "overworld" && nextPos && !rt._shelterState.active) {
    if (rt.skyExposed === true && !rt.inWater) {
      rt._lastSurfacePos = [...nextPos];
      rt._returnSteps?.clear();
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
    inventory_counts: rt.connected && rt.inventoryCounts ? { ...rt.inventoryCounts } : null,
    pickaxe_uses: rt.connected ? rt.pickaxeUses ?? null : null,
    exit_terrain: rt.connected ? rt.exitTerrain ?? null : null,
    pending_smelt: rt.connected ? pendingSmeltSnapshot(rt.bot, rt.inventoryCounts) : null,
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
    // Older node relays filter unknown reflex_modes. Keep an explicit
    // boolean so a player stop (and its release) survives the relay.
    manual_hold: Boolean(rt.connected && rt._manualHold),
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
