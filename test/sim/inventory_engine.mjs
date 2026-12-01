/**
 * Real 46-slot Mineflayer Inventory & Equipment engine with vanilla stack sizes,
 * armor defense points, hotbar/offhand sync, and conservation guarantees.
 */
import { getSimRegistry } from "./recipe_engine.mjs";

const ARMOR_DEFENSE = Object.freeze({
  leather_helmet: 1,
  leather_chestplate: 3,
  leather_leggings: 2,
  leather_boots: 1,
  golden_helmet: 2,
  golden_chestplate: 5,
  golden_leggings: 3,
  golden_boots: 1,
  chainmail_helmet: 2,
  chainmail_chestplate: 5,
  chainmail_leggings: 4,
  chainmail_boots: 1,
  iron_helmet: 2,
  iron_chestplate: 6,
  iron_leggings: 5,
  iron_boots: 2,
  diamond_helmet: 3,
  diamond_chestplate: 8,
  diamond_leggings: 6,
  diamond_boots: 3,
  netherite_helmet: 3,
  netherite_chestplate: 8,
  netherite_leggings: 6,
  netherite_boots: 3,
  turtle_helmet: 2,
});

const EQUIP_DEST_SLOT = Object.freeze({
  head: 5,
  torso: 6,
  legs: 7,
  feet: 8,
  "off-hand": 45,
});

export class SimInventory {
  constructor(registry = getSimRegistry()) {
    this.registry = registry;
    this.slots = new Array(46).fill(null);
    this.quickBarSlot = 0; // 0..8 -> slots 36..44
    this.inventoryStart = 9;
    this.inventoryEnd = 45;
    this.hotbarStart = 36;
  }

  getMaxStackSize(name) {
    const def = this.registry.itemsByName[name];
    return Number(def?.stackSize) || 64;
  }

  makeItem(name, count = 1, extra = {}) {
    const def = this.registry.itemsByName[name];
    if (!def) {
      throw new Error(`unknown_mc_item:${name}`);
    }
    return {
      type: def.id,
      id: def.id,
      name: def.name,
      count: Math.max(1, Math.floor(count)),
      metadata: 0,
      slot: -1,
      nbt: extra.nbt ?? null,
      displayName: extra.displayName ?? def.displayName,
      customName: extra.customName ?? undefined,
    };
  }

  _reindexSlots() {
    for (let i = 0; i < 46; i += 1) {
      if (this.slots[i]) this.slots[i].slot = i;
    }
  }

  getHeldItem() {
    return this.slots[36 + this.quickBarSlot] ?? null;
  }

  getEntityEquipment() {
    // Mineflayer entity.equipment: [mainHand, offHand, feet, legs, torso, head]
    return [
      this.getHeldItem(),
      this.slots[45] ?? null,
      this.slots[8] ?? null,
      this.slots[7] ?? null,
      this.slots[6] ?? null,
      this.slots[5] ?? null,
    ];
  }

  getArmorDefensePoints() {
    let total = 0;
    for (const idx of [5, 6, 7, 8]) {
      const it = this.slots[idx];
      if (it?.name && ARMOR_DEFENSE[it.name]) {
        total += ARMOR_DEFENSE[it.name];
      }
    }
    return total;
  }

  items() {
    const out = [];
    for (let i = 9; i < 45; i += 1) {
      if (this.slots[i] && this.slots[i].count > 0) out.push(this.slots[i]);
    }
    return out;
  }

  emptySlotCount() {
    let free = 0;
    for (let i = 9; i < 45; i += 1) {
      if (!this.slots[i]) free += 1;
    }
    return free;
  }

  countByName(name) {
    let total = 0;
    for (let i = 9; i < 45; i += 1) {
      if (this.slots[i]?.name === name) total += this.slots[i].count;
    }
    return total;
  }

  countById(typeId) {
    let total = 0;
    for (let i = 9; i < 45; i += 1) {
      if (this.slots[i]?.type === typeId) total += this.slots[i].count;
    }
    return total;
  }

  /**
   * Add up to `qty` of `name` respecting real stack sizes and 36-slot capacity.
   * Returns amount actually added (remaining stays unpicked on ground).
   */
  addItem(name, qty = 1, extra = {}) {
    let rem = Math.max(0, Math.floor(qty));
    if (rem === 0) return 0;
    const maxStack = this.getMaxStackSize(name);
    let added = 0;

    // 1. Merge into existing partial stacks (hotbar first 36..44, then 9..35)
    const order = [];
    for (let i = 36; i < 45; i += 1) order.push(i);
    for (let i = 9; i < 36; i += 1) order.push(i);

    if (maxStack > 1 && !extra.displayName && !extra.nbt) {
      for (const idx of order) {
        if (rem <= 0) break;
        const slot = this.slots[idx];
        if (slot && slot.name === name && !slot.nbt && slot.count < maxStack) {
          const put = Math.min(rem, maxStack - slot.count);
          slot.count += put;
          rem -= put;
          added += put;
        }
      }
    }

    // 2. Fill empty slots
    for (const idx of order) {
      if (rem <= 0) break;
      if (!this.slots[idx]) {
        const put = Math.min(rem, maxStack);
        const item = this.makeItem(name, put, extra);
        item.slot = idx;
        this.slots[idx] = item;
        rem -= put;
        added += put;
      }
    }

    this._reindexSlots();
    return added;
  }

