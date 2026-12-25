// T73 P1: plugin/ai-radio.js (the litgui-ai pluginEndpoint) against T73-DESIGN.md rev 14
// (litgui-site f4bd2a3): §3.2 T-R1..T-R6, §22.1 request MAC + nonce journal, §22.2 withdrawal,
// §22.14 generation fences, §16.16 gates G1-G3 (tests 61, 65-70), §20.4 plugin-side tests
// (1-7, 15, 16, 43, 44, 55-63) and the builder. Requests are built from the DOC's formula
// (specMac below), never from the plugin's code. Real files in a scratch dir; faults injected
// through the io layer; virtual clock and timers. No dependencies:
//   node --test tests/plugin/ai-radio.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { withEnv, flush, stateFile, PLAN, songs, queuedAs, hexN, uuid, T0, UID, GID } from "./ai-harness.mjs";

const require = createRequire(import.meta.url);
const { songKey, AiRadio, localGet } = require("../../plugin/ai-radio.js");

// ── §3.2 T-R1..T-R6, LAN re-check ─────────────────────────────────────────────

test("T-R1: no auth -> unauthorized, and no state read (spy)", withEnv(async (env) => {
  const ai = env.start();
  let reads = 0;
  let st = ai.state;
  Object.defineProperty(ai, "state", { get() { reads++; return st; }, set(x) { st = x; }, configurable: true });
  const opens = env.stateOpens;
  for (const data of [{ op: "status" }, { op: "status", owner: env.owner }, { auth: null, owner: env.owner, op: "status" }]) {
    const r = await env.call(data);
    assert.equal(r.err, "unauthorized");
  }
  assert.equal(reads, 0, "AI state was read before the MAC passed");
  assert.equal(env.stateOpens, opens, "state file opened");
}));

test("T-R2: a MAC of the right length under the wrong key, or over a different op -> unauthorized (constant-time compare)", withEnv(async (env) => {
  env.start();
  assert.equal((await env.send("status", {}, { key: hexN(32) })).err, "unauthorized");
  const good = env.req("status");
  const other = env.req("clearHistory", { expect: { epoch: hexN(16), historyGen: 0 } });
  // the MAC of one op on the body of another
  assert.equal((await env.call({ ...other, auth: { ...other.auth, nonce: good.auth.nonce, mac: good.auth.mac } })).err, "unauthorized");
  // a changed field after signing
  const b = env.req("status");
  assert.equal((await env.call({ ...b, extra: 1 })).err, "unauthorized");
  const spy = crypto.timingSafeEqual;
  let calls = 0;
  crypto.timingSafeEqual = (a, c) => { calls++; return spy(a, c); };
  try {
    await env.send("status", {}, { key: hexN(32) });
  } finally {
    crypto.timingSafeEqual = spy;
  }
  assert.ok(calls >= 2, "MAC compared with timingSafeEqual (both keys)");
}));

test("T-R3 / LAN re-check: data as a string (GET form) or null -> unauthorized; a LAN status without a MAC -> unauthorized", withEnv(async (env) => {
  env.start();
  for (const d of ["op=status", null, ["status"], 5]) assert.equal((await env.call(d)).err, "unauthorized");
  assert.equal((await env.call({ op: "status" })).err, "unauthorized");
  assert.equal((await env.call({ op: ["status"] })).err, "unauthorized"); // a query parsed into an object
}));

test("T-R4: serialised data > 2 KiB -> bad_request", withEnv(async (env) => {
  env.start();
  const g = (await env.status()).gens;
  const r = await env.send("build", env.buildFields(g, { pad: "x".repeat(2100) }));
  assert.equal(r.err, "bad_request");
}));

test("T-R5: valid MAC + unknown op key or unknown op -> bad_request; malformed owner -> refused (§22.1 owner check precedes)", withEnv(async (env) => {
  env.start();
  assert.equal((await env.send("status", { extra: true })).err, "bad_request");
  assert.equal((await env.send("radio", { on: false, expect: {} })).err, "bad_request");
  assert.equal((await env.send("status", {}, { owner: "not-a-uuid" })).err, "unauthorized");
}));

test("T-R6: token missing -> ai_not_ready; bad owner / group, not a link, malformed, expired -> ai_not_ready", withEnv(async (env) => {
  env.start();
  fs.rmSync(env.tokenFile);
  assert.equal((await env.send("status")).err, "ai_not_ready");
  env.writeToken();
  assert.ok((await env.send("status")).ok);
  for (const bad of [{ uid: 0 }, { gid: 0 }, { isLink: false }]) {
    env.tokenStat = { uid: UID, gid: GID, ...bad };
    assert.equal((await env.send("status")).err, "ai_not_ready", JSON.stringify(bad));
  }
  env.tokenStat = { uid: UID, gid: GID };
  fs.writeFileSync(env.tokenFile, "x".repeat(5000));
  assert.equal((await env.send("status")).err, "ai_not_ready");
  env.writeToken({ exp: Math.floor(env.t / 1000) - 1 });
  assert.equal((await env.send("status")).err, "ai_not_ready");
  env.writeToken({ key: "zz" });
  assert.equal((await env.send("status")).err, "ai_not_ready");
}));

test("the wrapper replaces the token between the plugin's two reads -> the text and the time are taken from one link", withEnv(async (env) => {
  env.start();
  await env.status();
  env.t += 840_000;
  const { lstat } = env.io;
  env.io.lstat = (p) => {
    env.io.lstat = lstat;
    const old = lstat(p);
    env.writeToken(); // the 840 s refresh lands right here
    return old;
  };
  assert.ok((await env.send("status")).ok, "a new record with the old link's time would shift the clock skew by 840 s");
  assert.equal(env.ai.skew, 0);
}));

test("a valid MAC + status -> the minimal status (gens, consent, current marker)", withEnv(async (env) => {
  env.start();
  const s = await env.status();
  assert.deepEqual(Object.keys(s).sort(), ["consent", "consentVersion", "enabled", "gens", "radio", "reason", "sources", "uncertain"]);
  assert.equal(s.enabled, false);
  assert.equal(s.consent, false);
  assert.equal(s.reason, "consent_required");
  assert.equal(s.uncertain, false);
  assert.match(s.gens.epoch, /^[0-9a-f]{32}$/);
  for (const k of ["consentGen", "historyGen", "radioGen", "stationsGen", "jobSeq"]) assert.equal(s.gens[k], 0);
  assert.deepEqual(s.radio, { on: false }, "no track before consent");
  await env.consent();
  const cur = (await env.status()).radio.current;
  assert.equal(cur.position, 0);
  assert.equal(cur.marker, crypto.createHash("sha256").update(cur.salt + env.v.queue[0].uri).digest("hex").slice(0, 12));
  assert.deepEqual(cur.seed, { service: "mpd", title: "Now Playing", artist: "Current Artist", album: "Current Album" });
}));

// ── §22.1 freshness, keys, owner ─────────────────────────────────────────────

test("§22.1: ts outside ±120 s of the server estimate (file mtime - aiIat) -> unauthorized; skew is taken from the file", withEnv(async (env) => {
  // device clock 300 s behind the Worker: the token's aiIat is 300 s ahead of its mtime
  env.workerSkew = 300;
  env.writeToken();
  env.start();
  assert.ok((await env.send("status")).ok, "fresh by the Worker clock");
  assert.equal((await env.send("status", {}, { ts: env.workerNow() - 121 })).err, "unauthorized");
  assert.equal((await env.send("status", {}, { ts: env.workerNow() + 121 })).err, "unauthorized");
  assert.ok((await env.send("status", {}, { ts: env.workerNow() - 119 })).ok);
}));

test("route keys: tomorrow's key accepted; the previous file's keys for 10 min only with the same pairing; a 2-day-old key refused", withEnv(async (env) => {
  env.start();
  assert.ok((await env.send("status", {}, { key: env.keyNext })).ok, "tomorrow's key");
  const oldKey = env.key;
  const oldNext = env.keyNext;
  // midnight refresh: today <- tomorrow, new tomorrow
  env.key = oldNext;
  env.keyNext = hexN(32);
  env.t += 1000;
  env.writeToken();
  assert.ok((await env.send("status", {}, { key: oldKey })).ok, "previous file's key inside 10 min");
  env.t += 601 * 1000;
  env.mono += 601 * 1000;
  assert.equal((await env.send("status", {}, { key: oldKey })).err, "unauthorized", "previous key after 10 min (same file)");
  // a re-pair: the old pairing's keys never carry over
  const k2 = env.key;
  env.deviceId = uuid();
  env.key = hexN(32);
  env.keyNext = hexN(32);
  env.writeToken();
  assert.equal((await env.send("status", {}, { key: k2 })).err, "unauthorized", "old-pairing key after a re-pair");
  assert.ok((await env.send("status")).ok);
}));

test("a request owner that differs from the token file -> refused, no wipe; a token-file identity change wipes (new epoch, consent gone, job cancelled)", withEnv(async (env) => {
  env.start();
  await env.consent();
  const before = await env.status();
  assert.equal((await env.send("status", {}, { owner: uuid() })).err, "unauthorized");
  const after = await env.status();
  assert.deepEqual(after.gens, before.gens, "no wipe on a request owner mismatch");
  assert.equal(after.consent, true);
  // a running job, then a re-pair in the token file
  let release;
  env.stepScript.plan = () => new Promise((r) => { release = r; });
  const b = await env.build();
  assert.ok(b.ok);
  await flush();
  env.deviceId = uuid();
  env.owner = uuid();
  env.pairEpoch += 10;
  env.writeToken();
  const s = await env.status();
  assert.notEqual(s.gens.epoch, before.gens.epoch, "new epoch");
  assert.equal(s.consent, false);
  assert.equal(s.job.phase, "cancelled");
  assert.equal(s.job.error, "auth");
  release({ status: 200, body: PLAN });
  await flush();
  assert.equal(env.v.searches.length, 0, "no search after the wipe");
  assert.equal(JSON.parse(stateFile(env)).identity.deviceId, env.deviceId);
}));

test("the 60 s token poll detects a re-pair without any request", withEnv(async (env) => {
  env.start();
  await env.consent();
  const e0 = (await env.status()).gens.epoch;
  env.deviceId = uuid();
  env.writeToken();
  await env.advance(60000);
  const st = JSON.parse(stateFile(env));
  assert.notEqual(st.gens.epoch, e0);
  assert.equal(st.consent, null);
  assert.equal(st.identity.deviceId, env.deviceId);
}));

test("refusals are counted: more than 20 in a minute logs ai-route-refusals once per hour, with no lockout", withEnv(async (env) => {
  env.start();
  for (let i = 0; i < 30; i++) await env.call({ op: "status" });
  assert.equal(env.logs.filter((l) => l.includes("ai-route-refusals")).length, 1);
  assert.ok((await env.send("status")).ok, "the owner is not locked out");
}));

// ── nonce journal (§22.1; tests 43, 55-58, 63) ───────────────────────────────

test("55: two requests in the same second with different nonces both accepted; a replay refused; ts = horizon refused", withEnv(async (env) => {
  env.start();
  const a = env.req("status");
  const b = env.req("status", {}, { ts: a.auth.ts });
  assert.ok((await env.call(a)).ok);
  assert.ok((await env.call(b)).ok);
  assert.equal((await env.call(a)).err, "unauthorized");
  // set a horizon by compaction, then a request exactly at it
  env.t += 11 * 60 * 1000;
  env.writeToken();
  assert.ok((await env.send("status")).ok); // triggers compaction: horizon = maxTs - 600
  const h = Number(fs.readFileSync(env.journalPath, "utf8").split("\n")[0].slice(2));
  assert.ok(h > 0);
  env.t = (h + 60) * 1000; // still fresh for ts = h? move the clock so ts = h is within ±120 s
  env.writeToken();
  assert.equal((await env.send("status", {}, { ts: h })).err, "replay_horizon");
  assert.ok((await env.send("status", {}, { ts: h + 1 })).ok);
}));

test("43: a consent / clearHistory accepted, the plugin restarts with the same aged token file, replay within 120 s -> refused, no effect; token file removed + restored -> refused", withEnv(async (env) => {
  env.start();
  const g = (await env.status()).gens;
  const consent = env.req("consent", { version: 6, expect: { epoch: g.epoch, consentGen: 0 } });
  assert.ok((await env.call(consent)).ok);
  const clr = env.req("clearHistory", { expect: { epoch: g.epoch, historyGen: 0 } });
  assert.ok((await env.call(clr)).ok);
  const file = stateFile(env);
  env.t += 30000;
  env.start(); // restart, same aged token file
  assert.equal((await env.call(consent)).err, "unauthorized");
  assert.equal((await env.call(clr)).err, "unauthorized");
  const tok = fs.readFileSync(env.tokenFile);
  fs.rmSync(env.tokenFile);
  assert.equal((await env.send("status")).err, "ai_not_ready");
  fs.writeFileSync(env.tokenFile, tok);
  fs.utimesSync(env.tokenFile, T0 / 1000, T0 / 1000);
  assert.equal((await env.call(consent)).err, "unauthorized");
  assert.equal(stateFile(env), file, "no effect");
}));

test("56: the journal append alone fails -> logged, the filter is skipped, the request proceeds to the generation fence", withEnv(async (env) => {
  env.start();
  const g = (await env.status()).gens;
  env.faults.append = { n: 1, match: "ai-nonces" };
  const consent = env.req("consent", { version: 6, expect: { epoch: g.epoch, consentGen: 0 } });
  const r = await env.call(consent);
  assert.ok(r.ok, "applied");
  assert.ok(env.logs.some((l) => l.includes("ai-journal-append-failed")));
  assert.ok(!fs.readFileSync(env.journalPath, "utf8").includes(consent.auth.nonce), "nonce not journaled");
  env.start(); // the in-memory filter is gone too
  const rr = await env.call(consent);
  assert.equal(rr.err?.code, "stale_gen", "the replay meets the fence");
  assert.equal(rr.err.gens.consentGen, 1);
}));

test("57: compaction while requests arrive; a crash between temp write and rename leaves the old journal intact", withEnv(async (env) => {
  env.start();
  const accepted = [];
  for (let i = 0; i < 5; i++) {
    const d = env.req("status");
    assert.ok((await env.call(d)).ok);
    accepted.push(d.auth);
    env.t += 1000;
  }
  const before = fs.readFileSync(env.journalPath, "utf8");
  env.t += 10 * 60 * 1000;
  env.writeToken();
  env.faults.rename = { n: 1, match: "ai-nonces" };
  const d = env.req("status");
  assert.ok((await env.call(d)).ok);
  accepted.push(d.auth);
  const after = fs.readFileSync(env.journalPath, "utf8");
  assert.ok(after.startsWith(before), "old journal intact (append only)");
  assert.ok(!fs.readdirSync(env.dataDir).some((f) => f.includes(".tmp-")), "no temp file left");
  const h = Number(after.split("\n")[0].slice(2));
  for (const a of accepted) if (a.ts > h) assert.ok(after.includes(`${a.ts} ${a.nonce}`), "accepted nonce missing");
}));

test("58: an append that lands with a compaction is in the published journal; replaying it is refused, also after a restart", withEnv(async (env) => {
  env.start();
  for (let i = 0; i < 3; i++) { assert.ok((await env.send("status")).ok); env.t += 1000; }
  env.t += 10 * 60 * 1000;
  env.writeToken();
  const d = env.req("status");
  assert.ok((await env.call(d)).ok);
  const j = fs.readFileSync(env.journalPath, "utf8");
  assert.ok(j.includes(`${d.auth.ts} ${d.auth.nonce}\n`));
  assert.ok(Number(j.split("\n")[0].slice(2)) > 0, "compacted (horizon raised)");
  assert.equal((await env.call(d)).err, "unauthorized");
  env.start();
  assert.equal((await env.call(d)).err, "unauthorized");
}));

test("63: the local clock jumps forward 1 h before a compaction -> horizon <= newest Worker-signed ts - 600; fresh requests not refused", withEnv(async (env) => {
  env.start();
  const d = env.req("status");
  assert.ok((await env.call(d)).ok);
  // the device clock jumps +1 h; the token file (and skew) stay from before; the Worker's clock didn't move
  env.t += 3600 * 1000;
  env.workerSkew = -3600;
  assert.ok((await env.send("status")).err, "refused: freshness recovers only with the next token file");
  // a compaction now, while the device's server-time estimate is 1 h ahead (old skew)
  env.ai._maybeCompact(true);
  const h = Number(fs.readFileSync(env.journalPath, "utf8").split("\n")[0].slice(2));
  assert.ok(h <= d.auth.ts - 600, `horizon ${h} jumped past maxTs - 600 = ${d.auth.ts - 600}`);
  env.writeToken(); // next refresh: mtime (device) - aiIat (server) = +3600
  const fresh = env.req("status");
  assert.ok((await env.call(fresh)).ok, "fresh request accepted");
  assert.ok(fresh.auth.ts > h);
}));

test("journal loss is not fail-closed: missing, empty, header-only, torn -> recreated and processing continues", withEnv(async (env) => {
  env.start();
  for (const content of [null, "", "H 0\n", "H 0\n17661", "garbage\n1 2\n"]) {
    if (content === null) fs.rmSync(env.journalPath, { force: true });
    else fs.writeFileSync(env.journalPath, content);
    env.start();
    assert.ok((await env.send("status")).ok, JSON.stringify(content));
    assert.match(fs.readFileSync(env.journalPath, "utf8"), /^H \d+\n/);
  }
}));

// ── generation fences (§22.14; tests 59-62) ──────────────────────────────────

const LOSS = {
  missing: (env) => fs.rmSync(env.journalPath, { force: true }),
  empty: (env) => fs.writeFileSync(env.journalPath, ""),
  header: (env) => fs.writeFileSync(env.journalPath, "H 0\n"),
  torn: (env) => fs.writeFileSync(env.journalPath, `H 0\n${env.workerNow()} abc`),
};

async function acceptEveryOp(env) {
  // every P1 mutating op, accepted once; returns the signed requests
  const out = {};
  let g = (await env.status()).gens;
  out.consent = env.req("consent", { version: 6, expect: { epoch: g.epoch, consentGen: g.consentGen } });
  assert.ok((await env.call(out.consent)).ok);
  g = (await env.status()).gens;
  out.build = env.req("build", env.buildFields(g));
  const b = await env.call(out.build);
  assert.ok(b.ok);
  await flush();
  const s = await env.status();
  out.place = env.req("place", { jobId: s.job.id, jobToken: b.ok.job.token, choice: "append", stateToken: s.job.ready.stateToken });
  assert.ok((await env.call(out.place)).ok);
  g = (await env.status()).gens;
  out.clearHistory = env.req("clearHistory", { expect: { epoch: g.epoch, historyGen: g.historyGen } });
  assert.ok((await env.call(out.clearHistory)).ok);
  g = (await env.status()).gens;
  out.withdraw = env.req("consent", { withdraw: true, expect: { epoch: g.epoch, consentGen: g.consentGen, radioGen: g.radioGen } });
  assert.ok((await env.call(out.withdraw)).ok);
  await env.consent();
  g = (await env.status()).gens;
  out.withdrawClear = env.req("consent", { withdraw: true, clear: true, expect: { epoch: g.epoch, consentGen: g.consentGen, radioGen: g.radioGen, historyGen: g.historyGen } });
  assert.ok((await env.call(out.withdrawClear)).ok);
  return out;
}

for (const [variant, lose] of Object.entries(LOSS)) {
  test(`59 (${variant}): every mutating op accepted, the journal lost, replayed within 120 s -> refused by generation, no second effect`, withEnv(async (env) => {
    env.start();
    const reqs = await acceptEveryOp(env);
    const file = stateFile(env);
    const added = env.v.added.length;
    const steps = env.steps.length;
    env.t += 20000;
    lose(env);
    env.start(); // the in-memory filter dies with the process; the journal is recreated
    for (const [name, d] of Object.entries(reqs)) {
      const r = await env.call(d);
      if (name === "place") assert.equal(r.err, "job_not_found", name);
      else assert.equal(r.err?.code, "stale_gen", `${name}: ${JSON.stringify(r)}`);
    }
    await flush();
    assert.equal(stateFile(env), file, "no state change");
    assert.equal(env.v.added.length, added, "no second append");
    assert.equal(env.steps.length, steps, "no second model call");
    assert.match(fs.readFileSync(env.journalPath, "utf8"), /^H \d+\n/, "journal recreated");
    assert.ok((await env.send("status")).ok, "processing continues");
  }));
}

