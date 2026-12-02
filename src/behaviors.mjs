import { randomUUID } from "node:crypto";
import mineflayer from "mineflayer";
import { ALLOWED_GOAL_ACTIONS, ChatRingBuffer } from "./protocol.mjs";
import {
  AUTO_DROP_JUNK_COOLDOWN_MS,
  UNREACHABLE_BLOCK_TTL_MS,
  UnreachableBlockBlacklist,
  createAutoTorchState,
  createEmptyEquipment,
  createHazardState,
  createWaterFloatState,
} from "./survival.mjs";
import { applySafeMovements, createShelterState } from "./world_actions.mjs";
import { HOSTILE_MOBS, createCombatState } from "./combat.mjs";
import {
  NEARBY_RESOURCE_BLOCKS,
  RARE_BLOCKS,
  buildSnapshot,
  buildStatusData,
  checkColumnDryness,
  collectNearbyEntities,
  collectNearbyPlayers,
  collectNearbyResources,
  collectReflexModes,
  computeSkyTelemetry,
  computeTimeOfDay,
  findDryLandCandidates,
  findNearestDryLand,
  isBotInWater,
  refreshFromBot,
  resolveGuardTargetName,
  scanRareBlocks,
  scanSigns,
} from "./perception.mjs";
import {
  checkActiveGoalThreatInterrupt,
  computeFleeTarget,
  findEvadeThreats,
  findGuardedPlayer,
  findNearestAllowedPlayer,
  findNearestHostile,
  handleDamageInterrupt,
  interruptActiveGoalForSurvival,
  isDefenseActivityActive,
  lookAtEntity,
  runImmediateSurvivalDefense,
  runSurvivalDefenseStep,
} from "./defense.mjs";
import {
  clearCombatMicroTimer,
  handleCompanionChat,
  runCompanionTick,
  runSurvivalTick,
  scheduleCombatMicroTick,
  startCompanionLoop,
  startSnapshotTimer,
  startSurvivalLoop,
  stopCompanionLoop,
  stopSnapshotTimer,
  stopSurvivalLoop,
  triggerUrgentEat,
  tryCompanionChat,
} from "./reflex_loop.mjs";
import {
  cancelWakePoll,
  clearReconnectTimer,
  connectBot,
  pauseRuntime,
  recordOwnPlacedPos,
  resumeRuntime,
  teardownBot,
} from "./lifecycle.mjs";
import {
  buildInterruptedGoalResponse,
  gotoGoal,
  restoreActivityAfterGoal,
  runBoundedGoal,
  sleepAbortable,
  stopBackgroundMotion,
  tryNaturalUnstick,
} from "./goal_runner.mjs";
import { collectNearbyDrops, gatherBlocksInternal } from "./gathering.mjs";
import { dispatchGoal, handleRpc } from "./action_dispatch.mjs";

