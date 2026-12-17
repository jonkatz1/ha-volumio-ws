// T72 P-1: Host allowlist on /api + 415 on non-JSON /api/pair.
//
// Runs the REAL plugin/index.js Express app. The plugin is copied into
// a scratch dir under LITGUI_PLUGIN_DEPS (a dir whose node_modules holds
// express@4 + kew) so require() resolves there and _startExpress's
// cloud-config.json write never touches the repo. The status file
// (/run/litgui-tunnel/status.json) is absent on the test host, so an
// allowed /api/pair reaches the route and answers 409 "unavailable"
// without writing the pairing drop file.
//
//   LITGUI_PLUGIN_DEPS=<dir> node --test tests/plugin/p1-host.test.mjs

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const DEPS = process.env.LITGUI_PLUGIN_DEPS;
if (!DEPS || !fs.existsSync(path.join(DEPS, "node_modules", "express"))) {
  throw new Error("set LITGUI_PLUGIN_DEPS to a dir with node_modules/express + kew");
}

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginSrc = path.resolve(here, "..", "..", "plugin");
const HOST = os.hostname().toLowerCase();

let scratch;
let controller;
let port;

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

// Raw request so the Host header is exactly what the test says
// (setHost:false + explicit header, or no Host at all).
function request({ method = "GET", urlPath, host, contentType, body }) {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (host !== undefined) headers.Host = host;
    if (contentType) headers["Content-Type"] = contentType;
    if (body !== undefined) headers["Content-Length"] = Buffer.byteLength(body);
    const req = http.request(
      { host: "127.0.0.1", port, method, path: urlPath, headers, setHost: false },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
      }
    );
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const pair = (host, contentType = "application/json", body = '{"code":"ABCD1234"}') =>
  request({ method: "POST", urlPath: "/api/pair", host, contentType, body });

before(async () => {
  scratch = fs.mkdtempSync(path.join(DEPS, "plugin-"));
  fs.cpSync(pluginSrc, scratch, {
    recursive: true,
    filter: (p) => !p.endsWith(".bak-pre-t72"),
  });
  const require = createRequire(path.join(scratch, "index.js"));
  const Controller = require(path.join(scratch, "index.js"));
  const noop = () => {};
  controller = new Controller({
    coreCommand: { registerThirdPartyUI: noop, sharedVars: { get: () => "en" } },
    logger: { info: noop, warn: noop, error: noop },
    configManager: {},
  });
  port = await freePort();
  controller.port = port;
  controller._startExpress();
  await new Promise((resolve) => {
    if (controller.expressServer.listening) return resolve();
    controller.expressServer.once("listening", resolve);
  });
});

after(async () => {
  await new Promise((resolve) => controller.expressServer.close(resolve));
  fs.rmSync(scratch, { recursive: true, force: true });
});

const ALLOWED = [
  "192.168.0.26:7777",
  "192.168.0.26",
  "127.0.0.1:7777",
  "[fe80::1]:7777",
  "[::1]",
  "localhost",
  "localhost:7777",
  `${HOST}:7777`,
  `${HOST}.local:7777`,
  `${HOST.toUpperCase()}.LOCAL`,
];

const DENIED = [
  "volumio.lan:7777",
  "evil.example",
  `${HOST}.local.evil.example`,
  `x.${HOST}.local`,
  `${HOST}.lan`,
  "localhost.",
  `${HOST}.local.`,
  "[::1",
  "[::1]x",
  "[not-an-ip]:7777",
  "999.1.1.1",
  "192.168.0.26:77:77",
  "",
];

for (const host of ALLOWED) {
  test(`pair: allowed Host ${host} reaches the route (409 unavailable)`, async () => {
    const r = await pair(host);
    assert.equal(r.status, 409, r.body);
    assert.equal(JSON.parse(r.body).state, "unavailable");
  });
}

for (const host of DENIED) {
  test(`pair: Host ${JSON.stringify(host)} -> 403`, async () => {
    const r = await pair(host);
    assert.equal(r.status, 403, r.body);
    assert.deepEqual(JSON.parse(r.body), { error: "forbidden host" });
  });
}

// Node >= 20 rejects an HTTP/1.1 request without Host itself (400,
// requireHostHeader) before Express runs; older Node (V3's 14) lets it
// through to the guard (403). Either way it never reaches the route.
test("pair: missing Host header -> refused (400 by Node or 403 by guard)", async () => {
  const r = await pair(undefined);
  assert.ok(r.status === 400 || r.status === 403, `status ${r.status}`);
});

test("pair: text/plain -> 415", async () => {
  const r = await pair("localhost", "text/plain");
  assert.equal(r.status, 415, r.body);
});

test("pair: form-urlencoded -> 415", async () => {
  const r = await pair("localhost", "application/x-www-form-urlencoded", "code=ABCD1234");
  assert.equal(r.status, 415, r.body);
});

test("pair: no Content-Type -> 415", async () => {
  const r = await request({ method: "POST", urlPath: "/api/pair", host: "localhost", body: '{"code":"ABCD1234"}' });
  assert.equal(r.status, 415, r.body);
});

test("pair: application/json; charset=utf-8 passes the 415 gate", async () => {
  const r = await pair("localhost", "application/json; charset=utf-8");
  assert.equal(r.status, 409, r.body);
});

test("pair: bad Host wins over bad Content-Type (403 before 415)", async () => {
  const r = await pair("volumio.lan", "text/plain");
  assert.equal(r.status, 403);
});

test("pair: bad Host + malformed JSON -> 403 (guard runs before body parsing)", async () => {
  const r = await pair("volumio.lan", "application/json", "{not json");
  assert.equal(r.status, 403);
});

test("cloud: allowed Host -> 200 status JSON", async () => {
  const r = await request({ urlPath: "/api/cloud", host: `${HOST}.local:7777` });
  assert.equal(r.status, 200);
  assert.equal(JSON.parse(r.body).state, "unavailable");
});

test("cloud: router DNS name -> 403", async () => {
  const r = await request({ urlPath: "/api/cloud", host: "volumio.lan:7777" });
  assert.equal(r.status, 403);
});

test("unpair: disallowed Host -> 403; allowed -> 501", async () => {
  const bad = await request({ method: "POST", urlPath: "/api/unpair", host: "evil.example" });
  assert.equal(bad.status, 403);
  const ok = await request({ method: "POST", urlPath: "/api/unpair", host: "localhost" });
  assert.equal(ok.status, 501);
});

test("CORS preflight from a rebinding host gets 403, no CORS headers", async () => {
  const r = await request({ method: "OPTIONS", urlPath: "/api/pair", host: "evil.example:7777" });
  assert.equal(r.status, 403);
  assert.equal(r.headers["access-control-allow-origin"], undefined);
});

test("CORS still reflects a same-host origin for an allowed Host", async () => {
  const r = await new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1", port, method: "OPTIONS", path: "/api/pair", setHost: false,
        headers: { Host: "192.168.0.26:7777", Origin: "http://192.168.0.26:3000" },
      },
      (res) => { res.resume(); res.on("end", () => resolve(res)); }
    );
    req.on("error", reject);
    req.end();
  });
  assert.equal(r.statusCode, 204);
  assert.equal(r.headers["access-control-allow-origin"], "http://192.168.0.26:3000");
});

test("non-/api routes are not Host-gated (UI still served)", async () => {
  const r = await request({ urlPath: "/playback", host: "volumio.lan:7777" });
  assert.equal(r.status, 200);
  assert.match(r.headers["content-type"], /text\/html/);
});
