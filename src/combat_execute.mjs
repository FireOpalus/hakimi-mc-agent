import vec3 from "vec3";
import pathfinderPkg from "mineflayer-pathfinder";
import { normalizeCanonicalItemId } from "./protocol.mjs";
import { MOVEMENT_PROFILES } from "./navigation.mjs";
import {
  equipBestWeapon,
  extractCanonicalItemName,
  getInventoryItems,
  getWeaponAttackCooldownMs,
} from "./survival.mjs";
import {
  ARROW_ITEM_NAMES,
  AVOID_ALWAYS_MOBS,
  CREEPER_SAFE_DISTANCE,
  HOSTILE_MOBS,
  MELEE_REACH,
  PROTECTED_ENTITIES,
  RANGED_PREFERRED_TARGETS,
  RANGED_WEAPON_NAMES,
  RETREAT_HEALTH_THRESHOLD,
  createCombatState,
  distanceBetween,
  getEntityTrackingKey,
  isTamedOrOwnedEntity,
} from "./combat_constants.mjs";
import {
  classifyCombatEntity,
  isEndermanProvoked,
  isPiglinHostile,
  isZombifiedPiglinProvoked,
} from "./combat_entities.mjs";
import {
  findNearestAnyHostile,
  findNearestCreeper,
  isEntityOccludedForThreat,
} from "./combat_threats.mjs";
import { applyNoDigMovements, computeRetreatTarget, lowerShield } from "./combat_defense.mjs";

const { goals } = pathfinderPkg;
const { GoalFollow, GoalNearXZ } = goals;

function sleepAbortableMs(ms, isCancelled = null, signal = null) {
  if (ms <= 0 || signal?.aborted || isCancelled?.()) {
    return Promise.resolve(!(signal?.aborted || isCancelled?.()));
  }
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (signal && onAbort) {
        try {
          signal.removeEventListener("abort", onAbort);
        } catch {
          // Ignore listener removal errors
        }
      }
      resolve(ok);
    };
    const onAbort = () => finish(false);
    const timer = setTimeout(() => finish(!isCancelled?.()), ms);
    if (typeof timer.unref === "function") timer.unref();
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

/**
 * Find an available bow/crossbow + arrows in the bot's inventory (or main/off hand).
 */
export function findRangedWeaponAndAmmo(bot) {
  if (!bot) return null;
  let weapon = null;
  let weaponName = "";
  let arrow = null;
  let arrowCount = 0;

  const heldName = extractCanonicalItemName(bot.heldItem);
  if (RANGED_WEAPON_NAMES.has(heldName)) {
    weapon = bot.heldItem;
    weaponName = heldName;
  }

  const allItems = getInventoryItems(bot);
  const offHandSlot = Array.isArray(bot.inventory?.slots) ? bot.inventory.slots[45] : null;
  if (offHandSlot) {
    const offName = extractCanonicalItemName(offHandSlot);
    if (ARROW_ITEM_NAMES.has(offName)) {
      arrow = offHandSlot;
      arrowCount += Math.max(1, Math.floor(Number(offHandSlot.count ?? 1)));
    }
  }

  for (const item of allItems) {
    const name = extractCanonicalItemName(item);
    if (!name) continue;
    if (RANGED_WEAPON_NAMES.has(name)) {
      // Prefer bow over crossbow if both exist (faster repeated firing)
      if (!weapon || (weaponName === "crossbow" && name === "bow")) {
        weapon = item;
        weaponName = name;
      }
    } else if (ARROW_ITEM_NAMES.has(name)) {
      if (!arrow) arrow = item;
      const cnt = Math.floor(Number(item.count ?? 1));
      if (Number.isFinite(cnt) && cnt > 0) arrowCount += cnt;
    }
  }

  if (!weapon || !arrow || arrowCount <= 0) return null;
  return { weapon, weaponName, arrow, arrowCount };
}

/**
 * Perform a single bow/crossbow ranged shot against an allowed hostile target
 * (e.g., phantom, blaze, ghast, creeper). Strictly forbids shooting players/pets/protected mobs.
 */
