/**
 * Cloud pairing labels (T70, T70-DESIGN.md §8.2) — pure functions, no Lit, so the settings panel
 * and the tests share one table.
 *
 * Input is the litgui-tunnel wrapper's status snapshot from the plugin's GET /api/cloud
 * ({ state, detail, deviceId, name?, origin?, claimed? }, plus the plugin's own `apiBase` since T59; in HA
 * the integration fetches it for each player and passes the same fields on). The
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
  "That code isn't valid. It may have expired (codes last 15 minutes) or already been used, or your email isn't verified yet. Get a new code from your dashboard.";

// Wrapper error details -> user copy. Exact strings first, then prefixes.
const ERROR_EXACT = {
  "claim failed HTTP 400": CODE_INVALID,
  "claim failed HTTP 429": "Too many attempts. Wait a minute, then try again.",
  "pairing code expired -- enter a new one":
    "That code expired before it could be used. Get a new one from your dashboard.",
  "enter the pairing code again": "Enter the pairing code again.",
  "pairing code was for another server -- enter it again": "Enter the pairing code again.",
  "claim prep failed (invalid code)": "That code isn't valid. Check it and try again.",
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
    return "Pairing wasn't confirmed. Enter the code again, or get a new one.";
  }
  return "Error: " + (detail || "unknown");
}

// T59 PC-8: server-neutral ("your LitGUI dashboard"): the device may be paired to a server other
// than litgui.com (preview); the "LitGUI account" row below it names the actual one.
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

const PAIRED_STATES = new Set(["running", "waiting-tunnel", "lapsed", "server_mismatch"]);
const UNPAIRED_STATES = new Set(["idle", "revoked"]);

// "claiming" details once the SERVER HAS CONFIRMED the claim and only the local publish remains
// (plugin/litgui-tunnel-wrapper.sh, CL_STATE=final): claim_gate's resume of a final claim record
// writes "finishing pairing"; claim_finalise, retrying the local store, writes
// "local storage error -- finishing pairing". Every other "claiming" detail is a claim still
// awaiting the server: "code received" and "confirming pairing with server" (claim_gate, pending
// claim / ambiguous answer), "local storage error -- retrying" (claim record or identity not yet
// stored, nothing sent), "server busy -- retrying" (register failed).
const CLAIM_CONFIRMED_DETAILS = new Set(["finishing pairing", "local storage error -- finishing pairing"]);

function claimConfirmed(state, detail) {
  return state === "claiming" && CLAIM_CONFIRMED_DETAILS.has(detail);
}

/**
 * "Paired" / "Not paired" where the state says so, for the HA read-only card: running, connecting,
 * lapsed and server_mismatch (pairing kept) are paired, and so is a claim the server has confirmed
 * that is finishing locally; idle and revoked are not, except "revoked" while it is still being
 * verified with the server. "" when the state alone can't tell: a claim awaiting the server
 * ("Pairing…" says it), starting, unavailable, unsupported, error; the state label then stands alone.
 */
export function cloudPairingLabel(status) {
  const state = cloudState(status);
  const detail = status && typeof status.detail === "string" ? status.detail : "";
  if (state === "revoked" && detail.startsWith("verifying with server")) return "Paired";
  if (PAIRED_STATES.has(state) || claimConfirmed(state, detail)) return "Paired";
  if (UNPAIRED_STATES.has(state)) return "Not paired";
  return "";
}

/** The HA card's status line: "<Paired|Not paired> · <state label>", or the state label alone. */
export function cloudSummary(status) {
  const state = cloudState(status);
  const detail = status && typeof status.detail === "string" ? status.detail : "";
  if (claimConfirmed(state, detail)) return "Paired · finishing setup";
  const label = cloudStateLabel(status);
  const pairing = cloudPairingLabel(status);
  return pairing && pairing !== label ? `${pairing} · ${label}` : label;
}

/** Port of the LitGUI plugin's own page on the player (plugin/index.js DEFAULT_PORT). */
export const LITGUI_PORT = 7777;

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const DNS_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
// A last label like this makes URL parsers read the host as an IPv4 number.
const NUMERIC_LABEL = /^(0x[0-9a-f]*|\d+)$/;

/**
 * The player's own LitGUI page (where pairing happens), from the HA config entry's host, with the
 * same rules as the integration's fetch (cloud_status.canonical_host): an IPv4 literal, an IPv6
 * literal bare or in one pair of brackets (as HA stores it, "[fd00::26]"; the URL gets exactly one
 * pair) or a DNS host name. null for anything with a scheme, path, port, userinfo, "?", "#", "%" or
 * whitespace, so the link is never built from garbage.
 */
