import vec3 from "vec3";
import { normalizeCanonicalItemId } from "./protocol.mjs";
import { extractCanonicalItemName, getInventoryItems } from "./survival_inventory.mjs";
import { TORCH_AIR_BLOCKS } from "./survival_torch_water.mjs";
import { sleepDropAbortable } from "./survival_junk.mjs";

const HAZARD_FIRE_BLOCKS = new Set([
  "lava",
  "flowing_lava",
  "fire",
  "soul_fire",
  "magma_block",
  "campfire",
  "soul_campfire",
]);


export function createHazardState() {
  return {
    activeHazard: "",
    lastEscapeAtMs: -Infinity,
  };
}

const NON_SUFFOCATING_EXACT_BLOCKS = new Set([
  "air",
  "cave_air",
  "void_air",
  "water",
  "flowing_water",
  "bubble_column",
  "lava",
  "flowing_lava",
  "fire",
  "soul_fire",
  "powder_snow",
  "cobweb",
  "web",
  "glass",
  "tinted_glass",
  "ice",
  "packed_ice",
  "blue_ice",
  "frosted_ice",
  "glowstone",
  "sea_lantern",
  "beacon",
  "slime_block",
  "honey_block",
  "scaffolding",
  "ladder",
  "vine",
  "glow_lichen",
  "short_grass",
  "grass",
  "tall_grass",
  "fern",
  "large_fern",
  "dead_bush",
  "bush",
  "sweet_berry_bush",
  "cactus",
  "snow",
  "torch",
  "wall_torch",
  "soul_torch",
  "soul_wall_torch",
  "redstone_torch",
  "redstone_wall_torch",
  "lantern",
  "soul_lantern",
  "chain",
  "iron_bars",
  "barrier",
  "piston",
  "sticky_piston",
  "piston_head",
  "chest",
  "trapped_chest",
  "ender_chest",
  "enchanting_table",
  "anvil",
  "chipped_anvil",
  "damaged_anvil",
  "brewing_stand",
  "cauldron",
  "hopper",
  "bell",
  "lectern",
  "composter",
  "stonecutter",
  "grindstone",
  "campfire",
  "soul_campfire",
  "farmland",
  "dirt_path",
  "soul_sand",
  "mud",
  "wheat",
  "carrots",
  "potatoes",
  "beetroots",
  "sugar_cane",
  "bamboo",
]);

const NON_SUFFOCATING_SUFFIXES = [
  "_leaves",
  "_glass",
  "_glass_pane",
  "_slab",
  "_stairs",
  "_fence",
  "_fence_gate",
  "_door",
  "_trapdoor",
  "_wall",
  "_carpet",
  "_banner",
  "_sign",
  "_hanging_sign",
  "_button",
  "_pressure_plate",
  "_bed",
  "_sapling",
  "_rail",
  "_candle",
  "_flower",
  "_tulip",
  "_mushroom",
  "_coral",
  "_fan",
  "_amethyst_bud",
  "_shulker_box",
];

function isSolidOpaqueSuffocatingBlock(blk) {
  if (!blk || typeof blk !== "object") return false;
  const name = normalizeCanonicalItemId(blk.name);
  if (!name || NON_SUFFOCATING_EXACT_BLOCKS.has(name)) return false;
  for (const suffix of NON_SUFFOCATING_SUFFIXES) {
    if (name.endsWith(suffix)) return false;
  }
  if (blk.transparent === true) return false;
  if (blk.boundingBox !== undefined && blk.boundingBox !== "block") return false;
  return true;
}

const HAZARD_ESCAPE_UNSAFE_BLOCKS = new Set([
  "lava",
  "flowing_lava",
  "fire",
  "soul_fire",
  "campfire",
  "soul_campfire",
  "magma_block",
  "cactus",
  "sweet_berry_bush",
  "powder_snow",
  "wither_rose",
]);

const WATER_ESCAPE_BLOCKS = new Set(["water", "flowing_water", "bubble_column"]);

function isPassableEscapeBlock(blk) {
  if (!blk) return true;
  const name = normalizeCanonicalItemId(blk.name);
  if (!name || TORCH_AIR_BLOCKS.has(name)) return true;
  if (HAZARD_ESCAPE_UNSAFE_BLOCKS.has(name)) return false;
  if (blk.boundingBox === "empty") return true;
  return false;
}

function isSolidEscapeGround(blk) {
  if (!blk) return false;
  const name = normalizeCanonicalItemId(blk.name);
  if (!name || TORCH_AIR_BLOCKS.has(name)) return false;
  if (HAZARD_ESCAPE_UNSAFE_BLOCKS.has(name) || WATER_ESCAPE_BLOCKS.has(name)) return false;
  if (blk.boundingBox !== undefined && blk.boundingBox !== "block") return false;
  return true;
}

