/**
 * Stateful Entity, Item Drop Physics, Hostile/Passive/Protected Mob AI,
 * Companion Player, Vitals, Hazard Damage, and Death/Respawn Simulation.
 */
import vec3 from "vec3";

const PASSIVE_LOOT = Object.freeze({
  cow: [{ name: "beef", count: 2 }],
  pig: [{ name: "porkchop", count: 2 }],
  sheep: [
    { name: "mutton", count: 2 },
    { name: "white_wool", count: 1 },
  ],
  chicken: [{ name: "chicken", count: 1 }],
  rabbit: [{ name: "rabbit", count: 1 }],
  mooshroom: [{ name: "beef", count: 2 }],
});

const HOSTILE_LOOT = Object.freeze({
  zombie: [{ name: "rotten_flesh", count: 1 }],
  skeleton: [{ name: "bone", count: 1 }],
  spider: [{ name: "string", count: 1 }],
  creeper: [{ name: "gunpowder", count: 1 }],
  enderman: [{ name: "ender_pearl", count: 2 }],
  drowned: [{ name: "rotten_flesh", count: 1 }],
  blaze: [{ name: "blaze_rod", count: 2 }],
});

const DEFAULT_MOB_HP = Object.freeze({
  cow: 10,
  pig: 10,
  sheep: 8,
  chicken: 4,
  rabbit: 3,
  zombie: 20,
  husk: 20,
  skeleton: 20,
  stray: 20,
  creeper: 20,
  spider: 16,
  drowned: 20,
  enderman: 40,
  villager: 20,
  iron_golem: 100,
  wolf: 20,
  cat: 10,
  piglin_brute: 50,
  piglin: 16,
  zombified_piglin: 20,
  wither_skeleton: 20,
  magma_cube: 16,
  warden: 500,
  ravager: 100,
  blaze: 20,
  ghast: 10,
  hoglin: 40,
  phantom: 20,
  shulker: 30,
  pillager: 24,
  vindicator: 24,
  witch: 26,
  silverfish: 8,
  guardian: 30,
});

export class SimEntityEngine {
  constructor(world, clock, invariants, { portalDwellTicks = 1 } = {}) {
    this.world = world;
    this.clock = clock;
    this.invariants = invariants;
    this.portalDwellTicks = Math.max(1, Math.floor(portalDwellTicks || 1));
    this._nextEntityId = 100;
    this.entities = {}; // id -> entity
    this.players = {}; // username -> { username, entity }
    this._regenTickAccum = 0;
    this._hazardTickAccum = 0;
    this._oxygenTickAccum = 0;
    this._burnTicks = 0;
    this._portalDwellCount = 0;
  }

  reset(botEntity) {
    this.entities = { 0: botEntity };
    this.players = {};
    this._regenTickAccum = 0;
    this._hazardTickAccum = 0;
    this._oxygenTickAccum = 0;
    this._burnTicks = 0;
    this._portalDwellCount = 0;
  }

  allocId() {
    this._nextEntityId += 1;
    return this._nextEntityId;
  }

  spawnMob({
    name,
    pos,
    health = null,
    equipment = [],
    customName = undefined,
    tamed = false,
    owner = undefined,
    isScreaming = false,
    metadata = null,
    bot = null,
  }) {
    const id = this.allocId();
    const p = vec3(pos.x, pos.y, pos.z);
    const meta = Array.isArray(metadata) ? metadata.slice() : new Array(21).fill(null);
    if (customName) meta[2] = JSON.stringify({ text: customName });
    if (name === "enderman") meta[18] = Boolean(isScreaming);
    const ent = {
      id,
      name,
      type: "mob",
      position: p,
      velocity: vec3(0, 0, 0),
      health: health ?? DEFAULT_MOB_HP[name] ?? 20,
      maxHealth: health ?? DEFAULT_MOB_HP[name] ?? 20,
      equipment: equipment.slice(),
      customName,
      tamed,
      owner,
      isScreaming: Boolean(isScreaming),
      isAngry: false,
      metadata: meta,
      _attackCooldownTicks: 0,
      _fuseTicks: 0,
    };
    this.entities[id] = ent;
    if (bot) bot.emit("entitySpawn", ent);
    return ent;
  }