export async function performRangedAttack(
  bot,
  target,
  {
    combatState = null,
    nowFn = Date.now,
    lookAtEntityFn = null,
    chargeMs = 950,
    signal = null,
    isCancelled = null,
    maxRange = 32,
    allowCreeper = true,
  } = {},
) {
  if (!bot?.entity?.position || !target?.position) {
    return { shot: false, reason: "invalid_target" };
  }
  const nowMs = nowFn();
  const cls = classifyCombatEntity(target, bot, combatState, nowMs);
  if (cls !== "engageable" && !(allowCreeper && cls === "creeper")) {
    return { shot: false, reason: "forbidden_target", classification: cls };
  }
  const ranged = findRangedWeaponAndAmmo(bot);
  if (!ranged) {
    return { shot: false, reason: "no_ranged_weapon_or_ammo" };
  }
  const dist = distanceBetween(bot.entity.position, target.position);
  if (!Number.isFinite(dist) || dist > maxRange) {
    return { shot: false, reason: "out_of_range", dist };
  }
  if (typeof bot.equip !== "function" || typeof bot.activateItem !== "function") {
    return { shot: false, reason: "ranged_unavailable" };
  }

  lowerShield(bot, combatState);

  const aimAtTarget = async () => {
    const pos = target.position;
    if (!pos) return;
    const ballisticLift = Math.min(2.6, dist * 0.045);
    const aimPoint = vec3(pos.x ?? 0, (pos.y ?? 0) + 1.1 + ballisticLift, pos.z ?? 0);
    if (typeof bot.lookAt === "function") {
      try {
        await bot.lookAt(aimPoint, true);
        return;
      } catch {
        // Fallback to lookAtEntityFn
      }
    }
    if (typeof lookAtEntityFn === "function") {
      lookAtEntityFn(bot, target);
    }
  };

  let activated = false;
  try {
    await bot.equip(ranged.weapon, "hand");
    await aimAtTarget();
    bot.activateItem(false);
    activated = true;
    const waitMs =
      ranged.weaponName === "crossbow"
        ? Math.max(0, Math.round(chargeMs * 1.25))
        : Math.max(0, Math.round(chargeMs));
    const okWait = await sleepAbortableMs(waitMs, isCancelled, signal);
    if (!okWait) {
      return { shot: false, aborted: true, reason: "mc_goal_cancelled", weapon: ranged.weaponName };
    }
    await aimAtTarget();
    bot.deactivateItem?.();
    activated = false;

    // Crossbow requires a second brief right-click to fire after loading
    if (ranged.weaponName === "crossbow") {
      if (waitMs > 0) {
        await sleepAbortableMs(Math.min(40, waitMs), isCancelled, signal);
      }
      if (!signal?.aborted && !isCancelled?.()) {
        bot.activateItem(false);
        bot.deactivateItem?.();
      }
    }

    if (combatState) {
      combatState.lastAttackAtMs = nowFn();
    }
    return { shot: true, weapon: ranged.weaponName, dist };
  } catch {
    return { shot: false, reason: "ranged_attack_failed", weapon: ranged.weaponName };
  } finally {
    if (activated) {
      try {
        bot.deactivateItem?.();
      } catch {
        // Ignore deactivate errors
      }
    }
  }
}

function isEntityStillPresent(bot, entity) {
  if (!bot?.entities || !entity) return false;
  if (entity.isValid === false || entity.dead === true) return false;
  if (typeof entity.health === "number" && entity.health <= 0) return false;
  const key = getEntityTrackingKey(entity);
  for (const ent of Object.values(bot.entities)) {
    if (!ent) continue;
    if (ent === entity) return true;
    if (key && getEntityTrackingKey(ent) === key) return true;
  }
  return false;
}

/**
 * Intentional hostile-mob hunting action (`mc.attack`).
 * - Strictly forbids PvP (players), tamed pets, protected mobs, and unprovoked zombified piglins.
 * - Uses bow/crossbow ranged attacks when available (especially for phantom/blaze/ghast/creeper).
 * - Never melees creepers; retreats immediately on low HP (`<= retreatHealth`).
 */
