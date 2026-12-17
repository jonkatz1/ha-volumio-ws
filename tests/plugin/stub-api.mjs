// Stub of the litgui.com device API for the tunnel-wrapper harness.
//
// Real semantics by default, mirroring functions/api/devices/* (T69):
//   register  {publicKey}                -> 200 {deviceId} (server-minted UUID; staged key)
//   challenge {deviceId}                 -> 200 {challenge} (32 B b64url, single use)
//   claim     {code,deviceId,challenge,signature}
//                                        -> 200 {deviceId,name,hostname} | 400 uniform
//   token     {deviceId,challenge,signature}
//                                        -> 200 {tunnelToken,name,connEpoch} | 401 uniform
// Ed25519 signatures are really verified against the staged/bound key.
//
// Test control (JSON POST bodies):
//   /__ctl/code    {code, name}               add a valid pairing code
//   /__ctl/script  {endpoint, responses:[...]} queue overrides for an endpoint; each entry:
//                    {status, body}            canned reply (body object or raw string)
//                    {real:true, epoch, name, token}  real auth, then override 200 fields
//                                              (epoch:null drops connEpoch; epoch may be any JSON value)
//                    {real:true, delayMs}      real handling (e.g. a claim COMMITS), then wait
//                                              before replying (commit-then-timeout tests)
//                    {real:true, commitDelayMs} wait BEFORE the real handling: the claim
//                                              commits after the client may have timed out
//                    {real:true, provision:false}  claim: bind, but leave the tunnel token NULL
//                    {hangMs}                  wait then reply 503 (client timeout tests)
//   /__ctl/contract {bound, claim}            T72 server contract (both default true):
//                                              bound: token 503 for a bound-but-unprovisioned
//                                                device carries top-level "bound": true (C3)
//                                              claim: idempotent replay (C1) + 400 bodies
//                                                {"error":"code_invalid"} (terminal) vs
//                                                {"error":"auth_failed"} (C2)
//                                              false emulates today's server (uniform 400,
//                                              no replay, no "bound")
//   /__ctl/code    {code, name, ttlMs?}       add a valid pairing code (optional expiry)
//   /__ctl/reprovision {deviceId, afterFetches}  C3: the Nth "bound" token fetch provisions
//                                              the tunnel (token = tok-<id>-reprov)
// Claims for the same code are serialised (as the DB burn is). Events
// {ep:"commit"} (a claim bound a device) and {ep:"client-gone"} (the
// client hung up before the reply) are logged too.
//   /__ctl/forget-staged                      drop every staged key (sweep)
//   /__ctl/revoke  {deviceId}                 delete the bound row
//   /__ctl/set     {deviceId, epoch?, name?, token?}
//   /__ctl/throttle {ms}                      delay every unscripted reply
//   /__ctl/state                              dump state
// Every device-API request is appended to <dir>/requests.jsonl.
//
//   node stub-api.mjs <dir>     (writes <dir>/port when listening)

import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const dir = process.argv[2];
if (!dir) throw new Error("usage: node stub-api.mjs <dir>");
const logFile = path.join(dir, "requests.jsonl");

const staged = new Map(); // deviceId -> pubkey b64url
const bound = new Map(); // deviceId -> {pub, token, name, epoch}
const challenges = new Map(); // deviceId -> Set
const codes = new Map(); // code -> {name, claimed, claimedBy, expiresAt}
const scripts = new Map(); // endpoint -> [entries]
const reprovision = new Map(); // deviceId -> bound token fetches left
const inflight = new Map(); // code -> promise of the claim in flight
let throttleMs = 0;
let contractBound = true;
let contractClaim = true;

const LEGACY_400 = { error: "Invalid or expired pairing code" };
const logEvent = (e) => fs.appendFileSync(logFile, JSON.stringify({ t: Date.now(), ...e }) + "\n");

