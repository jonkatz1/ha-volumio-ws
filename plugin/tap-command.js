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
 *         repeat of a finished id returns the stored answer (512 entries, 10 min since last use,
 *         LRU). Round 8: an answer can't be evicted until 10 s after it was written (the client's
 *         8 s retry budget plus margin); when every slot holds such an answer, a new id is answered
 *         refused / "busy" (nothing ran, not remembered). Ids live in memory: a plugin restart
 *         forgets them. At most 16 taps pending (more -> refused / "overloaded", not queued,
 *         remembered, so a late attempt of that id never runs).
 *   cmd   play, pause, next, prev, seek, volume, mute, unmute, random, repeat.
 *   args  { value } for seek (seconds), volume (0-100), random / repeat (boolean); absent
 *         otherwise.
 *   at    seek only: the track identity the user saw when tapping { uri, position }: a non-empty
 *         uri and the queue position, or null when the track has none (round 6).
 * Commands run one at a time in effect order (round 8): the caller hears back within one 4 s
 * deadline (a Volumio call not settled by then -> timeout), but the next command starts only once
 * this one resolved: its Volumio call settled and, for next / prev (whose call returns before the
 * track moves), the transition resolved (another track, or back in a steady status on the same
 * track). A hard 30 s cap releases the queue (logged; the next answer carries reason
 * "after_uncertain"). Each queued tap not started 7 s after admission answers "expired" and never
 * runs. A Previous that Volumio turned into a restart of the track (observed inside the call) is
 * ok at once. A seek runs only if the track playing right then is `at`.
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
 *   router: { getState(), play(), pause(), next(), prev(), prevObserved()?, seek(sec), volume(v),
 *             random(b), repeat(b) } (Volumio's commandRouter, adapted by index.js).
 *             prevObserved() calls Volumio's previous() and returns { restarted, result }:
 *             restarted = Volumio armed its restart latch inside that synchronous call.
 *   now, sleep, setTimer, clearTimer: clock and timers (tests: a virtual clock); log(msg)
 */
function TapHandler(opts) {
  this.router = opts.router;
  this.now = opts.now || Date.now;
  this.sleep = opts.sleep || function (ms) {
    return new Promise(function (r) { setTimeout(r, ms); });
  };
  this.setTimer = opts.setTimer || setTimeout;
  this.clearTimer = opts.clearTimer || clearTimeout;
  this.log = opts.log || function () {};
  this.pollMs = opts.pollMs || 100;
  this.deadlineMs = opts.deadlineMs || 4000;    // the caller's answer: the Volumio call and its track-change wait
  this.ttlMs = opts.ttlMs || 600000;            // remembered answers
  this.maxIds = opts.maxIds || 512;
  this.protectMs = opts.protectMs || 10000;     // a remembered answer can't be evicted this long after it was written
  this.maxPending = opts.maxPending || 16;      // queued + running
  this.expireMs = opts.expireMs || 7000;        // a queued tap not started by then -> expired (inside the client's 8 s)
  this.settleCapMs = opts.settleCapMs || 30000; // the queue waits this long at most for a command to resolve
  this.steadyMs = opts.steadyMs || 1000;        // a transition back on the same track: status steady this long
  this.pending = new Map();  // id -> promise (queued or running); never evicted
  this.seen = new Map();     // id -> { written, used, promise } finished; insertion order = last use
  this.writes = [];          // write times of remembered answers still inside protectMs, oldest first
  this.queue = [];           // entries waiting to start, FIFO
  this.running = false;      // a command is running or its effect is unresolved
  this.uncertain = false;    // the cap released the queue: the next command's answer says so
  this._lastCall = null;     // the record of the latest Volumio call (see _call)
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
    hit.used = this.now(); // refreshed: insertion order stays the last-use order
    this.seen.set(tap.id, hit);
    return hit.promise;
  }
  if (!this._room()) {
    // Round 8: every slot holds an answer still inside its retry window. Nothing ran, nothing is
    // remembered: the same id may be admitted later.
    return Promise.resolve({ status: 200, body: { id: tap.id, outcome: 'refused', reason: 'busy', state: this._state() } });
  }
  if (this.pending.size >= this.maxPending) {
    // Not queued; remembered like any answer (round 7), so a late attempt of this id gets the
    // same refusal and never runs after the client was told "refused" (the user re-taps: a new id).
    var refused = Promise.resolve({ status: 200, body: { id: tap.id, outcome: 'refused', reason: 'overloaded', state: this._state() } });
    this._remember(tap.id, refused);
    return refused;
  }
  var entry = { tap: tap, started: false, done: false, resolve: null, timer: null };
  var promise = new Promise(function (resolve) { entry.resolve = resolve; });
  // Round 8: each queued tap expires on its own timer, whatever the head of the queue is doing.
  entry.timer = this.setTimer(function () {
    if (entry.started || entry.done) return;
    var i = self.queue.indexOf(entry);
    if (i !== -1) self.queue.splice(i, 1);
    self._answer(entry, 'expired');
  }, this.expireMs);
  this.pending.set(tap.id, promise);
  promise.then(function () {
    self.pending.delete(tap.id);
    self._remember(tap.id, promise);
  });
  this.queue.push(entry);
  this._pump();
  return promise;
};

