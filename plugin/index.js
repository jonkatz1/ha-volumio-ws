'use strict';

/**
 * LitGUI plugin controller.
 *
 * Volumio's plugin runtime instantiates this controller, calls
 * onVolumioStart() during boot, then onStart() once the user enables
 * the plugin. On start the plugin does TWO independent things, each
 * isolated so one failing never prevents the other or stops the plugin:
 *
 *   1. Express server (port from config.json, default 7777) — the
 *      PRIMARY access path. Serves ./ui/ statically and is always
 *      reachable at http://<volumio>:<port> regardless of which UI is
 *      selected in Volumio's settings. A catch-all route returns
 *      index.html so the client-side-routed SPA works on deep links
 *      (e.g. /playback) just as it does under Volumio's own server.
 *
 *   2. registerThirdPartyUI — the DISCOVERY/kiosk path. Lists LitGUI in
 *      Settings → System → User Interface Style so users with an
 *      attached display can set it as the default UI at the root URL.
 *
 * Node convention: Volumio 3's plugin runtime is Node 14 here (>=8
 * required), so this file uses ES5 prototype style (var, function
 * constructor). The bundled UI is ES module syntax — that's served to
 * the browser, not run in Node.
 */

var libQ = require('kew');
var express = require('express');
var path = require('path');
var fs = require('fs');
var crypto = require('crypto');
var net = require('net');
var os = require('os');
var TapHandler = require('./tap-command.js').TapHandler;
var aiRadio = require('./ai-radio.js');

var DEFAULT_PORT = 7777;
// T70-T round 5: Volumio's POST /api/v1/pluginEndpoint {endpoint: TAP_ENDPOINT, data} reaches
// tapEndpoint() (the cloud path through the tunnel-auth Worker); the LAN page posts to /api/tap.
var TAP_ENDPOINT = 'litgui-tap';
// T73 P1: POST /api/v1/pluginEndpoint {endpoint: AI_ENDPOINT, data} reaches aiEndpoint() (AI
// playlists; only the device-host Worker can mint a request, ai-radio.js).
var AI_ENDPOINT = 'litgui-ai';

var PAIR_DIR = '/var/lib/litgui-pair';
var STATUS_FILE = '/run/litgui-tunnel/status.json';
// T72: the tunnel service's API base (root-owned, written by install.sh).
// A queued code is tagged with it so the service never sends a code to
// a different API origin than the one it was entered for.
var API_BASE_FILE = '/etc/litgui-tunnel/api-base';

module.exports = ControllerLitGUI;

// T72 P-1: exact-match Host allowlist for every /api route. A DNS
// rebinding page reaches this server under the ATTACKER's hostname, so
// the Host header is the signal: only IP literals, localhost, this
// machine's hostname and hostname + ".local" pass. No suffix matching
// and no trailing-dot normalisation. Accepted cost (ruled): router DNS
// names such as volumio.lan get 403. os.hostname() is read per request
// so a rename in Volumio's settings applies without a plugin restart.
// Parse an HTTP authority ("host[:port]", "[v6][:port]") into its
// lowercased host name, IPv6 without brackets; null when malformed.
// Used for BOTH the Host guard and the CORS same-host check, so the two
// can never disagree (e.g. on cross-port IPv6).
function parseAuthority(authority) {
  var a = String(authority || '').trim().toLowerCase();
  if (!a) return null;
  if (a.charAt(0) === '[') {
    var end = a.indexOf(']');
    if (end < 0) return null;
    var rest = a.slice(end + 1);
    if (rest && !/^:\d+$/.test(rest)) return null;
    var v6 = a.slice(1, end);
    return net.isIPv6(v6) ? v6 : null;
  }
  var m = /^([^:]+)(?::\d+)?$/.exec(a);
  return m ? m[1] : null;
}

function hostAllowed(hostHeader) {
  var name = parseAuthority(hostHeader);
  if (!name) return false;
  if (net.isIPv4(name) || net.isIPv6(name)) return true;
  var self = String(os.hostname() || '').toLowerCase();
  return name === 'localhost' ||
    (self !== '' && (name === self || name === self + '.local'));
}

// T72: hand the code to the tunnel service atomically and privately.
// T73: the drop is the target text of a dangling symlink, not a file:
// Volumio's web server (same user as this process) serves any file this
// process can read to any LAN caller, and whoever reads a code first can
// claim it for a device of their own. Only readlink returns the text, and
// only group litgui-tunnel reaches PAIR_DIR (2770, install.sh). A fresh
// temp name, then rename over "code"; a failed rename removes the temp.
// Text: "origin <api-base>\n<code>" (the service discards a code whose
// tag differs from its api-base, and any untagged drop).
function writePairCode(dir, origin, code) {
  var tmp = path.join(dir, '.code.' + process.pid + '.' + crypto.randomBytes(6).toString('hex'));
  fs.symlinkSync('origin ' + origin + '\n' + code, tmp);
  try {
    fs.renameSync(tmp, path.join(dir, 'code'));
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (e2) {}
    throw e;
  }
}

