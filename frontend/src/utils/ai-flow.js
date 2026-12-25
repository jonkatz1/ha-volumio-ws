/**
 * T73 P1: the AI sheet's session logic (no Lit, no DOM: tested under node).
 *
 * Talks to the device-host Worker's POST /__litgui/ai through `request(body)` (CloudAdapter, AppAdapter
 * #aiRequest), which resolves {status, body} or rejects on a network failure. The Worker
 * forwards to the LitGUI plugin's litgui-ai endpoint (T73-DESIGN.md §3.1, §22.14):
 *   status -> {enabled, reason, consent, uncertain, job, radio:{on, current}, gens}
 *   build {prompt, count, seed?, expect:{epoch, jobSeq, consentGen, historyGen}}
 *   place {jobId, jobToken, choice, stateToken, expect?:{epoch, rev}}  (expect only for Play now;
 *     choice replace = Clear and add, only when status's job.ready.choices names it)
 *   cancel {jobId, jobToken}; consent {version, expect} / {withdraw, clear?, expect};
 *   clearHistory {expect}
 * Refusals: {error: code} with the Worker's status; stale_gen carries gens.
 *
 * Rules carried here:
 *  - every generation-fenced op sends the gens of the latest status read (§22.14);
 *  - ai_uncertain -> "Couldn't confirm this change was saved. Checking…", re-read status until
 *    uncertain is false, then decide from gens whether the op applied. A build never counts as
 *    started from jobSeq alone (gate G3): the UI shows no success, never polls for a job that
 *    status doesn't show, and offers a retry from fresh status;
 *  - after stale_gen the unambiguous ops (withdraw, clearHistory) re-read status once and re-send;
 *  - Play now is offered only when PLAY_NOW_ENABLED (build checks B-2 + B-16; default off).
 */

export const PLAY_NOW_ENABLED = false;
// v6: the summary and the full text as they stand now; any change to either bumps it (the
// plugin then refuses the old version). The full text is the site page {site}/ai ("Version 6").
export const CONSENT_VERSION = 6;
export const PROMPT_MAX = 200;
export const LENGTHS = [10, 25]; // P1: 10 or 25 tracks (50 returns in P2 as two merged 25-track picks)
export const DEFAULT_LENGTH = 25;
export const POLL_MS = 1500;
const MISSED_POLLS = 5; // status reads that may fail in a row while a playlist is being built or looked for
const LOST_POLLS = 8; // status reads that look for a Build whose answer was lost
const LATE_POLLS = 20; // how long the open sheet looks for tracks that come after "aren't in the queue yet"

/**
 * The consent screen (§11.6): a short summary, shown once per pairing before anything runs, with a
 * link to the full text on the site of this environment ({site}/ai, one copy, "Version 6"). Accepting
 * it accepts CONSENT_VERSION. Any change to this text or to /ai is a new version (§11.6).
 */
export const CONSENT_SUMMARY = {
  paragraphs: [
    "AI playlists send your request and details of your tracks (like title and artist) to LitGUI's AI service on Cloudflare. LitGUI keeps a usage record, never your text, usually for 35 days.",
  ],
  linkText: "Full details",
};

// The account site of this environment, as the device-host Worker injects it into the cloud shell
// (<meta name="litgui-site" content="{SITE_ORIGIN}">, validated there with this same pattern; the shell
// reads it for "Back to dashboard"). Never from the URL or other page input.
const SITE_ORIGIN_RE = /^https:\/\/[a-z0-9.-]+$/;

/** The trusted site origin, or "" when the page carries none (LAN, HA, a shell without the meta). */
export function siteOrigin(doc = globalThis.document) {
  const m = doc && typeof doc.querySelector === "function" ? doc.querySelector('meta[name="litgui-site"]') : null;
  const v = m && typeof m.content === "string" ? m.content : "";
  return SITE_ORIGIN_RE.test(v) ? v : "";
}

/**
 * The full consent text's URL on that site, or null (the summary is then shown without the link). From the phone
 * app the page comes without its header, which leads to the dashboard and its plans (site.css, #app).
 */
export function consentDetailsUrl(origin, inApp = false) {
  return SITE_ORIGIN_RE.test(origin || "") ? `${origin}/ai${inApp ? "#app" : ""}` : null;
}