TapHandler.prototype._answer = function (entry, outcome, reason) {
  if (entry.done) return;
  entry.done = true;
  var body = { id: entry.tap.id, outcome: outcome, state: this._state() };
  if (reason) body.reason = reason;
  entry.resolve({ status: 200, body: body });
};

/**
 * Round 8: one command at a time, in effect order. The caller hears back within the deadline, but
 * the next command starts only once this one resolved (_drain), or the cap released the queue.
 */
TapHandler.prototype._pump = function () {
  if (this.running) return;
  var entry = this.queue.shift();
  if (!entry) return;
  var self = this;
  this.running = true;
  entry.started = true;
  this.clearTimer(entry.timer);
  var reason = this.uncertain ? 'after_uncertain' : undefined;
  this.uncertain = false;
  this._lastCall = null;
  this._run(entry.tap).catch(function () { return 'refused'; }).then(function (outcome) {
    var call = self._lastCall;
    self._answer(entry, outcome, reason);
    return self._drain(call);
  }).then(function () {
    self.running = false;
    self._pump();
  });
};

/**
 * Round 8: a new answer may be admitted only while the store can take it without evicting an
 * answer inside its retry window: (answers written in the last protectMs) + pending < maxIds.
 */
TapHandler.prototype._room = function () {
  var limit = this.now() - this.protectMs;
  while (this.writes.length && this.writes[0] <= limit) this.writes.shift();
  return this.writes.length + this.pending.size < this.maxIds;
};

/** Remembers an answer; over maxIds, evicts the least recently used answer outside protectMs. */
TapHandler.prototype._remember = function (id, promise) {
  var now = this.now();
  this.seen.delete(id);
  this.seen.set(id, { written: now, used: now, promise: promise });
  this.writes.push(now);
  if (this.seen.size <= this.maxIds) return;
  var limit = now - this.protectMs;
  var it = this.seen.entries();
  for (var e = it.next(); !e.done; e = it.next()) {
    if (e.value[1].written <= limit) {
      this.seen.delete(e.value[0]);
      return;
    }
  }
};

/**
 * Resolves when a command's effect resolved (its call record settled), or after settleCapMs:
 * then the queue is released, logged, and the next command's answer carries after_uncertain.
 */
TapHandler.prototype._drain = function (call) {
  var self = this;
  if (!call || call.settled) return Promise.resolve();
  return new Promise(function (resolve) {
    var released = false;
    var release = function () {
      if (released) return;
      released = true;
      self.log('[LitGUI] tap queue released after ' + self.settleCapMs + ' ms: a Volumio command never resolved');
      self.uncertain = true;
      resolve();
    };
    var timer = self.setTimer(release, self.settleCapMs);
    call.promise.then(function () {
      self.clearTimer(timer);
      if (call.uncertain) return release(); // the transition watch gave up at the cap
      released = true;
      resolve();
    });
  });
};