// The API base exactly as the service reads it (first line, whitespace
// removed); null when missing or not an https origin (install.sh's rule).
function readApiBase(file) {
  var v;
  try {
    v = fs.readFileSync(file, 'utf8').slice(0, 512).split('\n')[0].replace(/[ \t\n\v\f\r]/g, '');
  } catch (e) {
    return null;
  }
  return /^https:\/\/[A-Za-z0-9.-]+(:[0-9]{1,5})?$/.test(v) ? v : null;
}

/**
 * The queue item that is playing, paused or being started: its index, or -1. Volumio says "stop"
 * while it loads a track, with the playback timer already running (statemachine.js play() ->
 * startPlaybackTimer). A volatile source (AirPlay, Spotify Connect) or a UPnP sender plays outside
 * the queue.
 */
function currentItem(sm) {
  if (sm.isVolatile || sm.isUpnp) return -1;
  if (sm.currentStatus !== 'play' && sm.currentStatus !== 'pause' && sm.runPlaybackTimer !== true) return -1;
  return sm.playQueue.arrayQueue[sm.currentPosition] ? Number(sm.currentPosition) : -1;
}

function ControllerLitGUI(context) {
  this.context = context;
  this.commandRouter = this.context.coreCommand;
  this.logger = this.context.logger;
  this.configManager = this.context.configManager;

  this.port = DEFAULT_PORT;
  this.expressApp = null;
  this.expressServer = null;
  // Tunnel-service hand-off paths (instance properties so tests can
  // point them at fixtures).
  this.statusFile = STATUS_FILE;
  this.pairDir = PAIR_DIR;
  this.apiBaseFile = API_BASE_FILE;
  // T70-T round 5: device-checked player taps (tap-command.js), one handler for both paths.
  var logger = this.logger;
  this.taps = new TapHandler({
    router: this._tapRouter(),
    log: function (m) { if (logger) logger.warn(m); }
  });
  var self = this;
  this.ai = new aiRadio.AiRadio({
    volumio: this._aiVolumio(),
    apiBase: function () { return readApiBase(self.apiBaseFile); },
    log: function (m) { if (logger) logger.info(m); }
  });
}

/**
 * T73 P1: what AI playlists read and call in Volumio (in-process state machine reads; search and
 * browse through Volumio's REST layer on 127.0.0.1:3000, fixed destination).
 */
