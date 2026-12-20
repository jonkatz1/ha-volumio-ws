// Stub of the litgui.com device API for the tunnel-wrapper harness.
//
// Models functions/api/devices/* (T69) PLUS the T72 server contract
// C1-C4 (default on; /__ctl/contract turns parts off to emulate today's
// server):
//   register  {publicKey}  -> 200 {deviceId} (server-minted UUID; staged key)
//   challenge {deviceId}   -> 200 {challenge, origin, store} (32 B b64url, single use,
//                             TTL; origin = the configured signing origin, T72 round 7 /
//                             T69 round 4 handshake; /__ctl/auth advertise: false
//                             omits it as a pre-round-4 server does; store = this
//                             stub's data-store id, T72 round 8 / T69 round 5:
//                             43-char b64url of 32 random bytes, fixed for the
//                             stub's life; /__ctl/auth store: "<id>" replaces it
//                             (a different database), store: null omits it)
//   Signatures (decision 10, T72-DESIGN.md §14): "sig":"v1" -> Ed25519 over
//     "litgui-device-auth-v1" 0x00 origin 0x00 purpose 0x00 deviceId 0x00
//     challenge-bytes, origin = this server's CONFIGURED origin (default
//     http://127.0.0.1:<port>, never the request's Host), purpose = the
//     endpoint (claim|token), deviceId = the body's; sig absent -> v0 (raw
//     challenge bytes) only while v0 is accepted (env STUB_ACCEPT_V0=1 or
//     /__ctl/auth); any other sig value -> auth failure.
//   claim     {code,deviceId,challenge,signature,sig}
//     auth first: signature over a fresh, unexpired challenge, verified
//     against the BOUND key if the device is bound, else the STAGED key
//       fail -> 400 {"error":"auth_failed"}                (C2, retryable)
//     C1: the binding stores HMAC(secret, normalised code). A bound device
//       whose binding MAC matches -> the original 200, read-only, whether
//       or not the code row still exists (sweep) or was reissued.
//       Bound device, other code -> 400 {"error":"code_invalid"}.
//     staged device: code unknown / expired / consumed / owner unverified
//       -> 400 {"error":"code_invalid"} (byte-identical; no burn)  (C2)
//     else the request holds THAT ISSUANCE of the code (row identity) and
//       burns + binds atomically; the burn condition is evaluated at
//       commit time: same issuance, unclaimed, unexpired, owner verified,
//       device still staged. A 0-row burn re-reads: 200 only if the
//       device is bound with a key and its MAC matches, else code_invalid.
//       -> 200 {deviceId, name, hostname: "<id>.litgui.test" | null}
//   token     {deviceId,challenge,signature}
//     -> 200 {tunnelToken,name,connEpoch, + the T73 AI fields (/__ctl/ai)} | 401 uniform
//     C3: bound, no tunnel -> a provisioning attempt only when the device's
//       rate limit allows; 503 {"error":"Tunnel not provisioned","bound":true}
//       + Retry-After (s until the next eligible attempt)
//     T71 B-1: a bound device whose access is suspended (/__ctl/access) ->
//       402 {"error":"Remote access suspended","code":<access>,"lapsed":true}
//       + Retry-After (default 840), AFTER signature verification and
//       challenge consumption (and the revoke 401s) and BEFORE provisioning
//   C4: a fault injected at challenge consumption (after the signature
//     verified) throws -> the middleware's 503
//       {"error":"Service temporarily unavailable"} + Retry-After: 5
//
// Test control (JSON POST bodies):
//   /__ctl/code    {code, name, ttlMs?, unverified?}  issue a code. Decision 9: a
//                                              text is never reissued -- every issued
//                                              text is tombstoned; issuing it again
//                                              -> 409 {"error":"tombstoned"}, no change
//   /__ctl/verify  {code}                     mark the code's owner verified
//   /__ctl/sweep-codes                        delete every consumed code row (the
//                                              tombstone stays)
//   /__ctl/auth    {origin?, v0?, advertise?, store?, verifierStore?} configured
//                                              device-auth origin; v0 accepted; advertise
//                                              false = challenge 200 without origin; store =
//                                              advertised store id (null = omitted);
//                                              verifierStore = the store claim/token check
//                                              an echoed "store" against (null = store)
//   claim/token store echo: body "store" malformed or != this database's store
//     -> generic 503 + Retry-After 5 before auth; absent -> unchanged
//   /__ctl/script  {endpoint, responses:[...], replace?} queue overrides (replace: drop the
//                                              queued ones first); entries:
//                    {status, body, headers?}  canned reply (body object or raw string)
//                    {real:true, epoch, name, token}  real handling, then override 200 fields
//                    {real:true, delayMs}      real handling (a claim COMMITS), then delay the reply
//                    {real:true, commitDelayMs} claim: checks at arrival, then the burn
//                                              runs commitDelayMs later (event
//                                              {ep:"claim-held"} once held); other
//                                              endpoints: delay before handling
//                    {real:true, provision:false}  claim: bind without a tunnel
//                    {hangMs}                  wait then reply 503
//   /__ctl/contract {bound, claim}            false = today's server (no "bound" field /
//                                              uniform 400, no replay)
//   /__ctl/provisioning {deviceId, afterAttempts, intervalMs}  C3: provisioning succeeds
//                                              on the Nth ELIGIBLE attempt; attempts are
//                                              eligible at most once per intervalMs
//   /__ctl/challenge-ttl {ms}                 challenge lifetime (default 120000)
//   /__ctl/fault   {consume: n, batch: m}     the next n challenge consumptions / m claim
//                                              burn+bind batches throw (C4)
//   /__ctl/access  {deviceId, access, retryAfter?}  T71 B-1: "subscription_required" |
//                                              "device_limit" (any other string passes through as
//                                              the code) suspends the device's token fetches (402
//                                              lapsed); "ok" clears it. retryAfter null = no header
//   /__ctl/owner   {code, canAdd}             T71 B-1: canAdd false = the code's owner may not add a
//                                              device (lapsed / at the limit): a staged claim of it
//                                              answers the byte-identical 400 code_invalid and the
//                                              code is expired (tombstone kept), as the server's
//                                              claim batch does
//   /__ctl/forget-staged, /__ctl/revoke {deviceId}, /__ctl/set {deviceId, epoch?, name?, token?},
//   /__ctl/throttle {ms}, /__ctl/state
//   /__ctl/ai      {mode?, fields?}          T73 §4.1: the token 200's AI fields. mode "on"
//                                              (default) mints aiToken (HS256, K_ai), aiTokenExp,
//                                              aiRouteKey / aiRouteKeyNext (today / tomorrow,
//                                              UTC), aiOwner (the code's owner), aiPairEpoch
//                                              (bind time, unix s), aiIat; "off" = a mint failure
//                                              (200 without the AI fields, fail-soft); fields =
//                                              overrides merged into the minted ones (null drops
//                                              a field). Every token answer carries
//                                              Cache-Control: no-store.
// Every device-API request is appended to <dir>/requests.jsonl, plus events
// {ep:"commit"} (a claim bound a device) and {ep:"client-gone"} (the client
// hung up before the reply).
//
//   node stub-api.mjs <dir>     (writes <dir>/port when listening)

