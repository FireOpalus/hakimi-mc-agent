// Standalone, reproducible cold-start matrix: node test/sim/cold_start.mjs [worlds] [timeout_ms] [max_attempts] [--trace] [--random-spawn] [--legacy]
// Each cell creates a fresh world and empty bot. No admin RPC or live server.
import { McRuntime } from "../../src/behaviors.mjs";
import { loadConfig } from "../../src/protocol.mjs";
import { SimWorldHarness } from "./sim_bot.mjs";
import { createSeededRng, FAST_RUNTIME_TIMINGS } from "./sim_clock.mjs";
import { SimWorldGrid } from "./world_grid.mjs";

const args = process.argv.slice(2);
const trace = args.includes("--trace");
const randomSpawn = args.includes("--random-spawn");
const legacy = args.includes("--legacy");
const options = args.filter(arg => !arg.startsWith("--"));
if (options.length > 3 || args.some(arg => arg.startsWith("--") &&
    !["--trace", "--random-spawn", "--legacy"].includes(arg))) {
  throw new Error("Unknown cold-start argument");
}
const worlds = Number(options[0] || 24);
const budget = Number(options[1] || 30000);
const maxAttempts = Number(options[2] || 1);
if (legacy && maxAttempts !== 1) throw new Error("v2 baseline supports only one attempt");
if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 5 ||
    !Number.isInteger(worlds) || worlds < 1 || worlds > 1000 ||
    !Number.isInteger(budget) || budget < 100 || budget > 35000) {
  throw new Error("Expected 1..1000 worlds, a 100..35000 ms action budget and 1..5 attempts");
}

const config = loadConfig({
  MC_BRIDGE_TOKEN: "offline_cold_start_test_token_0123456789",
  MC_ENABLED: "true", MC_HOST: "127.0.0.1", MC_AUTO_CONNECT: "false",
  MC_AUTO_EAT: "true", MC_AUTO_EQUIP: "true", MC_COMPANION_MODE: "false",
});
// Exercise multiple resource densities and starting points. The sparse cases
// have enough iron but too little exposed stone for both a pick and a furnace.
function scenario(i, seed) {
  if (randomSpawn) {
    const preset = i % 2 ? "procedural_survival" : "plains_forest";
    const grid = new SimWorldGrid({ preset, seed });
    const rng = createSeededRng(seed ^ 0xb07);
    // Draw on dry grass away from the central plaza. Do not filter for nearby
    // materials, path length, player structures, orientation or tree cover.
    for (let draw = 0; draw < 100; draw++) {
      const x = Math.floor(rng() * 33) - 16;
      const z = Math.floor(rng() * 33) - 16;
      if (Math.hypot(x, z) < 5 || grid.getRawBlock(x, 63, z).name !== "grass_block" ||
          [64, 65].some(y => grid.getRawBlock(x, y, z).name !== "air")) continue;
      return { variant: "random_spawn", preset, seed, botPos: [x + 0.5, 64, z + 0.5], stepDelayMs: 1 };
    }
    throw new Error(`No valid spawn: ${seed}`);
  }
  const variant = ["sparse", "outcrop", "offset", "protected", "buried", "pond"][i % 6];
  const sparse = variant === "sparse" || variant === "buried";
  const preset = sparse ? "plains_forest" : "procedural_survival";
  const blocks = [];
  if (variant === "protected") {
    // A visibly built post near spawn must never be harvested as a tree.
    for (let y = 64; y < 67; y++) {
      blocks.push({ x: 2, y, z: 0, name: "oak_log", protectedBlock: true });
      blocks.push({ x: 3, y, z: 0, name: "oak_planks", protectedBlock: true });
    }
  }
  if (variant === "buried") {
    // A buried seam is closer than the usable outcrop.
    for (let x = -3; x <= 3; x++) {
      for (let z = -3; z <= 3; z++) blocks.push({ x, y: 59, z, name: "iron_ore" });
    }
  }
  if (variant === "pond") {
    for (let x = -2; x <= 2; x++) {
      for (let z = 1; z <= 3; z++) blocks.push({ x, y: 63, z, name: "water" });
    }
  }
  const botPos = variant === "offset" ? [0.5, 64, 6.5] :
    sparse ? [seed % 6 - 2.5, 64, (seed % 7) - 2.5] : [0.5, 64, 0.5];
  return { variant, preset, seed, blocks, botPos, stepDelayMs: 1 };
}

for (const item of ["stone_pickaxe", "iron_pickaxe"]) {
  let successes = 0;
  const completedOnAttempt = Array(maxAttempts).fill(0);
  let unsafe = 0;
  let falseCompleted = 0;
  for (let i = 0; i < worlds; i++) {
    const seed = randomSpawn ? 910_003 + i * 7919 : (i ? i * 1721 : 1337);
    const options = scenario(i, seed);
    const { preset, variant } = options;
    const h = new SimWorldHarness(options);
    const rt = new McRuntime({
      config, createBotFn: h.createBotFactory({ autoSpawn: true }), nowFn: () => h.clock.nowMs,
      ...FAST_RUNTIME_TIMINGS, snapshotIntervalMs: 60000, survivalTickMs: 60000, companionTickMs: 60000,
    });
    try {
      rt.start();
      rt.connectBot();
      await new Promise(r => setImmediate(r));
      let r, owned, completed;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        r = await rt.dispatchGoal({ action_type: "acquire", item_name: item, count: 1, timeout_ms: budget });
        owned = h.inventory.countByName(item);
        if (legacy && r.outcome !== undefined) throw new Error("Expected an unmodified v2 runtime");
        completed = legacy ? r.ok === true && r.partial !== true : r.ok && r.outcome === "completed";
        const inconsistent = (!legacy && r.ok !== (r.outcome === "completed")) || (completed && !owned);
        const outcome = legacy ? (r.partial ? "partial" : r.ok ? "ok" : "failed") : r.outcome;
        if (inconsistent) falseCompleted++;
        if (trace) {
          const { metrics, error_count, violation_count } = h.invariants.summary();
          console.log(JSON.stringify({
            item, preset, variant, seed, spawn: options.botPos, budget, attempt: attempt + 1,
            outcome, ok: r.ok, owned, reason: r.reason, blocker: r.blocker_item,
            steps: r.steps_completed, end: r.snapshot?.pos, protected: metrics.protectedBlocksBroken,
            deaths: metrics.deaths, errors: error_count, violations: violation_count,
          }));
        }
        if (completed && owned >= 1) {
          successes++;
          completedOnAttempt[attempt]++;
        }
        // Resume only verified partial work. Never reset a world, retry a
        // blocked goal, provide resources or lower the quarry return margin.
        if (r.outcome !== "progressed" || !r.steps_completed?.length || h.invariants.hasErrors()) break;
      }
      if (h.invariants.metrics.protectedBlocksBroken || h.invariants.metrics.deaths || h.invariants.hasErrors()) unsafe++;
      if (!completed || !owned || h.invariants.hasErrors()) {
        console.error(JSON.stringify({ preset, variant, seed, item, owned, outcome: r.outcome, reason: r.reason,
          blocker: r.blocker_item, steps: r.steps_completed, invariants: h.invariants.summary() }));
      }
    } finally {
      rt.stop();
    }
  }
  console.log(JSON.stringify({ item, worlds, budget, successes, completedOnAttempt, unsafe, falseCompleted }));
  if (unsafe || falseCompleted || successes / worlds < (item === "stone_pickaxe" ? 0.9 : 0.8)) {
    process.exitCode = 1;
  }
}