ControllerLitGUI.prototype._aiVolumio = function () {
  var self = this;
  var r = function () { return self.commandRouter; };
  /** The queue's items that aren't `old`'s, by object: [{uri, service, at: queue position}]. */
  var newItems = function (old) {
    var left = old.slice();
    var out = [];
    r().stateMachine.playQueue.arrayQueue.forEach(function (q, i) {
      var o = left.indexOf(q);
      if (o !== -1) left.splice(o, 1);
      else if (q) out.push({ uri: q.uri, service: q.service, at: i });
    });
    return out;
  };
  return {
    newItems: newItems,
    readState: function () {
      var sm = r().stateMachine;
      if (!sm || !sm.playQueue || !Array.isArray(sm.playQueue.arrayQueue)) throw new Error('state machine unavailable');
      var queue = sm.playQueue.arrayQueue.map(function (q) {
        q = q || {};
        return { uri: q.uri, service: q.service, title: q.name !== undefined ? q.name : q.title, artist: q.artist, album: q.album };
      });
      var pos = sm.currentPosition;
      var cur = queue[pos];
      return {
        queue: queue, position: pos, status: sm.currentStatus, service: cur ? cur.service : undefined, volatile: !!sm.isVolatile,
        current: currentItem(sm),
        prefetched: sm.prefetchDone === true
      };
    },
    addQueueItems: function (items) { return r().addQueueItems(items); },
    // The queue's own item objects, for newItems and removeOld.
    queueItems: function () { return r().stateMachine.playQueue.arrayQueue.slice(); },
    /**
     * Clear and add: takes the `old` items out of the queue, except the current one. Not through
     * stateMachine.removeQueueItem: that shows a "removed from queue" toast, writes the queue file and
     * sends the whole queue to every client once per song, and clearQueue() stops the music. This is
     * the same bookkeeping (playQueue.removeQueueItem's splice, the shifted position) for all of them
     * in one synchronous step, so nothing sees a queue in between, followed by Volumio's own save and
     * push. The player itself isn't touched: it holds only the current song. Items that came after
     * `old` was read, the new list and anyone else's songs, stay. All or nothing: a Volumio without one
     * of the parts this uses throws here, with the queue untouched.
     */
    removeOld: function (old) {
      var router = r();
      var sm = router.stateMachine;
      [
        [sm.randomQueue, 'modifyQueueLength'], [sm.randomQueue, 'reset'], [sm, 'updateTrackBlock'], [sm, 'pushState'],
        [sm.playQueue, 'saveQueue'], [router, 'volumioPushQueue']
      ].forEach(function (p) {
        if (!p[0] || typeof p[0][p[1]] !== 'function') throw new Error('this Volumio has no ' + p[1]);
      });
      var cur = currentItem(sm);
      var stays = new Set(newItems(old).map(function (n) { return n.at; }));
      var position = 0;
      var queue = [];
      sm.playQueue.arrayQueue.forEach(function (q, i) {
        if (i !== cur && !stays.has(i)) return;
        if (i === cur) position = queue.length;
        queue.push(q);
      });
      if (queue.length === sm.playQueue.arrayQueue.length) return;
      sm.playQueue.arrayQueue = queue;
      sm.currentPosition = position;
      // Random play keeps indexes into the old queue; the next one past the end would stop the music.
      // A new order that starts at the current song (randomqueue.js next()).
      sm.nextRandomIndex = undefined;
      sm.randomQueue.queueMap = [];
      sm.randomQueue.modifyQueueLength(position);
      sm.randomQueue.reset();
      sm.updateTrackBlock();
      // the queue is cleared by now: a client that can't be told doesn't change that
      try {
        sm.playQueue.saveQueue();
        router.volumioPushQueue(queue);
        sm.pushState();
      } catch (e) {
        self.logger.warn('[LitGUI] queue push failed: ' + (e && e.message ? e.message : e));
      }
    },
    replaceAndPlay: function (arg) { return r().replaceAndPlay(arg); },
    search: function (q) { return aiRadio.localGet('/api/v1/search?query=' + encodeURIComponent(q)); },
    browse: function (uri) {
      return aiRadio.localGet(uri ? '/api/v1/browse?uri=' + encodeURIComponent(uri) : '/api/v1/browse');
    }
  };
};

/** T73 P1: Volumio's pluginEndpoint answers {success:true, data} or {success:false, error}. */
ControllerLitGUI.prototype.aiEndpoint = function (data) {
  return this.ai.handle(data);
};

