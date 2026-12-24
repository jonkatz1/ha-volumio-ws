// T73 "Clear and add" (place, choice "replace"): the queue becomes the song that is playing and the
// new list, without touching the player. The real plugin endpoint and the real Volumio wrapper
// (plugin/index.js) over a model of Volumio's queue, or over the stock files (volumio-queue.mjs).
//   node --test tests/plugin/queue-replace.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { withEnv, flush, queuedAs } from "./ai-harness.mjs";
import { volumioQueue, settled } from "./volumio-queue.mjs";

const old = (n, o = {}) => ({ uri: `music-library/NAS/old/${n}.flac`, service: "mpd", title: `Old Song ${n}`, artist: `Old Artist ${n}`, album: "Old", ...o });
const olds = (n) => Array.from({ length: n }, (_, i) => old(i + 1));
const radio = { uri: "http://radio.example/stream", service: "webradio", title: "Radio Example", artist: "", album: "", duration: 0 };
const queued = (list) => list.map((q) => queuedAs(q).uri);

/**
 * A Ready card over a Volumio holding `queue`, after `prepare(v)`; add(choice) presses a button on the
 * card as it is now.
 */
async function card(env, volumio, prepare = () => {}) {
  const v = await volumioQueue(env, volumio);
  await prepare(v);
  env.start();
  await env.consent();
  const { job } = await env.ready();
  v.reset();
  const press = async (choice) => env.send("place", { jobId: job.id, jobToken: job.token, choice, stateToken: (await env.status()).job.ready.stateToken });
  const picks = env.ai.job.items.map((c) => c.uri);
  // the order they are placed in, read from the call itself
  const router = v.router;
  const addQueueItems = router.addQueueItems;
  router.addQueueItems = (items) => { v.sent = queued(items); return addQueueItems(items); };
  return { v, job, press, picks, add: async (choice = "replace") => settled(env, press(choice)) };
}

for (const [name, position] of [["first", 0], ["in the middle", 3], ["last", 6]]) {
  test(`replace: the current song ${name} -> it and the new list, played on without a gap`, withEnv(async (env) => {
    const queue = olds(7);
    const { v, add } = await card(env, { queue, position });
    const current = queued(queue)[position];
    const r = await add();
    assert.deepEqual([r.ok?.job.phase, r.ok?.job.added, r.ok?.job.error], ["placed", 10, undefined], JSON.stringify(r));
    assert.deepEqual(v.uris(), [current, ...v.sent]);
    assert.equal(v.sm.currentPosition, 0);
    assert.equal(v.sm.currentStatus, "play");
    assert.deepEqual(v.player.log, [], "nothing reached the player");
    assert.equal(v.player.playing, current);
    // first the new songs, then the old ones in one step: every queue sent out has the current song at its position
    assert.deepEqual(v.pushed, [
      { queue: [...queued(queue), ...v.sent], position },
      { queue: [current, ...v.sent], position: 0 },
    ]);
    assert.deepEqual([v.state.status, v.state.position], ["play", 0]);
    await new Promise((r) => setTimeout(r, 60)); // (Volumio 4 writes its queue file 50 ms later)
    assert.deepEqual(v.saved.at(-1).map((q) => q.uri), v.uris());
    assert.deepEqual(v.toasts, [], "no toast per removed song");
    v.songEnds();
    await flush();
    assert.equal(v.player.playing, v.sent[0], "then the new list");
  }));
}

test("replace: a paused song stays, paused", withEnv(async (env) => {
  const queue = olds(4);
  const { v, add } = await card(env, { queue, position: 2, playing: "pause" });
  assert.equal((await add()).ok?.job.added, 10);
  assert.deepEqual(v.uris(), [queued(queue)[2], ...v.sent]);
  assert.equal(v.sm.currentStatus, "pause");
  assert.deepEqual(v.player.log, []);
}));

for (const [name, volumio] of [["an empty queue", {}], ["a stopped player", { queue: olds(5), position: 3, playing: "stop" }]]) {
  test(`replace: nothing current (${name}) -> just the new list, and nothing starts`, withEnv(async (env) => {
    const { v, add } = await card(env, volumio);
    const r = await add();
    assert.deepEqual([r.ok?.job.added, r.ok?.job.error], [10, undefined]);
    assert.deepEqual(v.uris(), v.sent);
    assert.equal(v.sm.currentPosition, 0);
    assert.equal(v.sm.currentStatus, "stop");
    await env.advance(10000);
    assert.deepEqual(v.player.log, []);
  }));
}

