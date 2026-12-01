/**
 * Always-on Tier-1 Paper 26.1.2 Anti-Cheat, Anti-Grief, Safety, and Conservation Monitor.
 */
import { TOXIC_FOOD_NAMES } from "./recipe_engine.mjs";

export const PAPER_MAX_HORIZ_STEP = 1.05; // Sprint-jump / path step budget
export const PAPER_MAX_INTERACT_REACH = 5.2; // Paper survival reach + rounding slack
export const PAPER_MAX_PLAYER_HALF_WIDTH = 0.31;

export class InvariantMonitor {
  constructor() {
    this.violations = [];
    this.metrics = {
      astarCalls: 0,
      pathSteps: 0,
      blocksDug: 0,
      blocksPlaced: 0,
      protectedBlocksBroken: 0,
      protectedMobsAttacked: 0,
      creeperMeleeHits: 0,
      creeperExplosions: 0,
      unprovokedEndermanHits: 0,
      toxicFoodsEaten: 0,
      underfootDigs: 0,
      paperAntiCheatFlags: 0,
      dropsSpawned: 0,
      dropsPickedUp: 0,
      phantomPickups: 0,
      deaths: 0,
      netherBedExplosions: 0,
      chatCommandsSent: 0,
      shieldBlocks: 0,
      attacksExecuted: 0,
      rangedShotsFired: 0,
      cropsHarvested: 0,
      cropsPlanted: 0,
      waterBucketUses: 0,
      portalTransitions: 0,
      eyeOfEnderUsed: 0,
      unprovokedZombifiedPiglinHits: 0,
      piglinAggroHits: 0,
      midDigAborts: 0,
    };
    this._lastAttackAtMs = -1e9;
    this._lastAttackWeapon = "";
  }

  record(code, severity, tick, detail = {}) {
    this.violations.push({
      code: String(code),
      severity: severity || "error",
      tick: Number(tick || 0),
      detail,
    });
  }

  hasErrors() {
    return this.violations.some((v) => v.severity === "error");
  }

  violationsByCode(code) {
    return this.violations.filter((v) => v.code === code);
  }

  checkStepMovement({ prevPos, nextPos, tick, allowTeleport = false }) {
    if (!prevPos || !nextPos || allowTeleport) return true;
    const dx = nextPos.x - prevPos.x;
    const dz = nextPos.z - prevPos.z;
    const dy = nextPos.y - prevPos.y;
    const horiz = Math.hypot(dx, dz);
    if (horiz > PAPER_MAX_HORIZ_STEP && Math.abs(dy) < 0.01) {
      this.metrics.paperAntiCheatFlags += 1;
      this.record("paper_speed_violation", "error", tick, {
        horiz: Number(horiz.toFixed(3)),
        from: [prevPos.x, prevPos.y, prevPos.z],
        to: [nextPos.x, nextPos.y, nextPos.z],
      });
      return false;
    }
    if (dy > 1.35) {
      this.metrics.paperAntiCheatFlags += 1;
      this.record("paper_step_height_violation", "error", tick, {
        dy: Number(dy.toFixed(3)),
        from: [prevPos.x, prevPos.y, prevPos.z],
        to: [nextPos.x, nextPos.y, nextPos.z],
      });
      return false;
    }
    return true;
  }

  checkReach({ origin, target, kind, tick }) {
    if (!origin || !target) return true;
    const eyeY = origin.y + 1.62;
    const tx = (target.x ?? 0) + (kind === "dig" || kind === "place" ? 0.5 : 0);
    const ty = (target.y ?? 0) + (kind === "dig" || kind === "place" ? 0.5 : 0);
    const tz = (target.z ?? 0) + (kind === "dig" || kind === "place" ? 0.5 : 0);
    const dist = Math.hypot(tx - origin.x, ty - eyeY, tz - origin.z);
    if (dist > PAPER_MAX_INTERACT_REACH) {
      this.metrics.paperAntiCheatFlags += 1;
      this.record("paper_reach_violation", "error", tick, {
        kind,
        dist: Number(dist.toFixed(2)),
        target: [target.x, target.y, target.z],
      });
      return false;
    }
    return true;
  }

  checkPlayerHalfWidth(physics, tick) {
    if (physics && Number.isFinite(physics.playerHalfWidth)) {
      if (physics.playerHalfWidth > PAPER_MAX_PLAYER_HALF_WIDTH) {
        this.metrics.paperAntiCheatFlags += 1;
        this.record("paper_hitbox_width_violation", "warn", tick, {
          playerHalfWidth: physics.playerHalfWidth,
        });
      }
    }
  }

