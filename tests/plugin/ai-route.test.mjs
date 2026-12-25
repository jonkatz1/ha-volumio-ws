// T73 P1 R2-P7: gates G1-G3 through the REAL device-host Worker route POST /__litgui/ai
// (litgui-site tunnel-auth-worker/worker.js) in front of the REAL plugin endpoint
// (plugin/ai-radio.js). The Worker runs in-process from a pinned copy of the site checkout (git
// archive of LITGUI_SITE_REF, default the pinned site tip below, from LITGUI_SITE_DIR, default the paired sibling
// checkout, e.g. C:\dev\litgui-site-t73p1 for C:\dev\ha-volumio-ws-t73p1), over an in-memory SQLite
// built from that commit's schema.sql. Its upstream fetch to {device}/api/v1/pluginEndpoint is
// answered the way Volumio does: {success:true, data} | {success:false, error}, from
// AiRadio#handle. The browser side is the cloud sheet's AiSession (frontend/src/utils/ai-flow.js)
// for G3. Nothing leaves the process.
//
//   LITGUI_SITE_DEPS=<dir with node_modules/jose> node --test tests/plugin/ai-route.test.mjs
//   (default deps: the site checkout's own node_modules)
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { makeEnv } from "./ai-harness.mjs";
import { AiSession, COPY } from "../../frontend/src/utils/ai-flow.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..");
const SITE = process.env.LITGUI_SITE_DIR || path.join(path.dirname(repoRoot), path.basename(repoRoot).replace(/^ha-volumio-ws/, "litgui-site"));
// Pinned: the launch line of litgui-site this plugin goes with.
// Override with LITGUI_SITE_REF to run against a newer site commit.
const PINNED_SITE_REF = "29da4391f877e8ead743aadbde2de177a7018e93";
const REF = process.env.LITGUI_SITE_REF || PINNED_SITE_REF;
const DEPS = process.env.LITGUI_SITE_DEPS || SITE;
if (!fs.existsSync(path.join(SITE, "tunnel-auth-worker", "worker.js"))) throw new Error(`no litgui-site checkout at ${SITE} (set LITGUI_SITE_DIR)`);
if (!fs.existsSync(path.join(DEPS, "node_modules", "jose"))) throw new Error(`no node_modules/jose under ${DEPS} (set LITGUI_SITE_DEPS)`);

const SECRET = "t73-route-secret-" + "y".repeat(40);
const ORIGIN = "https://preview.litgui.test"; // DEVICE_AUTH_ORIGIN = the plugin's api-base
const DOMAIN = "litgui.dev";
let mirror;
let worker;
let siteSha;

before(async () => {
  siteSha = execFileSync("git", ["-C", SITE, "rev-parse", REF], { encoding: "utf8" }).trim();
  mirror = fs.mkdtempSync(path.join(os.tmpdir(), "t73-site-"));
  const tar = path.join(mirror, "site.tar");
  execFileSync("git", ["-C", SITE, "archive", "--format=tar", "-o", tar, siteSha, "lib", "assets", "tunnel-auth-worker", "schema.sql"]);
  execFileSync("tar", ["-xf", tar, "-C", mirror]);
  fs.rmSync(tar);
  fs.writeFileSync(path.join(mirror, "package.json"), '{"type":"module"}\n');
  fs.cpSync(path.join(DEPS, "node_modules", "jose"), path.join(mirror, "node_modules", "jose"), { recursive: true });
  worker = (await import(pathToFileURL(path.join(mirror, "tunnel-auth-worker", "worker.js")).href)).default;
});

after(() => {
  if (mirror) fs.rmSync(mirror, { recursive: true, force: true });
});

// ── D1 over node:sqlite ─────────────────────────────────────────────────────────
function d1(raw) {
  const exec = (sql, binds, mode) => {
    const st = raw.prepare(sql);
    if (mode === "first") return st.get(...binds) ?? null;
    if (/\breturning\b/i.test(sql) || /^\s*(select|with)/i.test(sql)) {
      const rows = st.all(...binds);
      return { results: rows, success: true, meta: { changes: /^\s*(insert|update|delete)/i.test(sql) ? rows.length : 0 } };
    }
    const r = st.run(...binds);
    return { results: [], success: true, meta: { changes: Number(r.changes) } };
  };
  const stmt = (sql, binds = []) => ({
    sql, binds,
    bind: (...b) => stmt(sql, b),
    first: async (col) => { const row = exec(sql, binds, "first"); return col && row ? row[col] : row; },
    all: async () => exec(sql, binds, "all"),
    run: async () => exec(sql, binds, "run"),
  });
  return {
    prepare: (sql) => stmt(sql),
    batch: async (list) => {
      raw.exec("BEGIN");
      try {
        const out = list.map((s) => exec(s.sql, s.binds, "all"));
        raw.exec("COMMIT");
        return out;
      } catch (e) {
        raw.exec("ROLLBACK");
        throw e;
      }
    },
  };
}