test("replace: another source plays (AirPlay) -> no queue song is current: just the new list, the source untouched", withEnv(async (env) => {
  const { v, add } = await card(env, { queue: olds(5), position: 3, playing: "stop" }, ({ sm }) => {
    Object.assign(sm, { isVolatile: true, currentStatus: "play", volatileState: { status: "play" } });
  });
  assert.equal((await add()).ok?.job.added, 10);
  assert.deepEqual(v.uris(), v.sent);
  assert.equal(v.sm.isVolatile, true);
  assert.deepEqual(v.player.log, []);
}));

test("replace: a radio stream as the current item stays on, and Next goes to the new list", withEnv(async (env) => {
  const { v, add } = await card(env, { queue: [old(1), radio, old(2)], position: 1 });
  assert.equal((await add()).ok?.job.added, 10);
  assert.deepEqual(v.uris(), [radio.uri, ...v.sent]);
  assert.deepEqual(v.player.log, []);
  await v.sm.next();
  await flush();
  assert.equal(v.player.playing, v.sent[0]);
}));

test("replace: a song that is still loading (Volumio says stop) is the current one", withEnv(async (env) => {
  const queue = olds(5);
  const { v, add } = await card(env, { queue, position: 1 }, ({ sm }) => {
    Object.assign(sm, { currentStatus: "stop", runPlaybackTimer: true });
  });
  assert.equal((await add()).ok?.job.added, 10);
  assert.deepEqual(v.uris(), [queued(queue)[1], ...v.sent]);
}));

// ── play modes ──────────────────────────────────────────────────────────────

for (const n of [40, 11]) {
  test(`replace: random, far into a queue of ${n} -> every new song plays once; Volumio's old order doesn't end the music`, withEnv(async (env) => {
    const queue = olds(n);
    const { v, add } = await card(env, { queue, position: 5 }, async ({ sm }) => {
      sm.currentRandom = true;
      await sm.play(6); // a song picked by hand starts Volumio's order there
      for (let i = 0; i < 8; i++) { await sm.next(); await flush(2); }
    });
    const current = v.player.playing;
    assert.equal((await add()).ok?.job.added, 10);
    assert.deepEqual(v.uris(), [current, ...v.sent]);
    v.player.log.length = 0;
    for (let i = 0; i < 10; i++) { v.songEnds(); await flush(2); }
    assert.deepEqual([...v.player.log].sort(), v.sent.map((u) => `play ${u}`).sort());
  }));
}

test("replace: repeat -> after the new list the kept song again", withEnv(async (env) => {
  const queue = olds(6);
  const { v, add } = await card(env, { queue, position: 5 });
  v.sm.currentRepeat = true;
  assert.equal((await add()).ok?.job.added, 10);
  for (let i = 0; i < 11; i++) { v.songEnds(); await flush(2); }
  assert.equal(v.player.playing, queued(queue)[5]);
}));

test("replace: consume -> the kept song goes when it ends and the new list plays", withEnv(async (env) => {
  const { v, add } = await card(env, { queue: olds(6), position: 4 });
  v.sm.currentConsume = true;
  assert.equal((await add()).ok?.job.added, 10);
  v.songEnds();
  await flush();
  assert.deepEqual(v.uris(), v.sent);
  assert.equal(v.player.playing, v.sent[0]);
}));

for (const random of [false, true]) {
  test(`replace: Volumio has already handed the next old song to the player (${random ? "random" : "in order"}) -> cleared once that one is current`, withEnv(async (env) => {
    const queue = olds(12);
    const { v, press } = await card(env, { queue, position: 2 });
    v.sm.currentRandom = random;
    v.prefetch();
    const next = v.player.queued;
    const p = press("replace");
    let out;
    p.then((r) => { out = r; });
    await flush();
    await env.advance(2000);
    assert.equal(out, undefined);
    assert.deepEqual(v.uris(), [...queued(queue), ...v.sent], "nothing is cleared under the song that comes next");
    v.songEnds();
    assert.equal((await settled(env, p)).ok?.job.added, 10);
    assert.deepEqual(v.uris(), [next, ...v.sent]);
    assert.equal(v.player.playing, next);
    assert.deepEqual(v.player.log, [`next ${next}`]);
  }));
}