import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const dir = process.argv[2];
if (!dir) throw new Error("usage: node stub-api.mjs <dir>");
const logFile = path.join(dir, "requests.jsonl");

// The contract's ONE code normalisation (lookup, stored MAC, replay MAC):
// delete every character outside ASCII [A-Za-z0-9], then ASCII-uppercase;
// valid iff 1-32 characters ("" = invalid).
const normCode = (s) => {
  const n = String(s ?? "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  return n.length >= 1 && n.length <= 32 ? n : "";
};
// Dedicated replay-MAC secret with a domain-separation label.
const SECRET = crypto.randomBytes(32);
// T73 §4.1: the environment's JWT_SECRET for the AI fields.
const JWT_SECRET = crypto.randomBytes(32);
let aiMode = "on";
let aiOverrides = {};
const hmac = (key, msg) => crypto.createHmac("sha256", key).update(msg).digest();
const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);
// aiRouteKey(D) = HMAC-SHA256(JWT_SECRET, "litgui-ai-route-v1" 0 DEVICE_AUTH_ORIGIN 0 deviceId 0 D)
const aiRouteKey = (deviceId, day) => hmac(JWT_SECRET, `litgui-ai-route-v1\0${authOrigin}\0${deviceId}\0${day}`).toString("hex");
function aiFields(deviceId, dev) {
  if (aiMode === "off") return {};
  const iat = Math.floor(Date.now() / 1000);
  const kai = hmac(JWT_SECRET, `litgui-device-ai-v1\0${authOrigin}`);
  const seg = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const unsigned = `${seg({ alg: "HS256", typ: "JWT" })}.${seg({ iss: authOrigin, aud: "litgui-device-ai", sub: deviceId, iat, exp: iat + 1800 })}`;
  const out = {
    aiToken: `${unsigned}.${hmac(kai, unsigned).toString("base64url")}`,
    aiTokenExp: iat + 1800,
    aiRouteKey: aiRouteKey(deviceId, utcDay(Date.now())),
    aiRouteKeyNext: aiRouteKey(deviceId, utcDay(Date.now() + 86400000)),
    aiOwner: dev.owner,
    aiPairEpoch: dev.pairEpoch,
    aiIat: iat,
  };
  for (const [k, v] of Object.entries(aiOverrides)) {
    if (v === null) delete out[k];
    else out[k] = v;
  }
  return out;
}
const codeMac = (code) => crypto.createHmac("sha256", SECRET).update("litgui-claim-replay-v1\0" + code).digest("hex");