const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const b64u = (buf) => buf.toString("base64url");
const fromB64u = (s) => Buffer.from(s, "base64url");

function verifySig(pub, challenge, signature) {
  try {
    const raw = fromB64u(pub);
    const sig = fromB64u(signature);
    if (raw.length !== 32 || sig.length !== 64) return false;
    const key = crypto.createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: "der", type: "spki" });
    return crypto.verify(null, fromB64u(challenge), key, sig);
  } catch {
    return false;
  }
}

function consume(deviceId, challenge) {
  const set = challenges.get(deviceId);
  if (!set || !set.has(challenge)) return false;
  set.delete(challenge);
  return true;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function real(endpoint, body) {
  switch (endpoint) {
    case "register": {
      const pk = typeof body.publicKey === "string" ? body.publicKey : "";
      if (!/^[A-Za-z0-9_-]{43}$/.test(pk)) return [400, { error: "bad key" }];
      const id = crypto.randomUUID();
      staged.set(id, pk);
      return [200, { deviceId: id }];
    }
    case "challenge": {
      if (!body.deviceId) return [400, { error: "deviceId is required" }];
      const c = b64u(crypto.randomBytes(32));
      if (!challenges.has(body.deviceId)) challenges.set(body.deviceId, new Set());
      challenges.get(body.deviceId).add(c);
      return [200, { challenge: c }];
    }
    case "claim": {
      const code = String(body.code || "").toUpperCase();
      const id = body.deviceId;
      const c = codes.get(code);
      const ok200 = (dev) => [200, { deviceId: id, name: dev.name, hostname: dev.token ? `${id}.litgui.test` : null }];
      // C1: replay of a claim THIS device already won -- checked before
      // expiry; authenticated against the BOUND key (staging is gone).
      if (contractClaim && c && c.claimed && c.claimedBy === id && bound.has(id)) {
        const dev = bound.get(id);
        const authOk = verifySig(dev.pub, body.challenge, body.signature) && consume(id, body.challenge);
        return authOk ? ok200(dev) : [400, { error: "auth_failed" }];
      }
      const pub = staged.get(id);
      const sigOk = !!pub && verifySig(pub, body.challenge, body.signature);
      const fresh = consume(id, body.challenge);
      if (!pub || !sigOk || !fresh) return [400, contractClaim ? { error: "auth_failed" } : LEGACY_400];
      const expired = c && c.expiresAt && Date.now() > c.expiresAt;
      // C2: unknown, expired-and-unused, or consumed by another device.
      if (!c || c.claimed || expired) return [400, contractClaim ? { error: "code_invalid" } : LEGACY_400];
      c.claimed = true;
      c.claimedBy = id;
      staged.delete(id);
      bound.set(id, { pub, token: `tok-${id}`, name: c.name, epoch: 0 });
      logEvent({ ep: "commit", deviceId: id });
      return ok200(bound.get(id));
    }
    case "token": {
      const dev = bound.get(body.deviceId);
      if (!dev) return [401, { error: "Unauthorized" }];
      if (!verifySig(dev.pub, body.challenge, body.signature)) return [401, { error: "Unauthorized" }];
      if (!consume(body.deviceId, body.challenge)) return [401, { error: "Unauthorized" }];
      if (!dev.token) {
        // C3: re-attempt provisioning (here: after N fetches).
        if (reprovision.has(body.deviceId)) {
          const left = reprovision.get(body.deviceId) - 1;
          if (left <= 0) {
            reprovision.delete(body.deviceId);
            dev.token = `tok-${body.deviceId}-reprov`;
          } else {
            reprovision.set(body.deviceId, left);
          }
        }
      }
      if (!dev.token) {
        return [503, contractBound ? { error: "Tunnel not provisioned", bound: true } : { error: "Tunnel not provisioned" }];
      }
      return [200, { tunnelToken: dev.token, name: dev.name, connEpoch: dev.epoch }];
    }
  }
  return [404, { error: "not found" }];
}

// Claims for one code run one at a time (the DB burn serialises them).
async function respond(endpoint, body) {
  if (endpoint !== "claim") return respondOne(endpoint, body);
  const code = String(body.code || "").toUpperCase();
  const prev = inflight.get(code) || Promise.resolve();
  let done;
  const mine = new Promise((r) => (done = r));
  inflight.set(code, prev.then(() => mine));
  await prev;
  try {
    return await respondOne(endpoint, body);
  } finally {
    done();
  }
}

async function respondOne(endpoint, body) {
  const queue = scripts.get(endpoint);
  const entry = queue && queue.length ? queue.shift() : null;
  if (!entry) {
    if (throttleMs) await sleep(throttleMs);
    return real(endpoint, body);
  }
  if (entry.hangMs) {
    await sleep(entry.hangMs);
    return [503, { error: "hung" }];
  }
  if (entry.real) {
    if (entry.commitDelayMs) await sleep(entry.commitDelayMs);
    const [status, out] = real(endpoint, body);
    if (endpoint === "claim" && status === 200 && entry.provision === false) {
      bound.get(body.deviceId).token = null;
    }
    if (entry.delayMs) await sleep(entry.delayMs);
    if (status !== 200) return [status, out];
    if ("epoch" in entry) {
      if (entry.epoch === null) delete out.connEpoch;
      else out.connEpoch = entry.epoch;
    }
    if ("name" in entry) out.name = entry.name;
    if ("token" in entry) out.tunnelToken = entry.token;
    return [200, out];
  }
  return [entry.status, entry.body ?? {}];
}

function send(res, status, body) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(text);
}