test("replace: paused with the next old song already handed over -> not cleared in time: everything is still there, and the answer says so", withEnv(async (env) => {
  const queue = olds(4);
  const { v, add } = await card(env, { queue, position: 1 }, (v) => {
    v.prefetch();
    v.sm.currentStatus = "pause";
  });
  const t0 = env.mono;
  const r = await add();
  assert.deepEqual([r.ok?.job.phase, r.ok?.job.added, r.ok?.job.error], ["placed", 10, "not_cleared"]);
  assert.ok(env.mono - t0 <= 7000, "inside the Worker's 8 s");
  assert.deepEqual(v.uris(), [...queued(queue), ...v.sent]);
}));

test("replace: a skip that is under way (stop, the next position still to come) isn't 'nothing is playing'", withEnv(async (env) => {
  const queue = olds(6);
  const { v, press } = await card(env, { queue, position: 4 });
  const p = press("replace");
  await flush();
  // Volumio's previous(): stop, and 500 ms later one position back and play
  await v.sm.stop();
  await env.advance(500);
  assert.equal(v.uris().length, 16);
  v.sm.currentPosition--;
  await v.sm.play();
  assert.equal((await settled(env, p)).ok?.job.added, 10);
  assert.deepEqual(v.uris(), [queued(queue)[3], ...v.sent]);
  assert.equal(v.player.playing, queued(queue)[3]);
}));

// ── the queue changed by someone else ───────────────────────────────────────

test("replace: the queue changed after Ready -> state_changed, nothing added or removed", withEnv(async (env) => {
  const queue = olds(5);
  const { v, press } = await card(env, { queue, position: 1 });
  v.sm.playQueue.arrayQueue.push({ ...old(99), name: "Theirs" });
  const before = v.uris();
  assert.equal((await press("replace")).err, "state_changed");
  assert.deepEqual(v.uris(), before);
  assert.equal(v.sent, undefined);
}));

test("replace: a song someone adds, and one they remove, while the new ones load -> theirs stays, only the queue the user saw goes", withEnv(async (env) => {
  const queue = olds(5);
  const { v, press } = await card(env, { queue, position: 3 });
  let release;
  v.hold = new Promise((r) => { release = r; });
  const p = press("replace");
  await flush();
  v.hold = null;
  await v.router.addQueueItems([old(50)]);
  const sent = v.sent;
  v.sm.removeQueueItem({ value: 0 });
  release();
  assert.equal((await settled(env, p)).ok?.job.added, 10);
  assert.equal(v.uris().length, 12);
  assert.deepEqual(v.uris().slice(0, 2), [queued(queue)[3], ...queued([old(50)])]);
  assert.ok(sent);
  assert.equal(v.sm.currentPosition, 0);
  assert.deepEqual(v.player.log, []);
}));

test("replace: repeats count only against the song that stays; Add to queue still drops every queued one", withEnv(async (env) => {
  const queue = olds(3);
  const { v, press, picks } = await card(env, { queue, position: 0 });
  // picks 1 and 2 were queued by someone else, and pick 1 is playing
  const items = v.sm.playQueue.arrayQueue;
  for (const i of [0, 1]) items.push({ uri: queued([{ uri: picks[i], service: "mpd" }])[0], service: "mpd", name: "x", artist: "y" });
  v.sm.currentPosition = 3;
  assert.equal((await press("replace")).err, "state_changed");
  assert.equal((await env.status()).job.ready.count, 8, "what Add to queue would add");
  assert.equal((await settled(env, press("replace"))).ok?.job.added, 9);
  const kept = queued([{ uri: picks[0], service: "mpd" }])[0];
  assert.equal(v.uris()[0], kept);
  assert.equal(v.uris().filter((u) => u === kept).length, 1);
  assert.equal(v.uris().filter((u) => u === queued([{ uri: picks[1], service: "mpd" }])[0]).length, 1);
  assert.equal(v.uris().length, 10);
}));

// ── failures ────────────────────────────────────────────────────────────────