const staged = new Map(); // deviceId -> pubkey b64url
const bound = new Map(); // deviceId -> {pub, token, name, epoch, codeMac}
const challenges = new Map(); // deviceId -> Map(challenge -> expiresAt)
const codes = new Map(); // code -> {iid, name, claimed, claimedBy, expiresAt, unverified}
const tombstones = new Set(); // every normalised code text ever issued (decision 9)
let issuance = 0;
let batchFaults = 0;
const scripts = new Map(); // endpoint -> [entries]
const provisioning = new Map(); // deviceId -> {left, intervalMs, last}
const access = new Map(); // T71: deviceId -> {access, retryAfter} (suspended token fetches)
let throttleMs = 0;
let challengeTtlMs = 120000;
let consumeFaults = 0;
let contractBound = true;
let contractClaim = true;
let authOrigin = ""; // set once listening: http://127.0.0.1:<port>
let acceptV0 = process.env.STUB_ACCEPT_V0 === "1";
let advertiseOrigin = true;
let storeId = crypto.randomBytes(32).toString("base64url");
// The store the claim/token handlers compare an echoed "store" against
// (null = storeId). A different value models split routing: challenge
// served by one database, claim/token by another.
let verifierStore = null;
// Store echo (T72 round 9 / T69 round 6): a claim or token body carrying
// "store" that is malformed or differs from this database's store gets
// the generic 503 BEFORE signature verification or challenge
// consumption -- never a 400/401. Absent: unchanged (older wrappers).
// As production (lib/device-auth.js storeEchoMismatch): only a non-null,
// non-array object can carry the member; primitives and arrays have none.
const STORE_RE = /^[A-Za-z0-9_-]{16,128}$/;
const isObject = (b) => b !== null && typeof b === "object" && !Array.isArray(b);
const requireStoreEcho = (body) => {
  if (!isObject(body) || !Object.hasOwn(body, "store")) return;
  const own = verifierStore ?? storeId;
  if (typeof body.store !== "string" || !STORE_RE.test(body.store) || body.store !== own) {
    throw new Fault("store mismatch");
  }
};
// Claim/token body admission, as production (claim.js / token.js): the
// origin check (503) comes first, then invalid JSON -> 400 "Invalid
// JSON"; a JSON value that is not an object (number, string, boolean,
// null, array) has no fields: claim -> 400 auth_failed, token -> 400
// "deviceId is required". null = admitted (an object).
function admission(endpoint, body, badJson) {
  if (endpoint !== "claim" && endpoint !== "token") return null;
  if (!badJson && isObject(body)) return null;
  if (!ORIGIN_RE.test(authOrigin)) return [503, MIDDLEWARE_503, { "Retry-After": "5" }];
  if (badJson) return [400, { error: "Invalid JSON" }];
  return endpoint === "claim" ? [400, AUTH_FAILED] : [400, { error: "deviceId is required" }];
}
// T69 round 4: an unset or malformed configured origin is a configuration
// failure -> generic 503 on challenge, claim and token, never 401 (http
// allowed here only because the stub listens on plain http).
const ORIGIN_RE = /^https?:\/\/[A-Za-z0-9.-]+(:[0-9]{1,5})?$/;
const requireOrigin = () => {
  if (!ORIGIN_RE.test(authOrigin)) throw new Fault("DEVICE_AUTH_ORIGIN invalid");
};

