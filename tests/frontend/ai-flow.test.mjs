// T73 P1: the AI sheet's session logic (frontend/src/utils/ai-flow.js) end to end against the
// REAL plugin endpoint (plugin/ai-radio.js) behind a fake device-host Worker that MACs per the
// doc and answers with the agreed /__litgui/ai statuses (tests/plugin/ai-harness.mjs).
// Covers the UI half of gate G3 (test 70), ai_uncertain decided from gens (test 67), the
// default Add-to-queue path (test 68), the Ready refresh on state_changed, stale_gen re-send for
// the unambiguous ops (test 64's rule), and the disclosure before anything runs.
//   node --test tests/frontend/ai-flow.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { withEnv, flush, fakeWorker } from "../plugin/ai-harness.mjs";
import { volumioQueue, settled } from "../plugin/volumio-queue.mjs";
import { AiSession, COPY, PHASE_COPY, PLAY_NOW_ENABLED, LENGTHS, DEFAULT_LENGTH, errorCopy, uncertainApplied } from "../../frontend/src/utils/ai-flow.js";

/** A session on a manual timer list: pump() fires the due polls and lets everything settle. */
function sheet(env, track = null) {
  const timers = [];
  const s = new AiSession({
    track,
    request: fakeWorker(env),
    setTimer: (fn) => { const t = { fn }; timers.push(t); return t; },
    clearTimer: (t) => { const i = timers.indexOf(t); if (i !== -1) timers.splice(i, 1); },
  });
  s.timers = timers;
  s.pump = async (rounds = 1) => {
    for (let r = 0; r < rounds; r++) {
      const due = timers.splice(0);
      for (const t of due) t.fn();
      await flush();
    }
  };
  return s;
}

async function consented(env, track = null) {
  const s = sheet(env, track);
  await s.open();
  if (s.view === "disclosure") await s.accept();
  assert.equal(s.view, "form", s.message);
  return s;
}

test("first use shows the disclosure; nothing runs before Continue; Continue -> the form", withEnv(async (env) => {
  env.start();
  const s = sheet(env);
  await s.open();
  assert.equal(s.view, "disclosure");
  assert.equal(env.steps.length + env.v.searches.length, 0);
  await s.accept();
  assert.equal(s.view, "form");
  assert.equal((await env.status()).consent, true);
}));

test("68 (UI): build -> progress phases -> Ready; Add to queue appends once; Play now not offered while B-2/B-16 are pending", withEnv(async (env) => {
  env.start();
  const s = await consented(env);
  let release;
  env.stepScript.pick = (body) => new Promise((r) => { release = () => r({ status: 200, body: { picks: body.candidates.slice(0, body.count).map((c) => c.id) } }); });
  await s.build({ prompt: "chill jazz", count: 10, useSeed: false });
  assert.equal(s.view, "progress");
  await flush();
  await s.pump();
  assert.equal(s.message, PHASE_COPY.choosing);
  release();
  await flush();
  await s.pump();
  assert.equal(s.view, "ready");
  assert.equal(s.status.job.ready.count, 10);
  assert.equal(PLAY_NOW_ENABLED, false);
  await s.place("playnow");
  assert.equal(s.view, "ready", "Play now is not sent");
  await s.place("append");
  assert.equal(s.view, "form");
  assert.equal(env.v.added.length, 1);
  assert.equal(s.timers.length, 0, "no polling left");
}));

// ── after the add: the queue opens on the page that added; Clear and add ──

/** A session on a Ready card; `placed` collects what it reports as added by itself. */
async function readySheet(env) {
  const s = await consented(env);
  s.placed = [];
  s.onPlaced = (n, of, at) => { s.placed.push(n, of); s.at = at; };
  s.missed = [];
  s.onMissed = (m) => s.missed.push(m);
  await s.build({ prompt: "chill jazz", count: 10, useSeed: false });
  await s.pump(2);
  assert.equal(s.view, "ready");
  return s;
}

test("after the add: only the sheet that pressed Add reports it; another page that had the card, or presses it later, just says what was added", withEnv(async (env) => {
  env.start();
  const a = await readySheet(env);
  const pages = [];
  for (let i = 0; i < 2; i++) {
    const s = sheet(env);
    s.placed = [];
    s.onPlaced = (n) => s.placed.push(n);
    await s.open();
    assert.equal(s.view, "ready", "the other page shows the same card");
    pages.push(s);
  }
  await a.place("append");
  assert.deepEqual(a.placed, [10, 10]);
  assert.equal(a.message, "", "the queue and the toast say it");
  await pages[0].refresh();
  await pages[1].place("append");
  for (const s of pages) {
    assert.deepEqual(s.placed, []);
    assert.equal(s.view, "form");
    assert.equal(s.message, "Added 10 tracks to the queue.");
  }
  assert.equal(env.v.added.length, 1);
}));

test("after the add: tracks Volumio couldn't load are named in the count; with none of them there the form says so", withEnv(async (env) => {
  const v = await volumioQueue(env);
  env.start();
  for (const [loads, placed, message] of [[0, [], errorCopy("queue_failed")], [7, [7, 10], ""]]) {
    v.unloadable.clear();
    const s = await readySheet(env);
    env.ai.job.items.slice(loads).forEach((c) => v.unloadable.add(c.uri));
    await settled(env, s.place("append").then(() => true));
    assert.deepEqual(s.placed, placed);
    assert.equal(s.view, "form");
    assert.equal(s.message, message);
    assert.deepEqual(s.missed, []);
  }
  const s = await readySheet(env);
  await s.place("discard");
  assert.deepEqual(s.placed, [], "a discard adds nothing");
}));

for (const [choice, first, later, length] of [
  ["append", errorCopy("queue_failed"), "Added 10 tracks to the queue.", 12],
  ["replace", COPY.replaceFailed, "The queue has 10 of the new tracks. It wasn't cleared: the songs from before are still in it.", 12],
]) {
  test(`${choice}: tracks that come after the answer was due -> the form says they aren't there yet, then that they came`, withEnv(async (env) => {
    const v = await volumioQueue(env, { queue: [other, playing], position: 1 });
    env.start();
    const s = await readySheet(env);
    let load;
    v.hold = new Promise((r) => { load = r; });
    await settled(env, s.place(choice).then(() => true));
    assert.deepEqual([s.view, s.message], ["form", first]);
    await s.pump(2);
    assert.deepEqual([s.view, s.message, v.uris().length], ["form", first, 2]);
    load();
    await flush();
    await env.advance(250);
    await s.pump();
    assert.deepEqual([s.view, s.message, v.uris().length], ["form", later, length]);
    assert.deepEqual(s.placed, [], "it doesn't open the queue this late");
    assert.equal(s.timers.length, 0, "no polling left");
  }));
}