test("replace: nothing could be added -> queue_failed and the queue is as it was", withEnv(async (env) => {
  const queue = olds(5);
  const { v, add, picks } = await card(env, { queue, position: 2 });
  picks.forEach((u) => v.unloadable.add(u));
  assert.equal((await add()).err, "queue_failed");
  assert.deepEqual(v.uris(), queued(queue));
  assert.equal(v.sm.currentPosition, 2);
  assert.deepEqual(v.player.log, []);
}));

test("replace: Volumio refuses the call -> queue_failed and the queue is as it was", withEnv(async (env) => {
  const queue = olds(5);
  const { v, add } = await card(env, { queue, position: 2 });
  v.router.addQueueItems = () => { throw new Error("refused"); };
  assert.equal((await add()).err, "queue_failed");
  assert.deepEqual(v.uris(), queued(queue));
}));

for (const [name, volumio, left] of [
  ["8 of the 10 new songs while the clear waits for the next song", { queue: olds(6), position: 1 }, 2],
  ["all new songs while the clear waits on a stopped player", { queue: olds(6), position: 1, playing: "stop" }, 0],
]) {
  test(`replace: someone removes ${name} -> nothing is cleared, and the answer has what is there`, withEnv(async (env) => {
    const stopped = volumio.playing === "stop";
    const { v, press } = await card(env, volumio, (v) => { if (!stopped) v.prefetch(); });
    const p = press("replace");
    await flush();
    await env.advance(500);
    assert.equal(v.uris().length, 16);
    for (let i = 15; i >= 6 + left; i--) v.sm.playQueue.arrayQueue.splice(i, 1);
    if (!stopped) v.songEnds();
    const r = await settled(env, p);
    assert.deepEqual([r.ok?.job.added, r.ok?.job.at, r.ok?.job.error], [left, left ? 6 : undefined, "not_cleared"]);
    assert.deepEqual(v.uris(), [...queued(volumio.queue), ...v.sent.slice(0, left)]);
  }));
}

test("replace: the same songs among the old ones don't count as new", withEnv(async (env) => {
  const { v, press, picks } = await card(env, { queue: olds(3), position: 0 });
  // someone queued nine of the picks too: they go with the old queue, whatever they are called
  const items = v.sm.playQueue.arrayQueue;
  for (const uri of picks.slice(1)) items.push({ uri: queued([{ uri, service: "mpd" }])[0], service: "mpd", name: "x", artist: "y" });
  assert.equal((await press("replace")).err, "state_changed");
  v.prefetch();
  const p = press("replace");
  await flush();
  await env.advance(500);
  const n = v.uris().length;
  v.sm.playQueue.arrayQueue.length = 12; // the new ones are taken out again
  v.songEnds();
  const r = await settled(env, p);
  assert.equal(n, 22);
  assert.deepEqual([r.ok?.job.added, r.ok?.job.error], [0, "not_cleared"]);
  assert.equal(v.uris().length, 12);
}));

test("replace: a timer that runs after the cutoff doesn't clear any more", withEnv(async (env) => {
  const queue = olds(5);
  const { v, press } = await card(env, { queue, position: 2 });
  const p = press("replace");
  await flush();
  env.mono += 6500; // the device was busy: the first look comes this late
  const r = await settled(env, p);
  assert.deepEqual([r.ok?.job.added, r.ok?.job.error], [10, "not_cleared"]);
  assert.deepEqual(v.uris(), [...queued(queue), ...v.sent]);
}));

for (const choice of ["append", "replace"]) {
  test(`${choice}: the answer says where the first new song is, also with someone else's songs around the new ones`, withEnv(async (env) => {
    const { v, press } = await card(env, { queue: olds(3), position: 1 });
    let load;
    v.hold = new Promise((r) => { load = r; });
    const p = press(choice);
    await flush();
    v.hold = null;
    const { sent } = v;
    await v.router.addQueueItems([old(50)]);
    load();
    await flush(2);
    if (choice === "replace") await v.router.addQueueItems([old(51), old(52)]);
    const r = await settled(env, p);
    assert.equal(r.ok?.job.added, 10);
    assert.equal(v.uris()[r.ok.job.at], sent[0]);
    assert.equal(r.ok.job.at, choice === "append" ? 4 : 2);
  }));
}

