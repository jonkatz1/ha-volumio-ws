// T70-T round 5: device-checked taps (plugin/tap-command.js), against a fake Volumio command
// router on a virtual clock. No dependencies:
//   node --test tests/plugin/tap-command.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { TapHandler } = require("../../plugin/tap-command.js");

let seq = 0;
const tapId = () => `tap${String(++seq).padStart(19, "0")}`; // 22 chars, base64url alphabet

// A fake Volumio: state + a log of every call. `nextDelay`: Volumio answers next at once and
// moves the track this much later (its stop -> play chain). Time is virtual: sleep() advances it.
function volumio({ nextDelay = 1500, track = 1, queue = 10, mode = "normal" } = {}) {
  let t = 0;
  const timers = [];
  const v = {
    state: { status: "play", uri: `track-${track}`, position: track - 1, seek: 30000, duration: 300 },
    calls: [],
    changes: 0,
    now: () => t,
    later(ms, fn) { const x = { at: t + ms, fn }; timers.push(x); return x; },
    cancel(x) { const i = timers.indexOf(x); if (i !== -1) timers.splice(i, 1); },
    async sleep(ms) {
      await new Promise((r) => setImmediate(r)); // work already due runs at the current time first
      t += ms;
      timers.sort((a, b) => a.at - b.at);
      while (timers.length && timers[0].at <= t) timers.shift().fn();
      await new Promise((r) => setImmediate(r)); // every promise reaction of those timers runs at this time
    },
    move(n) {
      const p = Math.max(0, Math.min(queue - 1, v.state.position + n));
      if (p === v.state.position) return;
      v.state = { ...v.state, uri: `track-${p + 1}`, position: p, seek: 0 };
      v.changes++;
    }
  };
  const log = (name, arg) => v.calls.push(arg === undefined ? name : `${name}(${arg})`);
  v.router = {
    getState: () => ({ ...v.state }),
    play: () => log("play"),
    pause: () => log("pause"),
    next() {
      log("next");
      if (mode === "noop") return;
      if (mode === "stuck") { v.state = { ...v.state, status: "stop" }; return; }
      v.later(nextDelay, () => v.move(1));
    },
    // Volumio's previous(): playing and no Previous in the last 3 s -> seek the track to 0
    // (restart) and arm the 3 s window; otherwise go back a track (mode "volumio"). Mode
    // "restart": always restarts (an older model without prevRestarts()).
    prev() {
      log("prev");
      if (mode === "restart") { v.state = { ...v.state, seek: 0 }; return; }
      // Mode "noseek": the playing service has no seek(): Volumio goes back a track, no latch.
      if (mode === "volumio" && v.state.status === "play" && !v.prevWindow) {
        v.state = { ...v.state, seek: 0 };
        v.prevWindow = true;
        v.later(3000, () => { v.prevWindow = false; });
        return;
      }
      v.later(nextDelay, () => v.move(-1));
    },
    seek: (s) => { log("seek", s); v.state = { ...v.state, seek: s * 1000 }; },
    volume: (x) => log("volume", x),
    random: (b) => log("random", b),
    repeat: (b) => log("repeat", b)
  };
  if (mode === "volumio" || mode === "noseek") {
    // Round 8: like index.js, the latch read around the synchronous previous() call.
    v.router.prevObserved = () => {
      const before = !!v.prevWindow;
      const result = v.router.prev();
      return { restarted: !before && !!v.prevWindow, result };
    };
  }
  v.logs = [];
  v.handler = new TapHandler({
    router: v.router, now: v.now, sleep: (ms) => v.sleep(ms),
    setTimer: (fn, ms) => v.later(ms, fn), clearTimer: (x) => v.cancel(x), log: (m) => v.logs.push(m)
  });
  // Drives the virtual clock until `p` settles (or `ms` pass).
  v.drive = async (p, ms = 60000) => {
    let done = false;
    p.then(() => (done = true), () => (done = true));
    for (let i = 0; i < ms / 100 && !done; i++) await v.sleep(100);
    return p;
  };
  return v;
}

test("a repeated tap id runs once (sequential): same answer, one Volumio call", async () => {
  const v = volumio();
  const id = tapId();
  const a = await v.handler.handle({ id, cmd: "next" });
  const b = await v.handler.handle({ id, cmd: "next" });
  assert.equal(a.status, 200);
  assert.deepEqual(b, a);
  assert.deepEqual(v.calls, ["next"]);
  assert.equal(v.changes, 1);
});

test("a repeated tap id runs once (concurrent: the repeat waits for the running one)", async () => {
  const v = volumio();
  const id = tapId();
  const [a, b] = await Promise.all([v.handler.handle({ id, cmd: "next" }), v.handler.handle({ id, cmd: "next" })]);
  assert.equal(a.body.outcome, "ok");
  assert.deepEqual(b, a);
  assert.deepEqual(v.calls, ["next"]);
  assert.equal(v.changes, 1);
});

test("one at a time, in order: a command starts only after the previous one finished", async () => {
  const v = volumio();
  const done = [];
  const ps = [
    v.handler.handle({ id: tapId(), cmd: "next" }).then((r) => done.push(["next", r.body.state.position])),
    v.handler.handle({ id: tapId(), cmd: "volume", args: { value: 20 } }).then(() => done.push(["volume", v.calls.length])),
    v.handler.handle({ id: tapId(), cmd: "pause" }).then(() => done.push(["pause", v.calls.length]))
  ];
  await Promise.all(ps);
  assert.deepEqual(v.calls, ["next", "volume(20)", "pause"]);
  // the volume call came only after next's track change was visible
  assert.deepEqual(done, [["next", 1], ["volume", 2], ["pause", 3]]);
});

