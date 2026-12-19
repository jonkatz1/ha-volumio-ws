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
    later(ms, fn) { timers.push({ at: t + ms, fn }); },
    async sleep(ms) {
      t += ms;
      timers.sort((a, b) => a.at - b.at);
      while (timers.length && timers[0].at <= t) timers.shift().fn();
      await Promise.resolve();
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
    prev() {
      log("prev");
      if (mode === "restart") { v.state = { ...v.state, seek: 0 }; return; }
      v.later(nextDelay, () => v.move(-1));
    },
    seek: (s) => { log("seek", s); v.state = { ...v.state, seek: s * 1000 }; },
    volume: (x) => log("volume", x),
    random: (b) => log("random", b),
    repeat: (b) => log("repeat", b)
  };
  v.handler = new TapHandler({ router: v.router, now: v.now, sleep: (ms) => v.sleep(ms) });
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

test("next that changes nothing -> unchanged after 4 s; prev that restarts the track -> unchanged at once", async () => {
  const v = volumio({ mode: "noop" });
  const t0 = v.now();
  const r = await v.handler.handle({ id: tapId(), cmd: "next" });
  assert.equal(r.body.outcome, "unchanged");
  assert.equal(v.now() - t0, 4000);
  const w = volumio({ mode: "restart" });
  const t1 = w.now();
  const p = await w.handler.handle({ id: tapId(), cmd: "prev" });
  assert.equal(p.body.outcome, "unchanged");
  assert.ok(w.now() - t1 < 1000, `took ${w.now() - t1} ms`);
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

test("ids are bounded (512) and expire after 10 min: a forgotten id runs again (documented residual)", async () => {
  const v = volumio();
  const first = tapId();
  await v.handler.handle({ id: first, cmd: "pause" });
  for (let i = 0; i < 512; i++) await v.handler.handle({ id: tapId(), cmd: "play" });
  assert.equal(v.handler.seen.size, 512);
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