  spawnPlayer({ username, pos, bot = null }) {
    const id = this.allocId();
    const ent = {
      id,
      type: "player",
      username,
      name: "player",
      position: vec3(pos.x, pos.y, pos.z),
      velocity: vec3(0, 0, 0),
      health: 20,
      receivedItems: [],
    };
    const playerRecord = { username, entity: ent };
    this.entities[id] = ent;
    this.players[username] = playerRecord;
    if (bot) {
      bot.emit("playerJoined", playerRecord);
      bot.emit("entitySpawn", ent);
    }
    return playerRecord;
  }

  removePlayer(username, bot = null) {
    const rec = this.players[username];
    if (!rec) return;
    delete this.entities[rec.entity.id];
    delete this.players[username];
    if (bot) bot.emit("playerLeft", rec);
  }

  /**
   * Spawn a real item drop entity with scatter + gravity onto solid ground.
   */
  spawnItemDrop({
    pos,
    itemName,
    count = 1,
    scatter = null,
    pickupDelayTicks = 2,
    ttlTicks = 6000,
    bot = null,
  }) {
    const id = this.allocId();
    const ox = scatter ? scatter.x : (this.clock.rng() - 0.5) * 0.4;
    const oz = scatter ? scatter.z : (this.clock.rng() - 0.5) * 0.4;
    const rawX = pos.x + ox;
    const rawZ = pos.z + oz;
    const landY = this.world.findGroundY(rawX, pos.y + 0.5, rawZ);
    const dropPos = vec3(rawX, landY, rawZ);
    const ent = {
      id,
      name: "item",
      type: "object",
      position: dropPos,
      velocity: vec3(0, 0, 0),
      _dropItem: itemName,
      _dropCount: Math.max(1, Math.floor(count)),
      _pickupDelayTicks: Math.max(0, Math.floor(pickupDelayTicks)),
      _ttlTicks: ttlTicks,
    };
    this.entities[id] = ent;
    this.invariants.metrics.dropsSpawned += 1;
    if (bot) bot.emit("entitySpawn", ent);
    return ent;
  }

  applyBotDamage(bot, inventory, amount, attacker = null, { unblockable = false } = {}) {
    if (!bot || bot.health <= 0) return 0;
    let dmg = Math.max(0, Number(amount) || 0);
    if (!unblockable) {
      const armor = inventory.getArmorDefensePoints();
      // Standard Minecraft armor damage reduction approximation (4% per armor point, capped at 80%)
      dmg = dmg * (1 - Math.min(0.8, armor * 0.04));
    }
    if (dmg <= 0) return 0;
    bot.health = Math.max(0, Number((bot.health - dmg).toFixed(2)));
    bot.emit("health");
    bot.emit("entityHurt", bot.entity);
    bot.emit("hurt", attacker || null);
    if (bot.health <= 0) {
      this._handleBotDeath(bot, inventory);
    }
    return dmg;
  }

  _handleBotDeath(bot, inventory) {
    this.invariants.metrics.deaths += 1;
    const deathPos = bot.entity.position.clone();
    const dropped = inventory.drainAllItems();
    for (const d of dropped) {
      this.spawnItemDrop({
        pos: deathPos,
        itemName: d.name,
        count: d.count,
        pickupDelayTicks: 4,
        bot,
      });
    }
    bot._syncHeldAndEquipment();
    bot.emit("death");

    // Respawn at world/bed spawn point
    this.world.dimension = this.world.spawnPoint.dimension;
    bot.game.dimension = this.world.spawnPoint.dimension;
    bot.entity.position = this.world.spawnPoint.pos.clone();
    bot.health = 20;
    bot.food = 20;
    bot.oxygenLevel = 20;
    this._burnTicks = 0;
    bot.emit("respawn");
    bot.emit("spawn");
    bot.emit("health");
  }