test("59 (in process): a replayed place on the same job after journal loss -> already_placed, appended once", withEnv(async (env) => {
  env.start();
  await env.consent();
  const { job, ready } = await env.ready();
  const place = env.req("place", { jobId: job.id, jobToken: job.token, choice: "append", stateToken: ready.stateToken });
  assert.ok((await env.call(place)).ok);
  fs.rmSync(env.journalPath);
  env.ai._loadJournal(); // the journal is lost while the process (and the job) live on
  assert.equal((await env.call(place)).err, "already_placed");
  assert.equal(env.v.added.length, 1);
}));

test("60: ops accepted; 10 min later the clock steps back 10 min and the journal is deleted; replays pass freshness and miss the journal -> refused by generation", withEnv(async (env) => {
  env.start();
  const reqs = await acceptEveryOp(env);
  const file = stateFile(env);
  env.t += 10 * 60 * 1000;
  env.writeToken();
  env.t -= 10 * 60 * 1000; // backward step: the replays' ts are "fresh" again
  fs.rmSync(env.journalPath);
  env.start();
  for (const [name, d] of Object.entries(reqs)) {
    const r = await env.call(d);
    if (name === "place") assert.equal(r.err, "job_not_found", name);
    else assert.equal(r.err?.code, "stale_gen", `${name}: ${JSON.stringify(r)}`);
  }
  assert.equal(stateFile(env), file);
}));

test("61: a legitimate retry with unchanged expect of an op lost before the plugin, or refused before publication -> applied once", withEnv(async (env) => {
  env.start();
  const g = (await env.status()).gens;
  // lost in transit: the first attempt never arrived; the client's retry is a new signed request, same expect
  env.req("consent", { version: 6, expect: { epoch: g.epoch, consentGen: 0 } });
  assert.ok((await env.send("consent", { version: 6, expect: { epoch: g.epoch, consentGen: 0 } })).ok);
  for (const step of ["write", "fdatasync", "rename"]) {
    const g2 = (await env.status()).gens;
    const fields = { expect: { epoch: g2.epoch, historyGen: g2.historyGen } };
    env.faults[step] = { n: 1, match: "ai-history" };
    assert.equal((await env.send("clearHistory", fields)).err, "ai_not_ready", step);
    assert.equal((await env.status()).gens.historyGen, g2.historyGen, `${step}: no effect`);
    const r = await env.send("clearHistory", fields);
    assert.ok(r.ok, `${step}: retry`);
    assert.equal(r.ok.gens.historyGen, g2.historyGen + 1, `${step}: applied once`);
    assert.equal((await env.send("clearHistory", fields)).err?.code, "stale_gen", `${step}: not twice`);
  }
}));

test("62: logical replacement (file lost, unreadable, identity change) draws a new epoch: gen-fenced replays -> stale_gen, live-job -> job_not_found, consent_required until re-accepted; 100 routine writes keep the epoch", withEnv(async (env) => {
  env.start();
  await env.consent();
  const e0 = (await env.status()).gens.epoch;
  for (let i = 0; i < 100; i++) {
    const g = (await env.status()).gens;
    assert.ok((await env.send("clearHistory", { expect: { epoch: g.epoch, historyGen: g.historyGen } })).ok);
  }
  assert.equal((await env.status()).gens.epoch, e0, "epoch unchanged across routine writes");
  const replacements = {
    lost: (env) => { fs.rmSync(env.statePath); env.start(); },
    unreadable: (env) => { fs.writeFileSync(env.statePath, "{not json"); env.start(); },
    identity: (env) => { env.pairEpoch += 1; env.writeToken(); },
  };
  for (const [name, replace] of Object.entries(replacements)) {
    await env.consent();
    const g = (await env.status()).gens;
    const { job, ready } = await env.ready();
    const clr = env.req("clearHistory", { expect: { epoch: g.epoch, historyGen: g.historyGen } });
    const cancel = env.req("cancel", { jobId: job.id, jobToken: job.token });
    const place = env.req("place", { jobId: job.id, jobToken: job.token, choice: "append", stateToken: ready.stateToken });
    const build = env.req("build", env.buildFields((await env.status()).gens));
    replace(env);
    const s = await env.status();
    assert.notEqual(s.gens.epoch, g.epoch, `${name}: new epoch`);
    // (after an identity change the old pairing's MAC no longer verifies: refused even earlier)
    const fenced = (r) => (name === "identity" ? r.err === "unauthorized" : r.err?.code === "stale_gen");
    const live = (r) => (name === "identity" ? r.err === "unauthorized" : r.err === "job_not_found");
    assert.ok(fenced(await env.call(clr)), name);
    assert.ok(fenced(await env.call(build)), name);
    assert.ok(live(await env.call(cancel)), name);
    assert.ok(live(await env.call(place)), name);
    assert.equal(s.consent, false, `${name}: consent gone`);
    const b = await env.build();
    assert.equal(b.err, "consent_required", name);
  }
}));

// ── durability (§22.14; gates G2/G3: tests 65, 67, 69, 70) ────────────────────

for (const step of ["open", "write", "fdatasync", "rename"]) {
  test(`65/69 (${step}): the state write's ${step} fails for each mutating op -> ai_not_ready, no state change, no external effect; status answers; an unchanged retry succeeds once`, withEnv(async (env) => {
    env.start();
    await env.consent();
    const ops = {
      consent: (g) => ["consent", { version: 6, expect: { epoch: g.epoch, consentGen: g.consentGen } }],
      clearHistory: (g) => ["clearHistory", { expect: { epoch: g.epoch, historyGen: g.historyGen } }],
      build: (g) => ["build", env.buildFields(g)],
      withdraw: (g) => ["consent", { withdraw: true, clear: true, expect: { epoch: g.epoch, consentGen: g.consentGen, radioGen: g.radioGen, historyGen: g.historyGen } }],
    };
    for (const [name, mk] of Object.entries(ops)) {
      if (!(await env.status()).consent) await env.consent();
      const g = (await env.status()).gens;
      const file = stateFile(env);
      const steps = env.steps.length;
      const searches = env.v.searches.length;
      const [op, fields] = mk(g);
      env.faults[step] = { n: 1, match: "ai-history" };
      assert.equal((await env.send(op, fields)).err, "ai_not_ready", `${name}`);
      await flush();
      assert.equal(stateFile(env), file, `${name}: file unchanged`);
      const s = await env.status();
      assert.deepEqual(s.gens, g, `${name}: gens unchanged`);
      assert.equal(s.uncertain, false);
      assert.equal(env.steps.length, steps, `${name}: no model call`);
      assert.equal(env.v.searches.length, searches, `${name}: no search`);
      assert.ok(!fs.readdirSync(env.dataDir).some((f) => f.includes(".tmp-")), `${name}: temp removed`);
      const r = await env.send(op, fields);
      assert.ok(r.ok, `${name}: retry ${JSON.stringify(r.err)}`);
      assert.equal((await env.send(op, fields)).err?.code, "stale_gen", `${name}: exactly once`);
      await flush();
      const j = (await env.status()).job;
      if (j && j.token) await env.send("cancel", { jobId: j.id, jobToken: j.token });
    }
  }));
}

test("67 (G2): rename ok, directory fsync fails -> ai_uncertain; effects skipped; mutations blocked; status shows uncertain + advanced gens; recovery through a status read", withEnv(async (env) => {
  env.start();
  await env.consent();
  const g = (await env.status()).gens;
  const asked = env.v.browses.length;
  env.faults.fsyncDir = { n: 1e9, match: "data" };
  const r = await env.send("build", env.buildFields(g));
  assert.equal(r.err, "ai_uncertain");
  await flush();
  assert.equal(env.steps.length, 0, "the op's external effects are skipped (no model call)");
  assert.equal(env.v.searches.length + env.v.browses.length, asked, "no search or browse");
  const s = await env.status();
  assert.equal(s.uncertain, true);
  assert.equal(s.gens.jobSeq, g.jobSeq + 1, "published generation shown");
  assert.equal(s.job, undefined, "no job");
  assert.equal((await env.send("clearHistory", { expect: { epoch: s.gens.epoch, historyGen: s.gens.historyGen } })).err, "ai_uncertain");
  assert.equal((await env.send("consent", { version: 6, expect: { epoch: s.gens.epoch, consentGen: s.gens.consentGen } })).err, "ai_uncertain");
  env.faults.fsyncDir = { n: 0 };
  const s2 = await env.status(); // trigger 1: a status read retries the directory fsync
  assert.equal(s2.uncertain, false);
  assert.deepEqual(s2.gens, s.gens, "the published state stands");
  assert.equal(s2.job, undefined, "a build whose job never started shows no job");
  assert.ok((await env.send("clearHistory", { expect: { epoch: s2.gens.epoch, historyGen: s2.gens.historyGen } })).ok, "mutations allowed again");
}));

test("67 (G2): recovery through the 10-second timer alone, with no status traffic", withEnv(async (env) => {
  env.start();
  await env.consent();
  const g = (await env.status()).gens;
  env.faults.fsyncDir = { n: 2, match: "data" };
  assert.equal((await env.send("clearHistory", { expect: { epoch: g.epoch, historyGen: g.historyGen } })).err, "ai_uncertain");
  assert.equal(env.ai.uncertain, true);
  await env.advance(10000); // retry 1 fails (second injected fault)
  assert.equal(env.ai.uncertain, true);
  await env.advance(10000); // retry 2 succeeds
  assert.equal(env.ai.uncertain, false, "cleared by the timer");
  assert.ok(env.logs.some((l) => l.includes("ai-state-confirmed")));
  const s = await env.status();
  assert.equal(s.uncertain, false);
  assert.equal(s.gens.historyGen, g.historyGen + 1, "the change applied");
}));

test("67 (G2): a power cut while uncertain -> the restarted plugin reports whichever state survived", withEnv(async (env) => {
  env.start();
  await env.consent();
  const g = (await env.status()).gens;
  env.faults.fsyncDir = { n: 1e9, match: "data" };
  assert.equal((await env.send("clearHistory", { expect: { epoch: g.epoch, historyGen: g.historyGen } })).err, "ai_uncertain");
  // survived: the renamed file
  env.faults.fsyncDir = { n: 0 };
  env.start();
  let s = await env.status();
  assert.equal(s.uncertain, false);
  assert.equal(s.gens.historyGen, g.historyGen + 1);
  // lost: the old file came back
  const old = JSON.parse(stateFile(env));
  old.gens.historyGen = g.historyGen;
  fs.writeFileSync(env.statePath, JSON.stringify(old));
  env.start();
  s = await env.status();
  assert.equal(s.gens.historyGen, g.historyGen, "not applied: the UI offers a retry from gens");
  assert.ok((await env.send("clearHistory", { expect: { epoch: s.gens.epoch, historyGen: s.gens.historyGen } })).ok);
}));

test("70 (G3): post-rename fault on build in tab A; tab B's build while blocked; after recovery jobSeq advanced but neither job started; a retry from fresh status starts exactly one job", withEnv(async (env) => {
  env.start();
  await env.consent();
  const gA = (await env.status()).gens;
  const gB = (await env.status()).gens; // tab B read the same status
  env.faults.fsyncDir = { n: 1e9, match: "data" };
  assert.equal((await env.send("build", env.buildFields(gA))).err, "ai_uncertain", "tab A");
  assert.equal((await env.send("build", env.buildFields(gB))).err, "ai_uncertain", "tab B blocked");
  env.faults.fsyncDir = { n: 0 };
  await env.advance(10000);
  await flush();
  const s = await env.status();
  assert.equal(s.uncertain, false);
  assert.equal(s.gens.jobSeq, gA.jobSeq + 1, "jobSeq advanced once");
  assert.equal(s.job, undefined, "no job to poll");
  assert.equal(env.steps.length, 0, "neither job started");
  // tab B's stale expect is refused; an explicit retry from fresh status starts one job
  assert.equal((await env.send("build", env.buildFields(gB))).err?.code, "stale_gen");
  const r = await env.send("build", env.buildFields(s.gens));
  assert.ok(r.ok);
  await flush();
  assert.equal(env.steps.filter((x) => x.body.stage === "plan").length, 1, "exactly one job");
  assert.equal((await env.status()).job.id, r.ok.job.id);
}));

// ── live jobs (gate G1: tests 66, 68) ─────────────────────────────────────────

test("66 (G1): a cancel signed before its job existed (guessed id, any token), its journal entry lost, replayed after the job starts -> job_not_found; the job continues", withEnv(async (env) => {
  env.start();
  await env.consent();
  const g = (await env.status()).gens;
  const guessed = `${g.epoch}:${g.jobSeq + 1}`;
  const early = env.req("cancel", { jobId: guessed, jobToken: hexN(16) });
  assert.equal((await env.call(early)).err, "job_not_found");
  let release;
  env.stepScript.plan = () => new Promise((r) => { release = r; });
  const b = await env.build();
  await flush();
  assert.equal(b.ok.job.id, guessed);
  fs.rmSync(env.journalPath);
  env.ai._loadJournal(); // the entry is lost
  assert.equal((await env.call(early)).err, "job_not_found");
  release({ status: 200, body: PLAN });
  await flush();
  assert.equal((await env.status()).job.phase, "ready", "the job continued");
}));

test("66 (G1): a cancel replayed after the job finished -> job_not_found; place / cancel with a wrong token on a live Ready job -> job_not_found without consuming the decision", withEnv(async (env) => {
  env.start();
  await env.consent();
  const { job, ready } = await env.ready();
  const wrong = hexN(16);
  assert.equal((await env.send("place", { jobId: job.id, jobToken: wrong, choice: "append", stateToken: ready.stateToken })).err, "job_not_found");
  assert.equal((await env.send("cancel", { jobId: job.id, jobToken: wrong })).err, "job_not_found");
  assert.equal((await env.status()).job.phase, "ready", "still Ready");
  const cancel = env.req("cancel", { jobId: job.id, jobToken: job.token });
  const p = await env.send("place", { jobId: job.id, jobToken: job.token, choice: "append", stateToken: ready.stateToken });
  assert.ok(p.ok, "the correct place still works");
  assert.equal(p.ok.job.phase, "placed");
  assert.equal((await env.call(cancel)).err, "job_not_found", "cancel after the job finished");
}));

test("68 (G1): build -> Ready {count, stateToken, rev}; playnow without expect.rev -> bad_request and the job stays Ready; append without expect twice -> appended exactly once, then already_placed", withEnv(async (env) => {
  env.start();
  await env.consent();
  const { job, ready } = await env.ready();
  assert.ok(Number.isSafeInteger(ready.count) && ready.count === 10, `count ${ready.count}`);
  assert.match(ready.stateToken, /^[0-9a-f]{16}$/);
  assert.ok(Number.isSafeInteger(ready.rev) && ready.rev >= 0);
  const pn = await env.send("place", { jobId: job.id, jobToken: job.token, choice: "playnow", stateToken: ready.stateToken });
  assert.equal(pn.err, "bad_request");
  assert.equal((await env.status()).job.phase, "ready", "still Ready");
  const fields = { jobId: job.id, jobToken: job.token, choice: "append", stateToken: ready.stateToken };
  // a duplicate submission while the first is still in Volumio's hands, and one after
  let done;
  env.v.addHold = new Promise((r) => { done = r; });
  const first = env.send("place", fields);
  const dupP = env.send("place", fields);
  await flush();
  done();
  const [r1, dup] = await Promise.all([first, dupP]);
  assert.equal(dup.err, "already_placed");
  assert.ok(r1.ok);
  assert.equal(r1.ok.job.added, 10);
  env.v.addHold = null;
  assert.equal((await env.send("place", fields)).err, "already_placed");
  assert.equal(env.v.added.length, 1, "appended exactly once");
  assert.equal(env.v.added[0].length, 10);
  assert.equal(env.v.replaced.length, 0, "Play now never called");
  const s = await env.status();
  assert.equal(s.job.phase, "placed");
  assert.equal(s.job.token, undefined, "token only while live");
}));

test("Play now is not offered until B-2/B-16: a playnow with expect -> bad_request, the job stays Ready", withEnv(async (env) => {
  env.start();
  await env.consent();
  const { job, ready } = await env.ready();
  const g = (await env.status()).gens;
  const r = await env.send("place", { jobId: job.id, jobToken: job.token, choice: "playnow", stateToken: ready.stateToken, expect: { epoch: g.epoch, rev: ready.rev } });
  assert.equal(r.err, "bad_request");
  assert.equal((await env.status()).job.phase, "ready");
  assert.equal(env.v.replaced.length, 0);
}));

test("44 (Play now path, enabled for the test): an identical snapshot restored by native edits, or a pending transition -> state_changed; a clean one replaces once", withEnv(async (env) => {
  let pending = false;
  env.volumio.transitionPending = () => pending;
  env.start({ playNow: true });
  await env.consent();
  let { job, ready } = await env.ready();
  const g = (await env.status()).gens;
  // G1 with Play now enabled: no expect.rev -> bad_request on the still-Ready job
  assert.equal((await env.send("place", { jobId: job.id, jobToken: job.token, choice: "playnow", stateToken: ready.stateToken })).err, "bad_request");
  assert.equal((await env.status()).job.phase, "ready");
  // native edit and undo: the same snapshot, but the revision moved
  const saved = env.v.queue.slice();
  env.v.queue.push({ uri: "music-library/x.flac", service: "mpd", title: "x", artist: "y" });
  await env.status();
  env.v.queue = saved;
  let r = await env.send("place", { jobId: job.id, jobToken: job.token, choice: "playnow", stateToken: ready.stateToken, expect: { epoch: g.epoch, rev: ready.rev } });
  assert.equal(r.err, "state_changed");
  ready = (await env.status()).job.ready;
  pending = true;
  r = await env.send("place", { jobId: job.id, jobToken: job.token, choice: "playnow", stateToken: ready.stateToken, expect: { epoch: g.epoch, rev: ready.rev } });
  assert.equal(r.err, "state_changed");
  pending = false;
  ready = (await env.status()).job.ready;
  r = await env.send("place", { jobId: job.id, jobToken: job.token, choice: "playnow", stateToken: ready.stateToken, expect: { epoch: g.epoch, rev: ready.rev } });
  assert.ok(r.ok, JSON.stringify(r.err));
  assert.equal(env.v.replaced.length, 1);
  assert.equal(env.v.replaced[0].index, 0);
  assert.equal(env.v.replaced[0].list.length, 10);
}));

test("Ready token mismatch -> state_changed; the card refreshes with a new token and the decision is not consumed", withEnv(async (env) => {
  env.start();
  await env.consent();
  const { job, ready } = await env.ready();
  env.v.queue.push({ uri: "tidal://song/1", service: "tidal", title: "Other", artist: "Else" });
  const r = await env.send("place", { jobId: job.id, jobToken: job.token, choice: "append", stateToken: ready.stateToken });
  assert.equal(r.err, "state_changed");
  const s = await env.status();
  assert.equal(s.job.phase, "ready");
  assert.notEqual(s.job.ready.stateToken, ready.stateToken);
  assert.equal(env.v.added.length, 0);
  assert.ok((await env.send("place", { jobId: job.id, jobToken: job.token, choice: "append", stateToken: s.job.ready.stateToken })).ok);
  assert.equal(env.v.added.length, 1);
}));

test("discard consumes the decision; a Ready job expires after 10 minutes", withEnv(async (env) => {
  env.start();
  await env.consent();
  let { job, ready } = await env.ready();
  assert.ok((await env.send("place", { jobId: job.id, jobToken: job.token, choice: "discard", stateToken: ready.stateToken })).ok);
  assert.equal((await env.send("place", { jobId: job.id, jobToken: job.token, choice: "append", stateToken: ready.stateToken })).err, "already_placed");
  ({ job, ready } = await env.ready());
  await env.advance(10 * 60 * 1000);
  assert.equal((await env.status()).job.phase, "expired");
  assert.equal((await env.send("place", { jobId: job.id, jobToken: job.token, choice: "append", stateToken: ready.stateToken })).err, "job_not_found");
  assert.equal(env.v.added.length, 0);
}));

test("a second build while one runs -> busy; a running job is cancelled with its token", withEnv(async (env) => {
  env.start();
  await env.consent();
  let release;
  env.stepScript.plan = () => new Promise((r) => { release = r; });
  const b = await env.build();
  assert.equal((await env.build()).err, "busy");
  assert.ok((await env.send("cancel", { jobId: b.ok.job.id, jobToken: b.ok.job.token })).ok);
  release({ status: 200, body: PLAN });
  await flush();
  assert.equal(env.v.searches.length, 0, "no search after cancel");
  assert.equal((await env.status()).job.phase, "cancelled");
}));

// ── builder (§5, §20, §22.2) ──────────────────────────────────────────────────

