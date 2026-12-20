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
import { AiSession, COPY, PHASE_COPY, PLAY_NOW_ENABLED, errorCopy, uncertainApplied } from "../../frontend/src/utils/ai-flow.js";

/** A session on a manual timer list: pump() fires the due polls and lets everything settle. */
function sheet(env) {
  const timers = [];
  const s = new AiSession({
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

async function consented(env) {
  const s = sheet(env);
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
  assert.equal(s.message, "Added 10 tracks to the queue.");
  assert.equal(env.v.added.length, 1);
  assert.equal(s.timers.length, 0, "no polling left");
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
