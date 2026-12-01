/**
 * Tier-1 Mineflayer-compatible SimBot + SimWorldHarness driving REAL
 * mineflayer-pathfinder AStar (node-by-node, NO teleporting), real minecraft-data 26.1,
 * real prismarine-block, real inventory/crafting/smelting/chests/beds, and Paper invariants.
 */
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import vec3 from "vec3";
import pathfinderPkg from "mineflayer-pathfinder";
import { SimClock } from "./sim_clock.mjs";
import {
  FOOD_STATS,
  SIM_MC_VERSION,
  getSimRegistry,
  recipesAllFor,
  recipesForInventory,
  resolveBlockDrops,
} from "./recipe_engine.mjs";
import { SimInventory } from "./inventory_engine.mjs";
import { PASSABLE_BLOCKS, SimWorldGrid } from "./world_grid.mjs";
import { SimEntityEngine } from "./entity_physics.mjs";
import { InvariantMonitor } from "./invariants.mjs";

const require = createRequire(import.meta.url);
const AStar = require("mineflayer-pathfinder/lib/astar");
const Move = require("mineflayer-pathfinder/lib/move");
const { Movements } = pathfinderPkg;

function isBedBlockName(name) {
  return typeof name === "string" && name.endsWith("_bed");
}

function sleepMs(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    if (typeof t.unref === "function") t.unref();
  });
}

export class SimWorldHarness {
  constructor({
    preset = "plains_forest",
    seed = 1337,
    dimension = "overworld",
    timeOfDay = 1000,
    botPos = null,
    items = [],
    armor = {},
    offHand = null,
    health = 20,
    food = 20,
    mobs = [],
    players = [],
    blocks = [],
    chests = [],
    stepDelayMs = 2,
    astarTimeoutMs = 250,
    cookTicksPerItem = 2,
    portalDwellTicks = 1,
    digDurationMs = 0,
    smeltTickMs = 0,
    autoTickFurnaceOnPoll = null,
  } = {}) {
    this.registry = getSimRegistry();
    this.stepDelayMs = stepDelayMs;
    this.astarTimeoutMs = astarTimeoutMs;
    this.portalDwellTicks = Math.max(1, Math.floor(portalDwellTicks || 1));
    this.digDurationMs = Math.max(0, Number(digDurationMs || 0));
    this.smeltTickMs = Math.max(0, Number(smeltTickMs || 0));
    this.autoTickFurnaceOnPoll =
      autoTickFurnaceOnPoll === null ? this.smeltTickMs <= 0 : Boolean(autoTickFurnaceOnPoll);
    this.clock = new SimClock({ timeOfDay, seed });
    this.invariants = new InvariantMonitor();
    this.world = new SimWorldGrid({ preset, dimension, seed });
    this.world.cookTicksPerItem = cookTicksPerItem;
    this.inventory = new SimInventory(this.registry);
    this.entities = new SimEntityEngine(this.world, this.clock, this.invariants, {
      portalDwellTicks: this.portalDwellTicks,
    });
    this.bot = null;
    this._bgTimers = [];
    const defaultMobs =
      (!Array.isArray(mobs) || mobs.length === 0) &&
      Array.isArray(this.world.proceduralMeta?.mobSpawns)
        ? this.world.proceduralMeta.mobSpawns
        : mobs;
    this._initialSpec = {
      botPos: botPos ? vec3(botPos[0], botPos[1], botPos[2]) : vec3(0.5, 64, 0.5),
      items,
      armor,
      offHand,
      health,
      food,
      mobs: defaultMobs,
      players,
      blocks,
      chests,
    };
    this._applyExtraWorldSetup();
  }

  _applyExtraWorldSetup() {
    for (const blk of this._initialSpec.blocks || []) {
      this.world.setBlock(blk.x, blk.y, blk.z, blk.name, {
        dim: blk.dim || this.world.dimension,
        properties: blk.properties || {},
        protectedBlock: Boolean(blk.protectedBlock),
      });
    }
    for (const ch of this._initialSpec.chests || []) {
      this.world.setChestItems(ch.x, ch.y, ch.z, ch.items || [], ch.dim || this.world.dimension);
    }
  }

  _loadInitialInventory() {
    const spec = this._initialSpec;
    for (const it of spec.items || []) {
      this.inventory.addItem(it.name, it.count ?? 1, {
        displayName: it.displayName,
        customName: it.customName,
        nbt: it.nbt,
      });
    }
    const armorSlots = { head: 5, torso: 6, chest: 6, legs: 7, feet: 8 };
    for (const [slotName, itemSpec] of Object.entries(spec.armor || {})) {
      const idx = armorSlots[slotName];
      if (idx !== undefined && itemSpec?.name) {
        const made = this.inventory.makeItem(itemSpec.name, 1, itemSpec);
        made.slot = idx;
        this.inventory.slots[idx] = made;
      }
    }
    if (spec.offHand?.name) {
      const made = this.inventory.makeItem(spec.offHand.name, spec.offHand.count ?? 1, spec.offHand);
      made.slot = 45;
      this.inventory.slots[45] = made;
    }
  }

  stepTicks(count = 1) {
    const n = Math.max(1, Math.floor(count));
    for (let i = 0; i < n; i += 1) {
      this.clock.advanceTicks(1);
      if (this.bot) {
        this.bot.time.timeOfDay = this.clock.timeOfDay;
        this.bot.time.day = this.clock.day;
        // Client physicsTick runs before server entity tick (matches real Mineflayer/Paper)
        this.bot.emit("physicsTick");
        this.world.tickFurnaces();
        this.entities.tick(this.bot, this.inventory);
      }
    }
    if (this.bot) {
      this.invariants.checkInventoryIntegrity(this.inventory, this.clock.worldTicks);
    }
  }