test("builder: plan request carries prompt and services only; pick carries ids-only candidates without URIs; bearer is the token file's aiToken", withEnv(async (env) => {
  env.start();
  await env.consent();
  await env.ready();
  const [plan, pick] = env.steps;
  assert.deepEqual(Object.keys(plan.body).sort(), ["prompt", "services", "stage"]);
  assert.equal(plan.body.stage, "plan");
  assert.deepEqual(plan.body.services, ["mpd", "qobuz", "tidal"]);
  assert.equal(plan.bearer, fs.readFileSync(env.tokenFile, "utf8").split(" ")[1]);
  assert.equal(pick.body.stage, "pick");
  assert.equal(pick.body.count, 10);
  assert.ok(pick.body.candidates.length >= 10 && pick.body.candidates.length <= 200);
  const text = JSON.stringify(pick.body);
  assert.ok(!text.includes("music-library") && !text.includes("://"), "no URI, path or link leaves the device");
  pick.body.candidates.forEach((c, i) => {
    assert.equal(c.id, `c${i + 1}`);
    for (const k of Object.keys(c)) assert.ok(["id", "t", "a", "al", "y", "d", "v"].includes(k), k);
    assert.ok(["mpd", "qobuz", "tidal"].includes(c.v));
  });
  // searches come only from the plan's queries; picks never reach a search
  assert.deepEqual([...env.v.searches].sort(), PLAN.queries.map((q) => q.q).sort());
}));

test("builder: allowlists — only songs with an allowlisted service + URI shape survive; '..' segments, webradio, foreign schemes dropped; album expansion from an allowlisted album URI", withEnv(async (env) => {
  env.start();
  await env.consent();
  const bad = [
    { type: "song", service: "mpd", title: "a", artist: "b", uri: "music-library/../etc/passwd" },
    { type: "song", service: "webradio", title: "r", artist: "r", uri: "http://opml.radiotime.com/x" },
    { type: "song", service: "qobuz", title: "q", artist: "q", uri: "qobuz://song/12x" },
    { type: "song", service: "tidal", title: "t", artist: "t", uri: "https://evil/tidal://song/1" },
    { type: "song", service: "spop", title: "s", artist: "s", uri: "spotify:track:1" },
  ];
  const good = songs("jazz one", 3).navigation.lists[0].items;
  env.v.results["jazz one"] = { navigation: { lists: [{ items: [...bad, ...good, { type: "folder", service: "qobuz", uri: "qobuz://album/abc123", title: "Alb" }] }] } };
  env.v.results["browse:qobuz://album/abc123"] = { navigation: { lists: [{ items: songs("album track", 20, "qobuz").navigation.lists[0].items }] } };
  await env.ready();
  const cands = env.steps[1].body.candidates;
  const titles = cands.map((c) => c.t);
  for (const b of bad) assert.ok(!titles.includes(b.title), b.uri);
  assert.ok(env.v.browses.includes("qobuz://album/abc123"));
  assert.equal(titles.filter((t) => t.startsWith("album track")).length, 15, "album expansion keeps <= 15 songs");
}));

test("want: the plan's want goes back with the pick step, checked and clipped; a server without it gets none", withEnv(async (env) => {
  env.start();
  await env.consent();
  const long = "x".repeat(70);
  const cases = [
    [undefined, undefined],
    [null, undefined],
    ["Queen", undefined],
    [[], undefined],
    [{ artists: ["Kendrick Lamar"], versions: false }, { artists: ["Kendrick Lamar"], versions: false }],
    [{ artists: [" Björk ", "", 7, null, long, "a\u0007b", "\ud800"], versions: "yes" }, { artists: ["Björk", "x".repeat(60), "ab"], versions: false }],
    [{ artists: "Queen", versions: true }, { artists: [], versions: true }],
    [{ artists: ["1", "2", "3", "4", "5", "6"], versions: true, extra: 1 }, { artists: ["1", "2", "3", "4", "5"], versions: true }],
    [{}, { artists: [], versions: false }],
    // like only when the server returned it: one from before it refuses it
    [{ artists: [], versions: false, like: [] }, { artists: [], versions: false, like: [] }],
    [{ artists: [], versions: false, like: ["Queen"] }, { artists: [], versions: false, like: ["Queen"] }],
    [{ artists: ["ABBA"], versions: false, like: [" Björk ", "", 7, null, long, "\ud800", "1", "2", "3", "4"] }, { artists: ["ABBA"], versions: false, like: ["Björk", "x".repeat(60), "1", "2", "3"] }],
    [{ artists: [], versions: false, like: "Queen" }, { artists: [], versions: false }],
  ];
  for (const [want, sent] of cases) {
    env.steps.length = 0;
    env.stepScript.plan = { status: 200, body: want === undefined ? PLAN : { ...PLAN, want } };
    await env.ready();
    const [plan, pick] = env.steps;
    assert.ok(!("want" in plan.body));
    assert.deepEqual(pick.body.want, sent, JSON.stringify(want));
    assert.equal("want" in pick.body, sent !== undefined);
    assert.deepEqual(Object.keys(pick.body).filter((k) => k !== "want"), ["stage", "prompt", "count", "candidates"]);
  }
}));

test("compatibility: a server from before want.like gets the two keys it accepts, a newer one gets like back", withEnv(async (env) => {
  env.start();
  await env.consent();
  for (const [want, keys] of [
    [{ artists: ["Queen"], versions: false }, ["artists", "versions"]], // litgui-site e4dd9de: any other key is a 400
    [{ artists: [], versions: false, like: ["Queen"] }, ["artists", "like", "versions"]],
  ]) {
    env.stepScript.plan = { status: 200, body: { ...PLAN, want } };
    env.stepScript.pick = (body) => (JSON.stringify(Object.keys(body.want).sort()) === JSON.stringify(keys)
      ? { status: 200, body: { picks: body.candidates.slice(0, body.count).map((c) => c.id) } } : { status: 400, body: { error: "bad_request" } });
    await env.ready();
  }
}));

test("want.versions: versions of a song stay separate candidates and picks; one recording on two services is one; only the same recording in the queue is skipped", withEnv(async (env) => {
  env.start();
  await env.consent();
  const song = (service, n, title) => ({ type: "song", service, title, artist: "Queen", album: "A", uri: service === "mpd" ? `music-library/q/${n}.flac` : `${service}://song/${n}` });
  env.v.results["jazz four"] = { navigation: { lists: [] } }; // the picks are the first ones offered
  env.v.results["jazz one"] = { navigation: { lists: [{ items: [
    song("tidal", 1, "Radio Ga Ga"), song("tidal", 2, "Radio Ga Ga (Live at Wembley)"), song("qobuz", 3, "Radio Ga Ga - Live At Wembley"), song("tidal", 4, "Radio Ga Ga (Remastered 2011)"),
    song("tidal", 5, "Innuendo"), song("tidal", 6, "Innuendo (Live)"),
  ] }] } };
  env.v.queue.push({ uri: "qobuz://song/77", service: "qobuz", title: "Innuendo", artist: "Queen" });
  const queen = (rows) => rows.filter((c) => (c.a ?? c.artist) === "Queen").map((c) => c.t ?? c.title);
  for (const [want, offered] of [
    [undefined, ["Radio Ga Ga - Live At Wembley"]],
    [{ artists: ["Queen"], versions: false }, ["Radio Ga Ga - Live At Wembley"]],
    [{ artists: ["Queen"], versions: true }, ["Radio Ga Ga", "Radio Ga Ga - Live At Wembley", "Radio Ga Ga (Remastered 2011)", "Innuendo (Live)"]],
  ]) {
    env.steps.length = 0;
    env.stepScript.plan = { status: 200, body: { ...PLAN, ...(want ? { want } : {}) } };
    const { job } = await env.ready();
    assert.deepEqual(queen(env.steps[1].body.candidates), offered, JSON.stringify(want));
    assert.deepEqual(queen(env.ai.job.items), offered, "the picks keep what was offered");
    if (!want?.versions) continue;
    // Queued between Ready and placing: only that recording is dropped.
    env.v.queue.push({ uri: "qobuz://song/78", service: "qobuz", title: "Radio Ga Ga", artist: "Queen" });
    const place = async () => env.send("place", { jobId: job.id, jobToken: job.token, choice: "append", stateToken: (await env.status()).job.ready.stateToken });
    assert.equal((await place()).err, "state_changed");
    assert.ok((await place()).ok);
    assert.deepEqual(queen(env.v.added.at(-1)), offered.slice(1));
  }
}));

test("want.versions: one track (service + URI) under two titles is one candidate; a queued track is skipped under any title, at all three checks", withEnv(async (env) => {
  env.start();
  await env.consent();
  const song = (n, title) => ({ type: "song", service: "tidal", title, artist: "Queen", album: "A", uri: `tidal://song/${n}` });
  env.v.results["jazz one"] = { navigation: { lists: [{ items: [song(1, "Radio Ga Ga"), song(1, "Radio Ga Ga (Live)"), song(2, "Innuendo (Live)"), song(3, "Hammer To Fall (Live)"), song(4, "One Vision (Live)")] }] } };
  env.v.queue.push({ ...song(2, "Innuendo - Wembley"), type: undefined });
  const queen = (rows) => rows.filter((c) => (c.a ?? c.artist) === "Queen").map((c) => c.t ?? c.title);
  env.stepScript.plan = { status: 200, body: { ...PLAN, want: { artists: [], versions: true } } };
  // Queued while the model answers: dropped from the picks.
  env.stepScript.pick = (body) => {
    env.v.queue.push(song(3, "Hammer To Fall"));
    return { status: 200, body: { picks: body.candidates.slice(0, body.count).map((c) => c.id) } };
  };
  const { job } = await env.ready();
  assert.deepEqual(queen(env.steps[1].body.candidates), ["Radio Ga Ga", "Hammer To Fall (Live)", "One Vision (Live)"]);
  assert.deepEqual(queen(env.ai.job.items), ["Radio Ga Ga", "One Vision (Live)"]);
  // Queued before placing: dropped there.
  env.v.queue.push(song(4, "One Vision"));
  const place = async () => env.send("place", { jobId: job.id, jobToken: job.token, choice: "append", stateToken: (await env.status()).job.ready.stateToken });
  assert.equal((await place()).err, "state_changed");
  assert.ok((await place()).ok);
  assert.deepEqual(queen(env.v.added.at(-1)), ["Radio Ga Ga"]);
}));

test("without want.versions too, one track under two different titles is one candidate, and a queued track is skipped under any title, at all three checks", withEnv(async (env) => {
  env.start();
  await env.consent();
  const song = (n, title) => ({ type: "song", service: "tidal", title, artist: "Queen", album: "A", uri: `tidal://song/${n}` });
  env.v.results["jazz one"] = { navigation: { lists: [{ items: [song(1, "Radio Ga Ga"), song(1, "Radio Goo Goo"), song(2, "Innuendo"), song(3, "Hammer To Fall"), song(4, "One Vision"), song(5, "One Vision (Live)")] }] } };
  const queen = (rows) => rows.filter((c) => (c.a ?? c.artist) === "Queen").map((c) => c.t ?? c.title);
  const playing = env.v.queue.slice();
  for (const want of [undefined, { artists: [], versions: false }]) {
    env.steps.length = 0;
    env.v.queue = [...playing, song(2, "Other Title 2")];
    env.stepScript.plan = { status: 200, body: { ...PLAN, ...(want ? { want } : {}) } };
    env.stepScript.pick = (body) => {
      env.v.queue.push(song(3, "Other Title 3"));
      return { status: 200, body: { picks: body.candidates.slice(0, body.count).map((c) => c.id) } };
    };
    const { job } = await env.ready();
    assert.deepEqual(queen(env.steps[1].body.candidates), ["Radio Ga Ga", "Hammer To Fall", "One Vision"], "versions of a song are still one");
    assert.deepEqual(queen(env.ai.job.items), ["Radio Ga Ga", "One Vision"]);
    env.v.queue.push(song(4, "Other Title 4"));
    const place = async () => env.send("place", { jobId: job.id, jobToken: job.token, choice: "append", stateToken: (await env.status()).job.ready.stateToken });
    assert.equal((await place()).err, "state_changed");
    assert.ok((await place()).ok);
    assert.deepEqual(queen(env.v.added.at(-1)), ["Radio Ga Ga"]);
  }
}));

/** A pick body without what the model never sees: each song's service. */
const modelBytes = (body) => Buffer.byteLength(JSON.stringify({ ...body, candidates: body.candidates.map(({ v, ...c }) => c) }));

test("want counts toward the pick byte cap", withEnv(async (env) => {
  env.start();
  await env.consent();
  for (const q of PLAN.queries) {
    env.v.results[q.q] = { navigation: { lists: [{ items: Array.from({ length: 25 }, (_, i) => ({ type: "song", service: "mpd", title: `${q.q} ${i} ${"漢".repeat(60)}`.slice(0, 80), artist: `${q.q} ${i}`, album: "漢".repeat(60), uri: `music-library/${q.q}/${i}.flac` })) }] } };
  }
  const sizes = [];
  for (const want of [undefined, { artists: Array.from({ length: 5 }, (_, i) => i + "漢".repeat(59)), versions: true }]) {
    env.steps.length = 0;
    env.stepScript.plan = { status: 200, body: { ...PLAN, ...(want ? { want } : {}) } };
    await env.ready();
    const { body } = env.steps[1];
    assert.ok(modelBytes(body) <= 20480 - 1024);
    assert.ok(Buffer.byteLength(JSON.stringify(body)) < 24 * 1024, "the server takes it");
    sizes.push(body.candidates.length);
  }
  assert.ok(sizes[1] < sizes[0], sizes.join());
}));

// ── album years ───────────────────────────────────────────────────────────────

const answer = (...items) => ({ navigation: { lists: [{ items }] } });
let track = 0;
const songOf = (service, artist, album, more = {}) => {
  const n = ++track;
  return { type: "song", service, title: `Track ${n}`, artist, album, uri: service === "mpd" ? `music-library/NAS/${n}.flac` : `${service}://song/${n}`, duration: 200, ...more };
};
const albumOf = (service, artist, title, year) => ({ type: "folder-with-favourites", service, title, artist, year, uri: service === "mpd" ? `albums://${artist}/${title}` : `${service}://album/${++track}` });
/** The years the pick step got, for these songs: {title: y | undefined}. */
async function yearsFor(env, results) {
  env.steps.length = 0;
  env.v.browses.length = 0;
  env.v.searches.length = 0;
  Object.assign(env.v.results, results);
  await env.ready();
  return Object.fromEntries(env.steps[1].body.candidates.map((c) => [c.t, c.y]));
}

test("years: a song gets its album's year from the search answer, matched on service, artist and album; its own year wins; no extra read", withEnv(async (env) => {
  env.start();
  await env.consent();
  const s = {
    queen: songOf("qobuz", "Queen", "Greatest Hits"), abba: songOf("qobuz", "ABBA", "Greatest Hits"), other: songOf("qobuz", "Blur", "Greatest Hits"),
    guest: songOf("qobuz", "The Queen feat. David Bowie", "GREATEST HITS"), own: songOf("qobuz", "Queen", "Greatest Hits", { year: 1975 }),
    tidal: songOf("tidal", "Queen", "Greatest Hits"), local: songOf("mpd", "Queen", "Greatest Hits"),
    live: songOf("qobuz", "Queen", "Greatest Hits (Live)"), untagged: songOf("qobuz", "Queen", ""),
    divide: songOf("qobuz", "Ed Sheeran", "÷"), times: songOf("qobuz", "Ed Sheeran", "×"),
    old: songOf("qobuz", "Muse", "Old"), bad: songOf("qobuz", "Muse", "Bad"),
  };
  const y = await yearsFor(env, { "jazz one": answer(...Object.values(s),
    albumOf("qobuz", "Queen", "Greatest Hits", 1981), albumOf("qobuz", "ABBA", "Greatest Hits", "1975-11-17"), albumOf("qobuz", "Queen", "", 1999),
    albumOf("qobuz", "Ed Sheeran", "÷", 2017), albumOf("qobuz", "Muse", "Old", 999), albumOf("qobuz", "Muse", "Bad", "soon"),
    { ...albumOf("qobuz", "Blur", "Greatest Hits", 2000), uri: "qobuz://playlist/5" }) });
  const got = Object.fromEntries(Object.entries(s).map(([k, it]) => [k, y[it.title]]));
  assert.deepEqual(got, { queen: 1981, abba: 1975, other: undefined, guest: 1981, own: 1975, tidal: undefined, local: undefined, live: undefined,
    untagged: undefined, divide: 2017, times: undefined, old: undefined, bad: undefined });
  assert.equal(env.v.searches.length, PLAN.queries.length);
  assert.equal(env.v.browses.length, 2, "the service list and the one album browsed anyway");
}));

test("years: from the info of the album browsed anyway; of two different years the earliest, in any order", withEnv(async (env) => {
  env.start();
  await env.consent();
  const inAlbum = songOf("tidal", "Portishead", "Dummy"), found = songOf("tidal", "Portishead", "Dummy"), twice = songOf("tidal", "Low", "Double"), again = songOf("tidal", "Low", "Other");
  const album = albumOf("tidal", "Portishead", "Dummy"), info = { service: "tidal", uri: album.uri, album: "Dummy", artist: "Portishead", year: 1994 };
  const y = await yearsFor(env, {
    "jazz one": answer(found, twice, again, album, albumOf("tidal", "Low", "Double", 1996), albumOf("tidal", "Low", "Double", 2016), albumOf("tidal", "Low", "Other", 2011), albumOf("tidal", "Low", "Other", 1999)),
    [`browse:${album.uri}`]: { navigation: { info, lists: answer(inAlbum).navigation.lists } },
  });
  assert.deepEqual([found, inAlbum, twice, again].map((it) => y[it.title]), [1994, 1994, 1996, 1999]);
  // The info disagrees with the search answer: still the earliest.
  env.v.results[`browse:${album.uri}`].navigation.info.year = "1993-08-22";
  const z = await yearsFor(env, { "jazz one": answer(found, { ...album, year: 2008 }) });
  assert.equal(z[found.title], 1993);
  // Local album items have no year; the info of the one that is browsed does.
  const local = songOf("mpd", "Miles Davis", "Kind Of Blue"), elsewhere = songOf("mpd", "Miles Davis", "Tutu"), mine = albumOf("mpd", "Miles Davis", "Kind Of Blue");
  const w = await yearsFor(env, { "jazz one": answer(local, elsewhere, mine), [`browse:${mine.uri}`]: { navigation: { info: { service: "mpd", album: "Kind Of Blue", artist: "Miles Davis", year: "1959-08-17" }, lists: [] } } });
  assert.deepEqual([w[local.title], w[elsewhere.title]], [1959, undefined]);
}));

test("years: the kept copy of a song gets the earliest year among its copies; its own year wins; a local song stays without one only when no copy has one", withEnv(async (env) => {
  env.start();
  await env.consent();
  const copies = (title, ...list) => list.map(([service, album, more]) => songOf(service, "Nirvana", album, { title, ...more }));
  const y = await yearsFor(env, { "jazz one": answer(
    ...copies("Local", ["mpd", "Mine"], ["qobuz", "Best Of"], ["tidal", "Nevermind"]),
    ...copies("Reversed", ["tidal", "Nevermind"], ["qobuz", "Best Of"], ["mpd", "Mine"]),
    ...copies("Streamed", ["qobuz", "Best Of"], ["tidal", "Nevermind"]), // the kept copy's album is a later collection
    ...copies("Own", ["mpd", "Mine", { year: 1993 }], ["tidal", "Nevermind"]),
    ...copies("Twin's own", ["mpd", "Mine"], ["qobuz", "Unknown", { year: 1989 }], ["tidal", "Nevermind"]),
    ...copies("None", ["mpd", "Mine"], ["qobuz", "Unknown"]),
    albumOf("qobuz", "Nirvana", "Best Of", 2002), albumOf("tidal", "Nirvana", "Nevermind", 1991)) });
  const seen = Object.fromEntries(["Local", "Reversed", "Streamed", "Own", "Twin's own", "None"].map((k) => [k, y[k]]));
  assert.deepEqual(seen, { Local: 1991, Reversed: 1991, Streamed: 1991, Own: 1993, "Twin's own": 1989, None: undefined });
}));

test("years: a track listed twice keeps the year only its later row leads to; a queued copy gives none", withEnv(async (env) => {
  env.start();
  await env.consent();
  const bare = songOf("tidal", "Nirvana", "", { title: "Breed" }), own = songOf("tidal", "Nirvana", "", { title: "Polly" }), queued = songOf("tidal", "Nirvana", "Nevermind", { title: "Lithium" });
  env.v.queue.push(queuedAs(queued));
  const y = await yearsFor(env, {
    "jazz one": answer(bare, own, queued, songOf("mpd", "Nirvana", "Mine", { title: "Lithium" })),
    "jazz two": answer({ ...bare, album: "Nevermind" }, { ...own, year: 1990 }, albumOf("tidal", "Nirvana", "Nevermind", 1991)),
  });
  assert.deepEqual([y.Breed, y.Polly, "Lithium" in y], [1991, 1990, false]);
}));