const LEGACY_400 = { error: "Invalid or expired pairing code" };
const CODE_INVALID = { error: "code_invalid" };
const AUTH_FAILED = { error: "auth_failed" };
const MIDDLEWARE_503 = { error: "Service temporarily unavailable" };
class Fault extends Error {}

const logEvent = (e) => fs.appendFileSync(logFile, JSON.stringify({ t: Date.now(), ...e }) + "\n");
const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const b64u = (buf) => buf.toString("base64url");
const fromB64u = (s) => Buffer.from(s, "base64url");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The signed bytes for this request and endpoint purpose, or null (no
// acceptable signature version). v1 is the transcript; v0 the bare
// challenge bytes, only while v0 is accepted.
function signedMessage(body, purpose) {
  if (typeof body.challenge !== "string" || typeof body.deviceId !== "string") return null;
  const ch = fromB64u(body.challenge);
  if (body.sig === undefined) return acceptV0 ? ch : null;
  if (body.sig !== "v1") return null;
  return Buffer.concat([Buffer.from(`litgui-device-auth-v1\0${authOrigin}\0${purpose}\0${body.deviceId}\0`, "utf8"), ch]);
}

function verifySig(pub, body, purpose) {
  try {
    const msg = signedMessage(body, purpose);
    if (!msg) return false;
    const raw = fromB64u(pub);
    const sig = fromB64u(body.signature);
    if (raw.length !== 32 || sig.length !== 64) return false;
    const key = crypto.createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: "der", type: "spki" });
    return crypto.verify(null, msg, key, sig);
  } catch {
    return false;
  }
}

// Single use, TTL enforced; may throw (C4 fault injection).
function consume(deviceId, challenge) {
  if (consumeFaults > 0) {
    consumeFaults--;
    throw new Fault("challenge store unavailable");
  }
  const m = challenges.get(deviceId);
  if (!m || !m.has(challenge)) return false;
  const exp = m.get(challenge);
  m.delete(challenge);
  return Date.now() <= exp;
}

// Signature against the bound key (if bound) else the staged key, then a
// fresh challenge. Returns the key's origin ("bound"|"staged") or null.
function authenticate(id, body) {
  const dev = bound.get(id);
  const pub = dev ? dev.pub : staged.get(id);
  if (!pub || !verifySig(pub, body, "claim")) return null;
  if (!consume(id, body.challenge)) return null;
  return dev ? "bound" : "staged";
}

function claimBody(id) {
  const dev = bound.get(id);
  return { deviceId: id, name: dev.name, hostname: dev.token ? `${id}.litgui.test` : null };
}

