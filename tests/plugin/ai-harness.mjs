// T73 P1: shared harness for plugin/ai-radio.js (tests/plugin/ai-radio.test.mjs and
// tests/frontend/ai-flow.test.mjs): real files in a scratch dir, faults injected through the io
// layer, a virtual clock and timers, a fake Volumio and a fake AI Worker. Requests are MACed with
// the DOC's formula (§22.1, specMac below), never with the plugin's code.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { AiRadio } = require("../../plugin/ai-radio.js");

const C = fs.constants;
const UID = 1001;
const GID = 1002;
const T0 = Date.UTC(2026, 11, 20, 12, 0, 0);

// ── the doc's MAC (§22.1), written from the text ──────────────────────────────
function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
  return JSON.stringify(v);
}
function specMac(keyHex, deviceId, owner, pairEpoch, ts, nonce, fields) {
  const h = crypto.createHash("sha256").update(canonical(fields), "utf8").digest("hex");
  const msg = ["litgui-ai-req-v1", deviceId, owner, String(pairEpoch), String(ts), nonce, h].join("\0");
  return crypto.createHmac("sha256", Buffer.from(keyHex, "hex")).update(msg, "utf8").digest("hex");
}
const b64u = (s) => Buffer.from(s).toString("base64url");
const nonce = () => crypto.randomBytes(16).toString("base64url");
const hexN = (n) => crypto.randomBytes(n).toString("hex");
const uuid = () => crypto.randomUUID();

// ── harness ───────────────────────────────────────────────────────────────────
function makeIo(env) {
  const fdPath = new Map();
  const hit = (op, p) => {
    const f = env.faults[op];
    if (f && f.n > 0 && (!f.match || String(p).includes(f.match))) {
      f.n--;
      env.faultLog.push(`${op} ${path.basename(String(p))}`);
      return true;
    }
    return false;
  };
  const eio = () => Object.assign(new Error("EIO (injected)"), { code: "EIO" });
  return {
    open(p, flags, mode) {
      if ((flags & C.O_CREAT) && hit("open", p)) throw eio();
      if ((flags & C.O_APPEND) && hit("append", p)) throw eio();
      if (p === env.statePath && !(flags & C.O_CREAT)) env.stateOpens++;
      const fd = fs.openSync(p, flags, mode);
      fdPath.set(fd, p);
      return fd;
    },
    // The token is a symlink's target text on the device. Here a plain file stands in for the link
    // (Windows needs a privilege to create one); key-exposure.test.mjs uses the wrapper's real link.
    readlink(p) {
      if (env.tokenStat.isLink === false) throw Object.assign(new Error("EINVAL"), { code: "EINVAL" });
      return fs.readFileSync(p, "utf8");
    },
    lstat(p) {
      const { uid, gid } = env.tokenStat;
      return { uid, gid, mtimeMs: fs.statSync(p).mtimeMs };
    },
    fstat(fd) { return fs.fstatSync(fd); },
    read(fd, max) {
      const buf = Buffer.alloc(max);
      let n = 0;
      let r;
      while (n < max && (r = fs.readSync(fd, buf, n, max - n, null)) > 0) n += r;
      return buf.subarray(0, n);
    },
    write(fd, data) {
      if (hit("write", fdPath.get(fd))) throw eio();
      fs.writeSync(fd, Buffer.from(data));
    },
    fdatasync(fd) { if (hit("fdatasync", fdPath.get(fd))) throw eio(); },
    close(fd) { fdPath.delete(fd); fs.closeSync(fd); },
    rename(a, b) { if (hit("rename", b)) throw eio(); fs.renameSync(a, b); },
    unlink(p) { fs.unlinkSync(p); },
    fsyncDir(d) { if (hit("fsyncDir", d)) throw eio(); },
    mkdir(d) { fs.mkdirSync(d, { recursive: true }); },
  };
}

function songs(q, n = 6, service = "mpd") {
  const items = [];
  for (let i = 1; i <= n; i++) {
    const uri = service === "mpd" ? `music-library/NAS/${q.replace(/ /g, "_")}/${i}.flac` : `${service}://song/${Math.abs(hash(q + i)) % 1e9}`;
    items.push({ type: "song", service, title: `${q} song ${i}`, artist: `${q} artist ${i % 3}`, album: `${q} album`, uri, duration: 200 + i });
  }
  return { navigation: { isSearchResult: true, lists: [{ items }] } };
}
function hash(s) { let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) | 0; return h; }

const PLAN = { title: "Dinner jazz", queries: [{ q: "jazz one", kind: "genre" }, { q: "jazz two", kind: "genre" }, { q: "jazz three", kind: "mood" }, { q: "jazz four", kind: "artist" }] };