test("years: without want.versions too, live and other copies of a song don't share a year; other editions do", withEnv(async (env) => {
  env.start();
  await env.consent();
  const nirvana = (service, album, title) => songOf(service, "Nirvana", album, { title });
  const y = await yearsFor(env, { "jazz one": answer(
    nirvana("mpd", "Mine", "Lithium (Live at Reading)"), nirvana("tidal", "Nevermind", "Lithium"),
    nirvana("mpd", "Mine", "Polly - Live"), nirvana("qobuz", "Live at Reading", "Polly [Live]"), nirvana("tidal", "Nevermind", "Polly"),
    nirvana("mpd", "Mine", "Breed"), nirvana("qobuz", "Live at Reading", "Breed (Live)"),
    nirvana("mpd", "Mine", "Drain You (Remastered 2011)"), nirvana("tidal", "Nevermind", "Drain You"),
    nirvana("mpd", "Mine", "Live Forever"), nirvana("tidal", "Nevermind", "Live Forever"),
    albumOf("tidal", "Nirvana", "Nevermind", 1991), albumOf("qobuz", "Nirvana", "Live at Reading", 2009)) });
  assert.deepEqual(["Lithium (Live at Reading)", "Polly - Live", "Breed", "Drain You (Remastered 2011)", "Live Forever"].map((k) => y[k]), [undefined, 2009, undefined, 1991, 1991]);
}));

test("years: with want.versions a live version doesn't take the studio year, only that of its own recording's copies", withEnv(async (env) => {
  env.start();
  await env.consent();
  const items = [
    songOf("mpd", "Nirvana", "Mine", { title: "Polly (Live)" }), songOf("tidal", "Nirvana", "Nevermind", { title: "Polly" }),
    songOf("mpd", "Nirvana", "Mine", { title: "Lithium (Live)" }), songOf("qobuz", "Nirvana", "Live at Reading", { title: "Lithium - Live" }), songOf("tidal", "Nirvana", "Nevermind", { title: "Lithium" }),
    albumOf("tidal", "Nirvana", "Nevermind", 1991), albumOf("qobuz", "Nirvana", "Live at Reading", 2009),
  ];
  env.stepScript.plan = { status: 200, body: { ...PLAN, want: { artists: ["Nirvana"], versions: true } } };
  const y = await yearsFor(env, { "jazz one": answer(...items) });
  assert.deepEqual([y["Polly (Live)"], y.Polly, y["Lithium (Live)"], y.Lithium], [undefined, 1991, 2009, 1991]);
}));

test("years: they never cost a candidate, and the request stays within its cap", withEnv(async (env) => {
  env.start();
  await env.consent();
  const results = (year) => Object.fromEntries(PLAN.queries.map((q, k) => [q.q, answer(...Array.from({ length: 25 }, (_, i) =>
    ({ ...songOf("qobuz", `Artist ${k}`, "Album"), title: `${k} ${i} ${"漢".repeat(60)}`, uri: `qobuz://song/${k}${i}` })), albumOf("qobuz", `Artist ${k}`, "Album", year))]));
  const bytes = () => modelBytes(env.steps[1].body);
  const without = Object.keys(await yearsFor(env, results(undefined))), before = bytes();
  const years = await yearsFor(env, results(1994));
  assert.ok(without.length < 100, "the cap was reached");
  assert.deepEqual(Object.keys(years), without);
  const dated = Object.values(years).filter((y) => y === 1994).length;
  assert.equal(dated, Math.min(without.length, Math.floor((20480 - 1024 - before) / 9)));
  assert.ok(dated > 0 && bytes() <= 20480 - 1024, `${dated} ${bytes()}`);
}));

// ── artist queries ────────────────────────────────────────────────────────────

/** What the Build of a plan with these queries found: the candidates' artists, the albums opened, the searches. */
async function gathered(env, queries, results) {
  env.stepScript.plan = { status: 200, body: { title: "x", queries } };
  await yearsFor(env, results);
  return { artists: env.steps[1].body.candidates.map((c) => c.a), albums: env.v.browses.slice(1), searches: env.v.searches.length };
}
const by = (artist, n) => Array.from({ length: n }, () => songOf("qobuz", artist, "Album"));

test("artist queries: only that artist's songs, and only an album of theirs is opened; a genre query as before", withEnv(async (env) => {
  env.start();
  await env.consent();
  const wrong = albumOf("qobuz", "Lamb of God", "Ashes"), right = albumOf("qobuz", "Lamb", "Fear of Fours");
  const results = {
    Lamb: answer(wrong, right, ...by("Lamb of God", 28), ...by("Lamb", 5)), // theirs come after the 25 a query keeps
    [`browse:${wrong.uri}`]: answer(...by("Lamb of God", 3)), [`browse:${right.uri}`]: answer(...by("Lamb", 2), ...by("Various", 1)),
  };
  const a = await gathered(env, [{ q: "Lamb", kind: "artist" }], results);
  assert.deepEqual([a.artists, a.albums, a.searches], [Array(7).fill("Lamb"), [right.uri], 1]);
  const g = await gathered(env, [{ q: "Lamb", kind: "genre" }], results);
  assert.deepEqual([g.artists, g.albums], [Array(25).fill("Lamb of God"), [wrong.uri]]);
}));

test("artist queries: no album of someone else is opened when the search has 5 of the artist's songs", withEnv(async (env) => {
  env.start();
  await env.consent();
  const x = await gathered(env, [{ q: "Zed Bias", kind: "artist" }], { "Zed Bias": answer(albumOf("qobuz", "Various Artists", "UK Garage"), ...by("Zed", 5), ...by("Zed Bias", 5)) });
  assert.deepEqual([x.artists, x.albums], [Array(5).fill("Zed Bias"), []]);
}));

test("artist queries: with fewer than 5 different songs of the artist, everything is kept as for any query", withEnv(async (env) => {
  env.start();
  await env.consent();
  const other = albumOf("qobuz", "Various Artists", "UK Garage"), copy = { title: "Neighbourhood" };
  const songs = [...by("Zed Bias", 3), songOf("qobuz", "Zed Bias", "A", copy), songOf("tidal", "Zed Bias", "A", copy), ...by("Alice In Chains", 3)];
  const results = { "Zed Bias": answer(other, ...songs), [`browse:${other.uri}`]: answer(...by("Wookie", 2)) };
  const a = await gathered(env, [{ q: "Zed Bias", kind: "artist" }], results);
  assert.deepEqual(a, await gathered(env, [{ q: "Zed Bias", kind: "genre" }], results));
  assert.deepEqual([a.artists.length, a.albums], [9, [other.uri]]);
}));

test("artist queries: 25 different songs, whatever copies they have; the pick request keeps its own limits", withEnv(async (env) => {
  env.start();
  await env.consent();
  const twice = (artist, n) => Array.from({ length: n }, (_, i) => ["qobuz", "tidal"].map((s) => songOf(s, artist, "A", { title: `${artist} ${i}` }))).flat();
  const x = await gathered(env, [{ q: "Queen", kind: "artist" }], { Queen: answer(...twice("Queen", 30)) });
  assert.equal(x.artists.length, 25);
  const names = Array.from({ length: 10 }, (_, i) => `Artist ${i}`);
  const y = await gathered(env, names.map((q) => ({ q, kind: "artist" })), Object.fromEntries(names.map((q) => [q, answer(...twice(q, 30))])));
  assert.ok(y.artists.length <= 200 && Buffer.byteLength(JSON.stringify(env.steps[1].body)) <= 20480 - 1024);
  assert.deepEqual(names.map((a) => y.artists.filter((b) => b === a).length), Array(10).fill(20), "ten artists, in turn");
  const mixed = await gathered(env, [...names.slice(0, 4).map((q) => ({ q, kind: "artist" })), { q: "rock", kind: "genre" }], { ...Object.fromEntries(names.map((q) => [q, answer(...twice(q, 30))])), rock: answer(...by("Other", 25)) });
  assert.deepEqual([mixed.artists.length, mixed.artists.filter((a) => a === "Other").length], [125, 25]);
  const crowded = await gathered(env, [...names.slice(0, 8).map((q) => ({ q, kind: "artist" })), ...["rock", "pop"].map((q) => ({ q, kind: "genre" }))],
    { ...Object.fromEntries(names.map((q) => [q, answer(...twice(q, 30))])), rock: answer(...by("Rock", 25)), pop: answer(...by("Pop", 25)) });
  assert.deepEqual(["Rock", "Pop"].map((g) => crowded.artists.filter((a) => a === g).length), [25, 25], "the artists leave the other queries their songs");
  // with want.versions each recording is a song
  env.stepScript.plan = { status: 200, body: { title: "x", queries: [{ q: "Queen", kind: "artist" }], want: { artists: ["Queen"], versions: true } } };
  await yearsFor(env, { Queen: answer(...["Live", "Demo", "Remix", "Acoustic", "Live at Wembley"].map((v) => songOf("qobuz", "Queen", "A", { title: `Innuendo (${v})` })), ...by("ABBA", 3)) });
  assert.deepEqual(env.steps[1].body.candidates.map((c) => c.a), Array(5).fill("Queen"));
}));

test("artist queries: eight artists with long Cyrillic titles all fit the pick request, with their years", withEnv(async (env) => {
  env.start();
  await env.consent();
  const names = ["Кино", "Аквариум", "Алиса", "Сплин", "Мумий Тролль", "Наутилус Помпилиус", "Земфира", "Машина Времени"], album = "Лучшие песни разных лет";
  const results = Object.fromEntries(names.map((a, k) => [a, answer(...Array.from({ length: 30 }, (_, i) =>
    songOf("qobuz", a, album, { title: `${i} Последний герой нашего времени и его песни` })), albumOf("qobuz", a, album, 1985 + k))]));
  await gathered(env, names.map((q) => ({ q, kind: "artist" })), results);
  const rows = env.steps[1].body.candidates;
  assert.ok(names.every((a) => rows.filter((c) => c.a === a).length >= 12), rows.length);
  assert.deepEqual(rows.filter((c) => c.y !== 1985 + names.indexOf(c.a)), []);
}));

test("artist queries: the same Build again, its songs still queued: what the search left out comes back when fewer than 5 are left", withEnv(async (env) => {
  env.start();
  await env.consent();
  const results = { Queen: answer(...by("Queen", 9), ...by("ABBA", 12)) }, plan = [{ q: "Queen", kind: "artist" }];
  assert.deepEqual((await gathered(env, plan, results)).artists, Array(9).fill("Queen"));
  env.v.queue.push(...results.Queen.navigation.lists[0].items.slice(0, 4).map(queuedAs));
  assert.deepEqual((await gathered(env, plan, results)).artists, Array(5).fill("Queen"), "5 left: only theirs");
  env.v.queue.push(...results.Queen.navigation.lists[0].items.slice(4, 7).map(queuedAs));
  assert.deepEqual((await gathered(env, plan, results)).artists, [...Array(2).fill("Queen"), ...Array(12).fill("ABBA")], "2 left: theirs first");
  // more than 25 of theirs: the ones over the limit come back before anyone else's
  const many = { Queen: answer(...by("Queen", 31), ...by("ABBA", 3)) };
  env.v.queue.push(...many.Queen.navigation.lists[0].items.slice(0, 25).map(queuedAs));
  assert.deepEqual((await gathered(env, plan, many)).artists.slice(0, 6), Array(6).fill("Queen"));
}));

test("artist queries: with fewer than 5 of the artist's songs in the search, the first album is the one opened, as for any query", withEnv(async (env) => {
  env.start();
  await env.consent();
  const compilation = albumOf("qobuz", "Various Artists", "UK Garage"), theirs = albumOf("qobuz", "Zed Bias", "Gone");
  const results = (n) => ({ "Zed Bias": answer(compilation, theirs, ...by("Zed Bias", n)), [`browse:${compilation.uri}`]: answer(...by("Wookie", 4)), [`browse:${theirs.uri}`]: answer() });
  const x = await gathered(env, [{ q: "Zed Bias", kind: "artist" }], results(4));
  assert.deepEqual([x.artists, x.albums], [[...Array(4).fill("Zed Bias"), ...Array(4).fill("Wookie")], [compilation.uri]]);
  assert.deepEqual((await gathered(env, [{ q: "Zed Bias", kind: "artist" }], results(5))).albums, [theirs.uri]);
}));

test("artist queries: queued songs don't use up an artist's places", withEnv(async (env) => {
  env.start();
  await env.consent();
  const names = ["A one", "B two", "C three"], results = Object.fromEntries(names.map((a) => [a, answer(...by(a, 40))]));
  env.v.queue.push(...results["A one"].navigation.lists[0].items.slice(0, 30).map(queuedAs));
  const x = await gathered(env, names.map((q) => ({ q, kind: "artist" })), results);
  assert.deepEqual(names.map((a) => x.artists.filter((b) => b === a).length), [10, 25, 25]);
}));

test("artist queries: a huge answer is held to the pool's bounds", withEnv(async (env) => {
  env.start();
  await env.consent();
  const item = (artist, i, service = "qobuz") => ({ type: "song", service, title: `${artist} ${i}`, artist, album: `Album ${i}`, uri: `${service}://song/${artist.length}${i}` });
  const many = { navigation: { lists: Array.from({ length: 3000 }, (_, i) => ({ items: [item("Queen", i), item("Queen", i, "tidal"), item("Somebody", i)] })) } };
  let pool;
  const fill = env.ai.constructor.prototype._gatherQuery;
  env.ai._gatherQuery = function (job, p, ...more) { pool = p; return fill.call(this, job, p, ...more); };
  await gathered(env, ["Queen", "queen live", "queen best"].map((q) => ({ q, kind: "artist" })), { Queen: many, "queen live": many, "queen best": many });
  assert.ok([...pool.lists, ...pool.others].every((l) => l.length <= 25) && pool.songs.size <= 2 * 3 * 25 && pool.tracks.size <= 2 * pool.songs.size, `${pool.songs.size} ${pool.tracks.size}`);
}));

test("artist queries: a search with fewer than 5 songs of its artist keeps the others' too, also in a plan with enough songs", withEnv(async (env) => {
  env.start();
  await env.consent();
  const x = await gathered(env, ["坂本龍一", "Queen"].map((q) => ({ q, kind: "artist" })), { 坂本龍一: answer(...by("坂本龍一", 4), ...by("Ryuichi Sakamoto", 9)), Queen: answer(...by("Queen", 5), ...by("ABBA", 9)) });
  assert.deepEqual(["坂本龍一", "Ryuichi Sakamoto", "Queen", "ABBA"].map((a) => x.artists.filter((b) => b === a).length), [4, 9, 5, 0]);
}));

test("artist queries: one track listed under two titles is offered once, whatever copies the titles have", withEnv(async (env) => {
  env.start();
  await env.consent();
  const local = songOf("mpd", "Queen", "Mine", { title: "One" });
  await gathered(env, [{ q: "Queen", kind: "artist" }], { Queen: answer(local, songOf("tidal", "Queen", "A", { title: "Two" }), { ...local, title: "Two" }, ...by("Queen", 5)) });
  assert.deepEqual(env.steps[1].body.candidates.map((c) => c.t).slice(0, 2), ["One", "Two"]);
  const r = env.ai.job.items.map((c) => `${c.service} ${c.uri}`);
  assert.equal(new Set(r).size, r.length, r.join());
}));

test("artist queries: the copy kept for an artist credits them; the service counts among those that do", withEnv(async (env) => {
  env.start();
  await env.consent();
  const copy = (service, artist, i) => songOf(service, artist, "A", { title: `Song ${i}` }), five = (service, artist) => Array.from({ length: 5 }, (_, i) => copy(service, artist, i));
  const by = async (queries, results) => { await gathered(env, queries.map((q) => ({ q, kind: "artist" })), results); return env.steps[1].body.candidates.map((c) => c.a); };
  const guest = "Jay-Z feat. Beyoncé";
  assert.deepEqual(await by(["Beyonce"], { Beyonce: answer(...five("tidal", guest), ...five("mpd", "Jay-Z"), ...five("qobuz", guest)) }), Array(5).fill(guest));
  assert.deepEqual([...new Set(env.ai.job.items.map((c) => c.service))], ["qobuz"]);
  // Her copy takes the place of the one his search found first.
  assert.deepEqual(await by(["Jay-Z", "Beyonce"], { "Jay-Z": answer(...five("mpd", "Jay-Z")), Beyonce: answer(...five("tidal", guest)) }), Array(5).fill(guest));
}));

test("a title's search keeps its songs when eight artists' long ones fill the request", withEnv(async (env) => {
  env.start();
  await env.consent();
  const names = Array.from({ length: 8 }, (_, i) => `${i} ${"漢".repeat(50)}`), long = (a) => Array.from({ length: 25 }, (_, i) => songOf("qobuz", a, "漢".repeat(60), { title: `${i} ${"漢".repeat(70)}` }));
  const x = await gathered(env, [...names.map((q) => ({ q, kind: "artist" })), { q: "Hallelujah", kind: "track" }], { ...Object.fromEntries(names.map((a) => [a, answer(...long(a))])), Hallelujah: answer(...by("Singer", 9)) });
  assert.ok(x.artists.length < 9 * 9, "the byte cap was reached");
  assert.ok(x.artists.filter((a) => a === "Singer").length >= 3 && names.every((a) => x.artists.includes(a)), x.artists.join());
}));

test("artist queries: an artist the player writes in another script has songs in the request, whatever fills it", withEnv(async (env) => {
  env.start();
  await env.consent();
  const utada = { q: "Hikaru Utada", kind: "artist" }, hers = answer(...by("宇多田ヒカル", 9));
  const many = async (kind, n, artist, songs) => {
    const names = Array.from({ length: n }, (_, i) => artist(i));
    return gathered(env, [...names.map((q) => ({ q, kind })), utada], { ...Object.fromEntries(names.map((a) => [a, answer(...songs(a))])), "Hikaru Utada": hers });
  };
  const bytes = await many("artist", 8, (i) => `${i} ${"漢".repeat(50)}`, (a) => Array.from({ length: 25 }, (_, i) => songOf("qobuz", a, "漢".repeat(60), { title: `${i} ${"漢".repeat(70)}` })));
  const rows = await many("track", 9, (i) => `Title ${i}`, (a) => by(a, 25));
  assert.ok(bytes.artists.length < 88 && rows.artists.length === 200, `the caps were reached: ${bytes.artists.length} ${rows.artists.length}`);
  for (const x of [bytes, rows]) assert.ok(x.artists.filter((a) => a === "宇多田ヒカル").length >= 3, x.artists.join());
}));