/** Two Ready cards with one list; the first add lands late, the second card has been refused until then. */
async function landedLate(env, volumio) {
  const { v, add } = await card(env, volumio);
  let load;
  v.hold = new Promise((r) => { load = r; });
  assert.equal((await add("append")).err, "queue_failed");
  const { job } = await env.ready();
  const press = async (choice) => env.send("place", { jobId: job.id, jobToken: job.token, choice, stateToken: (await env.status()).job.ready.stateToken });
  assert.equal((await press("append")).err, "busy");
  assert.equal((await press("replace")).err, "busy");
  assert.equal((await env.status()).job.phase, "ready");
  v.hold = null;
  load();
  await flush();
  assert.equal(v.uris().length, 3 + v.sent.length);
  assert.equal((await press("append")).err, "state_changed");
  assert.equal((await env.status()).job.ready.count, 0, "the second list has the same songs");
  const { sent } = v;
  v.reset();
  return { v, press, sent };
}

test("a second list while Volumio still loads the same first one: refused until that is done; then Add to queue finds it there and adds nothing twice", withEnv(async (env) => {
  const { v, press, sent } = await landedLate(env, { queue: olds(3), position: 1 });
  const r = await press("append");
  assert.deepEqual([r.ok?.job.phase, r.ok?.job.added, r.ok?.job.at, r.ok?.job.error], ["placed", 0, 3, undefined], JSON.stringify(r));
  assert.deepEqual(v.uris(), [...queued(olds(3)), ...sent]);
  assert.deepEqual(v.pushed, []);
}));

for (const [playing, stays] of [["play", [1]], ["stop", []]]) {
  test(`a second list that has landed already, Clear and add (${playing}): its entries stay, the other old ones go`, withEnv(async (env) => {
    const queue = olds(3);
    const { v, press, sent } = await landedLate(env, { queue, position: 1, playing });
    const r = await settled(env, press("replace"));
    assert.deepEqual([r.ok?.job.phase, r.ok?.job.added, r.ok?.job.at, r.ok?.job.error], ["placed", 0, stays.length, undefined], JSON.stringify(r));
    assert.deepEqual(v.uris(), [...stays.map((i) => queued(queue)[i]), ...sent]);
    assert.equal(v.sm.currentPosition, 0);
    assert.deepEqual(v.player.log, []);
    assert.equal(v.pushed.length, 1, "one step");
  }));
}

test("a second list that has landed already, Clear and add while its first song plays: that one stays the current song", withEnv(async (env) => {
  const { v, press, sent } = await landedLate(env, { queue: olds(3), position: 1 });
  await v.sm.play(3);
  await flush();
  v.reset();
  assert.equal((await press("replace")).err, "state_changed");
  const r = await settled(env, press("replace"));
  assert.deepEqual([r.ok?.job.phase, r.ok?.job.error], ["placed", undefined]);
  assert.deepEqual(v.uris(), sent);
  assert.equal(v.sm.currentPosition, 0);
  assert.deepEqual(v.player.log, []);
}));

test("a second list of five that has landed already, Clear and add while its first song plays and the next is with the player: all five stay, the second is current by then", withEnv(async (env) => {
  env.stepScript.pick = (body) => ({ status: 200, body: { picks: body.candidates.slice(0, 5).map((c) => c.id) } });
  const { v, press, sent } = await landedLate(env, { queue: olds(3), position: 1 });
  assert.equal(sent.length, 5);
  await v.sm.play(3);
  await flush();
  assert.equal((await press("replace")).err, "state_changed");
  v.prefetch();
  const p = press("replace");
  await flush();
  await env.advance(1000);
  v.reset();
  v.songEnds();
  const r = await settled(env, p);
  assert.deepEqual([r.ok?.job.phase, r.ok?.job.at, r.ok?.job.error], ["placed", 0, undefined], JSON.stringify(r));
  assert.deepEqual(v.uris(), sent);
  assert.equal(v.sm.currentPosition, 1);
  assert.equal(v.player.playing, sent[1]);
  assert.deepEqual(v.player.log, []);
}));

test("a second list that has landed already, Clear and add: someone takes it out while the clear waits -> nothing is cleared", withEnv(async (env) => {
  const { v, press, sent } = await landedLate(env, { queue: olds(3), position: 1 });
  v.prefetch();
  const p = press("replace");
  await flush();
  await env.advance(500);
  v.sm.playQueue.arrayQueue.length = 5; // two of its songs are left
  v.songEnds();
  const r = await settled(env, p);
  assert.deepEqual([r.ok?.job.added, r.ok?.job.error], [2, "not_cleared"]);
  assert.deepEqual(v.uris(), [...queued(olds(3)), ...sent.slice(0, 2)]);
}));