export async function executeAttackAction(bot, paramsOrOptions = {}, extraOptions = null) {
  const opts =
    extraOptions && typeof extraOptions === "object"
      ? { ...paramsOrOptions, ...extraOptions }
      : paramsOrOptions && typeof paramsOrOptions === "object"
        ? paramsOrOptions
        : {};

  const targetMob = normalizeCanonicalItemId(
    String(opts.targetMob ?? opts.target_mob ?? opts.mob ?? ""),
  );
  const rawMaxCount = Number(opts.maxCount ?? opts.max_count ?? opts.count ?? 1);
  const maxCount = Number.isFinite(rawMaxCount)
    ? Math.max(1, Math.min(10, Math.floor(rawMaxCount)))
    : 1;
  const rawMaxDist = Number(opts.maxDistance ?? opts.max_distance ?? opts.radius ?? 24);
  const maxDistance = Number.isFinite(rawMaxDist)
    ? Math.max(4, Math.min(48, rawMaxDist))
    : 24;
  const gotoGoal =
    typeof opts.gotoGoal === "function"
      ? opts.gotoGoal
      : typeof opts.gotoFn === "function"
        ? opts.gotoFn
        : null;
  const collectDrops = typeof opts.collectDrops === "function" ? opts.collectDrops : null;
  const autoEquip = opts.autoEquip !== false;
  const signal = opts.signal ?? null;
  const isCancelled =
    typeof opts.isCancelled === "function"
      ? () => Boolean(opts.isCancelled() || signal?.aborted)
      : () => Boolean(signal?.aborted);
  const nowFn = typeof opts.nowFn === "function" ? opts.nowFn : Date.now;
  const combatState = opts.combatState ?? createCombatState();
  const lookAtEntityFn = typeof opts.lookAtEntityFn === "function" ? opts.lookAtEntityFn : null;
  const scoreSpotFn = typeof opts.scoreSpotFn === "function" ? opts.scoreSpotFn : null;
  const checkColumnDryness =
    typeof opts.checkColumnDryness === "function" ? opts.checkColumnDryness : null;
  const retreatHealth =
    typeof opts.retreatHealth === "number" && Number.isFinite(opts.retreatHealth)
      ? opts.retreatHealth
      : RETREAT_HEALTH_THRESHOLD;
  const stepDelayMs =
    typeof opts.stepDelayMs === "number" && Number.isFinite(opts.stepDelayMs)
      ? Math.max(0, opts.stepDelayMs)
      : 120;
  const bowChargeMs =
    typeof opts.bowChargeMs === "number" && Number.isFinite(opts.bowChargeMs)
      ? Math.max(0, opts.bowChargeMs)
      : 900;
  const maxTicks =
    typeof opts.maxTicks === "number" && Number.isFinite(opts.maxTicks)
      ? Math.max(4, Math.floor(opts.maxTicks))
      : 60;
  const deadlineMs =
    typeof opts.deadlineMs === "number" && Number.isFinite(opts.deadlineMs)
      ? Math.max(200, opts.deadlineMs)
      : 25_000;

  if (!bot?.entity?.position) {
    return {
      ok: false,
      accepted: true,
      reason: "bot_not_ready",
      target_mob: targetMob,
      killed: 0,
      hits: 0,
      summary: "角色尚未就绪",
    };
  }

  // Zero PvP & Protected mob iron law at parameter boundary
  if (targetMob) {
    if (targetMob === "player" || PROTECTED_ENTITIES.has(targetMob)) {
      return {
        ok: false,
        accepted: false,
        reason: "forbidden_protected_target",
        target_mob: targetMob,
        killed: 0,
        hits: 0,
        summary: `禁止攻击受保护目标(${targetMob})`,
      };
    }
    if (!HOSTILE_MOBS.has(targetMob)) {
      return {
        ok: false,
        accepted: false,
        reason: "invalid_hostile_mob",
        target_mob: targetMob,
        killed: 0,
        hits: 0,
        summary: `目标(${targetMob})不是可攻击的敌对生物`,
      };
    }
  }

  const readHealth = () => {
    if (typeof opts.getHealth === "function") {
      const h = opts.getHealth();
      if (typeof h === "number" && Number.isFinite(h)) return h;
    }
    if (typeof bot.health === "number" && Number.isFinite(bot.health)) return bot.health;
    if (typeof opts.health === "number" && Number.isFinite(opts.health)) return opts.health;
    return 20;
  };

  const findNextTarget = (nowMs) => {
    const origin = bot.entity?.position;
    if (!origin) return null;
    const hasRanged = Boolean(findRangedWeaponAndAmmo(bot));
    let best = null;
    for (const ent of Object.values(bot.entities || {})) {
      if (!ent || ent === bot.entity || !ent.position) continue;
      if (ent.isValid === false || ent.dead === true) continue;
      if (
        ent.type === "player" ||
        (typeof ent.username === "string" && ent.username.trim().length > 0) ||
        isTamedOrOwnedEntity(ent)
      ) {
        continue;
      }
      const name = normalizeCanonicalItemId(String(ent.name || ""));
      if (!name || PROTECTED_ENTITIES.has(name) || !HOSTILE_MOBS.has(name)) continue;
      if (targetMob && name !== targetMob) continue;

      // NEVER attack unprovoked zombified piglins (even if requested by name!)
      if (name === "zombified_piglin" && !isZombifiedPiglinProvoked(ent, combatState, nowMs)) {
        continue;
      }
      // Do not provoke neutral piglins / neutral endermen / avoid-always bosses during untargeted clear
      if (!targetMob) {
        if (AVOID_ALWAYS_MOBS.has(name)) continue;
        if (name === "enderman" && !isEndermanProvoked(ent, combatState, nowMs)) continue;
        if (name === "piglin" && !isPiglinHostile(ent, bot, combatState, nowMs)) continue;
        if (name === "creeper" && !hasRanged) continue;
      }

      const dist = distanceBetween(origin, ent.position);
      if (!Number.isFinite(dist) || dist > maxDistance) continue;
      if (!best || dist < best.dist) {
        best = { entity: ent, name, dist };
      }
    }
    return best;
  };

  const toDropCoords = (pos) => {
    if (!pos) return null;
    if (Array.isArray(pos) && pos.length >= 3) {
      const x = Number(pos[0]);
      const y = Number(pos[1]);
      const z = Number(pos[2]);
      return Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z) ? [x, y, z] : null;
    }
    const x = Number(pos.x);
    const y = Number(pos.y);
    const z = Number(pos.z);
    return Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z) ? [x, y, z] : null;
  };

  const combatGotoOpts = Object.freeze({
    profile: MOVEMENT_PROFILES.COMBAT_NODIG,
    startProfile: MOVEMENT_PROFILES.COMBAT_NODIG,
    escalate: false,
    escalateOnStuck: false,
    allowRockEscape: false,
  });

  const triggerRetreat = (threatPos) => {
    lowerShield(bot, combatState);
    combatState.retreating = true;
    const origin = bot.entity?.position;
    if (origin && threatPos) {
      const dest = computeRetreatTarget(origin, threatPos, 12, null, {
        bot,
        scoreSpotFn,
        checkColumnDryness,
      });
      applyNoDigMovements(bot);
      try {
        bot.pathfinder?.setGoal?.(new GoalNearXZ(dest.x, dest.z, 2), true);
      } catch {
        // Ignore pathfinder errors
      }
      return [Math.round(dest.x), Math.round(dest.z)];
    }
    return null;
  };

  const startMs = nowFn();
  let killed = 0;
  let hits = 0;
  let rangedShots = 0;
  let lastMobName = targetMob;
  let currentTarget = null;
  let hitCurrentTarget = false;

  try {
    for (let tick = 0; tick < maxTicks; tick += 1) {
      const nowMs = nowFn();
      if (isCancelled()) {
        return {
          ok: killed > 0,
          accepted: true,
          aborted: true,
          reason: "mc_goal_cancelled",
          target_mob: targetMob || lastMobName,
          killed,
          hits,
          ranged_shots: rangedShots,
          summary: killed > 0 ? `已击杀${killed}只${lastMobName || "敌对生物"}（随后取消）` : "战斗已取消",
        };
      }
      if (nowMs - startMs >= deadlineMs) {
        break;
      }

      // Low-HP safety retreat check
      const hp = readHealth();
      if (hp <= retreatHealth) {
        const threat = currentTarget?.entity?.position || findNearestAnyHostile(bot, 16, combatState, nowMs)?.entity?.position;
        const fledTo = triggerRetreat(threat);
        return {
          ok: false,
          accepted: true,
          retreated: true,
          reason: "low_health_retreat",
          target_mob: targetMob || lastMobName,
          killed,
          hits,
          ranged_shots: rangedShots,
          fled_to: fledTo,
          summary: `生命值过低(${Math.round(hp)})，停止攻击并撤退`,
        };
      }

      // Check whether the previous active target died / despawned after taking hits
      if (currentTarget) {
        if (!isEntityStillPresent(bot, currentTarget.entity)) {
          if (hitCurrentTarget) {
            killed += 1;
            const dropCoords = toDropCoords(currentTarget.entity?.position);
            if (collectDrops && dropCoords && !isCancelled()) {
              try {
                await collectDrops(bot, dropCoords, signal);
              } catch {
                // Best-effort drop collection
              }
            }
          }
          currentTarget = null;
          hitCurrentTarget = false;
          if (killed >= maxCount) break;
        }
      }

      if (!currentTarget) {
        currentTarget = findNextTarget(nowMs);
        hitCurrentTarget = false;
        if (!currentTarget) {
          if (killed > 0) break;
          // Explain clearly if unprovoked zombified_piglin was skipped
          if (targetMob === "zombified_piglin") {
            return {
              ok: false,
              accepted: true,
              reason: "refused_unprovoked_zombified_piglin",
              target_mob: targetMob,
              killed: 0,
              hits,
              ranged_shots: rangedShots,
              summary: "禁止主动攻击未激怒的僵尸猪灵",
            };
          }
          return {
            ok: false,
            accepted: true,
            reason: "mob_not_found",
            target_mob: targetMob,
            killed: 0,
            hits,
            ranged_shots: rangedShots,
            summary: targetMob ? `附近未找到可攻击的${targetMob}` : "附近没有可攻击的敌对生物",
          };
        }
        lastMobName = currentTarget.name;
      }

      // Refresh distance & guard against surprise close creeper
      const origin = bot.entity.position;
      const targetEnt = currentTarget.entity;
      const targetName = currentTarget.name;
      const dist = distanceBetween(origin, targetEnt.position);
      const dy = (targetEnt.position.y ?? 0) - (origin.y ?? 0);

      if (targetName !== "creeper") {
        const sneakyCreeper = findNearestCreeper(bot, CREEPER_SAFE_DISTANCE);
        if (sneakyCreeper) {
          const fledTo = triggerRetreat(sneakyCreeper.entity.position);
          return {
            ok: killed > 0,
            accepted: true,
            retreated: true,
            reason: "creeper_standoff",
            target_mob: targetMob || lastMobName,
            killed,
            hits,
            ranged_shots: rangedShots,
            fled_to: fledTo,
            summary: "发现近距离苦力怕，优先撤离避爆",
          };
        }
      }

      const ranged = findRangedWeaponAndAmmo(bot);
      const wantsRanged =
        Boolean(ranged) &&
        (RANGED_PREFERRED_TARGETS.has(targetName) || dist > MELEE_REACH + 2 || dy > 2.5);

      if (targetName === "creeper" && !ranged) {
        return {
          ok: killed > 0,
          accepted: true,
          reason: "creeper_requires_ranged",
          target_mob: "creeper",
          killed,
          hits,
          ranged_shots: rangedShots,
          summary: "禁止近战攻击苦力怕，需要弓箭远程击杀",
        };
      }

      if (wantsRanged) {
        // Keep safe standoff against creepers before shooting
        if (targetName === "creeper" && dist < CREEPER_SAFE_DISTANCE) {
          const dest = computeRetreatTarget(origin, targetEnt.position, 10, null, {
            bot,
            scoreSpotFn,
            checkColumnDryness,
          });
          applyNoDigMovements(bot);
          if (gotoGoal) {
            try {
              await gotoGoal(new GoalNearXZ(dest.x, dest.z, 2), signal, combatGotoOpts);
            } catch {
              // Best-effort kite step
            }
          } else {
            try {
              bot.pathfinder?.setGoal?.(new GoalNearXZ(dest.x, dest.z, 2), true);
            } catch {
              // Ignore
            }
          }
          if (stepDelayMs > 0) {
            await sleepAbortableMs(stepDelayMs, isCancelled, signal);
          }
          continue;
        }

        const shotRes = await performRangedAttack(bot, targetEnt, {
          combatState,
          nowFn,
          lookAtEntityFn,
          chargeMs: bowChargeMs,
          signal,
          isCancelled,
          allowCreeper: true,
        });
        if (shotRes.shot) {
          hits += 1;
          rangedShots += 1;
          hitCurrentTarget = true;
          if (!isEntityStillPresent(bot, targetEnt)) {
            killed += 1;
            const dropCoords = toDropCoords(targetEnt.position);
            currentTarget = null;
            hitCurrentTarget = false;
            if (collectDrops && dropCoords && !isCancelled()) {
              try {
                await collectDrops(bot, dropCoords, signal);
              } catch {
                // Best-effort drop collection
              }
            }
            if (killed >= maxCount) break;
          }
        }
        if (stepDelayMs > 0) {
          await sleepAbortableMs(stepDelayMs, isCancelled, signal);
        }
        continue;
      }

      // Airborne mobs unreachable in melee without ranged gear
      if ((targetName === "phantom" || targetName === "ghast") && dy > 3.5) {
        return {
          ok: killed > 0,
          accepted: true,
          reason: "target_airborne_no_ranged",
          target_mob: targetName,
          killed,
          killed_count: killed,
          hits,
          ranged_shots: rangedShots,
          summary: `${targetName}位于高空且无弓箭，无法近战击杀`,
        };
      }

      // Melee engagement
      const weaponName = autoEquip
        ? await equipBestWeapon(bot)
        : extractCanonicalItemName(bot.heldItem);
      const cooldownMs = getWeaponAttackCooldownMs(weaponName);

      if (dist > MELEE_REACH) {
        applyNoDigMovements(bot);
        if (gotoGoal) {
          try {
            await gotoGoal(new GoalFollow(targetEnt, 2), signal, combatGotoOpts);
          } catch {
            // Check updated position anyway
          }
        } else {
          try {
            bot.pathfinder?.setGoal?.(new GoalFollow(targetEnt, 2), true);
          } catch {
            // Ignore
          }
        }
      }

      const freshDist = distanceBetween(bot.entity.position, targetEnt.position);
      if (freshDist <= MELEE_REACH) {
        // Re-verify safety immediately before swinging
        if (
          targetEnt.type === "player" ||
          (typeof targetEnt.username === "string" && targetEnt.username.trim().length > 0) ||
          isTamedOrOwnedEntity(targetEnt) ||
          PROTECTED_ENTITIES.has(targetName)
        ) {
          return {
            ok: false,
            accepted: false,
            reason: "forbidden_protected_target",
            target_mob: targetName,
            killed,
            killed_count: killed,
            hits,
            ranged_shots: rangedShots,
            summary: `禁止攻击受保护目标(${targetName})`,
          };
        }
        const elapsed = nowFn() - combatState.lastAttackAtMs;
        if (elapsed >= cooldownMs) {
          lowerShield(bot, combatState);
          if (typeof lookAtEntityFn === "function") {
            lookAtEntityFn(bot, targetEnt);
          }
          if (typeof bot.attack === "function") {
            try {
              bot.attack(targetEnt);
              combatState.lastAttackAtMs = nowFn();
              hits += 1;
              hitCurrentTarget = true;
            } catch {
              // Ignore attack error
            }
          }
          if (!isEntityStillPresent(bot, targetEnt)) {
            killed += 1;
            const dropCoords = toDropCoords(targetEnt.position);
            currentTarget = null;
            hitCurrentTarget = false;
            if (collectDrops && dropCoords && !isCancelled()) {
              try {
                await collectDrops(bot, dropCoords, signal);
              } catch {
                // Best-effort drop collection
              }
            }
            if (killed >= maxCount) break;
          }
        }
      }

      if (stepDelayMs > 0) {
        await sleepAbortableMs(stepDelayMs, isCancelled, signal);
      }
    }

    // Final check in case last hit killed the entity right before loop exit
    if (currentTarget && hitCurrentTarget && !isEntityStillPresent(bot, currentTarget.entity)) {
      killed += 1;
      const dropCoords = toDropCoords(currentTarget.entity?.position);
      if (collectDrops && dropCoords && !isCancelled()) {
        try {
          await collectDrops(bot, dropCoords, signal);
        } catch {
          // Best-effort drop collection
        }
      }
    }

    const ok = killed > 0;
    return {
      ok,
      accepted: true,
      reason: ok ? "ok" : hits > 0 ? "target_survived" : "attack_timeout",
      target_mob: targetMob || lastMobName,
      killed,
      killed_count: killed,
      hits,
      ranged_shots: rangedShots,
      summary: ok
        ? `已击杀${killed}只${lastMobName || "敌对生物"}（命中${hits}次${rangedShots > 0 ? `，远程${rangedShots}箭` : ""}）`
        : hits > 0
          ? `攻击${lastMobName || "目标"}命中${hits}次但尚未击杀`
          : `未能击杀${targetMob || lastMobName || "目标"}`,
    };
  } finally {
    lowerShield(bot, combatState);
  }
}