test("tracks that never come: the open form looks for them for a while and stops; a new Build ends that at once", withEnv(async (env) => {
  const v = await volumioQueue(env, { queue: [other, playing], position: 1 });
  env.start();
  let s = await readySheet(env);
  v.hold = new Promise(() => {});
  await settled(env, s.place("append").then(() => true));
  await s.pump(30);
  assert.equal(s.timers.length, 0);
  assert.deepEqual([s.view, s.message], ["form", errorCopy("queue_failed")]);
  await env.advance(60000); // (the lost add holds back the next one for a minute)
  s = await readySheet(env);
  await settled(env, s.place("append").then(() => true));
  // a look is on its way when Build is pressed; its answer about the old list comes when the new
  // card is there: nothing of it is applied, neither the job nor "no current track"
  const real = s.request;
  let answer;
  const { body } = await real({ op: "status" });
  assert.equal(body.job.error, "queue_failed");
  delete body.radio.current;
  s.request = () => new Promise((r) => { answer = () => r({ status: 200, body }); });
  s.timers.splice(0).forEach((t) => t.fn());
  s.request = real;
  await s.build({ prompt: "calm piano", count: 10, useSeed: false });
  await flush();
  await s.pump();
  assert.equal(s.view, "ready");
  const { status } = s;
  s.seed = { marker: "a1b2c3d4e5f6" };
  answer();
  await flush();
  assert.equal(s.status, status);
  assert.ok(s.seed, "the starting track stays");
  assert.equal(s.view, "ready");
}));

test("Add while the player still loads the earlier list -> refused with its own line, the card stays; when that is done the queue is read again and Add works", withEnv(async (env) => {
  const v = await volumioQueue(env, { queue: [other, playing], position: 1 });
  env.start();
  const first = await readySheet(env);
  let load;
  v.hold = new Promise((r) => { load = r; });
  await settled(env, first.place("append").then(() => true));
  const s = await readySheet(env);
  await s.place("append");
  assert.deepEqual([s.view, s.message], ["ready", COPY.stillAdding]);
  assert.equal(v.uris().length, 2);
  v.hold = null;
  load();
  await flush();
  assert.equal(v.uris().length, 12);
  await s.place("append");
  assert.deepEqual([s.view, s.message], ["ready", COPY.queueChanged]);
  await s.place("append");
  assert.deepEqual([s.view, s.placed, s.at], ["form", [0, 0], 2], "the same list: it is there already");
  assert.equal(v.uris().length, 12);
}));

test("the sheet closed while the add runs: how it ended comes as a message; a full add stays the add it is", withEnv(async (env) => {
  const v = await volumioQueue(env, { queue: [other, playing], position: 1 });
  env.start();
  for (const [loads, missed, placed] of [
    [3, ["The queue has 3 of the new tracks. It wasn't cleared: the songs from before are still in it."], []],
    [0, [COPY.replaceFailed], []],
    [10, [], [10, 10]],
  ]) {
    v.unloadable.clear();
    const s = await readySheet(env);
    env.ai.job.items.slice(loads).forEach((c) => v.unloadable.add(c.uri));
    const p = s.place("replace").then(() => true);
    s.close();
    await settled(env, p);
    assert.deepEqual([s.missed, s.placed], [missed, placed]);
    assert.equal(s.timers.length, 0);
  }
}));

const playing = { uri: "music-library/NAS/now/playing.flac", service: "mpd", title: "Now Playing", artist: "Current Artist", album: "Current Album" };
const other = { uri: "music-library/NAS/now/other.flac", service: "mpd", title: "Other", artist: "Other Artist", album: "Other Album" };

test("Clear and add: the queue is the playing song and the new ones, reported like an add", withEnv(async (env) => {
  const v = await volumioQueue(env, { queue: [other, playing, other], position: 1 });
  env.start();
  const s = await readySheet(env);
  await settled(env, s.place("replace").then(() => true));
  assert.deepEqual(s.placed, [10, 10]);
  assert.equal(v.uris().length, 11);
  assert.equal(v.uris()[0], "mnt/NAS/now/playing.flac");
  assert.equal(s.at, 1);
}));

test("Clear and add that doesn't work out says what is left: nothing added -> not cleared; too few -> the old songs are still there", withEnv(async (env) => {
  const v = await volumioQueue(env, { queue: [other, playing], position: 1 });
  env.start();
  for (const [loads, message, length] of [
    [0, COPY.replaceFailed, 2],
    [3, "The queue has 3 of the new tracks. It wasn't cleared: the songs from before are still in it.", 5],
  ]) {
    v.unloadable.clear();
    const s = await readySheet(env);
    env.ai.job.items.slice(loads).forEach((c) => v.unloadable.add(c.uri));
    await settled(env, s.place("replace").then(() => true));
    assert.deepEqual(s.placed, []);
    assert.equal(s.message, message);
    assert.equal(v.uris().length, length);
  }
}));

test("Ready card: Add to queue first, Clear and add beside it with its line; a plugin that doesn't name the choice gets neither, and the call isn't sent", withEnv(async (env) => {
  await import("../../frontend/src/components/ai-sheet.js");
  const Sheet = customElements.get("litgui-ai-sheet");
  env.start();
  const s = await readySheet(env);
  const page = () => {
    const el = Object.create(Sheet.prototype);
    Object.defineProperty(el, "_session", { value: s });
    return flat(el._renderCloud());
  };
  const now = page();
  assert.match(now, /<button class="primary" [^]*>Add to queue<\/button>[^]*<button aria-describedby="replace-hint" [^]*>Clear and add<\/button>[^]*id="replace-hint"/);
  assert.match(now, /^<p class="msg" role="status"><\/p>/, "there before anything is said in it");
  assert.ok(now.includes(COPY.replaceHint), now);
  // the same plugin, as an older one answers
  const real = s.request;
  const sent = [];
  s.request = async (body) => {
    sent.push(body.op);
    const r = await real(body);
    if (r.body.job && r.body.job.ready) delete r.body.job.ready.choices;
    return r;
  };
  await s.refresh();
  const before = page();
  assert.ok(before.includes("Add to queue") && !before.includes("Clear and add"), before);
  sent.length = 0;
  await s.place("replace");
  assert.deepEqual(sent, []);
  await s.place("append");
  assert.deepEqual(s.placed, [10, 10]);
}));

test("Ready + the queue changed -> 'Your queue changed. Review and choose again.' with a fresh token; Add to queue then works", withEnv(async (env) => {
  env.start();
  const s = await consented(env);
  await s.build({ prompt: "chill jazz", count: 10, useSeed: false });
  await s.pump(2);
  assert.equal(s.view, "ready");
  const tok = s.status.job.ready.stateToken;
  env.v.queue.push({ uri: "tidal://song/5", service: "tidal", title: "x", artist: "y" });
  await s.place("append");
  assert.equal(s.view, "ready");
  assert.equal(s.message, COPY.queueChanged);
  assert.notEqual(s.status.job.ready.stateToken, tok);
  await s.place("append");
  assert.equal(env.v.added.length, 1);
}));