test("next waits for the track change (Volumio answers first, moves 1.5 s later) -> ok with the new state", async () => {
  const v = volumio({ nextDelay: 1500 });
  const t0 = v.now();
  const r = await v.handler.handle({ id: tapId(), cmd: "next" });
  assert.equal(r.body.outcome, "ok");
  assert.equal(r.body.state.uri, "track-2");
  assert.ok(v.now() - t0 >= 1500, `answered after ${v.now() - t0} ms`);
});

test("next that visibly changes nothing (no known no-op branch) -> timeout after 4 s (round 9); prev that restarts the track (seen) -> unchanged once settled", async () => {
  const v = volumio({ mode: "noop" });
  const t0 = v.now();
  const r = await v.handler.handle({ id: tapId(), cmd: "next" });
  assert.equal(r.body.outcome, "timeout", "round 9: unchanged only when the device knows nothing happened");
  assert.equal(v.now() - t0, 4000);
  const w = volumio({ mode: "restart" });
  const t1 = w.now();
  const p = await w.handler.handle({ id: tapId(), cmd: "prev" });
  assert.equal(p.body.outcome, "unchanged");
  assert.ok(w.now() - t1 < 2000, `took ${w.now() - t1} ms`);
});

test("next whose player never settles (stuck in stop) -> timeout after 4 s", async () => {
  const v = volumio({ mode: "stuck" });
  const t0 = v.now();
  const r = await v.handler.handle({ id: tapId(), cmd: "next" });
  assert.equal(r.body.outcome, "timeout");
  assert.equal(v.now() - t0, 4000);
});

test("seek runs only into the track it was tapped on; another track -> stale, no Volumio seek; past the end -> refused", async () => {
  const v = volumio();
  const ok = await v.handler.handle({ id: tapId(), cmd: "seek", args: { value: 100 }, at: { uri: "track-1", position: 0 } });
  assert.equal(ok.body.outcome, "ok");
  assert.deepEqual(v.calls, ["seek(100)"]);
  const stale = await v.handler.handle({ id: tapId(), cmd: "seek", args: { value: 100 }, at: { uri: "track-1", position: 5 } });
  assert.equal(stale.body.outcome, "stale");
  const stale2 = await v.handler.handle({ id: tapId(), cmd: "seek", args: { value: 100 }, at: { uri: "track-9", position: 0 } });
  assert.equal(stale2.body.outcome, "stale");
  const far = await v.handler.handle({ id: tapId(), cmd: "seek", args: { value: 301 }, at: { uri: "track-1", position: 0 } });
  assert.equal(far.body.outcome, "refused");
  assert.deepEqual(v.calls, ["seek(100)"]);
});

test("bad commands / args / at -> 400 and no Volumio call", async () => {
  const v = volumio();
  const id = tapId();
  const bad = [
    null, [], "next", {}, { id, cmd: "stop" }, { id, cmd: "toggle" }, { id, cmd: "__proto__" }, { id, cmd: "toString" },
    { id: "short", cmd: "next" }, { id: "x".repeat(22) + "!", cmd: "next" }, { id: 7, cmd: "next" }, { cmd: "next" },
    { id, cmd: "next", args: { value: 1 } }, { id, cmd: "next", extra: 1 }, { id, cmd: "next", at: { uri: "a", position: 0 } },
    { id, cmd: "volume" }, { id, cmd: "volume", args: { value: 101 } }, { id, cmd: "volume", args: { value: -1 } },
    { id, cmd: "volume", args: { value: 1.5 } }, { id, cmd: "volume", args: { value: "50" } }, { id, cmd: "volume", args: { value: 5, x: 1 } },
    { id, cmd: "random", args: { value: 1 } }, { id, cmd: "repeat", args: { value: "true" } },
    { id, cmd: "seek", args: { value: 10 } }, { id, cmd: "seek", args: { value: 10 }, at: { uri: "a" } },
    { id, cmd: "seek", args: { value: 10 }, at: { uri: "a", position: -1 } }, { id, cmd: "seek", args: { value: 10 }, at: { uri: 5, position: 0 } },
    { id, cmd: "seek", args: { value: 10 }, at: { uri: "", position: 0 } }, { id, cmd: "seek", args: { value: 10 }, at: { uri: "a", position: "0" } },
    { id, cmd: "seek", args: { value: 10 }, at: { uri: "a".repeat(2049), position: 0 } }, { id, cmd: "seek", args: { value: 86401 }, at: { uri: "a", position: 0 } }
  ];
  for (const b of bad) {
    const r = await v.handler.handle(b);
    assert.equal(r.status, 400, JSON.stringify(b)?.slice(0, 80));
    assert.deepEqual(r.body, { error: "bad_command" });
  }
  assert.deepEqual(v.calls, []);
});

test("model: Volumio answers Next at once and moves 1.5 s later; two Nexts then a seek tapped on the shown track -> exactly two track changes; the seek runs only against its own track", async () => {
  const v = volumio({ nextDelay: 1500 });
  const shown = { uri: v.state.uri, position: v.state.position }; // track 1 on screen
  const [n1, n2, s1] = await Promise.all([
    v.handler.handle({ id: tapId(), cmd: "next" }),
    v.handler.handle({ id: tapId(), cmd: "next" }),
    v.handler.handle({ id: tapId(), cmd: "seek", args: { value: 60 }, at: shown })
  ]);
  assert.equal(v.changes, 2);
  assert.deepEqual([n1.body.outcome, n2.body.outcome], ["ok", "ok"]);
  assert.equal(n2.body.state.uri, "track-3");
  assert.equal(s1.body.outcome, "stale"); // tapped on track 1, the device is on track 3
  assert.deepEqual(v.calls, ["next", "next"]);
  const s2 = await v.handler.handle({ id: tapId(), cmd: "seek", args: { value: 60 }, at: { uri: "track-3", position: 2 } });
  assert.equal(s2.body.outcome, "ok");
  assert.deepEqual(v.calls, ["next", "next", "seek(60)"]);
});

