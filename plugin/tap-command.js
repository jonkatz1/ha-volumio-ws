'use strict';

/**
 * T70-T round 5 (Jon ruling T12+): device-checked player taps.
 *
 * One handler for every tap, reached two ways: Volumio's own
 * POST /api/v1/pluginEndpoint {endpoint: "litgui-tap", data} (cloud, through the
 * tunnel-auth Worker) and the plugin's POST /api/tap (LAN). Body
 * { id, cmd, args?, at? }:
 *   id    client tap id, 128 random bits base64url (22 chars). A tap id runs at most once:
 *         a repeat of a pending id (queued or running) joins it, whatever else happened; a
 *         repeat of a finished id returns the stored answer (512 entries, 10 min, LRU). Ids live
 *         in memory: a plugin restart forgets them. Round 6: at most 16 taps pending (more ->
 *         refused, reason "overloaded", not queued; round 7: remembered like any answer, so a
 *         late attempt of that id never runs); a tap that waited more than 8 s to start is
 *         answered "expired" and never runs.
 *   cmd   play, pause, next, prev, seek, volume, mute, unmute, random, repeat.
 *   args  { value } for seek (seconds), volume (0-100), random / repeat (boolean); absent
 *         otherwise.
 *   at    seek only: the track identity the user saw when tapping { uri, position }: a non-empty
 *         uri and the queue position, or null when the track has none (round 6).
 * Commands run one at a time in effect order: the caller hears back within one 4 s deadline (a
 * Volumio call not settled by then -> timeout), but the next command starts only once that call
 * has settled (round 7), or after a hard 30 s cap (logged); queued taps keep their 8 s start
 * expiry, so a hung player yields "expired", never effects out of order. Next / prev finish when
 * Volumio's state shows another track; a Previous that Volumio turned into a restart of the
 * track (observed: it armed its 3 s restart latch inside the call) is ok at once. A seek runs
 * only if the track playing right then is `at`.
 * Answer { id, outcome, reason?, state }: outcome ok | unchanged | timeout | stale | refused |
 * expired; state = Volumio's state after the command.
 */

var ID_RE = /^[A-Za-z0-9_-]{22}$/;
var URI_MAX = 2048;
var COMMANDS = {
  play: { value: 'none' },
  pause: { value: 'none' },
  next: { value: 'none', track: true },
  prev: { value: 'none', track: true },
  seek: { value: 'int', max: 86400, at: true },
  volume: { value: 'int', max: 100 },
  mute: { value: 'none' },
  unmute: { value: 'none' },
  random: { value: 'bool' },
  repeat: { value: 'bool' }
};
var OUTCOMES = ['ok', 'unchanged', 'timeout', 'stale', 'refused', 'expired'];

function own(o, k) {
  return Object.prototype.hasOwnProperty.call(o, k);
}

function plainObject(o) {
  return !!o && typeof o === 'object' && !Array.isArray(o);
}

/** The validated tap, or null (unknown command, bad id / args / at, extra keys). */
function parseTap(body) {
  if (!plainObject(body)) return null;
  if (typeof body.id !== 'string' || !ID_RE.test(body.id)) return null;
  if (typeof body.cmd !== 'string' || !own(COMMANDS, body.cmd)) return null;
  var c = COMMANDS[body.cmd];
  var keys = Object.keys(body);
  for (var i = 0; i < keys.length; i++) {
    var k = keys[i];
    if (k === 'id' || k === 'cmd') continue;
    if (k === 'args' && c.value !== 'none') continue;
    if (k === 'at' && c.at) continue;
    return null;
  }
  var tap = { id: body.id, cmd: body.cmd };
  if (c.value !== 'none') {
    var a = body.args;
    if (!plainObject(a) || Object.keys(a).length !== 1 || !own(a, 'value')) return null;
    var v = a.value;
    var ok = c.value === 'bool' ? typeof v === 'boolean' : Number.isInteger(v) && v >= 0 && v <= c.max;
    if (!ok) return null;
    tap.value = v;
  }
  if (c.at) {
    var at = body.at;
    if (!plainObject(at) || Object.keys(at).length !== 2) return null;
    if (typeof at.uri !== 'string' || at.uri.length === 0 || at.uri.length > URI_MAX) return null;
    if (!own(at, 'position') || !(at.position === null || (Number.isInteger(at.position) && at.position >= 0))) return null;
    tap.at = { uri: at.uri, position: at.position };
  }
  return tap;
}

function identity(s) {
  return s ? String(s.uri === undefined || s.uri === null ? '' : s.uri) + '\u0000' + String(s.position) : '';
}

/** Round 6: the track playing is the one tapped on (position compared only when both have one). */
function sameTrack(s, at) {
  if (!s || typeof s.uri !== 'string' || s.uri === '' || s.uri !== at.uri) return false;
  var pos = Number.isInteger(s.position) && s.position >= 0 ? s.position : null;
  return at.position === null || pos === null || pos === at.position;
}