test("70 (G3, UI): post-rename fault on tab A's build, tab B builds while blocked; after recovery neither tab shows success or polls for a job; a retry starts exactly one job", withEnv(async (env) => {
  env.start();
  const a = await consented(env);
  const b = sheet(env);
  await b.open();
  assert.equal(b.view, "form");
  env.faults.fsyncDir = { n: 1e9, match: "data" };
  await a.build({ prompt: "chill jazz", count: 10, useSeed: false });
  assert.equal(a.view, "checking");
  assert.equal(a.message, COPY.checking);
  await b.build({ prompt: "other", count: 10, useSeed: false });
  assert.equal(b.view, "checking");
  await a.pump();
  await b.pump();
  assert.equal(a.view, "checking", "still checking while the directory fsync fails");
  env.faults.fsyncDir = { n: 0 };
  await a.pump();
  await b.pump();
  for (const [name, t] of [["A", a], ["B", b]]) {
    assert.equal(t.view, "form", name);
    assert.equal(t.message, COPY.buildUnconfirmed, name);
    assert.equal(t.job, null, `${name}: no job`);
    assert.equal(t.timers.length, 0, `${name}: not polling`);
  }
  assert.equal(env.steps.length, 0, "neither job started");
  await a.build({ prompt: "chill jazz", count: 10, useSeed: false });
  assert.equal(a.view, "progress");
  await a.pump(2);
  assert.equal(env.steps.filter((x) => x.body.stage === "plan").length, 1, "exactly one job");
}));

test("67 (UI): consent accepted under an uncertain write -> checking, then applied from gens -> the form", withEnv(async (env) => {
  env.start();
  const s = sheet(env);
  await s.open();
  env.faults.fsyncDir = { n: 1, match: "data" };
  await s.accept();
  assert.equal(s.view, "checking");
  await s.pump();
  assert.equal(s.view, "form");
  assert.equal(s.message, "");
}));

test("67 (UI): clearHistory uncertain, then the power cut lost it -> 'That change wasn't saved. Try again.'", withEnv(async (env) => {
  env.start();
  const s = await consented(env);
  const before = JSON.parse(JSON.stringify(env.ai.state));
  env.faults.fsyncDir = { n: 1e9, match: "data" };
  await s.clearHistory();
  assert.equal(s.view, "checking");
  // power cut: the old file survived; the plugin restarts on it
  env.faults.fsyncDir = { n: 0 };
  const fs = await import("node:fs");
  fs.writeFileSync(env.statePath, JSON.stringify(before));
  env.start();
  await s.pump();
  assert.equal(s.view, "form");
  assert.equal(s.message, COPY.notApplied);
  await s.clearHistory();
  assert.equal(s.message, COPY.cleared);
}));

test("64 rule: two tabs; tab B's withdraw carries stale gens -> one status re-read and re-send, no error shown; off once", withEnv(async (env) => {
  env.start();
  const a = await consented(env);
  const b = sheet(env);
  await b.open();
  // tab A changes consentGen under tab B (withdraw + accept again)
  await a.withdraw();
  assert.equal(a.view, "disclosure");
  await a.accept();
  const g0 = (await env.status()).gens.consentGen;
  // B's first attempt is built from a status read that is stale by the time it lands
  const realReq = b.request;
  let first = true;
  b.request = async (body) => {
    if (first && body.op === "consent") {
      first = false;
      body = { ...body, expect: { ...body.expect, consentGen: body.expect.consentGen - 1 } };
    }
    return realReq(body);
  };
  await b.withdraw(true);
  assert.equal(b.message, COPY.off);
  assert.equal(b.view, "disclosure");
  const s = await env.status();
  assert.equal(s.consent, false);
  assert.equal(s.gens.consentGen, g0 + 1, "withdrawn once");
}));

test("open with no token file -> unavailable; a failed job shows its copy; network errors use the network copy", withEnv(async (env) => {
  env.start();
  const fs = await import("node:fs");
  fs.rmSync(env.tokenFile);
  let s = sheet(env);
  await s.open();
  assert.equal(s.view, "unavailable");
  assert.equal(s.message, COPY.unavailableHere);
  env.writeToken();
  s = await consented(env);
  env.stepScript.pick = { status: 200, body: { picks: ["c1"] } };
  await s.build({ prompt: "x", count: 10, useSeed: false });
  await s.pump(2);
  assert.equal(s.view, "form");
  assert.equal(s.message, errorCopy("not_enough_matches"));
  const n = new AiSession({ request: () => Promise.reject(new Error("offline")) });
  await n.open();
  assert.equal(n.message, "Couldn't reach LitGUI. Try again in a moment.");
  assert.equal(errorCopy("plugin_outdated"), "Update the LitGUI plugin to use AI playlists.");
}));

test("uncertainApplied: decided from gens; a build is never 'applied'", () => {
  const e = { epoch: "a".repeat(32), consentGen: 3, historyGen: 5, jobSeq: 7 };
  assert.equal(uncertainApplied("consent", e, { ...e, consentGen: 4 }), true);
  assert.equal(uncertainApplied("consent", e, { ...e }), false);
  assert.equal(uncertainApplied("clearHistory", e, { ...e, historyGen: 6 }), true);
  assert.equal(uncertainApplied("consent", e, { ...e, epoch: "b".repeat(32), consentGen: 4 }), false);
  assert.equal(uncertainApplied("build", e, { ...e, jobSeq: 8 }), false);
});

// ── fix round 2 (T73-P1-R2: P3, P8, G3) ──────────────────────────────────────

test("R2-P3: the confirmed starting track's marker is sent unchanged; a changed track -> seed_changed, the seed is dropped and must be confirmed again", withEnv(async (env) => {
  env.start();
  const s = await consented(env);
  const shown = { title: "Now Playing", artist: "Current Artist", album: "Current Album", service: "mpd", uri: env.v.queue[0].uri, position: 0 };
  await s.confirmSeed(shown);
  assert.ok(s.seed, "seed confirmed for the shown track");
  const marker = s.seed.marker;
  await s.refresh(); // later status reads issue other markers ...
  await s.refresh();
  const sent = [];
  const real = s.request;
  s.request = (b) => { sent.push(b); return real(b); };
  await s.build({ prompt: "x", count: 10, useSeed: true });
  assert.equal(sent.find((b) => b.op === "build").seed.marker, marker, "... but the build carries the confirmed one");
  await flush();
  await s.pump(2);
  assert.ok(env.steps.length >= 1 && env.steps[0].body.seed, "the plan got the seed");
  // the track changes before the next build: the plugin answers seed_changed, nothing is substituted
  await s.place("discard");
  env.v.queue = [{ uri: "music-library/other.flac", service: "mpd", title: "Other", artist: "Else" }];
  sent.length = 0;
  await s.build({ prompt: "x", count: 10, useSeed: true });
  assert.equal(sent.find((b) => b.op === "build").seed.marker, marker, "the stale marker is sent as confirmed (never swapped)");
  assert.equal(s.seed, null, "the seed is dropped");
  assert.equal(s.message, errorCopy("seed_changed"), "the user is asked to confirm again");
  await s.build({ prompt: "x", count: 10, useSeed: true });
  assert.equal(sent.filter((b) => b.op === "build").length, 1, "no build without a confirmed seed");
}));

test("R2-P3: confirming a track that isn't the one the plugin has at that position -> no seed", withEnv(async (env) => {
  env.start();
  const s = await consented(env);
  await s.confirmSeed({ title: "Shown", artist: "A", uri: "music-library/x.flac", position: 3 });
  assert.equal(s.seed, null);
  assert.equal(s.message, errorCopy("seed_changed"));
}));