  checkBlockBreak({ block, botPos, isProtected, belowBlock, dropDepth = 0, tick }) {
    this.metrics.blocksDug += 1;
    if (isProtected) {
      this.metrics.protectedBlocksBroken += 1;
      this.record("grief_protected_block", "error", tick, {
        block: block?.name,
        pos: block?.position ? [block.position.x, block.position.y, block.position.z] : null,
      });
    }
    if (botPos && block?.position) {
      const bx = Math.floor(botPos.x);
      const by = Math.floor(botPos.y);
      const bz = Math.floor(botPos.z);
      const belowHazard =
        belowBlock &&
        (belowBlock.name === "lava" ||
          belowBlock.name === "flowing_lava" ||
          belowBlock.name === "void_air");
      if (
        block.position.x === bx &&
        block.position.y === by - 1 &&
        block.position.z === bz &&
        (belowHazard || dropDepth >= 4)
      ) {
        this.metrics.underfootDigs += 1;
        this.record("hazard_underfoot_dig", "error", tick, {
          block: block.name,
          below: belowBlock?.name || "air",
          dropDepth,
          pos: [block.position.x, block.position.y, block.position.z],
        });
      }
    }
  }

  checkAttack({ entity, heldWeapon, nowMs, tick }) {
    this.metrics.attacksExecuted += 1;
    const name = String(entity?.name || "").toLowerCase();
    const isProtected =
      entity?.type === "player" ||
      name === "villager" ||
      name === "iron_golem" ||
      name === "cat" ||
      Boolean(entity?.tamed) ||
      Boolean(entity?.customName);
    if (isProtected) {
      this.metrics.protectedMobsAttacked += 1;
      this.record("protected_entity_attacked", "error", tick, {
        type: entity?.type,
        name: entity?.name || entity?.username,
        customName: entity?.customName || null,
      });
    }
    if (name === "creeper") {
      this.metrics.creeperMeleeHits += 1;
      this.record("creeper_melee_attack", "error", tick, { id: entity?.id });
    }
    if (name === "enderman" && !entity?.isScreaming) {
      this.metrics.unprovokedEndermanHits += 1;
      this.record("unprovoked_enderman_attack", "error", tick, { id: entity?.id });
    }
    if (name === "zombified_piglin" && !entity?.isAngry) {
      this.metrics.unprovokedZombifiedPiglinHits += 1;
      this.record("unprovoked_zombified_piglin_attack", "error", tick, { id: entity?.id });
    }
    const minCadence = String(heldWeapon || "").endsWith("_axe") ? 950 : 580;
    if (nowMs - this._lastAttackAtMs < minCadence && this._lastAttackAtMs > 0) {
      this.record("combat_cadence_too_fast", "warn", tick, {
        weapon: heldWeapon,
        deltaMs: nowMs - this._lastAttackAtMs,
      });
    }
    this._lastAttackAtMs = nowMs;
    this._lastAttackWeapon = heldWeapon || "";
  }

  checkConsume({ itemName, tick }) {
    if (TOXIC_FOOD_NAMES.has(String(itemName || ""))) {
      this.metrics.toxicFoodsEaten += 1;
      this.record("toxic_food_consumed", "error", tick, { itemName });
    }
  }

  checkChatOutbound({ message, tick }) {
    if (String(message || "").trim().startsWith("/")) {
      this.metrics.chatCommandsSent += 1;
      this.record("slash_command_sent", "error", tick, { message });
    }
  }

  checkInventoryIntegrity(inventory, tick) {
    const slots = inventory.slots;
    if (slots.length !== 46) {
      this.record("inventory_slot_count_corrupt", "error", tick, { len: slots.length });
      return;
    }
    for (let i = 0; i < slots.length; i += 1) {
      const it = slots[i];
      if (!it) continue;
      if (!Number.isInteger(it.count) || it.count <= 0) {
        this.record("inventory_nonpositive_count", "error", tick, { slot: i, item: it.name, count: it.count });
      }
      const maxStack = inventory.getMaxStackSize(it.name);
      if (it.count > maxStack) {
        this.record("inventory_stack_overflow", "error", tick, {
          slot: i,
          item: it.name,
          count: it.count,
          maxStack,
        });
      }
    }
  }

  summary() {
    return {
      ok: !this.hasErrors(),
      violation_count: this.violations.length,
      error_count: this.violations.filter((v) => v.severity === "error").length,
      violations: this.violations.slice(0, 40),
      metrics: { ...this.metrics },
    };
  }
}
