/**
 * Remote access of the phone app (P9-DESIGN §2.2, §2.6): what the app says about a player's link to this
 * phone and about a link in progress. The native layer decides both; it hands over no token and no code.
 *
 * Google Play: nothing here names a price or a plan, or leads to a place to buy one (§8.1).
 */
/** What is wrong with a link, by its `state`; nothing for "ok". */
const PROBLEMS = {
  inactive: "Remote access isn't active for this account. Home-network control still works.",
  old_app: "Update the LitGUI app to use remote access.",
  removed: "Remote access was removed for this phone.",
  broken: "Remote access isn't working. Re-link?",
  locked: "This phone can't read its link any more. Re-link it.",
};

/** States that linking again can end. */
const RELINK = new Set(["removed", "broken", "locked"]);

const LINK_ERRORS = {
  code_shape: "The code has 8 letters and digits.",
  code_invalid: "That code didn't work. Check it, or start again.",
  not_started: "Start linking on this phone first.",
  busy: "Your linked phones just changed. Try again.",
  players_changed: "The players you chose have changed. Start again.",
  inactive: PROBLEMS.inactive,
  too_many: "Too many attempts. Wait a few minutes, then try again.",
  offline: "LitGUI didn't answer. Check the internet connection, then try again.",
  unavailable: "Phones can't be linked right now. Try again later.",
  unexpected: "LitGUI's answer didn't look right. Nothing was linked.",
  storage: "This phone couldn't keep the link safely. Restart it, then try again.",
  no_browser: "No browser was found on this phone.",
};

export const NOT_TOLD = "This phone dropped the link, but LitGUI couldn't be told. Remove the phone on your LitGUI dashboard too.";

/** Why remote access to a player doesn't work, or "". */
export const remoteProblem = (player) => PROBLEMS[player?.remote?.state] || "";

export const needsRelink = (player) => RELINK.has(player?.remote?.state);

/** The line under a linked player's name. */
export function remoteStatus(player) {
  const problem = remoteProblem(player);
  if (problem) return problem;
  const { ends } = player.remote;
  if (!ends) return "Linked to this phone";
  return `Re-link remote access for ${player.name} before ${new Date(ends).toLocaleDateString([], { month: "short", day: "numeric" })}.`;
}

/**
 * What to show for a link in progress ({ phase, error, retry, players }): the text, and which buttons:
 * "code" (type it), "retry" (the same code again), "link" (start, or start again), "cancel".
 */
export function linkView({ phase, error, retry, players }, linked) {
  const start = { text: "Control your players away from home. You sign in to your LitGUI account in the browser and choose the players.", buttons: ["link"] };
  switch (phase) {
    case "waiting":
      return { text: "Allow this phone in the browser. If the browser shows a code, enter it here.", buttons: ["code", "cancel"] };
    case "working":
      return { text: "Linking…", buttons: [] };
    case "done":
      return { text: `Linked: ${players.join(", ")}.`, buttons: ["link"] };
    case "failed":
      return {
        text: LINK_ERRORS[error] || LINK_ERRORS.unavailable,
        error: true,
        buttons: [retry ? "retry" : error === "code_shape" || error === "code_invalid" ? "code" : "", "link"].filter(Boolean),
      };
    default:
      return linked ? { ...start, text: "Add another player, or link one again." } : start;
  }
}
