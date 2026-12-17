import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import vec3 from "vec3";
import { WebSocket } from "ws";
import {
  CREEPER_SAFE_DISTANCE,
  HOSTILE_MOBS,
  SHIELD_APPROACH_BLOCK_MS,
  SHIELD_APPROACH_CYCLE_MS,
  avertGazeFromNeutralEnderman,
  classifyCombatEntity,
  computeRetreatTarget,
  createCombatState,
  executeAttackAction,
  findCriticalGoalInterruptThreat,
  findRangedWeaponAndAmmo,
  isBotLookingAtNeutralEnderman,
  isCreeperFusing,
  isDrownedHighThreat,
  isDrownedHoldingTrident,
  isEndermanProvoked,
  isLookTargetNearNeutralEnderman,
  isRangedHostileEntity,
  isRangedShieldEntity,
  isWearingGoldArmor,
  markZombifiedPiglinAggro,
  observeEndermanBehavior,
  performRangedAttack,
  recordBotHurtEndermanAggro,
  runGuardCombatStep,
  updateEvadeShieldDefense,
} from "../src/combat.mjs";
import { createMcBridgeServer } from "../src/index.mjs";

const VALID_TOKEN = "g".repeat(40);

function createCombatMockBot({
  pos = vec3(0, 64, 0),
  health = 20,
  food = 20,
  items = [],
  heldItem = null,
  offHand = null,
  entities = {},
  players = {},
} = {}) {
  const bot = new EventEmitter();
  bot.username = "HakimiBot";
  bot.game = { dimension: "overworld" };
  bot.health = health;
  bot.food = food;
  bot.entity = { position: pos.clone() };
  bot.entities = entities;
  bot.players = players;
  bot.heldItem = heldItem;
  bot.attackCalls = [];
  bot.activateCalls = [];
  bot.deactivateCalls = 0;
  bot.movementsLog = [];
  bot.setGoals = [];
  bot.chatCalls = [];
  bot.consumeCalls = [];

  const slots = new Array(46).fill(null);
  if (offHand) slots[45] = offHand;
  items.forEach((it, idx) => {
    if (9 + idx < 45) slots[9 + idx] = it;
  });

  bot.inventory = {
    inventoryStart: 9,
    inventoryEnd: 45,
    hotbarStart: 36,
    slots,
    items: () => slots.slice(9, 45).filter(Boolean),
    emptySlotCount: () => slots.slice(9, 45).filter((x) => !x).length,
  };

  bot.equip = async (item, dest) => {
    if (dest === "hand") bot.heldItem = item;
    else if (dest === "off-hand") slots[45] = item;
  };
  bot.attack = (ent) => {
    bot.attackCalls.push(ent.name || ent.username || ent.type);
  };
  bot.activateItem = (offhand) => {
    bot.activateCalls.push(Boolean(offhand));
  };
  bot.deactivateItem = () => {
    bot.deactivateCalls += 1;
  };
  bot.consume = async () => {
    bot.consumeCalls.push(bot.heldItem?.name || "");
    bot.food = Math.min(20, (bot.food ?? 0) + 6);
  };
  bot.lookAt = async () => {};
  bot.swingArm = () => {};
  bot.chat = (m) => bot.chatCalls.push(m);
  bot.pathfinder = {
    setMovements: (m) => bot.movementsLog.push(m),
    setGoal: (g, dyn) => bot.setGoals.push({ goal: g, dynamic: dyn }),
    stop: () => {},
    goto: async () => {},
  };
  bot.quit = () => bot.emit("end", "quit");
  bot.end = () => bot.emit("end", "end");
  return bot;
}

test("classifyCombatEntity enforces zero PvP, neutral/pet protection, creeper standoff, and high-danger/enderman rules", () => {
  const bot = createCombatMockBot();
  assert.equal(
    classifyCombatEntity({ type: "player", username: "Enemy", name: "zombie", position: vec3(1, 64, 0) }, bot),
    "protected",
  );
  assert.equal(classifyCombatEntity({ name: "iron_golem", position: vec3(1, 64, 0) }, bot), "protected");
  assert.equal(classifyCombatEntity({ name: "villager", position: vec3(1, 64, 0) }, bot), "protected");
  assert.equal(classifyCombatEntity({ name: "wolf", tamed: true, owner: "Boiser", position: vec3(1, 64, 0) }, bot), "protected");
  assert.equal(classifyCombatEntity({ name: "cat", position: vec3(1, 64, 0) }, bot), "protected");
  assert.equal(classifyCombatEntity({ name: "zombie", tamed: true, position: vec3(1, 64, 0) }, bot), "protected");

  assert.equal(classifyCombatEntity({ name: "creeper", position: vec3(2, 64, 0) }, bot), "creeper");
  assert.equal(classifyCombatEntity({ name: "warden", position: vec3(2, 64, 0) }, bot), "avoid");
  assert.equal(classifyCombatEntity({ name: "ravager", position: vec3(2, 64, 0) }, bot), "avoid");
  assert.equal(classifyCombatEntity({ name: "piglin_brute", position: vec3(2, 64, 0) }, bot), "avoid");
  assert.equal(classifyCombatEntity({ name: "enderman", position: vec3(2, 64, 0) }, bot), "avoid");
  assert.equal(
    classifyCombatEntity({ name: "enderman", isScreaming: true, position: vec3(2, 64, 0) }, bot),
    "engageable",
  );
  assert.equal(classifyCombatEntity({ name: "zombie", position: vec3(2, 64, 0) }, bot), "engageable");
  assert.equal(classifyCombatEntity({ name: "skeleton", position: vec3(2, 64, 0) }, bot), "engageable");
});

test("guard combat NEVER attacks players, iron_golems, villagers, tamed pets, or unprovoked endermen", async () => {
  const bot = createCombatMockBot({
    items: [{ name: "iron_sword", count: 1 }],
    entities: {
      p1: { type: "player", username: "Stranger", position: vec3(1.5, 64, 0) },
      ig: { name: "iron_golem", position: vec3(1.5, 64, 0) },
      v1: { name: "villager", position: vec3(1.5, 64, 0) },
      w1: { name: "wolf", tamed: true, owner: "Boiser", position: vec3(1.5, 64, 0) },
      e1: { name: "enderman", position: vec3(2, 64, 0) },
    },
  });
  const state = createCombatState();
  const res = await runGuardCombatStep({
    bot,
    combatState: state,
    health: 20,
    food: 20,
    nowMs: 10_000,
  });
  assert.equal(res.handled, false);
  assert.equal(bot.attackCalls.length, 0);
});