export const PHASE_COPY = {
  planning: "Planning…",
  searching: "Searching your music…",
  choosing: "Choosing tracks…",
};

export const COPY = {
  checking: "Couldn't confirm this change was saved. Checking…",
  notApplied: "That change wasn't saved. Try again.",
  buildLost: "Couldn't confirm the playlist started. Checking…",
  buildUnknown: "Couldn't check whether the playlist started. Open AI playlists again to see.",
  buildUnconfirmed: "Couldn't confirm the playlist started. Try again.",
  queueChanged: "Your queue changed. Review and choose again.",
  gone: "This playlist is no longer available. Build it again.",
  replaceHint: "Clear and add removes the other songs from the queue and keeps the one that is playing.",
  replaceFailed: "The tracks aren't in the queue yet, so it wasn't cleared. Check the queue before building again.",
  alreadyQueued: "Already in the queue",
  stillAdding: "The player is still adding the earlier tracks. Wait up to a minute, then choose again.",
  stale: "Something changed on this player. Check and try again.",
  cleared: "AI history cleared.",
  off: "AI is off on this player.",
  unavailableHere: "AI playlists aren't available on this player right now.",
};

const NOT_BUILT_COPY = "Couldn't build this playlist. Try rewording your request.";

const ERROR_COPY = {
  busy: "An AI playlist is already being built.",
  ai_busy: "An AI playlist is already being built.",
  not_enough_matches: "Couldn't find enough matching tracks in your library and services. Try a broader prompt.",
  seed_changed: "The starting track changed. Check it and try again.",
  plugin_outdated: "Update the LitGUI plugin to use AI playlists.",
  payment_grace: "Update your payment method to keep using AI",
  subscription_required: "AI playlists need an active LitGUI Cloud subscription",
  device_limit: "This player is over your plan's device limit. Remove a device on your dashboard to use AI here.",
  unavailable: "AI playlists are temporarily unavailable.",
  ai_global_cap: "AI playlists are temporarily unavailable.",
  ai_rate: "Too many AI requests. Try again in a minute.",
  rate_limited: "Too many requests from this player. Try again in a minute.",
  queue_failed: "The tracks aren't in the queue yet. Check the queue before building again.",
  seed_unavailable: "This source can't be used as a starting track.",
  auth: "AI stopped: this player is no longer linked to your account",
  ai_not_ready: COPY.unavailableHere,
  ai_uncertain: COPY.checking,
  job_not_found: COPY.gone,
  state_changed: COPY.queueChanged,
  ai_unavailable: "AI playlists are temporarily unavailable.",
  plan_invalid: NOT_BUILT_COPY,
  pick_invalid: NOT_BUILT_COPY,
  too_large: "This request is too large for AI playlists. Try a shorter or more specific prompt.",
  service_off: "AI playlists can't use the sources you have switched on right now. Switch on another one in Settings, under AI playlists, or try again later.",
  seed_service_off: "AI playlists can't use this track's music service right now. Build without the current track, or start from another one.",
  source_off: "None of the sources switched on for AI playlists is on this player. Switch one on in Settings, under AI playlists.",
  seed_source_off: "This track's source is switched off for AI playlists. Switch it on in Settings, build without the current track, or start from another one.",
  device_error: "Something went wrong on the player. Try again.",
  device_unreachable: "LitGUI can't reach this player over the internet right now. Try again in a minute.",
  consent_withdrawn: COPY.off,
  cleared: COPY.cleared,
};
/**
 * The phone app's own lines. Google Play: nothing there names a price or a plan, or leads to a place to buy one
 * (remote-access.js).
 */
const ACCOUNT_OFF = "AI playlists aren't active for this player on your LitGUI account.";
const LINK_ENDED = "This phone isn't linked to this player any more. Link it again to use AI playlists.";
const APP_COPY = {
  subscription_required: ACCOUNT_OFF,
  payment_grace: ACCOUNT_OFF,
  device_limit: ACCOUNT_OFF,
  not_linked: LINK_ENDED,
  token_revoked: LINK_ENDED,
  token_expired: LINK_ENDED,
  token_invalid: LINK_ENDED,
  app_upgrade_required: "Update the LitGUI app to use AI playlists.",
  no_internet: "This phone can't reach LitGUI. AI playlists need the internet, also at home.",
};