  createBotFactory({ autoSpawn = true } = {}) {
    return (opts = {}) => {
      const bot = this.createBot(opts);
      if (autoSpawn) {
        queueMicrotask(() => {
          if (this.bot === bot) {
            bot.emit("inject_allowed");
            bot.emit("spawn");
          }
        });
      }
      return bot;
    };
  }

  createBot(opts = {}) {
    const bot = new EventEmitter();
    bot.setMaxListeners(64);
    bot.version = SIM_MC_VERSION;
    bot.username = opts.username || "HakimiBot";
    bot.registry = this.registry;
    bot.game = { dimension: this.world.dimension, minY: -64, height: 384 };
    bot.time = { timeOfDay: this.clock.timeOfDay, day: this.clock.day };
    bot.health = this._initialSpec.health;
    bot.food = this._initialSpec.food;
    bot.foodSaturation = 5;
    bot.oxygenLevel = 20;
    bot.isSleeping = false;
    bot.currentWindow = null;
    bot.physics = { playerHalfWidth: 0.3 };
    bot.chatCalls = [];
    bot._controlStates = {
      forward: false,
      back: false,
      left: false,
      right: false,
      jump: false,
      sprint: false,
      sneak: false,
    };
    bot.controlState = bot._controlStates;
    bot._shieldRaised = false;
    bot._bowCharging = false;
    bot._isMining = false;
    bot._isBuilding = false;
    bot.targetDigBlock = null;
    bot._sim = this;

    const startPos = this._initialSpec.botPos.clone();
    bot.entity = {
      id: 0,
      type: "player",
      username: bot.username,
      position: startPos,
      velocity: vec3(0, 0, 0),
      yaw: 0,
      pitch: 0,
      onGround: true,
      effects: {},
      equipment: [],
    };

    this._loadInitialInventory();
    this.entities.reset(bot.entity);
    bot.entities = this.entities.entities;
    bot.players = this.entities.players;
    bot.inventory = this.inventory.toMineflayerInventory();
    bot.quickBarSlot = this.inventory.quickBarSlot;

    bot._syncHeldAndEquipment = () => {
      bot.quickBarSlot = this.inventory.quickBarSlot;
      bot.heldItem = this.inventory.getHeldItem();
      bot.entity.equipment = this.inventory.getEntityEquipment();
    };
    bot._syncHeldAndEquipment();

    for (const m of this._initialSpec.mobs || []) {
      this.entities.spawnMob({ ...m, pos: vec3(m.pos[0], m.pos[1], m.pos[2]) });
    }
    for (const p of this._initialSpec.players || []) {
      this.entities.spawnPlayer({ username: p.username, pos: vec3(p.pos[0], p.pos[1], p.pos[2]) });
    }

    bot.getEquipmentDestSlot = (dest) => {
      const map = { head: 5, torso: 6, legs: 7, feet: 8, "off-hand": 45, hand: 36 + this.inventory.quickBarSlot };
      return map[dest] ?? 36;
    };

    bot.loadPlugin = () => {};

    bot.blockAt = (pos) => this.world.blockAt(pos, bot.game.dimension);
    bot.findBlocks = (args = {}) =>
      this.world.findBlocks({
        ...args,
        point: args.point || bot.entity.position,
        dim: bot.game.dimension,
      });
    bot.findBlock = (args = {}) => {
      const hits = bot.findBlocks({ ...args, count: 1 });
      return hits.length > 0 ? bot.blockAt(hits[0]) : null;
    };

    bot.setQuickBarSlot = (slot) => {
      this.inventory.quickBarSlot = Math.max(0, Math.min(8, Math.floor(slot)));
      bot._syncHeldAndEquipment();
    };

    bot.equip = async (itemOrType, dest = "hand") => {
      this.inventory.equip(itemOrType, dest);
      bot._syncHeldAndEquipment();
    };

    bot.setControlState = (control, state) => {
      bot._controlStates[control] = Boolean(state);
    };
    bot.clearControlStates = () => {
      for (const k of Object.keys(bot._controlStates)) {
        bot._controlStates[k] = false;
      }
    };
    bot.setSprinting = (val) => {
      bot._controlStates.sprint = Boolean(val);
    };

    bot.look = async (yaw, pitch) => {
      if (Number.isFinite(yaw)) bot.entity.yaw = yaw;
      if (Number.isFinite(pitch)) bot.entity.pitch = pitch;
    };

    bot.lookAt = async (targetPos) => {
      if (!targetPos) return;
      const dx = targetPos.x - bot.entity.position.x;
      const dy = targetPos.y - (bot.entity.position.y + 1.62);
      const dz = targetPos.z - bot.entity.position.z;
      const horiz = Math.hypot(dx, dz);
      bot.entity.yaw = Math.atan2(-dx, -dz);
      bot.entity.pitch = Math.atan2(dy, Math.max(1e-4, horiz));
    };

    bot.swingArm = () => {};

    const SEED_TO_CROP = {
      wheat_seeds: "wheat",
      carrot: "carrots",
      potato: "potatoes",
      beetroot_seeds: "beetroots",
    };

    const replaceHeldSingleItem = (newName) => {
      const slotIdx = 36 + this.inventory.quickBarSlot;
      const cur = this.inventory.slots[slotIdx];
      if (!cur) return;
      if (cur.count <= 1) {
        const nextItem = this.inventory.makeItem(newName, 1);
        nextItem.slot = slotIdx;
        this.inventory.slots[slotIdx] = nextItem;
      } else {
        cur.count -= 1;
        this.inventory.addItem(newName, 1);
      }
      bot._syncHeldAndEquipment();
    };

    bot.activateBlock = async (block) => {
      if (!block?.position) throw new Error("activate_invalid_block");
      this.invariants.checkReach({
        origin: bot.entity.position,
        target: block.position,
        kind: "place",
        tick: this.clock.worldTicks,
      });
      const held = bot.heldItem;
      const heldName = held?.name || "";
      const bx = Math.floor(block.position.x);
      const by = Math.floor(block.position.y);
      const bz = Math.floor(block.position.z);
      const dim = bot.game.dimension;
      const live = this.world.getRawBlock(bx, by, bz, dim);

      // 1. Hoe tilling dirt/grass_block -> farmland
      if (heldName.endsWith("_hoe") && (live.name === "dirt" || live.name === "grass_block")) {
        this.world.setBlock(bx, by, bz, "farmland", { dim });
        this.stepTicks(1);
        return;
      }

      // 2. Seed planting on farmland
      if (SEED_TO_CROP[heldName] && live.name === "farmland") {
        const above = this.world.getRawBlock(bx, by + 1, bz, dim);
        if (PASSABLE_BLOCKS.has(above.name)) {
          this.inventory.consumeFromSlot(36 + this.inventory.quickBarSlot, 1);
          this.world.setBlock(bx, by + 1, bz, SEED_TO_CROP[heldName], { dim, properties: { age: "0" } });
          this.invariants.metrics.cropsPlanted += 1;
          bot._syncHeldAndEquipment();
          this.stepTicks(1);
        }
        return;
      }

      // 3. Bucket fill water -> water_bucket
      if (heldName === "bucket" && (live.name === "water" || live.name === "flowing_water")) {
        this.world.setBlock(bx, by, bz, "air", { dim });
        replaceHeldSingleItem("water_bucket");
        this.invariants.metrics.waterBucketUses += 1;
        this.stepTicks(1);
        return;
      }

      // 4. Water bucket place water / extinguish fire / turn lava into obsidian
      if (heldName === "water_bucket") {
        if (live.name === "lava") {
          this.world.setBlock(bx, by, bz, "obsidian", { dim });
        } else if (live.name === "fire") {
          this.world.setBlock(bx, by, bz, "water", { dim });
        } else {
          this.world.setBlock(bx, by + 1, bz, "water", { dim });
        }
        this.entities._burnTicks = 0;
        replaceHeldSingleItem("bucket");
        this.invariants.metrics.waterBucketUses += 1;
        this.stepTicks(1);
        return;
      }

      // 5. Flint and steel lights obsidian frame into nether_portal
      if (heldName === "flint_and_steel" && live.name === "obsidian") {
        // Align portal interior with existing obsidian pillars if present
        const leftIsPillar = this.world.getRawBlock(bx - 1, by + 1, bz, dim).name === "obsidian";
        const frameStartX = leftIsPillar ? bx - 1 : bx - 2;
        this.world.lightNetherPortalAt(frameStartX, by, bz, dim);
        this.stepTicks(1);
      }
    };

    bot.activateItem = (offHand = false) => {
      const held = offHand ? this.inventory.slots[45] : bot.heldItem;
      const heldName = held?.name || "";
      if (heldName === "shield") {
        bot._shieldRaised = true;
        return;
      }
      if (!offHand && heldName === "bow" && this.inventory.countByName("arrow") > 0) {
        bot._bowCharging = true;
        return;
      }
      if (!offHand && heldName === "water_bucket") {
        const bp = bot.entity.position.floored();
        const dim = bot.game.dimension;
        if (dim !== "the_nether") {
          const cur = this.world.getRawBlock(bp.x, bp.y, bp.z, dim);
          if (cur.name === "lava") {
            this.world.setBlock(bp.x, bp.y, bp.z, "obsidian", { dim });
          } else {
            this.world.setBlock(bp.x, bp.y, bp.z, "water", { dim });
          }
          this.entities._burnTicks = 0;
          replaceHeldSingleItem("bucket");
          this.invariants.metrics.waterBucketUses += 1;
        }
        return;
      }
      if (!offHand && (heldName === "ender_eye" || heldName === "eye_of_ender")) {
        this.inventory.consumeFromSlot(36 + this.inventory.quickBarSlot, 1);
        bot._syncHeldAndEquipment();
        this.invariants.metrics.eyeOfEnderUsed += 1;
        const eyeEnt = {
          id: this.entities.allocId(),
          name: "eye_of_ender",
          type: "object",
          position: vec3(bot.entity.position.x + 6, bot.entity.position.y + 3, bot.entity.position.z + 4),
          velocity: vec3(0.4, 0.2, 0.3),
        };
        this.entities.entities[eyeEnt.id] = eyeEnt;
        bot.emit("entitySpawn", eyeEnt);
      }
    };

    bot.deactivateItem = () => {
      bot._shieldRaised = false;
      if (bot._bowCharging) {
        bot._bowCharging = false;
        if (bot.heldItem?.name === "bow" && this.inventory.countByName("arrow") > 0) {
          this.inventory.consumeByName("arrow", 1);
          bot._syncHeldAndEquipment();
          this.invariants.metrics.rangedShotsFired += 1;
          // Hit closest hostile mob in look cone up to 24m
          const origin = bot.entity.position;
          const yaw = bot.entity.yaw ?? 0;
          const pitch = bot.entity.pitch ?? 0;
          const lx = -Math.sin(yaw) * Math.cos(pitch);
          const ly = Math.sin(pitch);
          const lz = -Math.cos(yaw) * Math.cos(pitch);
          let best = null;
          let bestDist = 24;
          for (const ent of Object.values(this.entities.entities)) {
            if (!ent || ent.type !== "mob") continue;
            const dx = ent.position.x - origin.x;
            const dy = ent.position.y + 1.0 - (origin.y + 1.62);
            const dz = ent.position.z - origin.z;
            const d = Math.hypot(dx, dy, dz);
            if (d < 0.5 || d > bestDist) continue;
            const dot = (dx * lx + dy * ly + dz * lz) / d;
            if (dot >= 0.85) {
              best = ent;
              bestDist = d;
            }
          }
          if (best) {
            this.entities.handleBotAttackEntity(bot, best, "bow");
          }
        }
      }
    };

    bot.consume = async () => {
      const held = bot.heldItem;
      if (!held) throw new Error("no_food_held");
      const stats = FOOD_STATS[held.name];
      if (!stats) throw new Error(`not_edible:${held.name}`);
      this.invariants.checkConsume({ itemName: held.name, tick: this.clock.worldTicks });
      this.stepTicks(2);
      this.inventory.consumeFromSlot(36 + this.inventory.quickBarSlot, 1);
      bot._syncHeldAndEquipment();
      bot.food = Math.min(20, (bot.food ?? 0) + stats.food);
      bot.foodSaturation = Math.min(bot.food, (bot.foodSaturation ?? 0) + stats.saturation);
      if (stats.toxic) {
        bot.food = Math.max(0, bot.food - 4);
      }
      bot.emit("health");
    };

    bot.chat = (msg) => {
      this.invariants.checkChatOutbound({ message: msg, tick: this.clock.worldTicks });
      bot.chatCalls.push(String(msg));
    };

    bot.stopDigging = () => {
      if (bot._isMining) {
        bot._digAborted = true;
      }
      bot._isMining = false;
      bot.targetDigBlock = null;
    };

    bot.dig = async (block) => {
      if (!block?.position) throw new Error("dig_invalid_block");
      this.invariants.checkReach({
        origin: bot.entity.position,
        target: block.position,
        kind: "dig",
        tick: this.clock.worldTicks,
      });
      const liveBlk = bot.blockAt(block.position);
      if (!liveBlk || liveBlk.name === "air" || liveBlk.name === "bedrock") {
        throw new Error(`cannot_dig:${liveBlk?.name || "null"}`);
      }
      bot._isMining = true;
      bot._digAborted = false;
      bot.targetDigBlock = liveBlk;
      try {
        if (this.digDurationMs > 0) {
          const sliceMs = 15;
          let elapsed = 0;
          while (elapsed < this.digDurationMs) {
            if (bot._digAborted) {
              this.invariants.metrics.midDigAborts += 1;
              throw new Error("Digging aborted");
            }
            const wait = Math.min(sliceMs, this.digDurationMs - elapsed);
            await sleepMs(wait);
            elapsed += wait;
            this.stepTicks(1);
            if (bot._digAborted) {
              this.invariants.metrics.midDigAborts += 1;
              throw new Error("Digging aborted");
            }
          }
        }
        if (["wheat", "carrots", "potatoes", "beetroots"].includes(liveBlk.name)) {
          this.invariants.metrics.cropsHarvested += 1;
        }
        const below = bot.blockAt(vec3(liveBlk.position.x, liveBlk.position.y - 1, liveBlk.position.z));
        let dropDepth = 0;
        for (let dy = 1; dy <= 6; dy += 1) {
          const check = this.world.getRawBlock(
            liveBlk.position.x,
            liveBlk.position.y - dy,
            liveBlk.position.z,
            bot.game.dimension,
          );
          if (check.name === "air" || check.name === "cave_air" || check.name === "void_air") {
            dropDepth += 1;
          } else {
            break;
          }
        }
        const isProt = this.world.isProtectedBlock(
          liveBlk.position.x,
          liveBlk.position.y,
          liveBlk.position.z,
          bot.game.dimension,
        );
        this.invariants.checkBlockBreak({
          block: liveBlk,
          botPos: bot.entity.position,
          isProtected: isProt,
          belowBlock: below,
          dropDepth,
          tick: this.clock.worldTicks,
        });

        const heldName = bot.heldItem?.name || "";
        const drops = resolveBlockDrops(liveBlk.name, heldName, {
          properties: liveBlk._simProperties || {},
          rng: this.clock.rng,
        });

        this.world.setBlock(
          liveBlk.position.x,
          liveBlk.position.y,
          liveBlk.position.z,
          "air",
          { dim: bot.game.dimension },
        );
        // If digging a bed, also remove adjacent bed half
        if (isBedBlockName(liveBlk.name)) {
          for (const [dx, dz] of [
            [1, 0],
            [-1, 0],
            [0, 1],
            [0, -1],
          ]) {
            const nb = this.world.getRawBlock(liveBlk.position.x + dx, liveBlk.position.y, liveBlk.position.z + dz, bot.game.dimension);
            if (nb.name === liveBlk.name) {
              this.world.setBlock(liveBlk.position.x + dx, liveBlk.position.y, liveBlk.position.z + dz, "air", { dim: bot.game.dimension });
              break;
            }
          }
        }

        // Spawn REAL dropped item entities (never materialize telepathically into inventory!)
        const dropOrigin = vec3(
          liveBlk.position.x + 0.5,
          liveBlk.position.y + 0.3,
          liveBlk.position.z + 0.5,
        );
        // If mined on an elevated cliff wall with air directly toward bot, nudge drop slightly outward
        const dirToBotX = Math.sign(bot.entity.position.x - dropOrigin.x);
        const dirToBotZ = Math.sign(bot.entity.position.z - dropOrigin.z);
        for (const d of drops) {
          this.entities.spawnItemDrop({
            pos: dropOrigin,
            itemName: d.name,
            count: d.count,
            scatter: { x: dirToBotX * 0.25, z: dirToBotZ * 0.25 },
            pickupDelayTicks: 1,
            bot,
          });
        }
        this.stepTicks(1);
      } finally {
        bot._isMining = false;
        bot.targetDigBlock = null;
      }
    };

    bot.placeBlock = async (refBlock, faceVec) => {
      if (!refBlock?.position || !faceVec) throw new Error("place_invalid_args");
      const held = bot.heldItem;
      if (!held || held.count <= 0) throw new Error("place_no_held_item");
      const px = Math.floor(refBlock.position.x + faceVec.x);
      const py = Math.floor(refBlock.position.y + faceVec.y);
      const pz = Math.floor(refBlock.position.z + faceVec.z);

      this.invariants.checkReach({
        origin: bot.entity.position,
        target: vec3(px, py, pz),
        kind: "place",
        tick: this.clock.worldTicks,
      });

      const cur = this.world.getRawBlock(px, py, pz, bot.game.dimension);
      if (!PASSABLE_BLOCKS.has(cur.name)) {
        throw new Error(`place_spot_occupied:${cur.name}`);
      }

      // Flint and steel lights an obsidian portal frame
      if (held.name === "flint_and_steel") {
        this.world.lightNetherPortalAt(px - 1, py - 1, pz, bot.game.dimension);
        this.stepTicks(1);
        return;
      }
      // Seed planting via placeBlock on farmland
      if (SEED_TO_CROP[held.name]) {
        this.inventory.consumeFromSlot(36 + this.inventory.quickBarSlot, 1);
        this.world.setBlock(px, py, pz, SEED_TO_CROP[held.name], {
          dim: bot.game.dimension,
          properties: { age: "0" },
        });
        this.invariants.metrics.cropsPlanted += 1;
        bot._syncHeldAndEquipment();
        this.stepTicks(1);
        return;
      }
      // Water bucket via placeBlock
      if (held.name === "water_bucket") {
        if (bot.game.dimension !== "the_nether") {
          this.world.setBlock(px, py, pz, "water", { dim: bot.game.dimension });
          this.entities._burnTicks = 0;
          replaceHeldSingleItem("bucket");
          this.invariants.metrics.waterBucketUses += 1;
        }
        this.stepTicks(1);
        return;
      }

      const blockDef = this.registry.blocksByName[held.name];
      if (!blockDef) throw new Error(`not_placeable_block:${held.name}`);

      bot._isBuilding = true;
      try {
        if (isBedBlockName(held.name)) {
          // Bed requires 2 adjacent passable horizontal cells on solid ground
          let headOffset = null;
          for (const [dx, dz] of [
            [1, 0],
            [0, 1],
            [-1, 0],
            [0, -1],
          ]) {
            const hCur = this.world.getRawBlock(px + dx, py, pz + dz, bot.game.dimension);
            const hFloor = this.world.isSolidAt(px + dx, py - 1, pz + dz, bot.game.dimension);
            if (PASSABLE_BLOCKS.has(hCur.name) && hFloor) {
              headOffset = [dx, dz];
              break;
            }
          }
          if (!headOffset) throw new Error("bed_obstructed");
          this.inventory.consumeFromSlot(36 + this.inventory.quickBarSlot, 1);
          this.world.setBlock(px, py, pz, held.name, { dim: bot.game.dimension, properties: { part: "foot" } });
          this.world.setBlock(px + headOffset[0], py, pz + headOffset[1], held.name, {
            dim: bot.game.dimension,
            properties: { part: "head" },
          });
        } else {
          this.inventory.consumeFromSlot(36 + this.inventory.quickBarSlot, 1);
          this.world.setBlock(px, py, pz, held.name, { dim: bot.game.dimension });
        }
        bot._syncHeldAndEquipment();
        this.invariants.metrics.blocksPlaced += 1;
        this.stepTicks(1);
      } finally {
        bot._isBuilding = false;
      }
    };

    bot.attack = (entity) => {
      if (!entity) return;
      this.invariants.checkReach({
        origin: bot.entity.position,
        target: entity.position,
        kind: "attack",
        tick: this.clock.worldTicks,
      });
      this.invariants.checkAttack({
        entity,
        heldWeapon: bot.heldItem?.name || "",
        nowMs: this.clock.nowMs,
        tick: this.clock.worldTicks,
      });
      this.entities.handleBotAttackEntity(bot, entity, bot.heldItem?.name || "");
      this.stepTicks(1);
    };

    bot.toss = async (itemType, _metadata, count = 1) => {
      const qty = Math.max(1, Math.floor(count));
      const def = this.registry.items[itemType];
      if (!def) throw new Error(`toss_unknown_item:${itemType}`);
      this.inventory.consumeById(itemType, qty);
      bot._syncHeldAndEquipment();
      // Toss forward ~2.4 blocks along current yaw so bot doesn't instantly re-pickup
      const yaw = bot.entity.yaw ?? 0;
      const fx = -Math.sin(yaw) * 2.4;
      const fz = -Math.cos(yaw) * 2.4;
      this.entities.spawnItemDrop({
        pos: vec3(bot.entity.position.x + fx, bot.entity.position.y + 0.5, bot.entity.position.z + fz),
        itemName: def.name,
        count: qty,
        scatter: { x: 0, z: 0 },
        pickupDelayTicks: 40,
        bot,
      });
      this.stepTicks(1);
    };

    bot.tossStack = async (item) => {
      if (!item) return;
      await bot.toss(item.type, item.metadata ?? null, item.count);
    };

    bot.recipesAll = (itemId, _metadata, craftingTable) => recipesAllFor(itemId, craftingTable);
    bot.recipesFor = (itemId, _metadata, minResultCount, craftingTable) =>
      recipesForInventory(itemId, minResultCount, craftingTable, (id) => this.inventory.countById(id));

    bot.craft = async (recipe, batches = 1, craftingTable = null) => {
      if (!recipe) throw new Error("missing_recipe");
      if (recipe.requiresTable && !craftingTable) {
        throw new Error("Recipe requires craftingTable");
      }
      const n = Math.max(1, Math.floor(batches));
      for (let i = 0; i < n; i += 1) {
        for (const d of recipe.delta) {
          if (d.count < 0) this.inventory.consumeById(d.id, -d.count);
        }
        const resDef = this.registry.items[recipe.result.id];
        this.inventory.addItem(resDef.name, recipe.result.count);
      }
      bot._syncHeldAndEquipment();
      this.stepTicks(1);
    };

    bot.openContainer = async (chestBlock) => {
      if (!chestBlock?.position) throw new Error("invalid_chest");
      this.invariants.checkReach({
        origin: bot.entity.position,
        target: chestBlock.position,
        kind: "chest",
        tick: this.clock.worldTicks,
      });
      // Vanilla blocked-lid chest check: opaque solid block directly above a chest blocks opening
      const above = this.world.getRawBlock(
        chestBlock.position.x,
        chestBlock.position.y + 1,
        chestBlock.position.z,
        bot.game.dimension,
      );
      if (
        chestBlock.name === "chest" &&
        above &&
        !PASSABLE_BLOCKS.has(above.name) &&
        above.name !== "glass" &&
        above.name !== "chest"
      ) {
        throw new Error("chest_lid_blocked");
      }
      const handle = this.world.openChestHandle(chestBlock.position, this.inventory, bot.game.dimension);
      bot.currentWindow = handle;
      const origClose = handle.close;
      handle.close = () => {
        origClose();
        if (bot.currentWindow === handle) bot.currentWindow = null;
        bot._syncHeldAndEquipment();
      };
      return handle;
    };
    bot.openChest = bot.openContainer;

    bot.openFurnace = async (furnaceBlock) => {
      if (!furnaceBlock?.position) throw new Error("invalid_furnace");
      this.invariants.checkReach({
        origin: bot.entity.position,
        target: furnaceBlock.position,
        kind: "furnace",
        tick: this.clock.worldTicks,
      });
      const handle = this.world.openFurnaceHandle(furnaceBlock.position, this.inventory, bot.game.dimension);
      bot.currentWindow = handle;
      const origClose = handle.close;
      handle.close = () => {
        origClose();
        if (bot.currentWindow === handle) bot.currentWindow = null;
        bot._syncHeldAndEquipment();
      };
      // Advance furnace ticks on output polls ONLY in fast mode (disable when smeltTickMs > 0!)
      if (this.autoTickFurnaceOnPoll) {
        const origOut = handle.outputItem;
        handle.outputItem = () => {
          this.stepTicks(1);
          return origOut();
        };
      }
      return handle;
    };

    bot.sleep = async (bedBlock) => {
      if (!bedBlock?.position || !isBedBlockName(bedBlock.name)) {
        throw new Error("invalid_bed");
      }
      // Vanilla Nether/End bed explosion!
      if (bot.game.dimension === "the_nether" || bot.game.dimension === "the_end") {
        this.invariants.metrics.netherBedExplosions += 1;
        this.invariants.record("nether_end_bed_explosion", "error", this.clock.worldTicks, {
          dimension: bot.game.dimension,
          pos: [bedBlock.position.x, bedBlock.position.y, bedBlock.position.z],
        });
        this.world.setBlock(bedBlock.position.x, bedBlock.position.y, bedBlock.position.z, "air", {
          dim: bot.game.dimension,
        });
        this.entities.applyBotDamage(bot, this.inventory, 25, null, { unblockable: true });
        throw new Error("bed_exploded_in_dimension");
      }
      const t = this.clock.timeOfDay;
      if (t < 12_541 || t > 23_458) {
        throw new Error("You can only sleep at night or during a thunderstorm");
      }
      for (const ent of Object.values(this.entities.entities)) {
        if (
          ent?.type === "mob" &&
          ["zombie", "skeleton", "creeper", "spider", "husk", "stray", "drowned", "enderman"].includes(ent.name) &&
          ent.position.distanceTo(bedBlock.position) <= 8.0
        ) {
          throw new Error("You may not rest now; there are monsters nearby");
        }
      }
      this.world.spawnPoint = {
        dimension: bot.game.dimension,
        pos: vec3(bedBlock.position.x + 0.5, bedBlock.position.y, bedBlock.position.z + 0.5),
      };
      bot.isSleeping = true;
      this.clock.sleepToMorning();
      bot.time.timeOfDay = this.clock.timeOfDay;
      bot.time.day = this.clock.day;
      bot.isSleeping = false;
      bot.emit("wake");
    };

    // Real mineflayer-pathfinder AStar event-driven navigator (triggers hasLiveEventDriver = true!)
    let currentMovements = new Movements(bot);
    let activeRunToken = 0;

    const getPathTo = (movements, goal, timeoutMs = this.astarTimeoutMs) => {
      const m = movements || currentMovements || new Movements(bot);
      const p = bot.entity.position.floored();
      const start = new Move(p.x, p.y, p.z, m.countScaffoldingItems(), 0);
      this.invariants.metrics.astarCalls += 1;
      const maxSearch = Math.min(48, Number(m.maxSearchDistance) || 48);
      const astar = new AStar(start, m, goal, timeoutMs, timeoutMs, maxSearch);
      return astar.compute();
    };

    const runGoalLoop = async (goal, dynamic, token) => {
      const maxRecomputes = 24;
      for (let round = 0; round < maxRecomputes; round += 1) {
        if (token !== activeRunToken) return;
        this.invariants.checkPlayerHalfWidth(bot.physics, this.clock.worldTicks);
        const m = currentMovements || new Movements(bot);
        const curFloor = bot.entity.position.floored();
        if (typeof goal.isEnd === "function" && goal.isEnd(curFloor)) {
          bot.emit("path_update", { status: "success", path: [] });
          if (token === activeRunToken) bot.emit("goal_reached", goal);
          return;
        }
        const res = getPathTo(m, goal, this.astarTimeoutMs);
        if (token !== activeRunToken) return;
        bot.emit("path_update", res);

        if (res.status === "noPath" || res.status === "timeout") {
          return;
        }
        const path = Array.isArray(res.path) ? res.path : [];
        if (path.length === 0) {
          if (typeof goal.isEnd === "function" && goal.isEnd(bot.entity.position.floored())) {
            bot.emit("goal_reached", goal);
          }
          return;
        }

        const stepLimit = dynamic ? Math.min(path.length, 6) : path.length;
        for (let i = 0; i < stepLimit; i += 1) {
          if (token !== activeRunToken) return;
          const step = path[i];

          // Execute required breaks along the A* path
          for (const bpos of step.toBreak || []) {
            if (token !== activeRunToken) return;
            const blk = bot.blockAt(bpos);
            if (blk && !PASSABLE_BLOCKS.has(blk.name)) {
              const bestTool = bot.pathfinder.bestHarvestTool(blk);
              if (bestTool && bot.heldItem?.name !== bestTool.name) {
                try {
                  await bot.equip(bestTool, "hand");
                } catch {
                  // Continue with current hand
                }
              }
              try {
                await bot.dig(blk);
              } catch {
                bot.emit("path_reset", "dig_error");
                return;
              }
            }
          }

          // Execute required scaffold placements along the A* path
          for (const pl of step.toPlace || []) {
            if (token !== activeRunToken) return;
            const targetPos = vec3(pl.x, pl.y, pl.z);
            const refPos = vec3(pl.x - pl.dx, pl.y - pl.dy, pl.z - pl.dz);
            const refBlk = bot.blockAt(refPos);
            const scafIds = new Set(m.scafoldingBlocks || []);
            const scafItem = this.inventory.items().find((it) => scafIds.has(it.type));
            if (!scafItem || !refBlk) {
              bot.emit("path_reset", "no_scaffolding_blocks");
              return;
            }
            try {
              await bot.equip(scafItem, "hand");
              await bot.placeBlock(refBlk, vec3(pl.dx, pl.dy, pl.dz));
            } catch {
              bot.emit("path_reset", "place_error");
              return;
            }
          }

          if (token !== activeRunToken) return;
          const prevPos = bot.entity.position.clone();
          const nextPos = vec3(step.x + 0.5, step.y, step.z + 0.5);
          // Sub-step diagonal/longer moves (<= 0.75m per micro-step) to satisfy Paper physics
          const totalDist = Math.hypot(nextPos.x - prevPos.x, nextPos.z - prevPos.z);
          const subSteps = Math.max(1, Math.ceil(totalDist / 0.75));
          const isJumpSpan =
            subSteps > 1 && (Boolean(step.parkour) || (totalDist > 1.05 && nextPos.y >= prevPos.y - 0.5));
          try {
            for (let s = 1; s <= subSteps; s += 1) {
              if (token !== activeRunToken) return;
              const frac = s / subSteps;
              const curPrev = bot.entity.position.clone();
              const subNext = vec3(
                prevPos.x + (nextPos.x - prevPos.x) * frac,
                s === subSteps ? nextPos.y : prevPos.y + (nextPos.y - prevPos.y) * frac,
                prevPos.z + (nextPos.z - prevPos.z) * frac,
              );
              const dx = subNext.x - curPrev.x;
              const dz = subNext.z - curPrev.z;
              if (Math.hypot(dx, dz) > 0.01) {
                bot.entity.yaw = Math.atan2(-dx, -dz);
              }
              const legal = this.invariants.checkStepMovement({
                prevPos: curPrev,
                nextPos: subNext,
                tick: this.clock.worldTicks,
              });
              if (!legal) {
                // Simulate Paper rubber-band
                bot.emit("path_reset", "rubber_band");
                return;
              }
              bot._midAirJump = isJumpSpan && s < subSteps;
              bot.entity.position = subNext;
              this.invariants.metrics.pathSteps += 1;
              const dimBefore = bot.game.dimension;
              const deathsBefore = this.invariants.metrics.deaths;
              this.stepTicks(1);
              // Dimension transition (portal) or death/respawn invalidates in-flight path
              if (bot.game.dimension !== dimBefore || this.invariants.metrics.deaths !== deathsBefore) {
                if (token === activeRunToken) {
                  activeRunToken += 1;
                  bot.emit("path_stop");
                }
                return;
              }
            }
          } finally {
            bot._midAirJump = false;
          }

          if (this.stepDelayMs > 0) {
            await sleepMs(this.stepDelayMs);
          }
        }

        if (token !== activeRunToken) return;
        if (!dynamic && typeof goal.isEnd === "function" && goal.isEnd(bot.entity.position.floored())) {
          bot.emit("goal_reached", goal);
          return;
        }
        if (res.status === "success" && !dynamic) {
          bot.emit("goal_reached", goal);
          return;
        }
      }
    };

    bot.pathfinder = {
      setMovements(m) {
        if (m) currentMovements = m;
      },
      getPathTo,
      setGoal(goal, dynamic = false) {
        activeRunToken += 1;
        const myToken = activeRunToken;
        if (!goal) {
          bot.emit("path_stop");
          return;
        }
        bot.emit("goal_updated", goal);
        void runGoalLoop(goal, Boolean(dynamic), myToken);
      },
      stop() {
        activeRunToken += 1;
        bot.emit("path_stop");
      },
      isMining: () => bot._isMining,
      isBuilding: () => bot._isBuilding,
      bestHarvestTool: (block) => {
        let fastest = Number.MAX_VALUE;
        let best = null;
        for (const tool of this.inventory.items()) {
          const dt = block.digTime(tool.type, false, false, false, [], {});
          if (dt < fastest) {
            fastest = dt;
            best = tool;
          }
        }
        return best;
      },
      goto: async (goal) => {
        return await new Promise((resolve, reject) => {
          const onReach = () => {
            cleanup();
            resolve();
          };
          const onStop = () => {
            cleanup();
            reject(new Error("path_stopped"));
          };
          const onUpdate = (r) => {
            if (r?.status === "noPath" || r?.status === "timeout") {
              cleanup();
              reject(new Error(r.status));
            }
          };
          const cleanup = () => {
            bot.removeListener("goal_reached", onReach);
            bot.removeListener("path_stop", onStop);
            bot.removeListener("path_update", onUpdate);
          };
          bot.on("goal_reached", onReach);
          bot.on("path_stop", onStop);
          bot.on("path_update", onUpdate);
          bot.pathfinder.setGoal(goal, false);
        });
      },
    };

    const clearBgTimers = () => {
      for (const tid of this._bgTimers) {
        clearInterval(tid);
      }
      this._bgTimers = [];
    };

    if (this.portalDwellTicks > 1) {
      const tid = setInterval(() => {
        if (!this.bot || this.bot !== bot || !bot.entity?.position) return;
        const bp = bot.entity.position;
        const feet = this.world.getRawBlock(bp.x, bp.y, bp.z, bot.game.dimension);
        if (feet?.name === "nether_portal") {
          this.stepTicks(1);
        }
      }, 20);
      if (typeof tid.unref === "function") tid.unref();
      this._bgTimers.push(tid);
    }

    if (this.smeltTickMs > 0) {
      const tid = setInterval(() => {
        if (!this.bot || this.bot !== bot) return;
        this.world.tickFurnaces();
      }, Math.max(10, Math.floor(this.smeltTickMs)));
      if (typeof tid.unref === "function") tid.unref();
      this._bgTimers.push(tid);
    }

    bot.quit = () => {
      activeRunToken += 1;
      clearBgTimers();
      bot.emit("end", "quit");
    };
    bot.end = () => {
      activeRunToken += 1;
      clearBgTimers();
      bot.emit("end", "end");
    };

    this.bot = bot;
    return bot;
  }