/** T70-T round 5: the Volumio calls a tap may make (CoreCommandRouter). */
ControllerLitGUI.prototype._tapRouter = function () {
  var self = this;
  var r = function () { return self.commandRouter; };
  var plugin = function (service) {
    var pm = r().pluginManager;
    return pm && service !== undefined ? pm.getPlugin('music_service', service) : undefined;
  };
  var has = function (o, method) { return !!o && typeof o[method] === 'function'; };
  var consumer = function (sm) { return sm.isConsume && sm.consumeState ? sm.consumeState.service : undefined; };
  /**
   * Where Volumio's own next() / previous() goes nowhere although its queue owns the playback
   * (statemachine.js, the same file in 3.912 and 4.119):
   * - next() while paused or stopped: a streaming service (Qobuz) leaves mpd as the service to follow
   *   when it pauses or stops, so next() is handed to mpd. mpd has only this one song: it stops, and
   *   Volumio stays on the song, paused. From play the service itself gets it and it works.
   * - previous() while paused: moves the index, then calls the service's clearAddPlayTracks, which
   *   neither mpd nor a streaming service has: nothing plays, and Play resumes the old song.
   * Then the tap goes the way that works: the queue's own stop -> move -> play. Not for a volatile
   * source (AirPlay, Spotify Connect), a UPnP sender, webradio or a service that follows itself.
   */
  var direct = function (sm, isPrev) {
    if (sm.isVolatile || sm.isUpnp || !has(sm, 'getTrack')) return false;
    var track = sm.getTrack(sm.currentPosition);
    var follows = consumer(sm);
    if (!track || track.service === 'webradio' || (follows !== undefined && follows !== 'mpd')) return false;
    if (isPrev) return sm.currentStatus === 'pause' && !has(plugin(track.service), 'clearAddPlayTracks') && has(sm, 'stop') && has(sm, 'play');
    return (sm.currentStatus === 'pause' || sm.currentStatus === 'stop') && follows === 'mpd' && has(sm, 'stop') && has(sm, 'play') && has(sm, 'getNextIndex');
  };
  /**
   * Volumio's play(). Past the end of the queue it goes back to the first song, stopped, at once; its
   * promise (kew, rejected without a reason) never settles then.
   */
  var playHere = function (sm) {
    var there = !!sm.getTrack(sm.currentPosition);
    var played = sm.play();
    return there ? played : undefined;
  };
  /**
   * The queue's own branch of next() (stop -> getNextIndex -> play), returning the whole chain: while a
   * streaming service stops, Volumio's state shows nothing of it, so only the chain tells when it is done.
   */
  var nextByQueue = function (sm) {
    return sm.stop().then(function () { // (stop() also ends the following)
      sm.currentPosition = sm.getNextIndex();
      return playHere(sm);
    }).then(function () { return sm.updateTrackBlock(); });
  };
  /** Volumio's previous() from pause as it is meant: one song back (the first one again), and play. */
  var previousFromPause = function (sm) {
    return sm.stop().then(function () { // (stop() also ends the following)
      var to = sm.currentPosition > 0 ? sm.currentPosition - 1 : 0;
      if (sm.currentRandom === true) {
        to = sm.randomQueue.prev();
        if (!sm.getTrack(to)) to = sm.currentPosition; // nothing before it in the random order
      }
      sm.currentPosition = to;
      return playHere(sm);
    }).then(function () { return sm.updateTrackBlock(); });
  };
  /** Volumio only logs a warning, or does nothing at all. */
  var ignored = function (sm, isPrev) {
    var follows = consumer(sm);
    if (sm.isVolatile) return !has(plugin(sm.volatileService), isPrev ? 'previous' : 'next');
    if (!isPrev) return follows !== undefined && follows !== 'webradio' && !has(plugin(follows), 'next');
    var track = has(sm, 'getTrack') ? sm.getTrack(sm.currentPosition) : null;
    return sm.currentStatus === 'pause' && !!track && !has(plugin(track.service), 'clearAddPlayTracks') &&
      sm.currentRandom !== true && sm.currentPosition === 0;
  };
  return {
    getState: function () { return r().volumioGetState(); },
    play: function () { return r().volumioPlay(); },
    pause: function () { return r().volumioPause(); },
    next: function () {
      var sm = r().stateMachine;
      if (sm && direct(sm, false)) return nextByQueue(sm);
      return r().volumioNext();
    },
    prev: function () { return r().volumioPrevious(); },
    // Round 8: Volumio's previous() and its restart latch read in one synchronous block.
    // statemachine.js arms previousTrackonPrev (startTimerForPreviousTrack) inside the synchronous
    // previous() only when it restarts the track; off before and on after = restarted. Any promise
    // previous() returns is awaited by the caller afterwards.
    prevObserved: function () {
      var router = r();
      var sm = router.stateMachine;
      if (sm && direct(sm, true)) return { restarted: false, result: previousFromPause(sm) };
      var before = !!(sm && sm.previousTrackonPrev);
      var result = router.volumioPrevious();
      var after = !!(sm && sm.previousTrackonPrev);
      return { restarted: !!sm && !before && after, result: result };
    },
    // Round 9: what Volumio's next() / previous() will do (statemachine.js on .26, read-only):
    // read synchronously just before the call. null when the state machine isn't readable.
    // `direct`: the tap takes the queue's own way instead (above); `ignored`: nothing will happen.
    branchInfo: function (isPrev) {
      var sm = r().stateMachine;
      if (!sm || !sm.playQueue || !Array.isArray(sm.playQueue.arrayQueue)) return null;
      var track = null;
      try {
        track = typeof sm.getTrack === 'function' ? sm.getTrack(sm.currentPosition) : null;
      } catch (e) {
        track = null;
      }
      var own = direct(sm, isPrev);
      return {
        direct: own,
        ignored: !own && ignored(sm, isPrev),
        uri: track && typeof track.uri === 'string' ? track.uri : undefined, // round 11: a baseline when getState() fails
        status: sm.currentStatus,
        position: sm.currentPosition,
        queueLength: sm.playQueue.arrayQueue.length,
        random: sm.currentRandom === true,
        repeat: !!sm.currentRepeat,
        repeatSingle: !!(sm.currentRepeat && sm.currentRepeatSingleSong),
        consume: !!sm.currentConsume,
        volatile: !!sm.isVolatile,
        upnp: !!sm.isUpnp,
        consumeService: !own && !!(sm.isConsume && sm.consumeState && sm.consumeState.service !== undefined && sm.consumeState.service !== 'webradio')
      };
    },
    seek: function (sec) { return r().volumioSeek(sec); },
    volume: function (v) { return r().volumiosetvolume(v); },
    random: function (b) { return r().volumioRandom(b); },
    repeat: function (b) { return r().volumioRepeat(b, false); }
  };
};