test("finished ids are bounded (512) and expire after 10 min: a forgotten id runs again (documented residual)", async () => {
  const v = volumio();
  const first = tapId();
  await v.handler.handle({ id: first, cmd: "pause" });
  await v.sleep(10_001); // round 8: out of its 10 s protection, so it may be evicted
  for (let i = 0; i < 512; i++) await v.handler.handle({ id: tapId(), cmd: "play" });
  await new Promise((r) => setImmediate(r));
  assert.equal(v.handler.seen.size, 512);
  await v.sleep(10_001); // the 512 newer answers leave their protection: room again
  await v.handler.handle({ id: first, cmd: "pause" });
  assert.equal(v.calls.filter((c) => c === "pause").length, 2);
  const w = volumio();
  const id = tapId();
  await w.handler.handle({ id, cmd: "pause" });
  await w.sleep(600_001);
  await w.handler.handle({ id, cmd: "pause" });
  assert.deepEqual(w.calls, ["pause", "pause"]);
});

test("a Volumio call that rejects -> refused (the FIFO goes on)", async () => {
  const v = volumio();
  v.router.pause = () => Promise.reject(new Error("no"));
  const r = await v.handler.handle({ id: tapId(), cmd: "pause" });
  assert.equal(r.body.outcome, "refused");
  const p = await v.handler.handle({ id: tapId(), cmd: "play" });
  assert.equal(p.body.outcome, "ok");
});

// ---- round 6 ----
const flushAll = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };

test("r6: a pending id is never evicted: 600 distinct ids pass while an early id is still queued; its retry joins it and it runs once", async () => {
  const v = volumio({ nextDelay: 1500 });
  v.handler.maxPending = 1000; // this case is about eviction, not admission
  const early = tapId();
  const first = v.handler.handle({ id: tapId(), cmd: "next" }); // occupies the FIFO
  const queued = v.handler.handle({ id: early, cmd: "pause" });
  const burst = [];
  for (let i = 0; i < 600; i++) burst.push(v.handler.handle({ id: tapId(), cmd: "play" }));
  const retry = v.handler.handle({ id: early, cmd: "pause" });
  const all = await Promise.all([first, queued, retry, ...burst]);
  assert.deepEqual(all[2], all[1]);
  assert.equal(v.calls.filter((c) => c === "pause").length, 1);
});

test("r6: more than 16 pending -> refused (overloaded), not queued, never run", async () => {
  const v = volumio({ nextDelay: 1500 });
  const ps = [];
  for (let i = 0; i < 16; i++) ps.push(v.handler.handle({ id: tapId(), cmd: i === 0 ? "next" : "play" }));
  const over = await v.handler.handle({ id: tapId(), cmd: "pause" });
  assert.equal(over.body.outcome, "refused");
  assert.equal(over.body.reason, "overloaded");
  await Promise.all(ps);
  assert.equal(v.calls.includes("pause"), false);
  assert.equal(v.calls.length, 16);
});

test("r6: a queued tap that waited more than 8 s to start -> expired, never runs; a retry of it stays expired", async () => {
  const v = volumio({ mode: "stuck" }); // each next holds the FIFO for its 4 s deadline
  const ns = [1, 2, 3].map(() => v.handler.handle({ id: tapId(), cmd: "next" })); // 12 s ahead of it
  const id = tapId();
  const late = v.handler.handle({ id, cmd: "pause" });
  const r = await late;
  await Promise.all(ns);
  assert.equal(r.body.outcome, "expired");
  assert.equal(v.calls.includes("pause"), false);
  await flushAll();
  const again = await v.handler.handle({ id, cmd: "pause" });
  assert.equal(again.body.outcome, "expired");
  assert.equal(v.calls.includes("pause"), false);
});

test("r6: TTL pruning after hits: a refreshed entry keeps its answer, an expired one behind it is pruned", async () => {
  const v = volumio();
  const a = tapId();
  const b = tapId();
  await v.handler.handle({ id: a, cmd: "pause" });
  await flushAll();
  await v.sleep(300_000);
  await v.handler.handle({ id: b, cmd: "play" });
  await flushAll();
  await v.sleep(299_000);
  await v.handler.handle({ id: a, cmd: "pause" }); // hit at 599 s: refreshed, moved to the end
  await v.sleep(302_000); // b is 601 s old now, a 302 s
  await v.handler.handle({ id: tapId(), cmd: "play" }); // prunes
  assert.equal(v.handler.seen.has(b), false, "expired entry pruned (not skipped behind a refreshed one)");
  assert.equal(v.handler.seen.has(a), true);
  assert.equal(v.calls.filter((c) => c === "pause").length, 1);
});

test("r6/r7: a Volumio call that never settles -> timeout at the 4 s deadline; the queue releases after the 30 s cap (logged)", async () => {
  const v = volumio();
  v.router.pause = () => new Promise(() => {});
  const t0 = v.now();
  const r = await v.drive(v.handler.handle({ id: tapId(), cmd: "pause" }));
  assert.equal(r.body.outcome, "timeout");
  assert.equal(v.now() - t0, 4000);
  const tq = v.now();
  const p = v.handler.handle({ id: tapId(), cmd: "play" }); // queued behind the hung call
  await v.drive(p, 31000);
  assert.equal((await p).body.outcome, "expired", "a tap stuck behind the hung call never runs out of order");
  assert.equal(v.now() - tq, 7000, "round 8: expired 7 s after admission");
  while (!v.logs.length && v.now() - t0 < 40000) await v.sleep(100);
  assert.ok(v.now() - t0 >= 30000, `the queue released at ${v.now() - t0} ms`);
  assert.equal(v.logs.length, 1);
  const q = await v.drive(v.handler.handle({ id: tapId(), cmd: "play" }));
  assert.equal(q.body.outcome, "ok", "after the 30 s cap the queue runs again");
  assert.equal(q.body.reason, "after_uncertain", "round 8: the first answer after the cap says so");
  assert.deepEqual(v.calls, ["play"]);
  const w = volumio();
  w.router.next = () => new Promise(() => {});
  const n = await w.drive(w.handler.handle({ id: tapId(), cmd: "next" }));
  assert.equal(n.body.outcome, "timeout", "never unchanged for an unsettled call");
});

