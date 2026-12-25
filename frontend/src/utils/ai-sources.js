/**
 * Settings, "AI playlists": the music sources they may use. The player keeps the choice and holds to it; this is only
 * its page. status.sources {has, on} is the player's, status.serverOff LitGUI's own: what is off there isn't the
 * customer's choice and can't be changed.
 */
import { errorCopy } from "./ai-flow.js";

const NAMES = [["mpd", "My music"], ["qobuz", "Qobuz"], ["tidal", "Tidal"]];

/** [{id, name, on, available, last}], `last` = it can't be switched off; null: nothing to choose here. */
export function sourceRows(status) {
  const { sources, serverOff } = status || {};
  if (!Array.isArray(sources?.has) || !Array.isArray(sources.on)) return null;
  const off = Array.isArray(serverOff) ? serverOff : [];
  const used = sources.on.filter((id) => sources.has.includes(id) && !off.includes(id));
  return NAMES.filter(([id]) => sources.has.includes(id)).map(([id, name]) => ({
    id, name, on: sources.on.includes(id), available: !off.includes(id), last: used.length === 1 && used[0] === id,
  }));
}

/** The sources in use, in words; "" when they aren't known. */
export function sourceNames(status) {
  return (sourceRows(status) || []).filter((s) => s.on && s.available).map((s) => s.name).join(", ");
}

/**
 * The AI status; null: AI isn't available on this player; undefined: no answer, so not known. `brief`: asked in the
 * background, so without the track that is playing: that goes out only when the AI window is opened.
 */
export async function readStatus(request) {
  try {
    const { status, body } = await request({ op: "status", brief: true });
    if (status === 200) return body?.gens ? body : null;
    return ["ai_not_ready", "plugin_outdated"].includes(body?.error) ? null : undefined;
  } catch {
    return undefined;
  }
}

/** Switches one source. Returns { status, message }: what the player has now, and why it isn't what was asked. */
export async function switchSource(request, status, id, on) {
  const was = status.sources.on;
  const sources = on ? [...was, id] : was.filter((s) => s !== id);
  let code = "network";
  try {
    const { epoch, consentGen } = status.gens;
    const r = await request({ op: "sources", sources, was, expect: { epoch, consentGen } });
    if (r.status === 200 && r.body?.sources) return { status: { ...status, ...r.body }, message: "" };
    code = r.body?.error;
  } catch {
    // no answer: what the player has now says whether it arrived
  }
  const now = await readStatus(request);
  if (now === undefined) return { status, message: errorCopy(code) };
  if (now?.sources?.on.includes(id) === on) return { status: now, message: "" };
  const changed = code === "state_changed" || code === "stale_gen";
  return { status: now, message: changed ? "This was changed on another page. Check it and try again." : errorCopy(code) };
}