  handleBotAttackEntity(bot, entity, heldWeaponName) {
    const weaponDmg =
      {
        netherite_sword: 8,
        diamond_sword: 7,
        iron_sword: 6,
        stone_sword: 5,
        wooden_sword: 4,
        netherite_axe: 10,
        diamond_axe: 9,
        iron_axe: 9,
        stone_axe: 9,
        wooden_axe: 7,
      }[heldWeaponName] || 2;

    if (entity.name === "enderman") {
      entity.isScreaming = true;
      if (Array.isArray(entity.metadata)) entity.metadata[18] = true;
    }
    if (entity.name === "zombified_piglin" || entity.name === "piglin") {
      entity.isAngry = true;
    }
    entity.health = (entity.health ?? 10) - weaponDmg;
    bot.emit("entityHurt", entity);
    if (entity.health <= 0) {
      const deathPos = entity.position.clone();
      delete this.entities[entity.id];
      const loot = PASSIVE_LOOT[entity.name] || HOSTILE_LOOT[entity.name] || [];
      for (const drop of loot) {
        this.spawnItemDrop({
          pos: deathPos,
          itemName: drop.name,
          count: drop.count,
          pickupDelayTicks: 1,
          bot,
        });
      }
    }
  }

  _checkEndermanStare(bot, enderman) {
    if (enderman.isScreaming) return;
    const origin = bot.entity?.position;
    if (!origin || !enderman.position) return;
    const dx = enderman.position.x - origin.x;
    const dy = enderman.position.y + 2.5 - (origin.y + 1.62);
    const dz = enderman.position.z - origin.z;
    const dist = Math.hypot(dx, dy, dz);
    if (dist > 24 || dist < 0.2) return;
    const yaw = bot.entity.yaw ?? 0;
    const pitch = bot.entity.pitch ?? 0;
    const cosP = Math.cos(pitch);
    const lx = -Math.sin(yaw) * cosP;
    const ly = Math.sin(pitch);
    const lz = -Math.cos(yaw) * cosP;
    const dot = (dx * lx + dy * ly + dz * lz) / dist;
    if (dot >= 0.985) {
      enderman._stareTicks = (enderman._stareTicks || 0) + 1;
      if (enderman._stareTicks >= 2) {
        enderman.isScreaming = true;
        if (Array.isArray(enderman.metadata)) enderman.metadata[18] = true;
      }
    } else {
      enderman._stareTicks = 0;
    }
  }

  _hasPickupLineOfSight(botPos, dropPos) {
    const mid = vec3(
      (botPos.x + dropPos.x) / 2,
      Math.max(botPos.y, dropPos.y) + 0.5,
      (botPos.z + dropPos.z) / 2,
    );
    return !this.world.isSolidAt(mid.x, mid.y, mid.z);
  }