test("an add Volumio never finishes holds the next one back for a minute, not longer", withEnv(async (env) => {
  const { v, add } = await card(env, { queue: olds(3), position: 1 });
  v.hold = new Promise(() => {});
  assert.equal((await add("append")).err, "queue_failed"); // 5 s
  const { job } = await env.ready();
  const again = async () => env.send("place", { jobId: job.id, jobToken: job.token, choice: "append", stateToken: (await env.status()).job.ready.stateToken });
  await env.advance(54000);
  assert.equal((await again()).err, "busy");
  v.hold = null;
  await env.advance(1000);
  assert.equal((await settled(env, again())).ok?.job.added, 10);
}));

test("replace: only 3 of 10 load -> no old song is given up for them, and the answer says so", withEnv(async (env) => {
  const queue = olds(5);
  const { v, add, picks } = await card(env, { queue, position: 2 });
  picks.slice(3).forEach((u) => v.unloadable.add(u));
  const r = await add();
  assert.deepEqual([r.ok?.job.added, r.ok?.job.error], [3, "not_cleared"]);
  assert.deepEqual(v.uris().slice(0, 5), queued(queue));
  assert.equal(v.uris().length, 8);
}));

test("replace: 9 of 10 load -> cleared, 9 counted", withEnv(async (env) => {
  const queue = olds(5);
  const { v, add, picks } = await card(env, { queue, position: 2 });
  v.unloadable.add(picks[4]);
  const r = await add();
  assert.deepEqual([r.ok?.job.added, r.ok?.job.error], [9, undefined]);
  assert.equal(v.uris()[0], queued(queue)[2]);
  assert.equal(v.uris().length, 10);
}));

test("replace: a client that can't be told about the new queue doesn't turn a cleared queue into 'not cleared'", withEnv(async (env) => {
  const queue = olds(5);
  const { v, press } = await card(env, { queue, position: 2 });
  const p = press("replace");
  await flush();
  v.router.volumioPushQueue = () => { throw new Error("client"); };
  const r = await settled(env, p);
  assert.deepEqual([r.ok?.job.added, r.ok?.job.error], [10, undefined]);
  assert.deepEqual(v.uris(), [queued(queue)[2], ...v.sent]);
}));

for (const [name, without] of [
  ["random order", (v) => { delete v.sm.randomQueue; }],
  ["save", (v) => { v.sm.playQueue.saveQueue = undefined; }],
]) {
  test(`replace: a Volumio without the ${name} parts -> the queue is whole, and the answer says it wasn't cleared`, withEnv(async (env) => {
    const queue = olds(5);
    const { v, press } = await card(env, { queue, position: 2 });
    const p = press("replace");
    await flush();
    without(v);
    const r = await settled(env, p);
    assert.deepEqual([r.ok?.job.added, r.ok?.job.error], [10, "not_cleared"]);
    assert.deepEqual(v.uris(), [...queued(queue), ...v.sent]);
    assert.equal(v.sm.currentPosition, 2);
  }));
}

test("replace: pressed twice -> added and cleared once", withEnv(async (env) => {
  const { v, job } = await card(env, { queue: olds(5), position: 2 });
  const fields = { jobId: job.id, jobToken: job.token, choice: "replace", stateToken: (await env.status()).job.ready.stateToken };
  const p = env.send("place", fields);
  const second = await env.send("place", fields);
  assert.equal(second.err, "already_placed");
  assert.equal((await settled(env, p)).ok?.job.added, 10);
  assert.equal(v.uris().length, 11);
}));

test("an older panel (append only) with this plugin: Add to queue as before, no old song removed; the Ready card names the choices", withEnv(async (env) => {
  const queue = olds(5);
  const { v, add } = await card(env, { queue, position: 2 });
  assert.deepEqual((await env.status()).job.ready.choices, ["append", "replace"]);
  const r = await add("append");
  assert.deepEqual(Object.keys(r.ok.job).sort(), ["added", "at", "id", "phase"]);
  assert.deepEqual(v.uris(), [...queued(queue), ...v.sent]);
  assert.equal(v.sm.currentPosition, 2);
}));
