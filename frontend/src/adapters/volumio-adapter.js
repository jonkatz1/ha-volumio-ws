/**
 * Volumio Adapter — abstracts direct Volumio Socket.IO + REST communication
 * for the standalone LitGUI plugin. Sibling to ha-adapter.js — same public
 * contract, different transport.
 *
 * The standalone UI runs from Volumio's own web server (registered via
 * registerThirdPartyUI). The browser is same-origin with Volumio, so it can
 * speak Socket.IO directly and POST to /api/v1/pluginEndpoint without any
 * CORS gymnastics or HA backend in between.
 *
 * Protocol: Volumio 3 runs Socket.IO server v2.3 which speaks Engine.IO v3.
 * Client-initiated PING is required (servers will drop the connection in
 * ~30s without it). Wire format from transport.py:
 *   - Open:        0{"sid":"...","upgrades":[],"pingInterval":25000,"pingTimeout":5000}
 *   - SIO connect: 40                       (plain, no namespace)
 *   - Client ping: 2                        (every pingInterval - 2s)
 *   - Server pong: 3
 *   - SIO event:   42["eventName", data]    (no namespace prefix)
 *
 * Usage:
 *   const adapter = new VolumioAdapter();
 *   await adapter.connect({ host, port });   // resolves on SIO connect ack
 *   adapter.onStateChange(cb);
 *   adapter.onQueueChange(cb);
 *   const result = await adapter.call("queue_add", { uri: "..." });
 *   adapter.disconnect();
 *
 * Notes vs HAAdapter:
 *   - connect() takes { host, port } instead of { hass, panel }
 *   - No updateHass() — push-driven via WebSocket events
 *   - Multi-device methods are stubs (standalone is single-device)
 *   - entity_id getter returns null
 *   - State is normalized from Volumio's pushState (25 fields), not HA entity attrs
 *   - REST helpers do direct fetch() — no HA proxy
 *   - T70-W: `stale` + onStaleChange (state may be out of date after the page slept)
 *   - T70-T: player taps go as one HTTPS request each, never on the socket (see _tap). Round 5:
 *     to the LitGUI plugin on the device (LAN: its POST /api/tap; cloud: the Worker's
 *     POST /__litgui/cmd -> Volumio's pluginEndpoint), which runs each tap id exactly once
 */
import { sealCode } from "../utils/seal-code.js";
import { safeGet, safeSet, safeRemove } from "../utils/storage-utils.js";

// ── Constants ─────────────────────────────────────────────

import { touchedAt } from "../utils/press-feedback.js";

const PING_INTERVAL_DEFAULT_MS = 25000;
const PING_TIMEOUT_DEFAULT_MS = 5000;
const PING_MARGIN_MS = 2000;
const HANDSHAKE_TIMEOUT_MS = 15000;
const RESPONSE_TIMEOUT_MS = 10000;
const LIST_ANSWER_MS = 60000;     // browse / search: Volumio waits for its slowest source
const RECONNECT_BASE_MS = 5000;
const RECONNECT_MAX_MS = 60000;

// Volumio takes connections before its MPD plugin has started, and a request that makes it look up
// songs in those seconds ends its process ("Cannot read property 'then' of undefined", V3 and V4).
// These events wait until MPD answers (_awaitStarted). browseLibrary: Volumio looks up the songs of
// every list it sends, whatever the source.
const MUSIC_EVENTS = new Set([
  "browseLibrary",
  "search",
  "addToQueue",
  "replaceAndPlay",
  "playPlaylist",
  "enqueue",
  "addToFavourites",
  "addToPlaylist",
]);
// Volumio may send the list that is left after one of these, to nobody's request and without a mark.
const LIST_CHANGES = new Set([
  "addToFavourites",
  "removeFromFavourites",
  "createPlaylist",
  "deletePlaylist",
  "addToPlaylist",
  "removeFromPlaylist",
]);
const RETRY = {};                 // a list's answer: which one it was can't be known, ask again
/** Where it is kept that a player returns the ref of a list request: the Volumio version that did. */
export const listRefsKey = (host) => `litgui-list-refs:${host}`;
const PLAY_EVENTS = new Set(["replaceAndPlay", "playPlaylist"]); // of those held, only the newest is sent
const START_ASK_MS = 1000;        // "not yet" -> asked again after this
const START_SILENT_MS = 21000;    // no answer: this Volumio can't say; requests aren't held any longer
const QUEUE_WAIT_MS = 120000;     // a huge queue on a slow line holds up the pongs behind it: so long at most
const START_WAIT_MS = 30000;      // a request waits this long at most; it is then not sent

// T70-W (stale state after idle): page resume. A phone that sleeps drops the socket while the page
// still thinks it is open; on resume the adapter re-asks for the state and probes the socket.
const RESUME_DEBOUNCE_MS = 500;   // one resume per window (visibilitychange + focus + pageshow arrive together)
const RESUME_PROBE_MS = 2500;     // no pushState / pong by then -> the socket is dead: reconnect at once
const FRESH_STATE_MS = 2500;      // alive but no pushState by then -> ask again; second miss -> reconnect
const WS_CLOSING = 2;             // WebSocket.CLOSING (CLOSED = 3)

// T70-T: player taps as one HTTPS request each. One tap in flight per page; taps that arrive
// meanwhile wait in order: two requests can reach the device in either order, and so can their answers. A waiting tap is replaced by a newer one of the same absolute kind
// (TAP_KIND); next / prev are never merged. Round 5 (Jon ruling T12+): the LitGUI plugin on the
// device runs each tap (by its id) exactly once, one at a time, checks a seek against the track it
// was tapped on and answers with the device's state; a failed or timed-out request is retried
// with the SAME id (TAP_TRIES within TAP_BUDGET_MS).
const TAP_TRY_MS = 2500;          // one request; the device keeps running a tap the page gave up on
const TAP_TRIES = 3;
const TAP_BUDGET_MS = 8000;       // all tries of one tap
const TAP_RETRY_GAP_MS = 250;
const TAP_SHOW_MS = 2500;         // after the answer: the player's state has to show what was asked by then
const TAP_WAIT_MAX_MS = 5000;     // a tap that waited longer than this (wall clock) is dropped
const TAP_QUEUE_MAX = 8;          // waiting taps; a tap beyond this is dropped
const DEVICE_OUTCOMES = new Set(["ok", "unchanged", "timeout", "stale", "refused", "expired"]);
// Nothing was said about these yet: whether the tap had its effect shows in the state.
const LEFT_OPEN = new Set(["ok", "unchanged", "timeout", "stale", "expired"]);
// T70-T round 2: the values a tap may carry (anything else is dropped before any request).
const TAP_VALUE = {
  seek: (v) => Number.isInteger(v) && v >= 0 && v <= 86400,
  volume: (v) => Number.isInteger(v) && v >= 0 && v <= 100,
  random: (v) => typeof v === "boolean",
  repeat: (v) => typeof v === "boolean",
};
const TAP_KIND = {
  play: "transport",
  pause: "transport",
  seek: "seek",
  volume: "volume",
  mute: "volume",
  unmute: "volume",
  random: "random",
  repeat: "repeat",
};

/** Round 5: a client tap id, 128 random bits as base64url (22 characters). */
function newTapId() {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// T70-L: a connect attempt that fails right after the page woke (visible / pageshow) is retried
// after WAKE_RETRY_MS, at most WAKE_RETRIES times and never later than WAKE_RETRY_WINDOW_MS after
// the wake, before the normal backoff applies: a phone's network can take a moment to come back
// after unlocking.
const WAKE_RETRY_MS = 1000;
const WAKE_RETRIES = 3;
const WAKE_RETRY_WINDOW_MS = 10000;

// T70-L: opt-in wake trace. localStorage["litgui.debug"] = "wake" turns it on (read at connect and
// whenever the page becomes visible): timestamped console lines from the page waking up to the
// first fresh pushState. Off by default; console only, nothing is sent anywhere.
const WAKE_TRACE_KEY = "litgui.debug";

function wakeTraceEnabled() {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(WAKE_TRACE_KEY) === "wake";
  } catch {
    return false; // storage blocked
  }
}

// Synthetic device ID for the single-device standalone case
const STANDALONE_DEVICE_ID = "local";

// ── State normalization ───────────────────────────────────

/**
 * Map Volumio's `status` to HA-style player state.
 * Volumio: "play" | "pause" | "stop" (+ rare transitional values pass through)
 * HA:      "playing" | "paused" | "idle"
 */
function mapStatus(status) {
  switch (status) {
    case "play": return "playing";
    case "pause": return "paused";
    case "stop": return "idle";
    case undefined:
    case null:
    case "": return "unavailable";
    default: return status;
  }
}

/**
 * Map Volumio's repeat flags to HA's mode string.
 * Volumio carries TWO independent booleans (`repeat` and `repeatSingle`);
 * `repeatSingle` takes precedence when both are true.
 *
 * NOTE: setRepeat("one") currently can't round-trip — no documented WS
 * command for repeatSingle was identified during T8 research. The mapping
 * here is read-only correct; the setter handles "one" as a known gap.
 */
function mapRepeat(repeat, repeatSingle) {
  if (repeatSingle) return "one";
  if (repeat) return "all";
  return "off";
}

/**
 * Resolve a Volumio albumart path to an absolute URL.
 * Volumio sends relative paths like "/albumart?..." in pushState.
 */
function resolveAlbumArt(albumart, baseUrl) {
  if (!albumart) return "";
  if (albumart.startsWith("http://") || albumart.startsWith("https://")) {
    return albumart;
  }
  return `${baseUrl}${albumart}`;
}

/**
 * Normalize a Volumio pushState dict to the adapter's canonical state shape.
 * The shape MUST match HAAdapter's normalizeState — components consume it
 * unchanged.
 *
 * Naming overlap to be careful of:
 *   - Volumio `seek`     (ms)  → adapter `position` (seconds)
 *   - Volumio `position` (idx) → adapter `queuePosition`
 */
function normalizeState(pushState, baseUrl) {
  if (!pushState || typeof pushState !== "object") {
    return {
      state: "unavailable",
      title: "",
      artist: "",
      album: "",
      albumArt: "",
      rawAlbumart: "",
      duration: 0,
      position: 0,
      positionUpdatedAt: "",
      volume: 0,
      muted: false,
      shuffle: false,
      repeat: "off",
      source: "",
      uri: "",
      queuePosition: -1,
      volumeEnabled: false,
      bitrate: null,
      trackType: null,
      samplerate: null,
      bitdepth: null,
      channels: null,
      _raw: {},
    };
  }

  return {
    state: mapStatus(pushState.status),
    title: pushState.title || "",
    artist: pushState.artist || "",
    album: pushState.album || "",
    albumArt: resolveAlbumArt(pushState.albumart, baseUrl),
    rawAlbumart: pushState.albumart || "",
    duration: pushState.duration || 0,
    position: typeof pushState.seek === "number" ? pushState.seek / 1000 : 0,
    positionUpdatedAt: pushState._receivedAt || "",
    volume: typeof pushState.volume === "number" ? pushState.volume : 0,
    muted: !!pushState.mute,
    shuffle: !!pushState.random,
    repeat: mapRepeat(pushState.repeat, pushState.repeatSingle),
    source: pushState.service || "",
    uri: pushState.uri || "",
    queuePosition:
      typeof pushState.position === "number" ? pushState.position : -1,
    volumeEnabled: !pushState.disableVolumeControl,
    bitrate: pushState.bitrate || null,
    trackType: pushState.trackType || null,
    samplerate: pushState.samplerate || null,
    bitdepth: pushState.bitdepth || null,
    channels: pushState.channels ?? null,
    _raw: pushState,
  };
}

function stateChanged(prev, next) {
  if (!prev || !next) return true;
  const keys = Object.keys(next).filter((k) => k !== "_raw");
  return keys.some((k) => prev[k] !== next[k]);
}