/**
 * Inspect immediate life-threatening environmental hazards (void fall, lava,
 * suffocation, fire/magma, powder snow, cactus/berry bush, or drowning/low oxygen)
 * for the Layer 0 self-preservation priority stack.
 */
export function detectEnvironmentalHazard(bot) {
  if (!bot) return { hazard: "", severity: 0 };
  const origin = bot.entity?.position;
  let feetBlk = null;
  let headBlk = null;
  let belowBlk = null;
  let feetName = "";
  let headName = "";
  let belowName = "";

  // 1. Void fall detection (y < -64 anywhere, or y < 0 in the_end)
  if (origin && typeof origin.y === "number" && Number.isFinite(origin.y)) {
    const dim = normalizeCanonicalItemId(String(bot.game?.dimension || ""));
    if (origin.y < -64 || (dim === "the_end" && origin.y < 0)) {
      return { hazard: "hazard_void", detail: "void_fall", severity: 3 };
    }
  }

  let bx = 0;
  let by = 0;
  let bz = 0;
  if (origin && typeof bot.blockAt === "function") {
    try {
      bx = Math.floor(origin.x ?? 0);
      by = Math.floor(origin.y ?? 0);
      bz = Math.floor(origin.z ?? 0);
      feetBlk = bot.blockAt(vec3(bx, by, bz));
      headBlk = bot.blockAt(vec3(bx, by + 1, bz));
      belowBlk = bot.blockAt(vec3(bx, by - 1, bz));
      feetName = normalizeCanonicalItemId(feetBlk?.name);
      headName = normalizeCanonicalItemId(headBlk?.name);
      belowName = normalizeCanonicalItemId(belowBlk?.name);
    } catch {
      // Ignore blockAt failures on partial mocks
    }
  }

  // 2. Lava (severity 3)
  const inLava =
    feetName === "lava" ||
    feetName === "flowing_lava" ||
    headName === "lava" ||
    headName === "flowing_lava" ||
    Boolean(bot.entity?.isInLava);
  if (inLava) {
    return { hazard: "hazard_fire", detail: "in_lava", severity: 3 };
  }

  // 3. Suffocation inside solid opaque head block (severity 3)
  if (headBlk && isSolidOpaqueSuffocatingBlock(headBlk)) {
    return { hazard: "hazard_suffocation", detail: "suffocation", severity: 3 };
  }

  // 4. Fire / magma_block / burning (severity 2)
  const onFireMeta =
    Array.isArray(bot.entity?.metadata) &&
    typeof bot.entity.metadata[0] === "number" &&
    (bot.entity.metadata[0] & 0x01) !== 0;
  const onMagma = belowName === "magma_block" || feetName === "magma_block";
  const inFireBlock =
    HAZARD_FIRE_BLOCKS.has(feetName) ||
    HAZARD_FIRE_BLOCKS.has(headName) ||
    onMagma;
  if (bot.entity?.isOnFire === true || onFireMeta || inFireBlock) {
    const detail = onMagma ? "magma_block" : inFireBlock ? "fire_block" : "on_fire";
    return { hazard: "hazard_fire", detail, severity: 2 };
  }

  // 5. Powder snow freezing (severity 2)
  if (feetName === "powder_snow" || headName === "powder_snow") {
    return { hazard: "hazard_freeze", detail: "powder_snow", severity: 2 };
  }

  // 6. Contact hazards: cactus (inside or touching hitbox) & sweet_berry_bush (severity 2)
  if (feetName === "cactus" || headName === "cactus") {
    return { hazard: "hazard_contact", detail: "cactus", severity: 2 };
  }
  if (feetName === "sweet_berry_bush" || headName === "sweet_berry_bush") {
    return { hazard: "hazard_contact", detail: "sweet_berry_bush", severity: 2 };
  }
  if (origin && typeof bot.blockAt === "function") {
    const ox = Number(origin.x ?? 0);
    const oz = Number(origin.z ?? 0);
    const cardinals = [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ];
    for (const [dx, dz] of cardinals) {
      const cx = bx + dx;
      const cz = bz + dz;
      // Actual MC player hitbox touch distance to adjacent block is 0.5 + 0.3 = 0.80
      if (Math.abs(ox - (cx + 0.5)) < 0.82 && Math.abs(oz - (cz + 0.5)) < 0.82) {
        try {
          const adjFeet = normalizeCanonicalItemId(bot.blockAt(vec3(cx, by, cz))?.name);
          const adjHead = normalizeCanonicalItemId(bot.blockAt(vec3(cx, by + 1, cz))?.name);
          if (adjFeet === "cactus" || adjHead === "cactus") {
            return { hazard: "hazard_contact", detail: "cactus", severity: 2 };
          }
        } catch {
          // Ignore partial mock errors
        }
      }
    }
  }

  // 7. Drowning / low oxygen while actually in water (severity 2)
  const feetInWater = WATER_ESCAPE_BLOCKS.has(feetName);
  const headInWater = WATER_ESCAPE_BLOCKS.has(headName);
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

export const detectEnvironmentHazards = detectEnvironmentalHazard;

/**
 * 8-direction terrain-aware hazard escape planner.
 * Avoids lava, cliffs (>3 drop), fire, cactus, powder snow, and solid walls.
 * Prefers safe shallow water for fire/lava extinguishing (when available) or
 * nearest dry solid land otherwise. Returns `{ x, y, z, kind, score, dist }` or `null`.
 */
export function computeSafeHazardEscape(
  bot,
  hazard = null,
  { maxRadius = 6, minRadius = 1, preferWater = null } = {},
) {
  const origin = bot?.entity?.position;
  if (!origin || typeof bot.blockAt !== "function") return null;

  const effHazard = hazard || detectEnvironmentalHazard(bot);
  const isFireHazard =
    effHazard?.hazard === "hazard_fire" ||
    effHazard?.detail === "in_lava" ||
    effHazard?.detail === "on_fire" ||
    effHazard?.detail === "fire_block";
  const wantWater =
    typeof preferWater === "boolean"
      ? preferWater
      : isFireHazard && effHazard?.detail !== "magma_block";
  const isWaterHazard = effHazard?.hazard === "hazard_water";

  const ox = Math.floor(origin.x ?? 0);
  const oy = Math.floor(origin.y ?? 0);
  const oz = Math.floor(origin.z ?? 0);
  const boundedMaxR = Math.max(2, Math.min(10, Math.floor(maxRadius)));
  const boundedMinR = Math.max(1, Math.min(boundedMaxR, Math.floor(minRadius)));

  const dirs = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
    [1, 1],
    [1, -1],
    [-1, 1],
    [-1, -1],
  ];

  const probeCell = (cx, cz, refY) => {
    for (let sy = refY + 2; sy >= refY - 3; sy -= 1) {
      let below;
      let feet;
      let head;
      try {
        below = bot.blockAt(vec3(cx, sy - 1, cz));
        feet = bot.blockAt(vec3(cx, sy, cz));
        head = bot.blockAt(vec3(cx, sy + 1, cz));
      } catch {
        continue;
      }
      const belowName = normalizeCanonicalItemId(below?.name);
      const feetName = normalizeCanonicalItemId(feet?.name);
      const headName = normalizeCanonicalItemId(head?.name);

      if (
        HAZARD_ESCAPE_UNSAFE_BLOCKS.has(belowName) ||
        HAZARD_ESCAPE_UNSAFE_BLOCKS.has(feetName) ||
        HAZARD_ESCAPE_UNSAFE_BLOCKS.has(headName)
      ) {
        return { blocked: true, fatal: true };
      }

      // Safe shallow water cell (head must be open air so bot does not drown)
      if (
        WATER_ESCAPE_BLOCKS.has(feetName) &&
        TORCH_AIR_BLOCKS.has(headName) &&
        !isSolidOpaqueSuffocatingBlock(head)
      ) {
        return { kind: "water", y: sy, blocked: false };
      }
      if (
        WATER_ESCAPE_BLOCKS.has(belowName) &&
        TORCH_AIR_BLOCKS.has(feetName) &&
        TORCH_AIR_BLOCKS.has(headName)
      ) {
        return { kind: "water", y: sy - 1, blocked: false };
      }

      // Safe dry solid land
      if (
        isSolidEscapeGround(below) &&
        isPassableEscapeBlock(feet) &&
        isPassableEscapeBlock(head) &&
        !WATER_ESCAPE_BLOCKS.has(feetName) &&
        !WATER_ESCAPE_BLOCKS.has(headName)
      ) {
        return { kind: "dry_land", y: sy, blocked: false };
      }
    }
    return { blocked: true, fatal: false };
  };

  const countAdjacentHazards = (cx, cy, cz) => {
    let cnt = 0;
    for (const [dx, dz] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ]) {
      try {
        const nFeet = normalizeCanonicalItemId(bot.blockAt(vec3(cx + dx, cy, cz + dz))?.name);
        const nBelow = normalizeCanonicalItemId(bot.blockAt(vec3(cx + dx, cy - 1, cz + dz))?.name);
        if (HAZARD_ESCAPE_UNSAFE_BLOCKS.has(nFeet) || HAZARD_ESCAPE_UNSAFE_BLOCKS.has(nBelow)) {
          cnt += 1;
        }
      } catch {
        // Ignore
      }
    }
    return cnt;
  };

  let best = null;
  for (const [dx, dz] of dirs) {
    let rayY = oy;
    for (let step = 1; step <= boundedMaxR; step += 1) {
      const cx = ox + dx * step;
      const cz = oz + dz * step;
      const probe = probeCell(cx, cz, rayY);
      if (probe.blocked) {
        // Stop walking this ray through walls, cliffs, or lava pools
        break;
      }
      rayY = probe.y;
      if (step < boundedMinR) continue;
      if (isWaterHazard && probe.kind === "water") continue;

      const dist = Math.hypot(cx - ox, probe.y - oy, cz - oz);
      const adjHazards = countAdjacentHazards(cx, probe.y, cz);
      let score = 0;
      if (probe.kind === "water") {
        score += wantWater ? 75 : -25;
      } else {
        score += isWaterHazard ? 65 : 45;
      }
      score -= adjHazards * 22;
      score -= dist * 2.5;
      score -= Math.abs(probe.y - oy) * 2.0;
      if (isWaterHazard) {
        score += (probe.y - oy) * 5;
      }
      if (!best || score > best.score) {
        best = { x: cx, y: probe.y, z: cz, kind: probe.kind, score, dist };
      }
    }
  }

  return best;
}