/** Said with a 5xx, and meant: asking again gives the same. */
const DEFINITE = new Set(["ai_not_ready", "plugin_outdated"]);

/** A failure that can pass by itself: the phone changes networks, the server or the player is busy. */
const canPass = (r) => (r.status === 0 && r.error !== "not_linked") || r.status === 429 || (r.status >= 500 && !DEFINITE.has(r.error));

/** Did the request get lost on the way, so that the player may have it? "unavailable": the server didn't pass it on. */
const isLost = (r) => canPass(r) && r.status !== 429 && r.error !== "no_internet" && r.error !== "unavailable";

const NETWORK_COPY = "Couldn't reach LitGUI. Try again in a moment.";

/**
 * The daily caps reset with the ledger's UTC day (§8.2: day = the UTC date): resetAt is the next
 * 00:00 UTC, shown in the user's local time.
 */
export function resetAt(nowMs = Date.now()) {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}
function resetText(nowMs) {
  return new Date(resetAt(nowMs)).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** The user-facing line for an error code (network, 5xx and unknown codes -> the network copy). */
export function errorCopy(code, nowMs = Date.now()) {
  // the daily allowance and the plan limit are per account (§8.2), not per player
  if (code === "ai_daily_cap") return `Today's AI allowance for your account is used up. It resets at ${resetText(nowMs)}.`;
  if (code === "ai_plan_cap") return `Today's AI playlist limit for your account is reached. It resets at ${resetText(nowMs)}.`;
  return ERROR_COPY[code] || NETWORK_COPY;
}

/** What a placement did, for the sheets that stay open. */
function placedCopy(job) {
  if (job.error === "not_cleared") {
    if (!job.added) return "The new tracks aren't in the queue any more, so it wasn't cleared.";
    return `The queue has ${job.added} of the new tracks. It wasn't cleared: the songs from before are still in it.`;
  }
  return job.added ? `Added ${job.added} tracks to the queue.` : COPY.alreadyQueued;
}

const LIVE = new Set(["planning", "searching", "choosing"]);

/** §3.2 marker: hex(sha256(salt ‖ uri))[0:12], WebCrypto (a secure context: the cloud shell). */
export async function markerOf(salt, uri) {
  return (await sha256hex(salt + uri)).slice(0, 12);
}

async function sha256hex(s) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * P22/P25: the seed marker a build carries, over the status salt, position, the URI the sheet displays
 * (verified against the status marker; never sent) and the seed projection status gave (P24: the
 * fields the sheet displays), in an unambiguous encoding:
 * hex(sha256(UTF-8(JSON.stringify(["litgui-ai-seed-v2", salt, position, uri, service, title, artist, album]))))[0:12].
 * The plugin recomputes it from the playing item's projection at Build; any difference is seed_changed.
 */
export async function seedMarkerOf(salt, position, uri, seed) {
  return (await sha256hex(JSON.stringify(["litgui-ai-seed-v2", salt, position, uri, seed.service, seed.title, seed.artist, seed.album]))).slice(0, 12);
}

/**
 * The textarea's value kept to PROMPT_MAX Unicode code points as the user types (P14): a native
 * maxlength counts UTF-16 units, so it would stop 200 emoji at 100 and still let 200 code points of
 * plain text through differently from the Worker's count.
 */
export function limitPromptInput(value) {
  const cps = Array.from(String(value));
  return cps.length > PROMPT_MAX ? cps.slice(0, PROMPT_MAX).join("") : String(value);
}

/**
 * The prompt as the Worker accepts it: control characters (newlines from the textarea included)
 * become spaces, then at most PROMPT_MAX Unicode code points (the Worker's and the plugin's count).
 */
export function clipPrompt(prompt) {
  const clean = String(prompt).replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim();
  return Array.from(clean).slice(0, PROMPT_MAX).join("").trim();
}

export function buildFields({ prompt, count, seedMarker }, gens) {
  const f = {
    prompt: clipPrompt(prompt),
    count,
    expect: { epoch: gens.epoch, jobSeq: gens.jobSeq, consentGen: gens.consentGen, historyGen: gens.historyGen },
  };
  if (seedMarker) f.seed = { marker: seedMarker };
  return f;
}

/** Did the uncertain op apply? Decided from the gens of a settled status (§22.14). */
export function uncertainApplied(op, expect, gens) {
  if (!gens || !expect || gens.epoch !== expect.epoch) return false;
  switch (op) {
    case "consent":
    case "withdraw":
      return gens.consentGen === expect.consentGen + 1;
    case "clearHistory":
      return gens.historyGen === expect.historyGen + 1;
    default:
      return false; // build: jobSeq alone never means "started" (G3)
  }
}

/**
 * One AI sheet. `request(body)` -> Promise<{status, body}>; `setTimer(fn, ms)` / `clearTimer`;
 * `onChange()` after every state change; `onPlaced(added, count, at)` when this sheet's own Add
 * put `added` of the card's `count` tracks in the queue, the first at position `at` (0: they were there
 * already; never for a placement it only reads about in
 * status); `onMissed(message)` for how its own Add or Discard ended when the sheet was closed
 * meanwhile. State:
 *   view: loading | unavailable | disclosure | form | progress | ready | checking
 *   status (last good), job (the live job this sheet knows: {id, token}), message, busy,
 *   seed: the starting track the user confirmed {marker, title, artist, position, uri}, or null.
 * P3: the seed marker is taken once, when the user confirms the track the sheet shows, and sent
 * unchanged; if the plugin finds the track changed (seed_changed) the seed is dropped and the user
 * must confirm again. Nothing is substituted.
 */
export class AiSession {
  constructor({ request, setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (t) => clearTimeout(t), onChange = () => {}, onPlaced = () => {}, onMissed = () => {}, track = null, inApp = false }) {
    this.request = request;
    this.inApp = inApp;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.onChange = onChange;
    this.onPlaced = onPlaced;
    this.onMissed = onMissed;
    this.latePolls = 0;
    this.missedPolls = 0;
    this.pollGen = 0; // bumped when polling stops or is set again: a poll still under way is then void
    this.view = "loading";
    this.status = null;
    this.job = null;
    this.message = "";
    this.added = 0;
    this.busy = false;
    this.pending = null; // {op, expect} while checking an uncertain op; with `lost`, the reads left, for a Build without an answer
    this.seed = null;
    this.seedPending = null; // the track a confirmation in flight is for
    this.seedSeq = 0; // bumped by every confirm / uncheck / track change: stale confirmations are dropped
    // the item the player shows ({uri, position}) and its revision, bumped on every URI or position
    // change; statusTrack: the shown item the cached status's current item was read for
    this.shown = track ? { uri: track.uri, position: track.position } : null;
    this.trackRev = 0;
    this.statusTrack = null;
    this.statusSeq = 0; // numbers status reads in the order they start
    this.currentSeq = 0; // the read whose current item (and seed effect) is applied
    this.timer = null;
    this.closed = false;
  }

  /**
   * "Use current track" (P3, P9, P24): the player shows `track` ({title, position, uri}); a fresh
   * status must report that exact item as current (same queue position, and the issued marker
   * hex(sha256(salt ‖ uri))[0:12] equals the marker of the displayed URI: another item put in the same
   * slot doesn't match; status never carries the URI). The seed is then status's projection {service,
   * title, artist, album}, which the sheet displays and hashes with the displayed URI (P24: not the
   * player's playback record, which can differ from the queue row). No projection (Webradio, streams,
   * a title that is only the file name): seed_unavailable. A confirmation the user unchecked, or whose
   * track changed, while it was in flight is dropped.
   */
  async confirmSeed(track) {
    const seq = ++this.seedSeq;
    this.seed = null;
    this.seedPending = track && track.title && typeof track.uri === "string" && track.uri ? { ...track } : null;
    if (!this.seedPending) return this._set({ message: this._copy("seed_changed") });
    const f = await this._fresh();
    if (seq !== this.seedSeq) return; // unchecked, re-confirmed or the shown track changed meanwhile
    const cur = f.ok && f.data.radio && f.data.radio.current;
    // P24: no seed projection -> this source can't seed a build (Webradio, streams)
    if (cur && cur.position === track.position && cur.seed === undefined) return this._set({ seedPending: null, message: this._copy("seed_unavailable") });
    // the URI never leaves the player: the displayed URI is checked against the status marker
    const ok = !!cur && cur.position === track.position && typeof cur.salt === "string" && !!cur.seed &&
      (await markerOf(cur.salt, track.uri)) === cur.marker;
    // P24: the seed is status's projection, displayed and hashed as given (not the playback record)
    const marker = ok ? await seedMarkerOf(cur.salt, cur.position, track.uri, cur.seed) : null;
    if (seq !== this.seedSeq) return;
    if (!ok) return this._set({ seedPending: null, message: this._copy("seed_changed") });
    this._set({ seedPending: null, seed: { ...cur.seed, uri: track.uri, marker, position: cur.position }, message: "" });
  }

  clearSeed() {
    this.seedSeq++;
    this._set({ seed: null, seedPending: null });
  }

  /** The shown track changed under a confirmed or pending seed: drop it and ask again (P3, P9). */
  dropSeed() {
    if (!this.seed && !this.seedPending) return;
    this.seedSeq++;
    this._set({ seed: null, seedPending: null, message: this._copy("seed_changed") });
  }

  /**
   * X-14: the player's position or current URI changed. A confirmed seed for another item is dropped
   * (P3, P9) and so is the cached current item with its seed projection, which turns "Use current
   * track" off. No status is read here (the consent v5 data flow): the next status read (the sheet
   * opening) offers the new item; any read started before the change brings no current item.
   */
  trackChanged(track) {
    const next = track ? { uri: track.uri, position: track.position } : null;
    const prev = this.shown;
    if (prev === next || (prev && next && prev.uri === next.uri && prev.position === next.position)) return;
    this.shown = next;
    this.trackRev++;
    this.statusTrack = null;
    const seed = this.seed || this.seedPending;
    if (seed && (!track || track.uri !== seed.uri || track.position !== seed.position)) this.dropSeed();
    if (this.status && this.status.radio && this.status.radio.current) {
      this._set({ status: { ...this.status, radio: { ...this.status.radio, current: undefined } } });
    }
  }

  /**
   * "Use current track" is offered only when status, read for this exact shown item (URI and
   * position), reports it with a seed projection.
   */
  seedOffered(track) {
    const cur = this.status && this.status.radio && this.status.radio.current;
    const at = this.statusTrack;
    return !!(track && track.title && cur && cur.seed && cur.position === track.position &&
      at && at.uri === track.uri && at.position === track.position);
  }

  /**
   * The one way status is read and applied. The current item, and its effect on the seed, come only
   * from a reply to a read started at the current shown-track revision and newer than the read
   * already applied; any other reply (it may describe a previous item, or predate a newer snapshot)
   * keeps the cached current item and the seeds, while its job and other fields apply. An applied
   * status with no current item drops the confirmed and pending seeds and any confirmation in flight,
   * before Build can read a marker. A poll passes its generation `gen`; if that is over by the time
   * the reply comes, nothing of it is applied ({stale}). Returns the _send result (data = the status as applied) and
   * whether a seed was dropped.
   */
  async _readStatus(gen = null) {
    const rev = this.trackRev;
    const seq = ++this.statusSeq;
    const r = await this._send({ op: "status" });
    if (gen !== null && gen !== this.pollGen) return { stale: true };
    if (!r.ok) return r;
    let s = r.data;
    const radio = s.radio && typeof s.radio === "object" ? s.radio : {};
    const real = radio.current;
    const current = rev === this.trackRev && seq > this.currentSeq;
    if (!current) {
      const prev = this.status && this.status.radio && this.status.radio.current;
      s = { ...s, radio: { ...radio, current: prev } };
      this.status = s;
      return { ok: true, data: s, dropped: false };
    }
    this.currentSeq = seq;
    this.status = s;
    this.statusTrack = this.shown;
    let dropped = false;
    if (!real && (this.seed || this.seedPending)) {
      this.seedSeq++;
      this.seed = null;
      this.seedPending = null;
      dropped = true;
    }
    return { ok: true, data: s, dropped };
  }

  _set(patch) {
    Object.assign(this, patch);
    this.onChange();
  }

  /** The line for an error code, in the phone app's own words where it has them. */
  _copy(code) {
    return (this.inApp && APP_COPY[code]) || errorCopy(code);
  }

  /** The phone app: the message shown says that the phone has to be linked again. */
  get linkEnded() {
    return this.message === LINK_ENDED;
  }

  /** {ok, data} | {error, status, gens?}; a network failure -> error "network". */
  async _call(body) {
    let r;
    try {
      r = await this.request(body);
    } catch (e) {
      return { error: "network", status: 0 };
    }
    const b = r && r.body && typeof r.body === "object" ? r.body : {};
    if (r.status === 200) return b.reason === "ai_not_ready" ? { error: b.reason, status: 503 } : { ok: true, data: b };
    return { error: typeof b.error === "string" ? b.error : "network", status: r.status, gens: b.gens };
  }

  /** A call that retries once on replay_horizon (§22.1: the client retries with a fresh request). */
  async _send(body) {
    let r = await this._call(body);
    if (r.error === "replay_horizon") r = await this._call(body);
    return r;
  }

  open() {
    this.closed = false;
    return this.refresh();
  }

  close() {
    this.closed = true;
    this._stopPoll();
  }

  _stopPoll() {
    if (this.timer) this.clearTimer(this.timer);
    this.timer = null;
    this.pollGen++;
  }

  _poll(ms = POLL_MS) {
    this._stopPoll();
    if (this.closed) return;
    const gen = this.pollGen;
    this.timer = this.setTimer(() => {
      this.timer = null;
      return this.refresh(gen); // (returned so a test can await the real refresh)
    }, ms);
  }

  /** Read status and derive the view. */
  async refresh(gen = null) {
    const r = await this._readStatus(gen);
    if (this.closed || r.stale) return;
    if (!r.ok) {
      this._stopPoll();
      if ((this.view === "progress" || this.view === "checking") && canPass(r) && this.missedPolls < MISSED_POLLS) {
        this.missedPolls++;
        return this._poll(POLL_MS * (this.missedPolls + 1));
      }
      this.missedPolls = 0;
      this._set({ view: "unavailable", message: this.pending?.lost !== undefined && canPass(r) ? COPY.buildUnknown : this._copy(r.error) });
      return;
    }
    this.missedPolls = 0;
    const s = r.data;
    if (s.uncertain) {
      this._set({ view: "checking", message: COPY.checking });
      return this._poll();
    }
    if (this.pending?.lost > 0 && s.gens.epoch === this.pending.expect.epoch && s.gens.jobSeq === this.pending.expect.jobSeq) {
      // not there, but it can still be on its way
      this.pending.lost--;
      this._set({ view: "checking", message: COPY.buildLost });
      return this._poll();
    }
    if (this.pending) return this._settleUncertain(s);
    this._fromStatus(s, r.dropped ? this._copy("seed_changed") : undefined);
  }

  _fromStatus(s, message) {
    const j = s.job;
    const mine = j && this.job && j.id === this.job.id;
    // this sheet's job ended by another tab: history cleared (-> the form) or AI turned off (-> the
    // disclosure), each with its line
    const ended = mine && j.phase === "cancelled" && (j.error === "cleared" || j.error === "consent_withdrawn") ? this._copy(j.error) : null;
    if (ended) this.job = null;
    if (!s.consent) {
      this._stopPoll();
      this._set({ view: "disclosure", message: ended ?? message ?? "" });
      return;
    }
    if (j && LIVE.has(j.phase)) {
      // a live job (this sheet's, or another tab's: status carries its token)
      this.job = { id: j.id, token: j.token };
      this._set({ view: "progress", message: PHASE_COPY[j.phase] || "" });
      return this._poll();
    }
    this._stopPoll();
    if (j && j.phase === "ready" && j.ready) {
      this.job = { id: j.id, token: j.token };
      this._set({ view: "ready", message: message ?? "" });
      return;
    }
    if (mine && j.phase === "failed" && j.error === "queue_failed" && this.view === "form" && this.latePolls > 0) {
      // the tracks may still come (then status says placed); the form and its message stay
      this.latePolls--;
      this._set({});
      return this._poll();
    }
    if (mine && j.phase === "failed") {
      this.job = null;
      if (j.error === "seed_changed") this.seed = null;
      this._set({ view: "form", message: this._copy(j.error) });
      return;
    }
    if (mine && j.phase === "expired") {
      // P18: the Ready card timed out: say so instead of going back to the form silently
      this.job = null;
      this._set({ view: "form", message: COPY.gone });
      return;
    }
    if (mine && j.phase === "placed") {
      this.job = null;
      this._set({ view: "form", message: placedCopy(j) });
      return;
    }
    this.job = null;
    this._set({ view: "form", message: ended ?? message ?? "" });
  }

  _settleUncertain(s) {
    const { op, expect, lost } = this.pending;
    this.pending = null;
    if (lost !== undefined) {
      const arrived = s.gens.epoch === expect.epoch && s.gens.jobSeq > expect.jobSeq;
      // Its job has the next number. It is shown as it is now, or is over already.
      if (arrived) this.job = { id: `${expect.epoch}:${expect.jobSeq + 1}` };
      const ready = s.job && s.job.phase === "ready";
      return this._fromStatus(s, ready ? "" : arrived ? COPY.gone : COPY.buildUnconfirmed);
    }
    const applied = uncertainApplied(op, expect, s.gens);
    let msg;
    if (op === "build") msg = COPY.buildUnconfirmed;
    else if (!applied) msg = COPY.notApplied;
    else if (op === "clearHistory") msg = COPY.cleared;
    else if (op === "withdraw") msg = COPY.off;
    else msg = "";
    this._fromStatus(s, msg);
  }

  _uncertain(op, expect) {
    this.pending = { op, expect };
    this.job = null;
    this._set({ view: "checking", message: COPY.checking });
    this._poll();
  }

  /** Common refusal handling; returns true when handled. */
  async _refused(r, op, expect) {
    if (r.error === "ai_uncertain") {
      this._uncertain(op, expect);
      return true;
    }
    if (r.error === "consent_required") {
      await this.refresh();
      return true;
    }
    return false;
  }

  async _fresh() {
    const r = await this._readStatus();
    if (r.dropped) this._set({ message: this._copy("seed_changed") });
    return r;
  }

  /** Disclosure: Continue. */
  async accept() {
    if (this.busy) return;
    this._set({ busy: true, message: "" });
    try {
      const f = await this._fresh();
      if (!f.ok) return this._set({ view: "unavailable", message: this._copy(f.error) });
      const g = f.data.gens;
      const expect = { epoch: g.epoch, consentGen: g.consentGen };
      const r = await this._send({ op: "consent", version: CONSENT_VERSION, expect });
      if (r.ok) return this.refresh();
      if (await this._refused(r, "consent", expect)) return;
      if (r.error === "stale_gen") return this.refresh();
      this._set({ message: this._copy(r.error) });
    } finally {
      this._set({ busy: false });
    }
  }

  /** Build {prompt, count, useSeed}. */
  async build({ prompt, count, useSeed }) {
    // P19: never while a starting-track confirmation is in flight (it would silently build without it)
    if (this.busy || this.seedPending) return;
    this.latePolls = 0;
    this._stopPoll();
    this._set({ busy: true, message: "" });
    try {
      const f = await this._fresh();
      if (!f.ok) return this._set({ message: this._copy(f.error) });
      const s = f.data;
      // (an uncertain device still gets the request: it answers ai_uncertain itself, G3)
      if (useSeed && !this.seed) return this._set({ message: this._copy("seed_changed") });
      const seedMarker = useSeed ? this.seed.marker : null; // the confirmed seed marker, unchanged (P3, P22)
      const fields = buildFields({ prompt, count, seedMarker }, s.gens);
      const r = await this._send({ op: "build", ...fields });
      if (r.ok) {
        const j = r.data.job;
        this.job = { id: j.id, token: j.token };
        if (j.phase === "failed") {
          if (j.error === "seed_changed") this.seed = null;
          return this._set({ view: "form", message: this._copy(j.error) });
        }
        this._set({ view: "progress", message: PHASE_COPY[j.phase] || PHASE_COPY.planning });
        return this._poll();
      }
      if (await this._refused(r, "build", fields.expect)) return;
      if (isLost(r)) {
        // The player may be building it: look, and never send it again.
        this.pending = { op: "build", expect: fields.expect, lost: LOST_POLLS };
        this.missedPolls = 0;
        this._set({ view: "checking", message: COPY.buildLost });
        return this._poll();
      }
      if (r.error === "stale_gen") {
        await this.refresh();
        return this._set({ message: COPY.stale });
      }
      this._set({ message: this._copy(r.error) });
    } finally {
      this._set({ busy: false });
    }
  }

  /** Clear and add is offered only when the plugin says it knows it (an older one doesn't). */
  get canReplace() {
    const ready = this.status && this.status.job && this.status.job.ready;
    return !!ready && Array.isArray(ready.choices) && ready.choices.includes("replace");
  }

  /** Ready card: choice append | replace | playnow | discard. */
  async place(choice) {
    if (this.busy || !this.job || !this.status || !this.status.job || !this.status.job.ready) return;
    if (choice === "playnow" && !PLAY_NOW_ENABLED) return;
    if (choice === "replace" && !this.canReplace) return;
    this._set({ busy: true, message: "" });
    try {
      const ready = this.status.job.ready;
      const body = { op: "place", jobId: this.job.id, jobToken: this.job.token, choice, stateToken: ready.stateToken };
      if (choice === "playnow") body.expect = { epoch: this.status.gens.epoch, rev: ready.rev };
      const r = await this._send(body);
      if (r.ok) {
        const j = r.data.job;
        this.job = null;
        this._stopPoll();
        if (choice === "discard") return this._set({ view: "form", message: "" });
        if (j.error) return this._set({ view: "form", message: placedCopy(j) });
        this._set({ view: "form", message: "" });
        return this.onPlaced(j.added, ready.count, j.at);
      }
      if (r.error === "queue_failed") {
        // the card is used up: the form, and a look whether the tracks came late
        this._set({ view: "form", message: choice === "replace" ? COPY.replaceFailed : this._copy(r.error) });
        this.latePolls = LATE_POLLS;
        return this._poll();
      }
      if (r.error === "state_changed") {
        await this.refresh();
        return this._set({ message: COPY.queueChanged });
      }
      if (r.error === "busy") {
        // an earlier add is still loading in Volumio; the card stays, with a new confirmation id
        await this.refresh();
        return this._set({ message: COPY.stillAdding });
      }
      if (r.error === "already_placed") return this.refresh();
      if (r.error === "job_not_found") {
        this.job = null;
        await this.refresh();
        return this._set({ view: "form", message: COPY.gone });
      }
      if (await this._refused(r, "place", null)) return;
      this._set({ message: this._copy(r.error) });
    } finally {
      this._set({ busy: false });
      if (this.closed && this.message) this.onMissed(this.message);
    }
  }

  async cancel() {
    if (!this.job) return;
    const r = await this._send({ op: "cancel", jobId: this.job.id, jobToken: this.job.token });
    this.job = null;
    if (r.ok || r.error === "job_not_found") return this.refresh();
    this._set({ message: this._copy(r.error) });
  }

  /** The unambiguous ops: after stale_gen, re-read status once and re-send (§22.14). */
  async _unambiguous(op, mk) {
    if (this.busy) return;
    this._set({ busy: true, message: "" });
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const f = await this._fresh();
        if (!f.ok) return this._set({ message: this._copy(f.error) });
        const body = mk(f.data.gens);
        const r = await this._send(body);
        if (r.ok) {
          this.job = null;
          await this.refresh();
          return this._set({ message: op === "clearHistory" ? COPY.cleared : COPY.off });
        }
        if (r.error === "stale_gen") continue;
        if (await this._refused(r, op, body.expect)) return;
        return this._set({ message: this._copy(r.error) });
      }
      this._set({ message: COPY.stale });
    } finally {
      this._set({ busy: false });
    }
  }

  clearHistory() {
    return this._unambiguous("clearHistory", (g) => ({ op: "clearHistory", expect: { epoch: g.epoch, historyGen: g.historyGen } }));
  }

  /** "Stop using AI on this player" (clear: "…and clear AI history"). */
  withdraw(clear = false) {
    return this._unambiguous("withdraw", (g) => {
      const expect = { epoch: g.epoch, consentGen: g.consentGen, radioGen: g.radioGen };
      if (clear) expect.historyGen = g.historyGen;
      return clear ? { op: "consent", withdraw: true, clear: true, expect } : { op: "consent", withdraw: true, expect };
    });
  }
}