test("r6: double Previous within Volumio's 3 s window from 0.5 s into a track -> the previous track", async () => {
  const v = volumio({ mode: "volumio", track: 3 });
  v.state = { ...v.state, seek: 500 };
  const t0 = v.now();
  const r1 = await v.handler.handle({ id: tapId(), cmd: "prev" });
  assert.equal(r1.body.outcome, "ok");
  assert.equal(r1.body.state.uri, "track-3"); // restarted
  assert.ok(v.now() - t0 < 1000, `first Previous finished after ${v.now() - t0} ms`);
  await v.sleep(1000);
  const r2 = await v.handler.handle({ id: tapId(), cmd: "prev" });
  assert.equal(r2.body.outcome, "ok");
  assert.equal(r2.body.state.uri, "track-2");
});

test("r6: seek on a track without a queue index: a matching uri runs, another uri -> stale", async () => {
  const v = volumio();
  v.state = { ...v.state, uri: "http://radio/stream", position: undefined };
  const ok = await v.handler.handle({ id: tapId(), cmd: "seek", args: { value: 10 }, at: { uri: "http://radio/stream", position: null } });
  assert.equal(ok.body.outcome, "ok");
  const stale = await v.handler.handle({ id: tapId(), cmd: "seek", args: { value: 10 }, at: { uri: "http://radio/other", position: null } });
  assert.equal(stale.body.outcome, "stale");
  assert.deepEqual(v.calls, ["seek(10)"]);
});

// ---- round 7 ----
test("r7: an overload refusal is remembered: a late earlier attempt of that id, after capacity frees, gets refused and never runs", async () => {
  const v = volumio({ nextDelay: 1500 });
  const ps = [];
  for (let i = 0; i < 16; i++) ps.push(v.handler.handle({ id: tapId(), cmd: i === 0 ? "next" : "play" }));
  const id = tapId();
  const first = await v.handler.handle({ id, cmd: "pause" });
  assert.equal(first.body.reason, "overloaded");
  await Promise.all(ps);
  assert.equal(v.handler.pending.size, 0);
  const late = await v.handler.handle({ id, cmd: "pause" });
  assert.equal(late.body.outcome, "refused");
  assert.equal(late.body.reason, "overloaded");
  assert.equal(v.calls.includes("pause"), false);
});

test("r7: Previous on a service without seek -> waits for the track change (no instant ok)", async () => {
  const v = volumio({ mode: "noseek", track: 3, nextDelay: 1500 });
  const t0 = v.now();
  const r = await v.handler.handle({ id: tapId(), cmd: "prev" });
  assert.equal(r.body.outcome, "ok");
  assert.equal(r.body.state.uri, "track-2");
  assert.ok(v.now() - t0 >= 1500, `answered after ${v.now() - t0} ms (must wait for the track change)`);
});

test("r7: Previous where Volumio arms its restart latch -> instant ok (restart); a latch already armed -> goes back a track", async () => {
  const v = volumio({ mode: "volumio", track: 3 });
  const t0 = v.now();
  const r1 = await v.handler.handle({ id: tapId(), cmd: "prev" });
  assert.equal(r1.body.outcome, "ok");
  assert.equal(r1.body.state.uri, "track-3");
  assert.ok(v.now() - t0 < 200, `restart answered after ${v.now() - t0} ms`);
  const r2 = await v.handler.handle({ id: tapId(), cmd: "prev" }); // latch already on: Volumio goes back
  assert.equal(r2.body.state.uri, "track-2");
});

test("r7: effect order across a timeout: Pause hangs 6 s then settles; Play queued at 1 s takes effect after Pause", async () => {
  const v = volumio();
  const effects = [];
  v.router.pause = () => new Promise((ok) => v.later(6000, () => { effects.push(["pause", v.now()]); ok(); }));
  v.router.play = () => { effects.push(["play", v.now()]); };
  const t0 = v.now();
  const p1 = v.handler.handle({ id: tapId(), cmd: "pause" });
  await v.sleep(1000);
  const p2 = v.handler.handle({ id: tapId(), cmd: "play" });
  const r1 = await v.drive(p1);
  assert.equal(r1.body.outcome, "timeout");
  assert.equal(v.now() - t0, 4000, "the caller hears back at the 4 s deadline");
  const r2 = await v.drive(p2);
  assert.equal(r2.body.outcome, "ok");
  assert.deepEqual(effects.map((e) => e[0]), ["pause", "play"]);
  assert.ok(effects[1][1] >= effects[0][1]);
});

// ---- round 8 ----
// Stock Volumio: next() / previous() return undefined at once; the stop -> play chain moves the
// track later.
function lateTrackChange(v, ms) {
  v.router.next = () => {
    v.calls.push("next");
    v.later(ms, () => { v.state = { ...v.state, uri: "track-9", position: 8, seek: 0 }; });
  };
}