/**
 * Use an inventory `water_bucket` beneath the bot's feet to extinguish fire/lava
 * (refuses in `the_nether` where water evaporates), then optionally scoops the water
 * back up and restores the previous main-hand item/hotbar slot.
 */
export async function tryWaterBucketExtinguish(
  bot,
  { pickupAfterMs = 250, allowInNether = false, dimension = null, signal = null } = {},
) {
  if (!bot?.entity?.position) {
    return { ok: false, reason: "bot_not_ready" };
  }
  const dim = normalizeCanonicalItemId(String(dimension ?? bot.game?.dimension ?? ""));
  if (!allowInNether && (dim === "the_nether" || dim === "nether")) {
    return { ok: false, reason: "water_evaporates_in_nether" };
  }
  const bucketItem =
    extractCanonicalItemName(bot.heldItem) === "water_bucket"
      ? bot.heldItem
      : getInventoryItems(bot).find((it) => extractCanonicalItemName(it) === "water_bucket");
  if (!bucketItem) {
    return { ok: false, reason: "no_water_bucket" };
  }
  if (typeof bot.equip !== "function" || typeof bot.activateItem !== "function") {
    return { ok: false, reason: "bucket_use_unavailable" };
  }

  const origin = bot.entity.position;
  const prevHeldName = extractCanonicalItemName(bot.heldItem);
  const prevQuickBarSlot = Number.isInteger(bot.quickBarSlot) ? bot.quickBarSlot : null;
  let scooped = false;

  const lookDown = async () => {
    if (typeof bot.look === "function") {
      try {
        await bot.look(Number.isFinite(bot.entity?.yaw) ? bot.entity.yaw : 0, -Math.PI / 2, true);
        return;
      } catch {
        // Fallback to lookAt
      }
    }
    if (typeof bot.lookAt === "function") {
      try {
        await bot.lookAt(vec3(origin.x ?? 0, (origin.y ?? 0) - 1, origin.z ?? 0), true);
      } catch {
        // Ignore look errors
      }
    }
  };

  try {
    await bot.equip(bucketItem, "hand");
    await lookDown();
    bot.activateItem(false);
    bot.deactivateItem?.();

    if (pickupAfterMs > 0 && !signal?.aborted) {
      const completed = await sleepDropAbortable(pickupAfterMs, signal);
      if (completed && !signal?.aborted) {
        const emptyBucket =
          extractCanonicalItemName(bot.heldItem) === "bucket"
            ? bot.heldItem
            : getInventoryItems(bot).find((it) => extractCanonicalItemName(it) === "bucket");
        if (emptyBucket) {
          try {
            if (extractCanonicalItemName(bot.heldItem) !== "bucket") {
              await bot.equip(emptyBucket, "hand");
            }
            await lookDown();
            bot.activateItem(false);
            bot.deactivateItem?.();
            scooped = true;
          } catch {
            // Best-effort water recovery
          }
        }
      }
    }

    return {
      ok: true,
      extinguished: true,
      scooped,
      pos: [Math.floor(origin.x ?? 0), Math.floor(origin.y ?? 0), Math.floor(origin.z ?? 0)],
    };
  } catch {
    return { ok: false, reason: "water_bucket_failed" };
  } finally {
    try {
      if (prevHeldName && prevHeldName !== "water_bucket" && prevHeldName !== "bucket") {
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