test("a player read ends at its deadline though the answer keeps coming; the timer goes with the read", async () => {
  const http = require("node:http"), real = { get: http.get, set: globalThis.setTimeout, clear: globalThis.clearTimeout };
  let dropped;
  const timers = new Map(), server = http.createServer((req, res) => {
    if (req.url === "/503") { res.statusCode = 503; dropped = new Promise((ok) => res.on("close", () => ok("dropped"))); }
    res.write(" ");
    if (req.url === "/ok") res.end("{}");
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  try {
    http.get = (o, fn) => real.get({ ...o, port: server.address().port }, fn);
    globalThis.setTimeout = (fn, ms, ...a) => { const t = real.set(fn, ms, ...a); if (ms === 20000) timers.set(t, fn); return t; };
    globalThis.clearTimeout = (t) => { timers.delete(t); real.clear(t); };
    assert.deepEqual(await localGet("/ok"), {});
    assert.equal(timers.size, 0);
    await assert.rejects(localGet("/503"), /HTTP 503/);
    assert.equal(await Promise.race([dropped, new Promise((ok) => real.set(ok, 2000, "still read"))]), "dropped");
    const slow = localGet("/slow");
    await new Promise((ok) => real.set(ok, 100));
    [...timers.values()][0]();
    await assert.rejects(slow, /timeout/);
    assert.equal(timers.size, 0);
  } finally {
    http.get = real.get;
    globalThis.setTimeout = real.set;
    globalThis.clearTimeout = real.clear;
    server.closeAllConnections();
    server.close();
  }
});

// What the live plugin (888058b) and this one send for the same plan, answers, queue and failing albums.
// left out = the live candidates only a search with 5 or more songs of its artist found, by someone else: the filter's point.
test("against the live plugin: 5 candidates there are 5 here; none missing up to 3 x count but the ones left out; every artist with a song left has one", async (t) => {
  let live;
  try {
    live = execFileSync("git", ["-C", fileURLToPath(new URL("../..", import.meta.url)), "show", "888058b:plugin/ai-radio.js"], { encoding: "utf8", maxBuffer: 1 << 24, stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return t.skip("888058b is not in this clone");
  }
  const old = { exports: {} };
  new Function("module", "exports", "require", live)(old, old.exports, createRequire(import.meta.url));
  let seed = 7;
  const rnd = (n) => { // mulberry32
    let x = (seed = (seed + 0x6d2b79f5) | 0);
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return Math.floor((((x ^ (x >>> 14)) >>> 0) / 4294967296) * n);
  };
  const ARTISTS = ["Lamb", "Lamb of God", "Queen", "Queen Latifah", "Zed Bias", "Кино", "Tyler, The Creator"];
  const candidates = async (AiRadio, { queries, answers, albums, queue, want }) => {
    let body = null, pool = null;
    const opened = [];
    const ai = new AiRadio({ tunnelUid: 0, volumioGid: 0, volumio: { readState: () => ({ queue, position: 0, status: "stop", service: "" }), search: async (q) => answers[q],
      browse: async (uri) => { if (uri && !albums[uri]) throw new Error("down"); if (uri) opened.push(uri); return uri ? albums[uri] : {}; } },
    postStep: async (b) => (b.stage === "plan" ? { status: 200, body: { title: "x", queries, want } } : ((body = structuredClone(b)), { status: 503, body: {} })) });
    ai._gate = () => ({ token: "", iss: "" });
    const job = (ai.job = { id: "x", phase: "planning", prompt: "x", count: 10, seed: null, off: [], error: null });
    const gather = ai._gatherQuery;
    ai._gatherQuery = function (j, p, ...more) { pool = p; return gather.call(this, j, p, ...more); };
    await ai._runJob(job);
    return { rows: body?.candidates ?? [], pool, opened };
  };
  let builds = 0, rescued = 0;
  for (let round = 0; round < 1500; round++) {
    let n = 0;
    const songs = [], pick = (k) => Array.from({ length: rnd(k) }, () => {
      if (songs.length && rnd(4) === 0) return songs[rnd(songs.length)];
      const service = ["mpd", "qobuz", "tidal"][rnd(3)], id = ++n, it = { type: "song", service, title: `${"Песня ".repeat(rnd(12))}Song ${rnd(200)}`, artist: ARTISTS[rnd(ARTISTS.length)], album: `Album ${rnd(5)}`, uri: service === "mpd" ? `music-library/${id}.flac` : `${service}://song/${id}` };
      songs.push(it);
      return it;
    });
    const queries = ARTISTS.slice(0, rnd(2) ? 1 : ARTISTS.length).map((q) => ({ q, kind: rnd(5) ? "artist" : "genre" })), albums = {}, answers = {};
    for (const { q } of queries) {
      const found = Array.from({ length: rnd(3) }, () => { const a = albumOf("qobuz", rnd(2) ? q : "Various Artists", `Album ${rnd(5)}`, 1990 + rnd(9)); if (rnd(2)) albums[a.uri] = answer(...pick(12)); return a; });
      answers[q] = answer(...found, ...pick([4, 12, 150][rnd(3)]));
    }
    const share = rnd(10), queue = songs.filter(() => rnd(10) < share).map(queuedAs), at = { queries, answers, albums, queue, want: { artists: [], versions: rnd(4) === 0, like: [] } };
    const { rows: before } = await candidates(old.exports.AiRadio, at), { rows: now, pool, opened } = await candidates(AiRadio, at);
    // What each search and the albums opened here gave; a title is only ever one song.
    const id = (c) => `${c.a ?? c.artist}|${(c.t ?? c.title).trim()}`, kept = new Set();
    queries.forEach(({ q, kind }, i) => {
      const filtered = kind === "artist" && pool.lists[i].length >= 5;
      for (const it of answers[q].navigation.lists[0].items) if (it.type === "song" && (!filtered || it.artist === q)) kept.add(id(it));
    });
    const due = Math.min(30, before.filter((c) => kept.has(id(c))).length);
    assert.ok(now.length >= due, JSON.stringify({ round, due, before: before.length, now: now.length, opened }));
    const shown = JSON.stringify({ round, before: before.length, now: now.length });
    if (before.length >= 5) { builds++; assert.ok(now.length >= 5, shown); } else if (now.length >= 5) rescued++;
    if (now.length >= 5) for (const { q, kind } of queries) {
      const left = answers[q].navigation.lists[0].items.some((it) => it.type === "song" && it.artist === q && !queue.some((x) => x.artist === it.artist && x.title === it.title || x.uri === queuedAs(it).uri));
      if (kind === "artist" && left) assert.ok(now.some((c) => c.a === q), `${q} ${shown}`);
    }
  }
  assert.ok(builds > 700, `${builds} ${rescued}`);
});

test("artist queries: which credits are the artist's", withEnv(async (env) => {
  env.start();
  await env.consent();
  for (const [q, yes, no] of [
    ["DJ EZ", ["DJ EZ", "dj ez & MC Kie", "Wookie (feat. DJ EZ)", "DJ EZ x Wookie"], ["Rob Base & DJ EZ Rock", "EZ"]],
    ["Lamb", ["Lamb", "Wookie feat. Lamb", "Wookie, Lamb"], ["Lamb of God", "Annabel Lamb"]],
    ["Queen", ["Queen", "The Queen", "Queen + Adam Lambert", "Queen/David Bowie"], ["Queens of the Stone Age", "Queen Latifah"]],
    ["Florence and the Machine", ["Florence + The Machine", "Calvin Harris vs. Florence & The Machine"], ["Florence Welch", "Machine Head"]],
    ["AC/DC", ["AC/DC", "ACDC"], ["AC", "DC Talk"]],
    ["Tyler, The Creator", ["Tyler The Creator", "Kali Uchis & Tyler, The Creator"], ["Tyler", "The Creator"]],
    ["Tyler The Creator", ["Tyler, The Creator"], ["Bonnie Tyler"]],
    ["!!!", ["!!!"], ["Bang!", "???"]],
    ["Beyonce", ["Beyoncé", "JAY-Z & Beyoncé"], ["Beyond"]],
    ["Bill Evans", ["Bill Evans Trio", "Tony Bennett and Bill Evans"], ["Bill Evans Smith", "Gil Evans"]],
    ["The Jimi Hendrix Experience", ["Jimi Hendrix"], ["Jimi Goodwin"]],
    ["Earth, Wind & Fire", ["Earth, Wind and Fire", "Earth, Wind & Fire, The Emotions"], ["Fire"]],
    ["周杰倫", ["周杰倫", "周杰倫 (Jay Chou)"], ["Jay Chou"]],
  ]) {
    const x = await gathered(env, [{ q, kind: "artist" }], { [q]: answer(...[...no, ...yes].flatMap((a) => by(a, 5))) });
    assert.deepEqual(x.artists, yes.flatMap((a) => Array(5).fill(a)), q);
  }
}));

test("plan queries: Hindi and Thai (combining marks) are searched; one that starts with a mark, or is only marks, is not", withEnv(async (env) => {
  env.start();
  await env.consent();
  const good = ["हिंदी गाने", "เพลงไทยช้าๆ", "jazz one"];
  env.stepScript.plan = { status: 200, body: { title: "x", queries: [...good, "\u093f\u0902", "\u093fabc"].map((q) => ({ q, kind: "genre" })) } };
  await env.ready();
  assert.deepEqual([...env.v.searches].sort(), [...good].sort());
}));

test("§20.4 1 + D1: the local copy is kept over Tidal for the same song key; queued songs are excluded (D2)", withEnv(async (env) => {
  env.start();
  await env.consent();
  env.v.queue.push({ uri: "qobuz://song/77", service: "qobuz", title: "Blue in Green", artist: "Miles Davis" });
  env.v.results["jazz one"] = {
    navigation: {
      lists: [{
        items: [
          { type: "song", service: "tidal", title: "So What (feat. John Coltrane, Cannonball Adderley & Bill Evans)", artist: "Miles Davis", uri: "tidal://song/1" },
          { type: "song", service: "mpd", title: "So What", artist: "Miles Davis", uri: "music-library/NAS/kob/1.flac" },
          { type: "song", service: "tidal", title: "Blue in Green - Remastered 2009", artist: "Miles Davis", uri: "tidal://song/2" },
        ],
      }],
    },
  };
  await env.ready();
  const cands = env.steps[1].body.candidates;
  const sw = cands.filter((c) => c.a === "Miles Davis");
  assert.equal(sw.length, 1, "one candidate for So What, none for the queued Blue in Green");
  assert.equal(sw[0].t, "So What", "local kept");
}));

test("§20.4 15: the user queues the Tidal copy after the pick, before the commit -> state_changed, then the copy is dropped at D4", withEnv(async (env) => {
  env.start();
  await env.consent();
  const { job } = await env.ready();
  const first = env.ai.job.items[0];
  env.v.queue.push({ uri: "tidal://song/999", service: "tidal", title: `${first.title} (Remastered)`, artist: first.artist });
  const old = (await env.status()).job.ready.stateToken;
  assert.equal((await env.send("place", { jobId: job.id, jobToken: job.token, choice: "append", stateToken: old })).err, "state_changed");
  const s = await env.status();
  assert.equal((await env.send("place", { jobId: job.id, jobToken: job.token, choice: "append", stateToken: s.job.ready.stateToken })).ok?.job.added, 9);
  assert.ok(!env.v.added[0].some((x) => x.uri === first.uri), "the duplicate was dropped");
}));

test("§20.1 song key: cases 1-7 and 16", () => {
  assert.equal(songKey("Miles Davis", "So What"), songKey("Miles Davis", "So What (feat. John Coltrane, Cannonball Adderley & Bill Evans)"));
  assert.equal(songKey("The Beatles", "Here Comes the Sun - Remastered 2009"), songKey("The Beatles", "Here Comes the Sun"));
  assert.equal(songKey("OutKast", "Hey Ya!"), songKey("OutKast", "Hey Ya"));
  assert.equal(songKey("Beyoncé", "Halo"), songKey("Beyonce", "Halo"));
  assert.equal(songKey("The Beatles", "Help"), songKey("Beatles", "Help"));
  assert.equal(songKey("Simon & Garfunkel", "America"), songKey("Simon and Garfunkel", "America"));
  assert.match(songKey("Simon & Garfunkel", "America"), /^simon and garfunkel\|/, "not split on &");
  assert.notEqual(songKey("Jeff Buckley", "Hallelujah"), songKey("Leonard Cohen", "Hallelujah"));
  assert.equal(songKey("Oasis", "Wonderwall (Live at Knebworth)"), songKey("Oasis", "Wonderwall"));
  assert.equal(songKey("Blur", "Song 2 (Radio Edit)"), songKey("Blur", "Song 2"));
  assert.notEqual(songKey("X", "Part 1"), songKey("X", "Part 2"));
  assert.notEqual(songKey("Moby", "Porcelain (Richard Grey Remix)"), songKey("Moby", "Porcelain"));
  assert.equal(songKey("宇多田ヒカル", "東京"), songKey("宇多田ヒカル", "東京 (Remastered)"));
  assert.match(songKey("宇多田ヒカル", "東京"), /東京$/, "letters preserved");
});

test("not_enough_matches: fewer than 5 valid picks -> job failed, nothing padded; seed marker mismatch -> seed_changed before any call", withEnv(async (env) => {
  env.start();
  await env.consent();
  env.stepScript.pick = (body) => ({ status: 200, body: { picks: ["c1", "c2", "c999", "c1", "x"] } });
  await env.build();
  await flush();
  let s = await env.status();
  assert.equal(s.job.phase, "failed");
  assert.equal(s.job.error, "not_enough_matches");
  const steps = env.steps.length;
  const r = await env.build({ seed: { marker: "0123456789ab" } });
  assert.ok(r.ok);
  s = await env.status();
  assert.equal(s.job.error, "seed_changed");
  assert.equal(env.steps.length, steps, "no model call");
}));

test("seed: the marker of the playing track from status sends {title, artist, album} with the plan", withEnv(async (env) => {
  env.start();
  await env.consent();
  const s = await env.status();
  const r = await env.send("build", env.buildFields(s.gens, { seed: { marker: env.seedMarker(s) } }));
  assert.ok(r.ok);
  await flush();
  assert.deepEqual(env.steps[0].body.seed, { title: "Now Playing", artist: "Current Artist", album: "Current Album", service: "mpd" });
  assert.deepEqual(env.steps[1].body.seed, env.steps[0].body.seed);
}));

test("§22.2: withdrawal during gather -> no further search, no model call, no queue change", withEnv(async (env) => {
  env.start();
  await env.consent();
  let withdrew = false;
  env.v.onSearch = () => {
    if (withdrew) return;
    withdrew = true;
    const g = env.ai.state.gens;
    env.send("consent", { withdraw: true, expect: { epoch: g.epoch, consentGen: g.consentGen, radioGen: g.radioGen } });
  };
  await env.build();
  await flush();
  assert.ok(withdrew);
  // P4: the consent gate runs right before each dispatch, so searches 2-3 (queued with search 1)
  // never go out
  assert.equal(env.v.searches.length, 1, `searches after withdrawal: ${env.v.searches.length}`);
  assert.equal(env.steps.filter((x) => x.body.stage === "pick").length, 0, "no model call");
  assert.equal(env.v.added.length, 0);
  const s = await env.status();
  assert.equal(s.consent, false);
  assert.ok(["cancelled", "failed"].includes(s.job.phase));
}));

test("§22.2: withdrawal while awaiting the model -> the answer is discarded, nothing placed", withEnv(async (env) => {
  env.start();
  await env.consent();
  let release;
  env.stepScript.pick = () => new Promise((r) => { release = r; });
  const b = await env.build();
  await flush();
  const g = (await env.status()).gens;
  assert.ok((await env.send("consent", { withdraw: true, clear: true, expect: { epoch: g.epoch, consentGen: g.consentGen, radioGen: g.radioGen, historyGen: g.historyGen } })).ok);
  release({ status: 200, body: { picks: ["c1", "c2", "c3", "c4", "c5", "c6"] } });
  await flush();
  const s = await env.status();
  assert.equal(s.job.phase, "cancelled");
  assert.equal(s.job.error, "consent_withdrawn");
  assert.equal(s.gens.historyGen, g.historyGen + 1, "clear ran with the withdrawal");
  assert.equal((await env.send("place", { jobId: b.ok.job.id, jobToken: b.ok.job.token, choice: "append", stateToken: "0000000000000000" })).err, "job_not_found");
  assert.equal(env.v.added.length, 0);
}));

test("clearHistory cancels a running build (historyGen fence)", withEnv(async (env) => {
  env.start();
  await env.consent();
  let release;
  env.stepScript.plan = () => new Promise((r) => { release = r; });
  await env.build();
  const g = (await env.status()).gens;
  assert.ok((await env.send("clearHistory", { expect: { epoch: g.epoch, historyGen: g.historyGen } })).ok);
  release({ status: 200, body: PLAN });
  await flush();
  assert.equal(env.v.searches.length, 0);
  assert.equal((await env.status()).job.error, "cleared");
}));

test("consent and identity are checked before each search and step: a token file removed mid-build ends the job (auth)", withEnv(async (env) => {
  env.start();
  await env.consent();
  env.v.onSearch = () => { fs.rmSync(env.tokenFile, { force: true }); };
  await env.build();
  await flush();
  assert.equal(env.v.searches.length, 1, "P4: no search after the token file went");
  assert.equal(env.steps.filter((x) => x.body.stage === "pick").length, 0);
  env.writeToken();
  const s = await env.status();
  assert.equal(s.job.phase, "failed");
  assert.equal(s.job.error, "auth");
}));

test("AI Worker refusals map to job errors and the status reason (§8.4, §10)", withEnv(async (env) => {
  env.start();
  await env.consent();
  const cases = [
    [{ status: 402, body: { error: "payment_grace", code: "payment_grace" } }, "payment_grace", "payment_grace"],
    [{ status: 429, body: { error: "ai_daily_cap", resetAt: 1 } }, "ai_daily_cap", "payment_grace"],
    [{ status: 503, body: { error: "ai_disabled" } }, "unavailable", "unavailable"],
    [{ status: 502, body: { error: "ai_unavailable" } }, "ai_unavailable", "unavailable"],
    [{ status: 502, body: { error: "ai_unavailable", code: "plan_invalid" } }, "plan_invalid", "unavailable"],
    [{ status: 502, body: { error: "ai_unavailable", code: "some_new_code" } }, "ai_unavailable", "unavailable"],
    [{ status: 502, body: { error: "ai_unavailable", code: ["plan_invalid"] } }, "ai_unavailable", "unavailable"],
    [{ status: 502, body: null }, "ai_unavailable", "unavailable"],
    [{ status: 200, body: { nope: 1 } }, "ai_unavailable", "unavailable"],
  ];
  for (const [answer, error, reason] of cases) {
    env.stepScript.plan = answer;
    await env.build();
    await flush();
    const s = await env.status();
    assert.equal(s.job.error, error, JSON.stringify(answer));
    assert.equal(s.reason, reason);
  }
  delete env.stepScript.plan;
  env.stepScript.pick = { status: 502, body: { error: "ai_unavailable", code: "pick_invalid" } };
  await env.build();
  await flush();
  assert.equal((await env.status()).job.error, "pick_invalid", "U-6: the pick step's own code");
  delete env.stepScript.pick;
  await env.ready();
  assert.equal((await env.status()).reason, undefined, "a successful build clears the reason");
}));

test("logging: a sentinel in the prompt and in candidate fields never reaches a log line or a rejection", withEnv(async (env) => {
  env.start();
  await env.consent();
  const S = "SENTINELq7x";
  env.v.results["jazz one"] = songs(`jazz one ${S}`);
  const g = (await env.status()).gens;
  await env.send("build", env.buildFields(g, { prompt: `play ${S} please` }));
  await flush();
  env.stepScript.plan = { status: 200, body: { queries: [] } };
  await env.build();
  await flush();
  const r = await env.send("build", env.buildFields(g, { prompt: S }));
  assert.ok(!JSON.stringify(r).includes(S));
  assert.ok(!env.logs.join("\n").includes(S), env.logs.find((l) => l.includes(S)));
}));

test("state file: 0640, atomic (no temp left), holds identity + gens + consent only", withEnv(async (env) => {
  env.start();
  await env.consent();
  const st = JSON.parse(stateFile(env));
  assert.deepEqual(Object.keys(st).sort(), ["consent", "gens", "identity", "v"]);
  assert.deepEqual(st.identity, { deviceId: env.deviceId, owner: env.owner, pairEpoch: env.pairEpoch });
  assert.deepEqual(st.consent, { version: 6, owner: env.owner, deviceId: env.deviceId });
  assert.ok(!fs.readdirSync(env.dataDir).some((f) => f.includes(".tmp-")));
  if (process.platform !== "win32") assert.equal(fs.statSync(env.statePath).mode & 0o777, 0o640);
}));

// ── fix round 2 (T73-P1-R2: P1-P6, P8) ────────────────────────────────────────

test("R2-P1: an obsolete Ready confirmation never works again — the queue snapshot restored, the journal lost, the old signed place replayed -> refused; the card and its expiry are untouched", withEnv(async (env) => {
  env.start();
  await env.consent();
  const { job, ready } = await env.ready();
  const snapshot = env.v.queue.map((q) => ({ ...q }));
  env.v.queue.push({ uri: "tidal://song/42", service: "tidal", title: "Other", artist: "Else" });
  const first = env.req("place", { jobId: job.id, jobToken: job.token, choice: "append", stateToken: ready.stateToken });
  assert.equal((await env.call(first)).err, "state_changed", "the queue changed: the card refreshes");
  const card2 = (await env.status()).job.ready;
  assert.notEqual(card2.stateToken, ready.stateToken, "a new confirmation id");
  env.v.queue = snapshot; // the snapshot the first card was issued for
  fs.rmSync(env.journalPath);
  env.ai._loadJournal(); // the journal entry of the captured request is gone
  assert.equal((await env.call(first)).err, "state_changed", "the replayed old confirmation is refused");
  const again = await env.send("place", { jobId: job.id, jobToken: job.token, choice: "discard", stateToken: ready.stateToken });
  assert.equal(again.err, "state_changed", "an obsolete id is refused for every choice");
  const s = await env.status();
  assert.equal(s.job.phase, "ready");
  assert.equal(s.job.ready.stateToken, card2.stateToken, "the card was not refreshed by the obsolete id");
  assert.equal(env.v.added.length, 0, "nothing appended");
  // the expiry still counts from the first Ready (not extended by the refresh or the refusals)
  await env.advance(10 * 60 * 1000);
  assert.equal((await env.status()).job.phase, "expired");
  assert.equal((await env.send("place", { jobId: job.id, jobToken: job.token, choice: "append", stateToken: card2.stateToken })).err, "job_not_found");
}));

test("R2-P1: the current confirmation id places once; the Ready stateToken is random, not the state hash", withEnv(async (env) => {
  env.start();
  await env.consent();
  const a = await env.ready();
  const v = env.v;
  const hash = crypto.createHash("sha256").update(JSON.stringify([v.queue.map((q) => q.uri), v.position, v.status, v.queue[v.position].service])).digest("hex").slice(0, 16);
  assert.notEqual(a.ready.stateToken, hash, "the confirmation id is not the §3.2 state hash (a restored snapshot can't recreate it)");
  assert.match(a.ready.stateToken, /^[0-9a-f]{16}$/);
  assert.ok((await env.send("place", { jobId: a.job.id, jobToken: a.job.token, choice: "append", stateToken: a.ready.stateToken })).ok);
  assert.equal(env.v.added.length, 1);
}));

test("R2-P2: install window — a new api-base with the old token file -> ai_not_ready, nothing sent; the step goes to the token's checked issuer", withEnv(async (env) => {
  env.start();
  await env.consent();
  env.apiBase = "https://litgui.com"; // install.sh rewrote api-base; the wrapper hasn't refreshed the token yet
  assert.equal((await env.send("status")).err, "ai_not_ready");
  const g = env.ai.state.gens;
  assert.equal((await env.send("build", env.buildFields(g))).err, "ai_not_ready");
  await flush();
  assert.equal(env.steps.length, 0, "nothing sent");
  env.writeToken({ iss: "https://litgui.com" }); // the next token file from the new origin
  await env.consent().catch(() => {}); // (consent is per pairing; the same pairing keeps it)
  await env.ready();
  assert.ok(env.steps.length >= 2);
  for (const s of env.steps) assert.equal(s.origin, "https://litgui.com", "sent to the checked issuer");
}));

test("R2-P2: the api-base changes while a build waits for the model -> the job ends, no further call", withEnv(async (env) => {
  env.start();
  await env.consent();
  let release;
  env.stepScript.plan = () => new Promise((r) => { release = r; });
  await env.build();
  await flush();
  env.apiBase = "https://other.example";
  release({ status: 200, body: PLAN });
  await flush();
  assert.equal(env.v.searches.length, 0);
  assert.equal(env.steps.filter((s) => s.body.stage === "pick").length, 0);
  assert.equal(env.ai.job.phase, "failed");
}));

test("R2-P3: the seed marker is bound to the item it was issued for — same URI at another position, another source, or a volatile source -> seed_changed", withEnv(async (env) => {
  env.start();
  await env.consent();
  let s = await env.status();
  const m = env.seedMarker(s);
  const cur = { ...env.v.queue[0] };
  // the same track now plays at another queue position
  env.v.queue = [{ uri: "music-library/x.flac", service: "mpd", title: "X", artist: "Y" }, cur];
  env.v.position = 1;
  let r = await env.send("build", env.buildFields(s.gens, { seed: { marker: m } }));
  assert.equal(r.ok.job.error, "seed_changed", "other position");
  // same URI and position but another source
  env.v.queue = [{ ...cur, service: "upnp" }];
  env.v.position = 0;
  s = await env.status();
  const shownUpnp = env.seedMarker(s);
  env.v.queue = [cur];
  r = await env.send("build", env.buildFields(s.gens, { seed: { marker: shownUpnp } }));
  assert.equal(r.ok.job.error, "seed_changed", "other source");
  // a volatile source (AirPlay, Spotify Connect): no marker is issued, an old one doesn't resolve
  s = await env.status();
  const old = env.seedMarker(s);
  env.volumio.readState = ((orig) => () => ({ ...orig(), volatile: true }))(env.volumio.readState);
  s = await env.status();
  assert.equal(s.radio.current, undefined, "no marker while another source plays");
  r = await env.send("build", env.buildFields(s.gens, { seed: { marker: old } }));
  assert.equal(r.ok.job.error, "seed_changed", "volatile");
  assert.equal(env.steps.length, 0, "no model call with a changed seed");
}));

test("R2-P5: addQueueItems throws synchronously -> queue_failed, the job ends failed (never stuck 'placing')", withEnv(async (env) => {
  env.start();
  await env.consent();
  const { job, ready } = await env.ready();
  env.volumio.addQueueItems = () => { throw new Error("boom"); };
  const p = env.send("place", { jobId: job.id, jobToken: job.token, choice: "append", stateToken: ready.stateToken });
  await flush();
  await env.advance(5000);
  assert.equal((await p).err, "queue_failed");
  const s = await env.status();
  assert.equal(s.job.phase, "failed");
  assert.equal(s.job.error, "queue_failed");
  assert.equal((await env.send("place", { jobId: job.id, jobToken: job.token, choice: "append", stateToken: ready.stateToken })).err, "job_not_found");
}));

test("R2-P5: only additions the authoritative queue shows within 5 s are reported; the rest is logged unresolved", withEnv(async (env) => {
  env.start();
  await env.consent();
  const { job, ready } = await env.ready();
  env.volumio.addQueueItems = (items) => { env.v.added.push(items); env.v.queue.push(...items.slice(0, 7)); return Promise.resolve(); };
  const p = env.send("place", { jobId: job.id, jobToken: job.token, choice: "append", stateToken: ready.stateToken });
  await flush();
  await env.advance(5000);
  const r = await p;
  assert.equal(r.ok.job.added, 7, "7 confirmed, not 10 claimed");
  assert.ok(env.logs.some((l) => /ai-build unresolved .* n=3/.test(l)), env.logs.join("\n"));
}));

test("R2-P5: a rejected call whose items still reach the queue -> placed with what the queue shows", withEnv(async (env) => {
  env.start();
  await env.consent();
  const { job, ready } = await env.ready();
  env.volumio.addQueueItems = (items) => { env.v.queue.push(...items); return Promise.reject(new Error("late")); };
  const r = await env.send("place", { jobId: job.id, jobToken: job.token, choice: "append", stateToken: ready.stateToken });
  assert.equal(r.ok.job.added, 10);
}));

test("R2-P6: dedup keys come from the full metadata — titles equal in the first 80 characters stay distinct, and a long queued title only excludes its own song", withEnv(async (env) => {
  env.start();
  await env.consent();
  const long = "A".repeat(85);
  env.v.queue.push({ uri: "music-library/q.flac", service: "mpd", title: `${long} queued`, artist: "Long Artist" });
  env.v.results["jazz one"] = { navigation: { lists: [{ items: [
    { type: "song", service: "mpd", title: `${long} part one`, artist: "Long Artist", uri: "music-library/l/1.flac" },
    { type: "song", service: "mpd", title: `${long} part two`, artist: "Long Artist", uri: "music-library/l/2.flac" },
  ] }] } };
  await env.ready();
  const rows = env.steps[1].body.candidates.filter((c) => c.a === "Long Artist");
  assert.equal(rows.length, 2, "both songs are candidates (not merged by their clipped titles, not excluded by the queued one)");
  for (const c of rows) assert.equal(Array.from(c.t).length, 80, "the model still gets the clipped title");
}));

test("R2-P8: previous-key grace runs on a monotonic deadline — a wall-clock step back doesn't extend it", withEnv(async (env) => {
  env.start();
  const oldKey = env.key;
  env.key = env.keyNext;
  env.keyNext = hexN(32);
  env.t += 1000;
  env.writeToken();
  assert.ok((await env.send("status", {}, { key: oldKey })).ok, "inside the grace");
  env.mono += 601 * 1000; // 10 monotonic minutes pass ...
  env.t -= 3600 * 1000; // ... while the wall clock steps back an hour (the harness Worker's clock follows,
  //                       so freshness still passes and only the grace decides)
  assert.equal((await env.send("status", {}, { key: oldKey })).err, "unauthorized");
  assert.ok((await env.send("status")).ok, "today's key still works");
}));

test("R2-P8: the prompt limit counts Unicode code points (200), like the Worker", withEnv(async (env) => {
  env.start();
  await env.consent();
  const g = (await env.status()).gens;
  const emoji150 = "🎷".repeat(150); // 300 UTF-16 units, 150 code points
  assert.ok((await env.send("build", env.buildFields(g, { prompt: emoji150 }))).ok, "150 code points accepted");
  await flush();
  const g2 = (await env.status()).gens;
  const j = (await env.status()).job;
  if (j && j.token) await env.send("cancel", { jobId: j.id, jobToken: j.token });
  assert.equal((await env.send("build", env.buildFields(g2, { prompt: "é".repeat(201) }))).err, "bad_request", "201 code points refused");
}));

// ── fix round 3 (T73-P1-R3: P10-P13) ─────────────────────────────────────────
// (barriers and awaited promises only: job.done, held commit chains, placement promises)

function barrier() {
  let open;
  const promise = new Promise((r) => { open = r; });
  return { promise, open };
}

async function readyJob(env) {
  const g = (await env.status()).gens;
  const b = await env.send("build", env.buildFields(g));
  assert.ok(b.ok, JSON.stringify(b.err));
  await env.ai.job.done; // the pipeline settled
  const s = await env.status();
  assert.equal(s.job.phase, "ready", JSON.stringify(s.job));
  return { job: b.ok.job, ready: s.job.ready };
}

test("R3-P10: a queued placement that exits ai_uncertain kills its confirmation id — after recovery and journal loss the replayed id can't append", withEnv(async (env) => {
  env.start();
  await env.consent();
  const { job, ready } = await readyJob(env);
  let release;
  env.ai.commitChain = new Promise((r) => { release = r; }); // an earlier commit still in Volumio's hands
  const place = env.req("place", { jobId: job.id, jobToken: job.token, choice: "append", stateToken: ready.stateToken });
  const p = env.call(place);
  env.ai._enterUncertain(); // another write's directory fsync failed meanwhile
  release();
  assert.equal((await p).err, "ai_uncertain");
  const s = await env.status(); // the status read confirms the write (no fault): uncertain clears
  assert.equal(s.uncertain, false);
  assert.equal(s.job.phase, "ready");
  assert.notEqual(s.job.ready.stateToken, ready.stateToken, "the card came back with a new id");
  fs.rmSync(env.journalPath);
  env.ai._loadJournal();
  assert.equal((await env.call(place)).err, "state_changed", "the replayed old id is refused");
  assert.equal(env.v.added.length, 0);
}));

test("R3-P10: the original Ready deadline is rechecked at dispatch — a placement that waited past it behind the commit chain doesn't append", withEnv(async (env) => {
  env.start();
  await env.consent();
  const { job, ready } = await readyJob(env);
  let release;
  env.ai.commitChain = new Promise((r) => { release = r; });
  const p = env.send("place", { jobId: job.id, jobToken: job.token, choice: "append", stateToken: ready.stateToken });
  env.mono += 10 * 60 * 1000; // the (monotonic, P23) Ready deadline passes while the placement waits; its timer hasn't run
  release();
  assert.equal((await p).err, "job_not_found");
  assert.equal((await env.status()).job.phase, "expired");
  assert.equal(env.v.added.length, 0);
}));

for (const [name, drop] of [["first", 0], ["middle", 4]]) {
  test(`R3-P11: a missing ${name} pick doesn't hide the others — each addition is counted against the pre-call queue`, withEnv(async (env) => {
    env.start();
    await env.consent();
    const { job, ready } = await readyJob(env);
    const called = barrier();
    env.volumio.addQueueItems = (items) => { env.v.queue.push(...items.filter((_, i) => i !== drop)); called.open(); return Promise.resolve(); };
    const p = env.send("place", { jobId: job.id, jobToken: job.token, choice: "append", stateToken: ready.stateToken });
    const done = p.then((r) => r);
    await called.promise; // the call ran; the placement's terminal timer is set
    await env.advance(5000); // the terminal sample
    const r = await done;
    assert.equal(r.ok.job.added, 9, JSON.stringify(r));
    assert.ok(env.logs.some((l) => /ai-build unresolved .* n=1$/.test(l)));
  }));
}

test("R3-P11: an item already in the queue before the call (same service + URI) is not counted as this placement's addition", withEnv(async (env) => {
  env.start();
  await env.consent();
  // a Build never places a queued track (it is dropped by service + URI), so the count is asked directly
  const [first, second] = songs("jazz one").navigation.lists[0].items;
  env.v.queue.push({ uri: first.uri, service: first.service, title: "Different Title", artist: "Other" });
  const before = env.v.queue.slice();
  env.v.queue.push(second); // the call added only the second
  const done = env.ai._confirmPlacement([first, second], before, Promise.resolve());
  await env.advance(5000);
  assert.equal((await done).confirmed, 1, "the pre-existing copy is not an addition");
}));

test("R3-P12: the placement wait is bounded by monotonic time — a backward wall-clock step doesn't stretch it", withEnv(async (env) => {
  env.start();
  await env.consent();
  const { job, ready } = await readyJob(env);
  const called = barrier();
  env.volumio.addQueueItems = (items) => { env.v.queue.push(...items.slice(0, 7)); called.open(); return Promise.resolve(); };
  const p = env.send("place", { jobId: job.id, jobToken: job.token, choice: "append", stateToken: ready.stateToken });
  const done = p.then((r) => r);
  await called.promise;
  env.t -= 3600 * 1000; // the wall clock steps back an hour during the wait
  await env.advance(5000); // 5 monotonic seconds
  assert.equal((await done).ok.job.added, 7);
}));

test("R3-P13: the queue gets the full metadata — a second build doesn't re-add a queued long-titled track", withEnv(async (env) => {
  env.start();
  await env.consent();
  const long = `${"Very Long Title ".repeat(7)}end`; // > 80 characters
  const item = { type: "song", service: "mpd", title: long, artist: "Long Artist", album: "LP", uri: "music-library/long/1.flac" };
  env.v.results["jazz one"] = { navigation: { lists: [{ items: [item, ...songs("jazz one").navigation.lists[0].items] }] } };
  let { job, ready } = await readyJob(env);
  assert.ok(env.ai.job.items.some((c) => c.uri === item.uri), "picked in the first build");
  assert.ok((await env.send("place", { jobId: job.id, jobToken: job.token, choice: "append", stateToken: ready.stateToken })).ok);
  const queued = env.v.queue.find((q) => q.uri === queuedAs(item).uri);
  assert.equal(queued.title, long, "queued with the full title");
  env.steps.length = 0;
  ({ job, ready } = await readyJob(env));
  assert.ok(!env.steps[1].body.candidates.some((c) => c.a === "Long Artist"), "excluded from the second build's candidates");
}));

test("R3-P17: a seed confirmed minutes before Build (and across many status reads) still resolves; a real change still fails", withEnv(async (env) => {
  env.start();
  await env.consent();
  const m = env.seedMarker(await env.status());
  for (let i = 0; i < 40; i++) { // 40 status reads, 400 s: past the old 120 s salt life and the 32-entry table
    await env.advance(10000);
    await env.status();
  }
  const g = (await env.status()).gens;
  const r = await env.send("build", env.buildFields(g, { seed: { marker: m } }));
  assert.notEqual(r.ok.job.error, "seed_changed", JSON.stringify(r.ok.job));
  await env.ai.job.done;
  assert.deepEqual(env.steps[0].body.seed, { title: "Now Playing", artist: "Current Artist", album: "Current Album", service: "mpd" });
  // the item changes: the same old marker now fails
  const j = (await env.status()).job;
  if (j && j.token) await env.send("place", { jobId: j.id, jobToken: j.token, choice: "discard", stateToken: j.ready.stateToken });
  env.v.queue = [{ uri: "music-library/other.flac", service: "mpd", title: "Other", artist: "Else" }];
  const g2 = (await env.status()).gens;
  const r2 = await env.send("build", env.buildFields(g2, { seed: { marker: m } }));
  assert.equal(r2.ok.job.error, "seed_changed");
}));

// ── fix round 4 (T73-P1-R4: P20-P23) ─────────────────────────────────────────

test("R4-P20: a seed confirmed late in a reused salt's life gets a full lifetime (confirm at 9:59, build 2 s later)", withEnv(async (env) => {
  env.start();
  await env.consent();
  await env.status(); // the salt for this item is issued
  await env.advance(599000);
  const s = await env.status(); // the user ticks "Use current track" (same item: the salt is reused)
  await env.advance(2000);
  const r = await env.send("build", env.buildFields((await env.status()).gens, { seed: { marker: env.seedMarker(s) } }));
  assert.notEqual(r.ok.job.error, "seed_changed", JSON.stringify(r.ok.job));
  await env.ai.job.done;
  assert.deepEqual(env.steps[0].body.seed, { title: "Now Playing", artist: "Current Artist", album: "Current Album", service: "mpd" });
}));

test("R4-P21: the early uncertainty guard kills the Ready id a placement carried (real post-rename fsync fault); a wrong job token consumes nothing", withEnv(async (env) => {
  env.start();
  await env.consent();
  const { job, ready } = await readyJob(env);
  const uncertainBuild = async () => { // another tab's build: its commit renames, then the directory fsync fails
    env.faults.fsyncDir = { n: 1, match: "data" };
    assert.equal((await env.send("build", env.buildFields((await env.status()).gens))).err, "ai_uncertain");
  };
  await uncertainBuild();
  const wrong = await env.send("place", { jobId: job.id, jobToken: "f".repeat(32), choice: "append", stateToken: ready.stateToken });
  assert.equal(wrong.err, "ai_uncertain");
  let s = await env.status(); // recovers
  assert.equal(s.uncertain, false);
  assert.equal(s.job.ready.stateToken, ready.stateToken, "a wrong job token consumed nothing");
  await uncertainBuild();
  const place = env.req("place", { jobId: job.id, jobToken: job.token, choice: "append", stateToken: ready.stateToken });
  assert.equal((await env.call(place)).err, "ai_uncertain");
  s = await env.status();
  assert.equal(s.uncertain, false);
  assert.equal(s.job.phase, "ready");
  assert.notEqual(s.job.ready.stateToken, ready.stateToken, "the carried id is dead");
  fs.rmSync(env.journalPath);
  env.ai._loadJournal();
  assert.equal((await env.call(place)).err, "state_changed", "the replay can't place");
  assert.equal(env.v.added.length, 0);
}));

test("R4-P22: the seed binds source and the displayed title/artist/album — a same-URI source change or retitled metadata -> seed_changed", withEnv(async (env) => {
  env.start();
  await env.consent();
  const cur = { ...env.v.queue[0] };
  let s = await env.status();
  // the sheet displayed other metadata than the device holds for that URI
  let r = await env.send("build", env.buildFields(s.gens, { seed: { marker: env.seedMarker(s, { ...cur, title: "Now Playing (Live)" }) } }));
  assert.equal(r.ok.job.error, "seed_changed", "displayed metadata differs");
  // confirmed, then the same URI/position/source is retitled before Build
  s = await env.status();
  let m = env.seedMarker(s);
  env.v.queue = [{ ...cur, album: "Current Album (Remastered)" }];
  r = await env.send("build", env.buildFields((await env.status()).gens, { seed: { marker: m } }));
  assert.equal(r.ok.job.error, "seed_changed", "metadata changed");
  // confirmed, then the same URI plays from another source
  env.v.queue = [cur];
  s = await env.status();
  m = env.seedMarker(s);
  env.v.queue = [{ ...cur, service: "upnp" }];
  r = await env.send("build", env.buildFields((await env.status()).gens, { seed: { marker: m } }));
  assert.equal(r.ok.job.error, "seed_changed", "source changed");
  assert.equal(env.steps.length, 0, "no model call with any of them");
  // control: the item exactly as displayed resolves, and the model gets those fields
  env.v.queue = [cur];
  s = await env.status();
  r = await env.send("build", env.buildFields(s.gens, { seed: { marker: env.seedMarker(s, { ...cur }) } }));
  assert.notEqual(r.ok.job.error, "seed_changed");
  await env.ai.job.done;
  assert.deepEqual(env.steps[0].body.seed, { title: cur.title, artist: cur.artist, album: cur.album, service: "mpd" });
}));

test("R4-P23: one monotonic Ready deadline — a backward wall-clock step doesn't extend the card", withEnv(async (env) => {
  env.start();
  await env.consent();
  const { job, ready } = await readyJob(env);
  env.t -= 3600 * 1000; // the wall clock steps back an hour
  await env.advance(10 * 60 * 1000); // ten monotonic minutes
  assert.equal((await env.status()).job.phase, "expired");
  const r = await env.send("place", { jobId: job.id, jobToken: job.token, choice: "append", stateToken: ready.stateToken });
  assert.equal(r.err, "job_not_found");
  assert.equal(env.v.added.length, 0);
}));

// ── fix round 5 (T73-P1-R5: P24, P25) ────────────────────────────────────────

test("R5-P24: status carries the seed projection Build verifies (same snapshot); fields clipped (X-15: 80 code points) and still verifiable", withEnv(async (env) => {
  env.start();
  await env.consent();
  const long = "T".repeat(300);
  env.v.queue = [{ uri: "music-library/a.flac", service: "mpd", title: long, artist: "Art", album: "Alb" }];
  const s = await env.status();
  assert.deepEqual(s.radio.current.seed, { service: "mpd", title: "T".repeat(80), artist: "Art", album: "Alb" });
  const r = await env.send("build", env.buildFields(s.gens, { seed: { marker: env.seedMarker(s) } }));
  assert.notEqual(r.ok.job.error, "seed_changed", JSON.stringify(r.ok.job));
  await env.ai.job.done;
  assert.equal(env.steps[0].body.seed.title, "T".repeat(80), "the model gets the projection's clip");
}));

test("R5-P24: Webradio and network streams offer no seed, and Build refuses a marker for them", withEnv(async (env) => {
  env.start();
  await env.consent();
  const items = [
    { uri: "http://stream.example/radio.mp3", service: "webradio", title: "Live Song", artist: "Station FM", album: "" },
    { uri: "https://stream.example/jazz.aac", service: "mpd", title: "Jazz Stream", artist: "", album: "" },
  ];
  assert.ok((await env.status()).radio.current.seed, "control: a library track offers a seed");
  for (const it of items) {
    env.v.queue = [it];
    const s = await env.status();
    assert.ok(s.radio.current, "a current item is still reported");
    assert.equal(s.radio.current.seed, undefined, it.uri);
    const r = await env.send("build", env.buildFields(s.gens, { seed: { marker: env.seedMarker(s, it) } }));
    assert.equal(r.ok.job.error, "seed_changed", it.uri);
  }
  assert.equal(env.steps.length, 0);
}));

test("R5-P25: the seed encoding is unambiguous — fields that collide under a separator join don't verify each other", withEnv(async (env) => {
  env.start();
  await env.consent();
  // controls never reach the projection (X-15), so the collision uses a printable separator
  const a = { uri: "music-library/n.flac", service: "mpd", title: "a|b", artist: "c", album: "" };
  const b = { ...a, title: "a", artist: "b|c" };
  env.v.queue = [a];
  let s = await env.status();
  assert.notEqual(env.seedMarker(s, a), env.seedMarker(s, b));
  let r = await env.send("build", env.buildFields(s.gens, { seed: { marker: env.seedMarker(s, b) } }));
  assert.equal(r.ok.job.error, "seed_changed", "tuple b doesn't verify the playing tuple a");
  s = await env.status();
  r = await env.send("build", env.buildFields(s.gens, { seed: { marker: env.seedMarker(s, a) } }));
  assert.notEqual(r.ok.job.error, "seed_changed", "control: tuple a verifies");
}));

// ── consent version (T73 P1: v2 then v3 — any change to the summary or /ai bumps it) ──

for (const old of [1, 2, 3, 4, 5]) {
  test(`consent v6: a stored v${old} consent is no longer current (no track in status, builds refused); a v${old} consent request (a tab loaded before the deploy) is refused; v6 is accepted`, withEnv(async (env) => {
    env.start();
    await env.consent();
    const st = JSON.parse(stateFile(env));
    assert.equal(st.consent.version, 6);
    st.consent.version = old; // a player that accepted the older text
    fs.writeFileSync(env.statePath, JSON.stringify(st));
    env.start();
    let s = await env.status();
    assert.equal(s.consent, false);
    assert.equal(s.reason, "consent_required");
    assert.deepEqual(s.radio, { on: false }, "no track until the current text is accepted");
    assert.equal((await env.send("build", env.buildFields(s.gens))).err, "consent_required");
    for (const v of [1, 2, 3, 4, 5]) {
      assert.equal((await env.send("consent", { version: v, expect: { epoch: s.gens.epoch, consentGen: s.gens.consentGen } })).err, "bad_request", `v${v}`);
    }
    assert.equal((await env.status()).consent, false, "an old tab's Continue changed nothing");
    assert.ok((await env.send("consent", { version: 6, expect: { epoch: s.gens.epoch, consentGen: s.gens.consentGen } })).ok);
    s = await env.status();
    assert.equal(s.consent, true);
    assert.equal(env.steps.length + env.v.searches.length, 0, "nothing ran before the v6 accept");
  }));
}

// ── consent v2 review (T73ConsentReview): nothing about the track before consent ──

test("consent v2 review: status before consent, with a stored v1 consent, and after withdrawal carries no track at all; after consent no URI anywhere", withEnv(async (env) => {
  const cur = env.v.queue[0];
  const leaks = (s) => ["uri", "title", "artist", "album"].filter((k) => JSON.stringify(s).includes(cur[k]));
  env.start();
  let s = await env.status();
  assert.deepEqual(s.radio, { on: false }, "no consent");
  assert.deepEqual(leaks(s), []);
  await env.consent();
  s = await env.status();
  assert.ok(s.radio.current && s.radio.current.seed, "consented: the marker and the seed projection");
  assert.ok(!JSON.stringify(s).includes(cur.uri), "never the URI");
  // a player that accepted v1
  const st = JSON.parse(stateFile(env));
  st.consent.version = 1;
  fs.writeFileSync(env.statePath, JSON.stringify(st));
  env.start();
  s = await env.status();
  assert.deepEqual(s.radio, { on: false }, "v1 consent");
  assert.deepEqual(leaks(s), []);
  // consent again, then withdraw
  assert.ok((await env.send("consent", { version: 6, expect: { epoch: s.gens.epoch, consentGen: s.gens.consentGen } })).ok);
  s = await env.status();
  assert.ok((await env.send("consent", { withdraw: true, expect: { epoch: s.gens.epoch, consentGen: s.gens.consentGen, radioGen: s.gens.radioGen } })).ok);
  s = await env.status();
  assert.deepEqual(s.radio, { on: false }, "withdrawn");
  assert.deepEqual(leaks(s), []);
}));

test("consent v2 review: a title that is only the file name never leaves the player — not as a candidate, not as a seed", withEnv(async (env) => {
  env.start();
  await env.consent();
  const untagged = { type: "song", service: "mpd", title: "07 - track.flac", artist: "Some Artist", album: "", uri: "music-library/NAS/Some Artist/07 - track.flac" };
  const stem = { ...untagged, title: "08 - other", uri: "music-library/NAS/Some Artist/08 - other.mp3" };
  env.v.results["jazz one"] = { navigation: { lists: [{ items: [untagged, stem, ...songs("jazz one").navigation.lists[0].items] }] } };
  // as the playing item: no seed projection, and a marker over it doesn't resolve
  env.v.queue = [{ uri: untagged.uri, service: "mpd", title: untagged.title, artist: untagged.artist, album: "" }];
  const s = await env.status();
  assert.ok(s.radio.current, "the item is current");
  assert.equal(s.radio.current.seed, undefined);
  const r = await env.send("build", env.buildFields(s.gens, { seed: { marker: env.seedMarker(s, env.v.queue[0]) } }));
  assert.equal(r.ok.job.error, "seed_changed");
  // as candidates: excluded from the model rows
  env.steps.length = 0;
  const b = await env.send("build", env.buildFields((await env.status()).gens));
  assert.ok(b.ok, JSON.stringify(b.err));
  await env.ai.job.done;
  const pick = env.steps.find((x) => x.body.stage === "pick");
  assert.ok(pick, "the pick ran");
  const titles = pick.body.candidates.map((c) => c.t);
  assert.ok(!titles.includes(untagged.title) && !titles.includes(stem.title), JSON.stringify(titles));
  assert.ok(!JSON.stringify(env.steps.map((x) => x.body)).includes("07 - track") && !JSON.stringify(env.steps.map((x) => x.body)).includes("08 - other"));
}));

test("consent v2 re-review: file-name titles are caught with the same normalization on both sides (leading space in the file name, case, extension, control characters)", withEnv(async (env) => {
  env.start();
  await env.consent();
  const dir = "music-library/NAS/Some Artist/";
  const cases = [
    { title: " 07 - track.flac", file: " 07 - track.flac" }, // a file name that itself starts with a space
    { title: " 07 - track", file: " 07 - track.flac" },
    { title: "08 - OTHER.MP3", file: "08 - other.mp3" },
    { title: "09 - third\u0007", file: "09 - third.ogg" },
    // a control between a base character and its combining mark: stripped before NFC, it composes
    { title: "10 - cafe\u0001\u0301", file: "10 - caf\u00e9.flac" },
  ];
  const items = cases.map((c, i) => ({ type: "song", service: "mpd", title: c.title, artist: "Some Artist", album: "", uri: dir + c.file, i }));
  // each as the playing item: no seed projection
  for (const it of items) {
    env.v.queue = [{ uri: it.uri, service: "mpd", title: it.title, artist: it.artist, album: "" }];
    const s = await env.status();
    assert.equal(s.radio.current.seed, undefined, JSON.stringify(it.title));
  }
  // all as candidates: none reaches the model
  env.v.queue = [{ uri: "music-library/NAS/now/playing.flac", service: "mpd", title: "Now Playing", artist: "Current Artist", album: "Current Album" }];
  env.v.results["jazz one"] = { navigation: { lists: [{ items: [...items, ...songs("jazz one").navigation.lists[0].items] }] } };
  const b = await env.send("build", env.buildFields((await env.status()).gens));
  assert.ok(b.ok, JSON.stringify(b.err));
  await env.ai.job.done;
  const pick = env.steps.find((x) => x.body.stage === "pick");
  assert.ok(pick, "the pick ran");
  const sent = JSON.stringify(env.steps.map((x) => x.body)).toLowerCase();
  for (const n of ["07 - track", "08 - other", "09 - third", "10 - caf"]) assert.ok(!sent.includes(n), n);
}));

// ── T73 AI-on X-15 (F-24): one clip for the status projection and the Build seed ──

test("X-15: a > 256-unit title is shown clipped in status and sent to the model equal to that projection; the marker matches", withEnv(async (env) => {
  env.start();
  await env.consent();
  const long = "\u00e9".repeat(150) + "x".repeat(150); // 300 UTF-16 units, 300 code points
  env.v.queue = [{ ...env.v.queue[0], title: "  " + long + "\u0007 ", artist: "A".repeat(70), album: "B".repeat(70) }];
  const s = await env.status();
  const seed = s.radio.current.seed;
  assert.equal(seed.title, long.slice(0, 80));
  assert.equal(seed.artist, "A".repeat(60));
  assert.equal(seed.album, "B".repeat(60));
  const r = await env.send("build", env.buildFields(s.gens, { seed: { marker: env.seedMarker(s) } }));
  assert.notEqual(r.ok.job.error, "seed_changed", JSON.stringify(r.ok.job));
  await flush();
  assert.deepEqual(env.steps[0].body.seed, { title: seed.title, artist: seed.artist, album: seed.album, service: "mpd" });
}));

// ── first live session (2026-12-23): local files come back from the queue as mnt/…; spread order ──

const korn = (n, o = {}) => ({ type: "song", service: "mpd", title: `Korn Song ${n}`, artist: "Korn", album: "Korn", uri: `music-library/NAS/NAS/Music/Korn - Korn (Qobuz)/Korn - ${n} (Album Version).flac`, ...o });
const stream = (n, o = {}) => ({ type: "song", service: "qobuz", title: `Stream Song ${n}`, artist: `Stream Artist ${n}`, album: `Stream Album ${n}`, uri: `qobuz://song/${1000 + n}`, ...o });
const range = (n, f) => Array.from({ length: n }, (_, i) => f(i + 1));

/** The next builds find exactly these songs, and the model picks them in this order. */
function onlyFinds(env, items) {
  env.stepScript.plan = { status: 200, body: { title: "x", queries: [{ q: "only", kind: "genre" }] } };
  env.v.results.only = { navigation: { lists: [{ items }] } };
}

const append = (env, job, ready) => env.send("place", { jobId: job.id, jobToken: job.token, choice: "append", stateToken: ready.stateToken });

/** append, with the 5 s confirmation wait run out when the queue doesn't show every track. */
async function appendAndWait(env, job, ready) {
  const p = append(env, job, ready);
  await flush();
  await env.advance(5000);
  return p;
}

for (const [name, items] of [["10 local", range(10, korn)], ["7 streaming + 3 local", [...range(7, stream), ...range(3, korn)]]]) {
  test(`local URIs: ${name} picks -> added 10; a second Add adds nothing, and the next build finds none of them new`, withEnv(async (env) => {
    env.start();
    await env.consent();
    onlyFinds(env, items);
    const { job, ready } = await env.ready();
    const r = await appendAndWait(env, job, ready);
    assert.equal(r.ok?.job.added, 10, JSON.stringify(r));
    assert.ok(!env.logs.some((l) => l.includes("unresolved")), env.logs.join("\n"));
    assert.equal((await append(env, job, ready)).err, "already_placed");
    await env.build();
    await flush();
    assert.equal((await env.status()).job.error, "not_enough_matches");
    assert.equal(env.v.added.length, 1);
  }));
}

test("local URIs: a track Volumio can't load (404) is still not counted -> 9 of 10", withEnv(async (env) => {
  env.start();
  await env.consent();
  onlyFinds(env, [...range(7, stream), ...range(3, korn)]);
  const { job, ready } = await env.ready();
  env.volumio.addQueueItems = (items) => { env.v.queue.push(...items.filter((it) => it.uri !== stream(4).uri).map(queuedAs)); return Promise.resolve(); };
  const r = await appendAndWait(env, job, ready);
  assert.equal(r.ok?.job.added, 9, JSON.stringify(r));
  assert.ok(env.logs.some((l) => /ai-build unresolved .* n=1$/.test(l)), env.logs.join("\n"));
}));

test("local URIs: the tracks land after 'Couldn't add the tracks' -> neither a second Add nor a new build adds them again, whatever title the queue shows", withEnv(async (env) => {
  env.start();
  await env.consent();
  onlyFinds(env, range(10, korn));
  const { job, ready } = await env.ready();
  let late;
  let calls = 0;
  env.volumio.addQueueItems = (items) => { calls++; late = items; return Promise.resolve(); };
  assert.equal((await appendAndWait(env, job, ready)).err, "queue_failed");
  env.v.queue.push(...late.map((it, i) => ({ ...queuedAs(it), title: `${i + 1} - ${it.title}` })));
  assert.equal((await append(env, job, ready)).err, "job_not_found");
  await env.build();
  await flush();
  assert.equal((await env.status()).job.error, "not_enough_matches");
  assert.equal(calls, 1);
}));

test("local URIs: a file queued as mnt/… is not offered, not picked and not added again; the same title in another folder is another file", withEnv(async (env) => {
  env.start();
  await env.consent();
  const inQueue = (n) => queuedAs(korn(n, { title: `Queue Title ${n}` }));
  const uris = (list) => list.map((c) => c.uri);
  const files = [
    ...range(8, korn),
    korn(9, { uri: "music-library/USB/stick/a.flac" }),
    korn(10, { uri: "music-library/INTERNAL/a.flac" }),
  ];
  onlyFinds(env, files);
  // queued before the search: one of the files, and files that only look like the last two
  env.v.queue.push(inQueue(1), { ...inQueue(9), uri: "mnt/NAS/stick/a.flac" }, { ...inQueue(10), uri: "mnt/INTERNAL/mnt/a.flac" }, { ...inQueue(10), uri: "mnt/INTERNAL/a.flac", service: "other" });
  // queued while the model answers
  env.stepScript.pick = (body) => {
    env.v.queue.push(inQueue(2));
    return { status: 200, body: { picks: body.candidates.map((c) => c.id) } };
  };
  const { job } = await env.ready();
  assert.deepEqual(env.steps[1].body.candidates.map((c) => c.t), files.slice(1).map((c) => c.title));
  assert.deepEqual(uris(env.ai.job.items), uris(files.slice(2)));
  // queued before Add
  env.v.queue.push(inQueue(3));
  const { ready } = (await env.status()).job;
  assert.equal((await append(env, job, ready)).err, "state_changed");
  assert.equal((await append(env, job, (await env.status()).job.ready)).ok?.job.added, 7);
  assert.deepEqual(uris(env.v.added[0]), uris(files.slice(3)));
}));

test("local URIs: two files with one title in different folders are counted apart", withEnv(async (env) => {
  env.start();
  const a = korn(1, { uri: "music-library/NAS/A/song.flac" });
  const b = korn(1, { uri: "music-library/NAS/B/song.flac" });
  env.v.queue.push(queuedAs(a));
  const before = env.v.queue.slice(0, -1);
  const done = env.ai._confirmPlacement([a, b], before, Promise.resolve());
  await env.advance(5000);
  assert.equal((await done).confirmed, 1, "B is not in the queue");
}));

test("local URIs: with music-library/ or mnt/ again further down the path, the queue's mnt/ form is another file", withEnv(async (env) => {
  env.start();
  await env.consent();
  const nested = ["music-library/a.flac", "mnt/a.flac", "NAS/music-library/a.flac", "NAS/mnt/a.flac", "NAS/old-mnt/a.flac"];
  const files = nested.map((rest, i) => korn(i + 1, { uri: `music-library/${rest}` }));
  onlyFinds(env, [...files, ...range(5, stream)]);
  // the same rest of the path under mnt/, and a file queued under exactly its own URI
  env.v.queue.push(...files.map((f, i) => ({ ...queuedAs(f), title: `Queue Title ${i}` })), { ...files[4], title: "Queue Title" });
  await env.ready();
  assert.deepEqual(env.ai.job.items.filter((c) => c.service === "mpd").map((c) => c.uri), files.slice(0, 4).map((f) => f.uri));
}));

// a pick is its artist's letter and its album title's number (no number: no album tag)
const lettered = (picks) => picks.split(" ").map((p, i) => stream(i + 1, { artist: `Artist ${p[0]}`, album: p[1] ? `Album ${p[1]}` : "" }));
const label = (c) => c.artist.slice(-1) + c.album.slice(6);
for (const [name, picks, placed] of [
  ["an even mix", "A1 A1 A1 B1 B1 B1 C1 C1 C1 D1", "A1 B1 A1 B1 A1 C1 B1 C1 D1 C1"],
  ["one dominant artist", "A1 A2 A3 A4 A5 A6 A7 B1 C1 D1", "A1 A2 B1 A3 A4 C1 A5 A6 D1 A7"],
  ["one artist, several albums", "A1 A1 A1 A2 A2 A3", "A1 A2 A1 A2 A1 A3"],
  ["one artist, one album", "A1 A1 A1 A1 A1 A1", "A1 A1 A1 A1 A1 A1"],
  ["one artist, no album tags", "A A A A A A", "A A A A A A"],
  ["already spread", "B1 A1 C1 A2 B2 D1", "B1 A1 C1 A2 B2 D1"],
  ["already spread, starting with two artists' albums of one title", "A1 B1 C2 A3 D4 B5", "A1 B1 C2 A3 D4 B5"],
  ["a compilation: one album title, different artists", "A1 B1 C1 D2 E3 F4", "A1 B1 C1 D2 E3 F4"],
  ["album titles shared across artists", "A1 C3 B2 A2 B1", "A1 C3 B2 A2 B1"],
]) {
  test(`spread: ${name}: ${picks} -> ${placed}`, withEnv(async (env) => {
    env.start();
    await env.consent();
    const items = lettered(picks);
    onlyFinds(env, items);
    const { job, ready } = await env.ready();
    // a refused Add leaves the order alone
    env.v.queue.push({ uri: "tidal://song/1", service: "tidal", title: "Other", artist: "Else" });
    assert.equal((await append(env, job, ready)).err, "state_changed");
    assert.equal((await append(env, job, (await env.status()).job.ready)).ok?.job.added, items.length);
    const added = env.v.added[0];
    const order = added.map((c) => c.uri);
    assert.equal(added.map(label).join(" "), placed);
    assert.equal(order[0], items[0].uri, "the first pick stays first");
    assert.deepEqual([...order].sort(), items.map((c) => c.uri).sort(), "every pick once");
    for (const l of new Set(picks.split(" "))) {
      const of = (list) => list.filter((c) => label(c) === l).map((c) => c.uri);
      assert.deepEqual(of(added), of(items), `${l} keeps its own order`);
    }
  }));
}

test("spread: a pick queued by someone else after Ready -> the picks left are spread: A B A C A D without B -> A C A D A", withEnv(async (env) => {
  env.start();
  await env.consent();
  const items = lettered("A B A C A D");
  onlyFinds(env, items);
  const { job, ready } = await env.ready();
  env.v.queue.push(items[1]);
  assert.equal((await append(env, job, ready)).err, "state_changed");
  assert.equal((await append(env, job, (await env.status()).job.ready)).ok?.job.added, 5);
  assert.equal(env.v.added[0].map(label).join(" "), "A C A D A");
}));

test("X-15: a title that clips to \"\" (controls and spaces only) -> no seed in status", withEnv(async (env) => {
  env.start();
  await env.consent();
  env.v.queue = [{ ...env.v.queue[0], title: " \u0001\u0002  \u009f " }];
  const s = await env.status();
  assert.ok(s.radio.current, "the marker is still issued");
  assert.equal(s.radio.current.seed, undefined);
}));

// ── a music service LitGUI has switched off ───────────────────────────────────

const hashOf = (q) => [...q].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 100000, 7);

test("a service switched off: only the others are searched and offered; the server's no is said by name", withEnv(async (env) => {
  env.start();
  await env.consent();
  const asked = [];
  const search = env.volumio.search;
  env.volumio.search = (q, services) => { asked.push(services); return search(q); };
  for (const { q } of PLAN.queries) {
    env.v.results[q] = answer(albumOf("tidal", q, "Off Album"), ...["mpd", "qobuz", "tidal"].flatMap((s, k) => range(6, (i) => ({
      type: "song", service: s, title: `${q} ${s} ${i}`, artist: `${s} ${i}`, album: "A", uri: s === "mpd" ? `music-library/${q}/${i}.flac` : `${s}://song/${hashOf(q)}${k}${i}` }))));
  }
  const offered = () => [...new Set(env.steps[1].body.candidates.map((c) => c.v))].sort().join();
  await env.ready();
  assert.equal(offered(), "mpd,qobuz,tidal");
  assert.ok(asked.length > 0 && asked.every((s) => s === null), "all on: Volumio's own search");

  env.steps.length = asked.length = env.v.browses.length = 0;
  env.stepScript.plan = { status: 200, body: { ...PLAN, services: ["mpd", "qobuz", "other"] } };
  await env.ready();
  assert.equal(offered(), "mpd,qobuz");
  assert.ok(asked.length > 0 && asked.every((s) => s.join() === "mpd,qobuz"));
  assert.ok(!env.v.browses.some((u) => u.startsWith("tidal://")), "no album of it is opened");

  for (const [stage, error] of [["plan", "seed_service_off"], ["plan", "service_off"], ["pick", "service_off"], ["pick", "seed_service_off"]]) {
    env.stepScript = { [stage]: { status: 403, body: { error } } };
    await env.send("build", env.buildFields((await env.status()).gens));
    await flush();
    const { job } = await env.status();
    assert.deepEqual([job.phase, job.error], ["failed", error], stage);
  }
}));

test("the starting track: only one from the services AI playlists use", withEnv(async (env) => {
  env.start();
  await env.consent();
  for (const [service, uri, ok] of [["mpd", "music-library/a.flac", true], ["qobuz", "qobuz://song/1", true], ["tidal", "tidal://song/1", true], ["spop", "spotify:track:1", false], ["youtube2", "youtube2/x", false], ["webradio", "http://x/y", false]]) {
    env.v.queue = [{ uri, service, title: "T", artist: "A", album: "B" }];
    assert.equal(!!(await env.status()).radio.current.seed, ok, service);
  }
}));

// ── the step's waiting time ───────────────────────────────────────────────────

test("a step waits 120 s for its answer and tells the server so in a header, not in the body", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const https = require("https");
  const calls = [];
  t.mock.method(https, "request", (url, opts) => {
    const req = new EventEmitter();
    calls.push({ url, opts, req });
    return Object.assign(req, { end: (b) => { req.body = b; }, destroy: (e) => { req.destroyed = true; req.emit("error", e); } });
  });
  const ai = new AiRadio({ volumio: {}, apiBase: () => "https://preview.litgui.test" });
  let ended = null;
  ai.postStep({ stage: "plan" }, "tok", "https://preview.litgui.test").catch((e) => { ended = e.message; });
  const [{ opts, req }] = calls;
  assert.equal(opts.headers["X-LitGUI-Wait-Ms"], "120000");
  assert.equal(req.body, '{"stage":"plan"}');
  t.mock.timers.tick(119999);
  await flush();
  assert.equal(ended, null);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(ended, "timeout");
  assert.equal(req.destroyed, true);
});

// ── two players, two accounts ─────────────────────────────────────────────────

test("a request made for another player or another account is refused, whatever it asks, and changes nothing", async () => {
  const run = (test) => withEnv(test)();
  await run(async (mine) => run(async (other) => {
    mine.start();
    other.start();
    await mine.consent();
    await mine.ready();
    const before = JSON.stringify([await mine.status(), fs.readFileSync(mine.statePath, "utf8")]);
    const seen = [mine.steps.length, mine.v.added.length, mine.v.searches.length];
    const g = (await mine.status()).gens;
    const { job } = await mine.status();
    const ops = {
      status: {},
      build: mine.buildFields(g),
      place: { jobId: job.id, jobToken: job.token, choice: "append", stateToken: job.ready.stateToken },
      cancel: { jobId: job.id, jobToken: job.token },
      consent: { withdraw: true, expect: { epoch: g.epoch, consentGen: g.consentGen, radioGen: g.radioGen } },
      clearHistory: { expect: { epoch: g.epoch, historyGen: g.historyGen } },
    };
    // Signed as LitGUI's server signs: with the other player's key; and, as if a key had leaked, with this player's key
    // but for another player, another account, or an earlier pairing.
    const wrong = {
      "the other player's own request": (op, f) => other.req(op, f),
      "for another player": (op, f) => mine.req(op, f, { deviceId: other.deviceId }),
      "for another account": (op, f) => mine.req(op, f, { owner: other.owner }),
      "for an earlier pairing": (op, f) => mine.req(op, f, { pairEpoch: mine.pairEpoch - 1 }),
    };
    for (const [who, make] of Object.entries(wrong)) for (const [op, fields] of Object.entries(ops)) {
      await assert.rejects(mine.ai.handle(make(op, fields)), (e) => e === "unauthorized", `${who}: ${op}`);
    }
    assert.equal(JSON.stringify([await mine.status(), fs.readFileSync(mine.statePath, "utf8")]), before);
    assert.deepEqual([mine.steps.length, mine.v.added.length, mine.v.searches.length], seen);

    // The player changes hands: the account before is refused, and nothing of its AI is left.
    const old = mine.req("status", {});
    Object.assign(mine, { owner: other.owner, pairEpoch: mine.pairEpoch + 100, key: "ab".repeat(32), keyNext: "cd".repeat(32) });
    mine.writeToken();
    await assert.rejects(mine.ai.handle(old), (e) => e === "unauthorized");
    const now = await mine.status();
    assert.deepEqual([now.consent, now.job?.phase, now.job?.token, now.job?.ready], [false, "cancelled", undefined, undefined]);
    assert.notEqual(now.gens.epoch, g.epoch);
  }));
});

// ── the customer's sources ────────────────────────────────────────────────────

const ALL = ["mpd", "qobuz", "tidal"];
/** Every search finds songs of all three sources. */
const everywhere = (env) => { for (const { q } of PLAN.queries) env.v.results[q] = { navigation: { lists: ALL.map((service) => ({ items: songs(q, 6, service).navigation.lists[0].items.map((it) => ({ ...it, title: `${it.title} ${service}` })) })) } }; };
const choose = async (env, sources, o = {}) => {
  const s = await env.status();
  return env.send("sources", { sources, was: o.was ?? s.sources.on, expect: { epoch: s.gens.epoch, consentGen: s.gens.consentGen } });
};
const has = (env, ...uris) => { const browse = env.volumio.browse; env.volumio.browse = (uri) => (uri === "" ? Promise.resolve({ navigation: { lists: [{ items: uris.map((u) => ({ uri: u })) }] } }) : browse(uri)); };

for (const on of [["qobuz", "tidal"], ["mpd", "tidal"], ["mpd", "qobuz"], ["mpd"], ["qobuz"], ["tidal"]]) {
  test(`sources: only ${on.join(" and ")} on -> nothing else is searched, sent or placed; it stays so after a restart`, withEnv(async (env) => {
    everywhere(env);
    const asked = [];
    const search = env.volumio.search;
    env.volumio.search = (q, services) => { asked.push(services); return search(q); };
    env.start();
    await env.consent();
    assert.deepEqual((await env.status()).sources, { has: ALL, on: ALL }, "all on at first");
    const r = await choose(env, on);
    assert.deepEqual(r.ok.sources, { has: ALL, on });
    env.start();
    assert.deepEqual((await env.status()).sources, { has: ALL, on });
    const { job, ready } = await env.ready();
    assert.deepEqual(env.steps[0].body.services, on);
    assert.ok(asked.length && asked.every((s) => JSON.stringify(s) === JSON.stringify(on)), JSON.stringify(asked));
    const rows = env.steps[1].body.candidates;
    assert.deepEqual([...new Set(rows.map((c) => c.v))].sort(), on);
    for (const off of ALL.filter((x) => !on.includes(x))) assert.ok(!rows.some((c) => c.t.endsWith(off)), off);
    assert.ok((await env.send("place", { jobId: job.id, jobToken: job.token, choice: "append", stateToken: ready.stateToken })).ok);
    assert.ok(env.v.added.flat().every((it) => on.includes(it.service)));
  }));
}

test("sources: the last one stays on, and what isn't a choice is refused; nothing changes", withEnv(async (env) => {
  env.start();
  const before = stateFile(env);
  for (const sources of [[], ["mpd", "mpd"], ["spotify"], "mpd", null, ["__proto__"]]) assert.equal((await choose(env, sources)).err, "bad_request", JSON.stringify(sources));
  assert.equal(stateFile(env), before);
  has(env, "music-library"); // no streaming service: My music is all there is
  env.start();
  assert.deepEqual((await env.status()).sources, { has: ["mpd"], on: ["mpd"] });
  assert.equal((await choose(env, ["qobuz"])).err, "bad_request");
}));

test("sources: a damaged or missing choice means all on; the rest of the state is kept", withEnv(async (env) => {
  env.start();
  await env.consent();
  for (const bad of [undefined, null, "tidal", 5, {}, ALL, ["tidal", "tidal"], ["spotify"], [["tidal"]]]) {
    fs.writeFileSync(env.statePath, JSON.stringify({ ...JSON.parse(stateFile(env)), sourcesOff: bad }));
    env.start();
    const s = await env.status();
    assert.deepEqual([s.sources.on, s.consent], [ALL, true], JSON.stringify(bad));
  }
}));

test("sources: a service that is gone isn't shown and keeps its choice; when only it was on, a build says so and sends nothing", withEnv(async (env) => {
  env.start();
  await env.consent();
  await choose(env, ["mpd", "qobuz"]);
  const browse = env.volumio.browse;
  has(env, "music-library", "qobuz://");
  env.start();
  assert.deepEqual((await env.status()).sources, { has: ["mpd", "qobuz"], on: ["mpd", "qobuz"] });
  assert.ok((await choose(env, ["qobuz"])).ok);
  env.volumio.browse = browse;
  env.start();
  assert.deepEqual((await env.status()).sources, { has: ALL, on: ["qobuz"] }, "Tidal is back, and still off");
  has(env, "music-library");
  env.start();
  await env.build();
  await flush();
  const s = await env.status();
  assert.deepEqual([s.sources.on, s.job.error, env.steps.length], [[], "source_off", 0]);
  assert.ok((await choose(env, ["mpd"])).ok, "and there is a way out");
}));

test("sources: LitGUI's own switch and the customer's both count; a server that answers more doesn't switch one on", withEnv(async (env) => {
  everywhere(env);
  const asked = [];
  const search = env.volumio.search;
  env.volumio.search = (q, services) => { asked.push(services); return search(q); };
  env.start();
  await env.consent();
  await choose(env, ["mpd", "tidal"]);
  for (const [services, want] of [[["mpd"], ["mpd"]], [ALL, ["mpd", "tidal"]]]) {
    asked.length = env.steps.length = 0;
    env.stepScript.plan = { status: 200, body: { ...PLAN, services } };
    await env.ready();
    assert.ok(asked.length && asked.every((s) => JSON.stringify(s) === JSON.stringify(want)));
    assert.deepEqual([...new Set(env.steps[1].body.candidates.map((c) => c.v))].sort(), want);
  }
}));

test("sources: a starting track from one that is off ends the build with its own code, and nothing is sent", withEnv(async (env) => {
  env.start();
  await env.consent();
  const s = await env.status();
  await choose(env, ["qobuz"]); // on another page, after this one confirmed the track
  const r = await env.send("build", env.buildFields(s.gens, { seed: { marker: env.seedMarker(s) } }));
  assert.deepEqual([r.ok.job.phase, r.ok.job.error, env.steps.length], ["failed", "seed_source_off", 0]);
}));

test("sources: a change during a build is for the next one", withEnv(async (env) => {
  everywhere(env);
  env.start();
  await env.consent();
  let release;
  env.stepScript.plan = () => new Promise((r) => { release = r; });
  await env.build();
  await flush();
  assert.ok((await choose(env, ["mpd"])).ok);
  release({ status: 200, body: PLAN });
  await flush();
  assert.equal((await env.status()).job.phase, "ready");
  assert.deepEqual([...new Set(env.steps[1].body.candidates.map((c) => c.v))].sort(), ALL);
  delete env.stepScript.plan;
  env.steps.length = 0;
  await env.ready();
  assert.deepEqual([...new Set(env.steps[1].body.candidates.map((c) => c.v))], ["mpd"]);
}));

test("sources: changed only by a signed request that knows what is set now; before the terms too; not by another player, a second page or a replay", withEnv(async (env) => {
  env.start();
  const s = await env.status();
  assert.equal(s.consent, false);
  const fields = { sources: ["mpd"], was: ALL, expect: { epoch: s.gens.epoch, consentGen: s.gens.consentGen } };
  assert.equal((await env.call({ op: "sources", ...fields })).err, "unauthorized");
  assert.equal((await env.send("sources", fields, { deviceId: uuid() })).err, "unauthorized");
  assert.equal((await env.send("sources", fields, { owner: uuid() })).err, "unauthorized");
  const once = env.req("sources", fields);
  assert.ok((await env.call(once)).ok);
  assert.ok((await choose(env, ["mpd", "qobuz"])).ok);
  fs.rmSync(env.journalPath);
  env.ai._loadJournal(); // the used requests are forgotten
  assert.equal((await env.call(once)).err, "state_changed");
  assert.equal((await env.send("sources", { ...fields, expect: { ...fields.expect, epoch: hexN(16) } })).err.code, "stale_gen");
  assert.deepEqual((await env.status()).sources.on, ["mpd", "qobuz"]);
}));

test("sources: linked again by the same account the choice stays, by another it doesn't", withEnv(async (env) => {
  env.start();
  await choose(env, ["mpd"]);
  env.pairEpoch += 1;
  env.writeToken();
  assert.deepEqual((await env.status()).sources.on, ["mpd"]);
  env.owner = uuid();
  env.writeToken();
  assert.deepEqual((await env.status()).sources.on, ALL);
}));

test("sources: a Volumio that doesn't say what it has holds status up for 2 s at most, and it goes out without them", withEnv(async (env) => {
  env.volumio.browse = () => new Promise(() => {});
  env.start();
  const asked = env.send("status");
  await flush();
  await env.advance(2000);
  const r = await asked;
  assert.ok(r.ok && r.ok.gens && !("sources" in r.ok));
}));

// ── reviews of the launch build ───────────────────────────────────────────────

test("consent: a newer version than this plugin's is taken and reported; never an older one; the server says the oldest it accepts", withEnv(async (env) => {
  env.start();
  const agree = async (version) => { const g = (await env.status()).gens; return env.send("consent", { version, expect: { epoch: g.epoch, consentGen: g.consentGen } }); };
  assert.equal((await env.status()).consentVersion, 0);
  for (const v of [5, 0, -1, 6.5, "7", null, undefined]) assert.equal((await agree(v)).err, "bad_request", String(v));
  assert.ok((await agree(6)).ok);
  const min = async (consentMin) => (await env.send("status", consentMin === undefined ? {} : { consentMin })).ok;
  assert.deepEqual([(await min()).consent, (await min(6)).consent, (await min()).consentVersion], [true, true, 6]);
  const old = await min(7);
  assert.deepEqual([old.consent, old.enabled, old.reason, old.radio], [false, false, "consent_required", { on: false }], "no track for terms not agreed to");
  assert.equal((await env.send("build", { ...env.buildFields(old.gens), consentMin: 7 })).err, "consent_required");
  assert.ok((await agree(7)).ok);
  env.start();
  assert.deepEqual([(await min(7)).consent, (await min(7)).consentVersion], [true, 7]);
  assert.equal((await agree(6)).err, "bad_request", "an old tab doesn't take it back");
  assert.ok((await env.send("build", { ...env.buildFields((await min()).gens), consentMin: 7 })).ok);
  for (const bad of ["7", -1, 1.5, null]) assert.equal((await env.send("status", { consentMin: bad })).err, "bad_request");
}));

test("sources: the playing track of one that is off isn't in status, so it isn't offered as a start", withEnv(async (env) => {
  env.start();
  await env.consent();
  const { title, artist, album, uri } = env.v.queue[0];
  assert.ok((await env.status()).radio.current.seed);
  await choose(env, ["qobuz", "tidal"]);
  const text = JSON.stringify(await env.status());
  for (const x of [title, artist, album, uri]) assert.ok(!text.includes(x), x);
  assert.deepEqual((await env.status()).radio, { on: false }, "no position, marker or salt either");
  await choose(env, ALL);
  assert.equal((await env.status()).radio.current.seed.title, title);
}));

test("sources: when Volumio can't say what it has, a build ends as unreachable and a switch is refused; neither guesses", withEnv(async (env) => {
  env.start();
  await env.consent();
  const s = await env.status();
  await env.advance(61000);
  const browse = env.volumio.browse;
  env.volumio.browse = () => Promise.reject(new Error("down"));
  await env.send("build", env.buildFields(s.gens));
  await flush();
  const now = await env.status();
  assert.deepEqual([now.job.phase, now.job.error, env.steps.length], ["failed", "unreachable", 0]);
  assert.equal((await env.send("sources", { sources: ["mpd"], was: ALL, expect: { epoch: s.gens.epoch, consentGen: s.gens.consentGen } })).err, "ai_not_ready");
  env.volumio.browse = browse;
  assert.deepEqual((await env.status()).sources.on, ALL);
}));

test("a status isn't flushed to the card, what changes something is", withEnv(async (env) => {
  env.start();
  await env.consent();
  let flushed = 0;
  const { fdatasync } = env.io;
  env.io.fdatasync = (fd) => { flushed++; return fdatasync(fd); };
  for (let i = 0; i < 5; i++) await env.status();
  assert.equal(flushed, 0);
  assert.equal((await env.call(env.req("cancel", { jobId: `${hexN(16)}:1`, jobToken: hexN(16) }))).err, "job_not_found");
  assert.equal(flushed, 1);
  const once = env.req("status");
  assert.ok((await env.call(once)).ok);
  env.ai._loadJournal();
  assert.equal((await env.call(once)).err, "unauthorized", "still only once");
}));

test("an error in one of its timers doesn't reach Volumio", withEnv(async (env) => {
  const ai = env.start();
  ai._token = () => { throw new Error("broken"); };
  await env.advance(60000);
  assert.ok(env.logs.some((l) => l.includes("ai-timer-error: broken")));
}));

test("one service's search that fails, throws or never ends counts as empty after 20 s", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { within } = require("../../plugin/ai-radio.js");
  assert.equal(await within(() => Promise.resolve(5)), 5);
  assert.equal(await within(() => Promise.reject(new Error("x"))), null);
  assert.equal(await within(() => { throw new Error("x"); }), null);
  let done = "waiting";
  const hung = within(() => new Promise(() => {})).then((v) => { done = v; });
  await flush();
  t.mock.timers.tick(19999);
  await flush();
  assert.equal(done, "waiting");
  t.mock.timers.tick(1);
  await hung;
  assert.equal(done, null);
});

test("a brief status, asked in the background, says nothing about what is playing; the AI window's does", withEnv(async (env) => {
  env.start();
  await env.consent();
  const { title, artist, album, uri } = env.v.queue[0];
  const brief = (await env.send("status", { brief: true })).ok;
  assert.deepEqual([brief.consent, brief.radio, brief.sources.on], [true, { on: false }, ALL]);
  for (const x of [title, artist, album, uri]) assert.ok(!JSON.stringify(brief).includes(x), x);
  assert.equal((await env.status()).radio.current.seed.title, title);
  assert.ok((await env.send("status", { brief: true, consentMin: 6 })).ok);
  for (const bad of [false, 1, "true", null]) assert.equal((await env.send("status", { brief: bad })).err, "bad_request", String(bad));
  assert.equal((await env.send("build", { ...env.buildFields(brief.gens), brief: true })).err, "bad_request");
}));
