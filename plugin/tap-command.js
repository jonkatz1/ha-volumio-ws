'use strict';

/**
 * T70-T round 5 (Jon ruling T12+): device-checked player taps.
 *
 * One handler for every tap, reached two ways: Volumio's own
 * POST /api/v1/pluginEndpoint {endpoint: "litgui-tap", data} (cloud, through the
 * tunnel-auth Worker) and the plugin's POST /api/tap (LAN). Body
 * { id, cmd, args?, at? }:
 *   id    client tap id, 128 random bits base64url (22 chars). A tap id runs at most once:
 *         a repeat returns the stored outcome (and waits for it while the first is still
 *         running). Ids live in memory (512 entries, 10 min); a plugin restart forgets them.
 *   cmd   play, pause, next, prev, seek, volume, mute, unmute, random, repeat.
 *   args  { value } for seek (seconds), volume (0-100), random / repeat (boolean); absent
 *         otherwise.
 *   at    seek only: the track identity the user saw when tapping { uri, position }.
 * Commands run one at a time (FIFO). Next / prev finish when Volumio's state shows another
 * track (or settles on the same one, or 4 s pass). A seek runs only if the track playing
 * right then is `at`. Answer { id, outcome, state }: outcome ok | unchanged | timeout |
 * stale | refused; state = Volumio's state after the command.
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
var OUTCOMES = ['ok', 'unchanged', 'timeout', 'stale', 'refused'];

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
    if (typeof at.uri !== 'string' || at.uri.length > URI_MAX) return null;
    if (!Number.isInteger(at.position) || at.position < 0) return null;
    tap.at = { uri: at.uri, position: at.position };
  }
  return tap;
}

function identity(s) {
  return s ? String(s.uri === undefined || s.uri === null ? '' : s.uri) + '\u0000' + String(s.position) : '';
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
  this.changeMs = opts.changeMs || 4000;   // next / prev: wait this long for another track
  this.callMs = opts.callMs || 5000;       // a Volumio call that never settles
  this.ttlMs = opts.ttlMs || 600000;       // remembered tap ids
  this.maxIds = opts.maxIds || 512;
  this.seen = new Map();                   // id -> { at, promise }; insertion order = LRU
  this.chain = Promise.resolve();          // the FIFO
}

/** Resolves { status, body }: 400 { error: "bad_command" } or 200 { id, outcome, state }. */
TapHandler.prototype.handle = function (body) {
  var tap = parseTap(body);
  if (!tap) return Promise.resolve({ status: 400, body: { error: 'bad_command' } });
  this._prune();
  var hit = this.seen.get(tap.id);
  if (hit) {
    // Exactly once: the stored (or still running) outcome; nothing runs again.
    this.seen.delete(tap.id);
    this.seen.set(tap.id, hit);
    return hit.promise;
  }
  var self = this;
  var promise = this.chain.then(function () {
    return self._run(tap);
  }).then(function (outcome) {
    return { status: 200, body: { id: tap.id, outcome: outcome, state: self._state() } };
  });
  this.chain = promise.catch(function () {});
  this.seen.set(tap.id, { at: this.now(), promise: promise });
  while (this.seen.size > this.maxIds) this.seen.delete(this.seen.keys().next().value);
  return promise;
};

TapHandler.prototype._prune = function () {
  var limit = this.now() - this.ttlMs;
  var it = this.seen.entries();
  for (var e = it.next(); !e.done; e = it.next()) {
    if (e.value[1].at >= limit) break; // insertion order: the rest are newer or recently used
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

/** One Volumio call: 'ok', 'refused' (rejected / threw) or 'timeout' (never settled). */
TapHandler.prototype._call = function (fn) {
  var self = this;
  var timer;
  var call = new Promise(function (resolve) {
    try {
      Promise.resolve(fn()).then(function () { resolve('ok'); }, function () { resolve('refused'); });
    } catch (e) {
      resolve('refused');
    }
  });
  var bound = new Promise(function (resolve) {
    timer = setTimeout(function () { resolve('timeout'); }, self.callMs);
  });
  return Promise.race([call, bound]).then(function (r) {
    clearTimeout(timer);
    return r;
  });
};

TapHandler.prototype._run = function (tap) {
  var r = this.router;
  switch (tap.cmd) {
    case 'play': return this._call(function () { return r.play(); });
    case 'pause': return this._call(function () { return r.pause(); });
    case 'volume': return this._call(function () { return r.volume(tap.value); });
    case 'mute': return this._call(function () { return r.volume('mute'); });
    case 'unmute': return this._call(function () { return r.volume('unmute'); });
    case 'random': return this._call(function () { return r.random(tap.value); });
    case 'repeat': return this._call(function () { return r.repeat(tap.value); });
    case 'seek': return this._seek(tap);
    case 'next': return this._trackChange(function () { return r.next(); });
    case 'prev': return this._trackChange(function () { return r.prev(); });
  }
  return Promise.resolve('refused');
};

/** Seek only into the track the user tapped on, and inside it. */
TapHandler.prototype._seek = function (tap) {
  var s = this._state();
  if (!s || identity(s) !== identity(tap.at)) return Promise.resolve('stale');
  var duration = Number(s.duration);
  if (Number.isFinite(duration) && duration > 0 && tap.value > duration) return Promise.resolve('refused');
  var r = this.router;
  return this._call(function () { return r.seek(tap.value); });
};

/**
 * Next / prev: Volumio answers before its stop -> play chain moves the track, so the command
 * finishes when the state shows it: another track -> ok. The same track after the player
 * visibly reacted (status changed and came back, or the position jumped back: prev restarts
 * the track) and held still for two polls -> unchanged. Neither within changeMs: unchanged if
 * the player is in its starting status, else timeout (still moving).
 */
TapHandler.prototype._trackChange = function (fn) {
  var self = this;
  var start = this.now();
  var pre = this._state() || {};
  var preId = identity(pre);
  var reacted = false;
  var still = 0;
  var lastKey = null;
  return this._call(fn).then(function (called) {
    if (called === 'refused') return 'refused';
    function poll() {
      var s = self._state() || {};
      if (identity(s) !== preId) return 'ok';
      if (s.status !== pre.status) reacted = true;
      if (typeof s.seek === 'number' && typeof pre.seek === 'number' && s.seek + 1000 < pre.seek) reacted = true;
      var key = String(s.status) + '|' + String(Math.floor((Number(s.seek) || 0) / 1000));
      still = key === lastKey ? still + 1 : 0;
      lastKey = key;
      if (reacted && s.status === pre.status && still >= 2) return 'unchanged';
      if (self.now() - start >= self.changeMs) return s.status === pre.status ? 'unchanged' : 'timeout';
      return self.sleep(self.pollMs).then(poll);
    }
    return poll();
  });
};

module.exports = { TapHandler: TapHandler, parseTap: parseTap, OUTCOMES: OUTCOMES, COMMANDS: COMMANDS };