test("r8: Next returns at once and the track changes at 4.5 s (round 9: inside the 5 s no-reaction window): a Play queued at 1 s takes effect after the change", async () => {
  const v = volumio();
  const effects = [];
  lateTrackChange(v, 4500);
  const next = v.router.next;
  v.router.next = () => { next(); v.later(4500, () => effects.push(["track", v.now()])); };
  v.router.play = () => { effects.push(["play", v.now()]); };
  const p1 = v.handler.handle({ id: tapId(), cmd: "next" });
  await v.sleep(1000);
  const p2 = v.handler.handle({ id: tapId(), cmd: "play" });
  const r1 = await v.drive(p1);
  assert.equal(r1.body.outcome, "timeout", "the caller hears back at the 4 s deadline; unresolved -> timeout (round 9)");
  const r2 = await v.drive(p2);
  assert.equal(r2.body.outcome, "ok");
  assert.deepEqual(effects.map((e) => e[0]), ["track", "play"], JSON.stringify(effects));
});

test("r8/r9: a Next whose reaction never settles (stuck in stop) holds the queue until the 30 s cap; queued taps expire at 7 s; the next answer is after_uncertain", async () => {
  const v = volumio();
  v.router.next = () => { v.calls.push("next"); v.later(200, () => { v.state = { ...v.state, status: "stop" }; }); };
  const t0 = v.now();
  const p1 = v.handler.handle({ id: tapId(), cmd: "next" });
  await v.sleep(500);
  const p2 = v.handler.handle({ id: tapId(), cmd: "pause" });
  const r2 = await v.drive(p2);
  assert.equal(r2.body.outcome, "expired");
  // (the fake's clock also moves with the background transition watch's polls: within one poll round)
  assert.ok(v.now() - t0 >= 7500 && v.now() - t0 < 8500, `expired at ${v.now() - t0} ms: 7 s after admission, whatever the head does`);
  assert.equal((await p1).body.outcome, "timeout");
  while (!v.logs.length && v.now() - t0 < 40000) await v.sleep(100);
  assert.ok(v.now() - t0 >= 30000);
  v.state = { ...v.state, status: "play" };
  const r3 = await v.drive(v.handler.handle({ id: tapId(), cmd: "pause" }));
  assert.equal(r3.body.outcome, "ok");
  assert.equal(r3.body.reason, "after_uncertain");
  assert.deepEqual(v.calls, ["next", "pause"]);
});

test("r8: a Next that ends back on the same track (stop -> play, steady 1 s) releases the queue without the cap", async () => {
  const v = volumio();
  v.router.next = () => {
    v.calls.push("next");
    v.later(300, () => { v.state = { ...v.state, status: "stop" }; });
    v.later(900, () => { v.state = { ...v.state, status: "play", seek: 0 }; });
  };
  const t0 = v.now();
  const p1 = v.handler.handle({ id: tapId(), cmd: "next" });
  const p2 = v.handler.handle({ id: tapId(), cmd: "pause" });
  await v.drive(p1);
  const r2 = await v.drive(p2);
  assert.equal(r2.body.outcome, "ok");
  assert.equal(r2.body.reason, undefined);
  assert.ok(v.now() - t0 < 3000, `pause answered at ${v.now() - t0} ms`);
  assert.equal(v.logs.length, 0);
});

test("r8: queued behind a 30 s hang, a tap answers expired at 7 s after admission (inside the client's 8 s)", async () => {
  const v = volumio();
  v.router.pause = () => new Promise((ok) => v.later(30_000, ok));
  v.handler.handle({ id: tapId(), cmd: "pause" });
  await v.sleep(200);
  const t1 = v.now();
  const r = await v.drive(v.handler.handle({ id: tapId(), cmd: "play" }));
  assert.equal(r.body.outcome, "expired");
  assert.equal(v.now() - t1, 7000);
  assert.equal(v.calls.includes("play"), false);
});

test("r8: 600 overload refusals in 2 s can't evict an earlier refusal or an executed id inside 10 s; saturation -> busy, nothing evicted", async () => {
  const v = volumio();
  const executed = tapId();
  assert.equal((await v.handler.handle({ id: executed, cmd: "volume", args: { value: 40 } })).body.outcome, "ok");
  const holds = [];
  v.router.pause = () => new Promise((ok) => holds.push(ok));
  for (let i = 0; i < 16; i++) v.handler.handle({ id: tapId(), cmd: "pause" });
  await v.sleep(1);
  const earlyRefused = tapId();
  assert.equal((await v.handler.handle({ id: earlyRefused, cmd: "play" })).body.reason, "overloaded");
  const reasons = {};
  for (let i = 0; i < 600; i++) {
    const r = await v.handler.handle({ id: tapId(), cmd: "play" });
    reasons[r.body.reason] = (reasons[r.body.reason] || 0) + 1;
    if (i % 100 === 99) await v.sleep(300);
  }
  assert.ok(v.now() < 3000);
  assert.ok(reasons.busy > 0, JSON.stringify(reasons));
  assert.ok(v.handler.seen.size <= 512);
  const again = await v.handler.handle({ id: earlyRefused, cmd: "play" });
  assert.equal(again.body.reason, "overloaded", "the earlier refusal is still remembered");
  const ex = await v.handler.handle({ id: executed, cmd: "volume", args: { value: 40 } });
  assert.equal(ex.body.outcome, "ok");
  assert.deepEqual(v.calls.filter((c) => c.startsWith("volume")), ["volume(40)"], "the executed id never ran twice");
  assert.equal(v.calls.includes("play"), false);
  const busyId = tapId();
  assert.equal((await v.handler.handle({ id: busyId, cmd: "play" })).body.reason, "busy");
  assert.equal(v.handler.seen.has(busyId), false, "busy is not remembered");
});

// ---- round 9 ----
function effectsOf(v) {
  const effects = [];
  v.router.play = () => { v.calls.push("play"); effects.push(["play", v.now()]); };
  return effects;
}