test("guard combat enforces leash radii (<=10 guard, <=7 self-defense, <=14 max leash) and canDig=false", async () => {
  const player = { username: "Boiser", entity: { position: vec3(0, 64, 0) } };

  // 1. Solo self-defense: 8 blocks ignored, 6.5 blocks engaged with canDig=false
  const soloFar = createCombatMockBot({
    pos: vec3(0, 64, 0),
    entities: { z1: { id: 1, name: "zombie", position: vec3(8, 64, 0) } },
  });
  const r1 = await runGuardCombatStep({
    bot: soloFar,
    combatState: createCombatState(),
    guardedPlayer: null,
    health: 20,
    food: 20,
    nowMs: 10_000,
  });
  assert.equal(r1.handled, false);

  const soloNear = createCombatMockBot({
    pos: vec3(0, 64, 0),
    entities: { z1: { id: 1, name: "zombie", position: vec3(6.5, 64, 0) } },
  });
  const r2 = await runGuardCombatStep({
    bot: soloNear,
    combatState: createCombatState(),
    guardedPlayer: null,
    health: 20,
    food: 20,
    nowMs: 10_000,
  });
  assert.equal(r2.action, "approach_hostile");
  assert.ok(soloNear.movementsLog.length >= 1);
  assert.ok(soloNear.movementsLog.every((m) => m.canDig === false));

  // 2. Guard player: zombie at 9.5 blocks from player (9.5 from bot too -> >7 self-defense but <=10 guard!) -> engages!
  const guardHit = createCombatMockBot({
    pos: vec3(0, 64, 0),
    entities: { z1: { id: 1, name: "zombie", position: vec3(9.5, 64, 0) } },
  });
  const r3 = await runGuardCombatStep({
    bot: guardHit,
    combatState: createCombatState(),
    guardedPlayer: player,
    health: 20,
    food: 20,
    nowMs: 10_000,
  });
  assert.equal(r3.action, "approach_hostile");
  assert.ok(guardHit.movementsLog.every((m) => m.canDig === false));

  // 3. Mob > 14 blocks from guarded player (even if within 7 of bot) -> NEVER chased; if bot > 14 from player -> returns to player!
  const leashBot = createCombatMockBot({
    pos: vec3(15, 64, 0),
    entities: { z1: { id: 1, name: "zombie", position: vec3(16, 64, 0) } },
  });
  const r4 = await runGuardCombatStep({
    bot: leashBot,
    combatState: createCombatState(),
    guardedPlayer: player,
    health: 20,
    food: 20,
    nowMs: 10_000,
  });
  assert.equal(r4.action, "leash_return");
  assert.equal(leashBot.attackCalls.length, 0);
  assert.ok(leashBot.movementsLog.every((m) => m.canDig === false));
});

test("guard combat enforces 1.9+ attack speed (625ms sword / 1000ms axe) and raises shield against skeletons", async () => {
  // Sword 625ms cadence
  const swordBot = createCombatMockBot({
    items: [{ name: "iron_sword", count: 1 }, { name: "wooden_sword", count: 1 }],
    entities: { z1: { id: 1, name: "zombie", position: vec3(2, 64, 0) } },
  });
  const stSword = createCombatState();
  const s1 = await runGuardCombatStep({ bot: swordBot, combatState: stSword, health: 20, food: 20, nowMs: 1000 });
  assert.equal(s1.attacked, true);
  assert.equal(swordBot.heldItem?.name, "iron_sword");

  const s2 = await runGuardCombatStep({ bot: swordBot, combatState: stSword, health: 20, food: 20, nowMs: 1500 });
  assert.equal(s2.attacked, false);
  assert.equal(swordBot.attackCalls.length, 1);

  const s3 = await runGuardCombatStep({ bot: swordBot, combatState: stSword, health: 20, food: 20, nowMs: 1625 });
  assert.equal(s3.attacked, true);
  assert.equal(swordBot.attackCalls.length, 2);

  // Axe 1000ms cadence
  const axeBot = createCombatMockBot({
    items: [{ name: "diamond_axe", count: 1 }],
    entities: { z1: { id: 1, name: "zombie", position: vec3(2, 64, 0) } },
  });
  const stAxe = createCombatState();
  await runGuardCombatStep({ bot: axeBot, combatState: stAxe, health: 20, food: 20, nowMs: 2000 });
  assert.equal(axeBot.attackCalls.length, 1);
  await runGuardCombatStep({ bot: axeBot, combatState: stAxe, health: 20, food: 20, nowMs: 2800 });
  assert.equal(axeBot.attackCalls.length, 1);
  await runGuardCombatStep({ bot: axeBot, combatState: stAxe, health: 20, food: 20, nowMs: 3000 });
  assert.equal(axeBot.attackCalls.length, 2);

  // Skeleton with off-hand shield: raises shield while approaching, lowers before melee attack
  const skBot = createCombatMockBot({
    items: [{ name: "iron_sword", count: 1 }],
    offHand: { name: "shield", count: 1 },
    entities: { sk1: { id: 2, name: "skeleton", position: vec3(6, 64, 0) } },
  });
  const stSk = createCombatState();
  const ap = await runGuardCombatStep({ bot: skBot, combatState: stSk, health: 20, food: 20, nowMs: 5000 });
  assert.equal(ap.action, "approach_hostile");
  assert.equal(stSk.shieldRaised, true);
  assert.deepEqual(skBot.activateCalls, [true]);

  // Move skeleton into melee reach -> lowers shield and attacks!
  skBot.entities.sk1.position = vec3(2, 64, 0);
  const hit = await runGuardCombatStep({ bot: skBot, combatState: stSk, health: 20, food: 20, nowMs: 5700 });
  assert.equal(hit.attacked, true);
  assert.equal(stSk.shieldRaised, false);
  assert.equal(skBot.deactivateCalls, 1);
  assert.deepEqual(skBot.attackCalls, ["skeleton"]);
});