export { ALLOWED_GOAL_ACTIONS, HOSTILE_MOBS, NEARBY_RESOURCE_BLOCKS, RARE_BLOCKS };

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
      typeof huntAttackCooldownMs === "number" &&
      Number.isFinite(huntAttackCooldownMs) &&
      huntAttackCooldownMs > 0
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
      typeof config.mcSoloMaxMinutes === "number" && Number.isFinite(config.mcSoloMaxMinutes)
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
    this.wearingGoldArmor = false;
    this.hasWaterBucket = false;
    this.inWater = false;
    this.inShelter = false;
    this.skyExposed = null;
    this.skyLight = null;
    this.combatMode = config.mcCombatMode === "guard" ? "guard" : "evade";
    this.guardTarget = "";
    this.timeOfDay = "";
    this.nearbyResources = [];
    this.activity = "待机";
    this.activeTask = "";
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
    this._navEpoch = 0;
    this._lastGoalThreatCheckMs = 0;
    this._prevHealth = null;
    this._lastChatAtMs = -Infinity;
    this._milestoneCooldowns = new Map();
    this._waterFloatState = createWaterFloatState();
    this._shelterState = createShelterState();
    this._unreachableBlocks = new UnreachableBlockBlacklist({ ttlMs: unreachableBlockTtlMs });
    this._ownPlacedPositions = new Set();
    this._caveEntryPos = null;
    this._lastSurfacePos = null;
    this._lastDeathPos = null;
    this._lastDeathDimension = "";
    this._lastDeathAt = null;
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
      typeof playerRejoinSpottedMinAwayMs === "number" &&
      Number.isFinite(playerRejoinSpottedMinAwayMs)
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
    this._lastLowFoodSafeCount = null;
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

  getSnapshot() { return buildSnapshot(this); }
  getStatusData() { return buildStatusData(this); }
  connectBot() { connectBot(this); }
  async pause() { return pauseRuntime(this); }
  async resume() { return resumeRuntime(this); }
  async handleRpc(action, params) { return handleRpc(this, action, params); }
  async dispatchGoal(params) { return dispatchGoal(this, params); }

  _touch() { this.updatedAt = this.nowFn() / 1000; }
  _emitSnapshot() { this._touch(); this.onEvent("mc.snapshot", this.getSnapshot()); }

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

  _cancelActiveGoal() {
    this._activeGoalMeta = null;
    if (this._activeGoalCancel) {
      const fn = this._activeGoalCancel;
      this._activeGoalCancel = null;
      fn();
    }
  }

  _ensurePathfinder(bot, opts = {}) { applySafeMovements(bot, opts); }
  _recordOwnPlacedPos(coords) { recordOwnPlacedPos(this, coords); }
  _resolveGuardTargetName() { return resolveGuardTargetName(this); }
  _collectReflexModes() { return collectReflexModes(this); }
  _refreshFromBot() { refreshFromBot(this); }
  _computeSkyTelemetry(bot) { return computeSkyTelemetry(this, bot); }
  _isBotInWater(bot) { return isBotInWater(this, bot); }
  _checkColumnDryness(bot, tx, tz, refY) { return checkColumnDryness(bot, tx, tz, refY); }
  _findDryLandCandidates(bot, maxR, maxC) { return findDryLandCandidates(bot, maxR, maxC); }
  _findNearestDryLand(bot, maxR) { return findNearestDryLand(bot, maxR); }
  _collectNearbyPlayers() { return collectNearbyPlayers(this); }
  _collectNearbyEntities(bot) { return collectNearbyEntities(this, bot); }
  _computeTimeOfDay(bot) { return computeTimeOfDay(this, bot); }
  _collectNearbyResources(bot, maxDist) { return collectNearbyResources(this, bot, maxDist); }
  _scanRareBlocks(bot, maxDist) { return scanRareBlocks(this, bot, maxDist); }
  _scanSigns(bot, maxDist) { return scanSigns(this, bot, maxDist); }

  _startSnapshotTimer() { startSnapshotTimer(this); }
  _stopSnapshotTimer() { stopSnapshotTimer(this); }
  _startSurvivalLoop() { startSurvivalLoop(this); }
  _stopSurvivalLoop() { stopSurvivalLoop(this); }
  async _survivalTick() { return runSurvivalTick(this); }
  _triggerUrgentEat() { triggerUrgentEat(this); }
  _clearCombatMicroTimer() { clearCombatMicroTimer(this); }
  _scheduleCombatMicroTick(cd) { scheduleCombatMicroTick(this, cd); }
  _startCompanionLoop() { startCompanionLoop(this); }
  _stopCompanionLoop() { stopCompanionLoop(this); }
  async _companionTick() { return runCompanionTick(this); }
  _tryCompanionChat(msg) { return tryCompanionChat(this, msg); }
  _handleCompanionChat(user, msg) { handleCompanionChat(this, user, msg); }

  _lookAtEntity(bot, entity) { lookAtEntity(this, bot, entity); }
  _findNearestAllowedPlayer(bot) { return findNearestAllowedPlayer(this, bot); }
  _findGuardedPlayer(bot) { return findGuardedPlayer(this, bot); }
  _findNearestHostile(bot, maxDist, nowMs) { return findNearestHostile(this, bot, maxDist, nowMs); }
  _findEvadeThreats(bot, nowMs) { return findEvadeThreats(this, bot, nowMs); }
  _computeFleeTarget(origin, threatInfo, allowed, angleDeg, bot) {
    return computeFleeTarget(this, origin, threatInfo, allowed, angleDeg, bot);
  }
  _isDefenseActivityActive() { return isDefenseActivityActive(this); }
  _interruptActiveGoalForSurvival(reason, opts) { return interruptActiveGoalForSurvival(this, reason, opts); }
  async _runImmediateSurvivalDefense(nowMs) { return runImmediateSurvivalDefense(this, nowMs); }
  _checkActiveGoalThreatInterrupt(bot, nowMs, opts) { return checkActiveGoalThreatInterrupt(this, bot, nowMs, opts); }
  _handleDamageInterrupt(bot, opts) { return handleDamageInterrupt(this, bot, opts); }
  async _runSurvivalDefenseStep(bot, nowMs) { return runSurvivalDefenseStep(this, bot, nowMs); }

  _clearReconnectTimer() { clearReconnectTimer(this); }
  _cancelWakePoll() { cancelWakePoll(this); }
  _teardownBot(intentional) { teardownBot(this, intentional); }
  _sleepAbortable(ms, signal, opts) { return sleepAbortable(ms, signal, opts); }
  _stopBackgroundMotion(bot, opts) { stopBackgroundMotion(this, bot, opts); }
  _restoreActivityAfterGoal(outcome) { restoreActivityAfterGoal(this, outcome); }
  _buildInterruptedGoalResponse(outcome, label, extra) {
    return buildInterruptedGoalResponse(this, outcome, label, extra);
  }
  async _runBoundedGoal(actionType, timeoutMs, fn) { return runBoundedGoal(this, actionType, timeoutMs, fn); }
  async _tryNaturalUnstick(bot, signal) { return tryNaturalUnstick(this, bot, signal); }
  async _gotoGoal(goal, signal, navOpts) { return gotoGoal(this, goal, signal, navOpts); }
  async _collectNearbyDrops(bot, coords, signal, opts) { return collectNearbyDrops(this, bot, coords, signal, opts); }
  async _gatherBlocksInternal(bot, opts) { return gatherBlocksInternal(this, bot, opts); }
}