/** How Volumio queues a sent item: a local file's music-library/ URI comes back as mnt/ (mpd plugin, explodeUri). */
const queuedAs = (it) => ({ ...it, uri: it.service === "mpd" ? it.uri.replace(/^music-library\//, "mnt/") : it.uri });

function makeEnv(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t73ai-"));
  const env = {
    dir,
    dataDir: path.join(dir, "data"),
    tokenFile: path.join(dir, "run", "token"),
    statePath: path.join(dir, "data", "ai-history.json"),
    journalPath: path.join(dir, "data", "ai-nonces.log"),
    t: T0,
    mono: 1e9, // monotonic ms (advance() moves it with t; a wall-clock step moves t only)
    apiBase: "https://preview.litgui.test", // root's api-base as the plugin reads it
    workerSkew: 0, // Worker clock - device clock (s)
    timers: [],
    faults: {},
    faultLog: [],
    stateOpens: 0,
    logs: [],
    tokenStat: { uid: UID, gid: GID },
    deviceId: uuid(),
    owner: uuid(),
    pairEpoch: 1765000000,
    key: hexN(32),
    keyNext: hexN(32),
    steps: [],
    stepScript: {},
  };
  fs.mkdirSync(path.join(dir, "run"));
  const v = {
    queue: [{ uri: "music-library/NAS/now/playing.flac", service: "mpd", title: "Now Playing", artist: "Current Artist", album: "Current Album" }],
    position: 0,
    status: "play",
    added: [],
    replaced: [],
    searches: [],
    browses: [],
    results: {},
    onSearch: null,
    addHold: null,
  };
  env.v = v;
  env.volumio = {
    readState: () => ({ queue: v.queue.map((q) => ({ ...q })), position: v.position, status: v.status, service: v.queue[v.position]?.service }),
    queueItems: () => v.queue.slice(),
    newItems: (old) => v.queue.map((q, at) => ({ q, at })).filter(({ q }) => !old.includes(q)).map(({ q, at }) => ({ uri: q.uri, service: q.service, at })),
    addQueueItems(items) {
      v.added.push(items);
      v.queue.push(...items.map(queuedAs));
      return v.addHold || Promise.resolve();
    },
    replaceAndPlay(arg) { v.replaced.push(arg); v.queue = arg.list.map(queuedAs); v.position = 0; return Promise.resolve(); },
    search(q) {
      v.searches.push(q);
      if (v.onSearch) v.onSearch(q);
      return Promise.resolve(v.results[q] || songs(q));
    },
    browse(uri) {
      v.browses.push(uri);
      if (uri === "") return Promise.resolve({ navigation: { lists: [{ items: [{ uri: "music-library" }, { uri: "qobuz" }, { uri: "tidal" }] }] } });
      return Promise.resolve(v.results[`browse:${uri}`] || { navigation: { lists: [] } });
    },
  };
  if (opts.transitionPending) env.volumio.transitionPending = opts.transitionPending;
  env.postStep = (body, bearer, origin) => {
    env.steps.push({ body: JSON.parse(JSON.stringify(body)), bearer, origin });
    const s = env.stepScript[body.stage];
    if (s) return Promise.resolve(typeof s === "function" ? s(body) : s);
    if (body.stage === "plan") return Promise.resolve({ status: 200, body: PLAN });
    return Promise.resolve({ status: 200, body: { picks: body.candidates.slice(0, body.count).map((c) => c.id) } });
  };
  env.io = makeIo(env);
  env.writeToken = (o = {}) => {
    const iat = o.iat ?? Math.floor(env.t / 1000) + env.workerSkew;
    const exp = o.exp ?? iat + 1800;
    const jwt = `${b64u('{"alg":"HS256","typ":"JWT"}')}.${b64u(JSON.stringify({ iss: o.iss ?? env.apiBase, aud: "litgui-device-ai", sub: o.deviceId ?? env.deviceId, iat, exp }))}.${b64u("sig")}`;
    fs.writeFileSync(env.tokenFile, `${exp} ${jwt} ${o.key ?? env.key} ${o.keyNext ?? env.keyNext} ${o.owner ?? env.owner} ${o.pairEpoch ?? env.pairEpoch} ${iat}`);
    const m = (o.mtime ?? env.t) / 1000;
    fs.utimesSync(env.tokenFile, m, m);
  };
  env.make = (extra = {}) =>
    new AiRadio({
      io: env.io,
      now: () => env.t,
      // timers run on the monotonic clock, as Node's do: a wall-clock step doesn't move them
      setTimer: (fn, ms) => { const x = { at: env.mono + ms, fn }; env.timers.push(x); return x; },
      clearTimer: (x) => { const i = env.timers.indexOf(x); if (i !== -1) env.timers.splice(i, 1); },
      log: (m) => env.logs.push(m),
      tokenFile: env.tokenFile,
      dataDir: env.dataDir,
      tunnelUid: UID,
      volumioGid: GID,
      volumio: env.volumio,
      postStep: env.postStep,
      apiBase: () => env.apiBase,
      mono: () => env.mono,
      ...extra,
    });
  env.start = (extra) => {
    if (env.ai) env.ai.stop();
    env.timers = [];
    env.ai = env.make(extra);
    env.ai.start();
    return env.ai;
  };
  env.advance = async (ms) => {
    env.t += ms;
    env.mono += ms;
    for (;;) {
      env.timers.sort((a, b) => a.at - b.at);
      if (!env.timers.length || env.timers[0].at > env.mono) break;
      env.timers.shift().fn();
    }
    await flush();
  };
  env.workerNow = () => Math.floor(env.t / 1000) + env.workerSkew;
  env.req = (op, fields = {}, o = {}) => {
    const data = { op, ...fields };
    const ts = o.ts ?? env.workerNow();
    const n = o.nonce ?? nonce();
    const owner = o.owner ?? env.owner;
    const mac = o.mac ?? specMac(o.key ?? env.key, o.deviceId ?? env.deviceId, owner, o.pairEpoch ?? env.pairEpoch, ts, n, data);
    return { auth: { ts, nonce: n, mac }, owner, ...data };
  };
  env.call = (data) => env.ai.handle(data).then((ok) => ({ ok }), (err) => ({ err }));
  env.send = (op, fields, o) => env.call(env.req(op, fields, o));
  env.status = async () => {
    const r = await env.send("status");
    assert.ok(r.ok, `status refused: ${JSON.stringify(r.err)}`);
    return r.ok;
  };
  env.consent = async () => {
    const g = (await env.status()).gens;
    const r = await env.send("consent", { version: 5, expect: { epoch: g.epoch, consentGen: g.consentGen } });
    assert.ok(r.ok, `consent refused: ${JSON.stringify(r.err)}`);
    return r.ok;
  };
  env.buildFields = (g, extra = {}) => ({ prompt: "chill jazz for a dinner party", count: 10, expect: { epoch: g.epoch, jobSeq: g.jobSeq, consentGen: g.consentGen, historyGen: g.historyGen }, ...extra });
  // the seed marker a sheet computes from status `s` over the item it displays: `item` {uri, service,
  // title, artist, album}, default status's own seed projection plus the URI the player shows (the
  // queue item's; status never carries it)
  env.seedMarker = (s, item) => {
    const cur = s.radio.current;
    return seedMarker(cur.salt, cur.position, item || { ...cur.seed, uri: env.v.queue[cur.position].uri });
  };
  env.build = async (extra) => {
    const g = (await env.status()).gens;
    return env.send("build", env.buildFields(g, extra));
  };
  env.ready = async () => {
    const r = await env.build();
    assert.ok(r.ok, `build refused: ${JSON.stringify(r.err)}`);
    await flush();
    const s = await env.status();
    assert.equal(s.job.phase, "ready", JSON.stringify(s.job));
    return { job: r.ok.job, ready: s.job.ready, status: s };
  };
  env.cleanup = () => {
    if (env.ai) env.ai.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  env.writeToken();
  return env;
}

async function flush(n = 40) {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
}

function withEnv(fn, opts) {
  return async () => {
    const env = makeEnv(opts);
    try {
      await fn(env);
    } finally {
      env.cleanup();
    }
  };
}

const stateFile = (env) => fs.readFileSync(env.statePath, "utf8");

/** P25 seed marker (v2, JSON array preimage), written from the agreed definition (not the plugin's code). */
export function seedMarker(salt, position, f) {
  const preimage = JSON.stringify(["litgui-ai-seed-v2", salt, position, f.uri ?? "", f.service ?? "", f.title ?? "", f.artist ?? "", f.album ?? ""]);
  return crypto.createHash("sha256").update(preimage, "utf8").digest("hex").slice(0, 12);
}

// The device-host Worker's /__litgui/ai status per plugin refusal (agreed wire, T73P1Site):
// every body {error: code}; stale_gen adds gens.
const WORKER_STATUS = {
  unauthorized: 403, replay_horizon: 409, stale_gen: 409, state_changed: 409, already_placed: 409,
  consent_required: 409, job_not_found: 404, bad_request: 400, busy: 429, ai_not_ready: 503,
  ai_uncertain: 503, not_enough_matches: 422, queue_failed: 502, // (site S11: queue_failed passes through as 502)
};

/**
 * A fake device-host Worker in front of env.ai: the browser body {op, ...fields} gets auth
 * (doc MAC, today's key, the Worker's clock) and the session owner, goes to the plugin, and the
 * answer comes back as {status, body} the way /__litgui/ai answers.
 */
export function fakeWorker(env) {
  return async (body) => {
    const { op, ...fields } = JSON.parse(JSON.stringify(body));
    const data = env.req(op, fields);
    try {
      return { status: 200, body: await env.ai.handle(data) };
    } catch (e) {
      if (e && typeof e === "object" && e.code === "stale_gen") return { status: 409, body: { error: "stale_gen", gens: e.gens } };
      if (typeof e === "string" && WORKER_STATUS[e]) return { status: WORKER_STATUS[e], body: { error: e } };
      return { status: 502, body: { error: "device_refused" } };
    }
  };
}

export { makeEnv, withEnv, flush, stateFile, PLAN, songs, queuedAs, hexN, uuid, nonce, specMac, T0, UID, GID };