// ── Adapter class ─────────────────────────────────────────

export class VolumioAdapter {
  constructor() {
    // Connection target
    this._host = "";
    this._port = 3000;
    this._baseUrl = "";

    // WebSocket + protocol state
    this._ws = null;
    this._handshakeComplete = false;
    this._firstPushStateReceived = false;
    this._sid = null;
    this._pingIntervalMs = PING_INTERVAL_DEFAULT_MS;
    this._pingTimeoutMs = PING_TIMEOUT_DEFAULT_MS;
    this._pingTimer = null;
    this._pongTimer = null;
    this._shuttingDown = false;

    // Reconnect state
    this._reconnectAttempts = 0;
    this._reconnectTimer = null;

    // T70: connection-trouble reporting for the cloud host page. Hooks are set by the panel in
    // cloud mode only (null elsewhere: nothing is reported). See _reportTrouble().
    this.onConnected = null;          // () => void, after every handshake ack
    this.onConnectionTrouble = null;  // ({ attempt, closeCode }) => void, each failure while in trouble
    this.onUnauthorized = null;       // () => void, a same-origin REST call answered 401
    // T70-T: ({ cmd, outcome }) => void, a tap that did not succeed; outcome is "not_delivered",
    // "refused", "limited" or "unknown" (may or may not have acted). Set by the panel (toast).
    this.onTapFailed = null;
    // T70-T round 2: ({ cmd }) => void, a tap dropped without a request (replaced, queue full,
    // waited too long, seek no longer valid): the panel resyncs the controls, no toast.
    this.onTapDropped = null;
    this._everConnected = false;
    this._lastCloseCode = 0;
    this._fastRetryUsed = false;

    // T70-W: page resume + stale marking (see _onResumeEvent, _setStale, _command).
    this._resumeListening = false;
    this._lastResumeAt = -Infinity;
    this._resumeTrailTimer = null;
    this._probeTimer = null;
    this._freshTimer = null;          // round 2: liveness proven, waiting for a fresh pushState
    this._trailOnline = false;        // round 2: an `online` was folded into the debounce window
    this._freshFailures = 0;          // round 3: reconnects since the last pushState for lack of one
    // round 2: a resume / recovery found the socket already closing: the reconnect delay it wanted
    // (0 = now; round 4: a no-state backoff), applied by the close handler. null = none pending.
    this._afterCloseDelay = null;
    this._stale = false;
    this._staleListeners = new Set();
    // T70-T: the page hid (or the socket was replaced) and the socket's liveness has not been proven
    // since: a pushState then is shown but not fresh. Cleared only by the resume probe's own pong or
    // a new socket's handshake, never by a timer (T70-L review 4 P2).
    this._verifyPending = false;
    // T70-T (T7): "unavailable" is shown only on connection trouble; otherwise the last state stays
    // on screen (stale) while the adapter reconnects. Lifted by the next pushState.
    this._unavailable = false;
    this._tapQueue = [];              // T70-T: waiting taps { cmd, value, at, uri, pos, resolve }
    this._tapInFlight = false;
    this._wanted = null;              // { state }: what the last play / pause asked for, until it shows
    this._skips = new Set();          // { cmd } of each next / prev, until the track changed
    this._skipKey = "";               // the track shown when that was last looked at
    // Round 6: pushStates accepted as fresh so far (round 7: not buffered pre-pong frames); a tap
    // answer's state is shown only if none arrived after the tap was sent.
    this._pushSeq = 0;
    // Round 5: a next / prev from this page is waiting or in flight: a seek tapped now is dropped
    // (the one browser rule; the device checks every seek against its tap-time track).
    this._trackTapsOut = 0;

    // T70-L: wake trace (see wakeTraceEnabled). Times are relative to the last wake (_traceT0).
    this._trace = false;
    this._traceT0 = 0;
    this._openedAt = 0;               // Date.now() when the current socket was created
    this._lastTxAt = 0;               // Date.now() of the last frame sent on it (or its opening)
    this._visibleAt = 0;              // Date.now() of the last wake (visible again / bfcache)
    this._replacedWs = null;          // the open socket a resume / recovery last replaced
    this._wakeRetries = 0;            // fast retries left for the current wake (WAKE_RETRY_MS)
    this._wakeRetryUntil = 0;
    this._wakeRetryPending = false;   // the pending reconnect timer is a wake retry
    this._authLatch = false;          // round 3: a 4401 / 4503 since the last handshake: no wake retries
    this._verifyArmedAt = 0;          // round 3: Date.now() when the probe / fresh-state timer was armed
    // Round 4: pings sent / pongs received on the current socket, and the resume probe's ping number:
    // only the pong to THAT ping proves the socket alive (an older one can be buffered).
    this._pingSeq = 0;
    this._pongSeq = 0;
    this._probeSeq = 0;

    // Has Volumio's MPD plugin started? Asked once per connection (_askStarted).
    this._started = false;
    this._startTimer = null;
    this._startSaidNo = false;        // it answered "not yet" on this connection
    this._startWaiters = new Set();   // (started) => void, requests held meanwhile
    this._playSeq = 0;                // PLAY_EVENTS so far

    // Connect promise — resolved when "40" handshake ack arrives
    this._connectResolve = null;
    this._connectReject = null;
    this._connectTimer = null;

    // Cached server data
    this._state = null;     // raw pushState (with _receivedAt sentinel)
    this._queue = [];
    this._queueKnown = false;         // this connection has said what is in the queue
    this._queueDoubted = false;       // it said "empty", but may still have been starting
    this._browseSources = [];

    // Last normalized snapshot for stateChanged diffs
    this._lastState = null;

    // Listeners (Set-based, same pattern as HAAdapter)
    this._stateListeners = new Set();
    this._queueListeners = new Set();
    this._devicesListeners = new Set();

    // FIFO pending response queues (browseLibrary uses :browse / :search keys)
    this._pendingResponses = new Map();
    this._browseRef = 0;              // see _browse
    this._refSeen = false;            // this player returns it
    this._refVersion = null;          // the Volumio version that did ("": not known), null: none so far
    this._refProven = false;          // it has on this connection
    this._version = "";               // its Volumio version, asked on each connection
    this._listsChanged = false;       // one of LIST_CHANGES was sent on this connection
    this._browseOut = null;           // while it hasn't returned one: the list it hasn't answered yet
    this._searchSeq = 0;              // see _search
    this._searchOut = null;           // the search Volumio hasn't answered yet
    this._ackWaiters = [];            // () => void, called at the next handshake
  }

  // ── Lifecycle ────────────────────────────────────────────

  /**
   * Open the WebSocket, complete the EIO3 handshake, kick off ping loop.
   * Resolves when SIO connect ack ("40") arrives; rejects on timeout or
   * fatal error.
   */
  async connect({ host, port } = {}) {
    this._host = host || window.location.hostname;
    this._refVersion = safeGet(listRefsKey(this._host), null);
    this._refSeen = this._refVersion !== null;
    this._port = port || 3000;
    this._baseUrl = this._httpBase();
    this._shuttingDown = false;
    this._reconnectAttempts = 0;
    this._trace = wakeTraceEnabled();
    this._traceT0 = Date.now();
    this._listenForResume(true);
    return this._open();
  }

  /** T70-L: one wake-trace line (no-op unless the trace is on). */
  _wt(msg) {
    if (!this._trace) return;
    const now = Date.now();
    console.info(`[litgui wake] +${now - this._traceT0}ms ${msg} @${new Date(now).toISOString().slice(11, 23)}`);
  }

  /** HTTP origin for REST, albumart, cloud-config. Subclass override point. */
  _httpBase() {
    return `http://${this._host}:${this._port}`;
  }

  /** Socket.io EIO3 WebSocket URL. Subclass override point. */
  _wsUrl() {
    return `ws://${this._host}:${this._port}/socket.io/?EIO=3&transport=websocket`;
  }

  /** Clean shutdown — closes WS, stops timers, clears listeners. */
  async disconnect() {
    this._shuttingDown = true;
    this._listenForResume(false);
    this._clearTimers();
    this._dropWaitingTaps();
    this._stale = false;
    this._verifyPending = false;
    this._unavailable = false;
    this._afterCloseDelay = null;
    this._trailOnline = false;
    this._freshFailures = 0;
    this._replacedWs = null;
    this._wakeRetryPending = false;
    this._authLatch = false;
    this._staleListeners.clear();
    this._failPendingConnect(new Error("disconnected"));

    if (this._ws) {
      try {
        this._ws.close();
      } catch {
        // ignore
      }
      this._ws = null;
    }

    this._handshakeComplete = false;
    this._stateListeners.clear();
    this._queueListeners.clear();
    this._devicesListeners.clear();

    this._endRequests();
    for (const resolve of this._ackWaiters.splice(0)) resolve();
  }

  // ── State ─────────────────────────────────────────────────

  getState() {
    return normalizeState(this._unavailable ? null : this._state, this._baseUrl);
  }

  getVolumioUrl() {
    return this._baseUrl;
  }

  getSensorValue(key) {
    const state = this.getState();
    return state[key] || null;
  }

  /** False until the player has said what is in its queue: an empty list then means nothing. */
  get queueKnown() {
    return this._queueKnown;
  }

  get ready() {
    return this._handshakeComplete && this._firstPushStateReceived;
  }

  /**
   * T70-W: true while the shown state may be out of date — from the page being hidden, the socket
   * dropping or a resume starting its verification, until the first pushState while the page is
   * visible. onStaleChange reports flips.
   */
  get stale() {
    return this._stale;
  }

  /** No HA entity in standalone — components that need this must tolerate null. */
  get entityId() {
    return null;
  }

  // ── Devices (single-device stubs) ─────────────────────────

  getDevices() {
    return [
      {
        config_entry_id: STANDALONE_DEVICE_ID,
        name: "Volumio",
        host: this._host,
        port: this._port,
        volumio_url: this._baseUrl,
        entity_id: null,
      },
    ];
  }

  getActiveDeviceId() {
    return STANDALONE_DEVICE_ID;
  }

  getActiveDevice() {
    return this.getDevices()[0];
  }

  /** No-op — standalone is single-device. */
  async setDevice(/* configEntryId */) {
    return;
  }

  /** No-op — standalone is single-device. */
  async refreshDevices() {
    return;
  }

  onDevicesChange(callback) {
    this._devicesListeners.add(callback);
  }

  offDevicesChange(callback) {
    this._devicesListeners.delete(callback);
  }

  // ── Service calls (volumio_ws service name → WS event) ────

