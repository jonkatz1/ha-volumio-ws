// Next / Previous taps (plugin/tap-command.js behind plugin/index.js _tapRouter) on Volumio's own state
// machine: tests/fixtures/volumio/ is app/{statemachine,playqueue,randomqueue}.js as installed (GPL-3.0),
// byte for byte the same on Volumio 3.912 and 4.119. Its player is a stand-in that behaves like the
// journal of a 4.119 (2026-12-24): Volumio gives mpd one song at a time, a Qobuz song's plugin makes mpd
// the service to follow when it plays, pauses or stops, and hands a Next from play back to the queue.
//   LITGUI_PLUGIN_DEPS=<dir with node_modules/kew> node --test tests/plugin/tap-volumio.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEPS = process.env.LITGUI_PLUGIN_DEPS;
if (!DEPS) throw new Error("set LITGUI_PLUGIN_DEPS to a dir with node_modules/kew");
const require = createRequire(import.meta.url);
const kew = createRequire(path.join(DEPS, "x.js"))("kew");
const here = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = process.env.LITGUI_PLUGIN_DIR || path.join(here, "..", "..", "plugin"); // (another version of the plugin)
const { TapHandler } = require(path.join(PLUGIN, "tap-command.js"));

class Cache { get() {} set() {} }
const STUBS = { kew, express: {}, "node-cache": Cache, "fs-extra": { readJson: (p, cb) => cb(new Error("none")), writeJson() {} } };
const load = Module._load;
Module._load = (id, ...rest) => (id in STUBS ? STUBS[id] : load(id, ...rest));
const StateMachine = require("../fixtures/volumio/statemachine.js");
require("../fixtures/volumio/playqueue.js"); // (statemachine.js requires it when constructed)
const Controller = require(path.join(PLUGIN, "index.js"));
Module._load = load;

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const song = (n, service = "qobuz") => ({ uri: `${service}://${n}`, name: `Song ${n}`, service, duration: 300 });
const TICK = 60; // longer than any answer of the stand-in player (Windows timers: 16 ms steps)
let seq = 0;