test("R2-G3: tab B's build reaches the device while it is uncertain and gets ai_uncertain from it", withEnv(async (env) => {
  env.start();
  const b = await consented(env);
  const sent = [];
  const real = b.request;
  b.request = async (body) => { const r = await real(body); sent.push([body.op, r.status, r.body && r.body.error]); return r; };
  env.faults.fsyncDir = { n: 1e9, match: "data" };
  const g = env.ai.state.gens;
  await env.send("clearHistory", { expect: { epoch: g.epoch, historyGen: g.historyGen } }); // tab A's uncertain write
  await b.build({ prompt: "other", count: 10, useSeed: false });
  assert.deepEqual(sent.find((x) => x[0] === "build"), ["build", 503, "ai_uncertain"]);
  assert.equal(b.view, "checking");
}));

test("R2-P8: copy — the daily cap is per account with the reset time, rate_limited and device_limit have their own lines, the consent summary names no model, prompts are cut by code points without control characters", async () => {
  const { CONSENT_SUMMARY, clipPrompt, resetAt } = await import("../../frontend/src/utils/ai-flow.js");
  const now = Date.UTC(2026, 11, 20, 22, 30);
  assert.equal(resetAt(now), Date.UTC(2026, 11, 21, 0, 0));
  const cap = errorCopy("ai_daily_cap", now);
  assert.match(cap, /for your account/);
  assert.ok(cap.includes(new Date(resetAt(now)).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })), cap);
  assert.match(errorCopy("rate_limited"), /Too many requests from this player/);
  assert.match(errorCopy("device_limit"), /device limit/);
  assert.notEqual(errorCopy("device_limit"), errorCopy("subscription_required"));
  assert.ok(!/\{model\}|Workers AI does not keep/.test(CONSENT_SUMMARY.paragraphs.join(" ")), "the model sentence lives on the site page");
  assert.equal(Array.from(clipPrompt("🎷".repeat(250))).length, 200);
  assert.equal(clipPrompt("chill\njazz\u0007 "), "chill jazz");
});

// ── fix round 3 (T73-P1-R3: P9, P14) ─────────────────────────────────────────

/** A session whose status requests wait at a barrier until the test opens it. */
function heldStatus(s) {
  const real = s.request;
  let open;
  const gate = new Promise((r) => { open = r; });
  let held = 0;
  s.request = async (b) => {
    if (b.op === "status") { held++; await gate; }
    return real(b);
  };
  return { open, held: () => held };
}

test("R3-P9: another item put in the same queue slot while the confirmation is in flight -> no seed (the sheet shows A, the plugin plays B)", withEnv(async (env) => {
  env.start();
  const s = await consented(env);
  const shownA = { title: "Now Playing", artist: "Current Artist", album: "Current Album", service: "mpd", uri: env.v.queue[0].uri, position: 0 };
  const h = heldStatus(s);
  const confirming = s.confirmSeed(shownA);
  env.v.queue = [{ uri: "music-library/B.flac", service: "mpd", title: "Track B", artist: "Other" }]; // A -> B at index 0
  h.open();
  await confirming;
  assert.equal(s.seed, null, "B's marker is not paired with A's label");
  assert.equal(s.message, errorCopy("seed_changed"));
}));

test("R3-P9: unchecking, or the shown track changing, while the confirmation is in flight drops it", withEnv(async (env) => {
  env.start();
  const s = await consented(env);
  const shown = { title: "Now Playing", artist: "Current Artist", album: "Current Album", service: "mpd", uri: env.v.queue[0].uri, position: 0 };
  let h = heldStatus(s);
  let confirming = s.confirmSeed(shown);
  s.clearSeed(); // the user unchecks
  h.open();
  await confirming;
  assert.equal(s.seed, null, "unchecked");
  h = heldStatus(s);
  confirming = s.confirmSeed(shown);
  s.dropSeed(); // the sheet saw the shown track change
  h.open();
  await confirming;
  assert.equal(s.seed, null, "track changed");
  assert.equal(s.message, errorCopy("seed_changed"));
  // and a clean confirmation of the item actually playing still works
  await s.confirmSeed(shown);
  assert.ok(s.seed && s.seed.uri === shown.uri);
}));

test("R3-P14: the prompt input keeps 200 Unicode code points (200 emoji fit; the 201st is cut), not 200 UTF-16 units", async () => {
  const { limitPromptInput } = await import("../../frontend/src/utils/ai-flow.js");
  const e200 = "🎷".repeat(200);
  assert.equal(e200.length, 400);
  assert.equal(limitPromptInput(e200), e200, "200 emoji can be typed");
  assert.equal(limitPromptInput(e200 + "x"), e200);
  assert.equal(Array.from(limitPromptInput("a".repeat(300))).length, 200);
});

test("R3-P16: queue_failed has its own copy", async () => {
  assert.equal(errorCopy("queue_failed"), "The tracks aren't in the queue yet. Check the queue before building again.");
  const s = new AiSession({ request: async (b) => (b.op === "status" ? { status: 200, body: { consent: true, uncertain: false, gens: {}, job: { id: "j", token: "t", phase: "ready", ready: { count: 10, stateToken: "0123456789abcdef", rev: 0 } } } } : { status: 502, body: { error: "queue_failed" } }) });
  await s.open();
  assert.equal(s.view, "ready");
  await s.place("append");
  assert.equal(s.view, "form", "the card is used up");
  s.close();
  assert.equal(s.message, "The tracks aren't in the queue yet. Check the queue before building again.");
});

test("R3-P18: a Ready card that expired says 'no longer available' instead of returning to the form silently", withEnv(async (env) => {
  env.start();
  const s = await consented(env);
  await s.build({ prompt: "chill jazz", count: 10, useSeed: false });
  await env.ai.job.done;
  await s.refresh();
  assert.equal(s.view, "ready");
  await env.advance(10 * 60 * 1000);
  await s.refresh();
  assert.equal(s.view, "form");
  assert.equal(s.message, COPY.gone);
}));

// ── fix round 4 (T73-P1-R4: P19, P22) ────────────────────────────────────────

const SHOWN = (env) => ({ title: "Now Playing", artist: "Current Artist", album: "Current Album", service: "mpd", uri: env.v.queue[0].uri, position: 0 });

test("R4-P19: Build while the starting-track confirmation is in flight does nothing (it never sends useSeed:false); after it resolves the build carries the seed", withEnv(async (env) => {
  env.start();
  const s = await consented(env);
  const sent = [];
  const real = s.request;
  s.request = (b) => { sent.push(b.op); return real(b); };
  const h = heldStatus(s);
  const confirming = s.confirmSeed(SHOWN(env));
  await s.build({ prompt: "chill jazz", count: 10, useSeed: !!s.seed }); // what the sheet's Build would send now
  assert.ok(!sent.includes("build"), "no build request while confirming");
  assert.equal(s.view, "form");
  h.open();
  await confirming;
  assert.ok(s.seed);
  await s.build({ prompt: "chill jazz", count: 10, useSeed: !!s.seed });
  await env.ai.job.done;
  assert.deepEqual(env.steps[0].body.seed, { title: "Now Playing", artist: "Current Artist", album: "Current Album", service: "mpd" });
}));