  /**
   * Map the service-name surface used by the panel to Socket.IO emits.
   * Wraps responses in `{ response: ... }` to match the HA call_service
   * shape that the panel consumes.
   *
   * Wait-for-response services use _emitAndWait with the appropriate
   * response_key; fire-and-forget mutations return an ack dict shaped
   * like the HA backend's mutation services do.
   */
  async call(name, data = {}) {
    switch (name) {
      // ── Browse / search ──
      case "get_browse_sources": {
        const sources = await this._emitAndWait(
          "getBrowseSources",
          null,
          "getBrowseSources"
        );
        return { response: { sources: sources || [] } };
      }
      case "browse": {
        const result = await this._browse(data.uri);
        return result ? { response: result } : { response: {}, missed: true };
      }
      case "search": {
        const result = await this._search(data.query);
        return result ? { response: result } : { response: {}, missed: true };
      }

      // ── Queue ──
      case "queue_get": {
        const queue = await this._emitAndWait("getQueue", null, "getQueue");
        return { response: { queue: queue || this._queue } }; // no answer: as last known
      }
      case "queue_add":
        return this._fireAndAck("addToQueue", data);
      case "queue_remove":
        return this._fireAndAck("removeFromQueue", { value: data.index });
      case "queue_move":
        return this._fireAndAck("moveQueue", {
          from: data.from_index,
          to: data.to_index,
        });
      case "queue_clear":
        return this._fireAndAck("clearQueue");
      case "queue_play_index":
        return this._fireAndAck("play", { value: data.index });
      case "replace_and_play":
        return this._fireAndAck("replaceAndPlay", data);
      case "save_queue_to_playlist":
        return this._fireAndAck("saveQueueToPlaylist", { name: data.name });

      // ── Playlists ──
      case "playlist_list": {
        const playlists = await this._emitAndWait(
          "listPlaylist",
          null,
          "listPlaylist"
        );
        return { response: { playlists: playlists || [] } };
      }
      case "playlist_create":
        return this._fireAndAck("createPlaylist", { name: data.name });
      case "playlist_delete":
        return this._fireAndAck("deletePlaylist", { name: data.name });
      case "playlist_add_track":
        return this._fireAndAck("addToPlaylist", this._playlistTrackPayload(data));
      case "playlist_remove_track":
        return this._fireAndAck("removeFromPlaylist", this._playlistTrackPayload(data));
      case "playlist_play":
        return this._fireAndAck("playPlaylist", { name: data.name });
      case "playlist_enqueue":
        return this._fireAndAck("enqueue", { name: data.name });

      // ── Favorites ──
      case "favorites_list": {
        // Same approach as coordinator.async_list_favourites: browse the
        // "favourites" URI and flatten navigation.lists[].items.
        const result = await this._browse("favourites");
        if (!result) return { response: { items: [] }, missed: true };
        const lists = result?.navigation?.lists || [];
        const items = [];
        for (const list of lists) {
          if (Array.isArray(list?.items)) items.push(...list.items);
        }
        return { response: { items } };
      }
      case "favorites_add":
        return this._fireAndAck("addToFavourites", data);
      case "favorites_remove":
        return this._fireAndAck("removeFromFavourites", data);

      // ── REST plugin endpoint (used by fetchArtistBio etc) ──
      case "plugin_endpoint": {
        const result = await this._fetchPluginEndpoint(
          data.endpoint,
          data.data
        );
        return { response: result || { success: false, error: "fetch_failed" } };
      }

      default:
        console.warn("[volumio-adapter] Unknown service:", name);
        return { response: { success: false, error: `unknown_service:${name}` } };
    }
  }

  /**
   * A page, or null when no answer came. Volumio returns `ref`, so answers can come in any order. While
   * this player never has, one list is out at a time: an answer without it could be anyone's.
   */
  async _browse(uri) {
    for (;;) {
      while (!this._refSeen && this._browseOut) {
        await this._browseOut;
        await this._nextSocket();
      }
      const ref = String((this._browseRef += 1));
      const answer = this._emitAndWait("browseLibrary", { uri: uri || "", ref }, "browseLibrary:browse", LIST_ANSWER_MS, ref);
      if (!this._refSeen) this._browseOut = answer;
      const result = await answer;
      if (this._browseOut === answer) this._browseOut = null;
      if (result !== RETRY) return result;
      await this._nextSocket();
    }
  }

  /** The lists that are out are asked for again, on a connection where nothing else can answer them. */
  _retryLists() {
    if (!this._pendingResponses.has("browseLibrary:browse")) return;
    while (this._pendingResponses.has("browseLibrary:browse")) this._resolvePending("browseLibrary:browse", RETRY);
    this._reconnectFresh();
  }

  _setRefVersion(version) {
    this._refVersion = version;
    this._refSeen = version !== null;
    if (version === null) safeRemove(listRefsKey(this._host));
    else safeSet(listRefsKey(this._host), version);
  }

  /** Another version than the one that returned the ref may not. */
  _onSystemVersion(data) {
    if (typeof data?.systemversion !== "string") return;
    this._version = data.systemversion;
    if (this._refProven) this._setRefVersion(this._version);
    else if (this._refSeen && this._refVersion !== this._version) {
      this._setRefVersion(null);
      this._retryLists();
    }
  }

  /** A request without an answer took the socket with it: what waited for it goes out on the next one. */
  async _nextSocket() {
    if (this._handshakeComplete || this._shuttingDown) return;
    await new Promise((resolve) => {
      this._ackWaiters.push(resolve);
      setTimeout(resolve, RESPONSE_TIMEOUT_MS);
    });
  }

  /**
   * Search results, or null when no answer came or a newer search took this one's place. The answers
   * don't say which search they belong to: one is out at a time, and only the newest waits for it.
   */
  async _search(query) {
    const seq = (this._searchSeq += 1);
    if (this._searchOut) {
      while (this._searchOut) await this._searchOut;
      await this._nextSocket();
    }
    if (seq !== this._searchSeq) return null;
    this._searchOut = this._emitAndWait("search", { value: query }, "browseLibrary:search", LIST_ANSWER_MS);
    const result = await this._searchOut;
    this._searchOut = null;
    return result;
  }

  /**
   * Invoke a Volumio controller/plugin method over Socket.IO.
   * Fire-and-forget: Volumio does not reply on the pushMethod channel for
   * many controller methods (e.g. appearance setVolumio3UI answers with
   * pushToastMessage + reloadUi, never pushMethod), so this does NOT await
   * a response — awaiting would hang until timeout. Callers that need a
   * return value are not supported here yet (await variant is a separate,
   * orchestrator-gated contract item).
   *
   * Wire shape (captured from Volumio's own frontend):
   *   42["callMethod",{ type, endpoint, method, data }]
   *
   * @param {string} type     - "controller" or "plugin" (varies by target)
   * @param {string} endpoint - e.g. "miscellanea/appearance"
   * @param {string} method   - e.g. "setVolumio3UI"
   * @param {object} [data]   - method-specific payload
   * @returns {object} ack dict { success, command } mirroring _fireAndAck
   */
  async callMethod(type, endpoint, method, data) {
    const payload = { type, endpoint, method };
    if (data !== undefined && data !== null) payload.data = data;
    const sent = await this._emit("callMethod", payload);
    if (!sent) {
      return {
        response: { success: false, command: "callMethod", error: "not_connected" },
      };
    }
    return { response: { success: true, command: "callMethod" } };
  }

  _playlistTrackPayload(data) {
    const payload = { name: data.name, uri: data.uri };
    if (data.service != null) payload.service = data.service;
    return payload;
  }

  async _fireAndAck(event, payload) {
    const sent = await this._emit(event, payload);
    if (!sent) {
      return {
        response: { success: false, command: event, error: "not_connected" },
      };
    }
    return { response: { success: true, command: event } };
  }

  // ── Playback (T70-T: one HTTPS request per tap, see _tap) ─

  play() {
    return this._playTap("play", "playing");
  }

  pause() {
    return this._playTap("pause", "paused");
  }

  /** Aims at the opposite of what the button shows. */
  playPause() {
    return (this.wantedState || this.getState().state) === "playing" ? this.pause() : this.play();
  }

  /** What the last play / pause asked for ("playing" / "paused") while the player doesn't show it yet, or "". */
  get wantedState() {
    return this._wanted?.state || "";
  }

  /** The last next / prev while the track hasn't changed yet, or "". */
  get skipping() {
    return [...this._skips].at(-1)?.cmd || "";
  }

  /** Resolves to the tap's outcome; what it wants shows until the state does. */
  _playTap(cmd, state) {
    const wanted = { state };
    this._wanted = wanted;
    this._fireState(this.getState());
    const tap = this._tap(cmd);
    tap.then((outcome) => this._endPlay(cmd, wanted, outcome));
    return tap;
  }

  async _endPlay(cmd, wanted, outcome) {
    const { state } = wanted;
    await this._shows(outcome, () => this._wanted !== wanted || this.getState().state === state);
    if (this._wanted !== wanted) return; // tapped again meanwhile
    this._wanted = null;
    if (LEFT_OPEN.has(outcome) && this.getState().state !== state) this._reportNoEffect(cmd);
    this._fireState(this.getState());
  }

  /** Resolves to the tap's outcome; it shows as `skipping` until the track changed. */
  _skipTap(cmd) {
    const skip = { cmd };
    if (!this._skips.size) this._skipKey = this._trackKey();
    this._skips.add(skip);
    this._fireState(this.getState());
    const tap = this._tap(cmd);
    tap.then((outcome) => this._endSkip(skip, outcome));
    return tap;
  }

  async _endSkip(skip, outcome) {
    if (outcome !== "ok") await this._shows(outcome, () => !this._skips.has(skip));
    if (!this._skips.delete(skip)) return; // the track changed
    if (outcome !== "ok" && LEFT_OPEN.has(outcome)) this._reportNoEffect(skip.cmd);
    this._fireState(this.getState());
  }

  /** The player answered: give its state a moment to show it. */
  async _shows(outcome, isShown) {
    if (outcome === "unchanged" || !LEFT_OPEN.has(outcome)) return;
    const until = Date.now() + TAP_SHOW_MS;
    while (!isShown() && Date.now() < until) await new Promise((res) => setTimeout(res, 100));
  }

  _trackKey() {
    return JSON.stringify([this._state?.uri ?? null, this._state?.position ?? null]);
  }

  /** A new state is here: a changed track ends the oldest skip. */
  _checkSkips() {
    const key = this._trackKey();
    if (!this._skips.size || key === this._skipKey) return;
    this._skipKey = key;
    this._skips.delete(this._skips.values().next().value);
    this._fireState(this.getState());
  }

  _reportNoEffect(cmd) {
    this.onTapFailed?.({ cmd, outcome: "no_effect" });
  }

  /** Not a tap (T70-T T3: outside the tap allowlist; the panel does not use it): socket event. */
  async stop() {
    await this._emit("stop");
  }

  next() {
    return this._skipTap("next");
  }

  prev() {
    return this._skipTap("prev");
  }

  /**
   * @param {number} position - playback position in SECONDS (adapter contract)
   * Round 5: the device seeks only if the track playing is the one shown at tap time.
   * T70-S: resolves to this seek's tap outcome (see _tap), so its sender can tell it never ran.
   */
  async seek(position) {
    const duration = this.getState().duration;
    const max = Number.isFinite(duration) && duration > 0 ? Math.min(Math.floor(duration), 86400) : 86400;
    return this._tap("seek", Math.max(0, Math.min(max, Math.floor(position))));
  }

  /**
   * @param {number} level - 0-100
   */
  async setVolume(level) {
    if (!this.getState().volumeEnabled) return;
    await this._tap("volume", Math.max(0, Math.min(100, Math.round(level))));
  }

  async mute(muted) {
    if (!this.getState().volumeEnabled) return;
    await this._tap(muted ? "mute" : "unmute");
  }

  async toggleMute() {
    await this.mute(!this.getState().muted);
  }

  async setShuffle(shuffle) {
    await this._tap("random", !!shuffle);
  }

  async setRepeat(repeat) {
    // "one" maps to repeatSingle — no documented WS command for it (T8 open
    // issue). Send `repeat:false` so the UI reflects state, log the gap.
    if (repeat === "one") {
      console.warn(
        "[volumio-adapter] setRepeat('one') not supported (no WS command for repeatSingle)"
      );
      await this._tap("repeat", false);
      return;
    }
    await this._tap("repeat", repeat === "all");
  }

  // ── Player taps (T70-T) ───────────────────────────────────