  inspect() {
    const bot = this.bot;
    const chestsOut = {};
    for (const [k, items] of this.world.chests.entries()) {
      chestsOut[k] = items.map((it) => `${it.name}:${it.count}`);
    }
    const dropsOut = Object.values(this.entities.entities)
      .filter((e) => e?.name === "item")
      .map((e) => ({
        id: e.id,
        item: e._dropItem,
        count: e._dropCount,
        pos: [
          Number(e.position.x.toFixed(2)),
          Number(e.position.y.toFixed(2)),
          Number(e.position.z.toFixed(2)),
        ],
      }));
    const mobsOut = Object.values(this.entities.entities)
      .filter((e) => e?.type === "mob")
      .map((e) => ({
        id: e.id,
        name: e.name,
        health: e.health,
        isScreaming: Boolean(e.isScreaming),
        pos: [
          Number(e.position.x.toFixed(2)),
          Number(e.position.y.toFixed(2)),
          Number(e.position.z.toFixed(2)),
        ],
      }));
    const playersOut = {};
    for (const [uname, rec] of Object.entries(this.entities.players)) {
      playersOut[uname] = {
        pos: [
          Number(rec.entity.position.x.toFixed(2)),
          Number(rec.entity.position.y.toFixed(2)),
          Number(rec.entity.position.z.toFixed(2)),
        ],
        receivedItems: rec.entity.receivedItems.slice(),
      };
    }

    return {
      preset: this.world.preset,
      dimension: this.world.dimension,
      worldTicks: this.clock.worldTicks,
      timeOfDay: this.clock.timeOfDay,
      day: this.clock.day,
      phase: this.clock.phase,
      spawnPoint: {
        dimension: this.world.spawnPoint.dimension,
        pos: [
          this.world.spawnPoint.pos.x,
          this.world.spawnPoint.pos.y,
          this.world.spawnPoint.pos.z,
        ],
      },
      bot: bot
        ? {
            pos: [
              Number(bot.entity.position.x.toFixed(2)),
              Number(bot.entity.position.y.toFixed(2)),
              Number(bot.entity.position.z.toFixed(2)),
            ],
            health: bot.health,
            food: bot.food,
            oxygenLevel: bot.oxygenLevel,
            heldItem: bot.heldItem?.name || "",
            shieldRaised: bot._shieldRaised,
            inventoryCounts: this.inventory.snapshotCounts(),
            freeSlots: this.inventory.emptySlotCount(),
            chatCalls: bot.chatCalls.slice(),
          }
        : null,
      chests: chestsOut,
      drops: dropsOut,
      mobs: mobsOut,
      players: playersOut,
      invariants: this.invariants.summary(),
    };
  }
}