/** Volumio with a queue, `status` at `position`; times are the plugin's, a tenth of the real ones. */
async function player(t, { queue = [1, 2, 3].map((n) => song(n)), position = 0, status = "pause", hang = false, set = {} } = {}) {
  const log = []; // what reached mpd
  const plugins = {};
  let sm;
  // mpd: one song, commands answered after 2 ms, then a state update
  const mpd = {
    status: "stop", song: null, hang: false, stopMs: 2,
    push() {
      const on = mpd.status !== "stop";
      sm.syncState({ status: mpd.status, position: on ? 0 : null, seek: on ? 5000 : null, duration: on ? (mpd.song.startsWith("webradio") ? 0 : 300) : null, title: null, artist: null, album: null, uri: on ? "file" : null, isStreaming: false }, "mpd");
    },
    send(cmd, act) {
      const d = kew.defer();
      log.push(cmd);
      if (mpd.hang) return d.promise;
      setTimeout(() => { const was = mpd.status; act();
        d.resolve();
        if (mpd.status !== was || cmd.startsWith("play")) setTimeout(() => { mpd.push(); if (mpd.status === "play") mpd.push(); }, 1); // (mpd announces a start twice)
      }, cmd === "stop" ? mpd.stopMs : 2);
      return d.promise;
    },
  };
  plugins.mpd = {
    next: () => mpd.send("next", () => { mpd.status = "stop"; mpd.song = null; }), // nothing after the one song
    previous: () => mpd.send("previous", () => { if (mpd.status === "pause") mpd.status = "play"; }),
    stop: () => mpd.send("stop", () => { mpd.status = "stop"; }),
    pause: () => mpd.send("pause", () => { mpd.status = "pause"; }),
    resume: () => mpd.send("play (resume)", () => { if (mpd.song) mpd.status = "play"; }),
    seek: () => mpd.send("seek", () => {}),
    clearAddPlayTrack: (track) => mpd.send(`play ${track.uri}`, () => { mpd.song = track.uri; mpd.status = "play"; }),
  };
  const follow = () => sm.setConsumeUpdateService("mpd", true);
  plugins.qobuz = {
    next() { sm.setConsumeUpdateService(undefined); return sm.next(); },
    stop() { follow(); return plugins.mpd.stop(); },
    pause() { follow(); return plugins.mpd.pause(); },
    resume() { follow(); return plugins.mpd.resume(); },
    seek: () => plugins.mpd.seek(),
    clearAddPlayTrack(track) { setTimeout(() => { follow(); plugins.mpd.clearAddPlayTrack(track); }, 20); }, // (fetches the address first)
  };
  plugins.webradio = {
    ...plugins.mpd, next: undefined, previous: undefined,
    clearAddPlayTrack(track) { sm.setConsumeUpdateService("mpd"); return plugins.mpd.clearAddPlayTrack(track); },
  };
  const none = () => undefined;
  const service = (name) => { const p = plugins[name]; return p; };
  const router = new Proxy({
    logger: { info: none, warn: none, error: none, verbose: none },
    pluginManager: { getPlugin: (type, name) => service(name) },
    playListManager: { listFavourites: () => kew.resolve({ navigation: { lists: [{ items: [] }] } }) },
    getMusicPlugin: service,
    volumioPushState: () => kew.resolve(), volumioPushQueue: () => kew.resolve(), volumioretrievevolume: () => kew.resolve({}),
    executeOnPlugin: none,
    serviceStop: (name) => service(name).stop(),
    servicePause: (name) => service(name).pause(),
    serviceClearAddPlayTracks: (uris, name) => { if (service(name).clearAddPlayTracks) return service(name).clearAddPlayTracks(uris); },
    volumioGetState: () => sm.getState(),
    volumioPlay: (n) => sm.play(n), volumioPause: () => sm.pause(), volumioNext: () => sm.next(), volumioPrevious: () => sm.previous(),
  }, { get: (o, k) => (k in o ? o[k] : none) }); // the rest is logging
  sm = new StateMachine(router);
  sm.logger = router.logger;
  sm.isVolatile = false;
  router.stateMachine = sm;
  t.after(() => { sm.runPlaybackTimer = false; });
  await wait(TICK);
  sm.playQueue.arrayQueue = queue;
  sm.currentPosition = position;
  Object.assign(sm, set);
  if (status !== "stop") {
    sm.play();
    await wait(2 * TICK);
    if (status === "pause") { sm.pause(); await wait(TICK); }
  }
  assert.equal(sm.currentStatus, set.currentStatus ?? status);
  log.length = 0;
  mpd.hang = hang;
  const controller = new Controller({ coreCommand: router, logger: router.logger });
  const taps = new TapHandler({ router: controller._tapRouter(), pollMs: 5, steadyMs: 100, deadlineMs: 400, quietMs: 500, expireMs: 700, settleCapMs: 1500 });
  const tap = async (cmd) => {
    const t0 = Date.now();
    const { body } = await taps.handle({ id: `volumiotap${String(++seq).padStart(12, "0")}`, cmd });
    return { outcome: body.outcome, ms: Date.now() - t0 };
  };
  /** The song that sounds, if any, and where Volumio is. */
  const now = () => [sm.currentStatus, sm.currentPosition, mpd.status === "play" ? mpd.song : null];
  return { sm, mpd, plugins, router, log, tap, now };
}

for (const service of ["qobuz", "mpd"]) {
  const queue = () => [1, 2, 3].map((n) => song(n, service));
  test(`Next while paused (${service}): the next song plays, at once; a Pause tapped right behind it pauses that one`, async (t) => {
    const p = await player(t, { queue: queue(), position: 0 });
    const [next, pause] = await Promise.all([p.tap("next"), p.tap("pause")]);
    assert.equal(next.outcome, "ok");
    assert.ok(next.ms < 150, `${next.ms} ms`);
    assert.equal(pause.outcome, "ok");
    await wait(TICK);
    assert.deepEqual([p.sm.currentStatus, p.sm.currentPosition, p.mpd.status, p.mpd.song], ["pause", 1, "pause", `${service}://2`]);
    assert.deepEqual(p.log, ["stop", `play ${service}://2`, "pause"]);
  });

  test(`Previous while paused (${service}): the song before plays; on the first song that one from its start`, async (t) => {
    const p = await player(t, { queue: queue(), position: 1 });
    assert.equal((await p.tap("prev")).outcome, "ok");
    await wait(TICK);
    assert.deepEqual(p.now(), ["play", 0, `${service}://1`]);
    await wait(120);
    p.sm.pause();
    await wait(TICK);
    p.log.length = 0;
    const r = await p.tap("prev");
    assert.equal(r.outcome, "ok");
    await wait(TICK);
    assert.deepEqual(p.now(), ["play", 0, `${service}://1`]);
    assert.deepEqual(p.log, ["stop", `play ${service}://1`]);
  });

  test(`Next twice while paused (${service}): two songs on`, async (t) => {
    const p = await player(t, { queue: queue(), position: 0 });
    assert.deepEqual((await Promise.all([p.tap("next"), p.tap("next")])).map((r) => r.outcome), ["ok", "ok"]);
    await wait(TICK);
    assert.deepEqual(p.now(), ["play", 2, `${service}://3`]);
  });

  test(`Next while stopped (${service}): the next song plays`, async (t) => {
    const p = await player(t, { queue: queue(), position: 0, status: "play" });
    p.sm.stop(); // (Qobuz makes mpd the service to follow here too)
    await wait(TICK);
    assert.equal((await p.tap("next")).outcome, "ok");
    await wait(TICK);
    assert.deepEqual(p.now(), ["play", 1, `${service}://2`]);
  });
}