test("r9: the state read throws mid-transition: the queue is held; the read recovers on the new track -> released, then the queued Play", async () => {
  const v = volumio();
  const effects = effectsOf(v);
  let broken = false;
  const getState = v.router.getState;
  v.router.getState = () => { if (broken) throw new Error("state machine busy"); return getState(); };
  v.router.next = () => {
    v.calls.push("next");
    v.later(300, () => { v.state = { ...v.state, status: "stop" }; broken = true; });
    v.later(2000, () => { v.state = { ...v.state, status: "play", uri: "track-9", position: 8, seek: 0 }; });
    v.later(3000, () => { broken = false; });
  };
  const p1 = v.handler.handle({ id: tapId(), cmd: "next" });
  await v.sleep(100);
  const p2 = v.handler.handle({ id: tapId(), cmd: "play" });
  await v.drive(p1);
  const r2 = await v.drive(p2);
  assert.equal(r2.body.outcome, "ok");
  assert.ok(effects[0][1] >= 3000, `play took effect at ${effects[0][1]} ms (reads were unknown until 3000)`);
});

test("r9: Volumio moves the queue index while stopped mid-chain; play starts 1.5 s later: a queued Play waits for it", async () => {
  const v = volumio();
  const effects = effectsOf(v);
  v.router.next = () => {
    v.calls.push("next");
    v.later(200, () => { v.state = { ...v.state, status: "stop", uri: "track-9", position: 8, seek: 0 }; });
    v.later(1700, () => { v.state = { ...v.state, status: "play" }; effects.push(["track plays", v.now()]); });
  };
  const p1 = v.handler.handle({ id: tapId(), cmd: "next" });
  await v.sleep(100);
  const p2 = v.handler.handle({ id: tapId(), cmd: "play" });
  const r1 = await v.drive(p1);
  assert.equal(r1.body.outcome, "ok");
  await v.drive(p2);
  assert.deepEqual(effects.map((e) => e[0]), ["track plays", "play"], JSON.stringify(effects));
  assert.ok(effects[1][1] >= 2700, `released ${effects[1][1]} ms: 1 s after play started`);
});

test("r9: Previous at queue position 0 while stopped (a Volumio no-op) -> unchanged at once; the next tap runs at once", async () => {
  const v = volumio();
  const effects = effectsOf(v);
  v.state = { ...v.state, status: "stop", position: 0, uri: "track-1" };
  v.router.branchInfo = () => ({ status: "stop", position: 0, queueLength: 5, random: false, repeat: false, consume: false, volatile: false, upnp: false, consumeService: false });
  v.router.prev = () => { v.calls.push("prev"); };
  const t0 = v.now();
  const p1 = v.handler.handle({ id: tapId(), cmd: "prev" });
  const p2 = v.handler.handle({ id: tapId(), cmd: "play" });
  const r1 = await v.drive(p1);
  assert.equal(r1.body.outcome, "unchanged");
  await v.drive(p2);
  assert.ok(v.now() - t0 < 300 && effects[0][1] - t0 < 300, `play at ${effects[0][1] - t0} ms`);
});

test("r9: Next on a service that ignores it (no reaction) -> the queue is released at ~5 s, not 30 s", async () => {
  const v = volumio();
  const effects = effectsOf(v);
  v.router.next = () => { v.calls.push("next"); };
  const t0 = v.now();
  v.handler.handle({ id: tapId(), cmd: "next" });
  await v.sleep(500);
  const r2 = await v.drive(v.handler.handle({ id: tapId(), cmd: "play" }));
  assert.equal(r2.body.outcome, "ok");
  assert.equal(r2.body.reason, undefined);
  assert.ok(effects[0][1] - t0 >= 5000 && effects[0][1] - t0 < 6500, `play at ${effects[0][1] - t0} ms`);
  assert.equal(v.logs.length, 0);
});

test("r9: a stalled event loop (expiry timer late): the head settles after the tap's start deadline -> the tap never starts (expired)", async () => {
  const v = volumio();
  const effects = effectsOf(v);
  // A handler whose 7 s expiry timers never fire (as if the loop was stalled past them).
  const h = new TapHandler({
    router: v.router, now: v.now, sleep: (ms) => v.sleep(ms),
    setTimer: (fn, ms) => (ms === 7000 ? {} : v.later(ms, fn)), clearTimer: (x) => v.cancel(x), log: () => {}
  });
  v.router.pause = () => new Promise((ok) => v.later(8000, ok));
  const p1 = h.handle({ id: tapId(), cmd: "pause" });
  await v.sleep(100);
  const p2 = h.handle({ id: tapId(), cmd: "play" });
  assert.equal((await v.drive(p1)).body.outcome, "timeout");
  const r2 = await v.drive(p2);
  assert.equal(r2.body.outcome, "expired");
  assert.deepEqual(effects, []);
});

// ---- round 10 ----
const info = (o) => ({ status: "play", position: 0, queueLength: 5, random: false, repeat: false, repeatSingle: false, consume: false, volatile: false, upnp: false, consumeService: false, ...o });

test("r10: Next from stop with a slow stream start (index at 0.2 s, play at 2.5 s): a Play tapped at 0.5 s starts only after Next's playback is confirmed", async () => {
  const v = volumio();
  const effects = effectsOf(v);
  v.state = { ...v.state, status: "stop", uri: "track-3", position: 2, seek: 0 };
  v.router.branchInfo = () => info({ status: "stop", position: 2 });
  v.router.next = () => {
    v.calls.push("next");
    v.later(200, () => { v.state = { ...v.state, uri: "track-4", position: 3 }; });
    v.later(2500, () => { v.state = { ...v.state, status: "play" }; effects.push(["next plays", v.now()]); });
  };
  const t0 = v.now();
  const p1 = v.handler.handle({ id: tapId(), cmd: "next" });
  await v.sleep(500);
  const p2 = v.handler.handle({ id: tapId(), cmd: "play" });
  const r1 = await v.drive(p1);
  assert.equal(r1.body.outcome, "ok");
  const r2 = await v.drive(p2);
  assert.equal(r2.body.outcome, "ok");
  assert.deepEqual(effects.map((e) => e[0]), ["next plays", "play"], JSON.stringify(effects));
  assert.ok(effects[1][1] - t0 >= 3500, `play at ${effects[1][1] - t0} ms: after 1 s of confirmed playback`);
});