function real(endpoint, body, entry) {
  switch (endpoint) {
    case "register": {
      const pk = typeof body.publicKey === "string" ? body.publicKey : "";
      if (!/^[A-Za-z0-9_-]{43}$/.test(pk)) return [400, { error: "bad key" }];
      const id = crypto.randomUUID();
      staged.set(id, pk);
      return [200, { deviceId: id }];
    }
    case "challenge": {
      requireOrigin();
      // T69 round 4: a UUID-shaped deviceId only (no existence check).
      if (typeof body.deviceId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(body.deviceId)) {
        return [400, { error: "deviceId is required" }];
      }
      const c = b64u(crypto.randomBytes(32));
      if (!challenges.has(body.deviceId)) challenges.set(body.deviceId, new Map());
      challenges.get(body.deviceId).set(c, Date.now() + challengeTtlMs);
      const out = { challenge: c };
      if (advertiseOrigin) out.origin = authOrigin;
      if (storeId !== null) out.store = storeId;
      return [200, out];
    }
    case "claim": {
      const r = claimCheck(body);
      return r.reply || claimCommit(r.held, entry);
    }
    case "token": {
      requireOrigin();
      requireStoreEcho(body);
      const dev = bound.get(body.deviceId);
      if (!dev) return [401, { error: "Unauthorized" }];
      if (!verifySig(dev.pub, body, "token")) return [401, { error: "Unauthorized" }];
      if (!consume(body.deviceId, body.challenge)) return [401, { error: "Unauthorized" }];
      // T71 B-1: suspended -> 402 lapsed, after the proof, before provisioning.
      const acc = access.get(body.deviceId);
      if (acc) {
        return [402, { error: "Remote access suspended", code: acc.access, lapsed: true },
          acc.retryAfter === null ? undefined : { "Retry-After": String(acc.retryAfter) }];
      }
      if (!dev.token) {
        // C3: provisioning attempt only when the per-device limit allows.
        // T69 round 3: one provisioning attempt per device per 60 s.
        let retryAfter = 60;
        const pv = provisioning.get(body.deviceId);
        if (pv) {
          const now = Date.now();
          if (now - pv.last >= pv.intervalMs) {
            pv.last = now;
            pv.left--;
            logEvent({ ep: "provision-attempt", deviceId: body.deviceId });
            if (pv.left <= 0) {
              provisioning.delete(body.deviceId);
              dev.token = `tok-${body.deviceId}-reprov`;
            }
          }
          if (provisioning.has(body.deviceId)) retryAfter = Math.max(1, Math.ceil((pv.last + pv.intervalMs - now) / 1000));
        }
        if (!dev.token) {
          return contractBound
            ? [503, { error: "Tunnel not provisioned", bound: true }, { "Retry-After": String(retryAfter) }]
            : [503, { error: "Tunnel not provisioned" }];
        }
      }
      return [200, { tunnelToken: dev.token, name: dev.name, connEpoch: dev.epoch, ...aiFields(body.deviceId, dev) }];
    }
  }
  return [404, { error: "not found" }];
}

const usable = (c) => !c.claimed && !c.unverified && !(c.expiresAt && Date.now() > c.expiresAt);

// Claim, request-start half: auth, replay, code classification. Returns
// {reply} (final) or {held} = the issuance this request may burn.
function claimCheck(body) {
  requireOrigin();
  requireStoreEcho(body);
  const code = normCode(body.code);
  const id = body.deviceId;
  if (!contractClaim) {
    // Today's server: staged key only, uniform 400, no replay.
    const pub = staged.get(id);
    const ok = !!pub && verifySig(pub, body, "claim") && consume(id, body.challenge);
    const c = codes.get(code);
    if (!ok || !c || !usable(c)) return { reply: [400, LEGACY_400] };
    return { held: { code, id, pub, row: c, legacy: true } };
  }
  const how = authenticate(id, body);
  if (!how) return { reply: [400, AUTH_FAILED] };
  if (how === "bound") {
    // C1: read-only replay, independent of the code row.
    return { reply: bound.get(id).codeMac === codeMac(code) ? [200, claimBody(id)] : [400, CODE_INVALID] };
  }
  const c = code ? codes.get(code) : undefined;
  if (!c || !usable(c)) return { reply: [400, CODE_INVALID] };
  return { held: { code, id, pub: staged.get(id), row: c } };
}