  canFit(name, qty = 1) {
    let rem = Math.max(1, Math.floor(qty));
    const maxStack = this.getMaxStackSize(name);
    for (let i = 9; i < 45 && rem > 0; i += 1) {
      const s = this.slots[i];
      if (!s) {
        rem -= maxStack;
      } else if (s.name === name && s.count < maxStack) {
        rem -= maxStack - s.count;
      }
    }
    return rem <= 0;
  }

  consumeById(typeId, qty = 1) {
    let rem = Math.max(0, Math.floor(qty));
    if (this.countById(typeId) < rem) {
      throw new Error(`insufficient_item_id:${typeId}`);
    }
    for (let i = 9; i < 45 && rem > 0; i += 1) {
      const s = this.slots[i];
      if (s && s.type === typeId) {
        const take = Math.min(s.count, rem);
        s.count -= take;
        rem -= take;
        if (s.count <= 0) this.slots[i] = null;
      }
    }
    this._reindexSlots();
  }

  consumeByName(name, qty = 1) {
    const def = this.registry.itemsByName[name];
    if (!def) throw new Error(`unknown_mc_item:${name}`);
    this.consumeById(def.id, qty);
  }

  consumeFromSlot(slotIdx, qty = 1) {
    const s = this.slots[slotIdx];
    if (!s || s.count < qty) {
      throw new Error(`insufficient_slot:${slotIdx}`);
    }
    s.count -= qty;
    if (s.count <= 0) this.slots[slotIdx] = null;
    this._reindexSlots();
  }

  equip(itemOrType, dest = "hand") {
    let srcIdx = -1;
    if (typeof itemOrType === "number") {
      srcIdx = this.slots.findIndex((s, idx) => idx >= 9 && idx < 45 && s?.type === itemOrType);
    } else if (itemOrType && typeof itemOrType === "object") {
      srcIdx = this.slots.findIndex((s, idx) => idx >= 9 && idx < 45 && s === itemOrType);
      if (srcIdx === -1) {
        srcIdx = this.slots.findIndex(
          (s, idx) =>
            idx >= 9 &&
            idx < 45 &&
            s &&
            (s.type === itemOrType.type || s.name === itemOrType.name),
        );
      }
    }

    if (dest === "hand") {
      if (srcIdx === -1) {
        // Already held or missing
        const held = this.getHeldItem();
        if (held && (held === itemOrType || held.name === itemOrType?.name)) return;
        throw new Error(`equip_item_not_found:${itemOrType?.name ?? itemOrType}`);
      }
      if (srcIdx >= 36 && srcIdx < 45) {
        this.quickBarSlot = srcIdx - 36;
      } else {
        const targetHotbar = 36 + this.quickBarSlot;
        const prev = this.slots[targetHotbar];
        this.slots[targetHotbar] = this.slots[srcIdx];
        this.slots[srcIdx] = prev;
      }
      this._reindexSlots();
      return;
    }

    const destIdx = EQUIP_DEST_SLOT[dest];
    if (destIdx === undefined) {
      throw new Error(`invalid_equip_dest:${dest}`);
    }
    if (srcIdx === -1) {
      if (this.slots[destIdx] && this.slots[destIdx].name === itemOrType?.name) return;
      throw new Error(`equip_item_not_found:${itemOrType?.name ?? itemOrType}`);
    }
    const prev = this.slots[destIdx];
    this.slots[destIdx] = this.slots[srcIdx];
    this.slots[srcIdx] = prev;
    this._reindexSlots();
  }

  drainAllItems() {
    const dropped = [];
    for (let i = 5; i < 46; i += 1) {
      if (this.slots[i] && this.slots[i].count > 0) {
        dropped.push({ name: this.slots[i].name, count: this.slots[i].count });
        this.slots[i] = null;
      }
    }
    return dropped;
  }

  snapshotCounts() {
    const counts = {};
    for (let i = 5; i < 46; i += 1) {
      const it = this.slots[i];
      if (!it || it.count <= 0) continue;
      counts[it.name] = (counts[it.name] || 0) + it.count;
    }
    return counts;
  }

  toMineflayerInventory() {
    return {
      inventoryStart: this.inventoryStart,
      inventoryEnd: this.inventoryEnd,
      hotbarStart: this.hotbarStart,
      slots: this.slots,
      items: () => this.items(),
      emptySlotCount: () => this.emptySlotCount(),
    };
  }
}
