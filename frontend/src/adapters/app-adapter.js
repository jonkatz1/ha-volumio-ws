/**
 * App Adapter — VolumioAdapter for the LitGUI phone app (P9-DESIGN.md §1.3, §6).
 *
 * Same EIO3 protocol and public contract as volumio-adapter.js; only the transport differs: the
 * page is https://localhost inside the app, so nothing goes over fetch / WebSocket to the player.
 * Every call is an operation on a player id, done by the app's native layer ("LitNet"), which alone
 * knows the player's address, holds the tokens and enforces what may be reached. It also picks the way:
 * at home, or through the cloud for a player linked to this phone; a socket keeps its way until it closes
 * (§3.4). One adapter serves ONE player for
 * its whole life: switching players mounts a new panel, so a multi-step command can't cross over.
 *
 * LitNet (built by the app from its native plugin; a fake in the tests):
 *   openSocket(id, anchor)    -> { readyState, send(text), close(), addEventListener(type, fn) }:
 *                                the player's socket.io WebSocket, frames as they are
 *                                It opens only once the device at the other end proved to be this
 *                                player; taps, rest and art need that socket open. `anchor`: what the
 *                                user opened, a link (a row's `was`) or a player at home (its id); it
 *                                doesn't open when `id` is another row by now. Close code 4900: the
 *                                phone is on another network, or taps can't leave this way any more:
 *                                connect again at once
 *   tap(id, body, socket)     -> { status, body, cloud }; rejects with code "not_sent" when nothing left
 *                                the phone, "other_way" when an earlier try with that id may have
 *                                reached the player at home and this one would go through the cloud, or
 *                                the reverse (nothing is sent), and with anything else when no answer
 *                                came. It goes out only while `socket` (from openSocket) is open, and
 *                                names the player: another one's plugin answers 403 wrong_player.
 *                                `cloud`: the answer is LitGUI's server's, as in cloud-adapter.js
 *   rest(id, endpoint, data)  -> { status, body } of Volumio's pluginEndpoint
 *   ai(id, body)              -> { status, body, site } of LitGUI's AI route for this player, over the internet;
 *                                `site`: this app's account site. Rejects with "not_linked", "not_sent" as above, or
 *                                anything else when no answer came
 *   artBase(id)               -> URL prefix the native layer serves this player's /albumart under
 *   art(id, ref, { signal })  -> Response for a player-relative art ref ("/albumart?…")
 *   clearArt()                -> forget every cached picture
 *   look()                    -> look for the players for a moment, while a panel is open
 *   onPlayers(cb)             -> unsubscribe; cb(players, vpn), players [{ id, name, address, home, online, plugin, remote?, … }],
 *                                now and on every change (components/app-players.js)
 *
 * Offline (§6): the last state, queue and every page seen are cached per player. A cached page is
 * returned at once and refreshed from the player behind it (onPageRefreshed); while the player can't
 * be reached the last state stays on screen (stale) and changes are refused (onOfflineAction).
 *
 * Usage:
 *   const adapter = new AppAdapter();
 *   await adapter.connect({ litnet, playerId, cache, anchor });
 */

import { VolumioAdapter } from "./volumio-adapter.js";
import { cloudTapOutcome } from "./cloud-adapter.js";
import { remoteProblem, needsRelink } from "../utils/remote-access.js";
import { setArtFetch } from "../utils/art-loader.js";
import { canOpen, playerStatus } from "../utils/player-status.js";

// Read services whose answers are cached, and their cache key.
const PAGES = {
  get_browse_sources: () => "sources",
  browse: (d) => `browse:${d.uri || ""}`,
  search: (d) => `search:${d.query}`,
  playlist_list: () => "playlists",
  favorites_list: () => "favorites",
};

// These answers don't say which request they belong to, so a page may only be stored when its request
// was the only one out for that answer: one request at a time per lane. (Lists carry a mark, and the base
// adapter sees to searches.)
const LANES = {
  get_browse_sources: "getBrowseSources",
  playlist_list: "listPlaylist",
};