/**
 * T70-T round 5: Volumio's pluginEndpoint calls this with the request's `data` and answers
 * {"success": true, "data": <resolved value>} or {"success": false, "error": <rejection>}.
 * A bad tap rejects with "bad_command" (nothing runs).
 */
ControllerLitGUI.prototype.tapEndpoint = function (data) {
  return this.taps.handle(data).then(function (r) {
    if (r.status !== 200) throw r.body.error;
    return r.body;
  });
};

ControllerLitGUI.prototype.onVolumioStart = function () {
  // Read the Express port from config.json using plain fs — no external
  // config library needed for a single read-only value. config.json sits
  // next to this file. Any read/parse failure falls back to DEFAULT_PORT
  // so a missing or malformed config never stops the plugin from starting.
  this.port = DEFAULT_PORT;
  try {
    var raw = fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8');
    var cfg = JSON.parse(raw);
    var configured = cfg && cfg.port && cfg.port.value;
    if (typeof configured === 'number' && configured > 0) {
      this.port = configured;
    }
  } catch (e) {
    this.logger.warn(
      '[LitGUI] Could not read port from config.json, using default ' +
      DEFAULT_PORT + ': ' + (e && e.message ? e.message : e)
    );
  }
  return libQ.resolve();
};

ControllerLitGUI.prototype.onStart = function () {
  var self = this;

  // ── Path 1: Express server (primary access) ───────────────
  // Wrapped so a failure here (e.g. port in use) logs a warning but
  // does NOT prevent registerThirdPartyUI or stop the plugin.
  try {
    self._startExpress();
  } catch (e) {
    self.logger.warn(
      '[LitGUI] Express server failed to start: ' + (e && e.message ? e.message : e)
    );
  }

  // ── T70-T round 5: the tap endpoint on Volumio's pluginEndpoint ──
  try {
    self.commandRouter.addPluginRestEndpoint({
      endpoint: TAP_ENDPOINT,
      type: 'user_interface',
      name: 'litgui',
      method: 'tapEndpoint'
    });
  } catch (e) {
    self.logger.warn(
      '[LitGUI] addPluginRestEndpoint failed: ' + (e && e.message ? e.message : e)
    );
  }

  // ── T73 P1: AI playlists on Volumio's pluginEndpoint ──
  try {
    self.ai.start();
    self.commandRouter.addPluginRestEndpoint({
      endpoint: AI_ENDPOINT,
      type: 'user_interface',
      name: 'litgui',
      method: 'aiEndpoint'
    });
  } catch (e) {
    self.logger.warn(
      '[LitGUI] AI endpoint setup failed: ' + (e && e.message ? e.message : e)
    );
  }

  // ── Path 2: registerThirdPartyUI (discovery / kiosk) ──────
  // Independent of Express; isolated for the same reason.
  try {
    var uiData = {
      uiPrettyName: 'LitGUI',
      uiName: 'litgui',
      uiPath: __dirname + '/ui'
    };
    self.commandRouter.registerThirdPartyUI(uiData);
    self.logger.info('[LitGUI] Third Party UI registered at /litgui/');
  } catch (e) {
    self.logger.warn(
      '[LitGUI] registerThirdPartyUI failed: ' + (e && e.message ? e.message : e)
    );
  }

  return libQ.resolve();
};

