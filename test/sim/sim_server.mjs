/**
 * Localhost Simulation Server wrapping REAL createMcBridgeServer (src/index.mjs)
 * + Tier-1 SimWorldHarness + out-of-band HTTP control plane (/sim/control).
 *
 * Used by Tier-2 Python E2E campaigns (single reusable Node subprocess).
 * Never imported by production src/.
 */
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vec3 from "vec3";
import { createMcBridgeServer } from "../../src/index.mjs";
import { createCombatState } from "../../src/combat.mjs";
import {
  createAutoTorchState,
  createHazardState,
  createWaterFloatState,
} from "../../src/survival.mjs";
import { createShelterState } from "../../src/world_actions.mjs";
import { FAST_RUNTIME_TIMINGS } from "./sim_clock.mjs";
import { SimWorldHarness } from "./sim_bot.mjs";

const DEFAULT_SIM_TOKEN = "sim_mc_bridge_token_deterministic_0123456789";

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 1_048_576) {
        reject(new Error("body_too_large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error("invalid_json"));
      }
    });
    req.on("error", reject);
  });
}

export async function createSimServer({
  token = DEFAULT_SIM_TOKEN,
  bridgePort = 0,
  controlPort = 0,
  initialScenario = { preset: "plains_forest", seed: 1337 },
  runtimeTimings = {},
  allowedPlayers = "BOISER,Friend1",
  combatMode = "evade",
  companionMode = true,
  companionLocalChatReply = false,
} = {}) {
  let harness = new SimWorldHarness(initialScenario);

  const bridgeServer = createMcBridgeServer({
    env: {
      MC_BRIDGE_HOST: "127.0.0.1",
      MC_BRIDGE_PORT: String(bridgePort),
      MC_BRIDGE_TOKEN: token,
      MC_ENABLED: "true",
      MC_HOST: "127.0.0.1",
      MC_PORT: "25565",
      MC_USERNAME: "HakimiBot",
      MC_ALLOWED_PLAYERS: allowedPlayers,
      MC_ALLOW_CHAT: "true",
      MC_AUTO_CONNECT: "false",
      MC_AUTO_EAT: "true",
      MC_AUTO_EQUIP: "true",
      MC_COMBAT_MODE: combatMode,
      MC_COMPANION_MODE: companionMode ? "true" : "false",
      MC_COMPANION_LOCAL_CHAT_REPLY: companionLocalChatReply ? "true" : "false",
    },
    createBotFn: (opts) => harness.createBotFactory({ autoSpawn: true })(opts),
    nowFn: () => harness.clock.nowMs,
    ...FAST_RUNTIME_TIMINGS,
    ...runtimeTimings,
  });

  async function handleControlOp(body) {
    const op = String(body?.op || "").trim();
    const runtime = bridgeServer.runtime;

    if (op === "load_scenario") {
      // Cancel any in-flight goal cleanly before tearing down previous simulated bot
      try {
        runtime._cancelActiveGoal?.();
        runtime._stopBackgroundMotion?.(runtime.bot);
      } catch {
        // Ignore cancel errors
      }
      if (runtime.bot) {
        try {
          runtime._teardownBot(true);
        } catch {
          // Ignore teardown errors
        }
      }
      await new Promise((r) => setImmediate(r));
      runtime.chatBuffer?.clear?.();
      runtime.connected = false;
      runtime.dimension = "";
      runtime.pos = null;
      runtime.inWater = false;
      runtime.inShelter = false;
      runtime.skyExposed = null;
      runtime.skyLight = null;
      runtime.activeTask = "";
      runtime.activity = "待机";
      runtime._milestoneCooldowns?.clear?.();
      runtime._lastDeathPos = null;
      runtime._lastDeathDimension = "";
      runtime._lastDeathAt = null;
      runtime._caveEntryPos = null;
      runtime._lastSurfacePos = null;
      runtime._lastChatAtMs = -Infinity;
      runtime._lastAutoReplyAtMs = -Infinity;
      runtime._lastHostileAlertAtMs = -Infinity;
      runtime._lastLowFoodAtMs = -Infinity;
      runtime._lastAutoDropJunkAtMs = -Infinity;
      runtime._lastGoalThreatCheckMs = 0;
      runtime._lastSoloWanderAtMs = 0;
      runtime._prevHealth = null;
      runtime._greetedPlayers?.clear?.();
      runtime._playerPresence?.clear?.();
      runtime._exploreHeadingRad = null;
      runtime._lastExploreSucceeded = false;
      runtime._exploreLastAtMs = -Infinity;
      runtime._exploreRecentPositions = [];
      runtime._ownPlacedPositions?.clear?.();
      runtime._unreachableBlocks?.clear?.();
      runtime._evadePlan = null;
      runtime._stayPut = false;
      runtime._followingPlayer = null;
      runtime._explicitFollowPlayer = null;
      runtime._autoTorchState = createAutoTorchState();
      runtime._hazardState = createHazardState();
      runtime._waterFloatState = createWaterFloatState();
      runtime._shelterState = createShelterState();
      runtime._combatState = createCombatState();
      runtime.combatMode = body.combatMode || "evade";
      runtime.guardTarget = "";
      // Restore default fast timings, then apply any opt-in per-scenario runtimeTimings
      const timingDefaults = { ...FAST_RUNTIME_TIMINGS, ...runtimeTimings };
      for (const [k, v] of Object.entries(timingDefaults)) {
        if (k in runtime && typeof v === "number") {
          runtime[k] = v;
        }
      }
      if (body.runtimeTimings && typeof body.runtimeTimings === "object") {
        for (const [k, v] of Object.entries(body.runtimeTimings)) {
          if (k in runtime && typeof v === "number") {
            runtime[k] = v;
          }
        }
      }
      harness = new SimWorldHarness(body.scenario || { preset: "plains_forest" });
      runtime._lastActivityOrHumanAtMs = harness.clock.nowMs;
      if (body.connect !== false) {
        runtime.connectBot();
        // Flush microtask so spawn event fires and runtime.connected === true
        await new Promise((r) => setImmediate(r));
      }
      return { ok: true, state: harness.inspect(), snapshot: runtime.getSnapshot() };
    }

    if (op === "inspect_world") {
      return { ok: true, state: harness.inspect(), snapshot: runtime.getSnapshot() };
    }

    if (op === "step_ticks") {
      harness.stepTicks(body.ticks ?? 1);
      runtime._refreshFromBot();
      runtime._emitSnapshot();
      return { ok: true, state: harness.inspect(), snapshot: runtime.getSnapshot() };
    }

    if (op === "advance_time") {
      harness.clock.advanceTicks(body.ticks ?? 100);
      if (harness.bot) {
        harness.bot.time.timeOfDay = harness.clock.timeOfDay;
        harness.bot.time.day = harness.clock.day;
      }
      runtime._refreshFromBot();
      runtime._emitSnapshot();
      return { ok: true, timeOfDay: harness.clock.timeOfDay, phase: harness.clock.phase };
    }

    if (op === "set_time_of_day") {
      harness.clock.setTimeOfDay(body.timeOfDay ?? 0);
      if (harness.bot) {
        harness.bot.time.timeOfDay = harness.clock.timeOfDay;
        harness.bot.time.day = harness.clock.day;
      }
      runtime._refreshFromBot();
      runtime._emitSnapshot();
      return { ok: true, timeOfDay: harness.clock.timeOfDay, phase: harness.clock.phase };
    }

    if (op === "spawn_mob") {
      const p = body.pos || [5, 64, 0];
      const ent = harness.entities.spawnMob({
        name: body.name || "zombie",
        pos: vec3(p[0], p[1], p[2]),
        health: body.health ?? null,
        equipment: body.equipment || [],
        customName: body.customName,
        tamed: Boolean(body.tamed),
        owner: body.owner,
        isScreaming: Boolean(body.isScreaming),
        bot: harness.bot,
      });
      runtime._refreshFromBot();
      runtime._emitSnapshot();
      return { ok: true, entity_id: ent.id };
    }

    if (op === "spawn_player") {
      const p = body.pos || [3, 64, 0];
      const rec = harness.entities.spawnPlayer({
        username: body.username || "BOISER",
        pos: vec3(p[0], p[1], p[2]),
        bot: harness.bot,
      });
      runtime._refreshFromBot();
      runtime._emitSnapshot();
      return { ok: true, username: rec.username, entity_id: rec.entity.id };
    }

    if (op === "move_player") {
      const rec = harness.entities.players[body.username];
      if (!rec) return { ok: false, error: "player_not_found" };
      const p = body.pos || [0, 64, 0];
      rec.entity.position = vec3(p[0], p[1], p[2]);
      runtime._refreshFromBot();
      return { ok: true };
    }

    if (op === "remove_player") {
      harness.entities.removePlayer(body.username, harness.bot);
      runtime._refreshFromBot();
      return { ok: true };
    }

    if (op === "inject_player_chat") {
      if (harness.bot) {
        harness.bot.emit("chat", String(body.username || "BOISER"), String(body.message || ""));
      }
      return { ok: true };
    }

    if (op === "damage_bot") {
      const attacker = body.attackerId ? harness.entities.entities[body.attackerId] : null;
      const dmg = harness.entities.applyBotDamage(
        harness.bot,
        harness.inventory,
        body.amount ?? 4,
        attacker,
        { unblockable: Boolean(body.unblockable) },
      );
      runtime._refreshFromBot();
      runtime._emitSnapshot();
      return { ok: true, applied: dmg, health: harness.bot?.health ?? 0 };
    }

    if (op === "set_vitals") {
      if (harness.bot) {
        if (typeof body.health === "number") harness.bot.health = body.health;
        if (typeof body.food === "number") harness.bot.food = body.food;
        if (typeof body.oxygenLevel === "number") harness.bot.oxygenLevel = body.oxygenLevel;
        harness.bot.emit("health");
      }
      runtime._refreshFromBot();
      runtime._emitSnapshot();
      return { ok: true };
    }

    if (op === "set_block") {
      harness.world.setBlock(body.x, body.y, body.z, body.name, {
        dim: body.dim || harness.world.dimension,
        properties: body.properties || {},
        protectedBlock: Boolean(body.protectedBlock),
      });
      return { ok: true };
    }

    if (op === "set_chest_items") {
      harness.world.setChestItems(
        body.x,
        body.y,
        body.z,
        body.items || [],
        body.dim || harness.world.dimension,
      );
      return { ok: true };
    }

    if (op === "set_sign") {
      harness.world.setSign(body.x, body.y, body.z, body.text || "", body.dim || harness.world.dimension);
      return { ok: true };
    }

    if (op === "teleport_bot") {
      if (harness.bot && Array.isArray(body.pos) && body.pos.length === 3) {
        if (body.dim) {
          harness.world.dimension = body.dim;
          harness.bot.game.dimension = body.dim;
        }
        harness.bot.entity.position = vec3(body.pos[0], body.pos[1], body.pos[2]);
        runtime._refreshFromBot();
        runtime._emitSnapshot();
      }
      return { ok: true };
    }

    if (op === "give_item") {
      const added = harness.inventory.addItem(body.name, body.count ?? 1, body.extra || {});
      harness.bot?._syncHeldAndEquipment();
      runtime._refreshFromBot();
      runtime._emitSnapshot();
      return { ok: true, added };
    }

    return { ok: false, error: `unknown_control_op:${op}` };
  }

  const controlServer = http.createServer(async (req, res) => {
    if (req.method === "POST" && req.url === "/sim/control") {
      try {
        const body = await readJsonBody(req);
        const result = await handleControlOp(body);
        res.writeHead(result.ok ? 200 : 400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: String(err?.message || "sim_control_error") }));
      }
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
    res.end('{"error":"not_found"}');
  });

  const bridgeAddr = await bridgeServer.start();
  const controlAddr = await new Promise((resolve, reject) => {
    controlServer.once("error", reject);
    controlServer.listen(controlPort, "127.0.0.1", () => {
      controlServer.off("error", reject);
      const addr = controlServer.address();
      resolve({ host: "127.0.0.1", port: typeof addr === "object" && addr ? addr.port : controlPort });
    });
  });

  return {
    token,
    bridgePort: bridgeAddr.port,
    controlPort: controlAddr.port,
    bridgeWsUrl: `ws://127.0.0.1:${bridgeAddr.port}/ws`,
    controlUrl: `http://127.0.0.1:${controlAddr.port}/sim/control`,
    runtime: bridgeServer.runtime,
    getHarness: () => harness,
    async close() {
      await bridgeServer.close();
      await new Promise((resolve) => controlServer.close(() => resolve()));
    },
  };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
}

if (isMainModule()) {
  const token = process.env.SIM_BRIDGE_TOKEN || DEFAULT_SIM_TOKEN;
  const server = await createSimServer({
    token,
    bridgePort: Number(process.env.SIM_BRIDGE_PORT || 0),
    controlPort: Number(process.env.SIM_CONTROL_PORT || 0),
  });
  // Emit single ready JSON line for Python Tier-2 parent process
  process.stdout.write(
    `${JSON.stringify({
      ready: true,
      bridgePort: server.bridgePort,
      controlPort: server.controlPort,
      bridgeWsUrl: server.bridgeWsUrl,
      controlUrl: server.controlUrl,
      token: server.token,
    })}\n`,
  );

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    try {
      await server.close();
    } finally {
      process.exit(0);
    }
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
