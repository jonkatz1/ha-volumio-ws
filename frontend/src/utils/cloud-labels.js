/**
 * Cloud pairing labels (T70, T70-DESIGN.md §8.2) — pure functions, no Lit, so the settings panel
 * and the tests share one table.
 *
 * Input is the litgui-tunnel wrapper's status snapshot from the plugin's GET /api/cloud
 * ({ state, detail, deviceId, name?, origin? }, plus the plugin's own `apiBase` since T59). The
 * detail strings are the wrapper's own (T72, frozen for the .26 test); an unknown detail falls
 * back to "Error: <detail>" and an unknown state to its raw name, so a future wrapper never
 * renders a blank row.
 */

const STATE_LABELS = {
  unavailable: "Cloud service not running",
  idle: "Not paired",
  starting: "Starting…",
  claiming: "Pairing…",
  "waiting-tunnel": "Paired — connecting…",
  running: "Connected",
  revoked: "Access revoked — re-pair to restore",
  unsupported: "Remote access isn't supported on this device (unsupported processor).",
  server_mismatch:
    "This device is set up for a different LitGUI server. Remote access is paused; your pairing is kept.",
};

const CODE_INVALID =
  "That code isn't valid. It may have expired (codes last 15 minutes) or already been used, your email isn't confirmed yet, or your plan's device limit is reached.";

// Wrapper error details -> user copy. Exact strings first, then prefixes.
const ERROR_EXACT = {
  "claim failed HTTP 400": CODE_INVALID,
  "claim failed HTTP 429": "Too many attempts. Wait a minute, then try again.",
  "pairing code expired -- enter a new one":
    "That code expired before it could be used.",
  "enter the pairing code again": "The pairing code was not used.",
  "pairing code was for another server -- enter it again": "The pairing code was for another LitGUI server.",
  "claim prep failed (invalid code)": "That code isn't valid.",
  "401 pre-first-fetch":
    "The server didn't recognise this device right after pairing. Remove it on your dashboard and pair again.",
};

/** Wrapper state, with null / missing state collapsed to "unavailable". */
export function cloudState(status) {
  return status && status.state ? status.state : "unavailable";
}

function errorLabel(detail) {
  if (Object.prototype.hasOwnProperty.call(ERROR_EXACT, detail)) return ERROR_EXACT[detail];
  const http = /^claim failed HTTP (\d{3})$/.exec(detail);
  if (http) return `Couldn't reach the LitGUI server (HTTP ${http[1]}). Try again shortly.`;
  if (detail.startsWith("pairing not confirmed -- ")) {
    return "Pairing wasn't confirmed.";
  }
  return "Error: " + (detail || "unknown");
}

// T59 PC-8: server-neutral ("your LitGUI dashboard"): the device may be paired to a server other
// than litgui.com (preview); the dashboard link under the row names the actual one.
const LAPSED_LABELS = {
  subscription_required:
    "Remote access paused: your LitGUI subscription isn't active. Renew from your LitGUI dashboard; this device reconnects within 15 minutes.",
  device_limit:
    "Remote access paused: your account has more devices than your plan allows. Remove a device or change your plan on your LitGUI dashboard; this device reconnects within 15 minutes.",
  suspended: "Remote access paused by your LitGUI account. See your LitGUI dashboard.",
};

/**
 * T59 PC-8: the dashboard of the LitGUI server this device is set up for. Callers pass the
 * status's `apiBase` (the plugin reads it from root's /etc/litgui-tunnel/api-base), never the
 * service-written `origin`. Returns { href, host } only when `origin` is a bare https
 * origin: https scheme, a host, no credentials, and nothing after it but an optional "/" (no path,
 * query or fragment, not even an empty "?" or "#"). The href is built from the PARSED origin, never
 * from the raw string. null otherwise (missing, older plugin, http, javascript:, garbage).
 */
export function dashboardLink(origin) {
  if (typeof origin !== "string" || /[\s?#@\\]/.test(origin)) return null;
  let url;
  try {
    url = new URL(origin);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || !url.hostname || url.username || url.password) return null;
  if (url.pathname !== "/" || url.search || url.hash) return null;
  // The input must already BE the origin (case aside, one optional trailing "/"): this refuses
  // forms the URL parser repairs, e.g. "https:host", "https:///host", an explicit ":443".
  if (origin.toLowerCase().replace(/\/$/, "") !== url.origin) return null;
  return { href: new URL("/dashboard", url.origin).href, host: url.host };
}

/** The one-line description under "Remote access". */
export function cloudStateLabel(status) {
  const state = cloudState(status);
  const detail = status && typeof status.detail === "string" ? status.detail : "";
  if (state === "error") return errorLabel(detail);
  // T71 B-1: the wrapper's "lapsed" state (token 402); detail = the server's reason.
  if (state === "lapsed") return LAPSED_LABELS[detail] || LAPSED_LABELS.suspended;
  if (state === "revoked" && detail.startsWith("verifying with server")) {
    return "Verifying access with the server…";
  }
  // T57: a running status carries the dashboard-assigned device name (Lit text interpolation
  // escapes it); no-name running falls through to the plain "Connected" label.
  if (state === "running" && status && status.name) return 'Connected as "' + status.name + '"';
  return STATE_LABELS[state] || state;
}

/** The command that links this player to an account, in a terminal on the player (plugin/install.sh). */
export const LINK_COMMAND = "sudo litgui-link";

/** "linked", "unlinked" (it can be linked now) or "" (neither can be said). */
export function linkState(status) {
  const state = cloudState(status);
  if (state === "idle" || state === "error") return "unlinked";
  return state === "running" || state === "waiting-tunnel" || state === "lapsed" ? "linked" : "";
}

/** Status dot class. */
export function cloudDotClass(status) {
  const state = cloudState(status);
  const detail = status && typeof status.detail === "string" ? status.detail : "";
  if (state === "revoked" && detail.startsWith("verifying with server")) return "dot-amber";
  const DOTS = {
    running: "dot-green",
    starting: "dot-amber",
    claiming: "dot-amber",
    "waiting-tunnel": "dot-amber",
    revoked: "dot-red",
    lapsed: "dot-red",
    error: "dot-red",
    server_mismatch: "dot-red",
  };
  // idle, unavailable, unsupported and unknown states read as inactive grey.
  return DOTS[state] || "dot-grey";
}