test("R4-P22: the confirmation binds source + displayed metadata — a same-URI source change or retitled item before Build -> seed_changed, no model call", withEnv(async (env) => {
  env.start();
  const s = await consented(env);
  const cur = { ...env.v.queue[0] };
  await s.confirmSeed(SHOWN(env));
  assert.ok(s.seed);
  env.v.queue = [{ ...cur, title: "Now Playing (Remastered)" }]; // same URI, position, source
  await s.build({ prompt: "chill jazz", count: 10, useSeed: true });
  await env.ai.job.done;
  await s.refresh();
  assert.equal(s.message, errorCopy("seed_changed"), "metadata changed");
  env.v.queue = [cur];
  await s.confirmSeed(SHOWN(env));
  assert.ok(s.seed);
  env.v.queue = [{ ...cur, service: "upnp" }]; // the same URI now plays from another source
  await s.build({ prompt: "chill jazz", count: 10, useSeed: true });
  await env.ai.job.done;
  await s.refresh();
  assert.equal(s.message, errorCopy("seed_changed"), "source differs");
  assert.equal(env.steps.length, 0);
}));

// ── fix round 5 (T73-P1-R5: P24, P25) ────────────────────────────────────────

test("R5-P24: the playback record differs from the queue row -> the sheet displays and hashes the plugin's projection, and the seeded build succeeds", withEnv(async (env) => {
  env.start();
  const s = await consented(env);
  // what pushState shows (live title/artist), not what the queue row holds
  await s.confirmSeed({ title: "Now Playing - Live Edit", artist: "Current Artist & Guest", uri: env.v.queue[0].uri, position: 0 });
  assert.deepEqual(
    { title: s.seed.title, artist: s.seed.artist, album: s.seed.album, service: s.seed.service },
    { title: "Now Playing", artist: "Current Artist", album: "Current Album", service: "mpd" },
  );
  await s.build({ prompt: "chill jazz", count: 10, useSeed: true });
  await env.ai.job.done;
  await s.refresh();
  assert.equal(s.view, "ready", s.message);
  assert.deepEqual(env.steps[0].body.seed, { title: "Now Playing", artist: "Current Artist", album: "Current Album", service: "mpd" });
}));

test("R5-P24: Webradio -> 'Use current track' is unavailable (no projection), no seed is taken", withEnv(async (env) => {
  env.start();
  env.v.queue = [{ uri: "http://stream.example/radio.mp3", service: "webradio", title: "Station FM", artist: "", album: "" }];
  const s = await consented(env);
  await s.refresh();
  assert.ok(s.status.radio.current && s.status.radio.current.seed === undefined);
  await s.confirmSeed({ title: "Live Song", artist: "Live Artist", uri: "http://stream.example/radio.mp3", position: 0 });
  assert.equal(s.seed, null);
  assert.equal(s.message, errorCopy("seed_unavailable"));
}));

test("R5-P25: the sheet's seed marker is the agreed v2 encoding, and NUL-join collisions don't collide", async () => {
  const { seedMarkerOf } = await import("../../frontend/src/utils/ai-flow.js");
  const { seedMarker } = await import("../plugin/ai-harness.mjs");
  const a = { uri: "music-library/n.flac", service: "mpd", title: "a\u0000b", artist: "c", album: "" };
  const b = { ...a, title: "a", artist: "b\u0000c" };
  const salt = "0123456789abcdef0123456789abcdef";
  assert.notEqual(await seedMarkerOf(salt, 3, a.uri, a), await seedMarkerOf(salt, 3, b.uri, b));
  assert.equal(await seedMarkerOf(salt, 3, a.uri, a), seedMarker(salt, 3, a));
  const emoji = { uri: "music-library/é.flac", service: "mpd", title: "🎷 \"Night\" \\ Tune", artist: "Ünïcode", album: "" };
  assert.equal(await seedMarkerOf(salt, 0, emoji.uri, emoji), seedMarker(salt, 0, emoji));
});

// ── consent summary + link (T73 P1, consent v2) ──────────────────────────────

/** A lit TemplateResult flattened to its HTML text (strings with their values, recursively). */
function flat(v) {
  if (v === null || v === undefined || v === false) return "";
  if (Array.isArray(v)) return v.map(flat).join("");
  if (typeof v === "object" && Array.isArray(v.strings) && Array.isArray(v.values)) {
    return v.strings.reduce((out, s, i) => out + s + (i < v.values.length ? flat(v.values[i]) : ""), "");
  }
  return String(v);
}
const metaDoc = (content) => ({ querySelector: (sel) => (sel === 'meta[name="litgui-site"]' && content !== undefined ? { content } : null) });

test("consent: the disclosure view renders the summary and 'Full details' -> {trusted site}/ai in a new tab (noopener noreferrer); Continue is required before anything runs", withEnv(async (env) => {
  const { renderConsentSummary } = await import("../../frontend/src/components/ai-consent.js");
  const { CONSENT_SUMMARY, CONSENT_VERSION, siteOrigin, consentDetailsUrl } = await import("../../frontend/src/utils/ai-flow.js");
  assert.equal(CONSENT_VERSION, 6);
  // the origin comes only from the Worker-injected meta, validated
  assert.equal(siteOrigin(metaDoc("https://preview.litgui.com")), "https://preview.litgui.com");
  for (const bad of [undefined, "", "http://preview.litgui.com", "https://evil.example/path", "javascript:alert(1)", "https://x.com\"><script>"]) {
    assert.equal(siteOrigin(metaDoc(bad)), "", String(bad));
    assert.equal(consentDetailsUrl(siteOrigin(metaDoc(bad))), null);
  }
  const page = flat(renderConsentSummary(consentDetailsUrl(siteOrigin(metaDoc("https://preview.litgui.com")))));
  assert.deepEqual(CONSENT_SUMMARY.paragraphs, [
    "AI playlists send your request and details of your tracks (like title and artist) to LitGUI's AI service on Cloudflare. LitGUI keeps a usage record, never your text, usually for 35 days.",
  ]);
  for (const p of CONSENT_SUMMARY.paragraphs) assert.ok(page.includes(`<p>${p}</p>`), p);
  assert.ok(page.includes('<a href="https://preview.litgui.com/ai" target="_blank" rel="noopener noreferrer">Full details</a>'), page);
  assert.ok(!flat(renderConsentSummary(null)).includes("<a "), "no trusted origin -> the summary without a link");
  // nothing runs before Continue: only status reads; a build is refused by the device; Continue sends consent v6
  env.start();
  const s = sheet(env);
  const ops = [];
  const real = s.request;
  s.request = (b) => { ops.push(b.op); return real(b); };
  await s.open();
  assert.equal(s.view, "disclosure");
  const g = (await env.status()).gens;
  assert.equal((await env.send("build", env.buildFields(g))).err, "consent_required");
  assert.deepEqual([...new Set(ops)], ["status"]);
  assert.equal(env.steps.length + env.v.searches.length, 0);
  await s.accept();
  assert.ok(ops.includes("consent"));
  assert.equal(s.view, "form");
  assert.equal(JSON.parse((await import("node:fs")).readFileSync(env.statePath, "utf8")).consent.version, 6);
}));