test("Next while playing goes as before", async (t) => {
  const p = await player(t, { status: "play" });
  assert.equal((await p.tap("next")).outcome, "ok");
  await wait(TICK);
  assert.deepEqual(p.now(), ["play", 1, "qobuz://2"]);
  assert.deepEqual(p.log, ["stop", "play qobuz://2"]);
});

test("Previous while playing goes as before: the start of the song, again within 3 s the song before", async (t) => {
  const p = await player(t, { position: 1, status: "play", queue: [1, 2, 3].map((n) => song(n, "mpd")) });
  assert.equal((await p.tap("prev")).outcome, "ok");
  assert.deepEqual(p.log, ["seek"]);
  await p.tap("prev");
  await wait(600);
  assert.deepEqual(p.now(), ["play", 0, "mpd://1"]);
});

// ── the ends of the queue and the play modes, from pause ────────────────────

for (const [name, opts, end] of [
  ["the last song: the player stops, back at the first", { position: 2 }, ["stop", 0, null]],
  ["the only song: the player stops", { queue: [song(1)] }, ["stop", 0, null]],
  ["the last song with repeat: the first plays", { position: 2, set: { currentRepeat: true } }, ["play", 0, "qobuz://1"]],
  ["the only song with repeat: it plays from its start", { queue: [song(1)], set: { currentRepeat: true } }, ["play", 0, "qobuz://1"]],
  ["repeat one: the same song from its start", { position: 1, set: { currentRepeat: true, currentRepeatSingleSong: true } }, ["play", 1, "qobuz://2"]],
]) {
  test(`Next while paused, ${name}`, async (t) => {
    const p = await player(t, opts);
    const r = await p.tap("next");
    assert.equal(r.outcome, "ok");
    assert.ok(r.ms < 200, `${r.ms} ms`);
    await wait(TICK);
    assert.deepEqual(p.now(), end);
  });
}

test("random, from pause: Next plays another song, Previous goes back to the one before it; with none before it the song starts again", async (t) => {
  const p = await player(t, { queue: [1, 2, 3, 4, 5].map((n) => song(n)), set: { currentRandom: true } });
  assert.equal((await p.tap("next")).outcome, "ok");
  await wait(TICK);
  const [status, at, playing] = p.now();
  assert.equal(status, "play");
  assert.notEqual(at, 0);
  assert.equal(playing, `qobuz://${at + 1}`);
  for (let i = 0; i < 2; i++) {
    await wait(120);
    p.sm.pause();
    await wait(TICK);
    assert.equal((await p.tap("prev")).outcome, "ok");
    await wait(TICK);
    assert.deepEqual(p.now(), ["play", 0, "qobuz://1"]);
  }
});

test("repeat, first song, Previous while paused: that song from its start", async (t) => {
  const p = await player(t, { set: { currentRepeat: true } });
  assert.equal((await p.tap("prev")).outcome, "ok");
  await wait(TICK);
  assert.deepEqual(p.now(), ["play", 0, "qobuz://1"]);
});

test("the song changed by itself just before the tap and was paused: Next counts from the new one", async (t) => {
  const p = await player(t, { status: "play" });
  p.mpd.status = "stop"; // the song ends
  p.mpd.push();
  await wait(2 * TICK);
  assert.deepEqual(p.now(), ["play", 1, "qobuz://2"]);
  p.sm.pause();
  await wait(TICK);
  assert.equal((await p.tap("next")).outcome, "ok");
  await wait(TICK);
  assert.deepEqual(p.now(), ["play", 2, "qobuz://3"]);
});

for (const cmd of ["next", "prev"]) {
  test(`${cmd} while paused, mpd never answers the stop: timeout at the deadline, nothing is run twice, a waiting Play expires`, async (t) => {
    const p = await player(t, { position: 1, hang: true });
    const [skip, play] = await Promise.all([p.tap(cmd), p.tap("play")]);
    assert.equal(skip.outcome, "timeout");
    assert.equal(play.outcome, "expired");
    assert.deepEqual(p.log, ["stop"]);
  });
}