test("creeper standoff (>6 blocks, NEVER melee) and high-danger mob avoidance (warden/ravager/piglin_brute)", async () => {
  const creeperAlerts = [];
  const bot = createCombatMockBot({
    items: [{ name: "netherite_sword", count: 1 }],
    entities: {
      c1: { id: 10, name: "creeper", position: vec3(4, 64, 0) },
      z1: { id: 11, name: "zombie", position: vec3(2, 64, 0) },
    },
  });
  const st = createCombatState();
  const res = await runGuardCombatStep({
    bot,
    combatState: st,
    health: 20,
    food: 20,
    nowMs: 1000,
    onCreeperAlert: (c) => creeperAlerts.push(c),
  });
  assert.equal(res.action, "creeper_standoff");
  assert.equal(bot.attackCalls.length, 0);
  assert.equal(creeperAlerts.length, 1);
  assert.ok(bot.movementsLog.every((m) => m.canDig === false));
  // Retreat goal should point away from creeper (negative X direction > 6 blocks away)
  assert.ok(bot.setGoals[0].goal.x < -5);

  for (const dangerous of ["warden", "ravager", "piglin_brute"]) {
    const dBot = createCombatMockBot({
      items: [{ name: "netherite_sword", count: 1 }],
      entities: { d1: { id: 20, name: dangerous, position: vec3(5, 64, 0) } },
    });
    const dRes = await runGuardCombatStep({
      bot: dBot,
      combatState: createCombatState(),
      health: 20,
      food: 20,
      nowMs: 2000,
    });
    assert.equal(dRes.action, "avoid_danger");
    assert.equal(dBot.attackCalls.length, 0);
    assert.ok(dBot.movementsLog.every((m) => m.canDig === false));
  }
});

test("low-health retreat & heal hysteresis: health <= 7 retreats & triggers eat, stays retreating at 10, resumes at >= 12", async () => {
  let healEatCalls = 0;
  let retreatAlerts = 0;
  const bot = createCombatMockBot({
    items: [{ name: "iron_sword", count: 1 }],
    entities: { z1: { id: 1, name: "zombie", position: vec3(2, 64, 0) } },
  });
  const st = createCombatState();

  // HP = 7 -> retreat + heal eat, NO attack
  const r1 = await runGuardCombatStep({
    bot,
    combatState: st,
    health: 7,
    food: 14,
    nowMs: 1000,
    onNeedHealEat: () => {
      healEatCalls += 1;
    },
    onRetreatAlert: () => {
      retreatAlerts += 1;
    },
  });
  assert.equal(r1.action, "retreat_heal");
  assert.equal(st.retreating, true);
  assert.equal(bot.attackCalls.length, 0);
  assert.equal(healEatCalls, 1);
  assert.equal(retreatAlerts, 1);
  assert.ok(bot.movementsLog.every((m) => m.canDig === false));

  // HP = 10 -> hysteresis keeps retreating!
  const r2 = await runGuardCombatStep({
    bot,
    combatState: st,
    health: 10,
    food: 16,
    nowMs: 2000,
    onNeedHealEat: () => {
      healEatCalls += 1;
    },
  });
  assert.equal(r2.action, "retreat_heal");
  assert.equal(st.retreating, true);
  assert.equal(bot.attackCalls.length, 0);
  assert.equal(healEatCalls, 2);

  // HP = 12 -> exits retreat and resumes fighting!
  const r3 = await runGuardCombatStep({
    bot,
    combatState: st,
    health: 12,
    food: 18,
    nowMs: 3000,
  });
  assert.equal(st.retreating, false);
  assert.equal(r3.attacked, true);
  assert.deepEqual(bot.attackCalls, ["zombie"]);
});

