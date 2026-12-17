// One completion gate for all RPC goals. Internally a primitive can succeed at
// one batch. Externally "ok" means the requested goal was actually satisfied.
const MILESTONE_FIELDS = {
  mine: ["mode", "direction", "reached_surface", "current_y", "dug_count", "steps_completed", "block", "collected_count"],
  gather: ["block", "collected_count"],
  craft: ["item_name", "crafted_count"],
  smelt: ["item_name", "output_item", "smelted_count"],
  acquire: ["item_name", "acquired_count"],
  explore: [],
  attack: ["target_mob", "killed_count"],
  hunt: ["target_mob", "hunted_count"],
  farm: ["mode"],
  interact: ["mode"],
  sleep: ["bed_pos"],
  place: ["item_name", "placed_pos"],
  give: ["target_player", "item_name", "given_count"],
  drop_junk: ["tossed_count", "tossed_items", "free_slots"],
};

export function finalizeGoal(rt, action, params, result) {
  const interrupted = result.interrupted || result.aborted || result.reason === "mc_goal_cancelled" ||
    result.reason?.startsWith("interrupted_by_");
  const partial = result.partial === true || (action === "hunt" &&
    result.hunted_count > 0 && result.hunted_count < params.count);
  const complete = !interrupted && !partial && result.ok === true && result.accepted !== false;
  const outcome = interrupted ? "interrupted" : complete ? "completed" : partial ? "progressed" : "blocked";
  const receipt = { ...result, outcome, ok: complete };
  if (partial) {
    receipt.partial = true;
    receipt.reason ||= action === "goto" ? "goto_partial_progress" : "partial_progress";
  }
  if (interrupted) receipt.interrupted = true;

  const fields = MILESTONE_FIELDS[action];
  if (complete && fields && !result.already_owned &&
      !(action === "smelt" && params.mode === "status") &&
      !(action === "explore" && !result.rare_blocks?.length && !result.signs?.length)) {
    const payload = { action_type: action, summary: result.summary };
    for (const key of fields) {
      if (result[key] !== undefined) payload[key] = result[key];
    }
    rt._emitMilestone("mc_goal_completed", "normal", payload);
  }
  return receipt;
}