export function playerPageUrl(host) {
  if (typeof host !== "string" || !host || host.length > 253 || /[\s/?#%@\\]/.test(host)) return null;
  const bracketed = host.startsWith("[") && host.endsWith("]");
  const inner = bracketed ? host.slice(1, -1) : host;
  if (/[[\]]/.test(inner)) return null;
  if (inner.includes(":")) {
    // IPv6: the URL parser validates the literal and canonicalises it.
    let url;
    try {
      url = new URL(`http://[${inner}]:${LITGUI_PORT}/`);
    } catch {
      return null;
    }
    return url.href;
  }
  if (bracketed) return null;
  if (IPV4.test(host)) return `http://${host}:${LITGUI_PORT}/`;
  const name = host.toLowerCase();
  const labels = name.split(".");
  if (!labels.every((l) => DNS_LABEL.test(l)) || NUMERIC_LABEL.test(labels[labels.length - 1])) return null;
  return `http://${name}:${LITGUI_PORT}/`;
}

/**
 * HA only: the LitGUI account sites a "Manage account" button may open. In HA the apiBase comes
 * from the player's unauthenticated LAN reply, so any other https origin is shown as text only.
 * (LAN and cloud take the origin from the player page itself or from the Worker.)
 */
export const LITGUI_ACCOUNT_ORIGINS = new Set(["https://litgui.com", "https://preview.litgui.com"]);

/**
 * The HA card's account line from the player's apiBase: { href, host, trusted } where trusted means
 * the origin is one of LITGUI_ACCOUNT_ORIGINS; null without a valid https apiBase (dashboardLink).
 */
export function haAccountLink(apiBase) {
  const link = dashboardLink(apiBase);
  if (!link) return null;
  return { ...link, trusted: LITGUI_ACCOUNT_ORIGINS.has(new URL(link.href).origin) };
}

/** Linked to an account, whatever the tunnel does: no code is taken, and the dashboard has it. */
export function isLinked(status) {
  return !!(status && status.claimed) || ["running", "waiting-tunnel", "lapsed"].includes(cloudState(status));
}

// Device ids are server-minted (the site's return-url.js checks the same shape).
const DEVICE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * AI playlists on the LAN page and in HA: { text, href?, label? } for the sheet. `status`: the player's cloud
 * status, undefined while it is read, null when it can't be.
 * LAN: the link opens this player in the cloud player with the AI sheet open; the account site asks who that is,
 * so it carries only the player's id. HA (`haName`: the player's name there): its status has no id, so the link is
 * to the dashboard. Both come from the player's unauthenticated LAN reply: they lead to LitGUI's own sites only.
 */
export function aiCard(status, haName) {
  const ha = haName !== undefined;
  if (status === undefined) return { text: "Checking this player…" };
  const state = cloudState(status);
  if (!status || !state || state === "unavailable" || state === "unsupported") {
    return { text: "AI playlists open in the LitGUI cloud player. This player's connection to it isn't running." };
  }
  if (state === "server_mismatch") return { text: cloudStateLabel(status) }; // its id belongs to the other site
  const pairing = cloudPairingLabel(status);
  if (!isLinked(status) && pairing !== "Paired") {
    if (pairing !== "Not paired") return { text: "This player's connection to LitGUI isn't ready. Try again in a minute." };
    return {
      text: ha
        ? "This player isn't linked to a LitGUI account. Link it on the player's own LitGUI page first, under Settings."
        : "This player isn't linked to a LitGUI account. Link it under Settings, Remote access, first.",
    };
  }
  const site = haAccountLink(status.apiBase);
  const pick = `On your LitGUI dashboard, open ${ha ? `“${haName}”` : "this player"}, then AI in its queue.`;
  if (!site?.trusted) return { text: pick };
  if (ha || !DEVICE_ID.test(status.deviceId || "")) return { text: pick, href: site.href, label: "Open LitGUI dashboard" };
  const query = new URLSearchParams({ device: status.deviceId, path: `/?${AI_PARAM}=1` });
  return {
    text: "AI playlists open in the LitGUI cloud player, in your browser. You sign in there if you haven't yet.",
    href: `${new URL(site.href).origin}/open?${query}`,
    label: "Open AI playlists",
  };
}

/** The cloud player opens with the AI sheet when its address has this (=1). */
export const AI_PARAM = "ai";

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

/**
 * T70-L round 2: a device waiting for a code (idle / error) whose status names no LitGUI server
 * runs a plugin older than T72 round 8 (the first to report `origin` in /api/cloud). A code can't
 * be tied to a server there, so pairing stays off: this says why and what to do. "" otherwise.
 */
export const PAIR_UPDATE_MESSAGE =
  "This device's LitGUI plugin needs an update before it can be paired. Update LitGUI on the device (Volumio → Plugins), then enter the pairing code.";

export function pairBlockedMessage(status) {
  const state = cloudState(status);
  if (state !== "idle" && state !== "error") return "";
  return status && typeof status.origin === "string" ? "" : PAIR_UPDATE_MESSAGE;
}

/**
 * T70-L round 4: may a pairing code be submitted against this (latest) status? Only while the
 * device waits for a code (idle / error) AND names its LitGUI server (origin). The submit gate;
 * pairBlockedMessage() is for display only.
 */
export function pairAllowed(status) {
  const state = cloudState(status);
  return (state === "idle" || state === "error") && !isLinked(status) && typeof status.origin === "string";
}

/**
 * Message for a refused POST /api/pair ({ ok, status, body } from submitPairCode). The plugin
 * answers 409 { state } when it isn't waiting for a code (or the API origin changed), 415/400 for
 * a malformed request, 500 when it could not store the code.
 */
export const STALE_PAIR_MESSAGE =
  "This device is now set up for a different LitGUI server. Get a new pairing code from that server's dashboard and enter it.";

export function pairErrorMessage(result) {
  const status = result ? result.status : 0;
  const state = result && result.body ? result.body.state : undefined;
  if (status === 409 && state === "stale") return STALE_PAIR_MESSAGE;
  if (status === 409 && state === "closed") return "Linking was switched off before the code arrived. Switch it on again and enter the code.";
  if (status === 409) return "Pairing isn't available right now. Try again in a few seconds.";
  if (status === 400 || status === 415) return "That code isn't valid. Check it and try again.";
  if (status >= 500) return "The device couldn't save the code. Try again.";
  return "Couldn't reach the device's pairing service. Try again.";
}