// T73 AI-on: job codes the cloud route can return each have their own line, not the network copy.
const NET = "Couldn't reach LitGUI. Try again in a moment.";
test("AI-on copy: ai_unavailable -> temporarily unavailable", () => {
  assert.equal(errorCopy("ai_unavailable"), "AI playlists are temporarily unavailable.");
});
test("U-6 copy: plan_invalid and pick_invalid -> reword the request", () => {
  for (const code of ["plan_invalid", "pick_invalid"]) assert.equal(errorCopy(code), "Couldn't build this playlist. Try rewording your request.");
});
test("U-6: a plan or pick the model got wrong -> its line on the form, the prompt kept and Build ready; an unknown code -> the outage line", withEnv(async (env) => {
  await import("../../frontend/src/components/ai-sheet.js");
  const NOT_BUILT = "Couldn't build this playlist. Try rewording your request.";
  env.start();
  const s = await consented(env, { title: "Now Playing", uri: env.v.queue[0].uri, position: 0 });
  const el = new (customElements.get("litgui-ai-sheet"))();
  el._session = s;
  el._prompt = "songs >= 120 BPM";
  for (const [stage, code, line] of [["plan", "plan_invalid", NOT_BUILT], ["pick", "pick_invalid", NOT_BUILT], ["plan", "later_code", "AI playlists are temporarily unavailable."]]) {
    env.stepScript[stage] = { status: 502, body: { error: "ai_unavailable", code } };
    await s.build({ prompt: el._prompt, count: 10, useSeed: false });
    await flush();
    await s.refresh();
    delete env.stepScript[stage];
    assert.equal(s.view, "form", code);
    assert.equal(s.message, line, code);
    assert.equal(s.busy, false, code);
    const page = flat(el._renderCloud());
    assert.ok(page.includes(line) && page.includes("songs >= 120 BPM"), page);
    assert.match(page, /<button class="primary" \?disabled= @click=[^\n]*>Build<\/button>/, "Build can be pressed (?disabled is false)");
  }
  const steps = env.steps.length;
  await s.build({ prompt: "calm piano", count: 10, useSeed: false });
  await flush();
  await s.refresh();
  assert.ok(env.steps.length > steps, "the next Build runs");
  assert.equal(s.view, "ready");
}));
test("AI-on copy: too_large -> its own line suggesting a shorter or more specific prompt", () => {
  assert.equal(errorCopy("too_large"), "This request is too large for AI playlists. Try a shorter or more specific prompt.");
});
test("AI-on copy: device_error -> its own line about the player", () => {
  const t = errorCopy("device_error");
  assert.notEqual(t, NET);
  assert.match(t, /went wrong on the player/);
  assert.match(t, /Try again/);
});
test("AI-on copy: consent_withdrawn -> AI is off on this player", () => {
  assert.equal(COPY.off, "AI is off on this player.");
  assert.equal(errorCopy("consent_withdrawn"), COPY.off);
});
test("AI-on copy: cleared -> the cleared line", () => {
  assert.equal(errorCopy("cleared"), COPY.cleared);
  assert.notEqual(errorCopy("cleared"), NET);
});
test("AI-on copy: unreachable keeps the network line", () => {
  assert.equal(errorCopy("unreachable"), NET);
});

// T73 AI-on X-14 (F-23, N-8): a shown-item change drops the cached seed and current item without a
// status read; the next status read (the sheet opening) offers the new item.
test("X-14: eligible track -> another track at the same position -> seed and current dropped, option off, no status read; reopening offers the new seed", withEnv(async (env) => {
  env.start();
  const a = { title: "Now Playing", uri: env.v.queue[0].uri, position: 0 };
  const s = await consented(env, a);
  assert.equal(s.status.radio.current.seed.title, "Now Playing");
  assert.equal(s.seedOffered(a), true, "control");
  const sent = [];
  const real = s.request;
  s.request = (b) => { sent.push(b); return real(b); };
  await s.confirmSeed(a);
  assert.ok(s.seed);
  sent.length = 0;
  env.v.queue = [{ uri: "music-library/NAS/next.flac", service: "mpd", title: "Next Song", artist: "Next Artist", album: "Next Album" }];
  const b = { title: "Next Song", uri: "music-library/NAS/next.flac", position: 0 };
  s.trackChanged(b);
  await flush();
  assert.equal(sent.length, 0, "no status read on a track change");
  assert.equal(s.seed, null, "the old seed is dropped");
  assert.equal(s.message, errorCopy("seed_changed"));
  assert.equal(s.status.radio.current, undefined, "the cached current item is dropped");
  assert.equal(s.seedOffered(b), false, "'Use current track' is off");
  assert.equal(s.seedOffered(a), false, "the old track isn't offered either");
  s.close();
  await s.open();
  assert.equal(sent.filter((x) => x.op === "status").length, 1, "the sheet opening reads status");
  assert.equal(s.status.radio.current.seed.title, "Next Song");
  assert.equal(s.seedOffered(b), true);
}));

test("X-14: a status without radio.current turns 'Use current track' off", withEnv(async (env) => {
  env.start();
  const a = { title: "Now Playing", uri: env.v.queue[0].uri, position: 0 };
  const s = await consented(env, a);
  assert.equal(s.seedOffered(a), true, "control");
  env.v.queue = [];
  await s.refresh();
  assert.equal(s.status.radio.current, undefined);
  assert.equal(s.seedOffered(a), false);
}));

test("X-14 review: a delayed status carrying track A's snapshot, landing after B replaced A at the same position, doesn't offer a seed", withEnv(async (env) => {
  env.start();
  const a = { title: "Now Playing", uri: env.v.queue[0].uri, position: 0 };
  const s = await consented(env, a);
  const real = s.request;
  let release;
  const gate = new Promise((r) => { release = r; });
  let statusReads = 0;
  s.request = async (body) => {
    const r = await real(body);
    if (body.op === "status") { statusReads++; await gate; }
    return r;
  };
  const p = s.refresh();
  await flush();
  assert.equal(statusReads, 1, "the status (A's snapshot) was read before the change");
  env.v.queue = [{ uri: "music-library/NAS/next.flac", service: "mpd", title: "Next Song", artist: "Next Artist", album: "Next Album" }];
  const b = { title: "Next Song", uri: "music-library/NAS/next.flac", position: 0 };
  s.trackChanged(b);
  release();
  await p;
  assert.equal(statusReads, 1, "no extra request");
  assert.equal(s.status.radio.current, undefined, "the late response's current item is discarded");
  assert.equal(s.seedOffered(b), false);
  assert.equal(s.seedOffered(a), false);
}));