/**
 * @param {object} opts
 *   router: { getState(), play(), pause(), next(), prev(), seek(sec), volume(v), random(b),
 *             repeat(b) } (Volumio's commandRouter, adapted by index.js)
 *   now, sleep: clock (tests)
 */
function TapHandler(opts) {
  this.router = opts.router;
  this.now = opts.now || Date.now;
  this.sleep = opts.sleep || function (ms) {
    return new Promise(function (r) { setTimeout(r, ms); });
  };
  this.pollMs = opts.pollMs || 100;
  this.deadlineMs = opts.deadlineMs || 4000; // one command: the Volumio call and its track-change wait
  this.ttlMs = opts.ttlMs || 600000;       // remembered answers
  this.maxIds = opts.maxIds || 512;
  this.maxPending = opts.maxPending || 16; // queued + running
  this.startMs = opts.startMs || 8000;     // a queued tap that waited longer never runs
  this.settleCapMs = opts.settleCapMs || 30000; // the queue waits this long at most for a timed-out call
  this.setTimer = opts.setTimer || setTimeout;  // timers (tests: a virtual clock)
  this.clearTimer = opts.clearTimer || clearTimeout;
  this.log = opts.log || function () {};
  this._lastCall = null;                   // the raw promise of the latest Volumio call
  this.pending = new Map();                // id -> promise (queued or running); never evicted
  this.seen = new Map();                   // id -> { at, promise } finished; insertion order = LRU
  this.chain = Promise.resolve();          // the FIFO
}

/** Resolves { status, body }: 400 { error: "bad_command" } or 200 { id, outcome, reason?, state }. */
TapHandler.prototype.handle = function (body) {
  var tap = parseTap(body);
  if (!tap) return Promise.resolve({ status: 400, body: { error: 'bad_command' } });
  var self = this;
  // Exactly once: a pending id is joined, a finished one answered from the store.
  var running = this.pending.get(tap.id);
  if (running) return running;
  this._prune();
  var hit = this.seen.get(tap.id);
  if (hit) {
    this.seen.delete(tap.id);
    hit.at = this.now(); // refreshed: insertion order stays the expiry order
    this.seen.set(tap.id, hit);
    return hit.promise;
  }
  if (this.pending.size >= this.maxPending) {
    // Not queued. Round 7: remembered like any answer, so a late attempt of this id gets the same
    // refusal and never runs after the client was told "refused" (the user re-taps: a new id).
    var refused = Promise.resolve({ status: 200, body: { id: tap.id, outcome: 'refused', reason: 'overloaded', state: this._state() } });
    this._remember(tap.id, refused);
    return refused;
  }
  var queuedAt = this.now();
  var call = null; // this tap's Volumio call, if it made one
  var promise = this.chain.then(function () {
    if (self.now() - queuedAt > self.startMs) return 'expired';
    self._lastCall = null;
    return self._run(tap).then(function (outcome) {
      call = self._lastCall;
      return outcome;
    });
  }).then(function (outcome) {
    return { status: 200, body: { id: tap.id, outcome: outcome, state: self._state() } };
  });
  // Round 7: effect order. The next command waits for this one's Volumio call to settle (a call
  // that timed out keeps running), at most settleCapMs.
  var drain = function () { return self._drain(call); };
  this.chain = promise.then(drain, drain);
  this.pending.set(tap.id, promise);
  var settle = function () {
    self.pending.delete(tap.id);
    self._remember(tap.id, promise);
  };
  promise.then(settle, settle);
  return promise;
};

TapHandler.prototype._remember = function (id, promise) {
  this.seen.set(id, { at: this.now(), promise: promise });
  while (this.seen.size > this.maxIds) this.seen.delete(this.seen.keys().next().value);
};

/** Round 7: resolves when a tap's Volumio call has settled, or after settleCapMs (logged). */
TapHandler.prototype._drain = function (call) {
  var self = this;
  if (!call || call.settled) return Promise.resolve();
  return new Promise(function (resolve) {
    var timer = self.setTimer(function () {
      self.log('[LitGUI] tap queue released after ' + self.settleCapMs + ' ms: a Volumio call never settled');
      resolve();
    }, self.settleCapMs);
    call.promise.then(function () {
      self.clearTimer(timer);
      resolve();
    });
  });
};

/** Drops answers older than ttlMs (insertion order = last-use order, see handle). */
TapHandler.prototype._prune = function () {
  var limit = this.now() - this.ttlMs;
  var it = this.seen.entries();
  for (var e = it.next(); !e.done; e = it.next()) {
    if (e.value[1].at >= limit) break;
    this.seen.delete(e.value[0]);
  }
};

TapHandler.prototype._state = function () {
  try {
    return this.router.getState() || null;
  } catch (e) {
    return null;
  }
};