// Claim, commit half: ONE atomic step (synchronous). The burn condition
// is evaluated NOW, against the issuance held since request start:
//   UPDATE codes SET claimed=1 WHERE iid=:held AND claimed=0
//     AND expires_at > :now AND owner verified  (+ device still staged)
// 0 rows -> re-read: 200 only if this device is bound with a key and the
// presented code's MAC, else code_invalid. May throw (C4 batch fault).
function claimCommit(h, entry) {
  if (batchFaults > 0) {
    batchFaults--;
    throw new Fault("claim batch failed");
  }
  const c = h.row;
  // T71 B-1: the server's claim batch first expires a live issuance whose
  // owner may not add a device; the burn then fails (code_invalid).
  if (!h.legacy && codes.get(h.code) === c && usable(c) && c.ownerBlocked) c.expiresAt = Date.now() - 1;
  if (codes.get(h.code) === c && usable(c) && h.pub && staged.get(h.id) === h.pub) {
    c.claimed = true;
    c.claimedBy = h.id;
    staged.delete(h.id);
    const provisioned = !(entry && entry.provision === false);
    bound.set(h.id, {
      pub: h.pub, token: provisioned ? `tok-${h.id}` : null, name: c.name, epoch: 0, codeMac: codeMac(h.code),
      owner: c.owner, pairEpoch: Math.floor(Date.now() / 1000),
    });
    logEvent({ ep: "commit", deviceId: h.id, iid: c.iid });
    return [200, claimBody(h.id)];
  }
  const dev = bound.get(h.id);
  if (!h.legacy && dev && dev.pub && dev.codeMac === codeMac(h.code)) return [200, claimBody(h.id)];
  return [400, h.legacy ? LEGACY_400 : CODE_INVALID];
}

function realSafe(endpoint, body, entry) {
  try {
    return real(endpoint, body, entry);
  } catch (e) {
    if (e instanceof Fault) return [503, MIDDLEWARE_503, { "Retry-After": "5" }];
    throw e;
  }
}

async function respond(endpoint, body) {
  const queue = scripts.get(endpoint);
  const entry = queue && queue.length ? queue.shift() : null;
  if (!entry) {
    if (throttleMs) await sleep(throttleMs);
    return realSafe(endpoint, body, null);
  }
  if (entry.hangMs) {
    await sleep(entry.hangMs);
    return [503, { error: "hung" }];
  }
  if (entry.real) {
    let result;
    if (entry.commitDelayMs && endpoint === "claim") {
      // Checks at arrival, burn later: the held issuance, not the code
      // text, is what the delayed burn may take.
      let r;
      try {
        r = claimCheck(body);
      } catch (e) {
        if (!(e instanceof Fault)) throw e;
        r = { reply: [503, MIDDLEWARE_503, { "Retry-After": "5" }] };
      }
      if (r.reply) result = r.reply;
      else {
        logEvent({ ep: "claim-held", deviceId: r.held.id, iid: r.held.row.iid });
        await sleep(entry.commitDelayMs);
        try {
          result = claimCommit(r.held, entry);
        } catch (e) {
          if (!(e instanceof Fault)) throw e;
          result = [503, MIDDLEWARE_503, { "Retry-After": "5" }];
        }
      }
    } else {
      if (entry.commitDelayMs) await sleep(entry.commitDelayMs);
      result = realSafe(endpoint, body, entry);
    }
    const [status, out, headers] = result;
    if (entry.delayMs) await sleep(entry.delayMs);
    if (status !== 200) return [status, out, headers];
    if ("epoch" in entry) {
      if (entry.epoch === null) delete out.connEpoch;
      else out.connEpoch = entry.epoch;
    }
    if ("name" in entry) out.name = entry.name;
    if ("token" in entry) out.tunnelToken = entry.token;
    return [200, out, headers];
  }
  return [entry.status, entry.body ?? {}, entry.headers, { chunked: !!entry.chunked }];
}

// chunked: no Content-Length (a length-less body, sent in two writes).
function send(res, status, body, headers, opts) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  if (opts && opts.chunked) {
    res.writeHead(status, { "Content-Type": "application/json", "Transfer-Encoding": "chunked", ...(headers || {}) });
    const half = Math.floor(text.length / 2);
    res.write(text.slice(0, half));
    res.end(text.slice(half));
    return;
  }
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text), ...(headers || {}) });
  res.end(text);
}