  /**
   * One player tap (play, pause, next, prev, seek, volume, mute, unmute, random, repeat), sent at
   * once whatever the socket is doing; taps never go on the socket. Round 5: each tap carries a
   * fresh id; the device runs an id once, so a retry reuses it. Toggles are settled by the caller
   * at tap time (playPause, toggleMute).
   * Resolves to the outcome: a device outcome "ok", "unchanged", "timeout", "stale", "refused";
   * or "not_delivered", "limited", "unknown", "auth"; or "replaced", "expired", "dropped".
   */
  _tap(cmd, value) {
    return new Promise((resolve) => {
      const check = TAP_VALUE[cmd];
      if (check ? !check(value) : value !== undefined) {
        this._wt(`tap ${cmd} dropped (invalid value)`);
        this._tapDropped(cmd);
        resolve("dropped");
        return;
      }
      let at;
      if (cmd === "seek") {
        // The one browser rule: not while a next / prev from this page awaits its answer.
        if (this._trackTapsOut > 0) {
          this._wt("seek dropped (a track change is still out)");
          this._tapDropped(cmd);
          resolve("dropped");
          return;
        }
        const s = this._state;
        // Round 6: a track without a queue index (webradio, some services) goes with position
        // null; the device then matches on the uri alone. Without a uri nothing can be checked.
        if (!s || typeof s.uri !== "string" || s.uri === "") {
          this._tapDropped(cmd);
          resolve("dropped");
          return;
        }
        at = { uri: s.uri, position: Number.isInteger(s.position) && s.position >= 0 ? s.position : null };
      }
      const kind = TAP_KIND[cmd];
      if (kind) {
        const i = this._tapQueue.findIndex((t) => TAP_KIND[t.body.cmd] === kind);
        if (i !== -1) {
          const old = this._tapQueue.splice(i, 1)[0];
          this._tapSettled(old, "replaced");
          this._tapDropped(old.body.cmd);
        }
      }
      if (this._tapQueue.length >= TAP_QUEUE_MAX) {
        this._wt(`tap ${cmd} dropped (${TAP_QUEUE_MAX} waiting)`);
        this._tapDropped(cmd);
        resolve("dropped");
        return;
      }
      const body = { id: newTapId(), cmd };
      if (value !== undefined) body.args = { value };
      if (at) body.at = at;
      if (cmd === "next" || cmd === "prev") this._trackTapsOut += 1;
      this._tapQueue.push({ body, queuedAt: Date.now(), touchedAt: touchedAt(), resolve });
      this._pumpTaps();
    });
  }

  /** Round 2: a tap that never left: the panel puts its controls back on the shown state. */
  _tapDropped(cmd) {
    if (!this.onTapDropped) return;
    try {
      this.onTapDropped({ cmd });
    } catch (err) {
      console.error("[volumio-adapter] onTapDropped hook error:", err);
    }
  }

  /** A tap leaves the queue (sent, dropped, expired): a next / prev no longer counts as out. */
  _tapSettled(tap, outcome) {
    if (tap.body.cmd === "next" || tap.body.cmd === "prev") this._trackTapsOut = Math.max(0, this._trackTapsOut - 1);
    tap.resolve(outcome);
  }

  /** Send the next tap, once the one in flight is done with. */
  _pumpTaps() {
    while (this._tapQueue.length && !this._tapInFlight) {
      const tap = this._tapQueue.shift();
      const cmd = tap.body.cmd;
      if (Date.now() - tap.queuedAt > TAP_WAIT_MAX_MS) {
        // The user has moved on: the screen catches up with the real state.
        this._wt(`tap ${cmd} dropped (waited more than ${TAP_WAIT_MAX_MS}ms)`);
        this._tapSettled(tap, "expired");
        this._tapDropped(cmd);
        this._requestState();
        continue;
      }
      this._runTap(tap);
    }
  }

  async _runTap(tap) {
    const cmd = tap.body.cmd;
    this._tapInFlight = true;
    try {
      const sentSeq = this._pushSeq;
      const { outcome, state, reason } = await this._sendTap(tap.body);
      // Round 9: the device's queue was released by its 30 s cap before this tap ran
      // (after_uncertain): kept in the debug trace.
      this._wt(`tap ${cmd}: ${outcome}${reason ? ` (${reason})` : ""}`);
      // The device's own state after the command: shown at once (round 5), unless a pushState
      // came in since the tap was sent (round 6: never over newer socket state).
      if (state && this._pushSeq === sentSeq) this._onDeviceState(state);
      else if (!state && this._pushSeq === sentSeq && DEVICE_OUTCOMES.has(outcome)) this._requestState(); // neither source fresh
      this._tapSettled(tap, outcome);
      // ok / unchanged / stale are silent, and what comes of a play, pause, next or prev shows
      // (_playTap, _skipTap).
      if (outcome === "timeout" && (cmd in TAP_VALUE || cmd.endsWith("mute")) && cmd !== "seek") this._reportNoEffect(cmd);
      if (outcome === "ok" || outcome === "unchanged" || outcome === "timeout" || outcome === "stale") return;
      // Round 6: the device never started it (it waited too long in the device's queue).
      if (outcome === "expired") {
        this._tapDropped(cmd);
        return;
      }
      // What waits was aimed at a state that may be gone (unknown), or can't go (auth, limited).
      if (outcome === "auth" || outcome === "limited" || outcome === "unknown" || outcome === "plugin_outdated") this._dropWaitingTaps();
      if (outcome === "auth") {
        if (this.onUnauthorized) this.onUnauthorized();
        return;
      }
      if (this.onTapFailed) {
        try {
          this.onTapFailed({ cmd, outcome });
        } catch (err) {
          console.error("[volumio-adapter] onTapFailed hook error:", err);
        }
      }
      if (!state) this._requestState();
    } finally {
      this._tapInFlight = false;
      this._pumpTaps();
    }
  }

  _dropWaitingTaps() {
    for (const tap of this._tapQueue.splice(0)) {
      this._wt(`tap ${tap.body.cmd}: dropped`);
      this._tapSettled(tap, "dropped");
      this._tapDropped(tap.body.cmd);
    }
  }

  /**
   * Round 5: a tap's requests, all with the same body (same id): up to TAP_TRIES within
   * TAP_BUDGET_MS, each bounded by TAP_TRY_MS. A try that may not have reached the device (network
   * error, timeout, gateway trouble) is retried; the device runs the id once whichever try reaches
   * it. Resolves { outcome, state }; "unknown" when no try got an answer, or when the last one was
   * turned away but an earlier one may have run.
   */
  async _sendTap(body) {
    const start = Date.now();
    let last = "unknown";
    for (let n = 0; n < TAP_TRIES; n++) {
      const left = TAP_BUDGET_MS - (Date.now() - start);
      if (left <= 0) break;
      if (n > 0) this._wt(`tap ${body.cmd}: retry ${n} (same id)`);
      const r = await this._tapTry(body, Math.min(TAP_TRY_MS, left));
      if (r.outcome !== "retry" && r.outcome !== "retry_not_delivered" && r.outcome !== "retry_busy") {
        const turnedAway = r.outcome === "not_delivered" || r.outcome === "limited" || r.outcome === "plugin_outdated";
        return turnedAway && last === "unknown_sent" ? { outcome: "unknown", state: null } : r;
      }
      // Round 9: "busy" (the device's answer store is full of answers still inside their retry
      // window) ran nothing and is not remembered: retried with the same id like not_delivered,
      // but a budget that ends on it reports unknown (an earlier try may have reached the device).
      last = r.outcome === "retry_not_delivered" && last !== "unknown_sent" ? "not_delivered" : "unknown_sent";
      if (n + 1 < TAP_TRIES && TAP_BUDGET_MS - (Date.now() - start) > TAP_RETRY_GAP_MS) {
        await new Promise((res) => setTimeout(res, TAP_RETRY_GAP_MS));
      }
    }
    return { outcome: last === "not_delivered" ? "not_delivered" : "unknown", state: null };
  }