// ── not the queue's playback: left as it is ─────────────────────────────────

test("webradio, paused: Next plays the next item (Volumio's own way); Previous on the first is answered at once: nothing happens", async (t) => {
  const queue = () => [song("a", "webradio"), song(2, "mpd")];
  let p = await player(t, { queue: queue() });
  const r = await p.tap("prev");
  assert.equal(r.outcome, "unchanged");
  assert.ok(r.ms < 50, `${r.ms} ms`);
  assert.deepEqual([p.now(), p.log], [["pause", 0, null], []]);
  p = await player(t, { queue: queue() });
  assert.equal((await p.tap("next")).outcome, "ok");
  await wait(TICK);
  assert.deepEqual(p.now(), ["play", 1, "mpd://2"]);
});

test("a source with no Next or Previous (AirPlay): unchanged at once, a Play behind it doesn't wait", async (t) => {
  const p = await player(t, { status: "stop", set: { isVolatile: true, volatileService: "airplay", currentStatus: "play", volatileState: { status: "play", title: "x" } } });
  p.plugins.airplay = { stop() {} };
  for (const cmd of ["next", "prev"]) {
    const [skip, pause] = await Promise.all([p.tap(cmd), p.tap("pause")]);
    assert.equal(skip.outcome, "unchanged");
    assert.ok(pause.ms < 60, `${pause.ms} ms`);
    p.sm.currentStatus = "play";
  }
});

for (const [name, set] of [
  ["Spotify Connect (volatile)", { isVolatile: true, volatileService: "spop", currentStatus: "pause", volatileState: { status: "pause", title: "a", uri: "a" } }],
  ["a service that follows itself", { isConsume: true, consumeUpdateService: "spop", currentStatus: "pause", consumeState: { status: "pause", service: "spop", uri: "a" } }],
]) {
  for (const s of [2, 4]) {
    test(`${name}, paused: Next goes to it, once, and is done ${s} s later: a Pause behind it waits for that`, async (t) => {
      const p = await player(t, { status: "stop", set });
      const did = [];
      p.plugins.spop = {
        next() {
          did.push("next");
          setTimeout(() => {
            did.push("skipped");
            for (let i = 0; i < 2; i++) p.sm.syncState({ status: "play", title: "b", uri: "b", seek: 0, duration: 300, service: "spop" }, "spop");
          }, s * 100);
        },
        previous() {}, stop() {},
      };
      const router = p.router;
      router.servicePause = () => { did.push("pause"); };
      const [, pause] = await Promise.all([p.tap("next"), p.tap("pause")]);
      assert.equal(pause.outcome, "ok");
      assert.deepEqual(did, ["next", "skipped", "pause"]);
      assert.deepEqual(p.log, []);
    });
  }
}

for (const service of ["qobuz", "mpd"]) {
  for (const cmd of ["next", "prev"]) {
    test(`${cmd} on a ${service} song paused in its first second, the player takes 3 s to stop, Play waits behind it: the new song plays, once`, async (t) => {
      const p = await player(t, { position: 1, queue: [1, 2, 3].map((n) => song(n, service)) });
      p.sm.currentSeek = 500;
      p.mpd.stopMs = 300;
      const [skip, play] = await Promise.all([p.tap(cmd), p.tap("play")]);
      await wait(TICK);
      const n = cmd === "next" ? 3 : 1;
      assert.deepEqual(p.log, ["stop", `play ${service}://${n}`]);
      assert.deepEqual(p.now(), ["play", n - 1, `${service}://${n}`]);
      assert.equal(play.outcome, "ok");
      assert.ok(skip.outcome === "ok" || skip.outcome === "timeout", skip.outcome); // (at the edge of its deadline)
    });
  }
}

test("Next on the last song, paused, with a slow stop and Play behind it: Volumio's reset to the first song comes first, then that one plays", async (t) => {
  for (const queue of [[song(1), song(2)], [song(1)]]) {
    const p = await player(t, { position: queue.length - 1, queue });
    p.sm.currentSeek = 500;
    p.mpd.stopMs = 250;
    const [next, play] = await Promise.all([p.tap("next"), p.tap("play")]);
    await wait(2 * TICK);
    assert.equal(next.outcome, "ok");
    assert.equal(play.outcome, "ok");
    assert.deepEqual(p.log, ["stop", "play qobuz://1"]);
    assert.deepEqual(p.now(), ["play", 0, "qobuz://1"]);
  }
});