/**
 * One Volumio call: 'ok', 'refused' (rejected / threw) or 'timeout' (not settled by `deadline`;
 * the call itself goes on, the queue does not wait for it).
 */
TapHandler.prototype._call = function (fn, deadline) {
  var self = this;
  var timer;
  var record = { settled: false, promise: null };
  var call = new Promise(function (resolve) {
    try {
      Promise.resolve(fn()).then(function () { resolve('ok'); }, function () { resolve('refused'); });
    } catch (e) {
      resolve('refused');
    }
  });
  record.promise = call.then(function () { record.settled = true; });
  this._lastCall = record;
  var bound = new Promise(function (resolve) {
    timer = self.setTimer(function () { resolve('timeout'); }, Math.max(0, deadline - self.now()));
  });
  return Promise.race([call, bound]).then(function (r) {
    self.clearTimer(timer);
    return r;
  });
};

TapHandler.prototype._run = function (tap) {
  var r = this.router;
  var deadline = this.now() + this.deadlineMs;
  switch (tap.cmd) {
    case 'play': return this._call(function () { return r.play(); }, deadline);
    case 'pause': return this._call(function () { return r.pause(); }, deadline);
    case 'volume': return this._call(function () { return r.volume(tap.value); }, deadline);
    case 'mute': return this._call(function () { return r.volume('mute'); }, deadline);
    case 'unmute': return this._call(function () { return r.volume('unmute'); }, deadline);
    case 'random': return this._call(function () { return r.random(tap.value); }, deadline);
    case 'repeat': return this._call(function () { return r.repeat(tap.value); }, deadline);
    case 'seek': return this._seek(tap, deadline);
    case 'next': return this._trackChange(function () { return r.next(); }, deadline, false);
    case 'prev': return this._trackChange(function () { return r.prev(); }, deadline, true);
  }
  return Promise.resolve('refused');
};

/** Seek only into the track the user tapped on, and inside it. */
TapHandler.prototype._seek = function (tap, deadline) {
  var s = this._state();
  if (!sameTrack(s, tap.at)) return Promise.resolve('stale');
  var duration = Number(s.duration);
  if (Number.isFinite(duration) && duration > 0 && tap.value > duration) return Promise.resolve('refused');
  var r = this.router;
  return this._call(function () { return r.seek(tap.value); }, deadline);
};

/**
 * Next / prev, within one deadline: Volumio answers before its stop -> play chain moves the track,
 * so the command finishes when the state shows it: another track -> ok. Round 7: a Previous that
 * Volumio turned into a restart of the playing track is detected, not predicted: Volumio arms its
 * 3 s latch (stateMachine.previousTrackonPrev) inside the synchronous previous() call only on
 * that branch (playing, the service implements seek, no Previous in the last 3 s); the router's
 * prevLatch() is read before and after the call, and "restart" is off -> on. It is ok as soon as
 * the call returns, so a second Previous inside the 3 s window goes back a track. Otherwise the same track after the player
 * visibly reacted (status changed and came back, or the position jumped back) and held still for
 * two polls -> unchanged. At the deadline: a call still unsettled -> timeout; else unchanged if the
 * player is back in its starting status, timeout if it is still moving.
 */
TapHandler.prototype._trackChange = function (fn, deadline, isPrev) {
  var self = this;
  var pre = this._state() || {};
  var preId = identity(pre);
  var latch = function () {
    try {
      return typeof self.router.prevLatch === 'function' ? !!self.router.prevLatch() : null;
    } catch (e) {
      return null;
    }
  };
  var latchBefore = isPrev ? latch() : null;
  var reacted = false;
  var still = 0;
  var lastKey = null;
  return this._call(fn, deadline).then(function (called) {
    if (called !== 'ok') return called; // refused, or not settled by the deadline: timeout
    if (isPrev && latchBefore === false && latch() === true) return 'ok'; // Volumio restarted the track
    function poll() {
      var s = self._state() || {};
      if (identity(s) !== preId) return 'ok';
      if (s.status !== pre.status) reacted = true;
      if (typeof s.seek === 'number' && typeof pre.seek === 'number' && s.seek + 1000 < pre.seek) reacted = true;
      var key = String(s.status) + '|' + String(Math.floor((Number(s.seek) || 0) / 1000));
      still = key === lastKey ? still + 1 : 0;
      lastKey = key;
      if (reacted && s.status === pre.status && still >= 2) return 'unchanged';
      if (self.now() >= deadline) return s.status === pre.status ? 'unchanged' : 'timeout';
      return self.sleep(Math.min(self.pollMs, Math.max(0, deadline - self.now()))).then(poll);
    }
    return poll();
  });
};

module.exports = { TapHandler: TapHandler, parseTap: parseTap, OUTCOMES: OUTCOMES, COMMANDS: COMMANDS, sameTrack: sameTrack };