// Changes made here that outdate cached pages (key prefixes).
const FAVORITE_PAGES = ["favorites", "browse:favourites"];
const PLAYLIST_PAGES = ["playlists", "browse:playlists"];
const OUTDATES = {
  favorites_add: FAVORITE_PAGES,
  favorites_remove: FAVORITE_PAGES,
  playlist_create: PLAYLIST_PAGES,
  playlist_delete: PLAYLIST_PAGES,
  playlist_add_track: PLAYLIST_PAGES,
  playlist_remove_track: PLAYLIST_PAGES,
  save_queue_to_playlist: PLAYLIST_PAGES,
};

// LAN and cloud panels put items in the queue with this player's art under their own address
// ("http://192.168.1.20:3000/albumart?…"): here it is the player-relative "/albumart?…" again.
const HOSTED_ART = /"https?:\/\/[^"/]+(\/albumart["?])/g;

// Pictures from the web are only shown over https (the page's Content-Security-Policy). Radio logos come with
// "http://"; the same address over https is asked for instead.
const WEB_ART = /"(albumart|icon)":"http:\/\//g;

const appArt = (json) => json.replace(HOSTED_ART, '"$1').replace(WEB_ART, '"$1":"https://');

// What the native layer puts in place of a message over its limit: ["litgui:tooLarge", event, whose?].
const TOO_LARGE = '42["litgui:tooLarge",';

// The native layer's close code for a socket whose way to the player has to be chosen anew.
const MOVED = 4900;

const NOT_LINKED = { text: "AI playlists need this player linked to this phone, also at home.", button: "Link this phone" };

// Every entry is a row on screen, however short it is.
export const QUEUE_MAX_ENTRIES = 5000;

export class AppAdapter extends VolumioAdapter {
  constructor() {
    super();
    this._litnet = null;
    this._playerId = "";
    this._anchor = "";              // what the user opened: a link or a player at home (openSocket)
    this._cache = null;
    this._players = [];
    this._vpn = false;
    this._offPlayers = null;
    this._offline = false;
    this.aiSite = "";               // LitGUI's account site, as of the last AI answer
    this._wrongPlayer = false;      // the last tap reached another player, which refused it
    this._tapByCloud = false;       // the last tap's answer came from LitGUI's server
    this._lastSeen = 0;             // Date.now() of the player's last frame in this session
    this._shownLast = false;        // a cached state is available (ready before the first push)
    this._lanes = new Map();        // lane -> promise of its last request
    this._asked = new Map();        // page request not answered yet -> its promise
    this._connection = 0;           // handshakes so far
    this._missing = new Set();      // lanes whose latest request got no answer
    this._queueTooLarge = false;    // the player's queue is over the app's limit, as last heard
    this._largeAsked = 0;           // connection on which such a queue was last asked for or sent
    this._unanswered = "";          // key of the page the socket was last replaced for
    this._changes = 0;              // OUTDATES commands and cache clears so far
    this._stateReceived = false;    // the player's own state / queue arrived: the cached one is late
    this._queueReceived = false;
    // Hooks set by the panel (null: nothing is reported).
    this.onPageRefreshed = null;    // ({ service, data, response }): a page returned from the cache changed
    this.onOfflineAction = null;    // (): a change was refused, the player isn't connected
    this.onPlayerSelect = null;     // (id): another player was picked
  }

  async connect({ litnet, playerId, cache, anchor }) {
    this._litnet = litnet;
    this._playerId = playerId;
    this._anchor = anchor;
    this._cache = cache;
    const base = litnet.artBase(playerId);
    setArtFetch((url, init) =>
      url.startsWith(`${base}/`) ? litnet.art(playerId, url.slice(base.length), init) : fetch(url, init)
    );
    this._offPlayers = litnet.onPlayers((players, vpn) => {
      const was = this._players.find((p) => p.id === playerId);
      this._players = players;
      this._vpn = vpn;
      this._fireDevices();
      if (this._offline) this._fireState(this.getState()); // what is said about it may have changed
      // The native side just found the player again (maybe elsewhere), or its link works again: don't wait
      // for the backoff.
      const now = players.find((p) => p.id === playerId);
      if (was && now && ways(now).some((open, i) => open && !ways(was)[i])) this.reconnectNow();
    });
    this._showLast();
    return super.connect({ host: playerId });
  }

  async disconnect() {
    this._offPlayers?.();
    this._offPlayers = null;
    return super.disconnect();
  }

  // ── Transport ─────────────────────────────────────────────

  /** Prefix of this player's art: the only player URLs the page itself ever loads. */
  _httpBase() {
    return this._litnet.artBase(this._playerId);
  }

  _newSocket() {
    const socket = this._litnet.openSocket(this._playerId, this._anchor);
    // Before the base adapter's own listener, which reads the delay.
    socket.addEventListener("close", (e) => {
      if (e.code === MOVED && this._ws === socket) this._afterCloseDelay = 0;
    });
    return socket;
  }

  /** For timing on a phone, next to the native layer's own line (adb logcat, "LitTap"): ms since the finger came down. */
  async _runTap(tap) {
    const ms = () => Math.round(performance.now() - tap.touchedAt);
    const sent = ms();
    await super._runTap(tap);
    const answered = ms();
    requestAnimationFrame(() => console.info(`LitTap ${tap.body.id} ${tap.body.cmd}: sent ${sent}, answered ${answered}, on screen ${ms()}`));
  }

  async _tapSend(body, signal) {
    this._wrongPlayer = false;
    const socket = this._ws;
    if (!socket) return null;
    const sent = this._litnet.tap(this._playerId, body, socket);
    // Also when this try has timed out by then: the retry must not go out on the same connection.
    sent.then((r) => { if (isWrongPlayer(r.status, r.body)) this._leaveWrongPlayer(socket); }, () => {});
    try {
      const { status, body: answer, cloud } = await abortable(sent, signal);
      this._tapByCloud = !!cloud;
      return { status, answer };
    } catch (err) {
      if (err?.code === "not_sent") return null;
      if (err?.code === "other_way") return { status: 0, answer: null };
      throw err;
    }
  }

  /**
   * Another player has the address `socket` was opened to: a new one has to prove again who is there.
   * Nothing to do when it was replaced meanwhile; the taps waiting now are meant for its successor.
   */
  _leaveWrongPlayer(socket) {
    if (this._ws !== socket || !this._handshakeComplete) return;
    this._dropWaitingTaps();
    this._reconnectFresh();
  }

  _tapStatusOutcome(status, answer) {
    this._wrongPlayer = isWrongPlayer(status, answer);
    if (status === 0) return "unknown"; // an earlier try may have run
    if (!this._tapByCloud) return super._tapStatusOutcome(status, answer);
    // A refused link: turned away before the player. onPlayers says why (remoteProblem).
    if (status === 401 || status === 426) return "not_delivered";
    return cloudTapOutcome(status, answer);
  }

  /** Why the player can't be reached away from home, while it can't be reached at all; or "". */
  get remoteProblem() {
    return this._offline ? remoteProblem(this._me) : "";
  }

  /** Would linking this phone again help? */
  get needsRelink() {
    return this._offline && needsRelink(this._me);
  }

  get _me() {
    return this._players.find((p) => p.id === this._playerId);
  }

  /** In onTapFailed: the tap was refused because it reached another player. */
  get wrongPlayer() {
    return this._wrongPlayer;
  }

  async _rest(endpoint, data) {
    const { status, body } = await this._litnet.rest(this._playerId, endpoint, data);
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  }

  /**
   * One AI request, as in cloud-adapter.js: { status, body }. The native layer sends it through LitGUI with this
   * phone's link, over the internet also at home, once; it never goes to the player's own address.
   */
  async aiRequest(body) {
    try {
      const { status, body: answer, site } = await this._litnet.ai(this._playerId, body);
      this.aiSite = site;
      return { status, body: answer };
    } catch (err) {
      const error = { not_linked: "not_linked", not_sent: "no_internet" }[err?.code];
      if (!error) throw err; // no answer
      return { status: 0, body: { error } };
    }
  }

  /** Why AI playlists can't be used before this player is linked to the phone (again): { text, button }, or null. */
  get aiNeedsLink() {
    if (!this._me?.remote) return NOT_LINKED;
    if (!needsRelink(this._me)) return null;
    return { text: `${remoteProblem(this._me)} AI playlists need the link.`, button: "Re-link" };
  }

  /** Pairing the player with the cloud is done on the player's own page. */
  async fetchCloudStatus() {
    return null;
  }

  async submitPairCode() {
    return null;
  }

  // ── Players (the panel's picker) ──────────────────────────

  /**
   * Every player on the app's list. One that can't be opened now is `disabled`, with the reason in `note`; two with
   * the same name say there where each is.
   */
  getDevices() {
    return this._players.map((p) => {
      const reason = p.id === this._playerId || canOpen(p) ? "" : playerStatus(p, this._vpn);
      const twin = this._players.some((o) => o !== p && o.name === p.name);
      return {
        config_entry_id: p.id,
        key: p.was || p.id,
        name: p.name,
        host: p.address,
        available: p.id === this._playerId ? !this._offline : p.online,
        last_seen: p.lastSeen,
        disabled: !!reason,
        note: [twin ? p.address || "Away from home" : "", reason].filter(Boolean).join(" · "),
      };
    });
  }

  /** The menu of players was opened: look for them again, as only the list does all the time. */
  refreshDevices() {
    this._litnet.look();
  }

  getActiveDeviceId() {
    return this._playerId;
  }

  getActiveDevice() {
    return this.getDevices().find((d) => d.config_entry_id === this._playerId) || null;
  }

  async setDevice(id) {
    const player = this._players.find((p) => p.id === id);
    if (id !== this._playerId && player && canOpen(player)) this.onPlayerSelect?.(id);
  }

  _fireDevices() {
    const devices = this.getDevices();
    for (const cb of this._devicesListeners) cb({ devices, activeId: this._playerId });
  }

  // ── Offline ───────────────────────────────────────────────

  /** True while the player can't be reached (the base adapter's connection trouble). */
  get offline() {
    return this._offline;
  }

  /** When the player was last heard from (ms), or 0. */
  get lastSeen() {
    return Math.max(this._lastSeen, this.getActiveDevice()?.last_seen || 0);
  }

  /** Pages can be read from the cache as soon as there is a last state to show. */
  get ready() {
    return super.ready || this._shownLast;
  }

  /** Cached last state and queue, until the player answers. */
  async _showLast() {
    const [state, queue] = await Promise.all([
      this._cache.last(this._playerId, "state"),
      this._cache.last(this._playerId, "queue"),
    ]);
    if (this._shuttingDown) return;
    if (queue && !this._queueReceived) {
      if (queue.value.length > QUEUE_MAX_ENTRIES) this._queueTooLarge = true;
      else this._queue = queue.value;
      this._notifyQueue(this._queue);
    }
    if (!state || this._stateReceived) return;
    this._state = state.value;
    this._unavailable = false;
    this._shownLast = true;
    this._setStale(true);
    this._lastState = this.getState();
    this._fireState(this._lastState);
  }

  /** Connection trouble: with a state to show, it stays (stale) instead of "unavailable". */
  _setUnavailable(on) {
    this._setOffline(on);
    if (!on || !this._state) super._setUnavailable(on);
  }

  _setOffline(on) {
    if (this._offline === on) return;
    this._offline = on;
    this._fireDevices();
    this._fireState(this.getState());
  }

  _onMessage(raw) {
    this._lastSeen = Date.now();
    super._onMessage(raw);
  }

  /** The player's queue is too large for the app: in bytes (its native layer left it out) or entries. */
  get queueTooLarge() {
    return this._queueTooLarge;
  }

  _dispatchEvent(raw) {
    if (raw.startsWith(TOO_LARGE)) {
      const [, event, whose] = JSON.parse(raw.slice(2));
      this._onTooLarge(event, whose);
      return;
    }
    super._dispatchEvent(appArt(raw));
  }

  _onHandshakeAck() {
    this._connection += 1;
    this._setOffline(false);
    super._onHandshakeAck();
    this._unanswered = "";
  }

  _onPushState(data) {
    super._onPushState(data);
    this._keepState(data);
  }

  /**
   * Every request for the sources is the same one, so any answer is the list as it was just now, and
   * the next one corrects it: one that nobody waits for any more (a slow player) counts as well.
   */
  _onPushBrowseSources(data) {
    if (!Array.isArray(data)) return; // no answer
    const waited = this._pendingResponses.has(LANES.get_browse_sources);
    super._onPushBrowseSources(data);
    if (waited) return;
    const result = { response: { sources: this._browseSources } };
    this._cache.putPage(this._playerId, PAGES.get_browse_sources(), result);
    this.onPageRefreshed?.({ service: "get_browse_sources", data: {}, ...result });
  }

  _onDeviceState(data) {
    const state = JSON.parse(appArt(JSON.stringify(data)));
    super._onDeviceState(state);
    this._keepState(state);
  }

  _keepState(data) {
    if (!data || typeof data !== "object") return;
    this._stateReceived = true;
    const { _receivedAt, ...state } = data;
    this._cache.putLast(this._playerId, "state", state);
  }

  /**
   * The player sent `event` with more than the app takes; the content was thrown away on arrival. `whose`, for
   * a list: { search: true } or { ref }, whichever it had. Only the request it answers ends.
   */
  _onTooLarge(event, whose) {
    if (event === "pushQueue") {
      this._onPushQueue([]);
      this._queueTooLarge = true;
      this._largeAsked = this._connection;
      this._notifyQueue(this._queue);
    } else if (event === "pushBrowseLibrary") {
      if (whose?.search) this._resolvePending("browseLibrary:search", null);
      else this._onBrowseAnswer(null, whose?.ref);
    }
  }

  _onPushQueue(data) {
    if (data?.length > QUEUE_MAX_ENTRIES) {
      this._onTooLarge("pushQueue");
      return;
    }
    this._queueReceived = true;
    this._queueTooLarge = false;
    super._onPushQueue(data);
    this._cache.putLast(this._playerId, "queue", this._queue);
  }

  /** Forget every cached page, state and picture (all players). */
  async clearCache() {
    this._changes += 1; // an answer still on its way belongs to before
    await Promise.all([this._cache.clear(), this._litnet.clearArt()]);
  }

  // ── Service calls ─────────────────────────────────────────

  async call(name, data = {}) {
    if (PAGES[name]) return this._page(name, data);
    if (name === "plugin_endpoint") return super.call(name, data);
    if (name === "queue_get") {
      if (!this._handshakeComplete) return { response: { queue: this._queue } };
      if (this._queueTooLarge) {
        // Asked for once per connection: the player sends it by itself when it changes.
        if (this._largeAsked === this._connection) return { response: { queue: this._queue } };
        this._largeAsked = this._connection;
      }
      return super.call(name, data);
    }
    if (!this._handshakeComplete) {
      this.onOfflineAction?.();
      throw Object.assign(new Error("player offline"), { code: "offline" });
    }
    // Components pass on the art as they show it, under this phone's own prefix: the player gets its
    // own path back.
    const art = `${this._baseUrl}/`;
    if (data.albumart?.startsWith(art)) data = { ...data, albumart: data.albumart.slice(art.length - 1) };
    const result = await super.call(name, data);
    if (OUTDATES[name]) {
      this._changes += 1;
      await this._cache.dropPages(this._playerId, OUTDATES[name]);
    }
    return result;
  }

  async _page(name, data) {
    const cached = await this._cache.page(this._playerId, PAGES[name](data));
    if (!this._handshakeComplete) return cached ? cached.value : { ...(await super.call(name, data)), missed: true };
    if (!cached) return this._fetchPage(name, data);
    this._fetchPage(name, data).then((fresh) => {
      if (fresh.stored && fresh.stored !== JSON.stringify(cached.value)) {
        this.onPageRefreshed?.({ service: name, data, response: fresh.response });
      }
    });
    return cached.value;
  }

  /** The page from the player itself, never from the cache (pull to refresh). */
  refreshPage(name, data = {}) {
    return this._handshakeComplete ? this._fetchPage(name, data) : this._page(name, data);
  }

  _fetchPage(name, data) {
    // The same page asked for again meanwhile (nothing changed since) gets the same answer.
    const request = `${this._connection} ${this._changes} ${PAGES[name](data)}`;
    const asked = this._asked.get(request);
    if (asked) return asked;
    const lane = LANES[name];
    const before = lane && this._lanes.get(lane);
    const run = (before ? before.then(() => this._ask(name, data, lane)) : this._ask(name, data, lane)).finally(() => this._asked.delete(request));
    if (lane) this._lanes.set(lane, run);
    this._asked.set(request, run);
    return run;
  }

  /**
   * Resolves { response, stored?, missed? }: `stored` is the cached JSON (absent when not cacheable),
   * `missed` = no answer came, `response` says nothing about the page.
   */
  async _ask(name, data, lane) {
    const connection = this._connection;
    const changes = this._changes;
    this._missing.delete(lane);
    const result = await super.call(name, data);
    if (this._missing.has(lane)) {
      // Its answer may still come, and would be taken for the next request's: drop this socket.
      // (Not for the sources: see _onPushBrowseSources.)
      if (name === "playlist_list" && this._connection === connection && this._handshakeComplete) this._reconnectFresh();
      return { ...result, missed: true };
    }
    if (result.missed || this._changes !== changes) return result;
    this._cache.putPage(this._playerId, PAGES[name](data), result);
    return { ...result, stored: JSON.stringify(result) };
  }

  /**
   * For onConnected: this page never answered and that is why the socket was replaced. Asking for it
   * again unprompted would only repeat that.
   */
  wentUnanswered({ service, data }) {
    return PAGES[service](data) === this._unanswered;
  }

  async _emitAndWait(event, data, responseKey, timeoutMs, ref) {
    const asked = Date.now();
    const answer = await super._emitAndWait(event, data, responseKey, timeoutMs, ref);
    if (answer === null) {
      this._missing.add(responseKey);
      // Given up, and not because the connection ended: the base adapter replaced the socket for it.
      if (Date.now() - asked >= timeoutMs) {
        if (event === "search") this._unanswered = PAGES.search({ query: data.value });
        else if (event === "browseLibrary" && !this._refSeen) this._unanswered = data.uri === "favourites" ? PAGES.favorites_list() : PAGES.browse(data);
      }
    }
    return answer;
  }
}

/** What could make a connection work: the player is there, it is at home, its link is good. */
function ways(p) {
  return [p.online, p.home, p.remote?.state === "ok"];
}

/** The plugin's answer to a tap that names another player. */
function isWrongPlayer(status, answer) {
  return status === 403 && answer?.error === "wrong_player";
}

/** `promise`, rejected as soon as `signal` aborts. */
function abortable(promise, signal) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    promise.then(resolve, reject);
  });
}
