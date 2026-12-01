import fs from "node:fs";
import { randomUUID } from "node:crypto";
import vec3 from "vec3";
import mineflayer from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import {
  ChatRingBuffer,
  ProtocolError,
  hasForbiddenTargetOverride,
  normalizeCanonicalItemId,
  normalizePlayerId,
  sanitizeMcText,
} from "./protocol.mjs";
import {
  AUTO_DROP_JUNK_COOLDOWN_MS,
  LOW_FOOD_THRESHOLD,
  UNREACHABLE_BLOCK_TTL_MS,
  UnreachableBlockBlacklist,
  autoEquipBestGear,
  collectInventorySnapshot,
  countSafeFood,
  createAutoTorchState,
  createEmptyEquipment,
  createHazardState,
  createWaterFloatState,
  detectEnvironmentalHazard,
  equipBestHarvestTool,
  executeDropJunkAction,
  extractCanonicalItemName,
  getInventoryItems,
  hasTorchInInventory,
  parseDropJunkParams,
  performAutoEat,
  shouldTriggerAutoEat,
  tryAutoPlaceTorch,
  updateWaterFloatControl,
} from "./survival.mjs";
import {
  executeCraftAction,
  isCrampedEnclosedSpace,
  parseCraftParams,
} from "./crafting.mjs";
import { executeSmeltAction, parseSmeltParams } from "./smelting.mjs";
import { executeAcquireAction, parseAcquireParams } from "./acquire.mjs";
import {
  HAZARD_AVOID_BLOCKS,
  MOVEMENT_PROFILES,
  NATURAL_SCAFFOLD_BLOCKS,
  clearBotControlStates,
  isNaturalFoliageBlock,
  isNaturalSoftBlock,
  isNearPlayerStructure,
  navigateToGoal,
} from "./navigation.mjs";
import {
  SAFE_UNSTICK_SCAFFOLD_BLOCKS,
  applySafeMovements,
  checkHarvestToolTier,
  createShelterState,
  executeChestAction,
  executeGiveAction,
  executeHuntAction,
  executePlaceAction,
  executeShelterAction,
  executeSleepAction,
  hasExposedFace,
  isBedName,
  isDirectlyUnderfoot,
  parseChestParams,
  parseGiveParams,
  parseHuntParams,
  parsePlaceParams,
  parseShelterParams,
  waitForStableGround,
} from "./world_actions.mjs";
import {
  CREEPER_SAFE_DISTANCE,
  HOSTILE_MOBS,
  MELEE_EVADE_RADIUS,
  MELEE_FLEE_DISTANCE,
  RANGED_EVADE_RADIUS,
  RANGED_FLEE_DISTANCE,
  WATER_BLOCK_NAMES,
  applyNoDigMovements,
  avertGazeFromNeutralEnderman,
  computeRetreatTarget,
  createCombatState,
  findCriticalGoalInterruptThreat,
  findNearestCreeper,
  hasNearbyHostileOrProjectile,
  isEndermanProvoked,
  isLookTargetNearNeutralEnderman,
  isRangedHostileEntity,
  lowerShield,
  observeEndermanBehavior,
  recordBotHurtEndermanAggro,
  runGuardCombatStep,
  updateEvadeShieldDefense,
} from "./combat.mjs";

export { HOSTILE_MOBS };

const { goals } = pathfinderPkg;
const { GoalFollow, GoalNear, GoalNearXZ } = goals;

const SURVIVAL_INTERRUPTIBLE_GOALS = new Set([
  "goto",
  "explore",
  "gather",
  "mine",
  "craft",
  "smelt",
  "hunt",
  "acquire",
  "follow",
  "sleep",
  "chest",
  "place",
  "give",
  "drop_junk",
]);

const LIQUID_OR_AIR_GROUND = new Set([
  "water",
  "flowing_water",
  "bubble_column",
  "lava",
  "flowing_lava",
  "air",
  "cave_air",
  "void_air",
]);