  /**
   * One request. Resolves { outcome, state, reason? } or { outcome: "retry" | "retry_not_delivered" |
   * "retry_busy" }.
   * Round 6: the try's deadline covers the LAN port discovery too (same signal).
   */
  async _tapTry(body, ms) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), ms);
    try {
      const resp = await this._tapSend(body, ctl.signal);
      if (!resp) return { outcome: "retry_not_delivered" };
      const answer = resp.answer;
      if (resp.status === 200 && answer && answer.id === body.id && DEVICE_OUTCOMES.has(answer.outcome)) {
        if (answer.outcome === "refused" && answer.reason === "busy") return { outcome: "retry_busy" };
        const st = answer.state;
        const reason = typeof answer.reason === "string" ? answer.reason : undefined;
        return { outcome: answer.outcome, state: st && typeof st === "object" && !Array.isArray(st) ? st : null, reason };
      }
      return { outcome: this._tapStatusOutcome(resp.status, answer) };
    } catch {
      return { outcome: "retry" };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * One tap request on the wire. Resolves { status, answer } (answer null when the body is not
   * JSON) or null when nothing was sent; rejects when no answer came. Subclass override point (P9-A:
   * the phone app sends it natively).
   */
  async _tapSend(body, signal) {
    const req = await this._tapRequest(body, signal);
    if (!req) return null;
    const [url, init] = req;
    const resp = await fetch(url, { ...init, cache: "no-store", signal });
    let answer = null;
    try {
      answer = await resp.json();
    } catch {
      // not JSON
    }
    return { status: resp.status, answer };
  }

  /**
   * LAN: the plugin's POST /api/tap on its Express port (discovered from cloud-config.json, the
   * pairing path's discovery; same host, so the plugin's CORS rule admits a page on :3000 too).
   * Subclass override point. null = not reachable right now (nothing was sent).
   */
  async _tapRequest(body, signal) {
    const base = await this._cloudApiBase(signal);
    if (!base) return null;
    return [
      `${base}/api/tap`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        credentials: "omit",
        redirect: "error",
      },
    ];
  }

  /**
   * LAN: a non-answer status. 400 / 403 / 413 / 415 never reached a command (not_delivered); 404
   * means a plugin without the tap route (round 6: plugin_outdated); anything else may be a
   * passing fault: retry. Subclass override point.
   */
  _tapStatusOutcome(status) {
    if (status === 404) return "plugin_outdated";
    if (status === 400 || status === 403 || status === 413 || status === 415) return "not_delivered";
    return "retry";
  }

  /**
   * Round 5: the device's state from a tap answer, shown at once (it does not change the stale /
   * verification marks of the socket).
   */
  _onDeviceState(data) {
    data._receivedAt = new Date().toISOString();
    this._state = data;
    this._unavailable = false;
    const next = normalizeState(this._state, this._baseUrl);
    if (stateChanged(this._lastState, next)) {
      this._lastState = next;
      this._fireState(next);
    }
  }

  /**
   * After a failed or dropped tap: ask for the real state on a verified socket. Otherwise the
   * running wake / reconnect verification delivers it.
   */
  _requestState() {
    if (this._stale || !this._handshakeComplete || !this._ws || this._ws.readyState !== WebSocket.OPEN) return;
    this._send("getState");
  }

  onStaleChange(callback) {
    this._staleListeners.add(callback);
  }

  offStaleChange(callback) {
    this._staleListeners.delete(callback);
  }

  _setStale(stale) {
    if (this._stale === stale) return;
    this._stale = stale;
    this._wt(stale ? "stale" : "fresh state shown");
    for (const cb of this._staleListeners) {
      try {
        cb(stale);
      } catch (err) {
        console.error("[volumio-adapter] Stale listener error:", err);
      }
    }
  }

  /** T70-T (T7): show "unavailable" (connection trouble) or the last real state again. */
  _setUnavailable(on) {
    if (this._unavailable === on) return;
    this._unavailable = on;
    this._wt(on ? "connection trouble: unavailable" : "state available again");
    const next = this.getState();
    this._lastState = next;
    this._fireState(next);
  }

  // ── Subscriptions ─────────────────────────────────────────

  onStateChange(callback) {
    this._stateListeners.add(callback);
  }

  offStateChange(callback) {
    this._stateListeners.delete(callback);
  }

  onQueueChange(callback) {
    this._queueListeners.add(callback);
  }

  offQueueChange(callback) {
    this._queueListeners.delete(callback);
  }

  // ── REST plugin endpoint (direct fetch — same origin) ─────

  /**
   * Same envelope handling as HAAdapter._fetchPluginEndpoint, but goes
   * direct to Volumio (no HA proxy). Returns the inner `data` field on
   * success, or null on any failure.
   */
  async _fetchPluginEndpoint(endpoint, data) {
    try {
      const resp = await this._rest(endpoint, data);
      if (!resp.ok) {
        // T70: in cloud mode a 401 means the device-host cookie/session ended.
        if (resp.status === 401 && this.onUnauthorized) this.onUnauthorized();
        return null;
      }
      const result = await resp.json();
      // Outer envelope mirrors what the HA backend returns.
      if (!result || result.success === false) return null;
      return result.data;
    } catch {
      return null;
    }
  }

  /**
   * POST /api/v1/pluginEndpoint {endpoint, data}. Resolves a Response (or the same { ok, status,
   * json() } surface); rejects on a network failure. Subclass override point (P9-A).
   */
  _rest(endpoint, data) {
    return fetch(`${this._baseUrl}/api/v1/pluginEndpoint`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ endpoint, data }),
    });
  }

  async fetchArtistBio(artistName) {
    if (!artistName) return null;
    const data = await this._fetchPluginEndpoint("metavolumio", {
      mode: "storyArtist",
      artist: artistName,
    });
    if (!data || data.success === false || !data.value) return null;
    return typeof data.value === "string" ? data.value : null;
  }

  async fetchSimilarArtists(artistName) {
    if (!artistName) return [];
    const data = await this._fetchPluginEndpoint("getSimilarArtists", {
      artist: artistName,
    });
    return Array.isArray(data) ? data : [];
  }

  async fetchAlbumStory(artistName, albumName) {
    if (!artistName || !albumName) return null;
    const data = await this._fetchPluginEndpoint("metavolumio", {
      mode: "storyAlbum",
      artist: artistName,
      album: albumName,
    });
    if (!data || data.success === false || !data.value) return null;
    return typeof data.value === "string" ? data.value : null;
  }

  async fetchAlbumCredits(artistName, albumName) {
    if (!artistName || !albumName) return [];
    const data = await this._fetchPluginEndpoint("metavolumio", {
      mode: "creditsAlbum",
      artist: artistName,
      album: albumName,
    });
    if (!data || data.success === false || !Array.isArray(data.value)) return [];
    return data.value;
  }

  // ── Cloud pairing (plugin Express, discovered port) ───────
  //
  // The /api/cloud and /api/pair routes live on the plugin's Express
  // server, whose port is discovered at runtime from cloud-config.json
  // — written by the plugin on every start and served by BOTH origins
  // from the shared ui dir. That keeps these methods working when the
  // page is served by Volumio's :3000; CORS on the Express side
  // permits same-host cross-port calls.

  /**
   * Resolve and cache the Express server's base URL from
   * cloud-config.json. Fetched RELATIVE to the page so it resolves
   * under both origins and any path prefix. A failed discovery is not
   * cached — the next call retries. Never throws; resolves to null
   * when the config is unreachable, non-JSON (SPA fallback), or holds
   * an invalid port.
   */
  async _cloudApiBase(signal) {
    if (this._cloudApiBaseUrl) return this._cloudApiBaseUrl;
    try {
      const resp = await fetch("cloud-config.json", signal ? { signal } : undefined);
      if (!resp.ok) return null;
      const contentType = resp.headers.get("content-type") || "";
      if (!contentType.includes("application/json")) return null;
      const cfg = await resp.json();
      const port = cfg && cfg.port;
      if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
      const { protocol, hostname } = window.location;
      this._cloudApiBaseUrl = `${protocol}//${hostname}:${port}`;
      return this._cloudApiBaseUrl;
    } catch {
      return null;
    }
  }

  /**
   * Read cloud/tunnel status from the plugin's Express server. Never
   * throws: failed port discovery, network failure, non-OK, or a
   * non-JSON body all collapse to the same "unavailable" shape the
   * route itself reports when the cloud service is down.
   */
  async fetchCloudStatus() {
    const unavailable = {
      state: "unavailable",
      detail: "cloud service not running",
      deviceId: "",
    };
    const base = await this._cloudApiBase();
    if (!base) return unavailable;
    try {
      const resp = await fetch(`${base}/api/cloud`);
      if (!resp.ok) return unavailable;
      // A 200 alone doesn't prove the route exists — a plugin without
      // the cloud routes answers any GET with index.html via the SPA
      // fallback. Require a JSON content-type before parsing.
      const contentType = resp.headers.get("content-type") || "";
      if (!contentType.includes("application/json")) return unavailable;
      return await resp.json();
    } catch {
      return unavailable;
    }
  }

  /**
   * Submit a pairing code to the plugin's Express server. Resolves to
   * { ok, status, body } where body is the parsed JSON response, or
   * null when the response has no JSON body. Never throws — failed
   * port discovery or a network failure resolves to
   * { ok: false, status: 0, body: null }.
   * T70: `origin` is the API origin the last /api/cloud snapshot showed; when it is a string it is
   * sent along, so the plugin refuses (409 "stale") a code typed against another server.
   * The code leaves the page encrypted to the player's current key (sealCode).
   */
  async submitPairCode(code, origin) {
    const base = await this._cloudApiBase();
    if (!base) return { ok: false, status: 0, body: null };
    try {
      const { pairKey } = await this.fetchCloudStatus();
      if (!pairKey) return { ok: false, status: 409, body: null };
      const sealed = sealCode(code, pairKey);
      const resp = await fetch(`${base}/api/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(typeof origin === "string" ? { sealed, origin } : { sealed }),
      });
      let body = null;
      const contentType = resp.headers.get("content-type") || "";
      if (contentType.includes("application/json")) {
        try {
          body = await resp.json();
        } catch {
          // JSON content-type but unparseable body — leave body null.
        }
      }
      return { ok: resp.ok, status: resp.status, body };
    } catch {
      return { ok: false, status: 0, body: null };
    }
  }

  // ── EIO3 transport — open / handshake ─────────────────────

  /**
   * Open the WebSocket and run the EIO3 handshake. Returns a Promise that
   * resolves when SIO connect ack ("40") arrives, rejects on timeout.
   */
  _open() {
    return new Promise((resolve, reject) => {
      const url = this._wsUrl();
      let ws;
      try {
        ws = this._newSocket(url);
      } catch (err) {
        reject(err);
        return;
      }

      this._ws = ws;
      this._openedAt = Date.now();
      this._lastTxAt = this._openedAt; // the server's heartbeat runs from the connection
      this._pingSeq = 0;
      this._pongSeq = 0;
      this._probeSeq = 0;
      this._wt("socket opening");
      this._handshakeComplete = false;
      this._connectResolve = resolve;
      this._connectReject = reject;

      // Handshake timeout
      this._connectTimer = setTimeout(() => {
        if (this._handshakeComplete) return;
        const msg = `EIO3 handshake to ${this._host}:${this._port} timed out after ${HANDSHAKE_TIMEOUT_MS}ms`;
        console.warn("[volumio-adapter]", msg);
        try {
          ws.close();
        } catch {
          // ignore
        }
        this._failPendingConnect(new Error(msg));
      }, HANDSHAKE_TIMEOUT_MS);

      ws.addEventListener("open", () => {
        if (this._ws === ws) this._wt(`socket open (${Date.now() - this._openedAt}ms after opening)`);
      });

      ws.addEventListener("message", (evt) => {
        // T70-L: frames from a socket this adapter dropped (and replaced) are ignored: a page that
        // wakes up can still deliver what the old socket buffered while it slept.
        if (this._ws !== ws) return;
        if (typeof evt.data === "string") this._onMessage(evt.data);
      });

      ws.addEventListener("error", (err) => {
        console.warn("[volumio-adapter] WebSocket error:", err);
      });

      ws.addEventListener("close", (evt) => {
        const code = evt && typeof evt.code === "number" ? evt.code : 0;
        // A socket this adapter already dropped (and replaced) must not tear down its successor.
        // T70-L round 2: but the device host's session close (4401 / 4503) it received while the
        // page slept still reaches the session path (_onReplacedClose).
        if (this._ws !== ws) {
          if (ws === this._replacedWs) this._onReplacedClose(code);
          return;
        }
        this._wt(`socket closed, code ${code} (${Date.now() - this._openedAt}ms after opening)`);
        this._lastCloseCode = code;
        // T70-W round 2: a resume / recovery that found this socket closing waited for this event
        // (and its code). The device host's session codes keep their own retry (4401 fast retry,
        // backoff); anything else reconnects as the deferred caller wanted: now, or (round 4) after
        // its no-state backoff. Round 5: decided before the one reconnect is scheduled.
        // T70-L: a close while a resume probe is out answers that probe (the socket died while the
        // page slept): reconnect now, as the probe deadline would, not after the normal backoff.
        const after = this._afterCloseDelay ?? (this._probeTimer ? 0 : null);
        this._afterCloseDelay = null;
        this._handleConnectionLost(after !== null && code !== 4401 && code !== 4503 ? after : undefined);
      });
    });
  }

  /**
   * The socket itself: a WebSocket, or an object with the same readyState / send / close /
   * addEventListener surface. Subclass override point (P9-A).
   */
  _newSocket(url) {
    return new WebSocket(url);
  }

  _onMessage(raw) {
    if (!raw) return;
    const packetType = raw[0];

    if (packetType === "0") {
      this._wt("EIO open packet");
      this._parseOpenPacket(raw);
      return;
    }
    if (raw === "40") {
      this._wt("namespace connected (40)");
      this._onHandshakeAck();
      return;
    }
    if (packetType === "3") {
      this._pongSeq += 1;
      // PONG — clear the pong-timeout watchdog.
      if (this._pongTimer) {
        clearTimeout(this._pongTimer);
        this._pongTimer = null;
      }
      // T70-W: a pong proves a resume probe's socket alive; the fresh state must still follow
      // (_awaitFresh). Round 4: only the pong to the probe's own ping (pongs come in ping order):
      // a pong to an earlier ping may have been buffered while the page was frozen.
      if (this._probeTimer && this._pongSeq >= this._probeSeq) {
        clearTimeout(this._probeTimer);
        this._probeTimer = null;
        this._verifyPending = false; // T70-T: proven alive since the page hid
        this._wt("pong: socket alive, waiting for the fresh state");
        this._awaitFresh();
      }
      return;
    }
    if (packetType === "2") {
      // Server PING (unexpected in EIO3 client-ping model) — respond.
      this._sendRaw("3");
      return;
    }
    if (packetType === "4") {
      if (raw[1] === "2") {
        this._dispatchEvent(raw);
        return;
      }
      if (raw[1] === "1") {
        // SIO disconnect
        this._handleConnectionLost();
        return;
      }
      return;
    }
    if (packetType === "1") {
      // EIO close
      this._handleConnectionLost();
      return;
    }
  }

  _parseOpenPacket(raw) {
    try {
      const data = JSON.parse(raw.slice(1));
      this._sid = data.sid || null;
      this._pingIntervalMs = data.pingInterval || PING_INTERVAL_DEFAULT_MS;
      this._pingTimeoutMs = data.pingTimeout || PING_TIMEOUT_DEFAULT_MS;
    } catch (err) {
      console.warn("[volumio-adapter] Failed to parse EIO3 Open packet:", err);
    }
  }

  _onHandshakeAck() {
    this._handshakeComplete = true;
    for (const resolve of this._ackWaiters.splice(0)) resolve();
    this._verifyPending = false; // T70-T: a new socket, alive now
    this._reconnectAttempts = 0;
    this._wakeRetries = 0; // T70-L: connected: the wake is over
    this._authLatch = false; // round 3: the device host accepted us again
    this._replacedWs = null;
    this._everConnected = true;
    this._fastRetryUsed = false;
    if (this.onConnected) {
      try {
        this.onConnected();
      } catch (err) {
        console.error("[volumio-adapter] onConnected hook error:", err);
      }
    }

    if (this._connectTimer) {
      clearTimeout(this._connectTimer);
      this._connectTimer = null;
    }
    if (this._connectResolve) {
      const resolve = this._connectResolve;
      this._connectResolve = null;
      this._connectReject = null;
      resolve();
    }

    this._startPingLoop();

    // Mirror coordinator._on_connect — request initial state + sources. The queue too: Volumio sends
    // it unasked only when it changes. All three only read what Volumio has in memory: safe at any time.
    this._wt("getState sent");
    this._emit("getState");
    this._emit("getBrowseSources");
    this._queueKnown = false;
    this._queueDoubted = false;
    this._emit("getQueue");
    this._refProven = false;
    this._listsChanged = false;
    this._version = "";
    this._endStart(false); // a new connection may be a Volumio that was just restarted
    this._startSaidNo = false;
    this._askStarted();
    // T70-W round 2: after a reconnect the stale mark lifts only with a pushState: bound the wait.
    this._afterCloseDelay = null;
    if (this._stale) this._awaitFresh();
  }

  _dispatchEvent(raw) {
    let payload;
    try {
      payload = JSON.parse(raw.slice(2));
    } catch {
      console.warn("[volumio-adapter] Failed to parse SIO event JSON");
      return;
    }
    if (!Array.isArray(payload) || payload.length < 1) return;

    const event = payload[0];
    const data = payload.length > 1 ? payload[1] : null;

    switch (event) {
      case "pushState":
        this._onPushState(data);
        break;
      case "pushQueue":
        this._onPushQueue(data);
        break;
      case "pushBrowseSources":
        this._onPushBrowseSources(data);
        break;
      case "pushListPlaylist":
        this._resolvePending("listPlaylist", Array.isArray(data) ? data : []);
        break;
      case "pushBrowseLibrary":
        this._onPushBrowseLibrary(data);
        break;
      case "pushSystemVersion":
        this._onSystemVersion(data);
        break;
      case "pushMyCollectionStats":
        this._onStartAnswer(data);
        break;
      case "pushMethod":
        this._resolvePending("callMethod", data);
        break;
      case "closeAllModals":
      case "pushMultiRoomDevices":
        // Unsolicited handshake-time events from Volumio — ignored.
        break;
      default:
        // Silent — many Volumio events aren't relevant to the panel.
        break;
    }
  }

  // ── Event handlers ────────────────────────────────────────

  _onPushState(data) {
    if (!data || typeof data !== "object") return;
    // Stamp arrival time — used by progress interpolation in player-bar.
    data._receivedAt = new Date().toISOString();
    this._state = data;
    this._firstPushStateReceived = true;
    this._unavailable = false; // T70-T (T7): real state again (the diff below fires it)
    // Round 4: while the resume probe is unanswered (or the socket is closing), a pushState proves
    // nothing: the browser may have buffered it before the page froze, on a socket that is dead
    // now. It is shown, but verification goes on. The probe pings BEFORE it asks for the state, so
    // the server's answer to that getState comes after the probe's pong: the first pushState after
    // that pong is fresh. T70-T (P2): the same from the page hiding until that pong or a new
    // socket's handshake (_verifyPending), so a hide / show inside the resume debounce (which
    // clears the probe until the trailing check) cannot count a buffered pushState as fresh.
    const unverified =
      !!this._probeTimer || this._verifyPending || (!!this._ws && this._ws.readyState >= WS_CLOSING);
    // Round 6/7: only a socket update accepted as fresh counts against a tap answer's state (a
    // buffered pre-pong frame during the wake probe does not).
    if (!unverified) this._pushSeq += 1;
    if (this._stale) this._wt(`pushState "${data.title || ""}"${this._pageHidden() ? " (page hidden)" : ""}${unverified ? " (before the probe's pong: not fresh)" : ""}`);
    if (!unverified) {
      this._clearProbe(); // T70-W: alive, and fresh
      this._freshFailures = 0;
    }

    const next = normalizeState(this._state, this._baseUrl);
    if (stateChanged(this._lastState, next)) {
      this._lastState = next;
      this._fireState(next);
    }
    this._checkSkips();
    // T70-W: the first verified pushState while the page is visible is fresh. Taps don't use the
    // socket (T70-T). The socket's frames carry no ack; a send after the probe's pong reaches the
    // server typically within one round trip, but no bound is enforced.
    if (!unverified && this._stale && !this._pageHidden()) this._setStale(false);
  }

  _onPushQueue(data) {
    const queue = Array.isArray(data) ? data : [];
    if (!queue.length && !this._queueKnown && !this._started && Date.now() - this._openedAt < START_WAIT_MS) {
      // A Volumio that is starting has not read its queue yet: asked again when it has (_endStart).
      this._queueDoubted = true;
      this._resolvePending("getQueue", this._queue);
      return;
    }
    this._queueKnown = true;
    this._queue = queue;
    // Resolve any pending getQueue waiters first (FIFO).
    this._resolvePending("getQueue", queue);
    this._notifyQueue(queue);
  }

  _onPushBrowseSources(data) {
    this._browseSources = Array.isArray(data) ? data : [];
    this._resolvePending("getBrowseSources", this._browseSources);
  }

  /**
   * Volumio sends pushBrowseLibrary for BOTH browse and search emits.
   * Route by content: search responses carry navigation.isSearchResult =
   * true, browse responses the request's ref (see _browse). A list Volumio
   * can't open gets no answer, only an error message to every client that
   * doesn't say which list: that request ends at LIST_ANSWER_MS.
   */
  _onPushBrowseLibrary(data) {
    if (data?.navigation?.isSearchResult) {
      this._resolvePending("browseLibrary:search", data);
      return;
    }
    const { ref, ...page } = data || {};
    this._onBrowseAnswer(page, ref);
  }

  _onBrowseAnswer(page, ref) {
    // Volumio also sends lists nobody asked for (LIST_CHANGES).
    if (ref === undefined) {
      if (this._refSeen) return;
      if (this._listsChanged) {
        this._retryLists();
        return;
      }
    } else if (!this._refProven) {
      this._refProven = true;
      this._setRefVersion(this._version || this._refVersion || "");
    }
    this._resolvePending("browseLibrary:browse", page, ref);
  }

  // ── Volumio still starting ────────────────────────────────

  /**
   * getMyCollectionStats is the one question about MPD that is safe at any time: Volumio answers ""
   * until its MPD connection is up, then counts. Sent with the first requests of a connection, so on
   * a running player the answer is there before a list is asked for. No answer means a Volumio that
   * can't say, unless it already said "".
   */
  _askStarted() {
    this._startTimer = setTimeout(
      () => (this._startSaidNo ? this._askStarted() : this._endStart(true)), START_SILENT_MS);
    this._send("getMyCollectionStats");
  }

  _onStartAnswer(stats) {
    if (this._started) return;
    if (stats !== "") {
      this._endStart(true);
      return;
    }
    this._startSaidNo = true;
    if (this._queueDoubted && Date.now() - this._openedAt >= START_WAIT_MS) {
      this._queueDoubted = false; // MPD may never start: this answer is believed
      this._send("getQueue");
    }
    clearTimeout(this._startTimer);
    this._startTimer = setTimeout(() => this._askStarted(), START_ASK_MS);
  }

  /** started: held requests go out. Not started (connection gone): they are refused. */
  _endStart(started) {
    clearTimeout(this._startTimer);
    this._startTimer = null;
    this._started = started;
    if (started && (this._queueDoubted || this._startSaidNo)) this._send("getQueue");
    if (started) this._send("getSystemVersion");
    const waiters = [...this._startWaiters];
    this._startWaiters.clear();
    for (const settle of waiters) settle(started);
  }

  /** The connection is gone: what was asked on it is never answered. */
  _endRequests() {
    this._endStart(false);
    for (const key of [...this._pendingResponses.keys()]) {
      while (this._pendingResponses.has(key)) this._resolvePending(key, null);
    }
  }

  /** Resolves true once MUSIC_EVENTS may be sent, false when the connection ends or it takes too long. */
  _awaitStarted() {
    if (this._started) return Promise.resolve(true);
    if (!this._handshakeComplete) return Promise.resolve(false);
    return new Promise((resolve) => {
      const settle = (started) => {
        clearTimeout(timer);
        this._startWaiters.delete(settle);
        resolve(started);
      };
      const timer = setTimeout(() => settle(false), START_WAIT_MS);
      this._startWaiters.add(settle);
    });
  }

  // ── Emit / pending response (FIFO) ────────────────────────

  /**
   * Send a Socket.IO event. Returns false if the underlying WS is not open;
   * callers use this to surface failures via _fireAndAck.
   */
  async _emit(event, data) {
    if (event === "stop") this._playSeq += 1; // no held song starts after it
    if (MUSIC_EVENTS.has(event) && !this._started) {
      const play = PLAY_EVENTS.has(event) ? (this._playSeq += 1) : 0;
      if (!(await this._awaitStarted()) || (play && play !== this._playSeq)) return false;
    }
    return this._send(event, data);
  }

  /** Synchronous body of _emit. */
  _send(event, data) {
    if (!this._ws || this._ws.readyState !== WebSocket.OPEN || !this._handshakeComplete) {
      console.warn(`[volumio-adapter] Cannot emit '${event}': not connected`);
      return false;
    }
    if (LIST_CHANGES.has(event)) this._listsChanged = true;
    const payload =
      data !== undefined && data !== null
        ? JSON.stringify([event, data])
        : JSON.stringify([event]);
    return this._sendRaw(`42${payload}`);
  }

  _sendRaw(message) {
    try {
      this._ws.send(message);
      this._lastTxAt = Date.now(); // T70-L round 2: renews the server's heartbeat deadline
      return true;
    } catch (err) {
      console.warn("[volumio-adapter] send failed:", err);
      return false;
    }
  }

  /**
   * Emit an event and await the matching push response. Multiple concurrent
   * calls sharing `responseKey` are queued FIFO; push handlers resolve the
   * oldest waiter. Returns null on disconnect, send failure, or timeout.
   */
  async _emitAndWait(event, data, responseKey, timeoutMs = RESPONSE_TIMEOUT_MS, ref) {
    if (!this._ws || this._ws.readyState !== WebSocket.OPEN || !this._handshakeComplete) {
      console.warn(
        `[volumio-adapter] Cannot emit ${event} and wait for ${responseKey}: not connected`
      );
      return null;
    }
    if (MUSIC_EVENTS.has(event) && !(await this._awaitStarted())) return null;

    const key = responseKey || event;

    return new Promise((resolve) => {
      let queue = this._pendingResponses.get(key);
      if (!queue) {
        queue = [];
        this._pendingResponses.set(key, queue);
      }

      const entry = { resolve, timer: null, ref };
      queue.push(entry);

      entry.timer = setTimeout(() => {
        // Remove THIS entry; siblings keep their slot in FIFO order.
        const q = this._pendingResponses.get(key);
        if (q) {
          const idx = q.indexOf(entry);
          if (idx !== -1) q.splice(idx, 1);
          if (q.length === 0) this._pendingResponses.delete(key);
        }
        console.warn(`[volumio-adapter] Timeout waiting for ${event}`);
        resolve(null);
        // Its answer may still come, and would be taken for the next search's or list's.
        const isUnmarked = event === "search" || (event === "browseLibrary" && !this._refSeen);
        if (isUnmarked && this._handshakeComplete) this._reconnectFresh();
      }, timeoutMs);

      const sent = this._sendRaw(
        `42${
          data !== undefined && data !== null
            ? JSON.stringify([event, data])
            : JSON.stringify([event])
        }`
      );

      if (!sent) {
        // Roll back the pending entry — send refused.
        clearTimeout(entry.timer);
        const q = this._pendingResponses.get(key);
        if (q) {
          const idx = q.indexOf(entry);
          if (idx !== -1) q.splice(idx, 1);
          if (q.length === 0) this._pendingResponses.delete(key);
        }
        resolve(null);
      }
    });
  }

  /**
   * Resolve the oldest pending waiter for `key`. Mirrors
   * coordinator._resolve_pending — skips entries whose timer already fired
   * and trims the map entry when empty. With a `ref`: the waiter with that
   * ref, or nobody.
   */
  _resolvePending(key, value, ref) {
    const queue = this._pendingResponses.get(key);
    if (!queue || queue.length === 0) return;
    const index = ref === undefined ? 0 : queue.findIndex((e) => e.ref === ref);
    if (index === -1) return;
    const [entry] = queue.splice(index, 1);
    if (entry) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.resolve(value);
    }
    if (queue.length === 0) this._pendingResponses.delete(key);
  }

  // ── Ping loop ─────────────────────────────────────────────

  _startPingLoop() {
    this._stopPingLoop();
    const intervalMs = Math.max(this._pingIntervalMs - PING_MARGIN_MS, 1000);

    this._pingTimer = setInterval(() => {
      if (!this._ws || this._ws.readyState !== WebSocket.OPEN) {
        this._stopPingLoop();
        return;
      }
      const sent = this._sendPing();
      if (!sent) {
        this._stopPingLoop();
        return;
      }
      // Watchdog: if no pong within timeout, treat as disconnected.
      if (this._pongTimer) clearTimeout(this._pongTimer);
      this._pongTimer = setTimeout(() => {
        this._pongTimer = null;
        // T70-W round 3: a socket already closing gets its native close event (with its code:
        // 4401 / 4503) — let that handler process it rather than detach the socket here.
        if (this._ws && this._ws.readyState >= WS_CLOSING) return;
        if (this._awaitsQueue()) return; // the next ping looks again
        console.warn(
          `[volumio-adapter] PONG timeout (${this._pingTimeoutMs}ms) — connection lost`
        );
        this._handleConnectionLost();
      }, this._pingTimeoutMs);
    }, intervalMs);
  }

  /** The first queue answer of this connection can still be on its way. */
  _awaitsQueue() {
    return !this._queueKnown && !this._queueDoubted && Date.now() - this._openedAt < QUEUE_WAIT_MS;
  }

  /** Round 4: one EIO ping, numbered (see _pingSeq). */
  _sendPing() {
    if (!this._sendRaw("2")) return false;
    this._pingSeq += 1;
    return true;
  }

  _stopPingLoop() {
    if (this._pingTimer) {
      clearInterval(this._pingTimer);
      this._pingTimer = null;
    }
    if (this._pongTimer) {
      clearTimeout(this._pongTimer);
      this._pongTimer = null;
    }
  }

  // ── Connection lost / reconnect ───────────────────────────

  /**
   * @param {number} [reconnectIn] T70-W: a deferred resume / recovery's delay (0 = reconnect now
   *   with the backoff reset); omitted = the normal 4401 fast retry / backoff.
   */
  _handleConnectionLost(reconnectIn) {
    if (this._shuttingDown) return;
    const wasConnected = this._handshakeComplete;
    this._wt(`connection lost${reconnectIn === undefined ? "" : ` (reconnect in ${reconnectIn}ms wanted)`}`);

    this._handshakeComplete = false;
    this._endRequests();
    this._stopPingLoop();
    this._clearProbe();
    // T70-W: the last state stays on screen, marked stale until a fresh pushState. T70-T (T7): it
    // stays (taps keep working) until the connection is in trouble (_reportTrouble).
    if (wasConnected) this._setStale(true);

    // Reject any pending connect() so caller doesn't hang.
    this._failPendingConnect(new Error("connection lost"));

    if (this._ws) {
      try {
        this._ws.close();
      } catch {
        // ignore
      }
      this._ws = null;
    }

    const closeCode = this._lastCloseCode;
    this._lastCloseCode = 0;
    // T70-L round 2: a session close ends the wake's fast retries: the next upgrades are likely
    // refused by the device host (HTTP 401, seen as 1006) and keep the auth backoff below.
    // Round 3: latched until the next handshake, so a wake in between does not re-arm them.
    if (closeCode === 4401 || closeCode === 4503) {
      this._authLatch = true;
      this._wakeRetries = 0;
    }
    // T70-L round 2: the first connect attempt after a wake that fails may be the device host
    // refusing an ended session: its HTTP 401 upgrade reads as 1006, and a page that was frozen can
    // lose its old socket's 4401 (Chrome reports a close received while frozen as 1006). Report it
    // at once so the host page checks the session now, not after the backoff (cloud only: LAN sets
    // no trouble hook).
    const firstWakeFailure =
      !wasConnected &&
      reconnectIn === undefined &&
      this._wakeRetries === WAKE_RETRIES &&
      Date.now() <= this._wakeRetryUntil;
    if (firstWakeFailure) this._wt("first connect after the wake failed -> connection trouble (session check)");
    this._reportTrouble(closeCode, firstWakeFailure);
    // T70: 4401 = the device host ended this session's socket; one immediate retry (the shell's
    // session check decides whether a sign-in round trip is needed), then the normal backoff.
    if (closeCode === 4401 && !this._fastRetryUsed) {
      this._fastRetryUsed = true;
      this._scheduleReconnect(0);
      return;
    }
    if (reconnectIn === 0) {
      this.reconnectNow();
      return;
    }
    // T70-L: a connect attempt that failed right after a wake (the network may still be coming
    // up) is retried soon, a few times, without counting as a backoff attempt. The device host's
    // session codes (4401 / 4503) keep their own path. Round 2: only while the retry itself still
    // falls inside the wake window.
    if (
      reconnectIn === undefined &&
      !wasConnected &&
      this._wakeRetries > 0 &&
      Date.now() + WAKE_RETRY_MS <= this._wakeRetryUntil
    ) {
      this._wakeRetries -= 1;
      this._wt(`connect failed after the wake: retry in ${WAKE_RETRY_MS}ms (${this._wakeRetries} fast retries left)`);
      this._scheduleWakeRetry();
      return;
    }
    this._scheduleReconnect(reconnectIn);
  }

  /**
   * T70-L round 2: a socket a resume / recovery replaced closed later with the device host's
   * session code (a frozen page can wake with that close still queued while the socket reads
   * OPEN). Not connected yet: the session path runs as if it had closed in place: report it (the
   * shell checks the session now), the replacement counts as the one fast retry, and the next
   * failures take the auth backoff instead of wake retries. Already connected again: the new
   * socket proves the session, nothing to do.
   */
  _onReplacedClose(code) {
    this._replacedWs = null;
    this._wt(`the replaced socket closed, code ${code}`);
    if (code !== 4401 && code !== 4503) return;
    if (this._shuttingDown || this._handshakeComplete) return;
    this._wt(`the replaced socket closed with ${code} -> session path`);
    this._authLatch = true;
    this._wakeRetries = 0;
    this._fastRetryUsed = true;
    this._reconnectAttempts = Math.max(this._reconnectAttempts, 1);
    if (this._wakeRetryPending) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
      this._wakeRetryPending = false;
      this._scheduleReconnect();
    }
    this._reportTrouble(code);
  }

  /**
   * T70: tell the host page that the connection is in trouble: the first connect failed, two
   * consecutive reconnects failed, or the device host closed the socket with 4401 (session ended)
   * / 4503 (session check unavailable). Round 2 (#8): reported on EVERY failure while in trouble
   * (paced by the reconnect backoff), not once per episode, so the host page re-probes the session
   * while the device stays unreachable; it debounces. An episode ends at the next ack.
   * T70-L round 2: `force` = the first failed connect after a wake (see _handleConnectionLost).
   * T70-T (T7): trouble is also when the screen switches to "unavailable" (LAN and cloud alike).
   */
  _reportTrouble(closeCode, force = false) {
    const threshold =
      !this._everConnected || this._reconnectAttempts >= 2 || closeCode === 4401 || closeCode === 4503;
    if (!threshold && !force) return;
    // Round 2: the forced early report (one failed connect after a wake) only starts the shell's
    // session check; "unavailable" needs the real trouble threshold.
    // A hidden page is often cut off by the phone itself: that says nothing about the player.
    if (threshold && !this._pageHidden()) this._setUnavailable(true);
    if (!this.onConnectionTrouble) return;
    try {
      this.onConnectionTrouble({ attempt: this._reconnectAttempts, closeCode });
    } catch (err) {
      console.error("[volumio-adapter] onConnectionTrouble hook error:", err);
    }
  }

  // ── Page resume (T70-W) ───────────────────────────────────

  /**
   * Resume hooks, LAN and cloud alike: page hidden -> stale; visible again, bfcache pageshow,
   * network back or window focus -> _resume() (debounced).
   */
  _listenForResume(on) {
    if (typeof window === "undefined" || typeof document === "undefined") return;
    if (on === this._resumeListening) return;
    this._resumeListening = on;
    const method = on ? "addEventListener" : "removeEventListener";
    document[method]("visibilitychange", this._onVisibilityChange);
    window[method]("pageshow", this._onResumeEvent);
    window[method]("online", this._onResumeEvent);
    window[method]("focus", this._onResumeEvent);
  }

  _pageHidden() {
    return typeof document !== "undefined" && document.visibilityState === "hidden";
  }

  _onVisibilityChange = () => {
    if (this._pageHidden()) {
      this._wt("page hidden");
      this._setStale(true);
      this._verifyPending = true; // T70-T (P2): until the probe's own pong or a new handshake
      // T70-L round 2: a verification under way is moot once the page is hidden (it may be frozen
      // mid-way): the next resume starts a fresh one from the wake, not the leftover timers.
      this._clearProbe();
      return;
    }
    this._trace = wakeTraceEnabled();
    this._traceT0 = Date.now();
    this._wt("page visible");
    this._setUnavailable(false); // looked at again: until it fails now, taps go out
    this._onResumeEvent({ type: "visibilitychange" });
  };

  /**
   * One resume per RESUME_DEBOUNCE_MS. An event inside the window leaves one trailing check at its
   * end: connected and still stale -> probe (a quick hide/show inside the window still gets its
   * probe). Not connected -> reconnect only if an `online` (a network change) was among the folded
   * events; a backoff entered during the burst (e.g. after the one fast 4401 retry) is kept.
   */
  _onResumeEvent = (e) => {
    if (this._shuttingDown || this._pageHidden()) return;
    if (e?.type === "pageshow" && this._trace) {
      this._traceT0 = Date.now();
      this._wt(`pageshow${e.persisted ? " (bfcache)" : ""}`);
    }
    // T70-L: a wake (visible again, bfcache restore; not online / focus, not the first load's
    // pageshow) gets fast retries for a failed reconnect, and replaces a connect attempt that has
    // been pending since before it.
    if (e?.type === "visibilitychange" || (e?.type === "pageshow" && e.persisted)) {
      this._visibleAt = Date.now();
      // Round 3: not while a session close's auth backoff is latched (a 4401 handled just before
      // the page became visible keeps its backoff for the refused upgrade that follows).
      this._wakeRetries = this._authLatch ? 0 : WAKE_RETRIES;
      this._wakeRetryUntil = this._visibleAt + WAKE_RETRY_WINDOW_MS;
      this._replaceStaleAttempt();
    }
    const since = Date.now() - this._lastResumeAt;
    if (since < RESUME_DEBOUNCE_MS) {
      this._wt(`${e?.type || "resume"} folded into the ${RESUME_DEBOUNCE_MS}ms debounce`);
      if (e?.type === "online") this._trailOnline = true;
      if (!this._resumeTrailTimer) {
        this._resumeTrailTimer = setTimeout(() => {
          this._resumeTrailTimer = null;
          const online = this._trailOnline;
          this._trailOnline = false;
          if (this._shuttingDown || this._pageHidden()) return;
          if (this._handshakeComplete ? this._stale || this._verifyPending : online) {
            this._lastResumeAt = Date.now();
            this._wt("trailing resume check");
            this._resume(online ? "online" : "trail");
          }
        }, RESUME_DEBOUNCE_MS - since);
      }
      return;
    }
    this._lastResumeAt = Date.now();
    this._wt(`resume (${e?.type || "resume"})`);
    this._resume(e?.type || "resume");
  };

  /**
   * Connected (as far as the page knows): mark the state stale (taps are held from here), ask for
   * the state and probe the socket. A pong or pushState within RESUME_PROBE_MS proves it alive;
   * silence means it died while the page slept -> _reconnectFresh(). A socket already closing is
   * left to its close handler (its code matters: 4401). Not connected: reconnectNow().
   * T70-L: a socket the server has certainly dropped by the engine.io heartbeat is replaced at
   * once (no probe).
   * @param {string} [reason] the event: "visibilitychange", "pageshow", "focus", "online", "trail"
   */
  _resume(reason) {
    if (!this._handshakeComplete || !this._ws) {
      // Round 4: a session close's auth backoff, once scheduled, is kept: a wake (or focus) does
      // not cancel it, reset the attempt count or open at once. Only a network change (`online`)
      // may still try now, as T70-W round 2 decided.
      if (this._authLatch && this._reconnectTimer && reason !== "online") {
        this._wt(`not connected; the auth backoff is pending -> kept (${reason})`);
        return;
      }
      this._wt(`not connected (socket ${this._ws ? `readyState ${this._ws.readyState}, ${Date.now() - this._openedAt}ms old` : "none"}) -> reconnect now`);
      this.reconnectNow();
      return;
    }
    // Only focused, never hidden, not "Updating…": nothing was missed, and the probe's pong would wait for the queue.
    if (reason === "focus" && !this._stale && !this._verifyPending && this._awaitsQueue()) return;
    // Verification starts here: from now on taps are held (round 3: also when deferring below).
    this._setStale(true);
    if (this._ws.readyState >= WS_CLOSING) {
      this._wt("socket closing -> wait for its close event");
      // Round 5: a resume never shortens a backoff a recovery already chose for this close.
      if (this._afterCloseDelay === null) this._afterCloseDelay = 0;
      return;
    }
    if (this._probeTimer || this._freshTimer) {
      // Verification already under way since this wake: let it run.
      if (this._verifyArmedAt >= this._visibleAt) return;
      // Round 3: armed before this wake (e.g. by a reconnect that completed its handshake while
      // the page was hidden, before it froze): it may have slept through the freeze. Check the
      // socket again from now, like any other wake.
      this._wt("verification armed before the wake -> checked again");
      this._clearProbe();
    }
    // T70-L: engine.io 3 drops a client that sent nothing for pingInterval + pingTimeout, renewing
    // that deadline on every packet it RECEIVES (round 2: receive silence proves nothing; a ping
    // sent just before a freeze can have its pong still queued). Round 3: send() timestamps when a
    // frame was queued, not when the server got it, so this is a bound, not proof: the shortcut
    // assumes our last frame reached the server within pingInterval + pingTimeout of being queued
    // (30 s on Volumio, six times the 5 s pong timeout after which a running client drops a socket
    // itself). Nothing sent for longer than 2 x (pingInterval + pingTimeout) (60 s on Volumio)
    // -> the server has dropped this socket whatever its readyState says (a frozen page sends no
    // pings): replace it now. Below that, probe it (worst case 2.5 s more). A wrong guess costs a
    // reconnect, never a duplicate command: taps stay held until the new socket's fresh state and
    // the replaced socket's frames are ignored.
    const quietMs = Date.now() - this._lastTxAt;
    const limitMs = 2 * (this._pingIntervalMs + this._pingTimeoutMs);
    if (quietMs > limitMs) {
      this._wt(`nothing sent for ${quietMs}ms (heartbeat bound ${limitMs}ms) -> socket gone`);
      this._reconnectFresh();
      return;
    }
    // Round 4: ping first, then getState: the pong to THIS ping proves the socket alive, and the
    // state answering this getState then arrives after it (frames before it may be buffered).
    this._wt("probe: ping + getState on the open socket");
    if (!this._sendPing() || !this._send("getState")) {
      this._reconnectFresh();
      return;
    }
    this._probeSeq = this._pingSeq;
    if (!this._queueKnown) this._send("getQueue");
    this._verifyArmedAt = Date.now();
    this._probeTimer = setTimeout(() => {
      this._probeTimer = null;
      this._wt(`probe deadline: no pong / pushState within ${RESUME_PROBE_MS}ms`);
      console.warn(`[volumio-adapter] no answer ${RESUME_PROBE_MS}ms after resume — reconnecting`);
      this._reconnectFresh();
    }, RESUME_PROBE_MS);
  }

  /**
   * T70-L round 2: on a wake, a connect attempt opened before the wake and still not through its
   * handshake after RESUME_PROBE_MS may be stuck (its handshake timer froze with the page): replace
   * it. Never on focus / online / the first load's pageshow, which leave a slow but healthy
   * handshake alone. A pending connect() promise moves to the new attempt (a replacement is not a
   * failed connect: no cloud-connect-failed).
   */
  _replaceStaleAttempt() {
    const ws = this._ws;
    if (!ws || this._handshakeComplete || ws.readyState >= WS_CLOSING) return;
    if (this._visibleAt - this._openedAt <= RESUME_PROBE_MS) return;
    this._wt(`replacing the connect attempt opened ${this._visibleAt - this._openedAt}ms before the wake`);
    const carry = this._connectResolve ? { resolve: this._connectResolve, reject: this._connectReject } : null;
    this._connectResolve = null;
    this._connectReject = null;
    if (this._connectTimer) {
      clearTimeout(this._connectTimer);
      this._connectTimer = null;
    }
    this._ws = null;
    try {
      ws.close();
    } catch {
      // ignore
    }
    // Round 4: under a session close's auth backoff the replacement keeps the attempt count.
    const attempts = this._reconnectAttempts;
    this.reconnectNow();
    if (this._authLatch) this._reconnectAttempts = attempts;
    if (carry) {
      const { _connectResolve: resolve, _connectReject: reject } = this;
      this._connectResolve = (v) => {
        resolve?.(v);
        carry.resolve(v);
      };
      this._connectReject = (err) => {
        reject?.(err);
        carry.reject(err);
      };
    }
  }

  /**
   * T70-W round 2: the socket is alive but the stale mark lifts only with a pushState. None within
   * FRESH_STATE_MS -> getState again; a second miss -> reconnect. "Updating…" never sticks.
   * Round 3: only the first such reconnect is immediate; while replacement sockets keep coming up
   * without a pushState the next ones back off exponentially (RECONNECT_BASE_MS .. MAX_MS), stale
   * stays shown. A valid pushState resets this.
   */
  _awaitFresh(missed = 0) {
    if (!this._stale || this._freshTimer) return;
    this._verifyArmedAt = Date.now();
    this._freshTimer = setTimeout(() => {
      this._freshTimer = null;
      if (!this._stale) return;
      if (missed === 0) {
        this._send("getState");
        this._awaitFresh(1);
        return;
      }
      const failures = this._freshFailures++;
      const delay = failures === 0 ? 0 : Math.min(RECONNECT_BASE_MS * Math.pow(2, failures - 1), RECONNECT_MAX_MS);
      console.warn(`[volumio-adapter] no fresh state — reconnecting in ${delay}ms`);
      this._reconnectFresh(delay);
    }, FRESH_STATE_MS);
  }

  _clearProbe() {
    if (this._probeTimer) {
      clearTimeout(this._probeTimer);
      this._probeTimer = null;
    }
    if (this._freshTimer) {
      clearTimeout(this._freshTimer);
      this._freshTimer = null;
    }
  }

  /**
   * The socket looks open but is dead: drop it (its late close event is ignored, see _open) and
   * reconnect at once with the backoff reset (or after `delay`, round 3: repeated no-state
   * recoveries). A single drop after a good connection, so no connection-trouble report (same as
   * F3's first drop).
   */
  _reconnectFresh(delay = 0) {
    if (this._shuttingDown) return;
    this._clearProbe();
    this._wt(`replacing the socket, reconnect in ${delay}ms`);
    const ws = this._ws;
    if (ws && ws.readyState >= WS_CLOSING) {
      // Closing on its own meanwhile: let its close handler run with its code and then apply
      // this delay (see _open).
      this._afterCloseDelay = delay;
      return;
    }
    this._ws = null;
    this._replacedWs = ws; // T70-L round 2: its late session close still counts (_onReplacedClose)
    this._handshakeComplete = false;
    this._endRequests();
    this._stopPingLoop();
    this._setStale(true);
    this._verifyPending = true; // T70-T (P2): cleared by the new socket's handshake
    if (ws) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    if (delay > 0) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
      this._scheduleReconnect(delay);
      return;
    }
    this.reconnectNow();
  }

  /**
   * T70: reconnect now (page resumed, network back) when not connected: drops any pending backoff
   * and resets it. A socket that is still opening is left alone.
   */
  reconnectNow() {
    if (this._shuttingDown || this._handshakeComplete || this._ws) return;
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    this._wakeRetryPending = false;
    this._reconnectAttempts = 0;
    this._open().catch(() => {
      // Failure already logged; next attempt scheduled by close handler.
    });
  }

  /**
   * T70-L: a wake retry, WAKE_RETRY_MS after a failed attempt; it does not grow the backoff.
   * Round 2: a timer that fires after the wake window (it froze with the page) opens nothing and
   * hands over to the normal backoff.
   */
  _scheduleWakeRetry() {
    if (this._shuttingDown || this._reconnectTimer) return;
    this._wakeRetryPending = true;
    this._wt(`reconnect scheduled in ${WAKE_RETRY_MS}ms (wake retry)`);
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this._wakeRetryPending = false;
      if (this._shuttingDown) return;
      if (Date.now() > this._wakeRetryUntil) {
        this._wt("wake retry past the wake window -> normal backoff");
        this._scheduleReconnect();
        return;
      }
      this._open().catch(() => {
        // Failure already logged; next attempt scheduled by close handler.
      });
    }, WAKE_RETRY_MS);
  }

  _scheduleReconnect(delayOverride) {
    if (this._shuttingDown) return;
    if (this._reconnectTimer) return;

    const delay =
      typeof delayOverride === "number"
        ? delayOverride
        : Math.min(RECONNECT_BASE_MS * Math.pow(2, this._reconnectAttempts), RECONNECT_MAX_MS);
    this._reconnectAttempts += 1;

    console.info(
      `[volumio-adapter] Reconnecting in ${delay}ms (attempt ${this._reconnectAttempts})`
    );
    this._wt(`reconnect scheduled in ${delay}ms (attempt ${this._reconnectAttempts})`);

    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (this._shuttingDown) return;
      this._open().catch(() => {
        // Failure already logged; next attempt scheduled by close handler.
      });
    }, delay);
  }

  _clearTimers() {
    this._endStart(false);
    this._stopPingLoop();
    this._clearProbe();
    if (this._resumeTrailTimer) {
      clearTimeout(this._resumeTrailTimer);
      this._resumeTrailTimer = null;
    }
    if (this._connectTimer) {
      clearTimeout(this._connectTimer);
      this._connectTimer = null;
    }
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
  }

  _failPendingConnect(err) {
    if (this._connectReject) {
      const reject = this._connectReject;
      this._connectResolve = null;
      this._connectReject = null;
      reject(err);
    }
    if (this._connectTimer) {
      clearTimeout(this._connectTimer);
      this._connectTimer = null;
    }
  }

  // ── Listener firing ───────────────────────────────────────

  _fireState(state) {
    for (const cb of this._stateListeners) {
      try {
        cb(state);
      } catch (err) {
        console.error("[volumio-adapter] State listener error:", err);
      }
    }
  }

  _notifyQueue(queue) {
    for (const cb of this._queueListeners) {
      try {
        cb(queue);
      } catch (err) {
        console.error("[volumio-adapter] Queue listener error:", err);
      }
    }
  }
}