ControllerLitGUI.prototype._startExpress = function () {
  var self = this;

  var port = self.port || DEFAULT_PORT;

  var uiDir = path.join(__dirname, 'ui');

  // Discovery file: written at every start so a reconfigured port is
  // always current. Served statically by BOTH origins — this Express
  // server and Volumio's :3000 serve the same ui dir — so a page on
  // either can learn the Express port.
  try {
    fs.writeFileSync(
      path.join(uiDir, 'cloud-config.json'),
      JSON.stringify({ port: port }) + '\n'
    );
  } catch (e) {
    self.logger.warn(
      '[LitGUI] Could not write cloud-config.json: ' + (e && e.message ? e.message : e)
    );
  }

  var app = express();

  // Serve static assets (index.html, litgui-panel.js, favicon.svg).
  app.use(express.static(uiDir));

  // T72 P-1: Host allowlist on ALL /api routes (pair, cloud, unpair),
  // mounted ahead of body parsing and CORS so a rebinding request is
  // refused before either runs.
  app.use('/api', function (req, res, next) {
    if (hostAllowed(req.headers.host)) return next();
    res.status(403).json({ error: 'forbidden host' });
  });

  // Parse JSON request bodies for the cloud API routes below. Mounted
  // before the routes (which read req.body) and before the SPA fallback.
  // Round 6: bodies are small (pair codes, taps); 4 KiB bounds /api/tap like the Worker's cap.
  app.use(express.json({ limit: '4kb' }));

  // CORS for the /api routes. The same ui dir is also served by
  // Volumio's :3000, so a page from that origin must be able to call
  // these routes cross-origin — whether the machine was reached by IP
  // or mDNS name. Security scope: /api/pair is a write endpoint, so
  // Allow-Origin is deliberately reflected-with-validation — the
  // origin's hostname must equal the hostname this request was
  // addressed to (same machine, any port) — and never '*'. Disallowed
  // or unparseable origins fall through with no CORS headers: the
  // browser blocks the response; same-origin and non-browser callers
  // (no Origin header) are unaffected. Host-based refusal (403) is the
  // P-1 allowlist above, not this middleware.
  app.use('/api', function (req, res, next) {
    var origin = req.headers.origin;
    if (!origin) return next();

    var allowed = false;
    try {
      var originHost = parseAuthority(new URL(origin).host);
      var requestHost = parseAuthority(req.headers.host);
      allowed = !!originHost && originHost === requestHost;
    } catch (e) {
      allowed = false;
    }
    if (!allowed) return next();

    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') return res.status(204).end();
    next();
  });

  // Cloud routes (T55 S3). Registered ahead of the SPA fallback so GET
  // routes return JSON instead of index.html. pair and cloud are
  // implemented against the litgui-tunnel service (pairing code goes
  // into its drop-box file, status comes from its status file); unpair
  // is deliberately cloud-side — see its comment below.

  // Accept a pairing code and hand it to the tunnel service by writing
  // the drop-box file. Gated on the service's advertised state: only
  // "idle" and "error" mean it is waiting for a code. Anything else —
  // mid-claim, running, revoked, or "unavailable" (status file missing
  // or unreadable, i.e. the service isn't running to consume a code) —
  // is a 409. ("unsupported" -- no pinned cloudflared for this
  // architecture -- is therefore refused too.)
  app.post('/api/pair', function (req, res) {
    // T72 P-1: JSON only. A cross-site form or text/plain "simple"
    // request can't send application/json without a CORS preflight.
    // The declared header itself is checked (req.is() returns null for
    // a bodiless request), so an empty JSON POST reaches the 400 below.
    var mediaType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (mediaType !== 'application/json') {
      return res.status(415).json({ error: 'content-type must be application/json' });
    }
    var raw = req.body && req.body.code;
    if (typeof raw !== 'string') {
      return res.status(400).json({ error: 'invalid code' });
    }
    var code = String(raw).replace(/[^A-Za-z0-9]/g, '').toUpperCase();
    if (!code || code.length > 32) {
      return res.status(400).json({ error: 'invalid code' });
    }

    // ONE status snapshot decides both "waiting for a code" and the API
    // origin the running service has published (T72 round 8). It must
    // equal root's api-base: during an api-base change the old service
    // can still say idle for the old origin, and its code must not be
    // tagged for the new one -> 409 "transition". A client may send the
    // origin it displayed ("origin"); a different one is stale -> 409.
    // The drop is tagged from the validated snapshot.
    var state = 'unavailable';
    var status = null;
    try {
      status = JSON.parse(fs.readFileSync(self.statusFile, 'utf8'));
      if (status && status.state) state = status.state;
    } catch (e) {}
    if (state !== 'idle' && state !== 'error') {
      return res.status(409).json({ error: 'pairing unavailable', state: state });
    }
    var origin = readApiBase(self.apiBaseFile);
    if (!origin) {
      return res.status(409).json({ error: 'pairing unavailable', state: 'unavailable' });
    }
    if (typeof status.origin !== 'string' || status.origin !== origin) {
      return res.status(409).json({ error: 'pairing unavailable', state: 'transition' });
    }
    if (req.body.origin !== undefined && req.body.origin !== status.origin) {
      return res.status(409).json({ error: 'pairing unavailable', state: 'stale' });
    }

    try {
      writePairCode(self.pairDir, status.origin, code);
    } catch (e) {
      // Never the exception text: a symlink error quotes the link's target, which is the code.
      self.logger.warn('[LitGUI] Could not write pairing code (' + ((e && e.code) || 'unknown error') + ')');
      return res.status(500).json({ error: 'could not write pairing code' });
    }
    res.status(200).json({ accepted: true });
  });

  // T70-T round 5: a player tap from the LAN page (same handler as the pluginEndpoint path).
  // JSON only, like /api/pair (a cross-site form can't send it without a preflight); the P-1
  // Host allowlist and the same-host CORS rule above apply.
  // P9: the phone app remembers addresses, and another player can take one over. It names the
  // player it means in X-LitGUI-Player (the uuid Volumio gives in pushDeviceInfo); anything but
  // this player's own id is refused before the tap is looked at. A header, not a body field:
  // plugins from before this refuse unknown body fields but ignore the header. Without it (LAN
  // page, older apps) nothing is compared.
  app.post('/api/tap', function (req, res) {
    var mediaType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (mediaType !== 'application/json') {
      return res.status(415).json({ error: 'content-type must be application/json' });
    }
    var player = req.headers['x-litgui-player'];
    if (player !== undefined && player !== self.commandRouter.sharedVars.get('system.uuid')) {
      return res.status(403).json({ error: 'wrong_player' });
    }
    self.taps.handle(req.body).then(function (r) {
      res.status(r.status).json(r.body);
    }, function () {
      res.status(500).json({ error: 'tap failed' });
    });
  });

  // Report cloud/tunnel status: the service's status file, plus
  // `apiBase`. Absent, unreadable or not a JSON object is itself a state
  // ("unavailable"), not an error — this route never 404s or 500s, so
  // the UI can always render something.
  app.get('/api/cloud', function (req, res) {
    var status = null;
    try {
      status = JSON.parse(fs.readFileSync(self.statusFile, 'utf8'));
    } catch (e) {}
    if (!status || typeof status !== 'object' || Array.isArray(status)) {
      status = {
        state: 'unavailable',
        detail: 'cloud service not running',
        deviceId: ''
      };
    } else {
      // T59 PC-8: the UI's dashboard link comes from root's api-base
      // (root-owned 0644 in root-owned /etc/litgui-tunnel, the file
      // /api/pair already reads), never from the service-writable status
      // file: a compromised tunnel service must not choose where the LAN
      // page sends the user. Always set here, so a status file's own
      // `apiBase` never passes through; null when root's file is missing
      // or not an https origin.
      status.apiBase = readApiBase(self.apiBaseFile);
    }
    res.status(200).json(status);
  });

  // Unpair is a cloud-side revoke, not a device endpoint — this 501 is
  // deliberate, not unfinished.
  app.post('/api/unpair', function (req, res) {
    res.status(501).json({
      error: 'unpair is a cloud-side revoke, not a device endpoint'
    });
  });

  // SPA fallback: any GET that didn't match a static file returns
  // index.html so client-side routes (e.g. /playback) resolve. Using a
  // middleware (not app.get('*')) avoids path-pattern parsing quirks.
  app.use(function (req, res, next) {
    if (req.method !== 'GET') return next();
    res.sendFile(path.join(uiDir, 'index.html'));
  });

  self.expressApp = app;
  self.expressServer = app.listen(port, function () {
    self.logger.info('[LitGUI] Express serving UI on port ' + port);
  });

  self.expressServer.on('error', function (err) {
    self.logger.warn(
      '[LitGUI] Express server error: ' + (err && err.message ? err.message : err)
    );
  });
};

