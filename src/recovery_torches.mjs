// A restart must never turn an old coordinate into permission to mine a build.
// Only a confirmed standing torch may be ignored, and only as a neighbour of
// a natural block during emergency ascent. The torch itself stays untouched.
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import vec3 from "vec3";

const MAX_AGE = 24 * 60 * 60 * 1000;
const LIMIT = 64;
const isTorch = name => name === "torch" || name === "soul_torch";

function journalPath(rt) {
  const { mcRecoveryDir, mcHost, mcPort, mcUsername } = rt.config;
  if (!mcRecoveryDir || !mcHost || !mcUsername) return null;
  const scope = createHash("sha256").update(JSON.stringify([mcHost, mcPort, mcUsername])).digest("hex");
  return path.join(mcRecoveryDir, scope + ".json");
}

function ledger(rt) {
  if (rt._torchLedger) return rt._torchLedger;
  const rows = rt._torchLedger = new Map();
  const file = journalPath(rt);
  if (!file) return rows;
  try {
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.size > 16384 || (info.mode & 0o077)) return rows;
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Array.isArray(data) || data.length > LIMIT) return rows;
    for (const r of data) {
      if (!r || !Array.isArray(r.pos) || r.pos.length !== 3 ||
          !r.pos.every(Number.isSafeInteger) || !isTorch(r.name) ||
          !Number.isFinite(r.at) || typeof r.floor !== "string") continue;
      rows.set(r.pos.join(","), r);
    }
  } catch (err) {
    if (err.code !== "ENOENT") console.warn("event=mc_torch_history_unreadable");
  }
  return rows;
}

function save(rt) {
  const file = journalPath(rt);
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = file + "." + randomUUID() + ".tmp";
    fs.writeFileSync(temp, JSON.stringify([...ledger(rt).values()]), { mode: 0o600, flag: "wx" });
    fs.renameSync(temp, file);
  } catch {
    console.warn("event=mc_torch_history_save_failed");
  }
}

export function rememberTorch(rt, pos, expectedName) {
  if (rt.dimension !== "overworld" || !rt.bot?.blockAt) return;
  const at = vec3(...pos);
  const name = rt.bot.blockAt(at)?.name;
  if (!isTorch(name) || name !== expectedName) return;
  const floor = rt.bot.blockAt(at.offset(0, -1, 0))?.name;
  if (!floor) return;
  const rows = ledger(rt);
  const key = pos.join(",");
  rows.delete(key);
  rows.set(key, { pos, name, floor, at: rt.nowFn() });
  if (rows.size > LIMIT) rows.delete(rows.keys().next().value);
  save(rt);
}

export function forgetTorch(rt, key) {
  if (rt.dimension === "overworld" && ledger(rt).delete(key)) save(rt);
}

export function verifiedTorches(rt, bot) {
  const valid = new Set();
  if (rt.dimension !== "overworld") return valid;
  const rows = ledger(rt);
  const before = rows.size;
  for (const [key, row] of rows) {
    const age = rt.nowFn() - row.at;
    const pos = vec3(...row.pos);
    const current = bot.blockAt(pos);
    const floor = bot.blockAt(pos.offset(0, -1, 0));
    if (age < 0 || age >= MAX_AGE || (current && current.name !== row.name) ||
        (floor && floor.name !== row.floor)) {
      rows.delete(key);
    } else if (current && floor) {
      valid.add(key);
    }
  }
  if (rows.size !== before) save(rt);
  return valid;
}