const server = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", async () => {
    let body = {};
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      body = { __raw: raw };
    }
    const url = new URL(req.url, "http://stub");
    if (url.pathname.startsWith("/__ctl/")) {
      const op = url.pathname.slice(7);
      if (op === "code") {
        codes.set(String(body.code).toUpperCase(), {
          name: body.name ?? "Test Device", claimed: false, claimedBy: null,
          expiresAt: body.ttlMs ? Date.now() + body.ttlMs : 0,
        });
      }
      else if (op === "script") scripts.set(body.endpoint, (scripts.get(body.endpoint) || []).concat(body.responses));
      else if (op === "forget-staged") staged.clear();
      else if (op === "revoke") bound.delete(body.deviceId);
      else if (op === "set") {
        const d = bound.get(body.deviceId);
        if (d) for (const k of ["epoch", "name", "token"]) if (k in body) d[k] = body[k];
      } else if (op === "throttle") throttleMs = Number(body.ms) || 0;
      else if (op === "contract") {
        if ("bound" in body) contractBound = body.bound !== false;
        if ("claim" in body) contractClaim = body.claim !== false;
      } else if (op === "reprovision") reprovision.set(body.deviceId, Number(body.afterFetches) || 1);
      return send(res, 200, {
        staged: [...staged.keys()],
        stagedKeys: Object.fromEntries(staged),
        bound: Object.fromEntries([...bound].map(([k, v]) => [k, { ...v }])),
        pending: Object.fromEntries([...scripts].map(([k, v]) => [k, v.length])),
      });
    }
    const m = /^\/api\/devices\/(register|challenge|claim|token)$/.exec(url.pathname);
    if (req.method !== "POST" || !m) return send(res, 404, { error: "not found" });
    res.on("close", () => {
      if (!res.writableEnded) logEvent({ ep: "client-gone", of: m[1], deviceId: body.deviceId });
    });
    const [status, out] = await respond(m[1], body);
    fs.appendFileSync(logFile, JSON.stringify({ t: Date.now(), ep: m[1], status, req: body }) + "\n");
    send(res, status, out);
  });
});

server.listen(0, "127.0.0.1", () => {
  fs.writeFileSync(path.join(dir, "port"), String(server.address().port));
});
