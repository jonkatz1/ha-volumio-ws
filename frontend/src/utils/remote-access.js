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
  conflict: "This player gives the same ID as another one, so it can't be opened from away. If it is the same player, open the app on its home network once. Or unlink the one you no longer use.",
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
  no_answer: "LitGUI's answer didn't arrive. Try again within 5 minutes, or check your phones on the LitGUI dashboard.",
  no_link: "This link couldn't be finished. Start again, and check your phones on the LitGUI dashboard.",
  unexpected: "LitGUI's answer didn't look right, and this phone kept nothing. Check your phones on the LitGUI dashboard.",
  storage: "This phone couldn't keep the link safely. Restart it, then try again.",
  not_saved: "Linked, but this phone couldn't store it. Free some space and try again before you close the app.",
  not_cancelled: "This phone couldn't store that you cancelled. Cancel again.",
  no_browser: "No browser was found on this phone.",
};

const NOT_TOLD = "This phone dropped the link, but LitGUI couldn't be told. Remove the phone on your LitGUI dashboard too.";

export const NOT_STORED = "This phone couldn't store the change. Try again.";

export const OLD_PHONE = "This phone was linked before, as another phone. Remove the old one on your LitGUI dashboard.";

const LINKED_AGAIN = "This player was linked again meanwhile, so it is still linked. Unlink it once more if you don't want that.";

/** What unlinking left to say ({ unlinked, linkedAgain }), or "". */
export const unlinkNote = (done) => (done?.linkedAgain ? LINKED_AGAIN : done?.unlinked === false ? NOT_TOLD : "");

const START_OVER = "This phone will forget all its links, and each player has to be linked again. LitGUI can't be told, so remove this phone on your LitGUI dashboard as well.";

export const STARTED_OVER = "This phone's links are gone. Remove this phone on your LitGUI dashboard, then link it again.";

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
 * What to show for a link in progress ({ phase, error, retry, startOver, players }): the text, and which buttons:
 * "code" (type it), "retry" (the same code again), "link" (start, or start again), "cancel"; and when the phone's
 * key store keeps failing "over" (forget every link), which asks first (`confirm`): "forget" or "keep".
 */
export function linkView({ phase, error, retry, startOver, players }, linked, confirm = false) {
  if (startOver && confirm) return { text: START_OVER, error: true, buttons: ["forget", "keep"] };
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
        buttons: [retry ? "retry" : error === "not_cancelled" ? "cancel" : error === "code_shape" || error === "code_invalid" ? "code" : "", "link", startOver ? "over" : ""].filter(Boolean),
      };
    default:
      return linked ? { ...start, text: "Add another player, or link one again." } : start;
  }
}