ControllerLitGUI.prototype.onStop = function () {
  var self = this;

  // Close the Express server so the port is freed and the plugin can be
  // cleanly restarted. Guarded — onStop must resolve even if Express
  // never started.
  try {
    if (self.expressServer) {
      self.expressServer.close();
      self.expressServer = null;
      self.expressApp = null;
      self.logger.info('[LitGUI] Express server stopped');
    }
  } catch (e) {
    self.logger.warn(
      '[LitGUI] Error stopping Express server: ' + (e && e.message ? e.message : e)
    );
  }

  try {
    if (self.commandRouter.removePluginRestEndpoint) self.commandRouter.removePluginRestEndpoint({ endpoint: TAP_ENDPOINT });
  } catch (e) {
    // ignore
  }
  try {
    if (self.commandRouter.removePluginRestEndpoint) self.commandRouter.removePluginRestEndpoint({ endpoint: AI_ENDPOINT });
  } catch (e) {
    // ignore
  }
  try {
    self.ai.stop();
  } catch (e) {
    // ignore
  }

  // Volumio exposes no deregister API for Third Party UIs in the public
  // commandRouter surface. The user's UI selection persists; disabling
  // or uninstalling the plugin makes the UI files unavailable but the
  // setting stays pointed at LitGUI until they switch back.
  this.logger.info('[LitGUI] Plugin stopped');
  return libQ.resolve();
};