const DRY_AIR_PASSABLE = new Set([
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

const SKY_TRANSPARENT_BLOCKS = new Set([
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

export const ALLOWED_GOAL_ACTIONS = new Set([
  "status",
  "connect",
  "disconnect",
  "goto",
  "explore",
  "mine",
  "gather",
  "follow",
  "look_signs",
  "observe",
  "build_plan",
  "chat",
  "stop",
  "idle",
  "craft",
  "smelt",
  "acquire",
  "guard",
  "evade",
  "hunt",
  "sleep",
  "chest",
  "place",
  "give",
  "shelter",
  "drop_junk",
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
  "stone",
  "cobblestone",
  "coal_ore",
  "deepslate_coal_ore",
  "iron_ore",
  "deepslate_iron_ore",
  "copper_ore",
  "deepslate_copper_ore",
  "gold_ore",
  "deepslate_gold_ore",
  "diamond_ore",
  "deepslate_diamond_ore",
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
  "spawner",
]);

const DEFAULT_MINE_BLOCKS = [
  "diamond_ore",
  "deepslate_diamond_ore",
  "iron_ore",
  "coal_ore",
  "stone",
];

const DEFAULT_GATHER_BLOCKS = [
  "oak_log",
  "birch_log",
  "spruce_log",
  "coal_ore",
  "cobblestone",
];

const STAY_CMD_RE = /停下|别动|原地|等我|待着|\bstay\b|\bstop\b/i;
const FOLLOW_CMD_RE = /跟上|过来|跟我走|跟我来|陪我|走吧|\bfollow\b|\bcome\b/i;
const GUARD_CMD_RE = /护卫|保护我|打怪|帮我打|警戒|战斗模式|\bguard\b/i;
const EVADE_CMD_RE = /躲避|别打|撤退|避战|躲怪|逃跑模式|\bevade\b/i;
const GREET_CMD_RE = /宝宝|哈基米|猫猫|geminy|吉米奈|大小姐|在吗|你好|\bhi\b|\bhello\b/i;

function roundCoord(v) {
  const num = Number(v);
  if (!Number.isFinite(num)) return 0;
  return Math.round(num * 10) / 10;
}

function readNonNegativeFinite(v) {
  if (typeof v !== "number" || !Number.isFinite(v)) return null;
  return Math.max(0, Math.round(v * 10) / 10);
}

function extractBuildTopic(params) {
  let raw = "";
  if (typeof params.topic === "string" && params.topic.trim()) {
    raw = params.topic;
  } else if (
    params.intent_note &&
    typeof params.intent_note === "object" &&
    typeof params.intent_note.note === "string"
  ) {
    raw = params.intent_note.note;
  } else if (typeof params.intent_note === "string") {
    raw = params.intent_note;
  }
  return sanitizeMcText(raw, 48) || "自由建造";
}

function extractCoords(params) {
  const src =
    params.x !== undefined || params.y !== undefined || params.z !== undefined
      ? params
      : params.args && typeof params.args === "object"
        ? params.args
        : params.payload && typeof params.payload === "object"
          ? params.payload
          : params;
  const x = Number(src.x);
  const y = Number(src.y);
  const z = Number(src.z);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
    return null;
  }
  return { x, y, z };
}

export class McRuntime {
  constructor({
    config,
    createBotFn = mineflayer.createBot,
    onEvent = () => {},
    snapshotIntervalMs = 10_000,
    milestoneCooldownMs = 60_000,
    actionTimeoutMs = 25_000,
    chatCooldownMs = 3_000,
    profilesFolder = "/tmp/mc_cache",
    nowFn = () => Date.now(),
    fetchFn = globalThis.fetch,
    powerPollIntervalMs = 2_000,
    powerWakeTimeoutMs = 90_000,
    idleDisconnectMs = undefined,
    soloMaxSessionMs = undefined,
    companionTickMs = 1_500,
    survivalTickMs = 1_500,
    eatTimeoutMs = 4_000,
    lowFoodCooldownMs = 180_000,
    soloWanderIntervalMs = 25_000,
    companionReplyCooldownMs = 5_000,
    hostileAlertCooldownMs = 60_000,
    pickupSettleMs = 120,
    smeltPollIntervalMs = 350,
    stuckCheckIntervalMs = 2_500,
    huntAttackCooldownMs = null,
    unreachableBlockTtlMs = UNREACHABLE_BLOCK_TTL_MS,
    autoTorchCooldownMs = 8_000,
    autoDropJunkCooldownMs = AUTO_DROP_JUNK_COOLDOWN_MS,
    dropJunkTossDelayMs = 50,
    playerSpottedCooldownMs = 30 * 60_000,
    playerRejoinSpottedMinAwayMs = 10 * 60_000,
  }) {
    this.config = config;
    this.createBotFn = createBotFn;
    this.onEvent = onEvent;
    this.snapshotIntervalMs = snapshotIntervalMs;
    this.milestoneCooldownMs = milestoneCooldownMs;
    this.actionTimeoutMs = Math.min(35_000, Math.max(100, actionTimeoutMs));
    this.pickupSettleMs =
      typeof pickupSettleMs === "number" && Number.isFinite(pickupSettleMs)
        ? Math.max(0, pickupSettleMs)
        : 120;
    this.smeltPollIntervalMs =
      typeof smeltPollIntervalMs === "number" && Number.isFinite(smeltPollIntervalMs)
        ? Math.max(10, smeltPollIntervalMs)
        : 350;
    this.stuckCheckIntervalMs =
      typeof stuckCheckIntervalMs === "number" && Number.isFinite(stuckCheckIntervalMs)
        ? Math.max(0, stuckCheckIntervalMs)
        : 2_500;
    this.huntAttackCooldownMs =
      typeof huntAttackCooldownMs === "number" && Number.isFinite(huntAttackCooldownMs) && huntAttackCooldownMs > 0
        ? huntAttackCooldownMs
        : null;
    this.chatCooldownMs =
      typeof chatCooldownMs === "number" && Number.isFinite(chatCooldownMs)
        ? Math.max(0, chatCooldownMs)
        : 3_000;
    this.profilesFolder = profilesFolder;
    this.nowFn = nowFn;
    this.fetchFn = fetchFn;
    this.powerPollIntervalMs =
      typeof powerPollIntervalMs === "number" && Number.isFinite(powerPollIntervalMs)
        ? Math.max(10, powerPollIntervalMs)
        : 2_000;
    this.powerWakeTimeoutMs =
      typeof powerWakeTimeoutMs === "number" && Number.isFinite(powerWakeTimeoutMs)
        ? Math.max(50, powerWakeTimeoutMs)
        : 90_000;
    const defaultIdleMinutes =
      typeof config.mcIdleDisconnectMinutes === "number" &&
      Number.isFinite(config.mcIdleDisconnectMinutes)
        ? config.mcIdleDisconnectMinutes
        : 20;
    this.idleDisconnectMs =
      typeof idleDisconnectMs === "number" && Number.isFinite(idleDisconnectMs)
        ? Math.max(0, idleDisconnectMs)
        : defaultIdleMinutes * 60_000;
    const defaultSoloMaxMinutes =
      typeof config.mcSoloMaxMinutes === "number" &&
      Number.isFinite(config.mcSoloMaxMinutes)
        ? config.mcSoloMaxMinutes
        : 90;
    this.soloMaxSessionMs =
      typeof soloMaxSessionMs === "number" && Number.isFinite(soloMaxSessionMs)
        ? Math.max(0, soloMaxSessionMs)
        : defaultSoloMaxMinutes * 60_000;

    this.connected = false;
    this.paused = false;
    this.dimension = "";
    this.pos = null;
    this.health = null;
    this.food = null;
    this.equipment = createEmptyEquipment();
    this.inventorySummary = [];
    this.freeSlots = null;
    this.safeFoodCount = null;
    this.inWater = false;
    this.inShelter = false;
    this.skyExposed = null;
    this.skyLight = null;
    this.combatMode = config.mcCombatMode === "guard" ? "guard" : "evade";
    this.guardTarget = "";
    this.timeOfDay = "";
    this.nearbyResources = [];
    this.activity = "待机";
    this.nearbyEntities = [];
    this.chatBuffer = new ChatRingBuffer(3, 120);
    this.updatedAt = this.nowFn() / 1000;

    this.bot = null;
    this._snapshotTimer = null;
    this._survivalTimer = null;
    this._combatMicroTimer = null;
    this._reconnectTimer = null;
    this._reconnectAttempts = 0;
    this._manualDisconnect = false;
    this._stopped = false;
    this._desiredConnected = false;
    this._wakeController = null;
    this._lastActivityOrHumanAtMs = this.nowFn();
    this._soloSinceMs = null;
    this._consecutiveReconnectFails = 0;
    this._activeGoalCancel = null;
    this._activeGoalMeta = null;
    this._lastGoalThreatCheckMs = 0;
    this._prevHealth = null;
    this._lastChatAtMs = -Infinity;
    this._milestoneCooldowns = new Map();
    this._waterFloatState = createWaterFloatState();
    this._shelterState = createShelterState();
    this._unreachableBlocks = new UnreachableBlockBlacklist({ ttlMs: unreachableBlockTtlMs });
    this._autoTorchState = createAutoTorchState();
    this._hazardState = createHazardState();
    this.autoTorchCooldownMs =
      typeof autoTorchCooldownMs === "number" && Number.isFinite(autoTorchCooldownMs)
        ? Math.max(0, autoTorchCooldownMs)
        : 8_000;
    this.autoDropJunkCooldownMs =
      typeof autoDropJunkCooldownMs === "number" && Number.isFinite(autoDropJunkCooldownMs)
        ? Math.max(0, autoDropJunkCooldownMs)
        : AUTO_DROP_JUNK_COOLDOWN_MS;
    this.dropJunkTossDelayMs =
      typeof dropJunkTossDelayMs === "number" && Number.isFinite(dropJunkTossDelayMs)
        ? Math.max(0, dropJunkTossDelayMs)
        : 50;
    this.playerSpottedCooldownMs =
      typeof playerSpottedCooldownMs === "number" && Number.isFinite(playerSpottedCooldownMs)
        ? Math.max(0, playerSpottedCooldownMs)
        : 30 * 60_000;
    this.playerRejoinSpottedMinAwayMs =
      typeof playerRejoinSpottedMinAwayMs === "number" && Number.isFinite(playerRejoinSpottedMinAwayMs)
        ? Math.max(0, playerRejoinSpottedMinAwayMs)
        : 10 * 60_000;
    this.companionTickMs =
      typeof companionTickMs === "number" && Number.isFinite(companionTickMs)
        ? Math.max(25, companionTickMs)
        : 1_500;
    this.survivalTickMs =
      typeof survivalTickMs === "number" && Number.isFinite(survivalTickMs)
        ? Math.max(25, survivalTickMs)
        : 1_500;
    this.eatTimeoutMs =
      typeof eatTimeoutMs === "number" && Number.isFinite(eatTimeoutMs)
        ? Math.max(50, eatTimeoutMs)
        : 4_000;
    this.lowFoodCooldownMs =
      typeof lowFoodCooldownMs === "number" && Number.isFinite(lowFoodCooldownMs)
        ? Math.max(0, lowFoodCooldownMs)
        : 180_000;
    this.soloWanderIntervalMs =
      typeof soloWanderIntervalMs === "number" && Number.isFinite(soloWanderIntervalMs)
        ? Math.max(50, soloWanderIntervalMs)
        : 25_000;
    this.companionReplyCooldownMs =
      typeof companionReplyCooldownMs === "number" && Number.isFinite(companionReplyCooldownMs)
        ? Math.max(0, companionReplyCooldownMs)
        : 5_000;
    this.hostileAlertCooldownMs =
      typeof hostileAlertCooldownMs === "number" && Number.isFinite(hostileAlertCooldownMs)
        ? Math.max(0, hostileAlertCooldownMs)
        : 60_000;
    this._companionTimer = null;
    this._stayPut = false;
    this._followingPlayer = null;
    this._explicitFollowPlayer = null;
    this._greetedPlayers = new Set();
    this._playerPresence = new Map();
    this._exploreHeadingRad = null;
    this._lastExploreSucceeded = false;
    this._exploreLastAtMs = -Infinity;
    this._exploreRecentPositions = [];
    this._lastSoloWanderAtMs = 0;
    this._lastAutoReplyAtMs = -Infinity;
    this._lastHostileAlertAtMs = -Infinity;
    this._lastLowFoodAtMs = -Infinity;
    this._lastAutoDropJunkAtMs = -Infinity;
    this._eatingLock = { eating: false };
    this._combatState = createCombatState();
    this._evadePlan = null;
    this._survivalTickRunning = false;
    this._companionTickRunning = false;
  }

  get _eating() {
    return this._eatingLock.eating;
  }

  set _eating(val) {
    this._eatingLock.eating = Boolean(val);
  }

  start() {
    this._stopped = false;
    const autoConnect = this.config.mcAutoConnect !== false;
    if (autoConnect && this.config.mcEnabled && this.config.mcConfigured && !this.paused) {
      this._desiredConnected = true;
      this._consecutiveReconnectFails = 0;
      this.connectBot();
    } else {
      this._desiredConnected = false;
      if (!this.activity.startsWith("筹备建造:")) {
        this.activity = this.paused ? "已暂停" : "待机";
      }
    }
  }

  stop() {
    this._stopped = true;
    this._desiredConnected = false;
    this._manualDisconnect = true;
    this._soloSinceMs = null;
    this._cancelWakePoll();
    this._clearReconnectTimer();
    this._stopSurvivalLoop();
    this._stopCompanionLoop();
    this._stopSnapshotTimer();
    this._cancelActiveGoal();
    this._teardownBot(true);
  }

  getHealthz() {
    return {
      status: "ok",
      bridge_ready: true,
      mc_enabled: this.config.mcEnabled,
      mc_configured: this.config.mcConfigured,
      mc_connected: this.connected,
      paused: this.paused,
    };
  }

  _resolveGuardTargetName() {
    if (this.combatMode !== "guard" || !this.connected) return "";
    if (this.guardTarget) {
      return normalizePlayerId(this.guardTarget);
    }
    const nearest = this.bot ? this._findNearestAllowedPlayer(this.bot) : null;
    return nearest ? normalizePlayerId(nearest.player.username) : "";
  }

  _collectReflexModes() {
    if (!this.connected) return [];
    const modes = [];
    if (this.config.mcAutoEat !== false) modes.push("auto_eat");
    if (this.equipment.off_hand === "shield") modes.push("shield_ready");
    if (this._combatState.shieldRaised) modes.push("shield_raised");
    if (this.bot && hasTorchInInventory(this.bot)) modes.push("auto_torch");
    if (this._shelterState.active) modes.push("sheltered");
    if (this._combatState.retreating) modes.push("combat_retreat");
    if (this._evadePlan) modes.push("evade_active");
    if (this._hazardState.activeHazard) modes.push(this._hazardState.activeHazard);
    if (this._unreachableBlocks.size(this.nowFn()) > 0) modes.push("unstuck_blacklist");
    return modes.slice(0, 8);
  }

  getSnapshot() {
    return {
      connected: this.connected,
      bridge_ready: true,
      mc_enabled: this.config.mcEnabled,
      mc_configured: this.config.mcConfigured,
      paused: this.paused,
      dimension: this.dimension,
      pos: this.pos ? [...this.pos] : null,
      health: this.health,
      food: this.food,
      equipment: this.connected ? { ...this.equipment } : createEmptyEquipment(),
      inventory_summary: this.connected ? [...this.inventorySummary] : [],
      free_slots: this.connected ? this.freeSlots : null,
      safe_food_count: this.connected ? this.safeFoodCount : null,
      in_water: this.connected ? Boolean(this.inWater) : false,
      in_shelter: this.connected ? Boolean(this._shelterState.active) : false,
      sky_exposed: this.connected ? this.skyExposed : null,
      sky_light: this.connected ? this.skyLight : null,
      combat_mode: this.combatMode,
      guard_target: this._resolveGuardTargetName(),
      time_of_day: this.connected ? this.timeOfDay : "",
      nearby_resources: this.connected ? [...this.nearbyResources] : [],
      reflex_modes: this.connected ? this._collectReflexModes() : [],
      active_task: this._activeGoalCancel && this.connected && !this.paused ? this.activeTask : "",
      activity: sanitizeMcText(this.activity, 64) || (this.connected ? "原地待命" : "待机"),
      nearby_entities: [...this.nearbyEntities],
      nearby_players: this._collectNearbyPlayers(),
      recent_chat_or_sign: this.chatBuffer.format(),
      updated_at: this.updatedAt,
    };
  }

  getStatusData() {
    const snap = this.getSnapshot();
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

  _touch() {
    this.updatedAt = this.nowFn() / 1000;
  }

  _emitSnapshot() {
    this._touch();
    this.onEvent("mc.snapshot", this.getSnapshot());
  }

  _emitMilestone(eventType, importance, payload) {
    const nowMs = this.nowFn();
    const lastMs = this._milestoneCooldowns.get(eventType) ?? -Infinity;
    if (eventType !== "mc_goal_completed" && nowMs - lastMs < this.milestoneCooldownMs) {
      return false;
    }
    this._milestoneCooldowns.set(eventType, nowMs);
    this.onEvent("mc.milestone", {
      event_type: eventType,
      event_id: randomUUID(),
      importance,
      payload,
    });
    return true;
  }

  _vecToTuple(vec) {
    if (!vec || typeof vec !== "object") return null;
    const x = Number(vec.x);
    const y = Number(vec.y);
    const z = Number(vec.z);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      return null;
    }
    return [roundCoord(x), roundCoord(y), roundCoord(z)];
  }

  _refreshFromBot() {
    const bot = this.bot;
    if (!bot || !this.connected) return;
    const newDim = sanitizeMcText(bot.game?.dimension || "", 24);
    const dimChanged = Boolean(this.dimension && newDim && newDim !== this.dimension);
    if (newDim) {
      this.dimension = newDim;
    }
    if (dimChanged) {
      this._unreachableBlocks.clear();
      this._autoTorchState = createAutoTorchState();
    }
    const nextPos = this._vecToTuple(bot.entity?.position);
    if (nextPos) {
      this.pos = nextPos;
    }
    const nextHealth = readNonNegativeFinite(bot.health);
    if (nextHealth !== null) {
      this.health = nextHealth;
    }
    const nextFood = readNonNegativeFinite(bot.food);
    if (nextFood !== null) {
      this.food = nextFood;
    }
    const invSnap = collectInventorySnapshot(bot);
    this.equipment = invSnap.equipment;
    this.inventorySummary = invSnap.inventory_summary;
    this.freeSlots = invSnap.free_slots;
    this.safeFoodCount = bot.inventory ? countSafeFood(bot) : null;
    this.inWater = this._isBotInWater(bot);
    this.inShelter = Boolean(this._shelterState.active);
    const sky = this._computeSkyTelemetry(bot);
    this.skyExposed = sky.skyExposed;
    this.skyLight = sky.skyLight;
    observeEndermanBehavior(bot, this._combatState, { nowMs: this.nowFn() });
    this.timeOfDay = this._computeTimeOfDay(bot);
    this.nearbyResources = this._collectNearbyResources(bot, 16);
    this.nearbyEntities = this._collectNearbyEntities(bot);
    if (this._hasOtherPlayer(bot)) {
      this._lastActivityOrHumanAtMs = this.nowFn();
    }
    this._syncSoloClock(bot);
    if (dimChanged) {
      this._emitSnapshot();
    }
  }

  _computeSkyTelemetry(bot) {
    if (!bot || !this.connected || !bot.entity?.position) {
      return { skyExposed: null, skyLight: null };
    }
    const dim = String(this.dimension || bot.game?.dimension || "").toLowerCase();
    if (dim && !dim.includes("overworld")) {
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

    if (this._shelterState.active) {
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

  _isBotInWater(bot) {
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
    return Boolean(this._waterFloatState?.floating || bot.entity?.isInWater);
  }

  _checkColumnDryness(bot, tx, tz, refY = 64) {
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

  _findDryLandCandidates(bot, maxRadius = 27, maxCandidates = 3) {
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

  _findNearestDryLand(bot, maxRadius = 27) {
    return this._findDryLandCandidates(bot, maxRadius, 1)[0] || null;
  }

  _syncSoloClock(bot = this.bot) {
    if (!bot || !this.connected) {
      this._soloSinceMs = null;
      return;
    }
    if (this._hasOtherPlayer(bot)) {
      this._soloSinceMs = null;
    } else if (this._soloSinceMs === null) {
      this._soloSinceMs = this.nowFn();
    }
  }

  _hasOtherPlayer(bot) {
    if (!bot || !bot.players || typeof bot.players !== "object") return false;
    for (const p of Object.values(bot.players)) {
      if (p && typeof p.username === "string" && p.username && p.username !== bot.username) {
        return true;
      }
    }
    return false;
  }

  _collectNearbyPlayers() {
    const bot = this.bot;
    if (!this.connected || !bot || !bot.players || typeof bot.players !== "object") {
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

  _collectNearbyEntities(bot) {
    const origin = bot.entity?.position;
    const rawEntities = Object.values(bot.entities || {});
    const withDist = [];
    for (const ent of rawEntities) {
      if (!ent || ent === bot.entity) continue;
      let dist = 0;
      if (origin && ent.position && typeof origin.distanceTo === "function") {
        dist = origin.distanceTo(ent.position);
        if (!Number.isFinite(dist) || dist > 24) continue;
      } else if (origin && ent.position) {
        const dx = (ent.position.x ?? 0) - (origin.x ?? 0);
        const dy = (ent.position.y ?? 0) - (origin.y ?? 0);
        const dz = (ent.position.z ?? 0) - (origin.z ?? 0);
        dist = Math.hypot(dx, dy, dz);
        if (!Number.isFinite(dist) || dist > 24) continue;
      }
      const entNameLower = String(ent.name || "").toLowerCase();
      const rawName =
        ent.type === "player" && ent.username
          ? ent.username
          : entNameLower === "enderman" && !isEndermanProvoked(ent, this._combatState, this.nowFn())
            ? "enderman(neutral)"
            : ent.name || ent.displayName || ent.type || "";
      const cleanName = sanitizeMcText(rawName, 24);
      if (cleanName) {
        withDist.push({ dist, label: cleanName });
      }
    }
    withDist.sort((a, b) => a.dist - b.dist);
    return withDist.slice(0, 5).map((item) => item.label);
  }

  _computeTimeOfDay(bot) {
    if (!bot || !this.connected) return "";
    const dim = String(this.dimension || bot.game?.dimension || "").toLowerCase();
    if (dim && !dim.includes("overworld")) return "";
    const rawTod = bot.time?.timeOfDay;
    if (typeof rawTod !== "number" || !Number.isFinite(rawTod)) return "";
    const tod = ((Math.floor(rawTod) % 24000) + 24000) % 24000;
    if (tod < 12000) return "day";
    if (tod < 13000) return "sunset";
    if (tod < 23000) return "night";
    return "sunrise";
  }

  _collectNearbyResources(bot, maxDistance = 16) {
    if (!bot || !this.connected || typeof bot.findBlocks !== "function" || !bot.entity?.position) {
      return [];
    }
    try {
      const positions =
        bot.findBlocks({
          matching: (b) => Boolean(b && (NEARBY_RESOURCE_BLOCKS.has(b.name) || isBedName(b.name))),
          point: bot.entity.position,
          maxDistance,
          count: 48,
        }) || [];
      const nowMs = this.nowFn();
      const seen = new Set();
      const ordered = [];
      for (const p of positions) {
        if (ordered.length >= 12) break;
        if (this._unreachableBlocks.has(p, nowMs)) continue;
        const blk = typeof bot.blockAt === "function" ? bot.blockAt(p) : null;
        const name = blk?.name;
        if (!name || (!NEARBY_RESOURCE_BLOCKS.has(name) && !isBedName(name)) || seen.has(name)) {
          continue;
        }
        seen.add(name);
        ordered.push(name);
      }
      return ordered;
    } catch {
      return [];
    }
  }

  _startSnapshotTimer() {
    this._stopSnapshotTimer();
    if (!this.connected) return;
    this._snapshotTimer = setInterval(() => {
      if (!this.connected || this._stopped) {
        this._stopSnapshotTimer();
        return;
      }
      this._refreshFromBot();
      if (
        this.connected &&
        this.soloMaxSessionMs > 0 &&
        !this._hasOtherPlayer(this.bot) &&
        this._soloSinceMs !== null &&
        this.nowFn() - this._soloSinceMs >= this.soloMaxSessionMs
      ) {
        this._cancelActiveGoal();
        this._desiredConnected = false;
        this._manualDisconnect = true;
        this._clearReconnectTimer();
        this._teardownBot(true);
        this.activity = "待机";
        this._emitMilestone("mc_idle_disconnected", "normal", { reason: "solo_session_limit" });
        this._emitSnapshot();
        return;
      }
      if (
        this.connected &&
        !this._activeGoalCancel &&
        this.idleDisconnectMs > 0 &&
        !this._hasOtherPlayer(this.bot) &&
        this.nowFn() - this._lastActivityOrHumanAtMs >= this.idleDisconnectMs
      ) {
        this._desiredConnected = false;
        this._manualDisconnect = true;
        this._clearReconnectTimer();
        this._teardownBot(true);
        this.activity = "待机";
        this._emitMilestone("mc_idle_disconnected", "normal", { reason: "idle_alone" });
        this._emitSnapshot();
        return;
      }
      this._emitSnapshot();
    }, this.snapshotIntervalMs);
    if (typeof this._snapshotTimer.unref === "function") {
      this._snapshotTimer.unref();
    }
  }

  _stopSnapshotTimer() {
    if (this._snapshotTimer) {
      clearInterval(this._snapshotTimer);
      this._snapshotTimer = null;
    }
  }

  _startSurvivalLoop() {
    this._stopSurvivalLoop();
    if (!this.connected) return;
    this._survivalTimer = setInterval(() => {
      if (!this.connected || this._stopped) {
        this._stopSurvivalLoop();
        return;
      }
      void this._survivalTick();
    }, this.survivalTickMs);
    if (typeof this._survivalTimer.unref === "function") {
      this._survivalTimer.unref();
    }
  }

  _stopSurvivalLoop() {
    if (this._survivalTimer) {
      clearInterval(this._survivalTimer);
      this._survivalTimer = null;
    }
  }

  async _survivalTick() {
    const bot = this.bot;
    if (!this.connected || !bot || this.paused || this._stopped || this._survivalTickRunning) {
      return;
    }
    this._survivalTickRunning = true;
    try {
      const nextHealth = readNonNegativeFinite(bot.health);
      if (nextHealth !== null) this.health = nextHealth;
      const nextFood = readNonNegativeFinite(bot.food);
      if (nextFood !== null) this.food = nextFood;
      this.timeOfDay = this._computeTimeOfDay(bot);

      // Priority 0: Immediate environmental self-preservation (lava/fire/low oxygen)
      const hazard = detectEnvironmentalHazard(bot);
      this._hazardState.activeHazard = hazard.hazard;
      if (hazard.hazard === "hazard_water") {
        try {
          bot.setControlState?.("jump", true);
          this._waterFloatState.floating = true;
        } catch {
          // Ignore jump errors
        }
      } else if (hazard.hazard === "hazard_fire") {
        if (hazard.severity >= 3 && this._activeGoalCancel && this.activeTask !== "shelter") {
          this._cancelActiveGoal();
        }
        const nowHazardMs = this.nowFn();
        try {
          bot.setControlState?.("jump", true);
        } catch {
          // Ignore jump errors
        }
        if (
          !this._activeGoalCancel &&
          bot.entity?.position &&
          nowHazardMs - this._hazardState.lastEscapeAtMs >= 2_500
        ) {
          this._hazardState.lastEscapeAtMs = nowHazardMs;
          const ox = Math.floor(bot.entity.position.x ?? 0);
          const oz = Math.floor(bot.entity.position.z ?? 0);
          applyNoDigMovements(bot);
          try {
            bot.setSprinting?.(true);
            bot.pathfinder?.setGoal?.(new GoalNearXZ(ox + 4, oz + 4, 1), true);
          } catch {
            // Ignore pathfinder errors
          }
          this.activity = "脱离岩浆火焰";
        }
      }

      updateWaterFloatControl(bot, this._waterFloatState);
      const nowTickMs = this.nowFn();
      observeEndermanBehavior(bot, this._combatState, { nowMs: nowTickMs });
      if (!this._eatingLock.eating && !this._shelterState.active) {
        avertGazeFromNeutralEnderman(bot, { combatState: this._combatState, nowMs: nowTickMs });
      }
      if (this._activeGoalMeta?.interruptable) {
        this._checkActiveGoalThreatInterrupt(bot, nowTickMs);
      } else if (
        !this._activeGoalCancel &&
        !this.config.mcCompanionMode &&
        this.combatMode !== "guard" &&
        (this._evadePlan || this._combatState.shieldRaised)
      ) {
        await this._runSurvivalDefenseStep(bot, nowTickMs);
      }

      if (
        this._shelterState.active &&
        this.timeOfDay === "day" &&
        !this._activeGoalCancel &&
        !this._eatingLock.eating
      ) {
        await executeShelterAction(
          bot,
          { mode: "exit" },
          {
            shelterState: this._shelterState,
            timeOfDay: this.timeOfDay,
            gotoGoal: (goal, sig) =>
              this._gotoGoal(goal, sig, {
                allowRockEscape: false,
                profileOpts: { thinkTimeout: 1_200, searchRadius: 20 },
              }),
            autoEquip: this.config.mcAutoEquip !== false,
          },
        );
        this._refreshFromBot();
        this.activity = this.paused ? "已暂停" : "原地待命";
        this._emitSnapshot();
      }

      if (this.config.mcAutoEat !== false) {
        let ateInTick = false;
        if (!this._eatingLock.eating && shouldTriggerAutoEat(this.health, this.food)) {
          const eatRes = await performAutoEat(bot, this._eatingLock, {
            health: this.health,
            eatTimeoutMs: this.eatTimeoutMs,
            onBeforeEat: () => lowerShield(bot, this._combatState),
          });
          ateInTick = Boolean(eatRes?.ate);
          this._refreshFromBot();
        }
        if (bot.inventory) {
          const safeFoodCount = countSafeFood(bot);
          const fullySatiatedWithReserve =
            safeFoodCount >= 1 &&
            !ateInTick &&
            this.food !== null &&
            this.food >= 20 &&
            (this.health === null || this.health >= 20);
          if (safeFoodCount <= LOW_FOOD_THRESHOLD && !fullySatiatedWithReserve) {
            const nowMs = this.nowFn();
            const wellFed = this.food !== null && this.food >= 18;
            const effectiveCooldownMs =
              wellFed && this._lastLowFoodAtMs > -Infinity
                ? Math.max(this.lowFoodCooldownMs, 20 * 60_000)
                : this.lowFoodCooldownMs;
            if (nowMs - this._lastLowFoodAtMs >= effectiveCooldownMs) {
              const imp =
                safeFoodCount === 0 && this.food !== null && this.food <= 10 ? "high" : "normal";
              const emitted = this._emitMilestone("mc_low_food", imp, {
                food: this.food,
                health: this.health,
                safe_food_count: safeFoodCount,
                dimension: this.dimension || "overworld",
              });
              if (emitted) {
                this._lastLowFoodAtMs = nowMs;
              }
            }
          }
        }
      }

      if (
        this.config.mcAutoEquip !== false &&
        !this._eatingLock.eating &&
        !this._activeGoalCancel &&
        bot.inventory
      ) {
        const equipped = await autoEquipBestGear(bot, { includeShield: true });
        if (equipped.length > 0) {
          this._refreshFromBot();
          this._emitSnapshot();
        }
      }

      if (
        !this._activeGoalCancel &&
        !this._eatingLock.eating &&
        !this._shelterState.active &&
        !this._hazardState.activeHazard &&
        !this._evadePlan &&
        !this._combatState.retreating
      ) {
        const torchRes = await tryAutoPlaceTorch(bot, this._autoTorchState, {
          nowMs: this.nowFn(),
          timeOfDay: this.timeOfDay,
          sheltered: this._shelterState.active,
          eating: this._eatingLock.eating,
          cooldownMs: this.autoTorchCooldownMs,
        });
        if (torchRes.placed) {
          this._refreshFromBot();
        }
      }

      if (
        !this._activeGoalCancel &&
        !this._eatingLock.eating &&
        !this._shelterState.active &&
        !this._hazardState.activeHazard &&
        !this._evadePlan &&
        !this._combatState.retreating &&
        bot.inventory &&
        (typeof bot.toss === "function" || typeof bot.tossStack === "function")
      ) {
        const nowDropMs = this.nowFn();
        const curFreeSlots = collectInventorySnapshot(bot).free_slots;
        if (
          curFreeSlots !== null &&
          curFreeSlots <= 1 &&
          nowDropMs - this._lastAutoDropJunkAtMs >= this.autoDropJunkCooldownMs &&
          !isCrampedEnclosedSpace(bot, { inShelter: false })
        ) {
          this._lastAutoDropJunkAtMs = nowDropMs;
          const dropRes = await executeDropJunkAction(
            bot,
            { max_stacks: 3 },
            {
              inShelter: false,
              isCramped: false,
              targetFreeSlots: 4,
              tossDelayMs: this.dropJunkTossDelayMs,
            },
          );
          if (dropRes.ok) {
            this._refreshFromBot();
            this._emitSnapshot();
          }
        }
      }
    } catch {
      // Never crash survival reflex tick
    } finally {
      this._survivalTickRunning = false;
    }
  }

  _triggerUrgentEat() {
    const bot = this.bot;
    if (
      this.config.mcAutoEat === false ||
      this._eatingLock.eating ||
      !this.connected ||
      !bot ||
      this.paused ||
      this._stopped
    ) {
      return;
    }
    void performAutoEat(bot, this._eatingLock, {
      health: this.health,
      eatTimeoutMs: this.eatTimeoutMs,
      onBeforeEat: () => lowerShield(bot, this._combatState),
    })
      .then(() => {
        if (this.connected && this.bot === bot) {
          this._refreshFromBot();
        }
      })
      .catch(() => {});
  }

  _clearCombatMicroTimer() {
    if (this._combatMicroTimer) {
      clearTimeout(this._combatMicroTimer);
      this._combatMicroTimer = null;
    }
  }

  _scheduleCombatMicroTick(cooldownMs = 625) {
    if (this._combatMicroTimer || !this.connected || this._stopped || this.paused) return;
    const delayMs = Math.max(80, Math.min(350, Math.floor((cooldownMs || 625) / 2)));
    this._combatMicroTimer = setTimeout(() => {
      this._combatMicroTimer = null;
      if (this.connected && !this._stopped && !this.paused && this.combatMode === "guard") {
        void this._companionTick();
      }
    }, delayMs);
    if (typeof this._combatMicroTimer.unref === "function") {
      this._combatMicroTimer.unref();
    }
  }

  _startCompanionLoop() {
    this._stopCompanionLoop();
    if (!this.connected) return;
    if (!this.config.mcCompanionMode && this.combatMode !== "guard") return;
    this._lastSoloWanderAtMs = this.nowFn() - Math.floor(this.soloWanderIntervalMs * 0.6);
    this._companionTimer = setInterval(() => {
      if (!this.connected || this._stopped) {
        this._stopCompanionLoop();
        return;
      }
      void this._companionTick();
    }, this.companionTickMs);
    if (typeof this._companionTimer.unref === "function") {
      this._companionTimer.unref();
    }
  }

  _stopCompanionLoop() {
    this._clearCombatMicroTimer();
    if (this._companionTimer) {
      clearInterval(this._companionTimer);
      this._companionTimer = null;
    }
  }

  _distanceBetween(a, b) {
    if (!a || !b) return Infinity;
    if (typeof a.distanceTo === "function") {
      const d = a.distanceTo(b);
      return Number.isFinite(d) ? d : Infinity;
    }
    return Math.hypot((b.x ?? 0) - (a.x ?? 0), (b.y ?? 0) - (a.y ?? 0), (b.z ?? 0) - (a.z ?? 0));
  }

  _lookAtEntity(bot, entity) {
    if (!bot || typeof bot.lookAt !== "function" || !entity?.position) return;
    const nowMs = this.nowFn();
    if (
      normalizeCanonicalItemId(String(entity.name || "")) === "enderman" &&
      !isEndermanProvoked(entity, this._combatState, nowMs)
    ) {
      return;
    }
    const pos = entity.position;
    const eyeTarget =
      typeof pos.offset === "function"
        ? pos.offset(0, 1.62, 0)
        : { x: pos.x ?? 0, y: (pos.y ?? 0) + 1.62, z: pos.z ?? 0 };
    if (isLookTargetNearNeutralEnderman(bot, eyeTarget, { combatState: this._combatState, nowMs })) {
      return;
    }
    try {
      const res = bot.lookAt(eyeTarget, true);
      if (res && typeof res.catch === "function") {
        res.catch(() => {});
      }
    } catch {
      // Ignore lookAt errors
    }
  }

  _tryCompanionChat(rawMsg) {
    const bot = this.bot;
    if (
      this.config.mcCompanionLocalChatReply === false ||
      !this.config.mcAllowChat ||
      !this.connected ||
      !bot ||
      typeof bot.chat !== "function"
    ) {
      return false;
    }
    const clean = sanitizeMcText(rawMsg, 100);
    if (!clean || clean.startsWith("/")) return false;
    const nowMs = this.nowFn();
    if (this.chatCooldownMs > 0 && nowMs - this._lastChatAtMs < this.chatCooldownMs) {
      return false;
    }
    if (
      this.companionReplyCooldownMs > 0 &&
      nowMs - this._lastAutoReplyAtMs < this.companionReplyCooldownMs
    ) {
      return false;
    }
    try {
      bot.chat(clean);
      this._lastChatAtMs = nowMs;
      this._lastAutoReplyAtMs = nowMs;
      return true;
    } catch {
      return false;
    }
  }

  _findNearestAllowedPlayer(bot) {
    if (!bot?.entity?.position || this.config.mcAllowedPlayers.size === 0) return null;
    const origin = bot.entity.position;
    let best = null;
    for (const p of Object.values(bot.players || {})) {
      if (!p || !p.username || p.username === bot.username || !p.entity?.position) continue;
      if (!this.config.mcAllowedPlayers.has(p.username.toLowerCase())) continue;
      const dist = this._distanceBetween(origin, p.entity.position);
      if (!best || dist < best.dist) {
        best = { player: p, dist };
      }
    }
    return best;
  }

  _findNearestHostile(bot, maxDist = MELEE_EVADE_RADIUS, nowMs = this.nowFn()) {
    if (!bot?.entity?.position) return null;
    const origin = bot.entity.position;
    let best = null;
    for (const ent of Object.values(bot.entities || {})) {
      if (!ent || ent === bot.entity || !ent.position) continue;
      const name = String(ent.name || "").toLowerCase();
      if (!HOSTILE_MOBS.has(name)) continue;
      if (name === "enderman" && !isEndermanProvoked(ent, this._combatState, nowMs)) continue;
      const dist = this._distanceBetween(origin, ent.position);
      if (dist <= maxDist && (!best || dist < best.dist)) {
        best = { entity: ent, name, dist };
      }
    }
    return best;
  }

  _findEvadeThreats(bot, nowMs = this.nowFn()) {
    if (!bot?.entity?.position) return null;
    const origin = bot.entity.position;
    const threats = [];
    let nearest = null;
    let hasRanged = false;

    for (const ent of Object.values(bot.entities || {})) {
      if (!ent || ent === bot.entity || !ent.position) continue;
      const name = String(ent.name || "").toLowerCase();
      if (!HOSTILE_MOBS.has(name)) continue;
      if (name === "enderman" && !isEndermanProvoked(ent, this._combatState, nowMs)) continue;
      const dist = this._distanceBetween(origin, ent.position);
      const isRanged = isRangedHostileEntity(ent, bot, dist);
      const radius = isRanged ? RANGED_EVADE_RADIUS : MELEE_EVADE_RADIUS;
      if (dist <= radius) {
        const entry = { entity: ent, name, dist, isRanged };
        threats.push(entry);
        if (isRanged) hasRanged = true;
        if (!nearest || dist < nearest.dist) {
          nearest = entry;
        }
      }
    }
    if (threats.length === 0) return null;

    let sumX = 0;
    let sumZ = 0;
    for (const t of threats) {
      sumX += t.entity.position.x ?? 0;
      sumZ += t.entity.position.z ?? 0;
    }
    return {
      threats,
      nearest,
      hasRanged,
      centroid: { x: sumX / threats.length, z: sumZ / threats.length },
    };
  }

  _computeFleeTarget(origin, threatInfo, allowed = null, angleDeg = 0, bot = this.bot) {
    const fleeDist = threatInfo.hasRanged ? RANGED_FLEE_DISTANCE : MELEE_FLEE_DISTANCE;
    const ox = origin.x ?? 0;
    const oy = origin.y ?? 64;
    const oz = origin.z ?? 0;
    const dx = ox - (threatInfo.centroid.x ?? 0);
    const dz = oz - (threatInfo.centroid.z ?? 0);
    const len = Math.hypot(dx, dz);
    const baseDirX = len > 0.05 ? dx / len : 1;
    const baseDirZ = len > 0.05 ? dz / len : 0;

    const projectDir = (deg, dist) => {
      let dirX = baseDirX;
      let dirZ = baseDirZ;
      if (deg !== 0) {
        const rad = (deg * Math.PI) / 180;
        const cos = Math.cos(rad);
        const sin = Math.sin(rad);
        dirX = baseDirX * cos - baseDirZ * sin;
        dirZ = baseDirX * sin + baseDirZ * cos;
      }
      return {
        tx: Math.round(ox + dirX * dist),
        tz: Math.round(oz + dirZ * dist),
      };
    };

    let { tx, tz } = projectDir(angleDeg, fleeDist);
    let pickedAllowed = false;
    if (
      angleDeg === 0 &&
      allowed &&
      allowed.dist <= 24 &&
      this._distanceBetween(allowed.player.entity.position, threatInfo.nearest.entity.position) >
        threatInfo.nearest.dist + 2
    ) {
      const ax = Math.round(allowed.player.entity.position.x ?? tx);
      const az = Math.round(allowed.player.entity.position.z ?? tz);
      const allowedCol = bot ? this._checkColumnDryness(bot, ax, az, oy) : { dry: true };
      if (allowedCol.dry) {
        tx = ax;
        tz = az;
        pickedAllowed = true;
      }
    }

    if (!pickedAllowed && bot && typeof bot.blockAt === "function") {
      const primaryCol = this._checkColumnDryness(bot, tx, tz, oy);
      if (!primaryCol.dry) {
        const probeAngles = [0, 30, -30, 60, -60, 90, -90, 120, -120];
        const probeDists = [
          fleeDist,
          Math.max(8, fleeDist - 6),
          Math.max(6, Math.round(fleeDist * 0.5)),
        ];
        let foundDry = null;
        outer: for (const dist of probeDists) {
          for (const offsetDeg of probeAngles) {
            const cand = projectDir(angleDeg + offsetDeg, dist);
            const col = this._checkColumnDryness(bot, cand.tx, cand.tz, oy);
            if (col.dry && !col.liquid) {
              foundDry = cand;
              break outer;
            }
          }
        }
        if (foundDry) {
          tx = foundDry.tx;
          tz = foundDry.tz;
        } else if (this._isBotInWater(bot)) {
          const dryShore = this._findNearestDryLand(bot, 27);
          if (
            dryShore &&
            (!threatInfo.nearest?.entity?.position ||
              this._distanceBetween(dryShore, threatInfo.nearest.entity.position) > 4.5)
          ) {
            tx = dryShore.x;
            tz = dryShore.z;
          }
        }
      }
    }

    return { tx, tz, fleeDist };
  }

  _isDefenseActivityActive() {
    return Boolean(
      this._evadePlan ||
        this._combatState.retreating ||
        this._combatState.shieldRaised ||
        this._combatState.activeTargetId !== null ||
        this.activity === "远离苦力怕" ||
        this.activity === "躲避怪物" ||
        this.activity === "举盾躲避",
    );
  }

  _interruptActiveGoalForSurvival(
    reason,
    { threatMob = "", nowMs = this.nowFn(), runDefense = true } = {},
  ) {
    const meta = this._activeGoalMeta;
    if (
      !meta ||
      !meta.interruptable ||
      !this.connected ||
      !this.bot ||
      this.paused ||
      this._stopped ||
      this._shelterState.active
    ) {
      return false;
    }
    const didInterrupt = meta.interrupt(reason, { threatMob });
    if (!didInterrupt) return false;
    if (runDefense) {
      void this._runImmediateSurvivalDefense(nowMs);
    }
    return true;
  }

  async _runImmediateSurvivalDefense(nowMs = this.nowFn()) {
    const bot = this.bot;
    if (!this.connected || !bot || this.paused || this._stopped || this._activeGoalCancel) {
      return;
    }
    if (this._companionTickRunning) return;
    this._companionTickRunning = true;
    try {
      await this._runSurvivalDefenseStep(bot, nowMs);
    } catch {
      // Never crash survival defense response
    } finally {
      this._companionTickRunning = false;
    }
  }

  _checkActiveGoalThreatInterrupt(bot, nowMs = this.nowFn(), { runDefense = true } = {}) {
    if (
      !bot ||
      !this.connected ||
      this.paused ||
      this._stopped ||
      this._shelterState.active ||
      !this._activeGoalMeta?.interruptable
    ) {
      return false;
    }
    observeEndermanBehavior(bot, this._combatState, { nowMs });
    const threat = findCriticalGoalInterruptThreat(bot, {
      combatState: this._combatState,
      nowMs,
    });
    if (!threat) return false;
    return this._interruptActiveGoalForSurvival("interrupted_by_threat", {
      threatMob: threat.name,
      nowMs,
      runDefense,
    });
  }

  _handleDamageInterrupt(
    bot,
    { damage = 0, newHealth = null, attacker = null, fromHurtEvent = false } = {},
  ) {
    if (!bot || !this.connected || this.paused || this._stopped) return false;
    const nowMs = this.nowFn();
    this._combatState.lastDamageAtMs = nowMs;
    recordBotHurtEndermanAggro(bot, this._combatState, { nowMs, attacker });
    observeEndermanBehavior(bot, this._combatState, { nowMs });

    if (!this._activeGoalMeta?.interruptable || this._shelterState.active) {
      return false;
    }
    const nearbyThreat = hasNearbyHostileOrProjectile(bot, {
      combatState: this._combatState,
      nowMs,
    });
    const hazard = detectEnvironmentalHazard(bot);
    const attackerName = attacker ? normalizeCanonicalItemId(String(attacker.name || "")) : "";
    const isFalling = typeof bot.entity?.velocity?.y === "number" && bot.entity.velocity.y <= -0.45;
    const isStarving = typeof this.food === "number" && this.food <= 0;
    const nonEnvSignificantHit =
      hazard.severity === 0 &&
      !isFalling &&
      !isStarving &&
      (fromHurtEvent || damage >= 2 || (newHealth !== null && newHealth <= 10));

    if (!attackerName && !nearbyThreat && !nonEnvSignificantHit) {
      return false;
    }

    return this._interruptActiveGoalForSurvival("interrupted_by_damage", {
      threatMob: attackerName || nearbyThreat?.name || "",
      nowMs,
      runDefense: true,
    });
  }

  async _runSurvivalDefenseStep(bot, nowMs = this.nowFn()) {
    const origin = bot?.entity?.position;
    if (!origin) return { handled: false };
    if (this._shelterState.active) {
      this.activity = "掩体避险";
      return { handled: true };
    }

    observeEndermanBehavior(bot, this._combatState, { nowMs });
    const allowed =
      this.combatMode === "guard"
        ? this._findGuardedPlayer(bot)
        : this._findNearestAllowedPlayer(bot);

    if (this.combatMode === "guard") {
      const combatRes = await runGuardCombatStep({
        bot,
        combatState: this._combatState,
        guardedPlayer: allowed?.player ?? null,
        health: this.health,
        food: this.food,
        nowMs,
        autoEquip: this.config.mcAutoEquip !== false,
        eating: this._eatingLock.eating,
        lookAtEntityFn: (b, e) => this._lookAtEntity(b, e),
        onNeedHealEat: () => this._triggerUrgentEat(),
        onCreeperAlert: (creeper) => this._handleCreeperAlert(creeper, allowed?.player ?? null),
        onRetreatAlert: (info) => this._handleCombatRetreatAlert(info),
      });
      if (combatRes.handled) {
        this._followingPlayer = null;
        this.activity = sanitizeMcText(combatRes.activity, 64) || "护卫警戒";
        if (combatRes.inCombat) {
          this._scheduleCombatMicroTick(combatRes.cooldownMs);
        } else {
          this._clearCombatMicroTimer();
        }
        return { handled: true };
      }
      this._clearCombatMicroTimer();
      return { handled: false, allowed };
    }

    this._clearCombatMicroTimer();
    const creeper = findNearestCreeper(bot, CREEPER_SAFE_DISTANCE);
    if (creeper) {
      lowerShield(bot, this._combatState);
      const rawDest = computeRetreatTarget(
        origin,
        creeper.entity.position,
        10,
        allowed?.player?.entity?.position ?? null,
      );
      let destX = rawDest.x;
      let destZ = rawDest.z;
      const creeperCol = this._checkColumnDryness(bot, destX, destZ, origin.y ?? 64);
      if (!creeperCol.dry) {
        const dryAlt = this._computeFleeTarget(
          origin,
          {
            threats: [creeper],
            nearest: creeper,
            hasRanged: false,
            centroid: { x: creeper.entity.position.x ?? 0, z: creeper.entity.position.z ?? 0 },
          },
          allowed,
          0,
          bot,
        );
        destX = dryAlt.tx;
        destZ = dryAlt.tz;
      }
      applyNoDigMovements(bot);
      try {
        bot.setSprinting?.(true);
        bot.pathfinder?.setGoal?.(new GoalNearXZ(destX, destZ, 2), true);
      } catch {
        // Ignore pathfinder errors
      }
      const creeperCurPos = this._vecToTuple(origin) || [origin.x ?? 0, origin.y ?? 64, origin.z ?? 0];
      this._evadePlan = {
        tx: destX,
        tz: destZ,
        setAtMs: nowMs,
        lastPos: creeperCurPos,
        angleIdx: 0,
        creeper: true,
      };
      this._followingPlayer = null;
      this.activity = "远离苦力怕";
      this._handleCreeperAlert(creeper, allowed?.player ?? null);
      return { handled: true };
    }

    const threatInfo = this._findEvadeThreats(bot, nowMs);
    if (threatInfo) {
      const shieldRes = updateEvadeShieldDefense({
        bot,
        combatState: this._combatState,
        threats: threatInfo.threats,
        nowMs,
        eating: this._eatingLock.eating,
        lookAtEntityFn: (b, e) => this._lookAtEntity(b, e),
      });
      const fleeAngles = [0, 60, -60, 120, -120];
      const curPos = this._vecToTuple(origin) || [origin.x ?? 0, origin.y ?? 64, origin.z ?? 0];
      let plan = this._evadePlan;
      let needNewGoal = !plan;
      let nextAngleIdx = plan ? plan.angleIdx : 0;
      if (plan) {
        const elapsedMs = nowMs - plan.setAtMs;
        const distToGoal = Math.hypot(curPos[0] - plan.tx, curPos[2] - plan.tz);
        const movedSincePlan = Math.hypot(
          curPos[0] - plan.lastPos[0],
          curPos[1] - plan.lastPos[1],
          curPos[2] - plan.lastPos[2],
        );
        const threatAhead =
          threatInfo.nearest.dist <= 5 &&
          (threatInfo.nearest.entity.position.x - curPos[0]) * (plan.tx - curPos[0]) +
            (threatInfo.nearest.entity.position.z - curPos[2]) * (plan.tz - curPos[2]) >
            0;
        if (elapsedMs >= 2_500 && movedSincePlan < 0.5 && !shieldRes.raised) {
          // Flee path appears blocked by terrain/trees; rotate angle and nudge jump.
          nextAngleIdx = (plan.angleIdx + 1) % fleeAngles.length;
          needNewGoal = true;
          try {
            bot.setControlState?.("jump", true);
            setTimeout(() => {
              try {
                bot.setControlState?.("jump", false);
              } catch {
                // Ignore
              }
            }, 220);
          } catch {
            // Ignore
          }
        } else if (distToGoal <= 3 || threatAhead || elapsedMs >= 4_500) {
          nextAngleIdx = threatAhead ? (plan.angleIdx + 1) % fleeAngles.length : 0;
          needNewGoal = true;
        }
      }
      if (needNewGoal) {
        const angleDeg = fleeAngles[nextAngleIdx] ?? 0;
        const { tx, tz } = this._computeFleeTarget(origin, threatInfo, allowed, angleDeg, bot);
        applyNoDigMovements(bot);
        try {
          if (!shieldRes.raised) {
            bot.setSprinting?.(true);
          }
          bot.pathfinder?.setGoal?.(new GoalNearXZ(tx, tz, 2), true);
        } catch {
          // Ignore pathfinder errors
        }
        this._evadePlan = {
          tx,
          tz,
          setAtMs: nowMs,
          lastPos: curPos,
          angleIdx: nextAngleIdx,
        };
      } else if (!shieldRes.raised) {
        try {
          bot.setSprinting?.(true);
        } catch {
          // Ignore sprint errors
        }
      }
      this._followingPlayer = null;
      this.activity = shieldRes.raised ? "举盾躲避" : "躲避怪物";
      if (allowed && nowMs - this._lastHostileAlertAtMs >= this.hostileAlertCooldownMs) {
        if (this._tryCompanionChat("呀！旁边有怪物靠近我，快救救猫猫喵~")) {
          this._lastHostileAlertAtMs = nowMs;
        }
      }
      return { handled: true };
    }

    const hadDefense = Boolean(this._evadePlan || this._combatState.shieldRaised);
    lowerShield(bot, this._combatState);
    this._combatState.shieldWindowStartMs = -Infinity;
    this._evadePlan = null;
    if (
      hadDefense &&
      !this.paused &&
      (this.activity === "远离苦力怕" || this.activity === "躲避怪物" || this.activity === "举盾躲避")
    ) {
      this.activity = "原地待命";
    }
    return { handled: false, allowed };
  }

  _findGuardedPlayer(bot) {
    if (!bot?.entity?.position || this.config.mcAllowedPlayers.size === 0) return null;
    if (this.guardTarget) {
      const targetLower = this.guardTarget.toLowerCase();
      if (this.config.mcAllowedPlayers.has(targetLower)) {
        for (const p of Object.values(bot.players || {})) {
          if (
            p &&
            typeof p.username === "string" &&
            p.username.toLowerCase() === targetLower &&
            p.username !== bot.username &&
            p.entity?.position
          ) {
            return { player: p, dist: this._distanceBetween(bot.entity.position, p.entity.position) };
          }
        }
      }
    }
    return this._findNearestAllowedPlayer(bot);
  }

  _handleCreeperAlert(creeper, nearbyPlayer) {
    const nowMs = this.nowFn();
    this._emitMilestone("mc_creeper_alert", "high", {
      distance: roundCoord(creeper.dist),
      pos: this._vecToTuple(creeper.entity?.position),
      dimension: this.dimension || "overworld",
      combat_mode: this.combatMode,
      action: "retreat_standoff",
    });
    if (nearbyPlayer && nowMs - this._lastHostileAlertAtMs >= this.hostileAlertCooldownMs) {
      if (this._tryCompanionChat("小心！旁边有苦力怕，我先拉远距离躲开喵~")) {
        this._lastHostileAlertAtMs = nowMs;
      }
    }
  }

  _handleCombatRetreatAlert({ health, food }) {
    this._emitMilestone("mc_combat_retreat", "high", {
      health,
      food,
      reason: "low_health",
      resume_health: 12,
      dimension: this.dimension || "overworld",
    });
  }

  async _companionTick() {
    const bot = this.bot;
    if (
      (!this.config.mcCompanionMode && this.combatMode !== "guard") ||
      !this.connected ||
      !bot ||
      this.paused ||
      this._stopped ||
      this._companionTickRunning
    ) {
      return;
    }
    const origin = bot.entity?.position;
    if (!origin) return;

    this._companionTickRunning = true;
    try {
      const nowMs = this.nowFn();
      const nextHealth = readNonNegativeFinite(bot.health);
      if (nextHealth !== null) this.health = nextHealth;
      const nextFood = readNonNegativeFinite(bot.food);
      if (nextFood !== null) this.food = nextFood;

      // While a bounded goal is running, check for immediate critical threats instead of
      // staying blind for up to 35s; cancel interruptible goals and immediately defend/evade.
      if (this._activeGoalCancel) {
        if (!this._activeGoalMeta?.interruptable) {
          return;
        }
        const interrupted = this._checkActiveGoalThreatInterrupt(bot, nowMs, { runDefense: false });
        if (!interrupted) {
          return;
        }
      }

      // 1. Combat / Self-preservation layer
      const defenseRes = await this._runSurvivalDefenseStep(bot, nowMs);
      if (defenseRes.handled) {
        return;
      }
      const allowed =
        defenseRes.allowed !== undefined
          ? defenseRes.allowed
          : this.combatMode === "guard"
            ? this._findGuardedPlayer(bot)
            : this._findNearestAllowedPlayer(bot);

      // 2. Accompany nearest / guarded whitelisted player (look + optional follow)
      if (allowed) {
        const uname = sanitizeMcText(allowed.player.username, 20);
        const key = allowed.player.username.toLowerCase();
        this._lookAtEntity(bot, allowed.player.entity);
        if (!this._greetedPlayers.has(key)) {
          this._greetedPlayers.add(key);
          try {
            bot.swingArm?.("right");
          } catch {
            // Ignore swing errors
          }
          this._tryCompanionChat("来啦！看到你上线了喵~");
        }
        const allowAutoFollow =
          this.combatMode === "guard" ||
          this.config.mcCompanionLocalChatReply !== false ||
          (typeof this._explicitFollowPlayer === "string" &&
            this._explicitFollowPlayer.toLowerCase() === key);
        if (allowAutoFollow && !this._stayPut && allowed.dist > 4.2) {
          if (this.combatMode === "guard") {
            applyNoDigMovements(bot);
          } else {
            this._ensurePathfinder(bot);
          }
          try {
            bot.pathfinder?.setGoal?.(new GoalFollow(allowed.player.entity, 3), true);
            this._followingPlayer = allowed.player.username;
            this.activity = this.combatMode === "guard" ? `护卫:${uname}` : `陪伴:${uname}`;
          } catch {
            // Ignore pathfinder errors
          }
        } else if (allowAutoFollow && allowed.dist <= 3.6 && this._followingPlayer) {
          try {
            bot.pathfinder?.setGoal?.(null);
          } catch {
            // Ignore stop errors
          }
          this._followingPlayer = null;
          this.activity = this._stayPut
            ? `原地等${uname}`
            : this.combatMode === "guard"
              ? `守护${uname}`
              : `陪在${uname}身边`;
        }
        return;
      }

      // 3. Gentle solo stroll when alone (only when L0 local companion is driving; never override L2)
      if (
        this.config.mcCompanionMode &&
        this.config.mcCompanionLocalChatReply !== false &&
        !this._stayPut &&
        nowMs - this._lastSoloWanderAtMs >= this.soloWanderIntervalMs
      ) {
        this._lastSoloWanderAtMs = nowMs;
        let chosen = null;
        if (this._isBotInWater(bot)) {
          const dryShore = this._findNearestDryLand(bot, 27);
          if (dryShore) {
            chosen = { wx: dryShore.x, wz: dryShore.z };
          }
        } else {
          for (let i = 0; i < 8; i += 1) {
            const dx = (Math.random() < 0.5 ? -1 : 1) * (6 + Math.floor(Math.random() * 6));
            const dz = (Math.random() < 0.5 ? -1 : 1) * (6 + Math.floor(Math.random() * 6));
            const wx = Math.round((origin.x ?? 0) + dx);
            const wz = Math.round((origin.z ?? 0) + dz);
            const col = this._checkColumnDryness(bot, wx, wz, origin.y ?? 64);
            if (col.dry && !col.liquid) {
              chosen = { wx, wz };
              break;
            }
          }
        }
        if (chosen) {
          this._ensurePathfinder(bot);
          try {
            bot.pathfinder?.setGoal?.(new GoalNearXZ(chosen.wx, chosen.wz, 2), false);
            this.activity = "四周闲逛";
          } catch {
            // Ignore wander errors
          }
        }
      }
    } catch {
      // Never crash companion/combat loop
    } finally {
      this._companionTickRunning = false;
    }
  }

  _handleCompanionChat(username, rawMessage) {
    if (
      (!this.config.mcCompanionMode && this.combatMode !== "guard") ||
      this.paused ||
      !this.connected ||
      !this.bot
    ) {
      return;
    }
    if (!username || !this.config.mcAllowedPlayers.has(username.toLowerCase())) return;
    const trimmed = String(rawMessage || "").trim();
    if (!trimmed || trimmed.startsWith("/")) return;
    const cleanUser = sanitizeMcText(username, 20);
    const cleanMsg = sanitizeMcText(trimmed, 80);
    if (!cleanMsg) return;
    this._lastActivityOrHumanAtMs = this.nowFn();
    this._emitMilestone("mc_player_chat", "normal", {
      player: cleanUser,
      message: cleanMsg,
    });
    const matched = Object.values(this.bot.players || {}).find(
      (p) =>
        p &&
        typeof p.username === "string" &&
        p.username.toLowerCase() === username.toLowerCase(),
    );
    if (matched?.entity) {
      this._lookAtEntity(this.bot, matched.entity);
    }
    if (this.config.mcCompanionLocalChatReply === false) {
      return;
    }
    if (EVADE_CMD_RE.test(cleanMsg)) {
      this.combatMode = "evade";
      this.guardTarget = "";
      this._clearCombatMicroTimer();
      lowerShield(this.bot, this._combatState);
      this._combatState.retreating = false;
      this._combatState.activeTargetId = null;
      this.activity = "躲避模式";
      this._tryCompanionChat("好哒，切回躲避模式，遇到怪我会先躲开喵~");
      this._emitSnapshot();
      return;
    }
    if (GUARD_CMD_RE.test(cleanMsg)) {
      this.combatMode = "guard";
      this.guardTarget = normalizePlayerId(matched?.username || cleanUser);
      this._stayPut = false;
      this.activity = this.guardTarget ? `护卫:${this.guardTarget}` : "护卫警戒";
      if (!this._companionTimer) {
        this._startCompanionLoop();
      }
      this._tryCompanionChat("收到！进入护卫模式，猫猫来保护你喵~");
      this._emitSnapshot();
      return;
    }
    if (STAY_CMD_RE.test(cleanMsg)) {
      this._stayPut = true;
      this._followingPlayer = null;
      try {
        this.bot.pathfinder?.stop?.();
        this.bot.pathfinder?.setGoal?.(null);
      } catch {
        // Ignore stop errors
      }
      this.activity = `原地等${cleanUser}`;
      this._tryCompanionChat("好哒，我乖乖站在这里等你喵~");
      this._emitSnapshot();
      return;
    }
    if (FOLLOW_CMD_RE.test(cleanMsg)) {
      this._stayPut = false;
      if (matched?.entity) {
        this._ensurePathfinder(this.bot);
        try {
          this.bot.pathfinder?.setGoal?.(new GoalFollow(matched.entity, 3), true);
          this._followingPlayer = matched.username;
        } catch {
          // Ignore follow errors
        }
      }
      this.activity = `陪伴:${cleanUser}`;
      this._tryCompanionChat("来啦来啦！这就跟上你喵~");
      this._emitSnapshot();
      return;
    }
    if (GREET_CMD_RE.test(cleanMsg)) {
      try {
        this.bot.swingArm?.("right");
      } catch {
        // Ignore swing errors
      }
      const hostile = this._findNearestHostile(this.bot, 12);
      const reply =
        hostile || (this.health !== null && this.health <= 16)
          ? "在呢在呢！刚才旁边有怪欺负我，快保护猫猫喵~"
          : "在呢！我看到你啦，这就陪着你一起玩喵~";
      this._tryCompanionChat(reply);
      this._emitSnapshot();
    }
  }

  _clearReconnectTimer() {
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
  }

  _powerdHeaders(hasJsonBody = false) {
    const headers = {};
    if (this.config.mcPowerdToken) {
      headers.Authorization = `Bearer ${this.config.mcPowerdToken}`;
    }
    if (hasJsonBody) {
      headers["Content-Type"] = "application/json";
    }
    return headers;
  }

  _cancelWakePoll() {
    if (this._wakeController) {
      const ctrl = this._wakeController;
      this._wakeController = null;
      if (!ctrl.signal.aborted) {
        ctrl.abort();
      }
    }
  }

  _sleepAbortable(ms, signal, { unref = false } = {}) {
    if (signal?.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      const onAbort = () => {
        clearTimeout(timer);
        resolve(false);
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener?.("abort", onAbort);
        resolve(true);
      }, ms);
      if (unref && typeof timer.unref === "function") {
        timer.unref();
      }
      signal?.addEventListener?.("abort", onAbort, { once: true });
    });
  }

  _startWakePoll() {
    this._cancelWakePoll();
    const controller = new AbortController();
    this._wakeController = controller;
    const signal = controller.signal;
    const wallStart = Date.now();
    const logicalStart = this.nowFn();

    (async () => {
      try {
        while (!signal.aborted && !this._stopped && this._desiredConnected && !this.paused) {
          const waited = await this._sleepAbortable(this.powerPollIntervalMs, signal, {
            unref: true,
          });
          if (!waited || signal.aborted || this._stopped || !this._desiredConnected || this.paused) {
            return;
          }
          if (this.connected || this.bot) {
            return;
          }
          try {
            const reqSignal =
              typeof AbortSignal.any === "function"
                ? AbortSignal.any([signal, AbortSignal.timeout(4_000)])
                : AbortSignal.timeout(4_000);
            const resp = await this.fetchFn(`${this.config.mcPowerdUrl}/status`, {
              method: "GET",
              headers: this._powerdHeaders(false),
              signal: reqSignal,
            });
            if (signal.aborted || this._stopped || !this._desiredConnected || this.paused) {
              return;
            }
            if (resp && resp.ok) {
              const body = await resp.json().catch(() => ({}));
              if (body && body.ready === true) {
                if (this._wakeController === controller) {
                  this._wakeController = null;
                }
                if (!signal.aborted && !this._stopped && this._desiredConnected && !this.paused) {
                  this.connectBot();
                }
                return;
              }
              if (body && body.state === "stopped") {
                break;
              }
            }
          } catch {
            // Transient poll error; keep retrying until timeout or cancellation
          }
          const elapsed = Math.max(Date.now() - wallStart, this.nowFn() - logicalStart);
          if (elapsed >= this.powerWakeTimeoutMs) {
            break;
          }
        }
        if (
          this._wakeController === controller &&
          !signal.aborted &&
          !this._stopped &&
          !this.connected
        ) {
          this._wakeController = null;
          this._desiredConnected = false;
          if (!this.activity.startsWith("筹备建造:")) {
            this.activity = this.paused ? "已暂停" : "待机";
          }
          this._emitSnapshot();
        }
      } finally {
        if (this._wakeController === controller) {
          this._wakeController = null;
        }
      }
    })();
  }

  _scheduleReconnect() {
    this._clearReconnectTimer();
    if (
      this._stopped ||
      this._manualDisconnect ||
      !this._desiredConnected ||
      this.paused ||
      !this.config.mcEnabled ||
      !this.config.mcConfigured
    ) {
      return;
    }
    this._consecutiveReconnectFails += 1;
    if (this.config.mcAutoConnect === false && this._consecutiveReconnectFails >= 3) {
      this._desiredConnected = false;
      this._reconnectAttempts = 0;
      if (!this.activity.startsWith("筹备建造:")) {
        this.activity = "待机";
      }
      this._emitSnapshot();
      return;
    }
    const baseMs = Math.min(60_000, 5000 * 2 ** Math.min(this._reconnectAttempts, 4));
    this._reconnectAttempts += 1;
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (!this._stopped && !this._manualDisconnect && this._desiredConnected && !this.paused) {
        this.connectBot();
      }
    }, baseMs);
    if (typeof this._reconnectTimer.unref === "function") {
      this._reconnectTimer.unref();
    }
  }

  _cancelActiveGoal() {
    this._activeGoalMeta = null;
    if (this._activeGoalCancel) {
      const fn = this._activeGoalCancel;
      this._activeGoalCancel = null;
      fn();
    }
  }

  _ensurePathfinder(bot, opts = {}) {
    applySafeMovements(bot, opts);
  }

  connectBot() {
    if (this.bot || this._stopped) return;
    if (!this.config.mcEnabled || !this.config.mcConfigured) return;

    this._manualDisconnect = false;
    this._clearReconnectTimer();
    if (!this.activity.startsWith("筹备建造:")) {
      this.activity = "连接中";
    }

    if (this.config.mcAuth === "microsoft") {
      fs.mkdirSync(this.profilesFolder, { recursive: true, mode: 0o700 });
    }

    const opts = {
      host: this.config.mcHost,
      port: this.config.mcPort,
      username: this.config.mcUsername,
      auth: this.config.mcAuth,
      viewDistance: this.config.mcViewDistance,
      hideErrors: true,
      logErrors: false,
      profilesFolder: this.config.mcAuth === "microsoft" ? this.profilesFolder : false,
    };
    if (this.config.mcVersion) {
      opts.version = this.config.mcVersion;
    }

    let bot;
    try {
      bot = this.createBotFn(opts);
    } catch {
      this._scheduleReconnect();
      return;
    }
    this.bot = bot;

    bot.on("inject_allowed", () => {
      if (this.bot !== bot) return;
      this._ensurePathfinder(bot);
    });

    bot.on("spawn", () => {
      if (this.bot !== bot) return;
      this._ensurePathfinder(bot);
      this.connected = true;
      this._reconnectAttempts = 0;
      this._consecutiveReconnectFails = 0;
      this._lastActivityOrHumanAtMs = this.nowFn();
      this._syncSoloClock(bot);
      this.dimension = sanitizeMcText(bot.game?.dimension || "overworld", 24) || "overworld";
      this.pos = this._vecToTuple(bot.entity?.position);
      this.health = readNonNegativeFinite(bot.health);
      this.food = readNonNegativeFinite(bot.food);
      this._prevHealth = this.health;
      const invSnap = collectInventorySnapshot(bot);
      this.equipment = invSnap.equipment;
      this.inventorySummary = invSnap.inventory_summary;
      this.freeSlots = invSnap.free_slots;
      this.safeFoodCount = bot.inventory ? countSafeFood(bot) : null;
      this.inWater = this._isBotInWater(bot);
      this.inShelter = Boolean(this._shelterState.active);
      const sky = this._computeSkyTelemetry(bot);
      this.skyExposed = sky.skyExposed;
      this.skyLight = sky.skyLight;
      this.timeOfDay = this._computeTimeOfDay(bot);
      this.nearbyResources = this._collectNearbyResources(bot, 16);
      this.nearbyEntities = this._collectNearbyEntities(bot);
      if (
        !this.activity ||
        this.activity === "待机" ||
        this.activity === "连接中" ||
        this.activity === "唤醒MC服务端中" ||
        this.activity === "连接已断开" ||
        this.activity === "等待复活"
      ) {
        this.activity = this.paused ? "已暂停" : "原地待命";
      }
      this._startSnapshotTimer();
      this._startSurvivalLoop();
      this._startCompanionLoop();
      this._emitSnapshot();
    });

    bot.on("physicsTick", () => {
      if (this.bot !== bot || !this.connected || this.paused || this._stopped) return;
      const nowMs = this.nowFn();
      if (nowMs - this._waterFloatState.lastCheckMs < 250) return;
      this._waterFloatState.lastCheckMs = nowMs;
      updateWaterFloatControl(bot, this._waterFloatState);
      observeEndermanBehavior(bot, this._combatState, { nowMs });
      if (!this._eatingLock.eating && !this._shelterState.active) {
        avertGazeFromNeutralEnderman(bot, { combatState: this._combatState, nowMs });
      }
      if (this._activeGoalMeta?.interruptable) {
        this._checkActiveGoalThreatInterrupt(bot, nowMs);
      }
    });

    bot.on("respawn", () => {
      if (this.bot !== bot) return;
      this._waterFloatState.floating = false;
      this._shelterState.active = false;
      this._shelterState.capPos = null;
      this._shelterState.holePos = null;
      this._shelterState.surfaceY = null;
      this._unreachableBlocks.clear();
      this._autoTorchState = createAutoTorchState();
      this._hazardState = createHazardState();
      const newDim = sanitizeMcText(bot.game?.dimension || "", 24);
      const changed = newDim && newDim !== this.dimension;
      if (newDim) this.dimension = newDim;
      this.pos = this._vecToTuple(bot.entity?.position);
      this.health = readNonNegativeFinite(bot.health);
      this.food = readNonNegativeFinite(bot.food);
      this._prevHealth = this.health;
      this._combatState.retreating = false;
      this._combatState.aggroEndermen?.clear?.();
      this._combatState.endermanTracker?.clear?.();
      lowerShield(bot, this._combatState);
      const invSnap = collectInventorySnapshot(bot);
      this.equipment = invSnap.equipment;
      this.inventorySummary = invSnap.inventory_summary;
      this.freeSlots = invSnap.free_slots;
      this.safeFoodCount = bot.inventory ? countSafeFood(bot) : null;
      this.inWater = this._isBotInWater(bot);
      this.inShelter = false;
      const sky = this._computeSkyTelemetry(bot);
      this.skyExposed = sky.skyExposed;
      this.skyLight = sky.skyLight;
      this.timeOfDay = this._computeTimeOfDay(bot);
      this.nearbyResources = this._collectNearbyResources(bot, 16);
      this.nearbyEntities = this._collectNearbyEntities(bot);
      if (this.activity === "等待复活") {
        this.activity = this.paused ? "已暂停" : "原地待命";
      }
      if (changed || this.connected) {
        this._emitSnapshot();
      }
    });

    bot.on("health", () => {
      if (this.bot !== bot || !this.connected) return;
      const newHealth = readNonNegativeFinite(bot.health);
      const prev = this._prevHealth;
      if (newHealth !== null && prev !== null && newHealth < prev) {
        this._handleDamageInterrupt(bot, {
          damage: prev - newHealth,
          newHealth,
        });
      }
      this._refreshFromBot();
      if (
        newHealth !== null &&
        prev !== null &&
        newHealth > 0 &&
        newHealth <= 6 &&
        newHealth < prev
      ) {
        this._emitMilestone("mc_health_alert", "high", {
          health: newHealth,
          dimension: this.dimension || "overworld",
          pos: this.pos,
        });
        this._emitSnapshot();
      }
      this._prevHealth = newHealth;
    });

    bot.on("entityHurt", (entity) => {
      if (this.bot !== bot || !this.connected) return;
      if (entity && entity === bot.entity) {
        this._handleDamageInterrupt(bot, {
          newHealth: readNonNegativeFinite(bot.health),
          fromHurtEvent: true,
        });
      }
    });

    bot.on("hurt", (attacker) => {
      if (this.bot !== bot || !this.connected) return;
      this._handleDamageInterrupt(bot, {
        newHealth: readNonNegativeFinite(bot.health),
        attacker: attacker && typeof attacker === "object" ? attacker : null,
        fromHurtEvent: true,
      });
    });

    bot.on("death", () => {
      if (this.bot !== bot) return;
      this._cancelActiveGoal();
      this._clearCombatMicroTimer();
      lowerShield(bot, this._combatState);
      this._combatState.retreating = false;
      this._combatState.activeTargetId = null;
      this._combatState.shieldWindowStartMs = -Infinity;
      this._combatState.aggroEndermen?.clear?.();
      this._combatState.endermanTracker?.clear?.();
      this._evadePlan = null;
      this._waterFloatState.floating = false;
      this._shelterState.active = false;
      this._shelterState.capPos = null;
      this._shelterState.holePos = null;
      this._shelterState.surfaceY = null;
      this.inShelter = false;
      this._unreachableBlocks.clear();
      this._autoTorchState = createAutoTorchState();
      this._hazardState = createHazardState();
      const prevActivity = sanitizeMcText(this.activity, 48) || "探索";
      this._refreshFromBot();
      this.health = 0;
      this._prevHealth = 0;
      this.activity = "等待复活";
      this._emitMilestone("mc_death", "high", {
        dimension: this.dimension || "overworld",
        pos: this.pos,
        activity: prevActivity,
      });
      this._emitSnapshot();
    });

    bot.on("playerJoined", (player) => {
      if (this.bot !== bot || !this.connected) return;
      if (
        player &&
        typeof player.username === "string" &&
        player.username &&
        player.username !== bot.username
      ) {
        const key = player.username.toLowerCase();
        const nowMs = this.nowFn();
        const prev = this._playerPresence.get(key);
        if (prev) {
          prev.rejoinEligible =
            prev.leftAtMs !== null &&
            Number.isFinite(prev.leftAtMs) &&
            nowMs - prev.leftAtMs >= this.playerRejoinSpottedMinAwayMs;
          prev.leftAtMs = null;
          prev.online = true;
        } else {
          this._playerPresence.set(key, {
            lastSpottedAtMs: -Infinity,
            leftAtMs: null,
            rejoinEligible: false,
            online: true,
          });
        }
        this._soloSinceMs = null;
      } else if (this._hasOtherPlayer(this.bot)) {
        this._soloSinceMs = null;
      }
    });

    bot.on("playerLeft", (player) => {
      if (this.bot !== bot || !this.connected) return;
      if (
        player &&
        typeof player.username === "string" &&
        player.username &&
        player.username !== bot.username
      ) {
        const key = player.username.toLowerCase();
        const prev = this._playerPresence.get(key) || {
          lastSpottedAtMs: -Infinity,
          leftAtMs: null,
          rejoinEligible: false,
          online: false,
        };
        prev.online = false;
        prev.leftAtMs = this.nowFn();
        prev.rejoinEligible = false;
        this._playerPresence.set(key, prev);
      }
      this._syncSoloClock(bot);
    });

    bot.on("chat", (username, message) => {
      if (this.bot !== bot) return;
      if (username === bot.username) return;
      if (this._hasOtherPlayer(this.bot)) {
        this._soloSinceMs = null;
      }
      const cleanUser = sanitizeMcText(username, 40);
      const cleanMsg = sanitizeMcText(message, 80);
      if (!cleanUser && !cleanMsg) return;
      this.chatBuffer.push(cleanUser ? `${cleanUser}: ${cleanMsg}` : cleanMsg);
      this._handleCompanionChat(username, message);
    });

    bot.on("entitySpawn", (entity) => {
      if (this.bot !== bot || !this.connected) return;
      if (
        !entity ||
        entity === bot.entity ||
        entity.type !== "player" ||
        !entity.username ||
        entity.username === bot.username
      ) {
        return;
      }
      const cleanName = sanitizeMcText(entity.username, 40);
      if (!cleanName) return;
      this._tryEmitPlayerSpotted(cleanName, this._vecToTuple(entity.position));
    });

    bot.on("kicked", () => {
      if (this.bot !== bot) return;
      this._handleBotEnd(bot);
    });

    bot.on("error", () => {
      if (this.bot !== bot) return;
      if (!this.connected) {
        this._handleBotEnd(bot);
      }
    });

    bot.on("end", () => {
      if (this.bot !== bot) return;
      this._handleBotEnd(bot);
    });
  }

  _tryEmitPlayerSpotted(cleanName, pos) {
    if (!cleanName) return false;
    const key = cleanName.toLowerCase();
    const nowMs = this.nowFn();
    const rec = this._playerPresence.get(key) || {
      lastSpottedAtMs: -Infinity,
      leftAtMs: null,
      rejoinEligible: false,
      online: true,
    };
    const isFirstSighting = !Number.isFinite(rec.lastSpottedAtMs);
    const leftLongEnough =
      Boolean(rec.rejoinEligible) ||
      (rec.leftAtMs !== null &&
        Number.isFinite(rec.leftAtMs) &&
        nowMs - rec.leftAtMs >= this.playerRejoinSpottedMinAwayMs);
    const cooldownElapsed =
      Number.isFinite(rec.lastSpottedAtMs) &&
      nowMs - rec.lastSpottedAtMs >= this.playerSpottedCooldownMs;

    if (!isFirstSighting && !leftLongEnough && !cooldownElapsed) {
      rec.leftAtMs = null;
      rec.rejoinEligible = false;
      rec.online = true;
      this._playerPresence.set(key, rec);
      return false;
    }

    const emitted = this._emitMilestone("mc_player_spotted", "normal", {
      player: cleanName,
      pos,
    });
    if (emitted) {
      rec.lastSpottedAtMs = nowMs;
      rec.leftAtMs = null;
      rec.rejoinEligible = false;
      rec.online = true;
      this._playerPresence.set(key, rec);
    }
    return emitted;
  }

  _handleBotEnd(bot) {
    if (this.bot !== bot) return;
    const wasConnected = this.connected;
    this._stopSurvivalLoop();
    this._stopCompanionLoop();
    this._stopSnapshotTimer();
    this._cancelActiveGoal();
    lowerShield(bot, this._combatState);
    this._combatState = createCombatState();
    this._waterFloatState = createWaterFloatState();
    this._shelterState = createShelterState();
    this._unreachableBlocks.clear();
    this._autoTorchState = createAutoTorchState();
    this._hazardState = createHazardState();
    this._eatingLock.eating = false;
    this._followingPlayer = null;
    this._explicitFollowPlayer = null;
    this._greetedPlayers.clear();
    this._playerPresence.clear();
    this._exploreHeadingRad = null;
    this._lastExploreSucceeded = false;
    this._exploreLastAtMs = -Infinity;
    this._exploreRecentPositions = [];
    this._lastAutoDropJunkAtMs = -Infinity;
    this.bot = null;
    this.connected = false;
    this._soloSinceMs = null;
    this.dimension = "";
    this.pos = null;
    this.health = null;
    this.food = null;
    this.equipment = createEmptyEquipment();
    this.inventorySummary = [];
    this.freeSlots = null;
    this.safeFoodCount = null;
    this.inWater = false;
    this.inShelter = false;
    this.skyExposed = null;
    this.skyLight = null;
    this.guardTarget = "";
    this.timeOfDay = "";
    this.nearbyResources = [];
    this.nearbyEntities = [];
    this._prevHealth = null;
    if (!this.activity.startsWith("筹备建造:")) {
      this.activity = this._manualDisconnect ? "待机" : "连接已断开";
    }
    if (wasConnected || this._manualDisconnect) {
      this._emitSnapshot();
    }
    this._scheduleReconnect();
  }

  _teardownBot(intentional) {
    const bot = this.bot;
    this._soloSinceMs = null;
    if (!bot) return;
    this.bot = null;
    this._stopSurvivalLoop();
    this._stopCompanionLoop();
    this._stopSnapshotTimer();
    this._cancelActiveGoal();
    lowerShield(bot, this._combatState);
    this._combatState = createCombatState();
    this._waterFloatState = createWaterFloatState();
    this._shelterState = createShelterState();
    this._unreachableBlocks.clear();
    this._autoTorchState = createAutoTorchState();
    this._hazardState = createHazardState();
    this._eatingLock.eating = false;
    this._followingPlayer = null;
    this._greetedPlayers.clear();
    const wasConnected = this.connected;
    this.connected = false;
    this.dimension = "";
    this.pos = null;
    this.health = null;
    this.food = null;
    this.equipment = createEmptyEquipment();
    this.inventorySummary = [];
    this.freeSlots = null;
    this.safeFoodCount = null;
    this.inWater = false;
    this.inShelter = false;
    this.skyExposed = null;
    this.skyLight = null;
    this.guardTarget = "";
    this.timeOfDay = "";
    this.nearbyResources = [];
    this.nearbyEntities = [];
    this._prevHealth = null;
    if (intentional && !this.activity.startsWith("筹备建造:")) {
      this.activity = "待机";
    }
    try {
      if (typeof bot.quit === "function") {
        bot.quit();
      } else if (typeof bot.end === "function") {
        bot.end();
      }
    } catch {
      // Ignore socket teardown errors
    }
    if (wasConnected) {
      this._emitSnapshot();
    }
  }

  _stopBackgroundMotion(bot = this.bot, { clearFollowing = true } = {}) {
    this._evadePlan = null;
    if (clearFollowing) {
      this._followingPlayer = null;
    }
    this._clearCombatMicroTimer();
    if (bot) {
      if (this._combatState?.shieldRaised) {
        lowerShield(bot, this._combatState);
      }
      try {
        bot.pathfinder?.stop?.();
        bot.pathfinder?.setGoal?.(null);
      } catch {
        // Ignore pathfinder stop errors
      }
      clearBotControlStates(bot);
    }
  }

  _restoreActivityAfterGoal(outcome) {
    if (this.paused) {
      this.activity = "已暂停";
      return;
    }
    if (!this.connected) {
      this.activity = "待机";
      return;
    }
    if (outcome?.interrupted && this._isDefenseActivityActive()) {
      return;
    }
    this.activity = this._shelterState.active ? "掩体避险" : "原地待命";
  }

  _buildInterruptedGoalResponse(outcome, actionLabel, extraFields = {}) {
    const reason = outcome?.interruptReason || outcome?.reason || "interrupted_by_threat";
    const mob = outcome?.threatMob || outcome?.threat_mob || "";
    const summary =
      reason === "interrupted_by_damage"
        ? mob
          ? `${actionLabel}因受到${mob}伤害中断，已切入躲避/防卫`
          : `${actionLabel}因受伤中断，已切入躲避/防卫`
        : reason === "interrupted_by_hazard"
          ? `${actionLabel}因环境危险中断，已停止作业`
          : reason === "interrupted_by_low_health"
            ? mob
              ? `${actionLabel}因残血遇险(${mob})中断，已切入躲避/回血`
              : `${actionLabel}因残血遇险中断，已切入躲避/回血`
            : mob
              ? `${actionLabel}因附近威胁(${mob})中断，已切入躲避/防卫`
              : `${actionLabel}因敌对威胁中断，已切入躲避/防卫`;
    return {
      ok: false,
      accepted: true,
      bridge_ready: true,
      paused: false,
      interrupted: true,
      reason,
      ...(mob ? { threat_mob: mob } : {}),
      ...extraFields,
      summary,
      snapshot: this.getSnapshot(),
    };
  }

  async _runBoundedGoal(actionType, timeoutMs, fn) {
    this._cancelActiveGoal();
    this._stopBackgroundMotion(this.bot, { clearFollowing: actionType !== "follow" });
    const boundedMs = Math.min(35_000, Math.max(100, timeoutMs ?? this.actionTimeoutMs));
    const controller = new AbortController();
    let timer = null;
    let timedOut = false;
    let interruptInfo = null;
    let resolveAbort = null;

    const cancel = () => {
      if (this._activeGoalCancel === cancel) {
        this._activeGoalCancel = null;
      }
      if (this._activeGoalMeta?.cancel === cancel) {
        this._activeGoalMeta = null;
      }
      if (!controller.signal.aborted) {
        controller.abort(interruptInfo?.reason || "mc_goal_cancelled");
      }
      try {
        this.bot?.stopDigging?.();
      } catch {
        // Ignore stopDigging errors
      }
      try {
        this.bot?.pathfinder?.stop?.();
        this.bot?.pathfinder?.setGoal?.(null);
      } catch {
        // Ignore pathfinder stop errors
      }
      clearBotControlStates(this.bot);
      if (resolveAbort) {
        const cb = resolveAbort;
        resolveAbort = null;
        cb();
      }
    };

    const meta = {
      actionType,
      cancel,
      interruptable: SURVIVAL_INTERRUPTIBLE_GOALS.has(actionType),
      interrupt: (reason, details = {}) => {
        if (interruptInfo || timedOut || controller.signal.aborted) return false;
        interruptInfo = {
          reason: reason || "interrupted_by_threat",
          threatMob: sanitizeMcText(details?.threatMob || "", 32),
        };
        cancel();
        return true;
      },
    };

    this.activeTask = actionType;
    this._activeGoalCancel = cancel;
    this._activeGoalMeta = meta;
    this._emitSnapshot();

    const abortPromise = new Promise((resolve) => {
      resolveAbort = () => {
        if (timedOut) {
          resolve({ timedOut: true });
        } else if (interruptInfo) {
          resolve({
            aborted: true,
            interrupted: true,
            interruptReason: interruptInfo.reason,
            threatMob: interruptInfo.threatMob,
          });
        } else {
          resolve({ aborted: true });
        }
      };
    });

    try {
      const fnPromise = Promise.resolve().then(() => fn(controller.signal));
      fnPromise.catch(() => {});
      const timeoutPromise = new Promise((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          cancel();
          resolve({ timedOut: true });
        }, boundedMs);
      });
      const res = await Promise.race([fnPromise, timeoutPromise, abortPromise]);
      if (timedOut) return { timedOut: true };
      if (interruptInfo) {
        return {
          aborted: true,
          interrupted: true,
          interruptReason: interruptInfo.reason,
          threatMob: interruptInfo.threatMob,
        };
      }
      if (controller.signal.aborted) return { aborted: true };
      return res;
    } catch (err) {
      if (timedOut) {
        return { timedOut: true };
      }
      if (interruptInfo) {
        return {
          aborted: true,
          interrupted: true,
          interruptReason: interruptInfo.reason,
          threatMob: interruptInfo.threatMob,
        };
      }
      if (controller.signal.aborted) {
        return { aborted: true };
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
      resolveAbort = null;
      this._lastActivityOrHumanAtMs = this.nowFn();
      const cleared = this._activeGoalCancel === cancel || this._activeGoalMeta === meta;
      if (this._activeGoalCancel === cancel) {
        this._activeGoalCancel = null;
      }
      if (this._activeGoalMeta === meta) {
        this._activeGoalMeta = null;
      }
      if (cleared) {
        this._emitSnapshot();
      }
    }
  }

  async _tryNaturalUnstick(bot, signal) {
    if (!bot?.entity?.position || typeof bot.blockAt !== "function") {
      return false;
    }
    if (signal?.aborted) return false;
    const pos = bot.entity.position;
    const bx = Math.floor(pos.x);
    const by = Math.floor(pos.y);
    const bz = Math.floor(pos.z);

    const safePillarBlocks = SAFE_UNSTICK_SCAFFOLD_BLOCKS;

    const cardinal = [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ];

    // 1. Clear overhanging natural leaves/foliage blocking head movement (zero griefing).
    let dug = 0;
    if (typeof bot.dig === "function") {
      const foliageCoords = [
        [bx, by + 2, bz],
        ...cardinal.map(([dx, dz]) => [bx + dx, by + 1, bz + dz]),
        ...cardinal.map(([dx, dz]) => [bx + dx, by, bz + dz]),
      ];
      for (const [fx, fy, fz] of foliageCoords) {
        if (dug >= 2 || signal?.aborted) break;
        const blk = bot.blockAt(vec3(fx, fy, fz));
        if (blk && isNaturalFoliageBlock(blk.name) && !isNearPlayerStructure(bot, blk.position)) {
          try {
            await bot.dig(blk);
            dug += 1;
          } catch {
            // Best-effort foliage clear
          }
        }
      }
    }
    if (dug > 0) return true;

    // 2. Inspect surrounding geometry: 2-deep pits, 1-high low-ceiling crawlspaces, or cliff pockets.
    const isSolidBlock = (blk) => Boolean(blk && blk.boundingBox !== "empty" && blk.name !== "air");
    const canDigNatural = (blk) =>
      Boolean(blk && isNaturalSoftBlock(blk.name) && !isNearPlayerStructure(bot, blk.position));
    let enclosedSides = 0;
    let headBlockedSides = 0;
    let steepDropSides = 0;
    let escapeStep = null;
    let lowCeilingStep = null;
    for (const [dx, dz] of cardinal) {
      const footSide = bot.blockAt(vec3(bx + dx, by, bz + dz));
      const headSide = bot.blockAt(vec3(bx + dx, by + 1, bz + dz));
      const aboveHead = bot.blockAt(vec3(bx + dx, by + 2, bz + dz));
      const footSolid = isSolidBlock(footSide);
      const headSolid = isSolidBlock(headSide);
      if (headSolid) {
        headBlockedSides += 1;
      }
      if (footSolid && headSolid) {
        enclosedSides += 1;
        const aboveClear =
          !aboveHead ||
          aboveHead.boundingBox === "empty" ||
          aboveHead.name === "air" ||
          isNaturalFoliageBlock(aboveHead.name);
        if (!escapeStep && canDigNatural(headSide) && aboveClear) {
          escapeStep = { headSide, aboveHead };
        }
      } else if (!footSolid && headSolid) {
        if (!lowCeilingStep && canDigNatural(headSide)) {
          lowCeilingStep = headSide;
        }
      } else if (!footSolid && !headSolid) {
        let hasSafeLanding = false;
        for (let drop = 1; drop <= 4; drop += 1) {
          const below = bot.blockAt(vec3(bx + dx, by - drop, bz + dz));
          if (isSolidBlock(below)) {
            hasSafeLanding = true;
            break;
          }
        }
        if (!hasSafeLanding) {
          steepDropSides += 1;
        }
      }
    }

    // 2a. 1-high natural dirt/grass crawlspace (head blocked on all 4 sides, foot open on at least 1):
    // open a 2-high natural doorway or skylight cap (never touches player builds).
    if (headBlockedSides >= 4 && typeof bot.dig === "function" && !signal?.aborted) {
      if (lowCeilingStep) {
        try {
          await bot.dig(lowCeilingStep);
          return true;
        } catch {
          // Fall through to skylight check
        }
      }
      const ceilingBlk = bot.blockAt(vec3(bx, by + 2, bz));
      const skyAbove = bot.blockAt(vec3(bx, by + 3, bz));
      const skyClear =
        !skyAbove ||
        skyAbove.boundingBox === "empty" ||
        skyAbove.name === "air" ||
        isNaturalFoliageBlock(skyAbove.name);
      if (canDigNatural(ceilingBlk) && skyClear) {
        try {
          await bot.dig(ceilingBlk);
          return true;
        } catch {
          // Best-effort skylight clear
        }
      }
    }

    const blockedSides = enclosedSides + steepDropSides;
    if (
      (enclosedSides >= 3 || (blockedSides >= 3 && enclosedSides >= 1)) &&
      escapeStep &&
      typeof bot.dig === "function" &&
      !signal?.aborted
    ) {
      try {
        if (
          escapeStep.aboveHead &&
          isNaturalFoliageBlock(escapeStep.aboveHead.name) &&
          !isNearPlayerStructure(bot, escapeStep.aboveHead.position)
        ) {
          await bot.dig(escapeStep.aboveHead);
        }
        await bot.dig(escapeStep.headSide);
        return true;
      } catch {
        // Best-effort natural pit unstick
      }
    }

    // 3. If trapped in a stone/hard pit or cliff-backed crevice (cannot carve barehanded),
    // safely jump and place 1 filler block underfoot to step up (zero griefing).
    if (
      (enclosedSides >= 3 || (blockedSides >= 3 && enclosedSides >= 2)) &&
      !signal?.aborted &&
      typeof bot.placeBlock === "function" &&
      typeof bot.equip === "function"
    ) {
      const headroom = bot.blockAt(vec3(bx, by + 2, bz));
      const headroomClear =
        !headroom ||
        headroom.boundingBox === "empty" ||
        headroom.name === "air" ||
        headroom.name === "cave_air" ||
        headroom.name === "void_air";
      const underfoot = bot.blockAt(vec3(bx, by - 1, bz));
      const underfootSolid = Boolean(
        underfoot && underfoot.boundingBox !== "empty" && underfoot.name !== "air",
      );
      if (headroomClear && underfootSolid) {
        const invItems = getInventoryItems(bot);
        const pillarItem =
          invItems.find((it) => NATURAL_SCAFFOLD_BLOCKS.has(extractCanonicalItemName(it))) ||
          invItems.find((it) => safePillarBlocks.has(extractCanonicalItemName(it)));
        if (pillarItem) {
          try {
            await bot.equip(pillarItem, "hand");
            if (signal?.aborted) return false;
            bot.setControlState?.("jump", true);
            const jumpWaitMs = this.stuckCheckIntervalMs >= 200 ? 160 : 10;
            const waited = await this._sleepAbortable(jumpWaitMs, signal);
            if (!waited || signal?.aborted) return false;
            await bot.placeBlock(underfoot, vec3(0, 1, 0));
            return true;
          } catch {
            // Best-effort pillar-up unstick
          } finally {
            try {
              bot.setControlState?.("jump", false);
            } catch {
              // Ignore control reset errors
            }
          }
        }
      }
    }
    return false;
  }

  async _gotoGoal(goal, signal, navOpts = {}) {
    const bot = this.bot;
    if (!bot?.pathfinder) {
      throw new Error("pathfinder_unavailable");
    }
    const res = await navigateToGoal(bot, goal, {
      signal,
      startProfile: navOpts.startProfile || MOVEMENT_PROFILES.CRUISE_WALK,
      escalate: navOpts.escalate !== false,
      escalateOnStuck: navOpts.escalateOnStuck !== false,
      allowRockEscape: navOpts.allowRockEscape !== false,
      profileOpts: {
        health: this.health,
        ...(navOpts.profileOpts || {}),
      },
      stuckCheckIntervalMs: this.stuckCheckIntervalMs,
      onStuckStrike: (b, sig) => this._tryNaturalUnstick(b, sig),
      restoreDefaultAfter: true,
    });
    if (res.aborted || signal?.aborted) {
      return res;
    }
    if (!res.ok) {
      const err = new Error(res.reason || "path_stuck");
      err.code = "path_stuck";
      err.navReason = res.reason || "path_stuck";
      throw err;
    }
    return res;
  }

  _isDroppedItemEntity(ent, bot = null) {
    if (!ent || (bot && ent === bot.entity) || !ent.position) return false;
    const entName = String(ent.name || "").toLowerCase();
    const entDisplay = String(ent.displayName || "").toLowerCase();
    return (
      entName === "item" ||
      entDisplay === "item" ||
      (ent.type === "object" && (entName === "item" || ent.objectType === "Item"))
    );
  }

  _expectedDropsForBlock(blockName) {
    const clean = sanitizeMcText(String(blockName || ""), 48)
      .toLowerCase()
      .replace(/^minecraft:/, "")
      .replace(/[^a-z0-9_]/g, "");
    if (!clean) return new Set();
    const map = {
      stone: ["cobblestone", "stone"],
      deepslate: ["cobbled_deepslate", "deepslate"],
      coal_ore: ["coal", "coal_ore"],
      deepslate_coal_ore: ["coal", "deepslate_coal_ore"],
      iron_ore: ["raw_iron", "iron_ore"],
      deepslate_iron_ore: ["raw_iron", "deepslate_iron_ore"],
      copper_ore: ["raw_copper", "copper_ore"],
      deepslate_copper_ore: ["raw_copper", "deepslate_copper_ore"],
      gold_ore: ["raw_gold", "gold_ore"],
      deepslate_gold_ore: ["raw_gold", "deepslate_gold_ore"],
      diamond_ore: ["diamond", "diamond_ore"],
      deepslate_diamond_ore: ["diamond", "deepslate_diamond_ore"],
      emerald_ore: ["emerald", "emerald_ore"],
      deepslate_emerald_ore: ["emerald", "deepslate_emerald_ore"],
      lapis_ore: ["lapis_lazuli", "lapis_ore"],
      deepslate_lapis_ore: ["lapis_lazuli", "deepslate_lapis_ore"],
      redstone_ore: ["redstone", "redstone_ore"],
      deepslate_redstone_ore: ["redstone", "deepslate_redstone_ore"],
      nether_quartz_ore: ["quartz"],
      nether_gold_ore: ["gold_nugget"],
      grass_block: ["dirt", "grass_block"],
      podzol: ["dirt", "podzol"],
      mycelium: ["dirt", "mycelium"],
      clay: ["clay_ball", "clay"],
      gravel: ["gravel", "flint"],
      glowstone: ["glowstone_dust", "glowstone"],
      snow_block: ["snowball", "snow_block"],
      wheat: ["wheat", "wheat_seeds"],
      carrots: ["carrot"],
      potatoes: ["potato"],
      beetroots: ["beetroot", "beetroot_seeds"],
    };
    return new Set(map[clean] || [clean]);
  }

  _countInventoryMatching(bot, nameSet) {
    if (!bot?.inventory || typeof bot.inventory.items !== "function" || !nameSet || nameSet.size === 0) {
      return null;
    }
    let total = 0;
    for (const item of bot.inventory.items() || []) {
      const name = String(item?.name || "")
        .trim()
        .toLowerCase()
        .replace(/^minecraft:/, "");
      if (name && nameSet.has(name)) {
        const cnt = Number(item.count ?? 1);
        if (Number.isFinite(cnt) && cnt > 0) total += cnt;
      }
    }
    return total;
  }

  _findTrackedDroppedItem(bot, trackedDropIds, centerCoords, maxDist = 9) {
    if (!bot || !trackedDropIds || trackedDropIds.size === 0) return null;
    const [cx, cy, cz] = centerCoords || [0, 0, 0];
    let best = null;
    for (const ent of Object.values(bot.entities || {})) {
      if (!this._isDroppedItemEntity(ent, bot)) continue;
      if (!trackedDropIds.has(ent.id)) continue;
      const dist = Math.hypot(
        (ent.position.x ?? 0) - cx,
        (ent.position.y ?? 0) - cy,
        (ent.position.z ?? 0) - cz,
      );
      if (Number.isFinite(dist) && dist <= maxDist && (!best || dist < best.dist)) {
        best = { entity: ent, pos: ent.position, dist };
      }
    }
    return best;
  }

  _findNearestDroppedItem(bot, centerCoords, maxDist = 5) {
    if (!bot || !centerCoords) return null;
    const [cx, cy, cz] = centerCoords;
    let best = null;
    for (const ent of Object.values(bot.entities || {})) {
      if (!this._isDroppedItemEntity(ent, bot)) continue;
      const dist = Math.hypot(
        (ent.position.x ?? 0) - cx,
        (ent.position.y ?? 0) - cy,
        (ent.position.z ?? 0) - cz,
      );
      if (Number.isFinite(dist) && dist <= maxDist && (!best || dist < best.dist)) {
        best = { entity: ent, pos: ent.position, dist };
      }
    }
    return best;
  }

  async _collectNearbyDrops(bot, coords, signal, opts = {}) {
    if (!bot || !coords || signal?.aborted) {
      return { pickedUp: false, remainingTracked: 0 };
    }
    const trackedDropIds = opts.trackedDropIds instanceof Set ? opts.trackedDropIds : null;
    const expectedDropSet = opts.expectedDropSet instanceof Set ? opts.expectedDropSet : null;
    const beforeExpectedInv =
      typeof opts.beforeExpectedInv === "number" ? opts.beforeExpectedInv : null;
    const maxAttempts =
      typeof opts.maxAttempts === "number" && opts.maxAttempts >= 1 ? opts.maxAttempts : 2;

    const hasPickedExpected = () => {
      if (beforeExpectedInv === null || !expectedDropSet) return false;
      const nowCnt = this._countInventoryMatching(bot, expectedDropSet);
      return nowCnt !== null && nowCnt > beforeExpectedInv;
    };

    // Wait briefly for Paper to send either instant-pickup set_slot or spawn_entity for drops.
    if (this.pickupSettleMs > 0) {
      const waitBudget = Math.min(220, this.pickupSettleMs);
      const stepMs = Math.min(55, waitBudget);
      let waited = 0;
      while (waited < waitBudget && !signal?.aborted) {
        if (hasPickedExpected()) break;
        if (
          this._findTrackedDroppedItem(bot, trackedDropIds, coords, 9) ||
          this._findNearestDroppedItem(bot, coords, 6)
        ) {
          break;
        }
        const chunk = Math.min(stepMs, waitBudget - waited);
        await this._sleepAbortable(chunk, signal);
        waited += chunk;
      }
      if (signal?.aborted) return { pickedUp: hasPickedExpected(), remainingTracked: 0 };
    }

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (signal?.aborted) break;
      const trackedDrop = this._findTrackedDroppedItem(bot, trackedDropIds, coords, 9);
      if (hasPickedExpected() && !trackedDrop) {
        break;
      }

      const drop = trackedDrop || this._findNearestDroppedItem(bot, coords, 6);
      const origin = bot.entity?.position;
      const distToBlock = origin
        ? Math.hypot(
            coords[0] - (origin.x ?? 0),
            coords[1] - (origin.y ?? 0),
            coords[2] - (origin.z ?? 0),
          )
        : 0;

      let target = null;
      if (drop?.pos) {
        target = [drop.pos.x ?? coords[0], drop.pos.y ?? coords[1], drop.pos.z ?? coords[2]];
      } else if (attempt === 0 && distToBlock > 1.3 && !hasPickedExpected()) {
        target = coords;
      }
      if (!target || !bot.pathfinder?.goto) break;

      const subCtrl = new AbortController();
      const onParentAbort = () => subCtrl.abort();
      signal?.addEventListener?.("abort", onParentAbort, { once: true });
      let subTimer = null;
      try {
        // Attempt 0: fast zero-dig cruise walk (range=1, 2.4s budget).
        // Attempt 1 (drop still on ground): start directly in NATURAL_TRAVERSE so
        // 1-block grass/dirt/leaf overhangs in front of hillside ore pockets get cleared
        // instead of wasting budget climbing over the roof; tighten range=0 only when
        // the drop cell itself doesn't have an unbreakable rock/ore ceiling.
        let pickupRange = 1;
        let startProfile = MOVEMENT_PROFILES.CRUISE_WALK;
        let subTimeoutMs = 2_400;
        if (attempt >= 1) {
          startProfile = MOVEMENT_PROFILES.NATURAL_TRAVERSE;
          subTimeoutMs = 4_000;
          const ceilBlk =
            typeof bot.blockAt === "function"
              ? bot.blockAt(vec3(Math.floor(target[0]), Math.floor(target[1]) + 1, Math.floor(target[2])))
              : null;
          const ceilName = String(ceilBlk?.name || "").toLowerCase();
          const hasSolidRockCeiling =
            ceilBlk &&
            ceilBlk.boundingBox === "block" &&
            ceilName &&
            ceilName !== "air" &&
            ceilName !== "dirt" &&
            ceilName !== "grass_block" &&
            !ceilName.endsWith("_leaves");
          pickupRange = hasSolidRockCeiling ? 1 : 0;
        }
        await Promise.race([
          this._gotoGoal(new GoalNear(target[0], target[1], target[2], pickupRange), subCtrl.signal, {
            startProfile,
            escalate: true,
            allowRockEscape: false,
            profileOpts: { thinkTimeout: 1_200, searchRadius: 14 },
          }),
          new Promise((resolve) => {
            subTimer = setTimeout(() => {
              subCtrl.abort();
              try {
                bot.pathfinder?.stop?.();
                bot.pathfinder?.setGoal?.(null);
              } catch {
                // Ignore stop errors
              }
              resolve();
            }, subTimeoutMs);
            if (typeof subTimer.unref === "function") subTimer.unref();
          }),
        ]);
      } catch {
        // Best-effort pickup attempt; caller verifies actual inventory/drop state
      } finally {
        if (subTimer) clearTimeout(subTimer);
        signal?.removeEventListener?.("abort", onParentAbort);
      }

      if (!signal?.aborted && this.pickupSettleMs > 0) {
        await this._sleepAbortable(Math.min(250, this.pickupSettleMs), signal);
      }
      const stillTracked = this._findTrackedDroppedItem(bot, trackedDropIds, coords, 9);
      if (hasPickedExpected() && !stillTracked) {
        break;
      }
      if (!stillTracked && !this._findNearestDroppedItem(bot, coords, 6)) {
        break;
      }
    }

    let remainingTracked = 0;
    if (trackedDropIds && trackedDropIds.size > 0) {
      for (const ent of Object.values(bot.entities || {})) {
        if (this._isDroppedItemEntity(ent, bot) && trackedDropIds.has(ent.id)) {
          remainingTracked += 1;
        }
      }
    }
    return {
      pickedUp: hasPickedExpected(),
      remainingTracked,
    };
  }

  async _gatherBlocksInternal(
    bot,
    {
      targets,
      rawBlock = "",
      requestedCount = 1,
      signal = null,
      autoTorchAfterMine = false,
      initialPositions = null,
      progress = null,
    },
  ) {
    const findCandidatePositions = () =>
      typeof bot.findBlocks === "function"
        ? bot.findBlocks({
            matching: (b) => Boolean(b && targets.has(b.name)),
            point: bot.entity?.position,
            maxDistance: 32,
            count: Math.max(8, requestedCount * 3),
          }) || []
        : [];

    const firstPositions = initialPositions ?? findCandidatePositions();
    if (firstPositions.length === 0) {
      return {
        ok: false,
        reason: "block_not_found",
        collected_count: 0,
        block: rawBlock || "block",
        pos: [0, 0, 0],
      };
    }

    let collectedCount = 0;
    let dugCount = 0;
    let uncollectedCount = 0;
    let lastBlockName = rawBlock || "block";
    let lastCoords = [0, 0, 0];
    let blockedTierInfo = null;
    let skippedUnderfoot = false;
    let blacklistedSkipped = 0;
    let stuckSkips = 0;
    const visitedKeys = new Set();

    for (let step = 0; step < requestedCount; step += 1) {
      if (signal?.aborted) {
        return {
          ok: collectedCount > 0,
          aborted: true,
          collected_count: collectedCount,
          block: lastBlockName,
          pos: lastCoords,
        };
      }
      if (
        collectedCount > 0 &&
        this.combatMode === "evade" &&
        typeof bot.health === "number" &&
        bot.health <= 6
      ) {
        break;
      }
      const nowMs = this.nowFn();
      const positions = step === 0 && stuckSkips === 0 ? firstPositions : findCandidatePositions();
      const exposedCandidates = [];
      const buriedCandidates = [];
      for (const p of positions) {
        const c = this._vecToTuple(p) || [0, 0, 0];
        const key = `${Math.floor(c[0])},${Math.floor(c[1])},${Math.floor(c[2])}`;
        if (visitedKeys.has(key)) continue;
        if (this._unreachableBlocks.has(c, nowMs)) {
          blacklistedSkipped += 1;
          continue;
        }
        if (isDirectlyUnderfoot(bot, c)) {
          skippedUnderfoot = true;
          continue;
        }
        const blk = typeof bot.blockAt === "function" ? bot.blockAt(p) : null;
        if (blk && !targets.has(blk.name)) continue;
        const candName = blk?.name || rawBlock;
        if (candName) {
          const candTier = checkHarvestToolTier(bot, candName);
          if (!candTier.ok) {
            if (!blockedTierInfo) {
              blockedTierInfo = { block: candName, ...candTier };
            }
            continue;
          }
        }
        const entry = { blk, coords: c, key };
        if (hasExposedFace(bot, c)) {
          exposedCandidates.push(entry);
        } else {
          buriedCandidates.push(entry);
        }
      }
      // Gently prefer dry candidates over submerged blocks, and trunk-base logs over upper canopy logs
      // so hillside/riverside bots gather cleanly on dry ground instead of climbing canopies or diving.
      const candidatePool = exposedCandidates.length > 0 ? exposedCandidates : buriedCandidates;
      if (
        candidatePool.length > 1 &&
        bot.entity?.position &&
        typeof bot.blockAt === "function"
      ) {
        const originPos = bot.entity.position;
        const botY = Math.floor(originPos.y ?? 0);
        const isWaterName = (n) => n === "water" || n === "flowing_water" || n === "bubble_column";
        const scoreCandidate = (entry) => {
          const [cx, cy, cz] = entry.coords;
          const dist3d = Math.hypot(
            cx + 0.5 - (originPos.x ?? 0),
            cy + 0.5 - (originPos.y ?? 0),
            cz + 0.5 - (originPos.z ?? 0),
          );
          let penalty = 0;
          try {
            const above = bot.blockAt(vec3(Math.floor(cx), Math.floor(cy) + 1, Math.floor(cz)));
            if (above && isWaterName(above.name)) {
              penalty += 8.0;
            }
          } catch {
            // Ignore block lookup errors
          }
          const name = String(entry.blk?.name || rawBlock);
          if (name.endsWith("_log")) {
            let below = null;
            try {
              below = bot.blockAt(vec3(Math.floor(cx), Math.floor(cy) - 1, Math.floor(cz)));
            } catch {
              below = null;
            }
            const hasLogBelow = Boolean(
              below && typeof below.name === "string" && below.name.endsWith("_log"),
            );
            const canopyPenalty = Math.floor(cy) > botY + 2 ? 3.0 : 0;
            penalty += (hasLogBelow ? 4.5 : 0) + canopyPenalty;
          }
          return dist3d + penalty;
        };
        candidatePool.sort((a, b) => scoreCandidate(a) - scoreCandidate(b));
      }
      const chosen = candidatePool[0] || null;
      if (!chosen) {
        if (collectedCount === 0 && stuckSkips > 0) {
          return {
            ok: false,
            stuck: true,
            reason: "path_stuck",
            collected_count: 0,
            block: lastBlockName,
            pos: lastCoords,
            blacklisted_skipped: blacklistedSkipped,
          };
        }
        break;
      }
      const chosenBlock = chosen.blk;
      const chosenCoords = chosen.coords;
      visitedKeys.add(chosen.key);

      const blockName = sanitizeMcText(chosenBlock?.name || rawBlock || "block", 48);
      lastBlockName = blockName;
      lastCoords = chosenCoords;

      if (RARE_BLOCKS.has(blockName)) {
        this._emitMilestone("mc_rare_find", "high", {
          block: blockName,
          pos: chosenCoords,
          dimension: this.dimension || "overworld",
        });
      }

      if (bot.pathfinder?.goto) {
        try {
          await this._gotoGoal(
            new GoalNear(chosenCoords[0], chosenCoords[1], chosenCoords[2], 3),
            signal,
            { escalateOnStuck: false },
          );
        } catch {
          if (signal?.aborted) {
            return {
              ok: collectedCount > 0,
              aborted: true,
              collected_count: collectedCount,
              block: lastBlockName,
              pos: lastCoords,
            };
          }
          stuckSkips += 1;
          // Persist unreachable column into TTL blacklist across turns so we stop retrying the same blocked tree/vein.
          this._unreachableBlocks.markColumn(chosenCoords, { nowMs: this.nowFn() });
          const cx = Math.floor(chosenCoords[0]);
          const cy = Math.floor(chosenCoords[1]);
          const cz = Math.floor(chosenCoords[2]);
          for (let dy = -2; dy <= 3; dy += 1) {
            visitedKeys.add(`${cx},${cy + dy},${cz}`);
          }
          if (stuckSkips < 3) {
            step -= 1;
            continue;
          }
          if (collectedCount === 0) {
            return {
              ok: false,
              stuck: true,
              reason: "path_stuck",
              collected_count: 0,
              block: lastBlockName,
              pos: lastCoords,
              blacklisted_skipped: blacklistedSkipped,
            };
          }
          break;
        }
      }
      if (signal?.aborted) {
        return {
          ok: collectedCount > 0,
          aborted: true,
          collected_count: collectedCount,
          block: lastBlockName,
          pos: lastCoords,
        };
      }
      // Settle onto solid ground before measuring survival reach and calling bot.dig(),
      // avoiding Mineflayer's 5x airborne digging penalty when goto resolves mid-fall/mid-jump.
      if (!this._isBotInWater(bot)) {
        clearBotControlStates(bot);
        await waitForStableGround(bot, { signal });
      }
      if (signal?.aborted) {
        return {
          ok: collectedCount > 0,
          aborted: true,
          collected_count: collectedCount,
          block: lastBlockName,
          pos: lastCoords,
        };
      }
      // Verify actual survival mining reach before digging; prevents ghost out-of-reach digs
      // when pathfinder resolves early without moving close enough to the target block.
      const curBotPos = bot.entity?.position;
      if (curBotPos) {
        const reachDist = Math.hypot(
          Math.floor(chosenCoords[0]) + 0.5 - (curBotPos.x ?? 0),
          Math.floor(chosenCoords[1]) + 0.5 - ((curBotPos.y ?? 0) + 1.62),
          Math.floor(chosenCoords[2]) + 0.5 - (curBotPos.z ?? 0),
        );
        if (Number.isFinite(reachDist) && reachDist > 5.8) {
          stuckSkips += 1;
          this._unreachableBlocks.markColumn(chosenCoords, { nowMs: this.nowFn() });
          const cx = Math.floor(chosenCoords[0]);
          const cy = Math.floor(chosenCoords[1]);
          const cz = Math.floor(chosenCoords[2]);
          for (let dy = -2; dy <= 3; dy += 1) {
            visitedKeys.add(`${cx},${cy + dy},${cz}`);
          }
          if (stuckSkips < 3) {
            step -= 1;
            continue;
          }
          if (collectedCount === 0) {
            return {
              ok: false,
              stuck: true,
              reason: "path_stuck",
              collected_count: 0,
              block: lastBlockName,
              pos: lastCoords,
              blacklisted_skipped: blacklistedSkipped,
            };
          }
          break;
        }
      }
      if (chosenBlock && this.config.mcAutoEquip !== false && !this._eatingLock.eating) {
        await equipBestHarvestTool(bot, chosenBlock);
      }
      if (signal?.aborted) {
        return {
          ok: collectedCount > 0,
          aborted: true,
          collected_count: collectedCount,
          block: lastBlockName,
          pos: lastCoords,
        };
      }
      const expectedDropSet = this._expectedDropsForBlock(chosenBlock?.name || lastBlockName);
      const beforeExpectedInv = this._countInventoryMatching(bot, expectedDropSet);
      const existingDropIds = new Set();
      for (const ent of Object.values(bot.entities || {})) {
        if (this._isDroppedItemEntity(ent, bot) && ent.id !== undefined) {
          existingDropIds.add(ent.id);
        }
      }
      const trackedDropIds = new Set();
      const onDropSpawn = (ent) => {
        if (!this._isDroppedItemEntity(ent, bot) || ent.id === undefined) return;
        const d = Math.hypot(
          (ent.position.x ?? 0) - chosenCoords[0],
          (ent.position.y ?? 0) - chosenCoords[1],
          (ent.position.z ?? 0) - chosenCoords[2],
        );
        if (Number.isFinite(d) && d <= 7.0) {
          trackedDropIds.add(ent.id);
        }
      };
      const attachedDropListener = typeof bot.on === "function";
      if (attachedDropListener) {
        bot.on("entitySpawn", onDropSpawn);
      }

      if (chosenBlock && typeof bot.dig === "function") {
        try {
          await bot.dig(chosenBlock);
        } catch {
          if (attachedDropListener) {
            bot.removeListener?.("entitySpawn", onDropSpawn);
          }
          if (signal?.aborted) {
            return {
              ok: collectedCount > 0,
              aborted: true,
              collected_count: collectedCount,
              block: lastBlockName,
              pos: lastCoords,
            };
          }
          stuckSkips += 1;
          this._unreachableBlocks.mark(chosenCoords, { nowMs: this.nowFn() });
          if (stuckSkips < 3) {
            step -= 1;
            continue;
          }
          if (collectedCount === 0) {
            return {
              ok: false,
              reason: "dig_failed",
              collected_count: 0,
              block: lastBlockName,
              pos: lastCoords,
              blacklisted_skipped: blacklistedSkipped,
            };
          }
          break;
        }
      }
      dugCount += 1;

      // Scan for any drop entity added to bot.entities without emitting entitySpawn
      for (const ent of Object.values(bot.entities || {})) {
        if (
          this._isDroppedItemEntity(ent, bot) &&
          ent.id !== undefined &&
          !existingDropIds.has(ent.id)
        ) {
          const d = Math.hypot(
            (ent.position.x ?? 0) - chosenCoords[0],
            (ent.position.y ?? 0) - chosenCoords[1],
            (ent.position.z ?? 0) - chosenCoords[2],
          );
          if (Number.isFinite(d) && d <= 7.0) {
            trackedDropIds.add(ent.id);
          }
        }
      }

      try {
        await this._collectNearbyDrops(bot, chosenCoords, signal, {
          trackedDropIds,
          expectedDropSet,
          beforeExpectedInv,
        });
      } finally {
        if (attachedDropListener) {
          bot.removeListener?.("entitySpawn", onDropSpawn);
        }
      }

      // Check post-pickup entity state too in case a drop spawned during the settle window.
      for (const ent of Object.values(bot.entities || {})) {
        if (
          this._isDroppedItemEntity(ent, bot) &&
          ent.id !== undefined &&
          !existingDropIds.has(ent.id)
        ) {
          const d = Math.hypot(
            (ent.position.x ?? 0) - chosenCoords[0],
            (ent.position.y ?? 0) - chosenCoords[1],
            (ent.position.z ?? 0) - chosenCoords[2],
          );
          if (Number.isFinite(d) && d <= 7.0) {
            trackedDropIds.add(ent.id);
          }
        }
      }
      const afterExpectedInv = this._countInventoryMatching(bot, expectedDropSet);
      const gainedExpected =
        beforeExpectedInv !== null &&
        afterExpectedInv !== null &&
        afterExpectedInv > beforeExpectedInv;
      let remainingTracked = 0;
      for (const ent of Object.values(bot.entities || {})) {
        if (this._isDroppedItemEntity(ent, bot) && trackedDropIds.has(ent.id)) {
          remainingTracked += 1;
        }
      }
      const dropLeftUncollected =
        !gainedExpected &&
        (remainingTracked > 0 ||
          (trackedDropIds.size > 0 &&
            beforeExpectedInv !== null &&
            afterExpectedInv !== null &&
            afterExpectedInv <= beforeExpectedInv));

      if (dropLeftUncollected) {
        uncollectedCount += 1;
        this._unreachableBlocks.mark(chosenCoords, { nowMs: this.nowFn() });
      } else {
        collectedCount += 1;
        if (progress) {
          progress.collectedCount = collectedCount;
          progress.lastBlockName = lastBlockName;
          progress.lastCoords = lastCoords;
        }
      }
      if (autoTorchAfterMine && !signal?.aborted && !this._eatingLock.eating) {
        await tryAutoPlaceTorch(bot, this._autoTorchState, {
          nowMs: this.nowFn(),
          timeOfDay: this.timeOfDay,
          sheltered: this._shelterState.active,
          eating: this._eatingLock.eating,
          cooldownMs: this.autoTorchCooldownMs,
        });
      }
    }

    if (collectedCount === 0) {
      if (uncollectedCount > 0) {
        const freeNow = collectInventorySnapshot(bot).free_slots;
        return {
          ok: false,
          reason: freeNow === 0 ? "inventory_full" : "drops_uncollected",
          collected_count: 0,
          dug_count: dugCount,
          uncollected_count: uncollectedCount,
          block: lastBlockName,
          pos: lastCoords,
          blacklisted_skipped: blacklistedSkipped,
        };
      }
      if (blockedTierInfo) {
        return {
          ok: false,
          reason: "tool_tier_too_low",
          collected_count: 0,
          blockedTierInfo,
          block: blockedTierInfo.block,
          pos: lastCoords,
        };
      }
      if (skippedUnderfoot) {
        return {
          ok: false,
          reason: "unsafe_underfoot_block",
          collected_count: 0,
          block: rawBlock || lastBlockName,
          pos: lastCoords,
        };
      }
      if (blacklistedSkipped > 0) {
        return {
          ok: false,
          reason: "all_candidates_unreachable",
          collected_count: 0,
          block: rawBlock || lastBlockName,
          pos: lastCoords,
          blacklisted_skipped: blacklistedSkipped,
        };
      }
      return {
        ok: false,
        reason: "block_not_found",
        collected_count: 0,
        block: rawBlock || lastBlockName,
        pos: lastCoords,
      };
    }

    return {
      ok: true,
      collected_count: collectedCount,
      block: lastBlockName,
      pos: lastCoords,
      blacklisted_skipped: blacklistedSkipped,
    };
  }

  _scanRareBlocks(bot, maxDistance = 24) {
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
      const coords = this._vecToTuple(p) || [0, 0, 0];
      found.push({ block: block.name, pos: coords });
      this._emitMilestone("mc_rare_find", "high", {
        block: block.name,
        pos: coords,
        dimension: this.dimension || "overworld",
      });
    }
    return found;
  }

  _scanSigns(bot, maxDistance = 24) {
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
        this.chatBuffer.push(`告示牌:${clean}`);
      }
    }
    return signs;
  }

  async pause() {
    this._cancelWakePoll();
    this._cancelActiveGoal();
    this._stopBackgroundMotion(this.bot);
    lowerShield(this.bot, this._combatState);
    this.paused = true;
    this.activity = "已暂停";
    this._emitSnapshot();
    const snap = this.getSnapshot();
    return {
      ok: true,
      connected: snap.connected,
      paused: true,
      bridge_ready: true,
      snapshot: snap,
    };
  }

  async resume() {
    this.paused = false;
    if (this.activity === "已暂停") {
      this.activity = this.connected ? "原地待命" : "待机";
    }
    this._emitSnapshot();
    const snap = this.getSnapshot();
    return {
      ok: true,
      connected: snap.connected,
      paused: false,
      bridge_ready: true,
      snapshot: snap,
    };
  }

  async handleRpc(action, params) {
    const safeParams = params ?? {};
    if (typeof safeParams !== "object" || Array.isArray(safeParams)) {
      throw new ProtocolError("invalid_params");
    }

    if (action === "mc.status") {
      this._refreshFromBot();
      return this.getStatusData();
    }
    if (action === "mc.pause") {
      return await this.pause();
    }
    if (action === "mc.resume") {
      return await this.resume();
    }
    if (action === "mc.dispatch_goal") {
      return await this.dispatchGoal(safeParams);
    }
    throw new ProtocolError("unsupported_rpc_action");
  }

  async dispatchGoal(params) {
    if (hasForbiddenTargetOverride(params)) {
      throw new ProtocolError("mc_target_override_forbidden");
    }

    const rawAction = params.action_type ?? params.goal ?? "status";
    const actionType = typeof rawAction === "string" ? rawAction.trim().toLowerCase() : "";
    if (!ALLOWED_GOAL_ACTIONS.has(actionType)) {
      throw new ProtocolError("unsupported_mc_action");
    }

    if (
      this.paused &&
      actionType !== "status" &&
      actionType !== "stop" &&
      actionType !== "idle" &&
      actionType !== "disconnect"
    ) {
      return {
        ok: false,
        accepted: false,
        bridge_ready: true,
        paused: true,
        reason: "mc_paused",
        summary: "MC躯干已暂停",
        snapshot: this.getSnapshot(),
      };
    }

    if (actionType === "status") {
      this._refreshFromBot();
      return {
        ok: true,
        accepted: true,
        ...this.getStatusData(),
      };
    }

    if (actionType === "build_plan") {
      const topic = extractBuildTopic(params);
      this.activity = `筹备建造:${topic}`;
      this._emitSnapshot();
      return {
        ok: true,
        accepted: true,
        bridge_ready: true,
        paused: false,
        summary: this.activity,
        snapshot: this.getSnapshot(),
      };
    }

    if (actionType === "idle" || actionType === "stop") {
      this._stayPut = true;
      this._explicitFollowPlayer = null;
      this._followingPlayer = null;
      this._cancelActiveGoal();
      this._stopBackgroundMotion(this.bot);
      lowerShield(this.bot, this._combatState);
      this.activity = this.connected ? "原地待命" : "待机";
      this._emitSnapshot();
      return {
        ok: true,
        accepted: true,
        bridge_ready: true,
        paused: this.paused,
        summary: this.activity,
        snapshot: this.getSnapshot(),
      };
    }

    if (actionType === "connect") {
      if (!this.config.mcEnabled || !this.config.mcConfigured) {
        return {
          ok: false,
          accepted: false,
          bridge_ready: true,
          paused: false,
          reason: !this.config.mcEnabled ? "mc_disabled" : "mc_host_not_configured",
          summary: "MC服务端未启用或未配置",
          snapshot: this.getSnapshot(),
        };
      }
      if (this.connected) {
        this._lastActivityOrHumanAtMs = this.nowFn();
        return {
          ok: true,
          accepted: true,
          bridge_ready: true,
          paused: false,
          summary: "MC已连接",
          snapshot: this.getSnapshot(),
        };
      }
      this._desiredConnected = true;
      this._manualDisconnect = false;
      this._consecutiveReconnectFails = 0;
      this._reconnectAttempts = 0;
      this._lastActivityOrHumanAtMs = this.nowFn();

      if (this.config.mcPowerdUrl) {
        try {
          const resp = await this.fetchFn(`${this.config.mcPowerdUrl}/start`, {
            method: "POST",
            headers: this._powerdHeaders(false),
            signal: AbortSignal.timeout(4_000),
          });
          const body = await resp.json().catch(() => ({}));
          if (resp.status === 503 || body?.reason === "low_memory") {
            this._desiredConnected = false;
            this._cancelWakePoll();
            return {
              ok: false,
              accepted: false,
              bridge_ready: true,
              paused: false,
              reason: "mc_host_low_memory",
              summary: "境内节点内存不足，暂不唤醒MC服务端",
              snapshot: this.getSnapshot(),
            };
          }
          if (!resp.ok || body?.ok === false) {
            this._desiredConnected = false;
            this._cancelWakePoll();
            return {
              ok: false,
              accepted: false,
              bridge_ready: true,
              paused: false,
              reason: "mc_powerd_unavailable",
              summary: "MC唤醒服务暂不可用",
              snapshot: this.getSnapshot(),
            };
          }
          if (body?.ready === true) {
            this._cancelWakePoll();
            this.connectBot();
            return {
              ok: true,
              accepted: true,
              bridge_ready: true,
              paused: false,
              summary: "正在连接MC服务端",
              snapshot: this.getSnapshot(),
            };
          }
          this.activity = "唤醒MC服务端中";
          this._startWakePoll();
          this._emitSnapshot();
          return {
            ok: true,
            accepted: true,
            bridge_ready: true,
            paused: false,
            summary: "正在唤醒MC服务端并准备上号",
            snapshot: this.getSnapshot(),
          };
        } catch {
          this._desiredConnected = false;
          this._cancelWakePoll();
          return {
            ok: false,
            accepted: false,
            bridge_ready: true,
            paused: false,
            reason: "mc_powerd_unavailable",
            summary: "MC唤醒服务暂不可用",
            snapshot: this.getSnapshot(),
          };
        }
      }

      this.connectBot();
      return {
        ok: true,
        accepted: true,
        bridge_ready: true,
        paused: false,
        summary: "正在连接MC服务端",
        snapshot: this.getSnapshot(),
      };
    }

    if (actionType === "disconnect") {
      this._desiredConnected = false;
      this._manualDisconnect = true;
      this._stayPut = false;
      this._explicitFollowPlayer = null;
      this._followingPlayer = null;
      this._soloSinceMs = null;
      this._cancelWakePoll();
      this._clearReconnectTimer();
      this._teardownBot(true);
      this.activity = "待机";
      this._emitSnapshot();
      if (params.sleep_server === true && this.config.mcPowerdUrl) {
        try {
          await this.fetchFn(`${this.config.mcPowerdUrl}/stop`, {
            method: "POST",
            headers: this._powerdHeaders(true),
            body: JSON.stringify({ force: false }),
            signal: AbortSignal.timeout(3_000),
          });
        } catch {
          // Best-effort server sleep request; disconnect already succeeded
        }
      }
      return {
        ok: true,
        accepted: true,
        bridge_ready: true,
        paused: this.paused,
        summary: "已断开MC服务端",
        snapshot: this.getSnapshot(),
      };
    }

    if (!this.connected || !this.bot) {
      return {
        ok: false,
        accepted: false,
        bridge_ready: true,
        paused: false,
        reason: "mc_server_not_connected",
        summary: "MC躯干就绪（当前未连接游戏服）",
        snapshot: this.getSnapshot(),
      };
    }

    return await this._executeInGameGoal(actionType, params);
  }

  _findNearbySurfaceEscape(bot, radius = 8) {
    if (!bot?.entity?.position || typeof bot.blockAt !== "function") return null;
    const bx = Math.floor(bot.entity.position.x);
    const by = Math.floor(bot.entity.position.y);
    const bz = Math.floor(bot.entity.position.z);
    let wallSides = 0;
    for (const [dx, dz] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ]) {
      const f = bot.blockAt(vec3(bx + dx, by, bz + dz));
      const h = bot.blockAt(vec3(bx + dx, by + 1, bz + dz));
      const fSolid = Boolean(f && f.boundingBox !== "empty" && f.name !== "air");
      const hSolid = Boolean(h && h.boundingBox !== "empty" && h.name !== "air");
      if (fSolid || hSolid) wallSides += 1;
    }
    if (wallSides < 2) return null;

    const isAirLike = (blk) =>
      !blk ||
      blk.boundingBox === "empty" ||
      blk.name === "air" ||
      blk.name === "cave_air" ||
      blk.name === "void_air";
    const isSolidSafe = (blk) => {
      if (!blk || blk.boundingBox === "empty" || blk.name === "air") return false;
      const n = normalizeCanonicalItemId(blk.name);
      return Boolean(n && !HAZARD_AVOID_BLOCKS.has(n) && n !== "water" && n !== "flowing_water");
    };

    let best = null;
    for (let r = 2; r <= radius; r += 1) {
      for (let dx = -r; dx <= r; dx += 1) {
        for (let dz = -r; dz <= r; dz += 1) {
          if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
          for (let sy = by + 2; sy <= by + 10; sy += 1) {
            const ground = bot.blockAt(vec3(bx + dx, sy - 1, bz + dz));
            if (!isSolidSafe(ground)) continue;
            const feet = bot.blockAt(vec3(bx + dx, sy, bz + dz));
            const head = bot.blockAt(vec3(bx + dx, sy + 1, bz + dz));
            const sky1 = bot.blockAt(vec3(bx + dx, sy + 2, bz + dz));
            const sky2 = bot.blockAt(vec3(bx + dx, sy + 3, bz + dz));
            if (!isAirLike(feet) || !isAirLike(head) || !isAirLike(sky1) || !isAirLike(sky2)) {
              continue;
            }
            const dist = Math.hypot(dx, sy - by, dz);
            if (!best || dist < best.dist) {
              best = { x: bx + dx, y: sy, z: bz + dz, dist };
            }
            break;
          }
        }
      }
      if (best) return best;
    }
    return null;
  }

  _selectExploreBaseAngle(nowMs = this.nowFn()) {
    const stale =
      this._exploreHeadingRad === null ||
      !Number.isFinite(this._exploreHeadingRad) ||
      nowMs - this._exploreLastAtMs > 10 * 60_000;
    if (stale) {
      return Math.random() * Math.PI * 2;
    }
    if (this._lastExploreSucceeded) {
      // Advance along a gentle forward cone (±40°) instead of ping-ponging 180° around spawn.
      const jitter = (Math.random() * 2 - 1) * (Math.PI / 4.5);
      return this._exploreHeadingRad + jitter;
    }
    // Previous explore hit a blocker/water; rotate decisively (~115° ± 20°) to steer around it.
    const turn = Math.PI * 0.64 + (Math.random() * 2 - 1) * (Math.PI / 9);
    return this._exploreHeadingRad + turn;
  }

  _recordExploreOutcome(startPos, endPos, baseAngle, succeeded, nowMs = this.nowFn()) {
    this._exploreLastAtMs = nowMs;
    this._lastExploreSucceeded = Boolean(succeeded);
    if (succeeded && startPos && endPos) {
      const dx = endPos[0] - startPos[0];
      const dz = endPos[2] - startPos[2];
      if (Math.hypot(dx, dz) >= 2.0) {
        this._exploreHeadingRad = Math.atan2(dz, dx);
      } else {
        this._exploreHeadingRad = baseAngle;
      }
      this._exploreRecentPositions.push([Math.round(endPos[0]), Math.round(endPos[2])]);
      while (this._exploreRecentPositions.length > 6) {
        this._exploreRecentPositions.shift();
      }
    } else {
      this._exploreHeadingRad = baseAngle + Math.PI * 0.65;
    }
  }

  _isRecentlyExploredSpot(x, z, minSep = 10) {
    for (const [rx, rz] of this._exploreRecentPositions) {
      if (Math.hypot(x - rx, z - rz) < minSep) {
        return true;
      }
    }
    return false;
  }

  async _executeInGameGoal(actionType, params) {
    const bot = this.bot;
    this._lastActivityOrHumanAtMs = this.nowFn();
    if (
      actionType !== "follow" &&
      actionType !== "chat" &&
      actionType !== "look_signs" &&
      actionType !== "observe" &&
      actionType !== "guard"
    ) {
      this._explicitFollowPlayer = null;
    }
    const timeoutMs =
      typeof params.timeout_ms === "number" && Number.isFinite(params.timeout_ms)
        ? Math.min(35_000, Math.max(100, params.timeout_ms))
        : this.actionTimeoutMs;

    if (actionType === "goto") {
      const coords = extractCoords(params);
      if (!coords) {
        return {
          ok: false,
          accepted: false,
          bridge_ready: true,
          paused: false,
          reason: "invalid_coordinates",
          summary: "坐标参数无效",
          snapshot: this.getSnapshot(),
        };
      }
      this.activity = `前往(${Math.round(coords.x)},${Math.round(coords.y)},${Math.round(coords.z)})`;
      this._emitSnapshot();
      const startPos = this._vecToTuple(bot.entity?.position);
      const isNearDest = () => {
        const p = this._vecToTuple(bot.entity?.position);
        if (!p) return true;
        return Math.hypot(p[0] - coords.x, p[1] - coords.y, p[2] - coords.z) <= 4.5;
      };
      const movedEnough = () => {
        const p = this._vecToTuple(bot.entity?.position);
        if (!p || !startPos) return true;
        return Math.hypot(p[0] - startPos[0], p[1] - startPos[1], p[2] - startPos[2]) >= 1.5;
      };
      const outcome = await this._runBoundedGoal(actionType, timeoutMs, async (signal) => {
        const goal = new GoalNear(coords.x, coords.y, coords.z, 1);
        let firstFailed = false;
        try {
          await this._gotoGoal(goal, signal);
        } catch {
          if (signal.aborted) return { aborted: true };
          firstFailed = true;
        }
        if (signal.aborted) return { aborted: true };
        if (!firstFailed && (isNearDest() || movedEnough())) {
          return { ok: true };
        }
        await this._tryNaturalUnstick(bot, signal).catch(() => false);
        if (signal.aborted) return { aborted: true };
        try {
          await this._gotoGoal(goal, signal, {
            startProfile: MOVEMENT_PROFILES.NATURAL_TRAVERSE,
          });
        } catch {
          if (signal.aborted) return { aborted: true };
          return isNearDest() || movedEnough() ? { ok: true } : { stuck: true };
        }
        if (signal.aborted) return { aborted: true };
        return isNearDest() || movedEnough() ? { ok: true } : { stuck: true };
      });
      this._refreshFromBot();
      const endPosGoto = this._vecToTuple(bot.entity?.position) || this.pos;
      const actualMovedGoto =
        startPos && endPosGoto
          ? Math.hypot(
              endPosGoto[0] - startPos[0],
              endPosGoto[1] - startPos[1],
              endPosGoto[2] - startPos[2],
            )
          : 0;
      const startDistGoto = startPos
        ? Math.hypot(startPos[0] - coords.x, startPos[1] - coords.y, startPos[2] - coords.z)
        : Infinity;
      const endDistGoto = endPosGoto
        ? Math.hypot(endPosGoto[0] - coords.x, endPosGoto[1] - coords.y, endPosGoto[2] - coords.z)
        : Infinity;
      const movedBlocksGoto = Math.round(actualMovedGoto);
      if (outcome?.timedOut && (endDistGoto <= 4.5 || (actualMovedGoto >= 4.0 && endDistGoto < startDistGoto - 3.0))) {
        const partialGoto = endDistGoto > 4.5;
        const summary = partialGoto
          ? `已向(${Math.round(coords.x)},${Math.round(coords.y)},${Math.round(coords.z)})推进${movedBlocksGoto}格(时间上限)`
          : `已到达(${Math.round(coords.x)},${Math.round(coords.y)},${Math.round(coords.z)})附近`;
        this.activity = this.paused ? "已暂停" : "原地待命";
        if (this.connected) this._emitSnapshot();
        return {
          ok: true,
          accepted: true,
          bridge_ready: true,
          paused: false,
          partial: partialGoto,
          moved_blocks: movedBlocksGoto,
          summary,
          snapshot: this.getSnapshot(),
        };
      }
      if (outcome?.interrupted) {
        this._restoreActivityAfterGoal(outcome);
        if (this.connected) this._emitSnapshot();
        return this._buildInterruptedGoalResponse(outcome, "寻路", {
          moved_blocks: movedBlocksGoto,
        });
      }
      if (outcome?.stuck || outcome?.timedOut || outcome?.aborted) {
        this._restoreActivityAfterGoal(outcome);
        if (this.connected) this._emitSnapshot();
        return {
          ok: false,
          accepted: true,
          bridge_ready: true,
          paused: false,
          reason: outcome.stuck
            ? "path_stuck"
            : outcome.timedOut
              ? "mc_goal_timeout"
              : "mc_goal_cancelled",
          moved_blocks: movedBlocksGoto,
          summary: outcome.stuck ? "寻路卡住已中止" : outcome.timedOut ? "寻路超时" : "寻路已取消",
          snapshot: this.getSnapshot(),
        };
      }
      const summary = `已到达(${Math.round(coords.x)},${Math.round(coords.y)},${Math.round(coords.z)})附近`;
      this.activity = this.paused ? "已暂停" : "原地待命";
      this._emitSnapshot();
      return {
        ok: true,
        accepted: true,
        bridge_ready: true,
        paused: false,
        moved_blocks: movedBlocksGoto,
        summary,
        snapshot: this.getSnapshot(),
      };
    }

    if (actionType === "explore") {
      const startPos = this._vecToTuple(bot.entity?.position) || this.pos || [0, 64, 0];
      const startedInWater = this._isBotInWater(bot);
      const exploreNowMs = this.nowFn();
      const baseAngle = this._selectExploreBaseAngle(exploreNowMs);
      const radii = [
        18 + Math.floor(Math.random() * 8),
        13 + Math.floor(Math.random() * 6),
        8 + Math.floor(Math.random() * 5),
      ];
      const angleOffsets = [0, (Math.PI * 65) / 180, -(Math.PI * 65) / 180];
      const candidates = [];
      if (startedInWater) {
        const dryShores = this._findDryLandCandidates(bot, 27, 3);
        for (const shore of dryShores) {
          candidates.push({ tx: shore.x, tz: shore.z, label: "上岸探索" });
        }
      }
      const fallbackDirectional = [];
      for (let i = 0; i < angleOffsets.length; i += 1) {
        const baseA = baseAngle + angleOffsets[i];
        const baseR = radii[i];
        let pickedDry = null;
        let pickedDryVisited = null;
        if (typeof bot.blockAt === "function") {
          const degShifts = [0, 20, -20, 45, -45, 75, -75];
          const rProbes = [baseR, Math.max(8, baseR - 4), baseR + 4];
          outerDir: for (const rp of rProbes) {
            for (const deg of degShifts) {
              const a = baseA + (deg * Math.PI) / 180;
              const cx = Math.round(startPos[0] + Math.cos(a) * rp);
              const cz = Math.round(startPos[2] + Math.sin(a) * rp);
              const col = this._checkColumnDryness(bot, cx, cz, startPos[1]);
              if (col.dry && !col.liquid) {
                if (!this._isRecentlyExploredSpot(cx, cz, 10)) {
                  pickedDry = { tx: cx, tz: cz, label: "探索" };
                  break outerDir;
                }
                if (!pickedDryVisited) {
                  pickedDryVisited = { tx: cx, tz: cz, label: "探索" };
                }
              }
            }
          }
          if (!pickedDry && pickedDryVisited) {
            pickedDry = pickedDryVisited;
          }
        } else {
          pickedDry = { angle: baseA, r: baseR, label: "探索" };
        }
        if (pickedDry) {
          candidates.push(pickedDry);
        } else {
          fallbackDirectional.push({ angle: baseA, r: baseR, label: "探索" });
        }
      }
      if (candidates.length === 0) {
        candidates.push(...fallbackDirectional);
      }
      const surfaceEsc = this._findNearbySurfaceEscape(bot, 8);
      if (surfaceEsc) {
        candidates.push({
          tx: surfaceEsc.x,
          ty: surfaceEsc.y,
          tz: surfaceEsc.z,
          label: "脱坑上地面",
          forceNatural: true,
        });
      }
      let targetX =
        candidates[0]?.tx ?? Math.round(startPos[0] + Math.cos(baseAngle) * radii[0]);
      let targetZ =
        candidates[0]?.tz ?? Math.round(startPos[2] + Math.sin(baseAngle) * radii[0]);
      this.activity = `${candidates[0]?.label || "探索"}(${targetX},${targetZ})`;
      this._emitSnapshot();
      let unstickTried = false;
      const computeExploreProgress = (fromPos, toPos) => {
        if (!fromPos || !toPos) return 0;
        const dx = toPos[0] - fromPos[0];
        const dy = toPos[1] - fromPos[1];
        const dz = toPos[2] - fromPos[2];
        // Ignore in-place jumping and falling down; count genuine upward climbs (dy >= 1.5) out of pits/caves.
        const effectiveDy = dy >= 1.5 ? dy : 0;
        return Math.hypot(dx, effectiveDy, dz);
      };
      const outcome = await this._runBoundedGoal(actionType, timeoutMs, async (signal) => {
        let lastMoved = 0;
        let sawStuck = false;
        for (let attempt = 0; attempt < candidates.length; attempt += 1) {
          if (signal.aborted) return { aborted: true };
          const curNow = this._vecToTuple(bot.entity?.position) || startPos;
          const cand = candidates[attempt];
          targetX =
            cand.tx !== undefined ? cand.tx : Math.round(curNow[0] + Math.cos(cand.angle) * cand.r);
          targetZ =
            cand.tz !== undefined ? cand.tz : Math.round(curNow[2] + Math.sin(cand.angle) * cand.r);
          this.activity = `${cand.label}(${targetX},${targetZ})`;
          const navOpts =
            attempt >= 1 || cand.forceNatural
              ? { startProfile: MOVEMENT_PROFILES.NATURAL_TRAVERSE }
              : {};
          const stepGoal =
            cand.ty !== undefined
              ? new GoalNear(targetX, cand.ty, targetZ, 1)
              : new GoalNearXZ(targetX, targetZ, 2);
          try {
            await this._gotoGoal(stepGoal, signal, navOpts);
            if (signal.aborted) return { aborted: true };
            const endNow = this._vecToTuple(bot.entity?.position) || curNow;
            const movedTotal = computeExploreProgress(startPos, endNow);
            lastMoved = Math.max(lastMoved, movedTotal);
            const stillInWater = this._isBotInWater(bot);
            if (!stillInWater && (movedTotal >= 2.5 || (startedInWater && movedTotal >= 1.5))) {
              targetX = Math.round(endNow[0]);
              targetZ = Math.round(endNow[2]);
              return { ok: true, movedBlocks: Math.round(movedTotal) };
            }
            if (!unstickTried) {
              unstickTried = true;
              await this._tryNaturalUnstick(bot, signal).catch(() => false);
            }
          } catch (err) {
            if (signal.aborted) return { aborted: true };
            const endNow = this._vecToTuple(bot.entity?.position) || curNow;
            const movedTotal = computeExploreProgress(startPos, endNow);
            lastMoved = Math.max(lastMoved, movedTotal);
            const stillInWater = this._isBotInWater(bot);
            if (!stillInWater && (movedTotal >= 2.5 || (startedInWater && movedTotal >= 1.5))) {
              targetX = Math.round(endNow[0]);
              targetZ = Math.round(endNow[2]);
              return { ok: true, partial: true, movedBlocks: Math.round(movedTotal) };
            }
            if (err?.code === "path_stuck") {
              sawStuck = true;
            }
            if (!unstickTried) {
              unstickTried = true;
              await this._tryNaturalUnstick(bot, signal).catch(() => false);
            }
          }
        }
        if (this._isBotInWater(bot)) {
          return { stillInWater: true, movedBlocks: Math.round(lastMoved) };
        }
        return sawStuck
          ? { stuck: true, movedBlocks: Math.round(lastMoved) }
          : { noProgress: true, movedBlocks: Math.round(lastMoved) };
      });
      this._refreshFromBot();
      const rare = this.connected ? this._scanRareBlocks(bot, 24) : [];
      const signs = this.connected ? this._scanSigns(bot, 24) : [];
      this._restoreActivityAfterGoal(outcome);
      if (this.connected) this._emitSnapshot();
      const endPosExp = this._vecToTuple(bot.entity?.position) || this.pos || startPos;
      const actualMovedExp = computeExploreProgress(startPos, endPosExp);
      const movedBlocks = Math.max(
        typeof outcome?.movedBlocks === "number" ? outcome.movedBlocks : 0,
        Math.round(actualMovedExp),
      );
      if (outcome?.interrupted) {
        return this._buildInterruptedGoalResponse(outcome, "探索", {
          moved_blocks: movedBlocks,
        });
      }
      const endedInWater = this.connected && this._isBotInWater(bot);
      if (outcome?.timedOut && actualMovedExp >= 2.5 && !endedInWater) {
        this._recordExploreOutcome(startPos, endPosExp, baseAngle, true);
        targetX = Math.round(endPosExp[0]);
        targetZ = Math.round(endPosExp[2]);
        const summary = `探索推进至(${targetX},${targetZ}) 移动${movedBlocks}格(时间上限) 发现稀有矿${rare.length}处 告示牌${signs.length}块`;
        if (rare.length > 0 || signs.length > 0) {
          this._emitMilestone("mc_goal_completed", "normal", { action_type: "explore", summary });
        }
        return {
          ok: true,
          accepted: true,
          bridge_ready: true,
          paused: false,
          partial: true,
          summary,
          moved_blocks: movedBlocks,
          rare_blocks: rare,
          signs,
          snapshot: this.getSnapshot(),
        };
      }
      if ((outcome?.stillInWater || endedInWater) && !outcome?.aborted) {
        this._recordExploreOutcome(startPos, endPosExp, baseAngle, false);
        return {
          ok: false,
          accepted: true,
          bridge_ready: true,
          paused: false,
          reason: "still_in_water",
          moved_blocks: movedBlocks,
          summary: `探索后仍在水中(移动${movedBlocks}格)，尚未成功上岸`,
          snapshot: this.getSnapshot(),
        };
      }
      if (outcome?.noProgress || outcome?.stuck || outcome?.timedOut || outcome?.aborted) {
        this._recordExploreOutcome(startPos, endPosExp, baseAngle, false);
        return {
          ok: false,
          accepted: true,
          bridge_ready: true,
          paused: false,
          reason: outcome.noProgress
            ? "no_movement_progress"
            : outcome.stuck
              ? "path_stuck"
              : outcome.timedOut
                ? "mc_goal_timeout"
                : "mc_goal_cancelled",
          moved_blocks: movedBlocks,
          summary: outcome.noProgress
            ? "探索未能产生有效位移（可能被地形阻挡）"
            : outcome.stuck
              ? "探索寻路卡住"
              : outcome.timedOut
                ? "探索超时"
                : "探索已取消",
          snapshot: this.getSnapshot(),
        };
      }
      this._recordExploreOutcome(startPos, endPosExp, baseAngle, true);
      const summary = `探索至(${targetX},${targetZ}) 移动${movedBlocks}格 发现稀有矿${rare.length}处 告示牌${signs.length}块`;
      if (rare.length > 0 || signs.length > 0) {
        this._emitMilestone("mc_goal_completed", "normal", { action_type: "explore", summary });
      }
      return {
        ok: true,
        accepted: true,
        bridge_ready: true,
        paused: false,
        summary,
        moved_blocks: movedBlocks,
        rare_blocks: rare,
        signs,
        snapshot: this.getSnapshot(),
      };
    }

    if (actionType === "mine" || actionType === "gather") {
      const rawBlock = sanitizeMcText(params.block_type || params.block || params.topic || "", 48)
        .toLowerCase()
        .replace(/[^a-z0-9_]/g, "");
      const rawCount = params.count === undefined ? 1 : Number(params.count);
      const requestedCount =
        Number.isInteger(rawCount) && rawCount >= 1 ? Math.min(8, rawCount) : 1;

      if (rawBlock) {
        const tierCheck = checkHarvestToolTier(bot, rawBlock);
        if (!tierCheck.ok) {
          this._refreshFromBot();
          this.activity = this.paused ? "已暂停" : "原地待命";
          this._emitSnapshot();
          return {
            ok: false,
            accepted: true,
            bridge_ready: true,
            paused: false,
            reason: "tool_tier_too_low",
            block: rawBlock,
            required_tool: tierCheck.requiredTool,
            best_tool: tierCheck.bestTool,
            summary: `挖掘${rawBlock}需要至少${tierCheck.requiredTool}`,
            snapshot: this.getSnapshot(),
          };
        }
      }

      const targets = new Set(
        rawBlock ? [rawBlock] : actionType === "gather" ? DEFAULT_GATHER_BLOCKS : DEFAULT_MINE_BLOCKS,
      );
      this.activity = rawBlock ? `采集:${rawBlock}` : actionType === "gather" ? "采集资源" : "采矿中";
      this._emitSnapshot();

      const initialPositions =
        typeof bot.findBlocks === "function"
          ? bot.findBlocks({
              matching: (b) => Boolean(b && targets.has(b.name)),
              point: bot.entity?.position,
              maxDistance: 32,
              count: Math.max(8, requestedCount * 3),
            }) || []
          : [];
      if (initialPositions.length === 0) {
        this._refreshFromBot();
        this.activity = this.paused ? "已暂停" : "原地待命";
        this._emitSnapshot();
        return {
          ok: false,
          accepted: true,
          bridge_ready: true,
          paused: false,
          reason: "block_not_found",
          summary: `附近未找到${rawBlock || "目标方块"}`,
          snapshot: this.getSnapshot(),
        };
      }

      const gatherProgress = {
        collectedCount: 0,
        lastBlockName: rawBlock || "block",
        lastCoords: [0, 0, 0],
      };
      const outcome = await this._runBoundedGoal(actionType, timeoutMs, async (signal) => {
        return await this._gatherBlocksInternal(bot, {
          targets,
          rawBlock,
          requestedCount,
          signal,
          autoTorchAfterMine: actionType === "mine",
          initialPositions,
          progress: gatherProgress,
        });
      });

      this._refreshFromBot();
      this._restoreActivityAfterGoal(outcome);
      if (this.connected) this._emitSnapshot();
      const outcomeCount = outcome?.collected_count ?? 0;
      const collectedCount = Math.max(outcomeCount, gatherProgress.collectedCount);
      const lastBlockName =
        outcomeCount >= gatherProgress.collectedCount
          ? outcome?.block || gatherProgress.lastBlockName || rawBlock || "block"
          : gatherProgress.lastBlockName || rawBlock || "block";
      const lastCoords =
        outcomeCount >= gatherProgress.collectedCount
          ? outcome?.pos || gatherProgress.lastCoords
          : gatherProgress.lastCoords;
      if (outcome?.interrupted) {
        return this._buildInterruptedGoalResponse(outcome, "采集", {
          block: lastBlockName,
          collected_count: collectedCount,
          requested_count: requestedCount,
          partial: collectedCount > 0,
        });
      }
      if (
        collectedCount === 0 &&
        outcome?.blockedTierInfo &&
        !outcome?.stuck &&
        !outcome?.timedOut &&
        !outcome?.aborted
      ) {
        return {
          ok: false,
          accepted: true,
          bridge_ready: true,
          paused: false,
          reason: "tool_tier_too_low",
          block: outcome.blockedTierInfo.block,
          required_tool: outcome.blockedTierInfo.requiredTool,
          best_tool: outcome.blockedTierInfo.bestTool,
          summary: `挖掘${outcome.blockedTierInfo.block}需要至少${outcome.blockedTierInfo.requiredTool}`,
          snapshot: this.getSnapshot(),
        };
      }
      if (
        collectedCount === 0 &&
        outcome?.reason === "unsafe_underfoot_block" &&
        !outcome?.stuck &&
        !outcome?.timedOut &&
        !outcome?.aborted
      ) {
        return {
          ok: false,
          accepted: true,
          bridge_ready: true,
          paused: false,
          reason: "unsafe_underfoot_block",
          block: lastBlockName,
          summary: "跳过脚下正下方方块以防坠落",
          snapshot: this.getSnapshot(),
        };
      }
      if (
        collectedCount === 0 &&
        outcome?.reason === "all_candidates_unreachable" &&
        !outcome?.timedOut &&
        !outcome?.aborted
      ) {
        return {
          ok: false,
          accepted: true,
          bridge_ready: true,
          paused: false,
          reason: "all_candidates_unreachable",
          block: lastBlockName,
          blacklisted_skipped: outcome.blacklisted_skipped ?? 0,
          summary: `附近${lastBlockName}均在不可达黑名单中，建议先探索换个方向`,
          snapshot: this.getSnapshot(),
        };
      }
      if ((outcome?.stuck || outcome?.timedOut || outcome?.aborted) && collectedCount === 0) {
        return {
          ok: false,
          accepted: true,
          bridge_ready: true,
          paused: false,
          reason: outcome.stuck
            ? "path_stuck"
            : outcome.timedOut
              ? "mc_goal_timeout"
              : "mc_goal_cancelled",
          summary: outcome.stuck ? "采集寻路卡住" : outcome.timedOut ? "采集超时" : "采集已取消",
          snapshot: this.getSnapshot(),
        };
      }
      if (collectedCount === 0) {
        const reason = outcome?.reason || "block_not_found";
        let failSummary = `附近未找到可采集的${lastBlockName}`;
        if (reason === "dig_failed") {
          failSummary = `挖掘${lastBlockName}失败（可能被遮挡或距离过远）`;
        } else if (reason === "inventory_full") {
          failSummary = `已挖开${lastBlockName}但背包已满无法拾取掉落物`;
        } else if (reason === "drops_uncollected") {
          failSummary = `已挖开${lastBlockName}但掉落物无法走近拾取`;
        }
        return {
          ok: false,
          accepted: true,
          bridge_ready: true,
          paused: false,
          reason,
          block: lastBlockName,
          ...(outcome?.dug_count ? { dug_count: outcome.dug_count } : {}),
          ...(outcome?.uncollected_count ? { uncollected_count: outcome.uncollected_count } : {}),
          summary: failSummary,
          snapshot: this.getSnapshot(),
        };
      }
      const timeoutSuffix = outcome?.timedOut ? "(时间上限)" : "";
      const summary =
        collectedCount > 1
          ? `已采集${lastBlockName} x${collectedCount}(${lastCoords.join(",")})${timeoutSuffix}`
          : `已采集${lastBlockName}(${lastCoords.join(",")})${timeoutSuffix}`;
      this._emitMilestone("mc_goal_completed", "normal", {
        action_type: actionType,
        summary,
        block: lastBlockName,
        collected_count: collectedCount,
      });
      return {
        ok: true,
        accepted: true,
        bridge_ready: true,
        paused: false,
        summary,
        block: lastBlockName,
        pos: lastCoords,
        collected_count: collectedCount,
        requested_count: requestedCount,
        partial: collectedCount < requestedCount,
        snapshot: this.getSnapshot(),
      };
    }

    if (actionType === "follow") {
      const targetPlayer = sanitizeMcText(
        params.target_player || params.player || params.topic || "",
        32,
      );
      if (
        !targetPlayer ||
        this.config.mcAllowedPlayers.size === 0 ||
        !this.config.mcAllowedPlayers.has(targetPlayer.toLowerCase())
      ) {
        return {
          ok: false,
          accepted: false,
          bridge_ready: true,
          paused: false,
          reason: "player_not_allowed",
          summary: "目标玩家不在允许列表",
          snapshot: this.getSnapshot(),
        };
      }
      const players = Object.values(bot.players || {});
      const matched = players.find(
        (p) =>
          p &&
          typeof p.username === "string" &&
          p.username.toLowerCase() === targetPlayer.toLowerCase(),
      );
      if (!matched?.entity) {
        return {
          ok: false,
          accepted: true,
          bridge_ready: true,
          paused: false,
          reason: "player_not_visible",
          summary: `未在视野内发现${targetPlayer}`,
          snapshot: this.getSnapshot(),
        };
      }
      this._stayPut = false;
      this._followingPlayer = matched.username;
      this._explicitFollowPlayer = matched.username;
      this.activity = `跟随:${sanitizeMcText(matched.username, 24)}`;
      this._emitSnapshot();
      const followTimeout = Math.min(15_000, timeoutMs);
      const outcome = await this._runBoundedGoal(actionType, followTimeout, async (signal) => {
        try {
          await this._gotoGoal(new GoalFollow(matched.entity, 2), signal);
          return { ok: true };
        } catch {
          if (signal.aborted) return { aborted: true };
          return { stuck: true };
        }
      });
      this._refreshFromBot();
      this._restoreActivityAfterGoal(outcome);
      if (this.connected) this._emitSnapshot();
      if (outcome?.interrupted) {
        return this._buildInterruptedGoalResponse(outcome, "跟随");
      }
      if (outcome?.aborted && !outcome?.timedOut) {
        return {
          ok: false,
          accepted: true,
          bridge_ready: true,
          paused: false,
          reason: "mc_goal_cancelled",
          summary: "跟随已取消",
          snapshot: this.getSnapshot(),
        };
      }
      if (outcome?.stuck) {
        return {
          ok: false,
          accepted: true,
          bridge_ready: true,
          paused: false,
          reason: "path_stuck",
          summary: "跟随寻路卡住",
          snapshot: this.getSnapshot(),
        };
      }
      const summary = `已跟随${sanitizeMcText(matched.username, 24)}`;
      return {
        ok: true,
        accepted: true,
        bridge_ready: true,
        paused: false,
        summary,
        snapshot: this.getSnapshot(),
      };
    }

    if (actionType === "look_signs" || actionType === "observe") {
      this.activity = actionType === "look_signs" ? "查看告示牌" : "观察周围";
      const signs = this._scanSigns(bot, 24);
      const rare = this._scanRareBlocks(bot, 24);
      this._refreshFromBot();
      for (const p of Object.values(bot.players || {})) {
        if (p?.entity && p.username && p.username !== bot.username) {
          this._tryEmitPlayerSpotted(
            sanitizeMcText(p.username, 24),
            this._vecToTuple(p.entity.position),
          );
        }
      }
      this.activity = this.paused ? "已暂停" : "原地待命";
      this._emitSnapshot();
      const summary =
        signs.length > 0
          ? `查看${signs.length}块告示牌: ${signs[0].slice(0, 40)}`
          : `观察周围 发现实体${this.nearbyEntities.length}个 稀有矿${rare.length}处`;
      if (actionType === "read_sign" && signs.length > 0) {
        this._emitMilestone("mc_goal_completed", "normal", { action_type: actionType, summary });
      }
      return {
        ok: true,
        accepted: true,
        bridge_ready: true,
        paused: false,
        summary,
        signs,
        rare_blocks: rare,
        snapshot: this.getSnapshot(),
      };
    }

    if (actionType === "chat") {
      if (!this.config.mcAllowChat) {
        return {
          ok: false,
          accepted: false,
          bridge_ready: true,
          paused: false,
          reason: "mc_chat_disabled",
          summary: "MC公屏聊天未开启",
          snapshot: this.getSnapshot(),
        };
      }
      const rawText = String(params.message ?? params.text ?? params.topic ?? "");
      if (rawText.trim().startsWith("/")) {
        return {
          ok: false,
          accepted: false,
          bridge_ready: true,
          paused: false,
          reason: "mc_command_forbidden",
          summary: "禁止在公屏发送斜杠指令",
          snapshot: this.getSnapshot(),
        };
      }
      const cleanMsg = sanitizeMcText(rawText, 120);
      if (!cleanMsg) {
        return {
          ok: false,
          accepted: false,
          bridge_ready: true,
          paused: false,
          reason: "empty_chat_message",
          summary: "公屏消息为空",
          snapshot: this.getSnapshot(),
        };
      }
      if (cleanMsg.startsWith("/")) {
        return {
          ok: false,
          accepted: false,
          bridge_ready: true,
          paused: false,
          reason: "mc_command_forbidden",
          summary: "禁止在公屏发送斜杠指令",
          snapshot: this.getSnapshot(),
        };
      }
      const nowMs = this.nowFn();
      if (this.chatCooldownMs > 0 && nowMs - this._lastChatAtMs < this.chatCooldownMs) {
        return {
          ok: false,
          accepted: false,
          bridge_ready: true,
          paused: false,
          reason: "mc_chat_rate_limited",
          summary: "公屏发言冷却中",
          snapshot: this.getSnapshot(),
        };
      }
      if (typeof bot.chat !== "function") {
        return {
          ok: false,
          accepted: false,
          bridge_ready: true,
          paused: false,
          reason: "mc_chat_unavailable",
          summary: "当前连接不支持公屏发言",
          snapshot: this.getSnapshot(),
        };
      }
      bot.chat(cleanMsg);
      this._lastChatAtMs = nowMs;
      this._refreshFromBot();
      this.activity = this.paused ? "已暂停" : "原地待命";
      this._emitSnapshot();
      const summary = "公屏发言: " + cleanMsg.slice(0, 40);
      return {
        ok: true,
        accepted: true,
        bridge_ready: true,
        paused: false,
        summary,
        message: cleanMsg,
        snapshot: this.getSnapshot(),
      };
    }

    if (actionType === "craft") {
      const parsed = parseCraftParams(params);
      if (parsed.error) {
        return {
          ok: false,
          accepted: false,
          bridge_ready: true,
          paused: false,
          reason: parsed.error,
          summary: parsed.error === "invalid_item_name" ? "合成物品ID无效" : "合成数量需为1到16的整数",
          snapshot: this.getSnapshot(),
        };
      }
      this.activity = `合成:${parsed.itemName}`;
      this._emitSnapshot();
      const outcome = await this._runBoundedGoal(actionType, timeoutMs, async (signal) => {
        return await executeCraftAction(bot, params, {
          gotoFn: (goal, sig) => this._gotoGoal(goal, sig),
          autoEquip: this.config.mcAutoEquip !== false,
          signal,
          isUnreachableFn: (pos) => this._unreachableBlocks.has(pos, this.nowFn()),
          markUnreachableFn: (pos) => this._unreachableBlocks.mark(pos, { nowMs: this.nowFn() }),
          inShelter: Boolean(this._shelterState.active),
        });
      });
      this._refreshFromBot();
      this._restoreActivityAfterGoal(outcome);
      if (this.connected) this._emitSnapshot();
      if (outcome?.interrupted) {
        return this._buildInterruptedGoalResponse(outcome, "合成", {
          item_name: parsed.itemName,
          requested_count: parsed.count,
          crafted_count: 0,
          missing_materials: [],
        });
      }
      if (outcome?.timedOut || outcome?.aborted) {
        return {
          ok: false,
          accepted: true,
          bridge_ready: true,
          paused: false,
          reason: outcome.timedOut ? "mc_goal_timeout" : "mc_goal_cancelled",
          summary: outcome.timedOut ? "合成超时" : "合成已取消",
          item_name: parsed.itemName,
          requested_count: parsed.count,
          crafted_count: 0,
          missing_materials: [],
          snapshot: this.getSnapshot(),
        };
      }
      if (outcome?.ok) {
        this._emitMilestone("mc_goal_completed", "normal", {
          action_type: "craft",
          summary: outcome.summary,
          item_name: outcome.item_name,
          crafted_count: outcome.crafted_count,
        });
        return {
          ok: true,
          accepted: true,
          bridge_ready: true,
          paused: false,
          ...outcome,
          snapshot: this.getSnapshot(),
        };
      }
      return {
        ok: false,
        accepted: outcome?.accepted ?? true,
        bridge_ready: true,
        paused: false,
        reason: outcome?.reason || "craft_failed",
        summary: outcome?.summary || `合成${parsed.itemName}失败`,
        item_name: outcome?.item_name ?? parsed.itemName,
        requested_count: outcome?.requested_count ?? parsed.count,
        crafted_count: outcome?.crafted_count ?? 0,
        missing_materials: Array.isArray(outcome?.missing_materials)
          ? outcome.missing_materials
          : [],
        ...(typeof outcome?.wood_shortfall_planks === "number" && outcome.wood_shortfall_planks > 0
          ? { wood_shortfall_planks: outcome.wood_shortfall_planks }
          : {}),
        ...(typeof outcome?.wood_shortfall_logs === "number" && outcome.wood_shortfall_logs > 0
          ? { wood_shortfall_logs: outcome.wood_shortfall_logs }
          : {}),
        ...(outcome?.reason === "sheltered_no_space" || this._shelterState.active
          ? { in_shelter: true }
          : {}),
        snapshot: this.getSnapshot(),
      };
    }

    if (actionType === "smelt") {
      const parsed = parseSmeltParams(params);
      if (parsed.error) {
        return {
          ok: false,
          accepted: false,
          bridge_ready: true,
          paused: false,
          reason: parsed.error,
          summary:
            parsed.error === "invalid_item_name"
              ? "熔炼物品ID无效"
              : parsed.error === "invalid_fuel_name"
                ? "燃料物品ID无效"
                : "熔炼数量需为1到16的整数",
          snapshot: this.getSnapshot(),
        };
      }
      this.activity = `熔炼:${parsed.itemName}`;
      this._emitSnapshot();
      const smeltTimeoutMs =
        typeof params.timeout_ms === "number" && Number.isFinite(params.timeout_ms)
          ? Math.min(35_000, Math.max(100, params.timeout_ms))
          : Math.min(32_000, Math.max(timeoutMs, 28_000));
      const maxSmeltWaitMs = Math.max(200, smeltTimeoutMs - 3_000);
      const outcome = await this._runBoundedGoal(actionType, smeltTimeoutMs, async (signal) => {
        return await executeSmeltAction(bot, params, {
          gotoFn: (goal, sig) => this._gotoGoal(goal, sig),
          signal,
          pollIntervalMs: this.smeltPollIntervalMs,
          maxSmeltWaitMs,
          isUnreachableFn: (pos) => this._unreachableBlocks.has(pos, this.nowFn()),
          markUnreachableFn: (pos) => this._unreachableBlocks.mark(pos, { nowMs: this.nowFn() }),
        });
      });
      this._refreshFromBot();
      this._restoreActivityAfterGoal(outcome);
      if (this.connected) this._emitSnapshot();
      if (outcome?.interrupted) {
        return this._buildInterruptedGoalResponse(outcome, "熔炼", {
          item_name: parsed.itemName,
          output_item: "",
          requested_count: parsed.count,
          smelted_count: 0,
          missing_materials: [],
        });
      }
      if (outcome?.timedOut || outcome?.aborted) {
        return {
          ok: false,
          accepted: true,
          bridge_ready: true,
          paused: false,
          reason: outcome.timedOut ? "mc_goal_timeout" : "mc_goal_cancelled",
          summary: outcome.timedOut ? "熔炼超时" : "熔炼已取消",
          item_name: parsed.itemName,
          output_item: "",
          requested_count: parsed.count,
          smelted_count: 0,
          missing_materials: [],
          snapshot: this.getSnapshot(),
        };
      }
      if (outcome?.ok) {
        this._emitMilestone("mc_goal_completed", "normal", {
          action_type: "smelt",
          summary: outcome.summary,
          item_name: outcome.item_name,
          output_item: outcome.output_item,
          smelted_count: outcome.smelted_count,
        });
        return {
          ok: true,
          accepted: true,
          bridge_ready: true,
          paused: false,
          ...outcome,
          snapshot: this.getSnapshot(),
        };
      }
      return {
        ok: false,
        accepted: outcome?.accepted ?? true,
        bridge_ready: true,
        paused: false,
        reason: outcome?.reason || "smelt_failed",
        summary: outcome?.summary || `熔炼${parsed.itemName}失败`,
        item_name: outcome?.item_name ?? parsed.itemName,
        output_item: outcome?.output_item ?? "",
        requested_count: outcome?.requested_count ?? parsed.count,
        smelted_count: outcome?.smelted_count ?? 0,
        missing_materials: Array.isArray(outcome?.missing_materials)
          ? outcome.missing_materials
          : [],
        snapshot: this.getSnapshot(),
      };
    }

    if (actionType === "acquire") {
      const parsed = parseAcquireParams(params);
      if (parsed.error) {
        return {
          ok: false,
          accepted: false,
          bridge_ready: true,
          paused: false,
          reason: parsed.error,
          item_name: parsed.itemName || "",
          summary:
            parsed.error === "acquire_item_not_supported"
              ? `暂不支持自动筹料合成: ${parsed.itemName}`
              : parsed.error === "invalid_item_name"
                ? "目标物品ID无效"
                : "筹料数量需为1到16的整数",
          snapshot: this.getSnapshot(),
        };
      }
      this.activity = `筹料合成:${parsed.itemName}`;
      this._emitSnapshot();
      const acquireTimeoutMs =
        typeof params.timeout_ms === "number" && Number.isFinite(params.timeout_ms)
          ? Math.min(35_000, Math.max(100, params.timeout_ms))
          : Math.min(32_000, Math.max(timeoutMs, 30_000));
      const deadlineMs = this.nowFn() + Math.max(200, acquireTimeoutMs - 2_000);
      const outcome = await this._runBoundedGoal(actionType, acquireTimeoutMs, async (signal) => {
        return await executeAcquireAction(bot, params, {
          gatherBlocksFn: (blockNames, count, sig) =>
            this._gatherBlocksInternal(bot, {
              targets: new Set(blockNames),
              rawBlock: blockNames[0] || "",
              requestedCount: count,
              signal: sig,
              autoTorchAfterMine: blockNames.some((n) => n.endsWith("_ore") || n === "stone"),
            }),
          gotoFn: (goal, sig) => this._gotoGoal(goal, sig),
          collectDropsFn: (b, c, sig) => this._collectNearbyDrops(b, c, sig),
          autoEquip: this.config.mcAutoEquip !== false,
          combatMode: this.combatMode,
          signal,
          nowFn: () => this.nowFn(),
          deadlineMs,
          smeltPollIntervalMs: this.smeltPollIntervalMs,
          huntAttackCooldownMs: this.huntAttackCooldownMs,
          isUnreachableFn: (pos) => this._unreachableBlocks.has(pos, this.nowFn()),
          markUnreachableFn: (pos) => this._unreachableBlocks.mark(pos, { nowMs: this.nowFn() }),
          inShelter: Boolean(this._shelterState.active),
          combatState: this._combatState,
        });
      });
      if (
        outcome?.interrupted &&
        !outcome?.interruptReason &&
        (outcome?.reason === "interrupted_by_threat" ||
          outcome?.reason === "interrupted_by_low_health")
      ) {
        await this._runImmediateSurvivalDefense(this.nowFn());
      }
      this._refreshFromBot();
      this._restoreActivityAfterGoal(outcome);
      if (this.connected) this._emitSnapshot();
      if (outcome?.interrupted) {
        return this._buildInterruptedGoalResponse(outcome, "自动筹料", {
          item_name: outcome?.item_name ?? parsed.itemName,
          requested_count: outcome?.requested_count ?? parsed.count,
          acquired_count: outcome?.acquired_count ?? 0,
          owned_count: outcome?.owned_count ?? 0,
          partial: Boolean(outcome?.partial),
          steps_completed: Array.isArray(outcome?.steps_completed) ? outcome.steps_completed : [],
          ...(outcome?.blocker_item ? { blocker_item: outcome.blocker_item } : {}),
          ...(typeof outcome?.wood_shortfall_planks === "number" && outcome.wood_shortfall_planks > 0
            ? { wood_shortfall_planks: outcome.wood_shortfall_planks }
            : {}),
          ...(typeof outcome?.wood_shortfall_logs === "number" && outcome.wood_shortfall_logs > 0
            ? { wood_shortfall_logs: outcome.wood_shortfall_logs }
            : {}),
        });
      }
      if (outcome?.timedOut || outcome?.aborted) {
        return {
          ok: false,
          accepted: true,
          bridge_ready: true,
          paused: false,
          reason: outcome.timedOut ? "mc_goal_timeout" : "mc_goal_cancelled",
          summary: outcome.timedOut ? "自动筹料超时" : "自动筹料已取消",
          item_name: parsed.itemName,
          requested_count: parsed.count,
          acquired_count: 0,
          steps_completed: [],
          snapshot: this.getSnapshot(),
        };
      }
      if (outcome?.ok) {
        if (!outcome.already_owned) {
          this._emitMilestone("mc_goal_completed", "normal", {
            action_type: "acquire",
            summary: outcome.summary,
            item_name: outcome.item_name,
            acquired_count: outcome.acquired_count,
          });
        }
        return {
          ok: true,
          accepted: true,
          bridge_ready: true,
          paused: false,
          ...outcome,
          snapshot: this.getSnapshot(),
        };
      }
      return {
        ok: false,
        accepted: outcome?.accepted ?? true,
        bridge_ready: true,
        paused: false,
        reason: outcome?.reason || "acquire_failed",
        summary: outcome?.summary || `自动筹料${parsed.itemName}失败`,
        item_name: outcome?.item_name ?? parsed.itemName,
        requested_count: outcome?.requested_count ?? parsed.count,
        acquired_count: outcome?.acquired_count ?? 0,
        owned_count: outcome?.owned_count ?? 0,
        partial: Boolean(outcome?.partial),
        steps_completed: Array.isArray(outcome?.steps_completed) ? outcome.steps_completed : [],
        ...(outcome?.blocker_item ? { blocker_item: outcome.blocker_item } : {}),
        ...(typeof outcome?.wood_shortfall_planks === "number" && outcome.wood_shortfall_planks > 0
          ? { wood_shortfall_planks: outcome.wood_shortfall_planks }
          : {}),
        ...(typeof outcome?.wood_shortfall_logs === "number" && outcome.wood_shortfall_logs > 0
          ? { wood_shortfall_logs: outcome.wood_shortfall_logs }
          : {}),
        ...(outcome?.reason === "sheltered_no_space" || this._shelterState.active
          ? { in_shelter: true }
          : {}),
        snapshot: this.getSnapshot(),
      };
    }

    if (actionType === "guard") {
      const rawTarget =
        params.target_player !== undefined
          ? params.target_player
          : params.player !== undefined
            ? params.player
            : "";
      const trimmedTarget = typeof rawTarget === "string" ? rawTarget.trim() : "";
      let resolvedTarget = "";
      if (trimmedTarget) {
        const cleanTarget = normalizePlayerId(trimmedTarget);
        if (
          !cleanTarget ||
          this.config.mcAllowedPlayers.size === 0 ||
          !this.config.mcAllowedPlayers.has(cleanTarget.toLowerCase())
        ) {
          return {
            ok: false,
            accepted: false,
            bridge_ready: true,
            paused: false,
            reason: "player_not_allowed",
            summary: "目标玩家不在允许列表",
            snapshot: this.getSnapshot(),
          };
        }
        const matchedOnline = Object.values(bot.players || {}).find(
          (p) =>
            p &&
            typeof p.username === "string" &&
            p.username.toLowerCase() === cleanTarget.toLowerCase(),
        );
        const matchedAllowed = this.config.mcAllowedPlayerList.find(
          (u) => u.toLowerCase() === cleanTarget.toLowerCase(),
        );
        resolvedTarget = normalizePlayerId(matchedOnline?.username || matchedAllowed || cleanTarget);
      }

      this.combatMode = "guard";
      this.guardTarget = resolvedTarget;
      this._stayPut = false;
      if (!this._companionTimer) {
        this._startCompanionLoop();
      }
      this._refreshFromBot();
      const effectiveTarget = this._resolveGuardTargetName();
      this.activity = effectiveTarget ? `护卫:${effectiveTarget}` : "护卫警戒";
      this._emitSnapshot();
      const summary = effectiveTarget
        ? `已切换护卫模式(守护${effectiveTarget})`
        : "已切换护卫模式";
      return {
        ok: true,
        accepted: true,
        bridge_ready: true,
        paused: false,
        combat_mode: "guard",
        guard_target: effectiveTarget,
        summary,
        snapshot: this.getSnapshot(),
      };
    }

    if (actionType === "evade") {
      const wasEvading = this.combatMode === "evade";
      this.combatMode = "evade";
      this.guardTarget = "";
      this._clearCombatMicroTimer();
      lowerShield(bot, this._combatState);
      this._combatState.retreating = false;
      this._combatState.activeTargetId = null;
      this._evadePlan = null;
      if (!this.config.mcCompanionMode) {
        this._stopCompanionLoop();
      }
      let fledTo = null;
      const origin = bot.entity?.position;
      const threatInfo = origin ? this._findEvadeThreats(bot) : null;
      if (origin && threatInfo) {
        const allowed = this._findNearestAllowedPlayer(bot);
        const { tx, tz } = this._computeFleeTarget(origin, threatInfo, allowed);
        applyNoDigMovements(bot);
        try {
          bot.setSprinting?.(true);
          bot.pathfinder?.setGoal?.(new GoalNearXZ(tx, tz, 2), true);
        } catch {
          // Ignore pathfinder errors
        }
        fledTo = [tx, tz];
      }
      this._refreshFromBot();
      this.activity = this.paused ? "已暂停" : fledTo ? "远离威胁" : "原地待命";
      this._emitSnapshot();
      return {
        ok: true,
        accepted: true,
        bridge_ready: true,
        paused: false,
        combat_mode: "evade",
        guard_target: "",
        already_evading: wasEvading,
        threats_nearby: Boolean(threatInfo),
        ...(fledTo ? { fled_to: fledTo } : {}),
        summary: fledTo ? `已切换躲避模式并向(${fledTo.join(",")})撤离` : "已切换躲避模式",
        snapshot: this.getSnapshot(),
      };
    }

    if (actionType === "hunt") {
      const parsed = parseHuntParams(params);
      if (parsed.error) {
        return {
          ok: false,
          accepted: false,
          bridge_ready: true,
          paused: false,
          reason: parsed.error,
          summary: `狩猎参数无效:${parsed.error}`,
          snapshot: this.getSnapshot(),
        };
      }
      this.activity = parsed.targetMob ? `狩猎:${parsed.targetMob}` : "狩猎觅食";
      this._emitSnapshot();
      const outcome = await this._runBoundedGoal(actionType, timeoutMs, async (signal) => {
        return await executeHuntAction(bot, params, {
          signal,
          gotoGoal: (goal, sig) => this._gotoGoal(goal, sig),
          collectDrops: (b, c, sig) => this._collectNearbyDrops(b, c, sig),
          attackCooldownOverrideMs: this.huntAttackCooldownMs,
          combatState: this._combatState,
          nowFn: () => this.nowFn(),
        });
      });
      this._refreshFromBot();
      this._restoreActivityAfterGoal(outcome);
      if (this.connected) this._emitSnapshot();
      if (outcome?.interrupted) {
        return this._buildInterruptedGoalResponse(outcome, "狩猎");
      }
      if (outcome?.timedOut || outcome?.aborted) {
        return {
          ok: false,
          accepted: true,
          bridge_ready: true,
          paused: false,
          reason: outcome.timedOut ? "mc_goal_timeout" : "mc_goal_cancelled",
          summary: outcome.timedOut ? "狩猎超时" : "狩猎已取消",
          snapshot: this.getSnapshot(),
        };
      }
      if (outcome?.ok) {
        this._emitMilestone("mc_goal_completed", "normal", {
          action_type: "hunt",
          summary: outcome.summary,
          target_mob: outcome.target_mob,
          hunted_count: outcome.hunted_count,
        });
      }
      return {
        ok: Boolean(outcome?.ok),
        accepted: true,
        bridge_ready: true,
        paused: false,
        ...outcome,
        snapshot: this.getSnapshot(),
      };
    }

    if (actionType === "sleep") {
      this.activity = "找床睡觉";
      this._emitSnapshot();
      const outcome = await this._runBoundedGoal(actionType, timeoutMs, async (signal) => {
        return await executeSleepAction(bot, params, {
          signal,
          gotoGoal: (goal, sig) => this._gotoGoal(goal, sig),
        });
      });
      this._refreshFromBot();
      this._restoreActivityAfterGoal(outcome);
      if (this.connected) this._emitSnapshot();
      if (outcome?.interrupted) {
        return this._buildInterruptedGoalResponse(outcome, "睡觉");
      }
      if (outcome?.timedOut || outcome?.aborted) {
        return {
          ok: false,
          accepted: true,
          bridge_ready: true,
          paused: false,
          reason: outcome.timedOut ? "mc_goal_timeout" : "mc_goal_cancelled",
          summary: outcome.timedOut ? "睡觉超时" : "睡觉已取消",
          snapshot: this.getSnapshot(),
        };
      }
      if (outcome?.ok) {
        this._emitMilestone("mc_goal_completed", "normal", {
          action_type: "sleep",
          summary: outcome.summary,
          bed_pos: outcome.bed_pos,
        });
      }
      return {
        ok: Boolean(outcome?.ok),
        accepted: true,
        bridge_ready: true,
        paused: false,
        ...outcome,
        snapshot: this.getSnapshot(),
      };
    }

    if (actionType === "chest") {
      const parsed = parseChestParams(params);
      if (parsed.error) {
        return {
          ok: false,
          accepted: false,
          bridge_ready: true,
          paused: false,
          reason: parsed.error,
          summary: `箱子参数无效:${parsed.error}`,
          snapshot: this.getSnapshot(),
        };
      }
      this.activity = parsed.mode === "withdraw" ? "箱子取物" : parsed.mode === "inspect" ? "查看箱子" : "箱子存物";
      this._emitSnapshot();
      const outcome = await this._runBoundedGoal(actionType, timeoutMs, async (signal) => {
        return await executeChestAction(bot, params, {
          signal,
          gotoGoal: (goal, sig) => this._gotoGoal(goal, sig),
          inShelter: Boolean(this._shelterState.active),
          isUnreachableFn: (pos) => this._unreachableBlocks.has(pos, this.nowFn()),
          markUnreachableFn: (pos) => this._unreachableBlocks.mark(pos, { nowMs: this.nowFn() }),
        });
      });
      this._refreshFromBot();
      this._restoreActivityAfterGoal(outcome);
      if (this.connected) this._emitSnapshot();
      if (outcome?.interrupted) {
        return this._buildInterruptedGoalResponse(outcome, "箱子交互");
      }
      if (outcome?.timedOut || outcome?.aborted) {
        return {
          ok: false,
          accepted: true,
          bridge_ready: true,
          paused: false,
          reason: outcome.timedOut ? "mc_goal_timeout" : "mc_goal_cancelled",
          summary: outcome.timedOut ? "箱子交互超时" : "箱子交互已取消",
          snapshot: this.getSnapshot(),
        };
      }
      return {
        ok: Boolean(outcome?.ok),
        accepted: true,
        bridge_ready: true,
        paused: false,
        ...outcome,
        snapshot: this.getSnapshot(),
      };
    }

    if (actionType === "place") {
      const parsed = parsePlaceParams(params);
      if (parsed.error) {
        return {
          ok: false,
          accepted: false,
          bridge_ready: true,
          paused: false,
          reason: parsed.error,
          summary: `放置参数无效:${parsed.error}`,
          snapshot: this.getSnapshot(),
        };
      }
      this.activity = `放置:${parsed.itemName}`;
      this._emitSnapshot();
      const outcome = await this._runBoundedGoal(actionType, timeoutMs, async (signal) => {
        return await executePlaceAction(bot, params, { signal });
      });
      this._refreshFromBot();
      this._restoreActivityAfterGoal(outcome);
      if (this.connected) this._emitSnapshot();
      if (outcome?.interrupted) {
        return this._buildInterruptedGoalResponse(outcome, "放置");
      }
      if (outcome?.timedOut || outcome?.aborted) {
        return {
          ok: false,
          accepted: true,
          bridge_ready: true,
          paused: false,
          reason: outcome.timedOut ? "mc_goal_timeout" : "mc_goal_cancelled",
          summary: outcome.timedOut ? "放置超时" : "放置已取消",
          snapshot: this.getSnapshot(),
        };
      }
      if (outcome?.ok) {
        this._emitMilestone("mc_goal_completed", "normal", {
          action_type: "place",
          item_name: outcome.item_name,
          placed_pos: outcome.placed_pos,
          summary: outcome.summary,
        });
      }
      return {
        ok: Boolean(outcome?.ok),
        accepted: true,
        bridge_ready: true,
        paused: false,
        ...outcome,
        snapshot: this.getSnapshot(),
      };
    }

    if (actionType === "give") {
      const parsed = parseGiveParams(params);
      if (parsed.error) {
        return {
          ok: false,
          accepted: false,
          bridge_ready: true,
          paused: false,
          reason: parsed.error,
          summary: `递物参数无效:${parsed.error}`,
          snapshot: this.getSnapshot(),
        };
      }
      this.activity = `递物:${parsed.targetPlayer}`;
      this._emitSnapshot();
      const outcome = await this._runBoundedGoal(actionType, timeoutMs, async (signal) => {
        return await executeGiveAction(bot, params, {
          signal,
          gotoGoal: (goal, sig) => this._gotoGoal(goal, sig),
          allowedPlayers: this.config.mcAllowedPlayers,
        });
      });
      this._refreshFromBot();
      this._restoreActivityAfterGoal(outcome);
      if (this.connected) this._emitSnapshot();
      if (outcome?.interrupted) {
        return this._buildInterruptedGoalResponse(outcome, "递物");
      }
      if (outcome?.timedOut || outcome?.aborted) {
        return {
          ok: false,
          accepted: true,
          bridge_ready: true,
          paused: false,
          reason: outcome.timedOut ? "mc_goal_timeout" : "mc_goal_cancelled",
          summary: outcome.timedOut ? "递物超时" : "递物已取消",
          snapshot: this.getSnapshot(),
        };
      }
      if (outcome?.ok) {
        this._emitMilestone("mc_goal_completed", "normal", {
          action_type: "give",
          target_player: outcome.target_player,
          item_name: outcome.item_name,
          given_count: outcome.given_count,
          summary: outcome.summary,
        });
      }
      return {
        ok: Boolean(outcome?.ok),
        accepted: true,
        bridge_ready: true,
        paused: false,
        ...outcome,
        snapshot: this.getSnapshot(),
      };
    }

    if (actionType === "shelter") {
      const parsed = parseShelterParams(params);
      if (parsed.error) {
        return {
          ok: false,
          accepted: false,
          bridge_ready: true,
          paused: false,
          reason: parsed.error,
          summary: `掩体参数无效:${parsed.error}`,
          snapshot: this.getSnapshot(),
        };
      }
      this.activity = parsed.mode === "exit" ? "离开掩体" : "挖建夜间掩体";
      this._emitSnapshot();
      const shelterGotoOpts =
        parsed.mode === "exit"
          ? {
              allowRockEscape: false,
              profileOpts: { thinkTimeout: 1_200, searchRadius: 20 },
            }
          : {
              escalate: false,
              profileOpts: { thinkTimeout: 1_000, searchRadius: 16 },
            };
      const outcome = await this._runBoundedGoal(actionType, timeoutMs, async (signal) => {
        return await executeShelterAction(bot, params, {
          signal,
          shelterState: this._shelterState,
          timeOfDay: this.timeOfDay,
          gotoGoal: (goal, sig) => this._gotoGoal(goal, sig, shelterGotoOpts),
          autoEquip: this.config.mcAutoEquip !== false,
        });
      });
      this._refreshFromBot();
      this.activity = this.paused
        ? "已暂停"
        : this._shelterState.active
          ? "掩体避险"
          : this.connected
            ? "原地待命"
            : "待机";
      if (this.connected) this._emitSnapshot();
      if (outcome?.timedOut || outcome?.aborted) {
        return {
          ok: false,
          accepted: true,
          bridge_ready: true,
          paused: false,
          reason: outcome.timedOut ? "mc_goal_timeout" : "mc_goal_cancelled",
          summary: outcome.timedOut ? "掩体操作超时" : "掩体操作已取消",
          snapshot: this.getSnapshot(),
        };
      }
      return {
        ok: Boolean(outcome?.ok),
        accepted: true,
        bridge_ready: true,
        paused: false,
        ...outcome,
        snapshot: this.getSnapshot(),
      };
    }

    if (actionType === "drop_junk") {
      const parsed = parseDropJunkParams(params);
      if (parsed.error) {
        const snap = this.getSnapshot();
        return {
          ok: false,
          accepted: false,
          bridge_ready: true,
          paused: false,
          reason: parsed.error,
          tossed_count: 0,
          tossed_items: [],
          free_slots: snap.free_slots,
          summary: "清理杂物参数无效",
          snapshot: snap,
        };
      }
      this.activity = "清理背包杂物";
      this._emitSnapshot();
      const dropTimeoutMs = Math.min(12_000, timeoutMs);
      const outcome = await this._runBoundedGoal(actionType, dropTimeoutMs, async (signal) => {
        const cramped = isCrampedEnclosedSpace(bot, {
          inShelter: Boolean(this._shelterState.active),
        });
        return await executeDropJunkAction(bot, params, {
          signal,
          inShelter: Boolean(this._shelterState.active),
          isCramped: cramped,
          tossDelayMs: this.dropJunkTossDelayMs,
        });
      });
      this._refreshFromBot();
      this._restoreActivityAfterGoal(outcome);
      const snap = this.getSnapshot();
      if (this.connected) this._emitSnapshot();
      if (outcome?.interrupted) {
        return this._buildInterruptedGoalResponse(outcome, "清理杂物", {
          tossed_count: outcome?.tossed_count ?? 0,
          tossed_items: Array.isArray(outcome?.tossed_items) ? outcome.tossed_items : [],
          free_slots: snap.free_slots,
        });
      }
      if (outcome?.timedOut || outcome?.aborted) {
        return {
          ok: false,
          accepted: true,
          bridge_ready: true,
          paused: false,
          reason: outcome.timedOut ? "mc_goal_timeout" : "mc_goal_cancelled",
          tossed_count: outcome?.tossed_count ?? 0,
          tossed_items: Array.isArray(outcome?.tossed_items) ? outcome.tossed_items : [],
          free_slots: snap.free_slots,
          summary: outcome.timedOut ? "清理杂物超时" : "清理杂物已取消",
          snapshot: snap,
        };
      }
      if (outcome?.ok) {
        this._lastAutoDropJunkAtMs = this.nowFn();
        this._emitMilestone("mc_goal_completed", "normal", {
          action_type: "drop_junk",
          tossed_count: outcome.tossed_count,
          tossed_items: outcome.tossed_items,
          free_slots: snap.free_slots,
          summary: outcome.summary,
        });
      }
      return {
        ok: Boolean(outcome?.ok),
        accepted: outcome?.accepted ?? true,
        bridge_ready: true,
        paused: false,
        ...(outcome?.reason ? { reason: outcome.reason } : {}),
        tossed_count: outcome?.tossed_count ?? 0,
        tossed_items: Array.isArray(outcome?.tossed_items) ? outcome.tossed_items : [],
        free_slots: snap.free_slots,
        summary: outcome?.summary || "背包里没有可安全清理的多余杂物",
        snapshot: snap,
      };
    }

    throw new ProtocolError("unsupported_mc_action");
  }
}
