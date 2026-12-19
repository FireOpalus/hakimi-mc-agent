import vec3 from "vec3";
import { normalizeCanonicalItemId, normalizeDimension } from "./protocol.mjs";
import { HAZARD_AVOID_BLOCKS } from "./navigation.mjs";
import { WATER_BLOCK_NAMES } from "./combat.mjs";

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
    // Side light from a cave mouth can reach 12+ under a solid ceiling.
    // Require the same roof check as for a shaded outdoor location.
    if (skyLight <= 4) {
      // Paper can leave the client's light array dark after opening a
      // hillside. Only override it with a fully loaded, dry column all
      // the way to the build limit. Never infer sky from a tall cavern.
      const top = bot.game?.minY + bot.game?.height;
      if (Number.isInteger(top) && top > by + 1 && top <= 320) {
        try {
          for (let y = by + 1; y < top; y++) {
            const b = bot.blockAt(vec3(bx, y, bz), false);
            if (!DRY_AIR_PASSABLE.has(b?.name)) return { skyExposed: false, skyLight };
          }
          return { skyExposed: true, skyLight };
        } catch {
          // Incomplete column while the client is loading the world.
        }
      }
      return { skyExposed: false, skyLight };
    }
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