test("X-14 review: a status without radio.current clears a confirmed seed; Build can't send its marker", withEnv(async (env) => {
  env.start();
  const cur = { ...env.v.queue[0] };
  const a = { title: "Now Playing", uri: cur.uri, position: 0 };
  const s = await consented(env, a);
  await s.confirmSeed(a);
  assert.ok(s.seed, "seed confirmed");
  env.v.queue = [];
  await s.refresh();
  assert.equal(s.seed, null, "refresh: the confirmed seed is cleared");
  assert.equal(s.seedPending, null);
  assert.equal(s.message, errorCopy("seed_changed"));
  // Build's own status read (no current item) clears it before the marker is read
  env.v.queue = [cur];
  await s.refresh();
  await s.confirmSeed(a);
  assert.ok(s.seed, "seed confirmed again");
  env.v.queue = [];
  const sent = [];
  const real = s.request;
  s.request = (b) => { sent.push(b); return real(b); };
  await s.build({ prompt: "x", count: 10, useSeed: true });
  assert.equal(s.seed, null);
  assert.equal(sent.filter((b) => b.op === "build").length, 0, "no build with the old marker");
  assert.equal(s.message, errorCopy("seed_changed"));
}));

for (const [how, code, view, copy] of [["clearHistory", "cleared", "form", COPY.cleared], ["withdraw", "consent_withdrawn", "disclosure", COPY.off]]) {
  test(`AI-on copy (polled): this tab's job cancelled by another tab's ${how} -> ${view} with "${copy}"`, withEnv(async (env) => {
    env.start();
    const a = await consented(env);
    env.stepScript.pick = () => new Promise(() => {}); // the build stays live
    await a.build({ prompt: "chill jazz", count: 10, useSeed: false });
    await flush();
    await a.pump();
    assert.equal(a.view, "progress");
    const b = sheet(env);
    await b.open();
    await b[how]();
    const st = await env.status();
    assert.equal(st.job.phase, "cancelled");
    assert.equal(st.job.error, code);
    await a.pump();
    assert.equal(a.view, view);
    assert.equal(a.message, copy);
    assert.equal(a.timers.length, 0, "no polling left");
  }));
}

// T73 AI-on code review of 4158040 (P2s): the reopen reads for the item now shown; an obsolete reply
// never touches newer current-item or seed state.
test("X-14 review: the sheet reopens and shows a new track in one update -> status is read for the new track and offers its seed", withEnv(async (env) => {
  await import("../../frontend/src/components/ai-sheet.js");
  const Sheet = customElements.get("litgui-ai-sheet");
  env.start();
  const a = { title: "Now Playing", uri: env.v.queue[0].uri, position: 0 };
  const s = await consented(env, a);
  s.close();
  env.v.queue = [{ uri: "music-library/NAS/next.flac", service: "mpd", title: "Next Song", artist: "Next Artist", album: "Next Album" }];
  const b = { title: "Next Song", uri: "music-library/NAS/next.flac", position: 0 };
  let opened;
  const realOpen = s.open.bind(s);
  s.open = () => (opened = realOpen());
  const el = Object.create(Sheet.prototype);
  for (const [k, v] of Object.entries({ open: true, mode: "cloud", adapter: { aiRequest: () => {} }, track: b, _session: s, _tick: 0 })) {
    Object.defineProperty(el, k, { value: v, writable: true, configurable: true });
  }
  el.updated(new Map([["open", false], ["track", a]]));
  assert.ok(opened, "the session was opened");
  await opened;
  assert.equal(s.status.radio.current.seed.title, "Next Song");
  assert.equal(s.seedOffered(b), true);
}));

test("X-14 review: an old reply with no current item, held until B's seed is confirmed, leaves B's seed alone", withEnv(async (env) => {
  env.start();
  const a = { title: "Now Playing", uri: env.v.queue[0].uri, position: 0 };
  const s = await consented(env, a);
  const real = s.request;
  let release;
  const gate = new Promise((r) => { release = r; });
  let hold = true;
  s.request = async (body) => {
    const r = await real(body);
    if (body.op === "status" && hold) { hold = false; await gate; }
    return r;
  };
  env.v.queue = []; // the old read sees no current item
  const p = s.refresh();
  await flush();
  env.v.queue = [{ uri: "music-library/NAS/next.flac", service: "mpd", title: "Next Song", artist: "Next Artist", album: "Next Album" }];
  const b = { title: "Next Song", uri: "music-library/NAS/next.flac", position: 0 };
  s.trackChanged(b);
  await s.confirmSeed(b);
  assert.ok(s.seed, "B confirmed");
  const seedB = s.seed;
  release();
  await p;
  assert.equal(s.seed, seedB, "B's seed survives the old reply");
  assert.equal(s.status.radio.current.seed.title, "Next Song", "B's snapshot isn't overwritten");
  assert.equal(s.seedOffered(b), true);
}));

// T73 AI-on (Jon, 2026-12-21): P1 builds are 10 or 25 tracks; 50 is neither offered nor accepted.
test("P1 lengths: the sheet offers 10 and 25 only; the plugin refuses a count-50 build", withEnv(async (env) => {
  await import("../../frontend/src/components/ai-sheet.js");
  const Sheet = customElements.get("litgui-ai-sheet");
  assert.deepEqual(LENGTHS, [10, 25]);
  assert.ok(LENGTHS.includes(DEFAULT_LENGTH));
  env.start();
  const s = await consented(env);
  const el = Object.create(Sheet.prototype);
  for (const [k, v] of Object.entries({ track: null, _prompt: "", _count: DEFAULT_LENGTH, _session: s })) {
    Object.defineProperty(el, k, { value: v, writable: true, configurable: true });
  }
  // the length buttons as rendered: each radio button's label
  const offered = [];
  const walk = (v) => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (!v || !Array.isArray(v.values) || !v.strings) return;
    if (v.strings.join("").includes('role="radio"')) offered.push(v.values[v.values.length - 1]);
    v.values.forEach(walk);
  };
  walk(el._renderForm(s));
  assert.deepEqual(offered, [10, 25]);
  const g = (await env.status()).gens;
  const r = await env.send("build", env.buildFields(g, { count: 50 }));
  assert.equal(r.err, "bad_request");
  assert.equal(env.steps.length, 0, "no model call");
  for (const count of [10, 25]) {
    const ok = await env.send("build", env.buildFields((await env.status()).gens, { count }));
    assert.ok(ok.ok, `count ${count}: ${JSON.stringify(ok.err)}`);
    await env.ai.job.done;
  }
}));