const server = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", async () => {
    let body = {};
    // (an empty body is invalid JSON to production's request.json())
    let badJson = !raw;
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      body = { __raw: raw };
      badJson = true;
    }
    const url = new URL(req.url, "http://stub");
    if (url.pathname.startsWith("/__ctl/")) {
      const op = url.pathname.slice(7);
      if (op === "code") {
        const n = normCode(body.code);
        if (tombstones.has(n)) return send(res, 409, { error: "tombstoned" });
        tombstones.add(n);
        codes.set(n, {
          iid: ++issuance, name: body.name ?? "Test Device", claimed: false, claimedBy: null, owner: crypto.randomUUID(),
          expiresAt: body.ttlMs ? Date.now() + body.ttlMs : 0, unverified: !!body.unverified,
        });
      } else if (op === "verify") {
        const c = codes.get(normCode(body.code));
        if (c) c.unverified = false;
      } else if (op === "sweep-codes") {
        for (const [k, v] of codes) if (v.claimed) codes.delete(k);
      } else if (op === "script") {
        scripts.set(body.endpoint, (body.replace ? [] : scripts.get(body.endpoint) || []).concat(body.responses));
      }
      else if (op === "access") {
        if (body.access === "ok") access.delete(body.deviceId);
        else access.set(body.deviceId, { access: String(body.access), retryAfter: body.retryAfter === undefined ? 840 : body.retryAfter });
      } else if (op === "owner") {
        const c = codes.get(normCode(body.code));
        if (c) c.ownerBlocked = body.canAdd === false;
      }
      else if (op === "ai") {
        if ("mode" in body) aiMode = body.mode === "off" ? "off" : "on";
        aiOverrides = body.fields && typeof body.fields === "object" ? body.fields : {};
      }
      else if (op === "forget-staged") staged.clear();
      else if (op === "revoke") bound.delete(body.deviceId);
      else if (op === "set") {
        const d = bound.get(body.deviceId);
        if (d) for (const k of ["epoch", "name", "token"]) if (k in body) d[k] = body[k];
      } else if (op === "throttle") throttleMs = Number(body.ms) || 0;
      else if (op === "contract") {
        if ("bound" in body) contractBound = body.bound !== false;
        if ("claim" in body) contractClaim = body.claim !== false;
      } else if (op === "provisioning") {
        provisioning.set(body.deviceId, { left: Number(body.afterAttempts) || 1, intervalMs: Number(body.intervalMs) || 0, last: 0 });
      } else if (op === "challenge-ttl") challengeTtlMs = Number(body.ms) || 120000;
      else if (op === "auth") {
        if ("origin" in body) authOrigin = String(body.origin);
        if ("v0" in body) acceptV0 = body.v0 === true;
        if ("advertise" in body) advertiseOrigin = body.advertise !== false;
        if ("store" in body) storeId = body.store === null ? null : String(body.store);
        if ("verifierStore" in body) verifierStore = body.verifierStore === null ? null : String(body.verifierStore);
      }
      else if (op === "fault") {
        consumeFaults = Number(body.consume) || 0;
        batchFaults = Number(body.batch) || 0;
      }
      return send(res, 200, {
        staged: [...staged.keys()],
        stagedKeys: Object.fromEntries(staged),
        bound: Object.fromEntries([...bound].map(([k, v]) => [k, { ...v }])),
        codes: Object.fromEntries([...codes].map(([k, v]) => [k, { ...v }])),
        pending: Object.fromEntries([...scripts].map(([k, v]) => [k, v.length])),
      });
    }
    const m = /^\/api\/devices\/(register|challenge|claim|token)$/.exec(url.pathname);
    if (req.method !== "POST" || !m) return send(res, 404, { error: "not found" });
    res.on("close", () => {
      if (!res.writableEnded) logEvent({ ep: "client-gone", of: m[1], deviceId: isObject(body) ? body.deviceId : undefined });
    });
    const [status, out, headers, opts] = admission(m[1], body, badJson) ?? (await respond(m[1], body));
    fs.appendFileSync(logFile, JSON.stringify({ t: Date.now(), ep: m[1], status, req: body }) + "\n");
    // T73 §4.1: every token.js response is no-store
    send(res, status, out, m[1] === "token" ? { "Cache-Control": "no-store", ...(headers || {}) } : headers, opts);
  });
});

server.listen(0, "127.0.0.1", () => {
  authOrigin = `http://127.0.0.1:${server.address().port}`;
  fs.writeFileSync(path.join(dir, "port"), String(server.address().port));
});
