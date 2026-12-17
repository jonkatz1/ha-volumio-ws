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
//                    {real:true, provision:false}  claim: bind, but leave the tunnel token NULL
//                    {hangMs}                  wait then reply 503 (client timeout tests)
//   /__ctl/contract {bound}                   token 503 for a bound-but-unprovisioned device
//                                              carries "bound":true (default, the T72 contract);
//                                              bound:false emulates the pre-contract server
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
const codes = new Map(); // code -> {name, claimed}
const scripts = new Map(); // endpoint -> [entries]
let throttleMs = 0;
let contractBound = true;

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
      const c = codes.get(code);
      const pub = staged.get(body.deviceId);
      const sigOk = !!pub && verifySig(pub, body.challenge, body.signature);
      const fresh = consume(body.deviceId, body.challenge);
      if (!c || c.claimed || !pub || !sigOk || !fresh) return [400, { error: "Invalid or expired pairing code" }];
      c.claimed = true;
      staged.delete(body.deviceId);
      bound.set(body.deviceId, { pub, token: `tok-${body.deviceId}`, name: c.name, epoch: 0 });
      return [200, { deviceId: body.deviceId, name: c.name, hostname: `${body.deviceId}.litgui.test` }];
    }
    case "token": {
      const dev = bound.get(body.deviceId);
      if (!dev) return [401, { error: "Unauthorized" }];
      if (!verifySig(dev.pub, body.challenge, body.signature)) return [401, { error: "Unauthorized" }];
      if (!consume(body.deviceId, body.challenge)) return [401, { error: "Unauthorized" }];
      if (!dev.token) {
        return [503, contractBound ? { error: "Tunnel not provisioned", bound: true } : { error: "Tunnel not provisioned" }];
      }
      return [200, { tunnelToken: dev.token, name: dev.name, connEpoch: dev.epoch }];
    }
  }
  return [404, { error: "not found" }];
}

async function respond(endpoint, body) {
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
      if (op === "code") codes.set(String(body.code).toUpperCase(), { name: body.name ?? "Test Device", claimed: false });
      else if (op === "script") scripts.set(body.endpoint, (scripts.get(body.endpoint) || []).concat(body.responses));
      else if (op === "forget-staged") staged.clear();
      else if (op === "revoke") bound.delete(body.deviceId);
      else if (op === "set") {
        const d = bound.get(body.deviceId);
        if (d) for (const k of ["epoch", "name", "token"]) if (k in body) d[k] = body[k];
      } else if (op === "throttle") throttleMs = Number(body.ms) || 0;
      else if (op === "contract") contractBound = body.bound !== false;
      return send(res, 200, {
        staged: [...staged.keys()],
        stagedKeys: Object.fromEntries(staged),
        bound: Object.fromEntries([...bound].map(([k, v]) => [k, { ...v }])),
        pending: Object.fromEntries([...scripts].map(([k, v]) => [k, v.length])),
      });
    }
    const m = /^\/api\/devices\/(register|challenge|claim|token)$/.exec(url.pathname);
    if (req.method !== "POST" || !m) return send(res, 404, { error: "not found" });
    const [status, out] = await respond(m[1], body);
    fs.appendFileSync(logFile, JSON.stringify({ t: Date.now(), ep: m[1], status, req: body }) + "\n");
    send(res, status, out);
  });
});

server.listen(0, "127.0.0.1", () => {
  fs.writeFileSync(path.join(dir, "port"), String(server.address().port));
});