/** Drops answers not used for ttlMs (insertion order = last-use order, see handle). */
TapHandler.prototype._prune = function () {
  var limit = this.now() - this.ttlMs;
  var it = this.seen.entries();
  for (var e = it.next(); !e.done; e = it.next()) {
    if (e.value[1].used >= limit) break;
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
 * the call goes on). Its record (this._lastCall) settles when the call has settled and then
 * `after()` (round 8: the transition watch of next / prev) has resolved.
 */
TapHandler.prototype._call = function (fn, deadline, after) {
  var self = this;
  var timer;
  var record = { settled: false, uncertain: false, promise: null };
  var call = new Promise(function (resolve) {
    try {
      Promise.resolve(fn()).then(function () { resolve('ok'); }, function () { resolve('refused'); });
    } catch (e) {
      resolve('refused');
    }
  });
  record.promise = call.then(function (r) { return r === 'ok' && after ? after() : null; })
    .then(function (v) {
      record.uncertain = v === 'uncertain';
      record.settled = true;
    }, function () { record.settled = true; });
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
    case 'next': return this._trackChange(false, deadline);
    case 'prev': return this._trackChange(true, deadline);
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
 * Next / prev. Volumio's call returns before its stop -> play chain moves the track.
 * The caller's answer, within one deadline: another track -> ok; a Previous that Volumio turned
 * into a restart of the track -> ok at once (round 8: the router's prevObserved() reads Volumio's
 * 3 s restart latch, stateMachine.previousTrackonPrev, before and after the synchronous previous()
 * call; off -> on = restarted); the same track after the player visibly reacted (status changed
 * and came back, or the position jumped back) and held still for two polls -> unchanged. At the
 * deadline: a call still unsettled -> timeout; else unchanged if the player is back in its
 * starting status, timeout if it is still moving.
 * Round 8, the queue: the command resolves only when the transition did (_watch), so the next
 * command never takes effect before it.
 */
TapHandler.prototype._trackChange = function (isPrev, deadline) {
  var self = this;
  var r = this.router;
  var pre = this._state() || {};
  var preId = identity(pre);
  var restarted = false;
  var fn = !isPrev ? function () { return r.next(); } : function () {
    if (typeof r.prevObserved !== 'function') return r.prev();
    var o = r.prevObserved() || {};
    restarted = o.restarted === true;
    return o.result;
  };
  var after = function () { return restarted ? null : self._watch(pre, preId); };
  var reacted = false;
  var still = 0;
  var lastKey = null;
  return this._call(fn, deadline, after).then(function (called) {
    if (called !== 'ok') return called; // refused, or not settled by the deadline: timeout
    if (restarted) return 'ok';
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

/**
 * Round 8: resolves when a next / prev transition resolved: the track identity changed, or the
 * player reacted (status changed, or the position jumped back) and is again in a steady status on
 * the same track for steadyMs, not "stop" (a stop -> play may be in flight). Gives up at
 * settleCapMs with 'uncertain' (the drain then releases the queue as at its cap).
 */
TapHandler.prototype._watch = function (pre, preId) {
  var self = this;
  var start = this.now();
  var reacted = false;
  var status = pre.status;
  var since = start;
  function poll() {
    var s = self._state() || {};
    if (identity(s) !== preId) return null;
    if (s.status !== pre.status) reacted = true;
    if (typeof s.seek === 'number' && typeof pre.seek === 'number' && s.seek + 1000 < pre.seek) reacted = true;
    if (s.status !== status) {
      status = s.status;
      since = self.now();
    }
    if (reacted && status !== 'stop' && self.now() - since >= self.steadyMs) return null;
    if (self.now() - start >= self.settleCapMs) return 'uncertain';
    return self.sleep(self.pollMs).then(poll);
  }
  return poll();
};

module.exports = { TapHandler: TapHandler, parseTap: parseTap, OUTCOMES: OUTCOMES, COMMANDS: COMMANDS, sameTrack: sameTrack };