test("r10: last-track Next: stop at 0.1 s, position reset to 0 at 1.5 s; a Play tapped at 0.3 s starts after the reset and plays the first track", async () => {
  const v = volumio();
  const effects = [];
  v.router.play = () => { v.calls.push("play"); effects.push(["play", v.now(), v.state.position]); };
  v.state = { ...v.state, status: "play", uri: "track-5", position: 4 };
  v.router.branchInfo = () => info({ status: "play", position: 4 });
  v.router.next = () => {
    v.calls.push("next");
    v.later(100, () => { v.state = { ...v.state, status: "stop" }; });
    v.later(1500, () => { v.state = { ...v.state, uri: "track-1", position: 0, seek: 0 }; effects.push(["reset", v.now()]); });
  };
  const t0 = v.now();
  const p1 = v.handler.handle({ id: tapId(), cmd: "next" });
  await v.sleep(300);
  const p2 = v.handler.handle({ id: tapId(), cmd: "play" });
  const r1 = await v.drive(p1);
  assert.equal(r1.body.outcome, "ok", "the early ok on the stop stays");
  assert.ok(v.now() - t0 < 1000, `answered at ${v.now() - t0} ms`);
  await v.drive(p2);
  assert.deepEqual(effects.map((e) => e[0]), ["reset", "play"], JSON.stringify(effects));
  assert.equal(effects[1][2], 0, "the Play plays the first track");
  assert.ok(effects[1][1] - t0 >= 2500, `play at ${effects[1][1] - t0} ms: the reset held 1 s`);
});

test("r10: the stability window restarts after unknown reads: reads fail 1.2 s mid-window and recover unchanged -> a fresh 1 s is needed", async () => {
  const v = volumio();
  const effects = effectsOf(v);
  let broken = false;
  const getState = v.router.getState;
  v.router.getState = () => { if (broken) throw new Error("busy"); return getState(); };
  v.router.next = () => {
    v.calls.push("next");
    v.later(200, () => { v.state = { ...v.state, uri: "track-9", position: 8, seek: 0 }; });
    v.later(700, () => { broken = true; });
    v.later(1900, () => { broken = false; });
  };
  const t0 = v.now();
  const p1 = v.handler.handle({ id: tapId(), cmd: "next" });
  const p2 = v.handler.handle({ id: tapId(), cmd: "play" });
  await v.drive(p1);
  await v.drive(p2);
  assert.ok(effects[0][1] - t0 >= 2900, `play at ${effects[0][1] - t0} ms: 1 s after the reads recovered at 1.9 s`);
});

// ---- round 11 ----
test("r11: one-entry queue with consume: Next wraps to the same track; a queued Pause runs after playback resumes", async () => {
  const v = volumio();
  const effects = [];
  v.router.pause = () => { v.calls.push("pause"); effects.push(["pause", v.now(), v.state.status]); };
  v.state = { ...v.state, status: "play", uri: "track-1", position: 0, seek: 20000 };
  v.router.branchInfo = () => info({ status: "play", position: 0, queueLength: 1, consume: true });
  v.router.next = () => {
    v.calls.push("next");
    v.later(200, () => { v.state = { ...v.state, status: "stop", seek: 0 }; });
    v.later(1200, () => { v.state = { ...v.state, status: "play", seek: 0 }; effects.push(["plays again", v.now()]); });
  };
  const t0 = v.now();
  v.handler.handle({ id: tapId(), cmd: "next" });
  await v.sleep(300);
  const r2 = await v.drive(v.handler.handle({ id: tapId(), cmd: "pause" }));
  assert.equal(r2.body.outcome, "ok");
  assert.deepEqual(effects.map((e) => e[0]), ["plays again", "pause"], JSON.stringify(effects));
  assert.ok(effects[1][1] - t0 >= 2200 && effects[1][2] === "play", JSON.stringify(effects));
});

test("r11: the pre-tap state read fails: branchInfo's position / uri are the baseline; Next to a new track settles and the next tap runs", async () => {
  const v = volumio();
  const effects = effectsOf(v);
  v.state = { ...v.state, status: "play", uri: "track-3", position: 2 };
  let failFirst = true;
  const getState = v.router.getState;
  v.router.getState = () => { if (failFirst) { failFirst = false; throw new Error("busy"); } return getState(); };
  v.router.branchInfo = () => info({ status: "play", position: 2, uri: "track-3" });
  v.router.next = () => {
    v.calls.push("next");
    v.later(500, () => { v.state = { ...v.state, uri: "track-4", position: 3, seek: 0 }; });
  };
  const t0 = v.now();
  const p1 = v.handler.handle({ id: tapId(), cmd: "next" });
  const p2 = v.handler.handle({ id: tapId(), cmd: "play" });
  const r1 = await v.drive(p1);
  assert.equal(r1.body.outcome, "ok");
  const r2 = await v.drive(p2);
  assert.equal(r2.body.outcome, "ok");
  assert.ok(effects[0][1] - t0 >= 1500 && effects[0][1] - t0 < 3000, `play at ${effects[0][1] - t0} ms`);
  assert.equal(v.logs.length, 0);
});

