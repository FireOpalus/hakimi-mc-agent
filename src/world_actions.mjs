import {
  MOVEMENT_PROFILES,
  SAFE_SCAFFOLD_BLOCKS,
  applyMovementProfile,
} from "./navigation.mjs";

// ---------------------------------------------------------------------------
// World Actions Facade / Barrel
// Re-exports all public symbols from cohesive domain modules to keep full
// backwards compatibility for callers and tests with zero circular imports.
// ---------------------------------------------------------------------------

export {
  PICKAXE_HARVEST_TIER,
  isBedName,
  checkHarvestToolTier,
  hasExposedFace,
  isDirectlyUnderfoot,
} from "./block_rules.mjs";

export {
  MIN_HUNT_COUNT,
  MAX_HUNT_COUNT,
  HUNT_SEARCH_RADIUS,
  BED_SEARCH_RADIUS,
  HUNTABLE_PASSIVE_MOBS,
  PROTECTED_MOBS,
  SAFE_PLACEABLE_BLOCKS,
  isSafePlaceableBlock,
  parseHuntParams,
  parsePlaceParams,
  isAnimalFencedOrEnclosed,
  executeHuntAction,
  executeSleepAction,
  executePlaceAction,
} from "./actions_camp.mjs";

export {
  MIN_TRANSFER_COUNT,
  MAX_TRANSFER_COUNT,
  CHEST_SEARCH_RADIUS,
  GIVE_MAX_DISTANCE,
  parseChestParams,
  parseGiveParams,
  selectAutoDepositCandidates,
  executeChestAction,
  executeGiveAction,
} from "./actions_storage.mjs";

export {
  createShelterState,
  parseShelterParams,
  waitForStableGround,
  executeShelterAction,
  shelterExitThreat,
} from "./actions_shelter.mjs";

export {
  FARM_CROP_SPECS,
  parseFarmParams,
  executeFarmAction,
} from "./actions_farm.mjs";

export {
  INTERACT_MODES,
  parseInteractParams,
  executeInteractAction,
} from "./actions_interact.mjs";

export const SAFE_UNSTICK_SCAFFOLD_BLOCKS = SAFE_SCAFFOLD_BLOCKS;

/**
 * Configure pathfinder Movements safely. Delegates to `navigation.mjs` profiles:
 * - Default (`cruise_walk`): `canDig=false`, `allow1by1towers=false`, empty scaffolding.
 * - Explicit `profile` or `{ allowDig, maxDropDown, allowStepScaffold }` forwards cleanly.
 */
export function applySafeMovements(
  bot,
  { profile = null, allowDig = false, maxDropDown = 3, allowStepScaffold = false, health = null } = {},
) {
  const chosenProfile = profile || MOVEMENT_PROFILES.CRUISE_WALK;
  return applyMovementProfile(bot, chosenProfile, {
    allowDig,
    maxDropDown,
    allowStepScaffold,
    health,
  });
}