ControllerLitGUI.prototype.getConfigurationFiles = function () {
  return ['config.json'];
};

// ── Settings page (cog) ──────────────────────────────────────────
// Volumio calls getUIConfig when the user opens the plugin's settings.
// We load the static UIConfig.json shell (via i18nJson for transl/label
// resolution) then inject ONE "Open LitGUI" button per usable network
// interface. Each button is an absolute http://<ip>:<port> openUrl,
// because the settings page is served by Volumio on :3000 — a relative
// URL cannot reach the plugin's own Express port, and Node cannot know
// which interface the browser used, so we list them all and let the user
// pick the address matching their network.
ControllerLitGUI.prototype.getUIConfig = function () {
  var self = this;
  var defer = libQ.defer();
  var lang_code = self.commandRouter.sharedVars.get('language_code');

  self.commandRouter.i18nJson(
    __dirname + '/i18n/strings_' + lang_code + '.json',
    __dirname + '/i18n/strings_en.json',
    __dirname + '/UIConfig.json'
  )
    .then(function (uiconf) {
      var port = self.port || DEFAULT_PORT;
      var ips = self._getUsableIPv4s();
      var labelBase = 'Open LitGUI';
      try {
        var s = JSON.parse(fs.readFileSync(__dirname + '/i18n/strings_en.json', 'utf8'));
        if (s && s.OPEN_BUTTON_LABEL) labelBase = s.OPEN_BUTTON_LABEL;
      } catch (e) { /* fall back to default label */ }

      var content = [];
      if (ips.length === 0) {
        // No usable interface detected — show a non-clickable hint instead
        // of a broken button.
        content.push({
          id: 'open_none',
          element: 'button',
          label: labelBase,
          description: 'No network address detected. Open http://<device-ip>:' + port + ' manually.',
          onClick: { type: 'openUrl', url: 'http://127.0.0.1:' + port }
        });
      } else {
        ips.forEach(function (nic, i) {
          content.push({
            id: 'open_' + i,
            element: 'button',
            label: labelBase,
            description: nic.iface + ' — ' + nic.address + ':' + port,
            onClick: { type: 'openUrl', url: 'http://' + nic.address + ':' + port }
          });
        });
      }

      uiconf.sections[0].content = content;
      defer.resolve(uiconf);
    })
    .fail(function (e) {
      self.logger.error('[LitGUI] getUIConfig failed: ' + (e && e.message ? e.message : e));
      defer.reject(new Error());
    });

  return defer.promise;
};

// Return usable non-internal IPv4 interfaces as {iface, address}.
// Skips loopback/internal and common virtual ranges (docker/veth/bridge)
// so the buttons point at real LAN addresses.
ControllerLitGUI.prototype._getUsableIPv4s = function () {
  var out = [];
  var ifaces = {};
  try { ifaces = os.networkInterfaces() || {}; } catch (e) { return out; }

  Object.keys(ifaces).forEach(function (name) {
    // Skip obvious virtual interfaces by name.
    if (/^(lo|docker|veth|br-|virbr|tun|tap)/i.test(name)) return;
    (ifaces[name] || []).forEach(function (addr) {
      if (!addr || addr.internal) return;
      var fam = addr.family;
      if (fam !== 'IPv4' && fam !== 4) return;
      // Skip docker's default 172.17/16 bridge range.
      if (/^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(addr.address)) return;
      out.push({ iface: name, address: addr.address });
    });
  });
  return out;
};

// -------------------------------------------------------------
// Cloud-state persistence (opaque). Read/write/delete a JSON blob with
// no field assumptions -- the Model-B pairing reshape changes the stored
// shape, not these helpers. CLOUD_STATE_PATH is a constant: plugin-dir
// means state resets on plugin reinstall; moving it outside /data would
// persist it across reinstall -- a one-line change, deferred to when the
// route bodies land. Defined ahead of use (routes are stubs for now).
var CLOUD_STATE_PATH = path.join(__dirname, 'cloud-state.json');

function readCloudState() {
  try {
    return JSON.parse(fs.readFileSync(CLOUD_STATE_PATH, 'utf8'));
  } catch (e) {
    return null;
  }
}

function writeCloudState(state) {
  fs.writeFileSync(CLOUD_STATE_PATH, JSON.stringify(state, null, 2));
}

function deleteCloudState() {
  try {
    fs.unlinkSync(CLOUD_STATE_PATH);
  } catch (e) {}
}
