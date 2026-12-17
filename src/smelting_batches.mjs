import { normalizeDimension } from "./protocol.mjs";

// Only revisit inputs this connection actually loaded. Never use an arbitrary
// adjacent furnace as a substitute when resuming a timed-out acquire.
const batches = new WeakMap();
const BATCH_TTL_MS = 15 * 60_000;
const dimensionOf = bot => normalizeDimension(bot.game?.dimension || "");
const matches = (a, b) => a && b && a.x === b.x && a.y === b.y && a.z === b.z;

export function pendingBatch(bot, output) {
  const pending = batches.get(bot)?.get(output);
  if (!pending || pending.dimension !== dimensionOf(bot)) return null;
  if (pending.expires <= Date.now()) {
    batches.get(bot).delete(output);
    return null;
  }
  return pending;
}

export function forgetBatchesAt(bot, pos) {
  const entries = batches.get(bot);
  if (!entries) return;
  for (const [name, batch] of entries) {
    if (batch.dimension === dimensionOf(bot) && matches(batch.pos, pos)) entries.delete(name);
  }
}

export function pendingAutonomousBatch(bot) {
  const entries = batches.get(bot);
  if (entries) {
    for (const output of entries.keys()) {
      const batch = pendingBatch(bot, output);
      if (batch?.autonomous) return batch;
    }
  }
  return null;
}

export function recordFurnaceLoad(bot, pos, input, output, count, autonomous) {
  if (!pos || !(count > 0)) return;
  const entries = batches.get(bot) || new Map();
  forgetBatchesAt(bot, pos);
  entries.set(output, {
    pos: { x: pos.x, y: pos.y, z: pos.z },
    input, output, count, autonomous, dimension: dimensionOf(bot), expires: Date.now() + BATCH_TTL_MS,
  });
  batches.set(bot, entries);
}

export function recordFuelState(bot, pos, output, exhausted) {
  const batch = pendingBatch(bot, output);
  if (batch && matches(batch.pos, pos)) batch.exhausted = exhausted;
}

export function recordFurnacePickup(bot, pos, output, count) {
  const batch = pendingBatch(bot, output);
  if (!batch || !matches(batch.pos, pos)) return;
  batch.count -= count;
  if (batch.count <= 0) batches.get(bot).delete(output);
}