test("r11: one-entry queue, last-track Next with a 1.5 s service stop: the queued Play waits for it (stop at 0 is no proof of the reset)", async () => {
  const v = volumio();
  const effects = effectsOf(v);
  v.state = { ...v.state, status: "play", uri: "track-1", position: 0 };
  v.router.branchInfo = () => info({ status: "play", position: 0, queueLength: 1 });
  let stopped = null;
  v.router.next = () => {
    v.calls.push("next");
    v.state = { ...v.state, status: "stop", seek: 0 }; // stop() publishes stop at once
    v.later(1500, () => { stopped = v.now(); }); // the service stop completes; the position stays 0
  };
  const t0 = v.now();
  const p1 = v.handler.handle({ id: tapId(), cmd: "next" });
  await v.sleep(300);
  const p2 = v.handler.handle({ id: tapId(), cmd: "play" });
  const r1 = await v.drive(p1);
  assert.equal(r1.body.outcome, "ok", "the early ok stays");
  const r2 = await v.drive(p2);
  assert.equal(r2.body.outcome, "ok");
  assert.ok(stopped !== null && effects[0][1] > stopped, `play at ${effects[0][1] - t0} ms, service stopped at ${stopped - t0} ms`);
  // round 12: the stop at 0 (shown from the call on) must have been observed for 5 s
  assert.ok(effects[0][1] - t0 >= 5000, `play at ${effects[0][1] - t0} ms: >= 5 s of observed stop at 0`);
});

test("r11: a read outage, then two unchanged snapshots: no early no-reaction release (5 s of valid reads needed)", async () => {
  const v = volumio();
  const effects = effectsOf(v);
  let broken = false;
  const getState = v.router.getState;
  v.router.getState = () => { if (broken) throw new Error("busy"); return getState(); };
  v.router.next = () => {
    v.calls.push("next");
    v.later(200, () => { broken = true; });
    v.later(4900, () => { broken = false; });
  };
  const t0 = v.now();
  v.handler.handle({ id: tapId(), cmd: "next" });
  await v.sleep(500);
  const r2 = await v.drive(v.handler.handle({ id: tapId(), cmd: "play" }));
  assert.ok(effects.length === 0 || effects[0][1] - t0 >= 9900, `play at ${effects[0] && effects[0][1] - t0} ms`);
  assert.equal(r2.body.outcome, "expired");
  // round 12: the queue resumes once 5 s of valid reads (from 4.9 s) show no reaction
  while (v.handler.running && v.now() - t0 < 12000) await v.sleep(100);
  assert.ok(v.now() - t0 >= 9900 && v.now() - t0 < 10500, `released at ${v.now() - t0} ms`);
  const r3 = await v.drive(v.handler.handle({ id: tapId(), cmd: "play" }));
  assert.equal(r3.body.outcome, "ok");
  assert.equal(r3.body.reason, undefined, "released by the no-reaction rule, not the cap");
});

// ---- round 12 ----
test("r12: failed pre-tap read during a volatile (AirPlay-like) stream: the same stream without a queue index is no change; a skip that never takes effect -> timeout, the queue released by the unclassified rule", async () => {
  const v = volumio();
  const effects = effectsOf(v);
  v.state = { ...v.state, status: "play", uri: "airplay://stream", position: null, seek: undefined };
  let failFirst = true;
  const getState = v.router.getState;
  v.router.getState = () => { if (failFirst) { failFirst = false; throw new Error("busy"); } return getState(); };
  v.router.branchInfo = () => info({ status: "play", position: 0, uri: undefined, volatile: true });
  v.router.next = () => { v.calls.push("next"); };
  const t0 = v.now();
  const p1 = v.handler.handle({ id: tapId(), cmd: "next" });
  const p2 = v.handler.handle({ id: tapId(), cmd: "play" });
  const r1 = await v.drive(p1);
  assert.equal(r1.body.outcome, "timeout", "never settled as a change");
  const r2 = await v.drive(p2);
  assert.equal(r2.body.outcome, "ok");
  assert.equal(r2.body.reason, undefined, "released by the unclassified rule, not the 30 s cap");
  assert.equal(v.logs.length, 0);
  assert.ok(effects[0][1] - t0 < 7000, `play at ${effects[0][1] - t0} ms`);
});

test("r12: a branchInfo baseline with a queue index; a later snapshot with position null is not a change", async () => {
  const v = volumio();
  v.state = { ...v.state, status: "play", uri: "track-3", position: 2 };
  let failFirst = true;
  const getState = v.router.getState;
  v.router.getState = () => { if (failFirst) { failFirst = false; throw new Error("busy"); } return getState(); };
  v.router.branchInfo = () => info({ status: "play", position: 2, uri: "track-3" });
  v.router.next = () => { v.calls.push("next"); v.later(100, () => { v.state = { ...v.state, position: null }; }); };
  const r1 = await v.drive(v.handler.handle({ id: tapId(), cmd: "next" }));
  assert.equal(r1.body.outcome, "timeout", "a missing queue index never counts as a change");
});

test("r12b: a branchInfo baseline with a uri; a later snapshot at the same index without a uri is not a change", async () => {
  const v = volumio();
  v.state = { ...v.state, status: "play", uri: "track-3", position: 2 };
  let failFirst = true;
  const getState = v.router.getState;
  v.router.getState = () => { if (failFirst) { failFirst = false; throw new Error("busy"); } return getState(); };
  v.router.branchInfo = () => info({ status: "play", position: 2, uri: "track-3" });
  v.router.next = () => { v.calls.push("next"); v.later(100, () => { v.state = { ...v.state, uri: null }; }); };
  const r1 = await v.drive(v.handler.handle({ id: tapId(), cmd: "next" }));
  assert.equal(r1.body.outcome, "timeout", "a missing uri never counts as a change");
});