test("phone app: refusals in its own words, without a price, a plan or a place to pay; a lost answer isn't sent again", async () => {
  const say = async (reply) => {
    let calls = 0;
    const s = new AiSession({ inApp: true, request: async () => { calls++; return reply(); }, setTimer: () => 0, clearTimer: () => {} });
    await s.open();
    s.close();
    assert.equal(calls, 1);
    return s.message;
  };
  const said = {};
  for (const error of ["subscription_required", "payment_grace", "device_limit", "token_revoked", "token_expired", "token_invalid", "not_linked", "app_upgrade_required", "no_internet", "device_unreachable"]) {
    said[error] = await say(() => ({ status: 403, body: { error } }));
    assert.doesNotMatch(said[error], /subscri|plan\b|pay|price|dashboard|litgui\.com/i, error);
  }
  assert.match(said.subscription_required, /aren't active/);
  assert.match(said.token_revoked, /Link it again/);
  assert.match(said.no_internet, /need the internet/);
  assert.equal(new Set(["subscription_required", "token_revoked", "app_upgrade_required", "no_internet", "device_unreachable"].map((e) => said[e])).size, 5);
  assert.equal(await say(() => ({ status: 503, body: { error: "ai_not_ready" } })), COPY.unavailableHere);
  assert.equal(await say(() => { throw new Error("no answer"); }), errorCopy("network"));
});

test("a build goes on through a few missed status reads; a refusal, or too many in a row, ends the wait", withEnv(async (env) => {
  env.start();
  const s = await consented(env);
  const real = s.request;
  let release;
  env.stepScript.pick = (body) => new Promise((r) => { release = () => r({ status: 200, body: { picks: body.candidates.slice(0, body.count).map((c) => c.id) } }); });
  await s.build({ prompt: "chill jazz", count: 10, useSeed: false });
  await flush();
  const misses = [() => { throw new Error("no network"); }, () => ({ status: 0, body: { error: "no_internet" } }), () => ({ status: 502, body: { error: "device_unreachable" } })];
  for (const miss of misses) {
    s.request = async () => miss();
    await s.pump();
    assert.equal(s.view, "progress");
  }
  s.request = real;
  await s.pump();
  s.request = async () => misses[0]();
  await s.pump(5);
  assert.equal(s.view, "progress", "counted anew after an answer");
  await s.pump();
  assert.equal(s.view, "unavailable");
  assert.equal(s.timers.length, 0);
  s.request = real;
  await s.refresh();
  assert.equal(s.view, "progress");
  s.request = async () => ({ status: 403, body: { error: "subscription_required" } });
  await s.pump();
  assert.equal(s.view, "unavailable", "a refusal is said at once");
  s.request = real;
  release();
  await flush();
  await s.refresh();
  assert.equal(s.view, "ready");
}));

test("Full details: from the phone app the page is asked for without its header", async () => {
  const { consentDetailsUrl } = await import("../../frontend/src/utils/ai-flow.js");
  assert.equal(consentDetailsUrl("https://preview.litgui.com", true), "https://preview.litgui.com/ai#app");
  assert.equal(consentDetailsUrl("", true), null);
});

/** A sheet on the form whose next Build loses its answer: `arrives` says whether the player got it. Counts what is sent. */
async function lostBuild(env, { arrives, reply = () => { throw new Error("lost"); } }) {
  env.start();
  const s = await consented(env);
  const real = s.request;
  s.sent = [];
  s.real = async (body) => { s.sent.push(body.op); return real(body); };
  s.request = async (body) => {
    if (body.op !== "build") return s.real(body);
    s.sent.push("build");
    if (arrives) await real(body);
    return reply();
  };
  await s.build({ prompt: "chill jazz", count: 10, useSeed: false });
  return s;
}
const builds = (s) => s.sent.filter((op) => op === "build").length;

test("a Build whose answer is lost is looked for, not sent again: running, then ready", withEnv(async (env) => {
  let release;
  env.stepScript.pick = (body) => new Promise((r) => { release = () => r({ status: 200, body: { picks: body.candidates.slice(0, body.count).map((c) => c.id) } }); });
  const s = await lostBuild(env, { arrives: true });
  assert.deepEqual([s.view, s.message, s.busy], ["checking", COPY.buildLost, false]);
  await s.pump();
  assert.equal(s.view, "progress");
  release();
  await flush();
  await s.pump();
  assert.deepEqual([s.view, s.message], ["ready", ""]);
  assert.equal(builds(s), 1);
}));

test("a lost Build that is ready by the time the player answers again is shown", withEnv(async (env) => {
  const s = await lostBuild(env, { arrives: true, reply: () => ({ status: 504, body: { error: "upstream_timeout" } }) });
  s.request = async () => { throw new Error("no network"); };
  await s.pump(3);
  assert.equal(s.view, "checking");
  s.request = s.real;
  await s.pump();
  assert.deepEqual([s.view, s.message], ["ready", ""]);
  assert.equal(builds(s), 1);
}));

test("a lost Build the player never got: looked for a while, then the form; it isn't sent by itself", withEnv(async (env) => {
  const s = await lostBuild(env, { arrives: false });
  await s.pump(8);
  assert.equal(s.view, "checking", "it can still be on its way");
  await s.pump();
  assert.deepEqual([s.view, s.message, s.timers.length], ["form", COPY.buildUnconfirmed, 0]);
  assert.equal(builds(s), 1);
}));

test("a lost Build nobody can ask about: no form while that is unclear; the sheet opened again finds it", withEnv(async (env) => {
  const s = await lostBuild(env, { arrives: true });
  s.request = async () => ({ status: 0, body: { error: "no_internet" } });
  await s.pump(6);
  assert.deepEqual([s.view, s.message, s.timers.length], ["unavailable", COPY.buildUnknown, 0]);
  s.close();
  s.request = s.real;
  await s.open();
  assert.deepEqual([s.view, s.message], ["ready", ""]);
  assert.equal(builds(s), 1);
}));

test("a Build that was refused, or never left the phone, isn't looked for", withEnv(async (env) => {
  for (const [status, error] of [[0, "no_internet"], [429, "rate_limited"], [503, "unavailable"], [503, "ai_not_ready"], [502, "plugin_outdated"]]) {
    const s = await lostBuild(env, { arrives: false, reply: () => ({ status, body: { error } }) });
    assert.deepEqual([s.view, s.timers.length], ["form", 0], error);
  }
}));

test("a definite refusal ends the wait at once with its own line, while building and while checking", async () => {
  for (const [status, error, line] of [[426, "app_upgrade_required", /Update the LitGUI app/], [503, "ai_not_ready", /aren't available on this player/], [502, "plugin_outdated", /Update the LitGUI plugin/]]) {
    for (const view of ["progress", "checking"]) {
      let calls = 0;
      const s = new AiSession({ inApp: true, request: async () => { calls++; return { status, body: { error } }; }, setTimer: () => 1, clearTimer: () => {} });
      s.view = view;
      if (view === "checking") s.pending = { op: "build", expect: {}, lost: 3 };
      await s.refresh();
      assert.equal(s.view, "unavailable", `${view} ${error}`);
      assert.match(s.message, line);
      assert.deepEqual([calls, s.timer], [1, null]);
    }
  }
});

test("a lost Build that arrived and is over by the time the player answers: said on the form", withEnv(async (env) => {
  const s = await lostBuild(env, { arrives: true });
  await flush();
  const { job } = await env.status();
  await s.real({ op: "place", jobId: job.id, jobToken: job.token, choice: "discard", stateToken: job.ready.stateToken });
  s.request = async (body) => { const r = await s.real(body); return { ...r, body: { ...r.body, job: null } }; };
  await s.pump();
  assert.deepEqual([s.view, s.message, s.timers.length], ["form", COPY.gone, 0]);
}));