test("WS integration: guard/evade RPC & whitelisted chat toggle mode, enforce allowlist, and emit mc_creeper_alert", async () => {
  let lastBot = null;
  let fakeNowMs = 1_700_000_000_000;

  const server = createMcBridgeServer({
    env: {
      MC_BRIDGE_HOST: "127.0.0.1",
      MC_BRIDGE_PORT: "0",
      MC_BRIDGE_TOKEN: VALID_TOKEN,
      MC_ENABLED: "true",
      MC_HOST: "mock.mc.internal",
      MC_AUTO_CONNECT: "true",
      MC_ALLOW_CHAT: "true",
      MC_ALLOWED_PLAYERS: "Boiser",
      MC_COMPANION_MODE: "true",
      MC_COMBAT_MODE: "evade",
    },
    createBotFn: () => {
      const bot = createCombatMockBot({
        pos: vec3(0, 64, 0),
        items: [{ name: "iron_sword", count: 1 }],
        players: {
          Boiser: { username: "Boiser", entity: { position: vec3(2, 64, 0) } },
        },
      });
      lastBot = bot;
      queueMicrotask(() => bot.emit("spawn"));
      return bot;
    },
    snapshotIntervalMs: 5000,
    companionTickMs: 30,
    survivalTickMs: 5000,
    milestoneCooldownMs: 0,
    chatCooldownMs: 0,
    companionReplyCooldownMs: 0,
    hostileAlertCooldownMs: 0,
    nowFn: () => fakeNowMs,
  });

  const addr = await server.start();
  const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws`, {
    headers: { Authorization: `Bearer ${VALID_TOKEN}` },
  });
  const queue = [];
  const waiters = [];
  ws.on("message", (raw) => {
    const msg = JSON.parse(raw.toString("utf8"));
    const idx = waiters.findIndex((w) => !w.pred || w.pred(msg));
    if (idx !== -1) {
      const w = waiters.splice(idx, 1)[0];
      clearTimeout(w.t);
      w.res(msg);
      return;
    }
    queue.push(msg);
  });
  const next = (pred) => {
    const idx = queue.findIndex((m) => !pred || pred(m));
    if (idx !== -1) return Promise.resolve(queue.splice(idx, 1)[0]);
    return new Promise((res, rej) => {
      const w = { pred, res, t: setTimeout(() => rej(new Error("timeout")), 3000) };
      waiters.push(w);
    });
  };
  const rpc = (id, action, params) => {
    ws.send(JSON.stringify({ type: "rpc_request", id, action, params }));
    return next((m) => m.type === "rpc_response" && m.id === id);
  };
  await new Promise((r) => ws.once("open", r));

  try {
    await next((m) => m.event === "mc.hello");
    await next((m) => m.event === "mc.snapshot" && m.payload.connected === true);

    // Reject non-whitelisted guard target
    const denied = await rpc("g-deny", "mc.dispatch_goal", {
      action_type: "guard",
      target_player: "Stranger",
    });
    assert.equal(denied.data.ok, false);
    assert.equal(denied.data.reason, "player_not_allowed");

    // Switch to guard via RPC
    const guardRes = await rpc("g-ok", "mc.dispatch_goal", {
      action_type: "guard",
      target_player: "Boiser",
    });
    assert.equal(guardRes.data.ok, true);
    assert.equal(guardRes.data.combat_mode, "guard");
    assert.equal(guardRes.data.guard_target, "Boiser");
    assert.equal(guardRes.data.snapshot.combat_mode, "guard");
    assert.equal(guardRes.data.snapshot.guard_target, "Boiser");

    // Spawn creeper at 4 blocks -> emits mc_creeper_alert and NEVER attacks creeper
    lastBot.entities = { c1: { id: 99, name: "creeper", position: vec3(4, 64, 0) } };
    const creeperEvt = await next(
      (m) => m.event === "mc.milestone" && m.payload.event_type === "mc_creeper_alert",
    );
    assert.equal(creeperEvt.payload.importance, "high");
    assert.equal(creeperEvt.payload.payload.action, "retreat_standoff");
    assert.equal(creeperEvt.payload.payload.combat_mode, "guard");
    assert.equal(lastBot.attackCalls.length, 0);

    // Clear creeper and switch to evade via RPC
    lastBot.entities = {};
    const evadeRes = await rpc("e-ok", "mc.dispatch_goal", { action_type: "evade" });
    assert.equal(evadeRes.data.ok, true);
    assert.equal(evadeRes.data.combat_mode, "evade");
    assert.equal(evadeRes.data.guard_target, "");
    assert.equal(evadeRes.data.snapshot.combat_mode, "evade");
    assert.equal(evadeRes.data.snapshot.guard_target, "");

    // Whitelisted chat toggles guard / evade; stranger ignored
    lastBot.emit("chat", "Stranger", "护卫");
    assert.equal(server.runtime.combatMode, "evade");

    lastBot.emit("chat", "Boiser", "保护我");
    assert.equal(server.runtime.combatMode, "guard");
    assert.equal(server.runtime.guardTarget, "Boiser");

    // Negation command "别打怪" must switch to evade (NOT match "打怪" as guard!)
    lastBot.emit("chat", "Boiser", "别打怪");
    assert.equal(server.runtime.combatMode, "evade");
    assert.equal(server.runtime.guardTarget, "");

    // In evade mode: zombie at 3 blocks (-X) + creeper at 5 blocks (+X) must prioritize creeper standoff
    // (retreat in -X away from creeper) and still emit mc_creeper_alert
    lastBot.setGoals.length = 0;
    lastBot.entities = {
      z1: { id: 101, name: "zombie", position: vec3(-3, 64, 0) },
      c2: { id: 102, name: "creeper", position: vec3(5, 64, 0) },
    };
    const evadeCreeperEvt = await next(
      (m) =>
        m.event === "mc.milestone" &&
        m.payload.event_type === "mc_creeper_alert" &&
        m.payload.payload.combat_mode === "evade",
    );
    assert.equal(evadeCreeperEvt.payload.importance, "high");
    assert.equal(evadeCreeperEvt.payload.payload.action, "retreat_standoff");
    assert.equal(server.runtime.activity, "远离苦力怕");
    assert.ok(lastBot.setGoals.some((g) => g.goal && g.goal.x < -5));

    ws.close();
  } finally {
    await server.close();
  }
});

test("trident drowned detection across Paper 26.1.2 equipment forms, conservative in-water/close defense, and shield raise", async () => {
  const bot = createCombatMockBot({
    pos: vec3(0, 64, 0),
    items: [{ name: "iron_sword", count: 1 }],
    offHand: { name: "shield", count: 1 },
  });
  bot.registry = {
    itemsByName: { trident: { id: 1234, name: "trident" } },
    items: { 1234: { id: 1234, name: "trident" } },
  };
  bot.blockAt = (p) => {
    const x = Math.floor(p.x);
    const y = Math.floor(p.y);
    if (x >= 10 && y === 64) return { name: "water", boundingBox: "empty" };
    if (y <= 63) return { name: "grass_block", boundingBox: "block" };
    return { name: "air", boundingBox: "empty" };
  };

  // 1. Multiple Mineflayer / Paper 26.1.2 trident representations
  const dHeld = { id: 1, name: "drowned", position: vec3(15, 64, 0), heldItem: { name: "trident" } };
  const dOffEq = { id: 2, name: "drowned", position: vec3(15, 64, 0), equipment: [null, { name: "minecraft:trident" }] };
  const dIdEq = { id: 3, name: "drowned", position: vec3(15, 64, 0), equipment: [{ type: 1234 }] };
  const dMainStr = { id: 4, name: "drowned", position: vec3(15, 64, 0), mainHand: "trident" };
  for (const d of [dHeld, dOffEq, dIdEq, dMainStr]) {
    assert.equal(isDrownedHoldingTrident(d, bot), true);
    assert.equal(isDrownedHighThreat(d, bot, 15), true);
    assert.equal(isRangedHostileEntity(d, bot, 15), true);
    assert.equal(isRangedShieldEntity(d, bot, 15), true);
  }

  // 2. Unarmed drowned IN WATER at 14m -> conservatively treated as ranged shield high threat!
  const dWater = { id: 5, name: "drowned", position: vec3(14, 64, 0) };
  assert.equal(isDrownedHoldingTrident(dWater, bot), false);
  assert.equal(isDrownedHighThreat(dWater, bot, 14), true);
  assert.equal(isRangedHostileEntity(dWater, bot, 14), true);
  assert.equal(isRangedShieldEntity(dWater, bot, 14), true);

  // 3. Close drowned on dry land (<= 12m, unsynced equipment) -> conservatively high threat; far dry unarmed drowned (16m) -> not ranged
  const dCloseDry = { id: 6, name: "drowned", position: vec3(-10, 64, 0) };
  const dFarDry = { id: 7, name: "drowned", position: vec3(-16, 64, 0) };
  assert.equal(isDrownedHighThreat(dCloseDry, bot, 10), true);
  assert.equal(isDrownedHighThreat(dFarDry, bot, 16), false);

  // 4. updateEvadeShieldDefense raises shield against trident drowned at 15m AND even at 4m (never drops shield into melee sprint)
  bot.entities = { 1: dHeld };
  const st = createCombatState();
  const shieldFar = updateEvadeShieldDefense({ bot, combatState: st, nowMs: 1_000 });
  assert.equal(shieldFar.raised, true);
  assert.equal(st.shieldRaised, true);

  dHeld.position = vec3(4, 64, 0);
  const shieldClose = updateEvadeShieldDefense({ bot, combatState: st, nowMs: 1_200 });
  assert.equal(shieldClose.raised, true);
  assert.equal(st.shieldRaised, true);

  // 5. Guard mode raises shield while approaching a trident drowned
  dHeld.position = vec3(6, 64, 0);
  const stGuard = createCombatState();
  const guardRes = await runGuardCombatStep({
    bot,
    combatState: stGuard,
    health: 20,
    food: 20,
    nowMs: 2_000,
  });
  assert.equal(guardRes.action, "approach_hostile");
  assert.equal(stGuard.shieldRaised, true);
});

test("enderman aggro detection combines drifted Paper 26.1.2 metadata, damage-source TTL, and behavioral rush/teleport tracking", async () => {
  // 1. Metadata index drift (index 19 = true, indices 17 & 18 absent/false)
  const driftedMeta = new Array(20).fill(false);
  driftedMeta[19] = true;
  const driftedEnder = { id: 50, name: "enderman", position: vec3(6, 64, 0), metadata: driftedMeta };
  assert.equal(isEndermanProvoked(driftedEnder), true);
  assert.equal(classifyCombatEntity(driftedEnder, createCombatMockBot()), "engageable");

  // 2. Damage-source aggro TTL tracking when metadata has zero flags
  const ender = { id: 51, name: "enderman", position: vec3(5, 64, 0), metadata: [] };
  const bot = createCombatMockBot({
    pos: vec3(0, 64, 0),
    items: [{ name: "iron_sword", count: 1 }],
    entities: { 51: ender },
  });
  const st = createCombatState();
  assert.equal(isEndermanProvoked(ender, st, 10_000), false);
  assert.equal(classifyCombatEntity(ender, bot, st, 10_000), "avoid");

  const marked = recordBotHurtEndermanAggro(bot, st, { nowMs: 10_000 });
  assert.equal(marked, 1);
  assert.equal(isEndermanProvoked(ender, st, 10_500), true);
  assert.equal(classifyCombatEntity(ender, bot, st, 10_500), "engageable");
  assert.equal(findCriticalGoalInterruptThreat(bot, { combatState: st, nowMs: 10_500 })?.name, "enderman");

  // Guard engages tracked aggro enderman!
  const guardStep = await runGuardCombatStep({
    bot,
    combatState: st,
    health: 20,
    food: 20,
    nowMs: 10_500,
  });
  assert.equal(guardStep.action, "approach_hostile");
  assert.equal(guardStep.target?.name, "enderman");

  // After TTL expires (45s), returns to neutral
  assert.equal(isEndermanProvoked(ender, st, 60_000), false);

  // 3. Passive enderman at 11m is NOT falsely marked when a zombie at 2m hits the bot
  const st2 = createCombatState();
  const passiveBot = createCombatMockBot({
    pos: vec3(0, 64, 0),
    entities: {
      52: { id: 52, name: "enderman", position: vec3(11, 64, 0), metadata: [] },
      53: { id: 53, name: "zombie", position: vec3(2, 64, 0) },
    },
  });
  assert.equal(recordBotHurtEndermanAggro(passiveBot, st2, { nowMs: 1_000 }), 0);
  assert.equal(isEndermanProvoked(passiveBot.entities[52], st2, 1_000), false);

  // 4. Behavioral teleport ambush / rapid rush marks enderman aggro with zero metadata
  const st3 = createCombatState();
  const rushEnder = { id: 54, name: "enderman", position: vec3(11, 64, 0), metadata: [] };
  const rushBot = createCombatMockBot({ pos: vec3(0, 64, 0), entities: { 54: rushEnder } });
  observeEndermanBehavior(rushBot, st3, { nowMs: 1_000 });
  assert.equal(isEndermanProvoked(rushEnder, st3, 1_000), false);
  // Teleport / rush from 11m straight to 3m in 500ms
  rushEnder.position = vec3(3, 64, 0);
  observeEndermanBehavior(rushBot, st3, { nowMs: 1_500 });
  assert.equal(isEndermanProvoked(rushEnder, st3, 1_500), true);
});

test("enderman gaze safety blocks staring into neutral enderman eyes and tilts pitch down", () => {
  const st = createCombatState();
  // Neutral enderman standing 10 blocks North (-Z)
  const neutralEnder = { id: 60, name: "enderman", position: vec3(0, 64, -10), metadata: [] };
  const bot = createCombatMockBot({
    pos: vec3(0, 64, 0),
    entities: { 60: neutralEnder },
  });
  const looks = [];
  bot.look = async (yaw, pitch, force) => {
    looks.push({ yaw, pitch, force });
  };

  // Target straight toward the enderman's head is flagged
  assert.equal(
    isLookTargetNearNeutralEnderman(bot, vec3(0, 66.5, -10), { combatState: st }),
    true,
  );
  // Target behind the bot (+Z) is safe
  assert.equal(
    isLookTargetNearNeutralEnderman(bot, vec3(0, 65.6, 10), { combatState: st }),
    false,
  );

  // Bot facing North (yaw=0) slightly up (pitch=0.09) gazes straight into enderman eyes -> averts downward
  bot.entity.yaw = 0;
  bot.entity.pitch = 0.09;
  assert.equal(isBotLookingAtNeutralEnderman(bot, { combatState: st }), true);
  assert.equal(avertGazeFromNeutralEnderman(bot, { combatState: st }), true);
  assert.equal(looks.length, 1);
  assert.equal(looks[0].yaw, 0);
  assert.ok(looks[0].pitch <= -0.4);

  // Once enderman is already provoked, gaze safety no longer suppresses looking at it
  neutralEnder.isScreaming = true;
  assert.equal(isBotLookingAtNeutralEnderman(bot, { combatState: st }), false);
  assert.equal(avertGazeFromNeutralEnderman(bot, { combatState: st }), false);
});

test("Nether/End/Overworld HOSTILE_MOBS coverage + zombified_piglin & piglin neutral-unless-provoked rules", async () => {
  const requiredHostiles = [
    "ghast",
    "wither_skeleton",
    "magma_cube",
    "hoglin",
    "zoglin",
    "piglin",
    "shulker",
    "ender_dragon",
    "wither",
    "silverfish",
    "endermite",
    "guardian",
    "elder_guardian",
    "vex",
    "zombie_villager",
    "creaking",
    "breeze",
    "bogged",
    "piglin_brute",
    "warden",
    "ravager",
    "vindicator",
    "evoker",
    "pillager",
    "witch",
    "phantom",
    "blaze",
    "slime",
  ];
  const bareBot = createCombatMockBot();
  for (const mob of requiredHostiles) {
    assert.equal(HOSTILE_MOBS.has(mob), true, `missing hostile mob: ${mob}`);
    const cls = classifyCombatEntity({ name: mob, position: vec3(4, 64, 0) }, bareBot);
    assert.notEqual(cls, "protected", `${mob} must NOT fall through to protected`);
  }

  // Unprovoked zombified_piglin -> "neutral" (NEVER attacked by guard!)
  const zpUnprovoked = { id: 70, name: "zombified_piglin", position: vec3(2, 64, 0) };
  const st = createCombatState();
  const zpBot = createCombatMockBot({
    items: [{ name: "iron_sword", count: 1 }],
    entities: { 70: zpUnprovoked },
  });
  assert.equal(classifyCombatEntity(zpUnprovoked, zpBot, st, 1000), "neutral");
  const gNeutral = await runGuardCombatStep({
    bot: zpBot,
    combatState: st,
    health: 20,
    food: 20,
    nowMs: 1000,
  });
  assert.equal(gNeutral.handled, false);
  assert.equal(zpBot.attackCalls.length, 0);

  // Provoked zombified_piglin -> high-threat "avoid" (retreat/interrupt, never melee-aggro pack)
  markZombifiedPiglinAggro(st, zpUnprovoked, { nowMs: 2000 });
  assert.equal(classifyCombatEntity(zpUnprovoked, zpBot, st, 2100), "avoid");
  assert.equal(
    findCriticalGoalInterruptThreat(zpBot, { combatState: st, nowMs: 2100 })?.category,
    "avoid",
  );
  const gProvoked = await runGuardCombatStep({
    bot: zpBot,
    combatState: st,
    health: 20,
    food: 20,
    nowMs: 2100,
  });
  assert.equal(gProvoked.action, "avoid_danger");
  assert.equal(zpBot.attackCalls.length, 0);

  // Piglin: hostile when NOT wearing gold armor; neutral when wearing gold armor (unless provoked)
  const piglin = { id: 71, name: "piglin", position: vec3(5, 64, 0) };
  assert.equal(isWearingGoldArmor(bareBot), false);
  assert.equal(classifyCombatEntity(piglin, bareBot, st, 2100), "engageable");
  assert.equal(isRangedHostileEntity(piglin, bareBot, 5, st, 2100), true);

  const goldBot = createCombatMockBot();
  goldBot.inventory.slots[8] = { name: "golden_boots", count: 1 };
  assert.equal(isWearingGoldArmor(goldBot), true);
  assert.equal(classifyCombatEntity(piglin, goldBot, st, 2100), "neutral");
  assert.equal(isRangedHostileEntity(piglin, goldBot, 5, st, 2100), false);
  assert.equal(isRangedShieldEntity(piglin, goldBot, 5, st, 2100), false);

  // Provoked piglin is hostile even when wearing gold armor
  const angryPiglin = { id: 72, name: "piglin", angry: true, position: vec3(5, 64, 0) };
  assert.equal(classifyCombatEntity(angryPiglin, goldBot, st, 2100), "engageable");
});

test("computeRetreatTarget handles dx=dz=0 overlap and avoids lava/cliffs/water via terrain & scoreSpotFn", async () => {
  // 1. Exact overlap (dx=0, dz=0) produces non-zero displacement instead of staying put
  const overlap = computeRetreatTarget(vec3(10, 64, 10), vec3(10, 64, 10), 10);
  assert.ok(Math.hypot(overlap.x - 10, overlap.z - 10) >= 8);

  // 2. Direct retreat (-X) leads into lava pool -> computeRetreatTarget steers to dry safe flank
  const bot = createCombatMockBot({
    pos: vec3(0, 64, 0),
    entities: { c1: { id: 1, name: "creeper", position: vec3(4, 64, 0) } },
  });
  bot.blockAt = (p) => {
    const x = Math.floor(p.x);
    const y = Math.floor(p.y);
    // West (-X) is a lava ocean; East/North/South are safe dry grass
    if (x < -3 && y === 63) return { name: "lava", boundingBox: "empty" };
    if (y <= 63) return { name: "grass_block", boundingBox: "block" };
    return { name: "air", boundingBox: "empty" };
  };
  const safeDest = computeRetreatTarget(bot.entity.position, vec3(4, 64, 0), 10, null, { bot });
  assert.ok(safeDest.x >= -3, `expected retreat to avoid lava at x<-3, got (${safeDest.x},${safeDest.z})`);

  // 3. scoreSpotFn & checkColumnDryness passed through runGuardCombatStep avoid water/cliffs
  const res = await runGuardCombatStep({
    bot,
    combatState: createCombatState(),
    health: 20,
    food: 20,
    nowMs: 1000,
    checkColumnDryness: (_b, x, z) => ({ dry: z >= 0 }),
    scoreSpotFn: (x, z) => (x < -3 ? { safe: false, score: -300 } : { safe: true, score: 20 }),
  });
  assert.equal(res.action, "creeper_standoff");
  assert.ok(bot.setGoals[0].goal.x >= -3);
  assert.ok(bot.setGoals[0].goal.z >= 0);
});

test("creeper standoff >=7.5m keeps shield raised when cornered (<5m) or fusing; skeleton approach pulses shield; flee avoids yaw fighting", async () => {
  assert.ok(CREEPER_SAFE_DISTANCE >= 7.5);

  // 1. Creeper at 7.0m (within 7.5m standoff, outside 5m cornered, not fusing) -> lowers shield to sprint away
  const looked = [];
  const farCreeper = { id: 80, name: "creeper", position: vec3(7.0, 64, 0) };
  const bot = createCombatMockBot({
    offHand: { name: "shield", count: 1 },
    entities: { 80: farCreeper },
  });
  const st = createCombatState();
  st.shieldRaised = true;
  const rFar = await runGuardCombatStep({
    bot,
    combatState: st,
    health: 20,
    food: 20,
    nowMs: 1000,
    lookAtEntityFn: (_b, e) => looked.push(e.name),
  });
  assert.equal(rFar.action, "creeper_standoff");
  assert.equal(st.shieldRaised, false);

  // 2. Cornered creeper at 3.5m OR fusing creeper at 6m -> KEEPS shield raised facing creeper!
  farCreeper.position = vec3(3.5, 64, 0);
  const rCornered = await runGuardCombatStep({
    bot,
    combatState: st,
    health: 20,
    food: 20,
    nowMs: 1200,
    lookAtEntityFn: (_b, e) => looked.push(e.name),
  });
  assert.equal(rCornered.action, "creeper_standoff");
  assert.equal(st.shieldRaised, true);
  assert.equal(rCornered.shieldRaised, true);
  assert.equal(looked.at(-1), "creeper");

  // Also test fusing creeper at 6.0m in updateEvadeShieldDefense
  const fusingCreeper = { id: 81, name: "creeper", position: vec3(6.0, 64, 0), metadata: new Array(19).fill(0) };
  fusingCreeper.metadata[16] = 1;
  assert.equal(isCreeperFusing(fusingCreeper), true);
  bot.entities = { 81: fusingCreeper };
  const stEvade = createCombatState();
  const evShield = updateEvadeShieldDefense({
    bot,
    combatState: stEvade,
    nowMs: 2000,
    lookAtEntityFn: (_b, e) => looked.push(e.name),
  });
  assert.equal(evShield.raised, true);
  assert.equal(evShield.reason, "creeper_blast_block");

  // 3. Skeleton shield approach: blocks shot window, then lowers shield + sprints between shots!
  const skBot = createCombatMockBot({
    items: [{ name: "iron_sword", count: 1 }],
    offHand: { name: "shield", count: 1 },
    entities: { 90: { id: 90, name: "skeleton", position: vec3(6, 64, 0) } },
  });
  let sprintCalls = 0;
  skBot.setSprinting = (v) => {
    if (v) sprintCalls += 1;
  };
  const stSk = createCombatState();
  // t=0 of approach cycle -> shield raised to block shot
  await runGuardCombatStep({ bot: skBot, combatState: stSk, health: 20, food: 20, nowMs: 10_000 });
  assert.equal(stSk.shieldRaised, true);
  // Between shots (after SHIELD_APPROACH_BLOCK_MS, before SHIELD_APPROACH_CYCLE_MS) -> lowers shield & sprints!
  await runGuardCombatStep({
    bot: skBot,
    combatState: stSk,
    health: 20,
    food: 20,
    nowMs: 10_000 + SHIELD_APPROACH_BLOCK_MS + 100,
  });
  assert.equal(stSk.shieldRaised, false);
  assert.ok(sprintCalls >= 1);
  // Next shot window -> raises shield again
  await runGuardCombatStep({
    bot: skBot,
    combatState: stSk,
    health: 20,
    food: 20,
    nowMs: 10_000 + SHIELD_APPROACH_CYCLE_MS + 50,
  });
  assert.equal(stSk.shieldRaised, true);

  // 4. Fleeing with shield avoids calling lookAtEntityFn to fight pathfinder yaw
  const fleeLooks = [];
  skBot.pathfinder.isMoving = () => true;
  const stFlee = createCombatState();
  const fleeRes = updateEvadeShieldDefense({
    bot: skBot,
    combatState: stFlee,
    nowMs: 1_000,
    lookAtEntityFn: (_b, e) => fleeLooks.push(e.name),
  });
  assert.equal(fleeRes.raised, true);
  assert.equal(fleeRes.lookedAtThreat, false);
  assert.equal(fleeLooks.length, 0);
});

test("ranged bow/crossbow attack helper and executeAttackAction forbid PvP/protected mobs, hunt hostiles, and retreat on low HP", async () => {
  // 1. Strictly refuse PvP and protected mobs
  const safeBot = createCombatMockBot({
    items: [{ name: "diamond_sword", count: 1 }],
    entities: {
      p1: { id: 1, type: "player", username: "Friend", position: vec3(2, 64, 0) },
      v1: { id: 2, name: "villager", position: vec3(2, 64, 0) },
      zp1: { id: 3, name: "zombified_piglin", position: vec3(2, 64, 0) },
    },
  });
  const pvpRes = await executeAttackAction(safeBot, { targetMob: "player" });
  assert.equal(pvpRes.ok, false);
  assert.equal(pvpRes.reason, "forbidden_protected_target");
  const villRes = await executeAttackAction(safeBot, { targetMob: "villager" });
  assert.equal(villRes.ok, false);
  assert.equal(villRes.reason, "forbidden_protected_target");
  const zpRes = await executeAttackAction(safeBot, { targetMob: "zombified_piglin" });
  assert.equal(zpRes.ok, false);
  assert.equal(zpRes.reason, "refused_unprovoked_zombified_piglin");
  assert.equal(safeBot.attackCalls.length, 0);

  // 2. Ranged attack helper hunts airborne blaze / phantom / creeper with bow + arrows
  const blaze = { id: 20, name: "blaze", position: vec3(10, 68, 0), health: 20 };
  const bowBot = createCombatMockBot({
    items: [
      { name: "bow", count: 1 },
      { name: "arrow", count: 16 },
      { name: "iron_sword", count: 1 },
    ],
    entities: { 20: blaze },
  });
  let bowShots = 0;
  bowBot.deactivateItem = () => {
    bowBot.deactivateCalls += 1;
    bowShots += 1;
    if (bowShots >= 2) {
      delete bowBot.entities[20];
    }
  };
  assert.equal(findRangedWeaponAndAmmo(bowBot)?.weaponName, "bow");
  const singleShot = await performRangedAttack(bowBot, blaze, { chargeMs: 0 });
  assert.equal(singleShot.shot, true);
  assert.equal(singleShot.weapon, "bow");

  const blazeHunt = await executeAttackAction(bowBot, {
    targetMob: "blaze",
    maxCount: 1,
    bowChargeMs: 0,
    stepDelayMs: 0,
  });
  assert.equal(blazeHunt.ok, true);
  assert.equal(blazeHunt.killed, 1);
  assert.ok(blazeHunt.ranged_shots >= 1);

  // 3. Creeper without bow is refused (never melees creeper!)
  const noBowCreeperBot = createCombatMockBot({
    items: [{ name: "netherite_sword", count: 1 }],
    entities: { 21: { id: 21, name: "creeper", position: vec3(8, 64, 0) } },
  });
  const creepNoBow = await executeAttackAction(noBowCreeperBot, {
    targetMob: "creeper",
    stepDelayMs: 0,
  });
  assert.equal(creepNoBow.ok, false);
  assert.equal(creepNoBow.reason, "creeper_requires_ranged");
  assert.equal(noBowCreeperBot.attackCalls.length, 0);

  // 4. Low HP immediately aborts and retreats
  const lowHpBot = createCombatMockBot({
    health: 6,
    items: [{ name: "iron_sword", count: 1 }],
    entities: { 22: { id: 22, name: "zombie", position: vec3(2, 64, 0) } },
  });
  const lowRes = await executeAttackAction(lowHpBot, { targetMob: "zombie", stepDelayMs: 0 });
  assert.equal(lowRes.ok, false);
  assert.equal(lowRes.retreated, true);
  assert.equal(lowRes.reason, "low_health_retreat");
  assert.equal(lowHpBot.attackCalls.length, 0);
  assert.ok(lowHpBot.setGoals.length >= 1);

  // 5. Intentional melee kill of zombie succeeds cleanly
  let fakeNow = 5000;
  const meleeBot = createCombatMockBot({
    health: 20,
    items: [{ name: "diamond_sword", count: 1 }],
    entities: { 23: { id: 23, name: "zombie", position: vec3(5, 64, 0) } },
  });
  meleeBot.attack = (ent) => {
    meleeBot.attackCalls.push(ent.name);
    delete meleeBot.entities[23];
  };
  const killRes = await executeAttackAction(meleeBot, {
    targetMob: "zombie",
    maxCount: 1,
    gotoGoal: async () => {
      meleeBot.entity.position = vec3(3.5, 64, 0);
    },
    nowFn: () => (fakeNow += 700),
    stepDelayMs: 0,
  });
  assert.equal(killRes.ok, true);
  assert.equal(killRes.killed, 1);
  assert.deepEqual(meleeBot.attackCalls, ["zombie"]);
});

test("verifier #42 regressions: executeAttackAction passes [x,y,z] array to collectDrops, returns [x,z] fled_to, and enforces combat_nodig on gotoGoal", async () => {
  // 1. Melee kill passes [x, y, z] array to collectDrops AND passes { profile: "combat_nodig", escalate: false } to gotoGoal
  let fakeNow = 10_000;
  const gotoCalls = [];
  const dropCalls = [];
  const meleeBot = createCombatMockBot({
    health: 20,
    items: [{ name: "diamond_sword", count: 1 }],
    entities: { 30: { id: 30, name: "skeleton", position: vec3(6, 64, -3) } },
  });
  meleeBot.attack = (ent) => {
    meleeBot.attackCalls.push(ent.name);
    delete meleeBot.entities[30];
  };
  const meleeRes = await executeAttackAction(meleeBot, {
    targetMob: "skeleton",
    maxCount: 1,
    gotoGoal: async (goal, sig, navOpts) => {
      gotoCalls.push({ goal, sig, navOpts });
      meleeBot.entity.position = vec3(5, 64, -3);
    },
    collectDrops: async (_b, coords) => {
      // Must be iterable [x, y, z] array (matches gathering.mjs collectNearbyDrops destructuring!)
      assert.equal(Array.isArray(coords), true);
      const [cx, cy, cz] = coords;
      dropCalls.push([cx, cy, cz]);
    },
    nowFn: () => (fakeNow += 700),
    stepDelayMs: 0,
  });
  assert.equal(meleeRes.ok, true);
  assert.equal(meleeRes.killed_count, 1);
  assert.deepEqual(dropCalls, [[6, 64, -3]]);
  assert.equal(gotoCalls.length, 1);
  assert.equal(gotoCalls[0].navOpts?.profile, "combat_nodig");
  assert.equal(gotoCalls[0].navOpts?.startProfile, "combat_nodig");
  assert.equal(gotoCalls[0].navOpts?.escalate, false);

  // 2. Ranged kill passes [x, y, z] array to collectDrops (e.g. blaze_rod pickup!)
  const rangedDropCalls = [];
  const blaze = { id: 31, name: "blaze", position: vec3(10, 67, 4), health: 20 };
  const bowBot = createCombatMockBot({
    health: 20,
    items: [
      { name: "bow", count: 1 },
      { name: "arrow", count: 8 },
    ],
    entities: { 31: blaze },
  });
  bowBot.deactivateItem = () => {
    delete bowBot.entities[31];
  };
  const rangedRes = await executeAttackAction(bowBot, {
    targetMob: "blaze",
    maxCount: 1,
    bowChargeMs: 0,
    stepDelayMs: 0,
    collectDrops: async (_b, coords) => {
      assert.equal(Array.isArray(coords), true);
      const [cx, cy, cz] = coords;
      rangedDropCalls.push([cx, cy, cz]);
    },
  });
  assert.equal(rangedRes.ok, true);
  assert.deepEqual(rangedDropCalls, [[10, 67, 4]]);

  // 3. fled_to on low_health_retreat & creeper_standoff is normalized [x, z] integer array
  const lowBot = createCombatMockBot({
    health: 5,
    items: [{ name: "iron_sword", count: 1 }],
    entities: { 32: { id: 32, name: "zombie", position: vec3(3, 64, 0) } },
  });
  const lowRes = await executeAttackAction(lowBot, { targetMob: "zombie", stepDelayMs: 0 });
  assert.equal(lowRes.reason, "low_health_retreat");
  assert.equal(Array.isArray(lowRes.fled_to), true);
  assert.equal(lowRes.fled_to.length, 2);
  assert.equal(Number.isInteger(lowRes.fled_to[0]), true);
  assert.equal(Number.isInteger(lowRes.fled_to[1]), true);

  const creepBot = createCombatMockBot({
    health: 20,
    items: [{ name: "iron_sword", count: 1 }],
    entities: {
      33: { id: 33, name: "zombie", position: vec3(5, 64, 0) },
      34: { id: 34, name: "creeper", position: vec3(4, 64, 0) },
    },
  });
  const creepRes = await executeAttackAction(creepBot, { targetMob: "zombie", stepDelayMs: 0 });
  assert.equal(creepRes.reason, "creeper_standoff");
  assert.equal(Array.isArray(creepRes.fled_to), true);
  assert.equal(creepRes.fled_to.length, 2);
  assert.equal(Number.isInteger(creepRes.fled_to[0]), true);
  assert.equal(Number.isInteger(creepRes.fled_to[1]), true);
});

test("V3: sprinting or teleporting toward a stationary enderman does not mark it hostile", () => {
  const st = createCombatState();
  const mob = { id: 62, name: "enderman", position: vec3(11, 64, 0), metadata: [] };
  const bot = { entity: { position: vec3(0, 64, 0) }, entities: { 62: mob } };
  for (const [i, x] of [0, 1.4, 2.8, 9].entries()) {
    bot.entity.position.x = x;
    assert.equal(observeEndermanBehavior(bot, st, { nowMs: 1000 + 250 * i }), 0);
  }
  assert.equal(isEndermanProvoked(mob, st, 2000), false);
});