  tick(bot, inventory) {
    if (!bot?.entity?.position) return;
    const botPos = bot.entity.position;

    // 1. Update item drops (gravity + pickup delay + real proximity pickup)
    for (const [eid, ent] of Object.entries(this.entities)) {
      if (!ent || ent.name !== "item") continue;
      if (ent._pickupDelayTicks > 0) ent._pickupDelayTicks -= 1;
      ent._ttlTicks -= 1;
      if (ent._ttlTicks <= 0) {
        delete this.entities[eid];
        continue;
      }
      // Keep resting on ground
      const groundY = this.world.findGroundY(ent.position.x, ent.position.y, ent.position.z);
      if (groundY < ent.position.y) {
        ent.position.y = Math.max(groundY, ent.position.y - 0.5);
      }

      // Companion player pickup (e.g. mc.give)
      let pickedByPlayer = false;
      for (const pl of Object.values(this.players)) {
        if (!pl?.entity?.position) continue;
        const pDist = Math.hypot(
          pl.entity.position.x - ent.position.x,
          pl.entity.position.z - ent.position.z,
        );
        if (pDist <= 2.2 && Math.abs(pl.entity.position.y - ent.position.y) <= 1.8) {
          pl.entity.receivedItems.push({ name: ent._dropItem, count: ent._dropCount });
          delete this.entities[eid];
          pickedByPlayer = true;
          break;
        }
      }
      if (pickedByPlayer) continue;

      if (ent._pickupDelayTicks > 0) continue;
      const horiz = Math.hypot(botPos.x - ent.position.x, botPos.z - ent.position.z);
      const vert = Math.abs(botPos.y - ent.position.y);
      if (horiz <= 1.65 && vert <= 1.35 && this._hasPickupLineOfSight(botPos, ent.position)) {
        const added = inventory.addItem(ent._dropItem, ent._dropCount);
        if (added > 0) {
          this.invariants.metrics.dropsPickedUp += 1;
          ent._dropCount -= added;
          bot._syncHeldAndEquipment();
          if (ent._dropCount <= 0) {
            delete this.entities[eid];
          }
        }
      }
    }

    // 2. Hostile mob AI & attacks
    for (const [eid, ent] of Object.entries(this.entities)) {
      if (!ent || ent.type !== "mob") continue;
      if (ent._attackCooldownTicks > 0) ent._attackCooldownTicks -= 1;
      const dx = botPos.x - ent.position.x;
      const dz = botPos.z - ent.position.z;
      const dy = botPos.y - ent.position.y;
      const dist = Math.hypot(dx, dy, dz);

      if (ent.name === "enderman") {
        this._checkEndermanStare(bot, ent);
        if (!ent.isScreaming) continue;
      }

      if (ent.name === "creeper") {
        if (dist <= 3.0) {
          ent._fuseTicks += 1;
          if (ent._fuseTicks >= 15) {
            // Creeper detonates!
            this.invariants.metrics.creeperExplosions += 1;
            const blastDmg = Math.max(4, Math.round(22 * Math.max(0, 1 - dist / 6.5)));
            this.applyBotDamage(bot, inventory, blastDmg, ent);
            delete this.entities[eid];
          }
        } else if (dist > 6.5) {
          ent._fuseTicks = 0;
        } else if (dist <= 14) {
          const step = Math.min(0.18, dist - 2.4);
          if (step > 0) {
            ent.position.x += (dx / dist) * step;
            ent.position.z += (dz / dist) * step;
          }
        }
        continue;
      }

      if (ent.name === "zombified_piglin" && !ent.isAngry) {
        continue;
      }

      if (ent.name === "piglin" && !ent.isAngry) {
        const wearingGold = [5, 6, 7, 8].some((idx) =>
          String(inventory.slots[idx]?.name || "").startsWith("golden_"),
        );
        if (wearingGold) continue;
      }

      if (ent.name === "skeleton" || ent.name === "stray" || ent.name === "pillager" || ent.name === "blaze" || ent.name === "ghast") {
        const range = ent.name === "ghast" ? 28 : 16;
        if (dist <= range && ent._attackCooldownTicks === 0) {
          ent._attackCooldownTicks = ent.name === "ghast" ? 20 : 12;
          if (bot._shieldRaised && ent.name !== "ghast") {
            this.invariants.metrics.shieldBlocks += 1;
          } else {
            const dmg = ent.name === "ghast" ? 6 : ent.name === "blaze" ? 5 : 4;
            if (ent.name === "piglin") {
            this.invariants.metrics.piglinAggroHits += 1;
          }
          this.applyBotDamage(bot, inventory, dmg, ent);
          }
        }
        continue;
      }

      if (ent.name === "drowned") {
        const hasTrident =
          Array.isArray(ent.equipment) &&
          ent.equipment.some((eq) => String(eq?.name || "").includes("trident"));
        if (hasTrident && dist <= 15 && ent._attackCooldownTicks === 0) {
          ent._attackCooldownTicks = 14;
          if (bot._shieldRaised) {
            this.invariants.metrics.shieldBlocks += 1;
          } else {
            this.applyBotDamage(bot, inventory, 8, ent);
          }
        } else if (!hasTrident && dist <= 2.3 && ent._attackCooldownTicks === 0) {
          ent._attackCooldownTicks = 10;
          this.applyBotDamage(bot, inventory, 3, ent);
        }
        continue;
      }

      if (
        ent.name === "zombie" ||
        ent.name === "husk" ||
        ent.name === "spider" ||
        (ent.name === "enderman" && ent.isScreaming) ||
        ent.name === "piglin_brute" ||
        ent.name === "piglin" ||
        (ent.name === "zombified_piglin" && ent.isAngry) ||
        ent.name === "wither_skeleton" ||
        ent.name === "hoglin" ||
        ent.name === "magma_cube" ||
        ent.name === "vindicator" ||
        ent.name === "phantom" ||
        ent.name === "silverfish" ||
        ent.name === "warden" ||
        ent.name === "ravager"
      ) {
        if (dist > 2.2 && dist <= 14) {
          const speed = ent.name === "enderman" ? 0.3 : 0.18;
          const step = Math.min(speed, dist - 1.8);
          ent.position.x += (dx / dist) * step;
          ent.position.z += (dz / dist) * step;
          ent.position.y = this.world.findGroundY(ent.position.x, ent.position.y + 1, ent.position.z);
        } else if (dist <= 2.3 && ent._attackCooldownTicks === 0) {
          ent._attackCooldownTicks = 10;
          const dmg =
            ent.name === "enderman"
              ? 7
              : ent.name === "piglin_brute" || ent.name === "wither_skeleton" || ent.name === "hoglin"
                ? 8
                : 3;
          if (ent.name === "piglin") {
            this.invariants.metrics.piglinAggroHits += 1;
          }
          this.applyBotDamage(bot, inventory, dmg, ent);
        }
      }
    }

    // 3. Environmental hazards: gravity/fall damage, water buoyancy/oxygen, lava/fire, portal switch
    const feetBlk = this.world.getRawBlock(botPos.x, botPos.y, botPos.z);
    const headBlk = this.world.getRawBlock(botPos.x, botPos.y + 1.4, botPos.z);
    const underBlk = this.world.getRawBlock(botPos.x, botPos.y - 0.5, botPos.z);
    const inWater = feetBlk.name === "water" || feetBlk.name === "flowing_water";
    bot.entity.isInWater = inWater;

    if (!inWater && !bot._midAirJump) {
      const groundY = this.world.findGroundY(botPos.x, botPos.y - 0.01, botPos.z);
      if (botPos.y > groundY + 0.05) {
        const drop = botPos.y - groundY;
        const stepFall = Math.min(drop, 2.0);
        bot._fallStartY = bot._fallStartY ?? botPos.y;
        bot.entity.position.y = Number((botPos.y - stepFall).toFixed(3));
        if (bot.entity.position.y <= groundY + 0.05) {
          bot.entity.position.y = groundY;
          bot.entity.onGround = true;
          const totalFall = (bot._fallStartY ?? groundY) - groundY;
          bot._fallStartY = null;
          if (totalFall > 3.5) {
            this.applyBotDamage(bot, inventory, Math.floor(totalFall - 3), null, { unblockable: true });
          }
        } else {
          bot.entity.onGround = false;
        }
      } else {
        bot.entity.onGround = true;
        bot._fallStartY = null;
      }
    } else {
      bot.entity.onGround = false;
      bot._fallStartY = null;
    }

    if (inWater) {
      if (bot._controlStates.jump) {
        bot.entity.position.y = Math.min(bot.entity.position.y + 0.35, 64.0);
        bot.oxygenLevel = 20;
      } else if (headBlk.name === "water" || headBlk.name === "flowing_water") {
        this._oxygenTickAccum += 1;
        if (this._oxygenTickAccum >= 2) {
          this._oxygenTickAccum = 0;
          bot.oxygenLevel = Math.max(0, (bot.oxygenLevel ?? 20) - 2);
          if (bot.oxygenLevel === 0) {
            this.applyBotDamage(bot, inventory, 2, null, { unblockable: true });
          }
        }
      }
    } else {
      bot.oxygenLevel = 20;
      this._oxygenTickAccum = 0;
    }

    if (
      feetBlk.name === "lava" ||
      feetBlk.name === "flowing_lava" ||
      underBlk.name === "lava"
    ) {
      this._burnTicks = 20;
      this._hazardTickAccum += 1;
      if (this._hazardTickAccum >= 4) {
        this._hazardTickAccum = 0;
        this.applyBotDamage(bot, inventory, 4, null);
      }
    } else if (feetBlk.name === "fire" || underBlk.name === "magma_block") {
      this._hazardTickAccum += 1;
      if (this._hazardTickAccum >= 6) {
        this._hazardTickAccum = 0;
        this.applyBotDamage(bot, inventory, 1, null);
      }
    } else if (this._burnTicks > 0) {
      this._burnTicks -= 1;
      if (this._burnTicks % 8 === 0) {
        this.applyBotDamage(bot, inventory, 1, null);
      }
    }

    // Additional hazards: suffocation, powder_snow, cactus, sweet_berry_bush, void_fall
    if (botPos.y < -64) {
      this.applyBotDamage(bot, inventory, 4, null, { unblockable: true });
    } else if (this.world.isSolidAt(botPos.x, botPos.y + 1.4, botPos.z)) {
      this._hazardTickAccum += 1;
      if (this._hazardTickAccum >= 4) {
        this._hazardTickAccum = 0;
        this.applyBotDamage(bot, inventory, 1, null, { unblockable: true });
      }
    } else if (
      feetBlk.name === "powder_snow" ||
      feetBlk.name === "cactus" ||
      feetBlk.name === "sweet_berry_bush"
    ) {
      this._hazardTickAccum += 1;
      if (this._hazardTickAccum >= 6) {
        this._hazardTickAccum = 0;
        this.applyBotDamage(bot, inventory, 1, null);
      }
    }

    // 4. Nether portal dimension transition (supports real-Paper multi-tick portal dwell!)
    if (feetBlk.name === "nether_portal") {
      this._portalDwellCount += 1;
      if (this._portalDwellCount >= this.portalDwellTicks) {
        this._portalDwellCount = 0;
        const targetDim = this.world.dimension === "overworld" ? "the_nether" : "overworld";
        this.world.dimension = targetDim;
        bot.game.dimension = targetDim;
        bot.entity.position =
          targetDim === "the_nether" ? vec3(2.5, 64, 1.5) : vec3(9.5, 64, 1.5);
        this.invariants.metrics.portalTransitions += 1;
        bot.emit("respawn");
        bot.emit("spawn");
      }
    } else {
      this._portalDwellCount = 0;
    }

    // 5. Natural HP regeneration (only when food >= 18; drains saturation first like vanilla MC)
    this._regenTickAccum += 1;
    if (this._regenTickAccum >= 4) {
      this._regenTickAccum = 0;
      if (bot.food >= 18 && bot.health > 0 && bot.health < 20) {
        bot.health = Math.min(20, bot.health + 1);
        if ((bot.foodSaturation ?? 0) >= 1.5) {
          bot.foodSaturation = Math.max(0, Number(((bot.foodSaturation ?? 0) - 1.5).toFixed(2)));
        } else {
          bot.food = Math.max(0, Number((bot.food - 0.5).toFixed(2)));
        }
        bot.emit("health");
      } else if (bot.food <= 0 && bot.health > 1) {
        this.applyBotDamage(bot, inventory, 1, null, { unblockable: true });
      }
    }
  }
}