const hmacHex = (key, msg) => crypto.createHmac("sha256", key).update(msg).digest("hex");
const b64u = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const nowS = () => Math.floor(Date.now() / 1000);
const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const limiter = () => ({ limit: async () => ({ success: true }) });

/**
 * One paired device: the site rows (paying owner, device, live session), the device cookie, the
 * token file the wrapper would write (route keys per §3.2, issuer = DEVICE_AUTH_ORIGIN), the real
 * plugin endpoint behind the Worker's upstream fetch, and `route(body)` = one browser request.
 */
function setup() {
  const raw = new DatabaseSync(":memory:");
  raw.exec(fs.readFileSync(path.join(mirror, "schema.sql"), "utf8"));
  raw.exec("UPDATE ai_config SET enabled = 1, admit = 'all'"); // as LitGUI opens it
  const user = crypto.randomUUID();
  const dev = crypto.randomUUID();
  const jti = crypto.randomUUID();
  raw.prepare("INSERT INTO users (id, email, password_hash, email_verified) VALUES (?, ?, 'x', 1)").run(user, `${user}@example.test`);
  raw.prepare(`INSERT INTO subscriptions (id, user_id, stripe_customer_id, plan, status, device_limit) VALUES (?, ?, 'cus_t73', 'annual', 'active', 3)`)
    .run("sub_" + user.slice(0, 8), user);
  raw.prepare(`INSERT INTO devices (id, user_id, name, public_key, tunnel_id, tunnel_token, dns_tunnel_id, created_at, auth_sig)
               VALUES (?, ?, 'T73 dev', 'pk', ?, 'tok', ?, '2026-01-01 00:00:00', 'v1')`).run(dev, user, dev, dev);
  raw.prepare("INSERT INTO sessions (jti, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)").run(jti, user, nowS(), nowS() + 30 * 86400);
  const kdev = crypto.createHmac("sha256", SECRET).update("litgui-device-cookie-v1").digest();
  const unsigned = `${b64u({ alg: "HS256" })}.${b64u({ dev, sub: user, jti, aud: "litgui-device", iat: nowS(), exp: nowS() + 3600 })}`;
  const cookie = `${unsigned}.${crypto.createHmac("sha256", kdev).update(unsigned).digest("base64url")}`;

  const env = makeEnv();
  env.t = Date.now(); // the Worker signs with the real clock
  env.mono = Date.now();
  env.apiBase = ORIGIN;
  env.deviceId = dev;
  env.owner = user;
  env.pairEpoch = Math.floor(Date.UTC(2026, 0, 1) / 1000); // unixepoch(devices.created_at)
  const routeKey = (day) => hmacHex(SECRET, `litgui-ai-route-v1\0${ORIGIN}\0${dev}\0${day}`);
  env.key = routeKey(utcDay(Date.now()));
  env.keyNext = routeKey(utcDay(Date.now() + 86400000));
  env.writeToken();
  env.start();

  const db = d1(raw);
  const wenv = {
    DB: db, JWT_SECRET: SECRET, DEVICE_DOMAIN: DOMAIN, TUNNEL_PREFIX: "litgui-prev-", SITE_ORIGIN: "https://preview.litgui.test",
    ASSETS: { fetch: async () => new Response("<html></html>", { headers: { "Content-Type": "text/html" } }) },
    TAP_LIMITER: limiter(), AI_MUT_LIMITER: limiter(), AI_STATUS_LIMITER: limiter(), DEVICE_AUTH_ORIGIN: ORIGIN, AI_ROUTE: "1",
  };
  env.forwarded = []; // every data object the Worker sent to the device
  // Volumio's pluginEndpoint (F28): the plugin's resolve / reject, always HTTP 200
  env.device = async (data) => {
    try {
      const out = await env.ai.handle(data);
      return { success: true, data: out };
    } catch (e) {
      return { success: false, error: e };
    }
  };
  // the Worker's only outbound call: the device's pluginEndpoint (installed for the whole test, so
  // concurrent requests share it; anything else fails the request)
  const realFetch = globalThis.fetch;
  const realLog = console.log;
  globalThis.fetch = async (url, init = {}) => {
    if (String(url) !== `https://${dev}.${DOMAIN}/api/v1/pluginEndpoint`) throw new Error(`unexpected upstream ${url}`);
    const sent = JSON.parse(init.body);
    if (sent.endpoint !== "litgui-ai") throw new Error(`unexpected endpoint ${sent.endpoint}`);
    env.forwarded.push(sent.data);
    return Response.json(await env.device(sent.data));
  };
  console.log = () => {}; // the Worker's own log lines (ids, ops, statuses)
  const cleanup = env.cleanup;
  env.cleanup = () => {
    globalThis.fetch = realFetch;
    console.log = realLog;
    cleanup();
  };
  env.route = async (body) => {
    const res = await worker.fetch(new Request(`https://${dev}.${DOMAIN}/__litgui/ai`, {
      method: "POST",
      headers: { Cookie: `__Host-lgd=${cookie}`, Origin: `https://${dev}.${DOMAIN}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }), wenv, { waitUntil() {} });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, body: json };
  };
  env.rstatus = async () => {
    const r = await env.route({ op: "status" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body;
  };
  env.rconsent = async () => {
    const g = (await env.rstatus()).gens;
    const r = await env.route({ op: "consent", version: 6, expect: { epoch: g.epoch, consentGen: g.consentGen } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  };
  env.rbuild = (g, extra = {}) => env.route({ op: "build", prompt: "chill jazz for a dinner party", count: 10,
    expect: { epoch: g.epoch, jobSeq: g.jobSeq, consentGen: g.consentGen, historyGen: g.historyGen }, ...extra });
  env.rready = async () => {
    const b = await env.rbuild((await env.rstatus()).gens);
    assert.equal(b.status, 200, JSON.stringify(b.body));
    await env.ai.job.done; // the build pipeline settled
    const s = await env.rstatus();
    assert.equal(s.job.phase, "ready", JSON.stringify(s.job));
    return { job: b.body.job, ready: s.job.ready };
  };
  return env;
}

function withRoute(fn) {
  return async () => {
    const env = setup();
    try {
      await fn(env);
    } finally {
      env.cleanup();
    }
  };
}

test("route: the pinned site commit loads; status through the Worker reaches the plugin and comes back re-serialised", withRoute(async (env) => {
  assert.match(siteSha, /^[0-9a-f]{40}$/);
  const s = await env.rstatus();
  assert.equal(s.consent, false);
  assert.match(s.gens.epoch, /^[0-9a-f]{32}$/);
  assert.equal(env.forwarded.length, 1);
  assert.deepEqual(Object.keys(env.forwarded[0]).sort(), ["auth", "consentMin", "op", "owner"], "the Worker added auth, owner and the oldest terms it accepts");
}));

test("route: a page asking in the background gets no track; the AI window's question does", withRoute(async (env) => {
  await env.rconsent();
  const brief = await env.route({ op: "status", brief: true });
  assert.deepEqual([brief.status, brief.body.consent, brief.body.radio.current], [200, true, undefined]);
  assert.equal(env.forwarded.at(-1).brief, true, "the player itself leaves it out");
  assert.ok(!JSON.stringify(brief.body).includes(env.v.queue[0].title));
  assert.equal((await env.rstatus()).radio.current.seed.title, env.v.queue[0].title);
}));

// ── G1 ─────────────────────────────────────────────────────────────────────────

test("G1/66 via the route: a cancel signed before its job existed, captured, journal entry lost, replayed after the job starts -> job_not_found; a wrong token doesn't consume the decision", withRoute(async (env) => {
  await env.rconsent();
  const g = (await env.rstatus()).gens;
  const early = await env.route({ op: "cancel", jobId: `${g.epoch}:${g.jobSeq + 1}`, jobToken: "0".repeat(32) });
  assert.deepEqual([early.status, early.body.error], [404, "job_not_found"]);
  const captured = env.forwarded[env.forwarded.length - 1];
  const { job, ready } = await env.rready();
  assert.equal(job.id, `${g.epoch}:${g.jobSeq + 1}`, "the guessed id is the real one");
  fs.rmSync(env.journalPath);
  env.ai._loadJournal(); // the captured request's journal entry is gone
  const replay = await env.device(captured); // a squatter delivers the captured body to :3000
  assert.deepEqual(replay, { success: false, error: "job_not_found" });
  const wrong = await env.route({ op: "place", jobId: job.id, jobToken: "f".repeat(32), choice: "append", stateToken: ready.stateToken });
  assert.deepEqual([wrong.status, wrong.body.error], [404, "job_not_found"]);
  assert.equal((await env.rstatus()).job.phase, "ready", "still Ready");
  const ok = await env.route({ op: "place", jobId: job.id, jobToken: job.token, choice: "append", stateToken: ready.stateToken });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.job.added, 10);
}));

test("G1/68 via the route: Ready {count, stateToken, rev}; Play now without expect.rev -> 400 bad_request, still Ready; Add to queue twice -> appended once, then 409 already_placed", withRoute(async (env) => {
  await env.rconsent();
  const { job, ready } = await env.rready();
  assert.ok(Number.isSafeInteger(ready.count) && Number.isSafeInteger(ready.rev));
  assert.match(ready.stateToken, /^[0-9a-f]{16}$/);
  const pn = await env.route({ op: "place", jobId: job.id, jobToken: job.token, choice: "playnow", stateToken: ready.stateToken });
  assert.deepEqual([pn.status, pn.body.error], [400, "bad_request"]);
  assert.equal((await env.rstatus()).job.phase, "ready");
  const body = { op: "place", jobId: job.id, jobToken: job.token, choice: "append", stateToken: ready.stateToken };
  const [a, b] = await Promise.all([env.route(body), env.route(body)]);
  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, [200, 409], JSON.stringify([a.body, b.body]));
  assert.equal([a, b].find((r) => r.status === 409).body.error, "already_placed");
  assert.equal((await env.route(body)).body.error, "already_placed");
  assert.equal(env.v.added.length, 1, "appended exactly once");
}));

// ── G2 ─────────────────────────────────────────────────────────────────────────

for (const step of ["open", "write", "fdatasync", "rename"]) {
  test(`G2/65/69 via the route (${step}): the pre-rename failure -> 503 ai_not_ready, nothing changed; status answers; the unchanged retry -> 200 once`, withRoute(async (env) => {
    await env.rconsent();
    const g = (await env.rstatus()).gens;
    const body = { op: "clearHistory", expect: { epoch: g.epoch, historyGen: g.historyGen } };
    env.faults[step] = { n: 1, match: "ai-history" };
    const r = await env.route(body);
    assert.deepEqual([r.status, r.body.error], [503, "ai_not_ready"]);
    assert.deepEqual((await env.rstatus()).gens, g, "no state change");
    const again = await env.route(body);
    assert.equal(again.status, 200);
    assert.equal(again.body.gens.historyGen, g.historyGen + 1);
    assert.equal((await env.route(body)).body.error, "stale_gen", "exactly once");
  }));
}

test("G2/67 via the route: rename ok + directory fsync failed -> 503 ai_uncertain; status shows uncertain + the published gens; mutations blocked; recovery by a status read, and separately by the 10 s timer", withRoute(async (env) => {
  await env.rconsent();
  let g = (await env.rstatus()).gens;
  env.faults.fsyncDir = { n: 1e9, match: "data" };
  const r = await env.rbuild(g);
  assert.deepEqual([r.status, r.body.error], [503, "ai_uncertain"]);
  assert.equal(env.ai.job, null, "no job was created (nothing could run)");
  assert.equal(env.steps.length + env.v.searches.length, 0, "the build's effects skipped");
  let s = await env.rstatus();
  assert.equal(s.uncertain, true);
  assert.equal(s.gens.jobSeq, g.jobSeq + 1, "published generation shown");
  assert.equal(s.job, undefined);
  assert.equal((await env.route({ op: "clearHistory", expect: { epoch: s.gens.epoch, historyGen: s.gens.historyGen } })).body.error, "ai_uncertain");
  env.faults.fsyncDir = { n: 0 };
  s = await env.rstatus(); // trigger 1
  assert.equal(s.uncertain, false);
  // trigger 2: the timer alone
  g = s.gens;
  env.faults.fsyncDir = { n: 1, match: "data" };
  assert.equal((await env.route({ op: "clearHistory", expect: { epoch: g.epoch, historyGen: g.historyGen } })).body.error, "ai_uncertain");
  assert.equal(env.ai.uncertain, true);
  await env.advance(10000);
  assert.equal(env.ai.uncertain, false, "cleared by the 10 s timer with no status traffic");
  assert.equal((await env.rstatus()).gens.historyGen, g.historyGen + 1);
}));

// ── G3 ─────────────────────────────────────────────────────────────────────────

test("G3/70 via the route: post-rename fault on tab A's build; tab B's build reaches the route and gets a real 503 ai_uncertain; after recovery neither tab shows success or polls; a retry starts exactly one job", withRoute(async (env) => {
  await env.rconsent();
  const seen = [];
  const tab = (name) => {
    const timers = [];
    const s = new AiSession({
      request: async (body) => { const r = await env.route(body); seen.push([name, body.op, r.status, r.body && r.body.error]); return r; },
      setTimer: (fn) => { const t = { fn }; timers.push(t); return t; },
      clearTimer: (t) => { const i = timers.indexOf(t); if (i !== -1) timers.splice(i, 1); },
    });
    s.timers = timers;
    s.pump = () => Promise.all(timers.splice(0).map((t) => t.fn())); // awaits the real refreshes
    return s;
  };
  const a = tab("A");
  const b = tab("B");
  await a.open();
  await b.open();
  assert.equal(a.view, "form");
  env.faults.fsyncDir = { n: 1e9, match: "data" };
  await a.build({ prompt: "chill jazz", count: 10, useSeed: false });
  await b.build({ prompt: "other", count: 10, useSeed: false });
  assert.deepEqual(seen.filter((x) => x[1] === "build").map((x) => x.slice(0, 4)), [["A", "build", 503, "ai_uncertain"], ["B", "build", 503, "ai_uncertain"]],
    "both builds reached the route and the device; both got the device's 503 ai_uncertain");
  assert.equal(a.view, "checking");
  assert.equal(b.view, "checking");
  env.faults.fsyncDir = { n: 0 };
  await a.pump();
  await b.pump();
  for (const [name, t] of [["A", a], ["B", b]]) {
    assert.equal(t.view, "form", name);
    assert.equal(t.message, COPY.buildUnconfirmed, name);
    assert.equal(t.job, null, `${name}: no job`);
    assert.equal(t.timers.length, 0, `${name}: not polling`);
  }
  const s = await env.rstatus();
  assert.equal(s.job, undefined, "no job on the device");
  assert.equal(env.steps.length, 0, "neither job started");
  await a.build({ prompt: "chill jazz", count: 10, useSeed: false });
  assert.equal(a.view, "progress");
  await env.ai.job.done;
  await a.pump();
  assert.equal(a.view, "ready");
  assert.equal(env.steps.filter((x) => x.body.stage === "plan").length, 1, "exactly one job");
}));

// ── P26: the seed marker end to end ──────────────────────────────────────────

test("R5-P26 via the route: a seeded build through the real AiSession.confirmSeed — the sheet's and the plugin's copies of the v2 seed marker agree through the Worker (which passes radio.current.seed)", withRoute(async (env) => {
  await env.rconsent();
  const s = new AiSession({ request: (body) => env.route(body), setTimer: () => ({}), clearTimer: () => {} });
  await s.open();
  assert.equal(s.view, "form");
  const st = await env.rstatus();
  assert.ok(st.radio.current.seed, "the Worker re-serialises the seed projection");
  const q = env.v.queue[0];
  assert.deepEqual(st.radio.current.seed, { service: q.service, title: q.title, artist: q.artist, album: q.album });
  assert.ok(!JSON.stringify(st).includes(q.uri), "the URI never leaves the player");
  // the player shows a live-edited title: the seed is the plugin's projection regardless
  await s.confirmSeed({ title: `${q.title} (live)`, artist: q.artist, uri: q.uri, position: 0 });
  assert.ok(s.seed, s.message);
  await s.build({ prompt: "chill jazz", count: 10, useSeed: true });
  assert.ok(s.job, s.message);
  await env.ai.job.done;
  await s.refresh();
  assert.equal(s.view, "ready", s.message);
  assert.deepEqual(env.steps[0].body.seed, { title: q.title, artist: q.artist, album: q.album, service: "mpd" });
}));
